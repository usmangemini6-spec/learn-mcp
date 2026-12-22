// Step 04, prompt 4: Better Auth's discovery files, sign-up with a personal
// company, and one full OAuth sign-in from a client's point of view.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const ORIGIN = "http://localhost:5173"; // BETTER_AUTH_URL in test mode
const call = (path: string, init?: RequestInit) => exports.default.fetch(`${ORIGIN}${path}`, init);

/** Reads a JWT's payload. Only for looking at it in a test; /mcp verifies the signature in prompt 5. */
function jwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(part));
}

async function pkcePair() {
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}

/** Like expect(res.status).toBe(n), but shows the response body when it fails. */
async function expectStatus(res: Response, status: number) {
  if (res.status !== status) expect(`${res.status} ${await res.clone().text()}`).toBe(String(status));
}

/** Pulls the session cookie out of a response so the next request is "signed in". */
function cookieFrom(res: Response): string {
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

describe("discovery", () => {
  it("publishes protected-resource metadata for /mcp", async () => {
    const res = await call("/.well-known/oauth-protected-resource/mcp");
    await expectStatus(res, 200);
    const body = await res.json<Record<string, unknown>>();
    expect(body.resource).toBe(`${ORIGIN}/mcp`);
    expect(body.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
  });

  it("publishes authorization-server metadata with CIMD and DCR", async () => {
    const res = await call("/.well-known/oauth-authorization-server/api/auth");
    await expectStatus(res, 200);
    const body = await res.json<Record<string, unknown>>();
    expect(body.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(body.client_id_metadata_document_supported).toBe(true);
    expect(body.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
    expect(body.code_challenge_methods_supported).toContain("S256");
  });
});

describe("sign-up", () => {
  it("creates a personal company with the new user as admin", async () => {
    const res = await call("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ayesha@example.com", password: "correct-horse-1", name: "Ayesha" }),
    });
    await expectStatus(res, 200);
    const cookie = cookieFrom(res);

    const orgs = await (await call("/api/auth/organization/list", { headers: { cookie } })).json<{ id: string; name: string }[]>();
    expect(orgs).toHaveLength(1);
    expect(orgs[0]!.name).toBe("Ayesha's company");

    const role = await (
      await call(`/api/auth/organization/get-active-member-role`, { headers: { cookie } })
    ).json<{ role: string }>();
    expect(role.role).toBe("admin");
  });
});

describe("OAuth sign-in, as Claude or ChatGPT would do it", () => {
  it("ends with an access token for /mcp that carries the user's company", async () => {
    // 1. Register a public client (the DCR fallback; CIMD is checked by hand in prompt 7).
    const redirectUri = "https://client.example/callback";
    const reg = await call("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    await expectStatus(reg, 201);
    const { client_id } = await reg.json<{ client_id: string }>();

    // 2. Authorize: not signed in yet, so we're sent to /login with a signed query.
    const { verifier, challenge } = await pkcePair();
    const authorizeQuery = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: redirectUri,
      scope: "openid profile email offline_access",
      state: "xyz",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${ORIGIN}/mcp`,
    });
    const auth = await call(`/api/auth/oauth2/authorize?${authorizeQuery}`, { redirect: "manual" });
    await expectStatus(auth, 302);
    const loginUrl = new URL(auth.headers.get("location")!, ORIGIN);
    expect(loginUrl.pathname).toBe("/login");
    const oauthQuery = loginUrl.search.slice(1);

    // 3. Sign up on the login page, sending the signed query back.
    const signUp = await call("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "bilal@example.com", password: "correct-horse-2", name: "Bilal", oauth_query: oauthQuery }),
    });
    await expectStatus(signUp, 200);
    const cookie = cookieFrom(signUp);
    const next = await signUp.json<{ url?: string }>();
    const consentUrl = new URL(next.url!, ORIGIN);
    expect(consentUrl.pathname).toBe("/consent");
    // The consent page shows this host, so the user can see where they will be sent.
    expect(consentUrl.searchParams.get("redirect_uri")).toBe(redirectUri);

    // 4. Allow on the consent page.
    const consent = await call("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN }, // a browser always sends Origin; Better Auth checks it against CSRF
      body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
    });
    await expectStatus(consent, 200);
    const back = new URL((await consent.json<{ url: string }>()).url);
    expect(`${back.origin}${back.pathname}`).toBe(redirectUri);
    expect(back.searchParams.get("state")).toBe("xyz");
    const code = back.searchParams.get("code")!;

    // 5. Swap the one-time code for tokens.
    const token = await call("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id,
        code_verifier: verifier,
        resource: `${ORIGIN}/mcp`,
      }),
    });
    await expectStatus(token, 200);
    const tokens = await token.json<{ access_token: string; refresh_token?: string }>();
    expect(tokens.refresh_token).toBeTruthy();

    // 6. The access token is a JWT for this server, naming the user's company.
    const claims = jwtPayload(tokens.access_token);
    expect(claims.iss).toBe(`${ORIGIN}/api/auth`);
    expect(claims.aud).toContain(`${ORIGIN}/mcp`);
    expect(claims.azp).toBe(client_id);
    const orgs = await (await call("/api/auth/organization/list", { headers: { cookie } })).json<{ id: string }[]>();
    expect(claims.org_id).toBe(orgs[0]!.id);
  });
});

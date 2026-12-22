// Google and GitHub sign-in (an extra beyond step 04's prompts).
// GitHub is faked inside this test: we answer its token and user requests.
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ORIGIN } from "./helpers";

const call = (path: string, init?: RequestInit) => exports.default!.fetch(new URL(path, ORIGIN), init);
const cookieFrom = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const b64url = (data: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(data))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
afterEach(() => vi.restoreAllMocks());

function fakeGitHub(user: { id: number; login: string; email: string }) {
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.href.startsWith("https://github.com/login/oauth/access_token"))
      return Response.json({ access_token: "gh-access", token_type: "bearer", scope: "read:user,user:email" });
    if (url.href === "https://api.github.com/user")
      return Response.json({ id: user.id, login: user.login, name: user.login, email: user.email, avatar_url: "" });
    if (url.href === "https://api.github.com/user/emails")
      return Response.json([{ email: user.email, primary: true, verified: true }]);
    return realFetch(input, init);
  });
}

async function startConnector() {
  const reg = await call("/api/auth/oauth2/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: ["https://client.example/cb"], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"], response_types: ["code"] }),
  });
  const { client_id } = await reg.json<{ client_id: string }>();
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://client.example/cb",
    scope: "openid profile email", state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` });
  const authz = await call(`/api/auth/oauth2/authorize?${q}`, { redirect: "manual" });
  return { client_id, verifier, loginSearch: new URL(authz.headers.get("location")!, ORIGIN).search };
}

function socialStart(provider: string, callbackURL: string) {
  return call("/api/auth/sign-in/social", {
    method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ provider, callbackURL }),
  });
}

describe("Continue with GitHub while connecting from Claude or ChatGPT", () => {
  it("signs a new person in, gives them their own company as admin, and the token carries it", async () => {
    const { client_id, verifier, loginSearch } = await startConnector();
    fakeGitHub({ id: 4242, login: "zara", email: "zara@example.com" });

    // 1. The login page's GitHub button gets GitHub's address from us.
    const start = await socialStart("github", `/api/auth/oauth2/authorize${loginSearch}`);
    expect(start.status).toBe(200);
    const ghUrl = new URL((await start.json<{ url: string }>()).url);
    expect(ghUrl.origin).toBe("https://github.com");
    expect(ghUrl.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/github`);
    const stateCookie = cookieFrom(start);

    // 2. GitHub sends the person back with a code; we land on authorize again.
    const back = await call(`/api/auth/callback/github?code=gh-code&state=${ghUrl.searchParams.get("state")}`, {
      headers: { cookie: stateCookie }, redirect: "manual",
    });
    const next = back.headers.get("location") ?? "";
    if (!next.includes("/oauth2/authorize")) expect(`${back.status} ${next} ${await back.text()}`).toBe("redirect to authorize");
    const session = [stateCookie, cookieFrom(back)].filter(Boolean).join("; ");

    // 3. Consent, then the token, exactly as after an email sign-in.
    const again = await call(next, { headers: { cookie: session }, redirect: "manual" });
    const consentUrl = new URL(again.headers.get("location")!, ORIGIN);
    expect(consentUrl.pathname).toBe("/consent");
    const consent = await call("/api/auth/oauth2/consent", {
      method: "POST", headers: { "content-type": "application/json", cookie: session, origin: ORIGIN },
      body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
    });
    const code = new URL((await consent.json<{ url: string }>()).url).searchParams.get("code")!;
    const token = await call("/api/auth/oauth2/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: "https://client.example/cb", client_id, code_verifier: verifier, resource: `${ORIGIN}/mcp` }),
    });
    const { access_token } = await token.json<{ access_token: string }>();
    const claims = JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));

    // 4. Our own rules: a personal company, with them as its admin.
    const row = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
      .bind(claims.sub, claims.org_id).first<{ role: string }>();
    expect(row?.role).toBe("admin");
  });

  it("won't take over an email account nobody verified, even with the same address", async () => {
    const signUp = await call("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "omar@example.com", password: "correct-horse-battery", name: "Omar" }),
    });
    expect(signUp.status).toBe(200);
    fakeGitHub({ id: 777, login: "omar", email: "omar@example.com" });
    const start = await socialStart("github", "/");
    const ghUrl = new URL((await start.json<{ url: string }>()).url);
    const back = await call(`/api/auth/callback/github?code=gh-code&state=${ghUrl.searchParams.get("state")}`, {
      headers: { cookie: cookieFrom(start) }, redirect: "manual",
    });
    // Refused: sent to the error page, and no session cookie.
    expect(back.headers.get("location") ?? "").toContain("account_not_linked");
    expect(back.headers.getSetCookie().some((c) => c.includes("session_token=") && !c.includes("Max-Age=0"))).toBe(false);
    const users = await env.AUTH_DB.prepare("SELECT COUNT(*) AS n FROM user WHERE email = 'omar@example.com'").first<{ n: number }>();
    expect(users?.n).toBe(1);
    const accounts = await env.AUTH_DB.prepare("SELECT providerId FROM account a JOIN user u ON u.id = a.userId WHERE u.email = 'omar@example.com' ORDER BY providerId").all<{ providerId: string }>();
    expect(accounts.results.map((r) => r.providerId)).toEqual(["credential"]);
  });
});

describe("a provider that isn't set up", () => {
  it("is refused with a clear error, not a crash", async () => {
    const res = await socialStart("google", "/");
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

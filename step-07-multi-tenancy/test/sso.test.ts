// Step 04, prompt 9: single sign-on through a company's own identity provider.
// The provider (https://idp.acme.example) is a fake run inside this test:
// we answer its token and key requests ourselves and sign its ID token.
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ORIGIN } from "./helpers";

const IDP = "https://idp.acme.example";
const call = (path: string, init?: RequestInit) => exports.default!.fetch(new URL(path, ORIGIN), init);
const cookieFrom = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const merge = (...cookies: string[]) => cookies.filter(Boolean).join("; ");
const b64url = (data: ArrayBuffer | string) =>
  btoa(typeof data === "string" ? data : String.fromCharCode(...new Uint8Array(data)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
afterEach(() => vi.restoreAllMocks());

async function signUp(email: string, name: string) {
  const res = await call("/api/auth/sign-up/email", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct-horse-battery", name }),
  });
  expect(res.status).toBe(200);
  const cookie = cookieFrom(res);
  const orgs = await (await call("/api/auth/organization/list", { headers: { cookie } })).json<{ id: string }[]>();
  return { cookie, orgId: orgs[0]!.id };
}

function registerProvider(cookie: string, body: Record<string, unknown>) {
  return call("/api/auth/sso/register", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: ORIGIN },
    body: JSON.stringify({
      providerId: "acme", issuer: IDP, domain: "acme.example",
      oidcConfig: {
        clientId: "stockroom", clientSecret: "idp-client-secret", skipDiscovery: true, pkce: true,
        authorizationEndpoint: `${IDP}/authorize`, tokenEndpoint: `${IDP}/token`, jwksEndpoint: `${IDP}/jwks`,
      },
      ...body,
    }),
  });
}

/** Pretends to be the company's identity provider: token and JWKS endpoints. */
async function fakeIdp(user: { sub: string; email: string; name: string }) {
  const keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: IDP, aud: "stockroom", iat: now, exp: now + 300, ...user }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${header}.${payload}`));
  const idToken = `${header}.${payload}.${b64url(sig)}`;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== IDP) return realFetch(input, init);
    if (url.pathname === "/token") return Response.json({ access_token: "idp-access", token_type: "Bearer", expires_in: 300, id_token: idToken });
    if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
    return new Response("not found", { status: 404 });
  });
}

/** Signs in through the (fake) provider and returns the session cookie. */
async function ssoSignIn(email: string) {
  const start = await call("/api/auth/sign-in/sso", {
    method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email, callbackURL: "/" }),
  });
  expect(start.status).toBe(200);
  const state = new URL((await start.json<{ url: string }>()).url).searchParams.get("state");
  const back = await call(`/api/auth/sso/callback/acme?code=idp-code&state=${state}`, { headers: { cookie: cookieFrom(start) }, redirect: "manual" });
  expect(cookieFrom(back)).toContain("session_token");
  return cookieFrom(back);
}

describe("registering a company's identity provider", () => {
  it("needs a company and an admin of it", async () => {
    const admin = await signUp("admin1@stockroom.example", "Admin One");
    expect((await registerProvider(admin.cookie, { providerId: "no-org" })).status).toBe(400);
    // A member (not admin) of the company can't register one.
    const member = await signUp("member1@stockroom.example", "Member One");
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) SELECT 'm-x', ?, userId, 'member', createdAt FROM member WHERE organizationId = ?")
      .bind(admin.orgId, member.orgId).run();
    expect((await registerProvider(member.cookie, { providerId: "by-member", organizationId: admin.orgId })).status).toBe(403);
  });
});

describe("signing in with SSO while connecting from Claude or ChatGPT", () => {
  it("puts the employee in the provider's company as a member, and the token says so", async () => {
    const admin = await signUp("ayesha@acme.example", "Ayesha");
    const reg = await registerProvider(admin.cookie, { organizationId: admin.orgId });
    if (reg.status !== 200) expect(`${reg.status} ${await reg.text()}`).toBe("200");

    // 1. The connector starts OAuth and is sent to our /login page.
    const reg2 = await call("/api/auth/oauth2/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Test client", redirect_uris: ["https://client.example/cb"], token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"], response_types: ["code"] }),
    });
    const { client_id } = await reg2.json<{ client_id: string }>();
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://client.example/cb",
      scope: "openid profile email", state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` });
    const authz = await call(`/api/auth/oauth2/authorize?${q}`, { redirect: "manual" });
    const loginSearch = new URL(authz.headers.get("location")!, ORIGIN).search;

    // 2. Until Acme proves it owns acme.example (a DNS TXT record), nobody
    //    can sign in through its provider.
    await fakeIdp({ sub: "bob-123", email: "bob@acme.example", name: "Bob" });
    const early = await call("/api/auth/sign-in/sso", {
      method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: "bob@acme.example", callbackURL: "/" }),
    });
    expect(early.status).toBeGreaterThanOrEqual(400);
    // The DNS check itself needs a real domain, so the test marks it done.
    await env.AUTH_DB.prepare("UPDATE ssoProvider SET domainVerified = 1 WHERE providerId = 'acme'").run();

    // 3. Bob clicks "Sign in with your company" with his work email.
    const start = await call("/api/auth/sign-in/sso", {
      method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: "bob@acme.example", callbackURL: `/api/auth/oauth2/authorize${loginSearch}` }),
    });
    if (start.status !== 200) expect(`${start.status} ${await start.text()}`).toBe("200");
    const idpUrl = new URL((await start.json<{ url: string }>()).url);
    expect(idpUrl.origin).toBe(IDP);
    const stateCookie = cookieFrom(start);

    // 4. The identity provider signs Bob in and sends him back with a code.
    const back = await call(`/api/auth/sso/callback/acme?code=idp-code&state=${idpUrl.searchParams.get("state")}`, {
      headers: { cookie: stateCookie }, redirect: "manual",
    });
    const next = back.headers.get("location") ?? "";
    if (!next.includes("/oauth2/authorize")) expect(`${back.status} ${next} ${await back.text()}`).toBe("redirect to authorize");
    const session = merge(stateCookie, cookieFrom(back));

    // 5. Back at authorize, now signed in: on to the consent page, then a code.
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

    // 6. The token is for Acme, and in our member table Bob is a plain member.
    expect(claims.org_id).toBe(admin.orgId);
    const row = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?").bind(claims.sub, admin.orgId).first<{ role: string }>();
    expect(row?.role).toBe("member");
    // No personal company was made for him.
    const count = await env.AUTH_DB.prepare("SELECT COUNT(*) AS n FROM member WHERE userId = ?").bind(claims.sub).first<{ n: number }>();
    expect(count?.n).toBe(1);

    // 7. Bob also belongs to a second company. Signing in with Acme's SSO
    //    still gives him Acme, with no picker, and can't reach the other one.
    const other = await signUp("owner@other.example", "Other");
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) SELECT 'm-two', ?, ?, 'admin', createdAt FROM member WHERE organizationId = ?")
      .bind(other.orgId, claims.sub, other.orgId).run();
    const second = await ssoSignIn("bob@acme.example");
    const authorizeAs = async (cookie: string) =>
      new URL((await call(`/api/auth/oauth2/authorize?${q}&prompt=consent`, { headers: { cookie }, redirect: "manual" })).headers.get("location")!, ORIGIN);
    expect((await authorizeAs(second)).pathname).toBe("/consent");
    const post = (path: string, cookie: string, body: unknown) =>
      call(`/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", cookie, origin: ORIGIN }, body: JSON.stringify(body) });
    expect((await post("/organization/set-active", second, { organizationId: other.orgId })).status).toBe(403);
    expect((await post("/organization/invite-member", second, { organizationId: other.orgId, email: "x@other.example", role: "member" })).status).toBe(403);
    expect((await post("/organization/set-active", second, { organizationId: admin.orgId })).status).toBe(200);

    // 8. An admin removes Bob (the marker is what remove_member leaves). Signing
    //    in with the company's SSO again must not bring him back, or give the
    //    connector any other company instead.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(claims.sub, admin.orgId).run();
    await env.AUTH_DB.prepare(
      "INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) SELECT 'inv-removed', ?, 'bob@acme.example', 'member', 'removed', createdAt, createdAt, userId FROM member WHERE organizationId = ?",
    ).bind(admin.orgId, admin.orgId).run();
    const retry = await ssoSignIn("bob@acme.example");
    const retryConsent = await authorizeAs(retry);
    const refused = await post("/oauth2/consent", retry, { accept: true, oauth_query: retryConsent.search.slice(1) });
    expect(refused.status).toBe(403);
    const after = await env.AUTH_DB.prepare("SELECT COUNT(*) AS n FROM member WHERE userId = ? AND organizationId = ?").bind(claims.sub, admin.orgId).first<{ n: number }>();
    expect(after?.n).toBe(0);

    // 9. Acme's provider claims an address at a domain Acme doesn't own. That
    //    account is never made a member of Acme.
    vi.restoreAllMocks();
    await fakeIdp({ sub: "eve-1", email: "eve@elsewhere.example", name: "Eve" });
    await ssoSignIn("someone@acme.example");
    const eve = await env.AUTH_DB.prepare(
      "SELECT COUNT(*) AS n FROM member m JOIN user u ON u.id = m.userId WHERE u.email = 'eve@elsewhere.example' AND m.organizationId = ?",
    ).bind(admin.orgId).first<{ n: number }>();
    expect(eve?.n).toBe(0);
  });
});

// Connecting again as an existing user, through the real OAuth flow, choosing
// the company on the way when they belong to more than one.
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { callTool, ORIGIN, type SignedIn } from "./helpers";

const REDIRECT = "https://client.example/callback";
export const call = (path: string, init?: RequestInit) => exports.default.fetch(`${ORIGIN}${path}`, { redirect: "manual", ...init });
export const post = (path: string, body: unknown, cookie?: string) =>
  call(path, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
const nextUrl = async (res: Response) => new URL(res.headers.get("location") ?? (await res.json<{ url: string }>()).url, ORIGIN);

export async function addCompany(userId: string, name: string): Promise<string> {
  const orgId = `org${crypto.randomUUID().replaceAll("-", "")}`;
  const now = new Date().toISOString();
  await env.AUTH_DB.prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind(orgId, name, orgId, now).run();
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), orgId, userId, now).run();
  return orgId;
}

/** Connects again as an existing user, up to the first page after signing in. */
export async function startConnect(email: string) {
  const reg = await post("/api/auth/oauth2/register", {
    client_name: "Picker test", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  });
  const { client_id } = await reg.json<{ client_id: string }>();
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, scope: "openid offline_access",
    state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` });
  const authz = await call(`/api/auth/oauth2/authorize?${q}`);
  const login = await nextUrl(authz);
  const signIn = await post("/api/auth/sign-in/email", { email, password: "correct-horse-battery", oauth_query: login.search.slice(1) });
  const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return { cookie, client_id, verifier, page: await nextUrl(signIn) };
}

export type Flow = Awaited<ReturnType<typeof startConnect>>;

/** From the consent page to tokens. */
export async function finish(flow: Flow, consentUrl: URL) {
  expect(consentUrl.pathname).toBe("/consent");
  const consent = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: consentUrl.search.slice(1) }, flow.cookie);
  const code = (await nextUrl(consent)).searchParams.get("code")!;
  return token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: flow.client_id, code_verifier: flow.verifier });
}

export async function token(body: Record<string, string>) {
  const res = await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...body, resource: `${ORIGIN}/mcp` }),
  });
  expect(res.status).toBe(200);
  return res.json<{ access_token: string; refresh_token: string }>();
}

export async function pick(flow: Flow, organizationId: string): Promise<URL> {
  const set = await post("/api/auth/organization/set-active", { organizationId }, flow.cookie);
  expect(set.status).toBe(200);
  return nextUrl(await post("/api/auth/oauth2/continue", { postLogin: true, oauth_query: flow.page.search.slice(1) }, flow.cookie));
}

export const companyOf = async (accessToken: string) =>
  (await callTool({ accessToken } as SignedIn, "who_am_i")).structuredContent.orgId as string;

/** A new connection (and token) for an existing user, to the company given. */
export async function connectTo(email: string, userId: string, orgId: string): Promise<SignedIn> {
  const flow = await startConnect(email);
  const tokens = await finish(flow, flow.page.pathname === "/consent" ? flow.page : await pick(flow, orgId));
  return { accessToken: tokens.access_token, userId, orgId };
}

// Shared test helper: runs the whole OAuth sign-in (the DCR fallback, sign-up,
// consent, code -> token) so a test can call /mcp with a real access token.
import { exports } from "cloudflare:workers";

export const ORIGIN = "http://localhost:5173"; // BETTER_AUTH_URL in test mode
const call = (path: string, init?: RequestInit) => exports.default.fetch(`${ORIGIN}${path}`, init);
const cookieFrom = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

async function must(res: Response, status: number, step: string) {
  if (res.status !== status) throw new Error(`${step}: ${res.status} ${await res.text()}`);
  return res;
}

export interface SignedIn {
  accessToken: string;
  userId: string;
  orgId: string;
}

export async function signInForToken(email: string, name: string): Promise<SignedIn> {
  const redirectUri = "https://client.example/callback";
  const reg = await must(await call("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [redirectUri], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  }), 201, "register");
  const { client_id } = await reg.json<{ client_id: string }>();

  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirectUri, scope: "openid profile email offline_access",
    state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` });
  const authz = await must(await call(`/api/auth/oauth2/authorize?${q}`, { redirect: "manual" }), 302, "authorize");
  const oauthQuery = new URL(authz.headers.get("location")!, ORIGIN).search.slice(1);

  const signUp = await must(await call("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct-horse-battery", name, oauth_query: oauthQuery }),
  }), 200, "sign-up");
  const cookie = cookieFrom(signUp);
  const consentUrl = new URL((await signUp.json<{ url: string }>()).url, ORIGIN);

  const consent = await must(await call("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: ORIGIN },
    body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
  }), 200, "consent");
  const code = new URL((await consent.json<{ url: string }>()).url).searchParams.get("code")!;

  const token = await must(await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id, code_verifier: verifier, resource: `${ORIGIN}/mcp` }),
  }), 200, "token");
  const { access_token } = await token.json<{ access_token: string }>();
  const claims = JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
  return { accessToken: access_token, userId: claims.sub, orgId: claims.org_id };
}

/** Sends one MCP request to /mcp as a signed-in user. */
export async function rpc(who: SignedIn, method: string, params: Record<string, unknown> = {}) {
  const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      host: "localhost:5173",
      authorization: `Bearer ${who.accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method,
      params: { ...params, _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
      } },
    }),
  });
  const text = await response.text();
  const json = text.trimStart().startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  return json.result as any;
}
export const callTool = (who: SignedIn, name: string, args: Record<string, unknown> = {}) =>
  rpc(who, "tools/call", { name, arguments: args });

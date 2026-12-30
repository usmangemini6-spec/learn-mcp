// Step 04, prompt 8: security review checks.
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource, isBlockedHost } from "../src/cimd-fetch";
import { ORIGIN } from "./helpers";

const call = (path: string, init?: RequestInit) => exports.default!.fetch(`${ORIGIN}${path}`, init);
afterEach(() => vi.restoreAllMocks());

describe("CIMD fetcher", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`hands a ${status} redirect back unread and never follows it`, async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(null, { status, headers: { location: "https://elsewhere.example/doc.json" } }),
      );
      const res = await fetchClientMetadataResource("https://client.example/oauth/client.json");
      expect(res.status).toBe(status);
      expect(spy).toHaveBeenCalledTimes(1); // no second fetch to the Location
      expect((spy.mock.calls[0]![1] as RequestInit).redirect).toBe("manual");
    });
  }

  it("lets 304 Not Modified through, for the plugin's If-None-Match revalidation", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 304 }));
    const res = await fetchClientMetadataResource("https://client.example/oauth/client.json", {
      headers: { "if-none-match": '"v1"' },
    });
    expect(res.status).toBe(304);
    expect(new Headers((spy.mock.calls[0]![1] as RequestInit).headers).get("if-none-match")).toBe('"v1"');
  });

  it("refuses http, IP addresses and local names, including a trailing dot", async () => {
    await expect(fetchClientMetadataResource("http://client.example/c.json")).rejects.toThrow(/https/);
    for (const host of ["127.0.0.1", "[::1]", "localhost", "localhost.", "app.localhost", "printer.local", "db.internal", "intranet"]) {
      expect(isBlockedHost(new URL(`https://${host}/`).hostname), host).toBe(true);
    }
    expect(isBlockedHost("chatgpt.com")).toBe(false);
  });

  it("makes the sign-in fail when a client's metadata URL redirects", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "https://elsewhere.example/doc.json" } }),
    );
    const q = new URLSearchParams({
      response_type: "code", client_id: "https://redirecting.example/client.json",
      redirect_uri: "https://redirecting.example/cb", scope: "openid", state: "s",
      code_challenge: "x".repeat(43), code_challenge_method: "S256",
    });
    const res = await call(`/api/auth/oauth2/authorize?${q}`, { redirect: "manual" });
    // Never on to /login: the client is rejected before anyone signs in.
    expect(res.headers.get("location") ?? "").not.toMatch(/\/login/);
  });
});

describe("redirect URIs", () => {
  async function register(uri: string) {
    return call("/api/auth/oauth2/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "x", redirect_uris: [uri], token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"], response_types: ["code"] }),
    });
  }

  it("refuses unsafe redirect URIs at registration", async () => {
    for (const uri of ["javascript:alert(1)", "http://evil.example/cb", "https://ok.example/cb#frag"]) {
      expect((await register(uri)).status, uri).toBe(400);
    }
  });

  it("refuses an authorize request whose redirect_uri wasn't registered", async () => {
    const { client_id } = await (await register("https://ok.example/cb")).json<{ client_id: string }>();
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://evil.example/steal",
      scope: "openid", state: "s", code_challenge: "x".repeat(43), code_challenge_method: "S256" });
    const res = await call(`/api/auth/oauth2/authorize?${q}`, { redirect: "manual" });
    expect(res.headers.get("location") ?? "").not.toContain("evil.example");
  });

  it("requires PKCE from public clients", async () => {
    const { client_id } = await (await register("https://ok.example/cb")).json<{ client_id: string }>();
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://ok.example/cb", scope: "openid", state: "s" });
    const res = await call(`/api/auth/oauth2/authorize?${q}`, { redirect: "manual" });
    expect(res.headers.get("location")).toContain("pkce+is+required");
  });
});

describe("CORS", () => {
  it("never tells a browser on another site that it may read /mcp or the auth endpoints", async () => {
    for (const [method, path] of [["OPTIONS", "/mcp"], ["POST", "/mcp"], ["POST", "/api/auth/oauth2/token"]] as const) {
      const res = await call(path, { method, headers: { host: "localhost:5173", origin: "https://evil.example", "access-control-request-method": "POST" } });
      expect(res.headers.get("access-control-allow-origin"), `${method} ${path}`).toBeNull();
    }
  });
});

// Step 04, prompt 5: /mcp needs a valid token, and tools see the caller.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN, signInForToken } from "./helpers";

function whoAmI(token?: string) {
  return callTool("who_am_i", {}, token);
}

function callTool(name: string, args: Record<string, unknown>, token?: string) {
  return exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      host: "localhost:5173",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args, _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
      } },
    }),
  });
}

async function reply(res: Response) {
  const text = await res.text();
  return (text.trimStart().startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))!.slice(5))).result as {
    isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any>;
  };
}

async function structured(res: Response) {
  const text = await res.text();
  const json = text.trimStart().startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  return json.result.structuredContent as { userId: string; orgId: string; role: string };
}

describe("/mcp without a valid token", () => {
  it("returns 401 and points the client at the discovery document", async () => {
    const res = await whoAmI();
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("rejects a made-up token with 401", async () => {
    const res = await whoAmI("not.a.real-token");
    expect(res.status).toBe(401);
  });

  it("rejects a token for another server (wrong signature) with 401", async () => {
    const fake = `${btoa(JSON.stringify({ alg: "EdDSA" }))}.${btoa(JSON.stringify({ sub: "x", org_id: "y", azp: "z", aud: `${ORIGIN}/mcp` }))}.c2ln`;
    expect((await whoAmI(fake)).status).toBe(401);
  });
});

describe("/mcp with a valid token", () => {
  it("gives tools the user, their company from the token and their role from the database", async () => {
    const me = await signInForToken("sana@example.com", "Sana");
    const res = await whoAmI(me.accessToken);
    expect(res.status).toBe(200);
    expect(await structured(res)).toEqual({ userId: me.userId, orgId: me.orgId, role: "admin" });
  });

  it("sees a demotion on the very next call", async () => {
    const me = await signInForToken("omar@example.com", "Omar");
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(me.userId).run();
    expect((await structured(await whoAmI(me.accessToken))).role).toBe("member");
  });

  it("refuses a user removed from the company, even with an unexpired token", async () => {
    const me = await signInForToken("hina@example.com", "Hina");
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(me.userId).run();
    const res = await whoAmI(me.accessToken);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("no longer a member");
  });
});

describe("private notes", () => {
  it("one user can't list, read or delete another user's note", async () => {
    const zara = await signInForToken("zara@example.com", "Zara");
    const ali = await signInForToken("ali@example.com", "Ali");
    const created = await reply(await callTool("create_note", { title: "Zara's secret", body: "Only for Zara." }, zara.accessToken));
    const id = (created.structuredContent!.note as { id: string }).id;

    expect((await reply(await callTool("list_notes", {}, ali.accessToken))).structuredContent!.notes).toEqual([]);
    const read = await reply(await callTool("get_note", { id }, ali.accessToken));
    expect(read.isError).toBe(true);
    expect(read.content[0]!.text).toContain("No note has the ID");
    expect((await reply(await callTool("delete_note", { id }, ali.accessToken))).isError).toBe(true);

    // Zara still has it, under her company and user.
    expect((await reply(await callTool("get_note", { id }, zara.accessToken))).structuredContent!.note.title).toBe("Zara's secret");
    const keys = (await env.NOTES.list({ prefix: `org:${zara.orgId}:user:${zara.userId}:note:` })).keys;
    expect(keys.map((k) => k.name)).toContain(`org:${zara.orgId}:user:${zara.userId}:note:${id}`);
  });
});

describe("list_company_members (admins only)", () => {
  it("lists the company for an admin", async () => {
    const admin = await signInForToken("rashid@example.com", "Rashid");
    const res = await reply(await callTool("list_company_members", {}, admin.accessToken));
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.members).toEqual([expect.objectContaining({ email: "rashid@example.com", role: "admin" })]);
  });

  it("refuses a member with a clear 403-style error", async () => {
    const me = await signInForToken("nadia@example.com", "Nadia");
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(me.userId).run();
    const res = await reply(await callTool("list_company_members", {}, me.accessToken));
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/^Forbidden \(403\): only a company admin/);
  });
});

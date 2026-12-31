// Step 07, prompt 3: one company per token, re-checked on every call.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { callTool, ORIGIN, rpc, signInForToken, type SignedIn } from "./helpers";

async function addCompany(userId: string, name: string, role = "member"): Promise<string> {
  const orgId = `org${crypto.randomUUID().replaceAll("-", "")}`;
  const now = new Date().toISOString();
  await env.AUTH_DB.prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind(orgId, name, orgId, now).run();
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, userId, role, now).run();
  return orgId;
}

const setRole = (who: SignedIn, role: string) =>
  env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, who.userId, who.orgId).run();

const httpStatus = async (who: SignedIn) =>
  (await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { host: "localhost:5173", authorization: `Bearer ${who.accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })).status;

describe("negative tests", () => {
  it("refuses a removed member's token, though the token itself is still valid", async () => {
    const me = await signInForToken("removed@example.com", "Removed");
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(me.userId).run();
    expect(await httpStatus(me)).toBe(403);
  });

  it("refuses a demoted admin on their next call to an admin tool", async () => {
    const me = await signInForToken("demoted@example.com", "Demoted");
    expect((await callTool(me, "list_company_members")).isError).toBeFalsy();
    await setRole(me, "member");
    const after = await callTool(me, "list_company_members");
    expect(after.isError).toBe(true);
    expect(after.content[0].text).toMatch(/^Forbidden \(403\)/);
  });

  it("ignores or refuses an argument that names another company", async () => {
    const a = await signInForToken("target@example.com", "Target");
    const b = await signInForToken("prober@example.com", "Prober");
    const args = { org_id: a.orgId, orgId: a.orgId, user_id: a.userId };
    expect((await callTool(b, "who_am_i", args)).structuredContent).toMatchObject({ orgId: b.orgId, userId: b.userId });
    const members = (await callTool(b, "list_company_members", args)).structuredContent.members;
    expect(members.map((m: { email: string }) => m.email)).toEqual(["prober@example.com"]);
    // create_order's schema is strict, so the extra key is refused outright.
    const order = await callTool(b, "create_order", { customer_email: "x@example.com", items: [{ product: "x", quantity: 1 }], org_id: a.orgId });
    expect(order.isError).toBe(true);
  });

  it("has no tool, resource or prompt that accepts a company or user ID", async () => {
    const me = await signInForToken("schemas@example.com", "Schemas");
    const names: string[] = [];
    const collect = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      const { properties } = node as { properties?: object };
      if (properties) names.push(...Object.keys(properties));
      Object.values(node).forEach(collect);
    };
    const { tools } = await rpc(me, "tools/list");
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) collect(tool.inputSchema);
    expect(names.filter((n) => /^(org|organi[sz]ation|company|tenant|user)[_-]?id$/i.test(n))).toEqual([]);
    // None yet. When one is added, its arguments need checking here too.
    expect((await rpc(me, "resources/list"))?.resources ?? []).toEqual([]);
    expect((await rpc(me, "prompts/list"))?.prompts ?? []).toEqual([]);
  });

  it("logs one line per tool call, without its arguments", async () => {
    const me = await signInForToken("logged@example.com", "Logged");
    const log = vi.spyOn(console, "log");
    await callTool(me, "who_am_i", { note: "private-words" });
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"tool_call"'));
    log.mockRestore();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ orgId: me.orgId, userId: me.userId, tool: "who_am_i", outcome: "ok" });
    expect(lines[0]).not.toContain("private-words");
  });
});

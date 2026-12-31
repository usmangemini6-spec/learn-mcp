// Step 07, prompt 7: act as company A and try to reach company B, with one of
// them shared and one dedicated, in both directions. Every attempt must fail.
// (test/tenant-matrix.test.ts does the table-by-table version for two shared
// companies.) Results are recorded in TENANCY.md.
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { COMPARISON_NAMES, QUESTION_NAMES } from "../../src/sales-queries";
import { resolveTenant, tenantKey } from "../../src/tenant";
import { connectTo, post, startConnect } from "../connect";
import { callTool, ORIGIN, rpc } from "../helpers";
import { sharedAndDedicated, withDb, type Company } from "./setup";

let companies: Awaited<ReturnType<typeof sharedAndDedicated>>;
beforeAll(async () => {
  if (env.HAS_TEST_DB) companies = await sharedAndDedicated();
}, 600_000);

/** Every tool, with arguments that reach for B wherever the tool takes any. */
const attacks = (b: Company): Record<string, Record<string, unknown>[]> => {
  const theirCustomer = `${b.prefix.toLowerCase()}.ali.khan@zafartraders.pk`;
  return {
    who_am_i: [{}],
    list_my_companies: [{}],
    list_company_members: [{}],
    describe_schema: [{}],
    answer_business_question: QUESTION_NAMES.map((question) => ({ question, limit: 50 })),
    compare_designs: COMPARISON_NAMES.map((question) => ({ question })),
    list_orders: [{ limit: 50 }, { customer: `${b.prefix} Ali Khan` }, { product: `${b.prefix} LED Bulb 9W` }],
    get_sales_summary: ["month", "product", "customer"].map((group_by) => ({ group_by, limit: 50 })),
    create_order: [{ customer_email: theirCustomer, items: [{ product: `${b.prefix} LED Bulb 9W`, quantity: 1 }] }],
    get_company_settings: [{}],
    update_company_settings: [{ currency: "USD" }],
    // B's people: inviting one only adds them to A; removing one finds nobody.
    invite_member: [{ email: `guest.of.${b.prefix.toLowerCase()}@example.com` }],
    remove_member: [{ email: b.email }],
  };
};

/** What B's side looks like, to prove A changed none of it. */
const snapshot = async (b: Company) => ({
  data: await withDb(b.database, async (db) =>
    (await db.query(
      `SELECT (SELECT count(*) FROM orders WHERE org_id = $1) AS orders,
              (SELECT currency FROM company_settings WHERE org_id = $1) AS currency`,
      [b.orgId],
    )).rows[0]),
  members: (await env.AUTH_DB.prepare("SELECT userId, role FROM member WHERE organizationId = ?").bind(b.orgId).all()).results,
  invitations: (await env.AUTH_DB.prepare("SELECT email, status FROM invitation WHERE organizationId = ?").bind(b.orgId).all()).results,
});

/** Anything in a reply that could only have come from B. Names A typed itself may be echoed. */
function leaks(reply: unknown, b: Company, typed: string): string[] {
  const said = JSON.stringify(reply);
  const found = (said.match(new RegExp(`${b.prefix}[ .][^"\\\\|,]*`, "gi")) ?? [])
    .filter((m) => !typed.toLowerCase().includes(m.toLowerCase()));
  if (said.includes(b.orgId)) found.push("B's company ID");
  if (said.includes(b.userId)) found.push("B's user ID");
  // Neither company should ever be answered from a left-behind copy.
  if (said.includes("OLDCOPY")) found.push("a row from the wrong database");
  return found;
}

const status = async (accessToken: string, name = "who_am_i") =>
  (await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      host: "localhost:5173", authorization: `Bearer ${accessToken}`, "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  })).status;

describe.skipIf(!env.HAS_TEST_DB).each([
  ["shared", "dedicated"],
  ["dedicated", "shared"],
] as const)("a %s company attacking a %s one", { timeout: 600_000 }, (from, to) => {
  const sides = () => ({ a: companies[from], b: companies[to] });

  it("tries every tool the server offers, and no more", async () => {
    const { a, b } = sides();
    const offered = (await rpc(a, "tools/list")).tools.map((t: any) => t.name).sort();
    expect(Object.keys(attacks(b)).sort()).toEqual(offered);
  });

  it("gets nothing of B's from any tool, and changes nothing of B's", async () => {
    const { a, b } = sides();
    await callTool(b, "get_company_settings"); // so B's settings are sitting in KV
    const before = await snapshot(b);
    for (const [tool, argsList] of Object.entries(attacks(b))) {
      for (const args of argsList) {
        const reply = await callTool(a, tool, args);
        expect(leaks(reply, b, Object.values(args).join(" ")), `${tool} ${JSON.stringify(args)}`).toEqual([]);
      }
    }
    expect(await snapshot(b)).toEqual(before);
  });

  it("can't name B in any tool's arguments", async () => {
    const { a, b } = sides();
    const forged = { org_id: b.orgId, orgId: b.orgId, organizationId: b.orgId, user_id: b.userId };
    for (const [tool, [args]] of Object.entries(attacks(b))) {
      const reply = await callTool(a, tool, { ...args, ...forged });
      // Ignored or refused: either way, nothing of B's.
      expect(leaks(reply, b, Object.values(args!).join(" ")), tool).toEqual([]);
    }
  });

  it("can't reach B's orders with a guessed order number or B's own page cursor", async () => {
    const { a, b } = sides();
    // Order numbers start at 1 in EVERY company, so a guess always finds
    // "an" order. What matters is whose.
    const theirs = (await callTool(b, "list_orders", { limit: 1 })).structuredContent;
    const newest = theirs.orders[0];
    for (const cursor of [theirs.nextCursor, btoa(JSON.stringify(["9999-12-31", 2147483647])), btoa(JSON.stringify([newest.date ?? "9999-12-31", 1]))]) {
      const reply = await callTool(a, "list_orders", { limit: 50, cursor });
      expect(leaks(reply, b, ""), cursor).toEqual([]);
      for (const order of reply.structuredContent?.orders ?? []) expect(order.customer).toContain(a.prefix);
    }
  });

  it("finds no resource, prompt or note to ask for", async () => {
    const { a, b } = sides();
    // This server offers tools only. If a resource or prompt is ever added,
    // this fails, and it needs its own cross-tenant tests here.
    expect((await rpc(a, "resources/list"))?.resources ?? []).toEqual([]);
    expect((await rpc(a, "resources/templates/list"))?.resourceTemplates ?? []).toEqual([]);
    expect((await rpc(a, "prompts/list"))?.prompts ?? []).toEqual([]);
    for (const uri of [`note://org:${b.orgId}:user:${b.userId}:note:1`, `order://${b.orgId}/1`]) {
      expect((await rpc(a, "resources/read", { uri }))?.contents).toBeUndefined();
    }
  });

  it("can't build one of B's KV keys", async () => {
    const { a, b } = sides();
    const tenant = await resolveTenant({ sub: a.userId, org_id: a.orgId });
    const ctx = { http: { authInfo: { extra: { tenant } } } } as never;
    for (const part of [`../org:${b.orgId}:settings`, `:org:${b.orgId}`, b.orgId]) {
      const key = tenantKey(ctx, part);
      expect(key.startsWith(`org:${a.orgId}:`), key).toBe(true);
      expect(await env.SETTINGS_KV.get(key)).toBeNull();
    }
    // A's settings tool answers from A's key although B's is cached beside it.
    await callTool(b, "update_company_settings", { currency: "EUR" });
    await callTool(b, "get_company_settings");
    expect((await callTool(a, "get_company_settings")).structuredContent.currency).not.toBe("EUR");
  });

  it("sees only its own rows in either database with the WHERE clause removed", async () => {
    const { a, b } = sides();
    const app = [env.HYPERDRIVE.connectionString, env.HYPERDRIVE_MEGAMART.connectionString];
    for (const connectionString of app) {
      await withDb(connectionString, async (db) => {
        const tables = (await db.query<{ name: string }>(
          `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
           WHERE schemaname IN ('public', 'staging') AND tablename <> 'schema_migrations'`,
        )).rows;
        expect(tables.length).toBeGreaterThanOrEqual(8);
        for (const { name } of tables) {
          await db.query("BEGIN");
          await db.query("SELECT set_config('app.tenant_id', $1, true)", [a.orgId]);
          const seen = (await db.query(`SELECT DISTINCT org_id FROM ${name}`)).rows.map((r) => r.org_id);
          expect(seen.filter((org) => org !== a.orgId), name).toEqual([]);
          await db.query("ROLLBACK");
          // And with no company set at all, nothing.
          expect((await db.query(`SELECT 1 FROM ${name} LIMIT 1`)).rowCount, name).toBe(0);
        }
        // A write with no WHERE clause reaches A's rows only.
        await db.query("BEGIN");
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [a.orgId]);
        const changed = await db.query("UPDATE orders SET org_id = org_id RETURNING org_id");
        expect(changed.rows.every((r) => r.org_id === a.orgId)).toBe(true);
        await db.query("ROLLBACK");
      });
    }
  });

  it("can't switch to, or forge a token for, B", async () => {
    const { a, b } = sides();
    const flow = await startConnect(a.email);
    expect((await post("/api/auth/organization/set-active", { organizationId: b.orgId }, flow.cookie)).status).toBe(403);
    const [head, body, signature] = a.accessToken.split(".") as [string, string, string];
    const claims = { ...JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))), org_id: b.orgId };
    const forged = btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(await status(`${head}.${forged}.${signature}`)).toBe(401);
  });
});

// Last, because it removes people.
describe.skipIf(!env.HAS_TEST_DB)("after removal", { timeout: 600_000 }, () => {
  it.each(["shared", "dedicated"] as const)("a person removed from the %s company is refused on the next call", async (tier) => {
    const home = companies[tier];
    const guest = companies[tier === "shared" ? "dedicated" : "shared"];
    // The other company's admin joins this one, connects to it, and is removed.
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(`m-${tier}`, home.orgId, guest.userId, new Date().toISOString()).run();
    const inside = await connectTo(guest.email, guest.userId, home.orgId);
    expect(await status(inside.accessToken)).toBe(200);

    expect((await callTool(home, "remove_member", { email: guest.email })).isError).toBeFalsy();
    for (const tool of ["who_am_i", "list_orders", "get_company_settings", "describe_schema"]) {
      expect(await status(inside.accessToken, tool), tool).toBe(403);
    }
    // Their own company still works.
    expect(await status(guest.accessToken)).toBe(200);
  });
});

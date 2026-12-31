// Step 06, prompt 6: the data matrix (book lesson 19.12). Company B tries
// every table and every tool, and must see all of its own data and nothing
// of company A's.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { COMPARISON_NAMES, QUESTION_NAMES } from "../src/sales-queries";
import { callTool as call, rpc, type SignedIn } from "./helpers";
import { asOwner, twoCompanies } from "./two-companies";

let a: SignedIn;
let b: SignedIn;

beforeAll(async () => {
  if (!env.HAS_TEST_DB) return;
  ({ a, b } = await twoCompanies());
}, 120_000);

/** As the Worker's role, with the company set (or not), always rolled back. */
async function asApp<T>(orgId: string | null, fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  db.on("error", () => {});
  await db.connect();
  try {
    await db.query("BEGIN");
    if (orgId) await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    return await fn(db);
  } finally {
    await db.query("ROLLBACK").catch(() => {});
    await db.end();
  }
}

// Read from the database, so a table added later is tried too.
const tables = () =>
  asOwner(async (db) => (await db.query<{ name: string; secured: boolean; forced: boolean; has_org: boolean }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relrowsecurity AS secured, c.relforcerowsecurity AS forced,
            EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = c.oid AND x.attname = 'org_id' AND NOT x.attisdropped) AS has_org
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging') AND c.relname <> 'schema_migrations'
     ORDER BY 1`,
  )).rows);

describe.skipIf(!env.HAS_TEST_DB)("data matrix: tables", { timeout: 300_000 }, () => {
  it("has forced row-level security and an org_id on every table", async () => {
    const all = await tables();
    expect(all.length).toBeGreaterThanOrEqual(6);
    expect(all.filter((t) => !t.secured || !t.forced || !t.has_org)).toEqual([]);
  });

  it("lets no company read, change, delete or write another's rows, and none at all without a company", async () => {
    const findings: string[] = [];
    for (const { name } of await tables()) {
      // A real row of A's, to try writing as somebody else.
      const row = await asOwner(async (db) =>
        (await db.query(`SELECT to_jsonb(t) AS j FROM ${name} t WHERE org_id = $1 LIMIT 1`, [a.orgId])).rows[0]?.j);
      expect(row, `${name} has no row for company A`).toBeDefined();

      for (const who of [b.orgId, null]) {
        const label = who ? "as company B" : "with no company";
        const reachable = (sql: string) =>
          asApp(who, async (db) => (await db.query(sql, [a.orgId])).rowCount ?? 0).catch((e) => {
            if (e.code === "42501") return 0; // no right to do it at all
            throw e;
          });
        if (await reachable(`SELECT 1 FROM ${name} WHERE org_id = $1`)) findings.push(`${name}: read ${label}`);
        if (await reachable(`UPDATE ${name} SET org_id = org_id WHERE org_id = $1`)) findings.push(`${name}: updated ${label}`);
        if (await reachable(`DELETE FROM ${name} WHERE org_id = $1`)) findings.push(`${name}: deleted ${label}`);

        const written = await asApp(who, (db) =>
          db.query(`INSERT INTO ${name} SELECT * FROM jsonb_populate_record(NULL::${name}, $1)`, [JSON.stringify(row)]),
        ).then(() => "accepted", (e) => e.code as string);
        // 42501 is "row-level security" or "permission denied". Any other
        // answer, such as a duplicate key, means the policy let the row in.
        if (written !== "42501") findings.push(`${name}: insert ${label} got ${written}`);
      }
    }
    expect(findings).toEqual([]);
  });

  it("gives neither role TRUNCATE, and the Worker's role no way around the policies", async () => {
    const found = await asOwner(async (db) => (await db.query(
      `SELECT 'truncate by ' || r.role || ' on ' || format('%I.%I', n.nspname, c.relname) AS problem
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
            (VALUES ('stockroom_app'), (current_user::text)) AS r(role)
       WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging') AND has_table_privilege(r.role, c.oid, 'TRUNCATE')
       UNION ALL
       SELECT 'SECURITY DEFINER function ' || p.oid::regprocedure
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_schema_privilege('stockroom_app', n.oid, 'USAGE') AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')
       UNION ALL
       SELECT 'view without security_invoker, or materialized view: ' || c.oid::regclass
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('v', 'm') AND n.nspname IN ('public', 'staging')
         AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
         AND (c.relkind = 'm' OR NOT coalesce(c.reloptions, '{}') && ARRAY['security_invoker=true', 'security_invoker=on'])`,
    )).rows);
    expect(found).toEqual([]);
  });
});

/** Every sales tool, each with arguments that reach for A's data where they can. */
const toolCalls = (): Record<string, Record<string, unknown>[]> => ({
  describe_schema: [{}],
  answer_business_question: QUESTION_NAMES.map((question) => ({ question, limit: 50 })),
  compare_designs: COMPARISON_NAMES.map((question) => ({ question })),
  list_orders: [{ limit: 50 }, { customer: "ZZA Ali Khan" }, { product: "ZZA LED Bulb 9W" }],
  get_sales_summary: ["month", "product", "customer"].map((group_by) => ({ group_by, limit: 50 })),
  get_company_settings: [{}],
  update_company_settings: [{ currency: "USD" }],
  create_order: [{ customer_email: "zza.ali.khan@zafartraders.pk", items: [{ product: "ZZA LED Bulb 9W", quantity: 1 }] }],
});
// These use only the sign-in database (D1); test/company-tools.test.ts covers them.
const NOT_SALES = ["invite_member", "list_company_members", "list_my_companies", "remove_member", "who_am_i"];

describe.skipIf(!env.HAS_TEST_DB)("data matrix: tools", { timeout: 300_000 }, () => {
  it("covers every tool the server offers", async () => {
    const offered = (await rpc(b, "tools/list")).tools.map((t: any) => t.name).sort();
    expect([...Object.keys(toolCalls()), ...NOT_SALES].sort()).toEqual(offered);
  });

  it("shows company B its own data through every tool, and never company A's", async () => {
    for (const [tool, argsList] of Object.entries(toolCalls())) {
      for (const args of argsList) {
        const reply = await call(b, tool, args);
        const said = JSON.stringify(reply);
        const where = `${tool} ${JSON.stringify(args)}`;
        // What B itself typed may be echoed back in an error.
        const typed = Object.values(args).join(" ") + " zza.ali.khan@zafartraders.pk ZZA LED Bulb 9W";
        const leaked = (said.match(/zza[ .][^"\\|,]*/gi) ?? []).filter((m) => !typed.toLowerCase().includes(m.toLowerCase().slice(0, 8)));
        expect(leaked, where).toEqual([]);
        expect(said, where).not.toContain(a.orgId);
      }
    }
    // Seeing nothing would also "leak nothing": B must see its own rows. A
    // query outside forTenant has no company set, and shows up here.
    for (const question of QUESTION_NAMES.filter((q) => q !== "unsold_products")) {
      const reply = await call(b, "answer_business_question", { question });
      expect(reply.structuredContent?.rows?.length, question).toBeGreaterThan(0);
    }
    for (const question of COMPARISON_NAMES) {
      const reply = await call(b, "compare_designs", { question });
      expect(reply.structuredContent.matchingRows, question).toBeGreaterThan(0);
    }
    expect((await call(b, "list_orders")).structuredContent.orders[0].customer).toContain("ZZB");
    expect((await call(b, "get_sales_summary", { group_by: "product" })).structuredContent.totals.orders).toBeGreaterThan(0);
    const made = await call(b, "create_order", { customer_email: "zzb.ali.khan@zafartraders.pk", items: [{ product: "ZZB LED Bulb 9W", quantity: 1 }] });
    expect(made.structuredContent.customer).toBe("ZZB Ali Khan");
  });

  it("answers for another company's data exactly as for data that doesn't exist", async () => {
    const reply = async (email: string, product: string) =>
      (await call(b, "create_order", { customer_email: email, items: [{ product, quantity: 1 }] })).content[0].text;
    const theirs = await reply("zza.ali.khan@zafartraders.pk", "ZZB LED Bulb 9W");
    const missing = await reply("qqq.ali.khan@zafartraders.pk", "ZZB LED Bulb 9W");
    expect(theirs.replace("zza.", "qqq.")).toBe(missing);
    const own = "zzb.ali.khan@zafartraders.pk";
    expect((await reply(own, "ZZA LED Bulb 9W")).replace("ZZA", "QQQ")).toBe(await reply(own, "QQQ LED Bulb 9W"));
  });
});

// Step 05, prompt 6: the three read-only sales tools, against a real Postgres.
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed.ts";
import { QUESTION_NAMES } from "../src/sales-queries";
import { ORIGIN, signInForToken, type SignedIn } from "./helpers";

async function rpc(who: SignedIn, method: string, params: Record<string, unknown> = {}) {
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
const call = (who: SignedIn, name: string, args: Record<string, unknown> = {}) =>
  rpc(who, "tools/call", { name, arguments: args });

let seeded: SignedIn;
let empty: SignedIn;

beforeAll(async () => {
  seeded = await signInForToken("seeded@example.com", "Seeded");
  empty = await signInForToken("empty@example.com", "Empty");
  if (!env.HAS_TEST_DB) return;
  const db = new Client({ connectionString: env.DATABASE_URL });
  db.on("error", () => {}); // closing the socket on Workers reports an error
  await db.connect();
  await seedCompany(db, seeded.orgId, () => {});
  await db.end();
}, 60_000);

describe("tool definitions", () => {
  it("offers the sales tools, all read-only, and none takes SQL or a company", async () => {
    const tools = (await rpc(seeded, "tools/list")).tools;
    expect(tools.map((t: any) => t.name).sort()).toEqual([
      "answer_business_question", "compare_designs", "describe_schema", "list_company_members", "who_am_i",
    ]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(Object.keys(tool.inputSchema.properties ?? {}).join()).not.toMatch(/sql|org|user/i);
    }
  });

  it("rejects a question that isn't on the list", async () => {
    const reply = await call(seeded, "answer_business_question", { question: "DROP TABLE orders" });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("monthly_revenue");
  });
});

describe.skipIf(!env.HAS_TEST_DB)("sales tools on a real database", { timeout: 30_000 }, () => {
  it("describes the five tables with their keys", async () => {
    const reply = await call(seeded, "describe_schema");
    const tables = reply.structuredContent.tables;
    expect(tables.map((t: any) => t.name)).toEqual(["categories", "customers", "order_items", "orders", "products"]);
    const orders = tables.find((t: any) => t.name === "orders");
    expect(orders.primaryKey).toBe("PRIMARY KEY (org_id, order_id)");
    expect(orders.foreignKeys[0]).toContain("FOREIGN KEY (org_id, customer_id)");
  });

  it("answers all ten questions for a seeded company", async () => {
    expect(QUESTION_NAMES).toHaveLength(10);
    for (const question of QUESTION_NAMES) {
      const reply = await call(seeded, "answer_business_question", { question });
      expect(reply.isError, question).toBeFalsy();
      if (question !== "unsold_products") expect(reply.structuredContent.rows.length, question).toBeGreaterThan(0);
    }
  }, 60_000);

  it("honours the limit and says when more rows exist", async () => {
    const reply = await call(seeded, "answer_business_question", { question: "top_products", limit: 3 });
    expect(reply.structuredContent.rows).toHaveLength(3);
    expect(reply.structuredContent.truncated).toBe(true);
  });

  it("gives another company none of this company's data", async () => {
    for (const question of QUESTION_NAMES) {
      const reply = await call(empty, "answer_business_question", { question });
      expect(reply.structuredContent.rows, question).toEqual([]);
    }
    const compared = await call(empty, "compare_designs", { question: "customer_cities" });
    expect(compared.structuredContent).toMatchObject({ flatOnly: [], normalizedOnly: [], matchingRows: 0, anomalies: [] });
  }, 60_000);

  it("shows the two cities the flat table gave one customer", async () => {
    const reply = await call(seeded, "compare_designs", { question: "customer_cities" });
    const flat = reply.structuredContent.flatOnly.find((r: any) => r.customer === "Ali Khan");
    expect(flat.cities).toBe("Karachi, Lahore");
    expect(reply.structuredContent.normalizedOnly).toContainEqual({ customer: "Ali Khan", cities: "Karachi" });
    expect(reply.structuredContent.anomalies.join()).toContain("Update anomaly: 2");
  });

  it("finds the same total revenue in both designs", async () => {
    const reply = await call(seeded, "compare_designs", { question: "total_revenue" });
    expect(reply.structuredContent).toMatchObject({ matchingRows: 1, flatOnly: [], normalizedOnly: [] });
  });
});

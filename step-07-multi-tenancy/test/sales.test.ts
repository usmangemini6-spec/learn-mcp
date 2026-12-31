// Step 05, prompt 6: the three read-only sales tools, against a real Postgres.
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed.ts";
import { QUESTION_NAMES } from "../src/sales-queries";
import { callTool as call, rpc, signInForToken, type SignedIn } from "./helpers";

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
  it("marks exactly the writing tools as writing, and none takes SQL or a company", async () => {
    const tools = (await rpc(seeded, "tools/list")).tools;
    expect(tools.map((t: any) => t.name).sort()).toEqual([
      "answer_business_question", "compare_designs", "create_order", "describe_schema", "get_company_settings",
      "get_sales_summary", "invite_member", "list_company_members", "list_my_companies", "list_orders",
      "remove_member", "update_company_settings", "who_am_i",
    ]);
    for (const tool of tools) {
      const writes = ["create_order", "invite_member", "remove_member", "update_company_settings"];
      const destroys = ["remove_member", "update_company_settings"];
      expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: !writes.includes(tool.name), destructiveHint: destroys.includes(tool.name) });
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

  const pages = async (filters: Record<string, unknown>) => {
    const orders: any[] = [];
    let cursor: string | null = null;
    do {
      const reply: any = await call(seeded, "list_orders", { ...filters, limit: 50, ...(cursor ? { cursor } : {}) });
      expect(reply.isError).toBeFalsy();
      orders.push(...reply.structuredContent.orders);
      cursor = reply.structuredContent.nextCursor;
    } while (cursor);
    return orders;
  };

  it("pages through every order once, newest first, and the summaries agree", async () => {
    const orders = await pages({});
    const summary = (await call(seeded, "get_sales_summary", { group_by: "month", limit: 50 })).structuredContent;
    expect(new Set(orders.map((o) => o.order_id)).size).toBe(orders.length);
    expect(orders.length).toBe(summary.totals.orders);
    const keys = orders.map((o) => `${o.order_date}#${String(o.order_id).padStart(9, "0")}`);
    expect(keys).toEqual([...keys].sort().reverse());
    expect(orders.reduce((sum, o) => sum + o.total, 0)).toBeCloseTo(summary.totals.revenue, 2);
    for (const group_by of ["product", "customer"]) {
      const reply = await call(seeded, "get_sales_summary", { group_by, limit: 50 });
      expect(reply.structuredContent.totals).toEqual(summary.totals);
      expect(reply.structuredContent.rows.length).toBeGreaterThan(0);
    }
  }, 60_000);

  it("filters orders by date, customer and product", async () => {
    const [first] = (await call(seeded, "list_orders", { limit: 1 })).structuredContent.orders;
    const product = first.items.split(", ")[0].replace(/^\d+ x /, "");
    const found = await pages({ from: first.order_date, to: first.order_date, customer: first.customer.toUpperCase(), product });
    expect(found.map((o) => o.order_id)).toContain(first.order_id);
    for (const order of found) {
      expect(order).toMatchObject({ order_date: first.order_date, customer: first.customer });
      expect(order.items).toContain(product);
    }
  }, 60_000);

  it("shows another company nothing, even with this company's cursor", async () => {
    const cursor = (await call(seeded, "list_orders", { limit: 1 })).structuredContent.nextCursor;
    const list = await call(empty, "list_orders", { cursor });
    expect(list.structuredContent).toEqual({ orders: [], nextCursor: null });
    const summary = await call(empty, "get_sales_summary", { group_by: "customer" });
    expect(summary.structuredContent).toMatchObject({ rows: [], totals: { orders: 0, units: 0, revenue: 0 } });
  });

  it("explains a bad cursor or a backwards date range", async () => {
    for (const args of [{ cursor: "nonsense" }, { from: "2026-02-01", to: "2026-01-01" }]) {
      const reply = await call(seeded, "list_orders", args);
      expect(reply.isError).toBe(true);
    }
  });
});

// Last, because these add orders to the seeded company.
describe.skipIf(!env.HAS_TEST_DB)("create_order", { timeout: 30_000 }, () => {
  const email = "ali.khan@zafartraders.pk";
  const product = "LED Bulb 9W";
  const orderCount = async () =>
    (await call(seeded, "get_sales_summary", { group_by: "month" })).structuredContent.totals.orders as number;
  const owner = async (sql: string) => {
    const db = new Client({ connectionString: env.DATABASE_URL });
    db.on("error", () => {});
    await db.connect();
    try {
      return (await db.query(sql)).rows;
    } finally {
      await db.end();
    }
  };

  it("saves the order at the catalog price and lists it", async () => {
    const [{ price }] = await owner(`SELECT catalog_price::float8 AS price FROM products WHERE org_id = '${seeded.orgId}' AND name = '${product}'`);
    const reply = await call(seeded, "create_order", { customer_email: email.toUpperCase(), items: [{ product, quantity: 3 }] });
    expect(reply.isError).toBeFalsy();
    expect(reply.structuredContent).toMatchObject({ lines: [{ product, quantity: 3, unit_price: price }], total: price * 3 });
    const listed = (await call(seeded, "list_orders", { from: reply.structuredContent.order_date })).structuredContent.orders;
    expect(listed.map((o: any) => o.order_id)).toContain(reply.structuredContent.order_id);
  });

  it("gives orders made at the same moment different numbers", async () => {
    const replies = await Promise.all([1, 2, 3].map((quantity) =>
      call(seeded, "create_order", { customer_email: email, items: [{ product, quantity }] })));
    expect(new Set(replies.map((r) => r.structuredContent.order_id)).size).toBe(3);
  });

  it("refuses bad input with a message that says how to fix it, and saves nothing", async () => {
    const before = await orderCount();
    const line = { product, quantity: 1 };
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ customer_email: "nobody@example.com", items: [line] }, /No customer/],
      [{ customer_email: email, items: [line, { product: "Flying Carpet", quantity: 1 }] }, /Flying Carpet/],
      [{ customer_email: email, items: [{ product, quantity: 0 }] }, /at least 1/],
      [{ customer_email: email, items: [line, line] }, /once/],
      [{ customer_email: email, items: [] }, /at least one/],
      [{ customer_email: email, items: [{ ...line, unit_price: 1 }] }, /unit_price/],
    ];
    for (const [args, message] of bad) {
      const reply = await call(seeded, "create_order", args);
      expect(reply.isError, message.source).toBe(true);
      expect(reply.content[0].text).toMatch(message);
    }
    expect(await orderCount()).toBe(before);
  }, 60_000);

  it("keeps no half order when a line fails in the database", async () => {
    const before = await owner(`SELECT count(*)::int AS n FROM orders WHERE org_id = '${seeded.orgId}'`);
    // Only in this throwaway test database: make one quantity fail on insert.
    await owner("ALTER TABLE order_items ADD CONSTRAINT test_fail CHECK (quantity <> 777) NOT VALID");
    const reply = await call(seeded, "create_order", { customer_email: email, items: [{ product, quantity: 777 }] });
    expect(reply.isError).toBe(true);
    expect(await owner(`SELECT count(*)::int AS n FROM orders WHERE org_id = '${seeded.orgId}'`)).toEqual(before);
    await owner("ALTER TABLE order_items DROP CONSTRAINT test_fail");
  });

  it("can't order for another company's customer", async () => {
    const reply = await call(empty, "create_order", { customer_email: email, items: [{ product, quantity: 1 }] });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(/No customer/);
  });
});

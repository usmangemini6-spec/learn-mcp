// The sales tools. The model never sends SQL: they run the fixed statements
// in sales-queries.ts and sales-orders.ts, scoped to the company of the signed-in caller.
import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { forTenant } from "./tenant-router";
import { createOrder, OrderError } from "./sales-orders";
import {
  ANOMALIES, BUSINESS_TABLES, COLUMNS_SQL, COMPARISONS, COMPARISON_NAMES, KEYS_SQL,
  LIST_ORDERS_SQL, QUESTIONS, QUESTION_NAMES, SUMMARIES, TOTALS_SQL, type Row,
} from "./sales-queries";

const Rows = z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])));

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const NO_DATA = "Your company has no sales data yet.";

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

const day = (name: string) => z.iso.date(`${name} must be a date written YYYY-MM-DD.`).optional();
const PERIOD = {
  from: day("from").describe("Only orders on or after this date (YYYY-MM-DD)."),
  to: day("to").describe("Only orders on or before this date (YYYY-MM-DD)."),
};
const FIGURES = { orders: z.number(), units: z.number(), revenue: z.number() };

// The cursor is only a position in the list. It holds no company, so editing
// it can't reach another company's rows: that still comes from the token.
const Position = z.tuple([z.iso.date(), z.number().int()]);
const toCursor = (date: string, id: number) => btoa(JSON.stringify([date, id]));
function fromCursor(cursor: string) {
  try {
    return Position.parse(JSON.parse(atob(cursor)));
  } catch {
    return null;
  }
}

const backwards = (from?: string, to?: string) => Boolean(from && to && from > to);
const BACKWARDS = "from is later than to. Swap the two dates.";

// Logs the error's code only: Postgres puts row values in its messages.
function logFailure(what: string, error: unknown) {
  console.error(what, (error as { code?: string }).code ?? (error as Error).name);
}

// Runs one tool's database work for the caller's company. The model gets a
// short message with no database details in it.
async function withSales<T>(ctx: Parameters<typeof forTenant>[0], work: (db: Client, orgId: string) => Promise<T>) {
  try {
    return await forTenant(ctx, work);
  } catch (error) {
    logFailure("Sales database query failed:", error);
    return toolError("The sales database couldn't answer just now. Try the same request again in a moment.");
  }
}

const table = (rows: Row[]) => rows.map((r) => `- ${Object.values(r).join(" | ")}`).join("\n");

export function registerSalesTools(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Show the sales database design: each table's columns, primary key, foreign keys and other constraints. " +
        "Use this when the user asks what data exists, how tables relate, or why the design is normalized. " +
        "It returns no sales records; for figures use answer_business_question.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(z.object({
          name: z.string(),
          columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
          primaryKey: z.string(),
          foreignKeys: z.array(z.string()),
          constraints: z.array(z.string()),
        })),
      }),
      annotations: READ_ONLY,
    },
    async (_args, ctx) => withSales(ctx, async (db) => {
      const columns = await db.query<{ table: string; name: string; type: string; nullable: boolean }>(COLUMNS_SQL, [BUSINESS_TABLES]);
      const keys = await db.query<{ table: string; kind: string; definition: string }>(KEYS_SQL, [BUSINESS_TABLES]);
      const tables = BUSINESS_TABLES.map((name) => {
        const own = keys.rows.filter((k) => k.table === name);
        const of = (...kinds: string[]) => own.filter((k) => kinds.includes(k.kind)).map((k) => k.definition);
        return {
          name,
          columns: columns.rows.filter((c) => c.table === name).map(({ name, type, nullable }) => ({ name, type, nullable })),
          primaryKey: of("p")[0] ?? "",
          foreignKeys: of("f"),
          constraints: of("u", "c"),
        };
      });
      const text = tables
        .map((t) => `${t.name}: ${t.columns.map((c) => c.name).join(", ")}. ${t.primaryKey}. ${t.foreignKeys.join("; ")}`)
        .join("\n");
      return { content: [{ type: "text" as const, text }], structuredContent: { tables } };
    }),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed questions about your company's sales, such as monthly revenue, top products or best customers. " +
        "Use this for any question about sales figures, customers or products. Pick the closest question; " +
        "if none fits, say so instead of guessing. You cannot send SQL.",
      inputSchema: z.object({
        question: z
          .enum(QUESTION_NAMES, { error: `question must be one of: ${QUESTION_NAMES.join(", ")}.` })
          .describe(Object.entries(QUESTIONS).map(([name, q]) => `${name}: ${q.about}`).join("; ")),
        limit: z
          .number().int()
          .min(1, "limit must be at least 1.")
          .max(50, "limit can be at most 50.")
          .default(24)
          .describe("The most rows to return, from 1 to 50. Use a small number such as 5 for a 'top 5'."),
      }),
      outputSchema: z.object({ question: z.string(), rows: Rows, truncated: z.boolean() }),
      annotations: READ_ONLY,
    },
    async ({ question, limit }, ctx) => {
      return withSales(ctx, async (db, orgId) => {
        // Ask for one row more than wanted, to know whether there are more.
        const result = await db.query<Row>(QUESTIONS[question].sql, [orgId, limit + 1]);
        const rows = result.rows.slice(0, limit);
        const truncated = result.rows.length > limit;
        const text = rows.length
          ? `${QUESTIONS[question].about} (${rows.length} row(s)${truncated ? ", more exist" : ""}):\n${table(rows)}`
          : question === "unsold_products" ? "No unsold products found for your company." : NO_DATA;
        return { content: [{ type: "text" as const, text }], structuredContent: { question, rows, truncated } };
      });
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List your company's individual orders, newest first, one page at a time, each with its date, customer, " +
        "items and total. Filter by date range, customer or product. To get the next page, call again with the " +
        "same filters and the nextCursor from the last reply. For totals use get_sales_summary.",
      inputSchema: z.object({
        ...PERIOD,
        customer: z.string().trim().min(1).max(100).optional()
          .describe("A customer's full name or email, exactly (capitals don't matter)."),
        product: z.string().trim().min(1).max(100).optional()
          .describe("A product's full name, exactly. Returns orders that contain it."),
        limit: z.number().int()
          .min(1, "limit must be at least 1.").max(50, "limit can be at most 50.")
          .default(20).describe("Orders per page, from 1 to 50."),
        cursor: z.string().max(200).optional().describe("nextCursor from the previous page."),
      }),
      outputSchema: z.object({
        orders: z.array(z.object({
          order_id: z.number(), order_date: z.string(), customer: z.string(), items: z.string(), total: z.number(),
        })),
        nextCursor: z.string().nullable(),
      }),
      annotations: READ_ONLY,
    },
    async ({ from, to, customer, product, limit, cursor }, ctx) => {
      if (backwards(from, to)) return toolError(BACKWARDS);
      const after = cursor ? fromCursor(cursor) : undefined;
      if (after === null) return toolError("That cursor isn't valid. Use nextCursor from the last reply, or leave it out to start again.");
      return withSales(ctx, async (db, orgId) => {
        // One row more than wanted, to know whether there is another page.
        const result = await db.query<{ order_id: number; order_date: string; customer: string; items: string; total: number }>(
          LIST_ORDERS_SQL,
          [orgId, from ?? null, to ?? null, customer ?? null, product ?? null, after?.[0] ?? null, after?.[1] ?? null, limit + 1],
        );
        const orders = result.rows.slice(0, limit);
        const last = orders.at(-1);
        const nextCursor = result.rows.length > limit && last ? toCursor(last.order_date, last.order_id) : null;
        const text = orders.length
          ? `${orders.length} order(s), newest first:\n${table(orders)}` +
            (nextCursor ? `\nMore orders exist. nextCursor: ${nextCursor}` : "\nNo more orders.")
          : "No orders match. Customer and product names must be exact.";
        return { content: [{ type: "text" as const, text }], structuredContent: { orders, nextCursor } };
      });
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Total your company's orders, units and revenue by month, product or customer, optionally for a date range. " +
        "Use this for totals over a period. For single orders use list_orders.",
      inputSchema: z.object({
        group_by: z.enum(["month", "product", "customer"], { error: "group_by must be month, product or customer." })
          .describe("month lists newest first; product and customer list the highest revenue first."),
        ...PERIOD,
        limit: z.number().int()
          .min(1, "limit must be at least 1.").max(50, "limit can be at most 50.")
          .default(24).describe("The most groups to return, from 1 to 50."),
      }),
      outputSchema: z.object({
        groupBy: z.string(),
        rows: Rows,
        totals: z.object(FIGURES).describe("Totals for the whole period, including groups not returned."),
        truncated: z.boolean(),
      }),
      annotations: READ_ONLY,
    },
    async ({ group_by, from, to, limit }, ctx) => {
      if (backwards(from, to)) return toolError(BACKWARDS);
      return withSales(ctx, async (db, orgId) => {
        const period = [orgId, from ?? null, to ?? null];
        const result = await db.query<Row>(SUMMARIES[group_by], [...period, limit + 1]);
        const totals = (await db.query<{ orders: number; units: number; revenue: number }>(TOTALS_SQL, period)).rows[0]!;
        const rows = result.rows.slice(0, limit);
        const truncated = result.rows.length > limit;
        const text = rows.length
          ? `Sales by ${group_by} (orders, units, revenue)${truncated ? ", more groups exist" : ""}:\n${table(rows)}\n` +
            `Whole period: ${totals.orders} orders, ${totals.units} units, revenue ${totals.revenue}.`
          : "No sales in that period.";
        return { content: [{ type: "text" as const, text }], structuredContent: { groupBy: group_by, rows, totals, truncated } };
      });
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for one of your company's existing customers, dated today, at current catalog " +
        "prices. This saves data. Confirm the customer, products and quantities with the user first. Each call " +
        "creates a new order: after an unclear failure, check list_orders before calling again. It can't add " +
        "customers or products, set a price or date, or change an existing order.",
      // strictObject: an extra field such as a price is refused, not ignored.
      inputSchema: z.strictObject({
        customer_email: z.string().trim().max(200).pipe(z.email("customer_email must be an email address."))
          .describe("The email of an existing customer."),
        items: z.array(z.strictObject({
          product: z.string().trim().min(1, "product can't be empty.").max(100).describe("The exact catalog product name."),
          quantity: z.number().int("quantity must be a whole number.")
            .min(1, "quantity must be at least 1.").max(10000, "quantity can be at most 10000."),
        }))
          .min(1, "An order needs at least one item.").max(50, "An order can have at most 50 items.")
          .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length,
            "Each product can appear once. Add its quantities together."),
      }),
      outputSchema: z.object({
        order_id: z.number(), order_date: z.string(), customer: z.string(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number() })),
        total: z.number(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_email, items }, ctx) => {
      try {
        const order = await forTenant(ctx, (db, orgId) => createOrder(db, orgId, customer_email, items));
        const lines = order.lines.map((l) => `- ${l.quantity} x ${l.product} at ${l.unit_price}`).join("\n");
        const text = `Order ${order.order_id} created for ${order.customer} on ${order.order_date}, total ${order.total}:\n${lines}`;
        return { content: [{ type: "text" as const, text }], structuredContent: { ...order } };
      } catch (error) {
        if (error instanceof OrderError) return toolError(`${error.message} Nothing was saved.`);
        logFailure("create_order failed:", error);
        return toolError("The order couldn't be saved just now. Check list_orders for it before trying again.");
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Run one question against both the old flat spreadsheet table and the normalized tables, and report where " +
        "they differ and which anomalies the flat design has. Use this when the user asks why the old spreadsheet " +
        "was wrong or inconsistent (for example a customer with two cities), or why the data was normalized. " +
        "For ordinary sales figures use answer_business_question.",
      inputSchema: z.object({
        question: z
          .enum(COMPARISON_NAMES, { error: `question must be one of: ${COMPARISON_NAMES.join(", ")}.` })
          .describe("What to compare. customer_cities shows customers who have two cities in the flat table."),
      }),
      outputSchema: z.object({
        question: z.string(),
        flatOnly: Rows.describe("Rows the flat table returns that the normalized tables don't."),
        normalizedOnly: Rows.describe("Rows the normalized tables return that the flat table doesn't."),
        matchingRows: z.number(),
        explanation: z.string(),
        anomalies: z.array(z.string()),
      }),
      annotations: READ_ONLY,
    },
    async ({ question }, ctx) => {
      return withSales(ctx, async (db, orgId) => {
        const { flat, normalized, why } = COMPARISONS[question];
        const before = (await db.query<Row>(flat, [orgId])).rows;
        const after = (await db.query<Row>(normalized, [orgId])).rows;
        const key = (r: Row) => JSON.stringify(Object.values(r));
        const flatKeys = new Set(before.map(key));
        const afterKeys = new Set(after.map(key));
        const flatOnly = before.filter((r) => !afterKeys.has(key(r)));
        const normalizedOnly = after.filter((r) => !flatKeys.has(key(r)));
        const matchingRows = before.length - flatOnly.length;

        const anomalies: string[] = [];
        for (const anomaly of ANOMALIES) {
          const { rows } = await db.query<{ n: number }>(anomaly.sql, [orgId]);
          if (rows[0]!.n > 0) anomalies.push(anomaly.text(rows[0]!.n));
        }
        if (before.length) anomalies.push("Insert anomaly: the flat table can't record a product or customer until there is a sale.");

        const text = before.length || after.length
          ? [
              why,
              `${matchingRows} row(s) match.`,
              flatOnly.length ? `Only in the flat table:\n${table(flatOnly)}` : "",
              normalizedOnly.length ? `Only in the normalized tables:\n${table(normalizedOnly)}` : "",
              ...anomalies,
            ].filter(Boolean).join("\n")
          : NO_DATA;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { question, flatOnly, normalizedOnly, matchingRows, explanation: why, anomalies },
        };
      });
    },
  );
}

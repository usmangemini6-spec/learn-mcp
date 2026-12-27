// The three read-only sales tools. They only choose among the fixed queries
// in sales-queries.ts, scoped to the company of the signed-in caller.
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { callerOf } from "./caller";
import { withDb } from "./db";
import {
  ANOMALIES, BUSINESS_TABLES, COLUMNS_SQL, COMPARISONS, COMPARISON_NAMES, KEYS_SQL,
  QUESTIONS, QUESTION_NAMES, type Row,
} from "./sales-queries";

const Rows = z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])));

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const NO_DATA = "Your company has no sales data yet.";

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Runs one tool's database work. The real error goes to our logs; the model
// gets a short message with no connection details in it.
async function withSales<T>(work: (db: Client) => Promise<T>) {
  try {
    return await withDb(env.HYPERDRIVE.connectionString, work);
  } catch (error) {
    console.error("Sales database query failed:", error);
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
    async () => withSales(async (db) => {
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
      const { orgId } = callerOf(ctx);
      return withSales(async (db) => {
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
      const { orgId } = callerOf(ctx);
      return withSales(async (db) => {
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

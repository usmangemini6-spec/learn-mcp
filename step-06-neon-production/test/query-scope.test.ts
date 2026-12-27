// Step 06, prompt 6: the check of the queries themselves. Row-level security
// hides a forgotten "org_id = $1", so the data matrix can't see it. Here each
// query runs twice: as the owner, who skips the policies, and as the Worker's
// role with them on. A query that names the company answers the same both
// times; one that doesn't picks up the other company's rows as the owner.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { createOrder } from "../src/sales-orders";
import { ANOMALIES, COMPARISONS, LIST_ORDERS_SQL, QUESTIONS, SUMMARIES, TOTALS_SQL } from "../src/sales-queries";
import type { SignedIn } from "./helpers";
import { asOwner, twoCompanies } from "./two-companies";

let a: SignedIn;
let b: SignedIn;

beforeAll(async () => {
  if (!env.HAS_TEST_DB) return;
  ({ a, b } = await twoCompanies());
}, 120_000);

/** Runs inside a rolled-back transaction, as the owner or as the Worker's role. */
async function inside<T>(connectionString: string, fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString });
  db.on("error", () => {});
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [b.orgId]);
    return await fn(db);
  } finally {
    await db.query("ROLLBACK").catch(() => {});
    await db.end();
  }
}

const cases = (): [string, string, unknown[]][] => {
  const list = [null, null, null, null, null, null, 1000]; // $2 to $8
  return [
    ...Object.entries(QUESTIONS).map(([n, q]): [string, string, unknown[]] => [`question ${n}`, q.sql, [b.orgId, 1000]]),
    ...Object.entries(COMPARISONS).flatMap(([n, c]): [string, string, unknown[]][] => [
      [`comparison ${n} (flat)`, c.flat, [b.orgId]],
      [`comparison ${n} (normalized)`, c.normalized, [b.orgId]],
    ]),
    ...ANOMALIES.map((q, i): [string, string, unknown[]] => [`anomaly ${i}`, q.sql, [b.orgId]]),
    ["list_orders", LIST_ORDERS_SQL, [b.orgId, ...list]],
    ...Object.entries(SUMMARIES).map(([n, sql]): [string, string, unknown[]] => [`summary ${n}`, sql, [b.orgId, null, null, 1000]]),
    ["totals", TOTALS_SQL, [b.orgId, null, null]],
  ];
};

describe.skipIf(!env.HAS_TEST_DB)("every query names the company", { timeout: 180_000 }, () => {
  it("is checked as a role that really does skip row-level security", async () => {
    const rows = await asOwner(async (db) => (await db.query("SELECT rolbypassrls OR rolsuper AS skips FROM pg_roles WHERE rolname = current_user")).rows);
    expect(rows).toEqual([{ skips: true }]);
  });

  it("gives the same rows with and without the policies", async () => {
    const different: string[] = [];
    await inside(env.DATABASE_URL, (owner) =>
      inside(env.HYPERDRIVE.connectionString, async (app) => {
        for (const [name, sql, values] of cases()) {
          const unguarded = JSON.stringify((await owner.query(sql, values)).rows);
          const guarded = JSON.stringify((await app.query(sql, values)).rows);
          if (unguarded !== guarded) different.push(name);
        }
      }));
    expect(different).toEqual([]);
  });

  it("creates an order the same way with and without the policies", async () => {
    // Give A higher numbers than B, so a max() over every company shows.
    await asOwner((db) => db.query(
      "INSERT INTO orders (org_id, order_id, customer_id, order_date) SELECT org_id, 900000, min(customer_id), CURRENT_DATE FROM customers WHERE org_id = $1 GROUP BY org_id",
      [a.orgId],
    ));
    const email = "zzb.ali.khan@zafartraders.pk";
    const lines = [{ product: "ZZB LED Bulb 9W", quantity: 1 }];
    const unguarded = await inside(env.DATABASE_URL, (db) => createOrder(db, b.orgId, email, lines));
    const guarded = await inside(env.HYPERDRIVE.connectionString, (db) => createOrder(db, b.orgId, email, lines));
    expect(unguarded).toEqual(guarded);
    // A's customer is unknown to B even when nothing but the query says so.
    await expect(inside(env.DATABASE_URL, (db) => createOrder(db, b.orgId, "zza.ali.khan@zafartraders.pk", lines)))
      .rejects.toThrow(/No customer/);
  });
});

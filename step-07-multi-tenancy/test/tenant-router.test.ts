// Step 07, prompt 4: shared and dedicated companies. The second test database
// plays the enterprise company's own one.
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed.ts";
import salesQueries from "../src/sales-queries.ts?raw";
import salesOrders from "../src/sales-orders.ts?raw";
import salesTools from "../src/sales-tools.ts?raw";
import { callTool, ORIGIN, signInForToken, type SignedIn } from "./helpers";

async function query(connectionString: string, sql: string, values: unknown[] = []) {
  const db = new Client({ connectionString });
  db.on("error", () => {}); // closing the socket on Workers reports an error
  await db.connect();
  try {
    return (await db.query(sql, values)).rows;
  } finally {
    await db.end();
  }
}

async function seed(connectionString: string, orgId: string) {
  const db = new Client({ connectionString });
  db.on("error", () => {});
  await db.connect();
  try {
    await seedCompany(db, orgId, () => {});
  } finally {
    await db.end();
  }
}

const place = (who: SignedIn, tier: string, binding: string | null) =>
  query(env.DATABASE_URL, "INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)", [who.orgId, tier, binding]);

const orders = async (database: string, who: SignedIn) =>
  Number((await query(database, "SELECT count(*) AS n FROM orders WHERE org_id = $1", [who.orgId]))[0].n);

const anOrder = { customer_email: "ali.khan@zafartraders.pk", items: [{ product: "LED Bulb 9W", quantity: 1 }] };

describe.skipIf(!env.HAS_TEST_DB)("tenant router", { timeout: 120_000 }, () => {
  it("sends an enterprise company to its own database and everyone else to the shared one", async () => {
    const small = await signInForToken("small@example.com", "Small");
    const big = await signInForToken("big@example.com", "Big");
    await seed(env.DATABASE_URL, small.orgId);
    await seed(env.DATABASE_URL_MEGAMART, big.orgId);
    await place(big, "enterprise", "HYPERDRIVE_MEGAMART");

    const before = { small: await orders(env.DATABASE_URL, small), big: await orders(env.DATABASE_URL_MEGAMART, big) };
    for (const who of [small, big]) {
      expect((await callTool(who, "create_order", anOrder)).isError).toBeFalsy();
    }
    expect(await orders(env.DATABASE_URL, small)).toBe(before.small + 1);
    expect(await orders(env.DATABASE_URL_MEGAMART, big)).toBe(before.big + 1);
    // Neither left anything in the other's database.
    expect(await orders(env.DATABASE_URL_MEGAMART, small)).toBe(0);
    expect(await orders(env.DATABASE_URL, big)).toBe(0);
  });

  it("refuses an enterprise company with an unknown database, without using the shared one", async () => {
    const lost = await signInForToken("lost@example.com", "Lost");
    await seed(env.DATABASE_URL, lost.orgId); // data it must NOT be shown
    await place(lost, "enterprise", "HYPERDRIVE_NOBODY");
    const res = await exports.default.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { host: "localhost:5173", authorization: `Bearer ${lost.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("HYPERDRIVE");
  });

  it("can't be given an enterprise row with no database at all", async () => {
    const me = await signInForToken("blank@example.com", "Blank");
    await expect(place(me, "enterprise", null)).rejects.toThrow(/check constraint/);
  });

  it("lets the Worker read the tenants table but not change it", async () => {
    await expect(query(env.HYPERDRIVE.connectionString, "UPDATE tenants SET tier = 'shared'")).rejects.toThrow(/permission denied/);
  });
});

describe("tool code", () => {
  it("never mentions a tier or a database", () => {
    for (const source of [salesTools, salesQueries, salesOrders]) {
      expect(source).not.toMatch(/\btier\b|enterprise|HYPERDRIVE|inTransaction|\.database\b/);
    }
  });
});

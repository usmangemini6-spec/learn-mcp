// Step 06, prompt 3: the Worker's database role has only the rights it needs.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

async function query<T extends Record<string, unknown>>(connectionString: string, sql: string) {
  const db = new Client({ connectionString });
  db.on("error", () => {}); // closing the socket on Workers reports an error
  await db.connect();
  try {
    return (await db.query<T>(sql)).rows;
  } finally {
    await db.end();
  }
}

describe.skipIf(!env.HAS_TEST_DB)("the connector role", { timeout: 30_000 }, () => {
  it("can't bypass row-level security", async () => {
    const rows = await query(env.DATABASE_URL, "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'stockroom_app'");
    expect(rows).toEqual([{ rolbypassrls: false, rolsuper: false }]);
  });

  // What the Worker really connects as, through the Hyperdrive binding.
  it("is what the Worker connects as, with no way around the policies", async () => {
    const rows = await query(
      env.HYPERDRIVE.connectionString,
      `SELECT r.rolbypassrls,
              pg_has_role(current_user, 'stockroom_app', 'member') AS app,
              EXISTS (SELECT 1 FROM pg_roles s WHERE s.rolbypassrls AND pg_has_role(current_user, s.oid, 'member')) AS reaches_bypass,
              has_schema_privilege('public', 'CREATE') OR has_schema_privilege('staging', 'CREATE') AS creates,
              has_table_privilege('orders', 'TRUNCATE') AS truncates
       FROM pg_roles r WHERE r.rolname = current_user`,
    );
    expect(rows).toEqual([{ rolbypassrls: false, app: true, reaches_bypass: false, creates: false, truncates: false }]);
  });

  it("is refused when it tries to change the schema", async () => {
    await expect(query(env.HYPERDRIVE.connectionString, "ALTER TABLE orders ADD COLUMN x int")).rejects.toThrow(/must be owner/);
  });
});

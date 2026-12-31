// A new pg Client for each request, pointed at Hyperdrive. Hyperdrive keeps
// the real connections to Neon open and pools them, so this connect is cheap.
// It lends a pooled connection for one transaction at a time, so never rely
// on a setting made outside the transaction that uses it.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { tenantOf, type TenantContext } from "./tenant";

async function withDb<T>(
  databaseUrl: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
  // pg emits "error" on a connection that drops while idle (a network
  // blip, Neon's compute scaling down between requests). Without a
  // listener, Node treats that as an unhandled error and crashes the
  // whole Worker instance. Logging it here keeps one dropped connection
  // from taking down requests that have nothing to do with it.
  // Once we are closing the connection ourselves, pg on Workers reports
  // "socket has been closed". That is expected, so it isn't logged.
  let closing = false;
  client.on("error", (err) => {
    if (!closing) console.error("Postgres connection error:", err.message);
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end();
  }
}

/**
 * The only way to reach the sales database. Opens a transaction, sets the
 * company from the verified token (never from a tool's arguments) and runs
 * the work inside it. The "true" makes the setting end with the transaction,
 * so a pooled connection never carries one company into the next call.
 */
export async function forTenant<T>(
  ctx: TenantContext,
  fn: (db: Client, orgId: string) => Promise<T>,
): Promise<T> {
  const { orgId } = tenantOf(ctx);
  return withDb(env.HYPERDRIVE.connectionString, async (db) => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await fn(db, orgId);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      // Keep the first error: a rollback can fail too if the connection dropped.
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

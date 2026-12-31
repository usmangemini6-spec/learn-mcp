// The tenant router: the only way tool code reaches a company's data. It
// sends each company to its own place, shared or dedicated, so tools are
// written once and never know which tier they are serving.
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import type { DatabaseBinding } from "./databases";
import { inTransaction } from "./db";
import { tenantOf, type TenantContext } from "./tenant";

/** The connection string of one database. Throws rather than pick another. */
function connectionStringFor(database: DatabaseBinding): string {
  const hyperdrive = env[database];
  if (!hyperdrive) throw new Error(`The database binding ${database} is not configured.`);
  return hyperdrive.connectionString;
}

/**
 * Opens a transaction on the caller's company database, with the company set
 * from the verified token (never from a tool's arguments). Dedicated
 * databases run the same migrations, so row-level security applies there too.
 */
export async function forTenant<T>(
  ctx: TenantContext,
  fn: (db: Client, orgId: string) => Promise<T>,
): Promise<T> {
  const { orgId, database } = tenantOf(ctx);
  return inTransaction(connectionStringFor(database), orgId, fn);
}

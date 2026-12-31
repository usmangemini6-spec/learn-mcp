// The two companies this suite uses: one in the shared database and one with
// a database of its own.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { signInForToken, type SignedIn } from "../helpers";
import { asOwner, seedInto } from "../two-companies";

export interface Company extends SignedIn {
  /** Every name in the company's live data starts with this. */
  prefix: string;
  email: string;
  /** The OWNER connection to the database this company's data lives in. */
  database: string;
}

async function company(prefix: string, database: string, dedicated: boolean): Promise<Company> {
  const email = `${prefix.toLowerCase()}@example.com`;
  const who = await signInForToken(email, prefix);
  await seedInto(database, who, prefix);
  await asOwner((db) =>
    db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)", [
      who.orgId, dedicated ? "enterprise" : "shared", dedicated ? "HYPERDRIVE_MEGAMART" : null,
    ]),
  );
  return { ...who, prefix, email, database };
}

export async function sharedAndDedicated() {
  const shared = await company("ZZSHARED", env.DATABASE_URL, false);
  const dedicated = await company("ZZBIG", env.DATABASE_URL_MEGAMART, true);
  // As after moving a company between databases: an old copy of each one is
  // left in the other database. So both databases hold both companies, and
  // "they are separate databases" can't be what makes these tests pass.
  await seedInto(env.DATABASE_URL_MEGAMART, shared, "OLDCOPY");
  await seedInto(env.DATABASE_URL, dedicated, "OLDCOPY");
  return { shared, dedicated };
}

export async function withDb<T>(connectionString: string, fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString });
  db.on("error", () => {}); // closing the socket on Workers reports an error
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

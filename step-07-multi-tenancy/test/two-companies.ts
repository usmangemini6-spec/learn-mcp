// Two companies with the same kind of data, told apart by a prefix on every
// name: ZZA for the company being attacked, ZZB for the one asking.
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { seedCompany } from "../scripts/seed.ts";
import { signInForToken, type SignedIn } from "./helpers";

/** One connection as the database owner (which skips row-level security here). */
export async function asOwner<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: env.DATABASE_URL });
  db.on("error", () => {}); // closing the socket on Workers reports an error
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

async function withDatabase<T>(connectionString: string, fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString });
  db.on("error", () => {});
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

/** Puts a full set of a company's data, every name starting with `prefix`, into one database. */
export const seedInto = (connectionString: string, who: SignedIn, prefix: string) =>
  withDatabase(connectionString, async (db) => {
    await seedCompany(db, who.orgId, () => {});
    const rename = (sql: string) => db.query(sql, [`${prefix} `, who.orgId]);
    await rename("UPDATE categories SET name = $1 || name WHERE org_id = $2");
    await rename("UPDATE customers SET name = $1 || name, email = $1 || email, city = $1 || city WHERE org_id = $2");
    await rename("UPDATE products SET name = $1 || name WHERE org_id = $2");
    await rename(`UPDATE staging.flat_sales SET customer_name = $1 || customer_name, customer_email = $1 || customer_email,
      customer_city = $1 || customer_city, product_name = $1 || product_name, product_category = $1 || product_category
      WHERE org_id = $2`);
    await db.query("INSERT INTO company_settings VALUES ($1, 'PKR', 7, 100, $2)", [who.orgId, who.userId]);
    // Emails can't hold a space.
    await db.query("UPDATE customers SET email = replace(email, ' ', '.') WHERE org_id = $1", [who.orgId]);
  });

async function company(prefix: string): Promise<SignedIn> {
  const who = await signInForToken(`${prefix.toLowerCase()}@example.com`, prefix);
  await seedInto(env.DATABASE_URL, who, prefix);
  // So the data matrix has a row of each company in every table.
  await asOwner((db) => db.query("INSERT INTO tenants (org_id, tier) VALUES ($1, 'shared')", [who.orgId]));
  return who;
}

export const twoCompanies = async () => ({ a: await company("ZZA"), b: await company("ZZB") });

// Runs once, in Node.js, around the whole test run: creates a database just
// for this run, migrates it, and drops it at the end.
import { connectWithRetry, migrate } from "../scripts/lib.ts";

export default async function setup() {
  const adminUrl = process.env.TEST_ADMIN_URL;
  const testUrl = process.env.TEST_RUN_DATABASE_URL;
  if (!adminUrl || !testUrl) {
    console.warn("No Postgres for tests: the sales tool tests are SKIPPED. Set DATABASE_URL in .dev.vars.");
    return;
  }
  const name = new URL(testUrl).pathname.slice(1);
  const run = async (sql: string) => {
    const client = await connectWithRetry(adminUrl);
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };
  await run(`CREATE DATABASE ${name}`);
  await migrate(testUrl, () => {});
  return () => run(`DROP DATABASE ${name} WITH (FORCE)`);
}

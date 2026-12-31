// Runs once, in Node.js, around the whole test run: creates two databases just
// for this run (the shared one and a dedicated one), migrates them, and drops
// them at the end.
import { connectWithRetry, migrate } from "../scripts/lib.ts";

export default async function setup() {
  const adminUrl = process.env.TEST_ADMIN_URL;
  const testUrl = process.env.TEST_RUN_DATABASE_URL;
  const dedicatedUrl = process.env.TEST_RUN_DEDICATED_URL;
  if (!adminUrl || !testUrl || !dedicatedUrl) {
    console.warn("No Postgres for tests: the sales tool tests are SKIPPED. Set DATABASE_URL in .dev.vars.");
    return;
  }
  const urls = [testUrl, dedicatedUrl];
  const names = urls.map((url) => new URL(url).pathname.slice(1));
  const appUser = process.env.TEST_APP_USER!;
  const run = async (sql: string) => {
    const client = await connectWithRetry(adminUrl);
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };
  for (const [i, name] of names.entries()) {
    await run(`CREATE DATABASE ${name}`);
    await migrate(urls[i]!, () => {});
  }
  // After the migrations, which create stockroom_app.
  await run(`CREATE ROLE ${appUser} LOGIN PASSWORD '${process.env.TEST_APP_PASSWORD}' IN ROLE stockroom_app`);
  return async () => {
    for (const name of names) await run(`DROP DATABASE ${name} WITH (FORCE)`);
    await run(`DROP ROLE ${appUser}`);
  };
}

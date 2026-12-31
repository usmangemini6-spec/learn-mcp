// Applies db/migrations/*.sql to EVERY tenant database: the shared one, then
// each dedicated one listed in src/databases.ts.
//
// Run with: npm run db:migrate:all
//
// It takes the OWNER connection strings from one place only: the environment
// if you set any of them there, otherwise .dev.vars. Mixing the two could
// migrate production's shared database and development's dedicated one.
import { DEDICATED_DATABASES } from "../src/databases.ts";
import { connectWithRetry, loadDevVars, migrate } from "./lib.ts";

const names = ["DATABASE_URL", ...Object.values(DEDICATED_DATABASES)];
const fromEnv = names.some((name) => process.env[name]);
const source: Record<string, string | undefined> = fromEnv ? process.env : loadDevVars();
const where = fromEnv ? "the environment" : ".dev.vars";

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const missing = names.filter((name) => !source[name]);
if (missing.length) fail(`Missing in ${where}: ${missing.join(", ")}. Nothing was migrated.`);

// Two names for one database would leave the other one behind, unnoticed.
const places = names.map((name) => {
  const url = new URL(source[name]!);
  return `${url.hostname.replace("-pooler", "")}${url.pathname}`;
});
if (new Set(places).size !== places.length) {
  fail(`Two of ${names.join(", ")} point at the same database. Nothing was migrated.`);
}

console.log(`Connection strings from ${where}.`);
const failed: string[] = [];
for (const [i, name] of names.entries()) {
  console.log(`\n== ${name} (${places[i]})`);
  try {
    await migrate(source[name]!);
  } catch (err) {
    console.error("Migration failed:", err instanceof Error ? err.message : err);
    failed.push(name);
  }
}
if (failed.length) fail(`\nNOT up to date: ${failed.join(", ")}. Fix the error and run it again.`);

// The Worker refuses an enterprise company whose binding it doesn't know.
// Better to hear it now than from the customer.
const shared = await connectWithRetry(source.DATABASE_URL!);
try {
  const { rows } = await shared.query<{ org_id: string; database_binding: string }>(
    "SELECT org_id, database_binding FROM tenants WHERE tier = 'enterprise'",
  );
  const unknown = rows.filter((r) => !Object.hasOwn(DEDICATED_DATABASES, r.database_binding));
  if (unknown.length) {
    fail(`\nUnknown database binding in tenants: ${unknown.map((r) => `${r.org_id} -> ${r.database_binding}`).join(", ")}`);
  }
} finally {
  await shared.end();
}
console.log("\nAll tenant databases are up to date.");

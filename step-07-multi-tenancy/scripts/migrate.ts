// Applies db/migrations/*.sql to a Neon database. This is a small runner
// written for this project, not a migration framework: the same job as the
// numbered D1 migrations, just for Neon.
//
// Run with: npm run db:migrate
// It reads DATABASE_URL from .dev.vars by default. To target a different
// database, set the environment variable instead:
//   DATABASE_URL="postgres://..." npm run db:migrate
import { loadDevVars, migrate } from "./lib.ts";

const databaseUrl = process.env.DATABASE_URL ?? loadDevVars().DATABASE_URL;
if (!databaseUrl) {
  console.error("Set DATABASE_URL before running db:migrate: add it to .dev.vars.");
  process.exit(1);
}

// Say where this is going before anything changes: user and host only, never
// the password.
const target = new URL(databaseUrl);
const from = process.env.DATABASE_URL ? "this window" : ".dev.vars";
console.log(`Target (from ${from}): ${target.username} @ ${target.hostname}${target.pathname}`);

try {
  await migrate(databaseUrl);
  console.log("Neon migrations up to date.");
} catch (err) {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
}

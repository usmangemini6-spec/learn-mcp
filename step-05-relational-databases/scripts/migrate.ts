// Applies db/migrations/*.sql to a Neon database, in filename order,
// skipping any file already recorded in schema_migrations. This is a small
// runner written for this project, not a migration framework: it does the
// same job as the numbered D1 migrations the auth database already uses,
// just for Neon.
//
// Run with: npm run db:migrate
// It reads DATABASE_URL from .dev.vars by default (your step-05 dev
// branch). To target a different database, set the environment variable
// instead: DATABASE_URL="postgres://..." npm run db:migrate
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

function loadDevVars(): Record<string, string> {
  try {
    const text = readFileSync(path.join(import.meta.dirname, "..", ".dev.vars"), "utf8");
    const vars: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      vars[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
    return vars;
  } catch {
    return {};
  }
}

const databaseUrl = process.env.DATABASE_URL ?? loadDevVars().DATABASE_URL;
if (!databaseUrl) {
  console.error(
    "Set DATABASE_URL before running db:migrate: add it to .dev.vars, " +
      'or run DATABASE_URL="postgres://..." npm run db:migrate',
  );
  process.exit(1);
}

const migrationsDir = path.join(import.meta.dirname, "..", "db", "migrations");
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A brand-new or recently idle Neon branch can reset the first connection
// or two while its compute wakes up, so a plain one-shot connect() can fail
// even though the database is fine. Try a few times, with a short wait
// between attempts, before giving up.
async function connectWithRetry(connectionString: string, attempts = 3): Promise<Client> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const client = new Client({ connectionString });
    // pg emits "error" on a connection that drops while idle. Without a
    // listener, Node treats that as an unhandled error and crashes the
    // process, which is also why connect() itself must be inside a try
    // here rather than left to run unguarded at the top level.
    client.on("error", (err) => console.error("Postgres connection error:", err));
    try {
      await client.connect();
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      if (attempt === attempts) throw err;
      console.log(`Connection attempt ${attempt} failed (${(err as Error).message}), retrying...`);
      await sleep(1000 * attempt);
    }
  }
  throw new Error("unreachable");
}

async function main() {
  const client = await connectWithRetry(databaseUrl!);
  try {
    // Tracks which migration files have already run, the same idea as D1's
    // own migrations table, so this script is safe to run again: anything
    // already applied is skipped.
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    const { rows } = await client.query<{ filename: string }>(
      "SELECT filename FROM schema_migrations",
    );
    const applied = new Set(rows.map((r) => r.filename));

    if (files.length === 0) {
      console.log("No migration files in db/migrations yet.");
    }

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`skip  ${file} (already applied)`);
        continue;
      }
      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      console.log(`apply ${file}`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    console.log("Neon migrations up to date.");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});

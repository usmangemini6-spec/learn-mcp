// Shared by the migration runner, the seed script and the tests.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

const root = path.join(import.meta.dirname, "..");

export function loadDevVars(): Record<string, string> {
  try {
    const text = readFileSync(path.join(root, ".dev.vars"), "utf8");
    const vars: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      vars[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
    }
    return vars;
  } catch {
    return {};
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A brand-new or recently idle Neon branch can reset the first connection
// or two while its compute wakes up, so try a few times before giving up.
export async function connectWithRetry(connectionString: string, attempts = 3): Promise<Client> {
  for (let attempt = 1; ; attempt++) {
    const client = new Client({ connectionString });
    // Without a listener, a dropped connection is an unhandled error.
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
}

// Applies db/migrations/*.sql in filename order, skipping any file already
// recorded in schema_migrations, so it is safe to run again.
export async function migrate(connectionString: string, log: (line: string) => void = console.log) {
  const dir = path.join(root, "db", "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const client = await connectWithRetry(connectionString);
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    const { rows } = await client.query<{ filename: string }>("SELECT filename FROM schema_migrations");
    const applied = new Set(rows.map((r) => r.filename));

    for (const file of files) {
      if (applied.has(file)) {
        log(`skip  ${file} (already applied)`);
        continue;
      }
      log(`apply ${file}`);
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(path.join(dir, file), "utf8"));
        await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    await client.end();
  }
}

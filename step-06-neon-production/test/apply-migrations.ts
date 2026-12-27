// Runs before every test file: creates Better Auth's tables in the test's
// own local D1, using the same migration files you apply with
// `cf d1 migrations apply`. Already-applied files are skipped.
import { applyD1Migrations, env } from "cloudflare:test";

await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);

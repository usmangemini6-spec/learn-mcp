import { randomBytes } from "node:crypto";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { loadDevVars } from "./scripts/lib.ts";

// The sales tools are tested against a real Postgres, never a mock. The test
// run creates its own database on that server and drops it afterwards, so
// your data is never touched. The server comes from TEST_DATABASE_URL, or
// DATABASE_URL in .dev.vars.
const server = process.env.TEST_DATABASE_URL ?? loadDevVars().TEST_DATABASE_URL ?? loadDevVars().DATABASE_URL;
let testDatabaseUrl = "";
if (server && !server.includes("PASTE-YOUR")) {
  const url = new URL(server);
  url.hostname = url.hostname.replace("-pooler", ""); // Neon: connect directly to create a database
  process.env.TEST_ADMIN_URL = url.toString();
  url.pathname = `/learn_mcp_test_${Date.now()}`;
  testDatabaseUrl = process.env.TEST_RUN_DATABASE_URL = url.toString();
}
// The Worker under test connects with the same rights as in production: a
// throwaway login that is a member of stockroom_app. global-setup.ts creates
// and drops it, so your real role's password is never needed or changed.
let appDatabaseUrl = "postgres://none:none@no-test-database:5432/none";
if (testDatabaseUrl) {
  const url = new URL(testDatabaseUrl);
  url.username = process.env.TEST_APP_USER = `test_app_${Date.now()}`;
  url.password = process.env.TEST_APP_PASSWORD = randomBytes(24).toString("base64url");
  appDatabaseUrl = url.toString();
}

// Runs the tests inside the Workers runtime (workerd), reading this step's
// cloudflare.config.ts, so the test sees exactly what will be deployed.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      config: true,
      miniflare: {
        hyperdrives: { HYPERDRIVE: appDatabaseUrl },
        bindings: {
          // Read the D1 migration files here, in Node.js, and hand them to the
          // tests, which apply them to a fresh local D1 before each file runs.
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          // A fixed test-only value, so the tests don't need your .dev.vars.
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          DATABASE_URL: testDatabaseUrl || "postgres://no-test-database/none",
          HAS_TEST_DB: testDatabaseUrl ? "yes" : "",
          // Fake GitHub app values, so test/social.test.ts can run the GitHub
          // sign-in against a fake GitHub. Google is left off on purpose.
          GITHUB_CLIENT_ID: "test-github-client",
          GITHUB_CLIENT_SECRET: "test-github-secret",
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
    globalSetup: ["./test/global-setup.ts"],
  },
});

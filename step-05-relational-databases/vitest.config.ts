import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), reading this step's
// cloudflare.config.ts, so the test sees exactly what will be deployed.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      config: true,
      miniflare: {
        bindings: {
          // Read the D1 migration files here, in Node.js, and hand them to the
          // tests, which apply them to a fresh local D1 before each file runs.
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          // A fixed test-only value, so the tests don't need your .dev.vars.
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          // Placeholder so cf doesn't refuse to start the test Worker for a
          // missing required secret. No test queries Neon yet; prompt 4 on
          // wires tests to a real test database (never a mock), as planned.
          DATABASE_URL: "postgres://unused-placeholder-no-test-connects-yet/db",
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
  },
});

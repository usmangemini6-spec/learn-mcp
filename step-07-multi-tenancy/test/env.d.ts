// The extra binding vitest.config.ts gives the tests.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    HAS_TEST_DB: string;
    /** The owner connection, for seeding and checks. Tests only. */
    DATABASE_URL: string;
    /** The same for the dedicated (enterprise) database. */
    DATABASE_URL_MEGAMART: string;
  }
}

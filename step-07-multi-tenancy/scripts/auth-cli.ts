// Only for `npm run auth:generate` (npx auth generate). The CLI runs in
// Node.js, so it can't use the D1 binding. D1 speaks SQLite, so we give the
// CLI an empty in-memory SQLite database instead: it compares the plugins'
// tables with that empty database and writes the SQL to create all of them.
// Nothing here touches D1, locally or in Cloudflare.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authOptions } from "../src/auth-config";

export const auth = betterAuth(
  authOptions({
    database: new DatabaseSync(":memory:"),
    baseURL: "http://localhost:5173",
    secret: "only-used-to-generate-the-schema-not-a-real-secret",
    companiesOf: async () => [], // nobody signs in here
  }),
);

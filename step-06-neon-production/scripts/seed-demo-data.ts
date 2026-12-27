// Copies the demo company's sales data into your own signed-in company, so
// you see real data when you test the server as yourself.
//
// Run with: npm run seed:demo -- <your-org-id>
// Your org id is the organization.id in the sign-in (D1) database. Ask the
// server "who am I?", or for the local database:
//   npx cf d1 raw <AUTH_DB id> --local --sql "SELECT id, name FROM organization"
import { connectWithRetry, loadDevVars } from "./lib.ts";
import { DEMO_ORG_ID, seedCompany } from "./seed.ts";

const orgId = process.argv[2];
if (!orgId || orgId === DEMO_ORG_ID) {
  console.error("Usage: npm run seed:demo -- <your-org-id>");
  process.exit(1);
}
const databaseUrl = process.env.DATABASE_URL ?? loadDevVars().DATABASE_URL;
if (!databaseUrl) {
  console.error("Set DATABASE_URL in .dev.vars first.");
  process.exit(1);
}

const client = await connectWithRetry(databaseUrl);
try {
  await seedCompany(client, orgId);
  console.log(`Done. Demo data is now visible to org ${orgId}.`);
} catch (err) {
  console.error("Seeding failed, rolled back:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await client.end();
}

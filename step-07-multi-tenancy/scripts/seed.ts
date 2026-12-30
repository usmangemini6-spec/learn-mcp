// Copies the demo company's sales into another company. Used by
// seed-demo-data.ts and by the tests.
//
// Every table carries org_id, so copying is re-inserting the same rows with
// a different org_id. The other ids don't change: the composite primary key
// (org_id, id) keeps two companies' rows apart.
import type { Client } from "pg";

export const DEMO_ORG_ID = "org_demo_stockroom";

// Order matters: a row can only be copied once the rows its foreign keys
// point at already exist for the new org_id.
const TABLES = [
  { table: "categories", columns: "category_id, name" },
  { table: "customers", columns: "customer_id, name, email, city" },
  { table: "products", columns: "product_id, name, category_id, catalog_price" },
  { table: "orders", columns: "order_id, customer_id, order_date" },
  { table: "order_items", columns: "order_item_id, order_id, product_id, quantity, unit_price" },
];

export async function seedCompany(client: Client, orgId: string, log: (line: string) => void = console.log) {
  // Row-level security shows one company at a time, so each table is read as
  // the demo company into a temporary table, then written as the new company.
  const actAs = (org: string) => client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
  const copy = async (table: string, columns: string, sql: (from: string) => string) => {
    const temp = `seed_${table.replace(".", "_")}`;
    await actAs(DEMO_ORG_ID);
    // CREATE TABLE AS takes no parameters; DEMO_ORG_ID is a constant above.
    await client.query(
      `CREATE TEMPORARY TABLE ${temp} ON COMMIT DROP AS SELECT ${columns} FROM ${table} WHERE org_id = '${DEMO_ORG_ID}'`,
    );
    await actAs(orgId);
    const result = await client.query(sql(temp), [orgId]);
    log(`${table}: copied ${result.rowCount} row(s)`);
  };

  await client.query("BEGIN");
  try {
    for (const { table, columns } of TABLES) {
      await copy(table, columns, (from) =>
        `INSERT INTO ${table} (org_id, ${columns}) SELECT $1, ${columns} FROM ${from} ON CONFLICT DO NOTHING`);
    }
    // The old flat table, so compare_designs has something to compare. Its
    // line_id is generated, so copy only if the company has no rows yet.
    const flat = "order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity";
    await copy("staging.flat_sales", flat, (from) =>
      `INSERT INTO staging.flat_sales (org_id, ${flat})
       SELECT $1, ${flat} FROM ${from}
       WHERE NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)`);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

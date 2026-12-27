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
  await client.query("BEGIN");
  try {
    for (const { table, columns } of TABLES) {
      const result = await client.query(
        `INSERT INTO ${table} (org_id, ${columns})
         SELECT $1, ${columns} FROM ${table} WHERE org_id = $2
         ON CONFLICT DO NOTHING`,
        [orgId, DEMO_ORG_ID],
      );
      log(`${table}: copied ${result.rowCount} row(s)`);
    }
    // The old flat table, so compare_designs has something to compare. Its
    // line_id is generated, so copy only if the company has no rows yet.
    const flat = await client.query(
      `INSERT INTO staging.flat_sales
         (org_id, order_id, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity)
       SELECT $1, order_id, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity
       FROM staging.flat_sales
       WHERE org_id = $2 AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)`,
      [orgId, DEMO_ORG_ID],
    );
    log(`staging.flat_sales: copied ${flat.rowCount} row(s)`);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

// create_order, the only write. It runs inside forTenant's transaction, so the
// order and its lines are saved together or not at all. Every statement still
// names the company: row-level security is the second guard, not the first.
import type { Client } from "pg";

export interface OrderLine {
  product: string;
  quantity: number;
}

export interface CreatedOrder {
  order_id: number;
  order_date: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number }[];
  total: number;
}

/** A mistake in the request that the caller can fix. Its message is shown to the model. */
export class OrderError extends Error {}

/**
 * Saves an order and its lines, or nothing. The price of each line is copied
 * from the catalog now (step 5's design), so a later price change never
 * changes what this order cost.
 */
export async function createOrder(
  db: Client,
  orgId: string,
  customerEmail: string,
  lines: OrderLine[],
): Promise<CreatedOrder> {
  // order_id and order_item_id don't number themselves. This lock makes two
  // orders of one company take turns, so they can't get the same number.
  // It is released when the transaction ends.
  await db.query("SELECT pg_advisory_xact_lock(hashtext('create_order:' || $1))", [orgId]);

  const customers = await db.query<{ customer_id: number; name: string }>(
    "SELECT customer_id, name FROM customers WHERE org_id = $1 AND lower(email) = lower($2)",
    [orgId, customerEmail],
  );
  const customer = customers.rows[0];
  if (!customer) {
    throw new OrderError(`No customer has the email "${customerEmail}". Check it with get_sales_summary grouped by customer, or ask the user.`);
  }

  const found = await db.query<{ product_id: number; name: string; price: number; wanted: string }>(
    `SELECT p.product_id, p.name, p.catalog_price::float8 AS price, w.wanted
     FROM unnest($2::text[]) AS w(wanted)
     JOIN products p ON p.org_id = $1 AND lower(p.name) = lower(w.wanted)`,
    [orgId, lines.map((l) => l.product)],
  );
  const byName = new Map(found.rows.map((r) => [r.wanted, r]));
  const unknown = lines.filter((l) => !byName.has(l.product)).map((l) => `"${l.product}"`);
  if (unknown.length) {
    throw new OrderError(`No product is named ${unknown.join(", ")}. Use the exact catalog name; list_orders and get_sales_summary show names.`);
  }

  const order = (await db.query<{ order_id: number; order_date: string }>(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date)
     SELECT $1, coalesce(max(order_id), 0) + 1, $2, CURRENT_DATE FROM orders WHERE org_id = $1
     RETURNING order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date`,
    [orgId, customer.customer_id],
  )).rows[0]!;

  const saved: CreatedOrder["lines"] = [];
  for (const line of lines) {
    const product = byName.get(line.product)!;
    await db.query(
      `INSERT INTO order_items (org_id, order_item_id, order_id, product_id, quantity, unit_price)
       SELECT $1, coalesce(max(order_item_id), 0) + 1, $2, $3, $4, $5 FROM order_items WHERE org_id = $1`,
      [orgId, order.order_id, product.product_id, line.quantity, product.price],
    );
    saved.push({ product: product.name, quantity: line.quantity, unit_price: product.price });
  }
  const total = Math.round(saved.reduce((sum, l) => sum + l.quantity * l.unit_price, 0) * 100) / 100;
  return { ...order, customer: customer.name, lines: saved, total };
}

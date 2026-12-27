// Every SQL statement the sales tools can run, written and reviewed here.
// The model only picks a name from a list: it never sends SQL. In every
// query $1 is the company from the verified token, and no tool takes it as
// input. Step 6 adds row-level security as a second line of defence.

/** One result row: column name to value. */
export type Row = Record<string, string | number | null>;

// Order lines joined to their order. The join matches org_id too, so a line
// can only ever meet an order of the same company.
const LINES = `orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id`;
const PRODUCTS = `JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id`;
const CUSTOMERS = `JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id`;
// unit_price is the price at the time of sale, so revenue never changes when
// the catalog price does.
const REVENUE = `sum(oi.quantity * oi.unit_price)::float8`;

/** The ten named questions. $1 is the company, $2 the row limit. */
export const QUESTIONS = {
  monthly_revenue: {
    about: "revenue for each month",
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month, ${REVENUE} AS revenue
          FROM ${LINES} WHERE o.org_id = $1
          GROUP BY 1 ORDER BY 1 LIMIT $2`,
  },
  orders_per_month: {
    about: "number of orders in each month",
    sql: `SELECT to_char(order_date, 'YYYY-MM') AS month, count(*)::int AS orders
          FROM orders WHERE org_id = $1
          GROUP BY 1 ORDER BY 1 LIMIT $2`,
  },
  average_order_value: {
    about: "average order value for each month",
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
                 round(sum(oi.quantity * oi.unit_price) / count(DISTINCT o.order_id), 2)::float8 AS average_order_value
          FROM ${LINES} WHERE o.org_id = $1
          GROUP BY 1 ORDER BY 1 LIMIT $2`,
  },
  top_products: {
    about: "products that earned the most revenue",
    sql: `SELECT p.name AS product, ${REVENUE} AS revenue
          FROM ${LINES} ${PRODUCTS} WHERE o.org_id = $1
          GROUP BY p.product_id, p.name ORDER BY revenue DESC, product LIMIT $2`,
  },
  units_sold_by_product: {
    about: "products that sold the most units",
    sql: `SELECT p.name AS product, sum(oi.quantity)::int AS units
          FROM ${LINES} ${PRODUCTS} WHERE o.org_id = $1
          GROUP BY p.product_id, p.name ORDER BY units DESC, product LIMIT $2`,
  },
  unsold_products: {
    about: "catalog products that have never been sold",
    sql: `SELECT p.name AS product, p.catalog_price::float8 AS catalog_price
          FROM products p
          WHERE p.org_id = $1 AND NOT EXISTS (
            SELECT 1 FROM order_items oi WHERE oi.org_id = p.org_id AND oi.product_id = p.product_id)
          ORDER BY product LIMIT $2`,
  },
  best_customers: {
    about: "customers who spent the most",
    sql: `SELECT c.name AS customer, c.city, ${REVENUE} AS revenue
          FROM ${LINES} ${CUSTOMERS} WHERE o.org_id = $1
          GROUP BY c.customer_id, c.name, c.city ORDER BY revenue DESC, customer LIMIT $2`,
  },
  repeat_customers: {
    about: "customers with more than one order",
    sql: `SELECT c.name AS customer, count(*)::int AS orders
          FROM orders o ${CUSTOMERS} WHERE o.org_id = $1
          GROUP BY c.customer_id, c.name HAVING count(*) > 1
          ORDER BY orders DESC, customer LIMIT $2`,
  },
  revenue_by_category: {
    about: "revenue for each product category",
    sql: `SELECT cat.name AS category, ${REVENUE} AS revenue
          FROM ${LINES} ${PRODUCTS}
          JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
          WHERE o.org_id = $1
          GROUP BY cat.category_id, cat.name ORDER BY revenue DESC LIMIT $2`,
  },
  revenue_by_city: {
    about: "revenue by the city customers are in now",
    sql: `SELECT c.city, ${REVENUE} AS revenue
          FROM ${LINES} ${CUSTOMERS} WHERE o.org_id = $1
          GROUP BY c.city ORDER BY revenue DESC LIMIT $2`,
  },
} as const;

export type Question = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [Question, ...Question[]];

// list_orders: newest first. $1 company, $2 from, $3 to, $4 customer name or
// email, $5 product name, $6 and $7 the last order already seen, $8 limit.
// A null filter matches everything. The cursor is the (order_date, order_id)
// of the last row, so a page never repeats or skips orders the way OFFSET
// does when new orders arrive.
export const LIST_ORDERS_SQL = `
  SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer,
         string_agg(oi.quantity || ' x ' || p.name, ', ' ORDER BY oi.order_item_id) AS items,
         ${REVENUE} AS total
  FROM ${LINES} ${PRODUCTS} ${CUSTOMERS}
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR lower(c.name) = lower($4::text) OR lower(c.email) = lower($4::text))
    AND ($5::text IS NULL OR EXISTS (
      SELECT 1 FROM order_items x
      JOIN products xp ON xp.org_id = x.org_id AND xp.product_id = x.product_id
      WHERE x.org_id = o.org_id AND x.order_id = o.order_id AND lower(xp.name) = lower($5::text)))
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
  GROUP BY o.order_id, o.order_date, c.name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8`;

// get_sales_summary: the same joins and revenue as answer_business_question.
// $1 company, $2 from, $3 to; the summaries also take $4, the row limit.
const IN_PERIOD = `o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)`;
const FIGURES = `count(DISTINCT o.order_id)::int AS orders, coalesce(sum(oi.quantity), 0)::int AS units,
         coalesce(${REVENUE}, 0) AS revenue`;

export const TOTALS_SQL = `SELECT ${FIGURES} FROM ${LINES} WHERE ${IN_PERIOD}`;

export const SUMMARIES = {
  // Newest month first, so a cut-off list keeps the recent ones.
  month: `SELECT to_char(o.order_date, 'YYYY-MM') AS month, ${FIGURES}
    FROM ${LINES} WHERE ${IN_PERIOD}
    GROUP BY 1 ORDER BY 1 DESC LIMIT $4`,
  product: `SELECT p.name AS product, ${FIGURES}
    FROM ${LINES} ${PRODUCTS} WHERE ${IN_PERIOD}
    GROUP BY p.product_id, p.name ORDER BY revenue DESC, product LIMIT $4`,
  customer: `SELECT c.name AS customer, c.email, ${FIGURES}
    FROM ${LINES} ${CUSTOMERS} WHERE ${IN_PERIOD}
    GROUP BY c.customer_id, c.name, c.email ORDER BY revenue DESC, customer LIMIT $4`,
} as const;

export type Grouping = keyof typeof SUMMARIES;

// compare_designs: the same question asked of the old flat table and of the
// normalized tables. $1 is the company.
export const COMPARISONS = {
  total_revenue: {
    flat: `SELECT 'all sales' AS total, sum(quantity * unit_price)::float8 AS revenue
           FROM staging.flat_sales WHERE org_id = $1 HAVING count(*) > 0`,
    normalized: `SELECT 'all sales' AS total, ${REVENUE} AS revenue
                 FROM ${LINES} WHERE o.org_id = $1 HAVING count(*) > 0`,
    why: "Money totals are a good check that moving the data lost nothing.",
  },
  top_products: {
    flat: `SELECT product_name AS product, sum(quantity * unit_price)::float8 AS revenue
           FROM staging.flat_sales WHERE org_id = $1
           GROUP BY product_name ORDER BY revenue DESC, product LIMIT 50`,
    normalized: `SELECT p.name AS product, ${REVENUE} AS revenue
                 FROM ${LINES} ${PRODUCTS} WHERE o.org_id = $1
                 GROUP BY p.product_id, p.name ORDER BY revenue DESC, product LIMIT 50`,
    why: "The flat table puts two products in one cell, so a pair counts as a product of its own (breaks 1NF).",
  },
  revenue_by_city: {
    flat: `SELECT customer_city AS city, sum(quantity * unit_price)::float8 AS revenue
           FROM staging.flat_sales WHERE org_id = $1
           GROUP BY customer_city ORDER BY revenue DESC, city LIMIT 50`,
    normalized: `SELECT c.city, ${REVENUE} AS revenue
                 FROM ${LINES} ${CUSTOMERS} WHERE o.org_id = $1
                 GROUP BY c.city ORDER BY revenue DESC, c.city LIMIT 50`,
    why:
      "The flat table has the city written on each row, so a customer who moved is split across two cities. " +
      "The normalized design keeps one current city per customer, so all their sales count there. " +
      "If Stockroom needs the city at the time of sale, that should be copied onto the order, like unit_price.",
  },
  customer_cities: {
    flat: `SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities
           FROM staging.flat_sales WHERE org_id = $1
           GROUP BY customer_email, customer_name ORDER BY customer LIMIT 50`,
    normalized: `SELECT name AS customer, city AS cities FROM customers
                 WHERE org_id = $1 ORDER BY customer LIMIT 50`,
    why:
      "The flat table repeats the city on every row. When a customer moved, only later rows got the new city " +
      "(update anomaly). The normalized design stores it once; the migration kept the city from the latest order.",
  },
} as const;

export type Comparison = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [Comparison, ...Comparison[]];

/** Problems found in the company's own flat rows, each counted by a query. */
export const ANOMALIES = [
  {
    sql: `SELECT count(*)::int AS n FROM (SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
          GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1) x`,
    text: (n: number) => `Update anomaly: ${n} customer(s) have more than one city on file.`,
  },
  {
    sql: `SELECT count(*)::int AS n FROM (SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
          GROUP BY customer_email HAVING count(*) = 1) x`,
    text: (n: number) => `Delete anomaly: ${n} customer(s) appear on only one row; deleting it erases the customer.`,
  },
  {
    sql: `SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%,%'`,
    text: (n: number) => `First normal form: ${n} row(s) hold more than one product in a cell.`,
  },
] as const;

// describe_schema reads Postgres's own catalog for these tables only.
export const BUSINESS_TABLES = ["categories", "customers", "order_items", "orders", "products"];

export const COLUMNS_SQL = `
  SELECT table_name AS "table", column_name AS name, data_type AS type, is_nullable = 'YES' AS nullable
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = ANY($1)
  ORDER BY table_name, ordinal_position`;

export const KEYS_SQL = `
  SELECT cl.relname AS "table", con.contype AS kind, pg_get_constraintdef(con.oid) AS definition
  FROM pg_constraint con
  JOIN pg_class cl ON cl.oid = con.conrelid
  JOIN pg_namespace ns ON ns.oid = cl.relnamespace
  WHERE ns.nspname = 'public' AND cl.relname = ANY($1) AND con.contype IN ('p', 'f', 'u', 'c')
  ORDER BY cl.relname, con.conname`;

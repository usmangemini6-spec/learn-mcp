-- Prompt 5, third normal form, and the final design.
--
-- Rule: no column depends on another non-key column. Every fact belongs
-- in the table it describes, stored once.
--
-- Broken columns in staging.orders_2nf: customer_name, customer_email and
-- customer_city depend on *which customer* this order belongs to, not on
-- the order itself. Two orders from the same customer repeat the same
-- three facts, and if that customer moves, only the order you happen to
-- update gets the new city, exactly the update anomaly prompt 4 showed.
--
-- Broken columns in staging.products_2nf: product_category depends on
-- the category, not on the product row itself (a category could one day
-- carry its own facts, like a tax rate, that shouldn't repeat per
-- product).
--
-- Fix: customers, categories and products each become their own table,
-- holding only facts that depend on their own key. orders and order_items
-- then point at them by id instead of repeating their details.
--
-- This is also where multi-tenancy is added (book lesson 19.7): every
-- table gets an org_id column, every primary key includes it, and every
-- foreign key includes it too, so a row can never point at another
-- company's row, even by accident. The company comes from step 4's
-- D1 database; there's no foreign key across databases, so org_id here
-- is just a plain text column that must match an organization.id there.
--
-- A fixed demo company holds the sample data. The seed script
-- (scripts/seed-demo-data.ts) copies it into your own signed-in company.

-- Pick the most recent known city for each customer: the fix for the
-- update anomaly. Before, the same customer could show two different
-- cities depending on which order row you looked at; now there is
-- exactly one row, one city, the latest one we have on file.
CREATE TABLE customers (
  org_id text NOT NULL,
  customer_id integer NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  city text NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE categories (
  org_id text NOT NULL,
  category_id integer NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id text NOT NULL,
  product_id integer NOT NULL,
  name text NOT NULL,
  category_id integer NOT NULL,
  -- The catalog price today. A copy of this is taken onto each
  -- order_items row at the moment of sale (see below), on purpose: a
  -- later price change here must never rewrite an old invoice.
  catalog_price numeric(10, 2) NOT NULL CHECK (catalog_price > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  customer_id integer NOT NULL,
  order_date date NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id text NOT NULL,
  order_item_id integer NOT NULL,
  order_id integer NOT NULL,
  product_id integer NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  -- The copy kept on purpose: what the customer actually paid per unit,
  -- at the time of this sale. products.catalog_price can change after
  -- the fact; this column must not.
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_item_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- A fixed id for the demo company this sample data belongs to. It is not
-- a real company from step 4's auth database (D1), just a label this
-- Neon database uses to keep the sample data apart from everyone else's.
-- The seed script copies rows from this org_id into your own.
INSERT INTO categories (org_id, category_id, name)
SELECT 'org_demo_stockroom', row_number() OVER (ORDER BY product_category), product_category
FROM (SELECT DISTINCT product_category FROM staging.products_2nf) c;

INSERT INTO products (org_id, product_id, name, category_id, catalog_price)
SELECT 'org_demo_stockroom', row_number() OVER (ORDER BY p.product_name), p.product_name, c.category_id, p.unit_price
FROM staging.products_2nf p
JOIN categories c ON c.org_id = 'org_demo_stockroom' AND c.name = p.product_category;

-- One row per customer, keeping the city from their most recent order,
-- which fixes the update anomaly: before this, the same customer could
-- show two different cities depending on which order row you read.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT 'org_demo_stockroom', row_number() OVER (ORDER BY customer_email), customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (customer_email) customer_email, customer_name, customer_city
  FROM staging.orders_2nf
  ORDER BY customer_email, order_date DESC
) latest;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT 'org_demo_stockroom', o.order_id, c.customer_id, o.order_date
FROM staging.orders_2nf o
JOIN customers c ON c.org_id = 'org_demo_stockroom' AND c.email = o.customer_email;

INSERT INTO order_items (org_id, order_item_id, order_id, product_id, quantity, unit_price)
SELECT 'org_demo_stockroom', row_number() OVER (ORDER BY oi.order_id, oi.product_name), oi.order_id, p.product_id, oi.quantity, p.catalog_price
FROM staging.order_items_2nf oi
JOIN products p ON p.org_id = 'org_demo_stockroom' AND p.name = oi.product_name;

-- The 1NF and 2NF scratch tables did their job, showing each rule and
-- its fix. They're not part of the real design, so they're dropped here.
-- staging.flat_sales itself stays: prompt 6's compare_designs tool reads
-- it on purpose, to show how the old design and the new one answer the
-- same question differently.
DROP TABLE staging.order_items_2nf;
DROP TABLE staging.orders_2nf;
DROP TABLE staging.products_2nf;
DROP TABLE staging.flat_sales_1nf;

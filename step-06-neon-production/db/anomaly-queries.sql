-- Prompt 4: three queries that show why staging.flat_sales, as loaded,
-- causes real problems. Run these in the Neon SQL Editor (on your dev
-- branch) or with psql, after `npm run db:migrate` has applied
-- 0001_flat_sales.sql. Each one is verified to return real rows against
-- this exact dataset.

-- 1. UPDATE ANOMALY
-- Ali Khan and Fatima Rizvi each moved partway through the year. Only
-- their later order lines got the new city, so the same person now has
-- two different cities on file, and there's no single place to fix it.
SELECT customer_name, array_agg(DISTINCT customer_city) AS cities, count(*) AS rows
FROM staging.flat_sales
GROUP BY customer_name
HAVING count(DISTINCT customer_city) > 1;

-- 2. INSERT ANOMALY
-- Stockroom wants to start stocking a new product, "Rubber Gasket"
-- (Hardware, Rs 90), before anyone has bought one. There's nowhere to
-- record that: product details only exist attached to a sale, so the
-- only way in is to invent a fake order, a fake customer and a fake date
-- just to create a row. Confirm there's no catalog table to insert into:
SELECT table_name FROM information_schema.tables
WHERE table_schema = 'staging';
-- Only flat_sales exists. A real products table (prompt 5) fixes this.

-- 3. DELETE ANOMALY
-- Yasir Chaudhry bought exactly once. Deleting that one order line (say,
-- to cancel a mistaken order) erases every fact Stockroom had about him,
-- his name, email and city, because nothing else stores them.
SELECT * FROM staging.flat_sales WHERE customer_name = 'Yasir Chaudhry';
-- DELETE FROM staging.flat_sales WHERE customer_name = 'Yasir Chaudhry';
-- SELECT * FROM staging.flat_sales WHERE customer_name = 'Yasir Chaudhry';
-- (commented out so you can run the DELETE yourself and see the row count change)

-- BONUS: first normal form violation
-- A handful of rows cram more than one product into product_name, instead
-- of one product per row, because whoever typed the spreadsheet didn't
-- want to duplicate the order_id and customer details across two lines.
SELECT order_id, product_name FROM staging.flat_sales WHERE product_name LIKE '%,%';

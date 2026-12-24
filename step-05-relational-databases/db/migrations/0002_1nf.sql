-- Prompt 5, first normal form.
--
-- Rule: each cell holds one value, no repeating groups.
-- Broken columns: a handful of rows in staging.flat_sales put more than
-- one product name into product_name, separated by commas (for example
-- "Ceiling Fan 56in, Brass Door Handle"), instead of giving each product
-- its own row.
--
-- Fix: split every multi-product cell into one row per product. The
-- combined row doesn't tell us each product's own price, only the total,
-- so we look each product's real price and category up from the rows
-- where it was sold alone, the only rows we can trust for that.
CREATE TABLE staging.flat_sales_1nf AS
WITH catalog AS (
  SELECT DISTINCT product_name, product_category, unit_price
  FROM staging.flat_sales
  WHERE product_name NOT LIKE '%,%'
),
split_lines AS (
  SELECT
    f.order_id,
    f.order_date,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    trim(p) AS product_name,
    f.quantity
  FROM staging.flat_sales f,
    LATERAL unnest(string_to_array(f.product_name, ',')) AS p
)
SELECT
  s.order_id,
  s.order_date,
  s.customer_name,
  s.customer_email,
  s.customer_city,
  s.product_name,
  c.product_category,
  c.unit_price,
  s.quantity
FROM split_lines s
JOIN catalog c ON c.product_name = s.product_name;

ALTER TABLE staging.flat_sales_1nf ADD COLUMN line_id serial PRIMARY KEY;
ALTER TABLE staging.flat_sales_1nf ALTER COLUMN order_id SET NOT NULL;
ALTER TABLE staging.flat_sales_1nf ALTER COLUMN product_name SET NOT NULL;
ALTER TABLE staging.flat_sales_1nf ALTER COLUMN quantity SET NOT NULL;

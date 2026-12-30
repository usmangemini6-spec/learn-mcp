-- Prompt 5, second normal form.
--
-- Rule: in a table with a composite key, every other column must depend
-- on the WHOLE key, not just part of it.
--
-- flat_sales_1nf doesn't look like it has a composite key, line_id alone
-- looks unique, but line_id is a made-up row number, not a fact about the
-- sale. The real-world key a person would use to identify one line is
-- (order_id, product_name): which order, and which product on it. Checked
-- against that key:
--   - order_date, customer_name, customer_email, customer_city depend on
--     order_id alone, not on product_name too.
--   - product_category, unit_price depend on product_name alone, not on
--     order_id too.
-- Both are partial dependencies: most columns depend on only half the
-- natural key. That's the second normal form violation.
--
-- Fix: split into three tables, one holding facts about the order, one
-- holding facts about the product, and one holding only the fact that
-- really does depend on both, how many of that product were on that
-- order: quantity.
CREATE TABLE staging.orders_2nf AS
SELECT DISTINCT ON (order_id)
  order_id, order_date, customer_name, customer_email, customer_city
FROM staging.flat_sales_1nf
ORDER BY order_id;

ALTER TABLE staging.orders_2nf ADD PRIMARY KEY (order_id);

CREATE TABLE staging.products_2nf AS
SELECT DISTINCT ON (product_name)
  product_name, product_category, unit_price
FROM staging.flat_sales_1nf
ORDER BY product_name;

ALTER TABLE staging.products_2nf ADD PRIMARY KEY (product_name);

CREATE TABLE staging.order_items_2nf AS
SELECT order_id, product_name, sum(quantity) AS quantity
FROM staging.flat_sales_1nf
GROUP BY order_id, product_name;

ALTER TABLE staging.order_items_2nf ADD PRIMARY KEY (order_id, product_name);
ALTER TABLE staging.order_items_2nf
  ADD FOREIGN KEY (order_id) REFERENCES staging.orders_2nf (order_id),
  ADD FOREIGN KEY (product_name) REFERENCES staging.products_2nf (product_name);

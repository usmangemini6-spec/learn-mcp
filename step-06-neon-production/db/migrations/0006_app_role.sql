-- Step 06, prompt 3: the role the Worker connects as. The owner role
-- (neondb_owner) keeps running migrations; it can change the schema and
-- skips row-level security, so the server must never use it.
--
-- Created here in SQL, not in the Neon console: a console or API role joins
-- neon_superuser and gets BYPASSRLS, which would skip every policy.
--
-- No password in a committed file: the role starts unable to log in. Set one
-- yourself, on each branch, in Neon's SQL editor:
--   ALTER ROLE stockroom_app LOGIN PASSWORD '<a long random value>';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

-- Rows only. No CREATE on any schema and no TRUNCATE, and it owns nothing,
-- so it can't alter or drop a table.
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON categories, customers, products, orders, order_items
  TO stockroom_app;
-- compare_designs only reads the old flat table.
GRANT SELECT ON staging.flat_sales TO stockroom_app;

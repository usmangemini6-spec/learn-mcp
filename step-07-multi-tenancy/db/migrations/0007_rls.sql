-- Step 06, prompt 6: row-level security on every business table.
--
-- ENABLE turns the policies on; FORCE applies them to the table's owner too.
-- (A role with BYPASSRLS, such as neondb_owner, still skips them, which is why
-- the Worker connects as stockroom_app.) A later migration that changes rows
-- must set the company first:
--   SELECT set_config('app.tenant_id', '<org id>', true);
--
-- current_setting(..., true) is null when no company was set, and null equals
-- nothing: no rows are visible and no row can be written.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products',
    'public.orders', 'public.order_items', 'staging.flat_sales'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    -- For every role (no TO clause), for reads and writes alike.
    EXECUTE format(
      'CREATE POLICY one_company ON %s
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;

-- Row-level security doesn't apply to TRUNCATE, so nobody keeps the right.
-- stockroom_app never had it; this takes it from the owner as well.
REVOKE TRUNCATE ON
  public.categories, public.customers, public.products, public.orders,
  public.order_items, public.schema_migrations, staging.flat_sales
  FROM CURRENT_USER;

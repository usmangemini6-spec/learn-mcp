-- Step 07, prompt 4: where each company's sales data lives. Only the copy of
-- this table in the SHARED database is read. (Dedicated databases get it too,
-- because every database runs the same migrations.)
--
-- A company with no row is in the shared tier: new sign-ups have none.
CREATE TABLE tenants (
  org_id text PRIMARY KEY,
  tier text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  -- A Hyperdrive binding name listed in src/databases.ts.
  database_binding text,
  -- Enterprise names a database, shared never does.
  CHECK ((tier = 'enterprise') = (database_binding IS NOT NULL))
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY one_company ON tenants
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker may only read it. Only the owner decides who goes where.
GRANT SELECT ON tenants TO stockroom_app;
REVOKE TRUNCATE ON tenants FROM CURRENT_USER;

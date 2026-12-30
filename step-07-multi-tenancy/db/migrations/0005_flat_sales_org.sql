-- Prompt 6: every tool is scoped to the signed-in user's company, and that
-- includes compare_designs, which reads the old flat table. So the flat
-- table needs to know whose rows are whose. The sample rows belong to the
-- demo company; the seed script copies them into yours.
ALTER TABLE staging.flat_sales
  ADD COLUMN org_id text NOT NULL DEFAULT 'org_demo_stockroom';

-- The default only filled in the existing rows. New rows must say which
-- company they belong to.
ALTER TABLE staging.flat_sales ALTER COLUMN org_id DROP DEFAULT;

CREATE INDEX flat_sales_org_id_idx ON staging.flat_sales (org_id);

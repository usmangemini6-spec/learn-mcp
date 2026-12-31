// A company's settings: stored in its own database, cached in Workers KV.
//
// The cache is only for reading values to show. It can be out of date for a
// few minutes, so nothing that decides who may do what ever comes from it.
import { env } from "cloudflare:workers";
import { z } from "zod";
import { tenantKey, tenantOf, type TenantContext } from "./tenant";
import { forTenant } from "./tenant-router";

export const Settings = z.object({
  currency: z.string(),
  fiscalYearStartMonth: z.number().int(),
  salesThreshold: z.number(),
});
export type Settings = z.infer<typeof Settings>;

/** What a company has until an admin changes something. */
export const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 0 };

// The longest a stale value can live, if clearing the cache ever fails or a
// read and an update cross each other.
const CACHE_SECONDS = 300;

interface Row {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: string; // pg returns numeric as text
}
const fromRow = (r: Row): Settings => ({
  currency: r.currency,
  fiscalYearStartMonth: r.fiscal_year_start_month,
  salesThreshold: Number(r.sales_threshold),
});
const COLUMNS = "currency, fiscal_year_start_month, sales_threshold";

export async function readSettings(ctx: TenantContext): Promise<Settings> {
  const key = tenantKey(ctx, "settings");
  // A KV problem must not break the tool: the database still has the answer.
  const cached = Settings.safeParse(await env.SETTINGS_KV.get(key, "json").catch(() => null));
  if (cached.success) return cached.data;

  const settings = await forTenant(ctx, async (db, orgId) => {
    const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`, [orgId]);
    return rows[0] ? fromRow(rows[0]) : DEFAULT_SETTINGS;
  });
  await env.SETTINGS_KV.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS }).catch(() => {});
  return settings;
}

/** Changes only the fields given. The caller must already have checked the role. */
export async function writeSettings(ctx: TenantContext, patch: Partial<Settings>): Promise<Settings> {
  const settings = await forTenant(ctx, async (db, orgId) => {
    // One statement, so two admins changing different fields don't undo each other.
    const { rows } = await db.query<Row>(
      `INSERT INTO company_settings AS s (org_id, ${COLUMNS}, updated_by)
       VALUES ($1, COALESCE($2::text, $5), COALESCE($3::int, $6), COALESCE($4::numeric, $7), $8)
       ON CONFLICT (org_id) DO UPDATE SET
         currency = COALESCE($2::text, s.currency),
         fiscal_year_start_month = COALESCE($3::int, s.fiscal_year_start_month),
         sales_threshold = COALESCE($4::numeric, s.sales_threshold),
         updated_by = $8, updated_at = now()
       RETURNING ${COLUMNS}`,
      [orgId, patch.currency ?? null, patch.fiscalYearStartMonth ?? null, patch.salesThreshold ?? null,
        DEFAULT_SETTINGS.currency, DEFAULT_SETTINGS.fiscalYearStartMonth, DEFAULT_SETTINGS.salesThreshold, tenantOf(ctx).userId],
    );
    return fromRow(rows[0]!);
  });
  // After the commit, so the next read can't cache the old row.
  await env.SETTINGS_KV.delete(tenantKey(ctx, "settings"))
    .catch(() => console.error("Couldn't clear the settings cache; it expires on its own."));
  return settings;
}

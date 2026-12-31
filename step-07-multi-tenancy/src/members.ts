// Company members, from the sign-in database (D1). D1 has no row-level
// security, so this WHERE clause is the only thing that keeps companies
// apart here: the company comes from the tenant context, never from input.
import { env } from "cloudflare:workers";
import { tenantOf, type TenantContext } from "./tenant";

export async function listMembers(ctx: TenantContext) {
  const { results } = await env.AUTH_DB
    .prepare(
      `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
       FROM member m JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ? ORDER BY m.createdAt LIMIT 200`,
    )
    .bind(tenantOf(ctx).orgId)
    .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
  return results.map((m) => ({ ...m, joinedAt: new Date(m.joinedAt).toISOString() }));
}

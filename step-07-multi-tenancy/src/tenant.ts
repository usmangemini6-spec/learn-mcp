// The tenant module: who is calling, and for which company. It is resolved
// once per request, right after the token is verified, and every handler
// reads the same answer with tenantOf(ctx).
//
// - orgId and userId come only from the verified token (org_id and sub).
//   No tool, resource or prompt takes either one as input.
// - A token speaks for one company for its whole life. To work in another,
//   the user connects again and picks it.
// - role is NOT taken from the token. It is read from the member table on
//   every request, so a removed or demoted user loses access on the next call.
//
// Membership decides WHICH company's data a call may touch.
// The role decides WHAT the call may do there.
import { env } from "cloudflare:workers";
import { DEDICATED_DATABASES, type DatabaseBinding } from "./databases";
import { inTransaction } from "./db";

export type Role = "admin" | "member";
export type Tier = "shared" | "enterprise";

export interface Tenant {
  readonly orgId: string;
  readonly userId: string;
  readonly role: Role;
  readonly tier: Tier;
  /** Which database holds this company's sales data. Only the tenant router reads it. */
  readonly database: DatabaseBinding;
  /** New for every request, so log lines and later background work can be matched to it. */
  readonly requestId: string;
}

/**
 * What a queue message, Workflow run, task or event carries (steps 12 to 15).
 * It has no role on purpose: that work may run much later, so it must check
 * membership and role again (roleIn) right before it acts.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

/** The user's current role in a company, or null if they aren't a member. */
export async function roleIn(userId: string, orgId: string): Promise<Role | null> {
  const row = await env.AUTH_DB
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;
  // Anything that isn't "admin" counts as a plain member: the least privilege.
  return row.role === "admin" ? "admin" : "member";
}

/** The companies a user belongs to. Used while they connect, to decide whether to ask which one. */
export async function companiesOf(userId: string): Promise<string[]> {
  const { results } = await env.AUTH_DB
    .prepare("SELECT organizationId FROM member WHERE userId = ?")
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((r) => r.organizationId);
}

/** A company that is marked enterprise but has no usable database. */
export class TenantRoutingError extends Error {}

/**
 * Reads the company's row in the shared database's tenants table. No row
 * means shared. An enterprise row must name a database from the fixed list:
 * anything else is an error, never a quiet fall back to the shared database,
 * where that company's data would be mixed in with everyone's.
 */
async function placementOf(orgId: string): Promise<Pick<Tenant, "tier" | "database">> {
  const row = await inTransaction(env.HYPERDRIVE.connectionString, orgId, async (db) =>
    (await db.query<{ tier: string; database_binding: string | null }>(
      "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
      [orgId],
    )).rows[0],
  );
  if (!row || row.tier === "shared") return { tier: "shared", database: "HYPERDRIVE" };
  const binding = row.database_binding ?? "";
  if (!Object.hasOwn(DEDICATED_DATABASES, binding)) {
    throw new TenantRoutingError(`Company ${orgId} is ${row.tier} with an unknown database binding "${binding}".`);
  }
  return { tier: "enterprise", database: binding as DatabaseBinding };
}

/**
 * Turns verified token claims into a Tenant, or null if the token lacks a
 * user or company, or the user is no longer a member of that company.
 * Throws if the company's database can't be worked out.
 */
export async function resolveTenant(claims: Record<string, unknown>): Promise<Tenant | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  if (!userId || !orgId) return null;
  const role = await roleIn(userId, orgId);
  if (!role) return null;
  // Frozen, so no handler can change the company or role for the code after it.
  return Object.freeze({ orgId, userId, role, ...(await placementOf(orgId)), requestId: crypto.randomUUID() });
}

/** The shape the MCP SDK gives a handler as `ctx.http.authInfo`. */
export interface TenantContext {
  http?: { authInfo?: { extra?: Record<string, unknown> } };
}

/** Reads the Tenant inside a tool, resource or prompt handler. */
export function tenantOf(ctx: TenantContext): Tenant {
  const tenant = ctx.http?.authInfo?.extra?.tenant as Tenant | undefined;
  // Only reachable if someone wires /mcp without requireMcpAuth: fail closed.
  if (!tenant) throw new Error("No signed-in tenant on this request.");
  return tenant;
}

// Encoding each part means a ":" inside one can't pretend to be a separator,
// so ("a:b") and ("a", "b") never become the same name.
const join = (parts: string[]) => parts.map(encodeURIComponent).join(":");

/** A KV (or cache) key that starts with the caller's company: org:<orgId>:<part>:... */
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  // An empty part is almost always a missing value, and would merge entries.
  if (parts.length === 0 || parts.some((p) => !p)) throw new Error("tenantKey needs at least one part, and no empty ones.");
  return `org:${join([tenantOf(ctx).orgId])}:${join(parts)}`;
}

/** The Durable Object name for this user's state in this company. */
export function tenantObjectName(ctx: TenantContext): string {
  const { orgId, userId } = tenantOf(ctx);
  return `org:${join([orgId])}:user:${join([userId])}`;
}

export function envelopeOf(ctx: TenantContext): TenantEnvelope {
  const { orgId, userId, requestId } = tenantOf(ctx);
  return { orgId, userId, requestId };
}

// Who is calling /mcp: resolved once per request, after the token is verified.
//
// - userId comes from the token's `sub` claim.
// - orgId is the company the user picked when they connected, from the
//   token's `org_id` claim (set at consent, see auth-config.ts). Tools never
//   take a company or user ID as an argument, so a caller can't ask for
//   someone else's data.
// - role is NOT taken from the token. It is looked up in the `member` table
//   on every request, so removing or demoting someone takes effect on their
//   very next call, even though their token is still valid for a while.
import { env } from "cloudflare:workers";

/** The verified token claims we read (requireMcpAuth has already checked the signature, issuer, audience and expiry). */
type Claims = Record<string, unknown> & { sub?: string };

export type Role = "admin" | "member";

export interface Caller {
  userId: string;
  orgId: string;
  role: Role;
  /** The OAuth client (Claude, ChatGPT, ...) that holds the token. */
  clientId: string;
}

/** Turns verified token claims into a Caller, or null if the user is no longer a member of that company. */
export async function resolveCaller(claims: Claims): Promise<Caller | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : undefined;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : undefined;
  const clientId = typeof claims.azp === "string" ? claims.azp : undefined;
  if (!userId || !orgId || !clientId) return null;

  // Better Auth's organization plugin stores memberships here. Unknown roles
  // count as plain members: the least privilege.
  const row = await env.AUTH_DB
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;
  return { userId, orgId, clientId, role: row.role === "admin" ? "admin" : "member" };
}

/** The shape the MCP SDK gives a handler as `ctx.http.authInfo`. */
interface WithAuthInfo {
  http?: { authInfo?: { extra?: Record<string, unknown> } };
}

/** Reads the Caller inside a tool, resource or prompt handler. */
export function callerOf(ctx: WithAuthInfo): Caller {
  const caller = ctx.http?.authInfo?.extra?.caller as Caller | undefined;
  // Only reachable if someone wires /mcp without requireMcpAuth: fail closed.
  if (!caller) throw new Error("No signed-in caller on this request.");
  return caller;
}

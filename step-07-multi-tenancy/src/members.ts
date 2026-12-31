// Companies, members and invitations, from the sign-in database (D1). D1 has
// no row-level security, so the company filter in each query here is the only
// thing that keeps companies apart: it comes from the tenant context, never
// from input.
//
// Writes go through Better Auth's database adapter. Its own organization
// endpoints want a signed-in browser session, which the connector doesn't
// have. So the CALLER of these functions must have checked the admin role.
import { env } from "cloudflare:workers";
import { auth } from "./auth";
import { tenantOf, type Role, type TenantContext } from "./tenant";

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

/** The one list that crosses companies: only the signed-in user's own memberships. */
export async function listMyCompanies(ctx: TenantContext) {
  const { userId, orgId } = tenantOf(ctx);
  const { results } = await env.AUTH_DB
    .prepare(
      `SELECT o.id AS id, o.name AS name, m.role AS role
       FROM member m JOIN organization o ON o.id = m.organizationId
       WHERE m.userId = ? ORDER BY m.createdAt LIMIT 50`,
    )
    .bind(userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((c) => ({ name: c.name, role: c.role, current: c.id === orgId }));
}

const INVITATION_DAYS = 7;

interface User { id: string; email: string }
interface Invitation { id: string; role: string; status: string; expiresAt: Date | string }

const adapterOf = async () => (await auth.$context).adapter;
const findUser = async (email: string) =>
  (await adapterOf()).findOne<User>({ model: "user", where: [{ field: "email", value: email }] });
const findMember = async (orgId: string, userId: string) =>
  (await adapterOf()).findOne<{ id: string }>({
    model: "member",
    where: [{ field: "organizationId", value: orgId }, { field: "userId", value: userId }],
  });
const invitationsFor = async (orgId: string, email: string) =>
  (await adapterOf()).findMany<Invitation>({
    model: "invitation",
    where: [{ field: "organizationId", value: orgId }, { field: "email", value: email }],
  });
const deleteInvitation = async (id: string) =>
  (await adapterOf()).delete({ model: "invitation", where: [{ field: "id", value: id }] });

const createInvitation = async (ctx: TenantContext, email: string, role: Role, status: "pending" | "removed", expiresAt: Date) => {
  const { orgId, userId } = tenantOf(ctx);
  await (await adapterOf()).create({
    model: "invitation",
    data: { organizationId: orgId, email, role, status, expiresAt, inviterId: userId, createdAt: new Date() },
  });
};

/** Invites an email address to the caller's company. Returns null if they're already a member. */
export async function inviteMember(ctx: TenantContext, address: string, role: Role): Promise<{ expiresAt: Date } | null> {
  const { orgId } = tenantOf(ctx);
  const email = address.toLowerCase(); // Better Auth stores addresses in lower case
  const user = await findUser(email);
  if (user && (await findMember(orgId, user.id))) return null;

  const old = await invitationsFor(orgId, email);
  const open = old.find((i) => i.status === "pending" && i.role === role && new Date(i.expiresAt) > new Date());
  // Asking twice gives the same invitation, not two.
  for (const invitation of old) if (invitation !== open) await deleteInvitation(invitation.id);
  if (open) return { expiresAt: new Date(open.expiresAt) };

  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  await createInvitation(ctx, email, role, "pending", expiresAt);
  return { expiresAt };
}

export async function isMyEmail(ctx: TenantContext, address: string): Promise<boolean> {
  const me = await env.AUTH_DB.prepare("SELECT email FROM user WHERE id = ?").bind(tenantOf(ctx).userId).first<{ email: string }>();
  return me?.email === address.toLowerCase();
}

/** Removes a member and cancels their invitations. Says what there was to remove. */
export async function removeMember(ctx: TenantContext, address: string): Promise<{ member: boolean; invitation: boolean }> {
  const { orgId } = tenantOf(ctx);
  const email = address.toLowerCase();
  const adapter = await adapterOf();
  const user = await findUser(email);
  const member = user ? await findMember(orgId, user.id) : null;
  // A pending invitation left behind would let them straight back in.
  const pending = (await invitationsFor(orgId, email)).filter((i) => i.status === "pending");
  for (const invitation of pending) await deleteInvitation(invitation.id);

  if (user && member) {
    // Remember the removal FIRST, so a failure further down can't leave a
    // way back: without this, signing in with the company's SSO would add
    // them again. (The status "removed" can't be accepted by anyone.)
    await createInvitation(ctx, email, "member", "removed", new Date());
    await adapter.delete({ model: "member", where: [{ field: "id", value: member.id }] });
    // Their tokens for this company are already refused on every call. Delete
    // them too, so an old one doesn't come back to life if they're re-invited.
    for (const model of ["oauthRefreshToken", "oauthAccessToken", "oauthConsent"]) {
      await adapter.deleteMany({ model, where: [{ field: "userId", value: user.id }, { field: "referenceId", value: orgId }] });
    }
  }
  return { member: Boolean(member), invitation: pending.length > 0 };
}

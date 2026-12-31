// Step 07, prompt 5: settings, members and invitations.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { connectTo } from "./connect";
import { callTool, ORIGIN, signInForToken, type SignedIn } from "./helpers";

const call = (path: string, init?: RequestInit) => exports.default.fetch(`${ORIGIN}${path}`, init);

/** A browser session for an existing account, as the /invitations page would have. */
async function browser(email: string) {
  const res = await call("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email, password: "correct-horse-battery" }),
  });
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return (path: string, body?: unknown) =>
    call(`/api/auth${path}`, {
      method: body ? "POST" : "GET",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
}

const verify = (email: string) => env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE email = ?").bind(email).run();
const membership = (orgId: string, userId: string) =>
  env.AUTH_DB.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?").bind(orgId, userId).first<{ role: string }>();
const status = async (who: SignedIn) =>
  (await call("/mcp", {
    method: "POST",
    headers: { host: "localhost:5173", authorization: `Bearer ${who.accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })).status;

/** Invites `email` to the admin's company and accepts it on the signed-in side. */
async function join(admin: SignedIn, email: string) {
  expect((await callTool(admin, "invite_member", { email })).isError).toBeFalsy();
  await verify(email);
  const me = await browser(email);
  const [invitation] = await (await me("/organization/list-user-invitations")).json<{ id: string }[]>();
  expect((await me("/organization/accept-invitation", { invitationId: invitation!.id })).status).toBe(200);
}

describe("members and invitations", { timeout: 120_000 }, () => {
  it("lets an invitee join only with a verified email, and lists their companies", async () => {
    const admin = await signInForToken("boss@example.com", "Boss");
    const guest = await signInForToken("guest@example.com", "Guest");
    const invited = await callTool(admin, "invite_member", { email: "Guest@Example.com" });
    expect(invited.structuredContent).toMatchObject({ email: "guest@example.com", role: "member", acceptAt: `${ORIGIN}/invitations` });

    // Not verified: can neither list nor accept, even knowing the ID.
    const { id } = (await env.AUTH_DB.prepare("SELECT id FROM invitation WHERE email = 'guest@example.com'").first<{ id: string }>())!;
    const unverified = await browser("guest@example.com");
    expect((await unverified("/organization/list-user-invitations")).status).toBe(403);
    expect((await unverified("/organization/accept-invitation", { invitationId: id })).status).toBe(403);

    // Someone else, even verified, can't accept it either.
    await signInForToken("thief@example.com", "Thief");
    await verify("thief@example.com");
    expect((await (await browser("thief@example.com"))("/organization/accept-invitation", { invitationId: id })).status).toBe(403);

    await join(admin, "guest@example.com");
    expect(await membership(admin.orgId, guest.userId)).toEqual({ role: "member" });
    const mine = (await callTool(guest, "list_my_companies")).structuredContent.companies;
    expect(mine.map((c: { current: boolean }) => c.current)).toEqual([true, false]);
    // Joining didn't move the old token to the new company.
    expect((await callTool(guest, "who_am_i")).structuredContent.orgId).toBe(guest.orgId);
  });

  it("refuses a removed member's own token on the next call, and deletes it", async () => {
    const admin = await signInForToken("chief@example.com", "Chief");
    const staff = await signInForToken("staff@example.com", "Staff");
    await join(admin, "staff@example.com");
    // A second connection, this one to the chief's company.
    const atChiefs = await connectTo("staff@example.com", staff.userId, admin.orgId);
    expect((await callTool(atChiefs, "who_am_i")).structuredContent.orgId).toBe(admin.orgId);
    const tokens = (orgId: string) =>
      env.AUTH_DB.prepare("SELECT COUNT(*) AS n FROM oauthRefreshToken WHERE userId = ? AND referenceId = ?").bind(staff.userId, orgId).first<{ n: number }>();
    expect((await tokens(admin.orgId))!.n).toBe(1);

    const gone = await callTool(admin, "remove_member", { email: "Staff@example.com" });
    expect(gone.structuredContent).toEqual({ email: "staff@example.com", removed: "member" });
    expect(await membership(admin.orgId, staff.userId)).toBeNull();
    expect(await status(atChiefs)).toBe(403);
    expect((await tokens(admin.orgId))!.n).toBe(0);
    // Their own company and its token are untouched.
    expect((await tokens(staff.orgId))!.n).toBe(1);
    expect(await status(staff)).toBe(200);
    expect((await callTool(admin, "remove_member", { email: "staff@example.com" })).isError).toBe(true);
  });

  it("cancels a pending invitation, and refuses members and self-removal", async () => {
    const admin = await signInForToken("head@example.com", "Head");
    await callTool(admin, "invite_member", { email: "maybe@example.com" });
    await callTool(admin, "invite_member", { email: "maybe@example.com" });
    const count = () => env.AUTH_DB.prepare("SELECT COUNT(*) AS n FROM invitation WHERE email = 'maybe@example.com'").first<{ n: number }>();
    expect((await count())!.n).toBe(1);
    expect((await callTool(admin, "remove_member", { email: "maybe@example.com" })).structuredContent.removed).toBe("invitation");
    expect((await count())!.n).toBe(0);
    expect((await callTool(admin, "remove_member", { email: "head@example.com" })).content[0].text).toContain("yourself");

    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(admin.userId).run();
    for (const [tool, args] of [["invite_member", { email: "x@example.com" }], ["remove_member", { email: "x@example.com" }], ["update_company_settings", { currency: "USD" }]] as const) {
      expect((await callTool(admin, tool, args)).content[0].text, tool).toMatch(/^Forbidden \(403\)/);
    }
  });
});

describe.skipIf(!env.HAS_TEST_DB)("company settings", { timeout: 120_000 }, () => {
  it("saves in the database, caches per company and clears the cache on update", async () => {
    const a = await signInForToken("seta@example.com", "A");
    const b = await signInForToken("setb@example.com", "B");
    const key = `org:${a.orgId}:settings`;
    const defaults = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 0 };
    expect((await callTool(a, "get_company_settings")).structuredContent).toEqual(defaults);
    expect(await env.SETTINGS_KV.get(key, "json")).toEqual(defaults);

    await callTool(a, "update_company_settings", { currency: "USD" });
    expect(await env.SETTINGS_KV.get(key)).toBeNull();
    await callTool(a, "update_company_settings", { salesThreshold: 2500.5 });
    const now = { currency: "USD", fiscalYearStartMonth: 7, salesThreshold: 2500.5 };
    expect((await callTool(a, "get_company_settings")).structuredContent).toEqual(now);
    expect((await callTool(b, "get_company_settings")).structuredContent).toEqual(defaults);
  });
});

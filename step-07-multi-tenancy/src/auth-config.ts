// Better Auth's configuration, as a plain function with no Worker imports.
//
// Two places need it:
// - src/auth.ts builds the real auth server with the D1 binding.
// - scripts/auth-cli.ts lets `npx auth generate` read the same plugin list
//   in Node.js, where `cloudflare:workers` doesn't exist, to write the SQL
//   that creates the tables.
// Keeping one function means the tables always match the plugins.
import type { BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { sso } from "@better-auth/sso";
import { fetchClientMetadataResource } from "./cimd-fetch";

export interface AuthSettings {
  /** The D1 binding (env.AUTH_DB). Better Auth sees it has prepare(), batch() and exec() and uses its D1 driver. */
  database: BetterAuthOptions["database"];
  /** This Worker's origin, such as http://localhost:5173 or https://learn-mcp-step-07.<you>.workers.dev */
  baseURL: string;
  /** Signs cookies, the OAuth query and encrypted values. Long, random and never committed. */
  secret: string;
  /** The IDs of the companies a user belongs to right now (companiesOf in src/tenant.ts). */
  companiesOf: (userId: string) => Promise<string[]>;
  /**
   * Google and GitHub sign-in. Each one is turned on only when both its
   * client ID and secret are set, so the server still works without them.
   */
  social?: {
    google?: { clientId: string; clientSecret: string };
    github?: { clientId: string; clientSecret: string };
  };
}

// What a session started by one company's SSO may not do. These act on a
// company picked by an ID in the request, or add a second company.
const NOT_FOR_SSO_SESSIONS = [
  "/organization/accept-invitation",
  "/organization/cancel-invitation",
  "/sso/register",
  "/sso/update-provider",
  "/sso/delete-provider",
  "/sso/request-domain-verification",
  "/sso/verify-domain",
];

export function authOptions({ database, baseURL, secret, companiesOf, social = {} }: AuthSettings) {
  return {
    appName: "Stockroom sales (learn-mcp step 07)",
    baseURL,
    // Every Better Auth endpoint lives under /api/auth (the default, written
    // out so it's easy to find): sign-in, /oauth2/authorize, /oauth2/token, /jwks.
    basePath: "/api/auth",
    secret,
    database,
    // Members are removed with the remove_member tool, which also remembers
    // the removal (see src/members.ts). The plugin's own two ways out would
    // skip that, so they are switched off.
    disabledPaths: ["/organization/remove-member", "/organization/leave"],
    hooks: {
      // An SSO provider must belong to a company. The plugin itself checks
      // that whoever registers it is an admin of that company; we add that
      // the company is required, so no provider floats free of the rules.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/sso/register" && !(ctx.body as { organizationId?: string } | undefined)?.organizationId) {
          throw new APIError("BAD_REQUEST", { message: "Register an SSO provider for a company: organizationId is required." });
        }
        // A company's identity provider vouches for its staff, and whoever
        // runs it could sign in as any of them. So such a session stays in
        // that company, even if the person also belongs to others.
        if (!ctx.path.startsWith("/organization/") && !ctx.path.startsWith("/sso/")) return;
        const boundTo = ssoCompanyOf((await getSessionFromCtx(ctx))?.session);
        if (!boundTo) return;
        const input = { ...(ctx.query as object | undefined), ...(ctx.body as object | undefined) } as {
          organizationId?: string | null;
          organizationSlug?: string;
        };
        const elsewhere = input.organizationSlug !== undefined || (input.organizationId && input.organizationId !== boundTo);
        if (elsewhere || NOT_FOR_SSO_SESSIONS.includes(ctx.path)) {
          throw new APIError("FORBIDDEN", {
            message: "You signed in with your company's SSO, which works only for that company. Sign in another way to do this.",
          });
        }
      }),
    },

    // Sign in with email and password (your choice in prompt 2). Better Auth
    // stores a slow hash of the password in the `account` table, never the
    // password itself. autoSignIn signs a new user in right after sign-up, so
    // the OAuth flow carries on without a second form.
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: 10,
    },

    // "Continue with Google / GitHub". These only prove who the person is.
    // The session hook below still gives a new user their own company, and
    // the company and role still come from our member table, exactly as
    // after an email sign-in. Callback: <baseURL>/api/auth/callback/<provider>.
    socialProviders: social,

    // Account linking stays on Better Auth's safe default: a Google or GitHub
    // sign-in joins an existing email account only if that account's address
    // was verified. We send no verification emails, so an email sign-up is
    // never verified, and anyone could sign up first with someone else's
    // address to wait for them. So those sign-ins are refused, not linked.

    session: {
      // Set by the hook below, never by the client (migrations/0003).
      additionalFields: { ssoOrganizationId: { type: "string", required: false, input: false } },
    },

    databaseHooks: {
      // Every session starts with a company selected, and a user must never
      // be without one. So right before a session is saved (at sign-up and at
      // every sign-in), find the user's first company, or create their
      // personal company with them as admin if they have none yet. That
      // company is the one the next OAuth consent, and its tokens, are for.
      //
      // Why here and not in a "user created" hook: Better Auth runs a user's
      // after-create hooks only once the sign-up has finished, which is after
      // this first session was saved without a company.
      session: {
        create: {
          before: async (session, ctx) => {
            if (!ctx) throw new Error("Missing context when starting a session.");
            // Signed in through a company's SSO? Then this session is bound to
            // that company, as a member if they weren't one yet.
            const providerId = (ctx.params as { providerId?: string } | undefined)?.providerId;
            const sso = providerId && ctx.path.startsWith("/sso/")
              ? await joinSsoCompany(ctx.context.adapter, providerId, session.userId)
              : null;
            const orgId = sso?.isMember ? sso.orgId : await ensureCompany(ctx.context.adapter, session.userId);
            return { data: { ...session, activeOrganizationId: orgId, ssoOrganizationId: sso?.orgId ?? null } };
          },
        },
      },
    },

    plugins: [
      // Companies (organizations), members and roles. Better Auth's built-in
      // roles are owner, admin and member; we only use admin and member.
      organization({
        creatorRole: "admin",
        // Companies are created by our sign-up hook, not by users from a tool.
        allowUserToCreateOrganization: false,
        // We send no email, so knowing an invitation's ID proves nothing.
        // Only someone who has proved they own the address may accept.
        requireEmailVerificationOnInvitation: true,
      }),

      // Signs access tokens as JWTs and publishes the public keys at
      // /api/auth/jwks, so /mcp can check a token without a database call.
      jwt(),

      // The OAuth 2.1 authorization server for MCP. It is built on
      // @better-auth/oauth-provider, so don't add oauthProvider() as well.
      mcp({
        // The MCP endpoint these tokens are for. Every token's audience (aud)
        // is this URL, and a token made for any other server is refused.
        resource: `${baseURL}/mcp`,
        // Our own HTML pages (src/pages.ts) for signing in and for "Allow?".
        loginPage: "/login",
        consentPage: "/consent",
        // openid/profile/email describe the user; offline_access lets the
        // client get a refresh token so the user doesn't sign in every hour.
        scopes: ["openid", "profile", "email", "offline_access"],
        // Dynamic Client Registration: the fallback the 2026-07-28 spec still
        // allows for clients that don't use CIMD. Public clients (Claude,
        // ChatGPT) register without a prior token, so that must be allowed too.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Fix the company before consent. The consent, and every token from
        // it, is stored against this "reference": the session's company.
        postLogin: {
          page: "/choose-company",
          // Ask "which company?" on every connect by someone with more than
          // one, or whose session still names a company they have left.
          // Never ask again straight after the choice (isContinuation), or
          // the browser would loop between here and the picker.
          shouldRedirect: async ({ user, session, isContinuation }) => {
            // An SSO session has nothing to choose: it is for one company.
            if (isContinuation || ssoCompanyOf(session)) return false;
            const mine = await companiesOf(user.id);
            return mine.length > 1 || !mine.includes(activeCompany(session) ?? "");
          },
          // The last check before a company is written into tokens: the
          // user must still be a member of it.
          consentReferenceId: async ({ user, session }) => {
            const orgId = ssoCompanyOf(session) ?? activeCompany(session);
            if (!orgId || !(await companiesOf(user.id)).includes(orgId)) {
              throw new APIError("FORBIDDEN", { message: "You aren't a member of this company. Ask its admin for an invitation, or choose another company." });
            }
            return orgId;
          },
        },
        // Put the company into the signed token. The server sets it; the
        // client can't change it without breaking the signature.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents: the client_id is a URL to the app's own
      // description. The profile applies the rules MCP 2026-07-28 pins.
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),

      // Single sign-on (prompt 9): a company's admin registers the company's
      // own OIDC or SAML identity provider, and its staff then sign in with
      // their work accounts. SSO only proves WHO someone is. Which company
      // they act in and their role stay ours: the member table, checked on
      // every /mcp call.
      sso({
        // The plugin must not add members itself: it would add a removed
        // person again at their next sign-in. joinSsoCompany below does it.
        organizationProvisioning: { disabled: true },
        // A company rarely needs more than a couple of providers.
        providersLimit: 5,
        // Staff are routed to a provider by their email domain, so a company
        // must prove it owns that domain (a DNS TXT record) before anyone can
        // sign in through it. Without this, any company's admin could claim
        // "acme.example" and catch Acme's employees at sign-in.
        domainVerification: { enabled: true },
      }),
    ],
  } satisfies BetterAuthOptions;
}

/** The company this browser session has selected, if any. */
function activeCompany(session: Record<string, unknown>): string | undefined {
  return (session as { activeOrganizationId?: string | null }).activeOrganizationId ?? undefined;
}

/** The company whose SSO started this session, if one did. */
function ssoCompanyOf(session: Record<string, unknown> | undefined): string | undefined {
  return (session as { ssoOrganizationId?: string | null } | undefined)?.ssoOrganizationId ?? undefined;
}

/** True if `email` is at one of a provider's domains ("acme.example, acme.pk") or a subdomain. */
function atDomain(email: string, domains: string): boolean {
  const host = email.toLowerCase().split("@")[1] ?? "";
  return domains.toLowerCase().split(",").map((d) => d.trim()).some((d) => d && (host === d || host.endsWith(`.${d}`)));
}

// The small part of Better Auth's database adapter the hook uses.
type Adapter = {
  findOne<T>(q: { model: string; where: { field: string; value: string }[] }): Promise<T | null>;
  create<T>(q: { model: string; data: Record<string, unknown> }): Promise<T>;
};

/**
 * For a sign-in through SSO provider `providerId`: if the provider belongs to
 * a company, make sure the user is a member of it (role "member" when new; an
 * admin promotes them, the identity provider can't). Returns that company and
 * whether they are a member, or null for a provider without a company.
 *
 * Nobody is added if an admin removed them, or if their email isn't at a
 * domain the company has proved it owns: a provider can claim any address.
 *
 * Why here: Better Auth saves the session before the SSO plugin adds the
 * membership, so without this the first session would get a personal
 * company instead of the one the user signed in through.
 */
async function joinSsoCompany(adapter: Adapter, providerId: string, userId: string) {
  const provider = await adapter.findOne<{ organizationId: string | null; domain: string }>({
    model: "ssoProvider",
    where: [{ field: "providerId", value: providerId }],
  });
  if (!provider?.organizationId) return null;
  const orgId = provider.organizationId;
  const member = await adapter.findOne<{ id: string }>({
    model: "member",
    where: [{ field: "userId", value: userId }, { field: "organizationId", value: orgId }],
  });
  if (member) return { orgId, isMember: true };

  const user = await adapter.findOne<{ email: string }>({ model: "user", where: [{ field: "id", value: userId }] });
  const email = user?.email.toLowerCase() ?? "";
  if (!atDomain(email, provider.domain)) return { orgId, isMember: false };
  const removed = await adapter.findOne<{ id: string }>({
    model: "invitation",
    where: [{ field: "organizationId", value: orgId }, { field: "email", value: email }, { field: "status", value: "removed" }],
  });
  // Only a new invitation from an admin brings them back.
  if (removed) return { orgId, isMember: false };
  await adapter.create({ model: "member", data: { organizationId: orgId, userId, role: "member", createdAt: new Date() } });
  return { orgId, isMember: true };
}

/** Returns the user's first company, creating "<name>'s company" with them as admin if they have none. */
async function ensureCompany(adapter: Adapter, userId: string): Promise<string> {
  const membership = await adapter.findOne<{ organizationId: string }>({
    model: "member",
    where: [{ field: "userId", value: userId }],
  });
  if (membership) return membership.organizationId;

  const user = await adapter.findOne<{ name: string; email: string }>({
    model: "user",
    where: [{ field: "id", value: userId }],
  });
  const now = new Date();
  const org = await adapter.create<{ id: string }>({
    model: "organization",
    data: {
      name: `${user?.name || user?.email || "My"}'s company`,
      slug: `personal-${userId.toLowerCase()}`, // unique, because the user ID is
      createdAt: now,
    },
  });
  await adapter.create({
    model: "member",
    data: { organizationId: org.id, userId, role: "admin", createdAt: now },
  });
  return org.id;
}

# Tenancy decision record: Stockroom sales server (step 07)

- **Status:** decided 2026-12-30. The tenant context (prompt 3) and the router (prompt 4) are built.
- **Context:** one deployment serves many small distributors on a shared plan, plus one large retailer that requires its own database and its own sign-in. A single leak between them would end the business.

## The three isolation models

| | Shared tables + row-level security | Schema per company | Database (Neon project) per company |
| --- | --- | --- | --- |
| **Isolation** | The database filters every row by company. One policy or role mistake affects everyone | The connection picks a schema. A wrong setting reads another company | Separate database and password. The connection picks it, so routing must be right |
| **Cost per company** | A few rows | A set of tables | A project with its own compute and storage. Idle ones scale to zero |
| **Migrations** | Once | Once per schema | Once per database. They can drift apart |
| **Noisy neighbours** | Shared compute: one heavy query slows all | Still shared compute | Own compute |
| **Backups and restore** | Neon restores a whole branch, so one company can't be restored alone without copying its rows out | Same branch, so the same problem | Restore one company without touching the others |
| **Deleting a company** | Delete by `org_id` from every table | Drop the schema | Delete the project |
| **Compliance** | Hard to satisfy "our data must be separate". One region for all | Separate names, not separate infrastructure | Separate database, and its own region if needed |
| **Scaling limit** | Very high | Thousands of schemas strain Postgres's catalog | Plan limits on the number of projects |

## Decision

1. **Default: shared tables with forced row-level security** (built in step 6), for most companies. It is cheap for many small customers, needs one migration run, and the database still refuses other companies' rows if a query forgets its filter.
2. **Enterprise tier: a dedicated Neon project per company**, reached through its own Hyperdrive config, with the same migrations and the same row-level security.
3. **Schema per company: rejected.** It adds a migration per company but still shares compute, passwords and restore with everyone.

### Where this differs from Neon's advice

[Neon's multitenancy guide](https://neon.com/docs/guides/multitenancy) recommends **one project per tenant** where possible, and calls shared tables with RLS a good starting point. We start with shared tables because Stockroom has many small customers, a project each would multiply migrations, Hyperdrive configs and monitoring, and a Worker needs one binding declared per database. The tenant router keeps the other choice open: moving a company out changes its tier and its data, not the tools.

[Book lesson 19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/) gives the rule we follow: everyone starts shared, and a company moves only for a reason written down (a contract, a size that slows others, or its own backup schedule).

### Why a separate project, not a second database in the same project

A second database on the same branch would share compute, restore history and the `stockroom_app` role's password with the shared one. That doesn't meet the retailer's requirement.

## What the enterprise tier does **not** separate

Say this to the client before selling it:

- Sign-in data (names, emails, memberships, tokens) stays in the one D1 database, for every tier.
- The Worker, the KV namespace and the logs are shared.
- The Worker can reach every database. Separation at run time depends on the tenant router.

## Tenant context

`{ orgId, userId, role, tier }`, resolved once per request:

| Field | Source |
| --- | --- |
| `orgId` | The verified token's `org_id`, chosen when the user connects. Never tool input |
| `userId` | The verified token's `sub` |
| `role` | The D1 `member` table, read on every request, so removal and demotion apply on the next call |
| `tier` | A `tenants` table in the shared Neon database, read on every request |

**The `tenants` table** (`org_id`, `tier`, `database binding name`) lives in the shared Neon database, not D1, because D1 holds auth data only. It has forced row-level security, and `stockroom_app` may only `SELECT` from it. Only the owner's scripts write it.

**Router rules:**

- No row means `shared`, because new sign-ups have none.
- `enterprise` with a missing or unknown binding is an **error**. It never falls back to the shared database.
- Binding names come from a fixed list in code, not freely from the table.
- **Accepted risk:** if an enterprise company's row were deleted, it would be treated as shared and see an empty company there. The owner-only write rule limits this, and a test covers it.

## Making a company enterprise

1. Add its binding to `src/databases.ts` and `cloudflare.config.ts`, and run `npm run db:migrate:all`.
2. Copy its rows into the new database. **Nothing moves them for you**, and until you do, the company sees an empty database.
3. In the **shared** database, as the owner: `INSERT INTO tenants VALUES ('<org id>', 'enterprise', 'HYPERDRIVE_MEGAMART');`

The row is read on every request, so it applies to the company's next call.

## Every place the server touches company data

| Place | Today (copied from step 6) | How it gets the tenant context | Prompt |
| --- | --- | --- | --- |
| `answer_business_question`, `list_orders`, `get_sales_summary`, `compare_designs` | `forTenant`, `org_id` in every query | `forTenant(ctx)` picks the database from the tier, then sets the company for one transaction | 3, 4 |
| `create_order` | Same, plus a per-company lock | Same | 3, 4 |
| `describe_schema` | `forTenant`, reads table definitions only | Same, so it shows the caller's own database | 4 |
| `who_am_i` | Token and membership | Reads the context | 3 |
| `list_company_members` | Queries D1 itself in `index.ts`, filtered by the caller's company | Move to a tenant-scoped helper that takes `ctx` | 3 |
| Resources | None (notes were replaced in step 6) | Any new one receives `ctx` | 3 |
| Prompts | None | Same | 3 |
| Workers KV | Not bound yet | Keys only through `tenantKey(ctx, ...)`: `org:<orgId>:settings` | 3, 5 |
| New company tools | Not built | Context only, admin checks by `ctx.role` | 5 |
| Sign-in (`auth-config.ts`) | Session picks the user's **first** company; SSO adds a missing member | Company picker at connect time; SSO must not re-add a removed person | 5, 6, 8 |
| D1 auth tables | Members, roles, sessions, consents, tokens | Filtered by `orgId` from the context | 3, 5 |
| Logs | Error codes only, no rows. No per-call line | One line per tool call: company, user, tool, outcome, time. No inputs or results | 3 |
| Hyperdrive | Query caching off | Caching off on every config, including dedicated ones | 4 |
| Scripts (`migrate`, seed) | Owner role, one database | Migrate every tenant database in one run | 4 |
| Later: Durable Objects, queues, Workflows, tasks, events | Not built | `tenantObjectName(ctx)` and `TenantEnvelope`, re-checked when handled | 3, then steps 11 to 15 |

## Members, invitations and settings (prompt 5)

- **No email is sent.** An admin tells the invitee to open `/invitations`. An invitation is accepted only by a signed-in user whose **verified** email is the invited one, so in practice they sign in with Google or GitHub. Company SSO doesn't count: we don't take the provider's word that an address is verified. **Someone who already made an email-and-password account here can't accept**, because we never verify those addresses.
- **Removal is remembered** as an invitation with status `removed`, so company SSO doesn't add the person again. A new invitation lifts it.
- **Two admins removing each other at the same moment** could leave a company with no admin, because the check and the delete are separate steps. Fixing it needs one conditional delete, outside Better Auth's adapter.
- **Removing someone has no confirmation step yet.** Step 16 adds it.
- **Settings are cached** for up to 5 minutes. Never use them to decide permissions.

## Company SSO (prompt 6)

An admin links the company's OIDC provider to the company (`POST /api/auth/sso/register` with `organizationId`), then proves the email domain with a DNS TXT record. Staff at that domain who sign in through it join as **member**.

| | Step 4 setup | Now |
|---|---|---|
| Who adds the membership | The plugin, and our hook for the first session | Only our hook, which skips removed people and other domains |
| Company of the connection | The user's first company, or the SSO one | Always the SSO company |
| Someone in two companies | Could connect to either | No picker. An SSO session can't switch to, or manage, the other company |

**Two companies:** to use the other one, sign in another way (password, Google or GitHub) and connect again. Why: whoever runs Acme's identity provider can sign in as any Acme employee, so that sign-in must not open another company's data.

**Still open:**
- SSO is not **required**. Someone in Acme can still sign in with Google or a password and connect to Acme, so disabling them at the provider doesn't end their access here. Use `remove_member`.
- An account first created by SSO has an unverified email, so it can't later link Google or GitHub, or accept an invitation from another company.
- An account first created with a password can't sign in by SSO (Better Auth won't link to an unverified address).

## Limits and risks we accept for now

- **Noisy neighbours:** shared companies share compute. Prompt 4 should add a per-transaction `statement_timeout`; per-company rate limits come with Durable Objects in step 11.
- **Tokens outlive membership:** a removed person's token stays valid until it expires, but the membership check on every request refuses it.
- **Settings cache:** KV can serve an old value for about a minute in other locations, even after we delete it. Don't use cached settings to decide permissions.
- **Restore:** one shared company can't be restored alone. The Neon Free plan keeps up to 6 hours of restore history ([plans](https://neon.com/docs/introduction/plans)).
- **Compliance certificates:** Neon lists SOC 2 and HIPAA on the Scale plan only. A separate project on a free plan is not a compliance guarantee.
- **Closing a company** (not built in this step): stop new tokens and remove consents, delete its rows or project, its KV keys and its memberships, and record it.

## Test results

`test/tenancy/` sets up one shared company and one with its own database, leaves an old copy of each in the other's database, and attacks in **both directions**. It runs with `npm test`.

| Attempt | Expected | Result |
|---|---|---|
| Every tool, with arguments that reach for B | Nothing of B's returned or changed | Refused |
| `org_id` or `user_id` added to a tool's arguments | Ignored or refused | Refused |
| Guessed order numbers, B's page cursor | Only A's orders | Refused |
| Resources, prompts, note URIs | The server offers none; the test fails if one appears | Nothing to reach |
| Forged KV key parts; B's settings already cached | A's keys only | Refused |
| Every table with no `WHERE`, in both databases | Only the set company's rows; none with no company | Refused (row-level security) |
| Select B's company while connecting; edit the token's company | 403; 401 | Refused |
| A removed person's token, for each company | 403 on the next call | Refused |

**Checking that the tests can fail** (changes made for one run, then undone): with row-level security off on `orders`, 2 tests failed; with the enterprise company sent to the shared database, 4 failed.

**Last run:** 2026-12-31, all 18 passed on local Postgres 16. Against Neon: all 18 passed on 2026-12-31 (about 8 minutes).

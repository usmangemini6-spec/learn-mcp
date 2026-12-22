# Step 04 notes: Auth

Live server: https://learn-mcp-step-04.salman-mcp.workers.dev/mcp
Route: Semester edition / On my own / FDE Hackathon   (keep one)
Hours: in class ___ · at home ___ · total ___
Defence video: <link>

## What I built and how to run it

I have created an MCP with oAuth enabled. so a user has to login before accessing the MCP and using MCP tools/resources/prompts

## My decisions

Email and password sign-in: email and password on Auth
KV kept for notes, D1 used only for auth. KV is still in use in the step04, and I am storing notes in the KV 
One personal company per user, with the user as its admin, created on their first sign-in.
The company comes from the token, the role from the database on every call. Why not put the role in the token too? the role of user within company is stored in DB and get verfieid in every call. a user you demote or remove would keep their old rights until the token expired. token refresh time is 1 hour.
Note keys org:<orgId>:user:<userId>:note:<id>. Why the company comes first. : because the same user ID can be in multiple companies, so company comes first and then user ID. its morganized as KV start searches the prefix first. if a company leaves, then it is easy to delet all data related to that company whth prefix in the begining of notes.
CIMD first, DCR only as a fallback. Your D1 showed that both clients used CIMD.

## How each client signed in

Checked with: `npx cf d1 query <AUTH_DB id> --sql "SELECT clientId, name, tokenEndpointAuthMethod, createdAt FROM oauthClient"`
(a clientId that is a URL = CIMD; a random string = DCR)

| Client | Registration method | Tested |
| --- | --- | --- |
| claude.ai | CIMD (`https://claude.ai/oauth/mcp-oauth-client-metadata`, auth method `none`) | signed in, who_am_i, create_note, get_note |
| Claude Desktop | same connector as claude.ai (shares its sign-in) | list_notes shows the same notes |
| ChatGPT | CIMD (`https://chatgpt.com/oauth/client.json`, auth method `private_key_jwt`) | second user in another company: who_am_i shows a different user, list_notes empty |

Screenshots: claude.png, chatgpt.png

## SSO and Enterprise-Managed Authorization (optional prompt 9)

**SSO (built).** `@better-auth/sso` 1.7.30 lets a company admin register the company's own OIDC or SAML identity provider (Okta, Microsoft Entra...) for its email domain. On the login page, "Sign in with your company (SSO)" sends the employee to that provider, then back to the same `/oauth2/authorize` request, so the connector sign-in carries on to consent and our own token.
- SSO only answers "who is this?". The company comes from the provider's company, the role from our `member` table (new SSO users join as `member`), and every `/mcp` call still checks both.
- A provider must belong to a company, and only that company's admin can register it.
- Domain verification is on: the company must prove it owns the domain with a DNS TXT record before anyone can sign in through it, so no other company can claim `acme.example`.
- Tested with a fake identity provider in `test/sso.test.ts`; not yet tried with a real Okta or Entra tenant.

**Enterprise-Managed Authorization (not built).** With SSO, each employee still signs in and clicks Allow. With Enterprise-Managed Authorization, the company's identity provider decides once which employees may use the connector: it gives the AI app an ID-JAG (Identity Assertion JWT Authorization Grant), and the app trades it at our token endpoint for our own token, with no login page or consent screen.

To accept an ID-JAG, our auth server would need to:
1. Accept the JWT-bearer grant at `/oauth2/token` with the ID-JAG as the assertion.
2. Check the ID-JAG's signature against the identity provider's published keys (JWKS), and check its issuer (a provider we trust, linked to a company), audience (our auth server), expiry, and the client it was issued to.
3. Map its subject to an existing user (and its email, for accounts created before), and to the company that provider belongs to. Then check membership and role in our `member` table.
4. Issue our own access token for `/mcp`, with `org_id`, exactly as after a normal sign-in.

**Does Better Auth support it?** No. I checked better-auth, @better-auth/mcp, @better-auth/oauth-provider and @better-auth/sso at 1.7.30, 1.7.31 (latest) and 1.8.0-beta.13 (beta), and none accepts the JWT-bearer grant or ID-JAG. So it isn't built; check again when a new release lands.

## Practice

Practice: 1 D, 2 C, 3 A, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A, 11 B, 12 D, 13 C, 14 A, 15 A

## Reflection

- What I learned: An introduction to security and login credentials for accessing an MCP server, and how to configure it using Better Auth and a D1 database.
- What was hard, and how I got past it: I have some knowledge of security, but configuring this and then accessing it from multiple clients (ChatGPT and Claude, on web and desktop), with different users, and with the same Claude/ChatGPT logins but different users on Better Auth, took time to understand. It was tough; I got past it by asking Claude many questions to explain it and by testing each case myself.
- What I will learn next on my own: I will be learning more about integrating Google and GitHub authentication, SSO, and implementing and understanding DCR.

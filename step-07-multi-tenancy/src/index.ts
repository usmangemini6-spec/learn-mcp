// Step 07 (starting from step 06): a multi-tenant server. Sign-in (step 04) stays in D1; the business
// data is sales in Neon Postgres, which replaces the notes of steps 02 to 04.
//
// Two lifetimes matter here:
// - The handler below is created ONCE, when the Worker's isolate starts.
//   It holds no request data, so sharing it between requests is safe.
// - The factory (`createServer`) runs on EVERY request and builds a fresh
//   McpServer with its tools. Nothing about one request can leak into another.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth } from "./auth";
import { registerCompanyTools } from "./company-tools";
import { listMembers } from "./members";
import { resolveTenant, tenantOf, TenantRoutingError, type Tenant } from "./tenant";
import { logToolCalls } from "./tool-log";
import { chooseCompanyPage, consentPage, invitationsPage, loginPage } from "./pages";
import { registerSalesTools } from "./sales-tools";

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// ---------- The server ----------
// `env` (imported from "cloudflare:workers") holds the Worker's bindings.
// It is configuration, not request data, so reading it from module scope
// keeps the server stateless.

/** Builds a new MCP server for one request. Called by the handler every time. */
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-07", version: "0.1.0" });

  logToolCalls(server); // before any tool is registered
  registerSalesTools(server);
  registerCompanyTools(server);

  server.registerTool(
    "who_am_i",
    {
      title: "Who am I",
      description:
        "Show which user is signed in to this connector, which company they connected with and their role there (admin or member). Use this when the user asks who they are signed in as, which company they are working in, or what they are allowed to do.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string(),
        orgId: z.string(),
        role: z.enum(["admin", "member"]),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    // The tenant comes from the verified token and the member table, never from arguments.
    async (_args, ctx) => {
      const { userId, orgId, role } = tenantOf(ctx);
      return {
        content: [{ type: "text" as const, text: `Signed in as user ${userId}, in company ${orgId}, with the role ${role}.` }],
        structuredContent: { userId, orgId, role },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company, with each person's name, email and role (admin or member). Admins only: for a member it returns an error saying so. Use this when an admin asks who is in their company or team.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      // The role was read from the member table on this very request, so a
      // demoted admin loses this tool on their next call.
      if (tenantOf(ctx).role !== "admin") {
        return toolError("Forbidden (403): only a company admin can list the company's members. Ask an admin of your company if you need this list.");
      }
      const members = await listMembers(ctx);
      const text = `${members.length} member(s):\n` + members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n");
      return { content: [{ type: "text" as const, text }], structuredContent: { members } };
    },
  );

  return server;
}

// Created once at module level. It serves /mcp and calls createServer per request.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

// The address of this MCP server. Tokens must name it as their audience, so a
// token minted for another server can't be replayed here.
const resource = `${env.BETTER_AUTH_URL}/mcp`;

// requireMcpAuth checks the Bearer token before anything else runs:
// - no token or a bad one (wrong signature, issuer or audience, expired)
//   -> 401 with a WWW-Authenticate header pointing at
//      /.well-known/oauth-protected-resource/mcp, which is how Claude and
//      ChatGPT discover where to sign the user in;
// - a good token -> our function below, with the verified claims.
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    // Re-check membership on every request: a removed user is refused at once.
    let tenant: Tenant | null;
    try {
      tenant = await resolveTenant(claims);
    } catch (error) {
      // Fail closed: without knowing the company's database, nothing runs.
      const what = error instanceof TenantRoutingError ? error.message : ((error as { code?: string }).code ?? (error as Error).name);
      console.error("Couldn't route the request:", what);
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32002, message: "Your company's data can't be reached just now. Try again in a moment, and tell your admin if it keeps happening." } },
        { status: 503 },
      );
    }
    const clientId = typeof claims.azp === "string" ? claims.azp : "";
    if (!tenant || !clientId) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: "You are no longer a member of the company you connected with. Reconnect to choose another." } },
        { status: 403 },
      );
    }
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    // authInfo travels to every handler as ctx.http.authInfo; tenantOf() reads it.
    return mcpHandler.fetch(request, {
      authInfo: {
        token,
        clientId,
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        expiresAt: claims.exp,
        resource: new URL(resource),
        extra: { tenant },
      },
    });
  },
  { resource },
);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    // Better Auth: sign-in, the OAuth endpoints (/api/auth/oauth2/...), the
    // signing keys (/api/auth/jwks) and the discovery files clients read
    // first (/.well-known/oauth-protected-resource/mcp and
    // /.well-known/oauth-authorization-server/api/auth).
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }
    if (url.pathname === "/login" && request.method === "GET") return loginPage();
    if (url.pathname === "/consent" && request.method === "GET") return consentPage();
    if (url.pathname === "/choose-company" && request.method === "GET") return chooseCompanyPage();
    if (url.pathname === "/invitations" && request.method === "GET") return invitationsPage();

    if (url.pathname === "/mcp") return protectedMcp(request);
    return new Response("learn-mcp step 07. The MCP endpoint is /mcp.", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
} satisfies ExportedHandler<Env>;

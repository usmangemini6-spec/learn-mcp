// Step 07, prompt 5: tools about the company itself. None takes a company or
// user ID: the company is the one the token speaks for. Admin-only tools check
// the role that was read from the member table on this very request.
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { inviteMember, isMyEmail, listMyCompanies, removeMember } from "./members";
import { readSettings, Settings, writeSettings } from "./settings";
import { tenantOf, type TenantContext } from "./tenant";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const toolError = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
const say = (text: string) => [{ type: "text" as const, text }];

/** A 403-style error for members, or null for an admin. */
const adminsOnly = (ctx: TenantContext, what: string) =>
  tenantOf(ctx).role === "admin"
    ? null
    : toolError(`Forbidden (403): only a company admin can ${what}. Ask an admin of your company to do it.`);

// Database errors can carry row values, so only the code is logged.
const failed = (what: string, error: unknown) => {
  console.error(`${what} failed:`, (error as { code?: string }).code ?? (error as Error).name);
  return toolError("That didn't work just now. Try the same request again in a moment.");
};

const describe = (s: Settings) =>
  `Currency ${s.currency}, fiscal year starts in month ${s.fiscalYearStartMonth}, sales threshold ${s.salesThreshold}.`;

const Email = z.email().max(254);

export function registerCompanyTools(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, their role in each, and which one this connection works with. " +
        "To work with a different company the user must disconnect and connect this connector again and pick it; no tool can switch.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })),
        howToSwitch: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async (_args, ctx) => {
      const companies = await listMyCompanies(ctx);
      const howToSwitch = "To work in another company, reconnect this connector and choose that company.";
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " [this connection]" : ""}`);
      return { content: say(`${lines.join("\n")}\n${howToSwitch}`), structuredContent: { companies, howToSwitch } };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Show the company's currency, the month its fiscal year starts and its sales threshold. " +
        "Use this before reporting amounts or fiscal-year figures.",
      inputSchema: z.object({}),
      outputSchema: Settings,
      annotations: READ_ONLY,
    },
    async (_args, ctx) => {
      try {
        const settings = await readSettings(ctx);
        return { content: say(describe(settings)), structuredContent: settings };
      } catch (error) {
        return failed("get_company_settings", error);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the company's currency, fiscal year start month or sales threshold. Send only the fields to change. " +
        "Admins only. It changes settings for everyone in the company, so confirm the new values with the user first.",
      inputSchema: z.strictObject({
        currency: z.string().regex(/^[A-Z]{3}$/, "Use a three-letter code such as PKR or USD.").optional(),
        fiscalYearStartMonth: z.number().int().min(1).max(12).optional().describe("1 is January, 7 is July."),
        salesThreshold: z.number().min(0).max(1_000_000_000).optional(),
      }),
      outputSchema: Settings,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (patch, ctx) => {
      const refused = adminsOnly(ctx, "change the company's settings");
      if (refused) return refused;
      if (Object.values(patch).every((v) => v === undefined)) return toolError("Say which setting to change.");
      try {
        const settings = await writeSettings(ctx, patch);
        return { content: say(`Saved. ${describe(settings)}`), structuredContent: settings };
      } catch (error) {
        return failed("update_company_settings", error);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite a person, by email address, to the signed-in user's company. Admins only. " +
        "No email is sent: give the user the link in the result to pass on.",
      inputSchema: z.strictObject({ email: Email, role: z.enum(["member", "admin"]).default("member") }),
      outputSchema: z.object({ email: z.string(), role: z.string(), expiresAt: z.string(), acceptAt: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }, ctx) => {
      const refused = adminsOnly(ctx, "invite people");
      if (refused) return refused;
      try {
        const invited = await inviteMember(ctx, email, role);
        if (!invited) return toolError(`${email} is already a member of this company.`);
        const result = { email: email.toLowerCase(), role, expiresAt: invited.expiresAt.toISOString(), acceptAt: `${env.BETTER_AUTH_URL}/invitations` };
        return {
          content: say(
            `Invited ${result.email} as ${role}. No email was sent. Ask them to open ${result.acceptAt} before ${result.expiresAt.slice(0, 10)} ` +
            "and sign in with Google or GitHub using that same address.",
          ),
          structuredContent: result,
        };
      } catch (error) {
        return failed("invite_member", error);
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person from the signed-in user's company, or cancel their invitation, by email address. Admins only. " +
        "They lose access at once. Confirm with the user before calling it.",
      inputSchema: z.strictObject({ email: Email }),
      outputSchema: z.object({ email: z.string(), removed: z.enum(["member", "invitation"]) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }, ctx) => {
      const refused = adminsOnly(ctx, "remove people");
      if (refused) return refused;
      try {
        // Refusing this also means a company always keeps an admin.
        if (await isMyEmail(ctx, email)) return toolError("You can't remove yourself. Ask another admin.");
        const had = await removeMember(ctx, email);
        if (!had.member && !had.invitation) return toolError(`${email} is not a member of this company and has no invitation.`);
        const result = { email: email.toLowerCase(), removed: had.member ? ("member" as const) : ("invitation" as const) };
        return {
          content: say(had.member ? `Removed ${result.email}. Their next request is refused.` : `Cancelled the invitation for ${result.email}.`),
          structuredContent: result,
        };
      } catch (error) {
        return failed("remove_member", error);
      }
    },
  );
}

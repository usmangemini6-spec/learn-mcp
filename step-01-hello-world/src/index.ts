// Step 01: a minimal, stateless remote MCP server on Cloudflare Workers.
//
// Two lifetimes matter here:
// - The handler below is created ONCE, when the Worker's isolate starts.
//   It holds no request data, so sharing it between requests is safe.
// - The factory (`createServer`) runs on EVERY request and builds a fresh
//   McpServer with its tools. Nothing about one request can leak into another.
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// One schema per tool input and output: it gives the TypeScript type, the
// runtime check and the JSON Schema the model reads.
const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The name of the person to greet, for example \"Ayesha\"."),
});
const GreetOutput = z.object({ greeting: z.string() });

const GetTimeInput = z.object({
  timezone: z
    .string()
    .max(64)
    .optional()
    .describe(
      "An IANA time zone name such as \"Asia/Karachi\" or \"Europe/London\". Leave it out for UTC.",
    ),
});
const GetTimeOutput = z.object({
  timezone: z.string(),
  iso: z.string(),
  localTime: z.string(),
});

/** Builds a new MCP server for one request. Called by the handler every time. */
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say hello to a person by name. Use this when the user asks you to greet or welcome someone. It does not tell the time.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom's MCP server.` };
      // A short text summary for the model, plus the same data as structured content.
      return { content: [{ type: "text", text: output.greeting }], structuredContent: output };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, optionally in a given IANA time zone (for example \"Asia/Karachi\" for Lahore or Karachi). Use this whenever the user asks what time or date it is anywhere.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();
      let localTime: string;
      try {
        localTime = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A clear, recoverable error: the model can retry with a valid zone.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA time zone. Try a name like "Asia/Karachi" or "America/New_York".`,
            },
          ],
        };
      }
      const output = { timezone: zone, iso: now.toISOString(), localTime };
      return {
        content: [{ type: "text", text: `It is ${localTime} (${zone}).` }],
        structuredContent: output,
      };
    },
  );

  return server;
}

// Created once at module level. It serves /mcp and calls createServer per request.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("learn-mcp step 01. The MCP endpoint is /mcp.", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
} satisfies ExportedHandler<Env>;

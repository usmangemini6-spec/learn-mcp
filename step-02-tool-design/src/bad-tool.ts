// A DELIBERATELY BAD tool, kept only for comparison (see TOOL-DESIGN-COMPARISON.md).
// It does the same job as delete_note in index.ts, but it is NOT registered on
// the server, so Claude and ChatGPT never see it. Don't copy this style.
//
// What's wrong with it, on purpose:
// - Vague name: "process" says nothing about notes or deleting.
// - No title and no description: the model must guess what it does.
// - Loose schema: one free-text string, no pattern, no limit, no describe().
// - No annotations: hosts assume the worst case and can't tell it deletes data.
// - Bare "ok" result: no ID, no structured content, no output schema.
// - Errors are thrown, so the model gets no hint about how to recover.
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadTool(server: McpServer): void {
  server.registerTool(
    "process",
    { inputSchema: z.object({ data: z.string() }) },
    async ({ data }) => {
      const key = `note:${data}`;
      if ((await env.NOTES.get(key)) === null) throw new Error("fail");
      await env.NOTES.delete(key);
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}

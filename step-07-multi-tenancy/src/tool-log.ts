// One log line for every tool call: which company and database, who, which
// tool, how it ended and how long it took. Never the arguments or the result, because
// they hold the company's data.
import type { McpServer } from "@modelcontextprotocol/server";
import { tenantOf, type TenantContext } from "./tenant";

/**
 * Call this before registering tools. It wraps registerTool in one place, so
 * a tool added later is logged without anyone remembering to do it.
 */
export function logToolCalls(server: McpServer): void {
  const register = server.registerTool.bind(server);
  // `any`: registerTool is generic over each tool's schemas. This wrapper only
  // passes the arguments through, and reads ctx, which always comes last.
  server.registerTool = ((name: string, config: any, handler: any) =>
    register(name, config, (async (...args: any[]) => {
      const { requestId, orgId, userId, role, database } = tenantOf(args.at(-1) as TenantContext);
      const started = Date.now();
      let outcome = "threw";
      try {
        const result = await handler(...args);
        outcome = result?.isError ? "error" : "ok";
        return result;
      } finally {
        console.log(JSON.stringify({ event: "tool_call", requestId, orgId, userId, role, database, tool: name, outcome, ms: Date.now() - started }));
      }
    }) as any)) as McpServer["registerTool"];
}

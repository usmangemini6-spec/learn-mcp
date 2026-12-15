import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Sends one MCP tools/call request to the Worker's /mcp endpoint, the same
// way Claude or ChatGPT would, and returns the parsed JSON-RPC reply.
async function callTool(id: number, name: string, args: Record<string, unknown>) {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real client always sends Host; the handler checks it to block DNS rebinding.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      // The 2026-07-28 transport repeats the method and tool name in headers,
      // so gateways can route a request without reading its body.
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
  if (response.status !== 200) throw new Error(`${response.status}: ${await response.text()}`);
  return readJsonRpc(response);
}

// The server may answer as plain JSON or as a one-event SSE stream.
async function readJsonRpc(response: Response) {
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .pop();
    return JSON.parse(data ?? "null");
  }
  return JSON.parse(text);
}

describe("stateless server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User${i + 1}`);
    const replies = await Promise.all(names.map((name, i) => callTool(i + 1, "greet", { name })));

    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.result.structuredContent.greeting).toContain(names[i]);
      // No other user's name may appear in this reply.
      for (const other of names) {
        if (other !== names[i]) expect(reply.result.structuredContent.greeting).not.toContain(`${other}!`);
      }
    });
  });

  it("returns the time in a given time zone", async () => {
    const reply = await callTool(100, "get_time", { timezone: "Asia/Karachi" });
    expect(reply.result.structuredContent.timezone).toBe("Asia/Karachi");
    expect(reply.result.isError).toBeFalsy();
  });

  it("returns a recoverable error for an unknown time zone", async () => {
    const reply = await callTool(101, "get_time", { timezone: "Mars/Olympus" });
    expect(reply.result.isError).toBe(true);
  });
});

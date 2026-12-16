import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Step 03: notes as resources at note://{id}, and the list-changed notice.

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

let nextId = 1000;

// Sends one MCP request the way a client would. `name` fills the Mcp-Name
// header, which 2026-07-28 uses for tools/call (tool name) and
// resources/read (the URI).
function send(method: string, params: Record<string, unknown>, name?: string) {
  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: META } }),
  });
}

// The server may answer as plain JSON or as a one-event SSE stream.
async function rpc(method: string, params: Record<string, unknown>, name?: string) {
  const response = await send(method, params, name);
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop();
    return JSON.parse(data ?? "null");
  }
  return JSON.parse(text);
}

async function createNote(title: string, body: string, category = "general") {
  const reply = await rpc("tools/call", { name: "create_note", arguments: { title, body, category } }, "create_note");
  return reply.result.structuredContent.note as { id: string; title: string };
}

describe("notes as resources", () => {
  it("advertises the note://{id} template", async () => {
    const reply = await rpc("resources/templates/list", {});
    const templates = reply.result.resourceTemplates as Array<{ uriTemplate: string; mimeType?: string }>;
    expect(templates.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists a new note as a resource with its title", async () => {
    const note = await createNote("Restock aisle 4", "Order 20 more crates.", "inventory");
    const reply = await rpc("resources/list", {});
    const found = (reply.result.resources as Array<Record<string, unknown>>).find((r) => r.uri === `note://${note.id}`);
    expect(found).toMatchObject({ name: "Restock aisle 4", mimeType: "text/plain" });
    expect(found?.description).toContain("inventory");
  });

  it("returns the note's text from resources/read", async () => {
    const note = await createNote("Call Ali Traders", "Ask about the late order of 40 boxes.", "customer");
    const uri = `note://${note.id}`;
    const reply = await rpc("resources/read", { uri }, uri);
    expect(reply.result.contents).toHaveLength(1);
    expect(reply.result.contents[0]).toMatchObject({ uri, mimeType: "text/plain" });
    expect(reply.result.contents[0].text).toContain("Call Ali Traders (customer");
    expect(reply.result.contents[0].text).toContain("Ask about the late order of 40 boxes.");
  });

  it("answers -32602 for a note that doesn't exist or a malformed address", async () => {
    for (const uri of ["note://n_doesnotexist1", "note://not-an-id"]) {
      const reply = await rpc("resources/read", { uri }, uri);
      expect(reply.result).toBeUndefined();
      expect(reply.error.code).toBe(-32602);
    }
  });

  it("drops a deleted note from resources/list", async () => {
    const note = await createNote("Temporary", "Delete me.");
    await rpc("tools/call", { name: "delete_note", arguments: { id: note.id } }, "delete_note");
    const reply = await rpc("resources/list", {});
    const uris = (reply.result.resources as Array<{ uri: string }>).map((r) => r.uri);
    expect(uris).not.toContain(`note://${note.id}`);
  });
});

describe("list-changed notification", () => {
  it("advertises resources.listChanged in server/discover", async () => {
    const reply = await rpc("server/discover", {});
    expect(reply.result.capabilities.resources).toMatchObject({ listChanged: true });
  });

  // Checks that a client can open a listen stream for resource list changes.
  // The notice itself is checked by hand with two curl commands against
  // npm run dev: in this test runner, a chunk written to the
  // stream by a second request (create_note) can't be read back here, because
  // the Workers runtime ties stream I/O to the request that made it. The
  // real runtime streams it to the client without that problem.
  it("acknowledges a subscriptions/listen stream for resource list changes", async () => {
    const listen = await send("subscriptions/listen", { notifications: { resourcesListChanged: true } });
    expect(listen.headers.get("content-type")).toContain("text/event-stream");
    const reader = listen.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    while (!buffer.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
    }
    const first = JSON.parse(buffer.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
    expect(first.method).toBe("notifications/subscriptions/acknowledged");
    expect(first.params.notifications).toMatchObject({ resourcesListChanged: true });
    await reader.cancel();
  });
});

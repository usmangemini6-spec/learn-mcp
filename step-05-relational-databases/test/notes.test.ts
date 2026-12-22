import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN, signInForToken } from "./helpers";

// Every /mcp call needs a token now, so sign one test user in for this file.
const session = signInForToken("tester-notes@example.com", "Tester");

// Sends one MCP tools/call request to the Worker's /mcp endpoint, the same
// way Claude or ChatGPT would, and returns the parsed JSON-RPC reply.
let nextId = 1;
async function callTool(name: string, args: Record<string, unknown>) {
  const id = nextId++;
  const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      // A real client always sends Host; the handler checks it to block DNS rebinding.
      host: "localhost:5173",
      authorization: `Bearer ${(await session).accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      // The 2026-07-28 transport repeats the method and tool name in headers.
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
  const reply = await readJsonRpc(response);
  expect(reply.id).toBe(id);
  return reply;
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

// Lists the server's tools, the way a host does when it connects.
async function listTools() {
  const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      host: "localhost:5173",
      authorization: `Bearer ${(await session).accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
  const reply = await readJsonRpc(response);
  return reply.result.tools as Array<{ name: string; title?: string; annotations?: Record<string, boolean>; outputSchema?: unknown }>;
}

describe("tool definitions", () => {
  it("marks read tools read-only and delete_note destructive", async () => {
    const tools = Object.fromEntries((await listTools()).map((t) => [t.name, t]));
    expect(Object.keys(tools).sort()).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes", "who_am_i"]);
    for (const name of ["list_notes", "get_note"]) {
      expect(tools[name].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    expect(tools.create_note.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.delete_note.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // Every tool has a title and an output schema, so hosts can show it and check its structured content.
    for (const tool of Object.values(tools)) {
      expect(tool.title).toBeTruthy();
      expect(tool.outputSchema).toBeDefined();
    }
  });

  it("returns a text summary and structured content from every tool", async () => {
    const created = await callTool("create_note", { title: "Summary check", body: "Text and data." });
    const id = created.result.structuredContent.note.id;
    const replies = [
      created,
      await callTool("list_notes", {}),
      await callTool("get_note", { id }),
      await callTool("delete_note", { id }),
    ];
    for (const reply of replies) {
      expect(reply.result.content[0].type).toBe("text");
      expect(reply.result.content[0].text.length).toBeGreaterThan(0);
      expect(reply.result.structuredContent).toBeTypeOf("object");
    }
  });
});

describe("notes toolset", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", {
      title: "Call Ali Traders",
      body: "Ask about the late order of 40 boxes.",
      category: "customer",
    });
    expect(created.result.isError).toBeFalsy();
    const note = created.result.structuredContent.note;
    expect(note.id).toMatch(/^n_[a-z0-9]{10,24}$/);

    const read = await callTool("get_note", { id: note.id });
    expect(read.result.structuredContent.note.body).toBe("Ask about the late order of 40 boxes.");

    const listed = await callTool("list_notes", { limit: 50 });
    const ids = listed.result.structuredContent.notes.map((n: { id: string }) => n.id);
    expect(ids).toContain(note.id);

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.result.structuredContent.deletedId).toBe(note.id);

    const gone = await callTool("get_note", { id: note.id });
    expect(gone.result.isError).toBe(true);
  });

  it("defaults the category to general", async () => {
    const created = await callTool("create_note", { title: "Reminder", body: "Count the stock on Friday." });
    expect(created.result.structuredContent.note.category).toBe("general");
  });

  it("lists the newest note first", async () => {
    const first = await callTool("create_note", { title: "Older", body: "one" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await callTool("create_note", { title: "Newer", body: "two" });
    const listed = await callTool("list_notes", { limit: 50 });
    const ids: string[] = listed.result.structuredContent.notes.map((n: { id: string }) => n.id);
    expect(ids.indexOf(second.result.structuredContent.note.id)).toBeLessThan(
      ids.indexOf(first.result.structuredContent.note.id),
    );
  });

  it("pages through notes with a cursor", async () => {
    for (let i = 0; i < 3; i++) await callTool("create_note", { title: `Page note ${i}`, body: "x" });
    const page1 = await callTool("list_notes", { limit: 2 });
    expect(page1.result.structuredContent.notes).toHaveLength(2);
    expect(page1.result.structuredContent.nextCursor).toBeTypeOf("string");
    const page2 = await callTool("list_notes", { limit: 2, cursor: page1.result.structuredContent.nextCursor });
    expect(page2.result.structuredContent.notes.length).toBeGreaterThan(0);
  });

  it("returns a recoverable error for an unknown note", async () => {
    const reply = await callTool("delete_note", { id: "n_doesnotexist1" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("list_notes");
  });

  it("keeps notes in KV, so 20 concurrent creates are all readable afterwards", async () => {
    const created = await Promise.all(
      Array.from({ length: 20 }, (_, i) => callTool("create_note", { title: `Bulk ${i}`, body: `Body ${i}` })),
    );
    for (const [i, reply] of created.entries()) {
      const read = await callTool("get_note", { id: reply.result.structuredContent.note.id });
      expect(read.result.structuredContent.note.title).toBe(`Bulk ${i}`);
    }
  });
});

describe("error handling", () => {
  // Every error must be a tool result the model can read (isError + text),
  // never a crash or a protocol error, and must say what to do next.
  function errorText(reply: { result?: { isError?: boolean; content: Array<{ text: string }> } }) {
    expect(reply.result?.isError).toBe(true);
    return reply.result!.content[0].text;
  }

  it("explains invalid input field by field, with a next step", async () => {
    expect(errorText(await callTool("create_note", { title: "x", body: "y", category: "random" }))).toContain(
      'Use "general" if none fit',
    );
    expect(errorText(await callTool("create_note", { title: "", body: "y" }))).toContain("title can't be empty");
    expect(errorText(await callTool("create_note", { title: "x".repeat(101), body: "y" }))).toContain("Shorten it");
    expect(errorText(await callTool("create_note", {}))).toMatch(/title[\s\S]*body/);
    expect(errorText(await callTool("get_note", { id: "Call Ali Traders" }))).toContain("Use list_notes");
    expect(errorText(await callTool("list_notes", { limit: 500 }))).toContain("Use nextCursor");
  });

  it("says how to recover when a note doesn't exist", async () => {
    expect(errorText(await callTool("get_note", { id: "n_doesnotexist1" }))).toContain("Use list_notes");
    expect(errorText(await callTool("delete_note", { id: "n_doesnotexist1" }))).toContain("Use list_notes");
  });

  it("tells the model how to start over after a bad cursor", async () => {
    const reply = await callTool("list_notes", { cursor: "not-a-real-cursor" });
    // Local KV ignores a bad cursor and returns an empty page; real KV rejects it.
    // Either way the model is told to call list_notes without a cursor.
    expect(reply.result.content[0].text).toContain("without a cursor");
  });

  it("returns a safe, retryable error when storage fails", async () => {
    // A note that isn't valid JSON makes KV's json read throw, like a real storage failure.
    const { orgId, userId } = await session; // keys now live under the caller's company and user
    await env.NOTES.put(`org:${orgId}:user:${userId}:note:n_brokennote0001`, "this is not json");
    const text = errorText(await callTool("get_note", { id: "n_brokennote0001" }));
    expect(text).toContain("Try the same request again");
    expect(text).not.toMatch(/SyntaxError|JSON|stack/i); // no internal details leak to the model
  });
});

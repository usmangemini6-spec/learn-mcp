// Step 04: auth. Starts as a copy of step 03 (resources and prompts); sign-in
// is added in the next prompts. From step 03: the step 02 notes toolset, stored in
// Workers KV, now also publishes each note as a resource (note://{id}) and
// offers one prompt, summarize_notes.
//
// Two lifetimes matter here:
// - The handler below is created ONCE, when the Worker's isolate starts.
//   It holds no request data, so sharing it between requests is safe.
// - The factory (`createServer`) runs on EVERY request and builds a fresh
//   McpServer with its tools. Nothing about one request can leak into another.
//
// The notes are NOT kept in a variable in this file. Cloudflare runs many
// copies (isolates) of this Worker in many locations and may stop any of them
// at any time, so a note held in memory would be missing when another copy
// answers the next call, and lost when the copy is recycled. Workers KV is a
// store every copy can read, so the notes survive between calls.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth } from "./auth";
import { type Caller, callerOf, resolveCaller } from "./caller";
import { consentPage, loginPage } from "./pages";

// ---------- Schemas: one per tool input and output ----------

// IDs look like "n_" plus lowercase letters and digits. The pattern stops the
// model from passing a title or a made-up value where an ID belongs.
const NoteId = z
  .string()
  .regex(/^n_[a-z0-9]{10,24}$/, "A note ID looks like n_0abc123xyz9. Use list_notes to find one.")
  .describe("The note's ID, as returned by list_notes or create_note, for example \"n_0abc123xyz9\".");

// A small fixed set of categories that fit Stockroom's back office. An enum
// means the model can only pick a value the server understands.
const CATEGORIES = ["general", "customer", "order", "supplier", "inventory"] as const;
const Category = z
  .enum(CATEGORIES, { error: `Category must be one of: ${CATEGORIES.join(", ")}. Use "general" if none fit.` })
  .describe("What the note is about. Use \"general\" if none of the others fit.");

const NoteSummary = z.object({
  id: z.string(),
  title: z.string(),
  category: Category,
  createdAt: z.string(),
});
const Note = NoteSummary.extend({ body: z.string() });

const ListNotesInput = z.object({
  limit: z
    .number()
    .int()
    .min(1, "limit must be at least 1.")
    .max(50, "limit can be at most 50. Use nextCursor to get more notes.")
    .default(10)
    .describe("How many notes to return, from 1 to 50. Defaults to 10."),
  cursor: z
    .string()
    .max(1024)
    .optional()
    .describe("Leave this out for the first page. To get the next page, pass the nextCursor from the previous list_notes result."),
});
const ListNotesOutput = z.object({
  notes: z.array(NoteSummary),
  nextCursor: z.string().nullable(),
});

const GetNoteInput = z.object({ id: NoteId });
const GetNoteOutput = z.object({ note: Note });

const CreateNoteInput = z.object({
  title: z
    .string()
    .trim()
    .min(1, "The title can't be empty.")
    .max(100, "The title can be at most 100 characters. Shorten it and put the detail in the body.")
    .describe("A short title for the note, up to 100 characters."),
  body: z
    .string()
    .trim()
    .min(1, "The body can't be empty.")
    .max(5000, "The body can be at most 5,000 characters. Split it into two notes.")
    .describe("The full text of the note, up to 5,000 characters."),
  category: Category.default("general"),
});
const CreateNoteOutput = z.object({ note: Note });

const DeleteNoteInput = z.object({ id: NoteId });

// The prompt's one argument. The step calls it a "tag", but these notes are
// grouped by category, so the argument filters by category. MCP sends prompt
// arguments as strings, and an enum of strings fits that.
const SummarizeNotesArgs = z.object({
  category: z
    .enum(CATEGORIES, { error: `category must be one of: ${CATEGORIES.join(", ")}. Leave it out to summarize every note.` })
    .optional()
    .describe(`Only summarize notes in this category: ${CATEGORIES.join(", ")}. Leave it out to summarize every note.`),
});
const DeleteNoteOutput = z.object({ deletedId: z.string() });

// What is kept beside each KV key as metadata, so list_notes can show titles
// without reading every note's body (KV allows up to 1,024 bytes of metadata).
type NoteMetadata = { title: string; category: z.infer<typeof Category>; createdAt: string };
type StoredNote = z.infer<typeof Note>;

// ---------- KV helpers ----------

// Every key starts with the company and the user, both from the verified
// caller (never from tool input): org:<orgId>:user:<userId>:note:<noteId>.
// Listing only that prefix means a user can never see, read or delete
// another user's note, even by guessing its ID.
const prefixFor = (caller: Caller) => `org:${caller.orgId}:user:${caller.userId}:note:`;
const keyFor = (caller: Caller, id: string) => `${prefixFor(caller)}${id}`;

// KV lists keys in alphabetical order. Counting DOWN from a far-future time
// makes newer notes sort first, so list_notes shows the newest notes first.
// The address a note has as an MCP resource. The tools and the resources
// share the same IDs, so a note found with list_notes can be attached as
// note://<id>, and the other way round.
const NOTE_URI_PREFIX = "note://";
const noteUri = (id: string) => `${NOTE_URI_PREFIX}${id}`;

// resources/list returns at most this many notes, newest first. The SDK's
// list callback is not handed a cursor, so it can't page; list_notes can.
const RESOURCE_LIST_LIMIT = 100;

function newNoteId(now: number): string {
  const reverseTime = (8_640_000_000_000_000 - now).toString(36).padStart(11, "0");
  const random = crypto.getRandomValues(new Uint32Array(1))[0].toString(36).padStart(7, "0");
  return `n_${reverseTime}${random}`;
}

// ---------- Errors the model can act on ----------
// Every failure is returned as a normal tool result with isError: true and a
// next step, never thrown. Invalid input never reaches this code: the SDK
// checks each tool's Zod schema first and returns its messages as a tool error.

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

function notFound(id: string) {
  return toolError(`No note has the ID ${id}. Use list_notes to see the notes that exist.`);
}

// Runs a tool's storage work. If KV fails (a network blip, a rate limit, a
// note that isn't valid JSON), it logs the real error for us and gives the
// model a short message it can act on, without internal details.
async function withStorage<T>(action: string, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    console.error(`Notes store failed while trying to ${action}:`, error);
    return toolError(`The notes store couldn't ${action} just now. Try the same request again in a moment.`);
  }
}

// ---------- The server ----------
// `env` (imported from "cloudflare:workers") holds the Worker's bindings,
// here the NOTES KV namespace. It is configuration, not request data, so
// reading it from module scope keeps the server stateless.

/** Builds a new MCP server for one request. Called by the handler every time. */
function createServer(): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-05", version: "0.1.0" },
    // listChanged tells clients this server announces when the list of
    // resources changes (a note created or deleted). See notifyNotesChanged.
    { capabilities: { resources: { listChanged: true } } },
  );

  // ---------- Prompt: summarize_notes ----------
  // A prompt is picked by the user (often as a slash command), not by the
  // model. It only builds a message: it reads and writes nothing itself. The
  // message tells the model which tools and resources to use, so the model
  // does the work with the same notes toolset.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description: "Summarize the saved notes by theme, optionally only one category, quoting each note's ID.",
      argsSchema: SummarizeNotesArgs,
    },
    ({ category }) => {
      const scope = category ? `my notes in the "${category}" category` : "all my notes";
      const text = [
        `Summarize ${scope}.`,
        "",
        "How to do it:",
        `1. Call list_notes with limit 50. If nextCursor is not null, call list_notes again with that cursor until it is null.${category ? ` Keep only the notes whose category is "${category}".` : ""}`,
        "2. Read the full text of each note with get_note. If I have attached a note as a resource (note://<id>), use that text instead of fetching it again.",
        "3. Group the notes by theme and write a short summary of each group. Quote each note's ID, like (n_0abc123xyz9), so I can open it.",
        "4. End with any open actions the notes mention, such as calls to make or orders to chase.",
        "",
        `If there are no ${category ? `"${category}" ` : ""}notes, say so plainly. Don't invent a summary.`,
      ].join("\n");
      return {
        description: category ? `Summary of the ${category} notes` : "Summary of all notes",
        messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
      };
    },
  );

  // ---------- Resources: every note at note://{id} ----------
  // A resource is read, not called: the app or the user decides to attach a
  // note to the conversation, unlike a tool, which the model decides to call.
  // One template covers every note, so nothing is registered per note.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // Answers resources/list. It reads only the KV metadata (titles,
      // categories, dates), never the note bodies, like list_notes.
      list: async (ctx) => {
        const prefix = prefixFor(callerOf(ctx));
        const page = await env.NOTES.list<NoteMetadata>({ prefix, limit: RESOURCE_LIST_LIMIT });
        return {
          resources: page.keys
            .filter((key) => key.metadata) // skip any key written without metadata
            .map((key) => {
              const id = key.name.slice(prefix.length);
              const { title, category, createdAt } = key.metadata!;
              return {
                uri: noteUri(id),
                name: title,
                title,
                description: `A ${category} note from ${createdAt.slice(0, 10)}.`,
                mimeType: "text/plain",
                annotations: { lastModified: createdAt },
              };
            }),
        };
      },
    }),
    {
      title: "Note",
      description: "One saved note, with its title, category, date and full text. Attach it to give the model that note as context.",
      mimeType: "text/plain",
    },
    // Answers resources/read for one note://<id> address.
    async (uri, { id }, ctx) => {
      // The id comes from the client, so check it with the same pattern the
      // tools use before it goes anywhere near KV.
      const parsed = NoteId.safeParse(id);
      if (!parsed.success) throw new ResourceNotFoundError(uri.href, `${uri.href} isn't a note address. Note addresses look like note://n_0abc123xyz9.`);
      const note = await env.NOTES.get<StoredNote>(keyFor(callerOf(ctx), parsed.data), "json");
      // The spec says a missing resource is an error (-32602), never an empty
      // contents list, which could be mistaken for an empty note.
      if (!note) throw new ResourceNotFoundError(uri.href, `No note has the address ${uri.href}.`);
      return {
        contents: [
          { uri: uri.href, mimeType: "text/plain", text: `${note.title} (${note.category}, ${note.createdAt})\n\n${note.body}` },
        ],
      };
    },
  );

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
    // The caller comes from the verified token and the member table, never from arguments.
    async (_args, ctx) => {
      const { userId, orgId, role } = callerOf(ctx);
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
      const caller = callerOf(ctx);
      // The role was read from the member table on this very request, so a
      // demoted admin loses this tool on their next call.
      if (caller.role !== "admin") {
        return toolError("Forbidden (403): only a company admin can list the company's members. Ask an admin of your company if you need this list.");
      }
      const { results } = await env.AUTH_DB
        .prepare(
          `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
           FROM member m JOIN user u ON u.id = m.userId
           WHERE m.organizationId = ? ORDER BY m.createdAt LIMIT 200`,
        )
        .bind(caller.orgId) // the company from the verified token, never from input
        .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
      const members = results.map((m) => ({ ...m, joinedAt: new Date(m.joinedAt).toISOString() }));
      const text = `${members.length} member(s):\n` + members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n");
      return { content: [{ type: "text" as const, text }], structuredContent: { members } };
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the saved notes, newest first, showing each note's ID, title, category and creation time (not the full text). Use this when the user asks what notes exist, wants to browse or find a note, or needs a note's ID. To read one note's full text, use get_note.",
      inputSchema: ListNotesInput,
      outputSchema: ListNotesOutput,
      // Read-only: it changes nothing, so hosts may run it without asking.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit, cursor }, ctx) => withStorage("list the notes", async () => {
      const prefix = prefixFor(callerOf(ctx));
      let page: KVNamespaceListResult<NoteMetadata, string>;
      try {
        page = await env.NOTES.list<NoteMetadata>({ prefix, limit, cursor });
      } catch (error) {
        // KV rejects a cursor it didn't issue. Tell the model how to start over.
        if (cursor) return toolError("That cursor isn't valid. Call list_notes without a cursor to start from the newest notes.");
        throw error;
      }
      const notes = page.keys
        .filter((key) => key.metadata) // skip any key written without metadata
        .map((key) => ({ id: key.name.slice(prefix.length), ...key.metadata! }));
      const nextCursor = page.list_complete ? null : page.cursor;
      const text =
        notes.length === 0
          ? cursor
            ? "No more notes. Call list_notes without a cursor to start from the newest notes."
            : "There are no notes yet. Use create_note to add one."
          : `${notes.length} note(s):\n` +
            notes.map((n) => `- ${n.id}: ${n.title} (${n.category})`).join("\n") +
            (nextCursor ? "\nMore notes exist. Call list_notes again with nextCursor for the next page." : "");
      return { content: [{ type: "text" as const, text }], structuredContent: { notes, nextCursor } };
    }),
  );

  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Read one note in full, including its text, by its ID. Use this when the user wants to open, read or quote a specific note. If you don't have the ID, call list_notes first.",
      inputSchema: GetNoteInput,
      outputSchema: GetNoteOutput,
      // Read-only: it changes nothing, so hosts may run it without asking.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }, ctx) => withStorage("read the note", async () => {
      const note = await env.NOTES.get<StoredNote>(keyFor(callerOf(ctx), id), "json");
      if (!note) return notFound(id);
      return {
        content: [{ type: "text" as const, text: `${note.title} (${note.category}, ${note.createdAt})\n\n${note.body}` }],
        structuredContent: { note },
      };
    }),
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note with a title, text and category. Use this when the user asks to write down, save, remember or add a note. It always creates a new note; it does not change an existing one.",
      inputSchema: CreateNoteInput,
      outputSchema: CreateNoteOutput,
      // A write that adds and never overwrites. Not idempotent: calling it
      // twice saves two notes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, body, category }, ctx) => withStorage("save the note", async () => {
      const now = Date.now();
      const note: StoredNote = { id: newNoteId(now), title, body, category, createdAt: new Date(now).toISOString() };
      const metadata: NoteMetadata = { title, category, createdAt: note.createdAt };
      await env.NOTES.put(keyFor(callerOf(ctx), note.id), JSON.stringify(note), { metadata });
      notifyNotesChanged();
      return {
        content: [{ type: "text" as const, text: `Created note ${note.id}: "${title}".` }],
        structuredContent: { note },
      };
    }),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its ID. Use this only when the user asks to delete or remove a specific note. It cannot be undone. If you don't have the ID, call list_notes first.",
      inputSchema: DeleteNoteInput,
      outputSchema: DeleteNoteOutput,
      // Destructive: hosts may ask the user to confirm. Idempotent: deleting
      // the same note twice leaves the store in the same state.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }, ctx) => withStorage("delete the note", async () => {
      const key = keyFor(callerOf(ctx), id);
      if ((await env.NOTES.get(key)) === null) return notFound(id);
      await env.NOTES.delete(key);
      notifyNotesChanged();
      return { content: [{ type: "text" as const, text: `Deleted note ${id}.` }], structuredContent: { deletedId: id } };
    }),
  );

  return server;
}

// Created once at module level. It serves /mcp and calls createServer per request.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

// Tells listening clients that the list of note resources has changed, so
// they can call resources/list again.
//
// handler.notify publishes on the handler's in-memory event bus. Only
// subscriptions/listen streams held open on THIS handler, in this copy
// (isolate) of the Worker, hear it. A client connected to another copy, or
// with no stream open, gets nothing, and that's fine here: the notice is
// only a hint to refresh, and resources/list always reads the real list
// from KV. Step 15 (Events) delivers changes across every copy.
function notifyNotesChanged() {
  mcpHandler.notify.resourcesChanged();
}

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
    const caller = await resolveCaller(claims);
    if (!caller) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: "You are no longer a member of the company you connected with. Reconnect to choose another." } },
        { status: 403 },
      );
    }
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    // authInfo travels to every handler as ctx.http.authInfo; callerOf() reads it.
    return mcpHandler.fetch(request, {
      authInfo: {
        token,
        clientId: caller.clientId,
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        expiresAt: claims.exp,
        resource: new URL(resource),
        extra: { caller },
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

    if (url.pathname === "/mcp") return protectedMcp(request);
    return new Response("learn-mcp step 05. The MCP endpoint is /mcp.", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
} satisfies ExportedHandler<Env>;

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

const KEY_PREFIX = "note:";
const keyFor = (id: string) => `${KEY_PREFIX}${id}`;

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
    { name: "learn-mcp-step-04", version: "0.1.0" },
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
      list: async () => {
        const page = await env.NOTES.list<NoteMetadata>({ prefix: KEY_PREFIX, limit: RESOURCE_LIST_LIMIT });
        return {
          resources: page.keys
            .filter((key) => key.metadata) // skip any key written without metadata
            .map((key) => {
              const id = key.name.slice(KEY_PREFIX.length);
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
    async (uri, { id }) => {
      // The id comes from the client, so check it with the same pattern the
      // tools use before it goes anywhere near KV.
      const parsed = NoteId.safeParse(id);
      if (!parsed.success) throw new ResourceNotFoundError(uri.href, `${uri.href} isn't a note address. Note addresses look like note://n_0abc123xyz9.`);
      const note = await env.NOTES.get<StoredNote>(keyFor(parsed.data), "json");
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
    async ({ limit, cursor }) => withStorage("list the notes", async () => {
      let page: KVNamespaceListResult<NoteMetadata, string>;
      try {
        page = await env.NOTES.list<NoteMetadata>({ prefix: KEY_PREFIX, limit, cursor });
      } catch (error) {
        // KV rejects a cursor it didn't issue. Tell the model how to start over.
        if (cursor) return toolError("That cursor isn't valid. Call list_notes without a cursor to start from the newest notes.");
        throw error;
      }
      const notes = page.keys
        .filter((key) => key.metadata) // skip any key written without metadata
        .map((key) => ({ id: key.name.slice(KEY_PREFIX.length), ...key.metadata! }));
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
    async ({ id }) => withStorage("read the note", async () => {
      const note = await env.NOTES.get<StoredNote>(keyFor(id), "json");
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
    async ({ title, body, category }) => withStorage("save the note", async () => {
      const now = Date.now();
      const note: StoredNote = { id: newNoteId(now), title, body, category, createdAt: new Date(now).toISOString() };
      const metadata: NoteMetadata = { title, category, createdAt: note.createdAt };
      await env.NOTES.put(keyFor(note.id), JSON.stringify(note), { metadata });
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
    async ({ id }) => withStorage("delete the note", async () => {
      const key = keyFor(id);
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

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("learn-mcp step 04. The MCP endpoint is /mcp.", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
} satisfies ExportedHandler<Env>;

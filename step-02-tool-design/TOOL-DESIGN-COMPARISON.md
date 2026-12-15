# Bad versus good tool design: `process` vs `delete_note`

Both tools delete one note from Workers KV. The good one is `delete_note` in [`src/index.ts`](src/index.ts); the bad one is `process` in [`src/bad-tool.ts`](src/bad-tool.ts), which is not registered on the server. The model chooses and fills in a tool from its name, description and schema alone, so the good version is called correctly far more often.

## What the model sees (simplified)

**Bad**
```json
{ "name": "process", "inputSchema": { "type": "object", "properties": { "data": { "type": "string" } }, "required": ["data"] } }
```

**Good**
```json
{
  "name": "delete_note",
  "title": "Delete a note",
  "description": "Permanently delete one note by its ID. Use this only when the user asks to delete or remove a specific note. It cannot be undone. If you don't have the ID, call list_notes first.",
  "inputSchema": { "properties": { "id": { "type": "string", "pattern": "^n_[a-z0-9]{10,24}$", "description": "The note's ID, as returned by list_notes or create_note, for example \"n_0abc123xyz9\"." } } },
  "annotations": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false }
}
```

## Side by side

| Part | Bad (`process`) | Good (`delete_note`) | Effect on the model and host |
| --- | --- | --- | --- |
| Name | Vague verb, no noun | Verb + the user's noun | "Delete my note about Ali" matches `delete_note`. Clients that search tools by keyword may never surface `process` |
| Description | None | What, when, irreversible, which tool gives the ID | The model knows to call `list_notes` first instead of guessing an ID |
| Input | `data`: any string | `id` with a pattern, an example and a description | The bad tool accepts a title like "Call Ali Traders", finds nothing and fails. The good one rejects it with "Use list_notes to find one" |
| Annotations | None (host assumes the worst) | `destructiveHint: true` | The host can warn and ask before deleting. With none, it can't tell a delete from a read |
| Output | `"ok"` | `"Deleted note n_…"` + `structuredContent.deletedId` | The model can confirm exactly what was deleted |
| Errors | Throws `"fail"` | `isError` + "Use list_notes to see the notes that exist" | The SDK passes on only "fail", with no hint. The good error tells the model its next step |

## Why the good one is called correctly more often

1. **Selection:** the model can only choose a tool whose name and description match the request. `process` matches everything and nothing, so it is either skipped or picked for the wrong job.
2. **Arguments:** a named, described, patterned field tells the model exactly what to pass. A bare `data` string invites titles, sentences or made-up IDs.
3. **Recovery:** a clear error with a next step turns one wrong call into a fixed second call. A bare `"fail"` leaves the model guessing, so it often gives up or asks the user.
4. **Safety:** annotations let Claude and ChatGPT ask before a destructive call, so a wrong guess doesn't silently delete data.

## Try it yourself

1. Temporarily add `import { registerBadTool } from "./bad-tool";` at the top of `src/index.ts` and `registerBadTool(server);` just before `return server;` in `createServer()`.
2. Run `npm run dev` and connect the MCP Inspector to `http://localhost:8787/mcp`.
3. Compare the two tools in the Tools list: what each one tells you before you run it.
4. Call each with the title `Call Ali Traders` instead of an ID, and compare the error messages.
5. Remove both lines again before you commit or deploy.

# Step 03 notes: resources and prompts

Live `/mcp` URL: _not deployed yet (add https://learn-mcp-step-03.<your-subdomain>.workers.dev/mcp after deploying)_

## The summarize_notes prompt

- **What it does.** It builds one user message that asks the model to summarize the notes by theme. The message tells the model which parts of the server to use: `list_notes` (paging with `nextCursor` until it is `null`), then `get_note` for each note's full text, or the `note://<id>` resource if the user has attached one. It also tells the model to quote each note's ID, list any open actions, and say so plainly if there are no notes rather than invent a summary.
- **No side effects.** The prompt reads and writes nothing itself. It only returns the message; the model then does the work through the notes tools.
- **Why the argument is `category`, not `tag`.** The step asks for an optional `tag` argument, but these notes have no tags. Each one has a category (general, customer, order, supplier or inventory). So the optional argument is `category`, checked against the same list the tools use. A category outside that list gets a clear `-32602` error that names the allowed values.

## Why MCP prompts are rarely used today

- **Someone has to pick them by hand.** A prompt is user-controlled: it waits in a menu or behind a slash command until the person finds it and chooses it. Most people simply type their question, so the prompt never runs.
- **Clients show them differently, or not at all.** Some clients list prompts as slash commands, some hide them in an attachment menu, and some don't show them yet. A server author can't count on the user ever seeing the prompt.
- **The model can't use them on its own.** Even when a prompt holds exactly the procedure the task needs, the model can't reach for it. The person has to start it.
- **It's a fixed template.** It fills in arguments and stops. It doesn't adapt once the conversation moves on.

## How a skill served over MCP (step 10) differs

| | MCP prompt (this step) | Skill over MCP (step 10) |
| --- | --- | --- |
| **Who picks it** | The user, from a menu or a slash command | The model, when the task matches the skill's description. The client may ask the user to approve a server's skill once, because installing it is a trust decision |
| **When it loads** | Only when the user chooses it. Its whole text then goes into the conversation | On demand. Only a short name and description sit in context; the full instructions (and any files) load when the model decides they are needed. This is called progressive disclosure |
| **What it carries** | One message template | Instructions plus optional files, versioned on the server next to the tools they describe |
| **Across clients** | Each client shows prompts in its own way, or not at all, so the user experience differs from client to client | The same playbook reaches every connected client that supports the extension, and the model uses it in the same way: no menu to find and nothing for the user to install |

**Why skills work better across clients.** A skill doesn't depend on any client's menu design or on the user knowing it exists. The model finds it by its description and loads it when the work calls for it. Because the server serves it, it also stays in step with the tools: update the server and every client gets the new procedure. Skills over MCP is still a Beta extension (Claude has it on by default for paid plans since 24 November 2026, and ChatGPT has partial support), so check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) before relying on it.

## Tool, resource or prompt? A review of the whole server

The rule I used: a **tool** is for the model to call (an action, or a fetch whose inputs the model chooses), a **resource** is read-only data the app or the user chooses to attach, and a **prompt** is a ready-made request the user picks to start a task.

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool (read-only) | The model must be able to browse and page through notes on its own, mid-task, choosing `limit` and `cursor`. A resource list can't take those inputs, and the SDK's resource list doesn't page |
| `get_note` | Tool (read-only) | The model needs to open a note by ID whenever the task calls for it, without waiting for the user to attach it. Clients that don't show resources yet (some ChatGPT setups) can only reach a note this way |
| `create_note` | Tool | It changes data. Anything with a side effect must be a tool, never a resource or a prompt |
| `delete_note` | Tool (destructive) | It changes data and can't be undone, so it's a tool marked `destructiveHint: true`, which lets hosts ask the user to confirm |
| `note://{id}` (resources/list and resources/read) | Resource template | A note is read-only data with a stable address. The user can attach exactly the notes they mean, and the model gets them as context without making a tool call |
| `summarize_notes` | Prompt | A repeatable request that the user starts on purpose. It only builds a message; the tools do the work |
| List-changed notice | None of the three | It's a notification, part of the resources feature: a hint to clients that `resources/list` has changed |
| `src/bad-tool.ts` | Not on the server | Step 02's deliberately bad example. It isn't registered, so clients never see it |

**On the overlap.** `get_note` and `note://{id}` return the same text. That's on purpose, not duplication: they serve two different deciders. The tool is for when the model decides it needs a note; the resource is for when the user decides the model should see one. Removing either would break one of those paths.

### Suggestions

1. **Remove `src/bad-tool.ts` from this step.** It was step 02's exercise, it isn't registered, and it points to `TOOL-DESIGN-COMPARISON.md`, which isn't in this folder. It stays in step 02 for grading.
2. **Keep every tool as a tool.** Nothing should move to a resource: each one either changes data or needs inputs the model chooses.
3. **Optional: offer ID completion on the template.** `ResourceTemplate` accepts a `complete` callback for `{id}`, so clients that support completion could suggest note IDs as the user types `note://`. It's a small usability gain, not needed for this step.
4. **Later, move the summary procedure to a skill (step 10).** `summarize_notes` works only when the user picks it. As a skill, the model could load the same procedure by itself whenever someone asks for a summary.

## Reflection

_Write these three lines in your own words at the end of the step._

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:

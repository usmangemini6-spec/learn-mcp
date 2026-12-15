# Step 01 notes

**Live MCP URL:** `https://learn-mcp-step-01.salman-mcp.workers.dev/mcp` (replace after `npm run deploy`)

## What this server is

A stateless remote MCP server on Cloudflare Workers with two tools:

- `greet` takes a required `name` and returns a greeting.
- `get_time` takes an optional IANA `timezone` (for example `Asia/Karachi`) and returns the current time there, or a clear error for an unknown zone.

`createMcpHandler` is created once at module level. Its factory, `createServer`, builds a fresh `McpServer` on every request, so no request data is ever kept in memory.

## Run, test and deploy

Run these inside `step-01-hello-world/`:

```bash
npm install          # first time only
npm run typecheck    # generates worker-configuration.d.ts, then runs tsc
npm test             # Vitest in the Workers runtime: 20 concurrent greet calls, plus get_time
npm run dev          # local server at http://localhost:8787/mcp
```

Inspect it locally in a second terminal:

```bash
npx @modelcontextprotocol/inspector
```

Choose **Streamable HTTP**, enter `http://localhost:8787/mcp`, connect, then list the tools and call each one.

Deploy (publishes a public URL):

```bash
npx wrangler login
npm run deploy
```

The MCP URL is the `https://learn-mcp-step-01.salman-mcp.workers.dev` address Wrangler prints, with `/mcp` on the end.

## Why the server is built per request

If one `McpServer` were created at module level, every request handled by the same isolate would share it: its registered handlers, any per-request state it holds and its transport. With concurrent users, one call's reply could end up in another user's response. Building it in the factory gives every request its own server.

## Practice questions

Practice: 
1B
2D
3A
4
5
6
7
8
9
10
11
12
13
14

## Reflection

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:

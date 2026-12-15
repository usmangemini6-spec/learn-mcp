# Step 02 notes

**Live MCP URL:** https://learn-mcp-step-02.salman-mcp.workers.dev/mcp (check it matches what `npm run deploy` prints)

## What this server is

list_notes
creat_note
delete_note
read_note
notesa re stored in KV on cloudflare

## Run, test and deploy

npm test
npm run deploy

## Why KV and not memory

ecause we need to persist data , memory is individual for every user/worker and KV is centralized, and persistent data until somthing remove it deliberately, for all users keeping one copy with each server having 1 min refresh rate

## How hosts use annotations

hosts use it as a hint, that if tool is for readonly, or not , is it destructive or what. we have 5 annotation in MCP latest SDK

## Tool selection test

| Prompt | Tool expected | Claude picked | ChatGPT picked |
| --- | --- | --- | --- |
| 1. | | | |
| 2. | | | |
| 3. | | | |
| 4. | | | |
| 5. | | | |

## Practice questions

1 B
2 B
3 C
4 D
5 D
6 B
7 D
8 B
9 C
10 D

## Reflection

- **What I learned:** I learned how to define and describe tools for MCP.
- **What was hard and how I got past it:** Wrangler was hard: running it locally, then evaluating and exploring the tools. It was a new concept for me. reading and asking multiple questions from claude with the help of learn-mcp guide got pass it
- **What I will learn next on my own:** I will keep exploring Wrangler in the next chapters and on YouTube, because it needs more practice.

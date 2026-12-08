# Step 00 notes

## Results

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes | Forked and cloned the repo with GitHub Desktop and learned how to tag changes. |
| 2. The terminal | Yes | Checked tool versions and saw that an environment variable only lasts in its own window. |
| 3. Reading TypeScript | Yes | Read `checkStock`: Zod input validation, `await` on `fetch`, and error statuses. |
| 4. HTTP, JSON and APIs | Yes | Ran curl on the GitHub API and read the status line, Content-Type and `default_branch`. |
| 5. SQL basics | Yes | Predicted a JOIN with WHERE and GROUP BY: Karachi Foods with sales of 500. |
| 6. Keeping secrets safe | Yes | Found `.dev.vars` in `.gitignore`, `wrangler secret put` for production, and key rotation. |
| 7. Working with Claude in a Claude project | Yes | Set up a Claude project with my local folder and had Claude write these notes without committing. |

## 2. The terminal

### Tool versions

| Tool | Command | Version |
| --- | --- | --- |
| Node.js | `node --version` | v26.13.0 |
| npm | `npm --version` | 11.20.0 |
| Git | `git --version` | 2.55.0.windows.5 |
| Wrangler | `npx wrangler --version` | 4.171.1 |

All four tools print a version, and Node.js is newer than the required 24.22.1.

### Environment variable

I set the environment variable `STOCKROOM_ENV` in Command Prompt. It is not available in a new Command Prompt window, because the variable only exists in the window where it was created.

## 3. Reading TypeScript

1. **What does `checkStock({ sku: "A-1", quantity: 2.5 }, url)` return?** This call gives an error, because we are passing a non-integer quantity into `checkStock`.
2. **Why is there an `await` before `fetch`?** `await` waits until the fetch response comes back, then moves on to the next line of code.
3. **What does it return if the stock service answers 404?** Anything other than 200 is an error.

## 4. HTTP, JSON and APIs

Results from `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp`:

- **Status line:** `HTTP/1.1 200 OK`
- **Content-Type header:** `application/json; charset=utf-8`
- **`"default_branch"`:** `"main"`

## 5. SQL basics

My prediction for the query's result: `Karachi Foods | 500`

## 6. Keeping secrets safe

- **The `.gitignore` line that keeps `.dev.vars` out of git:** line 11.
- **How the Worker gets `NEON_URL` in production:** from a secret set with `wrangler secret put NEON_URL`.
- **You pushed a real key to your public fork an hour ago. What do you do first?** Make a new key and revoke the old one.

## Step 00: Reflection

- **Learned:** Revised basic command prompt commands, learned keeping secrets safe, installations of tools. Reised and go thourgh JSON and APIs and Typescript. 
- **Hard:** 6th part was difficult. The references also need some time to understand. 
- **Next on my own:** I Will be reviewing it more in detail by re-reading and implmenting the lab provided and YouTube videos or ask Claude for an understanding.

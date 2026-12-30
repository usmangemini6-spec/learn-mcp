// Creates a Hyperdrive config from a git-ignored JSON file (hyperdrive.json
// by default) that holds a database password.
//
// Run with: npm run hyperdrive:create            (reads hyperdrive.json)
//      or:  npm run hyperdrive:create -- other.json
//
// Why a script: query caching can only be turned off through the raw request
// (--body), and Command Prompt can't pass a file's contents as an argument.
// Starting cf directly from Node, with no shell in between, hands it the JSON
// exactly as written, quotes and all. The password never appears on a
// command line, in your terminal history or in a chat.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const file = process.argv[2] ?? "hyperdrive.json";
const body = readFileSync(file, "utf8");
if (body.includes("PASTE-")) {
  console.error(`${file} still has a PASTE-... placeholder. Fill in the host and password first.`);
  process.exit(1);
}
const cf = path.join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");
const run = spawnSync(process.execPath, [cf, "hyperdrive", "create", "--body", body], { stdio: "inherit" });
process.exit(run.status ?? 1);

import { bindings, defineConfig } from "cf/config";

// The config is a function so the sign-in address can follow where the
// Worker runs. `npm run dev` runs in mode "development" and the tests in
// mode "test"; `cf deploy` builds in mode "production".
export default defineConfig(({ mode }) => {
	const local = mode === "development" || mode === "test";
	return {
		worker: {
			name: "learn-mcp-step-04",
			compatibilityDate: "2026-12-18",
			entrypoint: "src/index.ts",
			observability: {
				enabled: true,
			},
			env: {
				// Step 04 has its own KV namespace (learn-mcp-step-04-notes), so it never
				// reads or changes step 03's notes.
				NOTES: bindings.kv({
					id: "14de6963c33e4ce0b7289eaea3245b70",
				}),
				// Better Auth's database: users, sessions, companies, members, OAuth
				// clients and signing keys. Auth data only; notes stay in KV.
				// Paste the id that `npx cf d1 create --name learn-mcp-step-04-auth` prints.
				AUTH_DB: bindings.d1({
					name: "learn-mcp-step-04-auth",
					id: "2aafa760-b584-4b71-ad82-066f14aa4f3b",
				}),
				// This Worker's own origin. It becomes the token issuer, and with
				// "/mcp" added, the audience every token must carry. Not a secret.
				BETTER_AUTH_URL: bindings.text(
					local ? "http://localhost:5173" : "https://learn-mcp-step-04.salman-mcp.workers.dev",
				),
				// Signs cookies and the OAuth state. Locally it comes from .dev.vars;
				// deployed, from `cf workers secrets update BETTER_AUTH_SECRET`.
				BETTER_AUTH_SECRET: bindings.secret(),
			},
		},
	};
});

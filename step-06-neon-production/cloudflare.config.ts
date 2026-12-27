import { bindings, defineConfig } from "cf/config";

// The config is a function so the sign-in address can follow where the
// Worker runs. `npm run dev` runs in mode "development" and the tests in
// mode "test"; `cf deploy` builds in mode "production".
export default defineConfig(({ mode }) => {
	const local = mode === "development" || mode === "test";
	return {
		worker: {
			name: "learn-mcp-step-06",
			compatibilityDate: "2026-12-24",
			entrypoint: "src/index.ts",
			observability: {
				enabled: true,
			},
			env: {
				// Better Auth's database: users, sessions, companies, members, OAuth
				// clients and signing keys. Auth data only; sales data is in Neon.
				// The id that `npx cf d1 create --name learn-mcp-step-06-auth` printed.
				AUTH_DB: bindings.d1({
					name: "learn-mcp-step-06-auth",
					id: "19f39121-fb82-48df-9050-b0a51f2e49e8",
				}),
				// This Worker's own origin. It becomes the token issuer, and with
				// "/mcp" added, the audience every token must carry. Not a secret.
				BETTER_AUTH_URL: bindings.text(
					local ? "http://localhost:5173" : "https://learn-mcp-step-06.salman-mcp.workers.dev",
				),
				// Signs cookies and the OAuth state. Locally it comes from .dev.vars;
				// deployed, from `cf workers secrets update BETTER_AUTH_SECRET`.
				BETTER_AUTH_SECRET: bindings.secret(),
				// The step-06 Neon branch's connection string. Locally it comes from
				// .dev.vars; deployed, from `cf workers secrets update DATABASE_URL`.
				// Temporary: step 6 replaces this with a Hyperdrive binding, which
				// keeps real connections open instead of the server holding a raw
				// connection string, and this secret is deleted then.
				DATABASE_URL: bindings.secret(),
			},
		},
	};
});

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
				// Hyperdrive in front of the step-06 (production) Neon branch, as
				// the stockroom_app role, with query caching off. The id is not a
				// secret; the password lives in Hyperdrive, not here. Locally,
				// `npm run dev` connects straight to the dev branch using
				// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env.
				HYPERDRIVE: bindings.hyperdrive({
					id: "f85fddae781d4f2ab1bdf0fe43ca43cc",
				}),
			},
		},
	};
});

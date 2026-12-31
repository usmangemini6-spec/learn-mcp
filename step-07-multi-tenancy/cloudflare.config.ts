import { bindings, defineConfig } from "cf/config";

// The config is a function so the sign-in address can follow where the
// Worker runs. `npm run dev` runs in mode "development" and the tests in
// mode "test"; `cf deploy` builds in mode "production".
export default defineConfig(({ mode }) => {
	const local = mode === "development" || mode === "test";
	return {
		worker: {
			name: "learn-mcp-step-07",
			// The newest date the pinned local runtime (workerd) supports. Move it
			// forward together with the cf, vite-plugin and vitest-plugin versions.
			compatibilityDate: "2026-12-24",
			entrypoint: "src/index.ts",
			observability: {
				enabled: true,
			},
			env: {
				// Better Auth's database: users, sessions, companies, members, OAuth
				// clients and signing keys. Auth data only; sales data is in Neon.
				// The id that `npx cf d1 create --name learn-mcp-step-07-auth` printed.
				AUTH_DB: bindings.d1({
					name: "learn-mcp-step-07-auth",
					id: "a8e6eaba-0a42-43b4-90d5-7b817249a4fb",
				}),
				// This Worker's own origin. It becomes the token issuer, and with
				// "/mcp" added, the audience every token must carry. Not a secret.
				BETTER_AUTH_URL: bindings.text(
					local ? "http://localhost:5173" : "https://learn-mcp-step-07.salman-mcp.workers.dev",
				),
				// Signs cookies and the OAuth state. Locally it comes from .dev.vars;
				// deployed, from `cf workers secrets update BETTER_AUTH_SECRET`.
				BETTER_AUTH_SECRET: bindings.secret(),
				// Cache for company settings, keyed org:<orgId>:settings. The id that
				// `npx cf kv namespaces create --title learn-mcp-step-07-settings` printed.
				SETTINGS_KV: bindings.kv({
					id: "8b9abf5b17254423a2712764288fe2d0",
				}),
				// Hyperdrive in front of the step-07 (production) Neon branch, as
				// the stockroom_app role, with query caching off. The id is not a
				// secret; the password lives in Hyperdrive, not here. Locally,
				// `npm run dev` connects straight to the step-07-dev branch using
				// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env.
				HYPERDRIVE: bindings.hyperdrive({
					id: "e5fb8bf5c53948209dce8f1735c0572a",
				}),
				// MegaMart, the enterprise company: its own Neon project, so its
				// own Hyperdrive config (caching off, stockroom_app). Listed in
				// src/databases.ts. Locally: .env needs
				// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_MEGAMART.
				HYPERDRIVE_MEGAMART: bindings.hyperdrive({
					id: "f0739ac4eeb24bfdba1c06e27a4432d7",
				}),
			},
		},
	};
});

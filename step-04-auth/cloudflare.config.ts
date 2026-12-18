import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-18",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// Step 04 has its own KV namespace (learn-mcp-step-04-notes), so it never
			// reads or changes step 03's notes. Paste its id here once created.
			NOTES: bindings.kv({
				id: "14de6963c33e4ce0b7289eaea3245b70",
			}),
		},
	},
});

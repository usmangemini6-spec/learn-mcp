import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		compatibilityDate: "2026-12-16",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			NOTES: bindings.kv({
				id: "8cdd743de8724adcb3cb6a30efe58ed6",
			}),
		},
	},
});

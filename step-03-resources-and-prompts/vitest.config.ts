import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), reading this step's
// cloudflare.config.ts, so the test sees exactly what will be deployed.
export default defineConfig({
  plugins: [cloudflareTest({ config: true })],
});

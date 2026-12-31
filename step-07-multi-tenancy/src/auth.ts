// The auth server for this Worker, created once when the Worker starts.
// Like the MCP handler, it holds configuration, not request data, so one
// instance safely serves every request.
import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { authOptions } from "./auth-config";
import { companiesOf } from "./tenant";

export const auth = betterAuth(
  authOptions({
    database: env.AUTH_DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    companiesOf,
    social: socialFromEnv(env as unknown as Record<string, unknown>),
  }),
);

// Google and GitHub are optional, so their four secrets aren't declared in
// cloudflare.config.ts (a declared secret must be set before every deploy).
// Set them with `cf workers secrets update` and they turn on; leave them out
// and the buttons say the provider isn't set up.
function socialFromEnv(vars: Record<string, unknown>) {
  const pair = (id: string, secret: string) =>
    typeof vars[id] === "string" && typeof vars[secret] === "string"
      ? { clientId: vars[id] as string, clientSecret: vars[secret] as string }
      : undefined;
  return {
    google: pair("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"),
    github: pair("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"),
  };
}

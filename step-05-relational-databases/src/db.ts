// A fresh Postgres connection for each request. Cloudflare Workers don't
// keep state between requests, so this step opens one pg Client per call
// and closes it when the work is done. Step 6 replaces this with
// Hyperdrive, which keeps real connections open so a Worker never has to
// do this dance on every request.
import { Client } from "pg";

export async function withDb<T>(
  databaseUrl: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
  // pg emits "error" on a connection that drops while idle (a network
  // blip, Neon's compute scaling down between requests). Without a
  // listener, Node treats that as an unhandled error and crashes the
  // whole Worker instance. Logging it here keeps one dropped connection
  // from taking down requests that have nothing to do with it.
  client.on("error", (err) => {
    console.error("Postgres connection error:", err);
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

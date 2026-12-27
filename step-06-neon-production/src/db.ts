// A new pg Client for each request, pointed at Hyperdrive. Hyperdrive keeps
// the real connections to Neon open and pools them, so this connect is cheap.
// It lends a pooled connection for one transaction at a time, so never rely
// on a setting made outside the transaction that uses it.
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
  // Once we are closing the connection ourselves, pg on Workers reports
  // "socket has been closed". That is expected, so it isn't logged.
  let closing = false;
  client.on("error", (err) => {
    if (!closing) console.error("Postgres connection error:", err);
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end();
  }
}

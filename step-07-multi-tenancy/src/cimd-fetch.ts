// Fetches a Client ID Metadata Document (CIMD) on Cloudflare Workers.
//
// With CIMD, an AI app's client_id is a URL, such as
// https://chatgpt.com/oauth/client.json. When that app starts a sign-in,
// Better Auth's cimd() plugin calls this function to download the document
// and learn the app's name and the addresses it may send the user back to.
//
// Why we write our own: @better-auth/cimd ships a fetcher for Node.js that
// resolves DNS itself and pins the connection. That needs node:dns and raw
// sockets, which a Worker doesn't have. A Worker's fetch() already goes out
// through Cloudflare's network, which can't reach private or internal
// addresses, so the checks left for us are the ones below.
//
// The rules (CIMD spec, and Better Auth's contract for this function):
// - https only, on a real host name: no IP addresses, no localhost.
// - Never follow a redirect. A redirect could send us to an address the
//   document's owner doesn't control, so we hand the 3xx back unread and the
//   plugin rejects it. 304 Not Modified is not a redirect: the plugin asks
//   for it with If-None-Match when it revalidates a cached document.
export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());

  if (url.protocol !== "https:") {
    throw new TypeError("Client metadata must be served over https.");
  }
  if (isBlockedHost(url.hostname)) {
    throw new TypeError("Client metadata must come from a public host name.");
  }

  // redirect: "manual" returns a 3xx response as it is, without following it.
  return fetch(url, { ...init, redirect: "manual" });
}

/** True for IP literals and names that only mean "this machine" or a local network. */
export function isBlockedHost(hostname: string): boolean {
  // "localhost." (with a trailing dot) is the same name as "localhost" in
  // DNS, so drop one trailing dot before comparing.
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true; // IPv6 or IPv4 literal
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal")) return true;
  return !host.includes("."); // a bare name like "intranet"
}

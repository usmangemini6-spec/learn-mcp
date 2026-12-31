// The fixed list of dedicated databases, one per enterprise company. Each
// entry is a Hyperdrive binding (in cloudflare.config.ts) and the name of the
// variable that holds that database's OWNER connection string for migrations.
//
// The tenants table may only name a binding from this list, so a bad or
// tampered row can't point a company at anything else. To add a company:
// add it here, add its binding in cloudflare.config.ts, then add its row.
//
// No imports: the Worker and the Node scripts both read this file.
export const DEDICATED_DATABASES = {
  HYPERDRIVE_MEGAMART: "DATABASE_URL_MEGAMART",
} as const;

export type DedicatedBinding = keyof typeof DEDICATED_DATABASES;
/** Every database a request can be sent to. "HYPERDRIVE" is the shared one. */
export type DatabaseBinding = "HYPERDRIVE" | DedicatedBinding;

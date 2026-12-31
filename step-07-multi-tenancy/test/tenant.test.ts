// Step 07, prompt 3: the naming helpers and the envelope.
import { describe, expect, it } from "vitest";
import { envelopeOf, tenantKey, tenantObjectName, tenantOf, type Tenant } from "../src/tenant";

const ctxFor = (over: Partial<Tenant> = {}) => ({
  http: { authInfo: { extra: { tenant: { orgId: "orgA", userId: "u1", role: "member", tier: "shared", database: "HYPERDRIVE", requestId: "r1", ...over } } } },
});

describe("tenant helpers", () => {
  it("starts every KV key with the company", () => {
    expect(tenantKey(ctxFor(), "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctxFor({ orgId: "orgB" }), "settings")).toBe("org:orgB:settings");
  });

  it("can't be tricked by a separator inside a part", () => {
    expect(tenantKey(ctxFor(), "a:b")).not.toBe(tenantKey(ctxFor(), "a", "b"));
    expect(tenantKey(ctxFor(), "x:org:orgB")).toBe("org:orgA:x%3Aorg%3AorgB");
  });

  it("refuses a key with no parts or an empty one", () => {
    expect(() => tenantKey(ctxFor())).toThrow();
    expect(() => tenantKey(ctxFor(), "settings", "")).toThrow();
  });

  it("names a Durable Object by company and user", () => {
    expect(tenantObjectName(ctxFor())).toBe("org:orgA:user:u1");
  });

  it("puts the company, user and request in the envelope, and no role", () => {
    expect(envelopeOf(ctxFor({ role: "admin" }))).toEqual({ orgId: "orgA", userId: "u1", requestId: "r1" });
  });

  it("fails closed without a tenant", () => {
    expect(() => tenantOf({})).toThrow();
    expect(() => tenantKey({}, "settings")).toThrow();
  });
});

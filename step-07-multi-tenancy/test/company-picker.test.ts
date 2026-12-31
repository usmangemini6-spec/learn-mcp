// Step 07, prompt 3: the user picks the company when they connect, and each
// token stays with that company.
import { describe, expect, it } from "vitest";
import { addCompany, companyOf, finish, pick, post, startConnect, token } from "./connect";
import { signInForToken } from "./helpers";

describe("choosing a company while connecting", () => {
  it("asks a two-company user, and each token keeps its company", async () => {
    const me = await signInForToken("two@example.com", "Two");
    const other = await addCompany(me.userId, "Second company");

    const first = await startConnect("two@example.com");
    expect(first.page.pathname).toBe("/choose-company");
    const firstTokens = await finish(first, await pick(first, other));
    expect(await companyOf(firstTokens.access_token)).toBe(other);

    const second = await startConnect("two@example.com");
    const secondTokens = await finish(second, await pick(second, me.orgId));
    expect(await companyOf(secondTokens.access_token)).toBe(me.orgId);

    // Picking again changed nothing for the first token, or what it refreshes into.
    expect(await companyOf(firstTokens.access_token)).toBe(other);
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: firstTokens.refresh_token, client_id: first.client_id });
    expect(await companyOf(refreshed.access_token)).toBe(other);
  });

  it("doesn't ask a user who has one company", async () => {
    await signInForToken("one@example.com", "One");
    expect((await startConnect("one@example.com")).page.pathname).toBe("/consent");
  });

  it("won't let a user select a company they don't belong to", async () => {
    const me = await signInForToken("outsider@example.com", "Outsider");
    const stranger = await signInForToken("stranger@example.com", "Stranger");
    await addCompany(me.userId, "Another of mine");
    const flow = await startConnect("outsider@example.com");
    const set = await post("/api/auth/organization/set-active", { organizationId: stranger.orgId }, flow.cookie);
    expect(set.status).toBe(403);
  });
});

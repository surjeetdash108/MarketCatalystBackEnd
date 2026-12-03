import request from "supertest";
import { billingApp } from "../../../test/support/billing-app";
import { REFERRAL_FRIEND_CREDIT, REFERRAL_REWARD } from "./referral.service";

jest.setTimeout(30_000);
type App = Awaited<ReturnType<typeof billingApp>>;
let a: App;
afterEach(async () => {
  await a?.close();
});

const preview = (u: ReturnType<App["user"]>, promoCode: string) =>
  u.post("/api/billing/promo/preview", { code: promoCode, planId: "pro", interval: "monthly" });

async function creditOf(app: App, uid: string): Promise<number> {
  const c = app.fs.read("customers", uid) as { customerId?: string } | undefined;
  return c?.customerId ? app.provider.getCreditBalance(c.customerId) : 0;
}

/** The friend's $25: Market Catalyst credits (credits/{uid}), granted when the code is attributed. */
const friendCredits = (app: App, uid: string) =>
  ((app.fs.read("credits", uid) as { balance?: number } | undefined)?.balance ?? 0);

describe("refer a friend: B gets $25 of credits for the first purchase; A gets $25 when B pays", () => {
  it("only a member with an active plan gets a code; the code is random, not derived from the uid", async () => {
    a = await billingApp();
    expect((await a.user("noplan").get("/api/billing/referral")).body).toEqual({ eligible: false, reason: "no_active_plan" });
    await a.subscribe("ref_a", "pro", "monthly");
    const r = (await a.as("ref_a").get("/api/billing/referral")).body;
    expect(r).toMatchObject({ eligible: true, reward: 2500, friendDiscount: 0, friendCredit: 2500, currency: "USD" });
    expect(r.code).toMatch(/^MC-[A-Z2-9]{8}$/);
    expect(r.code).not.toContain("REF_A");
    // Same code every time.
    expect((await a.as("ref_a").get("/api/billing/referral")).body.code).toBe(r.code);
  });

  it("made-up 'MC-…25' codes and the member's own code are rejected; a first-time friend's code is accepted with no discount", async () => {
    a = await billingApp();
    await a.subscribe("ref_a", "pro", "monthly");
    const code = (await a.as("ref_a").get("/api/billing/referral")).body.code;
    const b = a.user("friend_b");
    expect((await preview(b, "MC-HELLO25")).status).toBe(400);
    expect((await preview(b, "MC-25")).status).toBe(400);
    expect((await preview(a.as("ref_a"), code)).status).toBe(400);
    const ok = await preview(b, code);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ valid: true, discountAmount: 0, amountDueToday: 5900 });
    expect(ok.body.description).toMatch(/\$25 off your first purchase/);
    // Previewing the code attaches nothing.
    expect(friendCredits(a, "friend_b")).toBe(0);
  });

  it("a code used at checkout gives B the credits once; A is credited once B pays; a retried event changes nothing", async () => {
    a = await billingApp();
    await a.subscribe("ref_a", "pro", "monthly");
    const code = (await a.as("ref_a").get("/api/billing/referral")).body.code;
    expect(await creditOf(a, "ref_a")).toBe(0);
    const { complete } = await a.subscribe("friend_b", "starter", "monthly", "success", code);
    expect(complete?.status).toBe(200);
    // No discount on B's first invoice: full price.
    const inv = (await a.as("friend_b").get("/api/billing/invoices")).body.invoices[0];
    expect(inv).toMatchObject({ amount: 3900 });
    expect(inv.discountAmount ?? 0).toBe(0);
    expect(await creditOf(a, "ref_a")).toBe(REFERRAL_REWARD);
    expect(friendCredits(a, "friend_b")).toBe(REFERRAL_FRIEND_CREDIT);
    // B's $25 is never also put on the Stripe balance.
    expect(await creditOf(a, "friend_b")).toBe(0);
    expect(a.fs.read("referral_rewards", "friend_b")).toMatchObject({ referrerUid: "ref_a", status: "credited", friendStatus: "credited", amount: 2500 });
    // Re-running the reward (a retried webhook) changes nothing.
    await a.events["referrals"]!.rewardForFirstPayment("friend_b", code);
    expect(await creditOf(a, "ref_a")).toBe(REFERRAL_REWARD);
    expect(friendCredits(a, "friend_b")).toBe(REFERRAL_FRIEND_CREDIT);
  });

  it("signed up from the link (claim): B has $25 of credits at once (shown in Manage Plan); A is credited after B pays", async () => {
    a = await billingApp();
    await a.subscribe("ref_a", "pro", "monthly");
    const code = (await a.as("ref_a").get("/api/billing/referral")).body.code;
    const b = a.user("friend_c");
    expect((await b.post("/api/billing/referral/claim", { code })).body).toEqual({ ok: true, outcome: "claimed" });
    expect((await b.post("/api/billing/referral/claim", { code })).body).toEqual({ ok: true, outcome: "already_claimed" });
    expect(friendCredits(a, "friend_c")).toBe(REFERRAL_FRIEND_CREDIT);
    expect((await b.get("/api/billing/summary")).body.credits).toMatchObject({ balance: REFERRAL_FRIEND_CREDIT });
    await a.subscribe("friend_c", "starter", "monthly");
    expect(await creditOf(a, "ref_a")).toBe(REFERRAL_REWARD);
    // Never granted twice.
    expect(friendCredits(a, "friend_c")).toBe(REFERRAL_FRIEND_CREDIT);
  });

  it("signup page check (signed out): a real code is valid with the $25, a made-up one is not; the owner is never returned", async () => {
    a = await billingApp();
    await a.subscribe("ref_a", "pro", "monthly");
    const code = (await a.as("ref_a").get("/api/billing/referral")).body.code;
    const ok = await request(a.server).post("/api/billing/signup/referral").send({ code: code.toLowerCase() });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ valid: true, code, friendCredit: REFERRAL_FRIEND_CREDIT, currency: "USD" });
    expect((await request(a.server).post("/api/billing/signup/referral").send({ code: "MC-NOPE2345" })).body).toEqual({ valid: false });
    expect((await request(a.server).post("/api/billing/signup/referral").send({ code: "hello" })).body).toEqual({ valid: false });
  });

  it("claim: own code, unknown code and existing customers are refused", async () => {
    a = await billingApp();
    await a.subscribe("ref_a", "pro", "monthly");
    const code = (await a.as("ref_a").get("/api/billing/referral")).body.code;
    expect((await a.as("ref_a").post("/api/billing/referral/claim", { code })).body).toEqual({ ok: false, outcome: "self_referral" });
    expect((await a.user("x").post("/api/billing/referral/claim", { code: "MC-NOPE2345" })).body).toEqual({ ok: false, outcome: "invalid" });
    await a.subscribe("old_d", "starter", "monthly");
    expect((await a.as("old_d").post("/api/billing/referral/claim", { code })).body).toEqual({ ok: false, outcome: "not_first_time" });
    expect(friendCredits(a, "old_d")).toBe(0);
  });

  it("status: a new user can add a code until they claim one; existing customers and the referred cannot", async () => {
    a = await billingApp();
    await a.subscribe("ref_a", "pro", "monthly");
    const code = (await a.as("ref_a").get("/api/billing/referral")).body.code;
    const b = a.user("friend_e");
    expect((await b.get("/api/billing/referral/status")).body).toEqual({ claimedCode: null, canClaim: true });
    await b.post("/api/billing/referral/claim", { code });
    expect((await b.get("/api/billing/referral/status")).body).toEqual({ claimedCode: code, canClaim: false });
    // A paying member was never referred and can't add a code now.
    expect((await a.as("ref_a").get("/api/billing/referral/status")).body).toEqual({ claimedCode: null, canClaim: false });
  });

  it("A gets no credit while B is only on the free trial; it comes with B's first real charge", async () => {
    a = await billingApp({ env: { TRIAL_DAYS: "7" } });
    await a.subscribe("ref_a", "pro", "monthly");
    const code = (await a.as("ref_a").get("/api/billing/referral")).body.code;
    const { complete } = await a.subscribe("friend_b", "starter", "monthly", "success", code);
    expect(complete?.status).toBe(200);
    expect(await creditOf(a, "ref_a")).toBe(0);
    expect(a.fs.read("referral_rewards", "friend_b")).toBeUndefined();
    await a.advanceDays(8);
    expect(await creditOf(a, "ref_a")).toBe(REFERRAL_REWARD);
    expect(friendCredits(a, "friend_b")).toBe(REFERRAL_FRIEND_CREDIT);
  });
});

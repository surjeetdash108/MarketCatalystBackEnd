import { FakeFirestore } from "../../test/support/fake-firestore";
import type { Firestore } from "firebase-admin/firestore";
import { purgeTestModeBilling, resetPlanClaims } from "./test-mode-purge";
import { RestFirestore } from "../../scripts/lib/script-firestore";
import { RestClaimStore } from "../../scripts/lib/script-auth";

function seeded() {
  const fs = new FakeFirestore();
  fs.seed("subscriptions", "staff1", { planId: "pro", livemode: false });
  fs.seed("subscriptions", "cust1", { planId: "pro", livemode: true });
  fs.seed("subscriptions", "old1", { planId: "starter" }); // predates the field = live
  fs.seed("payments", "in_test", { userId: "staff1", livemode: false });
  fs.seed("payments", "in_live", { userId: "cust1", livemode: true });
  fs.seed("customers", "staff1", { customerId: "cus_t", livemode: false });
  fs.seed("subscription_events", "e1", { uid: "staff1", livemode: false });
  fs.seed("stripe_events", "evt_t", { livemode: false });
  fs.seed("checkout_sessions", "sub_t", { uid: "staff1", livemode: false });
  fs.seed("promo_redemptions", "sub_t", { uid: "staff1", livemode: false });
  fs.seed("users", "staff1", {
    email: "s@example.com",
    name: "Staff",
    currentPlan: "pro",
    subscriptionStatus: "ACTIVE",
  });
  fs.seed("users", "cust1", { currentPlan: "pro" });
  return fs;
}

describe("purgeTestModeBilling", () => {
  it("dry run (default use) lists test-mode records and writes nothing", async () => {
    const fs = seeded();
    const r = await purgeTestModeBilling(fs as unknown as Firestore, {
      dryRun: true,
    });
    expect(r.deleted).toMatchObject({
      subscriptions: ["staff1"],
      payments: ["in_test"],
      customers: ["staff1"],
      subscription_events: ["e1"],
      stripe_events: ["evt_t"],
      checkout_sessions: ["sub_t"],
      promo_redemptions: ["sub_t"],
    });
    expect(r.usersReset).toEqual(["staff1"]);
    expect(fs.read("subscriptions", "staff1")).toBeDefined();
    expect(fs.read("users", "staff1")?.currentPlan).toBe("pro");
  });

  it("apply deletes only livemode:false records and resets just the projection fields", async () => {
    const fs = seeded();
    await purgeTestModeBilling(fs as unknown as Firestore, { dryRun: false });
    expect(fs.ids("subscriptions").sort()).toEqual(["cust1", "old1"]);
    expect(fs.ids("payments")).toEqual(["in_live"]);
    expect(fs.ids("customers")).toEqual([]);
    expect(fs.ids("checkout_sessions")).toEqual([]);
    expect(fs.read("users", "staff1")).toMatchObject({
      email: "s@example.com",
      name: "Staff",
      currentPlan: "none",
      subscriptionStatus: null,
    });
    expect(fs.read("users", "cust1")?.currentPlan).toBe("pro");
  });
});

describe("RestFirestore batch delete", () => {
  it("sends a delete write in the commit", async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const db = new RestFirestore("p", "mc", "tok", (url, init) => {
      calls.push({ url, body: init?.body });
      return Promise.resolve({
        status: 200,
        json: () => Promise.resolve({}),
        text: () => Promise.resolve(""),
      });
    });
    const b = db.batch();
    b.delete(db.doc("payments/in_test"));
    await b.commit();
    expect(calls[0].url).toMatch(/documents:commit$/);
    expect(JSON.parse(calls[0].body)).toEqual({
      writes: [
        { delete: "projects/p/databases/mc/documents/payments/in_test" },
      ],
    });
  });
});

describe("resetPlanClaims", () => {
  const store = (initial: Record<string, Record<string, unknown> | null>) => {
    const claims = { ...initial };
    const writes: string[] = [];
    return {
      claims,
      writes,
      get: (uid: string) => Promise.resolve(claims[uid] ?? null),
      set: (uid: string, c: Record<string, unknown>) => {
        writes.push(uid);
        claims[uid] = c;
        return Promise.resolve();
      },
    };
  };

  it("sets plan to none, keeps staff/admin claims, skips none and missing accounts", async () => {
    const s = store({
      paid: { plan: "elite", staff: true, admin: true },
      done: { plan: "none" },
      bare: {},
      gone: null,
    });
    const r = await resetPlanClaims(s, ["paid", "done", "bare", "gone"], {
      dryRun: false,
    });
    expect(r).toEqual({
      dryRun: false,
      reset: ["paid"],
      unchanged: ["done", "bare"],
      missing: ["gone"],
    });
    expect(s.claims.paid).toEqual({ plan: "none", staff: true, admin: true });
    expect(s.writes).toEqual(["paid"]);
  });

  it("dry run reports but writes nothing", async () => {
    const s = store({ paid: { plan: "pro" } });
    const r = await resetPlanClaims(s, ["paid"], { dryRun: true });
    expect(r.reset).toEqual(["paid"]);
    expect(s.writes).toEqual([]);
    expect(s.claims.paid).toEqual({ plan: "pro" });
  });
});

describe("RestClaimStore", () => {
  const fake = (response: unknown) => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const store = new RestClaimStore("p", "tok", (url, init) => {
      calls.push({ url, body: JSON.parse(init?.body ?? "null") });
      return Promise.resolve({
        status: 200,
        json: () => Promise.resolve(response),
        text: () => Promise.resolve(""),
      });
    });
    return { calls, store };
  };

  it("reads claims via accounts:lookup and returns null for an unknown uid", async () => {
    const a = fake({
      users: [{ customAttributes: '{"plan":"elite","staff":true}' }],
    });
    expect(await a.store.get("u1")).toEqual({ plan: "elite", staff: true });
    expect(a.calls[0]).toEqual({
      url: "https://identitytoolkit.googleapis.com/v1/projects/p/accounts:lookup",
      body: { localId: ["u1"] },
    });
    expect(await fake({}).store.get("nobody")).toBeNull();
  });

  it("writes claims via accounts:update as a JSON string", async () => {
    const a = fake({});
    await a.store.set("u1", { plan: "none", staff: true });
    expect(a.calls[0]).toEqual({
      url: "https://identitytoolkit.googleapis.com/v1/projects/p/accounts:update",
      body: { localId: "u1", customAttributes: '{"plan":"none","staff":true}' },
    });
  });
});

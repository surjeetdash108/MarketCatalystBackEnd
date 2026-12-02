import Stripe from "stripe";
import { configOf, FakeAuth, T0 } from "../../test/support/billing-harness";
import { FakeFirestore } from "../../test/support/fake-firestore";
import { AppClock } from "../common/app-clock";
import type { FirebaseAdminService } from "../common/firebase-admin.provider";
import { PlansService } from "../plans/plans.service";
import { SubscriptionsService } from "../plans/subscriptions.service";
import { BillingEventsService } from "./billing-events.service";
import { ConsoleEmailSender } from "./email/email-sender";
import { EmailService } from "./email/email.service";
import { isTestRecord } from "./livemode";
import { StripeBillingProvider } from "./provider/stripe/stripe-billing.provider";
import { purgeTestModeBilling } from "./test-mode-purge";

/**
 * Restricted keys end to end: a signed Stripe webhook goes through the real
 * StripeBillingProvider (mocked Stripe client — no network, fake key bodies)
 * and the real BillingEventsService into Firestore, then the test-mode purge
 * runs over what was written. The mode comes only from the configured key.
 */
const WHSEC = "whsec_test_secret";
const signer = new Stripe("sk_test_dummy", { apiVersion: "2025-08-27.basil" });
const T = Math.floor(T0 / 1000);

function subscription(livemode: boolean) {
  return {
    id: "sub_rk",
    object: "subscription",
    livemode,
    customer: "cus_rk",
    status: "active",
    created: T,
    start_date: T,
    cancel_at_period_end: false,
    canceled_at: null,
    ended_at: null,
    schedule: null,
    pending_update: null,
    discounts: [],
    metadata: { uid: "u_rk", planId: "pro", interval: "monthly" },
    items: {
      data: [
        {
          id: "si_rk",
          price: {
            id: "price_pro_monthly",
            lookup_key: "pro_monthly",
            unit_amount: 5900,
            currency: "usd",
          },
          current_period_start: T,
          current_period_end: T + 30 * 86400,
        },
      ],
    },
    latest_invoice: null,
  };
}

function setup(key: string) {
  const fs = new FakeFirestore();
  const auth = new FakeAuth();
  auth.add("u_rk", "u_rk@example.com");
  const firebase = { firestore: fs, auth } as unknown as FirebaseAdminService;
  const clock = new AppClock();
  clock.enableControl();
  clock.freeze(T0);
  const live = key.includes("_live_");
  const client = {
    webhooks: signer.webhooks,
    subscriptions: {
      retrieve: jest.fn(() => Promise.resolve(subscription(live))),
    },
    customers: {
      retrieve: jest.fn(() =>
        Promise.resolve({ id: "cus_rk", object: "customer", balance: 0 }),
      ),
    },
    prices: {
      retrieve: jest.fn(() =>
        Promise.resolve({ id: "price_pro_monthly", lookup_key: "pro_monthly" }),
      ),
    },
    invoices: {
      retrieve: jest.fn(() => Promise.reject(new Error("not needed"))),
      createPreview: jest.fn(() => Promise.reject(new Error("not needed"))),
    },
  } as unknown as Stripe;
  const provider = new StripeBillingProvider(
    configOf({ STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: WHSEC }),
    client,
  );
  const plans = new PlansService(firebase);
  const subscriptions = new SubscriptionsService(firebase, plans, clock);
  const emails = new EmailService(new ConsoleEmailSender(), configOf({}));
  const events = new BillingEventsService(
    firebase,
    provider,
    subscriptions,
    emails,
    clock,
  );
  return { fs, provider, events };
}

function webhook(livemode: boolean) {
  const payload = JSON.stringify({
    id: `evt_sub_${livemode ? "live" : "test"}`,
    object: "event",
    type: "customer.subscription.created",
    created: T,
    livemode,
    data: { object: subscription(livemode) },
  });
  const header = signer.webhooks.generateTestHeaderString({
    payload,
    secret: WHSEC,
  });
  return { payload, header };
}

const BILLING = [
  "subscriptions",
  "customers",
  "payments",
  "subscription_events",
  "stripe_events",
];
const written = (fs: FakeFirestore) =>
  BILLING.flatMap((c) => fs.ids(c).map((id) => ({ c, id, d: fs.read(c, id) })));

describe("restricted keys: billing records carry the key's mode", () => {
  it("rk_live_: a live webhook writes livemode:true records, and the test-mode purge deletes none of them", async () => {
    const { fs, provider, events } = setup("rk_live_abc123");
    expect(provider.livemode).toBe(true);
    const { payload, header } = webhook(true);
    expect(await events.receive(payload, header)).toBe("processed");

    const docs = written(fs);
    expect(fs.read("subscriptions", "u_rk")).toMatchObject({
      planId: "pro",
      livemode: true,
    });
    // Every record that carries a mode says live; none is a test record.
    const moded = docs.filter((x) => x.d && "livemode" in x.d);
    expect(moded.length).toBeGreaterThan(0);
    expect(moded.every((x) => x.d.livemode === true)).toBe(true);
    expect(docs.some((x) => isTestRecord(x.d))).toBe(false);

    for (const dryRun of [true, false]) {
      const r = await purgeTestModeBilling(
        fs as unknown as Parameters<typeof purgeTestModeBilling>[0],
        { dryRun },
      );
      expect(Object.values(r.deleted).flat()).toEqual([]);
      expect(r.usersReset).toEqual([]);
    }
    expect(fs.read("subscriptions", "u_rk")).toMatchObject({ livemode: true });
  });

  it("rk_test_: a test webhook writes livemode:false records, which the purge does remove", async () => {
    const { fs, provider, events } = setup("rk_test_abc123");
    expect(provider.livemode).toBe(false);
    const { payload, header } = webhook(false);
    expect(await events.receive(payload, header)).toBe("processed");
    expect(fs.read("subscriptions", "u_rk")).toMatchObject({
      planId: "pro",
      livemode: false,
    });
    const r = await purgeTestModeBilling(
      fs as unknown as Parameters<typeof purgeTestModeBilling>[0],
      { dryRun: false },
    );
    expect(r.deleted.subscriptions).toEqual(["u_rk"]);
    expect(fs.read("subscriptions", "u_rk")).toBeUndefined();
  });

  it("rk_live_ ignores a test-mode webhook and writes nothing", async () => {
    const { fs, events } = setup("rk_live_abc123");
    const { payload, header } = webhook(false);
    expect(await events.receive(payload, header)).toBe("ignored");
    expect(fs.read("subscriptions", "u_rk")).toBeUndefined();
  });

  it("an unrecognised key never writes a record in a guessed mode", async () => {
    const { fs, events } = setup("pk_live_abc123");
    const { payload, header } = webhook(true);
    await expect(events.receive(payload, header)).rejects.toThrow(
      /not a recognised Stripe key/,
    );
    expect(written(fs)).toEqual([]);
  });
});

describe("test-mode purge only deletes records explicitly marked livemode:false", () => {
  it("live, unmarked and malformed livemode values are all kept", async () => {
    const fs = new FakeFirestore();
    const keep = {
      live: { livemode: true },
      unmarked: {},
      str: { livemode: "false" },
      nul: { livemode: null },
      zero: { livemode: 0 },
    };
    for (const [id, d] of Object.entries(keep)) {
      await fs.collection("subscriptions").doc(id).set(d);
      await fs.collection("payments").doc(id).set(d);
    }
    await fs.collection("payments").doc("t").set({ livemode: false });
    const r = await purgeTestModeBilling(
      fs as unknown as Parameters<typeof purgeTestModeBilling>[0],
      { dryRun: false },
    );
    expect(r.deleted.subscriptions).toEqual([]);
    expect(r.deleted.payments).toEqual(["t"]);
    for (const id of Object.keys(keep)) {
      expect(fs.read("subscriptions", id)).toBeDefined();
      expect(fs.read("payments", id)).toBeDefined();
    }
  });
});

import { configOf } from "../../../test/support/billing-harness";
import { ConsoleEmailSender, maskEmail } from "./email-sender";
import { EmailService, longDate, money } from "./email.service";

describe("EmailService", () => {
  const setup = () => {
    const sender = new ConsoleEmailSender();
    return {
      sender,
      emails: new EmailService(
        sender,
        configOf({ APP_URL: "http://app.test" }),
      ),
    };
  };
  const END = "2026-12-10T12:00:00.000Z";

  it("sends every email in the doc's Emails table through the sender", async () => {
    const { sender, emails } = setup();
    const to = "user@example.com";
    await emails.welcome(to, {
      planId: "pro",
      interval: "monthly",
      amount: 5900,
      currency: "USD",
      renewsAt: END,
    });
    await emails.upgrade(to, {
      fromPlanId: "starter",
      planId: "pro",
      interval: "monthly",
      charged: 1000,
      currency: "USD",
      renewsAt: END,
    });
    await emails.downgradeScheduled(to, {
      fromPlanId: "elite",
      planId: "starter",
      interval: "monthly",
      effectiveAt: END,
    });
    await emails.cancellation(to, { planId: "pro", endsAt: END });
    await emails.retentionAccepted(to, {
      planId: "pro",
      description: "50% off your next 2 invoices",
      appliesFrom: END,
    });
    await emails.paymentFailed(to, {
      planId: "pro",
      amount: 5900,
      currency: "USD",
      graceEndsAt: END,
    });
    await emails.renewalReminder(to, {
      planId: "pro",
      interval: "annual",
      amount: 56640,
      currency: "USD",
      renewsAt: END,
    });
    await emails.priceChange(to, {
      planId: "pro",
      interval: "monthly",
      oldAmount: 5900,
      newAmount: 6900,
      currency: "USD",
      effectiveAt: END,
    });
    expect(sender.outbox.map((m) => m.tag)).toEqual([
      "welcome",
      "upgrade",
      "downgrade_scheduled",
      "cancellation",
      "retention_accepted",
      "payment_failed",
      "renewal_reminder",
      "price_change",
    ]);
    expect(sender.outbox[3].text).toContain(
      "You keep full access until 10 December 2026",
    );
    expect(sender.outbox[6].text).toContain("$566.40");
  });

  it("sends from and replies to info@marketcatalyst.ai, with a branded HTML part", async () => {
    const { sender, emails } = setup();
    await emails.planEnded("u@example.com", { planId: "pro" });
    expect(sender.outbox[0].from).toBe("MarketCatalyst <info@marketcatalyst.ai>");
    expect(sender.outbox[0].replyTo).toBe("info@marketcatalyst.ai");
    expect(sender.outbox[0].html).toContain("Your plan has ended");
    expect(sender.outbox[0].html).not.toMatch(/\{\{/);
  });

  it("Pro/Elite confirmations and annual renewal reminders use their designs; monthly reminders are skipped", async () => {
    const { sender, emails } = setup();
    await emails.welcome("u@example.com", { planId: "elite", interval: "annual", amount: 179100, currency: "USD", renewsAt: "2027-11-19T12:00:00Z" });
    expect(sender.outbox[0].html).toContain("$1,791.00 / year");
    expect(sender.outbox[0].html).toContain("19 Nov 2027");
    await emails.renewalReminder("u@example.com", { planId: "pro", interval: "monthly", amount: 5900, currency: "USD", renewsAt: "2026-12-19T12:00:00Z" });
    expect(sender.outbox).toHaveLength(1);
    await emails.renewalReminder("u@example.com", { planId: "pro", interval: "annual", amount: 53100, currency: "USD", renewsAt: "2027-11-19T12:00:00Z" });
    expect(sender.outbox[1].html).toContain("renews automatically on");
    expect(sender.outbox[1].html).not.toContain("Paying monthly?");
  });

  it("skips silently without a recipient and never logs a full address", async () => {
    const { sender, emails } = setup();
    await emails.welcome(null, {
      planId: "pro",
      interval: "monthly",
      amount: 1,
      currency: "USD",
      renewsAt: END,
    });
    expect(sender.outbox).toEqual([]);
    expect(maskEmail("jane.doe@example.com")).toBe("j***@example.com");
  });

  it("formats money and dates", () => {
    expect(money(179100)).toBe("$1,791.00");
    expect(longDate(END)).toBe("10 December 2026");
  });

  it("never mentions 'Free plan' in any sent email text or subject", async () => {
    const { sender, emails } = setup();
    const to = "user@example.com";
    await emails.welcome(to, { planId: "pro", interval: "monthly", amount: 5900, currency: "USD", renewsAt: END });
    await emails.upgrade(to, { fromPlanId: "starter", planId: "pro", interval: "monthly", charged: 1000, currency: "USD", renewsAt: END });
    await emails.downgradeScheduled(to, { fromPlanId: "elite", planId: "starter", interval: "monthly", effectiveAt: END });
    await emails.cancellation(to, { planId: "pro", endsAt: END });
    await emails.retentionAccepted(to, { planId: "pro", description: "50% off", appliesFrom: END });
    await emails.paymentFailed(to, { planId: "pro", amount: 5900, currency: "USD", graceEndsAt: END });
    await emails.renewalReminder(to, { planId: "pro", interval: "annual", amount: 56640, currency: "USD", renewsAt: END });
    await emails.priceChange(to, { planId: "pro", interval: "monthly", oldAmount: 5900, newAmount: 6900, currency: "USD", effectiveAt: END });
    await emails.planEnded(to, { planId: "pro" });
    await emails.receipt(to, { planId: "pro", amount: 5900, currency: "USD", invoiceNumber: "INV-1" });
    for (const msg of sender.outbox) {
      expect(msg.text.toLowerCase()).not.toContain("free plan");
      expect(msg.subject.toLowerCase()).not.toContain("free plan");
    }
  });
  it("Trial started describes the free intro truthfully: no plan, no card, the real end date and days left", async () => {
    const { sender, emails } = setup();
    // A recreated or late-verified account can have fewer than 7 days left.
    await emails.trialStarted("user@example.com", {
      trialEndsAt: "2026-11-25T04:59:59.999Z", // Nov 24, 11:59:59 PM ET
      now: Date.parse("2026-11-21T15:00:00Z"), // Nov 21 ET → 4 calendar days, today included
    });
    const msg = sender.outbox[0];
    expect(msg.subject).toBe("Your free MarketCatalyst access has started");
    // The free week opens every feature group, Alpha Signals and Strategy Lab included.
    expect(msg.text).toContain("Market Catalyst, Stock Intelligence, Money Flow, Alpha Signals and Strategy Lab");
    expect(msg.text).toContain("24 November 2026 (4 days left)");
    expect(msg.text).toContain("No automatic charge.");
    expect(`${msg.text} ${msg.html}`).not.toMatch(/no card/i);
    for (const part of [msg.subject, msg.text, msg.html]) {
      expect(part).not.toMatch(/Starter trial|\$39\/mo|next 7 days/);
    }
    expect(msg.html).toContain("Money Flow: where institutional money is moving");
    expect(msg.html).toContain("Alpha Signals: intraday and swing setups");
    expect(msg.html).toContain("Strategy Lab: backtest any strategy");
    expect(msg.html).toContain("Money Flow, Alpha Signals and Strategy Lab until");
  });

  it("Trial ending names Elite as the plan that keeps Alpha Signals and Strategy Lab", async () => {
    const { sender, emails } = setup();
    await emails.trialEnding("user@example.com", { trialEndsAt: END, unsubscribeUrl: "http://app.test/u" });
    const m = sender.outbox[0];
    expect(m.html).toContain("or Elite to also keep Alpha Signals and Strategy Lab");
    expect(m.text).toContain("or Elite to also keep Alpha Signals and Strategy Lab");
  });

  it("Trial ending / ended no longer call the free intro a Starter trial", async () => {
    const { sender, emails } = setup();
    await emails.trialEnding("user@example.com", { trialEndsAt: END, unsubscribeUrl: "http://app.test/u" });
    await emails.trialEnded("user@example.com", { trialEndsAt: END, unsubscribeUrl: "http://app.test/u" });
    for (const m of sender.outbox) {
      expect(`${m.subject} ${m.text} ${m.html}`).not.toMatch(/Starter trial/);
    }
    expect(sender.outbox[0].text).toContain("nothing will be charged");
  });

  it("plan emails: 'Your free trial has started', no cadence after 'plan', no 'new features' line", async () => {
    const { sender, emails } = setup();
    await emails.welcome("u@example.com", { planId: "pro", interval: "monthly", amount: 0, currency: "USD", renewsAt: END, trialEndsAt: END, renewalAmount: 5900 });
    await emails.welcome("u@example.com", { planId: "pro", interval: "monthly", amount: 5900, currency: "USD", renewsAt: END });
    await emails.welcome("u@example.com", { planId: "starter", interval: "annual", amount: 30000, currency: "USD", renewsAt: END });
    await emails.upgrade("u@example.com", { fromPlanId: "pro", planId: "elite", interval: "monthly", charged: 4000, currency: "USD", renewsAt: END });
    const [trial, pro, starter, upgrade] = sender.outbox;
    expect(trial.subject).toBe("Your free trial has started");
    expect(trial.text).toContain("Your Pro plan is active with a free trial");
    expect(pro.text).toContain("Your Pro plan is active.");
    expect(starter.text).toContain("Your Starter plan is active.");
    for (const m of [trial, pro, starter]) expect(m.text).not.toMatch(/plan \((monthly|annual)\) is active/);
    expect(`${upgrade.text} ${upgrade.html}`).not.toMatch(/new features are available/);
  });
});

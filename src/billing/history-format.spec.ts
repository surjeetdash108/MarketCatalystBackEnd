import { buildTimeline, describeEvent, describePayment } from "./history-format";

const pay = (over: Record<string, unknown>) => ({
  paymentId: "in_1",
  planId: "starter",
  billingCycle: "monthly",
  currency: "USD",
  paymentStatus: "SUCCESS",
  billingReason: "subscription_create",
  paymentDate: "2026-12-03T10:00:00.000Z",
  amount: 3900,
  discountAmount: 0,
  creditApplied: 0,
  creditDiscount: 0,
  amountRefunded: 0,
  ...over,
});

describe("Purchase history: the coupon column", () => {
  it("a paid first payment shows the code used at checkout", () => {
    const [e] = describePayment(pay({ amount: 390, discountAmount: 3510, promoCode: "MC90ERET" }));
    expect(e).toMatchObject({ kind: "payment", amount: 390, coupon: "MC90ERET" });
  });

  it("referral credits: $39 − $25 = $14, shown as credits", () => {
    const [e] = describePayment(pay({ amount: 1400, creditDiscount: 2500, promoCode: null }));
    expect(e).toMatchObject({ amount: 1400, coupon: "Credits $25.00" });
  });

  it("a 100% code: nothing charged, still listed with $0 and the code", () => {
    const [e] = describePayment(pay({ amount: 0, discountAmount: 3900, promoCode: "MC100ABCD" }));
    expect(e).toMatchObject({ kind: "payment", amount: 0, coupon: "MC100ABCD" });
  });

  it("no code, no credits: no coupon; a plain $0 invoice (trial start) is not listed", () => {
    expect(describePayment(pay({}))[0].coupon).toBeNull();
    expect(describePayment(pay({ amount: 0 }))).toEqual([]);
  });

  it("a retention discount names the offer; a code names the code", () => {
    expect(describeEvent({ type: "discount_applied", at: "2026-12-03T10:00:00Z", to: { source: "retention", percentOff: 50 } }).coupon).toBe("Retention offer");
    expect(describeEvent({ type: "discount_applied", at: "2026-12-03T10:00:00Z", to: { code: "MC25WXYZ", percentOff: 25 } }).coupon).toBe("MC25WXYZ");
  });

  it("the code also shows on the 'Started a free trial' line", () => {
    const t = buildTimeline(
      [{ type: "subscribed", at: "2026-12-03T10:00:05.000Z", to: { planId: "pro", interval: "monthly", status: "TRIALING" } }],
      [pay({ planId: "pro", amount: 0, promoCode: "MC90ERET" })],
    );
    expect(t.find((e) => e.type === "subscribed")).toMatchObject({ kind: "trial", coupon: "MC90ERET" });
  });
});

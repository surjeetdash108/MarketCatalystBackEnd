import type {
  BillingDetails,
  BillingRegion,
  CheckoutQuote,
  ProviderChangeKind,
} from "./types";
import type {
  AppliedDiscount,
  ChangePreview,
  ChangeResult,
  CheckoutSession,
  InvoiceDocument,
  PriceRef,
  PromoMirror,
  ProviderEvent,
  ProviderInvoice,
  ProviderName,
  ProviderSubscription,
  RetentionDiscountInput,
} from "./types";

/** DI token for the configured provider (null when none is configured). */
export const BILLING_PROVIDER = Symbol("BILLING_PROVIDER");

/** Thrown by changePlan when the amount differs from the preview the user saw. */
export class PreviewStaleError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`Preview is out of date: expected ${expected}, now ${actual}`);
  }
}

/** Thrown when a card is declined during an on-session payment. */
export class PaymentDeclinedError extends Error {
  constructor(readonly code: string) {
    super(`Payment declined: ${code}`);
  }
}

/** Thrown by parseEvent for an unsigned, tampered or unparseable event. */
export class InvalidEventSignatureError extends Error {}

/**
 * Everything the app needs from a payment provider. The app never talks to a
 * provider SDK directly; swapping fake ↔ Stripe is configuration only
 * (BILLING_PROVIDER=fake|stripe).
 *
 * Provider state changes are reported ONLY through events (parseEvent →
 * BillingEventsService); methods return provider objects for display, never
 * for writing app state.
 */
export interface BillingProvider {
  readonly name: ProviderName;
  /**
   * false for test-mode providers (the fake, Stripe sk_test_/rk_test_ keys). Every
   * billing record written through this provider carries it, so test data is
   * excluded from MRR/revenue/counts and can be purged.
   */
  readonly livemode: boolean;

  // ── customers ──────────────────────────────────────────────────────────
  createCustomer(input: {
    uid: string;
    email: string | null;
    /** Test mode only: put the new customer on its own provider test clock (Stripe test clocks). */
    testClock?: boolean;
  }): Promise<{ customerId: string }>;
  /** Test mode: move the customer's test clock forward to `toMs` (renewals, trial ends, retries run). */
  advanceTestClock?(
    customerId: string,
    toMs: number,
  ): Promise<{ frozenTime: string; status: string }>;
  /** Test mode: the customer's test clock (null when the customer isn't on one). */
  testClockFor?(
    customerId: string,
  ): Promise<{ id: string; frozenTime: string; status: string } | null>;
  setCustomerMetadata(
    customerId: string,
    metadata: Record<string, string>,
  ): Promise<void>;

  // ── checkout ───────────────────────────────────────────────────────────
  /** Price of a new subscription incl. tax for the billing region (Stripe: automatic tax). */
  previewCheckout(input: {
    price: PriceRef;
    discount: AppliedDiscount | null;
    region: BillingRegion | null;
    /** Market Catalyst credits the customer chose to use (one-time discount, minor units). */
    creditAmount?: number;
  }): Promise<CheckoutQuote>;
  createCheckout(input: {
    uid: string;
    customerId: string;
    price: PriceRef;
    discount: AppliedDiscount | null;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey: string;
    /** Free-trial days (0 = none): $0 today, the card is set up, the first charge at the end. */
    trialDays?: number;
    /** Exact trial end (ISO); wins over trialDays when set. */
    trialEndsAt?: string | null;
    /** Name/address for the provider's customer record and tax. */
    billing?: BillingDetails | null;
    /** Market Catalyst credits the customer chose to use on the first payment (one-time discount). */
    creditAmount?: number;
  }): Promise<CheckoutSession>;
  getCheckout(sessionId: string): Promise<CheckoutSession | null>;
  /**
   * Ids of the customer's subscriptions that bill or can bill (active,
   * trialing, past due, unpaid), read from the provider itself — so a second
   * purchase is refused even before the first one's webhook has arrived.
   */
  liveSubscriptionIds?(customerId: string): Promise<string[]>;
  /** Account deletion: end every live subscription now (no proration, no refund). Returns how many. */
  cancelAllNow?(customerId: string): Promise<number>;
  /** Ends one subscription now (full refund or a lost dispute): access stops straight away. */
  cancelNow?(subscriptionId: string): Promise<void>;
  /** Puts Market Catalyst credits on the subscription's next invoice (one-time discount, minor units). */
  applyCreditToNextInvoice?(
    subscriptionId: string,
    amount: number,
    currency: string,
  ): Promise<void>;
  /**
   * Closes the customer's other unfinished checkouts (an unpaid first invoice,
   * a trial card form not yet confirmed) so a second tab can't complete a
   * second subscription. `keep` is the checkout just created.
   */
  closeOtherCheckouts?(customerId: string, keep: string): Promise<void>;

  // ── subscriptions ──────────────────────────────────────────────────────
  getSubscription(subscriptionId: string): Promise<ProviderSubscription | null>;
  /** Every non-ended subscription, for the nightly reconcile. */
  listSubscriptions(): Promise<ProviderSubscription[]>;
  previewChange(input: {
    subscriptionId: string;
    target: PriceRef;
    kind: ProviderChangeKind;
  }): Promise<ChangePreview>;
  /**
   * upgrade ("switch now"): a higher plan (any billing period), or the same plan
   * monthly → annual: immediate, prorated, charged now (must equal
   * expectedAmountDue). Unused value above the new charge is returned as
   * creditToBalance (never left in the provider balance).
   * scheduled ("switch at renewal"): a lower plan (any billing period), or the
   * same plan annual → monthly: the current plan runs to its period end, then
   * the new plan's first charge. Clears a pending cancellation.
   * downgrade: legacy immediate lower plan; not produced by classifyChange.
   */
  changePlan(input: {
    subscriptionId: string;
    target: PriceRef;
    kind: ProviderChangeKind;
    prorationDate: number;
    expectedAmountDue: number | null;
    expectedCredit?: number | null;
    /** The card entered in the payment step for this change (Stripe): it becomes the subscription's card and pays anything due now. */
    paymentMethodId?: string | null;
    /** Name and billing address entered in the payment step. */
    billing?: BillingDetails | null;
    /** Market Catalyst credits the customer chose to use on this switch (one-time discount). */
    creditAmount?: number;
  }): Promise<ChangeResult>;
  /**
   * Finishes a plan change whose payment needed bank confirmation (3-D Secure)
   * once its invoice is paid. Idempotent; returns true when it changed anything.
   */
  completePendingChange?(invoiceId: string): Promise<boolean>;
  /** The customer's account credit (minor units, ≥ 0) used on future invoices. */
  getCreditBalance(customerId: string): Promise<number>;
  /** Adds account credit (used automatically on the next invoices, never paid out). Idempotent by key. */
  addCustomerCredit?(input: {
    customerId: string;
    amount: number;
    currency: string;
    description: string;
    idempotencyKey: string;
  }): Promise<void>;
  cancelScheduledChange(subscriptionId: string): Promise<void>;
  cancelAtPeriodEnd(subscriptionId: string): Promise<void>;
  resume(subscriptionId: string): Promise<void>;
  applyRetentionDiscount(
    input: RetentionDiscountInput,
  ): Promise<{ description: string; appliesTo: string }>;

  // ── invoices ───────────────────────────────────────────────────────────
  getUpcomingInvoice(subscriptionId: string): Promise<ProviderInvoice | null>;
  getInvoice(invoiceId: string): Promise<ProviderInvoice | null>;
  listInvoices(customerId: string): Promise<ProviderInvoice[]>;
  getInvoiceDocument(invoiceId: string): Promise<InvoiceDocument>;

  // ── customer portal (card updates only) ────────────────────────────────
  createPortalSession(input: {
    customerId: string;
    returnUrl: string;
  }): Promise<{ url: string }>;

  // ── promotions (our engine validates; the provider mirrors) ────────────
  syncPromotion(promo: PromoMirror): Promise<Record<string, string>>;
  deactivatePromotion(promo: PromoMirror): Promise<void>;

  // ── events ─────────────────────────────────────────────────────────────
  /** Verifies the signature over the raw body and returns the event (null = not ours, ignore). */
  parseEvent(
    rawBody: Buffer | string,
    signature: string | undefined,
  ): ProviderEvent | null | Promise<ProviderEvent | null>;
}

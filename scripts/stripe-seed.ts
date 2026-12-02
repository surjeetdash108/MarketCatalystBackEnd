/**
 * Creates the Stripe objects the app needs from the catalog (idempotent: run it
 * again any time; nothing is duplicated).
 *
 *   STRIPE_SECRET_KEY=sk_test_... \
 *     npx ts-node --transpile-only scripts/stripe-seed.ts [--dry-run]
 *   Stripe Tax (optional): STRIPE_AUTOMATIC_TAX=true STRIPE_PRODUCT_TAX_CODE=txcd_...
 *   sets the tax code on every product; with STRIPE_AUTOMATIC_TAX off (the
 *   default) no product tax code is added or changed.
 *   (live mode additionally needs --live --confirm-live and an sk_live_ or rk_live_ key;
 *    a restricted key needs Products, Prices, Customer Portal and Payment Method Domains: Write)
 *
 * Creates, matched by metadata / lookup key:
 *   - one Product per paid plan (metadata.planId), with the SaaS tax code only
 *     when STRIPE_AUTOMATIC_TAX=true
 *   - one recurring Price per plan × interval with the catalog lookup key,
 *     tax_behavior "exclusive" (with Stripe Tax on, tax is added on top of the
 *     catalog price; with it off, the price is charged as is)
 *   - a Customer Portal configuration: payment method update + invoice history only
 *   - the app's payment method domain (Apple Pay / Google Pay), from APP_URL
 * The retention and promo coupons are created on demand by the provider.
 * Prints STRIPE_PORTAL_CONFIGURATION and the webhook events to register.
 */
import Stripe from "stripe";
import {
  STRIPE_API_VERSION,
  STRIPE_WEBHOOK_EVENTS,
} from "../src/billing/provider/stripe/stripe-billing.provider";
import { assertSeedKeyConfirmed } from "../src/billing/provider/stripe/stripe-key";
import { seedTaxSettings } from "../src/billing/provider/stripe/stripe-tax";
import { stripeSeedPlan } from "../src/billing/provider/stripe/stripe-seed-plan";

async function main() {
  const plan = stripeSeedPlan();
  const key = process.env.STRIPE_SECRET_KEY ?? "";
  if (
    process.argv.includes("--dry-run") ||
    !key ||
    key.includes("PLACEHOLDER")
  ) {
    console.log(JSON.stringify(plan, null, 2));
    if (!process.argv.includes("--dry-run"))
      console.error(
        "STRIPE_SECRET_KEY is missing or a placeholder: printed the plan only.",
      );
    return;
  }
  // Live keys (sk_live_ or rk_live_) need --live --confirm-live; unrecognised
  // key formats are refused rather than treated as test mode.
  assertSeedKeyConfirmed(key, process.argv);
  // Stripe Tax: with STRIPE_AUTOMATIC_TAX=true, the SaaS product tax code (to
  // confirm with tax counsel) goes on every product; tax registrations (Texas
  // first) are set in the Stripe dashboard. Off: no tax code is set or changed.
  // Checked before any Stripe call, so a bad setting writes nothing.
  const tax = seedTaxSettings(process.env);
  const taxCode = tax.taxCode;
  if (!tax.automaticTax)
    console.log(
      tax.ignoredTaxCode
        ? "STRIPE_AUTOMATIC_TAX is off: STRIPE_PRODUCT_TAX_CODE is ignored; no product tax code is set or changed."
        : "STRIPE_AUTOMATIC_TAX is off: products are created without a tax code (existing ones are left as they are).",
    );
  const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION });
  const out: Record<string, string> = {};
  for (const p of plan.products) {
    const found = await stripe.products.search({
      query: `metadata['planId']:'${p.planId}'`,
    });
    const product = found.data[0]
      ? taxCode
        ? await stripe.products.update(found.data[0].id, { tax_code: taxCode })
        : found.data[0]
      : await stripe.products.create({
          name: p.name,
          description: p.description,
          metadata: p.metadata,
          ...(taxCode ? { tax_code: taxCode } : {}),
        });
    out[`product_${p.planId}`] = product.id;
    for (const pr of plan.prices.filter((x) => x.planId === p.planId)) {
      const existing = await stripe.prices.list({
        lookup_keys: [pr.lookupKey],
        active: true,
      });
      const price =
        existing.data[0] ??
        (await stripe.prices.create({
          product: product.id,
          unit_amount: pr.unitAmount,
          currency: pr.currency,
          recurring: { interval: pr.interval },
          lookup_key: pr.lookupKey,
          transfer_lookup_key: true,
          tax_behavior: "exclusive",
        }));
      if (price.unit_amount !== pr.unitAmount)
        throw new Error(
          `${pr.lookupKey} exists at ${price.unit_amount}, catalog says ${pr.unitAmount}: archive it first`,
        );
      out[pr.lookupKey] = price.id;
    }
  }
  const existingPortal = (
    await stripe.billingPortal.configurations.list({ active: true, limit: 100 })
  ).data.find((c) => c.metadata?.mc === "card-and-invoices");
  const portal =
    existingPortal ??
    (await stripe.billingPortal.configurations.create({
      business_profile: { headline: "Manage your MarketCatalyst billing" },
      features: {
        payment_method_update: { enabled: true },
        invoice_history: { enabled: true },
        subscription_cancel: { enabled: false },
        subscription_update: { enabled: false },
        customer_update: { enabled: false },
      },
      metadata: { mc: "card-and-invoices" },
    }));
  out.STRIPE_PORTAL_CONFIGURATION = portal.id;
  // Apple Pay / Google Pay in the Payment Element need the app's domain registered.
  const domain = new URL(process.env.APP_URL ?? "https://app.marketcatalyst.ai")
    .hostname;
  const domains = await stripe.paymentMethodDomains.list({
    domain_name: domain,
    limit: 1,
  });
  const pmd =
    domains.data[0] ??
    (await stripe.paymentMethodDomains.create({
      domain_name: domain,
      enabled: true,
    }));
  out.payment_method_domain = `${pmd.domain_name} (apple_pay: ${pmd.apple_pay?.status ?? "?"}, google_pay: ${pmd.google_pay?.status ?? "?"})`;
  console.log(
    "Register the webhook endpoint https://app.marketcatalyst.ai/api/billing/webhook with these events:",
  );
  console.log("  " + STRIPE_WEBHOOK_EVENTS.join("\n  "));
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});

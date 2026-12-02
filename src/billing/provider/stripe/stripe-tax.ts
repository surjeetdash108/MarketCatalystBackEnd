/**
 * Stripe Tax switch — STRIPE_AUTOMATIC_TAX. On only when the value is exactly
 * "true" (surrounding spaces and case ignored); unset or anything else is off.
 * Read the same way by the provider (checkouts, trials, schedule phases), the
 * seed script (product tax codes) and the go-live check (tax registration).
 */
export function automaticTaxEnabled(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "true";
}

export interface SeedTaxSettings {
  automaticTax: boolean;
  /** Set on every product; null = products are created/left without one. */
  taxCode: string | null;
  /** A code was given but ignored because automatic tax is off. */
  ignoredTaxCode: boolean;
}

/**
 * What the seed does about product tax codes. With automatic tax on, a real
 * STRIPE_PRODUCT_TAX_CODE is required and set on every product. With it off,
 * no tax code is added or changed (a given code is ignored, and reported).
 * A placeholder value is refused either way. Throws with the reason.
 */
export function seedTaxSettings(env: {
  STRIPE_AUTOMATIC_TAX?: string;
  STRIPE_PRODUCT_TAX_CODE?: string;
}): SeedTaxSettings {
  const automaticTax = automaticTaxEnabled(env.STRIPE_AUTOMATIC_TAX);
  const code = (env.STRIPE_PRODUCT_TAX_CODE ?? "").trim();
  if (code.includes("PLACEHOLDER"))
    throw new Error(
      "STRIPE_PRODUCT_TAX_CODE is a placeholder: set the confirmed SaaS tax code, or unset it while STRIPE_AUTOMATIC_TAX is off.",
    );
  if (!automaticTax)
    return { automaticTax, taxCode: null, ignoredTaxCode: code !== "" };
  if (!code)
    throw new Error(
      "STRIPE_AUTOMATIC_TAX=true needs STRIPE_PRODUCT_TAX_CODE (the SaaS tax code your accountant confirms).",
    );
  return { automaticTax, taxCode: code, ignoredTaxCode: false };
}

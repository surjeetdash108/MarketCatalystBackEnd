/**
 * Stripe API key mode — the one place the app decides whether a key is test or
 * live. Four formats are recognised:
 *
 *   sk_test_…  secret key,     test mode
 *   rk_test_…  restricted key, test mode
 *   sk_live_…  secret key,     live mode
 *   rk_live_…  restricted key, live mode
 *
 * Anything else — a publishable pk_ key, a whsec_ webhook secret, a typo, a
 * key with stray whitespace or a trailing newline — is unrecognised and must
 * be refused by the caller, never guessed as test or live. Which mode a key is
 * decides whether real payments run, whether live webhooks are accepted, and
 * which billing records the test-mode purge may delete.
 */
export type StripeKeyMode = "test" | "live";
export type StripeKeyKind = "secret" | "restricted";
export interface StripeKeyInfo {
  kind: StripeKeyKind;
  mode: StripeKeyMode;
}

const PREFIX = /^(sk|rk)_(test|live)_/;
/** Stripe key bodies are base62; anything else is not a key we recognise. */
const FULL = /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/;

function infoOf(m: RegExpExecArray | null): StripeKeyInfo | null {
  if (!m) return null;
  return {
    kind: m[1] === "rk" ? "restricted" : "secret",
    mode: m[2] === "live" ? "live" : "test",
  };
}

/** A whole key's kind and mode; null when it isn't one of the four formats. */
export function stripeKeyInfo(key: unknown): StripeKeyInfo | null {
  return typeof key === "string" ? infoOf(FULL.exec(key)) : null;
}

/**
 * Kind and mode from just the start of a key (e.g. the first 8 characters an
 * operator script keeps so the key itself is never held or printed).
 */
export function stripeKeyPrefixInfo(prefix: unknown): StripeKeyInfo | null {
  return typeof prefix === "string" ? infoOf(PREFIX.exec(prefix)) : null;
}

/** "test" | "live" for a recognised key; null otherwise. */
export function stripeKeyMode(key: unknown): StripeKeyMode | null {
  return stripeKeyInfo(key)?.mode ?? null;
}

/** A recognised key that is not a setup placeholder; null otherwise. */
export function usableStripeKey(key: unknown): StripeKeyInfo | null {
  if (typeof key !== "string" || key.includes("PLACEHOLDER")) return null;
  return stripeKeyInfo(key);
}

/**
 * Whether a seed run may proceed with this key. Live keys (secret or
 * restricted) need both --live and --confirm-live; --live with a test key is a
 * mistake (the operator thinks they are seeding live) and is refused too.
 * Throws with the reason; returns the key's info when the run may go ahead.
 */
export function assertSeedKeyConfirmed(
  key: string,
  argv: readonly string[],
): StripeKeyInfo {
  const info = stripeKeyInfo(key);
  if (!info)
    throw new Error(
      "STRIPE_SECRET_KEY is not a recognised Stripe key (sk_test_, rk_test_, sk_live_ or rk_live_): refusing to seed.",
    );
  const confirmed = argv.includes("--live") && argv.includes("--confirm-live");
  if (info.mode === "live" && !confirmed)
    throw new Error(
      "Live key detected: pass --live --confirm-live to seed live mode.",
    );
  if (info.mode === "test" && argv.includes("--live"))
    throw new Error(
      "--live was passed but STRIPE_SECRET_KEY is a test-mode key: refusing to seed.",
    );
  return info;
}

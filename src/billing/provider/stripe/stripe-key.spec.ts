import {
  assertSeedKeyConfirmed,
  stripeKeyInfo,
  stripeKeyMode,
  stripeKeyPrefixInfo,
  usableStripeKey,
} from "./stripe-key";

/** Fake key bodies only — never a real key. */
describe("Stripe key mode", () => {
  it.each([
    ["sk_test_abc123", "secret", "test"],
    ["rk_test_abc123", "restricted", "test"],
    ["sk_live_abc123", "secret", "live"],
    ["rk_live_abc123", "restricted", "live"],
  ])("%s → %s key, %s mode", (key, kind, mode) => {
    expect(stripeKeyInfo(key)).toEqual({ kind, mode });
    expect(stripeKeyMode(key)).toBe(mode);
    expect(usableStripeKey(key)).toEqual({ kind, mode });
  });

  it.each([
    ["empty", ""],
    ["publishable test key", "pk_test_abc123"],
    ["publishable live key", "pk_live_abc123"],
    ["webhook secret", "whsec_abc123"],
    ["no body", "sk_live_"],
    ["upper-case prefix", "SK_LIVE_abc123"],
    ["unknown mode", "sk_prod_abc123"],
    ["unknown kind", "xk_live_abc123"],
    ["missing underscore", "sklive_abc123"],
    ["leading space", " sk_live_abc123"],
    ["trailing newline", "sk_live_abc123\n"],
    ["inner whitespace", "rk_live_abc 123"],
    ["non-base62 body", "rk_live_abc-123"],
    ["mixed marker", "sk_test_live_abc"],
  ])(
    "refuses an unrecognised key (%s) instead of guessing a mode",
    (_n, key) => {
      expect(stripeKeyInfo(key)).toBeNull();
      expect(stripeKeyMode(key)).toBeNull();
      expect(usableStripeKey(key)).toBeNull();
    },
  );

  it("non-string input is never a key", () => {
    for (const v of [undefined, null, 42, {}, ["sk_live_x"]]) {
      expect(stripeKeyInfo(v)).toBeNull();
      expect(stripeKeyPrefixInfo(v)).toBeNull();
    }
  });

  it("placeholders are recognised in format but not usable", () => {
    expect(usableStripeKey("sk_test_PLACEHOLDER")).toBeNull();
    expect(usableStripeKey("rk_live_PLACEHOLDER")).toBeNull();
  });

  it("reads the mode from a key's first 8 characters (what go-live-check keeps)", () => {
    expect(stripeKeyPrefixInfo("sk_test_")).toEqual({
      kind: "secret",
      mode: "test",
    });
    expect(stripeKeyPrefixInfo("rk_test_")).toEqual({
      kind: "restricted",
      mode: "test",
    });
    expect(stripeKeyPrefixInfo("sk_live_")).toEqual({
      kind: "secret",
      mode: "live",
    });
    expect(stripeKeyPrefixInfo("rk_live_")).toEqual({
      kind: "restricted",
      mode: "live",
    });
    for (const p of ["pk_live_", "whsec_ab", "sk_live", "", "rk_prod_"])
      expect(stripeKeyPrefixInfo(p)).toBeNull();
  });
});

describe("seed live confirmation", () => {
  const BOTH = ["node", "seed", "--live", "--confirm-live"];

  it.each(["sk_live_abc123", "rk_live_abc123"])(
    "%s needs both --live and --confirm-live",
    (key) => {
      expect(() => assertSeedKeyConfirmed(key, ["node", "seed"])).toThrow(
        /pass --live --confirm-live/,
      );
      expect(() =>
        assertSeedKeyConfirmed(key, ["node", "seed", "--live"]),
      ).toThrow(/pass --live --confirm-live/);
      expect(() =>
        assertSeedKeyConfirmed(key, ["node", "seed", "--confirm-live"]),
      ).toThrow(/pass --live --confirm-live/);
      expect(assertSeedKeyConfirmed(key, BOTH).mode).toBe("live");
    },
  );

  it.each(["sk_test_abc123", "rk_test_abc123"])(
    "%s seeds without flags, and refuses --live (the operator thinks it's live)",
    (key) => {
      expect(assertSeedKeyConfirmed(key, ["node", "seed"]).mode).toBe("test");
      expect(() => assertSeedKeyConfirmed(key, BOTH)).toThrow(/test-mode key/);
    },
  );

  it.each([
    "pk_live_abc123",
    "whsec_abc123",
    "sk_live_abc123\n",
    "xk_live_abc",
  ])("refuses an unrecognised key (%j) even with confirmation flags", (key) => {
    expect(() => assertSeedKeyConfirmed(key, BOTH)).toThrow(
      /not a recognised Stripe key/,
    );
  });
});

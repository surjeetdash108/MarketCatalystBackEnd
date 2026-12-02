import { automaticTaxEnabled, seedTaxSettings } from "./stripe-tax";

describe("STRIPE_AUTOMATIC_TAX", () => {
  it.each([
    ["true", true],
    ["TRUE", true],
    [" true ", true],
    [undefined, false],
    [null, false],
    ["", false],
    ["false", false],
    ["1", false],
    ["yes", false],
    ["on", false],
  ])("%j → %s (only exactly 'true' turns it on)", (v, on) => {
    expect(automaticTaxEnabled(v)).toBe(on);
  });
});

describe("seed product tax code", () => {
  it("automatic tax off (unset): no tax code needed, none set", () => {
    expect(seedTaxSettings({})).toEqual({
      automaticTax: false,
      taxCode: null,
      ignoredTaxCode: false,
    });
    expect(
      seedTaxSettings({ STRIPE_AUTOMATIC_TAX: "false" }).taxCode,
    ).toBeNull();
  });

  it("automatic tax off: a given tax code is ignored (never added or updated) and reported", () => {
    expect(
      seedTaxSettings({ STRIPE_PRODUCT_TAX_CODE: "txcd_10103001" }),
    ).toEqual({
      automaticTax: false,
      taxCode: null,
      ignoredTaxCode: true,
    });
  });

  it("automatic tax on: the tax code is required and set", () => {
    expect(() => seedTaxSettings({ STRIPE_AUTOMATIC_TAX: "true" })).toThrow(
      /needs STRIPE_PRODUCT_TAX_CODE/,
    );
    expect(() =>
      seedTaxSettings({
        STRIPE_AUTOMATIC_TAX: "true",
        STRIPE_PRODUCT_TAX_CODE: "  ",
      }),
    ).toThrow(/needs STRIPE_PRODUCT_TAX_CODE/);
    expect(
      seedTaxSettings({
        STRIPE_AUTOMATIC_TAX: "true",
        STRIPE_PRODUCT_TAX_CODE: "txcd_10103001",
      }),
    ).toEqual({
      automaticTax: true,
      taxCode: "txcd_10103001",
      ignoredTaxCode: false,
    });
  });

  it.each([{}, { STRIPE_AUTOMATIC_TAX: "true" }])(
    "a placeholder tax code is refused either way (%j)",
    (env) => {
      expect(() =>
        seedTaxSettings({ ...env, STRIPE_PRODUCT_TAX_CODE: "__PLACEHOLDER__" }),
      ).toThrow(/placeholder/);
    },
  );
});

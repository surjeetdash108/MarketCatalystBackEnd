import { reconcileMarketCap } from "./validate.util";

describe("reconcileMarketCap", () => {
  it("uses current price × shares, not a stored value computed at an older price (BGS)", () => {
    expect(reconcileMarketCap(165e6, 2.1, 81_275_671)).toBeCloseTo(170.68e6, -4);
  });
  it("keeps the vendor cap when price × shares is wildly larger (BRK.A with a Class B-sized share count)", () => {
    expect(reconcileMarketCap(1.2158e12, 865_755, 2.15e9)).toBe(1.2158e12);
  });
  it("still takes price × shares when it is only moderately above the vendor cap", () => {
    expect(reconcileMarketCap(100e6, 2, 100e6)).toBe(200e6);
  });
  it("falls back to the stored value, then null", () => {
    expect(reconcileMarketCap(165e6, null, 81_275_671)).toBe(165e6);
    expect(reconcileMarketCap(null, null, null)).toBeNull();
  });
});

import { hasBigJump, hasSplitBreak } from "./split-seam";

const series = (closes: number[]) => closes.map((c) => ({ c }));
const SNDK_SPLIT = [{ executionDate: "2026-11-20", splitFrom: 1, splitTo: 8 }];

describe("split seam in stored bars", () => {
  it("SNDK: 835.06 on 6 Nov then 110.81 on 9 Nov is a basis break for the 1-for-8", () => {
    const bars = series([820, 828, 835.06, 110.81, 112, 101, 99.66, 94.4, 79.24]);
    expect(hasBigJump(bars)).toBe(true);
    expect(hasSplitBreak(bars, SNDK_SPLIT)).toBe(true);
  });

  it("a series fully on one basis is clean (the fixed SNDK after the re-fetch)", () => {
    const bars = series([103, 103.5, 104.4, 110.81, 112, 101, 99.66, 94.4, 79.24]);
    expect(hasBigJump(bars)).toBe(false);
    expect(hasSplitBreak(bars, SNDK_SPLIT)).toBe(false);
  });

  it("a real 60% one-day crash is a big jump but not a split break", () => {
    const bars = series([100, 101, 40, 41, 42]);
    expect(hasBigJump(bars)).toBe(true);
    expect(hasSplitBreak(bars, SNDK_SPLIT)).toBe(false);
  });

  it("matches a different ratio: 10-for-1 (NVDA) with a normal move on top", () => {
    const bars = series([1200, 1210, 121 * 0.93, 125]);
    expect(hasSplitBreak(bars, [{ splitFrom: 1, splitTo: 10 }])).toBe(true);
  });

  it("matches a reverse split (1-for-10 shows closes going UP by about 10x)", () => {
    const bars = series([2, 2.1, 20.5, 21]);
    expect(hasSplitBreak(bars, [{ splitFrom: 10, splitTo: 1 }])).toBe(true);
  });

  it("no known splits, or a 1:1 record, never flags", () => {
    const bars = series([835, 110]);
    expect(hasSplitBreak(bars, [])).toBe(false);
    expect(hasSplitBreak(bars, [{ splitFrom: 1, splitTo: 1 }])).toBe(false);
  });

  it("skips zero, NaN and missing closes", () => {
    const bars = series([100, 0, NaN, 101]);
    expect(hasBigJump(bars)).toBe(false);
    expect(hasSplitBreak(bars, SNDK_SPLIT)).toBe(false);
  });
});

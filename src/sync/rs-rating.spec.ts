import * as fs from "fs";
import * as path from "path";
import {
  RS_SESSIONS,
  rsAnchorSessions,
  rsEligibleType,
  rsHistoryConsistent,
  rsRatings,
  rsReturns,
  rsScore,
  validateSnapshotOnly,
  validateTrackedHistory,
} from "./rs-calc";
import { rankRsMarket, type CloseSnapshot } from "./rs-rating.job";
import {
  parseRsMarketSnapshot,
  serializeRsMarketSnapshot,
} from "./rs-market-snapshot";

/**
 * Real Polygon data (adjusted=true) for the 2026-11-27 session: daily bars for
 * SPY (the session calendar) and five stocks, plus the grouped-daily close of
 * each on the five anchor sessions. The daily bars and the grouped closes agree
 * to the cent on every anchor.
 */
const fx = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "fixtures/rs-real-2026-11-27.json"),
    "utf-8",
  ),
) as {
  anchors: string[];
  snapshot: Record<string, number[]>;
  bars: Record<string, Array<[string, number]>>;
};
const barsOf = (t: string) =>
  fx.bars[t].map(([date, close]) => ({ date, close }));
const calendar = fx.bars.SPY.map(([d]) => d);
const anchors = rsAnchorSessions(calendar);

/** A synthetic weekday calendar of `n` sessions ending 2026-11-27. */
function sessions(n: number): string[] {
  const out: string[] = [];
  let t = Date.parse("2026-11-27T00:00:00Z");
  while (out.length < n) {
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6)
      out.unshift(new Date(t).toISOString().slice(0, 10));
    t -= 86_400_000;
  }
  return out;
}

describe("RS anchors", () => {
  it("prices every stock on the latest completed session and 63/126/189/252 sessions before it", () => {
    expect(anchors.asOf).toBe("2026-11-27");
    expect(anchors.dates).toEqual([
      "2026-11-27",
      "2026-08-28",
      "2026-05-29",
      "2026-02-27",
      "2025-11-25",
    ]);
    expect(anchors.dates).toEqual(fx.anchors);
    expect(anchors.sessions).toHaveLength(RS_SESSIONS);
    expect(anchors.sessions[0]).toBe("2025-11-25");
    expect(anchors.sessions[RS_SESSIONS - 1]).toBe("2026-11-27");
  });
  it("needs a year of sessions in the calendar", () => {
    expect(rsAnchorSessions(sessions(252))).toBeNull();
    expect(rsAnchorSessions(sessions(253))).not.toBeNull();
  });
});

describe("RS score: log returns from the latest close, 50/20/10/20", () => {
  // Expected values computed independently (Python, math.log) from the fixture closes.
  const expected: Record<string, { r: number[]; score: number }> = {
    ALMS: { r: [-0.798034, -0.790741, -0.84776, -0.383356], score: -1.397587 },
    INTC: { r: [-0.358444, -0.499477, 0.258496, 0.602009], score: -0.243106 },
    MU: { r: [-0.306488, -0.333728, 0.568858, 1.881352], score: -0.007518 },
    NKE: { r: [-0.057576, -0.192732, -0.399807, -0.413945], score: -0.230388 },
    HOOD: { r: [-0.348552, -0.279745, -0.104548, -0.412304], score: -0.397261 },
  };
  for (const [t, e] of Object.entries(expected)) {
    it(`${t}: R3M/R6M/R9M/R12M and the weighted score from real closes`, () => {
      const r = rsReturns(fx.snapshot[t]);
      r.forEach((x, i) => expect(x).toBeCloseTo(e.r[i], 5));
      expect(rsScore(fx.snapshot[t])).toBeCloseTo(e.score, 5);
    });
  }
  it("ALMS: an 80% collapse this quarter scores near the bottom however strong it was a year ago", () => {
    // The old back-to-back-quarter formula scored ALMS +0.208 (rated 95) off its +287% quarter a year ago.
    expect(rsScore(fx.snapshot.ALMS)).toBeLessThan(-1);
  });
  it("weights: 0.5·ln(P0/P63) + 0.2·ln(P0/P126) + 0.1·ln(P0/P189) + 0.2·ln(P0/P252)", () => {
    // p0 = 120 against 100 / 80 / 150 / 60: +20%, +50%, −20%, +100%.
    const r = rsReturns([120, 100, 80, 150, 60]);
    [0.2, 0.5, -0.2, 1].forEach((x, i) => expect(r[i]).toBeCloseTo(x, 10));
    expect(rsScore([120, 100, 80, 150, 60])).toBeCloseTo(
      0.5 * Math.log(1.2) + 0.2 * Math.log(1.5) + 0.1 * Math.log(0.8) + 0.2 * Math.log(2),
      10,
    );
    expect(rsScore([120, 100, 80, 150, 60])).toBeCloseTo(0.288569, 5);
  });
  it("log returns: a big old rally no longer outweighs a recent collapse (MU, 27 Nov 2026)", () => {
    // Plain returns: 0.4(−30.6%) + 0.2(−33.4% + 56.9% + 188.1%) = +0.30, near the top of the market.
    // Log returns shrink the +188% year to +1.06, so the score is about flat: IBD rated MU 55.
    expect(rsScore(fx.snapshot.MU)).toBeCloseTo(-0.0075, 4);
  });
  it("positive and negative: a steady riser scores above zero, a steady faller below", () => {
    expect(rsScore([200, 180, 160, 140, 120])).toBeGreaterThan(0);
    expect(rsScore([50, 60, 70, 80, 90])).toBeLessThan(0);
    expect(rsScore([10, 10, 10, 10, 10])).toBe(0);
  });
  it("no renormalising: any missing or invalid close means no score", () => {
    expect(rsScore([10, 10, 10, 10])).toBeNull();
    expect(rsScore([10, 10, 10, 10, null])).toBeNull();
    expect(rsScore([10, 10, 0, 10, 10])).toBeNull();
    expect(rsScore([10, NaN, 10, 10, 10])).toBeNull();
    expect(rsScore([10, 10, 10, -1, 10])).toBeNull();
  });
});

describe("RS history checks", () => {
  it("a reverse split or a reused symbol (one-day jump over 4x) is inconsistent", () => {
    expect(rsHistoryConsistent([10, 10.1, 10.2, 138.98, 139])).toBe(false);
    expect(rsHistoryConsistent([0.38, 0.35, 3.51, 3.15])).toBe(false);
  });
  it("a bad-data dip that snaps back within days is inconsistent (TJGC 6.57 → 2.19 → 6.11)", () => {
    expect(rsHistoryConsistent([6.5, 6.57, 2.19, 2.2, 6.11, 6.2])).toBe(false);
    expect(
      rsHistoryConsistent([
        6.45, 6.57, 6.57, 6.57, 6.57, 6.57, 2.19, 2.19, 2.19, 2.19, 2.19, 2.19,
        6.11, 6.68,
      ]),
    ).toBe(false);
  });
  it("a big real move that sticks is kept (MRNA-style +177% day)", () => {
    expect(
      rsHistoryConsistent([62, 62.96, 174.38, 170, 172, 168, 171, 169]),
    ).toBe(true);
  });

  for (const t of ["ALMS", "INTC", "MU", "NKE", "HOOD"]) {
    it(`${t}: real stored-style bars pass the full tracked check`, () => {
      expect(
        validateTrackedHistory(barsOf(t), anchors, fx.snapshot[t]),
      ).toBeNull();
    });
  }

  it("252+ valid sessions: one missing session is tolerated, two are not", () => {
    const bars = barsOf("MU");
    const drop = (dates: string[]) =>
      bars.filter((b) => !dates.includes(b.date));
    expect(
      validateTrackedHistory(drop(["2026-07-15"]), anchors, fx.snapshot.MU),
    ).toBeNull();
    expect(
      validateTrackedHistory(
        drop(["2026-07-15", "2026-07-16"]),
        anchors,
        fx.snapshot.MU,
      ),
    ).toBe("short-history");
  });
  it("newly listed: under a year of bars gets no rating", () => {
    const recent = barsOf("MU").slice(-200);
    expect(validateTrackedHistory(recent, anchors, fx.snapshot.MU)).toBe(
      "short-history",
    );
    // …and its snapshot has no close 252 sessions back.
    expect(
      validateSnapshotOnly([...fx.snapshot.MU.slice(0, 4), undefined]),
    ).toBe("missing-price");
  });
  it("missing anchor price: no rating even with full bars", () => {
    const closes = [...fx.snapshot.NKE];
    closes[2] = undefined;
    expect(validateTrackedHistory(barsOf("NKE"), anchors, closes)).toBe(
      "missing-price",
    );
  });
  it("split: adjusted history passes; stored bars left unadjusted disagree with the adjusted snapshot", () => {
    // A 2-for-1 split on 2026-06-01: the adjusted series is smooth (the real MU closes).
    const bars = barsOf("MU");
    expect(validateTrackedHistory(bars, anchors, fx.snapshot.MU)).toBeNull();
    // Stored pre-split closes not re-adjusted: double before the split date.
    const unadjusted = bars.map((b) =>
      b.date < "2026-06-01" ? { ...b, close: b.close * 2 } : b,
    );
    expect(validateTrackedHistory(unadjusted, anchors, fx.snapshot.MU)).toBe(
      "anchor-mismatch",
    );
  });
  it("reverse split left unadjusted: the stored series is inconsistent", () => {
    const bars = barsOf("NKE").map((b) =>
      b.date < "2026-06-01" ? { ...b, close: b.close / 10 } : b,
    );
    expect(validateTrackedHistory(bars, anchors, fx.snapshot.NKE)).toBe(
      "inconsistent-history",
    );
  });
  it("tracked: a real 10x+ collapse with consistent, matching daily bars is rated, not dropped", () => {
    // NKE's real bars with a 12x fall ramped smoothly through the oldest quarter
    // (anchor −252 → −189): no daily move near 4x, but a 12x anchor-to-anchor move.
    const bars = barsOf("NKE");
    const pos = new Map(anchors.sessions.map((d, k) => [d, k]));
    const scaled = bars.map((b) => {
      const k = pos.get(b.date) ?? -1;
      const f = k < 0 ? 12 : k >= 63 ? 1 : Math.pow(12, (63 - k) / 63);
      return { ...b, close: b.close * f };
    });
    const byDate = new Map(scaled.map((b) => [b.date, b.close]));
    const closes = anchors.dates.map((d) => byDate.get(d));
    expect(validateSnapshotOnly(closes)).toBe("implausible-move");
    expect(validateTrackedHistory(scaled, anchors, closes)).toBeNull();
  });
  it("snapshot-only: a 10x+ quarter-to-quarter move is treated as bad data", () => {
    expect(validateSnapshotOnly([1.2, 1, 1, 1, 1])).toBeNull();
    expect(validateSnapshotOnly([12, 1, 1, 1, 1])).toBe("implausible-move");
    expect(validateSnapshotOnly([1, 1, 0.05, 1, 1])).toBe("implausible-move");
  });
  it("common stock and ADRs only; unknown type passes", () => {
    expect(rsEligibleType("CS")).toBe(true);
    expect(rsEligibleType("ADRC")).toBe(true);
    expect(rsEligibleType(undefined)).toBe(true);
    for (const t of [
      "ETF",
      "ETV",
      "ETS",
      "ETN",
      "PFD",
      "FUND",
      "UNIT",
      "WARRANT",
      "RIGHT",
    ])
      expect(rsEligibleType(t)).toBe(false);
  });
});

describe("RS percentile", () => {
  it("highest score is 99, lowest 1, evenly spaced between", () => {
    const r = rsRatings(
      new Map([
        ["A", -1],
        ["B", 0],
        ["C", 1],
      ]),
    );
    expect([r.get("A"), r.get("B"), r.get("C")]).toEqual([1, 50, 99]);
  });
  it("ties share a rating whatever order they arrive in", () => {
    const a = rsRatings(
      new Map([
        ["X", 0.1],
        ["Y", 0.1],
        ["Z", 0.3],
        ["W", -0.2],
      ]),
    );
    const b = rsRatings(
      new Map([
        ["Z", 0.3],
        ["W", -0.2],
        ["Y", 0.1],
        ["X", 0.1],
      ]),
    );
    expect(a.get("X")).toBe(a.get("Y"));
    for (const t of ["X", "Y", "Z", "W"]) expect(a.get(t)).toBe(b.get(t));
  });
  it("a single stock rates 99; an empty set rates nothing", () => {
    expect(rsRatings(new Map([["A", 0]])).get("A")).toBe(99);
    expect(rsRatings(new Map()).size).toBe(0);
  });
});

describe("full-market ranking (rankRsMarket)", () => {
  // The five real stocks, tracked (bars stored), inside a synthetic market of 95
  // untracked stocks priced only by the snapshot.
  function market() {
    const snapshots: CloseSnapshot[] = fx.anchors.map(
      () => new Map<string, number>(),
    );
    const eligible = new Set<string>();
    const tracked = ["ALMS", "INTC", "MU", "NKE", "HOOD"];
    for (const t of tracked) {
      eligible.add(t);
      fx.snapshot[t].forEach((c, i) => snapshots[i].set(t, c));
    }
    for (let k = 0; k < 95; k++) {
      const t = `M${k}`;
      eligible.add(t);
      // Flat for a year, then today at 50..144: scores from −0.50 to +0.44.
      const p0 = 50 + k;
      [p0, 100, 100, 100, 100].forEach((c, i) => snapshots[i].set(t, c));
    }
    const trackedBars = new Map(tracked.map((t) => [t, barsOf(t)]));
    return { snapshots, eligible, trackedBars, anchors };
  }

  it("ranks tracked and untracked stocks in one distribution", () => {
    const { scores, ratings } = rankRsMarket(market());
    expect(scores.size).toBe(100);
    expect(ratings.get("ALMS")).toBe(1);
    // MU (+0.30) beats every synthetic stock up to p0 = 107; INTC (−0.07) sits mid-pack.
    expect(ratings.get("MU")).toBeGreaterThan(ratings.get("NKE"));
    expect(ratings.get("NKE")).toBeGreaterThan(ratings.get("INTC"));
    expect(ratings.get("INTC")).toBeGreaterThan(ratings.get("HOOD"));
    expect(Math.max(...ratings.values())).toBe(99);
  });
  it("a tracked stock failing the full check is left out of the distribution, not rated from the snapshot", () => {
    const m = market();
    m.trackedBars.set("NKE", barsOf("NKE").slice(-100));
    const { scores, ratings, rejected } = rankRsMarket(m);
    expect(ratings.has("NKE")).toBe(false);
    expect(scores.has("NKE")).toBe(false);
    expect(rejected.get("NKE")).toBe("short-history");
    expect(scores.size).toBe(99);
  });
  it("an untracked stock with a missing anchor or a bad print gets nothing", () => {
    const m = market();
    m.snapshots[4].delete("M3");
    m.snapshots[0].set("M4", 5000);
    const { ratings, rejected } = rankRsMarket(m);
    expect(ratings.has("M3")).toBe(false);
    expect(rejected.get("M3")).toBe("missing-price");
    expect(rejected.get("M4")).toBe("implausible-move");
  });
  it("only eligible tickers are ranked (an ETF in the snapshot but not eligible is ignored)", () => {
    const m = market();
    [400, 100, 100, 100, 100].forEach((c, i) => m.snapshots[i].set("SOXL", c));
    const { ratings } = rankRsMarket(m);
    expect(ratings.has("SOXL")).toBe(false);
  });
});

describe("nightly ↔ on-demand consistency", () => {
  it("the stored snapshot round-trips the exact score, rating and anchor closes", () => {
    const { scores, ratings } = rankRsMarket({
      snapshots: fx.anchors.map(
        (_, i) =>
          new Map(
            ["ALMS", "INTC", "MU", "NKE", "HOOD"].map((t) => [
              t,
              fx.snapshot[t][i],
            ]),
          ),
      ),
      eligible: new Set(["ALMS", "INTC", "MU", "NKE", "HOOD"]),
      trackedBars: new Map(
        ["ALMS", "INTC", "MU", "NKE", "HOOD"].map((t) => [t, barsOf(t)]),
      ),
      anchors,
    });
    const entries: Record<string, [number, number, ...number[]]> = {};
    for (const [t, s] of scores)
      entries[t] = [s, ratings.get(t), ...fx.snapshot[t]];
    const doc = serializeRsMarketSnapshot({
      asOf: anchors.asOf,
      anchors: anchors.dates,
      sessions: anchors.sessions,
      computedAt: "2026-11-30T12:00:00.000Z",
      entries,
    });
    const back = parseRsMarketSnapshot(doc);
    expect(back).not.toBeNull();
    for (const t of Object.keys(entries)) {
      const e = back.entries[t];
      expect(e[0]).toBe(scores.get(t));
      expect(e[1]).toBe(ratings.get(t));
      // The on-demand gate re-runs the nightly tracked check on the same inputs and agrees.
      expect(
        validateTrackedHistory(
          barsOf(t),
          { dates: back.anchors, sessions: back.sessions },
          e.slice(2),
        ),
      ).toBeNull();
      expect(rsScore(e.slice(2))).toBe(e[0]);
    }
  });
  it("an unreadable snapshot doc parses to null rather than throwing", () => {
    expect(parseRsMarketSnapshot(undefined)).toBeNull();
    expect(
      parseRsMarketSnapshot({ asOf: "2026-11-27", payload: "{not json" }),
    ).toBeNull();
  });
});

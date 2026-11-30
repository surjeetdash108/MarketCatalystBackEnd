import * as fs from "fs";
import * as path from "path";
import { OnDemandService } from "./ondemand.service";
import {
  rsAnchorSessions,
  type RsAnchors,
  type RsMarketEntry,
} from "../sync/rs-calc";
import { serializeRsMarketSnapshot } from "../sync/rs-market-snapshot";

/**
 * The on-demand paths never score RS themselves: a brand-new ticker's first
 * view and peer rows outside the tracked list read the nightly full-market
 * result (rs_market/latest), and opening an already-rated stock writes no RS
 * field at all, so it can't overwrite the nightly score.
 */
const fx = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../sync/fixtures/rs-real-2026-11-27.json"),
    "utf-8",
  ),
) as {
  anchors: string[];
  snapshot: Record<string, number[]>;
  bars: Record<string, Array<[string, number]>>;
};
const anchors = rsAnchorSessions(fx.bars.SPY.map(([d]) => d));

// The nightly result for the fixture stocks (score, rating, anchor closes).
const entries: Record<string, RsMarketEntry> = {
  MU: [0.3007, 91, ...fx.snapshot.MU],
  INTC: [-0.0712, 51, ...fx.snapshot.INTC],
  ALMS: [-0.7236, 8, ...fx.snapshot.ALMS],
};
const marketDoc = serializeRsMarketSnapshot({
  asOf: anchors.asOf,
  anchors: anchors.dates,
  sessions: anchors.sessions,
  computedAt: "2026-11-28T09:00:00.000Z",
  entries,
});

function harness(opts: { types?: Record<string, string> } = {}) {
  const barDocs = (ticker: string) =>
    [...(fx.bars[ticker] ?? [])].reverse().map(([barDate, close]) => ({
      data: () => ({
        ticker,
        barDate,
        open: close,
        high: close,
        low: close,
        close,
        volume: 1_000_000,
      }),
    }));
  const firebase = {
    firestore: {
      collection: (name: string) => ({
        doc: (id: string) => ({
          get: () =>
            Promise.resolve(
              name === "rs_market" && id === "latest"
                ? { exists: true, data: () => marketDoc }
                : name === "tickers"
                  ? {
                      exists: true,
                      data: () => ({ type: opts.types?.[id] ?? "CS" }),
                    }
                  : { exists: false, data: () => undefined },
            ),
        }),
        where: (_f: string, _op: string, ticker: string) => ({
          orderBy: () => ({
            limit: () => ({
              get: () => Promise.resolve({ docs: barDocs(ticker) }),
            }),
          }),
        }),
        select: () => ({ get: () => Promise.resolve({ docs: [] }) }),
      }),
    },
  };
  const polygon = {
    getOfficialDayBar: jest.fn().mockResolvedValue(null),
    getAggsRange: jest.fn().mockResolvedValue([]),
  };
  const monthlyBeta = {
    loadMarket: jest.fn().mockResolvedValue({}),
    computeFor: jest
      .fn()
      .mockResolvedValue({ beta: null, asOf: null, source: null }),
  };
  const svc = new OnDemandService(
    firebase as never,
    polygon as never,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null as never,
    monthlyBeta as never,
  );
  return { svc: svc as any, polygon };
}

describe("on-demand RS reads the nightly full-market result", () => {
  beforeAll(() => {
    // Saturday after the 2026-11-27 session: the stored bars are current.
    jest.useFakeTimers({
      now: new Date("2026-11-28T17:00:00Z"),
      doNotFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "setImmediate",
        "nextTick",
        "queueMicrotask",
      ],
    });
  });
  afterAll(() => jest.useRealTimers());

  it("first view of an unrated ticker: the nightly score and rating, verbatim", async () => {
    const { svc } = harness();
    const out = await svc.computeFirstSyncTechnicals("MU", true);
    expect(out.rsRating).toBe(91);
    expect(out.rsScore).toBe(0.3007);
    expect(out.rsAsOf).toBe("2026-11-27");
    expect(out.rsRatingUpdatedAt).toBe("2026-11-28T09:00:00.000Z");
  });

  it("opening an already-rated stock writes no RS field (the nightly score can't be overwritten)", async () => {
    const { svc } = harness();
    const out = await svc.computeFirstSyncTechnicals("MU", false);
    expect(out.rsi14).toBeDefined(); // technicals were computed…
    for (const k of ["rsRating", "rsScore", "rsAsOf", "rsRatingUpdatedAt"])
      expect(out).not.toHaveProperty(k);
  });

  it("first view: a ticker missing from the nightly result stays unrated", async () => {
    const { svc } = harness();
    const out = await svc.computeFirstSyncTechnicals("NKE", true);
    expect(out).not.toHaveProperty("rsRating");
    expect(out).not.toHaveProperty("rsScore");
  });

  it("first view: an ineligible type (ETF) gets no rating even if it is in the result", async () => {
    const { svc } = harness({ types: { MU: "ETF" } });
    const out = await svc.computeFirstSyncTechnicals("MU", true);
    expect(out).not.toHaveProperty("rsRating");
  });

  it("first view: the full history check gates it (a short history stays unrated)", async () => {
    const { svc } = harness();
    const short = fx.bars.MU.slice(-150).map(([date, close]) => ({
      date,
      close,
    }));
    expect(await svc.rsFromMarket("MU", short)).toBeNull();
    const full = fx.bars.MU.map(([date, close]) => ({ date, close }));
    expect(await svc.rsFromMarket("MU", full)).toMatchObject({
      rsRating: 91,
      rsScore: 0.3007,
    });
  });

  it("peer rows: unrated peers take the nightly rating with no vendor call; rated ones are untouched", async () => {
    const { svc, polygon } = harness();
    const rows = [
      { ticker: "INTC", rsRating: null },
      { ticker: "ALMS", rsRating: null },
      { ticker: "ZZZZ", rsRating: null },
      { ticker: "MU", rsRating: 77 },
    ];
    await svc.withRsRating(rows);
    expect(rows.map((r) => r.rsRating)).toEqual([51, 8, null, 77]);
    expect(polygon.getAggsRange).not.toHaveBeenCalled();
  });
});

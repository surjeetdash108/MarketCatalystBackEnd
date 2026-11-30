import * as fs from "fs";
import * as path from "path";

const written: Array<{ path: string; data: Record<string, unknown> }> = [];
jest.mock("../common/firestore-batch.util", () => ({
  batchSetWithCreatedAt: jest.fn(
    (
      _db: unknown,
      writes: Array<{ ref: { path: string }; data: Record<string, unknown> }>,
    ) => {
      for (const w of writes) written.push({ path: w.ref.path, data: w.data });
      return Promise.resolve();
    },
  ),
}));

import { RsRatingJob } from "./rs-rating.job";
import { parseRsMarketSnapshot } from "./rs-market-snapshot";

/**
 * The nightly run end to end on fakes: five grouped-daily calls price the
 * market, tracked tickers are checked against their stored bars, ratings land
 * on tracked company docs plus the one full-market snapshot doc, and a doc the
 * run didn't rate is cleared.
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

/** A chainable fake query: every builder returns itself, get() resolves `docs`. */
function query(
  docs: () => Array<{ id: string; data: () => Record<string, unknown> }>,
) {
  const q: Record<string, unknown> = {};
  for (const m of ["where", "orderBy", "limit", "select"]) q[m] = () => q;
  q.get = () => Promise.resolve({ docs: docs() });
  return q;
}

function harness(
  opts: { nkeBars?: Array<[string, number]>; thinSnapshot?: boolean } = {},
) {
  const tracked = ["MU", "NKE", "ALMS", "TQQQ", "OLDCO"];
  const types: Record<string, string> = {
    MU: "CS",
    NKE: "CS",
    ALMS: "CS",
    TQQQ: "ETF",
    OLDCO: "CS",
  };
  // 3,200 untracked market stocks: flat a year, then today at 30..38 (log scores −1.20..−0.97).
  const market = Array.from({ length: 3200 }, (_, k) => `M${k}`);
  const barsFor = (t: string): Array<[string, number]> =>
    t === "NKE" && opts.nkeBars ? opts.nkeBars : (fx.bars[t] ?? []);
  const db = {
    collection: (name: string) => {
      let whereField = "";
      let whereValue = "";
      const q = query(() => {
        if (name === "ohlcv_bars") {
          const t = whereValue;
          return [...barsFor(t)].reverse().map(([barDate, close]) => ({
            id: `${t}_${barDate}`,
            data: () => ({ barDate, close }),
          }));
        }
        if (name === "companies" && whereField === "rsRating") {
          return ["MU", "OLDCO", "GONE"].map((id) => ({
            id,
            data: () => ({}),
          }));
        }
        if (name === "companies")
          return tracked.map((id) => ({ id, data: () => ({}) }));
        if (name === "tickers" && whereField === "active") return [];
        if (name === "tickers" && whereField === "type") {
          return [...market, "MU", "NKE", "ALMS", "OLDCO"].map((id) => ({
            id,
            data: () => ({ active: true }),
          }));
        }
        return [];
      });
      const where = (f: string, _op: string, v: unknown) => {
        whereField = f;
        whereValue = typeof v === "string" ? v : "";
        return q;
      };
      return {
        ...q,
        where,
        doc: (id: string) => ({ path: `${name}/${id}`, id }),
      };
    },
    getAll: (...refs: Array<{ id: string }>) =>
      Promise.resolve(
        refs.map((r) => ({
          exists: r.id in types,
          data: () => ({ type: types[r.id] }),
        })),
      ),
  };
  const polygon = {
    getGroupedDaily: jest.fn((date: string) => {
      const i = fx.anchors.indexOf(date);
      const rows = ["MU", "NKE", "ALMS", "OLDCO"]
        .filter((t) => fx.snapshot[t] || t === "OLDCO")
        .map((t) => ({
          T: t,
          c: t === "OLDCO" ? (i === 4 ? NaN : 20) : fx.snapshot[t][i],
          v: 1000,
        }));
      rows.push({ T: "TQQQ", c: i === 0 ? 90 : 50, v: 1000 });
      const n = opts.thinSnapshot ? 100 : market.length;
      market
        .slice(0, n)
        .forEach((t, k) =>
          rows.push({ T: t, c: i === 0 ? 30 + k / 400 : 100, v: 1000 }),
        );
      return Promise.resolve(rows);
    }),
  };
  const meta = { record: jest.fn().mockResolvedValue(undefined) };
  const job = new RsRatingJob(
    { firestore: db } as never,
    meta as never,
    { register: jest.fn() } as never,
    polygon as never,
  );
  return { job, polygon, meta };
}

beforeEach(() => written.splice(0));

describe("RsRatingJob.run", () => {
  it("prices the market with five grouped-daily calls on the SPY session anchors", async () => {
    const { job, polygon } = harness();
    const res = await job.run();
    expect(polygon.getGroupedDaily.mock.calls.map((c) => c[0])).toEqual(
      fx.anchors,
    );
    expect(res.asOf).toBe("2026-11-27");
    // 3,200 market stocks + MU, NKE, ALMS (OLDCO has no year-ago close; TQQQ is an ETF).
    expect(res.marketRanked).toBe(3203);
  });

  it("writes tracked ratings from the full-market distribution, and the snapshot doc", async () => {
    const { job } = harness();
    await job.run();
    const doc = (p: string) => written.find((w) => w.path === p)?.data;
    const snap = parseRsMarketSnapshot(doc("rs_market/latest"));
    expect(snap?.asOf).toBe("2026-11-27");
    expect(Object.keys(snap.entries)).toHaveLength(3203);
    for (const t of ["MU", "NKE", "ALMS"]) {
      const d = doc(`companies/${t}`);
      expect(d.rsRating).toBe(snap.entries[t][1]);
      expect(d.rsScore).toBe(snap.entries[t][0]);
      expect(d.rsAsOf).toBe("2026-11-27");
    }
    // MU (−0.01) beats every synthetic stock (best is −0.97); ALMS (−1.40) is the floor.
    expect(doc("companies/MU")?.rsRating).toBe(99);
    expect(doc("companies/ALMS")?.rsRating).toBe(1);
    // Untracked market stocks get no company doc.
    expect(written.some((w) => w.path === "companies/M10")).toBe(false);
  });

  it("clears ratings the run didn't produce (ETF, missing anchor, no longer tracked)", async () => {
    const { job } = harness();
    await job.run();
    const cleared = written
      .filter(
        (w) => w.path.startsWith("companies/") && w.data.rsRating === null,
      )
      .map((w) => w.path);
    expect(cleared.sort()).toEqual(["companies/GONE", "companies/OLDCO"]);
    expect(written.some((w) => w.path === "companies/TQQQ")).toBe(false);
  });

  it("a tracked stock with too little stored history is unrated, not rated from the snapshot alone", async () => {
    const { job } = harness({ nkeBars: fx.bars.NKE.slice(-120) });
    const res = await job.run();
    expect(written.some((w) => w.path === "companies/NKE")).toBe(false);
    expect(res.trackedRejected.NKE).toBe("short-history");
  });

  it("a thin vendor snapshot aborts the run without writing anything", async () => {
    const { job, meta } = harness({ thinSnapshot: true });
    await expect(job.run()).rejects.toThrow(/grouped daily/);
    expect(written).toHaveLength(0);
    expect(meta.record).toHaveBeenCalledWith(
      "rs-rating",
      expect.objectContaining({ ok: false }),
    );
  });
});

import * as fs from "fs";
import * as path from "path";
import { FearGreedMeterJob } from "./fear-greed-meter.job";

const fx = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "fixtures/feargreedmeter-next-data.json"),
    "utf-8",
  ),
);
const html = (next: unknown) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(next)}</script>`;

jest.mock("../common/firestore-batch.util", () => ({
  setWithCreatedAt: jest.fn(async () => undefined),
}));
import { setWithCreatedAt } from "../common/firestore-batch.util";

/** The stored doc exactly as a previous run wrote it for the fixture's reading (value 29, 2026-12-01). */
function storedDoc(over: Record<string, unknown> = {}) {
  return {
    value: 29,
    label: "Fear",
    asOfDate: "2026-12-01",
    intraday: false,
    past: {
      previousClose: 29,
      oneWeekAgo: 11,
      oneMonthAgo: 26,
      oneYearAgo: 22,
    },
    ourValue: 47,
    method: "scraped",
    source: "feargreedmeter.com",
    sourceUpdatedAt: "2026-12-01T09:00:00", // older than the fixture's: the site restamps this every refresh
    updatedAt: "2026-12-01T10:00:00.000Z",
    createdAt: "2026-07-26T13:36:39.784Z",
    ...over,
  };
}

function build(
  opts: {
    ourValue?: number | null;
    stored?: Record<string, unknown> | null;
    storedThrows?: boolean;
  } = {},
) {
  const { ourValue = 40, stored = null, storedThrows = false } = opts;
  const reads: string[] = [];
  const firestore: any = {
    collection: (c: string) => ({
      doc: (id: string) => ({
        _path: `${c}/${id}`,
        get: async () => {
          reads.push(`${c}/${id}`);
          if (c === "market_sentiment" && id === "fear_greed") {
            if (storedThrows) throw new Error("firestore unavailable");
            return { exists: stored != null, data: () => stored };
          }
          return { exists: ourValue != null, get: () => ourValue };
        },
      }),
    }),
  };
  const meta = { record: jest.fn(async () => undefined) };
  const registry = { register: jest.fn() };
  const job = new FearGreedMeterJob(
    { firestore } as any,
    meta as any,
    registry as any,
  );
  return { job, meta, registry, reads };
}

describe("FearGreedMeterJob", () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    jest.useFakeTimers({
      now: Date.parse("2026-12-01T13:00:00Z"),
      doNotFake: ["nextTick", "setImmediate"],
    });
    (setWithCreatedAt as jest.Mock).mockClear();
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => html(fx),
    })) as any;
  });
  afterEach(() => {
    global.fetch = realFetch;
    jest.useRealTimers();
  });

  it("registers the market-hours schedule", () => {
    const { job, registry } = build();
    job.onModuleInit();
    expect(registry.register).toHaveBeenCalledWith(
      "fear-greed-meter",
      expect.any(Function),
      expect.objectContaining({
        cronExpression: "*/5 10-15 * * 1-5",
        timeZone: "America/New_York",
      }),
    );
  });

  it("replaces market_sentiment/fear_greed with the scraped reading and our own value beside it", async () => {
    const { job, meta } = build({ ourValue: 40, stored: null });
    const out = await job.run();
    expect(out).toMatchObject({
      value: 29,
      label: "Fear",
      asOfDate: "2026-12-01",
      ourValue: 40,
      gap: -11,
      unchanged: false,
    });
    const [, ref, data, merge] = (setWithCreatedAt as jest.Mock).mock.calls[0];
    expect(ref._path).toBe("market_sentiment/fear_greed");
    expect(merge).toBe(false); // no stale components / inputs from the old computed doc
    expect(data).toMatchObject({
      value: 29,
      label: "Fear",
      intraday: false,
      method: "scraped",
      source: "feargreedmeter.com",
      past: {
        previousClose: 29,
        oneWeekAgo: 11,
        oneMonthAgo: 26,
        oneYearAgo: 22,
      },
      ourValue: 40,
    });
    expect(meta.record).toHaveBeenCalledWith("fear-greed-meter", {
      ok: true,
      count: 1,
    });
  });

  describe("when the reading has not changed", () => {
    it("writes nothing to fear_greed but still records the run so the stale check sees it", async () => {
      const { job, meta, reads } = build({ stored: storedDoc() });
      const out = await job.run();
      expect(out).toMatchObject({
        value: 29,
        asOfDate: "2026-12-01",
        unchanged: true,
      });
      expect(setWithCreatedAt).not.toHaveBeenCalled();
      expect(meta.record).toHaveBeenCalledWith("fear-greed-meter", {
        ok: true,
        count: 0,
      });
    });

    it("does not read our own computed index when there is nothing to write", async () => {
      const { job, reads } = build({ stored: storedDoc() });
      await job.run();
      expect(reads).toEqual(["market_sentiment/fear_greed"]);
    });

    it("ignores the site's refresh stamp, our updatedAt and the stored ourValue", async () => {
      const { job } = build({
        ourValue: 12,
        stored: storedDoc({
          sourceUpdatedAt: "2025-01-01T00:00:00",
          updatedAt: "2025-01-01T00:00:00.000Z",
          ourValue: null,
        }),
      });
      expect((await job.run()).unchanged).toBe(true);
      expect(setWithCreatedAt).not.toHaveBeenCalled();
    });
  });

  describe("when something changed it writes once", () => {
    const changed: Array<[string, Record<string, unknown>]> = [
      ["the value", { value: 30 }],
      ["the session date", { asOfDate: "2026-11-30" }],
      [
        "the previous close",
        {
          past: {
            previousClose: 31,
            oneWeekAgo: 11,
            oneMonthAgo: 26,
            oneYearAgo: 22,
          },
        },
      ],
      [
        "the one-week reading",
        {
          past: {
            previousClose: 29,
            oneWeekAgo: 12,
            oneMonthAgo: 26,
            oneYearAgo: 22,
          },
        },
      ],
      [
        "the one-month reading",
        {
          past: {
            previousClose: 29,
            oneWeekAgo: 11,
            oneMonthAgo: 27,
            oneYearAgo: 22,
          },
        },
      ],
      [
        "the one-year reading",
        {
          past: {
            previousClose: 29,
            oneWeekAgo: 11,
            oneMonthAgo: 26,
            oneYearAgo: 23,
          },
        },
      ],
      [
        "the stored doc being our old computed index",
        { method: "percentile-252", source: "fmp" },
      ],
      ["the stored doc having no past readings", { past: undefined }],
    ];
    it.each(changed)("%s", async (_name, over) => {
      const { job, meta } = build({ stored: storedDoc(over) });
      const out = await job.run();
      expect(out).toMatchObject({ unchanged: false });
      expect(setWithCreatedAt).toHaveBeenCalledTimes(1);
      expect(meta.record).toHaveBeenCalledWith("fear-greed-meter", {
        ok: true,
        count: 1,
      });
    });

    it("when the stored doc does not exist", async () => {
      const { job } = build({ stored: null });
      await job.run();
      expect(setWithCreatedAt).toHaveBeenCalledTimes(1);
    });

    it("when the stored doc cannot be read (one extra write, never a missed one)", async () => {
      const { job } = build({ storedThrows: true });
      await job.run();
      expect(setWithCreatedAt).toHaveBeenCalledTimes(1);
    });
  });

  it("writes nothing and records the failure when the page does not validate", async () => {
    const bad = JSON.parse(JSON.stringify(fx));
    bad.props.pageProps.data.fgi.latest.now = 250;
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => html(bad),
    })) as any;
    const { job, meta } = build();
    await expect(job.run()).rejects.toThrow(/fgi.latest.now/);
    expect(setWithCreatedAt).not.toHaveBeenCalled();
    expect(meta.record).toHaveBeenCalledWith("fear-greed-meter", {
      ok: false,
      error: expect.stringContaining("fgi.latest.now"),
    });
  });

  it("writes nothing when the site answers with an error (bot wall, outage)", async () => {
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 403,
      text: async () => "",
    })) as any;
    const { job } = build();
    await expect(job.run()).rejects.toThrow(/HTTP 403/);
    expect(setWithCreatedAt).not.toHaveBeenCalled();
  });
});

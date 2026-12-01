import * as fs from "fs";
import * as path from "path";
import { FearGreedMeterJob } from "./fear-greed-meter.job";

const fx = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/feargreedmeter-next-data.json"), "utf-8"));
const html = (next: unknown) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(next)}</script>`;

jest.mock("../common/firestore-batch.util", () => ({ setWithCreatedAt: jest.fn(async () => undefined) }));
import { setWithCreatedAt } from "../common/firestore-batch.util";

function build(ourValue: number | null = 40) {
  const docs = new Map<string, any>();
  const firestore: any = {
    collection: (c: string) => ({
      doc: (id: string) => ({
        _path: `${c}/${id}`,
        get: async () => ({ exists: ourValue != null, get: () => ourValue }),
      }),
    }),
  };
  const meta = { record: jest.fn(async () => undefined) };
  const registry = { register: jest.fn() };
  const job = new FearGreedMeterJob({ firestore } as any, meta as any, registry as any);
  return { job, meta, registry, docs };
}

describe("FearGreedMeterJob", () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse("2026-12-01T13:00:00Z"), doNotFake: ["nextTick", "setImmediate"] });
    (setWithCreatedAt as jest.Mock).mockClear();
  });
  afterEach(() => {
    global.fetch = realFetch;
    jest.useRealTimers();
  });

  it("registers a 4-hourly schedule", () => {
    const { job, registry } = build();
    job.onModuleInit();
    expect(registry.register).toHaveBeenCalledWith(
      "fear-greed-meter",
      expect.any(Function),
      expect.objectContaining({ cronExpression: "0 */4 * * *" }),
    );
  });

  it("replaces market_sentiment/fear_greed with the scraped reading and our own value beside it", async () => {
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, text: async () => html(fx) })) as any;
    const { job, meta } = build(40);
    const out = await job.run();
    expect(out).toMatchObject({ value: 29, label: "Fear", asOfDate: "2026-12-01", ourValue: 40, gap: -11 });
    const [, ref, data, merge] = (setWithCreatedAt as jest.Mock).mock.calls[0];
    expect(ref._path).toBe("market_sentiment/fear_greed");
    expect(merge).toBe(false); // no stale components / inputs from the old computed doc
    expect(data).toMatchObject({
      value: 29,
      label: "Fear",
      intraday: false,
      method: "scraped",
      source: "feargreedmeter.com",
      past: { previousClose: 29, oneWeekAgo: 11, oneMonthAgo: 26, oneYearAgo: 22 },
      ourValue: 40,
    });
    expect(meta.record).toHaveBeenCalledWith("fear-greed-meter", { ok: true, count: 1 });
  });

  it("writes nothing and records the failure when the page does not validate", async () => {
    const bad = JSON.parse(JSON.stringify(fx));
    bad.props.pageProps.data.fgi.latest.now = 250;
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, text: async () => html(bad) })) as any;
    const { job, meta } = build();
    await expect(job.run()).rejects.toThrow(/fgi.latest.now/);
    expect(setWithCreatedAt).not.toHaveBeenCalled();
    expect(meta.record).toHaveBeenCalledWith("fear-greed-meter", { ok: false, error: expect.stringContaining("fgi.latest.now") });
  });

  it("writes nothing when the site answers with an error (bot wall, outage)", async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 403, text: async () => "" })) as any;
    const { job } = build();
    await expect(job.run()).rejects.toThrow(/HTTP 403/);
    expect(setWithCreatedAt).not.toHaveBeenCalled();
  });
});

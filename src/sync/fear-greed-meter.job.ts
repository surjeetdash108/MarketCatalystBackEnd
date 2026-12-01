import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { FirebaseAdminService } from "../common/firebase-admin.provider";
import { setWithCreatedAt } from "../common/firestore-batch.util";
import { SyncMetaService } from "../common/sync-meta.service";
import { SyncRegistry } from "../common/sync-registry.service";
import { label } from "./fear-greed.job";
import { parseMeterReading } from "./fear-greed-meter.parse";

const JOB_NAME = "fear-greed-meter";
export const METER_URL = "https://feargreedmeter.com/";
const FETCH_TIMEOUT_MS = 20_000;
/** Biggest gap to our own computed index before the run is logged as a warning. */
const WARN_GAP = 15;

/**
 * Stock Fear & Greed value, read from feargreedmeter.com every 4 hours.
 *
 * Writes `market_sentiment/fear_greed` — the doc the Dashboard card, the
 * recap and the Why It Moved copy read. Our own six-part index (fear-greed.job)
 * now writes `fear_greed_computed` instead, and this job compares the two on every
 * run: the gap is stored (`ourValue`) and a large one is logged, so a scrape that
 * has gone wrong shows up as a number that disagrees with our own.
 *
 * A failed fetch or a reading that does not validate (see fear-greed-meter.parse)
 * throws and leaves the last good doc untouched; the card keeps showing it with
 * its `updatedAt`. Nothing partial or defaulted is ever written.
 *
 * Triggered by Cloud Scheduler every 4 hours (deploy/create-fear-greed-meter-scheduler.sh);
 * a code deploy does not create that entry. Until it exists, a read of
 * /market-data/market-sentiment re-runs this job once the stored value is 4 hours old.
 */
@Injectable()
export class FearGreedMeterJob implements OnModuleInit {
  private readonly logger = new Logger(FearGreedMeterJob.name);

  constructor(
    private readonly firebase: FirebaseAdminService,
    private readonly meta: SyncMetaService,
    private readonly registry: SyncRegistry,
  ) {}

  onModuleInit() {
    this.registry.register(JOB_NAME, () => this.run(), {
      collections: ["market_sentiment"],
      cronExpression: "0 */4 * * *",
      timeZone: "America/New_York",
    });
  }

  private async fetchPage(): Promise<string> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(METER_URL, {
        signal: ctrl.signal,
        headers: { "user-agent": "Mozilla/5.0 (compatible; MarketCatalyst/1.0)", accept: "text/html" },
      });
      if (!res.ok) throw new Error(`feargreedmeter.com answered HTTP ${res.status}`);
      return await res.text();
    } finally {
      clearTimeout(timer);
    }
  }

  async run() {
    try {
      const r = parseMeterReading(await this.fetchPage());

      const db = this.firebase.firestore;
      const ours = await db
        .collection("market_sentiment")
        .doc("fear_greed_computed")
        .get()
        .catch(() => null);
      const ourValue = ours?.exists && typeof ours.get("value") === "number" ? (ours.get("value") as number) : null;

      await setWithCreatedAt(db, db.collection("market_sentiment").doc("fear_greed"), {
        value: r.value,
        label: label(r.value),
        asOfDate: r.asOfDate,
        intraday: false,
        past: {
          previousClose: r.previousClose,
          oneWeekAgo: r.oneWeekAgo,
          oneMonthAgo: r.oneMonthAgo,
          oneYearAgo: r.oneYearAgo,
        },
        // Our own index at this moment, for checking the scrape against.
        ourValue: ourValue == null ? null : Math.round(ourValue),
        method: "scraped",
        source: "feargreedmeter.com",
        sourceUpdatedAt: r.sourceUpdatedAt,
        updatedAt: new Date().toISOString(),
        // Replace, not merge: the doc used to hold our computed index, and its
        // `components` / `inputs` must not linger beside a scraped value.
      }, false);

      await this.meta.record(JOB_NAME, { ok: true, count: 1 });
      const gap = ourValue == null ? null : Math.round(r.value - ourValue);
      const msg = `fear-greed-meter: ${r.value} ${label(r.value)} as of ${r.asOfDate}; ours ${ourValue == null ? "n/a" : Math.round(ourValue)}`;
      if (gap != null && Math.abs(gap) > WARN_GAP) this.logger.warn(`${msg} (gap ${gap} — check the scrape)`);
      else this.logger.log(msg);
      return { value: r.value, label: label(r.value), asOfDate: r.asOfDate, ourValue, gap };
    } catch (err) {
      await this.meta.record(JOB_NAME, { ok: false, error: (err as Error).message });
      throw err;
    }
  }
}

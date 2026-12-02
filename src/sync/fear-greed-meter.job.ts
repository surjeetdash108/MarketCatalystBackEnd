import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { FirebaseAdminService } from "../common/firebase-admin.provider";
import { setWithCreatedAt } from "../common/firestore-batch.util";
import { SyncMetaService } from "../common/sync-meta.service";
import { SyncRegistry } from "../common/sync-registry.service";
import { label } from "./fear-greed.job";
import { isUnchangedReading, parseMeterReading } from "./fear-greed-meter.parse";

const JOB_NAME = "fear-greed-meter";
export const METER_URL = "https://feargreedmeter.com/";
const FETCH_TIMEOUT_MS = 20_000;
/** Biggest gap to our own computed index before the run is logged as a warning. */
const WARN_GAP = 15;

/**
 * Stock Fear & Greed value, read from feargreedmeter.com every 5 minutes from
 * 09:30 to 16:00 ET on weekdays.
 *
 * Writes `market_sentiment/fear_greed` — the doc the Dashboard card, the
 * recap and the Why It Moved copy read. Our own six-part index (fear-greed.job)
 * now writes `fear_greed_computed` instead, and when this job writes it stores
 * that value beside the scraped one (`ourValue`) and logs a large gap, so a scrape
 * that has gone wrong shows up as a number that disagrees with our own.
 *
 * The doc is written only when the reading changed (see isUnchangedReading). An
 * unchanged run still records itself in `sync_meta` so the stale-job check sees it,
 * but it writes nothing else to `fear_greed`, so `updatedAt` there is when the
 * reading last CHANGED, not when it was last checked (that is `sync_meta.lastSuccessAt`).
 *
 * A failed fetch or a reading that does not validate (see fear-greed-meter.parse)
 * throws and leaves the last good doc untouched. Nothing partial or defaulted is
 * ever written.
 *
 * Triggered by three Cloud Scheduler entries (deploy/create-fear-greed-meter-scheduler.sh):
 * a code deploy does not create them. /market-data/market-sentiment calls ensureFresh
 * for this job, but that endpoint is served by the live service, where no jobs are
 * registered, so it cannot re-run the scrape.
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
      // Three entries make 09:30-16:00 (see common/job-manifest.ts); this is the main one.
      cronExpression: "*/5 10-15 * * 1-5",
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
      const ref = db.collection("market_sentiment").doc("fear_greed");

      // Nothing new: skip the write. A failed read of the stored doc counts as
      // "changed" so a Firestore hiccup can only cost one extra write, never a missed one.
      const stored = await ref
        .get()
        .then((s) => (s.exists ? (s.data() as Record<string, unknown>) : null))
        .catch(() => null);
      if (isUnchangedReading(stored, r)) {
        await this.meta.record(JOB_NAME, { ok: true, count: 0 });
        this.logger.log(`fear-greed-meter: ${r.value} ${label(r.value)} as of ${r.asOfDate}; unchanged, no write`);
        return { value: r.value, label: label(r.value), asOfDate: r.asOfDate, unchanged: true };
      }

      const ours = await db
        .collection("market_sentiment")
        .doc("fear_greed_computed")
        .get()
        .catch(() => null);
      const ourValue = ours?.exists && typeof ours.get("value") === "number" ? (ours.get("value") as number) : null;

      await setWithCreatedAt(db, ref, {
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
      return { value: r.value, label: label(r.value), asOfDate: r.asOfDate, ourValue, gap, unchanged: false };
    } catch (err) {
      await this.meta.record(JOB_NAME, { ok: false, error: (err as Error).message });
      throw err;
    }
  }
}

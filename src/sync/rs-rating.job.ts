import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { FirebaseAdminService } from "../common/firebase-admin.provider";
import {
  batchSetWithCreatedAt,
  type PendingWrite,
} from "../common/firestore-batch.util";
import { SyncMetaService } from "../common/sync-meta.service";
import { activeUniverse } from "../common/ticker-universe";
import { SyncRegistry } from "../common/sync-registry.service";
import { PolygonService } from "../vendors/polygon/polygon.service";
import {
  rsAnchorSessions,
  rsEligibleType,
  rsRatings,
  rsScore,
  validateSnapshotOnly,
  validateTrackedHistory,
  type RsAnchors,
  type RsMarketSnapshot,
  type RsRejection,
  type RsValidation,
} from "./rs-calc";
import {
  RS_MARKET_COLLECTION,
  RS_MARKET_DOC,
  serializeRsMarketSnapshot,
} from "./rs-market-snapshot";

// The calculation lives in rs-calc.ts (shared with the on-demand paths).
export { rsEligibleType, rsHistoryConsistent } from "./rs-calc";

const JOB_NAME = "rs-rating";
/** The session calendar comes from SPY's stored bars (always synced; beta reads it too). */
const CALENDAR_TICKER = "SPY";
/** A year of sessions plus room; the window needs RS_SESSIONS (253). */
const BARS_PER_TICKER = 300;
/** A grouped-daily session thinner than this is an outage or a half-loaded day, not the market. */
const MIN_SNAPSHOT_ROWS = 3000;
/** Parallel stored-bar reads for the tracked list. */
const READ_CONCURRENCY = 10;

/** One session's close per ticker, from Polygon grouped daily (split-adjusted as of today). */
export type CloseSnapshot = Map<string, number>;

/**
 * Score and rank the full market from the five anchor snapshots. Tracked
 * tickers (bars stored) get the full history check; every other eligible stock
 * the snapshot-only check. Anything that fails is left out of the distribution
 * and gets no rating. Pure, so tests drive it with real closes.
 */
export function rankRsMarket(input: {
  snapshots: CloseSnapshot[];
  eligible: Set<string>;
  trackedBars: Map<string, Array<{ date: string; close: number }>>;
  anchors: RsAnchors;
}): {
  scores: Map<string, number>;
  ratings: Map<string, number>;
  rejected: Map<string, RsRejection>;
} {
  const scores = new Map<string, number>();
  const rejected = new Map<string, RsRejection>();
  for (const ticker of input.eligible) {
    const closes = input.snapshots.map((s) => s.get(ticker));
    const bars = input.trackedBars.get(ticker);
    const check: RsValidation = bars
      ? validateTrackedHistory(bars, input.anchors, closes)
      : validateSnapshotOnly(closes);
    const score = check ? null : rsScore(closes);
    if (score == null) {
      rejected.set(ticker, check ?? "missing-price");
      continue;
    }
    scores.set(ticker, score);
  }
  return { scores, ratings: rsRatings(scores), rejected };
}

@Injectable()
export class RsRatingJob implements OnModuleInit {
  private readonly logger = new Logger(RsRatingJob.name);

  constructor(
    private readonly firebase: FirebaseAdminService,
    private readonly meta: SyncMetaService,
    private readonly registry: SyncRegistry,
    private readonly polygon: PolygonService,
  ) {}

  onModuleInit() {
    this.registry.register(JOB_NAME, () => this.run(), {
      // Literal names: the ops registry (and registry-drift.spec) read them as text.
      collections: ["companies", "rs_market"],
      cronExpression: "0 4 * * *",
      timeZone: "America/New_York",
    });
  }

  async scheduled() {
    await this.registry.get(JOB_NAME)();
  }

  private async storedBars(ticker: string, limit = BARS_PER_TICKER) {
    const snap = await this.firebase.firestore
      .collection("ohlcv_bars")
      .where("ticker", "==", ticker)
      .orderBy("barDate", "desc")
      .limit(limit)
      .select("barDate", "close")
      .get();
    return snap.docs.map((d) => {
      const x = d.data();
      return { date: String(x.barDate ?? ""), close: Number(x.close) };
    });
  }

  /** CS + ADRC tickers in the reference table that aren't marked inactive. */
  private async marketEligible(): Promise<Set<string>> {
    const snap = await this.firebase.firestore
      .collection("tickers")
      .where("type", "in", ["CS", "ADRC"])
      .select("active")
      .get();
    const out = new Set<string>();
    for (const d of snap.docs) if (d.data().active !== false) out.add(d.id);
    return out;
  }

  /** Polygon ticker type per tracked symbol (tickers/{T}.type); null when there is no reference row. */
  private async tickerTypes(
    tickers: string[],
  ): Promise<Map<string, string | null>> {
    const db = this.firebase.firestore;
    const out = new Map<string, string | null>();
    for (let i = 0; i < tickers.length; i += 300) {
      const chunk = tickers.slice(i, i + 300);
      const snaps = await db.getAll(
        ...chunk.map((t) => db.collection("tickers").doc(t)),
      );
      snaps.forEach((snap, j) => {
        const type: unknown = snap.exists ? snap.data()?.type : null;
        out.set(chunk[j], typeof type === "string" ? type : null);
      });
    }
    return out;
  }

  private async snapshot(date: string): Promise<CloseSnapshot> {
    const rows = await this.polygon.getGroupedDaily(date);
    if (rows.length < MIN_SNAPSHOT_ROWS) {
      throw new Error(
        `grouped daily for ${date} returned ${rows.length} rows (need ${MIN_SNAPSHOT_ROWS})`,
      );
    }
    const out: CloseSnapshot = new Map();
    for (const r of rows) {
      if (r.T && Number.isFinite(r.c) && r.c > 0 && (r.v ?? 0) > 0)
        out.set(r.T, r.c);
    }
    return out;
  }

  async run() {
    try {
      const db = this.firebase.firestore;
      const calendar = (await this.storedBars(CALENDAR_TICKER)).map(
        (b) => b.date,
      );
      const anchors = rsAnchorSessions(calendar);
      if (!anchors)
        throw new Error(
          `${CALENDAR_TICKER} has ${calendar.length} stored sessions; RS needs a year`,
        );

      // Five vendor calls price the whole market on the same sessions.
      const snapshots: CloseSnapshot[] = [];
      for (const d of anchors.dates) snapshots.push(await this.snapshot(d));

      const universe = await activeUniverse(db);
      const types = await this.tickerTypes(universe);
      const tracked = universe.filter((t) => rsEligibleType(types.get(t)));
      // A tracked ticker with no reference row still ranks (unknown type passes).
      const eligible = await this.marketEligible();
      for (const t of tracked) eligible.add(t);

      const trackedBars = new Map<
        string,
        Array<{ date: string; close: number }>
      >();
      for (let i = 0; i < tracked.length; i += READ_CONCURRENCY) {
        await Promise.all(
          tracked.slice(i, i + READ_CONCURRENCY).map(async (t) => {
            try {
              trackedBars.set(t, await this.storedBars(t));
            } catch (err) {
              // No bars read = no full check possible: leave it unrated, don't fall back to snapshot-only.
              this.logger.error(
                `RS: reading bars for ${t} failed: ${(err as Error).message}`,
              );
              trackedBars.set(t, []);
            }
          }),
        );
      }

      const { scores, ratings, rejected } = rankRsMarket({
        snapshots,
        eligible,
        trackedBars,
        anchors,
      });
      if (scores.size < MIN_SNAPSHOT_ROWS / 2) {
        throw new Error(
          `only ${scores.size} stocks scored; refusing to publish a thin distribution`,
        );
      }

      const now = new Date().toISOString();
      const entries: RsMarketSnapshot["entries"] = {};
      for (const [t, s] of scores) {
        entries[t] = [s, ratings.get(t), ...snapshots.map((m) => m.get(t))];
      }

      const col = db.collection("companies");
      const writes: PendingWrite[] = [
        {
          ref: db.collection(RS_MARKET_COLLECTION).doc(RS_MARKET_DOC),
          data: serializeRsMarketSnapshot({
            asOf: anchors.asOf,
            anchors: anchors.dates,
            sessions: anchors.sessions,
            computedAt: now,
            entries,
          }),
        },
      ];
      let trackedRated = 0;
      for (const t of universe) {
        const rating = ratings.get(t);
        if (rating == null) continue;
        trackedRated++;
        writes.push({
          ref: col.doc(t),
          data: {
            rsRating: rating,
            rsScore: scores.get(t),
            rsAsOf: anchors.asOf,
            rsRatingUpdatedAt: now,
          },
        });
      }
      // A rating nobody refreshes is wrong by tomorrow: clear it on every doc
      // this run didn't rate (ineligible type, short or suspicious history, or
      // no longer in the universe).
      const inUniverse = new Set(universe);
      const rated = await col.where("rsRating", ">=", 0).select().get();
      for (const d of rated.docs) {
        if (ratings.has(d.id) && inUniverse.has(d.id)) continue;
        writes.push({
          ref: col.doc(d.id),
          data: {
            rsRating: null,
            rsScore: null,
            rsAsOf: null,
            rsRatingUpdatedAt: now,
          },
        });
      }
      await batchSetWithCreatedAt(db, writes);

      const reasons: Record<string, number> = {};
      for (const r of rejected.values()) reasons[r] = (reasons[r] ?? 0) + 1;
      const trackedRejected = Object.fromEntries(
        tracked.filter((t) => rejected.has(t)).map((t) => [t, rejected.get(t)]),
      );
      this.logger.log(
        `RS as of ${anchors.asOf}: ${scores.size} market stocks ranked, ${trackedRated}/${universe.length} tracked rated; ` +
          `unrated ${JSON.stringify(reasons)}`,
      );
      await this.meta.record(JOB_NAME, { ok: true, count: trackedRated });
      return {
        asOf: anchors.asOf,
        marketRanked: scores.size,
        trackedRated,
        unrated: reasons,
        trackedRejected,
      };
    } catch (err) {
      await this.meta.record(JOB_NAME, {
        ok: false,
        error: (err as Error).message,
      });
      throw err;
    }
  }
}

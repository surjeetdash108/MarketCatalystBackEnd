/**
 * RS rating: the one calculation every path uses (nightly rs-rating job, the
 * on-demand first view of a new ticker, peer rows outside the tracked list).
 *
 * Score = 0.5·ln(P0/P63) + 0.2·ln(P0/P126) + 0.1·ln(P0/P189) + 0.2·ln(P0/P252):
 * log returns from the latest completed session's close back 63 / 126 / 189 /
 * 252 sessions (cumulative, overlapping windows — not back-to-back quarters).
 * Fitted to IBD's published RS ratings (2026-11-30, 32 stocks; 1.8 points mean
 * error on a held-out 10, vs 7.2 for the old plain-return 40/20/20/20). Log
 * returns keep one multi-quarter rally (a 3x is ln 3 = 1.10, not +200%) from
 * outweighing a recent collapse. The rating is
 * the score's percentile (1–99) across the whole US common-stock + ADR market
 * on one session snapshot. Pure functions only: no Firestore, no vendor.
 */

/** Sessions back from the latest completed session, and their weights. */
export const RS_LOOKBACKS = [63, 126, 189, 252] as const;
export const RS_WEIGHTS = [0.5, 0.2, 0.1, 0.2] as const;
/** Closes a full score needs: the latest session plus the 252 before it. */
export const RS_SESSIONS = RS_LOOKBACKS[RS_LOOKBACKS.length - 1] + 1;
/** Of the RS_SESSIONS sessions, how many a tracked stock's stored bars must hold (252+ valid sessions). */
export const RS_MIN_VALID_SESSIONS = RS_SESSIONS - 1;
/** A stored close may differ this much from the snapshot close on the same date (rounding, late prints). */
const ANCHOR_TOLERANCE = 0.03;
/** Anchor-to-anchor (one quarter) moves beyond this factor are treated as bad data, not performance. */
const MAX_QUARTER_FACTOR = 10;
/** A 2.5x+ move that reverts within this many sessions is a bad print, not a move. */
const SPIKE_REVERT_SESSIONS = 10;

/** Polygon ticker types RS ranks: common stock and ADRs. Unknown (no reference row) passes. */
export function rsEligibleType(type: string | null | undefined): boolean {
  if (!type) return true;
  return type === "CS" || type === "ADRC";
}

/** The five session dates every stock is priced on: [latest, −63, −126, −189, −252]. */
export interface RsAnchors {
  /** The latest completed session (the "as of" date). */
  asOf: string;
  /** Anchor dates, newest first, aligned with RS_LOOKBACKS (index 0 = asOf). */
  dates: string[];
  /** The RS_SESSIONS session dates of the window, ascending (dates[4] … asOf). */
  sessions: string[];
}

/**
 * Anchors from a market session calendar (ascending, completed sessions only,
 * e.g. SPY's stored bars). Null when the calendar is shorter than a year.
 */
export function rsAnchorSessions(sessionsAsc: string[]): RsAnchors | null {
  const s = [...new Set(sessionsAsc.filter(Boolean))].sort();
  if (s.length < RS_SESSIONS) return null;
  const last = s.length - 1;
  return {
    asOf: s[last],
    dates: [s[last], ...RS_LOOKBACKS.map((k) => s[last - k])],
    sessions: s.slice(last - (RS_SESSIONS - 1)),
  };
}

const validPrice = (p: unknown): p is number =>
  typeof p === "number" && Number.isFinite(p) && p > 0;

/** R3M, R6M, R9M, R12M from five closes [latest, −63, −126, −189, −252]; null unless all five are valid. */
export function rsReturns(
  closes: Array<number | null | undefined>,
): number[] | null {
  if (closes.length !== RS_LOOKBACKS.length + 1 || !closes.every(validPrice))
    return null;
  const p0 = closes[0];
  return closes.slice(1).map((p) => p0 / p - 1);
}

/** The weighted score of log returns, 0.5·ln(P0/P63) + 0.2·ln(P0/P126) + 0.1·ln(P0/P189) + 0.2·ln(P0/P252). Null without all four (no renormalising). */
export function rsScore(
  closes: Array<number | null | undefined>,
): number | null {
  const r = rsReturns(closes);
  if (!r) return null;
  return r.reduce((sum, x, i) => sum + Math.log1p(x) * RS_WEIGHTS[i], 0);
}

/**
 * False when a close series can't be a single, consistently adjusted stock: a
 * one-day move beyond 4x either way (an unadjusted reverse split — LOBO, BRTX —
 * or a reused symbol joining another security's history — BNY $10.20 →
 * $138.98, SPCX), or a 2.5x+ spike that reverts within ten sessions (a bad
 * print — TJGC held 6.57, then 2.19 for six sessions, then 6.11).
 */
export function rsHistoryConsistent(closes: number[]): boolean {
  for (let i = 1; i < closes.length; i++) {
    const prev = closes[i - 1];
    const cur = closes[i];
    if (!(prev > 0) || !(cur > 0)) return false;
    const r = cur / prev;
    if (r > 4 || r < 0.25) return false;
    if (r > 2.5 || r < 0.4) {
      for (
        let k = i + 1;
        k <= Math.min(i + SPIKE_REVERT_SESSIONS, closes.length - 1);
        k++
      ) {
        if (Math.abs(closes[k] / prev - 1) < 0.25) return false;
      }
    }
  }
  return true;
}

/** Why a stock got no rating (logged and counted; never shown). */
export type RsRejection =
  | "missing-price"
  | "short-history"
  | "inconsistent-history"
  | "anchor-mismatch"
  | "implausible-move";

/** null = the data passed; otherwise why it didn't. */
export type RsValidation = RsRejection | null;

/**
 * Snapshot-only check, for market stocks we hold no bars for: all five closes
 * valid and no quarter-to-quarter move beyond 10x either way (an unadjusted
 * reverse split or a reused symbol, which five points can't otherwise tell
 * from a real move). Five closes prove the stock traded today and 252 sessions
 * ago; they can't prove every session between — the tracked check does.
 */
export function validateSnapshotOnly(
  closes: Array<number | null | undefined>,
): RsValidation {
  if (!rsReturns(closes)) return "missing-price";
  const p = closes;
  for (let i = 0; i + 1 < p.length; i++) {
    const f = p[i] / p[i + 1];
    if (f > MAX_QUARTER_FACTOR || f < 1 / MAX_QUARTER_FACTOR)
      return "implausible-move";
  }
  return null;
}

/**
 * Full check, for stocks whose daily bars we store: all five snapshot closes
 * valid, 252+ valid closes over the window's RS_SESSIONS sessions, a
 * consistent series (rsHistoryConsistent), and the stored close on each anchor
 * date (when stored) agreeing with the snapshot within 3% — a disagreement
 * means the two sources sit on different split adjustments, and we'd rather
 * show nothing. The snapshot-only 10x rule is not applied: the daily series is
 * the stronger evidence, so a real, fully adjusted collapse (SXTC
 * $1,608,000 → $2.54 after reverse splits) ranks at the bottom instead of
 * going unrated.
 */
export function validateTrackedHistory(
  bars: Array<{ date: string; close: number }>,
  anchors: Pick<RsAnchors, "dates" | "sessions">,
  snapshotCloses: Array<number | null | undefined>,
): RsValidation {
  if (!rsReturns(snapshotCloses)) return "missing-price";
  const inWindow = new Set(anchors.sessions);
  const byDate = new Map<string, number>();
  for (const b of bars) {
    if (inWindow.has(b.date) && validPrice(b.close))
      byDate.set(b.date, b.close);
  }
  if (byDate.size < RS_MIN_VALID_SESSIONS) return "short-history";
  const series = anchors.sessions
    .filter((d) => byDate.has(d))
    .map((d) => byDate.get(d));
  if (!rsHistoryConsistent(series)) return "inconsistent-history";
  for (let i = 0; i < anchors.dates.length; i++) {
    const stored = byDate.get(anchors.dates[i]);
    const snapClose = snapshotCloses[i];
    if (stored != null && Math.abs(stored / snapClose - 1) > ANCHOR_TOLERANCE) {
      return "anchor-mismatch";
    }
  }
  return null;
}

/**
 * Percentile ratings (1–99) for a set of scores: a stock's rating is
 * 1 + 98 · (scores strictly below it) / (n − 1), rounded. Equal scores share a
 * rating whatever order they arrive in; the highest score is 99.
 */
export function rsRatings(scores: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  const n = scores.size;
  if (n === 0) return out;
  if (n === 1) {
    for (const t of scores.keys()) out.set(t, 99);
    return out;
  }
  const sorted = [...scores.values()].sort((a, b) => a - b);
  for (const [t, s] of scores) {
    // First index whose score is >= s = how many are strictly below.
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < s) lo = mid + 1;
      else hi = mid;
    }
    out.set(t, Math.round(1 + (lo / (n - 1)) * 98));
  }
  return out;
}

/** The nightly full-market result, stored once (rs_market/latest) and read by the on-demand paths. */
export interface RsMarketSnapshot {
  asOf: string;
  anchors: string[];
  sessions: string[];
  computedAt: string;
  /** ticker → [score, rating, close at each anchor (newest first)] for every stock in the distribution. */
  entries: Record<string, RsMarketEntry>;
}

/** [score, rating, c0, c63, c126, c189, c252]. */
export type RsMarketEntry = [number, number, ...number[]];

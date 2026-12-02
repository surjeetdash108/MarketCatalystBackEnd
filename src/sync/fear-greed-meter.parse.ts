/**
 * Reads the stock Fear & Greed numbers out of feargreedmeter.com's home page.
 *
 * The site is a Next.js app: the page carries its data as JSON in
 * `<script id="__NEXT_DATA__">`, at `props.pageProps.data.fgi`. There is no
 * published API or terms page, so everything here is defensive — a field that is
 * missing, renamed, out of range or stale makes the parse FAIL (throw); it never
 * returns a guessed or partial reading.
 */

/** Longest the site's own `last_update` may lag before the reading is rejected (a long weekend fits). */
export const MAX_SOURCE_AGE_MS = 4 * 86_400_000;

export interface MeterReading {
  /** 0–100 now. */
  value: number;
  previousClose: number;
  oneWeekAgo: number;
  oneMonthAgo: number;
  oneYearAgo: number;
  /** The session date the site gives for `value` (YYYY-MM-DD). */
  asOfDate: string;
  /** When the site last refreshed the number (ISO, as the site wrote it). */
  sourceUpdatedAt: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function score(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) {
    throw new Error(`fgi.latest.${key} is not a 0-100 number: ${JSON.stringify(v)}`);
  }
  return Math.round(v);
}

export function extractNextData(html: string): unknown {
  const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error("__NEXT_DATA__ not found (page layout changed or request was blocked)");
  try {
    return JSON.parse(m[1]);
  } catch {
    throw new Error("__NEXT_DATA__ is not valid JSON");
  }
}

export function parseMeterReading(html: string, now: number = Date.now()): MeterReading {
  const next = extractNextData(html) as {
    props?: { pageProps?: { data?: { fgi?: { latest?: unknown; last_update?: unknown } } } };
  };
  const fgi = next.props?.pageProps?.data?.fgi;
  const latest = fgi?.latest as Record<string, unknown> | undefined;
  if (!latest || typeof latest !== "object") throw new Error("fgi.latest missing");

  const asOfDate = latest.date;
  if (typeof asOfDate !== "string" || !ISO_DATE.test(asOfDate)) {
    throw new Error(`fgi.latest.date is not YYYY-MM-DD: ${JSON.stringify(asOfDate)}`);
  }
  const sourceUpdatedAt = fgi?.last_update;
  // The site writes no timezone; read it as UTC (the error is hours, the limit is days).
  const updatedMs =
    typeof sourceUpdatedAt === "string"
      ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(sourceUpdatedAt) ? sourceUpdatedAt : `${sourceUpdatedAt}Z`)
      : NaN;
  if (typeof sourceUpdatedAt !== "string" || !Number.isFinite(updatedMs)) {
    throw new Error(`fgi.last_update is not a timestamp: ${JSON.stringify(sourceUpdatedAt)}`);
  }
  if (now - updatedMs > MAX_SOURCE_AGE_MS) {
    throw new Error(`source is stale: last_update ${sourceUpdatedAt}`);
  }
  // The reading's own session must be about as recent as the refresh stamp says.
  if (now - Date.parse(`${asOfDate}T00:00:00Z`) > MAX_SOURCE_AGE_MS + 86_400_000) {
    throw new Error(`source is stale: fgi.latest.date ${asOfDate}`);
  }

  return {
    value: score(latest, "now"),
    previousClose: score(latest, "previous_close"),
    oneWeekAgo: score(latest, "one_week_ago"),
    oneMonthAgo: score(latest, "one_month_ago"),
    oneYearAgo: score(latest, "one_year_ago"),
    asOfDate,
    sourceUpdatedAt,
  };
}

/**
 * True when the stored `fear_greed` doc already holds exactly this reading, so the
 * job can skip the write. Compares what the card shows: the value, its session date
 * and the four past readings. Never compares `sourceUpdatedAt` (the site restamps it
 * on every refresh, changed number or not), `updatedAt` or `ourValue`. A doc that was
 * not written by this scrape (the old computed index, or nothing) always counts as
 * changed.
 */
export function isUnchangedReading(stored: Record<string, unknown> | null | undefined, r: MeterReading): boolean {
  if (!stored || stored.method !== "scraped" || stored.source !== "feargreedmeter.com") return false;
  const past = stored.past as Record<string, unknown> | undefined;
  if (!past || typeof past !== "object") return false;
  return (
    stored.value === r.value &&
    stored.asOfDate === r.asOfDate &&
    past.previousClose === r.previousClose &&
    past.oneWeekAgo === r.oneWeekAgo &&
    past.oneMonthAgo === r.oneMonthAgo &&
    past.oneYearAgo === r.oneYearAgo
  );
}

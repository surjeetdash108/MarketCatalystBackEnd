/**
 * Detects a stored bar series that mixes two split bases.
 *
 * `stock_bars` docs are extended, not rebuilt: a refresh keeps every bar older
 * than its 7-day window as stored and only replaces the recent week. Polygon
 * returns split-adjusted prices, so when a split executes AFTER the old bars
 * were stored, the new week arrives on the new basis and the kept bars stay on
 * the old one. SNDK (1-for-8 on 20 Nov 2026): 835.06 on 6 Nov, then 110.81 on
 * 9 Nov, a 7.5x "crash" in the middle of the chart, with the y-axis stretched
 * to $2,000+ and every moving average and RSI built across the seam.
 *
 * The break sits where the refresh window starts, not on the split's date, so
 * it is found by its size: an adjacent close-to-close jump that matches a known
 * split ratio. No stock genuinely moves 8x overnight, so a match is a basis
 * break, not a price move.
 */
export interface SplitLike {
  splitFrom: number;
  splitTo: number;
  executionDate?: string;
}

export interface CloseBar {
  c: number;
}

/** Cheap precheck: any adjacent closes that differ by 1.6x or more (up or down). */
export function hasBigJump(bars: readonly CloseBar[], min = 1.6): boolean {
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1].c;
    const b = bars[i].c;
    if (!(a > 0) || !(b > 0)) continue;
    const q = a / b;
    if (q >= min || q <= 1 / min) return true;
  }
  return false;
}

/**
 * True when some adjacent pair of closes breaks by about a known split ratio
 * (within 30% either way, which leaves room for a normal day's move on top of
 * the split). A forward split of N:1 shows as ~N going into the new basis; a
 * reverse split as ~1/N.
 */
export function hasSplitBreak(bars: readonly CloseBar[], splits: readonly SplitLike[]): boolean {
  const ratios = splits
    .map((s) => (s.splitFrom > 0 && s.splitTo > 0 ? s.splitTo / s.splitFrom : NaN))
    .filter((r) => Number.isFinite(r) && Math.abs(r - 1) > 0.05);
  if (ratios.length === 0) return false;
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1].c;
    const b = bars[i].c;
    if (!(a > 0) || !(b > 0)) continue;
    const q = a / b;
    if (ratios.some((r) => q / r >= 0.7 && q / r <= 1.3)) return true;
  }
  return false;
}

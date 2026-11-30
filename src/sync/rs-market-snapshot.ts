import type { Firestore } from "firebase-admin/firestore";
import type { RsMarketEntry, RsMarketSnapshot } from "./rs-calc";

/**
 * Where the nightly full-market RS result lives. One document: the payload is
 * a JSON string so ~6,000 tickers cost one write and one index entry, not a
 * field (and two index entries) per ticker.
 */
export const RS_MARKET_COLLECTION = "rs_market";
export const RS_MARKET_DOC = "latest";

export function serializeRsMarketSnapshot(
  s: RsMarketSnapshot,
): Record<string, unknown> {
  return {
    asOf: s.asOf,
    anchors: s.anchors,
    computedAt: s.computedAt,
    count: Object.keys(s.entries).length,
    payload: JSON.stringify({ sessions: s.sessions, entries: s.entries }),
  };
}

export function parseRsMarketSnapshot(
  data: Record<string, unknown> | undefined | null,
): RsMarketSnapshot | null {
  if (
    !data ||
    typeof data.payload !== "string" ||
    typeof data.asOf !== "string"
  )
    return null;
  try {
    const p = JSON.parse(data.payload) as {
      sessions?: unknown;
      entries?: unknown;
    };
    if (
      !Array.isArray(p.sessions) ||
      !p.entries ||
      typeof p.entries !== "object"
    )
      return null;
    return {
      asOf: data.asOf,
      anchors: Array.isArray(data.anchors) ? (data.anchors as string[]) : [],
      sessions: p.sessions as string[],
      computedAt: typeof data.computedAt === "string" ? data.computedAt : "",
      entries: p.entries as Record<string, RsMarketEntry>,
    };
  } catch {
    return null;
  }
}

export async function loadRsMarketSnapshot(
  firestore: Firestore,
): Promise<RsMarketSnapshot | null> {
  const snap = await firestore
    .collection(RS_MARKET_COLLECTION)
    .doc(RS_MARKET_DOC)
    .get();
  return snap.exists ? parseRsMarketSnapshot(snap.data()) : null;
}

import type { Firestore } from "firebase-admin/firestore";
import { BILLING_COLLECTIONS } from "./billing-events.service";
import { isTestRecord } from "./livemode";

/**
 * Removes Stripe test-mode billing records (livemode:false) — the staff
 * checkout preview's customers, subscriptions, payments, events, checkout
 * sessions, processed-event markers and promo redemptions. Live records (and
 * records without the field) are never touched.
 *
 * For each user whose subscription mirror is removed, the users-doc billing
 * projection is reset to "none" (no plan) so the purged plan doesn't linger there (a
 * staff account keeps full access through the staff allowlist regardless).
 *
 * Dry run by default: reports what it would delete and writes nothing.
 */
export const TEST_MODE_COLLECTIONS = [
  BILLING_COLLECTIONS.subscriptions,
  BILLING_COLLECTIONS.customers,
  BILLING_COLLECTIONS.payments,
  BILLING_COLLECTIONS.events,
  BILLING_COLLECTIONS.processed,
  BILLING_COLLECTIONS.checkouts,
  BILLING_COLLECTIONS.promoRedemptions,
] as const;

export interface PurgeResult {
  dryRun: boolean;
  /** collection → doc ids that are (or would be) deleted. */
  deleted: Record<string, string[]>;
  /** users whose billing projection is (or would be) reset to no plan. */
  usersReset: string[];
}

export const RESET_PROJECTION = {
  currentPlan: "none",
  subscriptionStatus: null,
  subscriptionInterval: null,
  subscriptionStartDate: null,
  subscriptionExpiryDate: null,
  cancelAtPeriodEnd: false,
  pastDueSince: null,
};

export async function purgeTestModeBilling(
  db: Firestore,
  opts: { dryRun: boolean },
): Promise<PurgeResult> {
  const deleted: Record<string, string[]> = {};
  for (const col of TEST_MODE_COLLECTIONS) {
    const snap = await db.collection(col).get();
    deleted[col] = snap.docs
      .filter((d) => isTestRecord(d.data()))
      .map((d) => d.id);
  }
  // Only existing users docs, and only the projection fields (update = field
  // mask; never a whole-doc replace).
  const usersReset: string[] = [];
  for (const uid of deleted[BILLING_COLLECTIONS.subscriptions])
    if ((await db.collection("users").doc(uid).get()).exists)
      usersReset.push(uid);
  if (!opts.dryRun) {
    const refs = [
      ...Object.entries(deleted).flatMap(([col, ids]) =>
        ids.map((id) => ({
          kind: "delete" as const,
          ref: db.collection(col).doc(id),
        })),
      ),
      ...usersReset.map((uid) => ({
        kind: "reset" as const,
        ref: db.collection("users").doc(uid),
      })),
    ];
    // Firestore commits at most 500 writes at a time.
    for (let i = 0; i < refs.length; i += 400) {
      const batch = db.batch();
      for (const w of refs.slice(i, i + 400)) {
        if (w.kind === "delete") batch.delete(w.ref);
        else batch.update(w.ref, RESET_PROJECTION);
      }
      await batch.commit();
    }
  }
  return { dryRun: opts.dryRun, deleted, usersReset };
}

/** Read/write of a user's custom claims (null = no sign-in account for that uid). */
export interface PlanClaimStore {
  get(uid: string): Promise<Record<string, unknown> | null>;
  set(uid: string, claims: Record<string, unknown>): Promise<void>;
}

export interface PlanClaimResult {
  dryRun: boolean;
  /** Plan claim set (or would be set) to "none". */
  reset: string[];
  /** Already "none" or no plan claim: nothing to do. */
  unchanged: string[];
  /** No sign-in account for the uid. */
  missing: string[];
}

/**
 * Sets the `plan` custom claim to "none" for each purged subscriber, keeping
 * every other claim (staff, admin…). Without this a purged user keeps a stale
 * "pro"/"elite" claim, and firestore.rules (planAtLeast) would keep granting
 * direct reads until their next billing event. Dry run writes nothing.
 */
export async function resetPlanClaims(
  store: PlanClaimStore,
  uids: string[],
  opts: { dryRun: boolean },
): Promise<PlanClaimResult> {
  const out: PlanClaimResult = {
    dryRun: opts.dryRun,
    reset: [],
    unchanged: [],
    missing: [],
  };
  for (const uid of uids) {
    const claims = await store.get(uid);
    if (!claims) {
      out.missing.push(uid);
      continue;
    }
    if (claims.plan === undefined || claims.plan === NO_PLAN_CLAIM) {
      out.unchanged.push(uid);
      continue;
    }
    if (!opts.dryRun) await store.set(uid, { ...claims, plan: NO_PLAN_CLAIM });
    out.reset.push(uid);
  }
  return out;
}

/** plans.registry NO_PLAN_ID; the value firestore.rules treats as "no plan". */
const NO_PLAN_CLAIM = "none";

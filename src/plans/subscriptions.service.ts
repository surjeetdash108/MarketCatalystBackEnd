import { Injectable, Optional } from "@nestjs/common";
import { AppClock } from "../common/app-clock";
import { freeDaysLeft, freeWindowEnd } from "../common/et-calendar";
import { FirebaseAdminService } from "../common/firebase-admin.provider";
import { PlansService } from "./plans.service";
import { emailHash } from "../billing/retention/email-normalise";
import {
  DEFAULT_PLAN_ID,
  ENTITLEMENT_KEYS,
  PAST_DUE_GRACE_DAYS,
  type BillingInterval,
  type EntitlementKey,
  type SubscriptionStatus,
  INTRO_DAYS,
  INTRO_GROUPS,
  FREE_TRIAL_GROUPS,
  INTRO_PLAN_ID,
  keysForGroups,
} from "./plans.registry";

/**
 * A user's effective subscription and entitlements.
 *
 * Source of truth: `subscriptions/{uid}`, the backend-only mirror written by
 * the billing event handler (and the launch-trial grant). Plan fields on the
 * user document are a display projection and are never trusted here.
 *
 * The stored status is intent; the dates decide:
 *   ACTIVE     entitled until currentPeriodEnd + a renewal leeway (a renewal
 *              event can arrive a little after the period boundary)
 *   TRIALING   entitled until currentPeriodEnd, exactly
 *   PAST_DUE   entitled for PAST_DUE_GRACE_DAYS after the failed payment
 *   otherwise  no plan (NO_PLAN_ID): sign-in, account, Manage Plan, checkout only
 */

/** How long after period end an ACTIVE mirror is still honoured, waiting for the renewal event. */
export const RENEWAL_LEEWAY_MS = 2 * 86_400_000;
/** How long after a trial's end it is still honoured, waiting for the "now paid" event. */
export const TRIAL_CONVERSION_GRACE_MS = 3_600_000;
const DAY = 86_400_000;

export interface SubscriptionMirror {
  uid: string;
  planId: string;
  interval?: BillingInterval | null;
  status: SubscriptionStatus;
  currentPeriodStart?: string | null;
  currentPeriodEnd?: string | null;
  cancelAtPeriodEnd?: boolean;
  pastDueSince?: string | null;
  startedAt?: string | null;
  source?: "provider" | "launch_trial";
  /** false while the subscription has never been active (an unpaid checkout); older records lack it. */
  everLive?: boolean;
}

export interface EffectiveSubscription {
  userId: string;
  planId: string;
  planName: string;
  /** Status after applying dates and grace, which may differ from the stored one. */
  status: SubscriptionStatus;
  storedStatus: SubscriptionStatus | null;
  interval: BillingInterval | null;
  startDate: string | null;
  expiryDate: string | null;
  cancelAtPeriodEnd: boolean;
  /** True when a stored ACTIVE/TRIALING/PAST_DUE was downgraded here by its dates. */
  expiredSinceLastWrite: boolean;
  daysRemaining: number | null;
  inGrace: boolean;
  graceEndsAt: string | null;
  entitled: boolean;
  entitlements: Record<EntitlementKey, boolean>;
}

@Injectable()
export class SubscriptionsService {
  private readonly clock: AppClock;

  constructor(
    private readonly firebase: FirebaseAdminService,
    private readonly plans: PlansService,
    @Optional() clock?: AppClock,
  ) {
    this.clock = clock ?? new AppClock();
  }

  async forUser(userId: string): Promise<EffectiveSubscription> {
    const [mirrorSnap, userSnap] = await Promise.all([
      this.firebase.firestore.collection("subscriptions").doc(userId).get(),
      this.firebase.firestore.collection("users").doc(userId).get(),
    ]);
    const uData = (userSnap.data() ?? {}) as Record<string, unknown>;
    try {
      const authUser = await this.firebase.auth.getUser(userId);
      if (authUser.email && !uData.email) uData.email = authUser.email;
      if (typeof authUser.emailVerified === "boolean") {
        uData.emailVerified = authUser.emailVerified;
      }
      if (authUser.metadata?.creationTime && !uData.createdAt && !uData.accountCreatedAt) {
        uData.accountCreatedAt = new Date(authUser.metadata.creationTime).toISOString();
      }
    } catch {
      /* ignore */
    }
    // Every email that ever created an account is remembered (hashed), so the
    // 7-day intro counts from the FIRST account with that email — deleting the
    // account and signing up again doesn't give another free week.
    const firstMs = await this.firstAccountMs(userId, uData);
    if (firstMs != null) uData.introStartedAt = firstMs;
    return this.resolve(
      userId,
      uData,
      (mirrorSnap.exists
        ? mirrorSnap.data()
        : null) as SubscriptionMirror | null,
    );
  }

  /**
   * When this person's free window starts: the first account ever made with
   * their email (signup_claims), else this account's creation time. Null when
   * neither is known. The 7-day intro and the checkout trial share this start.
   */
  async accountStartMs(userId: string): Promise<number | null> {
    const uData = ((await this.firebase.firestore.collection("users").doc(userId).get()).data() ?? {}) as Record<string, unknown>;
    try {
      const authUser = await this.firebase.auth.getUser(userId);
      if (authUser.email && !uData.email) uData.email = authUser.email;
      if (authUser.metadata?.creationTime && !uData.createdAt && !uData.accountCreatedAt) {
        uData.accountCreatedAt = new Date(authUser.metadata.creationTime).toISOString();
      }
    } catch {
      /* ignore */
    }
    const created = createdMsOf(uData);
    const first = await this.firstAccountMs(userId, uData);
    const known = [created, first ?? NaN].filter((n) => Number.isFinite(n));
    return known.length ? Math.min(...known) : null;
  }

  /**
   * The person behind an account, for "once per person" decisions (lifecycle
   * emails): the hashed-email key and the first account ever made with that
   * email (signup_claims, written here if missing). `isFirst` is true for that
   * first account — a deleted-and-recreated account is not. Null without an email.
   */
  async personOf(
    userId: string,
  ): Promise<{ emailKey: string; firstUid: string; isFirst: boolean } | null> {
    const uData = ((await this.firebase.firestore.collection("users").doc(userId).get()).data() ?? {}) as Record<string, unknown>;
    try {
      const authUser = await this.firebase.auth.getUser(userId);
      if (authUser.email) uData.email = authUser.email;
      if (authUser.metadata?.creationTime && !uData.createdAt && !uData.accountCreatedAt) {
        uData.accountCreatedAt = new Date(authUser.metadata.creationTime).toISOString();
      }
    } catch {
      /* ignore */
    }
    const email = typeof uData.email === "string" ? uData.email : null;
    if (!email) return null;
    await this.firstAccountMs(userId, uData); // makes sure the claim exists
    const emailKey = emailHash(email);
    let firstUid = userId;
    try {
      const snap = await this.firebase.firestore.collection("signup_claims").doc(emailKey).get();
      const recorded = snap.exists
        ? (snap.data() as { firstUid?: unknown } | undefined)?.firstUid
        : null;
      if (typeof recorded === "string" && recorded) firstUid = recorded;
    } catch {
      /* unknown → treat this account as the first */
    }
    return { emailKey, firstUid, isFirst: firstUid === userId };
  }

  private readonly firstAccountCache = new Map<string, number>();

  /**
   * signup_claims/{sha256(normalised email)}: when the first account with this
   * email was created. Written once (create-if-absent); never deleted with an
   * account. Returns that time in ms, or null without an email/creation time.
   */
  private async firstAccountMs(
    uid: string,
    u: Record<string, unknown>,
  ): Promise<number | null> {
    const hit = this.firstAccountCache.get(uid);
    if (hit !== undefined) return hit;
    const email = typeof u.email === "string" ? u.email : null;
    const created = createdMsOf(u);
    if (!email || !Number.isFinite(created)) return null;
    const ref = this.firebase.firestore
      .collection("signup_claims")
      .doc(emailHash(email));
    let first = created;
    try {
      first = await this.firebase.firestore.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const prior = snap.exists ? Date.parse(String(snap.data()?.firstCreatedAt)) : NaN;
        if (Number.isFinite(prior) && prior <= created) return prior;
        tx.set(ref, {
          firstCreatedAt: new Date(created).toISOString(),
          firstUid: uid,
          claimedAt: new Date(this.clock.now()).toISOString(),
        });
        return created;
      });
    } catch {
      return null; // never block entitlements on this record
    }
    this.firstAccountCache.set(uid, first);
    return first;
  }

  /**
   * Pure resolution — the admin list resolves many users from one query.
   * `u` (the user document) contributes only admin-set per-user overrides.
   */
  async resolve(
    userId: string,
    u: Record<string, unknown>,
    mirror: SubscriptionMirror | null = null,
  ): Promise<EffectiveSubscription> {
    const now = this.clock.now();
    const storedStatus: SubscriptionStatus | null = mirror?.status ?? null;
    const end = mirror?.currentPeriodEnd
      ? Date.parse(mirror.currentPeriodEnd)
      : NaN;
    let entitled = false;
    let inGrace = false;
    let graceEndsAt: string | null = null;
    let lapsed = false;

    if (storedStatus === "ACTIVE") {
      entitled = Number.isNaN(end) || now <= end + RENEWAL_LEEWAY_MS;
      lapsed = !entitled;
    } else if (storedStatus === "TRIALING") {
      // A trial that turns into a paid plan stays open for TRIAL_CONVERSION_GRACE_MS
      // while the provider's "now active" event arrives (no "Choose a plan" flash).
      // A trial the customer cancelled ends at the exact trial end.
      const grace = mirror?.cancelAtPeriodEnd ? 0 : TRIAL_CONVERSION_GRACE_MS;
      entitled = !Number.isNaN(end) && now <= end + grace;
      lapsed = !entitled;
    } else if (storedStatus === "PAST_DUE") {
      const since = mirror?.pastDueSince
        ? Date.parse(mirror.pastDueSince)
        : NaN;
      const graceEnd = Number.isNaN(since)
        ? NaN
        : since + PAST_DUE_GRACE_DAYS * DAY;
      graceEndsAt = Number.isNaN(graceEnd)
        ? null
        : new Date(graceEnd).toISOString();
      entitled = !Number.isNaN(graceEnd) && now < graceEnd;
      inGrace = entitled;
      lapsed = !entitled;
    }

    const effectiveStatus: SubscriptionStatus = lapsed
      ? "EXPIRED"
      : (storedStatus ?? "NONE");
    // New account, never subscribed: INTRO_DAYS of the intro feature groups
    // (Market Catalyst), no card — then "Choose a plan".
    // An unpaid checkout (never active) doesn't count as having subscribed.
    const neverSubscribed =
      !mirror || mirror.status === "NONE" || mirror.everLive === false;
    if (neverSubscribed && !entitled) {
      let createdMs = createdMsOf(u);
      // The first account ever made with this email (signup_claims): a
      // deleted-and-recreated account doesn't restart the intro.
      const first = Number(u.introStartedAt);
      if (
        Number.isFinite(first) &&
        (!Number.isFinite(createdMs) || first < createdMs)
      )
        createdMs = first;
      // 7 Eastern calendar days counting the sign-up day (Nov 13 → Nov 19, 11:59:59 PM ET).
      const introEnd = Number.isFinite(createdMs)
        ? freeWindowEnd(createdMs, INTRO_DAYS)
        : NaN;
      // User must verify email (or Google sign-in) to receive 7-day free trial intro access
      const isVerified = u.emailVerified !== false;
      if (Number.isFinite(createdMs) && now < introEnd && isVerified) {
        const intro = new Set(keysForGroups(INTRO_GROUPS));
        return {
          userId,
          planId: INTRO_PLAN_ID,
          planName: "Market Catalyst intro",
          status: "INTRO",
          storedStatus: null,
          interval: null,
          startDate: new Date(createdMs).toISOString(),
          expiryDate: new Date(introEnd).toISOString(),
          cancelAtPeriodEnd: false,
          expiredSinceLastWrite: false,
          daysRemaining: Math.max(1, freeDaysLeft(introEnd, now)),
          inGrace: false,
          graceEndsAt: null,
          entitled: false,
          entitlements: Object.fromEntries(
            ENTITLEMENT_KEYS.map((k) => [k, intro.has(k)]),
          ) as Record<EntitlementKey, boolean>,
        };
      }
    }
    const planId = entitled && mirror?.planId ? mirror.planId : DEFAULT_PLAN_ID;
    const planEntitlements = await this.plans.entitlementsFor(planId);
    const plan = await this.plans.get(planId);

    // Admin-set per-user overrides (comped access, targeted revocation). The
    // user document is not client-writable for this field (firestore.rules).
    const overrides = (u.featureFlags ?? {}) as Record<string, boolean>;
    // A free trial opens every module, whichever plan was picked.
    const trialKeys =
      effectiveStatus === "TRIALING"
        ? new Set(keysForGroups(FREE_TRIAL_GROUPS))
        : null;
    const entitlements = Object.fromEntries(
      ENTITLEMENT_KEYS.map((k) => [
        k,
        typeof overrides[k] === "boolean"
          ? overrides[k]
          : trialKeys?.has(k) || planEntitlements[k],
      ]),
    ) as Record<EntitlementKey, boolean>;

    return {
      userId,
      planId,
      planName: plan?.name ?? planId,
      status: effectiveStatus,
      storedStatus,
      interval: mirror?.interval ?? null,
      startDate: mirror?.startedAt ?? mirror?.currentPeriodStart ?? null,
      expiryDate: mirror?.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: mirror?.cancelAtPeriodEnd === true,
      expiredSinceLastWrite: lapsed,
      daysRemaining: Number.isNaN(end) ? null : Math.ceil((end - now) / DAY),
      inGrace,
      graceEndsAt,
      entitled,
      entitlements,
    };
  }
}

/** An account's creation time (ms) from the user document or the Auth record; NaN when unknown. */
export function createdMsOf(u: Record<string, unknown>): number {
  let createdMs = NaN;
  const c = u.createdAt as unknown;
  if (c) {
    if (typeof (c as { toMillis?: () => number }).toMillis === "function") {
      createdMs = (c as { toMillis: () => number }).toMillis();
    } else if (typeof (c as { toDate?: () => Date }).toDate === "function") {
      createdMs = (c as { toDate: () => Date }).toDate().getTime();
    } else if (typeof c === "number") {
      createdMs = c;
    } else if (typeof c === "string") {
      createdMs = Date.parse(c);
    }
  }
  if (Number.isNaN(createdMs) && u.accountCreatedAt) {
    createdMs = Date.parse(String(u.accountCreatedAt));
  }
  return createdMs;
}

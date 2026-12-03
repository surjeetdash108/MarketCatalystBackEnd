import { randomInt } from "crypto";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { AppClock } from "../../common/app-clock";
import { FirebaseAdminService } from "../../common/firebase-admin.provider";
import { SubscriptionsService } from "../../plans/subscriptions.service";
import { CreditsService } from "../credits/credits.service";
import { emailHash } from "../retention/email-normalise";
import {
  BILLING_PROVIDER,
  type BillingProvider,
} from "../provider/billing-provider";

/**
 * Refer a friend.
 *
 *   - Only a member with an active plan (paid or trialing; Lifetime Elite)
 *     gets a referral code/link. The code is random (referral_codes/{CODE}),
 *     never derived from the uid.
 *   - A friend who signs up from the link is attributed to the referrer
 *     (referral_attributions/{friendUid}, first code wins) — only as a
 *     first-time customer, never with their own code. Typing the code at
 *     checkout attributes the same way.
 *   - The friend gets REFERRAL_FRIEND_CREDIT as Market Catalyst credits as
 *     soon as the code is attributed (credits/{uid}). Credits are only ever
 *     spent on a payment, so it works as money off the first purchase: the
 *     checkout uses them automatically ($39 plan − $25 credit = $14 today).
 *     Granted once per friend (credit_grants/referral-friend-{uid}).
 *   - When the friend's first real charge succeeds (above $0, not a free
 *     trial), the referrer gets REFERRAL_REWARD as account credit (Stripe
 *     customer balance) while they still have an active plan. Once per friend
 *     (referral_rewards/{friendUid}); the credit calls are idempotent.
 */
export const REFERRAL_REWARD = 2500;
export const REFERRAL_FRIEND_CREDIT = 2500;
/** @deprecated The friend gets credits at signup, used on the first payment. */
export const REFERRAL_FRIEND_DISCOUNT = REFERRAL_FRIEND_CREDIT;
export const REFERRAL_CURRENCY = "USD";
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type ReferralCodeResult =
  | {
      eligible: true;
      code: string;
      reward: number;
      /** Always 0: the friend gets friendCredit as credits, used at checkout. */
      friendDiscount: number;
      friendCredit: number;
      currency: string;
    }
  | { eligible: false; reason: "no_active_plan" };

export type RewardOutcome =
  | "credited"
  | "duplicate"
  | "no_referral"
  | "self_referral"
  | "referrer_inactive"
  | "referrer_no_billing_account";

export type ClaimOutcome =
  | "claimed"
  | "already_claimed"
  | "invalid"
  | "self_referral"
  | "not_first_time";

export const normaliseReferralCode = (code: string) =>
  String(code ?? "").trim().toUpperCase();

@Injectable()
export class ReferralService {
  private readonly logger = new Logger(ReferralService.name);

  constructor(
    private readonly firebase: FirebaseAdminService,
    private readonly subscriptions: SubscriptionsService,
    private readonly clock: AppClock,
    @Optional()
    @Inject(BILLING_PROVIDER)
    private readonly provider: BillingProvider | null = null,
    @Optional() private readonly credits: CreditsService | null = null,
  ) {}

  private get db() {
    return this.firebase.firestore;
  }

  /** Active plan = a paid or trialing plan that is currently entitled (Lifetime Elite included). */
  async referrerActive(uid: string): Promise<boolean> {
    const e = await this.subscriptions.forUser(uid);
    return e.entitled && (e.status === "ACTIVE" || e.status === "TRIALING");
  }

  /** The member's referral code, created on first request — only with an active plan. */
  async codeFor(uid: string): Promise<ReferralCodeResult> {
    if (!(await this.referrerActive(uid)))
      return { eligible: false, reason: "no_active_plan" };
    const existing = await this.db
      .collection("referral_codes")
      .where("uid", "==", uid)
      .limit(1)
      .get();
    let code = existing.empty ? null : String(existing.docs[0].id);
    for (let attempt = 0; !code && attempt < 5; attempt++) {
      const candidate =
        "MC-" +
        Array.from(
          { length: 8 },
          () => ALPHABET[randomInt(ALPHABET.length)],
        ).join("");
      const ref = this.db.collection("referral_codes").doc(candidate);
      const created = await this.db.runTransaction(async (tx) => {
        if ((await tx.get(ref)).exists) return false;
        tx.set(ref, { code: candidate, uid, createdAt: this.clock.nowIso() });
        return true;
      });
      if (created) code = candidate;
    }
    if (!code) throw new Error("could not allocate a referral code");
    return {
      eligible: true,
      code,
      reward: REFERRAL_REWARD,
      friendDiscount: 0,
      friendCredit: REFERRAL_FRIEND_CREDIT,
      currency: REFERRAL_CURRENCY,
    };
  }

  /** The referrer behind a code, or null. */
  async lookup(code: string): Promise<{ code: string; uid: string } | null> {
    const c = normaliseReferralCode(code);
    if (!/^MC-[A-Z0-9]{4,16}$/.test(c)) return null;
    const snap = await this.db.collection("referral_codes").doc(c).get();
    const uid = snap.exists
      ? (snap.data()?.uid as string | undefined)
      : undefined;
    return uid ? { code: c, uid } : null;
  }

  /**
   * Attribute a new user to whoever referred them (signup from the link, or
   * the code typed at checkout). First code wins; the same code again is fine.
   */
  async claim(
    friendUid: string,
    code: string,
    opts: { dryRun?: boolean } = {},
  ): Promise<ClaimOutcome> {
    const ref = await this.lookup(code);
    if (!ref) return "invalid";
    if (!friendUid || ref.uid === friendUid) return "self_referral";
    const attrRef = this.db.collection("referral_attributions").doc(friendUid);
    const prior = (await attrRef.get()).data();
    if (prior) return prior.code === ref.code ? "already_claimed" : "invalid";
    if (!(await this.firstTimeCustomer(friendUid))) return "not_first_time";
    if (opts.dryRun) return "claimed";
    const created = await this.db.runTransaction(async (tx) => {
      if ((await tx.get(attrRef)).exists) return false;
      tx.set(attrRef, {
        friendUid,
        referrerUid: ref.uid,
        code: ref.code,
        at: this.clock.nowIso(),
      });
      return true;
    });
    if (created) await this.ensureFriendCredit(friendUid);
    return created ? "claimed" : "already_claimed";
  }

  /** credit_grants key for the friend's signup credit (CreditsService.add idempotency). */
  static friendGrantKey(friendUid: string): string {
    return `referral-friend-${friendUid}`;
  }

  /**
   * Gives a referred friend their REFERRAL_FRIEND_CREDIT as Market Catalyst
   * credits, once. Only while they are still a first-time customer (the
   * credit is for the first purchase). Cheap for everyone else: one read
   * when there is no referral. Returns whether the friend has the credit.
   */
  async ensureFriendCredit(friendUid: string): Promise<boolean> {
    if (!this.credits || !friendUid) return false;
    const code = await this.attributedCode(friendUid);
    if (!code) return false;
    const key = ReferralService.friendGrantKey(friendUid);
    if ((await this.db.collection("credit_grants").doc(key).get()).exists)
      return true;
    const ref = await this.lookup(code);
    if (!ref || ref.uid === friendUid) return false;
    if (!(await this.firstTimeCustomer(friendUid))) return false;
    await this.credits.add(
      friendUid,
      REFERRAL_FRIEND_CREDIT,
      `Referral credit: joined with code ${ref.code}`,
      key,
    );
    return true;
  }

  /**
   * New customers only: never paid (under this or an earlier account with the
   * same email) and never had a subscription.
   */
  private async firstTimeCustomer(uid: string): Promise<boolean> {
    const [cust, sub] = await Promise.all([
      this.db.collection("customers").doc(uid).get(),
      this.db.collection("subscriptions").doc(uid).get(),
    ]);
    if (cust.data()?.firstPaidAt || sub.exists) return false;
    try {
      const email = (await this.firebase.auth.getUser(uid)).email;
      if (
        email &&
        (await this.db.collection("paid_emails").doc(emailHash(email)).get())
          .exists
      )
        return false;
    } catch {
      /* no auth record */
    }
    return true;
  }

  /**
   * For Settings > Plan: the code this account was referred with, and whether
   * it can still add one (no code yet, and a first-time customer). The same
   * rules as claim(), so the box only shows when a claim could succeed.
   */
  async claimStatus(
    uid: string,
  ): Promise<{ claimedCode: string | null; canClaim: boolean }> {
    const claimedCode = await this.attributedCode(uid);
    if (claimedCode) return { claimedCode, canClaim: false };
    return { claimedCode: null, canClaim: await this.firstTimeCustomer(uid) };
  }

  /** The code this user was referred with, if any. */
  async attributedCode(friendUid: string): Promise<string | null> {
    const d = (
      await this.db.collection("referral_attributions").doc(friendUid).get()
    ).data();
    return d?.code ? String(d.code) : null;
  }

  /** Credit a member's billing account; false when they have none (in this mode). */
  private async credit(
    uid: string,
    amount: number,
    description: string,
    idempotencyKey: string,
  ): Promise<boolean> {
    const c = (await this.db.collection("customers").doc(uid).get()).data();
    const sameMode =
      c?.livemode === undefined || c.livemode === this.provider?.livemode;
    if (!c?.customerId || !sameMode || !this.provider?.addCustomerCredit)
      return false;
    await this.provider.addCustomerCredit({
      customerId: String(c.customerId),
      amount,
      currency: REFERRAL_CURRENCY,
      description,
      idempotencyKey,
    });
    return true;
  }

  /**
   * Called by the event handler on the friend's first successful charge above
   * $0. Credits the friend and the referrer once each; safe to call again
   * (retried webhook). The referral comes from the attribution made at
   * signup, else from a code used at checkout.
   */
  async rewardForFirstPayment(
    friendUid: string,
    promoCode: string | null | undefined,
  ): Promise<RewardOutcome> {
    const code = (await this.attributedCode(friendUid)) ?? promoCode;
    if (!code) return "no_referral";
    const ref = await this.lookup(code);
    if (!ref) return "no_referral";
    if (ref.uid === friendUid) return "self_referral";
    const rewardRef = this.db.collection("referral_rewards").doc(friendUid);
    const prior = (await rewardRef.get()).data();
    if (prior && prior.status !== "pending") return "duplicate";
    const base = {
      friendUid,
      referrerUid: ref.uid,
      code: ref.code,
      amount: REFERRAL_REWARD,
      friendAmount: REFERRAL_FRIEND_CREDIT,
      currency: REFERRAL_CURRENCY,
      at: this.clock.nowIso(),
      ...(this.provider ? { livemode: this.provider.livemode } : {}),
    };
    // Claim first: a concurrent delivery of the same event sees "pending" and
    // repeats the same idempotent credit calls, never a second credit.
    await rewardRef.set({ ...base, status: "pending" });
    // The friend's credit is normally granted when the code is attributed and
    // spent on this payment; the same idempotent grant covers anyone who
    // missed it (never twice: same credit_grants key).
    let friendCredited = false;
    if (this.credits) {
      await this.credits.add(
        friendUid,
        REFERRAL_FRIEND_CREDIT,
        `Referral credit: joined with code ${ref.code}`,
        ReferralService.friendGrantKey(friendUid),
      );
      friendCredited = true;
    }
    let status: RewardOutcome;
    if (!(await this.referrerActive(ref.uid))) status = "referrer_inactive";
    else
      status = (await this.credit(
        ref.uid,
        REFERRAL_REWARD,
        `Referral credit: a friend subscribed with your code ${ref.code}`,
        `referral-${friendUid}`,
      ))
        ? "credited"
        : "referrer_no_billing_account";
    await rewardRef.set({
      ...base,
      status,
      friendStatus: friendCredited ? "credited" : "no_credits_service",
      creditedAt: this.clock.nowIso(),
    });
    this.logger.log(
      `referral for friend ${friendUid}: referrer ${status}, friend ${friendCredited ? "credited" : "not credited"}`,
    );
    return status;
  }
}

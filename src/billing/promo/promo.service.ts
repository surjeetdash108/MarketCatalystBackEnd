import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { randomInt } from "crypto";
import {
  REFERRAL_CURRENCY,
  REFERRAL_FRIEND_CREDIT,
  ReferralService,
} from "../referral/referral.service";
import { AppClock } from "../../common/app-clock";
import { FirebaseAdminService } from "../../common/firebase-admin.provider";
import {
  BILLING_INTERVALS,
  PLAN_DEFINITIONS,
  catalogPrice,
  isPaidPlanId,
  type BillingInterval,
} from "../../plans/plans.registry";
import {
  BILLING_PROVIDER,
  type BillingProvider,
} from "../provider/billing-provider";
import type {
  AppliedDiscount,
  DiscountDuration,
  PromoMirror,
} from "../provider/types";
import { emailHash } from "../retention/email-normalise";

/**
 * Promo codes — our own engine in backend-only collections (promo_codes,
 * promo_redemptions, promo_attempts). It is the authority for validation;
 * codes are mirrored to the provider (Stripe Coupon + Promotion Code) through
 * BillingProvider.syncPromotion so checkout can apply them there too.
 */

export interface PromoCode extends PromoMirror {
  timesRedeemed: number;
  active: boolean;
  kind: "standard" | "launch" | "referral";
  createdAt: string;
  createdBy: string | null;
  deactivatedAt: string | null;
}

export interface CreatePromoInput {
  code: string;
  percentOff?: number | null;
  amountOff?: number | null;
  duration: DiscountDuration;
  durationInMonths?: number | null;
  appliesToPlans?: string[];
  appliesToIntervals?: BillingInterval[];
  expiresAt?: string | null;
  maxRedemptions?: number | null;
  firstTimeOnly?: boolean;
  kind?: "standard" | "launch";
}

export type PromoRejection =
  | "not_found"
  | "inactive"
  | "expired"
  | "max_redemptions"
  | "wrong_plan"
  | "wrong_interval"
  | "not_first_time"
  | "not_paid_plan";

export type PromoValidation =
  | { ok: true; promo: PromoCode; discount: AppliedDiscount | null }
  | { ok: false; reason: PromoRejection };

/** The one message shown for every rejection, so codes cannot be probed. */
export const GENERIC_PROMO_ERROR = "This coupon is invalid";
export const PROMO_ATTEMPTS_PER_HOUR = 10;
const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,39}$/;

export function normaliseCode(code: string): string {
  return String(code ?? "")
    .trim()
    .toUpperCase();
}

/**
 * Generated promo codes: "MC" + the percent off + 4 random letters, nothing
 * else (MC10WXYZ, MC25ABCD, MC100QRST). One-time discounts (first payment
 * only), first-time customers only. Admins generate a fresh set whenever they
 * want new codes; the previous code for the same discount is retired.
 */
export const GENERATED_PROMO_PERCENTS = [10, 25, 50, 75, 90, 100] as const;
/** A–Z without I and O, so a code can't be misread as 1 or 0. */
export const PROMO_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
export const GENERATED_PROMO_RE = /^MC(\d{1,3})[A-Z]{4}$/;

export function generatedPromoCode(
  percentOff: number,
  random: (max: number) => number = randomInt,
): string {
  let letters = "";
  for (let i = 0; i < 4; i++)
    letters += PROMO_LETTERS[random(PROMO_LETTERS.length)];
  return `MC${percentOff}${letters}`;
}

@Injectable()
export class PromoService {
  private readonly logger = new Logger(PromoService.name);

  constructor(
    private readonly firebase: FirebaseAdminService,
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider | null,
    private readonly clock: AppClock,
    @Optional() private readonly referrals?: ReferralService,
  ) {}

  /**
   * A friend's referral code typed at checkout: no coupon; it attributes them
   * to the referrer, which gives the friend $25 of credits used at checkout
   * (the referrer is credited after the friend's first payment). First-time customers only, never the member's own code.
   */
  private async referralPromo(
    code: string,
    uid: string,
    attach: boolean,
  ): Promise<PromoValidation | null> {
    const ref = await this.referrals?.lookup(code);
    if (!ref) return null;
    if (!uid || ref.uid === uid) return { ok: false, reason: "not_found" };
    if (await this.isReturningCustomer(uid))
      return { ok: false, reason: "not_first_time" };
    // Only a checkout attaches the referrer; previewing the code changes nothing.
    const claim = await this.referrals.claim(uid, ref.code, {
      dryRun: !attach,
    });
    if (claim !== "claimed" && claim !== "already_claimed")
      return {
        ok: false,
        reason: claim === "not_first_time" ? "not_first_time" : "not_found",
      };
    const promo: PromoCode = {
      id: `referral_${ref.code}`,
      code: ref.code,
      percentOff: null,
      amountOff: 0,
      currency: REFERRAL_CURRENCY,
      duration: "once",
      durationInMonths: null,
      appliesToPlans: [],
      appliesToIntervals: [],
      expiresAt: null,
      maxRedemptions: null,
      timesRedeemed: 0,
      firstTimeOnly: true,
      active: true,
      kind: "referral",
      createdAt: this.clock.nowIso(),
      createdBy: "referral_program",
      deactivatedAt: null,
    };
    return { ok: true, promo, discount: null };
  }

  private get col() {
    return this.firebase.firestore.collection("promo_codes");
  }

  // ── admin ─────────────────────────────────────────────────────────────

  async create(
    input: CreatePromoInput,
    createdBy: string | null,
  ): Promise<PromoCode> {
    const code = normaliseCode(input.code);
    if (!CODE_RE.test(code))
      throw new BadRequestException("code: 3–40 characters, A–Z, 0–9, - or _");
    const percentOff = input.percentOff ?? null;
    const amountOff = input.amountOff ?? null;
    if ((percentOff == null) === (amountOff == null))
      throw new BadRequestException(
        "set exactly one of percentOff or amountOff",
      );
    if (
      percentOff != null &&
      !(Number.isInteger(percentOff) && percentOff >= 1 && percentOff <= 100)
    )
      throw new BadRequestException("percentOff: whole number 1–100");
    if (amountOff != null && !(Number.isInteger(amountOff) && amountOff > 0))
      throw new BadRequestException(
        "amountOff: positive whole number of cents",
      );
    if (!["once", "repeating", "forever"].includes(input.duration))
      throw new BadRequestException("duration: once | repeating | forever");
    const months =
      input.duration === "repeating" ? (input.durationInMonths ?? null) : null;
    if (
      input.duration === "repeating" &&
      !(Number.isInteger(months) && months >= 1 && months <= 36)
    )
      throw new BadRequestException("durationInMonths: 1–36 for repeating");
    const plans = [...new Set(input.appliesToPlans ?? [])];
    for (const p of plans)
      if (!isPaidPlanId(p))
        throw new BadRequestException(`appliesToPlans: unknown paid plan ${p}`);
    const intervals = [...new Set(input.appliesToIntervals ?? [])];
    for (const i of intervals)
      if (!BILLING_INTERVALS.includes(i))
        throw new BadRequestException(
          `appliesToIntervals: unknown interval ${i}`,
        );
    if (input.expiresAt && Number.isNaN(Date.parse(input.expiresAt)))
      throw new BadRequestException("expiresAt: ISO date");
    if (
      input.maxRedemptions != null &&
      !(Number.isInteger(input.maxRedemptions) && input.maxRedemptions >= 1)
    )
      throw new BadRequestException("maxRedemptions: positive whole number");

    const existing = await this.col.where("code", "==", code).limit(1).get();
    if (!existing.empty)
      throw new ConflictException(`code ${code} already exists`);

    const promo: PromoCode = {
      id: `promo_${code.toLowerCase().replace(/[^a-z0-9]/g, "_")}_${this.clock.now().toString(36)}`,
      code,
      percentOff,
      amountOff,
      currency: "USD",
      duration: input.duration,
      durationInMonths: months,
      appliesToPlans: plans,
      appliesToIntervals: intervals,
      expiresAt: input.expiresAt
        ? new Date(input.expiresAt).toISOString()
        : null,
      maxRedemptions: input.maxRedemptions ?? null,
      firstTimeOnly: input.firstTimeOnly === true,
      timesRedeemed: 0,
      active: true,
      kind: input.kind ?? "standard",
      createdAt: this.clock.nowIso(),
      createdBy,
      deactivatedAt: null,
      providerRefs: {},
    };
    if (this.provider) {
      try {
        promo.providerRefs = await this.provider.syncPromotion(promo);
      } catch (err) {
        this.logger.warn(
          `promo ${code} not mirrored to ${this.provider.name}: ${(err as Error).message}`,
        );
      }
    }
    await this.col
      .doc(promo.id)
      .set(JSON.parse(JSON.stringify(promo)) as Record<string, unknown>);
    return promo;
  }

  /**
   * New generated codes, one per percent (see generatedPromoCode). With
   * retirePrevious, the earlier active "MC…" percent codes for the same
   * discount are deactivated after the new one exists, so there is no gap.
   */
  async generate(
    percents: number[],
    opts: { retirePrevious: boolean },
    createdBy: string | null,
    random: (max: number) => number = randomInt,
  ): Promise<{ created: PromoCode[]; retired: string[] }> {
    const list = [...new Set(percents)];
    if (!list.length || list.length > 10)
      throw new BadRequestException("percents: 1–10 values");
    for (const p of list)
      if (!(Number.isInteger(p) && p >= 1 && p <= 100))
        throw new BadRequestException("percents: whole numbers 1–100");
    const created: PromoCode[] = [];
    const retired: string[] = [];
    for (const pct of list) {
      let promo: PromoCode | null = null;
      for (let attempt = 0; !promo; attempt++) {
        try {
          promo = await this.create(
            {
              code: generatedPromoCode(pct, random),
              percentOff: pct,
              duration: "once",
              firstTimeOnly: true,
            },
            createdBy,
          );
        } catch (err) {
          // Same letters drawn twice: draw again (a handful of tries is plenty).
          if (!(err instanceof ConflictException) || attempt >= 9) throw err;
        }
      }
      created.push(promo);
      if (!opts.retirePrevious) continue;
      for (const old of await this.list())
        if (
          old.id !== promo.id &&
          old.active &&
          old.kind === "standard" &&
          old.code.startsWith("MC") &&
          old.percentOff === pct &&
          old.amountOff == null
        ) {
          await this.deactivate(old.id);
          retired.push(old.code);
        }
    }
    return { created, retired };
  }

  async deactivate(id: string): Promise<PromoCode> {
    const ref = this.col.doc(id);
    const snap = await ref.get();
    if (!snap.exists) throw new NotFoundException("promo not found");
    const promo = snap.data() as PromoCode;
    if (!promo.active) return promo;
    const updated = {
      ...promo,
      active: false,
      deactivatedAt: this.clock.nowIso(),
    };
    await ref.set(updated);
    if (this.provider)
      await this.provider.deactivatePromotion(updated).catch(() => undefined);
    return updated;
  }

  /**
   * Removes a code for good. Only a code nobody has used: a used code stays
   * (deactivate it instead) so subscribers' billing history keeps its promo.
   */
  async remove(id: string): Promise<{ deleted: string }> {
    const ref = this.col.doc(id);
    const snap = await ref.get();
    if (!snap.exists) throw new NotFoundException("promo not found");
    const promo = snap.data() as PromoCode;
    if (promo.timesRedeemed > 0 || (await this.redemptions(id)).length > 0)
      throw new ConflictException({
        statusCode: 409,
        code: "promo_used",
        message:
          "This code has been used, so it can't be deleted. Deactivate it instead.",
      });
    if (this.provider && promo.active)
      await this.provider.deactivatePromotion(promo).catch(() => undefined);
    await ref.delete();
    return { deleted: promo.code };
  }

  async list(): Promise<PromoCode[]> {
    const snap = await this.col.get();
    return snap.docs
      .map((d) => d.data() as PromoCode)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async get(id: string): Promise<PromoCode | null> {
    const snap = await this.col.doc(id).get();
    return snap.exists ? (snap.data() as PromoCode) : null;
  }

  async redemptions(id: string): Promise<Array<Record<string, unknown>>> {
    const snap = await this.firebase.firestore
      .collection("promo_redemptions")
      .where("promoId", "==", id)
      .get();
    return snap.docs
      .map((d) => d.data())
      .sort((a, b) => String(b.redeemedAt).localeCompare(String(a.redeemedAt)));
  }

  // ── validation ────────────────────────────────────────────────────────

  async findByCode(code: string): Promise<PromoCode | null> {
    const normalised = normaliseCode(code);
    const snap = await this.col.where("code", "==", normalised).limit(1).get();
    if (!snap.empty) return snap.docs[0].data() as PromoCode;

    return null;
  }

  private async isReturningCustomer(uid: string): Promise<boolean> {
    const c = (
      await this.firebase.firestore.collection("customers").doc(uid).get()
    ).data();
    if (c?.firstPaidAt) return true;
    // Paid before under another account with the same email (deleted and signed up again).
    try {
      const email = (await this.firebase.auth.getUser(uid)).email;
      if (
        email &&
        (
          await this.firebase.firestore
            .collection("paid_emails")
            .doc(emailHash(email))
            .get()
        ).exists
      )
        return true;
    } catch {
      /* no auth record: fall through to the payment rows */
    }
    const paid = await this.firebase.firestore
      .collection("payments")
      .where("userId", "==", uid)
      .where("paymentStatus", "==", "SUCCESS")
      .limit(1)
      .get();
    return !paid.empty;
  }

  async validate(input: {
    code: string;
    uid: string;
    planId: string;
    interval: BillingInterval;
    /** True only at checkout: a referral code then attaches the referrer. */
    attach?: boolean;
  }): Promise<PromoValidation> {
    if (!isPaidPlanId(input.planId))
      return { ok: false, reason: "not_paid_plan" };
    const referral = await this.referralPromo(
      input.code,
      input.uid,
      input.attach === true,
    );
    if (referral) return referral;
    const promo = await this.findByCode(input.code);
    if (!promo) return { ok: false, reason: "not_found" };
    if (!promo.active) return { ok: false, reason: "inactive" };
    if (promo.expiresAt && Date.parse(promo.expiresAt) <= this.clock.now())
      return { ok: false, reason: "expired" };
    if (
      promo.maxRedemptions != null &&
      promo.timesRedeemed +
        (await this.openCheckoutsWith(promo.id, input.uid)) >=
        promo.maxRedemptions
    )
      return { ok: false, reason: "max_redemptions" };
    if (
      promo.appliesToPlans.length &&
      !promo.appliesToPlans.includes(input.planId)
    )
      return { ok: false, reason: "wrong_plan" };
    if (
      promo.appliesToIntervals.length &&
      !promo.appliesToIntervals.includes(input.interval)
    )
      return { ok: false, reason: "wrong_interval" };
    if (promo.firstTimeOnly && (await this.isReturningCustomer(input.uid)))
      return { ok: false, reason: "not_first_time" };
    return { ok: true, promo, discount: this.discountFor(promo) };
  }

  /**
   * Other people's unpaid checkouts (last 23 hours) that use this code: they
   * hold a place against maxRedemptions, so two people paying at the same time
   * can't both take the last one.
   */
  private async openCheckoutsWith(
    promoId: string,
    uid: string,
  ): Promise<number> {
    const since = this.clock.now() - 23 * 3_600_000;
    const snap = await this.firebase.firestore
      .collection("checkout_sessions")
      .where("promoId", "==", promoId)
      .get();
    return snap.docs
      .map((d) => d.data())
      .filter(
        (x) =>
          x.uid !== uid &&
          x.status !== "complete" &&
          x.status !== "expired" &&
          Date.parse(String(x.createdAt ?? "")) >= since,
      ).length;
  }

  discountFor(promo: PromoCode): AppliedDiscount {
    return {
      source: "promo",
      promoId: promo.id,
      code: promo.code,
      percentOff: promo.percentOff,
      amountOff: promo.amountOff,
      duration: promo.duration,
      durationInMonths: promo.durationInMonths,
    };
  }

  /** One attempt against the per-user and per-IP hourly budgets; 429 when exceeded. */
  async consumeAttempt(uid: string | null, ip: string | null): Promise<void> {
    // Signed out (signup): the IP budget only; with no IP, one shared bucket.
    const keys = [
      ...(uid ? [`uid:${uid}`] : []),
      ...(ip ? [`ip:${ip}`] : uid ? [] : ["ip:unknown"]),
    ];
    const now = this.clock.now();
    for (const key of keys) {
      const ref = this.firebase.firestore
        .collection("promo_attempts")
        .doc(key.replace(/[/.#[\]]/g, "_"));
      const allowed = await this.firebase.firestore.runTransaction(
        async (tx) => {
          const snap = await tx.get(ref);
          const d = snap.data() ?? {};
          const fresh =
            !d.windowStart || now - Number(d.windowStart) >= 3600_000;
          const count = fresh ? 1 : Number(d.count ?? 0) + 1;
          tx.set(ref, {
            key,
            windowStart: fresh ? now : Number(d.windowStart),
            count,
          });
          return count <= PROMO_ATTEMPTS_PER_HOUR;
        },
      );
      if (!allowed) {
        throw new HttpException(
          {
            statusCode: 429,
            code: "too_many_attempts",
            message: "Too many attempts. Try again later.",
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
  }

  /** Server-side preview for the signup/upgrade screen. One generic error for every rejection. */
  async preview(input: {
    code: string;
    /** null on the signup page (signed out): rate-limited by IP only. */
    uid: string | null;
    planId: string;
    interval: BillingInterval;
    ip: string | null;
  }) {
    await this.consumeAttempt(input.uid, input.ip);
    const v = await this.validate({ ...input, uid: input.uid ?? "" });
    if (v.ok === false) {
      this.logger.log(`promo preview rejected (${v.reason})`);
      throw new BadRequestException({
        statusCode: 400,
        code: "promo_invalid",
        message: GENERIC_PROMO_ERROR,
      });
    }
    const price = catalogPrice(input.planId, input.interval);
    const amount = price.amount;
    const discountAmount =
      v.promo.percentOff != null
        ? Math.round((amount * v.promo.percentOff) / 100)
        : Math.min(amount, v.promo.amountOff ?? 0);
    return {
      valid: true,
      code: v.promo.code,
      planId: input.planId,
      interval: input.interval,
      currency: "USD",
      amount,
      discountAmount,
      amountDueToday: amount - discountAmount,
      duration: v.promo.duration,
      durationInMonths: v.promo.durationInMonths,
      description: describePromo(v.promo),
    };
  }
}

export function describePromo(
  p: Pick<
    PromoCode,
    "percentOff" | "amountOff" | "duration" | "durationInMonths"
  > & { kind?: PromoCode["kind"] },
): string {
  if (p.kind === "referral")
    return `Referral: $${(REFERRAL_FRIEND_CREDIT / 100).toFixed(0)} off your first purchase, as credits used at checkout`;
  const what =
    p.percentOff != null
      ? `${p.percentOff}% off`
      : `$${((p.amountOff ?? 0) / 100).toFixed(2)} off`;
  if (p.duration === "forever") return `${what} every invoice`;
  if (p.duration === "once") return `${what} your first invoice`;
  return `${what} for ${p.durationInMonths} month${p.durationInMonths === 1 ? "" : "s"}`;
}

/** Known plan ids, for admin form options. */
export const PROMO_PLAN_OPTIONS = PLAN_DEFINITIONS.filter((p) =>
  isPaidPlanId(p.id),
).map((p) => p.id);

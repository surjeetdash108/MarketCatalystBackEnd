import {
  ConflictException,
  Optional,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { CurrentUser } from "../common/current-user.decorator";
import { FirebaseAdminService } from "../common/firebase-admin.provider";
import { FirebaseAuthGuard } from "../common/firebase-auth.guard";
import { Public } from "../common/public.decorator";
import {
  lowestPlanFor,
  ENTITLEMENTS,
  PLAN_DEFINITIONS,
} from "../plans/plans.registry";
import { SubscriptionsService } from "../plans/subscriptions.service";
import { BillingAccessService } from "./billing-access.service";
import { BillingEventsService } from "./billing-events.service";
import { BillingService } from "./billing.service";
import { ReferralClaimDto,
  ChangePlanDto,
  CheckoutDto,
  CheckoutPreviewDto,
  ContactDto,
  PlanTargetDto,
  PromoPreviewDto,
} from "./billing.dto";
import { RetentionService } from "./retention/retention.service";
import {
  REFERRAL_CURRENCY,
  REFERRAL_FRIEND_CREDIT,
  ReferralService,
} from "./referral/referral.service";
import { PromoService } from "./promo/promo.service";
import { AuthToken, type AuthTokenInfo } from "../common/auth-token";
import { StaffAccessService } from "../account/staff-access.service";
import {
  CheckoutPreviewInterceptor,
  inCheckoutPreview,
} from "./checkout-preview";

function clientIp(req: Request): string | null {
  const fwd = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")[0]
    .trim();
  return fwd || req.ip || null;
}

/** Self-service billing for the signed-in user. */
@Controller("api/billing")
@UseGuards(FirebaseAuthGuard)
@UseInterceptors(CheckoutPreviewInterceptor)
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly retention: RetentionService,
    private readonly firebase: FirebaseAdminService,
    private readonly staff: StaffAccessService,
    private readonly referrals: ReferralService,
  ) {}

  /** Refer a friend: the member's code — only with an active plan. */
  @Get("referral")
  referral(@CurrentUser() uid: string) {
    return this.referrals.codeFor(uid);
  }

  /**
   * Whether this account was referred, and whether it can still add a code
   * (Settings > Plan "Have a referral code?").
   */
  @Get("referral/status")
  referralStatus(@CurrentUser() uid: string) {
    return this.referrals.claimStatus(uid);
  }

  /**
   * A new user who signed up from a referral link: attribute them to the
   * referrer. The new user gets $25 of credits for their first purchase; the
   * referrer gets $25 credit after that first payment.
   */
  @Post("referral/claim")
  @HttpCode(200)
  async claimReferral(
    @CurrentUser() uid: string,
    @Body() body: ReferralClaimDto,
  ) {
    const outcome = await this.referrals.claim(uid, body.code);
    return {
      ok: outcome === "claimed" || outcome === "already_claimed",
      outcome,
    };
  }

  /**
   * Staff have full access and are never billed: no checkout, plan change or
   * retention — except in the staff checkout preview (CHECKOUT_PREVIEW on),
   * where staff run the real flow in Stripe test mode.
   */
  private async refuseStaff(token: AuthTokenInfo | undefined): Promise<void> {
    if (inCheckoutPreview()) return;
    if (await this.staff.isStaff(token)) {
      throw new ConflictException({
        statusCode: 409,
        code: "staff_access",
        message: "Staff accounts have full access and are never billed.",
      });
    }
  }

  private async email(uid: string): Promise<string | null> {
    try {
      return (await this.firebase.auth.getUser(uid)).email ?? null;
    } catch {
      return null;
    }
  }

  @Post("checkout")
  @HttpCode(200)
  async checkout(
    @CurrentUser() uid: string,
    @AuthToken() token: AuthTokenInfo | undefined,
    @Body() body: CheckoutDto,
    @Req() req: Request,
  ) {
    await this.refuseStaff(token);
    return this.billing.checkout(
      uid,
      await this.email(uid),
      body,
      clientIp(req),
    );
  }

  @Post("checkout/preview")
  @HttpCode(200)
  async checkoutPreview(
    @CurrentUser() uid: string,
    @AuthToken() token: AuthTokenInfo | undefined,
    @Body() body: CheckoutPreviewDto,
    @Req() req: Request,
  ) {
    await this.refuseStaff(token);
    // Funnel record for admin ("started checkout, didn't finish"); removed by
    // the event handler when the purchase completes.
    try {
      const email = await this.email(uid);
      const ref = this.firebase.firestore
        .collection("abandoned_checkouts")
        .doc(uid);
      const prev = (await ref.get()).data() ?? {};
      const now = new Date().toISOString();
      await ref.set(
        {
          uid,
          email,
          planId: body.planId,
          interval: body.interval,
          step: "Payment page",
          at: now,
          firstAt:
            (prev.firstAt as string | undefined) ??
            (prev.at as string | undefined) ??
            now,
          attempts: Number(prev.attempts ?? 0) + 1,
        },
        { merge: true },
      );
    } catch {
      /* non-blocking */
    }
    return this.billing.checkoutPreview(uid, clientIp(req), body);
  }

  @Get("checkout/:id")
  checkoutStatus(@CurrentUser() uid: string, @Param("id") id: string) {
    return this.billing.checkoutStatus(uid, id);
  }

  @Post("promo/preview")
  @HttpCode(200)
  promoPreview(
    @CurrentUser() uid: string,
    @Body() body: PromoPreviewDto,
    @Req() req: Request,
  ) {
    return this.billing.promoPreview(uid, clientIp(req), body);
  }

  @Post("change/preview")
  @HttpCode(200)
  async previewChange(
    @CurrentUser() uid: string,
    @AuthToken() token: AuthTokenInfo | undefined,
    @Body() body: PlanTargetDto,
  ) {
    await this.refuseStaff(token);
    return this.billing.previewChange(uid, body);
  }

  @Post("change")
  @HttpCode(200)
  async change(
    @CurrentUser() uid: string,
    @AuthToken() token: AuthTokenInfo | undefined,
    @Body() body: ChangePlanDto,
  ) {
    await this.refuseStaff(token);
    return this.billing.changePlan(uid, body);
  }

  @Post("change/keep")
  @HttpCode(200)
  keep(@CurrentUser() uid: string) {
    return this.billing.keepCurrentPlan(uid);
  }

  @Post("cancel")
  @HttpCode(200)
  cancel(@CurrentUser() uid: string) {
    return this.billing.cancel(uid);
  }

  @Post("resume")
  @HttpCode(200)
  resume(@CurrentUser() uid: string) {
    return this.billing.resume(uid);
  }

  @Get("retention")
  async retentionOffer(
    @CurrentUser() uid: string,
    @AuthToken() token: AuthTokenInfo | undefined,
  ) {
    if (await this.staff.isStaff(token))
      return { eligible: false, reason: "staff" };
    return this.retention.offerFor(uid);
  }

  @Post("retention/accept")
  @HttpCode(200)
  async acceptRetention(
    @CurrentUser() uid: string,
    @AuthToken() token: AuthTokenInfo | undefined,
  ) {
    await this.refuseStaff(token);
    return this.retention.accept(uid);
  }

  /** Use Market Catalyst credits on the next payment (opt-in). */
  @Post("credits/use-next")
  @HttpCode(200)
  useCredits(@CurrentUser() uid: string) {
    return this.billing.useCreditsOnNextPayment(uid);
  }

  @Get("contact")
  contact(@CurrentUser() uid: string) {
    return this.billing.contact(uid);
  }

  @Post("contact")
  @HttpCode(200)
  updateContact(@CurrentUser() uid: string, @Body() body: ContactDto) {
    return this.billing.updateContact(uid, body);
  }

  @Get("summary")
  summary(@CurrentUser() uid: string, @AuthToken() token?: AuthTokenInfo) {
    return this.billing.summary(uid);
  }

  @Get("invoices")
  async invoices(@CurrentUser() uid: string) {
    return { invoices: await this.billing.invoices(uid) };
  }

  @Get("invoices/:id/document")
  async invoiceDocument(
    @CurrentUser() uid: string,
    @Param("id") id: string,
    @Res() res: Response,
  ) {
    const doc = await this.billing.invoiceDocument(uid, id);
    if (doc.kind === "redirect") return res.json({ url: doc.url });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="invoice-${id}.html"`,
    );
    return res.send(doc.html);
  }

  @Get("history")
  async history(@CurrentUser() uid: string) {
    return { history: await this.billing.history(uid) };
  }
  @Get("timeline")
  timeline(@CurrentUser() uid: string) {
    return this.billing.timeline(uid).then((entries) => ({ entries }));
  }

  @Post("portal")
  @HttpCode(200)
  portal(@CurrentUser() uid: string) {
    return this.billing.portal(uid);
  }
}

/**
 * Promo check on the signup page, before the account exists. Server-side,
 * one generic error for every rejection, and the same hourly per-IP budget as
 * signed-in checks. It only quotes: the code is applied (and re-validated) at
 * checkout.
 */
@Controller("api/billing")
export class SignupPromoController {
  constructor(
    private readonly promos: PromoService,
    @Optional() private readonly referrals?: ReferralService,
  ) {}

  /**
   * Referral code on the signup page, before the account exists: only says
   * whether the code is a real one (shows "$25 off on first purchase").
   * Same per-IP budget as the promo check. Who owns the code is never
   * returned; first-time and self-referral rules apply when it is claimed.
   */
  @Public("signup page referral code check, before sign-in; rate limited per IP")
  @Post("signup/referral")
  @HttpCode(200)
  async checkReferral(@Body() body: ReferralClaimDto, @Req() req: Request) {
    await this.promos.consumeAttempt(null, clientIp(req));
    const ref = await this.referrals?.lookup(body.code);
    return ref
      ? {
          valid: true,
          code: ref.code,
          friendCredit: REFERRAL_FRIEND_CREDIT,
          currency: REFERRAL_CURRENCY,
        }
      : { valid: false };
  }

  @Public("signup page promo check, before sign-in; rate limited per IP")
  @Post("signup/promo")
  @HttpCode(200)
  check(@Body() body: PromoPreviewDto, @Req() req: Request) {
    return this.promos.preview({
      code: body.code,
      uid: null,
      planId: body.planId,
      interval: body.interval,
      ip: clientIp(req),
    });
  }
}

/** Provider webhooks. Authenticated by the provider signature over the raw body. */
@Controller("api/billing")
export class BillingWebhookController {
  constructor(private readonly events: BillingEventsService) {}

  @Public("provider webhook — authenticated by the signature over the raw body")
  @Post("webhook")
  @HttpCode(200)
  async webhook(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers("stripe-signature") stripeSig?: string,
    @Headers("x-billing-signature") genericSig?: string,
  ) {
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    const result = await this.events.receive(raw, stripeSig ?? genericSig);
    return { received: true, result };
  }
}

/** What the signed-in user's plan includes — the UI renders and gates from this. */
@Controller("api/me")
@UseGuards(FirebaseAuthGuard)
@UseInterceptors(CheckoutPreviewInterceptor)
export class MeEntitlementsController {
  constructor(
    private readonly access: BillingAccessService,
    private readonly subscriptions: SubscriptionsService,
    private readonly staff: StaffAccessService,
    private readonly billing: BillingService,
  ) {}

  @Get("entitlements")
  async entitlements(
    @CurrentUser() uid: string,
    @AuthToken() token?: AuthTokenInfo,
  ) {
    const live = await this.access.subscriptionsLive();
    const effective = await this.subscriptions.forUser(uid);
    if (await this.staff.isStaff(token)) {
      const base = this.staffEntitlements(live);
      return {
        ...base,
        subscriptionPlanId:
          effective.status === "ACTIVE" || effective.status === "TRIALING"
            ? effective.planId
            : null,
      };
    }
    const built = ENTITLEMENTS.filter((e) => !e.unbuilt && !e.staffOnly);
    // Flag off (or no provider): everyone keeps today's access to every built feature.
    const entitlements = Object.fromEntries(
      built.map((e) => [
        e.key,
        live ? effective.entitlements[e.key] === true : true,
      ]),
    );
    const plan = PLAN_DEFINITIONS.find((p) => p.id === effective.planId);
    return {
      subscriptionsEnabled: live,
      paidPlansAvailable: live,
      provider: this.access.providerName,
      subscriptionPlanId:
        effective.status === "ACTIVE" || effective.status === "TRIALING"
          ? effective.planId
          : null,
      planId: effective.planId,
      planName: effective.planName,
      status: effective.status,
      interval: effective.interval,
      cancelAtPeriodEnd: effective.cancelAtPeriodEnd,
      currentPeriodEnd: effective.expiryDate,
      inGrace: effective.inGrace,
      graceEndsAt: effective.graceEndsAt,
      /** New-account intro: when it ends (status "INTRO"); null otherwise. */
      introEndsAt: effective.status === "INTRO" ? effective.expiryDate : null,
      /** Free-trial days this person would get on a new plan (0 = none left): drives "Start your N day free trial". */
      trialDays: await this.billing.trialDaysFor(uid).catch(() => 0),
      entitlements,
      requiredPlan: Object.fromEntries(
        built.map((e) => [e.key, lowestPlanFor(e.key)?.id ?? null]),
      ),
      hidden: ENTITLEMENTS.filter((e) => e.unbuilt).map((e) => e.key),
      limits: live
        ? (plan?.limits ?? { watchlistTickers: null })
        : { watchlistTickers: null },
    };
  }

  /** Staff: every built feature (Elite and above), no limits, never billed, never admin. */
  private staffEntitlements(live: boolean) {
    const built = ENTITLEMENTS.filter((e) => !e.unbuilt && !e.staffOnly);
    const preview = inCheckoutPreview();
    return {
      subscriptionsEnabled: live,
      // In the staff preview the checkout and plan picker open for this account
      // only; entitlements below stay staff (full access) either way.
      paidPlansAvailable: live || preview,
      checkoutPreview: preview && !live,
      providerConnected: this.access.providerName !== "none",
      provider: this.access.providerName,
      staff: true,
      planId: "staff",
      planName: "Staff",
      status: "STAFF",
      interval: null,
      cancelAtPeriodEnd: false,
      currentPeriodEnd: null,
      inGrace: false,
      graceEndsAt: null,
      entitlements: Object.fromEntries(built.map((e) => [e.key, true])),
      requiredPlan: Object.fromEntries(
        built.map((e) => [e.key, lowestPlanFor(e.key)?.id ?? null]),
      ),
      hidden: ENTITLEMENTS.filter((e) => e.unbuilt).map((e) => e.key),
      limits: { watchlistTickers: null },
    };
  }
}

/** Guards fake-only routes: 404 unless the fake provider is active. */
export function assertFake(access: BillingAccessService): void {
  if (access.providerName !== "fake") throw new NotFoundException();
}

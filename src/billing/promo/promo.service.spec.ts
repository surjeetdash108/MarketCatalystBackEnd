import {
  BadRequestException,
  ConflictException,
  HttpException,
} from "@nestjs/common";
import { billingHarness, DAY, T0 } from "../../../test/support/billing-harness";
import {
  GENERATED_PROMO_PERCENTS,
  GENERATED_PROMO_RE,
  GENERIC_PROMO_ERROR,
  PROMO_ATTEMPTS_PER_HOUR,
  PROMO_LETTERS,
  PromoService,
  generatedPromoCode,
} from "./promo.service";

function setup() {
  const h = billingHarness();
  const promos = new PromoService(h.firebase, h.provider, h.clock);
  return { ...h, promos };
}

async function rejection(
  p: Promise<unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await p;
  } catch (e) {
    const err = e as HttpException;
    return {
      status: err.getStatus(),
      body: err.getResponse() as Record<string, unknown>,
    };
  }
  throw new Error("expected a rejection");
}

describe("PromoService: admin create", () => {
  it("creates each option and mirrors it to the provider", async () => {
    const { promos } = setup();
    const p = await promos.create(
      {
        code: "save20",
        percentOff: 20,
        duration: "repeating",
        durationInMonths: 3,
        appliesToPlans: ["pro"],
        appliesToIntervals: ["monthly"],
        expiresAt: new Date(T0 + 30 * DAY).toISOString(),
        maxRedemptions: 50,
        firstTimeOnly: true,
      },
      "admin@example.com",
    );
    expect(p).toMatchObject({
      code: "SAVE20",
      percentOff: 20,
      amountOff: null,
      duration: "repeating",
      durationInMonths: 3,
      appliesToPlans: ["pro"],
      appliesToIntervals: ["monthly"],
      maxRedemptions: 50,
      firstTimeOnly: true,
      active: true,
      timesRedeemed: 0,
    });
    expect(p.providerRefs.fakePromotionId).toBeTruthy();
    expect(
      await promos.create(
        { code: "TENOFF", amountOff: 1000, duration: "once" },
        null,
      ),
    ).toMatchObject({ amountOff: 1000, duration: "once" });
    expect(
      await promos.create(
        { code: "FOREVER5", percentOff: 5, duration: "forever" },
        null,
      ),
    ).toMatchObject({ duration: "forever", durationInMonths: null });
  });

  it.each([
    [{ code: "X", percentOff: 10, duration: "once" }, /code/],
    [
      { code: "BOTH", percentOff: 10, amountOff: 100, duration: "once" },
      /exactly one/,
    ],
    [{ code: "NONE", duration: "once" }, /exactly one/],
    [{ code: "BIG", percentOff: 120, duration: "once" }, /1–100/],
    [
      { code: "REP", percentOff: 10, duration: "repeating" },
      /durationInMonths/,
    ],
    [
      {
        code: "PLAN",
        percentOff: 10,
        duration: "once",
        appliesToPlans: ["plus"],
      },
      /unknown paid plan/,
    ],
    [
      {
        code: "FREEPLAN",
        percentOff: 10,
        duration: "once",
        appliesToPlans: ["free"],
      },
      /unknown paid plan/,
    ],
  ])("rejects invalid input %#", async (input, msg) => {
    const { promos } = setup();
    await expect(promos.create(input as never, null)).rejects.toThrow(msg);
  });

  it("refuses duplicate codes (case-insensitive)", async () => {
    const { promos } = setup();
    await promos.create(
      { code: "DUP", percentOff: 10, duration: "once" },
      null,
    );
    await expect(
      promos.create({ code: "dup", percentOff: 10, duration: "once" }, null),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe("PromoService: generated codes", () => {
  /** Draws the given letter indexes in order, then repeats the last one. */
  const draws = (...idx: number[]) => {
    let i = 0;
    return () => idx[Math.min(i++, idx.length - 1)];
  };

  it("formats MC + percent + 4 letters, with no dash or digits after the percent", () => {
    expect(generatedPromoCode(10, draws(0, 1, 2, 3))).toBe("MC10ABCD");
    expect(generatedPromoCode(100, draws(23))).toBe("MC100ZZZZ");
    for (let i = 0; i < 200; i++) {
      const c = generatedPromoCode(25);
      expect(c).toMatch(GENERATED_PROMO_RE);
      expect(c).not.toMatch(/[IO-]/);
    }
    expect(PROMO_LETTERS).toHaveLength(24);
  });

  it("creates one-time, first-time-only codes for 10/25/50/75/90/100", async () => {
    const { promos } = setup();
    const { created, retired } = await promos.generate(
      [...GENERATED_PROMO_PERCENTS],
      { retirePrevious: true },
      "admin@example.com",
    );
    expect(retired).toEqual([]);
    expect(created.map((p) => p.percentOff)).toEqual([10, 25, 50, 75, 90, 100]);
    for (const p of created) {
      expect(p.code).toMatch(new RegExp(`^MC${p.percentOff}[A-Z]{4}$`));
      expect(p).toMatchObject({
        amountOff: null,
        duration: "once",
        firstTimeOnly: true,
        active: true,
        kind: "standard",
        appliesToPlans: [],
        appliesToIntervals: [],
        createdBy: "admin@example.com",
      });
    }
    expect((await promos.list()).length).toBe(6);
  });

  it("retires the previous MC code for the same percent only (MC10 never retires MC100)", async () => {
    const { promos } = setup();
    await promos.create(
      { code: "MC10-OLD1", percentOff: 10, duration: "once" },
      null,
    );
    await promos.create(
      { code: "MC100-OLD", percentOff: 100, duration: "once" },
      null,
    );
    await promos.create(
      { code: "SPRING10", percentOff: 10, duration: "once" },
      null,
    );
    const first = await promos.generate(
      [10],
      { retirePrevious: true },
      null,
      draws(0, 0, 0, 0),
    );
    expect(first.created[0].code).toBe("MC10AAAA");
    expect(first.retired).toEqual(["MC10-OLD1"]);
    const second = await promos.generate(
      [10],
      { retirePrevious: true },
      null,
      draws(1, 1, 1, 1),
    );
    expect(second.retired).toEqual(["MC10AAAA"]);
    const active = (await promos.list())
      .filter((p) => p.active)
      .map((p) => p.code)
      .sort();
    expect(active).toEqual(["MC100-OLD", "MC10BBBB", "SPRING10"]);
  });

  it("keeps earlier codes when retirePrevious is false", async () => {
    const { promos } = setup();
    await promos.generate(
      [50],
      { retirePrevious: false },
      null,
      draws(0, 0, 0, 0),
    );
    const r = await promos.generate(
      [50],
      { retirePrevious: false },
      null,
      draws(1, 1, 1, 1),
    );
    expect(r.retired).toEqual([]);
    expect((await promos.list()).filter((p) => p.active)).toHaveLength(2);
  });

  it("draws new letters when a code already exists", async () => {
    const { promos } = setup();
    await promos.create(
      { code: "MC25AAAA", percentOff: 25, duration: "once" },
      null,
    );
    const r = await promos.generate(
      [25],
      { retirePrevious: false },
      null,
      draws(0, 0, 0, 0, 2, 2, 2, 2),
    );
    expect(r.created[0].code).toBe("MC25CCCC");
  });

  it("deletes an unused code, active or not", async () => {
    const { promos } = setup();
    const { created } = await promos.generate(
      [75],
      { retirePrevious: false },
      null,
      draws(0, 1, 2, 3),
    );
    expect(await promos.remove(created[0].id)).toEqual({ deleted: "MC75ABCD" });
    expect(await promos.list()).toEqual([]);
    const off = await promos.create(
      { code: "OLD10", percentOff: 10, duration: "once" },
      null,
    );
    await promos.deactivate(off.id);
    await promos.remove(off.id);
    expect(await promos.get(off.id)).toBeNull();
    await expect(promos.remove("nope")).rejects.toThrow("promo not found");
  });

  it("refuses to delete a used code (deactivate instead)", async () => {
    const { promos, firebase } = setup();
    const p = await promos.create(
      { code: "USED50", percentOff: 50, duration: "once" },
      null,
    );
    await firebase.firestore
      .collection("promo_redemptions")
      .doc("r1")
      .set({
        promoId: p.id,
        uid: "u1",
        redeemedAt: new Date(T0).toISOString(),
      });
    await expect(promos.remove(p.id)).rejects.toBeInstanceOf(ConflictException);
    expect((await promos.get(p.id))?.active).toBe(true);
  });

  it("rejects bad percent lists", async () => {
    const { promos } = setup();
    await expect(
      promos.generate([], { retirePrevious: true }, null),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      promos.generate([0], { retirePrevious: true }, null),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      promos.generate([101], { retirePrevious: true }, null),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      promos.generate([12.5], { retirePrevious: true }, null),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("PromoService: preview and validation", () => {
  it("shows the discounted price for a valid percent code", async () => {
    const { promos } = setup();
    await promos.create(
      { code: "SAVE20", percentOff: 20, duration: "once" },
      null,
    );
    expect(
      await promos.preview({
        code: "save20",
        uid: "u1",
        planId: "pro",
        interval: "annual",
        ip: "1.1.1.1",
      }),
    ).toMatchObject({
      amount: 56640,
      discountAmount: 11328,
      amountDueToday: 45312,
      description: "20% off your first invoice",
    });
  });

  it("caps a fixed discount at the price", async () => {
    const { promos } = setup();
    await promos.create(
      { code: "HUGE", amountOff: 999999, duration: "once" },
      null,
    );
    expect(
      await promos.preview({
        code: "HUGE",
        uid: "u1",
        planId: "starter",
        interval: "monthly",
        ip: null,
      }),
    ).toMatchObject({ discountAmount: 3900, amountDueToday: 0 });
  });

  it("rejects expired, used-up, wrong plan, wrong interval, inactive, unknown and first-time-only-for-returning — all with one generic message", async () => {
    const h = setup();
    const { promos } = h;
    await promos.create(
      {
        code: "EXPIRED",
        percentOff: 10,
        duration: "once",
        expiresAt: new Date(T0 - DAY).toISOString(),
      },
      null,
    );
    const used = await promos.create(
      { code: "USEDUP", percentOff: 10, duration: "once", maxRedemptions: 1 },
      null,
    );
    h.fs.seed("promo_codes", used.id, {
      ...h.fs.read("promo_codes", used.id),
      timesRedeemed: 1,
    });
    await promos.create(
      {
        code: "PROONLY",
        percentOff: 10,
        duration: "once",
        appliesToPlans: ["pro"],
      },
      null,
    );
    await promos.create(
      {
        code: "ANNUALONLY",
        percentOff: 10,
        duration: "once",
        appliesToIntervals: ["annual"],
      },
      null,
    );
    const off = await promos.create(
      { code: "OFF", percentOff: 10, duration: "once" },
      null,
    );
    await promos.deactivate(off.id);
    await promos.create(
      {
        code: "FIRSTONLY",
        percentOff: 10,
        duration: "once",
        firstTimeOnly: true,
      },
      null,
    );
    await h.buy("returning", "starter", "monthly");

    const cases: Array<[string, string, string, "monthly" | "annual", string]> =
      [
        ["EXPIRED", "u1", "pro", "monthly", "expired"],
        ["USEDUP", "u1", "pro", "monthly", "max_redemptions"],
        ["PROONLY", "u1", "elite", "monthly", "wrong_plan"],
        ["ANNUALONLY", "u1", "pro", "monthly", "wrong_interval"],
        ["OFF", "u1", "pro", "monthly", "inactive"],
        ["NOPE", "u1", "pro", "monthly", "not_found"],
        ["FIRSTONLY", "returning", "pro", "monthly", "not_first_time"],
      ];
    for (const [code, uid, planId, interval, reason] of cases) {
      expect(await promos.validate({ code, uid, planId, interval })).toEqual({
        ok: false,
        reason,
      });
      const r = await rejection(
        promos.preview({ code, uid, planId, interval, ip: null }),
      );
      expect(r).toEqual({
        status: 400,
        body: {
          statusCode: 400,
          code: "promo_invalid",
          message: GENERIC_PROMO_ERROR,
        },
      });
    }
    expect(
      (
        await promos.validate({
          code: "FIRSTONLY",
          uid: "brand-new",
          planId: "pro",
          interval: "monthly",
        })
      ).ok,
    ).toBe(true);
  });

  it(`rate-limits after ${PROMO_ATTEMPTS_PER_HOUR} attempts per hour, even for valid codes, then resets`, async () => {
    const h = setup();
    await h.promos.create(
      { code: "VALID", percentOff: 10, duration: "once" },
      null,
    );
    for (let i = 0; i < PROMO_ATTEMPTS_PER_HOUR; i++) {
      await h.promos
        .preview({
          code: i % 2 ? "VALID" : "GUESS" + i,
          uid: "u1",
          planId: "pro",
          interval: "monthly",
          ip: "9.9.9.9",
        })
        .catch((e: unknown) => expect(e).toBeInstanceOf(BadRequestException));
    }
    expect(
      (
        await rejection(
          h.promos.preview({
            code: "VALID",
            uid: "u1",
            planId: "pro",
            interval: "monthly",
            ip: "9.9.9.9",
          }),
        )
      ).status,
    ).toBe(429);
    // A different account from the same IP is limited too.
    expect(
      (
        await rejection(
          h.promos.preview({
            code: "VALID",
            uid: "u2",
            planId: "pro",
            interval: "monthly",
            ip: "9.9.9.9",
          }),
        )
      ).status,
    ).toBe(429);
    h.clock.freeze(T0 + 3601_000);
    expect(
      (
        await h.promos.preview({
          code: "VALID",
          uid: "u1",
          planId: "pro",
          interval: "monthly",
          ip: "9.9.9.9",
        })
      ).valid,
    ).toBe(true);
  });
});

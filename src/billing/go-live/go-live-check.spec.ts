import type Stripe from "stripe";
import { PLAN_DEFINITIONS } from "../../plans/plans.registry";
import { STRIPE_WEBHOOK_EVENTS } from "../provider/stripe/stripe-billing.provider";
import {
  decodePayload,
  envStripeKey,
  type GcloudRun,
  keyShape,
  pinnedSecretRef,
  readPinnedStripeKey,
  stripeKeyCheck,
} from "../../../scripts/go-live-check";
import {
  formatChecks,
  runGoLiveChecks,
  type GoLiveDeps,
} from "./go-live-check";

const prices = new Map(
  PLAN_DEFINITIONS.flatMap((p) =>
    (["monthly", "annual"] as const).flatMap((i) =>
      p.prices[i]
        ? [
            [
              p.prices[i]!.lookupKey,
              {
                unit_amount: p.prices[i]!.amount,
                currency: "usd",
                recurring: { interval: i === "monthly" ? "month" : "year" },
                tax_behavior: "exclusive",
              },
            ] as const,
          ]
        : [],
    ),
  ),
);
function stripeMock(over: Partial<Record<string, unknown>> = {}) {
  const m = {
    balance: { retrieve: () => Promise.resolve({ livemode: false }) },
    prices: {
      list: (q: { lookup_keys: string[] }) =>
        Promise.resolve({
          data: prices.has(q.lookup_keys[0])
            ? [prices.get(q.lookup_keys[0])]
            : [],
        }),
    },
    webhookEndpoints: {
      list: () =>
        Promise.resolve({
          data: [
            {
              id: "we_1",
              url: "https://app.example.com/api/billing/webhook",
              status: "enabled",
              enabled_events: STRIPE_WEBHOOK_EVENTS,
            },
          ],
        }),
    },
    billingPortal: {
      configurations: {
        retrieve: () =>
          Promise.resolve({
            id: "bpc_1",
            active: true,
            features: {
              subscription_cancel: { enabled: false },
              subscription_update: { enabled: false },
            },
          }),
      },
    },
    tax: {
      settings: { retrieve: () => Promise.resolve({ status: "active" }) },
      registrations: {
        list: () =>
          Promise.resolve({
            data: [{ country: "US", country_options: { us: { state: "TX" } } }],
          }),
      },
    },
    paymentMethodDomains: {
      list: () =>
        Promise.resolve({
          data: [
            {
              enabled: true,
              apple_pay: { status: "active" },
              google_pay: { status: "active" },
            },
          ],
        }),
    },
    ...over,
  };
  return m as unknown as Stripe;
}
const deps = (over: Partial<GoLiveDeps> = {}): GoLiveDeps => ({
  mode: "test",
  appUrl: "https://app.example.com",
  placeholders: () => ({ exitCode: 0, missingEnv: [], problems: 0 }),
  stripe: stripeMock(),
  stripeKeyPrefix: "sk_test_",
  portalConfiguration: "bpc_1",
  sendTestEmail: () => Promise.resolve(),
  testEmailTo: "ops@example.com",
  automaticTax: true,
  ...over,
});

describe("go-live readiness check", () => {
  it("all green → READY", async () => {
    const checks = await runGoLiveChecks(deps());
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(checks.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        "Required variables set on the services",
        "Seeded Prices match the catalog",
        "Webhook endpoint registered",
        "Email provider sends (SendGrid test email)",
      ]),
    );
    expect(formatChecks(checks)).toMatch(/READY: all checks passed$/);
  });

  it("missing variables are reported by name only", async () => {
    const out = formatChecks(
      await runGoLiveChecks(
        deps({
          placeholders: () => ({
            exitCode: 1,
            missingEnv: ["STRIPE_SECRET_KEY", "EMAIL_PROVIDER_API_KEY"],
            problems: 30,
          }),
        }),
      ),
    );
    expect(out).toMatch(
      /FAIL {2}Required variables set on the services — missing: STRIPE_SECRET_KEY, EMAIL_PROVIDER_API_KEY/,
    );
    expect(out).toMatch(
      /FAIL {2}check-placeholders --production --cloud-run — 30 problem/,
    );
    expect(out).toMatch(/NOT READY/);
  });

  it("wrong Stripe mode fails", async () => {
    const c = await runGoLiveChecks(
      deps({ mode: "live", stripeKeyPrefix: "sk_test_" }),
    );
    expect(c.find((x) => x.name.startsWith("Stripe reachable"))).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/not a live-mode key/),
    });
  });

  it.each([
    ["live", "sk_live_"],
    ["live", "rk_live_"],
    ["test", "sk_test_"],
    ["test", "rk_test_"],
  ] as const)("%s mode recognises a %s key", async (mode, prefix) => {
    const s = stripeMock({
      balance: {
        retrieve: () => Promise.resolve({ livemode: mode === "live" }),
      },
    });
    const c = await runGoLiveChecks(
      deps({ mode, stripe: s, stripeKeyPrefix: prefix }),
    );
    expect(c.find((x) => x.name.startsWith("Stripe reachable"))).toMatchObject({
      ok: true,
    });
  });

  const refused: Array<["test" | "live", string | null, RegExp]> = [
    ["live", "rk_test_", /not a live-mode key/],
    ["test", "rk_live_", /not a test-mode key/],
    ["live", "pk_live_", /not a recognised Stripe key/],
    ["live", "whsec_ab", /not a recognised Stripe key/],
    ["live", null, /not a recognised Stripe key/],
  ];
  it.each(refused)("%s mode refuses a %s key", async (mode, prefix, why) => {
    const c = await runGoLiveChecks(deps({ mode, stripeKeyPrefix: prefix }));
    const step = c.find((x) => x.name.startsWith("Stripe reachable"));
    expect(step?.ok).toBe(false);
    expect(step?.detail).toMatch(why);
  });

  describe("automatic tax off (STRIPE_AUTOMATIC_TAX)", () => {
    const noTax = () => {
      const calls: string[] = [];
      const s = stripeMock({
        tax: {
          settings: {
            retrieve: () => (
              calls.push("settings"),
              Promise.resolve({ status: "pending" })
            ),
          },
          registrations: {
            list: () => (
              calls.push("registrations"),
              Promise.resolve({ data: [] })
            ),
          },
        },
      });
      return { s, calls };
    };

    it("skips the Stripe Tax registration check without calling Stripe Tax", async () => {
      const { s, calls } = noTax();
      const c = await runGoLiveChecks(deps({ stripe: s, automaticTax: false }));
      expect(c.find((x) => x.name.startsWith("Stripe Tax"))).toMatchObject({
        ok: true,
        detail: expect.stringMatching(
          /^skipped: automatic tax is off/,
        ) as unknown,
      });
      expect(calls).toEqual([]);
      expect(c.every((x) => x.ok)).toBe(true);
    });

    it("still validates the seeded Prices (amount and exclusive tax behaviour)", async () => {
      const bad = stripeMock({
        prices: {
          list: () =>
            Promise.resolve({
              data: [
                {
                  unit_amount: 1,
                  currency: "usd",
                  recurring: { interval: "month" },
                  tax_behavior: "inclusive",
                },
              ],
            }),
        },
      });
      const c = await runGoLiveChecks(
        deps({ stripe: bad, automaticTax: false }),
      );
      expect(
        c.find((x) => x.name === "Seeded Prices match the catalog")?.ok,
      ).toBe(false);
    });

    it("with automatic tax on, an inactive Stripe Tax without a registration still fails", async () => {
      const { s, calls } = noTax();
      const c = await runGoLiveChecks(deps({ stripe: s, automaticTax: true }));
      expect(c.find((x) => x.name.startsWith("Stripe Tax"))?.ok).toBe(false);
      expect(calls).toContain("settings");
    });
  });

  it("a Price that doesn't match the catalog fails", async () => {
    const s = stripeMock({
      prices: {
        list: () =>
          Promise.resolve({
            data: [
              {
                unit_amount: 1,
                currency: "usd",
                recurring: { interval: "month" },
                tax_behavior: "exclusive",
              },
            ],
          }),
      },
    });
    expect(
      (await runGoLiveChecks(deps({ stripe: s }))).find(
        (x) => x.name === "Seeded Prices match the catalog",
      )?.ok,
    ).toBe(false);
  });

  it("webhook missing events, a portal that allows cancelling, inactive Stripe Tax and no TX registration fail", async () => {
    const s = stripeMock({
      webhookEndpoints: {
        list: () =>
          Promise.resolve({
            data: [
              {
                id: "we_1",
                url: "https://app.example.com/api/billing/webhook",
                status: "enabled",
                enabled_events: ["invoice.paid"],
              },
            ],
          }),
      },
      billingPortal: {
        configurations: {
          retrieve: () =>
            Promise.resolve({
              id: "bpc_1",
              active: true,
              features: { subscription_cancel: { enabled: true } },
            }),
        },
      },
      tax: {
        settings: { retrieve: () => Promise.resolve({ status: "pending" }) },
        registrations: { list: () => Promise.resolve({ data: [] }) },
      },
    });
    const c = await runGoLiveChecks(deps({ stripe: s }));
    expect(
      c.find((x) => x.name === "Webhook endpoint registered")?.detail,
    ).toMatch(/events not subscribed/);
    expect(c.find((x) => x.name === "Customer Portal configuration")?.ok).toBe(
      false,
    );
    expect(c.find((x) => x.name.startsWith("Stripe Tax"))?.ok).toBe(false);
  });

  it("no Stripe key / no email address / SendGrid error fail clearly", async () => {
    const c = await runGoLiveChecks(deps({ stripe: null, testEmailTo: null }));
    expect(c.find((x) => x.name === "Stripe reachable")?.ok).toBe(false);
    expect(c.find((x) => x.name === "Email provider sends")?.detail).toMatch(
      /--email=/,
    );
    const e = await runGoLiveChecks(
      deps({
        sendTestEmail: () =>
          Promise.reject(new Error("SendGrid 401: bad auth")),
      }),
    );
    expect(e.find((x) => x.name.startsWith("Email provider"))).toMatchObject({
      ok: false,
      detail: "SendGrid 401: bad auth",
    });
  });
});

/**
 * scripts/go-live-check.ts: the Stripe key it checks is the exact version
 * pinned on market-catalyst-live, byte for byte. gcloud is faked; key bodies
 * are fake.
 */
describe("go-live script: pinned Stripe secret", () => {
  const service = (env: unknown[]) =>
    JSON.stringify({ spec: { template: { spec: { containers: [{ env }] } } } });
  const pinned = (key: string) =>
    service([
      { name: "OTHER", value: "x" },
      {
        name: "STRIPE_SECRET_KEY",
        valueFrom: { secretKeyRef: { name: "STRIPE_SECRET_KEY", key } },
      },
    ]);
  /**
   * A fake gcloud that answers the way real gcloud (586.0.0) does — checked
   * against production with a value-free probe:
   *   --format=json                 { name, payload: { data: <base64>, dataCrc32c } }
   *   --format=value(payload.data)  the DECODED payload plus gcloud's own "\n"
   *   no format                     the raw payload plus "\n"
   */
  const gcloudAccessOutput = (args: string[], payload: string) => {
    const fmt = args.find((a) => a.startsWith("--format="));
    if (fmt === "--format=json")
      return `${JSON.stringify(
        {
          name: "projects/1/secrets/STRIPE_SECRET_KEY/versions/2",
          payload: {
            data: Buffer.from(payload, "utf8").toString("base64"),
            dataCrc32c: "123",
          },
        },
        null,
        2,
      )}\n`;
    return `${payload}\n`;
  };
  /** describe → `svc`; access → as real gcloud would print `payload` (or throws). */
  const fakeGcloud = (svc: string, payload: string | null) => {
    const calls: string[][] = [];
    const run: GcloudRun = (args) => {
      calls.push(args);
      if (args[0] === "run") return svc;
      if (payload === null) throw new Error("NOT_FOUND");
      return gcloudAccessOutput(args, payload);
    };
    return { run, calls };
  };
  const MALFORMED = /^malformed key \(whitespace or unexpected characters\) — /;
  const check = (payload: string | null, mode: "test" | "live" = "live") => {
    const g = fakeGcloud(pinned("2"), payload);
    return {
      result: stripeKeyCheck(readPinnedStripeKey("proj", g.run), mode),
      calls: g.calls,
    };
  };

  it("reads exactly the version pinned on market-catalyst-live, never latest", () => {
    const { result, calls } = check("rk_live_abc123");
    expect(calls[0]).toEqual(
      expect.arrayContaining(["describe", "market-catalyst-live"]),
    );
    expect(calls[1]).toEqual([
      "secrets",
      "versions",
      "access",
      "2",
      "--secret=STRIPE_SECRET_KEY",
      "--project=proj",
      "--format=json",
    ]);
    expect(calls.flat()).not.toContain("latest");
    expect(result.name).toMatch(
      /STRIPE_SECRET_KEY version 2 \(pinned on market-catalyst-live\)/,
    );
  });

  it("a valid restricted live key passes", () => {
    expect(check("rk_live_abc123").result).toMatchObject({
      ok: true,
      detail: "restricted live-mode key",
    });
    expect(check("sk_live_abc123").result).toMatchObject({
      ok: true,
      detail: "secret live-mode key",
    });
  });

  it.each([
    ["trailing newline", "rk_live_abc123\n"],
    ["trailing CRLF", "rk_live_abc123\r\n"],
    ["leading space", " rk_live_abc123"],
    ["trailing space", "rk_live_abc123 "],
    ["invalid character", "rk_live_abc-123"],
    ["inner space", "rk_live_abc 123"],
  ])(
    "a malformed key fails (%s); the value is never trimmed or shown",
    (_n, key) => {
      const { result } = check(key);
      expect(result.ok).toBe(false);
      expect(result.detail).toMatch(MALFORMED);
      expect(JSON.stringify(result)).not.toContain("abc");
    },
  );

  it("regression: a valid 107-byte sk_test_ key from real gcloud output passes (was 'malformed')", () => {
    // Same shape as production version 1: sk_test_ + 99 base62 characters.
    const key = `sk_test_${"Ab9".repeat(33)}`;
    expect(key).toHaveLength(107);
    const { result } = check(key, "test");
    expect(result).toMatchObject({ ok: true, detail: "secret test-mode key" });
    // The old reader used --format=value(payload.data) and base64-decoded what
    // is already the decoded value: 107 characters became 73 garbage bytes.
    const old = Buffer.from(
      gcloudAccessOutput(["--format=value(payload.data)"], key).replace(
        /\s+/g,
        "",
      ),
      "base64",
    ).toString("utf8");
    expect(stripeKeyCheck({ key: old, source: "old reader" }, "test").ok).toBe(
      false,
    );
  });

  it.each([
    ["value(payload.data) output", (k: string) => `${k}\n`],
    ["raw output", (k: string) => k],
    ["JSON without payload", () => JSON.stringify({ name: "x" })],
    [
      "non-base64 data",
      () => JSON.stringify({ payload: { data: "sk_test_ab!c" } }),
    ],
    [
      "non-canonical base64",
      () => JSON.stringify({ payload: { data: "QQ==QQ" } }),
    ],
    ["data not a string", () => JSON.stringify({ payload: { data: 42 } })],
  ])("anything but a JSON base64 payload fails closed (%s)", (_n, out) => {
    const key = "rk_live_abc123";
    const run: GcloudRun = (a) => (a[0] === "run" ? pinned("2") : out(key));
    expect(readPinnedStripeKey("proj", run)).toMatchObject({
      key: null,
      reason: "the version has no readable payload",
    });
    expect(decodePayload(out(key))).toBeNull();
  });

  it("decodes URL-safe base64 too", () => {
    const b64url = Buffer.from("rk_live_abc123?>", "utf8").toString(
      "base64url",
    );
    expect(decodePayload(JSON.stringify({ payload: { data: b64url } }))).toBe(
      "rk_live_abc123?>",
    );
  });

  it("malformed details give the key's shape only: length, prefix class, whitespace", () => {
    const { result } = check("rk_live_abc123\n");
    expect(result.detail).toBe(
      "malformed key (whitespace or unexpected characters) — 15 bytes, prefix: restricted live-mode, leading whitespace: no, trailing whitespace: yes, whitespace anywhere: yes, unexpected characters after the prefix: 1",
    );
    expect(keyShape(" sk_test_x")).toBe(
      "10 bytes, prefix: unrecognised, leading whitespace: yes, trailing whitespace: no, whitespace anywhere: yes",
    );
    for (const k of ["rk_live_abc123\n", " sk_test_xyz", "pk_live_abc"])
      expect(keyShape(k)).not.toMatch(/abc|xyz/);
  });

  it("the payload is decoded byte for byte (a newline stored in the secret is kept)", () => {
    const src = readPinnedStripeKey(
      "proj",
      fakeGcloud(pinned("2"), "rk_live_abc123\n").run,
    );
    expect(src.key).toBe("rk_live_abc123\n");
    const clean = readPinnedStripeKey(
      "proj",
      fakeGcloud(pinned("2"), "rk_live_abc123").run,
    );
    expect(clean.key).toBe("rk_live_abc123");
  });

  it.each([
    ["live", "rk_test_abc123", /wrong mode: a test-mode key, expected live/],
    ["live", "sk_test_abc123", /wrong mode: a test-mode key, expected live/],
    ["test", "rk_live_abc123", /wrong mode: a live-mode key, expected test/],
  ] as const)("wrong mode fails (%s check, %s)", (mode, key, why) => {
    const { result } = check(key, mode);
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(why);
  });

  it("unrecognised keys and placeholders fail", () => {
    expect(check("pk_live_abc123").result.detail).toMatch(
      /not a recognised Stripe key/,
    );
    expect(check("whsec_abc123").result.detail).toMatch(
      /not a recognised Stripe key/,
    );
    expect(check("rk_live_PLACEHOLDER").result.detail).toBe(
      "placeholder value",
    );
  });

  it("a missing or unreadable version fails closed", () => {
    expect(check(null).result).toMatchObject({
      ok: false,
      detail: expect.stringMatching(
        /^missing: the version couldn't be read/,
      ) as unknown,
    });
    expect(check("").result).toMatchObject({
      ok: false,
      detail: "missing: the version has no readable payload",
    });
  });

  it("an unreadable service configuration fails closed", () => {
    const run: GcloudRun = () => {
      throw new Error("PERMISSION_DENIED");
    };
    expect(
      stripeKeyCheck(readPinnedStripeKey("proj", run), "live"),
    ).toMatchObject({
      ok: false,
      detail: "missing: couldn't read market-catalyst-live's configuration",
    });
    const calls: string[][] = [];
    const bad: GcloudRun = (a) => (calls.push(a), "not json");
    expect(readPinnedStripeKey("proj", bad)).toMatchObject({ key: null });
    expect(calls).toHaveLength(1); // never reaches Secret Manager
  });

  it.each([
    ["latest", pinned("latest"), /uses "latest", not a pinned version/],
    ["no version", pinned(""), /no pinned version number/],
    ["not a number", pinned("v2"), /no pinned version number/],
    [
      "plain env value",
      service([{ name: "STRIPE_SECRET_KEY", value: "rk_live_abc123" }]),
      /not a Secret Manager reference/,
    ],
    [
      "not set",
      service([{ name: "OTHER", value: "x" }]),
      /is not set on market-catalyst-live/,
    ],
    [
      "no containers",
      JSON.stringify({ spec: {} }),
      /is not set on market-catalyst-live/,
    ],
  ])(
    "the pinned version can't be determined (%s) → fail closed, Secret Manager not read",
    (_n, svc, why) => {
      const g = fakeGcloud(svc, "rk_live_abc123");
      const result = stripeKeyCheck(readPinnedStripeKey("proj", g.run), "live");
      expect(result.ok).toBe(false);
      expect(result.detail).toMatch(why);
      expect(g.calls).toHaveLength(1);
    },
  );

  it("a cross-project secret reference resolves to the secret name", () => {
    expect(
      pinnedSecretRef(
        service([
          {
            name: "STRIPE_SECRET_KEY",
            valueFrom: {
              secretKeyRef: {
                name: "projects/123/secrets/STRIPE_SECRET_KEY",
                key: "3",
              },
            },
          },
        ]),
        "STRIPE_SECRET_KEY",
      ),
    ).toEqual({ secret: "STRIPE_SECRET_KEY", version: "3" });
  });

  it("env mode validates the whole key too, untrimmed", () => {
    expect(
      stripeKeyCheck(
        envStripeKey({ STRIPE_SECRET_KEY: "rk_live_abc123" }),
        "live",
      ).ok,
    ).toBe(true);
    expect(
      stripeKeyCheck(
        envStripeKey({ STRIPE_SECRET_KEY: "rk_live_abc123\n" }),
        "live",
      ).detail,
    ).toMatch(MALFORMED);
    expect(stripeKeyCheck(envStripeKey({}), "live").detail).toMatch(
      /^missing: not set/,
    );
  });
});

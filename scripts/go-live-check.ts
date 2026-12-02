/**
 * Go-live readiness check — changes nothing (except the one test email).
 *
 *   npx ts-node --transpile-only scripts/go-live-check.ts --mode=test|live --email=you@company.com \
 *     [--project=market-catalyst-502415] [--app-url=https://app.marketcatalyst.ai] [--secrets-from-gcloud]
 *
 * --secrets-from-gcloud reads secrets from Secret Manager into memory (never
 * printed); otherwise they come from env:
 *   STRIPE_SECRET_KEY       the exact version pinned on market-catalyst-live
 *                           (not "latest"), byte for byte (never trimmed), and
 *                           the whole key is validated — so a key the service
 *                           would refuse fails here too.
 *   EMAIL_PROVIDER_API_KEY  the latest version, trimmed (unchanged).
 * Exit 0 = READY, 1 = something failed.
 */
import { execFileSync, spawnSync } from "child_process";
import { join } from "path";
import Stripe from "stripe";
import {
  type Check,
  formatChecks,
  runGoLiveChecks,
} from "../src/billing/go-live/go-live-check";
import { SendGridEmailSender } from "../src/billing/email/sendgrid-email-sender";
import { STRIPE_API_VERSION } from "../src/billing/provider/stripe/stripe-billing.provider";
import {
  stripeKeyPrefixInfo,
  usableStripeKey,
} from "../src/billing/provider/stripe/stripe-key";
import { automaticTaxEnabled } from "../src/billing/provider/stripe/stripe-tax";

const arg = (n: string) =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const flag = (n: string) => process.argv.includes(`--${n}`);
const project = arg("project") ?? "market-catalyst-502415";

const LIVE_SERVICE = "market-catalyst-live";

/** Runs gcloud with these args and returns stdout (stderr discarded). */
export type GcloudRun = (args: string[]) => string;
const gcloud: GcloudRun = (args) =>
  execFileSync("gcloud", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

/** A Stripe key as the service would receive it, or why it couldn't be read. */
export type StripeKeySource =
  | { key: string; source: string }
  | { key: null; source: string; reason: string };

/**
 * The Secret Manager secret and version `market-catalyst-live` has pinned for
 * `envName`, from `gcloud run services describe --format=json`. Fails closed:
 * anything but an explicit numeric version (a plain env value, "latest", no
 * entry) is an error, because the check could not be sure it reads what the
 * service runs.
 */
export function pinnedSecretRef(
  serviceJson: string,
  envName: string,
): { secret: string; version: string } | { error: string } {
  let env: unknown;
  try {
    const svc = JSON.parse(serviceJson) as {
      spec?: {
        template?: { spec?: { containers?: Array<{ env?: unknown }> } };
      };
    };
    env = svc.spec?.template?.spec?.containers?.[0]?.env;
  } catch {
    return { error: `couldn't read ${LIVE_SERVICE}'s configuration` };
  }
  const entry = (Array.isArray(env) ? env : []).find(
    (e: { name?: unknown }) => e?.name === envName,
  ) as
    | {
        value?: unknown;
        valueFrom?: { secretKeyRef?: { name?: unknown; key?: unknown } };
      }
    | undefined;
  if (!entry) return { error: `${envName} is not set on ${LIVE_SERVICE}` };
  const ref = entry.valueFrom?.secretKeyRef;
  if (!ref)
    return {
      error: `${envName} on ${LIVE_SERVICE} is not a Secret Manager reference`,
    };
  const name = typeof ref.name === "string" ? ref.name : "";
  // Same-project refs are a bare name; cross-project ones a resource path.
  const secret = name.includes("/secrets/")
    ? name.slice(name.lastIndexOf("/secrets/") + "/secrets/".length)
    : name;
  const version = typeof ref.key === "string" ? ref.key : "";
  if (!/^[A-Za-z0-9_-]+$/.test(secret))
    return { error: `${envName} on ${LIVE_SERVICE} has no secret name` };
  if (version === "latest")
    return {
      error: `${envName} on ${LIVE_SERVICE} uses "latest", not a pinned version`,
    };
  if (!/^[1-9][0-9]*$/.test(version))
    return {
      error: `${envName} on ${LIVE_SERVICE} has no pinned version number`,
    };
  return { secret, version };
}

/**
 * Reads the exact secret version pinned on the live service, byte for byte —
 * what Cloud Run injects, nothing added, nothing trimmed.
 *
 * `--format=json` is the only gcloud output that is exact: its payload.data is
 * the base64 of the stored bytes. (`--format=value(payload.data)` prints the
 * already-DECODED value plus a newline of gcloud's own — decoding that again
 * turned a valid key into garbage, and its newline can't be told apart from
 * one stored in the secret. Raw stdout has the same newline problem.)
 */
export function readPinnedStripeKey(
  projectId: string,
  run: GcloudRun = gcloud,
): StripeKeySource {
  const envName = "STRIPE_SECRET_KEY";
  let serviceJson: string;
  try {
    serviceJson = run([
      "run",
      "services",
      "describe",
      LIVE_SERVICE,
      "--region=us-central1",
      `--project=${projectId}`,
      "--format=json",
    ]);
  } catch {
    return {
      key: null,
      source: `${envName} on ${LIVE_SERVICE}`,
      reason: `couldn't read ${LIVE_SERVICE}'s configuration`,
    };
  }
  const ref = pinnedSecretRef(serviceJson, envName);
  if ("error" in ref)
    return {
      key: null,
      source: `${envName} on ${LIVE_SERVICE}`,
      reason: ref.error,
    };
  const source = `${ref.secret} version ${ref.version} (pinned on ${LIVE_SERVICE})`;
  let out: string;
  try {
    out = run([
      "secrets",
      "versions",
      "access",
      ref.version,
      `--secret=${ref.secret}`,
      `--project=${projectId}`,
      "--format=json",
    ]);
  } catch {
    return {
      key: null,
      source,
      reason:
        "the version couldn't be read (missing, disabled, destroyed or no access)",
    };
  }
  const key = decodePayload(out);
  return key === null
    ? { key: null, source, reason: "the version has no readable payload" }
    : { key, source };
}

/**
 * The stored bytes from `gcloud secrets versions access --format=json`
 * ({ name, payload: { data: <base64>, dataCrc32c } }); null unless payload.data
 * is canonical base64 (standard or URL-safe) — so raw or reformatted output can
 * never be mistaken for a payload. The decoded bytes are returned untouched.
 */
export function decodePayload(json: string): string | null {
  let data: unknown;
  try {
    data = (JSON.parse(json) as { payload?: { data?: unknown } })?.payload
      ?.data;
  } catch {
    return null;
  }
  if (typeof data !== "string" || !data) return null;
  const std = data.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(std)) return null;
  const bytes = Buffer.from(std, "base64");
  // Canonical round trip: rejects anything Node would decode leniently.
  if (bytes.toString("base64").replace(/=+$/, "") !== std.replace(/=+$/, ""))
    return null;
  return bytes.toString("utf8");
}

/**
 * The shape of a key without any of its characters: byte length, which
 * Stripe prefix it carries (if any), and where whitespace or other unexpected
 * characters are. Safe to print.
 */
export function keyShape(key: string): string {
  const p = stripeKeyPrefixInfo(key);
  const body = p ? key.slice(8) : "";
  const unexpected = p ? body.replace(/[A-Za-z0-9]/g, "").length : null;
  return [
    `${Buffer.byteLength(key, "utf8")} bytes`,
    p ? `prefix: ${p.kind} ${p.mode}-mode` : "prefix: unrecognised",
    `leading whitespace: ${/^\s/.test(key) ? "yes" : "no"}`,
    `trailing whitespace: ${/\s$/.test(key) ? "yes" : "no"}`,
    `whitespace anywhere: ${/\s/.test(key) ? "yes" : "no"}`,
    ...(unexpected === null
      ? []
      : [`unexpected characters after the prefix: ${unexpected}`]),
  ].join(", ");
}

/** STRIPE_SECRET_KEY from the environment, exactly as set. */
export function envStripeKey(
  env: NodeJS.ProcessEnv = process.env,
): StripeKeySource {
  const v = env.STRIPE_SECRET_KEY;
  return v
    ? { key: v, source: "STRIPE_SECRET_KEY (env)" }
    : {
        key: null,
        source: "STRIPE_SECRET_KEY (env)",
        reason: "not set (set it, or pass --secrets-from-gcloud)",
      };
}

/**
 * Validates the whole key (shared usableStripeKey), not just its prefix, for
 * the mode being checked. Never puts the key, or any part of it, in the result.
 */
export function stripeKeyCheck(
  src: StripeKeySource,
  mode: "test" | "live",
): Check {
  const name = `Stripe secret key well-formed: ${src.source}`;
  // (Narrowed on "reason": this repo builds without strictNullChecks.)
  if ("reason" in src || src.key === null)
    return {
      name,
      ok: false,
      detail: `missing: ${"reason" in src ? src.reason : "no value"}`,
    };
  const key = src.key;
  if (key.includes("PLACEHOLDER"))
    return { name, ok: false, detail: "placeholder value" };
  const info = usableStripeKey(key);
  if (info)
    return info.mode === mode
      ? { name, ok: true, detail: `${info.kind} ${info.mode}-mode key` }
      : {
          name,
          ok: false,
          detail: `wrong mode: a ${info.mode}-mode key, expected ${mode}`,
        };
  // A recognised prefix once surrounding whitespace is ignored (diagnosis
  // only — the key itself is never trimmed), or any whitespace at all.
  if (/\s/.test(key) || stripeKeyPrefixInfo(key.trim()))
    return {
      name,
      ok: false,
      detail: `malformed key (whitespace or unexpected characters) — ${keyShape(key)}`,
    };
  return {
    name,
    ok: false,
    detail: `not a recognised Stripe key (sk_test_, rk_test_, sk_live_ or rk_live_) — ${keyShape(key)}`,
  };
}

function secret(name: string): string | null {
  if (flag("secrets-from-gcloud")) {
    try {
      return (
        execFileSync(
          "gcloud",
          [
            "secrets",
            "versions",
            "access",
            "latest",
            `--secret=${name}`,
            `--project=${project}`,
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
        ).trim() || null
      );
    } catch {
      return null;
    }
  }
  const v = process.env[name];
  return v && !v.includes("PLACEHOLDER") ? v : null;
}

function serviceEnv(name: string): string | null {
  try {
    const json = execFileSync(
      "gcloud",
      [
        "run",
        "services",
        "describe",
        "market-catalyst-live",
        "--region=us-central1",
        `--project=${project}`,
        "--format=json",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const e = (
      JSON.parse(json).spec.template.spec.containers[0].env ?? []
    ).find((x: { name: string }) => x.name === name);
    return e?.value ?? null;
  } catch {
    return process.env[name] ?? null;
  }
}

async function main() {
  const mode = arg("mode") === "live" ? "live" : "test";
  const stripeSource = flag("secrets-from-gcloud")
    ? readPinnedStripeKey(project)
    : envStripeKey();
  const keyCheck = stripeKeyCheck(stripeSource, mode);
  // Only a well-formed key of the right mode is ever sent to Stripe.
  const key = keyCheck.ok ? stripeSource.key : null;
  const emailKey = secret("EMAIL_PROVIDER_API_KEY");
  const rest = await runGoLiveChecks({
    mode,
    appUrl: arg("app-url") ?? "https://app.marketcatalyst.ai",
    placeholders: () => {
      const r = spawnSync(
        process.execPath,
        [
          join(__dirname, "check-placeholders.mjs"),
          "--production",
          "--cloud-run",
          `--project=${project}`,
        ],
        { encoding: "utf8" },
      );
      const out = `${r.stdout}${r.stderr}`;
      return {
        exitCode: r.status ?? 1,
        missingEnv: [...out.matchAll(/✗ env ([A-Z0-9_]+)/g)].map((m) => m[1]),
        problems: Number(/--production: (\d+) problem/.exec(out)?.[1] ?? 0),
      };
    },
    stripe: key ? new Stripe(key, { apiVersion: STRIPE_API_VERSION }) : null,
    stripeKeyPrefix: key ? key.slice(0, 8) : null,
    portalConfiguration:
      arg("portal") ?? serviceEnv("STRIPE_PORTAL_CONFIGURATION"),
    automaticTax: automaticTaxEnabled(serviceEnv("STRIPE_AUTOMATIC_TAX")),
    sendTestEmail: emailKey
      ? (to) =>
          new SendGridEmailSender(emailKey).send({
            tag: "verification_code",
            to,
            from: `${serviceEnv("EMAIL_FROM_NAME") ?? "MarketCatalyst"} <${serviceEnv("EMAIL_FROM_ADDRESS") ?? ""}>`,
            replyTo: serviceEnv("EMAIL_REPLY_TO") ?? "",
            subject: "MarketCatalyst go-live check",
            text: "This is a test email from scripts/go-live-check.ts. No action needed.",
          })
      : null,
    testEmailTo: arg("email") ?? null,
  });
  const checks = [keyCheck, ...rest];
  console.log(formatChecks(checks));
  process.exit(checks.every((c) => c.ok) ? 0 : 1);
}

// Run only as a script, so the helpers above can be imported by tests.
if (require.main === module) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}

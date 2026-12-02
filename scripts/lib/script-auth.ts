import { execFileSync } from "child_process";
import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import type { PlanClaimStore } from "../../src/billing/test-mode-purge";
import type { ScriptAuth } from "./script-firestore";

type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

/**
 * Firebase Auth custom claims for operator scripts, in the same two modes as
 * scriptFirestore:
 *   --auth=adc     the Admin SDK (Application Default Credentials; also the
 *                  Auth emulator when FIREBASE_AUTH_EMULATOR_HOST is set)
 *   --auth=gcloud  the Identity Toolkit REST API with a short-lived token from
 *                  `gcloud auth print-access-token`, held in memory only.
 */
export function scriptClaimStore(
  project: string,
  auth: ScriptAuth,
): PlanClaimStore {
  if (process.env.FIRESTORE_EMULATOR_HOST || auth === "adc") {
    const app =
      getApps()[0] ??
      initializeApp(
        process.env.FIRESTORE_EMULATOR_HOST
          ? { projectId: project }
          : { credential: applicationDefault(), projectId: project },
      );
    const a = getAuth(app);
    return {
      get: async (uid) => {
        try {
          return { ...((await a.getUser(uid)).customClaims ?? {}) };
        } catch (err) {
          if ((err as { code?: string }).code === "auth/user-not-found")
            return null;
          throw err;
        }
      },
      set: (uid, claims) => a.setCustomUserClaims(uid, claims),
    };
  }
  const token = execFileSync("gcloud", ["auth", "print-access-token"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  if (!token)
    throw new Error("gcloud is not signed in (run: gcloud auth login)");
  return new RestClaimStore(project, token);
}

export class RestClaimStore implements PlanClaimStore {
  constructor(
    private readonly project: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private async call(op: "lookup" | "update", body: unknown) {
    const r = await this.fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/projects/${this.project}/accounts:${op}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          "x-goog-user-project": this.project,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    if (r.status >= 300)
      throw new Error(
        `Identity Toolkit ${op} ${r.status}: ${(await r.text()).slice(0, 200)}`,
      );
    return (await r.json()) as Record<string, unknown>;
  }

  async get(uid: string): Promise<Record<string, unknown> | null> {
    const r = await this.call("lookup", { localId: [uid] });
    const user = (
      r.users as Array<{ customAttributes?: string }> | undefined
    )?.[0];
    if (!user) return null;
    return user.customAttributes
      ? (JSON.parse(user.customAttributes) as Record<string, unknown>)
      : {};
  }

  async set(uid: string, claims: Record<string, unknown>): Promise<void> {
    await this.call("update", {
      localId: uid,
      customAttributes: JSON.stringify(claims),
    });
  }
}

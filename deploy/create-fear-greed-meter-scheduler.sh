#!/usr/bin/env bash
#
# Fear & Greed scrape (https://feargreedmeter.com/) every 5 minutes from 09:30 to
# 16:00 ET on weekdays.
#
# OIDC POST to /sync/fear-greed-meter/run on the worker (see
# src/sync/fear-greed-meter.job.ts): one HTTP fetch of the page, and a Firestore
# write only when the reading changed, awaited inline. Same pattern as
# create-websub-scheduler.sh.
#
# A cron string cannot start at :30 of one hour, so the window is three entries:
#   sync-fear-greed-meter         30-55/5 9    09:30 to 09:55
#   sync-fear-greed-meter-day     */5 10-15    10:00 to 15:55
#   sync-fear-greed-meter-close   0 16         16:00
# 79 runs a weekday in total. Keep them in step with the `fear-greed-meter` entry in
# common/job-manifest.ts: the stale-job check reads the manifest.
#
# Idempotent: creates each scheduler job, or updates it if it already exists.
# Cloud Scheduler is NOT touched by a code deploy. Run this once against the
# project, AFTER the worker revision that contains the change is live. There is no
# fallback: the dashboard reads the sentiment route from the live service, where no
# sync job is registered, so outside these hours the card holds the last reading.
#
# Usage:
#   PROJECT_ID=market-catalyst-502415 \
#   REGION=us-central1 \
#   SERVICE_URL=https://market-catalyst-backend-xxxxx-uc.a.run.app \
#   INVOKER_SA=scheduler-invoker@market-catalyst-502415.iam.gserviceaccount.com \
#   ./deploy/create-fear-greed-meter-scheduler.sh
#
set -euo pipefail

: "${PROJECT_ID:?set PROJECT_ID}"
: "${REGION:?set REGION (e.g. us-central1)}"
: "${SERVICE_URL:?set SERVICE_URL (the worker Cloud Run https URL)}"
: "${INVOKER_SA:?set INVOKER_SA (service account email with roles/run.invoker)}"

TZ_NAME="America/New_York"
URI="${SERVICE_URL%/}/sync/fear-greed-meter/run"

# name|schedule
ENTRIES=(
  "sync-fear-greed-meter|30-55/5 9 * * 1-5"
  "sync-fear-greed-meter-day|*/5 10-15 * * 1-5"
  "sync-fear-greed-meter-close|0 16 * * 1-5"
)

for entry in "${ENTRIES[@]}"; do
  NAME="${entry%%|*}"
  SCHEDULE="${entry#*|}"
  echo "→ ${NAME}  ('${SCHEDULE}' ${TZ_NAME})  ${URI}"

  if gcloud scheduler jobs describe "${NAME}" \
        --project="${PROJECT_ID}" --location="${REGION}" >/dev/null 2>&1; then
    action=update
  else
    action=create
  fi

  gcloud scheduler jobs "${action}" http "${NAME}" \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --schedule="${SCHEDULE}" \
    --time-zone="${TZ_NAME}" \
    --uri="${URI}" \
    --http-method=POST \
    --oidc-service-account-email="${INVOKER_SA}" \
    --oidc-token-audience="${SERVICE_URL%/}" \
    --attempt-deadline="120s"

  echo "✔ ${NAME} ${action}d."
done

echo "Fire one now to verify:"
echo "  gcloud scheduler jobs run sync-fear-greed-meter --project=${PROJECT_ID} --location=${REGION}"

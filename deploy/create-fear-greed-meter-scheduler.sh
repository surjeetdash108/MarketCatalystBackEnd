#!/usr/bin/env bash
#
# Fear & Greed scrape (https://feargreedmeter.com/) every 4 hours.
#
# OIDC POST to /sync/fear-greed-meter/run on the worker (see
# src/sync/fear-greed-meter.job.ts): one 20-second HTTP fetch and a Firestore
# write, awaited inline. Same pattern as create-websub-scheduler.sh.
#
# Idempotent: creates the scheduler job, or updates it if it already exists.
# Cloud Scheduler is NOT touched by a code deploy — run this once against the
# project, AFTER the worker revision that contains the job is live (until then
# the POST is a 404). Until it exists, a read of /market-data/market-sentiment
# re-runs the job once the stored value is 4 hours old.
#
# Usage:
#   PROJECT_ID=market-catalyst-502415 #   REGION=us-central1 #   SERVICE_URL=https://market-catalyst-backend-xxxxx-uc.a.run.app #   INVOKER_SA=scheduler-invoker@market-catalyst-502415.iam.gserviceaccount.com #   ./deploy/create-fear-greed-meter-scheduler.sh
#
set -euo pipefail

: "${PROJECT_ID:?set PROJECT_ID}"
: "${REGION:?set REGION (e.g. us-central1)}"
: "${SERVICE_URL:?set SERVICE_URL (the worker Cloud Run https URL)}"
: "${INVOKER_SA:?set INVOKER_SA (service account email with roles/run.invoker)}"

NAME="sync-fear-greed-meter"
SCHEDULE="0 */4 * * *"   # every 4 hours — keep in step with common/job-manifest.ts
TZ_NAME="America/New_York"
URI="${SERVICE_URL%/}/sync/fear-greed-meter/run"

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

echo "✔ ${NAME} ${action}d. Fire it once now to verify:"
echo "  gcloud scheduler jobs run ${NAME} --project=${PROJECT_ID} --location=${REGION}"

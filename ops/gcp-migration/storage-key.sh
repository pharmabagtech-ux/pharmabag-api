#!/bin/bash
# Run in Cloud Shell. Creates the API's storage identity (access to the two
# Pharmabag buckets only) and an HMAC key that is written straight to the API
# VM (/root/secrets/gcs-hmac.json). The secret is never displayed.
set -euo pipefail
P=$(gcloud config get-value project 2>/dev/null)
SA=pharmabag-app@$P.iam.gserviceaccount.com
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  gcloud iam service-accounts create pharmabag-app --display-name="Pharmabag API storage"
for b in pharmabag-assets-de22a5d5 pharmabag-private-de22a5d5; do
  gcloud storage buckets add-iam-policy-binding "gs://$b" --member="serviceAccount:$SA" \
    --role=roles/storage.objectAdmin --format=none
done
if gcloud compute ssh pharmabag-api --zone=asia-south1-a --quiet --command='sudo test -s /root/secrets/gcs-hmac.json' 2>/dev/null; then
  echo "HMAC_ALREADY_STORED"; exit 0
fi
gcloud storage hmac create "$SA" --format=json \
  | gcloud compute ssh pharmabag-api --zone=asia-south1-a --quiet \
      --command='sudo install -d -m 700 /root/secrets && sudo tee /root/secrets/gcs-hmac.json >/dev/null && sudo chmod 600 /root/secrets/gcs-hmac.json && echo HMAC_STORED'

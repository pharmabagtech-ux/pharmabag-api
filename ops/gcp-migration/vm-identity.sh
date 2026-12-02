#!/bin/bash
# Run in Cloud Shell. Gives the API VM its own storage identity (no keys):
# service account "pharmabag-app" with access to the two Pharmabag buckets
# only, able to sign short-lived links for private documents. The VM is
# briefly stopped to attach it (its static IP is kept).
set -euo pipefail
P=$(gcloud config get-value project 2>/dev/null)
Z=asia-south1-a
SA=pharmabag-app@$P.iam.gserviceaccount.com
gcloud services enable iamcredentials.googleapis.com
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  gcloud iam service-accounts create pharmabag-app --display-name="Pharmabag API storage"
for b in pharmabag-assets-de22a5d5 pharmabag-private-de22a5d5; do
  gcloud storage buckets add-iam-policy-binding "gs://$b" --member="serviceAccount:$SA" \
    --role=roles/storage.objectAdmin --format=none
done
# allow the account to sign its own V4 links (no private key involved)
gcloud iam service-accounts add-iam-policy-binding "$SA" --member="serviceAccount:$SA" \
  --role=roles/iam.serviceAccountTokenCreator --format=none
CUR=$(gcloud compute instances describe pharmabag-api --zone=$Z --format='value(serviceAccounts[0].email)')
if [ "$CUR" != "$SA" ]; then
  gcloud compute instances stop pharmabag-api --zone=$Z --quiet
  gcloud compute instances set-service-account pharmabag-api --zone=$Z \
    --service-account="$SA" --scopes=cloud-platform
  gcloud compute instances start pharmabag-api --zone=$Z --quiet
fi
gcloud compute ssh pharmabag-api --zone=$Z --quiet --command='sudo rm -f /root/secrets/gcs-hmac.json' </dev/null || true
echo "IDENTITY_READY $(gcloud compute instances describe pharmabag-api --zone=$Z --format='value(serviceAccounts[0].email,status,networkInterfaces[0].accessConfigs[0].natIP)')"

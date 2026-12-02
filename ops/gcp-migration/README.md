# AWS → GCP migration scripts (Pharmabag)

Operational scripts used to move Pharmabag from AWS (ap-south-1) to Google
Cloud (asia-south1). They contain no secrets: every password and key stays on
the servers and is never printed.

| Script | Where it runs | What it does |
|---|---|---|
| `vm-setup.sh api\|frontend` | GCP VM (sudo) | Swap, nginx, certbot, Node 20 + PM2 + Redis (api) or Docker (frontend) |
| `vm-identity.sh` | Cloud Shell | Keyless storage identity for the API VM (two buckets only) |
| `receive-key.sh` | GCP VM (sudo) | Accepts a one-off public key that can only write `~/from-aws.tgz` |
| `push-from-aws.sh api\|frontend <ip>` | AWS server | Streams `.env`, nginx config and TLS certs to the GCP VM over SSH |
| `storage-selftest.sh` | GCP API VM (sudo) | Checks keyless storage: write, copy, signed private link |
| `api-deploy.sh` | GCP API VM (sudo) | Settings → Cloud SQL + GCS, build, PM2, nginx |
| `frontend-deploy.sh` | GCP frontend VM (sudo) | Settings, Docker builds, nginx |

## Switch-over (cutover)

| Script | Where | What it does |
|---|---|---|
| `prep-public-bucket.sh` | GCP API VM | Keeps only upload folders in the public bucket; everything else to private |
| `media-setup.sh` | GCP frontend VM | `media.pharmabag.in` → public bucket, cached, TLS |
| `aws-switch.sh maintenance\|forward <ip>\|restore` | AWS servers | 503 maintenance, forward all traffic to GCP, or exact rollback |
| `final-copy.sh [db]` | GCP API VM | Final RDS → Cloud SQL copy, row-count check, start API |
| `probe-services.sh` | GCP API VM | OTP gateway + GST service reachable from GCP (no SMS sent to anyone) |

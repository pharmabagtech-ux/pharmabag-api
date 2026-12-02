#!/bin/bash
# Run on an AWS Pharmabag server (as ubuntu). Streams this server's app
# settings, nginx config and TLS certificates straight to the new GCP VM over
# SSH. Nothing is printed and nothing is written to this server's disk.
# Usage: bash push-from-aws.sh api|frontend <gcp-ip>
set -uo pipefail
ROLE=${1:?}; DEST=${2:?}
case $ROLE in
  api) FILES="home/ubuntu/pharmabag-api/.env" ;;
  frontend) FILES="home/ubuntu/project-pharmabag-web/docker-compose.yaml home/ubuntu/project-pharmabag-web/pharmabag-web/apps/buyer/.env home/ubuntu/project-pharmabag-web/pharmabag-web/apps/seller/.env" ;;
  *) echo "role must be api or frontend"; exit 1 ;;
esac
KEY=$HOME/.ssh/to_gcp
[ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -f "$KEY" -C pharmabag-aws-to-gcp
echo "Key fingerprint: $(ssh-keygen -lf "$KEY.pub" | awk '{print $2}')"
echo "Sending public key to $DEST ..."
for i in $(seq 1 24); do (cat "$KEY.pub" > "/dev/tcp/$DEST/80") 2>/dev/null && break; sleep 5; done
sleep 5
echo "Streaming settings bundle ..."
for i in $(seq 1 12); do
  if sudo tar czf - --ignore-failed-read -C / $FILES home/ubuntu/.ssh/authorized_keys \
        etc/nginx/nginx.conf etc/nginx/conf.d etc/nginx/sites-available etc/nginx/sites-enabled etc/letsencrypt 2>/dev/null \
     | ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 \
           -o BatchMode=yes "ubuntu@$DEST" 2>/dev/null; then
    rm -f "$KEY" "$KEY.pub"; echo "PUSH_DONE"; exit 0
  fi
  sleep 5
done
echo "PUSH_FAILED"; exit 1

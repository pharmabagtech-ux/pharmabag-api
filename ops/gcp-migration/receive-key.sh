#!/bin/bash
# Run on a GCP VM. Waits (max 15 min) on port 80 for the AWS server's one-off
# PUBLIC key and authorises it for exactly one action: writing
# /home/ubuntu/from-aws.tgz. It cannot open a shell or run anything else.
set -euo pipefail
systemctl stop nginx
trap 'systemctl start nginx' EXIT
echo "Waiting for the AWS server's public key on port 80 (max 15 min)..."
timeout 900 nc -l 80 > /tmp/aws.pub || true
KEY=$(head -1 /tmp/aws.pub | tr -d '\r')
rm -f /tmp/aws.pub
if ! [[ "$KEY" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+\ pharmabag-aws-to-gcp$ ]]; then
  echo "KEY_REJECTED (nothing valid received)"; exit 1
fi
AK=/home/ubuntu/.ssh/authorized_keys
install -d -m 700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
touch "$AK"; chown ubuntu:ubuntu "$AK"; chmod 600 "$AK"
sed -i '/pharmabag-aws-to-gcp$/d' "$AK"
echo "restrict,command=\"umask 077; cat > /home/ubuntu/from-aws.tgz\" $KEY" >> "$AK"
echo "KEY_INSTALLED $(ssh-keygen -lf <(echo "$KEY") | awk '{print $2}')"

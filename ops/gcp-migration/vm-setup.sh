#!/bin/bash
# One-time setup of a fresh Debian 12 GCP VM for Pharmabag. Safe to re-run.
# Usage: sudo bash vm-setup.sh api|frontend
set -euo pipefail
ROLE=${1:?usage: vm-setup.sh api|frontend}
export DEBIAN_FRONTEND=noninteractive

swap_gb=2; [ "$ROLE" = frontend ] && swap_gb=4
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  fallocate -l "${swap_gb}G" /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

apt-get update -qq
apt-get install -y -qq git curl ca-certificates gnupg netcat-openbsd nginx certbot \
  python3-certbot-nginx postgresql-client >/dev/null

id ubuntu >/dev/null 2>&1 || useradd -m -s /bin/bash ubuntu
install -d -m 700 -o ubuntu -g ubuntu /home/ubuntu/.ssh

if [ "$ROLE" = api ]; then
  if ! command -v node >/dev/null || ! node -v | grep -q '^v20\.'; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null 2>&1
    apt-get install -y -qq nodejs >/dev/null
  fi
  apt-get install -y -qq redis-server >/dev/null
  systemctl enable --now redis-server >/dev/null 2>&1
  command -v pm2 >/dev/null || npm install -g pm2@latest >/dev/null 2>&1
else
  command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh >/dev/null 2>&1
  usermod -aG docker ubuntu
fi

rm -f /etc/nginx/sites-enabled/default
systemctl enable nginx >/dev/null 2>&1
systemctl reload nginx 2>/dev/null || systemctl restart nginx
echo "SETUP_DONE role=$ROLE node=$(node -v 2>/dev/null || echo none)" \
  "docker=$(docker --version 2>/dev/null | cut -d, -f1 | awk '{print $3}' || echo none)" \
  "swap=$(swapon --show=SIZE --noheadings | head -1)"

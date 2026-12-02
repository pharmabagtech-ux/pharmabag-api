#!/bin/bash
# Run on an AWS Pharmabag server (sudo). nginx control for the switch-over:
#   maintenance       visitors briefly get "503, retry in 2 minutes" (SEO-safe)
#   forward <gcp-ip>  every request is passed to the new GCP server over HTTPS
#   restore           back exactly to the original configuration (rollback)
set -euo pipefail
MODE=${1:?usage: aws-switch.sh maintenance|forward <ip>|restore}; GCP=${2:-}
HERE=$(cd "$(dirname "$0")" && pwd)
BK=/root/nginx-before-gcp
SNIP=/etc/nginx/snippets/pb-switch.conf
mapfile -t SITES < <(grep -lE 'pharmabag\.in' /etc/nginx/sites-available/*)
[ ${#SITES[@]} -gt 0 ] || { echo "no pharmabag sites found"; exit 1; }
[ -d $BK ] || { mkdir -p $BK; cp -a /etc/nginx/sites-available $BK/; echo "original config saved to $BK"; }
mkdir -p /etc/nginx/snippets
restore_all() { cp -a $BK/sites-available/. /etc/nginx/sites-available/; : > $SNIP; nginx -t >/dev/null 2>&1 && systemctl reload nginx; }
case $MODE in
  maintenance)
    printf 'add_header Retry-After 120 always;\nreturn 503;\n' > $SNIP
    for f in "${SITES[@]}"; do python3 "$HERE/nginx_switch.py" include "$f"; done ;;
  forward)
    [ -n "$GCP" ] || { echo "need the GCP server IP"; exit 1; }
    for f in "${SITES[@]}"; do
      cp "$BK/sites-available/$(basename "$f")" "$f"
      python3 "$HERE/nginx_switch.py" forward "$f" "$GCP"
    done
    : > $SNIP ;;
  restore) restore_all; echo "SWITCH_restore OK"; exit 0 ;;
  *) echo "unknown mode"; exit 1 ;;
esac
if nginx -t 2>/tmp/nginx-t.log; then
  systemctl reload nginx; echo "SWITCH_$MODE OK"
else
  cat /tmp/nginx-t.log; restore_all; echo "SWITCH_FAILED (original config restored)"; exit 1
fi

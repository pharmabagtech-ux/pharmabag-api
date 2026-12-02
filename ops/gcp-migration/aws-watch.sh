#!/bin/bash
# Run on an AWS Pharmabag server (sudo), in the background, before the switch.
# Polls a signal file in Google Cloud Storage that only the migration
# identities can write, and applies aws-switch.sh when it changes:
#   maintenance | forward:<gcp-ip> | restore
# Does nothing until a signal appears; stops by itself after 3 hours.
set -uo pipefail
ROLE=${1:?usage: aws-watch.sh api|frontend}
HERE=$(cd "$(dirname "$0")" && pwd)
URL="https://storage.googleapis.com/pharmabag-assets-de22a5d5/ops/switch-$ROLE.txt"
LOG=/var/log/pb-switch.log
last=""
end=$((SECONDS + 10800))
echo "$(date -Is) watcher started for $ROLE" >> $LOG
while [ $SECONDS -lt $end ]; do
  want=$(curl -fsS -m 5 -H 'Cache-Control: no-cache' "$URL?t=$(date +%s%N)" 2>/dev/null | tr -dc 'a-z0-9.:' || true)
  case "$want" in maintenance|restore|forward:[0-9]*) ;; *) want="" ;; esac
  if [ -n "$want" ] && [ "$want" != "$last" ]; then
    mode=${want%%:*}; ip=${want#*:}
    echo "$(date -Is) applying $want" >> $LOG
    if [ "$mode" = forward ]; then bash "$HERE/aws-switch.sh" forward "$ip" >> $LOG 2>&1
    else bash "$HERE/aws-switch.sh" "$mode" >> $LOG 2>&1; fi
    last=$want
  fi
  sleep 2
done
echo "$(date -Is) watcher stopped" >> $LOG

#!/bin/bash
# Run on the GCP API VM (sudo) DURING the switch-over, after the AWS API is in
# maintenance (no new writes). Copies the live database from AWS RDS into a
# fresh Cloud SQL database, checks every table's row count, then points the
# GCP API at it and starts it (NO_START=1: rehearsal, API untouched). No passwords are typed or shown.
set -euo pipefail
NEWDB=${1:-pharmabag_live}
APP=/home/ubuntu/pharmabag-api
export PGSSLMODE=require PGCONNECT_TIMEOUT=15
geturl() { grep -E '^DATABASE_URL=' "$1" | head -1 | cut -d= -f2- | sed -E "s/^[\"']//; s/[\"']\$//"; }
libpq() { python3 -c 'import sys,urllib.parse as u; p=u.urlsplit(sys.argv[1]); db=sys.argv[2] if len(sys.argv)>2 else p.path.lstrip("/"); print(u.urlunsplit((p.scheme,p.netloc,"/"+db,"","")))' "$@"; }
SRC=$(libpq "$(geturl $APP/.env.from-aws)")
DST=$(libpq "$(geturl $APP/.env)" "$NEWDB")

psql "$SRC" -Atc 'select 1' >/dev/null || { echo "cannot reach AWS RDS"; exit 1; }
psql "$DST" -Atc 'select 1' >/dev/null || { echo "cannot reach Cloud SQL database $NEWDB (create it first)"; exit 1; }
[ "$(psql "$DST" -Atc "select count(*) from information_schema.tables where table_schema='public'")" = 0 ] \
  || { echo "$NEWDB is not empty; stopping so nothing is overwritten"; exit 1; }

echo "== Copying live database (AWS is only read)"
T0=$(date +%s)
pg_dump "$SRC" -Fc --no-owner --no-acl | pg_restore -d "$DST" --no-owner --no-acl 2>/tmp/final-restore.log || true
echo "copied in $(( $(date +%s) - T0 ))s; restore error lines: $(grep -c 'error:' /tmp/final-restore.log || true)"
grep 'error:' /tmp/final-restore.log | head -3 || true

echo "== Row counts, table by table"
Q="select 'select * from (' || string_agg(format('select %L as t, count(*) as n from public.%I', table_name, table_name), ' union all ') || ') x order by 1' from information_schema.tables where table_schema='public' and table_type='BASE TABLE'"
psql "$SRC" -AtF ' ' -c "$(psql "$SRC" -Atc "$Q")" > /tmp/final-src.txt
psql "$DST" -AtF ' ' -c "$(psql "$DST" -Atc "$Q")" > /tmp/final-dst.txt
if ! diff /tmp/final-src.txt /tmp/final-dst.txt; then echo "FINAL_COPY_MISMATCH - not switching"; exit 1; fi
echo "MATCH: $(wc -l < /tmp/final-src.txt) tables, $(awk '{s+=$2} END{print s}' /tmp/final-src.txt) rows identical"

if [ "${NO_START:-0}" = 1 ]; then
  rm -f /tmp/final-src.txt /tmp/final-dst.txt
  echo "REHEARSAL_OK (NO_START=1: API not touched)"; exit 0
fi

echo "== Point the GCP API at $NEWDB and start it"
python3 - "$APP/.env" "$NEWDB" <<'PY'
import sys, re, urllib.parse as u
path, db = sys.argv[1], sys.argv[2]
lines = open(path).read().split('\n')
for i, l in enumerate(lines):
    if l.startswith('DATABASE_URL='):
        v = l.split('=', 1)[1].strip().strip('"\'')
        p = u.urlsplit(v)
        lines[i] = 'DATABASE_URL="' + u.urlunsplit((p.scheme, p.netloc, '/' + db, p.query, '')) + '"'
open(path, 'w').write('\n'.join(lines))
PY
sudo -u ubuntu -H bash -c "cd $APP && (pm2 describe pharmabag-api >/dev/null 2>&1 && pm2 restart pharmabag-api --update-env || pm2 start dist/src/main.js --name pharmabag-api) && pm2 save" >/dev/null
sleep 8
echo "API health: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health)"
rm -f /tmp/final-src.txt /tmp/final-dst.txt
echo "FINAL_COPY_OK"

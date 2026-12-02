#!/bin/bash
# Run on the GCP API VM:  sudo bash api-deploy.sh
# Installs the settings bundle pushed from AWS, points the API at Cloud SQL and
# Google Cloud Storage, builds it and starts it with PM2 behind nginx.
# Asks ONCE, hidden, for the Cloud SQL password. Safe to re-run.
set -euo pipefail
cd "$(dirname "$0")"; source ./common.sh
SQL_IP=${SQL_IP:-35.244.60.16}
PUB=${PUB:-pharmabag-assets-de22a5d5}
PRIV=${PRIV:-pharmabag-private-de22a5d5}
MEDIA=${MEDIA:-https://media.pharmabag.in}
BRANCH=${BRANCH:-feat/gcs-object-storage}
APP=$H/pharmabag-api
as_u() { sudo -u ubuntu -H bash -c "$1"; }

unpack_bundle
[ -f $APP/.env.from-aws ] || [ -d $STAGE ] || { echo "No settings bundle from AWS yet"; exit 1; }
[ -s /root/secrets/gcs-hmac.json ] || { echo "Storage key missing (/root/secrets/gcs-hmac.json)"; exit 1; }

echo "== Code ($BRANCH)"
if [ -d $APP/.git ]; then
  as_u "git -C $APP fetch -q --depth 1 origin $BRANCH && git -C $APP checkout -q -B $BRANCH FETCH_HEAD"
else
  as_u "git clone -q --depth 1 -b $BRANCH https://github.com/pharmabagtech-ux/pharmabag-api $APP"
fi
[ -f $APP/.env.from-aws ] || install -m 600 -o ubuntu -g ubuntu $STAGE/home/ubuntu/pharmabag-api/.env $APP/.env.from-aws

echo "== Settings (database -> Cloud SQL, storage -> GCS)"
read -rsp "GCP Cloud SQL password (user pharmabag): " PW </dev/tty; echo
PW="$PW" SQL_IP=$SQL_IP PUB=$PUB PRIV=$PRIV MEDIA=$MEDIA \
python3 - $APP/.env.from-aws $APP/.env /root/secrets/gcs-hmac.json <<'PY'
import json, os, sys, urllib.parse as up
src, dst, hmac_path = sys.argv[1:4]
h = json.load(open(hmac_path))
acc = h.get('accessId') or h.get('metadata', {}).get('accessId')
sec = h.get('secret')
assert acc and sec, 'storage key file incomplete'
out = []
for line in open(src).read().splitlines():
    key = line.split('=', 1)[0].strip() if '=' in line and not line.lstrip().startswith('#') else ''
    if key.startswith('STORAGE_'):
        continue
    if key == 'DATABASE_URL':
        old = line.split('=', 1)[1].strip().strip('"\'')
        q = {k: v[0] for k, v in up.parse_qs(up.urlsplit(old).query).items()}
        q['sslmode'] = 'require'
        pw = up.quote(os.environ['PW'], safe='')
        line = f'DATABASE_URL="postgresql://pharmabag:{pw}@{os.environ["SQL_IP"]}:5432/pharmabag?{up.urlencode(q)}"'
    out.append(line)
out += ['', '# Google Cloud Storage (S3-compatible API)',
        'STORAGE_ENDPOINT=https://storage.googleapis.com',
        f'STORAGE_ACCESS_KEY_ID={acc}', f'STORAGE_SECRET_ACCESS_KEY={sec}',
        f'STORAGE_BUCKET={os.environ["PUB"]}', f'STORAGE_PRIVATE_BUCKET={os.environ["PRIV"]}',
        f'STORAGE_PUBLIC_BASE_URL={os.environ["MEDIA"]}']
fd = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, ('\n'.join(out) + '\n').encode()); os.close(fd)
PY
unset PW
chown ubuntu:ubuntu $APP/.env; chmod 600 $APP/.env

echo "== Install + build (a few minutes)"
as_u "cd $APP && npm ci --no-audit --no-fund && npx prisma generate && npm run build" > /tmp/api-build.log 2>&1 \
  || { tail -30 /tmp/api-build.log; exit 1; }

echo "== Database check"
if ! as_u "cd $APP && npx prisma migrate status" > /tmp/prisma-status.log 2>&1; then
  if grep -qiE 'certificate|tls|ssl' /tmp/prisma-status.log; then
    sed -i '/^DATABASE_URL=/ s/"$/\&sslaccept=accept_invalid_certs"/' $APP/.env
    as_u "cd $APP && npx prisma migrate status" > /tmp/prisma-status.log 2>&1 || { tail -15 /tmp/prisma-status.log; exit 1; }
  else
    tail -15 /tmp/prisma-status.log; exit 1
  fi
fi
grep -iE 'up to date|migrations found' /tmp/prisma-status.log | head -2

echo "== Start with PM2"
as_u "cd $APP && (pm2 describe pharmabag-api >/dev/null 2>&1 && pm2 restart pharmabag-api --update-env || pm2 start dist/src/main.js --name pharmabag-api) && pm2 save" >/dev/null
pm2 startup systemd -u ubuntu --hp $H >/dev/null 2>&1 || true

echo "== nginx + TLS"
install_nginx_and_certs 'api\.pharmabag\.in'
merge_authorized_keys
rm -rf $STAGE

sleep 8
echo "== Tests"
echo "API health (direct):    $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health)"
echo "API health (nginx+TLS): $(curl -sk -o /dev/null -w '%{http_code}' --resolve api.pharmabag.in:443:127.0.0.1 https://api.pharmabag.in/api/health)"
echo "API_DEPLOY_DONE"

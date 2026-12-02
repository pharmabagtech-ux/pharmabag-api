#!/bin/bash
# Run on the GCP frontend VM:  sudo bash frontend-deploy.sh   (about 15 min)
# Installs the settings bundle pushed from AWS, builds the buyer, seller and
# admin containers exactly as on AWS, and serves them through nginx + TLS.
set -euo pipefail
cd "$(dirname "$0")"; source ./common.sh
ROOT=$H/project-pharmabag-web; WEB=$ROOT/pharmabag-web

unpack_bundle
[ -d $STAGE ] || [ -f $ROOT/docker-compose.yaml ] || { echo "No settings bundle from AWS yet"; exit 1; }

echo "== Code"
install -d -o ubuntu -g ubuntu $ROOT
if [ -d $WEB/.git ]; then sudo -u ubuntu git -C $WEB pull -q --ff-only
else sudo -u ubuntu git clone -q --depth 1 https://github.com/pharmabagtech-ux/pharmabag-web $WEB; fi

if [ -d $STAGE ]; then
  echo "== Settings"
  install -m 644 -o ubuntu -g ubuntu $STAGE/home/ubuntu/project-pharmabag-web/docker-compose.yaml $ROOT/docker-compose.yaml
  for a in buyer seller; do
    f=$STAGE/home/ubuntu/project-pharmabag-web/pharmabag-web/apps/$a/.env
    [ -f $f ] && install -m 600 -o ubuntu -g ubuntu $f $WEB/apps/$a/.env
  done
  echo "== nginx + TLS"
  install_nginx_and_certs '(www\.|seller\.|admin\.)?pharmabag\.in'
  merge_authorized_keys
  rm -rf $STAGE
fi

echo "== Build containers one at a time (about 15 min)"
cd $ROOT
for s in $(docker compose config --services); do
  echo "building $s ..."
  docker compose build "$s" >> /tmp/compose-build.log 2>&1 || { tail -30 /tmp/compose-build.log; exit 1; }
done
docker compose up -d --remove-orphans
docker image prune -f >/dev/null

sleep 15
echo "== Tests (through nginx + TLS on this server)"
for host in pharmabag.in www.pharmabag.in seller.pharmabag.in admin.pharmabag.in; do
  printf '%-22s %s\n' "$host" "$(curl -sk -o /dev/null -w '%{http_code} %{redirect_url}' --resolve $host:443:127.0.0.1 https://$host/)"
done
printf '%-22s %s\n' "http://pharmabag.in" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --resolve pharmabag.in:80:127.0.0.1 http://pharmabag.in/)"
echo "FRONTEND_DEPLOY_DONE"

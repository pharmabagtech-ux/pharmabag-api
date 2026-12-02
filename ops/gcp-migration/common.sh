# Shared helpers for the deploy scripts (sourced, not run directly).
H=/home/ubuntu
STAGE=/root/from-aws

unpack_bundle() {
  if [ -s $H/from-aws.tgz ]; then
    rm -rf $STAGE; mkdir -p $STAGE
    tar xzf $H/from-aws.tgz -C $STAGE
    shred -u $H/from-aws.tgz
  fi
}

install_nginx_and_certs() {  # $1 = regex of server_name lines to keep
  [ -d $STAGE/etc/letsencrypt ] && cp -a $STAGE/etc/letsencrypt/. /etc/letsencrypt/
  [ -d $STAGE/etc/nginx/conf.d ] && cp -n $STAGE/etc/nginx/conf.d/* /etc/nginx/conf.d/ 2>/dev/null || true
  for f in $STAGE/etc/nginx/sites-available/*; do
    [ -f "$f" ] || continue
    if grep -Eq "server_name[[:space:]]+($1);" "$f"; then
      cp "$f" /etc/nginx/sites-available/
      ln -sf "/etc/nginx/sites-available/$(basename "$f")" /etc/nginx/sites-enabled/
      echo "nginx site installed: $(basename "$f")"
    fi
  done
  # The AWS config uses Brotli compression; add the module, or fall back to
  # the gzip settings already in the config if this distro doesn't ship it.
  if grep -RqsE '^[[:space:]]*brotli' /etc/nginx/sites-enabled/ /etc/nginx/conf.d/; then
    apt-get install -y -qq libnginx-mod-http-brotli-filter libnginx-mod-http-brotli-static >/dev/null 2>&1 || true
    if grep -q 'unknown directive "brotli' <(nginx -t 2>&1); then
      sed -i -E 's/^([[:space:]]*)(brotli[a-z_]*[[:space:]])/\1# \2/' /etc/nginx/sites-available/* /etc/nginx/conf.d/*.conf 2>/dev/null || true
      echo "note: Brotli module not available here; Brotli lines commented out (gzip stays on)"
    fi
  fi
  # Newer nginx (AWS) writes "http2 on;"; Debian's nginx 1.22 expresses the
  # same thing on the listen line. Convert so HTTP/2 stays enabled.
  if grep -q 'unknown directive "http2"' <(nginx -t 2>&1); then
    for f in /etc/nginx/sites-available/*; do
      grep -qE '^[[:space:]]*http2[[:space:]]+on;' "$f" || continue
      sed -i -E '/^[[:space:]]*http2[[:space:]]+on;/d' "$f"
      sed -i -E 's/(listen[[:space:]]+(\[::\]:)?443[[:space:]]+ssl)([[:space:]]*;)/\1 http2\3/' "$f"
      echo "note: converted 'http2 on;' to 'listen 443 ssl http2;' in $(basename "$f")"
    done
  fi
  # Cache folders referenced by proxy_cache_path (e.g. the image cache).
  grep -RhoE 'proxy_cache_path[[:space:]]+[^[:space:];]+' /etc/nginx/ 2>/dev/null \
    | awk '{print $2}' | sort -u | while read -r d; do
      mkdir -p "$d" && chown www-data:www-data "$d" "$(dirname "$d")"
    done || true
  if ! nginx -t >/dev/null 2>&1 && [ -f $STAGE/etc/nginx/nginx.conf ]; then
    cp /etc/nginx/nginx.conf /etc/nginx/nginx.conf.debian
    cp $STAGE/etc/nginx/nginx.conf /etc/nginx/nginx.conf
    nginx -t >/dev/null 2>&1 || cp /etc/nginx/nginx.conf.debian /etc/nginx/nginx.conf
  fi
  nginx -t && systemctl reload nginx
}

merge_authorized_keys() {  # keep CI deploy keys; drop the one-off migration key
  local src=$STAGE/home/ubuntu/.ssh/authorized_keys ak=$H/.ssh/authorized_keys
  touch $ak
  if [ -f $src ]; then
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      case "$line" in *pharmabag-aws-to-gcp*) continue ;; esac
      grep -qxF "$line" $ak || echo "$line" >> $ak
    done < $src
  fi
  sed -i '/pharmabag-aws-to-gcp$/d' $ak
  chown ubuntu:ubuntu $ak; chmod 600 $ak
}

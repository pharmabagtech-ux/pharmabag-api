#!/bin/bash
# Run on the GCP frontend VM (sudo) once media.pharmabag.in points to it.
# Serves new uploads from the public GCS bucket under your own domain, cached.
set -euo pipefail
BUCKET=${1:-pharmabag-assets-de22a5d5}
mkdir -p /var/cache/nginx/pb_media && chown -R www-data:www-data /var/cache/nginx
cat > /etc/nginx/sites-available/pharmabag-media <<CONF
proxy_cache_path /var/cache/nginx/pb_media levels=1:2 keys_zone=pb_media:20m max_size=2g inactive=30d use_temp_path=off;
server {
    listen 80;
    listen [::]:80;
    server_name media.pharmabag.in;
    location / {
        limit_except GET HEAD { deny all; }
        proxy_pass https://storage.googleapis.com/$BUCKET/;
        proxy_set_header Host storage.googleapis.com;
        proxy_ssl_server_name on;
        proxy_ssl_name storage.googleapis.com;
        proxy_set_header Cookie "";
        proxy_hide_header Set-Cookie;
        proxy_cache pb_media;
        proxy_cache_valid 200 1d;
        proxy_cache_valid 404 1m;
        add_header Cache-Control "public, max-age=86400" always;
        add_header X-Cache \$upstream_cache_status always;
    }
}
CONF
ln -sf /etc/nginx/sites-available/pharmabag-media /etc/nginx/sites-enabled/pharmabag-media
nginx -t && systemctl reload nginx
certbot --nginx -d media.pharmabag.in --non-interactive --redirect --keep-until-expiring 2>&1 | tail -3
echo "media check: $(curl -s -o /dev/null -w '%{http_code}' https://media.pharmabag.in/healthcheck-missing.txt) (404 expected for a missing file)"
echo "MEDIA_SETUP_DONE"

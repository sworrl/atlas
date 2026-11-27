#!/bin/sh
# Build on the atlas CT and install. Run from the repo root on any LAN machine:
#   scripts/deploy.sh [root@atlas.local]
set -eu
HOST=${1:-root@atlas.local}
# The viewer UI (web/, science page) is deployed by its own workflow. Set
# DEPLOY_WEB=1 to also push web/ and geomath/web/ from this checkout.
DEPLOY_WEB=${DEPLOY_WEB:-0}
rsync -a --delete --exclude .git --exclude node_modules ./ "$HOST:/root/build/atlas/"
ssh "$HOST" "DEPLOY_WEB=$DEPLOY_WEB sh -s" <<'REMOTE'
set -eu
# Don't restart while another workflow is mid-deploy of the viewer.
if [ -n "$(find /opt/atlas/web -newermt '-2 minutes' -print -quit 2>/dev/null)" ]; then
  echo "refusing: /opt/atlas/web was written in the last 2 minutes (UI deploy in flight?)" >&2; exit 1
fi
cd /root/build/atlas
export GOTOOLCHAIN=auto
go build -trimpath -ldflags "-s -w" -o /root/build/atlasd ./cmd/atlasd
id atlas >/dev/null 2>&1 || useradd --system --home /var/lib/atlas --shell /usr/sbin/nologin atlas
usermod -aG caddy atlas   # read /etc/atlas/tls (HTTP/3 + WebTransport listener in atlasd)
install -d -o atlas -g atlas /var/lib/atlas /srv/atlas/bulk/raster /srv/atlas/bulk/sci
chown atlas:atlas /srv/atlas/hot /srv/atlas/bulk /srv/atlas/bulk/raster
install -m 755 /root/build/atlasd /usr/local/bin/atlasd.new && mv /usr/local/bin/atlasd.new /usr/local/bin/atlasd
install -d /etc/atlas /opt/atlas/web /var/log/caddy
install -d -o atlas -g atlas /etc/atlas/worksheets
[ -f /etc/atlas/atlas.json ] || install -m 644 deploy/atlas.json /etc/atlas/atlas.json
# web: app + vendored libs + generated styles
if [ "$DEPLOY_WEB" = 1 ]; then
rsync -a --delete --exclude vendor --exclude fonts --exclude sprites --exclude styles --exclude next web/ /opt/atlas/web/
fi
install -d /opt/atlas/web/vendor/maplibre-gl /opt/atlas/web/styles
[ -f /opt/atlas/web/vendor/maplibre-gl/maplibre-gl.mjs ] || cp /root/build/webdeps/node_modules/maplibre-gl/dist/maplibre-gl.mjs /root/build/webdeps/node_modules/maplibre-gl/dist/maplibre-gl-shared.mjs \
   /root/build/webdeps/node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs /root/build/webdeps/node_modules/maplibre-gl/dist/maplibre-gl.css \
   /root/build/webdeps/node_modules/maplibre-gl/LICENSE.txt /opt/atlas/web/vendor/maplibre-gl/
node scripts/build-styles.cjs /root/build/webdeps/node_modules /opt/atlas/web/styles >/dev/null
if [ ! -d /opt/atlas/web/fonts ]; then
  d=$(mktemp -d); tar xzf /root/build/assets.tgz -C "$d"; a=$(ls -d "$d"/basemaps-assets-*)
  cp -r "$a/fonts" /opt/atlas/web/fonts; cp -r "$a/sprites" /opt/atlas/web/sprites; rm -rf "$d"
fi
if [ "$DEPLOY_WEB" = 1 ] && [ -d geomath/web ]; then rsync -a --delete geomath/web/ /opt/atlas/science/; fi
install -m 644 deploy/atlasd.service deploy/atlas-cert-renew.service deploy/atlas-cert-renew.timer /etc/systemd/system/
install -m 755 deploy/atlas-cert-renew.sh /usr/local/sbin/atlas-cert-renew
install -m 755 deploy/atlas-cert-install.sh /usr/local/sbin/atlas-cert-install
install -m 755 deploy/atlas-daily-seed.sh /usr/local/sbin/atlas-daily-seed
install -m 644 deploy/atlas-daily-seed.service deploy/atlas-daily-seed.timer /etc/systemd/system/
[ -f /etc/atlas/scheduler.key ] || { runuser -u atlas -- atlasd keys create -name scheduler -scopes seed -note "daily GIBS seed timer" 2>/dev/null > /etc/atlas/scheduler.key; chmod 600 /etc/atlas/scheduler.key; }
install -m 644 deploy/Caddyfile /etc/caddy/Caddyfile
install -m 644 deploy/nftables.conf /etc/nftables.conf
[ -f /etc/atlas/tls/key.pem ] || /usr/local/sbin/atlas-cert-install
[ -f /etc/atlas/mtls/ca.crt ] || { install -d -m 700 /etc/atlas/mtls; openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
   -subj "/CN=atlas mTLS client CA" -keyout /etc/atlas/mtls/ca.key -out /etc/atlas/mtls/ca.crt 2>/dev/null; chmod 644 /etc/atlas/mtls/ca.crt; chmod 711 /etc/atlas/mtls; }
chown caddy:caddy /var/log/caddy
systemctl daemon-reload
systemctl enable --now nftables >/dev/null 2>&1; nft -f /etc/nftables.conf
systemctl enable atlas-cert-renew.timer atlasd caddy >/dev/null 2>&1
systemctl start atlas-cert-renew.timer
systemctl enable --now atlas-daily-seed.timer >/dev/null 2>&1
systemctl restart atlasd
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 && systemctl restart caddy
sleep 1; systemctl is-active atlasd caddy
REMOTE

#!/bin/sh
# Renews the Let's Encrypt cert for ATLAS_DOMAIN via Cloudflare DNS-01.
# Needs /etc/atlas/cloudflare.env with CLOUDFLARE_DNS_API_TOKEN and optional
# ATLAS_DOMAIN / ACME_EMAIL. Without it, it only logs remaining cert lifetime.
set -eu
DOMAIN=${ATLAS_DOMAIN:-atlas.example.com}
EMAIL=${ACME_EMAIL:-admin@example.com}
CRT="/etc/atlas/lego/certificates/${DOMAIN}.crt"
days_left() { echo $(( ( $(date -d "$(openssl x509 -enddate -noout -in "$CRT" | cut -d= -f2)" +%s) - $(date +%s) ) / 86400 )); }
if [ ! -f /etc/atlas/cloudflare.env ]; then
  d=$(days_left); logger -t atlas-cert "no /etc/atlas/cloudflare.env; cert expires in ${d} days (renew manually)"; exit 0
fi
set -a; . /etc/atlas/cloudflare.env; set +a
DOMAIN=${ATLAS_DOMAIN:-$DOMAIN}
EMAIL=${ACME_EMAIL:-$EMAIL}
lego run --accept-tos --email "$EMAIL" --dns cloudflare --dns.propagation.wait 90s \
  --path /etc/atlas/lego -d "$DOMAIN" --log.format text --deploy-hook /usr/local/sbin/atlas-cert-install

#!/bin/sh
# Copies the lego cert where Caddy (user caddy) can read it, then reloads Caddy.
set -eu
DOMAIN=${ATLAS_DOMAIN:-atlas.example.com}
install -d -m 750 -o root -g caddy /etc/atlas/tls
install -m 644 -o root -g caddy "/etc/atlas/lego/certificates/${DOMAIN}.crt" /etc/atlas/tls/fullchain.pem
install -m 640 -o root -g caddy "/etc/atlas/lego/certificates/${DOMAIN}.key" /etc/atlas/tls/key.pem
systemctl reload caddy 2>/dev/null || true

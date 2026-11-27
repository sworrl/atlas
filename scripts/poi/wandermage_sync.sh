#!/bin/sh
# Full WanderMage -> atlas sync: read-only export (wandermage_export.sh), then
# load on the atlas CT with the wandermage key stored there (root-only
# /root/.config/atlas/poi.env). Run from a host with SSH to the WanderMage host and to
# the atlas CT (today: the Mac). The atlas CT has no credentials for
# the WanderMage host on purpose.
set -eu
cd "$(dirname "$0")"
ATLAS=${ATLAS_HOST:-root@atlas.local}
./wandermage_export.sh "${WANDERMAGE_HOST:-root@wandermage.example.com}" "$ATLAS"
rsync -a ./ "$ATLAS:/usr/local/lib/atlas-poi/"
ssh "$ATLAS" 'set -a; . /root/.config/atlas/poi.env; set +a; ATLAS_KEY=$ATLAS_KEY_WANDERMAGE nice python3 -I /usr/local/lib/atlas-poi/poi_load.py wandermage'

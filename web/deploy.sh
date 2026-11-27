#!/bin/sh
# Deploy the viewer (web/ only) to the atlas CT without touching atlasd.
#   web/deploy.sh                 # live: /opt/atlas/web/
#   web/deploy.sh next            # staging: /opt/atlas/web/next/ (served at /next/)
#   HOST=root@atlas.local web/deploy.sh
# fonts/, sprites/ and styles/ are generated on the CT by scripts/deploy.sh and
# are left alone; so is the old unversioned vendor/maplibre-gl/ copy.
set -eu
HOST=${HOST:-root@atlas.local}
DIR=$(cd "$(dirname "$0")" && pwd)
case "${1:-live}" in
  live) DEST=/opt/atlas/web/ ;;
  next) DEST=/opt/atlas/web/next/ ;;
  *) echo "usage: $0 [live|next]" >&2; exit 2 ;;
esac
ssh "$HOST" "install -d $DEST"
rsync -rlt --delete \
  --exclude deploy.sh --exclude test/ --exclude .DS_Store \
  --exclude /fonts/ --exclude /sprites/ --exclude /styles/ --exclude /vendor/maplibre-gl/ --exclude /next/ \
  "$DIR/" "$HOST:$DEST"
echo "deployed web/ to $HOST:$DEST"

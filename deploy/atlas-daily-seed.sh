#!/bin/sh
# Daily: seed the newest GIBS true-colour day (CONUS z0-8, plus a 300 km
# z9 window around the current RV / BeaconFix position) so the viewer's date
# slider works offline wherever we are parked.
# Key: /etc/atlas/scheduler.key (seed scope). Override ATLAS_DOMAIN as needed.
set -eu
K=$(cat /etc/atlas/scheduler.key)
B=http://127.0.0.1:8080

# Query the live RV / BeaconFix position from spectranode.position (or spectranode.station)
CENTER=$(curl -sf -H "Host: ${ATLAS_DOMAIN:-atlas.example.com}" "$B/api/poi/layers/spectranode.position/features?limit=1" \
  | sed -n 's/.*"coordinates":\[\([-0-9.]*\),\([-0-9.]*\)\].*/[\1,\2]/p' | head -n 1)
if [ -z "$CENTER" ]; then
  CENTER=$(curl -sf -H "Host: ${ATLAS_DOMAIN:-atlas.example.com}" "$B/api/poi/layers/spectranode.station/features?limit=1" \
    | sed -n 's/.*"coordinates":\[\([-0-9.]*\),\([-0-9.]*\)\].*/[\1,\2]/p' | head -n 1)
fi

for l in gibs-viirs-truecolor gibs-modis-truecolor; do
  curl -s -X POST -H "X-Atlas-Key: $K" -H "Host: ${ATLAS_DOMAIN:-atlas.example.com}" "$B/api/seed" \
    -d "{\"name\":\"daily-$l-conus\",\"layers\":[\"$l\"],\"frames\":2,\"minzoom\":0,\"maxzoom\":8,\"bbox\":[-125,24,-66,50],\"priority\":4,\"workers\":2}" >/dev/null
  if [ -n "$CENTER" ]; then
    curl -s -X POST -H "X-Atlas-Key: $K" -H "Host: ${ATLAS_DOMAIN:-atlas.example.com}" "$B/api/seed" \
      -d "{\"name\":\"daily-$l-rv\",\"layers\":[\"$l\"],\"frames\":2,\"minzoom\":9,\"maxzoom\":9,\"center\":$CENTER,\"radius_km\":300,\"priority\":4,\"workers\":2}" >/dev/null
  fi
done

# Pre-seed the full zoom pyramid around the live RV / BeaconFix position so
# zooming from regional overview down to street/pad level (z10-z18) is instant.
if [ -n "$CENTER" ]; then
  curl -s -X POST -H "X-Atlas-Key: $K" -H "Host: ${ATLAS_DOMAIN:-atlas.example.com}" "$B/api/seed" \
    -d "{\"name\":\"rv-regional-z9-14\",\"layers\":[\"esri-clarity\",\"usgs-imagery\",\"usgs-topo\",\"usgs-shaded-relief\",\"terrain-global\"],\"minzoom\":9,\"maxzoom\":14,\"center\":$CENTER,\"radius_km\":120,\"priority\":2,\"workers\":8}" >/dev/null
  curl -s -X POST -H "X-Atlas-Key: $K" -H "Host: ${ATLAS_DOMAIN:-atlas.example.com}" "$B/api/seed" \
    -d "{\"name\":\"rv-local-z15-18\",\"layers\":[\"esri-clarity\",\"esri-imagery\",\"usgs-imagery\",\"usgs-topo\",\"naip\",\"terrain-global\"],\"minzoom\":15,\"maxzoom\":18,\"center\":$CENTER,\"radius_km\":25,\"priority\":1,\"workers\":8}" >/dev/null
fi
logger -t atlas-daily-seed "submitted daily GIBS + local RV pyramid seed jobs (center=${CENTER:-conus-only})"

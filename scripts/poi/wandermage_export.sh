#!/bin/sh
# Read-only export of WanderMage's open (OSM-derived) POI tables to CSV files
# on the atlas CT. Run from any host that can SSH to the WanderMage host (WanderMage
# lives in CT 616 there) and to the atlas CT. Nothing is written on the
# WanderMage side: every query runs with default_transaction_read_only=on,
# niced, one table at a time.
#
#   scripts/poi/wandermage_export.sh [wandermage_host] [atlas_host]
#
# Excluded on purpose (see docs/poi-sources.md): google_places_pois, yelp_pois,
# foursquare_pois (provider ToS forbid caching/redistribution), harvest_hosts and
# harvest_host_stays (Harvest Hosts member content, no redistribution grant),
# personal_pois, poi_marks, user_positions, weigh_ins, place_photos,
# overnight_reports, poi_user_* (user-tied), fuel_prices (regional averages, no points).
set -eu
WM_HOST=${1:-${WANDERMAGE_HOST:-root@wandermage.example.com}}
ATLAS=${2:-${ATLAS_HOST:-root@atlas.local}}
DEST=/srv/atlas/bulk/poi-src/wandermage
# Optional bounding box filter for dense regional layers; override WM_BBOX for your region.
REGION=${WM_BBOX:-"longitude between -109.1 and -102.0 and latitude between 37.0 and 41.0"}

ssh "$ATLAS" "mkdir -p $DEST"
q() { # name sql   (ONLY=name runs a single export)
  [ -n "${ONLY:-}" ] && [ "$ONLY" != "$1" ] && return 0
  printf '%s ... ' "$1"
  printf "\\\\copy (%s) to stdout with (format csv, header true)\n" "$2" |
    ssh -o ConnectTimeout=20 "$WM_HOST" 'pct exec 616 -- bash -c "cd /tmp && PGOPTIONS=\"-c default_transaction_read_only=on\" nice -n 15 su postgres -c \"psql -X -q -d wandermage\""' |
    ssh "$ATLAS" "cat > $DEST/$1.csv.tmp && mv $DEST/$1.csv.tmp $DEST/$1.csv && wc -l < $DEST/$1.csv"
}

POICOLS="id, serial, name, category, subcategory, city, state, latitude, longitude, brand, website, phone, left(coalesce(amenities,''), 600) as amenities, max_rv_length, rv_friendly, is_verified, source, external_id, coalesce(updated_at, created_at) as updated_at"
q pois_national "select $POICOLS from pois where is_active and not coalesce(is_blacklisted,false) and category <> 'gas_stations'"
q pois_gas_region "select $POICOLS from pois where is_active and not coalesce(is_blacklisted,false) and category = 'gas_stations' and $REGION"
q railroad_crossings_region "select serial, name, road_name, railway_name, latitude, longitude, crossing_type, barrier, gates, light, bell, supervised, tracks, state, source from railroad_crossings where $REGION"
q low_clearance "select serial, name, road_name, latitude, longitude, height_feet, height_inches, restriction_type, direction, source from overpass_heights"
q historic_routes "select id, way_id, route, name, ref, alignment, highway, surface, maxheight_ft, maxwidth_ft, maxweight_tons, rv_advisory, advisory_note, advisory_source, state, ST_AsGeoJSON(ST_SimplifyPreserveTopology(geom::geometry, 0.00001), 6) as geom from historic_route_segments where geom is not null"

#!/bin/sh
# Build the five-state 1" terrain (z5-12) and the home contours, one after another.
set -eu
cd /srv/atlas/bulk/src/dem
gdalbuildvrt -q states1.vrt 1/*.tif
python3 -I /root/build/atlas/scripts/terrain_build.py --vrt /srv/atlas/bulk/src/dem/states1.vrt \
  --bbox -84.9 36.5 -74.6 42.6 --zooms 5-12 --procs 3 --skip-existing
/root/build/atlas/scripts/contours_build.sh /srv/atlas/bulk/work/contours/home20m.tif /srv/atlas/bulk/pmtiles/contours.pmtiles

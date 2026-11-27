#!/bin/sh
# Contours from a 3DEP DEM -> contours.pmtiles (vector layer "contours").
# 20 ft interval (6.096 m), index every 100 ft. Attributes: ele_m, ele_ft, idx.
# Minor lines appear from z12, index lines from z10; tiles z10-14 (overzoom beyond).
# usage: contours_build.sh DEM.tif OUT.pmtiles
set -eu
DEM=$1; OUT=$2
W=$(dirname "$OUT")/contours-work; mkdir -p "$W"
# Process in ~0.5 degree chunks (gdal_contour holds a whole raster's lines in
# memory; the full home region needs >2 GB). Chunks overlap by one pixel so
# lines meet at the seams.
: > "$W/raw.geojsonl"
eval "$(gdalinfo -json "$DEM" | python3 -I -c '
import json,sys
d=json.load(sys.stdin); c=d["cornerCoordinates"]
print("XW=%f XN=%f XE=%f XS=%f" % (c["upperLeft"][0], c["upperLeft"][1], c["lowerRight"][0], c["lowerRight"][1]))')"
STEP=0.5
lat=$XS
while [ "$(echo "$lat < $XN" | bc)" = 1 ]; do
  lon=$XW
  while [ "$(echo "$lon < $XE" | bc)" = 1 ]; do
    gdal_translate -q -projwin "$lon" "$(echo "$lat+$STEP+0.0002" | bc)" "$(echo "$lon+$STEP+0.0002" | bc)" "$lat" "$DEM" "$W/chunk.tif" 2>/dev/null && \
      gdal_contour -q -a ele_m -i 6.096 -f GeoJSONSeq "$W/chunk.tif" "$W/chunk.geojsonl" && cat "$W/chunk.geojsonl" >> "$W/raw.geojsonl"
    rm -f "$W/chunk.tif" "$W/chunk.geojsonl"
    lon=$(echo "$lon+$STEP" | bc)
  done
  lat=$(echo "$lat+$STEP" | bc)
done
python3 -I - "$W/raw.geojsonl" "$W/annot.geojsonl" <<'PY'
import json, sys
src, dst = sys.argv[1], sys.argv[2]
with open(src) as f, open(dst, "w") as o:
    for line in f:
        line = line.strip().lstrip("\x1e")
        if not line: continue
        ft = json.loads(line)
        m = ft["properties"]["ele_m"]
        feet = int(round(m / 0.3048))
        idx = 1 if feet % 100 == 0 else 0
        ft["properties"] = {"ele_m": round(m, 2), "ele_ft": feet, "idx": idx}
        ft["tippecanoe"] = {"minzoom": 10 if idx else 12}
        o.write(json.dumps(ft, separators=(",", ":")) + "\n")
PY
tippecanoe -q -f -o "$OUT.tmp.pmtiles" -l contours -Z10 -z14 --simplification=4 --no-tile-size-limit \
  --attribution="USGS 3DEP" -n "Contours (3DEP)" -P "$W/annot.geojsonl"
mv "$OUT.tmp.pmtiles" "$OUT"
rm -rf "$W"

// Vector overlays from atlas vector sets ("vec:contours" and "vec:buildings").

import { registerKind } from "./layers.js";
import { vectorTiles } from "../core/protocol.js";
import { isImagery } from "./basemaps.js";

const CONTOUR_IDS = ["a-v-contours-minor", "a-v-contours-index", "a-v-contours-label"];
const BLDG_ID = "a-v-buildings-3d";

function idsFor(id) {
  if (id === "vec:buildings") return [BLDG_ID];
  return CONTOUR_IDS;
}

function add(map, o, before) {
  if (o.id === "vec:buildings") {
    let src = "osm";
    if (!map.getSource("osm")) {
      if (!map.getSource("a-v-osm")) {
        map.addSource("a-v-osm", { type: "vector", tiles: [vectorTiles("osm")], minzoom: 0, maxzoom: 15, attribution: "© OpenStreetMap contributors" });
      }
      src = "a-v-osm";
    }
    if (!map.getLayer(BLDG_ID)) {
      map.addLayer({
        id: BLDG_ID,
        type: "fill-extrusion",
        source: src,
        "source-layer": "buildings",
        minzoom: 13,
        paint: {
          "fill-extrusion-color": isImagery() ? "#d8dee9" : "#94a3b8",
          "fill-extrusion-height": ["coalesce", ["get", "height"], ["*", ["coalesce", ["get", "building:levels"], 2], 3.2], 8],
          "fill-extrusion-base": ["coalesce", ["get", "min_height"], 0],
          "fill-extrusion-opacity": 0.78 * (o.opacity ?? 1),
        },
      }, "a-poi");
    }
    return;
  }

  if (!map.getSource("a-v-contours")) map.addSource("a-v-contours", { type: "vector", tiles: [vectorTiles("contours")], minzoom: 9, maxzoom: 14, attribution: "USGS 3DEP" });
  const dark = isImagery();
  const c = dark ? "#ffd9a0" : "#8a5a2b";
  const halo = dark ? "#000000aa" : "#ffffffcc";
  if (!map.getLayer(CONTOUR_IDS[0])) map.addLayer({ id: CONTOUR_IDS[0], type: "line", source: "a-v-contours", "source-layer": "contours", minzoom: 12, filter: ["!=", ["get", "idx"], 1], paint: { "line-color": c, "line-opacity": 0.45, "line-width": 0.6 } }, before);
  if (!map.getLayer(CONTOUR_IDS[1])) map.addLayer({ id: CONTOUR_IDS[1], type: "line", source: "a-v-contours", "source-layer": "contours", minzoom: 9, filter: ["==", ["get", "idx"], 1], paint: { "line-color": c, "line-opacity": 0.75, "line-width": 1.2 } }, before);
  if (!map.getLayer(CONTOUR_IDS[2])) map.addLayer({ id: CONTOUR_IDS[2], type: "symbol", source: "a-v-contours", "source-layer": "contours", minzoom: 13, filter: ["==", ["get", "idx"], 1],
    layout: { "symbol-placement": "line", "text-field": ["concat", ["to-string", ["get", "ele_ft"]], " ft"], "text-font": ["Noto Sans Regular"], "text-size": 10 },
    paint: { "text-color": c, "text-halo-color": halo, "text-halo-width": 1.2 } }, before);
}

function style(map, o) {
  if (o.id === "vec:buildings") {
    if (!map.getLayer(BLDG_ID)) return;
    map.setLayoutProperty(BLDG_ID, "visibility", o.visible === false ? "none" : "visible");
    map.setPaintProperty(BLDG_ID, "fill-extrusion-opacity", 0.78 * (o.opacity ?? 1));
    return;
  }
  for (const id of CONTOUR_IDS) {
    if (!map.getLayer(id)) continue;
    map.setLayoutProperty(id, "visibility", o.visible === false ? "none" : "visible");
    if (id.endsWith("label")) map.setPaintProperty(id, "text-opacity", o.opacity);
    else map.setPaintProperty(id, "line-opacity", (id.endsWith("minor") ? 0.45 : 0.75) * o.opacity);
  }
}

function prune(map, keep) {
  const hasContours = keep.some((o) => o.id === "vec:contours");
  const hasBldgs = keep.some((o) => o.id === "vec:buildings");
  if (!hasContours) {
    for (const id of CONTOUR_IDS) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource("a-v-contours")) map.removeSource("a-v-contours");
  }
  if (!hasBldgs) {
    if (map.getLayer(BLDG_ID)) map.removeLayer(BLDG_ID);
    if (map.getSource("a-v-osm")) map.removeSource("a-v-osm");
  }
}

export function install() {
  registerKind("vec:", { ids: idsFor, add, style, prune, before: "a-ovl" });
}

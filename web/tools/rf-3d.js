// 3D radio path/Fresnel overlay built from native MapLibre fill-extrusions.
// Each segment gets its own constant base/height layer: MapLibre does not
// support feature-driven fill-extrusion base/height, so one layer per segment
// keeps the true lower/upper Fresnel boundaries while retaining 3D depth.
// A red column marks the worst obstruction where the path hits terrain.

import { ctx } from "../core/state.js";
import { destination, bearing as brg } from "../core/util.js";
import { qualityFor, segmentColor } from "./rf-quality.js";

const PREFIX = "a-rf-3d-";
let layers = [];

function ringAround(p, radius) {
  return [destination(p, 0, radius), destination(p, 90, radius), destination(p, 180, radius), destination(p, 270, radius), destination(p, 0, radius)];
}

export function show(P, result) {
  const map = ctx.map;
  clear();
  if (!P?.length || !map?.getStyle()) return;
  const q = qualityFor(result);
  const Z = 2.5; // display exaggeration only
  const width = 40; // metres
  const before = map.getLayer("a-tools") ? "a-tools" : undefined;
  let n = 0;
  const addColumn = (id, p, height, radius, color, opacity) => {
    map.addSource(id, { type: "geojson", data: { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ringAround(p, radius)] } } });
    map.addLayer({ id, type: "fill-extrusion", source: id, paint: {
      "fill-extrusion-color": color, "fill-extrusion-base": 0, "fill-extrusion-height": Math.max(1, height),
      "fill-extrusion-opacity": opacity, "fill-extrusion-vertical-gradient": false,
    } }, before);
    layers.push(id);
  };
  for (let i = 1; i < P.length; i++) {
    const a = P[i - 1], b = P[i];
    const ga = a.g + a.b, gb = b.g + b.b;
    const lo = Math.max(0, Math.min(a.los - ga - a.f1 * Z, b.los - gb - b.f1 * Z));
    const hi = Math.max(a.los - ga + a.f1 * Z, b.los - gb + b.f1 * Z);
    const az = brg([a.lon, a.lat], [b.lon, b.lat]);
    const ribbon = [
      destination([a.lon, a.lat], az + 90, width / 2),
      destination([b.lon, b.lat], az + 90, width / 2),
      destination([b.lon, b.lat], az - 90, width / 2),
      destination([a.lon, a.lat], az - 90, width / 2),
      destination([a.lon, a.lat], az + 90, width / 2),
    ];
    const id = PREFIX + (++n);
    map.addSource(id, { type: "geojson", data: { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ribbon] } } });
    map.addLayer({ id, type: "fill-extrusion", source: id, paint: {
      "fill-extrusion-color": segmentColor(a, b, q),
      "fill-extrusion-base": lo,
      "fill-extrusion-height": hi,
      "fill-extrusion-opacity": 0.42,
      "fill-extrusion-vertical-gradient": false,
    } }, before);
    layers.push(id);
    // A hill or ridge cutting into the 60% Fresnel zone gets a red veil.
    const hit = a.g + a.b > a.los - 0.6 * a.f1 || b.g + b.b > b.los - 0.6 * b.f1;
    if (hit) addColumn(PREFIX + "obs-" + n, a, a.los - ga, 18, "#ef4444", 0.22);
  }
  if (result?.worst_at_km != null && result?.dist_km > 0) {
    const idx = Math.max(0, Math.min(P.length - 1, Math.round((result.worst_at_km / result.dist_km) * (P.length - 1))));
    const p = P[idx];
    addColumn(PREFIX + "worst", p, p.los - (p.g + p.b), 30, q.severe ? "#ef4444" : "#f59e0b", 0.34);
  }
  window.__atlasRF3D = { points: P.length, ribbons: n, zScale: Z, quality: q.kind };
  map.triggerRepaint();
}

export function setVisible(on) {
  const map = ctx.map;
  for (const id of layers) if (map?.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
}

export function clear() {
  const map = ctx.map;
  for (const id of layers) {
    if (map?.getLayer(id)) map.removeLayer(id);
    if (map?.getSource(id)) map.removeSource(id);
  }
  layers = [];
  window.__atlasRF3D = null;
}

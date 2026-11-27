// Nearby POIs as a map overlay: density heatmap, clustered count bubbles, and
// 1/2/5 km distance rings around the selected point.

import { ctx } from "../core/state.js";
import { api } from "../core/api.js";
import { circle } from "../core/util.js";
import { poiLayer } from "../core/catalog.js";
import { colorOf } from "./poi.js";

const SRC = "a-what-poi";
const RING = "a-what-ring";
const BUB = "a-what-bub";
let data = null;

const L = {
  heat: "a-what-heat",
  pts: "a-what-pts",
  ring: "a-what-ring-line",
  ringLbl: "a-what-ring-lbl",
  bubble: "a-what-bub-circle",
  bubbleLbl: "a-what-bub-lbl",
};

function beforePoi(map) { return map.getLayer("a-poi") ? "a-poi" : undefined; }

function removeAll(map) {
  for (const id of [L.heat, L.pts, L.ring, L.ringLbl, L.bubble, L.bubbleLbl]) {
    if (map.getLayer(id)) map.removeLayer(id);
  }
  for (const id of [SRC, RING, BUB]) if (map.getSource(id)) map.removeSource(id);
}

export async function show(lnglat) {
  const map = ctx.map;
  if (!map?.getStyle()) return null;
  removeAll(map);
  const [lon, lat] = lnglat;
  let hits = [];
  try {
    const res = await api(`/api/poi/nearby?lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}&r=5000&limit=900`);
    hits = (res?.features || []).filter((h) => Number.isFinite(h.lon) && Number.isFinite(h.lat));
  } catch { return null; }

  const pts = {
    type: "FeatureCollection",
    features: hits.map((h) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [h.lon, h.lat] },
      properties: {
        name: h.name || h.id, layer: h.layer,
        color: colorOf(poiLayer(h.layer)) || "#22d3ee",
        distance_m: h.distance_m || 0,
      },
    })),
  };

  // 250 m grid clusters -> count bubbles
  const cells = new Map();
  for (const h of hits) {
    const k = `${Math.round(h.lon / 0.0025)}|${Math.round(h.lat / 0.0025)}`;
    const c = cells.get(k) || { lon: 0, lat: 0, n: 0, color: colorOf(poiLayer(h.layer)) || "#22d3ee" };
    c.lon += h.lon; c.lat += h.lat; c.n++;
    cells.set(k, c);
  }
  const bubbles = {
    type: "FeatureCollection",
    features: [...cells.values()].map((c) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [c.lon / c.n, c.lat / c.n] },
      properties: { count: c.n, color: c.color },
    })),
  };

  const bands = [1000, 2000, 5000].map((r) => ({
    r, n: hits.filter((h) => (h.distance_m || 0) <= r).length,
  }));
  const rings = {
    type: "FeatureCollection",
    features: bands.map((b) => ({
      type: "Feature",
      geometry: { type: "Polygon", coordinates: [circle(lnglat, b.r, 72)] },
      properties: { label: `${b.r / 1000} km · ${b.n}`, r: b.r },
    })),
  };

  map.addSource(SRC, { type: "geojson", data: pts });
  map.addSource(BUB, { type: "geojson", data: bubbles });
  map.addSource(RING, { type: "geojson", data: rings });

  const before = beforePoi(map);
  map.addLayer({ id: L.heat, type: "heatmap", source: SRC, paint: {
    "heatmap-weight": 1, "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 8, 0.7, 14, 1.6],
    "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 8, 12, 14, 34, 18, 55],
    "heatmap-opacity": 0.62,
    "heatmap-color": ["interpolate", ["linear"], ["heatmap-density"],
      0, "rgba(0,0,0,0)", 0.15, "#0ea5e9", 0.35, "#22c55e", 0.55, "#facc15", 0.75, "#f97316", 1, "#ef4444"],
  } }, before);
  map.addLayer({ id: L.pts, type: "circle", source: SRC, paint: {
    "circle-radius": 3.2, "circle-color": ["get", "color"], "circle-opacity": 0.7, "circle-stroke-width": 0.5, "circle-stroke-color": "#fff",
  } }, before);
  map.addLayer({ id: L.ring, type: "line", source: RING, paint: {
    "line-color": "#f59e0b", "line-width": 1.4, "line-dasharray": [3, 2], "line-opacity": 0.85,
  } }, before);
  map.addLayer({ id: L.ringLbl, type: "symbol", source: RING, layout: {
    "text-field": ["get", "label"], "text-font": ["Noto Sans Medium"], "text-size": 11,
    "symbol-placement": "line", "text-keep-upright": true, "text-optional": true,
  }, paint: { "text-color": "#f8fafc", "text-halo-color": "#0f172a", "text-halo-width": 2 } }, before);
  map.addLayer({ id: L.bubble, type: "circle", source: BUB, paint: {
    "circle-radius": ["+", 7, ["*", ["sqrt", ["get", "count"]], 3.2]],
    "circle-color": ["get", "color"], "circle-opacity": 0.28,
    "circle-stroke-color": ["get", "color"], "circle-stroke-width": 1.6, "circle-stroke-opacity": 0.85,
  } }, before);
  map.addLayer({ id: L.bubbleLbl, type: "symbol", source: BUB, layout: {
    "text-field": ["to-string", ["get", "count"]], "text-font": ["Noto Sans Medium"],
    "text-size": 10, "text-allow-overlap": true, "text-ignore-placement": true,
  }, paint: { "text-color": "#fff", "text-halo-color": "#0f172a", "text-halo-width": 1.5 } }, before);

  data = { hits: hits.length, bands, bubbles: bubbles.features.length, lnglat };
  window.__atlasWhatsHereMap = data;
  return data;
}

export function setVisible(kind, on) {
  const map = ctx.map;
  if (!map) return;
  const ids = kind === "heat" ? [L.heat] : kind === "bubbles" ? [L.bubble, L.bubbleLbl] : [L.ring, L.ringLbl];
  for (const id of ids) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
}

export function clear() {
  const map = ctx.map;
  if (map) removeAll(map);
  data = null;
  window.__atlasWhatsHereMap = null;
}

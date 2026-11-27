// Client-side DEM Terrain Shaders (Slope Angle, Slope Aspect, Flat-Ground /
// Boondocking Finder). Computes real-time color overlays directly from the
// loaded USGS 3DEP Terrarium DEM tiles in terrain-sample.js.

import { state, ctx, on, patch } from "../core/state.js";
import { sample, sampleAsync } from "../core/terrain-sample.js";
import { throttle } from "../core/util.js";
import { afterStyle } from "./map.js";

const SRC_ID = "a-terrain-analysis";
let cv = null;

function slopeColor(deg) {
  if (deg < 5) return [46, 196, 182, 45];      // flat (<5°): subtle teal
  if (deg < 15) return [120, 210, 90, 95];     // gentle (5–15°): green
  if (deg < 27) return [255, 209, 102, 145];   // moderate (15–27°): yellow
  if (deg < 35) return [247, 127, 0, 175];     // steep / prime avalanche (27–35°): orange
  if (deg < 45) return [230, 57, 70, 195];     // very steep (35–45°): red
  return [155, 34, 180, 210];                  // cliff (>45°): purple
}

function aspectColor(az, slope) {
  if (slope < 2.0) return [128, 128, 128, 35]; // flat: neutral
  // 8-way compass hue wheel: N=blue, E=green/yellow, S=warm orange/red, W=violet
  const rad = (az * Math.PI) / 180;
  const r = Math.round(145 - 95 * Math.cos(rad) + 30 * Math.sin(rad));
  const g = Math.round(135 + 75 * Math.sin(rad) - 25 * Math.cos(rad));
  const b = Math.round(150 + 95 * Math.cos(rad) - 45 * Math.sin(rad));
  const alpha = Math.min(185, Math.round(65 + slope * 3.5));
  return [Math.max(0, Math.min(255, r)), Math.max(0, Math.min(255, g)), Math.max(0, Math.min(255, b)), alpha];
}

function flatColor(slope) {
  // Highlight level ground (< 4° slope) for camping / boondocking / landing zones
  if (slope <= 2.0) return [16, 185, 129, 165]; // prime level ground (≤2°): bright emerald
  if (slope <= 4.0) return [52, 211, 153, 115]; // usable level ground (2–4°): light green
  if (slope <= 6.5) return [250, 204, 21, 55];  // slight grade (4–6.5°): faint yellow
  return [0, 0, 0, 0];
}

function removeLayer(map) {
  if (map.getLayer(SRC_ID)) map.removeLayer(SRC_ID);
  if (map.getSource(SRC_ID)) map.removeSource(SRC_ID);
}

export const refreshAnalysis = throttle(async () => {
  const map = ctx.map;
  if (!map || !map.getLayer("a-ovl")) return;
  const mode = state.terrain.analysis || "none";
  if (mode === "none") {
    removeLayer(map);
    return;
  }

  const b = map.getBounds();
  const west = Math.max(-179.9, b.getWest());
  const east = Math.min(179.9, b.getEast());
  const north = Math.min(84.5, b.getNorth());
  const south = Math.max(-84.5, b.getSouth());
  if (east <= west || north <= south) return;

  const W = 192, H = 192;
  if (!cv) {
    cv = document.createElement("canvas");
    cv.width = W;
    cv.height = H;
  }
  const g = cv.getContext("2d");
  const img = g.createImageData(W, H);
  const px = img.data;

  // Trigger decode on center and corners if pending
  await sampleAsync((west + east) / 2, (north + south) / 2, true);

  let anyPending = false;
  for (let y = 0; y < H; y++) {
    const lat = north - (y / (H - 1)) * (north - south);
    for (let x = 0; x < W; x++) {
      const lng = west + (x / (W - 1)) * (east - west);
      const s = sample(lng, lat, true);
      if (!s) continue;
      if (s.pending) {
        anyPending = true;
        continue;
      }
      let rgba;
      if (mode === "slope") rgba = slopeColor(s.slope || 0);
      else if (mode === "aspect") rgba = aspectColor(s.aspect || 0, s.slope || 0);
      else if (mode === "flat") rgba = flatColor(s.slope || 0);
      else continue;

      const idx = (y * W + x) * 4;
      px[idx] = rgba[0];
      px[idx + 1] = rgba[1];
      px[idx + 2] = rgba[2];
      px[idx + 3] = rgba[3];
    }
  }
  g.putImageData(img, 0, 0);

  const coords = [
    [west, north],
    [east, north],
    [east, south],
    [west, south],
  ];

  if (!map.getSource(SRC_ID)) {
    map.addSource(SRC_ID, { type: "canvas", canvas: cv, coordinates: coords, animate: false });
    map.addLayer({
      id: SRC_ID,
      type: "raster",
      source: SRC_ID,
      paint: { "raster-opacity": 0.72, "raster-fade-duration": 0 },
    }, "a-ovl");
  } else {
    const src = map.getSource(SRC_ID);
    src.setCoordinates?.(coords);
    src.play?.();
    setTimeout(() => src.pause?.(), 40);
    map.triggerRepaint();
  }

  if (anyPending) {
    setTimeout(() => refreshAnalysis(), 350);
  }
}, 250);

export function setTerrainAnalysis(mode) {
  patch("terrain", { analysis: mode });
  refreshAnalysis();
}

export function install() {
  const map = ctx.map;
  afterStyle(() => refreshAnalysis(), 45);
  on("terrain", () => refreshAnalysis());
  map.on("moveend", () => {
    if (state.terrain.analysis && state.terrain.analysis !== "none") refreshAnalysis();
  });
}

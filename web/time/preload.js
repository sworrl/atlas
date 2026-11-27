// Frame preloading over the atlas protocol (WebTransport stream when
// available, per-tile fetch otherwise). Tiles land in the protocol's cache, so
// when a frame is shown MapLibre gets them without touching the network.

import { ctx } from "../core/state.js";
import { tileKey } from "../core/protocol.js";
import { raster } from "../core/catalog.js";
import { frames, timeLayers } from "./clock.js";
import { lngLatToTile, clamp } from "../core/util.js";

// Tiles MapLibre will want for a 256 px raster source at the current view.
export function visibleTiles(layerId, map = ctx.map) {
  const l = raster(layerId);
  const z = clamp(Math.round(map.getZoom()), l?.minzoom ?? 0, (l?.maxzoom ?? 18) + (l?.overzoom || 0));
  const c = map.getCenter();
  const [cx, cy] = lngLatToTile(c.lng, c.lat, z);
  const cw = map.getCanvas()?.clientWidth || 1280, ch = map.getCanvas()?.clientHeight || 800;
  const rx = 1, ry = 1;
  const nT = 2 ** z;
  const out = [];
  for (let dx = -rx; dx <= rx; dx++) {
    for (let dy = -ry; dy <= ry; dy++) {
      const y = cy + dy;
      if (y >= 0 && y < nT) out.push([z, ((cx + dx) % nT + nT) % nT, y]);
    }
  }
  return out;
}

export async function preloadLoop(times, progress) {
  const P = ctx.protocol;
  const keys = [];
  for (const id of timeLayers()) {
    const f = frames[id];
    if (!f) continue;
    const tiles = visibleTiles(id);
    for (const t of times) {
      let best = null;
      for (let i = 0; i < f.times.length; i++) if (f.times[i] <= t + 1000) best = f.list[i];
      if (!best) continue;
      for (const [z, x, y] of tiles) keys.push(tileKey(id, best, z, x, y));
    }
  }
  const uniq = [...new Set(keys)];
  if (!uniq.length) { progress(1); return true; }
  const t0 = performance.now();
  await P.prefetch(uniq, (d, n) => progress(Math.min(0.99, d / n)));
  window.__atlasPreload = { tiles: uniq.length, ms: Math.round(performance.now() - t0) };
  return true;
}

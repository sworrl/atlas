// Thin wrapper over atlas-protocol.js (WebTransport stream, batch, per-tile
// fetch) registered as the MapLibre "atlas://" protocol. Exposes the
// transport state for the status bar and URL builders for every module.

import { installAtlasProtocol } from "../atlas-protocol.js";
import { ctx } from "./state.js";
import { onTerrainTile } from "./terrain-sample.js";

let P = null;
const listeners = new Set();
let inflight = 0;

export function install(maplibregl) {
  // No key is passed: reads are keyless on the trusted LAN and the key must
  // never be put into a URL (the WebTransport URL would carry it). Per-tile
  // fetches still send the atlas_key cookie.
  P = installAtlasProtocol(maplibregl, {
    base: location.origin,
    key: "",
    onTile: (k, data) => { if (k.startsWith("t/terrain/")) onTerrainTile(k, data); },
  });
  ctx.protocol = P;
  return P;
}

export const protocol = () => P;

export function transport() {
  if (!P) return "none";
  return P.stats.transport;
}

export function onTransport(fn) { listeners.add(fn); }
export function notifyTransport() { for (const f of listeners) f(transport()); }

// Raster tile URL for a layer (and optional frame) through the protocol.
export function rasterTiles(layer, frame) {
  const l = ctx.catalog.raster.find((x) => x.id === layer);
  const ext = l?.format === "jpg" ? "jpg" : "png";
  return `atlas://t/${layer}${frame ? "@" + frame : ""}/{z}/{x}/{y}.${ext}`;
}
export const terrainTiles = () => "atlas://t/terrain/{z}/{x}/{y}.png";
export const vectorTiles = (set) => `atlas://v/${set}/{z}/{x}/{y}.pbf`;
export const transformStyle = (style) => (P ? P.transformStyle(style) : style);

// Keys for prefetch: "t/<layer>@<frame>/z/x/y"
export const tileKey = (layer, frame, z, x, y) => `t/${layer}${frame ? "@" + frame : ""}/${z}/${x}/${y}`;

export function trackInflight(delta) { inflight = Math.max(0, inflight + delta); return inflight; }

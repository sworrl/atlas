// MapLibre setup: globe/flat, terrain, hillshade, style switching with
// restore hooks, and the anchor layers that keep the draw order fixed:
//
//   basemap fill/line layers
//   a-hill        hillshade from the DEM (lit by the real sun)
//   a-labels      raster label overlays (Esri places/roads, USGS names)
//   a-ovl         operational raster overlays (radar, GOES, charts, ...)
//   a-sky         terminator and twilight bands
//   basemap symbol layers
//   a-poi         POI layers and My Places
//   a-tools       measure / profile / RF / drawing

import * as maplibregl from "../vendor/maplibre-gl@6.13.0/maplibre-gl.mjs";
import { state, ctx, set, patch, emit, on } from "../core/state.js";
import { GPU } from "../core/gpu.js";
import { install as installProtocol, rasterTiles, terrainTiles, transformStyle } from "../core/protocol.js";
import { raster, theme } from "../core/catalog.js";
import { toastOnce } from "../ui/toast.js";

export { maplibregl };
export const ANCHORS = ["a-hill", "a-labels", "a-ovl", "a-sky", "a-poi", "a-tools"];
const hooks = []; // {order, fn}
let styleSeq = 0;

export function afterStyle(fn, order = 50) {
  hooks.push({ order, fn });
  hooks.sort((a, b) => a.order - b.order);
}

export const origin = location.origin;

function rasterBasemapStyle(id) {
  const l = raster(id);
  const sources = {}, layers = [{ id: "background", type: "background", paint: { "background-color": "#0b1020" } }];
  // Imagery that starts late (NAIP from z12) gets a world imagery underlay.
  if (l && l.minzoom > 3) {
    sources.under = { type: "raster", tiles: [rasterTiles("esri-imagery")], tileSize: 256, maxzoom: 19, attribution: raster("esri-imagery")?.attribution || "" };
    layers.push({ id: "base-under", type: "raster", source: "under" });
  }
  sources.base = { type: "raster", tiles: [rasterTiles(id)], tileSize: 256, minzoom: l?.minzoom ?? 0, maxzoom: l?.maxzoom ?? 19, attribution: l?.attribution || "" };
  layers.push({ id: "base", type: "raster", source: "base", paint: { "raster-fade-duration": 0 } });
  return {
    version: 8, name: l?.name || id,
    glyphs: `${origin}/fonts/{fontstack}/{range}.pbf`, sprite: `${origin}/sprites/v4/dark`,
    sources, layers, metadata: { "atlas:basemap": id },
  };
}

export function styleFor(basemap) {
  if (basemap.startsWith("style:")) return `${origin}/styles/${basemap.slice(6)}.json`;
  if (raster(basemap)) return rasterBasemapStyle(basemap);
  return `${origin}/styles/hybrid.json`;
}

export const basemapName = (b) => (b.startsWith("style:") ? theme(b.slice(6))?.name || b.slice(6) : raster(b)?.name || b);

function addAnchors(map) {
  const layers = map.getStyle().layers;
  const firstSym = layers.find((l) => l.type === "symbol")?.id;
  const mk = (id) => ({ id, type: "background", layout: { visibility: "none" }, paint: { "background-opacity": 0 } });
  for (const id of ["a-hill", "a-labels", "a-ovl", "a-sky"]) map.addLayer(mk(id), firstSym);
  for (const id of ["a-poi", "a-tools"]) map.addLayer(mk(id));
}

function ensureDem(map) {
  if (!map.getSource("a-dem")) map.addSource("a-dem", { type: "raster-dem", tiles: [terrainTiles()], tileSize: 256, maxzoom: 15, encoding: "terrarium", attribution: "USGS 3DEP; Mapzen Joerd" });
  if (!map.getSource("a-dem-hs")) map.addSource("a-dem-hs", { type: "raster-dem", tiles: [terrainTiles()], tileSize: 256, maxzoom: 15, encoding: "terrarium" });
}

export function applyHillshade(map = ctx.map) {
  if (!map?.getLayer("a-hill")) return;
  ensureDem(map);
  // Styles that bring their own DEM hillshade keep it; ours goes under labels.
  if (state.hillshade && !map.getLayer("a-hillshade")) {
    map.addLayer({ id: "a-hillshade", type: "hillshade", source: "a-dem-hs",
      paint: { "hillshade-exaggeration": 0.35, "hillshade-illumination-anchor": "map", "hillshade-illumination-direction": 315,
        "hillshade-shadow-color": "#2a2a33", "hillshade-highlight-color": "#ffffff", "hillshade-accent-color": "#3a3a40" } }, "a-hill");
    emit("hillshadeLayer");
  } else if (!state.hillshade && map.getLayer("a-hillshade")) map.removeLayer("a-hillshade");
}

export function applyTerrain(map = ctx.map) {
  if (!map?.isStyleLoaded?.() && !map?.getLayer("a-hill")) return;
  ensureDem(map);
  // The DEM tops out at z14. Overzooming it 4+ levels at z18 can starve the
  // raster basemap and leave the ground black. Pause terrain above z16; the
  // extruded buildings and berm remain fully 3D.
  const z = map.getZoom?.() ?? 0;
  map.setTerrain(state.terrain.on && z < 18 ? { source: "a-dem", exaggeration: state.terrain.exag } : null);
}

export function applyProjection(map = ctx.map) {
  // MapLibre's globe renderer leaves large parts of the raster basemap untiled
  // at close zooms. Globe is an overview mode; close work uses the flat
  // projection, while pitch and fill-extrusion keep the buildings 3D.
  const useGlobe = state.globe && map.getZoom() <= 8;
  const want = useGlobe ? "globe" : "mercator";
  if (map.getProjection?.()?.type === want) return;
  try { map.setProjection({ type: want }); emit("sky"); } catch (e) { console.warn(e); }
}

export function setBasemap(id, opts = {}) {
  if (!id || id === state.basemap) return;
  const prev = state.basemap;
  state.prevBasemap = prev;
  set("basemap", id, opts.detail);
  loadStyle();
}

// Keep the satellite basemap on one imagery source at every zoom. Mixing USGS
// orthoimagery at low zoom with Esri World Imagery above z15 produced huge
// rectangular seams where tiles came from different vintages/zooms.
function uniformImagery(style) {
  const layers = style.layers || [];
  if (!layers.some((l) => l.id === "imagery_usgs")) return style;
  style.layers = layers.filter((l) => l.id !== "imagery_usgs");
  const esri = style.layers.find((l) => l.id === "imagery_esri");
  if (esri) delete esri.minzoom;
  if (style.sources?.usgs_imagery) delete style.sources.usgs_imagery;
  return style;
}

function loadStyle() {
  const map = ctx.map;
  const seq = ++styleSeq;
  const s = styleFor(state.basemap);
  map.setStyle(s, {
    diff: false,
    transformStyle: (_prev, next) => {
      next = uniformImagery(transformStyle(structuredClone(next)));
      if (next.terrain) delete next.terrain;
      return next;
    },
  });
  waitStyle(map, seq);
}

function waitStyle(map, seq) {
  map.once("style.load", () => {
    if (seq !== styleSeq) return;
    if (map.getStyle()?.metadata?.["atlas:empty"]) { waitStyle(map, seq); return; }
    onStyleLoaded(map);
  });
}

function onStyleLoaded(map) {
  addAnchors(map);
  ensureDem(map);
  applyProjection(map);
  applyHillshade(map);
  applyTerrain(map);
  for (const h of hooks) {
    try { h.fn(map); } catch (e) { console.warn("style hook", e); }
  }
  emit("style");
}

export function createMap(initial) {
  installProtocol(maplibregl);
  ctx.maplibregl = maplibregl;
  const map = new maplibregl.Map({
    container: "map",
    style: { version: 8, sources: {}, layers: [], metadata: { "atlas:empty": true } },
    center: initial.center, zoom: initial.zoom, bearing: initial.bearing, pitch: initial.pitch,
    maxPitch: 85,
    hash: false,
    attributionControl: false,
    keyboard: false,          // our registry handles keys (map/nav.js)
    doubleClickZoom: true,
    dragRotate: true,
    touchPitch: true,
    canvasContextAttributes: { preserveDrawingBuffer: true, antialias: true },
    fadeDuration: 0,
    maxTileCacheSize: GPU.profile.cacheTiles,
    maxTileCacheZoomLevels: GPU.profile.cacheZooms,
    validateStyle: false,
    cancelPendingTileRequestsWhileZooming: false,
  });
  ctx.map = map;
  loadStyle();
  map.on("zoomend", () => { applyProjection(map); applyTerrain(map); });
  map.on("error", (e) => {
    const msg = e?.error?.message || "";
    if (/aborted|tile not found|AbortError|404/i.test(msg) || e?.error?.name === "AbortError") return;
    if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) { toastOnce("net", "Some map tiles could not be loaded. Showing what is saved.", { windowMs: 60000 }); return; }
    console.debug("map", msg || e);
  });
  ctx.protocol.attachMap(map);
  return map;
}

export function setTerrain(on, opts = {}) {
  patch("terrain", { on, touched: opts.user ? true : state.terrain.touched });
  applyTerrain();
}
export function setExaggeration(x) {
  patch("terrain", { exag: x, on: true });
  applyTerrain();
}

export function toggleGlobe() {
  const next = !state.globe;
  set("globe", next);
  // Globe is the overview projection; enabling it from a close view zooms out
  // so the whole earth (and its basemap tiles) is actually visible.
  if (next && ctx.map.getZoom() > 8) ctx.map.easeTo({ zoom: 4, duration: 900 });
  applyProjection();
}

// Camera altitude above the ellipsoid surface in metres (approximate).
export function cameraAltitude(map = ctx.map) {
  const c = map.getCenter(), z = map.getZoom();
  const mpp = (40075016.686 * Math.cos((c.lat * Math.PI) / 180)) / (512 * 2 ** z);
  const fov = (map.transform?.fov ?? 36.87) * Math.PI / 180;
  const dist = (0.5 / Math.tan(fov / 2)) * map.getCanvas().clientHeight * mpp;
  const ground = map.queryTerrainElevation?.(c) || 0;
  return dist * Math.cos((map.getPitch() * Math.PI) / 180) + ground;
}

export function firstLayerIn(map, anchor) {
  return anchor;
}

on("hillshade", () => applyHillshade());



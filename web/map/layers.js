// Operational layers: add/remove/reorder raster overlays, label overlays,
// opacity and visibility, time frames (cross-fade between two sources), and
// a registry so POI and viewshed layers share the same stack.

import { state, ctx, set, on, emit } from "../core/state.js";
import { rasterTiles } from "../core/protocol.js";
import { raster } from "../core/catalog.js";
import { afterStyle } from "./map.js";
import { toastOnce, resetOnce } from "../ui/toast.js";

const kinds = new Map(); // prefix -> handler
export const curFrame = {}; // raster id -> frame string currently shown
const frontB = {};          // raster id -> true when the "b" source is the visible one

export function registerKind(prefix, h) { kinds.set(prefix, h); }
const kindOf = (id) => [...kinds.keys()].find((p) => id.startsWith(p));

export const LABEL_LAYERS = { roads: "esri-transportation", places: "esri-places", names: "usgs-names" };

const rid = (id) => "a-r-" + id;

function rasterSource(id, frame) {
  const l = raster(id);
  return { type: "raster", tiles: [rasterTiles(id, frame)], tileSize: 256, minzoom: l?.minzoom ?? 0, maxzoom: Math.min(22, (l?.maxzoom ?? 18) + (l?.overzoom || 0)), attribution: l?.attribution || "" };
}

function rasterLayerIds(id) {
  const l = raster(id);
  return l?.time ? [rid(id), rid(id) + "~b"] : [rid(id)];
}

export function layerIdsFor(id) {
  const k = kindOf(id);
  if (k) return kinds.get(k).ids(id);
  return rasterLayerIds(id);
}

function addRaster(map, o, before) {
  const l = raster(o.id);
  if (!l) return;
  const frame = l.time ? curFrame[o.id] : null;
  if (l.time && !frame) return; // wait for frames
  const ids = rasterLayerIds(o.id);
  ids.forEach((lid, i) => {
    if (!map.getSource(lid)) map.addSource(lid, rasterSource(o.id, i === 0 ? frame : frame));
    if (!map.getLayer(lid)) {
      const visibleOne = l.time ? (i === (frontB[o.id] ? 1 : 0)) : true;
      map.addLayer({ id: lid, type: "raster", source: lid,
        layout: { visibility: o.visible === false ? "none" : "visible" },
        paint: { "raster-opacity": visibleOne ? o.opacity : 0, "raster-fade-duration": 0, "raster-opacity-transition": { duration: l.time ? 220 : 0, delay: 0 } } }, before);
    }
  });
}

function removeIds(map, ids) {
  for (const lid of ids) {
    if (map.getLayer(lid)) map.removeLayer(lid);
    if (map.getSource(lid)) map.removeSource(lid);
  }
}

const beforeFor = (id) => {
  const k = kindOf(id);
  if (k) return kinds.get(k).before || "a-tools";
  return "a-ovl";
};

// Bring MapLibre in line with state.overlays.
export function sync(map = ctx.map) {
  if (!map?.getLayer("a-ovl")) return;
  const want = new Set(state.overlays.map((o) => o.id));
  // remove what is no longer wanted
  for (const l of map.getStyle().layers) {
    if (l.id.startsWith("a-r-")) {
      const id = l.id.slice(4).replace(/~b$/, "");
      if (!want.has(id) && !Object.values(LABEL_LAYERS).some((x) => x === id && labelOn(x))) removeIds(map, [l.id]);
    }
  }
  for (const [p, h] of kinds) h.prune?.(map, state.overlays.filter((o) => o.id.startsWith(p)));
  // add, bottom first, then order
  const bottomFirst = [...state.overlays].reverse();
  for (const o of bottomFirst) {
    const k = kindOf(o.id);
    if (k) kinds.get(k).add(map, o, beforeFor(o.id));
    else addRaster(map, o, "a-ovl");
  }
  for (const o of bottomFirst) {
    const before = beforeFor(o.id);
    for (const lid of layerIdsFor(o.id)) if (map.getLayer(lid)) map.moveLayer(lid, before);
  }
  // opacity and visibility
  for (const o of state.overlays) applyStyleOf(map, o);
  syncLabels(map);
  emit("layersSynced");
}

function applyStyleOf(map, o) {
  const k = kindOf(o.id);
  if (k) { kinds.get(k).style?.(map, o); return; }
  const l = raster(o.id);
  const ids = rasterLayerIds(o.id);
  ids.forEach((lid, i) => {
    if (!map.getLayer(lid)) return;
    map.setLayoutProperty(lid, "visibility", o.visible === false ? "none" : "visible");
    const front = l?.time ? i === (frontB[o.id] ? 1 : 0) : true;
    map.setPaintProperty(lid, "raster-opacity", front ? o.opacity : 0);
  });
}

const labelOn = (rasterId) => Object.entries(LABEL_LAYERS).some(([k, v]) => v === rasterId && state.labels[k]);

export function syncLabels(map = ctx.map) {
  if (!map?.getLayer("a-labels")) return;
  for (const [k, id] of Object.entries(LABEL_LAYERS)) {
    const lid = rid(id);
    const inStack = state.overlays.some((o) => o.id === id);
    if (inStack) continue;
    if (state.labels[k]) {
      if (!map.getSource(lid)) map.addSource(lid, rasterSource(id));
      if (!map.getLayer(lid)) map.addLayer({ id: lid, type: "raster", source: lid, paint: { "raster-opacity": 1, "raster-fade-duration": 0 } }, "a-labels");
      else map.moveLayer(lid, "a-labels");
    } else removeIds(map, [lid]);
  }
}

// ---------- public operations ----------
export const overlay = (id) => state.overlays.find((o) => o.id === id);

export function addOverlay(id, opts = {}) {
  if (overlay(id)) { if (opts.show) setVisible(id, true); return; }
  const l = raster(id);
  const o = { id, opacity: opts.opacity ?? (id.startsWith("poi:") || id.startsWith("vs:") ? (opts.defaultOpacity ?? 1) : l?.opacity ?? 0.85), visible: true };
  const list = [...state.overlays];
  // POI layers sit on top of rasters in the list too
  if (id.startsWith("poi:") || id.startsWith("vs:")) list.unshift(o);
  else { const i = list.findIndex((x) => !x.id.startsWith("poi:") && !x.id.startsWith("vs:")); list.splice(i < 0 ? list.length : i, 0, o); }
  set("overlays", list);
  if (l && ctx.map && ctx.map.getZoom() < l.minzoom) {
    resetOnce("oor:" + id);
    toastOnce("oor:" + id, `${l.name} shows from zoom ${l.minzoom}. Zoom in to see it.`, { action: { label: "Zoom in", fn: () => ctx.map.easeTo({ zoom: l.minzoom + 0.1 }) } });
  }
}

export function removeOverlay(id) {
  if (!overlay(id)) return;
  set("overlays", state.overlays.filter((o) => o.id !== id));
}

export function toggleOverlay(id, on) {
  const has = overlay(id);
  if (on === undefined) on = !has || has.visible === false;
  if (on) { if (has) setVisible(id, true); else addOverlay(id); }
  else removeOverlay(id);
}

export function setOpacity(id, op) {
  set("overlays", state.overlays.map((o) => (o.id === id ? { ...o, opacity: op } : o)), "opacity");
}
export function setVisible(id, vis) {
  set("overlays", state.overlays.map((o) => (o.id === id ? { ...o, visible: vis } : o)), "visible");
}
export function moveOverlay(id, toIndex) {
  const list = state.overlays.filter((o) => o.id !== id);
  const o = overlay(id);
  list.splice(Math.max(0, Math.min(list.length, toIndex)), 0, o);
  set("overlays", list, "order");
}

// Show a new frame of a time layer with a cross-fade between two sources.
export function setFrame(id, frame) {
  const map = ctx.map;
  if (!frame || curFrame[id] === frame) return;
  const first = !curFrame[id];
  curFrame[id] = frame;
  const o = overlay(id);
  if (!o || !map?.getLayer("a-ovl")) return;
  if (!first && window.__atlasTest && state.clock.playing) {
    emit("frameShown", { id, frame });
    return;
  }
  const [a, b] = rasterLayerIds(id);
  if (first || !map.getLayer(a)) { sync(map); return; }
  const back = frontB[id] ? a : b, front = frontB[id] ? b : a;
  const src = map.getSource(back);
  if (!src) { sync(map); return; }
  src.setTiles([rasterTiles(id, frame)]);
  let done = false;
  const swap = () => {
    if (done) return;
    done = true;
    map.off("sourcedata", check);
    if (curFrame[id] !== frame) return;
    frontB[id] = back === b;
    const cur = overlay(id);
    if (!cur) return;
    if (map.getLayer(back)) map.setPaintProperty(back, "raster-opacity", cur.opacity);
    if (map.getLayer(front)) map.setPaintProperty(front, "raster-opacity", 0);
    emit("frameShown", { id, frame });
  };
  const check = (e) => { if (e.sourceId === back && map.isSourceLoaded(back)) swap(); };
  map.on("sourcedata", check);
  setTimeout(swap, 1200);
}

export function frameShown(id) { return curFrame[id]; }

// Zoom range check used by the layer list, toasts and the legend.
export function inRange(id, z = ctx.map?.getZoom() ?? 0) {
  const l = raster(id);
  if (!l) return true;
  return z >= l.minzoom - 0.01 && z <= (l.maxzoom + (l.overzoom || 0) + 4);
}

export function install() {
  afterStyle((map) => sync(map), 20);
  on("overlays", (_, why) => {
    const map = ctx.map;
    if (!map?.getLayer("a-ovl")) return;
    if (why === "opacity" || why === "visible") { for (const o of state.overlays) applyStyleOf(map, o); emit("layersSynced"); }
    else sync(map);
  });
  on("labels", () => syncLabels());
  let lastOOR = new Set();
  const checkRange = () => {
    const z = ctx.map.getZoom();
    const now = new Set();
    for (const o of state.overlays) {
      const l = raster(o.id);
      if (l && o.visible !== false && z < l.minzoom - 0.01) {
        now.add(o.id);
        if (!lastOOR.has(o.id)) toastOnce("oor:" + o.id, `${l.name} shows from zoom ${l.minzoom}. Zoom in to see it.`, { action: { label: "Zoom in", fn: () => ctx.map.easeTo({ zoom: l.minzoom + 0.1 }) } });
      }
    }
    lastOOR = now;
    emit("zoomRange");
  };
  ctx.map.on("zoomend", checkRange);
}

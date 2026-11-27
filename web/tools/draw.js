// Shared vertex editing for every tool: click adds a vertex, drag a vertex
// moves it, drag a midpoint inserts one, right-click a vertex removes it,
// Backspace removes the last, Enter or double-click finishes, Esc cancels.
// Undo/redo, the hint chip and the crosshair cursor live here too.

import { state, ctx, set } from "../core/state.js";
import { $, slerp, haversine } from "../core/util.js";
import { bind } from "../core/keys.js";
import { encodePolyline } from "../core/urlstate.js";

let cur = null; // active session
const SRC = "a-t-draw";

function fc(features) { return { type: "FeatureCollection", features }; }

function ensureLayers(map) {
  if (map.getSource(SRC)) return;
  map.addSource(SRC, { type: "geojson", data: fc([]) });
  map.addLayer({ id: "a-t-fill", type: "fill", source: SRC, filter: ["==", ["get", "k"], "poly"], paint: { "fill-color": "#ff6a00", "fill-opacity": 0.18 } }, "a-tools");
  map.addLayer({ id: "a-t-casing", type: "line", source: SRC, filter: ["==", ["get", "k"], "line"], paint: { "line-color": "#ffffff", "line-width": 5, "line-opacity": 0.8 } }, "a-tools");
  map.addLayer({ id: "a-t-line", type: "line", source: SRC, filter: ["==", ["get", "k"], "line"], paint: { "line-color": "#ff6a00", "line-width": 2.5 } }, "a-tools");
  map.addLayer({ id: "a-t-rubber", type: "line", source: SRC, filter: ["==", ["get", "k"], "rubber"], paint: { "line-color": "#ff6a00", "line-width": 2, "line-dasharray": [2, 2] } }, "a-tools");
  map.addLayer({ id: "a-t-mid", type: "circle", source: SRC, filter: ["==", ["get", "k"], "mid"], paint: { "circle-radius": 4, "circle-color": "#ffffff", "circle-stroke-color": "#ff6a00", "circle-stroke-width": 1.5, "circle-opacity": 0.8 } }, "a-tools");
  map.addLayer({ id: "a-t-vtx", type: "circle", source: SRC, filter: ["==", ["get", "k"], "vtx"], paint: { "circle-radius": 6, "circle-color": "#ff6a00", "circle-stroke-color": "#ffffff", "circle-stroke-width": 2 } }, "a-tools");
  map.addLayer({ id: "a-t-label", type: "symbol", source: SRC, filter: ["==", ["get", "k"], "label"], layout: { "text-field": ["get", "t"], "text-font": ["Noto Sans Medium"], "text-size": 12, "text-offset": [0, -1.3], "text-allow-overlap": true }, paint: { "text-color": "#1b1f27", "text-halo-color": "#ffffff", "text-halo-width": 1.6 } }, "a-tools");
  map.addLayer({ id: "a-t-cursor", type: "circle", source: SRC, filter: ["==", ["get", "k"], "cursor"], paint: { "circle-radius": 6, "circle-color": "#1f62c4", "circle-stroke-color": "#fff", "circle-stroke-width": 2 } }, "a-tools");
}

export const densify = (coords, n = 32) => {
  const out = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const seg = slerp(coords[i], coords[i + 1], Math.max(2, Math.min(n, Math.ceil(haversine(coords[i], coords[i + 1]) / 2000))));
    if (i) seg.shift();
    out.push(...seg);
  }
  return out.length ? out : coords;
};

function render() {
  const map = ctx.map;
  if (!cur || !map.getSource(SRC)) return;
  const c = cur.coords;
  const feats = [];
  const closed = cur.mode === "polygon" && c.length >= 3;
  const line = cur.display ? cur.display(c, closed) : densify(closed ? [...c, c[0]] : c);
  if (closed) feats.push({ type: "Feature", properties: { k: "poly" }, geometry: { type: "Polygon", coordinates: [densify([...c, c[0]])] } });
  if (c.length >= 2) feats.push({ type: "Feature", properties: { k: "line" }, geometry: { type: "LineString", coordinates: line } });
  if (!cur.finished && cur.hover && c.length && cur.mode !== "points2" && cur.mode !== "point" && (!cur.max || c.length < cur.max)) {
    feats.push({ type: "Feature", properties: { k: "rubber" }, geometry: { type: "LineString", coordinates: slerp(c[c.length - 1], cur.hover, 24) } });
  }
  c.forEach((p, i) => feats.push({ type: "Feature", properties: { k: "vtx", i }, geometry: { type: "Point", coordinates: p } }));
  if (cur.mode !== "point" && cur.mode !== "points2") {
    const n = closed ? c.length : c.length - 1;
    for (let i = 0; i < n; i++) {
      const a = c[i], b = c[(i + 1) % c.length];
      const m = slerp(a, b, 2)[1];
      feats.push({ type: "Feature", properties: { k: "mid", i }, geometry: { type: "Point", coordinates: m } });
    }
  }
  for (const l of cur.labels || []) feats.push({ type: "Feature", properties: { k: "label", t: l.text }, geometry: { type: "Point", coordinates: l.at } });
  if (cur.cursorMarker) feats.push({ type: "Feature", properties: { k: "cursor" }, geometry: { type: "Point", coordinates: cur.cursorMarker } });
  map.getSource(SRC).setData(fc(feats));
}

function hint(text) {
  const h = $("#hint");
  h.hidden = false;
  $(".txt", h).textContent = text;
}
export function setLive(text) { const h = $("#hint"); $(".live", h).textContent = text || ""; }

function snapshot() { cur.undo.push(JSON.stringify(cur.coords)); cur.redo = []; if (cur.undo.length > 100) cur.undo.shift(); }
function changed(final) {
  render();
  cur.onChange?.(cur.coords, { final: !!final });
  if (cur.urlKey) set("tool", { id: cur.urlKey, data: cur.coords.length ? encodePolyline(cur.coords) : null }, "replace");
}

export function undo() {
  if (!cur || !cur.undo.length) return;
  cur.redo.push(JSON.stringify(cur.coords));
  cur.coords = JSON.parse(cur.undo.pop());
  changed();
}
export function redo() {
  if (!cur || !cur.redo.length) return;
  cur.undo.push(JSON.stringify(cur.coords));
  cur.coords = JSON.parse(cur.redo.pop());
  changed();
}

// start({mode: "line"|"polygon"|"point"|"points2", coords, hint, onChange, onFinish, onCancel, max, display, urlKey, keepAfterFinish})
export function start(opts) {
  stop("replaced");
  const map = ctx.map;
  ensureLayers(map);
  cur = { coords: [], undo: [], redo: [], finished: false, labels: [], ...opts };
  cur.coords = (opts.coords || []).map((p) => [p[0], p[1]]);
  map.getContainer().classList.add("tool");
  map.doubleClickZoom.disable();
  const h = $("#hint");
  hint(opts.hint || "Click to add points. Double-click or Enter to finish. Esc to cancel.");
  $("[data-act=undo]", h).onclick = undo;
  $("[data-act=clear]", h).onclick = () => { snapshot(); cur.coords = []; cur.finished = false; changed(); };
  $("[data-act=done]", h).onclick = () => finish();
  if (opts.urlKey) set("tool", { id: opts.urlKey, data: cur.coords.length ? encodePolyline(cur.coords) : null });
  attach();
  render();
  if (cur.coords.length) cur.onChange?.(cur.coords, {});
  if (opts.autoFinish && cur.coords.length >= (cur.max || 2)) finish();
  return cur;
}

export function finish() {
  if (!cur) return;
  const c = cur;
  const min = c.mode === "polygon" ? 3 : c.mode === "point" ? 1 : 2;
  if (c.coords.length < min) { cancel(); return; }
  c.finished = true;
  c.hover = null;
  render();
  c.onChange?.(c.coords, { final: true });
  c.onFinish?.(c.coords);
  if (c.stopOnDone) { stop("done"); return; }
  if (!c.keepEditing) { const h = $("#hint"); $(".txt", h).textContent = c.doneHint || "Drag points to adjust. Esc to close."; }
}

export function cancel() {
  if (!cur) return false;
  const c = cur;
  stop("cancel");
  c.onCancel?.();
  return true;
}

export function stop(reason) {
  if (!cur) return;
  const map = ctx.map;
  detach();
  map.getContainer().classList.remove("tool");
  map.doubleClickZoom.enable();
  map.getSource(SRC)?.setData(fc([]));
  $("#hint").hidden = true;
  setLive("");
  const urlKey = cur.urlKey;
  const c = cur;
  cur = null;
  if (urlKey && reason !== "replaced") set("tool", null, "replace");
  c.onStop?.(reason);
}

export const active = () => cur;
export const setLabels = (labels) => { if (cur) { cur.labels = labels; render(); } };
export const setCursorMarker = (p) => { if (cur) { cur.cursorMarker = p; render(); } };
export const coords = () => cur?.coords || [];
export function setCoords(c) { if (!cur) return; snapshot(); cur.coords = c.map((p) => [p[0], p[1]]); changed(); }

// ---------- events ----------
let handlers = null;
function hitVertex(point) {
  const map = ctx.map;
  for (let i = 0; i < (cur?.coords?.length || 0); i++) {
    const pt = map.project(cur.coords[i]);
    if (Math.hypot(pt.x - point.x, pt.y - point.y) <= 12) return { k: "vtx", i };
  }
  const f = map.queryRenderedFeatures([[point.x - 7, point.y - 7], [point.x + 7, point.y + 7]], { layers: ["a-t-vtx", "a-t-mid"] });
  const v = f.find((x) => x.properties.k === "vtx");
  if (v) return { k: "vtx", i: v.properties.i };
  const m = f.find((x) => x.properties.k === "mid");
  if (m) return { k: "mid", i: m.properties.i };
  return null;
}

function attach() {
  const map = ctx.map;
  let drag = null, suppressClick = false, lastClick = 0;
  handlers = {
    down: (e) => {
      if (!cur || e.originalEvent.button !== 0) return;
      const h = hitVertex(e.point);
      if (!h) return;
      e.preventDefault();
      snapshot();
      if (h.k === "mid") { cur.coords.splice(h.i + 1, 0, [e.lngLat.lng, e.lngLat.lat]); drag = h.i + 1; }
      else drag = h.i;
      map.dragPan.disable();
    },
    move: (e) => {
      if (!cur) return;
      const ll = [e.lngLat.lng, e.lngLat.lat];
      if (drag != null) { cur.coords[drag] = ll; suppressClick = true; changed(); return; }
      cur.hover = ll;
      cur.onHover?.(ll);
      if (!cur.finished) render();
    },
    up: () => {
      if (drag != null) { drag = null; map.dragPan.enable(); changed(true); setTimeout(() => { suppressClick = false; }, 0); }
    },
    click: (e) => {
      if (!cur) return;
      if (suppressClick) { suppressClick = false; return; }
      const t = performance.now();
      if (t - lastClick < 300) { lastClick = 0; return; } // part of a double-click
      lastClick = t;
      if (hitVertex(e.point)?.k === "vtx") return;
      if (cur.finished && cur.mode !== "points2") return;
      if (cur.max && cur.coords.length >= cur.max) {
        if (cur.mode === "points2" || cur.mode === "point") { snapshot(); cur.coords[cur.coords.length - 1] = [e.lngLat.lng, e.lngLat.lat]; changed(true); }
        return;
      }
      snapshot();
      cur.coords.push([e.lngLat.lng, e.lngLat.lat]);
      changed();
      if (cur.max && cur.coords.length >= cur.max) finish();
    },
    dbl: (e) => { if (!cur) return; e.preventDefault(); finish(); },
    ctx: (e) => {
      if (!cur) return;
      e.preventDefault();
      const h = hitVertex(e.point);
      if (h?.k === "vtx") { snapshot(); cur.coords.splice(h.i, 1); changed(true); }
    },
  };
  map.on("mousedown", handlers.down);
  map.on("touchstart", handlers.down);
  map.on("mousemove", handlers.move);
  map.on("touchmove", handlers.move);
  map.on("mouseup", handlers.up);
  map.on("touchend", handlers.up);
  map.on("click", handlers.click);
  map.on("dblclick", handlers.dbl);
  map.on("contextmenu", handlers.ctx);
}
function detach() {
  const map = ctx.map;
  if (!handlers) return;
  map.off("mousedown", handlers.down); map.off("touchstart", handlers.down);
  map.off("mousemove", handlers.move); map.off("touchmove", handlers.move);
  map.off("mouseup", handlers.up); map.off("touchend", handlers.up);
  map.off("click", handlers.click); map.off("dblclick", handlers.dbl); map.off("contextmenu", handlers.ctx);
  handlers = null;
  map.dragPan.enable();
}

export function install() {
  bind("Escape", "Tools", "Close the tool, then the panel", () => {
    if (cur) { cancel(); return true; }
    return false;
  }, { allowInInput: true });
  bind("Enter", "Tools", "Finish drawing", () => { if (!cur || cur.finished) return false; finish(); }, { when: () => !!cur && !cur.finished });
  bind("Backspace", "Tools", "Remove the last point", () => { if (!cur || !cur.coords.length) return false; snapshot(); cur.coords.pop(); cur.finished = false; changed(); }, { when: () => !!cur });
  bind("Mod+Z", "Tools", "Undo", () => { if (!cur) return false; undo(); }, { when: () => !!cur });
  bind("Mod+Shift+Z", "Tools", "Redo", () => { if (!cur) return false; redo(); }, { when: () => !!cur, hidden: true });
  import("../map/map.js").then((m) => m.afterStyle((map) => { if (cur) { ensureLayers(map); render(); } else ensureLayers(map); }, 70));
}

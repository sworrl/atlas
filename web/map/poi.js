// POI layers: clustered GeoJSON per layer (whole layer when small, viewport
// windows when large), three-level icons (cluster bubble, category icon,
// labelled icon), hover highlight, live updates from /api/poi/stream that
// patch the data in place, and time filtering by the shared clock.

import { state, ctx, on, emit } from "../core/state.js";
import { api } from "../core/api.js";
import { poiLayer, loadPoiLayers } from "../core/catalog.js";
import { debounce } from "../core/util.js";
import { registerKind } from "./layers.js";
import { afterStyle } from "./map.js";
import { now } from "../time/clock.js";

const WHOLE_MAX = 6000, WINDOW_LIMIT = 5000;
const data = new Map(); // layer -> {byId: Map, fc, bbox, truncated, t, loading}
const P = (id) => "a-p-" + id;
const LIDS = ["fill", "line", "hl", "cl", "cn", "pt"];

export const PALETTE = ["#2b6cb0", "#c05621", "#2f855a", "#b83280", "#6b46c1", "#c53030", "#0f766e", "#975a16"];
export function colorOf(l) {
  if (!l) return "#2b6cb0";
  try { const s = typeof l.style === "string" ? JSON.parse(l.style) : l.style; if (s?.color) return s.color; } catch {}
  const i = [...l.id].reduce((a, c) => a + c.charCodeAt(0), 0);
  return PALETTE[i % PALETTE.length];
}

// ---------- icons ----------
function glyphFor(id) {
  const s = id.toLowerCase();
  if (/camp/.test(s)) return "tent";
  if (/rv-park/.test(s)) return "rv";
  if (/gas|fuel|truck|propane/.test(s)) return "fuel";
  if (/water/.test(s)) return "drop";
  if (/dump/.test(s)) return "dump";
  if (/rest/.test(s)) return "rest";
  if (/fcc|tower|asr|fm|nwr|radar/.test(s)) return "mast";
  if (/gauge/.test(s)) return "wave";
  if (/park|nps|recreation|blm/.test(s)) return "tree";
  if (/aircraft/.test(s)) return "plane";
  if (/sat|iss/.test(s)) return "sat";
  if (/clearance/.test(s)) return "bridge";
  if (/rail/.test(s)) return "rail";
  if (/walmart/.test(s)) return "store";
  if (/alert|spc/.test(s)) return "alert";
  return "dot";
}

function drawGlyph(g, kind, s) {
  g.strokeStyle = "#fff"; g.fillStyle = "#fff"; g.lineWidth = s * 0.09; g.lineCap = "round"; g.lineJoin = "round";
  const c = s / 2, u = s * 0.2;
  g.beginPath();
  switch (kind) {
    case "tent": g.moveTo(c - u * 1.3, c + u); g.lineTo(c, c - u * 1.2); g.lineTo(c + u * 1.3, c + u); g.closePath(); g.stroke(); g.beginPath(); g.moveTo(c, c - u * 1.2); g.lineTo(c, c + u); g.stroke(); break;
    case "rv": g.strokeRect(c - u * 1.3, c - u * 0.7, u * 2.6, u * 1.4); g.beginPath(); g.arc(c - u * 0.7, c + u * 0.9, u * 0.3, 0, 7); g.arc(c + u * 0.7, c + u * 0.9, u * 0.3, 0, 7); g.fill(); break;
    case "fuel": g.strokeRect(c - u, c - u * 1.1, u * 1.3, u * 2.2); g.moveTo(c + u * 0.3, c - u * 0.4); g.lineTo(c + u, c); g.lineTo(c + u, c + u * 0.9); g.stroke(); break;
    case "drop": g.moveTo(c, c - u * 1.3); g.bezierCurveTo(c + u * 1.4, c + u * 0.2, c + u * 0.8, c + u * 1.2, c, c + u * 1.2); g.bezierCurveTo(c - u * 0.8, c + u * 1.2, c - u * 1.4, c + u * 0.2, c, c - u * 1.3); g.fill(); break;
    case "dump": g.moveTo(c, c - u * 1.2); g.lineTo(c, c + u); g.moveTo(c - u * 0.8, c + u * 0.2); g.lineTo(c, c + u); g.lineTo(c + u * 0.8, c + u * 0.2); g.stroke(); break;
    case "rest": g.moveTo(c - u * 1.2, c); g.lineTo(c + u * 1.2, c); g.moveTo(c - u, c); g.lineTo(c - u, c + u); g.moveTo(c + u, c); g.lineTo(c + u, c + u); g.moveTo(c - u * 1.2, c - u * 0.6); g.lineTo(c + u * 1.2, c - u * 0.6); g.stroke(); break;
    case "mast": g.moveTo(c, c - u * 1.3); g.lineTo(c - u * 0.8, c + u * 1.2); g.moveTo(c, c - u * 1.3); g.lineTo(c + u * 0.8, c + u * 1.2); g.moveTo(c - u * 0.45, c + u * 0.2); g.lineTo(c + u * 0.45, c + u * 0.2); g.stroke(); break;
    case "wave": for (let k = -1; k <= 1; k += 2) { g.moveTo(c - u * 1.3, c + k * u * 0.4); g.bezierCurveTo(c - u * 0.5, c + k * u * 0.4 - u * 0.6, c + u * 0.5, c + k * u * 0.4 + u * 0.6, c + u * 1.3, c + k * u * 0.4); } g.stroke(); break;
    case "tree": g.moveTo(c, c - u * 1.3); g.lineTo(c + u, c + u * 0.5); g.lineTo(c - u, c + u * 0.5); g.closePath(); g.fill(); g.beginPath(); g.moveTo(c, c + u * 0.5); g.lineTo(c, c + u * 1.2); g.stroke(); break;
    case "plane": g.moveTo(c, c - u * 1.3); g.lineTo(c, c + u * 1.3); g.moveTo(c - u * 1.3, c + u * 0.1); g.lineTo(c, c - u * 0.4); g.lineTo(c + u * 1.3, c + u * 0.1); g.moveTo(c - u * 0.5, c + u * 1.2); g.lineTo(c + u * 0.5, c + u * 1.2); g.stroke(); break;
    case "sat": g.strokeRect(c - u * 0.4, c - u * 0.4, u * 0.8, u * 0.8); g.moveTo(c - u * 1.4, c); g.lineTo(c - u * 0.4, c); g.moveTo(c + u * 0.4, c); g.lineTo(c + u * 1.4, c); g.stroke(); break;
    case "bridge": g.moveTo(c - u * 1.3, c - u * 0.2); g.lineTo(c + u * 1.3, c - u * 0.2); g.moveTo(c - u * 0.8, c + u); g.lineTo(c - u * 0.8, c - u * 0.2); g.moveTo(c + u * 0.8, c + u); g.lineTo(c + u * 0.8, c - u * 0.2); g.stroke(); break;
    case "rail": g.moveTo(c - u * 1.1, c - u * 1.1); g.lineTo(c + u * 1.1, c + u * 1.1); g.moveTo(c + u * 1.1, c - u * 1.1); g.lineTo(c - u * 1.1, c + u * 1.1); g.stroke(); break;
    case "store": g.strokeRect(c - u, c - u * 0.5, u * 2, u * 1.5); g.moveTo(c - u * 1.2, c - u * 0.5); g.lineTo(c, c - u * 1.3); g.lineTo(c + u * 1.2, c - u * 0.5); g.stroke(); break;
    case "alert": g.moveTo(c, c - u * 1.1); g.lineTo(c, c + u * 0.3); g.stroke(); g.beginPath(); g.arc(c, c + u * 0.9, u * 0.18, 0, 7); g.fill(); break;
    default: g.arc(c, c, u * 0.55, 0, 7); g.fill();
  }
}

function makeIcon(color, kind) {
  const s = 44; // drawn at 2x
  const cv = document.createElement("canvas");
  cv.width = cv.height = s;
  const g = cv.getContext("2d");
  g.beginPath(); g.arc(s / 2, s / 2, s / 2 - 2, 0, 7); g.fillStyle = color; g.fill();
  g.lineWidth = 2.5; g.strokeStyle = "#ffffff"; g.stroke();
  drawGlyph(g, kind, s);
  return { width: s, height: s, data: new Uint8Array(g.getImageData(0, 0, s, s).data.buffer) };
}

function ensureIcon(map, id) {
  const name = "poi-" + id;
  if (!map.hasImage(name)) map.addImage(name, makeIcon(colorOf(poiLayer(id)), glyphFor(id)), { pixelRatio: 2 });
  return name;
}

// ---------- data ----------
const empty = () => ({ type: "FeatureCollection", features: [] });
const tParam = () => (state.clock.live ? "" : `&t=${Math.floor(now() / 1000)}`);

function prep(f) {
  f.properties = f.properties || {};
  f.properties._fid = String(f.id ?? f.properties._id ?? f.properties.id ?? "");
  return f;
}

function setSource(id) {
  const d = data.get(id);
  const src = ctx.map?.getSource(P(id));
  if (d && src) src.setData({ type: "FeatureCollection", features: [...d.byId.values()] });
}

async function load(id, force) {
  const l = poiLayer(id);
  if (!l) return;
  let d = data.get(id);
  if (!d) { d = { byId: new Map(), bbox: null, whole: (l.count ?? 0) <= WHOLE_MAX, t: null }; data.set(id, d); }
  const t = tParam();
  const map = ctx.map;
  let url = `/api/poi/layers/${encodeURIComponent(id)}/features?limit=${d.whole ? 0 : WINDOW_LIMIT}${t}`;
  if (!d.whole) {
    const b = map.getBounds();
    const pad = (a, b2, f) => [a - (b2 - a) * f, b2 + (b2 - a) * f];
    const [w, e] = pad(Math.max(-180, b.getWest()), Math.min(180, b.getEast()), 0.25);
    const [s, n] = pad(Math.max(-85, b.getSouth()), Math.min(85, b.getNorth()), 0.25);
    const bb = [Math.max(-180, w), Math.max(-90, s), Math.min(180, e), Math.min(90, n)];
    const z = map.getZoom();
    if (!force && d.bbox && d.t === t && bb[0] >= d.bbox[0] && bb[1] >= d.bbox[1] && bb[2] <= d.bbox[2] && bb[3] <= d.bbox[3] && (!d.truncated || z <= d.z + 0.5)) return;
    url += `&bbox=${bb.map((v) => v.toFixed(4)).join(",")}`;
    d.bbox = bb; d.z = z;
  } else if (!force && d.loaded && d.t === t) return;
  d.t = t;
  try {
    const fc = await api(url, { owner: "poi:" + id });
    d.byId = new Map((fc.features || []).map((f) => { prep(f); return [f.properties._fid, f]; }));
    d.truncated = !d.whole && d.byId.size >= WINDOW_LIMIT;
    d.loaded = true;
    setSource(id);
    emit("poiData", id);
  } catch (e) {
    if (e.name !== "AbortError") console.debug("poi load", id, e.message);
  }
}

export const features = (id) => [...(data.get(id)?.byId.values() || [])];
export const getFeature = (id, fid) => data.get(id)?.byId.get(String(fid)) || null;
export const truncated = (id) => !!data.get(id)?.truncated;

// ---------- layers ----------
function addLayers(map, o, before) {
  const id = o.id.slice(4);
  const l = poiLayer(id);
  if (!l) return;
  const sid = P(id);
  const col = colorOf(l);
  const isAlert = /alert|spc/.test(id);
  const noCluster = isAlert || /track|coverage|airspace|tfr|bound/.test(id);
  if (!map.getSource(sid)) {
    const d = data.get(id);
    map.addSource(sid, { type: "geojson", data: d ? { type: "FeatureCollection", features: [...d.byId.values()] } : empty(), cluster: !noCluster, clusterRadius: 46, clusterMaxZoom: 11, promoteId: "_fid", attribution: l.attribution || "" });
    load(id);
  }
  const icon = ensureIcon(map, id);
  const fillColor = isAlert ? ["case", ["in", "Warning", ["coalesce", ["get", "event"], ""]], "#e53e3e", ["in", "Watch", ["coalesce", ["get", "event"], ""]], "#dd6b20", ["in", "Advisory", ["coalesce", ["get", "event"], ""]], "#d69e2e", ["in", "Statement", ["coalesce", ["get", "event"], ""]], "#3182ce", col] : col;
  const geom = (g) => ["==", ["geometry-type"], g];
  const pts = ["all", geom("Point"), ["!", ["has", "point_count"]]];
  const defs = {
    fill: { type: "fill", filter: geom("Polygon"), paint: { "fill-color": fillColor, "fill-opacity": isAlert ? 0.28 : 0.15 } },
    line: { type: "line", filter: ["any", geom("LineString"), geom("Polygon")], paint: { "line-color": fillColor, "line-width": ["interpolate", ["linear"], ["zoom"], 4, 1.2, 12, 2.5] } },
    hl: { type: "circle", filter: pts, paint: { "circle-radius": 16, "circle-color": col, "circle-opacity": ["case", ["boolean", ["feature-state", "hover"], false], 0.35, 0], "circle-stroke-width": ["case", ["boolean", ["feature-state", "hover"], false], 2, 0], "circle-stroke-color": col } },
    cl: { type: "circle", filter: ["has", "point_count"], paint: {
      "circle-color": col, "circle-opacity": 0.85, "circle-stroke-color": "#fff", "circle-stroke-width": 2,
      "circle-radius": ["step", ["get", "point_count"], 13, 10, 16, 50, 20, 200, 25, 1000, 30] } },
    cn: { type: "symbol", filter: ["has", "point_count"], layout: { "text-field": ["get", "point_count_abbreviated"], "text-font": ["Noto Sans Medium"], "text-size": 12, "text-allow-overlap": true }, paint: { "text-color": "#fff" } },
    pt: { type: "symbol", filter: pts, layout: {
      "icon-image": icon, "icon-size": ["interpolate", ["linear"], ["zoom"], 4, 0.75, 12, 1], "icon-allow-overlap": true, "icon-ignore-placement": false,
      "text-field": ["step", ["zoom"], "", 12, ["coalesce", ["get", "name"], ["get", "label"], ["get", "headline"], ""]],
      "text-font": ["Noto Sans Regular"], "text-size": 12, "text-offset": [0, 1.25], "text-anchor": "top", "text-optional": true, "text-max-width": 10 },
      paint: { "text-color": "#1b1f27", "text-halo-color": "#ffffff", "text-halo-width": 1.4 } },
  };
  for (const k of LIDS) {
    const lid = `${sid}-${k}`;
    if (!map.getLayer(lid)) map.addLayer({ id: lid, source: sid, ...defs[k] }, before);
  }
}

function styleLayers(map, o) {
  const id = o.id.slice(4);
  for (const k of LIDS) {
    const lid = `${P(id)}-${k}`;
    if (!map.getLayer(lid)) continue;
    map.setLayoutProperty(lid, "visibility", o.visible === false ? "none" : "visible");
    const op = o.opacity;
    if (k === "fill") map.setPaintProperty(lid, "fill-opacity", (/alert|spc/.test(id) ? 0.28 : 0.15) * op);
    else if (k === "line") map.setPaintProperty(lid, "line-opacity", op);
    else if (k === "cl") map.setPaintProperty(lid, "circle-opacity", 0.85 * op);
    else if (k === "pt") { map.setPaintProperty(lid, "icon-opacity", op); map.setPaintProperty(lid, "text-opacity", op); }
  }
}

function prune(map, keep) {
  const ids = new Set(keep.map((o) => o.id.slice(4)));
  for (const s of Object.keys(map.getStyle().sources)) {
    if (!s.startsWith("a-p-")) continue;
    const id = s.slice(4);
    if (ids.has(id)) continue;
    for (const k of LIDS) if (map.getLayer(`${s}-${k}`)) map.removeLayer(`${s}-${k}`);
    map.removeSource(s);
    data.delete(id);
  }
}

export const poiLayerIds = (id) => LIDS.map((k) => `${P(id)}-${k}`);
export const isPoiLayer = (lid) => lid.startsWith("a-p-");
export const poiIdOfLayer = (lid) => lid.slice(4).replace(/-(fill|line|hl|cl|cn|pt)$/, "");

// ---------- live updates ----------
function startStream() {
  let es, retry = 2000;
  const pendingLayer = debounce(() => loadPoiLayers(), 1500);
  const open = () => {
    es = new EventSource("/api/poi/stream");
    es.onopen = () => { retry = 2000; };
    const handler = (e) => {
      let ev;
      try { ev = JSON.parse(e.data); } catch { return; }
      const layer = ev.layer;
      emit("poiEvent", ev);
      if (ev.type === "layer") { pendingLayer(); return; }
      const d = data.get(layer);
      if (!d) return;
      if (ev.type === "upsert" && ev.features) {
        for (const f of ev.features) { prep(f); d.byId.set(f.properties._fid, f); }
      } else if (ev.type === "delete" && ev.ids) {
        for (const i of ev.ids) d.byId.delete(String(i));
      } else if (ev.type === "clear") d.byId.clear();
      else { load(layer, true); return; }
      setSource(layer);
      emit("poiData", layer);
      emit("poiLive", { layer, type: ev.type, ids: ev.ids || (ev.features || []).map((f) => f.properties._fid) });
    };
    for (const t of ["upsert", "delete", "clear", "layer", "message"]) es.addEventListener(t, handler);
    es.onerror = () => { es.close(); setTimeout(open, retry); retry = Math.min(60000, retry * 2); };
  };
  open();
}

export function install() {
  registerKind("poi:", {
    ids: (id) => poiLayerIds(id.slice(4)),
    add: addLayers,
    style: styleLayers,
    prune,
    before: "a-tools",
  });
  afterStyle(() => {}, 10);
  const map = ctx.map;
  map.on("styleimagemissing", (e) => { if (e.id.startsWith("poi-")) ensureIcon(map, e.id.slice(4)); });
  const reload = debounce(() => {
    for (const o of state.overlays) if (o.id.startsWith("poi:") && o.visible !== false) load(o.id.slice(4));
  }, 300);
  map.on("moveend", reload);
  on("clock", (_, why) => { if (why === "buffer" || why === "play") return; reload(); });
  on("poiLayers", () => { for (const o of state.overlays) if (o.id.startsWith("poi:")) load(o.id.slice(4), true); });
  // hover highlight
  let hover = null, hoverRaf = 0, lastPt = null;
  map.on("mousemove", (e) => {
    if (state.tool || map.isMoving()) return;
    lastPt = e.point;
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      if (!lastPt || state.tool || map.isMoving()) return;
      const lids = state.overlays.filter((o) => o.id.startsWith("poi:")).map((o) => `${P(o.id.slice(4))}-pt`).filter((x) => map.getLayer(x));
      const f = lids.length ? map.queryRenderedFeatures(lastPt, { layers: lids })[0] : null;
      const key = f ? f.source + "|" + f.id : null;
      if (key === hover) return;
      if (hover) { const [s, i] = hover.split("|"); try { map.setFeatureState({ source: s, id: i }, { hover: false }); } catch {} }
      hover = key;
      if (f) { try { map.setFeatureState({ source: f.source, id: f.id }, { hover: true }); } catch {} }
      map.getCanvas().style.cursor = f ? "pointer" : "";
    });
  });
  startStream();
}

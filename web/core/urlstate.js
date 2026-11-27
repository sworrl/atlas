// URL hash <-> view state. The hash is the single source of truth for the
// view: camera moves use replaceState (throttled to 4 per second); selection,
// tool start and basemap change push a history entry. The key never goes here.

import { state, ctx, on } from "./state.js";

// ---------- polyline (Google algorithm, precision 6) ----------
export function encodePolyline(coords, p = 6) {
  const f = 10 ** p;
  let lat = 0, lon = 0, out = "";
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : v << 1;
    let s = "";
    while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
    return s + String.fromCharCode(v + 63);
  };
  for (const [x, y] of coords) {
    const la = Math.round(y * f), lo = Math.round(x * f);
    out += enc(la - lat) + enc(lo - lon);
    lat = la; lon = lo;
  }
  return out;
}
export function decodePolyline(s, p = 6) {
  const f = 10 ** p, out = [];
  let i = 0, lat = 0, lon = 0;
  const dec = () => {
    let r = 0, sh = 0, b;
    do { b = s.charCodeAt(i++) - 63; r |= (b & 0x1f) << sh; sh += 5; } while (b >= 0x20 && i <= s.length);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < s.length) { lat += dec(); lon += dec(); out.push([lon / f, lat / f]); }
  return out;
}

// ---------- encode / decode ----------
const defaultOpacity = (id) => {
  if (id.startsWith("poi:")) return 1;
  const l = ctx.catalog.raster.find((x) => x.id === id);
  return l?.opacity ?? 0.85;
};

export function encodeOverlays(list) {
  return list.map((o) => {
    let s = o.id;
    if (Math.abs(o.opacity - defaultOpacity(o.id)) > 0.004) s += "@" + Math.round(o.opacity * 100);
    if (o.visible === false) s += "~";
    return s;
  }).join(",");
}
export function decodeOverlays(s) {
  if (!s) return [];
  return s.split(",").filter(Boolean).map((t) => {
    const hidden = t.endsWith("~");
    if (hidden) t = t.slice(0, -1);
    const [id, op] = t.split("@");
    return { id, opacity: op != null && op !== "" ? Math.max(0, Math.min(1, +op / 100)) : defaultOpacity(id), visible: !hidden };
  });
}

export const fmtClock = (ms) => new Date(ms).toISOString().slice(0, 16) + "Z";

export function encode() {
  const m = ctx.map;
  const p = [];
  if (m) {
    const c = m.getCenter();
    p.push(`map=${m.getZoom().toFixed(2)}/${c.lat.toFixed(5)}/${c.lng.toFixed(5)}/${Math.round(m.getBearing())}/${Math.round(m.getPitch())}`);
  }
  p.push(`b=${state.basemap.replace(/^style:/, "style:")}`);
  if (state.overlays.length) p.push(`o=${encodeOverlays(state.overlays)}`);
  if (!state.clock.live) p.push(`t=${fmtClock(state.clock.t)}`);
  if (state.terrain.on) p.push(`x=${+state.terrain.exag.toFixed(2)}`);
  p.push(`g=${state.globe ? 1 : 0}`);
  if (state.labels.roads || state.labels.places || state.labels.names) p.push(`lb=${["roads", "places", "names"].filter((k) => state.labels[k]).join(".")}`);
  if (state.sel) p.push(`sel=${encodeURIComponent(state.sel).replace(/%3A/g, ":").replace(/%2C/g, ",")}`);
  if (state.cmp) p.push(`cmp=${state.cmp.mode}:${state.cmp.layer}@${(+state.cmp.pos).toFixed(2)}`);
  if (state.tool?.id) p.push(`tool=${state.tool.id}${state.tool.data ? ":" + state.tool.data : ""}`);
  if (state.grid) p.push(`grid=${state.grid}`);
  if (state.sky.terminator) p.push("sun=1");
  return "#" + p.join("&");
}

export function decode(hash = location.hash) {
  const q = new URLSearchParams(hash.replace(/^#/, ""));
  const out = {};
  const mv = q.get("map");
  if (mv) {
    const [z, lat, lon, b = 0, pt = 0] = mv.split("/").map(Number);
    if ([z, lat, lon].every(isFinite)) out.camera = { zoom: z, center: [lon, lat], bearing: b || 0, pitch: pt || 0 };
  }
  if (q.has("b")) out.basemap = q.get("b");
  if (q.has("o")) out.overlays = decodeOverlays(q.get("o"));
  if (q.has("t")) { const t = Date.parse(q.get("t")); if (isFinite(t)) out.clock = t; }
  if (q.has("x")) out.terrain = Math.max(1, Math.min(3, +q.get("x") || 1.5));
  if (q.has("g")) out.globe = q.get("g") !== "0";
  if (q.has("lb")) { const s = q.get("lb").split("."); out.labels = { roads: s.includes("roads"), places: s.includes("places"), names: s.includes("names") }; }
  if (q.has("sel")) out.sel = q.get("sel");
  if (q.has("cmp")) {
    const m = q.get("cmp").match(/^(swipe|spy):([^@]+)(?:@([\d.]+))?$/);
    if (m) out.cmp = { mode: m[1], layer: m[2], pos: m[3] ? +m[3] : 0.5 };
  }
  if (q.has("tool")) { const [id, ...rest] = q.get("tool").split(":"); out.tool = { id, data: rest.join(":") || null }; }
  if (q.has("grid")) out.grid = q.get("grid");
  if (q.has("sun")) out.sun = q.get("sun") === "1";
  return out;
}

// ---------- write policy ----------
let lastWritten = location.hash;
let suspended = 0;
let pendingPush = false;
let timer = null;

function flush() {
  timer = null;
  const h = encode();
  if (h === lastWritten) { pendingPush = false; return; }
  const url = location.pathname + location.search + h;
  if (pendingPush) history.pushState({ atlas: 1 }, "", url);
  else history.replaceState(history.state, "", url);
  pendingPush = false;
  lastWritten = h;
}

export function write(push = false) {
  if (suspended) return;
  if (push) { pendingPush = true; clearTimeout(timer); flush(); return; }
  if (!timer) timer = setTimeout(flush, 250);
}

export function suspend(fn) {
  suspended++;
  try { return fn(); } finally { suspended--; }
}

export function current() { return lastWritten; }

const PUSH = new Set(["basemap", "sel", "tool"]);
const REPLACE = new Set(["overlays", "clock", "terrain", "globe", "cmp", "grid", "labels", "sky"]);

export function install(onPop) {
  on("*", (key, detail) => {
    if (detail === "fromUrl") return;
    if (detail === "replace") { write(false); return; }
    if (key === "clock" && state.clock.live && state.clock.playing === false && detail === "tick") return;
    if (PUSH.has(key)) write(true);
    else if (REPLACE.has(key)) write(false);
  });
  window.addEventListener("popstate", () => {
    lastWritten = location.hash;
    onPop(decode());
  });
}

export function cameraMoved() { write(false); }

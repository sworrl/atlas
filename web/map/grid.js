// Coordinate grids per viewport: lat/lon graticule, UTM zones with 100, 10
// and 1 km lines, MGRS 100 km squares with labels. Lines are built in UTM
// metres and converted with the same Krüger series as core/coords.js.

import { state, ctx, set, on } from "../core/state.js";
import { debounce } from "../core/util.js";
import { fromUTM, toUTM, utmZone, mgrsSquareId, bandLetter } from "../core/coords.js";
import { afterStyle } from "./map.js";
import { bind } from "../core/keys.js";
import { toast } from "../ui/toast.js";

const MODES = [null, "latlon", "utm", "mgrs"];

function graticule(b, z) {
  const steps = [30, 10, 5, 2, 1, 0.5, 0.25, 0.1, 0.05, 0.025, 0.01];
  const span = Math.max(b.e - b.w, b.n - b.s);
  const st = steps.find((s) => span / s <= 14) || 0.01;
  const f = [], lab = [];
  const w = Math.floor(b.w / st) * st, s = Math.floor(b.s / st) * st;
  for (let x = w; x <= b.e + st; x += st) {
    const line = []; for (let y = Math.max(-85, b.s - st); y <= Math.min(85, b.n + st); y += (b.n - b.s) / 40 || 1) line.push([x, y]);
    f.push({ type: "Feature", properties: { k: "g" }, geometry: { type: "LineString", coordinates: line } });
    lab.push({ type: "Feature", properties: { k: "l", t: `${Math.abs(+x.toFixed(4))}°${x < 0 ? "W" : x > 0 ? "E" : ""}` }, geometry: { type: "Point", coordinates: [x, b.s + (b.n - b.s) * 0.04] } });
  }
  for (let y = s; y <= b.n + st; y += st) {
    if (Math.abs(y) > 85) continue;
    f.push({ type: "Feature", properties: { k: "g" }, geometry: { type: "LineString", coordinates: [[b.w - st, y], [b.e + st, y]] } });
    lab.push({ type: "Feature", properties: { k: "l", t: `${Math.abs(+y.toFixed(4))}°${y < 0 ? "S" : y > 0 ? "N" : ""}` }, geometry: { type: "Point", coordinates: [b.w + (b.e - b.w) * 0.03, y] } });
  }
  return [...f, ...lab];
}

function zoneLines(b) {
  const out = [];
  for (let lon = Math.floor((b.w + 180) / 6) * 6 - 180; lon <= b.e + 6; lon += 6) {
    out.push({ type: "Feature", properties: { k: "z" }, geometry: { type: "LineString", coordinates: [[lon, Math.max(-80, b.s - 1)], [lon, Math.min(84, b.n + 1)]] } });
  }
  for (let lat = -80; lat <= 84; lat += 8) if (lat >= b.s - 8 && lat <= b.n + 8) out.push({ type: "Feature", properties: { k: "z" }, geometry: { type: "LineString", coordinates: [[b.w - 6, lat], [b.e + 6, lat]] } });
  return out;
}

function utmLines(b, z, withSquares) {
  const out = [];
  const spacing = z >= 12 ? 1000 : z >= 9 ? 10000 : 100000;
  const zones = new Set();
  for (let lon = b.w; lon <= b.e + 6; lon += 3) zones.add(utmZone(Math.max(-79, Math.min(83, (b.s + b.n) / 2)), Math.min(lon, b.e)));
  if (zones.size > 8) return out;
  for (const zone of zones) {
    const lon0 = (zone - 1) * 6 - 180;
    const zw = Math.max(lon0, b.w), ze = Math.min(lon0 + 6, b.e);
    if (ze <= zw) continue;
    const lats = [Math.max(-80, b.s), Math.min(84, b.n)];
    const corners = [[zw, lats[0]], [ze, lats[0]], [zw, lats[1]], [ze, lats[1]], [(zw + ze) / 2, lats[0]], [(zw + ze) / 2, lats[1]]].map(([lo, la]) => toUTM(la, lo, zone));
    const hemi = (b.s + b.n) / 2 >= 0 ? "N" : "S";
    const E0 = Math.floor(Math.min(...corners.map((c) => c.easting)) / spacing) * spacing, E1 = Math.ceil(Math.max(...corners.map((c) => c.easting)) / spacing) * spacing;
    const N0 = Math.floor(Math.min(...corners.map((c) => c.northing)) / spacing) * spacing, N1 = Math.ceil(Math.max(...corners.map((c) => c.northing)) / spacing) * spacing;
    if ((E1 - E0) / spacing > 80 || (N1 - N0) / spacing > 80) continue;
    const inZone = (p) => p[0] >= lon0 - 1e-9 && p[0] <= lon0 + 6 + 1e-9;
    const clipLine = (pts) => {
      const segs = []; let cur = [];
      for (const p of pts) { if (inZone(p)) cur.push(p); else if (cur.length) { segs.push(cur); cur = []; } }
      if (cur.length) segs.push(cur);
      return segs.filter((s) => s.length > 1);
    };
    const n = 24;
    for (let E = E0; E <= E1; E += spacing) {
      const pts = []; for (let k = 0; k <= n; k++) pts.push(fromUTM(zone, hemi, E, N0 + ((N1 - N0) * k) / n));
      for (const s of clipLine(pts)) out.push({ type: "Feature", properties: { k: E % 100000 === 0 ? "u100" : "u" }, geometry: { type: "LineString", coordinates: s } });
    }
    for (let N = N0; N <= N1; N += spacing) {
      const pts = []; for (let k = 0; k <= n; k++) pts.push(fromUTM(zone, hemi, E0 + ((E1 - E0) * k) / n, N));
      for (const s of clipLine(pts)) out.push({ type: "Feature", properties: { k: N % 100000 === 0 ? "u100" : "u" }, geometry: { type: "LineString", coordinates: s } });
    }
    // labels: zone + band, and MGRS 100 km square ids at square centres
    const midLat = Math.max(-79, Math.min(83, (b.s + b.n) / 2));
    out.push({ type: "Feature", properties: { k: "zl", t: `${zone}${bandLetter(midLat)}` }, geometry: { type: "Point", coordinates: [(zw + ze) / 2, midLat] } });
    if (withSquares) {
      const s0 = Math.floor(E0 / 100000) * 100000, s1 = E1, t0 = Math.floor(N0 / 100000) * 100000, t1 = N1;
      for (let E = s0; E < s1; E += 100000) for (let N = t0; N < t1; N += 100000) {
        const c = fromUTM(zone, hemi, E + 50000, N + 50000);
        if (!inZone(c) || c[0] < b.w || c[0] > b.e || c[1] < b.s || c[1] > b.n) continue;
        const id = mgrsSquareId(zone, E + 50000, hemi === "S" ? N + 50000 : N + 50000);
        if (id) out.push({ type: "Feature", properties: { k: "sq", t: `${zone}${bandLetter(c[1])} ${id}` }, geometry: { type: "Point", coordinates: c } });
      }
    }
  }
  return out;
}

function build() {
  const map = ctx.map;
  const mode = state.grid;
  const ids = ["a-grid-line", "a-grid-zone", "a-grid-label"];
  if (!mode) { for (const id of ids) if (map.getLayer(id)) map.removeLayer(id); if (map.getSource("a-grid")) map.removeSource("a-grid"); return; }
  const bb = map.getBounds();
  const b = { w: Math.max(-180, bb.getWest()), e: Math.min(180, bb.getEast()), s: Math.max(-85, bb.getSouth()), n: Math.min(85, bb.getNorth()) };
  const z = map.getZoom();
  let feats = [];
  if (mode === "latlon") feats = graticule(b, z);
  else {
    feats = zoneLines(b);
    if (z >= 5) feats.push(...utmLines(b, z, mode === "mgrs"));
  }
  const data = { type: "FeatureCollection", features: feats };
  window.__atlasGrid = data;
  if (map.getSource("a-grid")) { map.getSource("a-grid").setData(data); return; }
  map.addSource("a-grid", { type: "geojson", data });
  map.addLayer({ id: "a-grid-line", type: "line", source: "a-grid", filter: ["in", ["get", "k"], ["literal", ["g", "u", "u100"]]], paint: { "line-color": "#00e5ff", "line-opacity": ["case", ["==", ["get", "k"], "u"], 0.45, 0.75], "line-width": ["case", ["==", ["get", "k"], "u100"], 1.4, 0.8] } }, "a-poi");
  map.addLayer({ id: "a-grid-zone", type: "line", source: "a-grid", filter: ["==", ["get", "k"], "z"], paint: { "line-color": "#ff3df5", "line-width": 2, "line-opacity": 0.8 } }, "a-poi");
  map.addLayer({ id: "a-grid-label", type: "symbol", source: "a-grid", filter: ["in", ["get", "k"], ["literal", ["l", "zl", "sq"]]],
    layout: { "text-field": ["get", "t"], "text-font": ["Noto Sans Medium"], "text-size": ["case", ["==", ["get", "k"], "zl"], 16, 12], "text-allow-overlap": false },
    paint: { "text-color": "#ffffff", "text-halo-color": "#003040", "text-halo-width": 1.6 } }, "a-poi");
}

const rebuild = debounce(build, 120);

export function setGrid(mode) { set("grid", mode || null); build(); }
export function cycleGrid() {
  const i = MODES.indexOf(state.grid);
  const next = MODES[(i + 1) % MODES.length];
  setGrid(next);
  toast(next ? `Grid: ${next === "latlon" ? "latitude and longitude" : next.toUpperCase()}` : "Grid off");
}

export function install() {
  afterStyle(() => build(), 65);
  ctx.map.on("moveend", rebuild);
  bind("G", "Tools", "Coordinate grid (cycles lat/lon, UTM, MGRS, off)", () => cycleGrid());
}

// Sun and sky: day/night terminator with civil, nautical and astronomical
// bands, city lights only on the night side, subsolar and sublunar markers,
// sun-lit hillshade, sky and fog colours from the sun's real elevation, the
// BSC5 star field and Moon behind the globe, and the Sky panel readouts.
// Everything comes from geomath (/api/sci/*) at the shared clock time.

import { state, ctx, on, patch } from "../core/state.js";
import { sci, api } from "../core/api.js";
import { el, debounce, throttle, nf, $ } from "../core/util.js";
import { fmtDeg, compassPoint } from "../core/units.js";
import { format } from "../core/coords.js";
import { afterStyle } from "./map.js";
import { now } from "../time/clock.js";
import { fmtTime } from "../time/timeline.js";
import { explainBtn } from "../ui/explain.js";
import { openLeft, openModal } from "../ui/panels.js";
import { buildSatSection, installSats } from "../sky/sats.js";

let term = null, termT = 0, sunNow = null, moonNow = null, frame = null;
const BAND_OP = { "night (sun below horizon)": 0.14, "civil twilight ends": 0.12, "nautical twilight ends": 0.12, "astronomical night": 0.14 };

// ---------- terminator ----------
async function loadTerminator() {
  const t = now();
  if (term && Math.abs(t - termT) < 60000) return term;
  term = await sci("terminator", { t: new Date(t).toISOString() });
  termT = t;
  try {
    const m = await sci("moon", { t: new Date(t).toISOString() });
    moonNow = m.moon;
  } catch {}
  return term;
}

function termLayers(map) {
  const on = state.sky.terminator;
  const ids = ["a-term-fill", "a-term-line", "a-term-sun", "a-term-moon", "a-term-lbl"];
  if (!on) { for (const id of ids) if (map.getLayer(id)) map.removeLayer(id); if (map.getSource("a-term")) map.removeSource("a-term"); return; }
  if (!term) return;
  const feats = term.features.map((f) => ({ ...f, properties: { ...f.properties, op: BAND_OP[f.properties.name] ?? 0.12, kind: f.geometry.type === "Point" ? "sun" : "band" } }));
  if (moonNow) feats.push({ type: "Feature", properties: { name: "sublunar point", kind: "moon" }, geometry: { type: "Point", coordinates: [moonNow.sublunar_lon, moonNow.sublunar_lat] } });
  const data = { type: "FeatureCollection", features: feats };
  if (map.getSource("a-term")) { map.getSource("a-term").setData(data); return; }
  map.addSource("a-term", { type: "geojson", data });
  map.addLayer({ id: "a-term-fill", type: "fill", source: "a-term", filter: ["==", ["get", "kind"], "band"], paint: { "fill-color": "#000820", "fill-opacity": ["get", "op"], "fill-antialias": false } }, "a-sky");
  map.addLayer({ id: "a-term-line", type: "line", source: "a-term", filter: ["==", ["get", "name"], "night (sun below horizon)"], paint: { "line-color": "#ffcc66", "line-width": 1, "line-opacity": 0.6 } }, "a-sky");
  map.addLayer({ id: "a-term-sun", type: "circle", source: "a-term", filter: ["==", ["get", "kind"], "sun"], paint: { "circle-radius": 9, "circle-color": "#ffd23f", "circle-stroke-color": "#fff", "circle-stroke-width": 2, "circle-blur": 0.1 } }, "a-poi");
  map.addLayer({ id: "a-term-moon", type: "circle", source: "a-term", filter: ["==", ["get", "kind"], "moon"], paint: { "circle-radius": 8, "circle-color": "#d8d8e0", "circle-stroke-color": "#555", "circle-stroke-width": 1.5 } }, "a-poi");
  map.addLayer({ id: "a-term-lbl", type: "symbol", source: "a-term", filter: ["!=", ["get", "kind"], "band"], layout: { "text-field": ["case", ["==", ["get", "kind"], "sun"], "Sun overhead", "Moon overhead"], "text-font": ["Noto Sans Regular"], "text-size": 11, "text-offset": [0, 1.5] }, paint: { "text-color": "#fff", "text-halo-color": "#000", "text-halo-width": 1.2 } }, "a-poi");
}

export async function refreshTerminator() {
  const map = ctx.map;
  if (!state.sky.terminator && !state.sky.lights) { termLayers(map); lightsLayer(map); return; }
  try { await loadTerminator(); } catch { return; }
  termLayers(map);
  lightsLayer(map);
  window.__atlasTerminator = term;
  emitPanel();
}

// ---------- night lights masked to the night side ----------
let lightsCanvas = null, lightsTiles = null;
const MERC_LAT = 85.0511287798;
function mercY(lat, H) { const r = Math.max(-MERC_LAT, Math.min(MERC_LAT, lat)) * Math.PI / 180; return (0.5 - Math.log(Math.tan(Math.PI / 4 + r / 2)) / (2 * Math.PI)) * H; }

async function loadLightsTiles() {
  if (lightsTiles) return lightsTiles;
  const z = 2, n = 4;
  const imgs = await Promise.all(Array.from({ length: n * n }, (_, k) => {
    const x = k % n, y = Math.floor(k / n);
    return fetch(`/tiles/gibs-black-marble/${z}/${x}/${y}.png`).then((r) => (r.ok ? r.blob() : null)).then((b) => (b ? createImageBitmap(b) : null)).catch(() => null).then((img) => ({ x, y, img }));
  }));
  lightsTiles = imgs;
  return imgs;
}

async function drawLights() {
  if (!term) return;
  const tiles = await loadLightsTiles();
  const W = 1024, H = 1024;
  if (!lightsCanvas) { lightsCanvas = document.createElement("canvas"); lightsCanvas.width = W; lightsCanvas.height = H; lightsCanvas.id = "nightlights"; }
  const g = lightsCanvas.getContext("2d");
  g.clearRect(0, 0, W, H);
  const band = term.features.find((f) => f.properties.name === "civil twilight ends") || term.features[0];
  g.save();
  g.beginPath();
  for (const poly of band.geometry.coordinates) for (const ring of poly) {
    ring.forEach(([lon, lat], i) => {
      const x = ((lon + 180) / 360) * W, y = mercY(lat, H);
      i ? g.lineTo(x, y) : g.moveTo(x, y);
    });
    g.closePath();
  }
  // the polygon may use longitudes beyond ±180: draw shifted copies too
  g.save(); g.translate(W, 0); g.restore();
  g.clip("evenodd");
  for (const t of tiles) if (t.img) g.drawImage(t.img, t.x * 256, t.y * 256, 256, 256);
  g.restore();
  // shifted copies for rings that wrap the antimeridian
  for (const shift of [-W, W]) {
    g.save(); g.beginPath();
    for (const poly of band.geometry.coordinates) for (const ring of poly) {
      ring.forEach(([lon, lat], i) => { const x = ((lon + 180) / 360) * W + shift, y = mercY(lat, H); i ? g.lineTo(x, y) : g.moveTo(x, y); });
      g.closePath();
    }
    g.clip("evenodd");
    for (const t of tiles) if (t.img) g.drawImage(t.img, t.x * 256, t.y * 256, 256, 256);
    g.restore();
  }
  window.__atlasLights = lightsCanvas;
}

async function lightsLayer(map) {
  const id = "a-lights";
  if (!state.sky.lights) { if (map.getLayer(id)) map.removeLayer(id); if (map.getSource(id)) map.removeSource(id); return; }
  await drawLights();
  if (!lightsCanvas) return;
  const coords = [[-180, MERC_LAT], [180, MERC_LAT], [180, -MERC_LAT], [-180, -MERC_LAT]];
  if (!map.getSource(id)) {
    map.addSource(id, { type: "canvas", canvas: lightsCanvas, coordinates: coords, animate: false });
    map.addLayer({ id, type: "raster", source: id, paint: { "raster-opacity": 0.9, "raster-fade-duration": 0 } }, "a-sky");
  } else {
    const s = map.getSource(id);
    s.play?.(); setTimeout(() => s.pause?.(), 50);
    map.triggerRepaint();
  }
}

// ---------- sun-lit hillshade and sky colours ----------
let lastSunKey = "", lastAppliedSun = "";
const refreshSun = throttle(async () => {
  const map = ctx.map;
  const c = map.getCenter();
  const t = now();
  const key = `${Math.round(c.lat)},${Math.round(c.lng)},${Math.round(t / 120000)}`;
  if (key === lastSunKey && sunNow) { applySun(); return; }
  lastSunKey = key;
  try {
    const r = await sci("sun", { lat: c.lat.toFixed(4), lon: c.lng.toFixed(4), t: new Date(t).toISOString() }, { owner: "scisun" });
    sunNow = { ...r.sun, events: r.events, at: [c.lng, c.lat], t };
    window.__atlasSun = sunNow;
    applySun();
    emitPanel();
  } catch {}
}, 500);

const mixc = (a, b, t) => {
  const h = (s) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16));
  const A = h(a), B = h(b);
  return "#" + A.map((v, i) => Math.round(v + (B[i] - v) * Math.max(0, Math.min(1, t))).toString(16).padStart(2, "0")).join("");
};

export function skyColors(el) {
  // el: sun elevation in degrees
  if (el >= 10) return { sky: "#5f9ee8", horizon: "#cfe3f7", fog: "#e3edf6" };
  if (el >= 0) { const t = el / 10; return { sky: mixc("#4d6fb0", "#5f9ee8", t), horizon: mixc("#f6a35c", "#cfe3f7", t), fog: mixc("#f1c9a0", "#e3edf6", t) }; }
  if (el >= -8) { const t = (el + 8) / 8; return { sky: mixc("#0b1433", "#4d6fb0", t), horizon: mixc("#3b2b52", "#f6a35c", t), fog: mixc("#20243a", "#f1c9a0", t) }; }
  return { sky: "#050a1c", horizon: "#141a33", fog: "#10142a" };
}

function applySun() {
  const map = ctx.map;
  if (!sunNow || !map.getLayer("a-hill")) return;
  const dir = state.settings.sunHillshade ? Math.round(sunNow.azimuth_deg) : 315;
  const alt = state.settings.sunHillshade ? Math.round(Math.max(8, Math.min(80, sunNow.elevation_deg))) : 45;
  const c = skyColors(sunNow.elevation_deg);
  const hasHs = !!map.getLayer("a-hillshade");
  const isGlobe = ctx.map.getProjection?.()?.type === "globe";
  const sig = `${isGlobe}:${state.sky.clearAtmo}:${hasHs}:${dir}:${alt}:${c.sky}:${c.horizon}:${c.fog}`;
  window.__atlasSky = c;
  if (sig === lastAppliedSun) return;
  lastAppliedSun = sig;
  if (hasHs) {
    map.setPaintProperty("a-hillshade", "hillshade-illumination-direction", dir);
    map.setPaintProperty("a-hillshade", "hillshade-illumination-altitude", alt);
  }
  // Directional sun light for fill-extrusion buildings (real solar azimuth).
  try {
    const az = ((sunNow.azimuth_deg ?? 315) * Math.PI) / 180;
    const elev = Math.max(-5, Math.min(90, sunNow.elevation_deg ?? 45));
    const intensity = 0.28 + 0.72 * Math.max(0, Math.sin((elev * Math.PI) / 180));
    map.setLight({ anchor: "viewport", color: "#fff6e2", intensity, position: [1.2, az, Math.PI / 2 - Math.max(0.02, (elev * Math.PI) / 180)] });
  } catch {}
  // MapLibre's globe renderer emits "calculateFogMatrix is not supported"
  // for any sky/fog style; the globe already has its own atmosphere, so only
  // style the flat map's sky.
  if (isGlobe) return;
  try {
    if (state.sky.clearAtmo) {
      map.setSky({ "sky-color": "#0b1220", "horizon-color": "#0b1220", "fog-color": "rgba(0,0,0,0)",
        "sky-horizon-blend": 0, "horizon-fog-blend": 0, "fog-ground-blend": 0, "atmosphere-blend": 0 });
      for (const id of ["a-term-fill", "a-term-line", "a-term-sun", "a-term-moon", "a-term-lbl"]) {
        if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", "none");
      }
      return;
    }
    map.setSky({ "sky-color": c.sky, "horizon-color": c.horizon, "fog-color": c.fog, "sky-horizon-blend": 0.45, "horizon-fog-blend": 0.12, "fog-ground-blend": 0.06,
      "atmosphere-blend": ["interpolate", ["linear"], ["zoom"], 0, 1, 5, 1, 7, 0] });
    for (const id of ["a-term-fill", "a-term-line", "a-term-sun", "a-term-moon", "a-term-lbl"]) {
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", "visible");
    }
  } catch {}
}

// ---------- stars and moon behind the globe ----------
let stars = null;
async function loadStars() {
  if (stars) return stars;
  const r = await sci("stars", { maxmag: 5.6 });
  stars = r.stars.map(([ra, dec, mag, R, G, B]) => {
    const a = ra * Math.PI / 180, d = dec * Math.PI / 180;
    return { v: [Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d)], mag, c: `rgb(${R},${G},${B})` };
  });
  return stars;
}

async function loadFrame() {
  const t = now();
  if (frame && Math.abs(frame.t - t) < 120000) return frame;
  const r = await sci("frame", { t: new Date(t).toISOString(), lat: 0, lon: 0 });
  frame = { t, gast: r.gast_deg, moon: r.moon?.ecef, moonIllum: r.moon?.illuminated, planets: r.planets || [] };
  return frame;
}

const drawStars = throttle(() => {
  const cv = $("#starfield");
  const map = ctx.map;
  const W = cv.clientWidth, H = cv.clientHeight, dpr = devicePixelRatio || 1;
  if (cv.width !== W * dpr) { cv.width = W * dpr; cv.height = H * dpr; }
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const z = map.getZoom();
  const show = state.sky.stars && state.globe && z < 5.5 && stars && frame;
  cv.dataset.count = show ? String(stars.length) : "0";
  if (!show) return;
  const fade = Math.max(0, Math.min(1, (5.5 - z) / 1.5));
  const c = map.getCenter(), rad = Math.PI / 180;
  const φ = c.lat * rad, λ = c.lng * rad, β = map.getBearing() * rad, pit = map.getPitch() * rad;
  // camera basis in ECEF: forward looks at the Earth's centre
  const r = [Math.cos(φ) * Math.cos(λ), Math.cos(φ) * Math.sin(λ), Math.sin(φ)];
  const north = [-Math.sin(φ) * Math.cos(λ), -Math.sin(φ) * Math.sin(λ), Math.cos(φ)];
  const east = [-Math.sin(λ), Math.cos(λ), 0];
  let up = north.map((v, i) => v * Math.cos(β) + east[i] * Math.sin(β));
  let fwd = r.map((v) => -v);
  // pitch tilts the view up toward the horizon
  const f2 = fwd.map((v, i) => v * Math.cos(pit) + up[i] * Math.sin(pit));
  up = up.map((v, i) => v * Math.cos(pit) - fwd[i] * Math.sin(pit));
  fwd = f2;
  const right = [fwd[1] * up[2] - fwd[2] * up[1], fwd[2] * up[0] - fwd[0] * up[2], fwd[0] * up[1] - fwd[1] * up[0]];
  const focal = (H / 2) / Math.tan((36.87 / 2) * rad);
  const gs = frame.gast * rad, cg = Math.cos(gs), sg = Math.sin(gs);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const proj = (v) => { const d = dot(v, fwd); if (d <= 0.05) return null; return [W / 2 + (dot(v, right) / d) * focal * -1, H / 2 - (dot(v, up) / d) * focal]; };
  let drawn = 0;
  for (const s of stars) {
    // J2000 equatorial -> Earth-fixed (rotate by -GAST about z)
    const v = [s.v[0] * cg + s.v[1] * sg, -s.v[0] * sg + s.v[1] * cg, s.v[2]];
    const p = proj(v);
    if (!p || p[0] < 0 || p[1] < 0 || p[0] > W || p[1] > H) continue;
    const size = Math.max(0.4, 2.6 - s.mag * 0.42);
    g.globalAlpha = fade * Math.max(0.25, Math.min(1, 1.2 - s.mag * 0.14));
    g.fillStyle = s.c;
    g.beginPath(); g.arc(p[0], p[1], size, 0, 7); g.fill();
    drawn++;
  }
  if (frame.moon) {
    const p = proj(frame.moon);
    if (p) {
      g.globalAlpha = fade;
      g.fillStyle = "#e8e6df"; g.beginPath(); g.arc(p[0], p[1], 7, 0, 7); g.fill();
      g.fillStyle = "#111"; g.globalAlpha = fade * (1 - (frame.moonIllum ?? 1)) * 0.9;
      g.beginPath(); g.arc(p[0] + 3, p[1], 6.5, 0, 7); g.fill();
    }
  }
  g.globalAlpha = 1;
  cv.dataset.drawn = String(drawn);
}, 33);

async function refreshStars() {
  if (!state.sky.stars) { drawStars(); return; }
  try { await Promise.all([loadStars(), loadFrame()]); } catch {}
  drawStars();
}

// ---------- Sky panel ----------
let panelRoot = null, panelPoint = null;
const emitPanel = debounce(() => { if (panelRoot?.isConnected && !panelRoot.closest("[hidden]")) drawPanel(); }, 200);

async function dayEvents(lnglat) {
  // sun and moon rise/set, golden and blue hour from geomath frames (5 min steps)
  const t = now();
  const d0 = new Date(t); d0.setHours(0, 0, 0, 0);
  const t0 = new Date(d0.getTime()).toISOString(), t1 = new Date(d0.getTime() + 86400000).toISOString();
  const r = await sci("frames", { t0, t1, n: 289 });
  const φ = lnglat[1] * Math.PI / 180, λ = lnglat[0] * Math.PI / 180;
  const up = [Math.cos(φ) * Math.cos(λ), Math.cos(φ) * Math.sin(λ), Math.sin(φ)];
  const elev = (v) => Math.asin(v[0] * up[0] + v[1] * up[1] + v[2] * up[2]) * 180 / Math.PI;
  const cross = (key, h, dir) => {
    const out = [];
    for (let i = 1; i < r.frames.length; i++) {
      const a = elev(r.frames[i - 1][key]), b = elev(r.frames[i][key]);
      if ((dir > 0 && a < h && b >= h) || (dir < 0 && a >= h && b < h)) {
        const f = (h - a) / (b - a);
        out.push(r.frames[i - 1].t + f * (r.frames[i].t - r.frames[i - 1].t));
      }
    }
    return out;
  };
  return {
    moonrise: cross("moon", 0.125, 1)[0], moonset: cross("moon", 0.125, -1)[0],
    goldenAmEnd: cross("sun", 6, 1)[0], goldenPmStart: cross("sun", 6, -1)[0],
    blueAmStart: cross("sun", -6, 1)[0], blueAmEnd: cross("sun", -4, 1)[0], bluePmStart: cross("sun", -4, -1)[0], bluePmEnd: cross("sun", -6, -1)[0],
  };
}

function drawSkyDome(canvas, skyData, horizon) {
  const W = 250, H = 250, dpr = devicePixelRatio || 1;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  canvas.style.width = W + "px";
  canvas.style.height = H + "px";
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);

  const cx = W / 2, cy = H / 2, R = 104;
  // Stereographic/zenith projection: N at top, E at left (looking up at the sky) or E at right (map-aligned).
  // Use map-aligned compass (N top, E right) so it matches the terrain horizon & satellite polar plot.
  const proj = (az, elv) => {
    const r = R * (1 - Math.max(-2, Math.min(90, elv)) / 90);
    const a = (az - 90) * Math.PI / 180;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };

  const sunEl = skyData?.sun?.el ?? -18;
  const col = skyColors(sunEl);
  const grad = g.createRadialGradient(cx, cy, 4, cx, cy, R);
  grad.addColorStop(0, col.sky);
  grad.addColorStop(1, sunEl < -6 ? "#0d152e" : col.horizon);
  g.fillStyle = grad;
  g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill();

  // Grid rings (30°, 60°) & N/S, E/W crosshairs
  g.strokeStyle = "rgba(255,255,255,0.16)";
  g.lineWidth = 1;
  for (const e of [0, 30, 60]) {
    g.beginPath(); g.arc(cx, cy, R * (1 - e / 90), 0, Math.PI * 2); g.stroke();
  }
  g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.stroke();

  // Stars & Planets
  const objs = skyData?.objects || [];
  for (const o of objs) {
    if (o.el < 0) continue;
    const [x, y] = proj(o.az, o.el);
    if (o.kind === "planet") {
      g.fillStyle = "#ffd166";
      g.beginPath(); g.arc(x, y, 3.2, 0, Math.PI * 2); g.fill();
      g.fillStyle = "#ffe8a3";
      g.font = "600 9.5px system-ui, sans-serif";
      g.fillText(o.name, x + 5, y + 3);
    } else {
      const sz = Math.max(0.6, 2.7 - o.mag * 0.42);
      const rgb = o.rgb ? `rgb(${o.rgb[0]},${o.rgb[1]},${o.rgb[2]})` : "#fff";
      g.fillStyle = rgb;
      g.globalAlpha = sunEl > 0 ? Math.max(0.15, 0.5 - o.mag * 0.1) : Math.max(0.25, 1.05 - o.mag * 0.15);
      g.beginPath(); g.arc(x, y, sz, 0, Math.PI * 2); g.fill();
      if (o.name && o.mag < 1.6) {
        g.globalAlpha = 0.85;
        g.fillStyle = "#cfd8ea";
        g.font = "9px system-ui, sans-serif";
        g.fillText(o.name, x + 4, y - 3);
      }
    }
  }
  g.globalAlpha = 1;

  // Sun & Moon
  if (skyData?.moon && skyData.moon.el >= -1) {
    const [mx, my] = proj(skyData.moon.az, skyData.moon.el);
    g.fillStyle = "#e6e4dc";
    g.beginPath(); g.arc(mx, my, 5.2, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "#222"; g.lineWidth = 1; g.stroke();
    g.fillStyle = "#fff"; g.font = "9.5px system-ui, sans-serif";
    g.fillText("Moon", mx + 7, my + 3);
  }
  if (skyData?.sun && skyData.sun.el >= -2) {
    const [sx, sy] = proj(skyData.sun.az, skyData.sun.el);
    g.fillStyle = "#ffd23f";
    g.beginPath(); g.arc(sx, sy, 6, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "#fff"; g.lineWidth = 1.5; g.stroke();
  }

  // Terrain Horizon mask ring
  const elDegs = horizon?.el_deg || horizon?.ElDeg;
  if (Array.isArray(elDegs) && elDegs.length > 0) {
    const step = horizon.step_deg || horizon.StepDeg || (360 / elDegs.length);
    g.fillStyle = "rgba(65, 50, 35, 0.65)";
    g.strokeStyle = "rgba(215, 165, 95, 0.85)";
    g.lineWidth = 1.2;
    g.beginPath();
    for (let i = 0; i <= elDegs.length; i++) {
      const az = (i % elDegs.length) * step;
      const [x, y] = proj(az, 0);
      i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
    }
    for (let i = elDegs.length; i >= 0; i--) {
      const idx = i % elDegs.length;
      const az = idx * step;
      const elv = Math.max(0, elDegs[idx]);
      const [x, y] = proj(az, elv);
      g.lineTo(x, y);
    }
    g.closePath();
    g.fill();
    g.stroke();
  }

  // Cardinal bearings
  g.fillStyle = "#d0dcf0";
  g.font = "600 10.5px system-ui, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText("N", cx, cy - R - 9);
  g.fillText("E", cx + R + 9, cy);
  g.fillText("S", cx, cy + R + 9);
  g.fillText("W", cx - R - 9, cy);
}

async function drawPanel() {
  const root = panelRoot;
  if (!root) return;
  const map = ctx.map;
  const ll = panelPoint || map.getCenter().toArray();
  root.innerHTML = "";
  const sw = (k, label, ex) => el("label.row", el("input", { type: "checkbox", "data-sky": k, checked: state.sky[k], onchange: (e) => patch("sky", { [k]: e.target.checked }) }), label, ex ? " " : "", ex ? explainBtn(ex) : "");
  root.append(
    sw("terminator", "Day and night, with twilight bands", "terminator"),
    sw("lights", "City lights on the night side"),
    sw("stars", "Stars and Moon around the globe", "stars"),
    sw("clearAtmo", "Clear atmosphere — peak through haze to the horizon", "clearAtmo"),
    el("label.row", el("input", { type: "checkbox", checked: state.settings.sunHillshade, onchange: (e) => import("../core/state.js").then((s) => s.setSetting("sunHillshade", e.target.checked)) }), "Light the hillshade from the real sun"),
    el("p", el("small", `For ${panelPoint ? "the chosen point" : "the map centre"}: ${format(ll[1], ll[0], "dd").replace(/(\.\d{3})\d+/g, "$1")} at ${fmtTime(now())}`)),
  );

  const domeWrap = el("div.sky-dome-wrap", { style: { display: "flex", flexDirection: "column", alignItems: "center", margin: "8px 0 10px" } });
  const domeCv = el("canvas.sky-dome");
  domeWrap.append(domeCv, el("small.muted", "Local Sky Dome (zenith up · planets, stars & terrain horizon)"));
  root.append(domeWrap);

  const kv = el("div.kv.sky-readout");
  root.append(kv);
  try {
    const t = new Date(now()).toISOString();
    const [s, m, skyD, ecl, mag] = await Promise.all([
      sci("sun", { lat: ll[1], lon: ll[0], t }),
      sci("moon", { lat: ll[1], lon: ll[0], t }),
      sci("sky", { lat: ll[1], lon: ll[0], t, maxmag: 4.8 }).catch(() => null),
      sci("eclipse", { lat: ll[1], lon: ll[0], t }).catch(() => null),
      sci("magnetic", { lat: ll[1], lon: ll[0], t }).catch(() => null),
    ]);
    drawSkyDome(domeCv, skyD, null);
    sci("horizon", { lat: ll[1], lon: ll[0], max: 45, step: 2 }).then((hz) => {
      if (hz?.horizon) drawSkyDome(domeCv, skyD, hz.horizon);
    }).catch(() => {});

    const ev = s.events || {};
    const T = (x) => (x ? fmtTime(typeof x === "number" ? x : Date.parse(x)) : "none today");
    kv.append(
      el("span", "Sun"), el("span", { "data-sun-az": s.sun.azimuth_deg, "data-sun-el": s.sun.elevation_deg }, `${fmtDeg(s.sun.elevation_deg)} above the horizon, toward ${compassPoint(s.sun.azimuth_deg)} (${fmtDeg(s.sun.azimuth_deg)}) `, explainBtn("sun")),
      el("span", "Sunrise"), el("span", { "data-sunrise": ev.sunrise || "" }, T(ev.sunrise)),
      el("span", "Sunset"), el("span", { "data-sunset": ev.sunset || "" }, T(ev.sunset)),
      el("span", "Day length"), el("span", ev.day_length_h != null ? `${Math.floor(ev.day_length_h)} h ${Math.round((ev.day_length_h % 1) * 60)} min` : ""),
      el("span", "Civil twilight"), el("span", `${T(ev.civil_dawn)} and ${T(ev.civil_dusk)}`),
      el("span", "Refraction now"), el("span", `${nf(s.sun.refraction_deg * 60, 1)} arcminutes `, explainBtn("refraction")),
      el("span", "Moon"), el("span", `${m.moon.phase_name}, ${Math.round(m.moon.illuminated_fraction * 100)}% lit, ${fmtDeg(m.moon.elevation_deg)} up `, explainBtn("moon")),
    );
    if (skyD?.objects) {
      const planets = skyD.objects.filter((o) => o.kind === "planet" && o.el > 0);
      kv.append(
        el("span", "Visible planets"),
        el("span", planets.length ? planets.map((p) => `${p.name} (${fmtDeg(p.el, 0)} ${compassPoint(p.az)})`).join(", ") : "none above horizon ", explainBtn("planets")),
      );
    }
    if (ecl) {
      const sTxt = ecl.solar_type !== "none" ? `${ecl.solar_type} solar (${Math.round(ecl.solar_obscuration * 100)}% obscured)` : `no solar (sep ${fmtDeg(ecl.solar_separation_deg, 1)})`;
      const lTxt = ecl.lunar_type !== "none" ? `${ecl.lunar_type} lunar` : "no lunar";
      kv.append(el("span", "Eclipse check"), el("span", `${sTxt} · ${lTxt}`));
    }
    if (mag && mag.declination_deg != null) {
      const d = mag.declination_deg;
      kv.append(
        el("span", "Magnetic field"),
        el("span", `${nf(Math.abs(d), 2)}° ${d >= 0 ? "E" : "W"} decl · dip ${nf(mag.inclination_deg, 1)}° · ${nf(mag.total_nt / 1000, 1)} µT `, explainBtn("magnetic")),
      );
    }
    dayEvents(ll).then((d) => {
      kv.append(
        el("span", "Golden hour"), el("span", `until ${T(d.goldenAmEnd)}, and from ${T(d.goldenPmStart)}`),
        el("span", "Blue hour"), el("span", `${T(d.blueAmStart)} to ${T(d.blueAmEnd)}, ${T(d.bluePmStart)} to ${T(d.bluePmEnd)}`),
        el("span", "Moonrise"), el("span", T(d.moonrise)),
        el("span", "Moonset"), el("span", T(d.moonset)),
      );
    }).catch(() => {});
  } catch (e) { kv.append(el("span", "Sun"), el("span.err", e.message)); }

  root.append(buildSatSection());
  root.append(el("p", el("button.link", { type: "button", onclick: () => openSpaceView() }, "Open the Space view (science globe)")));
  if (panelPoint) root.append(el("button.link", { type: "button", onclick: () => { panelPoint = null; drawPanel(); } }, "Use the map centre instead"));
}

export function openSkyPanel(lnglat) {
  panelPoint = lnglat || null;
  openLeft("sky");
  drawPanel();
}

export const pane = { render: (n) => { panelRoot = n; }, onShow: () => drawPanel() };

export function openSpaceView() {
  openModal("Space view", (b) => {
    b.style.padding = "0";
    b.append(el("iframe", { src: "/science/", title: "Science globe", style: { width: "100%", height: "70vh", border: "0", display: "block" } }));
  });
}

export function toggleClearAtmosphere() {
  patch("sky", { clearAtmo: !state.sky.clearAtmo });
}

export function install() {
  const map = ctx.map;
  installSats();
  afterStyle(() => { termLayers(map); lightsLayer(map); applySun(); }, 60);
  on("sky", () => { applySun(); refreshTerminator(); refreshStars(); emitPanel(); });
  on("clock", (_, why) => { if (why === "buffer") return; if (state.sky.terminator || state.sky.lights) refreshTerminator(); if (why === "play") return; refreshSun(); frame = null; if (state.sky.stars) refreshStars(); emitPanel(); });
  on("hillshadeLayer", () => applySun());
  on("settings", (k) => { if (k === "sunHillshade") applySun(); });
  on("globe", () => drawStars());
  map.on("move", () => drawStars());
  map.on("moveend", () => { refreshSun(); emitPanel(); });
  window.addEventListener("resize", () => drawStars());
  refreshSun();
  refreshStars();
  setInterval(() => { if (state.clock.live) { refreshSun(); if (state.sky.terminator || state.sky.lights) { term = null; refreshTerminator(); } } }, 120000);
}

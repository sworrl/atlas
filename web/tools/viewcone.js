// 3D view cone: CPU ray-cast against the loaded DEM and the property's 3D
// structures, rendered as a depth-tested WebGL mesh (lines + hit points) so
// terrain and buildings occlude the cone correctly. This complements the
// server-side 2D RF viewshed with a true perspective view cone.

import { state, ctx } from "../core/state.js";
import { el, nf } from "../core/util.js";
import { format } from "../core/coords.js";
import { fmtDist } from "../core/units.js";
import { openRight, closeRight, rightKey } from "../ui/panels.js";
import { toast } from "../ui/toast.js";
import { toFeatures as myPlaceFeatures } from "../places/store.js";
import { sample } from "../core/terrain-sample.js";
import { MercatorCoordinate } from "../vendor/maplibre-gl@6.13.0/maplibre-gl.mjs";

const LAYER = "a-viewcone";
const SRC = "a-viewcone-apex";
let point = null, body = null;
const form = { bearing: 0, tilt: 10, hfov: 60, vfov: 30, range: 2, eye: 15 };
let last = null;

const elevAt = (lon, lat) => {
  const m = ctx.map;
  let e = null;
  try { e = m.queryTerrainElevation?.([lon, lat]); } catch {}
  if (!Number.isFinite(e)) {
    const s = sample(lon, lat);
    if (s && !s.pending && Number.isFinite(s.elev)) e = s.elev;
  }
  return Number.isFinite(e) ? e : 0;
};

async function ensureTerrain() {
  const m = ctx.map;
  if (m.getTerrain()) return false;
  m.setTerrain({ source: "a-dem", exaggeration: state.terrain.exag || 1.5 });
  await new Promise((res) => {
    let done = false;
    const fin = () => { if (!done) { done = true; res(); } };
    m.once("idle", fin);
    setTimeout(fin, 2600);
  });
  return true;
}

function structureBoxes() {
  const out = [];
  for (const f of myPlaceFeatures(true)) {
    if (f.properties?.kind !== "structure") continue;
    const h = Number(f.properties.height_ft);
    if (!(h > 0)) continue;
    if (f.geometry?.type !== "Polygon") continue;
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const c of f.geometry.coordinates?.[0] || []) {
      if (!Array.isArray(c)) continue;
      minx = Math.min(minx, c[0]); maxx = Math.max(maxx, c[0]);
      miny = Math.min(miny, c[1]); maxy = Math.max(maxy, c[1]);
    }
    if (!Number.isFinite(minx)) continue;
    const base = elevAt((minx + maxx) / 2, (miny + maxy) / 2);
    out.push({ name: f.properties.name, minx, maxx, miny, maxy, top: base + h * 0.3048 });
  }
  return out;
}

function rayBox(o, d, box) {
  // slab test in lon/lat/alt, t in [0,1]
  let t0 = 0, t1 = 1;
  const axes = [
    [o[0], d[0], box.minx, box.maxx],
    [o[1], d[1], box.miny, box.maxy],
    [o[2], d[2], -1e9, box.top],
  ];
  for (const [oo, dd, lo, hi] of axes) {
    if (Math.abs(dd) < 1e-12) { if (oo < lo || oo > hi) return null; continue; }
    let a = (lo - oo) / dd, b = (hi - oo) / dd;
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    if (t0 > t1) return null;
  }
  return t0;
}

function castCone(observer, opts) {
  const [lon0, lat0] = observer;
  const ground = elevAt(lon0, lat0);
  const eye = ground + opts.eye;
  const boxes = structureBoxes();
  const rays = [], hits = [];
  const NA = 40, NE = 14;
  const maxD = opts.range * 1000;
  const step = Math.max(5, maxD / 220);
  for (let ia = 0; ia <= NA; ia++) {
    const az = (opts.bearing - opts.hfov / 2 + (opts.hfov * ia) / NA) * Math.PI / 180;
    for (let ie = 0; ie <= NE; ie++) {
      const elv = (-opts.tilt - opts.vfov / 2 + (opts.vfov * ie) / NE) * Math.PI / 180;
      const cosEl = Math.cos(elv), sinEl = Math.sin(elv);
      const dEast = Math.sin(az) * cosEl, dNorth = Math.cos(az) * cosEl;
      let hit = null;
      for (let d = 8; d <= maxD; d += step) {
        const lat = lat0 + (d * dNorth) / 111320;
        const lon = lon0 + (d * dEast) / (111320 * Math.cos((lat * Math.PI) / 180));
        const alt = eye + d * sinEl;
        const g = elevAt(lon, lat);
        if (alt <= g) { hit = { lon, lat, alt: Math.max(g, alt), d }; break; }
      }
      // building occlusion
      const far = {
        lon: lon0 + (maxD * dEast) / (111320 * Math.cos((lat0 * Math.PI) / 180)),
        lat: lat0 + (maxD * dNorth) / 111320,
        alt: eye + maxD * sinEl,
      };
      const o = [lon0, lat0, eye];
      const dd = [far.lon - lon0, far.lat - lat0, far.alt - eye];
      for (const b of boxes) {
        const t = rayBox(o, dd, b);
        if (t != null && t > 0.0005 && t <= 1) {
          const d = t * maxD;
          if (!hit || d < hit.d) {
            hit = { lon: o[0] + dd[0] * t, lat: o[1] + dd[1] * t, alt: o[2] + dd[2] * t, d, building: b.name };
          }
        }
      }
      if (hit) {
        rays.push([lon0, lat0, eye, hit.lon, hit.lat, hit.alt, hit.d]);
        hits.push(hit);
      }
    }
  }
  return { eye, ground, rays, hits, boxes: boxes.length, raysCast: (NA + 1) * (NE + 1) };
}

function hexRgb(h) {
  h = h.replace("#", "");
  return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
}

function addConeLayer(rays, maxD) {
  const map = ctx.map;
  if (map.getLayer(LAYER)) { map.removeLayer(LAYER); }
  if (map.getSource(SRC)) map.removeSource(SRC);
  const V = [];
  const C = [];
  const near = hexRgb("#22d3ee"), far = hexRgb("#f472b6");
  const mc = (lon, lat, alt) => MercatorCoordinate.fromLngLat([lon, lat], alt);
  for (const r of rays) {
    const a = mc(r[0], r[1], r[2]), b = mc(r[3], r[4], r[5]);
    const t = Math.min(1, r[6] / maxD);
    const c = [near[0] + (far[0] - near[0]) * t, near[1] + (far[1] - near[1]) * t, near[2] + (far[2] - near[2]) * t];
    V.push(a.x, a.y, a.z, b.x, b.y, b.z);
    C.push(...c, ...c);
  }
  const linePos = new Float32Array(V), lineCol = new Float32Array(C);
  const layer = {
    id: LAYER,
    type: "custom",
    renderingMode: "3d",
    onAdd(map, gl) {
      this.gl = gl;
      const vs = `attribute vec3 a_pos; attribute vec3 a_color; uniform mat4 u_matrix; varying vec3 v_color;
        void main(){ gl_Position = u_matrix * vec4(a_pos, 1.0); v_color = a_color; gl_PointSize = 3.0; }`;
      const fs = `precision mediump float; varying vec3 v_color; void main(){ gl_FragColor = vec4(v_color, 0.9); }`;
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
      gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      this.p = p;
      this.pos = gl.getAttribLocation(p, "a_pos");
      this.col = gl.getAttribLocation(p, "a_color");
      this.mat = gl.getUniformLocation(p, "u_matrix");
      this.buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
      gl.bufferData(gl.ARRAY_BUFFER, linePos, gl.STATIC_DRAW);
      this.colBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.colBuf);
      gl.bufferData(gl.ARRAY_BUFFER, lineCol, gl.STATIC_DRAW);
      this.count = linePos.length / 3;
    },
    render(gl, matrix) {
      if (!this.p) return;
      gl.useProgram(this.p);
      const pd = matrix?.defaultProjectionData;
      const raw = matrix?.modelViewProjectionMatrix || pd?.mainMatrix || pd?.fallbackMatrix || matrix?.mainMatrix || matrix || ctx.map.transform?.mercatorMatrix;
      const m = new Float32Array(16);
      for (let i = 0; i < 16; i++) m[i] = raw?.[i] ?? 0;
      gl.uniformMatrix4fv(this.mat, false, m);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(false);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
      gl.enableVertexAttribArray(this.pos);
      gl.vertexAttribPointer(this.pos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.colBuf);
      gl.enableVertexAttribArray(this.col);
      gl.vertexAttribPointer(this.col, 3, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.LINES, 0, this.count);
      gl.depthMask(true);
    },
    onRemove() {
      try { this.gl.deleteBuffer(this.buf); this.gl.deleteBuffer(this.colBuf); this.gl.deleteProgram(this.p); } catch {}
    },
  };
  map.addLayer(layer);
  // Visible fallback/outline in the normal style graph (also acts as the
  // ground footprint when the custom 3D pass is occluded).
  const feats = rays.map((r) => {
    const t = Math.min(1, r[6] / maxD);
    const c = `rgb(${Math.round(34 + (244 - 34) * t)},${Math.round(211 + (114 - 211) * t)},${Math.round(238 + (182 - 238) * t)})`;
    return { type: "Feature", properties: { color: c }, geometry: { type: "LineString", coordinates: [[r[0], r[1]], [r[3], r[4]]] } };
  });
  if (map.getLayer("a-viewcone-lines")) map.removeLayer("a-viewcone-lines");
  if (map.getSource("a-viewcone-lines")) map.removeSource("a-viewcone-lines");
  map.addSource("a-viewcone-lines", { type: "geojson", data: { type: "FeatureCollection", features: feats } });
  map.addLayer({ id: "a-viewcone-lines", type: "line", source: "a-viewcone-lines", paint: { "line-color": ["get", "color"], "line-width": 1.4, "line-opacity": 0.95 } });
  map.addSource(SRC, { type: "geojson", data: { type: "Feature", geometry: { type: "Point", coordinates: [rays[0][0], rays[0][1]] }, properties: {} } });
  map.addLayer({ id: SRC + "-pt", type: "circle", source: SRC, paint: { "circle-radius": 6, "circle-color": "#22d3ee", "circle-stroke-color": "#fff", "circle-stroke-width": 2 } });
}

export function clearCone() {
  const map = ctx.map;
  if (map.getLayer(LAYER)) map.removeLayer(LAYER);
  if (map.getLayer(SRC + "-pt")) map.removeLayer(SRC + "-pt");
  if (map.getSource(SRC)) map.removeSource(SRC);
  if (map.getLayer("a-viewcone-lines")) map.removeLayer("a-viewcone-lines");
  if (map.getSource("a-viewcone-lines")) map.removeSource("a-viewcone-lines");
}

async function run() {
  if (!point) { toast("Place the observer first."); return; }
  const out = body.querySelector(".vc-out");
  out.innerHTML = "";
  out.append(el("p.vc-status", "Casting rays against terrain and buildings…"));
  const t0 = performance.now();
  const toggled = await ensureTerrain();
  let res;
  try {
    res = castCone(point, { ...form });
  } finally {
    if (toggled) ctx.map.setTerrain(null);
  }
  if (!res.rays.length) {
    out.innerHTML = "";
    out.append(el("p.err", "No terrain or building hit inside the cone. Try a lower down-tilt or a longer range."));
    return;
  }
  addConeLayer(res.rays, form.range * 1000);
  last = res;
  window.__viewcone = { ...res, ms: Math.round(performance.now() - t0) };
  out.innerHTML = "";
  out.append(el("div.kv.vc-result",
    el("span", "Rays"), el("span", `${nf(res.hits.length)} hit / ${nf(res.raysCast)} cast`),
    el("span", "Eye"), el("span", `${nf(res.eye, 0)} m AMSL (${nf(form.eye, 1)} m above ground)`),
    el("span", "Occluders"), el("span", `${res.boxes} building footprints`),
    el("span", "Range"), el("span", fmtDist(form.range * 1000)),
  ), el("p", "Cyan = near, magenta = far. The mesh is depth-tested against the terrain and 3D buildings."));
}

function renderForm() {
  body.innerHTML = "";
  const num = (label, key, attrs) => el("label.stack", label, el("input", { type: "number", step: "any", value: form[key], ...attrs, oninput: (e) => { form[key] = +e.target.value; } }));
  body.append(
    el("p", point ? `Observer at ${format(point[1], point[0], state.settings.coordFormat)}` : "Right-click the map and choose 3D view cone."),
    el("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 10px" } },
      num("Bearing (°)", "bearing", { min: 0, max: 360 }), num("Down tilt (°)", "tilt", { min: -60, max: 89 }),
      num("Horizontal FOV (°)", "hfov", { min: 5, max: 170 }), num("Vertical FOV (°)", "vfov", { min: 5, max: 120 }),
      num("Range (km)", "range", { min: 0.1, max: 20 }), num("Eye height (m)", "eye", { min: 0.5, max: 100 })),
    el("div.actions",
      el("button.primary", { type: "button", onclick: run }, "Cast 3D view cone"),
      el("button", { type: "button", onclick: () => { clearCone(); const o = body.querySelector(".vc-out"); if (o) o.innerHTML = ""; } }, "Clear"),
    ),
    el("div.vc-out"),
  );
}

export function open(lnglat) {
  point = lnglat || point;
  form.bearing = Math.round(ctx.map.getBearing());
  body = openRight({ key: "viewcone", title: "3D view cone (ray-cast)", snap: "half", render: () => {}, onClose: (r) => { if (r !== "replaced") clearCone(); } });
  renderForm();
  if (point) run();
}

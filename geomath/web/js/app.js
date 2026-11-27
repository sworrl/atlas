import * as THREE from 'three';
import { api, getKey, setKey } from './api.js';
import { toECEF, fromECEF, enuBasis, fmt, A, B } from './geo.js';
import { TileManager } from './tiles.js';
import { skyVert, skyFrag, starVert, starFrag, moonVert, moonFrag } from './shaders.js';
import { Tools } from './tools.js';

const $ = (s) => document.querySelector(s);
const D = Math.PI / 180;

// ---------- renderer / scene ----------
const canvas = $('#globe');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, logarithmicDepthBuffer: true, alpha: false });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.setClearColor(0x000000, 1);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1, 1, 1e13);

// Uniforms shared by every terrain tile and the sky.
const shared = {
  uSunDir: { value: new THREE.Vector3(1, 0, 0) },
  uCamPos: { value: new THREE.Vector3() },
  uBetaR: { value: new THREE.Vector3(5.8e-6, 13.5e-6, 33.1e-6) },
  uBetaMs: { value: 3.996e-6 },
  uBetaMa: { value: 0.444e-6 },
  uOzone: { value: new THREE.Vector3(0.65e-6, 1.881e-6, 0.085e-6) },
  uMieG: { value: 0.8 },
  uSunE: { value: 20 },
  uMS: { value: 0.35 },
  uExposure: { value: 0.6 },
  uAtmoOn: { value: 1 },
  uBands: { value: 0 },
  uOv: { value: null },
  uOvBounds: { value: new THREE.Vector4(0, 0, 1, 1) },
  uOvOn: { value: 0 },
  uNightLift: { value: 1 },
  uSunAngRad: { value: 0.2666 * D },
};

const tiles = new TileManager(scene, shared, renderer);

// Atmosphere shell: ellipsoid 100 km above WGS84, drawn from inside.
const skyGeo = new THREE.SphereGeometry(A + 100000, 96, 64);
skyGeo.rotateX(Math.PI / 2); // three's sphere poles are on Y; ECEF's on Z
skyGeo.scale(1, 1, (B + 100000) / (A + 100000));
const sky = new THREE.Mesh(skyGeo, new THREE.ShaderMaterial({
  vertexShader: skyVert, fragmentShader: skyFrag, uniforms: shared, side: THREE.BackSide,
  transparent: true, depthWrite: false,
  blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.SrcAlphaFactor, blendEquation: THREE.AddEquation,
}));
sky.renderOrder = 10;
sky.frustumCulled = false;
scene.add(sky);

// Stars and planets live in a group rotated by R3(GAST)·PN each frame.
const starGroup = new THREE.Group();
starGroup.matrixAutoUpdate = false;
scene.add(starGroup);
const starMat = new THREE.ShaderMaterial({ vertexShader: starVert, fragmentShader: starFrag, uniforms: { uPx: { value: renderer.getPixelRatio() }, uDim: { value: 1 } }, depthWrite: false, transparent: true, blending: THREE.AdditiveBlending });
let planetPts = null;

// Moon: true size at its true distance; lit by the real Sun direction.
const moon = new THREE.Mesh(new THREE.SphereGeometry(1737400, 48, 32), new THREE.ShaderMaterial({ vertexShader: moonVert, fragmentShader: moonFrag, uniforms: { uSunDir: shared.uSunDir } }));
scene.add(moon);
// Sun body for views from space (from inside the atmosphere the sky
// shader draws the disc with its reddening instead).
const sunMesh = new THREE.Mesh(new THREE.SphereGeometry(696340000, 32, 16), new THREE.MeshBasicMaterial({ color: 0xfff6e0 }));
scene.add(sunMesh);

// ---------- camera control: look at a ground point ----------
const view = { lat: 40.0150, lon: -105.2705, h: 1655, range: 2.2e7, heading: 0, tilt: 0 };
try { Object.assign(view, JSON.parse(localStorage.getItem('sci.view') || '{}')); } catch { /* */ }
// Deep links: ?lat=&lon=&range=&tilt=&heading=&t=ISO
const qp = new URLSearchParams(location.search);
for (const k of ['lat', 'lon', 'range', 'tilt', 'heading']) if (qp.has(k)) view[k] = +qp.get(k);

function placeCamera() {
  const t = toECEF(view.lat, view.lon, view.h);
  const b = enuBasis(view.lat, view.lon);
  const st = Math.sin(view.tilt * D), ct = Math.cos(view.tilt * D);
  const sh = Math.sin(view.heading * D), ch = Math.cos(view.heading * D);
  const dir = [0, 1, 2].map((i) => -sh * st * b.e[i] - ch * st * b.n[i] + ct * b.u[i]);
  camera.position.set(t[0] + dir[0] * view.range, t[1] + dir[1] * view.range, t[2] + dir[2] * view.range);
  const fwd = [0, 1, 2].map((i) => sh * b.e[i] + ch * b.n[i]);
  camera.up.set(...[0, 1, 2].map((i) => b.u[i] * st + fwd[i] * ct)).normalize();
  camera.lookAt(t[0], t[1], t[2]);
  const alt = fromECEF(camera.position.x, camera.position.y, camera.position.z).h;
  camera.near = Math.max(0.5, Math.min(alt * 0.05, 1e5));
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  shared.uCamPos.value.copy(camera.position);
  try { localStorage.setItem('sci.view', JSON.stringify(view)); } catch { /* */ }
}

let drag = null;
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, rot: e.button === 2 || e.ctrlKey || e.shiftKey, moved: false };
});
canvas.addEventListener('pointermove', (e) => {
  hover(e);
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
  drag.x = e.clientX; drag.y = e.clientY;
  if (drag.rot) {
    view.heading = (view.heading - dx * 0.3 + 360) % 360;
    view.tilt = Math.max(0, Math.min(88, view.tilt - dy * 0.25));
  } else {
    const mpp = 2 * view.range * Math.tan(camera.fov * D / 2) / canvas.clientHeight;
    const sh = Math.sin(view.heading * D), ch = Math.cos(view.heading * D);
    const de = (-dx * ch - dy * sh) * mpp, dn = (dy * ch - dx * sh) * mpp;
    view.lat = Math.max(-89.9, Math.min(89.9, view.lat + dn / 111320));
    view.lon = ((view.lon + de / (111320 * Math.max(0.05, Math.cos(view.lat * D))) + 540) % 360) - 180;
  }
  placeCamera();
});
canvas.addEventListener('pointerup', (e) => {
  if (drag && !drag.moved && e.button === 0) tools.click(pick(e));
  drag = null;
});
canvas.addEventListener('dblclick', (e) => {
  const p = pick(e);
  if (p) { view.lat = p.lat; view.lon = p.lon; view.range = Math.max(200, view.range / 3); placeCamera(); }
});
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  view.range = Math.max(30, Math.min(8e7, view.range * Math.exp(e.deltaY * 0.0012)));
  placeCamera();
}, { passive: false });
// Touch: pinch to zoom.
let pinch = null;
canvas.addEventListener('touchmove', (e) => {
  if (e.touches.length !== 2) { pinch = null; return; }
  const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
  if (pinch) { view.range = Math.max(30, Math.min(8e7, view.range * pinch / d)); placeCamera(); }
  pinch = d;
}, { passive: true });

const ray = new THREE.Raycaster();
function pick(e) {
  const r = canvas.getBoundingClientRect();
  const m = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(m, camera);
  const hits = ray.intersectObjects(tiles.group.children, false);
  if (!hits.length) return null;
  const p = hits[0].point;
  const g = fromECEF(p.x, p.y, p.z);
  const hh = tiles.heightAt(g.lat, g.lon);
  return { lat: g.lat, lon: g.lon, H: hh.H, N: hh.N, ecef: p.clone() };
}

let hoverT = 0;
function hover(e) {
  const now = performance.now();
  if (now - hoverT < 80) return;
  hoverT = now;
  const p = pick(e);
  if (!p) { $('#cursor').textContent = ''; return; }
  const H = p.H == null ? 'n/a' : p.H.toFixed(1) + ' m';
  const h = p.H == null ? '' : ` · h(ellipsoid) ${(p.H + p.N).toFixed(1)} m`;
  $('#cursor').textContent = `${fmt.ll(p.lat, p.lon)} · H(NAVD88/MSL) ${H} · N(EGM2008) ${p.N.toFixed(2)} m${h}`;
}

// ---------- time ----------
const time = { t: qp.has('t') ? Date.parse(qp.get('t')) : Date.now(), speed: 0, frames: null, pn: null, lastFetch: 0, pending: false };
const speeds = [0, 1, 60, 600, 3600, 86400];

async function ensureFrames(force) {
  const t = time.t;
  const f = time.frames;
  const span = Math.max(3600e3, Math.abs(time.speed) * 120e3);
  if (!force && f && t >= f[0].t && t <= f[f.length - 1].t) return;
  if (time.pending) return;
  time.pending = true;
  try {
    const t0 = new Date(t - (time.speed < 0 ? span : 60e3)).toISOString();
    const t1 = new Date(t + (time.speed < 0 ? 60e3 : span)).toISOString();
    const n = Math.min(721, Math.max(24, Math.ceil(span / 300e3)));
    const r = await api('/frames', { t0, t1, n });
    time.frames = r.frames;
    time.pn = r.pn;
    status('');
  } catch (e) {
    status(e.auth ? 'API key required — enter it at the top right' : 'frames: ' + e.message);
  } finally { time.pending = false; }
}

function frameAt(t) {
  const f = time.frames;
  if (!f) return null;
  let i = 0;
  while (i < f.length - 2 && f[i + 1].t < t) i++;
  const a = f[i], b = f[i + 1] || a;
  const u = b.t === a.t ? 0 : Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t)));
  const lerp = (x, y) => x.map((v, k) => v + (y[k] - v) * u);
  let dg = b.gast - a.gast;
  if (dg < -180) dg += 360;
  return { sun: lerp(a.sun, b.sun), moon: lerp(a.moon, b.moon), moonKm: a.moon_km + (b.moon_km - a.moon_km) * u, gast: a.gast + dg * u, illum: a.illum };
}

// ---------- stars ----------
async function loadStars() {
  try {
    const r = await api('/stars', { maxmag: 6.5 });
    const n = r.stars.length;
    const pos = new Float32Array(n * 3), mag = new Float32Array(n), col = new Float32Array(n * 3);
    r.stars.forEach((s, i) => {
      const ra = s[0] * D, dec = s[1] * D, R = 1e12;
      pos.set([R * Math.cos(dec) * Math.cos(ra), R * Math.cos(dec) * Math.sin(ra), R * Math.sin(dec)], 3 * i);
      mag[i] = s[2];
      col.set([s[3] / 255, s[4] / 255, s[5] / 255], 3 * i);
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aMag', new THREE.BufferAttribute(mag, 1));
    g.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    const pts = new THREE.Points(g, starMat);
    pts.frustumCulled = false;
    starGroup.add(pts);
    $('#starcount').textContent = n + ' stars';
  } catch (e) { status('stars: ' + e.message); }
}

async function loadPlanets() {
  try {
    const r = await api('/frame', { t: new Date(time.t).toISOString() });
    const ps = r.planets || [];
    const pos = new Float32Array(ps.length * 3), mag = new Float32Array(ps.length), col = new Float32Array(ps.length * 3);
    // Planets come in ECEF at time t; convert back to the J2000 frame of
    // the star group: u_J2000 = PNᵀ·R3(−GAST)·u_ECEF.
    const g = r.gast_deg * D;
    ps.forEach((p, i) => {
      const e = p.ecef;
      const td = [Math.cos(g) * e[0] - Math.sin(g) * e[1], Math.sin(g) * e[0] + Math.cos(g) * e[1], e[2]];
      const m = r.pn;
      const j = [0, 1, 2].map((c) => m[0][c] * td[0] + m[1][c] * td[1] + m[2][c] * td[2]);
      pos.set(j.map((v) => v * 9e11), 3 * i);
      mag[i] = Math.min(p.mag, 1.5) - 1;
      col.set([1, 0.92, 0.75], 3 * i);
    });
    if (planetPts) starGroup.remove(planetPts);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aMag', new THREE.BufferAttribute(mag, 1));
    geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    planetPts = new THREE.Points(geo, starMat);
    planetPts.frustumCulled = false;
    starGroup.add(planetPts);
  } catch { /* planets optional */ }
}

function updateSky(fr) {
  if (!fr) return;
  shared.uSunDir.value.set(...fr.sun).normalize();
  // Star group matrix: ECEF = R3(GAST)·PN·u_J2000.
  if (time.pn) {
    const g = fr.gast * D, c = Math.cos(g), s = Math.sin(g);
    const R = [[c, s, 0], [-s, c, 0], [0, 0, 1]];
    const P = time.pn;
    const M = R.map((row) => [0, 1, 2].map((j) => row[0] * P[0][j] + row[1] * P[1][j] + row[2] * P[2][j]));
    starGroup.matrix.set(M[0][0], M[0][1], M[0][2], 0, M[1][0], M[1][1], M[1][2], 0, M[2][0], M[2][1], M[2][2], 0, 0, 0, 0, 1);
    starGroup.matrixWorldNeedsUpdate = true;
  }
  const md = fr.moonKm * 1000;
  moon.position.set(fr.moon[0] * md, fr.moon[1] * md, fr.moon[2] * md);
  sunMesh.position.set(fr.sun[0] * 1.496e11, fr.sun[1] * 1.496e11, fr.sun[2] * 1.496e11);
  const cg = fromECEF(camera.position.x, camera.position.y, camera.position.z);
  sunMesh.visible = cg.h > 120000 || shared.uAtmoOn.value < 0.5;
  // Auto exposure, like an eye or camera adapting: scale by an estimate of
  // the scene illuminance from the Sun's elevation at the camera (from
  // space, the lit disc dominates, so it is held at daylight level).
  const up = enuBasis(cg.lat, cg.lon).u;
  const sinEl = up[0] * fr.sun[0] + up[1] * fr.sun[1] + up[2] * fr.sun[2];
  const sm = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  let est = Math.max(sinEl, 0) + 0.08 * sm(-0.3, 0.2, sinEl) + 0.0015;
  if (cg.h > 50000) est = Math.max(est, 1);
  const user = +$('#exposure').value;
  shared.uExposure.value = $('#autoexp').checked ? user * 0.6 / Math.min(1, est) : user;
  // Stars disappear against a sky brighter than they are: fade them with
  // the sky's brightness at the camera (none above the atmosphere).
  starMat.uniforms.uDim.value = cg.h > 80000 || shared.uAtmoOn.value < 0.5 ? 1 : Math.max(0, 1 - sm(-0.2, 0.05, sinEl));
}

// ---------- UI ----------
function status(s) { $('#status').textContent = s; }

function bindUI() {
  $('#key').value = getKey();
  $('#key').addEventListener('change', (e) => { setKey(e.target.value.trim()); location.reload(); });
  const tin = $('#time');
  const setTimeInput = () => { const d = new Date(time.t); tin.value = new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16); };
  setTimeInput();
  tin.addEventListener('change', () => { time.t = new Date(tin.value).getTime(); ensureFrames(true); tools.timeChanged(time.t); loadPlanets(); });
  $('#now').onclick = () => { time.t = Date.now(); time.speed = 1; $('#speed').value = '1'; ensureFrames(true); setTimeInput(); tools.timeChanged(time.t); };
  $('#speed').onchange = (e) => { time.speed = +e.target.value; ensureFrames(true); };
  $('#scrub').oninput = (e) => { time.t = time.base + (+e.target.value) * 3600e3; ensureFrames(); setTimeInput(); };
  $('#scrub').onchange = () => { tools.timeChanged(time.t); loadPlanets(); };
  $('#scrub').onpointerdown = () => { time.base = time.t; };
  time.base = time.t;
  $('#exag').oninput = (e) => { $('#exagv').textContent = (+e.target.value).toFixed(1) + '×'; tiles.setExaggeration(+e.target.value); };
  $('#layer').onchange = (e) => tiles.setLayer(e.target.value);
  $('#naip').onchange = (e) => { tiles.naip = e.target.checked; for (const t of tiles.tiles.values()) if (t.z >= 17) tiles.dropTexture(t); };
  $('#atmo').onchange = (e) => { shared.uAtmoOn.value = e.target.checked ? 1 : 0; };
  $('#bands').onchange = (e) => { shared.uBands.value = e.target.checked ? 1 : 0; };
  $('#stars').onchange = (e) => { starGroup.visible = e.target.checked; };
  $('#terrain').onchange = (e) => tiles.setTerrain(e.target.checked);
  $('#bathy').onchange = (e) => tiles.setBathymetry(e.target.checked);
  $('#exposure').oninput = (e) => { if (!$('#autoexp').checked) shared.uExposure.value = +e.target.value; };
  $('#home').onclick = () => { Object.assign(view, { lat: 40.0150, lon: -105.2705, range: 60000, tilt: 55, heading: 20 }); placeCamera(); };
  $('#space').onclick = () => { Object.assign(view, { range: 2.2e7, tilt: 0 }); placeCamera(); };
  $('#north').onclick = () => { view.heading = 0; placeCamera(); };
  for (const b of document.querySelectorAll('[data-explain]')) b.onclick = () => tools.explain(b.dataset.explain);
}

function resize() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.floor(w * renderer.getPixelRatio()) || canvas.height !== Math.floor(h * renderer.getPixelRatio())) {
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
}

// ---------- main loop ----------
let last = performance.now();
let readT = 0;
const tools = new Tools({ scene, camera, tiles, shared, view, time, placeCamera, status, api, fmt });

function frame(now) {
  const dt = now - last;
  last = now;
  if (time.speed) {
    time.t += dt * time.speed;
    ensureFrames();
    const s = $('#time');
    if (now - readT > 500) { const d = new Date(time.t); s.value = new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16); }
  }
  resize();
  // Keep the look-at point on the ground.
  const hh = tiles.heightAt(view.lat, view.lon);
  if (Math.abs(hh.h - view.h) > 0.5) { view.h = hh.h; }
  placeCamera();
  updateSky(frameAt(time.t));
  tiles.update(camera, canvas.clientHeight * renderer.getPixelRatio());
  tools.tick(now, time.t);
  renderer.render(scene, camera);
  if (now - readT > 500) {
    readT = now;
    const s = tiles.stats;
    $('#hud').textContent = `${new Date(time.t).toISOString().replace('T', ' ').slice(0, 19)} UTC · range ${fmt.km(view.range)} · tilt ${view.tilt.toFixed(0)}° · hdg ${view.heading.toFixed(0)}° · tiles ${s.drawn} (z≤${s.maxZ}) · loading ${s.loading}`;
  }
  requestAnimationFrame(frame);
}

async function start() {
  bindUI();
  placeCamera();
  try {
    const p = await api('/atmo/profile', { step: 86000 });
    const s = p.sky;
    shared.uBetaR.value.set(...s.rayleigh_beta_m);
    shared.uBetaMs.value = s.mie_scatter_m;
    shared.uBetaMa.value = s.mie_absorb_m;
    shared.uOzone.value.set(...s.ozone_absorb_m);
    shared.uMieG.value = s.mie_g;
    $('#betaR').textContent = s.rayleigh_beta_m.map((v) => (v * 1e6).toFixed(2)).join(' / ') + ' ×10⁻⁶ m⁻¹';
    const g = await api('/geoid/grid', { step: 1 });
    tiles.geoid.set(g);
    tiles.version++;
  } catch (e) {
    status(e.auth ? 'API key required — enter it at the top right' : 'API: ' + e.message);
  }
  await ensureFrames(true);
  loadStars();
  loadPlanets();
  tools.init();
  requestAnimationFrame(frame);
}
start();

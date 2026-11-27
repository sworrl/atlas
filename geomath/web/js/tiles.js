import * as THREE from 'three';
import { toECEF, tileLat, tileLon, mercY, A } from './geo.js';
import { image, TILES } from './api.js';
import { terrainVert, terrainFrag } from './shaders.js';

const SEG = 32;          // grid segments per tile edge
const TMAX = 14;          // deepest terrain zoom requested
const IMAX = 18;          // deepest imagery zoom
const ROOTZ = 2;
const MAX_TILES = 700;

// Decoded terrarium DEM tiles: elevation = R·256 + G + B/256 − 32768 (m).
class DemCache {
  constructor() { this.m = new Map(); this.inflight = 0; this.canvas = new OffscreenCanvas(256, 256); this.ctx = this.canvas.getContext('2d', { willReadFrequently: true }); }
  key(z, x, y) { return z + '/' + x + '/' + y; }
  get(z, x, y) { return this.m.get(this.key(z, x, y)); }
  async load(z, x, y, onDone) {
    const k = this.key(z, x, y);
    if (this.m.has(k)) return;
    const e = { state: 'loading', h: null, used: performance.now() };
    this.m.set(k, e);
    this.inflight++;
    try {
      const bmp = await image(`${TILES}/terrain/${z}/${x}/${y}.png`);
      if (!bmp) { e.state = 'missing'; return; }
      this.ctx.clearRect(0, 0, 256, 256);
      this.ctx.drawImage(bmp, 0, 0, 256, 256);
      const d = this.ctx.getImageData(0, 0, 256, 256).data;
      const h = new Float32Array(256 * 256);
      for (let i = 0; i < h.length; i++) h[i] = d[4 * i] * 256 + d[4 * i + 1] + d[4 * i + 2] / 256 - 32768;
      e.h = h; e.state = 'ok';
      bmp.close && bmp.close();
    } catch { e.state = 'missing'; } finally { this.inflight--; onDone && onDone(); }
    if (this.m.size > 900) this.evict();
  }
  evict() {
    const arr = [...this.m.entries()].filter(([, e]) => e.state !== 'loading').sort((a, b) => a[1].used - b[1].used);
    for (let i = 0; i < arr.length - 700; i++) this.m.delete(arr[i][0]);
  }
  // Best loaded DEM at or above zoom z covering (lon, lat).
  sample(lon, lat, zMax = TMAX) {
    for (let z = Math.min(zMax, TMAX); z >= 0; z--) {
      const n = 2 ** z;
      const fx = (lon + 180) / 360 * n;
      const fy = (1 - mercY(Math.max(-85.05, Math.min(85.05, lat))) / Math.PI) / 2 * n;
      const x = Math.min(n - 1, Math.floor(fx)), y = Math.min(n - 1, Math.floor(fy));
      const e = this.m.get(z + '/' + x + '/' + y);
      if (!e || e.state !== 'ok') continue;
      e.used = performance.now();
      const px = Math.min(255, Math.max(0, (fx - x) * 256 - 0.5));
      const py = Math.min(255, Math.max(0, (fy - y) * 256 - 0.5));
      const x0 = Math.floor(px), y0 = Math.floor(py), x1 = Math.min(255, x0 + 1), y1 = Math.min(255, y0 + 1);
      const tx = px - x0, ty = py - y0, h = e.h;
      return (h[y0 * 256 + x0] * (1 - tx) + h[y0 * 256 + x1] * tx) * (1 - ty) + (h[y1 * 256 + x0] * (1 - tx) + h[y1 * 256 + x1] * tx) * ty;
    }
    return null;
  }
}

// EGM2008 geoid on a 1° grid from the Go API, for vertex heights:
// h_ellipsoid = N + H_orthometric.
export class Geoid {
  constructor() { this.v = null; }
  set(g) { this.g = g; this.v = g.values_m; }
  N(lat, lon) {
    if (!this.v) return 0;
    const { cols, rows, step } = this.g;
    const fx = (lon + 180) / step, fy = (90 - lat) / step;
    const x0 = Math.max(0, Math.min(cols - 2, Math.floor(fx))), y0 = Math.max(0, Math.min(rows - 2, Math.floor(fy)));
    const tx = fx - x0, ty = fy - y0, v = this.v;
    const a = v[y0 * cols + x0], b = v[y0 * cols + x0 + 1], c = v[(y0 + 1) * cols + x0], d = v[(y0 + 1) * cols + x0 + 1];
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  }
}

export class TileManager {
  constructor(scene, shared, renderer) {
    this.scene = scene;
    this.shared = shared;
    this.tiles = new Map();
    this.dem = new DemCache();
    this.geoid = new Geoid();
    this.exag = 1;
    this.bathy = false;
    this.terrainOn = true;
    this.layer = 'usgs-imagery';
    this.naip = true;
    this.inflight = 0;
    this.maxAniso = renderer.capabilities.getMaxAnisotropy();
    this.group = new THREE.Group();
    scene.add(this.group);
    this.frustum = new THREE.Frustum();
    this.m4 = new THREE.Matrix4();
    this.dirty = new Set();
    this.version = 0; // bumped when exaggeration/geoid change → rebuild
    this.caps = this.makeCaps();
    this.stats = { drawn: 0, loading: 0 };
  }

  imageryURL(z, x, y) {
    if (this.naip && z >= 17) return `${TILES}/naip/${z}/${x}/${y}.jpg`;
    return `${TILES}/${this.layer}/${z}/${x}/${y}.jpg`;
  }

  setLayer(l) {
    this.layer = l;
    for (const t of this.tiles.values()) this.dropTexture(t);
  }

  dropTexture(t) {
    if (t.tex) t.tex.dispose();
    t.tex = null; t.texState = null;
  }

  setExaggeration(e) { this.exag = e; this.version++; }
  setBathymetry(b) { this.bathy = b; this.version++; }
  setTerrain(on) { this.terrainOn = on; this.version++; }

  get(z, x, y) {
    const k = z + '/' + x + '/' + y;
    let t = this.tiles.get(k);
    if (!t) {
      const w = tileLon(x, z), e = tileLon(x + 1, z), n = tileLat(y, z), s = tileLat(y + 1, z);
      const clat = (n + s) / 2, clon = (w + e) / 2;
      const c = toECEF(clat, clon, 0);
      const corner = toECEF(n, w, 0);
      const r = Math.hypot(c[0] - corner[0], c[1] - corner[1], c[2] - corner[2]) + 9000 * Math.max(1, this.exag);
      t = { k, z, x, y, w, e, n, s, clat, clon, center: new THREE.Vector3(...c), radius: r, mesh: null, tex: null, texState: null, demKey: null, version: -1, used: 0 };
      this.tiles.set(k, t);
    }
    return t;
  }

  heightAt(lat, lon) {
    const H = this.dem.sample(lon, lat);
    const N = this.geoid.N(lat, lon);
    return { H, N, h: N + (H == null ? 0 : (this.bathy ? H : Math.max(H, 0)) * this.exag) };
  }

  // Build or rebuild geometry from the best DEM currently loaded.
  build(t) {
    const tz = Math.min(t.z, TMAX);
    const sh = t.z - tz;
    const dx = t.x >> sh, dy = t.y >> sh;
    let demZ = -1;
    if (this.terrainOn) {
      for (let z = tz; z >= 0; z--) {
        const e = this.dem.get(z, dx >> (tz - z), dy >> (tz - z));
        if (e && e.state === 'ok') { demZ = z; break; }
      }
    }
    const nv = (SEG + 1) * (SEG + 1);
    const ns = 4 * (SEG + 1);
    const pos = new Float32Array((nv + ns) * 3);
    const nrm = new Float32Array((nv + ns) * 3);
    const uv = new Float32Array((nv + ns) * 2);
    const ll = new Float32Array((nv + ns) * 2);
    const yN = mercY(t.n), yS = mercY(t.s);
    const cx = t.center.x, cy = t.center.y, cz = t.center.z;
    const abs = new Float64Array(nv * 3);
    for (let j = 0; j <= SEG; j++) {
      const my = yN + (yS - yN) * j / SEG;
      const lat = Math.atan(Math.sinh(my)) * 180 / Math.PI;
      for (let i = 0; i <= SEG; i++) {
        const lon = t.w + (t.e - t.w) * i / SEG;
        let H = 0;
        if (demZ >= 0) {
          const s = this.dem.sample(lon, lat, demZ);
          if (s != null) H = this.bathy ? s : Math.max(s, 0);
        }
        const h = this.geoid.N(lat, lon) + H * this.exag;
        const p = toECEF(lat, lon, h);
        const k = j * (SEG + 1) + i;
        abs[3 * k] = p[0]; abs[3 * k + 1] = p[1]; abs[3 * k + 2] = p[2];
        pos[3 * k] = p[0] - cx; pos[3 * k + 1] = p[1] - cy; pos[3 * k + 2] = p[2] - cz;
        uv[2 * k] = i / SEG; uv[2 * k + 1] = j / SEG;
        ll[2 * k] = lon; ll[2 * k + 1] = lat;
      }
    }
    // Normals from central differences on the grid (ECEF).
    const g = (i, j) => { i = Math.max(0, Math.min(SEG, i)); j = Math.max(0, Math.min(SEG, j)); const k = 3 * (j * (SEG + 1) + i); return [abs[k], abs[k + 1], abs[k + 2]]; };
    for (let j = 0; j <= SEG; j++) for (let i = 0; i <= SEG; i++) {
      const a = g(i + 1, j), b = g(i - 1, j), c = g(i, j + 1), d = g(i, j - 1);
      const ux = a[0] - b[0], uy = a[1] - b[1], uz = a[2] - b[2];
      const vx = c[0] - d[0], vy = c[1] - d[1], vz = c[2] - d[2];
      // east × south = −up → use south × east for up
      let nx = vy * uz - vz * uy, ny = vz * ux - vx * uz, nz = vx * uy - vy * ux;
      const L = Math.hypot(nx, ny, nz) || 1;
      const k = 3 * (j * (SEG + 1) + i);
      nrm[k] = nx / L; nrm[k + 1] = ny / L; nrm[k + 2] = nz / L;
    }
    // Skirts hide cracks between neighbouring LODs.
    const skirt = Math.max(30, (2 * Math.PI * A / 2 ** t.z) / SEG * 0.5);
    let s = nv;
    const idx = [];
    for (let j = 0; j < SEG; j++) for (let i = 0; i < SEG; i++) {
      const a = j * (SEG + 1) + i, b = a + 1, c = a + SEG + 1, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
    const edge = (list) => {
      const start = s;
      for (const k of list) {
        const nx = nrm[3 * k], ny = nrm[3 * k + 1], nz = nrm[3 * k + 2];
        pos[3 * s] = pos[3 * k] - nx * skirt; pos[3 * s + 1] = pos[3 * k + 1] - ny * skirt; pos[3 * s + 2] = pos[3 * k + 2] - nz * skirt;
        nrm[3 * s] = nx; nrm[3 * s + 1] = ny; nrm[3 * s + 2] = nz;
        uv[2 * s] = uv[2 * k]; uv[2 * s + 1] = uv[2 * k + 1];
        ll[2 * s] = ll[2 * k]; ll[2 * s + 1] = ll[2 * k + 1];
        s++;
      }
      for (let q = 0; q < list.length - 1; q++) {
        const a = list[q], b = list[q + 1], c = start + q, d = start + q + 1;
        idx.push(a, b, c, b, d, c, a, c, b, b, c, d); // both windings
      }
    };
    const top = [], bot = [], left = [], right = [];
    for (let i = 0; i <= SEG; i++) { top.push(i); bot.push(SEG * (SEG + 1) + i); left.push(i * (SEG + 1)); right.push(i * (SEG + 1) + SEG); }
    edge(top); edge(bot); edge(left); edge(right);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('aLonLat', new THREE.BufferAttribute(ll, 2));
    geo.setIndex(idx);
    geo.computeBoundingSphere();
    if (!t.mesh) {
      const mat = new THREE.ShaderMaterial({
        vertexShader: terrainVert, fragmentShader: terrainFrag,
        uniforms: { ...this.shared, uTex: { value: null }, uHasTex: { value: 0 }, uUvXform: { value: new THREE.Vector4(0, 0, 1, 1) } },
      });
      t.mesh = new THREE.Mesh(geo, mat);
      t.mesh.position.copy(t.center);
      t.mesh.matrixAutoUpdate = false;
      t.mesh.updateMatrix();
      t.mesh.userData.tile = t;
    } else {
      t.mesh.geometry.dispose();
      t.mesh.geometry = geo;
    }
    t.demZ = demZ;
    t.version = this.version;
  }

  textureFor(t) {
    // Own texture or the nearest ancestor's, with a UV transform.
    for (let a = t, d = 0; a; d++) {
      if (a.tex) {
        const sc = 1 / 2 ** d;
        t.mesh.material.uniforms.uTex.value = a.tex;
        t.mesh.material.uniforms.uHasTex.value = 1;
        t.mesh.material.uniforms.uUvXform.value.set((t.x - (a.x << d)) * sc, (t.y - (a.y << d)) * sc, sc, sc);
        return;
      }
      if (a.z === 0) break;
      a = this.tiles.get((a.z - 1) + '/' + (a.x >> 1) + '/' + (a.y >> 1));
      if (!a) break;
    }
    t.mesh.material.uniforms.uHasTex.value = 0;
  }

  async loadTexture(t) {
    t.texState = 'loading';
    this.inflight++;
    try {
      const bmp = await image(this.imageryURL(t.z, t.x, t.y));
      if (!bmp) { t.texState = 'missing'; return; }
      const tex = new THREE.Texture(bmp);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.flipY = false;
      tex.anisotropy = this.maxAniso;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.needsUpdate = true;
      t.tex = tex;
      t.texState = 'ok';
    } catch { t.texState = 'missing'; } finally { this.inflight--; }
  }

  visible(t, cam, camLen) {
    if (!this.frustum.intersectsSphere(new THREE.Sphere(t.center, t.radius))) return false;
    // Horizon: angle between tile and camera directions vs the horizon angle.
    const cosA = t.center.dot(cam) / (t.center.length() * camLen);
    const ang = Math.acos(Math.max(-1, Math.min(1, cosA)));
    const hor = Math.acos(Math.min(1, A / camLen));
    return ang < hor + t.radius / A + 0.02;
  }

  pixels(t, cam, k) {
    const L = 2 * Math.PI * A * Math.cos(t.clat * Math.PI / 180) / 2 ** t.z;
    const v = cam.clone().sub(t.center);
    const dist = v.length();
    const d = Math.max(dist - t.radius * 0.7, 1);
    // Foreshortening: a tile seen at a grazing angle covers fewer pixels.
    const graze = Math.abs(v.dot(t.center) / (dist * t.center.length()));
    const f = dist < t.radius * 1.5 ? 1 : Math.max(0.2, graze);
    return L / d * k * f;
  }

  update(camera, screenH) {
    this.m4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.m4);
    const cam = camera.position;
    const camLen = cam.length();
    const k = screenH / (2 * Math.tan(camera.fov * Math.PI / 360));
    const selected = [];
    const wantTex = [], wantDem = [];
    const now = performance.now();
    let builds = 0;
    const ready = (t) => {
      if (!t.mesh || t.version !== this.version) {
        if (builds < 24 || !t.mesh) { this.build(t); builds++; }
      }
      return !!t.mesh;
    };
    const visit = (t) => {
      t.used = now;
      if (!this.visible(t, cam, camLen)) return;
      // Request this tile's DEM and imagery.
      const tz = Math.min(t.z, TMAX);
      const sh = t.z - tz;
      const dk = [tz, t.x >> sh, t.y >> sh];
      const de = this.dem.get(...dk);
      if (this.terrainOn && !de) wantDem.push({ k: dk, d: t.center.distanceTo(cam) });
      else if (de && de.state === 'ok' && t.demZ !== undefined && t.demZ < tz && t.version === this.version) t.version = -1;
      const px = this.pixels(t, cam, k);
      if (t.z < IMAX && px > 360 && selected.length < 1200) {
        const kids = [this.get(t.z + 1, 2 * t.x, 2 * t.y), this.get(t.z + 1, 2 * t.x + 1, 2 * t.y), this.get(t.z + 1, 2 * t.x, 2 * t.y + 1), this.get(t.z + 1, 2 * t.x + 1, 2 * t.y + 1)];
        if (kids.every(ready)) { kids.forEach(visit); return; }
      }
      if (ready(t)) {
        selected.push(t);
        const d = t.center.distanceTo(cam);
        if (!t.texState) wantTex.push({ t, d });
        // A coarse ancestor first, so something sensible shows at once.
        if (t.z - 4 >= ROOTZ && t.texState !== 'ok') {
          const az = t.z - 4;
          const a = this.get(az, t.x >> 4, t.y >> 4);
          a.used = now;
          if (!a.texState) wantTex.push({ t: a, d: d * 0.01 });
        }
      }
    };
    for (let y = 0; y < 2 ** ROOTZ; y++) for (let x = 0; x < 2 ** ROOTZ; x++) visit(this.get(ROOTZ, x, y));
    // Loads, nearest first.
    wantTex.sort((a, b) => a.d - b.d);
    const seen = new Set();
    for (const w of wantTex.filter((w) => !seen.has(w.t.k) && seen.add(w.t.k))) { if (this.inflight >= 8) break; this.loadTexture(w.t); }
    wantDem.sort((a, b) => a.d - b.d);
    for (const w of wantDem) { if (this.dem.inflight >= 6) break; this.dem.load(...w.k, () => { this.version += 0; }); }
    // Show selected meshes.
    this.group.children.length = 0;
    for (const t of selected) { this.textureFor(t); this.group.add(t.mesh); }
    this.group.add(...this.caps);
    this.stats = { drawn: selected.length, loading: this.inflight + this.dem.inflight, cached: this.tiles.size, maxZ: selected.reduce((m, t) => Math.max(m, t.z), 0) };
    if (this.tiles.size > MAX_TILES) this.evict(now);
    return selected;
  }

  evict(now) {
    const arr = [...this.tiles.values()].filter((t) => t.used < now && t.z > ROOTZ).sort((a, b) => a.used - b.used);
    for (let i = 0; i < arr.length && this.tiles.size > MAX_TILES * 0.8; i++) {
      const t = arr[i];
      if (t.texState === 'loading') continue;
      if (t.mesh) { t.mesh.geometry.dispose(); t.mesh.material.dispose(); }
      if (t.tex) t.tex.dispose();
      this.tiles.delete(t.k);
    }
  }

  // Polar caps beyond the Web-Mercator limit (±85.05°): no imagery exists
  // there in XYZ tiles, so they are drawn untextured on the ellipsoid.
  makeCaps() {
    const out = [];
    for (const sgn of [1, -1]) {
      const pos = [], ll = [], nrm = [], uv = [];
      const lat0 = 85.0511 * sgn;
      const c = toECEF(90 * sgn, 0, 0);
      for (let j = 0; j <= 6; j++) {
        const lat = lat0 + (90 * sgn - lat0) * j / 6;
        for (let i = 0; i <= 64; i++) {
          const lon = -180 + 360 * i / 64;
          const p = toECEF(lat, lon, 0);
          pos.push(p[0] - c[0], p[1] - c[1], p[2] - c[2]);
          const la = lat * Math.PI / 180, lo = lon * Math.PI / 180;
          nrm.push(Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la));
          ll.push(lon, lat); uv.push(0, 0);
        }
      }
      const idx = [];
      for (let j = 0; j < 6; j++) for (let i = 0; i < 64; i++) { const a = j * 65 + i, b = a + 1, cc = a + 65, d = cc + 1; idx.push(a, cc, b, b, cc, d, a, b, cc, b, d, cc); }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      geo.setAttribute('aLonLat', new THREE.Float32BufferAttribute(ll, 2));
      geo.setIndex(idx);
      const mat = new THREE.ShaderMaterial({ vertexShader: terrainVert, fragmentShader: terrainFrag, uniforms: { ...this.shared, uTex: { value: null }, uHasTex: { value: 0 }, uUvXform: { value: new THREE.Vector4(0, 0, 1, 1) } } });
      const m = new THREE.Mesh(geo, mat);
      m.position.set(...c);
      m.updateMatrix();
      m.matrixAutoUpdate = false;
      out.push(m);
    }
    return out;
  }
}

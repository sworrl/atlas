// Ground elevation, slope and aspect from Terrarium tiles that MapLibre has
// already loaded (the protocol hands us the bytes), so cursor readouts never
// cause a network request. Raw PNGs are kept in a small LRU; a handful are
// decoded to elevation grids on demand.

import { lngLatToTile } from "./util.js";

const RAW_MAX = 400, DEC_MAX = 24;
const raw = new Map();      // "z/x/y" -> ArrayBuffer
const dec = new Map();      // "z/x/y" -> Float32Array(256*256) | Promise
let maxZ = 0;

export function onTerrainTile(key, data) {
  const k = key.slice("t/terrain/".length);
  raw.delete(k);
  raw.set(k, data.slice(0));
  maxZ = Math.max(maxZ, +k.split("/")[0]);
  while (raw.size > RAW_MAX) raw.delete(raw.keys().next().value);
}

async function decode(k) {
  const buf = raw.get(k);
  if (!buf) return null;
  const bmp = await createImageBitmap(new Blob([buf], { type: "image/png" }), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  const w = bmp.width, h = bmp.height;
  const c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(bmp, 0, 0);
  const px = g.getImageData(0, 0, w, h).data;
  const out = new Float32Array(w * h);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = px[j] * 256 + px[j + 1] + px[j + 2] / 256 - 32768;
  out.size = w;
  return out;
}

function getDecoded(k) {
  const d = dec.get(k);
  if (d && !(d instanceof Promise)) { dec.delete(k); dec.set(k, d); return d; }
  if (!d && raw.has(k)) {
    const p = decode(k).then((r) => { if (r) dec.set(k, r); else dec.delete(k); while (dec.size > DEC_MAX) dec.delete(dec.keys().next().value); return r; })
      .catch(() => { dec.delete(k); return null; });
    dec.set(k, p);
  }
  return null;
}

// Finest loaded tile covering the point.
function tileFor(lng, lat) {
  for (let z = Math.min(14, maxZ); z >= 0; z--) {
    const [x, y] = lngLatToTile(lng, lat, z);
    const k = `${z}/${x}/${y}`;
    if (raw.has(k)) return { k, z, x, y };
  }
  return null;
}

function pixel(lng, lat, z, size) {
  const n = 2 ** z;
  const la = Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI / 180;
  const fx = (((lng + 180) / 360) * n) % n;
  const fy = ((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2) * n;
  return [(fx - Math.floor(fx)) * size - 0.5, (fy - Math.floor(fy)) * size - 0.5];
}

function bilinear(g, px, py) {
  const s = g.size;
  const x0 = Math.max(0, Math.min(s - 1, Math.floor(px))), y0 = Math.max(0, Math.min(s - 1, Math.floor(py)));
  const x1 = Math.min(s - 1, x0 + 1), y1 = Math.min(s - 1, y0 + 1);
  const fx = Math.max(0, Math.min(1, px - x0)), fy = Math.max(0, Math.min(1, py - y0));
  const v = (x, y) => g[y * s + x];
  return v(x0, y0) * (1 - fx) * (1 - fy) + v(x1, y0) * fx * (1 - fy) + v(x0, y1) * (1 - fx) * fy + v(x1, y1) * fx * fy;
}

// Synchronous: returns {elev, z, slope, aspect} or null (and starts a decode
// so the next call can answer). Never fetches.
export function sample(lng, lat, withSlope = false) {
  const t = tileFor(lng, lat);
  if (!t) return null;
  const g = getDecoded(t.k);
  if (!g) return { pending: true, z: t.z };
  const [px, py] = pixel(lng, lat, t.z, g.size);
  const elev = bilinear(g, px, py);
  const out = { elev, z: t.z };
  if (withSlope) {
    const mpp = (40075016.686 * Math.cos(lat * Math.PI / 180)) / (2 ** t.z * g.size);
    const dzdx = (bilinear(g, px + 1, py) - bilinear(g, px - 1, py)) / (2 * mpp);
    const dzdy = (bilinear(g, px, py - 1) - bilinear(g, px, py + 1)) / (2 * mpp); // north positive
    out.slope = Math.atan(Math.hypot(dzdx, dzdy)) * 180 / Math.PI;
    // aspect: direction the slope faces (downhill), clockwise from north
    out.aspect = (Math.atan2(-dzdx, -dzdy) * 180 / Math.PI + 360) % 360;
  }
  return out;
}

export async function sampleAsync(lng, lat, withSlope) {
  let r = sample(lng, lat, withSlope);
  if (r?.pending) {
    const t = tileFor(lng, lat);
    await dec.get(t.k);
    r = sample(lng, lat, withSlope);
  }
  return r && !r.pending ? r : null;
}

export const stats = () => ({ raw: raw.size, decoded: dec.size, maxZ });

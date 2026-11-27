// atlas-protocol.js — next-generation predictive tile streaming for MapLibre GL JS (v4+ addProtocol API).
// Part of the Gattrose-NG Suite (Atlas · BeaconFix · SpectraNode).
//
//   import { installAtlasProtocol } from "./atlas-protocol.js";
//   const atlas = installAtlasProtocol(maplibregl, { base: "https://atlas.example.com", key });
//   map.setStyle(styleUrl, { transformStyle: (_, next) => atlas.transformStyle(next) });
//   atlas.attachMap(map);           // 2nd-order kinematic trajectory + deep zoom-pyramid prediction
//
// Tile URLs become atlas://t/<layer>/{z}/{x}/{y} (raster) and atlas://v/<set>/{z}/{x}/{y} (vector).
// Transport hierarchy:
//   1. WebTransport session (HTTP/3, bidirectional stream): coalesced "want" + "predict" + "cancel",
//      foveated center-first ordering, and ETag 0-byte conditional revalidation (status 3).
//   2. HTTP/3 / HTTP/2 parallel fetch or framed POST /api/tiles/batch fallback.
// Binary Frame format:
//   u8 type | u16 keyLen | key | u8 status | u8 etagLen | etag | u32 len | data
//   status: 0 ok, 1 not found, 2 error, 3 not modified (etag match), 4 cancelled.

const TE = new TextEncoder();
const TD = new TextDecoder();

class LRU {
  constructor(max) { this.max = max; this.m = new Map(); }
  get(k) { const v = this.m.get(k); if (v !== undefined) { this.m.delete(k); this.m.set(k, v); } return v; }
  set(k, v) { this.m.delete(k); this.m.set(k, v); while (this.m.size > this.max) this.m.delete(this.m.keys().next().value); }
  has(k) { return this.m.has(k); }
}

// Incremental binary frame parser over a ReadableStream<Uint8Array>.
async function readFrames(readable, onFrame) {
  const reader = readable.getReader();
  let buf = new Uint8Array(0);
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    if (buf.length === 0) buf = value;
    else { const n = new Uint8Array(buf.length + value.length); n.set(buf); n.set(value, buf.length); buf = n; }
    let off = 0;
    for (;;) {
      if (buf.length - off < 3) break;
      const dv = new DataView(buf.buffer, buf.byteOffset + off);
      const kl = dv.getUint16(1);
      if (buf.length - off < 3 + kl + 2) break;
      const el = buf[off + 3 + kl + 1];
      const hdr = 3 + kl + 2 + el + 4;
      if (buf.length - off < hdr) break;
      const len = new DataView(buf.buffer, buf.byteOffset + off + 3 + kl + 2 + el).getUint32(0);
      if (buf.length - off < hdr + len) break;
      const key = TD.decode(buf.subarray(off + 3, off + 3 + kl));
      const status = buf[off + 3 + kl];
      const etag = el > 0 ? TD.decode(buf.subarray(off + 3 + kl + 2, off + 3 + kl + 2 + el)) : "";
      const data = buf.slice(off + hdr, off + hdr + len).buffer;
      onFrame({ type: buf[off], key, status, etag, data });
      off += hdr + len;
    }
    buf = off === buf.length ? new Uint8Array(0) : buf.subarray(off);
  }
}

export function installAtlasProtocol(maplibregl, opts = {}) {
  const base = (opts.base || location.origin).replace(/\/$/, "");
  const key = opts.key || "";
  const wtUrl = opts.webtransport ?? (base.replace(/:\d+$/, "") + ":4433/wt");
  const batchBase = (opts.batchBase || base).replace(/\/$/, "");
  const scheme = opts.scheme || "atlas";
  const cache = new LRU(opts.cacheTiles || 16000);   // L1 RAM LRU (predictions + served tiles)
  const etagMap = new LRU(opts.cacheTiles || 16000); // key -> 16-char FNV-1a ETag for 0-byte revalidation
  const waiting = new Map();                         // key -> [{resolve, reject, t0}]
  const sent = new Set();                            // keys requested and not yet answered
  let queue = [];                                    // keys to request this frame
  let flushTimer = null;
  let focusTileHint = null;                          // { z, x, y } for foveated center-out sorting
  const latencySamples = [];                         // rolling window of retrieval times (ms)

  const stats = {
    transport: "none",
    requested: 0,
    frames: 0,
    predicted: 0,
    predictedHit: 0,
    l2Hit: 0,
    notModifiedHit: 0,
    cancelled: 0,
    bytes: 0,
  };

  function recordLatency(ms) {
    latencySamples.push(ms);
    if (latencySamples.length > 512) latencySamples.shift();
  }

  function getTelemetry() {
    const sorted = [...latencySamples].sort((a, b) => a - b);
    const p50 = sorted.length ? sorted[Math.floor(sorted.length * 0.5)] : 0;
    const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0;
    const avg = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;
    const totalHits = stats.predictedHit + stats.l2Hit + stats.notModifiedHit + stats.frames;
    return {
      ...stats,
      l1Entries: cache.m.size,
      latency_p50_ms: Math.round(p50 * 100) / 100,
      latency_p95_ms: Math.round(p95 * 100) / 100,
      latency_avg_ms: Math.round(avg * 100) / 100,
      instant_cache_hit_pct: totalHits > 0 ? Math.round(((stats.predictedHit + stats.l2Hit) / totalHits) * 1000) / 10 : 0,
    };
  }

  if (typeof window !== "undefined") {
    window.__atlasTelemetry = getTelemetry;
  }

  // Persistent L2 browser Cache API tier so static raster/vector/terrain tiles
  // survive page reloads and resolve in <1 ms before hitting LAN/HTTP.
  const l2CachePromise = (typeof caches !== "undefined" && caches.open)
    ? caches.open("atlas-tiles-v2").catch(() => null)
    : Promise.resolve(null);

  function isPersistentKey(k) {
    if (!k || k.includes("@")) return false; // time-framed layers (@frame)
    const parts = k.split("/");
    const layer = parts[1] || "";
    if (/^(radar|goes-|gibs-viirs|gibs-modis)/.test(layer)) return false;
    return true;
  }

  async function l2Get(k) {
    if (!isPersistentKey(k)) return null;
    const c = await l2CachePromise;
    if (!c) return null;
    try {
      const r = await c.match(base + "/__atlas_l2__/" + k);
      if (!r) return null;
      const et = r.headers.get("X-Atlas-ETag") || "";
      if (et) etagMap.set(k, et);
      return await r.arrayBuffer();
    } catch {
      return null;
    }
  }

  function l2Put(k, data, etag) {
    if (!isPersistentKey(k) || !data || !data.byteLength) return;
    l2CachePromise.then((c) => {
      if (!c) return;
      const headers = etag ? { "X-Atlas-ETag": etag } : {};
      c.put(base + "/__atlas_l2__/" + k, new Response(data.slice(0), { headers })).catch(() => {});
    });
  }

  // Sort tile keys from the foveal center (cursor / viewport center) outward so
  // the tiles under the user's gaze arrive and paint first.
  function sortFoveated(keys) {
    if (!focusTileHint || keys.length <= 2) return keys;
    const { z: fz, x: fx, y: fy } = focusTileHint;
    return [...keys].sort((a, b) => {
      const pa = a.split("/"), pb = b.split("/");
      const za = +pa[2], xa = +pa[3], ya = +pa[4];
      const zb = +pb[2], xb = +pb[3], yb = +pb[4];
      const sa = 2 ** (fz - za), sb = 2 ** (fz - zb);
      const da = Math.hypot(xa * sa - fx, ya * sa - fy) + Math.abs(za - fz) * 1.5;
      const db = Math.hypot(xb * sb - fx, yb * sb - fy) + Math.abs(zb - fz) * 1.5;
      return da - db;
    });
  }

  function collectETags(keys) {
    const out = {};
    let count = 0;
    for (const k of keys) {
      const et = etagMap.get(k);
      if (et) { out[k] = et; count++; }
    }
    return count > 0 ? out : undefined;
  }

  // ---------------- transports ----------------
  let wt = null, wtWriter = null, wtReady = null, wtFailedUntil = 0;

  async function openWT() {
    if (!opts.disableWebTransport && typeof WebTransport !== "undefined" && Date.now() > wtFailedUntil) {
      try {
        const t = new WebTransport(wtUrl + (key ? "?key=" + encodeURIComponent(key) : ""));
        await t.ready;
        const s = await t.createBidirectionalStream();
        wtWriter = s.writable.getWriter();
        wt = t;
        stats.transport = "webtransport";
        readFrames(s.readable, onFrame).catch(() => {}).finally(() => { dropWT(); });
        t.closed.catch(() => {}).finally(() => dropWT());
        return true;
      } catch (e) {
        wtFailedUntil = Date.now() + 30000; // retry later; batch meanwhile
      }
    }
    stats.transport = opts.fallback === "batch" ? "batch" : "fetch";
    return false;
  }

  function dropWT() {
    if (!wt) return;
    wt = null; wtWriter = null; wtReady = null;
    const again = [...sent].filter((k) => waiting.has(k));
    sent.clear();
    again.forEach((k) => queue.push(k));
    scheduleFlush();
  }

  function send(msg) {
    return wtWriter.write(TE.encode(JSON.stringify(msg) + "\n"));
  }

  async function batch(keys) {
    try {
      const etags = collectETags(keys);
      const r = await fetch(batchBase + "/api/tiles/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(key ? { "X-Atlas-Key": key } : {}) },
        body: JSON.stringify(etags ? { tiles: keys, etags } : { tiles: keys }),
      });
      if (!r.ok) throw new Error("batch " + r.status);
      await readFrames(r.body, onFrame);
    } catch (e) {
      keys.forEach((k) => fail(k, e));
    }
    keys.forEach((k) => { if (sent.has(k)) fail(k, new Error("missing from batch")); });
  }

  // ---------------- frames ----------------
  function onFrame(f) {
    if (f.type !== 1) return;
    stats.frames++;
    stats.bytes += f.data.byteLength;
    sent.delete(f.key);
    if (f.etag) etagMap.set(f.key, f.etag);

    // Status 3 = StatusNotModified (ETag matched, 0 bytes transferred over wire)
    let payload = f.data;
    let status = f.status;
    if (status === 3 && cache.has(f.key)) {
      payload = cache.get(f.key);
      status = 0;
      stats.notModifiedHit++;
    }

    const ws = waiting.get(f.key);
    if (!ws) { // a prediction (or a tile nobody waits for any more): keep in L1 + L2
      if (status === 0 && payload) { cache.set(f.key, payload); l2Put(f.key, payload, f.etag); }
      else if (status === 1) cache.set(f.key, null);
      return;
    }
    waiting.delete(f.key);
    for (const w of ws) deliver(w, f.key, status, payload, f.etag);
  }

  function deliver(w, k, status, data, etag) {
    if (w.t0) recordLatency(performance.now() - w.t0);
    if (status === 0) { cache.set(k, data); l2Put(k, data, etag); }
    else if (status === 1) cache.set(k, null);
    if (status === 0 && opts.onTile) { try { opts.onTile(k, data); } catch {} }
    if (status === 0) w.resolve({ data: data.slice(0) });
    else if (status === 1) {
      if (k[0] === "v") w.resolve({ data: new ArrayBuffer(0) }); // empty vector tile
      else w.reject(new Error("tile not found"));
    } else w.reject(new Error("tile error " + status));
  }

  function fail(k, e) {
    sent.delete(k);
    const ws = waiting.get(k);
    if (!ws) return;
    waiting.delete(k);
    ws.forEach((w) => w.reject(e));
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(flush, 0);
  }

  async function flush() {
    flushTimer = null;
    const rawKeys = [...new Set(queue)].filter((k) => waiting.has(k) && !sent.has(k));
    queue = [];
    if (!rawKeys.length) return;
    const keys = sortFoveated(rawKeys);
    keys.forEach((k) => sent.add(k));
    stats.requested += keys.length;
    if (!wt) {
      if (!wtReady) wtReady = openWT();
      await wtReady;
    }
    if (wt && wtWriter) {
      const etags = collectETags(keys);
      try { await send(etags ? { op: "want", keys, etags } : { op: "want", keys }); return; } catch { dropWT(); }
    }
    if (opts.fallback === "batch") {
      for (let i = 0; i < keys.length; i += 256) batch(keys.slice(i, i + 256));
    } else {
      keys.forEach(fetchOne);
    }
  }

  function keyURL(k) {
    const [kind, layerFrame, ...zxy] = k.split("/");
    const [layer, frame] = layerFrame.split("@");
    const q = new URLSearchParams();
    if (frame) q.set("t", frame);
    return kind === "v" ? `${base}/v/${layer}/${zxy.join("/")}.pbf` : `${base}/tiles/${layer}/${zxy.join("/")}${q.size ? "?" + q : ""}`;
  }

  async function fetchOne(k) {
    try {
      const hdrs = {};
      if (key) hdrs["X-Atlas-Key"] = key;
      const et = etagMap.get(k);
      if (et) hdrs["If-None-Match"] = `"${et}"`;
      const r = await fetch(keyURL(k), { headers: hdrs });
      if (r.status === 304 && cache.has(k)) {
        onFrame({ type: 1, key: k, status: 3, etag: et, data: new ArrayBuffer(0) });
        return;
      }
      const data = r.status === 200 ? await r.arrayBuffer() : new ArrayBuffer(0);
      const respETag = (r.headers.get("ETag") || "").replace(/"/g, "");
      onFrame({ type: 1, key: k, status: r.status === 200 ? 0 : (r.status === 204 || r.status === 404) ? 1 : 2, etag: respETag, data });
    } catch (e) { fail(k, e); }
  }

  // ---------------- MapLibre protocol ----------------
  maplibregl.addProtocol(scheme, (params, abortController) => {
    const t0 = performance.now();
    const k = params.url.slice(scheme.length + 3).split("?")[0].replace(/\.\w+$/, "");
    if (cache.has(k)) {
      const d = cache.get(k);
      stats.predictedHit++;
      recordLatency(performance.now() - t0);
      if (d && opts.onTile) { try { opts.onTile(k, d); } catch {} }
      if (d === null) return k[0] === "v" ? Promise.resolve({ data: new ArrayBuffer(0) }) : Promise.reject(new Error("tile not found"));
      return Promise.resolve({ data: d.slice(0) });
    }
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, t0 };
      // Check persistent L2 Cache API before queueing network request
      l2Get(k).then((l2Data) => {
        if (l2Data && l2Data.byteLength > 0) {
          cache.set(k, l2Data);
          stats.l2Hit++;
          recordLatency(performance.now() - t0);
          if (opts.onTile) { try { opts.onTile(k, l2Data); } catch {} }
          resolve({ data: l2Data.slice(0) });
          return;
        }
        if (abortController?.signal?.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        const ws = waiting.get(k);
        if (ws) ws.push(w); else { waiting.set(k, [w]); queue.push(k); scheduleFlush(); }
      });
      abortController?.signal?.addEventListener("abort", () => {
        const list = waiting.get(k);
        if (!list) return;
        const i = list.indexOf(w);
        if (i >= 0) list.splice(i, 1);
        reject(new DOMException("aborted", "AbortError"));
        if (list.length === 0) {
          waiting.delete(k);
          if (sent.has(k) && wt && wtWriter) { sent.delete(k); stats.cancelled++; send({ op: "cancel", keys: [k] }).catch(() => {}); }
        }
      });
    });
  });

  // ---------------- style rewriting ----------------
  function rewrite(u) {
    try {
      const url = new URL(u.replace(/\{(\w)\}/g, "__$1__"));
      const p = url.pathname.replace(/__(\w)__/g, "{$1}");
      const frame = url.searchParams.get("t");
      let m = p.match(/^(?:.*?)\/tiles\/([^/]+)\/\{z\}\/\{x\}\/\{y\}(\.\w+)?$/);
      if (m) return `${scheme}://t/${m[1]}${frame ? "@" + frame : ""}/{z}/{x}/{y}`;
      m = p.match(/^(?:.*?)\/terrain\/\{z\}\/\{x\}\/\{y\}(\.\w+)?$/);
      if (m) return `${scheme}://t/terrain/{z}/{x}/{y}`;
      m = p.match(/^(?:.*?)\/v\/([^/]+)\/\{z\}\/\{x\}\/\{y\}(\.\w+)?$/);
      if (m) return `${scheme}://v/${m[1]}/{z}/{x}/{y}`;
    } catch {}
    return u;
  }

  function transformStyle(style) {
    if (!style?.sources) return style;
    for (const s of Object.values(style.sources)) {
      if (Array.isArray(s.tiles)) s.tiles = s.tiles.map(rewrite);
    }
    return style;
  }

  // ---------------- 2nd-Order Kinematic Trajectory + Deep Pyramid Prediction ----------------
  function attachMap(map, popts = {}) {
    if (popts.predict === false || opts.predict === false) { if (!wtReady) wtReady = openWT(); return; }
    const maxPredict = popts.maxPredict ?? (window.__atlasGPU?.tier === "ultra" ? 700 : window.__atlasGPU?.tier === "high" ? 450 : 220);
    // 2nd-order kinematic state: position p, velocity v (px/s & zoom/s), acceleration a (px/s^2 & zoom/s^2)
    let last = null;
    let v = { x: 0, y: 0, z: 0 };
    let a = { x: 0, y: 0, z: 0 };
    let timer = null, pyramidTimer = null, hoverTimer = null;

    const world = (lng, lat, z) => {
      const s = 256 * 2 ** z;
      const y = Math.log(Math.tan(Math.PI / 4 + (Math.max(-85, Math.min(85, lat)) * Math.PI) / 360));
      return { x: ((lng + 180) / 360) * s, y: (0.5 - y / (2 * Math.PI)) * s };
    };
    const lonLatToTile = (lng, lat, z) => {
      const n = 2 ** z;
      const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
      const x = Math.max(0, Math.min(n - 1, Math.floor(((lng + 180) / 360) * n)));
      const r = (clampedLat * Math.PI) / 180;
      const y = Math.max(0, Math.min(n - 1, Math.floor(((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * n)));
      return [x, y];
    };
    function updateFocusHint(lng, lat) {
      const z = Math.round(map.getZoom());
      const [x, y] = lonLatToTile(lng, lat, z);
      focusTileHint = { z, x, y };
    }
    function activeSourceSpecs() {
      const specs = [];
      for (const [id, s] of Object.entries(map.getStyle()?.sources || {})) {
        const t = s.tiles?.[0];
        if (!t || !t.startsWith(scheme + "://")) continue;
        if (map.getLayersOrder && !map.getStyle().layers.some((l) => l.source === id && (l.layout?.visibility ?? "visible") !== "none")) continue;
        const ts = s.tileSize || (s.type === "vector" ? 512 : 256);
        const prefix = t.slice(scheme.length + 3).split("/{z}")[0];
        specs.push({ id, s, ts, prefix, minzoom: s.minzoom ?? 0, maxzoom: s.maxzoom ?? 22 });
      }
      return specs;
    }
    function dispatchPredictions(keys, limit = maxPredict) {
      const dedup = [...new Set(keys)].filter((k) => !cache.has(k) && !waiting.has(k) && !sent.has(k));
      const ks = sortFoveated(dedup).slice(0, limit);
      if (!ks.length) return;
      stats.predicted += ks.length;
      if (wt && wtWriter) {
        const etags = collectETags(ks);
        send(etags ? { op: "predict", keys: ks, etags } : { op: "predict", keys: ks }).catch(() => {});
      } else {
        for (let i = 0; i < Math.min(ks.length, 128); i += 64) {
          const chunk = ks.slice(i, i + 64);
          const etags = collectETags(chunk);
          fetch(batchBase + "/api/tiles/batch", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(key ? { "X-Atlas-Key": key } : {}) },
            body: JSON.stringify(etags ? { tiles: chunk, etags } : { tiles: chunk }),
          }).then((r) => (r.ok && r.body ? readFrames(r.body, onFrame) : null)).catch(() => {});
        }
      }
    }

    // All tiles covering the current viewport (not just a one-tile ring). This
    // is sampled in screen space so it works at low pitch/low zoom on the globe,
    // where getBounds() would include a huge area behind the camera. Terrain and
    // hillshade DEM tiles are included so the ground does not go blank when the
    // camera is low and zoomed out.
    function collectViewportKeys() {
      const specs = activeSourceSpecs();
      if (map.getTerrain?.() || map.getLayer?.("a-hillshade") || map.getLayer?.("a-hill")) {
        specs.push({ id: "a-dem", ts: 256, prefix: "t/terrain", minzoom: 0, maxzoom: 14 });
      }
      const z = map.getZoom();
      const cw = map.getCanvas().clientWidth || 1400;
      const ch = map.getCanvas().clientHeight || 900;
      const samples = [];
      for (let ix = 0; ix <= 8; ix++) for (let iy = 0; iy <= 5; iy++) samples.push([cw * ix / 8, ch * iy / 5]);
      const keys = new Set();
      for (const sp of specs) {
        let baseZ = Math.round(z + Math.log2(256 / sp.ts));
        if (baseZ > sp.maxzoom) baseZ = sp.maxzoom;
        if (baseZ < sp.minzoom) continue;
        const n = 2 ** baseZ;
        for (const [sx, sy] of samples) {
          let ll;
          try { ll = map.unproject([sx, sy]); } catch { continue; }
          if (!ll || !isFinite(ll.lng) || !isFinite(ll.lat)) continue;
          const [tx, ty] = lonLatToTile(ll.lng, ll.lat, baseZ);
          for (let dy = -1; dy <= 1; dy++) {
            const y = ty + dy;
            if (y < 0 || y >= n) continue;
            for (let dx = -1; dx <= 1; dx++) keys.add(`${sp.prefix}/${baseZ}/${((tx + dx) % n + n) % n}/${y}`);
          }
        }
      }
      return [...keys];
    }

    let viewportTimer = null, lastViewportAt = 0;
    function scheduleViewportPrefetch() {
      clearTimeout(viewportTimer);
      viewportTimer = setTimeout(() => {
        if (map.isMoving?.()) return;
        const now = performance.now();
        if (now - lastViewportAt < 800) return;
        lastViewportAt = now;
        dispatchPredictions(collectViewportKeys(), window.__atlasGPU?.profile?.preload || 1800);
      }, 300);
    }
    map.on("moveend", scheduleViewportPrefetch);
    map.on("idle", scheduleViewportPrefetch);
    map.once("style.load", scheduleViewportPrefetch);

    // Deep zoom-pyramid prefetcher: warms 1-tile ring around current viewport at z,
    // parents at z-1 and z-2 (instant zoom-out), and children at z+1, z+2, z+3
    // around the cursor / viewport center so scroll-zooming is already in RAM.
    function prefetchPyramid(focusLng, focusLat) {
      const c = map.getCenter();
      const z = map.getZoom();
      const fLng = typeof focusLng === "number" ? focusLng : c.lng;
      const fLat = typeof focusLat === "number" ? focusLat : c.lat;
      updateFocusHint(fLng, fLat);
      const b = map.getBounds();
      const keys = [];
      for (const sp of activeSourceSpecs()) {
        const baseZ = Math.round(z + Math.log2(256 / sp.ts));
        // 1. 1-tile ring around current viewport
        if (baseZ >= sp.minzoom && baseZ <= sp.maxzoom) {
          const [wx0, wy0] = lonLatToTile(b.getWest(), b.getNorth(), baseZ);
          const [wx1, wy1] = lonLatToTile(b.getEast(), b.getSouth(), baseZ);
          const n = 2 ** baseZ;
          for (let y = Math.max(0, wy0 - 1); y <= Math.min(n - 1, wy1 + 1); y++) {
            for (let x = wx0 - 1; x <= wx1 + 1; x++) {
              keys.push(`${sp.prefix}/${baseZ}/${((x % n) + n) % n}/${y}`);
            }
          }
        }
        // 2. Parents z-1 and z-2 for instant zoom-out
        for (let dz = 1; dz <= 2; dz++) {
          const pz = baseZ - dz;
          if (pz < sp.minzoom || pz > sp.maxzoom) continue;
          const [px, py] = lonLatToTile(fLng, fLat, pz);
          const n = 2 ** pz;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const ny = py + dy;
              if (ny >= 0 && ny < n) keys.push(`${sp.prefix}/${pz}/${((px + dx) % n + n) % n}/${ny}`);
            }
          }
        }
        // 3. Children z+1 (5x5), z+2 (3x3), z+3 (3x3) around cursor / center for instant zoom-in
        for (let dz = 1; dz <= 3; dz++) {
          const cz = baseZ + dz;
          if (cz < sp.minzoom || cz > sp.maxzoom) continue;
          const [cx, cy] = lonLatToTile(fLng, fLat, cz);
          const n = 2 ** cz;
          const rad = dz === 1 ? 2 : 1;
          for (let dy = -rad; dy <= rad; dy++) {
            for (let dx = -rad; dx <= rad; dx++) {
              const ny = cy + dy;
              if (ny >= 0 && ny < n) keys.push(`${sp.prefix}/${cz}/${((cx + dx) % n + n) % n}/${ny}`);
            }
          }
        }
      }
      dispatchPredictions(keys);
    }

    function sample() {
      const c = map.getCenter(), z = map.getZoom(), t = performance.now();
      updateFocusHint(c.lng, c.lat);
      const p = world(c.lng, c.lat, z);
      if (last && t > last.t) {
        const dt = Math.max(0.004, (t - last.t) / 1000);
        const sc = 2 ** (z - last.z);
        const instVx = (p.x - last.p.x * sc) / dt;
        const instVy = (p.y - last.p.y * sc) / dt;
        const instVz = (z - last.z) / dt;
        const alpha = 0.55, beta = 0.35;
        const nextVx = alpha * instVx + (1 - alpha) * v.x;
        const nextVy = alpha * instVy + (1 - alpha) * v.y;
        const nextVz = alpha * instVz + (1 - alpha) * v.z;
        a = {
          x: beta * ((nextVx - v.x) / dt) + (1 - beta) * a.x,
          y: beta * ((nextVy - v.y) / dt) + (1 - beta) * a.y,
          z: beta * ((nextVz - v.z) / dt) + (1 - beta) * a.z,
        };
        v = { x: nextVx, y: nextVy, z: nextVz };
      }
      last = { p, z, t };
    }

    // Multi-horizon kinematic trajectory raycaster: projects the viewport across
    // three lookahead horizons (150ms, 350ms, 650ms) using p(t) = p0 + v*t + 0.5*a*t^2
    function predict() {
      if (!last) return;
      const cw = map.getCanvas().clientWidth, ch = map.getCanvas().clientHeight;
      const specs = activeSourceSpecs();
      const keys = [];
      const horizons = [0.15, 0.35, 0.65];

      for (const lead of horizons) {
        const zf = Math.max(0, Math.min(22, last.z + v.z * lead + 0.5 * a.z * lead * lead));
        const sc = 2 ** (zf - last.z);
        const dx = v.x * lead + 0.5 * a.x * lead * lead;
        const dy = v.y * lead + 0.5 * a.y * lead * lead;
        const cx = (last.p.x + dx) * sc;
        const cy = (last.p.y + dy) * sc;

        for (const sp of specs) {
          let tz = Math.round(zf + Math.log2(256 / sp.ts));
          if (tz < sp.minzoom) continue;
          tz = Math.min(sp.maxzoom, tz);
          const scale = 2 ** tz / 2 ** zf;
          const tpx = 256;
          const midX = Math.floor((cx * scale) / tpx), midY = Math.floor((cy * scale) / tpx);
          const rx = Math.min(4, Math.ceil(((cw / 2) * scale) / tpx)), ry = Math.min(4, Math.ceil(((ch / 2) * scale) / tpx));
          const x0 = midX - rx, x1 = midX + rx;
          const y0 = midY - ry, y1 = midY + ry;
          const n = 2 ** tz;
          for (let y = Math.max(0, y0); y <= Math.min(n - 1, y1); y++) {
            for (let x = x0; x <= x1; x++) {
              keys.push(`${sp.prefix}/${tz}/${((x % n) + n) % n}/${y}`);
            }
          }
        }
      }
      dispatchPredictions(keys);
    }

    const schedulePyramid = () => {
      if (pyramidTimer) clearTimeout(pyramidTimer);
      pyramidTimer = setTimeout(() => prefetchPyramid(), 80);
    };
    map.on("move", () => {
      sample();
      if (!timer) timer = setTimeout(() => { timer = null; predict(); }, 75);
    });
    map.on("moveend", () => {
      last = null;
      v = { x: 0, y: 0, z: 0 };
      a = { x: 0, y: 0, z: 0 };
      schedulePyramid();
    });
    map.on("style.load", schedulePyramid);
    map.on("load", schedulePyramid);
    map.on("mousemove", (e) => {
      if (!e?.lngLat) return;
      const { lng, lat } = e.lngLat;
      updateFocusHint(lng, lat);
      if (hoverTimer) clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => prefetchPyramid(lng, lat), 110);
    });
    if (!wtReady) wtReady = openWT();
  }

  function prefetch(keys, progress) {
    keys = [...new Set(keys)];
    let done = 0;
    const tick = () => { done++; progress?.(done, keys.length); };
    return Promise.all(keys.map((k) => {
      if (cache.has(k)) { tick(); return true; }
      return new Promise((resolve) => {
        const w = {
          t0: performance.now(),
          resolve: (r) => { cache.set(k, r.data); tick(); resolve(true); },
          reject: () => { cache.set(k, null); tick(); resolve(false); },
        };
        const ws = waiting.get(k);
        if (ws) ws.push(w); else { waiting.set(k, [w]); queue.push(k); scheduleFlush(); }
      });
    })).then((r) => r.filter(Boolean).length);
  }
  const has = (k) => cache.has(k);

  return { transformStyle, attachMap, stats, getTelemetry, rewrite, prefetch, has, keyURL };
}

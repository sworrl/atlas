// API access. The key comes from localStorage['atlas.key'] (set by the
// atlas viewer or the prompt in this page) and is sent both as the
// X-API-Key header and as ?key= (image loaders and tile caches key on it).

const params = new URLSearchParams(location.search);
export const API = params.get('api') || '/api/sci';
export const TILES = params.get('tiles') || '/tiles';

export function getKey() {
  try { return localStorage.getItem('atlas.key') || ''; } catch { return ''; }
}
export function setKey(k) {
  try { localStorage.setItem('atlas.key', k); } catch { /* private mode */ }
}

export function withKey(url) {
  const k = getKey();
  if (!k) return url;
  return url + (url.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(k);
}

function headers() {
  const k = getKey();
  return k ? { 'X-API-Key': k } : {};
}

export async function api(path, params = {}, opts = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, v);
  const url = withKey(API + path + (q.toString() ? '?' + q : ''));
  const r = await fetch(url, { headers: headers(), signal: opts.signal });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error('API key required'), { auth: true });
  const ct = r.headers.get('content-type') || '';
  if (!r.ok) {
    let msg = r.statusText;
    if (ct.includes('json')) msg = (await r.json()).error || msg;
    throw new Error(msg);
  }
  if (opts.raw) return r;
  return r.json();
}

// Fetch an image (tile) as an ImageBitmap; null on 404.
export async function image(url, signal) {
  const r = await fetch(withKey(url), { headers: headers(), signal });
  if (!r.ok) return null;
  const b = await r.blob();
  return createImageBitmap(b, { imageOrientation: 'none', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
}

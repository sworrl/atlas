// Rendering-side coordinate helpers only (placing vertices, picking). All
// scientific computation — distances, heights, astronomy, propagation —
// comes from the Go API (/api/sci), not from here.

export const A = 6378137.0;
export const F = 1 / 298.257223563;
export const B = A * (1 - F);
export const E2 = F * (2 - F);
const D = Math.PI / 180;

export function toECEF(lat, lon, h) {
  const sl = Math.sin(lat * D), cl = Math.cos(lat * D);
  const so = Math.sin(lon * D), co = Math.cos(lon * D);
  const n = A / Math.sqrt(1 - E2 * sl * sl);
  return [(n + h) * cl * co, (n + h) * cl * so, (n * (1 - E2) + h) * sl];
}

// Bowring's iteration (3 steps: sub-millimetre) — for picking only.
export function fromECEF(x, y, z) {
  const p = Math.hypot(x, y);
  const lon = Math.atan2(y, x);
  let lat = Math.atan2(z, p * (1 - E2));
  let h = 0;
  for (let i = 0; i < 4; i++) {
    const s = Math.sin(lat);
    const n = A / Math.sqrt(1 - E2 * s * s);
    h = p / Math.cos(lat) - n;
    lat = Math.atan2(z, p * (1 - E2 * n / (n + h)));
  }
  return { lat: lat / D, lon: lon / D, h };
}

export function enuBasis(lat, lon) {
  const sl = Math.sin(lat * D), cl = Math.cos(lat * D);
  const so = Math.sin(lon * D), co = Math.cos(lon * D);
  return {
    e: [-so, co, 0],
    n: [-sl * co, -sl * so, cl],
    u: [cl * co, cl * so, sl],
  };
}

// Web-Mercator tile helpers.
export function tileLon(x, z) { return x / 2 ** z * 360 - 180; }
export function tileLat(y, z) {
  const n = Math.PI - 2 * Math.PI * y / 2 ** z;
  return Math.atan(Math.sinh(n)) / D;
}
export function mercY(lat) { return Math.log(Math.tan(Math.PI / 4 + lat * D / 2)); }
export function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const x = Math.floor((lon + 180) / 360 * n);
  const y = Math.floor((1 - mercY(Math.max(-85.0511, Math.min(85.0511, lat))) / Math.PI) / 2 * n);
  return [Math.max(0, Math.min(n - 1, x)), Math.max(0, Math.min(n - 1, y))];
}

export const fmt = {
  km: (m) => (Math.abs(m) >= 10000 ? (m / 1000).toFixed(2) + ' km' : m.toFixed(1) + ' m'),
  deg: (d, p = 3) => d.toFixed(p) + '°',
  ll: (lat, lon) => `${Math.abs(lat).toFixed(5)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(5)}°${lon >= 0 ? 'E' : 'W'}`,
};

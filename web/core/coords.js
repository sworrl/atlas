// Coordinate parsing and formatting: DD, DDM, DMS, UTM, MGRS/USNG, Maidenhead,
// Web Mercator. Pure JS. UTM uses Karney's (2011) Krüger series to n^6, which
// is accurate to a few nanometres inside a zone; grid convergence and point
// scale come from the same series.

const a = 6378137, f = 1 / 298.257223563, k0 = 0.9996;
const e = Math.sqrt(f * (2 - f));
const n = f / (2 - f), n2 = n * n, n3 = n2 * n, n4 = n3 * n, n5 = n4 * n, n6 = n5 * n;
const A = (a / (1 + n)) * (1 + n2 / 4 + n4 / 64 + n6 / 256);
const alpha = [null,
  n / 2 - 2 * n2 / 3 + 5 * n3 / 16 + 41 * n4 / 180 - 127 * n5 / 288 + 7891 * n6 / 37800,
  13 * n2 / 48 - 3 * n3 / 5 + 557 * n4 / 1440 + 281 * n5 / 630 - 1983433 * n6 / 1935360,
  61 * n3 / 240 - 103 * n4 / 140 + 15061 * n5 / 26880 + 167603 * n6 / 181440,
  49561 * n4 / 161280 - 179 * n5 / 168 + 6601661 * n6 / 7257600,
  34729 * n5 / 80640 - 3418889 * n6 / 1995840,
  212378941 * n6 / 319334400];
const beta = [null,
  n / 2 - 2 * n2 / 3 + 37 * n3 / 96 - n4 / 360 - 81 * n5 / 512 + 96199 * n6 / 604800,
  n2 / 48 + n3 / 15 - 437 * n4 / 1440 + 46 * n5 / 105 - 1118711 * n6 / 3870720,
  17 * n3 / 480 - 37 * n4 / 840 - 209 * n5 / 4480 + 5569 * n6 / 90720,
  4397 * n4 / 161280 - 11 * n5 / 504 - 830251 * n6 / 7257600,
  4583 * n5 / 161280 - 108847 * n6 / 3991680,
  20648693 * n6 / 638668800];
const rad = Math.PI / 180;
const BANDS = "CDEFGHJKLMNPQRSTUVWXX";

export function utmZone(lat, lon) {
  lon = ((lon + 180) % 360 + 360) % 360 - 180;
  let z = Math.floor((lon + 180) / 6) + 1;
  if (z > 60) z = 60;
  if (lat >= 56 && lat < 64 && lon >= 3 && lon < 12) z = 32;
  if (lat >= 72 && lat < 84) {
    if (lon >= 0 && lon < 9) z = 31; else if (lon >= 9 && lon < 21) z = 33;
    else if (lon >= 21 && lon < 33) z = 35; else if (lon >= 33 && lon < 42) z = 37;
  }
  return z;
}
export const bandLetter = (lat) => BANDS[Math.floor(Math.max(-80, Math.min(84, lat)) / 8 + 10)] || (lat >= 84 ? "X" : "C");

// Transverse Mercator forward on a given central meridian. Returns metres
// (x east of CM, y north of equator), convergence (deg) and scale.
export function tmForward(lat, lon, lon0) {
  const φ = lat * rad, λ = ((lon - lon0 + 540) % 360 - 180) * rad;
  const cosλ = Math.cos(λ), sinλ = Math.sin(λ), tanλ = Math.tan(λ);
  const τ = Math.tan(φ), σ = Math.sinh(e * Math.atanh((e * τ) / Math.sqrt(1 + τ * τ)));
  const τp = τ * Math.sqrt(1 + σ * σ) - σ * Math.sqrt(1 + τ * τ);
  const ξp = Math.atan2(τp, cosλ), ηp = Math.asinh(sinλ / Math.sqrt(τp * τp + cosλ * cosλ));
  let ξ = ξp, η = ηp, p = 1, q = 0;
  for (let j = 1; j <= 6; j++) {
    ξ += alpha[j] * Math.sin(2 * j * ξp) * Math.cosh(2 * j * ηp);
    η += alpha[j] * Math.cos(2 * j * ξp) * Math.sinh(2 * j * ηp);
    p += 2 * j * alpha[j] * Math.cos(2 * j * ξp) * Math.cosh(2 * j * ηp);
    q += 2 * j * alpha[j] * Math.sin(2 * j * ξp) * Math.sinh(2 * j * ηp);
  }
  const x = k0 * A * η, y = k0 * A * ξ;
  const γ1 = Math.atan((τp / Math.sqrt(1 + τp * τp)) * tanλ), γ2 = Math.atan2(q, p);
  const sinφ = Math.sin(φ);
  const k = k0 * Math.sqrt(1 - e * e * sinφ * sinφ) * Math.sqrt(1 + τ * τ) / Math.sqrt(τp * τp + cosλ * cosλ) * (A / a) * Math.sqrt(p * p + q * q);
  return { x, y, convergence: (γ1 + γ2) / rad, scale: k };
}

export function tmInverse(x, y, lon0) {
  const η = x / (k0 * A), ξ = y / (k0 * A);
  let ξp = ξ, ηp = η;
  for (let j = 1; j <= 6; j++) {
    ξp -= beta[j] * Math.sin(2 * j * ξ) * Math.cosh(2 * j * η);
    ηp -= beta[j] * Math.cos(2 * j * ξ) * Math.sinh(2 * j * η);
  }
  const sinhηp = Math.sinh(ηp), sinξp = Math.sin(ξp), cosξp = Math.cos(ξp);
  const τp = sinξp / Math.sqrt(sinhηp * sinhηp + cosξp * cosξp);
  let τi = τp, δ;
  let it = 0;
  do {
    const σi = Math.sinh(e * Math.atanh((e * τi) / Math.sqrt(1 + τi * τi)));
    const τip = τi * Math.sqrt(1 + σi * σi) - σi * Math.sqrt(1 + τi * τi);
    δ = ((τp - τip) / Math.sqrt(1 + τip * τip)) * (1 + (1 - e * e) * τi * τi) / ((1 - e * e) * Math.sqrt(1 + τi * τi));
    τi += δ;
  } while (Math.abs(δ) > 1e-12 && ++it < 20);
  const lat = Math.atan(τi) / rad;
  const lon = lon0 + Math.atan2(sinhηp, cosξp) / rad;
  return [((lon + 540) % 360) - 180, lat];
}

export function toUTM(lat, lon, zone) {
  zone = zone || utmZone(lat, lon);
  const lon0 = (zone - 1) * 6 - 180 + 3;
  const r = tmForward(lat, lon, lon0);
  const north = lat >= 0;
  return { zone, band: bandLetter(lat), hemi: north ? "N" : "S", easting: r.x + 500000, northing: north ? r.y : r.y + 10000000, convergence: r.convergence, scale: r.scale };
}

export function fromUTM(zone, hemi, easting, northing) {
  const lon0 = (zone - 1) * 6 - 180 + 3;
  const y = hemi === "S" ? northing - 10000000 : northing;
  return tmInverse(easting - 500000, y, lon0);
}

// Grid convergence (deg) at a point in its UTM zone: the angle from true
// north to grid north, positive east of the central meridian in the north.
export const gridConvergence = (lat, lon) => toUTM(lat, lon).convergence;

const E100K = ["ABCDEFGH", "JKLMNPQR", "STUVWXYZ"];
const N100K = ["ABCDEFGHJKLMNPQRSTUV", "FGHJKLMNPQRSTUVABCDE"];

export function toMGRS(lat, lon, digits = 5) {
  if (lat < -80 || lat >= 84) return null;
  const u = toUTM(lat, lon);
  const col = Math.floor(u.easting / 100000), row = Math.floor(u.northing / 100000) % 20;
  const sq = E100K[(u.zone - 1) % 3][col - 1] + N100K[(u.zone - 1) % 2][row];
  const div = 10 ** (5 - digits);
  const e = String(Math.floor((u.easting % 100000) / div)).padStart(digits, "0");
  const nn = String(Math.floor((u.northing % 100000) / div)).padStart(digits, "0");
  return { zone: u.zone, band: u.band, square: sq, e, n: nn, text: `${u.zone}${u.band} ${sq} ${e} ${nn}` };
}

export function mgrsSquareId(zone, easting, northing) {
  const col = Math.floor(easting / 100000), row = Math.floor(northing / 100000) % 20;
  const c = E100K[(zone - 1) % 3][col - 1];
  return c ? c + N100K[(zone - 1) % 2][((row % 20) + 20) % 20] : null;
}

export function fromMGRS(s) {
  const m = s.toUpperCase().replace(/\s+/g, "").match(/^(\d{1,2})([C-HJ-NP-X])([A-HJ-NP-Z])([A-HJ-NP-V])(\d*)$/);
  if (!m || m[5].length % 2) return null;
  const zone = +m[1], band = m[2];
  if (zone < 1 || zone > 60) return null;
  const col = E100K[(zone - 1) % 3].indexOf(m[3]) + 1;
  const row = N100K[(zone - 1) % 2].indexOf(m[4]);
  if (col < 1 || row < 0) return null;
  const d = m[5].length / 2;
  const scale = 10 ** (5 - d);
  const ee = d ? +m[5].slice(0, d) * scale : 0, nn = d ? +m[5].slice(d) * scale : 0;
  const half = scale / 2; // centre of the cell
  const easting = col * 100000 + ee + half;
  let northing = row * 100000 + nn + half;
  const latBand = (BANDS.indexOf(band) - 10) * 8;
  const hemi = band >= "N" ? "N" : "S";
  const bandN = toUTM(latBand, (zone - 1) * 6 - 180 + 3, zone).northing;
  const nBand = Math.floor((hemi === "S" && latBand === -80 ? 1100000 : bandN) / 100000) * 100000;
  let n2M = 0;
  while (n2M + northing < nBand) n2M += 2000000;
  northing += n2M;
  return { lnglat: fromUTM(zone, hemi, easting, northing), precision_m: d ? scale : 100000 };
}

// Maidenhead locator (2 to 8 characters).
export function toMaidenhead(lat, lon, len = 6) {
  let x = lon + 180, y = lat + 90;
  let s = String.fromCharCode(65 + Math.floor(x / 20)) + String.fromCharCode(65 + Math.floor(y / 10));
  x %= 20; y %= 10;
  s += Math.floor(x / 2) + "" + Math.floor(y);
  x %= 2; y %= 1;
  if (len >= 6) { s += String.fromCharCode(97 + Math.floor(x * 12)) + String.fromCharCode(97 + Math.floor(y * 24)); x = (x * 12) % 1; y = (y * 24) % 1; }
  if (len >= 8) s += Math.floor(x * 10) + "" + Math.floor(y * 10);
  return s;
}

export function fromMaidenhead(s) {
  const m = s.trim().match(/^([A-R]{2})(\d{2})?([A-X]{2})?(\d{2})?$/i);
  if (!m) return null;
  const up = s.trim().toUpperCase();
  let lon = (up.charCodeAt(0) - 65) * 20 - 180, lat = (up.charCodeAt(1) - 65) * 10 - 90;
  let w = 20, h = 10;
  if (m[2]) { lon += +up[2] * 2; lat += +up[3]; w = 2; h = 1; }
  if (m[3]) { lon += (up.charCodeAt(4) - 65) * (2 / 24); lat += (up.charCodeAt(5) - 65) * (1 / 24); w = 2 / 24; h = 1 / 24; }
  if (m[4]) { lon += +up[6] * (w / 10); lat += +up[7] * (h / 10); w /= 10; h /= 10; }
  return { lnglat: [lon + w / 2, lat + h / 2], precision_m: h * 111000 };
}

// ---------- angles ----------
function dmsParts(v, secDigits) {
  const aa = Math.abs(v);
  let d = Math.floor(aa), mm = Math.floor((aa - d) * 60);
  let s = ((aa - d) * 60 - mm) * 60;
  if (+s.toFixed(secDigits) >= 60) { s = 0; mm += 1; }
  if (mm >= 60) { mm = 0; d += 1; }
  return [d, mm, s];
}
export function fmtDMS(v, pos, neg, secDigits = 1) {
  const [d, m, s] = dmsParts(v, secDigits);
  return `${d}° ${String(m).padStart(2, "0")}′ ${s.toFixed(secDigits).padStart(secDigits ? 3 + secDigits : 2, "0")}″ ${v >= 0 ? pos : neg}`;
}
export function fmtDDM(v, pos, neg, digits = 3) {
  const aa = Math.abs(v);
  let d = Math.floor(aa), m = (aa - d) * 60;
  if (+m.toFixed(digits) >= 60) { m = 0; d += 1; }
  return `${d}° ${m.toFixed(digits).padStart(3 + digits, "0")}′ ${v >= 0 ? pos : neg}`;
}

export const FORMATS = ["dd", "ddm", "dms", "utm", "mgrs", "maidenhead"];
export const FORMAT_NAMES = { dd: "Decimal degrees", ddm: "Degrees, decimal minutes", dms: "Degrees, minutes, seconds", utm: "UTM", mgrs: "MGRS / USNG", maidenhead: "Maidenhead locator" };

export function format(lat, lon, fmt = "dd") {
  lon = ((lon + 540) % 360) - 180;
  switch (fmt) {
    case "ddm": return `${fmtDDM(lat, "N", "S", 4)}, ${fmtDDM(lon, "E", "W", 4)}`;
    case "dms": return `${fmtDMS(lat, "N", "S", 2)}, ${fmtDMS(lon, "E", "W", 2)}`;
    case "utm": {
      if (lat < -80 || lat >= 84) return "Outside UTM";
      const u = toUTM(lat, lon);
      return `${u.zone}${u.band} ${Math.round(u.easting)} ${Math.round(u.northing)}`;
    }
    case "mgrs": return toMGRS(lat, lon)?.text || "Outside MGRS";
    case "maidenhead": return toMaidenhead(lat, lon, 8);
    default: return `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
  }
}

// ---------- parsing ----------
// Returns {lnglat:[lon,lat], kind, precision_m} or null.
export function parse(input) {
  const s = String(input || "").trim();
  if (!s) return null;
  // MGRS / USNG
  if (/^\d{1,2}\s*[C-HJ-NP-X]\s*[A-HJ-NP-Z][A-HJ-NP-V]\s*(\d+\s*\d*)?$/i.test(s)) {
    const r = fromMGRS(s);
    if (r) return { ...r, kind: "mgrs" };
  }
  // UTM: "10S 580000 4141000" or "10N 580000 4141000" (band letter or hemisphere)
  let m = s.match(/^(\d{1,2})\s*([C-HJ-NP-X])\s+(\d{3,7}(?:\.\d+)?)\s*m?\s*[E]?\s*[,\s]\s*(\d{1,8}(?:\.\d+)?)\s*m?\s*N?$/i);
  if (m) {
    const zone = +m[1], L = m[2].toUpperCase();
    const hemi = L >= "N" ? "N" : "S";
    if (zone >= 1 && zone <= 60) return { lnglat: fromUTM(zone, hemi, +m[3], +m[4]), kind: "utm", precision_m: 1 };
  }
  // Maidenhead
  if (/^[A-R]{2}(\d{2}([A-X]{2}(\d{2})?)?)?$/i.test(s) && s.length >= 4) {
    const r = fromMaidenhead(s);
    if (r) return { ...r, kind: "maidenhead" };
  }
  const ll = parseLatLon(s);
  if (ll) return { lnglat: [ll[1], ll[0]], kind: ll[2], precision_m: 1 };
  return null;
}

function parseAngle(t) {
  // t: one coordinate with optional hemisphere letter
  let hemi = null;
  t = t.trim().replace(/^([NSEW])\s*/i, (_, h) => { hemi = h.toUpperCase(); return ""; })
    .replace(/\s*([NSEW])$/i, (_, h) => { hemi = h.toUpperCase(); return ""; });
  const nums = t.replace(/[°º˚d′'’m″"s:]/gi, " ").trim().split(/\s+/).filter(Boolean);
  if (!nums.length || nums.length > 3 || nums.some((x) => !/^[-+]?\d+(\.\d+)?$/.test(x))) return null;
  const neg = nums[0].startsWith("-");
  const [d, mm = 0, ss = 0] = nums.map((x) => Math.abs(parseFloat(x)));
  if (mm >= 60 || ss >= 60) return null;
  let v = d + mm / 60 + ss / 3600;
  if (neg || hemi === "S" || hemi === "W") v = -v;
  const kind = nums.length === 1 ? "dd" : nums.length === 2 ? "ddm" : "dms";
  return { v, hemi, kind };
}

export function parseLatLon(s) {
  s = s.replace(/[′]/g, "'").replace(/[″]/g, '"').trim();
  let parts = null;
  // split on hemisphere letter followed by more text: "37 25.2 N 122 4.8 W"
  const hm = s.match(/^(.*?[NS])[\s,;]+(.*[EW]?)$/i);
  if (hm && /\d/.test(hm[2])) parts = [hm[1], hm[2]];
  else if (/[,;]/.test(s)) parts = s.split(/[,;]/);
  else {
    const toks = s.split(/\s+/);
    if (toks.length === 2) parts = toks;
    else if (toks.length % 2 === 0) parts = [toks.slice(0, toks.length / 2).join(" "), toks.slice(toks.length / 2).join(" ")];
  }
  if (!parts || parts.length !== 2) return null;
  let p1 = parseAngle(parts[0]), p2 = parseAngle(parts[1]);
  if (!p1 || !p2) return null;
  // allow "lon, lat" when hemispheres say so
  if ((p1.hemi === "E" || p1.hemi === "W") && (p2.hemi === "N" || p2.hemi === "S")) [p1, p2] = [p2, p1];
  if (Math.abs(p1.v) > 90 || Math.abs(p2.v) > 180) return null;
  return [p1.v, p2.v, p1.kind];
}

// Web Mercator metres
export function toWebMercator(lat, lon) {
  const x = (lon * Math.PI * 6378137) / 180;
  const y = Math.log(Math.tan(Math.PI / 4 + (Math.max(-85.0511, Math.min(85.0511, lat)) * rad) / 2)) * 6378137;
  return [x, y];
}

// Distance, area, elevation and speed formatting by the units setting.

import { state } from "./state.js";
import { nf } from "./util.js";

export const DIST_UNITS = { m: 1, km: 1000, mi: 1609.344, nmi: 1852, ft: 0.3048 };
export const AREA_UNITS = { "m²": 1, ha: 1e4, "km²": 1e6, acres: 4046.8564224, "mi²": 2589988.110336 };

export function distUnit(meters, sys = state.settings.units) {
  if (sys === "nautical") return "nmi";
  if (sys === "imperial") return Math.abs(meters) < 304.8 ? "ft" : "mi";
  return Math.abs(meters) < 1000 ? "m" : "km";
}

export function fmtDist(meters, unit) {
  if (meters == null || !isFinite(meters)) return "";
  const explicit = !!unit;
  unit = unit || distUnit(meters);
  const v = meters / DIST_UNITS[unit];
  const d = unit === "m" || unit === "ft" ? (explicit ? 1 : 0) : explicit ? 3 : v < 10 ? 3 : v < 100 ? 2 : 1;
  return `${nf(v, d)} ${unit}`;
}

export function areaUnit(m2, sys = state.settings.units) {
  if (sys === "metric") return m2 < 1e4 ? "m²" : m2 < 1e7 ? "ha" : "km²";
  return m2 < 2589988 ? "acres" : "mi²";
}

export function fmtArea(m2, unit) {
  if (m2 == null || !isFinite(m2)) return "";
  unit = unit || areaUnit(m2);
  const v = m2 / AREA_UNITS[unit];
  return `${nf(v, v < 10 ? 3 : v < 1000 ? 2 : 0)} ${unit}`;
}

export function fmtElev(m, both = false) {
  if (m == null || !isFinite(m)) return "";
  const ft = `${nf(m / 0.3048)} ft`, mm = `${nf(m, Math.abs(m) < 100 ? 1 : 0)} m`;
  if (both) return state.settings.units === "metric" ? `${mm} (${ft})` : `${ft} (${mm})`;
  return state.settings.units === "metric" ? mm : ft;
}

export function fmtAlt(m) {
  if (state.settings.units === "metric") return m >= 10000 ? `${nf(m / 1000, 0)} km` : m >= 1000 ? `${nf(m / 1000, 1)} km` : `${nf(m)} m`;
  const ft = m / 0.3048;
  return ft >= 52800 ? `${nf(m / 1609.344, 0)} mi` : `${nf(ft)} ft`;
}

export function fmtSpeed(ms) {
  if (state.settings.units === "metric") return `${nf(ms * 3.6, 0)} km/h`;
  if (state.settings.units === "nautical") return `${nf(ms * 1.943844, 0)} kn`;
  return `${nf(ms * 2.236936, 0)} mph`;
}

export const fmtDeg = (d, digits = 1) => `${nf(d, digits)}°`;

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
export const compassPoint = (deg) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

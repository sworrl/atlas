// The single store. Modules read `state.*` and call `set(key, value)`;
// anything that cares subscribes with `on(key, fn)`. No module reaches into
// another module's DOM.

import { LS } from "./util.js";

const DEFAULT_SETTINGS = {
  units: "imperial",        // metric | imperial | nautical
  coordFormat: "dd",        // dd ddm dms utm mgrs maidenhead
  datum: "orthometric",     // orthometric | ellipsoidal
  theme: "auto",            // auto light dark skin-<id>
  flySpeed: 1.2,
  smooth: true,
  utc: false,
  sunHillshade: true,
  autoHideChrome: true,     // fade map chrome after the map has been idle
};

export const state = {
  basemap: "style:hybrid",
  prevBasemap: "esri-clarity",
  overlays: [],              // top first: {id: "radar" | "poi:<layer>", opacity: 0..1, visible: bool}
  labels: { roads: false, places: false, names: false },
  clock: { live: true, t: Date.now(), playing: false, speed: 1, loop: true },
  terrain: { on: false, exag: 1.5, touched: false, analysis: "none" },
  hillshade: true,
  buildings: false,
  groundView: false,
  globe: false,
  sel: null,                 // "poi:<layer>:<fid>" | "gnis:<id>" | "pt:<lat>,<lon>"
  tool: null,                // {id, data}
  cmp: null,                 // {mode: "swipe"|"spy", layer, pos}
  grid: null,                // "latlon" | "utm" | "mgrs"
  sky: { terminator: false, lights: false, stars: true, sats: false, satGroup: "stations", satNorad: null, clearAtmo: false },
  settings: { ...DEFAULT_SETTINGS, ...LS.get("atlas.settings", {}) },
  whoami: null,
  account: { loaded: false, authenticated: false, user: null, vault: null, sessions: [], security: null, allow_registration: true },
  online: true,
};

const subs = new Map();

export function on(key, fn) {
  if (!subs.has(key)) subs.set(key, new Set());
  subs.get(key).add(fn);
  return () => subs.get(key).delete(fn);
}

export function emit(key, detail) {
  const first = key in state && key !== "settings" ? state[key] : detail;
  for (const fn of subs.get(key) || []) {
    try { fn(first, detail); } catch (e) { console.warn("state listener", key, e); }
  }
  for (const fn of subs.get("*") || []) {
    try { fn(key, detail); } catch (e) { console.warn("state listener *", e); }
  }
}

export function set(key, value, detail) {
  state[key] = value;
  emit(key, detail);
}

export function patch(key, partial, detail) {
  state[key] = { ...state[key], ...partial };
  emit(key, detail);
}

export function setSetting(k, v) {
  state.settings = { ...state.settings, [k]: v };
  LS.set("atlas.settings", state.settings);
  emit("settings", k);
}

export function applySettingsBatch(partial) {
  if (!partial || typeof partial !== "object") return;
  state.settings = { ...DEFAULT_SETTINGS, ...state.settings, ...partial };
  LS.set("atlas.settings", state.settings);
  emit("settings", "vault_sync");
}

// Shared runtime registries (not view state): map, catalogue, modules.
export const ctx = {
  map: null,
  maplibregl: null,
  catalog: { raster: [], vector: [], themes: [], poi: [] },
  protocol: null,
};

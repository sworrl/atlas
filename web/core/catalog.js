// The server catalogue: raster layers, vector sets, styles, POI layers.

import { api } from "./api.js";
import { ctx, emit } from "./state.js";

export const GROUP_NAMES = {
  basemap: "Basemaps", imagery: "Imagery", terrain: "Terrain", weather: "Weather", aviation: "Aviation",
  hydro: "Water and flood", overlay: "Reference labels", boundaries: "Boundaries", recreation: "Recreation",
  labels: "Labels", radio: "Radio (computed)", marine: "Marine", poi: "Points of interest",
};
export const PROJECT_NAMES = { wandermage: "WanderMage", open: "Public data", noaa: "NOAA weather", spectranode: "SpectraNode", myplaces: "My Places" };

export async function loadCatalog() {
  const c = await api("/api/layers");
  ctx.catalog.raster = c.raster || [];
  ctx.catalog.vector = c.vector || [];
  ctx.catalog.themes = c.themes || [];
  emit("catalog");
  return ctx.catalog;
}

export async function loadPoiLayers() {
  try {
    const r = await api("/api/poi/layers");
    ctx.catalog.poi = r.layers || [];
  } catch { ctx.catalog.poi = []; }
  emit("poiLayers");
  return ctx.catalog.poi;
}

export const raster = (id) => ctx.catalog.raster.find((l) => l.id === id);
export const poiLayer = (id) => ctx.catalog.poi.find((l) => l.id === id);
export const theme = (id) => ctx.catalog.themes.find((t) => t.id === id);

export function layerName(id) {
  if (id === "vec:contours") return "Contours (3DEP vector)";
  if (id === "vec:buildings") return "3D Buildings (OSM)";
  if (id.startsWith("poi:")) return poiLayer(id.slice(4))?.name || id.slice(4);
  if (id.startsWith("vs:")) return "Viewshed " + id.slice(3);
  return raster(id)?.name || id;
}

// Rasters that make sense as an overlay in the layer list (everything except
// the DEM store and aliases).
export function overlayCandidates() {
  return ctx.catalog.raster.filter((l) => l.kind !== "alias" && l.id !== "terrain" && l.id !== "terrain-global");
}

// Frame time strings follow the layer's Go time layout.
export function parseFrame(fmt, s) {
  if (!s) return NaN;
  if (fmt === "200601021504") return Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12));
  if (fmt === "2006-01-02") return Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), 12);
  const t = Date.parse(s);
  return isFinite(t) ? t : NaN;
}

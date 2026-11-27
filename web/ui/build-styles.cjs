// Generates MapLibre style templates into web/styles/.
// {{BASE}} and {{KQ}} are substituted per request by atlasd.
// usage: node build-styles.cjs <node_modules dir> <out dir>
const path = require("path");
const fs = require("fs");
const nm = process.argv[2];
const out = process.argv[3];
const b = require(path.join(nm, "@protomaps/basemaps"));

const OSM_ATTR = '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a> (ODbL) · <a href="https://protomaps.com">Protomaps</a>';
const USGS_ATTR = "USGS The National Map";
const NAIP_ATTR = "USDA NAIP / USGS NAIP Plus";
const DEM_ATTR = "USGS 3DEP; Tilezen Joerd elsewhere";

const src = {
  osm: { type: "vector", tiles: ["{{BASE}}/v/osm/{z}/{x}/{y}.pbf{{KQ}}"], minzoom: 0, maxzoom: 15, attribution: OSM_ATTR },
  dem: { type: "raster-dem", tiles: ["{{BASE}}/tiles/terrain/{z}/{x}/{y}.png{{KQ}}"], tileSize: 256, maxzoom: 14, encoding: "terrarium", attribution: DEM_ATTR },
  usgs_imagery: { type: "raster", tiles: ["{{BASE}}/tiles/usgs-imagery/{z}/{x}/{y}.jpg{{KQ}}"], tileSize: 256, maxzoom: 16, attribution: "USDA, " + USGS_ATTR + ": Orthoimagery" },
  esri_imagery: { type: "raster", tiles: ["{{BASE}}/tiles/esri-imagery/{z}/{x}/{y}.jpg{{KQ}}"], tileSize: 256, maxzoom: 19, attribution: "Powered by Esri · World Imagery" },
  naip: { type: "raster", tiles: ["{{BASE}}/tiles/naip/{z}/{x}/{y}.jpg{{KQ}}"], tileSize: 256, minzoom: 15, maxzoom: 18, attribution: NAIP_ATTR },
  usgs_topo: { type: "raster", tiles: ["{{BASE}}/tiles/usgs-topo/{z}/{x}/{y}.jpg{{KQ}}"], tileSize: 256, maxzoom: 16, attribution: USGS_ATTR + ": US Topo" },
  hillshade: { type: "raster", tiles: ["{{BASE}}/tiles/hillshade/{z}/{x}/{y}.png{{KQ}}"], tileSize: 256, minzoom: 5, maxzoom: 14, attribution: "USGS 3DEP" },
  contours: { type: "vector", tiles: ["{{BASE}}/v/contours/{z}/{x}/{y}.pbf{{KQ}}"], minzoom: 9, maxzoom: 14, attribution: "USGS 3DEP" },
};

function base(name, sources, layers, sprite) {
  return {
    version: 8,
    name,
    metadata: { "atlas:generated": new Date().toISOString(), "atlas:basemaps": "@protomaps/basemaps 5.7.2" },
    glyphs: "{{BASE}}/fonts/{fontstack}/{range}.pbf",
    sprite: "{{BASE}}/sprites/v4/" + sprite,
    sources,
    layers,
  };
}

function osmLayers(flavor, opts = {}) {
  return b.layers("osm", b.namedFlavor(flavor), Object.assign({ lang: "en" }, opts));
}

function contourLayers(color, labelColor, halo) {
  return [
    { id: "contours_minor", type: "line", source: "contours", "source-layer": "contours", minzoom: 12,
      filter: ["!=", ["get", "idx"], 1],
      paint: { "line-color": color, "line-opacity": 0.45, "line-width": ["interpolate", ["linear"], ["zoom"], 12, 0.3, 16, 0.9] } },
    { id: "contours_index", type: "line", source: "contours", "source-layer": "contours", minzoom: 9,
      filter: ["==", ["get", "idx"], 1],
      paint: { "line-color": color, "line-opacity": 0.7, "line-width": ["interpolate", ["linear"], ["zoom"], 9, 0.5, 16, 1.6] } },
    { id: "contours_label", type: "symbol", source: "contours", "source-layer": "contours", minzoom: 13,
      filter: ["==", ["get", "idx"], 1],
      layout: { "symbol-placement": "line", "text-field": ["concat", ["to-string", ["get", "ele_ft"]], " ft"],
        "text-font": ["Noto Sans Regular"], "text-size": 10, "symbol-spacing": 350 },
      paint: { "text-color": labelColor, "text-halo-color": halo, "text-halo-width": 1.2 } },
  ];
}

function insertAfter(layers, predicate, extra) {
  let idx = -1;
  layers.forEach((l, i) => { if (predicate(l)) idx = i; });
  const copy = layers.slice();
  copy.splice(idx + 1, 0, ...extra);
  return copy;
}

const styles = {};

styles.light = base("Streets (light)", { osm: src.osm }, osmLayers("light"), "light");
styles.dark = base("Streets (dark)", { osm: src.osm }, osmLayers("dark"), "dark");

{
  const roads = osmLayers("light").filter((l) => l.id.startsWith("roads_") && l.type === "line" && !/label|shield|oneway/.test(l.id));
  roads.forEach((l) => {
    l.paint = Object.assign({}, l.paint, { "line-opacity": /casing/.test(l.id) ? 0.25 : 0.7 });
  });
  const bounds = osmLayers("dark").filter((l) => l.id.startsWith("boundaries"));
  const labels = osmLayers("dark", { labelsOnly: true });
  styles.hybrid = base("Satellite + roads",
    { osm: src.osm, usgs_imagery: src.usgs_imagery, esri_imagery: src.esri_imagery },
    [
      { id: "background", type: "background", paint: { "background-color": "#0b0f14" } },
      { id: "imagery_usgs", type: "raster", source: "usgs_imagery" },
      { id: "imagery_esri", type: "raster", source: "esri_imagery", minzoom: 15 },
      ...bounds, ...roads, ...labels,
    ], "dark");
  styles.imagery = base("Satellite",
    { usgs_imagery: src.usgs_imagery, esri_imagery: src.esri_imagery },
    [
      { id: "background", type: "background", paint: { "background-color": "#0b0f14" } },
      { id: "imagery_usgs", type: "raster", source: "usgs_imagery" },
      { id: "imagery_esri", type: "raster", source: "esri_imagery", minzoom: 15 },
    ], "dark");
}

styles.topo = base("USGS Topo", { osm: src.osm, usgs_topo: src.usgs_topo },
  [
    { id: "background", type: "background", paint: { "background-color": "#f4f1ea" } },
    { id: "usgs_topo", type: "raster", source: "usgs_topo" },
  ], "light");

{
  let L = osmLayers("light");
  L = insertAfter(L, (l) => l.id === "landuse_pedestrian" || l.id.startsWith("landcover") || l.id === "earth", [
    { id: "hillshade_3dep", type: "raster", source: "hillshade", paint: { "raster-opacity": 0.55 } },
    { id: "hillshade_dem", type: "hillshade", source: "dem", maxzoom: 5,
      paint: { "hillshade-exaggeration": 0.4, "hillshade-shadow-color": "#5a5040" } },
  ]);
  L = insertAfter(L, (l) => l.id.startsWith("water") && l.type !== "symbol", contourLayers("#8a5a2b", "#6b4520", "#ffffffcc"));
  styles.terrain = base("Terrain", { osm: src.osm, dem: src.dem, hillshade: src.hillshade, contours: src.contours }, L, "light");
}

// ---- styles that follow SpectraNode console skins (data-skin) ----
// Swatches from SpectraNode cmd/console/web/theme.js: [background, panel, panel2, accent].
const SKINS = {
  ot8: ["dark", "#241062", "#212859", "#b05a08", "#ffe14a"], classic: ["dark", "#111215", "#17181c", "#1d1f24", "#f2a33a"],
  "classic-light": ["light", "#e9e5dc", "#f5f2eb", "#ebe6db", "#a65d00"],
  w95: ["light", "#008080", "#c0c0c0", "#000080", "#000080"], w98: ["light", "#008080", "#c0c0c0", "#000080", "#1084d0"],
  wme: ["light", "#3a6ea5", "#d4d0c8", "#0a246a", "#0a246a"], wxp: ["light", "#3e86e8", "#ece9d8", "#2a6ef0", "#3d953d"],
  rave: ["dark", "#140726", "#140726", "#2a0a4a", "#ff4fe6"], retro: ["dark", "#2a0640", "#000080", "#000060", "#00ff00", "mono"],
  unleashed: ["dark", "#1f2937", "#1f2937", "#111827", "#22d3ee"], vhs: ["dark", "#0d0d14", "#161625", "#160020", "#e74c3c", "mono"],
  deep: ["dark", "#020a10", "#081828", "#0e2030", "#00bcd4"], phosphor: ["dark", "#0c0800", "#181000", "#221800", "#ffb84d", "mono"],
  matrix: ["dark", "#000200", "#050e05", "#081408", "#00ff41", "mono"], midnight: ["dark", "#06001a", "#0e0628", "#160a38", "#a78bfa"],
  ghost: ["dark", "#040404", "#0e0e0e", "#1a1a1a", "#d0d0d0", "mono"], "nbvs-dark": ["dark", "#2a2a2a", "#3a3a3a", "#4a4a4a", "#ef4444"],
  "nbvs-light": ["light", "#f9fafb", "#ffffff", "#f3f4f6", "#dc2626"], aurora: ["dark", "#030618", "#080e28", "#0e1638", "#00e5ff"],
  ember: ["dark", "#100800", "#1e1000", "#2a1600", "#ff6b00"], prism: ["dark", "#0e0018", "#0e0018", "#160028", "#ff4ff0"],
  "sat-cyan": ["dark", "#0c0a09", "#1c1917", "#292524", "#22d3ee"], "sat-crimson": ["dark", "#0c0a09", "#1c1917", "#292524", "#f43f5e"],
  "sat-emerald": ["dark", "#0c0a09", "#1c1917", "#292524", "#34d399"], "sat-rainbow": ["dark", "#0c0a09", "#1c1917", "#292524", "#3b82f6"],
  wm: ["dark", "#0a0a0f", "#15151f", "#1a1a24", "#5865f2"],
};
const hex = (h) => { h = h.replace("#", ""); if (h.length === 3) h = h.split("").map((c) => c + c).join(""); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); };
const toHex = (c) => "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const lum = (c) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
function skinFlavor(id) {
  const [scheme, bg0, panel, panel2, accent, mono] = SKINS[id];
  const base = b.namedFlavor(scheme === "light" ? "light" : "dark");
  const bg = hex(scheme === "light" ? panel : bg0), acc = hex(accent);
  const ink = scheme === "light" ? [20, 20, 30] : mono ? acc : mix([235, 235, 240], acc, 0.25);
  const ref = scheme === "light" ? [255, 255, 255] : [0, 0, 0];
  const lo = lum(hex(base.earth)), hi = scheme === "light" ? 0 : 1;
  const map = (key, v) => {
    if (typeof v !== "string" || !v.startsWith("#")) return v;
    const c = hex(v);
    if (/^(highway|bridges_highway|tunnel_highway)$/.test(key)) return toHex(mono ? acc : mix(acc, bg, 0.15));
    if (/^(major|bridges_major|tunnel_major|link|bridges_link)$/.test(key)) return toHex(mix(acc, bg, mono ? 0.35 : 0.45));
    if (key === "water") return toHex(mix(bg, acc, scheme === "light" ? 0.25 : 0.18));
    if (/label_halo$/.test(key)) return toHex(bg);
    if (/label$/.test(key)) return toHex(mix(ink, bg, 0.15));
    if (key === "boundaries") return toHex(mix(acc, bg, 0.3));
    // everything else: keep the original relative lightness, re-tinted between bg and ink
    const t = Math.abs(lum(c) - lo) / Math.max(0.05, Math.abs(hi - lo));
    return toHex(mix(bg, mono ? acc : ink, Math.min(0.6, t * (mono ? 0.5 : 0.7))));
  };
  const walk = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v && typeof v === "object" ? walk(v) : map(k, v)]));
  return walk(base);
}
for (const id of Object.keys(SKINS)) {
  const L = b.layers("osm", skinFlavor(id), { lang: "en" });
  const st = base("SpectraNode skin: " + id, { osm: src.osm }, L, SKINS[id][0] === "light" ? "light" : "dark");
  st.metadata["atlas:skin"] = id;
  styles["skin-" + id] = st;
}

// ---- composites ----
src.faa_sectional = { type: "raster", tiles: ["{{BASE}}/tiles/faa-vfr-sectional/{z}/{x}/{y}.png{{KQ}}"], tileSize: 256, minzoom: 8, maxzoom: 12, attribution: "FAA Aeronautical Information Services" };
src.faa_ifr_low = { type: "raster", tiles: ["{{BASE}}/tiles/faa-ifr-low/{z}/{x}/{y}.png{{KQ}}"], tileSize: 256, minzoom: 7, maxzoom: 12, attribution: "FAA Aeronautical Information Services" };
styles.aviation = base("Aviation (VFR sectional)", { osm: src.osm, faa_sectional: src.faa_sectional },
  [...b.layers("osm", b.namedFlavor("grayscale"), { lang: "en" }).filter((l) => l.type !== "symbol"),
   { id: "faa_sectional", type: "raster", source: "faa_sectional", paint: { "raster-opacity": 0.9 } }], "light");
styles["aviation-ifr"] = base("Aviation (IFR low)", { osm: src.osm, faa_ifr_low: src.faa_ifr_low },
  [...b.layers("osm", b.namedFlavor("grayscale"), { lang: "en" }).filter((l) => l.type !== "symbol"),
   { id: "faa_ifr_low", type: "raster", source: "faa_ifr_low", paint: { "raster-opacity": 0.95 } }], "light");
{
  let L = osmLayers("dark");
  L = insertAfter(L, (l) => l.id.startsWith("landcover") || l.id === "earth", [
    { id: "hillshade_3dep", type: "raster", source: "hillshade", paint: { "raster-opacity": 0.5 } }]);
  L = insertAfter(L, (l) => l.id.startsWith("water") && l.type !== "symbol", contourLayers("#6fd3ff", "#9fe3ff", "#000000aa"));
  styles.radio = base("Radio (terrain for RF planning)", { osm: src.osm, hillshade: src.hillshade, contours: src.contours }, L, "dark");
}

fs.mkdirSync(out, { recursive: true });
for (const [k, v] of Object.entries(styles)) {
  fs.writeFileSync(path.join(out, k + ".json"), JSON.stringify(v));
  console.log(k, v.layers.length, "layers");
}

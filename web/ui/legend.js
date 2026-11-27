// Legend panel: legends for visible layers only. POI layers use their own
// legend/style; rasters use built-in ramps until the server publishes legend
// metadata (gap S-4).

import { state, on } from "../core/state.js";
import { el } from "../core/util.js";
import { raster, poiLayer, layerName } from "../core/catalog.js";
import { colorOf } from "../map/poi.js";
import { openLeft } from "./panels.js";

// Built-in legends. type ramp: stops [value, colour]; categories: [colour, label]
export const BUILTIN = {
  radar: { type: "ramp", units: "dBZ", title: "Reflectivity (rain and snow intensity)",
    stops: [[5, "#04e9e7"], [10, "#019ff4"], [15, "#0300f4"], [20, "#02fd02"], [25, "#01c501"], [30, "#008e00"], [35, "#fdf802"], [40, "#e5bc00"], [45, "#fd9500"], [50, "#fd0000"], [55, "#d40000"], [60, "#bc0000"], [65, "#f800fd"], [70, "#9854c6"], [75, "#fdfdfd"]] },
  "goes-east-infrared": { type: "ramp", units: "°C cloud top", title: "Infrared: colder (higher) cloud tops are brighter", stops: [[30, "#000000"], [0, "#7a7a7a"], [-30, "#d9d9d9"], [-50, "#00b7ff"], [-60, "#00ff00"], [-70, "#ff0000"], [-80, "#ffffff"]] },
  "goes-east-watervapor": { type: "ramp", units: "upper-level moisture", title: "Water vapour", stops: [["dry", "#5b3a1a"], ["", "#c8a26a"], ["", "#ffffff"], ["", "#6aa5d8"], ["moist", "#1b4f9c"]] },
  "goes-east-airmass": { type: "categories", title: "Air mass RGB", cats: [["#9b2d20", "Dry upper air, possible jet stream"], ["#2c6e2c", "Warm tropical air"], ["#3a3aa8", "Cold polar air"], ["#e8d8b0", "Thick high cloud"]] },
  "goes-east-geocolor": { type: "text", title: "True colour by day, infrared with city lights at night." },
  "goes-east-visible": { type: "text", title: "Visible light: daytime only, brighter is thicker cloud." },
  "radio-nwr-coverage": { type: "ramp", units: "dBm received", title: "Predicted NOAA Weather Radio signal (model, not measurement)", stops: [[-110, "#d7301f"], [-95, "#fc8d59"], [-80, "#fee08b"], [-65, "#91cf60"], [-50, "#1a9850"]] },
  "fema-flood": { type: "categories", title: "FEMA flood hazard zones", cats: [["#4a90d9", "1% annual chance (100-year), zones A, AE, AO, AH"], ["#7fb3e8", "Regulatory floodway"], ["#f5a623", "0.2% annual chance (500-year)"], ["#c9c9c9", "Area of minimal hazard"]] },
  "usgs-hydro": { type: "categories", title: "National Hydrography", cats: [["#4a90d9", "Streams, rivers and water bodies"]] },
  "usgs-contours": { type: "categories", title: "Contours", cats: [["#b07040", "Contour lines (feet)"]] },
  "tiger-boundaries": { type: "categories", title: "Census boundaries", cats: [["#8a5a9a", "States, counties, places"]] },
  "faa-vfr-sectional": { type: "text", title: "FAA VFR sectional chart: see the chart's own legend panel. Not for navigation." },
  "faa-vfr-terminal": { type: "text", title: "FAA terminal area chart. Not for navigation." },
  "faa-ifr-low": { type: "text", title: "FAA IFR en route low. Not for navigation." },
  "faa-ifr-high": { type: "text", title: "FAA IFR en route high. Not for navigation." },
  "gibs-black-marble": { type: "text", title: "City lights at night (NASA Black Marble)." },
  "vec:contours": { type: "categories", title: "Contours (3DEP)", cats: [["#8a5a2b", "Index contour, every 50 m"], ["#c49a6c", "Contour, every 10 m"]] },
};

function rampCard(id, def) {
  const card = el("div.legend-card", { "data-legend": id }, el("strong", layerName(id)), el("div", el("small", def.title)));
  if (def.type === "ramp") {
    const grad = def.stops.map(([, c], i) => `${c} ${(i / (def.stops.length - 1)) * 100}%`).join(", ");
    card.append(el("div.ramp", { style: { background: `linear-gradient(to right, ${grad})` }, role: "img", "aria-label": `${def.units} from ${def.stops[0][0]} to ${def.stops[def.stops.length - 1][0]}` }),
      el("div.ramp-lbl", el("span", String(def.stops[0][0])), el("span", def.units), el("span", String(def.stops[def.stops.length - 1][0]))));
  } else if (def.type === "categories") {
    const g = el("div.cats");
    for (const [c, label] of def.cats) g.append(el("span.swatch", { style: { background: c } }), el("span", label));
    card.append(g);
  }
  return card;
}

function poiCard(id) {
  const l = poiLayer(id.slice(4));
  const card = el("div.legend-card", { "data-legend": id }, el("strong", el("span.swatch", { style: { background: colorOf(l), display: "inline-block", verticalAlign: "-2px", marginRight: "6px" } }), l?.name || id));
  if (/alert/.test(id)) {
    const g = el("div.cats");
    for (const [c, t] of [["#e53e3e", "Warning"], ["#dd6b20", "Watch"], ["#d69e2e", "Advisory"], ["#3182ce", "Statement and other"]]) g.append(el("span.swatch", { style: { background: c } }), el("span", t));
    card.append(g);
  }
  const lg = l?.legend || {};
  const entries = Array.isArray(lg.entries) ? lg.entries : null;
  if (entries) {
    const g = el("div.cats");
    for (const e of entries) g.append(el("span.swatch", { style: { background: e.color || colorOf(l) } }), el("span", e.label || e.value));
    card.append(g);
  }
  card.append(el("div", el("small", [lg.attribution || l?.attribution, lg.licence, lg.updated ? "updated " + lg.updated : ""].filter(Boolean).join(". "))));
  card.append(el("div", el("small", "Large circles with numbers are groups of points; click one to zoom in.")));
  return card;
}

export function legendFor(id) {
  if (id.startsWith("poi:")) return poiCard(id);
  if (id.startsWith("vs:")) return rampCard(id, { type: "categories", title: "Viewshed", cats: [["#2fbf71", "Visible from the observer (or signal above the threshold)"], ["#d7301f", "Weak signal, if a power threshold was set"]] });
  const def = BUILTIN[id];
  if (def) return rampCard(id, def);
  const l = raster(id);
  return el("div.legend-card", { "data-legend": id }, el("strong", layerName(id)), el("div", el("small", l?.attribution ? `No legend yet for this layer. Source: ${l.attribution}.` : "No legend yet for this layer.")));
}

let root;
function draw() {
  if (!root) return;
  root.innerHTML = "";
  const vis = state.overlays.filter((o) => o.visible !== false);
  if (!vis.length) { root.append(el("p.empty", "Turn on a layer to see its legend here.")); return; }
  for (const o of vis) root.append(legendFor(o.id));
}

export function openLegendFor() { openLeft("legend"); }

export function install(registerPane) {
  registerPane({ id: "legend", label: "Legend", icon: "legend", render: (n) => { root = n; draw(); }, onShow: draw });
  on("overlays", draw);
  on("poiLayers", draw);
}

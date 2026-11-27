// Basemap gallery with thumbnails, the bottom-left basemap chip (one-click
// swap between the last two), and the labels-on-imagery switches.

import { state, ctx, on, patch } from "../core/state.js";
import { el, $, lngLatToTile, clamp } from "../core/util.js";
import { raster, theme } from "../core/catalog.js";
import { setBasemap, basemapName } from "./map.js";
import { SKINS } from "../ui/theme.js";

const CONUS_CENTER = [-98.58, 39.83];

function activeCenter() {
  const loc = window.__atlasLocation?.lnglat;
  if (loc && isFinite(loc[0]) && isFinite(loc[1])) return loc;
  const c = ctx.map?.getCenter?.();
  if (c && isFinite(c.lng) && isFinite(c.lat)) return [c.lng, c.lat];
  return CONUS_CENTER;
}

const SECTIONS = [
  ["Map", ["style:light", "style:dark", "esri-streets", "esri-dark-gray"]],
  ["Imagery", ["esri-clarity", "esri-imagery", "naip", "usgs-imagery", "style:imagery", "usgs-imagery-topo"]],
  ["Hybrid", ["style:hybrid"]],
  ["Topo", ["usgs-topo", "style:topo", "esri-topo", "opentopomap"]],
  ["Terrain", ["style:terrain", "usgs-shaded-relief"]],
  ["Aviation", ["style:aviation", "style:aviation-ifr"]],
  ["Radio", ["style:radio"]],
];

const IMAGERY = new Set(["esri-clarity", "esri-imagery", "naip", "usgs-imagery", "usgs-imagery-topo", "style:imagery", "style:hybrid"]);
export const isImagery = (b = state.basemap) => IMAGERY.has(b) || raster(b)?.group === "imagery";

// Theme thumbnails: a representative raster tile where one exists, else a
// small drawing in the style's own colours.
const THEME_TILE = { imagery: ["esri-imagery", 6], hybrid: ["esri-imagery", 7], topo: ["usgs-topo", 9], terrain: ["usgs-shaded-relief", 8], aviation: ["faa-vfr-sectional", 9], "aviation-ifr": ["faa-ifr-low", 8] };
const DRAWN = { light: ["#e2dfda", "#9fd3e6", "#ffffff", "#f2b56b", "#6b6b6b"], dark: ["#1f1f1f", "#33393f", "#4a4a4a", "#8a6a3a", "#bbbbbb"], radio: ["#14161c", "#20303a", "#3a3f4a", "#b45cff", "#d0d0d0"] };

function tileUrl(id, z) {
  const l = raster(id);
  if (!l) return null;
  z = clamp(z, l.minzoom, l.maxzoom);
  const [lon, lat] = activeCenter();
  const [x, y] = lngLatToTile(lon, lat, z);
  return `/tiles/${id}/${z}/${x}/${y}.${l.format === "jpg" ? "jpg" : "png"}`;
}

const drawnCache = new Map();
function drawThumb([land, water, road, major, ink]) {
  const k = land + water + road + major;
  if (drawnCache.has(k)) return drawnCache.get(k);
  const c = document.createElement("canvas");
  c.width = c.height = 96;
  const g = c.getContext("2d");
  g.fillStyle = land; g.fillRect(0, 0, 96, 96);
  g.fillStyle = water; g.beginPath(); g.moveTo(0, 70); g.bezierCurveTo(30, 55, 50, 85, 96, 62); g.lineTo(96, 96); g.lineTo(0, 96); g.fill();
  g.strokeStyle = road; g.lineWidth = 3;
  for (const [a, b, c2, d] of [[0, 20, 96, 34], [24, 0, 40, 96], [60, 0, 70, 70]]) { g.beginPath(); g.moveTo(a, b); g.lineTo(c2, d); g.stroke(); }
  g.strokeStyle = major; g.lineWidth = 4.5; g.beginPath(); g.moveTo(0, 48); g.bezierCurveTo(30, 40, 60, 50, 96, 30); g.stroke();
  g.fillStyle = ink; g.font = "bold 11px system-ui"; g.fillText("Town", 44, 22);
  const u = c.toDataURL("image/png");
  drawnCache.set(k, u);
  return u;
}

export function thumbFor(b) {
  if (b.startsWith("style:")) {
    const t = b.slice(6);
    if (t.startsWith("skin-")) {
      const s = SKINS[t.slice(5)];
      if (s) {
        const [scheme, bg, panel, , accent] = s;
        const base = scheme === "light" ? panel : bg;
        return drawThumb([base, accent + "55", accent + "88", accent, scheme === "light" ? "#111" : "#eee"]);
      }
    }
    if (THEME_TILE[t]) return tileUrl(...THEME_TILE[t]);
    return drawThumb(DRAWN[t] || DRAWN.light);
  }
  return tileUrl(b, b === "naip" ? 13 : 7) || drawThumb(DRAWN.light);
}

function card(b) {
  const name = basemapName(b);
  return el("button", { type: "button", "data-basemap": b, "aria-pressed": state.basemap === b ? "true" : "false", title: name, onclick: () => setBasemap(b) },
    el("img", { src: thumbFor(b), alt: "", width: 96, height: 96 }), el("span", name));
}

export function renderGallery(node) {
  node.innerHTML = "";
  const themes = new Set(ctx.catalog.themes.map((t) => "style:" + t.id));
  const used = new Set();
  for (const [title, ids] of SECTIONS) {
    const list = ids.filter((b) => (b.startsWith("style:") ? themes.has(b) : raster(b)));
    if (!list.length) continue;
    list.forEach((b) => used.add(b));
    node.append(el("h3", title), el("div.gallery", ...list.map(card)));
  }
  // any theme the server has that is not placed above, then the console skins
  const rest = [...themes].filter((b) => !used.has(b) && !b.startsWith("style:skin-"));
  if (rest.length) node.append(el("h3", "More styles"), el("div.gallery", ...rest.map(card)));
  const skins = [...themes].filter((b) => b.startsWith("style:skin-"));
  if (skins.length) node.append(el("h3", "Console themes"), el("p", el("small", "Map styles that match the SpectraNode console skins.")), el("div.gallery", ...skins.map(card)));
  node.append(labelsBox());
}

function labelsBox() {
  const box = el("div.labels-box");
  const draw = () => {
    box.innerHTML = "";
    box.append(el("h3", "Labels on imagery"));
    if (!isImagery()) { box.append(el("p", el("small", "These show when the basemap is imagery."))); }
    const sw = (k, label) => el("label.row", el("input", { type: "checkbox", "data-label": k, checked: state.labels[k], onchange: (e) => patch("labels", { [k]: e.target.checked }) }), label);
    box.append(sw("roads", "Roads (Esri transportation)"), sw("places", "Places (Esri)"), sw("names", "Names (USGS)"));
  };
  draw();
  on("labels", draw); on("basemap", draw);
  return box;
}

export function setLabels(on) {
  patch("labels", { roads: on, places: on });
}

// ---------- chip ----------
function other() {
  if (state.prevBasemap && state.prevBasemap !== state.basemap) return state.prevBasemap;
  return isImagery() ? "style:light" : "esri-clarity";
}

export function swapBasemap() { setBasemap(other()); }

export function buildChip() {
  const host = $("#basechip");
  const main = el("button.main", { type: "button", "aria-label": "Switch basemap", onclick: () => swapBasemap() });
  const strip = el("div.strip", { role: "group", "aria-label": "Quick basemaps" });
  host.append(main, strip);
  const FAV = ["style:hybrid", "esri-clarity", "style:light", "usgs-topo", "style:terrain"];
  const draw = () => {
    const o = other();
    main.innerHTML = "";
    main.append(el("img", { src: thumbFor(o), alt: "" }), el("span", basemapName(o).replace(/\s*\(.*\)$/, "")));
    main.title = `Switch to ${basemapName(o)} (B opens the gallery)`;
    strip.innerHTML = "";
    for (const b of FAV.filter((x) => (x.startsWith("style:") ? theme(x.slice(6)) : raster(x)))) {
      strip.append(el("button", { type: "button", title: basemapName(b), "aria-pressed": state.basemap === b ? "true" : "false", onclick: () => setBasemap(b) },
        el("img", { src: thumbFor(b), alt: "" }), basemapName(b).replace(/\s*\(.*\)$/, "").slice(0, 14)));
    }
    strip.append(el("button", { type: "button", title: "More basemaps", onclick: () => import("../ui/panels.js").then((p) => p.openLeft("basemaps")) },
      el("div", { style: { width: "56px", height: "56px", display: "grid", placeItems: "center", background: "var(--chip)", borderRadius: "6px" } }, "More"), "More basemaps"));
  };
  draw();
  on("basemap", draw);
  on("catalog", draw);
  let hideT;
  host.addEventListener("mouseenter", () => { clearTimeout(hideT); host.classList.add("open"); });
  host.addEventListener("mouseleave", () => { hideT = setTimeout(() => host.classList.remove("open"), 300); });
  let lp;
  main.addEventListener("touchstart", () => { lp = setTimeout(() => host.classList.add("open"), 500); }, { passive: true });
  main.addEventListener("touchend", () => clearTimeout(lp));
}

export function install() {
  buildChip();
  on("basemap", () => {
    // gallery pressed state
    document.querySelectorAll("[data-basemap]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.basemap === state.basemap ? "true" : "false"));
  });
}

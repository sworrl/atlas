// Layers panel: the active stack (drag to reorder, eye, opacity, overflow
// menu), terrain switches, and the catalogue by group with type-to-filter.
// Also the layer info sheet.

import { state, ctx, on, patch, set, setSetting } from "../core/state.js";
import { api } from "../core/api.js";
import { el, esc, icon, fmtBytes, ago, lngLatToTile, $, $$ } from "../core/util.js";
import { GROUP_NAMES, PROJECT_NAMES, raster, poiLayer, overlayCandidates, layerName } from "../core/catalog.js";
import { addOverlay, removeOverlay, setOpacity, setVisible, moveOverlay, inRange, toggleOverlay } from "../map/layers.js";
import { setTerrain, setExaggeration } from "../map/map.js";
import { setTerrainAnalysis } from "../map/terrain-analysis.js";
import { colorOf, truncated } from "../map/poi.js";
import { openRight } from "./panels.js";
import { openLegendFor } from "./legend.js";
import { toast } from "./toast.js";

let root, stackUl, catBox, filterIn, terrainBox;

function zoomHint(id) {
  const l = raster(id);
  if (!l) return "";
  const z = ctx.map.getZoom();
  if (z < l.minzoom - 0.01) return `Shows from zoom ${l.minzoom}. Zoom in`;
  if (z > l.maxzoom + (l.overzoom || 0) + 4) return `Shows up to zoom ${l.maxzoom}. Zoom out`;
  return "";
}

function zoomToRange(id) {
  const l = raster(id);
  const map = ctx.map;
  if (!l) return;
  if (map.getZoom() < l.minzoom) map.easeTo({ zoom: l.minzoom + 0.2 });
  else if (map.getZoom() > l.maxzoom + (l.overzoom || 0)) map.easeTo({ zoom: l.maxzoom });
}

export function zoomTo(id) {
  const map = ctx.map;
  if (id.startsWith("poi:")) {
    const b = poiLayer(id.slice(4))?.bounds;
    if (b) { map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 60, maxZoom: 12 }); return; }
  }
  const l = raster(id);
  if (l) {
    // no layer bounds from the server yet (gap S-8): go to the zoom range here
    if (map.getZoom() < l.minzoom || map.getZoom() > l.maxzoom) zoomToRange(id);
    else toast("This layer has no stored extent yet. It covers the view at this zoom.");
  }
}

function overflowMenu(btn, o) {
  document.querySelector(".menu-pop")?.remove();
  const r = btn.getBoundingClientRect();
  const idx = state.overlays.findIndex((x) => x.id === o.id);
  const l = raster(o.id);
  const m = el("div.menu-pop", { role: "menu" });
  const it = (label, fn) => m.append(el("button", { type: "button", role: "menuitem", onclick: () => { m.remove(); fn(); } }, label));
  it("Zoom to", () => zoomTo(o.id));
  it("Opacity", () => $(`li[data-id="${CSS.escape(o.id)}"] input[type=range]`, root)?.focus());
  if (l) it(`Visibility range: zoom ${l.minzoom} to ${l.maxzoom}${l.overzoom ? ` (+${l.overzoom} enlarged)` : ""}`, () => zoomToRange(o.id));
  it("Legend", () => openLegendFor(o.id));
  it("Info", () => openInfo(o.id));
  if (o.id.startsWith("poi:")) it("Open in Feature Table", () => import("./table.js").then((m) => m.openTable(o.id)));
  if (idx > 0) it("Move up", () => moveOverlay(o.id, idx - 1));
  if (idx < state.overlays.length - 1) it("Move down", () => moveOverlay(o.id, idx + 1));
  if (l && !o.id.startsWith("vs:")) it("Save this area offline", () => import("../tools/offline.js").then((x) => x.open({ layers: [o.id] })));
  it("Remove", () => removeOverlay(o.id));
  document.body.append(m);
  m.style.left = Math.min(r.left, innerWidth - m.offsetWidth - 8) + "px";
  m.style.top = Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8) + "px";
  m.querySelector("button").focus();
  const close = (e) => { if (!m.contains(e.target)) { m.remove(); document.removeEventListener("pointerdown", close); } };
  setTimeout(() => document.addEventListener("pointerdown", close), 0);
  m.addEventListener("keydown", (e) => { if (e.key === "Escape") { m.remove(); btn.focus(); e.stopPropagation(); } });
}

function swatchFor(id) {
  if (id.startsWith("poi:")) return el("span.swatch", { style: { background: colorOf(poiLayer(id.slice(4))) } });
  if (id.startsWith("vs:")) return el("span.swatch", { style: { background: "#2fbf71" } });
  return el("span.swatch", { style: { background: `url(${thumb(id)}) center/cover` } });
}
function thumb(id) {
  const l = raster(id);
  if (!l) return "";
  const z = Math.max(l.minzoom, Math.min(l.maxzoom, 6));
  const loc = window.__atlasLocation?.lnglat;
  const c = ctx.map?.getCenter?.();
  const lon = (loc && isFinite(loc[0])) ? loc[0] : (c && isFinite(c.lng) ? c.lng : -98.58);
  const lat = (loc && isFinite(loc[1])) ? loc[1] : (c && isFinite(c.lat) ? c.lat : 39.83);
  const [x, y] = lngLatToTile(lon, lat, z);
  return `/tiles/${id}/${z}/${x}/${y}.${l.format === "jpg" ? "jpg" : "png"}`;
}

function drawStack() {
  stackUl.innerHTML = "";
  if (!state.overlays.length) { stackUl.append(el("li.empty", { style: { display: "block" } }, "No layers on yet. Pick some below, or press 1 to 6 for presets.")); return; }
  state.overlays.forEach((o, i) => {
    const hint = zoomHint(o.id);
    const li = el("li", { "data-id": o.id, draggable: "true", class: hint ? "out-of-range" : "" });
    const eye = el("button.ib", { type: "button", "aria-label": (o.visible === false ? "Show " : "Hide ") + layerName(o.id), title: o.visible === false ? "Show" : "Hide", "aria-pressed": o.visible === false ? "false" : "true",
      html: icon(o.visible === false ? "eyeoff" : "eye"), onclick: () => setVisible(o.id, o.visible === false) });
    const more = el("button.ib", { type: "button", "aria-label": "More for " + layerName(o.id), title: "More", html: icon("more"), onclick: (e) => overflowMenu(e.currentTarget, o) });
    const name = el("span.name", { title: layerName(o.id) }, swatchFor(o.id), " ", layerName(o.id));
    const slider = el("input", { type: "range", min: 0, max: 100, value: Math.round(o.opacity * 100), "aria-label": "Opacity of " + layerName(o.id),
      oninput: (e) => { setOpacity(o.id, +e.target.value / 100); e.target.nextSibling.textContent = e.target.value + "%"; } });
    li.append(el("span.handle", { title: "Drag to reorder", html: icon("grip") }), eye, name, more,
      el("div.opac", "Opacity", slider, el("span", Math.round(o.opacity * 100) + "%")));
    if (hint) li.append(el("button.link.oor-hint", { type: "button", onclick: () => zoomToRange(o.id) }, hint));
    if (o.id.startsWith("poi:") && truncated(o.id.slice(4))) li.append(el("small.oor-hint", "Showing the first 5,000 in view. Zoom in for all."));
    // drag and drop
    li.addEventListener("dragstart", (e) => { li.classList.add("dragging"); e.dataTransfer.setData("text/plain", o.id); e.dataTransfer.effectAllowed = "move"; });
    li.addEventListener("dragend", () => li.classList.remove("dragging"));
    li.addEventListener("dragover", (e) => { e.preventDefault(); li.classList.add("drop-above"); });
    li.addEventListener("dragleave", () => li.classList.remove("drop-above"));
    li.addEventListener("drop", (e) => {
      e.preventDefault(); li.classList.remove("drop-above");
      const id = e.dataTransfer.getData("text/plain");
      if (id && id !== o.id) { const to = state.overlays.findIndex((x) => x.id === o.id); moveOverlay(id, to); }
    });
    stackUl.append(li);
  });
}

function drawTerrain() {
  terrainBox.innerHTML = "";
  const t = state.terrain;
  const x = el("input", { type: "range", min: 1, max: 3, step: 0.1, value: t.exag, "aria-label": "Terrain exaggeration", id: "exag",
    oninput: (e) => { setExaggeration(+e.target.value); e.target.nextSibling.textContent = (+e.target.value).toFixed(1) + "x"; } });
  const curAn = t.analysis || "none";
  terrainBox.append(
    el("label.row", el("input", { type: "checkbox", id: "terrain3d", checked: t.on, onchange: (e) => setTerrain(e.target.checked, { user: true }) }), "3D terrain (3DEP)"),
    el("label.row", "Exaggeration", x, el("span", t.exag.toFixed(1) + "x")),
    el("label.row", el("input", { type: "checkbox", id: "hillshadeOn", checked: state.hillshade, onchange: (e) => set("hillshade", e.target.checked) }), "Hillshade"),
    el("div.row", { style: { display: "flex", gap: "8px", alignItems: "center", margin: "6px 0" } }, "Light from",
      el("div.seg", { role: "group", "aria-label": "Hillshade light" },
        el("button", { type: "button", "aria-pressed": state.settings.sunHillshade ? "true" : "false", onclick: () => setSetting("sunHillshade", true) }, "Real sun"),
        el("button", { type: "button", "aria-pressed": state.settings.sunHillshade ? "false" : "true", onclick: () => setSetting("sunHillshade", false) }, "Fixed NW"))),
    el("div.row", { style: { display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center", margin: "6px 0" } },
      "DEM Shader",
      el("div.seg", { role: "group", "aria-label": "DEM Terrain Analysis" },
        ...[["none", "Off"], ["slope", "Slope °"], ["aspect", "Aspect"], ["flat", "Flat (<4°)"]].map(([k, lbl]) =>
          el("button", { type: "button", "aria-pressed": curAn === k ? "true" : "false", onclick: () => setTerrainAnalysis(k) }, lbl),
        ),
      ),
    ),
  );
}

function catRow(id, name, sub, extra) {
  const on = state.overlays.some((o) => o.id === id);
  const hint = zoomHint(id);
  const row = el("div.cat-row", { "data-id": id, class: hint ? "cat-row out-of-range" : "cat-row" },
    el("input", { type: "checkbox", checked: on, "aria-label": name, onchange: (e) => toggleOverlay(id, e.target.checked) }),
    el("span.lname", name, sub ? el("small", sub) : null, hint ? el("button.link.oor-hint", { type: "button", onclick: () => { if (!state.overlays.some((o) => o.id === id)) addOverlay(id); zoomToRange(id); } }, hint) : null),
    extra || null,
    el("button.ib", { type: "button", "aria-label": "About " + name, title: "About this layer", html: icon("info"), onclick: () => openInfo(id) }));
  row.dataset.text = (name + " " + (sub || "") + " " + id).toLowerCase();
  return row;
}

function drawCatalog() {
  catBox.innerHTML = "";
  const groups = {};
  for (const l of overlayCandidates()) {
    if (l.group === "basemap" && !l.overlay) continue;
    (groups[l.group] ||= []).push(l);
  }
  const order = ["weather", "imagery", "aviation", "hydro", "terrain", "recreation", "boundaries", "radio", "marine", "overlay", "labels"];
  for (const g of [...order, ...Object.keys(groups).filter((k) => !order.includes(k))]) {
    const ls = groups[g];
    if (!ls) continue;
    const d = el("details", { open: true }, el("summary", GROUP_NAMES[g] || g));
    for (const l of ls) d.append(catRow(l.id, l.name, l.description?.split(". ")[0]));
    catBox.append(d);
  }
  // vector contours & 3D buildings
  const dv = el("details", { open: true }, el("summary", "Vector & 3D"));
  dv.append(catRow("vec:contours", "Contours (3DEP vector)", "10 m lines from zoom 13, 50 m from zoom 10"));
  dv.append(catRow("vec:buildings", "3D Buildings (OSM extrusions)", "Extruded building footprints from zoom 13"));
  catBox.append(dv);
  // POI by project
  const byP = {};
  for (const l of ctx.catalog.poi) (byP[l.project] ||= []).push(l);
  for (const [p, ls] of Object.entries(byP).sort()) {
    const d = el("details", { open: p !== "spectranode" }, el("summary", `${PROJECT_NAMES[p] || p}`, el("small", ` ${ls.length} layers`)));
    for (const l of ls.sort((a, b) => a.name.localeCompare(b.name)))
      d.append(catRow("poi:" + l.id, l.name, `${(l.count ?? 0).toLocaleString()} ${l.kind === "live" ? "live " : ""}features`, el("span.swatch", { style: { background: colorOf(l) } })));
    catBox.append(d);
  }
  applyFilter();
}

function applyFilter() {
  const t = filterIn.value.trim().toLowerCase();
  for (const r of $$(".cat-row", catBox)) r.hidden = !!t && !r.dataset.text.includes(t);
  for (const d of $$("details", catBox)) {
    const any = $$(".cat-row", d).some((r) => !r.hidden);
    d.hidden = !any;
    if (t && any) d.open = true;
  }
}

function render(node) {
  root = node;
  stackUl = el("ul.stack", { "aria-label": "Layers on the map" });
  terrainBox = el("div");
  filterIn = el("input", { type: "search", placeholder: "Filter layers", "aria-label": "Filter layers", oninput: applyFilter, style: { width: "100%" } });
  catBox = el("div.catalog");
  node.append(el("h3", "On the map"), stackUl, el("h3", "Terrain"), terrainBox, el("h3", "Add layers"), filterIn, catBox);
  drawStack(); drawTerrain(); drawCatalog();
}

export function install(registerPane) {
  registerPane({ id: "layers", label: "Layers", icon: "layers", render, onShow: () => { drawStack(); drawCatalog(); } });
  on("overlays", (_, why) => { if (!root) return; if (why !== "opacity") drawStack(); for (const r of $$(".cat-row", catBox)) { const cb = r.querySelector("input"); if (cb) cb.checked = state.overlays.some((o) => o.id === r.dataset.id); } });
  on("terrain", () => { if (root) drawTerrain(); });
  on("hillshade", () => { if (root) drawTerrain(); });
  on("settings", (k) => { if (root && k === "sunHillshade") drawTerrain(); });
  on("catalog", () => { if (root) drawCatalog(); });
  on("poiLayers", () => { if (root) drawCatalog(); });
  on("poiData", () => { if (root) drawStack(); });
  on("zoomRange", () => { if (root) { drawStack(); for (const r of $$(".cat-row", catBox)) { const h = zoomHint(r.dataset.id); r.classList.toggle("out-of-range", !!h); } } });
}

// ---------- info sheet ----------
export async function openInfo(id) {
  const isPoi = id.startsWith("poi:");
  const l = isPoi ? poiLayer(id.slice(4)) : raster(id);
  openRight({
    key: "info:" + id, title: layerName(id), snap: "half",
    render: (b) => {
      if (!l) { b.append(el("p", id.startsWith("vec:") ? "Contour lines built from USGS 3DEP 1/3 arc-second elevation. Public domain (USGS)." : "No details for this layer.")); return; }
      b.append(el("p", l.description || ""));
      const kv = el("div.kv.info");
      const row = (k, v) => { if (v != null && v !== "") kv.append(el("span", k), el("span", { "data-info": k.toLowerCase() }, v)); };
      row("Attribution", l.attribution);
      row("Licence", l.license || l.legend?.licence);
      row("Policy", l.policy);
      if (!isPoi) {
        row("Zoom range", `${l.minzoom} to ${l.maxzoom}${l.overzoom ? ` (enlarged to ${l.maxzoom + l.overzoom})` : ""}`);
        row("Group", GROUP_NAMES[l.group] || l.group);
        const a = l.archive;
        row("Stored here", a?.tiles ? `${a.tiles.toLocaleString()} tiles, ${fmtBytes(a.bytes)}` : "Fetched and cached when viewed");
        const f = l.freshness || {};
        if (f.latest_frame) row("Latest frame", f.latest_frame);
        if (f.frames_kept) row("Frames kept", `${f.frames_kept} (every ${Math.round(f.frame_step_s / 60)} min)`);
        if (f.cycle_start) row("Chart cycle", `${f.cycle_start} to ${f.cycle_next}`);
        if (f.cycle_next) {
          const exp = Date.parse(f.cycle_next + "T09:01:00Z");
          const days = Math.ceil((exp - Date.now()) / 86400000);
          row("Expires", `${new Date(exp).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })} (${days >= 0 ? `in ${days} days` : "expired"})`);
        }
        if (f.paused_until) row("Paused until", f.paused_until);
        row("Cache", f.cache);
        row("Can be saved offline", f.seedable === false ? "No" : "Yes");
      } else {
        row("Project", PROJECT_NAMES[l.project] || l.project);
        row("Features", (l.count ?? 0).toLocaleString());
        row("Kind", l.kind === "live" ? "Live (updates stream in)" : "Static");
        row("Updated", l.updated ? `${new Date(l.updated).toLocaleString()} (${ago(Date.parse(l.updated))})` : "");
        row("Source", l.source);
      }
      b.append(kv);
      const acts = el("div.actions");
      const on = state.overlays.some((o) => o.id === id);
      acts.append(el("button", { type: "button", onclick: () => { toggleOverlay(id, !on); openInfo(id); } }, on ? "Remove from map" : "Add to map"));
      acts.append(el("button", { type: "button", onclick: () => openLegendFor(id) }, "Legend"));
      if (!isPoi && l.freshness?.seedable !== false) acts.append(el("button", { type: "button", onclick: () => import("../tools/offline.js").then((x) => x.open({ layers: [id] })) }, "Save this area offline"));
      else if (!isPoi) acts.append(el("small", "This layer cannot be saved offline: " + (l.policy || "the source does not allow it.")));
      b.append(acts);
      if (!isPoi) api(`/tiles/${id}.json`).then((tj) => { if (tj.bounds) row("Bounds", tj.bounds.map((v) => (+v).toFixed(2)).join(", ")); }).catch(() => {});
    },
  });
}

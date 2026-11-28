// atlas viewer boot: catalogue, map, modules, URL state. Kept small; the
// work lives in core/, map/, ui/, time/, tools/, places/.

import { state, ctx, set, patch, on, emit } from "./core/state.js";
import { $, el, icon, isPhone } from "./core/util.js";
import * as keys from "./core/keys.js";
import * as url from "./core/urlstate.js";
import { api, whoami, getKey, testHooks as apiHooks } from "./core/api.js";
import { loadCatalog, loadPoiLayers, raster } from "./core/catalog.js";
import * as theme from "./ui/theme.js";
import { toast, banner } from "./ui/toast.js";
import * as panels from "./ui/panels.js";
import { createMap, setBasemap, applyTerrain, applyProjection } from "./map/map.js";
import { startFPS } from "./core/gpu.js";
import * as layers from "./map/layers.js";
import * as account from "./core/account.js";
import * as poi from "./map/poi.js";
import * as vector from "./map/vector.js";
import * as nav from "./map/nav.js";
import * as basemaps from "./map/basemaps.js";
import * as status from "./ui/status.js";
import * as search from "./ui/search.js";
import * as card from "./ui/card.js";
import * as ctxmenu from "./ui/context-menu.js";
import * as explain from "./ui/explain.js";
import * as layerList from "./ui/layer-list.js";
import * as legend from "./ui/legend.js";
import * as settings from "./ui/settings.js";
import * as shortcuts from "./ui/shortcuts.js";
import * as chips from "./ui/chips.js";
import * as modes from "./ui/modes.js";
import * as clock from "./time/clock.js";
import * as timeline from "./time/timeline.js";
import * as draw from "./tools/draw.js";
import * as grid from "./map/grid.js";
import * as sky from "./map/sky.js";
import * as compare from "./map/compare.js";
import * as locate from "./ui/locate.js";
import * as places from "./places/store.js";
import * as tours from "./places/tours.js";
import * as route from "./tools/route.js";
import { probe as probeWebGPU } from "./core/webgpu.js";
import * as rfpath from "./tools/rfpath.js";
import * as lookTowards from "./tools/look-towards.js";
import * as journeySim from "./tools/journey-sim.js";
import * as worksheets from "./tools/worksheets.js";
import * as chrome from "./ui/chrome.js";
import * as terrainAnalysis from "./map/terrain-analysis.js";
import * as table from "./ui/table.js";
import { openStorageModal } from "./ui/storage-modal.js";

const HOME = { center: [-98.58, 39.83], zoom: 4, bearing: 0, pitch: 0 };

function lazyPane(id, label, ic, loader, extra = {}) {
  let mod = null;
  const get = () => (mod ? Promise.resolve(mod) : loader().then((m) => (mod = m)));
  panels.registerPane({
    id, label, icon: ic, ...extra,
    render: (n) => { n.append(el("p.empty", "Loading...")); get().then((m) => { n.innerHTML = ""; m.pane.render(n); m.pane.onShow?.(n); }); },
    onShow: (n) => { if (mod) mod.pane.onShow?.(n); },
    onHide: () => { if (mod) mod.pane.onHide?.(); },
  });
}

function openPropertyPlan() {
  const prop = places.firstProperty();
  if (!prop) { panels.openLeft("places"); return; }
  const st = (prop.property?.structures || []).find((s) => s.category !== "Berm") || (prop.property?.structures || [])[0];
  let center = st?.center;
  if (!center && prop.geometry) {
    const pts = [];
    const rec = (c) => { if (typeof c[0] === "number") pts.push(c); else c.forEach(rec); };
    rec(prop.geometry.coordinates);
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    center = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
  }
  if (center) nav.flyTo({ center, zoom: 18, pitch: 58, bearing: -25 });
  import("./places/property-suite.js").then((m) => m.openPropertySuite(prop.id, "siteplan"));
}

function toolsPane(n) {
  const t = (label, ic, combo, fn, attrs = {}) => el("li", el("button.row-btn", { type: "button", onclick: fn, ...attrs, html: `${icon(ic)}<span>${label}</span><span class="meta">${combo}</span>` }));
  n.append(el("ul.list.tools-list",
    t("Shared Worksheets", "worksheet", "Shift+W", () => { panels.closeLeft(); worksheets.open(); }, { "data-tool": "worksheets" }),
    t("Property Plan (3D site plan)", "area", "", () => { panels.closeLeft(); openPropertyPlan(); }, { "data-tool": "property-plan" }),
    t("Try to view from here / Look towards", "look", "W", () => lookTowards.openPanel(), { "data-tool": "look-towards" }),
    t("Routes (multi-route planner)", "route", "R", () => route.openPanel("routes"), { "data-tool": "route" }),
    t("Driving distance & time bubble", "bubble", "D", () => route.openBubbleFrom(), { "data-tool": "bubble" }),
    t("Measure distance", "ruler", "M", () => import("./tools/measure.js").then((m) => m.start("measure")), { "data-tool": "measure" }),
    t("Measure area", "area", "A", () => import("./tools/measure.js").then((m) => m.start("area")), { "data-tool": "area" }),
    t("Draw property parcel boundary", "area", "", () => { panels.openLeft("places"); import("./places/panel.js").then((p) => p.startPropertyParcel()); }, { "data-tool": "property-parcel" }),
    t("Elevation profile", "profile", "E", () => import("./tools/profile.js").then((m) => m.start()), { "data-tool": "profile" }),
    t("Radio path profile", "rf", "Shift+R", () => import("./tools/rfpath.js").then((m) => m.start()), { "data-tool": "rfpath" }),
    t("Viewshed and coverage", "viewshed", "V", () => import("./tools/viewshed.js").then((m) => m.open()), { "data-tool": "viewshed" }),
    t("360° Horizon panorama & peaks", "sky", "H", () => import("./tools/horizon.js").then((m) => m.open(ctx.map.getCenter().toArray())), { "data-tool": "horizon" }),
    t("Feature table & property filter", "layers", "Shift+T", () => table.openTable(), { "data-tool": "table" }),
    t("Live satellites & pass predictor", "sky", "Shift+S", () => { patch("sky", { sats: true }); panels.openLeft("sky"); }, { "data-tool": "sats" }),
    t("Compare (swipe)", "compare", "C", () => compare.startCompare(), { "data-tool": "compare" }),
    t("Coordinate grid", "grid", "G", () => grid.cycleGrid(), { "data-tool": "grid" }),
    t("What's here? (map centre)", "info", "I", () => card.select(card.whatsHereSel(ctx.map.getCenter().toArray())), { "data-tool": "whatshere" }),
    t("Tile & storage breakdown", "db", "", () => openStorageModal(), { "data-tool": "storage" }),
    t("Aviation charts", "fly", "", () => modes.openAviation(), { "data-tool": "aviation" }),
    t("Share this view", "share", "", () => import("./tools/print.js").then((m) => m.openShare()), { "data-tool": "share" }),
    t("Save image or print", "image", "", () => import("./tools/print.js").then((m) => m.openExport()), { "data-tool": "export" }),
  ));
  n.append(el("h3", "Presets"));
  const ul = el("ul.list");
  for (const p of modes.PRESETS) ul.append(el("li", el("button.row-btn", { type: "button", onclick: () => modes.applyPreset(p) }, el("span", p.name), el("span.meta", keys.pretty(p.key)))));
  n.append(ul);
}

function registerPanes() {
  chips.install(panels.registerPane);
  layerList.install(panels.registerPane);
  legend.install(panels.registerPane);
  panels.registerPane({ id: "basemaps", label: "Basemaps", icon: "basemap", render: basemaps.renderGallery, onShow: basemaps.renderGallery });
  lazyPane("places", "My Places", "places", () => import("./places/panel.js"));
  panels.registerPane({ id: "tools", label: "Measure and tools", icon: "tools", render: toolsPane });
  panels.registerPane({ id: "worksheets", label: "Worksheets (Shared Lists)", icon: "worksheet", render: (n) => n.append(el("p.empty", "Opening shared worksheet...")), onShow: () => { panels.closeLeft(); worksheets.open(); } });
  panels.registerPane({ id: "time", label: "Time", icon: "time", render: (n) => n.append(el("p", "The timeline is in the bottom dock.")), onShow: () => { panels.closeLeft(); timeline.toggleTimeline(); } });
  lazyPane("sky", "Sky", "sky", () => import("./map/sky.js"));
  lazyPane("offline", "Offline areas", "offline", () => import("./tools/offline.js"));
  account.registerAccountPane(panels.registerPane);
  settings.install(panels.registerPane);
  panels.buildRail(["results", "layers", "legend", "basemaps", "places", "worksheets", "tools", "time", "sky", "offline", "|", "account", "settings"], ["results", "layers", "places", "worksheets", "account"]);
  const rail = $("#rail");
  if (rail && !$("#btnProperty")) {
    const b = el("button#btnProperty", {
      type: "button",
      "aria-label": "Property Plan (3D site plan)",
      title: "Property Plan (3D site plan, buildings & builder package)",
      html: icon("area"),
    });
    b.onclick = openPropertyPlan;
    rail.insertBefore(b, rail.firstChild);
  }
}

function bindKeys() {
  const K = keys.bind;
  K("L", "Panels", "Panel: Layers", () => panels.toggleLeft("layers"));
  K("Shift+L", "Panels", "Panel: Legend", () => panels.toggleLeft("legend"));
  K("B", "Panels", "Panel: Basemaps", () => panels.toggleLeft("basemaps"));
  K("P", "Panels", "Panel: My Places", () => panels.toggleLeft("places"));
  K("O", "Panels", "Panel: Offline areas", () => panels.toggleLeft("offline"));
  K("K", "Panels", "Panel: Sky", () => panels.toggleLeft("sky"));
  K(",", "Panels", "Panel: Settings", () => panels.toggleLeft("settings"), { when: () => !timeline.timelineVisible() });
  K("M", "Tools", "Measure distance", () => import("./tools/measure.js").then((m) => m.start("measure")));
  K("R", "Tools", "Routes (multi-route planner)", () => route.openPanel("routes"));
  K("D", "Tools", "Driving distance & time bubble", () => route.openBubbleFrom());
  K("W", "Tools", "Try to view from here / Look towards", () => lookTowards.openPanel());
  K("Shift+W", "Tools", "Shared Worksheets", () => worksheets.open());
  K("A", "Tools", "Measure area", () => import("./tools/measure.js").then((m) => m.start("area")));
  K("E", "Tools", "Elevation profile", () => import("./tools/profile.js").then((m) => m.start()));
  K("V", "Tools", "Viewshed", () => import("./tools/viewshed.js").then((m) => m.open()));
  K("H", "Tools", "360° Horizon panorama & peak finder", () => import("./tools/horizon.js").then((m) => m.open(ctx.map.getCenter().toArray())));
  K("Shift+T", "Tools", "Feature table & property filter", () => table.openTable());
  K("Shift+S", "Tools", "Live satellites & pass predictor", () => { patch("sky", { sats: true }); panels.openLeft("sky"); });
  K("Shift+R", "Tools", "Radio path profile", () => import("./tools/rfpath.js").then((m) => m.start()));
  K("I", "Tools", "What's here at the cursor", () => {
    const c = window.__atlasCursor || ctx.map.getCenter().toArray();
    card.select(card.whatsHereSel(c));
  });
  K("T", "Time", "Show or hide the timeline", () => timeline.toggleTimeline());
  K("Space", "Time", "Play or pause (the tour if one is playing)", () => {
    if (tours.tourState().playing) return tours.pauseTour();
    if (!clock.timeLayers().length && !timeline.timelineVisible()) return false;
    clock.togglePlay();
  });
  K(",", "Time", "Previous frame", () => clock.stepFrame(-1) || clock.stepDay(-1), { when: () => timeline.timelineVisible(), repeat: true });
  K(".", "Time", "Next frame", () => clock.stepFrame(1) || clock.stepDay(1), { when: () => timeline.timelineVisible(), repeat: true });
  K("Shift+,", "Time", "Previous day", () => timeline.gibsStep(-1), { repeat: true });
  K("Shift+.", "Time", "Next day", () => timeline.gibsStep(1), { repeat: true });
  K("End", "Time", "Back to live", () => clock.goLive());
  for (let i = 1; i <= 9; i++) K(`Alt+${i}`, "Places", i === 1 ? "Bookmarks 1 to 9" : `Bookmark ${i}`, () => tours.applyBookmark(i - 1), { hidden: i > 1 });
  K("S", "Places", "Save the selection to My Places", () => {
    const s = card.parseSel(state.sel);
    if (!s) { toast("Select something first, then press S to save it."); return; }
    const ll = s.lnglat || ctx.map.getCenter().toArray();
    const title = document.getElementById("rightTitle").textContent;
    places.addPlacemark({ name: title === "What's here?" ? "Dropped pin" : title, lnglat: s.kind === "pt" ? s.lnglat : ll });
    toast("Saved to My Places.");
  });
  // Esc: close the tool first (draw.js), then menus, then panels
  K("Escape", "Panels", "Close menus and panels", () => {
    if (ctxmenu.hide()) return;
    if (panels.closeModal()) return;
    if (shortcuts.closeMenu()) return;
    if (document.querySelector(".menu-pop")) { document.querySelector(".menu-pop").remove(); return; }
    if (state.cmp && compare.stopCompare()) return;
    if (panels.closeRight()) return;
    if (panels.closeLeft()) return;
    if (worksheets.close()) return;
    return false;
  }, { allowInInput: true });
}

function onMapClick(e) {
  if (worksheets.handleMapClick(e)) return;
  if (state.tool || draw.active()) return;
  if (ctxmenu.isOpen()) return;
  if (lookTowards.handleMapClick(e)) return;
  if (route.handleMapClick(e)) return;
  if (rfpath.handleMapClick(e)) return;
  const hit = card.identifyAt(e.point);
  if (!hit && panels.rightKey() === "sel") panels.closeRight();
}

function applyFromUrl(u, boot = false) {
  url.suspend(() => {
    if (u.basemap && u.basemap !== state.basemap) { if (boot) state.basemap = u.basemap; else setBasemap(u.basemap, { detail: "fromUrl" }); }
    if (u.overlays) set("overlays", u.overlays.filter((o) => !o.id.startsWith("vs:")), "fromUrl");
    if (u.clock) patch("clock", { live: false, t: u.clock }, "fromUrl");
    else if (!boot) patch("clock", { live: true }, "fromUrl");
    if (u.terrain) { patch("terrain", { on: true, exag: u.terrain, touched: true }, "fromUrl"); if (!boot) applyTerrain(); }
    else if (!boot && state.terrain.on) { patch("terrain", { on: false }, "fromUrl"); applyTerrain(); }
    if (u.globe != null && u.globe !== state.globe) { set("globe", u.globe, "fromUrl"); if (!boot) applyProjection(); }
    if (u.labels) patch("labels", u.labels, "fromUrl");
    if (u.grid !== undefined && !boot) grid.setGrid(u.grid);
    if (u.sun) patch("sky", { terminator: true }, "fromUrl");
  });
  if (!boot) {
    if (u.camera) ctx.map.jumpTo(u.camera);
    if (u.sel && u.sel !== state.sel) card.select(u.sel, { fromUrl: true });
    else if (!u.sel && state.sel) { card.deselect("back"); panels.closeRight("back"); }
    if (!u.tool && draw.active()) draw.cancel();
    if (u.cmp && !state.cmp) compare.startCompare(u.cmp.layer, u.cmp.mode, u.cmp.pos);
    else if (!u.cmp && state.cmp) compare.stopCompare();
  }
}

async function startToolFromUrl(t) {
  if (!t?.id) return;
  const coords = t.data ? url.decodePolyline(t.data) : [];
  if (t.id === "measure" || t.id === "area") (await import("./tools/measure.js")).start(t.id, coords);
  else if (t.id === "profile") (await import("./tools/profile.js")).start(coords);
  else if (t.id === "rfpath") (await import("./tools/rfpath.js")).start(coords[0], coords[1]);
  else if (t.id === "viewshed") (await import("./tools/viewshed.js")).open(coords[0]);
  else if (t.id === "horizon") (await import("./tools/horizon.js")).open(coords[0]);
  else if (t.id === "look") lookTowards.openPanel();
  else if (t.id === "worksheets") worksheets.open(t.data || "");
}

const T0 = performance.now();
const mark = (k) => { (window.__atlasTimings ||= {})[k] = Math.round(performance.now() - T0); };
async function boot() {
  mark("boot");
  theme.install();
  probeWebGPU();
  const u = url.decode();
  applyFromUrl(u, true);
  panels.install();
  keys.install();
  explain.install();
  let cat;
  try { cat = await loadCatalog(); }
  catch (e) {
    banner("boot", "The atlas server is not answering. The map will appear when it is back.", { danger: true });
    setTimeout(() => location.reload(), 15000);
    return;
  }
  mark("catalog");
  const poiReady = loadPoiLayers();
  // a skin theme picks its matching style when no basemap was asked for
  if (!u.basemap && state.settings.theme.startsWith("skin-") && cat.themes.some((t) => t.id === state.settings.theme)) state.basemap = "style:" + state.settings.theme;
  const hadBootCamera = Boolean(u.camera);
  const map = createMap(u.camera || HOME);
  startFPS(map);
  mark("map");
  map.once("render", () => mark("firstRender"));
  map.once("load", () => mark("load"));
  if (window.__atlasTest) window.atlas = { map, state, ctx, modules: { layers, poi, clock, timeline, card, search, draw, grid, sky, compare, places, tours, modes, route, url, keys, panels, status, api: { testHooks: apiHooks } } };
  layers.install();
  poi.install();
  vector.install();
  nav.install();
  basemaps.install();
  status.install();
  search.install();
  card.install();
  ctxmenu.install();
  shortcuts.install();
  modes.install();
  clock.install();
  timeline.install();
  draw.install();
  grid.install();
  sky.install();
  compare.install();
  locate.install({ hadBootCamera });
  places.install();
  account.installAccount();
  route.install();
  lookTowards.install();
  journeySim.install();
  worksheets.install();
  chrome.install();
  terrainAnalysis.install();
  table.install();
  const btnRoute = $("#btnRoute");
  if (btnRoute) btnRoute.onclick = () => route.openPanel();
  const btnLook = $("#btnLook");
  if (btnLook) btnLook.onclick = () => lookTowards.openPanel();
  registerPanes();
  bindKeys();
  map.on("click", onMapClick);
  map.on("mousemove", (e) => { window.__atlasCursor = [e.lngLat.lng, e.lngLat.lat]; });
  map.on("moveend", () => url.cameraMoved());
  url.install((nu) => { if (panels.handlePopForSheet()) return; applyFromUrl(nu); });
  on("rightPanel", (k) => { if (!k && state.sel && !isPhone()) card.deselect("closed"); });
  // drag-and-drop import anywhere on the page
  const dz = $("#dropzone");
  let depth = 0;
  window.addEventListener("dragenter", (e) => { if (e.dataTransfer?.types?.includes("Files")) { depth++; dz.hidden = false; } });
  window.addEventListener("dragleave", () => { depth = Math.max(0, depth - 1); if (!depth) dz.hidden = true; });
  window.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
  window.addEventListener("drop", async (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault(); depth = 0; dz.hidden = true;
    const m = await import("./places/panel.js");
    for (const f of e.dataTransfer.files) await m.importOne(f);
  });
  mark("modules");
  await poiReady;
  mark("poi");
  layers.sync(map);
  map.once("style.load", () => {});
  const afterFirstStyle = () => {
    if (u.grid) grid.setGrid(u.grid);
    if (u.sel) card.select(u.sel, { fromUrl: true });
    if (u.tool) startToolFromUrl(u.tool);
    else {
      const wsQ = new URLSearchParams(location.search).get("worksheet");
      if (wsQ) worksheets.open(wsQ);
    }
    if (u.cmp) compare.startCompare(u.cmp.layer, u.cmp.mode, u.cmp.pos);
    clock.applyFrames();
    url.write(false);
  };
  if (map.getLayer("a-ovl")) afterFirstStyle(); else { const off = on("style", () => { off(); afterFirstStyle(); }); }
  // key banner: one banner when a stored key is refused
  if (getKey()) {
    const w = await whoami(true);
    set("whoami", w);
    if (w.error) banner("key", "The saved key was not accepted. Reading still works without one; check Settings.", { danger: true, action: { label: "Settings", fn: () => panels.openLeft("settings") } });
  } else set("whoami", await whoami());
  mark("ready");
  window.__atlasReady = true;
  emit("ready");
}

boot().catch((e) => { console.error(e); banner("boot", "Atlas could not start: " + e.message, { danger: true }); });

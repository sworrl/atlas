// Presets (1-6), aviation chart mode with cycle dates, and the NOAA alert
// banner when an alert covers the view centre or my location.

import { state, ctx, set, on, patch } from "../core/state.js";
import { el, $, pointInGeometry, debounce } from "../core/util.js";
import { raster, poiLayer } from "../core/catalog.js";
import { setBasemap } from "../map/map.js";
import { addOverlay, removeOverlay, overlay } from "../map/layers.js";
import { features } from "../map/poi.js";
import { bind } from "../core/keys.js";
import { banner, toast } from "./toast.js";
import { openRight, closeRight, rightKey } from "./panels.js";
import { showTimeline } from "../time/timeline.js";
import { select } from "./card.js";

const has = (id) => (id.startsWith("poi:") ? !!poiLayer(id.slice(4)) : !!raster(id));

export const PRESETS = [
  { key: "1", name: "Weather now", basemap: "esri-clarity", layers: ["goes-east-geocolor", "radar", "poi:noaa.alerts"], timeline: true },
  { key: "2", name: "Flood", basemap: "style:light", layers: ["fema-flood", "usgs-hydro", "poi:open.usgs-gauges", "poi:noaa.alerts", "radar"] },
  { key: "Shift+3", name: "Aviation", basemap: "style:aviation", layers: ["faa-vfr-sectional"], aviation: true },
  { key: "4", name: "Radio", basemap: "style:radio", layers: ["radio-nwr-coverage", "poi:open.fcc-asr", "poi:spectranode.nwr"] },
  { key: "5", name: "Backcountry", basemap: "usgs-topo", layers: ["usfs-roads", "usfs-trails", "poi:open.usfs-recreation", "poi:open.blm-recreation", "poi:wandermage.water-fill"], terrain: true },
  { key: "6", name: "Dark skies", basemap: "style:dark", layers: ["gibs-black-marble"], sky: { terminator: true, lights: true, stars: true } },
];

export function applyPreset(p) {
  const keep = state.overlays.filter((o) => o.id.startsWith("vs:"));
  const list = p.layers.filter(has).map((id) => ({ id, opacity: id.startsWith("poi:") ? 1 : raster(id)?.opacity ?? 0.85, visible: true }));
  // POI first (top), then rasters in the order given (first = top)
  list.sort((a, b) => (b.id.startsWith("poi:") ? 1 : 0) - (a.id.startsWith("poi:") ? 1 : 0));
  set("overlays", [...list, ...keep]);
  if (p.basemap && (p.basemap.startsWith("style:") ? ctx.catalog.themes.some((t) => "style:" + t.id === p.basemap) : raster(p.basemap))) setBasemap(p.basemap);
  if (p.sky) patch("sky", p.sky);
  if (p.terrain) import("../map/map.js").then((m) => m.setTerrain(true));
  if (p.timeline) showTimeline();
  if (p.aviation) openAviation();
  toast(`${p.name}: ${list.length} layers on.`);
}

// ---------- aviation ----------
const CHARTS = [["faa-vfr-sectional", "VFR sectional"], ["faa-vfr-terminal", "VFR terminal"], ["faa-ifr-low", "IFR low"], ["faa-ifr-high", "IFR high"]];
export const testHooks = { cycleNext: null };

export function cycleInfo(id) {
  const f = raster(id)?.freshness || {};
  const next = testHooks.cycleNext || f.cycle_next;
  if (!next) return null;
  const exp = Date.parse(next + "T09:01:00Z");
  const days = Math.ceil((exp - Date.now()) / 86400000);
  const date = new Date(exp).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  return { exp, days, date, expired: days < 0, start: f.cycle_start };
}

export function openAviation() {
  const cur = CHARTS.find(([id]) => overlay(id))?.[0] || "faa-vfr-sectional";
  const b = openRight({ key: "aviation", title: "Aviation charts", snap: "peek", render: () => {} });
  const seg = el("div.seg", { role: "group", "aria-label": "Chart" },
    ...CHARTS.filter(([id]) => raster(id)).map(([id, t]) => el("button", { type: "button", "data-chart": id, "aria-pressed": id === cur ? "true" : "false", onclick: () => setChart(id) }, t)));
  const pill = el("div.cycle");
  b.append(seg, pill, el("p", el("small", "FAA charts on a 56-day cycle, refreshed automatically when a new cycle starts. Not for navigation.")));
  const draw = (id) => {
    const c = cycleInfo(id);
    pill.innerHTML = "";
    if (!c) return;
    pill.append(el("p", el("span", { class: c.expired ? "pill warn" : "pill", "data-cycle": c.date }, c.expired ? `Expired ${c.date}. Do not use for flight planning.` : `Valid until ${c.date}, expires in ${c.days} day${c.days === 1 ? "" : "s"}`)));
    if (c.expired) pill.append(el("p.note.cycle-warning", { role: "alert" }, "This chart cycle has expired. The server fetches the new cycle when it is published."));
    const l = raster(id);
    if (ctx.map.getZoom() < l.minzoom) pill.append(el("p", el("button.link", { type: "button", onclick: () => ctx.map.easeTo({ zoom: l.minzoom + 0.2 }) }, `Charts show from zoom ${l.minzoom}. Zoom in`)));
  };
  const setChart = (id) => {
    for (const [cid] of CHARTS) if (cid !== id && overlay(cid)) removeOverlay(cid);
    addOverlay(id);
    for (const btn of seg.children) btn.setAttribute("aria-pressed", btn.dataset.chart === id ? "true" : "false");
    const style = id.startsWith("faa-ifr") ? "style:aviation-ifr" : "style:aviation";
    if (ctx.catalog.themes.some((t) => "style:" + t.id === style) && state.basemap !== style) setBasemap(style);
    draw(id);
  };
  setChart(cur);
}

// ---------- NOAA alerts banner ----------
const checkAlerts = debounce(() => {
  if (!overlay("poi:noaa.alerts")) { banner("alert", null); return; }
  const c = ctx.map.getCenter();
  const pts = [[c.lng, c.lat, "the map centre"]];
  const me = window.__atlasLocation?.lnglat;
  if (me) pts.push([me[0], me[1], "your location"]);
  for (const [lon, lat, where] of pts) {
    const hit = features("noaa.alerts").find((f) => pointInGeometry([lon, lat], f.geometry));
    if (hit) {
      const p = hit.properties || {};
      banner("alert", `${p.event || "Weather alert"} covers ${where}${p.expires ? `, until ${new Date(p.expires).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}` : ""}.`, {
        danger: /Warning/.test(p.event || ""), action: { label: "Read it", fn: () => select(`poi:noaa.alerts:${p._fid}`) } });
      return;
    }
  }
  banner("alert", null);
}, 400);

export function install() {
  for (const p of PRESETS) bind(p.key, "Places", `Preset: ${p.name}`, () => applyPreset(p));
  on("poiData", (id) => { if (id === "noaa.alerts") checkAlerts(); });
  on("overlays", checkAlerts);
  ctx.map.on("moveend", checkAlerts);
}

// Category chips under the search box. Each turns on its POI layer and lists
// what is in view, nearest first, with "Search this area" after a pan.
// Chips are built from /api/poi/layers: missing layers get no chip.

import { state, ctx, on } from "../core/state.js";
import { api } from "../core/api.js";
import { el, $, icon, haversine, bearing as brg } from "../core/util.js";
import { fmtDist, compassPoint } from "../core/units.js";
import { poiLayer } from "../core/catalog.js";
import { colorOf } from "../map/poi.js";
import { addOverlay, overlay } from "../map/layers.js";
import { openLeft, leftOpen } from "./panels.js";
import { select, centroid } from "./card.js";

const CHIPS = [
  ["Campgrounds", ["wandermage.campgrounds"]], ["RV parks", ["wandermage.rv-parks"]], ["Gas", ["wandermage.gas-stations", "wandermage.truck-stops"]],
  ["Hospitals", ["scrubstr.hospitals"]], ["Clinics", ["wandermage.clinics"]], ["Pharmacies", ["wandermage.pharmacies"]],
  ["Schools", ["wandermage.schools"]], ["Fire stations", ["wandermage.fire-stations"]], ["Police", ["wandermage.police"]], ["EMS", ["wandermage.emergency-medical"]],
  ["Water", ["wandermage.water-fill"]], ["Dump stations", ["wandermage.dump-stations"]], ["Rest areas", ["wandermage.rest-areas"]],
  ["Trailheads", ["open.trailheads", "wandermage.trailheads", "open.usfs-trailheads"]], ["Towers", ["open.fcc-asr"]], ["River gauges", ["open.usgs-gauges"]],
  ["Alerts", ["noaa.alerts"]], ["Propane", ["wandermage.propane"]], ["Parks", ["wandermage.state-parks", "open.nps-units"]],
];

let active = null, searchedAt = null, root = null;
export const lastList = { rows: [] };

function build() {
  const host = $("#poiRail");
  if (!host) return;
  host.innerHTML = "";
  for (const [label, ids] of CHIPS) {
    const id = ids.find((x) => poiLayer(x));
    if (!id) continue;
    host.append(el("button.chip", { type: "button", "data-layer": id, "aria-pressed": active === id ? "true" : "false", onclick: () => toggle(id, label) },
      el("span.dot", { style: { background: colorOf(poiLayer(id)) } }), label));
  }
}

async function toggle(id, label) {
  if (active === id) { active = null; build(); return; }
  active = id;
  build();
  addOverlay("poi:" + id);
  openLeft("results");
  await list(id, label);
}

async function list(id, label) {
  const map = ctx.map;
  const b = map.getBounds();
  const c = map.getCenter();
  searchedAt = [c.lng, c.lat];
  const bbox = [Math.max(-180, b.getWest()), Math.max(-90, b.getSouth()), Math.min(180, b.getEast()), Math.min(90, b.getNorth())].map((v) => v.toFixed(4)).join(",");
  root.innerHTML = "";
  root.append(el("p.empty", "Looking in this area..."));
  try {
    const fc = await api(`/api/poi/layers/${encodeURIComponent(id)}/features?bbox=${bbox}&limit=2000`, { owner: "chiplist" });
    const rows = (fc.features || []).map((f) => {
      const ll = centroid(f.geometry);
      return { f, ll, d: ll ? haversine([c.lng, c.lat], ll) : Infinity };
    }).sort((a, b2) => a.d - b2.d).slice(0, 50);
    lastList.rows = rows;
    root.innerHTML = "";
    root.append(el("h3", `${label || poiLayer(id)?.name}: ${rows.length ? `${rows.length} nearest in view` : "none in view"}`));
    const more = el("div.search-area", { hidden: true }, el("button.btn", { type: "button", "data-act": "search-area", onclick: () => list(id, label) }, "Search this area"));
    root.append(more);
    const ul = el("ul.list.results");
    for (const r of rows) {
      const p = r.f.properties || {};
      const fid = String(r.f.id ?? p._id ?? p.id);
      ul.append(el("li", el("button.row-btn", { type: "button", "data-dist": r.d, onclick: () => { map.easeTo({ center: r.ll, zoom: Math.max(map.getZoom(), 14) }); select(`poi:${id}:${fid}`); } },
        el("span", p.name || p.headline || p.event || fid), el("span.meta", `${fmtDist(r.d)} ${compassPoint(brg([c.lng, c.lat], r.ll))}`))));
    }
    if (!rows.length) root.append(el("p.empty", "Nothing of this kind in view. Zoom out or move the map, then search this area."));
    root.append(ul);
  } catch (e) { if (e.name !== "AbortError") { root.innerHTML = ""; root.append(el("p.err", e.message)); } }
}

function checkMoved() {
  if (!active || !searchedAt || !root) return;
  const c = ctx.map.getCenter();
  const moved = haversine(searchedAt, [c.lng, c.lat]);
  const b = ctx.map.getBounds();
  const w = haversine([b.getWest(), c.lat], [b.getEast(), c.lat]);
  const box = root.querySelector(".search-area");
  if (box) box.hidden = moved < Math.min(5000, w * 0.15);
}

export function install(registerPane) {
  registerPane({ id: "results", label: "Search results", icon: "search", render: (n) => { root = n; n.append(el("p.empty", "Search, or pick a POI category from the left rail, to see results here.")); } });
  on("poiLayers", build);
  on("overlays", () => { if (active && !overlay("poi:" + active)) { active = null; build(); } });
  ctx.map.on("moveend", checkMoved);

  // POI categories live on the left rail as a flyout, not in the top bar.
  const rail = $("#rail");
  const ensureFlyout = () => {
    if ($("#poiRail")) return $("#poiRail");
    const f = el("div#poiRail", { hidden: true, role: "toolbar", "aria-label": "POI categories" });
    document.body.append(f);
    return f;
  };
  const setOpen = (open) => {
    const f = ensureFlyout();
    f.hidden = !open;
    $("#poiBtn")?.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) build();
  };
  const addButton = () => {
    ensureFlyout();
    if (!rail || $("#poiBtn")) return;
    const btn = el("button#poiBtn", {
      type: "button",
      "aria-label": "POI categories",
      "aria-expanded": "false",
      title: "POI categories",
      html: icon("grid"),
    });
    btn.onclick = (e) => { e.stopPropagation(); setOpen($("#poiRail")?.hidden !== false); };
    rail.insertBefore(btn, rail.firstChild);
  };
  // panels.buildRail() clears #rail during boot; add the button after it.
  setTimeout(addButton, 0);
  on("ready", addButton);
  document.addEventListener("click", (e) => {
    const f = $("#poiRail");
    if (!f || f.hidden) return;
    if (f.contains(e.target) || e.target.closest?.("#poiBtn")) return;
    setOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#poiRail") && !$("#poiRail").hidden) { setOpen(false); e.stopPropagation(); }
  });
  ctx.map.on("movestart", () => setOpen(false));
  build();
}

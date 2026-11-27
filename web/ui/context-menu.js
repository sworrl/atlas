// Right-click / long-press menu — compact card layout. The main card groups the
// common actions; Clear opens a second card so destructive actions never bloat
// the main menu.

import { state, ctx } from "../core/state.js";
import { el, esc, copyText, $ } from "../core/util.js";
import { format } from "../core/coords.js";
import { toast } from "./toast.js";
import { select, whatsHereSel } from "./card.js";

let open = null;
let lnglatRef = null;

const GROUPS = [
  { title: "Explore", items: [
    ["whatshere", "What's here", "info"],
    ["look-towards", "Look toward", "look"],
    ["look-from", "View from here", "look"],
    ["horizon", "Horizon", "sky"],
    ["viewshed", "Viewshed", "viewshed"],
    ["sky", "Sky", "sky"],
  ] },
  { title: "Go", items: [
    ["route-to", "Routes here", "route"],
    ["route-from", "Routes from", "route"],
    ["bubble", "Driving bubble", "bubble"],
    ["centre", "Center here", "locate"],
  ] },
  { title: "Measure", items: [
    ["measure", "Measure", "ruler"],
    ["profile", "Elevation", "profile"],
    ["rfpath", "RF path", "rf"],
    ["viewcone", "3D view cone", "viewshed"],
    ["coords", "Copy coords", "copy"],
    ["placemark", "Add pin", "pin"],
  ] },
  { title: "Other", items: [
    ["offline", "Offline area", "offline"],
  ] },
];

const CLEAR_ITEMS = [
  ["clear-route", "Routes & trips", "route"],
  ["clear-viewshed", "Viewsheds", "viewshed"],
  ["clear-viewcone", "3D view cone", "viewshed"],
  ["clear-rf", "Radio path", "rf"],
  ["clear-pois", "POI heatmap", "trash"],
  ["clear-draw", "Drawings & measures", "ruler"],
  ["clear-pins", "Saved pins", "pin"],
  ["clear-all", "All transient overlays", "trash"],
];

function tile(act, label, ic) {
  return el("button.ctx-tile", {
    type: "button", role: "menuitem", "data-act": act,
    html: `<svg class="i"><use href="#i-${ic}"/></svg><span>${esc(label)}</span>`,
    onclick: () => { hide(); run(act, lnglatRef); },
  });
}

function position(m, x, y) {
  const r = m.getBoundingClientRect();
  const w = r.width || 360, h = r.height || 300;
  m.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + "px";
  m.style.top = Math.max(8, Math.min(y, innerHeight - h - 8)) + "px";
}

function showMain(x, y) {
  const m = $("#ctxmenu");
  m.innerHTML = "";
  m.append(el("div.ctx-head",
    el("div", el("div.ctx-kicker", "Point actions"), el("div.ctx-coord", format(lnglatRef[1], lnglatRef[0], state.settings.coordFormat))),
    el("button.ctx-clear-btn", { type: "button", title: "Clear overlays", html: '<svg class="i"><use href="#i-trash"/></svg> Clear', onclick: () => showClear(x, y) }),
  ));
  for (const g of GROUPS) {
    m.append(el("div.ctx-group",
      el("div.ctx-kicker", g.title),
      el("div.ctx-grid", ...g.items.map((it) => tile(...it))),
    ));
  }
  m.hidden = false;
  position(m, x, y);
  m.querySelector("button")?.focus();
}

function showClear(x, y) {
  const m = $("#ctxmenu");
  m.innerHTML = "";
  m.append(el("div.ctx-head",
    el("div", el("div.ctx-kicker", "Clear map"), el("div.ctx-coord", "Removes map overlays only")),
    el("button.ctx-clear-btn", { type: "button", title: "Back", onclick: () => showMain(x, y) }, "← Back"),
  ));
  m.append(el("div.ctx-group",
    el("div.ctx-clear-list", ...CLEAR_ITEMS.map(([act, label, ic]) =>
      el("button.ctx-row" + (act === "clear-all" ? ".danger" : ""), {
        type: "button", role: "menuitem", "data-act": act,
        html: `<svg class="i"><use href="#i-${ic}"/></svg><span>${esc(label)}</span>`,
        onclick: () => { hide(); run(act, lnglatRef); },
      }))),
  ));
  m.hidden = false;
  position(m, x, y);
  m.querySelector("button")?.focus();
}

export async function run(act, lnglat) {
  const map = ctx.map;
  switch (act) {
    case "look-towards": (await import("../tools/look-towards.js")).lookTowardsTarget(lnglat); break;
    case "look-from": (await import("../tools/look-towards.js")).openFromObserver(lnglat); break;
    case "route-to": (await import("../tools/route.js")).routeTo(lnglat); break;
    case "route-from": (await import("../tools/route.js")).routeFrom(lnglat); break;
    case "bubble": (await import("../tools/route.js")).openBubbleFrom(lnglat); break;
    case "coords": { const ok = await copyText(format(lnglat[1], lnglat[0], state.settings.coordFormat)); toast(ok ? "Coordinates copied." : "Could not copy."); break; }
    case "whatshere": select(whatsHereSel(lnglat)); break;
    case "measure": (await import("../tools/measure.js")).start("measure", [lnglat]); break;
    case "profile": (await import("../tools/profile.js")).start([lnglat]); break;
    case "rfpath": (await import("../tools/rfpath.js")).start(lnglat); break;
    case "viewshed": (await import("../tools/viewshed.js")).open(lnglat); break;
    case "viewcone": (await import("../tools/viewcone.js")).open(lnglat); break;
    case "horizon": (await import("../tools/horizon.js")).open(lnglat); break;
    case "placemark": (await import("../places/store.js")).addPlacemark({ name: "Placemark", lnglat }, { edit: true }); break;
    case "offline": (await import("../tools/offline.js")).open({ center: lnglat }); break;
    case "centre": map.easeTo({ center: lnglat }); break;
    case "sky": (await import("../map/sky.js")).openSkyPanel(lnglat); break;
    case "clear-route": (await import("../tools/route.js")).clearAll(); toast("Routes and trip bubbles cleared."); break;
    case "clear-viewshed": (await import("../tools/viewshed.js")).clearAll(); toast("Viewshed overlays cleared."); break;
    case "clear-viewcone": (await import("../tools/viewcone.js")).clearCone(); toast("3D view cone cleared."); break;
    case "clear-rf": (await import("../tools/rfpath.js")).clearPath(); toast("Radio path cleared."); break;
    case "clear-pois": (await import("../map/whats-here-map.js")).clear(); toast("POI heatmap and bubbles cleared."); break;
    case "clear-draw": (await import("../tools/draw.js")).stop("clear"); toast("Drawings and measurements cleared."); break;
    case "clear-pins": {
      const S = await import("../places/store.js");
      const pins = [];
      S.walk((n) => { if (n.type === "placemark") pins.push(n.id); });
      if (!pins.length) { toast("No saved pins to clear."); break; }
      if (confirm(`Delete ${pins.length} saved pin${pins.length === 1 ? "" : "s"}?`)) {
        for (const id of pins) S.remove(id);
        toast(`Cleared ${pins.length} saved pin${pins.length === 1 ? "" : "s"}.`);
      }
      break;
    }
    case "clear-all": {
      (await import("../tools/route.js")).clearAll();
      (await import("../tools/viewshed.js")).clearAll();
      (await import("../tools/viewcone.js")).clearCone();
      (await import("../tools/rfpath.js")).clearPath();
      (await import("../map/whats-here-map.js")).clear();
      (await import("../tools/draw.js")).stop("clear");
      toast("Transient overlays cleared. Saved places and properties were kept.");
      break;
    }
  }
}

export function show(x, y, lnglat) {
  hide();
  lnglatRef = lnglat;
  showMain(x, y);
  open = lnglat;
}

export function hide() {
  const m = $("#ctxmenu");
  if (m.hidden) return false;
  m.hidden = true;
  open = null;
  return true;
}

export function install() {
  const map = ctx.map;
  map.on("contextmenu", (e) => {
    if (state.tool) return; // tools use right-click to remove vertices
    e.preventDefault();
    const r = map.getContainer().getBoundingClientRect();
    show(e.point.x + r.left, e.point.y + r.top, [e.lngLat.lng, e.lngLat.lat]);
  });
  let t = null, start = null;
  const cont = map.getCanvasContainer();
  cont.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1 || state.tool) return;
    const p = e.touches[0];
    start = [p.clientX, p.clientY];
    t = setTimeout(() => {
      const r = map.getContainer().getBoundingClientRect();
      const ll = map.unproject([start[0] - r.left, start[1] - r.top]);
      show(start[0], start[1], [ll.lng, ll.lat]);
      t = null;
    }, 500);
  }, { passive: true });
  const cancel = (e) => {
    if (!t) return;
    if (e.type === "touchmove") { const p = e.touches[0]; if (Math.hypot(p.clientX - start[0], p.clientY - start[1]) < 8) return; }
    clearTimeout(t); t = null;
  };
  cont.addEventListener("touchmove", cancel, { passive: true });
  cont.addEventListener("touchend", cancel);
  document.addEventListener("pointerdown", (e) => { if (!e.target.closest("#ctxmenu")) hide(); });
  $("#ctxmenu").addEventListener("keydown", (e) => {
    const items = [...$("#ctxmenu").querySelectorAll("button")];
    const i = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { items[(i + 1) % items.length].focus(); e.preventDefault(); }
    if (e.key === "ArrowUp") { items[(i - 1 + items.length) % items.length].focus(); e.preventDefault(); }
    if (e.key === "Escape") { hide(); e.stopPropagation(); }
  });
}

export const isOpen = () => !!open;

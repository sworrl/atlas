// One search box: coordinates (every format), places (GNIS), points of
// interest and layers, with a 150 ms debounce, AbortController, keyboard
// navigation and recents.

import { state, ctx, on } from "../core/state.js";
import { api, ApiError } from "../core/api.js";
import { el, esc, LS, $, haversine } from "../core/util.js";
import { parse as parseCoords, format, FORMAT_NAMES } from "../core/coords.js";
import { fmtDist, compassPoint } from "../core/units.js";
import { overlayCandidates, poiLayer } from "../core/catalog.js";
import { select, gnisCache, whatsHereSel } from "./card.js";
import { flyTo } from "../map/nav.js";
import { addOverlay } from "../map/layers.js";
import { openLeft, registerPane } from "./panels.js";
import { bind } from "../core/keys.js";
import { bearing as brg } from "../core/util.js";
import { routeState, estimateRoadReach, fmtRoadDist, fmtDriveTime, routeTo, openBubbleFrom } from "../tools/route.js";
import { historyList, addHistoryItem } from "../places/store.js";
import { lookTowardsTarget } from "../tools/look-towards.js";
import { wake as wakeChrome, isInterfaceHidden, toggleInterface } from "./chrome.js";

const q = () => $("#q"), box = () => $("#suggest");
let ctl = null, timer = null, items = [], active = -1, lastResults = null;
let fullResults = [], lastQuery = "";
export const stats = { requests: 0, aborted: 0 };

const RECENTS = "atlas.recents";
export const recents = () => {
  const vaultHist = historyList();
  if (vaultHist && vaultHist.length) return vaultHist.slice(0, 15);
  return LS.get(RECENTS, []);
};
function addRecent(r) {
  addHistoryItem(r);
  const list = LS.get(RECENTS, []).filter((x) => x.sel !== r.sel);
  list.unshift(r);
  LS.set(RECENTS, list.slice(0, 12));
}

function render(groups) {
  const b = box();
  b.innerHTML = "";
  items = [];
  active = -1;
  for (const [title, rows] of groups) {
    if (!rows.length) continue;
    b.append(el("div.grp", { role: "presentation" }, title));
    for (const r of rows) {
      const i = items.length;
      const quickBtns = r.lnglat ? el("div.opt-actions",
        el("button.opt-act", {
          type: "button",
          title: "Get multiple driving routes to here",
          onmousedown: (e) => e.preventDefault(),
          onclick: (e) => {
            e.stopPropagation();
            box().hidden = true;
            q().setAttribute("aria-expanded", "false");
            routeTo(r.lnglat, r.title);
          },
        }, "Routes"),
        el("button.opt-act", {
          type: "button",
          title: "Show driving distance & time bubble from here",
          onmousedown: (e) => e.preventDefault(),
          onclick: (e) => {
            e.stopPropagation();
            box().hidden = true;
            q().setAttribute("aria-expanded", "false");
            openBubbleFrom(r.lnglat, r.title);
          },
        }, "Bubble")
      ) : null;
      const opt = el("div.opt", { role: "option", id: "opt" + i, "aria-selected": "false", onmousedown: (e) => e.preventDefault(), onclick: () => choose(i) },
        el("div.opt-main", el("div", r.title), r.sub ? el("small", r.sub) : null),
        quickBtns);
      items.push(r);
      b.append(opt);
    }
  }
  b.hidden = !items.length;
  q().setAttribute("aria-expanded", items.length ? "true" : "false");
}

function setActive(i) {
  const opts = [...box().querySelectorAll(".opt")];
  opts.forEach((o, k) => o.setAttribute("aria-selected", k === i ? "true" : "false"));
  active = i;
  if (opts[i]) { opts[i].scrollIntoView({ block: "nearest" }); q().setAttribute("aria-activedescendant", opts[i].id); }
}

function distNote(lon, lat) {
  if (routeState.field) {
    const est = estimateRoadReach(lon, lat, routeState.field);
    if (est) {
      return `${fmtRoadDist(est.miles)} road · ${fmtDriveTime(est.minutes)} drive ${compassPoint(est.bearing)}`;
    }
  }
  const c = ctx.map.getCenter();
  const d = haversine([c.lng, c.lat], [lon, lat]);
  return `${fmtDist(d)} ${compassPoint(brg([c.lng, c.lat], [lon, lat]))}`;
}

function showRecents() {
  const r = recents();
  if (!r.length) { render([]); return; }
  render([["Recent", r.map((x) => ({ ...x, recent: true }))]]);
}

async function run(text) {
  const groups = [];
  const coord = parseCoords(text);
  if (coord) {
    const [lon, lat] = coord.lnglat;
    groups.push(["Coordinates", [{ title: format(lat, lon, "dd"), sub: `${FORMAT_NAMES[coord.kind] || coord.kind}: go there`, kind: "coord", lnglat: coord.lnglat, zoom: coord.precision_m > 2000 ? 11 : 15, sel: whatsHereSel(coord.lnglat) }]]);
  }
  const t = text.toLowerCase();
  const layers = overlayCandidates().filter((l) => (l.name + " " + l.id + " " + (l.description || "")).toLowerCase().includes(t)).slice(0, 4)
    .map((l) => ({ title: l.name, sub: "Layer: turn it on", kind: "layer", id: l.id }));
  const poiLs = ctx.catalog.poi.filter((l) => (l.name + " " + l.id).toLowerCase().includes(t)).slice(0, 3)
    .map((l) => ({ title: l.name, sub: `Layer: ${l.count?.toLocaleString() ?? ""} points`, kind: "layer", id: "poi:" + l.id }));
  if (text.length < 2 || coord) {
    const coordItems = groups.flatMap(([title, rows]) => (title === "Coordinates" ? rows : []));
    fullResults = [...coordItems, ...layers, ...poiLs];
    lastQuery = text;
    render([...groups, ["Layers", [...layers, ...poiLs]]]);
    return;
  }
  ctl?.abort();
  if (ctl) stats.aborted++;
  ctl = new AbortController();
  const c = ctx.map.getCenter();
  stats.requests++;
  const t0 = performance.now();
  try {
    const r = await api(`/api/search?q=${encodeURIComponent(text)}&lat=${c.lat.toFixed(4)}&lon=${c.lng.toFixed(4)}`, { signal: ctl.signal });
    ctl = null;
    lastResults = r;
    const addresses = (r.addresses || []).map((a) => {
      const p = {
        id: a.id,
        name: a.label || a.name,
        class: a.class || "Street Address",
        state: a.state || "",
        county: [a.city, a.county, a.postcode].filter(Boolean).join(", "),
        street: a.street || "",
        house_number: a.house_number || "",
        city: a.city || "",
        postcode: a.postcode || "",
        lat: a.lat,
        lon: a.lon,
        source: a.source || "Address Geocoder",
      };
      gnisCache.set(a.id, p);
      const locInfo = [a.class || "Address", [a.city, a.state, a.postcode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
      return {
        title: a.label || a.name,
        sub: `${locInfo} - ${distNote(a.lon, a.lat)}`,
        kind: "gnis",
        sel: a.id,
        lnglat: [a.lon, a.lat],
        zoom: a.house_number ? 18 : 16,
        place: p,
      };
    });
    const places = (r.places || []).map((p) => {
      gnisCache.set(p.id, p);
      return { title: p.name, sub: `${p.class}, ${[p.county, p.state].filter(Boolean).join(", ")} - ${distNote(p.lon, p.lat)}`, kind: "gnis", sel: p.id, lnglat: [p.lon, p.lat], zoom: p.class === "Populated Place" ? 13 : 14, place: p };
    });
    const pois = (r.poi || []).map((h) => ({ title: h.name || h.id, sub: `${poiLayer(h.layer)?.name || h.layer} - ${distNote(h.lon, h.lat)}`, kind: "poi", sel: `poi:${h.layer}:${h.id}`, lnglat: [h.lon, h.lat], zoom: 15, layer: h.layer }));
    const layerItems = [...layers, ...poiLs];
    const coordItems = groups.flatMap(([title, rows]) => (title === "Coordinates" ? rows : []));
    fullResults = [...coordItems, ...layerItems, ...addresses, ...places, ...pois];
    lastQuery = text;
    render([...groups, ["Addresses", addresses.slice(0, 8)], ["Places", places.slice(0, 8)], ["Points of interest", pois.slice(0, 8)], ["Layers", layerItems]]);
    window.__atlasSearchMs = performance.now() - t0;
    if (!addresses.length && !places.length && !pois.length && !groups.length && !layerItems.length) {
      box().innerHTML = "";
      box().append(el("div.empty", { style: { padding: "12px 14px" } }, `No addresses, places, or points of interest match "${text}".`));
      box().hidden = false;
    }
  } catch (e) {
    if (e.name === "AbortError") return;
    box().innerHTML = "";
    box().append(el("div.empty", { style: { padding: "12px 14px" } }, e instanceof ApiError ? e.message : "Search is not reachable right now."));
    box().hidden = false;
  }
}

export function choose(i) {
  pickItem(items[i]);
}

function pickItem(r) {
  if (!r) return;
  box().hidden = true;
  q().setAttribute("aria-expanded", "false");
  if (r.kind === "layer") {
    addOverlay(r.id);
    openLeft("layers");
    q().value = "";
    return;
  }
  q().blur();
  q().value = "";
  $("#qClear").hidden = true;
  addRecent({ title: r.title, sub: r.sub, kind: r.kind, sel: r.sel, lnglat: r.lnglat, zoom: r.zoom, layer: r.layer, place: r.place });
  if (r.place) gnisCache.set(r.sel, r.place);
  if (r.layer) addOverlay("poi:" + r.layer);
  const map = ctx.map;
  flyTo({ center: r.lnglat, zoom: Math.max(r.zoom || 14, Math.min(map.getZoom(), 17)) });
  const open = () => select(r.sel);
  if (map.isMoving()) map.once("moveend", open); else open();
}

// Pressing Enter opens a full, most-likely-first results list instead of
// jumping straight to the first match. Clicking a row flies and opens the
// location card (which is the "what do you want to do here" action menu).
function openSearchResults() {
  box().hidden = true;
  q().setAttribute("aria-expanded", "false");
  if (!fullResults.length) return;
  openLeft("search");
}

function renderResultsPane(node) {
  node.innerHTML = "";
  if (!fullResults.length) {
    node.append(el("p.empty", "No results. Try an address, place, POI, layer or coordinates."));
    return;
  }
  node.append(el("h3", `Results for “${lastQuery}”`), el("p", el("small", `${fullResults.length} matches, most likely first`)));
  const ul = el("ul.list.results");
  for (const r of fullResults) {
    ul.append(el("li",
      el("button.row-btn", { type: "button", onclick: () => pickItem(r) },
        el("span", r.title), el("span.meta", r.sub || ""))));
  }
  node.append(ul);
}

export function focus() {
  // Keyboard search must work while the chrome is idle or explicitly hidden.
  if (isInterfaceHidden()) toggleInterface(false);
  wakeChrome();
  q().focus();
  q().select();
}

export function install() {
  const input = q();
  input.addEventListener("input", () => {
    $("#qClear").hidden = !input.value;
    clearTimeout(timer);
    fullResults = [];
    lastQuery = "";
    const v = input.value.trim();
    if (!v) { showRecents(); return; }
    timer = setTimeout(() => run(v), 150);
  });
  input.addEventListener("focus", () => { if (!input.value.trim()) showRecents(); else if (items.length) box().hidden = false; });
  input.addEventListener("blur", () => setTimeout(() => { box().hidden = true; input.setAttribute("aria-expanded", "false"); }, 150));
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { setActive(Math.min(items.length - 1, active + 1)); e.preventDefault(); }
    else if (e.key === "ArrowUp") { setActive(Math.max(0, active - 1)); e.preventDefault(); }
    else if (e.key === "Enter") {
      e.preventDefault();
      clearTimeout(timer);
      const v = input.value.trim();
      if (active >= 0) { pickItem(items[active]); return; }
      if (fullResults.length) { openSearchResults(); return; }
      if (v) run(v).then(() => openSearchResults());
    } else if (e.key === "Escape") {
      if (!box().hidden) { box().hidden = true; e.stopPropagation(); e.preventDefault(); }
      else { input.blur(); }
    }
  });
  $("#qClear").onclick = () => { input.value = ""; $("#qClear").hidden = true; input.focus(); showRecents(); };
  registerPane({ id: "search", label: "Search results", icon: "search", render: renderResultsPane });
  bind(["/", "Mod+K"], "Panels", "Search", () => { focus(); }, { allowInInput: false });
}

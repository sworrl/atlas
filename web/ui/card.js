// Place card, "What's here?" card and feature identify with "1 of N" paging.
// Every selection path (map click, search result, list row, deep link) goes
// through select(): highlight, the same card, one history entry.

import { state, ctx, set, on, emit } from "../core/state.js";
import { api, sci } from "../core/api.js";
import { el, esc, copyText, ago, $, lngLatToTile, haversine, bearing as brg } from "../core/util.js";
import { format, FORMATS, FORMAT_NAMES, toWebMercator } from "../core/coords.js";
import { fmtElev, fmtDist, compassPoint, fmtDeg } from "../core/units.js";
import { poiLayer, layerName } from "../core/catalog.js";
import { sampleAsync } from "../core/terrain-sample.js";
import { openRight, closeRight, rightKey, setPager } from "./panels.js";
import { explainBtn } from "./explain.js";
import { toast } from "./toast.js";
import { getFeature, isPoiLayer, poiIdOfLayer, colorOf, features as poiFeatures } from "../map/poi.js";
import { toFeatures as myPlaceFeatures } from "../places/store.js";
import { addOverlay } from "../map/layers.js";
import { show as showPoiMap, clear as clearPoiMap, setVisible as setPoiMapVisible } from "../map/whats-here-map.js";
import { flyTo } from "../map/nav.js";
import { declinationText } from "../map/nav.js";
import { gridConvergence } from "../core/coords.js";
import { fmtTime } from "../time/timeline.js";
import { now } from "../time/clock.js";
import { write as writeUrl } from "../core/urlstate.js";

export const gnisCache = new Map(); // "gnis:123" -> place record (search results, recents)
let selPushed = false;

// ---------- highlight ----------
function highlight(geom) {
  const map = ctx.map;
  const fc = { type: "FeatureCollection", features: geom ? [{ type: "Feature", geometry: geom, properties: {} }] : [] };
  if (!map.getSource("a-sel")) {
    map.addSource("a-sel", { type: "geojson", data: fc });
    map.addLayer({ id: "a-sel-fill", type: "fill", source: "a-sel", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": "#ffd400", "fill-opacity": 0.18 } }, "a-tools");
    map.addLayer({ id: "a-sel-line", type: "line", source: "a-sel", filter: ["!=", ["geometry-type"], "Point"], paint: { "line-color": "#ffd400", "line-width": 4, "line-opacity": 0.9 } }, "a-tools");
    map.addLayer({ id: "a-sel-pt", type: "circle", source: "a-sel", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 9, "circle-color": "#e8432e", "circle-stroke-color": "#fff", "circle-stroke-width": 3 } }, "a-tools");
  } else map.getSource("a-sel").setData(fc);
}
let lastGeom = null;

// ---------- selection ----------
export function parseSel(sel) {
  if (!sel) return null;
  if (sel.startsWith("pt:")) { const [la, lo] = sel.slice(3).split(",").map(Number); return { kind: "pt", lnglat: [lo, la] }; }
  if (sel.startsWith("poi:")) { const rest = sel.slice(4); const i = rest.indexOf(":"); return { kind: "poi", layer: rest.slice(0, i), fid: rest.slice(i + 1) }; }
  if (sel.startsWith("gnis:") || sel.startsWith("addr:")) return { kind: "gnis", id: sel };
  if (sel.startsWith("place:")) return { kind: "place", id: sel.slice(6) };
  return null;
}

export function select(sel, opts = {}) {
  if (!sel) { deselect(); return; }
  const changed = state.sel !== sel;
  set("sel", sel, opts.fromUrl ? "fromUrl" : undefined);
  if (changed && !opts.fromUrl) selPushed = true;
  openFor(sel, opts);
}

export function deselect(reason) {
  highlight(null); lastGeom = null;
  if (!state.sel) return;
  if (selPushed && reason !== "back") { selPushed = false; set("sel", null, "fromUrl"); history.back(); return; }
  selPushed = false;
  set("sel", null, reason === "back" ? "replace" : undefined);
  if (reason === "back") writeUrl(false);
}

function openFor(sel, opts) {
  const s = parseSel(sel);
  if (!s) return;
  if (s.kind === "pt") return whatsHere(s.lnglat, opts);
  if (s.kind === "poi") return poiCard(s.layer, s.fid, opts);
  if (s.kind === "gnis") return placeCard(gnisCache.get(sel) || null, sel, opts);
  if (s.kind === "place") return import("../places/panel.js").then((m) => m.openPlaceCard(s.id, opts));
}

const cardClose = (reason) => { if (reason === "replaced") return; deselect(reason); };

// ---------- shared pieces ----------
export function actionsRow(lnglat, extra = {}) {
  const row = el("div.actions", { role: "toolbar", "aria-label": "Actions" });
  const b = (label, ic, fn, cls = "") => el("button" + (cls ? "." + cls : ""), { type: "button", onclick: fn, html: `<svg class="i"><use href="#i-${ic}"/></svg><span>${esc(label)}</span>` });
  row.append(
    b("Look towards", "look", () => import("../tools/look-towards.js").then((m) => m.lookTowardsTarget(lnglat, extra.name))),
    b("View from here", "look", () => import("../tools/look-towards.js").then((m) => m.openFromObserver(lnglat, extra.name))),
    b("Routes here", "route", () => import("../tools/route.js").then((m) => m.routeTo(lnglat, extra.name))),
    b("Driving bubble", "bubble", () => import("../tools/route.js").then((m) => m.openBubbleFrom(lnglat, extra.name))),
    b("360° Horizon", "sky", () => import("../tools/horizon.js").then((m) => m.open(lnglat))),
    b("Routes from here", "route", () => import("../tools/route.js").then((m) => m.routeFrom(lnglat, extra.name))),
    b("Fly here", "fly", () => flyTo({ center: lnglat, zoom: Math.max(ctx.map.getZoom(), extra.zoom || 15) })),
    b("Save", "star", () => import("../places/store.js").then((m) => { m.addPlacemark({ name: extra.name || format(lnglat[1], lnglat[0], "dd"), lnglat, notes: extra.notes || "" }); toast("Saved to My Places."); })),
    b("Share", "share", async () => { const ok = await copyText(location.href); toast(ok ? "Link copied." : "Could not copy the link."); }),
    b("Measure from here", "ruler", () => import("../tools/measure.js").then((m) => m.start("measure", [lnglat]))),
    b("Profile", "profile", () => import("../tools/profile.js").then((m) => m.start([lnglat]))),
    b("Copy coordinates", "copy", async () => { const ok = await copyText(format(lnglat[1], lnglat[0], state.settings.coordFormat)); toast(ok ? "Coordinates copied." : "Could not copy."); }),
  );
  if (extra.link) row.append(el("a.btn", { href: extra.link, target: "_blank", rel: "noopener", "data-act": "source" }, extra.linkLabel || "Open in source app"));
  return row;
}

function coordBlock(lnglat, all = false) {
  const [lon, lat] = lnglat;
  const box = el("div.kv.coords-block");
  const fmts = all ? FORMATS : [state.settings.coordFormat];
  for (const f of fmts) {
    const v = format(lat, lon, f);
    box.append(el("span", FORMAT_NAMES[f]), el("span", el("span.mono", { "data-fmt": f }, v), " ",
      el("button.explain-btn", { type: "button", "aria-label": "Copy " + FORMAT_NAMES[f], onclick: async () => toast((await copyText(v)) ? "Copied." : "Could not copy.") }, "Copy")));
  }
  if (all) {
    const [x, y] = toWebMercator(lat, lon);
    box.append(el("span", "Web Mercator"), el("span.mono", `${x.toFixed(1)}, ${y.toFixed(1)} m`));
  }
  return box;
}

async function elevationRows(lnglat, box) {
  try {
    const r = await api(`/api/elevation?lat=${lnglat[1]}&lon=${lnglat[0]}`);
    if (r.ok) box.append(el("span", "Elevation"), el("span", { "data-elev": r.elevation_m }, fmtElev(r.elevation_m, true), el("small", " (" + r.source + ")")));
    else box.append(el("span", "Elevation"), el("span.muted", "No elevation data here"));
    return r;
  } catch (e) { box.append(el("span", "Elevation"), el("span.muted", e.message)); return null; }
}

function hhmm(iso) { return iso ? fmtTime(Date.parse(iso)) : "none"; }

async function sunRows(lnglat, box) {
  try {
    const t = new Date(now()).toISOString();
    const [s, m] = await Promise.all([sci("sun", { lat: lnglat[1], lon: lnglat[0], t }), sci("moon", { lat: lnglat[1], lon: lnglat[0], t })]);
    const ev = s.events || {};
    box.append(
      el("span", "Sunrise"), el("span", hhmm(ev.sunrise), " ", explainBtn("sun")),
      el("span", "Sunset"), el("span", hhmm(ev.sunset)),
      el("span", "Sun now"), el("span", `${fmtDeg(s.sun.elevation_deg)} up, ${fmtDeg(s.sun.azimuth_deg, 0)} ${compassPoint(s.sun.azimuth_deg)}`),
      el("span", "Moon"), el("span", `${m.moon.phase_name}, ${Math.round(m.moon.illuminated_fraction * 100)}% lit, ${fmtDeg(m.moon.elevation_deg)} up `, explainBtn("moon")),
    );
  } catch { box.append(el("span", "Sun"), el("span.muted", "Sun and moon times are not available.")); }
}

function propsTable(props, skip = []) {
  const box = el("div.kv.props");
  for (const [k, v] of Object.entries(props || {})) {
    if (k.startsWith("_") || skip.includes(k) || v == null || v === "") continue;
    let val = v;
    if (typeof v === "object") val = JSON.stringify(v);
    if (typeof val === "string" && /^https?:\/\//.test(val)) box.append(el("span", k), el("a", { href: val, target: "_blank", rel: "noopener" }, val.length > 60 ? val.slice(0, 57) + "..." : val));
    else box.append(el("span", k), el("span", { "data-prop": k }, String(val)));
  }
  return box;
}

function heroImg(lnglat) {
  const z = 16;
  const [x, y] = lngLatToTile(lnglat[0], lnglat[1], z);
  return el("div.hero", { style: { backgroundImage: `url(/tiles/esri-clarity/${z}/${x}/${y}.jpg)` }, role: "img", "aria-label": "Imagery of this place" });
}

const centroid = (g) => {
  if (!g) return null;
  if (g.type === "Point") return g.coordinates;
  const pts = g.type === "LineString" ? g.coordinates : g.type === "Polygon" ? g.coordinates[0] : g.type === "MultiPolygon" ? g.coordinates[0][0] : g.type === "MultiLineString" ? g.coordinates[0] : [];
  if (!pts.length) return null;
  let x = 0, y = 0;
  for (const p of pts) { x += p[0]; y += p[1]; }
  return [x / pts.length, y / pts.length];
};
export { centroid };

// ---------- POI card ----------
export function poiCard(layerId, fid, opts = {}) {
  const l = poiLayer(layerId);
  let f = getFeature(layerId, fid) || opts.feature || null;
  if (!f && !opts.fetchedSingle) {
    openRight({ key: "sel", title: l?.name || layerId, onClose: cardClose, render: (b) => b.append(el("p.empty", "Loading this feature...")) });
    api(`/api/poi/layers/${encodeURIComponent(layerId)}/features/${encodeURIComponent(fid)}`)
      .then((feat) => {
        if (feat && feat.geometry) {
          poiCard(layerId, fid, { ...opts, fetchedSingle: true, feature: feat });
        } else {
          poiCard(layerId, fid, { ...opts, fetchedSingle: true });
        }
      })
      .catch(() => poiCard(layerId, fid, { ...opts, fetchedSingle: true }));
    return;
  }
  if (!f && !opts.waited) {
    addOverlay("poi:" + layerId);
    const off = on("poiData", (id) => { if (id === layerId) { off(); poiCard(layerId, fid, { ...opts, waited: true }); } });
    openRight({ key: "sel", title: l?.name || layerId, onClose: cardClose, render: (b) => b.append(el("p.empty", "Loading this feature...")) });
    return;
  }
  if (!f) {
    openRight({ key: "sel", title: l?.name || layerId, onClose: cardClose, render: (b) => b.append(el("p.empty", "This feature is not in the loaded area or may have expired.")) });
    return;
  }
  const p = f.properties || {};
  const ll = centroid(f.geometry);
  lastGeom = f.geometry;
  highlight(f.geometry);
  const title = p.headline || p.name || p.label || p.event || fid;
  let link = null;
  if (l?.link_template) {
    let ok = true;
    link = l.link_template.replace(/\{(\w+)\}/g, (_, k) => { const v = k === "id" ? fid : p[k]; if (v == null || v === "") ok = false; return encodeURIComponent(v ?? ""); });
    if (!ok) link = null;
  } else link = p.url || p.website || null;
  const linkOk = !!link;
  openRight({
    key: "sel", title, onClose: cardClose, pager: opts.pager, snap: "peek",
    render: (b) => {
      if (ll) b.append(heroImg(ll));
      b.append(el("p", el("span.swatch", { style: { background: colorOf(l), display: "inline-block", verticalAlign: "middle", marginRight: "6px" } }), el("strong", l?.name || layerId), el("small", " in " + (l?.project || ""))));
      if (p.updated || l?.kind === "live") {
        const upd = Date.parse(p.updated || l?.updated);
        const u = el("p", el("small.live-age", { "data-updated": upd }, isFinite(upd) ? "Updated " + ago(upd) : ""));
        b.append(u);
        const tick = setInterval(() => { if (!u.isConnected) { clearInterval(tick); return; } u.firstChild.textContent = "Updated " + ago(upd); }, 1000);
      }
      if (/alert/.test(layerId)) {
        b.append(el("div.note", el("strong", p.event || "Alert"), el("br"), p.areaDesc || "", el("br"),
          el("small", `Effective ${hhmm(p.effective || p.onset)}. Expires ${hhmm(p.expires || p.ends)}.`)));
        if (p.description) b.append(el("pre", { style: { whiteSpace: "pre-wrap", fontSize: "12.5px" } }, p.description));
        if (p.instruction) b.append(el("p", el("strong", "What to do: "), p.instruction));
      }
      if (ll) b.append(actionsRow(ll, { name: title, link: linkOk ? link : null, linkLabel: `Open in ${l?.project === "wandermage" ? "OpenStreetMap" : l?.project === "spectranode" ? "SpectraNode" : "source app"}` }));
      const info = el("div.kv");
      b.append(info);
      if (ll) {
        info.append(el("span", "Coordinates"), el("span", el("span.mono", format(ll[1], ll[0], state.settings.coordFormat)), " ",
          el("button.explain-btn", { type: "button", "data-act": "copy-coords", onclick: async () => toast((await copyText(format(ll[1], ll[0], state.settings.coordFormat))) ? "Coordinates copied." : "Could not copy.") }, "Copy")));
        elevationRows(ll, info).then(() => sunRows(ll, info));
      }
      b.append(el("h3", "Details"), propsTable(p, /alert/.test(layerId) ? ["description", "instruction"] : []));
      if (l?.attribution) b.append(el("p", el("small", "Source: " + l.attribution)));
    },
  });
}

function forecastSection(lnglat, host) {
  const sec = el("div.wx-sec");
  host.append(el("h3", "Weather Forecast"), sec);
  sec.append(el("p.muted", "Loading NOAA / NWS forecast…"));
  api(`/api/forecast?lat=${lnglat[1].toFixed(4)}&lon=${lnglat[0].toFixed(4)}`)
    .then((wx) => {
      sec.innerHTML = "";
      if (!wx?.periods?.length) {
        sec.append(el("p.muted", "No forecast available here."));
        return;
      }
      const grid = el("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px", marginBottom: "6px" } });
      for (const p of wx.periods.slice(0, 4)) {
        grid.append(
          el("div", { style: { padding: "6px 8px", borderRadius: "6px", background: "rgba(255,255,255,0.04)", fontSize: "12px" } },
            el("div.row", { style: { justifyContent: "space-between" } },
              el("strong", p.name),
              el("span.mono", `${p.temperature}°${p.temperatureUnit || "F"}`),
            ),
            el("div.muted", { style: { fontSize: "11px", marginTop: "2px" } }, `${p.shortForecast}${p.windSpeed ? ` · ${p.windSpeed}` : ""}`),
          ),
        );
      }
      sec.append(grid, el("small.muted", `Source: ${wx.source || "NWS"}`));
    })
    .catch(() => {
      sec.innerHTML = "";
      sec.append(el("p.muted", "Weather forecast unavailable."));
    });
}

function hospitalSection(lnglat, host) {
  const sec = el("div.hospital-sec");
  host.append(el("h3", "Hospitals & emergency care"), sec);
  sec.append(el("p.muted", "Checking hospitals within 8 km…"));
  api(`/api/poi/nearby?lat=${lnglat[1].toFixed(5)}&lon=${lnglat[0].toFixed(5)}&r=8000&layers=scrubstr.hospitals&limit=5`)
    .then((res) => {
      sec.innerHTML = "";
      const hits = res?.features || [];
      if (!hits.length) {
        sec.append(el("p.muted", "No indexed hospital within 8 km."));
        return;
      }
      const ul = el("ul.list");
      for (const h of hits) {
        const city = h.properties?.city || h.properties?.state || "";
        ul.append(el("li",
          el("button.row-btn", { type: "button", onclick: () => select(`poi:${h.layer}:${h.id}`) },
            el("span", h.name || h.id, city ? el("small.muted", ` · ${city}`) : null),
            el("span.meta", `${fmtDist(h.distance_m)} ${compassPoint(h.bearing_deg)}`),
          ),
        ));
      }
      sec.append(ul);
      sec.append(el("p", el("small.muted", `Nearest: ${hits[0].name} — ${fmtDist(hits[0].distance_m)} ${compassPoint(hits[0].bearing_deg)}`)));
    })
    .catch(() => {
      sec.innerHTML = "";
      sec.append(el("p.muted", "Hospital lookup unavailable."));
    });
}

function nearbySection(lnglat, host) {
  const sec = el("div.nearby-sec");
  host.append(el("h3", "Nearby Points of Interest"), sec);
  sec.append(el("p.muted", "Searching all POI layers within 20 km…"));
  api(`/api/poi/nearby?lat=${lnglat[1].toFixed(5)}&lon=${lnglat[0].toFixed(5)}&r=20000&limit=12`)
    .then((res) => {
      sec.innerHTML = "";
      const hits = res?.features || [];
      if (!hits.length) {
        sec.append(el("p.muted", "No indexed POIs within 20 km."));
        return;
      }
      const ul = el("ul.list");
      for (const h of hits) {
        ul.append(
          el("li",
            el("button.row-btn", {
              type: "button",
              onclick: () => select(`poi:${h.layer}:${h.id}`),
            },
            el("span", h.name || h.id, el("small.muted", ` (${h.layer_name || h.layer})`)),
            el("span.meta", `${fmtDist(h.distance_m)} ${compassPoint(h.bearing_deg)}`),
            ),
          ),
        );
      }
      sec.append(ul);
    })
    .catch(() => {
      sec.innerHTML = "";
      sec.append(el("p.muted", "Nearby POI lookup unavailable."));
    });
}

// ---------- GNIS place card ----------
export function placeCard(p, sel, opts = {}) {
  const ll = p ? [p.lon, p.lat] : ctx.map.getCenter().toArray();
  highlight({ type: "Point", coordinates: ll });
  lastGeom = { type: "Point", coordinates: ll };
  const isAddr = sel && sel.startsWith("addr:");
  openRight({
    key: "sel", title: p?.name || (isAddr ? "Address" : "Place"), onClose: cardClose, snap: "peek",
    render: (b) => {
      b.append(heroImg(ll));
      if (p) b.append(el("p", el("strong", p.class || (isAddr ? "Address" : "Place")), el("small", ` ${[p.county, p.state].filter(Boolean).join(", ")}`)));
      else b.append(el("p.note", "This link names a place or address by its id. The card shows the map centre."));
      b.append(actionsRow(ll, { name: p?.name, zoom: isAddr ? 17 : 13 }));
      const info = el("div.kv");
      b.append(info);
      info.append(el("span", "Coordinates"), el("span.mono", format(ll[1], ll[0], state.settings.coordFormat)));
      elevationRows(ll, info).then(() => sunRows(ll, info));
      forecastSection(ll, b);
      nearbySection(ll, b);
      if (p) b.append(el("h3", "Details"), propsTable(p, ["lat", "lon"]));
      b.append(el("p", el("small", "Source: " + (p?.source || "USGS GNIS (public domain)"))));
    },
  });
}

// ---------- What's here? ----------
export function whatsHereSel(lnglat) { return `pt:${lnglat[1].toFixed(6)},${lnglat[0].toFixed(6)}`; }

async function placeHeader(lnglat, host) {
  const card = el("div", {
    style: { padding: "10px 12px", borderRadius: "9px", border: "1px solid var(--line)", background: "var(--panel2)", marginBottom: "8px" },
  });
  host.append(card);
  card.append(el("p.muted", { style: { margin: 0, fontSize: "12px" } }, "Identifying the place here…"));
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lnglat[1].toFixed(6)}&lon=${lnglat[0].toFixed(6)}&zoom=18&addressdetails=1&extratags=1`;
    const r = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(7000) });
    if (!r.ok) throw new Error(`OSM ${r.status}`);
    const j = await r.json();
    const a = j.address || {};
    const name = j.name || a.amenity || a.shop || a.office || a.tourism || a.leisure || a.building || a.house_number;
    if (!name) { card.remove(); return; }
    const type = (j.type || a.amenity || a.shop || a.office || a.tourism || "").replace(/_/g, " ");
    const emergency = (j.extratags?.emergency === "yes" || /emergency|er\b/i.test(name)) ? "Emergency" : "";
    const address = [a.house_number, a.road, a.city, a.state, a.postcode].filter(Boolean).join(", ");
    const tags = j.extratags || {};
    card.innerHTML = "";
    card.append(
      el("div", { style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" } },
        el("strong", { style: { fontSize: "16px" } }, name),
        el("span", { style: { fontSize: "10px", textTransform: "uppercase", letterSpacing: ".06em", color: "var(--accent)", border: "1px solid color-mix(in srgb, var(--accent) 45%, var(--line))", borderRadius: "999px", padding: "1px 7px" } },
          [type, emergency].filter(Boolean).join(" · ") || "Place")),
      address ? el("div", { style: { fontSize: "12px", color: "var(--muted)", marginTop: "3px" } }, address) : null,
      tags.phone || tags["contact:phone"] ? el("div", { style: { fontSize: "12px", marginTop: "3px" } }, "☎ ", tags.phone || tags["contact:phone"]) : null,
      tags.website || tags["contact:website"] ? el("div", { style: { fontSize: "12px", marginTop: "2px", overflow: "hidden", textOverflow: "ellipsis" } }, "🌐 ", el("a", { href: tags.website || tags["contact:website"], target: "_blank", rel: "noopener" }, tags.website || tags["contact:website"])) : null,
      j.osm_type && j.osm_id ? el("div", { style: { marginTop: "5px" } }, el("a", { href: `https://www.openstreetmap.org/${j.osm_type}/${j.osm_id}`, target: "_blank", rel: "noopener", style: { fontSize: "11px" } }, "Open in OpenStreetMap ↗")) : null,
    );
  } catch {
    card.remove();
  }
}

function osmHere(lnglat, host) {
  try {
    const p = ctx.map.project(lnglat);
    const feats = ctx.map.queryRenderedFeatures([[p.x - 12, p.y - 12], [p.x + 12, p.y + 12]])
      .filter((f) => f.layer && !f.layer.id.startsWith("a-") && f.layer.type !== "raster" && f.layer.type !== "hillshade" && f.layer.type !== "background")
      .map((f) => {
        const q = f.properties || {};
        return { name: q.name || q["name:en"] || q.name_en || "", type: q.class || q.type || q.kind || q.amenity || q.healthcare || "" };
      })
      .filter((x) => x.name);
    const seen = new Set();
    const rows = [];
    for (const x of feats) {
      const k = `${x.name}|${x.type}`;
      if (seen.has(k)) continue;
      seen.add(k); rows.push(x);
      if (rows.length >= 6) break;
    }
    if (!rows.length) return;
    host.append(el("h3", "At this point"));
    const ul = el("ul.list");
    for (const x of rows) {
      ul.append(el("li", el("div", { style: { padding: "6px 8px" } }, el("strong", x.name), x.type ? el("small.muted", ` · ${x.type}`) : null)));
    }
    host.append(ul);
  } catch {}
}

export function whatsHere(lnglat, opts = {}) {
  if (!opts.fromUrl && state.sel !== whatsHereSel(lnglat)) { select(whatsHereSel(lnglat)); return; }
  highlight({ type: "Point", coordinates: lnglat });
  lastGeom = { type: "Point", coordinates: lnglat };
  const [lon, lat] = lnglat;
  openRight({
    key: "sel", title: "What's here?", onClose: (reason) => { clearPoiMap(); cardClose(reason); }, snap: "peek",
    render: async (b) => {
      b.dataset.whatshere = "1";
      b.append(actionsRow(lnglat, {}));
      placeHeader(lnglat, b);
      osmHere(lnglat, b);
      const poiHost = el("div");
      b.append(poiHost);
      showPoiMap(lnglat).then((d) => {
        if (!d || !poiHost.isConnected) return;
        poiHost.innerHTML = "";
        poiHost.append(el("h3", "POIs on the map — heatmap & distance bubbles"));
        poiHost.append(el("p.muted", { style: { fontSize: "11.5px", margin: "0 0 4px" } },
          `${d.hits} POIs within 5 km · ${d.bubbles} count bubbles · rings 1/2/5 km`));
        const cb = (label, kind, on) => el("label.row", el("input", { type: "checkbox", checked: on, onchange: (e) => setPoiMapVisible(kind, e.target.checked) }), label);
        poiHost.append(el("div", { style: { display: "flex", gap: "12px", flexWrap: "wrap" } },
          cb("Heatmap", "heat", true), cb("Count bubbles", "bubbles", true), cb("Distance rings", "rings", true)));
        poiHost.append(el("p", { style: { margin: "4px 0 0" } },
          el("small.muted", "Rings show cumulative POI counts at 1 km, 2 km, and 5 km from this point.")));
      });
      b.append(el("h3", "Coordinates"), coordBlock(lnglat, true));
      const g = el("div.kv");
      b.append(el("h3", "Ground"), g);
      const elev = await elevationRows(lnglat, g);
      try {
        const gd = await sci("geoid", { lat, lon });
        const N = gd.egm2008_n_m;
        const H = elev?.ok ? elev.elevation_m : gd.orthometric_m;
        g.append(el("span", "Geoid separation"), el("span", { "data-geoid": N }, `${N.toFixed(2)} m (EGM2008) `, explainBtn("geoid")));
        if (H != null) g.append(el("span", "Ellipsoid height"), el("span", { "data-ellipsoidal": (H + N).toFixed(3) }, fmtElev(H + N, true), el("small", " (WGS84 = orthometric + geoid)")));
        if (gd.note) g.append(el("span", ""), el("small", gd.note));
      } catch { g.append(el("span", "Geoid"), el("span.muted", "Not available")); }
      const t = await sampleAsync(lon, lat, true);
      if (t?.slope != null) g.append(el("span", "Slope"), el("span", `${t.slope.toFixed(1)}°, facing ${compassPoint(t.aspect)} (${Math.round(t.aspect)}°)`, el("small", " from loaded terrain")), );
      else g.append(el("span", "Slope"), el("span.muted", "Zoom in to load terrain here"));
      const conv = gridConvergence(lat, lon);
      g.append(el("span", "Grid convergence"), el("span", `${conv.toFixed(3)}°`));
      g.append(el("span", "Magnetic declination"), el("span", { "data-declination": "" }, declinationText()));
      const addrVal = el("span.muted", "Looking up...");
      const placeVal = el("span.muted", "Looking up...");
      g.append(el("span", "Geocoder address"), addrVal);
      g.append(el("span", "Nearest GNIS place"), placeVal);
      api(`/api/reverse?lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`).then((rev) => {
        if (rev?.address?.label) {
          addrVal.className = "";
          addrVal.textContent = rev.address.label;
        } else {
          addrVal.textContent = "No street address nearby";
        }
        if (rev?.place?.name) {
          placeVal.className = "";
          const distM = haversine(lnglat, [rev.place.lon, rev.place.lat]);
          const dir = compassPoint(brg([rev.place.lon, rev.place.lat], lnglat));
          placeVal.textContent = `${rev.place.name}${rev.place.state ? ", " + rev.place.state : ""} (${fmtDist(distM)} ${dir})`;
        } else {
          placeVal.textContent = "None within 25 km";
        }
      }).catch(() => {
        addrVal.textContent = "Not available";
        placeVal.textContent = "Not available";
      });
      // POIs under the point
      const pts = ctx.map.project(lnglat);
      const under = ctx.map.queryRenderedFeatures([[pts.x - 6, pts.y - 6], [pts.x + 6, pts.y + 6]]).filter((f) => isPoiLayer(f.layer.id) && !f.properties.point_count);
      if (under.length) {
        b.append(el("h3", "Here"));
        const ul = el("ul.list");
        for (const f of under.slice(0, 10)) {
          const lid = poiIdOfLayer(f.layer.id);
          ul.append(el("li", el("button.row-btn", { type: "button", onclick: () => select(`poi:${lid}:${f.properties._fid}`) }, f.properties.name || f.properties.headline || f.properties.event || f.properties._fid, el("span.meta", poiLayer(lid)?.name || lid))));
        }
        b.append(ul);
      }
      // Hospitals are an easy, high-value nearby lookup; show them before the
      // generic nearby list so a hospital 1-2 km away cannot be crowded out.
      hospitalSection(lnglat, b);
      const s = el("div.kv");
      b.append(el("h3", "Sun and moon today"), s);
      sunRows(lnglat, s);
      forecastSection(lnglat, b);
      nearbySection(lnglat, b);
    },
  });
}

// ---------- identify ----------
const IDENT_SKIP = /^(a-hill|a-labels|a-ovl|a-sky|a-poi|a-tools|a-sel|a-rf-|a-r-|a-m-|a-grid|a-term|a-route-bubble|a-routes|background|earth|water$|landuse|landcover)/;

export function identifyAt(point) {
  const map = ctx.map;
  const box = [[point.x - 4, point.y - 4], [point.x + 4, point.y + 4]];
  const feats = map.queryRenderedFeatures(box).filter((f) => !IDENT_SKIP.test(f.layer.id) && f.layer.type !== "raster" && f.layer.type !== "hillshade" && f.layer.type !== "background");
  // clusters first: zoom into them
  const cl = feats.find((f) => f.properties?.point_count && isPoiLayer(f.layer.id));
  if (cl) {
    const src = map.getSource(cl.source);
    src.getClusterExpansionZoom(cl.properties.cluster_id).then((z) => map.easeTo({ center: cl.geometry.coordinates, zoom: Math.min(z + 0.3, 18) })).catch(() => map.easeTo({ center: cl.geometry.coordinates, zoom: map.getZoom() + 2 }));
    return true;
  }
  const seen = new Set(), list = [];
  for (const f of feats) {
    const fid = f.properties?._pid || f.properties?._fid || f.id;
    const key = `${f.source}|${f.sourceLayer || ""}|${fid ?? JSON.stringify(f.properties).slice(0, 80)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (f.layer.id.startsWith("a-mp-")) list.push({ kind: "place", f });
    else if (isPoiLayer(f.layer.id)) list.push({ kind: "poi", f, layer: poiIdOfLayer(f.layer.id) });
    else if (f.layer.id.startsWith("a-vs-")) continue;
    else list.push({ kind: "osm", f });
  }
  for (const f of myPlaceFeatures(true)) {
    const c = centroid(f.geometry);
    if (!c) continue;
    const pt = map.project(c);
    if (Math.hypot(pt.x - point.x, pt.y - point.y) <= 8) {
      const key = `a-mp||${f.properties._pid}`;
      if (!seen.has(key)) { seen.add(key); list.push({ kind: "place", f }); }
    }
  }
  // POIs first, then My Places, then basemap features
  const rank = { poi: 0, place: 1, osm: 2 };
  list.sort((a, b) => rank[a.kind] - rank[b.kind]);
  const filtered = list.some((x) => x.kind !== "osm") ? list.filter((x) => x.kind !== "osm") : list;
  if (!filtered.length) return false;
  showIdentify(filtered, 0);
  return true;
}

function showIdentify(list, i) {
  const pager = list.length > 1 ? { i, n: list.length, go: (j) => showIdentify(list, j) } : null;
  const it = list[i];
  if (it.kind === "poi") {
    const fid = it.f.properties._fid;
    const full = getFeature(it.layer, fid);
    set("sel", `poi:${it.layer}:${fid}`, i === 0 ? undefined : "replace");
    poiCard(it.layer, fid, { pager, feature: full || { type: "Feature", id: fid, geometry: it.f.geometry, properties: it.f.properties } });
    return;
  }
  if (it.kind === "place") {
    import("../places/panel.js").then((m) => m.openPlaceCard(it.f.properties._pid, { pager }));
    return;
  }
  const f = it.f;
  const p = f.properties || {};
  const ll = centroid(f.geometry);
  highlight(f.geometry);
  const kind = (f.sourceLayer || f.layer.id).replace(/_/g, " ");
  openRight({
    key: "sel", title: p.name || p["name:en"] || p.ref || kind, pager, onClose: cardClose,
    render: (b) => {
      b.append(el("p", el("strong", kind), el("small", " from OpenStreetMap")));
      if (ll) b.append(actionsRow(ll, { name: p.name }));
      b.append(el("h3", "Details"), propsTable(p));
      b.append(el("p", el("small", "Map data: OpenStreetMap contributors (ODbL)")));
    },
  });
  if (ll) set("sel", `pt:${ll[1].toFixed(6)},${ll[0].toFixed(6)}`, "replace");
}

export function install() {
  // keep the highlight across style changes
  import("../map/map.js").then((m) => m.afterStyle(() => { if (lastGeom) highlight(lastGeom); else highlight(null); }, 80));
  on("settings", (k) => { if ((k === "units" || k === "coordFormat") && state.sel && rightKey() === "sel") openFor(state.sel, { fromUrl: true }); });
}


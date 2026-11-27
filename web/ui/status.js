// Status bar: attribution of visible layers, scale bar, cursor coordinates
// (click cycles format), ground elevation from loaded terrain (no network),
// camera altitude, connection badge, tiles-in-flight spinner.

import { state, ctx, on, set, setSetting } from "../core/state.js";
import { api } from "../core/api.js";
import { el, $, esc } from "../core/util.js";
import { format, FORMATS, FORMAT_NAMES } from "../core/coords.js";
import { fmtElev, fmtAlt, DIST_UNITS } from "../core/units.js";
import { sample } from "../core/terrain-sample.js";
import { cameraAltitude } from "../map/map.js";
import { transport } from "../core/protocol.js";
import { openModal } from "./panels.js";
import { banner } from "./toast.js";

let coordsBtn, elevEl, altEl, scaleBtn, attrBtn, connEl, spin, cursor = null;

export function visibleAttributions() {
  const map = ctx.map;
  const st = map?.getStyle?.();
  if (!st?.layers) return [];
  const used = new Set();
  for (const l of st.layers) {
    if (!l.source || l.id.startsWith("a-sel") || l.id.startsWith("a-t-")) continue;
    if ((l.layout?.visibility ?? "visible") === "none") continue;
    if (l.type === "raster" && l.paint?.["raster-opacity"] === 0) continue;
    if (l.minzoom != null && map.getZoom() < l.minzoom) continue;
    used.add(l.source);
  }
  if (state.terrain.on || state.hillshade) used.add("a-dem");
  const out = new Set();
  for (const s of used) {
    const a = st.sources[s]?.attribution;
    if (a) out.add(a.replace(/<[^>]+>/g, "").replace(/&copy;/g, "©").trim());
  }
  return [...out];
}

function updateAttr() {
  const a = visibleAttributions();
  attrBtn.textContent = a.join(" | ") || "Atlas";
  attrBtn.title = "Credits: " + a.join("; ");
}

function updateScale() {
  const map = ctx.map;
  const y = map.getContainer().clientHeight / 2;
  const a = map.unproject([0, y]), b = map.unproject([100, y]);
  const m = a.distanceTo(b); // metres per 100 px
  const sys = state.settings.units;
  let unit = sys === "metric" ? (m < 1000 ? "m" : "km") : sys === "nautical" ? "nmi" : (m < 1609 ? "ft" : "mi");
  const per = DIST_UNITS[unit];
  const v = m / per;
  const nice = [1, 2, 5].flatMap((k) => [k * 10 ** Math.floor(Math.log10(v))]).filter((x) => x <= v).pop() || v;
  const px = Math.max(8, Math.round((nice / v) * 100));
  scaleBtn.innerHTML = `<i style="width:${px}px"></i><span>${nice >= 1 ? nice : nice.toPrecision(1)} ${unit}</span>`;
}

function updateCursor() {
  const [lon, lat] = cursor || (ctx.map ? [ctx.map.getCenter().lng, ctx.map.getCenter().lat] : [0, 0]);
  if (!cursor && !ctx.map) return;
  coordsBtn.textContent = format(lat, lon, state.settings.coordFormat);
  if (ctx.map?.isMoving?.()) return;
  const s = sample(lon, lat);
  elevEl.textContent = s && !s.pending ? fmtElev(s.elev) : "";
  elevEl.dataset.elev = s && !s.pending ? s.elev.toFixed(2) : "";
  if (s?.pending) requestAnimationFrame(() => { if (ctx.map?.isMoving?.()) return; const t = sample(lon, lat); if (t && !t.pending && cursor?.[0] === lon) { elevEl.textContent = fmtElev(t.elev); elevEl.dataset.elev = t.elev.toFixed(2); } });
}

function updateAlt() { altEl.textContent = "Eye " + fmtAlt(cameraAltitude()); }

let online = true;
export function setOnline(v) {
  online = v;
  set("online", v);
  updateConn();
}
function updateConn() {
  if (!online) { connEl.textContent = "Offline: showing saved tiles"; connEl.classList.add("off"); return; }
  connEl.classList.remove("off");
  const t = transport();
  let h = "";
  try {
    const e = performance.getEntriesByType("resource").filter((x) => x.name.includes("/api/") || x.name.includes("/tiles/")).pop()
      || performance.getEntriesByType("navigation")[0];
    h = e?.nextHopProtocol || "";
  } catch {}
  const proto = h === "h3" ? "HTTP/3" : h === "h2" ? "HTTP/2" : h ? h.toUpperCase() : "";
  connEl.textContent = t === "webtransport" ? "WebTransport" : proto || "Online";
  connEl.title = `Tiles over ${t === "webtransport" ? "a WebTransport stream (HTTP/3)" : "per-tile requests"}${proto ? ", page over " + proto : ""}`;
}

function credits() {
  openModal("Credits and licences", (b) => {
    b.append(el("p", "Layers on the map now:"));
    const ul = el("ul");
    for (const a of visibleAttributions()) ul.append(el("li", a));
    b.append(ul);
    b.append(el("p", el("a", { href: "CREDITS.md", target: "_blank" }, "Viewer software credits (MapLibre, togeojson, fflate, three.js)")));
  });
}

export function install() {
  const bar = $("#status");
  attrBtn = el("button.attr", { type: "button", onclick: credits });
  scaleBtn = el("button.scale", { type: "button", title: "Scale. Click to switch units", onclick: () => setSetting("units", state.settings.units === "metric" ? "imperial" : state.settings.units === "imperial" ? "nautical" : "metric") });
  coordsBtn = el("button.coords", { type: "button", title: "Cursor position. Click to change the format", onclick: () => {
    const i = FORMATS.indexOf(state.settings.coordFormat);
    setSetting("coordFormat", FORMATS[(i + 1) % FORMATS.length]);
    coordsBtn.title = `Cursor position (${FORMAT_NAMES[state.settings.coordFormat]}). Click to change the format`;
  } }, "Move the cursor over the map");
  elevEl = el("span.elev", { title: "Ground elevation under the cursor, from loaded terrain" });
  altEl = el("span.alt", { title: "Camera height" });
  connEl = el("span.conn", { title: "Connection" });
  const storageBtn = el("button.attr", {
    type: "button",
    title: "Tile Engine, Storage & Privacy Breakdown",
    style: { cursor: "pointer", fontWeight: 600, color: "#93c5fd" },
    onclick: () => import("./storage-modal.js").then((m) => m.openStorageModal()),
  }, "🗄️ Tiles & Storage");
  spin = el("span.spin", { title: "Loading tiles", "aria-label": "Loading tiles", hidden: true });
  bar.append(attrBtn, storageBtn, scaleBtn, coordsBtn, elevEl, altEl, spin, connEl);
  const map = ctx.map;
  let raf = 0;
  map.on("mousemove", (e) => {
    cursor = [e.lngLat.lng, e.lngLat.lat];
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; updateCursor(); });
  });
  map.on("move", () => { updateAlt(); });
  map.on("moveend", () => { updateScale(); updateAttr(); updateConn(); if (cursor) updateCursor(); });
  map.on("styledata", () => setTimeout(updateAttr, 50));
  map.on("dataloading", () => { spin.hidden = false; });
  map.on("idle", () => { spin.hidden = true; updateAttr(); });
  on("settings", (k) => { if (k === "units") { updateScale(); updateAlt(); updateCursor(); } if (k === "coordFormat") updateCursor(); });
  on("overlays", () => setTimeout(updateAttr, 100));
  updateScale(); updateAlt(); updateConn();
  // connection
  const check = async () => {
    try { await api("/api/health"); if (!online) setOnline(true); else updateConn(); }
    catch { setOnline(false); }
  };
  window.addEventListener("offline", () => setOnline(false));
  window.addEventListener("online", () => check());
  setInterval(check, 30000);
  setTimeout(updateConn, 4000);
}

// Swipe and spyglass compare: a second, camera-synced map shows one layer
// (or one time frame of a layer) clipped by a divider or a circular lens.

import { state, ctx, set, on } from "../core/state.js";
import { el, $, clamp } from "../core/util.js";
import { raster, layerName } from "../core/catalog.js";
import { rasterTiles } from "../core/protocol.js";
import { frames, loadFrames } from "../time/clock.js";
import { openRight, closeRight, rightKey } from "../ui/panels.js";
import { bind } from "../core/keys.js";

let cmap = null, mouse = null;
const CHOICES = ["esri-clarity", "esri-imagery", "naip", "usgs-imagery", "usgs-topo", "esri-topo", "opentopomap", "usgs-shaded-relief", "gibs-viirs-truecolor", "gibs-modis-truecolor", "radar", "goes-east-geocolor", "faa-vfr-sectional", "fema-flood"];

function styleFor(spec) {
  const [id, frame] = spec.split("@");
  const l = raster(id);
  return {
    version: 8, sources: { c: { type: "raster", tiles: [rasterTiles(id, frame)], tileSize: 256, minzoom: l?.minzoom ?? 0, maxzoom: l?.maxzoom ?? 18 } },
    layers: [{ id: "bg", type: "background", paint: { "background-color": "#000", "background-opacity": l?.overlay ? 0 : 1 } }, { id: "c", type: "raster", source: "c" }],
  };
}

function sync() {
  if (!cmap) return;
  const m = ctx.map;
  cmap.jumpTo({ center: m.getCenter(), zoom: m.getZoom(), bearing: m.getBearing(), pitch: m.getPitch() });
}

function clip() {
  const c = $("#cmpmap"), bar = $("#cmpbar");
  if (!state.cmp) return;
  const W = c.clientWidth;
  if (state.cmp.mode === "spy") {
    const p = mouse || [W / 2, c.clientHeight / 2];
    c.style.clipPath = `circle(130px at ${p[0]}px ${p[1]}px)`;
    bar.classList.add("spy");
  } else {
    c.style.clipPath = `inset(0 0 0 ${state.cmp.pos * 100}%)`;
    bar.classList.remove("spy");
    bar.style.left = state.cmp.pos * 100 + "%";
    bar.setAttribute("aria-valuenow", Math.round(state.cmp.pos * 100));
  }
}

export function startCompare(layer = state.cmp?.layer || "esri-clarity", mode = "swipe", pos = 0.5) {
  const ml = ctx.maplibregl;
  set("cmp", { layer, mode, pos });
  const c = $("#cmpmap");
  c.hidden = false;
  $("#cmpbar").hidden = false;
  if (!cmap) {
    cmap = new ml.Map({ container: c, style: styleFor(layer), interactive: false, attributionControl: false, center: ctx.map.getCenter(), zoom: ctx.map.getZoom(), fadeDuration: 0 });
    cmap.on("style.load", () => { try { cmap.setProjection({ type: state.globe ? "globe" : "mercator" }); } catch {} });
    ctx.map.on("move", sync);
    window.__atlasCompare = cmap;
  } else cmap.setStyle(styleFor(layer));
  sync();
  clip();
  panel();
}

export function stopCompare() {
  if (!state.cmp) return false;
  set("cmp", null);
  $("#cmpmap").hidden = true;
  $("#cmpbar").hidden = true;
  if (cmap) { ctx.map.off("move", sync); cmap.remove(); cmap = null; window.__atlasCompare = null; }
  if (rightKey() === "compare") closeRight("tool");
  return true;
}

export function setPos(p) { if (!state.cmp) return; set("cmp", { ...state.cmp, pos: clamp(p, 0.02, 0.98) }); clip(); }
export function setMode(m) { if (!state.cmp) return; set("cmp", { ...state.cmp, mode: m }); clip(); panel(); }

async function panel() {
  const spec = state.cmp.layer;
  const [id, frame] = spec.split("@");
  const b = openRight({ key: "compare", title: "Compare", snap: "peek", render: () => {}, onClose: (r) => { if (r !== "replaced" && r !== "tool") stopCompare(); } });
  const sel = el("select", { "aria-label": "Layer to compare", onchange: (e) => startCompare(e.target.value, state.cmp.mode, state.cmp.pos) },
    ...CHOICES.filter((x) => raster(x)).map((x) => el("option", { value: x, selected: x === id }, layerName(x))));
  b.append(el("p", el("small", "The left side is the map as it is. The right side (or the lens) shows the layer below. Drag the divider, or press [ and ] to nudge it.")),
    el("label.stack", "Compare with", sel),
    el("div.seg", { role: "group", "aria-label": "Compare mode" },
      el("button", { type: "button", "aria-pressed": state.cmp.mode === "swipe" ? "true" : "false", onclick: () => setMode("swipe") }, "Swipe"),
      el("button", { type: "button", "aria-pressed": state.cmp.mode === "spy" ? "true" : "false", onclick: () => setMode("spy") }, "Spyglass")));
  const l = raster(id);
  if (l?.time) {
    const f = await loadFrames(id);
    const fs = el("select", { "aria-label": "Frame", onchange: (e) => startCompare(e.target.value ? `${id}@${e.target.value}` : id, state.cmp.mode, state.cmp.pos) },
      el("option", { value: "" }, "Latest"), ...f.list.slice().reverse().map((x) => el("option", { value: x, selected: x === frame }, x)));
    b.append(el("label.stack", "Time on the right side", fs));
  }
  b.append(el("div.actions", el("button", { type: "button", onclick: stopCompare }, "Stop comparing")));
}

export function install() {
  const bar = $("#cmpbar");
  let drag = false;
  bar.addEventListener("pointerdown", (e) => { drag = true; bar.setPointerCapture(e.pointerId); });
  bar.addEventListener("pointermove", (e) => { if (!drag) return; const r = $("#mapwrap").getBoundingClientRect(); setPos((e.clientX - r.left) / r.width); });
  bar.addEventListener("pointerup", () => { drag = false; });
  bar.addEventListener("keydown", (e) => { if (e.key === "ArrowLeft") setPos(state.cmp.pos - 0.02); if (e.key === "ArrowRight") setPos(state.cmp.pos + 0.02); });
  $("#mapwrap").addEventListener("mousemove", (e) => { if (state.cmp?.mode === "spy") { const r = $("#mapwrap").getBoundingClientRect(); mouse = [e.clientX - r.left, e.clientY - r.top]; clip(); } });
  bind("C", "Tools", "Compare (swipe)", () => (state.cmp ? stopCompare() : startCompare()));
  bind("Shift+C", "Tools", "Compare (spyglass)", () => (state.cmp ? setMode(state.cmp.mode === "spy" ? "swipe" : "spy") : startCompare(undefined, "spy")));
  bind("[", "Tools", "Nudge the compare divider left", () => { if (!state.cmp) return false; setPos(state.cmp.pos - 0.05); }, { when: () => !!state.cmp, repeat: true });
  bind("]", "Tools", "Nudge the compare divider right", () => { if (!state.cmp) return false; setPos(state.cmp.pos + 0.05); }, { when: () => !!state.cmp, repeat: true });
  // holding Shift during swipe shows the lens
  let held = false;
  window.addEventListener("keydown", (e) => { if (e.key === "Shift" && state.cmp?.mode === "swipe" && !held && !e.target.closest?.("input,textarea")) { held = true; set("cmp", { ...state.cmp, mode: "spy", held: true }); clip(); } });
  window.addEventListener("keyup", (e) => { if (e.key === "Shift" && held) { held = false; if (state.cmp?.held) { set("cmp", { ...state.cmp, mode: "swipe", held: false }); clip(); } } });
  window.addEventListener("resize", clip);
  on("globe", () => { try { cmap?.setProjection({ type: state.globe ? "globe" : "mercator" }); } catch {} });
}

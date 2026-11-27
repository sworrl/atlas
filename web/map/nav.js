// Compass ring, tilt/zoom/3D/globe/fullscreen stack, keyboard navigation and
// the fly-to policy (jump instead under reduced motion).

import { state, ctx, on, set } from "../core/state.js";
import { el, icon, reducedMotion, $ } from "../core/util.js";
import { bind, titleWith } from "../core/keys.js";
import { gridConvergence } from "../core/coords.js";
import { api } from "../core/api.js";
import { setTerrain, toggleGlobe, applyTerrain } from "./map.js";

const dur = (ms) => (reducedMotion() || window.__atlasTest ? 0 : ms);

function deferRepaint(map, ms = 600) {
  if (!window.__atlasTest) return;
  map._frameRequest?.abort();
  const hold = new AbortController();
  map._frameRequest = hold;
  setTimeout(() => { if (map._frameRequest === hold) { map._frameRequest = null; map.triggerRepaint(); } }, ms);
}

export function flyTo(opts) {
  const map = ctx.map;
  if (reducedMotion() || !state.settings.smooth || window.__atlasTest) {
    map.jumpTo(opts);
    deferRepaint(map, 600);
    return;
  }
  const target = { ...opts };
  const dist = opts.center ? map.project(opts.center) : null;
  map.flyTo({ duration: 1800, speed: state.settings.flySpeed || 1.2, curve: 1.42, essential: true, ...target });
  return dist;
}

export function resetEarth() {
  const map = ctx.map;
  const c = map.getCenter();
  const o = { center: [c.lng, Math.max(-50, Math.min(50, c.lat))], zoom: 1.5, bearing: 0, pitch: 0 };
  if (reducedMotion() || !state.settings.smooth || window.__atlasTest) {
    map.jumpTo(o);
    deferRepaint(map, 600);
  } else map.flyTo({ ...o, speed: 1.6, maxDuration: 4000, essential: true });
}

let declination = null; // null unknown, false unavailable, function when present
let sciIndex = null;
async function probeDeclination() {
  // only ask for declination once the science API lists it (gap S-3)
  try {
    sciIndex = sciIndex || (await api("/api/sci/"));
    if (!(sciIndex.endpoints || []).some((e) => e.startsWith("magnetic"))) { declination = false; return; }
    const c = ctx.map.getCenter();
    declination = await api(`/api/sci/magnetic?lat=${c.lat.toFixed(4)}&lon=${c.lng.toFixed(4)}`);
  } catch { declination = false; }
}
export function declinationText() {
  if (declination === false || declination === null) return "Not available yet";
  const d = declination.declination_deg ?? declination.declination;
  return d != null ? `${Math.abs(d).toFixed(2)}° ${d >= 0 ? "E" : "W"}` : "Not available yet";
}
export const declinationValue = () => (declination && declination !== false ? declination.declination_deg ?? declination.declination : null);

function compassTitle() {
  const c = ctx.map.getCenter();
  const g = gridConvergence(c.lat, c.lng);
  return `North up (N). Drag to rotate, double-click to reset tilt.\nGrid convergence ${g.toFixed(3)}° (grid north is ${g >= 0 ? "east" : "west"} of true north)\nMagnetic declination: ${declinationText()}`;
}

function buildControls() {
  const map = ctx.map;
  const host = $("#controls");
  host.innerHTML = "";
  const compass = el("button#compass", { type: "button", "aria-label": "Compass: reset north", title: "", html: `<svg viewBox="0 0 24 24"><use href="#i-compass"/></svg>` });
  const btn = (id, label, ic, fn, shortcutLabel) => el("button", { type: "button", id, "aria-label": label, title: titleWith(label, shortcutLabel || label), html: icon(ic), onclick: fn });
  const loc = btn("btnLocate", "My location", "locate", () => import("../ui/locate.js").then((m) => m.press()), "My location");
  const b3d = btn("btn3d", "3D terrain (paused above z20 for imagery)", "cube", () => toggle3D(), "2D or 3D");
  const gv = btn("btnGround", "Ground-level perspective", "eye", () => toggleGroundView(), "Ground view");
  const wk = btn("btnWalk", "Walk the property (WASD + mouse)", "eye", () => import("./walk.js").then((m) => m.start()), "Walk mode");
  const clr = btn("btnClearAtmo", "Clear atmosphere — peak through haze", "eyeoff", () => import("./sky.js").then((m) => m.toggleClearAtmosphere()), "Clear atmosphere");
  const wx = btn("btnWeather", "Live radar and satellite clouds", "sky", () => import("../ui/weather-view.js").then((m) => m.open()), "Weather");
  const up = btn("btnTiltUp", "Tilt up", "tiltup", () => map.easeTo({ pitch: Math.min(85, map.getPitch() + 15) }), "Tilt up");
  const dn = btn("btnTiltDown", "Tilt down", "tiltdown", () => map.easeTo({ pitch: Math.max(0, map.getPitch() - 15) }), "Top-down view");
  const zin = btn("btnZoomIn", "Zoom in", "plus", () => map.zoomIn(), "Zoom in");
  const zout = btn("btnZoomOut", "Zoom out", "minus", () => map.zoomOut(), "Zoom out");
  const glb = btn("btnGlobe", "Globe at overview / flat when zoomed in", "globe", () => toggleGlobe(), "Globe or flat map");
  const fs = btn("btnFull", "Full screen", "fullscreen", () => toggleFullscreen(), "Full screen");
  const ex = btn("btnExport", "Export branded view (PNG / WebP / SVG)", "download", () => import("../ui/export-view.js").then((m) => m.openExport()), "Export view");
  const wg = btn("btnWebGPU", "WebGPU display pipeline (sharpen + atmospheric grade)", "bolt", async (e) => {
    const b = e.currentTarget;
    const m = await import("../core/webgpu.js");
    const on = await m.togglePost(map);
    b.classList.toggle("webgpu-on", on);
    b.setAttribute("aria-pressed", String(on));
    b.title = on ? "WebGPU display pipeline — ON (click to turn off)" : "WebGPU display pipeline — OFF (click to turn on)";
    const t = await import("../ui/toast.js");
    if (!m.WebGPU.supported) t.toast("WebGPU is not available in this browser: " + (m.WebGPU.error || "no adapter"));
    else t.toast(on ? "WebGPU display pipeline enabled." : "WebGPU display pipeline disabled.");
  }, "WebGPU");
  wg.setAttribute("aria-pressed", "false");
  if (!navigator.gpu) { wg.disabled = true; wg.title = "WebGPU is not available in this browser"; }
  host.append(
    compass,
    el("div.cgroup", loc),
    el("div.cgroup", b3d, gv, wk, clr, wx, up, dn),
    el("div.cgroup", zin, zout),
    el("div.cgroup", glb, fs, ex, wg),
  );
  const syncButtons = () => {
    b3d.setAttribute("aria-pressed", state.terrain.on ? "true" : "false");
    gv.setAttribute("aria-pressed", state.groundView ? "true" : "false");
    glb.setAttribute("aria-pressed", state.globe ? "true" : "false");
  };
  on("terrain", syncButtons); on("groundView", syncButtons); on("globe", syncButtons); syncButtons();

  // compass: rotate with the map; click north-up; drag rotates; dblclick resets tilt
  const svg = compass.querySelector("svg");
  const rot = () => { svg.style.transform = `rotate(${-map.getBearing()}deg)`; };
  map.on("rotate", rot); rot();
  let drag = null, moved = false;
  compass.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, b: map.getBearing() }; moved = false; compass.setPointerCapture(e.pointerId); });
  compass.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    if (Math.abs(dx) > 3) moved = true;
    if (moved) map.setBearing(drag.b - dx * 1.5);
  });
  compass.addEventListener("pointerup", () => { if (drag && !moved) map.easeTo({ bearing: 0, duration: dur(500) }); drag = null; });
  compass.addEventListener("click", () => { if (!moved) map.easeTo({ bearing: 0, duration: dur(500) }); moved = false; });
  compass.addEventListener("dblclick", () => map.easeTo({ pitch: 0, bearing: 0, duration: dur(400) }));
  const setTitle = () => { compass.title = compassTitle(); };
  map.on("moveend", setTitle); setTitle();
  compass.addEventListener("mouseenter", setTitle);
}

export function toggle3D() {
  const map = ctx.map;
  const on = !state.terrain.on;
  setTerrain(on, { user: true });
  if (on && map.getPitch() < 30) map.easeTo({ pitch: 60, duration: dur(800) });
  if (!on) map.easeTo({ pitch: 0, duration: dur(500) });
}

let prevViewBeforeGround = null;
export function toggleGroundView(lnglat) {
  const map = ctx.map;
  const next = !state.groundView;
  set("groundView", next);
  if (next) {
    prevViewBeforeGround = {
      center: map.getCenter().toArray(),
      zoom: map.getZoom(),
      pitch: map.getPitch(),
      bearing: map.getBearing(),
    };
    setTerrain(true, { user: true });
    const target = lnglat || map.getCenter().toArray();
    map.easeTo({
      center: target,
      zoom: Math.max(map.getZoom(), 16.2),
      pitch: 82,
      duration: dur(900),
    });
  } else {
    if (prevViewBeforeGround) {
      map.easeTo({
        zoom: Math.min(prevViewBeforeGround.zoom, 13.5),
        pitch: Math.min(prevViewBeforeGround.pitch, 45),
        duration: dur(700),
      });
    } else {
      map.easeTo({ pitch: 0, zoom: Math.min(map.getZoom(), 13), duration: dur(600) });
    }
  }
}

export function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}

function installKeys() {
  const map = ctx.map;
  const pan = (dx, dy) => map.panBy([dx, dy], { duration: dur(200) });
  bind("ArrowLeft", "Navigation", "Pan left", () => pan(-100, 0), { repeat: true });
  bind("ArrowRight", "Navigation", "Pan right", () => pan(100, 0), { repeat: true });
  bind("ArrowUp", "Navigation", "Pan up", () => pan(0, -100), { repeat: true });
  bind("ArrowDown", "Navigation", "Pan down", () => pan(0, 100), { repeat: true });
  bind("Shift+ArrowLeft", "Navigation", "Rotate left", () => map.easeTo({ bearing: map.getBearing() - 15, duration: dur(200) }), { repeat: true });
  bind("Shift+ArrowRight", "Navigation", "Rotate right", () => map.easeTo({ bearing: map.getBearing() + 15, duration: dur(200) }), { repeat: true });
  bind("Shift+ArrowUp", "Navigation", "Tilt up", () => map.easeTo({ pitch: Math.min(85, map.getPitch() + 10), duration: dur(200) }), { repeat: true });
  bind("Shift+ArrowDown", "Navigation", "Tilt down", () => map.easeTo({ pitch: Math.max(0, map.getPitch() - 10), duration: dur(200) }), { repeat: true });
  bind(["=", "Shift+=", "+"], "Navigation", "Zoom in", () => map.zoomIn({ duration: dur(200) }), { repeat: true });
  bind(["-", "Shift+-"], "Navigation", "Zoom out", () => map.zoomOut({ duration: dur(200) }), { repeat: true });
  bind("N", "Navigation", "North up", () => map.easeTo({ bearing: 0, duration: dur(400) }));
  bind("U", "Navigation", "Top-down view", () => map.easeTo({ pitch: 0, duration: dur(400) }));
  bind("R", "Navigation", "Whole Earth", () => resetEarth());
  bind("3", "Navigation", "2D or 3D", () => toggle3D());
  bind("Shift+G", "Navigation", "Globe or flat map", () => toggleGlobe());
  bind("F", "Navigation", "Full screen", () => toggleFullscreen());
  bind("Shift+M", "Navigation", "My location", () => import("../ui/locate.js").then((m) => m.press()));
}

export function install() {
  installKeys();
  buildControls();
  const map = ctx.map;
  map.getCanvas().addEventListener("wheel", (e) => { if (map.isMoving()) { e.preventDefault(); e.stopImmediatePropagation(); map.stop(); } }, { passive: false, capture: true });
  // Terrain turns on when tilted past 20 degrees, unless the user switched it off.
  map.on("pitchend", () => {
    if (map.getPitch() > 20 && !state.terrain.on && !state.terrain.touched) setTerrain(true);
  });
  map.on("pitch", () => {
    if (map.getPitch() > 20 && !state.terrain.on && !state.terrain.touched) setTerrain(true);
  });
  probeDeclination();
  map.on("moveend", () => { if (declination) probeDeclination(); });
}


// Smart chrome: decides what the map UI should show, and when.
//
// The rules are deliberately contextual, the way Google Maps and Google Earth
// behave: browsing chrome appears while you are browsing and gets out of the
// way the moment it is not the thing you need.
//
//  - Category chips are only for browsing. They slide away while the map is
//    moving, while a panel or the dock is open, while you are searching, and
//    while a drawing/measuring/journey tool owns the map.
//  - Search suggestions close as soon as the map is touched.
//  - Once you have actually moved the map, idle chrome (top bar, rail, status,
//    controls, basemap chip) fades after a few seconds. Any pointer or key
//    brings it straight back. Panels and open tools keep it awake.
//  - Phones behave the same, but more patiently, and a browsing sheet drops to
//    its peek height as soon as you start dragging the map.
//  - A 3D journey is immersive: everything except its own HUD and Street View
//    dock gets out of the way. Esc stops the journey; \ hides or shows the
//    whole interface on demand.
//
// Settings > Interface can turn the idle fade off, and the eye button in the
// map controls (or \) hides the interface immediately.

import { $, el, icon, isPhone } from "../core/util.js";
import { state, ctx, on } from "../core/state.js";
import { bind } from "../core/keys.js";
import { leftOpen, rightKey, dockOpen, modalOpen, collapseToPeek } from "./panels.js";
import { onSimUpdate, stopSimulation } from "../tools/journey-sim.js";
const IDLE_MS = 6500;
const PHONE_IDLE_MS = 14000;
const MOVE_GRACE_MS = 450;

let installed = false;
let idleTimer = 0;
let moveTimer = 0;
let resizeRaf = 0;
let suppressMoveUntil = 0;
let hovering = false;
let mapIntent = false;
let manualHidden = false;
let journeyActive = false;
let hintEl = null;
let evalCount = 0;
let wakeCount = 0;
let pointerMoves = 0;
let idleDueAt = 0;
let idleFired = 0;
let idleMisses = [];
let lastClear = "";

// Hiding the status bar or phone tab rail gives the map that space back, so
// tell MapLibre to re-measure instead of leaving a letterbox strip.
function resizeMapSoon() {
  cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(() => {
    // MapLibre emits a synthetic move when its canvas is re-measured. Do not
    // let our own resize count as the user moving the map.
    suppressMoveUntil = performance.now() + 180;
    try { ctx.map?.resize(); } catch {}
  });
}

const autoHideOn = () => state.settings.autoHideChrome !== false;

function searchEngaged() {
  const q = $("#q"), s = $("#suggest");
  return !!((q && document.activeElement === q) || (s && !s.hidden));
}

function panelEngaged() {
  return !!(leftOpen() || rightKey() || dockOpen() || modalOpen());
}

// Category chips are for browsing. Keep them beside a category results list
// (so switching categories is one click), but clear them away for every other
// panel, for search, and for tools that own the map.
function chipsBlocked() {
  const l = leftOpen();
  return (!!l && l !== "results") || !!rightKey() || dockOpen() || modalOpen();
}

function toolEngaged() {
  return !!state.tool || journeyActive;
}

function idleBlockers() {
  const out = [];
  if (!autoHideOn()) out.push("auto-hide off");
  if (!mapIntent) out.push("no map intent");
  if (manualHidden) out.push("manual hidden");
  if (journeyActive) out.push("journey");
  if (panelEngaged()) out.push("panel");
  if (searchEngaged()) out.push("search");
  if (toolEngaged()) out.push("tool");
  if (hovering) out.push("hovering");
  if (document.body.classList.contains("map-moving")) out.push("map moving");
  return out;
}

function canIdle() {
  return idleBlockers().length === 0;
}

function clearIdle(reason = "?") {
  const wasIdle = document.body.classList.contains("chrome-idle");
  if (wasIdle || idleTimer) lastClear = reason + " @" + Math.round(performance.now());
  clearTimeout(idleTimer);
  idleTimer = 0;
  document.body.classList.remove("chrome-idle");
  if (wasIdle) resizeMapSoon();
}

function armIdle() {
  if (document.body.classList.contains("chrome-idle")) return;
  if (!canIdle()) {
    clearTimeout(idleTimer);
    idleTimer = 0;
    document.body.classList.remove("chrome-idle");
    return;
  }
  // Chatty re-evaluations (map events, mutations) must not postpone the fade;
  // only real user activity calls wake(), which clears and re-arms this timer.
  if (idleTimer) return;
  const wait = isPhone() ? PHONE_IDLE_MS : IDLE_MS;
  idleDueAt = performance.now() + wait;
  idleTimer = setTimeout(() => {
    idleTimer = 0;
    idleDueAt = 0;
    idleFired++;
    const blockers = idleBlockers();
    if (blockers.length) idleMisses.push({ at: Math.round(performance.now()), blockers });
    if (!blockers.length) { document.body.classList.add("chrome-idle"); resizeMapSoon(); }
  }, wait);
}

// Re-evaluate the contextual rules (and restart the idle clock if appropriate).
export function evaluate() {
  evalCount++;
  const chipsAway = chipsBlocked() || searchEngaged() || toolEngaged() ||
    document.body.classList.contains("map-moving") || journeyActive;
  document.body.classList.toggle("chips-away", chipsAway);
  if (!canIdle()) clearIdle("evaluate:" + idleBlockers().join(","));
  else armIdle();
}

// Show the chrome now. Used by any pointer or key activity.
export function wake() {
  wakeCount++;
  if (manualHidden) return;
  clearIdle("wake");
  if (!installed) return;
  evaluate();
}

export function isInterfaceHidden() {
  return manualHidden || document.body.classList.contains("chrome-idle");
}

export function chromeDebug() {
  return {
    evalCount,
    wakeCount,
    pointerMoves,
    mapIntent,
    hovering,
    manualHidden,
    journeyActive,
    autoHide: autoHideOn(),
    panel: panelEngaged(),
    search: searchEngaged(),
    tool: toolEngaged(),
    mapMoving: document.body.classList.contains("map-moving"),
    idle: document.body.classList.contains("chrome-idle"),
    timer: Boolean(idleTimer),
    idleDueAt: Math.round(idleDueAt),
    idleFired,
    idleMisses: idleMisses.slice(-3),
    blockers: idleBlockers(),
    lastClear,
    now: Math.round(performance.now()),
    visibility: document.visibilityState,
  };
}

// Explicitly hide/show the interface (eye button, \, or Escape).
export function toggleInterface(force) {
  const next = force == null ? !manualHidden : !!force;
  if (next === manualHidden) return next;
  manualHidden = next;
  document.body.classList.toggle("chrome-hidden", manualHidden);
  document.body.classList.remove("chrome-idle");
  resizeMapSoon();
  if (manualHidden) {
    closeSuggestions();
    ensureHint();
  } else {
    wake();
  }
  return manualHidden;
}

function ensureHint() {
  if (hintEl?.isConnected) return;
  hintEl = el("button#chromehint", {
    type: "button",
    title: "Show the map interface (\\)",
    onclick: () => toggleInterface(false),
  }, el("span", "Interface hidden"), el("kbd", "\\"), el("span", "to show"));
  document.body.append(hintEl);
}

function closeSuggestions() {
  const box = $("#suggest");
  if (box && !box.hidden) {
    box.hidden = true;
    $("#q")?.setAttribute("aria-expanded", "false");
  }
  const q = $("#q");
  if (q && document.activeElement === q) q.blur();
}

function installMapRules() {
  const map = ctx.map;
  if (!map) return 0;

  map.on("movestart", () => {
    if (journeyActive || performance.now() < suppressMoveUntil) return;
    mapIntent = true;
    clearTimeout(moveTimer);
    document.body.classList.add("map-moving");
    closeSuggestions();
    if (isPhone()) collapseToPeek();
    clearIdle("movestart");
    evaluate();
  });

  map.on("moveend", () => {
    if (journeyActive || performance.now() < suppressMoveUntil) return;
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      document.body.classList.remove("map-moving");
      evaluate();
    }, MOVE_GRACE_MS);
  });

  map.on("click", () => {
    mapIntent = true;
    closeSuggestions();
    if (isPhone()) collapseToPeek();
    wake();
  });

  map.on("wheel", () => {
    mapIntent = true;
    wake();
  });
  return 1;
}

function watch(el, attrs = ["hidden"]) {
  if (!el || !window.MutationObserver) return;
  new MutationObserver(() => evaluate()).observe(el, { attributes: true, attributeFilter: attrs });
}

function bindActivity() {
  const wakeSoon = () => wake();
  let lastMove = 0;
  window.addEventListener("pointermove", (e) => {
    pointerMoves++;
    const t = e.target;
    hovering = t instanceof Element && !!t.closest("#top, #rail, #status, #controls, #basechip, .panel, #dock, #chromehint");
    const now = performance.now();
    if (now - lastMove < 80) return;
    lastMove = now;
    wake();
  }, { passive: true });
  window.addEventListener("pointerdown", wakeSoon, { passive: true });
  window.addEventListener("pointerleave", () => { hovering = false; wake(); }, { passive: true });
  window.addEventListener("wheel", () => { mapIntent = true; wake(); }, { passive: true });
  window.addEventListener("touchstart", () => { mapIntent = true; wake(); }, { passive: true });
  window.addEventListener("keydown", wakeSoon);
  window.addEventListener("blur", () => { hovering = false; });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) wake(); });

  const q = $("#q");
  q?.addEventListener("focus", () => wake());
  q?.addEventListener("input", () => { evaluate(); wake(); });
  q?.addEventListener("blur", () => setTimeout(evaluate, 180));

  watch($("#suggest"));
  watch($("#modal"));
  watch($("#dock"));
  watch($("#left"));
  watch($("#right"));

  // Opening a panel is an explicit request for UI, even if it was hidden.
  const panelOpened = (id) => {
    if (id) closeSuggestions();
    if (manualHidden) toggleInterface(false);
    evaluate();
  };
  on("leftPanel", panelOpened);
  on("rightPanel", panelOpened);
  on("dock", panelOpened);
  on("tool", evaluate);
  on("settings", evaluate);
}

function addControlButton() {
  const controls = $("#controls");
  if (!controls || $("#btnChrome")) return;
  controls.append(el("div.cgroup",
    el("button", {
      id: "btnChrome",
      type: "button",
      "aria-label": "Hide interface",
      title: "Hide interface (\\)",
      html: icon("eyeoff"),
      onclick: () => toggleInterface(true),
    })
  ));
}

export function install() {
  if (installed) return;
  installed = true;
  if (window.__atlasTest) window.__atlasChromeDebug = chromeDebug;
  bindActivity();
  addControlButton();
  if (!installMapRules()) {
    // The map can appear a tick after boot; retry once it exists.
    const retry = setInterval(() => { if (installMapRules()) clearInterval(retry); }, 250);
    setTimeout(() => clearInterval(retry), 15000);
  }

  onSimUpdate((s) => {
    const active = !!s.active;
    if (active === journeyActive) return;
    journeyActive = active;
    document.body.classList.toggle("journey-active", active);
    resizeMapSoon();
    if (active) {
      clearIdle();
      document.body.classList.remove("map-moving");
      closeSuggestions();
      if (manualHidden) toggleInterface(false);
    }
    evaluate();
  });

  bind("Escape", "Navigation", "Show the interface or stop the 3D journey", () => {
    if (journeyActive) { stopSimulation(); return true; }
    if (manualHidden) { toggleInterface(false); return true; }
    return false;
  }, { allowInInput: true });

  bind("\\", "Navigation", "Show or hide the map interface", () => toggleInterface());

  evaluate();
}

// First-person walk mode: place the observer on the ground, WASD + mouse look.
// Uses MapLibre's free camera so the eye can sit at 1.7 m regardless of zoom.

import { state, ctx } from "../core/state.js";
import { el } from "../core/util.js";
import { toFeatures } from "../places/store.js";
import { sample } from "../core/terrain-sample.js";
import { cameraAltitude } from "./map.js";
import { toast } from "../ui/toast.js";

let active = null;

function groundAt(lng, lat) {
  const m = ctx.map;
  let e = null;
  try { e = m.queryTerrainElevation?.([lng, lat]); } catch {}
  if (!Number.isFinite(e) || e <= 0.5) {
    const s = sample(lng, lat);
    if (s && !s.pending && Number.isFinite(s.elev)) e = s.elev;
  }
  return Number.isFinite(e) ? e : 1534;
}

function inside(lng, lat, ring) {
  let ok = false, j = ring.length - 1;
  for (let i = 0; i < ring.length; i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if (((yi > lat) !== (yj > lat)) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) ok = !ok;
    j = i;
  }
  return ok;
}

export function start(center) {
  if (active) return stop();
  const map = ctx.map;
  const startLL = center || map.getCenter().toArray();
  const saved = { center: map.getCenter().toArray(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch(), maxZoom: map.getMaxZoom() };
  let lng = startLL[0], lat = startLL[1];
  let bearing = map.getBearing() || 90;
  let pitch = 84;
  const walkZoom = 22.0;             // eye height ~1.7 m at this latitude
  map.setMaxZoom(25);
  let dragging = false, lastX = 0, lastY = 0, raf = 0, lastT = performance.now();
  let vx = 0, vy = 0; // smoothed local movement
  let alt = 0;

  // Obstacles: building footprints and solid structure parts.
  const obstacles = [];
  for (const f of toFeatures(true)) {
    const k = f.properties?.kind;
    if ((k === "structure" || k === "structure-part") && (f.properties.height_ft || 0) > 0 && f.geometry?.type === "Polygon") {
      obstacles.push(f.geometry.coordinates[0]);
    }
  }
  const blocked = (lo, la) => obstacles.some((r) => inside(lo, la, r));
  // If the requested point is inside a building, step outward to the first clear spot.
  if (blocked(lng, lat)) {
    outer: for (let r = 8; r <= 90; r += 6) {
      for (let k = 0; k < 16; k++) {
        const a = (k / 16) * Math.PI * 2;
        const lo = lng + (Math.sin(a) * r) / (111320 * Math.cos(lat * Math.PI / 180));
        const la = lat + (Math.cos(a) * r) / 111320;
        if (!blocked(lo, la)) { lng = lo; lat = la; break outer; }
      }
    }
  }

  const hud = el("div", { id: "walkHud" },
    el("strong", "Walk mode"),
    el("span", "WASD move · mouse look · Shift run · Esc exit"),
  );
  const dot = el("div", { id: "walkDot" });
  document.body.append(hud, dot);
  document.body.classList.add("walk-mode");
  import("../ui/panels.js").then((p) => p.closeRight("tool")).catch(() => {});

  map.dragPan.disable(); map.dragRotate.disable(); map.scrollZoom.disable(); map.touchZoomRotate.disable();
  map.doubleClickZoom.disable();
  const canvas = map.getCanvas();
  canvas.style.cursor = "crosshair";
  try { canvas.requestPointerLock?.()?.catch?.(() => {}); } catch {}

  const setCamera = () => {
    map.setCenter([lng, lat]);
    map.setBearing(bearing);
    map.setPitch(pitch);
  };
  map.jumpTo({ center: [lng, lat], zoom: walkZoom, pitch, bearing });

  const keys = new Set();
  const kd = (e) => {
    const k = e.key.toLowerCase();
    if (["w", "a", "s", "d", "shift", "arrowup", "arrowdown", "arrowleft", "arrowright", " "].includes(k)) {
      e.preventDefault(); e.stopPropagation();
    }
    if (k === "escape") { stop(); return; }
    keys.add(k);
  };
  const ku = (e) => {
    const k = e.key.toLowerCase();
    if (["w", "a", "s", "d", "shift", "arrowup", "arrowdown", "arrowleft", "arrowright", " "].includes(k)) {
      e.preventDefault(); e.stopPropagation();
    }
    keys.delete(k);
  };

  const look = (dx, dy) => {
    bearing = (bearing + dx * 0.14 + 360) % 360;
    pitch = Math.max(25, Math.min(89, pitch - dy * 0.10));
  };
  const mm = (e) => {
    if (document.pointerLockElement === canvas) look(e.movementX || 0, e.movementY || 0);
    else if (dragging) look(e.clientX - lastX, e.clientY - lastY), (lastX = e.clientX), (lastY = e.clientY);
  };
  const md = (e) => { dragging = true; lastX = e.clientX; lastY = e.clientY; };
  const mu = () => { dragging = false; };

  const tick = (t) => {
    raf = requestAnimationFrame(tick);
    window.__walkFrames = (window.__walkFrames || 0) + 1;
    const dt = Math.min(0.05, Math.max(0.001, (t - lastT) / 1000)); lastT = t;
    const f = (keys.has("w") || keys.has("arrowup") ? 1 : 0) - (keys.has("s") || keys.has("arrowdown") ? 1 : 0);
    const r = (keys.has("d") || keys.has("arrowright") ? 1 : 0) - (keys.has("a") || keys.has("arrowleft") ? 1 : 0);
    const speed = (keys.has("shift") ? 6.2 : 2.1);
    const br = bearing * Math.PI / 180;
    const fx = Math.sin(br), fy = Math.cos(br);
    const rx = Math.cos(br), ry = -Math.sin(br);
    vx += ((r * rx + f * fx) * speed - vx) * Math.min(1, dt * 12);
    vy += ((r * ry + f * fy) * speed - vy) * Math.min(1, dt * 12);
    if (Math.abs(vx) + Math.abs(vy) > 0.001) {
      const cos = Math.cos(lat * Math.PI / 180) || 1;
      const nlo = lng + vx * dt / (111320 * cos);
      const nla = lat + vy * dt / 111320;
      if (!blocked(nlo, nla)) { lng = nlo; lat = nla; }
      else if (!blocked(nlo, lat)) lng = nlo;
      else if (!blocked(lng, nla)) lat = nla;
    }
    alt = cameraAltitude();
    setCamera();
  };

  window.addEventListener("keydown", kd, true);
  window.addEventListener("keyup", ku, true);
  document.addEventListener("mousemove", mm);
  document.addEventListener("mousedown", md);
  document.addEventListener("mouseup", mu);
  raf = requestAnimationFrame(tick);

  function stop() {
    cancelAnimationFrame(raf);
    window.removeEventListener("keydown", kd, true);
    window.removeEventListener("keyup", ku, true);
    document.removeEventListener("mousemove", mm);
    document.removeEventListener("mousedown", md);
    document.removeEventListener("mouseup", mu);
    if (document.pointerLockElement === canvas) document.exitPointerLock?.();
    map.dragPan.enable(); map.dragRotate.enable(); map.scrollZoom.enable(); map.touchZoomRotate.enable();
    map.doubleClickZoom.enable();
    map.setMaxZoom(saved.maxZoom);
    canvas.style.cursor = "";
    hud.remove(); dot.remove();
    document.body.classList.remove("walk-mode");
    map.jumpTo({ center: saved.center, zoom: saved.zoom, bearing: saved.bearing, pitch: saved.pitch });
    active = null;
    window.__atlasWalk = null;
    toast("Walk mode ended.");
  }

  active = { stop, get: () => ({ lng, lat, alt, bearing, pitch, zoom: map.getZoom(), frames: window.__walkFrames || 0 }) };
  window.__atlasWalk = { get: active.get, stop, obstacles: obstacles.length, keys: () => [...keys], frames: () => window.__walkFrames || 0 };
}





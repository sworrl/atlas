// The one clock for the whole page. Radar, GOES, GIBS, POI validity, sun,
// terminator, sky and satellites all read `now()`. Also holds the frame lists
// of time layers and drives playback.

import { state, ctx, patch, on, emit } from "../core/state.js";
import { api } from "../core/api.js";
import { raster, parseFrame } from "../core/catalog.js";
import { setFrame } from "../map/layers.js";

export const frames = {}; // id -> {list:[oldest..newest], times:[ms], step, fmt, at}

export const now = () => (state.clock.live ? Date.now() : state.clock.t);

export function setClock(ms, detail) {
  patch("clock", { live: false, t: Math.round(ms) }, detail);
}
export function goLive() {
  patch("clock", { live: true, t: Date.now(), playing: false });
}

export const timeLayers = () => state.overlays.filter((o) => o.visible !== false && raster(o.id)?.time).map((o) => o.id);

export async function loadFrames(id, force) {
  const l = raster(id);
  if (!l?.time) return null;
  const f = frames[id];
  if (f && !force && Date.now() - f.at < Math.min(120000, l.time.step_s * 1000)) return f;
  try {
    const r = await api(`/api/frames/${id}`);
    const list = (r.frames || []).slice().reverse();
    frames[id] = { list, times: list.map((s) => parseFrame(r.format, s)), step: r.step_s * 1000, fmt: r.format, at: Date.now() };
    emit("frames", id);
  } catch (e) {
    frames[id] = frames[id] || { list: [], times: [], step: l.time.step_s * 1000, fmt: l.time.format, at: Date.now() };
  }
  return frames[id];
}

// Newest frame at or before `ms` (the frame that was current then).
export function frameAt(id, ms = now()) {
  const f = frames[id];
  if (!f || !f.list.length) return null;
  if (state.clock.live) return f.list[f.list.length - 1];
  let best = 0;
  for (let i = 0; i < f.times.length; i++) if (f.times[i] <= ms + 1000) best = i;
  return f.list[best];
}
export function frameIndexAt(id, ms = now()) {
  const fr = frameAt(id, ms);
  return fr ? frames[id].list.indexOf(fr) : -1;
}

export async function applyFrames() {
  for (const id of timeLayers()) {
    await loadFrames(id);
    const fr = frameAt(id);
    if (fr) setFrame(id, fr);
  }
  emit("framesApplied");
}

// The primary time layer drives play/step: the topmost visible one.
export const primary = () => timeLayers()[0] || null;

export function stepFrame(dir) {
  const id = primary();
  if (!id || !frames[id]?.list.length) return false;
  const f = frames[id];
  let i = frameIndexAt(id);
  if (state.clock.live) i = f.list.length - 1;
  const j = Math.max(0, Math.min(f.list.length - 1, i + dir));
  setClock(f.times[j]);
  return true;
}

export function stepDay(dir) {
  setClock(now() + dir * 86400000);
}

// ---------- playback ----------
let playTimer = null;
export const LOOP_FRAMES = 12;

export function loopWindow(id = primary()) {
  const f = frames[id];
  if (!f) return [];
  const n = f.step >= 86400000 ? f.list.length : Math.min(LOOP_FRAMES, f.list.length);
  return f.times.slice(f.times.length - n);
}

export async function play() {
  const id = primary();
  if (!id) { emit("needTimeLayer"); return false; }
  await loadFrames(id);
  const win = loopWindow(id);
  if (win.length < 2) return false;
  patch("clock", { playing: true, buffering: 0 });
  const { preloadLoop } = await import("./preload.js");
  const ok = await preloadLoop(win, (p) => patch("clock", { buffering: p }, "buffer"));
  if (!state.clock.playing) return false;
  patch("clock", { buffering: 1 }, "buffer");
  let i = Math.max(0, win.indexOf(win.find((t) => t >= now() - 1000)));
  if (state.clock.live || i < 0 || i >= win.length - 1) i = 0;
  const base = 500;
  let next = performance.now() + base / state.clock.speed;
  setClock(win[i], "play");
  const tick = () => {
    if (!state.clock.playing) return;
    const nowMs = performance.now();
    const w = loopWindow(id);
    i++;
    let hold = 0;
    if (i >= w.length) {
      if (!state.clock.loop) { pause(); return; }
      i = 0;
    }
    setClock(w[i], "play");
    if (i === w.length - 1) hold = 1500;
    const step = base / state.clock.speed + hold;
    next += step;
    if (next - nowMs < step - 25) next = nowMs + step;
    playTimer = setTimeout(tick, Math.max(0, next - performance.now()));
  };
  playTimer = setTimeout(tick, Math.max(0, next - performance.now()));
  return ok;
}

export function pause() {
  clearTimeout(playTimer);
  playTimer = null;
  patch("clock", { playing: false });
}

export function togglePlay() {
  if (state.clock.playing) pause(); else play();
}

export function setSpeed(s) { patch("clock", { speed: s }); }

export function install() {
  on("clock", (_, why) => { if (why !== "buffer") applyFrames(); });
  on("overlays", () => applyFrames());
  // keep live frames fresh
  setInterval(() => {
    for (const id of timeLayers()) loadFrames(id).then(() => { if (state.clock.live) { const fr = frameAt(id); if (fr) setFrame(id, fr); } });
    if (state.clock.live) emit("clock", "tick");
  }, 60000);
}

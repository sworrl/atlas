// Timeline strip in the bottom dock: ticks where visible time layers have
// frames, play/pause, step, speed, loop, Live, local/UTC, frame age, and the
// GIBS daily date picker.

import { state, on, setSetting } from "../core/state.js";
import { el, icon, ago, $ } from "../core/util.js";
import { raster } from "../core/catalog.js";
import { registerDockTab, showDock, hideDock, dockOpen } from "../ui/panels.js";
import { frames, now, setClock, goLive, timeLayers, primary, togglePlay, stepFrame, stepDay, setSpeed, frameAt, loadFrames, applyFrames } from "./clock.js";
import { patch } from "../core/state.js";
import { toast } from "../ui/toast.js";

let root, track, whenEl, ageEl, playBtn, speedSel, loopCb, liveBtn, utcBtn, buf, gibsBox;

export function fmtTime(ms, utc = state.settings.utc) {
  const d = new Date(ms);
  if (utc) return d.toISOString().slice(0, 16).replace("T", " ") + "Z";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function render(node) {
  root = node;
  playBtn = el("button.ib", { type: "button", "aria-label": "Play", title: "Play or pause (Space)", html: icon("play"), onclick: () => togglePlay() });
  const prev = el("button.ib", { type: "button", "aria-label": "Previous frame", title: "Previous frame (,)", html: icon("prev"), onclick: () => stepFrame(-1) || stepDay(-1) });
  const next = el("button.ib", { type: "button", "aria-label": "Next frame", title: "Next frame (.)", html: icon("next"), onclick: () => stepFrame(1) || stepDay(1) });
  speedSel = el("select", { "aria-label": "Speed", title: "Playback speed", onchange: () => setSpeed(+speedSel.value) },
    ...[0.5, 1, 2, 4].map((s) => el("option", { value: s, selected: s === 1 }, s + "x")));
  loopCb = el("input", { type: "checkbox", checked: true, onchange: () => patch("clock", { loop: loopCb.checked }) });
  liveBtn = el("button.btn", { type: "button", title: "Back to live (End)", onclick: () => goLive() }, "Live");
  utcBtn = el("button.btn", { type: "button", title: "Show times in UTC or local time", onclick: () => { setSetting("utc", !state.settings.utc); update(); } }, "UTC");
  whenEl = el("span.when", { "aria-live": "off" });
  ageEl = el("small.age");
  gibsBox = el("span.gibs", { hidden: true });
  buf = el("div.tl-buf", { title: "Loading frames" }, el("i"));
  track = el("div.tl-track", { role: "slider", tabindex: 0, "aria-label": "Time", "aria-valuetext": "" });
  root.append(el("div.tl",
    el("div.tl-row", playBtn, prev, next, speedSel, el("label.row", { style: { margin: 0 } }, loopCb, "Loop"), liveBtn, utcBtn, whenEl, ageEl, gibsBox),
    buf, track,
  ));
  let dragging = false;
  const seek = (e) => {
    const r = track.getBoundingClientRect();
    const [t0, t1] = range();
    const t = t0 + ((e.clientX - r.left) / r.width) * (t1 - t0);
    // snap to the nearest frame of the primary layer
    const id = primary();
    const f = frames[id];
    if (f?.times.length) {
      let best = f.times[0];
      for (const x of f.times) if (Math.abs(x - t) < Math.abs(best - t)) best = x;
      setClock(best);
    } else setClock(t);
  };
  track.addEventListener("pointerdown", (e) => { dragging = true; track.setPointerCapture(e.pointerId); seek(e); });
  track.addEventListener("pointermove", (e) => { if (dragging) seek(e); });
  track.addEventListener("pointerup", () => { dragging = false; });
  track.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") { stepFrame(-1); e.preventDefault(); }
    if (e.key === "ArrowRight") { stepFrame(1); e.preventDefault(); }
  });
}

function range() {
  let t0 = Infinity, t1 = -Infinity;
  for (const id of timeLayers()) {
    const f = frames[id];
    if (!f?.times.length) continue;
    t0 = Math.min(t0, f.times[0]); t1 = Math.max(t1, f.times[f.times.length - 1]);
  }
  if (!isFinite(t0)) { t1 = Date.now(); t0 = t1 - 86400000; }
  const pad = Math.max(60000, (t1 - t0) * 0.01);
  return [t0 - pad, t1 + pad];
}

function drawTicks() {
  if (!track) return;
  track.innerHTML = "";
  const [t0, t1] = range();
  const pos = (t) => ((t - t0) / (t1 - t0)) * 100 + "%";
  const ids = timeLayers();
  ids.forEach((id, k) => {
    const f = frames[id];
    if (!f) return;
    for (const t of f.times) track.append(el("i", { class: "tick" + (k ? " l2" : ""), style: { left: pos(t) } }));
  });
  // a few labels
  const span = t1 - t0, n = 5;
  for (let i = 1; i < n; i++) {
    const t = t0 + (span * i) / n;
    track.append(el("span.lbl", { style: { left: pos(t) } }, span > 3 * 86400000 ? new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: state.settings.utc ? "UTC" : undefined }) : fmtTime(t).replace(/^.*?, /, "")));
  }
  track.append(el("i.cursor", { style: { left: pos(now()) } }));
}

function update(why) {
  if (!root) return;
  const t = now();
  whenEl.textContent = (state.clock.live ? "Live: " : "") + fmtTime(t);
  utcBtn.textContent = state.settings.utc ? "UTC" : "Local";
  utcBtn.setAttribute("aria-pressed", state.settings.utc ? "true" : "false");
  liveBtn.classList.toggle("primary", state.clock.live);
  liveBtn.setAttribute("aria-pressed", state.clock.live ? "true" : "false");
  playBtn.innerHTML = icon(state.clock.playing ? "pause" : "play");
  playBtn.setAttribute("aria-label", state.clock.playing ? "Pause" : "Play");
  const id = primary();
  if (id) {
    const fr = frameAt(id), f = frames[id];
    const ft = fr ? f.times[f.list.indexOf(fr)] : null;
    ageEl.textContent = ft ? `${raster(id)?.name}: frame ${ago(ft)}` : "";
  } else ageEl.textContent = "Turn on radar, GOES or GIBS imagery to animate.";
  $("i", buf).style.width = Math.round((state.clock.buffering ?? (state.clock.playing ? 0 : 1)) * 100) + "%";
  buf.hidden = !state.clock.playing && (state.clock.buffering ?? 1) >= 1;
  track.setAttribute("aria-valuetext", fmtTime(t));
  if (why === "play" && track.querySelector(".cursor")) {
    const [t0, t1] = range();
    track.querySelector(".cursor").style.left = ((t - t0) / (t1 - t0)) * 100 + "%";
    return;
  }
  drawGibs();
  drawTicks();
}

function drawGibs() {
  const gid = timeLayers().find((id) => raster(id)?.time?.step_s >= 86400);
  gibsBox.hidden = !gid;
  if (!gid) return;
  const f = frames[gid];
  if (!f) return;
  const cur = frameAt(gid);
  gibsBox.innerHTML = "";
  const sel = el("select", { "aria-label": "Imagery date", title: "Daily imagery date (only days held)", onchange: () => setClock(f.times[f.list.indexOf(sel.value)]) },
    ...f.list.slice().reverse().map((d) => el("option", { value: d, selected: d === cur }, d)));
  gibsBox.append(
    el("button.btn", { type: "button", title: "Previous day (Shift+,)", onclick: () => gibsStep(-1) }, "Previous day"),
    sel,
    el("button.btn", { type: "button", title: "Next day (Shift+.)", onclick: () => gibsStep(1) }, "Next day"),
  );
}

export function gibsStep(dir) {
  const gid = timeLayers().find((id) => raster(id)?.time?.step_s >= 86400);
  if (!gid) { stepDay(dir); return; }
  const f = frames[gid];
  const i = f.list.indexOf(frameAt(gid));
  const j = i + dir;
  if (j < 0 || j >= f.list.length) { toast(dir < 0 ? "That is the oldest day held." : "That is the newest day held."); return; }
  setClock(f.times[j]);
}

export function toggleTimeline() {
  if (dockOpen() === "timeline") hideDock();
  else showTimeline();
}
export function showTimeline() { showDock("timeline"); update(); }
export const timelineVisible = () => dockOpen() === "timeline";

export function install() {
  registerDockTab("timeline", "Timeline", render, () => update());
  on("clock", (_, why) => { if (timelineVisible()) update(why); });
  on("frames", () => { if (timelineVisible()) update(); });
  const checkOverlays = async () => {
    const ids = timeLayers();
    if (ids.length && !timelineVisible() && !dockOpen()) { await Promise.all(ids.map((i) => loadFrames(i))); showTimeline(); }
    else if (timelineVisible()) update();
  };
  on("overlays", checkOverlays);
  checkOverlays();
  on("settings", (k) => { if (k === "utc" && timelineVisible()) update(); });
  setInterval(() => { if (timelineVisible() && state.clock.live) update(); }, 30000);
}

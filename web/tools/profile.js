// Elevation profile for any line: samples from geomath's path profile on the
// atlas DEM (one request per segment, until a polyline endpoint exists: gap
// S-6). Chart with min/max/gain/loss/average/max grade, two-way hover link
// with the map, drag-select a sub-range.

import { state, ctx, on } from "../core/state.js";
import { sci } from "../core/api.js";
import { el, haversine } from "../core/util.js";
import { fmtDist, fmtElev, distUnit } from "../core/units.js";
import * as draw from "./draw.js";
import { Chart } from "../ui/chart.js";
import { registerDockTab, showDock, hideDock, dockOpen } from "../ui/panels.js";
import { explainBtn } from "../ui/explain.js";
import { toast } from "../ui/toast.js";

let pane, chartHost, statsEl, chart, owner = null;
export let samples = [];

export function takePane(who) {
  if (!pane) registerDockTab("profile", "Profile", render);
  owner = who;
  showDock("profile");
  chartHost.innerHTML = ""; statsEl.innerHTML = "";
  chart = new Chart(chartHost, { label: who === "rf" ? "Radio path profile" : "Elevation profile" });
  return { chart, stats: statsEl };
}

function render(node) {
  pane = node;
  chartHost = el("div", { style: { minHeight: "150px", height: "100%" } });
  statsEl = el("div.stats");
  node.append(el("div.profile-pane", chartHost, statsEl));
  chart = new Chart(chartHost, { empty: "Draw a line, or choose Profile on a path, to see its elevation." });
}

function stats(sm, i0 = 0, i1 = sm.length - 1) {
  let min = Infinity, max = -Infinity, gain = 0, loss = 0, sum = 0, grade = 0;
  // light smoothing so DEM noise does not inflate gain
  const z = sm.map((s, i) => { let a = 0, n = 0; for (let k = Math.max(0, i - 1); k <= Math.min(sm.length - 1, i + 1); k++) { a += sm[k].z; n++; } return a / n; });
  for (let i = i0; i <= i1; i++) {
    min = Math.min(min, sm[i].z); max = Math.max(max, sm[i].z); sum += sm[i].z;
    if (i > i0) {
      const dz = z[i] - z[i - 1], dd = (sm[i].d - sm[i - 1].d);
      if (dz > 0) gain += dz; else loss -= dz;
      if (dd > 5) grade = Math.max(grade, Math.abs(dz / dd) * 100);
    }
  }
  return { min, max, gain, loss, avg: sum / (i1 - i0 + 1), grade, dist: sm[i1].d - sm[i0].d };
}

function drawStats(s, label) {
  statsEl.innerHTML = "";
  statsEl.append(el("strong", label || "Whole line"),
    el("div.kv.profile-stats", { "data-gain": s.gain.toFixed(1), "data-loss": s.loss.toFixed(1) },
      el("span", "Distance"), el("span", fmtDist(s.dist)),
      el("span", "Lowest"), el("span", fmtElev(s.min)),
      el("span", "Highest"), el("span", fmtElev(s.max)),
      el("span", "Climb"), el("span", fmtElev(s.gain)),
      el("span", "Descent"), el("span", fmtElev(s.loss)),
      el("span", "Average"), el("span", fmtElev(s.avg)),
      el("span", "Steepest grade"), el("span", s.grade.toFixed(1) + "%")),
    el("p", explainBtn("terrain", "Where the elevations come from")));
}

async function compute(coords) {
  if (coords.length < 2) return;
  const segLens = coords.slice(1).map((b, i) => haversine(coords[i], b));
  const total = segLens.reduce((a, b) => a + b, 0);
  if (total > 2000e3) { toast("That line is too long for a profile (2,000 km at most)."); return; }
  const target = 300;
  const out = [];
  let d0 = 0;
  try {
    for (let i = 0; i < coords.length - 1; i++) {
      const L = segLens[i];
      const parts = Math.ceil(L / 390e3);
      for (let p = 0; p < parts; p++) {
        const a = [coords[i][0] + (coords[i + 1][0] - coords[i][0]) * (p / parts), coords[i][1] + (coords[i + 1][1] - coords[i][1]) * (p / parts)];
        const b = [coords[i][0] + (coords[i + 1][0] - coords[i][0]) * ((p + 1) / parts), coords[i][1] + (coords[i + 1][1] - coords[i][1]) * ((p + 1) / parts)];
        const n = Math.max(20, Math.round((target * (L / parts)) / total));
        const step = Math.max(0.005, (L / parts / 1000) / n);
        const r = await sci("rf/profile", { lat1: a[1], lon1: a[0], lat2: b[1], lon2: b[0], step, h1: 0, h2: 0 }, { owner: "profile" + i + "-" + p });
        const pts = r.points;
        pts.forEach((q, k) => { if (k === 0 && out.length) return; out.push({ d: d0 + q.d * 1000, z: q.g, ll: [q.lon, q.lat] }); });
        d0 += pts[pts.length - 1].d * 1000;
      }
    }
  } catch (e) {
    if (e.name === "AbortError") return;
    statsEl.innerHTML = ""; statsEl.append(el("p.err", "Could not get the profile: " + e.message));
    return;
  }
  samples = out;
  window.__atlasProfile = { n: out.length, samples: out, stats: stats(out) };
  if (owner !== "elev") takePane("elev");
  const u = distUnit(d0);
  chart.set(out.map((s) => s.d), [{ y: out.map((s) => s.z), color: "#8a5a2b", fill: "rgba(138,90,43,.25)", label: "Ground" }], {
    fmtX: (v) => fmtDist(v, u), fmtY: (v) => fmtElev(v),
    tip: (i) => `${fmtDist(out[i].d, u)}: ${fmtElev(out[i].z)}`,
    onHover: (i) => draw.setCursorMarker(i == null ? null : out[i].ll),
    onSelect: (r) => drawStats(r ? stats(out, r[0], r[1]) : stats(out), r ? `Selected ${fmtDist(out[r[1]].d - out[r[0]].d)}` : null),
  });
  drawStats(stats(out));
}

// map hover -> chart cursor
function nearestSample(ll) {
  if (!samples.length) return null;
  let best = 0, bd = Infinity;
  for (let i = 0; i < samples.length; i++) { const d = (samples[i].ll[0] - ll[0]) ** 2 + (samples[i].ll[1] - ll[1]) ** 2; if (d < bd) { bd = d; best = i; } }
  const px = ctx.map.project(samples[best].ll), pc = ctx.map.project(ll);
  return Math.hypot(px.x - pc.x, px.y - pc.y) < 12 ? best : null;
}

export function start(coords = [], opts = {}) {
  takePane("elev");
  samples = [];
  const ready = coords.length >= 2;
  draw.start({
    mode: "line", coords, urlKey: "profile",
    hint: "Click to draw the line for the profile. Double-click or Enter to finish. Esc to cancel.",
    doneHint: "Drag points to change the line. Hover the chart to find a spot. Esc to close.",
    onChange: (c, { final }) => { if (final && c.length >= 2) compute(c); },
    onHover: (ll) => { if (!samples.length || !chart) return; const i = nearestSample(ll); chart.setCursor(i); },
    onStop: () => { if (dockOpen() === "profile" && owner === "elev") hideDock(); owner = null; window.__atlasProfile = null; },
    keepEditing: true,
  });
  if (ready) { draw.finish(); }
}

on("settings", (k) => { if (k === "units" && samples.length && owner === "elev") compute(draw.coords()); });

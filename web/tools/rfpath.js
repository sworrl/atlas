// Point-to-point radio path profile: terrain with earth bulge, line of sight,
// first Fresnel zone and the 60 % line, obstructions; distance, azimuths,
// worst clearance, diffraction loss, ITM and free-space loss. All from
// /api/sci/rf/profile (geomath) on the atlas DEM.

import { state, ctx } from "../core/state.js";
import { sci } from "../core/api.js";
import { el, throttle, debounce, nf } from "../core/util.js";
import { fmtDist, fmtElev, fmtDeg, compassPoint } from "../core/units.js";
import * as draw from "./draw.js";
import { show as showRF3D, clear as clearRF3D } from "./rf-3d.js";
import { qualityFor, segmentColor } from "./rf-quality.js";
import { takePane } from "./profile.js";
import { openRight, closeRight, rightKey } from "../ui/panels.js";
import { explainBtn } from "../ui/explain.js";
import { hideDock, dockOpen } from "../ui/panels.js";

const PRESETS = [["146", "146 MHz (2 m amateur)"], ["162.475", "162.475 MHz (NOAA Weather Radio)"], ["446", "446 MHz (70 cm, FRS/GMRS)"], ["915", "915 MHz (LoRa, ISM)"], ["2400", "2.4 GHz (Wi-Fi)"], ["5800", "5.8 GHz (Wi-Fi, links)"]];
const form = { h1: 10, h2: 2, f: "146", k: "4/3", eirp: "", d3: true };
let body, pane, last = null;
const activeCoords = () => {
  const c = draw.coords();
  return c.length === 2 ? c : (last?.a && last?.b ? [last.a, last.b] : null);
};
export const stats = { requests: 0, times: [] };

async function compute(c) {
  if (c.length < 2) return;
  const [a, b] = c;
  let k = 4 / 3;
  if (form.k === "atmo") {
    try { const kr = await sci("kfactor", { lat: (a[1] + b[1]) / 2, lon: (a[0] + b[0]) / 2 }); k = kr.k; form.kval = kr; } catch {}
  }
  stats.requests++; stats.times.push(performance.now());
  try {
    const r = await sci("rf/profile", { lat1: a[1], lon1: a[0], lat2: b[1], lon2: b[0], h1: form.h1, h2: form.h2, f: form.f, k: k.toFixed(6), eirp: form.eirp || null }, { owner: "rfpath" });
    last = { r, k, a: [a[0], a[1]], b: [b[0], b[1]] };
    window.__atlasRF = r;
    drawRFMap(r.points, r.result);
    if (form.d3) showRF3D(r.points, r.result); else clearRF3D();
    drawChart(r);
    drawPanel();
  } catch (e) {
    if (e.name === "AbortError") return;
    if (body && rightKey() === "rfpath") { body.querySelector(".rf-out")?.replaceChildren(el("p.err", e.message)); }
  }
}
const computeThrottled = debounce(compute, 180);

function drawChart(r) {
  if (!pane || dockOpen() !== "profile") pane = takePane("rf");
  const P = r.points;
  const x = P.map((p) => p.d);
  const terrain = P.map((p) => p.g + p.b);
  const los = P.map((p) => p.los);
  const f1lo = P.map((p) => p.los - p.f1), f1hi = P.map((p) => p.los + p.f1);
  const sixty = P.map((p) => p.los - 0.6 * p.f1);
  const obstr = [];
  P.forEach((p, i) => { if (p.g + p.b > p.los - 0.6 * p.f1 && i > 0 && i < P.length - 1) obstr.push({ i, y: p.g + p.b, color: p.g + p.b > p.los ? "#d7301f" : "#f0a020" }); });
  pane.chart.set(x, [
    { band: [f1lo, f1hi], fill: "rgba(47,191,113,.16)", color: "#2fbf71", dash: [3, 3] },
    { y: terrain, color: "#8a5a2b", fill: "rgba(138,90,43,.3)", label: "Terrain with earth bulge" },
    { y: sixty, color: "#f0a020", dash: [5, 4], label: "60% Fresnel" },
    { y: los, color: "#1f62c4", width: 2, label: "Line of sight" },
  ], {
    fmtX: (v) => fmtDist(v * 1000), fmtY: (v) => fmtElev(v), markers: obstr.filter((_, i) => i % Math.max(1, Math.ceil(obstr.length / 60)) === 0),
    tip: (i) => `${fmtDist(P[i].d * 1000)}: ground ${fmtElev(P[i].g)}, clearance ${fmtElev(P[i].los - P[i].b - P[i].g)}`,
    onHover: (i) => draw.setCursorMarker(i == null ? null : [P[i].lon, P[i].lat]),
  });
  window.__atlasRFChart = { terrain: terrain.length, fresnel: f1hi.length, los: los.length };
  pane.stats.innerHTML = "";
  const res = r.result;
  pane.stats.append(el("strong", res.line_of_sight ? (res.sixty_pct_clear ? "Clear path" : "Line of sight, Fresnel zone partly blocked") : "Blocked by terrain"),
    el("div.kv", el("span", "Worst clearance"), el("span", `${nf(res.min_fresnel_clearance * 100, 0)}% of F1 at ${fmtDist(res.worst_at_km * 1000)}`)));
}

function drawPanel() {
  if (!body || rightKey() !== "rfpath") return;
  const out = body.querySelector(".rf-out");
  if (!out || !last) return;
  const { r, k } = last;
  const res = r.result, bl = r.basic_loss || {};
  const c = draw.coords();
  const az2 = (r.azimuth_deg + 180) % 360;
  out.innerHTML = "";
  const kv = el("div.kv.rf-result");
  const row = (a, b, attrs) => kv.append(el("span", a), el("span", attrs || {}, ...[].concat(b)));
  row("Distance", fmtDist(res.dist_km * 1000));
  row("Bearing A to B", `${fmtDeg(r.azimuth_deg)} ${compassPoint(r.azimuth_deg)}`);
  row("Bearing B to A", `${fmtDeg(az2)} ${compassPoint(az2)}`);
  row("Antennas", `A ${fmtElev(res.tx_amsl_m)}, B ${fmtElev(res.rx_amsl_m)} above sea level`);
  row("Line of sight", res.line_of_sight ? "Yes" : "No, terrain blocks it");
  const q = qualityFor(res);
  row("Overall signal", el("strong", { style: { color: q.color } }, `${q.label} · ${nf(q.deygout, 1)} dB diffraction`));
  row("60% of Fresnel zone clear", [res.sixty_pct_clear ? "Yes" : "No", " ", explainBtn("fresnel")]);
  row("Worst clearance", `${nf(res.min_fresnel_clearance * 100, 0)}% of the first Fresnel zone, ${fmtDist(res.worst_at_km * 1000)} from A`);
  row("Fresnel radius at midpoint", fmtElev(res.fresnel_radius_mid_m));
  row("Free-space loss", `${nf(bl.free_space_db, 1)} dB`);
  row("Diffraction (Deygout)", [`${nf(res.deygout_db, 1)} dB over ${res.deygout_edges} edge${res.deygout_edges === 1 ? "" : "s"} `, explainBtn("diffraction")]);
  if (bl.itm_db != null) row("ITM (Longley-Rice) loss", [`${nf(bl.itm_db, 1)} dB, ${bl.itm_mode} `, explainBtn("itm")], { "data-itm-db": bl.itm_db });
  else if (bl.itm_error) row("ITM", bl.itm_error);
  if (r.received_dbm) row("Received power", Object.entries(r.received_dbm).map(([m, v]) => `${m.replace(/_dbm$/, "").replace("_", " ")} ${nf(v, 1)} dBm`).join(", "));
  row("Earth radius factor k", [`${nf(k, 3)} (effective radius ${nf(res.earth_radius_m * k / 1000, 0)} km) `, explainBtn("radio-refraction")]);
  out.append(kv);
}

function renderForm() {
  body.innerHTML = "";
  const num = (label, key, attrs) => el("label.stack", label, el("input", { type: "number", value: form[key], step: "any", "data-rf": key, ...attrs, oninput: (e) => { form[key] = e.target.value; const c = activeCoords(); if (c) computeThrottled(c); } }));
  const fsel = el("select", { "data-rf": "f", onchange: (e) => { form.f = e.target.value; const c = activeCoords(); if (c) computeThrottled(c); } }, ...PRESETS.map(([v, t]) => el("option", { value: v, selected: v === form.f }, t)));
  const ksel = el("select", { "data-rf": "k", onchange: (e) => { form.k = e.target.value; const c = activeCoords(); if (c) computeThrottled(c); } },
    el("option", { value: "4/3", selected: form.k === "4/3" }, "4/3 (standard atmosphere)"), el("option", { value: "atmo", selected: form.k === "atmo" }, "From the atmosphere here (ITU-R P.453)"));
  body.append(
    el("p", { style: { margin: "0 0 8px" } }, el("small", "Click point A, then point B. Every field updates the path, Fresnel zone and link data live.")),
    el("div.tool-card",
      el("h4", "Path geometry"),
      el("div.grid2", num("Antenna A height (m)", "h1", { min: 0 }), num("Antenna B height (m)", "h2", { min: 0 })),
    ),
    el("div.tool-card",
      el("h4", "Link"),
      el("div.grid2", el("label.stack", "Frequency", fsel), el("label.stack", "Refraction (k)", ksel)),
      num("Transmit power EIRP (dBm, optional)", "eirp", {}),
    ),
    el("div.tool-card",
      el("h4", "Display & actions"),
      el("label.row", el("input", { type: "checkbox", checked: form.d3, onchange: (e) => {
        form.d3 = e.target.checked;
        if (last) { if (form.d3) showRF3D(last.r.points); else clearRF3D(); }
      } }), "3D Fresnel path (depth-tested; vertical display ×2.5)"),
      el("div.actions",
        last?.a && last?.b ? el("button", { type: "button", onclick: () => start(last.a, last.b) }, "Edit endpoints") : null,
        el("button", { type: "button", onclick: () => clearPath() }, "Clear path"),
      ),
    ),
    el("div.tool-card",
      el("h4", "Link results"),
      el("div.rf-out", el("p.empty", "Place both ends to see the path.")),
    ),
  );
}

function clearRFMap() {
  const map = ctx.map;
  for (const id of ["a-rf-line", "a-rf-ends", "a-rf-obstruction-dot", "a-rf-obstruction-lbl"]) if (map.getLayer(id)) map.removeLayer(id);
  for (const id of ["a-rf-path", "a-rf-ends-src", "a-rf-obstruction"]) if (map.getSource(id)) map.removeSource(id);
  window.__atlasRFPath = null;
}

function drawRFMap(P, result) {
  if (!P?.length) return;
  const map = ctx.map;
  clearRFMap();
  const q = qualityFor(result);
  const feats = [];
  let blocked = 0;
  for (let i = 1; i < P.length; i++) {
    const a = P[i - 1], b = P[i];
    const color = segmentColor(a, b, q);
    if (color === "#ef4444") blocked++;
    feats.push({ type: "Feature", properties: { color },
      geometry: { type: "LineString", coordinates: [[a.lon, a.lat], [b.lon, b.lat]] } });
  }
  const ends = {
    type: "FeatureCollection",
    features: [P[0], P[P.length - 1]].map((p, i) => ({ type: "Feature", properties: { i: i === 0 ? "A" : "B" },
      geometry: { type: "Point", coordinates: [p.lon, p.lat] } })),
  };
  const before = map.getLayer("a-poi") ? "a-poi" : undefined;
  map.addSource("a-rf-path", { type: "geojson", data: { type: "FeatureCollection", features: feats } });
  map.addLayer({ id: "a-rf-line", type: "line", source: "a-rf-path", paint: { "line-color": ["get", "color"], "line-width": 3.2, "line-opacity": 0.95 } }, before);
  map.addSource("a-rf-ends-src", { type: "geojson", data: ends });
  map.addLayer({ id: "a-rf-ends", type: "circle", source: "a-rf-ends-src", paint: { "circle-radius": 6, "circle-color": ["case", ["==", ["get", "i"], "A"], "#f59e0b", "#38bdf8"], "circle-stroke-color": "#fff", "circle-stroke-width": 2 } }, before);

  if (result?.worst_at_km != null && result?.dist_km > 0) {
    const idx = Math.max(0, Math.min(P.length - 1, Math.round((result.worst_at_km / result.dist_km) * (P.length - 1))));
    const p = P[idx];
    const mark = { type: "Feature", properties: {
      label: `${Math.round((result.min_fresnel_clearance ?? 0) * 100)}% F1 · ${nf(result.deygout_db, 1)} dB`,
    }, geometry: { type: "Point", coordinates: [p.lon, p.lat] } };
    map.addSource("a-rf-obstruction", { type: "geojson", data: mark });
    map.addLayer({ id: "a-rf-obstruction-dot", type: "circle", source: "a-rf-obstruction", paint: {
      "circle-radius": 8, "circle-color": q.severe ? "#ef4444" : q.degraded ? "#f59e0b" : "#22c55e",
      "circle-stroke-color": "#fff", "circle-stroke-width": 2, "circle-opacity": 0.95,
    } }, before);
    map.addLayer({ id: "a-rf-obstruction-lbl", type: "symbol", source: "a-rf-obstruction", layout: {
      "text-field": ["get", "label"], "text-font": ["Noto Sans Medium"], "text-size": 11,
      "text-offset": [0, 1.6], "text-anchor": "top", "text-allow-overlap": true,
    }, paint: { "text-color": "#fff", "text-halo-color": "#0f172a", "text-halo-width": 2 } }, before);
  }
  window.__atlasRFPath = { points: P.length, blocked, quality: q.kind };
}

export function clearPath() {
  clearRFMap();
  clearRF3D();
  if (rightKey() === "rfpath") closeRight("clear");
}

export function handleMapClick(e) {
  if (!last?.a || !last?.b) return false;
  const map = ctx.map;
  if (!map.getLayer("a-rf-line")) return false;
  const pt = e.point;
  const hits = map.queryRenderedFeatures([[pt.x - 7, pt.y - 7], [pt.x + 7, pt.y + 7]], {
    layers: ["a-rf-line", "a-rf-ends"].filter((id) => map.getLayer(id)),
  });
  if (!hits.length) return false;
  start(last.a, last.b);
  return true;
}

export function start(a, b) {
  last = null;
  body = openRight({ key: "rfpath", title: "Radio path profile", snap: "half", render: () => {}, onClose: (r) => { if (r !== "replaced") draw.stop("panel"); } });
  renderForm();
  pane = takePane("rf");
  draw.start({
    mode: "points2", max: 2, coords: [a, b].filter(Boolean), urlKey: "rfpath",
    hint: "Click to place A and B. Drag an end to move it. Esc to close.",
    doneHint: "Drag an end to move it. Esc to close.",
    onChange: (c) => { if (c.length === 2) (last ? computeThrottled : compute)(c); },
    onStop: (reason) => {
      computeThrottled.cancel?.();
      if (reason === "done" || reason === "panel") return; // Done / X keep the measured path visible.
      clearRFMap();
      clearRF3D();
      if (dockOpen() === "profile") hideDock();
      if (reason !== "replaced" && rightKey() === "rfpath") closeRight("tool");
      window.__atlasRF = null;
    },
    keepEditing: true,
    stopOnDone: true,
  });
}


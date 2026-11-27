// 360° Horizon Panorama & Peak Finder (/api/sci/horizon + /api/peaks + Sun/Moon paths).
// Renders the observer's full 360° terrain skyline in the bottom dock with
// compass bearings, labeled GNIS summits, diurnal solar & lunar arcs, and
// two-way hover/click rays on the map.

import { state, ctx, on } from "../core/state.js";
import { api, sci } from "../core/api.js";
import { el, nf } from "../core/util.js";
import { format } from "../core/coords.js";
import { fmtDist, fmtElev, fmtDeg, compassPoint } from "../core/units.js";
import { registerDockTab, showDock, hideDock, dockOpen } from "../ui/panels.js";
import { now } from "../time/clock.js";
import { explainBtn } from "../ui/explain.js";
import { toast } from "../ui/toast.js";
import * as draw from "./draw.js";

let pane = null;
let cv = null;
let infoBar = null;
let curPoint = null;
let curData = null; // { horizon, ground_m, eye_amsl_m, peaks, sunArc, moonArc, sunNow, moonNow }
let hoverAz = null;
let hitPeaks = []; // [{x, y, peak}]

function ensureRayLayer() {
  const map = ctx.map;
  if (!map) return;
  if (!map.getSource("a-hz-ray")) {
    map.addSource("a-hz-ray", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({
      id: "a-hz-ray-line",
      type: "line",
      source: "a-hz-ray",
      paint: { "line-color": "#ffd166", "line-width": 2, "line-dasharray": [2, 1.5] },
    });
    map.addLayer({
      id: "a-hz-ray-pt",
      type: "circle",
      source: "a-hz-ray",
      filter: ["==", ["geometry-type"], "Point"],
      paint: { "circle-radius": 5.5, "circle-color": "#ffd166", "circle-stroke-color": "#111", "circle-stroke-width": 1.5 },
    });
  }
}

function setRay(fromLL, toLL) {
  const map = ctx.map;
  if (!map) return;
  ensureRayLayer();
  const s = map.getSource("a-hz-ray");
  if (!s) return;
  if (!fromLL || !toLL) {
    s.setData({ type: "FeatureCollection", features: [] });
    return;
  }
  s.setData({
    type: "FeatureCollection",
    features: [
      { type: "Feature", geometry: { type: "LineString", coordinates: [fromLL, toLL] } },
      { type: "Feature", geometry: { type: "Point", coordinates: toLL } },
    ],
  });
}

function renderDock(node) {
  pane = node;
  infoBar = el("div.hz-bar", {
    style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", padding: "4px 8px", fontSize: "12px" },
  });
  const wrap = el("div.hz-canvas-wrap", { style: { position: "relative", flex: "1", minHeight: "145px", width: "100%" } });
  cv = el("canvas.hz-canvas", { style: { width: "100%", height: "100%", display: "block", cursor: "crosshair" } });
  wrap.append(cv);
  node.append(
    el("div.hz-pane", { style: { display: "flex", flexDirection: "column", height: "100%" } }, infoBar, wrap),
  );

  cv.addEventListener("pointermove", (e) => {
    if (!curData?.horizon) return;
    const r = cv.getBoundingClientRect();
    const padL = 38, padR = 14;
    const plotW = Math.max(10, r.width - padL - padR);
    const x = e.clientX - r.left - padL;
    if (x < 0 || x > plotW) {
      hoverAz = null;
      setRay(null, null);
      drawPanorama();
      return;
    }
    hoverAz = (x / plotW) * 360;
    const hz = curData.horizon;
    const idx = Math.min(hz.el_deg.length - 1, Math.max(0, Math.round(hoverAz / hz.step_deg) % hz.el_deg.length));
    const rLat = hz.ridge_lat?.[idx], rLon = hz.ridge_lon?.[idx];
    if (curPoint && rLat != null && rLon != null) {
      setRay(curPoint, [rLon, rLat]);
    }
    drawPanorama();
  });

  cv.addEventListener("pointerleave", () => {
    hoverAz = null;
    setRay(null, null);
    drawPanorama();
  });

  cv.addEventListener("click", (e) => {
    if (!curData) return;
    const r = cv.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    for (const hp of hitPeaks) {
      if (Math.hypot(hp.x - mx, hp.y - my) < 18) {
        ctx.map.flyTo({ center: [hp.peak.lon, hp.peak.lat], zoom: Math.max(ctx.map.getZoom(), 12.5) });
        toast(`${hp.peak.name} (${fmtElev(hp.peak.elevation_m)}, ${fmtDist(hp.peak.distance_m)})`);
        return;
      }
    }
    if (hoverAz != null && curData.horizon) {
      const hz = curData.horizon;
      const idx = Math.min(hz.el_deg.length - 1, Math.max(0, Math.round(hoverAz / hz.step_deg) % hz.el_deg.length));
      const rLat = hz.ridge_lat?.[idx], rLon = hz.ridge_lon?.[idx];
      if (rLat != null && rLon != null) {
        ctx.map.flyTo({ center: [rLon, rLat], zoom: Math.max(ctx.map.getZoom(), 11.5) });
      }
    }
  });
}

function drawPanorama() {
  if (!cv || !cv.isConnected) return;
  const rect = cv.parentElement.getBoundingClientRect();
  const W = Math.max(300, rect.width || 640);
  const H = Math.max(135, rect.height || 165);
  const dpr = devicePixelRatio || 1;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
  }
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);

  if (!curData?.horizon) {
    g.fillStyle = "#8a99b5";
    g.font = "13px system-ui, sans-serif";
    g.fillText("Click anywhere on the map to compute its 360° terrain skyline & visible peaks…", 20, H / 2);
    return;
  }

  const hz = curData.horizon;
  const elArr = hz.el_deg || [];
  const distArr = hz.dist_km || [];
  let minEl = -2, maxEl = 12;
  for (const v of elArr) {
    if (v > -45 && v < minEl) minEl = Math.floor(v - 1);
    if (v > maxEl) maxEl = Math.ceil(v + 3);
  }
  minEl = Math.max(-8, Math.min(-1, minEl));
  maxEl = Math.max(10, Math.min(45, maxEl));

  const padL = 38, padR = 14, padT = 18, padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xOfAz = (az) => padL + (((az % 360) + 360) % 360) / 360 * plotW;
  const yOfEl = (elDeg) => padT + (1 - (elDeg - minEl) / (maxEl - minEl)) * plotH;

  // Sky backdrop gradient
  const skyGrad = g.createLinearGradient(0, padT, 0, padT + plotH);
  skyGrad.addColorStop(0, "rgba(18, 35, 68, 0.9)");
  skyGrad.addColorStop(1, "rgba(45, 72, 115, 0.55)");
  g.fillStyle = skyGrad;
  g.fillRect(padL, padT, plotW, plotH);

  // Horizontal elevation gridlines
  g.strokeStyle = "rgba(255,255,255,0.12)";
  g.fillStyle = "#9ab";
  g.font = "10px system-ui, sans-serif";
  g.textAlign = "right";
  g.textBaseline = "middle";
  const elStep = maxEl - minEl > 24 ? 10 : 5;
  for (let e = Math.ceil(minEl / elStep) * elStep; e <= maxEl; e += elStep) {
    const y = yOfEl(e);
    g.beginPath(); g.moveTo(padL, y); g.lineTo(padL + plotW, y); g.stroke();
    g.fillText(`${e}°`, padL - 5, y);
  }
  // 0° astronomical horizon dashed line
  if (minEl <= 0 && maxEl >= 0) {
    const y0 = yOfEl(0);
    g.save();
    g.strokeStyle = "rgba(255, 255, 255, 0.32)";
    g.setLineDash([4, 4]);
    g.beginPath(); g.moveTo(padL, y0); g.lineTo(padL + plotW, y0); g.stroke();
    g.restore();
  }

  // Sun diurnal path
  if (curData.sunArc?.length) {
    g.fillStyle = "rgba(255, 210, 63, 0.85)";
    for (const pt of curData.sunArc) {
      if (pt.el < minEl || pt.el > maxEl) continue;
      const sx = xOfAz(pt.az), sy = yOfEl(pt.el);
      g.beginPath(); g.arc(sx, sy, 1.7, 0, Math.PI * 2); g.fill();
    }
  }
  if (curData.sunNow && curData.sunNow.el >= minEl && curData.sunNow.el <= maxEl) {
    const sx = xOfAz(curData.sunNow.az), sy = yOfEl(curData.sunNow.el);
    g.fillStyle = "#ffd23f";
    g.beginPath(); g.arc(sx, sy, 5.5, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "#fff"; g.lineWidth = 1.4; g.stroke();
  }
  if (curData.moonNow && curData.moonNow.el >= minEl && curData.moonNow.el <= maxEl) {
    const mx = xOfAz(curData.moonNow.az), my = yOfEl(curData.moonNow.el);
    g.fillStyle = "#e0ded7";
    g.beginPath(); g.arc(mx, my, 4.5, 0, Math.PI * 2); g.fill();
  }

  // Terrain silhouette polygon
  const ridgeGrad = g.createLinearGradient(0, padT, 0, padT + plotH);
  ridgeGrad.addColorStop(0, "rgba(140, 102, 62, 0.88)");
  ridgeGrad.addColorStop(1, "rgba(48, 36, 24, 0.96)");
  g.fillStyle = ridgeGrad;
  g.strokeStyle = "#f4a261";
  g.lineWidth = 1.6;
  g.beginPath();
  for (let i = 0; i < elArr.length; i++) {
    const az = i * hz.step_deg;
    const x = xOfAz(az);
    const y = yOfEl(Math.max(minEl, Math.min(maxEl, elArr[i])));
    i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
  }
  g.stroke();
  g.lineTo(padL + plotW, padT + plotH);
  g.lineTo(padL, padT + plotH);
  g.closePath();
  g.fill();

  // Compass bearings along bottom
  const dirs = [
    [0, "N"], [45, "NE"], [90, "E"], [135, "SE"],
    [180, "S"], [225, "SW"], [270, "W"], [315, "NW"], [360, "N"],
  ];
  g.textAlign = "center";
  g.textBaseline = "top";
  for (const [az, lbl] of dirs) {
    const x = padL + (az / 360) * plotW;
    g.strokeStyle = az % 90 === 0 ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.1)";
    g.beginPath(); g.moveTo(x, padT); g.lineTo(x, padT + plotH); g.stroke();
    g.fillStyle = az % 90 === 0 ? "#e2ecff" : "#9ab";
    g.font = az % 90 === 0 ? "600 10.5px system-ui, sans-serif" : "10px system-ui, sans-serif";
    g.fillText(lbl, x, padT + plotH + 5);
  }

  // Peak labels for summits near the skyline
  hitPeaks = [];
  const peaks = (curData.peaks || []).filter((p) => {
    if (p.el_angle_deg == null) return false;
    const idx = Math.min(elArr.length - 1, Math.max(0, Math.round(p.azimuth_deg / hz.step_deg) % elArr.length));
    const ridgeEl = elArr[idx];
    // Show peaks that form the skyline or stand prominent near their azimuth
    return p.el_angle_deg >= ridgeEl - 0.65 && p.el_angle_deg >= minEl;
  });
  peaks.sort((a, b) => (b.elevation_m || 0) - (a.elevation_m || 0));

  const placedX = [];
  for (const p of peaks) {
    const px = xOfAz(p.azimuth_deg);
    if (placedX.some((ox) => Math.abs(ox - px) < 54)) continue;
    placedX.push(px);
    const py = yOfEl(Math.min(maxEl, p.el_angle_deg));
    hitPeaks.push({ x: px, y: py, peak: p });

    g.strokeStyle = "rgba(255, 230, 140, 0.75)";
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(px, py); g.lineTo(px, Math.max(padT + 10, py - 14)); g.stroke();
    g.fillStyle = "#ffd166";
    g.beginPath(); g.arc(px, py, 2.8, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#fff";
    g.font = "600 10px system-ui, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "bottom";
    g.fillText(p.name, px, Math.max(padT + 10, py - 15));
    if (placedX.length >= 12) break;
  }

  // Hover crosshair readout
  if (hoverAz != null) {
    const hx = xOfAz(hoverAz);
    const idx = Math.min(elArr.length - 1, Math.max(0, Math.round(hoverAz / hz.step_deg) % elArr.length));
    const hel = elArr[idx];
    const hdist = distArr[idx];
    const hy = yOfEl(Math.max(minEl, Math.min(maxEl, hel)));

    g.strokeStyle = "#ffd166";
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(hx, padT); g.lineTo(hx, padT + plotH); g.stroke();
    g.fillStyle = "#ffd166";
    g.beginPath(); g.arc(hx, hy, 4, 0, Math.PI * 2); g.fill();

    const tip = `${compassPoint(hoverAz)} (${fmtDeg(hoverAz, 1)}) · Skyline ${fmtDeg(hel, 2)} · Ridge ${fmtDist(hdist * 1000)}`;
    g.font = "600 11px system-ui, sans-serif";
    const tw = g.measureText(tip).width + 12;
    const tx = Math.min(padL + plotW - tw, Math.max(padL, hx - tw / 2));
    g.fillStyle = "rgba(10, 16, 30, 0.88)";
    g.fillRect(tx, padT + 2, tw, 20);
    g.fillStyle = "#ffd166";
    g.textAlign = "left";
    g.textBaseline = "middle";
    g.fillText(tip, tx + 6, padT + 12);
  }
}

async function computeHorizon(lnglat) {
  curPoint = lnglat;
  if (!pane) registerDockTab("horizon", "360° Horizon", renderDock, () => drawPanorama());
  showDock("horizon");
  infoBar.innerHTML = "";
  infoBar.append(el("span", `Computing 360° terrain skyline & peaks for ${format(lnglat[1], lnglat[0], state.settings.coordFormat)}…`));
  curData = null;
  drawPanorama();

  try {
    const t = now();
    const d0 = new Date(t); d0.setHours(0, 0, 0, 0);
    const [hzRes, peaksRes, sunRes, moonRes, framesRes] = await Promise.all([
      sci("horizon", { lat: lnglat[1].toFixed(5), lon: lnglat[0].toFixed(5), h: 2, max: 75, step: 1 }),
      api(`/api/peaks?lat=${lnglat[1].toFixed(5)}&lon=${lnglat[0].toFixed(5)}&r=75&limit=80`).catch(() => ({ peaks: [] })),
      sci("sun", { lat: lnglat[1].toFixed(4), lon: lnglat[0].toFixed(4), t: new Date(t).toISOString() }).catch(() => null),
      sci("moon", { lat: lnglat[1].toFixed(4), lon: lnglat[0].toFixed(4), t: new Date(t).toISOString() }).catch(() => null),
      sci("frames", { t0: d0.toISOString(), t1: new Date(d0.getTime() + 86400000).toISOString(), n: 97 }).catch(() => null),
    ]);

    const sunArc = [];
    if (framesRes?.frames) {
      const φ = lnglat[1] * Math.PI / 180, λ = lnglat[0] * Math.PI / 180;
      const up = [Math.cos(φ) * Math.cos(λ), Math.cos(φ) * Math.sin(λ), Math.sin(φ)];
      const north = [-Math.sin(φ) * Math.cos(λ), -Math.sin(φ) * Math.sin(λ), Math.cos(φ)];
      const east = [-Math.sin(λ), Math.cos(λ), 0];
      for (const f of framesRes.frames) {
        const s = f.sun;
        const u = s[0] * up[0] + s[1] * up[1] + s[2] * up[2];
        const n = s[0] * north[0] + s[1] * north[1] + s[2] * north[2];
        const e = s[0] * east[0] + s[1] * east[1] + s[2] * east[2];
        const elv = Math.asin(Math.max(-1, Math.min(1, u))) * 180 / Math.PI;
        const az = ((Math.atan2(e, n) * 180 / Math.PI) + 360) % 360;
        if (elv >= -5) sunArc.push({ az, el: elv });
      }
    }

    curData = {
      horizon: hzRes.horizon,
      ground_m: hzRes.ground_m,
      eye_amsl_m: hzRes.eye_amsl_m,
      peaks: peaksRes.peaks || [],
      sunArc,
      sunNow: sunRes?.sun ? { az: sunRes.sun.azimuth_deg, el: sunRes.sun.elevation_deg } : null,
      moonNow: moonRes?.moon ? { az: moonRes.moon.azimuth_deg, el: moonRes.moon.elevation_deg } : null,
    };
    window.__atlasHorizon = curData;

    const maxEl = Math.max(...curData.horizon.el_deg);
    const maxIdx = curData.horizon.el_deg.indexOf(maxEl);
    const maxAz = maxIdx * curData.horizon.step_deg;
    const maxDist = curData.horizon.dist_km[maxIdx];

    infoBar.innerHTML = "";
    infoBar.append(
      el("span",
        el("strong", "360° Skyline"),
        ` · Ground ${fmtElev(curData.ground_m)} · Highest ridge ${fmtDeg(maxEl, 1)} toward ${compassPoint(maxAz)} (${fmtDist(maxDist * 1000)}) · ${curData.peaks.length} GNIS summits nearby `,
        explainBtn("horizon"),
      ),
      el("span.muted", "Hover to trace ray · Click a peak to fly there"),
    );
    drawPanorama();
  } catch (e) {
    infoBar.innerHTML = "";
    infoBar.append(el("span.err", `Horizon calculation failed: ${e.message}`));
  }
}

export function open(lnglat) {
  if (!pane) registerDockTab("horizon", "360° Horizon", renderDock, () => drawPanorama());
  draw.start({
    mode: "point",
    max: 1,
    coords: lnglat ? [lnglat] : [],
    urlKey: "horizon",
    hint: "Click any point on the map to generate its 360° Horizon Panorama & Peak Finder. Esc to close.",
    doneHint: "Drag the observer point to update the 360° Horizon Panorama. Esc to close.",
    onChange: (c) => {
      if (c[0]) computeHorizon(c[0]);
    },
    onStop: () => {
      setRay(null, null);
      if (dockOpen() === "horizon") hideDock();
    },
    keepEditing: true,
  });
  if (lnglat) {
    draw.finish();
    computeHorizon(lnglat);
  }
}

on("resize", () => { if (dockOpen() === "horizon") drawPanorama(); });

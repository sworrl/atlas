// Branded map-view export: PNG, WebP, and SVG with the current camera, place,
// time, weather and attribution baked into a presentation frame.

import { state, ctx } from "../core/state.js";
import { el, download } from "../core/util.js";
import { format } from "../core/coords.js";
import { openModal, closeModal } from "./panels.js";
import { toast } from "./toast.js";
import { cameraAltitude } from "../map/map.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function dataLines() {
  const m = ctx.map;
  const c = m.getCenter();
  const sun = window.__atlasSun;
  const attr = document.querySelector("#status .attr")?.textContent || "Atlas / OpenStreetMap contributors";
  return {
    title: (document.querySelector(".panel .panel-head h2")?.textContent || `Map View · ${c.lat.toFixed(4)}, ${c.lng.toFixed(4)}`),
    coords: format(c.lat, c.lng, state.settings.coordFormat),
    camera: `z ${m.getZoom().toFixed(2)} · ${m.getPitch().toFixed(0)}° pitch · ${((m.getBearing() + 360) % 360).toFixed(0)}° bearing`,
    eye: `Eye ${Math.round(cameraAltitude())} m`,
    sun: sun ? `Sun ${sun.elevation_deg.toFixed(1)}° · az ${sun.azimuth_deg.toFixed(0)}°` : "",
    time: new Date().toLocaleString([], { dateStyle: "medium", timeStyle: "short" }),
    attr: attr.replace(/\s+/g, " ").slice(0, 180),
  };
}

async function grab() {
  const m = ctx.map;
  m.triggerRepaint();
  await new Promise((res) => { let done = false; const f = () => { if (!done) { done = true; res(); } }; m.once("render", f); setTimeout(f, 1200); });
  const src = m.getCanvas();
  const W = 1800;
  const H = Math.round((src.height / src.width) * W);
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const g = c.getContext("2d");
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, W, H);
  return { canvas: c, W, H };
}

function frame(c, W, H, style = "dark", mapCanvas) {
  const g = c.getContext("2d");
  const palette = style === "cream"
    ? { bg: "#f4efe4", ink: "#1f2933", muted: "#5b6770", accent: "#b45309", line: "#c9bfae" }
    : style === "blueprint"
      ? { bg: "#0b1f33", ink: "#dbeafe", muted: "#93c5fd", accent: "#38bdf8", line: "#1e40af" }
      : { bg: "#071018", ink: "#f1f5f9", muted: "#94a3b8", accent: "#2dd4bf", line: "#1e293b" };
  const d = dataLines();
  const pad = 42;
  g.fillStyle = palette.bg;
  g.fillRect(0, 0, W, H);
  // image with an inset frame
  const ix = pad, iy = pad + 76, iw = W - pad * 2, ih = H - pad * 2 - 76 - 112;
  g.drawImage(mapCanvas, 0, 0, mapCanvas.width, mapCanvas.height, ix, iy, iw, ih);
  g.strokeStyle = palette.line; g.lineWidth = 1; g.strokeRect(ix - 1, iy - 1, iw + 2, ih + 2);
  // branding
  g.fillStyle = palette.ink; g.font = "800 34px system-ui, Segoe UI, Arial"; g.fillText("ATLAS", pad, pad + 30);
  g.fillStyle = palette.accent; g.font = "700 11px system-ui, Segoe UI, Arial"; g.fillText("ATLAS · WORLD EXPLORER", pad + 112, pad + 25);
  g.textAlign = "right"; g.fillStyle = palette.muted; g.font = "600 11px system-ui, Segoe UI, Arial"; g.fillText("MAP EXPORT", W - pad, pad + 25); g.textAlign = "left";
  // title
  g.fillStyle = palette.ink; g.font = "650 21px system-ui, Segoe UI, Arial"; g.fillText(d.title, pad, pad + 66);
  // data strip
  const sy = H - pad - 96;
  g.fillStyle = palette.bg; g.fillRect(pad, sy, W - pad * 2, 96);
  g.strokeStyle = palette.line; g.beginPath(); g.moveTo(pad, sy); g.lineTo(W - pad, sy); g.stroke();
  g.fillStyle = palette.ink; g.font = "600 14px ui-monospace, Consolas, monospace"; g.fillText(d.coords, pad, sy + 26);
  g.fillStyle = palette.muted; g.font = "12px system-ui, Segoe UI, Arial";
  g.fillText(d.camera, pad, sy + 48);
  g.fillText([d.eye, d.sun, d.time].filter(Boolean).join("  ·  "), pad, sy + 68);
  g.textAlign = "right"; g.fillStyle = palette.muted; g.font = "10px system-ui, Segoe UI, Arial";
  g.fillText(d.attr, W - pad, sy + 86); g.textAlign = "left";
  // corner ticks
  g.strokeStyle = palette.accent; g.lineWidth = 2;
  for (const [x, y, dx, dy] of [[pad, pad, 22, 0], [pad, pad, 0, 22], [W - pad, pad, -22, 0], [W - pad, pad, 0, 22], [pad, H - pad, 22, 0], [pad, H - pad, 0, -22], [W - pad, H - pad, -22, 0], [W - pad, H - pad, 0, -22]]) {
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + dx, y + dy); g.stroke();
  }
  return d;
}

export async function openExport() {
  let captured;
  try { captured = await grab(); } catch (e) { toast("Could not capture the map canvas: " + e.message); return; }
  let style = "dark";
  let preview;
  const render = () => {
    const c = document.createElement("canvas"); c.width = captured.W; c.height = captured.H;
    c.getContext("2d").drawImage(captured.canvas, 0, 0);
    frame(c, captured.W, captured.H, style, captured.canvas);
    preview = c;
    const host = document.getElementById("exportPreview");
    if (host) { host.innerHTML = ""; host.append(el("img", { src: c.toDataURL("image/png"), style: { width: "100%", borderRadius: "8px", border: "1px solid var(--line)" } })); }
  };
  openModal("Export view — branded PNG / WebP / SVG", (b) => {
    const styleSel = el("select", { onchange: (e) => { style = e.target.value; render(); } },
      el("option", { value: "dark" }, "Atlas dark"),
      el("option", { value: "cream" }, "Survey cream"),
      el("option", { value: "blueprint" }, "Blueprint"));
    b.append(el("div", { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", marginBottom: "8px" } },
      el("strong", "Frame style"), styleSel,
      el("button.btn.small", { type: "button", onclick: () => download(`atlas-${Date.now()}.png`, preview.toDataURL("image/png"), "image/png") }, "⬇ PNG"),
      el("button.btn.small", { type: "button", onclick: () => {
        const webp = preview.toDataURL("image/webp", 0.95);
        download(`atlas-${Date.now()}.webp`, webp, "image/webp");
      } }, "⬇ WebP"),
      el("button.btn.small", { type: "button", onclick: () => {
        const d = dataLines();
        const png = preview.toDataURL("image/png");
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${captured.W}" height="${captured.H}" viewBox="0 0 ${captured.W} ${captured.H}">
<image href="${png}" width="${captured.W}" height="${captured.H}"/>
<metadata>${esc(JSON.stringify(d))}</metadata></svg>`;
        download(`atlas-${Date.now()}.svg`, svg, "image/svg+xml");
      } }, "⬇ SVG"),
    ));
    b.append(el("div", { id: "exportPreview" }));
    render();
  });
}

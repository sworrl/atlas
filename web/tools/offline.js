// Offline areas: draw a box, a circle or a line with a buffer, pick layers
// and zooms, see a live estimate, start a seed job, follow its progress.
// Needs a key with the seed scope; without one the panel says so plainly.

import { state, ctx, on } from "../core/state.js";
import { api, whoami, hasScope, ApiError } from "../core/api.js";
import { el, debounce, fmtBytes, nf, circle, haversine } from "../core/util.js";
import { raster } from "../core/catalog.js";
import { fmtDist } from "../core/units.js";
import * as draw from "./draw.js";
import { openLeft } from "../ui/panels.js";
import { toast } from "../ui/toast.js";

let root, est, jobsBox, layerBox, shapeSel, areaNote, startBtn;
const form = { shape: "box", layers: new Set(["usgs-topo", "esri-clarity"]), minzoom: 8, maxzoom: 14, buffer: 2, coords: [] };
let pollT = null;

function spec() {
  const c = form.coords;
  const s = { name: "Viewer area " + new Date().toLocaleString(), layers: [...form.layers], minzoom: +form.minzoom, maxzoom: +form.maxzoom, owner: "atlas viewer" };
  if (form.shape === "box" && c.length >= 2) {
    const xs = c.map((p) => p[0]), ys = c.map((p) => p[1]);
    s.bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  } else if (form.shape === "circle" && c.length >= 2) {
    s.center = c[0]; s.radius_km = haversine(c[0], c[1]) / 1000;
  } else if (form.shape === "line" && c.length >= 2) {
    s.polyline = c; s.buffer_m = +form.buffer * 1000;
  } else return null;
  return s;
}

const estimate = debounce(async () => {
  const s = spec();
  if (!s || !s.layers.length) { est.textContent = "Draw an area and pick at least one layer."; startBtn.disabled = true; return; }
  est.textContent = "Estimating...";
  try {
    const r = await api("/api/seed/estimate", { method: "POST", body: s, owner: "seedest" });
    est.dataset.tiles = r.tiles_upper_bound;
    est.textContent = `About ${fmtBytes(r.approx_bytes)}, ${nf(r.tiles_upper_bound)} tiles at most.`;
    startBtn.disabled = false;
  } catch (e) { if (e.name !== "AbortError") { est.textContent = e.message; startBtn.disabled = true; } }
}, 250);

function drawPreview(c) {
  form.coords = c;
  if (form.shape === "box" && c.length >= 2) {
    const [a, b] = [c[0], c[c.length - 1]];
    draw.setLabels([{ at: [(a[0] + b[0]) / 2, Math.max(a[1], b[1])], text: "Area" }]);
  }
  estimate();
}

function startDraw() {
  const shape = form.shape;
  draw.start({
    mode: shape === "line" ? "line" : "points2", max: shape === "line" ? undefined : 2, coords: [],
    hint: shape === "box" ? "Click two opposite corners. Esc to cancel." : shape === "circle" ? "Click the centre, then a point on the edge. Esc to cancel." : "Click along the route. Double-click to finish. Esc to cancel.",
    display: (c) => {
      if (shape === "box" && c.length >= 2) { const [a, b] = c; return [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]], [a[0], a[1]]]; }
      if (shape === "circle" && c.length >= 2) return circle(c[0], haversine(c[0], c[1]));
      return draw.densify(c);
    },
    onChange: (c) => drawPreview(c),
    keepEditing: true,
  });
}

function drawLayers() {
  layerBox.innerHTML = "";
  for (const l of ctx.catalog.raster) {
    if (l.kind === "alias") continue;
    const seedable = l.freshness?.seedable !== false && l.seedable !== false;
    const id = "seed-" + l.id;
    layerBox.append(el("label.row", { title: seedable ? l.description : (l.policy || "This source cannot be downloaded in bulk.") },
      el("input", { type: "checkbox", id, disabled: !seedable, checked: seedable && form.layers.has(l.id), "data-layer": l.id,
        onchange: (e) => { e.target.checked ? form.layers.add(l.id) : form.layers.delete(l.id); estimate(); } }),
      el("span", l.name, seedable ? null : el("small", { style: { display: "block" } }, l.policy || "Not downloadable"))));
  }
}

async function drawJobs() {
  if (!jobsBox) return;
  try {
    const js = await api("/api/seed");
    jobsBox.innerHTML = "";
    const w = await whoami();
    const list = js.filter((j) => ["running", "queued"].includes(j.state)).concat(js.filter((j) => !["running", "queued"].includes(j.state)).slice(0, 5));
    if (!list.length) jobsBox.append(el("p.empty", "No downloads yet."));
    for (const j of list) {
      const running = ["running", "queued"].includes(j.state);
      jobsBox.append(el("div.job", { "data-job": j.id },
        el("strong", j.spec.name), el("small", ` ${j.state}`),
        el("div.bar", el("i", { style: { width: Math.min(100, j.percent) + "%" } })),
        el("small", `${j.percent}%${j.rate_units_per_s ? `, ${nf(j.rate_units_per_s)} tiles a second` : ""}${j.eta ? `, ${j.eta} left` : ""}. ${nf(j.done)} of ${nf(j.total)}${j.failed ? `, ${nf(j.failed)} failed` : ""}.`),
        running && hasScope(w, "seed") ? el("div.actions", el("button", { type: "button", "data-cancel": j.id, onclick: async () => {
          try { await api(`/api/seed/${j.id}`, { method: "DELETE" }); toast("Download cancelled."); drawJobs(); } catch (e) { toast(e.message); }
        } }, "Cancel")) : null));
    }
    clearTimeout(pollT);
    if (list.some((j) => ["running", "queued"].includes(j.state)) && root?.isConnected) pollT = setTimeout(drawJobs, 3000);
  } catch (e) { jobsBox.innerHTML = ""; jobsBox.append(el("p.err", e.message)); }
}

async function render(node) {
  root = node;
  node.innerHTML = "";
  const w = await whoami();
  if (!hasScope(w, "seed")) {
    node.append(el("p.note.no-seed", "This needs a key that can download areas. Reading the map works without one; add a key with the seed scope in Settings to save areas for offline use."),
      el("div.actions", el("button", { type: "button", onclick: () => openLeft("settings") }, "Open Settings")));
    jobsBox = el("div");
    node.append(el("h3", "Downloads on this server"), jobsBox);
    drawJobs();
    return;
  }
  shapeSel = el("div.seg", { role: "group", "aria-label": "Area shape" },
    ...[["box", "Box"], ["circle", "Circle"], ["line", "Along a line"]].map(([v, t]) => el("button", { type: "button", "aria-pressed": form.shape === v ? "true" : "false",
      onclick: (e) => { form.shape = v; for (const b of shapeSel.children) b.setAttribute("aria-pressed", b === e.currentTarget ? "true" : "false"); bufRow.hidden = v !== "line"; startDraw(); } }, t)));
  const bufRow = el("label.row", { hidden: form.shape !== "line" }, "Buffer (km)", el("input", { type: "number", min: 0.1, step: 0.1, value: form.buffer, style: { width: "80px" }, oninput: (e) => { form.buffer = e.target.value; estimate(); } }));
  const z = (label, key) => el("label.row", label, el("input", { type: "number", min: 0, max: 19, value: form[key], style: { width: "70px" }, "data-zoom": key, oninput: (e) => { form[key] = e.target.value; estimate(); } }));
  est = el("p.estimate", "Draw an area and pick at least one layer.");
  startBtn = el("button.primary", { type: "button", disabled: true, "data-act": "start-seed", onclick: async () => {
    const s = spec();
    if (!s) return;
    try { const r = await api("/api/seed", { method: "POST", body: s }); toast(`Download started (job ${r.id ?? ""}).`); draw.stop("done"); drawJobs(); }
    catch (e) { toast(e.message); }
  } }, "Start download");
  layerBox = el("div.seed-layers", { style: { maxHeight: "220px", overflow: "auto", border: "1px solid var(--line)", borderRadius: "8px", padding: "4px 8px" } });
  jobsBox = el("div");
  node.append(
    el("p", el("small", "Downloads go to the atlas server, so every device on the home network can use them offline.")),
    el("h3", "1. Draw the area"), shapeSel, bufRow, el("div.actions", el("button", { type: "button", onclick: startDraw }, "Draw now"), el("button", { type: "button", onclick: () => { const b = ctx.map.getBounds(); form.shape = "box"; form.coords = [[b.getWest(), b.getSouth()], [b.getEast(), b.getNorth()]]; draw.start({ mode: "points2", max: 2, coords: form.coords, display: (c) => { const [a, bb] = c; return [[a[0], a[1]], [bb[0], a[1]], [bb[0], bb[1]], [a[0], bb[1]], [a[0], a[1]]]; }, onChange: drawPreview, keepEditing: true }); drawPreview(form.coords); } }, "Use the current view")),
    el("h3", "2. Layers"), layerBox,
    el("h3", "3. Zoom levels"), el("div", { style: { display: "flex", gap: "12px" } }, z("From", "minzoom"), z("To", "maxzoom")),
    est, el("div.actions", startBtn),
    el("h3", "Downloads"), jobsBox,
  );
  drawLayers();
  drawJobs();
}

export function open(opts = {}) {
  if (opts.layers) form.layers = new Set(opts.layers);
  openLeft("offline");
  if (opts.center) {
    form.shape = "circle";
    const edge = [opts.center[0] + 0.1, opts.center[1]];
    form.coords = [opts.center, edge];
    setTimeout(() => {
      draw.start({ mode: "points2", max: 2, coords: form.coords, display: (c) => (c.length >= 2 ? circle(c[0], haversine(c[0], c[1])) : c), onChange: drawPreview, keepEditing: true, hint: "Drag the edge point to size the circle. Esc to cancel." });
      drawPreview(form.coords);
      if (shapeSel) for (const b of shapeSel.children) b.setAttribute("aria-pressed", b.textContent === "Circle" ? "true" : "false");
    }, 50);
  }
}

export const pane = {
  render: (n) => { root = n; },
  onShow: (n) => render(n),
  onHide: () => { clearTimeout(pollT); if (draw.active() && !draw.active().urlKey) draw.stop("panel"); },
};
on("whoami", () => { if (root?.isConnected) render(root); });

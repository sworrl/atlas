// Viewshed / coverage from a point: geomath computes a PNG on the atlas DEM;
// its bounds come back in the X-Viewshed header. Each result is kept as a
// named layer ("vs:<n>") in the layer stack with legend and opacity.

import { state, ctx, on } from "../core/state.js";
import { api } from "../core/api.js";
import { el, nf } from "../core/util.js";
import { format } from "../core/coords.js";
import { fmtDist } from "../core/units.js";
import { registerKind, addOverlay, overlay, removeOverlay } from "../map/layers.js";
import { afterStyle } from "../map/map.js";
import { openRight, closeRight, rightKey } from "../ui/panels.js";
import { explainBtn } from "../ui/explain.js";
import { toast } from "../ui/toast.js";
import * as draw from "./draw.js";

const results = new Map(); // "vs:<n>" -> {url, coordinates, meta, params, name}
let counter = 0;
const form = { h: 10, target: 2, radius: 10, f: "146", eirp: "", min: "" };
let body = null, point = null;

const sid = (id) => "a-vs-" + id.slice(3);

registerKind("vs:", {
  ids: (id) => [sid(id)],
  add: (map, o, before) => {
    const r = results.get(o.id);
    if (!r) return;
    const s = sid(o.id);
    if (!map.getSource(s)) map.addSource(s, { type: "image", url: r.url, coordinates: r.coordinates });
    if (!map.getLayer(s)) map.addLayer({ id: s, type: "raster", source: s, paint: { "raster-opacity": o.opacity, "raster-fade-duration": 0, "raster-resampling": "nearest" } }, "a-ovl");
  },
  style: (map, o) => {
    const s = sid(o.id);
    if (!map.getLayer(s)) return;
    map.setLayoutProperty(s, "visibility", o.visible === false ? "none" : "visible");
    map.setPaintProperty(s, "raster-opacity", o.opacity);
  },
  prune: (map, keep) => {
    const k = new Set(keep.map((o) => sid(o.id)));
    for (const l of map.getStyle().layers) if (l.id.startsWith("a-vs-") && !k.has(l.id)) { map.removeLayer(l.id); map.removeSource(l.id); }
  },
  before: "a-ovl",
});

export const resultFor = (id) => results.get(id);

export function clearAll() {
  for (const id of [...results.keys()]) {
    const r = results.get(id);
    removeOverlay(id);
    if (r?.url) setTimeout(() => URL.revokeObjectURL(r.url), 1000);
  }
  results.clear();
  counter = 0;
  window.__atlasViewshed = null;
}

async function run() {
  if (!point) { toast("Click the map to place the observer first."); return; }
  const out = body.querySelector(".vs-out");
  const q = new URLSearchParams({ lat: point[1].toFixed(6), lon: point[0].toFixed(6), h: form.h, target: form.target, radius: form.radius, f: form.f });
  if (form.eirp !== "") q.set("eirp", form.eirp);
  if (form.min !== "") q.set("min", form.min);
  out.innerHTML = "";
  out.append(el("p.vs-status", "Working out what can be seen... this takes a few seconds."));
  try {
    const r = await api(`/api/sci/rf/viewshed?${q}`, {
      raw: true, retries: 4, owner: "viewshed",
      onRetry: (n) => { out.querySelector(".vs-status").textContent = `Viewshed is busy, trying again (attempt ${n + 1}).`; window.__atlasViewshedRetried = n; },
    });
    const meta = JSON.parse(r.headers.get("X-Viewshed") || "{}");
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const id = "vs:" + ++counter;
    const name = `Viewshed ${counter}: ${format(point[1], point[0], "dd").replace(/(\.\d{3})\d+/g, "$1")}, ${form.radius} km`;
    results.set(id, { url, coordinates: meta.coordinates, meta, params: { ...form, lat: point[1], lon: point[0] }, name });
    addOverlay(id, { opacity: 0.7, defaultOpacity: 0.7 });
    window.__atlasViewshed = { id, meta };
    out.innerHTML = "";
    out.append(el("div.kv.vs-result",
      el("span", "Visible"), el("strong", { "data-visible-pct": meta.visible_pct }, `${nf(meta.visible_pct, 1)}% of the area within ${fmtDist(form.radius * 1000)}`),
      el("span", "Eye height"), el("span", `${nf(meta.eye_amsl_m, 0)} m above sea level`),
      meta.partial_dem ? el("span", "Note") : null, meta.partial_dem ? el("span", "Part of the area has no detailed elevation data.") : null),
      el("p", "Added to Layers as ", el("strong", name), ". Turn it off or change its opacity there."),
      el("p", explainBtn("viewshed")));
  } catch (e) {
    if (e.name === "AbortError") return;
    out.innerHTML = "";
    out.append(el("p.err", e.status === 503 ? "Viewshed is still busy. Try again in a minute." : e.message));
  }
}

function renderForm() {
  body.innerHTML = "";
  const num = (label, key, attrs) => el("label.stack", label, el("input", { type: "number", step: "any", value: form[key], "data-vs": key, ...attrs, oninput: (e) => { form[key] = e.target.value; } }));
  const fsel = el("select", { "data-vs": "f", onchange: (e) => { form.f = e.target.value; } },
    ...[["146", "146 MHz"], ["162.475", "162.475 MHz (NOAA Weather Radio)"], ["446", "446 MHz"], ["915", "915 MHz"], ["2400", "2.4 GHz"], ["5800", "5.8 GHz"]].map(([v, t]) => el("option", { value: v, selected: v === form.f }, t)));
  body.append(
    el("p.vs-point", point ? `Observer at ${format(point[1], point[0], state.settings.coordFormat)}` : "Click the map to place the observer."),
    el("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 10px" } },
      num("Observer height (m above ground)", "h", { min: 0 }), num("Target height (m)", "target", { min: 0 }),
      num("Radius (km, up to 80)", "radius", { min: 1, max: 80 }), el("label.stack", "Frequency", fsel),
      num("EIRP (dBm, for coverage)", "eirp", {}), num("Minimum signal (dBm)", "min", {})),
    el("p", el("small", "Leave EIRP empty for a plain line-of-sight viewshed. With EIRP set, the image shows predicted signal where it is above the minimum.")),
    el("div.actions",
      el("button.primary", { type: "button", "data-act": "run-viewshed", onclick: run }, "Compute viewshed"),
      el("button", { type: "button", onclick: () => {
        const had = results.size;
        clearAll();
        const out = body?.querySelector(".vs-out");
        if (out) out.replaceChildren(el("p", had ? "Viewshed overlays cleared from the map." : "No viewshed overlays to clear."));
        toast(had ? "Viewshed overlays cleared." : "No viewshed overlays to clear.");
      } }, "Clear viewsheds"),
      el("button", { type: "button", onclick: () => import("./viewcone.js").then((m) => m.open(point)) }, "3D view cone (ray-cast)"),
    ),
    el("div.vs-out"),
  );
}

export function open(lnglat) {
  point = lnglat || point;
  body = openRight({ key: "viewshed", title: "Viewshed and coverage", snap: "half", render: () => {}, onClose: (r) => { if (r !== "replaced") draw.stop("panel"); } });
  renderForm();
  draw.start({
    mode: "point", max: 1, coords: point ? [point] : [], urlKey: "viewshed",
    hint: "Click to place the observer. Drag it to move. Esc to close.",
    doneHint: "Drag the observer to move it, then compute. Esc to close.",
    onChange: (c) => { point = c[0] || null; const p = body?.querySelector(".vs-point"); if (p) p.textContent = point ? `Observer at ${format(point[1], point[0], state.settings.coordFormat)}` : "Click the map to place the observer."; },
    onStop: (reason) => { if (reason !== "replaced" && rightKey() === "viewshed") closeRight("tool"); },
    keepEditing: true,
  });
  if (point) draw.finish();
}

export { run as compute };

export function install() {
  // restore image sources after a style change (handled by the kind via layers.sync)
}

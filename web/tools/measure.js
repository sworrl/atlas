// Measure distance (path) and area with true geodesics: every number comes
// from geomath (Karney) via /api/sci/geodesic/*, and the drawn line is the
// densified geodesic the server returns.

import { state, ctx, on } from "../core/state.js";
import { sci } from "../core/api.js";
import { el, copyText, debounce } from "../core/util.js";
import { fmtDist, fmtArea, DIST_UNITS, AREA_UNITS, distUnit, areaUnit, fmtDeg } from "../core/units.js";
import { nf } from "../core/util.js";
import * as draw from "./draw.js";
import { openRight, closeRight, rightKey } from "../ui/panels.js";
import { explainBtn } from "../ui/explain.js";
import { toast } from "../ui/toast.js";

const segCache = new Map(); // "lon,lat|lon,lat" -> {inv, line}
let result = { mode: "measure", segs: [], total: 0, area: null, perimeter: null };
let unit = null, aunit = null, body = null;
let mode = "measure";

const key = (a, b) => `${a[0].toFixed(7)},${a[1].toFixed(7)}|${b[0].toFixed(7)},${b[1].toFixed(7)}`;

async function seg(a, b) {
  const k = key(a, b);
  if (segCache.has(k)) return segCache.get(k);
  const p = Promise.all([
    sci("geodesic/inverse", { lat1: a[1], lon1: a[0], lat2: b[1], lon2: b[0] }),
    sci("geodesic/line", { lat1: a[1], lon1: a[0], lat2: b[1], lon2: b[0], n: 64 }),
  ]).then(([inv, line]) => ({ inv: inv.geodesic, line: line.features[0].geometry.coordinates }));
  segCache.set(k, p);
  p.catch(() => segCache.delete(k));
  return p;
}

const compute = debounce(async (coords, closed) => {
  const pts = closed && coords.length >= 3 ? [...coords, coords[0]] : coords;
  try {
    const segs = await Promise.all(pts.slice(1).map((b, i) => seg(pts[i], b)));
    result.segs = segs;
    result.total = segs.reduce((s, x) => s + x.inv.dist_m, 0);
    if (closed && coords.length >= 3) {
      const a = await sci("geodesic/area", { coords: coords.map((p) => `${p[0]},${p[1]}`).join("|") });
      result.area = a.area_m2; result.perimeter = a.perimeter_m; result.sphereErr = a.sphere_error_pct;
    } else { result.area = null; result.perimeter = null; }
    // geodesic display line
    const line = [];
    segs.forEach((s, i) => { const c = s.line.slice(); if (i) c.shift(); line.push(...c); });
    displayLine = line;
    draw.setLabels(segs.map((s, i) => ({ at: s.line[Math.floor(s.line.length / 2)], text: fmtDist(s.inv.dist_m, unit) })));
    window.__atlasMeasure = { ...result, line };
    update();
  } catch (e) {
    draw.setLive("Could not measure: " + e.message);
  }
}, 80);

let displayLine = null;

function update() {
  const u = unit || distUnit(result.total);
  const txt = mode === "area" && result.area != null
    ? `Area ${fmtArea(result.area, aunit)}, perimeter ${fmtDist(result.perimeter, u)}`
    : `Total ${fmtDist(result.total, u)}`;
  draw.setLive(txt);
  if (!body || rightKey() !== "measure") return;
  renderPanel();
}

function renderPanel() {
  body.innerHTML = "";
  const u = unit || distUnit(result.total);
  const unitSel = el("select", { "aria-label": "Distance units", "data-units": "dist", onchange: (e) => { unit = e.target.value; update(); compute(draw.coords(), mode === "area"); } },
    ...Object.keys(DIST_UNITS).map((k) => el("option", { value: k, selected: k === u }, k)));
  body.append(
    el("div.seg", { role: "group", "aria-label": "Measure" },
      el("button", { type: "button", "aria-pressed": mode === "measure" ? "true" : "false", onclick: () => start("measure", draw.coords()) }, "Distance"),
      el("button", { type: "button", "aria-pressed": mode === "area" ? "true" : "false", onclick: () => start("area", draw.coords()) }, "Area")),
    el("label.row", "Units", unitSel),
  );
  const tot = el("div.kv.measure-result");
  tot.append(el("span", "Total distance"), el("strong", { "data-total-m": result.total }, fmtDist(result.total, u)));
  if (mode === "area") {
    const au = aunit || areaUnit(result.area || 0);
    const aSel = el("select", { "aria-label": "Area units", onchange: (e) => { aunit = e.target.value; update(); } }, ...Object.keys(AREA_UNITS).map((k) => el("option", { value: k, selected: k === au }, k)));
    tot.append(el("span", "Area"), el("strong", { "data-area-m2": result.area ?? "" }, result.area != null ? fmtArea(result.area, au) : "Add 3 or more points"), el("span", "Area units"), aSel);
    if (result.perimeter != null) tot.append(el("span", "Perimeter"), el("span", fmtDist(result.perimeter, u)));
    if (result.area != null) {
      tot.append(el("span", "In other units"), el("span", Object.keys(AREA_UNITS).map((k) => fmtArea(result.area, k)).join(", ")));
      if (result.sphereErr != null) tot.append(el("span", "Sphere error"), el("span", `${nf(result.sphereErr, 3)}% if the Earth were a sphere`));
    }
  }
  body.append(tot, el("p", explainBtn("geodesic", "How geodesic distance and area work")));
  if (result.segs.length) {
    body.append(el("h3", "Segments"));
    const t = el("table", { style: { width: "100%", fontSize: "13px", borderCollapse: "collapse" } },
      el("tr", el("th", { style: { textAlign: "left" } }, "#"), el("th", { style: { textAlign: "right" } }, "Length"), el("th", { style: { textAlign: "right" } }, "Start bearing"), el("th", { style: { textAlign: "right" } }, "End bearing")));
    result.segs.forEach((s, i) => t.append(el("tr", el("td", String(i + 1)), el("td", { style: { textAlign: "right" } }, fmtDist(s.inv.dist_m, u)),
      el("td", { style: { textAlign: "right" } }, fmtDeg((s.inv.azi1_deg + 360) % 360, 2)), el("td", { style: { textAlign: "right" } }, fmtDeg((s.inv.azi2_deg + 360) % 360, 2)))));
    body.append(t);
  }
  body.append(el("div.actions",
    el("button", { type: "button", onclick: async () => {
      const txt = mode === "area" && result.area != null ? `${fmtArea(result.area, aunit)}, perimeter ${fmtDist(result.perimeter, u)}` : fmtDist(result.total, u);
      toast((await copyText(txt)) ? "Copied." : "Could not copy.");
    } }, "Copy result"),
    el("button", { type: "button", onclick: () => import("./profile.js").then((m) => m.start(draw.coords(), { auto: true })) }, "Elevation profile"),
    el("button", { type: "button", onclick: () => import("../places/store.js").then((m) => { m.addShape(mode === "area" ? "polygon" : "path", draw.coords()); toast("Saved to My Places."); }) }, "Save to My Places"),
  ));
}

export function start(m = "measure", coords = []) {
  mode = m === "area" ? "area" : "measure";
  result = { mode, segs: [], total: 0, area: null, perimeter: null };
  displayLine = null;
  body = openRight({ key: "measure", title: mode === "area" ? "Measure area" : "Measure distance", snap: "peek", render: () => {}, onClose: (r) => { if (r !== "replaced") draw.stop("panel"); } });
  draw.start({
    mode: mode === "area" ? "polygon" : "line", coords, urlKey: mode,
    hint: mode === "area" ? "Click to add corners. Double-click or Enter to finish. Esc to cancel." : "Click to add points. Double-click or Enter to finish. Esc to cancel.",
    display: (c, closed) => (displayLine && displayLine.length > 2 ? displayLine : draw.densify(closed ? [...c, c[0]] : c)),
    onChange: (c) => { displayLine = null; compute(c, mode === "area"); },
    onStop: (reason) => { if (reason !== "replaced" && rightKey() === "measure") closeRight("tool"); window.__atlasMeasure = null; },
    keepEditing: true,
  });
  renderPanel();
}

export const getResult = () => result;

export function install() {
  on("settings", (k) => { if (k === "units") { unit = null; update(); } });
}

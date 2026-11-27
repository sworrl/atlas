// Bottom dock Feature Table & Property Filter (S5 & S6).
// Browses features of any active POI layer, filters by text or property
// expression (e.g. `maxheight < 14`, `elevation > 1000`, `state = WV`), sorts
// columns, highlights/flies on row click, and exports filtered rows as CSV or
// GeoJSON.

import { state, ctx, on } from "../core/state.js";
import { el, nf, debounce } from "../core/util.js";
import { poiLayer } from "../core/catalog.js";
import { features as poiFeatures } from "../map/poi.js";
import { flyTo } from "../map/nav.js";
import { registerDockTab, showDock, dockOpen } from "./panels.js";
import { select, centroid } from "./card.js";

let pane = null;
let layerSel = null;
let inViewCb = null;
let filterIn = null;
let countEl = null;
let tableHost = null;

let curLayer = "";
let onlyInView = true;
let queryText = "";
let sortCol = "name";
let sortAsc = true;
let curRows = [];

function parseExprFilter(q) {
  const m = q.trim().match(/^([a-zA-Z0-9_.:-]+)\s*(<=|>=|!=|=|<|>|:)\s*(.+)$/);
  if (!m) return null;
  const [, field, op, rawVal] = m;
  const valStr = rawVal.trim().replace(/^["']|["']$/g, "");
  const valNum = Number(valStr);
  return (props) => {
    const pv = props?.[field];
    if (pv == null) return false;
    const pNum = typeof pv === "number" ? pv : parseFloat(String(pv));
    if (!isNaN(valNum) && !isNaN(pNum)) {
      if (op === "<") return pNum < valNum;
      if (op === "<=") return pNum <= valNum;
      if (op === ">") return pNum > valNum;
      if (op === ">=") return pNum >= valNum;
      if (op === "=" || op === ":") return Math.abs(pNum - valNum) < 1e-6;
      if (op === "!=") return Math.abs(pNum - valNum) >= 1e-6;
    }
    const ps = String(pv).toLowerCase();
    const vs = valStr.toLowerCase();
    if (op === "=" || op === ":") return ps.includes(vs);
    if (op === "!=") return !ps.includes(vs);
    return false;
  };
}

function activePoiLayers() {
  return state.overlays.filter((o) => o.id.startsWith("poi:") && o.visible !== false).map((o) => o.id.slice(4));
}

function downloadBlob(filename, content, type) {
  const b = new Blob([content], { type });
  const u = URL.createObjectURL(b);
  const a = document.createElement("a");
  a.href = u;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(u), 2000);
}

function exportCSV() {
  if (!curRows.length) return;
  const cols = discoverColumns(curRows);
  const escCSV = (v) => {
    if (v == null) return "";
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ["id", "name", "lat", "lon", ...cols].map(escCSV).join(",");
  const lines = curRows.map((r) => {
    const p = r.f.properties || {};
    return [r.id, r.name, r.ll ? nf(r.ll[1], 5) : "", r.ll ? nf(r.ll[0], 5) : "", ...cols.map((c) => p[c])].map(escCSV).join(",");
  });
  downloadBlob(`${curLayer || "features"}.csv`, [header, ...lines].join("\n"), "text/csv");
}

function exportGeoJSON() {
  if (!curRows.length) return;
  const fc = {
    type: "FeatureCollection",
    features: curRows.map((r) => r.f),
  };
  downloadBlob(`${curLayer || "features"}.geojson`, JSON.stringify(fc, null, 2), "application/geo+json");
}

function discoverColumns(rows) {
  const counts = new Map();
  const skip = new Set(["_fid", "_id", "id", "name", "updated", "valid_from", "valid_until"]);
  for (const r of rows.slice(0, 100)) {
    const p = r.f.properties || {};
    for (const k of Object.keys(p)) {
      if (skip.has(k) || p[k] == null || p[k] === "") continue;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([k]) => k);
}

function refreshTable() {
  if (!pane || dockOpen() !== "table") return;
  const active = activePoiLayers();
  const prev = curLayer;
  layerSel.innerHTML = "";
  if (!active.length) {
    layerSel.append(el("option", { value: "" }, "No active POI layers"));
    curLayer = "";
    tableHost.innerHTML = "";
    tableHost.append(el("p.empty", "Turn on any POI layer in the Layers panel to inspect and filter its features here."));
    countEl.textContent = "0 features";
    return;
  }
  if (!active.includes(curLayer)) curLayer = active[0];
  for (const id of active) {
    const l = poiLayer(id);
    layerSel.append(el("option", { value: id, selected: id === curLayer }, l?.name || id));
  }
  if (prev !== curLayer) layerSel.value = curLayer;

  const raw = poiFeatures(curLayer) || [];
  const bounds = onlyInView && ctx.map ? ctx.map.getBounds() : null;
  const exprFn = queryText ? parseExprFilter(queryText) : null;
  const subQ = !exprFn && queryText ? queryText.trim().toLowerCase() : "";

  const rows = [];
  for (const f of raw) {
    const ll = centroid(f.geometry);
    if (bounds && ll) {
      if (ll[0] < bounds.getWest() || ll[0] > bounds.getEast() || ll[1] < bounds.getSouth() || ll[1] > bounds.getNorth()) {
        continue;
      }
    }
    const p = f.properties || {};
    const id = String(p._fid ?? f.id ?? p.id ?? "");
    const name = String(p.name || p.label || p.headline || p.callsign || id);
    if (exprFn) {
      if (!exprFn(p)) continue;
    } else if (subQ) {
      const hay = (name + " " + JSON.stringify(p)).toLowerCase();
      if (!hay.includes(subQ)) continue;
    }
    rows.push({ id, name, ll, f });
  }

  const cols = discoverColumns(rows);
  rows.sort((a, b) => {
    let va = sortCol === "name" ? a.name : (a.f.properties?.[sortCol] ?? "");
    let vb = sortCol === "name" ? b.name : (b.f.properties?.[sortCol] ?? "");
    const na = Number(va), nb = Number(vb);
    let cmp = 0;
    if (!isNaN(na) && !isNaN(nb) && va !== "" && vb !== "") cmp = na - nb;
    else cmp = String(va).localeCompare(String(vb), undefined, { numeric: true });
    return sortAsc ? cmp : -cmp;
  });

  curRows = rows;
  countEl.textContent = `${rows.length.toLocaleString()} of ${raw.length.toLocaleString()} features`;

  tableHost.innerHTML = "";
  if (!rows.length) {
    tableHost.append(el("p.empty", "No features match the current viewport or filter."));
    return;
  }

  const th = (col, label) => el("th", {
    style: { cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" },
    onclick: () => {
      if (sortCol === col) sortAsc = !sortAsc;
      else { sortCol = col; sortAsc = true; }
      refreshTable();
    },
  }, label, sortCol === col ? (sortAsc ? " ▲" : " ▼") : "");

  const tbody = el("tbody");
  for (const r of rows.slice(0, 300)) {
    const p = r.f.properties || {};
    const tr = el("tr", {
      style: { cursor: "pointer" },
      onclick: () => {
        if (r.ll) flyTo({ center: r.ll, zoom: Math.max(ctx.map.getZoom(), 13) });
        select(`poi:${curLayer}:${r.id}`);
      },
    },
    el("td", el("strong", r.name)),
    el("td.mono", r.ll ? `${nf(r.ll[1], 4)}, ${nf(r.ll[0], 4)}` : "—"),
    ...cols.map((c) => {
      const v = p[c];
      return el("td", v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
    }),
    );
    tbody.append(tr);
  }

  tableHost.append(
    el("table.t-compact", { style: { width: "100%", fontSize: "12px" } },
      el("thead", el("tr", th("name", "Name"), el("th", "Lat, Lon"), ...cols.map((c) => th(c, c)))),
      tbody,
    ),
  );
}

function renderDock(node) {
  pane = node;
  layerSel = el("select", {
    "aria-label": "Select POI Layer",
    onchange: (e) => { curLayer = e.target.value; refreshTable(); },
  });
  inViewCb = el("input", {
    type: "checkbox",
    checked: onlyInView,
    onchange: (e) => { onlyInView = e.target.checked; refreshTable(); },
  });
  filterIn = el("input", {
    type: "search",
    placeholder: "Filter text or expr (e.g. maxheight < 14, state = WV)…",
    style: { minWidth: "240px", flex: "1" },
    oninput: debounce((e) => { queryText = e.target.value; refreshTable(); }, 150),
  });
  countEl = el("span.muted.mono", { style: { fontSize: "11.5px", whiteSpace: "nowrap" } }, "0 features");

  const bar = el("div.row", {
    style: { gap: "8px", padding: "6px 8px", borderBottom: "1px solid var(--border, rgba(255,255,255,0.1))", flexWrap: "wrap", alignItems: "center" },
  },
  layerSel,
  el("label.row", { style: { fontSize: "12px", whiteSpace: "nowrap" } }, inViewCb, "In map view"),
  filterIn,
  countEl,
  el("button.btn.small", { type: "button", onclick: exportCSV }, "CSV"),
  el("button.btn.small", { type: "button", onclick: exportGeoJSON }, "GeoJSON"),
  );

  tableHost = el("div.dock-table-wrap", { style: { flex: "1", overflow: "auto", padding: "0 8px 6px" } });
  node.append(el("div", { style: { display: "flex", flexDirection: "column", height: "100%" } }, bar, tableHost));
}

export function openTable(layerId) {
  if (layerId) curLayer = layerId.replace(/^poi:/, "");
  if (!pane) registerDockTab("table", "Feature Table", renderDock, () => refreshTable());
  showDock("table");
  refreshTable();
}

export function install() {
  registerDockTab("table", "Feature Table", renderDock, () => refreshTable());
  const debouncedRefresh = debounce(() => { if (dockOpen() === "table") refreshTable(); }, 250);
  on("poiData", debouncedRefresh);
  on("overlays", debouncedRefresh);
  ctx.map?.on("moveend", debouncedRefresh);
}

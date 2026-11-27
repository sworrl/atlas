// Import KML, KMZ, GPX, GeoJSON, and Encrypted `.atlasvault` bundles;
// export any folder or the entire encrypted vault (`.atlasvault` AES-256-GCM,
// Share Code, KML, GPX, or GeoJSON).

import { kmlWithFolders, gpx } from "../vendor/togeojson@7.1.2/togeojson.es.mjs";
import { unzipSync, strFromU8 } from "../vendor/fflate@0.8.2/browser.js";
import {
  add,
  addFolder,
  node,
  leaves,
  changed,
  tree,
  encryptPayload,
  decryptPayload,
  addHistoryItem,
} from "./store.js";
import { download, esc, LS } from "../core/util.js";
import { emit } from "../core/state.js";

const KIND = { Point: "placemark", MultiPoint: "placemark", LineString: "path", MultiLineString: "track", Polygon: "polygon", MultiPolygon: "polygon" };

function styleOf(p = {}) {
  return {
    color: p.stroke || p["marker-color"] || p.fill || (p.kind === "property" ? "#10b981" : "#e8432e"),
    width: p["stroke-width"] ? +p["stroke-width"] : 3,
    fillOpacity: p["fill-opacity"] != null ? +p["fill-opacity"] : 0.25,
    icon: p.icon ? "pin" : "",
  };
}

function itemFromFeature(f) {
  const g = f.geometry;
  if (!g) return null;
  const p = f.properties || {};
  let desc = p.description;
  if (desc && typeof desc === "object") desc = desc.value || "";
  let propMeta = p.property;
  if (typeof propMeta === "string" && propMeta.startsWith("{")) {
    try { propMeta = JSON.parse(propMeta); } catch {}
  }
  const isProp = p.kind === "property" || Boolean(propMeta && typeof propMeta === "object" && (propMeta.apn || propMeta.zoning || propMeta.owner));
  return {
    type: isProp ? "property" : (KIND[g.type] || "placemark"),
    name: p.name || p.title || "Untitled",
    notes: desc || p.desc || p.notes || "",
    property: isProp ? (propMeta || {}) : undefined,
    style: styleOf(p),
    geometry: g,
    props: p,
  };
}

function addTree(children, parentId) {
  let n = 0;
  for (const c of children) {
    if (c.type === "folder") {
      const f = add({ type: "folder", name: c.meta?.name || "Folder", children: [], open: false }, parentId);
      n += addTree(c.children || [], f.id);
    } else if (c.type === "Feature") {
      const it = itemFromFeature(c);
      if (it) { add(it, parentId); n++; }
    }
  }
  return n;
}

// Import an encrypted `.atlasvault` envelope (either from file or share string)
export async function importEncryptedVault(envelopeOrText, passphrase = "", mergeMode = "merge") {
  const env = typeof envelopeOrText === "string" ? JSON.parse(envelopeOrText) : envelopeOrText;
  const dec = await decryptPayload(env, passphrase);
  let importedCount = 0;

  if (mergeMode === "replace" && Array.isArray(dec.root)) {
    tree.root = dec.root;
    if (Array.isArray(dec.history)) tree.history = dec.history;
    if (Array.isArray(dec.bookmarks)) LS.set("atlas.bookmarks.v1", dec.bookmarks);
    changed();
    emit("bookmarks");
    return { folder: "my", count: leaves({ children: tree.root }).length };
  }

  // Merge mode: merge folders/items into My Places & Property Maps & History
  if (Array.isArray(dec.root)) {
    for (const rootFolder of dec.root) {
      const targetId = rootFolder.id === "props" ? "props" : rootFolder.id === "temp" ? "temp" : "my";
      for (const child of rootFolder.children || []) {
        add(structuredClone(child), targetId);
        importedCount++;
      }
    }
  } else if (Array.isArray(dec.items)) {
    for (const child of dec.items) {
      add(structuredClone(child), child.type === "property" ? "props" : "my");
      importedCount++;
    }
  }
  if (Array.isArray(dec.history)) {
    for (const h of dec.history.slice().reverse()) {
      addHistoryItem(h);
    }
  }
  changed();
  return { folder: "my", count: importedCount };
}

export async function exportEncryptedVault({ passphrase = "", includeHistory = true, onlyNodeId = null } = {}) {
  let payload;
  if (onlyNodeId) {
    const target = node(onlyNodeId);
    if (!target) throw new Error("Item or folder not found.");
    payload = {
      version: 2,
      exported_at: new Date().toISOString(),
      items: target.children ? target.children : [target],
      history: [],
    };
  } else {
    payload = {
      version: 2,
      exported_at: new Date().toISOString(),
      root: tree.root,
      history: includeHistory ? (tree.history || []) : [],
      bookmarks: LS.get("atlas.bookmarks.v1", []),
    };
  }
  const env = await encryptPayload(payload, passphrase);
  return JSON.stringify(env, null, 2);
}

export async function downloadEncryptedVault(opts = {}) {
  const json = await exportEncryptedVault(opts);
  const stamp = new Date().toISOString().slice(0, 10);
  const name = opts.onlyNodeId ? `${(node(opts.onlyNodeId)?.name || "parcel").replace(/[^\w.-]+/g, "_")}.atlasvault` : `atlas-vault-${stamp}.atlasvault`;
  download(name, json, "application/vnd.atlas.vault+json");
  return json;
}

export async function importFile(file, passphrase = "") {
  const name = file.name || "import";
  const ext = name.toLowerCase().split(".").pop();
  let text;
  if (ext === "kmz") {
    const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
    const kmlName = Object.keys(files).find((k) => /(^|\/)doc\.kml$/i.test(k)) || Object.keys(files).find((k) => k.toLowerCase().endsWith(".kml"));
    if (!kmlName) throw new Error("That KMZ has no KML document inside.");
    text = strFromU8(files[kmlName]);
  } else text = await file.text();

  // Check if file is an encrypted `.atlasvault` or JSON with `format: "atlas-vault-v2"`
  if (ext === "atlasvault" || (ext === "json" && text.includes('"atlas-vault-v2"'))) {
    return importEncryptedVault(text, passphrase, "merge");
  }

  const folder = addFolder(name.replace(/\.[^.]+$/, ""), "temp");
  let count = 0;
  if (ext === "kml" || ext === "kmz") {
    const dom = new DOMParser().parseFromString(text, "text/xml");
    const root = kmlWithFolders(dom, { skipNullGeometry: true });
    count = addTree(root.children || [], folder.id);
  } else if (ext === "gpx") {
    const dom = new DOMParser().parseFromString(text, "text/xml");
    const fc = gpx(dom);
    for (const f of fc.features) { const it = itemFromFeature(f); if (it) { add(it, folder.id); count++; } }
  } else if (ext === "geojson" || ext === "json") {
    const gj = JSON.parse(text);
    const feats = gj.type === "FeatureCollection" ? gj.features : gj.type === "Feature" ? [gj] : [{ type: "Feature", geometry: gj, properties: {} }];
    const folders = new Map();
    for (const f of feats) {
      const it = itemFromFeature(f);
      if (!it) continue;
      const path = (f.properties?.folder || "").split("/").filter(Boolean);
      let parent = folder.id, key = "";
      for (const part of path) {
        key += "/" + part;
        if (!folders.has(key)) folders.set(key, add({ type: "folder", name: part, children: [], open: false }, parent).id);
        parent = folders.get(key);
      }
      add(it, parent); count++;
    }
  } else throw new Error("Atlas can read .atlasvault, KML, KMZ, GPX and GeoJSON files.");
  changed();
  return { folder: folder.id, count };
}

// ---------- export ----------
const x = (s) => esc(s);
const kmlColor = (hex, alpha = 1) => {
  const h = (hex || "#e8432e").replace("#", "");
  const a = Math.round(alpha * 255).toString(16).padStart(2, "0");
  return a + h.slice(4, 6) + h.slice(2, 4) + h.slice(0, 2);
};
function coordsKml(c) { return c.map((p) => `${+p[0].toFixed(8)},${+p[1].toFixed(8)}${p[2] != null ? "," + p[2] : ""}`).join(" "); }
function geomKml(g) {
  switch (g.type) {
    case "Point": return `<Point><coordinates>${coordsKml([g.coordinates])}</coordinates></Point>`;
    case "LineString": return `<LineString><tessellate>1</tessellate><coordinates>${coordsKml(g.coordinates)}</coordinates></LineString>`;
    case "Polygon": return `<Polygon><outerBoundaryIs><LinearRing><coordinates>${coordsKml(g.coordinates[0])}</coordinates></LinearRing></outerBoundaryIs>${g.coordinates.slice(1).map((r) => `<innerBoundaryIs><LinearRing><coordinates>${coordsKml(r)}</coordinates></LinearRing></innerBoundaryIs>`).join("")}</Polygon>`;
    case "MultiLineString": return `<MultiGeometry>${g.coordinates.map((l) => geomKml({ type: "LineString", coordinates: l })).join("")}</MultiGeometry>`;
    case "MultiPolygon": return `<MultiGeometry>${g.coordinates.map((p) => geomKml({ type: "Polygon", coordinates: p })).join("")}</MultiGeometry>`;
    case "MultiPoint": return `<MultiGeometry>${g.coordinates.map((p) => geomKml({ type: "Point", coordinates: p })).join("")}</MultiGeometry>`;
    default: return "";
  }
}

export function toKML(n) {
  const rec = (m) => {
    if (m.children) return `<Folder><name>${x(m.name)}</name>${m.children.map(rec).join("")}</Folder>`;
    if (!m.geometry) return "";
    const s = m.style || {};
    const style = `<Style><IconStyle><color>${kmlColor(s.color)}</color></IconStyle><LineStyle><color>${kmlColor(s.color)}</color><width>${s.width || 3}</width></LineStyle><PolyStyle><color>${kmlColor(s.color, s.fillOpacity ?? 0.25)}</color></PolyStyle></Style>`;
    return `<Placemark><name>${x(m.name)}</name>${m.notes ? `<description>${x(m.notes)}</description>` : ""}${style}${geomKml(m.geometry)}</Placemark>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${x(n.name)}</name>${(n.children || [n]).map(rec).join("")}</Document></kml>\n`;
}

export function toGPX(n) {
  const ls = leaves(n).filter((l) => l.geometry);
  const pt = (p, tag) => `<${tag} lat="${+p[1].toFixed(8)}" lon="${+p[0].toFixed(8)}">${p[2] != null ? `<ele>${p[2]}</ele>` : ""}</${tag}>`;
  const wpts = ls.filter((l) => l.geometry.type === "Point").map((l) => `<wpt lat="${+l.geometry.coordinates[1].toFixed(8)}" lon="${+l.geometry.coordinates[0].toFixed(8)}"><name>${x(l.name)}</name>${l.notes ? `<desc>${x(l.notes)}</desc>` : ""}</wpt>`);
  const trks = ls.filter((l) => l.geometry.type !== "Point").map((l) => {
    const g = l.geometry;
    const lines = g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : g.type === "Polygon" ? [g.coordinates[0]] : g.type === "MultiPolygon" ? g.coordinates.map((p) => p[0]) : [];
    return `<trk><name>${x(l.name)}</name>${l.notes ? `<desc>${x(l.notes)}</desc>` : ""}${lines.map((c) => `<trkseg>${c.map((p) => pt(p, "trkpt")).join("")}</trkseg>`).join("")}</trk>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="atlas" xmlns="http://www.topografix.com/GPX/1/1"><metadata><name>${x(n.name)}</name></metadata>${wpts.join("")}${trks.join("")}</gpx>\n`;
}

export function toGeoJSON(n) {
  const out = [];
  const rec = (m, path) => {
    if (m.children) { m.children.forEach((c) => rec(c, m === n ? path : [...path, m.name])); return; }
    if (!m.geometry) return;
    out.push({
      type: "Feature",
      geometry: m.geometry,
      properties: {
        name: m.name,
        description: m.notes || "",
        kind: m.type,
        property: m.property || undefined,
        folder: path.join("/"),
        stroke: m.style?.color,
        "stroke-width": m.style?.width,
        "fill-opacity": m.style?.fillOpacity,
      },
    });
  };
  rec(n, []);
  return JSON.stringify({ type: "FeatureCollection", features: out }, null, 1);
}

export function exportNode(id, fmt) {
  const n = node(id);
  if (!n) return;
  const base = (n.name || "places").replace(/[^\w.-]+/g, "_");
  if (fmt === "kml") download(base + ".kml", toKML(n), "application/vnd.google-earth.kml+xml");
  else if (fmt === "gpx") download(base + ".gpx", toGPX(n), "application/gpx+xml");
  else if (fmt === "vault") downloadEncryptedVault({ onlyNodeId: id });
  else download(base + ".geojson", toGeoJSON(n), "application/geo+json");
}

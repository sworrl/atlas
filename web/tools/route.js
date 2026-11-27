// Driving distance & time bubbles (OSRM Table reach field) and multi-option
// road routing (OSRM + Valhalla). Coupled directly with address/place/POI
// search and map click selection.

import { state, ctx, set, on, emit } from "../core/state.js";
import { api } from "../core/api.js";
import { el, esc, nf, debounce, $, haversine, bearing as brg, destination, pointInRing } from "../core/util.js";
import { parse as parseCoords, format } from "../core/coords.js";
import { fmtDist, fmtElev, compassPoint } from "../core/units.js";
import { poiLayer } from "../core/catalog.js";
import { afterStyle } from "../map/map.js";
import { flyTo } from "../map/nav.js";
import { addOverlay } from "../map/layers.js";
import { openRight, closeRight, rightKey } from "../ui/panels.js";
import { select, gnisCache, centroid } from "../ui/card.js";
import { toast } from "../ui/toast.js";
import { addShape, addPlacemark, addHistoryItem } from "../places/store.js";
import {
  simState,
  FOLLOW_HEIGHT_PRESETS,
  startDriveSimulation,
  startFlyDirectSimulation,
  planAndStartRealFlight,
  setFollowHeightOnTheFly,
  onSimUpdate,
} from "./journey-sim.js";

const ROUTE_COLORS = ["#3b82f6", "#10b981", "#f59e0b", "#a855f7", "#ec4899"];
const RING_COLORS = ["#60a5fa", "#3b82f6", "#2563eb", "#1d4ed8"];
const METERS_PER_MILE = 1609.344;

// ---------- state ----------
export const routeState = {
  tab: "routes",             // "routes" | "bubble"
  origin: null,              // { lnglat: [lon, lat], label: string }
  destination: null,         // { lnglat: [lon, lat], label: string }
  vias: [],                  // [{ lnglat: [lon, lat], label: string }]
  preference: "fastest",     // fastest | scenic | no_highways | no_tolls | shortest
  avoidTolls: false,
  avoidHighways: false,
  routes: [],                // RouteOption[]
  selectedIdx: 0,
  loadingRoutes: false,
  routeError: null,
  pickMode: null,            // null | "origin" | "destination" | "via" | "bubble-origin"

  // Driving bubble state
  bubbleMode: "distance",    // "distance" (Driving Distance in mi/km, NOT crow-flies!) | "time" (Driving Time in min/hr)
  bubbleMiles: 60,           // target road driving distance in miles (when bubbleMode === "distance")
  bubbleMinutes: 60,         // target road driving time in minutes (when bubbleMode === "time")
  bubbleMultiRings: true,    // show concentric 25% / 50% / 75% / 100% road contour rings
  field: null,               // OSRM 24x7 DriveField from /api/route/field
  loadingField: false,
  fieldError: null,
  bubbleSearchQuery: "",
  bubblePlaces: [],          // POIs / searched places inside the bubble with road distance & drive time
  bubbleLayerFilter: "",     // optional POI layer id to list inside bubble

  // Route Corridor & Multi-day / Fuel Planner state
  corridorCategory: "hazards", // "hazards" | "camp" | "fuel" | "water" | "weather" | "legs"
  corridorBufferM: 5000,       // default 5 km corridor width
  corridorHits: [],
  corridorLoading: false,
  vehicleHeightFt: 12.5,       // RV / truck height filter in feet for low-clearance bridges
  legMiles: 220,               // daily leg / fuel range split distance in miles
  routeWeather: null,          // [{label, wx}]
};

let bodyEl = null;
let installed = false;

// ---------- OSRM Reach Field Math (ported & enhanced from WanderMage) ----------

// Group field samples by compass bearing and sort by ring fraction.
function indexField(field) {
  if (!field?.samples?.length) return null;
  if (field._byB) return field._byB;
  const byB = new Map();
  for (const b of field.bearings || []) byB.set(b, []);
  for (const s of field.samples) {
    let arr = byB.get(s.b);
    if (!arr) { arr = []; byB.set(s.b, arr); }
    arr.push(s);
  }
  for (const arr of byB.values()) arr.sort((a, b) => a.r - b.r);
  field._byB = byB;
  return byB;
}

// Interpolate the geographic point [lon, lat] along `bearing` where actual
// road distance (mode="distance", budget in miles) or road time (mode="time",
// budget in minutes) equals `budget`.
export function reachAlong(field, bearing, budget, mode = "distance") {
  const byB = indexField(field);
  if (!byB) return [field.origin[1], field.origin[0]];
  const rings = byB.get(bearing) || [];
  const oLngLat = [field.origin[1], field.origin[0]];
  let prevVal = 0;
  let prevAirMi = 0;

  for (const s of rings) {
    const val = mode === "distance" ? s.mi : s.min;
    if (val == null || val <= 0) continue;
    if (val >= budget) {
      const span = Math.max(val - prevVal, 0.01);
      const t = Math.max(0, Math.min(1, (budget - prevVal) / span));
      const airMi = prevAirMi + t * (s.air_mi - prevAirMi);
      return destination(oLngLat, bearing, airMi * METERS_PER_MILE);
    }
    prevVal = val;
    prevAirMi = s.air_mi;
  }

  if (prevVal > 0) {
    const scale = Math.min(1.35, budget / prevVal);
    return destination(oLngLat, bearing, prevAirMi * scale * METERS_PER_MILE);
  }
  const fallbackMi = mode === "distance" ? budget * 0.25 : (budget / 60) * 18;
  return destination(oLngLat, bearing, fallbackMi * METERS_PER_MILE);
}

// Chaikin corner-cutting smoothing on a closed ring of [lon, lat] coordinates.
export function chaikin(pts, iterations = 2) {
  let out = pts;
  for (let k = 0; k < iterations; k++) {
    const next = [];
    for (let i = 0; i < out.length; i++) {
      const a = out[i], b = out[(i + 1) % out.length];
      next.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]]);
      next.push([0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
    }
    out = next;
  }
  return out;
}

// Build a smooth closed GeoJSON Polygon ring [[lon, lat], ...] for `budget`
// (road miles when mode === "distance", road minutes when mode === "time").
export function buildBubbleRing(field, budget, mode = "distance") {
  if (!field?.bearings?.length || budget <= 0) return null;
  const raw = field.bearings.map((b) => reachAlong(field, b, budget, mode));
  const smooth = chaikin(raw, 2);
  if (smooth.length) smooth.push(smooth[0]);
  return smooth;
}

// Estimate actual road driving distance (miles & meters) and driving time (minutes)
// from `field.origin` to any target (lon, lat) by bilinear interpolation between
// the two bounding compass bearings and radial rings in the OSRM field.
export function estimateRoadReach(lon, lat, field = routeState.field) {
  if (!field?.samples?.length) return null;
  const byB = indexField(field);
  const oLngLat = [field.origin[1], field.origin[0]];
  const airM = haversine(oLngLat, [lon, lat]);
  const airMi = airM / METERS_PER_MILE;
  if (airMi < 0.05) return { miles: 0, meters: 0, minutes: 0, airMiles: 0, bearing: 0 };

  const bDeg = brg(oLngLat, [lon, lat]);
  const step = 15;
  const b0 = (Math.floor(bDeg / step) * step) % 360;
  const b1 = (b0 + step) % 360;
  const tB = (bDeg - b0) / step;

  const interpRay = (bKey) => {
    const rings = byB.get(bKey) || [];
    let pAir = 0, pMin = 0, pMi = 0;
    for (const s of rings) {
      if (s.min == null || s.mi == null) continue;
      if (s.air_mi >= airMi) {
        const f = (airMi - pAir) / Math.max(s.air_mi - pAir, 0.01);
        return {
          min: pMin + f * (s.min - pMin),
          mi: pMi + f * (s.mi - pMi),
        };
      }
      pAir = s.air_mi;
      pMin = s.min;
      pMi = s.mi;
    }
    if (pMin > 0 && pAir > 0) {
      const ratio = airMi / pAir;
      if (ratio <= 1.35) return { min: pMin * ratio, mi: pMi * ratio };
    }
    return null;
  };

  const r0 = interpRay(b0);
  const r1 = interpRay(b1);
  let res = null;
  if (r0 && r1) {
    res = {
      min: r0.min * (1 - tB) + r1.min * tB,
      mi: r0.mi * (1 - tB) + r1.mi * tB,
    };
  } else {
    res = r0 || r1;
  }
  if (!res) return null;
  return {
    miles: res.mi,
    meters: res.mi * METERS_PER_MILE,
    minutes: res.min,
    airMiles: airMi,
    bearing: bDeg,
  };
}

export function fmtDriveTime(minutes) {
  if (minutes == null || !isFinite(minutes)) return "";
  const m = Math.round(minutes);
  if (m < 60) return `${Math.max(1, m)} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h} hr ${rem} min` : `${h} hr`;
}

export function fmtRoadDist(miles) {
  if (miles == null || !isFinite(miles)) return "";
  return fmtDist(miles * METERS_PER_MILE);
}

function isMetric() {
  return state.settings.units === "metric";
}

// Convert user display distance (mi or km) <-> internal miles
function displayDistFromMiles(mi) {
  return isMetric() ? Math.round(mi * 1.609344) : Math.round(mi);
}
function milesFromDisplayDist(val) {
  return isMetric() ? val / 1.609344 : val;
}
function distUnitLabel() {
  return isMetric() ? "km" : "mi";
}

// ---------- Default Origin Helper ----------
function defaultOrigin() {
  if (routeState.origin) return routeState.origin;
  if (window.__atlasLocation?.lnglat) {
    const ll = window.__atlasLocation.lnglat;
    const lbl = window.__atlasLocation.place ? `My location (${window.__atlasLocation.place})` : "My location";
    return { lnglat: [ll[0], ll[1]], label: lbl };
  }
  const c = ctx.map.getCenter();
  return { lnglat: [c.lng, c.lat], label: `Map centre (${format(c.lat, c.lng, "dd")})` };
}

async function resolveLabelForPoint(lnglat) {
  try {
    const r = await api(`/api/reverse?lat=${lnglat[1].toFixed(6)}&lon=${lnglat[0].toFixed(6)}`);
    if (r?.address?.label) return r.address.label;
    if (r?.place?.name) return [r.place.name, r.place.state].filter(Boolean).join(", ");
  } catch {}
  return format(lnglat[1], lnglat[0], "dd");
}

// ---------- Map Layers & Drawing ----------
function emptyFC() {
  return { type: "FeatureCollection", features: [] };
}

function ensureMapLayers(map = ctx.map) {
  if (!map?.getStyle?.() || !map.getLayer("a-tools")) return false;

  if (!map.getSource("a-route-bubble")) {
    map.addSource("a-route-bubble", { type: "geojson", data: emptyFC() });
    map.addLayer({
      id: "a-route-bubble-fill",
      type: "fill",
      source: "a-route-bubble",
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: {
        "fill-color": ["coalesce", ["get", "color"], "#3b82f6"],
        "fill-opacity": ["coalesce", ["get", "fillOpacity"], 0.12],
      },
    }, "a-poi");
    map.addLayer({
      id: "a-route-bubble-line",
      type: "line",
      source: "a-route-bubble",
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: {
        "line-color": ["coalesce", ["get", "color"], "#3b82f6"],
        "line-width": ["case", ["boolean", ["get", "outer"], false], 2.5, 1.2],
        "line-dasharray": ["case", ["boolean", ["get", "outer"], false], ["literal", [1, 0]], ["literal", [3, 3]]],
        "line-opacity": ["case", ["boolean", ["get", "outer"], false], 0.9, 0.55],
      },
    }, "a-tools");
    map.addLayer({
      id: "a-route-bubble-lbl",
      type: "symbol",
      source: "a-route-bubble",
      filter: ["==", ["geometry-type"], "Point"],
      layout: {
        "text-field": ["get", "label"],
        "text-font": ["Noto Sans Medium"],
        "text-size": 11,
        "text-allow-overlap": false,
      },
      paint: {
        "text-color": "#ffffff",
        "text-halo-color": "#1e3a8a",
        "text-halo-width": 1.6,
      },
    }, "a-tools");
  }

  if (!map.getSource("a-routes")) {
    map.addSource("a-routes", { type: "geojson", data: emptyFC() });
    // Inactive routes drawn underneath active route
    map.addLayer({
      id: "a-routes-alt-casing",
      type: "line",
      source: "a-routes",
      filter: ["all", ["==", ["geometry-type"], "LineString"], ["!", ["boolean", ["get", "selected"], false]]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#0f172a",
        "line-width": 7,
        "line-opacity": 0.45,
      },
    }, "a-tools");
    map.addLayer({
      id: "a-routes-alt-line",
      type: "line",
      source: "a-routes",
      filter: ["all", ["==", ["geometry-type"], "LineString"], ["!", ["boolean", ["get", "selected"], false]]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": ["get", "color"],
        "line-width": 4.5,
        "line-opacity": 0.72,
      },
    }, "a-tools");
    // Selected route drawn on top
    map.addLayer({
      id: "a-routes-sel-casing",
      type: "line",
      source: "a-routes",
      filter: ["all", ["==", ["geometry-type"], "LineString"], ["boolean", ["get", "selected"], false]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#ffffff",
        "line-width": 8.5,
        "line-opacity": 0.9,
      },
    }, "a-tools");
    map.addLayer({
      id: "a-routes-sel-line",
      type: "line",
      source: "a-routes",
      filter: ["all", ["==", ["geometry-type"], "LineString"], ["boolean", ["get", "selected"], false]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": ["get", "color"],
        "line-width": 5.5,
        "line-opacity": 0.98,
      },
    }, "a-tools");
    // Endpoints & route badges
    map.addLayer({
      id: "a-routes-pts",
      type: "circle",
      source: "a-routes",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": ["case", ["==", ["get", "ptKind"], "via"], 6, 8],
        "circle-color": ["get", "color"],
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 2.5,
      },
    }, "a-tools");
    map.addLayer({
      id: "a-routes-lbl",
      type: "symbol",
      source: "a-routes",
      filter: ["all", ["==", ["geometry-type"], "Point"], ["has", "badge"]],
      layout: {
        "text-field": ["get", "badge"],
        "text-font": ["Noto Sans Medium"],
        "text-size": 11,
        "text-offset": [0, -1.3],
        "text-anchor": "bottom",
        "text-allow-overlap": true,
      },
      paint: {
        "text-color": "#111827",
        "text-halo-color": "#ffffff",
        "text-halo-width": 1.8,
      },
    }, "a-tools");
  }
  return true;
}

export function drawMapLayers(map = ctx.map) {
  if (!ensureMapLayers(map)) return;

  // 1. Update Driving Bubble polygons & ring labels
  const bubbleFC = emptyFC();
  if (routeState.field) {
    const mode = routeState.bubbleMode;
    const targetBudget = mode === "distance" ? routeState.bubbleMiles : routeState.bubbleMinutes;
    const fractions = routeState.bubbleMultiRings ? [0.25, 0.5, 0.75, 1.0] : [1.0];

    // Add outer ring first for fill layering, then inner rings
    for (let i = fractions.length - 1; i >= 0; i--) {
      const frac = fractions[i];
      const val = targetBudget * frac;
      const ring = buildBubbleRing(routeState.field, val, mode);
      if (!ring || ring.length < 4) continue;
      const isOuter = frac === 1.0;
      const col = RING_COLORS[Math.min(i, RING_COLORS.length - 1)];
      bubbleFC.features.push({
        type: "Feature",
        properties: {
          color: col,
          outer: isOuter,
          fillOpacity: isOuter ? 0.11 : 0.06,
          fraction: frac,
        },
        geometry: { type: "Polygon", coordinates: [ring] },
      });

      // Place a label at the North (0°) ray of each contour ring
      const northPt = reachAlong(routeState.field, 0, val, mode);
      const lbl = mode === "distance"
        ? `${displayDistFromMiles(val)} ${distUnitLabel()} drive`
        : `${fmtDriveTime(val)} drive`;
      bubbleFC.features.push({
        type: "Feature",
        properties: { label: lbl, color: col },
        geometry: { type: "Point", coordinates: northPt },
      });
    }
  }
  map.getSource("a-route-bubble")?.setData(bubbleFC);

  // 2. Update Multi-Route lines & endpoints
  const routeFC = emptyFC();
  const letters = ["A", "B", "C", "D", "E"];
  routeState.routes.forEach((r, idx) => {
    if (!r.geometry?.coordinates?.length) return;
    const col = ROUTE_COLORS[idx % ROUTE_COLORS.length];
    const isSel = idx === routeState.selectedIdx;
    const letter = letters[idx] || String(idx + 1);
    routeFC.features.push({
      type: "Feature",
      properties: {
        idx,
        id: r.id,
        color: col,
        selected: isSel,
        label: r.label,
      },
      geometry: r.geometry,
    });
    // Midpoint badge for each route
    const coords = r.geometry.coordinates;
    const midIdx = Math.floor(coords.length * (0.35 + (idx % 3) * 0.15));
    const mid = coords[Math.min(coords.length - 1, midIdx)];
    if (mid) {
      routeFC.features.push({
        type: "Feature",
        properties: {
          idx,
          ptKind: "badge",
          color: col,
          badge: `${letter}: ${fmtDist(r.distance_m)} (${fmtDriveTime(r.duration_s / 60)})`,
        },
        geometry: { type: "Point", coordinates: mid },
      });
    }
  });

  if (routeState.origin?.lnglat) {
    routeFC.features.push({
      type: "Feature",
      properties: { ptKind: "origin", color: "#10b981", badge: "Start" },
      geometry: { type: "Point", coordinates: routeState.origin.lnglat },
    });
  }
  routeState.vias.forEach((v, i) => {
    if (v?.lnglat) {
      routeFC.features.push({
        type: "Feature",
        properties: { ptKind: "via", color: "#f59e0b", badge: `Via ${i + 1}` },
        geometry: { type: "Point", coordinates: v.lnglat },
      });
    }
  });
  if (routeState.destination?.lnglat) {
    routeFC.features.push({
      type: "Feature",
      properties: { ptKind: "destination", color: "#ef4444", badge: "End" },
      geometry: { type: "Point", coordinates: routeState.destination.lnglat },
    });
  }
  map.getSource("a-routes")?.setData(routeFC);
}

export function clearAll() {
  routeState.routes = [];
  routeState.field = null;
  routeState.destination = null;
  routeState.vias = [];
  routeState.pickMode = null;
  routeState.bubblePlaces = [];
  ctx.map.getCanvas().style.cursor = "";
  drawMapLayers();
  emit("routeChanged");
}

function fitBoundsForCoords(coords) {
  if (!coords?.length) return;
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const [lon, lat] of coords) {
    if (!isFinite(lon) || !isFinite(lat)) continue;
    if (lon < minLon) minLon = lon;
    if (lat < minLat) minLat = lat;
    if (lon > maxLon) maxLon = lon;
    if (lat > maxLat) maxLat = lat;
  }
  if (!isFinite(minLon)) return;
  if (Math.abs(maxLon - minLon) < 1e-4 && Math.abs(maxLat - minLat) < 1e-4) {
    flyTo({ center: [minLon, minLat], zoom: 14 });
    return;
  }
  ctx.map.fitBounds([[minLon, minLat], [maxLon, maxLat]], { padding: { top: 70, bottom: 70, left: 70, right: 360 }, maxZoom: 15, duration: 750 });
}

// ---------- API Actions ----------

export async function computeRoutes(opts = {}) {
  if (!routeState.origin?.lnglat || !routeState.destination?.lnglat) {
    if (opts.toastIfIncomplete) toast("Choose both a starting point and a destination.");
    renderPanel();
    return;
  }
  routeState.loadingRoutes = true;
  routeState.routeError = null;
  renderPanel();

  try {
    const body = {
      origin: { lat: routeState.origin.lnglat[1], lon: routeState.origin.lnglat[0], label: routeState.origin.label || "" },
      destination: { lat: routeState.destination.lnglat[1], lon: routeState.destination.lnglat[0], label: routeState.destination.label || "" },
      vias: routeState.vias.map((v) => ({ lat: v.lnglat[1], lon: v.lnglat[0], label: v.label || "" })),
      preference: routeState.preference,
      avoid_tolls: routeState.avoidTolls,
      avoid_highways: routeState.avoidHighways,
    };
    const res = await api("/api/route", { method: "POST", body, owner: "route-compute" });
    routeState.routes = res.routes || [];
    routeState.selectedIdx = 0;
    routeState.loadingRoutes = false;
    drawMapLayers();
    renderPanel();
    emit("routeChanged");

    if (opts.fit !== false && routeState.routes.length) {
      const allCoords = [];
      for (const r of routeState.routes) {
        if (r.geometry?.coordinates) allCoords.push(...r.geometry.coordinates);
      }
      fitBoundsForCoords(allCoords);
    }
  } catch (e) {
    if (e.name === "AbortError") return;
    routeState.loadingRoutes = false;
    routeState.routeError = e.message || "Could not compute routes.";
    renderPanel();
  }
}

export async function computeBubbleField(opts = {}) {
  if (!routeState.origin?.lnglat) {
    routeState.origin = defaultOrigin();
  }
  const [lon, lat] = routeState.origin.lnglat;
  // Determine required max_miles so the OSRM field covers the user's slider range with headroom
  const targetMi = routeState.bubbleMode === "distance"
    ? Math.max(120, routeState.bubbleMiles * 1.35)
    : Math.max(120, (routeState.bubbleMinutes / 60) * 75);

  // Reuse existing field if same origin and sufficient radius
  if (
    !opts.force &&
    routeState.field &&
    Math.abs(routeState.field.origin[0] - lat) < 1e-3 &&
    Math.abs(routeState.field.origin[1] - lon) < 1e-3 &&
    routeState.field.max_miles >= targetMi * 0.85
  ) {
    drawMapLayers();
    refreshBubblePlaces();
    renderPanel();
    if (opts.fit) {
      const budget = routeState.bubbleMode === "distance" ? routeState.bubbleMiles : routeState.bubbleMinutes;
      const ring = buildBubbleRing(routeState.field, budget, routeState.bubbleMode);
      if (ring) fitBoundsForCoords(ring);
    }
    return;
  }

  routeState.loadingField = true;
  routeState.fieldError = null;
  renderPanel();

  try {
    const maxHrs = Math.max(3, Math.ceil(targetMi / 60));
    const df = await api(`/api/route/field?lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}&max_miles=${Math.round(targetMi)}&max_hours=${maxHrs}`, { owner: "route-field" });
    routeState.field = df;
    routeState.loadingField = false;
    drawMapLayers();
    refreshBubblePlaces();
    renderPanel();
    emit("routeChanged");

    if (opts.fit !== false) {
      const budget = routeState.bubbleMode === "distance" ? routeState.bubbleMiles : routeState.bubbleMinutes;
      const ring = buildBubbleRing(df, budget, routeState.bubbleMode);
      if (ring) fitBoundsForCoords(ring);
    }
  } catch (e) {
    if (e.name === "AbortError") return;
    routeState.loadingField = false;
    routeState.fieldError = e.message || "Could not compute driving bubble.";
    renderPanel();
  }
}

// Refresh list of POIs / places inside the current driving bubble, sorted by actual road distance!
const refreshBubblePlaces = debounce(async () => {
  const df = routeState.field;
  if (!df) return;
  const mode = routeState.bubbleMode;
  const budget = mode === "distance" ? routeState.bubbleMiles : routeState.bubbleMinutes;
  const ring = buildBubbleRing(df, budget, mode);
  if (!ring || ring.length < 4) return;

  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const [x, y] of ring) {
    if (x < minLon) minLon = x;
    if (y < minLat) minLat = y;
    if (x > maxLon) maxLon = x;
    if (y > maxLat) maxLat = y;
  }
  const bbox = `${minLon.toFixed(4)},${minLat.toFixed(4)},${maxLon.toFixed(4)},${maxLat.toFixed(4)}`;
  const q = routeState.bubbleSearchQuery.trim();
  const layerId = routeState.bubbleLayerFilter;

  const candidates = [];
  try {
    if (q.length >= 2) {
      const [oLat, oLon] = df.origin;
      const sr = await api(`/api/search?q=${encodeURIComponent(q)}&lat=${oLat.toFixed(4)}&lon=${oLon.toFixed(4)}`, { owner: "bubble-search" });
      for (const a of sr.addresses || []) {
        candidates.push({ title: a.label || a.name, kind: a.class || "Address", lnglat: [a.lon, a.lat], sel: a.id });
      }
      for (const p of sr.places || []) {
        gnisCache.set(p.id, p);
        candidates.push({ title: p.name, kind: `${p.class}${p.state ? ", " + p.state : ""}`, lnglat: [p.lon, p.lat], sel: p.id });
      }
      for (const h of sr.poi || []) {
        candidates.push({ title: h.name || h.id, kind: poiLayer(h.layer)?.name || h.layer, lnglat: [h.lon, h.lat], sel: `poi:${h.layer}:${h.id}`, layer: h.layer });
      }
    } else if (layerId) {
      const fc = await api(`/api/poi/layers/${encodeURIComponent(layerId)}/features?bbox=${bbox}&limit=400`, { owner: "bubble-poi" });
      const lName = poiLayer(layerId)?.name || layerId;
      for (const f of fc.features || []) {
        const ll = centroid(f.geometry);
        if (!ll) continue;
        const p = f.properties || {};
        const fid = String(f.id ?? p._id ?? p.id ?? "");
        candidates.push({ title: p.name || p.headline || p.label || fid, kind: lName, lnglat: ll, sel: `poi:${layerId}:${fid}`, layer: layerId });
      }
    } else {
      // Sample active POI overlays or top default layers in bbox
      const activePoiIds = state.overlays.filter((o) => o.id.startsWith("poi:") && o.visible !== false).map((o) => o.id.slice(4));
      const targetLayers = activePoiIds.length ? activePoiIds.slice(0, 3) : ctx.catalog.poi.slice(0, 2).map((l) => l.id);
      for (const lid of targetLayers) {
        try {
          const fc = await api(`/api/poi/layers/${encodeURIComponent(lid)}/features?bbox=${bbox}&limit=150`);
          const lName = poiLayer(lid)?.name || lid;
          for (const f of fc.features || []) {
            const ll = centroid(f.geometry);
            if (!ll) continue;
            const p = f.properties || {};
            const fid = String(f.id ?? p._id ?? p.id ?? "");
            candidates.push({ title: p.name || p.headline || p.label || fid, kind: lName, lnglat: ll, sel: `poi:${lid}:${fid}`, layer: lid });
          }
        } catch {}
      }
    }
  } catch (e) {
    if (e.name === "AbortError") return;
  }

  // Filter candidates by whether their actual OSRM road distance / road time is inside the bubble!
  const inside = [];
  for (const c of candidates) {
    const [lon, lat] = c.lnglat;
    if (!pointInRing([lon, lat], ring)) continue;
    const est = estimateRoadReach(lon, lat, df);
    if (!est) continue;
    if (mode === "distance" && est.miles > budget * 1.05) continue;
    if (mode === "time" && est.minutes > budget * 1.05) continue;
    inside.push({ ...c, est });
  }

  inside.sort((a, b) => (mode === "distance" ? a.est.miles - b.est.miles : a.est.minutes - b.est.minutes));
  routeState.bubblePlaces = inside.slice(0, 40);
  renderBubbleResultsList();
}, 180);

// ---------- Public Entry Points ----------

export function openPanel(initialTab) {
  if (initialTab) routeState.tab = initialTab;
  bodyEl = openRight({
    key: "route",
    title: "Routes & driving bubble",
    snap: "half",
    render: (b) => {
      bodyEl = b;
      renderPanel();
    },
    onClose: (reason) => {
      if (reason !== "replaced") {
        routeState.pickMode = null;
        if (ctx.map) ctx.map.getCanvas().style.cursor = "";
      }
    },
  });
  renderPanel();
}

export async function routeTo(lnglat, label) {
  const lbl = label || (await resolveLabelForPoint(lnglat));
  if (!routeState.origin?.lnglat) {
    routeState.origin = defaultOrigin();
  }
  routeState.destination = { lnglat: [lnglat[0], lnglat[1]], label: lbl };
  addHistoryItem({ title: lbl, sub: "Routed destination", kind: "route", lnglat: [lnglat[0], lnglat[1]], zoom: 13 });
  routeState.tab = "routes";
  openPanel("routes");
  await computeRoutes({ fit: true });
}

export async function routeFrom(lnglat, label) {
  const lbl = label || (await resolveLabelForPoint(lnglat));
  routeState.origin = { lnglat: [lnglat[0], lnglat[1]], label: lbl };
  routeState.tab = "routes";
  openPanel("routes");
  if (routeState.destination?.lnglat) {
    await computeRoutes({ fit: true });
  } else {
    routeState.pickMode = "destination";
    ctx.map.getCanvas().style.cursor = "crosshair";
    toast("Click anywhere on the map or search to set your destination.");
    renderPanel();
  }
}

export async function openBubbleFrom(lnglat, label, opts = {}) {
  if (lnglat) {
    const lbl = label || (await resolveLabelForPoint(lnglat));
    routeState.origin = { lnglat: [lnglat[0], lnglat[1]], label: lbl };
  } else if (!routeState.origin?.lnglat) {
    routeState.origin = defaultOrigin();
  }
  if (opts.mode) routeState.bubbleMode = opts.mode;
  if (opts.miles) routeState.bubbleMiles = opts.miles;
  if (opts.minutes) routeState.bubbleMinutes = opts.minutes;
  routeState.tab = "bubble";
  openPanel("bubble");
  await computeBubbleField({ fit: true });
}

// ---------- Inline Autocomplete Input Helper ----------
function createLocationInput({ placeholder, value, badge, badgeColor, onSelect, onPickMap, picking, onClear }) {
  const wrap = el("div.rt-loc-row");
  const badgeEl = el("span.rt-badge", { style: { background: badgeColor } }, badge);
  const input = el("input.rt-loc-input", {
    type: "search",
    placeholder,
    value: value || "",
    autocomplete: "off",
    spellcheck: "false",
  });
  const suggest = el("div.rt-suggest", { hidden: true });
  let ctl = null;

  const runSuggest = debounce(async (text) => {
    const q = text.trim();
    if (q.length < 2) {
      suggest.hidden = true;
      return;
    }
    const coord = parseCoords(q);
    if (coord) {
      const [lon, lat] = coord.lnglat;
      const lbl = format(lat, lon, "dd");
      suggest.innerHTML = "";
      suggest.append(
        el("button.rt-opt", {
          type: "button",
          onmousedown: (e) => e.preventDefault(),
          onclick: () => {
            input.value = lbl;
            suggest.hidden = true;
            onSelect({ lnglat: [lon, lat], label: lbl });
          },
        }, el("strong", lbl), el("small", "Coordinates"))
      );
      suggest.hidden = false;
      return;
    }

    ctl?.abort();
    ctl = new AbortController();
    const c = ctx.map.getCenter();
    try {
      const r = await api(`/api/search?q=${encodeURIComponent(q)}&lat=${c.lat.toFixed(4)}&lon=${c.lng.toFixed(4)}`, { signal: ctl.signal });
      suggest.innerHTML = "";
      const rows = [];
      for (const a of (r.addresses || []).slice(0, 5)) {
        rows.push({ title: a.label || a.name, sub: [a.class || "Address", a.city, a.state].filter(Boolean).join(", "), lnglat: [a.lon, a.lat] });
      }
      for (const p of (r.places || []).slice(0, 5)) {
        rows.push({ title: p.name, sub: [p.class, p.county, p.state].filter(Boolean).join(", "), lnglat: [p.lon, p.lat] });
      }
      for (const h of (r.poi || []).slice(0, 4)) {
        rows.push({ title: h.name || h.id, sub: poiLayer(h.layer)?.name || h.layer, lnglat: [h.lon, h.lat] });
      }
      for (const item of rows.slice(0, 8)) {
        const est = routeState.field ? estimateRoadReach(item.lnglat[0], item.lnglat[1]) : null;
        const roadNote = est ? ` · ${fmtRoadDist(est.miles)} (${fmtDriveTime(est.minutes)} drive)` : "";
        suggest.append(
          el("button.rt-opt", {
            type: "button",
            onmousedown: (e) => e.preventDefault(),
            onclick: () => {
              input.value = item.title;
              suggest.hidden = true;
              addHistoryItem({ title: item.title, sub: item.sub || "Routed location", kind: "route", lnglat: item.lnglat, zoom: 13 });
              onSelect({ lnglat: item.lnglat, label: item.title });
            },
          }, el("div", item.title), el("small", item.sub + roadNote))
        );
      }
      suggest.hidden = rows.length === 0;
    } catch {}
  }, 160);

  input.addEventListener("input", () => runSuggest(input.value));
  input.addEventListener("blur", () => setTimeout(() => { suggest.hidden = true; }, 160));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const first = suggest.querySelector(".rt-opt");
      if (first) first.click();
    }
  });

  const pickBtn = el("button.icon-btn.small", {
    type: "button",
    title: picking ? "Cancel map click" : "Click on the map to pick this location",
    "aria-pressed": picking ? "true" : "false",
    onclick: onPickMap,
    html: `<svg class="i"><use href="#i-pin"/></svg>`,
  });

  const clearBtn = value
    ? el("button.icon-btn.small", {
        type: "button",
        title: "Clear",
        onclick: onClear,
        html: `<svg class="i"><use href="#i-close"/></svg>`,
      })
    : null;

  wrap.append(badgeEl, el("div.rt-input-col", input, suggest), pickBtn, clearBtn);
  return wrap;
}

// ---------- Panel UI Rendering ----------

function renderPanel() {
  if (!bodyEl || rightKey() !== "route") return;
  bodyEl.innerHTML = "";
  bodyEl.classList.add("route-panel");

  // Mode Tabs: Multiple Routes vs Driving Distance/Time Bubble
  const tabs = el("div.rt-tabs", { role: "tablist" },
    el("button.rt-tab", {
      type: "button",
      role: "tab",
      "aria-selected": routeState.tab === "routes" ? "true" : "false",
      onclick: () => { routeState.tab = "routes"; renderPanel(); },
    }, "Multiple routes"),
    el("button.rt-tab", {
      type: "button",
      role: "tab",
      "aria-selected": routeState.tab === "bubble" ? "true" : "false",
      onclick: () => {
        routeState.tab = "bubble";
        renderPanel();
        if (!routeState.field && !routeState.loadingField) computeBubbleField({ fit: true });
      },
    }, "Driving bubble")
  );
  bodyEl.append(tabs);

  if (routeState.pickMode) {
    const labelMap = {
      origin: "Click anywhere on the map to set the starting location.",
      destination: "Click anywhere on the map to set the destination and compute routes.",
      via: "Click anywhere on the map to add a detour stop.",
      "bubble-origin": "Click anywhere on the map to move the driving bubble origin.",
    };
    bodyEl.append(
      el("div.rt-pick-banner",
        el("span", labelMap[routeState.pickMode] || "Click on the map..."),
        el("button.btn.small", {
          type: "button",
          onclick: () => {
            routeState.pickMode = null;
            ctx.map.getCanvas().style.cursor = "";
            renderPanel();
          },
        }, "Cancel")
      )
    );
  }

  if (routeState.tab === "routes") {
    renderRoutesTab(bodyEl);
  } else {
    renderBubbleTab(bodyEl);
  }
}

function togglePick(mode) {
  if (routeState.pickMode === mode) {
    routeState.pickMode = null;
    ctx.map.getCanvas().style.cursor = "";
  } else {
    routeState.pickMode = mode;
    ctx.map.getCanvas().style.cursor = "crosshair";
  }
  renderPanel();
}

function renderRoutesTab(host) {
  const box = el("div.rt-section");

  // Origin Input
  box.append(
    createLocationInput({
      placeholder: "Search starting address or place, or click pin...",
      value: routeState.origin?.label || "",
      badge: "A",
      badgeColor: "#10b981",
      picking: routeState.pickMode === "origin",
      onPickMap: () => togglePick("origin"),
      onClear: () => { routeState.origin = null; routeState.routes = []; drawMapLayers(); renderPanel(); },
      onSelect: (loc) => {
        routeState.origin = loc;
        drawMapLayers();
        if (routeState.destination?.lnglat) computeRoutes({ fit: true });
        else renderPanel();
      },
    })
  );

  // Intermediate Via Waypoints
  routeState.vias.forEach((v, idx) => {
    box.append(
      createLocationInput({
        placeholder: `Detour / stop ${idx + 1}...`,
        value: v.label || "",
        badge: String(idx + 1),
        badgeColor: "#f59e0b",
        picking: false,
        onPickMap: () => {
          routeState.vias.splice(idx, 1);
          computeRoutes({ fit: false });
        },
        onClear: () => {
          routeState.vias.splice(idx, 1);
          computeRoutes({ fit: false });
        },
        onSelect: (loc) => {
          routeState.vias[idx] = loc;
          computeRoutes({ fit: true });
        },
      })
    );
  });

  // Destination Input
  box.append(
    createLocationInput({
      placeholder: "Search destination address or place, or click map...",
      value: routeState.destination?.label || "",
      badge: "B",
      badgeColor: "#ef4444",
      picking: routeState.pickMode === "destination",
      onPickMap: () => togglePick("destination"),
      onClear: () => { routeState.destination = null; routeState.routes = []; drawMapLayers(); renderPanel(); },
      onSelect: (loc) => {
        if (!routeState.origin?.lnglat) routeState.origin = defaultOrigin();
        routeState.destination = loc;
        computeRoutes({ fit: true });
      },
    })
  );

  // Quick actions bar: Swap, Add Stop, My Location, Driving Bubble from Start
  const bar = el("div.rt-bar",
    el("button.btn.small", {
      type: "button",
      title: "Swap origin and destination",
      onclick: () => {
        const tmp = routeState.origin;
        routeState.origin = routeState.destination;
        routeState.destination = tmp;
        if (routeState.origin && routeState.destination) computeRoutes({ fit: false });
        else { drawMapLayers(); renderPanel(); }
      },
    }, "⇅ Swap"),
    el("button.btn.small", {
      type: "button",
      onclick: () => togglePick("via"),
    }, "+ Add stop on map"),
    window.__atlasLocation?.lnglat
      ? el("button.btn.small", {
          type: "button",
          onclick: () => {
            routeState.origin = { lnglat: [...window.__atlasLocation.lnglat], label: "My location" };
            if (routeState.destination?.lnglat) computeRoutes({ fit: true });
            else { drawMapLayers(); renderPanel(); }
          },
        }, "Use my location")
      : null,
    routeState.routes.length || routeState.origin || routeState.destination
      ? el("button.btn.small", {
          type: "button",
          onclick: () => { clearAll(); renderPanel(); },
        }, "Clear")
      : null
  );
  box.append(bar);

  // Route Preferences & Avoidances
  const prefsRow = el("div.rt-prefs");
  const prefSelect = el("select.rt-select", {
    "aria-label": "Route preference",
    onchange: (e) => {
      routeState.preference = e.target.value;
      if (routeState.origin && routeState.destination) computeRoutes({ fit: false });
    },
  },
    ...[
      ["fastest", "Fastest (+ Scenic & Shortest alternatives)"],
      ["scenic", "Scenic / Backroads preferred"],
      ["no_highways", "Avoid Interstates / Highways"],
      ["no_tolls", "Avoid Toll Roads"],
      ["shortest", "Shortest Road Distance"],
    ].map(([val, lbl]) => el("option", { value: val, selected: routeState.preference === val }, lbl))
  );

  const tollChk = el("label.rt-chk",
    el("input", {
      type: "checkbox",
      checked: routeState.avoidTolls,
      onchange: (e) => {
        routeState.avoidTolls = e.target.checked;
        if (routeState.origin && routeState.destination) computeRoutes({ fit: false });
      },
    }),
    "No tolls"
  );
  const hwyChk = el("label.rt-chk",
    el("input", {
      type: "checkbox",
      checked: routeState.avoidHighways,
      onchange: (e) => {
        routeState.avoidHighways = e.target.checked;
        if (routeState.origin && routeState.destination) computeRoutes({ fit: false });
      },
    }),
    "No highways"
  );
  prefsRow.append(prefSelect, el("div.rt-chk-group", tollChk, hwyChk));
  box.append(prefsRow);
  host.append(box);

  // Hint if no destination yet
  if (!routeState.destination?.lnglat && !routeState.loadingRoutes) {
    host.append(
      el("div.rt-empty-hint",
        el("p", "Search an address or place above, or ", el("strong", "click directly on the map"), " to get multiple driving routes to that spot."),
        el("div.actions",
          el("button.primary", {
            type: "button",
            onclick: () => togglePick("destination"),
          }, "Click map to choose destination"),
          el("button", {
            type: "button",
            onclick: () => {
              routeState.tab = "bubble";
              renderPanel();
              computeBubbleField({ fit: true });
            },
          }, "Show driving distance bubble")
        )
      )
    );
    return;
  }

  if (routeState.loadingRoutes) {
    host.append(el("p.empty", "Computing multiple road routes (OSRM + Valhalla)..."));
    return;
  }

  if (routeState.routeError) {
    host.append(
      el("p.err", routeState.routeError),
      el("div.actions", el("button", { type: "button", onclick: () => computeRoutes({ fit: true }) }, "Try again"))
    );
    return;
  }

  if (!routeState.routes.length) return;

  // Render Candidate Route Option Cards (A, B, C...)
  const letters = ["A", "B", "C", "D", "E"];
  host.append(el("h3", `${routeState.routes.length} Route ${routeState.routes.length === 1 ? "Option" : "Options"}`));
  const cardsWrap = el("div.rt-cards");

  routeState.routes.forEach((r, idx) => {
    const isSel = idx === routeState.selectedIdx;
    const col = ROUTE_COLORS[idx % ROUTE_COLORS.length];
    const letter = letters[idx] || String(idx + 1);
    const fastestDur = routeState.routes[0]?.duration_s || r.duration_s;
    const diffMin = Math.round((r.duration_s - fastestDur) / 60);
    const diffDistM = r.distance_m - (routeState.routes[0]?.distance_m || r.distance_m);

    const badges = [];
    if (r.has_toll) badges.push(el("span.rt-tag.warn", "Tolls"));
    if (!r.has_highway) badges.push(el("span.rt-tag.good", "Backroads"));
    if (r.has_ferry) badges.push(el("span.rt-tag", "Ferry"));
    if (idx > 0 && diffMin > 0) badges.push(el("span.rt-tag", `+${diffMin} min`));
    else if (idx > 0 && diffMin < 0) badges.push(el("span.rt-tag.good", `${diffMin} min`));
    if (idx > 0 && Math.abs(diffDistM) > 1600) {
      badges.push(el("span.rt-tag", `${diffDistM > 0 ? "+" : "-"}${fmtDist(Math.abs(diffDistM))}`));
    }

    const cardEl = el("div.rt-card" + (isSel ? ".selected" : ""), {
      style: { borderLeftColor: col },
      onclick: () => {
        routeState.selectedIdx = idx;
        drawMapLayers();
        renderPanel();
      },
    },
      el("div.rt-card-head",
        el("span.rt-letter", { style: { background: col } }, letter),
        el("div.rt-card-title",
          el("strong", r.label || `Route ${letter}`),
          el("small", `via ${r.via || "local roads"}`)
        ),
        el("div.rt-card-metrics",
          el("strong.rt-dist", fmtDist(r.distance_m)),
          el("span.rt-time", fmtDriveTime(r.duration_s / 60))
        )
      ),
      badges.length ? el("div.rt-tags", ...badges) : null
    );

    if (isSel) {
      const actRow = el("div.rt-card-actions", { style: { flexWrap: "wrap", gap: "5px" } },
        el("button.btn.small.primary", {
          type: "button",
          title: "Follow this road route in 3D like a car (adjust follow height on the fly)",
          onclick: (e) => {
            e.stopPropagation();
            startDriveSimulation(r, routeState.origin?.label || "Origin", routeState.destination?.label || "Destination");
          },
        }, "🚗 Drive This Route"),
        el("button.btn.small", {
          type: "button",
          title: "Fly direct along the great-circle path (Imagine Mode)",
          onclick: (e) => {
            e.stopPropagation();
            if (routeState.origin?.lnglat && routeState.destination?.lnglat) {
              startFlyDirectSimulation(
                routeState.origin.lnglat,
                routeState.destination.lnglat,
                routeState.origin.label || "Origin",
                routeState.destination.label || "Destination",
              );
            }
          },
        }, "🛸 Fly Direct (Imagine)"),
        el("button.btn.small", {
          type: "button",
          title: "Multi-Modal Real Flight: Drive to closest airport → Fly in the sky → Drive from arrival airport to destination",
          onclick: (e) => {
            e.stopPropagation();
            if (routeState.origin?.lnglat && routeState.destination?.lnglat) {
              planAndStartRealFlight(
                routeState.origin.lnglat,
                routeState.destination.lnglat,
                routeState.origin.label || "Origin",
                routeState.destination.label || "Destination",
              );
            }
          },
        }, "✈️ Fly For Real (Airports)"),
        el("button.btn.small", {
          type: "button",
          onclick: (e) => {
            e.stopPropagation();
            fitBoundsForCoords(r.geometry.coordinates);
          },
        }, "Zoom to route"),
        el("button.btn.small", {
          type: "button",
          onclick: (e) => {
            e.stopPropagation();
            // Sample ~120 vertices for elevation profile in the bottom dock
            const coords = r.geometry.coordinates;
            const step = Math.max(1, Math.floor(coords.length / 80));
            const sampled = coords.filter((_, i) => i === 0 || i === coords.length - 1 || i % step === 0);
            import("./profile.js").then((m) => m.start(sampled));
          },
        }, "Elevation profile"),
        el("button.btn.small", {
          type: "button",
          onclick: (e) => {
            e.stopPropagation();
            const name = `${routeState.origin?.label || "Origin"} to ${routeState.destination?.label || "Destination"} (${r.label})`;
            addShape("path", r.geometry.coordinates, name);
            toast("Route saved to My Places.");
          },
        }, "Save to My Places")
      );
      cardEl.append(actRow);

      // Live On-the-Fly Follow Height Control + Street View Readiness Bar inside selected route card
      const heightToSlider = (h) => Math.round((Math.log(Math.max(1.5, h) / 1.5) / Math.log(12000 / 1.5)) * 1000);
      const sliderToHeight = (v) => 1.5 * Math.pow(12000 / 1.5, Number(v) / 1000);
      const hValBadge = el("strong", { style: { color: "#38bdf8", fontFamily: "var(--mono, monospace)" } }, fmtElev(simState.followHeightM));

      cardEl.append(
        el("div", {
          style: {
            marginTop: "6px",
            padding: "7px 9px",
            borderRadius: "6px",
            background: "rgba(0,0,0,0.18)",
            fontSize: "11.5px",
          },
          onclick: (e) => e.stopPropagation(),
        },
          el("div.row", { style: { justifyContent: "space-between", alignItems: "center", marginBottom: "4px" } },
            el("span", "🎥 Follow Height (Change On-the-Fly):"),
            hValBadge,
          ),
          el("div.row", { style: { gap: "6px", alignItems: "center" } },
            el("select.rt-select", {
              style: { flex: "1", fontSize: "11px" },
              onchange: (e) => {
                const p = FOLLOW_HEIGHT_PRESETS.find((x) => x.id === e.target.value);
                if (p) {
                  simState.cameraPitch = p.pitch;
                  setFollowHeightOnTheFly(p.h);
                  hValBadge.textContent = fmtElev(simState.followHeightM);
                }
              },
            },
              ...FOLLOW_HEIGHT_PRESETS.map((p) => el("option", { value: p.id, selected: Math.abs(simState.followHeightM - p.h) < 1 }, p.label)),
            ),
            el("input.rt-slider", {
              type: "range",
              min: 0,
              max: 1000,
              step: 1,
              value: heightToSlider(simState.followHeightM),
              style: { flex: "1" },
              oninput: (e) => {
                const h = sliderToHeight(e.target.value);
                const rounded = h >= 100 ? Math.round(h) : Math.round(h * 10) / 10;
                setFollowHeightOnTheFly(rounded);
                hValBadge.textContent = fmtElev(rounded);
              },
            }),
          ),
        ),
      );

      // If "Fly For Real" multi-modal airport itinerary is loaded, display the 3-leg summary & airport selectors
      if (simState.mode === "fly-real" && (simState.realFlight.loading || simState.realFlight.depAirport || simState.realFlight.error)) {
        const rf = simState.realFlight;
        const rfBox = el("div", {
          style: {
            marginTop: "6px",
            padding: "8px 10px",
            borderRadius: "6px",
            background: "rgba(168, 85, 247, 0.14)",
            border: "1px solid rgba(168, 85, 247, 0.4)",
            fontSize: "11.5px",
          },
          onclick: (e) => e.stopPropagation(),
        });
        rfBox.append(el("strong", { style: { display: "block", color: "#c084fc", marginBottom: "4px" } }, "✈️ Fly For Real: Airport-to-Airport Multi-Modal Route"));
        if (rf.loading) {
          rfBox.append(el("p.muted", "Finding closest airports & routing ground/air legs…"));
        } else if (rf.error) {
          rfBox.append(el("p.err", rf.error));
        } else if (rf.depAirport && rf.arrAirport) {
          const airDistM = haversine([rf.depAirport.lon, rf.depAirport.lat], [rf.arrAirport.lon, rf.arrAirport.lat]);
          const airDurMin = Math.max(25, Math.round((rf.totalDurationS - (rf.leg1Route?.duration_s || 0) - (rf.leg3Route?.duration_s || 0)) / 60));
          rfBox.append(
            el("div", `🚗 Leg 1 (Drive to ${rf.depAirport.name}): ${fmtDist(rf.leg1Route?.distance_m || 0)} · ${fmtDriveTime((rf.leg1Route?.duration_s || 0) / 60)}`),
            el("div", `✈️ Leg 2 (Fly ${rf.depAirport.name} → ${rf.arrAirport.name}): ${fmtDist(airDistM)} · ~${fmtDriveTime(airDurMin)}`),
            el("div", `🚗 Leg 3 (Drive ${rf.arrAirport.name} → Destination): ${fmtDist(rf.leg3Route?.distance_m || 0)} · ${fmtDriveTime((rf.leg3Route?.duration_s || 0) / 60)}`),
            el("div", { style: { marginTop: "4px", color: "#10b981", fontWeight: "700" } },
              `⏱️ Total Door-to-Door: ${fmtDriveTime(rf.totalDurationS / 60)} (vs ${fmtDriveTime(r.duration_s / 60)} driving)`,
            ),
          );
        }
        cardEl.append(rfBox);
      }

      // Expandable turn-by-turn directions
      if (r.maneuvers?.length) {
        const details = el("details.rt-steps", { onclick: (e) => e.stopPropagation() },
          el("summary", `Turn-by-turn directions (${r.maneuvers.length} steps)`),
          el("ol.rt-step-list",
            ...r.maneuvers.map((m) =>
              el("li.rt-step", {
                onclick: () => {
                  if (m.coord && (m.coord[0] !== 0 || m.coord[1] !== 0)) {
                    flyTo({ center: m.coord, zoom: Math.max(ctx.map.getZoom(), 15) });
                  }
                },
              },
                el("span.rt-step-txt", m.instruction),
                m.length_m > 0 ? el("span.rt-step-meta", fmtDist(m.length_m)) : null
              )
            )
          )
        );
        cardEl.append(details);
      }

      // Route Corridor Intelligence: Low-clearance hazards, Camp/Fuel/Water stops, Weather, Leg Splitter
      cardEl.append(buildCorridorSection(r));
    }

    cardsWrap.append(cardEl);
  });

  host.append(cardsWrap);
}

const CORRIDOR_CATS = {
  hazards: { label: "⚠️ Hazards & Alerts", layers: ["wandermage.low-clearance", "noaa.alerts", "usgs.earthquakes", "nifc.wildfires"], buf: 3500 },
  camp: { label: "⛺ Camp & RV", layers: ["wandermage.campgrounds", "wandermage.rv-parks", "wandermage.trailheads"], buf: 12000 },
  fuel: { label: "⛽ Fuel & Rest", layers: ["wandermage.fuel", "wandermage.truck-stops", "wandermage.rest-areas", "wandermage.ev-charging"], buf: 6000 },
  water: { label: "💧 Dump & Water", layers: ["wandermage.dump-stations", "wandermage.water", "wandermage.propane", "usgs.water"], buf: 10000 },
  weather: { label: "🌦️ Route Weather", layers: [], buf: 5000 },
  legs: { label: "⛽ Fuel / Day Splits", layers: [], buf: 5000 },
};

let lastCorridorKey = "";

async function loadRouteCorridor(r) {
  if (!r?.geometry?.coordinates?.length) return;
  const cat = CORRIDOR_CATS[routeState.corridorCategory] || CORRIDOR_CATS.hazards;
  const key = `${r.id}:${routeState.corridorCategory}:${cat.buf}`;
  if (key === lastCorridorKey && !routeState.corridorLoading) return;
  lastCorridorKey = key;

  if (routeState.corridorCategory === "weather") {
    routeState.corridorLoading = true;
    renderPanel();
    try {
      const coords = r.geometry.coordinates;
      const start = coords[0];
      const mid = coords[Math.floor(coords.length / 2)];
      const end = coords[coords.length - 1];
      const pts = [
        { label: "Origin", ll: start },
        { label: "Midpoint", ll: mid },
        { label: "Destination", ll: end },
      ];
      const wxList = await Promise.all(pts.map(async (p) => {
        const wx = await api(`/api/forecast?lat=${p.ll[1].toFixed(4)}&lon=${p.ll[0].toFixed(4)}`).catch(() => null);
        return { ...p, wx };
      }));
      routeState.routeWeather = wxList;
    } finally {
      routeState.corridorLoading = false;
      renderPanel();
    }
    return;
  }

  if (routeState.corridorCategory === "legs") {
    return;
  }

  routeState.corridorLoading = true;
  renderPanel();
  try {
    const res = await api("/api/poi/corridor", {
      method: "POST",
      body: {
        coordinates: r.geometry.coordinates,
        buffer_m: cat.buf,
        layers: cat.layers,
        limit: 80,
      },
      owner: "route-corridor",
    });
    routeState.corridorHits = res.features || [];
  } catch {
    routeState.corridorHits = [];
  } finally {
    routeState.corridorLoading = false;
    renderPanel();
  }
}

function computeLegSplits(coords, intervalMeters) {
  if (!coords?.length || intervalMeters <= 0) return [];
  const splits = [];
  let acc = 0;
  let nextMark = intervalMeters;
  for (let i = 1; i < coords.length; i++) {
    const seg = haversine(coords[i - 1], coords[i]);
    while (acc + seg >= nextMark) {
      const f = (nextMark - acc) / Math.max(seg, 1);
      const lon = coords[i - 1][0] + f * (coords[i][0] - coords[i - 1][0]);
      const lat = coords[i - 1][1] + f * (coords[i][1] - coords[i - 1][1]);
      splits.push({ distM: nextMark, lnglat: [lon, lat], leg: splits.length + 1 });
      nextMark += intervalMeters;
    }
    acc += seg;
  }
  return splits;
}

function buildCorridorSection(r) {
  const wrap = el("div.rt-corridor", {
    style: { marginTop: "8px", paddingTop: "8px", borderTop: "1px solid var(--border, rgba(255,255,255,0.1))" },
    onclick: (e) => e.stopPropagation(),
  });
  wrap.append(el("div.row", { style: { justifyContent: "space-between", marginBottom: "6px" } },
    el("strong", { style: { fontSize: "12px" } }, "Along Route & Trip Intelligence"),
  ));

  const pillBar = el("div.rt-presets", { style: { marginBottom: "8px" } },
    ...Object.entries(CORRIDOR_CATS).map(([k, v]) =>
      el("button.chip.small", {
        type: "button",
        "aria-pressed": routeState.corridorCategory === k ? "true" : "false",
        onclick: () => {
          routeState.corridorCategory = k;
          lastCorridorKey = "";
          loadRouteCorridor(r);
          renderPanel();
        },
      }, v.label),
    ),
  );
  wrap.append(pillBar);

  // Trigger fetch if needed
  const cat = CORRIDOR_CATS[routeState.corridorCategory] || CORRIDOR_CATS.hazards;
  const expectedKey = `${r.id}:${routeState.corridorCategory}:${cat.buf}`;
  if (lastCorridorKey !== expectedKey && !routeState.corridorLoading) {
    setTimeout(() => loadRouteCorridor(r), 10);
  }

  if (routeState.corridorCategory === "legs") {
    const dispVal = displayDistFromMiles(routeState.legMiles);
    const splits = computeLegSplits(r.geometry?.coordinates, routeState.legMiles * METERS_PER_MILE);
    const legBox = el("div.rt-legs",
      el("div.row", { style: { gap: "8px", alignItems: "center", marginBottom: "6px" } },
        el("span", `Stop every ${dispVal} ${distUnitLabel()}:`),
        el("input", {
          type: "range", min: 50, max: 450, step: 25, value: routeState.legMiles,
          oninput: (e) => {
            routeState.legMiles = Number(e.target.value);
            renderPanel();
          },
        }),
      ),
    );
    if (!splits.length) {
      legBox.append(el("p.muted", `Route is shorter than ${dispVal} ${distUnitLabel()} (single leg).`));
    } else {
      for (const sp of splits) {
        legBox.append(
          el("div.row", {
            style: { justifyContent: "space-between", padding: "4px 6px", borderRadius: "4px", background: "rgba(255,255,255,0.04)", marginBottom: "4px", fontSize: "12px" },
          },
          el("span", el("strong", `Stop ${sp.leg}`), ` at ${fmtDist(sp.distM)}`),
          el("div.row", { style: { gap: "6px" } },
            el("button.link", { type: "button", onclick: () => flyTo({ center: sp.lnglat, zoom: 12 }) }, "Zoom"),
            el("button.link", {
              type: "button",
              onclick: () => {
                routeState.vias.push({ lnglat: sp.lnglat, label: `Leg ${sp.leg} Stop (${fmtDist(sp.distM)})` });
                computeRoutes({ fit: false });
              },
            }, "+ Add stop"),
          )),
        );
      }
    }
    wrap.append(legBox);
    return wrap;
  }

  if (routeState.corridorCategory === "weather") {
    if (routeState.corridorLoading) {
      wrap.append(el("p.muted", "Fetching NOAA / NWS forecasts along route…"));
      return wrap;
    }
    const wxBox = el("div.rt-wx-list", { style: { display: "flex", flexDirection: "column", gap: "6px" } });
    for (const item of routeState.routeWeather || []) {
      const p0 = item.wx?.periods?.[0];
      wxBox.append(
        el("div", {
          style: { padding: "6px 8px", borderRadius: "6px", background: "rgba(255,255,255,0.04)", fontSize: "12px", cursor: "pointer" },
          onclick: () => flyTo({ center: item.ll, zoom: 11 }),
        },
        el("div.row", { style: { justifyContent: "space-between" } },
          el("strong", `${item.label}${item.wx?.location ? ` (${item.wx.location})` : ""}`),
          p0 ? el("span.mono", `${p0.temperature}°${p0.temperatureUnit || "F"} · ${p0.windSpeed || ""}`) : el("span.muted", "—"),
        ),
        p0 ? el("div.muted", p0.shortForecast) : el("div.muted", "Forecast unavailable"),
        ),
      );
    }
    wrap.append(wxBox);
    return wrap;
  }

  if (routeState.corridorCategory === "hazards") {
    wrap.append(
      el("div.row", { style: { gap: "6px", marginBottom: "6px", fontSize: "12px" } },
        el("span", "Vehicle height clearance filter:"),
        el("input", {
          type: "number", step: "0.5", min: "6", max: "16", value: routeState.vehicleHeightFt,
          style: { width: "64px" },
          onchange: (e) => { routeState.vehicleHeightFt = Number(e.target.value) || 12.5; renderPanel(); },
        }),
        el("span", "ft"),
      ),
    );
  }

  if (routeState.corridorLoading) {
    wrap.append(el("p.muted", "Scanning route corridor…"));
    return wrap;
  }

  const hits = routeState.corridorHits || [];
  if (!hits.length) {
    wrap.append(el("p.muted", "No matching POIs or hazards found along this route corridor."));
    return wrap;
  }

  const list = el("div.rt-corridor-list", { style: { maxHeight: "190px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "4px" } });
  for (const h of hits) {
    const props = h.properties || {};
    const maxH = parseFloat(props.maxheight_ft || props.clearance_ft || props.maxheight || "");
    const isLowBridge = h.layer === "wandermage.low-clearance" && (!isNaN(maxH) ? maxH <= routeState.vehicleHeightFt + 0.5 : true);
    list.append(
      el("div", {
        style: {
          display: "flex", justifyContent: "space-between", alignItems: "center",
          padding: "5px 7px", borderRadius: "5px",
          background: isLowBridge ? "rgba(239, 68, 68, 0.18)" : "rgba(255,255,255,0.04)",
          borderLeft: isLowBridge ? "3px solid #ef4444" : "3px solid #3b82f6",
          fontSize: "12px", cursor: "pointer",
        },
        onclick: () => {
          flyTo({ center: [h.lon, h.lat], zoom: 14 });
        },
      },
      el("div",
        el("strong", h.name || props.headline || props.event || h.id),
        el("div.muted", { style: { fontSize: "11px" } },
          `${h.layer_name || h.layer} · @ ${fmtDist(h.along_m)} (${fmtDist(h.offset_m)} off route)`,
        ),
      ),
      el("button.btn.small", {
        type: "button",
        onclick: (e) => {
          e.stopPropagation();
          routeState.vias.push({ lnglat: [h.lon, h.lat], label: h.name || h.id });
          computeRoutes({ fit: false });
        },
      }, "+ Via"),
      ),
    );
  }
  wrap.append(list);
  return wrap;
}

// ---------- Driving Distance / Time Bubble Tab ----------

function renderBubbleTab(host) {
  const box = el("div.rt-section");

  // Bubble Origin Input
  box.append(
    createLocationInput({
      placeholder: "Search bubble origin address or place, or click pin...",
      value: routeState.origin?.label || "",
      badge: "O",
      badgeColor: "#2563eb",
      picking: routeState.pickMode === "bubble-origin",
      onPickMap: () => togglePick("bubble-origin"),
      onClear: () => { routeState.origin = null; routeState.field = null; drawMapLayers(); renderPanel(); },
      onSelect: (loc) => {
        routeState.origin = loc;
        computeBubbleField({ force: true, fit: true });
      },
    })
  );

  // Mode Toggle: Driving Distance (Road Miles/km) vs Driving Time (Hours/Minutes)
  const modeRow = el("div.rt-mode-row",
    el("button.rt-mode-btn", {
      type: "button",
      "aria-pressed": routeState.bubbleMode === "distance" ? "true" : "false",
      onclick: () => {
        routeState.bubbleMode = "distance";
        drawMapLayers();
        refreshBubblePlaces();
        renderPanel();
      },
    }, `Driving Distance (${distUnitLabel()})`),
    el("button.rt-mode-btn", {
      type: "button",
      "aria-pressed": routeState.bubbleMode === "time" ? "true" : "false",
      onclick: () => {
        routeState.bubbleMode = "time";
        drawMapLayers();
        refreshBubblePlaces();
        renderPanel();
      },
    }, "Driving Time (hr / min)")
  );
  box.append(modeRow);

  // Interactive Slider for Driving Distance or Driving Time
  const sliderWrap = el("div.rt-slider-wrap");
  const valLabel = el("strong.rt-slider-val");

  if (routeState.bubbleMode === "distance") {
    const dispVal = displayDistFromMiles(routeState.bubbleMiles);
    const maxDisp = isMetric() ? 500 : 300;
    const minDisp = 5;
    valLabel.textContent = `${dispVal} ${distUnitLabel()} road driving distance`;

    const slider = el("input.rt-slider", {
      type: "range",
      min: minDisp,
      max: maxDisp,
      step: 5,
      value: dispVal,
      oninput: (e) => {
        const v = Number(e.target.value);
        routeState.bubbleMiles = milesFromDisplayDist(v);
        valLabel.textContent = `${v} ${distUnitLabel()} road driving distance`;
        drawMapLayers();
        refreshBubblePlaces();
        // If user slides past 85% of the sampled field radius, fetch a wider OSRM field
        if (routeState.field && routeState.bubbleMiles > routeState.field.max_miles * 0.9) {
          computeBubbleField({ fit: false });
        }
      },
    });

    // Preset chips for quick road distances
    const presets = isMetric() ? [15, 30, 50, 100, 200, 350] : [10, 25, 50, 100, 150, 250];
    const presetRow = el("div.rt-presets",
      ...presets.map((p) =>
        el("button.chip.small", {
          type: "button",
          "aria-pressed": Math.abs(dispVal - p) < 3 ? "true" : "false",
          onclick: () => {
            routeState.bubbleMiles = milesFromDisplayDist(p);
            computeBubbleField({ fit: true });
          },
        }, `${p} ${distUnitLabel()}`)
      )
    );
    sliderWrap.append(
      el("div.rt-slider-head", el("span", "Max road distance"), valLabel),
      slider,
      presetRow
    );
  } else {
    const mins = routeState.bubbleMinutes;
    valLabel.textContent = `${fmtDriveTime(mins)} driving time`;
    const slider = el("input.rt-slider", {
      type: "range",
      min: 15,
      max: 480,
      step: 15,
      value: mins,
      oninput: (e) => {
        const v = Number(e.target.value);
        routeState.bubbleMinutes = v;
        valLabel.textContent = `${fmtDriveTime(v)} driving time`;
        drawMapLayers();
        refreshBubblePlaces();
        if (routeState.field && (v / 60) * 65 > routeState.field.max_miles * 0.9) {
          computeBubbleField({ fit: false });
        }
      },
    });
    const presets = [15, 30, 60, 120, 180, 300];
    const presetRow = el("div.rt-presets",
      ...presets.map((p) =>
        el("button.chip.small", {
          type: "button",
          "aria-pressed": mins === p ? "true" : "false",
          onclick: () => {
            routeState.bubbleMinutes = p;
            computeBubbleField({ fit: true });
          },
        }, fmtDriveTime(p))
      )
    );
    sliderWrap.append(
      el("div.rt-slider-head", el("span", "Max driving time"), valLabel),
      slider,
      presetRow
    );
  }
  box.append(sliderWrap);

  // Multi-ring toggle & Save bubble polygon to My Places
  const optsBar = el("div.rt-bar",
    el("label.rt-chk",
      el("input", {
        type: "checkbox",
        checked: routeState.bubbleMultiRings,
        onchange: (e) => {
          routeState.bubbleMultiRings = e.target.checked;
          drawMapLayers();
        },
      }),
      "Show 25 / 50 / 75 / 100% road contour rings"
    ),
    routeState.field
      ? el("button.btn.small", {
          type: "button",
          onclick: () => {
            const budget = routeState.bubbleMode === "distance" ? routeState.bubbleMiles : routeState.bubbleMinutes;
            const ring = buildBubbleRing(routeState.field, budget, routeState.bubbleMode);
            if (!ring) return;
            const desc = routeState.bubbleMode === "distance"
              ? `${displayDistFromMiles(budget)} ${distUnitLabel()} driving bubble`
              : `${fmtDriveTime(budget)} driving bubble`;
            addShape("polygon", ring.slice(0, -1), `${desc} from ${routeState.origin?.label || "Origin"}`);
            toast("Driving bubble saved to My Places.");
          },
        }, "Save polygon")
      : null
  );
  box.append(optsBar);
  host.append(box);

  if (routeState.loadingField) {
    host.append(el("p.empty", "Sampling OSRM road network across 24 compass bearings..."));
    return;
  }
  if (routeState.fieldError) {
    host.append(
      el("p.err", routeState.fieldError),
      el("div.actions", el("button", { type: "button", onclick: () => computeBubbleField({ force: true, fit: true }) }, "Retry"))
    );
    return;
  }
  if (!routeState.field) {
    host.append(
      el("div.actions",
        el("button.primary", { type: "button", onclick: () => computeBubbleField({ fit: true }) }, "Compute driving bubble")
      )
    );
    return;
  }

  // Filter / Search inside the Driving Bubble
  const filterBox = el("div.rt-section",
    el("h3", "Reachable inside this driving bubble"),
    el("p.rt-subnote", "Click any place below or click anywhere on the map inside the bubble to get multiple routes to it."),
    el("div.rt-filter-row",
      el("input.rt-loc-input", {
        type: "search",
        placeholder: "Search addresses, towns, or POIs inside bubble...",
        value: routeState.bubbleSearchQuery,
        oninput: (e) => {
          routeState.bubbleSearchQuery = e.target.value;
          refreshBubblePlaces();
        },
      }),
      el("select.rt-select", {
        "aria-label": "Filter by POI layer",
        onchange: (e) => {
          routeState.bubbleLayerFilter = e.target.value;
          if (e.target.value) addOverlay("poi:" + e.target.value);
          refreshBubblePlaces();
        },
      },
        el("option", { value: "", selected: !routeState.bubbleLayerFilter }, "Active map POI layers"),
        ...ctx.catalog.poi.map((l) => el("option", { value: l.id, selected: routeState.bubbleLayerFilter === l.id }, l.name))
      )
    ),
    el("div#rtBubbleList.rt-bubble-list")
  );
  host.append(filterBox);
  renderBubbleResultsList();
}

function renderBubbleResultsList() {
  const listHost = bodyEl?.querySelector("#rtBubbleList");
  if (!listHost) return;
  listHost.innerHTML = "";
  const items = routeState.bubblePlaces || [];
  if (!items.length) {
    listHost.append(el("p.empty", "Search for a place above, choose a POI category, or click any spot on the map to compute routes to it."));
    return;
  }
  const ul = el("ul.list.results");
  for (const item of items) {
    const roadDist = fmtRoadDist(item.est.miles);
    const driveTime = fmtDriveTime(item.est.minutes);
    const dir = compassPoint(item.est.bearing);
    ul.append(
      el("li.rt-reach-row",
        el("div.rt-reach-main", {
          onclick: () => {
            flyTo({ center: item.lnglat, zoom: Math.max(ctx.map.getZoom(), 14) });
            if (item.sel) select(item.sel);
          },
        },
          el("strong", item.title),
          el("small", `${item.kind} · ${roadDist} road (${driveTime} drive ${dir})`)
        ),
        el("button.btn.small", {
          type: "button",
          title: "Get multiple routes to here",
          onclick: () => routeTo(item.lnglat, item.title),
        }, "Routes")
      )
    );
  }
  listHost.append(ul);
}

// ---------- Map Click Integration ----------

export function handleMapClick(e) {
  const lnglat = [e.lngLat.lng, e.lngLat.lat];

  // 1. If user is actively picking an origin, destination, via stop, or bubble origin:
  if (routeState.pickMode) {
    const mode = routeState.pickMode;
    routeState.pickMode = null;
    ctx.map.getCanvas().style.cursor = "";
    resolveLabelForPoint(lnglat).then((lbl) => {
      if (mode === "origin") {
        routeState.origin = { lnglat, label: lbl };
        drawMapLayers();
        if (routeState.destination?.lnglat) computeRoutes({ fit: true });
        else renderPanel();
      } else if (mode === "destination") {
        if (!routeState.origin?.lnglat) routeState.origin = defaultOrigin();
        routeState.destination = { lnglat, label: lbl };
        computeRoutes({ fit: true });
      } else if (mode === "via") {
        routeState.vias.push({ lnglat, label: lbl });
        if (routeState.origin?.lnglat && routeState.destination?.lnglat) computeRoutes({ fit: false });
        else { drawMapLayers(); renderPanel(); }
      } else if (mode === "bubble-origin") {
        routeState.origin = { lnglat, label: lbl };
        computeBubbleField({ force: true, fit: true });
      }
    });
    return true;
  }

  // 2. Check if user clicked a route line on the map to select it and open details:
  if (routeState.routes.length) {
    const pt = e.point;
    const available = ["a-routes-alt-line", "a-routes-sel-line", "a-routes-lbl"].filter((id) => ctx.map.getLayer(id));
    if (!available.length) return false;
    const hits = ctx.map.queryRenderedFeatures([[pt.x - 7, pt.y - 7], [pt.x + 7, pt.y + 7]], { layers: available });
    if (hits.length) {
      const idx = hits[0].properties?.idx;
      if (idx != null) routeState.selectedIdx = Number(idx);
      drawMapLayers();
      openPanel("routes");
      return true;
    }
  }

  // 3. If the Routes & Driving Bubble panel is open and origin is set without destination,
  // clicking the map directly computes multiple routes to the clicked point!
  if (rightKey() === "route" && routeState.tab === "routes" && routeState.origin?.lnglat && !routeState.destination?.lnglat) {
    routeTo(lnglat);
    return true;
  }

  return false;
}

export function install() {
  if (installed) return;
  installed = true;
  afterStyle((map) => drawMapLayers(map), 74);
  on("settings", (k) => {
    if (k === "units") {
      drawMapLayers();
      if (rightKey() === "route") renderPanel();
    }
  });
  onSimUpdate(() => {
    if (rightKey() === "route" && (simState.mode === "fly-real" || simState.realFlight.loading)) {
      renderPanel();
    }
  });
}

// 3D Journey Simulator (`tools/journey-sim.js`)
//
// Unified 3D camera simulator and Street View provider dock for:
//   1. 🚗 Drive This Route (car-follow along road route geometry with on-the-fly
//      follow height AGL slider & presets, smooth bearing look-ahead, turn-by-turn
//      upcoming maneuver callouts, and pluggable Street View Provider Viewport)
//   2. 🛸 Fly Direct (Imagine Mode) (great-circle geodesic flight with selectable
//      height AGL / cruise altitude on the fly)
//   3. ✈️ Fly For Real (Multi-Modal Airport-to-Airport):
//      - Leg 1 (🚗 Ground Drive): Origin A -> Departure Airport
//      - Leg 2 (✈️ Air Flight):   Departure Airport -> Arrival Airport (takeoff climb, cruise, approach descent)
//      - Leg 3 (🚗 Ground Drive): Arrival Airport -> Destination B

import { state, ctx } from "../core/state.js";
import { api } from "../core/api.js";
import { el, nf, haversine, bearing as brg, slerp, destination } from "../core/util.js";
import { fmtDist, fmtElev, fmtDeg, compassPoint } from "../core/units.js";
import { setTerrain, setExaggeration, afterStyle } from "../map/map.js";

export const FOLLOW_HEIGHT_PRESETS = [
  { id: "bumper", label: "🏎️ Bumper Cam (1.5 m / 5 ft)", h: 1.5, pitch: 83 },
  { id: "hood", label: "🚗 Driver / Hood (2.5 m / 8 ft)", h: 2.5, pitch: 82 },
  { id: "chase", label: "🚙 Chase Cam (12 m / 40 ft)", h: 12, pitch: 79 },
  { id: "drone-low", label: "🛸 Low Drone Follow (45 m / 150 ft)", h: 45, pitch: 75 },
  { id: "drone-high", label: "🚁 Helicopter Follow (150 m / 500 ft)", h: 150, pitch: 70 },
  { id: "overwatch", label: "🦅 Tactical Overwatch (600 m / 2,000 ft)", h: 600, pitch: 63 },
  { id: "bush-plane", label: "🛩️ Bush Plane (2,500 m / 8,200 ft)", h: 2500, pitch: 58 },
  { id: "jet-cruise", label: "✈️ Jet Cruise (10,600 m / 35,000 ft)", h: 10600, pitch: 52 },
];

export const simState = {
  active: false,
  playing: false,
  mode: "drive",          // "drive" | "fly-direct" | "fly-real"
  progress: 0,            // 0..1 across total path distance
  distAlongM: 0,
  totalDistM: 0,
  followHeightM: 12,      // live adjustable camera follow height AGL in meters!
  cameraPitch: 78,        // live adjustable pitch (degrees)
  speedMultiplier: 1,     // 1x, 2x, 5x, 15x, 40x, 100x
  baseSpeedMps: 29.0,     // ~65 mph default ground speed (or ~230 m/s in air leg)
  streetViewOpen: false,  // toggleable Street View Readiness Dock

  // Current compiled track
  samples: [],            // [{ distM, frac, lnglat, bearing, legKind, legIdx, speedLimitMps, instruction }]
  legs: [],               // [{ kind: "drive"|"air", title, distanceM, durationS, fromLabel, toLabel, color, startDistM, endDistM }]
  maneuvers: [],          // [{ distM, instruction, coord }]

  // Multi-modal "Fly For Real" state
  realFlight: {
    loading: false,
    error: null,
    originAirports: [],
    destAirports: [],
    depAirport: null,
    arrAirport: null,
    leg1Route: null,
    leg3Route: null,
    airArc: [],
    totalDurationS: 0,
    driveOnlyDurationS: 0,
    driveOnlyDistanceM: 0,
  },

  raf: null,
  lastTs: 0,
  onUpdateCallbacks: new Set(),
};

let hudEl = null;
let svDockEl = null;
let svCanvas = null;
let installed = false;

// Pluggable Street View Provider Registry (ready for Mapillary, Panoramax, KartaView, or local 360 dashcam feeds)
const streetViewProviders = [];
export function registerStreetViewProvider(provider) {
  streetViewProviders.push(provider);
}

export function onSimUpdate(fn) {
  simState.onUpdateCallbacks.add(fn);
  return () => simState.onUpdateCallbacks.delete(fn);
}

function notifySimUpdate() {
  for (const fn of simState.onUpdateCallbacks) {
    try { fn(simState); } catch {}
  }
}

// Convert desired follow height AGL (meters) into exact MapLibre zoom, pitch, and look-ahead offset
export function cameraParamsForHeightAGL(heightM, lat = 35, pitchOverride = null) {
  const h = Math.max(1.2, Number(heightM) || 12);
  const pitch = pitchOverride != null
    ? pitchOverride
    : h <= 3 ? 83 : h <= 20 ? 79 : h <= 120 ? 74 : h <= 800 ? 66 : h <= 4000 ? 58 : 50;
  const pitchRad = (pitch * Math.PI) / 180;
  const fovRad = ((ctx.map?.transform?.fov ?? 36.87) * Math.PI) / 180;
  const canvasH = ctx.map?.getCanvas?.()?.clientHeight || 800;
  const cosLat = Math.max(0.15, Math.cos((lat * Math.PI) / 180));

  // Camera distance to center target so vertical height above ground = h
  const camDistM = h / Math.max(0.12, Math.cos(pitchRad));
  const mpp = (camDistM * 2 * Math.tan(fovRad / 2)) / canvasH;
  const rawZoom = Math.log2((40075016.686 * cosLat) / (512 * Math.max(0.02, mpp)));
  const zoom = Math.max(4.5, Math.min(19.2, rawZoom));

  // Shift map center slightly ahead of the vehicle so the vehicle sits in the lower third of the 3D viewport
  const lookAheadCenterM = Math.min(Math.max(h * 1.65, 8), 8500);
  return { zoom, pitch, lookAheadCenterM };
}

// Ensure map GeoJSON layer for the active vehicle/aircraft marker and multi-modal legs
function ensureSimLayers(map = ctx.map) {
  if (!map?.getStyle?.() || !map.getLayer("a-tools")) return false;
  if (!map.getSource("a-sim")) {
    map.addSource("a-sim", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({
      id: "a-sim-leg-casing",
      type: "line",
      source: "a-sim",
      filter: ["==", ["geometry-type"], "LineString"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#090d16", "line-width": 7, "line-opacity": 0.7 },
    }, "a-tools");
    map.addLayer({
      id: "a-sim-leg-line",
      type: "line",
      source: "a-sim",
      filter: ["==", ["geometry-type"], "LineString"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": ["coalesce", ["get", "color"], "#38bdf8"],
        "line-width": ["coalesce", ["get", "w"], 4],
      },
    }, "a-tools");
    map.addLayer({
      id: "a-sim-pts",
      type: "circle",
      source: "a-sim",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": ["coalesce", ["get", "r"], 8.5],
        "circle-color": ["coalesce", ["get", "color"], "#f59e0b"],
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 2.5,
      },
    }, "a-tools");
    map.addLayer({
      id: "a-sim-lbl",
      type: "symbol",
      source: "a-sim",
      filter: ["all", ["==", ["geometry-type"], "Point"], ["has", "label"]],
      layout: {
        "text-field": ["get", "label"],
        "text-font": ["Noto Sans Medium"],
        "text-size": 12,
        "text-offset": [0, -1.4],
        "text-anchor": "bottom",
        "text-allow-overlap": true,
      },
      paint: {
        "text-color": "#ffffff",
        "text-halo-color": "#090d16",
        "text-halo-width": 2,
      },
    }, "a-tools");
  }
  return true;
}

export function drawSimMap(map = ctx.map) {
  if (!ensureSimLayers(map)) return;
  const feats = [];

  // If in Fly For Real mode, draw the 3 distinct multi-modal legs + airport pins
  if (simState.mode === "fly-real" && simState.realFlight.depAirport && simState.realFlight.arrAirport) {
    const rf = simState.realFlight;
    if (rf.leg1Route?.geometry?.coordinates?.length >= 2) {
      feats.push({
        type: "Feature",
        properties: { color: "#3b82f6", w: 4.5, leg: 1 },
        geometry: rf.leg1Route.geometry,
      });
    }
    if (rf.airArc?.length >= 2) {
      feats.push({
        type: "Feature",
        properties: { color: "#a855f7", w: 4, leg: 2 },
        geometry: { type: "LineString", coordinates: rf.airArc },
      });
    }
    if (rf.leg3Route?.geometry?.coordinates?.length >= 2) {
      feats.push({
        type: "Feature",
        properties: { color: "#10b981", w: 4.5, leg: 3 },
        geometry: rf.leg3Route.geometry,
      });
    }
    feats.push({
      type: "Feature",
      properties: {
        color: "#38bdf8",
        r: 8,
        label: `🛫 Dep: ${rf.depAirport.name}`,
      },
      geometry: { type: "Point", coordinates: [rf.depAirport.lon, rf.depAirport.lat] },
    });
    feats.push({
      type: "Feature",
      properties: {
        color: "#c084fc",
        r: 8,
        label: `🛬 Arr: ${rf.arrAirport.name}`,
      },
      geometry: { type: "Point", coordinates: [rf.arrAirport.lon, rf.arrAirport.lat] },
    });
  }

  // Draw active vehicle / aircraft marker
  if (simState.active && simState.samples.length) {
    const pose = samplePoseAtDistance(simState.distAlongM);
    if (pose) {
      const icon = pose.legKind === "air" ? "✈️" : "🚗";
      const hTxt = fmtElev(pose.effectiveHeightM);
      feats.push({
        type: "Feature",
        properties: {
          color: pose.legKind === "air" ? "#a855f7" : "#f59e0b",
          r: 9,
          label: `${icon} ${Math.round(simState.progress * 100)}% · Eye ${hTxt}`,
        },
        geometry: { type: "Point", coordinates: pose.lnglat },
      });
    }
  }

  map.getSource("a-sim")?.setData({ type: "FeatureCollection", features: feats });
}

// Build a dense, distance-indexed sample array from coordinate polylines + leg metadata
function compileTrackFromLegs(legSpecs, rawManeuvers = []) {
  const samples = [];
  const legsOut = [];
  let cumDistM = 0;

  for (let li = 0; li < legSpecs.length; li++) {
    const leg = legSpecs[li];
    const coords = leg.coords || [];
    if (coords.length < 2) continue;
    const startDistM = cumDistM;

    for (let i = 0; i < coords.length; i++) {
      const pt = coords[i];
      if (i > 0) {
        const segM = haversine(coords[i - 1], pt);
        if (segM < 0.3 && i < coords.length - 1) continue;
        cumDistM += segM;
      }
      // Compute smooth forward bearing looking ~60-150m ahead along the same leg
      let lookIdx = i;
      let accAhead = 0;
      while (lookIdx < coords.length - 1 && accAhead < (leg.kind === "air" ? 2500 : 90)) {
        accAhead += haversine(coords[lookIdx], coords[lookIdx + 1]);
        lookIdx++;
      }
      const nextPt = coords[Math.min(coords.length - 1, Math.max(i + 1, lookIdx))];
      const prevPt = coords[Math.max(0, i - 1)];
      const segBrg = i < coords.length - 1 ? brg(pt, nextPt) : brg(prevPt, pt);

      samples.push({
        distM: cumDistM,
        lnglat: [pt[0], pt[1]],
        bearing: segBrg,
        legKind: leg.kind || "drive",
        legIdx: li,
        legTitle: leg.title || "",
      });
    }

    legsOut.push({
      ...leg,
      idx: li,
      startDistM,
      endDistM: cumDistM,
      distanceM: Math.max(1, cumDistM - startDistM),
    });
  }

  const totalDistM = Math.max(1, cumDistM);
  for (const s of samples) {
    s.frac = s.distM / totalDistM;
  }

  // Index maneuver distances along Leg 0 (or full drive)
  const indexedManeuvers = [];
  let mAcc = 0;
  for (const m of rawManeuvers || []) {
    indexedManeuvers.push({
      distM: mAcc,
      instruction: m.instruction || "",
      lengthM: m.length_m || 0,
      coord: m.coord || null,
    });
    mAcc += Number(m.length_m || 0);
  }

  simState.samples = samples;
  simState.legs = legsOut;
  simState.totalDistM = totalDistM;
  simState.maneuvers = indexedManeuvers;
}

function interpolateBearing(b0, b1, t) {
  const diff = ((b1 - b0 + 540) % 360) - 180;
  return (b0 + diff * t + 360) % 360;
}

export function samplePoseAtDistance(dM) {
  const S = simState.samples;
  if (!S.length) return null;
  const clamped = Math.max(0, Math.min(simState.totalDistM, dM));

  // Binary search in S
  let lo = 0, hi = S.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (S[mid].distM <= clamped) lo = mid;
    else hi = mid;
  }
  const s0 = S[lo], s1 = S[hi];
  const span = Math.max(0.01, s1.distM - s0.distM);
  const t = Math.max(0, Math.min(1, (clamped - s0.distM) / span));
  const lon = s0.lnglat[0] + (s1.lnglat[0] - s0.lnglat[0]) * t;
  const lat = s0.lnglat[1] + (s1.lnglat[1] - s0.lnglat[1]) * t;

  // Smooth look-ahead bearing (~140m ahead on road, ~4km ahead in air)
  const lookWindow = s0.legKind === "air" ? 4500 : 140;
  const aheadDist = Math.min(simState.totalDistM, clamped + lookWindow);
  let aLo = lo;
  while (aLo < S.length - 1 && S[aLo].distM < aheadDist && S[aLo].legIdx === s0.legIdx) aLo++;
  const aheadPt = S[aLo].lnglat;
  const rawBrg = interpolateBearing(s0.bearing, s1.bearing, t);
  const lookBrg = haversine([lon, lat], aheadPt) > 8 ? brg([lon, lat], aheadPt) : rawBrg;
  const smoothBrg = interpolateBearing(rawBrg, lookBrg, 0.65);

  const leg = simState.legs[s0.legIdx] || simState.legs[0] || {
    kind: s0.legKind,
    title: "Route",
    startDistM: 0,
    endDistM: simState.totalDistM,
    distanceM: simState.totalDistM,
  };
  const legProgress = Math.max(0, Math.min(1, (clamped - leg.startDistM) / Math.max(1, leg.distanceM)));

  // Compute effective camera follow height AGL:
  // - In "drive" or "fly-direct": strictly respects the user's live followHeightM slider!
  // - In "fly-real": during Ground Drive legs (Leg 1 & Leg 3), uses followHeightM; during Air Leg (Leg 2),
  //   smoothly climbs from runway (15m) to cruise altitude (or max(followHeightM, 3200m)) and descends to runway!
  let effectiveHeightM = Number(simState.followHeightM) || 12;
  if (simState.mode === "fly-real" && leg.kind === "air") {
    const envelope = Math.sin(Math.PI * legProgress); // 0 at takeoff, 1 at mid-cruise, 0 at landing
    const cruiseH = Math.max(effectiveHeightM, Math.min(10600, Math.max(1800, leg.distanceM * 0.04)));
    effectiveHeightM = 18 + (cruiseH - 18) * Math.pow(envelope, 0.65);
  }

  // Find next upcoming turn-by-turn maneuver
  let nextManeuver = null;
  for (const m of simState.maneuvers) {
    if (m.distM >= clamped - 20) {
      nextManeuver = { ...m, remainM: Math.max(0, m.distM - clamped) };
      break;
    }
  }

  return {
    lnglat: [lon, lat],
    bearing: smoothBrg,
    legKind: leg.kind,
    legIdx: s0.legIdx,
    legTitle: leg.title,
    legProgress,
    effectiveHeightM,
    nextManeuver,
  };
}

export function applyCameraAtCurrentPose() {
  if (!ctx.map || !simState.samples.length) return;
  const pose = samplePoseAtDistance(simState.distAlongM);
  if (!pose) return;

  const { zoom, pitch, lookAheadCenterM } = cameraParamsForHeightAGL(
    pose.effectiveHeightM,
    pose.lnglat[1],
    simState.cameraPitch
  );
  const centerTarget = destination(pose.lnglat, pose.bearing, lookAheadCenterM);

  ctx.map.jumpTo({
    center: centerTarget,
    zoom,
    bearing: pose.bearing,
    pitch,
  });

  drawSimMap();
  updateFloatingHUD(pose);
  if (simState.streetViewOpen) renderStreetViewDock(pose);
}

// ---------- Start / Control Entry Points ----------

export function startDriveSimulation(routeObj, originLabel = "Origin", destLabel = "Destination", opts = {}) {
  const coords = routeObj?.geometry?.coordinates;
  if (!coords || coords.length < 2) return;

  stopSimulation({ keepUI: true });
  simState.mode = "drive";
  simState.active = true;
  if (opts.followHeightM != null) simState.followHeightM = Number(opts.followHeightM);
  else if (simState.followHeightM > 500) simState.followHeightM = 12; // default to Chase Cam when switching from air to drive

  compileTrackFromLegs([
    {
      kind: "drive",
      title: `🚗 Driving: ${originLabel} → ${destLabel} (${routeObj.label || "Road Route"})`,
      coords,
      durationS: routeObj.duration_s || (routeObj.distance_m / 26.8),
      color: "#3b82f6",
    },
  ], routeObj.maneuvers || []);

  // Auto-choose a comfortable default speed multiplier so a 5-mile drive takes ~25s and a 1,500-mile drive takes ~45s
  const distKm = simState.totalDistM / 1000;
  simState.baseSpeedMps = Math.max(18, (simState.totalDistM / Math.max(1, routeObj.duration_s || (simState.totalDistM / 27))));
  simState.speedMultiplier = distKm > 800 ? 60 : distKm > 200 ? 25 : distKm > 40 ? 8 : 3;
  simState.distAlongM = 0;
  simState.progress = 0;

  setTerrain(true, { user: true });
  setExaggeration(Math.max(state.terrain.exag || 1, 1.3));
  ensureFloatingHUD();
  playSimulation();
}

export function startFlyDirectSimulation(originLngLat, destLngLat, originLabel = "Origin", destLabel = "Destination", opts = {}) {
  if (!originLngLat || !destLngLat) return;

  stopSimulation({ keepUI: true });
  simState.mode = "fly-direct";
  simState.active = true;
  if (opts.followHeightM != null) simState.followHeightM = Number(opts.followHeightM);
  else if (simState.followHeightM < 40) simState.followHeightM = 600; // default tactical overwatch / bush plane height

  const arc = slerp(originLngLat, destLngLat, 180);
  const distM = haversine(originLngLat, destLngLat);

  compileTrackFromLegs([
    {
      kind: "air",
      title: `🛸 Fly Direct (Imagine Mode): ${originLabel} → ${destLabel}`,
      coords: arc,
      durationS: distM / 110,
      color: "#a855f7",
    },
  ]);

  const distKm = simState.totalDistM / 1000;
  simState.baseSpeedMps = 75; // ~150 kt base
  simState.speedMultiplier = distKm > 1000 ? 35 : distKm > 250 ? 12 : 4;
  simState.distAlongM = 0;
  simState.progress = 0;

  setTerrain(true, { user: true });
  setExaggeration(Math.max(state.terrain.exag || 1, 1.35));
  ensureFloatingHUD();
  playSimulation();
}

// Compute and launch "Fly For Real" (Origin -> Nearest Airport -> Flight -> Nearest Airport -> Destination)
export async function planAndStartRealFlight(originLngLat, destLngLat, originLabel = "Origin", destLabel = "Destination", opts = {}) {
  if (!originLngLat || !destLngLat) return null;
  simState.realFlight.loading = true;
  simState.realFlight.error = null;
  notifySimUpdate();

  try {
    // 1. Query nearest airports to Origin A and Destination B (unless caller already picked specific airports)
    const [origRes, destRes] = await Promise.all([
      api(`/api/airports/nearby?lat=${originLngLat[1].toFixed(4)}&lon=${originLngLat[0].toFixed(4)}&r=220&limit=15`),
      api(`/api/airports/nearby?lat=${destLngLat[1].toFixed(4)}&lon=${destLngLat[0].toFixed(4)}&r=220&limit=15`),
    ]);

    const origList = origRes?.airports || [];
    const destList = destRes?.airports || [];
    simState.realFlight.originAirports = origList;
    simState.realFlight.destAirports = destList;

    if (!origList.length || !destList.length) {
      throw new Error("Could not find nearby airports within 220 km of both endpoints.");
    }

    // Pick best default airport: prefer a major/regional airport within 95 km if available, otherwise closest airport
    const pickBestAirport = (list) => {
      const majorClose = list.find((a) => a.tier === "major" && a.distance_m <= 115000);
      if (majorClose) return majorClose;
      const regClose = list.find((a) => a.tier === "regional" && a.distance_m <= 75000);
      if (regClose) return regClose;
      return list[0];
    };

    const depAp = opts.depAirport || simState.realFlight.depAirport || pickBestAirport(origList);
    const arrAp = opts.arrAirport || simState.realFlight.arrAirport || pickBestAirport(destList);
    simState.realFlight.depAirport = depAp;
    simState.realFlight.arrAirport = arrAp;

    // 2. Compute OSRM road route for Leg 1 (Origin A -> Departure Airport) & Leg 3 (Arrival Airport -> Destination B),
    //    plus direct ground route A -> B for travel-time comparison!
    const [leg1Res, leg3Res, directDriveRes] = await Promise.all([
      api("/api/route", {
        method: "POST",
        body: {
          origin: { lat: originLngLat[1], lon: originLngLat[0], label: originLabel },
          destination: { lat: depAp.lat, lon: depAp.lon, label: depAp.name },
          preference: "fastest",
        },
      }).catch(() => ({ routes: [] })),
      api("/api/route", {
        method: "POST",
        body: {
          origin: { lat: arrAp.lat, lon: arrAp.lon, label: arrAp.name },
          destination: { lat: destLngLat[1], lon: destLngLat[0], label: destLabel },
          preference: "fastest",
        },
      }).catch(() => ({ routes: [] })),
      api("/api/route", {
        method: "POST",
        body: {
          origin: { lat: originLngLat[1], lon: originLngLat[0], label: originLabel },
          destination: { lat: destLngLat[1], lon: destLngLat[0], label: destLabel },
          preference: "fastest",
        },
      }).catch(() => ({ routes: [] })),
    ]);

    const leg1Route = leg1Res?.routes?.[0] || {
      distance_m: haversine(originLngLat, [depAp.lon, depAp.lat]),
      duration_s: haversine(originLngLat, [depAp.lon, depAp.lat]) / 22,
      geometry: { type: "LineString", coordinates: [originLngLat, [depAp.lon, depAp.lat]] },
      maneuvers: [],
    };
    const leg3Route = leg3Res?.routes?.[0] || {
      distance_m: haversine([arrAp.lon, arrAp.lat], destLngLat),
      duration_s: haversine([arrAp.lon, arrAp.lat], destLngLat) / 22,
      geometry: { type: "LineString", coordinates: [[arrAp.lon, arrAp.lat], destLngLat] },
      maneuvers: [],
    };
    const directDrive = directDriveRes?.routes?.[0] || null;

    // 3. Build Leg 2 Great-Circle Flight Arc between Departure Airport and Arrival Airport
    const depLL = [depAp.lon, depAp.lat];
    const arrLL = [arrAp.lon, arrAp.lat];
    const airDistM = haversine(depLL, arrLL);
    const airArc = slerp(depLL, arrLL, 140);
    // Realistic air flight duration: 25 min taxi/climb/approach + cruise at 430 knots (221 m/s) for major/regional or 165 knots (85 m/s) for GA
    const cruiseSpeedMps = (depAp.tier === "major" && arrAp.tier === "major" && airDistM > 300000) ? 221 : 115;
    const airDurationS = 1500 + airDistM / cruiseSpeedMps;

    simState.realFlight.leg1Route = leg1Route;
    simState.realFlight.leg3Route = leg3Route;
    simState.realFlight.airArc = airArc;
    simState.realFlight.totalDurationS = (leg1Route.duration_s || 0) + airDurationS + (leg3Route.duration_s || 0);
    simState.realFlight.driveOnlyDurationS = directDrive?.duration_s || 0;
    simState.realFlight.driveOnlyDistanceM = directDrive?.distance_m || 0;
    simState.realFlight.loading = false;

    // 4. Compile all 3 legs into a continuous 3D multi-modal journey!
    stopSimulation({ keepUI: true });
    simState.mode = "fly-real";
    simState.active = true;
    if (simState.followHeightM > 200) simState.followHeightM = 15; // ground drive height for Leg 1 & 3; Leg 2 automatically climbs to cruise!

    compileTrackFromLegs([
      {
        kind: "drive",
        title: `Leg 1 (🚗 Drive to Airport): ${originLabel} → ${depAp.name}`,
        fromLabel: originLabel,
        toLabel: depAp.name,
        coords: leg1Route.geometry.coordinates,
        durationS: leg1Route.duration_s,
        color: "#3b82f6",
      },
      {
        kind: "air",
        title: `Leg 2 (✈️ Flight): ${depAp.name} → ${arrAp.name}`,
        fromLabel: depAp.name,
        toLabel: arrAp.name,
        coords: airArc,
        durationS: airDurationS,
        color: "#a855f7",
      },
      {
        kind: "drive",
        title: `Leg 3 (🚗 Ground Arrival): ${arrAp.name} → ${destLabel}`,
        fromLabel: arrAp.name,
        toLabel: destLabel,
        coords: leg3Route.geometry.coordinates,
        durationS: leg3Route.duration_s,
        color: "#10b981",
      },
    ], leg1Route.maneuvers || []);

    const distKm = simState.totalDistM / 1000;
    simState.baseSpeedMps = 32;
    simState.speedMultiplier = distKm > 1000 ? 45 : distKm > 250 ? 15 : 5;
    simState.distAlongM = 0;
    simState.progress = 0;

    setTerrain(true, { user: true });
    setExaggeration(Math.max(state.terrain.exag || 1, 1.35));
    ensureFloatingHUD();
    drawSimMap();
    notifySimUpdate();
    if (opts.autoPlay !== false) playSimulation();
    return simState.realFlight;
  } catch (e) {
    simState.realFlight.loading = false;
    simState.realFlight.error = e.message || "Could not plan airport-to-airport route.";
    notifySimUpdate();
    return null;
  }
}

export function playSimulation() {
  if (!simState.samples.length) return;
  simState.active = true;
  simState.playing = true;
  if (simState.distAlongM >= simState.totalDistM * 0.998) {
    simState.distAlongM = 0;
    simState.progress = 0;
  }
  simState.lastTs = performance.now();

  const tick = (ts) => {
    if (!simState.playing || !simState.active) return;
    const dt = Math.min(0.1, (ts - simState.lastTs) / 1000);
    simState.lastTs = ts;

    const pose = samplePoseAtDistance(simState.distAlongM);
    // Air legs travel faster than ground legs so multi-modal trips feel natural
    const legBoost = (simState.mode === "fly-real" && pose?.legKind === "air") ? 4.2 : 1.0;
    const stepM = dt * simState.baseSpeedMps * simState.speedMultiplier * legBoost;

    simState.distAlongM = Math.min(simState.totalDistM, simState.distAlongM + stepM);
    simState.progress = simState.distAlongM / Math.max(1, simState.totalDistM);

    applyCameraAtCurrentPose();
    notifySimUpdate();

    if (simState.distAlongM >= simState.totalDistM) {
      simState.playing = false;
      updateFloatingHUD(samplePoseAtDistance(simState.distAlongM));
      notifySimUpdate();
      return;
    }
    simState.raf = requestAnimationFrame(tick);
  };

  if (simState.raf) cancelAnimationFrame(simState.raf);
  simState.raf = requestAnimationFrame(tick);
  notifySimUpdate();
}

export function pauseSimulation() {
  if (simState.raf) cancelAnimationFrame(simState.raf);
  simState.raf = null;
  simState.playing = false;
  updateFloatingHUD(samplePoseAtDistance(simState.distAlongM));
  notifySimUpdate();
}

export function stopSimulation(opts = {}) {
  if (simState.raf) cancelAnimationFrame(simState.raf);
  simState.raf = null;
  simState.playing = false;
  if (!opts.keepUI) {
    simState.active = false;
    if (hudEl) hudEl.hidden = true;
    if (svDockEl) svDockEl.hidden = true;
    drawSimMap();
  }
  notifySimUpdate();
}

export function setFollowHeightOnTheFly(heightM) {
  simState.followHeightM = Math.max(1.2, Math.min(50000, Number(heightM) || 12));
  if (simState.active) {
    applyCameraAtCurrentPose();
  }
  notifySimUpdate();
}

// ---------- Floating On-Map 3D Journey HUD & Street View Readiness Dock ----------

let hudTitleEl, hudMetricsEl, hudManeuverEl, hudPlayBtn, hudProgressSlider, hudHeightSlider, hudHeightValEl, hudPresetSelect, hudSpeedSelect, hudSvBtn;

function ensureFloatingHUD() {
  if (hudEl && hudEl.isConnected) {
    hudEl.hidden = false;
    return;
  }

  hudTitleEl = el("div", { style: { fontWeight: "700", fontSize: "13px", color: "#f8fafc" } });
  hudMetricsEl = el("div", { style: { fontSize: "11.5px", color: "#93c5fd", fontFamily: "var(--mono, monospace)" } });
  hudManeuverEl = el("div", {
    style: {
      fontSize: "12px",
      color: "#fde68a",
      background: "rgba(245, 158, 11, 0.14)",
      border: "1px solid rgba(245, 158, 11, 0.35)",
      borderRadius: "6px",
      padding: "4px 8px",
      marginTop: "4px",
    },
  });

  hudPlayBtn = el("button.btn.small.primary", {
    type: "button",
    onclick: () => {
      if (simState.playing) pauseSimulation();
      else playSimulation();
    },
  }, "⏸️ Pause");

  hudProgressSlider = el("input", {
    type: "range",
    min: 0,
    max: 1000,
    step: 1,
    value: 0,
    style: { flex: "1", accentColor: "#38bdf8", cursor: "pointer" },
    oninput: (e) => {
      pauseSimulation();
      simState.progress = Number(e.target.value) / 1000;
      simState.distAlongM = simState.progress * simState.totalDistM;
      applyCameraAtCurrentPose();
      notifySimUpdate();
    },
  });

  hudSpeedSelect = el("select.rt-select", {
    style: { width: "auto", padding: "3px 6px", fontSize: "11.5px" },
    title: "Simulation speed multiplier",
    onchange: (e) => {
      simState.speedMultiplier = Number(e.target.value);
      notifySimUpdate();
    },
  },
    ...[1, 2, 4, 8, 15, 25, 45, 80, 150].map((s) =>
      el("option", { value: s, selected: simState.speedMultiplier === s }, `${s}× Speed`)
    ),
  );

  hudHeightValEl = el("strong", { style: { color: "#38bdf8", fontFamily: "var(--mono, monospace)", minWidth: "85px", textAlign: "right" } }, fmtElev(simState.followHeightM));

  // Logarithmic slider so 1.5 m -> 12,000 m feels ultra-smooth across both street-level and aircraft altitudes!
  const heightToSlider = (h) => Math.round((Math.log(Math.max(1.5, h) / 1.5) / Math.log(12000 / 1.5)) * 1000);
  const sliderToHeight = (v) => 1.5 * Math.pow(12000 / 1.5, Number(v) / 1000);

  hudHeightSlider = el("input", {
    type: "range",
    min: 0,
    max: 1000,
    step: 1,
    value: heightToSlider(simState.followHeightM),
    style: { flex: "1", accentColor: "#10b981", cursor: "pointer" },
    title: "Adjust camera follow height above ground on the fly!",
    oninput: (e) => {
      const h = sliderToHeight(e.target.value);
      setFollowHeightOnTheFly(h >= 100 ? Math.round(h) : Math.round(h * 10) / 10);
    },
  });

  hudPresetSelect = el("select.rt-select", {
    style: { width: "auto", padding: "3px 6px", fontSize: "11.5px" },
    title: "Camera Follow Height Preset",
    onchange: (e) => {
      const p = FOLLOW_HEIGHT_PRESETS.find((x) => x.id === e.target.value);
      if (p) {
        simState.cameraPitch = p.pitch;
        setFollowHeightOnTheFly(p.h);
      }
    },
  },
    ...FOLLOW_HEIGHT_PRESETS.map((p) => el("option", { value: p.id, selected: Math.abs(simState.followHeightM - p.h) < 1 }, p.label)),
  );

  hudSvBtn = el("button.btn.small", {
    type: "button",
    title: "Toggle Street View / Ground-Level Synthetic POV Viewport (Ready for Street View Imagery)",
    onclick: () => {
      simState.streetViewOpen = !simState.streetViewOpen;
      ensureStreetViewDock();
      svDockEl.hidden = !simState.streetViewOpen;
      if (simState.streetViewOpen) {
        renderStreetViewDock(samplePoseAtDistance(simState.distAlongM));
      }
      updateFloatingHUD(samplePoseAtDistance(simState.distAlongM));
    },
  }, "🛣️ Street View Dock");

  const closeBtn = el("button.btn.small", {
    type: "button",
    onclick: () => stopSimulation(),
  }, "✕ Stop");

  hudEl = el("div.atlas-journey-hud", {
    style: {
      position: "fixed",
      left: "50%",
      bottom: "36px",
      transform: "translateX(-50%)",
      zIndex: "45",
      width: "min(680px, 94vw)",
      background: "rgba(9, 13, 24, 0.92)",
      backdropFilter: "blur(12px)",
      border: "1px solid rgba(56, 189, 248, 0.4)",
      borderRadius: "12px",
      padding: "10px 14px",
      boxShadow: "0 12px 32px rgba(0,0,0,0.55)",
      color: "#f8fafc",
      display: "flex",
      flexDirection: "column",
      gap: "6px",
    },
  },
    el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
      hudTitleEl,
      hudMetricsEl,
    ),
    hudManeuverEl,
    el("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
      hudPlayBtn,
      hudProgressSlider,
      hudSpeedSelect,
      hudSvBtn,
      closeBtn,
    ),
    el("div", {
      style: {
        display: "flex",
        alignItems: "center",
        gap: "8px",
        paddingTop: "4px",
        borderTop: "1px solid rgba(255,255,255,0.1)",
        fontSize: "11.5px",
      },
    },
      el("span", { style: { color: "#cbd5e1", whiteSpace: "nowrap" } }, "🎥 Follow Height (On-the-Fly):"),
      hudPresetSelect,
      hudHeightSlider,
      hudHeightValEl,
    ),
  );

  document.body.append(hudEl);
}

function updateFloatingHUD(pose) {
  if (!hudEl || hudEl.hidden || !pose) return;
  hudTitleEl.textContent = pose.legTitle || "3D Journey Simulator";
  const remM = Math.max(0, simState.totalDistM - simState.distAlongM);
  hudMetricsEl.textContent = `${fmtDist(simState.distAlongM)} / ${fmtDist(simState.totalDistM)} (${fmtDist(remM)} left) · Hdg ${fmtDeg(pose.bearing, 0)} ${compassPoint(pose.bearing)}`;

  if (pose.nextManeuver && pose.legKind === "drive" && pose.nextManeuver.instruction) {
    hudManeuverEl.hidden = false;
    hudManeuverEl.textContent = `↪ In ${fmtDist(pose.nextManeuver.remainM)}: ${pose.nextManeuver.instruction}`;
  } else if (simState.mode === "fly-real") {
    hudManeuverEl.hidden = false;
    const legPct = Math.round(pose.legProgress * 100);
    hudManeuverEl.textContent = pose.legKind === "air"
      ? `✈️ Airborne (${legPct}% of flight leg) · Effective Altitude ${fmtElev(pose.effectiveHeightM)} AGL`
      : `🚗 Ground Transfer (${legPct}% of road leg) · Camera Follow Height ${fmtElev(pose.effectiveHeightM)} AGL`;
  } else {
    hudManeuverEl.hidden = true;
  }

  hudPlayBtn.textContent = simState.playing ? "⏸️ Pause" : "▶️ Drive / Fly";
  hudProgressSlider.value = Math.round(simState.progress * 1000);
  hudHeightValEl.textContent = fmtElev(pose.effectiveHeightM);
  const heightToSlider = (h) => Math.round((Math.log(Math.max(1.5, h) / 1.5) / Math.log(12000 / 1.5)) * 1000);
  if (document.activeElement !== hudHeightSlider) {
    hudHeightSlider.value = heightToSlider(simState.followHeightM);
  }
  hudSvBtn.style.borderColor = simState.streetViewOpen ? "#10b981" : "";
}

// ---------- Pluggable Street View Readiness Dock (Synthetic 3D Windshield HUD + Provider Slot) ----------

function ensureStreetViewDock() {
  if (svDockEl && svDockEl.isConnected) return;
  svCanvas = el("canvas", { width: 380, height: 210, style: { width: "100%", height: "190px", display: "block", borderRadius: "8px", background: "#060b16" } });
  svDockEl = el("div.atlas-sv-dock", {
    hidden: !simState.streetViewOpen,
    style: {
      position: "fixed",
      left: "16px",
      bottom: "165px",
      zIndex: "46",
      width: "380px",
      maxWidth: "92vw",
      background: "rgba(9, 13, 24, 0.94)",
      border: "1px solid rgba(16, 185, 129, 0.45)",
      borderRadius: "10px",
      padding: "8px 10px",
      boxShadow: "0 10px 28px rgba(0,0,0,0.6)",
      color: "#f8fafc",
    },
  },
    el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px", fontSize: "12px" } },
      el("strong", { style: { color: "#10b981" } }, "🛣️ Street View POV Viewport (Provider-Ready)"),
      el("button.btn.small", {
        type: "button",
        onclick: () => {
          simState.streetViewOpen = false;
          svDockEl.hidden = true;
        },
      }, "✕"),
    ),
    svCanvas,
    el("div.muted", { style: { fontSize: "10.5px", marginTop: "5px", lineHeight: "1.35" } },
      "Live Synthetic 3DEP Terrain + Road Corridor Windshield HUD. Ready to bind local 360° dashcam / Mapillary / Panoramax tiles via ",
      el("code", "registerStreetViewProvider()"),
      ".",
    ),
  );
  document.body.append(svDockEl);
}

function renderStreetViewDock(pose) {
  if (!svCanvas || !pose) return;
  const g = svCanvas.getContext("2d");
  const W = svCanvas.width, H = svCanvas.height;
  g.clearRect(0, 0, W, H);

  // If an external Street View provider is registered and has a frame for this lat/lon/bearing, render it
  for (const prov of streetViewProviders) {
    if (prov.renderFrame && prov.renderFrame(g, W, H, pose)) return;
  }

  // Otherwise render a crisp synthetic first-person 3D road/flight windshield HUD with compass tape, horizon pitch ladder, and road perspective!
  const skyGrad = g.createLinearGradient(0, 0, 0, H * 0.54);
  skyGrad.addColorStop(0, pose.legKind === "air" ? "#09152b" : "#0c1e3e");
  skyGrad.addColorStop(1, "#1e3a5f");
  g.fillStyle = skyGrad;
  g.fillRect(0, 0, W, H * 0.54);

  const groundGrad = g.createLinearGradient(0, H * 0.54, 0, H);
  groundGrad.addColorStop(0, "#1f2937");
  groundGrad.addColorStop(1, "#090d16");
  g.fillStyle = groundGrad;
  g.fillRect(0, H * 0.54, W, H * 0.46);

  // Horizon line
  const hy = H * 0.54;
  g.strokeStyle = "rgba(56, 189, 248, 0.5)";
  g.lineWidth = 1.2;
  g.beginPath(); g.moveTo(0, hy); g.lineTo(W, hy); g.stroke();

  // Perspective highway lanes / flight corridor rails converging toward horizon curvature
  const vpX = W / 2;
  g.strokeStyle = pose.legKind === "air" ? "rgba(168, 85, 247, 0.65)" : "rgba(59, 130, 246, 0.75)";
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(vpX - 14, hy + 4); g.lineTo(vpX - 135, H);
  g.moveTo(vpX + 14, hy + 4); g.lineTo(vpX + 135, H);
  g.stroke();

  // Animated center dashed road stripe synced with distAlongM
  g.save();
  g.strokeStyle = "#f59e0b";
  g.lineWidth = 2;
  const phase = (simState.distAlongM % 40) / 40;
  for (let k = 0; k < 5; k++) {
    const t0 = ((k + phase) / 5);
    const t1 = Math.min(1, t0 + 0.1);
    const y0 = hy + 6 + (H - hy - 6) * (t0 * t0);
    const y1 = hy + 6 + (H - hy - 6) * (t1 * t1);
    g.beginPath(); g.moveTo(vpX, y0); g.lineTo(vpX, y1); g.stroke();
  }
  g.restore();

  // Top Compass Tape
  g.fillStyle = "rgba(9, 13, 24, 0.78)";
  g.fillRect(0, 0, W, 24);
  g.fillStyle = "#38bdf8";
  g.font = "600 11px system-ui, sans-serif";
  g.textAlign = "center";
  g.fillText(`HDG ${fmtDeg(pose.bearing, 1)} (${compassPoint(pose.bearing)}) · EYE ${fmtElev(pose.effectiveHeightM)} AGL`, W / 2, 15);

  // Bottom Coordinate & Provider Status Bar
  g.fillStyle = "rgba(9, 13, 24, 0.82)";
  g.fillRect(0, H - 24, W, 24);
  g.fillStyle = "#cbd5e1";
  g.font = "11px monospace";
  g.textAlign = "left";
  g.fillText(`POS ${pose.lnglat[1].toFixed(5)}, ${pose.lnglat[0].toFixed(5)}`, 8, H - 8);
  g.textAlign = "right";
  g.fillStyle = "#10b981";
  g.fillText(pose.legKind === "air" ? "✈️ FLIGHT DECK POV" : "🚗 STREET VIEW SLOT READY", W - 8, H - 8);
}

export function install() {
  if (installed) return;
  installed = true;
  afterStyle((map) => drawSimMap(map), 76);
}

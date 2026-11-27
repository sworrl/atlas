// "Try to View From Here" / "Look Towards" Sightline & 3D Camera Studio (`tools/look-towards.js`).
//
// Lets the user pick an Observer Location A (defaults to detected current GPS / BeaconFix
// location, or any map click, saved place/property, or history item) and a Target Location B
// (search any place, pick from Recent Search/Route History, pick from Saved
// Places/Property Maps, or click the map) and explore every permutation of viewing B from A:
//   1. Look Towards B from A (First-Person 3D Terrain Camera locked on azimuth A → B)
//   2. Look Back at A from B (Reverse 3D Sightline standing at B looking back toward A)
//   3. Attempt to View / Earth Curvature & Terrain Raycast (True Line-of-Sight solver,
//      First Blocking Ridge finder, and Exact Required Tower/Aircraft Altitude calculator)
//   4. Fly the Sightline (Cinematic Great-Circle 3D Drone/Aircraft Flight from A to B)
//   5. Celestial & Geodesic Alignment (Sun/Moon alignment along the bearing A → B)

import { state, ctx, on } from "../core/state.js";
import { api, sci } from "../core/api.js";
import { el, nf, debounce, haversine, bearing as brg, slerp, destination } from "../core/util.js";
import { parse as parseCoords, format } from "../core/coords.js";
import { fmtDist, fmtElev, fmtDeg, compassPoint } from "../core/units.js";
import { openRight, closeRight, rightKey, registerDockTab, showDock, hideDock, dockOpen } from "../ui/panels.js";
import { setTerrain, setExaggeration, afterStyle } from "../map/map.js";
import { flyTo } from "../map/nav.js";
import { toast } from "../ui/toast.js";
import { historyList, addHistoryItem, allSavedPoints, addPlacemark, addShape } from "../places/store.js";
import { probeBeaconFix } from "../ui/locate.js";
import { fmtDriveTime } from "./route.js";
import {
  simState,
  FOLLOW_HEIGHT_PRESETS,
  startDriveSimulation,
  startFlyDirectSimulation,
  planAndStartRealFlight,
  setFollowHeightOnTheFly,
  stopSimulation,
  onSimUpdate,
} from "./journey-sim.js";

const EARTH_R_M = 6371008.8;
const ROAD_ROUTE_COLORS = ["#3b82f6", "#06b6d4", "#a855f7", "#ec4899"];

export const OBSERVER_PRESETS = [
  { id: "eye", label: "👁️ Eye Level (2 m / 6.5 ft)", h: 2 },
  { id: "roof", label: "🏠 Roof / Deck (10 m / 33 ft)", h: 10 },
  { id: "tower", label: "🗼 Fire Tower / Mast (35 m / 115 ft)", h: 35 },
  { id: "drone", label: "🛸 Drone Legal Ceiling (120 m / 400 ft)", h: 120 },
  { id: "plane", label: "🛩️ Bush Plane (3,050 m / 10,000 ft)", h: 3050 },
  { id: "jet", label: "✈️ Commercial Jet (11,000 m / 36,000 ft)", h: 11000 },
  { id: "balloon", label: "🎈 Stratospheric Balloon (35 km / 115k ft)", h: 35000 },
  { id: "iss", label: "🛰️ Low Earth Orbit / ISS (408 km / 254 mi)", h: 408000 },
];

export const REFRACTION_MODES = [
  { id: "standard", label: "Standard Atmosphere (k = 4/3 = 1.333)", k: 4 / 3 },
  { id: "optical", label: "Crisp Optical Daylight (k = 1.17)", k: 1.17 },
  { id: "vacuum", label: "Geometric / Vacuum Laser (k = 1.00, no bending)", k: 1.0 },
  { id: "ducting", label: "Temperature Inversion / Superior Mirage (k = 2.50)", k: 2.5 },
  { id: "flat", label: "Hypothetical Flat Earth Test (k = ∞, zero curvature)", k: 1e9 },
];

export const viewState = {
  observer: null,       // { lnglat: [lon, lat], label: string, source?: string }
  target: null,         // { lnglat: [lon, lat], label: string, source?: string }
  observerHeightM: 2,   // AGL meters at Observer A
  targetHeightM: 2,     // AGL meters at Target B
  refractionId: "standard",
  kFactor: 4 / 3,
  mode: "look-ab",      // "look-ab" | "look-ba" | "raycast" | "drive-route" | "fly" | "fly-real" | "overview"
  pickMode: null,       // null | "observer" | "target"
  loading: false,
  analysis: null,       // computed geodesic + elevation + curvature raycast
  roadRoutes: [],       // OSRM/Valhalla road routes between A and B shown simultaneously with the sightline!
  selectedRoadIdx: 0,
  showRoadRoutesOnMap: true,
  hoverIdx: null,       // index into analysis.samples
  flight: {
    playing: false,
    progress: 0,        // 0..1 along A -> B
    speed: 1.0,
    altitudeMode: "skim", // "skim" | "sightline" | "high"
    raf: null,
    lastTs: 0,
  },
};

let bodyEl = null;
let dockPane = null;
let dockCanvas = null;
let dockInfo = null;
let installed = false;

function defaultObserver() {
  if (viewState.observer?.lnglat) return viewState.observer;
  if (window.__atlasLocation?.lnglat) {
    const ll = window.__atlasLocation.lnglat;
    const lbl = window.__atlasLocation.place ? `My Detected Location (${window.__atlasLocation.place})` : "My Detected Location";
    return { lnglat: [ll[0], ll[1]], label: lbl, source: "gps" };
  }
  const c = ctx.map.getCenter();
  return { lnglat: [c.lng, c.lat], label: `Current Map Center (${format(c.lat, c.lng, "dd")})`, source: "map" };
}

async function resolveLabel(lnglat) {
  try {
    const r = await api(`/api/reverse?lat=${lnglat[1].toFixed(6)}&lon=${lnglat[0].toFixed(6)}`);
    if (r?.address?.label) return r.address.label;
    if (r?.place?.name) return [r.place.name, r.place.state].filter(Boolean).join(", ");
  } catch {}
  return format(lnglat[1], lnglat[0], "dd");
}

// ---------- Map GeoJSON Sightline, Horizon Ring, and Blocking Peak Layers ----------

function ensureLayers(map = ctx.map) {
  if (!map?.getStyle?.() || !map.getLayer("a-tools")) return false;
  if (!map.getSource("a-look")) {
    map.addSource("a-look", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    // Optical horizon circle around Observer A
    map.addLayer({
      id: "a-look-horizon-fill",
      type: "fill",
      source: "a-look",
      filter: ["==", ["get", "k"], "horizon-ring"],
      paint: { "fill-color": "#38bdf8", "fill-opacity": 0.06 },
    }, "a-tools");
    map.addLayer({
      id: "a-look-horizon-line",
      type: "line",
      source: "a-look",
      filter: ["==", ["get", "k"], "horizon-ring"],
      paint: { "line-color": "#38bdf8", "line-width": 1.5, "line-dasharray": [3, 3], "line-opacity": 0.75 },
    }, "a-tools");
    // Camera field-of-view wedge
    map.addLayer({
      id: "a-look-wedge",
      type: "fill",
      source: "a-look",
      filter: ["==", ["get", "k"], "fov-wedge"],
      paint: { "fill-color": "#f59e0b", "fill-opacity": 0.16 },
    }, "a-tools");
    // Sightline casing
    map.addLayer({
      id: "a-look-casing",
      type: "line",
      source: "a-look",
      filter: ["in", ["get", "k"], ["literal", ["clear-seg", "blocked-seg", "full-line"]]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#090d16", "line-width": 6, "line-opacity": 0.65 },
    }, "a-tools");
    // Road routes between A and B (alternative routes + primary selected road route)
    map.addLayer({
      id: "a-look-road-alt",
      type: "line",
      source: "a-look",
      filter: ["==", ["get", "k"], "road-alt"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": ["coalesce", ["get", "color"], "#60a5fa"], "line-width": 4, "line-opacity": 0.6 },
    }, "a-tools");
    map.addLayer({
      id: "a-look-road-sel-casing",
      type: "line",
      source: "a-look",
      filter: ["==", ["get", "k"], "road-sel"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#090d16", "line-width": 7.5, "line-opacity": 0.8 },
    }, "a-tools");
    map.addLayer({
      id: "a-look-road-sel",
      type: "line",
      source: "a-look",
      filter: ["==", ["get", "k"], "road-sel"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": ["coalesce", ["get", "color"], "#3b82f6"], "line-width": 4.5, "line-opacity": 0.95 },
    }, "a-tools");
    // Clear sightline portion (Observer A -> First Blocking Ridge or Target B)
    map.addLayer({
      id: "a-look-clear",
      type: "line",
      source: "a-look",
      filter: ["==", ["get", "k"], "clear-seg"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#10b981", "line-width": 3.5 },
    }, "a-tools");
    // Blocked / shadowed sightline portion beyond the blocking ridge or Earth curvature
    map.addLayer({
      id: "a-look-blocked",
      type: "line",
      source: "a-look",
      filter: ["==", ["get", "k"], "blocked-seg"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#ef4444", "line-width": 3, "line-dasharray": [2.5, 2] },
    }, "a-tools");
    // Markers: Observer A, Target B, First Blocking Ridge, Hover Cursor, Flight Drone
    map.addLayer({
      id: "a-look-pts",
      type: "circle",
      source: "a-look",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": ["coalesce", ["get", "r"], 7],
        "circle-color": ["coalesce", ["get", "color"], "#3b82f6"],
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 2.5,
      },
    }, "a-tools");
    map.addLayer({
      id: "a-look-lbl",
      type: "symbol",
      source: "a-look",
      filter: ["all", ["==", ["geometry-type"], "Point"], ["has", "label"]],
      layout: {
        "text-field": ["get", "label"],
        "text-font": ["Noto Sans Medium"],
        "text-size": 11.5,
        "text-offset": [0, -1.4],
        "text-anchor": "bottom",
        "text-allow-overlap": true,
      },
      paint: {
        "text-color": "#ffffff",
        "text-halo-color": "#0f172a",
        "text-halo-width": 2,
      },
    }, "a-tools");
  }
  return true;
}

export function drawSightlineMap(map = ctx.map) {
  if (!ensureLayers(map)) return;
  const feats = [];
  const obs = viewState.observer?.lnglat;
  const tgt = viewState.target?.lnglat;
  const an = viewState.analysis;

  if (obs && tgt && an?.arcCoords?.length >= 2) {
    // 1. Optical / Radio Horizon Circle around Observer A
    if (an.horizonDistM > 100 && an.horizonDistM < 2500000) {
      const ring = [];
      for (let i = 0; i <= 72; i++) {
        ring.push(destination(obs, (i * 360) / 72, an.horizonDistM));
      }
      feats.push({
        type: "Feature",
        properties: { k: "horizon-ring" },
        geometry: { type: "Polygon", coordinates: [ring] },
      });
    }

    // 2. FOV Camera Wedge showing where the 3D camera is looking
    const wedgeOrigin = viewState.mode === "look-ba" ? tgt : obs;
    const wedgeAz = viewState.mode === "look-ba" ? an.backAzimuthDeg : an.forwardAzimuthDeg;
    const wedgeRadius = Math.min(Math.max(an.distM * 0.18, 1500), 120000);
    const wRing = [wedgeOrigin];
    for (let a = -22; a <= 22; a += 4) {
      wRing.push(destination(wedgeOrigin, (wedgeAz + a + 360) % 360, wedgeRadius));
    }
    wRing.push(wedgeOrigin);
    feats.push({
      type: "Feature",
      properties: { k: "fov-wedge" },
      geometry: { type: "Polygon", coordinates: [wRing] },
    });

    // 3. Clear vs Blocked Sightline Segments along the Great Circle
    if (an.canSeeTarget || an.firstBlockIdx == null) {
      feats.push({
        type: "Feature",
        properties: { k: "clear-seg" },
        geometry: { type: "LineString", coordinates: an.arcCoords },
      });
    } else {
      const bIdx = Math.max(1, Math.min(an.arcCoords.length - 1, an.firstBlockIdx));
      feats.push({
        type: "Feature",
        properties: { k: "clear-seg" },
        geometry: { type: "LineString", coordinates: an.arcCoords.slice(0, bIdx + 1) },
      });
      feats.push({
        type: "Feature",
        properties: { k: "blocked-seg" },
        geometry: { type: "LineString", coordinates: an.arcCoords.slice(bIdx) },
      });
    }

    // 3b. Simultaneous Road Routes between A and B (so user sees BOTH straight sightline AND actual driving road route + metrics!)
    if (viewState.showRoadRoutesOnMap && viewState.roadRoutes?.length) {
      viewState.roadRoutes.forEach((rt, idx) => {
        if (!rt.geometry?.coordinates?.length) return;
        const isSel = idx === viewState.selectedRoadIdx;
        feats.push({
          type: "Feature",
          properties: {
            k: isSel ? "road-sel" : "road-alt",
            idx,
            color: ROAD_ROUTE_COLORS[idx % ROAD_ROUTE_COLORS.length],
          },
          geometry: rt.geometry,
        });
      });
    }

    // 4. First Blocking Ridge / Horizon Limit marker
    if (!an.canSeeTarget && an.blockingPoint) {
      feats.push({
        type: "Feature",
        properties: {
          k: "blocker",
          color: "#f59e0b",
          r: 7.5,
          label: `⛰️ Horizon Block (${fmtDist(an.blockingPoint.distM)})`,
        },
        geometry: { type: "Point", coordinates: an.blockingPoint.lnglat },
      });
    }

    // 5. Hover cursor or Flight camera marker
    if (viewState.hoverIdx != null && an.samples[viewState.hoverIdx]) {
      const s = an.samples[viewState.hoverIdx];
      feats.push({
        type: "Feature",
        properties: {
          k: "hover",
          color: "#38bdf8",
          r: 6.5,
          label: `${fmtDist(s.distM)} · Ground ${fmtElev(s.groundM)}`,
        },
        geometry: { type: "Point", coordinates: s.lnglat },
      });
    }
    if (viewState.flight.playing) {
      const idx = Math.min(an.samples.length - 1, Math.floor(viewState.flight.progress * (an.samples.length - 1)));
      const s = an.samples[idx];
      if (s) {
        feats.push({
          type: "Feature",
          properties: { k: "flight", color: "#a855f7", r: 8, label: `✈️ ${Math.round(viewState.flight.progress * 100)}%` },
          geometry: { type: "Point", coordinates: s.lnglat },
        });
      }
    }
  }

  if (obs) {
    feats.push({
      type: "Feature",
      properties: {
        k: "observer",
        color: "#10b981",
        r: 8.5,
        label: `A: ${viewState.observer.label || "Observer"}`,
      },
      geometry: { type: "Point", coordinates: obs },
    });
  }
  if (tgt) {
    feats.push({
      type: "Feature",
      properties: {
        k: "target",
        color: "#ef4444",
        r: 8.5,
        label: `B: ${viewState.target.label || "Target"}`,
      },
      geometry: { type: "Point", coordinates: tgt },
    });
  }

  map.getSource("a-look")?.setData({ type: "FeatureCollection", features: feats });
}

// ---------- True Geodesic + Earth Curvature + Terrain Raycast Math ----------

export async function analyzeSightline() {
  if (!viewState.observer?.lnglat) {
    viewState.observer = defaultObserver();
  }
  if (!viewState.target?.lnglat) {
    viewState.analysis = null;
    drawSightlineMap();
    renderPanel();
    return null;
  }

  const a = viewState.observer.lnglat;
  const b = viewState.target.lnglat;
  viewState.loading = true;
  renderPanel();

  try {
    // 1. Sample 140 points along the true Great-Circle geodesic arc between A and B
    const nSamples = 140;
    const arcCoords = slerp(a, b, nSamples);
    const totalDistM = Math.max(1, haversine(a, b));
    const fwdAz = brg(a, b);
    const backAz = brg(b, a);

    // 2. Query DEM elevations for all points along the great circle via POST /api/elevation,
    // plus Sun & Moon positions at Observer A, AND actual road routes between A and B!
    const [elevRes, sunRes, moonRes, routeRes] = await Promise.all([
      api("/api/elevation", {
        method: "POST",
        body: { points: arcCoords.map((pt) => [pt[1], pt[0]]) },
      }).catch(() => ({ elevations_m: [] })),
      sci("sun", { lat: a[1].toFixed(4), lon: a[0].toFixed(4), t: new Date().toISOString() }).catch(() => null),
      sci("moon", { lat: a[1].toFixed(4), lon: a[0].toFixed(4), t: new Date().toISOString() }).catch(() => null),
      api("/api/route", {
        method: "POST",
        body: {
          origin: { lat: a[1], lon: a[0], label: viewState.observer.label || "" },
          destination: { lat: b[1], lon: b[0], label: viewState.target.label || "" },
          preference: "fastest",
        },
        owner: "look-towards-route",
      }).catch(() => ({ routes: [] })),
    ]);

    viewState.roadRoutes = routeRes?.routes || [];
    if (viewState.selectedRoadIdx >= viewState.roadRoutes.length) {
      viewState.selectedRoadIdx = 0;
    }

    const elevArr = elevRes?.elevations_m || [];
    const groundA = elevArr[0] ?? 0;
    const groundB = elevArr[arcCoords.length - 1] ?? 0;
    const obsAltAMSL = groundA + Number(viewState.observerHeightM || 2);
    const tgtAltAMSL = groundB + Number(viewState.targetHeightM || 2);

    const k = Number(viewState.kFactor || 4 / 3);
    const effRadiusM = EARTH_R_M * k;

    // 3. Compute Earth curvature bulge & raycast elevation angles from Observer A
    // Along an arc of length D:
    //   - Drop of sphere from tangent plane at A at distance d: drop(d) = d^2 / (2 * R_eff)
    //   - Or equivalently in chord-line coordinates between A (d=0) and B (d=D):
    //     Earth curvature bulge at distance d is: bulge(d) = d * (D - d) / (2 * R_eff)
    //     Straight line-of-sight height at distance d: los(d) = obsAltAMSL + (tgtAltAMSL - obsAltAMSL) * (d / D)
    //     Apparent terrain height with Earth bulge: apparentTerrain(d) = ground(d) + bulge(d)
    //     Clearance(d) = los(d) - apparentTerrain(d)
    const samples = [];
    let maxElevationAngleRad = -Infinity;
    let maxElevationIdx = 0;
    let firstBlockIdx = null;
    let worstClearanceM = Infinity;
    let worstClearanceIdx = 0;
    let highestGroundM = -Infinity;
    let highestGroundIdx = 0;

    // Required target line-of-sight angle from A to B (in radians above local horizontal at A):
    const targetDropM = (totalDistM * totalDistM) / (2 * effRadiusM);
    const targetAngleRad = Math.atan2((tgtAltAMSL - obsAltAMSL) - targetDropM, totalDistM);
    const targetAngleDeg = (targetAngleRad * 180) / Math.PI;

    for (let i = 0; i < arcCoords.length; i++) {
      const frac = i / (arcCoords.length - 1);
      const dM = frac * totalDistM;
      const gM = elevArr[i] != null ? Number(elevArr[i]) : 0;
      const bulgeM = (dM * (totalDistM - dM)) / (2 * effRadiusM);
      const dropFromAM = (dM * dM) / (2 * effRadiusM);
      const losM = obsAltAMSL + (tgtAltAMSL - obsAltAMSL) * frac;
      const apparentTerrainM = gM + bulgeM;
      const clearanceM = losM - apparentTerrainM;

      let angleFromARad = 0;
      if (i > 0 && dM > 0) {
        angleFromARad = Math.atan2((gM - obsAltAMSL) - dropFromAM, dM);
        if (i < arcCoords.length - 1) {
          if (angleFromARad > maxElevationAngleRad) {
            maxElevationAngleRad = angleFromARad;
            maxElevationIdx = i;
          }
          if (clearanceM < worstClearanceM) {
            worstClearanceM = clearanceM;
            worstClearanceIdx = i;
          }
          if (clearanceM < 0 && firstBlockIdx === null) {
            firstBlockIdx = i;
          }
        }
      }
      if (gM > highestGroundM) {
        highestGroundM = gM;
        highestGroundIdx = i;
      }

      samples.push({
        i,
        frac,
        distM: dM,
        lnglat: arcCoords[i],
        groundM: gM,
        bulgeM,
        dropFromAM,
        apparentTerrainM,
        losM,
        clearanceM,
        angleDeg: (angleFromARad * 180) / Math.PI,
      });
    }

    const canSeeTarget = firstBlockIdx === null && worstClearanceM >= -0.2;

    // 4. Compute exact minimum Observer Height (AGL at A) required to see Target B over ALL intermediate terrain + Earth curvature!
    // For observer at height H_obs (AMSL) to clear intermediate sample i (at distance d_i, apparent height ground_i + bulge_i):
    //   H_obs * (1 - f_i) + tgtAltAMSL * f_i >= ground_i + bulge_i
    //   => H_obs >= (ground_i + bulge_i - tgtAltAMSL * f_i) / (1 - f_i)
    let minRequiredObsAMSL = groundA;
    let controllingIdx = 0;
    for (let i = 1; i < samples.length - 1; i++) {
      const s = samples[i];
      const reqAMSL = (s.apparentTerrainM - tgtAltAMSL * s.frac) / Math.max(1e-6, 1 - s.frac);
      if (reqAMSL > minRequiredObsAMSL) {
        minRequiredObsAMSL = reqAMSL;
        controllingIdx = i;
      }
    }
    const minRequiredObsAGLM = Math.max(0, minRequiredObsAMSL - groundA);

    // Also compute minimum Target Tower Height at B if Observer stays at current height at A:
    //   obsAltAMSL * (1 - f_i) + H_tgt * f_i >= ground_i + bulge_i
    let minRequiredTgtAMSL = groundB;
    for (let i = 1; i < samples.length - 1; i++) {
      const s = samples[i];
      const reqTgt = (s.apparentTerrainM - obsAltAMSL * (1 - s.frac)) / Math.max(1e-6, s.frac);
      if (reqTgt > minRequiredTgtAMSL) minRequiredTgtAMSL = reqTgt;
    }
    const minRequiredTgtAGLM = Math.max(0, minRequiredTgtAMSL - groundB);

    // Smooth-sphere radio/optical horizon distance from Observer A: d = sqrt(2 * R_eff * h_obs_effective)
    const effHeightAboveSphere = Math.max(2, Number(viewState.observerHeightM || 2) + Math.max(0, groundA * 0.25));
    const horizonDistM = Math.sqrt(2 * effRadiusM * effHeightAboveSphere);
    const midBulgeM = (totalDistM * totalDistM) / (8 * effRadiusM);

    const blockingSample = !canSeeTarget
      ? samples[maxElevationIdx || firstBlockIdx || worstClearanceIdx]
      : null;

    viewState.analysis = {
      arcCoords,
      samples,
      distM: totalDistM,
      forwardAzimuthDeg: fwdAz,
      backAzimuthDeg: backAz,
      groundAM: groundA,
      groundBM: groundB,
      obsAltAMSL,
      tgtAltAMSL,
      elevDiffM: groundB - groundA,
      midBulgeM,
      totalCurvatureDropM: targetDropM,
      targetAngleDeg,
      maxSkylineAngleDeg: maxElevationAngleRad > -Infinity ? (maxElevationAngleRad * 180) / Math.PI : targetAngleDeg,
      canSeeTarget,
      firstBlockIdx,
      worstClearanceM: isFinite(worstClearanceM) ? worstClearanceM : 0,
      worstSample: samples[worstClearanceIdx] || null,
      blockingPoint: blockingSample,
      controllingSample: samples[controllingIdx] || null,
      highestSample: samples[highestGroundIdx] || null,
      minRequiredObsAGLM,
      minRequiredObsAMSL,
      minRequiredTgtAGLM,
      horizonDistM,
      sunNow: sunRes?.sun || null,
      moonNow: moonRes?.moon || null,
    };

    window.__atlasSightline = viewState.analysis;
    viewState.loading = false;
    drawSightlineMap();
    ensureSightlineDock();
    drawSightlineChart();
    renderPanel();
    applyActivePermutationCamera();
    return viewState.analysis;
  } catch (e) {
    viewState.loading = false;
    toast(`Sightline calculation error: ${e.message}`, { danger: true });
    renderPanel();
    return null;
  }
}

// ---------- 3D Camera Permutation Controllers ----------

export function applyActivePermutationCamera() {
  const map = ctx.map;
  const obs = viewState.observer?.lnglat;
  const tgt = viewState.target?.lnglat;
  const an = viewState.analysis;
  if (!map || !obs || !tgt || !an) return;

  stopSightlineFlight();

  if (viewState.mode === "look-ab") {
    // Permutation 1: Stand at Observer A and look directly towards Target B in 3D!
    setTerrain(true, { user: true });
    setExaggeration(Math.max(state.terrain.exag || 1, 1.35));
    // Choose zoom based on observer height AGL so eye-level sits close to the ground and jet/ISS pulls back
    const h = Number(viewState.observerHeightM || 2);
    const zoom = h <= 15 ? 15.6 : h <= 150 ? 14.2 : h <= 4000 ? 11.8 : h <= 15000 ? 9.6 : 5.8;
    const pitch = h <= 150 ? 80 : h <= 15000 ? 72 : 55;
    // Offset camera slightly forward along the bearing so the observer pin is in view or just underfoot
    const lookCenter = h <= 150 ? destination(obs, an.forwardAzimuthDeg, Math.min(800, an.distM * 0.15)) : obs;
    map.flyTo({
      center: lookCenter,
      zoom,
      bearing: an.forwardAzimuthDeg,
      pitch,
      duration: 1800,
      essential: true,
    });
  } else if (viewState.mode === "look-ba") {
    // Permutation 2: Stand at Target B and look back towards Observer A.
    setTerrain(true, { user: true });
    setExaggeration(Math.max(state.terrain.exag || 1, 1.35));
    const h = Number(viewState.targetHeightM || 2);
    const zoom = h <= 15 ? 15.6 : h <= 150 ? 14.2 : 11.8;
    const lookCenter = destination(tgt, an.backAzimuthDeg, Math.min(800, an.distM * 0.15));
    map.flyTo({
      center: lookCenter,
      zoom,
      bearing: an.backAzimuthDeg,
      pitch: 80,
      duration: 1800,
      essential: true,
    });
  } else if (viewState.mode === "raycast" || viewState.mode === "overview") {
    // Permutation 3: Fit the full Great-Circle Sightline A -> B + Road Routes in view with a 3D oblique angle
    setTerrain(true, { user: true });
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    for (const [lon, lat] of an.arcCoords) {
      if (lon < minLon) minLon = lon;
      if (lat < minLat) minLat = lat;
      if (lon > maxLon) maxLon = lon;
      if (lat > maxLat) maxLat = lat;
    }
    for (const rt of viewState.roadRoutes || []) {
      for (const [lon, lat] of rt.geometry?.coordinates || []) {
        if (lon < minLon) minLon = lon;
        if (lat < minLat) minLat = lat;
        if (lon > maxLon) maxLon = lon;
        if (lat > maxLat) maxLat = lat;
      }
    }
    map.fitBounds([[minLon, minLat], [maxLon, maxLat]], {
      padding: { top: 80, bottom: 240, left: 80, right: 370 },
      pitch: 48,
      bearing: (an.forwardAzimuthDeg - 25 + 360) % 360,
      maxZoom: 14,
      duration: 1500,
    });
  } else if (viewState.mode === "drive-route") {
    // Permutation 4: Drive This Route (Car Follow along the selected road route with on-the-fly height control!)
    const selRoute = viewState.roadRoutes?.[viewState.selectedRoadIdx] || viewState.roadRoutes?.[0];
    if (selRoute) {
      startDriveSimulation(selRoute, viewState.observer.label || "Observer A", viewState.target.label || "Target B");
    } else {
      toast("No road route available between these points — launching Fly Direct instead.");
      startFlyDirectSimulation(obs, tgt, viewState.observer.label || "Observer A", viewState.target.label || "Target B");
    }
  } else if (viewState.mode === "fly") {
    // Permutation 5: Fly Direct (Imagine Mode) along the Great-Circle Sightline with on-the-fly height control!
    startFlyDirectSimulation(obs, tgt, viewState.observer.label || "Observer A", viewState.target.label || "Target B");
  } else if (viewState.mode === "fly-real") {
    // Permutation 6: Fly For Real (Ground Drive to Departure Airport -> Flight in the Sky -> Ground Drive from Arrival Airport!)
    planAndStartRealFlight(obs, tgt, viewState.observer.label || "Observer A", viewState.target.label || "Target B");
  }
}

export function startSightlineFlight() {
  const an = viewState.analysis;
  if (!an?.samples?.length) return;
  setTerrain(true, { user: true });
  setExaggeration(Math.max(state.terrain.exag || 1, 1.35));
  viewState.flight.playing = true;
  if (viewState.flight.progress >= 0.99) viewState.flight.progress = 0;
  viewState.flight.lastTs = performance.now();

  const stepFlight = (ts) => {
    if (!viewState.flight.playing || !viewState.analysis) return;
    const dt = Math.min(0.1, (ts - viewState.flight.lastTs) / 1000);
    viewState.flight.lastTs = ts;
    // Complete full flight in ~22 seconds at 1x speed
    viewState.flight.progress = Math.min(1, viewState.flight.progress + (dt / 22) * viewState.flight.speed);

    const samples = viewState.analysis.samples;
    const fIdx = viewState.flight.progress * (samples.length - 1);
    const i0 = Math.floor(fIdx);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const t = fIdx - i0;
    const s0 = samples[i0], s1 = samples[i1];
    const lon = s0.lnglat[0] + (s1.lnglat[0] - s0.lnglat[0]) * t;
    const lat = s0.lnglat[1] + (s1.lnglat[1] - s0.lnglat[1]) * t;
    const localBrg = i1 > i0 ? brg(s0.lnglat, s1.lnglat) : viewState.analysis.forwardAzimuthDeg;

    // Pick zoom based on total distance so long flights (WV -> NM) glide smoothly across states
    const dKm = viewState.analysis.distM / 1000;
    const zoom = dKm > 1200 ? 8.8 : dKm > 300 ? 10.2 : dKm > 50 ? 12.2 : 14.2;

    ctx.map.jumpTo({
      center: [lon, lat],
      zoom,
      bearing: localBrg,
      pitch: 72,
    });
    viewState.hoverIdx = i0;
    drawSightlineMap();
    drawSightlineChart();

    if (viewState.flight.progress >= 1) {
      viewState.flight.playing = false;
      renderPanel();
      toast(`Arrived at ${viewState.target?.label || "Target"}!`);
      return;
    }
    viewState.flight.raf = requestAnimationFrame(stepFlight);
  };

  viewState.flight.raf = requestAnimationFrame(stepFlight);
  renderPanel();
}

export function stopSightlineFlight() {
  if (viewState.flight.raf) cancelAnimationFrame(viewState.flight.raf);
  viewState.flight.raf = null;
  viewState.flight.playing = false;
}

// ---------- Interactive Earth Curvature + Terrain Raycast Dock Chart ----------

function ensureSightlineDock() {
  if (!dockPane) {
    registerDockTab("sightline", "🔭 Sightline & Curvature", renderSightlineDock, () => drawSightlineChart());
  }
  showDock("sightline");
}

function renderSightlineDock(node) {
  dockPane = node;
  dockInfo = el("div.hz-bar", {
    style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", padding: "4px 8px", fontSize: "12px" },
  });
  const wrap = el("div.hz-canvas-wrap", { style: { position: "relative", flex: "1", minHeight: "145px", width: "100%" } });
  dockCanvas = el("canvas.hz-canvas", { style: { width: "100%", height: "100%", display: "block", cursor: "crosshair" } });
  wrap.append(dockCanvas);
  node.append(el("div.hz-pane", { style: { display: "flex", flexDirection: "column", height: "100%" } }, dockInfo, wrap));

  dockCanvas.addEventListener("pointermove", (e) => {
    const an = viewState.analysis;
    if (!an?.samples?.length) return;
    const r = dockCanvas.getBoundingClientRect();
    const padL = 52, padR = 18;
    const plotW = Math.max(10, r.width - padL - padR);
    const x = e.clientX - r.left - padL;
    if (x < 0 || x > plotW) {
      viewState.hoverIdx = null;
      drawSightlineMap();
      drawSightlineChart();
      return;
    }
    const idx = Math.min(an.samples.length - 1, Math.max(0, Math.round((x / plotW) * (an.samples.length - 1))));
    viewState.hoverIdx = idx;
    drawSightlineMap();
    drawSightlineChart();
  });

  dockCanvas.addEventListener("pointerleave", () => {
    viewState.hoverIdx = null;
    drawSightlineMap();
    drawSightlineChart();
  });

  dockCanvas.addEventListener("click", () => {
    const an = viewState.analysis;
    if (!an || viewState.hoverIdx == null) return;
    const s = an.samples[viewState.hoverIdx];
    if (s) {
      flyTo({ center: s.lnglat, zoom: Math.max(ctx.map.getZoom(), 12.5) });
      toast(`Sightline @ ${fmtDist(s.distM)} — Ground ${fmtElev(s.groundM)}, Earth bulge +${fmtElev(s.bulgeM)}`);
    }
  });
}

function drawSightlineChart() {
  if (!dockCanvas || !dockCanvas.isConnected) return;
  const rect = dockCanvas.parentElement.getBoundingClientRect();
  const W = Math.max(300, rect.width || 640);
  const H = Math.max(135, rect.height || 165);
  const dpr = devicePixelRatio || 1;
  if (dockCanvas.width !== Math.round(W * dpr) || dockCanvas.height !== Math.round(H * dpr)) {
    dockCanvas.width = Math.round(W * dpr);
    dockCanvas.height = Math.round(H * dpr);
  }
  const g = dockCanvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);

  const an = viewState.analysis;
  if (!an?.samples?.length) {
    g.fillStyle = "#8a99b5";
    g.font = "13px system-ui, sans-serif";
    g.fillText("Choose Observer (A) and Target (B) to render the Earth Curvature & Terrain Sightline Raycast…", 20, H / 2);
    return;
  }

  if (dockInfo) {
    dockInfo.innerHTML = "";
    const statusBadge = an.canSeeTarget
      ? el("strong", { style: { color: "#10b981" } }, "✅ Direct Line-of-Sight Clear!")
      : el("strong", { style: { color: "#f59e0b" } }, `⛰️ Blocked by Earth Curvature / Terrain at ${fmtDist(an.blockingPoint?.distM || 0)}`);
    dockInfo.append(
      el("span",
        statusBadge,
        ` · Distance ${fmtDist(an.distM)} · Azimuth ${fmtDeg(an.forwardAzimuthDeg, 1)} (${compassPoint(an.forwardAzimuthDeg)}) · Midpoint Earth Bulge ${fmtElev(an.midBulgeM)}`,
      ),
      el("span.muted", "Hover to trace ray · Click to fly to point"),
    );
  }

  const S = an.samples;
  let minY = Infinity, maxY = -Infinity;
  for (const s of S) {
    minY = Math.min(minY, s.groundM, s.bulgeM, s.losM);
    maxY = Math.max(maxY, s.apparentTerrainM, s.losM);
  }
  const spanY = Math.max(20, maxY - minY);
  minY -= spanY * 0.08;
  maxY += spanY * 0.14;

  const padL = 52, padR = 18, padT = 16, padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xOf = (i) => padL + (i / (S.length - 1)) * plotW;
  const yOf = (v) => padT + (1 - (v - minY) / (maxY - minY)) * plotH;

  // Backdrop
  const bg = g.createLinearGradient(0, padT, 0, padT + plotH);
  bg.addColorStop(0, "rgba(15, 23, 42, 0.92)");
  bg.addColorStop(1, "rgba(30, 41, 59, 0.65)");
  g.fillStyle = bg;
  g.fillRect(padL, padT, plotW, plotH);

  // Horizontal gridlines
  g.strokeStyle = "rgba(255,255,255,0.1)";
  g.fillStyle = "#94a3b8";
  g.font = "10px system-ui, sans-serif";
  g.textAlign = "right";
  g.textBaseline = "middle";
  for (let k = 0; k <= 3; k++) {
    const val = minY + ((maxY - minY) * k) / 3;
    const y = yOf(val);
    g.beginPath(); g.moveTo(padL, y); g.lineTo(padL + plotW, y); g.stroke();
    g.fillText(fmtElev(val), padL - 5, y);
  }

  // 1. Sea-level Earth Curvature Bulge curve (blue fill)
  g.fillStyle = "rgba(56, 189, 248, 0.16)";
  g.strokeStyle = "rgba(56, 189, 248, 0.6)";
  g.lineWidth = 1.2;
  g.beginPath();
  for (let i = 0; i < S.length; i++) {
    const x = xOf(i), y = yOf(S[i].bulgeM);
    i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
  }
  g.stroke();
  g.lineTo(padL + plotW, padT + plotH);
  g.lineTo(padL, padT + plotH);
  g.closePath();
  g.fill();

  // 2. Terrain + Earth Bulge silhouette (earth brown/amber)
  const terrGrad = g.createLinearGradient(0, padT, 0, padT + plotH);
  terrGrad.addColorStop(0, "rgba(180, 120, 68, 0.85)");
  terrGrad.addColorStop(1, "rgba(62, 42, 24, 0.92)");
  g.fillStyle = terrGrad;
  g.strokeStyle = "#f59e0b";
  g.lineWidth = 1.8;
  g.beginPath();
  for (let i = 0; i < S.length; i++) {
    const x = xOf(i), y = yOf(S[i].apparentTerrainM);
    i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
  }
  g.stroke();
  g.lineTo(padL + plotW, padT + plotH);
  g.lineTo(padL, padT + plotH);
  g.closePath();
  g.fill();

  // 3. Direct Line-of-Sight Ray (Green where clear, Red dashed where blocked)
  const bIdx = an.canSeeTarget ? S.length - 1 : (an.firstBlockIdx ?? S.length - 1);
  g.strokeStyle = "#10b981";
  g.lineWidth = 2.2;
  g.beginPath();
  g.moveTo(xOf(0), yOf(S[0].losM));
  g.lineTo(xOf(bIdx), yOf(S[bIdx].losM));
  g.stroke();

  if (!an.canSeeTarget && bIdx < S.length - 1) {
    g.save();
    g.strokeStyle = "#ef4444";
    g.lineWidth = 2;
    g.setLineDash([5, 4]);
    g.beginPath();
    g.moveTo(xOf(bIdx), yOf(S[bIdx].losM));
    g.lineTo(xOf(S.length - 1), yOf(S[S.length - 1].losM));
    g.stroke();
    g.restore();
  }

  // Highlight First Blocking Ridge
  if (!an.canSeeTarget && an.blockingPoint) {
    const bx = xOf(an.blockingPoint.i);
    const by = yOf(an.blockingPoint.apparentTerrainM);
    g.fillStyle = "#f59e0b";
    g.beginPath(); g.arc(bx, by, 4.5, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "#fff"; g.lineWidth = 1.5; g.stroke();
  }

  // Distance axis labels
  g.fillStyle = "#cbd5e1";
  g.font = "10px system-ui, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "top";
  for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
    const x = padL + frac * plotW;
    g.fillText(fmtDist(frac * an.distM), x, padT + plotH + 5);
  }

  // Hover Crosshair
  if (viewState.hoverIdx != null && S[viewState.hoverIdx]) {
    const hs = S[viewState.hoverIdx];
    const hx = xOf(hs.i);
    const hy = yOf(hs.apparentTerrainM);
    g.strokeStyle = "#38bdf8";
    g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(hx, padT); g.lineTo(hx, padT + plotH); g.stroke();
    g.fillStyle = "#38bdf8";
    g.beginPath(); g.arc(hx, hy, 4, 0, Math.PI * 2); g.fill();

    const clrTxt = hs.clearanceM >= 0 ? `Clear by +${fmtElev(hs.clearanceM)}` : `Blocked by ${fmtElev(-hs.clearanceM)}`;
    const tip = `${fmtDist(hs.distM)} · Ground ${fmtElev(hs.groundM)} · Curvature Bulge +${fmtElev(hs.bulgeM)} · ${clrTxt}`;
    g.font = "600 11px system-ui, sans-serif";
    const tw = g.measureText(tip).width + 14;
    const tx = Math.min(padL + plotW - tw, Math.max(padL, hx - tw / 2));
    g.fillStyle = "rgba(9, 13, 22, 0.9)";
    g.fillRect(tx, padT + 3, tw, 20);
    g.fillStyle = hs.clearanceM >= 0 ? "#38bdf8" : "#fca5a5";
    g.textAlign = "left";
    g.textBaseline = "middle";
    g.fillText(tip, tx + 7, padT + 13);
  }
}

// ---------- Search / History / Saved Places Picker Input ----------

function createSightlineEndpointPicker({ role, badge, badgeColor, current, picking, onSelect, onPickMap }) {
  const wrap = el("div.rt-section", { style: { paddingBottom: "8px" } });
  const input = el("input.rt-loc-input", {
    type: "search",
    placeholder: role === "observer"
      ? "Observer A (detected location, search, or click map)…"
      : "Target B (search any place, history, or click map)...",
    value: current?.label || "",
    autocomplete: "off",
    spellcheck: "false",
  });
  const suggest = el("div.rt-suggest", { hidden: true });
  let ctl = null;

  const populateQuickHistoryAndSaved = () => {
    suggest.innerHTML = "";
    const hist = historyList();
    const saved = allSavedPoints();

    if (role === "observer" && window.__atlasLocation?.lnglat) {
      const ll = window.__atlasLocation.lnglat;
      const lbl = window.__atlasLocation.place ? `My Detected Location (${window.__atlasLocation.place})` : "My Detected Location";
      suggest.append(
        el("button.rt-opt", {
          type: "button",
          onmousedown: (e) => e.preventDefault(),
          onclick: () => {
            input.value = lbl;
            suggest.hidden = true;
            onSelect({ lnglat: [...ll], label: lbl, source: "gps" });
          },
        }, el("strong", "📡 " + lbl), el("small", "Live GPS / BeaconFix Position"))
      );
    }

    if (hist.length) {
      suggest.append(el("div", { style: { padding: "4px 10px", fontSize: "11px", fontWeight: "700", color: "var(--accent)", background: "var(--panel2)" } }, "🕘 Recent Search & Route History (Local Vault)"));
      for (const h of hist.slice(0, 10)) {
        if (!h.lnglat) continue;
        suggest.append(
          el("button.rt-opt", {
            type: "button",
            onmousedown: (e) => e.preventDefault(),
            onclick: () => {
              input.value = h.title;
              suggest.hidden = true;
              onSelect({ lnglat: [...h.lnglat], label: h.title, source: "history" });
            },
          }, el("div", h.title), h.sub ? el("small", h.sub) : null)
        );
      }
    }

    if (saved.length) {
      suggest.append(el("div", { style: { padding: "4px 10px", fontSize: "11px", fontWeight: "700", color: "#10b981", background: "var(--panel2)" } }, "🏡 Saved Places & Property Maps"));
      for (const sp of saved.slice(0, 10)) {
        suggest.append(
          el("button.rt-opt", {
            type: "button",
            onmousedown: (e) => e.preventDefault(),
            onclick: () => {
              input.value = sp.name;
              suggest.hidden = true;
              onSelect({ lnglat: [...sp.lnglat], label: sp.name, source: "saved" });
            },
          }, el("div", `${sp.kind === "property" ? "🏡" : "📍"} ${sp.name}`), sp.notes ? el("small", sp.notes) : null)
        );
      }
    }

    suggest.hidden = suggest.children.length === 0;
  };

  const runSearch = debounce(async (text) => {
    const q = text.trim();
    if (!q) {
      populateQuickHistoryAndSaved();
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

    // Filter local history & saved places matching query first!
    const ql = q.toLowerCase();
    const localMatches = [];
    for (const h of historyList()) {
      if (h.lnglat && (h.title + " " + (h.sub || "")).toLowerCase().includes(ql)) {
        localMatches.push({ title: `🕘 ${h.title}`, rawTitle: h.title, sub: h.sub || "From your history", lnglat: h.lnglat });
      }
    }
    for (const sp of allSavedPoints()) {
      if ((sp.name + " " + (sp.notes || "")).toLowerCase().includes(ql)) {
        localMatches.push({ title: `📍 ${sp.name}`, rawTitle: sp.name, sub: "From My Places / Properties", lnglat: sp.lnglat });
      }
    }

    ctl?.abort();
    ctl = new AbortController();
    const c = ctx.map.getCenter();
    try {
      const r = await api(`/api/search?q=${encodeURIComponent(q)}&lat=${c.lat.toFixed(4)}&lon=${c.lng.toFixed(4)}`, { signal: ctl.signal });
      suggest.innerHTML = "";
      const rows = [...localMatches];
      for (const a of (r.addresses || []).slice(0, 5)) {
        rows.push({ title: a.label || a.name, rawTitle: a.label || a.name, sub: [a.class || "Address", a.city, a.state].filter(Boolean).join(", "), lnglat: [a.lon, a.lat] });
      }
      for (const p of (r.places || []).slice(0, 6)) {
        rows.push({ title: p.name, rawTitle: p.name, sub: [p.class, p.county, p.state].filter(Boolean).join(", "), lnglat: [p.lon, p.lat] });
      }
      for (const item of rows.slice(0, 10)) {
        suggest.append(
          el("button.rt-opt", {
            type: "button",
            onmousedown: (e) => e.preventDefault(),
            onclick: () => {
              input.value = item.rawTitle;
              suggest.hidden = true;
              addHistoryItem({ title: item.rawTitle, sub: item.sub, lnglat: item.lnglat, kind: "place" });
              onSelect({ lnglat: item.lnglat, label: item.rawTitle });
            },
          }, el("div", item.title), el("small", item.sub))
        );
      }
      suggest.hidden = rows.length === 0;
    } catch {}
  }, 150);

  input.addEventListener("focus", () => {
    if (!input.value.trim() || input.value === current?.label) populateQuickHistoryAndSaved();
  });
  input.addEventListener("input", () => runSearch(input.value));
  input.addEventListener("blur", () => setTimeout(() => { suggest.hidden = true; }, 180));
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

  wrap.append(
    el("div.rt-loc-row",
      el("span.rt-badge", { style: { background: badgeColor } }, badge),
      el("div.rt-input-col", input, suggest),
      pickBtn,
    ),
  );
  return wrap;
}

// ---------- Right Panel UI ----------

function renderPanel() {
  if (!bodyEl || rightKey() !== "look-towards") return;
  bodyEl.innerHTML = "";
  bodyEl.classList.add("route-panel");

  if (!viewState.observer?.lnglat) {
    viewState.observer = defaultObserver();
  }

  // Pick mode banner
  if (viewState.pickMode) {
    bodyEl.append(
      el("div.rt-pick-banner",
        el("span", viewState.pickMode === "observer"
          ? "Click anywhere on the map to set Observer Location A."
          : "Click anywhere on the map to set Target Location B."),
        el("button.btn.small", {
          type: "button",
          onclick: () => {
            viewState.pickMode = null;
            ctx.map.getCanvas().style.cursor = "";
            renderPanel();
          },
        }, "Cancel"),
      ),
    );
  }

  // 1. Observer A & Target B Pickers
  bodyEl.append(
    createSightlineEndpointPicker({
      role: "observer",
      badge: "A",
      badgeColor: "#10b981",
      current: viewState.observer,
      picking: viewState.pickMode === "observer",
      onPickMap: () => {
        viewState.pickMode = viewState.pickMode === "observer" ? null : "observer";
        ctx.map.getCanvas().style.cursor = viewState.pickMode ? "crosshair" : "";
        renderPanel();
      },
      onSelect: (loc) => {
        viewState.observer = loc;
        analyzeSightline();
      },
    }),
    createSightlineEndpointPicker({
      role: "target",
      badge: "B",
      badgeColor: "#ef4444",
      current: viewState.target,
      picking: viewState.pickMode === "target",
      onPickMap: () => {
        viewState.pickMode = viewState.pickMode === "target" ? null : "target";
        ctx.map.getCanvas().style.cursor = viewState.pickMode ? "crosshair" : "";
        renderPanel();
      },
      onSelect: (loc) => {
        viewState.target = loc;
        analyzeSightline();
      },
    }),
  );

  // Quick helper bar: Use Detected Location, Swap A <-> B, Pick from History Chips
  const quickBar = el("div.rt-bar",
    el("button.btn.small", {
      type: "button",
      title: "Detect and use my live GPS / BeaconFix position as Observer A",
      onclick: async () => {
        const bf = await probeBeaconFix();
        if (bf) {
          viewState.observer = {
            lnglat: [bf.longitude, bf.latitude],
            label: `My Detected Location (${bf.place})`,
            source: "beaconfix",
          };
          analyzeSightline();
          return;
        }
        if (window.__atlasLocation?.lnglat) {
          viewState.observer = defaultObserver();
          analyzeSightline();
        } else {
          toast("Using current map center — click My Location (Shift+M) to enable GPS.");
        }
      },
    }, "📡 Use My Location (A)"),
    el("button.btn.small", {
      type: "button",
      onclick: () => {
        const tmp = viewState.observer;
        viewState.observer = viewState.target;
        viewState.target = tmp;
        analyzeSightline();
      },
    }, "⇅ Swap A ↔ B"),
    viewState.target ? el("button.btn.small", {
      type: "button",
      onclick: () => {
        stopSightlineFlight();
        viewState.target = null;
        viewState.analysis = null;
        drawSightlineMap();
        if (dockOpen() === "sightline") hideDock();
        renderPanel();
      },
    }, "Clear") : null,
  );
  bodyEl.append(quickBar);

  // Quick History & Saved Places Pills when Target B is not chosen yet (or for fast switching!)
  const hist = historyList().filter((h) => h.lnglat);
  const saved = allSavedPoints();
  if (hist.length || saved.length) {
    const chipsBox = el("div", { style: { margin: "4px 0 8px" } },
      el("small.muted", { style: { display: "block", marginBottom: "4px" } }, "Quick-pick Target (B) from your History or Saved Places:"),
    );
    const pillRow = el("div.rt-presets");
    for (const h of hist.slice(0, 6)) {
      pillRow.append(
        el("button.chip.small", {
          type: "button",
          "aria-pressed": viewState.target?.label === h.title ? "true" : "false",
          onclick: () => {
            viewState.target = { lnglat: [...h.lnglat], label: h.title, source: "history" };
            analyzeSightline();
          },
        }, `🕘 ${h.title}`),
      );
    }
    for (const sp of saved.slice(0, 5)) {
      pillRow.append(
        el("button.chip.small", {
          type: "button",
          "aria-pressed": viewState.target?.label === sp.name ? "true" : "false",
          onclick: () => {
            viewState.target = { lnglat: [...sp.lnglat], label: sp.name, source: "saved" };
            analyzeSightline();
          },
        }, `📍 ${sp.name}`),
      );
    }
    chipsBox.append(pillRow);
    bodyEl.append(chipsBox);
  }

  // 2. Observer Altitude & Atmospheric Refraction Controls
  const ctrlBox = el("div.rt-slider-wrap");
  const obsPresetSel = el("select.rt-select", {
    "aria-label": "Observer height preset",
    onchange: (e) => {
      viewState.observerHeightM = Number(e.target.value);
      analyzeSightline();
    },
  },
    ...OBSERVER_PRESETS.map((p) => el("option", { value: p.h, selected: Math.abs(viewState.observerHeightM - p.h) < 0.5 }, p.label)),
    !OBSERVER_PRESETS.some((p) => Math.abs(viewState.observerHeightM - p.h) < 0.5)
      ? el("option", { value: viewState.observerHeightM, selected: true }, `Custom Required Height (${fmtElev(viewState.observerHeightM)})`)
      : null,
  );

  const refSel = el("select.rt-select", {
    "aria-label": "Atmospheric refraction model",
    onchange: (e) => {
      const m = REFRACTION_MODES.find((x) => x.id === e.target.value) || REFRACTION_MODES[0];
      viewState.refractionId = m.id;
      viewState.kFactor = m.k;
      analyzeSightline();
    },
  },
    ...REFRACTION_MODES.map((m) => el("option", { value: m.id, selected: viewState.refractionId === m.id }, m.label)),
  );

  ctrlBox.append(
    el("label.stack", { style: { margin: "2px 0" } }, "Observer Height Above Ground at A", obsPresetSel),
    el("label.stack", { style: { margin: "2px 0" } }, "Earth Curvature & Atmospheric Refraction", refSel),
  );
  bodyEl.append(ctrlBox);

  if (viewState.loading) {
    bodyEl.append(el("p.empty", "Sampling 3DEP terrain & Earth curvature along Great Circle A → B…"));
    return;
  }

  if (!viewState.target?.lnglat || !viewState.analysis) {
    bodyEl.append(
      el("div.rt-empty-hint",
        el("p", el("strong", "Try to View From Here:"), " Pick any Target B above (search a place, pick from history, or click the map) to orient the 3D camera, test true line-of-sight over Earth's curvature, or fly the great-circle sightline."),
        el("div.actions",
          el("button.primary", {
            type: "button",
            onclick: () => {
              viewState.pickMode = "target";
              ctx.map.getCanvas().style.cursor = "crosshair";
              renderPanel();
            },
          }, "Click map to choose Target (B)"),
        ),
      ),
    );
    return;
  }

  const an = viewState.analysis;

  // 3. Multi-Permutation Mode Switcher Cards!
  bodyEl.append(el("h3", "Sightline, Drive & Flight Permutations"));
  const permGrid = el("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px" } });
  const permBtn = (id, title, sub, accentCol = "var(--accent)") => el("button.rt-card" + (viewState.mode === id ? ".selected" : ""), {
    type: "button",
    style: { textAlign: "left", padding: "8px 10px", borderLeftWidth: "4px", borderLeftColor: viewState.mode === id ? accentCol : "var(--line)" },
    onclick: () => {
      viewState.mode = id;
      renderPanel();
      applyActivePermutationCamera();
    },
  },
    el("strong", { style: { display: "block", fontSize: "12.5px" } }, title),
    el("small.muted", { style: { display: "block", fontSize: "11px", marginTop: "2px" } }, sub),
  );

  const primaryRoad = viewState.roadRoutes?.[viewState.selectedRoadIdx] || viewState.roadRoutes?.[0];
  const roadSub = primaryRoad
    ? `${fmtDist(primaryRoad.distance_m)} road · ${fmtDriveTime(primaryRoad.duration_s / 60)} drive`
    : "Follow road route like a car (adjust height on the fly)";

  permGrid.append(
    permBtn("look-ab", "🔭 Look Towards B", `3D camera at A facing ${fmtDeg(an.forwardAzimuthDeg, 1)} (${compassPoint(an.forwardAzimuthDeg)})`),
    permBtn("look-ba", "🔄 Look Back at A", `Reverse 3D view from B facing ${fmtDeg(an.backAzimuthDeg, 1)} (${compassPoint(an.backAzimuthDeg)})`),
    permBtn("raycast", "🌍 Attempt to View", "Sightline + road routes + Earth curvature"),
    permBtn("drive-route", "🚗 Drive This Route", roadSub, "#3b82f6"),
    permBtn("fly", "🛸 Fly Direct (Imagine)", `Straight ${fmtDist(an.distM)} great-circle flight`, "#a855f7"),
    permBtn("fly-real", "✈️ Fly For Real (Airports)", "Drive → Nearest Airport → Fly → Drive to B", "#10b981"),
  );
  bodyEl.append(permGrid);

  // 3b. Live On-the-Fly Follow Height Control Bar (works for Drive This Route, Fly Direct, and Fly For Real!)
  const heightToSlider = (h) => Math.round((Math.log(Math.max(1.5, h) / 1.5) / Math.log(12000 / 1.5)) * 1000);
  const sliderToHeight = (v) => 1.5 * Math.pow(12000 / 1.5, Number(v) / 1000);
  const followValBadge = el("strong", { style: { color: "#38bdf8", fontFamily: "var(--mono, monospace)" } }, fmtElev(simState.followHeightM));

  bodyEl.append(
    el("div.rt-slider-wrap", {
      style: {
        marginTop: "8px",
        padding: "8px 10px",
        borderRadius: "8px",
        background: "var(--panel2)",
        border: "1px solid var(--line)",
      },
    },
      el("div.row", { style: { justifyContent: "space-between", alignItems: "center", marginBottom: "4px" } },
        el("strong", { style: { fontSize: "12px" } }, "🎥 Camera Follow Height (Change On-the-Fly)"),
        followValBadge,
      ),
      el("div.row", { style: { gap: "6px", alignItems: "center" } },
        el("select.rt-select", {
          style: { flex: "1", fontSize: "11.5px" },
          onchange: (e) => {
            const p = FOLLOW_HEIGHT_PRESETS.find((x) => x.id === e.target.value);
            if (p) {
              simState.cameraPitch = p.pitch;
              setFollowHeightOnTheFly(p.h);
              followValBadge.textContent = fmtElev(simState.followHeightM);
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
            followValBadge.textContent = fmtElev(rounded);
          },
        }),
      ),
      el("div.row", { style: { justifyContent: "space-between", alignItems: "center", marginTop: "6px", fontSize: "11px" } },
        el("span.muted", "Adjusts car / drone / aircraft follow height in real time"),
        el("button.btn.small", {
          type: "button",
          onclick: () => {
            simState.streetViewOpen = !simState.streetViewOpen;
            if (!simState.active && primaryRoad) {
              startDriveSimulation(primaryRoad, viewState.observer.label || "A", viewState.target.label || "B");
            } else {
              setFollowHeightOnTheFly(simState.followHeightM);
            }
            renderPanel();
          },
        }, simState.streetViewOpen ? "🛣️ Hide Street View POV" : "🛣️ Open Street View POV Dock"),
      ),
    ),
  );

  // 3c. Simultaneous Road Routes & Travel Metrics vs. Straight Sightline Comparison!
  if (viewState.roadRoutes?.length) {
    const letters = ["A", "B", "C", "D"];
    const rBox = el("div", {
      style: {
        marginTop: "8px",
        padding: "10px 12px",
        borderRadius: "8px",
        background: "var(--panel2)",
        border: "1px solid var(--line)",
      },
    });
    const selRt = viewState.roadRoutes[viewState.selectedRoadIdx] || viewState.roadRoutes[0];
    const circRatio = selRt.distance_m / Math.max(1, an.distM);
    const avgMph = (selRt.distance_m / 1609.344) / Math.max(0.01, selRt.duration_s / 3600);

    rBox.append(
      el("div.row", { style: { justifyContent: "space-between", alignItems: "center", marginBottom: "6px" } },
        el("strong", { style: { fontSize: "12.5px" } }, `🛣️ Road Routes Shown on Map (${viewState.roadRoutes.length})`),
        el("label.rt-chk", { style: { fontSize: "11.5px" } },
          el("input", {
            type: "checkbox",
            checked: viewState.showRoadRoutesOnMap,
            onchange: (e) => {
              viewState.showRoadRoutesOnMap = e.target.checked;
              drawSightlineMap();
            },
          }),
          "Show road lines",
        ),
      ),
      el("div", {
        style: {
          display: "grid",
          gridTemplateColumns: "repeat(3, 1fr)",
          gap: "6px",
          marginBottom: "8px",
          padding: "6px 8px",
          borderRadius: "6px",
          background: "rgba(59, 130, 246, 0.1)",
          border: "1px solid rgba(59, 130, 246, 0.3)",
          fontSize: "11.5px",
        },
      },
        el("div", el("small.muted", { style: { display: "block" } }, "Straight Sightline"), el("strong", fmtDist(an.distM))),
        el("div", el("small.muted", { style: { display: "block" } }, "Road Distance"), el("strong", { style: { color: "#60a5fa" } }, `${fmtDist(selRt.distance_m)} (${circRatio.toFixed(2)}×)`)),
        el("div", el("small.muted", { style: { display: "block" } }, "Drive Time & Speed"), el("strong", { style: { color: "#10b981" } }, `${fmtDriveTime(selRt.duration_s / 60)} (${Math.round(avgMph)} mph)`)),
      ),
    );

    viewState.roadRoutes.forEach((rt, idx) => {
      const isSel = idx === viewState.selectedRoadIdx;
      const col = ROAD_ROUTE_COLORS[idx % ROAD_ROUTE_COLORS.length];
      rBox.append(
        el("div.rt-card" + (isSel ? ".selected" : ""), {
          style: { borderLeftColor: col, padding: "6px 8px", marginBottom: "4px" },
          onclick: () => {
            viewState.selectedRoadIdx = idx;
            drawSightlineMap();
            renderPanel();
          },
        },
          el("div.rt-card-head",
            el("span.rt-letter", { style: { background: col } }, letters[idx] || String(idx + 1)),
            el("div.rt-card-title",
              el("strong", rt.label || `Route ${letters[idx]}`),
              el("small", `via ${rt.via || "highway/local roads"}`),
            ),
            el("div.rt-card-metrics",
              el("strong.rt-dist", fmtDist(rt.distance_m)),
              el("span.rt-time", fmtDriveTime(rt.duration_s / 60)),
            ),
          ),
          el("div.rt-card-actions", { style: { marginTop: "5px" } },
            el("button.btn.small.primary", {
              type: "button",
              onclick: (e) => {
                e.stopPropagation();
                viewState.selectedRoadIdx = idx;
                viewState.mode = "drive-route";
                drawSightlineMap();
                startDriveSimulation(rt, viewState.observer.label || "A", viewState.target.label || "B");
                renderPanel();
              },
            }, "🚗 Drive This Route"),
            el("button.btn.small", {
              type: "button",
              onclick: (e) => {
                e.stopPropagation();
                import("./route.js").then((m) => m.routeTo(viewState.target.lnglat, viewState.target.label));
              },
            }, "Open in Route Planner"),
          ),
        ),
      );
    });
    bodyEl.append(rBox);
  }

  // 3d. "Fly For Real" Multi-Modal Airport-to-Airport Breakdown Card (when active or selected)
  if (viewState.mode === "fly-real" || simState.realFlight.depAirport) {
    const rf = simState.realFlight;
    const rfBox = el("div", {
      style: {
        marginTop: "8px",
        padding: "10px 12px",
        borderRadius: "8px",
        background: "color-mix(in srgb, #a855f7 12%, var(--panel2))",
        border: "1px solid rgba(168, 85, 247, 0.45)",
        fontSize: "12px",
      },
    });
    rfBox.append(el("strong", { style: { display: "block", fontSize: "13px", color: "#c084fc", marginBottom: "6px" } }, "✈️ Fly For Real: Multi-Modal Airport-to-Airport Itinerary"));
    if (rf.loading) {
      rfBox.append(el("p.muted", "Locating closest airports & computing ground + air routing…"));
    } else if (rf.error) {
      rfBox.append(el("p.err", rf.error));
    } else if (rf.depAirport && rf.arrAirport) {
      const depSel = el("select.rt-select", {
        style: { fontSize: "11.5px", marginBottom: "4px" },
        onchange: (e) => {
          const ap = rf.originAirports.find((x) => x.id === e.target.value);
          if (ap) planAndStartRealFlight(viewState.observer.lnglat, viewState.target.lnglat, viewState.observer.label, viewState.target.label, { depAirport: ap, arrAirport: rf.arrAirport });
        },
      },
        ...rf.originAirports.map((a) => el("option", { value: a.id, selected: a.id === rf.depAirport.id }, `🛫 ${a.name} (${a.state || ""}) — ${fmtDist(a.distance_m)} [${a.tier}]`)),
      );
      const arrSel = el("select.rt-select", {
        style: { fontSize: "11.5px", marginBottom: "6px" },
        onchange: (e) => {
          const ap = rf.destAirports.find((x) => x.id === e.target.value);
          if (ap) planAndStartRealFlight(viewState.observer.lnglat, viewState.target.lnglat, viewState.observer.label, viewState.target.label, { depAirport: rf.depAirport, arrAirport: ap });
        },
      },
        ...rf.destAirports.map((a) => el("option", { value: a.id, selected: a.id === rf.arrAirport.id }, `🛬 ${a.name} (${a.state || ""}) — ${fmtDist(a.distance_m)} [${a.tier}]`)),
      );

      const airDistM = haversine([rf.depAirport.lon, rf.depAirport.lat], [rf.arrAirport.lon, rf.arrAirport.lat]);
      const airDurMin = Math.max(25, Math.round((rf.totalDurationS - (rf.leg1Route?.duration_s || 0) - (rf.leg3Route?.duration_s || 0)) / 60));

      rfBox.append(
        el("label.stack", { style: { fontSize: "11px" } }, "Departure Airport (Near A):", depSel),
        el("label.stack", { style: { fontSize: "11px" } }, "Arrival Airport (Near B):", arrSel),
        el("div", { style: { display: "flex", flexDirection: "column", gap: "4px", marginTop: "6px", padding: "6px 8px", borderRadius: "6px", background: "rgba(0,0,0,0.22)" } },
          el("div", `🚗 `, el("strong", "Leg 1 (Drive to Airport): "), `${fmtDist(rf.leg1Route?.distance_m || 0)} · ${fmtDriveTime((rf.leg1Route?.duration_s || 0) / 60)}`),
          el("div", `✈️ `, el("strong", "Leg 2 (Air Flight): "), `${fmtDist(airDistM)} (${nf(airDistM / 1852, 0)} nmi) · ~${fmtDriveTime(airDurMin)}`),
          el("div", `🚗 `, el("strong", "Leg 3 (Airport to Target B): "), `${fmtDist(rf.leg3Route?.distance_m || 0)} · ${fmtDriveTime((rf.leg3Route?.duration_s || 0) / 60)}`),
          el("div", { style: { borderTop: "1px solid rgba(255,255,255,0.12)", paddingTop: "4px", marginTop: "2px", color: "#10b981", fontWeight: "700" } },
            `⏱️ Total Door-to-Door: ${fmtDriveTime(rf.totalDurationS / 60)}`,
            rf.driveOnlyDurationS > 0 ? ` (vs ${fmtDriveTime(rf.driveOnlyDurationS / 60)} driving all the way)` : "",
          ),
        ),
      );
    }
    bodyEl.append(rfBox);
  }

  // 4. "Attempt to View" Verdict Banner & Exact Required Tower/Altitude Solver!
  const verdictCard = el("div", {
    style: {
      padding: "10px 12px",
      borderRadius: "8px",
      marginTop: "6px",
      background: an.canSeeTarget
        ? "color-mix(in srgb, var(--ok) 15%, var(--panel2))"
        : "color-mix(in srgb, var(--warn) 15%, var(--panel2))",
      border: `1px solid ${an.canSeeTarget ? "var(--ok)" : "var(--warn)"}`,
      fontSize: "12.5px",
    },
  });

  if (an.canSeeTarget) {
    verdictCard.append(
      el("strong", { style: { color: "var(--ok)", display: "block", fontSize: "13.5px" } },
        "✅ Direct Line-of-Sight Achieved!",
      ),
      el("div", { style: { marginTop: "4px" } },
        `From ${viewState.observer.label} (at +${fmtElev(viewState.observerHeightM)} AGL), you have an unobstructed optical/radio sightline to ${viewState.target.label} ${fmtDist(an.distM)} away! Minimum clearance along the path is ${fmtElev(an.worstClearanceM)}.`,
      ),
    );
  } else {
    const blk = an.blockingPoint;
    verdictCard.append(
      el("strong", { style: { color: "var(--warn)", display: "block", fontSize: "13.5px" } },
        "⛰️ View Blocked by Terrain & Earth Curvature",
      ),
      el("div", { style: { marginTop: "4px" } },
        `Looking ${fmtDeg(an.forwardAzimuthDeg, 1)} (${compassPoint(an.forwardAzimuthDeg)}) toward ${viewState.target.label} (${fmtDist(an.distM)} away), your sightline hits a horizon ridge at `,
        el("strong", fmtDist(blk?.distM || 0)),
        ` (ground elevation ${fmtElev(blk?.groundM || 0)}). Beyond that point, Earth's curvature drops ${viewState.target.label} `,
        el("strong", fmtElev(an.totalCurvatureDropM)),
        ` below the local tangent plane.`,
      ),
      el("div", {
        style: {
          marginTop: "8px",
          padding: "7px 9px",
          borderRadius: "6px",
          background: "rgba(0,0,0,0.18)",
          fontSize: "12px",
        },
      },
        el("div", "🚀 ", el("strong", "What It Would Take to See It:")),
        el("div", { style: { marginTop: "3px" } },
          `• Ascend at A to `, el("strong", fmtElev(an.minRequiredObsAGLM)), ` above ground (${fmtElev(an.minRequiredObsAMSL)} AMSL)`,
        ),
        el("div",
          `• Or raise Target B by `, el("strong", fmtElev(an.minRequiredTgtAGLM)), ` above ground`,
        ),
      ),
      el("div.actions", { style: { marginTop: "8px", marginBottom: "0" } },
        blk ? el("button.btn.small", {
          type: "button",
          onclick: () => {
            setTerrain(true, { user: true });
            ctx.map.flyTo({
              center: blk.lnglat,
              zoom: 13.5,
              bearing: an.forwardAzimuthDeg,
              pitch: 74,
              duration: 1500,
            });
            toast(`Flying to First Blocking Ridge (${fmtDist(blk.distM)} from A, elev ${fmtElev(blk.groundM)})`);
          },
        }, "⛰️ Fly to Blocking Ridge") : null,
        el("button.btn.small.primary", {
          type: "button",
          onclick: () => {
            viewState.observerHeightM = Math.ceil(an.minRequiredObsAGLM + 5);
            viewState.mode = "look-ab";
            analyzeSightline();
            toast(`Elevated observer at A to ${fmtElev(viewState.observerHeightM)} to clear Earth curvature & ridges!`);
          },
        }, `🚀 Elevate A to ${fmtElev(an.minRequiredObsAGLM + 5)} to See B!`),
      ),
    );
  }
  bodyEl.append(verdictCard);

  // 5. Geodesic, Curvature & Celestial Telemetry Table
  const kv = el("div.kv", { style: { marginTop: "10px" } });
  const row = (k, v) => kv.append(el("span", k), el("span", v));
  row("Great-circle distance", `${fmtDist(an.distM)} (${nf(an.distM / 1609.344, 2)} mi · ${nf(an.distM / 1000, 2)} km · ${nf(an.distM / 1852, 2)} nmi)`);
  row("Forward bearing (A → B)", `${fmtDeg(an.forwardAzimuthDeg, 2)} (${compassPoint(an.forwardAzimuthDeg)})`);
  row("Reverse bearing (B → A)", `${fmtDeg(an.backAzimuthDeg, 2)} (${compassPoint(an.backAzimuthDeg)})`);
  row("Observer A elevation", `${fmtElev(an.groundAM)} ground (+${fmtElev(viewState.observerHeightM)} eye = ${fmtElev(an.obsAltAMSL)} AMSL)`);
  row("Target B elevation", `${fmtElev(an.groundBM)} ground (Δ ${an.elevDiffM >= 0 ? "+" : ""}${fmtElev(an.elevDiffM)} vs A)`);
  row("Midpoint Earth bulge", `${fmtElev(an.midBulgeM)} (at ${fmtDist(an.distM / 2)})`);
  row("Total curvature drop", `${fmtElev(an.totalCurvatureDropM)} (with k = ${nf(viewState.kFactor, 2)})`);
  row("Sightline vertical angle", `${fmtDeg(an.targetAngleDeg, 2)} (${an.targetAngleDeg >= 0 ? "upward" : "below horizontal"})`);
  row("Smooth-Earth horizon", `${fmtDist(an.horizonDistM)} from Observer A`);
  if (an.highestSample) {
    row("Highest point on path", `${fmtElev(an.highestSample.groundM)} at ${fmtDist(an.highestSample.distM)} from A`);
  }
  if (an.sunNow) {
    const sunDiff = Math.abs(((an.sunNow.azimuth_deg - an.forwardAzimuthDeg + 540) % 360) - 180);
    row("Sun alignment now", `Az ${fmtDeg(an.sunNow.azimuth_deg, 1)} (${compassPoint(an.sunNow.azimuth_deg)}), El ${fmtDeg(an.sunNow.elevation_deg, 1)} (${fmtDeg(sunDiff, 0)} off sightline)`);
  }
  bodyEl.append(el("h3", "Sightline Geodesic & Curvature Telemetry"), kv);

  // 6. Save / Combine with 360° Horizon / Radio Path / Save Sightline to Vault
  bodyEl.append(
    el("div.actions",
      el("button.btn.small", {
        type: "button",
        onclick: () => import("./horizon.js").then((hz) => hz.open(viewState.observer.lnglat)),
      }, "🌄 360° Horizon at A"),
      el("button.btn.small", {
        type: "button",
        onclick: () => import("./rfpath.js").then((rf) => rf.start(viewState.observer.lnglat, viewState.target.lnglat)),
      }, "📡 RF Fresnel Profile A→B"),
      el("button.btn.small", {
        type: "button",
        onclick: () => {
          const name = `Sightline: ${viewState.observer.label} → ${viewState.target.label}`;
          addShape("path", an.arcCoords, name, {
            notes: `Distance: ${fmtDist(an.distM)} | Bearing: ${fmtDeg(an.forwardAzimuthDeg, 1)} (${compassPoint(an.forwardAzimuthDeg)}) | Curvature bulge: ${fmtElev(an.midBulgeM)}`,
          });
          toast("Sightline saved to your encrypted My Places vault!");
        },
      }, "💾 Save Sightline to Vault"),
    ),
  );
}

// ---------- Public Entry Points ----------

export function openPanel() {
  bodyEl = openRight({
    key: "look-towards",
    title: "🔭 Try to View From Here",
    snap: "half",
    render: (b) => {
      bodyEl = b;
      renderPanel();
    },
    onClose: (reason) => {
      stopSightlineFlight();
      if (reason !== "replaced") {
        viewState.pickMode = null;
        if (ctx.map) ctx.map.getCanvas().style.cursor = "";
        if (dockOpen() === "sightline") hideDock();
      }
    },
  });
  renderPanel();
}

export async function openFromObserver(obsLngLat, obsLabel) {
  if (obsLngLat) {
    const lbl = obsLabel || (await resolveLabel(obsLngLat));
    viewState.observer = { lnglat: [obsLngLat[0], obsLngLat[1]], label: lbl };
  } else if (!viewState.observer?.lnglat) {
    viewState.observer = defaultObserver();
  }
  openPanel();
  if (viewState.target?.lnglat) {
    await analyzeSightline();
  } else {
    // Highlight recent history items in the panel when available.
    renderPanel();
  }
}

export async function lookTowardsTarget(targetLngLat, targetLabel, opts = {}) {
  if (!viewState.observer?.lnglat || opts.useDetectedObserver) {
    viewState.observer = defaultObserver();
  }
  const lbl = targetLabel || (await resolveLabel(targetLngLat));
  viewState.target = { lnglat: [targetLngLat[0], targetLngLat[1]], label: lbl };
  addHistoryItem({ title: lbl, sub: "Sightline target", lnglat: targetLngLat, kind: "sightline" });
  if (opts.mode) viewState.mode = opts.mode;
  else viewState.mode = "look-ab";
  openPanel();
  await analyzeSightline();
}

export function handleMapClick(e) {
  if (!viewState.pickMode || rightKey() !== "look-towards") return false;
  const ll = [e.lngLat.lng, e.lngLat.lat];
  const mode = viewState.pickMode;
  viewState.pickMode = null;
  ctx.map.getCanvas().style.cursor = "";
  resolveLabel(ll).then((lbl) => {
    if (mode === "observer") {
      viewState.observer = { lnglat: ll, label: lbl };
    } else {
      viewState.target = { lnglat: ll, label: lbl };
      addHistoryItem({ title: lbl, sub: "Picked on map", lnglat: ll, kind: "sightline" });
    }
    analyzeSightline();
  });
  return true;
}

export function install() {
  if (installed) return;
  installed = true;
  afterStyle((map) => drawSightlineMap(map), 74);
  on("resize", () => { if (dockOpen() === "sightline") drawSightlineChart(); });
  onSimUpdate(() => {
    if (rightKey() === "look-towards" && (viewState.mode === "fly-real" || simState.realFlight.loading)) {
      renderPanel();
    }
  });
}

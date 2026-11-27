// My location: first press flies to the dot with an accuracy circle; second
// press follows the position with a heading cone; third press stops.
// Automatically queries local BeaconFix (`http://127.0.0.1:47822/api/v1/location`)
// or the Atlas `spectranode.position` layer so Starlink/desktop users never get
// stuck with coarse or Texas/Kansas IP geolocation.

import { state, ctx, set, on } from "../core/state.js";
import { el, circle, destination, $ } from "../core/util.js";
import { toast } from "./toast.js";
import { flyTo } from "../map/nav.js";
import { afterStyle } from "../map/map.js";
import { poiLayer } from "../core/catalog.js";
import { api } from "../core/api.js";

let watch = null, bfTimer = null, mode = 0, last = null, flown = false; // 0 off, 1 shown, 2 following
const RV_LAYERS = ["spectranode.position", "spectranode.station", "spectranode.rv"];
const BEACONFIX_URLS = [
  "http://127.0.0.1:47822/api/v1/location",
  "http://localhost:47822/api/v1/location",
];

function draw() {
  const map = ctx.map;
  const fc = { type: "FeatureCollection", features: [] };
  if (last) {
    const p = [last.longitude, last.latitude];
    fc.features.push({ type: "Feature", properties: { k: "acc" }, geometry: { type: "Polygon", coordinates: [circle(p, Math.max(5, last.accuracy || 20), 64)] } });
    if (mode === 2 && last.heading != null && !isNaN(last.heading)) {
      const h = last.heading, r = Math.max(60, (last.accuracy || 20) * 2);
      fc.features.push({ type: "Feature", properties: { k: "cone" }, geometry: { type: "Polygon", coordinates: [[p, destination(p, h - 25, r), destination(p, h, r * 1.1), destination(p, h + 25, r), p]] } });
    }
    fc.features.push({ type: "Feature", properties: { k: "dot" }, geometry: { type: "Point", coordinates: p } });
  }
  if (!map.getSource("a-loc")) {
    map.addSource("a-loc", { type: "geojson", data: fc });
    map.addLayer({ id: "a-loc-acc", type: "fill", source: "a-loc", filter: ["==", ["get", "k"], "acc"], paint: { "fill-color": "#1f62c4", "fill-opacity": 0.14 } }, "a-tools");
    map.addLayer({ id: "a-loc-cone", type: "fill", source: "a-loc", filter: ["==", ["get", "k"], "cone"], paint: { "fill-color": "#1f62c4", "fill-opacity": 0.35 } }, "a-tools");
    map.addLayer({ id: "a-loc-dot", type: "circle", source: "a-loc", filter: ["==", ["get", "k"], "dot"], paint: { "circle-radius": 7, "circle-color": "#1f62c4", "circle-stroke-color": "#fff", "circle-stroke-width": 3 } }, "a-tools");
  } else map.getSource("a-loc").setData(fc);
  window.__atlasLocation = last ? { lnglat: [last.longitude, last.latitude], accuracy: last.accuracy, place: last.place, source: last.source, mode } : null;
  const b = $("#btnLocate");
  if (b) {
    b.setAttribute("aria-pressed", mode ? "true" : "false");
    const srcNote = last?.place ? ` — ${last.place} (±${Math.round(last.accuracy || 20)}m)` : "";
    b.title = mode === 2
      ? `Following your position${srcNote}. Press to stop (Shift+M)`
      : mode === 1
      ? `Press again to follow${srcNote} (Shift+M)`
      : `My location${srcNote} (Shift+M)`;
  }
}

function rvLayer() { return RV_LAYERS.map(poiLayer).find(Boolean) || null; }

// Probe local BeaconFix daemon (`127.0.0.1:47822/api/v1/location`) first, then
// fall back to the `spectranode.position` / `spectranode.station` POI layer on Atlas.
let bfDownUntil = 0;
export async function probeBeaconFix() {
  if (Date.now() >= bfDownUntil) {
    let found = false;
    for (const u of BEACONFIX_URLS) {
      try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 1400);
        const r = await fetch(u, { signal: ctl.signal, mode: "cors", cache: "no-store" });
        clearTimeout(t);
        if (r.ok) {
          const d = await r.json();
          if (d && d.valid && isFinite(d.lat) && isFinite(d.lon) && (Math.abs(d.lat) > 0.01 || Math.abs(d.lon) > 0.01)) {
            bfDownUntil = 0;
            return {
              latitude: Number(d.lat),
              longitude: Number(d.lon),
              accuracy: Number(d.accuracy) || 25,
              place: d.place || d.city || "BeaconFix",
              source: `beaconfix:${d.source || "wifi"}`,
            };
          }
          found = true;
        }
      } catch {}
    }
    // Remember an absent daemon so we stop logging ERR_CONNECTION_REFUSED on
    // every press / periodic re-probe, but still re-check occasionally.
    if (!found) bfDownUntil = Date.now() + 5 * 60 * 1000;
  }
  // Fallback: check if BeaconFix or SpectraNode pushed a live position feature to Atlas
  for (const lid of RV_LAYERS) {
    try {
      const fc = await api(`/api/poi/layers/${lid}/features?limit=1`);
      const f = fc?.features?.[0];
      if (f?.geometry?.coordinates?.length >= 2) {
        const [lon, lat] = f.geometry.coordinates;
        if (isFinite(lat) && isFinite(lon) && (Math.abs(lat) > 0.01 || Math.abs(lon) > 0.01)) {
          const p = f.properties || {};
          return {
            latitude: Number(lat),
            longitude: Number(lon),
            accuracy: Number(p.accuracy_m || p.accuracy) || 25,
            place: p.place || p.name || "BeaconFix / RV",
            source: p.source || lid,
          };
        }
      }
    } catch {}
  }
  return null;
}

export async function useRV() {
  const fix = await probeBeaconFix();
  if (!fix) {
    toast("BeaconFix / RV position is not available right now.");
    return false;
  }
  last = fix;
  mode = Math.max(mode, 1);
  draw();
  const zoom = Math.max(ctx.map.getZoom(), Math.min(17, Math.round(16 - Math.log2(Math.max(10, fix.accuracy) / 30))));
  flyTo({ center: [fix.longitude, fix.latitude], zoom });
  toast(`BeaconFix lock: ${fix.place} (±${Math.round(fix.accuracy)} m)`);
  return true;
}

function onPos(p) {
  const acc = p.coords.accuracy || 50000;
  // If browser geolocation returns a coarse IP-based fix (> 800 m accuracy, e.g.
  // Starlink POP or Windows IP fallback in Texas/Kansas) while we already have a
  // precise BeaconFix lock, keep the BeaconFix lock!
  if (last?.source && String(last.source).startsWith("beaconfix") && acc > (last.accuracy || 35) * 4 && acc > 500) {
    return;
  }
  last = {
    longitude: p.coords.longitude,
    latitude: p.coords.latitude,
    accuracy: p.coords.accuracy,
    heading: p.coords.heading,
    place: last?.place || "",
    source: "browser",
  };
  draw();
  const ll = [p.coords.longitude, p.coords.latitude];
  if (mode === 1 && !flown) {
    flown = true;
    const zoom = Math.max(ctx.map.getZoom(), Math.min(17, 16 - Math.log2(Math.max(10, p.coords.accuracy) / 30)));
    flyTo({ center: ll, zoom });
  } else if (mode === 2) {
    ctx.map.easeTo({ center: ll, bearing: p.coords.heading != null && !isNaN(p.coords.heading) ? p.coords.heading : ctx.map.getBearing(), duration: 600 });
  }
}

async function onErr(e) {
  // Before giving up on browser geolocation error, check BeaconFix / RV position
  const bf = await probeBeaconFix();
  if (bf) {
    onPos({ coords: bf });
    return;
  }
  stop();
  const rv = rvLayer();
  const msg = e.code === 1 ? "Location is blocked for this page. Allow it in the browser to see where you are." : "Your location could not be found right now.";
  if (rv) toast(msg, { action: { label: "Use BeaconFix / RV", fn: useRV }, ms: 8000 });
  else toast(msg);
}

function stop() {
  if (watch != null) navigator.geolocation.clearWatch(watch);
  if (bfTimer != null) clearInterval(bfTimer);
  watch = null; bfTimer = null; mode = 0;
  draw();
}

export async function press() {
  if (mode === 0) {
    mode = 1; flown = false;
    // 1. Check BeaconFix first so desktop / RV users get an immediate ±1-30m lock
    const bf = await probeBeaconFix();
    if (bf) {
      last = bf;
      flown = true;
      draw();
      const zoom = Math.max(ctx.map.getZoom(), Math.min(17, Math.round(16 - Math.log2(Math.max(10, bf.accuracy) / 30))));
      flyTo({ center: [bf.longitude, bf.latitude], zoom });
      toast(`BeaconFix: ${bf.place} (±${Math.round(bf.accuracy)} m)`);
      bfTimer = setInterval(async () => {
        const next = await probeBeaconFix();
        if (next && mode > 0) {
          last = next;
          draw();
          if (mode === 2) ctx.map.easeTo({ center: [next.longitude, next.latitude], duration: 600 });
        }
      }, 10000);
      return;
    }
    // 2. Otherwise use standard browser Geolocation API
    if (!navigator.geolocation) { onErr({ code: 2 }); return; }
    watch = navigator.geolocation.watchPosition(onPos, onErr, { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
  } else if (mode === 1) {
    mode = 2;
    if (last) ctx.map.easeTo({ center: [last.longitude, last.latitude] });
    toast("Following your position. Press again to stop.");
    draw();
  } else stop();
}

export function install({ hadBootCamera = false } = {}) {
  afterStyle(() => draw(), 75);
  let userMoved = false;
  ctx.map.on("dragstart", () => { userMoved = true; if (mode === 2) { mode = 1; draw(); } });
  ctx.map.on("zoomstart", () => { userMoved = true; });
  // Do not probe BeaconFix on boot: the local daemon is optional and, when
  // absent, the two fetch attempts log ERR_CONNECTION_REFUSED noise on every
  // page load. Location is resolved when the user presses My location.
}

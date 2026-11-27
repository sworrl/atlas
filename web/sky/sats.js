// Live satellites tracker and pass predictor (/api/sci/sats/*).
// Renders active satellites on the globe (sunlit vs eclipsed), plots orbital
// ground tracks on click, and computes terrain-masked pass predictions with
// an interactive polar sky plot (azimuth/elevation + terrain horizon ring).

import { state, ctx, on, patch } from "../core/state.js";
import { sci } from "../core/api.js";
import { el, nf, throttle } from "../core/util.js";
import { fmtDeg, compassPoint } from "../core/units.js";
import { afterStyle } from "../map/map.js";
import { now } from "../time/clock.js";
import { fmtTime } from "../time/timeline.js";
import { explainBtn } from "../ui/explain.js";
import { openRight, closeRight, rightKey } from "../ui/panels.js";

const GROUP_LABELS = {
  stations: "Space Stations (ISS, Tiangong)",
  visual: "Brightest / Visual (100+)",
  amateur: "Amateur Radio (OSCAR / FM / Linear)",
  weather: "Weather Satellites",
  noaa: "NOAA Polar Orbiting",
  goes: "GOES Geostationary",
  "gps-ops": "GPS Operational Constellation",
  galileo: "Galileo Navigation",
  "glo-ops": "GLONASS Navigation",
  beidou: "BeiDou Navigation",
  science: "Space & Earth Science",
  resource: "Earth Resources / Landsat / Sentinel",
  cubesat: "CubeSats",
  geo: "Active Geostationary",
  starlink: "Starlink",
  oneweb: "OneWeb",
  active: "All Active Satellites",
};

let satsList = [];
let lastGroup = "";
let lastFetchT = 0;
let trackGeo = null;
let selectedSat = null;
let uiHost = null;

function splitAntimeridian(pts) {
  const lines = [];
  let cur = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (cur.length > 0) {
      const prev = cur[cur.length - 1];
      if (Math.abs(p[0] - prev[0]) > 180) {
        if (cur.length >= 2) lines.push(cur);
        cur = [];
      }
    }
    cur.push(p);
  }
  if (cur.length >= 2) lines.push(cur);
  return lines;
}

export async function refreshSats(force = false) {
  const map = ctx.map;
  if (!map) return;
  if (!state.sky.sats) {
    removeSatLayers(map);
    return;
  }
  const t = now();
  const group = state.sky.satGroup || "stations";
  if (!force && group === lastGroup && Math.abs(t - lastFetchT) < 10000 && satsList.length) {
    syncSatLayers(map);
    return;
  }
  lastGroup = group;
  lastFetchT = t;
  try {
    const r = await sci("sats/positions", { group, t: new Date(t).toISOString() }, { owner: "sats-pos" });
    satsList = r.satellites || [];
    syncSatLayers(map);
    if (uiHost?.isConnected) renderSatList();
  } catch (e) {
    console.warn("sats/positions", e);
  }
}

function removeSatLayers(map) {
  for (const id of ["a-sats-lbl", "a-sats-sel", "a-sats-pt", "a-sat-track-line", "a-sat-track- glow"]) {
    if (map.getLayer(id)) map.removeLayer(id);
  }
  if (map.getSource("a-sats")) map.removeSource("a-sats");
  if (map.getSource("a-sat-track")) map.removeSource("a-sat-track");
}

function syncSatLayers(map) {
  if (!state.sky.sats) {
    removeSatLayers(map);
    return;
  }
  const features = satsList.map((s) => ({
    type: "Feature",
    id: s.norad,
    properties: {
      norad: s.norad,
      name: s.name || `NORAD ${s.norad}`,
      alt_km: s.alt_km,
      sunlit: s.sunlit ? 1 : 0,
      age_d: s.tle_age_days,
      selected: state.sky.satNorad === s.norad ? 1 : 0,
    },
    geometry: { type: "Point", coordinates: [s.lon, s.lat] },
  }));
  const fc = { type: "FeatureCollection", features };
  if (map.getSource("a-sats")) {
    map.getSource("a-sats").setData(fc);
  } else {
    map.addSource("a-sats", { type: "geojson", data: fc });
    map.addLayer({
      id: "a-sats-pt",
      type: "circle",
      source: "a-sats",
      paint: {
        "circle-radius": ["case", ["==", ["get", "selected"], 1], 7, 4.5],
        "circle-color": ["case", ["==", ["get", "sunlit"], 1], "#ffd166", "#6ec1ff"],
        "circle-stroke-color": ["case", ["==", ["get", "selected"], 1], "#ffffff", "#0b132b"],
        "circle-stroke-width": ["case", ["==", ["get", "selected"], 1], 2.2, 1.2],
      },
    });
    map.addLayer({
      id: "a-sats-lbl",
      type: "symbol",
      source: "a-sats",
      layout: {
        "text-field": ["concat", ["get", "name"], "\n", ["to-string", ["round", ["get", "alt_km"]]], " km"],
        "text-font": ["Noto Sans Regular"],
        "text-size": 10.5,
        "text-offset": [0, 1.35],
        "text-optional": true,
      },
      paint: {
        "text-color": "#f4f6fb",
        "text-halo-color": "rgba(8, 12, 24, 0.9)",
        "text-halo-width": 1.3,
      },
    });
  }

  const trData = trackGeo || { type: "FeatureCollection", features: [] };
  if (map.getSource("a-sat-track")) {
    map.getSource("a-sat-track").setData(trData);
  } else {
    map.addSource("a-sat-track", { type: "geojson", data: trData });
    map.addLayer({
      id: "a-sat-track-line",
      type: "line",
      source: "a-sat-track",
      paint: {
        "line-color": ["case", ["==", ["get", "sunlit"], 1], "#ffd166", "#5aa9e6"],
        "line-width": 2.2,
        "line-opacity": 0.85,
        "line-dasharray": [2, 1.5],
      },
    }, "a-sats-pt");
  }
}

export async function selectSatellite(norad, fly = false) {
  patch("sky", { satNorad: norad });
  const sat = satsList.find((s) => s.norad === Number(norad));
  selectedSat = sat || { norad: Number(norad), name: `NORAD ${norad}` };
  if (fly && sat && ctx.map) {
    ctx.map.easeTo({ center: [sat.lon, sat.lat], duration: 700 });
  }
  syncSatLayers(ctx.map);
  try {
    const t = new Date(now()).toISOString();
    const r = await sci("sats/track", { group: state.sky.satGroup || "stations", norad, minutes: 110, step: 25, t }, { owner: "sat-track" });
    const tr = r.tracks?.[0];
    if (tr && tr.track?.length) {
      const pts = tr.track.map((p) => [p.lon, p.lat]);
      const segs = splitAntimeridian(pts);
      trackGeo = {
        type: "FeatureCollection",
        features: segs.map((coords) => ({
          type: "Feature",
          properties: { norad: tr.norad, name: tr.name, sunlit: 1 },
          geometry: { type: "LineString", coordinates: coords },
        })),
      };
      syncSatLayers(ctx.map);
    }
  } catch (e) {
    console.warn("sat track", e);
  }
  openSatInspector(selectedSat);
}

function drawPolarPassPlot(canvas, passes, horizon) {
  const W = 240, H = 240, dpr = devicePixelRatio || 1;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  canvas.style.width = W + "px";
  canvas.style.height = H + "px";
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);

  const cx = W / 2, cy = H / 2, R = 96;
  const polar = (azDeg, elDeg) => {
    const r = R * (1 - Math.max(0, Math.min(90, elDeg)) / 90);
    const a = (azDeg - 90) * Math.PI / 180;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };

  // Background sky disc
  g.fillStyle = "rgba(10, 16, 34, 0.85)";
  g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill();

  // Terrain horizon mask ring if present
  const elDegs = horizon?.el_deg || horizon?.ElDeg;
  if (Array.isArray(elDegs) && elDegs.length > 0) {
    const step = horizon.step_deg || horizon.StepDeg || (360 / elDegs.length);
    g.fillStyle = "rgba(95, 70, 45, 0.48)";
    g.strokeStyle = "rgba(215, 165, 95, 0.75)";
    g.lineWidth = 1.2;
    g.beginPath();
    for (let i = 0; i <= elDegs.length; i++) {
      const az = (i % elDegs.length) * step;
      const [x, y] = polar(az, 0);
      i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
    }
    for (let i = elDegs.length; i >= 0; i--) {
      const idx = i % elDegs.length;
      const az = idx * step;
      const elv = Math.max(0, elDegs[idx]);
      const [x, y] = polar(az, elv);
      g.lineTo(x, y);
    }
    g.closePath();
    g.fill();
    g.stroke();
  }

  // Elevation circles (0°, 30°, 60°) and cardinal spokes
  g.strokeStyle = "rgba(160, 185, 225, 0.24)";
  g.lineWidth = 1;
  for (const elv of [0, 30, 60]) {
    g.beginPath();
    g.arc(cx, cy, R * (1 - elv / 90), 0, Math.PI * 2);
    g.stroke();
  }
  for (const az of [0, 90, 180, 270]) {
    const [x, y] = polar(az, 0);
    g.beginPath(); g.moveTo(cx, cy); g.lineTo(x, y); g.stroke();
  }

  // Labels N E S W
  g.fillStyle = "#b8c7e0";
  g.font = "600 11px system-ui, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText("N", cx, cy - R - 11);
  g.fillText("E", cx + R + 11, cy);
  g.fillText("S", cx, cy + R + 11);
  g.fillText("W", cx - R - 11, cy);

  // Pass arcs
  const colors = ["#ffd166", "#06d6a0", "#4cc9f0", "#f72585", "#b5179e"];
  passes.slice(0, 5).forEach((item, idx) => {
    const col = colors[idx % colors.length];
    const arc = item.arc || [];
    const p = item.pass;
    g.strokeStyle = col;
    g.lineWidth = idx === 0 ? 2.4 : 1.6;
    if (arc.length >= 2) {
      g.beginPath();
      arc.forEach(([az, elv], i) => {
        const [x, y] = polar(az, elv);
        i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
      });
      g.stroke();
      const [sx, sy] = polar(arc[0][0], arc[0][1]);
      g.fillStyle = col;
      g.beginPath(); g.arc(sx, sy, 3, 0, Math.PI * 2); g.fill();
    } else if (p) {
      const [ax, ay] = polar(p.aos_az_deg || 0, 2);
      const [lx, ly] = polar(p.los_az_deg || 180, 2);
      const midAz = ((p.aos_az_deg || 0) + (p.los_az_deg || 180)) / 2;
      const [mx, my] = polar(midAz, p.max_el_deg || 30);
      g.beginPath();
      g.moveTo(ax, ay);
      g.quadraticCurveTo(mx, my, lx, ly);
      g.stroke();
    }
  });
}

function openSatInspector(sat) {
  const c = ctx.map.getCenter();
  openRight({
    title: sat.name || `Satellite ${sat.norad}`,
    key: `sat:${sat.norad}`,
    onClose: () => {
      patch("sky", { satNorad: null });
      trackGeo = null;
      if (ctx.map) syncSatLayers(ctx.map);
    },
    render: async (body) => {
      const live = satsList.find((s) => s.norad === sat.norad) || sat;
      const kv = el("div.kv",
        el("span", "NORAD ID"), el("span.mono", String(live.norad)),
        el("span", "Sub-satellite"), el("span.mono", live.lat != null ? `${nf(live.lat, 3)}°, ${nf(live.lon, 3)}°` : "—"),
        el("span", "Altitude"), el("span", live.alt_km != null ? `${nf(live.alt_km, 1)} km (${nf(live.alt_km * 0.621371, 1)} mi)` : "—"),
        el("span", "Illumination"), el("span", live.sunlit ? "Sunlit (visible in dark sky)" : "In Earth's shadow"),
        el("span", "TLE epoch age"), el("span", live.tle_age_days != null ? `${nf(live.tle_age_days, 1)} days` : "—"),
        el("span", "Propagator"), el("span", "SGP4 / SDP4 ", explainBtn("sgp4")),
      );
      const plotWrap = el("div.sat-polar-wrap", { style: { display: "flex", flexDirection: "column", alignItems: "center", margin: "10px 0" } });
      const cv = el("canvas.sat-polar");
      plotWrap.append(cv, el("small.muted", `Sky dome pass tracks over map centre (${nf(c.lat, 2)}°, ${nf(c.lng, 2)}°)`));

      const passSection = el("div.card-sec", el("h4", "Upcoming Terrain-Masked Passes (24 h) ", explainBtn("horizon")));
      const passList = el("div.sat-pass-list", el("p.muted", "Computing SGP4 passes & 3DEP terrain horizon mask…"));
      passSection.append(passList);

      body.append(
        kv,
        el("div.btn-row",
          el("button.btn", { type: "button", onclick: () => { const cur = satsList.find((s) => s.norad === sat.norad); if (cur) ctx.map.flyTo({ center: [cur.lon, cur.lat], zoom: Math.max(ctx.map.getZoom(), 4) }); } }, "Center on satellite"),
          el("button.btn", { type: "button", onclick: () => selectSatellite(sat.norad, false) }, "Refresh track & passes"),
        ),
        plotWrap,
        passSection,
      );

      try {
        const r = await sci("sats/passes", {
          group: state.sky.satGroup || "stations",
          norad: sat.norad,
          lat: c.lat.toFixed(4),
          lon: c.lng.toFixed(4),
          hours: 24,
          t: new Date(now()).toISOString(),
        }, { owner: "sat-passes" });
        const passes = r.passes || [];
        drawPolarPassPlot(cv, passes, r.horizon);
        passList.innerHTML = "";
        if (!passes.length) {
          passList.append(el("p.muted", "No passes above the terrain horizon in the next 24 hours."));
          return;
        }
        const tbl = el("table.t-compact",
          el("thead", el("tr", el("th", "AOS (Rise)"), el("th", "Max El"), el("th", "Az"), el("th", "Dur"), el("th", "Ridge Cut"))),
          el("tbody", ...passes.slice(0, 12).map((item) => {
            const p = item.pass;
            const aos = Date.parse(p.aos), los = Date.parse(p.los);
            const durMin = Math.max(0.1, (los - aos) / 60000);
            const cutS = Math.round(p.terrain_lost_s || 0);
            return el("tr",
              el("td", fmtTime(aos)),
              el("td.mono", fmtDeg(p.max_el_deg, 1)),
              el("td", `${compassPoint(p.aos_az_deg)}→${compassPoint(p.los_az_deg)}`),
              el("td.mono", `${nf(durMin, 1)}m`),
              el("td.mono", cutS > 0 ? `−${cutS}s` : "clear"),
            );
          })),
        );
        passList.append(tbl);
      } catch (e) {
        passList.innerHTML = "";
        passList.append(el("p.err", e.message || "Pass prediction failed"));
      }
    },
  });
}

let listContainer = null;
let filterText = "";

function renderSatList() {
  if (!listContainer) return;
  listContainer.innerHTML = "";
  if (!state.sky.sats) {
    listContainer.append(el("p.muted", "Enable Live Satellites above to plot SGP4 positions on the globe and predict passes."));
    return;
  }
  const q = filterText.trim().toLowerCase();
  const filtered = satsList.filter((s) => !q || (s.name || "").toLowerCase().includes(q) || String(s.norad).includes(q));
  listContainer.append(
    el("div.row", { style: { justifyContent: "space-between", marginBottom: "6px" } },
      el("small.muted", `${satsList.length} tracked (${satsList.filter((s) => s.sunlit).length} sunlit)`),
      el("button.link", { type: "button", onclick: () => computeGroupPasses() }, "All passes here (12h)"),
    ),
  );
  const ul = el("div.sat-list", { style: { maxHeight: "210px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "3px" } });
  for (const s of filtered.slice(0, 80)) {
    const active = state.sky.satNorad === s.norad;
    ul.append(
      el("button.sat-row", {
        type: "button",
        class: active ? "active" : "",
        style: {
          display: "flex", justifyContent: "space-between", alignItems: "center",
          padding: "5px 8px", borderRadius: "6px", border: "1px solid var(--border, rgba(255,255,255,0.1))",
          background: active ? "rgba(76, 201, 240, 0.18)" : "rgba(255,255,255,0.03)",
          color: "inherit", cursor: "pointer", textAlign: "left", fontSize: "12px",
        },
        onclick: () => selectSatellite(s.norad, true),
      },
      el("span",
        el("span", { style: { display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", marginRight: "6px", background: s.sunlit ? "#ffd166" : "#6ec1ff" } }),
        el("strong", s.name || `NORAD ${s.norad}`),
      ),
      el("span.mono.muted", `${Math.round(s.alt_km)} km`),
      ),
    );
  }
  listContainer.append(ul);
}

async function computeGroupPasses() {
  const c = ctx.map.getCenter();
  const norads = satsList.slice(0, 25).map((s) => s.norad).join(",");
  if (!norads) return;
  openRight({
    title: `Passes: ${GROUP_LABELS[state.sky.satGroup] || state.sky.satGroup}`,
    key: `sat-group-passes:${state.sky.satGroup}`,
    render: async (body) => {
      body.append(el("p.muted", `Computing terrain-masked passes over ${nf(c.lat, 3)}°, ${nf(c.lng, 3)}° for next 12 hours…`));
      try {
        const r = await sci("sats/passes", {
          group: state.sky.satGroup || "stations",
          norad: norads,
          lat: c.lat.toFixed(4),
          lon: c.lng.toFixed(4),
          hours: 12,
          t: new Date(now()).toISOString(),
        });
        body.innerHTML = "";
        const cv = el("canvas.sat-polar");
        const wrap = el("div", { style: { display: "flex", flexDirection: "column", alignItems: "center", marginBottom: "10px" } }, cv);
        body.append(wrap);
        drawPolarPassPlot(cv, r.passes || [], r.horizon);
        if (!r.passes?.length) {
          body.append(el("p.muted", "No passes above terrain mask in the next 12 hours."));
          return;
        }
        body.append(el("table.t-compact",
          el("thead", el("tr", el("th", "Satellite"), el("th", "AOS"), el("th", "Max El"), el("th", "Az"))),
          el("tbody", ...r.passes.slice(0, 25).map((it) => el("tr", {
            style: { cursor: "pointer" },
            onclick: () => selectSatellite(it.norad, true),
          },
          el("td", it.name || String(it.norad)),
          el("td", fmtTime(Date.parse(it.pass.aos))),
          el("td.mono", fmtDeg(it.pass.max_el_deg, 1)),
          el("td", `${compassPoint(it.pass.aos_az_deg)}→${compassPoint(it.pass.los_az_deg)}`),
          ))),
        ));
      } catch (e) {
        body.innerHTML = "";
        body.append(el("p.err", e.message));
      }
    },
  });
}

export function buildSatSection() {
  const sec = el("div.card-sec.sats-sec");
  uiHost = sec;
  const groupSel = el("select", {
    "aria-label": "Satellite group",
    onchange: (e) => {
      patch("sky", { satGroup: e.target.value, sats: true });
      refreshSats(true);
    },
  }, ...Object.entries(GROUP_LABELS).map(([k, v]) => el("option", { value: k, selected: (state.sky.satGroup || "stations") === k }, v)));

  const searchIn = el("input", {
    type: "search",
    placeholder: "Filter satellite name or NORAD…",
    value: filterText,
    style: { width: "100%", marginTop: "6px", marginBottom: "6px" },
    oninput: (e) => {
      filterText = e.target.value;
      renderSatList();
    },
  });

  listContainer = el("div.sat-list-host");
  sec.append(
    el("h4", "Satellites & Pass Predictor ", explainBtn("sgp4")),
    el("label.row",
      el("input", {
        type: "checkbox",
        checked: !!state.sky.sats,
        onchange: (e) => {
          patch("sky", { sats: e.target.checked });
          refreshSats(true);
        },
      }),
      "Show live satellites on globe",
    ),
    el("div.row", { style: { gap: "6px", marginTop: "6px" } }, groupSel),
    searchIn,
    listContainer,
  );
  renderSatList();
  return sec;
}

export function installSats() {
  const map = ctx.map;
  afterStyle(() => syncSatLayers(map), 65);
  on("sky", () => refreshSats());
  on("clock", throttle(() => { if (state.sky.sats) refreshSats(); }, 2500));
  map.on("click", "a-sats-pt", (e) => {
    const f = e.features?.[0];
    if (!f) return;
    e.originalEvent._atlasHandled = true;
    selectSatellite(f.properties.norad, false);
  });
  map.on("mouseenter", "a-sats-pt", () => { map.getCanvas().style.cursor = "pointer"; });
  map.on("mouseleave", "a-sats-pt", () => { map.getCanvas().style.cursor = ""; });
  setInterval(() => {
    if (state.sky.sats && state.clock.live) refreshSats(true);
  }, 15000);
}

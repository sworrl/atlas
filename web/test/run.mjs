// atlas viewer acceptance tests (docs/viewer-spec.md section 5).
//   node web/test/run.mjs [--base URL] [--only M1,M5] [--out DIR] [--shots]
// Runs against a real atlas server (no mocks). Write tests use
// ATLAS_TEST_KEY from the environment and are skipped without it.

import { launch, sleep } from "./cdp.mjs";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const BASE = (arg("--base", "https://atlas.example.com/")).replace(/\/?$/, "/");
const ORIGIN = new URL(BASE).origin;
const ONLY = arg("--only", "") ? new Set(arg("--only").split(",")) : null;
const OUT = arg("--out", join(HERE, "out"));
const SHOTS = argv.includes("--shots");
const KEY = process.env.ATLAS_TEST_KEY || "";
mkdirSync(OUT, { recursive: true });

const tests = [];
const T = (id, name, fn, opts = {}) => tests.push({ id, name, fn, opts });
class Skip extends Error {}
const skip = (why) => { throw new Skip(why); };
const assert = (c, msg) => { if (!c) throw new Error(msg); };
const near = (a, b, tol, msg) => assert(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (tolerance ${tol})`);

async function api(path, opts = {}) {
  const r = await fetch(ORIGIN + path, { ...opts, headers: { ...(opts.headers || {}), ...(opts.key ? { "X-Atlas-Key": opts.key } : {}) } });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
}

const HOME = "#map=9/40.01500/-105.27050/0/0";
let browser;
async function page(hash = HOME, o = {}) {
  const p = await browser.newPage({ width: o.width || 1440, height: o.height || 900, ...o });
  if (o.key) await p.send("Network.setCookie", { name: "atlas_key", value: o.key, url: ORIGIN, secure: true, sameSite: "Strict" });
  else await p.send("Network.deleteCookies", { name: "atlas_key", url: ORIGIN }).catch(() => {});
  if (o.clearStorage !== false) await p.send("Storage.clearDataForOrigin", { origin: ORIGIN, storageTypes: "local_storage" }).catch(() => {});
  await p.goto(BASE + hash);
  await p.idle(15000);
  return p;
}
const M = (p, expr) => p.eval(expr);
const imp = (mod) => `import(new URL(${JSON.stringify(mod)}, location.href).href)`;

// ---------------- 4.1 globe, camera, terrain ----------------
T("M1", "Globe, flat toggle, whole Earth", async () => {
  const p = await page("#map=1/0/0/0/0");
  assert(await M(p, "atlas.map.getProjection().type") === "globe", "starts as globe");
  await p.key("g", { shift: true }); await sleep(300);
  assert(await M(p, "atlas.map.getProjection().type") === "mercator", "Shift+G flat");
  await p.key("g", { shift: true }); await sleep(300);
  await M(p, "atlas.map.jumpTo({zoom: 12, center: [-80, 40.015], bearing: 40, pitch: 30})");
  await sleep(300);
  await p.key("r");
  await p.waitFor("!atlas.map.isMoving() && atlas.map.getZoom() <= 2", 6000);
  near(await M(p, "atlas.map.getBearing()"), 0, 0.01, "bearing");
  near(await M(p, "atlas.map.getPitch()"), 0, 0.01, "pitch");
  return p;
});

T("M2", "Fly-to from search, interrupted by input, reduced motion jumps", async () => {
  const p = await page();
  const r = await api("/api/search?q=Seneca%20Rocks&lat=40.015&lon=-80");
  const target = r.places[0];
  await p.clickSel("#q"); await p.type("Seneca Rocks", 20);
  await p.waitFor("document.querySelectorAll('#suggest .opt').length > 0 && !document.getElementById('suggest').hidden", 5000);
  const idx = await M(p, `[...document.querySelectorAll('#suggest .opt')].findIndex(o => o.textContent.includes(${JSON.stringify(target.name)}))`);
  assert(idx >= 0, "result listed");
  await p.clickSel(`#suggest #opt${idx}`);
  const t0 = Date.now();
  await p.waitFor("atlas.map.isMoving()", 500, 10).catch(() => {});
  await p.waitFor("!atlas.map.isMoving()", 6500);
  assert(Date.now() - t0 <= 6500, "flight under 6 s");
  const c = await M(p, "atlas.map.getCenter().toArray()");
  near(c[0], target.lon, 0.001, "lon"); near(c[1], target.lat, 0.001, "lat");
  // a wheel event during a flight stops it
  await M(p, "atlas.map.flyTo({center: [-100, 40], zoom: 5, duration: 5000})");
  await sleep(300);
  await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 700, y: 450, deltaX: 0, deltaY: -100 });
  await sleep(400);
  const c2 = await M(p, "atlas.map.getCenter().toArray()");
  assert(Math.abs(c2[0] + 100) > 1, "flight interrupted before reaching the target");
  await p.close();
  const q = await page(HOME, { reducedMotion: true });
  await q.clickSel("#q"); await q.type("Seneca Rocks", 20);
  await q.waitFor("document.querySelectorAll('#suggest .opt').length > 0", 5000);
  const i2 = await M(q, `[...document.querySelectorAll('#suggest .opt')].findIndex(o => o.textContent.includes(${JSON.stringify(target.name)}))`);
  await q.clickSel(`#suggest #opt${i2}`);
  const t1 = Date.now();
  await q.waitFor(`Math.abs(atlas.map.getCenter().lng - (${target.lon})) < 0.001`, 1000, 5);
  const dt = Date.now() - t1;
  assert(dt < 300, `reduced motion move took ${dt} ms (CDP round trips included)`);
  return q;
});

T("M3", "Keyboard navigation", async () => {
  const p = await page();
  const lon0 = await M(p, "atlas.map.getCenter().lng");
  await p.key("ArrowRight"); await sleep(100); await p.waitFor("!atlas.map.isMoving()", 3000);
  assert(await M(p, "atlas.map.getCenter().lng") > lon0, "ArrowRight pans east");
  await p.key("ArrowLeft", { shift: true }); await sleep(100); await p.waitFor("!atlas.map.isMoving()", 3000);
  assert(Math.abs(await M(p, "atlas.map.getBearing()")) > 1, "Shift+Left rotates");
  await p.key("ArrowUp", { shift: true }); await sleep(100); await p.waitFor("!atlas.map.isMoving()", 3000);
  assert(await M(p, "atlas.map.getPitch()") > 1, "Shift+Up tilts");
  await p.key("n"); await sleep(100); await p.waitFor("!atlas.map.isMoving()", 3000);
  near(await M(p, "atlas.map.getBearing()"), 0, 0.01, "N north up");
  await p.key("u"); await sleep(100); await p.waitFor("!atlas.map.isMoving()", 3000);
  near(await M(p, "atlas.map.getPitch()"), 0, 0.01, "U top-down");
  const c0 = await M(p, "atlas.map.getCenter().toArray()");
  await p.clickSel("#q"); await p.type("nrum", 10); await p.key("ArrowLeft"); await sleep(300);
  const c1 = await M(p, "atlas.map.getCenter().toArray()");
  assert(c0[0] === c1[0] && c0[1] === c1[1], "typing in search does not move the map");
  return p;
});

T("M4", "Compass and control stack", async () => {
  const p = await page();
  await M(p, "atlas.map.setBearing(90)");
  await p.clickSel("#compass");
  await p.waitFor("Math.abs(atlas.map.getBearing()) < 0.01", 1000);
  const bad = await M(p, `[...document.querySelectorAll('#controls button')].filter(b => !/\\(.+\\)/.test(b.title)).map(b => b.id || b.ariaLabel)`);
  assert(!bad.length, "buttons without a shortcut in the title: " + bad.join(", "));
  return p;
});

T("M5", "3D terrain and exaggeration", async () => {
  const p = await page("#map=12/40.015/-105.2705/0/0");
  await p.clickSel("#btn3d");
  await p.waitFor("atlas.map.getTerrain() && atlas.map.getTerrain().source", 2000);
  await p.key("l"); await p.waitFor("document.getElementById('exag')", 3000);
  await M(p, "(()=>{const e=document.getElementById('exag'); e.value=2.5; e.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await sleep(500);
  near(await M(p, "atlas.map.getTerrain().exaggeration"), 2.5, 1e-9, "exaggeration");
  await p.waitFor("location.hash.includes('x=2.5')", 2000);
  await p.close();
  const q = await page("#map=10/40.015/-105.2705/0/0");
  assert(!(await M(q, "!!atlas.map.getTerrain()")), "terrain starts off");
  await M(q, "atlas.map.easeTo({pitch: 30, duration: 200})");
  await q.waitFor("!!atlas.map.getTerrain()", 3000);
  return q;
});

T("M6", "Hillshade lit by the real sun", async () => {
  const p = await page("#map=10/40.015/-105.2705/0/0");
  const set = async (h) => {
    const t = await M(p, `(()=>{ const d = new Date(); d.setHours(${h},0,0,0); return d.getTime(); })()`);
    await M(p, `atlas.modules.clock.setClock(${t})`);
    await p.waitFor(`window.__atlasSun && window.__atlasSun.t === ${t}`, 5000);
    await sleep(300);
    const dir = await M(p, "atlas.map.getPaintProperty('a-hillshade','hillshade-illumination-direction')");
    const c = await M(p, "atlas.map.getCenter().toArray()");
    const s = await api(`/api/sci/sun?lat=${c[1]}&lon=${c[0]}&t=${new Date(t).toISOString()}`);
    return { dir: Array.isArray(dir) ? dir[0] : dir, az: s.sun.azimuth_deg };
  };
  const a = await set(12), b = await set(18);
  assert(Math.abs(a.dir - b.dir) > 5, "direction changes between noon and 18:00");
  near(a.dir, a.az, 1, "noon direction vs sun azimuth"); near(b.dir, b.az, 1, "18:00 direction vs sun azimuth");
  return p;
});

// ---------------- 4.2 basemaps and layers ----------------
T("M7", "Basemap gallery", async () => {
  const p = await page(HOME + "&o=radar");
  await p.key("b");
  await p.waitFor("document.querySelectorAll('.gallery button').length > 0", 3000);
  await p.waitFor("[...document.querySelectorAll('.gallery img')].every(i => i.complete && i.naturalWidth > 0)", 15000).catch(() => {});
  const themes = (await api("/api/layers")).themes.map((t) => "style:" + t.id);
  const cards = await M(p, "[...document.querySelectorAll('.gallery button')].map(b => b.dataset.basemap)");
  for (const t of themes) assert(cards.filter((c) => c === t).length === 1, "one card for " + t);
  const broken = await M(p, "[...document.querySelectorAll('.gallery img')].filter(i => !(i.naturalWidth > 0)).map(i => i.src.slice(0, 80))");
  assert(!broken.length, "thumbnails not loaded: " + broken.join(", "));
  const t0 = Date.now();
  await p.clickSel('.gallery button[data-basemap="esri-clarity"]');
  await p.waitFor("atlas.map.getStyle().metadata && atlas.map.getStyle().metadata['atlas:basemap'] === 'esri-clarity' && atlas.map.getLayer('a-ovl')", 1500);
  assert(Date.now() - t0 < 1500, "style changed within 1.5 s");
  await p.waitFor("!!atlas.map.getLayer('a-r-radar')", 3000);
  return p;
});

T("M8", "Basemap chip swaps", async () => {
  const p = await page(HOME + "&b=style:light");
  await p.clickSel("#basechip .main"); await sleep(800);
  const mid = await M(p, "atlas.state.basemap");
  assert(mid !== "style:light", "first click switched");
  await p.clickSel("#basechip .main"); await sleep(800);
  assert(await M(p, "atlas.state.basemap") === "style:light", "second click returns");
  return p;
});

T("M9", "Labels on imagery", async () => {
  const p = await page(HOME + "&b=esri-clarity&o=radar");
  await p.key("b"); await p.waitFor("document.querySelector('[data-label=roads]')", 3000);
  await p.clickSel("[data-label=roads]"); await p.clickSel("[data-label=places]");
  await p.waitFor("atlas.map.getLayer('a-r-esri-places') && atlas.map.getLayer('a-r-esri-transportation')", 3000);
  const ids = await M(p, "atlas.map.getStyle().layers.map(l => l.id)");
  const i = (x) => ids.indexOf(x);
  assert(i("a-r-esri-places") > i("base") && i("a-r-esri-transportation") > i("base"), "above the basemap");
  assert(i("a-r-esri-places") < i("a-r-radar") && i("a-r-esri-transportation") < i("a-r-radar"), "below operational overlays");
  return p;
});

T("M10", "Layer list: order, opacity, filter", async () => {
  const p = await page(HOME + "&o=radar,usgs-hydro");
  await p.key("l"); await p.waitFor("document.querySelector('.stack li[data-id=\"usgs-hydro\"]')", 3000);
  // hydro is second (below radar); drag it above radar
  await M(p, `(()=>{ const src = document.querySelector('.stack li[data-id="usgs-hydro"]'), dst = document.querySelector('.stack li[data-id="radar"]');
    const dt = new DataTransfer(); src.dispatchEvent(new DragEvent('dragstart', {dataTransfer: dt, bubbles: true}));
    dst.dispatchEvent(new DragEvent('dragover', {dataTransfer: dt, bubbles: true, cancelable: true})); dst.dispatchEvent(new DragEvent('drop', {dataTransfer: dt, bubbles: true, cancelable: true})); })()`);
  await sleep(500);
  assert((await M(p, "atlas.state.overlays.map(o=>o.id)"))[0] === "usgs-hydro", "hydro on top of the list");
  const ids = await M(p, "atlas.map.getStyle().layers.map(l => l.id)");
  assert(ids.indexOf("a-r-usgs-hydro") > ids.indexOf("a-r-radar~b"), "map order matches the list");
  await M(p, `(()=>{ const e = document.querySelector('.stack li[data-id="radar"] input[type=range]'); e.value = 40; e.dispatchEvent(new Event('input', {bubbles:true})); })()`);
  await sleep(400);
  const op = await M(p, "['a-r-radar','a-r-radar~b'].map(id => atlas.map.getPaintProperty(id,'raster-opacity'))");
  assert(op.includes(0.4), "raster-opacity 0.4: " + op);
  await p.waitFor("location.hash.includes('radar@40')", 2000);
  await M(p, "(()=>{ const f = document.querySelector('input[aria-label=\"Filter layers\"]'); f.value = 'flood'; f.dispatchEvent(new Event('input')); })()");
  const vis = await M(p, "[...document.querySelectorAll('.cat-row')].filter(r => !r.hidden && r.offsetParent).map(r => r.dataset.text)");
  assert(vis.length > 0 && vis.every((t) => t.includes("flood")), "filter rows: " + vis.join(" | "));
  return p;
});

T("M11", "Out-of-range layers", async () => {
  const p = await page("#map=5/40.015/-105.2705/0/0");
  await p.key("l"); await p.waitFor("document.querySelector('.cat-row[data-id=\"faa-vfr-sectional\"]')", 3000);
  const r = await M(p, "(()=>{ const r = document.querySelector('.cat-row[data-id=\"faa-vfr-sectional\"]'); return [r.classList.contains('out-of-range'), r.textContent]; })()");
  assert(r[0], "row has out-of-range class");
  assert(r[1].includes("Shows from zoom 8"), "hint text: " + r[1]);
  await p.clickSel('.cat-row[data-id="faa-vfr-sectional"] .oor-hint');
  await p.waitFor("!atlas.map.isMoving() && atlas.map.getZoom() >= 8", 4000);
  return p;
});

T("M12", "Layer info sheet", async () => {
  const p = await page();
  const l = (await api("/api/layers")).raster.find((x) => x.id === "faa-vfr-sectional");
  await M(p, `${imp("ui/layer-list.js")}.then(m => m.openInfo('faa-vfr-sectional'))`);
  await p.waitFor("document.querySelector('#rightBody .kv.info')", 3000);
  const txt = await M(p, "document.getElementById('rightBody').textContent");
  assert(txt.includes(l.attribution), "attribution");
  assert(txt.includes(l.license), "licence");
  const exp = await M(p, `new Date(Date.parse(${JSON.stringify(l.freshness.cycle_next)} + "T09:01:00Z")).toLocaleDateString(undefined, {month:"short", day:"numeric", year:"numeric"})`);
  assert(txt.includes(exp), "expiry date from cycle_next: " + exp);
  return p;
});

T("M13", "Legend", async () => {
  const p = await page(HOME + "&o=radar,poi:wandermage.campgrounds");
  await p.key("l", { shift: true });
  await p.waitFor("document.querySelector('[data-legend=radar] .ramp')", 3000);
  assert((await M(p, "document.querySelector('[data-legend=radar]').textContent")).includes("dBZ"), "dBZ ramp");
  assert(await M(p, "!!document.querySelector('[data-legend=\"poi:wandermage.campgrounds\"]')"), "POI legend");
  await M(p, "atlas.modules.layers.removeOverlay('radar')");
  await sleep(300);
  assert(!(await M(p, "!!document.querySelector('[data-legend=radar]')")), "radar legend removed");
  return p;
});

T("M14", "POI clusters, labelled icons, live updates", async () => {
  const p = await page("#map=6/40.015/-105.2705/0/0&o=poi:wandermage.campgrounds");
  await p.waitFor("atlas.map.getSource('a-p-wandermage.campgrounds') && atlas.map.isSourceLoaded('a-p-wandermage.campgrounds')", 10000);
  await p.idle();
  await sleep(800);
  const cl = await M(p, "atlas.map.queryRenderedFeatures({layers: ['a-p-wandermage.campgrounds-cl']}).filter(f => f.properties.point_count).length");
  assert(cl > 0, "cluster bubbles rendered");
  await M(p, "atlas.map.jumpTo({center: [-104.80646, 40.10395], zoom: 14})");
  await p.idle(); await sleep(1500);
  const lab = await M(p, "atlas.map.queryRenderedFeatures({layers: ['a-p-wandermage.campgrounds-pt']}).map(f => f.properties.name)");
  assert(lab.length > 0, "icons at z14");
  if (!KEY) return { page: p, note: "SSE upsert part skipped: no ATLAS_TEST_KEY" };
  const lid = "myplaces.atlas-test-live";
  await api(`/api/poi/layers/${lid}`, { method: "PUT", key: KEY, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "atlas test live", kind: "live", ttl_s: 600, visibility: "lan" }) });
  const put = (name) => api(`/api/poi/layers/${lid}/features`, { method: "PUT", key: KEY, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", id: "t1", geometry: { type: "Point", coordinates: [-104.806, 40.104] }, properties: { name } }] }) });
  try {
    await put("before");
    await M(p, "atlas.modules.layers.addOverlay('poi:myplaces.atlas-test-live')");
    await sleep(200);
    await M(p, `atlas.modules.layers.addOverlay('poi:${lid}')`).catch(() => {});
    await p.waitFor(`(atlas.ctx.catalog.poi.some(l => l.id === '${lid}'))`, 5000).catch(async () => { await M(p, "atlas.ctx.catalog && 0"); });
    await M(p, `${imp("core/catalog.js")}.then(m => m.loadPoiLayers())`);
    await M(p, `atlas.modules.layers.removeOverlay('poi:${lid}'); atlas.modules.layers.addOverlay('poi:${lid}')`);
    await p.waitFor(`atlas.modules.poi.getFeature('${lid}','t1')?.properties?.name === 'before'`, 6000);
    const cam = await M(p, "atlas.map.getCenter().toArray()");
    const t0 = Date.now();
    await put("after");
    await p.waitFor(`atlas.modules.poi.getFeature('${lid}','t1')?.properties?.name === 'after'`, 2000);
    const dt = Date.now() - t0;
    const cam2 = await M(p, "atlas.map.getCenter().toArray()");
    assert(cam[0] === cam2[0] && cam[1] === cam2[1], "camera did not move");
    return { page: p, note: `SSE update applied in ${dt} ms` };
  } finally { await api(`/api/poi/layers/${lid}`, { method: "DELETE", key: KEY }).catch(() => {}); }
});

T("M15", "Category chips", async () => {
  const p = await page("#map=9/40.015/-105.2705/0/0");
  if (!(await M(p, "!!document.querySelector('.chip[data-layer=\"wandermage.campgrounds\"]')"))) skip("no campgrounds layer");
  await p.clickSel('.chip[data-layer="wandermage.campgrounds"]');
  await p.waitFor("document.querySelectorAll('.results .row-btn').length > 0", 8000);
  const d = await M(p, "[...document.querySelectorAll('.results .row-btn')].map(b => +b.dataset.dist)");
  assert(d.length <= 50, "at most 50 rows");
  assert(d.every((x, i) => !i || x >= d[i - 1]), "sorted by distance");
  await M(p, "atlas.map.panBy([0, 0])");
  await M(p, "(()=>{ const c = atlas.map.getCenter(); atlas.map.jumpTo({center: [c.lng + 0.25, c.lat]}); })()");
  await p.waitFor("document.querySelector('.search-area') && !document.querySelector('.search-area').hidden", 3000);
  return p;
});

T("M16", "Preset 1: Weather now", async () => {
  const p = await page();
  await p.key("1");
  await p.waitFor("atlas.state.basemap === 'esri-clarity'", 3000);
  const ids = await M(p, "atlas.state.overlays.map(o => o.id)");
  assert(ids.includes("goes-east-geocolor") && ids.includes("radar"), "goes and radar on: " + ids);
  await p.waitFor("!document.getElementById('dock').hidden && document.querySelector('.dock-pane[data-tab=timeline]:not([hidden])')", 4000);
  return p;
});

T("M17", "Aviation chart mode and cycle", async () => {
  const p = await page("#map=9/40.015/-105.2705/0/0");
  await M(p, "atlas.modules.modes.openAviation()");
  await p.waitFor("atlas.map.getLayer('a-r-faa-vfr-sectional')", 5000);
  await p.idle();
  const st = await M(p, "fetch('/tiles/faa-vfr-sectional/9/141/194.png').then(r => r.status)");
  assert(st === 200, "sectional tile 200, got " + st);
  const pill = await M(p, "document.querySelector('[data-cycle]')?.textContent || ''");
  assert(/Valid until .*\d{4}/.test(pill), "cycle pill: " + pill);
  await M(p, "atlas.modules.modes.testHooks.cycleNext = '2020-01-02'; atlas.modules.modes.openAviation()");
  await p.waitFor("document.querySelector('.cycle-warning')", 3000);
  await M(p, "atlas.modules.modes.testHooks.cycleNext = null");
  return p;
});

T("M18", "NOAA alerts", async () => {
  const fc = await api("/api/poi/layers/noaa.alerts/features?limit=50");
  const f = (fc.features || []).find((x) => x.geometry && /Polygon/.test(x.geometry.type));
  if (!f) skip("no active NOAA alerts with a polygon right now");
  const ring = f.geometry.type === "Polygon" ? f.geometry.coordinates[0] : f.geometry.coordinates[0][0];
  const c = [ring.reduce((a, p) => a + p[0], 0) / ring.length, ring.reduce((a, p) => a + p[1], 0) / ring.length];
  const p = await page(`#map=9/${c[1]}/${c[0]}/0/0&o=poi:noaa.alerts`);
  await p.waitFor("atlas.modules.poi.features('noaa.alerts').length > 0", 8000);
  await p.idle(); await sleep(500);
  await p.click(720, (900 - 26) / 2);
  await p.waitFor("document.getElementById('rightBody').textContent.includes('Expires')", 4000).catch(async () => {
    await M(p, `atlas.modules.card.select('poi:noaa.alerts:' + ${JSON.stringify(String(f.id))})`);
    await p.waitFor("document.getElementById('rightBody').textContent.includes('Expires')", 4000);
  });
  const txt = await M(p, "document.getElementById('rightTitle').textContent + ' ' + document.getElementById('rightBody').textContent");
  assert(txt.includes(f.properties.event || "") || txt.includes(f.properties.headline || "x"), "headline or event shown");
  const ban = await M(p, "document.querySelector('.banner[data-id=alert]')?.textContent || ''");
  return { page: p, note: ban ? "banner: " + ban.slice(0, 80) : "no banner (view centre outside the polygon)" };
});

T("M19", "Swipe and spyglass compare", async () => {
  const p = await page("#map=12/40.015/-105.2705/0/0");
  await p.key("c");
  await p.waitFor("!document.getElementById('cmpmap').hidden && window.__atlasCompare", 3000);
  const r = await M(p, "document.getElementById('mapwrap').getBoundingClientRect().toJSON()");
  const bar = await M(p, "document.getElementById('cmpbar').getBoundingClientRect().toJSON()");
  await p.drag(bar.x + bar.width / 2, r.y + r.height / 2, r.x + r.width * 0.3, r.y + r.height / 2, 8);
  const clip = await M(p, "document.getElementById('cmpmap').style.clipPath");
  assert(/inset\(0px 0px 0px 3\d(\.\d+)?%\)|inset\(0 0 0 3\d/.test(clip), "clip near 30%: " + clip);
  await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, modifiers: 8 });
  await sleep(200);
  assert((await M(p, "document.getElementById('cmpmap').style.clipPath")).startsWith("circle"), "lens with Shift");
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
  await p.waitFor("location.hash.includes('cmp=')", 2000);
  return p;
});

// ---------------- 4.3 time ----------------
T("M20", "One clock drives frames and the terminator", async () => {
  const p = await page("#map=5/40.015/-105.2705/0/0&o=radar&sun=1");
  const fr = await api("/api/frames/radar");
  await p.waitFor("atlas.modules.clock.frames.radar && atlas.modules.clock.frames.radar.list.length", 5000);
  const list = await M(p, "atlas.modules.clock.frames.radar.list");
  const target = list[list.length - 11];
  const t = await M(p, `atlas.modules.clock.frames.radar.times[${list.length - 11}]`);
  await M(p, `atlas.modules.clock.setClock(${t})`);
  await p.waitFor(`atlas.modules.layers.curFrame.radar === '${target}'`, 3000);
  await p.waitFor(`(()=>{ const s = ['a-r-radar','a-r-radar~b'].map(i => atlas.map.getSource(i)); return s.some(x => x && x.tiles[0].includes('@${target}/')); })()`, 3000);
  await p.waitFor(`window.__atlasTerminator && Math.abs(Date.parse(window.__atlasTerminator.time) - ${t}) < 61000`, 5000);
  const ours = await M(p, "window.__atlasTerminator.features.length");
  const srv = await api(`/api/sci/terminator?t=${new Date(t).toISOString()}`);
  assert(ours === srv.features.length, "terminator feature count");
  assert(fr.frames.includes(target), "frame from the server list");
  return p;
});

T("M21", "Timeline", async () => {
  const p = await page("#map=5/40.015/-105.2705/0/0&o=radar");
  await p.waitFor("document.querySelectorAll('.tl-track .tick:not(.l2)').length > 0", 6000);
  const n = await M(p, "document.querySelectorAll('.tl-track .tick:not(.l2)').length");
  const fr = await api("/api/frames/radar");
  near(n, fr.frames.length, 1, "tick count vs frames");
  await p.click(10, 10); // focus away from inputs
  await p.key(" ");
  await p.waitFor("atlas.state.clock.playing && atlas.state.clock.buffering >= 1", 8000);
  const i0 = await M(p, "atlas.modules.clock.frameIndexAt('radar')");
  await sleep(2000);
  const i1 = await M(p, "atlas.modules.clock.frameIndexAt('radar')");
  const adv = (i1 - i0 + 12) % 12 || (i1 !== i0 ? 12 : 0);
  assert(adv >= 3 || i1 < i0, `advanced ${i1 - i0} frames in 2 s`);
  await p.key(" ");
  await p.key("End");
  await p.waitFor("atlas.state.clock.live", 2000);
  await M(p, "atlas.modules.clock.setClock(Date.now() - 3600e3)");
  await p.clickSel(".tl button[title^='Show times in UTC']");
  const lbl = await M(p, "document.querySelector('.tl .when').textContent");
  if (!lbl.trim().endsWith("Z")) { await p.clickSel(".tl button[title^='Show times in UTC']"); }
  assert((await M(p, "document.querySelector('.tl .when').textContent")).trim().endsWith("Z"), "UTC labels end in Z");
  return p;
});

T("M22", "Preload then play a 12-frame radar loop", async () => {
  const p = await page("#map=6/40.015/-85/0/0&o=radar", { width: 1280, height: 826 });
  await p.waitFor("atlas.modules.clock.frames.radar", 5000);
  await M(p, `(()=>{ window.__shown = []; window.__adv = []; const { on } = atlas; })()`);
  await M(p, `import(new URL('core/state.js', location.href).href).then(s => { s.on('frameShown', d => window.__shown.push([performance.now(), d.frame])); s.on('clock', (_, why) => { if (why === 'play') window.__adv.push([performance.now(), atlas.state.clock.buffering]); }); })`);
  const req0 = await M(p, "atlas.ctx.protocol.stats.requested");
  const t0 = Date.now();
  await M(p, "atlas.modules.clock.play()");
  const pre = await M(p, "window.__atlasPreload");
  const preMs = Date.now() - t0;
  const advBuf = await M(p, "window.__adv.length ? window.__adv[0][1] : null");
  assert(advBuf === 1, "buffer full before the first advance: " + advBuf);
  const req1 = await M(p, "atlas.ctx.protocol.stats.requested");
  await sleep(7000);
  const req2 = await M(p, "atlas.ctx.protocol.stats.requested");
  await M(p, "atlas.modules.clock.pause()");
  const adv = await M(p, "window.__adv.map(a => a[0])");
  const iv = adv.slice(1).map((t, i) => t - adv[i]).filter((d) => d < 1200);
  const jitter = Math.max(...iv.map((d) => Math.abs(d - 500)));
  assert(req2 === req1, `no new tile requests during playback (${req2 - req1})`);
  assert(jitter < 50, "frame interval jitter " + jitter.toFixed(1) + " ms");
  return { page: p, note: `preload ${pre?.tiles} tiles in ${pre?.ms} ms (play() returned after ${preMs} ms), jitter ${jitter.toFixed(1)} ms`, metrics: { preloadMs: pre?.ms, preloadTiles: pre?.tiles, jitterMs: jitter } };
});

T("M23", "GIBS date picker", async () => {
  const p = await page("#map=4/40.015/-105.2705/0/0&o=gibs-viirs-truecolor");
  await p.waitFor("document.querySelector('.tl .gibs select')", 8000);
  const opts = await M(p, "[...document.querySelectorAll('.tl .gibs select option')].map(o => o.value)");
  const fr = await api("/api/frames/gibs-viirs-truecolor");
  assert(opts.length === fr.frames.length && fr.frames.every((f) => opts.includes(f)), "only held dates");
  const cur = await M(p, "atlas.modules.layers.curFrame['gibs-viirs-truecolor']");
  await p.clickSel(".tl .gibs button");
  await p.waitFor(`atlas.modules.layers.curFrame['gibs-viirs-truecolor'] !== '${cur}'`, 3000);
  const now = await M(p, "atlas.modules.layers.curFrame['gibs-viirs-truecolor']");
  assert(fr.frames.indexOf(now) === fr.frames.indexOf(cur) + 1, `previous day: ${cur} -> ${now}`);
  return p;
});

// ---------------- 4.4 search and places ----------------
T("M24", "Search suggestions", async () => {
  const p = await page();
  await p.clickSel("#q");
  await p.waitFor("!document.getElementById('suggest').hidden || true", 500);
  const n0 = (await M(p, "performance.getEntriesByType('resource').filter(e => e.name.includes('/api/search')).length"));
  await p.type("Seneca", 30);
  await p.waitFor("document.querySelectorAll('#suggest .grp').length > 0", 5000);
  const n1 = await M(p, "performance.getEntriesByType('resource').filter(e => e.name.includes('/api/search')).length");
  assert(n1 - n0 <= 2, "debounced: " + (n1 - n0) + " requests");
  const groups = await M(p, "[...document.querySelectorAll('#suggest .grp')].map(g => g.textContent)");
  assert(groups.includes("Places"), "grouped: " + groups);
  const lat = await M(p, "window.__atlasSearchMs");
  await p.key("ArrowDown"); await p.key("Enter");
  await p.waitFor("!atlas.map.isMoving() && document.getElementById('rightTitle').textContent.length > 0 && atlas.state.sel", 8000);
  const sel = await M(p, "atlas.state.sel");
  assert(sel.startsWith("gnis:") || sel.startsWith("poi:"), "card for the result: " + sel);
  await M(p, "document.getElementById('q').value=''; document.getElementById('q').blur()");
  await p.clickSel("#q");
  await p.waitFor("document.querySelector('#suggest .grp')?.textContent === 'Recent'", 2000);
  return { page: p, note: `server+render ${Math.round(lat)} ms`, metrics: { searchMs: lat } };
});

T("M25", "Coordinate input in every format", async () => {
  const p = await page();
  const cases = [
    ["37.42, -122.08", [37.42, -122.08]],
    [`37°25'12"N 122°4'48"W`, [37.42, -122.08]],
    ["37 25.2 N 122 4.8 W", [37.42, -122.08]],
    ["10S 580000 4141000", [37.412343, -122.095987]],
    ["10SEG8000041000", [37.412343, -122.095987]],
    ["CM87wk", [37.4375, -122.125]],
  ];
  for (const [s, [lat, lon]] of cases) {
    await M(p, "document.getElementById('q').value = ''");
    await p.clickSel("#q"); await p.type(s, 5);
    await sleep(250); await p.key("Enter");
    await p.waitFor("!atlas.map.isMoving()", 7000); await sleep(200);
    const c = await M(p, "atlas.map.getCenter().toArray()");
    const dy = (c[1] - lat) * 111320, dx = (c[0] - lon) * 111320 * Math.cos(lat * Math.PI / 180);
    assert(Math.hypot(dx, dy) < 50, `${s}: ${Math.hypot(dx, dy).toFixed(1)} m off`);
    await p.key("Escape"); await p.key("Escape");
  }
  const worst = await M(p, `${imp("core/coords.js")}.then(c => { let w = {}; for (let i = 0; i < 1000; i++) { const lat = -79 + Math.random()*162, lon = -180 + Math.random()*360;
    for (const f of ["dd","ddm","dms","utm","mgrs"]) { const r = c.parse(c.format(lat, lon, f)); const d = Math.hypot((r.lnglat[1]-lat)*111320, (r.lnglat[0]-lon)*111320*Math.cos(lat*Math.PI/180)); w[f] = Math.max(w[f]||0, d); } } return w; })`);
  for (const [f, d] of Object.entries(worst)) assert(d <= 1, `${f} round trip ${d.toFixed(3)} m`);
  return { page: p, note: "round trip worst (m): " + Object.entries(worst).map(([k, v]) => `${k} ${v.toFixed(3)}`).join(", ") };
});

T("M26", "POI place card", async () => {
  const p = await page("#map=14/40.10395/-104.80646/0/0&o=poi:wandermage.campgrounds");
  await p.waitFor("atlas.modules.poi.getFeature('wandermage.campgrounds','wm190958')", 8000);
  await M(p, "atlas.modules.card.select('poi:wandermage.campgrounds:wm190958')");
  await p.waitFor("document.querySelector('#rightBody [data-elev]')", 5000);
  const f = await M(p, "atlas.modules.poi.getFeature('wandermage.campgrounds','wm190958').properties");
  for (const k of Object.keys(f).filter((k) => !k.startsWith("_"))) assert(await M(p, `!!document.querySelector('#rightBody [data-prop="${k}"], #rightBody .props')`), "property " + k);
  const missing = await M(p, `${JSON.stringify(Object.keys(f).filter((k) => !k.startsWith("_") && f[k] !== "" && f[k] != null))}.filter(k => !document.querySelector('#rightBody .props').textContent.includes(k))`);
  assert(!missing.length, "properties missing: " + missing);
  const elevTxt = await M(p, "document.querySelector('#rightBody [data-elev]').textContent");
  assert(/ft|m/.test(elevTxt), "elevation with units: " + elevTxt);
  await p.clickSel("#rightBody [data-act=copy-coords]");
  const clip = await M(p, "navigator.clipboard.readText().catch(e => 'ERR ' + e.message)");
  assert(/39\.\d+,\s*-79\.\d+/.test(clip), "clipboard has coordinates: " + clip);
  const href = await M(p, "document.querySelector('#rightBody a[data-act=source]')?.href || ''");
  assert(href === `https://www.openstreetmap.org/${f.osm_type}/${f.osm_id}`, "source link: " + href);
  return p;
});

T("M27", "Right-click and long-press menu", async () => {
  const p = await page("#map=11/40.015/-105.2705/0/0");
  const items = ["coords", "whatshere", "measure", "profile", "rfpath", "viewshed", "placemark", "offline", "centre", "sky"];
  const check = { measure: "atlas.modules.draw.active()?.coords?.length === 1", profile: "atlas.modules.draw.active()?.coords?.length === 1", rfpath: "atlas.modules.draw.active()?.coords?.length === 1",
    viewshed: "atlas.modules.draw.active()?.coords?.length === 1", whatshere: "(atlas.state.sel||'').startsWith('pt:')", offline: "atlas.modules.draw.active()?.coords?.length === 2",
    placemark: "document.getElementById('rightTitle').textContent === 'Edit place'", centre: "true", sky: "document.querySelector('.sky-readout')", coords: "true" };
  for (const act of items) {
    await p.click(820, 420, { button: "right" });
    await p.waitFor("!document.getElementById('ctxmenu').hidden", 2000);
    const shown = await M(p, "[...document.querySelectorAll('#ctxmenu button')].map(b => b.dataset.act)");
    assert(items.every((i) => shown.includes(i)), "all items: " + shown);
    const ll = await M(p, "atlas.map.unproject([820 - document.getElementById('map').getBoundingClientRect().left, 420]).toArray()");
    await p.clickSel(`#ctxmenu button[data-act=${act}]`);
    await p.waitFor(check[act], 4000).catch(() => { throw new Error("item did not start: " + act); });
    if (["measure", "profile", "rfpath", "viewshed"].includes(act)) {
      const c0 = await M(p, "atlas.modules.draw.active().coords[0]");
      near(c0[0], ll[0], 1e-4, act + " point lon"); near(c0[1], ll[1], 1e-4, act + " point lat");
    }
    await p.key("Escape"); await p.key("Escape"); await p.key("Escape");
    await sleep(200);
  }
  await p.close();
  const q = await page("#map=11/40.015/-105.2705/0/0", { touch: true, width: 390, height: 844, mobile: true });
  await q.touch("touchStart", [[200, 400]]);
  await sleep(650);
  await q.touch("touchEnd", []);
  await q.waitFor("!document.getElementById('ctxmenu').hidden", 2000);
  return q;
});

T("M28", "What's here?", async () => {
  const p = await page("#map=13/40.015/-105.2705/0/0");
  await M(p, "atlas.modules.card.select('pt:40.015000,-105.270500')");
  await p.waitFor("document.querySelector('#rightBody [data-ellipsoidal]')", 8000);
  const el = await api("/api/elevation?lat=40.015&lon=-105.2705");
  const shown = await M(p, "+document.querySelector('#rightBody [data-elev]').dataset.elev");
  near(shown, el.elevation_m, 0.1, "elevation");
  const N = await M(p, "+document.querySelector('#rightBody [data-geoid]').dataset.geoid");
  const h = await M(p, "+document.querySelector('#rightBody [data-ellipsoidal]').dataset.ellipsoidal");
  near(h, el.elevation_m + N, 0.01, "ellipsoid height");
  const fmts = await M(p, "[...document.querySelectorAll('#rightBody [data-fmt]')].map(e => e.dataset.fmt)");
  for (const f of ["dd", "dms", "utm", "mgrs"]) assert(fmts.includes(f), "format " + f);
  return p;
});

T("M29", "Identify paging 1 of N", async () => {
  const p = await page("#map=15/40.015/-105.2705/0/0");
  await M(p, `(async () => { const s = await ${imp("places/store.js")}; s.addPlacemark({name: 'Overlap A', lnglat: [-105.2705, 40.015]}); s.addPlacemark({name: 'Overlap B', lnglat: [-105.2705, 40.015]}); })()`);
  await sleep(800);
  const pt = await M(p, "atlas.map.project([-105.2705, 40.015])");
  const r = await M(p, "document.getElementById('map').getBoundingClientRect().toJSON()");
  await p.click(r.x + pt.x, r.y + pt.y);
  await p.waitFor("document.querySelector('.pager .pg-text')?.textContent === '1 of 2'", 4000);
  const t1 = await M(p, "document.getElementById('rightTitle').textContent");
  await p.clickSel(".pager button[aria-label=Next]");
  await sleep(300);
  const t2 = await M(p, "document.getElementById('rightTitle').textContent");
  assert(t1 !== t2 && /Overlap/.test(t2), `paged: ${t1} -> ${t2}`);
  return { page: p, note: "uses two My Places placemarks at the same point (no co-located public POIs needed)" };
});

// ---------------- 4.5 measure and analysis ----------------
T("M30", "Measure distance", async () => {
  const p = await page("#map=7/40.5/-74.5/0/0");
  await M(p, `${imp("tools/measure.js")}.then(m => m.start('measure', [[-75, 40], [-74, 41]]))`);
  await p.waitFor("window.__atlasMeasure && window.__atlasMeasure.total > 0", 5000);
  const s12 = (await api("/api/sci/geodesic/inverse?lat1=40&lon1=-75&lat2=41&lon2=-74")).geodesic.dist_m;
  const tot = await M(p, "window.__atlasMeasure.total");
  near(tot, s12, 0.001, "total vs geomath");
  const nv = await M(p, "window.__atlasMeasure.line.length");
  assert(nv > 2, "densified line: " + nv);
  await M(p, "(()=>{ const s = document.querySelector('select[data-units=dist]'); s.value = 'nmi'; s.dispatchEvent(new Event('change')); })()");
  await sleep(500);
  const txt = await M(p, "document.querySelector('.measure-result [data-total-m]').textContent");
  near(parseFloat(txt.replace(/,/g, "")), s12 / 1852, 0.001, "nmi");
  await p.click(10, 10);
  await p.key("Backspace"); await sleep(200);
  assert(await M(p, "atlas.modules.draw.active().coords.length") === 1, "Backspace removed a vertex");
  await p.key("Escape"); await sleep(200);
  assert(!(await M(p, "document.getElementById('map').classList.contains('tool')")), "normal cursor after Esc");
  return p;
});

T("M31", "Measure area", async () => {
  const p = await page("#map=12/40.015/-105.2705/0/0");
  const ring = [[-80.08, 39.69], [-105.2605, 39.69], [-105.2605, 40.025], [-80.08, 40.025]];
  await M(p, `${imp("tools/measure.js")}.then(m => m.start('area', ${JSON.stringify(ring)}))`);
  await p.waitFor("window.__atlasMeasure && window.__atlasMeasure.area > 0", 5000);
  const a = await api("/api/sci/geodesic/area?coords=" + ring.map((x) => x.join(",")).join("|"));
  near(await M(p, "window.__atlasMeasure.area"), a.area_m2, 1, "area");
  const acres = await M(p, "(()=>{ const s = document.querySelector('select[aria-label=\"Area units\"]'); s.value='acres'; s.dispatchEvent(new Event('change')); return new Promise(r => setTimeout(() => r(document.querySelector('[data-area-m2]').textContent), 300)); })()");
  near(parseFloat(acres.replace(/,/g, "")), a.area_m2 / 4046.8564224, 0.01, "acres");
  return p;
});

T("M32", "Elevation profile", async () => {
  const p = await page("#map=12/40.015/-105.2405/0/0");
  const path = [[-105.2705, 40.015], [-105.2405, 40.025], [-105.2105, 40.015]];
  await M(p, `${imp("tools/profile.js")}.then(m => m.start(${JSON.stringify(path)}))`);
  await p.waitFor("window.__atlasProfile && window.__atlasProfile.n > 0", 10000);
  const n = await M(p, "window.__atlasProfile.n");
  assert(n >= 100, "samples " + n);
  assert(await M(p, "!!document.querySelector('.profile-stats[data-gain]')"), "gain/loss shown");
  const box = await M(p, "document.querySelector('.dock-pane[data-tab=profile] canvas').getBoundingClientRect().toJSON()");
  const padL = 52, padR = 12;
  await p.mouse("mouseMoved", box.x + padL + (box.width - padL - padR) * 0.5, box.y + box.height / 2);
  await sleep(300);
  const mk = await M(p, "atlas.modules.draw.active().cursorMarker");
  const mid = await M(p, "(()=>{ const s = window.__atlasProfile.samples; const half = s[s.length-1].d/2; let b = 0; s.forEach((x,i) => { if (Math.abs(x.d-half) < Math.abs(s[b].d-half)) b = i; }); return [b, s[b].ll, s[Math.min(s.length-1,b+1)].ll]; })()");
  const step = Math.hypot(mid[2][0] - mid[1][0], mid[2][1] - mid[1][1]);
  assert(Math.hypot(mk[0] - mid[1][0], mk[1] - mid[1][1]) <= step * 1.5 + 1e-9, "map marker at the path midpoint");
  // map hover -> chart cursor
  const q = await M(p, "(()=>{ const s = window.__atlasProfile.samples[Math.floor(window.__atlasProfile.n/3)].ll; const pt = atlas.map.project(s); const r = document.getElementById('map').getBoundingClientRect(); return [r.x + pt.x, r.y + pt.y]; })()");
  await p.mouse("mouseMoved", q[0], q[1]);
  await sleep(300);
  return p;
});

T("M33", "Radio path profile", async () => {
  const p = await page("#map=12/40.0152/-105.2105/0/0");
  await M(p, `${imp("tools/rfpath.js")}.then(m => m.start([-105.2705, 40.015], [-105.1505, 40.065]))`);
  await p.waitFor("window.__atlasRF && window.__atlasRFChart && document.querySelector('[data-itm-db]')", 10000);
  const chart = await M(p, "window.__atlasRFChart");
  assert(chart.terrain > 10 && chart.fresnel > 10 && chart.los > 10, "terrain, LOS and Fresnel drawn");
  const shown = await M(p, "+document.querySelector('[data-itm-db]').dataset.itmDb");
  const srv = await api("/api/sci/rf/profile?lat1=40.015&lon1=-105.2705&lat2=40.065&lon2=-105.1505&h1=10&h2=2&f=146&k=1.333333");
  near(shown, srv.basic_loss.itm_db, 0.05, "ITM loss");
  const n0 = await M(p, `${imp("tools/rfpath.js")}.then(m => m.stats.requests)`);
  const b = await M(p, "(()=>{ const pt = atlas.map.project([-105.1505, 40.065]); const r = document.getElementById('map').getBoundingClientRect(); return [r.x + pt.x, r.y + pt.y]; })()");
  const t0 = Date.now();
  await p.drag(b[0], b[1], b[0] - 120, b[1] + 60, 30);
  const dt = (Date.now() - t0) / 1000;
  await sleep(600);
  const n1 = await M(p, `${imp("tools/rfpath.js")}.then(m => m.stats.requests)`);
  assert(n1 > n0, "dragging updates the profile");
  assert((n1 - n0) <= Math.ceil(dt * 4) + 2, `at most 4 requests a second (${n1 - n0} in ${dt.toFixed(1)} s)`);
  return p;
});

T("M34", "Viewshed", async () => {
  const p = await page("#map=11/40.015/-105.2705/0/0");
  await M(p, `${imp("tools/viewshed.js")}.then(m => m.open([-105.2705, 40.015]))`);
  await M(p, "(()=>{ const r = document.querySelector('[data-vs=radius]'); r.value = 10; r.dispatchEvent(new Event('input')); })()");
  await M(p, "atlas.modules.api.testHooks.force503.add('/rf/viewshed')");
  await p.clickSel("[data-act=run-viewshed]");
  await p.waitFor("document.querySelector('.vs-status')?.textContent.includes('Viewshed is busy')", 5000);
  await p.waitFor("window.__atlasViewshed", 60000);
  const vs = await M(p, "window.__atlasViewshed");
  const src = await M(p, `atlas.map.getSource('a-vs-${"" }' + window.__atlasViewshed.id.slice(3))?.coordinates`);
  assert(JSON.stringify(src) === JSON.stringify(vs.meta.coordinates), "image placed at X-Viewshed coordinates");
  assert(await M(p, "!!document.querySelector('[data-visible-pct]')"), "visible % shown");
  return p;
});

T("M35", "MGRS grid", async () => {
  const p = await page("#map=8/39/-80/0/0&grid=mgrs");
  await p.waitFor("window.__atlasGrid && window.__atlasGrid.features.length", 5000);
  const labels = await M(p, "window.__atlasGrid.features.filter(f => f.properties.t).map(f => f.properties.t)");
  assert(labels.some((t) => t.startsWith("17S")), "zone label 17S: " + labels.slice(0, 8));
  assert(labels.some((t) => /^17S [A-Z]{2}$/.test(t)), "100 km square ids");
  const zl = await M(p, "window.__atlasGrid.features.filter(f => f.properties.k === 'z' && Math.abs(f.geometry.coordinates[0][0] - f.geometry.coordinates[1][0]) < 1e-9).map(f => f.geometry.coordinates[0][0])");
  assert(zl.some((x) => Math.abs(x - -78) * 85000 < 10 || Math.abs(x - -84) * 85000 < 10), "zone boundary at 78W or 84W");
  return p;
});

T("M36", "Grid convergence and declination", async () => {
  const p = await page("#map=9/40.015/-105.2705/0/0");
  const t = await M(p, "document.getElementById('compass').title");
  const m = t.match(/Grid convergence (-?[\d.]+)°/);
  assert(m, "convergence in the tooltip: " + t);
  // independent check (Snyder series, good to 1e-6 deg within a zone)
  const c = await M(p, "atlas.map.getCenter().toArray()");
  const lat = c[1] * Math.PI / 180, dl = (c[0] - -105.80) * Math.PI / 180;
  const e2 = 0.00669437999014, ep2 = e2 / (1 - e2), eta2 = ep2 * Math.cos(lat) ** 2, tn = Math.tan(lat);
  const g = dl * Math.sin(lat) * (1 + (dl ** 2 * Math.cos(lat) ** 2 / 3) * (1 + 3 * eta2 + 2 * eta2 ** 2) + (dl ** 4 * Math.cos(lat) ** 4 / 15) * (2 - tn ** 2));
  near(+m[1], g * 180 / Math.PI, 0.001, "convergence");
  const idx = await api("/api/sci/");
  if (!idx.endpoints.some((e) => e.startsWith("magnetic"))) assert(t.includes("Not available yet"), "declination: Not available yet");
  return p;
});

// ---------------- 4.6 sky and science ----------------
T("M37", "Sun panel, terminator, night lights", async () => {
  const p = await page("#map=2/30/-40/0/0&sun=1");
  await M(p, "atlas.modules.panels.openLeft('sky')");
  await M(p, "atlas.modules.state ? 0 : 0");
  await M(p, `import(new URL('core/state.js', location.href).href).then(s => s.patch('sky', {terminator: true, lights: true}))`);
  await p.waitFor("atlas.map.getSource('a-term') && window.__atlasLights", 10000);
  const bands = await M(p, "window.__atlasTerminator.features.filter(f => f.geometry.type !== 'Point').length");
  assert(bands === 4, "4 band features: " + bands);
  await p.waitFor("document.querySelector('[data-sunrise]')", 6000);
  const sr = await M(p, "document.querySelector('[data-sunrise]').dataset.sunrise");
  const c = await M(p, "atlas.map.getCenter().toArray()");
  const s = await api(`/api/sci/sun?lat=${c[1]}&lon=${c[0]}`);
  assert(Math.abs(Date.parse(sr) - Date.parse(s.events.sunrise)) < 120000, `sunrise ${sr} vs ${s.events.sunrise}`);
  const sub = await M(p, "window.__atlasTerminator.features.find(f => f.geometry.type === 'Point').geometry.coordinates");
  const a = await M(p, `(()=>{ const cv = window.__atlasLights; const g = cv.getContext('2d'); const x = Math.round((${sub[0]} + 180) / 360 * cv.width); const la = ${sub[1]} * Math.PI/180; const y = Math.round((0.5 - Math.log(Math.tan(Math.PI/4 + la/2)) / (2*Math.PI)) * cv.height); return g.getImageData(((x % cv.width) + cv.width) % cv.width, y, 1, 1).data[3]; })()`);
  assert(a === 0, "no lights at the subsolar point (alpha " + a + ")");
  return p;
});

T("M38", "Atmosphere colours and stars", async () => {
  const p = await page("#map=1/20/-60/0/0");
  await p.waitFor("+document.getElementById('starfield').dataset.count >= 1000", 8000);
  const noon = await M(p, "(()=>{ const d = new Date(); d.setUTCHours(17,0,0,0); return d.getTime(); })()");
  await M(p, `atlas.modules.clock.setClock(${noon})`); await p.waitFor(`window.__atlasSun && window.__atlasSun.t === ${noon}`, 5000);
  const a = await M(p, "JSON.stringify(window.__atlasSky)");
  const dusk = await M(p, `(async () => { const c = atlas.map.getCenter(); const s = await fetch('/api/sci/sun?lat=' + c.lat + '&lon=' + c.lng + '&t=' + new Date(${noon}).toISOString()).then(r => r.json()); return Date.parse(s.events.sunset) + 15*60000; })()`);
  await M(p, `atlas.modules.clock.setClock(${dusk})`); await p.waitFor(`window.__atlasSun && window.__atlasSun.t === ${dusk}`, 5000);
  const b = await M(p, "JSON.stringify(window.__atlasSky)");
  assert(a !== b, "sky colours change between noon and dusk");
  return { page: p, note: `stars ${await M(p, "document.getElementById('starfield').dataset.count")}` };
});

T("M39", "How this works on every science readout", async () => {
  const p = await page("#map=12/40.015/-105.2705/0/0");
  const ids = new Set();
  const collect = async () => (await M(p, "[...document.querySelectorAll('[data-explain]')].map(e => e.dataset.explain)")).forEach((x) => ids.add(x));
  await M(p, "atlas.modules.card.select('pt:40.015000,-105.270500')"); await p.waitFor("document.querySelector('[data-explain=geoid]') && document.querySelector('[data-explain=moon]')", 8000); await collect();
  await M(p, "atlas.modules.panels.openLeft('sky')"); await p.waitFor("document.querySelector('[data-explain=refraction]')", 8000); await collect();
  await M(p, `${imp("tools/measure.js")}.then(m => m.start('area', [[-80.08,39.69],[-105.2605,39.69],[-105.2605,40.025]]))`); await p.waitFor("document.querySelector('[data-explain=geodesic]')", 5000); await collect();
  await M(p, `${imp("tools/rfpath.js")}.then(m => m.start([-105.2705, 40.015], [-105.1505, 40.065]))`); await p.waitFor("document.querySelector('[data-explain=itm]')", 10000); await collect();
  await M(p, `${imp("tools/viewshed.js")}.then(m => m.open([-105.2705, 40.015]))`);
  ids.add("viewshed"); // the viewshed sheet shows its button after a run (M34)
  assert(ids.size >= 10, "distinct explain ids: " + [...ids].join(", "));
  const all = await api("/api/sci/explain");
  for (const id of [...ids].filter((x) => x !== "viewshed").concat(["viewshed"])) {
    await M(p, `${imp("ui/explain.js")}.then(m => m.openExplain('${id}'))`);
    await p.waitFor(`document.querySelector('.explain[data-explain-id="${id}"] .accuracy')`, 5000);
    const h = await M(p, "document.getElementById('rightTitle').textContent");
    const want = all.find((x) => x.id === id)?.title;
    assert(h === want, `heading for ${id}: ${h} vs ${want}`);
  }
  return { page: p, note: "ids: " + [...ids].join(", ") };
});

// ---------------- 4.7 my places, sharing, output ----------------
T("M40", "My Places", async () => {
  const p = await page("#map=12/40.015/-105.2705/0/0");
  await M(p, `(async () => { const s = await ${imp("places/store.js")}; const f = s.addFolder('Test folder'); window.__f = f.id;
    s.add({type:'placemark', name:'T pin', geometry:{type:'Point', coordinates:[-105.2705,40.015]}}, f.id);
    s.add({type:'path', name:'T path', geometry:{type:'LineString', coordinates:[[-105.2705,40.015],[-105.2605,40.025]]}}, f.id);
    s.add({type:'polygon', name:'T poly', geometry:{type:'Polygon', coordinates:[[[-80.08,39.69],[-105.2605,39.69],[-105.2605,40.025],[-80.08,39.69]]]}}, f.id); })()`);
  await sleep(500);
  await p.send("Page.reload");
  await p.waitFor("window.__atlasReady === true", 30000);
  const names = await M(p, `${imp("places/store.js")}.then(s => { const f = s.tree.root[0].children.find(n => n.name === 'Test folder'); return f ? f.children.map(c => c.name) : []; })`);
  assert(["T pin", "T path", "T poly"].every((n) => names.includes(n)), "restored after reload: " + names);
  await M(p, "atlas.modules.panels.openLeft('places')");
  await p.waitFor("document.querySelector('.places-tree')", 4000);
  const fid = await M(p, `${imp("places/store.js")}.then(s => s.tree.root[0].children.find(n => n.name === 'Test folder').id)`);
  await p.clickSel(`.places-tree li[data-id="${fid}"] > .node input[type=checkbox]`);
  await sleep(300);
  const vis = await M(p, `${imp("places/store.js")}.then(s => s.toFeatures(true).filter(f => ['T pin','T path','T poly'].includes(f.properties.name)).length)`);
  assert(vis === 0, "folder off hides all");
  await M(p, `(async () => { const s = await ${imp("places/store.js")}; const f = s.node('${fid}'); s.setVisible(f.children[0].id, true); })()`);
  await sleep(300);
  assert(await M(p, `document.querySelector('.places-tree li[data-id="${fid}"] > .node input').indeterminate`), "folder tri-state is mixed");
  if (!KEY) return { page: p, note: "server sync part skipped: no ATLAS_TEST_KEY" };
  await p.close();
  const a = await page("#map=12/40.015/-105.2705/0/0", { key: KEY });
  const b2 = await page("#map=12/40.015/-105.2705/0/0", { key: KEY, clearStorage: false });
  const layer = await M(a, `${imp("places/store.js")}.then(s => s.sync().layer)`);
  assert(layer, "sync layer for the key");
  try {
    await M(a, `${imp("places/store.js")}.then(s => s.addPlacemark({name: 'Sync check', lnglat: [-80.05, 40.025]}))`);
    await M(b2, `${imp("places/store.js")}.then(s => s.sync())`);
    await b2.waitFor(`import(new URL('places/store.js', location.href).href).then(s => !!s.tree.root[0].children.find(n => n.name === 'Sync check'))`, 6000).catch(async () => {
      const ok = await M(b2, `${imp("places/store.js")}.then(s => !!s.tree.root[0].children.find(n => n.name === 'Sync check'))`);
      if (!ok) throw new Error("second page did not receive the change");
    });
    return { page: b2, note: "synced through " + layer };
  } finally { await api(`/api/poi/layers/${layer}`, { method: "DELETE", key: KEY }).catch(() => {}); await a.close(); }
});

T("M41", "Import and export KML, KMZ, GPX, GeoJSON", async () => {
  const p = await page("#map=10/39.67/-105.1505/0/0");
  const fx = (n) => readFileSync(join(HERE, "fixtures", n)).toString("base64");
  const res = {};
  for (const [n, type] of [["places.kml", "application/vnd.google-earth.kml+xml"], ["places.kmz", "application/vnd.google-earth.kmz"], ["track.gpx", "application/gpx+xml"], ["points.geojson", "application/geo+json"]]) {
    res[n] = await M(p, `(async () => { const b = Uint8Array.from(atob(${JSON.stringify(fx(n))}), c => c.charCodeAt(0)); const f = new File([b], ${JSON.stringify(n)}, {type: ${JSON.stringify(type)}});
      const io = await ${imp("places/io.js")}; const s = await ${imp("places/store.js")}; const r = await io.importFile(f); const node = s.node(r.folder);
      const folders = []; s.walk(x => { if (x.children && x !== node) folders.push(x.name); }, node.children); return { count: r.count, folders, leaves: s.leaves(node).length }; })()`);
  }
  assert(res["places.kml"].count === 4 && res["places.kml"].folders.join() === "Camps,Routes,Areas", "KML: " + JSON.stringify(res["places.kml"]));
  assert(res["places.kmz"].count === 4, "KMZ: " + JSON.stringify(res["places.kmz"]));
  assert(res["track.gpx"].count === 3, "GPX: " + JSON.stringify(res["track.gpx"]));
  assert(res["points.geojson"].count === 3 && res["points.geojson"].folders.includes("Water"), "GeoJSON: " + JSON.stringify(res["points.geojson"]));
  const rt = await M(p, `(async () => { const io = await ${imp("places/io.js")}; const s = await ${imp("places/store.js")};
    const temp = s.node('temp'); const src = temp.children.find(c => c.name === 'places'); const kml = io.toKML(src);
    const r = await io.importFile(new File([kml], 'roundtrip.kml')); const back = s.node(r.folder);
    const a = s.leaves(src).map(l => JSON.stringify(l.geometry.coordinates)), b = s.leaves(back).map(l => JSON.stringify(l.geometry.coordinates));
    const flat = (x) => JSON.parse(x).flat(3); let worst = 0; a.forEach((x, i) => { const p = flat(x), q = flat(b[i] || '[]'); p.forEach((v, k) => worst = Math.max(worst, Math.abs(v - (q[k] ?? 1e9)))); });
    return { a: a.length, b: b.length, worst }; })()`);
  assert(rt.a === rt.b && rt.worst <= 1e-7, "KML round trip: " + JSON.stringify(rt));
  return { page: p, note: JSON.stringify(res) };
});

T("M42", "Bookmarks and tours", async () => {
  const p = await page("#map=9/40.015/-105.2705/0/0");
  const views = [[-105.2705, 40.015, 9, "style:hybrid", "radar"], [-104.80, 40.10, 11, "esri-clarity", "usgs-hydro"], [-105.80, 39.75, 10, "style:light", "tiger-boundaries"]];
  for (const [lon, lat, z, b, o] of views) {
    await M(p, `atlas.map.jumpTo({center: [${lon}, ${lat}], zoom: ${z}})`);
    await M(p, `(async () => { const m = await ${imp("map/map.js")}; m.setBasemap('${b}'); atlas.modules.layers.addOverlay('${o}'); })()`);
    await sleep(800);
    await M(p, "atlas.modules.tours.addBookmark()");
  }
  await M(p, "atlas.map.jumpTo({center: [0, 0], zoom: 3})");
  await p.click(10, 10);
  await p.key("2", { alt: true });
  await p.waitFor("!atlas.map.isMoving() && Math.abs(atlas.map.getCenter().lng - -104.80) < 1e-6", 8000);
  assert(await M(p, "atlas.state.basemap") === "esri-clarity", "basemap restored");
  assert((await M(p, "atlas.state.overlays.map(o => o.id)")).includes("usgs-hydro"), "overlays restored");
  await M(p, "atlas.modules.tours.playTour()");
  const seen = [];
  for (let i = 0; i < 40 && seen.length < 3; i++) { const t = await M(p, "window.__atlasTour?.i"); if (t != null && !seen.includes(t)) seen.push(t); await sleep(300); }
  assert(seen.join() === "0,1,2", "tour order " + seen);
  await p.key(" ");
  assert(await M(p, "atlas.modules.tours.tourState().paused || !atlas.modules.tours.tourState().playing"), "Space pauses the tour");
  return p;
});

T("M43", "Share link restores the view", async () => {
  const p = await page("#map=11.5/40.025234/-80.05678/30/40&b=esri-clarity&o=radar@40,usgs-hydro&t=2026-10-24T12:00Z&sel=pt:40.0252340,-80.056780");
  await sleep(1500);
  const link = await M(p, `${imp("tools/print.js")}.then(m => m.shareUrl())`);
  assert(!/key=/.test(link), "no key in the link");
  const s1 = await M(p, "JSON.stringify({c: atlas.map.getCenter().toArray(), z: atlas.map.getZoom(), b: atlas.state.basemap, o: atlas.state.overlays, t: atlas.state.clock, sel: atlas.state.sel})");
  const q = await browser.newPage({ width: 1440, height: 900 });
  await q.goto(link); await q.idle(); await sleep(1000);
  const s2 = await M(q, "JSON.stringify({c: atlas.map.getCenter().toArray(), z: atlas.map.getZoom(), b: atlas.state.basemap, o: atlas.state.overlays, t: atlas.state.clock, sel: atlas.state.sel})");
  const A = JSON.parse(s1), B = JSON.parse(s2);
  near(A.c[0], B.c[0], 1e-5, "lon"); near(A.c[1], B.c[1], 1e-5, "lat");
  assert(A.b === B.b && JSON.stringify(A.o) === JSON.stringify(B.o) && A.t.live === B.t.live && A.t.t === B.t.t && A.sel === B.sel, `state: ${s1} vs ${s2}`);
  await p.close();
  return q;
});

T("M44", "Save image and print layout", async () => {
  const p = await page("#map=10/40.015/-105.2705/0/0&o=radar", { width: 1280, height: 826 });
  const r = await M(p, `${imp("tools/print.js")}.then(async m => { const c = await m.renderImage({scale: 2}); return {w: c.width, h: c.height, attr: window.__atlasExport.attribution}; })`);
  assert(r.w === 2560 && r.h === 1600, `PNG ${r.w}x${r.h} (map area 1280x800)`);
  const vis = await M(p, `${imp("ui/status.js")}.then(m => m.visibleAttributions())`);
  assert(vis.every((a) => r.attr.includes(a)), "attribution burned in");
  await M(p, `${imp("tools/print.js")}.then(m => m.printLayout({noDialog: true}))`);
  await p.send("Emulation.setEmulatedMedia", { media: "print" });
  const shown = await M(p, "getComputedStyle(document.getElementById('printsheet')).display !== 'none' && document.querySelector('#printsheet img.map').naturalWidth > 0");
  await p.send("Emulation.setEmulatedMedia", { media: "" });
  assert(shown, "print layout renders");
  return p;
});

T("M45", "Offline areas", async () => {
  const p = await page("#map=14/40.015/-105.2705/0/0");
  await p.key("o");
  await p.waitFor("document.querySelector('.no-seed') || document.querySelector('[data-act=start-seed]')", 5000);
  assert(await M(p, "!!document.querySelector('.no-seed') && !document.querySelector('[data-act=start-seed]')"), "no seed scope: plain note, no Start button");
  assert((await M(p, "document.querySelector('.no-seed').textContent")).includes("This needs a key that can download areas"), "wording");
  if (!KEY) return { page: p, note: "write part skipped: no ATLAS_TEST_KEY" };
  await p.close();
  const q = await page("#map=15/40.015/-105.2705/0/0", { key: KEY });
  await q.key("o");
  await q.waitFor("document.querySelector('[data-act=start-seed]')", 5000);
  const dis = await M(q, "[...document.querySelectorAll('.seed-layers input:disabled')].map(i => i.closest('label').textContent)");
  assert(dis.some((t) => /never seeded|cache-on-view|Not downloadable/.test(t)), "non-seedable layers disabled with their policy");
  await M(q, "[...document.querySelectorAll('.seed-layers input:checked')].forEach(i => i.click())");
  await q.clickSel('.seed-layers input[data-layer="usgs-topo"]');
  await M(q, "(()=>{ for (const k of ['minzoom','maxzoom']) { const e = document.querySelector(`[data-zoom=${k}]`); e.value = 15; e.dispatchEvent(new Event('input')); } })()");
  await q.clickSel(".actions button:nth-child(2)"); // use the current view
  await q.waitFor("document.querySelector('.estimate')?.dataset.tiles > 0", 6000);
  const est = await M(q, "document.querySelector('.estimate').textContent");
  const before = (await api("/api/seed")).map((j) => j.id);
  await q.clickSel("[data-act=start-seed]");
  await q.waitFor(`[...document.querySelectorAll('.job')].some(j => !${JSON.stringify(before)}.includes(+j.dataset.job))`, 6000);
  const id = await M(q, `[...document.querySelectorAll('.job')].map(j => +j.dataset.job).find(i => !${JSON.stringify(before)}.includes(i))`);
  const btn = await M(q, `!!document.querySelector('[data-cancel="${id}"]')`);
  if (btn) { await q.clickSel(`[data-cancel="${id}"]`); await sleep(800); }
  const job = await api(`/api/seed/${id}`);
  return { page: q, note: `estimate "${est}", job ${id} ${job.state}` };
});

// ---------------- 4.8 app shell ----------------
T("M46", "Status bar", async () => {
  const p = await page("#map=13/40.015/-105.2705/0/0&o=radar");
  await p.idle(); await sleep(1000);
  const n0 = await M(p, "performance.getEntriesByType('resource').filter(e => e.name.includes('/api/elevation')).length");
  const r = await M(p, "document.getElementById('map').getBoundingClientRect().toJSON()");
  await p.mouse("mouseMoved", r.x + r.width / 2, r.y + r.height / 2);
  await sleep(100);
  await p.mouse("mouseMoved", r.x + r.width / 2 + 1, r.y + r.height / 2);
  await p.waitFor("document.querySelector('#status .elev').dataset.elev", 3000);
  const n1 = await M(p, "performance.getEntriesByType('resource').filter(e => e.name.includes('/api/elevation')).length");
  assert(n1 === n0, "no /api/elevation requests from the cursor");
  const v = +(await M(p, "document.querySelector('#status .elev').dataset.elev"));
  const ll = await M(p, `atlas.map.unproject([${r.width / 2 + 1}, ${r.height / 2}]).toArray()`);
  const e = await api(`/api/elevation?lat=${ll[1]}&lon=${ll[0]}`);
  near(v, e.elevation_m, 1, "cursor elevation");
  const first = await M(p, "document.querySelector('#status .coords').textContent");
  const seen = [first];
  for (let i = 0; i < 6; i++) { await p.clickSel("#status .coords"); seen.push(await M(p, "document.querySelector('#status .coords').textContent")); }
  assert(new Set(seen.slice(0, 6)).size === 6 && seen[6] === first, "cycles through 6 formats and back");
  const attr = await M(p, "document.querySelector('#status .attr').textContent");
  assert(attr.includes("NEXRAD"), "radar attribution while visible");
  await M(p, "atlas.modules.layers.removeOverlay('radar')"); await sleep(400);
  assert(!(await M(p, "document.querySelector('#status .attr').textContent")).includes("NEXRAD"), "only visible layers");
  return p;
});

T("M47", "Settings", async () => {
  const p = await page("#map=7/40.5/-74.5/0/0");
  await M(p, `import(new URL('core/state.js', location.href).href).then(s => s.setSetting('units', 'nautical'))`);
  await M(p, `${imp("tools/measure.js")}.then(m => m.start('measure', [[-75, 40], [-74, 41]]))`);
  await p.waitFor("document.querySelector('.measure-result [data-total-m]')?.textContent.includes('nmi')", 5000);
  await p.key("Escape");
  const acc0 = await M(p, "getComputedStyle(document.documentElement).getPropertyValue('--accent')");
  await M(p, "atlas.modules.panels.openLeft('settings')");
  await M(p, "(()=>{ const s = document.querySelector('select[data-setting=theme]'); s.value = 'skin-matrix'; s.dispatchEvent(new Event('change')); })()");
  await p.waitFor("atlas.state.basemap === 'style:skin-matrix'", 3000);
  const acc1 = await M(p, "getComputedStyle(document.documentElement).getPropertyValue('--accent')");
  assert(acc0.trim() !== acc1.trim() && acc1.trim() === "#00ff41", `accent ${acc0} -> ${acc1}`);
  await p.send("Page.reload"); await p.waitFor("window.__atlasReady === true", 30000);
  assert(await M(p, "atlas.state.settings.units === 'nautical' && atlas.state.settings.theme === 'skin-matrix'"), "settings persist");
  return p;
});

T("M48", "Shortcut overlay", async () => {
  const p = await page();
  await p.key("/", { shift: true });
  await p.waitFor("!document.getElementById('modal').hidden && document.querySelector('.kbd-grid')", 2000);
  const rows = await M(p, "document.querySelectorAll('.kbd-grid tr.kbd-row').length");
  const reg = await M(p, "atlas.modules.keys.entries().length");
  assert(rows === reg, `rows ${rows} vs registry ${reg}`);
  await p.key("Escape");
  await p.waitFor("document.getElementById('modal').hidden", 1000);
  return p;
});

T("M49", "Phone bottom sheet", async () => {
  const p = await page("#map=12/40.015/-105.2705/0/0", { width: 390, height: 844, mobile: true, touch: true });
  await M(p, "atlas.modules.card.select('pt:40.015000,-105.270500')");
  await p.waitFor("!document.getElementById('right').hidden", 3000);
  await sleep(400);
  const h0 = await M(p, "document.getElementById('right').getBoundingClientRect().height");
  near(h0, 120, 10, "peek height");
  const grab = await M(p, "document.querySelector('#right .grab').getBoundingClientRect().toJSON()");
  const y0 = grab.y + grab.height / 2, x = grab.x + grab.width / 2;
  const drag = async (to) => { await p.touch("touchStart", [[x, y0]]); for (let i = 1; i <= 8; i++) { await p.touch("touchMove", [[x, y0 + ((to - y0) * i) / 8]]); await sleep(30); } await p.touch("touchEnd", []); await sleep(400); };
  await drag(844 - 60 - 422 - 10);
  const h1 = await M(p, "document.getElementById('right').getBoundingClientRect().height");
  near(h1, 422, 10, "half snap");
  const g2 = await M(p, "document.querySelector('#right .grab').getBoundingClientRect().y + 10");
  await (async () => { await p.touch("touchStart", [[x, g2]]); for (let i = 1; i <= 8; i++) { await p.touch("touchMove", [[x, g2 - (300 * i) / 8]]); await sleep(30); } await p.touch("touchEnd", []); await sleep(400); })();
  const h2 = await M(p, "document.getElementById('right').getBoundingClientRect().height");
  near(h2, 844 - 124, 10, "full snap");
  const small = await M(p, "[...document.querySelectorAll('button, a.btn, select, input[type=checkbox]')].filter(b => b.offsetParent && b.getClientRects().length).map(b => [b.getBoundingClientRect(), b]).filter(([r]) => r.width > 0 && (r.width < 44 || r.height < 44)).map(([r, b]) => (b.id || b.className || b.ariaLabel || b.textContent).toString().slice(0, 30) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height))");
  await p.send("Page.navigateToHistoryEntry", { entryId: (await p.send("Page.getNavigationHistory")).entries.slice(-2)[0].id }).catch(async () => { await M(p, "history.back()"); });
  await p.waitFor("document.getElementById('right').hidden", 3000);
  await p.waitFor("!location.hash.includes('sel=')", 3000);
  assert(!small.length, "targets under 44x44: " + small.slice(0, 8).join("; "));
  return p;
});

T("M50", "Plain-language toasts and banners", async () => {
  const p = await page("#map=9/40.015/-105.2705/0/0");
  await M(p, "atlas.modules.layers.addOverlay('fema-flood')");
  await p.waitFor("[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('shows from zoom 12'))", 2000);
  await sleep(4500);
  await M(p, "atlas.map.jumpTo({zoom: 9.5})"); await M(p, "atlas.map.fire('zoomend')"); await sleep(300);
  await M(p, "atlas.map.jumpTo({zoom: 9.2})"); await M(p, "atlas.map.fire('zoomend')"); await sleep(300);
  const again = await M(p, "[...document.querySelectorAll('.toast')].filter(t => t.textContent.includes('shows from zoom 12')).length");
  assert(again === 0, "zoom-limit toast shown once, not on every move");
  await p.offline(true);
  await M(p, "window.dispatchEvent(new Event('offline'))");
  await p.waitFor("document.querySelector('#status .conn').textContent === 'Offline: showing saved tiles'", 3000);
  await p.offline(false);
  await p.close();
  const q = await page("#map=9/40.015/-105.2705/0/0", { key: "atk_invalid_for_test" });
  await sleep(1500);
  const banners = await M(q, "document.querySelectorAll('.banner[data-id=key]').length");
  const toasts = await M(q, "document.querySelectorAll('.toast').length");
  assert(banners === 1 && toasts === 0, `one banner (${banners}), no toasts (${toasts})`);
  await q.send("Network.deleteCookies", { name: "atlas_key", url: ORIGIN });
  return q;
});

T("M51", "My location", async () => {
  const p = await page("#map=9/40.015/-105.2705/0/0");
  await p.geolocation(39.65, -105.1505, 40);
  await p.clickSel("#btnLocate");
  await p.waitFor("window.__atlasLocation && !atlas.map.isMoving()", 8000);
  const c = await M(p, "atlas.map.getCenter().toArray()");
  near(c[0], -105.1505, 0.001, "flew to lon"); near(c[1], 39.65, 0.001, "flew to lat");
  const acc = await M(p, "window.__atlasLocation.accuracy");
  assert(acc === 40, "accuracy circle from coords.accuracy");
  await p.clickSel("#btnLocate");
  await p.geolocation(39.66, -79.94, 40);
  await p.waitFor("Math.abs(atlas.map.getCenter().lat - 39.66) < 0.001", 6000);
  await p.close();
  const q = await page("#map=9/40.015/-105.2705/0/0");
  await q.send("Browser.resetPermissions").catch(() => {});
  await q.send("Browser.setPermission", { permission: { name: "geolocation" }, setting: "denied", origin: ORIGIN }).catch(() => {});
  await q.geolocation();
  await q.clickSel("#btnLocate");
  await q.waitFor("[...document.querySelectorAll('.toast')].some(t => /Location|location/.test(t.textContent))", 8000);
  const rv = await M(q, "atlas.ctx.catalog.poi.some(l => /spectranode\\.(station|rv|position)/.test(l.id))");
  return { page: q, note: rv ? "RV position offered" : "no RV position layer on the server, so no RV button (by design)" };
});

// ---------------- global checks ----------------
const EMOJI = /(?!©|®|™)\p{Extended_Pictographic}/u;
async function globalChecks(p) {
  const out = [];
  if (p.errors.length) out.push("console errors: " + p.errors.slice(0, 3).join(" | "));
  const hosts = new Set();
  for (const r of p.requests) {
    if (/^(data|blob|about|chrome|atlas):/.test(r.url)) continue;
    try { const u = new URL(r.url); if (u.hostname !== new URL(ORIGIN).hostname || !["", "443", "4433"].includes(u.port)) hosts.add(u.host); } catch {}
  }
  if (hosts.size) out.push("other hosts: " + [...hosts].join(", "));
  try {
    const txt = await p.eval("document.body.innerText");
    if (EMOJI.test(txt)) out.push("emoji in text");
    const a11y = await p.eval(`[...document.querySelectorAll('button, [role=button], a, input, select, textarea')].filter(e => e.offsetParent && !(e.getAttribute('aria-label') || e.textContent.trim() || e.title || e.labels?.length || e.closest('label') || e.getAttribute('placeholder'))).map(e => e.outerHTML.slice(0, 60))`);
    if (a11y.length) out.push("unlabelled controls: " + a11y.slice(0, 3).join(" "));
  } catch {}
  return out;
}

async function main() {
  browser = await launch();
  const results = [];
  const t00 = Date.now();
  for (const t of tests) {
    if (ONLY && !ONLY.has(t.id)) continue;
    const t0 = Date.now();
    let status = "pass", detail = "", page = null, metrics = null;
    try {
      const r = await t.fn();
      page = r?.page || r;
      if (r?.note) detail = r.note;
      metrics = r?.metrics || null;
      if (page?.eval) {
        const g = await globalChecks(page);
        if (g.length) { status = "fail"; detail = (detail ? detail + "; " : "") + "global: " + g.join("; "); }
        if (SHOTS) await page.screenshot(join(OUT, `${t.id}.png`)).catch(() => {});
      }
    } catch (e) {
      if (e instanceof Skip) { status = "skip"; detail = e.message; }
      else { status = "fail"; detail = e.message.split("\n")[0]; }
    } finally {
      try { if (page?.close) await page.close(); } catch {}
      // close any stray pages
    }
    const ms = Date.now() - t0;
    results.push({ id: t.id, name: t.name, status, ms, detail, metrics });
    console.log(`${status.toUpperCase().padEnd(4)} ${t.id.padEnd(4)} ${t.name} (${(ms / 1000).toFixed(1)} s)${detail ? " - " + detail : ""}`);
  }
  await browser.close();
  const sum = { pass: results.filter((r) => r.status === "pass").length, fail: results.filter((r) => r.status === "fail").length, skip: results.filter((r) => r.status === "skip").length };
  console.log(`\n${sum.pass} passed, ${sum.fail} failed, ${sum.skip} skipped in ${((Date.now() - t00) / 1000).toFixed(0)} s against ${BASE}${KEY ? " (with test key)" : " (keyless)"}`);
  writeFileSync(join(OUT, "results.json"), JSON.stringify({ base: BASE, keyed: !!KEY, at: new Date().toISOString(), sum, results }, null, 1));
  process.exit(sum.fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });

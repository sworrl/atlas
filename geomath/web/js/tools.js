import * as THREE from 'three';
import { toECEF, fmt } from './geo.js';
import { api } from './api.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Lines drawn over terrain need depth testing against the globe but must
// not z-fight: they are lifted a few metres and drawn last.
function lineMesh(pts, color, width = 2) {
  const g = new THREE.BufferGeometry();
  const c = pts[0];
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts.flatMap((p) => [p[0] - c[0], p[1] - c[1], p[2] - c[2]]), 3));
  const m = new THREE.Line(g, new THREE.LineBasicMaterial({ color, linewidth: width, transparent: true, depthTest: true }));
  m.position.set(...c);
  m.renderOrder = 20;
  m.frustumCulled = false;
  return m;
}

export class Tools {
  constructor(ctx) {
    Object.assign(this, ctx);
    this.mode = 'none';
    this.pts = [];
    this.objs = new THREE.Group();
    this.scene.add(this.objs);
    this.satGroup = new THREE.Group();
    this.scene.add(this.satGroup);
    this.sats = [];
    this.satFetch = 0;
    this.readFetch = 0;
    this.explains = null;
  }

  init() {
    for (const b of document.querySelectorAll('[data-tool]')) b.onclick = () => this.setMode(b.dataset.tool);
    $('#clear').onclick = () => this.clear();
    $('#satgroup').onchange = () => { this.satFetch = 0; this.sats = []; };
    $('#closepanel').onclick = () => $('#drawer').classList.remove('open');
    $('#geoidview').onchange = (e) => this.geoidSurface(e.target.checked);
    this.setMode('none');
    this.loadExplains();
  }

  setMode(m) {
    this.mode = this.mode === m ? 'none' : m;
    this.pts = [];
    for (const b of document.querySelectorAll('[data-tool]')) b.classList.toggle('on', b.dataset.tool === this.mode);
    const hint = { none: 'Drag to pan · right-drag (or shift-drag) to tilt/rotate · wheel to zoom · double-click to fly in',
      measure: 'Measure: click two points — geodesic vs rhumb vs sphere', los: 'Line of sight: click transmitter, then receiver',
      viewshed: 'Coverage: click the antenna position', horizon: 'Horizon: click the observer position', geoid: 'Heights: click a point' }[this.mode];
    this.status(hint || '');
  }

  clear() {
    this.objs.clear();
    this.shared.uOvOn.value = 0;
    $('#profile').hidden = true;
    $('#result').innerHTML = '';
    this.pts = [];
  }

  async click(p) {
    if (!p || this.mode === 'none') return;
    this.pts.push(p);
    this.marker(p);
    try {
      if (this.mode === 'measure' && this.pts.length === 2) await this.measure(...this.pts);
      if (this.mode === 'los' && this.pts.length === 2) await this.los(...this.pts);
      if (this.mode === 'viewshed') await this.viewshed(p);
      if (this.mode === 'horizon') await this.horizon(p);
      if (this.mode === 'geoid') await this.heights(p);
    } catch (e) {
      this.status((e.auth ? 'API key required' : e.message));
    }
    if (this.pts.length >= 2 || ['viewshed', 'horizon', 'geoid'].includes(this.mode)) this.pts = [];
  }

  marker(p) {
    const hh = this.tiles.heightAt(p.lat, p.lon);
    const a = toECEF(p.lat, p.lon, hh.h);
    const b = toECEF(p.lat, p.lon, hh.h + Math.max(30, this.view.range / 60));
    this.objs.add(lineMesh([a, b], 0xffd166));
  }

  drape(coords, color, lift = 8) {
    const pts = coords.map(([lon, lat]) => {
      const hh = this.tiles.heightAt(lat, lon);
      return toECEF(lat, lon, hh.h + lift + this.view.range / 4000);
    });
    this.objs.add(lineMesh(pts, color));
  }

  async measure(a, b) {
    const q = { lat1: a.lat, lon1: a.lon, lat2: b.lat, lon2: b.lon };
    const [inv, line] = await Promise.all([api('/geodesic/inverse', q), api('/geodesic/line', { ...q, n: 256 })]);
    const colors = [0x4cc9f0, 0xf72585, 0xb5e48c];
    line.features.forEach((f, i) => this.drape(f.geometry.coordinates, colors[i]));
    const g = inv.geodesic, r = inv.rhumb, s = inv.sphere;
    $('#result').innerHTML = `
      <h3>Measure <button class="q" data-x="geodesic">how this works</button></h3>
      <table>
      <tr><td><span class="sw" style="background:#4cc9f0"></span>Geodesic (WGS84)</td><td>${fmt.km(g.dist_m)}</td><td>az ${g.azi1_deg.toFixed(3)}° → ${g.azi2_deg.toFixed(3)}°</td></tr>
      <tr><td><span class="sw" style="background:#f72585"></span>Rhumb line</td><td>${fmt.km(r.dist_m)}</td><td>+${fmt.km(r.extra_vs_geodesic_m)} · bearing ${r.azi_deg.toFixed(3)}°</td></tr>
      <tr><td><span class="sw" style="background:#b5e48c"></span>Sphere R=6371.0088 km</td><td>${fmt.km(s.dist_m)}</td><td>error ${s.error_vs_geodesic_m >= 0 ? '+' : ''}${fmt.km(s.error_vs_geodesic_m)} (${(s.error_vs_geodesic_m / g.dist_m * 100).toFixed(3)} %)</td></tr>
      </table>`;
    this.wireQ();
  }

  async los(a, b) {
    const f = +$('#losf').value || 146.94;
    const r = await api('/rf/profile', { lat1: a.lat, lon1: a.lon, lat2: b.lat, lon2: b.lon, h1: +$('#losh1').value || 10, h2: +$('#losh2').value || 2, f, k: +$('#losk').value || 1.3333, eirp: $('#loseirp').value });
    const pts = r.points;
    const ex = this.tiles.exag;
    const res = r.result;
    // 3D: the radio ray (its true height over the curved earth with
    // refraction is los − bulge) and the first Fresnel zone as a tube.
    const N = (p) => this.tiles.geoid.N(p.lat, p.lon);
    const rayPts = pts.map((p) => toECEF(p.lat, p.lon, N(p) + p.los_amsl * ex));
    const ok = res.min_fresnel_clearance >= 0.6;
    this.objs.add(lineMesh(rayPts, ok ? 0x80ffdb : 0xff5d73));
    this.fresnelTube(pts, ex, ok);
    // Profile chart.
    this.chart(pts, res);
    const m = r.basic_loss;
    const rx = r.received_dbm || {};
    const row = (name, v, k, id) => `<tr><td>${name} <button class="q" data-x="${id}">?</button></td><td>${v == null ? '—' : v.toFixed(1) + ' dB'}</td><td>${rx[k] == null ? '' : rx[k].toFixed(1) + ' dBm'}</td></tr>`;
    $('#result').innerHTML = `
      <h3>Path ${fmt.km(res.dist_km * 1000)} · ${f} MHz · k ${res.k.toFixed(3)} · R ${(res.earth_radius_m / 1000).toFixed(1)} km</h3>
      <p>${res.line_of_sight ? 'Line of sight' : 'Blocked'} · min clearance ${res.min_fresnel_clearance.toFixed(2)} F1 at ${res.worst_at_km.toFixed(2)} km · Fresnel obstruction ${res.obstruction_pct.toFixed(0)} % · ${res.sixty_pct_clear ? '60 % rule met' : '60 % rule NOT met'}</p>
      <table><tr><th>Model</th><th>Basic loss</th><th>Received</th></tr>
      ${row('Free space', m.free_space_db, 'free_space_dbm', 'fresnel')}
      ${row('Deygout (P.526 §4.5.2)', m.deygout_db, 'deygout_dbm', 'diffraction')}
      ${row('Bullington (P.526 §4.5.1)', m.bullington_db, 'bullington_dbm', 'diffraction')}
      ${row('ITM / Longley–Rice' + (m.itm_mode ? ' (' + m.itm_mode + ')' : ''), m.itm_db, 'itm_dbm', 'itm')}
      </table>
      <p class="small">Deygout ${res.deygout_edges} edge(s); Bullington v = ${res.bullington_v.toFixed(2)}. Terrain: USGS 3DEP via atlas, orthometric heights. <button class="q" data-x="radio-refraction">k-factor</button></p>`;
    this.wireQ();
  }

  fresnelTube(pts, ex, ok) {
    const ring = 16;
    const pos = [], idx = [];
    const c0 = toECEF(pts[0].lat, pts[0].lon, 0);
    const step = Math.max(1, Math.floor(pts.length / 200));
    const sel = pts.filter((_, i) => i % step === 0 || i === pts.length - 1);
    sel.forEach((p, i) => {
      const N = this.tiles.geoid.N(p.lat, p.lon);
      const c = toECEF(p.lat, p.lon, N + p.los_amsl * ex);
      const q = sel[Math.min(sel.length - 1, i + 1)], o = sel[Math.max(0, i - 1)];
      const ca = toECEF(q.lat, q.lon, N + q.los_amsl * ex), cb = toECEF(o.lat, o.lon, N + o.los_amsl * ex);
      const t = new THREE.Vector3(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]).normalize();
      const up = new THREE.Vector3(...toECEF(p.lat, p.lon, 1)).sub(new THREE.Vector3(...toECEF(p.lat, p.lon, 0))).normalize();
      const side = new THREE.Vector3().crossVectors(t, up).normalize();
      const u2 = new THREE.Vector3().crossVectors(side, t).normalize();
      for (let k = 0; k < ring; k++) {
        const a = 2 * Math.PI * k / ring;
        const v = side.clone().multiplyScalar(Math.cos(a) * p.f1).add(u2.clone().multiplyScalar(Math.sin(a) * p.f1 * ex));
        pos.push(c[0] + v.x - c0[0], c[1] + v.y - c0[1], c[2] + v.z - c0[2]);
      }
      if (i > 0) for (let k = 0; k < ring; k++) {
        const a = (i - 1) * ring + k, b = (i - 1) * ring + (k + 1) % ring, cc = i * ring + k, d = i * ring + (k + 1) % ring;
        idx.push(a, cc, b, b, cc, d);
      }
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: ok ? 0x80ffdb : 0xff5d73, transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false }));
    m.position.set(...c0);
    m.renderOrder = 21;
    m.frustumCulled = false;
    this.objs.add(m);
  }

  chart(pts, res) {
    const cv = $('#profile');
    cv.hidden = false;
    const W = cv.width = cv.clientWidth * devicePixelRatio, H = cv.height = cv.clientHeight * devicePixelRatio;
    const x = cv.getContext('2d');
    const D = pts[pts.length - 1].d;
    let lo = Infinity, hi = -Infinity;
    for (const p of pts) { lo = Math.min(lo, p.g + p.b); hi = Math.max(hi, p.los + p.f1, p.g + p.b); }
    const pad = (hi - lo) * 0.1 + 5;
    lo -= pad; hi += pad;
    const X = (d) => 40 * devicePixelRatio + d / D * (W - 60 * devicePixelRatio);
    const Y = (h) => H - 20 * devicePixelRatio - (h - lo) / (hi - lo) * (H - 30 * devicePixelRatio);
    x.clearRect(0, 0, W, H);
    const css = getComputedStyle(document.body);
    // Fresnel zone and 60 % band.
    x.fillStyle = 'rgba(128,255,219,0.15)';
    x.beginPath();
    pts.forEach((p, i) => (i ? x.lineTo(X(p.d), Y(p.los + p.f1)) : x.moveTo(X(p.d), Y(p.los + p.f1))));
    for (let i = pts.length - 1; i >= 0; i--) x.lineTo(X(pts[i].d), Y(pts[i].los - pts[i].f1));
    x.fill();
    x.strokeStyle = 'rgba(128,255,219,0.5)';
    x.setLineDash([4, 4]);
    x.beginPath();
    pts.forEach((p, i) => (i ? x.lineTo(X(p.d), Y(p.los - 0.6 * p.f1)) : x.moveTo(X(p.d), Y(p.los - 0.6 * p.f1))));
    x.stroke();
    x.setLineDash([]);
    // Terrain with earth bulge.
    x.fillStyle = 'rgba(160,130,90,0.85)';
    x.beginPath();
    x.moveTo(X(0), H);
    pts.forEach((p) => x.lineTo(X(p.d), Y(p.g + p.b)));
    x.lineTo(X(D), H);
    x.fill();
    // Bulge alone.
    x.strokeStyle = 'rgba(255,255,255,0.35)';
    x.beginPath();
    pts.forEach((p, i) => (i ? x.lineTo(X(p.d), Y(lo + p.b)) : x.moveTo(X(p.d), Y(lo + p.b))));
    x.stroke();
    // LOS.
    x.strokeStyle = res.sixty_pct_clear ? '#80ffdb' : '#ff5d73';
    x.lineWidth = 2 * devicePixelRatio;
    x.beginPath();
    x.moveTo(X(0), Y(pts[0].los)); x.lineTo(X(D), Y(pts[pts.length - 1].los));
    x.stroke();
    x.lineWidth = 1;
    x.fillStyle = css.getPropertyValue('--fg') || '#ddd';
    x.font = `${11 * devicePixelRatio}px system-ui`;
    x.fillText(`${hi.toFixed(0)} m`, 2, Y(hi) + 10);
    x.fillText(`${lo.toFixed(0)} m`, 2, Y(lo));
    x.fillText(`${D.toFixed(1)} km`, W - 50 * devicePixelRatio, H - 4);
    x.fillText('terrain + effective-earth bulge · LOS · first Fresnel zone · 60 % line', X(0) + 4, 12 * devicePixelRatio);
  }

  async viewshed(p) {
    const q = { lat: p.lat, lon: p.lon, h: +$('#vsh').value || 10, target: +$('#vst').value || 2, f: +$('#losf').value || 146.94, eirp: +$('#vseirp').value || 0, radius: +$('#vsr').value || 30, k: +$('#losk').value || 1.3333, size: 768 };
    this.status('computing coverage…');
    const r = await api('/rf/viewshed', q, { raw: true });
    const meta = JSON.parse(r.headers.get('X-Viewshed'));
    const bmp = await createImageBitmap(await r.blob(), { premultiplyAlpha: 'none', imageOrientation: 'none' });
    const tex = new THREE.Texture(bmp);
    tex.flipY = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    this.shared.uOv.value = tex;
    this.shared.uOvBounds.value.set(...meta.bounds);
    this.shared.uOvOn.value = 1;
    $('#result').innerHTML = `<h3>Coverage <button class="q" data-x="viewshed">how this works</button></h3>
      <p>${q.radius} km around ${fmt.ll(p.lat, p.lon)}, antenna ${q.h} m AGL (${meta.eye_amsl_m.toFixed(0)} m MSL), receiver ${q.target} m AGL, ${q.f} MHz, k ${q.k.toFixed(3)}.</p>
      <p>${meta.visible_pct.toFixed(1)} % of the area ${q.eirp ? 'above the signal floor' : 'in line of sight'}${meta.partial_dem ? ' · DEM incomplete at the edge' : ''}.</p>
      ${q.eirp ? '<p class="small">Colour: received power, purple −120 dBm → yellow −60 dBm (EIRP − FSPL − J(v) of the dominant ridge).</p>' : ''}`;
    this.wireQ();
    this.status('');
  }

  async horizon(p) {
    const [hz, sun] = await Promise.all([api('/horizon', { lat: p.lat, lon: p.lon, h: 2, max: 80, step: 1, k: +$('#hzk').value || 1.15 }), api('/sun', { lat: p.lat, lon: p.lon, t: new Date(this.time.t).toISOString() })]);
    const cv = $('#profile');
    cv.hidden = false;
    const W = cv.width = cv.clientWidth * devicePixelRatio, H = cv.height = cv.clientHeight * devicePixelRatio;
    const x = cv.getContext('2d');
    x.clearRect(0, 0, W, H);
    const el = hz.horizon.el_deg;
    const top = Math.max(5, ...el) + 1, bot = Math.min(-2, ...el) - 0.5;
    const X = (az) => az / 360 * W, Y = (e) => H - (e - bot) / (top - bot) * H;
    x.fillStyle = 'rgba(120,140,110,0.9)';
    x.beginPath(); x.moveTo(0, H);
    el.forEach((e, i) => x.lineTo(X(i * hz.horizon.step_deg), Y(e)));
    x.lineTo(W, H); x.fill();
    x.strokeStyle = 'rgba(255,255,255,0.4)';
    x.beginPath(); x.moveTo(0, Y(0)); x.lineTo(W, Y(0)); x.stroke();
    x.fillStyle = '#ffd166';
    const s = sun.sun;
    x.beginPath(); x.arc(X(s.azimuth_deg), Y(s.elevation_deg), 5 * devicePixelRatio, 0, 7); x.fill();
    x.fillStyle = '#ddd';
    x.font = `${11 * devicePixelRatio}px system-ui`;
    for (const [a, l] of [[0, 'N'], [90, 'E'], [180, 'S'], [270, 'W']]) x.fillText(l, X(a) + 2, H - 4);
    x.fillText(`horizon from ${fmt.ll(p.lat, p.lon)} · k ${hz.horizon.k} · sun el ${s.elevation_deg.toFixed(2)}° (refracted)`, 4, 12 * devicePixelRatio);
    const ev = sun.events;
    $('#result').innerHTML = `<h3>Horizon <button class="q" data-x="horizon">?</button> <button class="q" data-x="refraction">refraction</button></h3>
      <p>Ground ${hz.ground_m.toFixed(1)} m · highest skyline ${Math.max(...el).toFixed(2)}° · ${hz.horizon.partial ? 'DEM ran out on some radials' : 'all radials complete'}.</p>
      <p>Sun today: rise ${ev.sunrise ? new Date(ev.sunrise).toLocaleTimeString() : '—'}, transit ${new Date(ev.transit).toLocaleTimeString()}, set ${ev.sunset ? new Date(ev.sunset).toLocaleTimeString() : '—'} (sea-level horizon, −0.833°). Civil dusk ${ev.civil_dusk ? new Date(ev.civil_dusk).toLocaleTimeString() : '—'}.</p>`;
    this.wireQ();
  }

  async heights(p) {
    const r = await api('/geoid', { lat: p.lat, lon: p.lon });
    $('#result').innerHTML = `<h3>Heights at ${fmt.ll(p.lat, p.lon)} <button class="q" data-x="geoid">how this works</button></h3>
      <table>
      <tr><td>Orthometric H (≈ MSL, NAVD88)</td><td>${r.orthometric_m != null ? r.orthometric_m.toFixed(2) + ' m' : '—'}</td></tr>
      <tr><td>Geoid undulation N (EGM2008)</td><td>${r.egm2008_n_m.toFixed(3)} m</td></tr>
      <tr><td>Geoid undulation N (EGM96)</td><td>${r.egm96_n_m != null ? r.egm96_n_m.toFixed(3) + ' m' : '—'}</td></tr>
      <tr><td>Ellipsoidal h = H + N (what GPS reports)</td><td>${r.ellipsoidal_m != null ? r.ellipsoidal_m.toFixed(2) + ' m' : '—'}</td></tr>
      </table><p class="small">${esc(r.note || '')}</p>`;
    this.wireQ();
  }

  async geoidSurface(on) {
    if (this.geoidMesh) { this.scene.remove(this.geoidMesh); this.geoidMesh.geometry.dispose(); this.geoidMesh = null; }
    this.tiles.group.visible = !on;
    if (!on) return;
    const g = this.tiles.geoid.g;
    if (!g) return;
    const ex = +$('#geoidx').value || 5000;
    const pos = [], col = [], idx = [];
    const step = 2;
    const cols = Math.floor(360 / step) + 1, rows = Math.floor(180 / step) + 1;
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const lat = 90 - j * step, lon = -180 + i * step;
      const N = this.tiles.geoid.N(lat, lon);
      pos.push(...toECEF(lat, lon, N * ex));
      const t = (N + 107) / 192;
      col.push(Math.min(1, 2 * t), 0.35 + 0.4 * (1 - Math.abs(t - 0.5) * 2), Math.min(1, 2 * (1 - t)));
    }
    for (let j = 0; j < rows - 1; j++) for (let i = 0; i < cols - 1; i++) { const a = j * cols + i, b = a + 1, c = a + cols, d = c + 1; idx.push(a, c, b, b, c, d); }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    this.geoidMesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true }));
    this.scene.add(this.geoidMesh);
    $('#result').innerHTML = `<h3>EGM2008 geoid, exaggerated ×${ex} <button class="q" data-x="geoid">how this works</button></h3><p>Blue: geoid below the ellipsoid (lowest −106 m, Indian Ocean); red: above (highest +85 m, New Guinea).</p>`;
    this.wireQ();
  }

  // Satellites (SGP4 in Go), refreshed every 2 s of wall time.
  async refreshSats(t) {
    const group = $('#satgroup').value;
    if (group === 'off') { this.satGroup.clear(); return; }
    const r = await api('/sats/positions', { group, t: new Date(t).toISOString() });
    this.satGroup.clear();
    const pos = [], col = [];
    for (const s of r.satellites) {
      pos.push(...toECEF(s.lat, s.lon, s.alt_km * 1000));
      col.push(...(s.sunlit ? [1, 1, 0.8] : [0.45, 0.5, 0.7]));
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    const pts = new THREE.Points(g, new THREE.PointsMaterial({ size: 4, sizeAttenuation: false, vertexColors: true }));
    pts.frustumCulled = false;
    this.satGroup.add(pts);
    this.sats = r.satellites;
    $('#satinfo').textContent = `${r.satellites.length} satellites · yellow = sunlit`;
    const iss = r.satellites.find((s) => s.norad === 25544) || r.satellites[0];
    if (iss) {
      const tr = await api('/sats/track', { group, norad: iss.norad, t: new Date(t).toISOString(), minutes: 190, step: 30 });
      const tk = tr.tracks[0];
      if (tk) this.satGroup.add(lineMesh(tk.track.map((s) => toECEF(s.lat, s.lon, s.alt_km * 1000)), 0xffd166));
      $('#satinfo').textContent += ` · track: ${iss.name} (TLE ${iss.tle_age_days.toFixed(1)} d old)`;
    }
  }

  timeChanged() { this.satFetch = 0; this.readFetch = 0; }

  async tick(now, t) {
    if (now - this.satFetch > 2000) {
      this.satFetch = now;
      this.refreshSats(t).catch((e) => { $('#satinfo').textContent = e.message; });
    }
    if (now - this.readFetch > 1500) {
      this.readFetch = now;
      const v = this.view;
      Promise.all([api('/sun', { lat: v.lat, lon: v.lon, t: new Date(t).toISOString() }), api('/moon', { lat: v.lat, lon: v.lon, t: new Date(t).toISOString() })])
        .then(([s, m]) => {
          const S = s.sun, M = m.moon;
          $('#readout').innerHTML = `At view centre ${fmt.ll(v.lat, v.lon)}<br>
            Sun az ${S.azimuth_deg.toFixed(2)}° el ${S.elevation_deg.toFixed(2)}° (refraction ${(S.refraction_deg * 60).toFixed(1)}′) · EoT ${S.eot_min.toFixed(1)} min <button class="q" data-x="sun">?</button><br>
            Moon az ${M.azimuth_deg.toFixed(2)}° el ${M.elevation_deg.toFixed(2)}° · ${M.phase_name}, ${(M.illuminated_fraction * 100).toFixed(1)} % lit · ${Math.round(M.topo_distance_km).toLocaleString()} km <button class="q" data-x="moon">?</button><br>
            ΔT ${s.delta_t_s.toFixed(1)} s · subsolar ${fmt.ll(S.subsolar_lat, S.subsolar_lon)} <button class="q" data-x="earth-orientation">?</button>`;
          this.wireQ();
        }).catch(() => {});
    }
  }

  async loadExplains() {
    try {
      this.explains = await api('/explain');
      const list = $('#explainlist');
      list.innerHTML = this.explains.map((e) => `<button class="link" data-x="${e.id}">${esc(e.title)}</button>`).join('');
      this.wireQ();
    } catch { /* offline */ }
  }

  wireQ() {
    for (const b of document.querySelectorAll('[data-x]')) b.onclick = () => this.explain(b.dataset.x);
  }

  explain(id) {
    const e = (this.explains || []).find((x) => x.id === id);
    if (!e) return;
    $('#drawer').classList.add('open');
    $('#drawerbody').innerHTML = `<h2>${esc(e.title)}</h2>
      <p>${esc(e.plain)}</p>
      <h4>Equations</h4><ul class="eq">${e.equations.map((q) => `<li><code>${esc(q)}</code></li>`).join('')}</ul>
      <h4>Stated accuracy</h4><p>${esc(e.accuracy)}</p>
      <h4>Measured here</h4><p>${esc(e.validation)}</p>
      <h4>Sources</h4><ul>${e.sources.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
      <p class="small">Code: ${esc(e.code)}</p>`;
  }
}

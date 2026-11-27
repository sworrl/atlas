// One canvas chart for elevation profiles, RF path profiles and pass plots.
// Two-way hover linking (onHover / setCursor) and drag-to-select a range.

import { el } from "../core/util.js";

// series: [{y: number[], color, width, fill (colour or null), dash, label, band: [lo[], hi[]]}]
export class Chart {
  constructor(host, opts = {}) {
    this.host = host;
    this.opts = opts;
    this.wrap = el("div.chart");
    this.cv = el("canvas", { role: "img", "aria-label": opts.label || "Chart" });
    this.tip = el("div.tip", { hidden: true });
    this.wrap.append(this.cv, this.tip);
    host.append(this.wrap);
    this.x = []; this.series = []; this.cursor = null; this.sel = null;
    this.pad = { l: 52, r: 12, t: 10, b: 24 };
    const ro = new ResizeObserver(() => this.draw());
    ro.observe(this.wrap);
    let dragging = null;
    this.cv.addEventListener("pointermove", (e) => {
      const i = this.indexAt(e.offsetX);
      if (i == null) return;
      if (dragging != null) { this.sel = [Math.min(dragging, i), Math.max(dragging, i)]; }
      this.cursor = i;
      this.draw();
      this.showTip(i, e.offsetX);
      this.opts.onHover?.(i);
    });
    this.cv.addEventListener("pointerleave", () => { this.cursor = null; this.tip.hidden = true; this.draw(); this.opts.onHover?.(null); });
    this.cv.addEventListener("pointerdown", (e) => { dragging = this.indexAt(e.offsetX); this.sel = null; this.cv.setPointerCapture(e.pointerId); });
    this.cv.addEventListener("pointerup", () => {
      if (dragging != null && this.sel && this.sel[1] - this.sel[0] > 1) this.opts.onSelect?.(this.sel);
      else { this.sel = null; this.opts.onSelect?.(null); }
      dragging = null; this.draw();
    });
  }
  set(x, series, opts = {}) { this.x = x; this.series = series; this.sel = null; Object.assign(this.opts, opts); this.draw(); }
  indexAt(px) {
    const w = this.wrap.clientWidth - this.pad.l - this.pad.r;
    if (!this.x.length || w <= 0) return null;
    const x0 = this.x[0], x1 = this.x[this.x.length - 1];
    const xv = x0 + ((px - this.pad.l) / w) * (x1 - x0);
    let lo = 0, hi = this.x.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (this.x[m] < xv) lo = m; else hi = m; }
    return Math.abs(this.x[lo] - xv) < Math.abs(this.x[hi] - xv) ? lo : hi;
  }
  xPx(v) { const w = this.wrap.clientWidth - this.pad.l - this.pad.r; const x0 = this.x[0], x1 = this.x[this.x.length - 1]; return this.pad.l + ((v - x0) / (x1 - x0 || 1)) * w; }
  setCursor(i) { this.cursor = i; this.draw(); if (i == null) this.tip.hidden = true; else this.showTip(i, this.xPx(this.x[i])); }
  showTip(i, px) {
    const t = this.opts.tip?.(i);
    if (!t) { this.tip.hidden = true; return; }
    this.tip.hidden = false;
    this.tip.textContent = t;
    this.tip.style.left = Math.min(px + 10, this.wrap.clientWidth - this.tip.offsetWidth - 4) + "px";
    this.tip.style.top = "4px";
  }
  draw() {
    const W = this.wrap.clientWidth, H = this.wrap.clientHeight;
    if (!W || !H) return;
    const dpr = devicePixelRatio || 1;
    this.cv.width = W * dpr; this.cv.height = H * dpr;
    const g = this.cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const cs = getComputedStyle(document.documentElement);
    const ink = cs.getPropertyValue("--muted").trim() || "#666", line = cs.getPropertyValue("--line").trim() || "#ccc";
    if (!this.x.length) { g.fillStyle = ink; g.font = "13px system-ui"; g.fillText(this.opts.empty || "Nothing to show yet.", 12, 24); return; }
    let ymin = Infinity, ymax = -Infinity;
    for (const s of this.series) {
      for (const arr of [s.y, ...(s.band || [])]) for (const v of arr || []) if (v != null && isFinite(v)) { ymin = Math.min(ymin, v); ymax = Math.max(ymax, v); }
    }
    if (!isFinite(ymin)) return;
    const span = ymax - ymin || 1;
    ymin -= span * 0.06; ymax += span * 0.08;
    const { l, r, t, b } = this.pad;
    const ph = H - t - b;
    const X = (v) => this.xPx(v), Y = (v) => t + ph - ((v - ymin) / (ymax - ymin)) * ph;
    this.Y = Y;
    // grid + axes
    g.strokeStyle = line; g.fillStyle = ink; g.font = "11px system-ui"; g.lineWidth = 1;
    const fy = this.opts.fmtY || ((v) => Math.round(v));
    for (let k = 0; k <= 4; k++) {
      const v = ymin + ((ymax - ymin) * k) / 4, y = Y(v);
      g.beginPath(); g.moveTo(l, y); g.lineTo(W - r, y); g.stroke();
      g.fillText(fy(v), 4, y + 4);
    }
    const fx = this.opts.fmtX || ((v) => v.toFixed(1));
    for (let k = 0; k <= 5; k++) {
      const v = this.x[0] + ((this.x[this.x.length - 1] - this.x[0]) * k) / 5;
      const txt = fx(v);
      g.fillText(txt, Math.max(l, Math.min(W - r - 40, X(v) - 14)), H - 6);
    }
    if (this.sel) {
      g.fillStyle = "rgba(31,98,196,.12)";
      g.fillRect(X(this.x[this.sel[0]]), t, X(this.x[this.sel[1]]) - X(this.x[this.sel[0]]), ph);
    }
    for (const s of this.series) {
      if (s.band) {
        const [lo, hi] = s.band;
        g.beginPath();
        this.x.forEach((xv, i) => (i ? g.lineTo(X(xv), Y(hi[i])) : g.moveTo(X(xv), Y(hi[i]))));
        for (let i = this.x.length - 1; i >= 0; i--) g.lineTo(X(this.x[i]), Y(lo[i]));
        g.closePath(); g.fillStyle = s.fill || "rgba(47,191,113,.18)"; g.fill();
        if (s.color) { g.strokeStyle = s.color; g.lineWidth = 1; g.setLineDash(s.dash || []); g.stroke(); g.setLineDash([]); }
        continue;
      }
      g.beginPath();
      let started = false;
      this.x.forEach((xv, i) => {
        const v = s.y[i];
        if (v == null || !isFinite(v)) { started = false; return; }
        if (!started) { g.moveTo(X(xv), Y(v)); started = true; } else g.lineTo(X(xv), Y(v));
      });
      if (s.fill) {
        g.lineTo(X(this.x[this.x.length - 1]), H - b); g.lineTo(X(this.x[0]), H - b); g.closePath();
        g.fillStyle = s.fill; g.fill();
        g.beginPath();
        this.x.forEach((xv, i) => (i ? g.lineTo(X(xv), Y(s.y[i])) : g.moveTo(X(xv), Y(s.y[i]))));
      }
      g.strokeStyle = s.color || "#1f62c4"; g.lineWidth = s.width || 1.5; g.setLineDash(s.dash || []); g.stroke(); g.setLineDash([]);
    }
    for (const m of this.opts.markers || []) {
      g.fillStyle = m.color || "#d7301f";
      g.beginPath(); g.arc(X(this.x[m.i]), Y(m.y), 3.5, 0, 7); g.fill();
    }
    if (this.cursor != null && this.x[this.cursor] != null) {
      const xc = X(this.x[this.cursor]);
      g.strokeStyle = "#d7301f"; g.lineWidth = 1; g.beginPath(); g.moveTo(xc, t); g.lineTo(xc, H - b); g.stroke();
    }
    // legend
    let lx = l + 6;
    for (const s of this.series) {
      if (!s.label) continue;
      g.fillStyle = s.color || s.fill || "#1f62c4"; g.fillRect(lx, t + 2, 10, 3);
      g.fillStyle = ink; g.fillText(s.label, lx + 14, t + 8);
      lx += g.measureText(s.label).width + 28;
    }
  }
}

// Share link and embed code; PNG of the view at 1x/2x/4x with title,
// legend, scale, north arrow and attribution burned in; print layout through
// the browser print dialog (Save as PDF works there).

import { state, ctx } from "../core/state.js";
import { el, copyText, download, $ } from "../core/util.js";
import { openModal, closeModal } from "../ui/panels.js";
import { toast } from "../ui/toast.js";
import { visibleAttributions } from "../ui/status.js";
import { layerName } from "../core/catalog.js";
import { BUILTIN } from "../ui/legend.js";
import { colorOf } from "../map/poi.js";
import { poiLayer } from "../core/catalog.js";
import { DIST_UNITS } from "../core/units.js";
import { encode } from "../core/urlstate.js";

export function shareUrl() {
  const u = new URL(location.href);
  u.hash = encode();
  u.searchParams.delete("key");
  return u.toString();
}

export function openShare() {
  openModal("Share this view", (b) => {
    const url = shareUrl();
    const embed = `<iframe src="${url}" width="800" height="600" style="border:0" title="Atlas map" allow="geolocation; fullscreen"></iframe>`;
    b.append(
      el("p", "The link holds the whole view: camera, basemap, layers and their opacity, time and selection. It never contains a key."),
      el("label.stack", "Link", el("input", { type: "text", readonly: true, value: url, id: "shareLink", onfocus: (e) => e.target.select() })),
      el("div.actions", el("button.primary", { type: "button", "data-act": "copy-link", onclick: async () => toast((await copyText(url)) ? "Link copied." : "Could not copy.") }, "Copy link")),
      el("label.stack", "Embed code", el("textarea", { readonly: true, rows: 3, id: "shareEmbed", onfocus: (e) => e.target.select() }, embed)),
      el("div.actions", el("button", { type: "button", "data-act": "copy-embed", onclick: async () => toast((await copyText(embed)) ? "Embed code copied." : "Could not copy.") }, "Copy embed code")),
    );
  });
}

function scaleInfo(widthPx) {
  const map = ctx.map;
  const y = map.getContainer().clientHeight / 2;
  const m = map.unproject([0, y]).distanceTo(map.unproject([100, y]));
  const metric = state.settings.units === "metric";
  const unit = metric ? (m < 1000 ? "m" : "km") : state.settings.units === "nautical" ? "nmi" : (m < 1609 ? "ft" : "mi");
  const v = m / DIST_UNITS[unit];
  const p = 10 ** Math.floor(Math.log10(v));
  const nice = [5, 2, 1].map((k) => k * p).find((x) => x <= v) || v;
  return { px: (nice / v) * 100, label: `${nice} ${unit}` };
}

function legendEntries() {
  const out = [];
  for (const o of state.overlays.filter((x) => x.visible !== false)) {
    if (o.id.startsWith("poi:")) out.push({ color: colorOf(poiLayer(o.id.slice(4))), label: layerName(o.id) });
    else {
      const d = BUILTIN[o.id];
      out.push({ ramp: d?.type === "ramp" ? d.stops.map((s) => s[1]) : null, color: d?.cats?.[0]?.[0] || "#888", label: layerName(o.id) + (d?.units ? ` (${d.units})` : "") });
    }
  }
  return out;
}

// Render the current view to a canvas at `scale` with overlays burned in.
export async function renderImage(opts = {}) {
  const map = ctx.map;
  const scale = opts.scale || 1;
  const cssW = map.getContainer().clientWidth, cssH = map.getContainer().clientHeight;
  const oldPR = map.getPixelRatio();
  if (scale !== oldPR) {
    map.setPixelRatio(scale);
    await new Promise((r) => { map.once("idle", r); setTimeout(r, 8000); });
  }
  const shot = await new Promise((resolve) => {
    map.once("render", () => {
      const c = document.createElement("canvas");
      const src = map.getCanvas();
      c.width = Math.round(cssW * scale); c.height = Math.round(cssH * scale);
      c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
      resolve(c);
    });
    map.triggerRepaint();
  });
  if (scale !== oldPR) map.setPixelRatio(oldPR);
  const g = shot.getContext("2d");
  const W = shot.width, H = shot.height, s = scale;
  g.textBaseline = "middle";
  const attr = "Atlas | " + visibleAttributions().join(" | ");
  if (opts.attribution !== false) {
    const h = 22 * s;
    g.fillStyle = "rgba(255,255,255,.88)"; g.fillRect(0, H - h, W, h);
    g.fillStyle = "#111"; g.font = `${11 * s}px system-ui, sans-serif`;
    let t = attr;
    while (g.measureText(t).width > W - 16 * s && t.length > 10) t = t.slice(0, -4) + "...";
    g.fillText(t, 8 * s, H - h / 2);
  }
  if (opts.title) {
    g.fillStyle = "rgba(255,255,255,.9)"; g.font = `600 ${18 * s}px system-ui, sans-serif`;
    const tw = g.measureText(opts.title).width;
    g.fillRect(12 * s, 12 * s, tw + 24 * s, 34 * s);
    g.fillStyle = "#111"; g.fillText(opts.title, 24 * s, 29 * s);
  }
  if (opts.scaleBar !== false) {
    const sc = scaleInfo();
    const x = 16 * s, y = H - 40 * s;
    g.fillStyle = "rgba(255,255,255,.85)"; g.fillRect(x - 6 * s, y - 16 * s, sc.px * s + 60 * s, 26 * s);
    g.strokeStyle = "#111"; g.lineWidth = 2 * s;
    g.beginPath(); g.moveTo(x, y - 6 * s); g.lineTo(x, y); g.lineTo(x + sc.px * s, y); g.lineTo(x + sc.px * s, y - 6 * s); g.stroke();
    g.fillStyle = "#111"; g.font = `${11 * s}px system-ui`; g.fillText(sc.label, x + sc.px * s + 6 * s, y - 3 * s);
  }
  if (opts.north !== false) {
    const cx = W - 34 * s, cy = 40 * s;
    g.save(); g.translate(cx, cy); g.rotate((-map.getBearing() * Math.PI) / 180);
    g.fillStyle = "rgba(255,255,255,.85)"; g.beginPath(); g.arc(0, 0, 20 * s, 0, 7); g.fill();
    g.fillStyle = "#d23"; g.beginPath(); g.moveTo(0, -15 * s); g.lineTo(6 * s, 2 * s); g.lineTo(-6 * s, 2 * s); g.fill();
    g.fillStyle = "#111"; g.beginPath(); g.moveTo(0, 15 * s); g.lineTo(6 * s, 2 * s); g.lineTo(-6 * s, 2 * s); g.fill();
    g.restore();
    g.fillStyle = "#111"; g.font = `bold ${10 * s}px system-ui`; g.fillText("N", cx - 3 * s, cy - 26 * s);
  }
  if (opts.legend !== false) {
    const ents = legendEntries();
    if (ents.length) {
      const lh = 18 * s, w = 230 * s, h = ents.length * lh + 14 * s;
      const x = W - w - 12 * s, y = H - h - 32 * s;
      g.fillStyle = "rgba(255,255,255,.9)"; g.fillRect(x, y, w, h);
      g.font = `${11 * s}px system-ui`;
      ents.forEach((e, i) => {
        const yy = y + 7 * s + i * lh + lh / 2;
        if (e.ramp) { e.ramp.forEach((c, k) => { g.fillStyle = c; g.fillRect(x + 8 * s + (k * 24 * s) / e.ramp.length, yy - 5 * s, 24 * s / e.ramp.length + 1, 10 * s); }); }
        else { g.fillStyle = e.color; g.fillRect(x + 8 * s, yy - 5 * s, 24 * s, 10 * s); }
        g.fillStyle = "#111"; g.fillText(e.label.slice(0, 34), x + 40 * s, yy);
      });
    }
  }
  window.__atlasExport = { width: W, height: H, attribution: attr };
  return shot;
}

export function openExport() {
  openModal("Save image or print", (b) => {
    const o = { scale: 2, title: "", legend: true, scaleBar: true, north: true, attribution: true, paper: "letter", orient: "landscape" };
    const cb = (k, label) => el("label.row", el("input", { type: "checkbox", checked: o[k], onchange: (e) => { o[k] = e.target.checked; } }), label);
    b.append(
      el("label.stack", "Title (optional)", el("input", { type: "text", oninput: (e) => { o.title = e.target.value; } })),
      el("label.row", "Size", el("select", { "data-export": "scale", onchange: (e) => { o.scale = +e.target.value; } }, ...[1, 2, 4].map((v) => el("option", { value: v, selected: v === 2 }, `${v}x`)))),
      cb("legend", "Legend"), cb("scaleBar", "Scale bar"), cb("north", "North arrow"), cb("attribution", "Attribution (required for most layers)"),
      el("div.actions", el("button.primary", { type: "button", "data-act": "save-png", onclick: async (e) => {
        e.target.disabled = true;
        try {
          const c = await renderImage(o);
          c.toBlob((blob) => { download(`atlas-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.png`, blob); toast(`Saved a ${c.width} by ${c.height} image.`); }, "image/png");
        } finally { e.target.disabled = false; }
      } }, "Save PNG")),
      el("h3", "Print layout"),
      el("label.row", "Paper", el("select", { onchange: (e) => { o.paper = e.target.value; } }, el("option", { value: "letter" }, "Letter"), el("option", { value: "A4" }, "A4")),
        el("select", { onchange: (e) => { o.orient = e.target.value; } }, el("option", { value: "landscape" }, "Landscape"), el("option", { value: "portrait" }, "Portrait"))),
      el("div.actions", el("button", { type: "button", "data-act": "print", onclick: () => printLayout(o) }, "Print")),
      el("p", el("small", "Choose Save as PDF in the print dialog for a PDF.")),
    );
  });
}

export async function printLayout(o = {}) {
  const c = await renderImage({ ...o, scale: 2, title: "", legend: true });
  const sheet = $("#printsheet");
  sheet.innerHTML = "";
  let st = document.getElementById("pagesize");
  if (!st) { st = document.createElement("style"); st.id = "pagesize"; document.head.append(st); }
  st.textContent = `@media print { @page { size: ${o.paper || "letter"} ${o.orient || "landscape"}; } }`;
  const cc = ctx.map.getCenter();
  sheet.append(
    el("h1", o.title || "Atlas map"),
    el("img.map", { src: c.toDataURL("image/png"), alt: "Map" }),
    el("div.foot", el("span", `Centre ${cc.lat.toFixed(5)}, ${cc.lng.toFixed(5)}. Zoom ${ctx.map.getZoom().toFixed(1)}. ${new Date().toLocaleString()}`), el("span", visibleAttributions().join(" | "))),
  );
  closeModal();
  if (!o.noDialog) setTimeout(() => window.print(), 100);
  return sheet;
}

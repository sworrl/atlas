// UI theme: light, dark, auto, or a SpectraNode console skin. A skin sets the
// UI colour tokens and picks the matching skin-* map style.

import { state, on } from "../core/state.js";

// [scheme, background, panel, panel2, accent, mono] from SpectraNode console theme.js
export const SKINS = {
  ot8: ["dark", "#241062", "#212859", "#b05a08", "#ffe14a"], classic: ["dark", "#111215", "#17181c", "#1d1f24", "#f2a33a"],
  "classic-light": ["light", "#e9e5dc", "#f5f2eb", "#ebe6db", "#a65d00"],
  w95: ["light", "#008080", "#c0c0c0", "#000080", "#000080"], w98: ["light", "#008080", "#c0c0c0", "#000080", "#1084d0"],
  wme: ["light", "#3a6ea5", "#d4d0c8", "#0a246a", "#0a246a"], wxp: ["light", "#3e86e8", "#ece9d8", "#2a6ef0", "#3d953d"],
  rave: ["dark", "#140726", "#140726", "#2a0a4a", "#ff4fe6"], retro: ["dark", "#2a0640", "#000080", "#000060", "#00ff00", "mono"],
  unleashed: ["dark", "#1f2937", "#1f2937", "#111827", "#22d3ee"], vhs: ["dark", "#0d0d14", "#161625", "#160020", "#e74c3c", "mono"],
  deep: ["dark", "#020a10", "#081828", "#0e2030", "#00bcd4"], phosphor: ["dark", "#0c0800", "#181000", "#221800", "#ffb84d", "mono"],
  matrix: ["dark", "#000200", "#050e05", "#081408", "#00ff41", "mono"], midnight: ["dark", "#06001a", "#0e0628", "#160a38", "#a78bfa"],
  ghost: ["dark", "#040404", "#0e0e0e", "#1a1a1a", "#d0d0d0", "mono"], "nbvs-dark": ["dark", "#2a2a2a", "#3a3a3a", "#4a4a4a", "#ef4444"],
  "nbvs-light": ["light", "#f9fafb", "#ffffff", "#f3f4f6", "#dc2626"], aurora: ["dark", "#030618", "#080e28", "#0e1638", "#00e5ff"],
  ember: ["dark", "#100800", "#1e1000", "#2a1600", "#ff6b00"], prism: ["dark", "#0e0018", "#0e0018", "#160028", "#ff4ff0"],
  "sat-cyan": ["dark", "#0c0a09", "#1c1917", "#292524", "#22d3ee"], "sat-crimson": ["dark", "#0c0a09", "#1c1917", "#292524", "#f43f5e"],
  "sat-emerald": ["dark", "#0c0a09", "#1c1917", "#292524", "#34d399"], "sat-rainbow": ["dark", "#0c0a09", "#1c1917", "#292524", "#3b82f6"],
  wm: ["dark", "#0a0a0f", "#15151f", "#1a1a24", "#5865f2"],
};

const hex = (h) => { h = h.replace("#", ""); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); };
const toHex = (c) => "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
const mix = (a, b, t) => toHex(hex(a).map((v, i) => v + (hex(b)[i] - v) * t));
const lum = (h) => { const c = hex(h); return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; };

export function skinVars(id) {
  const s = SKINS[id];
  if (!s) return null;
  const [scheme, bg, panel, panel2, accent] = s;
  const dark = scheme === "dark";
  const ink = dark ? mix("#ebebf0", accent, 0.15) : "#16181f";
  return {
    "--bg": bg, "--panel": panel, "--panel2": panel2 === accent ? mix(panel, ink, 0.08) : panel2, "--ink": ink,
    "--muted": mix(ink, panel, 0.42), "--line": mix(panel, ink, 0.16), "--accent": accent,
    "--accent-ink": lum(accent) > 0.55 ? "#111111" : "#ffffff", "--chip": mix(panel, ink, 0.09),
  };
}

const VARS = ["--bg", "--panel", "--panel2", "--ink", "--muted", "--line", "--accent", "--accent-ink", "--chip"];

export function applyTheme() {
  const t = state.settings.theme;
  const root = document.documentElement;
  for (const v of VARS) root.style.removeProperty(v);
  let scheme;
  if (t.startsWith("skin-")) {
    const id = t.slice(5);
    const vars = skinVars(id);
    scheme = SKINS[id]?.[0] || "dark";
    if (vars) for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
    root.dataset.skin = id;
  } else {
    delete root.dataset.skin;
    scheme = t === "auto" ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : t;
  }
  root.dataset.theme = scheme;
}

export function install() {
  applyTheme();
  on("settings", (k) => { if (k === "theme") applyTheme(); });
  matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => { if (state.settings.theme === "auto") applyTheme(); });
}

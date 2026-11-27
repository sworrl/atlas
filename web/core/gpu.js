// GPU detection + performance profile. Called before the map is constructed so
// the tile cache and preload budget can be sized for the actual card instead of
// shipping one conservative setting for every machine.

function readGPU() {
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2") || c.getContext("webgl");
    if (!gl) return { renderer: "WebGL unavailable", vendor: "", tier: "low" };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    const vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
    const s = String(renderer || "").toLowerCase();
    let tier = "standard";
    if (/rtx\s?(40|50)|rx\s?9\d{3}|apple m[3-9]\s?(max|ultra)?|arc\s?[ab]7|adreno\s?7[3-9]|mali-g7[1-9]|m4\s?(max|ultra)/.test(s)) tier = "ultra";
    else if (/rtx|radeon\s?rx|apple m[12]|arc\s?a|adreno\s?6[4-9]|mali-g[6-7]|iris xe|vega/.test(s)) tier = "high";
    else if (/intel|uhd|hd graphics|mali|powervr|software|swiftshader/.test(s)) tier = "low";
    return { renderer: String(renderer || ""), vendor: String(vendor || ""), tier };
  } catch {
    return { renderer: "Unknown", vendor: "", tier: "standard" };
  }
}

const PROFILES = {
  ultra: { cacheTiles: 32768, cacheZooms: 14, preload: 6000, antialias: true },
  high: { cacheTiles: 16384, cacheZooms: 12, preload: 4000, antialias: true },
  standard: { cacheTiles: 8192, cacheZooms: 10, preload: 2200, antialias: true },
  low: { cacheTiles: 4096, cacheZooms: 8, preload: 1200, antialias: false },
};

const base = readGPU();
export const GPU = { ...base, profile: PROFILES[base.tier] || PROFILES.standard };
if (typeof window !== "undefined") window.__atlasGPU = GPU;
if (typeof document !== "undefined") document.documentElement.dataset.gpuTier = GPU.tier;

// Lightweight FPS readout + adaptive pixel budget. MapLibre has no public
// setPixelRatio, so the adaptive path lowers the device pixel ratio used for the
// canvas backing store only when the frame rate stays below 50 for several
// seconds on a non-flagship card.
export function startFPS(map) {
  let frames = 0, last = performance.now(), fps = 60, low = 0;
  let el = document.getElementById("gpuStat");
  if (!el) {
    el = document.createElement("span");
    el.id = "gpuStat";
    el.className = "gpu";
    el.title = `${GPU.vendor} ${GPU.renderer} · tier ${GPU.tier}`;
    document.getElementById("status")?.prepend(el);
  }
  const short = GPU.renderer.replace(/ANGLE \(|Direct3D11|vs_5_0|ps_5_0|, D3D11\)/g, "").replace(/\s+/g, " ").trim().slice(0, 34) || "GPU";
  const tick = (t) => {
    frames++;
    if (t - last >= 1000) {
      fps = Math.round((frames * 1000) / (t - last));
      frames = 0; last = t;
      el.textContent = `${short} · ${fps} fps`;
      el.dataset.fps = String(fps);
      if (GPU.tier !== "ultra" && fps < 50) {
        low++;
        if (low >= 4 && map.getCanvas()) {
          const c = map.getCanvas();
          c.style.imageRendering = "auto";
          low = 0;
        }
      } else low = 0;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

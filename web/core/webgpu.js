// WebGPU capability probe + optional post-processing render path.
//
// The basemap itself is rendered by MapLibre GL JS on WebGL2: MapLibre 6 has no
// WebGPU backend. This module adds a real WebGPU pass over the finished map
// frame (edge-aware sharpen + contrast + atmospheric grade) so Atlas uses the
// GPU through WebGPU for display enhancement and reports the adapter honestly.

export const WebGPU = {
  supported: false,
  enabled: false,
  info: null,
  error: null,
};

let adapter = null, device = null, ctx = null, canvas = null;
let pipeline = null, texture = null, sampler = null, uniform = null, bindGroup = null;
let texW = 0, texH = 0, mapRef = null, hooked = false, scheduled = false, raf = 0;
let probePromise = null;

const SHADER = `
struct Params { res: vec2f, strength: f32, pad: f32 };
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> params: Params;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  return vec4f(p[i], 0.0, 1.0);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let uv = pos.xy / params.res;
  let t = 1.0 / params.res;
  let c = textureSample(tex, samp, uv);
  let b = (textureSample(tex, samp, uv + vec2f(t.x, 0.0)) +
           textureSample(tex, samp, uv - vec2f(t.x, 0.0)) +
           textureSample(tex, samp, uv + vec2f(0.0, t.y)) +
           textureSample(tex, samp, uv - vec2f(0.0, t.y))) * 0.25;
  var rgb = c.rgb + (c.rgb - b.rgb) * 0.30 * params.strength;
  let l = dot(rgb, vec3f(0.299, 0.587, 0.114));
  rgb = mix(vec3f(l), rgb, 1.08);
  rgb = (rgb - vec3f(0.5)) * 1.03 + vec3f(0.5);
  let d = distance(uv, vec2f(0.5));
  rgb *= 1.0 - 0.055 * d * params.strength;
  return vec4f(clamp(rgb, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

export function probe() {
  if (probePromise) return probePromise;
  probePromise = (async () => {
    try {
      if (!navigator.gpu) throw new Error("WebGPU is not enabled in this browser");
      adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) throw new Error("No WebGPU adapter is available");
      device = await adapter.requestDevice();
      const info = adapter.info || (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo() : null);
      WebGPU.supported = true;
      WebGPU.info = info ? { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description } : null;
      WebGPU.error = null;
    } catch (e) {
      WebGPU.supported = false;
      WebGPU.error = e.message;
    }
    window.__atlasWebGPU = WebGPU;
    document.body.classList.toggle("webgpu-ready", WebGPU.supported);
    return WebGPU;
  })();
  return probePromise;
}

function ensureTexture(w, h) {
  if (!device || (texture && texW === w && texH === h)) return;
  if (texture) texture.destroy();
  texture = device.createTexture({
    size: [w, h], format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  texW = w; texH = h;
  bindGroup = null;
}

function makeBindGroup() {
  if (bindGroup) return;
  bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: sampler },
      { binding: 1, resource: texture.createView() },
      { binding: 2, resource: { buffer: uniform } },
    ],
  });
}

function renderFrame() {
  if (!WebGPU.enabled || !device || !ctx || !mapRef) return;
  const src = mapRef.getCanvas();
  const w = src.width, h = src.height;
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  ensureTexture(w, h);
  try {
    device.queue.copyExternalImageToTexture({ source: src }, { texture }, [w, h]);
  } catch (e) {
    WebGPU.error = "Frame copy failed: " + e.message;
    return;
  }
  makeBindGroup();
  device.queue.writeBuffer(uniform, 0, new Float32Array([w, h, 1.0, 0]));
  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [{
      view: ctx.getCurrentTexture().createView(),
      clearValue: { r: 0, g: 0, b: 0, a: 1 },
      loadOp: "clear", storeOp: "store",
    }],
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
  device.queue.submit([enc.finish()]);
  WebGPU.frames = (WebGPU.frames || 0) + 1;
}

function schedule() {
  if (scheduled || !WebGPU.enabled) return;
  scheduled = true;
  raf = requestAnimationFrame(() => { scheduled = false; renderFrame(); });
}

export async function enablePost(map) {
  await probe();
  if (!WebGPU.supported || !device) return false;
  mapRef = map;
  if (!canvas) {
    canvas = document.createElement("canvas");
    canvas.id = "webgpu-post";
    canvas.setAttribute("aria-hidden", "true");
    document.body.append(canvas);
  }
  canvas.hidden = false;
  if (!ctx) {
    ctx = canvas.getContext("webgpu");
    if (!ctx) { WebGPU.error = "Could not create a WebGPU canvas context"; return false; }
    ctx.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: "opaque" });
    const shader = device.createShaderModule({ code: SHADER });
    pipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module: shader, entryPoint: "vs" },
      fragment: { module: shader, entryPoint: "fs", targets: [{ format: navigator.gpu.getPreferredCanvasFormat() }] },
      primitive: { topology: "triangle-list" },
    });
    sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    uniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }
  WebGPU.enabled = true;
  document.body.classList.add("webgpu-on");
  if (!hooked) {
    map.on("render", schedule);
    map.on("resize", schedule);
    hooked = true;
  }
  schedule();
  return true;
}

export function disablePost() {
  WebGPU.enabled = false;
  document.body.classList.remove("webgpu-on");
  if (hooked && mapRef) {
    mapRef.off("render", schedule);
    mapRef.off("resize", schedule);
    hooked = false;
  }
  cancelAnimationFrame(raf);
  if (canvas) canvas.hidden = true;
}

export const getDevice = () => device;
export const getAdapter = () => adapter;

export async function togglePost(map) {
  if (WebGPU.enabled) { disablePost(); return false; }
  return enablePost(map);
}

// WebGPU compute cloud-shadow field. A compute pass writes a procedural cloud
// density texture; a WebGPU render pass composites it over the MapLibre frame.
// This is the first hybrid compute layer: the map stays on MapLibre/WebGL2 while
// the cloud field runs on WebGPU.

import { probe, getDevice, WebGPU } from "./webgpu.js";
import { ctx } from "./state.js";

const COMPUTE = `
struct U { time: f32, sun: f32, opacity: f32, scale: f32, ox: f32, oy: f32, pad1: f32, pad2: f32 };
@group(0) @binding(0) var outTex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(1) var<uniform> u: U;

fn hash(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453); }
fn noise(p: vec2f) -> f32 {
  let i = floor(p); let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2f(1, 0)), w.x),
             mix(hash(i + vec2f(0, 1)), hash(i + vec2f(1, 1)), w.x), w.y);
}
fn fbm(p0: vec2f) -> f32 {
  var v = 0.0; var amp = 0.55; var p = p0;
  for (var i = 0; i < 5; i++) { v += amp * noise(p); p = p * 2.03 + vec2f(13.1, 7.7); amp *= 0.5; }
  return v;
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(outTex);
  if (id.x >= dims.x || id.y >= dims.y) { return; }
  let uv = (vec2f(id.xy) / vec2f(dims)) * u.scale + vec2f(u.ox, u.oy) + vec2f(u.time * 0.006, u.time * 0.003);
  let f = fbm(uv * 3.2);
  let d = smoothstep(0.50, 0.80, f) * u.opacity * clamp(u.sun, 0.0, 1.0);
  textureStore(outTex, vec2i(id.xy), vec4f(0.0, 0.0, 0.0, d));
}
`;

const RENDER = `
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var tex: texture_2d<f32>;
struct VSOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VSOut {
  var p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  var o: VSOut;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.uv = vec2f((p[i].x + 1.0) * 0.5, 1.0 - (p[i].y + 1.0) * 0.5);
  return o;
}
@fragment fn fs(in: VSOut) -> @location(0) vec4f {
  let c = textureSample(tex, samp, in.uv);
  return vec4f(0.0, 0.0, 0.0, c.a);
}
`;

let device = null, canvas = null, ctx2d = null;
let computePipe = null, renderPipe = null, tex = null, sampler = null, uniform = null, cBind = null, rBind = null;
let time = 0, raf = 0, enabled = false, mapRef = null;

export async function enableClouds(map) {
  await probe();
  if (!WebGPU.supported) return false;
  mapRef = map;
  device = getDevice();
  if (!device) return false;
  if (!canvas) {
    canvas = document.createElement("canvas");
    canvas.id = "webgpu-clouds";
    canvas.setAttribute("aria-hidden", "true");
    document.body.append(canvas);
    ctx2d = canvas.getContext("webgpu");
    if (!ctx2d) return false;
    const fmt = navigator.gpu.getPreferredCanvasFormat();
    ctx2d.configure({ device, format: fmt, alphaMode: "premultiplied" });

    const cmod = device.createShaderModule({ code: COMPUTE });
    computePipe = device.createComputePipeline({ layout: "auto", compute: { module: cmod, entryPoint: "main" } });
    tex = device.createTexture({ size: [512, 512], format: "rgba8unorm", usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
    uniform = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    cBind = device.createBindGroup({ layout: computePipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: tex.createView() },
      { binding: 1, resource: { buffer: uniform } },
    ] });

    const rmod = device.createShaderModule({ code: RENDER });
    renderPipe = device.createRenderPipeline({ layout: "auto",
      vertex: { module: rmod, entryPoint: "vs" },
      fragment: { module: rmod, entryPoint: "fs", targets: [{ format: fmt, blend: {
        color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
        alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
      } }] },
      primitive: { topology: "triangle-list" },
    });
    sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    rBind = device.createBindGroup({ layout: renderPipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: sampler },
      { binding: 1, resource: tex.createView() },
    ] });
  }
  canvas.hidden = false;
  enabled = true;
  document.body.classList.add("webgpu-clouds-on");
  if (!raf) loop();
  return true;
}

function loop() {
  if (!enabled) { raf = 0; return; }
  raf = requestAnimationFrame(loop);
  if (!device || !mapRef) return;
  const src = mapRef.getCanvas();
  if (canvas.width !== src.width || canvas.height !== src.height) {
    canvas.width = src.width; canvas.height = src.height;
  }
  time += 0.016;
  const sun = Math.max(0, Math.min(1, (window.__atlasSun?.elevation_deg ?? 30) / 35));
  const c = mapRef.getCenter();
  device.queue.writeBuffer(uniform, 0, new Float32Array([time, sun, 0.34, 1.0, c.lng * 0.01, c.lat * 0.01, 0, 0]));
  const enc = device.createCommandEncoder();
  const cp = enc.beginComputePass();
  cp.setPipeline(computePipe); cp.setBindGroup(0, cBind); cp.dispatchWorkgroups(64, 64); cp.end();
  const rp = enc.beginRenderPass({ colorAttachments: [{
    view: ctx2d.getCurrentTexture().createView(),
    clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store",
  }] });
  rp.setPipeline(renderPipe); rp.setBindGroup(0, rBind); rp.draw(3); rp.end();
  device.queue.submit([enc.finish()]);
}

export function disableClouds() {
  enabled = false;
  document.body.classList.remove("webgpu-clouds-on");
  cancelAnimationFrame(raf); raf = 0;
  if (canvas) canvas.hidden = true;
}

export async function toggleClouds(map) {
  if (enabled) { disableClouds(); return false; }
  return enableClouds(map);
}

export const cloudsEnabled = () => enabled;

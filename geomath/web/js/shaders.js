// GLSL for the science globe. Physics constants arrive as uniforms from
// /api/sci/atmo/profile (computed in Go: geomath/atmo); nothing here is a
// tuned "look" constant except exposure.
//
// Atmosphere model (see /api/sci/explain/atmosphere):
//  - Rayleigh + Mie single scattering, ozone absorption (tent 10–40 km),
//    exponential density with scale heights 8 km / 1.2 km;
//  - sun transmittance by an 8-step march to the top of the atmosphere;
//  - multiple scattering approximated by an isotropic term proportional to
//    the local scattering coefficient and the sun transmittance there
//    (a simplified form of Hillaire 2020's ψ_ms, not the full LUT);
//  - the WGS84 ellipsoid is handled by scaling z by a/b so the ground and
//    the atmosphere shells become spheres of radius a (error < 0.34 %).

export const atmosphereGLSL = /* glsl */ `
#define PI 3.141592653589793
uniform vec3 uSunDir;
uniform vec3 uCamPos;
uniform vec3 uBetaR;
uniform float uBetaMs;
uniform float uBetaMa;
uniform vec3 uOzone;
uniform float uMieG;
uniform float uSunE;
uniform float uMS;
uniform float uExposure;
uniform float uAtmoOn;
const float RG = 6378137.0;
const float RT = 6478137.0;
const float ZS = 1.0033640898209764; // a/b
const float HR = 8000.0;
const float HM = 1200.0;

vec3 toSph(vec3 p) { return vec3(p.xy, p.z * ZS); }

vec2 raySphere(vec3 ro, vec3 rd, float r) {
  float b = dot(ro, rd);
  float c = dot(ro, ro) - r * r;
  float d = b * b - c;
  if (d < 0.0) return vec2(1e30, -1e30);
  d = sqrt(d);
  return vec2(-b - d, -b + d);
}

vec3 dens(float h) {
  return vec3(exp(-h / HR), exp(-h / HM), max(0.0, 1.0 - abs(h - 25000.0) / 15000.0));
}

vec3 ext(vec3 od) {
  return uBetaR * od.x + vec3(uBetaMs + uBetaMa) * od.y + uOzone * od.z;
}

vec3 sunT(vec3 p, vec3 s) {
  vec2 g = raySphere(p, s, RG - 2000.0);
  if (g.x > 0.0 && g.x < 1e29) return vec3(0.0); // the Sun is below this point's horizon
  vec2 t = raySphere(p, s, RT);
  float dt = max(t.y, 0.0) / 8.0;
  vec3 od = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    vec3 q = p + s * (dt * (float(i) + 0.5));
    od += dens(length(q) - RG) * dt;
  }
  return exp(-ext(od));
}

float phaseR(float mu) { return 3.0 / (16.0 * PI) * (1.0 + mu * mu); }
float phaseM(float mu) {
  float g = uMieG;
  return 3.0 / (8.0 * PI) * ((1.0 - g * g) * (1.0 + mu * mu)) / ((2.0 + g * g) * pow(max(1.0 + g * g - 2.0 * g * mu, 1e-4), 1.5));
}

// In-scattered radiance L and transmittance T along ro + rd·[t0, t1]
// (sphere space).
void scatter(vec3 ro, vec3 rd, float t0, float t1, int n, out vec3 L, out vec3 T) {
  vec3 s = normalize(toSph(uSunDir));
  float dt = (t1 - t0) / float(n);
  float mu = dot(rd, s);
  float pr = phaseR(mu), pm = phaseM(mu);
  vec3 od = vec3(0.0);
  L = vec3(0.0);
  for (int i = 0; i < 32; i++) {
    if (i >= n) break;
    vec3 p = ro + rd * (t0 + dt * (float(i) + 0.5));
    vec3 d = dens(length(p) - RG);
    od += d * dt * 0.5;
    vec3 Tv = exp(-ext(od));
    od += d * dt * 0.5;
    vec3 Ts = sunT(p, s);
    vec3 sR = uBetaR * d.x;
    vec3 sM = vec3(uBetaMs) * d.y;
    L += Tv * (Ts * (sR * pr + sM * pm) + (sR + sM) * uMS * Ts / (4.0 * PI)) * dt;
  }
  T = exp(-ext(od));
  L *= uSunE;
}

vec3 tonemap(vec3 c) { return vec3(1.0) - exp(-uExposure * c); }
`;

export const skyVert = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_vertex>
varying vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
  #include <logdepthbuf_vertex>
}
`;

export const skyFrag = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_fragment>
${atmosphereGLSL}
varying vec3 vWorld;
uniform float uSunAngRad;
void main() {
  #include <logdepthbuf_fragment>
  if (uAtmoOn < 0.5) discard;
  vec3 ro = toSph(uCamPos);
  vec3 rd = normalize(toSph(vWorld) - ro);
  vec2 ta = raySphere(ro, rd, RT);
  float t0 = max(ta.x, 0.0), t1 = ta.y;
  vec2 tg = raySphere(ro, rd, RG);
  bool ground = tg.x > 0.0 && tg.x < 1e29;
  if (ground) t1 = min(t1, tg.x);
  if (t1 <= t0) discard;
  vec3 L, T;
  scatter(ro, rd, t0, t1, 24, L, T);
  vec3 s = normalize(toSph(uSunDir));
  float cs = dot(rd, s);
  if (!ground && cs > cos(uSunAngRad)) {
    // Sun disc with limb darkening (u = 0.6), attenuated by the path.
    float r = acos(min(cs, 1.0)) / uSunAngRad;
    float limb = 1.0 - 0.6 * (1.0 - sqrt(max(0.0, 1.0 - r * r)));
    L += T * uSunE * 2000.0 * limb;
  }
  float tm = dot(T, vec3(0.3333));
  gl_FragColor = vec4(tonemap(L), tm);
  gl_FragColor = linearToOutputTexel(gl_FragColor);
  gl_FragColor.a = tm;
}
`;

export const terrainVert = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_vertex>
attribute vec2 aLonLat;
varying vec2 vUv;
varying vec2 vLonLat;
varying vec3 vWorld;
varying vec3 vNormal;
uniform vec4 uUvXform;
void main() {
  vUv = uv * uUvXform.zw + uUvXform.xy;
  vLonLat = aLonLat;
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  vNormal = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * w;
  #include <logdepthbuf_vertex>
}
`;

export const terrainFrag = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_fragment>
${atmosphereGLSL}
uniform sampler2D uTex;
uniform float uHasTex;
uniform float uBands;
uniform sampler2D uOv;
uniform vec4 uOvBounds; // west, south, east, north (deg)
uniform float uOvOn;
uniform float uNightLift;
varying vec2 vUv;
varying vec2 vLonLat;
varying vec3 vWorld;
varying vec3 vNormal;

float mercY(float lat) { return log(tan(PI / 4.0 + radians(lat) / 2.0)); }

void main() {
  #include <logdepthbuf_fragment>
  vec3 base = uHasTex > 0.5 ? texture2D(uTex, vUv).rgb : vec3(0.18, 0.22, 0.20);
  // Geodetic up from longitude/latitude (exact ellipsoid normal).
  float la = radians(vLonLat.y), lo = radians(vLonLat.x);
  vec3 up = vec3(cos(la) * cos(lo), cos(la) * sin(lo), sin(la));
  float sinh0 = dot(up, uSunDir);
  vec3 n = normalize(vNormal);
  vec3 p = toSph(vWorld);
  vec3 Ts = uAtmoOn > 0.5 ? sunT(p, normalize(toSph(uSunDir))) : vec3(step(0.0, sinh0));
  float diff = max(dot(n, uSunDir), 0.0);
  // Sky irradiance: a fraction of the sun's, falling through twilight.
  vec3 skyIrr = uSunE * 0.12 * vec3(0.55, 0.7, 1.0) * smoothstep(-0.10, 0.25, sinh0);
  vec3 c = base * (uSunE * Ts * diff + skyIrr) / PI;
  c += base * uNightLift * 0.02;
  if (uOvOn > 0.5) {
    float u = (vLonLat.x - uOvBounds.x) / (uOvBounds.z - uOvBounds.x);
    float v = (mercY(uOvBounds.w) - mercY(vLonLat.y)) / (mercY(uOvBounds.w) - mercY(uOvBounds.y));
    if (u >= 0.0 && u <= 1.0 && v >= 0.0 && v <= 1.0) {
      vec4 o = texture2D(uOv, vec2(u, v));
      c = mix(c, o.rgb * uSunE * 0.25, o.a);
    }
  }
  if (uAtmoOn > 0.5) {
    vec3 ro = toSph(uCamPos);
    vec3 rd = p - ro;
    float dist = length(rd);
    rd /= dist;
    vec2 ta = raySphere(ro, rd, RT);
    float t0 = max(ta.x, 0.0);
    if (dist > t0) {
      vec3 L, T;
      scatter(ro, rd, t0, dist, 10, L, T);
      c = c * T + L;
    }
  }
  vec3 outc = tonemap(c);
  if (uBands > 0.5) {
    // Exact geometric twilight bands: Sun altitude from the ellipsoid normal.
    float h = degrees(asin(clamp(sinh0, -1.0, 1.0)));
    vec3 tint = vec3(0.0);
    float a = 0.0;
    if (h < -0.833 && h >= -6.0) { tint = vec3(1.0, 0.55, 0.15); a = 0.22; }
    else if (h < -6.0 && h >= -12.0) { tint = vec3(0.25, 0.45, 1.0); a = 0.28; }
    else if (h < -12.0 && h >= -18.0) { tint = vec3(0.35, 0.2, 0.8); a = 0.32; }
    else if (h < -18.0) { tint = vec3(0.05, 0.05, 0.25); a = 0.35; }
    float edge = 1.0 - smoothstep(0.0, 0.08, min(min(abs(h + 0.833), abs(h + 6.0)), min(abs(h + 12.0), abs(h + 18.0))));
    outc = mix(outc, tint, a) + edge * 0.6;
  }
  gl_FragColor = linearToOutputTexel(vec4(outc, 1.0));
}
`;

export const starVert = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_vertex>
attribute float aMag;
attribute vec3 aColor;
varying vec3 vColor;
uniform float uPx;
uniform float uDim;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  float f = pow(10.0, -0.4 * (aMag - 1.0));
  gl_PointSize = clamp(uPx * (1.2 + 2.2 * sqrt(f)), 1.0, 7.0);
  vColor = aColor * clamp(0.25 + 0.75 * f, 0.08, 1.4) * uDim;
  #include <logdepthbuf_vertex>
}
`;

export const starFrag = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_fragment>
varying vec3 vColor;
void main() {
  #include <logdepthbuf_fragment>
  vec2 d = gl_PointCoord - 0.5;
  float a = smoothstep(0.5, 0.0, length(d));
  gl_FragColor = linearToOutputTexel(vec4(vColor * a, 1.0));
}
`;

export const moonFrag = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_fragment>
uniform vec3 uSunDir;
varying vec3 vN;
void main() {
  #include <logdepthbuf_fragment>
  // Lambert with the Moon's geometric albedo ~0.12; the phase is exact
  // because the lighting direction is the real Sun direction.
  float d = max(dot(normalize(vN), uSunDir), 0.0);
  vec3 c = vec3(0.12) * d * 6.0 + vec3(0.004);
  gl_FragColor = linearToOutputTexel(vec4(c, 1.0));
}
`;

export const moonVert = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_vertex>
varying vec3 vN;
void main() {
  vN = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  #include <logdepthbuf_vertex>
}
`;

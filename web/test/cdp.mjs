// Minimal Chrome DevTools Protocol driver for the acceptance tests: launches
// the system Chrome headless, opens pages, and wraps the few CDP calls the
// tests need. No dependencies (Node 22+: global WebSocket and fetch).

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CANDIDATES = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch(opts = {}) {
  const bin = CANDIDATES.find((p) => existsSync(p));
  if (!bin) throw new Error("No Chrome found; set CHROME=/path/to/chrome");
  const dir = mkdtempSync(join(tmpdir(), "atlas-cdp-"));
  const args = [
    "--headless=new", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", `--user-data-dir=${dir}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--hide-scrollbars", "--mute-audio",
    "--enable-quic", `--origin-to-force-quic-on=${new URL(process.env.ATLAS_BASE || "https://atlas.example.com").host}`, "--window-size=1440,900",
    ...(opts.args || []),
  ];
  const proc = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
  let port = null;
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(100);
    const f = join(dir, "DevToolsActivePort");
    if (existsSync(f)) port = readFileSync(f, "utf8").split("\n")[0].trim();
  }
  if (!port) throw new Error("Chrome did not start");
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const browser = await Conn.open(ver.webSocketDebuggerUrl);
  return {
    port, proc, browser,
    async newPage(o = {}) { return Page.create(this, o); },
    async close() { try { await browser.send("Browser.close"); } catch {} proc.kill(); await sleep(300); try { rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}

class Conn {
  static open(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const c = new Conn(ws);
      ws.onopen = () => resolve(c);
      ws.onerror = (e) => reject(new Error("CDP websocket error"));
    });
  }
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = new Map();
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message + (msg.error.data ? ": " + msg.error.data : ""))) : resolve(msg.result);
      } else if (msg.method) {
        const key = (msg.sessionId || "") + "|" + msg.method;
        for (const h of this.handlers.get(key) || []) h(msg.params);
        for (const h of this.handlers.get((msg.sessionId || "") + "|*") || []) h(msg.method, msg.params);
      }
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); } }, 60000);
    });
  }
  on(method, fn, sessionId) {
    const key = (sessionId || "") + "|" + method;
    if (!this.handlers.has(key)) this.handlers.set(key, []);
    this.handlers.get(key).push(fn);
  }
}

export class Page {
  static async create(b, o) {
    const { targetId } = await b.browser.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await b.browser.send("Target.attachToTarget", { targetId, flatten: true });
    const p = new Page(b, targetId, sessionId, o);
    await p.init();
    return p;
  }
  constructor(b, targetId, sessionId, o) {
    this.b = b; this.targetId = targetId; this.sid = sessionId; this.o = o;
    this.errors = []; this.warnings = []; this.requests = []; this.responses = [];
  }
  send(m, p) { return this.b.browser.send(m, p, this.sid); }
  on(m, fn) { this.b.browser.on(m, fn, this.sid); }
  async init() {
    await Promise.all([this.send("Page.enable"), this.send("Runtime.enable"), this.send("Network.enable"), this.send("Log.enable")]);
    this.on("Runtime.exceptionThrown", (p) => this.errors.push("exception: " + (p.exceptionDetails.exception?.description || p.exceptionDetails.text)));
    this.on("Runtime.consoleAPICalled", (p) => {
      const txt = p.args.map((a) => a.value ?? a.description ?? "").join(" ");
      if (p.type === "error") this.errors.push("console.error: " + txt);
      else if (p.type === "warning") this.warnings.push(txt);
    });
    this.on("Log.entryAdded", (p) => { if (p.entry.level === "error" && !/favicon/.test(p.entry.url || "")) this.errors.push(`log(${p.entry.source}): ${p.entry.text} ${p.entry.url || ""}`); });
    this.on("Network.requestWillBeSent", (p) => this.requests.push({ id: p.requestId, url: p.request.url, method: p.request.method, t: p.timestamp, type: p.type }));
    this.on("Network.responseReceived", (p) => this.responses.push({ id: p.requestId, url: p.response.url, status: p.response.status, proto: p.response.protocol, t: p.timestamp }));
    const w = this.o.width || 1440, h = this.o.height || 900;
    await this.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: this.o.dpr || 1, mobile: !!this.o.mobile });
    if (this.o.touch) await this.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: this.o.reducedMotion ? "reduce" : "no-preference" }] });
    await this.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.__atlasTest = true;" + (this.o.preload || "") });
    await this.send("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite", "geolocation"], origin: this.o.origin || "https://atlas.example.com" }).catch(() => {});
  }
  async goto(url, waitReady = true) {
    await this.send("Page.navigate", { url });
    if (waitReady) await this.waitFor("window.__atlasReady === true && window.atlas && window.atlas.map && (window.atlas.map.isStyleLoaded() || !!window.atlas.map.getLayer('a-ovl'))", 30000);
  }
  async eval(expr, awaitPromise = true) {
    let r;
    try {
      r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise, returnByValue: true, userGesture: true });
    } catch (e) {
      if (String(e.message).includes("Object reference chain is too long")) return undefined;
      throw e;
    }
    if (r.exceptionDetails) throw new Error("eval failed: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + "\n  in: " + expr.slice(0, 200));
    return r.result.value;
  }
  async waitFor(expr, timeout = 10000, interval = 50) {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < timeout) {
      try { last = await this.eval(`(()=>{ try { return !!(${expr}); } catch(e) { return false; } })()`); } catch (e) { last = e.message; }
      if (last === true) return Date.now() - t0;
      await sleep(interval);
    }
    throw new Error(`timeout waiting for: ${expr}`);
  }
  async idle(timeout = 15000) {
    return this.waitFor("window.atlas.map.loaded() && !window.atlas.map.isMoving() && window.atlas.map.areTilesLoaded()", timeout).catch(() => {});
  }
  async key(key, opts = {}) {
    const mods = (opts.shift ? 8 : 0) | (opts.ctrl ? 2 : 0) | (opts.alt ? 1 : 0) | (opts.meta ? 4 : 0);
    const map = {
      ArrowLeft: ["ArrowLeft", 37], ArrowRight: ["ArrowRight", 39], ArrowUp: ["ArrowUp", 38], ArrowDown: ["ArrowDown", 40],
      Enter: ["Enter", 13], Escape: ["Escape", 27], Backspace: ["Backspace", 8], End: ["End", 35], " ": ["Space", 32], Tab: ["Tab", 9],
      ",": ["Comma", 188], ".": ["Period", 190], "/": ["Slash", 191], "[": ["BracketLeft", 219], "]": ["BracketRight", 221], "=": ["Equal", 187], "-": ["Minus", 189],
    };
    let code, kc, text = key.length === 1 ? key : "";
    if (map[key]) [code, kc] = map[key];
    else if (/^[a-z]$/i.test(key)) { code = "Key" + key.toUpperCase(); kc = key.toUpperCase().charCodeAt(0); }
    else if (/^\d$/.test(key)) { code = "Digit" + key; kc = key.charCodeAt(0); }
    const shownKey = key === " " ? " " : opts.shift && /^[a-z]$/.test(key) ? key.toUpperCase() : key;
    if (opts.shift || opts.ctrl || opts.alt || opts.meta) text = "";
    await this.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: shownKey, code, windowsVirtualKeyCode: kc, modifiers: mods, text });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key: shownKey, code, windowsVirtualKeyCode: kc, modifiers: mods });
  }
  async type(text, delay = 30) {
    for (const ch of text) { await this.send("Input.insertText", { text: ch }); await sleep(delay); }
  }
  async mouse(type, x, y, opts = {}) {
    await this.send("Input.dispatchMouseEvent", { type, x, y, button: opts.button || "left", buttons: opts.buttons ?? (type === "mouseMoved" ? 0 : 1), clickCount: opts.clickCount || 1, modifiers: opts.modifiers || 0 });
  }
  async click(x, y, opts = {}) {
    await this.mouse("mouseMoved", x, y);
    await this.mouse("mousePressed", x, y, opts);
    await this.mouse("mouseReleased", x, y, { ...opts, buttons: 0 });
  }
  async drag(x0, y0, x1, y1, steps = 10, opts = {}) {
    await this.mouse("mouseMoved", x0, y0);
    await this.mouse("mousePressed", x0, y0, opts);
    for (let i = 1; i <= steps; i++) { await this.mouse("mouseMoved", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, { ...opts, buttons: 1 }); await sleep(16); }
    await this.mouse("mouseReleased", x1, y1, { ...opts, buttons: 0 });
  }
  async touch(type, points) {
    await this.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], i) => ({ x, y, id: i })) });
  }
  async clickSel(sel) {
    const r = await this.eval(`(()=>{ const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({block:"center"}); const b = e.getBoundingClientRect(); return [b.left + b.width/2, b.top + b.height/2]; })()`);
    if (!r) throw new Error("no element " + sel);
    await this.click(r[0], r[1]);
  }
  async screenshot(path) {
    const r = await this.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(path, Buffer.from(r.data, "base64"));
    return path;
  }
  async offline(on) { await this.send("Network.emulateNetworkConditions", { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); }
  async geolocation(lat, lon, accuracy = 30) { await this.send("Emulation.setGeolocationOverride", lat == null ? {} : { latitude: lat, longitude: lon, accuracy }); }
  async close() { await this.b.browser.send("Target.closeTarget", { targetId: this.targetId }).catch(() => {}); }
}

export { sleep };

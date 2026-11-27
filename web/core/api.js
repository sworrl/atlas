// fetch wrapper: key header from the atlas_key cookie (only when one is set:
// reads are keyless on the trusted LAN), one AbortController per caller,
// JSON errors turned into plain sentences, 503 retry with backoff.

const COOKIE = "atlas_key";

export function getKey() {
  const m = document.cookie.match(/(?:^|;\s*)atlas_key=([^;]*)/);
  return m ? decodeURIComponent(m[1]) : "";
}

export function setKey(k) {
  if (k) document.cookie = `${COOKIE}=${encodeURIComponent(k)}; path=/; max-age=31536000; secure; samesite=strict`;
  else document.cookie = `${COOKIE}=; path=/; max-age=0; secure; samesite=strict`;
  whoamiCache = null;
}

export class ApiError extends Error {
  constructor(status, message, body) { super(message); this.status = status; this.body = body; }
}

const PLAIN = {
  400: "The server could not understand that request.",
  401: "This needs a key. Add one in Settings.",
  403: "Your key is not allowed to do that.",
  404: "Not found on this atlas server.",
  413: "That is too large for the server.",
  429: "The server is busy. Trying again shortly.",
  500: "The server hit a problem.",
  502: "The upstream source did not answer.",
  503: "The server is busy. Try again in a moment.",
  504: "The server took too long to answer.",
};

export function plain(status, msg) {
  if (!msg) return PLAIN[status] || `The server answered ${status}.`;
  if (status === 403 && /needs (\S+)/.test(msg)) return `Your key is not allowed to do that (it needs ${msg.match(/needs (\S+)/)[1]}).`;
  if (status === 401) return PLAIN[401];
  return msg.charAt(0).toUpperCase() + msg.slice(1).replace(/\.?$/, ".");
}

const owners = new Map();
// Abort the previous request made under the same owner name.
export function owner(name) {
  owners.get(name)?.abort();
  const c = new AbortController();
  owners.set(name, c);
  return c.signal;
}

export const testHooks = { force503: new Set() };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// api("/api/layers") -> parsed JSON. opts: {method, body (object -> JSON), signal,
// raw (return Response), retries (503), headers, owner}
export async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const k = getKey();
  if (k) headers["X-Atlas-Key"] = k;
  else if (typeof window !== "undefined" && window.__atlasTest && !window.__atlasTestAllowIPGrant) headers["X-Atlas-No-IP-Grant"] = "1";
  let body = opts.body;
  if (body && typeof body === "object" && !(body instanceof Blob) && !(body instanceof ArrayBuffer) && !(body instanceof FormData)) {
    body = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  const signal = opts.owner ? owner(opts.owner) : opts.signal;
  const retries = opts.retries ?? 0;
  for (let attempt = 0; ; attempt++) {
    let r;
    const forced = [...testHooks.force503].some((p) => path.includes(p));
    if (forced) {
      testHooks.force503.clear(); // one forced failure, then real requests
      r = new Response(JSON.stringify({ error: "viewshed busy" }), { status: 503, headers: { "content-type": "application/json" } });
    } else {
      r = await fetch(path, { method: opts.method || "GET", headers, body, signal, credentials: "same-origin" });
    }
    if ((r.status === 503 && attempt < retries) || (r.status === 429 && attempt < 4)) {
      if (r.status === 503) opts.onRetry?.(attempt + 1);
      await sleep(r.status === 429 ? 400 * (attempt + 1) : Math.min(8000, 800 * 2 ** attempt));
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      continue;
    }
    if (!r.ok) {
      let msg = "", data = null;
      try { data = await r.json(); msg = data.error || ""; } catch {}
      throw new ApiError(r.status, plain(r.status, msg), data);
    }
    if (opts.raw) return r;
    const ct = r.headers.get("content-type") || "";
    return ct.includes("json") ? r.json() : r.text();
  }
}

let whoamiCache = null;
export async function whoami(force) {
  if (whoamiCache && !force) return whoamiCache;
  try {
    whoamiCache = await api("/api/whoami");
    if (getKey() && (!whoamiCache?.prefix || whoamiCache.prefix === "-" || /anonymous/i.test(whoamiCache.name || ""))) {
      whoamiCache = { ...whoamiCache, error: "The saved key was not accepted." };
    }
  }
  catch (e) { whoamiCache = { name: null, scopes: [], error: e.message, status: e.status }; }
  return whoamiCache;
}

export function hasScope(w, scope) {
  const s = w?.scopes || [];
  return s.includes("admin") || s.includes(scope) || s.some((x) => x.endsWith(":*") && scope.startsWith(x.slice(0, -1)));
}

export const sci = (path, params = {}, opts = {}) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") q.set(k, v);
  return api(`/api/sci/${path}${q.size ? "?" + q : ""}`, opts);
};

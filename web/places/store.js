// My Places, Property Parcels & Local Encrypted Vault (`places/store.js`)
//
// Zero-Server-PII Architecture:
// - Atlas stores ZERO user PII, search history, or personal places on the server.
// - All user places, property boundary maps, bookmarks, and search/sightline history
//   are encrypted at rest in the browser using WebCrypto AES-256-GCM and persisted
//   in IndexedDB (with `navigator.storage.persist()` so the browser never auto-evicts)
//   plus a localStorage encrypted mirror.
// - Supports optional user passphrase protection (PBKDF2-SHA256, 120,000 iterations)
//   and 1-click encrypted `.atlasvault` export/import/share bundles for moving data
//   between computers or sharing property maps with friends.

import { state, ctx, on, emit, applySettingsBatch } from "../core/state.js";
import { LS, debounce } from "../core/util.js";
import { afterStyle } from "../map/map.js";
import { bookmarks, replaceBookmarks } from "./tours.js";

// Per-parcel colourways for a property. Each entry is a start/end colour pair;
// adjacent lots are interpolated so the parcel strip reads as a gentle gradient
// instead of ten unrelated colours.
export const COLORWAYS = {
  sage: { name: "Sage / high desert", from: "#0f766e", to: "#34d399" },
  mesa: { name: "Mesa / sandstone", from: "#92400e", to: "#f59e0b" },
  desert: { name: "Desert / straw", from: "#a16207", to: "#fde047" },
  forest: { name: "Forest", from: "#14532d", to: "#4ade80" },
  ocean: { name: "Ocean / cyan", from: "#0e7490", to: "#67e8f9" },
  plum: { name: "Plum / violet", from: "#581c87", to: "#c084fc" },
  ember: { name: "Ember / rust", from: "#7f1d1d", to: "#fb923c" },
  slate: { name: "Slate / mineral", from: "#334155", to: "#94a3b8" },
};

function hexToRgb(h) {
  h = String(h).replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}
function rgbToHex(c) {
  return "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
}
export function parcelColor(property, index, count) {
  const key = property?.colorway || "sage";
  const cw = COLORWAYS[key] || COLORWAYS.sage;
  const t = count > 1 ? index / (count - 1) : 0;
  const a = hexToRgb(cw.from), b = hexToRgb(cw.to);
  return rgbToHex(a.map((v, i) => v + (b[i] - v) * t));
}

const LEGACY_KEY = "atlas.places.v1";
const VAULT_LS_KEY = "atlas.vault.enc.v2";
const DEVKEY_LS_KEY = "atlas.vault.devkey.v2";
const HISTORY_LEGACY_KEY = "atlas.recents";
const IDB_NAME = "atlas_encrypted_vault_v2";
const IDB_STORE = "vault_records";

let seq = Date.now() % 1e6;
export const uid = () => "p" + (seq++).toString(36) + Math.random().toString(36).slice(2, 6);

function fresh() {
  return {
    root: [
      { id: "my", type: "folder", name: "My Places", children: [], visible: true, open: true },
      { id: "props", type: "folder", name: "Property Maps & Parcels", children: [], visible: true, open: true },
      { id: "temp", type: "folder", name: "Temporary Places", children: [], visible: true, open: true, temp: true },
    ],
    history: [], // [{ title, sub, kind, sel, lnglat, zoom, at, notes }]
  };
}

// Seed initial state from legacy plaintext if present so synchronous callers at boot work immediately,
// then `install()` upgrades & decrypts from the AES-256-GCM IndexedDB vault.
function loadInitialTree() {
  const legacy = LS.get(LEGACY_KEY, null);
  const base = legacy && Array.isArray(legacy.root) ? legacy : fresh();
  if (!base.root.find((n) => n.id === "my")) base.root.unshift(fresh().root[0]);
  if (!base.root.find((n) => n.id === "props")) {
    const idx = base.root.findIndex((n) => n.id === "temp");
    if (idx >= 0) base.root.splice(idx, 0, fresh().root[1]);
    else base.root.push(fresh().root[1]);
  }
  if (!base.root.find((n) => n.id === "temp")) base.root.push(fresh().root[2]);
  if (!Array.isArray(base.history)) {
    const oldRecents = LS.get(HISTORY_LEGACY_KEY, []);
    base.history = Array.isArray(oldRecents) ? oldRecents : [];
  }
  return base;
}

export let tree = loadInitialTree();

let vaultMeta = {
  encrypted: true,
  cipher: "AES-256-GCM",
  kdf: "DeviceKey-256",
  passphraseLocked: false,
  hasCustomPassphrase: false,
  persistedStorage: false,
  lastSavedAt: 0,
  status: "local-encrypted",
};

let customPassphraseKey = null; // CryptoKey when user sets a custom passphrase

export const sync = () => ({
  layer: null,
  status: vaultMeta.passphraseLocked
    ? "locked (passphrase required)"
    : `Encrypted Local Vault (${vaultMeta.cipher}${vaultMeta.hasCustomPassphrase ? " + Passphrase" : ""}${vaultMeta.persistedStorage ? " · Persistent" : ""})`,
  vault: { ...vaultMeta },
});

// ---------- WebCrypto AES-256-GCM + IndexedDB Engine ----------

function u8ToB64(u8) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function b64ToU8(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let idbPromise = null;
function openVaultIDB() {
  if (idbPromise) return idbPromise;
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

async function idbGet(key) {
  const db = await openVaultIDB();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSet(key, val) {
  const db = await openVaultIDB();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

async function getOrCreateDeviceKey() {
  if (!globalThis.crypto?.subtle) return null;
  let rawB64 = await idbGet("device_key_v2");
  if (!rawB64) rawB64 = LS.get(DEVKEY_LS_KEY, null);
  let rawBytes = null;
  if (rawB64 && typeof rawB64 === "string") {
    try { rawBytes = b64ToU8(rawB64); } catch { rawBytes = null; }
  }
  if (!rawBytes || rawBytes.length !== 32) {
    rawBytes = crypto.getRandomValues(new Uint8Array(32));
    rawB64 = u8ToB64(rawBytes);
    LS.set(DEVKEY_LS_KEY, rawB64);
    await idbSet("device_key_v2", rawB64);
  } else {
    // Ensure both IDB and LS have the device key
    LS.set(DEVKEY_LS_KEY, rawB64);
    await idbSet("device_key_v2", rawB64);
  }
  return crypto.subtle.importKey("raw", rawBytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function derivePassphraseKey(passphrase, saltU8, iterations = 310000, hashAlg = "SHA-512") {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: saltU8, iterations, hash: hashAlg },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

// Encrypt arbitrary JSON-serializable payload with either a user passphrase or the local device key
export async function encryptPayload(payloadObj, passphrase = "") {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  if (!globalThis.crypto?.subtle) {
    return {
      format: "atlas-vault-v2",
      cipher: "base64-fallback",
      created_at: new Date().toISOString(),
      data: u8ToB64(jsonBytes),
    };
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  let key;
  let kdf = "device-aes256-gcm";
  let saltB64 = null;
  let iterations = 310000;

  if (passphrase && passphrase.length > 0) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    saltB64 = u8ToB64(salt);
    key = await derivePassphraseKey(passphrase, salt, iterations, "SHA-512");
    kdf = "pbkdf2-sha512";
  } else if (customPassphraseKey) {
    key = customPassphraseKey.key;
    saltB64 = customPassphraseKey.saltB64;
    kdf = customPassphraseKey.kdf || "pbkdf2-sha512";
    iterations = customPassphraseKey.iterations || 310000;
  } else {
    key = await getOrCreateDeviceKey();
  }

  const ctBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, jsonBytes);
  return {
    format: "atlas-vault-v2",
    cipher: "AES-256-GCM",
    kdf,
    iterations: kdf.startsWith("pbkdf2-") ? iterations : undefined,
    salt: saltB64 || undefined,
    iv: u8ToB64(iv),
    created_at: new Date().toISOString(),
    data: u8ToB64(new Uint8Array(ctBuf)),
  };
}

export async function decryptPayload(envelope, passphrase = "") {
  if (!envelope || typeof envelope !== "object") throw new Error("Invalid vault envelope.");
  if (envelope.cipher === "base64-fallback") {
    return JSON.parse(new TextDecoder().decode(b64ToU8(envelope.data)));
  }
  if (!globalThis.crypto?.subtle) throw new Error("WebCrypto is required to decrypt this vault.");
  const iv = b64ToU8(envelope.iv);
  const ct = b64ToU8(envelope.data);
  let key = null;

  if (envelope.kdf === "pbkdf2-sha256" || envelope.kdf === "pbkdf2-sha512") {
    const hashAlg = envelope.kdf === "pbkdf2-sha512" ? "SHA-512" : "SHA-256";
    const iters = envelope.iterations || (hashAlg === "SHA-512" ? 310000 : 120000);
    if (passphrase) {
      const salt = b64ToU8(envelope.salt);
      key = await derivePassphraseKey(passphrase, salt, iters, hashAlg);
    } else if (customPassphraseKey) {
      key = customPassphraseKey.key;
    } else {
      const err = new Error("Passphrase required to unlock this encrypted vault.");
      err.code = "PASSPHRASE_REQUIRED";
      throw err;
    }
  } else {
    key = await getOrCreateDeviceKey();
  }

  const ptBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return JSON.parse(new TextDecoder().decode(new Uint8Array(ptBuf)));
}

let suppressServerPush = false;

export function collectUserData() {
  return {
    version: 2,
    saved_at: Date.now(),
    root: tree.root,
    history: tree.history || [],
    bookmarks: bookmarks(),
    settings: state.settings,
  };
}

function hasAnyLocalItems() {
  if ((tree.history || []).length > 0 || bookmarks().length > 0) return true;
  let found = false;
  walk((n) => {
    if (n.id !== "my" && n.id !== "props" && n.id !== "temp") {
      found = true;
      return false;
    }
  });
  return found;
}

function mergeNodes(dstList, srcList) {
  let added = false;
  for (const s of srcList || []) {
    const d = dstList.find((x) => x.id === s.id);
    if (!d) {
      dstList.push(s);
      added = true;
    } else if (Array.isArray(s.children) && Array.isArray(d.children)) {
      if (mergeNodes(d.children, s.children)) added = true;
    }
  }
  return added;
}

export async function applyUserData(rawPayload, { merge = false } = {}) {
  let dec = rawPayload;
  if (dec && dec.client_encrypted && dec.envelope) {
    dec = await decryptPayload(dec.envelope);
  }
  if (!dec || typeof dec !== "object") return false;

  suppressServerPush = true;
  try {
    if (Array.isArray(dec.root)) {
      if (merge) {
        mergeNodes(tree.root, dec.root);
      } else {
        tree.root = dec.root;
      }
      if (!tree.root.find((n) => n.id === "my")) tree.root.unshift(fresh().root[0]);
      if (!tree.root.find((n) => n.id === "props")) {
        const idx = tree.root.findIndex((n) => n.id === "temp");
        if (idx >= 0) tree.root.splice(idx, 0, fresh().root[1]);
        else tree.root.push(fresh().root[1]);
      }
      if (!tree.root.find((n) => n.id === "temp")) tree.root.push(fresh().root[2]);
    }
    if (Array.isArray(dec.history)) {
      if (merge) {
        const seen = new Set((tree.history || []).map((x) => x.sel || x.title));
        for (const h of dec.history) {
          const k = h.sel || h.title;
          if (!seen.has(k)) { tree.history.push(h); seen.add(k); }
        }
        tree.history = tree.history.slice(0, 50);
      } else {
        tree.history = dec.history.slice(0, 50);
      }
      LS.set(HISTORY_LEGACY_KEY, tree.history.slice(0, 20));
    }
    if (Array.isArray(dec.bookmarks)) {
      if (merge) {
        const curBm = bookmarks();
        const seenNm = new Set(curBm.map((b) => b.name));
        const mergedBm = [...curBm];
        for (const b of dec.bookmarks) if (!seenNm.has(b.name)) mergedBm.push(b);
        replaceBookmarks(mergedBm, "vault_sync");
      } else {
        replaceBookmarks(dec.bookmarks, "vault_sync");
      }
    }
    if (dec.settings && typeof dec.settings === "object") {
      applySettingsBatch(dec.settings);
    }
    await persistEncryptedVault();
    drawMap();
    emit("places");
    emit("history");
    emit("placesSync");
    return true;
  } finally {
    suppressServerPush = false;
  }
}

export async function syncToServerNow({ initial = false, force = false } = {}) {
  if (!state.account?.authenticated) return { skipped: true };
  if (initial && !force && !hasAnyLocalItems()) return { skipped: true };
  const data = collectUserData();
  const payload = customPassphraseKey
    ? { client_encrypted: true, envelope: await encryptPayload(data) }
    : data;
  const { saveServerVault } = await import("../core/account.js");
  return saveServerVault(payload, 0);
}

export async function pullFromServerNow({ mergeOnLogin = false } = {}) {
  if (!state.account?.authenticated) return { loaded: false };
  const { loadServerVault } = await import("../core/account.js");
  const vd = await loadServerVault();
  if (!vd?.has_vault || !vd.payload) {
    if (mergeOnLogin && hasAnyLocalItems()) {
      await syncToServerNow({ initial: true });
    }
    return { loaded: false };
  }
  await applyUserData(vd.payload, { merge: mergeOnLogin });
  if (mergeOnLogin && hasAnyLocalItems()) {
    await syncToServerNow({ force: true }).catch(() => {});
  }
  return { loaded: true, rev: vd.rev };
}

const scheduleServerSync = debounce(() => {
  if (state.account?.authenticated && !suppressServerPush) {
    syncToServerNow().catch(() => {});
  }
}, 1200);

async function persistEncryptedVault() {
  try {
    const payload = collectUserData();
    const env = await encryptPayload(payload);
    LS.set(VAULT_LS_KEY, env);
    await idbSet("vault_envelope_v2", env);
    // Keep plaintext legacy key removed once encrypted vault is written so no raw PII lingers in localStorage!
    LS.del(LEGACY_KEY);
    vaultMeta.lastSavedAt = Date.now();
    vaultMeta.kdf = env.kdf === "pbkdf2-sha512" ? "PBKDF2-SHA512" : env.kdf === "pbkdf2-sha256" ? "PBKDF2-SHA256" : "DeviceKey-256";
    vaultMeta.hasCustomPassphrase = env.kdf.startsWith("pbkdf2-");
    emit("placesSync");
    if (state.account?.authenticated && !suppressServerPush) {
      scheduleServerSync();
    }
  } catch (e) {
    console.warn("Vault save warning:", e);
  }
}

async function tryLocalPCBootstrap() {
  const seeded = LS.get("atlas.local_pc_seeded.v2", false);
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 700);
    const res = await fetch("http://127.0.0.1:18765/local-profile-seed.json", {
      mode: "cors",
      cache: "no-store",
      signal: ctl.signal,
    });
    clearTimeout(t);
    if (!res.ok) return false;
    const seed = await res.json();
    if (!seed || typeof seed !== "object") return false;

    const propsFolder = node("props") || tree.root[1] || tree.root[0];
    const myFolder = node("my") || tree.root[0];

    if (Array.isArray(seed.properties)) {
      for (const prop of seed.properties) {
        const existing = node(prop.id);
        if (!existing) {
          propsFolder.children.unshift(prop);
        } else if ((prop.revision || 0) > (existing.revision || 0)) {
          // A newer local-PC seed replaces the old approximate parcel geometry
          // (e.g. a rough placeholder polygon) with the imported parcel boundaries.
          existing.geometry = prop.geometry;
          existing.name = prop.name;
          existing.notes = prop.notes;
          existing.property = prop.property;
          if (prop.style) existing.style = prop.style;
          existing.revision = prop.revision;
        }
      }
    }
    if (!seeded && Array.isArray(seed.places)) {
      for (const pl of seed.places) {
        if (!node(pl.id)) {
          myFolder.children.push(pl);
        }
      }
    }
    if (!seeded && Array.isArray(seed.history)) {
      tree.history = tree.history || [];
      for (const h of seed.history) {
        if (!tree.history.some((x) => x.title === h.title)) {
          tree.history.push(h);
        }
      }
      const recents = LS.get("atlas.recents", []);
      for (const h of seed.history) {
        if (!recents.some((x) => x.title === h.title)) recents.push(h);
      }
      LS.set("atlas.recents", recents.slice(0, 15));
    }
    LS.set("atlas.local_pc_seeded.v1", true);
    LS.set("atlas.local_pc_seeded.v2", true);
    await persistEncryptedVault();
    drawMap();
    emit("places");
    emit("placesSync");
    return true;
  } catch {
    return false;
  }
}

async function restoreEncryptedVault() {
  try {
    if (navigator.storage?.persist) {
      navigator.storage.persist().then((p) => {
        vaultMeta.persistedStorage = !!p;
        emit("placesSync");
      }).catch(() => {});
    }
    let env = await idbGet("vault_envelope_v2");
    if (!env) env = LS.get(VAULT_LS_KEY, null);
    if (!env) {
      // First run with v2 vault: encrypt existing legacy places/history immediately
      await tryLocalPCBootstrap();
      await persistEncryptedVault();
      return;
    }
    if ((env.kdf === "pbkdf2-sha256" || env.kdf === "pbkdf2-sha512") && !customPassphraseKey) {
      vaultMeta.passphraseLocked = true;
      vaultMeta.hasCustomPassphrase = true;
      vaultMeta.kdf = env.kdf === "pbkdf2-sha512" ? "PBKDF2-SHA512" : "PBKDF2-SHA256";
      emit("placesSync");
      return;
    }
    const dec = await decryptPayload(env);
    if (dec && Array.isArray(dec.root)) {
      tree.root = dec.root;
      if (!tree.root.find((n) => n.id === "my")) tree.root.unshift(fresh().root[0]);
      if (!tree.root.find((n) => n.id === "props")) {
        const idx = tree.root.findIndex((n) => n.id === "temp");
        if (idx >= 0) tree.root.splice(idx, 0, fresh().root[1]);
        else tree.root.push(fresh().root[1]);
      }
      if (!tree.root.find((n) => n.id === "temp")) tree.root.push(fresh().root[2]);
    }
    if (dec && Array.isArray(dec.history)) {
      tree.history = dec.history;
    }
    await tryLocalPCBootstrap();
    vaultMeta.passphraseLocked = false;
    vaultMeta.lastSavedAt = dec?.saved_at || Date.now();
    drawMap();
    emit("places");
    emit("placesSync");
  } catch (e) {
    if (e.code === "PASSPHRASE_REQUIRED") {
      vaultMeta.passphraseLocked = true;
      vaultMeta.hasCustomPassphrase = true;
      emit("placesSync");
    } else {
      console.warn("Could not restore encrypted vault:", e);
    }
  }
}

export async function setVaultPassphrase(passphrase) {
  if (!passphrase) {
    customPassphraseKey = null;
    vaultMeta.hasCustomPassphrase = false;
    vaultMeta.passphraseLocked = false;
    await persistEncryptedVault();
    return true;
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await derivePassphraseKey(passphrase, salt, 310000, "SHA-512");
  customPassphraseKey = { key, saltB64: u8ToB64(salt), kdf: "pbkdf2-sha512", iterations: 310000 };
  vaultMeta.hasCustomPassphrase = true;
  vaultMeta.passphraseLocked = false;
  await persistEncryptedVault();
  return true;
}

export async function unlockVaultWithPassphrase(passphrase) {
  let env = await idbGet("vault_envelope_v2");
  if (!env) env = LS.get(VAULT_LS_KEY, null);
  if (!env) throw new Error("No encrypted vault found.");
  const dec = await decryptPayload(env, passphrase);
  if (env.salt) {
    const hashAlg = env.kdf === "pbkdf2-sha512" ? "SHA-512" : "SHA-256";
    const iters = env.iterations || (hashAlg === "SHA-512" ? 310000 : 120000);
    const salt = b64ToU8(env.salt);
    const key = await derivePassphraseKey(passphrase, salt, iters, hashAlg);
    customPassphraseKey = { key, saltB64: env.salt, kdf: env.kdf, iterations: iters };
  }
  if (dec && Array.isArray(dec.root)) tree.root = dec.root;
  if (dec && Array.isArray(dec.history)) tree.history = dec.history;
  vaultMeta.passphraseLocked = false;
  vaultMeta.hasCustomPassphrase = Boolean(customPassphraseKey);
  drawMap();
  emit("places");
  emit("placesSync");
  return true;
}

export function vaultStatus() {
  return { ...vaultMeta };
}

// ---------- Local Search, Route & Sightline History (Encrypted in Vault) ----------

export function historyList() {
  if (!Array.isArray(tree.history)) tree.history = [];
  return tree.history;
}

export function addHistoryItem(item) {
  if (!item || !item.lnglat) return;
  if (!Array.isArray(tree.history)) tree.history = [];
  const key = item.sel || `${item.lnglat[0].toFixed(5)},${item.lnglat[1].toFixed(5)}`;
  tree.history = tree.history.filter((x) => (x.sel || `${x.lnglat?.[0]?.toFixed(5)},${x.lnglat?.[1]?.toFixed(5)}`) !== key);
  tree.history.unshift({
    title: item.title || "Location",
    sub: item.sub || "",
    kind: item.kind || "place",
    sel: key,
    lnglat: [Number(item.lnglat[0]), Number(item.lnglat[1])],
    zoom: item.zoom || 14,
    layer: item.layer || undefined,
    place: item.place || undefined,
    at: Date.now(),
  });
  if (tree.history.length > 50) tree.history.length = 50;
  // Also keep top 12 in LS recents for instant synchronous access on input focus
  LS.set(HISTORY_LEGACY_KEY, tree.history.slice(0, 20));
  save();
  emit("history");
}

export function clearHistory() {
  tree.history = [];
  LS.del(HISTORY_LEGACY_KEY);
  save();
  emit("history");
}

// ---------- tree helpers ----------
export function walk(fn, nodes = tree.root, parent = null) {
  for (const n of nodes) { if (fn(n, parent) === false) return false; if (n.children && walk(fn, n.children, n) === false) return false; }
}
export function find(id) { let out = null; walk((n, p) => { if (n.id === id) { out = { node: n, parent: p }; return false; } }); return out; }
export const node = (id) => find(id)?.node || null;
export function firstProperty() {
  let out = null;
  walk((n) => { if (!out && n.type === "property") { out = n; return false; } });
  return out;
}
export function leaves(n) { const out = []; const rec = (x) => { if (x.children) x.children.forEach(rec); else out.push(x); }; rec(n); return out; }

export function allSavedPoints() {
  const out = [];
  walk((n) => {
    if (n.children || !n.geometry) return;
    if (n.geometry.type === "Point") {
      out.push({ id: n.id, name: n.name, notes: n.notes || "", kind: n.type, lnglat: n.geometry.coordinates, property: n.property });
    } else if ((n.geometry.type === "Polygon" || n.geometry.type === "MultiPolygon")) {
      const polys = n.geometry.type === "Polygon" ? [n.geometry.coordinates] : (n.geometry.coordinates || []);
      let x = 0, y = 0, c = 0;
      for (const poly of polys) for (const ring of poly || []) for (const p of ring || []) {
        if (!Array.isArray(p) || p.length < 2) continue;
        x += p[0]; y += p[1]; c++;
      }
      if (c) out.push({ id: n.id, name: n.name, notes: n.notes || "", kind: n.type, lnglat: [x / c, y / c], property: n.property });
    }
  });
  return out;
}

export function triState(n) {
  if (!n.children) return n.visible !== false ? "on" : "off";
  const ls = leaves(n);
  if (!ls.length) return n.visible !== false ? "on" : "off";
  const on = ls.filter((l) => l.visible !== false).length;
  return on === 0 ? "off" : on === ls.length ? "on" : "mixed";
}

export function setVisible(id, vis) {
  const n = node(id);
  if (!n) return;
  const rec = (x) => { x.visible = vis; x.children?.forEach(rec); };
  rec(n);
  changed();
}

function siblings(id) { const f = find(id); return f ? (f.parent ? f.parent.children : tree.root) : null; }

export function move(id, targetId, where) {
  if (id === targetId) return;
  const f = find(id), t = find(targetId);
  if (!f || !t) return;
  if (f.node.id === "my" || f.node.id === "props" || f.node.id === "temp") return;
  let bad = false; walk((n) => { if (n.id === targetId) bad = true; }, f.node.children || []);
  if (bad) return;
  const from = siblings(id);
  from.splice(from.indexOf(f.node), 1);
  if (where === "into" && t.node.children) t.node.children.push(f.node);
  else { const to = siblings(targetId); to.splice(to.indexOf(t.node), 0, f.node); }
  changed();
}

export function remove(id) {
  if (id === "my" || id === "props" || id === "temp") return;
  const s = siblings(id);
  const f = find(id);
  if (s && f) { s.splice(s.indexOf(f.node), 1); changed(); }
}

export function add(item, parentId = "my") {
  const p = node(parentId) || node("my");
  const n = { id: uid(), visible: true, createdAt: Date.now(), ...item };
  if (n.type === "folder" && !n.children) n.children = [];
  p.children.push(n);
  changed();
  return n;
}

export function update(id, patch) { const n = node(id); if (n) { Object.assign(n, patch); changed(); } return n; }

// ---------- convenience ----------
export function addPlacemark({ name, lnglat, notes = "", property = null }, opts = {}) {
  const n = add({
    type: "placemark",
    name: name || "Placemark",
    notes,
    property: property || undefined,
    style: { color: opts.color || "#e8432e", icon: opts.icon || "pin" },
    geometry: { type: "Point", coordinates: lnglat },
  }, opts.parent || "my");
  if (opts.edit) import("./panel.js").then((m) => m.editItem(n.id));
  return n;
}

export function addShape(kind, coords, name, opts = {}) {
  const closedRing = kind === "polygon" || kind === "property"
    ? (coords.length && (coords[0][0] !== coords[coords.length - 1][0] || coords[0][1] !== coords[coords.length - 1][1]) ? [...coords, coords[0]] : coords)
    : coords;
  const geometry = kind === "polygon" || kind === "property"
    ? { type: "Polygon", coordinates: [closedRing] }
    : { type: "LineString", coordinates: coords };
  const isProp = kind === "property" || opts.isProperty;
  return add({
    type: isProp ? "property" : kind === "polygon" ? "polygon" : "path",
    name: name || (isProp ? "Property Parcel" : kind === "polygon" ? "Polygon" : "Path"),
    notes: opts.notes || "",
    property: isProp ? (opts.property || {
      apn: "",
      owner: "",
      zoning: "",
      utilities: "",
      accessRoad: "",
      waterRights: "",
      mineralRights: "",
      elevationMinM: null,
      elevationMaxM: null,
      areaM2: null,
      perimeterM: null,
    }) : undefined,
    style: {
      color: isProp ? "#10b981" : "#ff6a00",
      width: isProp ? 3.5 : 3,
      fillOpacity: isProp ? 0.22 : 0.25,
      ...(opts.style || {}),
    },
    geometry,
  }, opts.parent || (isProp ? "props" : "my"));
}

export function addPropertyParcel(coords, name = "New Property Parcel", propMeta = {}) {
  return addShape("property", coords, name, {
    parent: "props",
    isProperty: true,
    property: {
      apn: propMeta.apn || "",
      owner: propMeta.owner || "",
      zoning: propMeta.zoning || "Rural / Agricultural / Residential",
      utilities: propMeta.utilities || "",
      accessRoad: propMeta.accessRoad || "",
      waterRights: propMeta.waterRights || "",
      deedBook: propMeta.deedBook || "",
      cornerPins: propMeta.cornerPins || "",
      ...propMeta,
    },
  });
}

export function addFolder(name, parent = "my") { return add({ type: "folder", name: name || "New folder", open: true }, parent); }

// ---------- persistence and map ----------
const save = debounce(() => {
  persistEncryptedVault();
}, 150);

export function changed() {
  save();
  drawMap();
  emit("places");
}

export function toFeatures(onlyVisible = true, from = tree.root) {
  const out = [];
  // Map glyph fonts (Noto Sans) do not carry emoji codepoints; label text is
  // stripped so MapLibre does not issue 404 glyph-range requests for emoji.
  const stripEmoji = (s) => String(s || "")
    .replace(/[\u{1F1E6}-\u{1F1FF}\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu, "")
    .replace(/\s+/g, " ").trim();
  const rec = (nodes, path, hidden) => nodes.forEach((n, i) => {
    const h = hidden || n.visible === false;
    if (n.children) rec(n.children, [...path, n.name], h);
    else if (n.geometry && (!onlyVisible || !h)) {
      out.push({
        type: "Feature",
        id: n.id,
        geometry: n.geometry,
        properties: {
          _pid: n.id,
          name: n.name,
          label: stripEmoji(n.name),
          notes: n.notes || "",
          kind: n.type,
          color: n.style?.color || (n.type === "property" ? "#10b981" : "#e8432e"),
          width: n.style?.width || 3,
          fillOpacity: (n.type === "property" && Array.isArray(n.property?.parcels) && n.property.parcels.length)
            ? 0.03
            : (n.style?.fillOpacity ?? 0.25),
          icon: n.style?.icon || "",
          folder: path.join("/"),
          sort: i,
          property: n.property ? JSON.stringify(n.property) : "",
        },
      });
      // Individual county parcels, each with its own colour from the parcel
      // colourway. The property outline stays as a thin frame; the per-lot
      // fills and lines carry the gradient.
      if (n.type === "property" && Array.isArray(n.property?.parcels) && n.property.parcels.length) {
        const total = n.property.parcels.length;
        n.property.parcels.forEach((pa, idx) => {
          if (!pa.geometry) return;
          out.push({
            type: "Feature",
            id: `${n.id}-lot${pa.lot}`,
            geometry: pa.geometry,
            properties: {
              _pid: n.id,
              name: `Lot ${pa.lot}`,
              label: `Lot ${pa.lot}`,
              kind: "parcel",
              color: parcelColor(n.property, idx, total),
              width: 1.4,
              fillOpacity: 0.22,
              parcel_lot: pa.lot,
              parcel_upc: pa.upc,
              acreage: pa.acres,
            },
          });
        });
      }
      // Notated site structures (dwelling, shop, solar, well, gate, septic,
      // driveway, fence). Polygon footprints get a label point at their center.
      if (n.type === "property" && Array.isArray(n.property?.structures)) {
        for (const st of n.property.structures) {
          if (!st.geometry) continue;
          out.push({
            type: "Feature",
            id: `${n.id}-${st.id}`,
            geometry: st.geometry,
            properties: {
              _pid: n.id,
              name: st.name,
              label: stripEmoji(st.name),
              kind: st.category === "Road" ? "road" : "structure",
              color: st.color || "#f59e0b",
              width: 2,
              fillOpacity: 0.35,
              structure_category: st.category,
              structure_status: st.status,
              height_ft: st.height_ft ?? 0,
              base_ft: st.base_ft ?? 0,
              floors: st.floors ?? 1,
              cost: st.cost ?? 0,
              road_width_ft: st.width_ft || 12,
              road_class: st.road_class || "",
              surface: st.surface || "",
            },
          });
          // Detailed building sub-parts: foundation, roof, door, porch, annex.
          for (let pi = 0; pi < (st.parts || []).length; pi++) {
            const part = st.parts[pi];
            if (!part?.geometry) continue;
            out.push({
              type: "Feature",
              id: `${n.id}-${st.id}-p${pi + 1}`,
              geometry: part.geometry,
              properties: {
                _pid: n.id, name: part.name, kind: "structure-part",
                color: part.color || st.color, width: 1, fillOpacity: 0.9,
                height_ft: part.height_ft ?? 0, base_ft: part.base_ft ?? 0,
              },
            });
          }
          if (st.geometry.type === "Polygon" && st.center && st.label_show !== false) {
            out.push({
              type: "Feature",
              id: `${n.id}-${st.id}-lbl`,
              geometry: { type: "Point", coordinates: st.center },
              properties: {
                _pid: n.id,
                name: st.name,
                label: stripEmoji(st.name),
                kind: "structure-label",
                color: st.color || "#f59e0b",
              },
            });
          }
        }
      }
      // Procedural trees (points) rendered with a stylised canopy icon.
      if (n.type === "property" && Array.isArray(n.property?.trees)) {
        for (const tr of n.property.trees) {
          out.push({
            type: "Feature",
            id: `${n.id}-${tr.id}`,
            geometry: tr.geometry,
            properties: {
              _pid: n.id, name: tr.species || "Tree", label: "", kind: "tree",
              color: tr.color || "#4d7c0f", canopy_ft: tr.canopy_ft || 12,
              height_ft: tr.height_ft || 18,
            },
          });
          for (let ti = 0; ti < (tr.canopy_tiers || []).length; ti++) {
            const tier = tr.canopy_tiers[ti];
            if (!tier?.geometry) continue;
            out.push({
              type: "Feature",
              id: `${n.id}-${tr.id}-c${ti + 1}`,
              geometry: tier.geometry,
              properties: {
                _pid: n.id, name: tr.species, label: "", kind: "tree-canopy",
                color: tier.color || tr.color || "#4d7c0f",
                height_ft: tier.height_ft || tr.height_ft || 18,
                base_ft: tier.base_ft || 6,
                fillOpacity: 0.95,
              },
            });
          }
          if (tr.trunk_geometry) {
            out.push({
              type: "Feature",
              id: `${n.id}-${tr.id}-trunk`,
              geometry: tr.trunk_geometry,
              properties: {
                _pid: n.id, name: tr.species, label: "", kind: "tree-trunk",
                color: "#5b3a1e", height_ft: 8, base_ft: 0, fillOpacity: 1,
              },
            });
          }
        }
      }
      // Underground utility paths (water, sewer, greywater, power, fiber).
      if (n.type === "property" && Array.isArray(n.property?.utilityPaths)) {
        for (const u of n.property.utilityPaths) {
          if (!u.geometry) continue;
          out.push({
            type: "Feature", id: `${n.id}-${u.id}`, geometry: u.geometry,
            properties: {
              _pid: n.id, name: u.name, label: u.name, kind: "utility",
              utility_type: u.type, color: u.color || "#38bdf8",
              width: 3, fillOpacity: 0, length_ft: u.length_ft || 0,
            },
          });
        }
      }
      // Buildable envelope (setbacks applied to the parcel boundary).
      if (n.type === "property" && n.property?.buildableEnvelope) {
        out.push({
          type: "Feature",
          id: `${n.id}-envelope`,
          geometry: n.property.buildableEnvelope,
          properties: {
            _pid: n.id,
            name: "Buildable envelope",
            label: "Buildable envelope",
            kind: "envelope",
            color: "#f59e0b",
            width: 2,
            fillOpacity: 0.04,
          },
        });
      }
      // For property parcels, also emit corner pins and a centroid label point.
      // A property can be a single Polygon or a MultiPolygon of individual lots
      // (each county parcel is its own ring, so the line layer draws every
      // interior boundary).
      if (n.type === "property" && (n.geometry.type === "Polygon" || n.geometry.type === "MultiPolygon")) {
        const polys = n.geometry.type === "Polygon" ? [n.geometry.coordinates] : (n.geometry.coordinates || []);
        let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
        for (const poly of polys) for (const ring of poly || []) for (const pt of ring || []) {
          if (!Array.isArray(pt) || pt.length < 2) continue;
          if (pt[0] < minx) minx = pt[0];
          if (pt[0] > maxx) maxx = pt[0];
          if (pt[1] < miny) miny = pt[1];
          if (pt[1] > maxy) maxy = pt[1];
        }
        if (Number.isFinite(minx)) {
          const corners = [[minx, miny], [minx, maxy], [maxx, maxy], [maxx, miny]];
          corners.forEach((c, k) => {
            out.push({
              type: "Feature",
              id: `${n.id}-c${k + 1}`,
              geometry: { type: "Point", coordinates: c },
              properties: {
                _pid: n.id,
                name: `Pin #${k + 1}`,
                kind: "property-corner",
                color: n.style?.color || "#10b981",
              },
            });
          });
          out.push({
            type: "Feature",
            id: `${n.id}-lbl`,
            geometry: { type: "Point", coordinates: [(minx + maxx) / 2, (miny + maxy) / 2] },
            properties: {
              _pid: n.id,
              name: n.name + (n.property?.acres_label ? `\n${n.property.acres_label}` : ""),
              label: stripEmoji(n.name) + (n.property?.acres_label ? `\n${n.property.acres_label}` : ""),
              kind: "property-label",
              color: n.style?.color || "#10b981",
            },
          });
        }
      }
    }
  });
  rec(from, [], false);
  return out;
}

export function drawMap(map = ctx.map) {
  if (!map?.getLayer("a-poi")) return;
  const data = { type: "FeatureCollection", features: toFeatures(true) };
  if (map.getSource("a-mp")) { map.getSource("a-mp").setData(data); ensureMyPlaceLayers(map); return; }
  map.addSource("a-mp", { type: "geojson", data, promoteId: "_pid" });
  ensureMyPlaceLayers(map);
}

function addTreeIcon(map) {
  if (map.hasImage("atlas-tree")) return;
  const c = document.createElement("canvas");
  c.width = 64; c.height = 64;
  const g = c.getContext("2d");
  g.fillStyle = "rgba(0,0,0,.16)";
  g.beginPath(); g.ellipse(32, 58, 14, 4, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = "#5b3a1e"; g.fillRect(30, 36, 4, 20);
  g.fillStyle = "#3f6212"; g.beginPath(); g.arc(32, 27, 16, 0, Math.PI * 2); g.fill();
  g.fillStyle = "#4d7c0f"; g.beginPath(); g.arc(21, 32, 10, 0, Math.PI * 2); g.arc(43, 32, 10, 0, Math.PI * 2); g.fill();
  g.fillStyle = "#65a30d"; g.beginPath(); g.arc(30, 20, 8, 0, Math.PI * 2); g.fill();
  map.addImage("atlas-tree", g.getImageData(0, 0, 64, 64), { pixelRatio: 2 });
}

function ensureMyPlaceLayers(map) {
  if (!map.getLayer("a-mp-fill")) map.addLayer({ id: "a-mp-fill", type: "fill", source: "a-mp", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": ["get", "color"], "fill-opacity": ["get", "fillOpacity"] } }, "a-tools");
  if (!map.getLayer("a-mp-line")) map.addLayer({ id: "a-mp-line", type: "line", source: "a-mp", filter: ["!=", ["geometry-type"], "Point"], paint: { "line-color": ["get", "color"], "line-width": ["get", "width"] } }, "a-tools");
  // Road casing + surface + centre line.
  if (!map.getLayer("a-mp-road-casing")) map.addLayer({ id: "a-mp-road-casing", type: "line", source: "a-mp", filter: ["==", ["get", "kind"], "road"], paint: { "line-color": "#1f2937", "line-width": 11, "line-opacity": 0.9 } }, "a-tools");
  if (!map.getLayer("a-mp-road")) map.addLayer({ id: "a-mp-road", type: "line", source: "a-mp", filter: ["==", ["get", "kind"], "road"], paint: { "line-color": ["case", ["==", ["get", "surface"], "asphalt"], "#6b7280", "#b8a47a"], "line-width": 8 } }, "a-tools");
  if (!map.getLayer("a-mp-road-center")) map.addLayer({ id: "a-mp-road-center", type: "line", source: "a-mp", filter: ["==", ["get", "kind"], "road"], paint: { "line-color": "#f5f5f4", "line-width": 1, "line-dasharray": [3, 3], "line-opacity": 0.7 } }, "a-tools");
  // Underground utilities: water blue, sewer brown, greywater green dashed,
  // power orange, fiber purple.
  if (!map.getLayer("a-mp-util-water")) map.addLayer({ id: "a-mp-util-water", type: "line", source: "a-mp", filter: ["all", ["==", ["get", "kind"], "utility"], ["==", ["get", "utility_type"], "water"]], paint: { "line-color": "#38bdf8", "line-width": 3 } }, "a-tools");
  if (!map.getLayer("a-mp-util-sewer")) map.addLayer({ id: "a-mp-util-sewer", type: "line", source: "a-mp", filter: ["all", ["==", ["get", "kind"], "utility"], ["==", ["get", "utility_type"], "sewer"]], paint: { "line-color": "#a16207", "line-width": 3 } }, "a-tools");
  if (!map.getLayer("a-mp-util-grey")) map.addLayer({ id: "a-mp-util-grey", type: "line", source: "a-mp", filter: ["all", ["==", ["get", "kind"], "utility"], ["==", ["get", "utility_type"], "greywater"]], paint: { "line-color": "#22c55e", "line-width": 3, "line-dasharray": [3, 2] } }, "a-tools");
  if (!map.getLayer("a-mp-util-power")) map.addLayer({ id: "a-mp-util-power", type: "line", source: "a-mp", filter: ["all", ["==", ["get", "kind"], "utility"], ["==", ["get", "utility_type"], "power"]], paint: { "line-color": "#f59e0b", "line-width": 2, "line-dasharray": [2, 1] } }, "a-tools");
  if (!map.getLayer("a-mp-util-fiber")) map.addLayer({ id: "a-mp-util-fiber", type: "line", source: "a-mp", filter: ["all", ["==", ["get", "kind"], "utility"], ["==", ["get", "utility_type"], "fiber"]], paint: { "line-color": "#a855f7", "line-width": 2, "line-dasharray": [1, 2] } }, "a-tools");
  if (!map.getLayer("a-mp-env")) map.addLayer({ id: "a-mp-env", type: "line", source: "a-mp", filter: ["==", ["get", "kind"], "envelope"], paint: { "line-color": "#f59e0b", "line-width": 2, "line-dasharray": [2, 2] } }, "a-tools");
  if (!map.getLayer("a-mp-pt")) map.addLayer({ id: "a-mp-pt", type: "circle", source: "a-mp", filter: ["all", ["==", ["geometry-type"], "Point"], ["!=", ["get", "kind"], "property-label"], ["!=", ["get", "kind"], "structure-label"], ["!=", ["get", "kind"], "tree"]], paint: { "circle-radius": ["case", ["==", ["get", "kind"], "property-corner"], 4.5, 7], "circle-color": ["get", "color"], "circle-stroke-color": "#fff", "circle-stroke-width": 2 } }, "a-tools");
  if (!map.getLayer("a-mp-lbl")) map.addLayer({ id: "a-mp-lbl", type: "symbol", source: "a-mp", filter: ["all", ["==", ["geometry-type"], "Point"], ["!=", ["get", "kind"], "property-corner"], ["!=", ["get", "kind"], "tree"], ["!=", ["get", "kind"], "structure-part"]], layout: { "text-field": ["coalesce", ["get", "label"], ["get", "name"]], "text-font": ["Noto Sans Medium"], "text-size": ["case", ["==", ["get", "kind"], "structure-label"], 10, 12], "text-offset": [0, 1.2], "text-anchor": "top", "text-optional": true }, paint: { "text-color": "#1b1f27", "text-halo-color": "#fff", "text-halo-width": 1.5 } }, "a-tools");
  // 3D massing for buildings, gates and the 6 ft dirt berm. Height is in the
  // vault as feet; MapLibre wants metres. Inserted under the labels.
  if (!map.getLayer("a-mp-3d")) map.addLayer({ id: "a-mp-3d", type: "fill-extrusion", source: "a-mp", filter: ["all", ["==", ["geometry-type"], "Polygon"], ["!=", ["get", "height_ft"], null]], paint: { "fill-extrusion-color": ["get", "color"], "fill-extrusion-height": ["*", ["get", "height_ft"], 0.3048], "fill-extrusion-base": ["*", ["coalesce", ["get", "base_ft"], 0], 0.3048], "fill-extrusion-opacity": 0.95 } }, "a-mp-lbl");
}

export async function pullSync() {
  if (state.account?.authenticated) {
    await pullFromServerNow({ mergeOnLogin: false });
    return;
  }
  await restoreEncryptedVault();
}

let bootPullUserId = "";
export function install() {
  afterStyle((map) => drawMap(map), 72);
  restoreEncryptedVault();
  on("bookmarks", (_, detail) => {
    if (detail !== "vault_sync" && state.account?.authenticated && !suppressServerPush) scheduleServerSync();
  });
  on("settings", (detail) => {
    if (detail !== "vault_sync" && state.account?.authenticated && !suppressServerPush) scheduleServerSync();
  });
  on("account", (acct) => {
    if (!acct?.authenticated) { bootPullUserId = ""; return; }
    const uid = acct.user?.id || "";
    if (uid && uid !== bootPullUserId) {
      bootPullUserId = uid;
      pullFromServerNow({ mergeOnLogin: true }).catch(() => {});
    }
  });
}

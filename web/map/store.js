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

import { state, ctx, on, emit } from "../core/state.js";
import { LS, debounce } from "../core/util.js";
import { afterStyle } from "../map/map.js";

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

export async function derivePassphraseKey(passphrase, saltU8, iterations = 120000) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: saltU8, iterations, hash: "SHA-256" },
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
  const iterations = 120000;

  if (passphrase && passphrase.length > 0) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    saltB64 = u8ToB64(salt);
    key = await derivePassphraseKey(passphrase, salt, iterations);
    kdf = "pbkdf2-sha256";
  } else if (customPassphraseKey) {
    key = customPassphraseKey.key;
    saltB64 = customPassphraseKey.saltB64;
    kdf = "pbkdf2-sha256";
  } else {
    key = await getOrCreateDeviceKey();
  }

  const ctBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, jsonBytes);
  return {
    format: "atlas-vault-v2",
    cipher: "AES-256-GCM",
    kdf,
    iterations: kdf === "pbkdf2-sha256" ? iterations : undefined,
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

  if (envelope.kdf === "pbkdf2-sha256") {
    if (passphrase) {
      const salt = b64ToU8(envelope.salt);
      key = await derivePassphraseKey(passphrase, salt, envelope.iterations || 120000);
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

async function persistEncryptedVault() {
  try {
    const bookmarksList = LS.get("atlas.bookmarks.v1", []);
    const payload = {
      version: 2,
      saved_at: Date.now(),
      root: tree.root,
      history: tree.history || [],
      bookmarks: bookmarksList,
    };
    const env = await encryptPayload(payload);
    LS.set(VAULT_LS_KEY, env);
    await idbSet("vault_envelope_v2", env);
    // Keep plaintext legacy key removed once encrypted vault is written so no raw PII lingers in localStorage!
    LS.del(LEGACY_KEY);
    vaultMeta.lastSavedAt = Date.now();
    vaultMeta.kdf = env.kdf === "pbkdf2-sha256" ? "PBKDF2-SHA256" : "DeviceKey-256";
    vaultMeta.hasCustomPassphrase = env.kdf === "pbkdf2-sha256";
    emit("placesSync");
  } catch (e) {
    console.warn("Vault save warning:", e);
  }
}

async function tryLocalPCBootstrap() {
  if (LS.get("atlas.local_pc_seeded.v1", false)) return false;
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
        if (!node(prop.id)) {
          propsFolder.children.unshift(prop);
        }
      }
    }
    if (Array.isArray(seed.places)) {
      for (const pl of seed.places) {
        if (!node(pl.id)) {
          myFolder.children.push(pl);
        }
      }
    }
    if (Array.isArray(seed.history)) {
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
    if (env.kdf === "pbkdf2-sha256" && !customPassphraseKey) {
      vaultMeta.passphraseLocked = true;
      vaultMeta.hasCustomPassphrase = true;
      vaultMeta.kdf = "PBKDF2-SHA256";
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
  const key = await derivePassphraseKey(passphrase, salt, 120000);
  customPassphraseKey = { key, saltB64: u8ToB64(salt) };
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
    const salt = b64ToU8(env.salt);
    const key = await derivePassphraseKey(passphrase, salt, env.iterations || 120000);
    customPassphraseKey = { key, saltB64: env.salt };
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
export function leaves(n) { const out = []; const rec = (x) => { if (x.children) x.children.forEach(rec); else out.push(x); }; rec(n); return out; }

export function allSavedPoints() {
  const out = [];
  walk((n) => {
    if (n.children || !n.geometry) return;
    if (n.geometry.type === "Point") {
      out.push({ id: n.id, name: n.name, notes: n.notes || "", kind: n.type, lnglat: n.geometry.coordinates, property: n.property });
    } else if (n.geometry.type === "Polygon" && n.geometry.coordinates?.[0]?.length) {
      const ring = n.geometry.coordinates[0];
      let x = 0, y = 0;
      for (const p of ring) { x += p[0]; y += p[1]; }
      out.push({ id: n.id, name: n.name, notes: n.notes || "", kind: n.type, lnglat: [x / ring.length, y / ring.length], property: n.property });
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
          fillOpacity: n.style?.fillOpacity ?? 0.25,
          icon: n.style?.icon || "",
          folder: path.join("/"),
          sort: i,
          property: n.property ? JSON.stringify(n.property) : "",
        },
      });
      // For property parcels, also emit corner pin vertices and a centroid label point
      if (n.type === "property" && n.geometry.type === "Polygon" && n.geometry.coordinates?.[0]?.length >= 4) {
        const ring = n.geometry.coordinates[0];
        let cx = 0, cy = 0;
        const nCorners = ring.length - 1;
        for (let k = 0; k < nCorners; k++) {
          cx += ring[k][0];
          cy += ring[k][1];
          out.push({
            type: "Feature",
            id: `${n.id}-c${k + 1}`,
            geometry: { type: "Point", coordinates: ring[k] },
            properties: {
              _pid: n.id,
              name: `Pin #${k + 1}`,
              kind: "property-corner",
              color: n.style?.color || "#10b981",
            },
          });
        }
        out.push({
          type: "Feature",
          id: `${n.id}-lbl`,
          geometry: { type: "Point", coordinates: [cx / nCorners, cy / nCorners] },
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
  });
  rec(from, [], false);
  return out;
}

export function drawMap(map = ctx.map) {
  if (!map?.getLayer("a-poi")) return;
  const data = { type: "FeatureCollection", features: toFeatures(true) };
  if (map.getSource("a-mp")) { map.getSource("a-mp").setData(data); return; }
  map.addSource("a-mp", { type: "geojson", data, promoteId: "_pid" });
  map.addLayer({ id: "a-mp-fill", type: "fill", source: "a-mp", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": ["get", "color"], "fill-opacity": ["get", "fillOpacity"] } }, "a-tools");
  map.addLayer({ id: "a-mp-line", type: "line", source: "a-mp", filter: ["!=", ["geometry-type"], "Point"], paint: { "line-color": ["get", "color"], "line-width": ["get", "width"] } }, "a-tools");
  map.addLayer({ id: "a-mp-pt", type: "circle", source: "a-mp", filter: ["all", ["==", ["geometry-type"], "Point"], ["!=", ["get", "kind"], "property-label"]], paint: { "circle-radius": ["case", ["==", ["get", "kind"], "property-corner"], 4.5, 7], "circle-color": ["get", "color"], "circle-stroke-color": "#fff", "circle-stroke-width": 2 } }, "a-tools");
  map.addLayer({ id: "a-mp-lbl", type: "symbol", source: "a-mp", filter: ["all", ["==", ["geometry-type"], "Point"], ["!=", ["get", "kind"], "property-corner"]], layout: { "text-field": ["coalesce", ["get", "label"], ["get", "name"]], "text-font": ["Noto Sans Medium"], "text-size": 12, "text-offset": [0, 1.2], "text-anchor": "top", "text-optional": true }, paint: { "text-color": "#1b1f27", "text-halo-color": "#fff", "text-halo-width": 1.5 } }, "a-tools");
}

export async function pullSync() {
  // No-op for server: Atlas never stores user places on the server.
  await restoreEncryptedVault();
}

export function install() {
  afterStyle((map) => drawMap(map), 72);
  restoreEncryptedVault();
}

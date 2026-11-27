// WebAuthn Passkey device linking + cryptographic IP binding client helpers.

import { api, setKey, whoami } from "./api.js";

export function bytesToB64u(buf) {
  if (!buf) return "";
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uToBytes(str) {
  const s = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function defaultDeviceName() {
  const ua = navigator.userAgent || "";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Macintosh|Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Device";
  const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) && !/Chromium/.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return `${os} ${br}`;
}

export function passkeySupported() {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential !== "undefined" && !!navigator.credentials?.create;
}

export function passkeyStatus() {
  return api("/api/auth/passkey/status");
}

export async function registerPasskey(name, pairCode = "") {
  const devName = (name || "").trim() || defaultDeviceName();
  const opts = await api("/api/auth/passkey/register/begin", {
    method: "POST",
    body: { name: devName, pair_code: pairCode.trim() },
  });
  const pubKey = {
    ...opts,
    challenge: b64uToBytes(opts.challenge),
    user: { ...opts.user, id: b64uToBytes(opts.user.id) },
  };
  const cred = await navigator.credentials.create({ publicKey: pubKey });
  if (!cred || !cred.response) throw new Error("Passkey creation was cancelled.");
  const resp = cred.response;
  const authData = resp.getAuthenticatorData ? resp.getAuthenticatorData() : null;
  const spki = resp.getPublicKey ? resp.getPublicKey() : null;
  const alg = resp.getPublicKeyAlgorithm ? resp.getPublicKeyAlgorithm() : -7;
  const res = await api("/api/auth/passkey/register/finish", {
    method: "POST",
    body: {
      name: devName,
      cred_id: bytesToB64u(cred.rawId),
      client_data_json: bytesToB64u(resp.clientDataJSON),
      authenticator_data: bytesToB64u(authData),
      attestation_object: bytesToB64u(resp.attestationObject),
      public_key_spki: bytesToB64u(spki),
      alg,
      pair_code: pairCode.trim(),
    },
  });
  if (res.key) setKey(res.key);
  await whoami(true);
  return res;
}

export async function loginPasskey() {
  const opts = await api("/api/auth/passkey/login/begin", { method: "POST", body: {} });
  const pubKey = {
    challenge: b64uToBytes(opts.challenge),
    rpId: opts.rpId,
    timeout: opts.timeout || 120000,
    userVerification: opts.userVerification || "preferred",
  };
  if (Array.isArray(opts.allowCredentials) && opts.allowCredentials.length) {
    pubKey.allowCredentials = opts.allowCredentials.map((c) => ({
      ...c,
      id: b64uToBytes(c.id),
    }));
  }
  const cred = await navigator.credentials.get({ publicKey: pubKey });
  if (!cred || !cred.response) throw new Error("Passkey sign-in was cancelled.");
  const resp = cred.response;
  const res = await api("/api/auth/passkey/login/finish", {
    method: "POST",
    body: {
      cred_id: bytesToB64u(cred.rawId),
      client_data_json: bytesToB64u(resp.clientDataJSON),
      authenticator_data: bytesToB64u(resp.authenticatorData),
      signature: bytesToB64u(resp.signature),
    },
  });
  if (res.key) setKey(res.key);
  await whoami(true);
  return res;
}

export async function bindCurrentIP() {
  const res = await api("/api/auth/passkey/bind-ip", { method: "POST", body: {} });
  await whoami(true);
  return res;
}

export async function unbindIP(ip = "") {
  const q = ip ? `?ip=${encodeURIComponent(ip)}` : "";
  const res = await api(`/api/auth/passkey/bind-ip${q}`, { method: "DELETE" });
  await whoami(true);
  return res;
}

export function createPairCode() {
  return api("/api/auth/passkey/pair-code", { method: "POST", body: {} });
}

export async function redeemPairCode(code, name) {
  const devName = (name || "").trim() || defaultDeviceName();
  const res = await api("/api/auth/passkey/pair-redeem", {
    method: "POST",
    body: { code: code.trim(), name: devName },
  });
  if (res.key) setKey(res.key);
  await whoami(true);
  return res;
}

export function deletePasskey(id) {
  return api(`/api/auth/passkey/${encodeURIComponent(id)}`, { method: "DELETE" });
}

// Post-Quantum User Accounts & Encrypted Server Vault Sync (`core/account.js`).
//
// Unregistered guests stay 100% local (browser IndexedDB + localStorage only).
// Registered accounts authenticate with Argon2id + 256-bit opaque tokens and sync
// their user vault encrypted on the server with ML-KEM-1024 + HKDF-SHA3-256 + AES-256-GCM.

import { state, set, emit, on } from "./state.js";
import { api } from "./api.js";
import { defaultDeviceName } from "./passkey.js";
import { el, copyText, ago } from "../core/util.js";
import { toast } from "../ui/toast.js";
import { syncToServerNow, pullFromServerNow, vaultStatus } from "../places/store.js";

let root = null;
let guestTab = "login"; // "login" | "register" | "recover"
let shownRecoveryCodes = null;
let installed = false;

export const accountState = () => state.account;
export const isRegisteredUser = () => Boolean(state.account?.authenticated && state.account?.user);

export function updateVaultMetaFromServer(vaultMeta) {
  if (!state.account) return;
  state.account = { ...state.account, vault: vaultMeta || state.account.vault };
  emit("account", state.account);
  if (root) draw();
}

export async function refreshAccount() {
  try {
    const res = await api("/api/account/me");
    const next = {
      loaded: true,
      authenticated: Boolean(res.authenticated),
      user: res.user || null,
      vault: res.vault || null,
      sessions: res.sessions || [],
      security: res.security || null,
      allow_registration: res.allow_registration !== false,
    };
    set("account", next);
    return next;
  } catch {
    const fallback = {
      loaded: true,
      authenticated: false,
      user: null,
      vault: null,
      sessions: [],
      security: state.account?.security || null,
      allow_registration: true,
    };
    set("account", fallback);
    return fallback;
  }
}

export async function registerUser({ username, displayName, password }) {
  const res = await api("/api/account/register", {
    method: "POST",
    body: {
      username,
      display_name: displayName,
      password,
      device: defaultDeviceName(),
    },
  });
  shownRecoveryCodes = Array.isArray(res.recovery_codes) ? res.recovery_codes : null;
  await refreshAccount();
  // Preserve and upload current local data immediately on registration.
  try { await syncToServerNow({ initial: true }); } catch {}
  return res;
}

export async function loginUser({ username, password }) {
  const res = await api("/api/account/login", {
    method: "POST",
    body: {
      username,
      password,
      device: defaultDeviceName(),
    },
  });
  shownRecoveryCodes = null;
  await refreshAccount();
  try { await pullFromServerNow({ mergeOnLogin: true }); } catch {}
  return res;
}

export async function logoutUser(all = false) {
  await api("/api/account/logout", { method: "POST", body: { all } });
  shownRecoveryCodes = null;
  await refreshAccount();
}

export async function changeUserPassword(currentPassword, newPassword) {
  return api("/api/account/password", {
    method: "POST",
    body: { current_password: currentPassword, new_password: newPassword },
  });
}

export async function recoverUserPassword({ username, recoveryCode, newPassword }) {
  const res = await api("/api/account/recover", {
    method: "POST",
    body: {
      username,
      recovery_code: recoveryCode,
      new_password: newPassword,
      device: defaultDeviceName(),
    },
  });
  await refreshAccount();
  try { await pullFromServerNow({ mergeOnLogin: true }); } catch {}
  return res;
}

export async function rotateUserKEM() {
  const res = await api("/api/account/rotate-kem", { method: "POST", body: {} });
  await refreshAccount();
  return res;
}

export async function revokeUserSession(sid) {
  const res = await api(`/api/account/sessions/${encodeURIComponent(sid)}`, { method: "DELETE" });
  if (res.logged_out) {
    await refreshAccount();
  } else if (state.account) {
    set("account", { ...state.account, sessions: res.sessions || [] });
  }
  return res;
}

export async function deleteUserAccount(password) {
  await api("/api/account", { method: "DELETE", body: { password } });
  shownRecoveryCodes = null;
  await refreshAccount();
}

export async function loadServerVault() {
  return api("/api/account/vault");
}

export async function saveServerVault(payload, expectedRev = 0) {
  const res = await api("/api/account/vault", {
    method: "PUT",
    body: { expected_rev: expectedRev, payload },
  });
  if (res.vault) updateVaultMetaFromServer(res.vault);
  return res;
}

export async function deleteServerVault() {
  const res = await api("/api/account/vault", { method: "DELETE" });
  if (res.vault) updateVaultMetaFromServer(res.vault);
  return res;
}

function fmtBytes(n) {
  if (!n || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

function renderSecuritySpec(host) {
  const sec = state.account?.security || {
    kem: "ML-KEM-1024 (NIST FIPS 203)",
    aead: "AES-256-GCM (256-bit, Grover-safe)",
    kdf: "Argon2id (64 MiB, t=3, p=4) + HKDF-SHA3-256",
    hash: "SHA3-256 (NIST FIPS 202)",
    session: "256-bit opaque token (SHA3-256 hashed)",
    transport: "TLS 1.3 (X25519MLKEM768 hybrid PQ KEX)",
  };
  host.append(
    el("div.acct-box",
      el("div.acct-box-head", el("strong", "Post-Quantum Security Architecture")),
      el("div.kv",
        el("span", "Key Encapsulation"), el("span.mono", sec.kem),
        el("span", "Data Cipher"), el("span.mono", sec.aead),
        el("span", "Key Derivation"), el("span.mono", sec.kdf),
        el("span", "Digest"), el("span.mono", sec.hash),
        el("span", "Session Auth"), el("span.mono", sec.session),
        el("span", "Transport"), el("span.mono", sec.transport),
      ),
    ),
  );
}

function drawGuest() {
  root.append(
    el("div.acct-banner.acct-guest",
      el("div.acct-row-between",
        el("strong", "Guest Mode (Local Storage Only)"),
        el("span.pill", "Unregistered"),
      ),
      el("p.muted", { style: { margin: "4px 0 0", fontSize: "12px" } },
        "Your places, property boundaries, bookmarks, and history stay in this browser's local encrypted storage only. Register or sign in to save and sync your data to the server under post-quantum encryption.",
      ),
    ),
  );

  const tabs = el("div.acct-tabs",
    el("button.chip.small", { type: "button", "aria-pressed": guestTab === "login" ? "true" : "false", onclick: () => { guestTab = "login"; draw(); } }, "Sign In"),
    state.account?.allow_registration !== false
      ? el("button.chip.small", { type: "button", "aria-pressed": guestTab === "register" ? "true" : "false", onclick: () => { guestTab = "register"; draw(); } }, "Register")
      : null,
    el("button.chip.small", { type: "button", "aria-pressed": guestTab === "recover" ? "true" : "false", onclick: () => { guestTab = "recover"; draw(); } }, "Recover"),
  );
  root.append(tabs);

  if (guestTab === "login") {
    const uIn = el("input", { type: "text", name: "username", autocomplete: "username", required: true, placeholder: "username" });
    const pIn = el("input", { type: "password", name: "password", autocomplete: "current-password", required: true, placeholder: "password" });
    const form = el("form.acct-form",
      el("label.stack", "Username", uIn),
      el("label.stack", "Password", pIn),
      el("div.actions", el("button.primary", { type: "submit" }, "Sign In")),
    );
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      try {
        await loginUser({ username: uIn.value, password: pIn.value });
        toast("Signed in. Server vault synced.");
      } catch (e) {
        toast(e.message || "Sign-in failed.", { danger: true });
      }
    };
    root.append(form);
  } else if (guestTab === "register") {
    const uIn = el("input", { type: "text", name: "username", autocomplete: "username", required: true, placeholder: "lowercase letters, digits, ., _, -" });
    const dIn = el("input", { type: "text", name: "display_name", placeholder: "Optional display name" });
    const p1In = el("input", { type: "password", name: "password", autocomplete: "new-password", required: true, minlength: 10, placeholder: "Min 10 characters" });
    const p2In = el("input", { type: "password", name: "confirm", autocomplete: "new-password", required: true, minlength: 10, placeholder: "Repeat password" });
    const form = el("form.acct-form",
      el("label.stack", "Username (3-32 chars)", uIn),
      el("label.stack", "Display Name", dIn),
      el("label.stack", "Password (min 10 chars)", p1In),
      el("label.stack", "Confirm Password", p2In),
      el("p.muted", { style: { fontSize: "11.5px", margin: "2px 0" } },
        "Account registration generates an isolated ML-KEM-1024 keypair and uploads any existing local places to your encrypted server vault.",
      ),
      el("div.actions", el("button.primary", { type: "submit" }, "Create Post-Quantum Account")),
    );
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      if (p1In.value !== p2In.value) {
        toast("Passwords do not match.", { danger: true });
        return;
      }
      try {
        await registerUser({ username: uIn.value, displayName: dIn.value, password: p1In.value });
        toast("Account created and local data backed up to server vault.");
      } catch (e) {
        toast(e.message || "Registration failed.", { danger: true });
      }
    };
    root.append(form);
  } else if (guestTab === "recover") {
    const uIn = el("input", { type: "text", name: "username", required: true, placeholder: "username" });
    const cIn = el("input", { type: "text", name: "code", required: true, placeholder: "XXXX-XXXX-XXXX-XXXX" });
    const pIn = el("input", { type: "password", name: "new_password", required: true, minlength: 10, placeholder: "New password (min 10 chars)" });
    const form = el("form.acct-form",
      el("label.stack", "Username", uIn),
      el("label.stack", "One-Time Recovery Code", cIn),
      el("label.stack", "New Password", pIn),
      el("div.actions", el("button.primary", { type: "submit" }, "Reset Password & Sign In")),
    );
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      try {
        await recoverUserPassword({ username: uIn.value, recoveryCode: cIn.value, newPassword: pIn.value });
        toast("Password reset cleanly. Vault keypair preserved.");
      } catch (e) {
        toast(e.message || "Recovery failed.", { danger: true });
      }
    };
    root.append(form);
  }

  renderSecuritySpec(root);
}

function drawSignedIn() {
  const acct = state.account;
  const u = acct.user;
  const v = acct.vault || {};
  const lv = vaultStatus();

  if (shownRecoveryCodes?.length) {
    const codeText = shownRecoveryCodes.join("\n");
    root.append(
      el("div.acct-box.acct-warn",
        el("div.acct-row-between",
          el("strong", "Save Your One-Time Recovery Codes"),
          el("button.btn.small", { type: "button", onclick: async () => { await copyText(codeText); toast("Recovery codes copied."); } }, "Copy All"),
        ),
        el("p.muted", { style: { fontSize: "11.5px", margin: "4px 0 6px" } },
          "Each code resets your password once if forgotten without losing your ML-KEM-1024 encrypted vault. Store them offline now; they will not be shown again.",
        ),
        el("pre.acct-codes", codeText),
        el("div.actions",
          el("button.btn.small", { type: "button", onclick: () => { shownRecoveryCodes = null; draw(); } }, "I Have Saved These Codes"),
        ),
      ),
    );
  }

  // User header card
  root.append(
    el("div.acct-banner.acct-ok",
      el("div.acct-row-between",
        el("div",
          el("strong", { style: { fontSize: "14px" } }, u.display_name || u.username),
          el("div.muted", { style: { fontSize: "11.5px" } }, `@${u.username} | Role: ${u.role}`),
        ),
        el("span.pill", u.kem_alg || "ML-KEM-1024"),
      ),
      el("div.mono", { style: { fontSize: "11px", marginTop: "6px", color: "var(--muted)" } },
        `KEM Key Fingerprint: ${u.kem_fingerprint}`,
      ),
      el("div.actions", { style: { marginTop: "8px" } },
        el("button.btn.small", {
          type: "button",
          onclick: async () => {
            await logoutUser(false);
            toast("Signed out. Reverted to guest local storage mode.");
          },
        }, "Sign Out"),
        el("button.btn.small", {
          type: "button",
          onclick: async () => {
            if (!confirm("Sign out all active devices for this account?")) return;
            await logoutUser(true);
            toast("Signed out all sessions.");
          },
        }, "Sign Out All Devices"),
      ),
    ),
  );

  // Server Vault Sync card
  root.append(
    el("div.acct-box",
      el("div.acct-row-between",
        el("strong", "Server Encrypted Vault"),
        el("span.pill", v.has_vault ? `rev ${v.rev}` : "Empty"),
      ),
      el("div.kv", { style: { marginTop: "6px" } },
        el("span", "Server Cipher"), el("span.mono", v.cipher || "ML-KEM-1024+HKDF-SHA3-256+AES-256-GCM"),
        el("span", "Client Layer"), el("span.mono", lv.hasCustomPassphrase ? "Dual E2E (Passphrase + Server PQ)" : "AES-256-GCM Local + Server PQ"),
        el("span", "Stored Size"), el("span.mono", v.has_vault ? fmtBytes(v.size_bytes) : "Not uploaded yet"),
        el("span", "Last Synced"), el("span", v.updated_at ? `${ago(v.updated_at)} (${new Date(v.updated_at).toLocaleTimeString()})` : "Never"),
      ),
      el("div.actions", { style: { marginTop: "8px" } },
        el("button.primary.small", {
          type: "button",
          onclick: async () => {
            try {
              await syncToServerNow({ force: true });
              toast("Synced local data to ML-KEM-1024 server vault.");
            } catch (e) {
              toast(e.message || "Sync failed.", { danger: true });
            }
          },
        }, "Sync Now"),
        el("button.btn.small", {
          type: "button",
          disabled: !v.has_vault,
          onclick: async () => {
            try {
              const r = await pullFromServerNow({ mergeOnLogin: false });
              toast(r?.loaded ? "Restored data from server vault." : "Server vault has no data yet.");
            } catch (e) {
              toast(e.message || "Pull failed.", { danger: true });
            }
          },
        }, "Pull from Server"),
        el("button.btn.small", {
          type: "button",
          onclick: async () => {
            try {
              const res = await rotateUserKEM();
              toast(`Rotated ML-KEM-1024 keypair (${res.user?.kem_fingerprint}).`);
            } catch (e) {
              toast(e.message || "Key rotation failed.", { danger: true });
            }
          },
        }, "Rotate ML-KEM Key"),
        el("button.btn.small", {
          type: "button",
          disabled: !v.has_vault,
          onclick: async () => {
            if (!confirm("Delete the server-side encrypted vault copy? Your local browser copy remains intact.")) return;
            try {
              await deleteServerVault();
              toast("Server vault copy deleted.");
            } catch (e) {
              toast(e.message || "Delete failed.", { danger: true });
            }
          },
        }, "Delete Server Copy"),
      ),
    ),
  );

  // Active Sessions
  const sessList = el("div.acct-box",
    el("div.acct-box-head", el("strong", `Active Sessions (${(acct.sessions || []).length})`)),
  );
  if (acct.sessions?.length) {
    const ul = el("ul.list");
    for (const s of acct.sessions) {
      ul.append(
        el("li.row", { style: { justifyContent: "space-between", alignItems: "center", gap: "8px", padding: "4px 0" } },
          el("span",
            el("b", s.device || "Browser"),
            s.current ? el("span.pill", { style: { marginLeft: "6px", fontSize: "10px" } }, "Current") : null,
            el("br"),
            el("small.muted", `${s.ip || "LAN"} | seen ${ago(s.last_seen)}`),
          ),
          el("button.btn.small", {
            type: "button",
            onclick: async () => {
              await revokeUserSession(s.id);
              toast(s.current ? "Session revoked." : "Revoked device session.");
            },
          }, s.current ? "End" : "Revoke"),
        ),
      );
    }
    sessList.append(ul);
  } else {
    sessList.append(el("p.muted", { style: { fontSize: "12px", margin: "4px 0 0" } }, "No active sessions."));
  }
  root.append(sessList);

  // Password change + delete account
  const curP = el("input", { type: "password", required: true, placeholder: "Current password" });
  const newP = el("input", { type: "password", required: true, minlength: 10, placeholder: "New password (min 10 chars)" });
  const pwForm = el("form.acct-form",
    el("div.acct-box-head", el("strong", "Change Password")),
    el("label.stack", "Current Password", curP),
    el("label.stack", "New Password", newP),
    el("div.actions", el("button.btn.small", { type: "submit" }, "Update Password")),
  );
  pwForm.onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      await changeUserPassword(curP.value, newP.value);
      curP.value = "";
      newP.value = "";
      toast("Password updated.");
    } catch (e) {
      toast(e.message || "Could not update password.", { danger: true });
    }
  };
  root.append(el("div.acct-box", pwForm));

  const delP = el("input", { type: "password", required: true, placeholder: "Confirm password to delete account" });
  const delForm = el("form.acct-form",
    el("div.acct-box-head", el("strong", { style: { color: "var(--danger)" } }, "Delete Account & Server Vault")),
    el("label.stack", "Password", delP),
    el("div.actions", el("button.btn.small.ws-btn-danger", { type: "submit" }, "Delete Account Permanently")),
  );
  delForm.onsubmit = async (ev) => {
    ev.preventDefault();
    if (!confirm("Permanently delete this server account and its encrypted server vault?")) return;
    try {
      await deleteUserAccount(delP.value);
      toast("Account deleted. Switched back to guest local-only mode.");
    } catch (e) {
      toast(e.message || "Account deletion failed.", { danger: true });
    }
  };
  root.append(el("div.acct-box", delForm));

  renderSecuritySpec(root);
}

function draw() {
  if (!root) return;
  root.innerHTML = "";
  if (isRegisteredUser()) drawSignedIn();
  else drawGuest();
}

export function registerAccountPane(registerPane) {
  registerPane({
    id: "account",
    label: "Account",
    icon: "user",
    render: (node) => { root = node; draw(); },
    onShow: () => {
      draw();
      refreshAccount().then(() => { if (root) draw(); });
    },
  });
}

export function installAccount() {
  if (installed) return;
  installed = true;
  on("account", () => { if (root) draw(); });
  on("placesSync", () => { if (root && isRegisteredUser()) draw(); });
  refreshAccount();
}

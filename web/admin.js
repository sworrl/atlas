import {
  defaultDeviceName,
  registerPasskey,
  loginPasskey,
  bindCurrentIP,
  createPairCode,
  deletePasskey,
} from "./core/passkey.js";
import { getKey, setKey } from "./core/api.js";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let KEY = "";
try { KEY = sessionStorage.getItem("atlas.admin") || getKey() || ""; } catch {}

async function api(path, opts = {}) {
  const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
  if (KEY) headers["X-Atlas-Key"] = KEY;
  const r = await fetch(path, Object.assign({ credentials: "same-origin" }, opts, { headers }));
  const body = r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error(body?.error || r.status);
  return body;
}

const fmtB = (b) => b > 1e9 ? (b / 1e9).toFixed(2) + " GB" : b > 1e6 ? (b / 1e6).toFixed(1) + " MB" : (b / 1e3).toFixed(0) + " kB";
const ago = (t) => { if (!t || t.startsWith("0001")) return "never"; const s = (Date.now() - new Date(t)) / 1000; return s < 120 ? Math.round(s) + "s ago" : s < 7200 ? Math.round(s / 60) + "m ago" : s < 172800 ? Math.round(s / 3600) + "h ago" : Math.round(s / 86400) + "d ago"; };

let timer = null;
async function login(silent = false) {
  try {
    const w = await api("/api/whoami");
    if (!w.scopes?.includes("admin")) throw new Error("key lacks admin scope");
    if (KEY) {
      try { sessionStorage.setItem("atlas.admin", KEY); } catch {}
      setKey(KEY);
    }
    $("#login").hidden = true; $("#app").hidden = false;
    refresh();
    if (!timer) timer = setInterval(refresh, 10000);
  } catch (e) {
    if (!silent) $("#loginErr").textContent = e.message;
  }
}

async function refresh() {
  const [st, keys, pkSt] = await Promise.all([
    api("/api/admin/stats"),
    api("/api/admin/keys"),
    api("/api/auth/passkey/status").catch(() => ({})),
  ]);
  const h = st.hot;
  const g = pkSt.ip_grant;
  $("#cards").innerHTML = [
    ["Hot cache (SSD)", `${fmtB(h.Bytes)} / ${fmtB(h.Cap)}`, `${h.Entries.toLocaleString()} tiles · hit ${(100 * h.Hits / Math.max(1, h.Hits + h.Misses)).toFixed(0)}%`],
    ["Served", (st.served_hot + st.served_bulk).toLocaleString(), `hot ${st.served_hot.toLocaleString()} · bulk ${st.served_bulk.toLocaleString()}`],
    ["Upstream", st.upstream.toLocaleString(), `${st.upstream_errors} errors · ${st.not_found} not found`],
    ["Gazetteer", st.gazetteer_places.toLocaleString(), "GNIS places"],
    ["Client IP", esc(pkSt.client_ip || "—"), g?.verified ? `HMAC bound (${esc(g.sig_prefix)}…)` : "not bound"],
    ["Uptime", Math.round(st.uptime_s / 3600) + " h", ""],
  ].map(([a, b, c]) => `<div class="card"><small>${a}</small><b>${b}</b><small>${c}</small></div>`).join("");

  const pks = pkSt.passkeys || [];
  $("#passkeys tbody").innerHTML = pks.map((p) => `<tr>
    <td><b>${esc(p.name)}</b></td>
    <td><code>${esc(p.id.slice(0, 16))}…</code></td>
    <td>${esc((p.bound_ips || []).join(", ") || "—")}</td>
    <td>${esc(p.last_ip || "—")}</td>
    <td>${ago(p.last_used)}</td>
    <td><button data-pkdel="${esc(p.id)}">Unlink</button></td></tr>`).join("") || `<tr><td colspan="6"><em>no passkeys linked yet</em></td></tr>`;

  $("#keys tbody").innerHTML = keys.sort((a, b) => a.id - b.id).map((k) => `<tr class="${k.revoked ? "revoked" : ""}">
    <td>${k.id}</td><td>${esc(k.name)}<br><small>${esc(k.note)}</small></td><td><code>${esc(k.prefix)}…</code></td><td>${k.scopes.map(esc).join(" ")}</td>
    <td>${k.rps}</td><td>${ago(k.last_used)}</td>
    <td>${k.revoked ? `<button data-del="${k.id}">Delete</button>` : `<button data-rev="${k.id}">Revoke</button>`}</td></tr>`).join("");
  $("#seeds tbody").innerHTML = st.seed_jobs.map((j) => `<tr><td>${j.id}</td><td>${esc(j.spec.name)}<br><small>${esc(j.spec.owner || "")}</small></td><td>${j.spec.layers.map(esc).join(", ")}</td>
    <td>${j.spec.minzoom}–${j.spec.maxzoom}</td><td>${j.state}</td><td>${j.percent}% <small>(${j.done.toLocaleString()}/${j.total.toLocaleString()}, fetched ${j.fetched.toLocaleString()}, failed ${j.failed})</small></td>
    <td>${j.eta || ""}</td><td>${["running", "queued"].includes(j.state) ? `<button data-cancel="${j.id}">Cancel</button>` : ""}</td></tr>`).join("");
  $("#adapters tbody").innerHTML = (st.adapters || []).map((a) => `<tr><td>${esc(a.id)}</td><td>${esc(a.layer)}</td><td>${esc(a.transform)}</td><td>${a.interval_s}s</td>
    <td>${esc(a.last_status)}</td><td>${a.last_count}</td><td>${ago(a.last_run)}</td></tr>`).join("") || `<tr><td colspan="7"><em>none</em></td></tr>`;
}

document.addEventListener("click", async (e) => {
  const t = e.target;
  try {
    if (t.dataset.pkdel && confirm("Unlink Passkey device?")) { await deletePasskey(t.dataset.pkdel); refresh(); }
    if (t.dataset.rev && confirm("Revoke key " + t.dataset.rev + "?")) { await api(`/api/admin/keys/${t.dataset.rev}/revoke`, { method: "POST" }); refresh(); }
    if (t.dataset.del && confirm("Delete key " + t.dataset.del + "?")) { await api(`/api/admin/keys/${t.dataset.del}`, { method: "DELETE" }); refresh(); }
    if (t.dataset.cancel && confirm("Cancel seed job " + t.dataset.cancel + "?")) { await api(`/api/seed/${t.dataset.cancel}`, { method: "DELETE" }); refresh(); }
  } catch (err) { alert(err.message); }
});

$("#kCreate").onclick = async () => {
  const scopes = [...document.querySelectorAll("#kScopes input:checked")].map((i) => i.value).concat($("#kExtra").value.split(/[\s,]+/).filter(Boolean));
  try {
    const r = await api("/api/admin/keys", { method: "POST", body: JSON.stringify({ name: $("#kName").value.trim(), scopes, rps: +$("#kRps").value, note: $("#kNote").value }) });
    $("#kOut").innerHTML = `<p>Key for <b>${esc(r.info.name)}</b> (shown once):</p><code class="secret">${esc(r.key)}</code>`;
    refresh();
  } catch (e) { $("#kOut").innerHTML = `<p class="err">${esc(e.message)}</p>`; }
};

$("#purgeBtn").onclick = async () => {
  if (!confirm("Purge hot cache entries with prefix '" + $("#purgePrefix").value + "'?")) return;
  const r = await api("/api/admin/hot/purge", { method: "POST", body: JSON.stringify({ prefix: $("#purgePrefix").value }) });
  $("#purgeOut").textContent = `purged ${r.purged}`;
};

$("#loginBtn").onclick = () => { KEY = $("#adminKey").value.trim(); login(); };
$("#pkLoginBtn").onclick = async () => {
  try {
    const res = await loginPasskey();
    KEY = res.key || getKey();
    await login();
  } catch (e) { $("#loginErr").textContent = e.message; }
};
$("#pkRegisterBtn").onclick = async () => {
  try {
    const name = prompt("Device label for this Passkey:", defaultDeviceName());
    if (name === null) return;
    const res = await registerPasskey(name);
    KEY = res.key || getKey();
    await login();
  } catch (e) { $("#loginErr").textContent = e.message; }
};
$("#pkAddBtn").onclick = async () => {
  try {
    const name = prompt("Device label for this Passkey:", defaultDeviceName());
    if (name === null) return;
    const res = await registerPasskey(name);
    KEY = res.key || getKey();
    refresh();
  } catch (e) { alert(e.message); }
};
$("#pkBindIpBtn").onclick = async () => {
  try {
    await bindCurrentIP();
    refresh();
  } catch (e) { alert(e.message); }
};
$("#pkPairBtn").onclick = async () => {
  try {
    const r = await createPairCode();
    $("#pkPairOut").innerHTML = `Pairing code: <b>${esc(r.code)}</b> (valid 5m)`;
  } catch (e) { alert(e.message); }
};

login(true);

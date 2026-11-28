// My Places, Property Parcels & Encrypted Local Vault panel (`places/panel.js`).
// Includes folder tree, Property Parcel boundary creator & surveyor sheet,
// Local Search & Sightline History, Bookmarks & Tours, and AES-256-GCM
// `.atlasvault` Export / Import / Share modal.

import { state, ctx, on, set } from "../core/state.js";
import { el, esc, icon, $, $$, copyText, nf, ago } from "../core/util.js";
import { format } from "../core/coords.js";
import { fmtDist, fmtArea, fmtElev, compassPoint, fmtDeg } from "../core/units.js";
import * as S from "./store.js";
import { state as appState } from "../core/state.js";
import { openLeft, openRight, closeRight, rightKey, openModal, closeModal } from "../ui/panels.js";
import { toast } from "../ui/toast.js";
import { flyTo } from "../map/nav.js";
import { actionsRow, centroid } from "../ui/card.js";
import { bookmarks, addBookmark, applyBookmark, removeBookmark, playTour, tourState, stopTour } from "./tours.js";

let root = null, treeEl = null, bmEl = null, histEl = null, syncEl = null;

function bounds(g) {
  const pts = [];
  const rec = (c) => (typeof c[0] === "number" ? pts.push(c) : c.forEach(rec));
  rec(g.coordinates);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]];
}

export function flyToItem(n) {
  if (n.view) { flyTo(n.view); return; }
  const ls = S.leaves(n).filter((l) => l.geometry);
  if (!ls.length) return;
  if (ls.length === 1 && ls[0].geometry.type === "Point") { flyTo({ center: ls[0].geometry.coordinates, zoom: Math.max(ctx.map.getZoom(), 15) }); return; }
  const bs = ls.map((l) => bounds(l.geometry));
  const b = [[Math.min(...bs.map((x) => x[0][0])), Math.min(...bs.map((x) => x[0][1]))], [Math.max(...bs.map((x) => x[1][0])), Math.max(...bs.map((x) => x[1][1]))]];
  ctx.map.fitBounds(b, { padding: 80, maxZoom: 16, duration: state.settings.smooth ? 1500 : 0 });
}

function nodeRow(n, depth) {
  const isFixed = n.id === "my" || n.id === "props" || n.id === "temp";
  const li = el("li", { "data-id": n.id, draggable: isFixed ? "false" : "true" });
  const cb = el("input", { type: "checkbox", "aria-label": `Show ${n.name}`, onchange: (e) => S.setVisible(n.id, e.target.checked) });
  const ts = S.triState(n);
  cb.checked = ts === "on";
  cb.indeterminate = ts === "mixed";
  cb.dataset.state = ts;
  const ic = n.children ? "folder" : n.type === "placemark" ? "pin" : n.type === "property" || n.type === "polygon" ? "area" : "ruler";
  const toggle = n.children ? el("button.ib", { type: "button", "aria-label": n.open ? "Collapse" : "Expand", "aria-expanded": n.open ? "true" : "false", style: { width: "28px" }, html: `<span style="display:inline-block;transform:rotate(${n.open ? 90 : 0}deg)">&#9656;</span>`, onclick: () => { n.open = !n.open; S.changed(); } }) : el("span", { style: { width: "28px", display: "inline-block" } });
  const badge = n.type === "property" && n.property?.acres_label ? el("small.muted", { style: { marginLeft: "6px" } }, `(${n.property.acres_label})`) : null;
  const name = el("button.nm", { type: "button", title: n.name, onclick: () => { if (n.children) { n.open = !n.open; S.changed(); } else openPlaceCard(n.id); }, ondblclick: () => flyToItem(n) },
    el("span", { html: icon(ic), style: { color: n.style?.color || (n.id === "props" ? "#10b981" : "var(--muted)") } }), " ", n.name, badge);
  const more = el("button.ib", { type: "button", "aria-label": "More for " + n.name, title: "More", html: icon("more"), onclick: (e) => menu(e.currentTarget, n) });
  li.append(el("div.node", toggle, cb, name, more));
  if (n.children && n.open) {
    const ul = el("ul.tree");
    for (const c of n.children) ul.append(nodeRow(c, depth + 1));
    if (!n.children.length) {
      const emptyMsg = n.id === "props" ? "Draw or import property parcels & land boundaries here." : n.temp ? "Imported files land here." : "Empty";
      ul.append(el("li", el("small.muted", { style: { paddingLeft: "34px" } }, emptyMsg)));
    }
    li.append(ul);
  }
  li.addEventListener("dragstart", (e) => { e.stopPropagation(); e.dataTransfer.setData("text/x-place", n.id); });
  li.addEventListener("dragover", (e) => {
    if (!e.dataTransfer.types.includes("text/x-place")) return;
    e.preventDefault(); e.stopPropagation();
    li.classList.toggle("drop-into", !!n.children); li.classList.toggle("drop-above", !n.children);
  });
  li.addEventListener("dragleave", () => li.classList.remove("drop-into", "drop-above"));
  li.addEventListener("drop", (e) => {
    e.preventDefault(); e.stopPropagation();
    li.classList.remove("drop-into", "drop-above");
    const id = e.dataTransfer.getData("text/x-place");
    if (id) S.move(id, n.id, n.children ? "into" : "before");
  });
  return li;
}

function menu(btn, n) {
  document.querySelector(".menu-pop")?.remove();
  const r = btn.getBoundingClientRect();
  const m = el("div.menu-pop", { role: "menu" });
  const it = (label, fn) => m.append(el("button", { type: "button", role: "menuitem", onclick: () => { m.remove(); fn(); } }, label));
  it("Fly here", () => flyToItem(n));
  if (!n.children && n.geometry) {
    const ll = centroid(n.geometry);
    if (ll) {
      it("🔭 Look Towards this from my location", () => import("../tools/look-towards.js").then((lt) => lt.lookTowardsTarget(ll, n.name)));
      it("🔭 View From Here towards...", () => import("../tools/look-towards.js").then((lt) => lt.openFromObserver(ll, n.name)));
    }
  }
  if (!n.children && n.geometry && n.geometry.type !== "Point") {
    it("Elevation profile", () => import("../tools/profile.js").then((p) => p.start(n.geometry.type === "Polygon" ? n.geometry.coordinates[0] : n.geometry.type === "MultiLineString" ? n.geometry.coordinates[0] : n.geometry.coordinates)));
  }
  if (n.id !== "my" && n.id !== "props" && n.id !== "temp") {
    if (n.type === "property") {
      it("🏡 Open Property Command Center (ROI, Earthship, Off-Grid, Commute, Tracker)", () => import("./property-suite.js").then((ps) => ps.openPropertySuite(n.id, "overview")));
    }
    it("Edit / Property details", () => editItem(n.id));
    it("Share / Export Encrypted (.atlasvault)", () => openVaultModal({ onlyNodeId: n.id, title: `Share "${n.name}"` }));
  }
  if (n.children) {
    it("New folder inside", () => S.addFolder("New folder", n.id));
    it("Export Encrypted (.atlasvault)", () => import("./io.js").then((io) => io.exportNode(n.id, "vault")));
    it("Export as GeoJSON", () => import("./io.js").then((io) => io.exportNode(n.id, "geojson")));
    it("Export as KML", () => import("./io.js").then((io) => io.exportNode(n.id, "kml")));
    it("Export as GPX", () => import("./io.js").then((io) => io.exportNode(n.id, "gpx")));
  }
  if (n.temp) it("Move everything to My Places", () => { for (const c of [...n.children]) S.move(c.id, "my", "into"); });
  if (n.id !== "my" && n.id !== "props" && n.id !== "temp") it("Delete", () => { if (confirm(`Delete "${n.name}"?`)) S.remove(n.id); });
  document.body.append(m);
  m.style.left = Math.min(r.left, innerWidth - m.offsetWidth - 8) + "px";
  m.style.top = Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8) + "px";
  const close = (e) => { if (!m.contains(e.target)) { m.remove(); document.removeEventListener("pointerdown", close); } };
  setTimeout(() => document.addEventListener("pointerdown", close), 0);
}

function drawTree() {
  if (!treeEl) return;
  treeEl.innerHTML = "";
  for (const n of S.tree.root) treeEl.append(nodeRow(n, 0));
}

function drawHistory() {
  if (!histEl) return;
  histEl.innerHTML = "";
  const list = S.historyList();
  if (!list.length) {
    histEl.append(el("p.empty", "Your searched locations and routes appear here (saved locally in your encrypted browser vault)."));
    return;
  }
  const ul = el("ul.list");
  for (const h of list.slice(0, 15)) {
    if (!h.lnglat) continue;
    ul.append(
      el("li", { style: { display: "flex", alignItems: "center", gap: "4px", padding: "3px 0" } },
        el("button.row-btn", {
          type: "button",
          style: { flex: "1", minWidth: "0" },
          onclick: () => {
            flyTo({ center: h.lnglat, zoom: h.zoom || 13 });
          },
        },
          el("div", { style: { overflow: "hidden", textOverflow: "ellipsis" } },
            el("strong", { style: { display: "block", fontSize: "13px" } }, h.title),
            h.sub ? el("small.muted", { style: { display: "block", fontSize: "11px" } }, h.sub) : null,
          ),
        ),
        el("button.btn.small", {
          type: "button",
          title: "Look Towards / Attempt to View this location from where you are",
          onclick: () => import("../tools/look-towards.js").then((lt) => lt.lookTowardsTarget(h.lnglat, h.title)),
        }, "🔭 View"),
        el("button.ib", {
          type: "button",
          title: "Save to My Places",
          html: icon("star"),
          onclick: () => {
            S.addPlacemark({ name: h.title, lnglat: h.lnglat, notes: h.sub || "" });
            toast(`Saved "${h.title}" to My Places.`);
          },
        }),
      ),
    );
  }
  histEl.append(
    ul,
    el("div.actions",
      el("button.btn.small", {
        type: "button",
        onclick: () => {
          if (confirm("Clear local search & view history from this browser?")) S.clearHistory();
        },
      }, "Clear history"),
    ),
  );
}

function drawBookmarks() {
  if (!bmEl) return;
  bmEl.innerHTML = "";
  const list = bookmarks();
  const ts = tourState();
  bmEl.append(el("div.actions",
    el("button", { type: "button", "data-act": "add-bookmark", onclick: () => { addBookmark(); toast("View saved as a bookmark."); } }, "Save this view"),
    el("button", { type: "button", "data-act": "tour", disabled: list.length < 2, onclick: () => (ts.playing ? stopTour() : playTour()) }, ts.playing ? "Stop tour" : "Play tour")));
  const ul = el("ul.list");
  list.forEach((b, i) => ul.append(el("li", { "data-bookmark": i }, el("div", { style: { display: "flex", alignItems: "center" } },
    el("button.row-btn", { type: "button", onclick: () => applyBookmark(i) }, el("span", b.name), el("span.meta", i < 9 ? `Alt+${i + 1}` : "")),
    el("button.ib", { type: "button", "aria-label": "Delete bookmark " + b.name, title: "Delete", html: icon("trash"), onclick: () => removeBookmark(i) })))));
  if (!list.length) ul.append(el("li.empty", "No bookmarks yet. A bookmark keeps the camera, basemap, layers and time."));
  bmEl.append(ul);
}

function drawSync() {
  if (!syncEl) return;
  const st = S.vaultStatus();
  syncEl.innerHTML = "";
  if (st.passphraseLocked) {
    const passIn = el("input", { type: "password", placeholder: "Enter vault passphrase…", style: { flex: "1" } });
    syncEl.append(
      el("div.banner", { style: { marginBottom: "8px" } },
        el("span.t", "🔒 Vault is locked with your passphrase."),
      ),
      el("div.row", { style: { display: "flex", gap: "6px", marginBottom: "8px" } },
        passIn,
        el("button.primary", {
          type: "button",
          onclick: async () => {
            try {
              await S.unlockVaultWithPassphrase(passIn.value);
              toast("Encrypted vault unlocked.");
            } catch (e) {
              toast(e.message || "Incorrect passphrase.", { danger: true });
            }
          },
        }, "Unlock"),
      ),
    );
    return;
  }

  const acct = appState.account;
  const isReg = Boolean(acct?.authenticated && acct?.user);

  syncEl.append(
    el("div", {
      style: {
        padding: "8px 10px",
        borderRadius: "8px",
        background: "color-mix(in srgb, var(--ok) 12%, var(--panel2))",
        border: "1px solid color-mix(in srgb, var(--ok) 35%, var(--line))",
        fontSize: "12px",
        marginBottom: "8px",
      },
    },
      el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px" } },
        el("strong", { style: { color: "var(--ok)" } }, isReg ? `Server Vault Synced (${acct.user.username})` : "Guest Mode: Local Encrypted Vault"),
        el("span.pill", { style: { fontSize: "10.5px" } }, isReg ? "ML-KEM-1024 + AES-256-GCM" : (st.hasCustomPassphrase ? "PBKDF2-SHA512 + AES" : "AES-256-GCM Local")),
      ),
      el("div.muted", { style: { marginTop: "3px", fontSize: "11.5px" } },
        isReg
          ? "Registered account active. Places, parcels, bookmarks, history, and settings sync automatically to the server under your ML-KEM-1024 keypair."
          : "Saved exclusively in this browser's persistent encrypted storage (IndexedDB). Sign in or register in the Account panel to sync across devices with post-quantum encryption.",
      ),
      el("div.actions", { style: { marginTop: "6px", marginBottom: "0" } },
        isReg ? el("button.btn.small", {
          type: "button",
          onclick: async () => {
            try { await S.syncToServerNow({ force: true }); toast("Synced to ML-KEM-1024 server vault."); }
            catch (e) { toast(e.message || "Sync failed.", { danger: true }); }
          },
        }, "Sync Now") : null,
        el("button.btn.small", { type: "button", onclick: () => openLeft("account") }, isReg ? "Account & Security" : "Register / Sign In to Sync"),
        el("button.btn.small", { type: "button", onclick: () => openVaultModal() }, "Export / Share / Passphrase"),
      ),
    ),
  );
}

export function openVaultModal(opts = {}) {
  openModal(opts.title || "Encrypted Local Vault — Export, Import & Share", (b) => {
    const passInput = el("input", {
      type: "password",
      placeholder: "Optional passphrase for sharing with friends / other PCs…",
      style: { width: "100%" },
    });
    const shareBox = el("textarea", {
      rows: 4,
      readonly: true,
      placeholder: "Click 'Generate Encrypted Share Code' to create a portable AES-256-GCM bundle you can send over Signal/email/chat…",
      style: { width: "100%", fontFamily: "var(--mono)", fontSize: "11.5px", marginTop: "6px" },
    });
    const importText = el("textarea", {
      rows: 3,
      placeholder: "Or paste an encrypted .atlasvault share code here to import…",
      style: { width: "100%", fontFamily: "var(--mono)", fontSize: "11.5px" },
    });
    const importPass = el("input", {
      type: "password",
      placeholder: "Passphrase (if the sender set one)",
      style: { width: "100%" },
    });
    const fileInput = el("input", {
      type: "file",
      accept: ".atlasvault,.json,.geojson,.kml,.kmz,.gpx",
      hidden: true,
      onchange: async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        try {
          const { importFile } = await import("./io.js");
          const r = await importFile(f, importPass.value.trim());
          toast(`Imported ${r.count} item(s) from ${f.name}.`);
          closeModal();
        } catch (err) {
          toast(`Import failed: ${err.message}`, { danger: true });
        }
      },
    });

    b.append(
      el("div.note",
        el("strong", "How Atlas Protects Your Privacy:"),
        el("br"),
        "Atlas stores ", el("strong", "zero user PII on the server"), ". Your saved places, property boundary maps, notes, and search history live in your browser's local WebCrypto ",
        el("code", "AES-256-GCM"), " vault. Export a ", el("code", ".atlasvault"), " file or encrypted share code below to back up your data, move it to another computer, or share property maps with friends.",
      ),
      el("h3", opts.onlyNodeId ? "1. Export / Share This Item" : "1. Export Encrypted Vault (.atlasvault)"),
      el("label.stack", "Encryption Passphrase (recommended when sharing with friends or another PC)", passInput),
      el("div.actions",
        el("button.primary", {
          type: "button",
          onclick: async () => {
            try {
              const { downloadEncryptedVault } = await import("./io.js");
              await downloadEncryptedVault({
                passphrase: passInput.value.trim(),
                onlyNodeId: opts.onlyNodeId || null,
              });
              toast("Downloaded encrypted .atlasvault file.");
            } catch (e) {
              toast(e.message, { danger: true });
            }
          },
        }, "⬇️ Download .atlasvault File"),
        el("button", {
          type: "button",
          onclick: async () => {
            try {
              const { exportEncryptedVault } = await import("./io.js");
              const code = await exportEncryptedVault({
                passphrase: passInput.value.trim(),
                onlyNodeId: opts.onlyNodeId || null,
              });
              shareBox.value = code;
              await copyText(code);
              toast("Encrypted vault share code copied to clipboard!");
            } catch (e) {
              toast(e.message, { danger: true });
            }
          },
        }, "📋 Generate & Copy Encrypted Share Code"),
        !opts.onlyNodeId ? el("button", {
          type: "button",
          onclick: () => import("./io.js").then((io) => io.exportNode("my", "geojson")),
        }, "Export GeoJSON") : null,
      ),
      shareBox,
      el("h3", "2. Import Encrypted Vault or Map File"),
      el("label.stack", "Decryption Passphrase (if protected)", importPass),
      importText,
      el("div.actions",
        el("button.primary", {
          type: "button",
          onclick: () => fileInput.click(),
        }, "📂 Choose .atlasvault / GeoJSON / KML File"),
        el("button", {
          type: "button",
          onclick: async () => {
            const raw = importText.value.trim();
            if (!raw) { toast("Paste an encrypted vault code first."); return; }
            try {
              const { importEncryptedVault } = await import("./io.js");
              const r = await importEncryptedVault(raw, importPass.value.trim(), "merge");
              toast(`Imported ${r.count} item(s) into your local vault!`);
              closeModal();
            } catch (e) {
              toast(e.message || "Could not decrypt vault — check passphrase.", { danger: true });
            }
          },
        }, "🔓 Import Pasted Share Code"),
        fileInput,
      ),
      el("h3", "3. Local Device Passphrase Lock (Optional)"),
      el("p.muted", { style: { fontSize: "12px", margin: "4px 0" } },
        "By default, your browser automatically unlocks your local vault using a 256-bit device key stored in IndexedDB. You can optionally require a passphrase every time you open Atlas on this PC:",
      ),
      el("div.actions",
        el("button", {
          type: "button",
          onclick: async () => {
            const p = passInput.value.trim();
            if (!p) { toast("Type a passphrase in the box above first."); return; }
            await S.setVaultPassphrase(p);
            toast("Local vault is now protected with your passphrase.");
          },
        }, "Set Local Vault Passphrase"),
        S.vaultStatus().hasCustomPassphrase ? el("button", {
          type: "button",
          onclick: async () => {
            await S.setVaultPassphrase("");
            toast("Removed passphrase requirement (using automatic 256-bit device key).");
          },
        }, "Remove Passphrase Requirement") : null,
      ),
    );
  });
}

function clearPlacemarks() {
  const ids = [];
  S.walk((n) => { if (n.type === "placemark") ids.push(n.id); });
  if (!ids.length) { toast("No saved pins to clear."); return; }
  if (!confirm(`Delete ${ids.length} saved pin${ids.length === 1 ? "" : "s"}?`)) return;
  for (const id of ids) S.remove(id);
  toast(`Cleared ${ids.length} saved pin${ids.length === 1 ? "" : "s"}.`);
}

function render(node) {
  root = node;
  const file = el("input", { type: "file", accept: ".atlasvault,.kml,.kmz,.gpx,.geojson,.json", multiple: true, hidden: true, onchange: async (e) => { for (const f of e.target.files) await importOne(f); e.target.value = ""; } });
  node.append(
    syncEl = el("div.sync-note"),
    el("div.actions",
      el("button.primary", { type: "button", "data-act": "draw-property", onclick: () => startPropertyParcel() }, "🏡 Draw Property Map"),
      el("button", { type: "button", "data-act": "add-placemark", onclick: () => startPlacemark() }, "📍 Save Location"),
      el("button", { type: "button", "data-act": "clear-pins", title: "Delete every saved placemark pin", onclick: () => clearPlacemarks() }, "🧹 Clear Pins"),
      el("button", { type: "button", "data-act": "draw-path", onclick: () => startShape("path") }, "Path"),
      el("button", { type: "button", "data-act": "draw-polygon", onclick: () => startShape("polygon") }, "Polygon"),
      el("button", { type: "button", "data-act": "new-folder", onclick: () => S.addFolder() }, "Folder"),
      el("button", { type: "button", "data-act": "import", onclick: () => file.click() }, "Import"), file),
    treeEl = el("ul.tree.places-tree", { "aria-label": "My Places & Property Maps" }),
    el("h3", "Recent Search & Sightline History (Local)"),
    histEl = el("div"),
    el("h3", "Bookmarks and tours"),
    bmEl = el("div"),
  );
  drawTree(); drawHistory(); drawBookmarks(); drawSync();
}

export async function importOne(f) {
  try {
    const { importFile } = await import("./io.js");
    const r = await importFile(f);
    toast(`Imported ${r.count} item${r.count === 1 ? "" : "s"} from ${f.name}.`);
    const n = S.node(r.folder);
    if (n) flyToItem(n);
    return r;
  } catch (e) {
    if (e.code === "PASSPHRASE_REQUIRED") {
      openVaultModal({ title: `Unlock ${f.name}` });
      return null;
    }
    toast(`Could not read ${f.name}: ${e.message}`);
    return null;
  }
}

function startPlacemark() {
  import("../tools/draw.js").then((d) => d.start({
    mode: "point", max: 1, hint: "Click where the saved location goes. Esc to cancel.",
    onFinish: (c) => { d.stop("done"); S.addPlacemark({ name: "Saved Location", lnglat: c[0] }, { edit: true }); },
  }));
}

function startShape(kind) {
  import("../tools/draw.js").then((d) => d.start({
    mode: kind === "polygon" ? "polygon" : "line",
    hint: kind === "polygon" ? "Click the corners. Double-click or Enter to finish. Esc to cancel." : "Click along the path. Double-click or Enter to finish. Esc to cancel.",
    onFinish: (c) => { d.stop("done"); const n = S.addShape(kind, c); editItem(n.id); },
  }));
}

export function startPropertyParcel() {
  import("../tools/draw.js").then((d) => d.start({
    mode: "polygon",
    hint: "Click each property boundary corner / survey pin. Double-click or Enter to finish parcel. Esc to cancel.",
    onFinish: async (c) => {
      d.stop("done");
      const n = S.addPropertyParcel(c, "Property Parcel");
      // Automatically compute geodesic acreage & elevation range for the new property parcel!
      try {
        const { sci, api } = await import("../core/api.js");
        const a = await sci("geodesic/area", { coords: c.map((p) => `${p[0]},${p[1]}`).join("|") });
        const acres = a.area_m2 / 4046.8564224;
        const prop = n.property || {};
        prop.areaM2 = a.area_m2;
        prop.perimeterM = a.perimeter_m;
        prop.acres_label = `${nf(acres, acres < 10 ? 2 : 1)} ac`;
        const elevRes = await api("/api/elevation", { method: "POST", body: { points: c.map((pt) => [pt[1], pt[0]]) } });
        const validE = (elevRes?.elevations_m || []).filter((v) => v != null);
        if (validE.length) {
          prop.elevationMinM = Math.min(...validE);
          prop.elevationMaxM = Math.max(...validE);
        }
        S.update(n.id, { property: prop });
      } catch {}
      editItem(n.id);
    },
  }));
}

export function editItem(id) {
  const n = S.node(id);
  if (!n) return;
  openRight({
    key: "edit:" + id, title: n.children ? "Edit folder" : n.type === "property" ? "Edit Property Parcel" : "Edit Saved Place", snap: "half",
    render: (b) => {
      const st = n.style || (n.style = {});
      const name = el("input", { type: "text", value: n.name, "data-edit": "name", oninput: (e) => S.update(id, { name: e.target.value }) });
      b.append(el("label.stack", "Name / Title", name));
      if (!n.children) {
        if (n.type === "polygon" || n.type === "property") {
          const isProp = n.type === "property";
          b.append(
            el("label.row",
              el("input", {
                type: "checkbox",
                checked: isProp,
                onchange: (e) => {
                  n.type = e.target.checked ? "property" : "polygon";
                  if (e.target.checked && !n.property) n.property = {};
                  S.changed();
                  editItem(id);
                },
              }),
              "Treat as Property Parcel Map (show corner pins, acreage & parcel records)",
            ),
          );
        }

        if (n.type === "property") {
          const prop = n.property || (n.property = {});
          const pField = (lbl, key, ph) => el("label.stack", lbl, el("input", {
            type: "text",
            value: prop[key] || "",
            placeholder: ph,
            oninput: (e) => { prop[key] = e.target.value; S.changed(); },
          }));
          b.append(
            el("h3", "Property & Parcel Records (Encrypted Locally)"),
            el("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 8px" } },
              pField("Parcel ID / APN", "apn", "e.g. 04-12-0089"),
              pField("Deed / Plat Book", "deedBook", "e.g. Book 412, Pg 88"),
            ),
            el("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 8px" } },
              pField("Owner / Steward", "owner", "Optional"),
              pField("Zoning / Land Use", "zoning", "e.g. Ag / Off-Grid / Homestead"),
            ),
            pField("Access Road / Gate / Easement Notes", "accessRoad", "e.g. County Rd 42, 4x4 gravel last 0.8 mi"),
            pField("Utilities / Power / Well / Septic / Solar", "utilities", "e.g. Off-grid solar, 180ft well, Starlink"),
            pField("Water / Mineral / Timber Rights", "waterRights", "e.g. Spring + seasonal creek"),
            pField("Survey Corner Pins / Monuments", "cornerPins", "e.g. NE 5/8 rebar cap, SW T-post by oak"),
          );
        }

        b.append(
          el("label.stack", "Notes & Field Observations", el("textarea", { rows: 4, "data-edit": "notes", placeholder: "Add property notes, gate codes, camping spots, frequencies, or landmarks…", oninput: (e) => S.update(id, { notes: e.target.value }) }, n.notes || "")),
          el("label.row", "Colour", el("input", { type: "color", value: st.color || (n.type === "property" ? "#10b981" : "#e8432e"), "data-edit": "color", oninput: (e) => { st.color = e.target.value; S.changed(); } })),
          n.type !== "placemark" ? el("label.row", "Boundary width", el("input", { type: "range", min: 1, max: 10, value: st.width || 3, oninput: (e) => { st.width = +e.target.value; S.changed(); } })) : null,
          (n.type === "polygon" || n.type === "property") ? el("label.row", "Fill opacity", el("input", { type: "range", min: 0, max: 100, value: Math.round((st.fillOpacity ?? 0.25) * 100), oninput: (e) => { st.fillOpacity = +e.target.value / 100; S.changed(); } })) : null,
          n.type === "placemark" ? el("label.row", "Icon", el("select", { onchange: (e) => { st.icon = e.target.value; S.changed(); } }, ...["pin", "camp", "fuel", "water", "star", "flag"].map((v) => el("option", { value: v, selected: st.icon === v }, v)))) : null,
        );
      }
      b.append(el("div.actions",
        el("button", { type: "button", onclick: () => { const c = ctx.map.getCenter(); S.update(id, { view: { center: [c.lng, c.lat], zoom: ctx.map.getZoom(), bearing: ctx.map.getBearing(), pitch: ctx.map.getPitch() } }); toast("This 3D camera view is saved with the place."); } }, "Save current camera view"),
        el("button", { type: "button", onclick: () => openVaultModal({ onlyNodeId: id, title: `Share "${n.name}"` }) }, "🔐 Share Encrypted"),
        el("button.primary", { type: "button", onclick: () => openPlaceCard(id) }, "Done")));
      setTimeout(() => name.focus(), 0);
    },
  });
}

export function openPlaceCard(id, opts = {}) {
  const n = S.node(id);
  if (!n) return;
  set("sel", "place:" + id, state.sel?.startsWith("place:") ? "replace" : undefined);
  const ll = n.geometry ? centroid(n.geometry) : null;
  openRight({
    key: "sel", title: n.name, pager: opts.pager, snap: "peek",
    onClose: (r) => { if (r !== "replaced") set("sel", null); },
    render: (b) => {
      const kindLabel = n.type === "property" ? "🏡 Property Parcel Map" : n.type === "placemark" ? "📍 Saved Location" : n.type === "polygon" ? "Polygon" : n.type === "track" ? "Track" : "Path";
      b.append(el("p", el("strong", kindLabel), el("small", " · Encrypted Local Vault")));
      if (ll) b.append(actionsRow(ll, { name: n.name }));
      if (n.notes) b.append(el("div.note", { style: { whiteSpace: "pre-wrap" } }, n.notes));

      const kv = el("div.kv");
      if (ll) kv.append(el("span", "Centroid"), el("span.mono", format(ll[1], ll[0], state.settings.coordFormat)));
      b.append(kv);

      if (n.property && typeof n.property === "object") {
        const p = n.property;
        const pkv = el("div.kv");
        const addRow = (k, v) => { if (v) pkv.append(el("span", k), el("span", v)); };
        addRow("Parcel / APN", p.apn);
        addRow("County / State", [p.county, p.state].filter(Boolean).join(", "));
        addRow("Deed / Plat", p.deedBook);
        addRow("Owner / Steward", p.owner);
        addRow("Zoning / Use", p.zoning);
        addRow("Access / Road", p.accessRoad);
        addRow("Utilities", p.utilities);
        addRow("Water / Rights", p.waterRights);
        addRow("Corner Pins", p.cornerPins);
        if (p.financing?.cashPrice) {
          addRow("Land Contract", `$${p.financing.cashPrice.toLocaleString()} list · $${p.financing.monthly}/mo × ${p.financing.termMonths} mo`);
        }
        if (pkv.children.length) {
          b.append(
            el("h3", "Property Parcel Details"),
            pkv,
            el("div.actions", { style: { marginTop: "6px" } },
              el("button.primary", {
                type: "button",
                onclick: () => import("./property-suite.js").then((ps) => ps.openPropertySuite(id, "overview")),
              }, "🏡 Open Property Command Center (ROI, Earthship, Off-Grid, Commute, Tracker)"),
            ),
          );
        }
      }

      if (n.geometry && n.geometry.type !== "Point") {
        const coords = n.geometry.type === "Polygon" ? n.geometry.coordinates[0] : n.geometry.type === "LineString" ? n.geometry.coordinates : null;
        if (coords) {
          import("../core/api.js").then(async ({ sci, api }) => {
            try {
              if (n.geometry.type === "Polygon") {
                const ringPts = coords.slice(0, -1);
                const a = await sci("geodesic/area", { coords: ringPts.map((p) => `${p[0]},${p[1]}`).join("|") });
                const acres = a.area_m2 / 4046.8564224;
                const hectares = a.area_m2 / 10000;
                const sqft = a.area_m2 * 10.7639104;
                kv.append(
                  el("span", "Acreage"),
                  el("strong", `${nf(acres, acres < 10 ? 3 : 2)} acres (${nf(hectares, 2)} ha · ${nf(sqft, 0)} sq ft)`),
                  el("span", "Perimeter"),
                  el("span", `${fmtDist(a.perimeter_m)} (${nf(a.perimeter_m * 3.28084, 0)} ft)`),
                );
                if (n.type === "property") {
                  n.property = n.property || {};
                  n.property.acres_label = `${nf(acres, acres < 10 ? 2 : 1)} ac`;
                }
                // Fetch corner elevations & compute bearing/distance table for property boundary!
                const elevRes = await api("/api/elevation", { method: "POST", body: { points: ringPts.map((pt) => [pt[1], pt[0]]) } }).catch(() => null);
                const elevs = elevRes?.elevations_m || [];
                const validE = elevs.filter((v) => v != null);
                if (validE.length) {
                  const minE = Math.min(...validE), maxE = Math.max(...validE);
                  kv.append(
                    el("span", "Elevation range"),
                    el("span", `${fmtElev(minE)} to ${fmtElev(maxE)} (Δ ${fmtElev(maxE - minE)})`),
                  );
                }
                if (ringPts.length >= 3 && ringPts.length <= 40) {
                  const tbl = el("table.t-compact", { style: { marginTop: "6px" } },
                    el("thead", el("tr", el("th", "Pin"), el("th", "Coordinates"), el("th", "Elev"), el("th", "Course to Next"))),
                  );
                  const tb = el("tbody");
                  for (let i = 0; i < ringPts.length; i++) {
                    const p1 = ringPts[i], p2 = ringPts[(i + 1) % ringPts.length];
                    const inv = await sci("geodesic/inverse", { lat1: p1[1], lon1: p1[0], lat2: p2[1], lon2: p2[0] }).catch(() => null);
                    const distM = inv?.geodesic?.dist_m || 0;
                    const az = inv?.geodesic ? (inv.geodesic.azi1_deg + 360) % 360 : 0;
                    tb.append(
                      el("tr", { style: { cursor: "pointer" }, onclick: () => flyTo({ center: p1, zoom: 17 }) },
                        el("td", el("strong", `#${i + 1}`)),
                        el("td.mono", `${p1[1].toFixed(5)}, ${p1[0].toFixed(5)}`),
                        el("td", elevs[i] != null ? fmtElev(elevs[i]) : "—"),
                        el("td", distM ? `${fmtDeg(az, 1)} (${compassPoint(az)}) · ${fmtDist(distM)}` : "—"),
                      ),
                    );
                  }
                  tbl.append(tb);
                  b.append(el("h3", `Boundary Survey Calls (${ringPts.length} Corners)`), tbl);
                }
              } else {
                let d = 0;
                for (let i = 1; i < coords.length && i < 200; i++) { const r = await sci("geodesic/inverse", { lat1: coords[i - 1][1], lon1: coords[i - 1][0], lat2: coords[i][1], lon2: coords[i][0] }); d += r.geodesic.dist_m; }
                kv.append(el("span", "Length"), el("span", fmtDist(d)));
              }
            } catch {}
          });
        }
        b.append(el("div.actions",
          el("button", { type: "button", onclick: () => import("../tools/profile.js").then((p) => p.start(coords || [])) }, "Boundary elevation profile"),
          ll ? el("button", { type: "button", onclick: () => import("../tools/look-towards.js").then((lt) => lt.openFromObserver(ll, n.name)) }, "🔭 View From This Property") : null,
        ));
      }
      b.append(el("div.actions",
        el("button.primary", { type: "button", onclick: () => editItem(id) }, "✏️ Edit / Property Info"),
        el("button", { type: "button", onclick: () => openVaultModal({ onlyNodeId: id, title: `Share "${n.name}"` }) }, "🔐 Share Encrypted"),
        el("button", { type: "button", onclick: () => import("./io.js").then((io) => io.exportNode(id, "geojson")) }, "Export GeoJSON"),
      ));
    },
  });
}

export const pane = {
  render,
  onShow: () => { drawTree(); drawHistory(); drawBookmarks(); drawSync(); },
};

on("places", () => drawTree());
on("history", () => drawHistory());
on("bookmarks", () => drawBookmarks());
on("placesSync", () => drawSync());

// "?" overlay generated from the shortcut registry, and the side menu.

import { el, $, icon } from "../core/util.js";
import { overlayGroups, entries, bind } from "../core/keys.js";
import { openModal } from "./panels.js";
import { whoami, hasScope } from "../core/api.js";
import { on, emit } from "../core/state.js";

export function openShortcuts() {
  openModal("Keyboard shortcuts", (b) => {
    const grid = el("div.kbd-grid", { "data-count": entries().length });
    for (const [g, list] of Object.entries(overlayGroups())) {
      if (!list.length) continue;
      const t = el("table", el("caption", { style: { textAlign: "left", fontWeight: 600, padding: "10px 0 4px" } }, g));
      for (const r of list) {
        t.append(el("tr", { class: r.active ? "kbd-row" : "kbd-row inactive" }, el("td", ...r.keys.flatMap((k, i) => [i ? " or " : "", el("kbd", k)])), el("td", r.label, r.active ? "" : el("small", " (not active now)"))));
      }
      grid.append(t);
    }
    b.append(el("p", el("small", "Shortcuts are off while you type in a text box. Esc closes the open tool first, then panels.")), grid);
  });
}

export async function openMenu() {
  const m = $("#sidemenu");
  const nav = $("nav", m);
  nav.innerHTML = "";
  const w = await whoami();
  const item = (label, ic, fn, href) => href
    ? el("a", { href, html: `${icon(ic)}<span>${label}</span>` })
    : el("button", { type: "button", html: `${icon(ic)}<span>${label}</span>`, onclick: () => { close(); fn(); } });
  nav.append(el("h2", "Atlas"),
    item("Saved places & properties", "places", () => import("./panels.js").then((p) => p.openLeft("places"))),
    item("Property site plan & 3D", "area", () => import("../places/store.js").then((S) => {
      const p = S.firstProperty();
      if (p) import("../places/property-suite.js").then((m) => m.openPropertySuite(p.id, "siteplan"));
      else import("./panels.js").then((panels) => panels.openLeft("places"));
    })),
    item("Try to view from here (Look towards)", "look", () => import("../tools/look-towards.js").then((l) => l.openPanel())),
    item("Tile & storage breakdown", "db", () => import("./storage-modal.js").then((s) => s.openStorageModal())),
    item("Recent searches", "search", () => { $("#q").focus(); }),
    item("Offline areas", "offline", () => import("./panels.js").then((p) => p.openLeft("offline"))),
    item("Sky and sun", "sky", () => import("./panels.js").then((p) => p.openLeft("sky"))),
    item("Space view (science globe)", "space", () => import("../map/sky.js").then((s) => s.openSpaceView())),
    item("Share this view", "share", () => import("../tools/print.js").then((p) => p.openShare())),
    item("Save image or print", "image", () => import("../tools/print.js").then((p) => p.openExport())),
    item("Settings", "settings", () => import("./panels.js").then((p) => p.openLeft("settings"))),
    item("Hide the interface", "eyeoff", () => import("./chrome.js").then((c) => c.toggleInterface(true))),
    item("Keyboard shortcuts", "keyboard", openShortcuts),
  );
  if (hasScope(w, "admin")) nav.append(item("Admin", "settings", null, "admin.html"));
  nav.append(item("Credits", "info", null, "CREDITS.md"));
  m.hidden = false;
  m.onclick = (e) => { if (e.target === m) close(); };
  nav.querySelector("button")?.focus();
}
function close() { $("#sidemenu").hidden = true; }
export function closeMenu() { if ($("#sidemenu").hidden) return false; close(); return true; }

export function install() {
  $("#menuBtn").onclick = openMenu;
  on("menu", openMenu);
  bind("Shift+/", "Panels", "Keyboard shortcuts", () => openShortcuts());
}

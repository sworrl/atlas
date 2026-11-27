// Rail, left/right panel host, bottom dock, and the phone bottom sheet with
// three snap points (peek, half, full). Browser Back closes a sheet first.

import { $, $$, el, icon, isPhone, LS } from "../core/util.js";
import { bind, titleWith } from "../core/keys.js";
import { emit } from "../core/state.js";

const panes = new Map();   // id -> {def, node}
let leftId = null;
let rightCtx = null;

const left = () => $("#left"), right = () => $("#right");

// ---------- rail ----------
export function registerPane(def) {
  // def: {id, label, icon, key, render(node), onShow(node), onHide(), phone: true}
  panes.set(def.id, { def, node: null });
}

export function buildRail(order, phoneTabs) {
  const rail = $("#rail");
  rail.innerHTML = "";
  for (const id of order) {
    if (id === "|") { rail.append(el("div.spacer")); continue; }
    const p = panes.get(id);
    if (!p) continue;
    const b = el("button", {
      type: "button", "data-pane": id, "aria-pressed": "false", "aria-label": p.def.label,
      title: titleWith(p.def.label, "Panel: " + p.def.label), class: phoneTabs.includes(id) ? "" : "desk",
      html: icon(p.def.icon),
      onmousedown: (e) => e.preventDefault(),
      onclick: (e) => { e.currentTarget.blur(); toggleLeft(id); },
    });
    rail.append(b);
  }
  // phones: a "More" tab opening the side menu
  rail.append(el("button.phone-only", { type: "button", "aria-label": "More", title: "More", html: icon("more"), onclick: () => emit("menu") }));
  const style = document.createElement("style");
  style.textContent = "@media (min-width: 640px) { #rail .phone-only { display: none; } }";
  document.head.append(style);
  $(".close", left()).onclick = () => closeLeft();
  $(".close", right()).onclick = () => closeRight();
}

export function toggleLeft(id) {
  if (leftId === id && !left().hidden) closeLeft();
  else openLeft(id);
}

export function openLeft(id) {
  const p = panes.get(id);
  if (!p) return;
  if (isPhone() && rightCtx) closeRight();
  if (leftId && leftId !== id) hidePane(leftId);
  const body = $("#leftBody");
  if (!p.node) {
    p.node = el("div", { "data-pane": id });
    body.append(p.node);
    p.def.render(p.node);
  }
  for (const n of body.children) n.hidden = n !== p.node;
  $("#leftTitle").textContent = p.def.title || p.def.label;
  const wasHidden = left().hidden;
  left().hidden = false;
  leftId = id;
  document.body.classList.add("left-open");
  $$("#rail button[data-pane]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.pane === id ? "true" : "false"));
  p.def.onShow?.(p.node);
  if (isPhone()) { sheetOpen(left(), wasHidden ? "half" : null); }
  emit("leftPanel", id);
}

function hidePane(id) { panes.get(id)?.def.onHide?.(); }

export function closeLeft() {
  if (left().hidden) return false;
  if (leftId) hidePane(leftId);
  left().hidden = true;
  leftId = null;
  document.body.classList.remove("left-open");
  $$("#rail button[data-pane]").forEach((b) => b.setAttribute("aria-pressed", "false"));
  if (isPhone()) sheetClosed(left());
  emit("leftPanel", null);
  return true;
}

export const leftOpen = () => (left().hidden ? null : leftId);
export const paneNode = (id) => panes.get(id)?.node;

// ---------- right panel ----------
// openRight({title, key, render(body), onClose, pager: {i, n, go(i)}, snap})
export function openRight(o) {
  if (rightCtx && rightCtx.key !== o.key) rightCtx.onClose?.("replaced");
  if (isPhone() && !left().hidden) closeLeft();
  const wasHidden = right().hidden;
  rightCtx = o;
  $("#rightTitle").textContent = o.title || "";
  const body = $("#rightBody");
  body.innerHTML = "";
  body.scrollTop = 0;
  if (o.render) o.render(body);
  else if (o.node) body.append(o.node);
  setPager(o.pager);
  right().hidden = false;
  document.body.classList.add("right-open");
  if (isPhone()) sheetOpen(right(), wasHidden ? (o.snap || "peek") : null);
  emit("rightPanel", o.key);
  return body;
}

export function setRightTitle(t) { $("#rightTitle").textContent = t; }

export function setPager(p) {
  const pg = $(".pager", right());
  if (!p || p.n < 2) { pg.hidden = true; pg.innerHTML = ""; return; }
  pg.hidden = false;
  pg.innerHTML = "";
  pg.append(
    el("button.ib", { type: "button", "aria-label": "Previous", title: "Previous", html: icon("prev"), onclick: () => p.go((p.i - 1 + p.n) % p.n) }),
    el("span.pg-text", `${p.i + 1} of ${p.n}`),
    el("button.ib", { type: "button", "aria-label": "Next", title: "Next", html: icon("next"), onclick: () => p.go((p.i + 1) % p.n) }),
  );
}

export function closeRight(reason) {
  if (right().hidden) return false;
  const c = rightCtx;
  rightCtx = null;
  right().hidden = true;
  document.body.classList.remove("right-open");
  if (isPhone()) sheetClosed(right());
  c?.onClose?.(reason || "closed");
  emit("rightPanel", null);
  return true;
}

export const rightKey = () => (right().hidden ? null : rightCtx?.key);
export const currentRight = () => (right().hidden ? null : rightCtx);

// ---------- phone bottom sheet ----------
const SNAPS = { peek: () => 120, half: () => Math.round(window.innerHeight * 0.5), full: () => window.innerHeight - 124 };
let sheetHistory = false;

function setSheet(panel, h) {
  panel.style.setProperty("--sheet-h", h + "px");
  document.documentElement.style.setProperty("--sheet-h", h + "px");
  panel.dataset.h = h;
}

export function snapTo(panel, name) {
  setSheet(panel, SNAPS[name]());
  panel.dataset.snap = name;
}

// Phones: map gestures get the map back. A browsing sheet drops to its peek
// height instead of closing, so the user keeps their context (Google Maps
// does the same when you start dragging the map).
export function collapseToPeek() {
  if (!isPhone()) return;
  for (const p of [left(), right()]) {
    if (!p.hidden && p.dataset.snap && p.dataset.snap !== "peek") snapTo(p, "peek");
  }
}

function sheetOpen(panel, snap) {
  if (snap) snapTo(panel, snap);
  if (panel === left() && !sheetHistory && !history.state?.sheet) {
    history.pushState({ ...(history.state || {}), sheet: 1 }, "", location.href);
    sheetHistory = true;
  }
}

function sheetClosed() {
  document.documentElement.style.setProperty("--sheet-h", "0px");
  if (sheetHistory && history.state?.sheet) { sheetHistory = false; history.back(); }
  sheetHistory = false;
}

// Back on a phone closes the open sheet before leaving the page.
export function handlePopForSheet() {
  if (!isPhone()) return false;
  if (sheetHistory && !history.state?.sheet) {
    sheetHistory = false;
    if (!right().hidden) { const c = rightCtx; rightCtx = null; right().hidden = true; document.body.classList.remove("right-open"); document.documentElement.style.setProperty("--sheet-h", "0px"); c?.onClose?.("back"); emit("rightPanel", null); return true; }
    if (!left().hidden) { left().hidden = true; leftId = null; document.body.classList.remove("left-open"); document.documentElement.style.setProperty("--sheet-h", "0px"); $$("#rail button[data-pane]").forEach((b) => b.setAttribute("aria-pressed", "false")); emit("leftPanel", null); return true; }
  }
  return false;
}

function installSheetDrag(panel) {
  let y0 = 0, h0 = 0, t0 = 0, dragging = false;
  const start = (e) => {
    if (!isPhone()) return;
    const t = e.touches ? e.touches[0] : e;
    if (e.target.closest("button, input, select, a")) return;
    dragging = true; y0 = t.clientY; h0 = +panel.dataset.h || SNAPS.peek(); t0 = performance.now();
    panel.classList.add("dragging");
  };
  const move = (e) => {
    if (!dragging) return;
    const t = e.touches ? e.touches[0] : e;
    setSheet(panel, Math.max(60, Math.min(SNAPS.full(), h0 + (y0 - t.clientY))));
    e.preventDefault?.();
  };
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    panel.classList.remove("dragging");
    const t = e.changedTouches ? e.changedTouches[0] : e;
    const dy = t.clientY - y0, v = dy / Math.max(1, performance.now() - t0);
    const h = +panel.dataset.h;
    if (v > 0.8 && dy > 40 || h < 90) { panel === right() ? closeRight("swipe") : closeLeft(); return; }
    // nearest snap
    let best = "peek", bd = Infinity;
    for (const [n, f] of Object.entries(SNAPS)) { const d = Math.abs(f() - h); if (d < bd) { bd = d; best = n; } }
    snapTo(panel, best);
  };
  for (const target of [$(".grab", panel), $(".phead", panel)]) {
    target.addEventListener("touchstart", start, { passive: true });
    target.addEventListener("pointerdown", (e) => { if (e.pointerType === "mouse") start(e); });
  }
  window.addEventListener("touchmove", move, { passive: false });
  window.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") move(e); });
  window.addEventListener("touchend", end);
  window.addEventListener("pointerup", (e) => { if (e.pointerType === "mouse") end(e); });
}

// ---------- dock ----------
const dockTabs = new Map(); // id -> {label, node, onShow}
let dockTab = null;

export function registerDockTab(id, label, render, onShow) {
  const node = el("div.dock-pane", { "data-tab": id, role: "tabpanel", hidden: true });
  $("#dock .dock-body").append(node);
  render(node);
  dockTabs.set(id, { label, node, onShow });
  renderTabs();
}

function renderTabs() {
  const t = $("#dock .dock-tabs");
  t.innerHTML = "";
  for (const [id, d] of dockTabs) {
    if (d.hidden) continue;
    t.append(el("button", { type: "button", role: "tab", "aria-selected": id === dockTab ? "true" : "false", onclick: () => showDock(id) }, d.label));
  }
}

export function setDockTabVisible(id, vis) {
  const d = dockTabs.get(id);
  if (d) { d.hidden = !vis; renderTabs(); }
}

export function showDock(id) {
  const d = dockTabs.get(id);
  if (!d) return;
  d.hidden = false;
  dockTab = id;
  for (const [k, v] of dockTabs) v.node.hidden = k !== id;
  const dock = $("#dock");
  if (dock.hidden) {
    dock.hidden = false;
    const h = LS.get("atlas.dockH", isPhone() ? 200 : 210);
    document.documentElement.style.setProperty("--dock-h", h + "px");
  }
  renderTabs();
  d.onShow?.(d.node);
  emit("dock", id);
  setTimeout(() => emit("resize"), 0);
}

export function hideDock(id) {
  if (id && dockTab !== id) { setDockTabVisible(id, false); return; }
  const dock = $("#dock");
  if (dock.hidden) return;
  dock.hidden = true;
  dockTab = null;
  document.documentElement.style.setProperty("--dock-h", "0px");
  emit("dock", null);
  setTimeout(() => emit("resize"), 0);
}

export const dockOpen = () => ($("#dock").hidden ? null : dockTab);

function installDockResize() {
  const grip = $("#dock .dock-grip");
  let y0, h0, on = false;
  grip.addEventListener("pointerdown", (e) => { on = true; y0 = e.clientY; h0 = $("#dock").offsetHeight; grip.setPointerCapture(e.pointerId); });
  grip.addEventListener("pointermove", (e) => {
    if (!on) return;
    const h = Math.max(120, Math.min(window.innerHeight * 0.7, h0 + (y0 - e.clientY)));
    document.documentElement.style.setProperty("--dock-h", h + "px");
  });
  grip.addEventListener("pointerup", () => { if (!on) return; on = false; LS.set("atlas.dockH", $("#dock").offsetHeight); emit("resize"); });
  grip.addEventListener("keydown", (e) => {
    const h = $("#dock").offsetHeight;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      const nh = Math.max(120, Math.min(window.innerHeight * 0.7, h + (e.key === "ArrowUp" ? 20 : -20)));
      document.documentElement.style.setProperty("--dock-h", nh + "px"); emit("resize"); e.preventDefault();
    }
  });
  $("#dock .dock-head .close").onclick = () => hideDock();
}

// ---------- modal ----------
export function openModal(title, render) {
  const m = $("#modal");
  $("#modalTitle").textContent = title;
  const body = $(".mbody", m);
  body.innerHTML = "";
  render(body);
  m.hidden = false;
  $(".close", m).onclick = closeModal;
  m.onclick = (e) => { if (e.target === m) closeModal(); };
  setTimeout(() => $(".close", m).focus(), 0);
  return body;
}
export function closeModal() { const m = $("#modal"); if (m.hidden) return false; m.hidden = true; return true; }
export const modalOpen = () => !$("#modal").hidden;

export function install() {
  installSheetDrag(left());
  installSheetDrag(right());
  installDockResize();
  window.addEventListener("resize", () => emit("resize"));
}

export { bind };

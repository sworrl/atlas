// Native Atlas Live Worksheets workspace with Windows-desktop windowing (`tools/worksheets.js`).
//
// Features:
//  - Draggable title bars, 8-edge/corner resizing, Aero Snap edge docking
//    (left, right, bottom, maximize) with translucent snap ghost preview,
//    minimize to bottom taskbar, click-to-focus z-ordering, and pop-out
//    auxiliary windows (Call Checklist, Commute Ranking, Compare, Excluded).
//  - Zero hardcoded personal locations, names, or datasets in source code;
//    reads live worksheets from `/api/worksheets` and dynamically builds quick
//    collaborator tags from browser localStorage + recent sheet activity.

import { state, ctx, set, on } from "../core/state.js";
import { api } from "../core/api.js";
import { $, el, esc, icon, copyText, circle, isPhone, debounce } from "../core/util.js";
import { closeRight, closeLeft } from "../ui/panels.js";
import { afterStyle } from "../map/map.js";
import { flyTo } from "../map/nav.js";
import { toast } from "../ui/toast.js";
import { startDriveSimulation } from "./journey-sim.js";
import { openBubbleFrom, routeTo } from "./route.js";

const ACTOR_KEY = "atlas_ws_actor";
const WIN_STORE_KEY = "atlas_ws_win_v1";

export const wsState = {
  open: false,
  id: "",
  doc: null,
  events: [],
  list: [],
  loading: false,
  syncStatus: "idle", // "idle" | "connecting" | "live" | "error"
  actor: localStorage.getItem(ACTOR_KEY) || "Collaborator",
  tab: "calls", // "calls" | "compare" | "restricted"
  filter: "all",
  sort: "priority",
  search: "",
  selectedHospital: "all-core",
  anchorGroup: "all",
  showRings: true,
  showChecklist: false,
  showCommute: true,
  showParkRank: false,
  showActivity: false,
  showAddPark: false,
  showAddRestricted: false,
  showImport: false,
  showNewWs: false,
  compareOnlyTop: false,
  restrictedSearch: "",
  restrictedArea: "all",
  expanded: new Set(),
  openCallLog: new Set(),
  pickMapMode: false,
  pickedCoord: null,
  matrix: null,
  activeRoute: null,
  routeCache: new Map(),
};

let es = null;
let installed = false;
const pendingSaves = new Map();

// ---------- Windows-Desktop Window Manager ----------

const DEFAULT_WINS = {
  main: { title: "Worksheet", mode: "dock-right", x: 520, y: 64, w: 720, h: 680, minimized: false, prevMode: "dock-right" },
  "pop:checklist": { title: "Call Checklist", mode: "float", x: 96, y: 84, w: 520, h: 360, minimized: false, prevMode: "float" },
  "pop:commute": { title: "Commute Ranking", mode: "dock-left", x: 84, y: 110, w: 460, h: 520, minimized: false, prevMode: "dock-left" },
  "pop:compare": { title: "Side-by-Side Compare", mode: "dock-bottom", x: 110, y: 360, w: 860, h: 320, minimized: false, prevMode: "dock-bottom" },
  "pop:restricted": { title: "Excluded / Restricted List", mode: "float", x: 140, y: 120, w: 620, h: 480, minimized: false, prevMode: "float" },
  "pop:activity": { title: "Live LAN Activity", mode: "float", x: 180, y: 140, w: 420, h: 380, minimized: false, prevMode: "float" },
};

function loadWinPrefs() {
  try {
    return JSON.parse(localStorage.getItem(WIN_STORE_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

const savedWinPrefs = loadWinPrefs();
const activeWins = new Map(); // id -> { id, el, body, mode, prevMode, x, y, w, h, minimized, z }
let topZ = 36;
let snapGhost = null;
let taskbarEl = null;

function saveWinPrefs() {
  const out = {};
  for (const [id, w] of activeWins) {
    out[id] = { mode: w.mode, prevMode: w.prevMode, x: Math.round(w.x), y: Math.round(w.y), w: Math.round(w.w), h: Math.round(w.h) };
  }
  try {
    localStorage.setItem(WIN_STORE_KEY, JSON.stringify({ ...savedWinPrefs, ...out }));
  } catch {}
}

function getWinGeom(id) {
  const def = DEFAULT_WINS[id] || { title: id, mode: "float", x: 120, y: 100, w: 560, h: 460, prevMode: "float" };
  const s = savedWinPrefs[id] || {};
  const vw = window.innerWidth, vh = window.innerHeight;
  const w = Math.max(360, Math.min(vw - 80, s.w || def.w));
  const h = Math.max(240, Math.min(vh - 96, s.h || def.h));
  const x = Math.max(64, Math.min(vw - w - 12, s.x ?? def.x));
  const y = Math.max(54, Math.min(vh - 80, s.y ?? def.y));
  return {
    title: def.title,
    mode: isPhone() ? (s.mode === "dock-bottom" ? "dock-bottom" : "maximized") : (s.mode || def.mode),
    prevMode: s.prevMode || def.prevMode || "float",
    x, y, w, h,
  };
}

function ensureGhostAndTaskbar() {
  if (!snapGhost) {
    snapGhost = el("div#wsSnapGhost.ws-snap-ghost");
    snapGhost.hidden = true;
    document.body.append(snapGhost);
  }
  if (!taskbarEl) {
    taskbarEl = el("div#wsTaskbar.ws-taskbar");
    taskbarEl.hidden = true;
    document.body.append(taskbarEl);
  }
}

function bringToFront(win) {
  topZ += 1;
  win.z = topZ;
  win.el.style.zIndex = String(win.z);
  renderTaskbar();
}

function applyWinGeometry(win) {
  const node = win.el;
  node.dataset.mode = win.mode;
  node.hidden = Boolean(win.minimized);
  if (isPhone()) {
    node.style.left = "";
    node.style.top = "";
    node.style.width = "";
    node.style.height = "";
    node.style.right = "";
    node.style.bottom = "";
  } else if (win.mode === "float") {
    node.style.left = `${Math.round(win.x)}px`;
    node.style.top = `${Math.round(win.y)}px`;
    node.style.width = `${Math.round(win.w)}px`;
    node.style.height = `${Math.round(win.h)}px`;
    node.style.right = "auto";
    node.style.bottom = "auto";
  } else if (win.mode === "dock-left" || win.mode === "dock-right") {
    node.style.left = "";
    node.style.top = "";
    node.style.right = "";
    node.style.bottom = "";
    node.style.height = "";
    node.style.width = `${Math.max(360, Math.min(window.innerWidth - 96, Math.round(win.w)))}px`;
  } else if (win.mode === "dock-bottom") {
    node.style.left = "";
    node.style.top = "";
    node.style.right = "";
    node.style.bottom = "";
    node.style.width = "";
    node.style.height = `${Math.max(220, Math.min(window.innerHeight - 120, Math.round(win.h)))}px`;
  } else {
    node.style.left = "";
    node.style.top = "";
    node.style.right = "";
    node.style.bottom = "";
    node.style.width = "";
    node.style.height = "";
  }

  node.querySelectorAll("[data-ws-dock]").forEach((b) => {
    b.setAttribute("aria-pressed", b.dataset.wsDock === win.mode ? "true" : "false");
  });
  const maxBtn = node.querySelector('[data-ws-wact="max"]');
  if (maxBtn) maxBtn.title = win.mode === "maximized" ? "Restore Down" : "Maximize";
}

function setWinMode(win, nextMode) {
  if (win.mode !== nextMode) {
    if (win.mode !== "maximized") win.prevMode = win.mode;
    win.mode = nextMode;
  }
  win.minimized = false;
  applyWinGeometry(win);
  bringToFront(win);
  saveWinPrefs();
  if (win.id === "main") document.body.dataset.wsLayout = win.mode;
  setTimeout(() => { try { ctx.map?.resize(); } catch {} }, 80);
}

function toggleMinimize(win, force) {
  win.minimized = force == null ? !win.minimized : Boolean(force);
  applyWinGeometry(win);
  renderTaskbar();
  setTimeout(() => { try { ctx.map?.resize(); } catch {} }, 80);
}

function snapZoneForPoint(cx, cy) {
  const vw = window.innerWidth, vh = window.innerHeight;
  if (cy < 28) return "maximized";
  if (cx < 32) return "dock-left";
  if (cx > vw - 32) return "dock-right";
  if (cy > vh - 46) return "dock-bottom";
  return null;
}

function showSnapGhost(zone) {
  if (!snapGhost) return;
  if (!zone) { snapGhost.hidden = true; return; }
  snapGhost.dataset.zone = zone;
  snapGhost.hidden = false;
}

function attachWindowChrome(win) {
  const node = win.el;
  node.addEventListener("pointerdown", () => bringToFront(win), true);

  // Title bar drag + Aero Snap + Double click maximize
  const bar = node.querySelector(".ws-win-bar");
  if (bar) {
    bar.ondblclick = (ev) => {
      if (ev.target.closest("button, input, select, a")) return;
      setWinMode(win, win.mode === "maximized" ? (win.prevMode && win.prevMode !== "maximized" ? win.prevMode : "float") : "maximized");
    };

    bar.onpointerdown = (ev) => {
      if (ev.button !== 0 || isPhone()) return;
      if (ev.target.closest("button, input, select, a")) return;
      ev.preventDefault();
      bringToFront(win);
      const startX = ev.clientX, startY = ev.clientY;
      const origRect = node.getBoundingClientRect();
      let dragging = false;
      let startWinX = win.x, startWinY = win.y;
      let pendingSnap = null;

      const onMove = (mv) => {
        const dx = mv.clientX - startX;
        const dy = mv.clientY - startY;
        if (!dragging && Math.hypot(dx, dy) < 6) return;
        if (!dragging) {
          dragging = true;
          if (win.mode !== "float") {
            const floatW = Math.min(origRect.width, Math.max(460, win.w || 680));
            const floatH = Math.min(origRect.height, Math.max(360, win.h || 560));
            win.w = floatW;
            win.h = floatH;
            const ratio = Math.max(0.15, Math.min(0.85, (startX - origRect.left) / Math.max(1, origRect.width)));
            startWinX = Math.max(8, startX - floatW * ratio);
            startWinY = Math.max(4, origRect.top);
            win.mode = "float";
            applyWinGeometry(win);
          } else {
            startWinX = origRect.left;
            startWinY = origRect.top;
          }
          document.body.classList.add("ws-dragging");
        }
        const vw = window.innerWidth, vh = window.innerHeight;
        win.x = Math.max(-win.w + 160, Math.min(vw - 120, startWinX + dx));
        win.y = Math.max(4, Math.min(vh - 48, startWinY + dy));
        node.style.left = `${Math.round(win.x)}px`;
        node.style.top = `${Math.round(win.y)}px`;
        pendingSnap = snapZoneForPoint(mv.clientX, mv.clientY);
        showSnapGhost(pendingSnap);
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        document.body.classList.remove("ws-dragging");
        showSnapGhost(null);
        if (dragging) {
          if (pendingSnap) setWinMode(win, pendingSnap);
          else saveWinPrefs();
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };
  }

  // 8-direction resize handles
  node.querySelectorAll(".ws-resizer").forEach((h) => {
    h.onpointerdown = (ev) => {
      if (ev.button !== 0 || isPhone()) return;
      ev.preventDefault();
      ev.stopPropagation();
      bringToFront(win);
      const dir = h.dataset.dir;
      const sx = ev.clientX, sy = ev.clientY;
      const r = node.getBoundingClientRect();
      const orig = { left: r.left, top: r.top, w: r.width, h: r.height };
      document.body.classList.add("ws-dragging");

      const onMove = (mv) => {
        const dx = mv.clientX - sx;
        const dy = mv.clientY - sy;
        const vw = window.innerWidth, vh = window.innerHeight;
        const minW = 360, minH = 220;

        if (win.mode === "dock-left" && dir.includes("e")) {
          win.w = Math.max(minW, Math.min(vw - 96, orig.w + dx));
          applyWinGeometry(win);
          return;
        }
        if (win.mode === "dock-right" && dir.includes("w")) {
          win.w = Math.max(minW, Math.min(vw - 96, orig.w - dx));
          applyWinGeometry(win);
          return;
        }
        if (win.mode === "dock-bottom" && dir.includes("n")) {
          win.h = Math.max(minH, Math.min(vh - 96, orig.h - dy));
          applyWinGeometry(win);
          return;
        }
        if (win.mode !== "float") return;

        let nextW = orig.w, nextH = orig.h, nextX = orig.left, nextY = orig.top;
        if (dir.includes("e")) nextW = Math.max(minW, Math.min(vw - orig.left - 4, orig.w + dx));
        if (dir.includes("s")) nextH = Math.max(minH, Math.min(vh - orig.top - 28, orig.h + dy));
        if (dir.includes("w")) {
          const nw = Math.max(minW, orig.w - dx);
          nextX = orig.left + (orig.w - nw);
          if (nextX < 4) nextX = 4;
          nextW = Math.min(vw - 12, orig.left + orig.w - nextX);
        }
        if (dir.includes("n")) {
          const nh = Math.max(minH, orig.h - dy);
          nextY = orig.top + (orig.h - nh);
          if (nextY < 4) nextY = 4;
          nextH = orig.top + orig.h - nextY;
        }
        win.x = nextX; win.y = nextY; win.w = nextW; win.h = nextH;
        applyWinGeometry(win);
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        document.body.classList.remove("ws-dragging");
        saveWinPrefs();
        try { ctx.map?.resize(); } catch {}
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };
  });

  // Dock / Win action buttons
  node.querySelectorAll("[data-ws-dock]").forEach((b) => {
    b.onclick = () => setWinMode(win, b.dataset.wsDock);
  });
  node.querySelector('[data-ws-wact="min"]')?.addEventListener("click", () => toggleMinimize(win, true));
  node.querySelector('[data-ws-wact="max"]')?.addEventListener("click", () => {
    setWinMode(win, win.mode === "maximized" ? (win.prevMode && win.prevMode !== "maximized" ? win.prevMode : "float") : "maximized");
  });
  node.querySelector('[data-ws-wact="close"]')?.addEventListener("click", () => {
    if (win.id === "main") close();
    else closePopWindow(win.id);
  });
}

function resizerHTML() {
  return ["n", "s", "e", "w", "ne", "nw", "se", "sw"]
    .map((d) => `<div class="ws-resizer ws-r-${d}" data-dir="${d}"></div>`)
    .join("");
}

function windowBarControlsHTML(win) {
  return `
    <div class="ws-win-docks" title="Snap / Dock Window">
      <button type="button" data-ws-dock="dock-left" aria-pressed="${win.mode === "dock-left"}">Left</button>
      <button type="button" data-ws-dock="dock-right" aria-pressed="${win.mode === "dock-right"}">Right</button>
      <button type="button" data-ws-dock="dock-bottom" aria-pressed="${win.mode === "dock-bottom"}">Bottom</button>
      <button type="button" data-ws-dock="float" aria-pressed="${win.mode === "float"}">Float</button>
    </div>
    <div class="ws-win-sys">
      <button type="button" class="ws-wbtn" data-ws-wact="min" title="Minimize to taskbar" aria-label="Minimize">_</button>
      <button type="button" class="ws-wbtn" data-ws-wact="max" title="${win.mode === "maximized" ? "Restore Down" : "Maximize"}" aria-label="Maximize">[]</button>
      <button type="button" class="ws-wbtn ws-wclose" data-ws-wact="close" title="Close" aria-label="Close">X</button>
    </div>
  `;
}

function renderTaskbar() {
  if (!taskbarEl) return;
  if (!wsState.open || activeWins.size === 0) {
    taskbarEl.hidden = true;
    taskbarEl.innerHTML = "";
    return;
  }
  taskbarEl.hidden = false;
  const maxZ = Math.max(...Array.from(activeWins.values()).filter((w) => !w.minimized).map((w) => w.z), 0);
  const chips = Array.from(activeWins.values()).map((w) => {
    const active = !w.minimized && w.z === maxZ;
    return `
      <button type="button" class="ws-tb-btn ${active ? "active" : ""} ${w.minimized ? "min" : ""}" data-tb-win="${esc(w.id)}">
        <span>${esc(w.title)}</span>
        ${w.minimized ? `<small>(min)</small>` : ""}
      </button>
    `;
  }).join("");
  taskbarEl.innerHTML = `
    <span class="ws-tb-lbl">Windows:</span>
    ${chips}
    ${activeWins.size > 1 ? `<button type="button" class="ws-tb-btn" data-tb-cascade title="Tile open windows neatly">Cascade</button>` : ""}
  `;
  taskbarEl.querySelectorAll("[data-tb-win]").forEach((b) => {
    b.onclick = () => {
      const w = activeWins.get(b.dataset.tbWin);
      if (!w) return;
      if (w.minimized) {
        toggleMinimize(w, false);
        bringToFront(w);
      } else if (w.z === maxZ) {
        toggleMinimize(w, true);
      } else {
        bringToFront(w);
      }
    };
  });
  taskbarEl.querySelector("[data-tb-cascade]")?.addEventListener("click", () => {
    let i = 0;
    for (const w of activeWins.values()) {
      w.minimized = false;
      w.mode = "float";
      w.x = 76 + i * 36;
      w.y = 66 + i * 32;
      w.w = Math.min(700, window.innerWidth - 140);
      w.h = Math.min(620, window.innerHeight - 140);
      applyWinGeometry(w);
      bringToFront(w);
      i++;
    }
    saveWinPrefs();
  });
}

function openPopWindow(id, title, renderFn) {
  ensureGhostAndTaskbar();
  let win = activeWins.get(id);
  if (win) {
    win.minimized = false;
    win.title = title;
    applyWinGeometry(win);
    bringToFront(win);
    renderFn(win.body);
    return;
  }
  const g = getWinGeom(id);
  const node = el("section.ws-win.ws-pop-win");
  win = { id, title, el: node, body: null, mode: g.mode, prevMode: g.prevMode, x: g.x, y: g.y, w: g.w, h: g.h, minimized: false, z: ++topZ };
  node.innerHTML = `
    ${resizerHTML()}
    <div class="ws-win-bar">
      <div class="ws-win-title"><strong>${esc(title)}</strong></div>
      <div class="ws-win-right">${windowBarControlsHTML(win)}</div>
    </div>
    <div class="ws-win-body"></div>
  `;
  win.body = node.querySelector(".ws-win-body");
  document.body.append(node);
  activeWins.set(id, win);
  applyWinGeometry(win);
  attachWindowChrome(win);
  bringToFront(win);
  renderFn(win.body);
  renderTaskbar();
}

function closePopWindow(id) {
  const w = activeWins.get(id);
  if (!w) return;
  w.el.remove();
  activeWins.delete(id);
  renderTaskbar();
}

function refreshPopWindows() {
  for (const [id, w] of activeWins) {
    if (id === "pop:checklist") renderChecklistContent(w.body);
    else if (id === "pop:commute") renderCommuteSection(w.body);
    else if (id === "pop:compare") renderCompareTab(w.body);
    else if (id === "pop:restricted") renderRestrictedTab(w.body);
    else if (id === "pop:activity") renderActivityDrawer(w.body);
  }
}

// ---------- Helpers ----------

function parseNum(v) {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function money(n) {
  if (n === null || !Number.isFinite(n)) return "--";
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function monthsFactor() {
  return wsState.doc?.config?.monthsEst || 1;
}

function priceSummary(entry) {
  const full = parseNum(entry?.fullStayTotal);
  const monthly = parseNum(entry?.monthlyRate);
  const deposit = parseNum(entry?.deposit);
  const extra = parseNum(entry?.extraFees) || 0;
  const m = monthsFactor();
  let allIn = null;
  let source = "";
  if (full !== null) {
    allIn = full + extra;
    source = "package + fees";
  } else if (monthly !== null) {
    allIn = monthly * m + extra;
    source = `monthly x ${m}`;
  }
  const effMonthly = allIn !== null ? allIn / m : null;
  const firstMoBalance = (monthly !== null && deposit !== null) ? Math.max(0, monthly - deposit) : null;
  return { allIn, effMonthly, source, monthly, deposit, firstMoBalance };
}

function primaryBookedItem() {
  const items = wsState.doc?.items || [];
  return items.find((p) => activeEntry(p.id).checks?.booked) || null;
}

function assignedAnchors() {
  return (wsState.doc?.anchors || []).filter((a) => a.assigned);
}

function hasCalled(checks) {
  if (!checks) return false;
  return Boolean(
    checks.calledNoAnswer || checks.leftVoicemail || checks.sentEmailForm ||
    checks.callbackReceived || checks.spokeToPerson || checks.availConfirmed ||
    checks.noAvailability || checks.ruledOut || checks.shortlisted || checks.booked
  );
}

function primaryStatus(checks) {
  const c = checks || {};
  if (c.booked) return { label: "Booked", tone: "ok" };
  if (c.shortlisted) return { label: "Shortlisted", tone: "accent" };
  if (c.ruledOut || c.noAvailability) return { label: c.noAvailability && !c.ruledOut ? "No Avail" : "Ruled Out", tone: "danger" };
  if (c.availConfirmed) return { label: "Confirmed Avail", tone: "ok" };
  if (c.spokeToPerson || c.callbackReceived) return { label: "Spoke to Person", tone: "accent" };
  if (c.leftVoicemail || c.awaitingQuote) return { label: "Awaiting Callback", tone: "warn" };
  if (c.calledNoAnswer || c.sentEmailForm) return { label: "Called / Messaged", tone: "muted" };
  return { label: "Not Called", tone: "neutral" };
}

function haversineMiles(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function estMetric(lat1, lon1, lat2, lon2) {
  const roadMiles = Math.round(haversineMiles(lat1, lon1, lat2, lon2) * 1.28 * 10) / 10;
  const driveMins = Math.max(4, Math.round((roadMiles / 36) * 60));
  return { roadMiles, driveMins, estimated: true };
}

function matrixCell(itemId, anchorId) {
  const mx = wsState.matrix;
  if (!mx) return null;
  const i = mx.parkIds.indexOf(itemId);
  const j = mx.anchorIds.indexOf(anchorId);
  if (i < 0 || j < 0 || !mx.rows?.[i]?.[j]) return null;
  const c = mx.rows[i][j];
  return { roadMiles: c.distance_mi, driveMins: Math.round(c.duration_min), estimated: Boolean(c.estimated) };
}

function pairCommute(park, anchor) {
  const cached = wsState.routeCache.get(`${park.id}|${anchor.id}`);
  if (cached) {
    return { roadMiles: Math.round((cached.distance_m / 1609.344) * 10) / 10, driveMins: Math.round(cached.duration_s / 60), estimated: false, exact: true };
  }
  const m = matrixCell(park.id, anchor.id);
  if (m) return m;
  if (typeof park.lat === "number" && typeof park.lon === "number") {
    return estMetric(park.lat, park.lon, anchor.lat, anchor.lon);
  }
  return null;
}

function parkHospitalMetric(park, hospitalId) {
  const anchors = wsState.doc?.anchors || [];
  if (!anchors.length || typeof park.lat !== "number" || typeof park.lon !== "number") return null;
  const cores = anchors.filter((a) => a.core);
  if (!hospitalId || hospitalId === "all-core") {
    const list = cores.length ? cores : anchors.slice(0, 4);
    let sumMi = 0, sumMin = 0, minMi = Infinity, maxMi = 0, nearest = null, anyEst = false;
    for (const h of list) {
      const m = pairCommute(park, h);
      if (!m) continue;
      if (m.estimated) anyEst = true;
      sumMi += m.roadMiles;
      sumMin += m.driveMins;
      if (m.roadMiles < minMi) {
        minMi = m.roadMiles;
        nearest = { hospital: h, roadMiles: m.roadMiles, driveMins: m.driveMins, estimated: m.estimated };
      }
      if (m.roadMiles > maxMi) maxMi = m.roadMiles;
    }
    if (!nearest) return null;
    return {
      mode: "all-core",
      avgRoadMiles: sumMi / list.length,
      avgDriveMins: Math.round(sumMin / list.length),
      minRoadMiles: minMi,
      maxRoadMiles: maxMi,
      nearest,
      estimated: anyEst,
      sortKey: sumMi / list.length,
    };
  }
  const hosp = anchors.find((a) => a.id === hospitalId);
  if (!hosp) return null;
  const m = pairCommute(park, hosp);
  if (!m) return null;
  return { mode: "single", hospital: hosp, roadMiles: m.roadMiles, driveMins: m.driveMins, estimated: m.estimated, sortKey: m.roadMiles };
}

function telHref(p) {
  const d = String(p || "").replace(/[^\d+]/g, "");
  return d ? `tel:${d}` : "#";
}

function agoShort(ms) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return new Date(ms).toLocaleDateString();
}

function activeEntry(id) {
  return wsState.doc?.entries?.[id] || {
    checks: {}, monthlyRate: "", fullStayTotal: "", electricPolicy: "Unconfirmed",
    extraFees: "", deposit: "", taxCardNote: "", spokeWith: "", siteType: "",
    customNotes: "", rating: 0, callLog: [],
  };
}

function knownActors() {
  const setA = new Set();
  if (wsState.actor) setA.add(wsState.actor);
  for (const ev of wsState.events || []) if (ev.actor && ev.actor !== "Atlas") setA.add(ev.actor);
  for (const e of Object.values(wsState.doc?.entries || {})) if (e.updatedBy) setA.add(e.updatedBy);
  return Array.from(setA).slice(0, 5);
}

// ---------- Server API & Real-Time SSE Sync ----------

async function fetchWorksheet(requestedId = wsState.id) {
  wsState.loading = true;
  renderMainShell();
  try {
    const listRes = await api("/api/worksheets").catch(() => ({ worksheets: [] }));
    wsState.list = listRes.worksheets || [];
    const targetId = requestedId || wsState.list[0]?.id || "";
    if (!targetId) {
      wsState.id = "";
      wsState.doc = null;
      wsState.events = [];
      wsState.loading = false;
      renderMainShell();
      return;
    }
    const wsRes = await api(`/api/worksheets/${encodeURIComponent(targetId)}`);
    wsState.id = targetId;
    wsState.doc = wsRes.document;
    wsState.events = wsRes.events || [];
    if (!wsState.expanded.size && wsState.doc?.items?.length) {
      wsState.doc.items.slice(0, 2).forEach((it) => wsState.expanded.add(it.id));
      wsState.doc.items.forEach((it) => { if (it.stayedBefore || wsState.doc.entries?.[it.id]?.checks?.booked) wsState.expanded.add(it.id); });
    }
    if (wsState.doc?.config?.defaultHospital) wsState.selectedHospital = wsState.doc.config.defaultHospital;
    wsState.loading = false;
    set("tool", { id: "worksheets", data: targetId });
    renderMainShell();
    refreshPopWindows();
    drawMapLayers();
    fitWorksheetBounds();
    computeCommuteMatrix();
    connectSSE(targetId);
  } catch (e) {
    wsState.loading = false;
    wsState.syncStatus = "error";
    renderMainShell();
    toast(`Could not load worksheet: ${e.message}`);
  }
}

async function computeCommuteMatrix() {
  const doc = wsState.doc;
  if (!doc?.items?.length || !doc?.anchors?.length) return;
  const geoParks = doc.items.filter((p) => typeof p.lat === "number" && typeof p.lon === "number");
  if (!geoParks.length || geoParks.length + doc.anchors.length > 95) return;
  try {
    const res = await api("/api/route/matrix", {
      method: "POST",
      body: {
        origins: geoParks.map((p) => ({ lat: p.lat, lon: p.lon, label: p.name })),
        destinations: doc.anchors.map((a) => ({ lat: a.lat, lon: a.lon, label: a.short })),
      },
    });
    wsState.matrix = {
      source: res.source,
      cached: res.cached,
      rows: res.rows,
      parkIds: geoParks.map((p) => p.id),
      anchorIds: doc.anchors.map((a) => a.id),
    };
    if (wsState.open) {
      renderCommuteSection();
      updateAllCardCommutes();
      refreshPopWindows();
      if (wsState.tab === "compare") renderCompareTab();
    }
  } catch {}
}

function connectSSE(id) {
  closeSSE();
  wsState.syncStatus = "connecting";
  updateSyncPill();
  const src = new EventSource(`/api/worksheets/${encodeURIComponent(id)}/stream`);
  es = src;
  src.onopen = () => { wsState.syncStatus = "live"; updateSyncPill(); };
  src.onerror = () => { wsState.syncStatus = src.readyState === EventSource.CLOSED ? "error" : "connecting"; updateSyncPill(); };
  src.addEventListener("entry", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (!wsState.doc || msg.rev <= wsState.doc.rev) return;
      wsState.doc.rev = msg.rev;
      wsState.doc.updated_at = msg.updated_at;
      if (msg.item_id && msg.entry) {
        wsState.doc.entries[msg.item_id] = msg.entry;
        prependActivity(msg);
        syncCardFromRemote(msg.item_id);
        renderKPIs();
        renderFilterPills();
        renderCommuteSection();
        refreshPopWindows();
        if (wsState.tab === "compare") renderCompareTab();
        drawMapLayers();
        if (msg.actor && msg.actor !== wsState.actor) toast(`${msg.actor}: ${msg.summary || "updated worksheet"}`);
      }
    } catch {}
  });
  src.addEventListener("doc", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (!wsState.doc || msg.rev <= wsState.doc.rev) return;
      if (msg.document) {
        wsState.doc = msg.document;
        prependActivity(msg);
        renderMainBody();
        refreshPopWindows();
        drawMapLayers();
        computeCommuteMatrix();
        if (msg.actor && msg.actor !== wsState.actor) toast(`${msg.actor}: ${msg.summary || "updated worksheet"}`);
      }
    } catch {}
  });
}

function closeSSE() {
  if (es) { try { es.close(); } catch {} es = null; }
  wsState.syncStatus = "idle";
}

function prependActivity(msg) {
  if (!msg.summary) return;
  wsState.events = [
    { id: msg.rev, worksheet_id: msg.worksheet_id, rev: msg.rev, actor: msg.actor || "LAN User", summary: msg.summary, created_at: msg.updated_at || Date.now() },
    ...(wsState.events || []),
  ].slice(0, 40);
  if (wsState.showActivity) renderActivityDrawer();
  const pop = activeWins.get("pop:activity");
  if (pop) renderActivityDrawer(pop.body);
}

async function patchAnchor(anchorId, assigned) {
  const key = wsState.id;
  if (!key || !wsState.doc) return;
  const anchor = (wsState.doc.anchors || []).find((a) => a.id === anchorId);
  if (anchor) anchor.assigned = assigned;
  try {
    const res = await api(`/api/worksheets/${encodeURIComponent(key)}/anchors/${encodeURIComponent(anchorId)}`, {
      method: "PATCH",
      body: { assigned, actor: wsState.actor },
    });
    if (res.document) wsState.doc = res.document;
    prependActivity({
      worksheet_id: key,
      rev: wsState.doc?.rev,
      actor: wsState.actor,
      summary: res.summary,
      updated_at: wsState.doc?.updated_at,
    });
    updateSyncPill();
    renderCommuteSection();
    updateAllCardCommutes();
    refreshPopWindows();
    drawMapLayers();
    if (assigned) {
      const booked = primaryBookedItem();
      const target = (wsState.doc?.anchors || []).find((a) => a.id === anchorId) || anchor;
      if (booked && target && typeof booked.lat === "number") {
        showParkToHospitalRoute(booked, target);
      }
    }
  } catch (e) {
    toast(`Save failed: ${e.message}`);
  }
}

async function patchEntry(itemId, patch) {
  const key = wsState.id;
  if (wsState.doc) {
    const cur = { ...activeEntry(itemId), checks: { ...(activeEntry(itemId).checks || {}) } };
    if (patch.checks) Object.assign(cur.checks, patch.checks);
    for (const f of ["monthlyRate", "fullStayTotal", "electricPolicy", "extraFees", "deposit", "taxCardNote", "spokeWith", "siteType", "customNotes", "rating"]) {
      if (patch[f] !== undefined) cur[f] = patch[f];
    }
    if (patch.callLogAdd) {
      cur.callLog = [{ at: new Date().toISOString(), actor: wsState.actor, ...patch.callLogAdd }, ...(cur.callLog || [])].slice(0, 50);
    }
    cur.updatedAt = Date.now();
    cur.updatedBy = wsState.actor;
    wsState.doc.entries[itemId] = cur;
  }
  try {
    const res = await api(`/api/worksheets/${encodeURIComponent(key)}/entries/${encodeURIComponent(itemId)}`, {
      method: "PATCH",
      body: { ...patch, actor: wsState.actor },
    });
    if (wsState.doc && res.rev > wsState.doc.rev) {
      wsState.doc.rev = res.rev;
      wsState.doc.updated_at = res.updated_at;
    }
    if (res.entry && wsState.doc) wsState.doc.entries[itemId] = res.entry;
    prependActivity({ worksheet_id: key, rev: res.rev, actor: wsState.actor, summary: res.summary, updated_at: res.updated_at });
    updateSyncPill();
    return res;
  } catch (e) {
    toast(`Save failed: ${e.message}`);
    throw e;
  }
}

function scheduleFieldPatch(itemId, field, value) {
  const k = `${itemId}:${field}`;
  if (pendingSaves.has(k)) clearTimeout(pendingSaves.get(k).t);
  const commit = () => { pendingSaves.delete(k); patchEntry(itemId, { [field]: value }); };
  pendingSaves.set(k, { commit, t: setTimeout(commit, 420) });
}

function flushFieldPatch(itemId, field) {
  const k = `${itemId}:${field}`;
  if (pendingSaves.has(k)) {
    const p = pendingSaves.get(k);
    clearTimeout(p.t);
    p.commit();
  }
}

// ---------- MapLibre Map Integration ----------

function drawMapLayers(map = ctx.map) {
  if (!map || (!map.isStyleLoaded?.() && !map.getStyle())) return;
  const doc = wsState.doc;
  const show = wsState.open && doc;

  const parkFeats = [], anchorFeats = [], ringFeats = [], routeFeats = [];

  if (show) {
    for (const p of doc.items || []) {
      if (typeof p.lat !== "number" || typeof p.lon !== "number") continue;
      const e = activeEntry(p.id);
      const st = primaryStatus(e.checks);
      let kind = "neutral";
      if (e.checks?.booked || e.checks?.availConfirmed || p.openOnline) kind = "ok";
      else if (e.checks?.shortlisted || e.checks?.spokeToPerson || e.checks?.callbackReceived) kind = "accent";
      else if (e.checks?.ruledOut || e.checks?.noAvailability) kind = "danger";
      else if (e.checks?.leftVoicemail || e.checks?.awaitingQuote || p.verifyKids) kind = "warn";
      parkFeats.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [p.lon, p.lat] },
        properties: { id: p.id, priority: String(p.priority || "?"), name: p.name, kind, stayed: p.stayedBefore ? 1 : 0, booked: e.checks?.booked ? 1 : 0, status: st.label },
      });
    }

    for (const h of doc.anchors || []) {
      const selected = wsState.selectedHospital === h.id || (wsState.selectedHospital === "all-core" && h.core);
      const lbl = h.assigned ? `ASSIGNED: ${h.short || h.name}` : (h.short || h.name);
      anchorFeats.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [h.lon, h.lat] },
        properties: { id: h.id, name: lbl, core: h.core ? 1 : 0, assigned: h.assigned ? 1 : 0, selected: selected ? 1 : 0 },
      });
    }

    if (wsState.showRings && doc.anchors?.length) {
      let cLat = 0, cLon = 0;
      const booked = primaryBookedItem();
      if (wsState.selectedHospital === "all-core" && booked && typeof booked.lat === "number" && typeof booked.lon === "number") {
        cLat = booked.lat; cLon = booked.lon;
      } else if (wsState.selectedHospital === "all-core") {
        const cores = doc.anchors.filter((a) => a.core);
        const list = cores.length ? cores : doc.anchors;
        list.forEach((a) => { cLat += a.lat; cLon += a.lon; });
        cLat /= list.length; cLon /= list.length;
      } else {
        const a = doc.anchors.find((x) => x.id === wsState.selectedHospital) || doc.anchors[0];
        cLat = a.lat; cLon = a.lon;
      }
      for (const miles of [10, 20]) {
        ringFeats.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [circle([cLon, cLat], miles * 1609.344, 64)] }, properties: { label: `${miles} mi` } });
      }
    }

    if (wsState.activeRoute?.route?.geometry) {
      routeFeats.push({ type: "Feature", geometry: wsState.activeRoute.route.geometry, properties: { label: `${wsState.activeRoute.parkName} -> ${wsState.activeRoute.hospName}` } });
    }
  }

  const upsert = (id, feats) => {
    const fc = { type: "FeatureCollection", features: feats };
    const src = map.getSource(id);
    if (src) src.setData(fc);
    else map.addSource(id, { type: "geojson", data: fc });
    return src;
  };
  const beforeId = map.getLayer("a-tools") ? "a-tools" : undefined;

  if (!upsert("a-ws-rings", ringFeats)) {
    map.addLayer({ id: "a-ws-rings-line", type: "line", source: "a-ws-rings", paint: { "line-color": "#38bdf8", "line-width": 1.6, "line-dasharray": [3, 3], "line-opacity": 0.65 } }, beforeId);
  }
  if (!upsert("a-ws-route", routeFeats)) {
    map.addLayer({ id: "a-ws-route-casing", type: "line", source: "a-ws-route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#0b1220", "line-width": 7, "line-opacity": 0.85 } }, beforeId);
    map.addLayer({ id: "a-ws-route-line", type: "line", source: "a-ws-route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#38bdf8", "line-width": 4 } }, beforeId);
  }
  if (!upsert("a-ws-anchors", anchorFeats)) {
    map.addLayer({ id: "a-ws-anchor-assigned", type: "circle", source: "a-ws-anchors", filter: ["==", ["get", "assigned"], 1], paint: { "circle-radius": 15, "circle-color": "transparent", "circle-stroke-color": "#10b981", "circle-stroke-width": 3 } }, beforeId);
    map.addLayer({ id: "a-ws-anchor-pts", type: "circle", source: "a-ws-anchors", paint: { "circle-radius": ["case", ["==", ["get", "assigned"], 1], 10.5, ["==", ["get", "selected"], 1], 8.5, 6.5], "circle-color": ["case", ["==", ["get", "assigned"], 1], "#10b981", ["==", ["get", "core"], 1], "#dc2626", "#d97706"], "circle-stroke-color": "#ffffff", "circle-stroke-width": ["case", ["==", ["get", "assigned"], 1], 2.5, ["==", ["get", "selected"], 1], 2.5, 1.5] } }, beforeId);
    map.addLayer({ id: "a-ws-anchor-lbls", type: "symbol", source: "a-ws-anchors", layout: { "text-field": ["get", "name"], "text-size": 11, "text-offset": [0, 1.35], "text-anchor": "top", "text-optional": true }, paint: { "text-color": "#fef2f2", "text-halo-color": ["case", ["==", ["get", "assigned"], 1], "#064e3b", "#7f1d1d"], "text-halo-width": 1.8 } }, beforeId);
  }
  if (!upsert("a-ws-parks", parkFeats)) {
    map.addLayer({ id: "a-ws-park-booked", type: "circle", source: "a-ws-parks", filter: ["==", ["get", "booked"], 1], paint: { "circle-radius": 17, "circle-color": "transparent", "circle-stroke-color": "#10b981", "circle-stroke-width": 3 } }, beforeId);
    map.addLayer({ id: "a-ws-park-stayed", type: "circle", source: "a-ws-parks", filter: ["==", ["get", "stayed"], 1], paint: { "circle-radius": 16, "circle-color": "transparent", "circle-stroke-color": "#f59e0b", "circle-stroke-width": 2.5 } }, beforeId);
    map.addLayer({ id: "a-ws-park-pts", type: "circle", source: "a-ws-parks", paint: { "circle-radius": 11.5, "circle-color": ["match", ["get", "kind"], "ok", "#16a34a", "accent", "#2563eb", "warn", "#d97706", "danger", "#64748b", "#1e293b"], "circle-stroke-color": "#ffffff", "circle-stroke-width": 2 } }, beforeId);
    map.addLayer({ id: "a-ws-park-nums", type: "symbol", source: "a-ws-parks", layout: { "text-field": ["get", "priority"], "text-size": 11, "text-allow-overlap": true }, paint: { "text-color": "#ffffff" } }, beforeId);
    map.addLayer({ id: "a-ws-park-names", type: "symbol", source: "a-ws-parks", minzoom: 10.6, layout: { "text-field": ["get", "name"], "text-size": 11, "text-offset": [0, 1.45], "text-anchor": "top", "text-optional": true }, paint: { "text-color": "#f8fafc", "text-halo-color": "#0f172a", "text-halo-width": 1.6 } }, beforeId);
  }
}

function fitWorksheetBounds() {
  const map = ctx.map, doc = wsState.doc;
  if (!map || !doc) return;
  const pts = [];
  for (const p of doc.items || []) if (typeof p.lat === "number" && typeof p.lon === "number") pts.push([p.lon, p.lat]);
  for (const h of doc.anchors || []) pts.push([h.lon, h.lat]);
  if (!pts.length) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
  const mainW = activeWins.get("main");
  const padRight = !isPhone() && mainW && !mainW.minimized && mainW.mode === "dock-right" ? mainW.w + 20 : 36;
  const padLeft = !isPhone() && mainW && !mainW.minimized && mainW.mode === "dock-left" ? mainW.w + 20 : 72;
  try {
    map.fitBounds([[minX, minY], [maxX, maxY]], {
      padding: { top: 68, bottom: 48, left: Math.min(padLeft, window.innerWidth - 120), right: Math.min(padRight, window.innerWidth - 120) },
      maxZoom: 13,
      duration: 600,
    });
  } catch {}
}

async function showParkToHospitalRoute(park, anchor, { drive3d = false } = {}) {
  if (!park || !anchor || typeof park.lat !== "number" || typeof park.lon !== "number") {
    toast("Coordinates required for routing.");
    return;
  }
  const key = `${park.id}|${anchor.id}`;
  let rt = wsState.routeCache.get(key);
  if (!rt) {
    try {
      const res = await api(`/api/route?from=${park.lat},${park.lon}&to=${anchor.lat},${anchor.lon}&preference=fastest`);
      rt = res.routes?.[0] || null;
      if (rt) wsState.routeCache.set(key, rt);
    } catch (e) {
      toast(`Route lookup failed: ${e.message}`);
      return;
    }
  }
  if (!rt) { toast("No road route returned by router."); return; }
  wsState.activeRoute = { itemId: park.id, anchorId: anchor.id, parkName: park.name, hospName: anchor.short || anchor.name, route: rt };
  drawMapLayers();
  updateAllCardCommutes();
  renderRouteBanner();
  const mainW = activeWins.get("main");
  if (drive3d) {
    if (mainW && mainW.mode === "maximized") toggleMinimize(mainW, true);
    startDriveSimulation(rt, park.name, anchor.name);
    return;
  }
  if (rt.geometry?.coordinates?.length && ctx.map) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of rt.geometry.coordinates) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
    const padRight = !isPhone() && mainW && !mainW.minimized && mainW.mode === "dock-right" ? mainW.w + 20 : 36;
    ctx.map.fitBounds([[minX, minY], [maxX, maxY]], {
      padding: { top: 72, bottom: 60, left: 72, right: Math.min(padRight, window.innerWidth - 120) },
      maxZoom: 14,
      duration: 500,
    });
  }
}

function targetHospitalForPark(park) {
  const anchors = wsState.doc?.anchors || [];
  if (!anchors.length) return null;
  if (wsState.selectedHospital && wsState.selectedHospital !== "all-core") {
    return anchors.find((a) => a.id === wsState.selectedHospital) || anchors[0];
  }
  const m = parkHospitalMetric(park, "all-core");
  return m?.nearest?.hospital || anchors[0];
}

// ---------- Main Window UI ----------

function updateSyncPill() {
  const pill = activeWins.get("main")?.el?.querySelector("[data-ws-sync]");
  if (!pill) return;
  const st = wsState.syncStatus;
  pill.dataset.state = st;
  const rev = wsState.doc?.rev ? ` | r${wsState.doc.rev}` : "";
  pill.textContent = st === "live" ? `Live LAN Sync${rev}` : st === "connecting" ? "Connecting..." : st === "error" ? "Sync Offline" : "Ready";
}

function renderMainShell() {
  if (!wsState.open) return;
  ensureGhostAndTaskbar();

  let mainW = activeWins.get("main");
  if (!mainW) {
    const g = getWinGeom("main");
    const node = el("section#wsWorkspace.ws-win.ws-shell");
    mainW = { id: "main", title: "Worksheets", el: node, body: null, mode: g.mode, prevMode: g.prevMode, x: g.x, y: g.y, w: g.w, h: g.h, minimized: false, z: ++topZ };
    document.body.append(node);
    activeWins.set("main", mainW);
  }
  document.body.classList.add("ws-open");
  document.body.dataset.wsLayout = mainW.mode;

  if (wsState.loading) {
    mainW.el.innerHTML = `
      ${resizerHTML()}
      <div class="ws-win-bar">
        <div class="ws-win-title"><strong>Loading worksheet...</strong></div>
        <div class="ws-win-right">${windowBarControlsHTML(mainW)}</div>
      </div>
      <div class="ws-body" id="wsBody"><div class="ws-empty">Loading from Atlas server...</div></div>
    `;
    mainW.body = mainW.el.querySelector("#wsBody");
    applyWinGeometry(mainW);
    attachWindowChrome(mainW);
    bringToFront(mainW);
    return;
  }

  // Clean empty state when server has 0 bundled worksheets
  if (!wsState.doc) {
    mainW.title = "Shared Worksheets";
    mainW.el.innerHTML = `
      ${resizerHTML()}
      <div class="ws-win-bar">
        <div class="ws-win-title"><strong>Shared Atlas Worksheets</strong></div>
        <div class="ws-win-right">${windowBarControlsHTML(mainW)}</div>
      </div>
      <div class="ws-body" id="wsBody"></div>
    `;
    mainW.body = mainW.el.querySelector("#wsBody");
    applyWinGeometry(mainW);
    attachWindowChrome(mainW);
    bringToFront(mainW);
    mainW.body.innerHTML = `
      <div class="ws-box ws-tint-accent">
        <div class="ws-sec-head"><strong>No Shared Worksheets Yet</strong></div>
        <p class="muted" style="margin:0 0 10px;">Create a collaborative call tracker or location checklist to share live across your LAN (no login required on trusted LAN), or import an existing tracker JSON file.</p>
      </div>
    `;
    renderNewWsDrawer(mainW.body, true);
    renderImportDrawer(mainW.body, true);
    return;
  }

  const doc = wsState.doc;
  mainW.title = doc.title;
  const shareUrl = `${location.origin}/w/${encodeURIComponent(doc.id)}`;
  const actors = knownActors();

  mainW.el.innerHTML = `
    ${resizerHTML()}
    <header class="ws-head">
      <div class="ws-win-bar">
        <div class="ws-win-title">
          <h2>${esc(doc.title)}</h2>
          <span class="ws-sync-pill" data-ws-sync data-state="${esc(wsState.syncStatus)}">Live LAN Sync</span>
        </div>
        <div class="ws-win-right">
          <div class="ws-actor-box" title="Name attached to your edits and call logs">
            <span class="muted">As:</span>
            <input type="text" class="ws-actor-in" value="${esc(wsState.actor)}" placeholder="Your name" maxlength="32" />
            ${actors.filter((a) => a !== wsState.actor).slice(0, 2).map((a) => `<button type="button" class="ws-actor-chip" data-pick-actor="${esc(a)}">${esc(a)}</button>`).join("")}
          </div>
          ${windowBarControlsHTML(mainW)}
        </div>
      </div>

      <div class="ws-sub-row">
        <span class="ws-sub">${esc(doc.subtitle || "")} | LAN share: <code>${esc(shareUrl)}</code></span>
        <button type="button" class="btn small" data-ws-copy-link title="Copy LAN share URL">${icon("share")} Share URL</button>
      </div>

      <div class="ws-toolbar">
        <div class="ws-tabs" role="tablist">
          <button type="button" class="ws-tab" data-ws-tab="calls" aria-selected="${wsState.tab === "calls"}">Call List (${doc.items.length})</button>
          <button type="button" class="ws-tab" data-ws-tab="compare" aria-selected="${wsState.tab === "compare"}">Compare <span class="ws-pop-ico" data-pop-btn="compare" title="Pop out Compare window">^</span></button>
          <button type="button" class="ws-tab ws-tab-danger" data-ws-tab="restricted" aria-selected="${wsState.tab === "restricted"}">Excluded (${doc.restricted.length}) <span class="ws-pop-ico" data-pop-btn="restricted" title="Pop out Excluded list window">^</span></button>
        </div>
        <div class="ws-tool-btns">
          <select class="ws-select" data-ws-switcher title="Switch worksheet">
            ${(wsState.list.length ? wsState.list : [{ id: doc.id, title: doc.title }]).map((w) =>
              `<option value="${esc(w.id)}" ${w.id === doc.id ? "selected" : ""}>${esc(w.title)}</option>`
            ).join("")}
          </select>
          <button type="button" class="btn small" data-ws-act="add-park">+ Add Site</button>
          <button type="button" class="btn small" data-ws-act="activity">Activity (${wsState.events.length})</button>
          <button type="button" class="btn small" data-pop-act title="Pop out Activity window">Pop</button>
          <button type="button" class="btn small" data-ws-act="new-ws">+ New Sheet</button>
          <button type="button" class="btn small" data-ws-act="copy-md">Copy MD</button>
          <button type="button" class="btn small" data-ws-act="export">Export</button>
          <button type="button" class="btn small" data-ws-act="import">Import</button>
          <button type="button" class="btn small ws-btn-danger" data-ws-act="reset">Reset</button>
        </div>
      </div>

      <div class="ws-route-bar" id="wsRouteBar" hidden></div>
    </header>

    <div class="ws-body" id="wsBody"></div>
  `;

  mainW.body = mainW.el.querySelector("#wsBody");
  applyWinGeometry(mainW);
  attachWindowChrome(mainW);
  bringToFront(mainW);
  updateSyncPill();

  mainW.el.querySelector("[data-ws-copy-link]").onclick = async () => {
    const ok = await copyText(shareUrl);
    toast(ok ? `Copied ${shareUrl}` : `Share URL: ${shareUrl}`);
  };
  const actorIn = mainW.el.querySelector(".ws-actor-in");
  actorIn.onchange = () => {
    const v = actorIn.value.trim() || "Collaborator";
    wsState.actor = v;
    localStorage.setItem(ACTOR_KEY, v);
    toast(`Editing as ${v}.`);
  };
  mainW.el.querySelectorAll("[data-pick-actor]").forEach((b) => {
    b.onclick = () => {
      wsState.actor = b.dataset.pickActor;
      localStorage.setItem(ACTOR_KEY, wsState.actor);
      actorIn.value = wsState.actor;
      toast(`Switched identity to ${wsState.actor}.`);
    };
  });
  mainW.el.querySelectorAll("[data-ws-tab]").forEach((b) => {
    b.onclick = (ev) => {
      if (ev.target.closest("[data-pop-btn]")) return;
      wsState.tab = b.dataset.wsTab;
      mainW.el.querySelectorAll("[data-ws-tab]").forEach((x) => x.setAttribute("aria-selected", x.dataset.wsTab === wsState.tab ? "true" : "false"));
      renderMainBody();
    };
  });
  mainW.el.querySelector('[data-pop-btn="compare"]')?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openPopWindow("pop:compare", "Side-by-Side Compare", (b) => renderCompareTab(b));
  });
  mainW.el.querySelector('[data-pop-btn="restricted"]')?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openPopWindow("pop:restricted", `Excluded / Restricted (${doc.restricted.length})`, (b) => renderRestrictedTab(b));
  });
  mainW.el.querySelector("[data-pop-act]")?.addEventListener("click", () => {
    openPopWindow("pop:activity", "Live LAN Activity", (b) => renderActivityDrawer(b, true));
  });
  mainW.el.querySelector("[data-ws-switcher]").onchange = (e) => fetchWorksheet(e.target.value);

  const actMap = {
    "add-park": () => { wsState.showAddPark = !wsState.showAddPark; renderMainBody(); },
    "activity": () => { wsState.showActivity = !wsState.showActivity; renderMainBody(); },
    "new-ws": () => { wsState.showNewWs = !wsState.showNewWs; renderMainBody(); },
    "copy-md": copyMarkdownSummary,
    "export": exportJSON,
    "import": () => { wsState.showImport = !wsState.showImport; renderMainBody(); },
    "reset": resetWorksheet,
  };
  mainW.el.querySelectorAll("[data-ws-act]").forEach((b) => { b.onclick = actMap[b.dataset.wsAct]; });

  renderRouteBanner();
  renderMainBody();
}

function renderRouteBanner() {
  const bar = activeWins.get("main")?.el?.querySelector("#wsRouteBar");
  if (!bar) return;
  const ar = wsState.activeRoute;
  if (!ar) { bar.hidden = true; bar.innerHTML = ""; return; }
  const mi = Math.round((ar.route.distance_m / 1609.344) * 10) / 10;
  const mins = Math.round(ar.route.duration_s / 60);
  bar.hidden = false;
  bar.innerHTML = `
    <span class="ws-route-info">
      <strong>Route:</strong> ${esc(ar.parkName)} &rarr; ${esc(ar.hospName)}
      <span class="ws-mono">${mi} mi (~${mins} min OSRM)</span>
      ${ar.route.summary ? `<span class="muted">via ${esc(ar.route.summary)}</span>` : ""}
    </span>
    <span class="ws-route-btns">
      <button type="button" class="btn small primary" data-ws-rb="drive">3D Drive</button>
      <button type="button" class="btn small" data-ws-rb="clear">Clear Route</button>
    </span>
  `;
  bar.querySelector('[data-ws-rb="drive"]').onclick = () => {
    const mainW = activeWins.get("main");
    if (mainW && mainW.mode === "maximized") toggleMinimize(mainW, true);
    startDriveSimulation(ar.route, ar.parkName, ar.hospName);
  };
  bar.querySelector('[data-ws-rb="clear"]').onclick = () => {
    wsState.activeRoute = null;
    drawMapLayers();
    renderRouteBanner();
  };
}

function renderMainBody() {
  const body = activeWins.get("main")?.body;
  if (!body || !wsState.doc) return;
  body.innerHTML = "";

  if (wsState.showActivity) {
    const actBox = el("div.ws-drawer");
    body.append(actBox);
    renderActivityDrawer(actBox, false);
  }
  if (wsState.showNewWs) renderNewWsDrawer(body, false);
  if (wsState.showImport) renderImportDrawer(body, false);
  if (wsState.showAddPark) renderAddParkDrawer(body);

  if (wsState.tab === "calls") {
    const kpiHost = el("div.ws-kpis");
    body.append(kpiHost);
    renderKPIs(kpiHost);

    body.append(buildChecklistSection());
    const commHost = el("div.ws-sec");
    body.append(commHost);
    renderCommuteSection(commHost);

    body.append(buildFilterSection());
    const listHost = el("div.ws-parks");
    body.append(listHost);
    renderParks(listHost);
  } else if (wsState.tab === "compare") {
    const cmpHost = el("div.ws-sec");
    body.append(cmpHost);
    renderCompareTab(cmpHost);
  } else if (wsState.tab === "restricted") {
    const resHost = el("div.ws-sec");
    body.append(resHost);
    renderRestrictedTab(resHost);
  }
}

function renderActivityDrawer(target, isPop) {
  const host = target || activeWins.get("main")?.el?.querySelector(".ws-activity-host");
  if (!host) return;
  const evs = wsState.events || [];
  host.innerHTML = `
    <div class="ws-sec-head">
      <strong>Recent LAN Activity</strong>
      ${isPop ? "" : `<button type="button" class="btn small" data-ws-close-act>Close</button>`}
    </div>
    <div class="ws-act-list">
      ${evs.length ? evs.map((ev) => `
        <div class="ws-act-row">
          <span class="ws-actor-tag">${esc(ev.actor || "LAN")}</span>
          <span class="ws-act-msg">${esc(ev.summary)}</span>
          <span class="muted ws-mono">r${ev.rev} | ${agoShort(ev.created_at)}</span>
        </div>
      `).join("") : `<div class="muted">No edits recorded yet.</div>`}
    </div>
  `;
  host.classList.add("ws-activity-host");
  host.querySelector("[data-ws-close-act]")?.addEventListener("click", () => { wsState.showActivity = false; renderMainBody(); });
}

function renderNewWsDrawer(body, standalone) {
  const d = el("div.ws-drawer");
  d.innerHTML = `
    <div class="ws-sec-head"><strong>Create Shared Worksheet</strong>${standalone ? "" : `<button type="button" class="btn small" data-c>Cancel</button>`}</div>
    <form class="ws-form-grid">
      <label><span>Title *</span><input name="title" required type="text" placeholder="e.g. Site / Park Search" /></label>
      <label><span>Subtitle</span><input name="subtitle" type="text" placeholder="Dates, constraints, requirements..." /></label>
      <label><span>Template</span><select name="kind"><option value="call-tracker">Call Tracker Checklist</option><option value="location-checklist">Location Checklist (Basic)</option></select></label>
      <div class="ws-form-actions"><button type="submit" class="btn primary small">Create &amp; Share on LAN</button></div>
    </form>
  `;
  d.querySelector("[data-c]")?.addEventListener("click", () => { wsState.showNewWs = false; renderMainBody(); });
  d.querySelector("form").onsubmit = async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      const created = await api("/api/worksheets", {
        method: "POST",
        headers: { "X-Atlas-Actor": wsState.actor },
        body: { title: fd.get("title"), subtitle: fd.get("subtitle"), kind: fd.get("kind"), public_lan: true },
      });
      wsState.showNewWs = false;
      toast(`Created "${created.title}".`);
      fetchWorksheet(created.id);
    } catch (e) { toast(`Create failed: ${e.message}`); }
  };
  body.append(d);
}

function renderImportDrawer(body, standalone) {
  const d = el("div.ws-drawer");
  d.innerHTML = `
    <div class="ws-sec-head"><strong>Import Worksheet JSON</strong>${standalone ? "" : `<button type="button" class="btn small" data-c>Close</button>`}</div>
    <div class="row" style="gap:8px;margin-bottom:8px;">
      <input type="file" accept=".json,application/json" class="ws-file-in" />
    </div>
    <textarea rows="4" class="ws-import-ta" placeholder="Paste exported JSON here..."></textarea>
    <div class="ws-form-actions"><button type="button" class="btn primary small" data-apply>Load Shared Worksheet</button></div>
  `;
  const ta = d.querySelector(".ws-import-ta");
  d.querySelector("[data-c]")?.addEventListener("click", () => { wsState.showImport = false; renderMainBody(); });
  d.querySelector(".ws-file-in").onchange = (ev) => {
    const f = ev.target.files?.[0];
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => { ta.value = String(rd.result || ""); };
    rd.readAsText(f);
  };
  d.querySelector("[data-apply]").onclick = async () => {
    try {
      const parsed = JSON.parse(ta.value.trim());
      if (!wsState.id) {
        const created = await api("/api/worksheets", {
          method: "POST",
          headers: { "X-Atlas-Actor": wsState.actor },
          body: { title: parsed.title || "Imported Worksheet", subtitle: parsed.subtitle || "", public_lan: true },
        });
        wsState.id = created.id;
      }
      const res = await api(`/api/worksheets/${encodeURIComponent(wsState.id)}`, {
        method: "PUT",
        headers: { "X-Atlas-Actor": wsState.actor },
        body: parsed,
      });
      wsState.doc = res.document;
      wsState.showImport = false;
      toast(`Imported JSON into ${wsState.doc.title}.`);
      fetchWorksheet(wsState.id);
    } catch (e) { toast(`Import failed: ${e.message}`); }
  };
  body.append(d);
}

function renderAddParkDrawer(body) {
  const c = ctx.map ? ctx.map.getCenter() : { lat: 39.83, lng: -98.58 };
  const d = el("div.ws-drawer");
  d.innerHTML = `
    <div class="ws-sec-head">
      <strong>Add Custom Location / Site (Search Atlas or Pick Pin on Map)</strong>
      <button type="button" class="btn small" data-c>Cancel</button>
    </div>
    <div class="ws-search-bar">
      <input type="text" class="ws-place-search" placeholder="Search address or place in Atlas..." />
      <button type="button" class="btn small ${wsState.pickMapMode ? "primary" : ""}" data-pick-pin>${wsState.pickMapMode ? "Click Map Now..." : "Pick Pin on Map"}</button>
    </div>
    <div class="ws-search-hits" hidden></div>
    <form class="ws-form-grid">
      <label><span>Name *</span><input name="name" required type="text" placeholder="Site name" /></label>
      <label><span>Area / Notes</span><input name="area" type="text" placeholder="Neighborhood / corridor" /></label>
      <label><span>Phone</span><input name="phone" type="text" placeholder="Phone number" /></label>
      <label><span>Address</span><input name="address" type="text" placeholder="Street, City, State" value="${esc(wsState.pickedCoord?.address || "")}" /></label>
      <label><span>Latitude</span><input name="lat" type="number" step="0.00001" placeholder="${c.lat.toFixed(4)}" value="${wsState.pickedCoord ? wsState.pickedCoord.lat.toFixed(5) : ""}" /></label>
      <label><span>Longitude</span><input name="lon" type="number" step="0.00001" placeholder="${c.lng.toFixed(4)}" value="${wsState.pickedCoord ? wsState.pickedCoord.lon.toFixed(5) : ""}" /></label>
      <label><span>Website / URL</span><input name="url" type="url" placeholder="https://..." /></label>
      <label><span>Est. Baseline Price</span><input name="defaultPrice" type="text" placeholder="e.g. $1,200/mo" /></label>
      <label><span>Pool</span><input name="pool" type="text" placeholder="Yes / No" /></label>
      <label><span>Hot Tub</span><input name="hotTub" type="text" placeholder="Yes / No" /></label>
      <label><span>Laundry</span><input name="laundry" type="text" placeholder="Yes / No" /></label>
      <label><span>Dog Park</span><input name="dogPark" type="text" placeholder="Yes / No" /></label>
      <label class="ws-col-span"><span>Initial Notes / Rules</span><input name="notes" type="text" placeholder="Notes for calling..." /></label>
      <div class="ws-form-actions ws-col-span"><button type="submit" class="btn primary small">Save Shared Card</button></div>
    </form>
  `;
  const form = d.querySelector("form");
  const hitsBox = d.querySelector(".ws-search-hits");
  const searchIn = d.querySelector(".ws-place-search");

  searchIn.oninput = debounce(async () => {
    const q = searchIn.value.trim();
    if (q.length < 3) { hitsBox.hidden = true; hitsBox.innerHTML = ""; return; }
    try {
      const center = ctx.map ? ctx.map.getCenter() : c;
      const r = await api(`/api/search?q=${encodeURIComponent(q)}&lat=${center.lat.toFixed(4)}&lon=${center.lng.toFixed(4)}`);
      const rows = [
        ...(r.addresses || []).map((a) => ({ name: a.name || a.label, address: a.label, lat: a.lat, lon: a.lon })),
        ...(r.places || []).map((p) => ({ name: p.name, address: `${p.name}, ${p.state || ""}`, lat: p.lat, lon: p.lon })),
      ].slice(0, 6);
      if (!rows.length) { hitsBox.hidden = true; return; }
      hitsBox.hidden = false;
      hitsBox.innerHTML = rows.map((x, idx) =>
        `<button type="button" class="ws-hit-btn" data-idx="${idx}"><strong>${esc(x.name)}</strong> <small class="muted">${esc(x.address)}</small></button>`
      ).join("");
      hitsBox.querySelectorAll("[data-idx]").forEach((b) => {
        b.onclick = () => {
          const item = rows[Number(b.dataset.idx)];
          if (!form.name.value) form.name.value = item.name;
          form.address.value = item.address;
          form.lat.value = Number(item.lat).toFixed(5);
          form.lon.value = Number(item.lon).toFixed(5);
          hitsBox.hidden = true;
          flyTo({ center: [item.lon, item.lat], zoom: 14 });
        };
      });
    } catch {}
  }, 300);

  d.querySelector("[data-pick-pin]").onclick = () => {
    wsState.pickMapMode = !wsState.pickMapMode;
    if (ctx.map) ctx.map.getCanvas().style.cursor = wsState.pickMapMode ? "crosshair" : "";
    const mainW = activeWins.get("main");
    if (wsState.pickMapMode && mainW && mainW.mode === "maximized") setWinMode(mainW, "dock-right");
    renderMainBody();
  };
  d.querySelector("[data-c]").onclick = () => {
    wsState.showAddPark = false;
    wsState.pickMapMode = false;
    if (ctx.map) ctx.map.getCanvas().style.cursor = "";
    renderMainBody();
  };
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const fd = new FormData(form);
    const lat = parseFloat(fd.get("lat"));
    const lon = parseFloat(fd.get("lon"));
    const hotTub = String(fd.get("hotTub") || "Unconfirmed").trim();
    try {
      const res = await api(`/api/worksheets/${encodeURIComponent(wsState.id)}/items`, {
        method: "POST",
        headers: { "X-Atlas-Actor": wsState.actor },
        body: {
          name: String(fd.get("name") || "").trim(),
          area: String(fd.get("area") || "Custom").trim(),
          phone: String(fd.get("phone") || "").trim(),
          address: String(fd.get("address") || "").trim(),
          lat: Number.isFinite(lat) ? lat : null,
          lon: Number.isFinite(lon) ? lon : null,
          url: String(fd.get("url") || "").trim(),
          defaultPrice: String(fd.get("defaultPrice") || "Call for quote").trim(),
          pool: String(fd.get("pool") || "Unconfirmed").trim(),
          hotTub,
          hasHotTub: hotTub.toLowerCase().startsWith("yes"),
          laundry: String(fd.get("laundry") || "Unconfirmed").trim(),
          dogPark: String(fd.get("dogPark") || "Unconfirmed").trim(),
          playground: "Unconfirmed",
          gym: "Unconfirmed",
          notes: String(fd.get("notes") || "").trim(),
        },
      });
      wsState.doc = res.document;
      if (res.item?.id) wsState.expanded.add(res.item.id);
      wsState.showAddPark = false;
      wsState.pickedCoord = null;
      toast(`Added ${res.item?.name} to shared sheet.`);
      renderMainBody();
      refreshPopWindows();
      drawMapLayers();
      computeCommuteMatrix();
    } catch (e) { toast(`Could not add site: ${e.message}`); }
  };
  body.append(d);
}

// ---------- KPIs, Checklist, Commute Ranking ----------

function renderKPIs(target) {
  const host = target || activeWins.get("main")?.el?.querySelector(".ws-kpis");
  const doc = wsState.doc;
  if (!host || !doc) return;
  const items = doc.items || [];
  let called = 0, awaiting = 0, spoke = 0, avail = 0, shortBooked = 0, lowest = null, lowestName = "";
  for (const p of items) {
    const e = activeEntry(p.id);
    const c = e.checks || {};
    if (hasCalled(c)) called++;
    if (c.leftVoicemail && !c.callbackReceived && !c.spokeToPerson) awaiting++;
    if (c.spokeToPerson || c.callbackReceived) spoke++;
    if (c.availConfirmed) avail++;
    if (c.shortlisted || c.booked) shortBooked++;
    const ps = priceSummary(e);
    if (ps.allIn !== null && !c.ruledOut && !c.noAvailability) {
      if (lowest === null || ps.allIn < lowest) { lowest = ps.allIn; lowestName = p.name; }
    }
  }
  const cards = [
    { label: "Total Sites", val: items.length, sub: "Active call list", tone: "neutral" },
    { label: "Called", val: called, sub: `${items.length - called} remaining`, tone: "accent" },
    { label: "Awaiting Callback", val: awaiting, sub: "Pending reply", tone: "warn" },
    { label: "Spoke to Person", val: spoke, sub: "Live contact", tone: "accent" },
    { label: "Confirmed Avail", val: avail, sub: doc.config?.stayLabel || "Confirmed", tone: "ok" },
    { label: "Shortlisted / Booked", val: shortBooked, sub: "Top picks", tone: "ok" },
    { label: "Lowest Total", val: lowest !== null ? money(lowest) : "--", sub: lowestName || "Enter quotes", tone: "accent" },
  ];
  host.innerHTML = cards.map((k) => `
    <div class="ws-kpi ws-tone-${k.tone}">
      <div class="ws-kpi-lbl">${esc(k.label)}</div>
      <div class="ws-kpi-val">${esc(k.val)}</div>
      <div class="ws-kpi-sub">${esc(k.sub)}</div>
    </div>
  `).join("");
}

function renderChecklistContent(host) {
  const cl = wsState.doc?.config?.checklist || { mentionUpFront: [], askEveryCall: [] };
  host.innerHTML = `
    <div class="ws-two-col">
      <div class="ws-box ws-tint-accent">
        <div class="ws-box-title">Things to Mention Up Front</div>
        <ul>${(cl.mentionUpFront || []).map((t) => `<li>${esc(t)}</li>`).join("") || `<li class="muted">No items configured.</li>`}</ul>
      </div>
      <div class="ws-box ws-tint-ok">
        <div class="ws-box-title">Short List to Ask on Every Call</div>
        <ul>${(cl.askEveryCall || []).map((t) => `<li>${esc(t)}</li>`).join("") || `<li class="muted">No items configured.</li>`}</ul>
      </div>
    </div>
  `;
}

function buildChecklistSection() {
  const sec = el("section.ws-sec.ws-collapse");
  sec.innerHTML = `
    <div class="ws-sec-toggle-bar">
      <button type="button" class="ws-sec-toggle-inline" data-cl-tog aria-expanded="${wsState.showChecklist}">
        <strong>Call Checklist: What to Mention &amp; Ask</strong>
        <span class="muted">${wsState.showChecklist ? "Hide" : "Show"}</span>
      </button>
      <button type="button" class="btn small" data-cl-pop title="Pop out Call Checklist into its own movable window">Pop Out</button>
    </div>
    <div class="ws-sec-body ws-cl-body" ${wsState.showChecklist ? "" : "hidden"}></div>
  `;
  renderChecklistContent(sec.querySelector(".ws-cl-body"));
  sec.querySelector("[data-cl-tog]").onclick = () => { wsState.showChecklist = !wsState.showChecklist; renderMainBody(); };
  sec.querySelector("[data-cl-pop]").onclick = () => openPopWindow("pop:checklist", "Call Checklist", renderChecklistContent);
  return sec;
}

function renderCommuteSection(target) {
  const host = target || activeWins.get("main")?.el?.querySelector(".ws-commute-host");
  const doc = wsState.doc;
  if (!host || !doc) return;
  host.classList.add("ws-commute-host");
  const anchors = doc.anchors || [];
  if (!anchors.length) { host.hidden = true; return; }

  const booked = primaryBookedItem();
  const assigned = assignedAnchors();
  const heading = doc.config?.anchorHeading || "Commute & Destinations";
  const srcTag = wsState.matrix?.source === "osrm" ? "OSRM Road" : "Est";
  const groups = Array.from(new Set(anchors.map((a) => a.group).filter(Boolean)));
  if (wsState.anchorGroup !== "all" && !groups.includes(wsState.anchorGroup)) wsState.anchorGroup = "all";

  const anchorRows = anchors
    .filter((a) => wsState.anchorGroup === "all" || a.group === wsState.anchorGroup)
    .map((a) => ({ anchor: a, m: booked ? pairCommute(booked, a) : null }))
    .sort((x, y) => {
      if (Boolean(x.anchor.assigned) !== Boolean(y.anchor.assigned)) return x.anchor.assigned ? -1 : 1;
      if (x.m && y.m) return x.m.driveMins - y.m.driveMins || x.m.roadMiles - y.m.roadMiles;
      return 0;
    });

  const pills = [{ id: "all-core", label: "Core Anchors (Avg)" }, ...anchors.map((a) => ({ id: a.id, label: a.assigned ? `* ${a.short}` : (a.core ? a.short : `${a.short} (Ext)`) }))];
  const ranked = (doc.items || [])
    .map((p) => ({ park: p, m: parkHospitalMetric(p, wsState.selectedHospital) }))
    .filter((r) => r.m !== null)
    .sort((a, b) => a.m.sortKey - b.m.sortKey);

  const selHosp = wsState.selectedHospital === "all-core" ? null : anchors.find((a) => a.id === wsState.selectedHospital);
  const showRank = wsState.showParkRank || !booked;

  host.innerHTML = `
    <div class="ws-sec-toggle-bar">
      <button type="button" class="ws-sec-toggle-inline" data-c-toggle aria-expanded="${wsState.showCommute}">
        <strong>${esc(heading)} (${anchors.length} | ${srcTag})</strong>
        <span class="muted">${wsState.showCommute ? "Hide" : "Show"}</span>
      </button>
      <div class="ws-commute-tools">
        <label class="ws-inline-cb"><input type="checkbox" data-c-rings ${wsState.showRings ? "checked" : ""} /> 10/20 mi rings${booked ? ` (from ${esc(booked.name)})` : ""}</label>
        <button type="button" class="btn small" data-c-fit>Fit Map</button>
        <button type="button" class="btn small" data-c-pop title="Pop out Destinations / Commute window">Pop Out</button>
      </div>
    </div>
    <div class="ws-sec-body" ${wsState.showCommute ? "" : "hidden"}>
      ${assigned.length ? `
        <div class="ws-assigned-banner">
          <strong>Assigned Hospital / Destination${assigned.length > 1 ? "s" : ""}</strong>
          ${assigned.map((a) => {
            const m = booked ? pairCommute(booked, a) : null;
            return `
              <div class="ws-assigned-row">
                <div>
                  <strong>${esc(a.name)}</strong>
                  ${a.group ? `<span class="ws-badge ws-b-ok">${esc(a.group)}</span>` : ""}
                  <div class="ws-anchor-sub">${esc(a.address)}${a.phone ? ` | <a href="${telHref(a.phone)}">${esc(a.phone)}</a>` : ""}</div>
                  ${m ? `<div class="ws-mono" style="font-size:11.5px;margin-top:2px;">From ${esc(booked.name)}: <strong>${m.roadMiles} mi (~${m.driveMins} min${m.estimated ? " est" : " road"})</strong></div>` : ""}
                </div>
                <div class="ws-rank-btns">
                  ${booked ? `<button type="button" class="btn small primary" data-a-route="${esc(a.id)}">Map Route</button><button type="button" class="btn small" data-a-drive="${esc(a.id)}">3D Drive</button>` : ""}
                  <button type="button" class="btn small" data-a-fly="${esc(a.id)}">Fly</button>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      ` : ""}

      ${groups.length ? `
        <div class="ws-pills" style="margin-top:8px;">
          <button type="button" class="chip small" data-ag="all" aria-pressed="${wsState.anchorGroup === "all"}">All (${anchors.length})</button>
          ${groups.map((g) => {
            const cnt = anchors.filter((a) => a.group === g).length;
            return `<button type="button" class="chip small" data-ag="${esc(g)}" aria-pressed="${wsState.anchorGroup === g}">${esc(g)} (${cnt})</button>`;
          }).join("")}
        </div>
      ` : ""}

      <div class="ws-anchor-list">
        ${anchorRows.map(({ anchor: a, m }) => `
          <div class="ws-anchor-row ${a.assigned ? "assigned" : ""}">
            <div class="ws-anchor-main">
              <div class="ws-anchor-top">
                <label class="ws-anchor-cb" title="Check when this hospital assignment is confirmed">
                  <input type="checkbox" data-anchor-assign="${esc(a.id)}" ${a.assigned ? "checked" : ""} />
                  <span>Assigned</span>
                </label>
                <strong>${esc(a.name)}</strong>
                ${a.group ? `<span class="ws-badge ws-b-muted">${esc(a.group)}</span>` : ""}
                ${m ? `<span class="ws-badge ws-b-accent ws-mono">${m.roadMiles} mi / ${m.driveMins}m${m.estimated ? " est" : ""}</span>` : ""}
              </div>
              <div class="ws-anchor-sub">
                ${esc(a.address)}${a.phone ? ` | <a href="${telHref(a.phone)}">${esc(a.phone)}</a>` : ""}
              </div>
            </div>
            <div class="ws-rank-btns">
              ${booked ? `<button type="button" class="btn small" data-a-route="${esc(a.id)}">Route</button><button type="button" class="btn small" data-a-drive="${esc(a.id)}">3D Drive</button>` : ""}
              <button type="button" class="btn small" data-a-fly="${esc(a.id)}">Map</button>
            </div>
          </div>
        `).join("")}
      </div>

      <div class="ws-sub-toggle">
        <button type="button" class="btn small" data-c-rank-tog>
          ${showRank ? "Hide Site Commute Ranking" : `Show All-Site Commute Ranking (${ranked.length})`}
        </button>
        ${selHosp ? `<span class="ws-hosp-meta">${esc(selHosp.name)} | ${esc(selHosp.address)}</span>` : ""}
      </div>

      <div ${showRank ? "" : "hidden"}>
        <div class="ws-pills" style="margin-top:6px;">
          ${pills.map((pl) => `<button type="button" class="chip small" data-hosp="${esc(pl.id)}" aria-pressed="${wsState.selectedHospital === pl.id}">${esc(pl.label)}</button>`).join("")}
        </div>
        <div class="ws-rank-list">
          ${ranked.map((r, i) => {
            const p = r.park, m = r.m, e = activeEntry(p.id), c = e.checks || {};
            const ruled = c.ruledOut || c.noAvailability;
            const destHosp = m.mode === "all-core" ? m.nearest.hospital : m.hospital;
            const distText = m.mode === "all-core"
              ? `Avg ${Math.round(m.avgRoadMiles)} mi (nearest: ${esc(m.nearest.hospital.short)} ${Math.round(m.nearest.roadMiles)} mi / ${m.nearest.driveMins}m)`
              : `${m.roadMiles} mi (~${m.driveMins}m)${m.estimated ? " est" : " road"}`;
            return `
              <div class="ws-rank-row ${ruled ? "ws-dim" : ""}">
                <div class="ws-rank-main">
                  <span class="ws-mono muted">${i + 1}.</span>
                  <strong>#${p.priority} ${esc(p.name)}</strong>
                  ${p.stayedBefore ? `<span class="ws-badge ws-b-warn">STAYED BEFORE</span>` : ""}
                  ${p.openOnline ? `<span class="ws-badge ws-b-ok">OPEN ONLINE</span>` : ""}
                  <span class="ws-rank-dist">${distText}</span>
                </div>
                <div class="ws-rank-btns">
                  <button type="button" class="btn small" data-jump="${esc(p.id)}">Card</button>
                  <button type="button" class="btn small" data-route-park="${esc(p.id)}" data-route-hosp="${esc(destHosp.id)}">Route</button>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </div>
    </div>
  `;

  host.querySelector("[data-c-toggle]").onclick = () => { wsState.showCommute = !wsState.showCommute; renderCommuteSection(host); };
  host.querySelector("[data-c-rings]").onchange = (e) => { wsState.showRings = e.target.checked; drawMapLayers(); };
  host.querySelector("[data-c-fit]").onclick = () => { fitWorksheetBounds(); };
  host.querySelector("[data-c-pop]").onclick = () => openPopWindow("pop:commute", heading, (b) => renderCommuteSection(b));
  host.querySelector("[data-c-rank-tog]").onclick = () => { wsState.showParkRank = !showRank; renderCommuteSection(host); };
  host.querySelectorAll("[data-ag]").forEach((b) => {
    b.onclick = () => { wsState.anchorGroup = b.dataset.ag; renderCommuteSection(host); };
  });
  host.querySelectorAll("[data-anchor-assign]").forEach((cb) => {
    cb.onchange = () => { patchAnchor(cb.dataset.anchorAssign, cb.checked); };
  });
  host.querySelectorAll("[data-a-route]").forEach((b) => {
    b.onclick = () => {
      const a = anchors.find((x) => x.id === b.dataset.aRoute);
      if (booked && a) showParkToHospitalRoute(booked, a);
    };
  });
  host.querySelectorAll("[data-a-drive]").forEach((b) => {
    b.onclick = () => {
      const a = anchors.find((x) => x.id === b.dataset.aDrive);
      if (booked && a) showParkToHospitalRoute(booked, a, { drive3d: true });
    };
  });
  host.querySelectorAll("[data-a-fly]").forEach((b) => {
    b.onclick = () => {
      const a = anchors.find((x) => x.id === b.dataset.aFly);
      if (!a) return;
      wsState.selectedHospital = a.id;
      const mainW = activeWins.get("main");
      if (mainW && mainW.mode === "maximized") setWinMode(mainW, "dock-right");
      flyTo({ center: [a.lon, a.lat], zoom: 15, pitch: 40 });
      drawMapLayers();
    };
  });
  host.querySelectorAll("[data-hosp]").forEach((b) => {
    b.onclick = () => {
      wsState.selectedHospital = b.dataset.hosp;
      renderCommuteSection();
      refreshPopWindows();
      updateAllCardCommutes();
      if (wsState.sort === "closestHospital") renderParks();
      drawMapLayers();
    };
  });
  host.querySelectorAll("[data-jump]").forEach((b) => { b.onclick = () => scrollToPark(b.dataset.jump); });
  host.querySelectorAll("[data-route-park]").forEach((b) => {
    b.onclick = () => {
      const p = doc.items.find((x) => x.id === b.dataset.routePark);
      const h = anchors.find((x) => x.id === b.dataset.routeHosp);
      showParkToHospitalRoute(p, h);
    };
  });
}

// ---------- Filter & Sort Controls ----------

const FILTERS = [
  { id: "all", label: "All" },
  { id: "notCalled", label: "Not Called" },
  { id: "awaitingCallback", label: "Awaiting Callback" },
  { id: "spokeToPerson", label: "Spoke to Person" },
  { id: "availConfirmed", label: "Confirmed Avail" },
  { id: "shortlistedBooked", label: "Shortlisted / Booked" },
  { id: "hasHotTub", label: "Has Hot Tub" },
  { id: "openOnline", label: "Open Online" },
  { id: "excludeRuledOut", label: "Hide Ruled Out" },
];

function matchesFilter(park, entry, fid) {
  const c = entry?.checks || {};
  switch (fid) {
    case "notCalled": return !hasCalled(c);
    case "awaitingCallback": return Boolean(c.leftVoicemail && !c.callbackReceived && !c.spokeToPerson);
    case "spokeToPerson": return Boolean(c.spokeToPerson || c.callbackReceived);
    case "availConfirmed": return Boolean(c.availConfirmed);
    case "shortlistedBooked": return Boolean(c.shortlisted || c.booked);
    case "hasHotTub": return Boolean(park.hasHotTub);
    case "openOnline": return Boolean(park.openOnline);
    case "excludeRuledOut": return !c.ruledOut && !c.noAvailability;
    default: return true;
  }
}

function buildFilterSection() {
  const sec = el("section.ws-sec.ws-filter-sec");
  sec.innerHTML = `
    <div class="ws-filter-top">
      <input type="search" class="ws-search-in" placeholder="Search name, city, phone, notes, contact..." value="${esc(wsState.search)}" />
      <select class="ws-sort-sel">
        <option value="priority" ${wsState.sort === "priority" ? "selected" : ""}>Sort: Default Priority</option>
        <option value="closestHospital" ${wsState.sort === "closestHospital" ? "selected" : ""}>Sort: Closest Anchor (OSRM)</option>
        <option value="lowestPrice" ${wsState.sort === "lowestPrice" ? "selected" : ""}>Sort: Lowest Confirmed Total</option>
        <option value="onlineOpen" ${wsState.sort === "onlineOpen" ? "selected" : ""}>Sort: Open Online First</option>
        <option value="hotTub" ${wsState.sort === "hotTub" ? "selected" : ""}>Sort: Has Hot Tub First</option>
        <option value="rating" ${wsState.sort === "rating" ? "selected" : ""}>Sort: Highest Rated</option>
      </select>
      <button type="button" class="btn small" data-ws-exp="all">Expand All</button>
      <button type="button" class="btn small" data-ws-exp="none">Collapse All</button>
    </div>
    <div class="ws-pills ws-filter-pills"></div>
  `;
  sec.querySelector(".ws-search-in").oninput = (e) => { wsState.search = e.target.value; renderParks(); };
  sec.querySelector(".ws-sort-sel").onchange = (e) => { wsState.sort = e.target.value; renderParks(); };
  sec.querySelector('[data-ws-exp="all"]').onclick = () => { (wsState.doc?.items || []).forEach((p) => wsState.expanded.add(p.id)); renderParks(); };
  sec.querySelector('[data-ws-exp="none"]').onclick = () => { wsState.expanded.clear(); renderParks(); };
  renderFilterPills(sec.querySelector(".ws-filter-pills"));
  return sec;
}

function renderFilterPills(target) {
  const host = target || activeWins.get("main")?.el?.querySelector(".ws-filter-pills");
  const items = wsState.doc?.items || [];
  if (!host) return;
  host.innerHTML = FILTERS.map((f) => {
    const cnt = items.filter((p) => matchesFilter(p, activeEntry(p.id), f.id)).length;
    return `<button type="button" class="chip small" data-fid="${f.id}" aria-pressed="${wsState.filter === f.id}">${esc(f.label)} (${cnt})</button>`;
  }).join("");
  host.querySelectorAll("[data-fid]").forEach((b) => {
    b.onclick = () => { wsState.filter = b.dataset.fid; renderFilterPills(host); renderParks(); };
  });
}

function filteredSortedItems() {
  const items = wsState.doc?.items || [];
  const q = wsState.search.trim().toLowerCase();
  const list = items.filter((p) => {
    const e = activeEntry(p.id);
    if (!matchesFilter(p, e, wsState.filter)) return false;
    if (!q) return true;
    return [p.name, p.area, p.phone, p.address, p.onlineStatus, p.notes, e.spokeWith, e.siteType, e.customNotes, e.taxCardNote]
      .join(" ").toLowerCase().includes(q);
  });
  return list.slice().sort((a, b) => {
    if (wsState.sort === "closestHospital") {
      const ma = parkHospitalMetric(a, wsState.selectedHospital);
      const mb = parkHospitalMetric(b, wsState.selectedHospital);
      if (ma && mb) return ma.sortKey - mb.sortKey;
      if (ma) return -1; if (mb) return 1;
    } else if (wsState.sort === "lowestPrice") {
      const pa = priceSummary(activeEntry(a.id)).allIn;
      const pb = priceSummary(activeEntry(b.id)).allIn;
      if (pa !== null && pb !== null) return pa - pb;
      if (pa !== null) return -1; if (pb !== null) return 1;
    } else if (wsState.sort === "onlineOpen") {
      if (a.openOnline !== b.openOnline) return a.openOnline ? -1 : 1;
    } else if (wsState.sort === "hotTub") {
      if (a.hasHotTub !== b.hasHotTub) return a.hasHotTub ? -1 : 1;
    } else if (wsState.sort === "rating") {
      const ra = activeEntry(a.id).rating || 0;
      const rb = activeEntry(b.id).rating || 0;
      if (ra !== rb) return rb - ra;
    }
    return (a.priority || 999) - (b.priority || 999);
  });
}

// ---------- Item Cards ----------

function cardCommuteSummaryHTML(park) {
  const m = parkHospitalMetric(park, wsState.selectedHospital);
  if (!m) return { pill: "", detail: "No anchor coordinates for commute estimate." };
  if (m.mode === "single") {
    const tag = m.estimated ? "est" : "road";
    return {
      pill: `<button type="button" class="ws-chip-btn" data-act="route-nearest">To ${esc(m.hospital.short)}: ${m.roadMiles} mi / ${m.driveMins}m (${tag})</button>`,
      detail: `<strong>To ${esc(m.hospital.short)}:</strong> ${m.roadMiles} mi (~${m.driveMins} min ${tag})`,
    };
  }
  return {
    pill: `<button type="button" class="ws-chip-btn" data-act="route-nearest">Nearest: ${esc(m.nearest.hospital.short)} ${m.nearest.roadMiles} mi (Avg ${Math.round(m.avgRoadMiles)} mi)</button>`,
    detail: `<strong>Core Avg:</strong> ${Math.round(m.avgRoadMiles)} mi | <strong>Nearest:</strong> ${esc(m.nearest.hospital.short)} ${m.nearest.roadMiles} mi (~${m.nearest.driveMins} min)`,
  };
}

function updateAllCardCommutes() {
  const doc = wsState.doc;
  const root = activeWins.get("main")?.el;
  if (!doc || !root) return;
  for (const p of doc.items || []) {
    const cardEl = root.querySelector(`article[data-park-id="${p.id}"]`);
    if (!cardEl) continue;
    const cs = cardCommuteSummaryHTML(p);
    const pillHost = cardEl.querySelector("[data-ws-comm-pill]");
    if (pillHost) {
      pillHost.innerHTML = cs.pill;
      pillHost.querySelector("[data-act='route-nearest']")?.addEventListener("click", () => showParkToHospitalRoute(p, targetHospitalForPark(p)));
    }
    const detHost = cardEl.querySelector("[data-ws-comm-detail]");
    if (detHost) detHost.innerHTML = cs.detail;
    const linksHost = cardEl.querySelector("[data-ws-hosp-chips]");
    if (linksHost) linksHost.innerHTML = buildHospitalChipsHTML(p);
    bindHospitalChips(cardEl, p);
  }
}

function buildHospitalChipsHTML(park) {
  const anchors = wsState.doc?.anchors || [];
  const relevant = anchors.filter((h) => {
    if (h.core || h.assigned) return true;
    if (typeof park.lat === "number") return estMetric(park.lat, park.lon, h.lat, h.lon).roadMiles < 15;
    return false;
  });
  return relevant.map((h) => {
    const m = pairCommute(park, h);
    const txt = m ? `${h.short} (${m.roadMiles} mi / ${m.driveMins}m)` : h.short;
    return `<button type="button" class="btn small" data-hosp-route="${esc(h.id)}">${esc(txt)}</button>`;
  }).join("");
}

function bindHospitalChips(cardEl, park) {
  cardEl.querySelectorAll("[data-hosp-route]").forEach((b) => {
    b.onclick = () => {
      const h = (wsState.doc?.anchors || []).find((a) => a.id === b.dataset.hospRoute);
      showParkToHospitalRoute(park, h);
    };
  });
}

function amenityPill(lbl, val) {
  if (!val) return "";
  const low = String(val).toLowerCase();
  const isNo = low === "no" || low.startsWith("no ");
  return `<span class="ws-amen ${isNo ? "ws-amen-no" : ""}"><span>${esc(lbl)}:</span> <strong>${esc(val)}</strong></span>`;
}

function renderParks(target) {
  const host = target || activeWins.get("main")?.el?.querySelector(".ws-parks");
  const doc = wsState.doc;
  if (!host || !doc) return;
  const list = filteredSortedItems();
  if (!list.length) {
    host.innerHTML = `<div class="ws-empty">No entries match your current filter or search.</div>`;
    return;
  }

  const groups = doc.config?.checkboxGroups || [];
  const nights = doc.config?.nights || 30;
  const mFactor = monthsFactor();

  host.innerHTML = list.map((park) => {
    const e = activeEntry(park.id);
    const c = e.checks || {};
    const st = primaryStatus(c);
    const ps = priceSummary(e);
    const exp = wsState.expanded.has(park.id);
    const logOpen = wsState.openCallLog.has(park.id);
    const cs = cardCommuteSummaryHTML(park);
    const stripeTone = c.ruledOut || c.noAvailability ? "danger" : (c.booked || c.availConfirmed || park.openOnline) ? "ok" : (c.shortlisted || c.spokeToPerson || c.callbackReceived) ? "accent" : (c.leftVoicemail || c.awaitingQuote) ? "warn" : "neutral";
    const ruledClass = c.ruledOut || c.noAvailability ? "ws-dim" : "";

    const quickToggles = [
      { key: "leftVoicemail", label: "Left VM" },
      { key: "spokeToPerson", label: "Spoke" },
      { key: "availConfirmed", label: "Confirmed Avail" },
      { key: "shortlisted", label: "Shortlisted" },
      { key: "ruledOut", label: "Ruled Out" },
    ].map((q) => `<label class="ws-qcb"><input type="checkbox" data-ws-check="${q.key}" ${c[q.key] ? "checked" : ""} /><span>${esc(q.label)}</span></label>`).join("");

    const stars = [1, 2, 3, 4, 5].map((n) =>
      `<button type="button" class="ws-star ${(e.rating || 0) >= n ? "on" : ""}" data-ws-star="${n}" title="Rate ${n}/5" aria-label="Rate ${n} out of 5">*</button>`
    ).join("");

    return `
      <article class="ws-card ws-stripe-${stripeTone} ${ruledClass}" data-park-id="${esc(park.id)}">
        <div class="ws-card-top">
          <div class="ws-card-title-row">
            <span class="ws-prio">#${park.priority}</span>
            <h3>${esc(park.name)}</h3>
            <span class="muted">${esc(park.area)}</span>
            ${park.stayedBefore ? `<span class="ws-badge ws-b-warn">STAYED HERE BEFORE</span>` : ""}
            ${park.ageBadge ? `<span class="ws-badge ${park.verifyKids ? "ws-b-warn" : "ws-b-ok"}">${esc(park.ageBadge)}</span>` : ""}
            <span class="ws-badge ws-b-${st.tone}" data-ws-status>${esc(st.label)}</span>
            ${park.openOnline ? `<span class="ws-badge ws-b-ok">OPEN ONLINE</span>` : ""}
            <span class="ws-stars" title="Shared rating">${stars}</span>
          </div>
          <div class="ws-card-head-btns">
            ${park.isCustom ? `<button type="button" class="btn small ws-btn-danger" data-act="delete">Delete</button>` : ""}
            <button type="button" class="btn small" data-act="toggle-expand">${exp ? "Hide Call Sheet" : "Call Sheet & Price"}</button>
          </div>
        </div>

        <div class="ws-card-meta">
          ${park.phone ? `<a class="ws-call-btn" href="${telHref(park.phone)}">Call ${esc(park.phone)}</a>` : `<span class="muted">No phone</span>`}
          ${park.altPhone ? `<a class="btn small" href="${telHref(park.altPhone)}">Alt ${esc(park.altPhone)}</a>` : ""}
          ${park.url ? `<a class="btn small" href="${esc(park.url)}" target="_blank" rel="noopener noreferrer">Website</a>` : ""}
          <span class="ws-price-pill ${ps.allIn !== null ? "confirmed" : ""}" data-ws-price-pill>
            ${ps.allIn !== null ? `Confirmed: ${money(ps.monthly ?? ps.effMonthly)}/mo${ps.deposit ? ` | Dep ${money(ps.deposit)} | 1st Mo Bal ${money(ps.firstMoBalance)}` : ` (${money(ps.allIn)} total)`}` : `Est: ${esc(park.defaultPrice)}`}
          </span>
          <span data-ws-comm-pill>${cs.pill}</span>
        </div>

        <div class="ws-card-atlas">
          <span class="muted">${esc(park.address)}</span>
          <div class="ws-atlas-btns">
            <button type="button" class="btn small" data-act="fly" title="Fly map camera here">Satellite</button>
            <button type="button" class="btn small" data-act="route-nearest" title="Draw driving route on Atlas map">Map Route</button>
            <button type="button" class="btn small" data-act="drive-3d" title="3D Drive commute">3D Drive</button>
            <button type="button" class="btn small" data-act="bubble" title="Show driving reach bubble">Drive Bubble</button>
            <button type="button" class="btn small" data-act="toggle-log" title="Add timestamped call log">Log Call (${(e.callLog || []).length})</button>
          </div>
        </div>

        <div class="ws-amens">
          ${amenityPill("Pool", park.pool)}
          ${amenityPill("Hot Tub", park.hotTub)}
          ${amenityPill("Laundry", park.laundry)}
          ${amenityPill("Dog Park", park.dogPark)}
          ${amenityPill("Playground", park.playground)}
          ${amenityPill("Gym", park.gym)}
        </div>

        <div class="ws-quick-row">
          <span class="muted" style="font-size:11.5px;font-weight:600;">Quick Status:</span>
          ${quickToggles}
          ${e.updatedBy ? `<span class="ws-upd-meta">Last edit: ${esc(e.updatedBy)} (${agoShort(e.updatedAt)})</span>` : ""}
        </div>

        <div class="ws-call-log-drawer" ${logOpen ? "" : "hidden"}>
          <form class="ws-log-form">
            <select name="outcome">
              <option value="Called - No Answer">Called - No Answer</option>
              <option value="Left Voicemail">Left Voicemail</option>
              <option value="Spoke - Confirmed Avail">Spoke - Confirmed Avail</option>
              <option value="Spoke - Waitlist / Split">Spoke - Waitlist / Split</option>
              <option value="Spoke - Full / No Avail">Spoke - Full / No Avail</option>
              <option value="Price Quote Received">Price Quote Received</option>
              <option value="Question / Follow-up">Question / Follow-up</option>
            </select>
            <input name="note" type="text" placeholder="Who answered, site info, quote, follow-up..." />
            <button type="submit" class="btn primary small">Save Call Entry</button>
          </form>
          <div class="ws-log-entries">
            ${(e.callLog || []).map((cl) => `
              <div class="ws-log-item">
                <span class="ws-actor-tag">${esc(cl.actor)}</span>
                <strong>${esc(cl.outcome)}</strong>
                <span>${esc(cl.note)}</span>
                <span class="muted ws-mono">${esc(new Date(cl.at).toLocaleString())}</span>
              </div>
            `).join("")}
          </div>
        </div>

        <div class="ws-details" ${exp ? "" : "hidden"}>
          <div class="ws-ref-strip">
            <div><strong>Online Status:</strong> <span class="${park.openOnline ? "ws-ok-txt" : "muted"}">${esc(park.onlineStatus || "--")}</span></div>
            <div class="muted"><strong>Ask / Notes:</strong> ${esc(park.notes || "--")}</div>
          </div>

          <div class="ws-commute-strip">
            <div data-ws-comm-detail>${cs.detail}</div>
            <div class="ws-hosp-chips" data-ws-hosp-chips>${buildHospitalChipsHTML(park)}</div>
            <button type="button" class="link" data-act="open-routes-panel">Open full multi-route planner</button>
          </div>

          <div class="ws-check-groups">
            ${groups.map((g) => `
              <div class="ws-check-grp">
                <div class="ws-check-grp-title">${esc(g.title)}</div>
                ${g.items.map((it) => `
                  <label class="ws-fcb">
                    <input type="checkbox" data-ws-check="${esc(it.key)}" ${c[it.key] ? "checked" : ""} />
                    <span>${esc(it.label)}</span>
                  </label>
                `).join("")}
              </div>
            `).join("")}
          </div>

          <div class="ws-price-box">
            <div class="ws-price-box-head">
              <strong>Price Confirmation &amp; Quote Details</strong>
              <label class="ws-fcb" style="margin:0;font-weight:650;">
                <input type="checkbox" data-ws-check="priceConfirmed" ${c.priceConfirmed ? "checked" : ""} />
                <span>Price Confirmed</span>
              </label>
            </div>
            <div class="ws-price-grid">
              <label><span>Monthly Rate ($)</span><input type="number" step="0.01" min="0" data-ws-field="monthlyRate" value="${esc(e.monthlyRate)}" placeholder="1250.00" /></label>
              <label><span>Full Stay Total ($)</span><input type="number" step="0.01" min="0" data-ws-field="fullStayTotal" value="${esc(e.fullStayTotal)}" placeholder="3829.68" /></label>
              <label><span>Electric Policy</span>
                <select data-ws-field="electricPolicy">
                  ${["Unconfirmed", "Included", "Metered (extra)", "Flat monthly fee"].map((opt) =>
                    `<option value="${esc(opt)}" ${e.electricPolicy === opt ? "selected" : ""}>${esc(opt)}</option>`
                  ).join("")}
                </select>
              </label>
              <label><span>Est. Elec + Extra Fees ($)</span><input type="number" step="0.01" min="0" data-ws-field="extraFees" value="${esc(e.extraFees)}" placeholder="450.00" /></label>
              <label><span>Deposit Required ($)</span><input type="number" step="0.01" min="0" data-ws-field="deposit" value="${esc(e.deposit)}" placeholder="200.00" /></label>
              <label><span>Tax / Card / Resort Fee</span><input type="text" data-ws-field="taxCardNote" value="${esc(e.taxCardNote)}" placeholder="Tax & fees note" /></label>
              <label><span>Spoke With (Name &amp; Date)</span><input type="text" data-ws-field="spokeWith" value="${esc(e.spokeWith)}" placeholder="Contact name, date" /></label>
              <label><span>Quoted Site / Pad #</span><input type="text" data-ws-field="siteType" value="${esc(e.siteType)}" placeholder="Site type / pad" /></label>
              <label class="ws-col-span"><span>Custom Call Notes</span><textarea rows="2" data-ws-field="customNotes" placeholder="Callback details, rules, split-site dates...">${esc(e.customNotes)}</textarea></label>
            </div>
            <div class="ws-price-readout" data-ws-readout>
              <span><strong>All-In (${nights} nt):</strong> <span data-ws-allin>${money(ps.allIn)}</span></span>
              <span><strong>Eff. Monthly:</strong> <span data-ws-eff>${money(ps.effMonthly)}</span></span>
              <span data-ws-firstbal>${ps.firstMoBalance !== null ? `<strong>1st Mo Due (-Dep):</strong> ${money(ps.firstMoBalance)}` : ""}</span>
              <span class="muted">${ps.source ? `(${esc(ps.source)})` : `Formula: Full + Extra, or Monthly x ${mFactor} + Extra`}</span>
            </div>
          </div>
        </div>
      </article>
    `;
  }).join("");

  list.forEach((park) => {
    const cardEl = host.querySelector(`article[data-park-id="${park.id}"]`);
    if (cardEl) bindCardEvents(cardEl, park);
  });
}

function bindCardEvents(cardEl, park) {
  cardEl.querySelector('[data-act="toggle-expand"]').onclick = (ev) => {
    const open = wsState.expanded.has(park.id);
    if (open) wsState.expanded.delete(park.id); else wsState.expanded.add(park.id);
    cardEl.querySelector(".ws-details").hidden = open;
    ev.currentTarget.textContent = open ? "Call Sheet & Price" : "Hide Call Sheet";
  };

  cardEl.querySelector('[data-act="toggle-log"]').onclick = () => {
    const open = wsState.openCallLog.has(park.id);
    if (open) wsState.openCallLog.delete(park.id); else wsState.openCallLog.add(park.id);
    cardEl.querySelector(".ws-call-log-drawer").hidden = open;
  };

  cardEl.querySelector(".ws-log-form").onsubmit = async (ev) => {
    ev.preventDefault();
    const outcome = ev.target.outcome.value;
    const note = ev.target.note.value.trim();
    const checks = {};
    if (outcome === "Called - No Answer") checks.calledNoAnswer = true;
    if (outcome === "Left Voicemail") checks.leftVoicemail = true;
    if (outcome.startsWith("Spoke")) checks.spokeToPerson = true;
    if (outcome === "Spoke - Confirmed Avail") checks.availConfirmed = true;
    if (outcome === "Spoke - Full / No Avail") checks.noAvailability = true;
    await patchEntry(park.id, { checks, callLogAdd: { outcome, note } });
    ev.target.reset();
    syncCardFromRemote(park.id);
    renderKPIs();
    renderFilterPills();
    drawMapLayers();
  };

  cardEl.querySelector('[data-act="fly"]').onclick = () => {
    if (typeof park.lat !== "number" || typeof park.lon !== "number") { toast("No coordinates for this site."); return; }
    const mainW = activeWins.get("main");
    if (mainW && mainW.mode === "maximized") setWinMode(mainW, "dock-right");
    flyTo({ center: [park.lon, park.lat], zoom: 17.5, pitch: 45 });
  };
  cardEl.querySelectorAll('[data-act="route-nearest"]').forEach((b) => {
    b.onclick = () => showParkToHospitalRoute(park, targetHospitalForPark(park));
  });
  cardEl.querySelector('[data-act="drive-3d"]').onclick = () => {
    showParkToHospitalRoute(park, targetHospitalForPark(park), { drive3d: true });
  };
  cardEl.querySelector('[data-act="bubble"]').onclick = () => {
    if (typeof park.lat !== "number" || typeof park.lon !== "number") { toast("No coordinates for this site."); return; }
    const mainW = activeWins.get("main");
    if (mainW && mainW.mode === "maximized") setWinMode(mainW, "dock-right");
    openBubbleFrom([park.lon, park.lat], park.name);
  };
  cardEl.querySelector('[data-act="open-routes-panel"]').onclick = () => {
    const h = targetHospitalForPark(park);
    if (!h) return;
    routeTo([h.lon, h.lat], h.name);
  };
  cardEl.querySelector('[data-act="delete"]')?.addEventListener("click", async () => {
    if (!confirm(`Delete "${park.name}" from the shared worksheet?`)) return;
    const res = await api(`/api/worksheets/${encodeURIComponent(wsState.id)}/items/${encodeURIComponent(park.id)}`, {
      method: "DELETE",
      headers: { "X-Atlas-Actor": wsState.actor },
    });
    wsState.doc = res.document;
    renderMainBody();
    refreshPopWindows();
    drawMapLayers();
  });

  bindHospitalChips(cardEl, park);

  cardEl.querySelectorAll("[data-ws-star]").forEach((b) => {
    b.onclick = async () => {
      const r = Number(b.dataset.wsStar);
      const next = activeEntry(park.id).rating === r ? 0 : r;
      await patchEntry(park.id, { rating: next });
      syncCardFromRemote(park.id);
    };
  });

  cardEl.querySelectorAll('input[type="checkbox"][data-ws-check]').forEach((cb) => {
    cb.onchange = async () => {
      const key = cb.dataset.wsCheck;
      const val = cb.checked;
      cardEl.querySelectorAll(`input[type="checkbox"][data-ws-check="${key}"]`).forEach((o) => { o.checked = val; });
      updateCardStatusAndPrice(cardEl, park, { ...activeEntry(park.id), checks: { ...activeEntry(park.id).checks, [key]: val } });
      await patchEntry(park.id, { checks: { [key]: val } });
      renderKPIs();
      renderFilterPills();
      renderCommuteSection();
      refreshPopWindows();
      drawMapLayers();
    };
  });

  cardEl.querySelectorAll("[data-ws-field]").forEach((inp) => {
    const f = inp.dataset.wsField;
    const handler = () => {
      if (!wsState.doc) return;
      const cur = activeEntry(park.id);
      cur[f] = inp.value;
      updateCardStatusAndPrice(cardEl, park, cur);
      renderKPIs();
      scheduleFieldPatch(park.id, f, inp.value);
    };
    inp.addEventListener(inp.tagName === "SELECT" ? "change" : "input", handler);
    inp.addEventListener("blur", () => flushFieldPatch(park.id, f));
  });
}

function updateCardStatusAndPrice(cardEl, park, entry) {
  const c = entry.checks || {};
  const st = primaryStatus(c);
  const badge = cardEl.querySelector("[data-ws-status]");
  if (badge) { badge.textContent = st.label; badge.className = `ws-badge ws-b-${st.tone}`; }
  const stripeTone = c.ruledOut || c.noAvailability ? "danger" : (c.booked || c.availConfirmed || park.openOnline) ? "ok" : (c.shortlisted || c.spokeToPerson || c.callbackReceived) ? "accent" : (c.leftVoicemail || c.awaitingQuote) ? "warn" : "neutral";
  cardEl.classList.remove("ws-stripe-ok", "ws-stripe-accent", "ws-stripe-warn", "ws-stripe-danger", "ws-stripe-neutral", "ws-dim");
  cardEl.classList.add(`ws-stripe-${stripeTone}`);
  if (c.ruledOut || c.noAvailability) cardEl.classList.add("ws-dim");

  const ps = priceSummary(entry);
  const pill = cardEl.querySelector("[data-ws-price-pill]");
  if (pill) {
    pill.classList.toggle("confirmed", ps.allIn !== null);
    pill.textContent = ps.allIn !== null
      ? `Confirmed: ${money(ps.monthly ?? ps.effMonthly)}/mo${ps.deposit ? ` | Dep ${money(ps.deposit)} | 1st Mo Bal ${money(ps.firstMoBalance)}` : ` (${money(ps.allIn)} total)`}`
      : `Est: ${park.defaultPrice}`;
  }
  const allin = cardEl.querySelector("[data-ws-allin]");
  const eff = cardEl.querySelector("[data-ws-eff]");
  const fbal = cardEl.querySelector("[data-ws-firstbal]");
  if (allin) allin.textContent = money(ps.allIn);
  if (eff) eff.textContent = money(ps.effMonthly);
  if (fbal) fbal.innerHTML = ps.firstMoBalance !== null ? `<strong>1st Mo Due (-Dep):</strong> ${money(ps.firstMoBalance)}` : "";
}

function syncCardFromRemote(parkId) {
  const park = (wsState.doc?.items || []).find((p) => p.id === parkId);
  const cardEl = activeWins.get("main")?.el?.querySelector(`article[data-park-id="${parkId}"]`);
  if (!park || !cardEl) return;
  const e = activeEntry(parkId);
  const focused = document.activeElement;

  cardEl.querySelectorAll('input[type="checkbox"][data-ws-check]').forEach((cb) => {
    cb.checked = Boolean(e.checks?.[cb.dataset.wsCheck]);
  });
  cardEl.querySelectorAll("[data-ws-field]").forEach((inp) => {
    if (inp === focused) return;
    inp.value = e[inp.dataset.wsField] ?? "";
  });
  cardEl.querySelectorAll("[data-ws-star]").forEach((b) => {
    b.classList.toggle("on", (e.rating || 0) >= Number(b.dataset.wsStar));
  });
  const logBtn = cardEl.querySelector('[data-act="toggle-log"]');
  if (logBtn) logBtn.textContent = `Log Call (${(e.callLog || []).length})`;
  const logList = cardEl.querySelector(".ws-log-entries");
  if (logList) {
    logList.innerHTML = (e.callLog || []).map((cl) => `
      <div class="ws-log-item">
        <span class="ws-actor-tag">${esc(cl.actor)}</span>
        <strong>${esc(cl.outcome)}</strong>
        <span>${esc(cl.note)}</span>
        <span class="muted ws-mono">${esc(new Date(cl.at).toLocaleString())}</span>
      </div>
    `).join("");
  }
  updateCardStatusAndPrice(cardEl, park, e);
}

function scrollToPark(parkId) {
  const mainW = activeWins.get("main");
  if (mainW?.minimized) toggleMinimize(mainW, false);
  if (mainW) bringToFront(mainW);
  if (wsState.tab !== "calls") {
    wsState.tab = "calls";
    renderMainShell();
  }
  wsState.expanded.add(parkId);
  renderParks();
  const cardEl = activeWins.get("main")?.el?.querySelector(`article[data-park-id="${parkId}"]`);
  if (cardEl) {
    cardEl.scrollIntoView({ behavior: "smooth", block: "center" });
    cardEl.classList.add("ws-flash");
    setTimeout(() => cardEl.classList.remove("ws-flash"), 1600);
  }
}

// ---------- Compare & Restricted Tabs ----------

function renderCompareTab(target) {
  const host = target || activeWins.get("main")?.el?.querySelector(".ws-compare-host");
  const doc = wsState.doc;
  if (!host || !doc) return;
  host.classList.add("ws-compare-host");
  const rows = (doc.items || []).filter((p) => {
    const c = activeEntry(p.id).checks || {};
    if (c.ruledOut || c.noAvailability) return false;
    if (wsState.compareOnlyTop) return Boolean(c.shortlisted || c.booked || c.availConfirmed || p.openOnline || (activeEntry(p.id).rating || 0) > 0);
    return true;
  });

  host.innerHTML = `
    <div class="ws-sec-head">
      <strong>Side-by-Side Comparison (${rows.length} active)</strong>
      <label class="ws-inline-cb"><input type="checkbox" data-cmp-top ${wsState.compareOnlyTop ? "checked" : ""} /> Top / Open / Shortlisted only</label>
    </div>
    <div class="ws-table-wrap">
      <table class="ws-table">
        <thead>
          <tr>
            <th>Site</th><th>Status</th><th>Stars</th><th>All-In</th><th>Eff. / Mo</th>
            <th>Electric</th><th>Deposit</th><th>Anchor Commute</th>
            <th>Pool</th><th>Hot Tub</th><th>Dogs</th><th>Policy</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((p) => {
            const e = activeEntry(p.id);
            const st = primaryStatus(e.checks);
            const ps = priceSummary(e);
            const cm = parkHospitalMetric(p, wsState.selectedHospital);
            const cmStr = !cm ? "--" : cm.mode === "single" ? `${cm.roadMiles} mi (${cm.driveMins}m)` : `${cm.nearest.hospital.short} ${cm.nearest.roadMiles} mi`;
            return `
              <tr data-cmp-jump="${esc(p.id)}" style="cursor:pointer;">
                <td><strong>#${p.priority} ${esc(p.name)}</strong><br><small class="muted">${esc(p.area)}</small></td>
                <td><span class="ws-badge ws-b-${st.tone}">${esc(st.label)}</span></td>
                <td>${e.rating ? `${e.rating}/5` : "--"}</td>
                <td class="ws-mono">${ps.allIn !== null ? money(ps.allIn) : esc(p.defaultPrice)}</td>
                <td class="ws-mono">${money(ps.effMonthly)}</td>
                <td>${esc(e.electricPolicy || "Unconfirmed")}</td>
                <td class="ws-mono">${e.deposit ? "$" + esc(e.deposit) : "--"}</td>
                <td>${esc(cmStr)}</td>
                <td>${esc(p.pool || "--")}</td>
                <td>${esc(p.hotTub || "--")}</td>
                <td>${esc(p.dogPark || "--")}</td>
                <td>${esc(p.ageBadge || "--")}</td>
              </tr>
            `;
          }).join("")}
        </tbody>
      </table>
    </div>
  `;
  host.querySelector("[data-cmp-top]").onchange = (ev) => { wsState.compareOnlyTop = ev.target.checked; renderCompareTab(host); };
  host.querySelectorAll("[data-cmp-jump]").forEach((tr) => { tr.onclick = () => scrollToPark(tr.dataset.cmpJump); });
}

function renderRestrictedTab(target) {
  const host = target || activeWins.get("main")?.el?.querySelector(".ws-restricted-host");
  const doc = wsState.doc;
  if (!host || !doc) return;
  host.classList.add("ws-restricted-host");
  const list = doc.restricted || [];
  const areas = ["all", ...Array.from(new Set(list.map((r) => r.areaGroup || r.city).filter(Boolean)))];
  const q = wsState.restrictedSearch.trim().toLowerCase();
  const filtered = list.filter((r) => {
    if (wsState.restrictedArea !== "all" && (r.areaGroup || r.city) !== wsState.restrictedArea) return false;
    if (!q) return true;
    return [r.name, r.city, r.areaGroup, r.ruleBadge, r.reason, r.notes].join(" ").toLowerCase().includes(q);
  });

  const rTitle = doc.config?.restrictedTitle || `Excluded / Restricted (${list.length})`;
  const banner = doc.config?.verifyBanner || "Confirmed restricted or excluded sites logged here so you do not call them again.";

  host.innerHTML = `
    <div class="ws-box ws-tint-danger" style="margin-bottom:10px;">
      <div class="ws-sec-head">
        <strong>${esc(rTitle)}</strong>
        <button type="button" class="btn small" data-r-add>+ Log Excluded Site</button>
      </div>
      <div class="muted" style="font-size:12.5px;">${esc(banner)}</div>
    </div>
    <div class="ws-r-form-host"></div>
    <div class="ws-filter-top" style="margin-bottom:8px;">
      <input type="search" class="ws-r-search" placeholder="Search excluded sites by name, city, or rule..." value="${esc(wsState.restrictedSearch)}" />
    </div>
    <div class="ws-pills" style="margin-bottom:10px;">
      ${areas.map((a) => {
        const cnt = a === "all" ? list.length : list.filter((r) => (r.areaGroup || r.city) === a).length;
        return `<button type="button" class="chip small" data-r-area="${esc(a)}" aria-pressed="${wsState.restrictedArea === a}">${a === "all" ? "All" : esc(a)} (${cnt})</button>`;
      }).join("")}
    </div>
    <div class="ws-r-grid">
      ${filtered.map((rp) => `
        <div class="ws-r-card">
          <div class="ws-r-head">
            <strong>${esc(rp.name)}</strong>
            <span class="ws-badge ${String(rp.ruleBadge || "").includes("55+") ? "ws-b-danger" : "ws-b-warn"}">${esc(rp.ruleBadge)}</span>
          </div>
          <div class="muted" style="font-size:11.5px;">${esc(rp.city)}</div>
          <div style="font-size:12.5px;">${esc(rp.reason)}</div>
          <div class="muted" style="font-size:11.5px;">${esc(rp.notes)}</div>
        </div>
      `).join("")}
    </div>
  `;

  if (wsState.showAddRestricted) {
    const fHost = host.querySelector(".ws-r-form-host");
    fHost.innerHTML = `
      <form class="ws-drawer ws-form-grid" style="margin-bottom:10px;">
        <label><span>Name *</span><input name="name" required type="text" /></label>
        <label><span>City / Area *</span><input name="city" required type="text" /></label>
        <label><span>Rule Badge</span><input name="ruleBadge" type="text" value="RESTRICTED" /></label>
        <label><span>Reason</span><input name="reason" type="text" placeholder="Confirmed policy on phone..." /></label>
        <div class="ws-form-actions"><button type="submit" class="btn primary small">Save Entry</button></div>
      </form>
    `;
    fHost.querySelector("form").onsubmit = async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      const res = await api(`/api/worksheets/${encodeURIComponent(wsState.id)}/restricted`, {
        method: "POST",
        headers: { "X-Atlas-Actor": wsState.actor },
        body: { name: fd.get("name"), city: fd.get("city"), areaGroup: fd.get("city"), ruleBadge: fd.get("ruleBadge"), reason: fd.get("reason") },
      });
      wsState.doc = res.document;
      wsState.showAddRestricted = false;
      renderMainShell();
      refreshPopWindows();
    };
  }

  host.querySelector("[data-r-add]").onclick = () => { wsState.showAddRestricted = !wsState.showAddRestricted; renderRestrictedTab(host); };
  host.querySelector(".ws-r-search").oninput = (ev) => { wsState.restrictedSearch = ev.target.value; renderRestrictedTab(host); };
  host.querySelectorAll("[data-r-area]").forEach((b) => { b.onclick = () => { wsState.restrictedArea = b.dataset.rArea; renderRestrictedTab(host); }; });
}

// ---------- Export / Copy / Reset ----------

async function copyMarkdownSummary() {
  const doc = wsState.doc;
  if (!doc) return;
  const lines = [
    `# ${doc.title}`,
    "",
    "| Site | Phone | Nearest Anchor | Status | Rating | Quoted Site | All-In | Eff. Monthly | Notes |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const p of doc.items || []) {
    const e = activeEntry(p.id);
    const ps = priceSummary(e);
    const cm = parkHospitalMetric(p, "all-core");
    const hStr = cm ? `${cm.nearest.hospital.short} (${cm.nearest.roadMiles} mi)` : "--";
    lines.push(`| ${p.name} | ${p.phone || "--"} | ${hStr} | ${primaryStatus(e.checks).label} | ${e.rating || "--"} | ${e.siteType || "--"} | ${ps.allIn !== null ? money(ps.allIn) : p.defaultPrice} | ${money(ps.effMonthly)} | ${(e.customNotes || e.spokeWith || "--").replace(/\|/g, "/")} |`);
  }
  const ok = await copyText(lines.join("\n"));
  toast(ok ? "Copied Markdown summary table." : "Clipboard blocked by browser.");
}

function exportJSON() {
  if (!wsState.doc) return;
  const blob = new Blob([JSON.stringify(wsState.doc, null, 2)], { type: "application/json" });
  const u = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = u;
  a.download = `${wsState.doc.id}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(u);
  toast(`Exported ${wsState.doc.id}.json`);
}

async function resetWorksheet() {
  if (!confirm("Reset checkboxes, quotes, and custom items back to defaults on the shared LAN sheet?")) return;
  try {
    const res = await api(`/api/worksheets/${encodeURIComponent(wsState.id)}/reset`, {
      method: "POST",
      headers: { "X-Atlas-Actor": wsState.actor },
    });
    wsState.doc = res.document;
    renderMainBody();
    refreshPopWindows();
    drawMapLayers();
    toast("Worksheet reset to defaults.");
  } catch (e) { toast(`Reset failed: ${e.message}`); }
}

// ---------- Map Click & Lifecycle ----------

export function handleMapClick(e) {
  if (!wsState.open || !ctx.map) return false;

  if (wsState.pickMapMode) {
    wsState.pickMapMode = false;
    ctx.map.getCanvas().style.cursor = "";
    const lat = e.lngLat.lat, lon = e.lngLat.lng;
    wsState.pickedCoord = { lat, lon, address: "" };
    api(`/api/reverse?lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`).then((r) => {
      if (r?.address?.label) wsState.pickedCoord.address = r.address.label;
      renderMainBody();
    }).catch(() => renderMainBody());
    return true;
  }

  const pt = e.point;
  const parkLayers = ["a-ws-park-pts", "a-ws-park-nums"].filter((id) => ctx.map.getLayer(id));
  if (parkLayers.length) {
    const hits = ctx.map.queryRenderedFeatures([[pt.x - 6, pt.y - 6], [pt.x + 6, pt.y + 6]], { layers: parkLayers });
    if (hits.length) {
      const pid = hits[0].properties?.id;
      if (pid) { scrollToPark(pid); return true; }
    }
  }

  const anchorLayers = ["a-ws-anchor-pts"].filter((id) => ctx.map.getLayer(id));
  if (anchorLayers.length) {
    const hits = ctx.map.queryRenderedFeatures([[pt.x - 6, pt.y - 6], [pt.x + 6, pt.y + 6]], { layers: anchorLayers });
    if (hits.length) {
      const hid = hits[0].properties?.id;
      if (hid) {
        wsState.selectedHospital = wsState.selectedHospital === hid ? "all-core" : hid;
        renderCommuteSection();
        refreshPopWindows();
        updateAllCardCommutes();
        drawMapLayers();
        return true;
      }
    }
  }
  return false;
}

export function open(id = "") {
  closeLeft();
  closeRight();
  wsState.open = true;
  document.body.classList.add("ws-open");
  fetchWorksheet(id);
}

export function close() {
  if (!wsState.open) return false;
  wsState.open = false;
  wsState.pickMapMode = false;
  closeSSE();
  for (const w of activeWins.values()) w.el.remove();
  activeWins.clear();
  if (taskbarEl) taskbarEl.hidden = true;
  if (snapGhost) snapGhost.hidden = true;
  document.body.classList.remove("ws-open");
  delete document.body.dataset.wsLayout;
  if (ctx.map) {
    ctx.map.getCanvas().style.cursor = "";
    drawMapLayers();
    try { ctx.map.resize(); } catch {}
  }
  if (state.tool?.id === "worksheets") set("tool", null);
  return true;
}

export function install() {
  if (installed) return;
  installed = true;
  afterStyle((map) => drawMapLayers(map), 72);
  on("leftPanel", (id) => { if (id && wsState.open && isPhone()) close(); });
}

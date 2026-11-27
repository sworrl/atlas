// Property Command Center & Due-Diligence Studio (`places/property-suite.js`)
//
// Full-featured interactive property & homestead planning suite for any saved
// Property Parcel in the user's Encrypted Local Vault.
//
// Zero-Server-PII Architecture:
// - All property data (contract terms, budgets, project tracker items, commute
//   destinations, network/camera plans, site footprints, and notes) lives strictly
//   inside the parcel's `n.property` object in the local WebCrypto AES-256-GCM
//   vault on the user's PC.
// - Enhances traditional property analysis with live Atlas capabilities:
//   3DEP elevation & terrain grading, 360° horizon & solar/lunar sky paths,
//   "Look Towards / View From Here" geodesic sightlines, OSRM multi-route
//   commute economics, RF link path profiling, and site footprint drawing.

import { state, ctx } from "../core/state.js";
import { el, esc, nf, copyText, download, haversine } from "../core/util.js";
import { api, sci } from "../core/api.js";
import { format } from "../core/coords.js";
import { fmtDist, fmtElev, compassPoint, fmtDeg } from "../core/units.js";
import { openModal, closeModal, closeRight } from "../ui/panels.js";
import { flyTo } from "../map/nav.js";
import { toast } from "../ui/toast.js";
import { centroid } from "../ui/card.js";
import * as S from "./store.js";

const fmtUSD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const fmtUSDc = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });

// ---------- Pure Finance & Amortization Math ----------

export function solveImpliedAPR(pv, pmt, n) {
  if (pv <= 0 || pmt <= 0 || n <= 0) return 0;
  if (pmt * n <= pv) return 0;
  let r = 0.005;
  for (let i = 0; i < 80; i++) {
    const pow = Math.pow(1 + r, -n);
    const f = (pmt * (1 - pow)) / r - pv;
    const df = pmt * (((pow * n) / (1 + r)) / r - (1 - pow) / (r * r));
    const next = r - f / df;
    if (!Number.isFinite(next) || next < 0) break;
    if (Math.abs(next - r) < 1e-8) {
      r = next;
      break;
    }
    r = next;
  }
  return r * 12;
}

export function buildAmortSchedule(principal, monthlyRate, pmt, extra = 0, termMonths = 84) {
  const out = [];
  let bal = principal;
  let cumInterest = 0;
  let cumPrincipal = 0;
  const cap = Math.max(termMonths * 4, 120);
  for (let m = 1; m <= cap && bal > 0.01; m++) {
    const interest = bal * monthlyRate;
    let principalPay = pmt + extra - interest;
    if (principalPay <= 0) principalPay = pmt;
    if (principalPay > bal) principalPay = bal;
    bal = Math.max(0, bal - principalPay);
    cumInterest += interest;
    cumPrincipal += principalPay;
    out.push({
      month: m,
      balance: Math.round(bal),
      interest: Math.round(interest),
      principal: Math.round(principalPay),
      cumInterest: Math.round(cumInterest),
      cumPrincipal: Math.round(cumPrincipal),
    });
  }
  return out;
}

export function defaultPropertyModel(existing = {}) {
  const fin = existing.financing || {};
  const b = existing.budget || {};
  const comm = existing.commute || {};
  const net = existing.network || {};
  return {
    apn: existing.apn || "",
    county: existing.county || "",
    state: existing.state || "",
    deedBook: existing.deedBook || "",
    owner: existing.owner || "",
    zoning: existing.zoning || "",
    utilities: existing.utilities || "",
    accessRoad: existing.accessRoad || "",
    waterRights: existing.waterRights || "",
    cornerPins: existing.cornerPins || "",
    acres_label: existing.acres_label || "",
    climateZone: existing.climateZone || "",
    financing: {
      cashPrice: fin.cashPrice ?? 0,
      down: fin.down ?? 0,
      doc: fin.doc ?? 0,
      monthly: fin.monthly ?? 0,
      termMonths: fin.termMonths ?? 60,
      extraPrincipal: fin.extraPrincipal ?? 0,
      targetPayoff: fin.targetPayoff || "",
    },
    budget: {
      dwelling: b.dwelling ?? 0,
      power: b.power ?? 0,
      water: b.water ?? 0,
      garage: b.garage ?? 0,
      earthwork: b.earthwork ?? 0,
      septic: b.septic ?? 0,
      specialty: b.specialty ?? 0,
      amenities: b.amenities ?? 0,
      softCosts: b.softCosts ?? 0,
      tech: b.tech ?? 0,
    },
    commute: {
      vehicle: comm.vehicle || "Primary Vehicle",
      mpg: comm.mpg ?? 22,
      fuelPrice: comm.fuelPrice ?? 3.25,
      parkingPerDay: comm.parkingPerDay ?? 0,
      tripsPerWeek: comm.tripsPerWeek ?? 4,
      weeksPerYear: comm.weeksPerYear ?? 48,
      selectedDestId: comm.selectedDestId || "",
      destinations: Array.isArray(comm.destinations) ? comm.destinations : [],
    },
    network: {
      cams: net.cams ?? 0,
      solarLoKwh: net.solarLoKwh ?? 0,
      solarHiKwh: net.solarHiKwh ?? 0,
      bankLoKwh: net.bankLoKwh ?? 0,
      bankHiKwh: net.bankHiKwh ?? 0,
      starlinkWatts: net.starlinkWatts ?? 0,
      includeStarlink: net.includeStarlink ?? false,
    },
    trackerItems: Array.isArray(existing.trackerItems) && existing.trackerItems.length ? existing.trackerItems : defaultTrackerItems(),
    schools: Array.isArray(existing.schools) ? existing.schools : [],
    ...existing,
  };
}

export function defaultTrackerItems() {
  const all = ["live_in", "airbnb", "rv_park", "mixed"];
  return [
    { id: "t1", category: "Site", name: "Boundary survey & rough grading", status: "planned", cost_low: 0, cost_high: 0, actual_cost: 0, phase: "phase1_essential", scenarios: all, notes: "Topographic survey, boundary markers, and drainage grading." },
    { id: "t2", category: "Site", name: "Primary driveway & perimeter gate", status: "planned", cost_low: 0, cost_high: 0, actual_cost: 0, phase: "phase1_essential", scenarios: all, notes: "Access clearing, culvert/base course, and entry gate." },
    { id: "t3", category: "Permits", name: "Zoning, septic & building permits", status: "planned", cost_low: 0, cost_high: 0, actual_cost: 0, phase: "phase1_essential", scenarios: all, notes: "Local jurisdiction review, percolation test, and utility permits." },
    { id: "t4", category: "Structure", name: "Workshop / utility building", status: "planned", cost_low: 0, cost_high: 0, actual_cost: 0, phase: "phase1_essential", scenarios: all, notes: "Initial storage and staging structure." },
    { id: "t5", category: "Power", name: "Primary electrical / solar & battery system", status: "planned", cost_low: 0, cost_high: 0, actual_cost: 0, phase: "phase2_buildout", scenarios: all, notes: "Utility interconnect or solar PV + storage sizing." },
    { id: "t6", category: "Water", name: "Water supply, filtration & storage", status: "planned", cost_low: 0, cost_high: 0, actual_cost: 0, phase: "phase2_buildout", scenarios: all, notes: "Well/municipal tap, storage cisterns, and treatment." },
    { id: "t7", category: "Septic", name: "Wastewater / septic system", status: "planned", cost_low: 0, cost_high: 0, actual_cost: 0, phase: "phase2_buildout", scenarios: all, notes: "Permitted septic or greywater treatment loop." },
    { id: "t8", category: "Structure", name: "Primary residence construction", status: "planned", cost_low: 0, cost_high: 0, actual_cost: 0, phase: "phase2_buildout", scenarios: ["live_in", "mixed"], notes: "Main structure foundation, shell, and mechanical systems." },
  ];
}

// ---------- Open Full-Screen / Wide Property Command Center Modal ----------

export function openPropertySuite(nodeId, initialTab = "overview") {
  const n = S.node(nodeId);
  if (!n) {
    toast("Property parcel not found in local vault.");
    return;
  }
  n.property = defaultPropertyModel(n.property || {});
  const ll = centroid(n.geometry) || [0, 0];

  let activeTab = initialTab;
  let contentHost = null;
  let tabBarHost = null;

  const TABS = [
    { id: "overview", label: "Overview & ROI" },
    { id: "siteplan", label: "Site Plan & Parcels" },
    { id: "build", label: "Build & Bids" },
    { id: "designer", label: "Layout Designer" },
    { id: "systems", label: "Plants & Water" },
    { id: "financing", label: "Financing & Payoff" },
    { id: "earthship", label: "Build Benchmarks" },
    { id: "offgrid", label: "Off-Grid & Utilities" },
    { id: "network", label: "Network & Power" },
    { id: "commute", label: "Commute & Routes" },
    { id: "tracker", label: "Project Tracker" },
    { id: "permits", label: "Permits & Zoning" },
    { id: "terrain", label: "3D Sightlines & Planner" },
  ];

  openModal(`${n.name} - Property Plan (Local Vault)`, (b) => {
    const modalCard = b.closest(".modal-card");
    if (modalCard) {
      modalCard.style.maxWidth = "1060px";
      modalCard.style.width = "95vw";
    }

    // Header Banner
    const prop = n.property;
    const headerBanner = el("div", {
      style: {
        padding: "12px 14px",
        borderRadius: "10px",
        background: "linear-gradient(135deg, color-mix(in srgb, #10b981 16%, var(--panel2)), color-mix(in srgb, #f59e0b 12%, var(--panel)))",
        border: "1px solid color-mix(in srgb, #10b981 40%, var(--line))",
        marginBottom: "10px",
      },
    },
      el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "8px" } },
        el("div",
          el("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
            el("strong", { style: { fontSize: "16px" } }, n.name),
            el("span.pill", { style: { background: "#10b981", color: "#052e16", fontWeight: "700", fontSize: "11px" } }, prop.acres_label || "10.0 Acres"),
            el("span.pill", { style: { fontSize: "11px" } }, "🛡️ Local-Only Encrypted Profile"),
          ),
          el("div.muted", { style: { fontSize: "12px", marginTop: "3px" } },
            `${prop.county ? prop.county + " County, " : ""}${prop.state || "NM"} · GPS ${ll[1].toFixed(5)}, ${ll[0].toFixed(5)} · APN: ${prop.apn || "—"}`,
          ),
        ),
        el("div.actions", { style: { margin: "0" } },
          el("button.btn.small", {
            type: "button",
            onclick: () => {
              closeModal();
              flyTo({ center: ll, zoom: 16.5, pitch: 50, bearing: -15 });
            },
          }, "Fly to Parcel in 3D"),
          el("button.btn.small", {
            type: "button",
            onclick: () => {
              closeModal();
              import("../tools/look-towards.js").then((lt) => lt.lookTowardsTarget(ll, n.name));
            },
          }, "Look Towards Property"),
          el("button.btn.small", {
            type: "button",
            onclick: () => {
              closeModal();
              import("../tools/look-towards.js").then((lt) => lt.openFromObserver(ll, n.name));
            },
          }, "View From Property"),
        ),
      ),
    );

    tabBarHost = el("div", {
      role: "tablist",
      style: {
        display: "flex",
        gap: "5px",
        flexWrap: "wrap",
        borderBottom: "1px solid var(--line)",
        paddingBottom: "8px",
        marginBottom: "12px",
      },
    });
    contentHost = el("div", { style: { minHeight: "420px" } });

    const renderTabs = () => {
      tabBarHost.innerHTML = "";
      for (const t of TABS) {
        const isAct = activeTab === t.id;
        tabBarHost.append(
          el("button", {
            type: "button",
            role: "tab",
            "aria-selected": isAct ? "true" : "false",
            style: {
              padding: "6px 10px",
              borderRadius: "6px",
              border: isAct ? "1px solid var(--accent)" : "1px solid var(--line)",
              background: isAct ? "var(--accent)" : "var(--panel2)",
              color: isAct ? "#fff" : "var(--fg)",
              fontWeight: isAct ? "600" : "500",
              fontSize: "12px",
              cursor: "pointer",
            },
            onclick: () => {
              activeTab = t.id;
              renderTabs();
              renderActiveTab();
            },
          }, t.label),
        );
      }
    };

    const renderActiveTab = () => {
      contentHost.innerHTML = "";
      if (activeTab === "overview") renderOverviewTab(contentHost, n, ll);
      else if (activeTab === "siteplan") renderSitePlanTab(contentHost, n, ll);
      else if (activeTab === "build") renderBuildTab(contentHost, n, ll);
      else if (activeTab === "designer") renderDesignerTab(contentHost, n, ll);
      else if (activeTab === "systems") renderSystemsTab(contentHost, n, ll);
      else if (activeTab === "financing") renderFinancingTab(contentHost, n);
      else if (activeTab === "earthship") renderEarthshipBuildTab(contentHost, n);
      else if (activeTab === "offgrid") renderOffGridUtilitiesTab(contentHost, n);
      else if (activeTab === "network") renderNetworkTab(contentHost, n);
      else if (activeTab === "commute") renderCommuteTab(contentHost, n, ll);
      else if (activeTab === "tracker") renderTrackerTab(contentHost, n);
      else if (activeTab === "permits") renderPermitsZoningSchoolsTab(contentHost, n, ll);
      else if (activeTab === "terrain") renderAtlasTerrainPlannerTab(contentHost, n, ll);
    };

    b.append(headerBanner, tabBarHost, contentHost);
    renderTabs();
    renderActiveTab();
  });
}

function kpiCard(label, value, sub = "", color = "var(--accent)") {
  return el("div", {
    style: {
      padding: "9px 11px",
      borderRadius: "8px",
      background: "var(--panel2)",
      border: "1px solid var(--line)",
      borderLeft: `3px solid ${color}`,
    },
  },
    el("div.muted", { style: { fontSize: "10.5px", textTransform: "uppercase", letterSpacing: "0.05em" } }, label),
    el("div", { style: { fontSize: "16px", fontWeight: "700", marginTop: "2px", color } }, value),
    sub ? el("div.muted", { style: { fontSize: "11px", marginTop: "2px" } }, sub) : null,
  );
}

// ---------- 1. OVERVIEW & ROI TAB ----------

function renderOverviewTab(host, n, ll) {
  const p = n.property;
  const fin = p.financing;
  const b = p.budget;

  const principal = Math.max(0, fin.cashPrice - fin.down);
  const apr = solveImpliedAPR(principal, fin.monthly, fin.termMonths);
  const totalPayments = fin.down + fin.monthly * fin.termMonths + fin.doc;
  const premium = Math.max(0, totalPayments - fin.cashPrice - fin.doc);
  const cashPaid = fin.down + fin.doc;
  const buildTotal = Object.values(b).reduce((s, v) => s + (Number(v) || 0), 0);
  const allIn = totalPayments + buildTotal;

  const baseSched = buildAmortSchedule(principal, apr / 12, fin.monthly, 0, fin.termMonths);
  const fastSched = buildAmortSchedule(principal, apr / 12, fin.monthly, fin.extraPrincipal || 0, fin.termMonths);

  // 10-year land appreciation (4%/yr)
  let landVal10 = fin.cashPrice;
  for (let y = 1; y <= 10; y++) landVal10 *= 1.04;
  const apprec10 = Math.round(landVal10 - fin.cashPrice);

  host.append(
    el("div", {
      style: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(155px, 1fr))",
        gap: "8px",
        marginBottom: "12px",
      },
    },
      kpiCard("List Cash Price", fmtUSD.format(fin.cashPrice), `Down+Doc Paid: ${fmtUSD.format(cashPaid)}`, "#10b981"),
      kpiCard("Contract Stream", `${fmtUSD.format(fin.monthly)} / mo`, `${fin.termMonths} mo · Total ${fmtUSD.format(totalPayments)}`, "#f59e0b"),
      kpiCard("Implied APR", `${(apr * 100).toFixed(2)}%`, `Financing premium: ${fmtUSD.format(premium)}`, "#ef4444"),
      kpiCard("Accelerated Payoff", `${fastSched.length} mo`, `+${fmtUSD.format(fin.extraPrincipal || 0)}/mo extra (${fin.targetPayoff || "-"})`, "#10b981"),
      kpiCard("Build + Fit-Out Budget", fmtUSD.format(buildTotal), "Earthship + Solar + Well + Shop", "#3b82f6"),
      kpiCard("All-In Capital", fmtUSD.format(allIn), `10-Yr Land Apprec (+4%/yr): +${fmtUSD.format(apprec10)}`, "#a855f7"),
    ),
  );

  // Visual Amortization & Budget Breakdown Canvas
  const canvasWrap = el("div", {
    style: {
      display: "grid",
      gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))",
      gap: "12px",
      marginBottom: "12px",
    },
  });

  // Left card: Amortization Curve Canvas
  const amortCanvas = el("canvas", { width: 440, height: 190, style: { width: "100%", height: "190px", display: "block" } });
  const amortCard = el("div", { style: { padding: "10px 12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)" } },
    el("strong", { style: { fontSize: "13px", display: "block", marginBottom: "6px" } },
      `Amortization: Baseline (${baseSched.length} mo) vs +${fmtUSD.format(fin.extraPrincipal || 0)}/mo (${fastSched.length} mo)`,
    ),
    amortCanvas,
  );

  // Right card: Build Budget Horizontal Bars
  const budgetEntries = [
    ["Dwelling (Earthship)", b.dwelling, "#3b82f6"],
    ["Solar PV + LiFePO4", b.power, "#f59e0b"],
    ["Garage / Shop", b.garage, "#10b981"],
    ["Well + Cisterns", b.water, "#06b6d4"],
    ["Earthwork & Road", b.earthwork, "#eab308"],
    ["Septic / Botanical", b.septic, "#22c55e"],
    ["Specialty", b.specialty, "#a855f7"],
    ["Amenities", b.amenities, "#ec4899"],
    ["Soft Costs & Survey", b.softCosts, "#94a3b8"],
    ["Network & Cameras", b.tech, "#6366f1"],
  ];
  const budgetBars = el("div", { style: { display: "flex", flexDirection: "column", gap: "5px" } });
  for (const [lbl, val, col] of budgetEntries) {
    const pct = buildTotal > 0 ? Math.round((val / buildTotal) * 100) : 0;
    budgetBars.append(
      el("div", { style: { fontSize: "11.5px" } },
        el("div", { style: { display: "flex", justifyContent: "space-between", marginBottom: "2px" } },
          el("span", lbl),
          el("strong.mono", `${fmtUSD.format(val)} (${pct}%)`),
        ),
        el("div", { style: { height: "6px", background: "var(--panel)", borderRadius: "3px", overflow: "hidden" } },
          el("div", { style: { width: `${pct}%`, height: "100%", background: col } }),
        ),
      ),
    );
  }
  const budgetCard = el("div", { style: { padding: "10px 12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)" } },
    el("strong", { style: { fontSize: "13px", display: "block", marginBottom: "6px" } },
      `🏗️ Build Budget Breakdown — ${fmtUSD.format(buildTotal)} Total`,
    ),
    budgetBars,
  );

  canvasWrap.append(amortCard, budgetCard);
  host.append(canvasWrap);

  requestAnimationFrame(() => drawAmortChart(amortCanvas, baseSched, fastSched, principal));

  // Parcel Metadata & Operating Principle
  const kv = el("div.kv",
    el("span", "APNs (Combined)"), el("span.mono", p.apn || "—"),
    el("span", "Access"), el("span", p.accessRoad || "-"),
    el("span", "Zoning"), el("span", p.zoning || "—"),
    el("span", "Climate"), el("span", p.climateZone || "—"),
    el("span", "Utilities Principle"), el("span", p.utilities || "—"),
    el("span", "Water Rights"), el("span", p.waterRights || "—"),
  );
  host.append(
    el("h3", "Parcel Record & Operating Principle"),
    kv,
    el("div.note", { style: { marginTop: "10px" } },
      el("strong", "Local Vault Storage:"),
      " Parcel records, financial assumptions, structures, and site plans are stored exclusively in the browser's encrypted IndexedDB vault.",
    ),
  );
}

function drawAmortChart(canvas, baseSched, fastSched, maxPrincipal) {
  const c = canvas.getContext("2d");
  if (!c) return;
  const W = canvas.width, H = canvas.height;
  c.clearRect(0, 0, W, H);
  const padL = 52, padR = 14, padT = 14, padB = 26;
  const cw = W - padL - padR, ch = H - padT - padB;
  const maxMo = Math.max(baseSched.length, fastSched.length, 1);
  const maxY = Math.max(maxPrincipal, 1000);

  const xOf = (m) => padL + (m / maxMo) * cw;
  const yOf = (v) => padT + ch - (v / maxY) * ch;

  c.strokeStyle = "rgba(148,163,184,0.18)";
  c.fillStyle = "#94a3b8";
  c.font = "10px ui-monospace, monospace";
  for (let i = 0; i <= 4; i++) {
    const val = (maxY * i) / 4;
    const y = yOf(val);
    c.beginPath(); c.moveTo(padL, y); c.lineTo(W - padR, y); c.stroke();
    c.fillText(`$${Math.round(val / 1000)}k`, 6, y + 3);
  }

  // Baseline curve (Red)
  c.beginPath();
  c.moveTo(xOf(0), yOf(maxPrincipal));
  for (const r of baseSched) c.lineTo(xOf(r.month), yOf(r.balance));
  c.strokeStyle = "#ef4444";
  c.lineWidth = 2.2;
  c.stroke();

  // Fast curve (Green)
  c.beginPath();
  c.moveTo(xOf(0), yOf(maxPrincipal));
  for (const r of fastSched) c.lineTo(xOf(r.month), yOf(r.balance));
  c.strokeStyle = "#10b981";
  c.lineWidth = 2.5;
  c.stroke();

  c.fillStyle = "#ef4444";
  c.fillText(`● Baseline (${baseSched.length} mo)`, padL + 8, padT + 12);
  c.fillStyle = "#10b981";
  c.fillText(`● Accelerated (${fastSched.length} mo)`, padL + 145, padT + 12);
  c.fillStyle = "#94a3b8";
  c.fillText("Month 0", padL, H - 6);
  c.fillText(`Month ${maxMo}`, W - padR - 55, H - 6);
}

// ---------- 2. FINANCING & ACCELERATED PAYOFF TAB ----------

// ---------- SITE PLAN & PARCELS TAB ----------

function rectAt(center, widthFt, depthFt, rotationDeg = 0) {
  const [lon, lat] = center;
  const mPerDegLat = 111132.92 - 559.82 * Math.cos(2 * lat * Math.PI / 180) + 1.175 * Math.cos(4 * lat * Math.PI / 180);
  const mPerDegLon = 111412.84 * Math.cos(lat * Math.PI / 180) - 93.5 * Math.cos(3 * lat * Math.PI / 180);
  const hw = Number(widthFt || 0) * 0.3048 / 2, hd = Number(depthFt || 0) * 0.3048 / 2;
  const th = Number(rotationDeg || 0) * Math.PI / 180;
  const ring = [[-hw, -hd], [-hw, hd], [hw, hd], [hw, -hd], [-hw, -hd]].map(([x, y]) => {
    const xr = x * Math.cos(th) - y * Math.sin(th);
    const yr = x * Math.sin(th) + y * Math.cos(th);
    return [ +(lon + xr / mPerDegLon).toFixed(7), +(lat + yr / mPerDegLat).toFixed(7) ];
  });
  return { type: "Polygon", coordinates: [ring] };
}

function renderSitePlanTab(host, n, ll) {
  host.innerHTML = "";
  const p = n.property || {};
  const parcels = Array.isArray(p.parcels) ? p.parcels : [];
  const structures = Array.isArray(p.structures) ? p.structures : [];
  const totalAcres = p.totalAcres ?? parcels.reduce((s, x) => s + (Number(x.acres) || 0), 0);

  const kpi = (lbl, val, sub, col = "var(--accent)") => el("div", {
    style: { padding: "10px 12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)", borderLeft: `3px solid ${col}` },
  }, el("div.muted", { style: { fontSize: "10.5px", textTransform: "uppercase", letterSpacing: "0.05em" } }, lbl),
     el("div", { style: { fontSize: "17px", fontWeight: "700", color: col, marginTop: "2px" } }, val),
     sub ? el("div.muted", { style: { fontSize: "11px", marginTop: "2px" } }, sub) : null);

  host.append(el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px", marginBottom: "10px" } },
    kpi("Parcels", nf(parcels.length), p.block ? `Block ${p.block}${p.lots ? " · Lots " + p.lots : ""}` : "Parcel boundaries", "#10b981"),
    kpi("Deeded / GIS Acres", `${Number(totalAcres).toFixed(2)} ac`, `${nf(p.totalSqft || 0)} sq ft (GIS)`, "#3b82f6"),
    kpi("Assessed Value", fmtUSD.format(p.totalValue || 0), `Tax ${fmtUSD.format(p.totalTax || 0)}/yr`, "#f59e0b"),
    kpi("Parcel Perimeter", `${nf(p.totalPerimeter_ft || 0)} ft`, p.platBook ? `Plat ${p.platBook}${p.unit ? " · Unit " + p.unit : ""}` : "", "#a855f7"),
  ));

  // Colorway picker
  const cwSel = el("select", {
    onchange: (e) => {
      p.colorway = e.target.value;
      S.changed();
      host.querySelectorAll("[data-parcel-swatch]").forEach((x, i) => { x.style.background = S.parcelColor(p, i, parcels.length); });
    },
  }, ...Object.entries(S.COLORWAYS).map(([id, cw]) => el("option", { value: id, selected: (p.colorway || "sage") === id }, cw.name)));
  host.append(el("div", { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", marginBottom: "10px" } },
    el("strong", { style: { fontSize: "13px" } }, "Parcel colourway"),
    cwSel,
    el("small.muted", "Each adjacent lot gets the next step in the gradient; the map updates immediately."),
    el("button.primary", { type: "button", onclick: () => {
      const st = structures.find((s) => s.category !== "Berm") || structures[0];
      closeModal();
      flyTo({ center: st?.center || ll, zoom: 18.4, pitch: 58, bearing: -25 });
    } }, "Fly to 3D site"),
    el("button", { type: "button", onclick: () => {
      import("../time/clock.js").then((m) => {
        const d = new Date();
        m.setClock(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 17, 0, 0), "daylight");
        toast("Daylight set to ~10:00 at the property.");
      });
    } }, "☀️ Daylight"),
    el("button", { type: "button", onclick: () => {
      closeModal();
      import("../map/walk.js").then((m) => m.start(ll));
    } }, "🚶 Walk the property"),
  ));

  // Parcel table
  const ptbl = el("table.t-compact",
    el("thead", el("tr", el("th", ""), el("th", "Lot"), el("th", "UPC / Account"), el("th", "Acres"), el("th", "Dimensions"), el("th", "Perimeter"), el("th", "Owner"), el("th", "Value / Tax"), el("th", "Legal"))),
  );
  const ptb = el("tbody");
  parcels.forEach((pa, i) => {
    const sw = el("span", { "data-parcel-swatch": "1", style: { display: "inline-block", width: "12px", height: "12px", borderRadius: "3px", background: S.parcelColor(p, i, parcels.length), border: "1px solid rgba(0,0,0,.2)" } });
    ptb.append(el("tr",
      el("td", sw),
      el("td", el("strong", pa.lot), el("br"), el("small.muted", `Blk ${pa.block}`)),
      el("td.mono", pa.upc, el("br"), el("small.muted", pa.account || "")),
      el("td.mono", Number(pa.acres || 0).toFixed(2)),
      el("td.mono", `${nf(pa.width_ft || 0)} × ${nf(pa.depth_ft || 0)} ft`),
      el("td.mono", `${nf(pa.perimeter_ft || 0)} ft`),
      el("td", pa.owner || "—", el("br"), el("small.muted", pa.ownerAddress || "")),
      el("td.mono", fmtUSD.format(pa.value || 0), el("br"), el("small.muted", `${fmtUSD.format(pa.tax || 0)}/yr`)),
      el("td", el("small", pa.legal || ""), el("br"), el("small.muted", `Plat ${pa.plat || "A-128"} · RevYr ${pa.revYear || "1961"}`)),
    ));
  });
  ptbl.append(ptb);
  host.append(el("h3", "County Parcel Record (per lot)"), el("div", { style: { overflowX: "auto" } }, ptbl));

  // Structures table
  host.append(el("h3", "Planned Structures & Site Works"));
  const stbl = el("table.t-compact",
    el("thead", el("tr", el("th", "Structure"), el("th", "Category"), el("th", "Lot"), el("th", "Width ft"), el("th", "Depth ft"), el("th", "Height ft"), el("th", "Rot°"), el("th", "Status"), el("th", "Cost"), el("th", "Actions"))),
  );
  const stb = el("tbody");
  let structuresDirty = false;
  const commit = () => { S.changed(); structuresDirty = true; };
  structures.forEach((st, idx) => {
    const nameIn = el("input", { type: "text", value: st.name || "", style: { width: "190px" }, oninput: (e) => { st.name = e.target.value; commit(); } });
    const catIn = el("input", { type: "text", value: st.category || "", style: { width: "80px" }, oninput: (e) => { st.category = e.target.value; commit(); } });
    const lotIn = el("input", { type: "number", value: st.lot || 1, min: 1, max: 10, style: { width: "48px" }, onchange: (e) => {
      st.lot = +e.target.value;
      const pa = parcels.find((x) => Number(x.lot) === st.lot);
      if (pa && st.geometry && st.geometry.type === "Polygon") { st.center = pa.centroid; st.geometry = rectAt(st.center, st.width_ft, st.depth_ft, st.rotation_deg); }
      commit();
    } });
    const wIn = el("input", { type: "number", value: st.width_ft || 0, min: 0, step: 1, style: { width: "60px" }, onchange: (e) => {
      st.width_ft = +e.target.value;
      if (st.geometry && st.geometry.type === "Polygon") st.geometry = rectAt(st.center || ll, st.width_ft, st.depth_ft, st.rotation_deg);
      commit();
    } });
    const dIn = el("input", { type: "number", value: st.depth_ft || 0, min: 0, step: 1, style: { width: "60px" }, onchange: (e) => {
      st.depth_ft = +e.target.value;
      if (st.geometry && st.geometry.type === "Polygon") st.geometry = rectAt(st.center || ll, st.width_ft, st.depth_ft, st.rotation_deg);
      commit();
    } });
    const rIn = el("input", { type: "number", value: st.rotation_deg || 0, min: -180, max: 180, step: 1, style: { width: "55px" }, onchange: (e) => {
      st.rotation_deg = +e.target.value;
      if (st.geometry && st.geometry.type === "Polygon") st.geometry = rectAt(st.center || ll, st.width_ft, st.depth_ft, st.rotation_deg);
      commit();
    } });
    const hIn = el("input", { type: "number", value: st.height_ft || 0, min: 0, step: 1, style: { width: "55px" }, onchange: (e) => { st.height_ft = +e.target.value; commit(); } });
    const statusSel = el("select", { style: { width: "90px" }, onchange: (e) => { st.status = e.target.value; commit(); } },
      ...["planned", "permitted", "building", "done", "deferred"].map((v) => el("option", { value: v, selected: (st.status || "planned") === v }, v)));
    const costIn = el("input", { type: "number", value: st.cost || 0, min: 0, step: 100, style: { width: "90px" }, onchange: (e) => { st.cost = +e.target.value; commit(); } });
    const actions = el("div", { style: { display: "flex", gap: "4px" } },
      el("button.btn.small", { type: "button", onclick: () => flyTo({ center: st.center || ll, zoom: 18.5 }) }, "Fly"),
      el("button.btn.small", { type: "button", onclick: () => { structures.splice(idx, 1); S.changed(); renderSitePlanTab(host, n, ll); } }, "Delete"),
    );
    stb.append(el("tr",
      el("td", nameIn, el("div", { style: { marginTop: "3px" } }, el("input", { type: "text", value: st.notes || "", placeholder: "Builder notes / spec", style: { width: "100%", fontSize: "11px" }, oninput: (e) => { st.notes = e.target.value; commit(); } }))),
      el("td", catIn), el("td", lotIn), el("td", wIn), el("td", dIn), el("td", hIn), el("td", rIn), el("td", statusSel), el("td", costIn), el("td", actions),
    ));
  });
  stbl.append(stb);
  host.append(el("div", { style: { overflowX: "auto" } }, stbl));

  const stTotal = structures.reduce((s, x) => s + (Number(x.cost) || 0), 0);
  host.append(el("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", margin: "8px 0" } },
    el("button.primary", { type: "button", onclick: () => {
      const pa = parcels[0] || { centroid: ll, lot: 1 };
      const st = { id: "st_" + Date.now().toString(36), name: "New structure", category: "Structure", lot: pa.lot || 1, width_ft: 20, depth_ft: 20, rotation_deg: 0, color: "#f59e0b", cost: 0, status: "planned", notes: "", center: pa.centroid || ll };
      st.geometry = rectAt(st.center, st.width_ft, st.depth_ft, 0);
      structures.push(st); S.changed(); renderSitePlanTab(host, n, ll);
    } }, "＋ Add structure"),
    el("span.muted", { style: { fontSize: "12px" } }, `Structures total ${fmtUSD.format(stTotal)} · edits save to your encrypted vault immediately`),
  ));

  // Export builder package
  const slug = (n.name || "property").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
  const parcelFC = () => ({
    type: "FeatureCollection",
    features: parcels.map((pa) => ({ type: "Feature", id: `lot${pa.lot}`, geometry: pa.geometry, properties: { lot: pa.lot, block: pa.block, upc: pa.upc, account: pa.account, acres: pa.acres, sqft: pa.sqft, width_ft: pa.width_ft, depth_ft: pa.depth_ft, perimeter_ft: pa.perimeter_ft, owner: pa.owner, legal: pa.legal, value: pa.value, tax: pa.tax } }))
      .concat(structures.map((st) => ({ type: "Feature", id: st.id, geometry: st.geometry, properties: { name: st.name, category: st.category, lot: st.lot, width_ft: st.width_ft, depth_ft: st.depth_ft, height_ft: st.height_ft, rotation_deg: st.rotation_deg, status: st.status, cost: st.cost, notes: st.notes } }))),
  });
  const csv = (rows, headers) => [headers.join(","), ...rows.map((r) => headers.map((h) => `"${String(r[h] ?? "").replace(/"/g, '""')}"`).join(","))].join("\n");
  const builderHTML = () => {
    const rows = parcels.map((pa) => `<tr><td>${esc(pa.lot)}</td><td>${esc(pa.upc)}</td><td>${esc(pa.account || "")}</td><td>${Number(pa.acres || 0).toFixed(2)}</td><td>${nf(pa.width_ft || 0)} × ${nf(pa.depth_ft || 0)} ft</td><td>${nf(pa.perimeter_ft || 0)} ft</td><td>${esc(pa.owner || "")}</td><td>${esc(pa.legal || "")}</td></tr>`).join("");
    const srows = structures.map((st) => `<tr><td>${esc(st.name)}</td><td>${esc(st.category)}</td><td>${esc(st.lot)}</td><td>${nf(st.width_ft || 0)} × ${nf(st.depth_ft || 0)} ft</td><td>${nf(st.height_ft || 0)} ft</td><td>${esc(st.status)}</td><td>${fmtUSD.format(st.cost || 0)}</td><td>${esc(st.notes || "")}</td></tr>`).join("");
    const budget = Object.entries(p.budget || {}).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${fmtUSD.format(v || 0)}</td></tr>`).join("");
    return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(n.name)} — Builder Package</title>
<style>body{font:13px/1.45 system-ui,Segoe UI,Arial;margin:28px;color:#111}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:22px 0 6px;border-bottom:1px solid #ccc;padding-bottom:3px}table{width:100%;border-collapse:collapse;margin:6px 0 12px}th,td{border:1px solid #ccc;padding:5px 7px;text-align:left;vertical-align:top}th{background:#f1f1f1}small{color:#555}.k{display:flex;gap:18px;flex-wrap:wrap;margin:8px 0}.k div{border:1px solid #ddd;padding:6px 10px;border-radius:6px}@media print{body{margin:10mm}}</style></head><body>
<h1>${esc(n.name)}</h1>
<div class="k"><div><b>Owner</b><br>${esc(p.owner || "")}</div><div><b>Owner address</b><br>${esc(p.ownerAddress || "")}</div><div><b>Jurisdiction</b><br>${esc([p.county, p.state].filter(Boolean).join(", ") || "-")}</div><div><b>Parcels</b><br>${parcels.length} · ${Number(totalAcres).toFixed(2)} ac</div><div><b>Plat / Block</b><br>${esc(p.platBook || "-")} · Block ${esc(p.block || "-")}</div></div>
<h2>Parcel record</h2><table><thead><tr><th>Lot</th><th>UPC</th><th>Account</th><th>Acres</th><th>Dimensions</th><th>Perimeter</th><th>Owner</th><th>Legal</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Planned structures & site works</h2><table><thead><tr><th>Structure</th><th>Category</th><th>Lot</th><th>Size</th><th>Height</th><th>Status</th><th>Cost</th><th>Builder notes</th></tr></thead><tbody>${srows}</tbody></table>
<h2>Budget roll-up</h2><table><tbody>${budget}</tbody></table>
<h2>Notes</h2><p>${esc(p.structuresNote || "")}</p><p>${esc(n.notes || "")}</p>
<p><small>Generated from the Atlas encrypted local vault on ${new Date().toLocaleString()}. Parcel geometry and ownership from ${esc(p.parcelSource || "local county GIS")}. Verify setbacks, access, and utilities with the local jurisdiction before construction.</small></p>
</body></html>`;
  };
  host.append(el("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "12px" } },
    el("button.btn.small", { type: "button", onclick: () => download(`${slug}-parcels-and-structures.geojson`, JSON.stringify(parcelFC(), null, 2), "application/geo+json") }, "⬇ GeoJSON"),
    el("button.btn.small", { type: "button", onclick: () => download(`${slug}-parcels.csv`, csv(parcels, ["lot", "block", "upc", "account", "acres", "sqft", "width_ft", "depth_ft", "perimeter_ft", "owner", "legal", "value", "tax"]), "text/csv") }, "⬇ Parcels CSV"),
    el("button.btn.small", { type: "button", onclick: () => download(`${slug}-structures.csv`, csv(structures, ["name", "category", "lot", "width_ft", "depth_ft", "height_ft", "rotation_deg", "status", "cost", "notes"]), "text/csv") }, "⬇ Structures CSV"),
    el("button.primary", { type: "button", onclick: () => download(`${slug}-builder-package.html`, builderHTML(), "text/html") }, "📄 Builder package (printable)"),
  ));
  host.append(el("p", el("small", "The builder package opens in any browser and prints to PDF. GeoJSON imports into QGIS, CAD/GIS, or a surveyor's tools.")));
}

// ---------- BUILD & BIDS TAB ----------

function renderBuildTab(host, n, ll) {
  host.innerHTML = "";
  const p = n.property || {};
  const parcels = p.parcels || [];
  const structures = p.structures || [];
  const lineLenFt = (coords) => {
    let m = 0;
    for (let i = 0; i < (coords || []).length - 1; i++) m += haversine(coords[i], coords[i + 1]);
    return m / 0.3048;
  };
  const driveSts = structures.filter((s) => s.category === "Driveway");
  const driveFt = driveSts.reduce((a, s) => a + lineLenFt(s.geometry?.coordinates), 0);
  const driveWidth = driveSts.reduce((a, s) => a + (s.width_ft || 12), 0) / Math.max(1, driveSts.length);
  const bermFt = Number(p.berm?.total_length_ft || 0);
  const bermCy = bermFt * 156 / 27;                       // 6 ft high, 8 ft top, 3:1 slopes
  const gravelCy = driveFt * driveWidth * 0.5 / 27;
  const gravelTons = gravelCy * 1.4;
  const concreteCy = (60 * 40 + 50 * 30 + 40 * 20 + 10 * 10) * 0.5 / 27;
  const steelTons = 6 + 2.5 + 0.35 * 4 + 1.2;
  const rebarTons = concreteCy * 0.08;
  const roofSquares = 24 + 15 + 8 + 8 + 1;

  const bom = [
    { item: "Berm earthwork (6 ft × 8 ft, 3:1 slopes)", qty: bermCy, unit: "cy", rate: 8 },
    { item: "Driveway base + 6 in gravel", qty: gravelTons, unit: "ton", rate: 28 },
    { item: "Concrete slabs / footings", qty: concreteCy, unit: "cy", rate: 190 },
    { item: "Rebar / mesh", qty: rebarTons, unit: "ton", rate: 1100 },
    { item: "Structural steel (shop, carport, gates)", qty: steelTons, unit: "ton", rate: 2800 },
    { item: "Roofing", qty: roofSquares, unit: "square", rate: 450 },
  ];
  const bomTotal = bom.reduce((a, b) => a + b.qty * b.rate, 0);

  const kpi = (lbl, val, sub, col = "var(--accent)") => el("div", {
    style: { padding: "10px 12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)", borderLeft: `3px solid ${col}` },
  }, el("div.muted", { style: { fontSize: "10.5px", textTransform: "uppercase", letterSpacing: "0.05em" } }, lbl),
     el("div", { style: { fontSize: "17px", fontWeight: "700", color: col, marginTop: "2px" } }, val),
     sub ? el("div.muted", { style: { fontSize: "11px", marginTop: "2px" } }, sub) : null);

  const buildableAcres = p.buildableAcres || 0;
  host.append(el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px", marginBottom: "10px" } },
    kpi("Buildable Envelope", `${Number(buildableAcres).toFixed(2)} ac`, `Setbacks ${p.setbacks?.front_ft ?? 30} ft front · ${p.setbacks?.side_ft ?? 15} ft side · ${p.setbacks?.rear_ft ?? 25} ft rear`, "#f59e0b"),
    kpi("Berm Earthwork", `${nf(Math.round(bermCy))} cy`, `${nf(Math.round(bermFt))} ft · 6 ft × 8 ft`, "#8b5e3c"),
    kpi("Driveway Gravel", `${nf(Math.round(gravelTons))} tons`, `${nf(Math.round(driveFt))} ft · ${nf(Math.round(driveWidth))} ft wide`, "#a16207"),
    kpi("Concrete + Steel", `${nf(Math.round(concreteCy))} cy`, `${nf(steelTons.toFixed(1))} tons steel · ${nf(rebarTons.toFixed(1))} tons rebar`, "#64748b"),
    kpi("Estimated Package", fmtUSD.format(bomTotal), "Earthwork + gravel + concrete + steel + roof", "#10b981"),
  ));

  // BOM
  const tbl = el("table.t-compact",
    el("thead", el("tr", el("th", "Item"), el("th", "Quantity"), el("th", "Unit"), el("th", "Rate"), el("th", "Extended"))),
  );
  const tb = el("tbody");
  for (const b of bom) tb.append(el("tr", el("td", b.item), el("td.mono", nf(Math.round(b.qty))), el("td", b.unit), el("td.mono", fmtUSD.format(b.rate)), el("td.mono", fmtUSD.format(b.qty * b.rate))));
  tb.append(el("tr", el("td", el("strong", "Total")), el("td"), el("td"), el("td"), el("td.mono", el("strong", fmtUSD.format(bomTotal)))));
  tbl.append(tb);
  host.append(el("h3", "Material & Earthwork Takeoff"), el("div", { style: { overflowX: "auto" } }, tbl));

  // Walk / drive the property
  const drive = structures.find((s) => s.id === "st_drive_main") || driveSts[0];
  const walkBtn = el("button.primary", { type: "button", onclick: () => {
    if (!drive?.geometry) { toast("No driveway geometry to walk."); return; }
    const distM = lineLenFt(drive.geometry.coordinates) * 0.3048;
    import("../tools/journey-sim.js").then((m) => m.startDriveSimulation(
      { geometry: drive.geometry, distance_m: distM, duration_s: distM / 1.35, label: "Property walk" },
      "West Gate", "Earthship", { followHeightM: 1.7 }));
  } }, "🚶 Walk the driveway (1.7 m eye)");
  const driveBtn = el("button.btn", { type: "button", onclick: () => {
    if (!drive?.geometry) return;
    const distM = lineLenFt(drive.geometry.coordinates) * 0.3048;
    import("../tools/journey-sim.js").then((m) => m.startDriveSimulation(
      { geometry: drive.geometry, distance_m: distM, duration_s: distM / 6, label: "Property drive" },
      "West Gate", "Earthship", { followHeightM: 2.6 }));
  } }, "🚙 Drive the driveway (2.6 m)");
  host.append(el("h3", "Walk / Drive the Site"), el("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } }, walkBtn, driveBtn,
    el("small.muted", "Starts the 3D journey simulator along the main drive; Esc stops it.")));

  // Hazards & conditions
  const hazardBox = el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "8px", marginTop: "8px" } });
  host.append(el("h3", "Hazards & Conditions"), hazardBox);
  const bboxOf = () => {
    let a = [Infinity, Infinity, -Infinity, -Infinity];
    for (const pa of parcels) for (const c of (pa.geometry?.coordinates?.[0] || [])) {
      a[0] = Math.min(a[0], c[0]); a[1] = Math.min(a[1], c[1]); a[2] = Math.max(a[2], c[0]); a[3] = Math.max(a[3], c[1]);
    }
    return a;
  };
  const bb = bboxOf();
  const card = (title, body) => el("div", { style: { padding: "9px 11px", border: "1px solid var(--line)", borderRadius: "8px", background: "var(--panel2)" } }, el("strong", { style: { fontSize: "12px" } }, title), el("div", { style: { fontSize: "12px", marginTop: "3px" } }, body));
  hazardBox.append(card("NWS alerts", "Loading…"));
  hazardBox.append(card("Earthquakes (150 km)", "Loading…"));
  hazardBox.append(card("FEMA flood", el("a", { href: "https://msc.fema.gov/portal/home", target: "_blank", rel: "noopener" }, "Open FEMA flood map")));
  api(`/api/poi/layers/noaa.alerts/features?bbox=${bb[0].toFixed(4)},${bb[1].toFixed(4)},${bb[2].toFixed(4)},${bb[3].toFixed(4)}&limit=50`).then((fc) => {
    const nAlerts = (fc?.features || []).length;
    hazardBox.firstChild.replaceWith(card("NWS alerts", nAlerts ? `${nAlerts} active alert(s) intersect the property bbox` : "No active NWS alerts in the property bbox"));
  }).catch(() => hazardBox.firstChild.replaceWith(card("NWS alerts", "Alert layer unavailable")));
  const cLat = (bb[1] + bb[3]) / 2, cLon = (bb[0] + bb[2]) / 2;
  fetch(`https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&latitude=${cLat.toFixed(4)}&longitude=${cLon.toFixed(4)}&maxradiuskm=150&minmagnitude=2&limit=5`).then((r) => r.json()).then((j) => {
    const fs = j?.features || [];
    const txt = fs.length ? fs.slice(0, 2).map((f) => `M${f.properties.mag} ${f.properties.place}`).join(" · ") + ` (${fs.length} in 150 km)` : "No M2+ events in 150 km";
    hazardBox.children[1].replaceWith(card("Earthquakes (150 km)", txt));
  }).catch(() => hazardBox.children[1].replaceWith(card("Earthquakes (150 km)", "USGS feed unavailable")));

  // Exports
  const slug = (n.name || "property").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
  const bidRows = bom.map((b) => ({ item: b.item, qty: Math.round(b.qty), unit: b.unit, rate: b.rate, extended: Math.round(b.qty * b.rate) }));
  const csv = [["item", "qty", "unit", "rate", "extended"].join(","), ...bidRows.map((r) => [r.item, r.qty, r.unit, r.rate, r.extended].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))].join("\n");
  const bidHTML = () => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(n.name)} — Bid Sheet</title><style>body{font:13px/1.45 system-ui,Segoe UI,Arial;margin:28px;color:#111}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:20px 0 6px;border-bottom:1px solid #ccc;padding-bottom:3px}table{width:100%;border-collapse:collapse;margin:6px 0 12px}th,td{border:1px solid #ccc;padding:5px 7px;text-align:left}th{background:#f1f1f1}.r{text-align:right}small{color:#555}</style></head><body>
<h1>${esc(n.name)} — Builder Bid Sheet</h1><p><b>Owner:</b> ${esc(p.owner || "")} · ${esc(p.ownerAddress || "")}<br><b>Parcels:</b> ${parcels.length} · ${Number(p.totalAcres || 0).toFixed(2)} ac · <b>Buildable:</b> ${Number(buildableAcres).toFixed(2)} ac<br><b>Setbacks:</b> ${p.setbacks?.front_ft ?? 30} ft front / ${p.setbacks?.side_ft ?? 15} ft side / ${p.setbacks?.rear_ft ?? 25} ft rear (verify county).</p>
<h2>Earthwork & materials</h2><table><thead><tr><th>Item</th><th class="r">Qty</th><th>Unit</th><th class="r">Rate</th><th class="r">Extended</th></tr></thead><tbody>${bidRows.map((r) => `<tr><td>${esc(r.item)}</td><td class="r">${nf(r.qty)}</td><td>${esc(r.unit)}</td><td class="r">${fmtUSD.format(r.rate)}</td><td class="r">${fmtUSD.format(r.extended)}</td></tr>`).join("")}<tr><td><b>Total</b></td><td></td><td></td><td></td><td class="r"><b>${fmtUSD.format(bomTotal)}</b></td></tr></tbody></table>
<h2>Structures</h2><table><thead><tr><th>Structure</th><th>Category</th><th>Lot</th><th>Size</th><th>Ht</th><th>Status</th></tr></thead><tbody>${structures.filter((s) => s.category !== "Berm").map((s) => `<tr><td>${esc(s.name)}</td><td>${esc(s.category)}</td><td>${esc(s.lot)}</td><td>${nf(s.width_ft || 0)} × ${nf(s.depth_ft || 0)} ft</td><td>${nf(s.height_ft || 0)} ft</td><td>${esc(s.status)}</td></tr>`).join("")}</tbody></table>
<p><small>Rates are planning allowances, not quotes. Verify quantities, setbacks, flood zone, and utility capacity with the local jurisdiction and a licensed contractor. Generated ${new Date().toLocaleString()} from the Atlas local vault.</small></p></body></html>`;
  host.append(el("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "10px" } },
    el("button.btn.small", { type: "button", onclick: () => download(`${slug}-bid-sheet.csv`, csv, "text/csv") }, "⬇ Bid sheet CSV"),
    el("button.primary", { type: "button", onclick: () => download(`${slug}-bid-sheet.html`, bidHTML(), "text/html") }, "📄 Printable bid sheet"),
  ));
}

function renderDesignerTab(host, n, ll) {
  const p = n.property || {};
  p.roads = p.roads || [];
  p.trees = p.trees || [];
  p.structures = p.structures || [];
  const addRoad = (coords, width) => {
    const id = "road_" + Date.now().toString(36);
    const line = { type: "LineString", coordinates: coords.map((c) => [+c[0].toFixed(7), +c[1].toFixed(7)]) };
    p.roads.push({ id, name: "Designed road", class: "driveway", surface: "gravel", width_ft: width, speed_mph: 15, geometry: line });
    p.structures.push({ id, name: "Designed road", category: "Road", lot: 1, width_ft: width, depth_ft: 0, height_ft: 0,
      color: "#6b7280", status: "planned", cost: 0, label_show: false, center: line.coordinates[0], geometry: line,
      road_class: "driveway", surface: "gravel", notes: "Added in Layout Designer." });
    S.changed(); toast(`Road added (${width} ft). Reopen Property Plan to edit.`);
  };
  const addBuilding = (c, kind) => {
    const shop = kind === "shop";
    const st = { id: "des_" + Date.now().toString(36), name: shop ? "Designed 40×60 shop" : "Designed Earthship",
      category: shop ? "Shop" : "Dwelling", lot: 1, width_ft: shop ? 60 : 50, depth_ft: shop ? 40 : 30,
      height_ft: shop ? 16 : 12, floors: 1, color: shop ? "#3b82f6" : "#f59e0b", status: "planned",
      cost: shop ? 22000 : 135000, label_show: true, center: c };
    st.geometry = rectAt(c, st.width_ft, st.depth_ft, 0);
    p.structures.push(st); S.changed(); toast("Building placed. Reopen Property Plan to edit dimensions.");
  };
  const addTree = (c, species) => {
    const opts = { "Juniper": [18, 12, "#3f6212"], "Pinyon pine": [24, 14, "#365314"], "Cottonwood": [40, 28, "#4d7c0f"], "Sagebrush": [6, 5, "#65a30d"] };
    const [h, canopy, color] = opts[species] || opts["Juniper"];
    p.trees.push({ id: "tree_" + Date.now().toString(36), species, height_ft: h, canopy_ft: canopy, color,
      geometry: { type: "Point", coordinates: c } });
    S.changed(); toast(`${species} planted.`);
  };
  const addGate = (c) => {
    p.structures.push({ id: "gate_" + Date.now().toString(36), name: "Designed 20 ft gate", category: "Gate", lot: 1,
      width_ft: 20, depth_ft: 8, height_ft: 6, color: "#a855f7", status: "planned", cost: 5500, label_show: true,
      center: c, geometry: rectAt(c, 20, 8, 0), notes: "Added in Layout Designer." });
    S.changed(); toast("Gate placed.");
  };
  const arm = (kind, width, species) => {
    closeModal();
    import("../tools/draw.js").then((draw) => {
      if (kind === "road") {
        draw.start({ mode: "line", hint: "Click road points. Double-click or Enter to finish. Esc to cancel.",
          onFinish: (coords) => addRoad(coords, width) });
      } else {
        draw.start({ mode: "point", max: 1, autoFinish: true, hint: "Click the map to place it. Esc to cancel.",
          onFinish: (coords) => {
            if (kind === "building-shop") addBuilding(coords[0], "shop");
            else if (kind === "building-earthship") addBuilding(coords[0], "earthship");
            else if (kind === "tree") addTree(coords[0], species);
            else if (kind === "gate") addGate(coords[0]);
          } });
      }
    });
  };

  const roadWidth = el("select", { style: { width: "100px" } }, ...[10, 12, 14, 20].map((v) => el("option", { value: v, selected: v === 12 }, `${v} ft`)));
  const treeSpecies = el("select", { style: { width: "130px" } }, ...["Juniper", "Pinyon pine", "Cottonwood", "Sagebrush"].map((v) => el("option", { value: v }, v)));
  const btn = (label, kind, width, species, primary) => el(primary ? "button.primary" : "button", {
    type: "button", onclick: () => arm(kind, width ?? +roadWidth.value, species ?? treeSpecies.value),
  }, label);

  host.append(el("div", { style: { padding: "10px 12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)", marginBottom: "10px" } },
    el("strong", "Cities-style layout designer"),
    el("p.muted", { style: { fontSize: "12px", margin: "4px 0 0" } },
      "Road graph/lane widths follow the Citybound and A/B Street model; buildings are multi-part masses like OSM Buildings/IFC. ",
      "The panel closes and you draw directly on the map. Reopen Property Plan to edit dimensions, costs and materials."),
  ));
  host.append(el("h3", "Roads"),
    el("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
      roadWidth, btn("Draw road", "road", null, null, true),
      el("small.muted", "Casing + gravel/asphalt surface + centre line; true width in feet.")));
  host.append(el("h3", "Buildings"),
    el("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
      btn("Place 40x60 shop", "building-shop"), btn("Place 50x30 main dwelling", "building-earthship"),
      btn("Place 20 ft gate", "gate")));
  host.append(el("h3", "Landscape"),
    el("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
      treeSpecies, btn("Plant tree", "tree")));
  host.append(el("p", el("small", "Tip: draw roads first, then buildings and trees. The designer writes to your encrypted local vault immediately.")));
}

function renderSystemsTab(host, n, ll) {
  host.innerHTML = "";
  const p = n.property || {};
  const plants = p.plants || { bom: [], total: 0, seedMix: {} };
  const water = p.water || {};
  const septic = p.septic || {};
  const grey = p.greywater || {};
  const utils = p.utilityPaths || [];
  const rng = p.shootingRange || {};
  const kpi = (lbl, val, sub, col = "var(--accent)") => el("div", {
    style: { padding: "10px 12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)", borderLeft: `3px solid ${col}` },
  }, el("div.muted", { style: { fontSize: "10.5px", textTransform: "uppercase", letterSpacing: "0.05em" } }, lbl),
     el("div", { style: { fontSize: "17px", fontWeight: "700", color: col, marginTop: "2px" } }, val),
     sub ? el("div.muted", { style: { fontSize: "11px", marginTop: "2px" } }, sub) : null);

  host.append(el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px", marginBottom: "10px" } },
    kpi("Native trees", nf(plants.bom.reduce((a, b) => a + b.qty, 0)), "Adapted regional species", "#4d7c0f"),
    kpi("Water storage", `${nf(water.storage_gal || 0)} gal`, `${water.days_storage || 0} days at ${water.demand_gpd || 0} gpd`, "#38bdf8"),
    kpi("Septic", `${nf(septic.tank_gal || 0)} gal`, `${nf(septic.drainfield_sqft || 0)} sq ft drain field`, "#a16207"),
    kpi("Greywater", `${nf(grey.capacity_gpd || 0)} gpd`, grey.reuse || "subsurface reuse", "#22c55e"),
    kpi("Shooting range", `${rng.length_yd || 100} yd`, `${rng.width_ft || 0} ft wide · ${rng.backstop_height_ft || 12} ft backstop`, "#f59e0b"),
  ));

  host.append(el("h3", "Native Plant BOM"));
  const pt = el("table.t-compact",
    el("thead", el("tr", el("th", "Species"), el("th", "Type"), el("th", "Qty"), el("th", "Size"), el("th", "Water"), el("th", "Unit"), el("th", "Total"))));
  const pb = el("tbody");
  for (const b of plants.bom) pb.append(el("tr",
    el("td", b.species, el("br"), el("small.muted", b.region || "Adapted native")),
    el("td", b.type), el("td.mono", nf(b.qty)), el("td", b.size || ""), el("td", b.water_use),
    el("td.mono", fmtUSD.format(b.unit_cost)), el("td.mono", fmtUSD.format(b.total))));
  pb.append(el("tr", el("td", el("strong", "Native seed mix")), el("td", "grass/forb"), el("td.mono", nf(plants.seedMix?.area_sqft || 0)), el("td", "sq ft"), el("td", "low"), el("td.mono", fmtUSD.format(plants.seedMix?.cost || 0)), el("td.mono", fmtUSD.format(plants.seedMix?.cost || 0))));
  pb.append(el("tr", el("td", el("strong", "Plant total")), el("td"), el("td"), el("td"), el("td"), el("td"), el("td.mono", el("strong", fmtUSD.format(plants.total || 0)))));
  pt.append(pb);
  host.append(el("div", { style: { overflowX: "auto" } }, pt));

  host.append(el("h3", "Water, Septic & Greywater"));
  host.append(el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: "8px" } },
    el("div", { style: { padding: "10px", border: "1px solid var(--line)", borderRadius: "8px", background: "var(--panel2)" } },
      el("strong", "💧 Water"), el("p", { style: { fontSize: "12px", margin: "4px 0" } }, `${water.source || "Domestic well"} · ${water.yield_gpm || 5} gpm`),
      el("p", { style: { fontSize: "12px", margin: "4px 0" } }, `${water.cistern_gal_each || 1550} gal × 2 cisterns + ${water.pressure_tank_gal || 50} gal pressure tank`),
      el("p", { style: { fontSize: "12px", margin: "4px 0" } }, `Treatment: ${(water.treatment || []).join(", ")}`),
      el("small.muted", water.note || "")),
    el("div", { style: { padding: "10px", border: "1px solid var(--line)", borderRadius: "8px", background: "var(--panel2)" } },
      el("strong", "🚽 Septic"), el("p", { style: { fontSize: "12px", margin: "4px 0" } }, `${septic.tank_gal || 1250} gal tank · ${septic.drainfield_sqft || 600} sq ft field`),
      el("p", { style: { fontSize: "12px", margin: "4px 0" } }, `${septic.design_flow_gpd || 300} gpd design · ${septic.bedrooms || 3} bedrooms`),
      el("small.muted", septic.note || "")),
    el("div", { style: { padding: "10px", border: "1px solid var(--line)", borderRadius: "8px", background: "var(--panel2)" } },
      el("strong", "♻️ Greywater"), el("p", { style: { fontSize: "12px", margin: "4px 0" } }, `${grey.capacity_gpd || 400} gpd · ${grey.reuse || ""}`),
      el("p", { style: { fontSize: "12px", margin: "4px 0" } }, `Sources: ${(grey.sources || []).join(", ")}`),
      el("small.muted", grey.note || "")),
  ));

  host.append(el("h3", "Underground Utility Pathing"));
  const ut = el("table.t-compact",
    el("thead", el("tr", el("th", "Utility"), el("th", "Type"), el("th", "Material"), el("th", "Length"), el("th", "Depth"), el("th", "Notes"))));
  const ub = el("tbody");
  for (const u of utils) ub.append(el("tr",
    el("td", u.name), el("td", u.type), el("td", u.material || ""), el("td.mono", `${nf(u.length_ft)} ft`),
    el("td.mono", `${nf(u.depth_in)} in`), el("td", el("small", u.notes || ""))));
  ut.append(ub);
  host.append(el("div", { style: { overflowX: "auto" } }, ut));

  host.append(el("h3", "100 yd Shooting Range — N/NE"));
  host.append(el("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
    el("p", { style: { margin: 0, fontSize: "12px" } }, `100 yd lane · ${rng.width_ft || 0} ft wide · 12 ft backstop · ${rng.note || ""}`),
    el("button.primary", { type: "button", onclick: () => flyTo({ center: rng.firing_line || ll, zoom: 18.5, pitch: 55, bearing: 90 }) }, "🎯 Fly to range")));
  const rt = el("table.t-compact",
    el("thead", el("tr", el("th", "Item"), el("th", "Qty"), el("th", "Unit"), el("th", "Rate"), el("th", "Total"))));
  const rb = el("tbody");
  for (const b of p.rangeBOM || []) rb.append(el("tr", el("td", b.item), el("td.mono", nf(b.qty)), el("td", b.unit), el("td.mono", fmtUSD.format(b.rate)), el("td.mono", fmtUSD.format(b.total))));
  rb.append(el("tr", el("td", el("strong", "Range total")), el("td"), el("td"), el("td"), el("td.mono", el("strong", fmtUSD.format(p.rangeBOMTotal || 0)))));
  rt.append(rb);
  host.append(el("div", { style: { overflowX: "auto" } }, rt));

  const slug = (n.name || "property").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
  host.append(el("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "10px" } },
    el("button.btn.small", { type: "button", onclick: () => {
      const rows = [["species", "type", "qty", "size", "water", "unit_cost", "total"], ...plants.bom.map((b) => [b.species, b.type, b.qty, b.size, b.water_use, b.unit_cost, b.total])];
      download(`${slug}-native-plant-bom.csv`, rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n"), "text/csv");
    } }, "⬇ Native plant BOM CSV"),
    el("button.btn.small", { type: "button", onclick: () => {
      const rows = [["utility", "type", "material", "length_ft", "depth_in"], ...utils.map((u) => [u.name, u.type, u.material, u.length_ft, u.depth_in])];
      download(`${slug}-utility-plan.csv`, rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n"), "text/csv");
    } }, "⬇ Utility plan CSV"),
  ));
}

function renderFinancingTab(host, n) {
  const fin = n.property.financing;
  const rerender = () => {
    S.changed();
    host.innerHTML = "";
    renderFinancingTab(host, n);
  };

  const principal = Math.max(0, fin.cashPrice - fin.down);
  const apr = solveImpliedAPR(principal, fin.monthly, fin.termMonths);
  const monthlyRate = apr / 12;
  const totalPayments = fin.down + fin.monthly * fin.termMonths + fin.doc;
  const premium = Math.max(0, totalPayments - fin.cashPrice - fin.doc);
  const baseSched = buildAmortSchedule(principal, monthlyRate, fin.monthly, 0, fin.termMonths);
  const fastSched = buildAmortSchedule(principal, monthlyRate, fin.monthly, fin.extraPrincipal, fin.termMonths);

  const baseInterest = baseSched[baseSched.length - 1]?.cumInterest || 0;
  const fastInterest = fastSched[fastSched.length - 1]?.cumInterest || 0;
  const monthsSaved = Math.max(0, baseSched.length - fastSched.length);
  const interestSaved = Math.max(0, baseInterest - fastInterest);

  const numBox = (lbl, key, step = 10) => el("label.stack", lbl,
    el("input", {
      type: "number",
      step,
      value: fin[key],
      onchange: (e) => { fin[key] = parseFloat(e.target.value) || 0; rerender(); },
    }),
  );

  host.append(
    el("h3", "💰 Land Contract & Implied APR Calculator"),
    el("p.muted", { style: { fontSize: "12px" } },
      "Adjust contract terms below. Implied APR is solved via Newton-Raphson iteration from the cash price and payment stream. Changes persist in your local encrypted vault.",
    ),
    el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(145px, 1fr))", gap: "8px", marginBottom: "12px" } },
      numBox("List Cash Price ($)", "cashPrice", 100),
      numBox("Down Payment ($)", "down", 25),
      numBox("Doc Fee ($)", "doc", 25),
      numBox("Monthly Payment ($)", "monthly", 10),
      numBox("Term (Months)", "termMonths", 1),
    ),
    el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px", marginBottom: "14px" } },
      kpiCard("Financed Principal", fmtUSD.format(principal), `Cash paid: ${fmtUSD.format(fin.down + fin.doc)}`, "#3b82f6"),
      kpiCard("Total of Payments", fmtUSD.format(totalPayments), `${fmtUSD.format(totalPayments / 10)} / acre`, "#f59e0b"),
      kpiCard("Financing Premium", fmtUSD.format(premium), "Interest over cash price", "#ef4444"),
      kpiCard("Solved Implied APR", `${(apr * 100).toFixed(2)}%`, `${(monthlyRate * 100).toFixed(3)}% / mo`, "#eab308"),
    ),
    el("div", { style: { padding: "12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)" } },
      el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
        el("strong", `🚀 Accelerated Payoff Sandbox (Target: ${fin.targetPayoff || "Dec 2026"})`),
        el("span.pill", { style: { background: "#10b981", color: "#052e16", fontWeight: "700" } },
          `+${fmtUSD.format(fin.extraPrincipal)} / mo extra principal`,
        ),
      ),
      el("input", {
        type: "range",
        min: 0,
        max: 3000,
        step: 25,
        value: fin.extraPrincipal,
        style: { width: "100%", margin: "10px 0" },
        oninput: (e) => { fin.extraPrincipal = parseInt(e.target.value, 10) || 0; rerender(); },
      }),
      el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px" } },
        kpiCard("Baseline Payoff", `${baseSched.length} months`, `Interest: ${fmtUSD.format(baseInterest)}`, "#94a3b8"),
        kpiCard("Accelerated Payoff", `${fastSched.length} months`, `New monthly out: ${fmtUSD.format(fin.monthly + fin.extraPrincipal)}`, "#10b981"),
        kpiCard("Time Saved", `${monthsSaved} months`, `${(monthsSaved / 12).toFixed(1)} years earlier`, "#10b981"),
        kpiCard("Interest Saved", fmtUSD.format(interestSaved), "Recovered carrying cost", "#10b981"),
      ),
    ),
  );
}

// ---------- 3. EARTHSHIP & BUILD TIERS TAB ----------

function renderEarthshipBuildTab(host, n) {
  const b = n.property.budget;
  host.append(
    el("h3", "Construction Benchmarks & Budget Editor"),
    el("p.muted", { style: { fontSize: "12px" } },
      "Reference cost tiers for custom, timber/pole-barn, thermal-mass, and off-grid utility packages. Customize category allowances below.",
    ),
    el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(250px, 1fr))", gap: "10px", marginBottom: "12px" } },
      kpiCard("Owner-Builder / DIY", "$90 - $180 / sf", "Shell labor self-performed or subcontracted by trade", "#10b981"),
      kpiCard("Local General Contractor", "$200 - $300 / sf", "Standard site-built trades · 12-18 mo", "#3b82f6"),
      kpiCard("Full Turnkey Custom", "$350 - $500+ / sf", "High-performance envelope + turnkey systems", "#f59e0b"),
    ),
    el("h4", "Reference Site & Structure Allowance Ranges"),
    el("table.t-compact",
      el("thead", el("tr", el("th", "System / Line Item"), el("th", "DIY / Low"), el("th", "Typical"), el("th", "Contracted / High"), el("th", "Notes"))),
      el("tbody",
        el("tr", el("td", "Stamped Structural Plans + Engineering"), el("td", "$3,000"), el("td", "$5,500"), el("td", "$8,000"), el("td", "PE/SE stamp + site energy modeling")),
        el("tr", el("td", "Site Prep, Driveway & Drainage"), el("td", "$4,000"), el("td", "$12,000"), el("td", "$25,000+"), el("td", "Clearing, grading, culverts, and base rock")),
        el("tr", el("td", "Metal Shop / Outbuilding"), el("td", "$17,000"), el("td", "$28,000"), el("td", "$55,000"), el("td", "Slab + utility stub-outs + roll-up doors")),
        el("tr", el("td", "Drilled Well + Pump + Cistern Storage"), el("td", "$14,500"), el("td", "$21,500"), el("td", "$32,000"), el("td", "Depth dependent; include filtration + pressure tank")),
        el("tr", el("td", "Perc Test + Septic / Wastewater"), el("td", "$7,200"), el("td", "$14,200"), el("td", "$22,000"), el("td", "Conventional or aerobic treatment system")),
        el("tr", el("td", "Solar PV + Battery Bank"), el("td", "$18,000"), el("td", "$28,000"), el("td", "$45,000"), el("td", "Inverter/charger + LiFePO4 storage sizing")),
      ),
    ),
    el("h4", { style: { marginTop: "12px" } }, "Customize Your All-In Build Budget ($)"),
    el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(145px, 1fr))", gap: "8px" } },
      ...Object.entries(b).map(([k, val]) =>
        el("label.stack", k.toUpperCase(),
          el("input", {
            type: "number",
            step: 500,
            value: val,
            onchange: (e) => { b[k] = parseFloat(e.target.value) || 0; S.changed(); },
          }),
        ),
      ),
    ),
  );
}

// ---------- 4. OFF-GRID, WATER & CLOSED-LOOP WASTE TAB ----------

function renderOffGridUtilitiesTab(host) {
  const systems = [
    {
      icon: "",
      title: "Solar PV + Hybrid Inverter + LiFePO4 Storage",
      spec: "Size array for seasonal peak + 2-3 days overcast autonomy",
      body: "Pair DC-coupled or hybrid inverters with UL-listed LiFePO4 battery racks and a 2-wire auto-start backup generator.",
    },
    {
      icon: "",
      title: "Water Stack: Well / Municipal + Treated Storage + Catchment",
      spec: "Spin-down sediment -> Greensand / iron filter -> NSF-61 cisterns -> UV + carbon polishing",
      body: "Buffer raw well flow into insulated potable storage tanks before booster pumping and UV disinfection.",
    },
    {
      icon: "",
      title: "Thermal Envelope & Domestic Hot Water",
      spec: "Evacuated-tube solar thermal or Heat Pump Water Heater + Cold-Climate Mini-Split",
      body: "Pair high-R insulation and passive solar glazing orientation with heat pump conditioning and wood-fired backup heat.",
    },
    {
      icon: "",
      title: "Wastewater & Subsurface Greywater Reuse",
      spec: "Code-compliant septic tank/drainfield + permitted greywater landscape diversion",
      body: "Verify state and county setbacks, percolation test results, and greywater volume thresholds before trenching.",
    },
  ];

  host.append(
    el("h3", "Off-Grid Power, Water & Utility Stack"),
    el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: "10px" } },
      ...systems.map((s) =>
        el("div", { style: { padding: "11px 12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)" } },
          el("strong", { style: { fontSize: "13.5px", color: "var(--accent)", display: "block" } }, s.title),
          el("div.mono", { style: { fontSize: "11px", color: "#10b981", margin: "4px 0" } }, s.spec),
          el("p.muted", { style: { fontSize: "12px", margin: "4px 0 0" } }, s.body),
        ),
      ),
    ),
  );
}

// ---------- 5. NETWORK, CAMERAS & RACK POWER BUDGET TAB ----------

function renderNetworkTab(host, n) {
  const net = n.property.network;
  const rerender = () => {
    S.changed();
    host.innerHTML = "";
    renderNetworkTab(host, n);
  };

  // Core rack: Gateway (30W) + 4-bay NVR (25W) + 2× 8TB HDD (14W) + 24-port PoE switch (22W) + 2× APs (14W) = 105W
  const coreWatts = 105 + (net.includeStarlink ? (net.starlinkWatts || 45) : 0);
  const camWatts = Math.round(net.cams * 6.5);
  const totalWatts = coreWatts + camWatts;
  const dailyKwh = (totalWatts * 24) / 1000;
  const usableBankLo = net.bankLoKwh * 0.8;
  const usableBankHi = net.bankHiKwh * 0.8;
  const shareLo = net.solarHiKwh ? (dailyKwh / net.solarHiKwh) * 100 : 0;
  const shareHi = net.solarLoKwh ? (dailyKwh / net.solarLoKwh) * 100 : 0;
  const cloud3DayLo = usableBankHi ? ((dailyKwh * 3) / usableBankHi) * 100 : 0;
  const cloud3DayHi = usableBankLo ? ((dailyKwh * 3) / usableBankLo) * 100 : 0;

  host.append(
    el("h3", "Off-Grid Network, Camera Topology & Battery Draw Calculator"),
    el("p.muted", { style: { fontSize: "12px" } },
      "Two constraints govern large acreage layouts: (1) copper Ethernet stops at 328 ft, so long runs require direct-burial single-mode fiber or PtP wireless bridges; (2) every continuous watt draws across multi-day winter cloud events.",
    ),
    el("div", { style: { padding: "12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)", marginBottom: "12px" } },
      el("div", { style: { display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", marginBottom: "10px" } },
        el("label", { style: { display: "flex", alignItems: "center", gap: "8px", flex: "1" } },
          el("span", `Cameras Deployed: ${net.cams}`),
          el("input", {
            type: "range",
            min: 0,
            max: 24,
            value: net.cams,
            style: { flex: "1" },
            oninput: (e) => { net.cams = parseInt(e.target.value, 10) || 0; rerender(); },
          }),
        ),
        el("label.row",
          el("input", {
            type: "checkbox",
            checked: net.includeStarlink,
            onchange: (e) => { net.includeStarlink = e.target.checked; rerender(); },
          }),
          `Include Starlink dish (${net.starlinkWatts}W continuous)`,
        ),
      ),
      el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(165px, 1fr))", gap: "8px" } },
        kpiCard("Continuous Rack + Cam Draw", `${totalWatts} W`, `${coreWatts}W core/WAN + ${camWatts}W cams`, "#3b82f6"),
        kpiCard("Daily Energy Drain", `${dailyKwh.toFixed(2)} kWh/day`, `${Math.round(dailyKwh * 365)} kWh/yr (24/7/365)`, "#f59e0b"),
        kpiCard("Share of Solar Generation", `${shareLo.toFixed(0)}–${shareHi.toFixed(0)}%`, `Of ${net.solarLoKwh}–${net.solarHiKwh} kWh/day PV`, shareHi > 25 ? "#ef4444" : "#10b981"),
        kpiCard("3-Day Cloud Event Drain", `${cloud3DayLo.toFixed(0)}–${cloud3DayHi.toFixed(0)}%`, `Of usable ${net.bankLoKwh}–${net.bankHiKwh} kWh LiFePO4 bank`, cloud3DayHi > 45 ? "#ef4444" : "#eab308"),
      ),
    ),
    el("table.t-compact",
      el("thead", el("tr", el("th", "VLAN / Topology Rule"), el("th", "Specification"), el("th", "Why It Matters Here"))),
      el("tbody",
        el("tr", el("td", "Inter-Building Links"), el("td", "Direct-burial single-mode fiber in conduit"), el("td", "Exceeds 328 ft copper limit and isolates electrical ground surges")),
        el("tr", el("td", "Gate & Far Corner Cams"), el("td", "Dedicated 100W panel + 12V LiFePO4 + PtP bridge"), el("td", "Reads license plates at choke point without trenching or draining house bank")),
        el("tr", el("td", "Low-SoC Load Shedding"), el("td", "Motion-only NVR recording + remote cam sleep <30% SoC"), el("td", "Preserves battery reserve for well pump and freezer during multi-day storms")),
        el("tr", el("td", "Camera VLAN Segmentation"), el("td", "Isolated VLAN · ZERO outbound internet route"), el("td", "NVR pulls RTSP locally; camera firmware can never phone home or reach inverter")),
      ),
    ),
  );
}

// ---------- 6. COMMUTE & LIVE ATLAS ROUTING TAB ----------

function renderCommuteTab(host, n, ll) {
  const comm = n.property.commute;
  const dest = comm.destinations.find((d) => d.id === comm.selectedDestId) || comm.destinations[0];

  const statusBox = el("div", { style: { marginTop: "10px" } }, el("p.muted", "Calculating live road route via Atlas OSRM/Valhalla routing engine…"));

  const rerender = () => {
    S.changed();
    host.innerHTML = "";
    renderCommuteTab(host, n, ll);
  };

  host.append(
    el("h3", "🚗 Commute Economics & Live Atlas Multi-Route Integration"),
    el("p.muted", { style: { fontSize: "12px" } },
      `Vehicle: ${comm.vehicle}. Select any hospital, clinic, or transport hub below to compute real road distance, drive time, and annual commute cost using Atlas's local OSRM/Valhalla routing engine (zero external Google API billing!).`,
    ),
    el("div", { style: { display: "grid", gridTemplateColumns: "2fr repeat(4, 1fr)", gap: "8px", marginBottom: "10px" } },
      el("label.stack", "Destination",
        el("select", {
          onchange: (e) => { comm.selectedDestId = e.target.value; rerender(); },
        },
          ...comm.destinations.map((d) =>
            el("option", { value: d.id, selected: d.id === dest.id }, `${d.primary ? "⭐ " : ""}${d.name} (${d.category})`),
          ),
        ),
      ),
      el("label.stack", "Vehicle MPG",
        el("input", { type: "number", value: comm.mpg, onchange: (e) => { comm.mpg = parseFloat(e.target.value) || 17; rerender(); } }),
      ),
      el("label.stack", "Fuel ($/gal)",
        el("input", { type: "number", step: 0.05, value: comm.fuelPrice, onchange: (e) => { comm.fuelPrice = parseFloat(e.target.value) || 3.25; rerender(); } }),
      ),
      el("label.stack", "Trips / Wk",
        el("input", { type: "number", value: comm.tripsPerWeek, onchange: (e) => { comm.tripsPerWeek = parseFloat(e.target.value) || 4; rerender(); } }),
      ),
      el("label.stack", "Weeks / Yr",
        el("input", { type: "number", value: comm.weeksPerYear, onchange: (e) => { comm.weeksPerYear = parseFloat(e.target.value) || 48; rerender(); } }),
      ),
    ),
    el("div.actions",
      el("button.primary", {
        type: "button",
        onclick: async () => {
          closeModal();
          const rt = await import("../tools/route.js");
          rt.routeState.origin = { lnglat: ll, label: n.name };
          await rt.routeTo([dest.lng, dest.lat], dest.name);
        },
      }, `🗺️ Plot Multi-Route to ${dest.name} on Map`),
      el("button", {
        type: "button",
        onclick: async () => {
          closeModal();
          const lt = await import("../tools/look-towards.js");
          await lt.openFromObserver(ll, n.name);
          await lt.lookTowardsTarget([dest.lng, dest.lat], dest.name);
        },
      }, `🔭 Look Towards ${dest.name}`),
    ),
    statusBox,
  );

  // Query Atlas's local /api/route endpoint for real road distance & duration
  api("/api/route", {
    method: "POST",
    body: {
      points: [
        [ll[1], ll[0]],
        [dest.lat, dest.lng],
      ],
      preference: "fastest",
    },
  }).then((res) => {
    const r0 = res?.routes?.[0];
    const oneWayMi = r0 ? r0.distance_m / 1609.344 : (haversineDistM(ll, [dest.lng, dest.lat]) / 1609.344) * 1.22;
    const oneWayMin = r0 ? Math.round(r0.duration_s / 60) : Math.round(oneWayMi * 1.05);
    const rtMi = oneWayMi * 2;
    const tripsYr = comm.tripsPerWeek * comm.weeksPerYear;
    const milesYr = rtMi * tripsYr;
    const fuelYr = (milesYr / Math.max(1, comm.mpg)) * comm.fuelPrice;
    const fuelMo = fuelYr / 12;
    const hoursYr = ((oneWayMin * 2) / 60) * tripsYr;
    const evSolarYr = milesYr * 0.0405;

    statusBox.innerHTML = "";
    statusBox.append(
      el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px", marginTop: "8px" } },
        kpiCard("One-Way Drive", `${oneWayMi.toFixed(1)} mi · ${oneWayMin} min`, dest.address, "#3b82f6"),
        kpiCard("Round-Trip / Shift", `${rtMi.toFixed(1)} mi`, `${tripsYr} shifts/yr (${Math.round(milesYr).toLocaleString()} mi/yr)`, "#06b6d4"),
        kpiCard("Fuel Cost / Month", fmtUSDc.format(fuelMo), `${fmtUSD.format(fuelYr)} / year (${comm.mpg} mpg)`, "#ef4444"),
        kpiCard("Drop-Off + Pick-Up (2×)", `${fmtUSD.format(fuelYr * 2)} / yr`, "Doubles miles if 2 round-trips/shift", "#f59e0b"),
        kpiCard("EV Charged Off Home Solar", `${fmtUSD.format(evSolarYr)} / yr`, "Saves " + fmtUSD.format(fuelYr - evSolarYr) + "/yr vs gas", "#10b981"),
        kpiCard("Annual Driving Time", `${Math.round(hoursYr)} hrs/yr`, `${(hoursYr / 52).toFixed(1)} hrs/week`, "#a855f7"),
      ),
    );
  }).catch(() => {
    statusBox.innerHTML = "";
  });
}

function haversineDistM(a, b) {
  const R = 6371008.8;
  const toR = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toR;
  const dLon = (b[0] - a[0]) * toR;
  const s1 = Math.sin(dLat / 2), s2 = Math.sin(dLon / 2);
  const h = s1 * s1 + Math.cos(a[1] * toR) * Math.cos(b[1] * toR) * s2 * s2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// ---------- 7. PROJECT TRACKER TAB ----------

function renderTrackerTab(host, n) {
  const items = n.property.trackerItems || (n.property.trackerItems = defaultTrackerItems());
  let scenario = n.property._trackerScenario || "live_in";
  let phaseFilter = n.property._trackerPhase || "all";

  const rerender = () => {
    S.changed();
    host.innerHTML = "";
    renderTrackerTab(host, n);
  };

  const SCENARIOS = [
    { id: "live_in", label: "🏡 Live-In (Earthship)" },
    { id: "mixed", label: "🔀 Mixed" },
    { id: "airbnb", label: "🏚️ STR (Tiny Homes)" },
    { id: "rv_park", label: "🚐 RV Pads" },
  ];
  const PHASES = [
    { id: "all", label: "All Phases" },
    { id: "phase1_essential", label: "Phase 1 — Essentials" },
    { id: "phase2_buildout", label: "Phase 2 — Build-Out" },
    { id: "phase3_revenue", label: "Phase 3 — Revenue (Optional)" },
    { id: "phase4_future", label: "Phase 4 — Future" },
  ];
  const STATUSES = ["planned", "quoted", "in_progress", "done", "blocked", "deferred"];

  const inScen = (it) => !it.scenarios?.length || it.scenarios.includes(scenario);
  const inPhase = (it) => phaseFilter === "all" || it.phase === phaseFilter;
  const visible = items.filter((it) => inScen(it) && inPhase(it));

  let low = 0, high = 0, actual = 0, done = 0;
  const scoped = items.filter(inScen);
  for (const it of scoped) {
    low += it.cost_low || 0;
    high += it.cost_high || 0;
    actual += it.actual_cost || 0;
    if (it.status === "done") done++;
  }

  const filterBar = el("div", { style: { display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", marginBottom: "10px" } },
    el("div.actions", { style: { margin: 0 } },
      ...SCENARIOS.map((s) =>
        el("button.btn.small" + (scenario === s.id ? ".primary" : ""), {
          type: "button",
          onclick: () => { n.property._trackerScenario = s.id; rerender(); },
        }, s.label),
      ),
    ),
    el("div.actions", { style: { margin: 0 } },
      ...PHASES.map((p) =>
        el("button.btn.small" + (phaseFilter === p.id ? ".primary" : ""), {
          type: "button",
          onclick: () => { n.property._trackerPhase = p.id; rerender(); },
        }, p.label),
      ),
    ),
  );

  const tbl = el("table.t-compact",
    el("thead", el("tr", el("th", "Category"), el("th", "Task / Item"), el("th", "Status"), el("th", "Low ($)"), el("th", "High ($)"), el("th", "Actual ($)"), el("th", ""))),
  );
  const tb = el("tbody");
  for (const it of visible) {
    tb.append(
      el("tr",
        el("td", el("strong", it.category)),
        el("td",
          el("input", {
            type: "text",
            value: it.name,
            style: { width: "100%", fontWeight: "600" },
            onchange: (e) => { it.name = e.target.value; S.changed(); },
          }),
          it.notes ? el("div.muted", { style: { fontSize: "10.5px" } }, it.notes) : null,
        ),
        el("td",
          el("select", {
            onchange: (e) => { it.status = e.target.value; rerender(); },
          }, ...STATUSES.map((st) => el("option", { value: st, selected: it.status === st }, st))),
        ),
        el("td",
          el("input", {
            type: "number",
            value: it.cost_low || 0,
            style: { width: "78px" },
            onchange: (e) => { it.cost_low = parseFloat(e.target.value) || 0; rerender(); },
          }),
        ),
        el("td",
          el("input", {
            type: "number",
            value: it.cost_high || 0,
            style: { width: "78px" },
            onchange: (e) => { it.cost_high = parseFloat(e.target.value) || 0; rerender(); },
          }),
        ),
        el("td",
          el("input", {
            type: "number",
            value: it.actual_cost || 0,
            style: { width: "78px" },
            onchange: (e) => { it.actual_cost = parseFloat(e.target.value) || 0; rerender(); },
          }),
        ),
        el("td",
          el("button.ib", {
            type: "button",
            title: "Remove item",
            onclick: () => {
              const idx = items.indexOf(it);
              if (idx >= 0) { items.splice(idx, 1); rerender(); }
            },
          }, "×"),
        ),
      ),
    );
  }
  tbl.append(tb);

  host.append(
    el("h3", "🔧 Phased Build-Out Project Tracker (Saved in Local Vault)"),
    filterBar,
    el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px", marginBottom: "10px" } },
      kpiCard("Progress", `${done} / ${scoped.length} done`, `${Math.round((done / Math.max(1, scoped.length)) * 100)}% complete`, "#10b981"),
      kpiCard("Est. Low Rollup", fmtUSD.format(low), `Scenario: ${scenario}`, "#3b82f6"),
      kpiCard("Est. High Rollup", fmtUSD.format(high), `Midpoint: ${fmtUSD.format((low + high) / 2)}`, "#f59e0b"),
      kpiCard("Actual Spent", fmtUSD.format(actual), "Logged to date", "#eab308"),
    ),
    el("div.actions",
      el("button.primary", {
        type: "button",
        onclick: () => {
          items.push({
            id: "t_" + Date.now().toString(36),
            category: "Custom",
            name: "New build-out item",
            status: "planned",
            cost_low: 1000,
            cost_high: 3000,
            actual_cost: 0,
            phase: phaseFilter === "all" ? "phase1_essential" : phaseFilter,
            scenarios: [scenario],
          });
          rerender();
        },
      }, "＋ Add Project Item"),
    ),
    tbl,
  );
}

// ---------- 8. PERMITS, ZONING & SCHOOLS TAB ----------

function renderPermitsZoningSchoolsTab(host, n) {
  const schools = n.property.schools || [];
  host.append(
    el("h3", "Permits Sequence, Zoning & Nearby Schools"),
    el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: "12px", marginBottom: "12px" } },
      el("div", { style: { padding: "10px 12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)" } },
        el("strong", "1. Required Permitting Sequence (Order Matters)"),
        el("ol", { style: { fontSize: "12px", paddingLeft: "18px", lineHeight: "1.6", margin: "6px 0 0" } },
          el("li", "Boundary / Topographic Survey & Site Plan"),
          el("li", "Percolation Test & Soil Investigation (drives septic sizing)"),
          el("li", "Environmental / Health Septic Permit"),
          el("li", "State / Local Water Well Permit"),
          el("li", "County / Municipal Building Permit"),
          el("li", "Electrical / Plumbing / Mechanical Trade Permits + 911 Address Assignment"),
        ),
      ),
      el("div", { style: { padding: "10px 12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)" } },
        el("strong", "2. Zoning & Parcel Highlights"),
        el("ul", { style: { fontSize: "12px", paddingLeft: "18px", lineHeight: "1.6", margin: "6px 0 0" } },
          el("li", `Zoning: ${n.property.zoning || "Check local zoning table"}`),
          el("li", "Verify HOA/covenants, minimum square footage, and accessory structure thresholds"),
          el("li", "Confirm temporary RV / construction staging permit limits"),
          el("li", "Check agricultural, setback, and easement constraints on the recorded plat"),
        ),
      ),
    ),
    el("h4", "Nearby Schools"),
    el("table.t-compact",
      el("thead", el("tr", el("th", "School"), el("th", "Level"), el("th", "District"), el("th", "Distance"), el("th", "Map Action"))),
      el("tbody",
        ...schools.map((s) =>
          el("tr",
            el("td", el("strong", s.name)),
            el("td", s.level),
            el("td", s.district),
            el("td", s.distance),
            el("td",
              s.lat && s.lng ? el("button.btn.small", {
                type: "button",
                onclick: () => {
                  closeModal();
                  flyTo({ center: [s.lng, s.lat], zoom: 15 });
                },
              }, "Fly to School") : "—",
            ),
          ),
        ),
      ),
    ),
  );
}

// ---------- 9. ATLAS 3D TERRAIN, SIGHTLINES & SITE PLANNER TAB ----------

function renderAtlasTerrainPlannerTab(host, n, ll) {
  host.append(
    el("h3", "Atlas 3D Enhancements - Sightlines, Horizon, RF Coverage & Site Footprints"),
    el("p.muted", { style: { fontSize: "12px" } },
      "Unlike a static Leaflet thumbnail, Atlas gives your property parcel full 3DEP elevation raycasting, 360° mountain peak identification, RF radio propagation, solar/lunar sky paths, and interactive footprint drawing saved directly into your encrypted local vault.",
    ),
    el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: "10px", marginBottom: "14px" } },
      el("div", { style: { padding: "12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)" } },
        el("strong", "Look Towards / View From Here"),
        el("p.muted", { style: { fontSize: "11.5px", margin: "4px 0 8px" } },
          "Stand at your detected GPS location and look towards this parcel across Earth's curvature, or stand on the parcel and look towards any peak or town.",
        ),
        el("div.actions", { style: { margin: 0 } },
          el("button.primary.small", {
            type: "button",
            onclick: () => {
              closeModal();
              import("../tools/look-towards.js").then((lt) => lt.lookTowardsTarget(ll, n.name));
            },
          }, "Look Towards Parcel (from Me)"),
          el("button.btn.small", {
            type: "button",
            onclick: () => {
              closeModal();
              import("../tools/look-towards.js").then((lt) => lt.openFromObserver(ll, n.name));
            },
          }, "Stand on Parcel → Look Out"),
        ),
      ),
      el("div", { style: { padding: "12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)" } },
        el("strong", "360-degree Horizon Panorama & Viewshed"),
        el("p.muted", { style: { fontSize: "11.5px", margin: "4px 0 8px" } },
          "Compute the 360-degree terrain horizon silhouette and true solar glazing angles from the parcel center.",
        ),
        el("div.actions", { style: { margin: 0 } },
          el("button.primary.small", {
            type: "button",
            onclick: () => {
              closeModal();
              import("../tools/horizon.js").then((h) => h.open(ll));
            },
          }, "360° Horizon & Peaks"),
          el("button.btn.small", {
            type: "button",
            onclick: () => {
              closeModal();
              import("../tools/viewshed.js").then((v) => v.open(ll));
            },
          }, "DEM Viewshed"),
        ),
      ),
      el("div", { style: { padding: "12px", borderRadius: "8px", background: "var(--panel2)", border: "1px solid var(--line)" } },
        el("strong", "📐 Site Footprint & Building Planner"),
        el("p.muted", { style: { fontSize: "11.5px", margin: "4px 0 8px" } },
          "Draw your Earthship shell, 40×60 shop, switchback driveway, well head, solar array, and camera cones on the parcel.",
        ),
        el("div.actions", { style: { margin: 0 } },
          el("button.primary.small", {
            type: "button",
            onclick: () => {
              closeModal();
              flyTo({ center: ll, zoom: 17.2 });
              import("../tools/draw.js").then((d) => d.start({
                mode: "polygon",
                hint: "Sketch building footprint / solar array / pad on your parcel. Double-click to save to Property Maps.",
                onFinish: (coords) => {
                  d.stop("done");
                  const fp = S.addShape("polygon", coords, "Site Footprint (Earthship / Shop)", { parent: "props", style: { color: "#f59e0b", width: 2.5, fillOpacity: 0.3 } });
                  toast(`Saved "${fp.name}" to Property Maps & Parcels.`);
                },
              }));
            },
          }, "Sketch Building Footprint"),
          el("button.btn.small", {
            type: "button",
            onclick: () => {
              closeModal();
              flyTo({ center: ll, zoom: 17.2 });
              import("../tools/draw.js").then((d) => d.start({
                mode: "line",
                hint: "Sketch switchback driveway, fiber trench, or fence line. Double-click to save.",
                onFinish: (coords) => {
                  d.stop("done");
                  const fp = S.addShape("path", coords, "Driveway / Conduit Trench", { parent: "props", style: { color: "#38bdf8", width: 3 } });
                  toast(`Saved "${fp.name}" to Property Maps & Parcels.`);
                },
              }));
            },
          }, "Sketch Driveway / Trench"),
        ),
      ),
    ),
  );
}

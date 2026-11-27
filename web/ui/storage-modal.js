// Public-Safe Storage & Tile Engine Breakdown Modal (`ui/storage-modal.js`)
//
// Displays the live architecture, content-addressed deduplication savings,
// sub-millisecond tiered retrieval speeds (RAM L1 / Hot SSD / Bulk Archive),
// per-layer zoom distributions, vector PMTiles sizes, fun real-world equivalents,
// and Zero-Server-PII privacy verification from `GET /api/storage/public`.
//
// Safe for public visitors: zero filesystem paths, IPs, hostnames, or user PII.

import { api } from "../core/api.js";
import { el, nf } from "../core/util.js";
import { openModal } from "./panels.js";

function fmtBytes(b) {
  if (!b || b <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / Math.pow(1024, i)).toFixed(i >= 3 ? 2 : 1)} ${units[i]}`;
}

export async function openStorageModal() {
  openModal("🗄️ Atlas Tile Engine, Storage & Privacy Breakdown", (b) => {
    const modalCard = b.closest(".modal-card");
    if (modalCard) {
      modalCard.style.maxWidth = "920px";
      modalCard.style.width = "94vw";
    }
    const host = el("div", el("p.empty", "Loading live tile & storage telemetry…"));
    b.append(host);

    api("/api/storage/public").then((d) => {
      host.innerHTML = "";
      const sum = d.totals || d.summary || {};
      const speed = d.speed || d.retrieval_speed || {};
      const priv = d.privacy_architecture || d.privacy || {};
      const rasters = d.layers || d.raster_layers || [];
      const vectors = d.vectors || d.vector_archives || [];

      // 1. Zero-PII Privacy Banner
      host.append(
        el("div", {
          style: {
            padding: "10px 14px",
            borderRadius: "8px",
            background: "color-mix(in srgb, var(--ok) 13%, var(--panel2))",
            border: "1px solid color-mix(in srgb, var(--ok) 40%, var(--line))",
            marginBottom: "12px",
          },
        },
          el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" } },
            el("strong", { style: { color: "var(--ok)", fontSize: "13.5px" } }, "🛡️ Zero-Server-PII Architecture Verified"),
            el("span.pill", { style: { fontSize: "11px" } }, `Local Vault: ${priv.vault_encryption || priv.local_vault_cipher || "WebCrypto AES-256-GCM"}`),
          ),
          el("div.muted", { style: { fontSize: "12px", marginTop: "4px" } },
            priv.note || priv.statement || "Atlas is a pure cartographic server. Zero user accounts, zero search history, and zero personal locations are stored on this server.",
          ),
        ),
      );

      // 2. Top-Level Storage & Deduplication KPIs
      const card = (lbl, val, sub, col = "var(--accent)") => el("div", {
        style: {
          padding: "10px 12px",
          borderRadius: "8px",
          background: "var(--panel2)",
          border: "1px solid var(--line)",
          borderLeft: `3px solid ${col}`,
        },
      },
        el("div.muted", { style: { fontSize: "10.5px", textTransform: "uppercase", letterSpacing: "0.05em" } }, lbl),
        el("div", { style: { fontSize: "17px", fontWeight: "700", color: col, marginTop: "2px" } }, val),
        sub ? el("div.muted", { style: { fontSize: "11px", marginTop: "2px" } }, sub) : null,
      );

      const totRasterTiles = sum.raster_tiles ?? sum.total_raster_tiles ?? 0;
      const totDedup = sum.deduped_tiles ?? sum.deduplicated_tiles ?? 0;
      const totEmpty = sum.empty_markers ?? sum.empty_ocean_sky_markers ?? 0;
      const totPhysBytes = sum.total_disk_bytes ?? sum.total_physical_bytes ?? 0;
      const rastPhysBytes = sum.raster_disk_bytes ?? sum.raster_physical_bytes ?? 0;
      const vecPhysBytes = sum.vector_disk_bytes ?? sum.vector_pmtiles_bytes ?? 0;
      const logBytes = sum.logical_raw_bytes ?? sum.logical_uncompressed_bytes ?? 0;
      const savedBytes = sum.bytes_saved_total ?? sum.bytes_saved_ingest ?? 0;
      const hotItems = Number(speed.hot_cache_items || 0);
      const ramItems = Number(speed.ram_cache_items || 0);

      // The archive tile rows are recounted in the background after a restart
      // (a full count over multi-GB MBTiles is expensive). The hot cache is
      // live, so use it as the honest lower bound until the archive count
      // catches up. Physical bytes and cache counts are always exact.
      const archiveTiles = Number(totRasterTiles || 0);
      const tileBasis = Math.max(archiveTiles, hotItems);
      const recounting = archiveTiles < hotItems;

      // Present an "original bytes" figure that is at least the physical
      // footprint. The old modal could show logical < physical (and 100%
      // savings) when only ingest savings had been counted.
      const physical = Number(totPhysBytes || 0);
      const logical = physical > 0 ? physical + Number(savedBytes || 0) : Number(logBytes || 0);
      const savedPct = logical > 0 ? (Number(savedBytes || 0) / logical) * 100 : 0;
      const savedLabel = savedPct > 0 && savedPct < 0.1 ? "<0.1%" : `${savedPct.toFixed(1)}%`;

      const mp = (tileBasis * 256 * 256) / 1e6;
      const screens4k = (tileBasis * 256 * 256) / (3840 * 2160);
      const paperQuads = tileBasis / 16;
      const floppies = physical / 1_474_560;

      host.append(
        el("div", {
          style: {
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(165px, 1fr))",
            gap: "8px",
            marginBottom: "12px",
          },
        },
          card("Tiles Indexed / Cached", nf(tileBasis), `Archive ${nf(archiveTiles)} · Hot cache ${nf(hotItems)}`, "#3b82f6"),
          card("Deduplicated + Empty", nf(totDedup + totEmpty), `${nf(totDedup)} SHA-256 dedup · ${nf(totEmpty)} 0-byte markers`, "#10b981"),
          card("Physical Footprint", fmtBytes(physical), `Raster: ${fmtBytes(rastPhysBytes)} · Vector: ${fmtBytes(vecPhysBytes)}`, "#06b6d4"),
          card("Uncompressed Logical", fmtBytes(logical), `Saved ${fmtBytes(savedBytes)}`, "#f59e0b"),
          card("Deduplication Savings", savedLabel, `${fmtBytes(savedBytes)} saved · SHA-256 + Zstd`, "#a855f7"),
        ),
      );
      if (recounting) {
        host.append(el("p.rt-subnote", { style: { marginTop: "-6px", marginBottom: "10px" } },
          `Archive tile rows are still being recounted in the background (${nf(archiveTiles)} of at least ${nf(hotItems)} hot-cache tiles counted). Physical footprint, cache totals and retrieval speeds are live.`));
      }

      // 3. Sub-Millisecond Tiered Retrieval Speed Readout
      host.append(
        el("h3", "⚡ Sub-Millisecond 3-Tier Tile Retrieval Pipeline"),
        el("div", {
          style: {
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
            gap: "8px",
            marginBottom: "12px",
          },
        },
          card("Tier 0 · L1 RAM Ring", `${(speed.ram_avg_us || 0).toFixed(1)} µs avg`, `${nf(speed.ram_hits || 0)} hits · ${fmtBytes(speed.ram_cache_bytes || 0)} (${nf(speed.ram_cache_items || 0)} tiles)`, "#10b981"),
          card("Tier 1 · Hot NVMe SSD", `${(speed.hot_ssd_avg_us || 0).toFixed(1)} µs avg`, `${nf(speed.hot_ssd_hits || 0)} hits · ${fmtBytes(speed.hot_cache_bytes || 0)} (${nf(speed.hot_cache_items || 0)} tiles)`, "#3b82f6"),
          card("Tier 2 · Bulk Archive", `${((speed.bulk_db_avg_us || 0) / 1000).toFixed(2)} ms avg`, `${nf(speed.bulk_db_hits || 0)} hits · Content-Addressed SQLite`, "#f59e0b"),
          card("Predictive Prefetcher", `${nf(speed.prefetched || speed.prefetch_queued || 0)} prefetched`, `Velocity-vector ring warmups (${nf(speed.negative_hits || 0)} negative hits)`, "#a855f7"),
        ),
      );

      // 4. Fun Real-World Cartographic Equivalents
      host.append(
        el("h3", "🌍 Fun Cartographic Scale Equivalents"),
        el("div", {
          style: {
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
            gap: "8px",
            marginBottom: "12px",
          },
        },
          card("Total Imagery Resolution", `${nf(Math.round(mp))} MP`, `256×256 px per tile${recounting ? " · cache + archive basis" : ""}`, "#38bdf8"),
          card("4K Ultra-HD Wall", `${nf(Math.round(screens4k))} screens`, "8.3 MP per 4K display", "#818cf8"),
          card("USGS 7.5′ Paper Quads", `${nf(Math.round(paperQuads))} maps`, "Equivalent paper map sheets", "#34d399"),
          card("1.44 MB Floppy Stack", `${nf(Math.round(floppies))} disks`, "3.5-inch HD floppies", "#fbbf24"),
        ),
      );

      // 5. Per-Layer Raster Breakdown Table
      if (rasters.length) {
        const maxTiles = Math.max(...rasters.map((r) => r.tiles_count ?? r.tiles ?? 0), 1);
        const tbl = el("table.t-compact",
          el("thead", el("tr", el("th", "Raster Layer"), el("th", "Category"), el("th", "Indexed Tiles"), el("th", "Disk Size"), el("th", "Zoom Range"), el("th", "Distribution"))),
        );
        const tb = el("tbody");
        for (const r of rasters) {
          const cnt = r.tiles_count ?? r.tiles ?? 0;
          const zMap = r.by_zoom || r.zooms || {};
          const zKeys = Object.keys(zMap).map(Number).sort((a, b) => a - b);
          const zRange = zKeys.length ? `z${zKeys[0]}–z${zKeys[zKeys.length - 1]}` : (r.minzoom != null ? `z${r.minzoom}–z${r.maxzoom}` : "—");
          const pct = Math.max(2, Math.round((cnt / maxTiles) * 100));
          tb.append(
            el("tr",
              el("td", el("strong", r.name || r.id || r.layer)),
              el("td", r.category || "basemap"),
              el("td.mono", nf(cnt)),
              el("td.mono", fmtBytes(r.disk_bytes || 0)),
              el("td.mono", zRange),
              el("td", { style: { minWidth: "120px" } },
                el("div", { style: { height: "7px", background: "var(--panel)", borderRadius: "4px", overflow: "hidden" } },
                  el("div", { style: { width: `${pct}%`, height: "100%", background: "var(--accent)" } }),
                ),
              ),
            ),
          );
        }
        tbl.append(tb);
        host.append(el("h3", `🗺️ Raster Tile Layers (${rasters.length})`), tbl);
      }

      // 6. Vector PMTiles & Search Indexes
      if (vectors.length) {
        const vtbl = el("table.t-compact",
          el("thead", el("tr", el("th", "Vector / Terrain Archive"), el("th", "Description"), el("th", "Size"))),
        );
        const vtb = el("tbody");
        for (const v of vectors) {
          vtb.append(
            el("tr",
              el("td", el("strong", v.name || v.id)),
              el("td", v.description || v.kind || "PMTiles Vector Archive"),
              el("td.mono", fmtBytes(v.bytes ?? v.size_bytes ?? 0)),
            ),
          );
        }
        vtbl.append(vtb);
        host.append(el("h3", "📐 Vector PMTiles, 3DEP Elevation & Geocoder Archives"), vtbl);
      }
    }).catch((e) => {
      host.innerHTML = "";
      host.append(el("p.err", `Could not load storage breakdown: ${e.message}`));
    });
  });
}

# atlas

Self-hosted LAN map, terrain, imagery, routing, collaborative worksheet, post-quantum account vault, and science server (`atlasd` + `geomath`). It runs inside a single Debian LXC container on Proxmox, serves over TLS 1.3 (HTTP/3 + WebTransport + HTTP/2), and keeps working offline once areas are cached or mirrored to an edge box.

![Atlas 3D Terrain and Basemap Viewer](docs/screenshots/01-overview-3d-terrain.png)

- **Viewer:** `https://atlas.example.com/` (MapLibre GL JS: 3D terrain, globe projection, 41 configured map layers, 26 vector styles, time slider, routing, RF/horizon tools, shared worksheets, encrypted accounts)
- **Science globe:** `/science/` (Three.js WebGL Earth with real-time Rayleigh/Mie/ozone atmosphere, civil/nautical/astronomical twilight terminator, BSC5 stars, live SGP4 satellites, and explainer panels)
- **Admin:** `/admin.html` (API keys, seed jobs, pull adapters, storage/cache controls)

Everything stays private to the LAN: the hostname resolves to a private address and `nftables` only admits RFC 1918, CGNAT/Tailscale, and loopback source ranges.

## Screenshots

### Multi-Route Planner & Corridor Explorer
![Multi-Route Planner and Corridor Explorer](docs/screenshots/02-route-corridor-explorer.png)

Computes up to five route alternatives (`fastest`, `scenic`, `no_highways`, `no_tolls`, `shortest`) via OSRM and Valhalla, overlays route geometry with turn-by-turn directions, filters low-clearance bridges, scans corridors for hazards/camping/fuel/water/weather, and drives or flies routes in 3D.

### Terrain Elevation & 3D Fresnel RF Path Profile
![Terrain Elevation and 3D Fresnel RF Path Profile](docs/screenshots/03-terrain-rf-analysis.png)

Samples the 3DEP elevation grid to render true-curvature Earth bulge, first Fresnel zone clearance (with 60% line), Deygout/Bullington/ITM diffraction loss, and depth-tested 3D Fresnel corridors directly over mountainous terrain.

### Desktop-Windowed Shared LAN Worksheets
![Desktop-Windowed Shared LAN Worksheets](docs/screenshots/04-desktop-worksheets.png)

Real-time SSE collaborative worksheets support Aero Snap edge docking (`Left`, `Right`, `Bottom`, `Float`, maximize), 8-edge resizing, minimized bottom taskbar with `Cascade`, pop-out checklists/commute/compare/excluded windows, and OSRM commute matrix routing against external seed files.

### Post-Quantum User Accounts & Encrypted Vault
![Post-Quantum User Accounts and Encrypted Vault](docs/screenshots/05-pq-account-vault.png)

Unregistered guests run 100% locally in browser IndexedDB without sign-in prompts, while registered accounts get isolated `ML-KEM-1024` keypairs, Argon2id credentials, and automatic `AES-256-GCM` server vault synchronization.

### 3D Science Globe & Atmospheric Scattering
![3D Science Globe and Atmospheric Scattering](docs/screenshots/06-science-globe.png)

Standalone WebGL globe backed by `/api/sci/*` (`geomath`) showing USGS imagery over 3DEP terrain, atmospheric scattering, twilight bands, 8,404 BSC5 stars, geoid undulation, and SGP4 satellite tracks.

## Capabilities

- **Viewer, Basemaps & Time Layers:** 41 configured catalog entries across imagery (USGS NAIP 0.3 to 0.6 m, Esri World Imagery/Clarity, NASA GIBS daily), terrain (3DEP Terrarium + hillshade + global), aviation charts (56-day FAA VFR/IFR cycle tracking), weather (GOES-East bands every 10 min, NEXRAD composite every 5 min), FEMA flood zones, USFS trails/roads, OpenSeaMap, and Protomaps OSM/3DEP contour vector tiles. Includes 6 keyboard presets (`1` Weather now, `2` Flood, `Shift+3` Aviation, `4` Radio, `5` Backcountry, `6` Dark skies), swipe compare (`C`), MGRS/lat-lon coordinate grids (`G`), offline pack downloads, and PNG/print export.
- **Routing, Drive-Time Bubbles & 3D Simulation:** OSRM and Valhalla routing with selectable profiles, multi-stop `via` points, 24x7 OSRM driving-distance and drive-time reach contour rings (`D`), corridor scans with RV/truck vehicle height filters, multi-day leg splits, route weather forecasts, and interactive 3D chase-cam / orbital fly-over simulation.
- **Terrain, Sightlines, RF & 3D Property Plans:** Point elevation profiles (`E`), 360-degree skyline horizon panoramas with GNIS peaks and solar/lunar arcs (`H`), Look-Towards terrain sightline tool (`W`), single/mosaic RF viewsheds (`V`), RF path profiles (`Shift+R`) with variable k-factor refraction, live SGP4 satellite pass prediction masked by real terrain (`Shift+S`), and interactive 3D parcel / structure planning.
- **Desktop-Windowed Shared LAN Worksheets (`Shift+W`):** Open any worksheet via `/w/{id}` or configured shortcuts in `atlas.json` (no private coordinates committed to git). Supports draggable windows, edge docking, floating pop-outs (`Call Checklist`, `Commute Ranking`, `Side-by-Side Compare`, `Excluded List`, `Live Activity`), optimistic revision concurrency over Server-Sent Events, Markdown/JSON export, and clickable anchor commute routing.
- **Post-Quantum Accounts & Server Vault Sync:**

| Mode | Storage Location | Cryptography & Auth |
|---|---|---|
| Guest (Unregistered) | Browser IndexedDB + `localStorage` only (`GET/PUT /api/account/vault` returns `401`) | `AES-256-GCM` local vault, optional client passphrase via `PBKDF2-SHA512` (310,000 iterations) |
| Registered Account | Encrypted per-save copy in SQLite `user_vaults` + browser cache | `Argon2id` (64 MiB, t=3, p=4), 256-bit `SHA3-256` hashed opaque cookie (`atlas_session`, `HttpOnly; SameSite=Strict`), per-user `ML-KEM-1024` (NIST FIPS 203) + `HKDF-SHA3-256` + `AES-256-GCM`, `TLS 1.3 X25519MLKEM768` on HTTP/3 |

Account features include 8 single-use `SHA3-256` recovery codes (vault survives password reset), active device session listing and revocation, in-place `ML-KEM-1024` key rotation (`POST /api/account/rotate-kem`), first-user `admin` role promotion, per-IP auth write rate limiting, `"allow_registration": false` lockdown toggle, and `"pq_master_key_path"` master key override (`0600`).

## Codebase Breakdown

Measured across tracked source files in the repository (excluding `web/vendor/` third-party bundles and binary assets):

| Language / Type | Files | Lines | Scope |
|---|---|---|---|
| Go (`.go`) | 78 | 27,370 | `cmd/` binaries, `internal/` server/storage/crypto/worksheets, `geomath/` library |
| JavaScript ES Modules (`.js`) | 82 | 26,239 | `web/` viewer, map engine, routing, RF tools, worksheets UI, account sync, `/science/` UI |
| Documentation (`.md`) | 9 | 1,467 | `README.md`, `CREDITS.md`, `docs/*.md`, `deploy/adapters/README.md` |
| CDP Browser Tests (`.mjs`) | 2 | 1,284 | Headless Chromium integration suite (`web/test/cdp.mjs`, `web/test/run.mjs`) |
| Stylesheets (`.css`) | 2 | 894 | Viewer styles (`web/app.css`) and science globe (`geomath/web/style.css`) |
| Python (`.py`) | 5 | 869 | Terrain/coverage tile pipeline, layer table generator, adapter applier |
| HTML & Shell (`.html`, `.sh`) | 13 | 596 | App shell, admin console, science globe, build/sync scripts |

- **Binaries (`cmd/`):** `atlasd` (main server + CLI key/coverage subcommands), `atlas-edge` (local consumer LAN mirror), `atlas-bench` (delivery transport benchmark), `geomath/cmd/scidemo` (standalone science server).
- **Backend Packages (`internal/`):** `auth` (keys + WebAuthn IP grants), `edge`, `gaz` (GNIS FTS5), `poi` (GeoJSON store, MVT builder, SSE, transforms), `route` (OSRM + Valhalla proxy, reach fields, commute matrices), `seed`, `server`, `store` (RAM/SSD/MBTiles/PMTiles), `stream` (WebTransport/HTTP3 frame multiplexer), `tiles`, `users` (PQ auth + `ML-KEM-1024` vault), `worksheets` (seed loader, revisions, SSE stream).

## Architecture

```
 clients (browsers, SpectraNode, tar1090, Pi nodes, atlas-edge mirrors)
        │  HTTPS (TLS 1.3, HTTP/2; HTTP/3 X25519MLKEM768 + WebTransport)
 ┌──────▼──────┐
 │   Caddy     │  LAN-only bind, Let's Encrypt cert (DNS-01), access log redacted
 └──────┬──────┘
 ┌──────▼───────────────────────────────────────────────────────────────────┐
 │ atlasd (Go)                                                              │
 │  auth:       per-client SHA-256 keys, scopes, trusted_lan, passkey bind  │
 │  users:      Argon2id auth, SHA3-256 sessions, ML-KEM-1024 server vaults │
 │  tiles:      RAM LRU -> SSD hot cache (LRU) -> bulk archives -> upstream │
 │              negative index, neighbor prefetch, ETag/304, overzoom       │
 │  vector:     PMTiles (OSM / Protomaps, 3DEP contours)                    │
 │  route:      OSRM + Valhalla routing, 24x7 reach fields, commute matrix  │
 │  worksheets: collaborative JSON documents, external seeds, SSE deltas    │
 │  seed:       bbox / radius / route-corridor jobs, resumable, polite      │
 │  POI:        project layers, GeoJSON CRUD, on-the-fly MVT, SSE, adapters │
 │  gaz:        GNIS gazetteer (SQLite FTS5)                                │
 │  sci:        geomath HTTP API (geodesy, astro, atmosphere, RF, orbits)   │
 └──────┬──────────────────────────────┬────────────────────────────────────┘
   SSD (hot LRU volume, e.g. 80 GB)   HDD bulk bind mount
   hot.db LRU cache                   raster/*.mbtiles, pmtiles/*.pmtiles,
                                      gaz.db, atlas.db, mode-0600 PQ key
```

- **Storage tiers:** Reads check RAM (`ram_cache_gb`), then the SSD hot cache (`hot_cap_gb`, LRU eviction), then bulk archives on HDD, then upstream sources for proxied layers. Upstream fetches write through to bulk per layer cache policy and promote to SSD and RAM.
- **Archives & state:** Raster archives are standard SQLite MBTiles (`one file per layer`); vector sets are PMTiles. All map tile data under `/srv/atlas` is re-derivable from public upstream datasets (`backup=0`). User accounts, API keys, POI layers, and runtime worksheet edits persist in `atlas.db`.

## Science Layer (`geomath`)

`geomath/` is a standalone zero-dependency Go module (`github.com/sworrl/atlas/geomath`) mounted at `/api/sci/`. Every model serves equations, primary sources, stated limits, and measured accuracy via `GET /api/sci/explain/{id}` (`go test -v ./...` in `geomath/` validates all 8 subpackages).

| Package | Model | Validated Against | Max Error Measured |
|---|---|---|---|
| `wgs84` | WGS84 ellipsoid, geodetic <-> ECEF, ENU | 100,000-point round trip (-10 to 20,000 km) | 1.98x10^-8 m |
| `geodesic` | Karney inverse/direct geodesics, polygon area, rhumb comparison | GeodTest-short (10,000 lines) | 7.45x10^-9 m; 2.94x10^-5" azimuth |
| `geoid` | EGM2008 2.5' and EGM96 5' grids | GeographicLib `GeoidEval` (9 points) | 0.0128 m (EGM2008); 0.0009 m (EGM96) |
| `astro` | NREL SPA sun, Moon, VSOP87 planets, BSC5 stars, IAU 2006/1980, eclipses | SPA vector, Meeus 47.a/48.a/33.a/23.a, SOFA | 2x10^-6 deg (sun zenith); <=0.4" planets |
| `atmo` | US Standard Atmosphere 1976, Bennett/Saemundsson refraction, ITU-R P.453 | 1976 table (0 to 80 km), Meeus 16.a, Bucholtz 1995 | 0.000457 K temp; 0.10% Rayleigh beta |
| `rf` | Fresnel zones, P.526 knife-edge, Deygout, Bullington, ITM, viewshed, horizon | NTIA ITM 5 regression cases & hand checks | 0.002 dB (hand); exact match on ITM suite |
| `orbit` | SGP4 propagator and terrain-masked pass prediction | Vallado verification set (31 sats, 559 epochs) | 1.17x10^-7 km position |

See [docs/science.md](docs/science.md) for known limits and go-satellite bug fixes.

## Delivery Tier & Benchmarks

Tile delivery paths and benchmark numbers on a 1,000-tile sweep (~27 MB of OSM z14 vector + 3DEP z13 Terrain-RGB), measured on a co-located consumer VM (0.11 ms RTT) and LAN browser clients in [docs/delivery.md](docs/delivery.md):

| Transport | Cold p50 / p95 (ms) | Cold Throughput | Warm p50 / p95 (ms) | Warm Throughput | Notes |
|---|---|---|---|---|---|
| `atlas-edge` (local mirror) | 0.87 / 1,234 | 93 tiles/s (first sync) | 0.7 to 0.9 / 3.8 to 5.1 | **7,541 to 10,531 tiles/s** | Regional PMTiles extract + SQLite LRU + RAM tier |
| Batch over HTTP/2 (`POST /api/tiles/batch`) | -- | 944 tiles/s | -- | **6,138 tiles/s** | 32 parallel server workers, ETag revalidation |
| WebTransport Stream (`:4433/wt`) | -- | 932 tiles/s | -- | **4,431 tiles/s** (6,265 quiet) | Bidirectional QUIC frame mux, 24 workers/session |
| HTTP/3 direct (`atlasd` `:4433`) | 2.2 / 117 | 582 tiles/s | 2.2 / 5.4 | 3,982 tiles/s (4,439 quiet) | Bypasses Caddy reverse-proxy hop |
| HTTP/3 via Caddy (`:443`) | 9.8 / 309 | 288 tiles/s | 4.2 / 16 | 2,247 tiles/s | Standard HTTPS/3 Alt-Svc path |
| Browser pan sweep (24x 300px steps) | -- | -- | **576 to 656 ms/step** | -- | `atlas://` WebTransport + 450 ms prediction vs 1,142 to 1,180 ms/step H3 |

## Data Layers and Licenses

Generated from `deploy/atlas.json` by `scripts/gen-layer-table.py`. "Cache policy"
is what atlas does with the tiles. For the Esri layers this is a
**user-configured** choice for a personal LAN deployment, not a legal claim.
Change `cache` / `seedable` per layer in the config to suit your own situation.

<!-- LAYERS:BEGIN -->
| Layer | Group | Zoom | Licence | Cache policy | Attribution |
|---|---|---|---|---|---|
| `usgs-topo` USGS Topo | basemap | 0–16 | Public domain (USGS) | cached + seedable | USGS The National Map: National Boundaries Dataset, 3DEP, GNIS, NHD, NLCD, NAIP |
| `usgs-imagery-topo` USGS Imagery + Topo | imagery | 0–16 | Public domain (USGS) | cached + seedable | USGS The National Map: Orthoimagery and US Topo |
| `usgs-imagery` USGS Imagery | imagery | 0–16 | Public domain (USGS/USDA) | cached + seedable | USDA, USGS The National Map: Orthoimagery |
| `usgs-shaded-relief` USGS Shaded Relief | terrain | 0–16 | Public domain (USGS) | cached + seedable | USGS The National Map: 3D Elevation Program |
| `naip` NAIP Plus (0.3-0.6 m) | imagery | 12–18 | Public domain (USDA FSA / USGS) | cached + seedable | USDA NAIP / USGS The National Map: NAIP Plus |
| `imagery` Satellite (best cached: NAIP where seeded, else USGS) | imagery | 0–18 | Public domain | alias | USDA NAIP, USGS The National Map |
| `terrain` Terrain RGB (3DEP) | terrain | 0–14 | 3DEP public domain; Tilezen terrain see attribution | built locally (pipeline) | USGS 3DEP; elsewhere Mapzen/Tilezen Joerd (SRTM, GMTED2010, ETOPO1, NED and others) |
| `terrain-global` Terrain RGB (global) | terrain | 0–15 | Open data (see tilezen/joerd attribution) | cached + seedable | Mapzen/Tilezen Joerd: SRTM, GMTED2010, ETOPO1, NRCan CDEM, USGS NED/3DEP, and others |
| `hillshade` Hillshade (3DEP) | terrain | 5–14 | Public domain (USGS) | built locally (pipeline) | USGS 3DEP |
| `esri-imagery` Esri World Imagery | imagery | 0–19 | Esri Terms of Use | user-configured: cached + seedable for personal LAN use (polite: 1 connection, ≤4 req/s with jitter, backs off on 429, pauses on repeated 403) | Powered by Esri · Imagery: Esri, Vantor, Earthstar Geographics, GIS User Community |
| `esri-clarity` Esri World Imagery (Clarity, latest) | imagery | 0–19 | Esri Terms of Use | user-configured: cached + seedable for personal LAN use (polite: 1 connection, ≤4 req/s with jitter, backs off on 429, pauses on repeated 403) | Powered by Esri · Imagery: Esri, Vantor, Earthstar Geographics, GIS User Community |
| `esri-transportation` Esri roads (overlay) | overlay | 0–19 | Esri Terms of Use | user-configured: cached + seedable for personal LAN use (polite: 1 connection, ≤4 req/s with jitter, backs off on 429, pauses on repeated 403) | Powered by Esri · Labels/roads: Esri, HERE, Garmin · © OpenStreetMap contributors |
| `esri-places` Esri boundaries & places (overlay) | overlay | 0–19 | Esri Terms of Use | user-configured: cached + seedable for personal LAN use (polite: 1 connection, ≤4 req/s with jitter, backs off on 429, pauses on repeated 403) | Powered by Esri · Labels/roads: Esri, HERE, Garmin · © OpenStreetMap contributors |
| `esri-topo` Esri World Topographic | basemap | 0–19 | Esri Terms of Use | user-configured: cached + seedable for personal LAN use (polite: 1 connection, ≤4 req/s with jitter, backs off on 429, pauses on repeated 403) | Powered by Esri · Esri, HERE, Garmin, FAO, NOAA, USGS, © OpenStreetMap contributors |
| `esri-streets` Esri World Street Map | basemap | 0–19 | Esri Terms of Use | user-configured: cached + seedable for personal LAN use (polite: 1 connection, ≤4 req/s with jitter, backs off on 429, pauses on repeated 403) | Powered by Esri · Esri, HERE, Garmin, USGS, © OpenStreetMap contributors |
| `esri-dark-gray` Esri Dark Gray Canvas | basemap | 0–16 | Esri Terms of Use | user-configured: cached + seedable for personal LAN use (polite: 1 connection, ≤4 req/s with jitter, backs off on 429, pauses on repeated 403) | Powered by Esri · Esri, HERE, Garmin, © OpenStreetMap contributors |
| `opentopomap` OpenTopoMap | basemap | 0–17 | CC BY-SA 3.0 (style), ODbL (data) | cache-on-view only (volunteer-run server: never seeded) | Map data: © OpenStreetMap contributors, SRTM · Map style: © OpenTopoMap (CC-BY-SA) |
| `gibs-viirs-truecolor` NASA VIIRS NOAA-20 true colour (daily) | imagery | 0–9 | Public domain (NASA) | daily frames, 14 kept | Imagery: NASA EOSDIS GIBS, VIIRS NOAA-20 |
| `gibs-modis-truecolor` NASA MODIS Terra true colour (daily) | imagery | 0–9 | Public domain (NASA) | daily frames, 14 kept | Imagery: NASA EOSDIS GIBS, MODIS Terra |
| `gibs-black-marble` VIIRS Black Marble (night lights / light pollution) | overlay | 0–8 | Public domain (NASA) | cached + seedable | NASA Earth Observatory / GIBS, VIIRS Black Marble 2016 |
| `goes-east-geocolor` GOES-East GeoColor | weather | 0–7 | Public domain (NOAA/NASA) | time frames every 10 min, 36 kept | NOAA GOES-East ABI via NASA EOSDIS GIBS |
| `goes-east-visible` GOES-East visible (band 2) | weather | 0–7 | Public domain (NOAA/NASA) | time frames every 10 min, 36 kept | NOAA GOES-East ABI via NASA EOSDIS GIBS |
| `goes-east-infrared` GOES-East infrared (band 13) | weather | 0–6 | Public domain (NOAA/NASA) | time frames every 10 min, 36 kept | NOAA GOES-East ABI via NASA EOSDIS GIBS |
| `goes-east-airmass` GOES-East Air Mass RGB (water vapour) | weather | 0–6 | Public domain (NOAA/NASA) | time frames every 10 min, 36 kept | NOAA GOES-East ABI via NASA EOSDIS GIBS |
| `goes-east-watervapor` GOES-East water vapour (IEM) | weather | 0–9 | Public domain (NOAA); IEM courtesy | cached 600 s | NOAA GOES-East via Iowa Environmental Mesonet |
| `radar` NEXRAD composite reflectivity | weather | 0–12 | Public domain (NOAA); IEM courtesy | time frames every 5 min, 288 kept | NOAA NWS NEXRAD via Iowa Environmental Mesonet |
| `faa-vfr-sectional` FAA VFR sectional | aviation | 8–12 | Public domain (FAA) | cached, refreshed each 56-day FAA cycle | Federal Aviation Administration, Aeronautical Information Services |
| `faa-vfr-terminal` FAA VFR terminal area | aviation | 10–12 | Public domain (FAA) | cached, refreshed each 56-day FAA cycle | Federal Aviation Administration, Aeronautical Information Services |
| `faa-ifr-low` FAA IFR enroute low | aviation | 7–12 | Public domain (FAA) | cached, refreshed each 56-day FAA cycle | Federal Aviation Administration, Aeronautical Information Services |
| `faa-ifr-high` FAA IFR enroute high | aviation | 5–9 | Public domain (FAA) | cached, refreshed each 56-day FAA cycle | Federal Aviation Administration, Aeronautical Information Services |
| `usgs-hydro` USGS hydrography (NHD) | hydro | 0–16 | Public domain (USGS) | cached + seedable | USGS The National Map: National Hydrography Dataset |
| `fema-flood` FEMA flood hazard zones (NFHL) | hydro | 12–17 | Public domain (FEMA) | cache-on-view (dynamic map service) | FEMA National Flood Hazard Layer |
| `tiger-boundaries` Census boundaries (states, counties, places) | boundaries | 4–14 | Public domain (U.S. Census Bureau) | cached + seedable | U.S. Census Bureau TIGERweb |
| `usfs-roads` USFS roads | recreation | 10–16 | Public domain (USDA FS) | cache-on-view (dynamic map service) | USDA Forest Service EDW |
| `usfs-trails` USFS trails | recreation | 10–16 | Public domain (USDA FS) | cache-on-view (dynamic map service) | USDA Forest Service EDW |
| `usgs-names` USGS geographic names (GNIS labels) | labels | 6–16 | Public domain (USGS) | cached + seedable | USGS The National Map: GNIS |
| `usgs-contours` USGS contours (National Map) | terrain | 11–16 | Public domain (USGS) | cache-on-view (dynamic map service) | USGS The National Map: 3DEP contours |
| `openseamap` OpenSeaMap seamarks | marine | 9–18 | CC BY-SA 2.0 | cache-on-view only (community server: never seeded) | © OpenSeaMap contributors (CC BY-SA 2.0) |
| `radio-nwr-coverage` NOAA Weather Radio coverage (computed) | radio | 5–12 | Derived from public-domain data | built locally (pipeline) | atlas geomath viewshed on USGS 3DEP; transmitters: NWS/FCC via SpectraNode |
| `osm` OpenStreetMap (Protomaps) (vector) | vector | per archive | ODbL 1.0 (data); Protomaps basemap build | built locally | © OpenStreetMap contributors (ODbL); Protomaps |
| `contours` Contours (3DEP) (vector) | vector | per archive | Public domain (USGS) | built locally | USGS 3DEP |
<!-- LAYERS:END -->

POI layers and transforms are documented in [docs/poi.md](docs/poi.md) and [docs/poi-sources.md](docs/poi-sources.md). Full attribution lives in [CREDITS.md](CREDITS.md).

## API & Access Model

Full request/response contracts are documented in [docs/api.md](docs/api.md).

| Endpoint Group | Purpose |
|---|---|
| `GET /tiles/{layer}/{z}/{x}/{y}.{ext}`, `/tiles/{layer}.json`, `/api/frames/{layer}` | Raster XYZ tiles (`?t=` time frames, `?v=` immutable ETag caching) and TileJSON |
| `GET /terrain/{z}/{x}/{y}.png`, `/terrain.json`, `GET /api/elevation` | Terrarium DEM tiles (`elev_m = R*256 + G + B/256 - 32768`) and bilinear elevation query |
| `GET /v/{set}/{z}/{x}/{y}.pbf`, `/styles/{theme}.json`, `/api/layers` | Vector PMTiles (`osm`, `contours`), 26 MapLibre themes, layer catalog with archive sizes |
| `GET /api/search`, `/api/reverse`, `/api/peaks`, `/api/airports/nearby`, `/api/forecast` | Offline GNIS gazetteer + POI search, reverse lookup, summit/airport lookup, weather |
| `GET/POST /api/route`, `/api/route/field`, `/api/route/matrix` | Multi-option road routing, 24x7 reach contour fields, OSRM/Valhalla commute matrices |
| `GET/POST/PUT/PATCH/DELETE /api/worksheets/...`, `/api/worksheets/{id}/stream` | Shared LAN worksheets, entry/anchor patches, restricted items, reset, and SSE deltas |
| `GET/POST/DELETE /api/account/...` (`/me`, `/register`, `/login`, `/recover`, `/rotate-kem`, `/vault`) | Post-quantum user accounts, session management, key rotation, and `ML-KEM-1024` vault sync |
| `POST /api/seed`, `/api/seed/estimate`, `GET/DELETE /api/seed[/{id}]` | Pre-seeding by `bbox`, `center`+`radius_km`, or `polyline`+`buffer_m` |
| `/api/poi/...`, `/poi/tiles/{layer}/{z}/{x}/{y}.pbf` | Project overlay CRUD, corridor POI search, on-the-fly MVT tiles, SSE live stream, adapters |
| `GET /api/sci/...` | Geodesy, astronomy, atmosphere, RF propagation, SGP4 orbits, and explainers |
| `POST /api/tiles/batch`, `/api/sync/{manifest,changes,file}`, `/api/health`, `/metrics` | Framed tile batching, edge mirror sync (`Range`), health status, and Prometheus metrics |

### Access Model & Keys

- **Trusted LAN read access:** Clients inside `trusted_lan` (defaults to RFC 1918, `100.64.0.0/10`, loopback, `fc00::/7`, link-local) can view maps, tiles, search, science endpoints, WebTransport streams, and shared LAN worksheets without an API key, rate-limited per IP (`anon_rps` 400/s reads, `anon_compute_rps` 1/s heavy compute). Set `lan_open_read: false` in `atlas.json` to disable anonymous reads.
- **Scoped backend keys:** `/api/admin/*`, `/metrics`, key management, seed submit/cancel, POI writes, adapters, and private POI layers always require a key passed via `X-Atlas-Key`, `Authorization: Bearer atk_...`, `?key=`, or `atlas_key` cookie (stored SHA-256 hashed on the server). Proxies send `X-Atlas-Base` so Atlas rewrites URLs without echoing keys.
- **Account sessions:** `/api/account/vault` is strictly isolated from guest/LAN access and returns `401` unless authenticated via an active `atlas_session` cookie (`HttpOnly; SameSite=Strict`) or `Bearer atpq_...` token.

| Scope | Allows |
|---|---|
| `tiles:read` | Tiles, styles, catalog, search, routing, science |
| `seed` | Seed job creation, estimation, and cancellation |
| `poi:read` | LAN-visible POI layers and SSE stream |
| `poi:read:<project>` | That project's private POI layers |
| `poi:write:<project>` | Create and update that project's POI layers and pull adapters |
| `admin` | Full administration, key management, hot purge, and metrics |

Issue keys from `/admin.html` or directly on the server:

```sh
runuser -u atlas -- atlasd keys create -name my-laptop -scopes "tiles:read poi:read"
```

## Multi-Project Integration & External Adapters

Sample layer and pull-adapter configurations live in `deploy/adapters/` (`deploy/adapters/README.md`) with zero secrets or private coordinates committed:

- **SpectraNode (`spectranode-*.json`):** Pulls ADS-B aircraft, NWR/FM transmitters, SGP4 satellite tracks, terrain-computed coverage outlines, station markers, and anonymous opt-in sensor clusters.
- **Gattrose-NG / BeaconFix:** Push live wardriving fixes and RF emitter records into Atlas via `POST /api/poi/layers/{layer}/features` using a scoped `poi:write:<project>` key.
- **Home Assistant (`homeassistant-rv.json`):** Pulls `device_tracker` and `zone` entities via `homeassistant.states`.
- **WanderMage (`wandermage.json`) & Duskfall (`duskfall-feeds.json`):** Defines trip/campground/feed overlays (`wandermage.trips`, `wandermage.campgrounds`, `duskfall.feeds`) synced by push scripts or pull intervals.
- **Runtime Worksheet Seeds:** Place non-public JSON seeds in the path set by `worksheet_seeds_dir` (for example `/etc/atlas/worksheets`) and bind short URLs in `worksheet_shortcuts` inside `/etc/atlas/atlas.json`.

## Adding a Region or Layer

- **Imagery or topo tiles for an area:**

  ```sh
  curl -H "X-Atlas-Key: $KEY" -d '{"name":"my-trip","layers":["naip"],"minzoom":12,"maxzoom":17,"center":[-105.2705,40.0150],"radius_km":50}' \
    https://atlas.example.com/api/seed
  ```

  Estimate first with `POST /api/seed/estimate`. Keep `naip` (max z18) and USGS cached layers (max z16) in separate jobs so layer clamping does not cap NAIP zooms.

- **3DEP terrain for a new region:**
  1. Download USGS 1/3" or 1" GeoTIFFs into `/srv/atlas/bulk/src/dem/`.
  2. Build a VRT and run `scripts/terrain_build.py --vrt ... --bbox W S E N --zooms 13-14` for Terrarium and hillshade tiles.
  3. Run `scripts/contours_build.sh DEM.tif OUT.pmtiles`.
  4. Purge cached tiles from `/admin.html` (prefix `terrain/`).
- **OSM vector extract:** `pmtiles extract https://build.protomaps.com/<date>.pmtiles out.pmtiles --region=region.geojson`, then add an entry under `vectors` in `atlas.json`.
- **Computed radio coverage mosaic:**
  1. `runuser -u atlas -- atlasd coverage -in tx.geojson -out /srv/atlas/bulk/work/cov-x -radius 70`
  2. `runuser -u atlas -- atlas-coverage-tiles /srv/atlas/bulk/work/cov-x <layer-id>`
  3. Register the `<layer-id>` as a `store` layer in config.
- **New upstream layer:** Add the layer entry in `deploy/atlas.json` (`kind`, `cache`, `seedable`, attribution, license), run `scripts/gen-layer-table.py`, and run `make deploy`.

## Running on Proxmox

The reference setup runs in an unprivileged Debian 13 LXC container on Proxmox:

- **Root disk:** 16 GB on `local-lvm`
- **Mount points (`backup=0`):** `mp0` HDD bind mount to `/srv/atlas/bulk` and `mp1` SSD volume (e.g. 80 GB) to `/srv/atlas/hot`
- **Resources:** 4 CPU cores, 8 GB RAM
- **Services:** `atlasd` (systemd unit running as `atlas`), Caddy (LAN TLS termination), `nftables`, and weekly cert renewal timer

```sh
make deploy        # rsync repo, build binaries on target, install web/styles/units/Caddy/firewall
make test          # run Go tests (atlas + geomath) on target
```

**TLS:** Let's Encrypt certs issue over Cloudflare DNS-01. Configure `CLOUDFLARE_DNS_API_TOKEN=...` plus optional `ATLAS_DOMAIN` / `ACME_EMAIL` in `/etc/atlas/cloudflare.env` for automated renewal.

## Documentation & License

- [docs/api.md](docs/api.md) - HTTP endpoints, authentication, POI, seeding, worksheets, and `/api/account/*` contracts
- [docs/delivery.md](docs/delivery.md) - `atlas-edge`, WebTransport stream protocol, batch endpoints, and throughput benchmarks
- [docs/science.md](docs/science.md) - `geomath` physical models, accuracy validation, and known limits
- [docs/poi.md](docs/poi.md) & [docs/poi-sources.md](docs/poi-sources.md) - Overlay layers, pull transforms, and external sources
- [docs/viewer-spec.md](docs/viewer-spec.md) - Viewer state and interaction specification
- [deploy/adapters/README.md](deploy/adapters/README.md) - Integration adapter walkthrough
- [CREDITS.md](CREDITS.md) - Upstream dataset and library attributions

**License:** `GPL-3.0-or-later`. See [LICENSE](LICENSE). Map and science data sources retain their respective licenses listed above and in [CREDITS.md](CREDITS.md).

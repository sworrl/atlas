# atlas

A self-hosted "Google Earth at home": a map, terrain, imagery and POI server
for a private LAN, plus a science layer (geodesy, sun/moon/stars, atmosphere,
RF propagation) for teaching and analysis. It runs as one small Proxmox LXC.
Every device and server on the LAN uses it over an encrypted, key-authenticated
API. It keeps working offline once data is cached.

- **Viewer:** `https://atlas.example.com/` (MapLibre GL JS: globe, 3D terrain, themes, overlays, POIs, time slider, search)
- **Science globe:** `/science/`, with an explainer panel for every model
- **Admin:** `/admin.html` (keys, seed jobs, adapters, caches)

Nothing is exposed to the internet: the name resolves to a private address, and
the container firewall only admits private source ranges.

## Architecture

```
 clients (browsers, SpectraNode, tar1090, Pi nodes, atlas-edge mirrors)
        │  HTTPS (TLS 1.3, HTTP/2; HTTP/3 + WebTransport where enabled)
 ┌──────▼──────┐
 │   Caddy     │  LAN-only bind, Let's Encrypt cert (DNS-01), access log with keys redacted
 └──────┬──────┘
 ┌──────▼──────────────────────────────────────────────────────────────┐
 │ atlasd (Go)                                                          │
 │  auth: per-client API keys (SHA-256 hashed), scopes, rate limits     │
 │  tiles:  RAM LRU → SSD hot cache (LRU) → bulk archives → upstream    │
 │          negative index · neighbour prefetch · ETag/304 · overzoom   │
 │  vector: PMTiles (OSM / Protomaps, contours)                          │
 │  seed:   bbox / radius / route-corridor jobs, resumable, polite      │
 │  POI:    project layers, GeoJSON CRUD, MVT on the fly, SSE, adapters │
 │  gaz:    GNIS gazetteer (FTS5)                                        │
 │  sci:    geomath HTTP API (geodesy, astro, atmosphere, RF, orbits)   │
 └──────┬───────────────────────────┬──────────────────────────────────┘
   SSD (ssd512gb, 80 GB volume)   HDD (spin20tb bind mount)
   hot.db LRU cache               raster/*.mbtiles, pmtiles/*.pmtiles, src/, gaz.db
```

- **Storage tiers:** reads hit RAM first (`ram_cache_gb`), then the SSD hot cache (`hot_cap_gb`, LRU eviction), then the bulk archives on the HDD, and finally the upstream source for proxied layers. An upstream fetch is written through to bulk according to the layer's cache policy and promoted to SSD and RAM.
- **Archives:** raster archives are MBTiles (SQLite) files, one per layer, so ordinary MBTiles tools can read them. Vector data is PMTiles.
- **Re-derivable data:** everything under `/srv/atlas` is derived from public sources. The Proxmox mount points are flagged `backup=0`.

## Data layers and licences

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

POI layers and their sources are in [docs/poi.md](docs/poi.md) and [docs/poi-sources.md](docs/poi-sources.md).
Full attribution for data and vendored code is in [CREDITS.md](CREDITS.md).

## API

All endpoints except `/api/health`, the static viewer files, fonts and sprites require a key.

| Endpoint | Purpose |
|---|---|
| `GET /tiles/{layer}/{z}/{x}/{y}.{ext}[?t=frame][&v=version]` | Raster tile (XYZ). `?t=` selects a frame on time layers. With `?v=` the response is `immutable`. |
| `GET /tiles/{layer}.json` | TileJSON |
| `GET /api/frames/{layer}?n=` | Recent frame times for radar, GOES and GIBS daily layers |
| `GET /terrain/{z}/{x}/{y}.png`, `/terrain.json` | Terrarium elevation: `elev_m = R*256 + G + B/256 - 32768` |
| `GET /v/{set}/{z}/{x}/{y}.pbf`, `/v/{set}.json` | Vector tiles from PMTiles (`osm`, `contours`) |
| `GET /styles/{theme}.json` | MapLibre styles (see `/api/layers` → `themes`) |
| `GET /api/layers` | Catalogue: layers, licences, attribution, cache policy, freshness, archive sizes |
| `GET /api/elevation?lat=&lon=` | Point elevation (bilinear from the terrain tiles) |
| `GET /api/search?q=&lat=&lon=` | GNIS gazetteer plus POI search |
| `POST /api/seed`, `GET /api/seed[/{id}]`, `DELETE /api/seed/{id}`, `POST /api/seed/estimate` | Pre-seed an area: `bbox`, `center`+`radius_km`, or `polyline`+`buffer_m`, with zoom range, `frames`, `max_tiles` |
| `/api/poi/...`, `/poi/tiles/{layer}/{z}/{x}/{y}.pbf` | Overlay layers per project (see [docs/poi.md](docs/poi.md)) |
| `GET /api/sci/...` | Science API (see [docs/science.md](docs/science.md)) |
| `POST /api/tiles/batch`, `/api/sync/...` | Delivery tier: batched tiles and edge mirror sync (see [docs/delivery.md](docs/delivery.md)) |
| `GET /api/health`, `GET /metrics` (admin) | Health and Prometheus metrics |

### Access model

- **Viewer and reading are open to the LAN.** A client whose address is in `trusted_lan` uses the viewer, tiles (raster, vector, terrain), styles, TileJSON, glyphs and sprites without a key. The same goes for LAN-visible POI layers, search, the science endpoints, viewshed/coverage compute, the HTTP/3 + WebTransport stream and batch tiles.
  - `trusted_lan` defaults to RFC1918, 100.64/10 (CGNAT/Tailscale), loopback, `fc00::/7`, link-local, and the LAN's IPv6 /64.
  - Anonymous clients are rate-limited per IP: `anon_rps` (400/s) for reads and `anon_compute_rps` (1/s) for viewsheds, path profiles, horizons and pass predictions.
- **Backend use needs a key, even from the LAN:** `/api/admin/*`, `/metrics`, key management, seed submit/cancel, POI writes and adapters, and private POI layers. Server-to-server clients keep using keys with their own scopes and rate limits.
- **Trust comes from the real client address.** Caddy terminates TLS and sets `X-Real-IP` and `X-Forwarded-For`. atlasd believes those headers only when the TCP peer is Caddy on loopback, and Caddy itself ignores client-supplied forwarding headers. On atlasd's own HTTP/3 listener the UDP peer address is used. `internal/auth/auth_test.go` covers forged headers.
- **Nothing is exposed to the internet:** Caddy binds only the LAN address, and nftables admits only private sources.
- **Monitoring:** `/api/admin/stats` → `access` reports anonymous and keyed requests separately, plus the busiest anonymous IPs.
- **Turning it off:** set `lan_open_read: false` to require keys everywhere.

### Keys

Send the key as the `X-Atlas-Key` header, as `Authorization: Bearer …`, or as
`?key=` for map libraries that can't set headers. The viewer stores it in a
same-site cookie.

| Scope | Allows |
|---|---|
| `tiles:read` | Tiles, styles, catalogue, search, science |
| `seed` | Seed jobs |
| `poi:read` | LAN-visible POI layers |
| `poi:read:<project>` | That project's private POI layers |
| `poi:write:<project>` | Create and update that project's POI layers and adapters |
| `admin` | Everything, including key management |

You can issue keys on the admin page or on the server:

```sh
runuser -u atlas -- atlasd keys create -name my-laptop -scopes "tiles:read poi:read"
```

Keys are shown once and stored only as SHA-256 hashes. Each key has its own rate
limit. Proxies such as SpectraNode's console send `X-Atlas-Base`. atlas then
roots generated URLs at the proxy and never echoes the key, so the key stays on
the server.

## Science / geomath

`geomath/` is a separate Go module with no third-party dependencies, so other
projects (SpectraNode) can import it. It covers:

- WGS84 ellipsoid, and GeographicLib-accurate geodesics with rhumb and spherical comparisons
- EGM2008 and EGM96 geoid models
- NREL SPA sun position, Moon, planets and stars (BSC5)
- Earth orientation and twilight
- US Standard Atmosphere 1976, refraction, and ITU-R P.453 k-factor
- RF path loss: Fresnel zones, knife-edge, Deygout, Bullington and ITM, plus viewsheds
- SGP4 satellite passes masked by real terrain

Every model publishes an explainer containing its equations, sources, stated
accuracy and the error measured by the tests. See [docs/science.md](docs/science.md).

## Delivery tier and edge mirrors

The delivery tier covers HTTP/3, WebTransport tile streaming, the batch
endpoint, the `atlas://` MapLibre protocol, and the `atlas-edge` read-only mirror
for consumer servers. It is documented, with benchmarks, in [docs/delivery.md](docs/delivery.md).

## Adding a region or a layer

- **Imagery or tiles for an area:**

  ```sh
  curl -H "X-Atlas-Key: $KEY" -d '{"name":"my-trip","layers":["naip"],"minzoom":12,"maxzoom":17,"center":[-105.2705,40.0150],"radius_km":50}' \
    https://atlas.example.com/api/seed
  ```

  Check the size first with `POST /api/seed/estimate`. Keep NAIP (z≤18) and USGS (z≤16) in separate jobs, or let the per-layer clamp handle it.

- **3DEP terrain for a new region:**
  1. Download the USGS 1/3″ or 1″ GeoTIFFs into `/srv/atlas/bulk/src/dem/`. Use `aria2c -c` with the URLs from `prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/{13,1}/TIFF/current/…`.
  2. Build a VRT and run `scripts/terrain_build.py --vrt … --bbox W S E N --zooms 13-14`, which produces terrarium and hillshade tiles.
  3. Run `scripts/contours_build.sh DEM.tif OUT.pmtiles`.
  4. Purge the cache through the admin page (prefix `terrain/`).
- **OSM vector for another country:** `pmtiles extract https://build.protomaps.com/<date>.pmtiles out.pmtiles --region=region.geojson`, then add a `vectors` entry.
- **Computed radio coverage for a set of transmitters**, from a GeoJSON of points with `freq_mhz`, `erp_kw` and optional `agl_m`:
  1. `runuser -u atlas -- atlasd coverage -in tx.geojson -out /srv/atlas/bulk/work/cov-x -radius 70` runs a terrain-aware viewshed per transmitter on 3DEP.
  2. `runuser -u atlas -- atlas-coverage-tiles /srv/atlas/bulk/work/cov-x <layer-id>` writes the strongest-signal mosaic as tiles.
  3. Add a `store` layer with that id to the config.
- **New upstream layer:** add an entry to `deploy/atlas.json` with these fields:
  - `kind`: `proxy`, `arcgis` (with `export` for MapServer overlays), `store` or `alias`
  - `time`, for time-dimensioned sources
  - `cache` / `ttl_s` / `cycle_days` / `seedable`, the cache policy
  - attribution and licence

  Then run `scripts/gen-layer-table.py` and `make deploy`.

## Running on Proxmox

The reference deployment runs in an unprivileged Debian 13 LXC container on Proxmox.

- **Root disk:** 16 GB on local-lvm.
- **Mount points:** `mp0` is the bind mount `/mnt/spin20tb/atlas` → `/srv/atlas/bulk` and `mp1` is `ssd512gb:80` → `/srv/atlas/hot`. Both have `backup=0`.
- **Resources:** 4 cores at low `cpuunits` and 8 GB RAM.
- **Services:** `atlasd` (systemd, sandboxed, runs as user `atlas`), Caddy, nftables and a weekly cert-renewal timer.

```sh
make deploy        # rsync to the CT, build there, install binaries, web, styles, units, Caddy, firewall
make test          # go test (atlas + geomath) on the CT
```

**TLS:** the Let's Encrypt certificate was issued once over Cloudflare DNS-01. For
automatic renewal, put your DNS-01 token and optional `ATLAS_DOMAIN` / `ACME_EMAIL` overrides in
`/etc/atlas/cloudflare.env` as `CLOUDFLARE_DNS_API_TOKEN=…`. Until then the timer
only logs the days remaining.

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE). Data sources keep their own licences; see the table above and [CREDITS.md](CREDITS.md).

## Shared LAN Worksheets & Multi-Project Integration

- **Runtime worksheet seeds:** Place seed JSON files in the directory configured by `worksheet_seeds_dir` (outside the repo, e.g. `/etc/atlas/worksheets`) and map short URLs in `worksheet_shortcuts` inside `/etc/atlas/atlas.json` without committing private datasets.
- **External project adapters:** Sample adapter definitions live in `deploy/adapters/` (SpectraNode, Home Assistant, Duskfall, WanderMage) alongside `deploy/adapters/README.md` for Gattrose-NG and BeaconFix push layers.

## User Accounts & Post-Quantum Server Vault

- **Unregistered guests:** Stay 100% local in browser storage (AES-256-GCM IndexedDB vault with optional client passphrase via PBKDF2-SHA512). Zero user data is stored on the server.
- **Registered users:** Open the Account panel to register with Argon2id (64 MiB, t=3, p=4), 8 single-use SHA3-256 recovery codes, and an isolated NIST FIPS 203 `ML-KEM-1024` keypair. When signed in, places, property parcels, bookmarks, history, and settings automatically sync to the server encrypted under `ML-KEM-1024 + HKDF-SHA3-256 + AES-256-GCM`, alongside TLS 1.3 `X25519MLKEM768` transport on HTTP/3.
- **Configuration:** Set `"allow_registration": false` in `atlas.json` to close public signups on a deployment, or override `"pq_master_key_path"` (defaults to `<state_db dir>/pq_vault.key`, mode `0600`).

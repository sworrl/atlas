# atlas server API

The base URL is `https://atlas.example.com` on the LAN. HTTP/3 is on UDP 443, with h2 and h1.1 as fallbacks. atlasd also listens directly for HTTP/3 and WebTransport on UDP 4433.

Authentication is per request, in this order of precedence:
1. The `X-Atlas-Key` header (`X-API-Key` is also accepted).
2. `Authorization: Bearer <key>`.
3. The `?key=` query parameter.
4. The `atlas_key` cookie.

Scopes are listed in the README.

Trusted-LAN clients (`trusted_lan`) may omit the key for read endpoints. They act as the principal "anonymous (trusted LAN)" with `tiles:read` and `poi:read`, rate-limited per IP. Admin, seed submit and POI writes always need a key. See the README "Access model" section.

A proxy that holds the key server-side sends `X-Atlas-Base: <public base>`. Every URL atlas generates is then rooted at that base, and the key is never echoed back.

This file is the contract for UI work. New UI needs get an endpoint here, never UI-side scraping.

## Catalogue and styles

| Method / path | Scope | Returns |
|---|---|---|
| `GET /api/layers` | tiles:read | `{raster:[…], vector:[…], themes:[…]}`. See the raster layer fields below. |
| `GET /tiles/{layer}.json` | tiles:read | TileJSON 3.0 |
| `GET /v/{set}.json` | tiles:read | TileJSON with `vector_layers` |
| `GET /styles/{theme}.json` | tiles:read | MapLibre style. Themes: `light`, `dark`, `hybrid`, `imagery`, `topo`, `terrain`, `aviation`, `aviation-ifr`, `radio`, and `skin-<SpectraNode data-skin id>` (26 skins). |
| `GET /fonts/{stack}/{range}.pbf`, `GET /sprites/v4/{name}[@2x].{json,png}` | public | Glyphs and sprites |

Each raster layer object has these fields:
- Identity and display: `id`, `name`, `kind`, `group`, `format`, `minzoom`, `maxzoom`, `overlay`, `opacity`
- Licensing: `attribution`, `license`, `policy`, `description`
- Time layers only: `time {format, step_s, lag_s, keep}`
- `tiles`: a URL template, with `?t={frame}` on time layers
- `archive {tiles, bytes, by_zoom}`, refreshed in the background
- `freshness {cache, seedable, ttl_s, cycle_start, cycle_next, latest_frame, frame_step_s, frames_kept, paused_until}`

## Tiles

| Method / path | Notes |
|---|---|
| `GET /tiles/{layer}/{z}/{x}/{y}.{ext}` | Raster. `?t=<frame>` selects a frame on time layers; omit it for the latest. `?v=<version>` makes the response `immutable`. Responses carry an `ETag` and answer `If-None-Match` with 304. Live layers use `max-age` + `stale-while-revalidate`. Beyond `maxzoom`+`overzoom` the response is 404. |
| `GET /terrain/{z}/{x}/{y}.png`, `GET /terrain.json` | Terrarium: `elev_m = R·256 + G + B/256 − 32768` |
| `GET /v/{set}/{z}/{x}/{y}.pbf` | MVT (gzip `Content-Encoding` passed through). Sets: `osm`, `contours` |
| `GET /api/frames/{layer}?n=` | `{frames:[newest…], step_s, format, tiles}` for time layers (`radar`, `goes-east-*`, `gibs-*-truecolor`) |
| `POST /api/tiles/batch` | Body `{"tiles":["t/<layer>[@frame]/z/x/y","v/<set>/z/x/y",…], "etags":{…}}`. Returns a framed stream (see delivery.md). |
| `wss`-like `https://…:4433/wt?key=` | WebTransport tile stream (delivery.md) |

## Data and queries

| Method / path | Scope | Returns |
|---|---|---|
| `GET /api/elevation?lat=&lon=` | tiles:read | `{elevation_m, source, ok}`. Bilinear on the terrain tiles: 3DEP, else global. |
| `GET /api/search?q=&lat=&lon=` | tiles:read | `{places:[GNIS…], poi:[…]}` |
| `GET /api/sci/…` | tiles:read | Science API: `sun`, `moon`, `sky`, `stars`, `terminator`, `eclipse`, `geodesic/{inverse,line,area}`, `geoid`, `atmo/profile`, `refraction`, `kfactor`, `rf/{profile,viewshed}`, `horizon`, `sats/{groups,positions,track,passes}`, `frames`, `explain[/{id}]` |

## Seeding

| Method / path | Scope | Notes |
|---|---|---|
| `POST /api/seed` | seed | The area is one of `bbox`, `center`+`radius_km`, or `polyline`+`buffer_m`. Also: `layers`, `minzoom`, `maxzoom`, optional `frames`, `max_tiles`, `priority`, `workers`, `force`. A repeat of a similar job within 30 min returns the existing job. |
| `POST /api/seed/estimate` | seed | `{units, tiles_upper_bound, approx_bytes}` |
| `GET /api/seed`, `GET /api/seed/{id}` | tiles:read | Progress fields: `percent`, `rate_units_per_s`, `eta`, `fetched`, `failed`, `state` |
| `DELETE /api/seed/{id}` | seed | Cancel the job |

## POI

See [poi.md](poi.md). The endpoints are:
- `GET /api/poi/layers`
- `GET|PUT|DELETE /api/poi/layers/{id}`
- `GET|PUT|POST /api/poi/layers/{id}/features` (with `bbox`, `t` and `limit`; `PUT ?replace=1`)
- `DELETE …/features/{fid}`
- `GET /poi/tiles/{id}/{z}/{x}/{y}.pbf` (source-layer `poi`)
- `GET /api/poi/stream` (SSE events: `upsert`, `delete`, `clear`, `layer`)
- `GET /api/poi/adapters`, `PUT|DELETE /api/poi/adapters/{id}`
- `GET /api/poi/transforms`

## Edge sync (for atlas-edge mirrors)

`GET /api/sync/manifest`, `GET /api/sync/changes?since=`, `GET /api/sync/file/{name}` (supports Range requests).

## Admin

All admin endpoints need the `admin` scope:
- `GET|POST /api/admin/keys`
- `POST /api/admin/keys/{id}/revoke`
- `DELETE /api/admin/keys/{id}`
- `POST /api/admin/hot/purge {prefix}` (purges the SSD and RAM tiers and the negative index)
- `GET /api/admin/stats`
- `GET /metrics` (Prometheus)

`GET /api/health` is public.

## User Accounts & Post-Quantum Encrypted Vault

Unregistered guests keep places, bookmarks, history, and settings in browser IndexedDB only. Registered accounts use Argon2id password hashing, 256-bit opaque session tokens (`atlas_session` HttpOnly SameSite=Strict cookie or `Authorization: Bearer atpq_...`, stored SHA3-256 hashed), and per-user `ML-KEM-1024 + HKDF-SHA3-256 + AES-256-GCM` server vaults.

| Method / path | Auth | Notes |
|---|---|---|
| `GET /api/account/me` | optional | Returns `{authenticated:false, guest_mode:"local_only", security}` for guests or `{authenticated:true, user, vault, sessions, security}` |
| `POST /api/account/register` | public (rate-limited) | Creates user, ML-KEM-1024 keypair, 8 one-time recovery codes, and session cookie (can disable with `allow_registration: false`) |
| `POST /api/account/login` | public (rate-limited) | Verifies Argon2id password and sets session cookie |
| `POST /api/account/logout` | session | Ends current session or all sessions (`{all: true}`) |
| `POST /api/account/password` | session | Changes password (`{current_password, new_password}`) |
| `POST /api/account/recover` | public (rate-limited) | Consumes one-time recovery code, resets password, revokes prior sessions, keeps vault intact |
| `POST /api/account/rotate-kem` | session | Generates new `ML-KEM-1024` keypair and re-encrypts any stored vault |
| `DELETE /api/account/sessions/{sid}` | session | Revokes a device session |
| `DELETE /api/account` | session | Verifies password and deletes account, sessions, recovery codes, and vault |
| `GET /api/account/vault` | session (`401` if guest) | Decapsulates `ML-KEM-1024` ciphertext and returns `{has_vault, rev, payload, ...}` |
| `PUT /api/account/vault` | session (`401` if guest) | Encrypts `{expected_rev, payload}` with fresh `ML-KEM-1024` encapsulation + `AES-256-GCM` |
| `DELETE /api/account/vault` | session | Deletes server vault copy without removing the account |

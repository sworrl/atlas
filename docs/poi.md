# atlas POI / overlay layers

Projects on the LAN publish points, lines and polygons into atlas as **layers** they own. atlas stores them, serves them as GeoJSON or on-the-fly vector tiles, streams changes live, and can pull from apps that can't push.

Base URL: `https://atlas.example.com` (LAN only, HTTPS only). Every call needs a key: `X-Atlas-Key: atk_…` header, `Authorization: Bearer atk_…`, or `?key=` for map libraries that can't set headers.

## Keys and scopes

Issue keys on `/admin.html` or with `atlasd keys create -name NAME -scopes "..."` on the atlas box.

| Scope | Grants |
|---|---|
| `poi:read` | read every layer with `visibility: "lan"`, the SSE stream, the adapter list |
| `poi:read:<project>` | read that project's layers, including `private` ones |
| `poi:write:<project>` | create/replace/delete that project's layers, features and adapters (implies `poi:read:<project>` and `poi:read`) |
| `poi:write:*` | write any project (admin-ish; avoid) |
| `admin` | everything |

A typical app key: `poi:write:spectranode` (plus `tiles:read` if it also uses the maps). A viewer key: `tiles:read poi:read`.

## Layers

Layer ids are `<project>.<name>` (lowercase, digits, `-_.`). The prefix must be the project.

```http
PUT /api/poi/layers/spectranode.aircraft
{
  "name": "Aircraft (SpectraNode ADS-B)",
  "kind": "live",              // "static" (default) or "live"
  "ttl_s": 90,                 // live only: features expire this long after their last update
  "visibility": "lan",         // "private" (default: only this project's keys) or "lan" (any poi:read key)
  "style": {"color": "#2b6cb0"},
  "icon": "airplane",
  "link_template": "https://spectranode.example.com/#d/aircraft/{id}",
  "description": "…", "source": "…", "attribution": "…"
}
```

`link_template` is the deep link back to the owning app. The viewer substitutes `{id}` with the feature id and `{prop}` with any feature property.

- `GET /api/poi/layers`: the layers your key can read, with counts and bounds.
- `GET /api/poi/layers/{id}`: one layer.
- `DELETE /api/poi/layers/{id}`: delete a layer and its features.

## Features

Plain GeoJSON. Each feature needs a stable string `id` (or `properties.id`). Conventions atlas understands:

| Property | Meaning |
|---|---|
| `name` | display name; searched |
| `label` | map label if different from name |
| `tags` | string or array; searched |
| `valid_from`, `valid_until` | RFC 3339; the time slider and `?t=` filter on these |
| `url` | fallback link when the layer has no `link_template` |

atlas sets `updated` itself. On `live` layers, a missing `valid_until` becomes `now + ttl_s`. Expired live features are deleted every 30 s.

```http
POST /api/poi/layers/{id}/features          # merge (upsert by id); FeatureCollection or single Feature
PUT  /api/poi/layers/{id}/features?replace=1  # snapshot: anything not in the body is removed
DELETE /api/poi/layers/{id}/features/{fid}
GET  /api/poi/layers/{id}/features?bbox=w,s,e,n&t=<unix|RFC3339>&limit=N   # GeoJSON
```

Bodies can be up to 256 MB. For big imports, send a few thousand features per request.

## Vector tiles

`GET /poi/tiles/{layer}/{z}/{x}/{y}.pbf[?t=…]`: MVT built on the fly, source-layer `poi`, with properties flattened (objects become JSON strings) and `_id` set to the feature id. The viewer switches to tiles automatically above 5,000 features. Static layers are cacheable for 30 s; live layers are `no-cache`.

## Live stream (SSE)

`GET /api/poi/stream?layers=a,b` (omit `layers` for everything you can read). Events:

```
event: upsert   data: {"type":"upsert","layer":"…","project":"…","features":[…]}
event: delete   data: {"type":"delete","layer":"…","ids":["…"]}
event: clear    data: {"type":"clear","layer":"…"}
event: layer    data: {"type":"layer","layer":"…"}      # layer created or changed
```

A ping comment arrives every 20 s. Browsers' `EventSource` can't set headers, so use `?key=` or the viewer's cookie.

## Pull adapters (atlas fetches from your app)

For apps that already have a JSON API but can't push. atlas GETs `url` every `interval_s`, runs a named transform, and upserts the result (`replace: true` gives snapshot semantics).

```http
PUT /api/poi/adapters/spectranode-aircraft          # needs poi:write:<layer's project>
{"layer": "spectranode.aircraft", "url": "http://spectranode.local:8090/api/aircraft",
 "interval_s": 5, "transform": "spectranode.aircraft", "options": {"max_age_s": "60"},
 "headers": {"Authorization": "Bearer …"}, "enabled": true, "replace": true}
```

- `GET /api/poi/adapters` shows status, last run and count. Headers are redacted.
- `GET /api/poi/transforms` lists the transforms, each with a privacy note saying what it drops.
- On edit, omitting `headers` keeps the stored ones, so secrets don't have to be re-sent.
- Example specs ready to load are in `deploy/adapters/*.json`. Each file has a layer (or layers) and an adapter (or adapters); PUT them in that order.

### Transforms

| Name | Source | Notes |
|---|---|---|
| `geojson` | any GeoJSON URL | as-is |
| `spectranode.aircraft` | SpectraNode `/api/aircraft` | id = ICAO hex; drops `ownOp` (owner name) and signal counters |
| `spectranode.transmitters` | `/api/link/transmitters` | NWR + FM with path verdict, ITM loss, heard %; `options.categories` = `nwr` or `broadcast_fm` |
| `spectranode.station` | `/api/link/station` | exact home position. Keep the layer private, or set `options.round_m` |
| `spectranode.coverage` | `/api/link/coverage` | predicted LOS outlines per altitude, plus the measured readsb outline |
| `spectranode.sats` | `/api/sats` | sub-points, keyed `norad-<id>` |
| `spectranode.sat_track` | `/api/iss/track` | ground track, split at the antimeridian |
| `spectranode.sensor_clusters` | `/api/sensors/locations` | **owner opt-in only**: anonymous counts per grid cell (≥250 m, ≥3 sensors), no ids, models or readings |
| `duskfall.feeds` | Duskfall `/api/feeds/` | drops `raw_data`/`llm_summary`; excludes `aprs` by default |
| `wandermage.trips` | WanderMage `/api/trips/families?with_routes=true` | route LineStrings ([lat,lon] swapped) |
| `wandermage.pois` | WanderMage `/api/pois-bbox/bbox-search` | campgrounds/POIs; drops personal notes |
| `homeassistant.states` | HA `/api/states` or `/api/states/<entity>` | `options.entities` is required for the list endpoint; zones become circles |

New transforms live in `internal/poi/transforms/`. Each calls `poi.RegisterTransform(name, description, privacyNote, fn)` and has a table test.

## Privacy rule

Anything that could be PII stays on the box that owns it unless it's de-identified first. That covers sensor IDs and ownership, neighbours' meters and TPMS, voice and transcripts, speaker data, and scanner hits. Don't build adapters that pull those raw. Aggregates such as `spectranode.sensor_clusters` are off by default; the owner enables them per layer. Public data (aircraft, satellites, NWR, FM, repeaters) is fine.

## Search

`GET /api/search?q=…&lon=…&lat=…` returns readable POIs (substring match on name and tags) plus the offline GNIS gazetteer.

## Seeding map tiles along a route

Apps with planned routes can pre-fetch imagery and topo along the corridor before a trip. This needs a key with scope `seed`.

```http
POST /api/seed/estimate     # same body; returns tile counts and an approximate size
POST /api/seed
{"name": "trip 42: Morgantown -> Asheville",
 "layers": ["usgs-imagery", "usgs-topo", "naip"],
 "polyline": [[-105.27, 40.01], [-105.20, 40.05]],     // [lon, lat] order
 "buffer_m": 2000, "minzoom": 10, "maxzoom": 16, "priority": 5}
GET /api/seed/{id}          # progress, rate, ETA
DELETE /api/seed/{id}       # cancel
```

`naip` tops out at z18 and the USGS cached layers at z16. A job's `maxzoom` is clamped to the lowest maxzoom of its layers, so to get NAIP z17–18, send it as a separate job with `"layers": ["naip"]`. Keep `buffer_m` at 50 km or less. Corridor jobs at z17–18 get big quickly, so check `/api/seed/estimate` first.

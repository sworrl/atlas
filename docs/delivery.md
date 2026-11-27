# Atlas delivery tier

How tiles get from atlas to LAN servers and browsers as fast as possible, what was
measured, and what was kept. Everything here is LAN-only (nftables allows private
source ranges only; nothing is port-forwarded).

## Paths, fastest first

| Path | Where | Use it for |
|---|---|---|
| **atlas-edge** (local mirror) | on the consumer box, e.g. `http://172.18.0.1:8099` on the SpectraNode VM | servers that render/proxy maps (SpectraNode console, Pi nodes) |
| **WebTransport stream** | `https://atlas.example.com:4433/wt` (atlasd, HTTP/3) | browsers with WebTransport (Chrome, Edge, Firefox) via `web/atlas-protocol.js` |
| **Batch** | `POST /api/tiles/batch` on 443 (Caddy) or 4433 (atlasd direct, H3) | servers/edges fetching many tiles; edge sync |
| **HTTP/3 per tile** | `https://atlas.example.com/tiles/...` (Caddy advertises `Alt-Svc: h3`) or `:4433` direct | everything else; the browser fallback when WebTransport is missing (Safari) |
| HTTP/2, HTTP/1.1 | same URLs over TCP | old clients; automatic fallback |

TLS is **1.3 only** (ECDSA P-256 Let's Encrypt cert). Clients linked against old
TLS stacks cannot connect: notably macOS's bundled `/usr/bin/python3` (3.9, LibreSSL)
and `openssl s_client -tls1_2`. curl, browsers, Go, modern Python are fine.

## Tile keys and the frame format

Batch and WebTransport use tile **keys**:

```
t/<layer>/<z>/<x>/<y>            raster layer   (= /tiles/<layer>/<z>/<x>/<y>)
t/<layer>@<frame>/<z>/<x>/<y>    time-layer frame (= /tiles/<layer>/... ?t=<frame>, frames from /api/frames/<layer>)
v/<set>/<z>/<x>/<y>              vector set     (= /v/<set>/...), always sent uncompressed MVT
```

Responses are a sequence of frames (big-endian), in completion order:

```
u8  type      1 = tile
u16 keyLen,   key (UTF-8)
u8  status    0 ok · 1 not found/empty · 2 error (data = message) · 3 not modified · 4 cancelled
u8  etagLen,  etag (hex FNV-1a-64 of the payload)
u32 dataLen,  data
```

### Batch

```
POST /api/tiles/batch           (scope tiles:read; X-Atlas-Key or ?key=)
{"tiles": ["v/osm/14/4482/6148", "t/usgs-topo/13/2265/3083", ...],   // 1..2048
 "etags": {"t/usgs-topo/13/2265/3083": "b453ad2f8c7ba7c8"}}            // optional revalidation
-> 200 application/vnd.atlas.frames, streamed (32 server workers)
```

A matching etag returns status 3 with no payload. That is how edges revalidate cheaply.

### WebTransport

`new WebTransport("https://atlas.example.com:4433/wt?key=atk_…")`, then open
**one** bidirectional stream. Write newline-delimited JSON:

```
{"op":"want","keys":[...],"etags":{...}}   high priority, FIFO
{"op":"predict","keys":[...]}               low priority; replaces unstarted predictions
{"op":"cancel","keys":[...]}                drop queued / in-flight keys
```

The server answers with frames on the same stream. It uses 24 workers per
session and coalesces frames into large writes.

## Browser: `web/atlas-protocol.js`

```js
import * as maplibregl from "./vendor/maplibre-gl/maplibre-gl.mjs";
import { installAtlasProtocol } from "./atlas-protocol.js";
const atlas = installAtlasProtocol(maplibregl, { base: "https://atlas.example.com", key });
const map = new maplibregl.Map({ container, style: styleUrl });
map.setStyle(styleUrl, { transformStyle: (_, next) => atlas.transformStyle(next) });
atlas.attachMap(map);   // velocity-based viewport prediction (WebTransport only)
```

`transformStyle` rewrites atlas tile URLs (`/tiles/…`, `/terrain/…`, `/v/…`, `?t=`
frames) to `atlas://t|v/...`. The protocol handler then:
- coalesces a viewport's requests into one `want` message (one macrotask, not a whole animation frame);
- cancels tiles MapLibre aborts when they scroll away;
- predicts the view 450 ms ahead from pan/zoom velocity and asks for those tiles at low priority, serving them instantly from an in-memory LRU when MapLibre asks;
- falls back to plain per-tile `fetch` over the browser's best HTTP version (H3 via Alt-Svc) when WebTransport is missing. `opts.fallback = "batch"` uses the batch endpoint instead, but in browsers that measured slower (below).

Options: `webtransport` (URL), `batchBase`, `fallback`, `predict:false`,
`disableWebTransport`, `cacheTiles` (default 3000), `scheme` (default `atlas`).
`atlas.stats` reports transport, requested, frames, predicted, predictedHit, cancelled and bytes.

## atlas-edge

Read-only mirror, same Go code base (`cmd/atlas-edge`, `internal/edge`). It
serves `/tiles/…`, `/terrain/…`, `/v/…` and `POST /api/tiles/batch` from:

**RAM LRU → regional PMTiles extract → local SQLite (size-capped LRU) → atlas**

Every other path (styles, fonts, sprites, catalog, POI) is reverse-proxied to
atlas. The edge injects its own key unless the caller sent one, and passes
`X-Atlas-Base` through for proxied styles. Tiles with `max-age ≥ 1h` or
`immutable` are stored on disk. Live layers (short max-age, `?t=` frames) are
RAM-only until they expire. Negative answers (204/404) are remembered for 24 h.
`GET /edge/status` reports the tiers, hit counts and sync state.

Sync (only inside the local-hour window, default 01–05; paused from 15 min
before to 10 min after any non-skipped SpectraNode pass when `-pause-schedule`
is set):
1. `GET /api/sync/changes?since=<last>` lists archives modified since the last sync.
2. If the vector archive changed, it re-extracts the region from `GET /api/sync/file/us.pmtiles` with HTTP Range (go-pmtiles extract). Only the region's bytes cross the network; it's restartable.
3. For raster layers that changed, stored tiles are revalidated through batch with etags (unchanged tiles cost about 40 bytes each).
4. It fills missing region tiles for the configured layers and zooms, stopping at 90% of the disk cap.

Atlasd sync API (scope `tiles:read`):

```
GET /api/sync/manifest            archives: id, kind (raster|vector), file, bytes, mtime, etag
GET /api/sync/changes?since=UNIX  archives modified after since (+ "now" for the next call)
GET /api/sync/file/{name}         PMTiles archive with Range / If-Range / If-Match
```

### Running an edge

```
atlas-edge -upstream https://atlas.example.com -key-file /etc/atlas-edge/key \
  -listen 127.0.0.1:8099,172.18.0.1:8099 -dir /var/lib/atlas-edge -cap-gb 6 -ram-mb 192 \
  -region=-81.82,38.35,-78.32,41.05 -zooms 0-13 -layers t/usgs-topo,t/terrain,t/hillshade,v/osm \
  -pmtiles osm -pmtiles-maxzoom 15 -window 1-5 \
  -pause-schedule http://127.0.0.1:8081/api/schedule [-sync-now]
```

- **SpectraNode VM 150 (live):** `systemd` unit `atlas-edge.service`, user `atlas-edge`. Settings: Nice 19, idle I/O, CPUQuota 50%, MemoryMax 512M, GOMAXPROCS=2, GOMEMLIMIT=400MiB.
- **Key:** root-only `/etc/atlas-edge/key`, handed over through systemd `LoadCredential`.
- **Listeners:** loopback and the `hub_default` docker bridge gateway only (not the LAN). From the console container use `http://172.18.0.1:8099`.
- **Pi nodes:** use the same binary (build `GOARCH=arm64`) with a smaller `-cap-gb`, or point `-pmtiles` at the image's existing regional PMTiles hook.

## Measurements

The tile set is a 1000-tile viewport sweep: a 10×6 viewport panning east, OSM vector
z14 plus 3DEP terrain-RGB z13, ≈27 MB per sweep. All tiles are resident in atlas
archives, so the internet never enters the measurement. "Cold" means tiles never
requested before (a fresh area per run); "warm" repeats the same set.
Latency for per-request modes is per tile. For batch/WebTransport, everything is
requested at t=0, so latency includes queueing and **tiles/s is the comparable
number**.

The atlas CT was busy during the runs (terrain build, seeding), and the edge's
first sync ran on VM 150, so the cold numbers are noisy. Run it yourself:
`cmd/atlas-bench -mode h1|h2|h3|batch|batch-h3|wt|edge -offset N`.

### From the SpectraNode VM (same host as atlas, virtio bridge, RTT 0.11 ms)

Run at 03:34 UTC against production (CT load ≈5, edge first-sync running on the VM).
Baseline is the same client before any delivery-tier change (Caddy h1/h2 only, TLS 1.2+).

| Transport | cold p50 / p95 ms | cold tiles/s | warm p50 / p95 ms | warm tiles/s |
|---|---|---|---|---|
| *baseline* HTTPS/1.1 (6 conns) | 3.8 / 53 | 1,065 | 3.5 / 8.8 | 2,725 |
| *baseline* HTTP/2 | 4.0 / 169 | 690 | 3.5 / 8.2 | 2,618 |
| HTTPS/1.1 via Caddy, TLS 1.3 | 3.2 / 475 | 167 | 10.5 / 30 | 1,113 |
| HTTP/2 via Caddy | 16.6 / 104 | 484 | 13.3 / 36 | 863 |
| HTTP/3 via Caddy (443) | 9.8 / 309 | 288 | 4.2 / 16 | 2,247 |
| HTTP/3 direct to atlasd (4433) | 2.2 / 117 | 582 | 2.2 / 5.4 | 3,982 |
| Batch over HTTP/2 (443) | — | 944 | — | **6,138** |
| Batch over HTTP/3 (4433) | — | 1,117 | — | 2,094 |
| WebTransport stream (4433) | — | 932 | — | 4,431 |
| **atlas-edge on the VM** (localhost) | 0.87 / 1,234 | 93 ¹ | **0.7–0.9 / 3.8–5.1** | **7,541–10,531** |

¹ Edge cold means every raster miss is fetched from atlas through the edge while
the edge's own first sync competes for its 50% CPU quota. OSM tiles came from the
local regional PMTiles (p50 0.87 ms). After the region sync, cold equals warm-from-disk.

An earlier quieter window (test instance, CT load ≈5): HTTP/3 direct warm 4,439/s,
batch-H3 warm 4,092/s, WebTransport warm **6,265/s** and cold 1,853/s, against
HTTP/3 via Caddy warm 2,011/s and HTTP/1.1 2,305/s.

Readout: the Caddy hop costs about half the warm throughput. One-connection stream
modes (batch, WebTransport) win on throughput because the server parallelises reads
(32/24 workers) without per-request overhead. The local edge wins outright at
sub-millisecond p50. Cold numbers are dominated by the CT's HDD and its background
load (terrain build and seeding during these runs).

From the Mac CLI (Wi-Fi, CT load 11–13 during the run):

| Transport | warm p50 / p95 ms | warm tiles/s | cold tiles/s |
|---|---|---|---|
| HTTPS/1.1 | 18 / 41 | 725 | 476 |
| HTTP/2 | 19 / 39 | 672 | 75 ² |
| HTTP/3 via Caddy | 19 / 60 | 600 | 52 ² |
| HTTP/3 direct | 19 / 52 | 607 | 504 |
| Batch over HTTP/2 | — | **1,372** | **1,075** |
| WebTransport | — | 780 | 52 ² |

² These cold runs coincided with CT load spikes (HDD-bound terrain build); treat as outliers.

### From a browser on the LAN (Mac, Chrome via Playwright, Wi-Fi, RTT 2.1 ms ± 0.9)

24 pan steps of 300 px at z12.5, 900×600 map, OSM vector plus a USGS Topo raster.
The time per step until all tiles are loaded includes rendering, which is
software (SwiftShader) in headless Chrome, so this is a relative comparison.

Stable window (test instance, CT load ≈5):

| Client transport | ms per pan step (2 runs) |
|---|---|
| HTTP/3 per tile (plain MapLibre, Alt-Svc) | 1,142–1,180 |
| `atlas://` WebTransport + prediction, rAF coalescing | 1,639–1,641 |
| `atlas://` WebTransport + prediction, macrotask coalescing | **576–656** |
| `atlas://` WebTransport, no prediction | 1,016–1,530 |
| `atlas://` batch fallback | 1,624 |

Production window (atlasd restarted four times by deploys mid-run; CT load ≈13).
Two "WebTransport" runs fell back to fetch after their session was killed:

| Client transport | ms per pan step (2 runs) |
|---|---|
| HTTP/3 per tile | 878, 1,394 |
| WebTransport + prediction | 1,802 (cold) · 712 (fell back to fetch) |
| WebTransport, no prediction | 1,034 (fetch) · 988 |
| fetch fallback | 1,123–1,180 |
| batch fallback | 675–992 |

Readout: in the stable window, WebTransport with prediction was about twice as fast
as plain HTTP/3 per pan step. The production window is too disturbed to rank modes;
rerun `browserbench` when the CT is idle.

### Encoding experiments (kept only what measured faster)

| Idea | Measured | Verdict |
|---|---|---|
| Brotli-11 precompressed vector tiles vs stored gzip | 200 real OSM z14 tiles: gzip 341 KB, br 313 KB (−8%, ≈140 B/tile); decode 47 µs gzip vs 59 µs br; encode 17 ms/tile | Not adopted. ≈1 µs saved on the wire at 1 Gbps vs +12 µs decode. Helpers exist (`stream.Brotli`, `stream.ForClient`, `stream.AcceptsEncoding`) if a slow link appears. |
| On-the-fly JPEG→WebP for raster | USGS Topo z13: 22.5→11.8 KB (−45%) but 14–31 ms encode per tile | Not adopted for on-the-fly. Encode cost exceeds the transfer saved on every link here (11 KB = 0.09 ms at 1 Gbps, ≈0.7 ms on the Wi-Fi measured). |
| Lossless WebP for terrain-RGB, precomputed at build time | 125 KB PNG → 89 KB (−29%), 137 ms/tile offline, MapLibre raster-dem accepts webp | Recommended for the terrain build. Terrain is most of the bytes in a 3D view; it's lossless and costs nothing at request time. |
| AVIF | not tested (no encoder on the CT); same on-the-fly economics as WebP, slower to encode | — |
| Caddy hop vs atlasd direct (H3 on 4433) | warm 2,247 vs 3,982 tiles/s from VM 150 | Clients that can use :4433 directly should (`atlas-protocol.js` does for WebTransport). |
| Coalescing on requestAnimationFrame vs a macrotask | browser WebTransport 1,640 → 576–656 ms/step | Macrotask kept. |
| Viewport prediction on/off (WebTransport) | 576–656 vs 1,016–1,530 ms/step | Prediction kept on. |
| Browser fallback: batch vs per-tile H3 fetch | stable window 1,624 vs 1,142–1,180 ms/step; disturbed prod window 675–992 vs 1,123–1,180 | Inconclusive. Per-tile fetch stays the default (`fallback:"batch"` to switch). From the Mac CLI, batch won on throughput (1,372 vs 607–725 tiles/s), so servers/edges use batch. |

### Network: jumbo frames or a dedicated VLAN?

No, neither would help measurably:
- **Co-located guests share the virtual bridge.** When the consumer VM and the Atlas container share a Proxmox bridge (`vmbr0`), RTT is ~0.11 ms and warm batches move at ~170 MB/s (1.35 Gbps) at MTU 1500. The limits there are CPU and storage on cold reads, not packets.
- **Wired LAN clients** are typically capped by a 1 Gbps NIC (~4,300 27 KB tiles/s). Jumbo frames (MTU 9000) only reduce header overhead by ~2% and require full L2 support across switches and clients.
- **Wi-Fi clients** (the Mac measured ≈16 MB/s, RTT 2.1 ms ± 0.9) are limited by the radio. A VLAN changes isolation, not speed: same links, same radio.

Better levers, all done: edges near the consumers, fewer round trips (stream/batch),
HTTP/3, and RAM tiers. Still open: lossless WebP terrain, and larger host UDP buffers
for QUIC. quic-go reports "wanted 7168 KiB, got 416 KiB" because `net.core.rmem_max`
is a host sysctl and is left at the operator's discretion.

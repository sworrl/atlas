# atlas viewer spec

Status: draft for v1. Owner of `web/`: the viewer work. Owner of everything
else (atlasd, internal/*, geomath Go code, deploy): the server work. This file
is the contract between the two. Server needs that the viewer cannot meet are
listed in [Server gaps](#7-server-gaps), never worked around by scraping.

## 1. What we are building

One web app at `https://atlas.example.com/` that combines the best parts
of the big mapping and globe apps, fed entirely by atlas:

- **Google Earth**: the globe, fly-to, tilt and orbit, 3D terrain, the ruler,
  elevation profiles, My Places with KML, tours, sunlight.
- **Google Maps**: one search box, place cards, drop pin / "What's here?",
  right-click menu, category chips, the layer thumbnail chip, and bottom sheets
  on phones.
- **Esri (Map Viewer, ArcGIS Earth, Living Atlas, Wayback)**: the layer list
  with legend, opacity and visibility range, the basemap gallery, swipe
  compare, identify popups, the coordinate conversion widget, print layouts.
- **Science and weather globes (Worldview, Zoom Earth, NASA Eyes, Stellarium)**:
  one shared clock, preloaded radar/GOES/GIBS loops, the terminator, sky and
  stars, satellites.
- **Aviation and radio (SkyVector, Radio Mobile, HeyWhatsThat)**: FAA chart
  modes with cycle dates, path profile with Fresnel zone, viewshed/coverage.
- **Offline topo (CalTopo, Gaia, OsmAnd)**: offline area download, grids,
  declination, slope shading, waypoints and GPX.

It is also a teaching tool. Every number that comes from a geomath model has a
"How this works" link that opens the model's plain-language explanation,
equations, sources and measured accuracy (`/api/sci/explain/{id}`).

### Non-negotiables

- One app, plain ES modules, no build step required to run. No framework.
  MapLibre GL JS v5 (globe projection, raster-dem terrain) is the only
  renderer. CesiumJS is not used: no must-have needs it. Photoreal 3D Tiles is
  the one feature that would, and atlas has no 3D Tiles source (gap S-12).
  The geomath three.js science globe stays as an optional "Space view" mode,
  loaded only when opened.
- Everything is served by atlas. No CDN, font or script fetched from anywhere
  else at runtime. Vendored libraries are pinned versions under
  `web/vendor/<name>@<version>/` with their licence file, and each one is
  listed in `CREDITS.md`.
- Works keyless on the trusted LAN (`anonymous (trusted LAN)`: `tiles:read
  poi:read`). Writes (My Places sync, seeding) ask for a key once and keep it
  in the `atlas_key` cookie. The key never goes into a URL the viewer builds or
  shares.
- Desktop and phone. Below 640 px every panel is a bottom sheet.
- Every action has a keyboard path. Shortcuts are off while a text field has
  focus.
- The URL hash is the single source of truth for the view.
- Plain, conversational wording. No emoji. No jargon codes in messages.
- Every rendered thing can be clicked and leads to a detail view.

## 2. Information architecture

```
+--------------------------------------------------------------------------+
| [=] [ Search places, POIs or coordinates     ]  [chips: Camp Gas Water..] |  top
|                                                                  [compass]|
| rail |  left panel (360 px)       |        MAP          |  right panel   |
| [S]  |  Search results / Layers / |                     |  (400 px)      |
| [L]  |  Legend / My Places /      |    tool hint chip   |  Place card,   |
| [B]  |  Offline / Sky             |                     |  layer info,   |
| [M]  |                            |                     |  tool forms,   |
| [P]  |                            |                [loc]|  explainers    |
| [T]  |                            |                [3D] |                |
| [*]  |                            |    [basemap chip]  [+/-]             |
+--------------------------------------------------------------------------+
| bottom dock (tabs, resizable): Timeline | Profile | Table               |
+--------------------------------------------------------------------------+
| status: attribution (i) | imagery date | scale | 40.02 N 105.27 W | 1,204 ft | alt 12 km | online |
+--------------------------------------------------------------------------+
```

### 2.1 Top bar
- **Search pill**, top-left, about 400 px (full width on phones). Hamburger
  inside it opens the side menu: Saved, Recents, Offline areas, Science globe,
  Admin (only with the admin scope), Settings, Keyboard shortcuts.
- **Category chips** under the search box, scrolling sideways: Campgrounds, RV
  parks, Gas, Water, Dump stations, Rest areas, Trailheads, Towers, River
  gauges, Alerts. Built from `/api/poi/layers` at runtime; chips for layers
  that do not exist are not shown.

### 2.2 Left rail and left panel
A narrow icon rail on the left edge opens one docked panel at a time (360 px,
collapsible with a chevron; second click on the same icon closes it):

| Rail item | Key | Panel |
|---|---|---|
| Search results | `/` | grouped results list |
| Layers | `L` | active stack, then the catalogue by group |
| Legend | `Shift+L` | legends for visible layers only |
| Basemaps | `B` | thumbnail gallery |
| My Places | `P` | folders, placemarks, paths, polygons, tracks, bookmarks, tours |
| Measure and tools | `M` | measure, profile, path profile (RF), viewshed, compare, grid |
| Time | `T` | shows/hides the timeline in the bottom dock |
| Sky | `K` | sun, moon, terminator, atmosphere, stars, satellites |
| Offline | `O` | offline areas and downloads |
| Settings | `,` | units, coordinate format, datum, theme, navigation, key |

### 2.3 Right panel
One contextual panel (400 px) for the selected thing: place card, "What's
here?" card, feature identify (with "1 of N" paging), layer info, tool forms
(viewshed, path profile, offline area), "How this works" explainers. It is
separate from the left panel so both can be open. `Esc` closes it.

### 2.4 Map controls (bottom-right stack)
My location, compass ring (click: north up; drag: rotate; double-click: tilt
reset), 2D/3D toggle, tilt up/down, zoom +/-, globe/flat toggle, fullscreen.
Every button has a tooltip that names its shortcut. The stack moves up with the
bottom sheet on phones.

### 2.5 Basemap chip (bottom-left)
A square thumbnail of the "other" basemap (Imagery when on a map style, Map
when on imagery). One click swaps; hover or long-press opens a strip of
thumbnails plus "More basemaps", which opens the gallery.

### 2.6 Bottom dock and status bar
- **Dock** holds horizontal content as tabs: Timeline, Profile (elevation and
  RF), Table. Hidden until something needs it. Resizable by dragging its top
  edge.
- **Status bar**: visible-layer attribution (collapsed, click for full
  credits), imagery date (when known), scale bar (click: imperial/metric),
  cursor coordinates (click: cycle format), ground elevation under the cursor,
  camera altitude, connection badge (`HTTP/3`, `WebTransport`, `Offline:
  showing saved tiles`), a spinner while tiles are in flight.

### 2.7 Phones (< 640 px)
- Search bar fills the top; chips under it.
- Left and right panels become one bottom sheet with three snap points: peek
  (120 px: title and action row), half, full (own scroll). Drag handle; flick
  down dismisses; the map stays live above it.
- Browser Back closes the sheet before leaving the page.
- Tap targets at least 44 px.
- Rail becomes a bottom tab row of five (Search, Layers, Places, Tools, More).

### 2.8 Tool mode grammar (all tools)
Entering a tool shows a top-centre hint chip ("Click to add points.
Double-click or Enter to finish. Esc to cancel.") with Undo, Clear and Done.
Cursor becomes a crosshair; map clicks no longer open feature cards. Click adds
a vertex, drag a vertex moves it, drag a midpoint inserts one, right-click a
vertex removes it, Backspace removes the last, Enter or double-click finishes,
Esc cancels. Live readouts sit in the chip and in the right panel.

### 2.9 Selection grammar
Clicking a map feature, a search result, a list row or opening a deep link all
do the same thing: highlight the feature, open the same card, and push one
history entry (so Back closes it). Card actions are the same everywhere: Fly
here, Save, Share, Measure from here, Profile, Copy coordinates, Open in source
app (when the POI layer has `link_template`).

### 2.10 URL state
```
#map=14/37.42000/-122.08000/30/60          zoom/lat/lon/bearing/pitch
&b=esri-clarity                             basemap (raster id or style:<theme>)
&o=radar@70,usgs-hydro,poi:open.usgs-gauges overlays in stack order, @opacity
&t=2026-10-25T12:00Z                        clock (omit = live)
&x=3                                        terrain exaggeration (omit = off)
&g=1                                        globe (0 = flat)
&sel=poi:open.fcc-asr:1234567 | gnis:12345 | pt:37.42,-122.08
&cmp=swipe:esri-clarity|naip@0.5            compare mode
&tool=measure:<encoded polyline>            open tool, optional
&grid=mgrs
```
Written with `history.replaceState` while the camera moves (throttled to 4/s)
and `pushState` on selection, tool start and basemap change. Unknown params are
ignored. The key is never in the hash.

## 3. Module breakdown (`web/`)

Plain ES modules. `index.html` loads `app.js` as a module; everything else is
imported. No module imports the DOM of another; they talk through `state.js`.

| File | Responsibility |
|---|---|
| `index.html` | Shell markup: rail, panels, dock, status bar, templates. |
| `app.css` | Layout, tokens, light/dark, skin variables, mobile sheet. |
| `app.js` | Boot: fetch catalogue, build map, wire modules, restore URL. Kept small. |
| `core/api.js` | `fetch` wrapper: key header from cookie, AbortController per caller, JSON errors to plain messages, 503 retry with backoff, `whoami` cache. |
| `core/state.js` | Single store (camera, basemap, overlays, clock, selection, tool, settings) with subscribe. |
| `core/urlstate.js` | Hash encode/decode, replace/push policy. |
| `core/keys.js` | Shortcut registry, focus guard, `?` overlay content generated from the registry. |
| `core/units.js` | Distance, area, elevation, speed formatting by setting. |
| `core/coords.js` | Parse and format DD, DDM, DMS, UTM, MGRS/USNG, Maidenhead, Web Mercator. Pure JS (Karney TM series for UTM). |
| `core/terrain-sample.js` | Decode loaded Terrarium tiles for zero-request cursor elevation, slope and aspect. |
| `core/protocol.js` | Thin wrapper over `atlas-protocol.js` (batch + WebTransport) registered as a MapLibre protocol; exposes transport state. |
| `map/map.js` | MapLibre setup, globe/flat, terrain, sky/fog, handlers, controls. |
| `map/nav.js` | Compass ring, tilt buttons, keyboard navigation, flyTo policy (reduced motion). |
| `map/layers.js` | Add/remove/reorder raster, vector and POI layers; opacity; visibility range; time params. |
| `map/basemaps.js` | Basemap gallery, thumbnails, the chip, hybrid labels toggle. |
| `map/poi.js` | POI layers from `/poi/tiles`, three-level icons, client clustering, SSE updates, hover state. |
| `map/compare.js` | Swipe, spyglass and side-by-side (second synced map). |
| `map/grid.js` | Graticule, UTM and MGRS grid GeoJSON per viewport. |
| `map/sky.js` | Terminator and twilight bands, night lights masking, sun-driven hillshade direction, sky/fog colours, star field. |
| `ui/panels.js` | Rail, left/right panel host, bottom sheet with snap points, Back handling. |
| `ui/search.js` | Search box, debounce, grouping, keyboard, recents, coordinate parsing. |
| `ui/card.js` | Place card, "What's here?" card, identify paging, actions row. |
| `ui/context-menu.js` | Right-click / long-press menu. |
| `ui/layer-list.js` | Active stack, catalogue, info sheet, out-of-range state. |
| `ui/legend.js` | Legend cards for visible layers. |
| `ui/status.js` | Status bar, attribution, connection badge, spinner. |
| `ui/toast.js` | Plain-language toasts and the single key banner. |
| `ui/explain.js` | "How this works" side sheet from `/api/sci/explain/{id}`. |
| `ui/settings.js` | Settings dialog. |
| `ui/chart.js` | One canvas chart used by elevation, RF and pass plots; hover linking. |
| `time/clock.js` | The one clock: live/paused, current time, step, speed, loop. |
| `time/timeline.js` | Timeline strip UI, frame ticks per visible time layer, date picker for GIBS. |
| `time/preload.js` | Frame preloading over batch/WT, cross-fade double source. |
| `tools/draw.js` | Shared vertex editing, hint chip, undo/redo. |
| `tools/measure.js` | Distance, path, area; geodesic drawing. |
| `tools/profile.js` | Elevation profile along any line. |
| `tools/rfpath.js` | Point-to-point path profile with Fresnel and loss. |
| `tools/viewshed.js` | Viewshed/coverage form and image overlays. |
| `tools/offline.js` | Offline area drawing, estimate, jobs list. |
| `tools/print.js` | PNG export and print layout. |
| `places/store.js` | My Places model (folders, items), localStorage, optional POI-layer sync. |
| `places/panel.js` | Tree UI, tri-state visibility, drag reorder, edit sheet. |
| `places/io.js` | KML/KMZ/GPX/GeoJSON import and export. |
| `places/tours.js` | Bookmarks and tours playback. |
| `sky/sats.js` | Satellite positions, tracks, passes. |
| `vendor/` | Pinned libs (below). |
| `admin.html`, `admin.js` | Unchanged except shared `core/api.js`. |
| `science/` | The folded-in geomath three.js globe ("Space view"), lazy. |
| `test/` | Headless Chrome acceptance tests (see 6). |

### 3.1 Vendored libraries (pinned, local, recorded in CREDITS.md)

| Library | Version | Licence | Why |
|---|---|---|---|
| maplibre-gl | 5.x, exact version pinned in-repo under `web/vendor/maplibre-gl@<ver>/` (today it is copied from the CT's `webdeps`; move it into the repo so the version is fixed) | BSD-3-Clause | renderer |
| @tmcw/togeojson | pinned | BSD-2-Clause | KML/GPX import |
| fflate | pinned | MIT | KMZ unzip/zip |
| three | already in `geomath/web/vendor` | MIT | Space view only |

No Turf, no jsPDF in v1: geodesics come from `/api/sci/geodesic/*`, buffers are
v1.1, and print uses the browser print dialog with a print stylesheet (PDF via
"Save as PDF").

## 4. Feature list

Priority: **M** = v1 must, **S** = v1.1 should, **C** = could/later. "API"
names what the feature uses. Each M has acceptance criteria in section 5.

### 4.1 Globe, camera, terrain

| # | Feature | P | API |
|---|---|---|---|
| M1 | Globe with flat-map toggle; globe at low zoom, smooth hand-off at high zoom; `Shift+G` toggles; `R` resets to whole Earth | M | `/styles/{theme}.json` |
| M2 | Fly-to everywhere (search, places, cards, bookmarks), interrupted by input, jump instead under reduced motion | M | client |
| M3 | Full gesture and keyboard grammar: pan, zoom about cursor, right/Ctrl-drag tilt and rotate, touch twist/tilt, arrows, Shift+arrows, `+/-`, `N`, `U` | M | client |
| M4 | Compass ring and tilt/zoom/3D/globe/locate/fullscreen stack | M | client |
| M5 | 3D terrain with exaggeration slider 1x-3x; turns on when tilted past 20 degrees unless the user switched it off | M | `/terrain.json`, `/terrain/{z}/{x}/{y}.png` |
| M6 | Live hillshade lit from the real sun at the clock time (toggle: real sun / fixed NW) | M | `/api/sci/sun` |
| S1 | 3D buildings (fill-extrusion from `/v/osm` buildings when height exists) | S | `/v/osm.json` vector_layers; gap S-9 |
| S2 | Ground view: camera at 1.7 m, pitch 85, WASD walk | S | `/terrain`, `/api/sci/horizon` |
| C1 | Photoreal 3D cities | C | gap S-12 |

### 4.2 Basemaps and layers

| # | Feature | P | API |
|---|---|---|---|
| M7 | Basemap gallery with thumbnails: Map (light, dark), Imagery (esri-clarity, esri-imagery, naip, usgs-imagery), Hybrid, Topo (usgs-topo, esri-topo, opentopomap), Terrain, Aviation, Radio, and a "Console themes" section of the 26 `skin-*` styles | M | `/api/layers` themes[] and raster[], `/tiles/{layer}/{z}/{x}/{y}` for thumbs |
| M8 | Basemap chip bottom-left: one-click swap between last two | M | client |
| M9 | Labels toggle on imagery (esri-places, esri-transportation, usgs-names, with separate Roads and Places switches) | M | raster overlays |
| M10 | Layer list: active stack (drag reorder, eye toggle, opacity slider, overflow menu: zoom to, opacity, visibility range, legend, info, remove) and catalogue by `group` with type-to-filter | M | `/api/layers`, `/api/poi/layers` |
| M11 | Out-of-range layers shown greyed with "Shows from zoom 8. Zoom in" and a click that zooms to minzoom | M | `minzoom`/`maxzoom` |
| M12 | Layer info sheet: description, attribution, licence, policy, zoom range, archive size, freshness (latest frame, chart cycle, paused until), "Save this area offline" | M | `/api/layers`, `/tiles/{layer}.json` |
| M13 | Legend panel for visible layers only (POI from layer `legend`/`style`; raster from built-in ramps until gap S-4 lands) | M | `/api/poi/layers`; gap S-4 |
| M14 | POI layers grouped by project, with counts, three-level icons (cluster bubble, category icon, labelled icon), hover highlight, live updates | M | `/api/poi/layers`, `/poi/tiles/{id}/...`, `/api/poi/stream` |
| M15 | Category chips that turn on a POI layer and list in-view results sorted by distance, plus "Search this area" after a pan | M | `/api/poi/layers/{id}/features?bbox=&limit=` |
| M16 | Presets: Weather now, Flood, Aviation, Radio, Backcountry, Dark skies; number keys 1-6 | M | combos of existing layers |
| M17 | Aviation chart mode: VFR sectional / terminal / IFR low / IFR high segmented control, chart cycle pill "Valid until Dec 25, expires in 61 days", warning when expired | M | faa-* layers, `freshness.cycle_*`, `aviation`, `aviation-ifr` styles |
| M18 | NOAA alerts layer coloured by event with a banner when an alert covers the view centre or my location; click opens full text | M | NOAA alerts POI layer, `/api/poi/stream` |
| M19 | Swipe compare with spyglass variant (`C`, `Shift` for spyglass, `[ ]` nudge); either side can be a layer or a time frame | M | any raster, `/api/frames` |
| S3 | Visibility range dual slider with named presets | S | client |
| S4 | Sublayers (GOES products, FAA charts, USFS) as one parent with tri-state | S | id prefix grouping; gap S-8 |
| S5 | Feature table in the dock for POI layers with "only in view" and CSV export | S | `/features?bbox=` |
| S6 | POI filters by property ("clearance under 13 ft 6 in") | S | client filter on MVT |
| S7 | Side-by-side compare (two synced maps) | S | client |
| S8 | Slope angle and aspect shading from the DEM (client WebGL) | S | `/terrain`; gap S-11 for print-quality |
| C2 | Esri Wayback historical imagery | C | gap S-10 |

### 4.3 Time

| # | Feature | P | API |
|---|---|---|---|
| M20 | One clock for the whole page: drives radar, GOES, GIBS, POI `valid_from/until`, sun, terminator, sky, satellites | M | `/api/frames/{layer}`, `?t=` |
| M21 | Timeline strip: ticks only where visible time layers have frames, play/pause (`Space`), step (`,` `.`), speed (0.5x-4x), loop, Live pill (`End`), local/UTC toggle, frame age "12 min ago" | M | `/api/frames`, `time{}`, `freshness.latest_frame` |
| M22 | Preload then play: frames for visible tiles fetched over batch/WebTransport behind a buffering bar; cross-fade between two sources; hold 1.5 s on the newest frame | M | `POST /api/tiles/batch`, `:4433/wt` |
| M23 | GIBS daily date picker with Previous/Next day (`Shift+,` `Shift+.`), only dates held | M | `/api/frames/gibs-*` |
| S9 | Full-screen timelapse mode | S | same |
| S10 | Live layer pulse and "updated N min ago" on layer rows, auto refresh | S | `freshness`, SSE |

### 4.4 Search and places

| # | Feature | P | API |
|---|---|---|---|
| M24 | Search with suggestions: debounce 150 ms, AbortController, groups Places / Points of interest / Coordinates / Layers, Up/Down/Enter/Esc, `/` and `Ctrl/Cmd+K`, recents when empty | M | `/api/search?q=&lat=&lon=`, `/api/layers` |
| M25 | Coordinate input in DD, DDM, DMS, UTM, MGRS/USNG, Maidenhead, jumping straight there | M | `core/coords.js` |
| M26 | Place card (right panel / sheet): title, type, imagery hero, actions row, elevation, coordinates with copy, all properties, source link, live "updated N s ago", sunrise/sunset | M | `/api/elevation`, `/api/sci/sun`, POI features |
| M27 | Right-click / long-press menu: coordinates (copy), What's here?, Measure from here, Elevation profile from here, Path profile from here, Viewshed from here, Add placemark, Save this area offline, Centre here, Sky from here | M | client |
| M28 | "What's here?" card: coordinates in every format, ground elevation (ft and m, source), geoid separation and ellipsoid height, slope/aspect, nearest named place with distance and bearing, POIs under the point, sun and moon today, magnetic declination (when gap S-3 lands) | M | `/api/elevation`, `/api/sci/geoid`, `/api/sci/sun`, `/api/sci/moon`, `/api/search` with bias; gaps S-1, S-3 |
| M29 | Identify on any vector feature (POI, osm road/water/place) with "1 of N" paging | M | `queryRenderedFeatures` |
| S11 | Nearby from a place card ("2.3 mi NE") | S | gap S-2 |
| S12 | Directions | S | gap S-5 (only if the router exists) |

### 4.5 Measure and analysis

| # | Feature | P | API |
|---|---|---|---|
| M30 | Measure distance and path: true geodesic drawing, per-segment length and initial/final bearing, total, units m/km/mi/nmi/ft, copy | M | `/api/sci/geodesic/inverse`, `/geodesic/line` |
| M31 | Measure area and perimeter (m², ha, km², acres, mi²) | M | `/api/sci/geodesic/area` |
| M32 | Elevation profile for any line (measure line, placemark path, imported track): chart with min/max/gain/loss/avg and max grade, two-way hover link, drag-select a sub-range | M | `/api/sci/rf/profile` per segment, or terrain tile sampling; gap S-6 |
| M33 | Path profile (RF): two endpoints (drag to update), h1/h2, frequency presets (146, 446, 915 MHz, 2.4, 5.8 GHz), k (4/3 or from atmosphere); chart of terrain with earth bulge, line of sight, first Fresnel zone and 60 % line, obstructions; results: distance, azimuths, worst clearance, diffraction loss, ITM and free-space loss | M | `/api/sci/rf/profile`, `/api/sci/kfactor` |
| M34 | Viewshed / coverage: observer height, target height, radius, frequency, EIRP, minimum dBm; image overlay with legend and opacity; visible %; several kept as named layers; "Viewshed is busy, trying again" on 503 | M | `/api/sci/rf/viewshed` (PNG + `X-Viewshed` header with `coordinates`), `?format=json` |
| M35 | Coordinate grid overlay: lat/lon graticule, UTM zones with 1/10/100 km lines, MGRS 100 km squares with labels | M | `map/grid.js` |
| M36 | Magnetic declination and grid convergence in the compass tooltip and the What's here card; true/grid/magnetic arrows | M | grid convergence client; declination needs gap S-3 (shown as "Not available yet" until then) |
| S13 | Horizon panorama with peak labels and sun/moon arcs | S | `/api/sci/horizon`, `/api/sci/sun` |
| S14 | Buffer rings with POI counts | S | client |

### 4.6 Sky and science

| # | Feature | P | API |
|---|---|---|---|
| M37 | Sun panel: day/night terminator with civil/nautical/astronomical bands on the globe, night-side Black Marble lights, subsolar and sublunar markers, sun azimuth/elevation, sunrise/sunset/golden and blue hour for the view centre, moon phase and rise/set | M | `/api/sci/terminator`, `/sun`, `/moon`, gibs-black-marble |
| M38 | Atmosphere and stars: sky and fog colours from the sun's real elevation; BSC5 star field and Moon behind the globe when zoomed out | M | `/api/sci/sky`, `/api/sci/stars`, `/api/sci/moon` |
| M39 | "How this works" on every science readout (distance, area, geoid, sun, moon, terminator, refraction, k-factor, Fresnel, ITM, viewshed) | M | `/api/sci/explain`, `/api/sci/explain/{id}` |
| S15 | Satellites layer: groups, live positions, ground track, passes over a point (terrain masked), polar plot | S | `/api/sci/sats/*` |
| S16 | Sky view (Stellarium-style) from a point with the real horizon | S | `/api/sci/sky`, `/stars`, `/horizon`; gap S-15 |
| S17 | Space view (geomath three.js globe) as a lazy mode | S | `science/` |
| C3 | Geoid undulation overlay, atmosphere/ducting explorer, eclipse paths | C | `/api/sci/geoid/grid`, `/atmo/profile`, `/eclipse` |

### 4.7 My Places, sharing, output

| # | Feature | P | API |
|---|---|---|---|
| M40 | My Places: folders, placemarks, paths, polygons; tri-state visibility; drag reorder; edit sheet (name, notes, icon, colour, width, fill opacity, saved view); "Temporary Places" for imports and search results. Stored in localStorage; synced to a POI layer when a key with write scope is set | M | localStorage; `PUT /api/poi/layers/{id}`, `PUT .../features?replace=1`, `/api/poi/stream`; gap S-7 |
| M41 | Import by drag-and-drop or menu: KML, KMZ, GPX, GeoJSON (styles, folders, descriptions kept); export any folder as KML, GPX or GeoJSON | M | `places/io.js` |
| M42 | Bookmarks: capture camera, basemap, overlays, clock; number keys via `Alt+1..9`; Tour plays them with fly-to, `Space` pauses | M | `places/tours.js` |
| M43 | Share: copy link button (hash already holds everything), plus "Copy embed code" | M | client |
| M44 | Save image: PNG of the view at 1x/2x/4x with optional title, legend, scale, north arrow and attribution burned in; Print layout (Letter/A4, portrait/landscape) through the print dialog | M | `tools/print.js` |
| M45 | Offline areas: draw box, circle or along a line with buffer; layers (non-seedable greyed with the reason from `policy`); zoom range; live estimate "About 1.2 GB, 84,000 tiles"; start; progress list with percent, rate, time left, cancel. Hidden with a plain note when the key lacks `seed` | M | `POST /api/seed/estimate`, `POST /api/seed`, `GET /api/seed[/{id}]`, `DELETE /api/seed/{id}`, `/api/whoami` |
| S18 | Show downloaded areas on the map | S | `GET /api/seed` areas; gap S-13 |
| S19 | Track recording (foreground only, stated in the UI) | S | Geolocation |
| S20 | Keep an area on this device (Service Worker + Cache Storage) | S | batch protocol |
| S21 | Story/tour editor with slides and text | S | gap S-14 |

### 4.8 App shell

| # | Feature | P | API |
|---|---|---|---|
| M46 | Status bar: cursor coordinates (click cycles format), elevation under cursor from loaded terrain tiles, camera altitude, scale, attribution of visible layers, connection badge | M | `core/terrain-sample.js`, `/api/health` |
| M47 | Settings: units (metric/imperial/nautical), coordinate format, elevation datum (orthometric/ellipsoidal), UI theme (light, dark, auto, or a SpectraNode skin that also picks the matching `skin-*` style), fly-to speed and smooth animation, key field with whoami readout | M | `/api/whoami`, `/api/sci/geoid` |
| M48 | Keyboard shortcut overlay on `?`, generated from the registry, grouped Navigation / Tools / Time / Panels | M | `core/keys.js` |
| M49 | Mobile bottom sheet with three snap points, Back closes it, 44 px targets | M | `ui/panels.js` |
| M50 | Plain-language toasts and empty states: zoom limits, no results, offline, source paused (`freshness.paused_until`), viewshed busy, missing scope; a single banner when a key is needed | M | `/api/health`, `/api/whoami` |
| M51 | My location: first press flies to the dot with an accuracy circle, second press follows with heading cone; "Use RV position" when the RV/SpectraNode POI layer has a station position | M | Geolocation, POI layers |

That is 51 must-haves. If v1 has to shrink, drop in this order: M44 print
layout (keep PNG), M36 arrows (keep convergence text), M16 presets 5-6, M23
date picker (timeline still steps days).

### 4.9 Keyboard map (v1)

| Group | Keys |
|---|---|
| Navigation | arrows pan; `Shift+arrows` rotate/tilt; `+` `-` zoom; `N` north up; `U` top-down; `R` whole Earth; `3` 2D/3D; `Shift+G` globe/flat; `F` fullscreen |
| Panels | `/` or `Ctrl/Cmd+K` search; `L` layers; `Shift+L` legend; `B` basemaps; `P` My Places; `O` offline; `K` sky; `,` settings; `?` shortcuts; `Esc` close tool, then panel |
| Tools | `M` measure; `A` area; `E` elevation profile; `V` viewshed; `Shift+R` RF path; `C` compare (`Shift` spyglass, `[ ]` nudge); `G` grid; `I` What's here at cursor; `Ctrl/Cmd+Z` undo |
| Time | `T` timeline; `Space` play/pause (tour if one is playing); `,` `.` step frame (when timeline is focused or visible); `Shift+,` `Shift+.` step day; `End` live |
| Places | `Alt+1..9` bookmarks; `1..6` presets; `S` save current selection |

`,` doubles as settings only when no time layer is visible; with the timeline
visible it steps. The overlay lists the effective binding.

## 5. Acceptance criteria (headless Chrome)

Tests live in `web/test/`, run with `node web/test/run.mjs [--base URL]`
against a real atlas (default `https://atlas.example.com`, keyless LAN
read; write tests read `ATLAS_TEST_KEY` from the environment and skip without
it). Driven over the Chrome DevTools Protocol by a small runner using the
system Chrome with `--headless=new --use-angle=swiftshader`. No mocks: per the
project rule, tests hit real data. Each test sets `window.__atlasTest = true`,
which exposes `window.atlas = {map, state}` for assertions.

"Within N ms" is measured from the triggering input to the asserted state.

| # | Test |
|---|---|
| M1 | Load `/#map=1/0/0/0/0`: `map.getProjection().type === "globe"`. Toggle flat: `"mercator"`. Press `R` from z12: camera returns to zoom <= 2, bearing 0, pitch 0. |
| M2 | Pick a search result: `map.isMoving()` true within 100 ms, ends within 6 s at the target ±0.001 deg. With `emulateMedia({reducedMotion:"reduce"})` the move finishes in < 50 ms. A wheel event during the flight stops it. |
| M3 | Focus map, `ArrowRight`: centre longitude increases. `Shift+ArrowLeft`: bearing changes. `Shift+ArrowUp`: pitch increases. `N`: bearing 0. `U`: pitch 0. Typing in search does not move the map. |
| M4 | Rotate to 90, click compass: bearing 0 within 1 s. Every control button has a `title` containing its shortcut. |
| M5 | Toggle 3D: `map.getTerrain().source` set; slider to 2.5: `exaggeration === 2.5`; hash contains `x=2.5`. Pitch to 30 with terrain off and never touched: terrain on. |
| M6 | With real sun on, set clock to 12:00 local then 18:00: hillshade `hillshade-illumination-direction` differs and matches `/api/sci/sun` azimuth ±1 deg. |
| M7 | Open gallery: one card per `themes[]` entry plus imagery/topo rasters; every card image loads (naturalWidth > 0). Click Imagery: style changes within 1.5 s; overlays that were on are still on. |
| M8 | Click chip twice: basemap returns to the original id. |
| M9 | On imagery, Labels on: layers `esri-places` and `esri-transportation` present above the basemap and below operational overlays. |
| M10 | Add radar and usgs-hydro; drag hydro above radar: MapLibre layer order matches the list; set radar opacity 40: `raster-opacity === 0.4`; hash has `radar@40`. Typing "flood" filters the catalogue to rows containing it. |
| M11 | At z5, `faa-vfr-sectional` row has the `out-of-range` class and text "Shows from zoom 8"; clicking it ends at zoom >= 8. |
| M12 | Info on `faa-vfr-sectional`: shows attribution, licence and a cycle expiry date taken from `freshness.cycle_next`. |
| M13 | With radar visible the legend shows a dBZ ramp; turning radar off removes it; a POI layer with `legend` shows its entries. |
| M14 | Turn on a POI layer with > 100 features in view at z6: cluster bubbles rendered (features with `point_count`). At z14: icons with labels. An SSE `upsert` for a visible feature changes it on the map within 2 s without moving the camera. |
| M15 | Click the Campgrounds chip (when that layer exists): list shows at most 50 rows sorted by ascending distance; pan 20 km: "Search this area" appears. |
| M16 | Press `1` (Weather now): basemap is imagery, `goes-east-geocolor` and `radar` on, timeline visible. |
| M17 | Aviation mode at z9 over CONUS: sectional tiles return 200; the cycle pill text contains a date; with a forced past `cycle_next` (test hook) the warning appears. |
| M18 | If the alerts layer has a feature, clicking it opens a card with the headline and expiry. A fake `upsert` is not used; the test skips when there are no alerts and says so. |
| M19 | `C`: two layers rendered with a divider; dragging divider to 30 % changes the clip; `Shift` held shows a circular lens. Hash contains `cmp=`. |
| M20 | Turn on radar and set clock to frame N-10: every radar tile request has `t=` equal to that frame; terminator source data matches `/api/sci/terminator?t=` for that time. |
| M21 | Timeline tick count equals `/api/frames/radar` frame count for radar. `Space` plays: clock advances ≥ 3 frames in 2 s. `End`: clock is live. Toggle UTC: labels end in `Z`. |
| M22 | Playing a 12-frame radar loop at z6 over 1280x800: buffering bar reaches 100 % before the first advance; during playback zero tile requests return after their frame was displayed (no late frames); frame interval jitter < 50 ms at 1x. |
| M23 | GIBS VIIRS on: date picker offers only dates in `/api/frames/gibs-viirs-truecolor`; Previous day changes tile `t=` to the next older frame. |
| M24 | Type "Seneca" with 30 ms between keys: at most 2 requests reach `/api/search` (debounced), older ones aborted; results grouped with headers; `ArrowDown`, `Enter` flies to the first place and opens its card within 200 ms of flight end. Empty focused box lists recents. |
| M25 | Each of `37.42, -122.08`, `37°25'12"N 122°4'48"W`, `37 25.2 N 122 4.8 W`, `10S 580000 4141000`, `10SEG8000041000`, `CM87wk` puts the camera within 50 m of the expected point (table in the test). Round-trip format→parse for 1,000 random points is within 1 m (MGRS 1 m precision). |
| M26 | Open a POI card: shows every feature property, elevation in the chosen units, copy button writes coordinates to the clipboard, "Open in source app" uses `link_template` with the id filled in. |
| M27 | Right-click on the map: menu with all listed items; each item starts its tool with the clicked point filled in. Long-press (500 ms touch) opens the same menu under touch emulation. |
| M28 | "What's here?" on a known 3DEP point: elevation matches `/api/elevation` ±0.1 m; geoid shown; ellipsoid height = orthometric + geoid ±0.01 m; coordinates in at least DD, DMS, UTM, MGRS. |
| M29 | Click where two POIs overlap: card shows "1 of 2" and the arrow shows the second. |
| M30 | Measure from (40,-75) to (41,-74): total matches `/api/sci/geodesic/inverse` s12 to 1 mm; line source has > 2 vertices (densified). Units to nmi: value = metres / 1852 ± 0.001. Backspace removes a vertex; Esc clears and returns the normal cursor. |
| M31 | Closing a 4-vertex polygon: area matches `/api/sci/geodesic/area` to 1 m²; acres = m² / 4046.8564224. |
| M32 | Profile on a 3-vertex path: chart has ≥ 100 samples; gain/loss shown; hovering chart x=50 % places the map marker within one sample of the path midpoint; hovering the map line moves the chart cursor. |
| M33 | RF path between two points: chart draws terrain, LOS, Fresnel ellipse; displayed ITM loss equals the `/api/sci/rf/profile` value; dragging endpoint B issues debounced requests (≤ 4/s) and updates the chart. |
| M34 | Viewshed at a known point with radius 10 km: image source added with the four `coordinates` from `X-Viewshed`; visible % shown; a forced 503 shows "Viewshed is busy" and retries. |
| M35 | Grid MGRS at z8 over 39N 80W: label "17S" or the correct 100 km square ids rendered; lines lie on UTM zone boundaries ±10 m. |
| M36 | Compass tooltip shows grid convergence that matches the Karney TM value ±0.001 deg for the view centre; declination row shows "Not available yet" until `/api/sci/magnetic` exists, then the server value. |
| M37 | Sun panel open: terminator source has 4 band features; sunrise/sunset match `/api/sci/sun` for the view centre; Black Marble visible only within the night polygon (sample a day-side pixel: no lights). |
| M38 | At zoom 1, star layer present with ≥ 1,000 stars; sky colours change between clock noon and dusk. |
| M39 | Every element with `data-explain` opens a sheet whose heading equals the `/api/sci/explain/{id}` title and shows its accuracy line. Count of `data-explain` elements ≥ 10 across the app. |
| M40 | Create folder, add placemark, path, polygon; reload: all three back (localStorage). Folder checkbox off: all hidden; one child on: folder tri-state is mixed. With `ATLAS_TEST_KEY`: sync writes a POI layer and a second page sees the change within 2 s via SSE. |
| M41 | Drop the fixture KML (folders, styles), KMZ, GPX and GeoJSON files from `web/test/fixtures/`: feature counts match; folders preserved; export to KML and re-import gives the same counts and coordinates ±1e-7. |
| M42 | Add 3 bookmarks; `Alt+2` restores camera, basemap, overlays and clock of the second; Tour visits all three in order; `Space` pauses. |
| M43 | Copy link, open it in a new page: camera ±1e-5, basemap, overlay order and opacity, clock and selection identical. The copied URL contains no `key=`. |
| M44 | Save image at 2x on a 1280x800 view: PNG is 2560x1600 and the bottom strip contains the attribution text (checked by rendering the overlay to a known element and comparing its text). Print layout renders one page in `emulateMedia({media:"print"})`. |
| M45 | Without seed scope: the panel shows "This needs a key that can download areas" and no Start button. With `ATLAS_TEST_KEY` (seed scope): drawing a small box calls `/api/seed/estimate` and shows tiles and size; Start creates a job visible in the list with percent; Cancel issues DELETE. Non-seedable layers are disabled with their `policy` text. |
| M46 | Mouse over a loaded terrain area: elevation text appears with zero network requests to `/api/elevation`; value within 1 m of `/api/elevation` at that point. Clicking coordinates cycles through all formats and back. Attribution lists only visible layers. |
| M47 | Change units to nautical: measure readout in nmi; theme `skin-<id>`: UI CSS variables change and the map style is `skin-<id>`; settings persist across reload. |
| M48 | `?` opens overlay listing every registered shortcut (count equals registry size); `Esc` closes it. |
| M49 | At 390x844 with touch: card opens as a sheet at peek; drag to half and full snap within 10 px of targets; Back closes the sheet and the URL selection param is removed; every button bounding box ≥ 44x44. |
| M50 | Zoom below a layer's minzoom: toast with the zoom limit appears once (not on every move). Set an invalid key: one banner, no repeated toasts. Stop network (offline emulation): badge reads "Offline: showing saved tiles". |
| M51 | With geolocation emulated: first press flies to it with an accuracy circle sized from `coords.accuracy`; second press follows a moving position. Permission denied: a toast, and "Use RV position" offered when that layer exists. |

Global checks run with every test page: no console errors; no requests to any
host but the atlas origin (`:443` and `:4433`); no element text containing
emoji; Lighthouse accessibility ≥ 90 on the shell.

## 6. Performance budgets

Measured on the Mac mini (M-series, Chrome stable) over LAN and on a mid-range
Android phone over Wi-Fi, cold cache unless noted.

| Metric | Budget |
|---|---|
| Viewer JS (own code, gzip) | ≤ 120 KB at first load; tools, places io, print, sats, Space view lazy-loaded |
| MapLibre (gzip) | as shipped (~250 KB); cached immutable |
| First map pixels (light style, z3) | ≤ 1.2 s desktop, ≤ 2.5 s phone |
| Interactive (search usable, controls live) | ≤ 1.5 s desktop |
| Requests before first render | ≤ 8 (html, css, app, maplibre, layers, style, glyph, first tile batch) |
| Pan/zoom frame rate | 60 fps desktop at 1920x1080 with basemap + 2 overlays + terrain; ≥ 30 fps phone |
| Long tasks during interaction | none > 50 ms on desktop |
| Search suggestion latency | ≤ 250 ms from last keystroke to rendered rows on LAN |
| Cursor elevation readout | ≤ 16 ms per update, no network when the tile is loaded |
| Fly-to | ≤ 6 s for any distance; tiles at the destination complete ≤ 1.5 s after arrival |
| Radar loop preload, 12 frames, z6, 1280x800 | ≤ 3 s on LAN |
| Card open after click | ≤ 100 ms to show cached fields, ≤ 400 ms for elevation/sun |
| Memory after 10 min of loop playback | growth ≤ 50 MB |
| Tile cache in browser | MapLibre default; batch/WT revalidation via ETags only |

Rules that keep these: one AbortController per request owner; debounce camera
URL writes; throttle cursor work to animation frames; never fetch per mouse
move; SSE updates patch GeoJSON sources in place; lazy `import()` for anything
behind a click.

## 7. Server gaps

For the server owner. The viewer ships without them and says plainly what is
missing. Ordered by how much v1 is held back.

| # | Gap | Unblocks | Ask |
|---|---|---|---|
| S-1 | Reverse geocode | M28 nearest place | `GET /api/search/reverse?lat=&lon=&n=` returning nearest GNIS features with distance and bearing, plus county/state from TIGER |
| S-2 | Nearby across layers | M15, S11 | `GET /api/poi/nearby?lat=&lon=&r=&layers=&limit=` sorted by distance |
| S-3 | Magnetic declination | M36, M28 | WMM2025 in geomath: `GET /api/sci/magnetic?lat=&lon=&alt=&date=` (declination, inclination, field, annual change), plus `explain` entry |
| S-4 | Legend metadata | M13, M18 | `legend {type: ramp|categories, stops:[[value,color,label]], units}` on raster layers (radar, goes-east-*, radio-nwr-coverage, fema-flood, usgs-contours) |
| S-5 | Routing | S12 | Valhalla or OSRM on the same OSM extract: `POST /api/route {points, profile: car|rv|foot|bike, avoid, vehicle{height_m, weight_t}}`. Directions stay out of v1 until this exists |
| S-6 | Polyline elevation | M32 (fewer round trips) | `POST /api/elevation/profile {coords, step_m}` → `[{d, lat, lon, elev_m}]` |
| S-7 | Per-user writable project | M40 sync, S19 | trusted-LAN or keyed users get `poi:write:user-<name>`; `whoami` returns the project id; optional `folder` and `sort` feature fields |
| S-8 | Raster layer `bounds` and optional `parent` | M10 zoom to, S4 | add `bounds` (CONUS etc.) and `parent` to `/api/layers` raster objects |
| S-9 | Building heights in `/v/osm` | S1 | confirm `buildings` has `height`/`min_height` and list it in `vector_layers` |
| S-10 | Historical imagery | C2 | Esri Wayback releases (and/or NAIP by year) as time layers through `/api/frames` |
| S-11 | Slope and aspect rasters | S8 print | build next to `hillshade` in the terrain pipeline |
| S-12 | 3D Tiles mesh | C1 | none planned; record "no photoreal mesh" as a decision |
| S-13 | Cached coverage | S18 | `GET /api/coverage/{layer}?z=` low-zoom bitmap or GeoJSON |
| S-14 | Story/document store | S21 | `GET/PUT /api/stories/{id}` or a POI-layer convention |
| S-15 | Constellations | S16 | `GET /api/sci/constellations` (lines, names) |
| S-16 | Single-feature GET | M43 deep links to POIs | `GET /api/poi/layers/{id}/features/{fid}` (only DELETE is routed today) |
| S-17 | Search ranking and paging | M24 | distance-weighted score, `bbox=`, `limit=`/`offset=`; FTS for POI search with `layer=` |
| S-18 | Address geocoding | M24 street addresses | OSM `addr:*` or TIGER ranges index |
| S-19 | Raster identify | M29 for fema-flood, usfs-*, usgs-hydro, tiger-boundaries | `GET /api/identify?layer=&lat=&lon=&t=` proxying ArcGIS identify, cached |
| S-20 | Imagery acquisition date | status bar imagery date | `GET /api/imagery/date?layer=&lat=&lon=` |
| S-21 | Longer GIBS/GOES retention | S9 | per-layer keep override for chosen regions |
| S-22 | Point forecast | could | `GET /api/forecast?lat=&lon=` caching NWS gridpoints |
| S-23 | SPC outlooks adapter | M18 completeness | adapter JSON in `deploy/adapters` |
| S-24 | TLE cache health | S15 | celestrak is blocked by NextDNS on this LAN; `/api/sci/sats/groups` should report cache age so the viewer can say "satellite data is N days old" |
| S-25 | Pin MapLibre in-repo | build reproducibility | move the vendored maplibre-gl from the CT's `webdeps` into `web/vendor/maplibre-gl@<ver>/` (viewer side can do the file move; deploy.sh change is server side) |

## 8. Delivery plan and time to "usable"

"Usable" means: replaces the current viewer for daily use. Globe, terrain,
basemaps, layers with legend and opacity, search with coordinates, cards and
What's here, measure, time loops, share links, phone layout.

| Milestone | Contents | Effort |
|---|---|---|
| A. Shell | core/*, panels, rail, sheet, status bar, URL state, keys, settings, toasts; port current app.js features into modules | 2 working days |
| B. Usable | M1-M15, M20-M22, M24-M30, M43, M46-M51 | +3 days (usable at the end of day 5) |
| C. Analysis | M31-M36, M16-M19, M23 | +3 days |
| D. Science and places | M37-M42, M44, M45 | +3 days |
| E. Test pass and budgets | full section 5 suite green, budgets measured, CREDITS updated | +2 days |

So: usable in about a week of focused work, the full v1 must-have list in
about two and a half weeks, with v1.1 shoulds after that. Items behind server
gaps ship with a plain "not available yet" state and light up when the
endpoint appears.

# Credits and attribution

atlas is GPL-3.0-or-later. It stands on the data and code below. Data keeps
its own licence. The viewer shows each layer's attribution on the map, and
`/api/layers` returns it for API clients.

## Data sources

| Source | Used for | Licence / terms | Attribution text |
|---|---|---|---|
| OpenStreetMap contributors via Protomaps daily builds | Vector basemap (`osm`) | ODbL 1.0 | © OpenStreetMap contributors; Protomaps |
| USGS 3D Elevation Program (3DEP) 1/3″ and 1″ DEMs | Terrain RGB, hillshade, contours | Public domain | USGS 3DEP |
| Mapzen/Tilezen Joerd terrain tiles (AWS Open Data) | Global terrain fallback | Open data; see tilezen/joerd attribution (SRTM, GMTED2010, ETOPO1, NRCan CDEM, USGS NED/3DEP, others) | Mapzen/Tilezen Joerd |
| USGS The National Map: USGSTopo, USGSImageryTopo, USGSImageryOnly, USGSShadedReliefOnly, USGSHydroCached, geonames, contours | Basemaps and overlays | Public domain | USGS The National Map |
| USDA NAIP via USGS NAIP Plus ImageServer | High-resolution imagery z12–18 | Public domain | USDA NAIP / USGS NAIP Plus |
| USGS GNIS Domestic Names | Gazetteer and search | Public domain | USGS GNIS |
| NASA EOSDIS GIBS: VIIRS NOAA-20, MODIS Terra, VIIRS Black Marble, GOES-East ABI | Daily and near-real-time imagery, night lights | Public domain (NASA/NOAA) | NASA EOSDIS GIBS; NOAA GOES-East |
| NOAA NWS NEXRAD composite via Iowa Environmental Mesonet | Radar frames | Public domain data; IEM service courtesy of Iowa State University | NOAA NWS / Iowa Environmental Mesonet |
| GOES-East water vapour via Iowa Environmental Mesonet | Weather overlay | Public domain data; IEM courtesy | NOAA / IEM |
| FAA Aeronautical Information Services charts (VFR sectional, terminal, IFR low/high) | Aviation overlays | Public domain (FAA) | Federal Aviation Administration, Aeronautical Information Services |
| FEMA National Flood Hazard Layer | Flood zones | Public domain | FEMA NFHL |
| U.S. Census Bureau TIGERweb | Boundaries | Public domain | U.S. Census Bureau TIGERweb |
| USDA Forest Service EDW | Roads and trails | Public domain | USDA Forest Service |
| Esri World Imagery, Clarity, Transportation, Boundaries and Places, Topo, Streets, Dark Gray Canvas | Imagery, basemaps and labels | Esri Terms of Use. The cache policy is configured by the user for personal LAN use. | Powered by Esri; Esri, Vantor, Earthstar Geographics, GIS User Community; Esri, HERE, Garmin, © OpenStreetMap contributors |
| OpenTopoMap | Topographic basemap (cached on view only) | CC BY-SA 3.0 (style), ODbL (data) | Map data © OpenStreetMap contributors, SRTM; map style © OpenTopoMap (CC-BY-SA) |
| OpenSeaMap | Seamarks (cached on view only) | CC BY-SA 2.0 | © OpenSeaMap contributors |
| NGA EGM2008 / EGM96 (GeographicLib grids) | Geoid | Public domain (NGA); grids packaged by GeographicLib (MIT) | NGA; C. F. F. Karney, GeographicLib |
| Yale Bright Star Catalogue, 5th ed. | Star field | Public domain | Hoffleit & Warren, Yale BSC5 |
| CelesTrak | Satellite element sets | Free public data | CelesTrak (T. S. Kelso) |
| NREL Solar Position Algorithm | Sun model (reimplemented from the paper) | Algorithm published by NREL | Reda & Andreas, NREL/TP-560-34302 |
| NTIA ITS Irregular Terrain Model | RF propagation (via SpectraNode's port) | Public domain (U.S. Government) | NTIA/ITS |
| POI sources | See docs/poi-sources.md | Per source | Per source |

## Code and assets

| Component | Licence |
|---|---|
| MapLibre GL JS 6.13.0 (vendored, `web/vendor/maplibre-gl`) | BSD-3-Clause |
| @protomaps/basemaps 5.7.2 (style generation) | BSD-3-Clause |
| protomaps/basemaps-assets: Noto Sans glyphs | SIL Open Font License 1.1 |
| protomaps/basemaps-assets: sprites | See the basemaps-assets repository |
| three.js r160 (vendored in `geomath/web/vendor/three`) | MIT |
| go-satellite SGP4 (vendored and fixed in `geomath/orbit/sgp4`) | BSD-2-Clause |
| github.com/protomaps/go-pmtiles | BSD-3-Clause |
| modernc.org/sqlite | BSD-3-Clause |
| github.com/paulmach/orb | MIT |
| golang.org/x/sync, golang.org/x/time | BSD-3-Clause |
| github.com/quic-go/quic-go, github.com/quic-go/webtransport-go | MIT |
| Caddy (system package) | Apache-2.0 |
| lego (ACME client, used to issue the certificate) | MIT |
| GDAL, tippecanoe (data pipeline tools) | MIT, BSD-2-Clause |

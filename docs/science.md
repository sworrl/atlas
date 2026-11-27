# Science layer (geomath)

`geomath/` is a standalone Go module (`github.com/sworrl/atlas/geomath`) with no
third-party dependencies. atlasd mounts its HTTP API at `/api/sci/`, which
requires the `tiles:read` scope. The science globe is served at `/science/`.

| Package | Model | Validated against | Max error measured |
|---|---|---|---|
| `wgs84` | WGS84 ellipsoid, geodetic ↔ ECEF, ENU | 100 000-point round trip | 2×10⁻⁸ m |
| `geodesic` | Karney (GeographicLib) inverse/direct, polygon area; rhumb and spherical for comparison | GeodTest (10 000 lines) | 7.5×10⁻⁹ m; 3×10⁻⁵″ |
| `geoid` | EGM2008 2.5′ and EGM96 5′ grids | GeographicLib reference values | 1.3 cm (EGM2008), 0.9 mm (EGM96) |
| `astro` | NREL SPA sun; Moon, planets, BSC5 stars; IAU 2006 precession plus IAU 1980 nutation (≤0.05″ vs 2000A); terminator and twilight; eclipses | SPA paper test vector; Meeus 47.a, 48.a, 33.a, 23.a; SOFA | 2×10⁻⁶° (sun zenith); ≤0.4″ |
| `atmo` | US Standard Atmosphere 1976; Bennett and Sæmundsson refraction; ITU-R P.453 refractivity and k-factor; ducting | 1976 tables; Meeus 16.a; Bucholtz 1995 Rayleigh | 0.0005 K; exact; 0.10 % |
| `rf` | Fresnel zones, ITU-R P.526 knife-edge, Deygout, Bullington, ITM (Longley–Rice), viewshed, horizon mask, on the ellipsoid with variable k | NTIA ITM regression cases | 0.006 dB |
| `orbit` | SGP4 (fixed go-satellite) and terrain-masked pass prediction | Vallado verification set (31 satellites, 559 epochs) | 1.2×10⁻⁷ km |

Each model's plain-language explanation, equations, sources and accuracy are
served at `GET /api/sci/explain/{id}` and shown in the science globe's
"How this works" panels.

Known limits:
- The sky uses single scattering plus an approximate multiple-scattering term, not Hillaire's full LUT, and computes three wavelengths.
- There is no GEOID18, so NAVD88 vs EGM2008 is stated (about 1 m) rather than corrected.
- Imagery stops beyond ±85° latitude.

Two bugs found in SpectraNode's vendored go-satellite are fixed here:
- The perigee-below-220 km branch used the wrong constant.
- The epoch was rounded to whole seconds.

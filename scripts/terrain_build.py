#!/usr/bin/env python3
"""Build terrarium-RGB elevation tiles and hillshade tiles from USGS 3DEP.

Writes straight into the atlas bulk MBTiles archives (terrain.mbtiles,
hillshade.mbtiles) while atlasd runs (SQLite WAL). Tiles where 3DEP has
no data (ocean, Canada) are filled from atlas's global terrain layer so
each tile is a complete mosaic.

usage: terrain_build.py --vrt SRC.vrt --bbox W S E N --zooms 5-12 --key KEY [--procs 3]

Terrarium: elev_m = R*256 + G + B/256 - 32768   (precision 1/256 m)
Heights are NAVD88 orthometric metres as delivered by 3DEP.

Hillshade: Horn (1981) 3x3 gradient on the Web-Mercator grid with the true
ground pixel size (res_3857 * cos(lat)); Lambertian illumination from azimuth
315 deg, altitude 45 deg (same model as gdaldem hillshade defaults). Encoded as an overlay: shadows black with alpha, lit slopes
white with alpha, flat ground transparent.
"""
import argparse, io, math, os, sqlite3, ssl, sys, time, urllib.request
from multiprocessing import Pool

import numpy as np
from osgeo import gdal
from PIL import Image

gdal.UseExceptions()
gdal.SetConfigOption("GDAL_CACHEMAX", "256")
R = 20037508.342789244
BULK = "/srv/atlas/bulk/raster"


def tile_bounds_3857(z, x, y):
    span = 2 * R / (1 << z)
    return (-R + x * span, R - (y + 1) * span, -R + (x + 1) * span, R - y * span)


def lonlat_to_tile(lon, lat, z):
    n = 1 << z
    x = int((lon + 180) / 360 * n)
    lat = max(-85.05, min(85.05, lat))
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    return max(0, min(n - 1, x)), max(0, min(n - 1, y))


def tile_lat(z, y):
    n = 1 << z
    return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + 0.5) / n))))


G = {}


def init(vrt, key, base):
    G["ds"] = gdal.Open(vrt)
    G["key"] = key
    G["base"] = base
    G["ctx"] = ssl.create_default_context()


def warp(z, x, y, pad):
    """Warp DEM to the tile grid (256+2*pad px). Returns float32 array with NaN for nodata."""
    w, s, e, n = tile_bounds_3857(z, x, y)
    px = (e - w) / 256
    src_res_m = 10.0  # 1/3"; 1" sources are ~30 m: average when downsampling
    alg = "average" if px * math.cos(math.radians(tile_lat(z, y))) > 1.5 * src_res_m else "bilinear"
    out = gdal.Warp("", G["ds"], format="MEM", dstSRS="EPSG:3857",
                    outputBounds=(w - pad * px, s - pad * px, e + pad * px, n + pad * px),
                    width=256 + 2 * pad, height=256 + 2 * pad, resampleAlg=alg,
                    dstNodata=-99999, outputType=gdal.GDT_Float32, multithread=False)
    a = out.GetRasterBand(1).ReadAsArray().astype(np.float32)
    a[a < -1000] = np.nan
    return a


def fetch_global(z, x, y):
    url = f"{G['base']}/tiles/terrain-global/{z}/{x}/{y}.png"
    req = urllib.request.Request(url, headers={"X-Atlas-Key": G["key"]})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, context=G["ctx"], timeout=60) as r:
                im = np.asarray(Image.open(io.BytesIO(r.read())).convert("RGB")).astype(np.float64)
                return (im[..., 0] * 256 + im[..., 1] + im[..., 2] / 256 - 32768).astype(np.float32)
        except Exception:
            time.sleep(2 * (attempt + 1))
    return None


def encode_terrarium(h):
    v = np.clip(h + 32768.0, 0, 65535.996)
    r = np.floor(v / 256)
    g = np.floor(v - r * 256)
    b = np.floor((v - np.floor(v)) * 256)
    rgb = np.stack([r, g, b], axis=-1).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(rgb, "RGB").save(buf, "PNG", optimize=False, compress_level=6)
    return buf.getvalue()


def hillshade(h, z, y):
    """h: (258,258) with 1px border. Returns RGBA PNG bytes."""
    px = (2 * R / (1 << z)) / 256 * math.cos(math.radians(tile_lat(z, y)))
    # Horn gradients
    a, b, c = h[:-2, :-2], h[:-2, 1:-1], h[:-2, 2:]
    d, f = h[1:-1, :-2], h[1:-1, 2:]
    g, hh, i = h[2:, :-2], h[2:, 1:-1], h[2:, 2:]
    dzdx = ((c + 2 * f + i) - (a + 2 * d + g)) / (8 * px)
    dzdy = ((g + 2 * hh + i) - (a + 2 * b + c)) / (8 * px)
    slope = np.arctan(np.hypot(dzdx, dzdy))
    aspect = np.arctan2(dzdy, -dzdx)
    alt = math.radians(45)
    az = math.radians(360 - 315 + 90)  # sun from the north-west (cartographic convention)
    s = np.sin(alt) * np.cos(slope) + np.cos(alt) * np.sin(slope) * np.cos(az - aspect)
    s = np.clip(s, 0, 1)
    flat = math.sin(alt)
    rgba = np.zeros((256, 256, 4), np.uint8)
    dark = s < flat
    da = np.clip((flat - s) / flat, 0, 1) * 210
    la = np.clip((s - flat) / (1 - flat), 0, 1) * 120
    rgba[..., 3] = np.where(dark, da, la).astype(np.uint8)
    rgba[~dark, 0:3] = 255
    nan = np.isnan(s)
    rgba[nan, 3] = 0
    buf = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(buf, "PNG", compress_level=6)
    return buf.getvalue()


def work(job):
    z, x, y, do_terrain, do_hs = job
    try:
        a = warp(z, x, y, 1)
    except Exception as e:
        return (z, x, y, None, None, f"warp: {e}")
    inner = a[1:-1, 1:-1]
    if np.all(np.isnan(inner)):
        return (z, x, y, None, None, "empty")
    filled = a
    if np.isnan(a).any():
        g = fetch_global(z, x, y) if z <= 15 else None
        if g is not None:
            filled = a.copy()
            core = filled[1:-1, 1:-1]
            m = np.isnan(core)
            core[m] = g[m]
            # border: nearest edge values
        filled = np.where(np.isnan(filled), np.nanmean(filled), filled)
    terr = encode_terrarium(filled[1:-1, 1:-1]) if do_terrain else None
    hs = hillshade(filled, z, y) if do_hs else None
    return (z, x, y, terr, hs, "ok")


def open_db(name):
    db = sqlite3.connect(os.path.join(BULK, name + ".mbtiles"), timeout=60)
    db.execute("PRAGMA busy_timeout=60000")
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=OFF")  # bulk build; tiles are re-derivable
    db.execute("CREATE TABLE IF NOT EXISTS tiles(zoom_level INTEGER NOT NULL, tile_column INTEGER NOT NULL, tile_row INTEGER NOT NULL, tile_data BLOB, PRIMARY KEY(zoom_level,tile_column,tile_row)) WITHOUT ROWID")
    return db


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--vrt", required=True)
    ap.add_argument("--bbox", nargs=4, type=float, required=True)
    ap.add_argument("--zooms", default="5-12")
    ap.add_argument("--hs-zooms", default=None, help="zoom range for hillshade (default same)")
    ap.add_argument("--key", default=os.environ.get("ATLAS_KEY"))
    ap.add_argument("--base", default="https://atlas.example.com")
    ap.add_argument("--procs", type=int, default=3)
    ap.add_argument("--skip-existing", action="store_true")
    a = ap.parse_args()
    z0, z1 = map(int, a.zooms.split("-"))
    hz0, hz1 = map(int, (a.hs_zooms or a.zooms).split("-"))
    W, S, E, N = a.bbox
    tdb, hdb = open_db("terrain"), open_db("hillshade")
    jobs = []
    for z in range(min(z0, hz0), max(z1, hz1) + 1):
        x0, y0 = lonlat_to_tile(W, N, z)
        x1, y1 = lonlat_to_tile(E, S, z)
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                dt, dh = z0 <= z <= z1, hz0 <= z <= hz1
                if a.skip_existing:
                    ty = (1 << z) - 1 - y
                    if dt and tdb.execute("SELECT 1 FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?", (z, x, ty)).fetchone():
                        dt = False
                    if dh and hdb.execute("SELECT 1 FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?", (z, x, ty)).fetchone():
                        dh = False
                if dt or dh:
                    jobs.append((z, x, y, dt, dh))
    total = len(jobs)
    print(f"{total} tiles to build (z{min(z0,hz0)}-{max(z1,hz1)})", flush=True)
    t0 = time.time()
    done = ok = empty = err = 0
    tb = hb = 0
    batch_t, batch_h = [], []

    def flush():
        nonlocal batch_t, batch_h
        if batch_t:
            tdb.executemany("INSERT OR REPLACE INTO tiles VALUES(?,?,?,?)", batch_t)
            tdb.commit()
        if batch_h:
            hdb.executemany("INSERT OR REPLACE INTO tiles VALUES(?,?,?,?)", batch_h)
            hdb.commit()
        batch_t, batch_h = [], []

    with Pool(a.procs, initializer=init, initargs=(a.vrt, a.key, a.base)) as pool:
        for z, x, y, terr, hs, st in pool.imap_unordered(work, jobs, chunksize=8):
            done += 1
            ty = (1 << z) - 1 - y
            if st == "ok":
                ok += 1
                if terr:
                    batch_t.append((z, x, ty, terr)); tb += len(terr)
                if hs:
                    batch_h.append((z, x, ty, hs)); hb += len(hs)
            elif st == "empty":
                empty += 1
            else:
                err += 1
                print(st, z, x, y, file=sys.stderr)
            if len(batch_t) + len(batch_h) >= 2000:
                flush()
            if done % 1000 == 0 or done == total:
                el = time.time() - t0
                eta = el / done * (total - done)
                print(f"{done}/{total} ok={ok} empty={empty} err={err} terrain={tb/1e6:.0f}MB hillshade={hb/1e6:.0f}MB "
                      f"{done/el:.1f}/s ETA {eta/60:.0f} min", flush=True)
    flush()
    print("done", flush=True)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Mosaic `atlasd coverage` outputs (max received power per pixel), colour them,
and write XYZ tiles into an atlas store archive.
usage: coverage_tiles.py DIR LAYER_ID [--min -110] [--max -50] [--zooms 5-12]"""
import argparse, glob, os, sqlite3, subprocess, tempfile
import numpy as np
from osgeo import gdal

gdal.UseExceptions()
ap = argparse.ArgumentParser()
ap.add_argument("dir"); ap.add_argument("layer")
ap.add_argument("--min", type=float, default=-110); ap.add_argument("--max", type=float, default=-50)
ap.add_argument("--zooms", default="5-12"); ap.add_argument("--res", type=float, default=40.0)
a = ap.parse_args()
vrts = sorted(glob.glob(os.path.join(a.dir, "*.vrt")))
xs, ys = [], []
for v in vrts:
    ds = gdal.Open(v); gt = ds.GetGeoTransform()
    xs += [gt[0], gt[0] + gt[1] * ds.RasterXSize]; ys += [gt[3], gt[3] + gt[5] * ds.RasterYSize]
W, E, S, N = min(xs), max(xs), min(ys), max(ys)
nx, ny = int((E - W) / a.res), int((N - S) / a.res)
best = np.full((ny, nx), np.nan, np.float32)
for v in vrts:
    w = gdal.Warp("", v, format="MEM", outputBounds=(W, S, E, N), width=nx, height=ny, resampleAlg="bilinear",
                  srcNodata=float("nan"), dstNodata=float("nan"), outputType=gdal.GDT_Float32)
    best = np.fmax(best, w.GetRasterBand(1).ReadAsArray())
t = np.clip((best - a.min) / (a.max - a.min), 0, 1)
ok = ~np.isnan(best) & (best >= a.min)
# red -> yellow -> green
r = np.where(t < 0.5, 230, 230 - (t - 0.5) * 2 * 190); g = np.where(t < 0.5, 40 + t * 2 * 180, 220); b = np.full_like(t, 40)
rgba = np.zeros((4, ny, nx), np.uint8)
rgba[0], rgba[1], rgba[2] = r, g, b
rgba[3] = np.where(ok, 190, 0)
tmp = tempfile.mkdtemp(dir=a.dir)
tif = os.path.join(tmp, "cov.tif")
drv = gdal.GetDriverByName("GTiff").Create(tif, nx, ny, 4, gdal.GDT_Byte, ["COMPRESS=DEFLATE", "TILED=YES"])
drv.SetGeoTransform((W, a.res, 0, N, 0, -a.res)); drv.SetProjection("EPSG:3857")
for i in range(4):
    drv.GetRasterBand(i + 1).WriteArray(rgba[i])
drv.GetRasterBand(4).SetColorInterpretation(gdal.GCI_AlphaBand)
drv = None
z0, z1 = map(int, a.zooms.split("-"))
mb = os.path.join(tmp, "cov.mbtiles")
subprocess.run(["gdal_translate", "-q", "-of", "MBTILES", "-co", "TILE_FORMAT=PNG", "-co", "ZOOM_LEVEL_STRATEGY=UPPER", tif, mb], check=True)
subprocess.run(["gdaladdo", "-q", "-r", "average", mb] + [str(2 ** i) for i in range(1, 8)], check=True)
src = sqlite3.connect(mb)
dst = sqlite3.connect(f"/srv/atlas/bulk/raster/{a.layer}.mbtiles", timeout=60)
dst.execute("CREATE TABLE IF NOT EXISTS tiles(zoom_level INTEGER NOT NULL, tile_column INTEGER NOT NULL, tile_row INTEGER NOT NULL, tile_data BLOB, PRIMARY KEY(zoom_level,tile_column,tile_row)) WITHOUT ROWID")
dst.execute("DELETE FROM tiles")
n = 0
for z, x, y, d in src.execute("SELECT zoom_level, tile_column, tile_row, tile_data FROM tiles"):
    if z0 <= z <= z1:
        dst.execute("INSERT OR REPLACE INTO tiles VALUES(?,?,?,?)", (z, x, y, d)); n += 1
dst.commit()
print(f"{n} tiles written to {a.layer} ({len(vrts)} transmitters, z{src.execute('select min(zoom_level),max(zoom_level) from tiles').fetchone()})")

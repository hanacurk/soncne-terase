"""Builds the static data the app needs from raw OSM, LiDAR and terrain tiles.

Inputs (in ../data-raw):
  venues.json, buildings.json, streets.json   Overpass exports (see README)
  lidar/TM_*.laz                              ARSO classified LiDAR point clouds (D96/TM, 1 km tiles)
  terrain/                                    Terrarium elevation tiles, fetched on demand (fallback outside LiDAR)

Outputs (in ../public/data):
  dsm.bin     uint8 grid: terrain + buildings, in UNIT steps above meta.baseElev
  trees.bin   uint8 grid: terrain + tree canopy where there are trees, else 0
  meta.json   grid georeference
  venues.json venues with a computed terrace point outside the building
"""
import glob
import json
import math
import os
import re
import urllib.request
from collections import deque

import numpy as np
from PIL import Image, ImageDraw

from d96tm import from_tm, to_tm

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "data-raw")
OUT = os.path.join(HERE, "..", "public", "data")

# Venues are kept inside the LiDAR tiles (D96/TM metres, 100 m in from the edge). The grid reaches
# ~300 m further (OSM buildings + coarse terrain there) so shadows cast from outside still count.
VENUE_TM = (460100, 100100, 463900, 102900)  # min E, min N, max E, max N
S, N, W, E = 46.0355, 46.0690, 14.4790, 14.5390
CELL = 2.0  # metres
LAT0 = (S + N) / 2
M_PER_DEG_LAT = 111132.954 - 559.822 * math.cos(2 * math.radians(LAT0))
M_PER_DEG_LNG = 111412.84 * math.cos(math.radians(LAT0))
COLS = int(round((E - W) * M_PER_DEG_LNG / CELL))
ROWS = int(round((N - S) * M_PER_DEG_LAT / CELL))
UNIT = 0.65  # metres per uint8 step (covers ~165 m: castle hill + tower, Šišenski hrib)

DEFAULT_HEIGHTS = {
    "garage": 3, "garages": 3, "shed": 3, "kiosk": 3, "roof": 4, "carport": 3, "hut": 3,
    "toilets": 3, "service": 4, "transformer_tower": 4,
    "house": 8, "detached": 8, "semidetached_house": 8, "terrace": 9, "bungalow": 5,
    "church": 18, "cathedral": 22,
}
DEFAULT_HEIGHT = 12  # typical 3–4 storey city-centre building
LEVEL_H = 3.2


def to_px(lat, lng):
    """Fractional (col, row) with row 0 at the north edge."""
    return (lng - W) * M_PER_DEG_LNG / CELL, (N - lat) * M_PER_DEG_LAT / CELL


def num(v):
    if v is None:
        return None
    m = re.match(r"\s*([0-9]+(?:[.,][0-9]+)?)", str(v))
    return float(m.group(1).replace(",", ".")) if m else None


def building_height(tags):
    h = num(tags.get("height"))
    if h:
        return h
    lv = num(tags.get("building:levels"))
    if lv:
        roof = num(tags.get("roof:levels")) or 0
        return (lv + roof * 0.5) * LEVEL_H + 1
    btype = tags.get("building") or tags.get("building:part") or "yes"
    return DEFAULT_HEIGHTS.get(btype, DEFAULT_HEIGHT)


# ---------- terrain (Mapzen/Nextzen Terrarium tiles on AWS open data) ----------
def tile_xy(lat, lng, z):
    n = 2 ** z
    x = (lng + 180) / 360 * n
    y = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n
    return x, y


def load_terrain(z=15):
    x0, y0 = tile_xy(N, W, z)
    x1, y1 = tile_xy(S, E, z)
    tx0, ty0, tx1, ty1 = int(x0), int(y0), int(x1), int(y1)
    cache = os.path.join(RAW, "terrain")
    os.makedirs(cache, exist_ok=True)
    mosaic = np.zeros(((ty1 - ty0 + 1) * 256, (tx1 - tx0 + 1) * 256), dtype=np.float32)
    for ty in range(ty0, ty1 + 1):
        for tx in range(tx0, tx1 + 1):
            path = os.path.join(cache, f"{z}_{tx}_{ty}.png")
            if not os.path.exists(path):
                url = f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{tx}/{ty}.png"
                with urllib.request.urlopen(url, timeout=60) as r, open(path, "wb") as f:
                    f.write(r.read())
            a = np.asarray(Image.open(path).convert("RGB"), dtype=np.float32)
            elev = a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768
            mosaic[(ty - ty0) * 256:(ty - ty0 + 1) * 256, (tx - tx0) * 256:(tx - tx0 + 1) * 256] = elev

    # Bilinear sample at each grid cell centre.
    rr, cc = np.mgrid[0:ROWS, 0:COLS].astype(np.float64)
    lat = N - (rr + 0.5) * CELL / M_PER_DEG_LAT
    lng = W + (cc + 0.5) * CELL / M_PER_DEG_LNG
    n = 2 ** z
    px = ((lng + 180) / 360 * n - tx0) * 256 - 0.5
    py = ((1 - np.arcsinh(np.tan(np.radians(lat))) / np.pi) / 2 * n - ty0) * 256 - 0.5
    ix, iy = np.floor(px).astype(int), np.floor(py).astype(int)
    fx, fy = px - ix, py - iy
    ix = np.clip(ix, 0, mosaic.shape[1] - 2)
    iy = np.clip(iy, 0, mosaic.shape[0] - 2)
    t = (mosaic[iy, ix] * (1 - fx) * (1 - fy) + mosaic[iy, ix + 1] * fx * (1 - fy)
         + mosaic[iy + 1, ix] * (1 - fx) * fy + mosaic[iy + 1, ix + 1] * fx * fy)
    return t.astype(np.float32)


# ---------- LiDAR ----------
def grid_tm():
    """D96/TM easting/northing of every grid cell centre."""
    rr, cc = np.mgrid[0:ROWS, 0:COLS].astype(np.float64)
    lat = N - (rr + 0.5) * CELL / M_PER_DEG_LAT
    lng = W + (cc + 0.5) * CELL / M_PER_DEG_LNG
    return to_tm(lat, lng)


def tm_to_grid_affine():
    """Affine fit D96/TM -> fractional (col, row); over a few km the residual is millimetres."""
    rr, cc = np.mgrid[0:ROWS:12j, 0:COLS:12j]
    lat = N - rr * CELL / M_PER_DEG_LAT
    lng = W + cc * CELL / M_PER_DEG_LNG
    e, n = to_tm(lat, lng)
    X = np.column_stack([e.ravel(), n.ravel(), np.ones(e.size)])
    ac, *_ = np.linalg.lstsq(X, cc.ravel(), rcond=None)
    ar, *_ = np.linalg.lstsq(X, rr.ravel(), rcond=None)
    resid = max(np.abs(X @ ac - cc.ravel()).max(), np.abs(X @ ar - rr.ravel()).max()) * CELL
    print(f"TM->grid affine residual {resid * 100:.1f} cm")
    return ac, ar


def load_lidar():
    """Bins ground / building / vegetation returns onto the grid. Cached in data-raw/lidar_grid.npz."""
    files = sorted(glob.glob(os.path.join(RAW, "lidar", "TM_*.laz")))
    cache = os.path.join(RAW, "lidar_grid.npz")
    if os.path.exists(cache) and os.path.getmtime(cache) > max((os.path.getmtime(f) for f in files), default=0):
        z = np.load(cache)
        return {k: z[k] for k in z.files}
    import laspy

    ac, ar = tm_to_grid_affine()
    size = ROWS * COLS
    gsum = np.zeros(size, np.float64)
    gcnt = np.zeros(size, np.int32)
    bmax = np.full(size, -np.inf, np.float32)
    vmax = np.full(size, -np.inf, np.float32)
    tiles = []
    for f in files:
        las = laspy.read(f)
        x, y, z = np.asarray(las.x), np.asarray(las.y), np.asarray(las.z, dtype=np.float32)
        cls = np.asarray(las.classification)
        col = ac[0] * x + ac[1] * y + ac[2]
        row = ar[0] * x + ar[1] * y + ar[2]
        ok = (col >= 0) & (col < COLS) & (row >= 0) & (row < ROWS)
        idx = row[ok].astype(np.int64) * COLS + col[ok].astype(np.int64)
        z, cls = z[ok], cls[ok]
        g = cls == 2
        gsum += np.bincount(idx[g], weights=z[g], minlength=size)
        gcnt += np.bincount(idx[g], minlength=size).astype(np.int32)
        b = cls == 6
        np.maximum.at(bmax, idx[b], z[b])
        v = (cls == 4) | (cls == 5)
        np.maximum.at(vmax, idx[v], z[v])
        name = os.path.basename(f)[3:-4].split("_")  # TM_462_101.laz -> 462 km E, 101 km N
        tiles.append((int(name[0]) * 1000, int(name[1]) * 1000))
        print(f"  {os.path.basename(f)}: {ok.sum():,} points")

    e, n = grid_tm()
    cover = np.zeros((ROWS, COLS), bool)
    for te, tn in tiles:
        cover |= (e >= te) & (e < te + 1000) & (n >= tn) & (n < tn + 1000)
    with np.errstate(invalid="ignore", divide="ignore"):
        ground = np.where(gcnt > 0, gsum / gcnt, np.nan).astype(np.float32).reshape(ROWS, COLS)
    out = {"ground": ground, "bmax": bmax.reshape(ROWS, COLS), "vmax": vmax.reshape(ROWS, COLS), "cover": cover}
    np.savez_compressed(cache, **out)
    return out


def shift_stack(a):
    """The 3x3 neighbourhood of every cell as a stack of 9 arrays (edges padded)."""
    p = np.pad(a, 1, mode="edge")
    return np.stack([p[1 + dy:1 + dy + a.shape[0], 1 + dx:1 + dx + a.shape[1]] for dy in (-1, 0, 1) for dx in (-1, 0, 1)])


def fill_holes(a, where):
    """Fills NaNs inside `where` with the mean of valid neighbours, growing inward (buildings, water)."""
    a = a.copy()
    for _ in range(400):
        holes = np.isnan(a) & where
        if not holes.any():
            break
        st = shift_stack(a)
        valid = ~np.isnan(st)
        mean = np.where(valid, st, 0).sum(axis=0) / np.maximum(valid.sum(axis=0), 1)
        mean[~valid.any(axis=0)] = np.nan
        a[holes] = mean[holes]
    return a


# ---------- buildings ----------
def ring_px(geom):
    return [to_px(p["lat"], p["lon"]) for p in geom]


def stamp(H, outers, inners, h, lidar_rel=None):
    """Raises H inside the footprint. With LiDAR roof heights, uses them per cell (keeps towers and
    roof shapes) and the footprint's typical roof height for cells without returns."""
    pts = [p for r in outers for p in r]
    if not pts:
        return False
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    c0, c1 = max(int(min(xs)) - 1, 0), min(int(max(xs)) + 2, COLS)
    r0, r1 = max(int(min(ys)) - 1, 0), min(int(max(ys)) + 2, ROWS)
    if c0 >= c1 or r0 >= r1:
        return False
    img = Image.new("L", (c1 - c0, r1 - r0), 0)
    d = ImageDraw.Draw(img)
    for r in outers:
        if len(r) >= 3:
            d.polygon([(x - c0, y - r0) for x, y in r], fill=1)
    for r in inners:
        if len(r) >= 3:
            d.polygon([(x - c0, y - r0) for x, y in r], fill=0)
    m = np.asarray(img, dtype=bool)
    if not m.any():
        return False
    vals = np.full(m.sum(), h, np.float32)
    used_lidar = False
    if lidar_rel is not None:
        lr = lidar_rel[r0:r1, c0:c1][m]
        valid = np.isfinite(lr) & (lr > 2)
        if valid.sum() >= max(2, 0.3 * m.sum()):
            vals = np.where(valid, lr, np.percentile(lr[valid], 60)).astype(np.float32)
            used_lidar = True
    sub = H[r0:r1, c0:c1]
    sub[m] = np.maximum(sub[m], vals)
    return used_lidar


def rasterize_buildings(lidar_rel):
    H = np.zeros((ROWS, COLS), dtype=np.float32)
    els = json.load(open(os.path.join(RAW, "buildings.json")))["elements"]
    from_lidar = total = 0
    for e in els:
        tags = e.get("tags", {})
        if tags.get("location") == "underground" or tags.get("building") in ("construction", "no"):
            continue
        if num(tags.get("min_height")) or num(tags.get("building:min_level")):
            continue  # overhangs/bridges: open underneath at terrace level
        h = building_height(tags)
        if e["type"] == "way" and "geometry" in e:
            outers, inners = [ring_px(e["geometry"])], []
        elif e["type"] == "relation":
            outers = [ring_px(m["geometry"]) for m in e.get("members", []) if m.get("role") == "outer" and "geometry" in m]
            inners = [ring_px(m["geometry"]) for m in e.get("members", []) if m.get("role") == "inner" and "geometry" in m]
        else:
            continue
        from_lidar += stamp(H, outers, inners, h, lidar_rel)
        total += 1
    print(f"{total} buildings, {from_lidar} with LiDAR roof heights, rest estimated from OSM tags")
    return H


def trees_layer(vmax, terrain, bmask):
    """Canopy height above ground where LiDAR saw vegetation > 2.5 m. Gaps inside a crown (a cell
    with no returns but at least 5 tree neighbours) get the neighbours' median, without growing edges."""
    rel = np.where(np.isfinite(vmax), vmax - terrain, 0)
    rel = np.where((rel > 2.5) & ~bmask, rel, 0).astype(np.float32)
    st = shift_stack(rel)
    n_tree = (st > 0).sum(axis=0)
    with np.errstate(invalid="ignore"):
        med = np.nanmedian(np.where(st > 0, st, np.nan), axis=0)
    fill = (rel == 0) & (n_tree >= 5) & ~bmask
    rel[fill] = med[fill]
    return rel


# ---------- public space (where terraces can be) ----------
STREET_WIDTH = {
    "pedestrian": 8, "living_street": 6, "residential": 6, "footway": 3, "path": 3, "service": 4,
    "unclassified": 6, "tertiary": 8, "secondary": 10, "primary": 12, "cycleway": 3, "steps": 3,
}


def rasterize_streets():
    img = Image.new("L", (COLS, ROWS), 0)
    d = ImageDraw.Draw(img)
    for e in json.load(open(os.path.join(RAW, "streets.json")))["elements"]:
        tags = e.get("tags", {})
        if "geometry" not in e or tags.get("tunnel") or tags.get("covered") == "yes":
            continue
        pts = ring_px(e["geometry"])
        if tags.get("area") == "yes" or "area:highway" in tags or tags.get("place") == "square":
            if len(pts) >= 3:
                d.polygon(pts, fill=1)
            continue
        w = STREET_WIDTH.get(tags.get("highway"))
        if w:
            d.line(pts, fill=1, width=max(1, int(round(w / CELL))))
    return np.asarray(img, dtype=bool)


# ---------- venues ----------
KIND = {"cafe": "cafe", "ice_cream": "cafe", "bar": "bar", "pub": "bar", "biergarten": "bar", "restaurant": "restaurant"}


def terrace_point(col, row, bmask, street, max_r=18):
    """Nearest cell outside any building, preferring public street space."""
    c, r = int(col), int(row)
    if not (0 <= c < COLS and 0 <= r < ROWS):
        return None
    if not bmask[r, c] and street[r, c]:
        return c, r
    best_any = None
    seen = {(c, r)}
    q = deque([(c, r, 0)])
    while q:
        x, y, dist = q.popleft()
        if not bmask[y, x]:
            if street[y, x]:
                return x, y
            if best_any is None:
                best_any = (x, y)
        if dist >= max_r:
            continue
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
            nx, ny = x + dx, y + dy
            if 0 <= nx < COLS and 0 <= ny < ROWS and (nx, ny) not in seen:
                seen.add((nx, ny))
                q.append((nx, ny, dist + 1))
    return best_any


def venue_area():
    """Corners of VENUE_TM as [lat, lng] (a slightly rotated rectangle in lat/lng)."""
    e0, n0, e1, n1 = VENUE_TM
    return [[round(c, 6) for c in from_tm(e, n)] for e, n in ((e0, n0), (e1, n0), (e1, n1), (e0, n1))]


def build_venues(bmask, street):
    e0, n0, e1, n1 = VENUE_TM
    out = []
    for e in json.load(open(os.path.join(RAW, "venues.json")))["elements"]:
        t = e.get("tags", {})
        if not t.get("name") or t.get("outdoor_seating") == "no":
            continue
        lat = e.get("lat") or e.get("center", {}).get("lat")
        lng = e.get("lon") or e.get("center", {}).get("lon")
        if lat is None:
            continue
        te, tn = to_tm(lat, lng)
        if not (e0 <= te <= e1 and n0 <= tn <= n1):
            continue
        col, row = to_px(lat, lng)
        tp = terrace_point(col, row, bmask, street)
        if tp is None:
            continue
        tc, tr = tp
        out.append({
            "id": f"{e['type'][0]}{e['id']}",
            "name": t["name"],
            "kind": KIND[t["amenity"]],
            "amenity": t["amenity"],
            "lat": round(lat, 6), "lng": round(lng, 6),
            "tlat": round(N - (tr + 0.5) * CELL / M_PER_DEG_LAT, 6),
            "tlng": round(W + (tc + 0.5) * CELL / M_PER_DEG_LNG, 6),
            "terrace": t.get("outdoor_seating") not in (None, "no"),
            "hours": t.get("opening_hours"),
            "web": t.get("website") or t.get("contact:website"),
            "street": " ".join(x for x in (t.get("addr:street"), t.get("addr:housenumber")) if x) or None,
        })
    out.sort(key=lambda v: v["name"].lower())
    return out


def main():
    os.makedirs(OUT, exist_ok=True)
    print(f"grid {COLS}x{ROWS} @ {CELL} m")
    coarse = load_terrain()
    lidar = load_lidar()
    cover = lidar["cover"]
    ground = fill_holes(lidar["ground"], cover)
    # Outside the LiDAR tiles fall back to the coarse model, shifted to agree on average.
    offset = float(np.nanmedian((ground - coarse)[cover])) if cover.any() else 0.0
    terrain = np.where(cover & np.isfinite(ground), ground, coarse + offset).astype(np.float32)
    # A few mis-classified LiDAR returns sit tens of metres below the river; clip them.
    base = math.floor(float(np.percentile(terrain, 0.01))) - 1
    terrain = np.maximum(terrain, base)
    print(f"LiDAR covers {cover.mean() * 100:.0f}% of grid; terrain {terrain.min():.1f}–{terrain.max():.1f} m, base {base}")

    lidar_rel = np.where(cover & np.isfinite(lidar["bmax"]), lidar["bmax"] - terrain, np.nan)
    H = rasterize_buildings(lidar_rel)
    bmask = H > 0
    T = np.where(cover, trees_layer(lidar["vmax"], terrain, bmask), 0)
    street = rasterize_streets()

    to_units = lambda metres: np.clip(np.round(metres / UNIT), 0, 255).astype(np.uint8)
    dsm = to_units(terrain - base + H)
    trees = np.where(T > 0, to_units(terrain - base + T), 0).astype(np.uint8)
    dsm.tofile(os.path.join(OUT, "dsm.bin"))
    trees.tofile(os.path.join(OUT, "trees.bin"))
    venues = build_venues(bmask, street)
    json.dump({
        "north": N, "south": S, "west": W, "east": E, "cell": CELL, "cols": COLS, "rows": ROWS,
        "mPerDegLat": M_PER_DEG_LAT, "mPerDegLng": M_PER_DEG_LNG, "unit": UNIT, "baseElev": base,
        "area": venue_area(),
    }, open(os.path.join(OUT, "meta.json"), "w"), indent=1)
    json.dump(venues, open(os.path.join(OUT, "venues.json"), "w"), ensure_ascii=False, separators=(",", ":"))
    print(f"{len(venues)} venues, {int(bmask.sum() * CELL * CELL):,} m² buildings, {int((T > 0).sum() * CELL * CELL):,} m² tree canopy")
    print(f"max surface {dsm.max() * UNIT + base:.0f} m (cap {255 * UNIT + base:.0f} m, {(dsm == 255).mean() * 100:.2f}% of cells capped)")


if __name__ == "__main__":
    main()

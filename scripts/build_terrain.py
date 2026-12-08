"""Sample GSI DEMGM at the Viewer grid centers (requires NumPy, Pillow and Shapely)."""

from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from urllib.request import urlopen
import json

import numpy as np
from PIL import Image
from shapely import Polygon, contains_xy, make_valid


ROOT = Path(__file__).resolve().parent.parent
SOURCE = 'https://cyberjapandata.gsi.go.jp/xyz/demgm_png/8'
GRIDS = {'msm': [121.9375, 23.95, .0625, .05, 450, 463], 'gsm': [121.5, 23.5, .5, .5, 59, 49]}
MISSING = -32768


def pixels(grid):
    west, south, dx, dy, width, height = grid
    lon, lat = np.meshgrid(west + dx * np.arange(width), south + dy * np.arange(height))
    x = np.floor(65536 * (lon + 180) / 360).astype(int)
    y = np.floor(32768 * (1 - np.arcsinh(np.tan(np.radians(lat))) / np.pi)).astype(int)
    return lon, lat, x, y


def heights(tile):
    x, y = tile
    for attempt in range(3):
        try:
            with urlopen(f'{SOURCE}/{x}/{y}.png', timeout=12) as response:
                raw = response.read(400_000)
            image = Image.open(BytesIO(raw))
            if image.size != (256, 256):
                raise ValueError('Unexpected elevation tile size')
            rgb = np.asarray(image.convert('RGB'), dtype=np.int32)
            value = rgb[:, :, 0] * 65536 + rgb[:, :, 1] * 256 + rgb[:, :, 2]
            signed = np.where(value < 8388608, value, value - 16777216)
            return tile, np.where(value == 8388608, MISSING, np.rint(signed / 100)).astype(np.int16)
        except OSError:
            if attempt == 2:
                raise


def ocean_mask(lon, lat, rings):
    sea = np.zeros(lon.shape, dtype=bool)
    for ring in rings:
        ring = make_valid(Polygon(ring))
        left, bottom, right, top = ring.bounds
        inside = (lon >= left) & (lon <= right) & (lat >= bottom) & (lat <= top)
        sea[inside] ^= contains_xy(ring, lon[inside], lat[inside])
    return sea


def packed(values):
    flat = values.ravel()
    ends = np.r_[np.flatnonzero(flat[:-1] != flat[1:]) + 1, flat.size]
    return np.column_stack((ends, flat[ends - 1])).ravel().tolist()


def main():
    points = {model: pixels(grid) for model, grid in GRIDS.items()}
    tiles = sorted({(int(tx), int(ty)) for _, _, x, y in points.values()
                    for tx in np.unique(x // 256) for ty in np.unique(y // 256)})
    with ThreadPoolExecutor(max_workers=10) as pool:
        tiles = dict(pool.map(heights, tiles))
    rings = json.loads((ROOT / 'boundaries.json').read_bytes())['ocean']
    models = {}
    for model, (lon, lat, x, y) in points.items():
        values = np.full(x.shape, MISSING, dtype=np.int16)
        for (tx, ty), data in tiles.items():
            index = (x // 256 == tx) & (y // 256 == ty)
            values[index] = data[y[index] % 256, x[index] % 256]
        values[(values == MISSING) & ocean_mask(lon, lat, rings)] = 0
        models[model] = {'grid': GRIDS[model], 'cells': packed(values)}
        print(model, values.size, 'cells;', np.count_nonzero(values == MISSING), 'missing')
    output = {'schema': 1, 'source': 'GSI DEMGM z8; Natural Earth ocean', 'models': models}
    (ROOT / 'terrain.json').write_text(json.dumps(output, separators=(',', ':')) + '\n')


if __name__ == '__main__':
    main()

"""Build terrain with NumPy, Pillow, Shapely, pmtiles and mapbox-vector-tile."""

from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from gzip import GzipFile
from io import BytesIO
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import json
import re

from mapbox_vector_tile import decode

import numpy as np
from PIL import Image
from pmtiles.reader import Reader
from pmtiles.tile import Compression, TileType
from shapely import Polygon, contains_xy, make_valid
from shapely.geometry import shape


ROOT = Path(__file__).resolve().parent.parent
SOURCE = 'https://cyberjapandata.gsi.go.jp/xyz/demgm_png/8'
COASTAL_SOURCE = 'https://cyberjapandata.gsi.go.jp/xyz/optimal_bvmap-v1/optimal_bvmap-v1.pmtiles'
LAKE_CATALOG = 'https://web1.gsi.go.jp/kankyochiri/koshouchousa-list.html'
LAKE_SOURCE = 'https://cyberjapandata.gsi.go.jp/xyz/lakedepth_standard/14'
LAKE_MAP_LINK = re.compile(re.escape('https://maps.gsi.go.jp/#') + r'(\d+)/([\d.]+)/([\d.]+)/[^"\s]*?%7Clakedata(?:&amp;|")')
COASTAL_ZOOM = 12
TILE_LIMIT = 3_000_000
MARINE_WATER_CODES = {5100, 5101}
TERRAIN_PATH = ROOT / 'terrain.json'
BASE_SOURCE = 'GSI DEMGM z8; Natural Earth ocean'
COASTAL_TERRAIN_SOURCE = BASE_SOURCE + '; GSI optimal vector tiles z12 marine water'
TERRAIN_SOURCE = COASTAL_TERRAIN_SOURCE + '; GSI lake reference water surface z14'
GRIDS = {'msm': [121.9375, 23.95, .0625, .05, 450, 463], 'gsm': [121.5, 23.5, .5, .5, 59, 49]}
MISSING = -32768


def pixels(grid, zoom=8):
    west, south, dx, dy, width, height = grid
    lon, lat = np.meshgrid(west + dx * np.arange(width), south + dy * np.arange(height))
    resolution = 256 << zoom
    x = np.floor(resolution * (lon + 180) / 360).astype(int)
    y = np.floor(resolution / 2 * (1 - np.arcsinh(np.tan(np.radians(lat))) / np.pi)).astype(int)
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
    cells = []
    for end, value in zip(ends, flat[ends - 1]):
        cells.extend((int(end), int(value) if value == int(value) else round(float(value), 2)))
    return cells


def coastal_reader():
    archive_tag = None

    @lru_cache(maxsize=128)
    def read_range(offset, length):
        if offset < 0 or not 0 < length <= TILE_LIMIT:
            raise ValueError('Invalid GSI vector tile range')
        last = offset + length - 1
        expected = f'bytes {offset}-{last}/'
        for attempt in range(3):
            try:
                request = Request(COASTAL_SOURCE, headers={'Range': f'bytes={offset}-{last}'})
                with urlopen(request, timeout=12) as response:
                    content_range = response.headers.get('Content-Range', '')
                    data = response.read(length + 1)
                    if response.status != 206 or not content_range.startswith(expected) or len(data) != length:
                        raise ValueError('Unexpected GSI vector tile range')
                    tag = response.headers.get('ETag')
                    if archive_tag is not None and tag != archive_tag:
                        raise ValueError('GSI vector tile archive changed during the build')
                    return data, tag
            except OSError:
                if attempt == 2:
                    raise

    _, archive_tag = read_range(0, 127)
    if not archive_tag:
        raise ValueError('GSI vector tile archive has no version tag')
    reader = Reader(lambda offset, length: read_range(offset, length)[0])
    header = reader.header()
    if header['tile_type'] != TileType.MVT or header['tile_compression'] not in (Compression.NONE, Compression.GZIP):
        raise ValueError('Unexpected GSI vector tile format')
    return reader, header


def marine_tile(reader, header, tile, samples):
    data = reader.get(COASTAL_ZOOM, *tile)
    if data is None:
        return []
    if header['tile_compression'] == Compression.GZIP:
        with GzipFile(fileobj=BytesIO(data)) as compressed:
            data = compressed.read(TILE_LIMIT + 1)
    if len(data) > TILE_LIMIT:
        raise ValueError('GSI vector tile exceeds the size limit')
    layer = decode(data, default_options={'y_coord_down': True}).get('WA')
    if not layer:
        return []

    extent = layer['extent']
    x = np.array([sample[2] for sample in samples]) * extent
    y = np.array([sample[3] for sample in samples]) * extent
    sea = np.zeros(len(samples), dtype=bool)
    for feature in layer['features']:
        geometry = feature['geometry']
        if feature['properties'].get('vt_code') in MARINE_WATER_CODES and geometry['type'] in ('Polygon', 'MultiPolygon'):
            sea |= contains_xy(make_valid(shape(geometry)), x, y)
    return [sample[:2] for sample, is_sea in zip(samples, sea) if is_sea]


def fill_coastal_missing(points, elevations):
    reader, header = coastal_reader()
    tiles = {}
    count = 1 << COASTAL_ZOOM
    for model, (lon, lat, _, _) in points.items():
        missing = (elevations[model] == MISSING).reshape(lon.shape)
        missing &= (lon * 1e7 >= header['min_lon_e7']) & (lon * 1e7 <= header['max_lon_e7'])
        missing &= (lat * 1e7 >= header['min_lat_e7']) & (lat * 1e7 <= header['max_lat_e7'])
        indices = np.flatnonzero(missing)
        x = count * (lon.ravel()[indices] + 180) / 360
        y = count * (1 - np.arcsinh(np.tan(np.radians(lat.ravel()[indices]))) / np.pi) / 2
        for index, tx, ty in zip(indices, x, y):
            column, row = int(tx), int(ty)
            tiles.setdefault((column, row), []).append((model, index, tx - column, ty - row))

    counts = dict.fromkeys(GRIDS, 0)
    print(len(tiles), 'GSI vector tiles for previously missing grid centers', flush=True)
    with ThreadPoolExecutor(max_workers=10) as pool:
        for fills in pool.map(lambda item: marine_tile(reader, header, *item), sorted(tiles.items())):
            for model, index in fills:
                elevations[model][index] = 0
                counts[model] += 1
    return counts


def lake_heights(tile):
    x, y = tile
    for attempt in range(3):
        try:
            with urlopen(f'{LAKE_SOURCE}/{x}/{y}.png', timeout=12) as response:
                image = Image.open(BytesIO(response.read(400_000)))
            if image.size != (256, 256):
                raise ValueError('Unexpected lake reference tile size')
            rgba = np.asarray(image.convert('RGBA'), dtype=np.int32)
            value = rgba[:, :, 0] * 65536 + rgba[:, :, 1] * 256 + rgba[:, :, 2]
            signed = np.where(value < 8388608, value, value - 16777216)
            return np.where((rgba[:, :, 3] == 0) | (value == 8388608), np.nan, signed / 100)
        except OSError as error:
            if isinstance(error, HTTPError) and error.code == 404:
                return None
            if attempt == 2:
                raise


def apply_lake_heights(elevations):
    with urlopen(LAKE_CATALOG, timeout=15) as response:
        locations = set(LAKE_MAP_LINK.findall(response.read(2_000_000).decode()))
    if not locations:
        raise ValueError('GSI lake catalog returned no published lake views')

    tiles = {}
    for model, grid in GRIDS.items():
        lon, lat, x, y = pixels(grid, zoom=14)
        nearby = np.zeros(lon.shape, dtype=bool)
        for zoom, latitude, longitude in locations:
            latitude, longitude = float(latitude), float(longitude)
            # The catalog links show individual lakes. Search beyond each map view;
            # only pixels actually covered by the reference tile supply a height.
            margin = 8 * 360 / (1 << int(zoom))
            nearby |= (abs(lon - longitude) <= margin) & (abs(lat - latitude) <= margin)
        for index in np.flatnonzero(nearby):
            px, py = int(x.flat[index]), int(y.flat[index])
            tiles.setdefault((px // 256, py // 256), []).append((model, index, px % 256, py % 256))

    counts = dict.fromkeys(GRIDS, 0)
    print(len(tiles), 'lake reference tiles near GSI catalog locations', flush=True)
    with ThreadPoolExecutor(max_workers=10) as pool:
        for samples, data in zip(tiles.values(), pool.map(lake_heights, tiles)):
            if data is None:
                continue
            for model, index, x, y in samples:
                value = data[y, x]
                if np.isfinite(value):
                    elevations[model][index] = value
                    counts[model] += 1
    return counts


def existing_elevations():
    existing = json.loads(TERRAIN_PATH.read_bytes())
    if existing.get('schema') != 1 or existing.get('source') not in (BASE_SOURCE, COASTAL_TERRAIN_SOURCE, TERRAIN_SOURCE):
        raise ValueError('Unexpected existing terrain file')
    elevations = {}
    for model, grid in GRIDS.items():
        item = existing['models'][model]
        if item['grid'] != grid or len(item['cells']) % 2:
            raise ValueError('Unexpected existing terrain grid')
        ends = np.array(item['cells'][::2])
        values = np.array(item['cells'][1::2])
        lengths = np.diff(ends, prepend=0)
        if (not len(ends) or ends[-1] != grid[4] * grid[5] or np.any(lengths <= 0)
                or not np.all(np.isfinite(values))
                or np.any((values != MISSING) & ((values < -500) | (values > 9000)))):
            raise ValueError('Invalid existing terrain values')
        elevations[model] = np.repeat(values.astype(float), lengths)
    return elevations


def sample_elevations(points):
    tiles = sorted({(int(tx), int(ty)) for _, _, x, y in points.values()
                    for tx in np.unique(x // 256) for ty in np.unique(y // 256)})
    with ThreadPoolExecutor(max_workers=10) as pool:
        tiles = dict(pool.map(heights, tiles))
    rings = json.loads((ROOT / 'boundaries.json').read_bytes())['ocean']
    elevations = {}
    for model, (lon, lat, x, y) in points.items():
        values = np.full(x.shape, MISSING, dtype=np.int16)
        for (tx, ty), data in tiles.items():
            index = (x // 256 == tx) & (y // 256 == ty)
            values[index] = data[y[index] % 256, x[index] % 256]
        values[(values == MISSING) & ocean_mask(lon, lat, rings)] = 0
        elevations[model] = values.ravel().astype(float)
    return elevations


def main():
    parser = ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--lake-only', action='store_true', help='Apply lake water surfaces to existing terrain')
    mode.add_argument('--fill-existing', action='store_true', help='Keep existing heights and fill verified marine gaps')
    parser.add_argument('--output', type=Path, default=TERRAIN_PATH)
    args = parser.parse_args()
    points = {model: pixels(grid) for model, grid in GRIDS.items()}
    elevations = existing_elevations() if args.fill_existing or args.lake_only else sample_elevations(points)
    filled = dict.fromkeys(GRIDS, 0) if args.lake_only else fill_coastal_missing(points, elevations)
    lakes = apply_lake_heights(elevations)
    models = {}
    for model, values in elevations.items():
        models[model] = {'grid': GRIDS[model], 'cells': packed(values)}
        print(model, values.size, 'cells;', filled[model], 'marine gaps filled;', lakes[model], 'lake cell heights applied;',
              np.count_nonzero(values == MISSING), 'missing')
    output = {'schema': 1, 'source': TERRAIN_SOURCE, 'models': models}
    args.output.write_text(json.dumps(output, separators=(',', ':')) + '\n')


if __name__ == '__main__':
    main()

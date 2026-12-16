"""Choose the nearest-point forecast cells covering Japan, including small islands."""

from functools import lru_cache
from itertools import accumulate
import json
from math import ceil, floor, isfinite
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def point_cells(grid):
    """Return unique indices in the south-to-north order used by layers.cellIndex."""
    return list(_indices(*grid))


@lru_cache(maxsize=8)
def _indices(west, south, dx, dy, width, height):
    if (not all(map(isfinite, (west, south, dx, dy))) or dx <= 0 or dy <= 0 or
            type(width) is not int or type(height) is not int or min(width, height) <= 0):
        raise ValueError('Invalid point grid')
    cells = set()

    def add(row, left, right):
        lo, hi = max(0, left), min(width - 1, right)
        if lo <= hi and 0 <= row < height:
            cells.update(range(row * width + lo, row * width + hi + 1))

    def trace(coords, fill=False):
        # Cell centers are integers. Mark each touched cell, including when a
        # whole island fits between adjacent grid centers. Never close tile edges.
        crossings = {}
        points = (((lon - west) / dx, (lat - south) / dy) for lon, lat in coords)
        x, y = next(points)
        for u, v in points:
            (x0, y0), (x1, y1) = ((x, y), (u, v)) if y <= v else ((u, v), (x, y))
            x, y = u, v
            first, last = floor(y0 + .5), floor(y1 + .5)
            if first == last:
                add(first, floor(min(x0, x1) + .5), floor(max(x0, x1) + .5))
            else:
                slope = (x1 - x0) / (y1 - y0)
                for row in range(max(0, first), min(height, last + 1)):
                    a = x0 + slope * (max(y0, row - .5) - y0)
                    b = x0 + slope * (min(y1, row + .5) - y0)
                    add(row, floor(min(a, b) + .5), floor(max(a, b) + .5))
            # Half-open intervals count a shared vertex only once.
            if fill:
                for row in range(max(0, ceil(y0)), min(height, ceil(y1))):
                    edge = x0 + (row - y0) * (x1 - x0) / (y1 - y0)
                    crossings.setdefault(row, []).append(edge)
        for row, edges in crossings.items():
            edges.sort()
            if len(edges) % 2:
                raise ValueError('Unclosed Japanese prefecture polygon')
            for left, right in zip(edges[::2], edges[1::2]):
                add(row, ceil(left), floor(right))

    areas = json.loads((ROOT / 'section-geography.json').read_bytes())['areas']
    prefectures = [rings for code, _, _, rings in areas if code == 'JP']
    if len(prefectures) != 47:
        raise ValueError('Missing Japanese prefectures')
    for rings in prefectures:
        for ring in rings:
            trace(ring, fill=True)

    # The detailed linework also includes islands absent from the area polygons.
    coast = json.loads((ROOT / '3d-japan-coast.json').read_bytes())
    scale = coast['coordinate_scale']
    for line in coast['lines']:
        trace(zip((x / scale for x in accumulate(line[::2])),
                  (y / scale for y in accumulate(line[1::2]))))
    return tuple(sorted(cells))

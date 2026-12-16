"""Reindex existing native Japan grids by cell for short, independent range reads."""
from base64 import b64decode
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import zlib

from forecast import (MISSING, MODELS, UPPER, bundle_name, grid_window, instant,
                      validate_bundle, UPPER_FIELDS)
from point_cells import point_cells

SURFACE = ('pressure', 'temperature', 'humidity', 'u', 'v', 'rain', 'weather', 'precipitation_phase')
AIR = ('upper_temperature', 'upper_humidity', 'u', 'v', 'height', 'omega')
LIM = 90_000_000
STEP = 16


def grid_for(key, upper):
    from package_pages import GLOBAL_GRIDS
    return grid_window(key, upper)[0] if key in MODELS else GLOBAL_GRIDS[key][upper]


def levels_for(key):
    return list(UPPER['msm' if key in ('msm', 'gfs') else 'gsm'][3])


def ground_rows(directory, key, model, ends, cells):
    import numpy as np
    from package_pages import prepared_values, validate_prepared_frame
    grid = grid_for(key, False)
    width, height = grid[4:]
    terrain = subprocess.check_output(['node', 'scripts/point-elevation.mjs', key], timeout=65)
    elevation = np.frombuffer(terrain, '<f4').reshape(width * height)[cells]
    n = len(ends)
    result = np.full((len(cells), n * 10 + 2), MISSING, '<i2')
    result[:, -2:] = elevation[:, None].view('<i2')
    snow = result[:, n * 8:-2].view('<f4')
    snow[:] = MISSING
    for i, end in enumerate(ends):
        frame = model['frames'][end]
        ref = frame['surface']
        if not re.fullmatch('[0-9a-f]{64}', ref['sha']):
            raise ValueError('Invalid ground asset')
        raw = (directory / ('prepared-' + ref['sha'] + '.bin')).read_bytes()
        validate_prepared_frame(raw, key, model['run'], end, 'surface', 'upper' in frame)
        header, body = zlib.decompress(raw).split(b'\n', 1)
        data = prepared_values(body, json.loads(header)['names'], width, height)
        for col, name in enumerate(SURFACE):
            if name in data:
                result[:, col*n+i] = data[name][cells]
        if 'snow_upper' in data:
            snow[:, i] = data['snow_upper'][cells]
    return result


def jma_rows(directory, key, source, cells):
    import numpy as np
    levels = levels_for(key)
    n = len(source['frames'])
    width, height = source['grid'][4:]
    out = np.full((len(cells), len(levels), len(AIR), n), MISSING, '<i2')
    for i, level in enumerate(levels):
        name = bundle_name(source['levels'][str(level)], upper=True)
        raw = (directory / name).read_bytes()
        validate_bundle(raw, key, source, level)
        for field, encoded in json.loads(raw)['fields'].items():
            d = np.frombuffer(zlib.decompress(b64decode(encoded)), '<i2').reshape(n, height, width)
            values = np.cumsum(d, axis=-1, dtype='<i2').reshape(n, -1)
            out[:, i, AIR.index(field), :] = values[:, cells].T
    return out.reshape(len(cells), -1)


def ec_rows(directory, source, cells):
    import numpy as np
    from omfiles import OmFileReader
    from ifs_upper import expected_assets, validate_series, SHAPE
    run, times, _ = expected_assets(source)
    levels = levels_for('ecmwf')
    n = len(times)
    out = np.empty((len(cells), len(levels), len(AIR), n), '<i2')
    for i, level in enumerate(levels):
        for j, field in enumerate(AIR):
            var, low, high, scale = UPPER_FIELDS[field]
            path = directory / source['files'][f'{var}_{level}hPa']
            validate_series(path, run, times)
            with OmFileReader(str(path)) as reader:
                data = reader.read_array(tuple(slice(0, s) for s in (*SHAPE, n)))
            # Match the browser's Math.round, including negative half units.
            values = data.reshape(-1, n)[cells].astype('float64')
            if field == 'height':
                values *= 9.80665
            out[:, i, j] = np.where((values >= low) & (values <= high), np.floor(values*scale + .5), MISSING)
    return out.reshape(len(cells), -1)


def encode(rows, cells, hours, grid, levels):
    import numpy as np
    chunks = []
    parts = []
    for start in range(0, len(cells), STEP):
        # Keep each range independently verifiable and independently decodable.
        view = np.ascontiguousarray(rows[start:start+STEP], dtype='<i2').view('u1').reshape(-1, 2)
        compressed = zlib.compress(view.T.tobytes(), 3)
        parts.append([len(compressed), sha256(compressed).hexdigest()])
        chunks.append(compressed)
    payload = b''.join(chunks)
    if not 0 < len(payload) < LIM:
        raise ValueError('Point archive too large')
    return dict(cells=cells, grid=grid, levels=levels, hours=hours, parts=parts,
                sha=sha256(payload).hexdigest()), payload


def unpack(part, payload):
    import numpy as np
    levels, hours, cells = (part[k] for k in ('levels', 'hours', 'cells'))
    stride = len(hours)*len(levels)*len(AIR) if levels else len(hours)*10+2
    if (len(part['parts']) != (len(cells)+STEP-1)//STEP or not 0 < len(payload) < LIM
            or sha256(payload).hexdigest() != part['sha']):
        raise ValueError('Point archive mismatch')
    rows = np.empty((len(cells), stride), '<i2')
    pos = 0
    for i, (size, digest) in enumerate(part['parts']):
        piece = payload[pos:pos+size]
        pos += size
        target = rows[i*STEP:(i+1)*STEP]
        if type(size) is not int or not 0 < size <= target.nbytes+1024 or sha256(piece).hexdigest() != digest:
            raise ValueError('Unexpected point block')
        z = zlib.decompressobj()
        raw = z.decompress(piece, target.nbytes+1)
        if len(raw) != target.nbytes or not z.eof or z.unused_data or z.unconsumed_tail:
            raise ValueError('Invalid point block stream')
        target.view('u1').reshape(-1, 2)[:] = np.frombuffer(raw, 'u1').reshape(2, -1).T
    if pos != len(payload):
        raise ValueError('Unexpected point file length')
    return rows


def verify_part(key, domain, part, data, allowed):
    import numpy as np
    upper = domain == 'upper'
    grid = grid_for(key, upper)
    levels = levels_for(key) if upper else []
    if (set(part) != {'cells', 'grid', 'levels', 'hours', 'parts', 'sha'} or part['grid'] != grid
            or part['levels'] != levels or part['cells'] != point_cells(grid)
            or not part['hours'] or part['hours'] != sorted(set(part['hours']))
            or not all(type(h) is int and h in allowed for h in part['hours'])):
        raise ValueError('Invalid point geometry or times')
    rows = unpack(part, data)
    n = len(part['hours'])
    if upper:
        values = rows.reshape(len(rows), len(levels), len(AIR), n).transpose(2, 0, 1, 3)
        bounds = [(-1200,750), (0,1000), (-2000,2000), (-2000,2000), (-2000,25000), (-30000,30000)]
    else:
        values = rows[:, :8*n].reshape(len(rows), 8, n).transpose(1, 0, 2)
        bounds = [(7500,11500), (-1000,750), (0,1000), (-1600,1600), (-1600,1600), (0,10000), (1,9), (0,6)]
        snow = rows[:, 8*n:-2].view('<f4')
        elevation = rows[:, -2:].view('<f4')
        if (not ((snow == MISSING) | (snow == -32767) | ((snow >= 0) & (snow <= 17400))).all()
                or not ((elevation >= -1500) & (elevation <= 9000)).all()):
            raise ValueError('Invalid snow or elevation')
    for values_i, (low, high) in zip(values, bounds):
        if not ((values_i == MISSING) | ((values_i >= low) & (values_i <= high))).all():
            raise ValueError('Invalid point field')
    return rows


def filename(part):
    if not re.fullmatch('[0-9a-f]{64}', part['sha']):
        raise ValueError('Invalid point hash')
    return 'columns-' + part['sha'] + '.bin'


def available(key, model, upper):
    from package_pages import prepared_times
    run = instant(model['run'])
    axis = prepared_times(key, run) if upper else model['times']
    hours = {}
    for end in axis:
        hour = int((instant(end)-run).total_seconds() / 3600)
        if upper:
            if hour % (6 if key == 'gsm' or (key == 'ecmwf' and hour > 144) else 3):
                continue
        elif end not in model['frames']:
            continue
        hours[hour] = end
    return hours


def point_assets(directory, key, model, ifs_run):
    from package_pages import prepared_json
    name = f'columns-{key}.json'
    path = directory / name
    if not path.is_file() or path.is_symlink() or path.stat().st_size > 900_000:
        raise ValueError('Invalid column metadata')
    assets = {name: path.read_bytes()}
    index = prepared_json(assets[name])
    if (set(index) != {'version', 'key', 'run', 'snow', 'surface'} | ({'upper'} if 'upper' in index else set())
            or index['key'] != key or index['run'] != model['run'] or type(index['snow']) is not bool
            or index['snow'] != all('upper' in f for f in model['frames'].values())
            or 'upper' in index and key == 'ecmwf' and index['run'] != ifs_run):
        raise ValueError('Wrong point initialization')
    for domain in ('surface', 'upper'):
        part = index.get(domain)
        if not part:
            continue
        file = filename(part)
        path = directory / file
        if not path.is_file() or path.is_symlink() or path.stat().st_size > LIM:
            raise ValueError('Missing point data')
        data = path.read_bytes()
        allowed = available(key, model, domain == 'upper')
        if domain == 'surface' and part['hours'] != list(allowed):
            raise ValueError('Invalid point surface hours')
        verify_part(key, domain, part, data, allowed)
        assets[file] = data
    return assets


def gfs_rows(directory, run, cells, wanted, prior, phase):
    """An advancing run only needs the newly arrived native three-hour columns."""
    import numpy as np
    from tempfile import TemporaryDirectory
    count = len(levels_for('gfs')) * len(AIR)
    pieces = {}
    if prior:
        meta, rows = prior
        hours = meta['hours']
        data = rows.reshape(len(cells), count, len(hours))
        pieces.update({h: data[:, :, i] for i, h in enumerate(hours)})
    missing = sorted(set(wanted) - pieces.keys())
    if phase == 'first':
        missing = missing[:4]
    if missing:
        with TemporaryDirectory(dir=directory.parent) as temp:
            command = ['node', 'scripts/prepare-gfs-columns.mjs', temp, run, ','.join(map(str, missing))]
            try:
                subprocess.run(command, timeout=65 if phase == 'first' else 1200, check=False)
            except subprocess.TimeoutExpired:
                print('Using only completed GFS columns')
            for hour in missing:
                path = Path(temp) / f'gfs-{hour}.bin'
                if path.is_file():
                    data = np.fromfile(path, '<i2').reshape(count, 93*113)
                    pieces[hour] = data[:, cells].T
    if not pieces:
        return None, []
    hours = sorted(pieces)
    return np.stack([pieces[h] for h in hours], axis=-1).reshape(len(cells), -1), hours


def start_gfs(directory, model, phase, previous):
    # Overlap the largest set of source reads with map production. Fetch
    # only the new leads of this initialization, including four in wave one.
    grid = grid_for('gfs', True)
    axis = available('gfs', model, True)
    wanted = [h for h in axis if axis[h] <= model['times'][-1]]
    cached = json.loads(previous('columns-gfs.json', 900_000) or '{}')
    prior = None
    if cached.get('run') == model['run'] and 'upper' in cached:
        part = cached['upper']
        payload = previous(filename(part), LIM)
        if payload:
            prior = (part, verify_part('gfs', 'upper', part, payload, axis))
            if part['hours'] == wanted:
                return model['run'], part, payload
    cells = point_cells(grid)
    rows, hours = gfs_rows(directory, model['run'], cells, wanted, prior, phase)
    if rows is not None:
        return model['run'], *encode(rows, cells, hours, grid, levels_for('gfs'))


def prepare_points(directory, key, payload, phase, previous, gfs=None):
    """previous(name, limit) returns verified bytes or None on a cache miss."""
    path = directory / f'prepared-{key}.json'
    if not path.exists():
        return False
    raw = path.read_bytes()
    model = json.loads(raw)['models'][key]
    run = model['run']
    snow = all('upper' in f for f in model['frames'].values())
    index = dict(version=1, key=key, run=run, snow=snow)
    name = f'columns-{key}.json'
    prior = json.loads(previous(name, 900_000) or '{}')
    if prior.get('version') != 1 or prior.get('run') != run or prior.get('key') != key:
        prior = {}
    same = prior and previous(path.name, 160_000) == raw
    ifs = json.loads((directory / 'ifs-upper.json').read_bytes()) if key == 'ecmwf' else {}
    more = False
    for domain in ('surface', 'upper'):
        upper = domain == 'upper'
        grid = grid_for(key, upper)
        cells = point_cells(grid)
        levels = levels_for(key) if upper else []
        axis = available(key, model, upper)
        hours = list(axis)
        old = prior.get(domain) if upper or same else None
        if upper and key == 'ecmwf' and ifs['run'] != run:
            continue
        if upper and key == 'gfs' and gfs and gfs[0] == run:
            _, part, data = gfs
            (directory / filename(part)).write_bytes(data)
            index[domain] = part
            more = any(h not in part['hours'] and end <= model['times'][-1] for h,end in axis.items())
            continue
        if old:
            data = previous(filename(old), LIM)
            if data:
                verify_part(key, domain, old, data, axis)
                if old['hours'] == hours:
                    (directory / filename(old)).write_bytes(data)
                    index[domain] = old
                    continue
        if not upper:
            rows = ground_rows(directory, key, model, list(axis.values()), cells)
        elif key in MODELS:
            source = next((r for r in payload['upper'][key] if r['run'] == run), None)
            if not source:
                continue
            rows = jma_rows(directory, key, source, cells)
        elif key == 'ecmwf':
            rows = ec_rows(directory, ifs, cells)
        else:
            more = True
            continue
        part, data = encode(rows, cells, hours, grid, levels)
        (directory / filename(part)).write_bytes(data)
        index[domain] = part
    (directory / name).write_text(json.dumps(index, separators=(',', ':')) + '\n')
    print('Point columns', key, run, len(index['surface']['hours']), len(index.get('upper', {}).get('hours', [])))
    return more

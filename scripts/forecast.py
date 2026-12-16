"""Fetch and verify native weather model grids over Japan."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import Request, urlopen
import argparse
import base64
from hashlib import sha256
import json
import re
import zlib


SOURCE = 'https://openmeteo.s3.amazonaws.com/data_spatial'
ARCHIVE = 'https://openmeteo.s3.amazonaws.com/data_run'
TERRAIN = 'https://openmeteo.s3.amazonaws.com/data'
PUBLISHED = 'https://bousai-wx-lab.github.io/weather-model-viewer'
BOUNDS = (122, 150, 24, 47)
MODELS = {
    'msm': ('jma_msm', 1, (22.4, 120, .05, .0625, 505, 481),
            (1, 3, 6, 9, 12, 18, 24, 30, 36, 39, 48, 60, 72, 78)),
    'gsm': ('jma_gsm', 6, (-90, -180, .5, .5, 361, 720),
            (6, 12, 18, 24, 36, 48, 60, 72, 96, 120, 132, 168, 216, 264)),
}
GSM_LEVELS = (1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150, 100)
UPPER = {
    'msm': ('jma_msm_upper_level', 3, (22.4, 120, .1, .125, 253, 241),
            tuple(sorted((*GSM_LEVELS, 975, 950, 900, 800), reverse=True))),
    'gsm': ('jma_gsm', 6, MODELS['gsm'][2], GSM_LEVELS),
}
JSON_LIMIT = 12_000_000
HISTORY_LIMIT = 2
BUNDLE_LIMIT = 12_000_000
SURFACE_BUNDLE_LIMIT = 24_000_000
BUNDLE_REVISION = 3
MISSING = -32768
STANDARD_GRAVITY = 9.80665
BASE_SURFACE_FIELDS = {
    'temperature': ('temperature_2m', -100, 75, 10),
    'humidity': ('relative_humidity_2m', 0, 100, 10),
    'pressure': ('pressure_msl', 750, 1150, 10),
    'u': ('wind_u_component_10m', -160, 160, 10),
    'v': ('wind_v_component_10m', -160, 160, 10),
    'snow': (None, 0, 700, 10),
}
CLOUD_FIELDS = {
    'cloud_total': ('cloud_cover', 0, 100, 1),
    'cloud_high': ('cloud_cover_high', 0, 100, 1),
    'cloud_mid': ('cloud_cover_mid', 0, 100, 1),
    'cloud_low': ('cloud_cover_low', 0, 100, 1),
}
UPPER_FIELDS = {
    'height': ('geopotential_height', -2000, 25000, 1),
    'upper_temperature': ('temperature', -120, 75, 10),
    'u': ('wind_u_component', -200, 200, 10),
    'v': ('wind_v_component', -200, 200, 10),
    'omega': ('vertical_velocity', -300, 300, 100),
    'upper_humidity': ('relative_humidity', 0, 100, 10),
}


def surface_fields(key, revision=BUNDLE_REVISION):
    fields = BASE_SURFACE_FIELDS.copy()
    if revision == 1:
        del fields['humidity']
    if revision >= 3:
        fields.update(CLOUD_FIELDS)
        if key == 'msm':
            fields['shortwave'] = ('shortwave_radiation', 0, 1600, 1)
    return fields


def upper_fields(level):
    return {name: spec for name, spec in UPPER_FIELDS.items() if name != 'upper_humidity' or level >= 300}


def get(url, limit):
    request = Request(url, headers={'Cache-Control': 'no-cache', 'User-Agent': 'WeatherModelViewer/1'})
    with urlopen(request, timeout=25) as response:
        if response.geturl() != url:
            raise ValueError('Unexpected upstream redirect')
        data = response.read(limit + 1)
    if not 0 < len(data) <= limit:
        raise ValueError('Invalid upstream file size')
    return data


def instant(text):
    if not isinstance(text, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z', text):
        raise ValueError('Invalid UTC timestamp')
    return datetime.fromisoformat(text)


def stamp(value):
    return value.strftime('%Y-%m-%dT%H:%MZ')


def grid_window(key, upper=False):
    south, west, dy, dx, height, width = (UPPER if upper else MODELS)[key][2]
    west_index = next(i for i in range(width) if west + i * dx >= BOUNDS[0] - dx)
    east_index = max(i for i in range(width) if west + i * dx <= BOUNDS[1] + dx) + 1
    south_index = next(i for i in range(height) if south + i * dy >= BOUNDS[2] - dy)
    north_index = max(i for i in range(height) if south + i * dy <= BOUNDS[3] + dy) + 1
    grid = [round(west + west_index * dx, 5), round(south + south_index * dy, 5), dx, dy,
            east_index - west_index, north_index - south_index]
    return grid, slice(south_index, north_index), slice(west_index, east_index)


def validate_model(key, model):
    if not isinstance(model, dict) or set(model) - {'layers', 'rain_series', 'pw_series'} != {'run', 'interval', 'grid', 'frames'}:
        raise ValueError('Invalid model metadata')
    if 'layers' in model:
        bundle_name(model['layers'])
    for kind in ('rain', 'pw'):
        if f'{kind}_series' in model:
            bundle_name(model[f'{kind}_series'], series=kind)
    run = instant(model['run'])
    if run.minute or run.second or run.hour % (3 if key == 'msm' else 6):
        raise ValueError('Invalid initialization cycle')
    _, interval, _, steps = MODELS[key]
    if model['interval'] != interval or model['grid'] != grid_window(key)[0]:
        raise ValueError('Invalid model grid or interval')
    frames = model['frames']
    if not isinstance(frames, list) or not 1 <= len(frames) <= len(steps):
        raise ValueError('Unexpected number of frames')
    _, _, _, _, width, height = model['grid']
    previous = 0
    for frame in frames:
        if not isinstance(frame, dict) or set(frame) != {'end', 'cells'}:
            raise ValueError('Invalid forecast frame')
        elapsed = (instant(frame['end']) - run).total_seconds() / 3600
        if elapsed not in steps or elapsed <= previous:
            raise ValueError('Invalid forecast horizon')
        previous = elapsed
        cells = frame['cells']
        if not isinstance(cells, list) or not cells or len(cells) % 2 or len(cells) > 2 * width * height:
            raise ValueError('Invalid run-length encoding')
        if any(type(count) is not int or count < 1 for count in cells[::2]) or sum(cells[::2]) != width * height:
            raise ValueError('Wrong number of forecast cells')
        if any(type(value) is not int or not -1 <= value <= 10000 for value in cells[1::2]):
            raise ValueError('Invalid precipitation value')
        if all(value == -1 for value in cells[1::2]):
            raise ValueError('Forecast has no usable cells')


def upper_hours(key, run):
    long_run = run.hour in (0, 12)
    last = (78 if long_run else 39) if key == 'msm' else (264 if long_run else 132)
    return range(0, last + 1, UPPER[key][1])


def validate_upper(key, model):
    if not isinstance(model, dict) or set(model) != {'run', 'interval', 'grid', 'frames', 'levels'}:
        raise ValueError('Invalid upper-air metadata')
    _, interval, _, levels = UPPER[key]
    run = instant(model['run'])
    if run.minute or run.second or run.hour % interval:
        raise ValueError('Invalid upper-air initialization')
    if model['interval'] != interval or model['grid'] != grid_window(key, upper=True)[0]:
        raise ValueError('Invalid upper-air grid')
    if (not isinstance(model['levels'], dict) or set(model['levels']) != set(map(str, levels))):
        raise ValueError('Incomplete upper-air levels')
    expected_frames = [{'end': stamp(run + timedelta(hours=hour))} for hour in upper_hours(key, run)]
    if model['frames'] != expected_frames:
        raise ValueError('Incomplete or unexpected upper-air forecast times')
    for ref in model['levels'].values():
        bundle_name(ref, upper=True)


def validate_payload(data, *, require_msm_pairs=False, only=None):
    if not isinstance(data, dict) or type(data.get('schema')) is not int:
        raise ValueError('Invalid forecast release')
    schema = data['schema']
    fields = {
        1: {'schema', 'models'},
        2: {'schema', 'models', 'history'},
        3: {'schema', 'models', 'history'},
        4: {'schema', 'models', 'history', 'upper'},
    }
    if schema not in fields or set(data) != fields[schema]:
        raise ValueError('Invalid forecast release')
    if only is not None and (only not in MODELS or schema != 4):
        raise ValueError('Unexpected model site')
    expected = set(MODELS) if only is None else {only}
    if not isinstance(data['models'], dict) or set(data['models']) != expected:
        raise ValueError('Incomplete forecast release')
    for key, model in data['models'].items():
        validate_model(key, model)
        if ('layers' in model) != (schema >= 3):
            raise ValueError('Unexpected model layer reference')
    if schema == 1:
        return
    history = data['history']
    if not isinstance(history, dict) or set(history) != expected:
        raise ValueError('Incomplete forecast history')
    for key, runs in history.items():
        if not isinstance(runs, list) or len(runs) > HISTORY_LIMIT:
            raise ValueError('Invalid forecast history length')
        previous = instant(data['models'][key]['run'])
        for model in runs:
            validate_model(key, model)
            if ('layers' in model) != (schema >= 3):
                raise ValueError('Unexpected historical layer reference')
            run = instant(model['run'])
            if run >= previous:
                raise ValueError('Forecast history is duplicated or out of order')
            previous = run
    if schema == 4:
        if not isinstance(data['upper'], dict) or set(data['upper']) != expected:
            raise ValueError('Invalid upper-air release')
        for key, runs in data['upper'].items():
            if not isinstance(runs, list) or len(runs) > HISTORY_LIMIT + 1:
                raise ValueError('Invalid upper-air history length')
            for model in runs:
                validate_upper(key, model)
            times = [instant(model['run']) for model in runs]
            if times != sorted(set(times), reverse=True):
                raise ValueError('Upper-air history is duplicated or out of order')
        if require_msm_pairs and 'msm' in expected:
            msm_surface = [data['models']['msm'], *history['msm']]
            if [model['run'] for model in msm_surface] != [model['run'] for model in data['upper']['msm']]:
                raise ValueError('MSM Surface and Upper must have the same initialization cycles')


def bundle_limit(layer):
    return BUNDLE_LIMIT if isinstance(layer, int) else SURFACE_BUNDLE_LIMIT


def bundle_name(record, upper=False, series=None):
    if (not isinstance(record, dict) or set(record) - {'revision'} != {'sha256', 'bytes'}
            or ('revision' in record and
                (upper or series or type(record['revision']) is not int or not 2 <= record['revision'] <= BUNDLE_REVISION))
            or type(record['bytes']) is not int
            or not 0 < record['bytes'] <= (BUNDLE_LIMIT if upper else SURFACE_BUNDLE_LIMIT)
            or not isinstance(record['sha256'], str) or not re.fullmatch(r'[a-f0-9]{64}', record['sha256'])):
        raise ValueError('Invalid forecast layer reference')
    prefix = f'{series}-series-' if series else 'upper-' if upper else 'layers-'
    return prefix + record['sha256'] + '.json'


def bundle_references(payload):
    for key, latest in payload['models'].items():
        for model in [latest, *payload.get('history', {}).get(key, [])]:
            if 'layers' in model:
                yield key, model, None, bundle_name(model['layers'])
            for kind in ('rain', 'pw'):
                if (record := model.get(f'{kind}_series')) is not None:
                    yield key, model, kind, bundle_name(record, series=kind)
    for key, runs in payload.get('upper', {}).items():
        for model in runs:
            for level, ref in model['levels'].items():
                yield key, model, int(level), bundle_name(ref, upper=True)


def validate_bundle(raw, key, model, layer=None):
    if layer == 'rain':
        return validate_rain_series(raw, key, model)
    if layer == 'pw':
        return validate_pw_series(raw, key, model)
    record = model['levels'][str(layer)] if layer is not None else model['layers']
    if len(raw) != record['bytes'] or sha256(raw).hexdigest() != record['sha256']:
        raise ValueError('Forecast layer fingerprint mismatch')
    bundle = json.loads(raw)
    keys = {'schema', 'model', 'run', 'ends', 'fields'}
    schema = 1
    if layer is not None:
        keys.add('level')
        fields = set(upper_fields(layer))
        schema = 2
    else:
        fields = set(surface_fields(key, record.get('revision', 1)))
    if (set(bundle) != keys or bundle.get('level') != layer
            or bundle['schema'] != schema or bundle['model'] != key or bundle['run'] != model['run']
            or bundle['ends'] != [frame['end'] for frame in model['frames']]
            or set(bundle['fields']) != fields):
        raise ValueError('Forecast layers do not match the forecast release')
    size = model['grid'][4] * model['grid'][5] * len(model['frames']) * 2
    for field in bundle['fields'].values():
        validate_encoded_grid(field, size)


def validate_encoded_grid(field, size):
    compressed = base64.b64decode(field, validate=True)
    decoder = zlib.decompressobj()
    expanded = decoder.decompress(compressed, max_length=size + 1)
    if len(expanded) != size or not decoder.eof or decoder.unused_data:
        raise ValueError('Forecast layer has an invalid grid length')


def validate_rain_series(raw, key, model):
    record = model['rain_series']
    if len(raw) != record['bytes'] or sha256(raw).hexdigest() != record['sha256']:
        raise ValueError('Rain series fingerprint mismatch')
    bundle = json.loads(raw)
    if (set(bundle) != {'schema', 'model', 'run', 'ends', 'rain'} or
            bundle['schema'] != 1 or bundle['model'] != key or bundle['run'] != model['run']):
        raise ValueError('Rain series does not match the forecast run')
    ends = bundle['ends']
    interval = model['interval']
    run = instant(model['run'])
    if (not isinstance(ends, list) or not ends or len(ends) * interval > max(MODELS[key][3]) or
            any(end != stamp(run + timedelta(hours=interval * i)) for i, end in enumerate(ends, 1)) or
            not {frame['end'] for frame in model['frames']} <= set(ends)):
        raise ValueError('Rain series has missing or invalid accumulation windows')
    validate_encoded_grid(bundle['rain'], model['grid'][4] * model['grid'][5] * len(ends) * 2)


def validate_pw_series(raw, key, model):
    record = model['pw_series']
    if len(raw) != record['bytes'] or sha256(raw).hexdigest() != record['sha256']:
        raise ValueError('Precipitable water fingerprint mismatch')
    bundle = json.loads(raw)
    grid = grid_window(key, upper=True)[0]
    if (set(bundle) != {'schema', 'model', 'run', 'grid', 'ends', 'pw'} or
            bundle['schema'] != 1 or bundle['model'] != key or bundle['run'] != model['run']
            or bundle['grid'] != grid):
        raise ValueError('Precipitable water does not match the forecast run')
    ends = bundle['ends']
    if (not isinstance(ends, list) or not ends or ends != sorted(set(ends)) or
            not set(ends) <= {frame['end'] for frame in model['frames']}):
        raise ValueError('Precipitable water has invalid forecast times')
    validate_encoded_grid(bundle['pw'], grid[4] * grid[5] * len(ends) * 2)


def download_rain_series(key, model, workspace):
    import numpy as np
    from omfiles import OmFileReader

    run = instant(model['run'])
    domain, _, (south, west, dy, dx, height, width), _ = MODELS[key]
    _, ys, xs = grid_window(key)
    path = workspace / f'rain-{key}-{run:%Y%m%d%H}.om'
    url = f'{ARCHIVE}/{domain}/{run:%Y/%m/%d/%H%MZ}/precipitation.om'
    path.write_bytes(get(url, 24_000_000))
    try:
        with OmFileReader(str(path)) as source:
            def child(name):
                return source.get_child_by_name(name)
            expected = (south, west, south + dy * (height - 1), west + dx * (width - 1))
            bounds = re.search(r'BBOX\[([^\]]+)\]', child('crs_wkt').read_scalar())
            if (source.shape[:2] != (height, width) or child('coordinates').read_scalar() != 'lat lon time'
                    or child('unit').read_scalar() != 'mm'
                    or child('forecast_reference_time').read_scalar() != int(run.timestamp())
                    or not bounds or not np.allclose([float(v) for v in bounds[1].split(',')], expected)):
                raise ValueError('Rain series metadata mismatch')
            count = source.shape[2]
            if not 1 <= count <= max(MODELS[key][3]) // model['interval']:
                raise ValueError('Invalid rain series horizon')
            times = child('time').read_array((slice(0, count),))
            if len(times) != count:
                raise ValueError('Rain series time count mismatch')
            ends = [stamp(datetime.fromtimestamp(int(time), timezone.utc)) for time in times]
            data = np.moveaxis(source.read_array((ys, xs, slice(0, count))), 2, 0)
            # Treat negative precipitation as missing, as in the single-window viewer.
            encoded = b''.join(row_deltas(quantize(np.where(frame >= 0, frame, np.nan), 0, 1000, 10)) for frame in data)
        raw = (json.dumps({'schema': 1, 'model': key, 'run': model['run'], 'ends': ends,
                           'rain': base64.b64encode(zlib.compress(encoded, level=4)).decode('ascii')},
                          separators=(',', ':')) + '\n').encode()
        updated = dict(model, rain_series={'bytes': len(raw), 'sha256': sha256(raw).hexdigest()})
        name = bundle_name(updated['rain_series'], series='rain')
        validate_rain_series(raw, key, updated)
        (workspace / name).write_bytes(raw)
        return updated
    finally:
        path.unlink()


def refresh_rain_series(key, model, workspace):
    if 'rain_series' in model:
        return model
    try:
        return download_rain_series(key, model, workspace)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        print(f'{key.upper()} continuous precipitation not ready ({type(error).__name__})')
        return model


def precise_grids(path, model, positions, fields):
    import numpy as np

    bundle = json.loads(path.read_bytes())
    width, height = model['grid'][4:]
    for field in fields:
        encoded = bundle['fields'][field]
        packed = np.frombuffer(zlib.decompress(base64.b64decode(encoded)), dtype='<i2')
        rows = packed.reshape(-1, height, width)[positions]
        values = np.cumsum(rows, axis=-1, dtype=np.int16)
        yield np.where(values == MISSING, np.nan, values / 10)


def model_elevation(key, workspace):
    from omfiles import OmFileReader

    domain, _, (_, _, _, _, height, width), _ = MODELS[key]
    path = workspace / f'{domain}-elevation.om'
    _, ys, xs = grid_window(key)
    path.write_bytes(get(f'{TERRAIN}/{domain}/static/HSURF.om', 4_000_000))
    try:
        with OmFileReader(str(path)) as source:
            if source.shape != (height, width):
                raise ValueError('Model terrain grid mismatch')
            return source.read_array((ys, xs))
    finally:
        path.unlink()


def specific_humidity(pressure, temperature, humidity):
    import numpy as np

    # Bolton's liquid-water saturation pressure. Pressure and vapor pressure share hPa.
    vapor = humidity / 100 * 6.112 * np.exp(17.67 * temperature / (temperature + 243.5))
    return np.where((vapor >= 0) & (vapor < pressure), .622 * vapor / (pressure - .378 * vapor), np.nan)


def precipitable_water(surface_pressure, surface_q, profile):
    import numpy as np

    total = np.zeros_like(surface_pressure, dtype=float)
    previous_pressure = surface_pressure
    previous_q = surface_q
    for pressure, q in profile:
        above_ground = pressure < previous_pressure
        total += np.where(above_ground, (previous_pressure - pressure) * (previous_q + q) / 2, 0)
        previous_pressure = np.where(above_ground, pressure, previous_pressure)
        previous_q = np.where(above_ground, q, previous_q)
    # Pressure differences in hPa are converted to Pa. 1 kg/m² equals 1 mm of liquid water.
    return np.where(previous_pressure == 300, total * 100 / 9.80665, np.nan)


def build_pw_series(key, surface, upper, elevation, workspace):
    import numpy as np

    upper_times = {frame['end']: i for i, frame in enumerate(upper['frames'])}
    paired = [(frame['end'], i, upper_times[frame['end']]) for i, frame in enumerate(surface['frames'])
              if frame['end'] in upper_times]
    if not paired:
        return None
    ends, ground_positions, upper_positions = zip(*paired)
    ground_ref = workspace / bundle_name(surface['layers'])
    t, rh, msl = precise_grids(ground_ref, surface, list(ground_positions), ('temperature', 'humidity', 'pressure'))
    ground_west, ground_south, ground_dx, ground_dy, ground_width, ground_height = surface['grid']
    west, south, dx, dy, width, height = upper['grid']
    columns = np.rint((west + np.arange(width) * dx - ground_west) / ground_dx).astype(int)
    rows = np.rint((south + np.arange(height) * dy - ground_south) / ground_dy).astype(int)
    inside = (rows[:, None] >= 0) & (rows[:, None] < ground_height) & (columns >= 0) & (columns < ground_width)
    indices = np.ix_(np.clip(rows, 0, ground_height - 1), np.clip(columns, 0, ground_width - 1))
    ts, rhs, pmsl = (values[:, indices[0], indices[1]] for values in (t, rh, msl))
    zs = elevation[indices]
    tk = ts + 273.15
    # Approximate local surface pressure from MSL pressure and model terrain.
    ps = pmsl * (tk / (tk + .0065 * zs)) ** (9.80665 / (287.05 * .0065))
    ps = np.where(inside, ps, np.nan)

    def profile():
        for pressure in sorted((int(level) for level in upper['levels'] if int(level) >= 300), reverse=True):
            ref = workspace / bundle_name(upper['levels'][str(pressure)], upper=True)
            temperature, humidity = precise_grids(ref, upper, list(upper_positions), ('upper_temperature', 'upper_humidity'))
            yield pressure, specific_humidity(pressure, temperature, humidity)

    values = precipitable_water(ps, specific_humidity(ps, ts, rhs), profile())
    encoded = b''.join(row_deltas(quantize(frame, 0, 200, 10)) for frame in values)
    raw = (json.dumps({'schema': 1, 'model': key, 'run': surface['run'], 'grid': upper['grid'],
                       'ends': ends, 'pw': base64.b64encode(zlib.compress(encoded, level=4)).decode('ascii')},
                      separators=(',', ':')) + '\n').encode()
    ref = {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}
    validate_pw_series(raw, key, dict(surface, pw_series=ref))
    path = workspace / bundle_name(ref, series='pw')
    path.write_bytes(raw)
    surface['pw_series'] = ref
    return path


def add_pw_series(payload, workspace):
    for key, current in payload['models'].items():
        upper_runs = {run['run']: run for run in payload['upper'][key]}
        pending = [model for model in [current, *payload['history'][key]]
                   if 'pw_series' not in model and model['run'] in upper_runs]
        if not pending:
            continue
        try:
            elevation = model_elevation(key, workspace)
        except (OSError, ValueError, RuntimeError) as error:
            print(f'{key.upper()} terrain for precipitable water not ready ({type(error).__name__})')
            continue
        for model in pending:
            try:
                path = build_pw_series(key, model, upper_runs[model['run']], elevation, workspace)
                if path:
                    yield path
            except (OSError, ValueError, KeyError, RuntimeError) as error:
                print(f'{key.upper()} precipitable water not ready ({type(error).__name__})')


def cap_humidity(values):
    """Limit finite relative humidity before encoding; keep missing samples missing."""
    import numpy as np
    return np.where(np.isfinite(values) & (values >= 0), np.minimum(values, 100), np.nan)


def quantize(values, low, high, scale):
    import numpy as np

    valid = np.isfinite(values)
    if not valid.any() or ((values[valid] < low) | (values[valid] > high)).any():
        raise ValueError('Invalid forecast layer values')
    return np.where(valid, np.rint(values * scale), MISSING).astype('<i2')


def row_deltas(values):
    # Longitude-wise deltas improve compression. Int16 overflow is reversed by the reader.
    values[:, 1:] = values[:, 1:] - values[:, :-1]
    return values.tobytes()


def snowfall(precipitation, temperature):
    # Retain the legacy field for existing bundle readers. The viewer now derives
    # snowfall from precipitation and temperature for both current and old runs.
    import numpy as np

    available = np.isfinite(precipitation) & (precipitation >= 0) & np.isfinite(temperature)
    return np.where(available, np.where(temperature < 0, precipitation * .7, 0), np.nan)


def source_frames(key, expected=None):
    domain, _, _, horizons = MODELS[key]
    url = (f'{SOURCE}/{domain}/latest.json' if expected is None else
           f'{ARCHIVE}/{domain}/{expected:%Y/%m/%d/%H%MZ}/meta.json')
    metadata = json.loads(get(url, 150_000))
    run = instant(metadata['reference_time'])
    if (expected is None and metadata['completed'] is not True) or (expected is not None and run != expected):
        raise ValueError('No verified forecast initialization')
    required = {'precipitation', *(source for source, *_ in surface_fields(key).values() if source)}
    if not required <= set(metadata['variables']):
        raise ValueError('Incomplete forecast variables')
    times = sorted({instant(value) for value in metadata['valid_times']})
    ends = [end for end in times if (end - run).total_seconds() / 3600 in horizons]
    if not ends:
        raise ValueError('No verified forecast horizons')
    return domain, run, ends


@contextmanager
def spatial_fields(spec, run, end, directory, ys, xs):
    import numpy as np
    from omfiles import OmFileReader

    domain, _, (south, west, dy, dx, height, width), _ = spec
    url = f'{SOURCE}/{domain}/{run:%Y/%m/%d/%H%MZ}/{end:%Y-%m-%dT%H%M}.om'
    raw = get(url, 18_000_000)
    if not raw.startswith(b'OM'):
        raise ValueError('Unexpected binary format')
    path = directory / f'{domain}-{end:%Y%m%dT%H%M}.om'
    path.write_bytes(raw)
    try:
        with OmFileReader(str(path)) as model:
            def scalar(name):
                field = model.get_child_by_name(name)
                if field is None:
                    raise ValueError('Missing forecast grid metadata')
                return field.read_scalar()

            if scalar('forecast_reference_time') != int(run.timestamp()) or scalar('valid_time') != int(end.timestamp()):
                raise ValueError('Forecast file timestamp mismatch')
            if scalar('coordinates') != 'lat lon':
                raise ValueError('Forecast coordinate order mismatch')
            bbox = re.search(r'BBOX\[([^\]]+)\]', scalar('crs_wkt'))
            if not bbox:
                raise ValueError('Missing forecast bounds')
            bounds = [float(v) for v in bbox[1].split(',')]
            expected = [south, west, south + (height - 1) * dy, west + (width - 1) * dx]
            if domain == 'jma_gsm' and bounds[3] == 180:
                expected[3] = 180
            if not np.allclose(bounds, expected):
                raise ValueError('Forecast extent mismatch')

            def read_field(name):
                field = model.get_child_by_name(name)
                if field is None or field.shape != (height, width):
                    raise ValueError('Forecast field dimensions mismatch')
                return field.read_array((ys, xs))

            yield read_field
    finally:
        path.unlink()


def encode_frame(key, domain, run, end, directory):
    import numpy as np

    _, ys, xs = grid_window(key)
    if domain != MODELS[key][0]:
        raise ValueError('Unexpected forecast domain')
    specs = surface_fields(key)
    with spatial_fields(MODELS[key], run, end, directory, ys, xs) as read_field:
        grid = read_field('precipitation')
        fields = {field: read_field(source) for field, (source, *_) in specs.items() if source}
    if np.any(np.isfinite(grid) & (grid > 1000)):
        raise ValueError('Invalid precipitation range')
    valid = np.isfinite(grid) & (grid >= 0)
    values = np.where(valid, np.rint(grid * 10), -1).astype(np.int32).ravel()
    boundaries = np.r_[0, np.flatnonzero(values[1:] != values[:-1]) + 1, len(values)]
    pairs = np.column_stack((np.diff(boundaries), values[boundaries[:-1]]))
    fields['snow'] = snowfall(grid, fields['temperature'])
    fields['humidity'] = cap_humidity(fields['humidity'])
    arrays = {field: row_deltas(quantize(fields[field], low, high, scale))
              for field, (_, low, high, scale) in specs.items()}
    return {'end': stamp(end), 'cells': pairs.ravel().tolist()}, arrays


def get_previous():
    try:
        raw = get(f'{PUBLISHED}/data/forecast.json', JSON_LIMIT)
        release = json.loads(get(f'{PUBLISHED}/release.json', 750_000))
        if release['files']['data/forecast.json'] != {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}:
            raise ValueError('Previous public release fingerprint mismatch')
        payload = json.loads(raw)
        validate_payload(payload)
        return payload, release.get('commit')
    except (ValueError, OSError, KeyError, TypeError):
        return {}, None


def download_model(key, domain, run, ends, workspace):
    with ThreadPoolExecutor(max_workers=4) as pool:
        encoded = list(pool.map(lambda end: encode_frame(key, domain, run, end, workspace), ends))
    frames = [frame for frame, _ in encoded]
    fields = {
        field: base64.b64encode(zlib.compress(b''.join(data[field] for _, data in encoded), level=4)).decode('ascii')
        for field in surface_fields(key)
    }
    model = {'run': stamp(run), 'interval': MODELS[key][1], 'grid': grid_window(key)[0], 'frames': frames}
    raw = (json.dumps({
        'schema': 1, 'model': key, 'run': model['run'], 'ends': [frame['end'] for frame in frames],
        'fields': fields,
    }, separators=(',', ':')) + '\n').encode()
    model['layers'] = {'revision': BUNDLE_REVISION, 'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}
    validate_model(key, model)
    (workspace / bundle_name(model['layers'])).write_bytes(raw)
    return model


def refresh_model(key, old, workspace, now):
    revision = old.get('layers', {}).get('revision', 1) if old else 1
    try:
        domain, run, ends = source_frames(key)
        if not timedelta(0) <= now - run <= timedelta(hours=48):
            raise ValueError('Forecast is outside the accepted freshness window')
        if old is not None and run <= instant(old['run']):
            if revision == BUNDLE_REVISION:
                return old
            if run < instant(old['run']):
                domain, run, ends = source_frames(key, instant(old['run']))
        return download_model(key, domain, run, ends, workspace)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        print(f'{key.upper()} update was not ready ({type(error).__name__})')
        if revision < 2:
            raise ValueError('No verified multivariable forecast to publish') from None
        return old


def refresh_history(key, latest, cached, workspace):
    latest_run = instant(latest['run'])
    cycle = timedelta(hours=3 if key == 'msm' else 6)
    history = {instant(model['run']): model for model in cached
               if model.get('layers', {}).get('revision', 1) >= 2 and instant(model['run']) < latest_run}
    for offset in range(1, HISTORY_LIMIT + 1):
        expected = latest_run - offset * cycle
        if history.get(expected, {}).get('layers', {}).get('revision') == BUNDLE_REVISION:
            continue
        try:
            domain, run, ends = source_frames(key, expected)
            history[run] = download_model(key, domain, run, ends, workspace)
        except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
            print(f'{key.upper()} previous cycle was not ready ({type(error).__name__})')
    return [history[run] for run in sorted(history, reverse=True)[:HISTORY_LIMIT]]


def refresh(previous, workspace, now):
    msm, msm_history, msm_upper = refresh_msm(previous, workspace, now)
    old_gsm = previous.get('models', {}).get('gsm')
    cached_gsm = previous.get('history', {}).get('gsm', [])
    if old_gsm is not None:
        cached_gsm = [old_gsm, *cached_gsm]
    gsm = refresh_model('gsm', old_gsm, workspace, now)
    gsm_history = refresh_history('gsm', gsm, cached_gsm, workspace)
    gsm_upper = refresh_upper('gsm', previous.get('upper', {}).get('gsm', []), workspace, now)
    return {
        'schema': 4, 'models': {'msm': msm, 'gsm': gsm},
        'history': {'msm': msm_history, 'gsm': gsm_history},
        'upper': {'msm': msm_upper, 'gsm': gsm_upper},
    }


def upper_source(key, now, expected=None):
    domain, _, _, levels = UPPER[key]
    path = 'latest.json' if expected is None else f'{expected:%Y/%m/%d/%H%MZ}/meta.json'
    metadata = json.loads(get(f'{SOURCE}/{domain}/{path}', 150_000))
    run = instant(metadata['reference_time'])
    if metadata['completed'] is not True or not timedelta(0) <= now - run <= timedelta(hours=48):
        raise ValueError('No current, complete upper-air forecast')
    if expected is not None and run != expected:
        raise ValueError('Unexpected upper-air initialization')
    ends = [run + timedelta(hours=hour) for hour in upper_hours(key, run)]
    required = {f'{name}_{level}hPa' for level in levels for name, *_ in upper_fields(level).values()}
    if not required <= set(metadata['variables']) or not set(ends) <= {instant(t) for t in metadata['valid_times']}:
        raise ValueError('Upper-air forecast variables or times are incomplete')
    return run, ends


def jma_filename(key, run):
    return f'point-input-{key}-{run:%Y%m%d%H}.bin'


def jma_column(key, cells, read):
    # Keep precisely the JS pointFields conversion. The map bundle uses
    # round-to-even and float32 products, which cannot preserve half-unit ties.
    import numpy as np
    levels = UPPER[key][3]
    fields = ('upper_temperature', 'upper_humidity', 'u', 'v', 'height', 'omega')
    out = np.full((len(cells), len(levels), len(fields)), MISSING, '<i2')
    for i, level in enumerate(levels):
        for field, (var, low, high, scale) in upper_fields(level).items():
            values = read(f'{var}_{level}hPa').reshape(-1)[cells].astype('float64')
            if field == 'height':
                values *= STANDARD_GRAVITY
            elif field == 'upper_humidity':
                values = cap_humidity(values)
            out[:, i, fields.index(field)] = np.where((values >= low) & (values <= high),
                                                       np.floor(values*scale + .5), MISSING)
    return out


def download_upper(key, run, ends, workspace):
    bounds, ys, xs = grid_window(key, upper=True)
    _, interval, _, levels = UPPER[key]
    requested = {level: upper_fields(level) for level in levels}
    import numpy as np
    from point_cells import point_cells
    cells = point_cells(bounds)

    def encode(end):
        with spatial_fields(UPPER[key], run, end, workspace, ys, xs) as read:
            # Cache only this frame, not a second copy of the entire run.
            raw = {}
            def shared(name):
                if name not in raw:
                    raw[name] = read(name)
                return raw[name]
            points = jma_column(key, cells, shared)
            def encode_field(field, level, source, low, high, scale):
                values = shared(f'{source}_{level}hPa')
                if field == 'height':
                    # Open-Meteo's JMA importer divides the GRIB height by gravity.
                    # Restore meters before computing the map colors or point values.
                    values = values * STANDARD_GRAVITY
                elif field == 'upper_humidity':
                    values = cap_humidity(values)
                return row_deltas(quantize(values, low, high, scale))

            return {
                level: {field: encode_field(field, level, source, low, high, scale)
                        for field, (source, low, high, scale) in fields.items()}
                for level, fields in requested.items()
            }, points

    with ThreadPoolExecutor(max_workers=4) as pool:
        encoded, samples = zip(*pool.map(encode, ends))
    np.stack(samples, axis=-1).astype('<i2', copy=False).tofile(workspace / jma_filename(key, run))
    times = [stamp(end) for end in ends]
    model = {'run': stamp(run), 'interval': interval, 'grid': bounds,
             'frames': [{'end': time} for time in times], 'levels': {}}
    for level, specs in requested.items():
        fields = {
            field: base64.b64encode(zlib.compress(b''.join(data[level][field] for data in encoded), level=4)).decode('ascii')
            for field in specs
        }
        raw = (json.dumps({'schema': 2, 'model': key, 'run': model['run'], 'ends': times,
                           'level': level, 'fields': fields}, separators=(',', ':')) + '\n').encode()
        ref = {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}
        name = bundle_name(ref, upper=True)
        model['levels'][str(level)] = ref
        (workspace / name).write_bytes(raw)
    validate_upper(key, model)
    return model


def refresh_upper(key, previous, workspace, now):
    try:
        run, ends = upper_source(key, now)
        if not previous or run > instant(previous[0]['run']):
            updated = download_upper(key, run, ends, workspace)
            return [updated, *previous[:HISTORY_LIMIT]]
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        print(f'{key.upper()} upper-air update was not ready ({type(error).__name__})')
    return previous


def refresh_msm(previous, workspace, now):
    cached_surface = previous.get('history', {}).get('msm', [])
    if (latest_surface := previous.get('models', {}).get('msm')) is not None:
        cached_surface = [latest_surface, *cached_surface]
    surface = {instant(model['run']): model for model in cached_surface}
    upper = {instant(model['run']): model for model in previous.get('upper', {}).get('msm', [])}
    latest_pair = max(surface.keys() & upper.keys(), default=None)

    try:
        domain, surface_run, surface_ends = source_frames('msm')
        upper_run, upper_ends = upper_source('msm', now)
        run = min(surface_run, upper_run)
        if latest_pair is None or run > latest_pair:
            if not timedelta(0) <= now - run <= timedelta(hours=48):
                raise ValueError('MSM initialization is outside the accepted freshness window')
            next_surface = surface.get(run)
            next_upper = upper.get(run)
            if next_surface is None or next_surface['layers'].get('revision') != BUNDLE_REVISION:
                if run != surface_run:
                    domain, _, surface_ends = source_frames('msm', run)
                next_surface = download_model('msm', domain, run, surface_ends, workspace)
            if next_upper is None:
                if run != upper_run:
                    _, upper_ends = upper_source('msm', now, run)
                next_upper = download_upper('msm', run, upper_ends, workspace)
            # Keep the published pair together if either download or validation fails.
            surface[run], upper[run] = next_surface, next_upper
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        print(f'MSM pair update was not ready ({type(error).__name__})')

    paired = sorted(surface.keys() & upper.keys(), reverse=True)[:HISTORY_LIMIT + 1]
    if not paired:
        raise ValueError('No verified MSM Surface and Upper pair to publish')
    latest, *history = paired
    return surface[latest], [surface[run] for run in history], [upper[run] for run in paired]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--force', action='store_true')
    parser.add_argument('--reuse-dir', type=Path)
    args = parser.parse_args()
    if not re.fullmatch(r'[0-9a-f]{40}', args.commit):
        return 1
    try:
        old, old_commit = get_previous()
        with TemporaryDirectory(dir=args.output.parent) as temp:
            workspace = Path(temp)
            payload = refresh(old, workspace, datetime.now(timezone.utc))
            with ThreadPoolExecutor(max_workers=4) as pool:
                for key in MODELS:
                    models = [payload['models'][key], *payload['history'][key]]
                    current, *history = pool.map(lambda model: refresh_rain_series(key, model, workspace), models)
                    payload['models'][key], payload['history'][key] = current, history
            if not args.force and payload == old and old_commit == args.commit:
                return 0
            validate_payload(payload, require_msm_pairs=True)

            def collect(reference):
                key, model, layer, name = reference
                candidate = workspace / name
                if not candidate.exists():
                    if args.reuse_dir:
                        cached = args.reuse_dir / name
                        if cached.is_file() and not cached.is_symlink() and cached.stat().st_size <= bundle_limit(layer):
                            data = cached.read_bytes()
                            if name.endswith(sha256(data).hexdigest() + '.json'):
                                candidate.write_bytes(data)
                    if not candidate.exists():
                        candidate.write_bytes(get(f'{PUBLISHED}/data/{name}', bundle_limit(layer)))
                validate_bundle(candidate.read_bytes(), key, model, layer)
                return candidate

            with ThreadPoolExecutor(max_workers=4) as pool:
                bundles = list(pool.map(collect, bundle_references(payload)))
            bundles.extend(add_pw_series(payload, workspace))
            validate_payload(payload, require_msm_pairs=True)
            for key in MODELS:
                name = jma_filename(key, instant(payload['models'][key]['run']))
                if (workspace / name).is_file():
                    (workspace / name).replace(args.output.parent / name)
            for bundle in bundles:
                bundle.replace(args.output.parent / bundle.name)
            args.output.write_text(json.dumps(payload, separators=(',', ':')) + '\n', encoding='utf-8')
        print('Verified GSM and MSM forecast datasets')
        return 0
    except Exception:
        print('Forecast acquisition or validation did not complete')
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

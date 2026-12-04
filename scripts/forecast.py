"""Fetch completed runs and encode native precipitation grids over Japan."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import Request, urlopen
import argparse
from hashlib import sha256
import json
import re


SOURCE = 'https://openmeteo.s3.amazonaws.com/data_spatial'
ARCHIVE = 'https://openmeteo.s3.amazonaws.com/data_run'
PUBLISHED = 'https://bousai-wx-lab.github.io/weather-model-viewer'
BOUNDS = (122, 150, 24, 47)
MODELS = {
    'msm': ('jma_msm', 1, (22.4, 120, .05, .0625, 505, 481),
            (1, 3, 6, 9, 12, 18, 24, 30, 36, 39, 48, 60, 72, 78)),
    'gsm': ('jma_gsm', 6, (-90, -180, .5, .5, 361, 720),
            (6, 12, 18, 24, 36, 48, 60, 72, 96, 120, 132, 168, 216, 264)),
}
JSON_LIMIT = 12_000_000
HISTORY_LIMIT = 2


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


def grid_window(key):
    south, west, dy, dx, height, width = MODELS[key][2]
    west_index = next(i for i in range(width) if west + i * dx >= BOUNDS[0] - dx)
    east_index = max(i for i in range(width) if west + i * dx <= BOUNDS[1] + dx) + 1
    south_index = next(i for i in range(height) if south + i * dy >= BOUNDS[2] - dy)
    north_index = max(i for i in range(height) if south + i * dy <= BOUNDS[3] + dy) + 1
    grid = [round(west + west_index * dx, 5), round(south + south_index * dy, 5), dx, dy,
            east_index - west_index, north_index - south_index]
    return grid, slice(south_index, north_index), slice(west_index, east_index)


def validate_model(key, model):
    if not isinstance(model, dict) or set(model) != {'run', 'interval', 'grid', 'frames'}:
        raise ValueError('Invalid model metadata')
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


def validate_payload(data):
    if not isinstance(data, dict) or type(data.get('schema')) is not int:
        raise ValueError('Invalid forecast release')
    schema = data['schema']
    fields = {1: {'schema', 'models'}, 2: {'schema', 'models', 'history'}}
    if schema not in fields or set(data) != fields[schema]:
        raise ValueError('Invalid forecast release')
    if not isinstance(data['models'], dict) or set(data['models']) != set(MODELS):
        raise ValueError('Incomplete forecast release')
    for key, model in data['models'].items():
        validate_model(key, model)
    if schema == 1:
        return
    history = data['history']
    if not isinstance(history, dict) or set(history) != set(MODELS):
        raise ValueError('Incomplete forecast history')
    for key, runs in history.items():
        if not isinstance(runs, list) or len(runs) > HISTORY_LIMIT:
            raise ValueError('Invalid forecast history length')
        previous = instant(data['models'][key]['run'])
        for model in runs:
            validate_model(key, model)
            run = instant(model['run'])
            if run >= previous:
                raise ValueError('Forecast history is duplicated or out of order')
            previous = run


def source_frames(key, expected=None):
    domain, _, _, horizons = MODELS[key]
    url = (f'{SOURCE}/{domain}/latest.json' if expected is None else
           f'{ARCHIVE}/{domain}/{expected:%Y/%m/%d/%H%MZ}/meta.json')
    metadata = json.loads(get(url, 150_000))
    run = instant(metadata['reference_time'])
    if (expected is None and metadata['completed'] is not True) or (expected is not None and run != expected):
        raise ValueError('No verified forecast initialization')
    if 'precipitation' not in metadata['variables']:
        raise ValueError('No completed precipitation release')
    times = sorted({instant(value) for value in metadata['valid_times']})
    ends = [end for end in times if (end - run).total_seconds() / 3600 in horizons]
    if not ends:
        raise ValueError('No verified forecast horizons')
    return domain, run, ends


def encode_frame(key, domain, run, end, directory):
    import numpy as np
    from omfiles import OmFileReader

    url = f'{SOURCE}/{domain}/{run:%Y/%m/%d/%H%MZ}/{end:%Y-%m-%dT%H%M}.om'
    raw = get(url, 18_000_000)
    if not raw.startswith(b'OM'):
        raise ValueError('Unexpected binary format')
    path = directory / f'{key}-{end:%Y%m%dT%H%M}.om'
    path.write_bytes(raw)
    _, ys, xs = grid_window(key)
    south, west, dy, dx, height, width = MODELS[key][2]
    with OmFileReader(str(path)) as model:
        def scalar(name):
            return model.get_child_by_name(name).read_scalar()

        if scalar('forecast_reference_time') != int(run.timestamp()) or scalar('valid_time') != int(end.timestamp()):
            raise ValueError('Forecast file timestamp mismatch')
        if scalar('coordinates') != 'lat lon':
            raise ValueError('Forecast coordinate order mismatch')
        bbox = re.search(r'BBOX\[([^\]]+)\]', scalar('crs_wkt'))
        if not bbox:
            raise ValueError('Missing forecast bounds')
        bounds = [float(v) for v in bbox[1].split(',')]
        expected = [south, west, south + (height - 1) * dy, west + (width - 1) * dx]
        if key == 'gsm':
            # Full-period global bounds may describe the ending meridian.
            expected[3] = bounds[3] if bounds[3] in (179.5, 180.) else expected[3]
        if not np.allclose(bounds, expected):
            raise ValueError('Forecast extent mismatch')
        field = model.get_child_by_name('precipitation')
        if field.shape != (height, width):
            raise ValueError('Forecast field dimensions mismatch')
        grid = field.read_array((ys, xs))
    if np.any(np.isfinite(grid) & (grid > 1000)):
        raise ValueError('Invalid precipitation range')
    valid = np.isfinite(grid) & (grid >= 0)
    values = np.where(valid, np.rint(grid * 10), -1).astype(np.int32).ravel()
    boundaries = np.r_[0, np.flatnonzero(values[1:] != values[:-1]) + 1, len(values)]
    pairs = np.column_stack((np.diff(boundaries), values[boundaries[:-1]]))
    path.unlink()
    return {'end': stamp(end), 'cells': pairs.ravel().tolist()}


def get_previous():
    try:
        raw = get(f'{PUBLISHED}/data/forecast.json', JSON_LIMIT)
        release = json.loads(get(f'{PUBLISHED}/release.json', 100_000))
        if release['files']['data/forecast.json'] != {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}:
            raise ValueError('Previous public release fingerprint mismatch')
        payload = json.loads(raw)
        validate_payload(payload)
        return payload, release.get('commit')
    except (ValueError, OSError, KeyError, TypeError):
        return {}, None


def download_model(key, domain, run, ends, workspace):
    with ThreadPoolExecutor(max_workers=4) as pool:
        frames = list(pool.map(lambda end: encode_frame(key, domain, run, end, workspace), ends))
    model = {'run': stamp(run), 'interval': MODELS[key][1], 'grid': grid_window(key)[0], 'frames': frames}
    validate_model(key, model)
    return model


def refresh_model(key, old, workspace, now):
    try:
        domain, run, ends = source_frames(key)
        if not timedelta(0) <= now - run <= timedelta(hours=48):
            raise ValueError('Forecast is outside the accepted freshness window')
        if old is not None and run <= instant(old['run']):
            return old
        return download_model(key, domain, run, ends, workspace)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        print(f'{key.upper()} update was not ready ({type(error).__name__})')
        if old is None:
            raise ValueError('No verified forecast to publish') from None
        return old


def refresh_history(key, latest, cached, workspace):
    latest_run = instant(latest['run'])
    cycle = timedelta(hours=3 if key == 'msm' else 6)
    history = {instant(model['run']): model for model in cached if instant(model['run']) < latest_run}
    for offset in range(1, HISTORY_LIMIT + 1):
        expected = latest_run - offset * cycle
        if expected in history:
            continue
        try:
            domain, run, ends = source_frames(key, expected)
            history[run] = download_model(key, domain, run, ends, workspace)
        except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
            print(f'{key.upper()} previous cycle was not ready ({type(error).__name__})')
    return [history[run] for run in sorted(history, reverse=True)[:HISTORY_LIMIT]]


def refresh(previous, workspace, now):
    models, history = {}, {}
    for key in MODELS:
        old = previous.get('models', {}).get(key)
        cached = previous.get('history', {}).get(key, [])
        if old is not None:
            cached = [old, *cached]
        models[key] = refresh_model(key, old, workspace, now)
        history[key] = refresh_history(key, models[key], cached, workspace)
    return {'schema': 2, 'models': models, 'history': history}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--force', action='store_true')
    args = parser.parse_args()
    if not re.fullmatch(r'[0-9a-f]{40}', args.commit):
        return 1
    try:
        old, old_commit = get_previous()
        with TemporaryDirectory(dir=args.output.parent) as temp:
            payload = refresh(old, Path(temp), datetime.now(timezone.utc))
        if not args.force and payload == old and old_commit == args.commit:
            return 0
        validate_payload(payload)
        args.output.write_text(json.dumps(payload, separators=(',', ':')) + '\n', encoding='utf-8')
        print('Verified GSM and MSM forecast datasets')
        return 0
    except Exception:
        print('Forecast acquisition or validation did not complete')
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

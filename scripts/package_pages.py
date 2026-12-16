"""Build a Pages archive from verified files and verify its contents again."""

from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import json
import re
import sys
import tarfile
import zlib

from forecast import (
    BUNDLE_REVISION, JSON_LIMIT, MISSING, MODELS, bundle_limit, bundle_references,
    grid_window, instant, stamp, upper_hours, validate_bundle, validate_payload,
)
from privacy_gate import ROOT, scan_text, validate_binary_asset

STATIC = ('index.html', '404.html', 'style.css', 'app.js', 'map.js', 'basemap.js', 'layers.js', 'layer-stack.js', 'curve-editor.js',
          'overlays.js', 'index-grid.js', 'point-profile.js', 'cross-section.js', 'profile-thermodynamics.js', 'sounding-cursor.png',
          'boundaries.json', '3d-japan-coast.json', '3d-prefecture-borders.json', 'section-geography.js', 'section-geography.json',
          'bousai-wx-lab-icon.png', '.nojekyll', 'archive.js', 'volume-coast.js',
          'volume-cloud-cpu.js', 'volume-cloud-patterns.js', 'volume-clouds.js', 'volume-data.js', 'volume-ground.js', 'volume-buildings.js', 'volume-labels.js', 'volume-render.js', 'volume-canvas.js', 'volume-viewer.js',
          'volume-cloud-space.js', 'volume-gpu.js', 'volume-reprojection.js', 'volume-wind-colors.js',
          'volume-cloud-worker.js', 'volume-density.js', 'volume-ground-cpu.js', 'volume-ray.js',
          'upper-snow.js', 'terrain.json', 'draw-arrows.js', 'draw-arrow-presets.js', 'draw-arrow-presets-LICENSE.txt',
          'forecast-models.js', 'prepared.js', 'point-blocks.js',
          'om-codec/COPYING.txt', 'om-codec/worker.js', 'om-codec/reader.js',
          'om-codec/om_file_format.web.js', 'om-codec/om_file_format.web.wasm')


def record(data):
    return {'bytes': len(data), 'sha256': sha256(data).hexdigest()}


PAGES_LIMIT = 1_000_000_000
GLOBAL_GRIDS = {
    'ecmwf': ([122, 24, .0875, .07, 321, 330], [121.9, 23.9, .1, .1, 283, 233]),
    'gfs': ([121.9921875, 23.957042075000004, .1171875, .11714935, 240, 198],
            [122, 24, .25, .25, 113, 93]),
}
PREPARED_MODELS = (*MODELS, *GLOBAL_GRIDS)
UPPER_NAMES = {'upper_temperature_850', 'upper_temperature_700', 'upper_temperature_500',
               'u_850', 'v_850', 'upper_humidity_850', 'height_500', 'u_500', 'v_500'}


def prepared_times(key, run):
    """Native surface times, including changes of accumulation interval."""
    if key in MODELS:
        hours = range(0, upper_hours(key, run)[-1] + 1, MODELS[key][1])
    elif key == 'gfs':
        hours = [*range(121), *range(123, 385, 3)]
    elif key == 'ecmwf':
        hours = [*range(91), *range(93, 145, 3)]
        if run.hour % 12 == 0:
            hours.extend(range(150, 361, 6))
    else:
        raise ValueError('Unknown prepared model')
    return [stamp(run + timedelta(hours=h)) for h in hours]


def prepared_json(raw):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError('Duplicate prepared metadata')
        return result
    try:
        data = json.loads(raw.decode('utf8'), object_pairs_hook=unique)
    except RecursionError as error:
        raise ValueError('Prepared metadata too deeply nested') from error
    if not isinstance(data, dict) or type(data.get('version')) is not int or data['version'] != 1:
        raise ValueError('Invalid prepared metadata')
    return data


def prepared_values(body, names, width, height):
    # Same row-delta decoding and units as prepared.js. Keep NumPy in the
    # build runtime only; forecast contract tests run before its installation.
    import numpy as np
    ranges = {
        'temperature': (-1000, 750), 'humidity': (0, 1000), 'pressure': (7500, 11500),
        'u': (-1600, 1600), 'v': (-1600, 1600), 'rain': (0, 10000),
        'cloud_total': (0, 100), 'weather': (1, 9), 'precipitation_phase': (0, 6),
        'snow_input': (-1000, 20), 'snow_upper': (0, 17400), 'height_500': (-2000, 25000),
        'upper_humidity_850': (0, 1000),
        **{name: (-1200, 750) if name.startswith('upper_temperature') else (-2000, 2000)
           for name in UPPER_NAMES if name.startswith(('upper_temperature', 'u_', 'v_'))},
    }
    count = width * height
    result = {}
    offset = 0
    for name in names:
        if name == 'snow_upper':
            values = np.frombuffer(body, '<f4', count, offset)
            valid = (values == MISSING) | (values == -32767)
            offset += 4 * count
        else:
            planes = np.frombuffer(body, 'u1', 2 * count, offset)
            delta = planes[:count] | (planes[count:].astype('uint16') << 8)
            values = np.cumsum(delta.reshape(height, width), axis=1, dtype='int16')
            valid = values == MISSING
            offset += 2 * count
        low, high = ranges[name]
        if not (valid | ((values >= low) & (values <= high))).all():
            raise ValueError('Invalid prepared grid values')
        result[name] = values.reshape(-1)
    return result


def validate_prepared_frame(raw, key, run, end, kind, has_upper):
    upper = kind == 'upper'
    grid = grid_window(key, upper)[0] if key in MODELS else GLOBAL_GRIDS[key][upper]
    width, height = grid[4:]
    limit = 4096 + width * height * 22
    stream = zlib.decompressobj()
    try:
        content = stream.decompress(raw, limit + 1)
    except zlib.error as error:
        raise ValueError('Invalid prepared compression') from error
    if len(content) > limit or not stream.eof or stream.unused_data or stream.unconsumed_tail:
        raise ValueError('Invalid prepared stream length')
    size = content.find(b'\n', 0, 4096)
    if size < 1:
        raise ValueError('Invalid prepared header')
    header = prepared_json(content[:size])
    names = header.pop('names', None)
    if (header != dict(version=1, key=key, run=run, end=end, kind=kind, grid=grid)
            or not isinstance(names, list) or not all(isinstance(name, str) for name in names)):
        raise ValueError('Wrong prepared selection')
    if kind == 'upper':
        expected = UPPER_NAMES
    elif kind == 'period':
        expected = {'rain', 'snow_input'}
    else:
        expected = {'pressure', 'u', 'v', 'cloud_total', 'temperature', 'humidity'}
        if key == 'gfs' and run == end and 'cloud_total' not in names:
            expected.remove('cloud_total')
        if run != end:
            expected.add('rain')
            if has_upper:
                expected.update(('snow_upper', 'precipitation_phase'))
        if 'cloud_total' in expected and (has_upper or run == end):
            expected.add('weather')
    if len(names) != len(expected) or set(names) != expected:
        raise ValueError('Invalid prepared fields')
    body = memoryview(content)[size + 1:]
    if len(body) != 2 * width * height * (len(names) + ('snow_upper' in names)):
        raise ValueError('Invalid prepared field size')
    prepared_values(body, names, width, height)
    if 'rain' in names:
        # Both map and accumulation encode the very same 16-bit input.
        preceding = names[:names.index('rain')]
        step = 2 * width * height
        offset = step * (len(preceding) + ('snow_upper' in preceding))
        return sha256(body[offset:offset + step]).digest()


def prepared_assets(directory, key, minimum_run=None, ifs_run=None, *, budget=PAGES_LIMIT, previous=False):
    """Verify a single immutable snapshot. Only named files enter the archive."""
    if key not in PREPARED_MODELS or directory.is_symlink():
        raise ValueError('Unknown prepared forecast source')
    suffix = '-previous' if previous else ''
    index = directory / f'prepared-{key}{suffix}.json'
    if index.is_symlink() or not index.is_file() or not 0 < index.stat().st_size <= 160_000:
        raise ValueError('Invalid prepared index')
    raw = index.read_bytes()
    data = prepared_json(raw)
    models = data.get('models')
    if set(data) != {'version', 'models'} or not isinstance(models, dict) or set(models) != {key}:
        raise ValueError('Unexpected prepared model')
    model = models[key]
    if not isinstance(model, dict) or set(model) != {'run', 'times', 'frames'}:
        raise ValueError('Unexpected prepared model fields')
    run, times, frames = model['run'], model['times'], model['frames']
    base = instant(run)
    if (stamp(base) != run or base.minute or base.hour % (3 if key == 'msm' else 6)
            or base > datetime.now(timezone.utc) or (minimum_run and base < instant(minimum_run))):
        raise ValueError('Invalid prepared initialization')
    if (not isinstance(times, list) or not times or times != prepared_times(key, base)[:len(times)]
            or not isinstance(frames, dict) or not frames or not set(frames) <= set(times)):
        raise ValueError('Invalid prepared time sequence')
    assets = {index.name: raw}
    budget -= len(raw)
    for end, frame in frames.items():
        required = {'surface'} if end == run else {'surface', 'period'}
        if not isinstance(frame, dict) or set(frame) not in (required, required | {'upper'}):
            raise ValueError('Invalid prepared frame')
        if key == 'ecmwf' and ifs_run and (run < ifs_run or ('upper' in frame and run != ifs_run)):
            raise ValueError('Inconsistent prepared ECMWF initialization')
        rain = {}
        for kind, ref in frame.items():
            if (not isinstance(ref, dict) or set(ref) != {'bytes', 'sha'}
                    or type(ref['bytes']) is not int or not 0 < ref['bytes'] < 16_000_000
                    or not isinstance(ref['sha'], str) or not re.fullmatch('[a-f0-9]{64}', ref['sha'])):
                raise ValueError('Invalid prepared file reference')
            budget -= ref['bytes']
            path = directory / ('prepared-' + ref['sha'] + '.bin')
            if (budget <= 0 or path.name in assets or path.is_symlink() or not path.is_file()
                    or path.stat().st_size != ref['bytes']):
                raise ValueError('Unexpected prepared file')
            packed = path.read_bytes()
            if len(packed) != ref['bytes'] or sha256(packed).hexdigest() != ref['sha']:
                raise ValueError('Invalid prepared hash')
            rain[kind] = validate_prepared_frame(packed, key, run, end, kind, 'upper' in frame)
            assets[path.name] = packed
        if end != run and rain['surface'] != rain['period']:
            raise ValueError('Prepared precipitation differs from period input')
    return assets


def previous_assets(directory, key, current, columns):
    """Accept exactly one older, self-contained map + point selection."""
    from point_blocks import point_assets
    from update_maps import fully_prepared
    name = f'prepared-{key}-previous.json'
    # Its own upper-air maps and profiles are already encoded. The active
    # regional OM files may now point to a newer, still incomplete cycle.
    assets = prepared_assets(directory, key, previous=True)
    model = prepared_json(assets[name])['models'][key]
    if model['run'] >= current['run'] or fully_prepared(key, current, columns):
        raise ValueError('Unexpected previous initialization')
    points = point_assets(directory, key, model, model['run'], previous=True)
    if not fully_prepared(key, model, prepared_json(points[f'columns-{key}-previous.json'])):
        raise ValueError('Incomplete previous initialization')
    assets.update(points)
    return model['run'], assets


def publish_previous(directory, files, previous, budget):
    """Keep each completed selection intact, even during overlapping arrivals."""
    if not previous:
        return
    inventories = {}
    for key, run in previous.items():
        inventory = prepared_json(files[f'data/prepared-{key}.json'])
        inventory['previousRun'] = run
        inventories[key] = inventory
    # Reserve the archive headers and release inventory before adding pointers.
    # Only the newest incomplete selections can fall back to the source reader.
    # Keep the full native timetable and point columns, trimming whole frames
    # furthest out first. The next build sees these as pending from the index.
    excess = sum(map(len, files.values())) + 64 * len(previous) - budget
    pending = []
    if excess > 0:
        for key, inventory in inventories.items():
            model = inventory['models'][key]
            for end in sorted(model['frames'])[1:]:
                pending.append((instant(end) - instant(model['run']), key, end))
    for _, key, end in sorted(pending, reverse=True):
        if excess <= 0:
            break
        frame = inventories[key]['models'][key]['frames'].pop(end)
        for ref in frame.values():
            excess -= len(files.pop('data/prepared-' + ref['sha'] + '.bin'))
    if excess > 0:
        raise ValueError('Insufficient room for complete previous forecasts')
    for key, inventory in inventories.items():
        name = f'prepared-{key}.json'
        raw = (json.dumps(inventory, separators=(',', ':')) + '\n').encode()
        (directory / name).write_bytes(raw)
        files['data/' + name] = raw


def static_assets(commit):
    if not re.fullmatch(r'[a-f0-9]{40}', commit):
        raise ValueError('Invalid release commit')
    rules = json.loads((ROOT / 'release-allowlist.json').read_text())
    manifest = json.loads((ROOT / 'release-manifest.json').read_text())
    approved = {item['path']: item for item in manifest['files']}
    files = {}
    for name in STATIC:
        path = ROOT / name
        if (name in files or name not in rules['allowed_files'] or name == 'release.json'
                or name.startswith('data/') or path.is_symlink() or not path.is_file()
                or not path.resolve().is_relative_to(ROOT.resolve())):
            raise ValueError('Unexpected Pages asset')
        data = path.read_bytes()
        if record(data) != {k: approved[name][k] for k in ('bytes', 'sha256')}:
            raise ValueError('Static asset verification failed')
        files[name] = data
    return rules, files


def package_viewer(output, commit):
    """The viewer publishes only browser assets. No forecast input is needed."""
    rules, files = static_assets(commit)
    write_archive(output, commit, rules, files, viewer_only=True, regional=set())


def package(forecast, output, commit):
    rules, files = static_assets(commit)
    if forecast.stat().st_size > JSON_LIMIT:
        raise ValueError('Forecast exceeds size limit')
    data = forecast.read_bytes()
    payload = json.loads(data)
    validate_payload(payload, require_msm_pairs=True)
    if payload['schema'] != 4 or any(not runs for runs in payload['upper'].values()):
        raise ValueError('Pages requires verified upper-air forecasts for both models')
    if any(model['layers'].get('revision') != BUNDLE_REVISION for model in payload['models'].values()):
        raise ValueError('Pages requires the current surface fields for both models')
    files['data/forecast.json'] = data
    for key, model, layer, name in bundle_references(payload):
        if layer is None and model['layers'].get('revision', 1) < 2:
            raise ValueError('The viewer requires forecast humidity')
        path = forecast.parent / name
        if path.is_symlink() or path.stat().st_size > bundle_limit(layer):
            raise ValueError('Unexpected forecast layer file')
        raw = path.read_bytes()
        validate_bundle(raw, key, model, layer)
        files['data/' + name] = raw
    regional = set()
    ifs = forecast.parent / 'ifs-upper.json'
    ifs_run = None
    if ifs.exists():
        from ifs_upper import MAX_OUTPUT_BYTES, expected_assets, validate_series
        if ifs.is_symlink() or ifs.stat().st_size > 25_000:
            raise ValueError('Unexpected ECMWF manifest')
        manifest = ifs.read_bytes()
        run, times, names = expected_assets(json.loads(manifest))
        ifs_run = stamp(run)
        files['data/ifs-upper.json'] = manifest
        declared = 0
        for name in names:
            path = forecast.parent / name
            validate_series(path, run, times)
            declared += path.stat().st_size
            if declared > MAX_OUTPUT_BYTES:
                raise ValueError('ECMWF regional dataset exceeds Pages budget')
            regional.add('data/' + name)
            files['data/' + name] = path.read_bytes()
    for key in PREPARED_MODELS:
        index = forecast.parent / f'prepared-{key}.json'
        if not index.exists() and not index.is_symlink():
            continue
        assets = prepared_assets(forecast.parent, key, payload['models'].get(key, {}).get('run'), ifs_run,
                                 budget=PAGES_LIMIT - sum(map(len, files.values())))
        for name, value in assets.items():
            files['data/' + name] = value
            if name.endswith('.bin'):
                regional.add('data/' + name)
    from point_blocks import point_assets
    for key in PREPARED_MODELS:
        index = forecast.parent / f'columns-{key}.json'
        if not index.exists() and not index.is_symlink():
            continue
        model = prepared_json(files['data/prepared-' + key + '.json'])['models'][key]
        assets = point_assets(forecast.parent, key, model, ifs_run)
        # Leave space for the release inventory and tar headers. Never let
        # a large weather cycle block the forecast itself.
        if sum(map(len, files.values())) + sum(map(len, assets.values())) > PAGES_LIMIT - 4_000_000:
            print('Point columns outside release budget', key)
            continue
        for name, value in assets.items():
            files['data/' + name] = value
            regional.add('data/' + name)
    previous = {}
    for key in PREPARED_MODELS:
        older = forecast.parent / f'prepared-{key}-previous.json'
        if not older.exists() and not older.is_symlink():
            continue
        current = prepared_json(files[f'data/prepared-{key}.json'])['models'][key]
        columns = files.get(f'data/columns-{key}.json')
        previous[key], assets = previous_assets(forecast.parent, key, current,
                                                 prepared_json(columns) if columns else None)
        for name, value in assets.items():
            files['data/' + name] = value
            if name.endswith('.bin') or name.startswith('columns-'):
                regional.add('data/' + name)
    if (forecast.parent / 'columns-ecmwf-profile.json').is_file() and previous.get('ecmwf') != ifs_run:
        from point_blocks import paired_model
        current = prepared_json(files['data/prepared-ecmwf.json'])['models']['ecmwf']
        if not ifs_run or ifs_run >= current['run']:
            raise ValueError('Unexpected second profile')
        assets = point_assets(forecast.parent, 'ecmwf', paired_model(ifs_run), ifs_run, paired=True)
        if sum(map(len, files.values())) + sum(map(len, assets.values())) < PAGES_LIMIT - 4_000_000:
            for name, value in assets.items():
                files['data/' + name] = value
                regional.add('data/' + name)
    publish_previous(forecast.parent, files, previous, PAGES_LIMIT - 5_000_000)
    write_archive(output, commit, rules, files, viewer_only=False, regional=regional)


def write_archive(output, commit, rules, files, *, viewer_only, regional):
    binaries = {item['path']: item for item in rules['allowed_binary_assets']}
    hosts = set(rules['allowed_external_hosts'])
    static_urls = {
        name: {'external_url': fragments['external_url']}
        for name, fragments in rules.get('allowed_browser_api_fragments', {}).items()
        if name in STATIC and 'external_url' in fragments
    }
    release = {
        'commit': commit,
        'files': {name: record(bytes_) for name, bytes_ in files.items()},
    }
    directories = {'.', './om-codec'}
    if viewer_only:
        if regional or set(files) != set(STATIC):
            raise ValueError('Unexpected file in viewer archive')
    else:
        directories.add('./data')
        release['humidityCap'] = 100
    files['release.json'] = (json.dumps(release, sort_keys=True, separators=(',', ':')) + '\n').encode()
    if len(files['release.json']) > 750_000 or sum(map(len, files.values())) >= PAGES_LIMIT:
        raise ValueError('Pages site exceeds size limit')
    with tarfile.open(output, 'w', format=tarfile.USTAR_FORMAT) as archive:
        for name in sorted(directories):
            item = tarfile.TarInfo(name)
            item.type = tarfile.DIRTYPE
            item.mode = 0o755
            archive.addfile(item)
        for name, value in sorted(files.items()):
            item = tarfile.TarInfo('./' + name)
            item.mode = 0o644
            item.size = len(value)
            archive.addfile(item, BytesIO(value))

    if output.stat().st_size >= PAGES_LIMIT:
        raise ValueError('Pages archive exceeds size limit')
    with tarfile.open(output, 'r:') as archive:
        members = archive.getmembers()
        wanted = directories | {'./' + name for name in files}
        if sorted(item.name for item in members) != sorted(wanted):
            raise ValueError('Archive contents differ from the approved file set')
        for item in members:
            if item.uid or item.gid or item.uname or item.gname or item.pax_headers or item.mtime:
                raise ValueError('Unexpected archive metadata')
            if item.name in directories:
                if not item.isdir() or item.mode != 0o755:
                    raise ValueError('Unexpected archive directory')
                continue
            if not item.isfile() or item.mode != 0o644:
                raise ValueError('Unexpected archive file type')
            name = item.name.removeprefix('./')
            content = archive.extractfile(item).read()
            if name in regional:
                findings = []  # These exact generated objects were verified above.
            elif name in binaries:
                findings = validate_binary_asset(name, content, binaries[name])
            else:
                findings = scan_text(name, content.decode(), set(), hosts, static_urls)
            if content != files[name] or findings:
                raise ValueError('Archive asset verification failed')


if __name__ == '__main__':
    try:
        if len(sys.argv) != 4:
            raise ValueError('Expected a source, output and commit')
        if sys.argv[1] == '--viewer-only':
            package_viewer(Path(sys.argv[2]), sys.argv[3])
        else:
            package(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3])
    except (OSError, ValueError, KeyError, TypeError, IndexError, tarfile.TarError):
        print('Pages archive rejected')
        raise SystemExit(1)
    print('Pages archive contents and metadata verified')

"""Select a native, contiguous time axis and publish verified map snapshots."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import time
from urllib.error import HTTPError

import ifs_upper
from forecast import (PUBLISHED, SOURCE, JSON_LIMIT, MODELS, bundle_limit, bundle_references,
                      get, instant, stamp, validate_payload)
from package_pages import package, prepared_times, record

DATASETS = {'msm': ('jma_msm', 'jma_msm_upper_level'), 'gsm': ('jma_gsm',),
            'ecmwf': ('ecmwf_ifs',), 'gfs': ('ncep_gfs013', 'ncep_gfs025')}
RETRYABLE = (OSError, ValueError, TypeError, KeyError, RuntimeError)


def signal(name, value):
    if 'GITHUB_OUTPUT' in os.environ:
        with Path(os.environ['GITHUB_OUTPUT']).open('a') as f:
            print(f'{name}={value}', file=f)


def fetch(url, limit):
    for attempt in range(3):
        try:
            return get(url, limit)
        except HTTPError as error:
            if error.code < 500 or attempt == 2:
                raise
        except OSError:
            if attempt == 2:
                raise
        time.sleep(1 + attempt)


def existing(directory, files, name, limit):
    ref = files['data/' + name]
    if not 0 < ref['bytes'] <= limit:
        raise ValueError('Invalid previous asset size')
    raw = ifs_upper.reusable_bytes(directory / name, ref, limit)
    if raw is None:
        try:
            raw = fetch(f'{PUBLISHED}/data/{name}', limit)
        except HTTPError as exc:
            if exc.code != 404:
                raise
            raw = None
        if raw is None or record(raw) != ref:
            raw = fetch(f"{PUBLISHED}/data/{name}?v={ref['sha256']}", limit)
        if record(raw) != ref:
            raise ValueError('Mismatched Pages snapshot')
    return raw


def paired_times(key, run, metadata):
    """Stop at the first gap. Never bridge missing accumulation intervals."""
    axis = prepared_times(key, run)
    available = [{stamp(instant(t)) for t in meta['valid_times']} for meta in metadata]
    times = []
    for end in axis:
        if end not in available[0]:
            break
        if len(available) == 2:
            hour = int((instant(end) - run).total_seconds() / 3600)
            right = run + timedelta(hours=((hour + 2) // 3) * 3)
            if stamp(right) not in available[1] or stamp(run + timedelta(hours=hour // 3 * 3)) not in available[1]:
                break
        times.append(end)
    return times


def candidate(key, now):
    domains = DATASETS[key]
    latest = [json.loads(fetch(f'{SOURCE}/{d}/latest.json', 150_000)) for d in domains]
    cycle = timedelta(hours=3 if key == 'msm' else 6)
    shared = min(instant(m['reference_time']) for m in latest)
    # Some feeds advance latest.json only after the last FT. Also probe
    # the next initialization directly, without assuming it is complete.
    for run in (shared + cycle, shared, shared - cycle):
        if not timedelta(0) <= now - run <= timedelta(hours=48) or run.minute or run.second or run.hour * 3600 % cycle.seconds:
            continue
        try:
            metadata = [m if instant(m['reference_time']) == run else
                        json.loads(fetch(f'{SOURCE}/{d}/{run:%Y/%m/%d/%H00Z}/meta.json', 150_000))
                        for d, m in zip(domains, latest)]
            if any(instant(m['reference_time']) != run or not m.get('variables') for m in metadata):
                continue
            times = paired_times(key, run, metadata)
            if len(times) < 2:
                continue
            return dict(run=stamp(run), times=times, complete=all(m.get('completed') is True for m in metadata))
        except HTTPError as exc:
            if exc.code not in (403, 404):
                raise
    return None


def read_release(expected=None):
    for i in range(12):
        revision = f'{expected}-{i}' if expected else str(int(time.time() // 60))
        raw = fetch(PUBLISHED + '/release.json?snapshot=' + revision, 750_000)
        if not expected or sha256(raw).hexdigest() == expected:
            return raw
        time.sleep(5)
    raise ValueError('Previous deployment is not visible yet')


def plan(root, commit):
    raw = read_release(os.environ.get("PREVIOUS_SNAPSHOT"))
    release = json.loads(raw)
    files = release['files']
    (root / 'previous.json').write_bytes(raw)
    base = json.loads(existing(root, files, 'forecast.json', JSON_LIMIT))
    validate_payload(base)
    ec = json.loads(existing(root, files, 'ifs-upper.json', 25_000))
    ifs_upper.expected_assets(ec)
    now = datetime.now(timezone.utc)
    models = {}
    again = release['commit'] != commit
    with ThreadPoolExecutor(max_workers=5) as pool:
        tasks = {k: pool.submit(candidate, k, now) for k in DATASETS}
        upper = pool.submit(ifs_upper.latest_usable)
        try:
            selected = upper.result()
        except RETRYABLE:
            selected = None
        regional = max(ec['run'], stamp(selected) if selected else '')
        again |= regional > ec['run']
        for key, future in tasks.items():
            name = f'prepared-{key}.json'
            known = {}
            previous_run = None
            if 'data/' + name in files:
                published = json.loads(existing(root, files, name, 160_000))
                known = published['models'][key]
                previous_run = published.get('previousRun')
            try:
                source = future.result()
            except RETRYABLE:
                print(key, 'source metadata unavailable; keeping verified data')
                source = None
            minimum = max(known.get('run', ''), base['models'].get(key, {}).get('run', ''),
                          regional if key == 'ecmwf' else '')
            if source and (source['run'] < minimum or (source['run'] == known.get('run') and
                                                       len(source['times']) < len(known['times']))):
                source = None
            if not source:
                continue
            models[key] = source
            kind = 'surface' if key == 'ecmwf' and source['run'] != regional else 'upper'
            ready = known.get('frames', {}) if known.get('run') == source['run'] else {}
            source['pending'] = sum(kind not in ready.get(end, {}) for end in source['times'])
            again |= bool(source['pending'])
            if known and known['run'] == source['run']:
                columns = f'columns-{key}.json'
                if 'data/' + columns not in files:
                    again = True
                elif key == 'ecmwf' and regional < source['run']:
                    # A paired sounding alone does not cover the previous maps.
                    again |= previous_run != regional
                elif key == 'gfs':
                    from point_blocks import available
                    delivered = json.loads(existing(root, files, columns, 900_000))
                    ready_hours = set(delivered.get('upper', {}).get('hours', []))
                    again |= any(end <= known['times'][-1] and h not in ready_hours
                                 for h, end in available(key, known, True).items())
                elif not source['pending'] and maps_complete(key, known):
                    # A map can finish before its point inputs, especially when
                    # the Japanese upper-level bundles refresh in wave two.
                    delivered = json.loads(existing(root, files, columns, 900_000))
                    again |= not fully_prepared(key, known, delivered)
            if key in MODELS and source['complete'] and source['run'] > base['models'][key]['run']:
                again = True
            print(key, source['run'], len(source['times']), 'native times;', source['pending'], 'pending')
    if 'ecmwf' not in models:
        regional = ec['run']
    refresh = any(m['complete'] and m['run'] > base['models'][k]['run']
                  for k, m in models.items() if k in MODELS)
    save(root / 'plan.json', dict(models=models, regional=regional, previous_ec=ec['run'], refresh=refresh))
    signal('previous', sha256(raw).hexdigest())
    signal('changed', 'true' if again else 'false')
    return again


def save(path, data):
    path.write_text(json.dumps(data, separators=(',', ':')) + '\n')


def humidity_tenths(values):
    """Match the viewer's Float32 grids and Math.round. Never infer RH from a missing code."""
    import numpy as np
    from forecast import MISSING, cap_humidity
    values = cap_humidity(values).astype('float64')
    return np.where((values >= 0) & (values <= 100), np.floor(values * 10 + .5), MISSING).astype('<i2')


def update_humidity_plane(packed, values):
    """Replace just the RH plane of a validated prepared upper-air frame."""
    import numpy as np
    import zlib
    header, body = zlib.decompress(packed).split(b'\n', 1)
    names = json.loads(header)['names']
    offset = names.index('upper_humidity_850') * values.size * 2
    delta = humidity_tenths(values)
    delta[:, 1:] -= delta[:, :-1]
    planes = np.ascontiguousarray(delta).view('u1').reshape(-1, 2).T.tobytes()
    if body[offset:offset + len(planes)] == planes:
        return packed
    return zlib.compress(header + b'\n' + body[:offset] + planes + body[offset + len(planes):])


def refresh_ifs_humidity(directory):
    """Upgrade pre-cap fast assets once, using the matching local IFS humidity only."""
    from bisect import bisect_left
    from package_pages import validate_prepared_frame
    from point_blocks import AIR, available, ec_series, encode, filename, levels_for, verify_part
    source = json.loads((directory / 'ifs-upper.json').read_bytes())
    run, times, _ = ifs_upper.expected_assets(source)
    key = 'ecmwf'
    maps, columns = [], []
    for suffix in ('', '-previous', '-profile'):
        index = directory / f'prepared-ecmwf{suffix}.json'
        if index.is_file():
            data = json.loads(index.read_bytes())
            model = data['models'][key]
            if model['run'] == source['run']:
                maps.append((index, data, model))
        index = directory / f'columns-ecmwf{suffix}.json'
        if index.is_file():
            data = json.loads(index.read_bytes())
            if data['run'] == source['run'] and 'upper' in data:
                part = data['upper']
                axis = available(key, data, True)
                payload = (directory / filename(part)).read_bytes()
                rows = verify_part(key, 'upper', part, payload, axis)
                columns.append((index, data, part, rows))
    if not maps and not columns:
        return
    leads = ifs_upper.hours(run)
    for i, level in enumerate(levels_for(key)):
        if not columns and level != 850:
            continue
        # Clamp at each native time, including before map interpolation.
        rh = ec_series(directory, source, run, times, 'upper_humidity', level)
        for _, _, part, rows in columns:
            selected = [leads.index(h) for h in part['hours']]
            view = rows.reshape(len(rows), len(part['levels']), len(AIR), -1)
            native = rh.reshape(-1, len(times))[part['cells']][:, selected]
            view[:, i, AIR.index('upper_humidity'), :] = humidity_tenths(native)
        if level != 850:
            continue
        for path, data, model in maps:
            for end, frame in model['frames'].items():
                if 'upper' not in frame:
                    continue
                timestamp = int(instant(end).timestamp())
                right = bisect_left(times, timestamp)
                if right >= len(times) or timestamp < times[0]:
                    raise ValueError('Unexpected humidity time')
                values = rh[:, :, right]
                if timestamp != times[right]:
                    left = rh[:, :, right - 1].astype('float64')
                    ratio = (timestamp - times[right - 1]) / (times[right] - times[right - 1])
                    values = (left + ratio * (values - left)).astype('float32')
                digest = frame['upper']['sha']
                if not re.fullmatch('[0-9a-f]{64}', digest):
                    raise ValueError('Invalid humidity map digest')
                packed = (directory / f'prepared-{digest}.bin').read_bytes()
                validate_prepared_frame(packed, key, model['run'], end, 'upper', True)
                updated = update_humidity_plane(packed, values)
                if updated != packed:
                    sha = sha256(updated).hexdigest()
                    (directory / f'prepared-{sha}.bin').write_bytes(updated)
                    frame['upper'] = dict(bytes=len(updated), sha=sha)
            save(path, data)
    for path, data, part, rows in columns:
        info, payload = encode(rows, part['cells'], part['hours'], part['grid'], part['levels'])
        (directory / filename(info)).write_bytes(payload)
        data['upper'] = info
        save(path, data)
    print('Updated IFS relative humidity', source['run'], len(maps), len(columns))


def maps_complete(key, model):
    run = model['run']
    times = prepared_times(key, instant(run))
    frames = model['frames']
    return (model['times'] == times and set(frames) == set(times)
            and all('surface' in frame and 'upper' in frame and (end == run or 'period' in frame)
                    for end, frame in frames.items()))


def fully_prepared(key, model, columns):
    """Only a complete, self-contained run may replace the last fast selection."""
    from point_blocks import available
    return bool(model and columns and columns.get('run') == model['run'] and columns.get('key') == key
                and columns.get('snow') is True and columns.get('precision') == 'point'
                and maps_complete(key, model)
                and all(columns.get(domain, {}).get('hours') == list(available(key, model, domain == 'upper'))
                        for domain in ('surface', 'upper')))


def unlinked(raw):
    index = json.loads(raw)
    if 'previousRun' not in index:
        return raw
    del index['previousRun']
    return (json.dumps(index, separators=(',', ':')) + '\n').encode()


def copy_frames(directory, target, files, key, run):
    name = f'prepared-{key}.json'
    if 'data/' + name not in files:
        return
    raw = existing(directory, files, name, 160_000)
    model = json.loads(raw)['models'][key]
    if run and model['run'] != run:
        return
    copy_map_files(target, model, lambda name, limit: existing(directory, files, name, limit))
    # Availability of the previous run is decided again by the packager.
    (target / name).write_bytes(unlinked(raw))


def copy_map_files(target, model, previous):
    def copy(ref):
        digest = ref['sha']
        if not re.fullmatch('[0-9a-f]{64}', digest):
            raise ValueError('Unexpected map reference')
        filename = f'prepared-{digest}.bin'
        data = previous(filename, 16_000_000)
        if not data or len(data) != ref['bytes'] or sha256(data).hexdigest() != digest:
            raise ValueError('Unexpected previous map')
        (target / filename).write_bytes(data)
    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(copy, [ref for frame in model['frames'].values() for ref in frame.values()]))


def previous_complete(key, run, previous):
    """Prefer the outgoing latest, then its retained predecessor. Never chain."""
    for suffix in ('', '-previous'):
        raw = previous(f'prepared-{key}{suffix}.json', 160_000)
        if not raw:
            continue
        model = json.loads(raw)['models'][key]
        if model['run'] >= run or not maps_complete(key, model):
            continue
        columns = json.loads(previous(f'columns-{key}{suffix}.json', 900_000) or 'null')
        if fully_prepared(key, model, columns):
            return model, columns


def stage_previous(key, target, model, columns, read):
    from point_blocks import LIM, filename
    copy_map_files(target, model, read)
    for domain in ('surface', 'upper'):
        part = columns[domain]
        name = filename(part)
        data = read(name, LIM)
        if not data or sha256(data).hexdigest() != part['sha']:
            raise ValueError('Unexpected previous point block')
        (target / name).write_bytes(data)
    save(target / f'prepared-{key}-previous.json', dict(version=1, models={key: model}))
    save(target / f'columns-{key}-previous.json', columns)
    print('Retained complete forecast', key, model['run'])


def bootstrap_ec(target, previous):
    """Upgrade an existing upper-air-only selection to a complete prepared run."""
    from point_blocks import prepare_points
    source = json.loads((target / 'ifs-upper.json').read_bytes())
    run, _, names = ifs_upper.expected_assets(source)
    model = dict(run=source['run'], times=prepared_times('ecmwf', run), complete=True)
    with TemporaryDirectory(dir=target.parent) as temp:
        work = Path(temp)
        for name in ['ifs-upper.json', *names]:
            (work / name).hardlink_to(target / name)
        plan_path = work / 'plan.json'
        save(plan_path, dict(models={'ecmwf': model}))
        subprocess.run(['node', '--max-old-space-size=4096', 'scripts/prepare-latest.mjs',
                        'ecmwf', str(work), str(plan_path), 'finish'], timeout=900, check=True)
        model = json.loads((work / 'prepared-ecmwf.json').read_bytes())['models']['ecmwf']
        if model['run'] != source['run'] or not maps_complete('ecmwf', model):
            return None

        def profile(name, limit):
            # The old profile has no snowfall. Its upper rows alone are reusable.
            if name == 'columns-ecmwf.json':
                return previous('columns-ecmwf-profile.json', limit)
            if name == 'prepared-ecmwf.json':
                return None
            return previous(name, limit)

        prepare_points(work, 'ecmwf', {}, 'finish', profile)
        columns = json.loads((work / 'columns-ecmwf.json').read_bytes())
        if not fully_prepared('ecmwf', model, columns):
            return None
        stage_previous('ecmwf', target, model, columns, lambda name, limit: (work / name).read_bytes())
        return model['run']


def keep_forecast(store, target, files):
    raw = existing(store, files, 'forecast.json', JSON_LIMIT)
    payload = json.loads(raw)
    validate_payload(payload, require_msm_pairs=True)
    def copy(item):
        _, _, layer, name = item
        (target / name).write_bytes(existing(store, files, name, bundle_limit(layer)))
    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(copy, bundle_references(payload)))
    (target / 'forecast.json').write_bytes(raw)


def advances(old, latest):
    times = old['times']
    return bool(latest and latest['run'] == old['run'] and len(latest['times']) > len(times)
                and latest['times'][:len(times)] == times)


def build(root, commit, phase):
    store, target = root / 'stored', root / 'snapshot'
    target.mkdir()
    config = json.loads((root / 'plan.json').read_bytes())
    models = config['models']
    previous = json.loads((root / 'previous.json').read_bytes())
    files = previous['files']
    forecast = target / 'forecast.json'
    from point_blocks import start_gfs
    def previous_asset(name, limit):
        if 'data/' + name in files:
            raw = existing(store, files, name, limit)
            if name.startswith('prepared-') and name.endswith('.json'):
                return unlinked(raw)
            return raw

    def gfs_columns():
        if 'gfs' in models:
            return start_gfs(target, models['gfs'], phase, previous_asset)

    def base():
        if phase == 'finish' and config['refresh']:
            cmd = [sys.executable, '-B', 'scripts/forecast.py', '--output', str(forecast),
                   '--commit', commit, '--force', '--reuse-dir', str(store)]
            try:
                if subprocess.run(cmd, timeout=630).returncode == 0:
                    return
            except subprocess.TimeoutExpired:
                pass
            print('Continuing with previous verified base files')
        keep_forecast(store, target, files)

    def regional():
        run = config['regional']
        if phase == 'finish' and run > config['previous_ec']:
            try:
                ifs_upper.stage(instant(run), target, ifs_upper.decoder('libaec.so.0'))
                return
            except RETRYABLE:
                print('Upper-air update incomplete; preserving the previous verified dataset')
        manifest = json.loads(existing(store, files, 'ifs-upper.json', 25_000))
        reused = ifs_upper.copy_previous(manifest, files, target, store)
        print('Reused verified ECMWF upper-air bytes', reused)

    def extract(key, wave):
        cmd = ['node', '--max-old-space-size=4096', 'scripts/prepare-latest.mjs',
               key, str(target), str(root / 'plan.json'), wave]
        try:
            status = subprocess.run(cmd, timeout=105 if wave == 'first' else 1800)
            if status.returncode:
                print(key, 'preparation incomplete; serving verified frames only')
        except subprocess.TimeoutExpired:
            print(key, 'preparation timed out; retaining checkpoint')

    def prepare(key):
        source = models.get(key)
        copy_frames(store, target, files, key, source and source['run'])
        if not source or not source['pending']:
            return
        if key == 'ecmwf':
            atmosphere.result()
        extract(key, phase)

    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=7) as pool:
        columns = pool.submit(gfs_columns)
        atmosphere = pool.submit(regional)
        ordinary = pool.submit(base)
        list(pool.map(prepare, DATASETS))
        ordinary.result()
        atmosphere.result()
        # A long upper-air conversion can overlap further arrivals on another
        # feed. Extend only the same initialization and keep prior frames.
        if phase == 'finish' and time.monotonic() - started >= 90:
            checks = {k: pool.submit(candidate, k, datetime.now(timezone.utc))
                      for k, m in models.items() if not m['complete']}
            extended = []
            for key, task in checks.items():
                try:
                    latest = task.result()
                except RETRYABLE:
                    continue
                old = models[key]
                if not advances(old, latest):
                    continue
                print(key, 'additional native times', len(latest['times']) - len(old['times']))
                old.update(latest)
                extended.append(key)
            if extended:
                save(root / 'plan.json', config)
                list(pool.map(lambda k: extract(k, 'first'), extended))
    payload = json.loads(forecast.read_bytes())
    regional_run = json.loads((target / 'ifs-upper.json').read_bytes())['run']
    more = config['regional'] > regional_run or config['refresh']
    for key in DATASETS:
        name = f'prepared-{key}.json'
        path = target / name
        source = models.get(key)
        model = json.loads(path.read_bytes())['models'][key] if path.exists() else None
        if model and model['run'] < payload['models'].get(key, {}).get('run', ''):
            path.unlink()
            model = None
        if not model and 'data/' + name in files:
            old = json.loads(existing(store, files, name, 160_000))['models'][key]
            minimum = regional_run if key == 'ecmwf' else payload['models'].get(key, {}).get('run', '')
            if old['run'] >= minimum:
                copy_frames(store, target, files, key, None)
                model = old
        if not source:
            continue
        kind = 'surface' if key == 'ecmwf' and source['run'] != config['regional'] else 'upper'
        count = sum(kind in f for f in model['frames'].values()) if model and model['run'] == source['run'] else 0
        more |= count < len(source['times'])
        print(key, source['run'], kind, count, '/', len(source['times']))
    from point_blocks import prepare_active_profile, prepare_points
    def points(key):
        try:
            pending = prepare_points(target, key, payload, phase, previous_asset,
                                     columns.result() if key == 'gfs' else None)
        except (OSError, subprocess.SubprocessError) as error:
            print('Point inputs unavailable', key, type(error).__name__)
            pending = True
        index = target / f'prepared-{key}.json'
        if not index.is_file():
            return pending
        active = json.loads(index.read_bytes())['models'][key]
        path = target / f'columns-{key}.json'
        current = json.loads(path.read_bytes()) if path.is_file() else None
        if fully_prepared(key, active, current):
            return pending
        retained = previous_complete(key, active['run'], previous_asset)
        paired = key == 'ecmwf' and regional_run < active['run']
        if paired and (not retained or retained[0]['run'] != regional_run):
            pending = True
            if phase == 'finish':
                try:
                    if bootstrap_ec(target, previous_asset):
                        return False
                except (OSError, subprocess.SubprocessError) as error:
                    print('Earlier ECMWF maps unavailable', type(error).__name__)
            # Keep an existing profile usable during the bootstrap, or in
            # case the earlier surface files are temporarily unavailable.
            if phase == 'finish' or 'data/columns-ecmwf-profile.json' in files:
                try:
                    prepare_active_profile(target, previous_asset)
                except (OSError, subprocess.SubprocessError) as error:
                    print('Earlier ECMWF profile unavailable', type(error).__name__)
        if retained:
            stage_previous(key, target, *retained, previous_asset)
        return pending or maps_complete(key, active)
    with ThreadPoolExecutor(max_workers=3) as pool:
        more |= any(list(pool.map(points, DATASETS)))
    if previous.get('humidityCap') != 100:
        refresh_ifs_humidity(target)
    output = root / 'artifact.tar'
    package(forecast, output, commit)
    with tarfile.open(output, 'r:') as archive:
        raw = archive.extractfile('./release.json').read()
    release = json.loads(raw)
    publish = release != previous
    if publish:
        # Only save assets actually present in the verified archive. The cache
        # is an optimization and never authorizes an unverified publication.
        fresh = root / 'verified'
        fresh.mkdir()
        for name in release['files']:
            if name.startswith('data/'):
                (target / Path(name).name).replace(fresh / Path(name).name)
        if store.exists():
            store.rename(root / 'retired')
        fresh.replace(store)
        signal('snapshot', sha256(raw).hexdigest())
    signal('publish', 'true' if publish else 'false')
    signal('more', 'true' if more else 'false')
    if more:
        print('More frames pending. Unprepared times retain direct source access.')


if __name__ == '__main__':
    operation, directory, sha = sys.argv[1:]
    root = Path(directory)
    if not re.fullmatch('[0-9a-f]{40}', sha):
        raise ValueError('Unexpected release revision')
    if operation == 'plan':
        plan(root, sha)
    elif operation in ('first', 'finish'):
        build(root, sha, operation)
    else:
        raise ValueError('Invalid forecast phase')

"""Independent first and completion waves for one model's data site."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import subprocess

import ifs_upper
import point_blocks as points
import site_jma
from forecast import MODELS, JSON_LIMIT, stamp, instant
from package_pages import prepared_assets, prepared_json
from update_maps import (DATASETS, RETRYABLE, candidate, copy_map_files,
                         fully_prepared, save, unlinked)


def inspect(key, previous):
    """Probe only this model. Do not let an incomplete native run go backwards."""
    if key not in DATASETS:
        raise ValueError('Unknown model')
    old = prepared_json(previous(f'prepared-{key}.json', 160_000))['models'][key]
    columns = json.loads(previous(f'columns-{key}.json', 900_000) or 'null')
    base = ''
    if key in MODELS:
        base = json.loads(previous('forecast.json', JSON_LIMIT))['models'][key]['run']
    air = ''
    if key == 'ecmwf':
        air = json.loads(previous('ifs-upper.json', 25000))['run']
    try:
        native = candidate(key, datetime.now(timezone.utc))
    except RETRYABLE:
        native = None
    if native and (native['run'] < max(old['run'], base, air) or
                   native['run'] == old['run'] and len(native['times']) < len(old['times'])):
        native = None
    if native and key == 'ecmwf' and native['run'] > air:
        try:
            ready = ifs_upper.latest_usable()
            if ready and stamp(ready) == native['run']:
                air = stamp(ready)
        except RETRYABLE:
            print('IFS pressure levels not ready; keeping the paired selection')
    if native:
        expected = 'surface' if key == 'ecmwf' and native['run'] > air else 'upper'
        frames = old['frames'] if native['run'] == old['run'] else {}
        pending = any(expected not in frames.get(t, {}) for t in native['times'])
        refresh = key in MODELS and native['complete'] and native['run'] > base
    else:
        pending = refresh = False

    missing = not columns or columns['run'] != old['run']
    if not missing:
        missing = columns['surface']['hours'] != list(points.available(key, old, False))
        if key != 'ecmwf' or old['run'] == air:
            upper = columns.get('upper', {}).get('hours', [])
            missing |= any(h not in upper and t <= old['times'][-1]
                           for h, t in points.available(key, old, True).items())
    return dict(native=native, air=air, pending=pending, refresh=refresh,
                changed=pending or refresh or missing, old=old)


def regional(target, requested, previous, finish):
    source = json.loads(previous('ifs-upper.json', 25000))
    # A short-lived source failure must not replace the working upper run.
    if finish and requested > source['run']:
        try:
            ifs_upper.stage(instant(requested), target, ifs_upper.decoder('libaec.so.0'))
            source = json.loads((target / 'ifs-upper.json').read_bytes())
            if source['run'] != requested:
                raise ValueError('Unexpected IFS cycle')
            return source['run']
        except RETRYABLE:
            print('Retaining previous IFS pressure levels')
            source = json.loads(previous('ifs-upper.json', 25000))
    _, _, names = ifs_upper.expected_assets(source)

    def copy(name):
        (target / name).write_bytes(previous(name, ifs_upper.MAX_FIELD_BYTES))
    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(copy, names))
    save(target / 'ifs-upper.json', source)
    return source['run']


def regional_assets(target):
    raw = (target / 'ifs-upper.json').read_bytes()
    run, times, names = ifs_upper.expected_assets(json.loads(raw))
    files = {'ifs-upper.json': raw}
    for name in names:
        path = target / name
        ifs_upper.validate_series(path, run, times)
        files[name] = path.read_bytes()
    if sum(map(len, files.values())) > ifs_upper.MAX_OUTPUT_BYTES:
        raise ValueError('IFS data exceeds regional allowance')
    print('Verified pressure levels', stamp(run), len(times), sum(map(len, files.values())))
    return files


def build(key, target, previous, phase, bootstrap=False):
    """Return validated public files. The catalog and live run share identical blocks."""
    if phase not in ('first', 'finish'):
        raise ValueError('Unknown preparation phase')
    finish = phase == 'finish'
    state = inspect(key, previous)
    old, source = state['old'], state['native']
    target.mkdir()
    maps = target / f'prepared-{key}.json'
    cols = target / f'columns-{key}.json'

    def reuse():
        copy_map_files(target, old, previous)
        maps.write_bytes(unlinked(previous(maps.name, 160_000)))

    def extract():
        if not source or source['run'] == old['run']:
            reuse()
        if source and state['pending']:
            plan = target.parent / 'plan.json'
            save(plan, dict(models={key: source}))
            try:
                subprocess.run(['node', '--max-old-space-size=4096', 'scripts/prepare-latest.mjs',
                                key, str(target), str(plan), phase], check=True,
                               timeout=1800 if finish else 105)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                print('Using only validated checkpoint frames')
        if not maps.exists():
            reuse()

    payload = {}
    air = ''
    if key == 'ecmwf':
        air = regional(target, state['air'], previous, finish)
    with ThreadPoolExecutor(max_workers=2) as pool:
        job = pool.submit(extract)
        column_job = None
        if key == 'gfs' and source:
            column_job = pool.submit(points.start_gfs, target, source, phase, previous)
        if key in MODELS:
            payload = site_jma.build(key, target, previous, finish and state['refresh'])
        job.result()
        gfs = column_job.result() if column_job else None
    model = prepared_json(maps.read_bytes())['models'][key]
    run = model['run']
    if run < old['run'] or run == old['run'] and not set(old['frames']) <= set(model['frames']):
        raise ValueError('Regressive map checkpoint')
    base = payload['models'][key]['run'] if payload else None
    files = prepared_assets(target, key, base, air or None)
    if payload:
        files.update(site_jma.assets(key, target))
    if key == 'ecmwf':
        files.update(regional_assets(target))
    # During migration copy the existing point solution exactly if its map
    # did not change. The general reader also reuses matching point blocks.
    prior = json.loads(previous(cols.name, 900_000) or 'null')
    unchanged = (model == old and prior and prior['run'] == run and
                 (fully_prepared(key, model, prior) or (bootstrap and not finish)))
    if unchanged:
        cols.write_bytes(previous(cols.name, 900_000))
        for domain in ('surface', 'upper'):
            if domain in prior:
                name = points.filename(prior[domain])
                (target / name).write_bytes(previous(name, points.LIM))
    else:
        points.prepare_points(target, key, payload, phase, previous, gfs)
    columns = prepared_json(cols.read_bytes())
    files.update(points.point_assets(target, key, model, air))
    complete = fully_prepared(key, model, columns)
    # While an EC run is incomplete keep the surface-first deployment.
    # Replacing the regional fields and rolling the full history must happen
    # together: publishing both long cycles separately could exceed 1 GB.
    if key == 'ecmwf' and finish and not complete and air == run:
        old_air = json.loads(previous('ifs-upper.json', 25000))['run']
        if old_air < run:
            print('Retaining the surface-first snapshot until all new IFS fields are verified')
            return None
    if air and air < run:
        print('Surface ahead of regional levels', run, air)
    more = not finish and (state['refresh'] or state['air'] > air or
                            not complete and state['changed'])
    print('Verified live selection', key, run, len(model['frames']), 'complete', complete)
    return files, model, complete, more

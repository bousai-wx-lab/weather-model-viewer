"""Build one JMA site's schema-4 forecasts and their content-addressed files."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import forecast as fc


def _validate(key, payload):
    fc.validate_payload(payload, only=key, require_msm_pairs=True)
    surface = payload['models'][key]
    if surface['layers'].get('revision') != fc.BUNDLE_REVISION or not payload['upper'][key]:
        raise ValueError('Missing current JMA surface or upper-air fields')
    if surface['run'] != payload['upper'][key][0]['run']:
        raise ValueError('Current JMA surface and upper-air runs differ')


def _previous(key, previous):
    raw = previous('forecast.json', fc.JSON_LIMIT)
    if raw is None:
        return {}
    payload = json.loads(raw)
    # Only the migration snapshot can contain both models. Never republish
    # the other site's metadata or retrieve its grids.
    if set(payload['models']) == set(fc.MODELS):
        fc.validate_payload(payload, require_msm_pairs=True)
        payload = {'schema': payload['schema'], **{
            field: {key: payload[field][key]} for field in ('models', 'history', 'upper')
        }}
    _validate(key, payload)
    return payload


def _refresh(key, old, work):
    now = datetime.now(timezone.utc)
    if key == 'msm':
        latest, history, upper = fc.refresh_msm(old, work, now)
    else:
        current = old.get('models', {}).get(key)
        cached = old.get('history', {}).get(key, [])
        latest = fc.refresh_model(key, current, work, now)
        upper = fc.refresh_upper(key, old.get('upper', {}).get(key, []), work, now)
        # Keep the previously verified pair if just one download succeeded.
        if not upper or upper[0]['run'] != latest['run']:
            if old:
                return old
            raise ValueError('No matched GSM initialization')
        history = fc.refresh_history(key, latest, [current, *cached] if current else cached, work)
    with ThreadPoolExecutor(max_workers=3) as pool:
        latest, *history = pool.map(lambda m: fc.refresh_rain_series(key, m, work), [latest, *history])
    payload = dict(schema=4, models={key: latest}, history={key: history}, upper={key: upper})
    _validate(key, payload)
    return payload


def build(key, target, previous, refresh):
    """Stage a single model, reusing only bundles authenticated by its index."""
    if key not in fc.MODELS:
        raise ValueError('Not a JMA site')
    old = _previous(key, previous)
    if not old and not refresh:
        raise ValueError('Missing previous JMA index')
    with TemporaryDirectory(dir=target.parent) as temp:
        work = Path(temp)
        payload = _refresh(key, old, work) if refresh else old

        def collect(reference):
            model_key, model, layer, name = reference
            path = work / name
            if not path.exists():
                raw = previous(name, fc.bundle_limit(layer))
                if raw is None:
                    raise ValueError('Missing referenced JMA grid')
                path.write_bytes(raw)
            fc.validate_bundle(path.read_bytes(), model_key, model, layer)
            return path

        with ThreadPoolExecutor(max_workers=4) as pool:
            paths = list(pool.map(collect, fc.bundle_references(payload)))
        if refresh:
            paths.extend(fc.add_pw_series(payload, work))
        _validate(key, payload)
        raw = (json.dumps(payload, separators=(',', ':')) + '\n').encode()
        if len(raw) > fc.JSON_LIMIT:
            raise ValueError('JMA forecast index exceeds size limit')
        # Only the point builder reads the pre-rounding samples. They are
        # never referenced by the release inventory.
        samples = work / fc.jma_filename(key, fc.instant(payload['models'][key]['run']))
        if samples.is_file():
            paths.append(samples)
        for path in paths:
            path.replace(target / path.name)
        (target / 'forecast.json').write_bytes(raw)
    return payload


def assets(key, target):
    """Revalidate precisely the public subset of the completed staging area."""
    def read(name, limit):
        path = target / name
        if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= limit:
            raise ValueError('Missing or invalid JMA asset')
        return path.read_bytes()

    files = {'forecast.json': read('forecast.json', fc.JSON_LIMIT)}
    payload = json.loads(files['forecast.json'])
    _validate(key, payload)
    for model_key, model, layer, name in fc.bundle_references(payload):
        raw = read(name, fc.bundle_limit(layer))
        fc.validate_bundle(raw, model_key, model, layer)
        files[name] = raw
    return files

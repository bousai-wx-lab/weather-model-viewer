"""Build a Pages archive from verified files and verify its contents again."""

from hashlib import sha256
from io import BytesIO
from pathlib import Path
import json
import re
import sys
import tarfile

from forecast import BUNDLE_REVISION, JSON_LIMIT, bundle_limit, bundle_references, validate_bundle, validate_payload
from privacy_gate import ROOT, scan_text, validate_binary_asset

STATIC = ('index.html', '404.html', 'style.css', 'app.js', 'map.js', 'basemap.js', 'layers.js', 'layer-stack.js', 'curve-editor.js',
          'overlays.js', 'index-grid.js', 'point-profile.js', 'cross-section.js', 'profile-thermodynamics.js', 'sounding-cursor.png',
          'boundaries.json', '3d-japan-coast.json', '3d-prefecture-borders.json', 'section-geography.js', 'section-geography.json',
          'bousai-wx-lab-icon.png', '.nojekyll', 'archive.js', 'volume-coast.js',
          'volume-cloud-cpu.js', 'volume-cloud-patterns.js', 'volume-clouds.js', 'volume-data.js', 'volume-ground.js', 'volume-buildings.js', 'volume-labels.js', 'volume-render.js', 'volume-canvas.js', 'volume-viewer.js',
          'volume-cloud-space.js', 'volume-gpu.js', 'volume-reprojection.js', 'volume-wind-colors.js',
          'volume-cloud-worker.js', 'volume-density.js', 'volume-ground-cpu.js', 'volume-ray.js',
          'upper-snow.js', 'terrain.json', 'draw-arrows.js', 'draw-arrow-presets.js', 'draw-arrow-presets-LICENSE.txt',
          'forecast-models.js',
          'om-codec/COPYING.txt', 'om-codec/worker.js', 'om-codec/reader.js',
          'om-codec/om_file_format.web.js', 'om-codec/om_file_format.web.wasm')


def record(data):
    return {'bytes': len(data), 'sha256': sha256(data).hexdigest()}


def package(forecast, output, commit):
    if not re.fullmatch(r'[a-f0-9]{40}', commit):
        raise ValueError('Invalid release commit')
    rules = json.loads((ROOT / 'release-allowlist.json').read_text())
    manifest = json.loads((ROOT / 'release-manifest.json').read_text())
    approved = {item['path']: item for item in manifest['files']}
    binaries = {item['path']: item for item in rules['allowed_binary_assets']}
    hosts = set(rules['allowed_external_hosts'])
    static_urls = {
        name: {'external_url': fragments['external_url']}
        for name, fragments in rules.get('allowed_browser_api_fragments', {}).items()
        if name in STATIC and 'external_url' in fragments
    }
    files = {}
    for name in STATIC:
        if name not in rules['allowed_files'] or (ROOT / name).is_symlink():
            raise ValueError('Unexpected Pages asset')
        data = (ROOT / name).read_bytes()
        if record(data) != {k: approved[name][k] for k in ('bytes', 'sha256')}:
            raise ValueError('Static asset verification failed')
        files[name] = data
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
    if ifs.exists():
        from ifs_upper import MAX_OUTPUT_BYTES, expected_assets, validate_series
        if ifs.is_symlink() or ifs.stat().st_size > 25_000:
            raise ValueError('Unexpected ECMWF manifest')
        manifest = ifs.read_bytes()
        run, times, names = expected_assets(json.loads(manifest))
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
    files['release.json'] = (json.dumps({
        'commit': commit,
        'files': {name: record(bytes_) for name, bytes_ in files.items()},
    }, sort_keys=True, separators=(',', ':')) + '\n').encode()
    directories = {'.', './data', './om-codec'}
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
        package(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3])
    except (OSError, ValueError, KeyError, TypeError, IndexError, tarfile.TarError):
        print('Pages archive rejected')
        raise SystemExit(1)
    print('Pages archive contents and metadata verified')

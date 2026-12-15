"""Prepare Japan-area pressure-level grids from ECMWF IFS Open Data."""

import argparse
import ctypes as c
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import struct
from urllib.error import HTTPError
from urllib.request import Request, urlopen

SOURCE = 'https://data.ecmwf.int/forecasts/'
LEVELS = (1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150, 100, 50, 10)
FIELDS = {
    't': ('temperature', 100), 'r': ('relative_humidity', 20),
    'u': ('wind_u_component', 50), 'v': ('wind_v_component', 50),
    'gh': ('geopotential_height', 10), 'w': ('vertical_velocity', 200),
}
SHAPE = (233, 283)
BBOX = 'BBOX[23.9,121.9,47.1,150.1]'
MAX_FIELD_BYTES = 12_000_000
MAX_OUTPUT_BYTES = 600_000_000
VIEWER = 'https://bousai-wx-lab.github.io/weather-model-viewer/'


class AecStream(c.Structure):
    _fields_ = [
        ('next_in', c.c_void_p), ('avail_in', c.c_size_t), ('total_in', c.c_size_t),
        ('next_out', c.c_void_p), ('avail_out', c.c_size_t), ('total_out', c.c_size_t),
        ('bits_per_sample', c.c_uint), ('block_size', c.c_uint), ('rsi', c.c_uint),
        ('flags', c.c_uint), ('state', c.c_void_p),
    ]


def decoder(library):
    decode = c.CDLL(library).aec_buffer_decode
    decode.argtypes = [c.POINTER(AecStream)]
    decode.restype = c.c_int
    return decode


def signed_scale(raw):
    value = int.from_bytes(raw)
    return -(value & 32767) if value & 32768 else value


def cut_grid(message, decode):
    import numpy as np

    if message[:4] != b'GRIB' or message[7] != 2 or message[-4:] != b'7777':
        raise ValueError('Expected GRIB2 message')
    sections = {}
    position = 16
    while position < len(message) - 4:
        length, section = struct.unpack_from('>IB', message, position)
        if length < 5 or position + length > len(message) - 4 or section in sections:
            raise ValueError('Invalid GRIB2 section')
        sections[section] = message[position:position + length]
        position += length
    grid, packing = sections[3], sections[5]
    first_lat, first_lon = struct.unpack_from('>II', grid, 46)
    if (len(grid) != 72 or grid[12:14] != b'\0\0' or grid[71] != 0
            or struct.unpack_from('>II', grid, 30) != (3600, 1801)
            or first_lat != 90_000_000 or first_lon not in (0, 180_000_000)
            or struct.unpack_from('>II', grid, 63) != (100_000, 100_000)
            or sections[6] != b'\0\0\0\x06\x06\xff'):
        raise ValueError('Unexpected ECMWF grid')
    if len(packing) != 25 or int.from_bytes(packing[9:11]) != 42:
        raise ValueError('Unexpected ECMWF data representation')
    points = int.from_bytes(packing[5:9])
    ref = struct.unpack_from('>f', packing, 11)[0]
    binary = signed_scale(packing[15:17])
    decimal = signed_scale(packing[17:19])
    bits, _, flags, block = packing[19:23]
    rsi = int.from_bytes(packing[23:25])
    if points != 3600 * 1801 or bits > 16:
        raise ValueError('Unexpected ECMWF packing parameters')
    if bits == 0:
        return np.full(SHAPE, ref * 10.0 ** -decimal, dtype=np.float32)
    dtype = np.dtype('u1' if bits <= 8 else '>u2' if flags & 4 else '<u2')
    unpacked = np.empty(points, dtype=dtype)
    encoded = sections[7][5:]
    input_buffer = c.c_char_p(encoded)
    stream = AecStream(c.cast(input_buffer, c.c_void_p), len(encoded), 0,
                       unpacked.ctypes.data, unpacked.nbytes, 0, bits, block, rsi, flags, None)
    if decode(c.byref(stream)) or stream.total_out != unpacked.nbytes:
        raise ValueError('Incomplete AEC decompression')
    start_column = (1219 - first_lon // 100_000) % 3600
    crop = unpacked.reshape(1801, 3600)[429:662, start_column:start_column + SHAPE[1]][::-1].astype(np.float32)
    return (ref + crop * 2.0 ** binary) * 10.0 ** -decimal


def url(run, hour):
    return SOURCE + f'{run:%Y%m%d/%Hz}/ifs/0p1/oper/{run:%Y%m%d%H}0000-{hour}h-oper-fc-pl'


def hours(run):
    return list(range(0, 145, 3)) + (list(range(150, 361, 6)) if run.hour % 12 == 0 else [])


def read_index(run, hour):
    with urlopen(url(run, hour) + '.index', timeout=30) as response:
        records = [json.loads(line) for line in response.read(300_000).splitlines()]
    fields = {}
    for record in records:
        param, level = record['param'], int(record['levelist'])
        if param not in FIELDS or level not in LEVELS:
            continue
        offset, length = record['_offset'], record['_length']
        if (param, level) in fields or record['date'] != run.strftime('%Y%m%d') or int(record['time']) != 100 * run.hour or (
                int(record['step']) != hour or record['levtype'] != 'pl'
                or not 0 <= offset < 600_000_000 or not 20 <= length <= MAX_FIELD_BYTES):
            raise ValueError('Unexpected ECMWF index entry')
        fields[param, level] = offset, length
    if set(fields) != {(param, level) for param in FIELDS for level in LEVELS}:
        raise ValueError('Incomplete ECMWF pressure levels')
    return fields


def fetch_ranges(address, items):
    ordered = sorted(items)
    expected = {offset: length for offset, length in ordered}
    ranges = ','.join(f'{offset}-{offset + length - 1}' for offset, length in ordered)
    limit = sum(expected.values()) + 1024 * len(expected)
    with urlopen(Request(address, headers={'Range': 'bytes=' + ranges}), timeout=45) as response:
        if response.status != 206:
            raise ValueError('ECMWF did not return partial data')
        body = response.read(limit + 1)
        content_type = response.headers.get('Content-Type', '')
        if len(body) > limit:
            raise ValueError('Oversized ECMWF range response')
        if len(items) == 1:
            offset, length = ordered[0]
            if not response.headers.get('Content-Range', '').startswith(f'bytes {offset}-{offset + length - 1}/'):
                raise ValueError('Unexpected ECMWF byte range')
            return {offset: body}
    boundary = re.fullmatch(r'multipart/byteranges; boundary=([\w-]+)', content_type)
    if not boundary:
        raise ValueError('Invalid ECMWF multipart response')
    marker = b'--' + boundary[1].encode()
    result = {}
    position = 0
    while (begin := body.find(marker + b'\r\n', position)) >= 0:
        header = begin + len(marker) + 2
        header_end = body.index(b'\r\n\r\n', header)
        match = re.search(rb'Content-Range: bytes (\d+)-(\d+)/\d+', body[header:header_end])
        if not match:
            raise ValueError('Missing ECMWF Content-Range')
        offset, final = map(int, match.groups())
        length = final - offset + 1
        position = header_end + 4 + length
        if expected.get(offset) != length or offset in result:
            raise ValueError('Invalid ECMWF multipart range')
        result[offset] = body[header_end + 4:position]
    if set(result) != set(expected):
        raise ValueError('Incomplete ECMWF multipart response')
    return result


def load_step(run, hour, decode, select=None):
    fields = read_index(run, hour)
    keys = list(fields) if select is None else select
    result = {}
    for start in range(0, len(keys), 12):
        group = keys[start:start + 12]
        messages = fetch_ranges(url(run, hour) + '.grib2', [fields[key] for key in group])
        for key in group:
            param, _ = key
            values = cut_grid(messages[fields[key][0]], decode)
            if param == 't':
                values -= 273.15
            if param == 'gh':
                values /= 9.80665  # Viewer converts this shared input convention back to metres.
            result[key] = values
    return result


def write_series(path, values, run, times, scale):
    import numpy as np
    from omfiles import OmFileWriter

    writer = OmFileWriter(str(path))
    root = writer.write_array(
        np.ascontiguousarray(values), chunks=[12, 12, min(12, len(times))],
        scale_factor=scale, compression='pfor_delta_2d_int16', name='data', children=[
            writer.write_scalar(int(run.timestamp()), name='forecast_reference_time'),
            writer.write_scalar(BBOX, name='crs_wkt'),
            writer.write_scalar('lat lon time', name='coordinates'),
            writer.write_array(np.array(times, dtype=np.int64), chunks=[len(times)], name='time'),
        ],
    )
    writer.close(root)


def stage(run, directory, decode):
    import numpy as np

    steps = hours(run)
    times = [int(run.timestamp()) + 3600 * step for step in steps]
    keys = [(param, level) for param in FIELDS for level in LEVELS]
    cubes = {key: np.empty((*SHAPE, len(steps)), dtype=np.float32) for key in keys}
    with ThreadPoolExecutor(max_workers=12) as workers:
        data = workers.map(lambda hour: load_step(run, hour, decode), steps)
        for index, fields in enumerate(data):
            for key, values in fields.items():
                cubes[key][:, :, index] = values
    directory.mkdir(parents=True, exist_ok=True)
    files = {}
    for param, level in keys:
        field, scale = FIELDS[param]
        name = f'{field}_{level}hPa'
        filename = f'ifs-{run:%Y%m%d%H}-{name}.om'
        write_series(directory / filename, cubes[param, level], run, times, scale)
        files[name] = filename
    manifest = {'run': run.strftime('%Y-%m-%dT%H:%MZ'), 'times': [
        datetime.fromtimestamp(t, timezone.utc).strftime('%Y-%m-%dT%H:%MZ') for t in times], 'files': files}
    (directory / 'ifs-upper.json').write_text(json.dumps(manifest, separators=(',', ':')) + '\n')


def expected_assets(manifest):
    run_text = manifest['run']
    run = datetime.fromisoformat(run_text)
    if run_text != run.strftime('%Y-%m-%dT%H:00Z') or run.minute or run.hour % 6 or run.utcoffset() != timedelta(0):
        raise ValueError('Invalid ECMWF initialization')
    times = [run + timedelta(hours=step) for step in hours(run)]
    if manifest['times'] != [time.strftime('%Y-%m-%dT%H:%MZ') for time in times]:
        raise ValueError('Invalid ECMWF forecast times')
    names = [f'{field}_{level}hPa' for field, _ in FIELDS.values() for level in LEVELS]
    paths = {name: f'ifs-{run:%Y%m%d%H}-{name}.om' for name in names}
    if manifest['files'] != paths:
        raise ValueError('Invalid ECMWF asset list')
    return run, [int(t.timestamp()) for t in times], list(paths.values())


def validate_series(path, run, times):
    from omfiles import OmFileReader

    if path.is_symlink() or not 20 <= path.stat().st_size <= MAX_FIELD_BYTES:
        raise ValueError('Invalid ECMWF regional file')
    with OmFileReader(str(path)) as reader:
        if tuple(reader.shape) != (*SHAPE, len(times)):
            raise ValueError('Invalid ECMWF regional grid shape')
        expected = {'forecast_reference_time': int(run.timestamp()), 'crs_wkt': BBOX, 'coordinates': 'lat lon time'}
        for name, value in expected.items():
            if reader.get_child_by_name(name).read_scalar() != value:
                raise ValueError('Invalid ECMWF regional metadata')
        if reader.get_child_by_name('time').read_array((slice(0, len(times)),)).tolist() != times:
            raise ValueError('Invalid ECMWF regional time coordinate')


def get_bytes(address, limit):
    with urlopen(address, timeout=35) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError('Unexpected ECMWF data size')
    return data


def previous_manifest():
    try:
        name = 'data/ifs-upper.json'
        release = json.loads(get_bytes(VIEWER + 'release.json', 500_000))['files']
        if name not in release:
            return None, None
        data = get_bytes(VIEWER + name, 25_000)
        if release[name] != {'bytes': len(data), 'sha256': sha256(data).hexdigest()}:
            raise ValueError('Published ECMWF manifest differs from release')
        manifest = json.loads(data)
        expected_assets(manifest)
        return manifest, release
    except HTTPError as error:
        if error.code != 404:
            raise
        return None, None


def latest_usable():
    surface = 'https://openmeteo.s3.amazonaws.com/data_spatial/ecmwf_ifs/'
    latest = json.loads(get_bytes(surface + 'latest.json', 100_000))
    newest = datetime.fromisoformat(latest['reference_time'])
    now = datetime.now(timezone.utc)
    if not timedelta(0) <= now - newest < timedelta(days=3) or newest.minute or newest.hour % 6:
        raise ValueError('Invalid latest IFS surface initialization')
    for offset in range(4):
        run = newest - timedelta(hours=6 * offset)
        try:
            metadata = latest if not offset else json.loads(get_bytes(
                surface + f'{run:%Y/%m/%d/%H00Z}/meta.json', 100_000))
            if metadata.get('completed') is not True or datetime.fromisoformat(metadata['reference_time']) != run:
                continue
            end = run + timedelta(hours=hours(run)[-1])
            if end not in [datetime.fromisoformat(t) for t in metadata['valid_times']]:
                continue
            read_index(run, hours(run)[-1])
            return run
        except HTTPError as error:
            if error.code != 404:
                raise
    return None


def reusable_bytes(path, reference, limit):
    """Only accept the exact bytes named by the current published release."""
    try:
        size = reference['bytes']
        if not 0 < size <= limit or path.is_symlink() or not path.is_file() or path.stat().st_size != size:
            return None
        with path.open('rb') as stream:
            raw = stream.read(size + 1)
    except OSError:
        return None
    if reference == {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}:
        return raw
    return None


def copy_previous(manifest, release, directory, reuse_dir=None):
    _, _, names = expected_assets(manifest)
    if reuse_dir is not None:
        if reuse_dir.resolve() == directory.resolve():
            raise ValueError('Keep the previous ECMWF data separate from the output')
        index = reuse_dir / 'ifs-upper.json'
        if reuse_dir.is_symlink() or reusable_bytes(index, release['data/ifs-upper.json'], 25_000) is None:
            reuse_dir = None

    def copy(name):
        reference = release['data/' + name]
        raw = reusable_bytes(reuse_dir / name, reference, MAX_FIELD_BYTES) if reuse_dir else None
        reused = raw is not None
        if not reused:
            raw = get_bytes(VIEWER + 'data/' + name, MAX_FIELD_BYTES)
            if reference != {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}:
                raise ValueError('Published ECMWF file differs from release')
        (directory / name).write_bytes(raw)
        return len(raw) if reused else 0

    with ThreadPoolExecutor(max_workers=8) as workers:
        reused = sum(workers.map(copy, names))
    (directory / 'ifs-upper.json').write_text(json.dumps(manifest, separators=(',', ':')) + '\n')
    return reused


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--run', type=datetime.fromisoformat)
    parser.add_argument('--library', default='libaec.so.0')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--probe', type=int)
    parser.add_argument('--check-update', action='store_true')
    parser.add_argument('--keep-published', action='store_true')
    parser.add_argument('--reuse-dir', type=Path,
                        help='Directory containing a previously verified ifs-upper.json and its OM files')
    args = parser.parse_args()
    if args.reuse_dir and (not args.keep_published or not args.output or args.check_update):
        parser.error('--reuse-dir requires --keep-published and --output')
    if args.check_update:
        previous, _ = previous_manifest()
        selected = latest_usable()
        if selected and (previous is None or selected > datetime.fromisoformat(previous['run'])):
            print(selected.strftime('%Y-%m-%dT%H:%MZ'))
    elif args.keep_published and args.output:
        previous, release = previous_manifest()
        if previous is None:
            raise ValueError('No previously deployed ECMWF upper-air dataset')
        reused = copy_previous(previous, release, args.output, args.reuse_dir)
        if args.reuse_dir:
            print(f'Reused {reused} verified ECMWF bytes')
    elif args.probe is not None and args.run:
        import numpy as np

        decode = decoder(args.library)
        a = load_step(args.run, args.probe, decode, select=[('t', 850), ('gh', 850), ('w', 850)])
        for key, value in a.items():
            print(key, value.shape, float(value[116, 180]), float(np.min(value)), float(np.max(value)))
    elif args.output is not None and args.run:
        stage(args.run, args.output, decoder(args.library))
    else:
        parser.error('--output or --probe is required')


if __name__ == '__main__':
    main()

import base64
import json
import tarfile
import unittest
import zlib
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import call, patch

import ifs_upper
from forecast import (
    BUNDLE_REVISION, UPPER, grid_window, instant,
    refresh_history, refresh_model, refresh_msm, refresh_upper, stamp, surface_fields,
    upper_fields, upper_hours, validate_bundle, validate_model, validate_payload, validate_upper,
)
from package_pages import STATIC, package, package_viewer, prepared_assets, prepared_times, record
from privacy_gate import ROOT, scan_text


class ArrivalTests(unittest.TestCase):
    def test_gfs_interrupted_source_keeps_partial_profile(self):
        import point_blocks as points
        run = '2026-06-01T12:00Z'
        times = prepared_times('gfs', instant(run))[:5]
        model = dict(run=run, times=times, frames={t: dict(upper={}) for t in times})
        data = json.dumps(dict(models=dict(gfs=model))).encode()
        columns = dict(key='gfs', run=run, version=1,
                       surface=dict(hours=list(points.available('gfs', model, False)), sha='a'*64),
                       upper=dict(hours=[0, 3, 6, 9], sha='b'*64))
        cache = {'columns-gfs.json': json.dumps(columns).encode(), 'prepared-gfs.json': data,
                 points.filename(columns['upper']): b'air', points.filename(columns['surface']): b'ground'}
        with TemporaryDirectory() as d, patch.object(points, 'verify_part') as verify, patch.object(points, 'point_cells', return_value=[]):
            out = Path(d)
            (out / 'prepared-gfs.json').write_bytes(data)
            points.prepare_points(out, 'gfs', {}, 'finish', lambda name, limit: cache[name])
            self.assertEqual(verify.call_count, 2)
            self.assertEqual(json.loads((out / 'columns-gfs.json').read_bytes())['upper'], columns['upper'])
            self.assertEqual((out / points.filename(columns['upper'])).read_bytes(), b'air')

    def test_previous_requires_both_domains_full_period_and_point_hours(self):
        from point_blocks import available
        from update_maps import fully_prepared, previous_complete, unlinked
        for key in ('msm', 'gsm', 'ecmwf', 'gfs'):
            with self.subTest(key=key):
                run = '2026-06-01T12:00Z'
                times = prepared_times(key, instant(run))
                frames = {t: dict(surface={}, upper={}, period={}) for t in times}
                del frames[run]['period']
                model = dict(run=run, times=times, frames=frames)
                index = dict(version=1, key=key, run=run, snow=True, precision='point',
                             surface=dict(hours=list(available(key, model, False))),
                             upper=dict(hours=list(available(key, model, True))))
                self.assertTrue(fully_prepared(key, model, index))
                self.assertFalse(fully_prepared(key, model, dict(index, snow=False)))
                self.assertFalse(fully_prepared(key, model, dict(index, upper={'hours': [0]})))
                self.assertFalse(fully_prepared(key, model, dict(index, run=times[1])))
                self.assertFalse(fully_prepared(key, dict(model, times=times[:-1]), index))
                for kind in ('period', 'upper', 'surface'):
                    last = frames[times[-1]]
                    saved = last.pop(kind)
                    self.assertFalse(fully_prepared(key, model, index))
                    last[kind] = saved
                # If two successive arrivals are partial, retain only the
                # last complete run. A finished outgoing run supersedes it.
                partial = dict(run='2026-06-01T18:00Z', times=[], frames={})
                raw = json.dumps(dict(version=1, models={key: partial}, previousRun=run)).encode()
                self.assertNotIn('previousRun', json.loads(unlinked(raw)))
                older = json.dumps(dict(version=1, models={key: model})).encode()
                assets = {f'prepared-{key}.json': raw, f'prepared-{key}-previous.json': older,
                          f'columns-{key}-previous.json': json.dumps(index).encode()}
                def read(name, limit):
                    return assets.get(name)
                self.assertEqual(previous_complete(key, '2026-06-02T00:00Z', read), (model, index))
                self.assertIsNone(previous_complete(key, run, read))
                assets[f'prepared-{key}.json'] = older
                assets[f'columns-{key}.json'] = assets.pop(f'columns-{key}-previous.json')
                self.assertEqual(previous_complete(key, partial['run'], read), (model, index))

    def test_space_pressure_keeps_completed_selection_and_newest_timetable(self):
        from package_pages import publish_previous
        with TemporaryDirectory() as work:
            run = '2026-06-01T18:00Z'
            times = prepared_times('ecmwf', instant(run))[:3]
            frames = {t: {'surface': {'sha': str(n)}} for n,t in enumerate(times)}
            model = dict(run=run, times=times, frames=frames)
            name = 'prepared-ecmwf.json'
            files = {'data/' + name: json.dumps(dict(version=1, models={'ecmwf': model})).encode(),
                     'data/prepared-ecmwf-previous.json': b'previous'}
            files.update({f'data/prepared-{n}.bin': bytes(200) for n in range(3)})
            old = '2026-06-01T12:00Z'
            publish_previous(Path(work), files, {'ecmwf': old}, sum(map(len, files.values()))-50)
            out = json.loads(files['data/' + name])
            self.assertEqual((Path(work) / name).read_bytes(), files['data/' + name])
            self.assertEqual(out['previousRun'], old)
            self.assertEqual(out['models']['ecmwf']['times'], times)
            self.assertEqual(list(out['models']['ecmwf']['frames']), times[:2])
            self.assertEqual(files['data/prepared-ecmwf-previous.json'], b'previous')
            self.assertNotIn('data/prepared-2.bin', files)

    def test_extend_only_the_identical_cycle_and_prefix(self):
        from update_maps import advances
        old = dict(run='2026-12-16T00:00Z', times=['a', 'b'])
        self.assertTrue(advances(old, dict(old, times=['a', 'b', 'c'])))
        for other in [None, old, dict(old, times=['a', 'c', 'd']),
                      dict(run='2026-12-16T06:00Z', times=['a', 'b', 'c'])]:
            self.assertFalse(advances(old, other))

    def test_first_gap_and_upper_brackets(self):
        from update_maps import paired_times
        run = instant('2026-12-15T12:00Z')
        times = [stamp(run + timedelta(hours=h)) for h in range(7)]
        for key in ['msm', 'gfs']:
            surface = {'valid_times': times}
            self.assertEqual(paired_times(key, run, [surface, {'valid_times': times[::3][:2]}]), times[:4])
            self.assertEqual(paired_times(key, run, [{'valid_times': times[:2] + times[3:]},
                                                    {'valid_times': times[::3]}]), times[:2])

    def test_advance_before_latest_marker(self):
        import update_maps
        now = instant('2026-12-15T15:00Z')
        old = {'reference_time': '2026-12-15T06:00Z'}
        new = {'reference_time': '2026-12-15T12:00Z', 'variables': ['precipitation'],
               'completed': False, 'valid_times': ['2026-12-15T12:00Z','2026-12-15T13:00Z']}
        with patch('update_maps.fetch', side_effect=[json.dumps(old), json.dumps(new)]):
            self.assertEqual(update_maps.candidate('ecmwf', now),
                             dict(run=new['reference_time'], times=new['valid_times'], complete=False))


class PointColumnTests(unittest.TestCase):
    @unittest.skipUnless(find_spec('numpy'), 'requires numerical runtime')
    def test_humidity_limit_and_missing_values(self):
        import numpy as np
        from forecast import cap_humidity, jma_column, quantize, MISSING
        from update_maps import humidity_tenths, update_humidity_plane
        from package_pages import prepared_values
        values = np.array([0, 98.4, 100, 100.15, 105.45, -1, np.nan, np.inf], dtype='float32')
        expected = [0, 984, 1000, 1000, 1000, MISSING, MISSING, MISSING]
        self.assertEqual(humidity_tenths(values).tolist(), expected)
        self.assertEqual(quantize(cap_humidity(values), 0, 100, 10).tolist(), expected)
        for key in ('msm', 'gsm'):
            def source(name):
                return values if name.startswith('relative_humidity_') else np.zeros_like(values)
            cells = jma_column(key, list(range(len(values))), source)
            self.assertEqual(cells[:, UPPER[key][3].index(850), 1].tolist(), expected)
        names = ['u_850', 'upper_humidity_850', 'v_850']
        header = json.dumps({'names': names}).encode() + b'\n'
        packed = zlib.compress(header + bytes(3 * 2 * values.size))
        new = update_humidity_plane(packed, values.reshape(2, 4))
        fields = prepared_values(zlib.decompress(new)[len(header):], names, 4, 2)
        self.assertEqual(fields['upper_humidity_850'].tolist(), expected)
        self.assertFalse(fields['v_850'].any() or fields['u_850'].any())
        self.assertEqual(new, update_humidity_plane(new, values.reshape(2, 4)))

    @unittest.skipUnless(find_spec('numpy'), 'requires numerical runtime')
    def test_round_before_map_quantization(self):
        import numpy as np
        from forecast import jma_column
        def read(name):
            # Values at the half-unit boundary differ under map round-to-even.
            value = {'relative_humidity_600hPa': 76.25, 'geopotential_height_300hPa': 948.3870849609375}
            return np.array([value.get(name, np.nan)], dtype='float32')
        row = jma_column('gsm', [0], read)
        levels = UPPER['gsm'][3]
        self.assertEqual(row[0, levels.index(600), 1], 763)
        self.assertEqual(row[0, levels.index(300), 4], 9301)
        self.assertEqual(row[0, levels.index(500), 2], -32768)


class PagesTests(unittest.TestCase):
    def test_every_approved_browser_module_is_packaged(self):
        rules = json.loads((ROOT / 'release-allowlist.json').read_text())
        expected = {name for name in rules['allowed_files'] if name.endswith('.js')}
        self.assertEqual({name for name in STATIC if name.endswith('.js')}, expected)

    def test_viewer_contains_only_display_assets_and_their_inventory(self):
        commit = 'a' * 40
        with TemporaryDirectory() as work:
            path = Path(work) / 'artifact.tar'
            package_viewer(path, commit)
            with tarfile.open(path) as archive:
                names = {item.name.removeprefix('./') for item in archive if item.isfile()}
                self.assertEqual(names, {*STATIC, 'release.json'})
                self.assertFalse(any(name.startswith('./data') for name in archive.getnames()))
                release = json.load(archive.extractfile('./release.json'))
                self.assertEqual(release, {'commit': commit, 'files': {
                    name: record((ROOT / name).read_bytes()) for name in STATIC
                }})

    def test_viewer_rejects_forecast_assets(self):
        with TemporaryDirectory() as work, patch('package_pages.STATIC', ('data/forecast.json',)):
            path = Path(work) / 'artifact.tar'
            with self.assertRaisesRegex(ValueError, 'Unexpected Pages asset'):
                package_viewer(path, 'a' * 40)
            self.assertFalse(path.exists())

    def test_archive_keeps_the_approved_license_with_its_source_links(self):
        # Exercise static asset verification without fetching forecast bundles.
        with (
            TemporaryDirectory() as work,
            patch('package_pages.validate_payload'),
            patch('package_pages.bundle_references', return_value=()),
        ):
            forecast_file = Path(work) / 'forecast.json'
            forecast_file.write_text(json.dumps({
                'schema': 4, 'models': {'gsm': {'layers': {'revision': BUNDLE_REVISION}}},
                'upper': {'gsm': [{}]},
            }))
            archive_file = Path(work) / 'pages.tar'
            package(forecast_file, archive_file, '0' * 40)
            with tarfile.open(archive_file) as archive:
                name = 'draw-arrow-presets-LICENSE.txt'
                self.assertEqual(archive.extractfile('./' + name).read(), (ROOT / name).read_bytes())


class PreparedAssetsTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.index = self.root / 'prepared-gsm.json'
        self.run, self.end = '2026-06-01T00:00Z', '2026-06-01T06:00Z'
        self.grid = grid_window('gsm')[0]
        self.frame = {}
        self.model = {'run': self.run, 'times': [self.run, self.end], 'frames': {self.end: self.frame}}
        self.store('surface', dict(pressure=10000, u=-31, v=22, cloud_total=75,
                                   temperature=-3, humidity=836, rain=7))
        self.store('period', dict(rain=7, snow_input=-3))
        if find_spec('numpy') is None:
            # The CI contract job runs before the pinned numerical runtime.
            self.enterContext(patch('package_pages.prepared_values'))

    def store(self, kind, values, suffix=b'', **override):
        header = dict(version=1, key='gsm', run=self.run, end=self.end,
                      grid=self.grid, kind=kind, names=list(values))
        header.update(override)
        raw = bytearray(json.dumps(header).encode() + b'\n')
        width, height = self.grid[4:]
        for value in values.values():
            for shift in (0, 8):
                raw.extend((bytes([(value >> shift) & 255]) + bytes(width - 1)) * height)
        data = zlib.compress(raw + suffix)
        digest = sha256(data).hexdigest()
        (self.root / f'prepared-{digest}.bin').write_bytes(data)
        self.frame[kind] = {'sha': digest, 'bytes': len(data)}

    def verify(self, **options):
        self.index.write_text(json.dumps({'version': 1, 'models': {'gsm': self.model}}))
        return prepared_assets(self.root, 'gsm', **options)

    def test_partial_release_allows_only_referenced_assets_of_this_run(self):
        (self.root / ('prepared-' + 'a' * 64 + '.bin')).write_bytes(b'not published')
        names = {'prepared-' + ref['sha'] + '.bin' for ref in self.frame.values()}
        self.assertEqual(set(self.verify(minimum_run=self.run)), names | {self.index.name})
        with self.assertRaises(ValueError):
            self.verify(minimum_run=self.end)
        with self.assertRaises(ValueError):
            self.verify(budget=50)
        self.model['times'] = [self.run, '2026-06-01T12:00Z']
        with self.assertRaises(ValueError):
            self.verify()

    def test_hash_filename_and_decoded_selection(self):
        ref = self.frame['surface']
        for invalid in ('../unexpected', True):
            self.frame['surface'] = dict(ref, sha=invalid)
            with self.assertRaises(ValueError):
                self.verify()
        self.frame['surface'] = ref
        for override in ({'run': self.end}, {'grid': self.grid[::-1]},
                         {'names': ['rain', 'rain']}, {'suffix': b'x'}):
            self.store('period', dict(rain=7, snow_input=-3), **override)
            with self.assertRaises(ValueError):
                self.verify()
        self.store('period', dict(rain=6, snow_input=-3))
        with self.assertRaisesRegex(ValueError, 'differs from period'):
            self.verify()
        path = self.root / ('prepared-' + ref['sha'] + '.bin')
        path.write_bytes(bytes(ref['bytes']))
        with self.assertRaisesRegex(ValueError, 'hash'):
            self.verify()

    @unittest.skipUnless(find_spec('numpy'), 'requires the numerical build runtime')
    def test_out_of_bounds_period_value(self):
        self.store('period', dict(rain=-1, snow_input=-3))
        with self.assertRaisesRegex(ValueError, 'grid values'):
            self.verify()

    def test_variable_steps_are_native(self):
        run = instant(self.run)
        for key, steps in [('ecmwf', [89, 90, 93, 96]), ('gfs', [119, 120, 123, 126])]:
            times = prepared_times(key, run)
            self.assertEqual(times[steps[0]:steps[0] + 4], [stamp(run + timedelta(hours=h)) for h in steps])
        self.assertEqual(prepared_times('ecmwf', run)[109], stamp(run + timedelta(hours=150)))


class IFSReuseTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(ifs_upper, 'FIELDS', {'t': ('temperature', 100)}))
        self.enterContext(patch.object(ifs_upper, 'LEVELS', (850, 500)))
        self.enterContext(patch.object(ifs_upper, 'hours', return_value=[0]))
        self.cache = Path(self.enterContext(TemporaryDirectory()))
        self.output = Path(self.enterContext(TemporaryDirectory()))
        run = '2026-06-01T00:00Z'
        names = {f'temperature_{p}hPa': f'ifs-2026060100-temperature_{p}hPa.om' for p in ifs_upper.LEVELS}
        self.manifest = {'run': run, 'times': [run], 'files': names}
        self.files = {name: name.encode() for name in names.values()}
        self.files['ifs-upper.json'] = (json.dumps(self.manifest, separators=(',', ':')) + '\n').encode()
        self.release = {'data/' + name: record(raw) for name, raw in self.files.items()}
        for name, raw in self.files.items():
            (self.cache / name).write_bytes(raw)
        self.fetch = self.enterContext(patch.object(
            ifs_upper, 'get_bytes', side_effect=lambda url, limit: self.files[url.rsplit('/', 1)[-1]]))

    def copy(self):
        reused = ifs_upper.copy_previous(self.manifest, self.release, self.output, self.cache)
        for name, raw in self.files.items():
            self.assertEqual((self.output / name).read_bytes(), raw)
        return reused

    def test_no_field_downloads_for_matching_data(self):
        self.assertEqual(self.copy(), sum(len(self.files[name]) for name in self.manifest['files'].values()))
        self.fetch.assert_not_called()

    def test_only_missing_or_modified_field_is_downloaded(self):
        name, other = self.manifest['files'].values()
        path = self.cache / name
        for problem in ('missing', 'changed'):
            with self.subTest(problem=problem):
                if problem == 'missing':
                    path.unlink()
                else:
                    path.write_bytes(b'?' * len(self.files[name]))
                self.assertEqual(self.copy(), len(self.files[other]))
                self.fetch.assert_called_once_with(ifs_upper.VIEWER + 'data/' + name, ifs_upper.MAX_FIELD_BYTES)
                self.fetch.reset_mock()

    def test_wrong_run_and_corrupt_replacement_cannot_be_used(self):
        index = 'ifs-upper.json'
        (self.cache / index).write_bytes(self.files[index].replace(b'00:00Z', b'06:00Z'))
        self.assertEqual(self.copy(), 0)
        self.assertEqual(self.fetch.call_count, 2)
        self.fetch.side_effect = lambda url, limit: b'corrupt'
        with self.assertRaisesRegex(ValueError, 'differs from release'):
            self.copy()


class ForecastTests(unittest.TestCase):
    def setUp(self):
        self.models = {}
        for key, interval in (('msm', 1), ('gsm', 6)):
            grid, _, _ = grid_window(key)
            self.models[key] = {
                'run': '2026-06-01T00:00Z', 'interval': interval, 'grid': grid,
                'frames': [{'end': f'2026-06-01T{interval:02}:00Z', 'cells': [grid[4] * grid[5], 15]}],
            }

    def test_source_intervals_and_grids(self):
        validate_payload({'schema': 1, 'models': self.models})
        self.assertGreater(self.models['msm']['grid'][4], self.models['gsm']['grid'][4])

    def test_reject_wrong_times_intervals_and_cell_counts(self):
        original = self.models['gsm']
        with self.assertRaises(ValueError):
            validate_model('gsm', dict(original, interval=1))
        with self.assertRaises(ValueError):
            validate_model('gsm', dict(original, frames=[{'end': '2026-06-01T01:00Z', 'cells': original['frames'][0]['cells']}]))
        with self.assertRaises(ValueError):
            validate_model('gsm', dict(original, frames=[{'end': '2026-06-01T06:00Z', 'cells': [1, 15]}]))

    def test_history_retains_verified_distinct_runs_when_archive_is_unavailable(self):
        def prior(key, hours):
            current = self.models[key]
            run = instant(current['run']) - timedelta(hours=hours)
            return dict(current, run=stamp(run), frames=[{
                'end': stamp(run + timedelta(hours=current['interval'])),
                'cells': current['frames'][0]['cells'],
            }])

        past = {key: [prior(key, offset), prior(key, 2 * offset)] for key, offset in [('msm', 3), ('gsm', 6)]}
        ref = {'revision': BUNDLE_REVISION, 'sha256': '0' * 64, 'bytes': 300}
        for key, current_model in self.models.items():
            for model in [current_model, *past[key]]:
                model['layers'] = ref
        current = {'schema': 3, 'models': self.models, 'history': past}
        validate_payload(current)
        now = datetime(2026, 6, 1, tzinfo=timezone.utc) + timedelta(hours=4)
        with patch('forecast.source_frames', side_effect=OSError) as upstream:
            for key, model in self.models.items():
                self.assertEqual(refresh_model(key, model, None, now), model)
                self.assertEqual(refresh_history(key, model, past[key], None), past[key])
            self.assertEqual(upstream.call_count, 2)
        with self.assertRaises(ValueError):
            validate_payload(dict(current, history=dict(past, msm=past['msm'][::-1])))

    def test_layer_bundle_integrity_matches_the_frame_times_and_grid(self):
        model = self.models['gsm']
        size = model['grid'][4] * model['grid'][5] * 2
        valid = base64.b64encode(zlib.compress(bytes(size))).decode()
        bundle = {'schema': 1, 'model': 'gsm', 'run': model['run'],
                  'ends': [model['frames'][0]['end']], 'fields': dict.fromkeys(surface_fields('gsm'), valid)}

        def verify(revision):
            raw = json.dumps(bundle).encode()
            model['layers'] = {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}
            if revision != 1:
                model['layers']['revision'] = revision
            validate_bundle(raw, 'gsm', model)

        verify(BUNDLE_REVISION)
        del bundle['fields']['humidity']
        with self.assertRaises(ValueError):
            verify(BUNDLE_REVISION)
        bundle['fields'] = dict.fromkeys(surface_fields('gsm', 1), valid)
        verify(1)
        bundle['fields'] = dict.fromkeys(surface_fields('gsm', 2), valid)
        verify(2)
        bundle['fields'] = dict.fromkeys(surface_fields('gsm'), valid)
        bundle['fields']['u'] = base64.b64encode(zlib.compress(bytes(size + 2))).decode()
        with self.assertRaises(ValueError):
            verify(BUNDLE_REVISION)

    def test_surface_weather_additions_match_the_model(self):
        for key in ('msm', 'gsm'):
            with self.subTest(key=key):
                model = self.models[key]
                size = model['grid'][4] * model['grid'][5] * 2
                valid = base64.b64encode(zlib.compress(bytes(size))).decode()
                fields = dict.fromkeys(surface_fields(key), valid)
                self.assertTrue({'cloud_total', 'cloud_high', 'cloud_mid', 'cloud_low'} <= set(fields))
                self.assertEqual('shortwave' in fields, key == 'msm')
                bundle = {'schema': 1, 'model': key, 'run': model['run'],
                          'ends': [model['frames'][0]['end']], 'fields': fields}

                def verify():
                    raw = json.dumps(bundle).encode()
                    model['layers'] = {'revision': BUNDLE_REVISION, 'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}
                    validate_bundle(raw, key, model)

                verify()
                if key == 'msm':
                    del fields['shortwave']
                else:
                    fields['shortwave'] = valid
                with self.assertRaises(ValueError):
                    verify()

    def test_private_paths_and_email_detected(self):
        self.assertTrue(scan_text('sample', '/' + 'Users' + '/example/sample', set(), set()))
        self.assertTrue(scan_text('sample', 'member' + '@' + 'example.invalid', set(), set()))

    def test_rain_series_requires_every_native_accumulation_window(self):
        model = self.models['gsm']
        grid_size = model['grid'][4] * model['grid'][5]
        bundle = {
            'schema': 1, 'model': 'gsm', 'run': model['run'],
            'ends': ['2026-06-01T06:00Z', '2026-06-01T12:00Z'],
            'rain': base64.b64encode(zlib.compress(bytes(grid_size * 2 * 2))).decode(),
        }

        def verify():
            raw = json.dumps(bundle).encode()
            model['rain_series'] = {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}
            validate_model('gsm', model)
            validate_bundle(raw, 'gsm', model, 'rain')

        verify()
        bundle['ends'][1] = '2026-06-01T18:00Z'
        with self.assertRaises(ValueError):
            verify()

    def test_upper_levels_and_bundle_match_the_model_pressure_and_humidity(self):
        ref = {'sha256': '0' * 64, 'bytes': 300}
        run = instant('2026-06-01T03:00Z')
        model = {'run': stamp(run), 'interval': 3, 'grid': grid_window('msm', upper=True)[0],
                 'frames': [{'end': stamp(run + timedelta(hours=hour))} for hour in upper_hours('msm', run)],
                 'levels': {str(level): ref for level in UPPER['msm'][3]}}
        validate_upper('msm', model)
        self.assertIn('975', model['levels'])
        self.assertNotEqual(model['grid'], grid_window('msm')[0])
        with self.assertRaises(ValueError):
            validate_upper('msm', dict(model, frames=model['frames'][1:]))
        size = model['grid'][4] * model['grid'][5] * len(model['frames']) * 2
        valid = base64.b64encode(zlib.compress(bytes(size))).decode()
        for level in (250, 300):
            with self.subTest(level=level):
                fields = dict.fromkeys(upper_fields(level), valid)
                self.assertEqual('upper_humidity' in fields, level == 300)
                bundle = {'schema': 2, 'model': 'msm', 'level': level, 'run': model['run'],
                          'ends': [frame['end'] for frame in model['frames']], 'fields': fields}

                def verify():
                    raw = json.dumps(bundle).encode()
                    model['levels'][str(level)] = {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}
                    validate_bundle(raw, 'msm', model, level)

                verify()
                bundle['level'] = 500
                with self.assertRaises(ValueError):
                    verify()

        with patch('forecast.upper_source', side_effect=OSError):
            self.assertEqual(refresh_upper('msm', [model], None, run), [model])

    def msm_pair(self, run):
        ref = {'sha256': '0' * 64, 'bytes': 300}
        old_surface = self.models['msm']
        surface = dict(old_surface, run=stamp(run), layers=dict(ref, revision=BUNDLE_REVISION), frames=[{
            'end': stamp(run + timedelta(hours=1)), 'cells': old_surface['frames'][0]['cells'],
        }])
        upper = {'run': stamp(run), 'interval': 3, 'grid': grid_window('msm', upper=True)[0],
                 'frames': [{'end': stamp(run + timedelta(hours=hour))} for hour in upper_hours('msm', run)],
                 'levels': {str(level): ref for level in UPPER['msm'][3]}}
        return surface, upper

    def test_msm_retains_previous_pair_if_either_side_arrives_early(self):
        old_run = instant('2026-06-01T03:00Z')
        new_run = instant('2026-06-01T06:00Z')
        now = new_run + timedelta(hours=4)
        old_surface, old_upper = self.msm_pair(old_run)
        new_surface, new_upper = self.msm_pair(new_run)
        previous = {'models': {'msm': old_surface}, 'upper': {'msm': [old_upper]}}
        surface_ends = [new_run + timedelta(hours=1)]
        upper_ends = [new_run]
        for surface_run, upper_run in [(old_run, new_run), (new_run, old_run), (new_run, new_run)]:
            with self.subTest(surface=surface_run, upper=upper_run):
                with (patch('forecast.source_frames', return_value=('jma_msm', surface_run, surface_ends)),
                      patch('forecast.upper_source', return_value=(upper_run, upper_ends)),
                      patch('forecast.download_model', return_value=new_surface) as download_surface,
                      patch('forecast.download_upper', return_value=new_upper) as download_upper):
                    result = refresh_msm(previous, None, now)
                    if surface_run == upper_run:
                        self.assertEqual(result, (new_surface, [old_surface], [new_upper, old_upper]))
                        download_surface.assert_called_once_with('msm', 'jma_msm', new_run, surface_ends, None)
                        download_upper.assert_called_once_with('msm', new_run, upper_ends, None)
                    else:
                        self.assertEqual(result, (old_surface, [], [old_upper]))
                        download_surface.assert_not_called()
                        download_upper.assert_not_called()

    def test_msm_uses_the_newest_shared_cycle_when_a_cycle_was_missed(self):
        old_run = instant('2026-06-01T03:00Z')
        shared_run = instant('2026-06-01T06:00Z')
        newer_run = instant('2026-06-01T09:00Z')
        now = newer_run + timedelta(hours=4)
        old_surface, old_upper = self.msm_pair(old_run)
        surface, upper = self.msm_pair(shared_run)
        previous = {'models': {'msm': old_surface}, 'upper': {'msm': [old_upper]}}
        with (patch('forecast.source_frames', return_value=('jma_msm', shared_run, [shared_run])),
              patch('forecast.upper_source', side_effect=[(newer_run, [newer_run]), (shared_run, [shared_run])]) as source,
              patch('forecast.download_model', return_value=surface),
              patch('forecast.download_upper', return_value=upper) as download_upper):
            self.assertEqual(refresh_msm(previous, None, now), (surface, [old_surface], [upper, old_upper]))
            self.assertEqual(source.call_args_list, [call('msm', now), call('msm', now, shared_run)])
            download_upper.assert_called_once_with('msm', shared_run, [shared_run], None)

    def test_msm_migrates_a_split_release_and_keeps_the_pair_if_a_download_fails(self):
        old_run = instant('2026-06-01T03:00Z')
        new_run = instant('2026-06-01T06:00Z')
        now = new_run + timedelta(hours=4)
        old_surface, old_upper = self.msm_pair(old_run)
        new_surface, new_upper = self.msm_pair(new_run)
        gsm = dict(self.models['gsm'], layers=old_surface['layers'])
        previous = {'schema': 4, 'models': {'msm': old_surface, 'gsm': gsm},
                    'history': {'msm': [], 'gsm': []}, 'upper': {'msm': [new_upper, old_upper], 'gsm': []}}
        validate_payload(previous)
        with self.assertRaisesRegex(ValueError, 'MSM Surface and Upper'):
            validate_payload(previous, require_msm_pairs=True)

        with (patch('forecast.source_frames', return_value=('jma_msm', new_run, [new_run])),
              patch('forecast.upper_source', return_value=(new_run, [new_run])),
              patch('forecast.download_model', side_effect=OSError),
              patch('forecast.download_upper') as download_upper):
            self.assertEqual(refresh_msm(previous, None, now), (old_surface, [], [old_upper]))
            download_upper.assert_not_called()

        paired = dict(previous, upper={'msm': [old_upper], 'gsm': []})
        validate_payload(paired, require_msm_pairs=True)
        with (patch('forecast.source_frames', return_value=('jma_msm', new_run, [new_run])),
              patch('forecast.upper_source', return_value=(new_run, [new_run])),
              patch('forecast.download_model', return_value=new_surface),
              patch('forecast.download_upper', side_effect=OSError)):
            self.assertEqual(refresh_msm(paired, None, now), (old_surface, [], [old_upper]))


if __name__ == '__main__':
    unittest.main()

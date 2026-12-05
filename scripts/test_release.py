import base64
import json
import unittest
import zlib
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from unittest.mock import patch

from forecast import (
    BUNDLE_REVISION, UPPER, grid_window, instant,
    refresh_history, refresh_model, refresh_upper, stamp, surface_fields,
    upper_fields, upper_hours, validate_bundle, validate_model, validate_payload, validate_upper,
)
from privacy_gate import scan_text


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


if __name__ == '__main__':
    unittest.main()

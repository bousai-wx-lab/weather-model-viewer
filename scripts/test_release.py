import base64
import json
import unittest
import zlib
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from unittest.mock import patch

from forecast import BUNDLE_REVISION, LAYERS, grid_window, instant, refresh, stamp, validate_bundle, validate_model, validate_payload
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
            self.assertEqual(refresh(current, None, now), current)
            self.assertEqual(upstream.call_count, 2)
        with self.assertRaises(ValueError):
            validate_payload(dict(current, history=dict(past, msm=past['msm'][::-1])))

    def test_layer_bundle_integrity_matches_the_frame_times_and_grid(self):
        model = self.models['gsm']
        size = model['grid'][4] * model['grid'][5] * 2
        valid = base64.b64encode(zlib.compress(bytes(size))).decode()
        bundle = {'schema': 1, 'model': 'gsm', 'run': model['run'],
                  'ends': [model['frames'][0]['end']], 'fields': dict.fromkeys(LAYERS, valid)}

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
        verify(1)
        bundle['fields']['humidity'] = valid
        bundle['fields']['u'] = base64.b64encode(zlib.compress(bytes(size + 2))).decode()
        with self.assertRaises(ValueError):
            verify(BUNDLE_REVISION)

    def test_private_paths_and_email_detected(self):
        self.assertTrue(scan_text('sample', '/' + 'Users' + '/example/sample', set(), set()))
        self.assertTrue(scan_text('sample', 'member' + '@' + 'example.invalid', set(), set()))


if __name__ == '__main__':
    unittest.main()

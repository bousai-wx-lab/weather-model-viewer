import unittest

from forecast import grid_window, validate_model, validate_payload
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

    def test_private_paths_and_email_detected(self):
        self.assertTrue(scan_text('sample', '/' + 'Users' + '/example/sample', set(), set()))
        self.assertTrue(scan_text('sample', 'member' + '@' + 'example.invalid', set(), set()))


if __name__ == '__main__':
    unittest.main()

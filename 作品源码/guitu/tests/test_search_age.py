from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import guard  # noqa: E402
import risk  # noqa: E402


HOME = "116.470400,39.995200"


class SearchAreaAgeTest(unittest.TestCase):
    def test_search_area_expands_with_silent_interval(self):
        fresh = risk.search_area(HOME, 90, 60, 0)
        silent = risk.search_area(HOME, 90, 60, 1800)
        self.assertEqual(fresh["minutes"], 10.0)
        self.assertEqual(silent["minutes"], 40.0)
        self.assertGreater(silent["r_outer"], fresh["r_outer"])
        self.assertGreater(silent["r_core"], fresh["r_core"])

    def test_refresh_recomputes_area_without_network(self):
        area = risk.search_area(HOME, 90, 60, 0)
        state = {
            "status": "out",
            "elder": {"location": HOME, "updated_ts": 1000},
            "search": area,
            "candidates": [],
        }
        changed = guard._refresh_search_area_age(state, 2800)
        self.assertTrue(changed)
        self.assertEqual(state["search"]["disconnected_min"], 30.0)
        self.assertEqual(state["search"]["r_outer"], 2400)

    def test_snapshot_exposes_age_and_persisted_expansion(self):
        area = risk.search_area(HOME, 90, 60, 0)
        state = {
            "version": 2,
            "status": "out",
            "elder": {"location": HOME, "updated_ts": 1000, "inside": False,
                      "distance_m": 1000, "battery": 50},
            "search": area,
            "candidates": [],
            "volunteers": [], "events": [], "sim": {},
            "home": {"location": HOME, "radius": 800, "name": "home"},
            "profile": {}, "family": {}, "anchors": [], "stations": [],
            "weather": {}, "weatherInfo": {}, "trail": [],
            "devices": {"watch": {}}, "mode": "mock", "outing": None,
            "guide": {}, "risk": {}, "prediction": [], "route_home": None,
            "updated": "test", "phrase": "test",
        }
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "state.json")
            with open(path, "w", encoding="utf-8") as fh:
                json.dump(state, fh)
            with guard.bind_state_file(path):
                with patch.object(guard, "clock", return_value=2800):
                    snap = guard.snapshot()
            self.assertEqual(snap["last_report_age_s"], 1800.0)
            self.assertEqual(snap["search"]["disconnected_min"], 30.0)
            self.assertEqual(snap["search"]["r_outer"], 2400)


if __name__ == "__main__":
    unittest.main()

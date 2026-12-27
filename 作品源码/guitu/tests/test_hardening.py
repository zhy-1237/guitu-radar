from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import amap  # noqa: E402
import guard  # noqa: E402


HOME = "116.470400,39.995200"


class HardeningRegressionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmp.name, "state.json")
        self.ctx = guard.bind_state_file(self.path)
        self.ctx.__enter__()
        guard.setup(HOME, offline=True, reset_demo=True)

    def tearDown(self):
        self.ctx.__exit__(None, None, None)
        self.tmp.cleanup()

    def test_found_by_or_returning_blocks_repeat_dispatch_without_event(self):
        state = guard.load_state()
        state["status"] = "escalated"
        state["elder"]["location"] = HOME
        state["found_by"] = "青年志愿者「陈同学」"
        for volunteer in state["volunteers"]:
            volunteer["status"] = "idle"
        guard.save_state(state)
        before = len(guard.load_state()["events"])
        result = guard.dispatch()
        after = guard.load_state()
        self.assertEqual(result["dispatch"]["selected_count"], 0)
        self.assertTrue(result["dispatch"]["blocked"])
        self.assertIn("不再重复派单", result["dispatch"]["message"])
        self.assertEqual(len(after["events"]), before)
        self.assertTrue(all(v["status"] == "idle" for v in after["volunteers"]))

        after["found_by"] = ""
        after["returning"] = True
        guard.save_state(after)
        result = guard.dispatch()
        self.assertEqual(result["dispatch"]["blocked_reason"], "returning")
        self.assertEqual(result["dispatch"]["selected_count"], 0)

    def test_dispatch_fallback_distinguishes_empty_pool_and_unknown_location(self):
        state = guard.load_state()
        state["status"] = "escalated"
        for volunteer in state["volunteers"]:
            volunteer["status"] = "accepted"
        guard.save_state(state)
        empty = guard.dispatch()
        self.assertIn("没有可再次派单的空闲守护者", empty["dispatch"]["message"])

        state = guard.load_state()
        for volunteer in state["volunteers"]:
            volunteer["status"] = "idle"
        state["elder"]["location"] = None
        guard.save_state(state)
        unknown = guard.dispatch()
        self.assertIn("当前位置未知", unknown["dispatch"]["message"])

    def test_trail_meta_discloses_visible_cap(self):
        for i in range(125):
            lon, lat = amap.offset(116.4704, 39.9952, 90, 100 + i * 3)
            guard.handle_location(amap.fmt(lon, lat), offline=True, source="test")
        snapshot = guard.snapshot()
        meta = snapshot["trailMeta"]
        self.assertTrue(meta["truncated"])
        self.assertGreaterEqual(meta["total"], 121)
        self.assertEqual(meta["visible_count"], meta["limit"])
        self.assertEqual(len(snapshot["trail"]), meta["visible_count"])

    def test_active_help_survives_radius_change_into_geofence(self):
        location = amap.fmt(*amap.offset(116.4704, 39.9952, 90, 500))
        state = guard.load_state()
        state["home"]["radius"] = 300
        state["elder"].update({"location": location, "inside": False, "distance_m": 500})
        state["status"] = "escalated"
        state["help"] = {"time": "12:00", "first_time": "12:00", "count": 1}
        state["guide"] = {"mode": "wait", "text": "您先在安全的地方歇一歇。电话响了就接。"}
        state["outing"] = {"exit_ts": 1}
        guard.save_state(state)

        snapshot = guard.update_profile(radius=800)

        self.assertTrue(snapshot["elder"]["inside"])
        self.assertEqual(snapshot["status"], "escalated")
        self.assertTrue(snapshot["help"])
        self.assertEqual(snapshot["guide"]["mode"], "wait")
        self.assertEqual(snapshot["guide"]["text"], "您先在安全的地方歇一歇。电话响了就接。")

    def test_weather_recompute_does_not_clear_active_help_or_wait_guide(self):
        location = amap.fmt(*amap.offset(116.4704, 39.9952, 90, 500))
        state = guard.load_state()
        state["home"]["radius"] = 800
        state["elder"].update({"location": location, "inside": True, "distance_m": 500})
        state["status"] = "escalated"
        state["help"] = {"time": "12:00", "first_time": "12:00", "count": 1}
        state["guide"] = {"mode": "wait", "text": "您先在安全的地方歇一歇。电话响了就接。"}

        guard._recompute_weather_state(state)

        self.assertEqual(state["status"], "escalated")
        self.assertTrue(state["help"])
        self.assertEqual(state["guide"]["mode"], "wait")
        self.assertEqual(state["guide"]["text"], "您先在安全的地方歇一歇。电话响了就接。")

    def test_demo_track_exposes_partial_progress(self):
        guard.simulate("reset", offline=True)
        state = guard.load_state()
        state["sim"]["recorded_path"] = True
        state["sim"]["path"] = list(amap.snapshot_meta()["sim_path"])
        state["sim"]["progress_index"] = 1
        state["sim"]["index"] = 1
        guard.save_state(state)
        track = guard.corrected_track(None, True)
        self.assertTrue(track["partial"])
        self.assertTrue(track["truncated"])
        self.assertEqual(track["visible_count"], len(track["points"]))
        self.assertGreater(track["progress_ratio"], 0)
        self.assertLess(track["progress_ratio"], 1)

    def test_watch_copy_keeps_distance_numbers_off_elder_screen(self):
        state = {
            "devices": {"watch": {"bound": True, "wearing": True, "battery": 18}},
            "status": "out",
            "elder": {"inside": False, "distance_m": 1226},
            "guide": {"relative": "front", "relative_text": "前方", "landmark": "老菜市场"},
        }
        screen = guard._watch_snapshot(state)["watch"]["screen"]
        self.assertEqual(screen["sub"], "家人能看到位置")
        self.assertNotRegex(json.dumps(screen, ensure_ascii=False), r"\d+\s*米")


if __name__ == "__main__":
    unittest.main()

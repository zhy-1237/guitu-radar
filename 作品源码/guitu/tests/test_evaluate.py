"""从命令行验证评估输出与同种子可复现性。"""
from datetime import datetime
from pathlib import Path
import os
import random
from statistics import median
import json
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import evaluate


class EvaluationSmokeTest(unittest.TestCase):
    def test_cli_output_matches_in_utc_and_beijing(self):
        with tempfile.TemporaryDirectory(prefix="guitu_eval_") as folder:
            outputs = []
            for tz, hour in (("UTC0", 0), ("CST-8", 8)):
                out = Path(folder) / tz
                env = dict(os.environ, TZ=tz)
                code = (f"import time; assert time.localtime(1796515200).tm_hour == {hour}; "
                        "import runpy; runpy.run_path('tools/evaluate.py', run_name='__main__')")
                subprocess.run([sys.executable, "-B", "-X", "utf8", "-c", code,
                                "--seed", "2026", "--n", "3", "--out", str(out)],
                               cwd=ROOT, env=env, check=True, timeout=30, capture_output=True)
                outputs.append((out / "eval_report.json").read_bytes())
            self.assertEqual(outputs[0], outputs[1])
        result = json.loads(outputs[0].decode("utf-8"))
        self.assertEqual(result["n_per_class"], 3)
        self.assertEqual(set(result["escalation"]), {"500", "800", "1000"})
        self.assertEqual(set(result["boundary"]), set(result["escalation"]))
        self.assertEqual(len(result["ablation"]["800"]), 8)
        self.assertIn("35/60", result["threshold_sensitivity"]["800"])
        self.assertEqual(result["anchor_prediction"]["5"]["all"]["top2"]["n"], 2)
        self.assertEqual(result["search"]["0"]["30"]["all"]["outer_hit"]["n"], 3)
        self.assertEqual(result["quota"]["calls_observed_online"], 0)
        self.assertEqual(result["quota"]["scenarios"]["mixed_stress"]["n"], 6)
        self.assertTrue(result["quota"]["trace"])
        self.assertIn("local", {row["source"] for row in result["quota"]["trace"]})

        self.assertEqual(result["reproduction"]["scene_timezone"], "UTC+08:00")
        self.assertGreaterEqual(len(result["sensitivity"]["by_seed"]), 5)
        self.assertEqual(result["sensitivity"]["one_factor_at_a_time"]["battery_missing"]["lost_upgraded"],
                         result["ablation"]["800"]["battery"]["lost_upgraded"])

    def test_first_crossing_cannot_match_later_exit(self):
        first = evaluate.Crossing(10.0, 14.0, 100.0)
        rows = [(True, {800: first}, {800: 101}), (True, {800: first}, {800: 13}),
                (False, {800: first}, {}), (False, {800: first}, {800: 9}), (False, {}, {800: 20})]
        result = evaluate.boundary(rows, 800)["all"]
        self.assertEqual((result["detected"]["hits"], result["detected"]["n"]), (1, 4))
        self.assertEqual(result["delay_s"]["p50"], 3)
        self.assertTrue(all(count == 1 for count in result["unmatched"].values()))

    def test_scene_clock_and_paired_bootstrap(self):
        scene = evaluate.Scene(evaluate.amap.snapshot())
        trip = evaluate.make_trip(scene, random.Random(2026), True, 0)
        local = datetime.fromtimestamp(trip.start, evaluate.BJT)
        self.assertEqual(local.date().isoformat(), "2026-12-06")
        expected = 12 if local.hour >= 20 else 8 if (local.hour, local.minute) >= (16, 30) else 0
        self.assertEqual(evaluate.risk._hour_factor(trip.start)[0], expected)
        self.assertEqual(evaluate.bootstrap_ci([5] * 8, median), [5, 5])
        self.assertIsNone(evaluate.bootstrap_ci([], median))

    def test_replay_exercises_live_outing_and_weather_ttl(self):
        scene = evaluate.Scene(evaluate.amap.snapshot())
        trip = evaluate.make_trip(scene, random.Random(2026), True, 0)
        trip.reports = []
        for t, distance in ((0, 1000), (30, 1040), (180, 1090), (190, 1220), (1200, 1220)):
            loc = evaluate.amap.fmt(*evaluate.amap.offset(scene.lon, scene.lat, 90, distance))
            trip.reports.append(evaluate.Point(t, loc, evaluate.amap.dist(scene.home, loc)))
        result = evaluate.quota_replay(scene, [trip], 800)
        totals = result["scenarios"]["lost_only"]["totals"]
        # At 30 s the distinct geocode coordinate is still throttled. At 180 s
        # and after the 130 m move, the transport is reached again.
        self.assertEqual(totals["reverse"], 3)
        self.assertEqual(totals["search"], 3)
        self.assertEqual(totals["weather"], 0)  # 守护模式用今日实况：MCP maps_weather 主路径，30 分钟缓存
        self.assertEqual(totals["trace_create"], 1)
        self.assertEqual(totals["mcp"], 3)  # initialize + tools/list + maps_weather 各一次
        self.assertGreater(totals["fence"], 0)
        self.assertTrue(any(row["source"] == "cache" for row in result["trace"]))



class RecordedBacktestTest(unittest.TestCase):
    def test_fixed_backtest_matches_committed_json(self):
        import eval_backtest
        expected = Path(ROOT / "data" / "eval" / "backtest_1206.json").read_text(encoding="utf-8")
        actual = json.dumps(eval_backtest.run(), ensure_ascii=False, indent=2) + "\n"
        self.assertEqual(actual, expected)

    def test_key_backtest_conclusions(self):
        result = json.loads((ROOT / "data" / "eval" / "backtest_1206.json").read_text(encoding="utf-8"))
        original = result["original"]
        self.assertEqual(original["first_wri_ge_60_minute"], 17)
        self.assertEqual(original["first_hard_rule_minute"], 20)
        self.assertEqual(original["minutes_difference_wri_minus_hard"], -3)
        self.assertEqual(len(original["minute_rows"]), 26)
        sunny, near, turnback = result["counterfactuals"]
        self.assertIsNone(sunny["first_wri_ge_60_minute"])
        self.assertEqual(sunny["first_hard_rule_minute"], 20)
        self.assertFalse(near["upgraded"])
        self.assertFalse(turnback["upgraded"])
        self.assertTrue(all(row.get("origin") == "derived/synthetic" for row in (sunny, near, turnback)))

if __name__ == "__main__":
    unittest.main()

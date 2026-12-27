"""Regression checks for WRI anchor scoring and published evaluation content."""
from __future__ import annotations

import json
import sys
import unittest
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import risk


def assess_anchor(distance_m: int, match: int) -> float:
    result = risk.assess(
        distance_m=1200, radius=800, inside=False, outside_s=600,
        motion_info={"radial_mpm": 20, "stationary_s": 0},
        now=1796576400, weather={"weather": "晴", "temperature": "20"},
        battery=100,
        top_anchor={"name": "测试锚点", "distance_m": distance_m, "match": match},
    )
    return next(f["points"] for f in result["factors"] if f["key"] == "anchor")


class EvalContentTest(unittest.TestCase):
    def test_anchor_score_grows_as_distance_closes_at_fixed_match(self):
        scores = [assess_anchor(distance, 75) for distance in (1200, 600, 300, 1)]
        self.assertEqual(scores, sorted(scores))
        self.assertEqual(scores[-1], 8)

    def test_anchor_requires_direction_match_and_nonzero_distance(self):
        self.assertEqual(assess_anchor(300, 59), 0)
        self.assertEqual(assess_anchor(0, 100), 0)
        self.assertEqual(assess_anchor(300, 90), 8)

    def test_demo_wri_does_not_fall_after_anchor_evidence_appears(self):
        import guard
        story = guard.demo_story()
        scores = [story["steps"][i]["risk"]["score"] for i in range(21, 28)]
        anchors = [next(f["points"] for f in story["steps"][i]["risk"]["factors"]
                        if f["key"] == "anchor") for i in range(21, 28)]
        # 接近锚点后锚点因子不再被距离门限清零；方向吻合度回落（第 23 步 89%→70%）时 WRI 可如实起伏。
        self.assertTrue(all(a > 0 for a in anchors), anchors)
        self.assertGreaterEqual(scores[1], scores[0])
        self.assertGreaterEqual(scores[-1], scores[0])

    def test_published_report_is_current_and_exposes_both_error_costs(self):
        report = json.loads((ROOT / "data/eval/eval_report.json").read_text(encoding="utf-8"))
        result = report["escalation"]["800"]
        self.assertEqual(result["lost_upgraded"]["hits"], 250)
        paired = result["hard_only"]["delay_vs_baseline_paired_min"]
        self.assertEqual(paired["n"], 175)
        self.assertEqual(paired["p50"], 5.3667)
        self.assertEqual(paired["ci95_median"], [3.45, 6.75])
        self.assertEqual(result["normal_upgraded"]["hits"], 28)
        self.assertEqual(report["threshold_sensitivity"]["800"]["35/60"]["lost_upgraded"]["hits"], 250)
        landing = (ROOT / "web/landing.html").read_text(encoding="utf-8")
        self.assertIn("150 \u8d9f\u672a\u5347\u7ea7\u4e2d\uff0c122 \u8d9f", landing)
        self.assertNotIn("152 \u8d9f\u672a\u5347\u7ea7", landing)

    def test_privacy_content_covers_consent_retention_and_share_controls(self):
        landing = (ROOT / "web/landing.html").read_text(encoding="utf-8")
        proposal = (ROOT.parent / "docs/方案文档-归途雷达.md").read_text(encoding="utf-8")
        for term in ("单独同意", "保存期限", "水印", "撤回"):
            self.assertIn(term, landing)
            self.assertIn(term, proposal)


    def test_same_distance_weather_time_contrast_matches_risk_model(self):
        tz = timezone(timedelta(hours=8))
        base = dict(
            distance_m=1100, radius=800, inside=False, outside_s=600,
            motion_info={"radial_mpm": 20, "stationary_s": 0}, battery=100,
            top_anchor={"name": "测试锚点", "distance_m": 300, "match": 90},
        )
        sunny_noon = risk.assess(
            **base, now=datetime(2026, 12, 6, 12, tzinfo=tz).timestamp(),
            weather={"weather": "晴", "temperature": "18"},
        )
        snow_dusk = risk.assess(
            **base, now=datetime(2026, 12, 6, 18, tzinfo=tz).timestamp(),
            weather={"weather": "大雪", "temperature": "0"},
        )
        self.assertEqual((sunny_noon["score"], snow_dusk["score"]), (30, 48))

    def test_public_content_does_not_reuse_stale_overall_advance_claim(self):
        docs = ROOT.parent / "docs"
        proposal = (docs / "方案文档-归途雷达.md").read_text(encoding="utf-8")
        video = (docs / "录屏脚本-归途雷达.md").read_text(encoding="utf-8")
        landing = (ROOT / "web/landing.html").read_text(encoding="utf-8")
        self.assertNotIn("5.1 分钟", proposal + video + landing)
        self.assertIn("共同升级样本提前中位 5.4 分钟", proposal)
        self.assertIn("62.5%", video)
        self.assertIn("37.5%", video)

    def test_real_station_poi_is_not_presented_as_partner_service(self):
        docs = ROOT.parent / "docs"
        video = (docs / "录屏脚本-归途雷达.md").read_text(encoding="utf-8")
        landing = (ROOT / "web/landing.html").read_text(encoding="utf-8")
        self.assertNotIn("假设该店已签约", video)
        self.assertIn("不承诺门店合作或接待", video)
        self.assertIn("真实 POI", landing)
        self.assertIn("合作关系未验证", landing)

    def test_capability_display_is_status_driven(self):
        landing = (ROOT / "web/landing.js").read_text(encoding="utf-8")
        self.assertIn("api?.verifiedToday === true", landing)
        self.assertIn("本实例今日成功调用记录", landing)
        self.assertIn("接入数量不代表实测成功", landing)
        self.assertIn("线上实测台账暂不可用", landing)
        self.assertIn("it.verified === true", landing)
        self.assertIn("it.implemented === true", landing)
        self.assertIn("状态待核", landing)
        html = (ROOT / "web/landing.html").read_text(encoding="utf-8")
        self.assertIn('id="capabilityEvidence"', html)
        for group in ("web", "falcon", "jsapi"):
            self.assertIn(f'data-cap-status="{group}"', html)
        self.assertIn("apiStatus", landing)
        self.assertNotIn("实时模式真实调用", html)

    def test_weather_mode_discloses_live_vs_forecast_and_recomputes(self):
        js = (ROOT / "web/guard.js").read_text(encoding="utf-8")
        html = (ROOT / "web/guard.html").read_text(encoding="utf-8")
        self.assertIn("live.source === 'mcp'", js)
        self.assertIn("wxLiveTitle", js)
        self.assertIn(r"\u4eca\u65e5\u5929\u6c14\u9884\u62a5", js)
        self.assertIn(r"\u4eca\u65e5\u5929\u6c14\u5b9e\u51b5", js)
        self.assertIn('id="wxLiveTitle"', html)
        self.assertIn("_recompute_weather_state(state)", (ROOT / "guard.py").read_text(encoding="utf-8"))

    def test_dispatch_and_capability_claims_match_the_demo(self):
        docs = ROOT.parent / "docs"
        for name in ("方案文档", "录屏脚本", "答辩PPT大纲"):
            text = (docs / f"{name}-归途雷达.md").read_text(encoding="utf-8")
            with self.subTest(name=name):
                self.assertNotRegex(text, r"【待核|【出处待补|最近的?\s*[3三]\s*位|明文方式")
                for term in ("10 分钟", "陈同学", "/helper", "/station"):
                    self.assertIn(term, text)
        for p in (docs / "配图").glob("0[49]-*.html"):
            with self.subTest(file=p.name):
                text = p.read_text(encoding="utf-8")
                self.assertIn("候选驿站", text)
                self.assertNotRegex(text, r"守护驿站|最近\s*3\s*位")


if __name__ == "__main__":
    unittest.main(verbosity=2)

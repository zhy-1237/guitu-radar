from __future__ import annotations
import os
import time
import sys
import inspect
import http.client
import subprocess
import json
import threading
import tempfile
import io
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path
import unittest
from unittest.mock import patch
from http.server import ThreadingHTTPServer
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import amap
import lab
import mcp_server
import app
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import eval_search
import record_lab_presets


class LabContractTests(unittest.TestCase):
    def test_presets_have_complete_result(self):
        for item in lab.presets():
            result = lab.preset("test", item["id"])
            self.assertEqual(result["mode"], "recorded")
            self.assertEqual(result["externalCalls"], 0)
            self.assertIsNotNone(result)
            for key in ("sceneId", "mode", "generatedAt", "input", "grid", "segments", "plan", "pipeline", "model", "notices"):
                self.assertIn(key, result)
            self.assertTrue(result["segments"])
            self.assertTrue(all(step.get("recordedAt") for step in item["pipeline"]))
            self.assertTrue(all(0 <= s["poa"] <= 1 and "sweepMin" in s for s in result["segments"]))
            self.assertTrue(all(r["kind"] in ("home", "anchor") for r in result["routes"]))
            self.assertEqual(sorted(f["t"] for f in result["grid"]["frames"]), [f["t"] for f in result["grid"]["frames"]])
            curve = result["plan"]["curve"]
            self.assertEqual(curve[-1]["min"], 240.0)
            self.assertTrue(all(0 <= point["min"] <= 240 and point["min"] == round(point["min"], 1)
                                for point in curve))
            visible_ids = {segment["id"] for segment in result["segments"]}
            assigned_ids = {segment for team in result["plan"]["assign"] for segment in team["segmentIds"]}
            self.assertLessEqual(assigned_ids, visible_ids)
        beijing = next(item for item in lab.presets() if item["id"] == "beijing")
        self.assertEqual(beijing["input"]["weather"], {"text": "大雪", "temperature": 0.0, "source": "snapshot"})
        weather_step = next(step for step in beijing["pipeline"] if step["id"] == "weather-1")
        self.assertEqual(weather_step["recordedAt"], "2026-12-06T17:09:16+08:00")
        self.assertTrue(any("WRI" in notice and "行进趋势" in notice for notice in beijing["notices"]))

    def test_recorded_walk_routes_and_anchor_distances_match(self):
        for scene in lab.presets():
            walks = [step for step in scene["pipeline"] if step.get("title") == "步行路线"]
            routes = scene.get("routes") or []
            self.assertEqual(len(walks), len(routes), scene["id"])
            for anchor in scene["input"].get("anchors") or []:
                self.assertGreaterEqual(amap.dist(scene["input"]["lastSeen"], anchor["location"]), 300,
                                        (scene["id"], anchor["name"]))
            if scene["id"] != "beijing":
                self.assertCountEqual([step["params"]["target"] for step in walks],
                                      [route["to"] for route in routes], scene["id"])
                origin = amap.point(scene["input"]["lastSeen"])
                bearings = []
                for anchor in scene["input"]["anchors"]:
                    distance = amap.dist(scene["input"]["lastSeen"], anchor["location"])
                    self.assertGreaterEqual(distance, 600, (scene["id"], anchor["name"]))
                    self.assertLessEqual(distance, 2000, (scene["id"], anchor["name"]))
                    bearings.append(amap.bearing(*origin, *amap.point(anchor["location"])))
                self.assertLessEqual(min(abs((bearing - scene["input"]["headingDeg"] + 180) % 360 - 180)
                                         for bearing in bearings), 60, scene["id"])
                separation = abs((bearings[0] - bearings[1] + 180) % 360 - 180)
                self.assertGreaterEqual(separation, 55, scene["id"])

    def test_record_script_dry_run_is_cwd_independent_and_offline(self):
        script = Path(record_lab_presets.__file__).resolve()
        with tempfile.TemporaryDirectory() as other_cwd:
            completed = subprocess.run(
                [sys.executable, "-X", "utf8", str(script), "--city", "shanghai", "--dry-run"],
                cwd=other_cwd, capture_output=True, text=True, encoding="utf-8", timeout=15,
            )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn("dry-run OK shanghai", completed.stdout)

    def test_record_failure_leaves_existing_file_untouched(self):
        origin = "121.465700,31.229600"
        rows = [
            {"name": "人民公园", "location": "121.475700,31.229600"},
            {"name": "静安公园", "location": "121.465700,31.238600"},
        ]
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "lab_presets.json"
            target.write_bytes(b"existing presets must survive")
            with patch.object(record_lab_presets.lab, "PRESETS", target), \
                    patch.object(record_lab_presets.app, "web_key", return_value="test-key"), \
                    patch.object(record_lab_presets.amap, "around", return_value=rows), \
                    patch.object(record_lab_presets.lab, "collect", side_effect=RuntimeError("fixture failure")):
                with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    result = record_lab_presets.main(["--city", "shanghai"])
            self.assertEqual(result, 2)
            self.assertEqual(target.read_bytes(), b"existing presets must survive")

    def test_update_is_full_recompute_and_reversible(self):
        item = lab.presets()[0]
        result = lab.preset("test", item["id"])
        token = result["sceneId"]
        a = lab.result(lab.recall("test", token), token, {"searched": [{"id": "F6", "pod": .7}]})
        b = lab.result(lab.recall("test", token), token, {"searched": []})
        self.assertTrue(all(x["data"] != y["data"] for x, y in zip(a["grid"]["frames"], b["grid"]["frames"])))
        self.assertNotEqual(a["grid"]["frames"][0]["data"], b["grid"]["frames"][0]["data"])
        self.assertEqual(result["grid"], b["grid"])
        self.assertEqual([(x["id"], x["poa"]) for x in result["segments"]],
                         [(x["id"], x["poa"]) for x in b["segments"]])
        self.assertAlmostEqual(sum(x["poa"] for x in b["segments"]), b["plan"]["coveredPoa"], places=5)
        self.assertAlmostEqual(b["plan"]["coveredPoa"] + b["plan"]["outsidePoa"], 1.0, places=5)

    def test_zone_probability_frames_match_segments_and_change_topology(self):
        for item in lab.presets():
            result = lab.preset("frames", item["id"])
            frames = result["grid"]["frames"]
            self.assertTrue(all("poa" in frame for frame in frames))
            ids = [zone["id"] for zone in result["grid"]["zones"]]
            self.assertGreaterEqual(len(ids), 16)
            for frame in frames:
                self.assertEqual(len(ids), len(frame["poa"]))
                self.assertLess(sum(frame["poa"]), 1)  # 并集之外仍有概率质量
                by_id = dict(zip(ids, frame["poa"]))
                params = dict(result["input"], elapsedMin=frame["t"])
                scene = lab.recall("frames", result["sceneId"])
                grid, exact, _, _ = lab.compute(params, scene, {}, grid_required=False)
                self.assertNotIn("zones", grid)
                self.assertEqual(grid["frames"], [])
                self.assertEqual(sorted(by_id, key=by_id.get, reverse=True)[:16], [s["id"] for s in exact])
                for segment in exact:
                    self.assertAlmostEqual(by_id[segment["id"]], segment["poa"], places=8)
            self.assertTrue(any(set(frame["poa"]) != set(frames[0]["poa"]) for frame in frames[1:]))
        beijing = lab.preset("frames", "beijing")
        by_time = {frame["t"]: dict(zip([z["id"] for z in beijing["grid"]["zones"]], frame["poa"])) for frame in beijing["grid"]["frames"]}
        self.assertIn("E6", by_time[180])
        self.assertNotEqual(sorted(by_time[30], key=by_time[30].get, reverse=True)[:16],
                            sorted(by_time[180], key=by_time[180].get, reverse=True)[:16])

    def test_zone_probability_frames_apply_searched_pod(self):
        item = lab.presets()[0]
        initial = lab.preset("frames-pod", item["id"])
        token = initial["sceneId"]
        searched = lab.result(lab.recall("frames-pod", token), token,
                              {"searched": [{"id": initial["segments"][0]["id"], "pod": .7}]})
        ids = [zone["id"] for zone in searched["grid"]["zones"]]
        target = initial["segments"][0]["id"]
        initial_ids = [z["id"] for z in initial["grid"]["zones"]]
        for before, after in zip(initial["grid"]["frames"], searched["grid"]["frames"]):
            self.assertEqual(before["t"], after["t"])
            prior = dict(zip(initial_ids, before["poa"]))
            posterior = dict(zip(ids, after["poa"]))
            denominator = 1 - .7 * prior[target]
            self.assertAlmostEqual(posterior[target], .3 * prior[target] / denominator, places=8)
            for sid in prior.keys() & posterior.keys() - {target}:
                self.assertAlmostEqual(posterior[sid], prior[sid] / denominator, places=8)

    def test_guard_heat_keeps_radius_hour_weather_and_recomputes_wri(self):
        state = {
            "status": "escalated", "found_by": "", "clock": "18:03:30",
            "elder": {"location": "116.484087,39.991774"},
            "home": {"location": "116.470400,39.995200", "radius": 1600},
            "search": {"minutes": 30, "heading": 120}, "anchors": [],
            "weather": {"weather": "大雪", "temperature": "0"}, "route_home": None, "candidates": [],
            "risk": {"score": 62, "level": "high", "label": "高危", "factors": [{"key": "fixture"}]},
        }
        heat = lab.heat(state, "heat-owner-test")
        self.assertTrue(heat["ready"])
        scene = lab.recall("heat-owner-test", heat["sceneId"])
        self.assertEqual(scene["input"]["radius"], 1600)
        self.assertAlmostEqual(scene["input"]["hour"], 18 + 3 / 60 + 30 / 3600)
        self.assertEqual(scene["input"]["weather"]["text"], "大雪")
        self.assertEqual(scene["input"]["weather"]["temperature"], 0.0)
        self.assertEqual(scene["input"]["weather"]["source"], "guard")
        baseline = lab.result(scene, heat["sceneId"])
        self.assertEqual(baseline["wri"], state["risk"])

        adjusted = lab.result(scene, heat["sceneId"], {"radius": 500, "hour": 12, "weather": "rain"})
        self.assertEqual(adjusted["input"]["radius"], 500)
        self.assertEqual(adjusted["input"]["weather"]["text"], "雨")
        self.assertNotEqual(adjusted["wri"], baseline["wri"])
        self.assertTrue(any("重算 WRI" in notice for notice in adjusted["notices"]))

        again = lab.heat(state, "heat-owner-test")
        self.assertEqual(again["sceneId"], heat["sceneId"])
        changed_state = {**state, "home": {**state["home"], "radius": 1500}}
        changed = lab.heat(changed_state, "heat-owner-test")
        self.assertNotEqual(changed["sceneId"], heat["sceneId"])

    def test_guard_heat_works_on_the_recorded_demo(self):
        """走真实演示状态机：录制天气的温度是字符串，升级后必须能出概率图。"""
        import guard
        guard.set_state_file(f"lab_heat_test_{os.getpid()}")
        path = Path(guard._state_path())
        try:
            guard.setup(lab.amap.snapshot_meta()["home"], offline=True, radius=800, reset_demo=True, initial_demo=True)
            for _ in range(27):
                state = guard.simulate("step", offline=True)
                if state["status"] == "escalated":
                    break
            state = guard.snapshot()
            self.assertEqual(state["status"], "escalated")
            heat = lab.heat(state, "heat-demo-test")
            self.assertTrue(heat["ready"])
            token = heat["sceneId"]
            opened = lab.result(lab.recall("heat-demo-test", token), token)
            self.assertEqual(opened["wri"]["score"], state["risk"]["score"])
            for missing in ("", None, "暂无"):
                broken = dict(state, weather=dict(state["weather"], temperature=missing))
                self.assertTrue(lab.heat(broken, "heat-demo-test")["ready"])
        finally:
            path.unlink(missing_ok=True)
            guard.set_state_file(None)

    def test_repeated_preset_reuses_scene_id(self):
        first = lab.preset("stable-preset-owner", "beijing")
        second = lab.preset("stable-preset-owner", "beijing")
        self.assertEqual(first["sceneId"], second["sceneId"])

    def test_stateless_update_retains_initial_outside_probability(self):
        segments = [
            {"id": "A1", "poaInitial": .2, "poa": .2, "reasons": ["先验理由"]},
            {"id": "B1", "poaInitial": .3, "poa": .3, "reasons": []},
        ]
        first = mcp_server._update_stateless({
            "segments": segments, "outsidePoaInitial": .5,
            "searched": [{"id": "A1", "pod": .7}],
        })
        second = mcp_server._update_stateless({
            "segments": first["segments"], "outsidePoa": first["outsidePoa"],
            "outsidePoaInitial": first["outsidePoaInitial"],
            "searched": [{"id": "A1", "pod": .7}, {"id": "B1", "pod": .5}],
        })
        self.assertEqual(first["outsidePoaInitial"], .5)
        self.assertEqual(second["outsidePoaInitial"], .5)
        self.assertAlmostEqual(second["outsidePoa"], .5 / .71)
        by_id = {item["id"]: item for item in second["segments"]}
        self.assertAlmostEqual(by_id["A1"]["poa"], .06 / .71)
        self.assertAlmostEqual(by_id["B1"]["poa"], .15 / .71)
        self.assertEqual(by_id["A1"]["reasons"].count("按完整搜寻记录更新"), 1)
        self.assertAlmostEqual(second["coveredPoa"] + second["outsidePoa"], 1.0)

        request = {"lastSeen": "116.484087,39.991774", "headingDeg": 75, "elapsedMin": 30,
                   "anchors": [], "pois": [], "searchers": 3}
        initial = mcp_server._search(request)
        searched = [{"id": initial["segments"][0]["id"], "pod": .7},
                    {"id": initial["segments"][1]["id"], "pod": .5}]
        first_pass = mcp_server._update_stateless({"segments": initial["segments"],
                                                   "outsidePoaInitial": initial["outsidePoaInitial"],
                                                   "searched": searched[:1]})
        second_pass = mcp_server._update_stateless({"segments": first_pass["segments"],
                                                    "outsidePoa": first_pass["outsidePoa"],
                                                    "outsidePoaInitial": first_pass["outsidePoaInitial"],
                                                    "searched": searched})
        p = lab.inputs({**request, "weather": "scene"})
        _, stateful_segments, stateful_plan, _ = lab.compute(p, {"routes": [], "pois": []},
                                                             lab.searched_map(searched))
        expected = {item["id"]: item["poa"] for item in stateful_segments}
        actual = {item["id"]: item["poa"] for item in second_pass["segments"]}
        for sid, poa in actual.items():
            self.assertAlmostEqual(poa, expected[sid], places=10)
        self.assertAlmostEqual(second_pass["outsidePoa"], stateful_plan["outsidePoa"], places=10)

    def test_anchor_route_is_removed_with_anchor(self):
        anchor = {"name": "熟悉公园", "location": "116.490000,39.995000"}
        p = lab.inputs({"lastSeen": "116.484087,39.991774", "anchors": [anchor]})
        scene = {
            "input": p, "mode": "recorded", "title": "route test", "city": "", "address": "",
            "calls": 0, "pois": [], "hazards": [], "pipeline": [], "notices": [],
            "routes": [{"to": "熟悉公园", "kind": "anchor", "points": [
                [116.484087, 39.991774], [116.487, 39.993], [116.490000, 39.995000]],
                "distanceM": 500, "durationMin": 8}],
        }
        token = lab.remember("anchor-route-owner", scene)
        full = lab.result(scene, token)
        removed = lab.result(scene, token, {"anchors": []})
        self.assertEqual([route["to"] for route in full["routes"]], ["熟悉公园"])
        self.assertEqual(removed["routes"], [])
        self.assertGreater(max(lab.spatial_factors(p, scene)[2]), 0)
        self.assertEqual(max(lab.spatial_factors({**p, "anchors": []}, scene)[2]), 0)

    def test_mcp_bad_params_use_invalid_params_error(self):
        requests = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": "bad"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": None},
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call",
             "params": {"name": "guitu_say_direction", "arguments": "bad"}},
        ]
        for request in requests:
            status, response = mcp_server.handle(request)
            self.assertEqual(status, 200)
            self.assertEqual(response["error"]["code"], -32602)

    def test_origin_validation_is_strict_in_public_mode(self):
        self.assertFalse(app._origin_allowed("http://localhost:3000", "radar.example", True))
        self.assertFalse(app._origin_allowed("https://radar.example:8443", "radar.example", True, "https"))
        self.assertTrue(app._origin_allowed("https://radar.example", "radar.example", True, "https"))
        self.assertTrue(app._origin_allowed("http://localhost:3000", "127.0.0.1:8021", False))
        self.assertTrue(app._origin_allowed("http://[::1]:8061", "[::1]:8061", True))

    def test_eval_input_builder_has_no_future_argument(self):
        parameters = inspect.signature(eval_search.prepare_prediction_input).parameters
        self.assertFalse(set(parameters) & {"actual", "answer", "future", "target_location"})
        scene = eval_search.evaluate.Scene(eval_search.amap.snapshot())
        report = (900, (25.0, 10.0))
        prediction, _ = eval_search.prepare_prediction_input(scene, report, 80.0, 30, [], [], [])
        self.assertEqual(prediction["headingDeg"], 80.0)
        self.assertEqual(prediction["elapsedMin"], 30)
        self.assertNotIn("answer", prediction)

    def test_kappa_candidates_are_distinct(self):
        p = lab.inputs({"lastSeen": "116.484087,39.991774", "headingDeg": 80, "elapsedMin": 30})
        factors = ([0.] * len(lab.CELLS), [0.] * len(lab.CELLS), [0.] * len(lab.CELLS))
        p3, _ = eval_search.all_segment_probabilities(p, {}, factors=factors, kappa0=3.0)
        p45, _ = eval_search.all_segment_probabilities(p, {}, factors=factors, kappa0=4.5)
        self.assertTrue(any(abs(a - b) > 1e-8 for a, b in zip(p3, p45)))

    def test_unknown_heading_notice_when_model_has_no_advantage(self):
        scene = {
            "input": lab.inputs({"lastSeen": "116.484087,39.991774", "headingDeg": None}),
            "mode": "recorded", "title": "test", "city": "", "address": "", "calls": 0,
            "pois": [], "hazards": [], "routes": [], "pipeline": [], "notices": [],
        }
        result = lab.result(scene, "test-scene")
        self.assertIn("朝向未知，建议由近到远搜", result["notices"])
        directed = lab.result(scene, "test-scene", {"headingDeg": 90})
        self.assertNotIn("朝向未知，建议由近到远搜", directed["notices"])

    def test_performance(self):
        item = lab.presets()[0]
        start = time.perf_counter()
        for _ in range(3):
            lab.preset("perf", item["id"])
        self.assertLess((time.perf_counter()-start)/3, .3)

    def test_mcp_contract(self):
        status, value = mcp_server.handle({"jsonrpc":"2.0", "id":1, "method":"tools/list"})
        self.assertEqual(status, 200)
        self.assertEqual(len(value["result"]["tools"]), 4)
        status, value = mcp_server.handle({"jsonrpc":"2.0", "id":2, "method":"tools/call",
            "params":{"name":"guitu_say_direction", "arguments":{"bearingDeg":90, "landmark":"菜市场", "distanceM":100}}})
        self.assertEqual(status, 200)
        self.assertIn("phrase", value["result"]["structuredContent"])


class LabHttpContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.old_public_demo = app.PUBLIC_DEMO
        app.PUBLIC_DEMO = False
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)
        app.PUBLIC_DEMO = cls.old_public_demo

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
        request_headers = dict(headers or {})
        if data is not None:
            request_headers.setdefault("Content-Type", "application/json")
        connection.request(method, path, data, request_headers)
        response = connection.getresponse()
        raw = response.read()
        result = (response.status, raw, response.getheader("Retry-After"))
        connection.close()
        return result

    def test_run_update_expiry_and_bad_request(self):
        payload = {"sceneId": "expired-scene"}
        with patch.object(app.lab, "run", return_value={"mode": "live", "segments": []}):
            status, raw, _ = self.request("POST", "/api/lab/run", {"lastSeen": "116.484087,39.991774"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["mode"], "live")
        with patch.object(app.lab, "recall", side_effect=lab.Expired("expired")):
            status, raw, _ = self.request("POST", "/api/lab/update", payload)
        self.assertEqual(status, 410)
        self.assertTrue(json.loads(raw)["expired"])
        status, raw, _ = self.request("POST", "/api/lab/wri", {"distanceM": "bad"})
        self.assertEqual(status, 400)

    def test_mock_run_explains_live_unavailable(self):
        with patch.object(app, "runtime", return_value=(None, True)):
            status, raw, _ = self.request("POST", "/api/lab/run", {"lastSeen": "116.484087,39.991774"})
        self.assertEqual(status, 503)
        self.assertIn("请选择录制城市", json.loads(raw)["error"])

    def test_rate_limit_and_body_limit(self):
        with patch.object(app, "_retry_after", return_value=7):
            status, _, retry = self.request("POST", "/api/lab/wri", {"distanceM": 1})
        self.assertEqual(status, 429)
        self.assertEqual(retry, "7")
        oversized = b"{" + b" " * 33000 + b"}"
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        connection.request("POST", "/mcp", oversized, {"Content-Type": "application/json"})
        response = connection.getresponse()
        response.read()
        self.assertEqual(response.status, 400)
        connection.close()

    def test_mcp_origin_and_notification_response(self):
        notification = {"jsonrpc": "2.0", "method": "notifications/initialized"}
        status, raw, _ = self.request("POST", "/mcp", notification)
        self.assertEqual(status, 202)
        self.assertEqual(raw, b"")
        status, raw, _ = self.request("POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                                      {"Origin": "https://evil.example"})
        self.assertEqual(status, 403)
        status, raw, _ = self.request("POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "ping"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["result"], {})
        status, _, _ = self.request("POST", "/mcp", {"jsonrpc": "2.0", "id": 2, "method": "ping"},
                                    {"Origin": "http://localhost:3000"})
        self.assertEqual(status, 200)


if __name__ == "__main__":
    unittest.main()

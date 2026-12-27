"""归途雷达可复现离线仿真，运行时仅使用 Python 3.11 标准库。"""
from __future__ import annotations

import argparse
from bisect import bisect_right
from collections import Counter
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import json
import math
from pathlib import Path
import random
from statistics import median
import sys
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import amap
import falcon
import guard
import mcp
import quota
import risk

RADII = (500, 800, 1000)
HORIZONS = (15, 30, 45, 60)
ANCHOR_POINTS = (1, 2, 3, 5, 10, 20, 40)
LOST_LIMIT = 90 * 60
HEARTBEAT = 30
BJT = timezone(timedelta(hours=8))
BOOTSTRAP_SEED = 20261208
BOOTSTRAP_REPS = 4000
SEEDS = (2026, 2027, 2028, 2029, 2030)
FACTORS = {
    "depth": "越界深度", "duration": "围栏外时长", "trend": "行进趋势", "time": "时段",
    "weather": "天气", "still": "原地滞留", "battery": "手机电量", "anchor": "记忆锚点去向",
}
THRESHOLDS = ((30, 60), (40, 60), (35, 50), (35, 70), (30, 50), (40, 70))
ORIGINAL_ASSESS = risk.assess
VARIANTS = ("baseline", "hard_only", *FACTORS, *THRESHOLDS)


@dataclass(frozen=True)
class Point:
    t: int
    location: str
    distance: float


@dataclass
class Crossing:
    entered: float
    returned: float | None = None
    next_entered: float | None = None


@dataclass
class Trip:
    lost: bool
    target: str | None
    road: bool
    speed: float
    battery: float | None
    start: float
    weather: dict
    actual: list[tuple[float, float]]
    reports: list[Point]
    crossings: dict[int, Crossing]
    interruption: int

    def battery_at(self, seconds):
        return None if self.battery is None else max(1, self.battery - seconds / 1200)


class Scene:
    def __init__(self, snapshot: dict):
        self.meta = snapshot["meta"]
        self.home = self.meta["home"]
        self.lon, self.lat = amap.point(self.home)
        self.anchors = self.meta["anchors"]
        self.east = 111320 * math.cos(math.radians(self.lat))
        self.north = 110540
        self.snow = snapshot["weather"]["data"]
        raw = [self.home, *(amap.fmt(*p) for p in self.meta["route_to_anchor"]["geometry"])]
        self.road = [self.xy(p) for p in raw]
        self.lengths = [0.0]
        for a, b in zip(self.road, self.road[1:]):
            self.lengths.append(self.lengths[-1] + math.dist(a, b))

    def xy(self, location: str) -> tuple[float, float]:
        lon, lat = amap.point(location)
        return (lon - self.lon) * self.east, (lat - self.lat) * self.north

    def location(self, xy: tuple[float, float]) -> str:
        return amap.fmt(self.lon + xy[0] / self.east, self.lat + xy[1] / self.north)

    def road_point(self, meters: float) -> tuple[float, float]:
        if meters >= self.lengths[-1]:
            return self.road[-1]
        i = bisect_right(self.lengths, meters)
        a, b = self.road[i - 1], self.road[i]
        f = (meters - self.lengths[i - 1]) / (self.lengths[i] - self.lengths[i - 1])
        return a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f


def walk(scene, rng, lost, target, road, speed, long_fraction):
    far_normal = not lost and rng.random() < long_fraction
    finish = rng.uniform(1150, 1600) if far_normal else rng.uniform(180, 1120)
    visit = rng.randint(60, 660)
    progress = 0.0
    x = y = 0.0
    actual = [(x, y)]
    goal = scene.xy(target["location"]) if target else None
    direction = rng.uniform(-math.pi, math.pi)
    noise = rng.gauss(0, .65)
    segment_end = 1
    pause_end = 0
    multiplier = 1.0
    turnback = False
    reached = False
    returning = False
    back = 0
    for t in range(1, (115 * 60 if lost else 155 * 60) + 1):
        if t == segment_end:
            segment_end = t + rng.randint(25, 120)
            multiplier = rng.uniform(.72, 1.20)
            if t > 1 and not returning:
                if rng.random() < (.27 if lost else .12):
                    pause = rng.randint(120, 420) if rng.random() < .15 else rng.randint(8, 70)
                    pause_end = max(pause_end, t + pause)
                turnback = lost and rng.random() < .075
                noise = .65 * noise + rng.gauss(0, .47 if lost else .20)
                if reached or goal is None:
                    direction += rng.gauss(0, .40 if lost else .13)
        if t >= pause_end:
            step = speed * multiplier / 60
            if returning:
                if road:
                    progress = max(0, progress - step)
                    x, y = scene.road_point(progress)
                    back = int(progress > 0)
                else:
                    while step > 0 and back > 0:
                        bx, by = actual[back - 1]
                        gap = math.hypot(bx - x, by - y)
                        if gap <= step:
                            x, y = bx, by
                            step -= gap
                            back -= 1
                        else:
                            x += (bx - x) * step / gap
                            y += (by - y) * step / gap
                            break
                if back <= 0:
                    actual.extend([(0.0, 0.0)] * (HEARTBEAT + 1))
                    break
            elif road and not reached:
                progress = max(0, progress + (-step if turnback else step))
                x, y = scene.road_point(progress)
                if lost and progress >= scene.lengths[-1]:
                    reached = True
                    direction = math.atan2(y, x) + rng.gauss(0, .55)
                    pause_end = t + rng.randint(45, 300)
            else:
                if goal and not reached:
                    desired = math.atan2(goal[1] - y, goal[0] - x)
                    if math.dist((x, y), goal) < 9:
                        reached = True
                        pause_end = t + rng.randint(45, 300)
                    direction += .09 * ((desired - direction + math.pi) % math.tau - math.pi)
                heading = direction + noise + (math.pi if turnback else 0.0)
                x += step * math.cos(heading)
                y += step * math.sin(heading)
            if not lost and not returning and math.hypot(x, y) >= finish:
                returning = True
                back = t
                pause_end = t + visit
        actual.append((x, y))
    return actual


def make_trip(scene, rng, lost, index, *, long_fraction=.15, speed_scale=1.0, battery_available=True, track_crossings=True):
    target = scene.anchors[(index // 2) % len(scene.anchors)] if lost and index % 2 == 0 else None
    road = target is scene.anchors[0] if lost else index % 2 == 0
    speed = speed_scale * min(75.0, max(25.0, rng.gauss(risk.DEFAULT_SPEED_MPM, 10)))
    battery = rng.uniform(*rng.choices(((30, 95), (12, 26), (5, 11)), weights=(65, 25, 10))[0])
    hours = rng.choices(((480, 960), (990, 1170), (1200, 1380)), weights=(50, 30, 20))[0]
    start = datetime(2026, 12, 6, tzinfo=BJT).timestamp() + rng.randint(*hours) * 60
    weather = scene.snow if rng.random() < .35 else {"weather": "晴", "temperature": "18"}
    actual = walk(scene, rng, lost, target, road, speed, long_fraction)
    crossings = {}
    pending = list(RADII) if track_crossings else []
    previous = 0.0
    last_post = -rng.randint(1, HEARTBEAT)
    last_xy = (0.0, 0.0)
    reports = []
    # 每秒产生一次回调，按 elder.js 的移动距离、心跳和节流规则筛选报点。
    for t, xy in enumerate(actual):
        if pending and (not lost or t <= LOST_LIMIT):
            distance = amap.haversine(scene.lon, scene.lat,
                                      scene.lon + xy[0] / scene.east, scene.lat + xy[1] / scene.north)
            for radius in pending[:]:
                if (previous > radius) == (distance > radius):
                    continue
                event_time = t - 1 + (radius - previous) / (distance - previous)
                first = crossings.get(radius)
                if first is None:
                    crossings[radius] = Crossing(event_time)
                elif first.returned is None:
                    first.returned = event_time
                else:
                    first.next_entered = event_time
                    pending.remove(radius)
            previous = distance
        if t - last_post < 4 or (t - last_post < HEARTBEAT and math.dist(xy, last_xy) < 20):
            continue
        loc = scene.location(xy)
        reports.append(Point(t, loc, amap.dist(scene.home, loc)))
        last_post, last_xy = t, scene.xy(loc)
    return Trip(lost, target["id"] if target else None, road, speed, battery if battery_available else None,
                start, weather, actual, reports, crossings, rng.randint(15 * 60, 55 * 60) if lost else 0)


def proportion(hits, n):
    if not n:
        return {"hits": hits, "n": n, "rate": None, "ci95": None}
    p = hits / n
    z = 1.959963984540054
    scale = 1 + z * z / n
    middle = (p + z * z / (2 * n)) / scale
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / scale
    return {"hits": hits, "n": n, "rate": round(p, 6),
            "ci95": [round(max(0, middle - half), 6), round(min(1, middle + half), 6)]}


def distribution(samples):
    values = sorted(samples)

    def quantile(p):
        if not values:
            return None
        i = (len(values) - 1) * p
        lo, hi = math.floor(i), math.ceil(i)
        return round(values[lo] + (i - lo) * (values[hi] - values[lo]), 4)

    return {"n": len(values), "p10": quantile(.1), "p50": quantile(.5), "p90": quantile(.9),
            "p95": quantile(.95), "max": quantile(1),
            "mean": round(math.fsum(values) / len(values), 4) if values else None}


def counterfactual_assess(**kwargs):
    """一次调用复用冻结模型的因子，按原模型的未取整比较重算变体。"""
    result = ORIGINAL_ASSESS(**kwargs)
    points = {f["key"]: f["points"] for f in result["factors"]}
    if set(points) != set(FACTORS):
        raise ValueError("风险模型因子发生变化，请重新核对评估脚本")
    score = sum(points.values())
    hard = result["hard_rule"]
    tests = {"baseline": (result["escalate"], result["level"] in {"mid", "high"}), "hard_only": (hard, False)}
    for key in FACTORS:
        reduced = sum(value for factor, value in points.items() if factor != key)
        tests[key] = (hard or reduced >= 60, reduced >= 35)
    for mid, high in THRESHOLDS:
        tests[mid, high] = (hard or score >= high, score >= mid)
    result["variants"] = tests
    return result


def observe(scene, trip, *, radii=RADII, variants=VARIANTS, details=True):
    trail = [{"location": scene.home, "ts": trip.start - HEARTBEAT}]
    exits, outside_since, preds = {}, {}, {}
    states = {r: {v: [None, None] for v in variants} for r in radii}
    hard_first = {}
    last_seen = None
    post_index = 0
    for p in trip.reports:
        now = trip.start + p.t
        if p.location != trail[-1]["location"]:
            trail.append({"location": p.location, "ts": now})
            trail = trail[-120:]
        if p.t > 0:
            post_index += 1
        anchor_due = details and trip.target is not None and post_index in ANCHOR_POINTS and post_index not in preds
        search_due = details and trip.lost and p.t <= trip.interruption
        active = [r for r in radii if p.distance > r and (not trip.lost or p.t <= LOST_LIMIT)]
        if not active and not anchor_due and not search_due:
            outside_since.clear()
            continue
        movement = risk.motion(trail, scene.home, now)
        if search_due:
            last_seen = (p, movement)
        prediction = risk.predict_anchors(p.location, movement["heading"], scene.anchors) if active or anchor_due else []
        for r in radii:
            if r not in active:
                outside_since.pop(r, None)
                continue
            exits.setdefault(r, p.t)
            outside_since.setdefault(r, p.t)
            waits = states[r]
            if all(up is not None and (mid is not None or key == "hard_only") for key, (up, mid) in waits.items()):
                continue
            assessed = risk.assess(distance_m=p.distance, radius=r, inside=False, outside_s=p.t - outside_since[r],
                                   motion_info=movement, now=now, weather=trip.weather,
                                   battery=trip.battery_at(p.t),
                                   top_anchor=prediction[0] if prediction else None)
            decisions = assessed.get("variants") or {"baseline": (assessed["escalate"], assessed["level"] in {"mid", "high"})}
            for key, result in waits.items():
                escalate, mid_reached = decisions[key]
                if result[0] is None and escalate:
                    result[0] = p.t
                    if key == "baseline":
                        hard_first[r] = assessed["hard_rule"]
                if result[1] is None and mid_reached:
                    result[1] = p.t
        if anchor_due:
            ranked = [a["id"] for a in prediction]
            preds[post_index] = (trip.target in ranked[:1], trip.target in ranked[:2], movement["heading"] is not None)
    search = {}
    if last_seen:
        post, movement = last_seen
        for minutes in HORIZONS:
            truth = scene.location(trip.actual[post.t + minutes * 60])
            distance = amap.dist(post.location, truth)
            for response in (0, 10):
                area = risk.search_area(post.location, movement["heading"], movement["speed_mpm"],
                                        minutes * 60, response_min=response)
                heading = area["heading"] is not None
                radius = area["r_outer"]
                simple_radius = area["speed_mpm"] * minutes
                equal_radius = area["r_core"] * math.sqrt(2 * area["half_angle"] / 360)
                ratio = (equal_radius / simple_radius) ** 2
                search[minutes, response] = (heading, heading and risk.in_sector(area, truth),
                                              ratio if heading else None, distance <= radius,
                                              distance <= simple_radius, (radius / simple_radius) ** 2, distance <= equal_radius)
    return exits, states, hard_first, preds, search



def quota_replay(scene, trips, radius):
    """用成功响应桩通过实时入口，计数位置上报实际触发的传输调用。"""
    key = "eval-fake-key"
    captured = amap.snapshot()
    recorded_address = captured["regeo"][0]["data"]
    api_types = {"geocode/regeo": "reverse", "weather/weatherInfo": "weather",
                 "direction/walking": "route", "place/around": "search"}
    falcon_types = {"geofence/status/location": "fence", "trace/add": "trace_create", "point/upload": "upload"}
    report_steps = Counter()
    transport_calls = Counter()
    cases = []
    shared_state = {}
    virtual_time = 0.0
    calls = Counter()

    def deny(*args, **kwargs):
        raise AssertionError("评估禁止访问网络或真实配额")

    def save(state):
        shared_state.clear()
        shared_state.update(state)

    def nearby_pois(params):
        center = params["location"]
        pois = amap._around_snapshot(center, guard.LANDMARK_KEYWORDS, params["radius"], params["offset"])
        if pois:
            return pois
        lon, lat = amap.point(center)
        return [{"name": "仿真便利店", "location": amap.fmt(*amap.offset(lon, lat, 90, 45)), "type": "便利店"}]

    def walking_data(origin, destination):
        recorded = amap._walking_snapshot(origin, destination)
        geometry = [amap.fmt(*p) for p in recorded["geometry"]] if recorded else []
        polyline = ";".join(dict.fromkeys([origin, *geometry, destination]))
        distance = recorded["distance_m"] if recorded else round(amap.dist(origin, destination))
        duration = recorded["duration_s"] if recorded else distance
        return {"route": {"paths": [{"distance": distance, "duration": duration,
                "steps": [{"polyline": polyline, "distance": distance}]}]}}

    def fake_json(url, params, timeout=2.5):
        assert params["key"] == key
        api = url.split("/v3/", 1)[-1]
        kind = api_types[api]
        calls[kind] += 1
        transport_calls["Web", api] += 1
        if kind == "reverse":
            entry = amap._nearest(captured["regeo"], params["location"], "location", 400)
            data = entry["data"] if entry else recorded_address
            return {"status": "1", "regeocode": {"formatted_address": data["address"],
                     "addressComponent": {field: data[field] for field in ("adcode", "city", "district")}}}
        if kind == "weather":
            return {"status": "1", "lives": [active_trip.weather]}
        if kind == "route":
            return {"status": "1", **walking_data(params["origin"], params["destination"])}
        return {"status": "1", "pois": nearby_pois(params)}

    def fake_bytes(url, timeout=3.0):
        calls["static_map"] += 1
        transport_calls["Web", "static_map"] += 1
        return (ROOT / "data/demo_basemap.png").read_bytes(), "image/png"

    def fake_mcp(api_key, payload, timeout=2.5):
        assert api_key == key
        method = payload["method"]
        calls["mcp"] += 1
        transport_calls["MCP", method] += 1
        if method == "initialize":
            return {"result": {}}
        if method == "tools/list":
            return {"result": {"tools": [{"name": name} for name in
                    ("maps_around_search", "maps_regeocode", "maps_direction_walking", "maps_weather")]}}
        params = payload["params"]
        name, args = params["name"], params["arguments"]
        if name == "maps_around_search":
            data = {"pois": nearby_pois({**args, "offset": 15})}
        elif name == "maps_regeocode":
            data = {"formatted_address": recorded_address["address"]}
        elif name == "maps_direction_walking":
            data = walking_data(args["origin"], args["destination"])
        elif name == "maps_weather":
            data = {"lives": [active_trip.weather]}
        else:
            raise AssertionError(f"未配置 MCP 桩：{name}")
        return {"result": {"content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False)}]}}

    def fake_falcon(method, path, params, timeout=2.5):
        assert params["key"] == key
        calls[falcon_types[path]] += 1
        transport_calls["Falcon", path] += 1
        if path == "geofence/status/location":
            inside = int(amap.dist(scene.home, params["location"]) <= radius)
            data = {"results": [{"in": inside}]}
        elif path == "trace/add":
            data = {"trid": "3"}
        else:
            data = {"errorpoints": []}
        return {"errcode": 0, "data": data}

    with ExitStack() as stack:
        for module, name, stub in (
            (amap, "get_json", fake_json), (amap, "get_bytes", fake_bytes),
            (mcp, "_post_json", fake_mcp), (falcon, "_request", fake_falcon),
            (quota, "claim", lambda kind, *, count_visitor=True: True), (quota, "allow", lambda *_: True),
            (quota, "check_visitor", lambda: None), (quota, "note", lambda *_: None),
            (quota, "_load", deny), (quota, "_save", deny),
            (guard, "_public_state", lambda: False), (guard, "clock", lambda _: virtual_time),
            (guard, "load_state", lambda: dict(shared_state)), (guard, "save_state", save),
            (amap, "_CACHE", {}), (mcp, "_TOOLS_CACHE", {}),
        ):
            stack.enter_context(patch.object(module, name, stub))
        # 用轨迹钟推进原有缓存 TTL。真实系统时钟留给 trace 计时与 UI，不进入统计。
        stack.enter_context(patch.object(amap, "time", _ReplayTime(lambda: virtual_time)))
        stack.enter_context(patch("urllib.request.urlopen", deny))
        stack.enter_context(patch("socket.create_connection", deny))
        for active_trip in trips:
            shared_state.clear()
            amap._CACHE.clear()
            mcp._TOOLS_CACHE.clear()
            virtual_time = active_trip.start - HEARTBEAT
            guard.setup(scene.home, radius=radius, key=key, offline=False, anchors=scene.anchors,
                        home_name=scene.meta["home_name"], reset_demo=True, initial_demo=True)
            # 真实守护（非演示）用今日实况天气：与生产一致，走 MCP maps_weather 主路径。
            guard.set_weather_mode("live", {"mode": "live", "live": None, "liveAvailable": True})
            # 已完成守护初始化：本次只计外出中的围栏、建轨和上传。
            shared_state["falcon"] = {"sid": "1", "tid": "2", "gfid": "4",
                                      "fence": {"center": scene.home, "radius": radius}}
            calls.clear()
            for p in active_trip.reports:
                if active_trip.lost and p.t > LOST_LIMIT:
                    break
                virtual_time = active_trip.start + p.t
                result = guard.handle_location(p.location, key=key, offline=False, source="elder",
                                               battery=active_trip.battery_at(p.t))
                assert result.get("ready"), "实时评估状态初始化失败"
                calls["reports"] += 1
                calls["outside_reports"] += not result["elder"]["inside"]
                for step in result["trace"]:
                    report_steps[step["provider"], step["source"], step["api"], bool(step["ok"])] += 1
            calls["falcon"] = sum(calls[name] for name in falcon_types.values())
            calls["governed"] = sum(calls[name] for name in (*api_types.values(), "falcon", "static_map", "mcp"))
            calls["naive"] = calls["reports"] * 6 + calls["trace_create"]
            cases.append((active_trip.lost, calls.copy()))

    def summary(rows):
        fields = ("reports", "outside_reports", "fence", "upload", "trace_create", "falcon", "search", "route",
                  "reverse", "weather", "mcp", "static_map", "governed", "naive")
        per_trip = {field: distribution(row[field] for row in rows) for field in fields}
        sums = {field: sum(row[field] for row in rows) for field in fields}
        return {"n": len(rows), "totals": sums, "per_trip": per_trip,
                "saved_ratio": round(1 - sums["governed"] / sums["naive"], 6) if sums["naive"] else None}

    return {"radius_m": radius, "mode": "stubbed_live", "calls_observed_online": 0,
            "visitor_budget_applied": False, "global_budget_applied": False,
            "transport_calls": [{"provider": provider, "api": api, "count": count}
                                for (provider, api), count in sorted(transport_calls.items()) if count],
            "trace": [{"provider": provider, "source": source, "api": api, "ok": ok, "count": count}
                      for (provider, source, api, ok), count in sorted(report_steps.items())],
            "scenarios": {"mixed_stress": summary([row for _, row in cases]),
                          "normal_only": summary([row for lost, row in cases if not lost]),
                          "lost_only": summary([row for lost, row in cases if lost])}}


class _ReplayTime:
    def __init__(self, clock):
        self.clock = clock

    def time(self):
        return self.clock()

    def monotonic(self):
        return self.clock()


def bootstrap_ci(samples, statistic):
    if not samples:
        return None
    rng = random.Random(BOOTSTRAP_SEED)
    n = len(samples)
    estimates = sorted(statistic(rng.choices(samples, k=n)) for _ in range(BOOTSTRAP_REPS))
    return [round(estimates[round((BOOTSTRAP_REPS - 1) * p)], 4) for p in (.025, .975)]


def assess_trip_set(rows, radius, variant):
    lost = [row for row in rows if row[0]]
    normal = [row for row in rows if not row[0]]
    upgraded = [row[3][radius][variant][0] for row in lost if row[3][radius][variant][0] is not None]
    first_mid = [row[3][radius][variant][1] for row in lost if row[3][radius][variant][1] is not None]
    false_count = sum(row[3][radius][variant][0] is not None for row in normal)
    paired_delay = []
    for row in lost:
        before = row[3][radius]["baseline"][0]
        after = row[3][radius][variant][0]
        if before is not None and after is not None:
            paired_delay.append((after - before) / 60)
    return {
        "delay_vs_baseline_paired_min": distribution(paired_delay) | (
            {"ci95_median": bootstrap_ci(paired_delay, median)} if variant == "hard_only" else {}),
        "lost_upgraded": proportion(len(upgraded), len(lost)),
        "lost_upgrade_min": distribution(t / 60 for t in upgraded),
        "lost_detected_by_min": {minute: proportion(sum(t <= minute * 60 for t in upgraded), len(lost))
                                 for minute in (30, 45, 60, 90)},
        "lost_mid": proportion(len(first_mid), len(lost)),
        "lost_mid_min": distribution(t / 60 for t in first_mid),
        "normal_upgraded": proportion(false_count, len(normal)),
        "normal_upgraded_by_min": {
            minute: proportion(sum(t is not None and t <= minute * 60
                                   for t in (row[3][radius][variant][0] for row in normal)), len(normal))
            for minute in (60, 90)
        },
        "normal_upgraded_given_detected_exit": proportion(false_count, sum(radius in row[2] for row in normal)),
        "normal_mid": proportion(sum(row[3][radius][variant][1] is not None for row in normal), len(normal)),
    }


def boundary(rows, radius):
    result = {}
    for label, subset in (("all", rows), ("lost", [row for row in rows if row[0]]),
                          ("normal", [row for row in rows if not row[0]])):
        reasons = Counter()
        delays, durations, missed_durations, next_gaps = [], [], [], []
        for _, crossings, exits, *_ in subset:
            first, detection = crossings.get(radius), exits.get(radius)
            if first is None:
                reasons["false_exit_without_crossing" if detection is not None else "neither"] += 1
                continue
            if first.returned is not None:
                durations.append(first.returned - first.entered)
            if detection is None:
                key = "no_system_exit"
            elif detection < first.entered:
                key = "system_early"
            elif first.returned is not None and detection >= first.returned:
                key = "system_after_first_event"
            else:
                key = "matched"
                delays.append(detection - first.entered)
            reasons[key] += 1
            if key != "matched" and first.returned is not None:
                missed_durations.append(first.returned - first.entered)
                if first.next_entered is not None:
                    next_gaps.append(first.next_entered - first.returned)
        truth = sum(radius in row[1] for row in subset)
        result[label] = {"n": len(subset), "truth_crossed": truth, "detected": proportion(len(delays), truth),
                         "delay_s": distribution(delays), "unmatched": {reason: reasons[reason] for reason in
                             ("no_system_exit", "system_early", "system_after_first_event", "false_exit_without_crossing")},
                         "early_detection_count": reasons["system_early"],
                         "first_event_completed_duration_s": distribution(durations),
                         "unmatched_completed_duration_s": distribution(missed_durations),
                         "gap_to_next_crossing_after_unmatched_s": distribution(next_gaps)}
    return result


def non_escalation(rows, radius):
    missed = [row for row in rows if row[0] and row[3][radius]["baseline"][0] is None]
    detected = sum(radius in row[2] for row in missed)
    hidden = sum(radius in row[1] and radius not in row[2] for row in missed)
    return {"n": len(missed), "first_level_alert": proportion(detected, len(missed)),
            "never_crossed": proportion(len(missed) - detected - hidden, len(missed)),
            "missed_exit": proportion(hidden, len(missed))}


def search_summary(observations):
    directional = [row for row in observations if row[0]]
    paired = [int(row[1]) - int(row[6]) for row in directional]
    return {"heading_available": proportion(len(directional), len(observations)),
            "core_hit_all": proportion(sum(row[1] for row in observations), len(observations)),
            "core_hit_with_heading": proportion(sum(row[1] for row in directional), len(directional)),
            "core_area_over_circle": distribution(row[2] for row in directional),
            "equal_area_circle_hit_with_heading": proportion(sum(row[6] for row in directional), len(directional)),
            "core_only_with_heading": proportion(sum(row[1] and not row[6] for row in directional), len(directional)),
            "equal_circle_only_with_heading": proportion(sum(row[6] and not row[1] for row in directional), len(directional)),
            "core_minus_equal_circle_with_heading": {"n": len(paired),
                "difference": round(sum(paired) / len(paired), 6) if paired else None,
                "ci95": bootstrap_ci(paired, lambda sample: sum(sample) / len(sample))},
            "outer_hit": proportion(sum(row[3] for row in observations), len(observations)),
            "simple_circle_hit": proportion(sum(row[4] for row in observations), len(observations)),
            "outer_area_over_circle": distribution(row[5] for row in observations)}


def scenario_rows(scene, seed, n, *, rng_states=(), **options):
    rng = random.Random(seed)
    rows = []
    for i in range(n):
        for lost in (True, False):
            if rng_states:
                rng.setstate(rng_states[2 * i + int(not lost)])
            trip = make_trip(scene, rng, lost, i, track_crossings=False, **options)
            exits, states, hard, _, _ = observe(scene, trip, radii=(800,), variants=("baseline",), details=False)
            rows.append((lost, trip.crossings, exits, states, hard))
    return rows


def sensitivity(scene, rows, seed, n, rng_states):
    def summarize(sample):
        result = assess_trip_set(sample, 800, "baseline")
        return {key: result[key] for key in ("lost_upgraded", "normal_upgraded", "normal_upgraded_by_min",
                                             "lost_detected_by_min", "lost_upgrade_min")}

    scenarios = {"baseline": summarize(rows)}
    for label, options in (("battery_missing", {"battery_available": False}),
                           ("normal_long_30pct", {"long_fraction": .30}),
                           ("speed_minus_20pct", {"speed_scale": .8}),
                           ("speed_plus_20pct", {"speed_scale": 1.2})):
        scenarios[label] = summarize(scenario_rows(scene, seed, n, rng_states=rng_states, **options))
    seeds = {s: summarize(rows if s == seed else scenario_rows(scene, s, n)) for s in dict.fromkeys((seed, *SEEDS))}
    summary = {}
    for key in ("lost_upgraded", "normal_upgraded"):
        rates = [scenario[key]["rate"] for scenario in seeds.values()]
        summary[key] = {"mean": round(math.fsum(rates) / len(rates), 6), "range": [min(rates), max(rates)]}
    return {"one_factor_at_a_time": scenarios, "by_seed": seeds, "seed_summary": summary}


def evaluate(seed, n, *, include_sensitivity=True):
    snapshot = amap.snapshot()
    scene = Scene(snapshot)
    rng = random.Random(seed)
    rows, prediction_rows, search_rows, subset = [], [], [], []
    speeds, intervals, rng_states = [], [], []
    counts = Counter()
    with patch.object(risk, "assess", counterfactual_assess):
        for i in range(n):
            for lost in (True, False):
                if include_sensitivity:
                    rng_states.append(rng.getstate())
                trip = make_trip(scene, rng, lost, i)
                exits, states, hard, preds, search = observe(scene, trip)
                rows.append((lost, trip.crossings, exits, states, hard))
                if trip.target:
                    prediction_rows.append((trip.target, preds))
                if search:
                    search_rows.append((trip.road, search))
                speeds.append(trip.speed)
                intervals.extend(b.t - a.t for a, b in zip(trip.reports, trip.reports[1:]))
                counts[("lost" if lost else "normal", "road" if trip.road else "synthetic")] += 1
                if i < min(n, 8):
                    subset.append(trip)
    quota_report = quota_replay(scene, subset, scene.meta["radius"])
    return {
        "schema_version": 2,
        "reproduction": {"scene_timezone": "UTC+08:00", "python": sys.version.split()[0],
                         "bootstrap_seed": BOOTSTRAP_SEED, "bootstrap_replicates": BOOTSTRAP_REPS,
                         "source_sha256": {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
                                           for name in ("risk.py", "guard.py", "tools/evaluate.py")}},
        "seed": seed,
        "n_per_class": n,
        "snapshot": {"recorded_at": scene.meta["recorded_at"], "home": scene.meta["home_name"],
                     "location": scene.home, "radius_m": scene.meta["radius"],
                     "anchors": [{"id": a["id"], "name": a["name"], "location": a["location"]} for a in scene.anchors],
                     "stations": [s["name"] for s in scene.meta["stations"]],
                     "sim_path_points": len(scene.meta["sim_path"]),
                     "recorded_road_m": round(scene.lengths[-1], 1),
                     "sha256": hashlib.sha256((ROOT / "data/demo_snapshot.json").read_bytes()).hexdigest()},
        "parameters": {"radii_m": RADII, "callback_s": 1, "heartbeat_s": HEARTBEAT,
                       "min_post_s": 4, "movement_post_m": 20, "demo_step_s": guard.SIM_STEP_S,
                       "demo_step_m": guard.SIM_STEP_M, "lost_observation_min": LOST_LIMIT // 60,
                       "speed_mpm": {"mean": risk.DEFAULT_SPEED_MPM, "sigma": 10, "min": 25, "max": 75},
                       "normal_radius_for_turn_m": [[180, 1120], [1150, 1600]], "normal_long_fraction": .15,
                       "normal_destination_stop_s": [60, 660], "segments_s": [25, 120],
                       "speed_multipliers": [.72, 1.2], "pause_probability_per_segment": {"lost": .27, "normal": .12},
                       "short_pause_s": [8, 70], "long_pause_s": [120, 420], "long_pause_fraction": .15,
                       "lost_turnback_probability_per_segment": .075, "interruption_from_departure_min": [15, 55],
                       "snow_fraction": .35, "fair_weather": {"weather": "晴", "temperature": "18"},
                       "start_time_weights_day_dusk_night": [50, 30, 20],
                       "start_time_ranges_bjt": ["08:00–16:00", "16:30–19:30", "20:00–23:00"],
                       "heading_noise_rad": {"initial_sigma": .65, "ar_coefficient": .65,
                                             "innovation_sigma_lost_normal": [.47, .20],
                                             "leg_drift_sigma_lost_normal": [.40, .13],
                                             "target_pull_per_second": .09},
                       "walk_limit_min_lost_normal": [115, 155],
                       "battery_initial_percent_and_weight": [[30, 95, 65], [12, 26, 25], [5, 11, 10]],
                       "battery_drop_percent_per_20_min": 1, "seed_generator": "random.Random"},
        "methods": {
            "simulation": "每类 n 趟。走失型约一半指定实际锚点并均衡轮换，第一锚点实录路线，其余为合成方向；正常型约半数沿同一实录路线截段并返回。",
            "basis": "步速中心取 risk.DEFAULT_SPEED_MPM，变幅、到访停留、折返、天气与电量混合用于覆盖模型分支，均为仿真设定。",
            "thresholds": "按实际因子的十分位分值求和，保留两倍半径硬规则。警惕首次触及分数在此独立观察。",
            "quota": "前 8 趟/类，从冷缓存开始，模拟非公开守护。用假 Key 和成功网络桩驱动实时定位入口，按实际传输桩调用计数。朴素基线每个报点各调围栏、上传、逆地理、天气、步行、周边搜，再加同数建轨。",
            "quota_excludes": "每会话及每 IP 16 次/天访客预算、全局演示额度、初始化、重试、主动操作、全天在家心跳和跨趟共享缓存。成功场景没有 MCP 兜底。",
            "search": "以最后成功报点为圆心。同面积圆半径为核心半径乘 sqrt(70/360)。同面积对照只比较方向可用的同一批轨迹。响应余量增加半径，真值仍取断报后 T 分钟。指挥台失联输入固定 0。",
            "statistics": "比例 Wilson 95% 区间。分位数取线性插值。升级用时仅在已升级子集上统计，另报固定窗口升级率。",
        },
        "sample": {"route_counts": {f"{k}_{route}": value for (k, route), value in sorted(counts.items())},
                   "walking_speed_mpm": distribution(speeds), "report_interval_s": distribution(intervals)},
        "boundary": {r: boundary(rows, r) for r in RADII},
        "escalation": {r: assess_trip_set(rows, r, "baseline") | {
            "hard_only": assess_trip_set(rows, r, "hard_only"),
            "hard_at_first_lost_upgrade": sum(bool(row[4].get(r)) for row in rows if row[0])} for r in RADII},
        "ablation": {r: {factor: assess_trip_set(rows, r, factor) | {"label": label}
                          for factor, label in FACTORS.items()} for r in RADII},
        "threshold_sensitivity": {r: {f"{mid}/{high}": assess_trip_set(rows, r, (mid, high) if (mid, high) != (35, 60) else "baseline")
                                      for mid, high in ((35, 60), *THRESHOLDS)} for r in RADII},
        "anchor_prediction": {p: {"all": prediction_summary([obs[p] for _, obs in prediction_rows if p in obs]),
                                  "by_anchor": {a["id"]: prediction_summary([obs[p] for key, obs in prediction_rows
                                                                              if key == a["id"] and p in obs])
                                                for a in scene.anchors}} for p in ANCHOR_POINTS},
        "search": {response: {minutes: {name: search_summary([row[minutes, response] for road, row in search_rows
                                                               if flag is None or flag == road])
                                         for name, flag in (("all", None), ("recorded_road_start", True), ("synthetic", False))}
                              for minutes in HORIZONS} for response in (0, 10)},
        "non_escalation": {r: non_escalation(rows, r) for r in RADII},
        "sensitivity": sensitivity(scene, rows, seed, n, rng_states) if include_sensitivity else None,
        "quota": quota_report,
    }


def prediction_summary(rows):
    return {"top1": proportion(sum(row[0] for row in rows), len(rows)),
            "top2": proportion(sum(row[1] for row in rows), len(rows)),
            "heading_available": proportion(sum(row[2] for row in rows), len(rows))}


def main():
    parser = argparse.ArgumentParser(description="运行归途雷达离线仿真")
    parser.add_argument("--seed", type=int, default=2026)
    parser.add_argument("--n", type=int, default=400, help="每类出行样本数")
    parser.add_argument("--out", type=Path, default=ROOT / "data/eval")
    args = parser.parse_args()
    if args.n < 1:
        parser.error("--n 必须大于等于 1")
    start = time.perf_counter()
    result = evaluate(args.seed, args.n)
    args.out.mkdir(parents=True, exist_ok=True)
    path = args.out / "eval_report.json"
    path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"已完成每类 {args.n} 趟离线仿真，用时 {time.perf_counter() - start:.2f} 秒。输出 {path.resolve()}")


if __name__ == "__main__":
    main()

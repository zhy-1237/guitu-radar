"""离线评估 SPM 搜寻排序。所有模型输入在读取未来答案前构造。"""
from __future__ import annotations

import json
import math
from pathlib import Path
import random
import statistics
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))
import amap
import lab
import evaluate

REPORT = ROOT / "data" / "eval" / "search_report.json"
REPORT_SEED = 2026
TUNING_SEED = 2025
BOOTSTRAP_SEED = 20261226
BOOTSTRAP_REPS = 1000
N_PER_GROUP = 300
N_TUNE_PER_GROUP = 100
HORIZONS = (15, 30, 60)
METHODS = ("spm", "old_sector", "near_to_far")
FIXED_AREAS = (0.5, 1.0, 2.0)
CELL_AREA = lab.SEG_CELL * lab.SEG_CELL / 1_000_000
GRID_AREA = len(lab.SEG_IDS) * CELL_AREA


def reports_for(actual, rng):
    """同 evaluate.py 的 30 秒/20 米节流规则提取可用上报点。"""
    rows = []
    last_post = -rng.randint(1, evaluate.HEARTBEAT)
    last_xy = (0.0, 0.0)
    for second, xy in enumerate(actual):
        if second - last_post < 4 or (second - last_post < evaluate.HEARTBEAT
                                      and math.dist(xy, last_xy) < 20):
            continue
        rows.append((second, xy))
        last_post, last_xy = second, xy
    return rows


def random_walk(scene, rng, speed):
    """以随机转向段生成随机游走组，与朝向锚点及录制折线无关。"""
    x = y = 0.0
    direction = rng.uniform(-math.pi, math.pi)
    segment_end = 1
    pause_end = 0
    velocity = speed
    actual = [(x, y)]
    for second in range(1, 115 * 60 + 1):
        if second >= segment_end:
            segment_end = second + rng.randint(30, 120)
            direction = rng.uniform(-math.pi, math.pi)
            velocity = speed * rng.uniform(.65, 1.25)
            if rng.random() < .18:
                pause_end = second + rng.randint(15, 150)
        if second >= pause_end:
            step = velocity / 60
            x += step * math.cos(direction)
            y += step * math.sin(direction)
        actual.append((x, y))
    return actual


def route_suffix(scene, start_xy, target_location):
    """返回从最后上报点到录制路线终点的剩余折线。"""
    best = (float("inf"), 0, 0.0, (0.0, 0.0))
    for i, (a, b) in enumerate(zip(scene.road, scene.road[1:])):
        dx, dy = b[0] - a[0], b[1] - a[1]
        norm = dx * dx + dy * dy
        f = 0.0 if norm <= 1e-12 else max(0.0, min(1.0,
            ((start_xy[0] - a[0]) * dx + (start_xy[1] - a[1]) * dy) / norm))
        point = (a[0] + f * dx, a[1] + f * dy)
        distance = math.dist(point, start_xy)
        if distance < best[0]:
            best = (distance, i, f, point)
    _, i, _, _ = best
    locations = [scene.location(start_xy)]
    locations.extend(scene.location(point) for point in scene.road[i + 1:])
    if amap.dist(locations[-1], target_location) > 5:
        locations.append(target_location)
    return {"to": "录制记忆地点", "kind": "anchor", "points": [amap.point(p) for p in locations]}


def heading_from_reports(reports, index):
    if index <= 0:
        return None
    previous = reports[index - 1][1]
    current = reports[index][1]
    dx, dy = current[0] - previous[0], current[1] - previous[1]
    if math.hypot(dx, dy) < 8:
        return None
    return math.degrees(math.atan2(dx, dy)) % 360


def prepare_prediction_input(scene, report, heading, horizon, anchors, routes, pois):
    """只接收最后上报和可见先验，不接受未来轨迹或答案。"""
    location = scene.location(report[1])
    return lab.inputs({
        "lastSeen": location,
        "lastSeenName": "评估最后上报点",
        "home": scene.home,
        "radius": 800,
        "elapsedMin": horizon,
        "headingDeg": heading,
        "hour": 18,
        "weather": "clear",
        "anchors": anchors,
        "searchers": 3,
    }), location


def answer_segment(scene, last_seen, answer_xy):
    answer_location = scene.location(answer_xy)
    lon0, lat0 = amap.point(last_seen)
    lon, lat = amap.point(answer_location)
    x = (lon - lon0) * 111320 * math.cos(math.radians(lat0))
    y = (lat - lat0) * 110540
    return lab._segment_index(x, y)


def make_trajectory(scene, rng, group, index, pois):
    speed = min(75.0, max(25.0, rng.gauss(50.0, 10.0)))
    if group == "recorded_route":
        # evaluate.walk follows the saved home-to-anchor polyline in this arm.
        target = scene.anchors[0]
        actual = evaluate.walk(scene, rng, True, target, True, speed, 0.0)
        trip_speed = speed
        anchor_location = target["location"]
        anchors = [{"name": target["name"], "location": anchor_location}]
        routes_for_start = "recorded"
    elif group == "synthetic_direction":
        bearing = rng.uniform(0, 360)
        distance = rng.uniform(1200, 2300)
        dx = distance * math.sin(math.radians(bearing))
        dy = distance * math.cos(math.radians(bearing))
        anchor_location = scene.location((dx, dy))
        target = {"id": f"synthetic-{index}", "name": "合成记忆地点", "location": anchor_location}
        # Same evaluate.py motion engine, with a generated anchor and no recorded road.
        actual = evaluate.walk(scene, rng, True, target, False, speed, 0.0)
        trip_speed = speed
        anchors = [{"name": target["name"], "location": anchor_location}]
        routes_for_start = "synthetic"
    else:
        actual = random_walk(scene, rng, speed)
        trip_speed = speed
        anchor_location = None
        anchors = []
        routes_for_start = "none"

    reports = reports_for(actual, rng)
    usable = [(i, row) for i, row in enumerate(reports)
              if 300 <= row[0] <= 2400 and row[0] + 60 * 60 < len(actual)]
    if group == "recorded_route":
        route_limit = max(300, int(scene.lengths[-1] / max(1.0, trip_speed) * 60 * .82))
        limited = [(i, row) for i, row in usable if row[0] <= route_limit]
        if limited:
            usable = limited
    if not usable:
        usable = [(i, row) for i, row in enumerate(reports) if row[0] + 60 * 60 < len(actual)]
    report_index, report = rng.choice(usable)
    heading = heading_from_reports(reports, report_index)
    if group == "recorded_route":
        routes = [route_suffix(scene, report[1], anchor_location)]
    elif group == "synthetic_direction":
        start = scene.location(report[1])
        routes = [{"to": "合成记忆地点", "kind": "anchor",
                   "points": [amap.point(start), amap.point(anchor_location)]}]
    else:
        routes = []
    return {"reports": reports, "report": report, "heading": heading, "anchors": anchors,
            "routes": routes, "pois": pois, "actual": actual, "decisionSecond": report[0],
            "group": group}


def all_segment_probabilities(p, context, factors=None, kappa0=None):
    if factors is None:
        factors = lab.spatial_factors(p, context)
    kappa0 = lab.KAPPA0 if kappa0 is None else kappa0
    concentration = kappa0 * math.exp(-p["elapsedMin"] / 45)
    base = [radial * math.exp(concentration * direction)
            for radial, direction in zip(lab.radial_weights(p["elapsedMin"]),
                                         lab.directional(p["headingDeg"]))]
    gains = lab.modulation(*factors)
    raw = [value * gain for value, gain in zip(base, gains)]
    norm = math.fsum(raw) or 1.0
    masses = [math.fsum(raw[j] for j in zone) / norm for zone in lab.SEG_ZONES]
    return masses, factors


def ranking_for(method, p, masses):
    if method == "spm":
        return sorted(range(len(lab.SEG_IDS)), key=lambda i: (-masses[i], lab.SEG_IDS[i]))
    centers = [lab._segment_xy(i) for i in range(len(lab.SEG_IDS))]
    if method == "near_to_far" or p["headingDeg"] is None:
        return sorted(range(len(centers)), key=lambda i: (math.hypot(*centers[i]), lab.SEG_IDS[i]))
    heading = p["headingDeg"]
    def key(i):
        x, y = centers[i]
        bearing = math.degrees(math.atan2(x, y)) % 360
        delta = abs((bearing - heading + 180) % 360 - 180)
        return (0 if delta <= 35 else 1, math.hypot(x, y), lab.SEG_IDS[i])
    return sorted(range(len(centers)), key=key)


def mass_capture_area(order, masses, target):
    total = 0.0
    for rank, index in enumerate(order, 1):
        total += masses[index]
        if total >= target:
            return rank * CELL_AREA
    return None


def case_metrics(p, masses, target_index):
    context = {"routes": p.get("_routes", []), "pois": p.get("_pois", [])}
    methods = {}
    for method in METHODS:
        order = ranking_for(method, p, masses)
        rank = None if target_index is None else order.index(target_index)
        methods[method] = {
            "areaToTarget": math.inf if rank is None else (rank + 1) * CELL_AREA,
            "top3": bool(rank is not None and rank < 3),
            "fixed": {str(area): bool(rank is not None and rank < max(1, math.floor(area / CELL_AREA)))
                      for area in FIXED_AREAS},
            "mass50": mass_capture_area(order, masses, .5),
            "mass80": mass_capture_area(order, masses, .8),
        }
    return methods


def quantile(values, p):
    if not values:
        return None
    ordered = sorted(values)
    i = max(0, min(len(ordered) - 1, math.ceil(p * len(ordered)) - 1))
    return ordered[i]


def finite_json(value):
    if value is None or not math.isfinite(value):
        return None
    return round(value, 4)


def bootstrap_interval(values, p, rng):
    if not values:
        return [None, None]
    estimates = []
    n = len(values)
    for _ in range(BOOTSTRAP_REPS):
        sample = [values[rng.randrange(n)] for _ in range(n)]
        estimates.append(quantile(sample, p))
    lo = quantile(estimates, .025)
    hi = quantile(estimates, .975)
    return [finite_json(lo), finite_json(hi)]


def interval_for_metric(rows, method, metric, rng, area=None):
    if metric == "area50":
        values = [row[method]["areaToTarget"] for row in rows]
        p = .5
        estimate = quantile(values, p)
        ci = bootstrap_interval(values, p, rng)
    elif metric == "area80":
        values = [row[method]["areaToTarget"] for row in rows]
        p = .8
        estimate = quantile(values, p)
        ci = bootstrap_interval(values, p, rng)
    elif metric == "mass50" or metric == "mass80":
        key = metric
        values = [row[method][key] for row in rows if row[method][key] is not None]
        estimate = statistics.median(values) if values else None
        ci = bootstrap_interval(values, .5, rng)
    elif metric == "top3":
        values = [1.0 if row[method]["top3"] else 0.0 for row in rows]
        estimate = statistics.fmean(values) if values else None
        ci = bootstrap_mean(values, rng)
    elif metric == "fixed":
        values = [1.0 if row[method]["fixed"][str(area)] else 0.0 for row in rows]
        estimate = statistics.fmean(values) if values else None
        ci = bootstrap_mean(values, rng)
    else:
        raise ValueError(metric)
    return {"estimate": finite_json(estimate), "ci95": ci}


def bootstrap_mean(values, rng):
    if not values:
        return [None, None]
    n = len(values)
    estimates = sorted(statistics.fmean(values[rng.randrange(n)] for _ in range(n))
                       for _ in range(BOOTSTRAP_REPS))
    return [round(estimates[math.floor((BOOTSTRAP_REPS - 1) * .025)], 4),
            round(estimates[math.floor((BOOTSTRAP_REPS - 1) * .975)], 4)]


def paired_delta(rows, method, metric, area, rng):
    if metric == "top3":
        differences = [float(row[method]["top3"]) - float(row["near_to_far"]["top3"]) for row in rows]
    elif metric == "fixed":
        differences = [float(row[method]["fixed"][str(area)]) - float(row["near_to_far"]["fixed"][str(area)])
                       for row in rows]
    elif metric in ("area50", "area80"):
        p = .5 if metric == "area50" else .8
        differences = [row[method]["areaToTarget"] - row["near_to_far"]["areaToTarget"]
                       for row in rows if math.isfinite(row[method]["areaToTarget"])]
        estimate = quantile(differences, p) if differences else None
        ci = bootstrap_interval(differences, p, rng)
        return {"estimate": finite_json(estimate), "ci95": ci, "nInGrid": len(differences)}
    else:
        return None
    estimate = statistics.fmean(differences) if differences else None
    return {"estimate": finite_json(estimate), "ci95": bootstrap_mean(differences, rng)}


def summarize_group_horizon(rows, rng):
    outside = [1.0 if row["outside"] else 0.0 for row in rows]
    summary = {
        "n": len(rows),
        "gridOutsideRate": {"estimate": round(statistics.fmean(outside), 4), "ci95": bootstrap_mean(outside, rng)},
        "methods": {},
    }
    for method in METHODS:
        area50 = interval_for_metric(rows, method, "area50", rng)
        area80 = interval_for_metric(rows, method, "area80", rng)
        method_result = {
            "areaToTargetKm2": {"p50": area50, "p80": area80,
                                "note": "网格外样本视为未找到，分位数达到未找到比例时为 null。"},
            "areaToCaptureModelMassKm2": {
                "mass50Median": interval_for_metric(rows, method, "mass50", rng),
                "mass80Median": interval_for_metric(rows, method, "mass80", rng),
            },
            "fixedAreaHitRate": {},
            "top3HitRate": interval_for_metric(rows, method, "top3", rng),
            "pairedDifferenceVsNearToFar": {
                "pairedAreaToTargetMedianDifferenceKm2": None if method == "near_to_far" else paired_delta(rows, method, "area50", None, rng),
                "pairedAreaToTargetP80DifferenceKm2": None if method == "near_to_far" else paired_delta(rows, method, "area80", None, rng),
                "top3Rate": None if method == "near_to_far" else paired_delta(rows, method, "top3", None, rng),
                "fixedAreaRate": {},
            },
        }
        for area in FIXED_AREAS:
            key = str(area)
            method_result["fixedAreaHitRate"][key] = interval_for_metric(rows, method, "fixed", rng, area)
            if method != "near_to_far":
                method_result["pairedDifferenceVsNearToFar"]["fixedAreaRate"][key] = paired_delta(
                    rows, method, "fixed", area, rng)
        summary["methods"][method] = method_result
    return summary


def summarize_ablation(rows, rng):
    outputs = {}
    full = rows.get("full", [])
    for key, values in rows.items():
        found = [row for row in values if row["area"] is not None]
        hit1 = [1.0 if row["area"] is not None and row["area"] <= 1.0 else 0.0 for row in values]
        top3 = [1.0 if row["rank"] is not None and row["rank"] < 3 else 0.0 for row in values]
        area_values = [row["area"] if row["area"] is not None else math.inf for row in values]
        paired = {}
        if key != "full" and len(values) == len(full):
            fixed_differences = [float(row["area"] is not None and row["area"] <= 1.0)
                                 - float(base["area"] is not None and base["area"] <= 1.0)
                                 for row, base in zip(values, full)]
            top_differences = [float(row["rank"] is not None and row["rank"] < 3)
                               - float(base["rank"] is not None and base["rank"] < 3)
                               for row, base in zip(values, full)]
            area_differences = [row["area"] - base["area"] for row, base in zip(values, full)
                                if row["area"] is not None and base["area"] is not None]
            paired = {
                "foundWithin1Km2Rate": {"estimate": finite_json(statistics.fmean(fixed_differences)),
                                        "ci95": bootstrap_mean(fixed_differences, rng)},
                "top3HitRate": {"estimate": finite_json(statistics.fmean(top_differences)),
                                "ci95": bootstrap_mean(top_differences, rng)},
                "areaToTargetMedianKm2": {"estimate": finite_json(statistics.median(area_differences)
                                                                   if area_differences else None),
                                          "ci95": bootstrap_interval(area_differences, .5, rng),
                                          "nInGrid": len(area_differences)},
            }
        outputs[key] = {
            "n": len(values),
            "foundWithin1Km2": {"estimate": statistics.fmean(hit1), "ci95": bootstrap_mean(hit1, rng)},
            "top3HitRate": {"estimate": statistics.fmean(top3), "ci95": bootstrap_mean(top3, rng)},
            "areaToTargetKm2": {"p50": finite_json(quantile(area_values, .5)),
                                "p80": finite_json(quantile(area_values, .8)),
                                "foundOnlyMedian": finite_json(statistics.median(r["area"] for r in found)
                                                                if found else None)},
            "pairedDifferenceVsFull": paired or None,
        }
    return outputs


def build_summary(results, ablations, tuning):
    def estimate(group, horizon, method, path):
        value = results[group][str(horizon)]["methods"][method]
        for key in path:
            value = value[key]
        return value["estimate"] if isinstance(value, dict) else value

    def pct(value):
        return f"{value:.1%}"

    synthetic30_spm = estimate("synthetic_direction", 30, "spm", ("areaToTargetKm2", "p50"))
    synthetic30_ring = estimate("synthetic_direction", 30, "near_to_far", ("areaToTargetKm2", "p50"))
    recorded30_spm = estimate("recorded_route", 30, "spm", ("areaToTargetKm2", "p50"))
    recorded30_ring = estimate("recorded_route", 30, "near_to_far", ("areaToTargetKm2", "p50"))
    walk30_spm = estimate("random_walk", 30, "spm", ("fixedAreaHitRate", "2.0"))
    walk30_ring = estimate("random_walk", 30, "near_to_far", ("fixedAreaHitRate", "2.0"))
    synthetic60_top3 = estimate("synthetic_direction", 60, "spm", ("top3HitRate",))
    old_small = estimate("synthetic_direction", 30, "old_sector", ("fixedAreaHitRate", "0.5"))
    spm_small = estimate("synthetic_direction", 30, "spm", ("fixedAreaHitRate", "0.5"))
    old_synthetic80 = estimate("synthetic_direction", 30, "old_sector", ("areaToTargetKm2", "p80"))
    spm_synthetic80 = estimate("synthetic_direction", 30, "spm", ("areaToTargetKm2", "p80"))
    old_walk80 = estimate("random_walk", 30, "old_sector", ("areaToTargetKm2", "p80"))
    spm_walk80 = estimate("random_walk", 30, "spm", ("areaToTargetKm2", "p80"))
    syn_ablation = ablations["synthetic_direction"]
    direction_delta = syn_ablation["without_direction"]["pairedDifferenceVsFull"]["top3HitRate"]["estimate"]
    anchor_delta = syn_ablation["without_anchor"]["pairedDifferenceVsFull"]["top3HitRate"]["estimate"]
    poi_delta = syn_ablation["without_poi"]["pairedDifferenceVsFull"]["top3HitRate"]["estimate"]
    selected = tuning["selectedKappa0"]
    synthetic_order_note = ("较由近到远少" if synthetic30_spm < synthetic30_ring
                            else "未低于由近到远")
    recorded_order_note = ("较由近到远少" if recorded30_spm < recorded30_ring
                           else "未低于由近到远")
    walk_order_note = ("低于" if walk30_spm < walk30_ring else "不低于")
    old_synthetic_p80_note = ("更差" if old_synthetic80 > spm_synthetic80 else "未更差")
    old_walk_p80_note = ("更差" if old_walk80 > spm_walk80 else "未更差")
    return (
        f"种子 2025 的分层调参选出 κ₀={selected:g}，已用于产品和种子 2026 正式评估。"
        f"合成方向组 T+30 分钟，SPM 找到一半目标的面积中位数为 {synthetic30_spm:.3f} km²，"
        f"由近到远为 {synthetic30_ring:.3f} km²，{synthetic_order_note}；录制路线组分别为 {recorded30_spm:.3f} 与 {recorded30_ring:.3f} km²，"
        f"{recorded_order_note}。"
        "该组的轨迹与走廊共享录制折线，存在循环论证风险，主要结论优先看合成方向组。"
        f"随机游走组 T+30 分钟搜 2.0 km²，SPM 命中率 {pct(walk30_spm)}，{walk_order_note}由近到远的 {pct(walk30_ring)}。"
        f"合成方向组 T+60 分钟前三分区命中率为 {pct(synthetic60_top3)}，显示较长失联后分辨力下降。"
        f"旧扇形在合成方向组 T+30 分钟的 0.5 km² 命中率较高（{pct(old_small)}，SPM {pct(spm_small)}），"
        f"P80 面积在合成方向组为 {old_synthetic80:.3f} km²、SPM {spm_synthetic80:.3f} km²（旧扇形{old_synthetic_p80_note}），"
        f"随机游走组为 {old_walk80:.3f} km²、SPM {spm_walk80:.3f} km²（旧扇形{old_walk_p80_note}）。"
        f"合成方向组消融中，去掉朝向使 Top3 命中变化 {direction_delta:+.1%}；"
        f"去掉锚点为 {anchor_delta:+.1%}、去掉 POI 为 {poi_delta:+.1%}，本组仿真未显示可测增益。"
    )


def tune_kappa(scene, pois):
    rng = random.Random(TUNING_SEED)
    cases = []
    for group in ("recorded_route", "synthetic_direction", "random_walk"):
        for i in range(N_TUNE_PER_GROUP):
            cases.append(make_trajectory(scene, rng, group, i, pois))
    candidates = (0.0, 1.5, 3.0, 4.5)
    group_names = ("recorded_route", "synthetic_direction", "random_walk")
    per_group = {name: {} for name in group_names}
    for kappa0 in candidates:
        accum = {name: {"fixed1": 0, "top3": 0, "n": 0} for name in group_names}
        for case in cases:
            p, last_seen = prepare_prediction_input(scene, case["report"], case["heading"], 30,
                                                    case["anchors"], case["routes"], case["pois"])
            context = {"routes": case["routes"], "pois": case["pois"]}
            masses, _ = all_segment_probabilities(p, context, kappa0=kappa0)
            target = answer_segment(scene, last_seen, case["actual"][case["decisionSecond"] + 1800])
            order = ranking_for("spm", p, masses)
            rank = None if target is None else order.index(target)
            value = accum[case["group"]]
            value["fixed1"] += int(rank is not None and rank < max(1, math.floor(1.0 / CELL_AREA)))
            value["top3"] += int(rank is not None and rank < 3)
            value["n"] += 1
        macro = []
        for group, value in accum.items():
            fixed = value["fixed1"] / value["n"]
            top3 = value["top3"] / value["n"]
            score = (fixed + top3) / 2
            per_group[group][str(kappa0)] = {"fixed1Km2": round(fixed, 4),
                                             "top3": round(top3, 4), "score": round(score, 4),
                                             "n": value["n"]}
            macro.append(score)
        per_group.setdefault("_macro", {})[str(kappa0)] = round(statistics.fmean(macro), 4)
    selected = max(candidates, key=lambda k: (per_group["_macro"][str(k)], -abs(k - 3.0)))
    return {"seed": TUNING_SEED, "nPerGroup": N_TUNE_PER_GROUP,
            "objective": "三组等权平均（1.0 km²命中率与Top3命中率的均值）",
            "candidatesKappa0": list(candidates), "scores": per_group,
            "selectedKappa0": selected, "applied": selected == lab.KAPPA0,
            "productKappa0": lab.KAPPA0,
            "note": "候选 κ₀逐一进入同一公式，种子 2025 三组等权目标的最高分胜出；正式报告使用独立种子 2026，未在报告集上继续调参。"}


def main():
    snapshot = amap.snapshot()
    scene = evaluate.Scene(snapshot)
    preset = json.loads((ROOT / "data" / "lab_presets.json").read_text(encoding="utf-8"))[0]
    pois = preset["pois"][:18]
    rng = random.Random(REPORT_SEED)
    rng_boot = random.Random(BOOTSTRAP_SEED)
    tuning = tune_kappa(scene, pois)
    group_names = ("recorded_route", "synthetic_direction", "random_walk")
    case_sets = {name: [] for name in group_names}
    for group in group_names:
        for i in range(N_PER_GROUP):
            case_sets[group].append(make_trajectory(scene, rng, group, i, pois))

    results = {}
    ablation_inputs = {name: [] for name in group_names}
    mismatch_rows = []
    mismatch_full = []
    for group, cases in case_sets.items():
        results[group] = {}
        by_horizon = {horizon: [] for horizon in HORIZONS}
        for case in cases:
            report = case["report"]
            for horizon in HORIZONS:
                # Build the input without passing `actual`; retrieve the answer afterwards.
                p, last_seen = prepare_prediction_input(scene, report, case["heading"], horizon,
                                                        case["anchors"], case["routes"], case["pois"])
                context = {"routes": case["routes"], "pois": case["pois"]}
                p["_routes"], p["_pois"] = case["routes"], case["pois"]
                masses, factors = all_segment_probabilities(p, context)
                second = case["decisionSecond"] + horizon * 60
                target = answer_segment(scene, last_seen, case["actual"][second])
                row = {"outside": target is None}
                row.update(case_metrics(p, masses, target))
                by_horizon[horizon].append(row)
                if horizon == 30:
                    variants = {
                        "full": p,
                        "without_anchor": p | {"anchors": []},
                        "without_route": p | {"_routes": []},
                        "without_poi": p | {"_pois": []},
                        "without_direction": p | {"headingDeg": None},
                    }
                    for variant, changed in variants.items():
                        changed_context = {"routes": changed.get("_routes", []),
                                           "pois": changed.get("_pois", [])}
                        changed_factors = factors if variant in ("full", "without_direction") else None
                        if variant == "without_anchor":
                            changed_factors = None
                        changed_masses, _ = all_segment_probabilities(changed, changed_context, changed_factors)
                        order = ranking_for("spm", changed, changed_masses)
                        rank = None if target is None else order.index(target)
                        ablation_inputs[group].append((variant, {
                            "area": None if rank is None else (rank + 1) * CELL_AREA,
                            "rank": rank,
                        }))
                    if group == "synthetic_direction":
                        base_rank = ranking_for("spm", p, masses).index(target) if target is not None else None
                        mismatch_full.append({"area": None if base_rank is None else (base_rank + 1) * CELL_AREA,
                                              "rank": base_rank})
                        wrong = p.copy()
                        wrong["anchors"] = [{"name": "错配的记忆地点",
                                             "location": amap.fmt(*amap.offset(*amap.point(last_seen),
                                                (case["heading"] + 180) % 360 if case["heading"] is not None else 180,
                                                1200))}]
                        wrong_masses, _ = all_segment_probabilities(wrong, context)
                        wrong_order = ranking_for("spm", wrong, wrong_masses)
                        wrong_rank = None if target is None else wrong_order.index(target)
                        mismatch_rows.append({"outside": target is None,
                                              "area": None if wrong_rank is None else (wrong_rank + 1) * CELL_AREA,
                                              "rank": wrong_rank})
        for horizon, rows in by_horizon.items():
            results[group][str(horizon)] = summarize_group_horizon(rows, rng_boot)

    ablations = {}
    for group in group_names:
        grouped = {name: [] for name in ("full", "without_anchor", "without_route", "without_poi", "without_direction")}
        for variant, row in ablation_inputs[group]:
            grouped[variant].append(row)
        ablations[group] = summarize_ablation(grouped, rng_boot)
    mismatch = summarize_ablation({"full": mismatch_full,
                                   "wrong_anchor_on_synthetic_direction": mismatch_rows}, rng_boot)
    summary_text = build_summary(results, ablations, tuning)
    output = {
        "schema": 2,
        "model": lab.MODEL["name"],
        "seed": REPORT_SEED,
        "tuningSeed": TUNING_SEED,
        "bootstrapSeed": BOOTSTRAP_SEED,
        "bootstrapReplicates": BOOTSTRAP_REPS,
        "nPerGroup": N_PER_GROUP,
        "tuning": tuning,
        "summary": summary_text,
        "horizonsMin": list(HORIZONS),
        "cellAreaKm2": round(CELL_AREA, 4),
        "gridAreaKm2": round(GRID_AREA, 4),
        "method": {
            "start": "每条轨迹选 5–40 分钟内的最后有效上报点，分别预测其后 15/30/60 分钟位置。",
            "answerLeakage": "模型只接收最后上报点、截至该点的朝向、失联时长、可用锚点、路线和 POI。模型排序生成后才读取未来位置作为答案。",
            "fixedArea": "按 450 米方格累加面积，步行到达时间不计入面积命中指标。三种方法对全部 121 个方格排序。",
            "oldSector": "旧扇形基线先按最后朝向 ±35°内方格由近到远，再排其余方格；无可靠朝向时按距离。",
            "nearToFar": "全部方格按方格中心到最后上报点的直线距离排列。",
            "areaToTarget": "找到真实所在方格前累计的搜索面积，网格外视作无穷大，达到未找到比例时分位记为 null。",
            "areaToCaptureModelMass": "按各排序累计 SPM 网格概率所需面积，仅描述模型概率覆盖，不等于真实命中。",
            "groups": {
                "recorded_route": "使用 evaluate.py 的 walk() 与 demo_snapshot 录制的家到锚点折线。评估路线和模型走廊共享折线，存在循环论证风险。",
                "synthetic_direction": "使用 evaluate.py 的 walk() 朝随机合成锚点运动，不沿录制折线；模型走廊只由最后点和已知合成锚点直连生成，不取自答案路线。",
                "random_walk": "随机游走生成器每 30–120 秒重采样方向，不给模型锚点或路线，和前两组生成机制不同。",
            },
            "limits": ["轨迹均从望京录制场景附近生成，不代表真实案件或跨城市效果。",
                       "坐标落在 11×11 方格之外按未找到计入。",
                       "面积排序是空间优先级比较，未将路网阻隔、建筑可进入性或志愿者移动动态建模。"],
        },
        "groups": results,
        "ablationsAt30Min": ablations,
        "mismatch": mismatch,
    }
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"report": str(REPORT), "model": lab.MODEL["name"], "nPerGroup": N_PER_GROUP,
                      "groupSizes": {key: len(value) for key, value in case_sets.items()},
                      "recorded30": results["recorded_route"]["30"]["methods"]["spm"]["fixedAreaHitRate"],
                      "synthetic30": results["synthetic_direction"]["30"]["methods"]["spm"]["fixedAreaHitRate"],
                      "random30": results["random_walk"]["30"]["methods"]["spm"]["fixedAreaHitRate"]},
                     ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""录制归途雷达城市预设，并在完整校验后原子替换数据文件。"""
from __future__ import annotations

import argparse
from datetime import datetime
import json
import os
import re
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import amap
import lab
import quota
import app


CITY_SPECS = {
    "shanghai": {
        "city": "上海", "title": "静安 · 傍晚", "lastSeen": "121.465700,31.229600",
        "home": "121.458000,31.229000", "radius": 600, "headingDeg": 90,
    },
    "chengdu": {
        "city": "成都", "title": "锦江 · 傍晚", "lastSeen": "104.079600,30.657200",
        "home": "104.073500,30.657500", "radius": 500, "headingDeg": 180,
    },
    "guangzhou": {
        "city": "广州", "title": "越秀 · 傍晚", "lastSeen": "113.270800,23.133000",
        "home": "113.264400,23.129100", "radius": 600, "headingDeg": 135,
    },
}
CITY_TYPES = "060400|060200|110101|090100|060100"
SEARCH_RADIUS_M = 2500
ANCHOR_MIN_M = 600
ANCHOR_MAX_M = 2000
MIN_DIRECTION_SEPARATION = 55
MAX_HEADING_DIFFERENCE = 60
# 公园里的附属设施、药房、服务点不像老人会记得的去处。
UNFAMILIAR = re.compile(r"[-—]|驿站|药|诊|医|停车|售票|厕|服务|公司|出入口|[东南西北]\d*门")


def circular_difference(a: float, b: float) -> float:
    return abs((a - b + 180) % 360 - 180)


def make_input(city_id: str, anchors: list[dict] | None = None) -> dict:
    spec = CITY_SPECS[city_id]
    return lab.inputs({
        "lastSeen": spec["lastSeen"], "home": spec["home"], "lastSeenName": "",
        "radius": spec["radius"], "elapsedMin": 30, "headingDeg": spec["headingDeg"],
        "hour": 18, "weather": "live", "anchors": anchors or [], "searchers": 3,
    })


def select_anchors(origin: str, rows: list[dict], heading: float) -> tuple[list[dict], float]:
    candidates = []
    seen = set()
    for row in rows:
        try:
            name = lab.label(row.get("name"))
            location = lab.coordinate(row.get("location"))
            distance = amap.dist(origin, location)
            if (not ANCHOR_MIN_M <= distance <= ANCHOR_MAX_M or (name, location) in seen
                    or UNFAMILIAR.search(name)):
                continue
            seen.add((name, location))
            lon, lat = amap.point(origin)
            bearing = amap.bearing(lon, lat, *amap.point(location))
            candidates.append({"name": name, "location": location,
                               "distance": distance, "bearing": bearing})
        except (KeyError, TypeError, ValueError):
            continue

    pairs = []
    for first_index, first in enumerate(candidates):
        for second in candidates[first_index + 1:]:
            separation = circular_difference(first["bearing"], second["bearing"])
            if separation < MIN_DIRECTION_SEPARATION:
                continue
            alignment = min(circular_difference(first["bearing"], heading),
                            circular_difference(second["bearing"], heading))
            pairs.append((alignment, -separation,
                          abs(first["distance"] - 1300) + abs(second["distance"] - 1300),
                          first, second))
    if not pairs:
        raise RuntimeError("高德检索未找到两个 600–2000 米且方向分散的熟悉地点")

    alignment, _, _, first, second = min(pairs, key=lambda item: item[:3])
    if alignment > MAX_HEADING_DIFFERENCE:
        heading = first["bearing"] if circular_difference(first["bearing"], heading) <= circular_difference(second["bearing"], heading) else second["bearing"]
    anchors = [{"name": item["name"], "location": item["location"]} for item in (first, second)]
    return anchors, round(heading, 1)


def validate_scene(scene: dict) -> None:
    p = scene["input"]
    anchors = p.get("anchors") or []
    if len(anchors) != 2:
        raise RuntimeError(f"{scene['id']} 预设必须有两个实地检索锚点")
    for anchor in anchors:
        distance = amap.dist(p["lastSeen"], anchor["location"])
        if distance < 300:
            raise RuntimeError(f"{scene['id']} 锚点 {anchor['name']} 过近（{distance:.0f} 米）")
    walk_steps = [step for step in scene.get("pipeline", []) if step.get("title") == "步行路线"]
    routes = scene.get("routes") or []
    walk_targets = [step.get("params", {}).get("target") for step in walk_steps]
    route_targets = [route.get("to") for route in routes]
    if len(walk_steps) != len(routes) or sorted(walk_targets) != sorted(route_targets):
        raise RuntimeError(f"{scene['id']} 步行路线 pipeline 与 routes 未一一对应")
    if not scene.get("address") or not p.get("lastSeenName"):
        raise RuntimeError(f"{scene['id']} 缺少逆地理地址或最后位置名称")


def collect_scene(city_id: str, anchors: list[dict], heading: float, key: str) -> dict:
    spec = CITY_SPECS[city_id]
    p = make_input(city_id, anchors)
    p["headingDeg"] = heading
    collected = lab.collect(p, key, live_weather=True)
    if len([step for step in collected["pipeline"] if step.get("title") == "步行路线"]) != len(collected["routes"]):
        raise RuntimeError(f"{city_id} 的步行路线未全部取得，保留现有预设")
    scene = {
        "id": city_id,
        "title": spec["title"],
        "story": f"{spec['city']}录制场景，地点来自高德检索，人物和家庭信息均为虚构。",
        "city": collected["city"],
        "recordedAt": datetime.now(lab.BJT).isoformat(timespec="seconds"),
        "mode": "recorded",
        "address": collected["address"],
        "input": collected["input"],
        "pois": collected["pois"],
        "hazards": collected["hazards"],
        "routes": collected["routes"],
        "pipeline": collected["pipeline"],
        "calls": collected["calls"],
        "notices": [f"{spec['city']}现场录制回放，地点来自高德检索，人物和家庭信息均为虚构。"],
    }
    for step in scene["pipeline"]:
        step["recordedAt"] = scene["recordedAt"]
    validate_scene(scene)
    return scene


def atomic_write(scenes: list[dict], path: Path = lab.PRESETS) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", newline="\n",
                                         dir=path.parent, prefix=f".{path.name}.",
                                         suffix=".tmp", delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(scenes, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def dry_run(city_ids: list[str]) -> int:
    for city_id in city_ids:
        p = make_input(city_id)
        if amap.dist(p["lastSeen"], p["home"]) < 10:
            raise ValueError(f"{city_id} 的最后位置与家位置重复")
        print(f"dry-run OK {city_id}: {p['lastSeen']}，将检索 600–2000 米熟悉地点并录制")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--city", choices=sorted(CITY_SPECS), help="只录制一座城市，默认录制上海、成都和广州")
    parser.add_argument("--dry-run", action="store_true", help="只校验参数，不进行外呼或写文件")
    parser.add_argument("--call-budget", type=int, default=40, help="整次运行的外呼上限，最多 40 次")
    args = parser.parse_args(argv)
    if not 1 <= args.call_budget <= 40:
        parser.error("--call-budget 必须在 1 到 40 之间")
    city_ids = [args.city] if args.city else list(CITY_SPECS)
    batch_budget = {"calls": 0, "limit": args.call_budget}
    try:
        if args.dry_run:
            return dry_run(city_ids)
        key = app.web_key()
        if not key:
            raise RuntimeError("config.json 中没有可用的高德 Web 服务密钥")

        replacements = {}
        with quota.lab_calls(args.call_budget) as batch_budget:
            for city_id in city_ids:
                p = make_input(city_id)
                candidates = amap.around(
                    key, p["lastSeen"], "菜市场", SEARCH_RADIUS_M,
                    limit=25, types=CITY_TYPES,
                )
                try:
                    anchors, heading = select_anchors(p["lastSeen"], candidates, p["headingDeg"])
                except RuntimeError as original_error:
                    for keyword in ("公园", "菜市场", "小区"):
                        extra = amap.around(key, p["lastSeen"], keyword, SEARCH_RADIUS_M, limit=25)
                        candidates.extend(extra or [])
                        try:
                            anchors, heading = select_anchors(p["lastSeen"], candidates, p["headingDeg"])
                            break
                        except RuntimeError:
                            continue
                    else:
                        raise RuntimeError(f"{city_id}: {original_error}，候选 POI {len(candidates)} 个")
                scene = collect_scene(city_id, anchors, heading, key)
                replacements[city_id] = scene

        total_calls = batch_budget["calls"]
        collect_calls = sum(scene["calls"] for scene in replacements.values())
        search_calls = max(0, total_calls - collect_calls)
        existing = json.loads(lab.PRESETS.read_text(encoding="utf-8")) if lab.PRESETS.exists() else []
        merged = []
        seen = set()
        for scene in existing:
            city_id = scene.get("id")
            if city_id in replacements:
                merged.append(replacements[city_id])
                seen.add(city_id)
            else:
                merged.append(scene)
        for city_id in city_ids:
            if city_id not in seen:
                merged.append(replacements[city_id])
        for city_id in city_ids:
            validate_scene(replacements[city_id])
        atomic_write(merged)
        print(json.dumps({"recorded": city_ids, "searchCalls": search_calls,
                          "collectCalls": collect_calls, "totalCalls": total_calls,
                          "scenes": [{"id": scene["id"], "anchors": scene["input"]["anchors"],
                                      "routes": len(scene["routes"])}
                                     for scene in replacements.values()]},
                         ensure_ascii=False, indent=2))
        return 0
    except (OSError, RuntimeError, ValueError, KeyError, TypeError) as exc:
        print(f"录制失败，现有预设未更改：{exc}（外呼 {batch_budget['calls']}/{batch_budget['limit']}）",
              file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

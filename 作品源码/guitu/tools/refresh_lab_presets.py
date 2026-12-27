"""Correct and enrich the existing four-city recordings without repeating POI or route calls."""
from __future__ import annotations

import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import amap
import app
import lab
import quota

ANCHORS = {
    "shanghai": ("拾影花园", "岳阳医院名医特诊部"),
    "chengdu": ("茂业百货", "嘉聚优超市(春熙大厦店)"),
    "guangzhou": ("丹桂里社区口袋公园", "洪桥街社区卫生服务中心"),
}
SAFE_RADII = {"shanghai": 600, "chengdu": 500, "guangzhou": 600}
AD_CODES = {"beijing": "110105", "shanghai": "310106", "chengdu": "510104", "guangzhou": "440104"}


def main():
    scenes = json.loads(lab.PRESETS.read_text(encoding="utf-8"))
    key = app.web_key()
    recorded_at = lab.now_iso()
    summaries = []
    for scene in scenes:
        scene["mode"] = "recorded"
        scene["recordedAt"] = recorded_at
        scene["input"]["radius"] = SAFE_RADII.get(scene["id"], scene["input"]["radius"])
        names = ANCHORS.get(scene["id"])
        if names:
            by_name = {point["name"]: point for point in scene.get("pois", [])}
            missing = [name for name in names if name not in by_name]
            if missing:
                raise RuntimeError(f"{scene['id']} 缺少录制的真实 POI：{', '.join(missing)}")
            scene["input"]["anchors"] = [
                {"name": name, "location": by_name[name]["location"]} for name in names
            ]
            scene["routes"] = [route for route in scene.get("routes", []) if route.get("kind") == "home"]
            for step in scene.get("pipeline", []):
                if step.get("title") == "步行路线" and (step.get("params") or {}).get("target") != "家":
                    step["contributes"] = "保留调用来源记录，当前锚点已更新，此路线未参与模型"

        weather_data = None
        trace_rows = []
        calls = 0
        if key:
            trace = amap.begin_trace()
            try:
                with quota.lab_calls() as budget:
                    weather_data = amap.weather(
                        key, AD_CODES[scene["id"]], location=scene["input"]["lastSeen"], allow_recorded=False
                    )
                    calls = budget["calls"]
            except Exception as exc:
                trace_rows.append({
                    "provider": "本地模型", "api": "lab/weather-fallback", "title": "查询天气",
                    "detail": "未取得实时天气", "ms": 0, "ok": False, "source": "local",
                    "fallback": type(exc).__name__, "params": {"districtCode": AD_CODES[scene["id"]]},
                    "contributes": "保留原录制天气",
                })
            finally:
                steps = amap.end_trace()
            for entry in steps:
                trace_rows.append({
                    **entry, "title": "查询天气", "params": {"districtCode": AD_CODES[scene["id"]]},
                    "contributes": "计入 WRI 天气因子" if weather_data else "未取得实时天气，保留原录制天气",
                })
        else:
            trace_rows.append({
                "provider": "离线快照", "api": "weather/weatherInfo", "title": "查询天气",
                "detail": "当前环境未配置实时 Key，沿用既有录制天气", "ms": 0, "ok": False,
                "source": "snapshot", "fallback": "无本机 Key", "params": {},
                "contributes": "保留原录制天气",
            })
        if weather_data and weather_data.get("weather"):
            scene["input"]["weather"] = {
                "text": str(weather_data["weather"])[:16],
                "temperature": float(weather_data["temperature"]),
                "source": trace_rows[-1]["source"],
            }
        for step in scene.get("pipeline", []):
            step["recordedAt"] = recorded_at
        for offset, step in enumerate(trace_rows, 1):
            step["id"] = f"weather-{offset}"
            step["recordedAt"] = recorded_at
            scene.setdefault("pipeline", []).append(step)
        scene["calls"] = int(scene.get("calls", 0)) + calls
        summaries.append({
            "id": scene["id"], "mode": scene["mode"], "callsAdded": calls,
            "weatherSource": scene["input"]["weather"].get("source"),
            "weatherSteps": len(trace_rows),
        })
    lab.PRESETS.write_text(json.dumps(scenes, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"recordedAt": recorded_at, "scenes": summaries,
                      "totalRecordedCalls": sum(scene.get("calls", 0) for scene in scenes)},
                     ensure_ascii=False))


if __name__ == "__main__":
    main()

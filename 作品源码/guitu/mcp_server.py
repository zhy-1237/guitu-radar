"""归途雷达本地 MCP Server（Streamable HTTP 的 JSON-RPC 子集）。"""
from __future__ import annotations

import json
import math
from urllib.parse import urlparse

import lab
import risk
import amap

PROTOCOLS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
SERVER_INFO = {"name": "guitu-radar", "version": "3.0"}


def _schema(properties, required=()):
    return {"type": "object", "properties": properties, "required": list(required), "additionalProperties": False}


TOOLS = [
    {"name": "guitu_assess_risk", "description": "根据距离、时长、天气和锚点方向评估走失风险。",
     "inputSchema": _schema({"distanceM": {"type": "number", "minimum": 0}, "radius": {"type": "number", "minimum": 1},
                             "outsideMin": {"type": "number", "minimum": 0}, "radialMpm": {"type": ["number", "null"]},
                             "hour": {"type": "number", "minimum": 0, "maximum": 23.999}, "weather": {"type": "string"},
                             "temperature": {"type": ["number", "null"]}, "battery": {"type": ["number", "null"]},
                             "anchorMatch": {"type": "number", "minimum": 0, "maximum": 100},
                             "anchorDistanceM": {"type": "number", "minimum": 0},
                             "stationaryMin": {"type": "number", "minimum": 0}}, ("distanceM", "radius")),
     "outputSchema": {"type": "object"}},
    {"name": "guitu_search_map", "description": "按搜寻概率和理由排序分区。默认纯本地计算。",
     "inputSchema": _schema({"lastSeen": {"type": "string"}, "headingDeg": {"type": ["number", "null"]},
                             "elapsedMin": {"type": "number", "minimum": 0}, "anchors": {"type": "array"},
                             "pois": {"type": "array"}, "home": {"type": ["string", "null"]},
                             "searched": {"type": "array"}, "searchers": {"type": "integer", "minimum": 1, "maximum": 12}},
                            ("lastSeen",)), "outputSchema": {"type": "object"}},
    {"name": "guitu_update_search", "description": "对搜过分区做贝叶斯式未检出更新，并返回重排后的分区。",
     "inputSchema": _schema({"sceneId": {"type": "string"}, "segments": {"type": "array"},
                             "outsidePoa": {"type": "number", "minimum": 0, "maximum": 1},
                             "outsidePoaInitial": {"type": "number", "minimum": 0, "maximum": 1},
                             "searched": {"type": "array"}}, ("searched",)),
     "outputSchema": {"type": "object"}},
    {"name": "guitu_say_direction", "description": "把方位角、朝向和地标改写成老人听得懂的一句话。",
     "inputSchema": _schema({"bearingDeg": {"type": "number"}, "headingDeg": {"type": ["number", "null"]},
                             "landmark": {"type": "string"}, "distanceM": {"type": "number", "minimum": 0}},
                            ("bearingDeg", "landmark", "distanceM")), "outputSchema": {"type": "object"}},
]


def _error(code, message, data=None, request_id=None):
    item = {"code": code, "message": message}
    if data is not None:
        item["data"] = data
    return {"jsonrpc": "2.0", "id": request_id, "error": item}


def _result(request_id, value):
    return {"jsonrpc": "2.0", "id": request_id, "result": {
        "content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}],
        "structuredContent": value,
    }}


def _tool_error(request_id, message):
    value = {"error": str(message)}
    return {"jsonrpc": "2.0", "id": request_id, "result": {
        "content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}],
        "structuredContent": value, "isError": True,
    }}


def _direction(args):
    bearing = float(args["bearingDeg"]) % 360
    heading = args.get("headingDeg")
    landmark = str(args["landmark"]).strip()[:64]
    distance = float(args["distanceM"])
    if heading is None:
        if distance <= 150:
            phrase = f"请先转过身来，面向{landmark}，它就在附近。"
        elif distance <= 600:
            phrase = f"请先转过身来，面向{landmark}，再沿着这条路慢慢走。"
        else:
            phrase = f"请先留在安全的地方，面向{landmark}等候搜寻人员来接您。"
    else:
        rel = (bearing - float(heading) + 360) % 360
        if rel <= 30 or rel >= 330:
            side = "正前方"
        elif rel < 150:
            side = "右手边"
        elif rel < 210:
            side = "身后"
        else:
            side = "左手边"
        if distance <= 150:
            phrase = f"{landmark}在您{side}，就在附近。"
        elif distance <= 600:
            phrase = f"{landmark}在您{side}，沿着这条路慢慢走。"
        else:
            phrase = f"{landmark}在您{side}方向较远，请留在安全处等候搜寻人员。"
    return {"phrase": phrase, "bearingDeg": bearing, "landmark": landmark, "distanceM": round(distance)}


def _search(args):
    p = lab.inputs({
        "lastSeen": args["lastSeen"], "home": args.get("home"), "headingDeg": args.get("headingDeg"),
        "elapsedMin": args.get("elapsedMin", 30), "anchors": args.get("anchors", []),
        "searchers": args.get("searchers", 3), "weather": "scene",
    })
    raw_pois = args.get("pois") or []
    if not isinstance(raw_pois, list) or len(raw_pois) > 50:
        raise ValueError("pois 最多提供 50 个")
    pois = []
    for item in raw_pois:
        if not isinstance(item, dict):
            raise ValueError("pois 每项必须是对象")
        name = lab.label(item.get("name"))
        location = lab.coordinate(item.get("location"))
        weight = lab.number(item.get("weight", 1), "poi.weight", 0, 2)
        category = lab.label(item.get("category", item.get("type", "")), 100)
        pois.append({"name": name, "location": location, "weight": weight, "category": category})
    scene = {"pois": pois, "routes": [], "notices": []}
    searched = lab.searched_map(args.get("searched") or [])
    _, segments, plan, _ = lab.compute(p, scene, searched, grid_required=False)
    outside_initial = max(0., 1. - sum(segment["poaInitial"] for segment in segments))
    return {"segments": segments, "plan": plan, "coveredPoa": plan["coveredPoa"],
            "outsidePoaInitial": outside_initial, "model": lab.MODEL["name"]}


def _update_stateless(args):
    searched = lab.searched_map(args.get("searched") or [])
    source = args.get("segments") or []
    if not isinstance(source, list) or not source:
        raise ValueError("需要 sceneId 或 segments")
    rows, seen = [], set()
    for item in source:
        sid = item.get("id") if isinstance(item, dict) else None
        if not isinstance(item, dict) or sid not in lab.SEG_IDS or sid in seen:
            raise ValueError("segments 含无效分区")
        initial = lab.number(item.get("poaInitial", item.get("poa", 0)), "poaInitial", 0, 1)
        seen.add(sid)
        rows.append({**item, "id": sid, "poaInitial": initial, "pod": searched.get(sid, 0),
                     "status": "searched" if sid in searched else "todo"})
    inferred_outside = max(0., 1. - sum(r["poaInitial"] for r in rows))
    outside_initial = lab.number(args.get("outsidePoaInitial", inferred_outside), "outsidePoaInitial", 0, 1)
    if outside_initial + sum(r["poaInitial"] for r in rows) > 1.000001:
        raise ValueError("分区初始概率与区外概率之和不能大于 1")
    total = outside_initial + sum(r["poaInitial"] * (1-r["pod"]) for r in rows)
    total = max(1e-12, total)
    for row in rows:
        row["poa"] = row["poaInitial"] * (1-row["pod"]) / total
        reasons = row.get("reasons")
        if not isinstance(reasons, list):
            reasons = []
        if "按完整搜寻记录更新" not in reasons:
            reasons.append("按完整搜寻记录更新")
        row["reasons"] = reasons
    rows.sort(key=lambda x: -x["poa"])
    for rank, row in enumerate(rows, 1):
        row["rank"] = rank
    covered = sum(r["poa"] for r in rows)
    return {"segments": rows, "coveredPoa": covered, "outsidePoa": outside_initial / total,
            "outsidePoaInitial": outside_initial,
            "model": lab.MODEL["name"], "notices": ["无场景上下文，未重建网格。"]}


def handle(body, *, owner="mcp"):
    if not isinstance(body, dict) or body.get("jsonrpc") != "2.0":
        return 400, _error(-32600, "Invalid Request", request_id=body.get("id") if isinstance(body, dict) else None)
    method = body.get("method")
    request_id = body.get("id")
    if not isinstance(method, str):
        return 400, _error(-32600, "Invalid Request", request_id=request_id)
    if method == "notifications/initialized" or (request_id is None and method.startswith("notifications/")):
        return 202, None
    if method == "initialize":
        params = body.get("params")
        if params is not None and not isinstance(params, dict):
            return 200, _error(-32602, "Invalid params", request_id=request_id)
        requested = (params or {}).get("protocolVersion")
        version = requested if isinstance(requested, str) and requested in PROTOCOLS else PROTOCOLS[0]
        return 200, {"jsonrpc": "2.0", "id": request_id, "result": {
            "protocolVersion": version, "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": SERVER_INFO,
        }}
    if method == "ping":
        return 200, {"jsonrpc": "2.0", "id": request_id, "result": {}}
    if method == "tools/list":
        return 200, {"jsonrpc": "2.0", "id": request_id, "result": {"tools": TOOLS}}
    if method != "tools/call":
        return 200, _error(-32601, "Method not found", request_id=request_id)
    params = body.get("params")
    if not isinstance(params, dict):
        return 200, _error(-32602, "Invalid params", request_id=request_id)
    name = params.get("name")
    args = params.get("arguments", {})
    if not isinstance(name, str) or not isinstance(args, dict):
        return 200, _error(-32602, "Invalid arguments", request_id=request_id)
    try:
        if name == "guitu_assess_risk":
            value = lab.wri(args)
        elif name == "guitu_search_map":
            value = _search(args)
        elif name == "guitu_update_search":
            if args.get("sceneId"):
                scene = lab.recall(owner, args["sceneId"])
                value = lab.result(scene, args["sceneId"], {"searched": args["searched"]}, reuse="MCP 更新")
                value = {k: value[k] for k in ("sceneId", "segments", "plan", "grid", "notices")}
            else:
                value = _update_stateless(args)
        elif name == "guitu_say_direction":
            value = _direction(args)
        else:
            return 200, _tool_error(request_id, f"未知工具：{name}")
    except Exception as exc:
        return 200, _tool_error(request_id, str(exc) or type(exc).__name__)
    return 200, _result(request_id, value)

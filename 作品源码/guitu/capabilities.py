"""能力注册表：首页能力数字与 /api/capabilities 的唯一来源。

tests/test_guide.py 会扫描 amap.py / app.py / falcon.py 里的真实调用点，
断言与本表一一对应（多一个、少一个都算失败），并断言 landing.html 的 data-cap 静态数字一致。
"""
from __future__ import annotations

# role：primary 主路径；fallback 兜底；manual 家属手动触发的唤端（计入主路径）
CAPABILITIES = {
    "mcp": [
        {"name": "maps_weather", "role": "primary", "use": "今日天气（MCP 返回当日预报，按白天/夜间取值；指挥台切到「今日实况」时）",
         "fallback": "Web v3/weather/weatherInfo"},
        {"name": "maps_direction_driving", "role": "primary", "use": "打车接回：老人位置到家的驾车距离与时间",
         "fallback": "Web v3/direction/driving，再失败为直线估算"},
        {"name": "maps_schema_take_taxi", "role": "manual", "use": "打车唤端链接（家属手动触发）"},
        {"name": "maps_schema_navi", "role": "manual", "use": "导航唤端链接（家属手动触发）"},
        {"name": "maps_around_search", "role": "fallback", "use": "周边地标搜索（Web v3/place/around 失败时接管）"},
        {"name": "maps_direction_walking", "role": "fallback", "use": "回家步行路线（Web v3/direction/walking 失败时接管）"},
        {"name": "maps_regeocode", "role": "fallback", "use": "逆地理编码（Web v3/geocode/regeo 失败时接管）"},
    ],
    "web": [
        {"name": "v3/geocode/regeo", "role": "primary", "use": "老人位置逆地理编码"},
        {"name": "v3/place/around", "role": "primary", "use": "周边地标搜索（记忆锚点、引导地标）"},
        {"name": "v3/direction/walking", "role": "primary", "use": "回家步行路线"},
        {"name": "v3/staticmap", "role": "primary", "use": "静态底图（JS API 不可用时）"},
        {"name": "v3/assistant/inputtips", "role": "primary", "use": "设置家庭住址的输入提示"},
        {"name": "v3/place/text", "role": "primary", "use": "地点关键字搜索"},
        {"name": "v3/weather/weatherInfo", "role": "fallback", "use": "今日实况天气（MCP 失败时兜底）"},
        {"name": "v3/direction/driving", "role": "fallback", "use": "驾车路线（MCP 失败时兜底）"},
    ],
    "falcon": [
        {"name": "service", "role": "primary", "use": "猎鹰服务", "apis": ["service/list", "service/add"]},
        {"name": "terminal", "role": "primary", "use": "老人终端", "apis": ["terminal/list", "terminal/add"]},
        {"name": "trace", "role": "primary", "use": "轨迹上报与纠偏查询（开启去噪、关闭绑路）",
         "apis": ["trace/add", "point/upload", "terminal/trsearch"]},
        {"name": "geofence", "role": "primary", "use": "圆形安全区与围栏判定",
         "apis": ["geofence/add/circle", "geofence/update/circle", "geofence/list", "geofence/status/location"]},
    ],
    "jsapi": [{"name": "AMap JS API 2.0", "role": "primary", "use": "指挥台与首页交互地图"}],
}
# 官方 MCP Server tools/list 返回的全部工具（2026-12 录制，共 15 个）；未接入的在首页灰显「未调用」
MCP_LISTED_TOOLS = [
    "maps_weather", "maps_direction_driving", "maps_schema_take_taxi", "maps_schema_navi",
    "maps_around_search", "maps_direction_walking", "maps_regeocode",
    "maps_text_search", "maps_search_detail", "maps_geo", "maps_ip_location", "maps_distance",
    "maps_direction_bicycling", "maps_direction_transit_integrated", "maps_schema_personal_map",
]
GROUP_NAMES = {"mcp": "高德 MCP Server", "web": "Web 服务 API", "falcon": "高德猎鹰", "jsapi": "JS API 2.0"}
GROUP_NOTES = {
    "mcp": "主路径含家属手动触发的打车/导航唤端；兜底项只在 Web 服务失败时调用",
    "falcon": "实时模式真实调用；演示轨迹点为 12-06 录制回放",
}


def counts() -> dict:
    mcp_items = CAPABILITIES["mcp"]
    return {
        "mcpWired": len(mcp_items),
        "mcpPrimary": sum(x["role"] in ("primary", "manual") for x in mcp_items),
        "mcpFallback": sum(x["role"] == "fallback" for x in mcp_items),
        "mcpListed": len(MCP_LISTED_TOOLS),
        "web": len(CAPABILITIES["web"]),
        "falcon": len(CAPABILITIES["falcon"]),
        "falconApis": sum(len(x["apis"]) for x in CAPABILITIES["falcon"]),
        "jsapi": len(CAPABILITIES["jsapi"]),
    }


def payload(ledger: dict | None = None) -> dict:
    if ledger is None:
        import quota
        ledger = quota.snapshot()["ledger"]
    today_rows = {(row["provider"], row["api"]): row for row in ledger.get("rows", [])}
    lifetime_rows = {(row["provider"], row["api"]): row
                     for row in ledger.get("lifetime_rows", ledger.get("rows", []))}

    def status(provider: str, api: str) -> dict:
        today = today_rows.get((provider, api)) or {}
        row = lifetime_rows.get((provider, api)) or {}
        successes = int(row.get("successes", 0) or 0)
        if "successes" not in row and row.get("last_success_at"):
            successes = int(row.get("live", 0) or 0) + int(row.get("mcp", 0) or 0)
        today_successes = int(today.get("successes", 0) or 0)
        if "successes" not in today and today.get("last_success_at"):
            today_successes = int(today.get("live", 0) or 0) + int(today.get("mcp", 0) or 0)
        failures = int(row.get("failures", row.get("fail", 0)) or 0)
        attempts = int(row.get("attempts", 0) or 0) or successes + failures
        today_failures = int(today.get("failures", today.get("fail", 0)) or 0)
        today_attempts = int(today.get("attempts", 0) or 0) or today_successes + today_failures
        verified = successes > 0 and bool(row.get("last_success_at"))
        return {"verified": verified, "verifiedToday": today_successes > 0 and bool(today.get("last_success_at")),
                "implemented": True, "successCount": successes, "attempts": attempts,
                "successes": successes, "failures": failures, "todayAttempts": today_attempts,
                "todaySuccesses": today_successes, "todayFailures": today_failures,
                "lastSuccessAt": row.get("last_success_at")}

    groups = []
    for key in ("mcp", "web", "falcon", "jsapi"):
        items = []
        for original in CAPABILITIES[key]:
            item = dict(original)
            if key == "mcp":
                item.update(status("MCP", item["name"]))
            elif key == "web":
                item.update(status("Web服务", item["name"]))
            elif key == "falcon":
                api_status = {api: status("猎鹰", api) for api in item["apis"]}
                item["apiStatus"] = api_status
                item["implemented"] = True
                item["verified"] = all(value["verified"] for value in api_status.values())
                verified = [value for value in api_status.values() if value["verified"]]
                item["lastSuccessAt"] = max((value["lastSuccessAt"] for value in verified), default=None)
                item["groupCoverage"] = {
                    "verified": len(verified),
                    "total": len(api_status),
                    "ratio": round(len(verified) / len(api_status), 4) if api_status else 0,
                }
            else:
                item.update({"implemented": True, "verified": False, "verifiedToday": False,
                             "successCount": 0, "todaySuccesses": 0, "lastSuccessAt": None})
            items.append(item)
        group = {"key": key, "name": GROUP_NAMES[key], "items": items}
        if key == "mcp":
            group["listed"] = list(MCP_LISTED_TOOLS)
        if key in GROUP_NOTES:
            group["note"] = GROUP_NOTES[key]
        groups.append(group)
    return {"version": 1, "counts": counts(), "groups": groups,
            "verificationNote": "verified 仅表示台账中存在成功且有时间戳；失败尝试不计入 successCount。implemented 表示已在代码中接线；缓存、录制回放和本地计算不计为实测成功。"}

"""归途雷达 · 高德服务层

统一封装本作品用到的高德能力，并为每一次调用留下「决策链」记录：
- Web 服务 API：周边搜索 / 步行路径规划（解析 walk_type 特殊路段）/ 逆地理编码 / 实时天气 / 静态地图
- 高德 MCP Server：周边搜 / 步行路径 / 逆地理兜底 / 打车与导航唤端 / 工具清单
- 离线快照回放：没有 Key（评委离线运行）或 --mock 演示模式时，回放 tools/make_snapshot.py
  事先录制的「高德真实返回数据」，保证演示稳定且数据真实。

只依赖 Python 标准库。
"""
from __future__ import annotations

import http.client
import json
import math
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import mcp
import quota

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
SNAPSHOT_PATH = os.path.join(DATA_DIR, "demo_snapshot.json")
BASEMAP_PATH = os.path.join(DATA_DIR, "demo_basemap.png")
REST = "https://restapi.amap.com"

# 高德步行路径 walk_type 编码（官方文档）
WALK_TYPES = {
    0: "普通道路", 1: "人行横道", 3: "地下通道", 4: "过街天桥", 5: "地铁通道",
    6: "公园", 7: "广场", 8: "扶梯", 9: "直梯", 10: "索道", 11: "空中通道",
    12: "建筑物穿越", 13: "行人通道", 14: "游船", 15: "观光车", 16: "滑道",
    18: "扩路", 19: "道路附属连接线", 20: "阶梯",
}
# 对认知障碍老人独自步行有风险的特殊路段
RISKY_WALK_TYPES = {1: "人行横道", 3: "地下通道", 4: "过街天桥", 5: "地铁通道", 8: "扶梯", 20: "阶梯"}

MIN_REQUEST_INTERVAL = 0.35   # 免费 Key 有 QPS 限制，统一限速
_LAST_REQUEST_TS = 0.0
_HTTP_LOCK = threading.Lock()


class AmapError(RuntimeError):
    """高德接口失败，消息可直接展示。"""


# ── 地理小工具 ──────────────────────────────────────────────
def point(text: str) -> tuple[float, float]:
    lon, lat = str(text).split(",")[:2]
    lon, lat = float(lon), float(lat)
    if not (-180 <= lon <= 180 and -90 <= lat <= 90):
        raise ValueError("经纬度超出范围")
    return lon, lat


def fmt(lon: float, lat: float) -> str:
    return f"{lon:.6f},{lat:.6f}"


def haversine(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    radius = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = math.radians(lat2 - lat1), math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * radius * math.asin(math.sqrt(a))


def dist(a: str, b: str) -> float:
    (lon1, lat1), (lon2, lat2) = point(a), point(b)
    return haversine(lon1, lat1, lon2, lat2)


def bearing(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def offset(lon: float, lat: float, bearing_deg: float, meters: float) -> tuple[float, float]:
    dlat = meters * math.cos(math.radians(bearing_deg)) / 110540.0
    dlon = meters * math.sin(math.radians(bearing_deg)) / (111320.0 * math.cos(math.radians(lat)))
    return lon + dlon, lat + dlat


COMPASS = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"]


def compass(deg: float) -> str:
    return COMPASS[int((deg + 22.5) % 360 // 45)]


# ── 决策链（调用追踪）────────────────────────────────────────
class Trace:
    """记录一次研判里调用了哪些能力、耗时多少、得到什么结论。"""

    def __init__(self) -> None:
        self.steps: list[dict] = []
        self.started = time.time()

    def add(self, provider: str, api: str, title: str, detail: str = "",
            ms: float | None = None, ok: bool = True, source: str = "live", fallback: str = "") -> dict:
        step = {
            "provider": provider,     # 猎鹰 / Web服务 / MCP / 本地模型 / 离线快照
            "api": api,               # 具体接口或模块名
            "title": title,           # 这一步做了什么
            "detail": detail,         # 结论
            "ms": max(1, int(round(ms))) if ms is not None else None,
            "ok": bool(ok),
            "source": source,
        }
        if fallback:
            step["fallback"] = fallback
        quota.note(provider, api, title, source, ok)
        self.steps.append(step)
        return step

    def to_list(self) -> list[dict]:
        return list(self.steps)


_TRACE = threading.local()


def begin_trace() -> Trace:
    trace = Trace()
    _TRACE.current = trace
    return trace


def current_trace() -> Trace | None:
    return getattr(_TRACE, "current", None)


def last_trace_entry() -> dict:
    trace = current_trace()
    rows = trace.to_list() if trace else []
    return rows[-1] if rows else {}


LIVE_WEATHER_LABELS = {"mcp": "今日天气 · 高德 MCP maps_weather（当日预报）", "live": "今日实况 · 高德 Web 天气（MCP 失败兜底）",
                       "cache": "今日实况 · 30 分钟缓存"}


def live_weather_item(data: dict, entry: dict) -> dict | None:
    """只有真正来自实时调用或其缓存的天气才算「今日实况」；退回录制的一律返回 None。"""
    source = (entry or {}).get("source") or ""
    if not data or source not in LIVE_WEATHER_LABELS:
        return None
    label = "今日天气预报 · 30 分钟缓存" if source == "cache" and data.get("forecast") else LIVE_WEATHER_LABELS[source]
    return {**data, "source": source, "label": label}


def end_trace() -> list[dict]:
    trace = current_trace()
    _TRACE.current = None
    return trace.to_list() if trace else []


def note(provider: str, api: str, title: str, detail: str = "", ms: float | None = None,
         ok: bool = True, source: str = "local", fallback: str = "") -> None:
    trace = current_trace()
    if trace is not None:
        trace.add(provider, api, title, detail, ms, ok, source, fallback)
    else:
        quota.note(provider, api, title, source, ok)


# ── HTTP ──────────────────────────────────────────────────
def _throttle() -> None:
    global _LAST_REQUEST_TS
    with _HTTP_LOCK:
        wait = MIN_REQUEST_INTERVAL - (time.time() - _LAST_REQUEST_TS)
        if wait > 0:
            time.sleep(wait)
        _LAST_REQUEST_TS = time.time()


def _http_error_text(exc: urllib.error.HTTPError) -> str:
    raw = exc.read(2000).decode("utf-8", "replace")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        data = {}
    details = [f"{key}={data[key]}" for key in ("errcode", "infocode", "errmsg", "info", "message")
               if isinstance(data, dict) and key in data]
    return f"HTTP {exc.code}" + (("；" + "；".join(details)) if details else (("；" + raw[:300]) if raw else ""))


def get_json(url: str, params: dict, timeout: float = 2.5) -> dict:
    _throttle()
    full = url + "?" + urllib.parse.urlencode(params, safe=",|*:;")
    request = urllib.request.Request(full, headers={"User-Agent": "guitu-radar/2.0"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        raise AmapError(f"高德接口 {_http_error_text(exc)}") from exc
    if not isinstance(data, dict):
        raise AmapError("高德接口返回格式异常")
    return data


def get_bytes(url: str, timeout: float = 3.0) -> tuple[bytes, str]:
    _throttle()
    request = urllib.request.Request(url, headers={"User-Agent": "guitu-radar/2.0"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as resp:
            return resp.read(), resp.headers.get("Content-Type", "")
    except urllib.error.HTTPError as exc:
        raise AmapError(f"高德接口 {_http_error_text(exc)}") from exc


# ── 离线快照 ────────────────────────────────────────────────
_SNAPSHOT: dict | None = None


def snapshot() -> dict:
    """读取离线快照（高德真实返回数据的录制版）。"""
    global _SNAPSHOT
    if _SNAPSHOT is None:
        try:
            with open(SNAPSHOT_PATH, encoding="utf-8") as fh:
                _SNAPSHOT = json.load(fh)
        except (OSError, json.JSONDecodeError):
            _SNAPSHOT = {}
    return _SNAPSHOT


def reload_snapshot() -> None:
    global _SNAPSHOT
    _SNAPSHOT = None


def _nearest(entries: list[dict], location: str, field: str, max_m: float, *, first_tie: bool = False) -> dict | None:
    best, best_d = None, max_m
    for entry in entries or []:
        try:
            d = dist(entry[field], location)
        except (KeyError, ValueError, TypeError, IndexError):
            continue
        if d < best_d or (d == best_d and (best is None or not first_tie)):
            best, best_d = entry, d
    return best


def snapshot_meta() -> dict:
    return (snapshot().get("meta") or {})


# ── 缓存 ──────────────────────────────────────────────────
_CACHE: dict[tuple, tuple[float, object]] = {}
_CACHE_LOCK = threading.Lock()


def near_demo(location: str, meters: float = 50) -> bool:
    home = snapshot_meta().get("home")
    return bool(home and dist(home, location) < meters)


def coord_key(location: str, digits: int = 5) -> tuple[float, float]:
    lon, lat = point(location)
    return round(lon, digits), round(lat, digits)


def _cache_get(key: tuple, ttl: float):
    with _CACHE_LOCK:
        item = _CACHE.get(key)
        if item and time.monotonic() - item[0] < ttl:
            return item[1]
    return None


def _cache_put(key: tuple, value) -> None:
    with _CACHE_LOCK:
        _CACHE[key] = (time.monotonic(), value)
        if len(_CACHE) > 400:
            _CACHE.pop(next(iter(_CACHE)))


def wgs84_to_gcj02(location: str) -> str:
    """国内浏览器 WGS-84 定位转高德使用的 GCJ-02，不出网。"""
    lon, lat = point(location)
    if not (72.004 <= lon <= 137.8347 and 0.8293 <= lat <= 55.8271):
        return fmt(lon, lat)
    a, ee = 6378245.0, 0.00669342162296594323
    def transform_lat(x, y):
        ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * math.sqrt(abs(x))
        ret += (20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0 / 3.0
        ret += (20.0 * math.sin(y * math.pi) + 40.0 * math.sin(y / 3.0 * math.pi)) * 2.0 / 3.0
        ret += (160.0 * math.sin(y / 12.0 * math.pi) + 320 * math.sin(y * math.pi / 30.0)) * 2.0 / 3.0
        return ret
    def transform_lon(x, y):
        ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * math.sqrt(abs(x))
        ret += (20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0 / 3.0
        ret += (20.0 * math.sin(x * math.pi) + 40.0 * math.sin(x / 3.0 * math.pi)) * 2.0 / 3.0
        ret += (150.0 * math.sin(x / 12.0 * math.pi) + 300.0 * math.sin(x / 30.0 * math.pi)) * 2.0 / 3.0
        return ret
    dlat = transform_lat(lon - 105.0, lat - 35.0)
    dlon = transform_lon(lon - 105.0, lat - 35.0)
    rad = lat * math.pi / 180.0
    magic = 1 - ee * math.sin(rad) ** 2
    sqrt_magic = math.sqrt(magic)
    return fmt(lon + dlon * 180.0 / (a / sqrt_magic * math.cos(rad) * math.pi),
               lat + dlat * 180.0 / ((a * (1 - ee)) / (magic * sqrt_magic) * math.pi))


def _timed_out(exc: Exception) -> bool:
    return any(isinstance(cause, TimeoutError) for cause in (exc, getattr(exc, "reason", None), exc.__cause__))


def _failure_reason(exc: Exception) -> str:
    if _timed_out(exc):
        return "调用超时"
    if isinstance(exc, (AmapError, mcp.McpError)):
        return str(exc)
    return "调用失败或返回格式异常"


def web_json(api: str, params: dict) -> dict:
    data = get_json(f"{REST}/{api}", params)
    if str(data.get("status")) != "1":
        details = [f"status {data['status']}" ] if data.get("status") is not None else []
        details.extend(f"{name} {data[name]}" for name in ("errcode", "infocode", "info", "errmsg")
                       if data.get(name) not in (None, ""))
        raise AmapError("上游返回失败" + (f"（{'；'.join(details)}）" if details else ""))
    return data


def try_capability(kind: str, provider: str, api: str, title: str, call, summary,
                   *, fallback: str = "", failure_cache: tuple | None = None):
    """返回（有效结果, 失败原因）。配额耗尽和冷却期间不计为出网。"""
    try:
        quota.check_visitor()
    except quota.VisitorLimit as exc:
        return None, quota.visitor_failure_reason(str(exc)) if isinstance(exc, quota.VisitorLimit) else str(exc)
    if failure_cache is not None:
        cached = _cache_get(failure_cache, 45)
        if cached:
            return None, cached
        cooldown = _cache_get(("timeout", provider), 10)
        if cooldown:
            return None, cooldown
    try:
        allowed = quota.allow(kind) if provider == "MCP" else quota.claim(kind)
    except quota.VisitorLimit as exc:
        return None, quota.visitor_failure_reason(str(exc)) if isinstance(exc, quota.VisitorLimit) else str(exc)
    if not allowed:
        return None, f"{provider}今日额度已用完"
    t0 = time.monotonic()
    source = "mcp" if provider == "MCP" else "live"
    try:
        result = call()
        if not result:
            raise AmapError("上游无结果")
    except (quota.VisitorLimit, mcp.McpQuotaLimit) as exc:
        return None, quota.visitor_failure_reason(str(exc)) if isinstance(exc, quota.VisitorLimit) else str(exc)
    except (RuntimeError, OSError, http.client.HTTPException, ValueError, TypeError, KeyError, IndexError,
            AttributeError, OverflowError) as exc:
        reason = f"{provider}{_failure_reason(exc)}"
        failed_api = exc.api if isinstance(exc, mcp.McpError) and exc.api else api
        failed_title = {"initialize": "建立 MCP 会话", "tools/list": "MCP 工具清单"}.get(failed_api, title)
        note(provider, failed_api, failed_title, reason, (time.monotonic() - t0) * 1000, False, source, fallback)
        if failure_cache is not None:
            _cache_put(failure_cache, reason)
            if _timed_out(exc):
                _cache_put(("timeout", provider), f"{reason}，暂缓重试")
        return None, reason
    note(provider, api, title, summary(result), (time.monotonic() - t0) * 1000, True, source, fallback)
    return result, ""


def _try_mcp_fallback(api: str, title: str, call, summary, web_reason: str,
                      cache_key: tuple, demo: bool):
    result, reason = try_capability("mcp", "MCP", api, title, call, summary,
                                    fallback=f"{web_reason}，改用高德 MCP",
                                    failure_cache=("fail", api, *cache_key) if demo else None)
    if result or quota.is_visitor_failure(reason) or reason == web_reason:
        return result, reason
    return None, f"{web_reason}；{reason}"


def _recorded(reason: str) -> str:
    if quota.is_visitor_failure(reason):
        reason = quota.visitor_failure_reason(reason)
    return f"{reason}，改用 12-06 录制的高德真实数据"


def _empty_result(api: str, title: str, reason: str) -> None:
    note("本地模型", api, title, "无可用结果", ok=False,
         fallback=f"{reason}，该查询无录制数据")


# ── 周边地标 ────────────────────────────────────────────────
def _clean_poi(poi: dict, origin: str | None = None) -> dict | None:
    loc = str(poi.get("location") or "")
    if "," not in loc:
        return None
    item = {
        "name": str(poi.get("name") or ""),
        "location": loc,
        "address": poi.get("address") if isinstance(poi.get("address"), str) else "",
        "typecode": str(poi.get("typecode") or ""),
        "type": str(poi.get("type") or ""),
    }
    if origin:
        try:
            item["distance_m"] = int(dist(origin, loc))
        except ValueError:
            item["distance_m"] = 0
    elif poi.get("distance"):
        try:
            item["distance_m"] = int(float(poi["distance"]))
        except (TypeError, ValueError):
            pass
    return item


def _around_snapshot(location: str, keywords: str, radius: int, limit: int) -> list[dict] | None:
    entries = [item for item in snapshot().get("around") or [] if item.get("keywords") == keywords]
    entry = _nearest(entries, location, "center", 160, first_tie=True)
    if entry is None:
        return None
    pois = [p for p in (_clean_poi(p, location) for p in entry.get("pois") or []) if p]
    return [p for p in pois if p.get("distance_m", 0) <= radius][:limit]


def around(key: str | None, location: str, keywords: str, radius: int = 500,
           offline: bool = False, limit: int = 10, *, types: str = "") -> list[dict]:
    """周边搜：缓存 → Web 服务 → MCP → 录制回放。"""
    api, title = "v3/place/around", f"周边搜「{keywords}」"
    reasons = []
    if key and not offline:
        demo = near_demo(location, 3200)
        cache_key = (api, keywords, types, coord_key(location, 4), radius, limit)
        cached = _cache_get(cache_key, 3600 if demo else 600)
        if cached is not None:
            provider, cached_api, pois = cached
            note(provider, cached_api, title, f"{len(pois)} 个地标（缓存）", source="cache")
            return pois

        def web_pois() -> list[dict]:
            params = {"key": key, "location": location, "radius": radius,
                      "sortrule": "distance", "offset": limit, "page": 1, "extensions": "base"}
            if types:
                params["types"] = types
            else:
                params["keywords"] = keywords.split("|", 1)[0]
            data = web_json(api, params)
            return [p for p in (_clean_poi(p) for p in data.get("pois") or []) if p][:limit]

        mcp_keyword = keywords.split("|", 1)[0]

        def mcp_pois() -> list[dict]:
            pois = mcp.around_search(key, location, mcp_keyword, radius=radius)
            return [p for p in (_clean_poi(p, location) for p in pois) if p and p["distance_m"] <= radius][:limit]

        def summary(pois):
            return f"{len(pois)} 个地标"

        pois, reason = try_capability("search", "Web服务", api, title, web_pois, summary,
                                      failure_cache=("fail", *cache_key) if demo else None)
        if pois:
            _cache_put(cache_key, ("Web服务", api, pois))
            return pois
        reasons.append(reason)
        mcp_api = "maps_around_search"
        mcp_title = f"周边搜「{mcp_keyword}」"
        pois, reason = try_capability("mcp", "MCP", mcp_api, mcp_title, mcp_pois, summary,
                                      fallback=f"{reason}，改用 MCP 周边搜",
                                      failure_cache=("fail", mcp_api, *cache_key) if demo else None)
        if pois:
            _cache_put(cache_key, ("MCP", mcp_api, pois))
            return pois
        reasons.append(reason)
    visitor_reasons = [reason for reason in reasons if quota.is_visitor_failure(reason)]
    if visitor_reasons:
        reasons = [visitor_reasons[0]]
    pois = _around_snapshot(location, keywords, radius, limit)
    if pois is not None and (pois or not reasons):
        note("离线快照", "place/around", title, f"{len(pois)} 个地标（录制的高德真实数据）",
             ok=True, source="snapshot", fallback=_recorded("；".join(reasons)) if reasons else "")
        return pois
    if reasons:
        _empty_result(api, title, "；".join(reasons))
    else:
        note("离线快照", "place/around", title, "该位置无录制数据", ok=False, source="snapshot")
    return []


# ── 步行路径（解析 walk_type）─────────────────────────────────
def _parse_polyline(polyline: str) -> list[list[float]]:
    out: list[list[float]] = []
    for pair in str(polyline or "").split(";"):
        if "," not in pair:
            continue
        try:
            lon, lat = pair.split(",")[:2]
            out.append([round(float(lon), 6), round(float(lat), 6)])
        except ValueError:
            continue
    return out


def parse_walking(path: dict, *, from_mcp: bool = False) -> dict:
    """把高德步行路线解析成：距离、时长、几何、特殊路段统计（过街/天桥/地下通道/阶梯…）、路线复杂度。

    复杂度对认知障碍老人很关键：每一个转弯都是一个"可能走错"的决策点，
    主干道辅路旁步行则意味着车流风险 —— 复杂路线不适合让老人自己走回家，应改为原地等待 + 上门接回。"""
    steps_out, geometry = [], []
    risky: dict[str, int] = {}
    turns = 0
    arterial: dict[str, int] = {}
    steps = path.get("steps") or []
    risk_unknown = from_mcp and not steps
    for step in steps:
        raw_type = step.get("walk_type")
        try:
            wt = int(raw_type if from_mcp else raw_type or 0)
        except (TypeError, ValueError):
            wt = None if from_mcp else 0
        if from_mcp and wt not in WALK_TYPES:
            risk_unknown = True
        pts = _parse_polyline(step.get("polyline"))
        geometry.extend(pts if not geometry else pts[1:] if pts and geometry[-1] == pts[0] else pts)
        road = step.get("road")
        road = road if isinstance(road, str) else ""
        action = step.get("action")
        action = action if isinstance(action, str) else ""
        distance = int(float(step.get("distance") or 0))
        text = str(step.get("instruction") or "")
        steps_out.append({
            "instruction": text,
            "road": road,
            "distance_m": distance,
            "action": action,
            "walk_type": wt,
            "walk_type_name": WALK_TYPES.get(wt, "未知" if from_mcp else "普通道路"),
        })
        turn_text = text if from_mcp and not action else action
        if any(w in turn_text for w in ("左转", "右转", "左前方", "右前方", "左后方", "右后方", "掉头")):
            turns += 1
        if road and distance >= 200 and road.endswith(("大街", "大道", "路", "辅路", "环路")):
            arterial[road] = arterial.get(road, 0) + distance
        if wt in RISKY_WALK_TYPES:
            name = RISKY_WALK_TYPES[wt]
            risky[name] = risky.get(name, 0) + 1
        for word, name in (("人行横道", "人行横道"), ("天桥", "过街天桥"), ("地下通道", "地下通道"), ("台阶", "阶梯")):
            if word in text and wt not in RISKY_WALK_TYPES and (not from_mcp or wt in WALK_TYPES):
                risky[name] = risky.get(name, 0) + 1
    arterial_m = sum(arterial.values())
    level = "简单" if turns <= 2 else "中等" if turns <= 5 else "复杂"
    return {
        "distance_m": int(float(path.get("distance") or 0)),
        "duration_s": int(float(path.get("duration") or 0)),
        "geometry": geometry,
        "steps": steps_out,
        "risky": risky,
        **({"risk_unknown": True} if risk_unknown else {}),
        "complexity": {
            "turns": turns,
            "level": level,
            "arterial_m": arterial_m,
            "arterial_roads": sorted(arterial, key=lambda r: -arterial[r])[:3],
            "self_return": level == "简单" and arterial_m < 600 and not risky and not risk_unknown,
        },
    }


def _walking_snapshot(origin: str, destination: str) -> dict | None:
    entries = [item for item in snapshot().get("walking") or []
               if dist(item["destination"], destination) <= 90]
    entry = _nearest(entries, origin, "origin", 90, first_tie=True)
    return entry["route"] if entry else None


def walking(key: str | None, origin: str, destination: str, offline: bool = False) -> dict | None:
    """步行路径规划。返回 parse_walking 的结果；无匹配路线返回 None。"""
    api, title = "v3/direction/walking", "回家步行路线"
    reason = ""
    if key and not offline:
        demo = near_demo(origin, 3200) and near_demo(destination, 3200)
        cache_key = (api, coord_key(origin), coord_key(destination))
        cached = _cache_get(cache_key, 7200 if demo else 900)
        if cached is not None:
            provider, cached_api, route = cached
            note(provider, cached_api, title, _route_summary(route) + "（缓存）", source="cache")
            return route

        def web_route():
            data = web_json(api, {"key": key, "origin": origin, "destination": destination})
            route = _walking_route(data)
            return route if route and len(route["geometry"]) >= 2 else None

        def mcp_route():
            route = _walking_route(mcp.walking(key, origin, destination), from_mcp=True)
            return route if route and route["distance_m"] > 0 else None

        route, reason = try_capability("route", "Web服务", api, title, web_route, _route_summary,
                                       failure_cache=("fail", *cache_key) if demo else None)
        if route:
            _cache_put(cache_key, ("Web服务", api, route))
            return route
        mcp_api = "maps_direction_walking"
        route, mcp_reason = _try_mcp_fallback(mcp_api, title, mcp_route, _route_summary, reason, cache_key, demo)
        if route:
            _cache_put(cache_key, ("MCP", mcp_api, route))
            return route
        reason = mcp_reason
    route = _walking_snapshot(origin, destination)
    if route:
        note("离线快照", "direction/walking", title, _route_summary(route),
             ok=True, source="snapshot", fallback=_recorded(reason) if reason else "")
        return route
    if reason:
        note("本地模型", "distance/straight", title, f"两点直线距离约 {int(dist(origin, destination))} 米",
             source="estimate", fallback=f"{reason}，该位置无录制路线，改用直线距离")
    else:
        note("离线快照", "direction/walking", title, "该位置无录制数据，改用直线估算", ok=False, source="snapshot")
    return None


def _walking_route(data: dict, *, from_mcp: bool = False) -> dict | None:
    paths = (data.get("route") or {}).get("paths") or []
    return parse_walking(paths[0], from_mcp=from_mcp) if paths else None


def _route_summary(route: dict) -> str:
    risky = route.get("risky") or {}
    cx = route.get("complexity") or {}
    parts = [f"{route.get('distance_m', 0)} 米 · 约 {max(1, round(route.get('duration_s', 0) / 60))} 分钟"]
    if cx:
        parts.append(f"{cx.get('turns', 0)} 个转弯（{cx.get('level', '—')}）")
    if risky:
        parts.append("、".join(f"{k}×{v}" for k, v in risky.items()))
    if route.get("risk_unknown"):
        parts.append("部分或全部风险路段未知（walk_type 缺失或未识别）")
    if not route.get("geometry"):
        parts.append("未返回路线几何")
    if cx.get("arterial_m"):
        parts.append(f"主干道旁 {cx['arterial_m']} 米")
    return " · ".join(parts)


# ── 逆地理 ─────────────────────────────────────────────────
def _parse_regeo(reg: dict, *, from_mcp: bool = False) -> dict | None:
    def text(value) -> str:
        return value if isinstance(value, str) else ""

    comp = reg.get("addressComponent") or (reg if from_mcp else {})
    street = comp.get("streetNumber") or {}
    pois = reg.get("pois") or []
    address = text(reg.get("formatted_address"))
    city = text(comp.get("city"))
    province = text(comp.get("province"))
    district = text(comp.get("district"))
    if from_mcp and not address:
        # 高德公开的 MCP 实现只返回行政区，其中 province 拼作 provice。
        province = province or text(comp.get("provice"))
        address = text(reg.get("address")) or "".join(dict.fromkeys((province, city, district)))
    if not address:
        return None
    return {"address": address, "adcode": text(comp.get("adcode")), "city": city or province,
            "district": district,
            "street": text(street.get("street")) + text(street.get("number")) if isinstance(street, dict) else "",
            "poi": text(pois[0].get("name")) if isinstance(pois, list) and pois else ""}


def regeo(key: str | None, location: str, offline: bool = False) -> dict:
    """坐标 → 地址、行政区编码（天气用）、最近的 POI。"""
    api, title = "v3/geocode/regeo", "逆地理编码"
    empty = {"address": "", "adcode": "", "city": "", "district": "", "street": "", "poi": ""}
    reason = ""
    if key and not offline:
        demo = near_demo(location, 3200)
        cache_key = (api, coord_key(location, 4))
        cached = _cache_get(cache_key, 7200 if demo else 1800)
        if cached is not None:
            provider, cached_api, result = cached
            note(provider, cached_api, title, result["address"], source="cache")
            return result

        def web_address() -> dict | None:
            data = web_json(api, {"key": key, "location": location, "extensions": "all", "radius": 200})
            return _parse_regeo(data.get("regeocode") or {})

        def mcp_address() -> dict | None:
            data = mcp.regeo(key, location)
            return _parse_regeo(data.get("regeocode") or data, from_mcp=True)

        def summary(result):
            return result["address"]

        result, reason = try_capability("reverse", "Web服务", api, title, web_address, summary,
                                        failure_cache=("fail", *cache_key) if demo else None)
        if result:
            _cache_put(cache_key, ("Web服务", api, result))
            return result
        mcp_api = "maps_regeocode"
        result, mcp_reason = _try_mcp_fallback(mcp_api, title, mcp_address, summary, reason, cache_key, demo)
        if result:
            _cache_put(cache_key, ("MCP", mcp_api, result))
            return result
        reason = mcp_reason
    entry = _nearest(snapshot().get("regeo") or [], location, "location", 400)
    if entry:
        data = dict(empty, **(entry.get("data") or {}))
        note("离线快照", "geocode/regeo", title, data.get("address") or "—",
             ok=True, source="snapshot", fallback=_recorded(reason) if reason else "")
        return data
    if reason:
        _empty_result(api, title, reason)
    return empty


# ── 天气 ──────────────────────────────────────────────────
def _weather_payload(data):
    if not isinstance(data, dict):
        return None
    candidates = [data, data.get("data")]
    lives = data.get("lives")
    if isinstance(lives, list) and lives:
        candidates.insert(0, lives[0])
    for item in candidates:
        if isinstance(item, dict) and item.get("weather") and item.get("temperature") not in (None, ""):
            return {k: item.get(k) for k in ("weather", "temperature", "winddirection", "windpower",
                                               "humidity", "reporttime", "city", "adcode") if k in item}
    return _forecast_payload(data)


def _forecast_payload(data):
    """MCP maps_weather 只返回逐日预报（实测 2026-12-08）：取北京时间今天，按白天 / 夜间挑对应一栏，并标明是预报。"""
    forecasts = data.get("forecasts") if isinstance(data, dict) else None
    if not isinstance(forecasts, list) or not forecasts:
        return None
    local = time.gmtime(time.time() + 8 * 3600)
    today = time.strftime("%Y-%m-%d", local)
    item = next((f for f in forecasts if isinstance(f, dict) and f.get("date") == today), None)
    if item is None:
        return None
    half, part = ("day", "白天") if 6 <= local.tm_hour < 18 else ("night", "夜间")
    weather, temp = item.get(f"{half}weather"), item.get(f"{half}temp")
    if not weather or temp in (None, ""):
        return None
    return {"weather": weather, "temperature": str(temp), "winddirection": item.get(f"{half}wind"),
            "windpower": item.get(f"{half}power"), "reporttime": f"{today} {part}预报",
            "city": data.get("city"), "forecast": True}


def weather(key: str | None, adcode: str, offline: bool = False, *, location: str = "",
            allow_recorded: bool = True) -> dict:
    """今日实况：MCP 主路径、Web 兜底，最后回到 12-06 录制天气。"""
    api, title = "v3/weather/weatherInfo", "实时天气"
    recorded = snapshot().get("weather") or {}
    adcode = str(adcode or "").strip()
    demo = bool(location and near_demo(location, 3200))
    reason = ""
    if key and not offline and adcode:
        cache_key = ("weather-live", adcode)
        cached = _cache_get(cache_key, 1800)
        if cached is not None:
            if isinstance(cached, tuple) and len(cached) == 3:
                provider, cached_api, payload = cached
            else:
                provider, cached_api, payload = ("MCP", "maps_weather", cached)
            note(provider, cached_api, title, f"{payload.get('weather')} {payload.get('temperature')}℃（30 分钟缓存）", source="cache")
            return payload
        result, reason = try_capability("mcp", "MCP", "maps_weather", title,
                                        lambda: _weather_payload(mcp.call_tool(key, "maps_weather", {"city": adcode})),
                                        lambda v: f"{v.get('weather')} {v.get('temperature')}℃",
                                        fallback="失败后改用 Web v3/weather/weatherInfo",
                                        failure_cache=("fail", "maps_weather", adcode))
        if result:
            _cache_put(cache_key, ("MCP", "maps_weather", result))
            return result
        web_result, web_reason = try_capability("weather", "Web服务", api, title,
            lambda: _weather_payload(web_json(api, {"key": key, "city": adcode, "extensions": "base"})),
            lambda v: f"{v.get('weather')} {v.get('temperature')}℃",
            fallback=f"MCP maps_weather 失败（{reason}）后使用 Web 服务",
            failure_cache=("fail", api, adcode))
        if web_result:
            _cache_put(cache_key, ("Web服务", api, web_result))
            return web_result
        reason = f"MCP maps_weather：{reason}；Web 天气：{web_reason}"
    elif key and not offline:
        reason = "无法取得行政区编码"
    if allow_recorded and (demo or offline or not key or adcode == str(recorded.get("adcode") or "")):
        data = recorded.get("data") or {}
        if data:
            note("离线快照", "weather/weatherInfo", title,
                 f"{data.get('weather')} {data.get('temperature')}℃（录制于 {data.get('reporttime', '')[:16]}）",
                 ok=True, source="snapshot", fallback=_recorded(reason) if reason else "")
            return data
    if reason:
        _empty_result(api, title, reason)
    return {}


# ── MCP 唤端 ───────────────────────────────────────────────
def _recorded_point(location: str) -> str:
    entry = _nearest(snapshot().get("regeo") or [], location, "location", 50)
    if entry:
        return entry["location"]
    # 演示路线上的安全区内报点不一定录制了逆地理。
    meta = snapshot_meta()
    entries = [{"location": p} for p in [meta.get("home"), *(meta.get("sim_path") or [])] if p]
    entry = _nearest(entries, location, "location", 50)
    return entry["location"] if entry else ""


def _schema_uri(key, api, title, coords, web_url, call, offline):
    web = web_url(*coords)
    if offline or not key:
        quota.note("本地模型", api, title, "local", True)
        return {"uri": "", "web": web, "source": "offline"}
    cache_key = (api, *(coord_key(location) for location in coords))
    cached = _cache_get(cache_key, 900)
    if cached:
        note("MCP", api, title, "唤端链接（缓存）", source="cache")
        return {"uri": cached, "web": web, "source": "cache"}
    recorded = [_recorded_point(location) for location in coords]
    uri, reason = try_capability("mcp", "MCP", api, title, call, lambda _: "已生成唤端链接",
                                 failure_cache=("fail", *cache_key) if all(recorded) else None)
    if uri:
        _cache_put(cache_key, uri)
        return {"uri": uri, "web": web, "source": "mcp"}
    if all(recorded):
        note("离线快照", api, title, "由录制坐标生成网页链接", source="snapshot",
             fallback=_recorded(reason) if quota.is_visitor_failure(reason) else f"{reason}，用录制坐标生成高德网页链接")
        return {"uri": "", "web": web_url(*recorded), "source": "snapshot"}
    if quota.is_visitor_failure(reason):
        reason = quota.visitor_failure_reason(reason)
    note("本地模型", api, title, "由请求坐标生成网页链接", fallback=f"{reason}，改用高德网页链接")
    return {"uri": "", "web": web, "source": "fallback"}


def _driving_summary(data):
    if not isinstance(data, dict):
        return None
    roots = [data, data.get("data"), data.get("route")]
    for root in roots:
        if not isinstance(root, dict):
            continue
        paths = root.get("paths")
        if isinstance(paths, list) and paths and isinstance(paths[0], dict):
            path = paths[0]
        elif "distance" in root and "duration" in root:
            path = root
        else:
            continue
        try:
            distance, duration = int(float(path.get("distance"))), int(float(path.get("duration")))
        except (TypeError, ValueError, OverflowError):
            continue
        if distance > 0 and duration > 0:
            return {"distance_m": distance, "duration_s": duration}
    return None


def driving(key: str | None, origin: str, destination: str, offline: bool = False) -> dict:
    """驾车 ETA：MCP、Web 服务、最后使用明确标注的直线估算。"""
    api, title = "v3/direction/driving", "打车接回驾车路线"
    recorded = bool(offline or not key)
    if not recorded:
        cache_key = (api, coord_key(origin), coord_key(destination))
        cached = _cache_get(cache_key, 1800)
        if cached:
            note("Web服务", api, title, "驾车路线（缓存）", source="cache")
            return {**cached, "source": "cache", "api": "maps_direction_driving", "label": "高德路线缓存"}
        try:
            result, reason = try_capability("mcp", "MCP", "maps_direction_driving", title,
                lambda: _driving_summary(mcp.call_tool(key, "maps_direction_driving", {"origin": origin, "destination": destination})),
                lambda v: f"驾车 {v['distance_m']} 米 · {v['duration_s']} 秒",
                fallback="失败后改用 Web v3/direction/driving", failure_cache=("fail", "maps_direction_driving", *cache_key))
        except Exception as exc:
            result, reason = None, str(exc)
        if result:
            _cache_put(cache_key, result)
            return {**result, "source": "mcp", "api": "maps_direction_driving", "label": "高德 MCP 驾车路线"}
        web, web_reason = try_capability("route", "Web服务", api, title,
            lambda: _driving_summary(web_json(api, {"key": key, "origin": origin, "destination": destination})),
            lambda v: f"驾车 {v['distance_m']} 米 · {v['duration_s']} 秒",
            fallback=f"MCP 驾车路线失败（{reason}）后使用 Web 服务",
            failure_cache=("fail", api, *cache_key))
        if web:
            _cache_put(cache_key, web)
            return {**web, "source": "live", "api": api, "label": "高德 Web 驾车路线"}
        reason = f"MCP：{reason}；Web：{web_reason}"
    else:
        reason = "离线回放模式没有驾车录制数据"
    distance = max(0, int(dist(origin, destination) * 1.35))
    duration = max(60, int(distance / 8.33))
    note("本地模型", api, title, f"直线距离折算估算 {distance} 米 · {duration} 秒", source="estimate", fallback=reason)
    return {"distance_m": distance, "duration_s": duration,
            "text": f"驾车估算约 {distance / 1000:.1f} 公里 · 约 {max(1, round(duration / 60))} 分钟",
            "source": "estimate", "api": "maps_direction_driving", "label": "直线估算", "fallback": reason}


def taxi_uri(key: str | None, origin: str, destination: str, origin_name: str = "老人当前位置",
             dest_name: str = "家", offline: bool = False) -> dict:
    """高德 MCP 打车唤端；网页兜底是驾车导航，不承诺可打车。"""
    def web_url(start, end):
        return (f"https://uri.amap.com/navigation?from={start},{urllib.parse.quote(origin_name)}"
                f"&to={end},{urllib.parse.quote(dest_name)}&mode=car&callnative=1&src=guitu")

    result = _schema_uri(key, "maps_schema_take_taxi", "打车唤端", (origin, destination), web_url,
                         lambda: mcp.taxi_uri(key, origin, destination), offline)
    result["webKind"] = "navigation"
    return result


def navi_uri(key: str | None, destination: str, offline: bool = False) -> dict:
    """高德 MCP 导航唤端：子女/志愿者一键导航到老人位置。"""
    def web_url(end):
        return (f"https://uri.amap.com/navigation?to={end},{urllib.parse.quote('老人位置')}"
                f"&mode=walk&callnative=1&src=guitu")

    def call():
        lon, lat = point(destination)
        data = mcp.call_tool(key, "maps_schema_navi", {"lon": f"{lon:.6f}", "lat": f"{lat:.6f}"})
        text = str(data.get("text") or data.get("uri") or "")
        index = text.find("amapuri://")
        return text[index:].strip() if index >= 0 else ""

    return _schema_uri(key, "maps_schema_navi", "导航唤端", (destination,), web_url, call, offline)


def mcp_tools(key: str | None) -> list[str]:
    api, title = "tools/list", "MCP 工具清单"
    reason = ""
    if key:
        cache_key = ("mcp", api)
        cached = mcp.cached_tools(key)
        if cached:
            note("MCP", api, title, f"{len(cached)} 个工具（缓存）", source="cache")
            return [str(t["name"]) for t in cached]
        tools, reason = try_capability("mcp", "MCP", api, title,
                                       lambda: [str(t["name"]) for t in mcp.list_tools(key) if t.get("name")],
                                       lambda v: f"{len(v)} 个工具", failure_cache=("fail", *cache_key))
        if tools:
            return tools
    tools = list(snapshot_meta().get("mcp_tools") or [])
    note("离线快照", api, title, f"{len(tools)} 个工具", ok=bool(tools), source="snapshot",
         fallback=_recorded(reason) if reason and tools else "")
    if not tools and reason:
        _empty_result(api, title, reason)
    return tools


# ── 静态地图 ────────────────────────────────────────────────
def static_map_url(key: str, center: str, zoom: int, size: tuple[int, int] = (1024, 640),
                   markers: list[dict] | None = None, paths: list[dict] | None = None,
                   scale: int = 2) -> str:
    """生成高德静态地图 URL（协查卡、3D 开场底图用）。"""
    params = {
        "location": center,
        "zoom": str(max(3, min(17, int(zoom)))),
        "size": f"{int(size[0])}*{int(size[1])}",
        "scale": str(scale),
        "key": key,
    }
    if markers:
        params["markers"] = "|".join(
            f"{m.get('size', 'mid')},{m.get('color', '0xFF4B4B')},{m.get('label', '')}:{m['location']}"
            for m in markers if m.get("location"))
    if paths:
        parts = []
        for p in paths:
            pts = p.get("points") or []
            if len(pts) < 2:
                continue
            step = max(1, len(pts) // 60)
            sampled = pts[::step]
            if sampled[-1] != pts[-1]:
                sampled.append(pts[-1])
            coords = ";".join(f"{float(x):.5f},{float(y):.5f}" for x, y in sampled)
            parts.append(f"{p.get('weight', 5)},{p.get('color', '0x1A66FF')},{p.get('opacity', 1)},,:{coords}")
        if parts:
            params["paths"] = "|".join(parts)
    return f"{REST}/v3/staticmap?" + urllib.parse.urlencode(params, safe="*|,:;")


def fetch_static_map(key: str, **kwargs) -> bytes:
    url = static_map_url(key, **kwargs)
    t0 = time.time()
    body, content_type = get_bytes(url)
    if "image" not in content_type:
        raise AmapError("静态地图返回异常（Key 配额或参数问题）")
    note("Web服务", "v3/staticmap", "静态地图", f"{len(body) // 1024} KB", (time.time() - t0) * 1000, source="live")
    return body


def zoom_for_span(meters: float, pixels: int, lat: float) -> int:
    """给定需要覆盖的米数与画布像素，算静态地图缩放级别（Web 墨卡托）。"""
    meters = max(meters, 200.0)
    for z in range(17, 3, -1):
        m_per_px = 156543.03392 * math.cos(math.radians(lat)) / (2 ** z)
        if meters / m_per_px <= pixels * 0.9:
            return z
    return 4

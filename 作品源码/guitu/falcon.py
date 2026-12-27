"""归途雷达 · 高德猎鹰（轨迹服务）

本作品对猎鹰的使用：
1. 服务 service/add|list：一个守护服务
2. 终端 terminal/add|list：每位老人注册一个终端
3. 轨迹 trace/add + point/upload：外出期间上报定位点
4. 轨迹纠偏 terminal/trsearch（denoise 去噪）：子女端回放"老人走过的真实路线"
5. 地理围栏 geofence/add|update/circle + geofence/status/location：安全区内外判定

所有调用都有异常兜底：猎鹰不可用时，守护判定退化为本地距离计算，演示不会中断。
"""
from __future__ import annotations

import hashlib
import http.client
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import amap
import quota

FALCON = "https://tsapi.amap.com/v1/track"
SERVICE_NAME = "guitu-radar"
_PUBLIC_FENCE_LOCK = threading.Lock()


class FalconError(RuntimeError):
    pass


def _http_error_text(exc: urllib.error.HTTPError) -> str:
    raw = exc.read(2000).decode("utf-8", "replace")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        data = {}
    details = "；".join(f"{key}={data[key]}" for key in ("errcode", "infocode", "errmsg", "info", "message")
                        if isinstance(data, dict) and key in data)
    return f"HTTP {exc.code}" + (("；" + details) if details else (("；" + raw[:300]) if raw else ""))


def _request(method: str, path: str, params: dict, timeout: float = 2.5) -> dict:
    url = f"{FALCON}/{path}"
    data = urllib.parse.urlencode(params).encode("utf-8")
    if method == "GET":
        request = urllib.request.Request(url + "?" + data.decode("utf-8"),
                                         headers={"User-Agent": "guitu-radar/2.0"})
    else:
        request = urllib.request.Request(url, data=data, headers={"User-Agent": "guitu-radar/2.0"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as resp:
            result = json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        raise FalconError(f"猎鹰 {_http_error_text(exc)}") from exc
    except (OSError, http.client.HTTPException, json.JSONDecodeError) as exc:
        reason = "调用超时" if isinstance(exc, TimeoutError) or isinstance(getattr(exc, "reason", None), TimeoutError) else "调用失败"
        raise FalconError(reason) from exc
    if not isinstance(result, dict):
        raise FalconError("返回格式异常")
    return result


def _ok(data: dict) -> bool:
    return str(data.get("errcode")) in ("0", "10000")


def _call(method: str, path: str, params: dict, title: str, *, valid=None, summary=None) -> dict:
    try:
        allowed = quota.claim("falcon")
    except quota.VisitorLimit as exc:
        raise FalconError(quota.visitor_failure_reason(str(exc))) from exc
    if not allowed:
        raise FalconError("猎鹰今日额度已用完")
    t0 = time.monotonic()
    try:
        data = _request(method, path, params)
        ok = _ok(data) and (valid is None or valid(data))
        if not _ok(data):
            detail = "猎鹰上游返回失败：" + "；".join(f"{key}={data[key]}" for key in ("errcode", "infocode", "errmsg", "info") if key in data)
            raise FalconError(detail)
        detail = (summary(data) if summary else "调用成功") if ok else "上游返回无有效结果"
    except (RuntimeError, OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError) as exc:
        reason = str(exc) if isinstance(exc, FalconError) else "调用失败或返回格式异常"
        amap.note("猎鹰", path, title, reason, (time.monotonic() - t0) * 1000, False, "live")
        raise FalconError(reason) from exc
    amap.note("猎鹰", path, title, detail, (time.monotonic() - t0) * 1000, bool(ok), "live")
    return data if ok else {}


def ensure_service(key: str, falcon: dict) -> str:
    if falcon.get("sid"):
        return str(falcon["sid"])
    listing = _call("GET", "service/list", {"key": key}, "查询猎鹰服务",
                    valid=lambda data: isinstance(data.get("data"), dict))
    sid = ""
    for item in (listing.get("data") or {}).get("results") or []:
        sid = str(item.get("sid") or "")
        if sid:
            break
    if not sid:
        add = _call("POST", "service/add", {"key": key, "name": SERVICE_NAME, "desc": "guitu-radar"},
                    "创建猎鹰服务", valid=lambda data: bool((data.get("data") or {}).get("sid")))
        sid = str((add.get("data") or {}).get("sid") or "")
    if not sid:
        raise FalconError("猎鹰服务不可用")
    falcon["sid"] = sid
    return sid


def ensure_terminal(key: str, falcon: dict, elder_name: str) -> str:
    """每位老人一个猎鹰终端（终端名只用哈希，不上传真实姓名；desc 只能是 ASCII，中文会被拒）。"""
    if falcon.get("tid"):
        return str(falcon["tid"])
    sid = ensure_service(key, falcon)
    name = "elder-" + hashlib.md5(elder_name.encode("utf-8")).hexdigest()[:8]
    listing = _call("GET", "terminal/list", {"key": key, "sid": sid, "name": name}, "查询老人终端")
    tid = ""
    for item in (listing.get("data") or {}).get("results") or []:
        if item.get("name") == name:
            tid = str(item.get("tid") or "")
            if tid:
                break
    if not tid:
        add = _call("POST", "terminal/add", {"key": key, "sid": sid, "name": name, "desc": "guitu-elder"},
                    "注册老人终端", valid=lambda data: bool((data.get("data") or {}).get("tid")))
        tid = str((add.get("data") or {}).get("tid") or "")
    if not tid:
        raise FalconError("终端注册失败")
    falcon["tid"] = tid
    return tid


def start_trace(key: str, falcon: dict) -> str:
    """每次外出新建一条轨迹，方便事后按"这一趟"回放。"""
    sid = ensure_service(key, falcon)
    tid = falcon.get("tid") or ""
    if not tid:
        raise FalconError("缺少终端")
    add = _call("POST", "trace/add", {"key": key, "sid": sid, "tid": tid}, "新建外出轨迹",
                valid=lambda data: bool((data.get("data") or {}).get("trid")))
    trid = str((add.get("data") or {}).get("trid") or "")
    if not trid:
        raise FalconError("轨迹创建失败")
    falcon["trid"] = trid
    falcon["trace_started"] = time.time()
    return trid


def upload(key: str, falcon: dict, points: list[dict]) -> bool:
    """批量上报定位点：[{location, ts, speed?, direction?, accuracy?}]"""
    if not points:
        return False
    sid, tid, trid = falcon.get("sid"), falcon.get("tid"), falcon.get("trid")
    if not (sid and tid and trid):
        return False
    payload = []
    for p in points[-100:]:
        item = {"location": p["location"], "locatetime": int(float(p["ts"]) * 1000)}
        if p.get("accuracy"):
            item["accuracy"] = round(float(p["accuracy"]), 1)
        payload.append(item)
    def uploaded(data):
        bad = len((data.get("data") or {}).get("errorpoints") or [])
        return f"{len(payload) - bad}/{len(payload)} 点成功"

    falcon.pop("last_upload_error", None)
    try:
        return bool(_call("POST", "point/upload", {"key": key, "sid": sid, "tid": tid, "trid": trid,
                                                   "points": json.dumps(payload)}, "上报轨迹点", summary=uploaded))
    except FalconError as exc:
        falcon["last_upload_error"] = str(exc)
        return False


def corrected_track(key: str, falcon: dict) -> dict:
    """轨迹纠偏：开启抽稀去噪，较大点间距按官方默认直线连接。"""
    sid, tid, trid = falcon.get("sid"), falcon.get("tid"), falcon.get("trid")
    if not (sid and tid and trid):
        return {}
    result = {}

    def parse(data):
        tracks = (data.get("data") or {}).get("tracks") or []
        if not tracks:
            return False
        track = tracks[0]
        points = []
        for point in track.get("points") or []:
            try:
                points.append(list(amap.point(point.get("location"))))
            except (ValueError, TypeError, AttributeError):
                continue
        if not points:
            return False
        reported_count = int(track.get("counts") or len(points))
        result.update(distance_m=int(float(track.get("distance") or 0)),
                      time_s=int(float(track.get("time") or 0) / 1000), points=points,
                      counts=reported_count, visible_count=len(points),
                      truncated=reported_count > len(points),
                      page=1, pagesize=500)
        return True

    _call("GET", "terminal/trsearch", {
        "key": key, "sid": sid, "tid": tid, "trid": trid,
        "correction": "denoise=1,mapmatch=0,attribute=0,threshold=0,mode=driving",
        "recoup": 0, "ispoints": 1, "page": 1, "pagesize": 500,
    }, "轨迹纠偏（去噪 · 大间距直连）", valid=parse, summary=lambda _: f"{result['counts']} 点 · {result['distance_m']} 米")
    return result


def _fence_name(center: str, radius: int) -> str:
    return "home-safe-zone-" + hashlib.md5(f"{center}|{radius}".encode("utf-8")).hexdigest()[:6]


def ensure_fence(key: str, falcon: dict, center: str, radius: int) -> str:
    """圆形安全区围栏：已有则更新半径/圆心，没有则创建。"""
    sid = ensure_service(key, falcon)
    gfid = str(falcon.get("gfid") or "")
    name = _fence_name(center, radius)
    if gfid and falcon.get("fence") == {"center": center, "radius": radius}:
        return gfid
    if gfid:
        data = _call("POST", "geofence/update/circle", {
            "key": key, "sid": sid, "gfid": gfid, "name": name, "desc": "home-safe-zone",
            "center": center, "radius": radius}, "更新安全区围栏")
        if _ok(data):
            falcon["fence"] = {"center": center, "radius": radius}
            return gfid
    add = _call("POST", "geofence/add/circle", {
        "key": key, "sid": sid, "name": name, "desc": "home-safe-zone", "center": center, "radius": radius},
        "创建安全区围栏", valid=lambda data: bool((data.get("data") or {}).get("gfid")))
    gfid = str((add.get("data") or {}).get("gfid") or "")
    if not gfid:
        listing = _call("GET", "geofence/list", {"key": key, "sid": sid, "page": 1, "pagesize": 100},
                        "查询已有围栏")
        for item in (listing.get("data") or {}).get("results") or []:
            if item.get("name") == name:
                gfid = str(item.get("gfid") or "")
                if gfid:
                    break
    if not gfid:
        raise FalconError("围栏创建失败")
    falcon["gfid"] = gfid
    falcon["fence"] = {"center": center, "radius": radius}
    return gfid


def ensure_readonly_fence(key: str, state: dict, home: str, radius: int) -> str:
    """公开演示只共享快照小区默认围栏，自定义半径由本地判定。"""
    meta = amap.snapshot_meta()
    if home != meta.get("home") or radius != int(meta.get("radius") or 800):
        raise FalconError("自定义演示围栏使用本地判定")
    cache_key = ("public-fence", key, home, radius)
    with _PUBLIC_FENCE_LOCK:
        shared = amap._cache_get(cache_key, 3600)
        if shared:
            state.update(shared)
            amap.note("猎鹰", "geofence/add/circle", "演示围栏", "复用固定演示围栏", source="cache")
            return shared["gfid"]
        fence = {}
        sid = ensure_service(key, fence)
        name = "guitu-public-" + _fence_name(home, radius).rsplit("-", 1)[-1]
        listing = _call("GET", "geofence/list", {"key": key, "sid": sid, "page": 1, "pagesize": 100}, "查询固定演示围栏")
        gfid = next((str(row["gfid"]) for row in (listing.get("data") or {}).get("results") or []
                     if row.get("name") == name and row.get("gfid")), "")
        if not gfid:
            data = _call("POST", "geofence/add/circle", {"key": key, "sid": sid, "name": name,
                         "desc": "guitu-public", "center": home, "radius": radius}, "创建固定演示围栏",
                         valid=lambda value: bool((value.get("data") or {}).get("gfid")))
            gfid = str((data.get("data") or {}).get("gfid") or "")
        if not gfid:
            raise FalconError("固定演示围栏不可用")
        fence.update(gfid=gfid, fence={"center": home, "radius": radius})
        amap._cache_put(cache_key, fence)
        state.update(fence)
        return gfid


def fence_status(key: str, falcon: dict, location: str) -> bool | None:
    """猎鹰判定某位置是否在安全区内；失败返回 None（调用方退化为本地判定）。"""
    sid, gfid = falcon.get("sid"), falcon.get("gfid")
    if not (sid and gfid):
        return None
    api, title = "geofence/status/location", "围栏判定"
    cache_key = ("falcon", sid, gfid, amap.coord_key(location), str(falcon.get("fence")))
    demo = amap.near_demo(location, 3200)

    def inside(data):
        results = (data.get("data") or {}).get("results") or []
        return str(results[0].get("in")) if results else ""

    def detail(value):
        return "在安全区内" if value else "已在安全区外"

    if demo:
        cached = amap._cache_get(cache_key, 3600)
        if cached is not None:
            amap.note("猎鹰", api, title, detail(cached) + "（缓存）", source="cache")
            return cached
        failed = amap._cache_get(("fail", *cache_key), 45)
        if failed:
            raise FalconError(str(failed))
    try:
        data = _call("GET", api, {"key": key, "sid": sid, "location": location, "gfids": gfid}, title,
                     valid=lambda data: inside(data) in ("0", "1"), summary=lambda data: detail(inside(data) == "1"))
    except FalconError as exc:
        if demo:
            amap._cache_put(("fail", *cache_key), str(exc))
        raise
    if not data:
        if demo:
            amap._cache_put(("fail", *cache_key), "猎鹰围栏上游返回无有效结果")
        return None
    result = inside(data) == "1"
    if demo:
        amap._cache_put(cache_key, result)
    return result

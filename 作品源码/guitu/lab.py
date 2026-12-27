"""归途雷达 · 搜寻推演。仅 collect 访问高德，模型、排程、搜空更新都可离线复算。"""
from __future__ import annotations

import base64
import hashlib
import json
import math
import re
import secrets
import threading
import time
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path
from statistics import NormalDist, linear_regression

import amap
import quota
import risk

BJT = timezone(timedelta(hours=8))
PRESETS = Path(__file__).parent / "data" / "lab_presets.json"
FRAMES = (15, 30, 45, 60, 90, 120, 180)
SIZE = 80
HALF = 2600
EXTENT = 1200
INNER = EXTENT / math.sqrt(3)
CELL = HALF * 2 / SIZE
DEG = math.pi / 180
SPEED_MPM = 75.0
SIGMA, MU = linear_regression([NormalDist().inv_cdf(q) for q in (.25, .50, .75, .95)],
                              [math.log(d) for d in (.3, 1.1, 3.2, 12.6)])
POD = .70
SWEEP = 30
KAPPA0 = 4.5
MODEL = {
    "name": "SPM-1.1",
    "params": [
        {"key": "distance", "label": "城市失智走失距离", "value": "0.3 / 1.1 / 3.2 / 12.6 km",
         "basis": "文献", "note": "Koester 2008 ISRID（Laing 复述，n=336），25/50/75/95 分位。"},
        {"key": "linear", "label": "至线性地物距离", "value": "4 / 15 / 71 / 307 米",
         "basis": "文献", "note": "Koester 2008 ISRID（Laing 复述）25/50/75/95 分位。"},
        {"key": "fit", "label": "径向先验", "value": f"μ={MU:.3f}，σ={SIGMA:.3f}",
         "basis": "设计假设", "note": "按公里对数分位线性拟合，再除以 2πr 转为面积密度，中心按至少 80 米平滑。"},
        {"key": "speed", "label": "时间可达速度上限", "value": "75 米/分", "basis": "设计假设",
         "note": "SPM 时间软截断的速度上限。WRI 的运动解析仍使用独立的默认步速。"},
        {"key": "heading", "label": "方向集中度", "value": f"{KAPPA0:g} × exp(−分钟 / 45)",
         "basis": "设计假设", "note": "κ₀由种子2025三组等权目标选取，4.5得分0.5050，高于次佳3.0的0.4867。该合成调参不构成真实案件校准。无朝向时各方向相同。"},
        {"key": "attraction", "label": "地点与路线", "value": "锚点 1.8、周边 0.7、走廊 1.5",
         "basis": "设计假设", "note": "锚点和周边点按 180 / 120 米衰减，周边点饱和叠加。走廊横向扣半格后按 71 米指数衰减，背向家的路线降至 25%。"},
        {"key": "sweep", "label": "搜寻分工", "value": "每区按面积与 0.01 平方公里/分钟估算，发现率 70%",
         "basis": "设计假设", "note": "到达用时按直线折算步行，每轮从最后位置出发。假定多次搜索相互独立。"},
    ],
    "limits": ["只估计 5.2 公里见方网格内的条件概率。输出当前概率最高的 16 个 450 米方格，区外可能性另计。",
               "国外终点分布不等于本地实时轨迹。未做全城水系和建筑掩膜，风险点仅作排险提醒。",
               "WRI 以失联时长代替围栏外时长，时段和天气只影响 WRI。未模拟乘车、长期移动或搜寻中位置变化。",
               "排名和搜寻耗时来自规则模型，未经真实案件校准。紧急情况请立即报警。"],
}


class Expired(ValueError):
    pass


def now_iso():
    return datetime.now(BJT).isoformat(timespec="seconds")


def number(value, name, low, high, *, integer=False):
    if (type(value) not in (int, float) or not low <= value <= high
            or (integer and value != int(value))):
        raise ValueError(f"{name} 应在 {low} 到 {high} 之间" + ("且为整数" if integer else ""))
    return int(value) if integer else value


def label(value, n=64):
    if not isinstance(value, str) or len(value) > n or not value.isprintable():
        raise ValueError(f"名称须为 {n} 字以内可打印文本")
    return value.strip()


def coordinate(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,3}(?:\.[0-9]{1,12})?,[0-9]{1,2}(?:\.[0-9]{1,12})?", value):
        raise ValueError("坐标格式应为 GCJ-02 经度,纬度")
    lon, lat = amap.point(value)
    if not (72 <= lon <= 138 and 0 <= lat <= 56):
        raise ValueError("坐标超出国内推演范围")
    return amap.fmt(lon, lat)


def points(items, limit=3):
    if not isinstance(items, list) or len(items) > limit:
        raise ValueError(f"最多提供 {limit} 个地点")
    out = []
    for p in items:
        if not isinstance(p, dict) or not label(p.get("name")):
            raise ValueError("请提供地点名称")
        out.append({"name": p["name"].strip(), "location": coordinate(p.get("location"))})
    return out


def weather(value, temperature=None):
    from_dict = isinstance(value, dict)
    source = "local"
    if isinstance(value, dict):
        temperature = value.get("temperature")
        if isinstance(temperature, str):
            try:
                temperature = float(temperature.strip())
            except ValueError as exc:
                raise ValueError("temperature 应为有效数字") from exc
        source = label(value.get("source", "local"), 32) or "local"
        value = value.get("text", value.get("weather"))
    if value in ("live", "scene"):
        return {"text": "未知", "temperature": None, "source": "local"}
    if not from_dict and value not in ("clear", "rain", "snow", "fog", "hot"):
        raise ValueError("weather 应为 live、scene、clear、rain、snow、fog 或 hot")
    text = label(value, 16)
    if text in ("clear", "rain", "snow", "fog", "hot"):
        text, temp = {"clear": ("晴", 22), "rain": ("雨", 16), "snow": ("大雪", 0),
                      "fog": ("雾", 12), "hot": ("晴", 38)}[text]
        if temperature is None:
            temperature = temp
    if temperature is not None:
        temperature = number(temperature, "temperature", -90, 65)
    return {"text": text or "未知", "temperature": temperature, "source": source}


def hour_of(value):
    return datetime.now(BJT).hour if value is None else number(value, "hour", 0, 23.999)


def inputs(body):
    heading = body.get("headingDeg")
    return {
        "lastSeen": coordinate(body.get("lastSeen")),
        "lastSeenName": label(body.get("lastSeenName", "")),
        "home": None if body.get("home") in ("", None) else coordinate(body["home"]),
        "radius": number(body.get("radius", 800), "radius", 1, 100000),
        "elapsedMin": number(body.get("elapsedMin", 30), "elapsedMin", 0, 1440),
        "headingDeg": None if heading is None else number(heading, "headingDeg", 0, 360) % 360,
        "hour": hour_of(body.get("hour")),
        "weather": weather(body.get("weather", "live")),
        "anchors": points(body.get("anchors", [])),
        "searchers": number(body.get("searchers", 3), "searchers", 1, 12, integer=True),
    }


def wri(body):
    distance = number(body.get("distanceM"), "distanceM", 0, 10000000)
    radius = number(body.get("radius", 800), "radius", 1, 100000)
    w = weather(body.get("weather", ""), body.get("temperature"))
    battery = body.get("battery")
    radial = body.get("radialMpm")
    return risk.assess(
        distance_m=distance, radius=radius, inside=distance <= radius,
        outside_s=60 * number(body.get("outsideMin", 0), "outsideMin", 0, 100000),
        motion_info={"radial_mpm": None if radial is None else number(radial, "radialMpm", -5000, 5000),
                     "stationary_s": 60*number(body.get("stationaryMin", 0), "stationaryMin", 0, 100000)},
        now=(hour_of(body.get("hour")) - 8 + 24) * 3600,
        weather={"weather": w["text"], "temperature": w["temperature"]},
        battery=None if battery is None else number(battery, "battery", 0, 100),
        top_anchor={"name": "熟悉地点", "match": number(body.get("anchorMatch", 0), "anchorMatch", 0, 100),
                    "distance_m": number(body.get("anchorDistanceM", 0), "anchorDistanceM", 0, 10000000)})


def scene_risk(p, context=None, *, outside_min=None):
    if not p["home"]:
        return None
    context = context or {}
    motion = context.get("motion") or {}
    predicted = risk.predict_anchors(p["lastSeen"], p["headingDeg"], p["anchors"])
    top = predicted[0] if predicted else {}
    return wri(dict(distanceM=amap.dist(p["lastSeen"], p["home"]), radius=p["radius"],
                    outsideMin=p["elapsedMin"] if outside_min is None else outside_min,
                    radialMpm=motion.get("radial_mpm"),
                    stationaryMin=(motion.get("stationary_s") or 0) / 60,
                    hour=p["hour"], weather=p["weather"], battery=context.get("battery"),
                    anchorMatch=top.get("match", 0), anchorDistanceM=top.get("distance_m", 0)))


def features(origin, raw):
    pois, hazards, seen = [], [], set()
    for item in raw:
        try:
            loc = coordinate(item["location"])
            name = label(item["name"])
            kinds = str(item.get("type") or item.get("category") or "")[:100]
        except (ValueError, KeyError, TypeError):
            continue
        if not name or (loc, name) in seen:
            continue
        seen.add((loc, name))
        point = dict(name=name, location=loc, distanceM=round(amap.dist(origin, loc)))
        text = kinds + name
        for match, kind, advice in [
            ("出入口|地铁口|地铁站.*口|火车站|铁路", "轨道交通", "请联系站务核查，切勿进入轨道。"),
            ("水系|河流|湖泊|水库|水域|河道", "水域", "请联系专业救援，勿自行下水。"),
            ("高速公路|主干道|立交桥|道路附属设施", "主干道", "请在安全位置观察，勿横穿车道。"),
        ]:
            if re.search(match, text):
                hazards.append(dict(point, kind=kind, advice=advice))
                break
        else:
            for match, category, weight in [
                ("市场|菜场|生鲜", "菜市场", 1.5), ("公园|广场", "公园", 1.3),
                ("公交|地铁|巴士", "公交地铁站", 1.2), ("医院|诊所|卫生院", "医院", .9),
                ("超市|商场|购物|便利店|商超", "商超", .8),
            ]:
                if re.search(match, text):
                    pois.append(dict(point, type=kinds, category=category, weight=weight))
                    break
    return pois[:50], hazards[:20]


def route_item(to, route):
    pts = route.get("geometry") or []
    if len(pts) < 2:
        return None
    if len(pts) > 160:
        pts = [pts[round(i*(len(pts)-1)/159)] for i in range(160)]
    return dict(to=to, kind="home" if to == "家" else "anchor", points=pts, distanceM=int(route.get("distance_m", 0)),
                durationMin=round((route.get("duration_s") or 0) / 60, 1))


def active_routes(routes, p):
    active = {anchor["name"] for anchor in p.get("anchors") or []}
    return [route for route in routes or []
            if route.get("kind") == "home" or route.get("to") in active]


def collect(p, key, *, live_weather=True):
    origin = p["lastSeen"]
    rows = []
    trace = amap.begin_trace()
    def step(title, params, role, call, *, collapse_attempts=False):
        start = len(trace.steps)
        try:
            data = call()
        except (ValueError, TypeError, KeyError, RuntimeError, OSError, AttributeError, IndexError, OverflowError):
            data = None
        entries = trace.steps[start:]
        if not entries:
            amap.note("本地模型", "lab/fallback", title, "未取得数据", ok=False, fallback="跳过此项")
            entries = trace.steps[start:]
        if len(entries) > 1 and collapse_attempts:
            entries = [entries[-1]]
        for entry in entries:
            detail = entry["detail"] if entry["ok"] else "查询无结果"
            if title == "定位行政区" and entry["ok"]:
                detail = (data or {}).get("city", "") + (data or {}).get("district", "")
            fallback = entry.get("fallback", "")
            if fallback and not entry["ok"]:
                fallback = "保留其余可用信息"
            rows.append(dict(entry, id=str(len(rows)+1), title=title, params=params,
                             ms=entry["ms"] or 0, detail=detail, fallback=fallback,
                             contributes=role if data and entry["ok"] else "不加入模型"))
        return data

    with quota.lab_calls() as budget:
        calls_before = budget["calls"]
        try:
            mask = "%.2f,%.2f" % amap.point(origin)
            address = step("定位行政区", {"location": mask}, "决定天气查询区域",
                           lambda: amap.regeo(key, origin)) or {}
            reverse_name = address.get("poi") or address.get("address")
            if reverse_name:
                p = dict(p, lastSeenName=label(reverse_name[:64]))
            w = p["weather"]
            if live_weather:
                code = address.get("adcode", "")
                result = step("查询天气", {"city": code}, "计入 WRI 天气因子",
                              lambda: amap.weather(key, code, location=origin, allow_recorded=False))
                if result:
                    w = dict(text=result["weather"], temperature=float(result["temperature"]),
                             source=rows[-1]["source"])
            raw = []
            for title, types, keyword, role in (
                ("熟悉地点", "060400|060200|110101|090100|060100", "菜市场", "圈出可能停留的公共地点"),
                ("车站和风险点", "150700|150500|150200|190200|190300|180300", "公交站", "车站影响分布，风险点仅作提醒"),
            ):
                raw += step(title, dict(types=types, radius=EXTENT), role,
                            lambda: amap.around(key, origin, keyword, EXTENT, limit=25, types=types)) or []
            pois, hazards = features(origin, raw)
            routes = []
            targets = ([dict(name="家", location=p["home"])] if p["home"] else []) + p["anchors"]
            for target in targets[:3]:
                dest = target["location"]
                if amap.dist(origin, dest) < 10:
                    continue
                route = step("步行路线", {"target": target["name"]}, "沿可步行路线加权",
                             lambda: amap.walking(key, origin, dest), collapse_attempts=True)
                item = route_item(target["name"], route or {})
                if item:
                    routes.append(item)
            if targets:
                step("赶往最后位置", {"origin": "家" if p["home"] else "锚点"}, "供接应人员估算到达时间",
                     lambda: amap.driving(key, targets[0]["location"], origin))
        finally:
            amap.end_trace()
    return dict(input=dict(p, weather=w), city=address.get("city") or "", address=address.get("address") or "",
                title=p["lastSeenName"] or address.get("poi") or "自选地点", pois=pois, hazards=hazards,
                routes=routes, pipeline=rows, calls=budget["calls"] - calls_before, notices=[],
                mode="live" if all(r["source"] in ("mcp", "live") and r["ok"] for r in rows) else "mixed")


_SCENES = OrderedDict()
_LOCK = threading.Lock()
_RUN_LOCKS = [threading.Lock() for _ in range(32)]


def remember(owner, scene, cache_key=None):
    with _LOCK:
        now = time.monotonic()
        if cache_key is not None:
            for token, (at, who, old_scene, old_key) in reversed(_SCENES.items()):
                if who == owner and old_key == cache_key and now-at < 3600:
                    _SCENES.move_to_end(token)
                    return token
        token = secrets.token_urlsafe(24)
        _SCENES[token] = (time.monotonic(), owner, scene, cache_key)
        while len(_SCENES) > 600:
            _SCENES.popitem(last=False)
    return token


def recall(owner, token):
    if isinstance(token, str):
        with _LOCK:
            item = _SCENES.get(token)
            if item and item[1] == owner and time.monotonic()-item[0] < 3600:
                _SCENES.move_to_end(token)
                return item[2]
    raise Expired("场景已过期，请重新打开预设或推演")


def result(scene, token, body=None, *, reuse=""):
    p = scene["input"]
    searched = {}
    if body is not None:
        overrides = {k: body[k] for k in ("elapsedMin", "headingDeg", "hour", "searchers", "anchors", "radius") if k in body}
        new = inputs({**p, **overrides})
        w = p["weather"] if body.get("weather", "live") in ("live", "scene") else weather(body["weather"])
        p = dict(new, weather=w)
        searched = searched_map(body.get("searched", []))
    start = time.monotonic()
    grid, segments, plan, no_heading_advantage = compute(p, scene, searched)
    notice = list(scene["notices"])
    changed = []
    if body is not None:
        labels = (("radius", "安全半径"), ("elapsedMin", "失联时长"), ("headingDeg", "朝向"),
                  ("anchors", "熟悉地点"), ("hour", "时段"), ("weather", "天气"))
        for key, title in labels:
            if key not in body:
                continue
            old, new = scene["input"].get(key), p.get(key)
            if key == "weather":
                same = isinstance(old, dict) and isinstance(new, dict) and (
                    old.get("text"), old.get("temperature")) == (new.get("text"), new.get("temperature"))
            else:
                same = old == new
            if not same:
                changed.append(title)
        if changed:
            notice.append(f"已按调整后的{'、'.join(changed)}重算 WRI，结果可能与守护会话当时显示值不同。")
    if p["headingDeg"] is None and no_heading_advantage:
        notice.append("朝向未知，建议由近到远搜")
    if reuse:
        notice.append(reuse + "，本次零外呼。")
    pipeline = [dict(s, reused=True) if reuse else s for s in scene["pipeline"]]
    pipeline.append(dict(id="spm", title="搜寻概率与分工", provider="本地模型", api=MODEL["name"],
                         params=dict(elapsedMin=p["elapsedMin"], searchers=p["searchers"]),
                         source="local", ok=True, ms=round((time.monotonic()-start)*1000),
                         detail=(reuse+"，本次零外呼。" if reuse else "") + f"{len(segments)} 个分区",
                         fallback="", contributes="根据搜空记录更新分布，按单位时间找到概率安排人手"))
    if changed:
        outside_min = p["elapsedMin"] if "失联时长" in changed else (scene.get("wriContext") or {}).get("outsideMin")
        current_wri = scene_risk(p, scene.get("wriContext"), outside_min=outside_min)
    else:
        current_wri = scene.get("wri")
        if current_wri is None:
            current_wri = scene_risk(p, scene.get("wriContext"))
    return dict(sceneId=token, generatedAt=now_iso(), mode=scene["mode"], title=scene["title"],
                city=scene["city"], address=scene["address"], input=p, wri=current_wri, grid=grid,
                segments=segments, plan=plan, pois=scene["pois"], hazards=scene["hazards"],
                routes=active_routes(scene["routes"], p), pipeline=pipeline, model=MODEL, notices=notice,
                externalCalls=0 if reuse else scene["calls"])


def run(owner, ip, body, key):
    p = inputs(body)
    if not key:
        raise RuntimeError("未启用实时服务，请选择录制城市")
    live = body.get("weather", "live") == "live"
    rounded = dict(p, lastSeen=amap.coord_key(p["lastSeen"], 4),
                   home=amap.coord_key(p["home"], 4) if p["home"] else None,
                   anchors=[dict(a, location=amap.coord_key(a["location"], 4)) for a in p["anchors"]])
    digest = hashlib.sha256(json.dumps([owner, rounded, live], sort_keys=True).encode()).digest()
    with _RUN_LOCKS[digest[0] % len(_RUN_LOCKS)]:
        with _LOCK:
            found = next(((t, s) for t, (at, who, s, k) in reversed(_SCENES.items())
                          if k == digest and who == owner and time.monotonic()-at < 1800), None)
            if found:
                _SCENES.move_to_end(found[0])
        if found:
            token, scene = found
        else:
            quota.lab_budget(owner, ip, reserve=True)
            scene = collect(p, key, live_weather=live)
            token = remember(owner, scene, digest)
    return result(scene, token, reuse="30 分钟内重复推演" if found else "")


def presets():
    if PRESETS.exists():
        return json.loads(PRESETS.read_text(encoding="utf-8"))
    meta = amap.snapshot_meta()
    p = inputs(dict(lastSeen="116.484087,39.991774", home=meta["home"], lastSeenName="望京街辅路",
                    headingDeg=131.9, hour=18, anchors=meta["anchors"]))
    p["weather"] = dict(text="大雪", temperature=0, source="snapshot")
    scene = dict(id="beijing", title="望京 · 18:03", city="北京", story="18:03，老人离开小区，朝东南走。人物与家庭信息均为虚构。",
                 recordedAt=meta["recorded_at"], mode="recorded", address="北京市朝阳区望京街道望京街辅路",
                 input=p, pois=[], hazards=[], routes=[], pipeline=[], calls=0, notices=["使用望京录制剧本，人物和家庭为虚构。"])
    return [scene]


def catalog():
    return [dict(id=s["id"], city=s["city"], title=s["title"], story=s["story"],
                 lastSeen=s["input"]["lastSeen"], home=s["input"]["home"], recordedAt=s["recordedAt"])
            for s in presets()]


def preset(owner, name):
    for scene in presets():
        if scene["id"] == name:
            token = remember(owner, scene, ("preset", scene["id"]))
            return result(scene, token, reuse="录制回放")
    return None


def heat(state, owner=""):
    if state.get("status") != "escalated" or state.get("found_by"):
        return {"ready": False}
    search = state.get("search") or {}
    t = min(1440, round(search.get("minutes") or 10, 1))
    elder = state.get("elder") or {}
    home_info = state.get("home") or {}
    clock_text = str(state.get("clock") or "")
    match = re.fullmatch(r"(\d{1,2}):(\d{2})(?::(\d{2}))?", clock_text)
    hour = (int(match.group(1)) + int(match.group(2)) / 60 +
            (int(match.group(3) or 0) / 3600)) if match else hour_of(None)
    wx = state.get("weather") or {}
    # 高德天气接口的温度是字符串（如 "0"），缺测时可能为空。
    try:
        temperature = float(wx.get("temperature"))
    except (TypeError, ValueError):
        temperature = None
    guard_weather = {"text": wx.get("weather") or wx.get("text") or "未知",
                     "temperature": temperature, "source": "guard"}
    radius = home_info.get("radius", 800)
    outing = state.get("outing") or {}
    wri_context = {"battery": elder.get("battery"), "motion": state.get("motion") or {},
                   "outsideMin": outing.get("outside_min", t)}
    if not elder.get("location") or not home_info.get("location"):
        return {"ready": False}
    p = inputs(dict(lastSeen=elder["location"], home=home_info["location"],
                    headingDeg=search.get("heading"), anchors=state.get("anchors", [])[:3], elapsedMin=t,
                    radius=radius, hour=hour, weather=guard_weather))
    route = route_item("家", state.get("route_home") or {})
    pois, _ = features(p["lastSeen"], state.get("candidates") or [])
    scene = dict(input=p, title="守护会话", city="", address="", mode="mixed", pois=pois, hazards=[],
                 routes=[route] if route else [], pipeline=[], calls=0, notices=["沿用守护会话最后一次定位。"],
                 wri=state.get("risk"), wriContext=wri_context)
    grid, segments, _, _ = compute(p, scene, {})
    cache_key = hashlib.sha256(json.dumps([
        owner, p["lastSeen"], p["home"], p["radius"], t, p["headingDeg"], p["hour"],
        p["weather"], p["anchors"], pois, route,
    ], ensure_ascii=False, sort_keys=True).encode("utf-8")).digest()
    return dict(ready=True, grid=grid, segments=segments, t=t, input=p,
                sceneId=remember(owner, scene, cache_key))


# ── 分区：以最后位置为中心的 11×11 个 450 米方格 ──
SEG_N = 11
SEG_CELL = 450.0
SEG_HALF = SEG_N * SEG_CELL / 2
VISIBLE_SEGMENTS = 16
SEG_IDS = tuple(f"{chr(65 + col)}{row + 1}" for row in range(SEG_N) for col in range(SEG_N))


def searched_map(items):
    if not isinstance(items, list) or len(items) > len(SEG_IDS):
        raise ValueError(f"最多提供 {len(SEG_IDS)} 条搜寻记录")
    remaining = {}
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("搜寻记录必须是对象")
        sid = item.get("id")
        if sid not in SEG_IDS:
            raise ValueError("分区无效")
        pod = number(item.get("pod"), "pod", 0, 1)
        remaining[sid] = remaining.get(sid, 1.) * (1. - pod)
    return {sid: 1. - q for sid, q in remaining.items()}


def _segment_index(x, y):
    col = int(math.floor((x + SEG_HALF) / SEG_CELL))
    row = int(math.floor((SEG_HALF - y) / SEG_CELL))
    return row * SEG_N + col if 0 <= row < SEG_N and 0 <= col < SEG_N else None


def _segment_xy(index):
    row, col = divmod(index, SEG_N)
    return ((col + .5) * SEG_CELL - SEG_HALF,
            SEG_HALF - (row + .5) * SEG_CELL)


def _segment_polygon(origin, index):
    cx, cy = _segment_xy(index)
    lon, lat = amap.point(origin) if isinstance(origin, str) else origin
    east = 111320 * math.cos(lat * DEG)
    return [[round(lon + (cx + dx * SEG_CELL) / east, 6),
             round(lat + (cy + dy * SEG_CELL) / 110540, 6)]
            for dx, dy in ((-.5, -.5), (.5, -.5), (.5, .5), (-.5, .5), (-.5, -.5))]


def _segment_meta(origin, index):
    cx, cy = _segment_xy(index)
    distance = math.hypot(cx, cy)
    bearing = math.degrees(math.atan2(cx, cy)) % 360
    direction = "附近" if distance < SEG_CELL / 2 else amap.compass(bearing)
    name = "最后位置附近" if distance < SEG_CELL / 2 else f"{direction}，约 {round(distance / 100) * 100} 米"
    area = SEG_CELL * SEG_CELL / 1e6
    return {"id": SEG_IDS[index], "name": name, "direction": direction,
            "ringLabel": "最后位置所在格" if distance < SEG_CELL / 2 else f"距最后位置约 {round(distance)} 米",
            "polygon": _segment_polygon(origin, index), "areaKm2": round(area, 4),
            "walkMin": round(distance / SPEED_MPM, 1),
            "sweepMin": max(20, round(area / .01))}


def _span(a, b, margin):
    return range(max(0, math.ceil((min(a, b) - margin + HALF) / CELL - .5)),
                 min(SIZE, math.floor((max(a, b) + margin + HALF) / CELL - .5) + 1))


def _local_point(value):
    if isinstance(value, str):
        return amap.point(value)
    if isinstance(value, (list, tuple)) and len(value) >= 2:
        return float(value[0]), float(value[1])
    raise ValueError("路线点坐标格式无效")


def spatial_factors(p, scene):
    lon, lat = amap.point(p["lastSeen"])
    east = 111320 * math.cos(lat * DEG)

    def xy(x, y):
        return (x - lon) * east, (y - lat) * 110540

    anchor = [0.] * len(CELLS)
    poi = [0.] * len(CELLS)
    corridor = [0.] * len(CELLS)
    for items, field, sigma in ((p["anchors"], anchor, 180), (scene.get("pois") or [], poi, 120)):
        for place in items:
            x, y = xy(*amap.point(place["location"]))
            strength = 1. if field is anchor else min(1., max(0., float(place.get("weight", 1) or 1) / 2))
            for row in _span(y, y, 4 * sigma):
                dy2 = (AXIS[row] - y) ** 2
                for col in _span(x, x, 4 * sigma):
                    j = row * SIZE + col
                    impact = strength * math.exp(-.5 * (dy2 + (AXIS[col] - x) ** 2) / sigma ** 2)
                    if field is anchor:
                        field[j] = max(field[j], impact)
                    else:
                        field[j] += (1. - field[j]) * impact

    active_anchor_names = {item["name"] for item in p.get("anchors") or []}
    for route in scene.get("routes") or []:
        if route.get("kind") != "home" and route.get("to") not in active_anchor_names:
            continue
        weight = 1.
        if route.get("kind") == "home" and p["headingDeg"] is not None and p["home"]:
            home = amap.bearing(lon, lat, *amap.point(p["home"]))
            if math.cos((home - p["headingDeg"]) * DEG) < 0:
                weight = .25
        try:
            path = [xy(*_local_point(point)) for point in route.get("points") or []]
        except (TypeError, ValueError):
            continue
        for (x, y), (x2, y2) in zip(path, path[1:]):
            dx, dy = x2 - x, y2 - y
            norm = dx * dx + dy * dy
            if norm == 0:
                continue
            margin = 4 * 71 + CELL / 2
            for row in _span(y, y2, margin):
                ry = AXIS[row] - y
                for col in _span(x, x2, margin):
                    j = row * SIZE + col
                    rx = AXIS[col] - x
                    f = max(0., min(1., (rx * dx + ry * dy) / norm))
                    distance = math.hypot(rx - dx * f, ry - dy * f)
                    if distance <= margin:
                        corridor[j] = max(corridor[j], weight * math.exp(-max(0., distance - CELL / 2) / 71))
    return anchor, poi, corridor


@lru_cache(maxsize=32)
def radial_weights(t):
    reach = SPEED_MPM * t
    width = max(60., reach * .2)
    return [density / (1 + math.exp((r - reach - 60) / width)) for r, _, _, density in CELLS]


def directional(heading):
    return [0.] * len(CELLS) if heading is None else [math.cos((az - heading) * DEG) for _, az, _, _ in CELLS]


def kinetic(t, cosine):
    kappa = KAPPA0 * math.exp(-t / 45)
    return [r * math.exp(kappa * c) for r, c in zip(radial_weights(t), cosine)]


def modulation(anchor, poi, corridor):
    return [1 + 1.8 * a + .7 * b + 1.5 * c for a, b, c in zip(anchor, poi, corridor)]


def _cell(x, y):
    radius = math.hypot(x, y)
    bearing = math.degrees(math.atan2(x, y)) % 360
    effective = max(radius, 80., .75 * CELL)
    radial = math.exp(-.5 * ((math.log(effective / 1000) - MU) / SIGMA) ** 2) / (
        effective * SIGMA * math.sqrt(math.tau))
    return radius, bearing, _segment_index(x, y), radial / (math.tau * effective)


AXIS = [(i + .5) * CELL - HALF for i in range(SIZE)]
CELLS = [_cell(x, -y) for y in AXIS for x in AXIS]
SEG_ZONES = [[j for j, cell in enumerate(CELLS) if cell[2] == i] for i in range(len(SEG_IDS))]


def schedule(segments, count, visible=None):
    todo = [segment for segment in segments if segment["status"] == "todo"]
    assignable = [segment for segment in (visible if visible is not None else segments)
                  if segment["status"] == "todo"]

    def assign(by_distance, candidates):
        teams = [dict(searcher=i + 1, segmentIds=[], totalMin=0.) for i in range(count)]
        events = []
        available = list(candidates)
        while available:
            team = min(teams, key=lambda item: item["totalMin"])
            if by_distance:
                segment = min(available, key=lambda item: (item["walkMin"], item["id"]))
            else:
                segment = max(available, key=lambda item: POD * item["poa"] /
                              max(1., item["walkMin"] + item["sweepMin"]))
            team["segmentIds"].append(segment["id"])
            team["totalMin"] += segment["walkMin"] + segment["sweepMin"]
            events.append((team["totalMin"], POD * segment["poa"]))
            available.remove(segment)
        return teams, events

    teams, _ = assign(False, assignable)
    _, model_events = assign(False, todo)
    _, distance_events = assign(True, todo)
    # The UI only needs the near-term horizon. Keep the final sample at 240
    # minutes even when every assignment would take longer than that.
    times = {0.0, 240.0}
    times.update(round(end, 1) for end, _ in model_events + distance_events if end <= 240)
    times = sorted(times)

    def cumulative(events, at):
        return round(sum(probability for end, probability in events if end <= at), 6)

    return {"searchers": count, "assign": teams,
            "curve": [dict(min=round(t, 1), model=cumulative(model_events, min(240., t + .05)),
                           ring=cumulative(distance_events, min(240., t + .05)))
                      for t in times],
            "summary": f"{count} 人分头找，按单位时间找到概率排程；由近到远使用相同人数、速度和发现率。"}


def compute(p, scene, searched, *, grid_required=True):
    origin = amap.point(p["lastSeen"])
    factors = spatial_factors(p, scene)
    gain = modulation(*factors)
    cosine = directional(p["headingDeg"])
    q = [1 - searched.get(SEG_IDS[cell[2]], 0.) if cell[2] is not None else 1. for cell in CELLS]
    times = sorted(set(FRAMES + (p["elapsedMin"],))) if grid_required else [p["elapsedMin"]]
    frames = []
    visible_indices = set()
    current_base = None
    for t in times:
        base = kinetic(t, cosine)
        raw = [value * mult for value, mult in zip(base, gain)]
        weights = [value * remain for value, remain in zip(raw, q)]
        # 所有帧与精算共用全网格分母，保留可见分区外的概率；热力图的峰值缩放只用于绘图。
        prior_sum = math.fsum(raw)
        total = max(1e-12, math.fsum(weights) / prior_sum)
        masses = [math.fsum(raw[j] for j in zone) / prior_sum for zone in SEG_ZONES]
        poas = [mass * (1 - searched.get(sid, 0.)) / total for sid, mass in zip(SEG_IDS, masses)]
        if t == p["elapsedMin"]:
            current_base, initial, posterior = base, masses, poas
        if grid_required:
            scale = 255 / max(weights or [1.])
            data = bytes(max(0, min(255, round(value * scale))) for value in weights)
            visible_indices.update(sorted(range(len(poas)), key=poas.__getitem__, reverse=True)[:VISIBLE_SEGMENTS])
            frames.append({"t": t, "data": base64.b64encode(data).decode("ascii"), "poa": poas})
    if current_base is None:
        raise RuntimeError("当前时刻未生成概率网格")
    segments = []
    for index, zone in enumerate(SEG_ZONES):
        mass, poa = initial[index], posterior[index]
        pod = searched.get(SEG_IDS[index], 0.)
        base_mass = math.fsum(current_base[j] for j in zone)
        values = [base_mass]
        values.extend(math.fsum(current_base[j] * field[j] for j in zone) * strength
                      for field, strength in zip(factors, (1.8, .7, 1.5)))
        keys = ("距离、时间与朝向" if p["headingDeg"] is not None else "距离与时间",
                "记忆锚点", "周边地点", "步行走廊")
        shares = {key: value / max(1e-12, math.fsum(values)) for key, value in zip(keys, values)}
        reasons = [f"{key}贡献 {value:.1%}" for key, value in sorted(shares.items(), key=lambda row: -row[1])
                   if value >= .001]
        if SEG_IDS[index] in searched:
            reasons.insert(0, f"已搜空，累计发现率 {searched[SEG_IDS[index]]:.0%}")
        segment = _segment_meta(origin, index)
        segment.update(poa=poa, poaInitial=mass, density=poa / segment["areaKm2"], reasons=reasons,
                       contributions=shares, status="searched" if SEG_IDS[index] in searched else "todo", pod=pod)
        segments.append(segment)
    segments.sort(key=lambda item: -item["poa"])
    for rank, segment in enumerate(segments, 1):
        segment["rank"] = rank
    visible = segments[:VISIBLE_SEGMENTS]
    plan = schedule(segments, p["searchers"], visible)
    no_heading_advantage = max(
        (point["model"] - point["ring"] for point in plan["curve"]), default=0.0) <= 1e-6
    plan["coveredPoa"] = math.fsum(segment["poa"] for segment in visible)
    plan["outsidePoa"] = max(0., 1. - plan["coveredPoa"])
    west, south = amap.offset(*origin, 270, HALF)[0], amap.offset(*origin, 180, HALF)[1]
    grid = {"west": west, "south": south, "east": 2 * origin[0] - west, "north": 2 * origin[1] - south,
            "cols": SIZE, "rows": SIZE, "cellM": CELL, "frames": frames}
    if grid_required:
        # 并集中的分区即使某帧未入选，也要有真实数值，才能在相邻帧之间插值。
        indices = sorted(visible_indices)
        grid["zones"] = [dict(id=SEG_IDS[i], polygon=_segment_polygon(origin, i),
                              status="searched" if SEG_IDS[i] in searched else "todo") for i in indices]
        for frame in frames:
            frame["poa"] = [round(frame["poa"][i], 10) for i in indices]
    return grid, visible, plan, no_heading_advantage

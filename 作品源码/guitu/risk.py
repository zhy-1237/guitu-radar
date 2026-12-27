"""归途雷达 · 走失风险研判

三个模型，全部可解释、可复现（每个结论都带"因子—数值—来源"证据）：

1. 运动解析 motion()：从定位轨迹推算行进方向、步速、离家/回家趋势、原地滞留时长
2. 走失风险指数 WRI assess()：8 因子加权，0–100 分
       越界深度 30｜围栏外时长 15｜行进趋势 12（靠近家 −5）｜时段 12（日落综合征/夜间）
       天气 10｜原地滞留 10｜手机电量 8｜记忆锚点去向 8
   等级：0–34 关注；35–59 警惕（启动引导）；≥60 高危 → 升级"疑似走失"
   硬规则：距家 ≥ 2 倍安全半径 → 直接升级
3. 去向与搜寻 predict_anchors() / search_area()：
   - 记忆锚点：认知障碍老人常朝熟悉的旧地点走（老单位、老菜场、以前的家），
     按行进方向与锚点方位的吻合度给出"可能前往"排序
   - 搜寻优先区：最后位置 + 行进方向 + 步速 + 失联时长 + 响应时间 → 扇形核心区与外圈
"""
from __future__ import annotations

import math
import time

import amap

LEVELS = [(60, "high", "高危"), (35, "mid", "警惕"), (0, "low", "关注")]
DEFAULT_SPEED_MPM = 50.0        # 老年人平均步速约 3 km/h ≈ 50 米/分钟
HEADING_MIN_MOVE_M = 15
HEADING_MAX_AGE_S = 180
HEADING_MAX_GAP_M = 300


# ── 1. 运动解析 ─────────────────────────────────────────────
def motion(trail: list[dict], home: str, now: float) -> dict:
    """从轨迹（含 ts）推算：heading 行进方向、speed 步速、radial 离家速度（+远离/−靠近）、stationary 滞留秒数。"""
    result = {"heading": None, "speed_mpm": None, "radial_mpm": None, "stationary_s": 0, "points": len(trail or [])}
    pts = []
    for item in trail or []:
        try:
            lon, lat = amap.point(item["location"])
            pts.append((lon, lat, float(item.get("ts") or 0)))
        except (KeyError, ValueError, TypeError):
            continue
    if not pts:
        return result
    c_lon, c_lat, c_ts = pts[-1]

    # 行进方向：往回找一个距离当前 ≥15 米、不太旧、中间没断档的点
    for lon, lat, ts in reversed(pts[:-1]):
        if ts and now - ts > HEADING_MAX_AGE_S:
            break
        d = amap.haversine(lon, lat, c_lon, c_lat)
        if d >= HEADING_MIN_MOVE_M:
            if d <= HEADING_MAX_GAP_M:
                result["heading"] = round(amap.bearing(lon, lat, c_lon, c_lat), 1)
            break

    # 步速与离家趋势：取最近 4 分钟窗口
    window = [p for p in pts if p[2] and c_ts - p[2] <= 240]
    if len(window) >= 2 and window[-1][2] > window[0][2]:
        lon0, lat0, ts0 = window[0]
        minutes = (c_ts - ts0) / 60.0
        path_len = sum(amap.haversine(window[i][0], window[i][1], window[i + 1][0], window[i + 1][1])
                       for i in range(len(window) - 1))
        result["speed_mpm"] = round(path_len / minutes, 1) if minutes > 0 else None
        try:
            h_lon, h_lat = amap.point(home)
            d0 = amap.haversine(lon0, lat0, h_lon, h_lat)
            d1 = amap.haversine(c_lon, c_lat, h_lon, h_lat)
            result["radial_mpm"] = round((d1 - d0) / minutes, 1) if minutes > 0 else None
        except (ValueError, TypeError):
            pass

    # 原地滞留：从最新点往回，连续落在 25 米内的最早时刻 → 至今的时长
    # （老人端只在移动 ≥20 米时才新增轨迹点，所以"最新点"之后没有新点也意味着没在移动）
    still_since = c_ts
    for lon, lat, ts in reversed(pts[:-1]):
        if not ts or amap.haversine(lon, lat, c_lon, c_lat) > 25:
            break
        still_since = ts
    if still_since:
        result["stationary_s"] = int(max(0.0, now - still_since))
    return result


# ── 3a. 记忆锚点去向预测 ───────────────────────────────────────
def predict_anchors(location: str, heading: float | None, anchors: list[dict]) -> list[dict]:
    """按"行进方向 vs 锚点方位"的吻合度排序。吻合度 = cos(夹角) 映射到 0–100%，夹角 >90° 视为不吻合。"""
    out = []
    try:
        e_lon, e_lat = amap.point(location)
    except (ValueError, TypeError):
        return out
    for anchor in anchors or []:
        try:
            a_lon, a_lat = amap.point(anchor["location"])
        except (KeyError, ValueError, TypeError):
            continue
        d = amap.haversine(e_lon, e_lat, a_lon, a_lat)
        b = amap.bearing(e_lon, e_lat, a_lon, a_lat)
        match = 0.0
        if heading is not None:
            diff = abs((b - heading + 180) % 360 - 180)
            match = max(0.0, math.cos(math.radians(diff))) if diff < 90 else 0.0
        out.append({
            "id": anchor.get("id"),
            "name": anchor.get("name"),
            "note": anchor.get("note", ""),
            "location": anchor["location"],
            "distance_m": int(d),
            "bearing": round(b, 1),
            "direction": amap.compass(b),
            "match": round(match * 100),
        })
    out.sort(key=lambda a: (-a["match"], a["distance_m"]))
    return out


# ── 2. 走失风险指数 WRI ─────────────────────────────────────────
def _hour_factor(now: float) -> tuple[float, str]:
    local = time.gmtime(now + 8 * 3600)
    hm = local.tm_hour + local.tm_min / 60.0
    if hm >= 20 or hm < 6:
        return 12.0, f"{local.tm_hour:02d}:{local.tm_min:02d} 夜间"
    if 16.5 <= hm < 20:
        return 8.0, f"{local.tm_hour:02d}:{local.tm_min:02d} 黄昏（日落综合征高发）"
    return 0.0, f"{local.tm_hour:02d}:{local.tm_min:02d} 白天"


def _weather_factor(weather: dict) -> tuple[float, str]:
    if not weather:
        return 0.0, "无天气数据"
    text = str(weather.get("weather") or "")
    try:
        temp = float(weather.get("temperature"))
    except (TypeError, ValueError):
        temp = None
    points = 0.0
    if any(w in text for w in ("雨", "雪", "雾", "霾", "冰雹", "沙")):
        points += 6
    if temp is not None and (temp <= 0 or temp >= 35):
        points += 4
    label = f"{text} {temp:.0f}℃" if temp is not None else text
    return min(10.0, points), label


def assess(*, distance_m: float, radius: float, inside: bool, outside_s: float,
           motion_info: dict, now: float, weather: dict | None, battery: float | None,
           top_anchor: dict | None) -> dict:
    factors = []

    def add(key: str, name: str, points: float, maximum: float, value: str, source: str, detail: str = "") -> None:
        factors.append({"key": key, "name": name, "points": round(points, 1), "max": maximum,
                        "value": value, "source": source, "detail": detail})

    over = max(0.0, distance_m - radius)
    depth_ratio = min(1.0, over / max(1.0, radius))
    add("depth", "越界深度", 30 * depth_ratio if not inside else 0.0, 30,
        f"距家 {int(distance_m)} 米 / 半径 {int(radius)} 米", "猎鹰围栏 + 定位",
        "超出安全区的距离占半径的比例")

    minutes_out = outside_s / 60.0 if not inside else 0.0
    add("duration", "围栏外时长", 15 * min(1.0, minutes_out / 30.0), 15,
        f"{minutes_out:.0f} 分钟", "猎鹰轨迹", "离开安全区后持续的时间，30 分钟封顶")

    radial = motion_info.get("radial_mpm")
    if inside or radial is None:
        trend_points, trend_value = 0.0, "—"
    elif radial > 5:
        trend_points = 12 * min(1.0, radial / 40.0)
        trend_value = f"持续远离 {radial:.0f} 米/分钟"
    elif radial < -5:
        trend_points = -5.0
        trend_value = f"正在靠近家 {abs(radial):.0f} 米/分钟"
    else:
        trend_points, trend_value = 0.0, "徘徊"
    add("trend", "行进趋势", trend_points, 12, trend_value, "轨迹解析", "近 4 分钟离家距离的变化速度")

    hour_points, hour_value = _hour_factor(now)
    add("time", "时段", hour_points if not inside else 0.0, 12, hour_value, "系统时钟",
        "黄昏 16:30–20:00 是认知障碍老人「日落综合征」高发时段")

    weather_points, weather_value = _weather_factor(weather or {})
    add("weather", "天气", weather_points if not inside else 0.0, 10, weather_value, "高德天气",
        "雨雪雾 +6，≤0℃ 或 ≥35℃ +4")

    stationary = float(motion_info.get("stationary_s") or 0)
    still_points = 0.0 if inside else 10 * max(0.0, min(1.0, (stationary - 180) / 180.0))
    add("still", "原地滞留", still_points, 10, f"{stationary / 60:.0f} 分钟未移动" if stationary >= 60 else "在移动",
        "轨迹解析", "围栏外 3–6 分钟不动逐步加分（可能摔倒或不知所措）")

    if battery is None:
        battery_points, battery_value = 0.0, "未上报"
    else:
        battery_points = 8.0 if battery <= 10 else 5.0 if battery <= 20 else 0.0
        battery_value = f"{battery:.0f}%"
    add("battery", "手机电量", battery_points if not inside else 0.0, 8, battery_value, "老人端设备",
        "电量耗尽 = 定位中断，≤20% +5，≤10% +8")

    anchor_points, anchor_value = 0.0, "—"
    if top_anchor and not inside and top_anchor.get("match", 0) >= 60 and top_anchor.get("distance_m", 0) > 0:
        # 方向吻合 60%→90% 线性计分；距离越近越确信（600 米内按接近程度放大），封顶 8 分。
        # 不再设「≥600 米」门限：老人正朝锚点走、越来越近，是更强而不是更弱的证据。
        direction_score = min(1.0, (top_anchor["match"] - 60) / 30.0)
        proximity_score = 1.0 + max(0.0, 1.0 - float(top_anchor["distance_m"]) / 600.0)
        anchor_points = 8.0 * min(1.0, direction_score * proximity_score)
        anchor_value = f"朝向「{top_anchor['name']}」吻合 {top_anchor['match']}%"
    add("anchor", "记忆锚点去向", anchor_points, 8, anchor_value, "子女设置的记忆锚点",
        "方向吻合度 60%–90% 计分，距离越近越确信，封顶 8 分")


    score = max(0.0, min(100.0, sum(f["points"] for f in factors)))
    level, label = "low", "关注"
    for threshold, key, name in LEVELS:
        if score >= threshold:
            level, label = key, name
            break
    hard = (not inside) and distance_m >= 2 * radius
    escalate = (not inside) and (score >= 60 or hard)
    reasons = sorted((f for f in factors if f["points"] > 0), key=lambda f: -f["points"])[:3]
    return {
        "score": int(round(score)),
        "level": level if not inside else "low",
        "label": label if not inside else "安全",
        "escalate": escalate,
        "hard_rule": hard,
        "factors": factors,
        "top_reasons": [f"{f['name']}：{f['value']}" for f in reasons],
        "model": "WRI-2.0",
    }


# ── 3b. 搜寻优先区 ──────────────────────────────────────────
def search_area(location: str, heading: float | None, speed_mpm: float | None,
                since_update_s: float, response_min: float = 10.0) -> dict:
    """
    生成「最后位置 + 行进方向 + 失联时长 + 响应余量」搜寻区

    ``since_update_s`` 是最后一次成功报点之后的真实秒数；调用方不应为了方便把它固定为 0；这样同一套函数既能服务离线仿真，也能在
    实时链路断报时让核心扇区随时间扩张。
    """
    try:
        lon, lat = amap.point(location)
    except (ValueError, TypeError):
        return {}
    speed = speed_mpm if speed_mpm and 10 <= speed_mpm <= 120 else DEFAULT_SPEED_MPM
    minutes = since_update_s / 60.0 + response_min
    r_outer = max(250.0, speed * minutes)
    r_core = max(180.0, r_outer * 0.8)
    polygon = []
    half = 35.0
    if heading is not None:
        polygon.append([lon, lat])
        steps = 14
        for i in range(steps + 1):
            b = heading - half + 2 * half * i / steps
            p_lon, p_lat = amap.offset(lon, lat, b, r_core)
            polygon.append([round(p_lon, 6), round(p_lat, 6)])
        polygon.append([lon, lat])
    return {
        "center": location,
        "heading": heading,
        "half_angle": half if heading is not None else 180,
        "r_core": int(r_core),
        "r_outer": int(r_outer),
        "speed_mpm": round(speed, 1),
        "minutes": round(minutes, 1),
        "polygon": polygon,
        "summary": (f"沿{amap.compass(heading)}方向 ±35°、{int(r_core)} 米内优先搜寻"
                    if heading is not None else f"以最后位置为圆心 {int(r_outer)} 米内搜寻"),
    }


def in_sector(area: dict, location: str) -> bool:
    if not area:
        return False
    try:
        c_lon, c_lat = amap.point(area["center"])
        p_lon, p_lat = amap.point(location)
    except (KeyError, ValueError, TypeError):
        return False
    d = amap.haversine(c_lon, c_lat, p_lon, p_lat)
    if area.get("heading") is None:
        return d <= area.get("r_outer", 0)
    b = amap.bearing(c_lon, c_lat, p_lon, p_lat)
    diff = abs((b - area["heading"] + 180) % 360 - 180)
    return d <= area.get("r_core", 0) and diff <= area.get("half_angle", 35)

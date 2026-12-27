# -*- coding: utf-8 -*-
"""录制离线演示快照 —— "高德真实返回数据的录像"

用 config.json 里的高德 Web 服务 Key，把演示场景会用到的接口真实调用一遍，存成：
  data/demo_snapshot.json     周边地标 / 回家步行路线 / 逆地理 / 天气 / MCP 工具清单 / 猎鹰纠偏轨迹
  data/demo_basemap.png       指挥台底图（高德静态地图，Web 墨卡托）
  data/demo_basemap_wide.png  开场 3D 地面底图（低一级缩放，覆盖更大范围）
评委没有 Key、或现场断网时，python app.py --mock 回放这份录像，演示过程与实时模式一致。

用法：python tools/make_snapshot.py [--no-falcon]
（Key 只从 config.json / 环境变量读取，不会打印，也不会写进快照。）
"""
from __future__ import annotations

import json
import math
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

import amap      # noqa: E402
import falcon    # noqa: E402
import guard     # noqa: E402
import mcp       # noqa: E402

HOME = "116.470400,39.995200"     # 演示小区：北京望京（公开地点，非任何真实用户住址）
RADIUS = 800
STEP_M = 100
DATA = os.path.join(ROOT, "data")
IMG_SIZE = 1024                    # 静态地图逻辑尺寸上限；scale=2 输出 2048px 高清图
MAP_SCALE = 2
ANCHOR_PLAN = [                    # 记忆锚点：认知障碍老人常朝熟悉的旧地点走
    ("a1", "老菜市场", "退休后每天傍晚都去买菜", "领鲜全城生鲜市场"),
    ("a2", "老房子", "以前住了三十年的老小区", "花家地西里一区"),
    ("a3", "常去的公园", "每天下午去遛弯、下象棋", "北小河滨河公园"),
]
STATION_PLAN = [                   # 候选地点：按演示路线挑选三家真实 POI，不表示社区或门店合作
    ("7-ELEVEn阜通东大街西侧店", "便利店"),
    ("盒马鲜生(望京万科店)", "超市"),
    ("金象大药房(怡信店)", "药店"),
]


def find_named(key: str, name: str) -> dict | None:
    data = rest("/v3/place/around", {"key": key, "location": HOME, "keywords": name, "radius": 3000,
                                     "sortrule": "distance", "offset": 10, "page": 1, "extensions": "base"})
    pois = [slim_poi(p) for p in data.get("pois") or [] if isinstance(p.get("location"), str)]
    for p in pois:
        if p["name"] == name:
            return p
    return next((p for p in pois if name in p["name"]), None)


def load_key() -> str:
    key = os.environ.get("AMAP_WEB_KEY", "")
    if not key:
        try:
            with open(os.path.join(ROOT, "config.json"), encoding="utf-8-sig") as fh:
                key = str(json.load(fh).get("amap_web_key") or "")
        except (OSError, json.JSONDecodeError):
            key = ""
    return key.strip()


def rest(path: str, params: dict) -> dict:
    data = amap.get_json(f"{amap.REST}{path}", params)
    if str(data.get("status")) != "1":
        raise amap.AmapError(f"{path} 失败：{data.get('info')}（{data.get('infocode')}）")
    return data


def slim_poi(p: dict) -> dict:
    return {k: (p.get(k) if isinstance(p.get(k), str) else "") for k in ("name", "location", "address", "type", "typecode")}


# ── Web 墨卡托（与高德静态地图 / 瓦片一致）─────────────────────────
def merc(lon: float, lat: float, zoom: int) -> tuple[float, float]:
    world = 256 * 2 ** zoom
    s = math.sin(math.radians(lat))
    return (lon + 180) / 360 * world, (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * world


def unmerc(x: float, y: float, zoom: int) -> tuple[float, float]:
    world = 256 * 2 ** zoom
    n = math.pi - 2 * math.pi * y / world
    return x / world * 360 - 180, math.degrees(math.atan(math.sinh(n)))


def basemap(key: str, center: tuple[float, float], zoom: int, filename: str) -> dict:
    url = amap.static_map_url(key, amap.fmt(*center), zoom, (IMG_SIZE, IMG_SIZE), scale=MAP_SCALE)
    body, ctype = amap.get_bytes(url, timeout=30)
    if "image" not in ctype:
        raise amap.AmapError("静态地图返回的不是图片")
    with open(os.path.join(DATA, filename), "wb") as fh:
        fh.write(body)
    # The near map PNG is a scale=2 capture whose visible geographic viewport
    # is half the requested logical size. Keep the wide recording unchanged.
    viewport_px = IMG_SIZE / MAP_SCALE
    cx, cy = merc(center[0], center[1], zoom)
    west, south = unmerc(cx - viewport_px / 2, cy + viewport_px / 2, zoom)
    east, north = unmerc(cx + viewport_px / 2, cy - viewport_px / 2, zoom)
    print(f"  底图 {filename}: zoom {zoom}，{len(body) // 1024} KB")
    return {"file": filename, "center": amap.fmt(*center), "zoom": zoom, "size": [IMG_SIZE, IMG_SIZE], "scale": 2,
            "bounds": {"west": round(west, 6), "east": round(east, 6), "south": round(south, 6),
                       "north": round(north, 6)}}


def fit_zoom(points: list[tuple[float, float]], center: tuple[float, float], margin_px: int = 90) -> int:
    viewport_px = IMG_SIZE / MAP_SCALE
    for zoom in (16, 15, 14, 13):
        cx, cy = merc(center[0], center[1], zoom)
        ok = True
        for lon, lat in points:
            x, y = merc(lon, lat, zoom)
            if abs(x - cx) > viewport_px / 2 - margin_px or abs(y - cy) > viewport_px / 2 - margin_px:
                ok = False
                break
        if ok:
            return zoom
    return 13


def main() -> None:
    key = load_key()
    if not key:
        print("需要高德 Web 服务 Key（config.json 的 amap_web_key 或环境变量 AMAP_WEB_KEY）")
        sys.exit(1)
    os.makedirs(DATA, exist_ok=True)
    h_lon, h_lat = amap.point(HOME)
    snap: dict = {"around": [], "walking": [], "regeo": [], "weather": {}, "meta": {}}

    print("1/7 演示小区逆地理 + 天气")
    home_reg = rest("/v3/geocode/regeo", {"key": key, "location": HOME, "extensions": "all", "radius": 200})
    reg = home_reg.get("regeocode") or {}
    comp = reg.get("addressComponent") or {}
    adcode = comp.get("adcode") if isinstance(comp.get("adcode"), str) else ""

    def regeo_data(raw: dict) -> dict:
        r = raw.get("regeocode") or {}
        c = r.get("addressComponent") or {}
        st = c.get("streetNumber") or {}
        pois = r.get("pois") or []

        def s(v):
            return v if isinstance(v, str) else ""
        return {"address": s(r.get("formatted_address")), "adcode": s(c.get("adcode")),
                "city": s(c.get("city")) or s(c.get("province")), "district": s(c.get("district")),
                "street": (s(st.get("street")) + s(st.get("number"))) if isinstance(st, dict) else "",
                "poi": s(pois[0].get("name")) if isinstance(pois, list) and pois else ""}

    home_data = regeo_data(home_reg)
    snap["regeo"].append({"location": HOME, "data": home_data})
    print(f"  {home_data['address']}")
    wx = rest("/v3/weather/weatherInfo", {"key": key, "city": adcode or "110105", "extensions": "base"})
    lives = wx.get("lives") or []
    if lives:
        snap["weather"] = {"adcode": adcode, "data": {k: lives[0].get(k) for k in (
            "weather", "temperature", "winddirection", "windpower", "humidity", "reporttime", "city")}}
        print(f"  天气：{lives[0].get('weather')} {lives[0].get('temperature')}℃")

    print("2/7 记忆锚点（演示小区周边的真实地点）")
    anchors = []
    for aid, label, note, poi_name in ANCHOR_PLAN:
        p = find_named(key, poi_name)
        if not p:
            print(f"  找不到「{poi_name}」，跳过")
            continue
        anchors.append({"id": aid, "name": label, "note": note, "poi": p["name"], "address": p["address"],
                        "location": p["location"]})
    if not anchors or anchors[0]["id"] != "a1":
        raise SystemExit("缺少锚点 1（演示路线的终点）")
    for a in anchors:
        a_lon, a_lat = amap.point(a["location"])
        print(f"  {a['name']} → {a['poi']}（{int(amap.haversine(h_lon, h_lat, a_lon, a_lat))} 米，"
              f"{amap.compass(amap.bearing(h_lon, h_lat, a_lon, a_lat))}）")

    print("3/7 演示路线：家 → 老菜市场（高德步行路线，每 100 米一个定位点）")
    raw = rest("/v3/direction/walking", {"key": key, "origin": HOME, "destination": anchors[0]["location"]})
    to_anchor = amap.parse_walking(raw["route"]["paths"][0])
    sim_path = guard._resample(to_anchor["geometry"], STEP_M)[1:]
    end = amap.point(anchors[0]["location"])
    while len(sim_path) > 2 and amap.haversine(*amap.point(sim_path[-1]), *end) < 40:
        sim_path.pop()
    print(f"  路线 {to_anchor['distance_m']} 米，{len(sim_path)} 个定位点")

    print("4/7 逐点录制：周边地标 / 回家路线 / 逆地理")
    for i, loc in enumerate(sim_path, 1):
        d_home = amap.dist(HOME, loc)
        if d_home < RADIUS * 0.85:
            continue
        around = rest("/v3/place/around", {"key": key, "location": loc, "keywords": guard.LANDMARK_KEYWORDS,
                                           "radius": 450, "sortrule": "distance", "offset": 15, "page": 1,
                                           "extensions": "base"})
        pois = [slim_poi(p) for p in around.get("pois") or [] if isinstance(p.get("location"), str)]
        snap["around"].append({"keywords": guard.LANDMARK_KEYWORDS, "center": loc, "radius": 450, "pois": pois})
        walk = rest("/v3/direction/walking", {"key": key, "origin": loc, "destination": HOME})
        route = amap.parse_walking(walk["route"]["paths"][0])
        snap["walking"].append({"origin": loc, "destination": HOME, "route": route})
        reg_raw = rest("/v3/geocode/regeo", {"key": key, "location": loc, "extensions": "all", "radius": 200})
        snap["regeo"].append({"location": loc, "data": regeo_data(reg_raw)})
        risky = "、".join(f"{k}×{v}" for k, v in route["risky"].items()) or "无"
        print(f"  #{i:02d} 距家 {int(d_home)} 米 · 地标 {len(pois)} · 回家 {route['distance_m']} 米 · 风险段 {risky}")
    # 锚点位置也录一份逆地理（协查卡用）
    for a in anchors:
        reg_raw = rest("/v3/geocode/regeo", {"key": key, "location": a["location"], "extensions": "base"})
        snap["regeo"].append({"location": a["location"], "data": regeo_data(reg_raw)})

    print("5/7 候选驿站 POI（未签约·示意，仅作路线候选地点展示）")
    stations = []
    geometry = to_anchor["geometry"]
    for name, kind in STATION_PLAN:
        p = find_named(key, name)
        if not p:
            continue
        along, off = guard._along_route(geometry, p["location"])
        stations.append({"name": p["name"], "location": p["location"], "kind": kind, "along_m": int(along),
                         "note": "候选驿站（未签约·示意）：仅作路线候选地点展示，不代表门店合作或接待"})
    pool: dict[str, dict] = {}
    for entry in snap["around"]:
        for p in entry["pois"]:
            pool.setdefault(p["name"], p)
    if len(stations) < 2:
        for loc in [p for p in sim_path if amap.dist(HOME, p) >= RADIUS * 0.85][::3]:
            data = rest("/v3/place/around", {"key": key, "location": loc, "keywords": "药店|药房|便利店|超市",
                                             "radius": 250, "sortrule": "distance", "offset": 10, "page": 1,
                                             "extensions": "base"})
            for p in data.get("pois") or []:
                if isinstance(p.get("location"), str) and p.get("name"):
                    pool.setdefault(p["name"], slim_poi(p))
    chains = ("7-ELEVEn", "便利蜂", "全家", "罗森", "物美", "盒马", "金象", "同仁堂", "海王星辰", "老百姓", "齐家")
    picks = []
    for p in pool.values():
        if any(w in p["name"] for w in ("停业", "停车", "烟酒", "彩票")):
            continue
        along, off = guard._along_route(geometry, p["location"])
        pharmacy = "药" in p["name"] or "药" in p["type"]
        store = any(w in p["type"] for w in ("便利", "超市")) or any(w in p["name"] for w in ("便利", "超市", "7-ELEVEn"))
        if off > 65 or not (pharmacy or store) or amap.dist(HOME, p["location"]) < RADIUS * 0.9:
            continue
        score = off + (0 if any(c in p["name"] for c in chains) else 35) - (15 if pharmacy else 0)
        picks.append((along, score, "药店" if pharmacy else "便利店", p))
    for along, score, kind, p in sorted(picks, key=lambda x: x[1]):
        if len(stations) >= 3:
            break
        if any(abs(along - s["along_m"]) < 450 for s in stations):
            continue
        stations.append({"name": p["name"], "location": p["location"], "kind": kind, "along_m": int(along),
                         "note": "候选驿站（未签约·示意）：仅作路线候选地点展示，不代表门店合作或接待"})
    stations.sort(key=lambda s: s["along_m"])
    for s in stations:
        print(f"  {s['name']}（{s['kind']}，沿路 {s['along_m']} 米）")

    print("6/7 MCP 工具清单")
    tools = []
    try:
        for t in mcp.list_tools(key):
            tools.append({"name": str(t.get("name")), "desc": str(t.get("description") or "")[:80]})
        print(f"  {len(tools)} 个工具")
    except mcp.McpError as exc:
        print(f"  MCP 不可用：{exc}")

    falcon_track = {}
    if "--no-falcon" not in sys.argv:
        print("7/7 猎鹰：上传演示轨迹并做纠偏（去噪 + 绑路）")
        fal: dict = {}
        try:
            falcon.ensure_service(key, fal)
            falcon.ensure_terminal(key, fal, "demo-snapshot")
            falcon.start_trace(key, fal)
            now = time.time()
            pts = [{"location": HOME, "ts": now - (len(sim_path) + 1) * 90}]
            pts += [{"location": loc, "ts": now - (len(sim_path) - i) * 90} for i, loc in enumerate(sim_path)]
            ok = falcon.upload(key, fal, pts)
            time.sleep(3)
            falcon_track = falcon.corrected_track(key, fal) if ok else {}
            if falcon_track:
                falcon_track["raw_points"] = len(pts)
                print(f"  纠偏后 {falcon_track.get('counts')} 点，里程 {falcon_track.get('distance_m')} 米")
            else:
                print("  纠偏结果为空（不影响演示）")
        except falcon.FalconError as exc:
            print(f"  猎鹰不可用：{exc}")

    print("底图（高德静态地图）")
    pts = [amap.point(HOME)] + [amap.point(p) for p in sim_path] + [amap.point(a["location"]) for a in anchors]
    for v in guard._make_volunteers(HOME):
        pts.append(amap.point(v["location"]))
    lons, lats = [p[0] for p in pts], [p[1] for p in pts]
    center = ((min(lons) + max(lons)) / 2, (min(lats) + max(lats)) / 2)
    zoom = fit_zoom(pts, center)
    base = basemap(key, center, zoom, "demo_basemap.png")
    wide = basemap(key, center, zoom - 1, "demo_basemap_wide.png")

    snap["meta"] = {
        "home": HOME,
        "home_name": home_data.get("poi") or "演示小区",
        "home_address": home_data.get("address"),
        "radius": RADIUS,
        "recorded_at": time.strftime("%Y-%m-%d %H:%M"),
        "anchors": anchors,
        "stations": stations,
        "sim_path": sim_path,
        "step_m": STEP_M,
        "route_to_anchor": {"geometry": to_anchor["geometry"], "distance_m": to_anchor["distance_m"],
                            "duration_s": to_anchor["duration_s"], "risky": to_anchor["risky"]},
        "mcp_tools": [t["name"] for t in tools],
        "mcp_tools_detail": tools,
        "falcon_track": falcon_track,
        "basemap": base,
        "basemap_wide": wide,
        "landmark_keywords": guard.LANDMARK_KEYWORDS,
    }
    with open(amap.SNAPSHOT_PATH, "w", encoding="utf-8") as fh:
        json.dump(snap, fh, ensure_ascii=False, separators=(",", ":"))
    size = os.path.getsize(amap.SNAPSHOT_PATH) // 1024
    print(f"完成：data/demo_snapshot.json（{size} KB）· 周边 {len(snap['around'])} · 路线 {len(snap['walking'])}"
          f" · 逆地理 {len(snap['regeo'])}")


if __name__ == "__main__":
    main()

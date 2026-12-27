"""归途雷达 · 守护引擎

一次定位上报 → 一条完整的"空间智能决策链"：
  猎鹰围栏判定 → 轨迹解析（方向/步速/趋势/滞留）→ 环境（逆地理 + 天气）
  → 记忆锚点去向预测 → 走失风险指数 WRI → 回家步行路线（walk_type 风险段）
  → 沿路线挑地标 + 相对方位语音引导 → 搜寻优先区 → 守护者网络 ETA

状态机：safe（安全）→ out（越界·引导中）→ escalated（疑似走失·原地等待）→ resolved（已接回）→ safe
数据只落盘到 anbu/data/ 下的 JSON 文件，不外传。
"""
from __future__ import annotations

import json
import base64
import binascii
import math
import os
import re
import secrets
import threading
from contextlib import contextmanager
import time
from datetime import datetime, timezone, timedelta

import amap
import falcon
import risk
import quota

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
STATE_PATH = os.path.join(DATA_DIR, "guard_state.json")
DEFAULT_RADIUS = 800
LANDMARK_KEYWORDS = "公交站|便利店|药店|银行|超市"   # 离线快照键必须保持原值
LANDMARK_TYPES = "150700|060200|090601|160100|060400"  # 实时周边搜用官方 types 多类型参数
LANDMARK_REACHED_M = 30        # 离地标这么近，算"走到了"，换下一个
LANDMARK_VISIBLE_M = 300       # 超过这个距离的地标基本看不见
OUTING_REFRESH_M = 120
OUTING_REFRESH_S = 180
ROUTE_MATCH_M = 90             # 地标（POI 坐标多在楼体中心）离回家路线不超过这么远，才算"在路上"
STATION_WAIT_M = 200           # 疑似走失时，这个距离内有候选驿站 → 引导进店等候（雨雪天尤其重要）
VOLUNTEER_SPEED_MPM = 65.0     # 守护者步行约 4 km/h
HELPER_TOKEN_TTL = 12 * 60 * 60
CARD_SHARE_TTL = 24 * 60 * 60
DEMO_START = (17, 38)          # 一键演示：黄昏 17:38 出门
SIM_STEP_M = 100               # 一键演示：每一步走 100 米
SIM_STEP_S = 90                # ……相当于 90 秒（约 4 km/h，认知障碍老人"有目的地疾走"很常见）
RETURN_STEP_POINTS = 4         # 陪同返程：每一步沿来路往回 4 个录制点（约 400 米）
ACCOMPANY_MPM = 45.0           # 守护者陪老人慢慢走，约 2.7 km/h
DEMO_BATTERY = 31.0            # 一键演示：出门时手机电量
HELP_REPEAT_S = 60             # 老人连按「我需要帮助」：这段时间内只算一次，之后再按会再次提醒家属

_LOCK = threading.RLock()
_STATE_LOCAL = threading.local()
_STORY_LOCK = threading.Lock()
SESSION_STATE_MAX = 512 * 1024

DEFAULT_PROFILE = {
    "name": "王建国",
    "call": "爸",
    "age": 78,
    "gender": "男",
    "height": "172cm",
    "clothing": "藏青色棉外套、灰色毛线帽、黑色布鞋",
    "features": "头发花白，右手常拄一根木拐杖，说话慢",
    "condition": "阿尔茨海默症（轻中度）",
}
DEFAULT_FAMILY = {"name": "王小雨", "relation": "女儿", "phone": "13800000000"}
DEFAULT_PHRASE = "爸，我是小雨，别着急，我在这儿呢。"
VOLUNTEER_TEMPLATES = [
    {"id": "v1", "name": "张阿姨", "role": "社区网格员", "bearing": 25, "dist": 380},
    {"id": "v2", "name": "李师傅", "role": "物业保安", "bearing": 250, "dist": 230},
    {"id": "v3", "name": "陈同学", "role": "青年志愿者", "bearing": 105, "dist": 950},
    {"id": "v4", "name": "刘大姐", "role": "楼栋长", "bearing": 160, "dist": 560},
]


@contextmanager
def bind_state_file(path: str, lock=None, *, public: bool = False):
    """HTTP 请求或剧本绑定自己的状态，保留直接调用时的默认路径。"""
    previous = getattr(_STATE_LOCAL, "binding", None)
    _STATE_LOCAL.binding = (path, lock if lock is not None else threading.RLock(), public)
    try:
        yield
    finally:
        _STATE_LOCAL.binding = previous


def _state_lock():
    binding = getattr(_STATE_LOCAL, "binding", None)
    return binding[1] if binding else _LOCK


def _public_state() -> bool:
    binding = getattr(_STATE_LOCAL, "binding", None)
    return bool(binding and binding[2])


def set_state_file(name: str | None) -> None:
    """--state <name>：多个演示实例互不干扰。"""
    global STATE_PATH
    if name:
        safe = re.sub(r"[^A-Za-z0-9_-]", "", name)[:24] or "default"
        STATE_PATH = os.path.join(DATA_DIR, f"guard_state_{safe}.json")


# ── 时间 ───────────────────────────────────────────────────
def clock(state: dict) -> float:
    """守护时钟：真实时间 + 演示偏移（一键演示固定在黄昏，保证每次录屏一致）。"""
    return time.time() + float((state.get("sim") or {}).get("clock_offset") or 0)


BJ = timezone(timedelta(hours=8))

def hms(ts: float) -> str:
    return datetime.fromtimestamp(ts, BJ).strftime("%H:%M:%S")


def hm(ts: float) -> str:
    return datetime.fromtimestamp(ts, BJ).strftime("%H:%M")


# ── 状态持久化 ──────────────────────────────────────────────
def _state_path() -> str:
    binding = getattr(_STATE_LOCAL, "binding", None)
    return binding[0] if binding else STATE_PATH

def load_state() -> dict:
    state_path = _state_path()
    if not os.path.exists(state_path):
        return {}
    try:
        with open(state_path, encoding="utf-8-sig") as fh:
            return json.load(fh)
    except (json.JSONDecodeError, OSError):
        return {}


def save_state(state: dict) -> None:
    state_path = _state_path()
    os.makedirs(os.path.dirname(os.path.abspath(state_path)), exist_ok=True)
    data = json.dumps(state, ensure_ascii=False, indent=1).encode("utf-8")
    if _public_state() and len(data) > SESSION_STATE_MAX:
        raise ValueError("演示状态超过存储上限")
    tmp = state_path + ".tmp"
    try:
        with open(tmp, "wb") as fh:
            fh.write(data)
        os.replace(tmp, state_path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _event(state: dict, level: str, title: str, text: str, ts: float | None = None, kind: str = "") -> dict:
    ts = clock(state) if ts is None else ts
    event = {
        "id": f"e{int(time.time() * 1000) % 100000000}{len(state.get('events') or [])}",
        "time": hms(ts),
        "level": level,          # info / warn / danger / success
        "title": title,
        "text": text,
        "kind": kind,
        "ack": False,
    }
    state.setdefault("events", []).insert(0, event)
    state["events"] = state["events"][:40]
    return event


# ── 守护者网络 ──────────────────────────────────────────────
def _make_volunteers(home: str) -> list[dict]:
    h_lon, h_lat = amap.point(home)
    out = []
    for tpl in VOLUNTEER_TEMPLATES:
        lon, lat = amap.offset(h_lon, h_lat, tpl["bearing"], tpl["dist"])
        out.append({"id": tpl["id"], "name": tpl["name"], "role": tpl["role"],
                    "location": amap.fmt(lon, lat), "status": "idle", "eta_min": None})
    return out


def _volunteer_eta(location: str, target: str) -> int:
    """路网系数 1.3 × 直线距离 ÷ 步速，估算守护者步行到达时间。"""
    return max(1, round(amap.dist(location, target) * 1.3 / VOLUNTEER_SPEED_MPM))


def _tick_dispatch(state: dict) -> bool:
    """派单进度：已通知 → 6 秒后已接单（演示节奏；真实场景由守护者 App 回执）。"""
    changed = False
    now_real = time.time()
    elder_loc = (state.get("elder") or {}).get("location")
    for v in state.get("volunteers") or []:
        if v.get("status") == "notified" and now_real - float(v.get("notified_at") or now_real) >= 6:
            v["status"] = "accepted"
            v["accepted_at"] = now_real
            eta = _volunteer_eta(v["location"], elder_loc) if elder_loc else v.get("eta_min")
            v["eta_min"] = eta
            _event(state, "info", f"{v['role']}「{v['name']}」已接单",
                   f"正从附近赶往老人位置，步行约 {eta} 分钟。", kind="dispatch")
            changed = True
    return changed


# ── 引导：沿回家路线挑地标 + 相对方位 ─────────────────────────
def _relative(target_bearing: float, heading: float) -> tuple[str, str]:
    rel = (target_bearing - heading + 360) % 360
    if rel <= 30 or rel >= 330:
        return "front", "正前方"
    if rel < 75:
        return "front_right", "右前方"
    if rel <= 135:
        return "right", "右手边"
    if rel < 225:
        return "behind", "身后"
    if rel <= 285:
        return "left", "左手边"
    return "front_left", "左前方"


def _distance_words(meters: float) -> str:
    """念给老人听的距离：只说「几十步 / 一小会儿 / 稍微有点远」，不念米数（米数只写给子女看）。"""
    if meters < 60:
        return "就在旁边，几十步就到"
    if meters < 150:
        return "不远，走一小会儿就到"
    return "稍微有点远，慢慢走就能到"


def _leg_words(meters: float) -> str:
    """分段引导到下一个路口的说法，同样不念米数。"""
    if meters < 60:
        return "再走几十步就到路口"
    if meters < 150:
        return "走一小会儿就到路口"
    return "要走一阵子才到路口"


def _along_route(geometry: list, location: str) -> tuple[float, float]:
    """把一个点投影到回家路线上：返回（沿路线的距离，离路线的垂直距离），单位米。"""
    if not geometry or len(geometry) < 2:
        return 0.0, 1e9
    p_lon, p_lat = amap.point(location)
    k_lon = 111320.0 * math.cos(math.radians(p_lat))
    k_lat = 110540.0
    best = (0.0, 1e9)
    walked = 0.0
    for (x1, y1), (x2, y2) in zip(geometry[:-1], geometry[1:]):
        ax, ay = (x1 - p_lon) * k_lon, (y1 - p_lat) * k_lat
        bx, by = (x2 - p_lon) * k_lon, (y2 - p_lat) * k_lat
        dx, dy = bx - ax, by - ay
        seg = math.hypot(dx, dy)
        if seg <= 0:
            continue
        t = max(0.0, min(1.0, -(ax * dx + ay * dy) / (seg * seg)))
        px, py = ax + t * dx, ay + t * dy
        off = math.hypot(px, py)
        if off < best[1]:
            best = (walked + t * seg, off)
        walked += seg
    return best


def _point_along(geometry: list, meters: float) -> str:
    """回家路线上、距起点 meters 米处的坐标（用来"往前看"找地标）。"""
    walked = 0.0
    for (x1, y1), (x2, y2) in zip(geometry[:-1], geometry[1:]):
        seg = amap.haversine(x1, y1, x2, y2)
        if seg > 0 and walked + seg >= meters:
            t = (meters - walked) / seg
            return amap.fmt(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t)
        walked += seg
    return amap.fmt(*geometry[-1]) if geometry else ""


def _strip_walk_words(phrase: str) -> str:
    calm = re.sub(r"[，,、\s]*(慢慢|继续|往前)?走[吧啊呀]?(?=[。！!，,]|$)", "", phrase).strip("，, ")
    return calm if calm.endswith(("。", "！", "!")) else calm + "。"


def _pick_landmark(state: dict, location: str, candidates: list[dict], route: dict | None,
                   home: str) -> tuple[dict | None, str]:
    """有回家路线时，只在路线上挑：离路线 ≤90 米、沿路线 30–450 米、直线 ≤350 米（看得见）；
    没有路线时退化为"回家方向 ±90° 内、近且顺路"。返回（地标, 选择依据）。"""
    memory = state.setdefault("guide_memory", {"visited": [], "current": None})
    visited = memory.setdefault("visited", [])
    current = memory.get("current")
    stations = {s.get("name") for s in state.get("stations") or []}
    e_lon, e_lat = amap.point(location)
    h_lon, h_lat = amap.point(home)
    to_home = amap.bearing(e_lon, e_lat, h_lon, h_lat)
    geometry = (route or {}).get("geometry") or []

    # 已有目标：没走到、仍看得见、仍在回家路上 → 继续用，指令保持稳定
    if current:
        try:
            d_cur = amap.dist(location, current["location"])
            if d_cur < LANDMARK_REACHED_M:
                visited.append(current.get("name"))
                amap.note("本地模型", "landmark", "地标已到达", f"「{current.get('name')}」→ 换下一个地标")
                memory["current"] = None
            elif d_cur <= LANDMARK_VISIBLE_M:
                if geometry:
                    if _along_route(geometry, current["location"])[1] <= ROUTE_MATCH_M * 1.3:
                        return current, "沿回家路线（保持当前目标）"
                else:
                    c_lon, c_lat = amap.point(current["location"])
                    diff = abs((amap.bearing(e_lon, e_lat, c_lon, c_lat) - to_home + 180) % 360 - 180)
                    if diff <= 100:
                        return current, "回家方向（保持当前目标）"
        except (KeyError, ValueError, TypeError):
            pass

    scored = []
    for poi in candidates:
        name = poi.get("name")
        if not name or name in visited:
            continue
        try:
            p_lon, p_lat = amap.point(poi["location"])
        except (KeyError, ValueError, TypeError):
            continue
        d = amap.haversine(e_lon, e_lat, p_lon, p_lat)
        if d < LANDMARK_REACHED_M or d > LANDMARK_VISIBLE_M + 50:
            continue
        bonus = 60.0 if name in stations else 0.0
        if geometry:
            along, off = _along_route(geometry, poi["location"])
            if off > ROUTE_MATCH_M or along < LANDMARK_REACHED_M or along > 450:
                continue
            score = along + off + max(0.0, d - LANDMARK_VISIBLE_M) * 2 - bonus
            scored.append((score, poi, f"在回家路线上（沿路 {int(along)} 米，偏离 {int(off)} 米）"))
        else:
            diff = abs((amap.bearing(e_lon, e_lat, p_lon, p_lat) - to_home + 180) % 360 - 180)
            if diff > 90:
                continue
            score = diff + d / 8.0 + max(0.0, d - LANDMARK_VISIBLE_M) / 4.0 - bonus / 2
            scored.append((score, poi, f"回家方向偏差 {int(diff)}°"))
    if not scored:
        return None, ""
    scored.sort(key=lambda item: item[0])
    best, reason = scored[0][1], scored[0][2]
    memory["current"] = best
    memory["visited"] = visited[-12:]
    return best, reason


def _nearest_landmark(state: dict, location: str, candidates: list[dict]) -> tuple[dict | None, str]:
    """等待模式：不再引导回家，只找"身边最近、最好认"的地点 —— 候选驿站优先（可进店等候）。"""
    stations = {s.get("name") for s in state.get("stations") or []}
    best = None
    for poi in candidates:
        try:
            d = amap.dist(location, poi["location"])
        except (KeyError, ValueError, TypeError):
            continue
        if d > LANDMARK_VISIBLE_M:
            continue
        is_station = poi.get("name") in stations
        score = d - (STATION_WAIT_M if is_station and d <= STATION_WAIT_M else 0)
        if best is None or score < best[0]:
            best = (score, poi, "候选驿站（未签约·示意）" if is_station and d <= STATION_WAIT_M else "离老人最近的地标")
    if not best:
        return None, ""
    return best[1], best[2]


def _landmark_kind(poi: dict) -> str:
    name, kind = str(poi.get("name") or ""), str(poi.get("type") or "")
    if "公交" in name or "公交" in kind:
        return "bus"
    if "银行" in name or "银行" in kind or "ATM" in name:
        return "bank"
    if "药" in name or "药" in kind:
        return "pharmacy"
    return "store"


def _say_name(poi: dict) -> str:
    """念给老人听的名字：公交站去掉"(公交站)"，店名去掉括号里的分店名。"""
    name = str(poi.get("name") or "")
    if _landmark_kind(poi) == "bus":
        return f"「{re.sub(r'[(（]公交站[)）]', '', name)}」公交站"
    name = name.replace("7-ELEVEn", "7-11")
    short = re.sub(r"[(（][^)）]*[)）]", "", name).strip() or name
    if short.startswith("7-11") and len(short) > 4:
        return "「7-11」便利店"
    return f"「{short}」"


def _first_leg(route: dict) -> tuple[str, int, str]:
    """回家路线的第一段：沿哪条路、走多远到第一个路口（合并 30 米以内的碎步）。"""
    road, dist_m = "", 0
    for step in route.get("steps") or []:
        dist_m += int(step.get("distance_m") or 0)
        road = road or str(step.get("road") or "")
        if dist_m >= 30:
            return road, dist_m, str(step.get("instruction") or "")
    return road, dist_m, ""


def build_guide(state: dict, location: str, mode: str, heading: float | None,
                route: dict | None, candidates: list[dict]) -> dict:
    """生成给老人的语音引导（相对方位、一次一个指令、等待模式不引导走路）。

    引导模式：沿回家路线挑看得见的地标 →（路线上没地标）按路线第一段分段引导 →（没有路线）回家方向的地标
    等待模式：候选驿站进店等候 → 身边店/银行/公交站避一避 → 原地等待（雨雪低温天优先进店）"""
    home = state.get("home") or {}
    profile = state.get("profile") or {}
    phrase = str(state.get("phrase") or DEFAULT_PHRASE)
    home_location = str(home.get("location") or "")
    home_name = str(home.get("name") or "家")
    e_lon, e_lat = amap.point(location)
    h_lon, h_lat = amap.point(home_location)
    home_bearing = amap.bearing(e_lon, e_lat, h_lon, h_lat)
    guide = {
        "mode": mode, "text": "", "landmark": "", "landmark_location": "", "landmark_distance_m": 0,
        "landmark_reason": "", "landmark_kind": "", "station": False, "relative": "", "relative_text": "",
        "direction": "", "heading": heading, "heading_known": heading is not None,
        "home_distance_m": int(amap.haversine(e_lon, e_lat, h_lon, h_lat)),
        "home_direction": amap.compass(home_bearing), "child_hint": "", "speech_key": "", "strategy": "",
        "leg": None,
    }
    if mode == "wait":
        best, reason = _nearest_landmark(state, location, candidates)
    else:
        best, reason = _pick_landmark(state, location, candidates, route, home_location)
    if best:
        g_lon, g_lat = amap.point(best["location"])
        to_landmark = amap.bearing(e_lon, e_lat, g_lon, g_lat)
        guide.update({
            "landmark": str(best["name"]),
            "landmark_location": best["location"],
            "landmark_distance_m": int(amap.haversine(e_lon, e_lat, g_lon, g_lat)),
            "landmark_reason": reason,
            "landmark_kind": _landmark_kind(best),
            "station": best.get("name") in {s.get("name") for s in state.get("stations") or []},
            "direction": amap.compass(to_landmark),
        })
        if heading is not None:
            guide["relative"], guide["relative_text"] = _relative(to_landmark, heading)
        side = amap.compass(amap.bearing(g_lon, g_lat, e_lon, e_lat))
        guide["child_hint"] = (f"老人在「{guide['landmark']}」{side}侧约 {guide['landmark_distance_m']} 米，"
                               f"距{home_name}约 {guide['home_distance_m']} 米（{home_name}在老人{guide['home_direction']}方）。")
    else:
        target = home_bearing
        if mode == "walk" and route and len(route.get("geometry") or []) >= 2:
            road, leg_m, instruction = _first_leg(route)
            ahead = _point_along(route["geometry"], 40.0)
            a_lon, a_lat = amap.point(ahead)
            target = amap.bearing(e_lon, e_lat, a_lon, a_lat)
            guide["leg"] = {"road": road, "distance_m": leg_m, "instruction": instruction,
                            "direction": amap.compass(target)}
        if heading is not None:
            guide["relative"], guide["relative_text"] = _relative(target, heading)
        road = (guide["leg"] or {}).get("road") or ""
        guide["child_hint"] = (f"老人{'在' + road + '上，' if road else ''}距{home_name}约 {guide['home_distance_m']} 米"
                               f"（{home_name}在老人{guide['home_direction']}方），附近没有醒目地标。")

    landmark, rel, rel_text = guide["landmark"], guide["relative"], guide["relative_text"]
    kind = guide["landmark_kind"]
    say = _say_name(best) if best else ""
    noun = "有一个公交站" if kind == "bus" else "有一家"
    shown = say if kind == "bus" else say
    if rel == "behind":
        look = f"您先停一下，慢慢转过身来，您身后{noun}{shown}"
    elif rel == "front":
        look = f"您看正前方，{noun}{shown}"
    elif rel:
        look = f"您先停一下，看看您的{rel_text}，{noun}{shown}"
    else:
        look = f"您先停一下，看看周围，找一找{shown}的{'站牌' if kind == 'bus' else '招牌'}"
    far = _distance_words(guide["landmark_distance_m"]) if landmark else ""

    wx = state.get("weather") or {}
    wx_text = str(wx.get("weather") or "")
    try:
        temp = float(wx.get("temperature"))
    except (TypeError, ValueError):
        temp = None
    harsh = any(w in wx_text for w in ("雨", "雪", "雾", "霾", "沙")) or (temp is not None and (temp <= 2 or temp >= 33))
    cold = temp is not None and temp <= 5
    calm = _strip_walk_words(phrase)
    if mode == "wait":
        if landmark and guide["station"] and guide["landmark_distance_m"] <= STATION_WAIT_M:
            text = (f"{calm} 您先别往远处走了。{look}，{far}，那边有一家店。您慢慢走过去，"
                    f"进店里{'暖和暖和' if cold else '歇一歇'}，家人正赶来接您。您就在店里等着，别再往外走了。")
            guide["strategy"] = f"引导进候选驿站等候（{wx_text or '室外'}{'' if temp is None else f' {temp:.0f}℃'}）"
        elif landmark and guide["landmark_distance_m"] <= 60:
            if kind == "bus":
                spot = f"{say}的候车亭下面{'避一避' if harsh else '等一等'}"
                guide["strategy"] = "公交站候车亭等候"
            elif kind == "bank":
                spot = f"{say}{'的大厅里避一避' if harsh else '门口等一等'}"
                guide["strategy"] = "银行大厅等候" if harsh else "就近银行门口等候"
            else:
                spot = f"{say}{'里面避一避' if harsh else '门口等一等'}"
                guide["strategy"] = "就近店内等候" if harsh else "就近店门口等候"
            helper = "站台上的人" if kind == "bus" else "里面的工作人员"
            text = (f"{calm} 您先别走了，就在旁边{spot}，在这儿等着，别再往前走了。"
                    f"需要帮忙，可以请{helper}帮您给家人打个电话。")
        else:
            text = (f"{calm} 您先别走了，就站在这里等一等，别再往前走了。"
                    f"需要帮忙，可以请身边的人帮您给家人打个电话。")
            guide["strategy"] = "原地等待接回"
    elif landmark:
        tail = "先在那里歇一歇，家人正赶来接您。" if guide["station"] else "走到那里先停下，我再告诉您下一步。"
        text = f"{phrase} {look}，{far}。朝着它慢慢走，{tail}"
        guide["strategy"] = "沿回家路线逐个地标引导" if "路线" in guide["landmark_reason"] else "朝回家方向的地标引导"
    elif guide["leg"]:
        leg = guide["leg"]
        turn = {"behind": "慢慢转过身来", "front": "就朝正前方", "left": "往左手边转过去", "right": "往右手边转过去",
                "front_left": "往左前方", "front_right": "往右前方"}.get(rel, "顺着回家的方向")
        road_words = "沿着这条大路" if leg["road"] else "沿着这条路"
        text = (f"{phrase} 您先停一下，{turn}，{road_words}慢慢往回走，{_leg_words(leg['distance_m'])}，"
                f"到了路口先停下，我再告诉您下一步。")
        guide["strategy"] = f"沿回家路线分段引导（{leg['road'] or '步行路'} {leg['distance_m']} 米到路口）"
    else:
        text = f"{phrase} 您先停在原地，家人马上过来接您。"
        guide["strategy"] = "无合适地标 · 原地等待"
    guide["text"] = text
    guide["elder_call"] = profile.get("call") or ""
    leg_key = f"leg{(guide['leg'] or {}).get('distance_m', 0) // 100}" if guide["leg"] else ""
    guide["speech_key"] = f"{mode}|{landmark or leg_key}|{rel}"
    return guide


# ── 对外：设置 ──────────────────────────────────────────────
WATCH_ARROWS = {"front": "front", "front_right": "front-right", "right": "right", "behind": "back",
                "left": "left", "front_left": "front-left"}
WATCH_LOW_BATTERY = 20


def _default_watch() -> dict:
    """穿戴设备（概念）：网页模拟的高德智能守护手表，不接真实硬件、不新增外部调用。"""
    return {"concept": True, "bound": True, "model": "高德智能守护手表（概念）", "code": "GT-2026-0817",
            "battery": 38, "wearing": True, "signal": "4G", "locate": "GNSS + 基站 + Wi-Fi",
            "lastReport": "", "lastReportTs": 0, "alerts": []}


def _watch_line(guide: dict) -> tuple[str | None, str]:
    """手表屏幕只放一个箭头加一句短话；不说东南西北，不念米数。"""
    rel, rel_text = guide.get("relative") or "", guide.get("relative_text") or ""
    arrow = WATCH_ARROWS.get(rel)
    landmark = guide.get("landmark") or ""
    if landmark:
        if rel == "behind":
            return arrow, f"转过身，到「{landmark}」"
        if rel in ("left", "right"):
            return arrow, f"往{rel_text[:1]}拐，到「{landmark}」"
        if rel_text:
            return arrow, f"往{rel_text}走，到「{landmark}」"
        return arrow, f"去「{landmark}」"
    road = ((guide.get("leg") or {}).get("road") or "")
    if rel == "behind":
        return arrow, (f"转过身，沿{road}走" if road else "慢慢转过身，往回走")
    return arrow or "front", (f"沿{road}往前走" if road else "跟着箭头慢慢走")


def _watch_snapshot(state: dict) -> dict:
    watch = {**_default_watch(), **((state.get("devices") or {}).get("watch") or {})}
    watch["concept"] = True
    if not watch.get("bound"):
        watch["screen"] = None
        return {"watch": watch}
    elder = state.get("elder") or {}
    guide = state.get("guide") or {}
    status = state.get("status") or "safe"
    away = "家人能看到位置"
    if state.get("help"):
        screen = {"level": "help", "arrow": None, "text": "求助已发出，家人马上联系您", "sub": away, "vibrate": "long"}
    elif state.get("found_by") and (state.get("returning") or elder.get("inside", True)):
        distance_m = elder.get("distance_m")
        at_home = distance_m is not None and int(distance_m) <= 30 and (
            not state.get("returning") or bool((state.get("sim") or {}).get("return_complete")))
        if at_home:
            screen = {"level": "home", "arrow": None, "text": "已到家", "sub": "家人在身边", "vibrate": "none"}
        else:
            screen = {"level": "return", "arrow": None, "text": "陪同回家中", "sub": "家人正在陪您回家", "vibrate": "none"}
    elif status == "escalated":
        station = guide.get("landmark") if guide.get("station") else ""
        screen = {"level": "escalated", "arrow": None, "text": "已通知家人，请在原地等",
                  "sub": f"可进「{station}」等候" if station else "请在原地等家人", "vibrate": "long"}
    elif status == "safe" or elder.get("inside", True):
        screen = {"level": "safe", "arrow": None, "text": "在安全区内", "sub": "家人在守护您", "vibrate": "none"}
    else:
        arrow, text = _watch_line(guide)
        screen = {"level": "out", "arrow": arrow, "text": text, "sub": away, "vibrate": "short"}
    watch["screen"] = screen
    return {"watch": watch}


def _watch_report(state: dict, now: float, source: str) -> None:
    """位置上报时刷新手表：最后上报、演示耗电、低电量告警（只记一次）。"""
    watch = (state.get("devices") or {}).get("watch")
    if not watch or not watch.get("bound") or not watch.get("wearing"):
        return
    watch["lastReport"], watch["lastReportTs"] = hms(now), now
    if source == "simulate":
        watch["battery"] = max(5, int(watch.get("battery") or 0) - 1)
    alerts = watch.setdefault("alerts", [])
    if int(watch.get("battery") or 0) < WATCH_LOW_BATTERY and not any(a.get("type") == "low_battery" for a in alerts):
        alert = {"type": "low_battery", "time": hms(now), "text": f"手表电量低于 {WATCH_LOW_BATTERY}%"}
        alerts.append(alert)
        _event(state, "warn", "手表电量低", alert["text"] + "，请提醒老人充电", now)


def device_action(action: str, key: str | None = None, offline: bool = False) -> dict:
    """指挥台「穿戴设备」卡片与表盘 SOS（概念）。"""
    if action == "sos":
        with _state_lock():
            state = load_state()
            if not state:
                return {"ready": False}
            if not ((state.get("devices") or {}).get("watch") or {}).get("bound"):
                raise PermissionError("手表未绑定")
        elder_action("help", key=key, offline=offline)
        with _state_lock():
            state = load_state()
            _event(state, "danger", "手表 SOS 长按求助", "老人在手表上长按 SOS 3 秒，等同「我需要帮助」", clock(state))
            save_state(state)
            return snapshot()
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        watch = state.setdefault("devices", {}).setdefault("watch", _default_watch())
        now = clock(state)
        if action == "bind":
            previous_battery = watch.get("battery")
            watch.clear()
            watch.update(_default_watch())
            if previous_battery is not None:
                watch["battery"] = previous_battery
            _event(state, "info", "手表已绑定", "高德智能守护手表（概念）已绑定，保留当前电量", now)
        elif action == "unbind":
            watch["bound"] = False
            _event(state, "info", "手表已解绑", "改由手机老人端上报位置", now)
        elif action == "unwear":
            watch["wearing"] = False
            if not any(a.get("type") == "off_wrist" for a in watch.get("alerts") or []):
                alert = {"type": "off_wrist", "time": hms(now), "text": "手表已摘下，定位可能中断"}
                watch.setdefault("alerts", []).append(alert)
                _event(state, "warn", "手表已摘下", alert["text"], now)
        elif action == "wear":
            watch["wearing"] = True
            watch["alerts"] = [a for a in watch.get("alerts") or [] if a.get("type") != "off_wrist"]
        save_state(state)
        return snapshot()


def setup(home_location: str, *, key: str | None = None, offline: bool = False,
          home_name: str = "家", radius: int = DEFAULT_RADIUS, phrase: str | None = None,
          home_locked: bool | None = None, profile: dict | None = None, family: dict | None = None,
          anchors: list | None = None, reset_demo: bool = False, initial_demo: bool = False) -> dict:
    with _state_lock():
        old = load_state()
        home = amap.fmt(*amap.point(home_location))
        radius = max(100, min(20000, int(radius or DEFAULT_RADIUS)))
        amap.begin_trace()
        live = bool(key) and not offline
        meta = amap.snapshot_meta() if offline or (live and amap.near_demo(home)) else {}
        home_changed = (old.get("home") or {}).get("location") != home
        state = {
            "version": 2,
            "weatherMode": old.get("weatherMode") or "scene",
            "weatherInfo": old.get("weatherInfo") or {},
            "mode": "mock" if (offline or not key) else "live",
            "home": {"name": home_name or "家", "location": home, "radius": radius,
                     "address": (old.get("home") or {}).get("address", "") if not home_changed else ""},
            "profile": {**DEFAULT_PROFILE, **(old.get("profile") or {}), **(profile or {})},
            "family": {**DEFAULT_FAMILY, **(old.get("family") or {}), **(family or {})},
            "phrase": (phrase or old.get("phrase") or DEFAULT_PHRASE),
            "anchors": anchors if anchors is not None else (old.get("anchors") or []),
            "stations": [] if live and home_changed else (old.get("stations") or []),
            "volunteers": old.get("volunteers") if (old.get("volunteers") and not home_changed) else _make_volunteers(home),
            "home_locked": bool(home_locked) if home_locked is not None else bool(old.get("home_locked")),
            "falcon": old.get("falcon") or {},
            "sim": {} if reset_demo else (old.get("sim") or {}),
            "devices": {"watch": _default_watch()},
            "motion": {},
            "dispatch": {},
        }
        if meta and not (old.get("real_location_mode") and not reset_demo):
            if not state["anchors"] or reset_demo:
                state["anchors"] = meta.get("anchors") or []
            state["stations"] = meta.get("stations") or []
        now = clock(state)
        sim = state["sim"]
        if live and sim.pop("reset_clock", False):
            now = sim["start_ts"]
        for v in state["volunteers"]:
            v.update({"status": "idle", "eta_min": None})
        state.update({
            "status": "safe",
            "elder": {"location": home, "inside": True, "distance_m": 0, "updated": hms(now),
                      "updated_ts": now, "battery": (old.get("elder") or {}).get("battery")},
            "trail": [{"location": home, "time": hms(now), "ts": now}],
            "trail_total": 1, "trail_limit": 120, "trail_truncated": False,
            "outing": None, "guide": {}, "guide_memory": {"visited": [], "current": None},
            "risk": risk.assess(distance_m=0, radius=radius, inside=True, outside_s=0,
                                motion_info={}, now=now, weather=None, battery=None, top_anchor=None),
            "search": {}, "prediction": [], "route_home": None, "candidates": [],
            "events": [], "updated": hms(now),
        })
        if not state["home"]["address"]:
            reg = amap.regeo(None if initial_demo else key, home, offline or initial_demo)
            state["home"]["address"] = reg.get("address", "")
            state["home"]["adcode"] = reg.get("adcode", "")
        elif live and not home_changed:
            state["home"]["adcode"] = (old.get("home") or {}).get("adcode", "")
        fence_ready = False
        if live and not initial_demo and not old.get("real_location_mode"):
            try:
                if _public_state():
                    # 演示访客复用固定的云端只读围栏，不更新另一个会话用的围栏。
                    falcon.ensure_readonly_fence(key, state["falcon"], home, radius)
                else:
                    falcon.ensure_terminal(key, state["falcon"], state["profile"].get("name") or "elder")
                    falcon.ensure_fence(key, state["falcon"], home, radius)
                fence_ready = bool(state["falcon"].get("fence") == {"center": home, "radius": radius})
            except falcon.FalconError as exc:
                state["falcon"].pop("fence", None)
                amap.note("本地模型", "geofence-local", "安全区", f"半径 {radius} 米",
                          fallback=f"{exc}，改用本地距离判定")
        else:
            amap.note("本地模型", "geofence-local", "安全区", f"半径 {radius} 米 · 本地距离判定")
        _event(state, "info", "守护已开启",
               f"安全区半径 {radius} 米{'，猎鹰围栏已同步' if fence_ready else ''}。",
               now, kind="setup")
        state["trace"] = amap.end_trace()
        state["trace_title"] = "初始化守护"
        save_state(state)
        return snapshot()


def update_profile(*, profile: dict | None = None, family: dict | None = None, phrase: str | None = None,
                   anchors: list | None = None, radius: int | None = None) -> dict:
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        if profile:
            state["profile"] = dict(state.get("profile") or DEFAULT_PROFILE, **profile)
        if family:
            state["family"] = dict(state.get("family") or DEFAULT_FAMILY, **family)
        if phrase is not None:
            state["phrase"] = phrase
        radius_changed = False
        if radius is not None:
            home = state.setdefault("home", {})
            new_radius = max(300, min(2000, int(radius)))
            radius_changed = int(home.get("radius") or DEFAULT_RADIUS) != new_radius
            home["radius"] = new_radius
        anchors_changed = anchors is not None
        if anchors is not None:
            clean = []
            for i, a in enumerate(anchors[:6]):
                try:
                    loc = amap.fmt(*amap.point(a.get("location")))
                except (ValueError, TypeError, AttributeError):
                    continue
                clean.append({"id": a.get("id") or f"a{i + 1}", "name": str(a.get("name") or "记忆锚点")[:20],
                              "note": str(a.get("note") or "")[:30], "location": loc,
                              "poi": str(a.get("poi") or "")[:60], "address": str(a.get("address") or "")[:80]})
            state["anchors"] = clean
        if radius_changed or anchors_changed:
            elder = state.get("elder") or {}
            location = elder.get("location")
            if location:
                home_location = (state.get("home") or {}).get("location") or location
                current_radius = int((state.get("home") or {}).get("radius") or DEFAULT_RADIUS)
                distance = amap.dist(home_location, location)
                if radius_changed:
                    elder["inside"] = distance <= current_radius
                    elder["distance_m"] = int(distance)
                    state["elder"] = elder
                    if elder["inside"] and not state.get("help") and state.get("status") in ("out", "escalated"):
                        state["status"] = "safe"
                    elif not elder["inside"] and state.get("status") == "safe":
                        state["status"] = "out"
                state["prediction"] = risk.predict_anchors(location, (state.get("motion") or {}).get("heading"), state.get("anchors") or [])
                if radius_changed:
                    _recompute_weather_state(state, recompute_inside=True)
        save_state(state)
        return snapshot()


# ── 对外：定位上报（核心研判）────────────────────────────────
def _outing_query(outing: dict, name: str, location: str, now: float, fetch):
    """两次查询之间复用结果及来源。演示回退时重新匹配当前点。"""
    queries = outing.setdefault("queries", {})
    last = queries.get(name)
    if last and 0 <= now - last["ts"] < OUTING_REFRESH_S and amap.dist(last["location"], location) < OUTING_REFRESH_M:
        step = last.get("step") or {}
        source = step.get("source", "local")
        amap.note(step.get("provider", "本地模型"), step.get("api", name), step.get("title", name),
                  "沿用最近一次查询", source="cache" if source in ("live", "mcp", "cache") else source,
                  ok=step.get("ok", True), fallback=step.get("fallback", ""))
        return last["value"]
    trace = amap.current_trace()
    start = len(trace.steps) if trace else 0
    value = fetch()
    step = trace.steps[-1] if trace and len(trace.steps) > start else {}
    queries[name] = {"location": location, "ts": now, "value": value, "step": step}
    return value


def _retire_passed_landmark(state: dict, previous: str, location: str) -> None:
    memory = state.get("guide_memory") or {}
    current = memory.get("current") or {}
    target = current.get("location")
    if not target or not previous or previous == location:
        return
    after = amap.dist(location, target)
    along, off = _along_route([amap.point(previous), amap.point(location)], target)
    passed = 0 < along < amap.dist(previous, location) * 0.98 and off < LANDMARK_REACHED_M
    if after < LANDMARK_REACHED_M or passed:
        memory["visited"] = [*memory.get("visited", []), current["name"]][-12:]
        memory["current"] = None
        amap.note("本地模型", "landmark", "地标已到达", f"「{current['name']}」→ 换下一个地标")


def handle_location(location: str, *, key: str | None = None, offline: bool = False,
                    source: str = "elder", accuracy: float | None = None,
                    battery: float | None = None) -> dict:
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        trace = amap.begin_trace()
        live = bool(key) and not offline
        loc = amap.fmt(*amap.point(location))
        now = clock(state)
        sim = state.get("sim") or {}
        if live and source == "simulate" and sim.get("start_ts"):
            now = float(sim["start_ts"]) + int(sim.get("index") or 0) * SIM_STEP_S
        home = state["home"]["location"]
        radius = int(state["home"].get("radius") or DEFAULT_RADIUS)
        distance = amap.dist(home, loc)
        prev_elder = state.get("elder") or {}
        prev_inside = bool(prev_elder.get("inside", True))
        prev_status = state.get("status") or "safe"

        # 1) 围栏判定：只在"接近边界或状态切换"时调猎鹰，平时本地距离判定（配额治理）
        inside = distance <= radius
        near = radius * 0.7 <= distance <= radius * 1.4
        fal = state.setdefault("falcon", {})
        judged_by = "本地距离"
        fence_fallback = ""
        if live and (near or inside != prev_inside):
            remote = None
            if fal.get("gfid") and fal.get("fence") == {"center": home, "radius": radius}:
                try:
                    remote = falcon.fence_status(key, fal, loc)
                except (falcon.FalconError, OSError) as exc:
                    reason = quota.visitor_failure_reason(str(exc)) if quota.is_visitor_failure(str(exc)) else str(exc)
                    fence_fallback = f"{reason}，围栏改用本地距离判定"
            if remote is None:
                fence_fallback = fence_fallback or "猎鹰围栏未就绪、额度耗尽或判定失败，改用本地距离判定"
            else:
                # 录制路线的越界节点由固定半径定义，真实定位以猎鹰判定为准。
                if source == "simulate" and sim.get("recorded_path") and remote != inside:
                    fence_fallback = "猎鹰与固定演示边界结果不同，本步按演示半径判定"
                else:
                    inside = remote
                    judged_by = "猎鹰围栏"
                    state["falcon_verified_at"] = time.time()
        if judged_by == "本地距离":
            amap.note("本地模型", "geofence-local", "围栏判定",
                      f"{'在安全区内' if inside else '已在安全区外'}（距家 {int(distance)} 米 / 半径 {radius} 米）",
                      fallback=fence_fallback)

        # 2) 轨迹
        trail = state.setdefault("trail", [])
        previous_len = len(trail)
        if not trail or trail[-1].get("location") != loc:
            trail.append({"location": loc, "time": hms(now), "ts": now})
        prior_total = int(state.get("trail_total") or previous_len)
        state["trail_total"] = prior_total + max(0, len(trail) - previous_len)
        state["trail_limit"] = 120
        state["trail_truncated"] = state["trail_total"] > state["trail_limit"]
        state["trail"] = trail[-state["trail_limit"]:]
        if battery is not None:
            try:
                prev_elder["battery"] = max(0.0, min(100.0, float(battery)))
            except (TypeError, ValueError):
                pass
        state["elder"] = {"location": loc, "inside": inside, "distance_m": int(distance),
                          "updated": hms(now), "updated_ts": now, "accuracy": accuracy, "source": source,
                          "battery": prev_elder.get("battery"), "judged_by": judged_by}
        _watch_report(state, now, source)

        # 3) 外出管理 + 猎鹰轨迹上报
        outing = state.get("outing")
        upload_track = live and not _public_state() and not (sim.get("recorded_path") and source in ("simulate", "resolve"))
        if not inside and prev_inside:
            outing = {"exit_ts": now, "exit_location": loc, "exit_time": hms(now), "notified": {}}
            state["outing"] = outing
            state["guide_memory"] = {"visited": [], "current": None}
            if upload_track and fal.get("tid"):
                fal.pop("trid", None)
                state.pop("falcon_buffer", None)
                try:
                    falcon.start_trace(key, fal)
                except falcon.FalconError as exc:
                    amap.note("本地模型", "track/local", "记录外出轨迹", fallback=f"{exc}，保留本地轨迹")
        if upload_track and fal.get("trid") and (outing or not inside):
            buf = state.setdefault("falcon_buffer", [])
            buf.append({"location": loc, "ts": time.time(), "accuracy": accuracy})
            if len(buf) >= 4 or inside != prev_inside or prev_status != state.get("status"):
                if falcon.upload(key, fal, buf):
                    state["falcon_buffer"] = []
                else:
                    state["falcon_buffer"] = buf[-50:]
                    amap.note("本地模型", "track/local", "记录外出轨迹",
                              fallback=f"{fal.get('last_upload_error') or '猎鹰轨迹上传未成功'}，保留本地轨迹")

        # 4) 轨迹解析
        m = risk.motion(state["trail"], home, now)
        state["motion"] = m
        trend = m.get("radial_mpm")
        amap.note("本地模型", "motion", "轨迹解析",
                  (f"行进方向 {amap.compass(m['heading'])}（{int(m['heading'])}°）" if m.get("heading") is not None
                   else "方向未知（轨迹不足）")
                  + (f" · 步速 {m['speed_mpm']:.0f} 米/分" if m.get("speed_mpm") else "")
                  + (f" · {'远离' if trend > 5 else '靠近' if trend < -5 else '徘徊'}" if trend is not None else ""))

        if inside:
            # 老人主动求助：要等家属处置（已找到 / 已接回家）才解除，不因定位回到安全区就自动消警
            helping = state.get("help")
            if prev_status in ("out", "escalated") and not prev_inside:
                _event(state, "success", "已回到安全范围",
                       f"老人已回到安全区（{hm(now)}），本次外出 {max(1, round((now - float((outing or {}).get('exit_ts') or now)) / 60))} 分钟。"
                       + ("老人按过「我需要帮助」，请电话确认情况后再解除。" if helping else ""),
                       now, kind="return")
            if not helping and prev_status != "safe":
                for v in state.get("volunteers") or []:
                    if v.get("status") in ("notified", "accepted", "arrived"):
                        v["status"] = "done"
            state["status"] = "escalated" if helping else "safe"
            state["outing"] = None
            state["guide"], state["search"], state["prediction"] = {}, {}, []
            state["route_home"], state["candidates"] = None, []
            state["risk"] = risk.assess(distance_m=distance, radius=radius, inside=True, outside_s=0,
                                        motion_info=m, now=now, weather=None,
                                        battery=state["elder"].get("battery"), top_anchor=None)
            amap.note("本地模型", "WRI-2.0", "走失风险研判", "在安全区内 · 静默守护")
        else:
            outing = state.get("outing") or {"exit_ts": now, "exit_location": loc, "exit_time": hms(now), "notified": {}}
            state["outing"] = outing
            outside_s = max(0.0, now - float(outing.get("exit_ts") or now))

            # 5) 环境：逆地理 + 天气
            replay = source == "simulate" and bool(sim.get("recorded_path"))
            throttle = live and not replay
            if throttle:
                reg = _outing_query(outing, "reverse", loc, now, lambda: amap.regeo(key, loc, offline))
            else:
                reg = amap.regeo(key, loc, offline)
            state["elder"]["address"] = reg.get("address") or ""
            real_trial = bool(state.get("real_location_mode"))
            wx = amap.weather(key, reg.get("adcode") or state["home"].get("adcode") or "",
                             offline or state.get("weatherMode", "scene") == "scene", location=loc,
                             allow_recorded=not real_trial)
            if state.get("weatherMode", "scene") == "live":
                info = dict(state.get("weatherInfo") or {"mode": "live"})
                live = None if offline else amap.live_weather_item(wx, amap.last_trace_entry())
                recorded = {**((amap.snapshot().get("weather") or {}).get("data") or {}),
                            "source": "snapshot", "label": "12-06 17:09 高德天气录制（今日天气暂不可用）"}
                unavailable = {"source": "unavailable", "label": "当前位置实况天气暂不可用"}
                info.update({"used": live or (unavailable if real_trial else recorded), "live": live,
                             "liveAvailable": live is not None,
                             "liveNote": "" if live else (amap.last_trace_entry().get("fallback") or "当前位置实况天气暂不可用")})
                state["weatherInfo"] = info
            state["weather"] = wx

            # 6) 记忆锚点去向
            prediction = risk.predict_anchors(loc, m.get("heading"), state.get("anchors") or [])
            state["prediction"] = prediction
            top = prediction[0] if prediction else None
            if top and top["match"] >= 60:
                amap.note("本地模型", "anchor", "记忆锚点去向",
                          f"可能前往「{top['name']}」· 方向吻合 {top['match']}% · 距 {top['distance_m']} 米")
            elif state.get("anchors"):
                amap.note("本地模型", "anchor", "记忆锚点去向", "暂无明显吻合的锚点")

            # 7) 走失风险指数
            rk = risk.assess(distance_m=distance, radius=radius, inside=False, outside_s=outside_s,
                             motion_info=m, now=now, weather=wx, battery=state["elder"].get("battery"),
                             top_anchor=top)
            state["risk"] = rk
            amap.note("本地模型", "WRI-2.0", "走失风险研判",
                      f"{rk['score']} 分 · {rk['label']}" + (f" · {'；'.join(rk['top_reasons'])}" if rk["top_reasons"] else ""))

            status = "escalated" if (prev_status == "escalated" or rk["escalate"]) else "out"
            state["status"] = status
            mode = "wait" if status == "escalated" else "walk"

            # 8) 回家步行路线（移动超过 80 米才重新规划）
            route = state.get("route_home")
            if not route or amap.dist(route.get("origin", home), loc) > 80:
                parsed = amap.walking(key, loc, home, offline)
                if live and parsed and trace.steps:
                    last = trace.steps[-1]
                    state["route_trace"] = {k: last[k] for k in ("provider", "api", "source", "fallback") if k in last}
                route = dict(parsed, origin=loc) if parsed else None
                state["route_home"] = route
            else:
                prior = state.get("route_trace") or {}
                if live and prior.get("source") == "snapshot":
                    amap.note("离线快照", "direction/walking", "回家步行路线", "沿用上一次录制路线（移动 <80 米）",
                              source="snapshot", fallback=prior.get("fallback", ""))
                else:
                    provider = prior.get("provider", "Web服务") if live else "离线快照"
                    api = prior.get("api", "direction/walking") if live else "direction/walking"
                    amap.note(provider, api, "回家步行路线", "沿用上一次规划（移动 <80 米）", source="cache")

            # 9) 地标候选（高德周边搜 + 社区候选驿站）+ 引导
            #    引导模式：在"回家路线前方 120 米"处搜，候选天然落在回家路上；等待模式：搜老人身边
            def nearby():
                center = _point_along(route["geometry"], 120.0) if mode == "walk" and route and route.get("geometry") else loc
                pois = amap.around(key, center, LANDMARK_KEYWORDS, 450, offline, limit=15, types=LANDMARK_TYPES)
                if not pois and center != loc and not throttle:
                    pois = amap.around(key, loc, LANDMARK_KEYWORDS, 450, offline, limit=15, types=LANDMARK_TYPES)
                return pois

            if throttle:
                pois = _outing_query(outing, "landmarks", loc, now, nearby)
                candidates = []
                for poi in pois:
                    distance_m = int(amap.dist(loc, poi["location"]))
                    if distance_m <= 450:
                        candidates.append(dict(poi, distance_m=distance_m))
                candidates.sort(key=lambda poi: poi["distance_m"])
                _retire_passed_landmark(state, prev_elder.get("location"), loc)
            else:
                candidates = nearby()
            names = {p.get("name") for p in candidates}
            for s in state.get("stations") or []:
                try:
                    d_s = amap.dist(loc, s["location"])
                except (KeyError, ValueError, TypeError):
                    continue
                if s.get("name") not in names and d_s <= 450:
                    candidates.append({"name": s["name"], "location": s["location"], "type": s.get("kind", ""),
                                       "distance_m": int(d_s), "station": True})
            state["candidates"] = candidates[:12]
            guide = build_guide(state, loc, mode, m.get("heading"), route, candidates)
            state["guide"] = guide
            amap.note("本地模型", "guide", "语音引导策略",
                      str(guide.get("strategy") or "")
                      + (f" · 「{guide['landmark']}」在老人{guide['relative_text'] or '附近'}（{guide['landmark_reason']}）"
                         if guide["landmark"] else ""))

            # 10) 搜寻优先区 + 守护者 ETA
            area = risk.search_area(loc, m.get("heading"), m.get("speed_mpm"), 0)
            area["landmarks"] = [p["name"] for p in candidates if risk.in_sector(area, p["location"])][:5]
            state["search"] = area
            for v in state.get("volunteers") or []:
                v["eta_min"] = _volunteer_eta(v["location"], loc)
            amap.note("本地模型", "search", "搜寻优先区", area.get("summary", ""))

            # 11) 事件
            notified = outing.setdefault("notified", {})
            if prev_inside or prev_status == "safe":
                _event(state, "warn", "老人已离开安全区",
                       f"{judged_by}判定越界，距家 {int(distance)} 米，已开始相对方位语音引导。", now, kind="exit")
            if top and top["match"] >= 70 and top["distance_m"] >= 500 and not notified.get("anchor"):
                notified["anchor"] = True
                _event(state, "warn", f"可能正前往「{top['name']}」",
                       f"行进方向与记忆锚点吻合 {top['match']}%，距锚点约 {top['distance_m']} 米。", now, kind="anchor")
            cx = (route or {}).get("complexity") or {}
            risk_unknown = (route or {}).get("risk_unknown")
            route_notice = "route_risk_unknown" if risk_unknown else "route"
            if route and not notified.get(route_notice) and (route.get("risky") or not cx.get("self_return", True)):
                notified[route_notice] = True
                bits = [f"{route.get('distance_m', 0)} 米、{cx.get('turns', 0)} 个转弯（{cx.get('level', '—')}）"]
                if cx.get("arterial_m"):
                    bits.append(f"沿{'、'.join(cx.get('arterial_roads') or [])}等主干道旁步行 {cx['arterial_m']} 米")
                if route.get("risky"):
                    bits.append("需经过" + "、".join(f"{k}{v}处" for k, v in route["risky"].items()))
                if risk_unknown:
                    bits.append("部分或全部风险路段未知")
                title = "回家路线的风险路段待确认" if risk_unknown else "回家路线不适合老人独自走"
                _event(state, "info", title,
                       "高德步行路线：" + "，".join(bits) + "。策略：语音只引导到最近的地标或候选驿站，由家人上门接回。",
                       now, kind="route")
            if status == "escalated" and prev_status != "escalated":
                why = "距家已超过安全半径 2 倍" if rk.get("hard_rule") else f"走失风险指数 {rk['score']} 分"
                _event(state, "danger", "疑似走失 · 请立即介入",
                       f"{why}（{'；'.join(rk['top_reasons'])}）。已让老人原地等待。{guide.get('child_hint', '')}",
                       now, kind="escalate")

        state["updated"] = hms(now)
        if live and source == "simulate" and sim.get("start_ts"):
            sim["clock_offset"] = now - time.time()
        state["trace"] = trace.to_list()
        state["trace_title"] = f"{hms(now)} 定位上报"
        amap.end_trace()
        save_state(state)
        return snapshot()


# ── 对外：处置
def dispatch(ids: list[str] | None = None) -> dict:
    """严格按 10 分钟步行可达派单，并对已找到/返程状态幂等保护。"""
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}

        def result(info: dict, *, persist: bool = True) -> dict:
            state["dispatch"] = info
            if persist:
                save_state(state)
            snap = snapshot()
            snap["dispatch"] = info
            return snap

        if state.get("found_by"):
            return result({
                "requested_at": hms(time.time()), "selected_count": 0,
                "strict_max_eta_min": 10, "nearest_backup": None,
                "blocked": True, "blocked_reason": "found_by",
                "message": "老人已被守护者找到，不再重复派单；当前进入陪同回家流程。",
            })
        if state.get("returning"):
            return result({
                "requested_at": hms(time.time()), "selected_count": 0,
                "strict_max_eta_min": 10, "nearest_backup": None,
                "blocked": True, "blocked_reason": "returning",
                "message": "老人正在陪同回家，不再重复派单。",
            })
        if state.get("station_status") == "elder_inside":
            return result({
                "requested_at": hms(time.time()), "selected_count": 0,
                "strict_max_eta_min": 10, "nearest_backup": None,
                "blocked": True, "blocked_reason": "station_settled",
                "message": "老人已在候选驿站安置，不再重复派单。",
            })

        elder_loc = (state.get("elder") or {}).get("location")
        pool = [v for v in state.get("volunteers") or []
                if v.get("status") in ("idle", "done", "declined", None)]
        if ids:
            pool = [v for v in pool if v.get("id") in ids]

        candidates: list[tuple[dict, int | None]] = []
        eligible: list[tuple[dict, int]] = []
        excluded: list[tuple[dict, str]] = []
        for volunteer in pool:
            try:
                eta = _volunteer_eta(volunteer["location"], elder_loc) if elder_loc else None
            except (KeyError, ValueError, TypeError):
                eta = None
            candidates.append((volunteer, eta))
            if eta is None:
                excluded.append((volunteer, "当前位置未知，无法确认 10 分钟可达，未通知"))
            elif eta > 10:
                excluded.append((volunteer, f"步行约 {eta} 分钟，超出 10 分钟可达范围，未通知"))
            else:
                eligible.append((volunteer, eta))

        eligible.sort(key=lambda item: (
            0 if any(role in str(item[0].get("role") or "")
                     for role in ("网格", "物业", "保安", "驿站")) else 1,
            item[1],
        ))
        selected = eligible[:3]
        nearest_backup = min(
            (item for item in candidates if item[1] is not None),
            key=lambda item: item[1], default=None,
        )
        if selected:
            dispatch_message = f"已通知 {len(selected)} 位 10 分钟内可达的守护者。"
        elif not pool:
            dispatch_message = "没有可再次派单的空闲守护者；请联系已接单人员或家属，必要时拨打 110。"
        elif not elder_loc:
            dispatch_message = "当前位置未知，无法确认 10 分钟内可达守护者；请立即联系家属或拨打 110。"
        elif nearest_backup:
            dispatch_message = (
                f"暂无 10 分钟内可达的守护者；最近备选约 {nearest_backup[1]} 分钟，非及时响应。"
                "请立即联系家属或拨打 110。"
            )
        else:
            dispatch_message = "暂无可核验位置的守护者；请立即联系家属或拨打 110。"

        expires_at = time.time() + HELPER_TOKEN_TTL
        for volunteer, eta in selected:
            volunteer["status"] = "notified"
            volunteer["notified_at"] = time.time()
            volunteer["eta_min"] = eta
            volunteer["helper_token"] = secrets.token_urlsafe(24)
            volunteer["helper_expires_at"] = expires_at

        stations = state.get("stations") or []
        if stations:
            landmark = str((state.get("guide") or {}).get("landmark") or "")
            target = next((s for s in stations if s.get("name") == landmark), None)
            if target is None:
                target = min(stations, key=lambda s: amap.dist(s["location"], elder_loc)) \
                    if elder_loc else stations[0]
            state["station_helper_target"] = dict(target)
            state["station_helper_token"] = secrets.token_urlsafe(24)
            state["station_helper_expires_at"] = expires_at
            state["station_status"] = "waiting"

        names = "、".join(f"{v.get('role', '守护者')}{v.get('name', '未知')}" for v, _ in selected) \
            or "无符合条件人员"
        excluded_text = "；".join(
            f"{v.get('role', '守护者')}{v.get('name', '未知')}：{reason}"
            for v, reason in excluded
        )
        event_text = (
            f"{names}；先按步行 10 分钟可达过滤，再优先通知可达的在岗人员。"
            + (f"未通知：{excluded_text}。" if excluded_text else "")
            + f"处置提示：{dispatch_message}"
        )
        _event(
            state, "info", f"已向 {len(selected)} 位守护者派单" if selected else "派单未发出",
            event_text, kind="dispatch",
        )
        info = {
            "requested_at": hms(time.time()), "selected_count": len(selected),
            "strict_max_eta_min": 10,
            "nearest_backup": ({"name": nearest_backup[0].get("name"),
                                "role": nearest_backup[0].get("role"),
                                "eta_min": nearest_backup[1]} if nearest_backup and not selected else None),
            "blocked": False, "blocked_reason": "", "message": dispatch_message,
        }
        return result(info)

def helper_view(token: str) -> dict:
    with _state_lock():
        state = load_state()
        if not state or not token:
            return {"ready": False}
        now = time.time()
        for volunteer in state.get("volunteers") or []:
            if secrets.compare_digest(str(volunteer.get("helper_token") or ""), token):
                if float(volunteer.get("helper_expires_at") or 0) <= now:
                    return {"ready": False, "error": "此接应链接已过期"}
                elder = state.get("elder") or {}
                profile = state.get("profile") or {}
                return {"ready": True, "kind": "guardian", "name": volunteer.get("name"),
                        "role": volunteer.get("role"), "status": volunteer.get("status"),
                        "eta_min": volunteer.get("eta_min"), "elder_name": profile.get("name"),
                        "expires_at": volunteer.get("helper_expires_at")}
        if secrets.compare_digest(str(state.get("station_helper_token") or ""), token):
            if float(state.get("station_helper_expires_at") or 0) <= now:
                return {"ready": False, "error": "此驿站链接已过期"}
            station = state.get("station_helper_target") or {}
            elder = state.get("elder") or {}
            return {"ready": True, "kind": "station", "station_name": station.get("name"),
                    "elder_name": (state.get("profile") or {}).get("name"),
                    "status": state.get("station_status", "waiting"),
                    "expires_at": state.get("station_helper_expires_at")}
        return {"ready": False}


def helper_action(token: str, action: str) -> dict:
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        view = helper_view(token)
        if not view.get("ready"):
            return view
        now = time.time()
        if view["kind"] == "guardian":
            volunteer = next(v for v in state.get("volunteers") or []
                             if secrets.compare_digest(str(v.get("helper_token") or ""), token))
            transitions = {"on_way": ("accepted", "守护者已在路上"),
                           "arrived": ("arrived", "守护者已到场"),
                           "unavailable": ("declined", "守护者暂时无法接应")}
            if action not in transitions:
                return {"ready": False, "error": "不支持的操作"}
            status, title = transitions[action]
            volunteer["status"] = status
            volunteer[f"{status}_at"] = now
            _event(state, "info", title, f"{volunteer.get('role')}「{volunteer.get('name')}」更新接应状态。", kind="dispatch")
        elif action == "checked_in":
            state["station_status"] = "elder_inside"
            state["help"] = None
            _event(state, "success", "老人已进店", f"{view.get('station_name') or '候选驿站'}标记老人已进店，等待家属接回。", kind="station")
        else:
            return {"ready": False, "error": "不支持的操作"}
        save_state(state)
        return helper_view(token)


def save_card_photo(data_url: str | None) -> dict:
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        if data_url:
            match = re.fullmatch(r"data:image/jpeg;base64,([A-Za-z0-9+/]+={0,2})", data_url)
            if not match:
                raise ValueError("照片必须是 JPEG 图片")
            try:
                raw = base64.b64decode(match.group(1), validate=True)
            except (binascii.Error, ValueError) as exc:
                raise ValueError("照片数据无效") from exc
            if not raw.startswith(b"\xff\xd8\xff") or len(raw) > 240_000:
                raise ValueError("照片无效或超过 240 KB，请重新选择")
            state.setdefault("profile", dict(DEFAULT_PROFILE))["photo"] = data_url
        else:
            (state.get("profile") or {}).pop("photo", None)
        save_state(state)
        return {"ready": True, "has_photo": bool(data_url)}


def publish_card() -> dict:
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        if state.get("status") not in ("out", "escalated"):
            return {"ready": False, "error": "只有外出或疑似走失时可以生成协查链接"}
        token = secrets.token_urlsafe(24)
        expires = time.time() + CARD_SHARE_TTL
        state["card_share"] = {"token": token, "expires_at": expires, "revoked": False}
        _event(state, "info", "协查卡分享链接已生成", "链接有效 24 小时；找到老人后请撤回并通知已转发的人停止传播。", kind="card")
        save_state(state)
        return {"ready": True, "token": token, "expires_at": expires, "expires_in": CARD_SHARE_TTL}


def revoke_card(token: str | None = None) -> dict:
    with _state_lock():
        state = load_state()
        share = state.get("card_share") or {}
        if not share or (token and not secrets.compare_digest(str(share.get("token") or ""), token)):
            return {"ready": False, "error": "没有可撤回的分享链接"}
        share["revoked"] = True
        _event(state, "warn", "协查卡链接已撤回", "系统分享链接已失效；已下载或打印的副本无法远程删除，请联系接收者停止传播。", kind="card")
        save_state(state)
        return {"ready": True, "revoked": True}


def resolve(how: str, key: str | None = None, offline: bool = False) -> dict:
    """found：守护者已找到老人；home：已接回家。"""
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        if how == "found":
            accepted = [v for v in state.get("volunteers") or [] if v.get("status") == "accepted"]
            # 先到的是步行时间最短的那位
            helper = min(accepted, key=lambda v: v.get("eta_min") if v.get("eta_min") is not None else 999) if accepted else None
            if helper:
                helper["status"] = "arrived"
            who = f"{helper['role']}「{helper['name']}」" if helper else "家属"
            state["found_by"] = who
            sim = state.get("sim") or {}
            if sim.get("path"):
                sim["progress_index"] = int(sim.get("index") or 0)
                sim["return_start_index"] = int(sim.get("index") or 0)
            if helper and sim.get("active") and helper.get("eta_min"):
                # 演示时钟：守护者按步行 ETA 赶到老人身边
                sim["clock_offset"] = float(sim.get("clock_offset") or 0) + 60 * float(helper["eta_min"])
            _event(state, "success", "已找到老人", f"{who}已在老人身边陪同，等待接回。", kind="found")
            state["help"] = None          # 有人陪着了，求助算已响应
            save_state(state)
            return snapshot()
    if how == "home":
        with _state_lock():
            state = load_state()
            if not state:
                return {"ready": False}
            for field in ("station_status", "station_helper_token", "station_helper_expires_at", "station_helper_target"):
                state.pop(field, None)
            at_home = bool((state.get("elder") or {}).get("inside", True))
            sim = state.setdefault("sim", {})
            path = sim.get("path") or []
            # Confirm an intentional return only after the elder has been located or moved outside.
            return_confirmed = bool(path and (state.get("found_by") or state.get("returning") or not at_home))
            if sim.get("active") and not at_home:
                sim["clock_offset"] = float(sim.get("clock_offset") or 0) + 540   # Keep the demo clock aligned with the return transition (9 simulated minutes).
            state.pop("returning", None)
            if return_confirmed:
                sim["return_confirmed"] = True
                sim["return_complete"] = True
                sim["progress_index"] = len(path)
            sim.pop("return_index", None)
            if state.get("help"):
                state["help"] = None
                if at_home:   # 在家附近求助：家属电话确认后解除（不算一次外出）
                    _event(state, "success", "求助已处理", "家属已确认老人在家附近、情况平稳，解除求助。", kind="return")
            save_state(state)
        return handle_location(state["home"]["location"], key=key, offline=offline, source="resolve")
    return snapshot()


def elder_action(action: str, key: str | None = None, offline: bool = False) -> dict:
    """老人端按钮：help = 主动求助（立即升级；家属处置前不会因定位回到安全区而自动解除）；home = 我到家了。"""
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        if action == "help":
            now = clock(state)
            elder = state.get("elder") or {}
            prev = state.get("help") or {}
            if prev and now - float(prev.get("ts") or 0) < HELP_REPEAT_S:
                return snapshot()                      # 连按只算一次，不刷屏
            inside = bool(elder.get("inside", True))
            state["help"] = {"ts": now, "time": hms(now), "first_time": prev.get("first_time") or hms(now),
                             "count": int(prev.get("count") or 0) + 1, "inside": inside,
                             "location": elder.get("location")}
            where = ("定位在家附近（安全区内），可能是身体不适或心里害怕" if inside
                     else f"最后位置：{elder.get('address') or '见地图'}")
            event = _event(state, "danger", "老人再次求助" if prev else "老人主动求助",
                           f"老人在手机上按下了「我需要帮助」，{where}。请立即给老人打电话。", now, kind="help")
            state["help"]["event_id"] = event["id"]
            if state.get("status") != "escalated":
                state["status"] = "escalated"
                # 在外面：切到等待模式（就近进店 / 原地等）；在家附近：不给走路指令，等家属电话
                elder_loc = elder.get("location")
                if elder_loc and not inside:
                    try:
                        state["guide"] = build_guide(state, elder_loc, "wait", None, state.get("route_home"),
                                                     state.get("candidates") or [])
                    except (ValueError, TypeError, KeyError):
                        pass
            save_state(state)
            return snapshot()
        if action == "home":
            inside = bool((state.get("elder") or {}).get("inside", True))
            _event(state, "success" if inside else "warn", "老人点了「我到家了」",
                   "定位也在安全区内。" if inside else "但定位显示仍在安全区外，请电话确认。", kind="elder")
            save_state(state)
            return snapshot()
    return snapshot()


def ack_event(event_id: str) -> dict:
    with _state_lock():
        state = load_state()
        help_request = state.get("help") or {}
        for event in state.get("events", []):
            if event_id in ("all", str(event.get("id"))):
                event["ack"] = True
                if event.get("kind") == "help" and event["id"] == help_request.get("event_id"):
                    help_request["ack"] = True
        save_state(state)
        return snapshot()


# ── 一键演示（黄昏出门 → 越界 → 引导 → 去向预测 → 疑似走失 → 寻回）──
def _demo_path(state: dict, key: str | None, offline: bool) -> list[str]:
    meta = amap.snapshot_meta()
    home = state["home"]["location"]
    if meta.get("sim_path") and amap.near_demo(home):
        if key and not offline:
            amap.note("离线快照", "demo/sim_path", "一键演示路线", "使用 12-06 录制的演示路线", source="snapshot")
        return list(meta["sim_path"])
    anchors = state.get("anchors") or []
    if anchors and key and not offline:
        route = amap.walking(key, home, anchors[0]["location"], False)
        if route and len(route.get("geometry") or []) >= 2:
            return _resample(route["geometry"], SIM_STEP_M)[1:]
    h_lon, h_lat = amap.point(home)
    radius = int(state["home"].get("radius") or DEFAULT_RADIUS)
    steps = int(max(10, min(28, radius * 2.3 / SIM_STEP_M)))
    out = []
    for i in range(1, steps + 1):
        lon, lat = amap.offset(h_lon, h_lat, 112 + 6 * math.sin(i / 3.0), SIM_STEP_M * i)
        out.append(amap.fmt(lon, lat))
    return out


def _resample(geometry: list, step_m: float) -> list[str]:
    out = [amap.fmt(*geometry[0])]
    carry = 0.0
    for (x1, y1), (x2, y2) in zip(geometry[:-1], geometry[1:]):
        seg = amap.haversine(x1, y1, x2, y2)
        pos = step_m - carry
        while pos <= seg and seg > 0:
            t = pos / seg
            out.append(amap.fmt(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t))
            pos += step_m
        carry = (carry + seg) % step_m
    return out


def _return_step(state: dict, direction: int = -1) -> dict:
    """已找到之后的陪同返程：守护者陪老人沿来路一段段往家走（演示时钟继续向前，不瞬移回家）。
    每调用一次往回走 RETURN_STEP_POINTS 个录制点，最后一步到家；之后由「已接回家」收尾。"""
    sim = state.setdefault("sim", {})
    path = sim.get("path") or []
    if not state.get("found_by") or not path:
        return snapshot()
    ri = int(sim.get("return_index") if sim.get("return_index") is not None else sim.get("index") or 0)
    sim.setdefault("return_start_index", min(len(path), int(sim.get("index") or ri)))
    start_index = max(0, min(len(path), int(sim.get("return_start_index") or 0)))
    if (direction < 0 and ri <= 0) or (direction > 0 and ri >= start_index):
        return snapshot()
    home = state["home"]["location"]
    elder = state.get("elder") or {}
    nxt = max(0, ri - RETURN_STEP_POINTS) if direction < 0 else min(start_index, ri + RETURN_STEP_POINTS)
    loc = home if nxt == 0 else path[nxt - 1]
    cur = elder.get("location") or loc
    moved = amap.dist(cur, loc)
    sim["return_index"] = nxt
    sim["return_complete"] = nxt == 0
    sim["return_confirmed"] = False
    start_index = max(1, start_index)
    total = len(path)
    path_index = int(sim.get("index") or 0)
    progress = path_index + (start_index - nxt) * max(0, total - path_index) // start_index
    sim["progress_index"] = min(max(0, total - 1), max(0, progress))
    sim["clock_offset"] = float(sim.get("clock_offset") or 0) + moved / ACCOMPANY_MPM * 60
    now = clock(state)
    radius = int(state["home"].get("radius") or DEFAULT_RADIUS)
    distance = amap.dist(home, loc)
    inside = distance <= radius
    was_inside = bool(elder.get("inside", False))
    first = not state.get("returning")
    state["returning"] = True
    who = state.get("found_by") or "家属"
    name = who.split("「")[-1].rstrip("」") if "「" in who else who
    trail = state.setdefault("trail", [])
    trail.append({"location": loc, "time": hms(now), "ts": now})
    state["trail_total"] = int(state.get("trail_total") or len(trail) - 1) + 1
    state["trail_limit"] = 120
    state["trail_truncated"] = state["trail_total"] > state["trail_limit"]
    state["trail"] = trail[-state["trail_limit"]:]
    elder.update({"location": loc, "inside": inside, "distance_m": int(distance), "updated": hms(now),
                  "updated_ts": now, "source": "return", "judged_by": "本地距离"})
    state["elder"] = elder
    left_min = max(1, round(distance / ACCOMPANY_MPM)) if distance > 30 else 0
    phrase = state.get("phrase") or "别着急，慢慢走。"
    state["guide"] = {
        "mode": "return", "landmark": "", "speech_key": "return",
        "text": f"{phrase} {name}会陪着您慢慢往家走，您跟着走就好，不着急。",
        "strategy": f"陪同返程 · 距家 {int(distance)} 米" + (f" · 步行约 {left_min} 分钟" if left_min else " · 已到家门口"),
        "child_hint": f"{who}正陪老人沿来路回家，距家约 {int(distance)} 米。",
    }
    if first:
        _event(state, "info", "陪同返程",
               f"{who}陪老人沿来路往家走，距家约 {int(distance)} 米，步行约 {max(1, left_min)} 分钟。", now, kind="return")
    if inside and not was_inside:
        _event(state, "success", "已回到安全范围", f"老人已回到安全区（{hm(now)}），{who}陪同中。", now, kind="return")
    trace = amap.begin_trace()
    amap.note("本地模型", "return", "陪同返程", state["guide"]["strategy"])
    state["trace"] = trace.to_list()
    amap.end_trace()
    state["trace_title"] = f"{hms(now)} 陪同返程"
    state["updated"] = hms(now)
    save_state(state)
    return snapshot()


def simulate(action: str, key: str | None = None, offline: bool = False) -> dict:
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        sim = state.setdefault("sim", {})
        home = state["home"]["location"]
        if action == "reset" or not sim.get("path"):
            now_bj = datetime.fromtimestamp(time.time(), BJ)
            target = datetime(now_bj.year, now_bj.month, now_bj.day, DEMO_START[0], DEMO_START[1], tzinfo=BJ).timestamp()
            live = bool(key) and not offline
            path_trace = amap.begin_trace() if live else None
            try:
                path = _demo_path(state, key, offline)
            finally:
                if live:
                    amap.end_trace()
            state["sim"] = {"active": True, "path": path, "index": 0, "progress_index": 0,
                            "start_ts": target, "clock_offset": target - time.time()}
            if live:
                state["sim"]["recorded_path"] = bool(amap.near_demo(home) and amap.snapshot_meta().get("sim_path"))
                state["sim"]["reset_clock"] = True
                state["falcon"] = dict(state.get("falcon") or {})
                state["falcon"].pop("trid", None)
            save_state(state)
            setup(home, key=key, offline=offline, home_name=state["home"].get("name", "家"),
                  radius=int(state["home"].get("radius") or DEFAULT_RADIUS), phrase=state.get("phrase"),
                  home_locked=state.get("home_locked"), anchors=state.get("anchors"))
            state = load_state()
            state["elder"]["battery"] = DEMO_BATTERY
            state["found_by"] = ""
            state.pop("returning", None)
            now = target if live else clock(state)
            if live:
                state["sim"]["clock_offset"] = target - time.time()
                state["trace"] = [*path_trace.to_list(), *state["trace"]]
            _event(state, "info", "演示场景：黄昏独自出门",
                   f"{hm(now)}，{(state.get('profile') or {}).get('name', '老人')}独自出门散步。", now, kind="demo")
            save_state(state)
            return snapshot()
        if action == "return":
            return _return_step(state)
        # 「已找到」后的下一步/上一步仍属于陪同返程，不能清掉 found_by 再回到去程。
        # 已确认接回家（return_confirmed）后才恢复普通演示步进，避免状态被重新打开。
        if state.get("found_by") and not sim.get("return_confirmed") and action in ("step", "back"):
            return _return_step(state, -1 if action == "step" else 1)
        path = sim.get("path") or []
        index = int(sim.get("index") or 0)
        # Forward/backward demo steps clear the resolved state before replaying the outing.
        if action in ("step", "back"):
            state.pop("returning", None)
            state["found_by"] = ""
            sim["return_confirmed"] = False
            sim["return_complete"] = False
            sim.pop("return_index", None)
        if action == "back":
            index = max(0, index - 1)
        else:
            if index >= len(path):
                save_state(state)
                return snapshot()
            index += 1
        elder = state.get("elder") or {}
        if elder.get("battery") is not None:
            elder["battery"] = max(5.0, float(DEMO_BATTERY) - index)
        # 每一步的演示时间固定为「出门时刻 + 步数 × 90 秒」：讲解停顿多久都不影响风险指数，前进/后退结果一致
        if sim.get("start_ts"):
            sim["clock_offset"] = float(sim["start_ts"]) + index * SIM_STEP_S - time.time()
        else:
            sim["clock_offset"] = float(sim.get("clock_offset") or 0) + (SIM_STEP_S if action != "back" else -SIM_STEP_S)
        sim["index"] = index
        sim["progress_index"] = index
        sim["active"] = True
        battery = (state.get("elder") or {}).get("battery")
        save_state(state)
        location = home if index == 0 else path[min(index, len(path)) - 1]
        result = handle_location(location, key=key, offline=offline, source="simulate", battery=battery)
        if key and not offline and sim.get("start_ts"):
            # 研判可能等待上游响应，响应时仍展示本步的剧本时间。
            ts = float(sim["start_ts"]) + index * SIM_STEP_S
            result.update(clock=hms(ts), clock_ts=ts)
        return result


# ── 对外：查询 ──────────────────────────────────────────────
def _refresh_search_area_age(state: dict, now: float | None = None) -> bool:
    """Refresh search geometry and risk while a location report is silent.

    This is a local clock tick only: it never performs an external request.
    """
    status = state.get("status") or "safe"
    if status not in ("out", "escalated"):
        return False
    elder = state.get("elder") or {}
    previous = state.get("search") or {}
    location = elder.get("location") or previous.get("center")
    last_report_ts = elder.get("updated_ts")
    if not location or not previous or last_report_ts is None:
        return False
    try:
        now = clock(state) if now is None else float(now)
        disconnected_s = max(0.0, now - float(last_report_ts))
    except (TypeError, ValueError):
        return False

    try:
        response_min = max(1.0, float(previous.get("minutes") or 10.0)
                           - float(previous.get("disconnected_min") or 0.0))
    except (TypeError, ValueError):
        response_min = 10.0
    area = risk.search_area(location, previous.get("heading"), previous.get("speed_mpm"),
                            disconnected_s, response_min=response_min)
    if not area:
        return False
    candidates = state.get("candidates") or []
    area["landmarks"] = [p.get("name") for p in candidates
                          if p.get("location") and risk.in_sector(area, p["location"])][:5]
    area["disconnected_s"] = round(disconnected_s, 1)
    area["disconnected_min"] = round(disconnected_s / 60.0, 1)
    changed = any(previous.get(key) != area.get(key) for key in
                  ("center", "heading", "half_angle", "r_core", "r_outer", "minutes",
                   "polygon", "summary", "landmarks", "disconnected_s", "disconnected_min"))
    if changed:
        state["search"] = area

    # WRI used to freeze at the last report. Recompute from the same local clock
    # so the command center and the search sector tell one consistent story.
    home = (state.get("home") or {}).get("location") or location
    radius = int((state.get("home") or {}).get("radius") or DEFAULT_RADIUS)
    distance = amap.dist(home, location)
    inside = bool(elder.get("inside", distance <= radius))
    outing = state.get("outing") or {}
    outside_s = max(0.0, now - float(outing.get("exit_ts") or now)) if not inside else 0.0
    motion_info = state.get("motion") or risk.motion(state.get("trail") or [], home, now)
    state["motion"] = motion_info
    prediction = risk.predict_anchors(location, motion_info.get("heading"), state.get("anchors") or [])
    state["prediction"] = prediction
    top = prediction[0] if prediction else None
    updated_risk = risk.assess(distance_m=distance, radius=radius, inside=inside, outside_s=outside_s,
                               motion_info=motion_info, now=now, weather=state.get("weather") or {},
                               battery=elder.get("battery"), top_anchor=top)
    if state.get("risk") != updated_risk:
        state["risk"] = updated_risk
        changed = True
    if not inside and not state.get("found_by") and status == "out" and updated_risk.get("escalate"):
        state["status"] = "escalated"
        state["guide"] = build_guide(state, location, "wait", motion_info.get("heading"),
                                      state.get("route_home"), state.get("candidates") or [])
        _event(state, "danger", "失联期间风险升级",
               f"连续 {max(1, round(disconnected_s / 60.0))} 分钟未收到定位，WRI {updated_risk.get('score', 0)} 分，已转入原地等候与搜寻优先区。",
               now, kind="escalate")
        changed = True
    return changed

def _weather_info(state: dict) -> dict:
    """场景天气说明：默认（scene）展示 12-06 录制天气，不触发任何外部调用。"""
    info = dict(state.get("weatherInfo") or {})
    if state.get("real_location_mode"):
        used = info.get("used") or state.get("weather") or {}
        if used.get("source") == "snapshot":
            used = {}
        if not used:
            used = {"source": "unavailable", "label": "当前位置实况天气尚不可用"}
        live = info.get("live")
        return {"mode": "live", "used": used, "live": live,
                "liveAvailable": info.get("liveAvailable", True) if live else False,
                "liveNote": info.get("liveNote") or "首次位置上报后获取当前位置天气"}
    if info.get("used"):
        return info
    offline = (state.get("mode") or "mock") == "mock"
    recorded = (amap.snapshot().get("weather") or {}).get("data") or {}
    return {"mode": "scene", "used": {**recorded, "source": "snapshot", "label": "12-06 17:09 高德天气录制"},
            "live": None, "liveAvailable": not offline,
            "liveNote": "离线回放模式只有 12-06 录制天气" if offline else "点「今日天气」查询高德实时天气"}


def _recompute_weather_state(state: dict, *, recompute_inside: bool = False) -> None:
    """天气切换后立即重算当前点的风险与引导，不重复调用外部地图能力。"""
    elder = state.get("elder") or {}
    location = elder.get("location")
    if not location:
        return
    home = (state.get("home") or {}).get("location") or location
    radius = int((state.get("home") or {}).get("radius") or DEFAULT_RADIUS)
    now = clock(state)
    distance = amap.dist(home, location)
    inside = distance <= radius if recompute_inside else bool(elder.get("inside", distance <= radius))
    if recompute_inside:
        elder["inside"] = inside
        elder["distance_m"] = int(distance)
        state["elder"] = elder
    motion_info = risk.motion(state.get("trail") or [], home, now)
    motion_info = dict(motion_info or {})
    motion_info.setdefault("heading", None)
    motion_info.setdefault("speed_mpm", 0)
    motion_info.setdefault("trend_mpm", 0)
    motion_info.setdefault("still_s", 0)
    state["motion"] = motion_info
    outing = state.get("outing") or {}
    outside_s = max(0.0, now - float(outing.get("exit_ts") or now)) if not inside else 0
    prediction = risk.predict_anchors(location, motion_info.get("heading"), state.get("anchors") or [])
    state["prediction"] = prediction
    top = prediction[0] if prediction else None
    state["risk"] = risk.assess(
        distance_m=distance, radius=radius, inside=inside, outside_s=outside_s,
        motion_info=motion_info, now=now,
        weather=None if inside else (state.get("weather") or {}),
        battery=elder.get("battery"), top_anchor=top,
    )
    if inside and not state.get("found_by"):
        if state.get("help"):
            state["status"] = "escalated"
        else:
            if state.get("status") in ("out", "escalated"):
                state["status"] = "safe"
            state["guide"] = {"mode": "safe", "text": state.get("phrase") or "\u60a8\u5728\u5b89\u5168\u8303\u56f4\u5185\uff0c\u5bb6\u4eba\u4f1a\u7ee7\u7eed\u5b88\u62a4\u3002"}
    elif not inside and not state.get("found_by"):
        if state.get("outing") is not None and not (state.get("outing") or {}).get("exit_ts"):
            state["outing"]["exit_ts"] = now
        if state.get("help"):
            state["status"] = "escalated"
        elif state.get("status") == "safe":
            state["status"] = "out"
        elif state.get("status") != "escalated" and state["risk"].get("escalate"):
            state["status"] = "escalated"
        mode = "wait" if state.get("status") == "escalated" else "walk"
        state["guide"] = build_guide(state, location, mode, motion_info.get("heading"),
                                      state.get("route_home"), state.get("candidates") or [])


def set_weather_mode(mode: str, info: dict, used: dict | None = None) -> dict:
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        state["weatherMode"] = mode
        state["weatherInfo"] = info
        if used is not None:
            state["weather"] = used
        _recompute_weather_state(state)
        save_state(state)
        return snapshot()


def snapshot() -> dict:
    with _state_lock():
        state = load_state()
        if not state:
            return {"ready": False}
        changed = _tick_dispatch(state)
        now = clock(state)
        changed = _refresh_search_area_age(state, now) or changed
        if changed:
            save_state(state)
        sim = state.get("sim") or {}
        profile = dict(state.get("profile") or DEFAULT_PROFILE)
        profile.pop("photo", None)
        outing_view = None
        if state.get("outing"):
            outing_view = {k: v for k, v in state["outing"].items() if k != "queries"}
            outside_s = max(0.0, now - float((state["outing"] or {}).get("exit_ts") or now))
            outing_view["outside_s"] = round(outside_s, 1)
            outing_view["outside_min"] = round(outside_s / 60.0, 1)
        return {
            "ready": True,
            "version": state.get("version", 1),
            "mode": state.get("mode") or "mock",
            "status": state.get("status") or "safe",
            "clock": hms(now),
            "clock_ts": now,
            "home": state.get("home") or {},
            "elder": state.get("elder") or {},
            "profile": profile,
            "family": state.get("family") or DEFAULT_FAMILY,
            "phrase": state.get("phrase") or DEFAULT_PHRASE,
            "anchors": state.get("anchors") or [],
            "stations": state.get("stations") or [],
            "station_status": state.get("station_status") or "",
            "station_helper_target": state.get("station_helper_target") or {},
            "station_helper_url": f"/station?token={state['station_helper_token']}"
            if state.get("station_helper_token") else "",
            "volunteers": [
                {**{k: value for k, value in v.items() if k not in ("helper_token", "helper_expires_at")},
                 "helper_url": f"/helper?token={v['helper_token']}" if v.get("helper_token") else ""}
                for v in state.get("volunteers") or []
            ],
            "guide": state.get("guide") or {},
            "risk": state.get("risk") or {},
            "motion": state.get("motion") or {},
            "search": (state.get("search") or {}) if state.get("status") in ("out", "escalated") else {},
            "last_report_ts": (state.get("elder") or {}).get("updated_ts"),
            "last_report_age_s": (max(0.0, now - float((state.get("elder") or {}).get("updated_ts") or now))
                                  if state.get("status") in ("out", "escalated") else 0.0),
            "prediction": state.get("prediction") or [],
            "route_home": state.get("route_home"),
            "candidates": state.get("candidates") or [],
            "weather": state.get("weather") or {},
            "weatherMode": state.get("weatherMode") or "scene",
            "weatherInfo": _weather_info(state),
            "outing": outing_view,
            "found_by": state.get("found_by") or "",
            "dispatch": state.get("dispatch") or {},
            "returning": bool(state.get("returning")),
            "help": state.get("help") or None,
            "events": state.get("events") or [],
            "devices": _watch_snapshot(state),
            "trail": state.get("trail") or [],
            "trailMeta": {"truncated": bool(state.get("trail_truncated")),
                          "total": int(state.get("trail_total") or len(state.get("trail") or [])),
                          "visible_count": len(state.get("trail") or []),
                          "limit": int(state.get("trail_limit") or 120)},
            "trace": state.get("trace") or [],
            "trace_title": state.get("trace_title") or "",
            "home_locked": bool(state.get("home_locked")),
            "real_location_mode": bool(state.get("real_location_mode")),
            "service_degraded": bool(state.get("service_degraded")),
            "falcon": {k: (state.get("falcon") or {}).get(k) for k in ("sid", "tid", "trid", "gfid")},
            "falcon_verified_at": state.get("falcon_verified_at"),
            "sim": {"active": bool(sim.get("active")), "index": int(sim.get("index") or 0),
                    "progress_index": int(sim.get("progress_index", sim.get("index") or 0)),
                    "progress_done": bool(sim.get("return_confirmed")),
                    "total": len(sim.get("path") or []),
                    "done": bool(sim.get("path") and int(sim.get("index") or 0) >= len(sim["path"])
                                and not state.get("found_by") and not state.get("returning")),
                    "return_index": sim.get("return_index")},
            "updated": state.get("updated"),
        }


def _visible_demo_track(track: dict, state: dict) -> dict:
    """Hide future recorded points until the demo has actually reached them.

    The response always states how many points are visible so a capped or partial
    track cannot be mistaken for the complete Falcon result.
    """
    if not isinstance(track, dict):
        return track
    sim = state.get("sim") or {}
    points = list(track.get("points") or [])
    path = sim.get("path") or []
    if not points:
        return {**track, "visible_count": 0, "truncated": bool(track.get("truncated"))}
    if not sim.get("active") or not sim.get("recorded_path") or not path:
        visible = dict(track)
        visible["visible_count"] = len(points)
        visible.setdefault("truncated", False)
        return visible
    if sim.get("return_confirmed") or (state.get("found_by") and sim.get("return_complete")):
        visible = dict(track)
        visible["visible_count"] = len(points)
        visible.setdefault("truncated", False)
        return visible
    progress = max(0, min(len(path), int(sim.get("progress_index", sim.get("index") or 0))))
    ratio = 1.0 if progress >= len(path) else max(0.02, progress / max(1, len(path)))
    count = max(1, min(len(points), int(math.ceil(len(points) * ratio))))
    if count >= len(points):
        visible = dict(track)
        visible["visible_count"] = len(points)
        visible.setdefault("truncated", False)
        return visible
    visible = dict(track)
    visible["points"] = points[:count]
    visible["counts"] = count
    visible["visible_count"] = count
    visible["truncated"] = True
    visible["partial"] = True
    visible["progress_ratio"] = round(ratio, 4)
    for key in ("distance_m", "time_s"):
        if isinstance(visible.get(key), (int, float)):
            visible[key] = round(visible[key] * ratio, 1)
    return visible


def corrected_track(key: str | None, offline: bool) -> dict:
    state = load_state()
    api, title = "terminal/trsearch", "猎鹰轨迹"
    meta = amap.snapshot_meta()
    recorded = meta.get("falcon_track")
    live = bool(key) and not offline
    if live and (state.get("sim") or {}).get("recorded_path") and recorded:
        amap.note("离线快照", api, title, "演示路线的录制纠偏轨迹", source="snapshot")
        return _visible_demo_track(dict(recorded, source="snapshot"), state)
    reason = ""
    if live:
        try:
            track = falcon.corrected_track(key, state.get("falcon") or {})
            if track:
                track["source"] = "falcon"
                return track
        except (falcon.FalconError, OSError) as exc:
            reason = str(exc)
    if quota.is_visitor_failure(reason) and recorded and amap.near_demo((state.get("home") or {}).get("location") or ""):
        amap.note("离线快照", api, title, "录制的猎鹰轨迹", source="snapshot", fallback=amap._recorded(reason))
        return _visible_demo_track(dict(recorded, source="snapshot"), state)
    if offline and recorded:
        quota.note("离线快照", api, title, "snapshot", True)
        return _visible_demo_track(dict(recorded, source="snapshot"), state)
    pts = [list(amap.point(t["location"])) for t in state.get("trail") or [] if t.get("location")]
    if live:
        amap.note("本地模型", "track/local", title, f"{len(pts)} 个原始定位点",
                  fallback=f"猎鹰轨迹：{reason or '尚无结果'}，显示本地轨迹")
    else:
        quota.note("本地模型", "track/local", title, "local", True)
    return _visible_demo_track({"points": pts, "distance_m": 0, "source": "local", "counts": len(pts)}, state)


def card(key: str | None, offline: bool, share_token: str = "") -> dict:
    """寻人协查卡数据：体貌特征 + 最后位置 + 搜寻区 + 可能去处 + 就近候选驿站 + 联系方式。

    phase：standby 平时预备（老人在安全区内）/ out 已越界、语音引导中 / lost 疑似走失 /
           found 已找到、等待接回 / returned 已平安到家。found、returned 时页面提示「请停止转发」。
    老人在安全区内时只读本地状态，不调用任何外部接口（与隐私承诺一致）。"""
    snap = snapshot()
    if not snap.get("ready"):
        return snap
    state = load_state()
    share = state.get("card_share") or {}
    shared = bool(share_token)
    if shared:
        if not secrets.compare_digest(str(share.get("token") or ""), share_token):
            return {"ready": False, "revoked": True, "error": "此协查链接已撤回或不存在"}
        if share.get("revoked"):
            return {"ready": False, "revoked": True, "error": "此协查链接已撤回"}
        if float(share.get("expires_at") or 0) <= time.time():
            return {"ready": False, "expired": True, "error": "此协查链接已过期"}
    elder = snap["elder"]
    guide = snap["guide"]
    home = snap["home"]
    status = snap["status"]
    events = snap["events"]
    last_loc = elder.get("location") or home.get("location")
    address = elder.get("address") or ""
    if not address and last_loc and status != "safe":
        address = amap.regeo(None, last_loc, True).get("address", "")

    def latest(*kinds: str) -> dict | None:
        return next((e for e in events if e.get("kind") in kinds), None)   # events 新的在前

    def first_since(kinds: tuple, stops: tuple) -> dict | None:
        """本轮（上次到家 / 找到 / 重置之后）最早的一条：老人连按求助时，「几点起」不跟着往后挪"""
        hit = None
        for e in events:
            if e.get("kind") in stops:
                break
            if e.get("kind") in kinds:
                hit = e
        return hit

    if status == "safe":
        last = latest("return", "exit", "setup", "demo")
        phase, mark = ("returned", last) if last and last.get("kind") == "return" else ("standby", None)
    else:
        last = latest("found", "exit", "help", "setup", "demo")
        if last and last.get("kind") == "found":
            phase, mark = "found", last
        elif status == "escalated":
            mark = first_since(("escalate", "help"), ("return", "found", "setup", "demo"))
            if not mark and snap.get("help"):
                mark = {"time": snap["help"].get("first_time")}
            phase = "lost"
        else:
            phase, mark = "out", latest("exit")

    ts = elder.get("updated_ts")
    date = ""
    if ts:
        local = datetime.fromtimestamp(float(ts), BJ)
        date = f"{local.month}月{local.day}日"

    pred = {p.get("id"): p for p in snap["prediction"]}
    places = []
    for a in snap["anchors"]:
        p = pred.get(a.get("id")) or {}
        places.append({"id": a.get("id"), "name": a.get("name"), "note": a.get("note"), "poi": a.get("poi"),
                       "address": a.get("address"), "location": a.get("location"), "match": p.get("match"),
                       "direction": p.get("direction"), "distance_m": p.get("distance_m")})
    places.sort(key=lambda x: -(x["match"] or 0))

    stations = []
    for st in snap["stations"]:
        if not st.get("location"):
            continue
        d = amap.dist(st["location"], last_loc) if last_loc else None
        stations.append({"name": st.get("name"), "kind": st.get("kind"), "location": st["location"],
                         "note": st.get("note"), "distance_m": int(d) if d is not None else None})
    stations.sort(key=lambda s: s["distance_m"] if s["distance_m"] is not None else 1e9)

    # 「家住」只给到小区一级：去掉省市区街道前缀和括号说明，合并重复前缀（不含楼号门牌）
    area = re.sub(r"^.*?(街道|镇|乡)", "", home.get("address") or "")
    area = re.sub(r"[(（][^)）]*[)）]", "", area).strip()
    for k in range(len(area) // 2, 1, -1):
        if area[k:].startswith(area[:k]):
            area = area[k:]
            break

    profile = dict(snap["profile"])
    profile["photo"] = (state.get("profile") or {}).get("photo") or ""
    card_family = dict(snap["family"])
    if shared:
        profile = {k: profile.get(k) for k in ("name", "gender", "clothing", "features", "photo")}
        card_family = {k: card_family.get(k) for k in ("name", "relation", "phone")}
        if last_loc:
            lon, lat = amap.point(last_loc)
            last_loc = f"{lon:.3f},{lat:.3f}"
        address = area or home.get("name") or "附近"
        places = [{k: p.get(k) for k in ("id", "name", "match", "direction", "distance_m")} for p in places]
        stations = [{k: s.get(k) for k in ("name", "kind", "distance_m")} for s in stations]
    return {
        "ready": True,
        "shared": shared,
        "expires_at": share.get("expires_at") if shared else None,
        "share_active": bool(share and not share.get("revoked") and float(share.get("expires_at") or 0) > time.time()),
        "share_expires_at": share.get("expires_at") if share and not share.get("revoked") else None,
        "has_photo": bool(profile.get("photo")),
        "phase": phase,
        "phase_time": (mark or {}).get("time"),
        "found_by": snap["found_by"] if phase in ("found", "returned") else "",
        "help": {k: (snap.get("help") or {}).get(k) for k in ("time", "first_time", "count", "inside")}
        if snap.get("help") and phase == "lost" else None,
        "profile": profile,
        "family": card_family,
        "status": status,
        "last_seen": {"time": elder.get("updated"), "date": date, "location": last_loc, "address": address,
                      "hint": guide.get("child_hint") or "",
                      **({} if shared else {"distance_m": elder.get("distance_m"), "battery": elder.get("battery"),
                                           "inside": bool(elder.get("inside", True))})},
        "exit_time": (snap.get("outing") or {}).get("exit_time"),
        "guide": {k: guide.get(k) for k in (("mode", "landmark", "relative_text") if shared else
                                             ("mode", "landmark", "landmark_location", "landmark_distance_m",
                                              "station", "relative_text"))}
                 if guide and status != "safe" else {},
        "search": {} if shared else snap["search"],
        "prediction": [] if shared else snap["prediction"][:2],
        "places": places,
        "stations": stations,
        "home": {"name": home.get("name") or "家", "area": area,
                 "location": (f"{amap.point(home.get('location'))[0]:.3f},{amap.point(home.get('location'))[1]:.3f}"
                             if shared and home.get("location") else home.get("location")),
                 "radius": home.get("radius")},
        "trail": [] if shared else snap["trail"][-40:],
        "weather": {} if shared else snap["weather"],
        "generated": snap["clock"],
        "mode": snap["mode"],
    }


# ── 开场页 3D 演示剧本 ──────────────────────────────────────
_STORY_CACHE: dict | None = None


def demo_story() -> dict:
    """在隔离的临时状态里，把离线演示（黄昏出门 → 越界 → 升级 → 派单 → 找到 → 接回）完整跑一遍，
    逐步记下老人位置、风险指数、引导话术与回家路线。开场页的 3D 演示用这份剧本，
    保证页面上的时间、距离、WRI 和守护指挥台里一步步推进看到的一致；不碰正在使用的守护状态。"""
    global _STORY_CACHE
    import tempfile
    meta = amap.snapshot_meta()
    if not meta.get("sim_path"):
        return {"ready": False}
    with _STORY_LOCK:
        if _STORY_CACHE is not None:
            return _STORY_CACHE
        with tempfile.TemporaryDirectory(prefix="guitu-story-") as tmp_dir, \
                bind_state_file(os.path.join(tmp_dir, "story.json")):
            setup(meta["home"], offline=True, home_name=meta.get("home_name") or "家",
                  radius=int(meta.get("radius") or DEFAULT_RADIUS), reset_demo=True)
            start = simulate("reset", offline=True)
            steps = [_story_step(start)]
            for _ in meta["sim_path"]:
                steps.append(_story_step(simulate("step", offline=True)))
            esc_index = next((s["i"] for s in steps if s["status"] == "escalated"), None)
            # 在升级那一步派单：守护者接单 → 步行最近的那位先到
            dispatch_info: dict = {}
            if esc_index is not None:
                for _ in range(len(steps) - 1 - esc_index):
                    simulate("back", offline=True)
                snap = dispatch()
                state = load_state()
                for v in state.get("volunteers") or []:
                    if v.get("status") == "notified":
                        v["notified_at"] = time.time() - 10
                save_state(state)
                accepted = snapshot()
                found = resolve("found", None, True)
                home = resolve("home", None, True)
                dispatch_info = {
                    "volunteers": [{k: v.get(k) for k in ("id", "name", "role", "location", "status", "eta_min")}
                                   for v in accepted["volunteers"]],
                    "notified": [v["id"] for v in snap["volunteers"] if v.get("status") == "notified"],
                    "found_by": found.get("found_by") or "",
                    "found_clock": found.get("clock") or "",
                    "home_clock": home.get("clock") or "",
                }
            _STORY_CACHE = {
                "ready": True,
                "home": meta["home"],
                "home_name": meta.get("home_name") or "家",
                "radius": int(meta.get("radius") or DEFAULT_RADIUS),
                "recorded_at": meta.get("recorded_at") or "",
                "profile": dict(DEFAULT_PROFILE),
                "family": dict(DEFAULT_FAMILY),
                "anchors": meta.get("anchors") or [],
                "stations": meta.get("stations") or [],
                "weather": (start.get("weather") or {}) or ((amap.snapshot().get("weather") or {}).get("data") or {}),
                "step_s": SIM_STEP_S,
                "steps": steps,
                "escalate_index": esc_index,
                "exit_index": next((s["i"] for s in steps if s["status"] != "safe"), None),
                "track": (meta.get("falcon_track") or {}).get("points") or [],
                "mcp_tools": meta.get("mcp_tools") or [],
                **dispatch_info,
            }
            return _STORY_CACHE


def _story_step(snap: dict) -> dict:
    elder = snap.get("elder") or {}
    guide = snap.get("guide") or {}
    risk_info = snap.get("risk") or {}
    route = snap.get("route_home") or {}
    search = snap.get("search") or {}
    return {
        "i": int((snap.get("sim") or {}).get("index") or 0),
        "clock": snap.get("clock") or "",
        "status": snap.get("status") or "safe",
        "location": elder.get("location") or "",
        "distance_m": int(elder.get("distance_m") or 0),
        "battery": elder.get("battery"),
        "address": elder.get("address") or "",
        "risk": {"score": risk_info.get("score", 0), "label": risk_info.get("label", ""),
                 "level": risk_info.get("level", ""), "hard_rule": bool(risk_info.get("hard_rule")),
                 "factors": [{k: f.get(k) for k in ("key", "name", "points", "max", "value", "source")}
                             for f in risk_info.get("factors") or []]},
        "guide": {k: guide.get(k) for k in ("mode", "text", "landmark", "landmark_location", "relative_text",
                                             "strategy", "child_hint", "station")} if guide else {},
        "route_home": {"distance_m": route.get("distance_m"), "geometry": route.get("geometry") or []} if route else None,
        "search": {k: search.get(k) for k in ("center", "heading", "half_angle", "r_core", "r_outer", "polygon", "summary")}
                  if search else {},
        "prediction": [{k: p.get(k) for k in ("id", "name", "match", "distance_m")} for p in (snap.get("prediction") or [])[:3]],
    }

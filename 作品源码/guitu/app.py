# -*- coding: utf-8 -*-
"""
归途雷达 · 服务端（零依赖：只用 Python 标准库）

启动：python app.py [--mock] [--public] [--lan] [--https] [--port 8000] [--state 名称]
  --mock   离线演示：回放录制好的高德真实返回数据（无 Key / 无网络也能完整演示）
  --public 公开演示：锁定演示坐标并按访客隔离守护状态
  --lan    允许同一 Wi-Fi 下的手机访问（老人端用手机打开）
  --https  使用本地自签证书（手机浏览器定位需要 HTTPS）
  --state  使用独立的守护状态文件，多个演示实例互不干扰

页面：
  /         3D 开场演示
  /guard    子女端 · 守护指挥台
  /elder    老人端 · 数字黄手环
  /card     寻人协查卡（打印 / 转发）

接口（全部 JSON）：
  GET  /api/config                 运行模式、JS API Key、代理地址、演示底图信息
  GET  /_AMapService/v3/vectormap|v4/map/styles       高德 JS API 安全代理（jscode 仅服务端持有）
  GET  /api/guard/state            守护状态（含决策链 trace）
  POST /api/guard/setup            设置家、安全区半径、老人档案
  POST /api/guard/profile          更新档案 / 家属 / 记忆锚点 / 安抚语
  POST /api/guard/location         老人端上报定位 → 一次完整研判
  POST /api/guard/simulate         一键演示（reset / step / back）
  POST /api/guard/dispatch         向守护者派单
  POST /api/guard/resolve          已找到（found）/ 已接回（home）
  POST /api/guard/elder            老人端按钮（help 求助 / home 到家）
  POST /api/guard/ack              事件已读
  GET  /api/guard/taxi             MCP 打车唤端（老人位置 → 家）
  GET  /api/guard/navi             MCP 导航唤端（家属/守护者 → 老人）
  GET  /api/guard/track            猎鹰纠偏轨迹
  GET  /api/guard/card             协查卡数据
  GET  /api/mcp/tools              高德 MCP Server 工具清单
  POST /api/static_map             高德静态地图代理（Key 不出服务器）
  GET  /api/demo/basemap[_wide]    离线演示底图（录制的高德静态地图）
  GET  /api/demo/story             开场页 3D 演示剧本（离线演示逐步回放的结果）
  GET  /api/place/tips|search      地点输入提示 / 搜索（设置家和锚点用）
  GET  /api/quota                  今日接口用量
  POST /api/session/pair           创建手机配对链接
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import math
import os
import re
import secrets
import socket
import ssl
import sys
import threading
import time
import urllib.parse
import urllib.error
import urllib.request
from collections import OrderedDict
from contextlib import contextmanager, nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

import amap
import guard
import quota
import capabilities
import lab
import mcp_server

VERSION = "3.0.0"
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(BASE_DIR, "web")
DATA_DIR = os.path.join(BASE_DIR, "data")
CONFIG_PATH = os.path.join(BASE_DIR, "config.json")

FORCE_MOCK = "--mock" in sys.argv
PUBLIC_DEMO = "--public" in sys.argv
DEMO_HOME = "116.470400,39.995200"  # 快照缺失时的演示小区默认坐标
SESSION_DIR = os.path.join(DATA_DIR, "sessions")
SESSION_TTL = 24 * 3600
SESSION_MAX = 128
PAIR_TTL = 10 * 60
_SESSION_ID = re.compile(r"[A-Za-z0-9_-]{22}")
_PAIR_CODE = re.compile(r"[A-Za-z0-9_-]{12}")
_SESSION_LOCK = threading.Lock()
_ACTIVE_SESSIONS: dict[str, tuple[int, threading.RLock]] = {}
_HELPER_STATE_LOCKS: dict[str, threading.RLock] = {}
_PAIR_CODES: dict[str, tuple[str, float]] = {}
_CANCELLED_REAL_ATTEMPTS: OrderedDict[tuple[str, str], float] = OrderedDict()
_EXPERIENCE_CANCEL_LOCK = threading.Lock()
_CANCELLED_REAL_ATTEMPT_TTL = 300
_CANCELLED_REAL_ATTEMPT_MAX = 4096
_HELPER_TOKEN = re.compile(r"[A-Za-z0-9_-]{32}")


def _origin_allowed(origin: str, request_host: str, public_demo: bool, request_scheme: str = "http") -> bool:
    try:
        parsed = urlparse(origin)
        host = urlparse("//" + request_host)
        if (parsed.scheme not in ("http", "https") or not parsed.hostname or not host.hostname
                or parsed.username is not None or parsed.password is not None
                or parsed.path not in ("", "/") or parsed.query or parsed.fragment):
            return False
        origin_port = parsed.port or (443 if parsed.scheme == "https" else 80)
        request_port = host.port or (443 if request_scheme == "https" else 80)
        if parsed.hostname.lower() == host.hostname.lower() and origin_port == request_port:
            return True
        loopback = {"localhost", "127.0.0.1", "::1"}
        return not public_demo and parsed.hostname.lower() in loopback
    except (TypeError, ValueError):
        return False


def _prune_cancelled_real_attempts_locked(now: float) -> None:
    while _CANCELLED_REAL_ATTEMPTS:
        _, created = next(iter(_CANCELLED_REAL_ATTEMPTS.items()))
        if now - created <= _CANCELLED_REAL_ATTEMPT_TTL:
            break
        _CANCELLED_REAL_ATTEMPTS.popitem(last=False)
    while len(_CANCELLED_REAL_ATTEMPTS) > _CANCELLED_REAL_ATTEMPT_MAX:
        _CANCELLED_REAL_ATTEMPTS.popitem(last=False)


def _mark_real_attempt_cancelled(session_id: str, attempt_id: str) -> None:
    now = time.time()
    with _EXPERIENCE_CANCEL_LOCK:
        _prune_cancelled_real_attempts_locked(now)
        key = (session_id, attempt_id)
        _CANCELLED_REAL_ATTEMPTS[key] = now
        _CANCELLED_REAL_ATTEMPTS.move_to_end(key)
        _prune_cancelled_real_attempts_locked(now)


def _real_attempt_was_cancelled(session_id: str, attempt_id: str) -> bool:
    now = time.time()
    with _EXPERIENCE_CANCEL_LOCK:
        _prune_cancelled_real_attempts_locked(now)
        return (session_id, attempt_id) in _CANCELLED_REAL_ATTEMPTS

LAB_POST = {"/api/lab/run", "/api/lab/update", "/api/lab/wri"}
LAB_GET = {"/api/lab/presets", "/api/lab/preset", "/api/guard/heat"}
POST_ROUTES = frozenset({*LAB_POST, "/mcp", "/api/static_map", "/api/session/pair", "/api/session/pair/redeem", "/api/helper/action", "/api/guard/photo",
                         "/api/guard/card/publish", "/api/guard/card/revoke", *(f"/api/guard/{action}" for action in (
    "setup", "profile", "location", "simulate", "dispatch", "resolve", "elder", "ack", "weather_mode", "device", "experience"))})
GET_ROUTES = frozenset({
    *LAB_GET,
    "/api/config", "/api/health", "/api/quota", "/api/mcp/tools", "/api/guard/mcp_tools",
    "/api/guard/state", "/api/helper/state", "/api/capabilities", "/api/guard/taxi", "/api/guard/navi", "/api/guard/track", "/api/guard/card",
    "/api/demo/story", "/api/demo/basemap", "/api/demo/basemap_wide",
    "/api/place/tips", "/api/place/search", "/api/place/reverse",
})
# 状态与协查卡轮询不计入。允许演示自动步进和共用出口 IP 的访客正常使用。
EXTERNAL_ROUTES = (POST_ROUTES - {"/api/guard/profile", "/api/guard/dispatch", "/api/guard/ack", "/api/session/pair"}) | {
    "/api/guard/track", "/api/guard/taxi", "/api/guard/navi",
    "/api/mcp/tools", "/api/guard/mcp_tools", "/api/place/tips", "/api/place/search", "/api/place/reverse",
}
RATE_BURST = 60
RATE_PER_SECOND = 2.0
CONTENT_SECURITY_POLICY_REPORT_ONLY = (
    "default-src 'self' https: data: blob:; "
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:; "
    "style-src 'self' 'unsafe-inline' https:; "
    "img-src 'self' data: blob: https:; font-src 'self' data: https:; "
    "connect-src 'self' https: wss:; frame-src 'self' blob:; worker-src 'self' blob:; "
    "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
)
TRUSTED_PROXIES = frozenset({"127.0.0.1", "::1"})
# RFC 1918 私有网段 + IPv6 唯一本地地址：只有同机 / 内网的网关才可能从这些地址连进来
_GATEWAY_NETS = tuple(ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"))


def _trusted_peer(peer: str) -> bool:
    """转发头只信任「网关」：本机回环，或私有网段（公网部署时 Caddy 跑在 Docker 网桥上，来源是 10.255.x.x）。
    互联网上的访客不可能以私有地址直连进来，所以访客伪造的 X-Forwarded-* 不会被采信。"""
    if peer in TRUSTED_PROXIES:
        return True
    try:
        ip = ipaddress.ip_address(peer)
    except ValueError:
        return False
    return ip.is_loopback or any(ip in net for net in _GATEWAY_NETS)
RATE_MAX_CLIENTS = 4096
SERVER_STARTED_MONO = time.monotonic()
_REQUEST_COUNT = 0
_REQUEST_LOCK = threading.Lock()
_RATE_BUCKETS: OrderedDict[str, tuple[float, float]] = OrderedDict()
_RATE_LOCK = threading.Lock()


def _retry_after(client: str) -> int:
    with _RATE_LOCK:
        now = time.monotonic()
        if client not in _RATE_BUCKETS and len(_RATE_BUCKETS) >= RATE_MAX_CLIENTS:
            _, (_, last) = next(iter(_RATE_BUCKETS.items()))
            ttl = RATE_BURST / RATE_PER_SECOND
            if now - last < ttl:
                return max(1, math.ceil(ttl - (now - last)))
            _RATE_BUCKETS.popitem(last=False)
        tokens, last = _RATE_BUCKETS.pop(client, (float(RATE_BURST), now))
        tokens = min(RATE_BURST, tokens + (now - last) * RATE_PER_SECOND)
        if tokens < 1:
            _RATE_BUCKETS[client] = (tokens, now)
            return max(1, math.ceil((1 - tokens) / RATE_PER_SECOND))
        _RATE_BUCKETS[client] = (tokens - 1, now)
        return 0


CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".glb": "model/gltf-binary",
    ".txt": "text/plain; charset=utf-8",
}
PAGES = {
    "/lab": "lab.html",
    "/": "landing.html",
    "/index.html": "landing.html",
    "/guard": "guard.html",
    "/elder": "elder.html",
    "/card": "card.html",
    "/watch": "watch.html",
    "/helper": "helper.html",
    "/station": "station.html",
}


def _arg(name: str) -> str | None:
    if name in sys.argv:
        index = sys.argv.index(name)
        if index + 1 < len(sys.argv):
            return sys.argv[index + 1]
    return None


def _health_detail(key: str | None = None, offline: bool | None = None) -> dict:
    """Return safe, non-secret runtime facts for the status strip and operators."""
    if offline is None:
        key, offline = runtime()
    with _SESSION_LOCK:
        session_files = _session_files(time.time()) if os.path.isdir(SESSION_DIR) else {}
        active_request_sessions = len(_ACTIVE_SESSIONS)
        active_requests = sum(count for count, _ in _ACTIVE_SESSIONS.values())
    with _REQUEST_LOCK:
        requests_served = _REQUEST_COUNT
    return {
        "serverTime": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime()),
        "uptimeSec": round(max(0.0, time.monotonic() - SERVER_STARTED_MONO), 1),
        "mode": "mock" if offline else "live",
        "publicDemo": PUBLIC_DEMO,
        "visitorSessions": len(session_files),
        "activeRequestSessions": active_request_sessions,
        "activeRequests": active_requests,
        "sessionCapacity": SESSION_MAX,
        "requestsServed": requests_served,
        "keyReady": bool(key),
        "capabilities": capabilities.counts(),
        "artifacts": {
            "story": os.path.isfile(os.path.join(DATA_DIR, "demo_snapshot.json")),
            "basemap": os.path.isfile(os.path.join(DATA_DIR, "demo_basemap.png")),
            "basemapWide": os.path.isfile(os.path.join(DATA_DIR, "demo_basemap_wide.png")),
        },
    }


def load_config() -> dict:
    cfg: dict = {}
    if os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, encoding="utf-8-sig") as fh:
                cfg = json.load(fh)
        except (json.JSONDecodeError, OSError):
            cfg = {}
    for field, env_name in {
        "amap_web_key": "AMAP_WEB_KEY",
        "amap_js_key": "AMAP_JS_KEY",
        "amap_js_security_code": "AMAP_JS_SECURITY",
        "origin": "GUITU_HOME",
    }.items():
        value = os.environ.get(env_name)
        if value:
            cfg[field] = value
    return cfg


def web_key() -> str:
    cfg = load_config()
    quota.configure(cfg.get("quota"))
    return str(cfg.get("amap_web_key") or "").strip()


def runtime() -> tuple[str | None, bool]:
    """返回（Key, 是否离线）。--mock 或没填 Key 时走离线快照。"""
    key = None if FORCE_MOCK else (web_key() or None)
    return key, (key is None)

class SessionFull(RuntimeError):
    pass


def _cookie(headers) -> str:
    for part in headers.get("Cookie", "").split(";"):
        name, _, value = part.strip().partition("=")
        if name == "guitu_session" and _SESSION_ID.fullmatch(value):
            return value
    return ""


def _session_path(sid: str) -> str:
    return os.path.join(SESSION_DIR, sid + ".json")


def _session_files(now: float) -> dict[str, float]:
    """调用方持锁。活动请求租用的文件等响应完成后再回收。"""
    files = {}
    with os.scandir(SESSION_DIR) as entries:
        for entry in entries:
            sid, ext = os.path.splitext(entry.name)
            if ext == ".tmp" and sid.endswith(".json") and _SESSION_ID.fullmatch(sid[:-5]):
                if sid[:-5] not in _ACTIVE_SESSIONS:
                    os.unlink(entry.path)
                continue
            if ext != ".json" or not _SESSION_ID.fullmatch(sid) or not entry.is_file(follow_symlinks=False):
                continue
            used = entry.stat().st_mtime
            if sid not in _ACTIVE_SESSIONS and now - used >= SESSION_TTL:
                os.unlink(entry.path)
            else:
                files[sid] = used
    for code, (sid, expires) in list(_PAIR_CODES.items()):
        if expires <= now or sid not in files:
            del _PAIR_CODES[code]
    return files


def _evict_sessions(files: dict[str, float], limit: int) -> None:
    for sid in sorted(files, key=files.get):
        if len(files) <= limit:
            break
        if sid in _ACTIVE_SESSIONS:
            continue
        os.unlink(_session_path(sid))
        del files[sid]
        for code, (paired, _) in list(_PAIR_CODES.items()):
            if paired == sid:
                del _PAIR_CODES[code]


@contextmanager
def _visit(cookie: str, pair: str | None = None):
    with _SESSION_LOCK:
        os.makedirs(SESSION_DIR, exist_ok=True)
        files = _session_files(time.time())
        sid = cookie if cookie in files else ""
        if pair is not None:
            match = _PAIR_CODES.pop(pair, None) if _PAIR_CODE.fullmatch(pair) else None
            sid = match[0] if match else ""
        if not sid and pair is None:
            _evict_sessions(files, SESSION_MAX - 1)
            if len(files) >= SESSION_MAX:
                raise SessionFull
            sid = secrets.token_urlsafe(16)
            with open(_session_path(sid), "x", encoding="utf-8", newline="\n") as fh:
                fh.write("{}")
        if sid:
            os.utime(_session_path(sid), None)
            count, lock = _ACTIVE_SESSIONS[sid] if sid in _ACTIVE_SESSIONS else (0, threading.RLock())
            _ACTIVE_SESSIONS[sid] = (count + 1, lock)
        else:
            lock = None
    try:
        yield sid, lock
    finally:
        if sid:
            with _SESSION_LOCK:
                try:
                    os.utime(_session_path(sid), None)
                finally:
                    count, lock = _ACTIVE_SESSIONS[sid]
                    if count == 1:
                        del _ACTIVE_SESSIONS[sid]
                    else:
                        _ACTIVE_SESSIONS[sid] = (count - 1, lock)


def _pair_link(sid: str) -> dict:
    with _SESSION_LOCK:
        now = time.time()
        for code, (paired, expires) in list(_PAIR_CODES.items()):
            if expires <= now or paired == sid:
                del _PAIR_CODES[code]
        code = secrets.token_urlsafe(9)
        while code in _PAIR_CODES:
            code = secrets.token_urlsafe(9)
        _PAIR_CODES[code] = (sid, now + PAIR_TTL)
    return {"code": code, "url": f"/elder?s={code}", "expiresIn": PAIR_TTL}


def _pair_session(code: str, consume: bool = False) -> str | None:
    """Validate a pairing code and optionally redeem it atomically."""
    if not _PAIR_CODE.fullmatch(code or ""):
        return None
    with _SESSION_LOCK:
        entry = _PAIR_CODES.get(code)
        if not entry:
            return None
        sid, expires = entry
        now = time.time()
        files = _session_files(now)
        if expires <= now or sid not in files:
            _PAIR_CODES.pop(code, None)
            return None
        if consume:
            _PAIR_CODES.pop(code, None)
        return sid


@contextmanager
def _helper_session(token: str, client_ip: str = ""):
    """Resolve a bearer helper link to its isolated public-demo state."""
    if not PUBLIC_DEMO:
        yield True
        return
    if not _HELPER_TOKEN.fullmatch(token or ""):
        yield False
        return
    os.makedirs(SESSION_DIR, exist_ok=True)
    for entry in os.scandir(SESSION_DIR):
        sid, ext = os.path.splitext(entry.name)
        if ext != ".json" or not _SESSION_ID.fullmatch(sid) or not entry.is_file(follow_symlinks=False):
            continue
        with _SESSION_LOCK:
            pair = _ACTIVE_SESSIONS.get(sid)
            lock = pair[1] if pair else _HELPER_STATE_LOCKS.setdefault(sid, threading.RLock())
        state_path = _session_path(sid)
        with lock, guard.bind_state_file(state_path, lock, public=True), quota.visitor(sid, client_ip):
            if guard.helper_view(token).get("ready"):
                try:
                    os.utime(state_path, None)
                except OSError:
                    pass
                yield True
                return
    yield False


@contextmanager
def _card_session(token: str, client_ip: str = ""):
    if not PUBLIC_DEMO:
        yield True
        return
    if not _HELPER_TOKEN.fullmatch(token or ""):
        yield False
        return
    os.makedirs(SESSION_DIR, exist_ok=True)
    for entry in os.scandir(SESSION_DIR):
        sid, ext = os.path.splitext(entry.name)
        if ext != ".json" or not _SESSION_ID.fullmatch(sid) or not entry.is_file(follow_symlinks=False):
            continue
        with _SESSION_LOCK:
            pair = _ACTIVE_SESSIONS.get(sid)
            lock = pair[1] if pair else _HELPER_STATE_LOCKS.setdefault(sid, threading.RLock())
        state_path = _session_path(sid)
        with lock, guard.bind_state_file(state_path, lock, public=True), quota.visitor(sid, client_ip):
            state = guard.load_state()
            share = state.get("card_share") or {}
            if secrets.compare_digest(str(share.get("token") or ""), token):
                try:
                    os.utime(state_path, None)
                except OSError:
                    pass
                yield True
                return
    yield False


class DemoServer(ThreadingHTTPServer):
    _next_cleanup = 0.0

    def service_actions(self) -> None:
        now = time.monotonic()
        if PUBLIC_DEMO and now >= self._next_cleanup:
            self._next_cleanup = now + 60
            with _SESSION_LOCK:
                os.makedirs(SESSION_DIR, exist_ok=True)
                _evict_sessions(_session_files(time.time()), SESSION_MAX)


# ── 静态地图代理（3D 开场与协查卡用；Key 只在服务端）─────────────────
_STATIC_CACHE: dict[str, tuple[bytes, int, str]] = {}
_STATIC_LOCK = threading.Lock()


def _simplify(points: list, max_points: int = 80) -> list:
    if len(points) <= max_points:
        return points
    step = math.ceil((len(points) - 1) / (max_points - 1))
    sampled = points[::step]
    if sampled[-1] != points[-1]:
        sampled.append(points[-1])
    return sampled


def build_static_map_url(key: str, payload: dict) -> tuple[str, int, str]:
    """payload: {routes:[{points,color,weight,opacity}], markers:[{lon,lat,color,label}],
    size:'WxH', zoom, center:'lon,lat', fitSize:'WxH'}"""
    try:
        width, height = [int(v) for v in str(payload.get("size") or "900x560").lower().split("x")]
    except ValueError:
        width, height = 900, 560
    width, height = max(64, min(1024, width)), max(64, min(1024, height))
    fit_w, fit_h = width, height
    if payload.get("fitSize"):
        try:
            fit_w, fit_h = [int(v) for v in str(payload["fitSize"]).lower().split("x")]
        except ValueError:
            pass
    lons, lats = [], []
    for route in payload.get("routes") or []:
        for p in route.get("points") or []:
            lons.append(float(p[0]))
            lats.append(float(p[1]))
    for m in payload.get("markers") or []:
        try:
            lons.append(float(m["lon"]))
            lats.append(float(m["lat"]))
        except (KeyError, TypeError, ValueError):
            continue
    center = payload.get("center")
    if center:
        c_lon, c_lat = amap.point(str(center))
    elif lons:
        c_lon, c_lat = (min(lons) + max(lons)) / 2, (min(lats) + max(lats)) / 2
    else:
        raise ValueError("缺少中心点或路线坐标")
    if not (-180 <= c_lon <= 180 and -90 <= c_lat <= 90):
        raise ValueError("经纬度超出范围")
    zoom = payload.get("zoom")
    if zoom is None:
        if lons:
            span_m = max(amap.haversine(min(lons), c_lat, max(lons), c_lat),
                         amap.haversine(c_lon, min(lats), c_lon, max(lats)) * fit_w / max(1, fit_h))
            zoom = amap.zoom_for_span(span_m, fit_w, c_lat)
        else:
            zoom = 15
    zoom = max(3, min(17, int(zoom)))
    params = {"location": f"{c_lon:.6f},{c_lat:.6f}", "zoom": str(zoom), "size": f"{width}*{height}",
              "scale": "2", "key": key}
    parts = []
    for route in payload.get("routes") or []:
        pts = _simplify(route.get("points") or [])
        if len(pts) < 2:
            continue
        coords = ";".join(f"{float(p[0]):.5f},{float(p[1]):.5f}" for p in pts)
        parts.append(f"{int(route.get('weight') or 5)},{route.get('color') or '0x1A66FF'},"
                     f"{route.get('opacity', 1)},,:{coords}")
    if parts:
        params["paths"] = "|".join(parts)
    marks = []
    for m in payload.get("markers") or []:
        try:
            marks.append(f"mid,{m.get('color') or '0xFF4B4B'},{m.get('label') or ''}:"
                         f"{float(m['lon']):.6f},{float(m['lat']):.6f}")
        except (KeyError, TypeError, ValueError):
            continue
    if marks:
        params["markers"] = "|".join(marks)
    url = f"{amap.REST}/v3/staticmap?" + urllib.parse.urlencode(params, safe="*|,:;-")
    return url, zoom, f"{c_lon:.6f},{c_lat:.6f}"


def _recorded_basemap(center: str, zoom: int) -> tuple[bytes, int, str] | None:
    meta = amap.snapshot_meta()
    choices = []
    for field, filename in (("basemap", "demo_basemap.png"), ("basemap_wide", "demo_basemap_wide.png")):
        image = meta.get(field) or {}
        if not image.get("center") or not image.get("zoom"):
            continue
        origin = image["center"]
        z = int(image["zoom"])
        width, height = image.get("size") or (1024, 1024)
        lon, lat = amap.point(origin)
        dest_lon, dest_lat = amap.point(center)
        mpp = 156543.03392 * math.cos(math.radians(lat)) / 2 ** z
        if (amap.haversine(lon, lat, dest_lon, lat) <= width * mpp / 2 and
                amap.haversine(lon, lat, lon, dest_lat) <= height * mpp / 2):
            choices.append((abs(z - zoom), z, origin, filename))
    for _, z, origin, filename in sorted(choices):
        try:
            with open(os.path.join(DATA_DIR, filename), "rb") as fh:
                return fh.read(), z, origin
        except OSError:
            continue
    return None


def fetch_static_map(key: str, payload: dict, *, allow_recorded: bool = True) -> tuple[bytes, int, str]:
    api, title = "v3/staticmap", "静态地图"
    cache_key = hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    with _STATIC_LOCK:
        cached = _STATIC_CACHE.get(cache_key)
    if cached is not None:
        amap.note("Web服务", api, title, "静态地图（缓存）", source="cache")
        return cached
    url, zoom, center = build_static_map_url(key, payload)

    def fetch():
        body, content_type = amap.get_bytes(url)
        if not body or not content_type.startswith("image/"):
            raise amap.AmapError("静态地图返回异常")
        return body

    body, reason = amap.try_capability("static", "Web服务", api, title, fetch, lambda b: f"{len(b) // 1024} KB",
                                       failure_cache=("fail", api, cache_key) if amap.near_demo(center, 3200) else None)
    if body:
        result = (body, zoom, center)
        with _STATIC_LOCK:
            _STATIC_CACHE[cache_key] = result
            if len(_STATIC_CACHE) > 60:
                _STATIC_CACHE.pop(next(iter(_STATIC_CACHE)))
        return result
    recorded = _recorded_basemap(center, zoom) if allow_recorded else None
    if recorded is not None:
        amap.note("离线快照", api, title, "录制底图", source="snapshot", fallback=amap._recorded(reason))
        return recorded
    amap.note("本地模型", api, title, "无可用底图", ok=False, fallback=f"{reason}，该位置无录制底图")
    raise amap.AmapError(reason)


def _place_query(key: str | None, keywords: str, api: str, title: str, params: dict,
                 field: str, district_field: str) -> list[dict]:
    reason = ""
    if key:
        def fetch():
            data = amap.web_json(api, dict(params, key=key, keywords=keywords))
            rows = []
            for item in data.get(field) or []:
                loc = item.get("location")
                if isinstance(loc, str) and "," in loc and (item.get("name") or field == "pois"):
                    rows.append({"name": str(item.get("name") or keywords), "district": item.get(district_field) or "",
                                 "address": item.get("address") if isinstance(item.get("address"), str) else "",
                                 "location": loc})
            return rows[:8]

        rows, reason = amap.try_capability("search", "Web服务", api, title, fetch, lambda v: f"{len(v)} 个地点")
        if rows:
            return rows
        if (params.get("city") not in (None, "", "北京", "北京市", "010", "110000", "110105") or
                (params.get("location") and not amap.near_demo(params["location"], 3200))):
            amap.note("本地模型", api, title, "无可用结果", ok=False, fallback=f"{reason}，该位置无录制数据")
            return []
    rows = _offline_places(keywords)
    amap.note("离线快照", api, title, f"{len(rows)} 个地点", source="snapshot", ok=bool(rows),
              fallback=amap._recorded(reason) if reason else "")
    return rows


def place_tips(key: str | None, keywords: str, city: str = "") -> list[dict]:
    params = {"datatype": "poi"}
    if city:
        params["city"] = city
    return _place_query(key, keywords, "v3/assistant/inputtips", "地点输入提示", params, "tips", "district")


def place_search(key: str | None, keywords: str, city: str = "", location: str = "") -> list[dict]:
    params = {"offset": 8, "page": 1, "extensions": "base"}
    if city:
        params["city"] = city
    if location:
        amap.point(location)
        params["location"] = location
    return _place_query(key, keywords, "v3/place/text", "地点关键字搜索", params, "pois", "adname")


def _offline_places(keywords: str) -> list[dict]:
    """离线模式：只在录制的演示数据（锚点、驿站、周边地标）里检索。"""
    snap = amap.snapshot()
    meta = snap.get("meta") or {}
    pool: dict[str, dict] = {}
    for a in meta.get("anchors") or []:
        if a.get("poi"):
            pool[a["poi"]] = {"name": a["poi"], "location": a["location"], "address": a.get("address", ""),
                              "district": "演示数据"}
    for s in meta.get("stations") or []:
        pool[s["name"]] = {"name": s["name"], "location": s["location"], "address": "", "district": "演示数据"}
    for entry in snap.get("around") or []:
        for p in entry.get("pois") or []:
            if p.get("name") and p.get("location"):
                pool.setdefault(p["name"], {"name": p["name"], "location": p["location"],
                                            "address": p.get("address") or "", "district": "演示数据"})
    words = [w for w in keywords.replace("，", " ").split() if w]
    hits = [v for k, v in pool.items() if all(w in k for w in words)] if words else []
    return hits[:8]


# ── HTTP ──────────────────────────────────────────────────
class Handler(BaseHTTPRequestHandler):
    server_version = f"guitu-radar/{VERSION}"

    def _session_headers(self) -> None:
        sid = getattr(self, "session_id", "")
        if sid:
            https = self._request_is_https()
            secure = "; Secure" if https else ""
            self.send_header("Set-Cookie", f"guitu_session={sid}; Path=/; Max-Age={SESSION_TTL}; HttpOnly; SameSite=Lax{secure}")

    def _request_is_https(self) -> bool:
        return isinstance(self.connection, ssl.SSLSocket) or (
            _trusted_peer(self.client_address[0]) and
            self.headers.get("X-Forwarded-Proto", "").split(",")[-1].strip().lower() == "https")

    def _send_json(self, payload, status: int = 200, headers: dict | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8", {"Cache-Control": "no-store", **(headers or {})})

    def _send_bytes(self, body: bytes, content_type: str, headers: dict | None = None) -> None:
        self._send(200, body, content_type, headers)

    def _send(self, status: int, body: bytes, content_type: str, headers: dict | None = None) -> None:
        global _REQUEST_COUNT
        request_id = secrets.token_hex(6)
        with _REQUEST_LOCK:
            _REQUEST_COUNT += 1
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        response_headers = {
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "strict-origin-when-cross-origin",
            "Content-Security-Policy-Report-Only": CONTENT_SECURITY_POLICY_REPORT_ONLY,
            "X-Request-Id": request_id,
            "X-Guitu-Version": VERSION,
        }
        if self._request_is_https():
            response_headers["Strict-Transport-Security"] = "max-age=31536000"
        self._session_headers()
        response_headers.update(headers or {})
        for name, value in response_headers.items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_file(self, file_path: str, cache: str = "no-cache") -> None:
        if not os.path.isfile(file_path):
            self._send_json({"error": "文件不存在"}, 404)
            return
        ext = os.path.splitext(file_path)[1].lower()
        with open(file_path, "rb") as fh:
            body = fh.read()
        self._send_bytes(body, CONTENT_TYPES.get(ext, "application/octet-stream"), {"Cache-Control": cache})

    def _drain_body(self, limit: int = 65_536) -> None:
        if self.headers.get("Transfer-Encoding"):
            return
        lengths = self.headers.get_all("Content-Length") or []
        if len(lengths) != 1:
            return
        raw_length = lengths[0].strip()
        if not raw_length.isascii() or not raw_length.isdigit():
            return
        length = int(raw_length)
        if 0 < length <= limit:
            self.rfile.read(length)

    def _body(self) -> dict:
        if self.headers.get("Transfer-Encoding"):
            raise ValueError("unsupported_transfer_encoding")
        lengths = self.headers.get_all("Content-Length") or []
        if len(lengths) > 1:
            raise ValueError("invalid_content_length")
        if not lengths:
            raise ValueError("request_body_required")
        raw_length = lengths[0].strip()
        if raw_length.startswith("-") and raw_length[1:].isascii() and raw_length[1:].isdigit():
            raise ValueError("request_body_too_large_or_invalid_length")
        if not raw_length.isascii() or not raw_length.isdigit():
            raise ValueError("invalid_content_length")
        length = int(raw_length)
        path = urlparse(self.path).path.rstrip("/") or "/"
        limit = 400_000 if path == "/api/guard/photo" else (65_536 if PUBLIC_DEMO else 1_000_000)
        if path in LAB_POST or path == "/mcp":
            limit = 32_768
        if length > limit:
            # 先读掉小幅超限的内容再报错，否则连接会被重置，客户端看不到 400。
            self._drain_body()
            raise ValueError("request_body_too_large_or_invalid_length")
        if not length:
            raise ValueError("request_body_required")
        raw_bytes = self.rfile.read(length)
        if len(raw_bytes) != length:
            raise ValueError("incomplete_request_body")
        try:
            raw = raw_bytes.decode("utf-8")
            data = json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError, RecursionError) as exc:
            raise ValueError("invalid_json: expected UTF-8 JSON") from exc
        if not isinstance(data, dict):
            raise ValueError("invalid_body: expected a JSON object")
        return data

    def log_message(self, fmt: str, *args) -> None:
        path, _, query = getattr(self, "path", "").partition("?")
        path = path.rstrip("/")
        if path in LAB_GET or path in LAB_POST or path == "/mcp" or path == "/api/guard/state" or (path == "/elder" and query):
            return
        sys.stdout.write("  · %s\n" % (fmt % args))

    def _method_not_allowed(self, allowed: str) -> None:
        self._send_json({"error": f"这个接口只接受 {allowed}", "allow": allowed}, 405, {"Allow": allowed})

    def _client_ip(self) -> str:
        peer = self.client_address[0]
        if _trusted_peer(peer):
            last = self.headers.get("X-Forwarded-For", "").split(",")[-1].strip()
            try:
                return str(ipaddress.ip_address(last))
            except ValueError:
                pass
        return peer

    def _rate_limited(self, path: str, offline: bool) -> bool:
        lab_request = path in LAB_GET or path in LAB_POST or path == "/mcp"
        if not lab_request and (offline or (path not in EXTERNAL_ROUTES and not path.startswith("/_AMapService/"))):
            return False
        retry = _retry_after(("lab:" if lab_request else "") + self._client_ip())
        if retry:
            self._send_json({"error": "操作有点快，请稍等几秒再试", "retryAfter": retry}, 429,
                            {"Retry-After": str(retry)})
        return bool(retry)

    @contextmanager
    def _session(self, enabled: bool, pair: str | None = None):
        if not PUBLIC_DEMO or not enabled:
            yield True
            return
        with _visit(_cookie(self.headers), pair) as (sid, lock):
            self.session_id = sid
            try:
                if not sid:
                    yield False
                    return
                with lock, guard.bind_state_file(_session_path(sid), lock, public=True), quota.visitor(sid, self._client_ip()):
                    yield True
            finally:
                self.session_id = ""

    def _traced_json(self, call) -> None:
        amap.begin_trace()
        try:
            data = call()
        finally:
            trace = amap.end_trace()
        self._send_json(dict(data, trace=trace))

    def _lab(self, path, body):
        if path == "/api/lab/wri":
            self._send_json(lab.wri(body))
            return
        # 只在读取守护状态时占用会话锁，拉取空间信息和本地推演均在锁外。
        ip = self._client_ip()
        if path == "/api/guard/heat":
            with self._session(True):
                sid = getattr(self, "session_id", "") or "local"
                state = guard.snapshot()
            self.session_id = sid if PUBLIC_DEMO else ""
            self._send_json(lab.heat(state, sid))
            return
        with _visit(_cookie(self.headers)) if PUBLIC_DEMO else nullcontext(("local", None)) as (sid, _):
            self.session_id = sid if PUBLIC_DEMO else ""
            if path == "/api/lab/presets":
                self._send_json(dict(presets=lab.catalog(), budget=quota.lab_budget(sid, ip), live=not runtime()[1]))
            elif path == "/api/lab/preset":
                scene = lab.preset(sid, body.get("id"))
                self._send_json(scene or {"error": "未找到录制场景"}, 200 if scene else 404)
            elif path == "/api/lab/update":
                try:
                    token = body.get("sceneId")
                    self._send_json(lab.result(lab.recall(sid, token), token, body, reuse="沿用原场景"))
                except lab.Expired as exc:
                    self._send_json(dict(error=str(exc), expired=True), 410)
            else:
                try:
                    self._send_json(lab.run(sid, ip, body, runtime()[0]))
                except quota.LabLimit as exc:
                    self._send_json(dict(error=str(exc), budget=quota.lab_budget(sid, ip)), 429)
                except RuntimeError:
                    self._send_json(dict(error="实时服务不可用，请选择录制城市"), 503)

    def do_GET(self) -> None:
        try:
            parsed = urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            if path in POST_ROUTES:
                self._method_not_allowed("POST")
                return
            query = {k: v[0] for k, v in parse_qs(parsed.query, keep_blank_values=True, max_num_fields=100).items()}
            if path in LAB_GET:
                if not self._rate_limited(path, False):
                    if self.headers.get("Transfer-Encoding") or self.headers.get("Content-Length", "0") != "0":
                        raise ValueError("GET 不接受请求体")
                    self._lab(path, query)
                return
            if path == "/api/guard/card" and query.get("share"):
                token = query["share"][:64]
                with _card_session(token, self._client_ip()) as valid:
                    if not valid:
                        self._send_json({"ready": False, "error": "此协查链接已撤回或不存在"}, 404)
                        return
                    self._get(path, {**query, "shared": "1"})
                return
            # 在入口页面发 Cookie，确保画中画与页面脚本第一次访问 API 时已共享会话。
            bind = path in PAGES or path in EXTERNAL_ROUTES or path.startswith("/api/guard/") or path in ("/api/config", "/api/quota")
            pair = query.get("s") if path == "/elder" else None
            if PUBLIC_DEMO and bind and pair is not None:
                retry = _retry_after(self._client_ip())
                if retry:
                    self._send_json({"error": "配对操作有点快，请稍后再试"}, 429, {"Retry-After": str(retry)})
                    return
            if PUBLIC_DEMO and path == "/elder" and pair is not None:
                if not _pair_session(pair):
                    self._send(404, "配对链接已失效，请在守护指挥台生成新链接。".encode(),
                               "text/plain; charset=utf-8", {"Cache-Control": "no-store"})
                    return
                self._get(path, {})
                return
            with self._session(bind) as valid:
                with quota.demo_visitor_budget() if PUBLIC_DEMO and query.get("demo") == "1" else nullcontext():
                    self._get(path, query)
        except SessionFull:
            self._send_json({"error": "演示访问较多，请稍后再试"}, 503)
        except (ValueError, TypeError) as exc:
            self._send_json({"error": f"参数不对：{exc}"}, 400)
        except (ConnectionError, TimeoutError):
            return
        except Exception:
            self._send_json({"error": "服务器内部错误"}, 500)

    def do_HEAD(self) -> None:
        self.do_GET()

    def _get(self, path: str, query: dict) -> None:
        if path.startswith("/_AMapService/"):
            self._proxy_amap_service(path, urllib.parse.urlsplit(self.path).query)
            return
        if path in PAGES:
            self._send_file(os.path.join(WEB_DIR, PAGES[path]), "no-store" if PUBLIC_DEMO else "no-cache")
            return
        if path == "/sw.js":
            self._send_file(os.path.join(WEB_DIR, "sw.js"))
            return
        if path == "/manifest.webmanifest":
            self._send_file(os.path.join(WEB_DIR, "manifest.webmanifest"))
            return
        if path == "/favicon.ico":
            self._send_file(os.path.join(WEB_DIR, "icons", "icon-192.png"), "max-age=86400")
            return
        if path == "/api/helper/state":
            token = str(query.get("token") or "")[:64]
            with _helper_session(token, self._client_ip()) as valid:
                payload = guard.helper_view(token) if valid else {"ready": False, "error": "链接无效或已过期"}
                self._send_json(payload, 200 if payload.get("ready") else 404)
            return
        if path.startswith("/web/"):
            target = os.path.normpath(os.path.join(WEB_DIR, path[len("/web/"):]))
            if not target.startswith(WEB_DIR + os.sep):
                self._send_json({"error": "非法路径"}, 400)
                return
            self._send_file(target)
            return

        key, offline = runtime()
        if self._rate_limited(path, offline):
            return
        if path == "/api/config":
            cfg = load_config()
            meta = amap.snapshot_meta()
            self._send_json({
                "version": VERSION,
                "mode": "mock" if offline else "live",
                "publicDemo": PUBLIC_DEMO,
                "realLocationMode": bool(guard.snapshot().get("real_location_mode")),
                "keyReady": bool(web_key()),
                "jsKey": str(cfg.get("amap_js_key") or "").strip(),
                "serviceHost": "/_AMapService" if not offline and str(cfg.get("amap_js_security_code") or "").strip() else "",
                "origin": meta.get("home") or DEMO_HOME,
                "demo": {
                    "home": meta.get("home") or DEMO_HOME,
                    "homeName": meta.get("home_name") or "演示小区",
                    "recordedAt": meta.get("recorded_at") or "",
                    "basemap": meta.get("basemap") or {},
                    "basemapWide": meta.get("basemap_wide") or {},
                    "simPath": meta.get("sim_path") or [],
                    "anchors": meta.get("anchors") or [],
                    "stations": meta.get("stations") or [],
                    "radius": meta.get("radius") or 800,
                    "routeToAnchor": meta.get("route_to_anchor") or {},
                },
            })
            return
        if path == "/api/health":
            payload = {"ok": True, "version": VERSION}
            if str(query.get("detail") or "").lower() in {"1", "true", "yes"}:
                payload.update(_health_detail(key, offline))
            self._send_json(payload)
            return
        if path == "/api/capabilities":
            self._send_json(capabilities.payload())
            return
        if path == "/api/guard/state":
            self._send_json(self._ensure_state(key, offline))
            return
        if path == "/api/guard/taxi":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode"):
                self._send_json({"error": "真实定位试用期间该操作已停用"}, 409)
                return
            snap = self._ensure_state(key, offline) if PUBLIC_DEMO else guard.snapshot()

            elder = (snap.get("elder") or {}).get("location")
            home = (snap.get("home") or {}).get("location")
            if not (elder and home):
                self._send_json({"error": "守护未开启"}, 400)
                return
            
            amap.begin_trace()
            try:
                taxi = amap.taxi_uri(key, elder, home, "老人当前位置", snap["home"].get("name") or "家", offline)
                drive = amap.driving(key, elder, home, offline)
            finally:
                trace = amap.end_trace()
            drive.setdefault("text", f"驾车约 {drive['distance_m'] / 1000:.1f} 公里 · 约 {max(1, round(drive['duration_s'] / 60))} 分钟")
            self._send_json(dict(taxi, drive=drive, trace=trace))
            return
        if path == "/api/guard/navi":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode"):
                self._send_json({"error": "真实定位试用期间该操作已停用"}, 409)
                return
            snap = self._ensure_state(key, offline) if PUBLIC_DEMO else guard.snapshot()

            elder = (snap.get("elder") or {}).get("location")
            if not elder:
                self._send_json({"error": "守护未开启"}, 400)
                return
            self._traced_json(lambda: amap.navi_uri(key, elder, offline))
            return
        if path == "/api/guard/track":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode"):
                self._send_json({"error": "真实定位试用期间该操作已停用"}, 409)
                return
            self._traced_json(lambda: guard.corrected_track(key, offline))

            return
        if path == "/api/guard/card":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode") and not query.get("shared"):
                self._send_json({"ready": False, "error": "真实定位试用不生成对外协查卡"}, 409)
                return
            if not query.get("shared"):
                self._ensure_state(key, offline)
            if offline:
                self._send_json(guard.card(key, True, str(query.get("share") or "")))
            else:
                self._traced_json(lambda: guard.card(key, False, str(query.get("share") or "")))
            return
        if path in ("/api/mcp/tools", "/api/guard/mcp_tools"):
            amap.begin_trace()
            try:
                tools = amap.mcp_tools(key)
            finally:
                trace = amap.end_trace()
            source = trace[-1]["source"] if trace else "snapshot"
            payload = {"tools": tools, "source": source}
            if not offline:
                payload["trace"] = trace
            self._send_json(payload)
            return
        if path == "/api/quota":
            self._send_json(quota.snapshot())
            return
        if path == "/api/demo/story":
            self._send_json(guard.demo_story())
            return
        if path in ("/api/demo/basemap", "/api/demo/basemap_wide"):
            name = "demo_basemap.png" if path.endswith("basemap") else "demo_basemap_wide.png"
            self._send_file(os.path.join(DATA_DIR, name), "max-age=3600")
            return
        if path in ("/api/place/tips", "/api/place/search"):
            words = (query.get("keywords") or "").strip()[:100]
            city = query.get("city", "")

            def places():
                rows = []
                if words:
                    if path.endswith("/tips"):
                        rows = place_tips(key, words, city)
                    else:
                        rows = place_search(key, words, city, query.get("location", ""))
                return {"results": rows, "offline": offline}

            if offline:
                self._send_json(places())
            else:
                self._traced_json(places)
            return
        if path == "/api/place/reverse":
            location = _map_coordinate(query.get("location"), None)
            if offline:
                self._send_json(amap.regeo(key, location, True))
            else:
                self._traced_json(lambda: amap.regeo(key, location, False))
            return
        self._send_json({"error": "接口不存在"}, 404)

    def _ensure_state(self, key: str | None, offline: bool) -> dict:
        snap = guard.snapshot()
        mode = "mock" if offline else "live"
        meta = amap.snapshot_meta()
        demo_home = meta.get("home") or DEMO_HOME
        if PUBLIC_DEMO:
            if snap.get("ready") and snap.get("real_location_mode"):
                if mode == "live" and snap.get("mode") == "live":
                    if snap.get("service_degraded"):
                        state = guard.load_state()
                        state["service_degraded"] = False
                        guard.save_state(state)
                        return guard.snapshot()
                    return snap
                # Runtime degraded during an opted-in trial: retain private household data and
                # report the degraded service instead of silently replacing it with demo state.
                if mode != "live":
                    state = guard.load_state()
                    state["service_degraded"] = True
                    guard.save_state(state)
                    return guard.snapshot()
            if snap.get("ready") and snap.get("mode") == mode and snap["home"].get("location") == amap.fmt(*amap.point(demo_home)):
                return snap
            return guard.setup(demo_home, key=key, offline=offline, home_locked=True,
                               radius=int(meta.get("radius") or guard.DEFAULT_RADIUS), initial_demo=True)
        if snap.get("ready") and snap.get("mode") == mode:
            return snap
        home = demo_home if offline else (snap.get("home") or {}).get("location") or str(load_config().get("origin") or DEMO_HOME)
        name = "家" if offline else (snap.get("home") or {}).get("name") or "家"
        return guard.setup(home, key=key, offline=offline, home_name=name,
                           radius=int((snap.get("home") or {}).get("radius") or meta.get("radius") or 800))

    # ── POST ──────────────────────────────────────────────
    def do_POST(self) -> None:
        try:
            path = urlparse(self.path).path.rstrip("/") or "/"
            self.connection.settimeout(5)
            if path.startswith("/_AMapService/"):
                self._proxy_amap_service(path, urlparse(self.path).query, self._raw_body())
                return
            if path == "/mcp":
                if self._rate_limited(path, False):
                    return
                origin = self.headers.get("Origin", "").strip()
                if origin:
                    scheme = self.headers.get("X-Forwarded-Proto", "").split(",", 1)[0].strip().lower()
                    if scheme not in ("http", "https"):
                        scheme = "https" if isinstance(self.connection, ssl.SSLSocket) else "http"
                    if not _origin_allowed(origin, self.headers.get("Host", ""), PUBLIC_DEMO, scheme):
                        self._send_json({"error": "Origin 不被允许"}, 403)
                        return
                body = self._body()
                status, payload = mcp_server.handle(body, owner=_cookie(self.headers) or "mcp")
                if status == 202:
                    self._send(202, b"", "application/json; charset=utf-8")
                elif payload is None:
                    self._send(status, b"", "application/json; charset=utf-8")
                else:
                    self._send_json(payload, status)
                return
            if path in GET_ROUTES:
                self._drain_body()
                self._method_not_allowed("GET")
                return
            if path not in POST_ROUTES:
                self._drain_body()
                self._send_json({"error": "not_found"}, 404)
                return
            if path in LAB_POST:
                if not self._rate_limited(path, False):
                    self._lab(path, self._body())
                return
            body = self._body()
            if path == "/api/session/pair/redeem":
                retry = _retry_after(self._client_ip())
                if retry:
                    self._send_json({"error": "配对操作有点快，请稍后再试"}, 429, {"Retry-After": str(retry)})
                    return
                sid = _pair_session(str(body.get("code") or ""), consume=True)
                if not sid:
                    self._send_json({"error": "配对链接已失效，请在守护指挥台生成新链接。"}, 404)
                    return
                self.session_id = sid
                try:
                    self._send_json({"ok": True})
                finally:
                    self.session_id = ""
                return
            if path == "/api/guard/simulate":
                if set(body) - {"action"}:
                    raise ValueError("invalid_simulate_parameters: only action is supported")
                action = body.get("action")
                if not isinstance(action, str) or action not in ("reset", "step", "back", "return"):
                    raise ValueError("invalid_action: expected reset, step, back, or return")
            key, offline = runtime()
            if path == "/api/helper/action":
                token = str(self.headers.get("X-Helper-Token") or "")[:64]
                action = str(body.get("action") or "")
                with _helper_session(token, self._client_ip()) as valid:
                    result = guard.helper_action(token, action) if valid else {"ready": False, "error": "链接无效或已过期"}
                    self._send_json(result, 200 if result.get("ready") else 404)
                return
            with self._session(True):
                if not self._rate_limited(path, offline):
                    self._post(path, body, key, offline)
        except SessionFull:
            self._send_json({"error": "演示访问较多，请稍后再试"}, 503)
        except (ValueError, TypeError, IndexError, OverflowError) as exc:
            self._send_json({"error": f"参数不对：{exc}"}, 400)
        except (ConnectionError, TimeoutError):
            return
        except Exception as exc:
            self._send_json({"error": "服务器内部错误" if path in LAB_POST or path == "/mcp"
                             else f"outer: {type(exc).__name__}: {exc}"}, 500)

    def _raw_body(self) -> bytes:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length < 0 or length > 1_000_000:
            raise ValueError("请求体过大或长度无效")
        return self.rfile.read(length) if length else b""

    def _proxy_amap_service(self, path: str, query: str, body: bytes = b"") -> None:
        if FORCE_MOCK or runtime()[1]:
            self._send_json({"error": "离线演示不转发高德 JS API 请求"}, 503)
            return
        if path == "/_AMapService/v3/log/init":
            # JS API 的埋点（以 <script> 加载）：本地应答空脚本，不转发，也避免控制台报 404
            self._send(200, b"", "application/javascript; charset=utf-8", {"Cache-Control": "no-store"})
            return
        if not re.fullmatch(r"/_AMapService/(?:v3/vectormap|v4/map/styles(?:/(?:style|pixel))?)", path):
            self._send_json({"error": "不支持的高德服务路径"}, 404)
            return
        cfg = load_config()
        security_code = str(cfg.get("amap_js_security_code") or "").strip()
        js_key = str(cfg.get("amap_js_key") or "").strip()
        if not security_code or not js_key:
            self._send_json({"error": "未配置高德 JS API Key 或安全密钥"}, 503)
            return
        if self._rate_limited(path, False):
            return
        try:
            params = urllib.parse.parse_qsl(query, keep_blank_values=True, max_num_fields=50)
            body_params = []
            if body:
                if self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower() != "application/x-www-form-urlencoded":
                    self._send_json({"error": "代理仅接受表单请求体"}, 400)
                    return
                body_params = urllib.parse.parse_qsl(body.decode("utf-8"), keep_blank_values=True, max_num_fields=50)
            keys = [value for name, value in params + body_params if name.lower() == "key"]
            if len(keys) != 1 or not secrets.compare_digest(keys[0], js_key):
                self._send_json({"error": "仅允许本服务配置的 JS API Key"}, 403)
                return
            params = [(name, value) for name, value in params if name.lower() not in ("jscode", "key")]
            params.extend((("key", js_key), ("jscode", security_code)))
            body = urllib.parse.urlencode([(name, value) for name, value in body_params
                                           if name.lower() not in ("jscode", "key")]).encode("utf-8")
            upstream_path = path.removeprefix("/_AMapService")
            host = "https://webapi.amap.com" if upstream_path.startswith("/v4/map/styles") else "https://restapi.amap.com"
            url = host + upstream_path + "?" + urllib.parse.urlencode(params, doseq=True)
            request = urllib.request.Request(url, data=body or None, method=self.command,
                                             headers={"User-Agent": f"guitu-radar/{VERSION}",
                                                      "Content-Type": "application/x-www-form-urlencoded"})
            try:
                with urllib.request.urlopen(request, timeout=8) as response:
                    status = response.status
                    content_type = response.headers.get("Content-Type", "application/json; charset=utf-8")
                    result = response.read(4_000_001)
            except urllib.error.HTTPError as exc:
                status = exc.code
                content_type = exc.headers.get("Content-Type", "application/json; charset=utf-8")
                result = exc.read(4_000_001)
            if len(result) > 4_000_000:
                self._send_json({"error": "高德地图服务响应过大"}, 502)
                return
            self._send(status, result, content_type, {"Cache-Control": "no-store"})
        except (ValueError, urllib.error.URLError, TimeoutError, OSError):
            self._send_json({"error": "高德地图服务代理暂不可用"}, 502)

    def _post(self, path: str, body: dict, key: str | None, offline: bool) -> None:
        if path == "/api/session/pair":
            sid = getattr(self, "session_id", "")
            if sid:
                self._send_json(_pair_link(sid))
            else:
                self._send_json({"error": "配对仅在公开演示中启用"}, 404)
            return
        if path == "/api/static_map":
            if not key:
                self._send_json({"error": "未配置高德 Key（离线模式请用 /api/demo/basemap）"}, 400)
                return
            amap.begin_trace()
            try:
                real_trial = PUBLIC_DEMO and guard.snapshot().get("real_location_mode")
                image, zoom, center = fetch_static_map(key, body, allow_recorded=not real_trial)
            except amap.AmapError as exc:
                self._send_json({"error": str(exc), "trace": amap.current_trace().to_list()}, 502)
                return
            finally:
                trace = amap.end_trace()
            self._send_bytes(image, "image/png", {"X-Map-Zoom": str(zoom), "X-Map-Center": center,
                                                  "X-Map-Source": trace[-1]["source"],
                                                  "X-Map-Trace": urllib.parse.quote(json.dumps(trace, ensure_ascii=False)),
                                                  "Cache-Control": "no-store"})
            return
        if path == "/api/guard/photo":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode"):
                self._send_json({"error": "真实定位试用期间该操作已停用"}, 409)
                return
            try:

                result = guard.save_card_photo(str(body.get("photo") or "") or None)
            except ValueError as exc:
                self._send_json({"error": str(exc)}, 400)
                return
            self._send_json(result)
            return
        if path == "/api/guard/card/publish":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode"):
                self._send_json({"error": "真实定位试用不生成对外协查卡"}, 409)
                return
            self._send_json(guard.publish_card(), 200)
            return
        if path == "/api/guard/card/revoke":
            self._send_json(guard.revoke_card())
            return
        if path == "/api/guard/experience":
            if not PUBLIC_DEMO:
                self._send_json({"error": "真实定位试用仅在隔离演示会话中启用"}, 404)
                return
            action = str(body.get("action") or "")
            def reset_experience_to_demo():
                meta = amap.snapshot_meta()
                home = meta.get("home") or DEMO_HOME
                guard.setup(home, key=key, offline=offline,
                            home_name=meta.get("home_name") or "\u6f14\u793a\u5c0f\u533a",
                            radius=int(meta.get("radius") or guard.DEFAULT_RADIUS), phrase=guard.DEFAULT_PHRASE,
                            profile=guard.DEFAULT_PROFILE, family=guard.DEFAULT_FAMILY,
                            anchors=meta.get("anchors") or [], home_locked=True, reset_demo=True, initial_demo=True)
                state = guard.load_state()
                recorded_weather = (amap.snapshot().get("weather") or {}).get("data") or {}
                state["real_location_mode"] = False
                state["service_degraded"] = False
                state["weatherMode"] = "scene"
                state["weatherInfo"] = {
                    "mode": "scene",
                    "used": {**recorded_weather, "source": "snapshot", "label": "12-06 17:09 \u9ad8\u5fb7\u5929\u6c14\u5f55\u5236"},
                    "live": None,
                    "liveAvailable": not offline,
                    "liveNote": "\u79bb\u7ebf\u56de\u653e\u6a21\u5f0f\u53ea\u6709 12-06 \u5f55\u5236\u5929\u6c14" if offline else "\u70b9\u300c\u4eca\u65e5\u5929\u6c14\u300d\u67e5\u8be2\u9ad8\u5fb7\u5b9e\u65f6\u5929\u6c14",
                }
                state["weather"] = recorded_weather
                state.pop("experience_started_ts", None)
                state.pop("real_location_attempt", None)
                guard.save_state(state)
                return guard.snapshot()
            if action == "cancel_real":
                attempt_id = str(body.get("attemptId") or "")
                if set(body) != {"action", "attemptId"} or not re.fullmatch(r"[A-Za-z0-9_-]{16,64}", attempt_id):
                    raise ValueError("invalid_real_location_attempt")
                session_id = getattr(self, "session_id", "")
                _mark_real_attempt_cancelled(session_id, attempt_id)
                current = guard.load_state() or {}
                if current.get("real_location_mode") and current.get("real_location_attempt") == attempt_id:
                    result = reset_experience_to_demo()
                else:
                    result = guard.snapshot()
                result["cancelled"] = True
                result["cancelledAttemptId"] = attempt_id
                self._send_json(result)
                return
            if action == "real":
                attempt_id = str(body.get("attemptId") or "")
                if not re.fullmatch(r"[A-Za-z0-9_-]{16,64}", attempt_id):
                    raise ValueError("invalid_real_location_attempt")
                session_id = getattr(self, "session_id", "")
                if _real_attempt_was_cancelled(session_id, attempt_id):
                    self._send_json({"ready": True, "real_location_mode": False,
                                     "cancelled": True, "cancelledAttemptId": attempt_id})
                    return
                if guard.snapshot().get("real_location_mode"):
                    self._send_json({"error": "\u771f\u5b9e\u5b9a\u4f4d\u8bd5\u7528\u5df2\u5f00\u542f\uff1b\u5982\u9700\u91cd\u65b0\u8bbe\u7f6e\uff0c\u8bf7\u5148\u9000\u51fa\u5230\u5f55\u5236\u6f14\u793a"}, 409)
                    return
                if set(body) - {"action", "attemptId", "homeLocation", "coordSystem", "accuracy", "elderName", "elderCall",
                                "familyName", "familyRelation", "familyPhone"}:
                    raise ValueError("invalid_real_location_parameters")
                if offline or not key:
                    self._send_json({"error": "当前服务器未启用实时定位能力"}, 503)
                    return
                accuracy = _num(body.get("accuracy"))
                if accuracy is None or accuracy < 0 or accuracy > 250:
                    self._send_json({"error": "家位置定位精度较低，请到室外或窗边重试（需要 250 米以内）"}, 400)
                    return
                home = _map_coordinate(body.get("homeLocation"), body.get("coordSystem"))
                profile = {name: "" for name in guard.DEFAULT_PROFILE}
                family = {name: "" for name in guard.DEFAULT_FAMILY}
                profile["name"] = str(body.get("elderName") or "老人")[:12]
                profile["call"] = str(body.get("elderCall") or "家人")[:6]
                family["name"] = str(body.get("familyName") or "家人")[:12]
                family["relation"] = str(body.get("familyRelation") or "家属")[:6]
                family["phone"] = re.sub(r"[^0-9+]", "", str(body.get("familyPhone") or ""))[:20]
                # Establish this visitor's household state locally first. Never reuse
                # the public read-only demo geofence or store a precise home there.
                guard.setup(home, key=None, offline=True, home_name="家", radius=800,
                            phrase="家人会在手机上查看您的位置。如需帮助，请按下求助按钮。",
                            profile=profile, family=family, anchors=[], home_locked=True, reset_demo=True)
                state = guard.load_state()
                state["mode"] = "live"
                state["real_location_mode"] = True
                state["real_location_attempt"] = attempt_id
                state["service_degraded"] = False
                state["experience_started_ts"] = time.time()
                state["weatherMode"] = "live"
                state["weatherInfo"] = {"mode": "live", "used": {}, "live": None,
                                         "liveAvailable": True, "liveNote": "首次位置上报后获取当前位置天气"}
                state["weather"] = {}
                state["elder"] = {"inside": True, "distance_m": 0, "updated": "", "updated_ts": 0,
                                  "accuracy": None, "source": "waiting_for_phone"}
                state["trail"] = []
                state["trail_total"] = 0
                state["trail_truncated"] = False
                state["volunteers"] = []
                state["falcon"] = {}
                state["anchors"] = []
                state["stations"] = []
                state["candidates"] = []
                state["sim"] = {}
                state.pop("station_helper_token", None)
                state.pop("station_helper_target", None)
                state.pop("card_share", None)
                guard.save_state(state)
                self._send_json(guard.snapshot())
                return
            if action == "demo":
                if set(body) != {"action"}:
                    raise ValueError("invalid_demo_parameters")
                self._send_json(reset_experience_to_demo())
                return
            self._send_json({"error": "action 只能是 real / demo"}, 400)
            return
        if PUBLIC_DEMO:
            self._ensure_state(key, offline)
        if path == "/api/guard/weather_mode":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode"):
                self._send_json({"error": "真实定位试用不使用录制天气场景"}, 409)
                return
            mode = str(body.get("mode") or "")
            if mode not in ("scene", "live"):
                raise ValueError("mode 只能是 scene / live")
            self._ensure_state(key, offline)
            state = guard.load_state()
            if not state:
                self._send_json({"ready": False})
                return
            amap.begin_trace()
            notice = ""
            try:
                scene = amap.snapshot().get("weather") or {}
                scene_data = scene.get("data") or {}
                scene_item = {**scene_data, "source": "snapshot", "label": "12-06 17:09 高德天气录制"}
                if mode == "live" and offline:
                    live, available = None, False
                    live_note = "离线回放模式只有 12-06 录制天气"
                    mode, notice = "scene", "离线回放模式只有 12-06 录制天气，已保持场景天气"
                    used = scene_data
                elif mode == "live":
                    adcode = str((state.get("home") or {}).get("adcode") or scene.get("adcode") or "")
                    data = amap.weather(key, adcode, False, location=(state.get("elder") or {}).get("location")
                                        or (state.get("home") or {}).get("location") or "")
                    entry = amap.last_trace_entry()
                    live = amap.live_weather_item(data, entry)
                    available = live is not None
                    if available:
                        live_note, used = "", data
                    else:
                        live_note = entry.get("fallback") or "今日实况暂不可用"
                        mode, used = "scene", scene_data
                        notice = f"今日实况暂不可用（{live_note}），已保持 12-06 录制天气"
                else:
                    live = (state.get("weatherInfo") or {}).get("live")
                    available = not offline
                    live_note = "离线回放模式只有 12-06 录制天气" if offline else ""
                    used = scene_data
                    amap.note("离线快照", "weather/weatherInfo", "场景天气", "演示场景固定用 12-06 17:09 录制的高德天气，可切换为今日实况", source="snapshot")
                info = {"mode": mode, "used": live if mode == "live" else scene_item,
                        "live": live, "liveAvailable": available, "liveNote": live_note}
                result = guard.set_weather_mode(mode, info, used)
            finally:
                trace = amap.end_trace()
            self._send_json(dict(result, trace=trace, **({"notice": notice} if notice else {})))
            return
        if path == "/api/guard/setup":
            snap = guard.snapshot()
            if PUBLIC_DEMO and snap.get("real_location_mode"):
                self._send_json({"error": "真实定位试用期间不能修改家庭位置或安全区"}, 409)
                return
            home = str(body.get("homeLocation") or (snap.get("home") or {}).get("location") or "").strip()
            if PUBLIC_DEMO:
                home = amap.snapshot_meta().get("home") or DEMO_HOME
            elif home and body.get("homeLocation"):
                home = _map_coordinate(home, body.get("coordSystem"))
            if not home:
                home = (amap.snapshot_meta().get("home") or DEMO_HOME) if offline else \
                    str(load_config().get("origin") or DEMO_HOME)
            amap.point(home)   # 校验格式
            result = guard.setup(
                home, key=key, offline=offline,
                home_name=str(body.get("homeName") or (snap.get("home") or {}).get("name") or "家")[:20],
                radius=int(body.get("radius") or (snap.get("home") or {}).get("radius") or guard.DEFAULT_RADIUS),
                phrase=(str(body["phrase"]).strip()[:80] or None) if body.get("phrase") else None,
                home_locked=True if PUBLIC_DEMO else bool(body["homeLocked"]) if "homeLocked" in body else None,
                profile=_clean_dict(body.get("profile"), 60),
                family=_clean_dict(body.get("family"), 30),
                anchors=_clean_anchors(body.get("anchors")) if PUBLIC_DEMO else (
                    body.get("anchors") if isinstance(body.get("anchors"), list) else None),
                reset_demo=bool(body.get("resetDemo")),
            )
            self._send_json(result)
            return
        if path == "/api/guard/profile":
            real_trial = PUBLIC_DEMO and guard.snapshot().get("real_location_mode") is True
            if body.get("requireRealTrial") is True and not real_trial:
                self._send_json({"error": "\u771f\u5b9e\u5b9a\u4f4d\u8bd5\u7528\u5df2\u7ed3\u675f\u6216\u4f1a\u8bdd\u5df2\u8fc7\u671f\uff0c\u8bf7\u91cd\u65b0\u5f00\u542f\u540e\u518d\u4fdd\u5b58"}, 409)
                return
            if real_trial and set(body) - {"profile", "family", "phrase", "anchors", "radius", "requireRealTrial"}:
                self._send_json({"error": "\u8bd5\u7528\u8bbe\u7f6e\u5305\u542b\u4e0d\u5141\u8bb8\u7684\u5b57\u6bb5"}, 400)
                return
            if real_trial and "radius" in body and (isinstance(body["radius"], bool) or not isinstance(body["radius"], int)):
                self._send_json({"error": "\u5b89\u5168\u533a\u534a\u5f84\u5fc5\u987b\u4e3a\u6574\u6570"}, 400)
                return
            if real_trial and "family" in body and isinstance(body["family"], dict):
                body["family"]["phone"] = re.sub(r"[^0-9+]", "", str(body["family"].get("phone") or ""))[:20]
            profile_values = _clean_dict(body.get("profile"), 60) or {}
            if real_trial:
                allowed_profile = set(guard.DEFAULT_PROFILE)
                profile_values = {k: v for k, v in profile_values.items() if k in allowed_profile}
            try:
                if real_trial and "anchors" in body:
                    _clean_anchors(body.get("anchors"))
                clean_anchors = _clean_anchors(body.get("anchors")) if PUBLIC_DEMO else (
                    body.get("anchors") if isinstance(body.get("anchors"), list) else None)
                result = guard.update_profile(
                    profile=profile_values, family=_clean_dict(body.get("family"), 30),
                    phrase=(str(body.get("phrase")).strip()[:80] if "phrase" in body else None),
                    anchors=clean_anchors,
                    radius=int(body["radius"]) if real_trial and "radius" in body else None)
            except (ValueError, TypeError, AttributeError) as exc:
                self._send_json({"error": str(exc) or "\u914d\u7f6e\u5185\u5bb9\u65e0\u6548"}, 400)
                return
            except Exception as exc:
                import traceback
                traceback.print_exc()
                self._send_json({"error": f"profile update: {type(exc).__name__}: {exc}"}, 500)
                return
            self._send_json(result)
            return
        if path == "/api/guard/location":
            source = str(body.get("source") or "elder")[:12]
            real_location_mode = PUBLIC_DEMO and guard.snapshot().get("real_location_mode") is True
            if (PUBLIC_DEMO and not real_location_mode) or (offline and source == "elder"):
                reason = "公开演示模式的定位由一键演示控制" if PUBLIC_DEMO else "离线演示模式不接收手机定位"
                self._send_json(dict(self._ensure_state(key, offline), ignored=reason))
                return
            location = _map_coordinate(body.get("location"), body.get("coordSystem"))
            accuracy = _num(body.get("accuracy"))
            if real_location_mode and (source != "elder" or accuracy is None or accuracy < 0 or accuracy > 250):
                self._send_json({"error": "\u771f\u5b9e\u8bd5\u7528\u4ec5\u63a5\u6536\u8001\u4eba\u624b\u673a\u4e0a\u62a5\uff0c\u4e14\u5b9a\u4f4d\u7cbe\u5ea6\u9700\u5728 250 \u7c73\u4ee5\u5185"}, 400)
                return
            self._send_json(guard.handle_location(
                location, key=key, offline=offline, source=source,
                accuracy=_num(body.get("accuracy")), battery=_num(body.get("battery"))))
            return
        if path == "/api/guard/simulate":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode"):
                self._send_json({"error": "真实定位试用中已暂停录制演示；可从顶栏切回演示"}, 409)
                return
            if set(body) - {"action"}:
                raise ValueError("invalid_simulate_parameters: only action is supported")
            action = body.get("action")
            if not isinstance(action, str) or action not in ("reset", "step", "back", "return"):
                raise ValueError("invalid_action: expected reset, step, back, or return")
            with quota.demo_visitor_budget() if PUBLIC_DEMO and not offline else nullcontext():
                self._send_json(guard.simulate(action, key=key, offline=offline))
            return
        if path == "/api/guard/dispatch":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode"):
                self._send_json({"error": "真实定位试用不会联系或派遣线下人员，请家属直接联系老人"}, 409)
                return
            ids = body.get("ids") if isinstance(body.get("ids"), list) else None
            self._send_json(guard.dispatch([str(i) for i in ids] if ids else None))
            return
        if path == "/api/guard/resolve":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode"):
                self._send_json({"error": "真实定位试用期间该操作已停用"}, 409)
                return
            how = str(body.get("how") or "")

            if how not in ("found", "home"):
                raise ValueError("how 只能是 found / home")
            self._send_json(guard.resolve(how, key=key, offline=offline))
            return
        if path == "/api/guard/elder":
            action = str(body.get("action") or "")
            if action not in ("help", "home"):
                raise ValueError("action 只能是 help / home")
            self._send_json(guard.elder_action(action, key=key, offline=offline))
            return
        if path == "/api/guard/device":
            if PUBLIC_DEMO and guard.snapshot().get("real_location_mode"):
                self._send_json({"error": "真实定位试用不启用概念手表"}, 409)
                return
            action = str(body.get("action") or "")
            if action not in ("bind", "unbind", "wear", "unwear", "sos"):
                raise ValueError("action 只能是 bind / unbind / wear / unwear / sos")
            try:
                self._send_json(guard.device_action(action, key=key, offline=offline))
            except PermissionError as exc:
                self._send_json({"error": str(exc)}, 409)
            return
        if path == "/api/guard/ack":
            self._send_json(guard.ack_event(str(body.get("id") or "")))
            return
        self._send_json({"error": "接口不存在"}, 404)


def _clean_anchors(value) -> list[dict] | None:
    if not isinstance(value, list):
        return None
    anchors = []
    for item in value[:6]:
        if not isinstance(item, dict):
            raise ValueError("\u8bb0\u5fc6\u951a\u70b9\u683c\u5f0f\u65e0\u6548")
        try:
            loc = _map_coordinate(item.get("location"), None)
        except (ValueError, TypeError) as exc:
            raise ValueError("\u8bb0\u5fc6\u951a\u70b9\u5750\u6807\u65e0\u6548") from exc
        anchors.append({"id": str(item.get("id") or f"a{len(anchors) + 1}")[:20],
                        "name": str(item.get("name") or "记忆锚点")[:20], "location": loc,
                        "note": str(item.get("note") or "")[:30], "poi": str(item.get("poi") or "")[:60],
                        "address": str(item.get("address") or "")[:80]})
    return anchors


def _map_coordinate(value, system) -> str:
    lon, lat = amap.point(value)
    if not (-180 <= lon <= 180 and -90 <= lat <= 90):
        raise ValueError("经纬度超出范围")
    position = amap.fmt(lon, lat)
    if system == "WGS-84":
        return amap.wgs84_to_gcj02(position)
    if system not in (None, "", "GCJ-02"):
        raise ValueError("坐标系只能是 WGS-84 / GCJ-02")
    return position


def _num(value) -> float | None:
    try:
        number = float(value) if value is not None and value != "" else None
        return number if number is not None and math.isfinite(number) else None
    except (TypeError, ValueError):
        return None


def _clean_dict(value, limit: int) -> dict | None:
    if not isinstance(value, dict):
        return None
    return {str(k)[:20]: str(v).strip()[:limit] for k, v in list(value.items())[:24]
            if isinstance(v, (str, int, float))}


def _lan_ip() -> str:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        return sock.getsockname()[0]
    except OSError:
        return "电脑局域网IP"
    finally:
        sock.close()


def main() -> None:
    guard.set_state_file(_arg("--state"))
    key = web_key()
    mode = "离线演示（回放录制的高德真实数据）" if (FORCE_MOCK or not key) else "实时高德数据"
    lan = "--lan" in sys.argv or os.environ.get("GUITU_PUBLIC") == "1"
    https = "--https" in sys.argv or os.environ.get("GUITU_HTTPS") == "1"
    host = "0.0.0.0" if lan else "127.0.0.1"
    try:
        port = int(_arg("--port") or os.environ.get("PORT") or "8000")
    except ValueError:
        port = 8000
    try:
        server = DemoServer((host, port), Handler)
    except OSError:
        port += 1
        server = DemoServer((host, port), Handler)
    scheme = "https" if https else "http"
    if https:
        cert_path = os.path.join(BASE_DIR, "certs", "anbu-dev-cert.pem")
        key_path = os.path.join(BASE_DIR, "certs", "anbu-dev-key.pem")
        if not (os.path.isfile(cert_path) and os.path.isfile(key_path)):
            print("缺少本地 HTTPS 证书：请先运行 make_https_cert.ps1（或双击「启动手机模式.bat」自动生成）。")
            server.server_close()
            sys.exit(1)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert_path, key_path)
        server.socket = context.wrap_socket(server.socket, server_side=True)
    if not os.path.exists(amap.SNAPSHOT_PATH):
        print("  提示：缺少离线快照 data/demo_snapshot.json（运行 tools/make_snapshot.py 录制）")
    else:
        try:
            guard.demo_story()   # 开服前先算好开场页剧本（只读快照，不碰守护状态）
        except Exception as exc:  # noqa: BLE001
            print(f"  提示：开场页演示剧本生成失败：{exc}")
    print("=" * 64)
    print(f"  归途雷达 v{VERSION} · 认知障碍老人走失预防与寻回")
    print(f"  数据模式：{mode}")
    print(f"  3D 开场演示：   {scheme}://127.0.0.1:{port}/")
    print(f"  子女端指挥台：  {scheme}://127.0.0.1:{port}/guard")
    print(f"  老人端黄手环：  {scheme}://127.0.0.1:{port}/elder")
    print(f"  寻人协查卡：    {scheme}://127.0.0.1:{port}/card")
    if lan:
        print(f"  手机访问：      {scheme}://{_lan_ip()}:{port}/elder   （手机与电脑连同一个 Wi-Fi）")
    print("  停止服务：在这个窗口按 Ctrl+C")
    print("=" * 64)
    sys.stdout.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

"""归途雷达 · 高德接口配额治理

思路：本地能算的绝不调接口；必须调接口的做缓存 + 每日软上限。
配额用量落盘在 anbu/data/quota.json，能力台账落盘并按自然日维护当前窗口，历史成功跨重启保留。
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
QUOTA_PATH = os.path.join(BASE_DIR, "data", "quota.json")
_LOCK = threading.RLock()
VISITOR_DAILY_LIMIT = 16
VISITOR_RESERVED_LIMIT = 4
# IP is a high-threshold abuse guard, not a shared visitor allowance.
VISITOR_IP_DAILY_LIMIT = 200
VISITOR_MAX_IDENTITIES = 4096
VISITOR_LIMIT_REASON = "本访客今日实时额度已用完"
_VISITOR_CONTEXT = threading.local()
LAB_LIMIT = 4
LAB_IP_LIMIT = 40


class LabLimit(RuntimeError):
    pass


def lab_budget(sid: str, ip: str, *, reserve: bool = False) -> dict:
    """单独记一次实时推演。持久化时不存原始会话 ID 和地址。"""
    def digest(value):
        return hashlib.sha256(value.encode()).hexdigest()[:32]

    with _LOCK:
        day = _today()
        data = _load()
        if data.get("date") != day:
            data = {"date": day, "used": _usage_today({}, day)}
        lab = data.setdefault("lab", {})
        sessions = lab.setdefault("sessions", {})
        ips = lab.setdefault("ips", {})
        s, i = digest(sid), digest(ip)
        used = sessions.get(s, 0)
        remaining = max(0, min(LAB_LIMIT - used, LAB_IP_LIMIT - ips.get(i, 0)))
        if any(k not in d and len(d) >= VISITOR_MAX_IDENTITIES for k, d in ((s, sessions), (i, ips))):
            remaining = 0
        if reserve:
            if not remaining:
                raise LabLimit("今日实时推演额度已用完，仍可查看录制城市并调整参数。")
            used += 1
            remaining -= 1
            sessions[s] = used
            ips[i] = ips.get(i, 0) + 1
            _save(data)
        return {"runsUsed": used, "runsLimit": LAB_LIMIT, "runsRemaining": remaining}


@contextmanager
def lab_calls(limit: int = 9):
    """每个实际 HTTP 请求各占一个名额，包括 MCP 握手、发现和失败兜底。

    嵌套调用共享最外层预算，便于批量录制限制整批请求总数。
    """
    previous = getattr(_VISITOR_CONTEXT, "lab", None)
    if previous is not None:
        yield previous
        return
    counters = {"calls": 0, "limit": max(1, min(40, int(limit)))}
    _VISITOR_CONTEXT.lab = counters
    try:
        yield counters
    finally:
        _VISITOR_CONTEXT.lab = previous


class VisitorLimit(RuntimeError):
    def __init__(self):
        super().__init__(VISITOR_LIMIT_REASON)


@contextmanager
def visitor(session_id: str, ip: str):
    previous = getattr(_VISITOR_CONTEXT, "identity", None)
    _VISITOR_CONTEXT.identity = (session_id, ip)
    try:
        yield
    finally:
        _VISITOR_CONTEXT.identity = previous


@contextmanager
def demo_visitor_budget():
    previous = getattr(_VISITOR_CONTEXT, "demo", False)
    _VISITOR_CONTEXT.demo = True
    try:
        yield
    finally:
        _VISITOR_CONTEXT.demo = previous


# 每日软上限（可按需在 config.json 的 "quota" 字段覆盖）
DEFAULT_LIMITS = {
    "falcon": 300,   # 猎鹰围栏判定（次）
    "search": 150,   # 周边搜/关键字搜（次）
    "mcp": 100,      # MCP 工具调用（次）
    "route": 80,     # 路径规划（次）
    "reverse": 80,   # 逆地理编码（次）
    "weather": 80,   # 天气（次）
    "static": 150,   # 静态地图（次）
}

_LIMITS = dict(DEFAULT_LIMITS)
_SOURCES = ("live", "cache", "snapshot", "mcp", "local", "estimate")
_LEDGER_DATE = ""
_LEDGER_ROWS: dict[tuple[str, str], dict] = {}
INSTANCE_STARTED_AT = datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")


def _ledger_path() -> str:
    """跟随 QUOTA_PATH，便于测试隔离，也让 quota.json 与台账落在同一 data 目录。"""
    return os.path.join(os.path.dirname(QUOTA_PATH), "capability_ledger.json")


def _load_ledger_file() -> dict:
    try:
        with open(_ledger_path(), encoding="utf-8-sig") as fh:
            data = json.load(fh)
            return data if isinstance(data, dict) else {}
    except (json.JSONDecodeError, OSError):
        return {}


def _save_ledger_file(history: dict) -> None:
    os.makedirs(os.path.dirname(_ledger_path()), exist_ok=True)
    tmp = _ledger_path() + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump({"version": 2, "history": history}, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, _ledger_path())


def _normalize_ledger_row(row: dict, version: int) -> dict:
    normalized = dict(provider=row.get("provider", ""), api=row.get("api", ""),
                      title=row.get("title", ""), last_success_at=row.get("last_success_at"))
    for name in (*_SOURCES, "fail", "attempts", "successes", "failures"):
        try:
            normalized[name] = max(0, int(row.get(name, 0) or 0))
        except (TypeError, ValueError, OverflowError):
            normalized[name] = 0
    if version < 2:
        # Older ledgers counted cache/local results as successes. Preserve only
        # a conservative proof that at least one external success occurred.
        normalized["successes"] = int(bool(normalized["last_success_at"] and
                                           (normalized["live"] or normalized["mcp"])))
    else:
        normalized["successes"] = min(normalized["successes"], normalized["live"] + normalized["mcp"])
    if not normalized["attempts"]:
        normalized["attempts"] = sum(normalized[name] for name in _SOURCES) + normalized["fail"]
    if not normalized["failures"]:
        normalized["failures"] = normalized["fail"]
    return normalized


def _row_successes(row: dict) -> int:
    return int(row.get("successes", 0) or 0)


def configure(custom: dict | None) -> None:
    """由应用传入配额配置，配额模块不另读 Key 文件。"""
    limits = dict(DEFAULT_LIMITS)
    if isinstance(custom, dict):
        for key in limits.keys() & custom.keys():
            try:
                limits[key] = max(0, int(custom[key]))
            except (TypeError, ValueError, OverflowError):
                continue
    with _LOCK:
        _LIMITS.update(limits)


def _today() -> str:
    return datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")


def _load() -> dict:
    if not os.path.exists(QUOTA_PATH):
        return {}
    try:
        with open(QUOTA_PATH, encoding="utf-8-sig") as fh:
            data = json.load(fh)
            return data if isinstance(data, dict) else {}
    except (json.JSONDecodeError, OSError):
        return {}


def _save(data: dict) -> None:
    os.makedirs(os.path.dirname(QUOTA_PATH), exist_ok=True)
    tmp = QUOTA_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, QUOTA_PATH)


def _usage_today(data: dict, today: str) -> dict:
    if data.get("date") != today:
        return {key: 0 for key in DEFAULT_LIMITS}
    usage = data.get("used") or {}
    return {key: int(usage.get(key, 0)) for key in DEFAULT_LIMITS}


def allow(kind: str, amount: int = 1) -> bool:
    """查询额度，出网前用 claim 原子扣减。"""
    with _LOCK:
        usage = _usage_today(_load(), _today())
        return usage.get(kind, 0) + amount <= _LIMITS.get(kind, 0)


def record(kind: str, amount: int = 1) -> None:
    with _LOCK:
        today = _today()
        data = _load()
        usage = _usage_today(data, today)
        usage[kind] = usage.get(kind, 0) + amount
        update = {"date": today, "used": usage}
        if data.get("date") == today:
            for name in ("visitors", "lab"):
                if name in data:
                    update[name] = data[name]
        _save(update)


def _visitor_usage(data: dict, today: str) -> tuple[dict, dict] | None:
    identity = getattr(_VISITOR_CONTEXT, "identity", None)
    if not identity:
        return None
    session_id, ip = identity
    old = (data.get("visitors") or {}) if data.get("date") == today else {}
    sessions = old.get("sessions") or {}
    ips = old.get("ips") or {}
    session_limit = VISITOR_DAILY_LIMIT - VISITOR_RESERVED_LIMIT if getattr(_VISITOR_CONTEXT, "demo", False) else VISITOR_DAILY_LIMIT
    if sessions.get(session_id, 0) >= session_limit or (session_id not in sessions and len(sessions) >= VISITOR_MAX_IDENTITIES):
        raise VisitorLimit
    # Do not make evaluators behind the same NAT share the 16-use session pool.
    if ips.get(ip, 0) >= VISITOR_IP_DAILY_LIMIT or (ip not in ips and len(ips) >= VISITOR_MAX_IDENTITIES):
        raise VisitorLimit
    return sessions, ips


def check_visitor() -> None:
    if getattr(_VISITOR_CONTEXT, "lab", None) is not None:
        return
    if getattr(_VISITOR_CONTEXT, "identity", None):
        with _LOCK:
            _visitor_usage(_load(), _today())


def visitor_status() -> dict | None:
    with _LOCK:
        identity = getattr(_VISITOR_CONTEXT, "identity", None)
        if not identity:
            return None
        session_id, ip = identity
        today = _today()
        data = _load()
        visitors = data.get("visitors") or {} if data.get("date") == today else {}
        sessions = visitors.get("sessions") or {}
        ips = visitors.get("ips") or {}
        session_used = int(sessions.get(session_id, 0))
        ip_used = int(ips.get(ip, 0))
        reset = datetime.now(timezone(timedelta(hours=8))).replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1)
        return {"used": session_used, "limit": VISITOR_DAILY_LIMIT,
                "remaining": max(0, VISITOR_DAILY_LIMIT - session_used),
                "sessionUsed": session_used, "sessionLimit": VISITOR_DAILY_LIMIT,
                "sessionRemaining": max(0, VISITOR_DAILY_LIMIT - session_used),
                "ipUsed": ip_used, "ipLimit": VISITOR_IP_DAILY_LIMIT,
                "ipRemaining": max(0, VISITOR_IP_DAILY_LIMIT - ip_used),
                "resetAt": reset.isoformat()}


def visitor_failure_reason(reason: str = VISITOR_LIMIT_REASON) -> str:
    status = visitor_status()
    global_remaining = snapshot()["remaining"]
    remaining_text = "、".join(f"{k} {v}" for k, v in global_remaining.items() if v is not None)
    if status and getattr(_VISITOR_CONTEXT, "demo", False):
        automatic = VISITOR_DAILY_LIMIT - VISITOR_RESERVED_LIMIT
        return (f"本访客自动演示 {automatic} 次额度已用完（另保留 {VISITOR_RESERVED_LIMIT} 次供手动体验实况/打车/搜索/导航；"
                f"全站剩余：{remaining_text}）")
    if status:
        return f"本访客今日 {status['used']} 次实时体验额度已用完（上限 {status['limit']} 次；全站剩余：{remaining_text}）"
    return reason


def is_visitor_failure(reason: str) -> bool:
    return VISITOR_LIMIT_REASON in reason or reason.startswith(("本访客今日", "本访客自动演示"))


def claim(kind: str, *, count_visitor: bool = True) -> bool:
    """原子预占全局额度；默认同时记会话/IP，MCP 握手可仅记全局。"""
    with _LOCK:
        lab = getattr(_VISITOR_CONTEXT, "lab", None)
        if lab is not None:
            if lab["calls"] >= lab.get("limit", 9) or not allow(kind):
                return False
            record(kind)
            lab["calls"] += 1
            return True
        identity = getattr(_VISITOR_CONTEXT, "identity", None) if count_visitor else None
        if not identity:
            if not allow(kind):
                return False
            record(kind)
            return True
        session_id, ip = identity
        today = _today()
        data = _load()
        sessions, ips = _visitor_usage(data, today)
        usage = _usage_today(data, today)
        if usage.get(kind, 0) >= _LIMITS.get(kind, 0):
            return False
        usage[kind] = usage.get(kind, 0) + 1
        sessions[session_id] = sessions.get(session_id, 0) + 1
        ips[ip] = ips.get(ip, 0) + 1
        update = {"date": today, "used": usage, "visitors": {"sessions": sessions, "ips": ips}}
        if data.get("date") == today and "lab" in data:
            update["lab"] = data["lab"]
        _save(update)
        return True


def _ledger_rows(today: str) -> dict:
    global _LEDGER_DATE
    if _LEDGER_DATE != today:
        _LEDGER_DATE = today
        _LEDGER_ROWS.clear()
        store = _load_ledger_file()
        history = (store.get("history") or {}).get(today) or {}
        for row in history.get("rows") or []:
            if isinstance(row, dict) and row.get("provider") and row.get("api"):
                normalized = _normalize_ledger_row(row, int(store.get("version", 1) or 1))
                _LEDGER_ROWS[(normalized["provider"], normalized["api"])] = normalized
    return _LEDGER_ROWS


def note(provider: str, api: str, title: str, source: str, ok: bool) -> None:
    with _LOCK:
        rows = _ledger_rows(_today())
        key = (provider, api)
        if key not in rows:
            rows[key] = dict(provider=provider, api=api, title=title,
                             **dict.fromkeys((*_SOURCES, "fail", "attempts", "successes", "failures"), 0),
                             last_success_at=None)
        row = rows[key]
        if source in _SOURCES:
            row[source] = int(row.get(source, 0) or 0) + 1
        row["attempts"] = int(row.get("attempts") or 0) + 1
        # Only live/MCP responses are external verification evidence. Cache,
        # snapshot and local fallbacks remain useful telemetry but never count
        # as a successful capability check.
        external_success = bool(ok and source in ("live", "mcp"))
        if external_success:
            row["successes"] = int(row.get("successes") or 0) + 1
        else:
            row["successes"] = int(row.get("successes") or 0)
        if not ok:
            row["failures"] = int(row.get("failures") or 0) + 1
        if not ok:
            row["fail"] += 1
        if ok and source in ("live", "mcp"):
            row["last_success_at"] = datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")
        # Local/cache/snapshot notes are high-volume and ephemeral. Persist
        # only external attempts so the evidence file remains cheap and useful.
        if source in ("live", "mcp"):
            today = _today()
            data = _load_ledger_file()
            file_version = int(data.get("version", 1) or 1)
            raw_history = data.get("history") if isinstance(data.get("history"), dict) else {}
            history = {}
            for day, day_data in raw_history.items():
                if day == today or not isinstance(day_data, dict):
                    continue
                if file_version < 2:
                    norm_rows = [_normalize_ledger_row(r, file_version) for r in day_data.get("rows") or []
                                 if isinstance(r, dict) and r.get("provider") and r.get("api")]
                    history[day] = {"date": day_data.get("date", day), "rows": norm_rows}
                else:
                    history[day] = day_data
            history[today] = {"date": today, "rows": [dict(item) for item in rows.values()]}
            _save_ledger_file(history)


def _ledger(today: str) -> dict:
    rows = [dict(row) for row in _ledger_rows(today).values()]
    totals = {key: sum(int(row.get(key, 0) or 0) for row in rows) for key in (*_SOURCES, "fail")}
    external = totals["live"] + totals["mcp"]
    local = totals["local"]
    decisions = sum(totals[key] for key in _SOURCES)

    store = _load_ledger_file()
    history = store.get("history") if isinstance(store.get("history"), dict) else {}
    merged: dict[tuple[str, str], dict] = {}
    for day, day_data in history.items():
        if day == today:
            continue  # current in-memory rows are fresher than the last disk flush
        if not isinstance(day_data, dict):
            continue
        for raw in day_data.get("rows") or []:
            if not isinstance(raw, dict) or not raw.get("provider") or not raw.get("api"):
                continue
            row = _normalize_ledger_row(raw, int(store.get("version", 1) or 1))
            key = (row["provider"], row["api"])
            acc = merged.setdefault(key, dict(provider=key[0], api=key[1], title=row["title"],
                **dict.fromkeys((*_SOURCES, "fail", "attempts", "successes", "failures"), 0), last_success_at=None))
            for name in (*_SOURCES, "fail", "attempts", "successes", "failures"):
                acc[name] += row[name]
            if row.get("last_success_at") and (not acc["last_success_at"] or row["last_success_at"] > acc["last_success_at"]):
                acc["last_success_at"] = row["last_success_at"]
    for row in rows:
        key = (row["provider"], row["api"])
        acc = merged.setdefault(key, dict(provider=key[0], api=key[1], title=row.get("title", ""),
            **dict.fromkeys((*_SOURCES, "fail", "attempts", "successes", "failures"), 0), last_success_at=None))
        for name in (*_SOURCES, "fail", "attempts", "successes", "failures"):
            acc[name] += int(row.get(name, 0) or 0)
        if row.get("last_success_at") and (not acc["last_success_at"] or row["last_success_at"] > acc["last_success_at"]):
            acc["last_success_at"] = row["last_success_at"]
    lifetime_rows = list(merged.values())
    lifetime = {key: sum(row.get(key, 0) for row in lifetime_rows)
                for key in (*_SOURCES, "fail", "attempts", "successes", "failures")}
    return {"date": today, "rows": rows, "totals": totals, "external_calls": external,
            "local_decisions": local, "saved_ratio": round(local / decisions, 4) if decisions else 0.0,
            "attempts": sum(int(row.get("attempts", 0) or 0) for row in rows),
            "successes": sum(_row_successes(row) for row in rows),
            "failures": sum(int(row.get("failures", row.get("fail", 0)) or 0) for row in rows),
            "lifetime_rows": lifetime_rows, "lifetime": lifetime}


def snapshot() -> dict:
    with _LOCK:
        today = _today()
        data = _load()
        usage = _usage_today(data, today)
        limits = dict(_LIMITS)
        result = {
            "date": today,
            "used": usage,
            "limits": limits,
            "remaining": {key: max(0, limits[key] - usage.get(key, 0)) for key in limits},
            "ledger": _ledger(today),
            "ledgerInstanceStartedAt": INSTANCE_STARTED_AT,
        }
        status = visitor_status()
        if status:
            result["visitor"] = status
        return result

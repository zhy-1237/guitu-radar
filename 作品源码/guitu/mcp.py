"""归途雷达 · 高德 MCP 客户端（Streamable HTTP / JSON-RPC）

只依赖 Python 标准库。用高德 MCP Server 提供：
- 周边搜（地标引导）
- 步行路径规划（回家路线/预计时间）
- 打车唤端 URI
- 逆地理（地址显示）
"""
from __future__ import annotations

import http.client
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import quota

MCP_URL = "https://mcp.amap.com/mcp"
_PROTOCOL_VERSION = "2025-03-26"
_TOOLS_CACHE: dict[str, tuple[float, list[dict]]] = {}
_TOOLS_LOCK = threading.RLock()
_TIMEOUT = 2.5


class McpError(RuntimeError):
    """MCP 调用失败。"""

    api: str | None = None


class McpQuotaLimit(McpError):
    pass


def _http_error_text(exc: urllib.error.HTTPError) -> str:
    raw = exc.read(2000).decode("utf-8", "replace")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        data = {}
    detail = data.get("error", data) if isinstance(data, dict) else {}
    if isinstance(detail, dict):
        message = " ".join(str(detail[k]) for k in ("code", "message", "errcode", "infocode", "info", "errmsg") if k in detail)
    else:
        message = str(detail)
    return f"HTTP {exc.code}" + ((f"：{message[:400]}") if message else ((f"：{raw[:300]}") if raw else ""))


def _post_json(key: str, payload: dict, timeout: float = _TIMEOUT) -> dict:
    url = f"{MCP_URL}?key={urllib.parse.quote(key)}"
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "User-Agent": "guitu-radar/0.1",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        raise McpError(f"MCP {_http_error_text(exc)}") from exc
    except TimeoutError as exc:
        raise McpError("MCP 调用超时") from exc
    except (OSError, http.client.HTTPException) as exc:
        if isinstance(getattr(exc, "reason", None), TimeoutError):
            raise McpError("MCP 调用超时") from exc.reason
        raise McpError("MCP 网络错误") from exc
    # 兼容 SSE（data: {...}）与普通 JSON 两种返回。
    for chunk in [raw.strip(), *(line[5:].strip() for line in raw.splitlines() if line.startswith("data:"))]:
        if chunk.startswith("{"):
            try:
                data = json.loads(chunk)
            except json.JSONDecodeError as exc:
                raise McpError("MCP 返回无法解析") from exc
            if isinstance(data, dict) and ("result" in data or "error" in data):
                return data
    raise McpError("MCP 返回无法解析")


def _rpc(key: str, method: str, params: dict | None = None, timeout: float = _TIMEOUT) -> dict:
    if not quota.claim("mcp", count_visitor=method == "tools/call"):
        raise McpQuotaLimit("MCP今日额度已用完")
    payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}
    try:
        data = _post_json(key, payload, timeout=timeout)
        if "error" in data:
            error = data["error"]
            raise McpError("MCP 拒绝了请求：" + json.dumps(error, ensure_ascii=False)[:500])
        result = data.get("result")
        if not isinstance(result, dict):
            raise McpError("MCP 工具返回格式异常")
        if result.get("isError"):
            texts = [str(item.get("text") or "") for item in result.get("content") or [] if isinstance(item, dict)]
            raise McpError("MCP 工具执行失败：" + "；".join(texts)[:500])
        return result
    except McpError as exc:
        if method in ("initialize", "tools/list"):
            exc.api = method
        raise


def cached_tools(key: str) -> list[dict] | None:
    with _TOOLS_LOCK:
        entry = _TOOLS_CACHE.get(key)
        return entry[1] if entry and time.monotonic() - entry[0] < 3600 else None


def list_tools(key: str, *, _for_tool: bool = False) -> list[dict]:
    with _TOOLS_LOCK:
        cached = cached_tools(key)
        if cached is not None:
            return cached
        _rpc(key, "initialize", {
            "protocolVersion": _PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "guitu-radar", "version": "0.1.0"},
        })
        quota.note("MCP", "initialize", "建立 MCP 会话", "mcp", True)
        result = _rpc(key, "tools/list")
        tools = [tool for tool in result.get("tools") or [] if isinstance(tool, dict) and tool.get("name")]
        if not tools:
            exc = McpError("MCP 工具清单为空")
            exc.api = "tools/list"
            raise exc
        if _for_tool:
            quota.note("MCP", "tools/list", "MCP 工具清单", "mcp", True)
        _TOOLS_CACHE[key] = (time.monotonic(), tools)
        if len(_TOOLS_CACHE) > 8:
            _TOOLS_CACHE.pop(next(iter(_TOOLS_CACHE)))
        return tools


def call_tool(key: str, name: str, arguments: dict) -> dict:
    """调用 MCP 工具，返回解析后的 JSON 或文本。"""
    list_tools(key, _for_tool=True)  # 先初始化，拿工具列表
    result = _rpc(key, "tools/call", {"name": name, "arguments": arguments})
    content = result.get("content") or []
    texts = [item.get("text") for item in content if isinstance(item, dict) and item.get("type") == "text"]
    if not texts:
        return {"raw": result}
    text = "\n".join(t for t in texts if isinstance(t, str) and t)
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return {"text": text}
    return parsed if isinstance(parsed, dict) else {"text": text}


def around_search(key: str, location: str, keywords: str, radius: int = 500) -> list[dict]:
    data = call_tool(key, "maps_around_search", {
        "keywords": keywords,
        "location": location,
        "radius": int(radius),
    })
    pois = data.get("pois") or []
    results = []
    for poi in pois:
        loc = str(poi.get("location") or "")
        if "," in loc:
            results.append({
                "name": poi.get("name") or keywords,
                "address": poi.get("address") or "",
                "location": loc,
                "typecode": poi.get("typecode") or "",
            })
    return results


def walking(key: str, origin: str, destination: str) -> dict:
    return call_tool(key, "maps_direction_walking", {
        "origin": origin,
        "destination": destination,
    })


def taxi_uri(key: str, origin: str, destination: str) -> str:
    """生成高德打车唤端 URI（amapuri://），失败返回空串。"""
    try:
        o_lon, o_lat = str(origin).split(",")[:2]
        d_lon, d_lat = str(destination).split(",")[:2]
    except (ValueError, TypeError):
        return ""
    data = call_tool(key, "maps_schema_take_taxi", {
        "slon": o_lon.strip(), "slat": o_lat.strip(), "sname": "老人当前位置",
        "dlon": d_lon.strip(), "dlat": d_lat.strip(), "dname": "家",
    })
    text = ""
    if isinstance(data.get("text"), str):
        text = data["text"]
    elif isinstance(data.get("uri"), str):
        text = data["uri"]
    for scheme in ("amapuri://", "https://"):
        index = text.find(scheme)
        if index >= 0:
            return text[index:].strip()
    return ""


def regeo(key: str, location: str) -> dict:
    return call_tool(key, "maps_regeocode", {"location": location})

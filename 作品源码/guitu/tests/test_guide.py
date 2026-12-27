# -*- coding: utf-8 -*-
"""归途雷达 · 回归测试（离线回放录制的高德真实数据，结果确定、可重复）

运行：python tests/test_guide.py
覆盖：相对方位 / 语音措辞 / 运动解析 / WRI 风险指数 / 记忆锚点 / 搜寻区 / 完整演示剧本 / 处置闭环
"""
from __future__ import annotations

import http.client
import io
import json
import os
import re
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

import amap   # noqa: E402
import app    # noqa: E402
import falcon # noqa: E402
import capabilities  # noqa: E402
import guard  # noqa: E402
import mcp    # noqa: E402
import quota  # noqa: E402
import risk   # noqa: E402

RESULTS: list[tuple[bool, str]] = []


def check(ok: bool, label: str, detail: str = "") -> None:
    RESULTS.append((bool(ok), label))
    print(("  ✓ " if ok else "  ✗ ") + label + ("" if ok or not detail else f"  —— {detail}"))


def test_units() -> None:
    print("· 相对方位 / 措辞")
    trace = amap.Trace()
    cached_step = trace.add("Web服务", "test/cache", "缓存", source="cache")
    live_step = trace.add("Web服务", "test/live", "实时", ms=0.2, source="live")
    check(cached_step["ms"] is None and live_step["ms"] == 1,
          "决策链仅为真实网络请求记 RTT，缓存无网络耗时")
    fallback_taxi = amap.taxi_uri(None, "116.4704,39.9952", "116.471,39.995", offline=True)
    check(fallback_taxi["webKind"] == "navigation" and "/navigation?" in fallback_taxi["web"], "打车网页兜底标明实际为导航")
    for file in ("guard.py", "web/elder.js", "web/card.js"):
        with open(os.path.join(ROOT, file), encoding="utf-8") as fh:
            text = fh.read()
        check("店员受过培训" not in text and "店里的人会帮您" not in text, f"{file} 不承诺第三方行为")
    check(guard._relative(90, 90)[0] == "front", "目标在行进方向 → 正前方")
    check(guard._relative(270, 90)[0] == "behind", "目标在反方向 → 身后")
    check(guard._relative(190, 90)[0] == "right", "顺时针 100° → 右手边")
    check(guard._relative(150, 90)[0] == "front_right", "顺时针 60° → 右前方")
    check(guard._relative(40, 90)[0] == "front_left", "逆时针 50° → 左前方")
    check(guard._relative(10, 350)[0] == "front", "跨 0° 也能算对")
    calm = guard._strip_walk_words("爸，别着急，慢慢走。")
    check("走" not in calm, "等待模式去掉安抚语里的「走」", calm)
    check(guard._say_name({"name": "大山桥北(公交站)", "type": "交通设施服务;公交车站"}) == "「大山桥北」公交站",
          "公交站念成「X」公交站")
    check(guard._say_name({"name": "盒马鲜生(望京万科店)", "type": "超市"}) == "「盒马鲜生」", "店名去掉分店括号")

    print("· 运动解析 / 风险指数 / 锚点 / 搜寻区")
    home = "116.470400,39.995200"
    now = time.time()
    trail = []
    for i in range(6):          # 每 60 秒向东走 60 米
        lon, lat = amap.offset(116.4704, 39.9952, 90, 900 + 60 * i)
        trail.append({"location": amap.fmt(lon, lat), "ts": now - 300 + 60 * i})
    m = risk.motion(trail, home, now)
    check(m["heading"] is not None and abs(m["heading"] - 90) < 3, "行进方向 ≈ 东（90°）", str(m["heading"]))
    check(m["speed_mpm"] and 55 <= m["speed_mpm"] <= 65, "步速 ≈ 60 米/分", str(m["speed_mpm"]))
    check(m["radial_mpm"] and m["radial_mpm"] > 40, "离家趋势为正（远离）", str(m["radial_mpm"]))
    still = trail[:3] + [{"location": trail[2]["location"], "ts": now - 30}]
    check(risk.motion(still, home, now)["stationary_s"] >= 150, "原地不动会累计滞留时长")

    safe = risk.assess(distance_m=300, radius=800, inside=True, outside_s=0, motion_info={}, now=now,
                       weather=None, battery=None, top_anchor=None)
    check(safe["label"] == "安全" and not safe["escalate"], "安全区内：静默守护")
    hard = risk.assess(distance_m=1700, radius=800, inside=False, outside_s=60, motion_info={}, now=now,
                       weather=None, battery=None, top_anchor=None)
    check(hard["hard_rule"] and hard["escalate"], "距家 ≥ 2 倍半径：硬规则升级")
    dusk = datetime(2026, 12, 6, 10, tzinfo=timezone.utc).timestamp()
    storm = risk.assess(distance_m=1200, radius=800, inside=False, outside_s=300,
                        motion_info={"radial_mpm": 50}, now=dusk, weather={"weather": "大雪", "temperature": "0"},
                        battery=15, top_anchor={"name": "老菜市场", "match": 95, "distance_m": 900})
    keys = {f["key"]: f["points"] for f in storm["factors"]}
    check(keys["time"] == 8 and keys["weather"] == 10 and keys["battery"] == 5, "黄昏/大雪/低电量因子生效", str(keys))
    check(storm["escalate"] and not storm["hard_rule"], "多因子叠加在硬规则之前升级", str(storm["score"]))

    anchors = [{"id": "a", "name": "东边", "location": amap.fmt(*amap.offset(116.4704, 39.9952, 95, 2000))},
               {"id": "b", "name": "西边", "location": amap.fmt(*amap.offset(116.4704, 39.9952, 270, 1500))}]
    pred = risk.predict_anchors(home, 90, anchors)
    check(pred[0]["name"] == "东边" and pred[0]["match"] >= 95 and pred[1]["match"] == 0, "锚点按方向吻合度排序")
    area = risk.search_area(home, 90, 60, 0)
    check(area["polygon"] and area["r_core"] >= 180, "搜寻扇区有多边形", area["summary"])
    check(risk.in_sector(area, amap.fmt(*amap.offset(116.4704, 39.9952, 95, 300))), "行进方向前方在扇区内")
    check(not risk.in_sector(area, amap.fmt(*amap.offset(116.4704, 39.9952, 270, 300))), "身后不在扇区内")


def test_scenario() -> None:
    print("· 一键演示剧本（离线快照）")
    meta = amap.snapshot_meta()
    check(bool(meta.get("sim_path")) and len(meta["anchors"]) == 3, "离线快照就绪（路线 + 3 个记忆锚点）")
    guard.setup(meta["home"], offline=True, home_name="家", radius=800)
    snap = guard.simulate("reset", offline=True)
    check(snap["status"] == "safe" and snap["clock"].startswith("17:38"), "演示从黄昏 17:38 出门开始", snap["clock"])
    card = guard.card(None, True)
    check(card["phase"] == "standby" and not card["search"] and len(card["places"]) == 3,
          "协查卡：在家时是预备卡（体貌 + 常去的地方，不含搜寻区）", card["phase"])
    steps = {}
    for i in range(1, len(meta["sim_path"]) + 1):
        steps[i] = guard.simulate("step", offline=True)
    final_clock = steps[len(meta["sim_path"])]["clock"]
    final_state = guard.simulate("step", offline=True)
    check(final_state["sim"]["done"] and final_state["sim"]["index"] == len(meta["sim_path"])
          and final_state["clock"] == final_clock,
          "第 27 步后演示结束标记稳定，继续请求不推进索引或时钟")
    inside_steps = [s for s in steps.values() if s["elder"]["inside"]]
    check(all(t["source"] == "local" for s in inside_steps for t in s["trace"]),
          "安全区内只做本地判定（零接口调用）")
    spoken = [s["guide"]["text"] for s in steps.values() if (s.get("guide") or {}).get("text")]
    check(spoken and not any(re.search(r"\d+\s*米", t) or re.search(r"[东南西北]方", t) for t in spoken),
          "老人听到的话里不念米数、不说东南西北", next((t for t in spoken if re.search(r"\d+\s*米", t)), ""))
    first_out = next(i for i, s in steps.items() if s["status"] != "safe")
    out = steps[first_out]
    check(out["status"] == "out" and out["guide"]["mode"] == "walk", f"第 {first_out} 步越界 → 开始语音引导")
    check(out["guide"]["strategy"].startswith("沿回家路线"), "引导策略基于高德回家路线", out["guide"]["strategy"])
    check(out["prediction"][0]["id"] == "a1" and out["prediction"][0]["match"] >= 90, "去向预测：老菜市场（吻合 ≥90%）")
    check(any(e["kind"] == "route" for e in out["events"]), "路线复杂度预警（转弯多 → 不适合独自回家）")
    check(out["search"].get("polygon"), "生成搜寻优先扇区")
    check(any(t["provider"] == "离线快照" and t["api"] == "direction/walking" for t in out["trace"]), "决策链记录了步行路线调用")
    check(all(t.get("ms") is None for t in out["trace"] if t["source"] in ("snapshot", "cache", "local", "estimate")),
          "录制快照、缓存和本地决策标记为未发起网络请求")
    esc_step = next(i for i, s in steps.items() if s["status"] == "escalated")
    esc = steps[esc_step]
    check(not esc["risk"]["hard_rule"] and esc["risk"]["score"] >= 60, f"第 {esc_step} 步 WRI≥60 升级（早于硬规则）",
          str(esc["risk"]["score"]))
    check(esc["guide"]["mode"] == "wait" and "别" in esc["guide"]["text"], "升级后切换为等待模式")
    check("候选驿站" in esc["guide"]["strategy"] and "大雪" in esc["guide"]["strategy"], "大雪天引导进候选驿站等候",
          esc["guide"]["strategy"])
    hard_step = next((i for i, s in steps.items() if s["risk"].get("hard_rule")), None)
    check(hard_step is None or hard_step > esc_step, "硬规则晚于 WRI 触发（模型争取到时间）", f"{esc_step} vs {hard_step}")

    for _ in range(len(steps) - esc_step):
        guard.simulate("back", offline=True)
    snap = guard.dispatch()
    notified = [v for v in snap["volunteers"] if v["status"] == "notified"]
    check([v["id"] for v in notified] == ["v3"] and all(v["eta_min"] <= 10 for v in notified),
          "先过滤 10 分钟可达者；无在岗人员可达时仅通知陈同学", str([(v["name"], v["eta_min"]) for v in notified]))
    dispatch_event = next(e for e in snap["events"] if e["kind"] == "dispatch")
    check(all(name in dispatch_event.get("text", "") for name in ("张阿姨", "李师傅", "刘大姐"))
          and dispatch_event.get("text", "").count("超出 10 分钟可达范围，未通知") == 3,
          "事件逐一说明网格员、物业保安、楼栋长超时未通知", dispatch_event.get("text", ""))
    state = guard.load_state()
    for v in state["volunteers"]:
        if v.get("status") == "notified":
            v["notified_at"] = time.time() - 10
    guard.save_state(state)
    snap = guard.snapshot()
    accepted = [v for v in snap["volunteers"] if v["status"] == "accepted"]
    check([v["id"] for v in accepted] == ["v3"] and accepted[0]["name"] == "陈同学",
          "唯一可达的陈同学接单（带步行 ETA）")
    card = guard.card(None, True)
    check(card["profile"]["name"] and card["last_seen"]["address"], "协查卡含体貌特征与最后位置", card["last_seen"]["address"])
    near = (card.get("stations") or [{}])[0]
    check(card.get("phase") == "lost" and card["guide"].get("station") and near.get("distance_m", 9999) < 200
          and card["places"][0]["match"] >= 60,
          "协查卡：疑似走失 · 先去引导进店的候选驿站 · 可能去处排在前面",
          f'{card.get("phase")} · {near.get("name")} {near.get("distance_m")}m')
    check("address" not in card["home"] and "phone" in card["family"], "协查卡不带家的详细门牌，只给小区名和家属电话")
    snap = guard.resolve("found", None, True)
    check(any(e["kind"] == "found" for e in snap["events"]), "已找到老人")
    card = guard.card(None, True)
    check(card["phase"] == "found" and card["found_by"] == snap["found_by"], "协查卡：已找到 → 改为「请停止转发」",
          f'{card["phase"]} {card["found_by"]}')
    acc = [v for v in snap["volunteers"] if v["status"] in ("accepted", "arrived")]
    check(len(acc) == 1 and acc[0]["id"] == "v3" and acc[0]["status"] == "arrived"
          and acc[0]["name"] in snap["found_by"], "由陈同学找到并陪同", snap["found_by"])
    snap = guard.resolve("home", None, True)
    check(snap["status"] == "safe" and snap["risk"]["label"] == "安全", "接回家 → 恢复安全")
    state = guard.load_state()
    state["sim"]["index"] = len(state["sim"]["path"])
    guard.save_state(state)
    check(not guard.snapshot()["sim"]["done"], "已接回家后的复盘态不显示演示未完成提示")
    card = guard.card(None, True)
    check(card["phase"] == "returned" and not card["guide"], "协查卡：已到家", card["phase"])
    track = guard.corrected_track(None, True)
    check(track.get("source") == "snapshot" and track.get("counts", 0) > 20, "猎鹰纠偏轨迹（录制）可回放")

    print("· 老人端主动求助")
    guard.simulate("reset", offline=True)
    for _ in range(first_out):
        guard.simulate("step", offline=True)
    snap = guard.elder_action("help", None, True)
    check(snap["status"] == "escalated" and snap["guide"]["mode"] == "wait", "按「我需要帮助」立即升级并等待")
    helps = [e for e in snap["events"] if e["kind"] == "help"]
    check(snap["help"] and len(helps) == 1 and not snap["help"]["inside"] and helps[0]["level"] == "danger",
          "求助立即提醒家属（红色事件，带最后位置）")
    check(snap["help"]["event_id"] == helps[0]["id"] and not snap["help"].get("ack"), "求助入库后仍等待家属确认")
    snap = guard.ack_event(helps[0]["id"])
    check(snap["help"]["ack"] is True, "指挥台确认当前求助事件后回传已读状态")
    snap = guard.elder_action("help", None, True)
    check(len([e for e in snap["events"] if e["kind"] == "help"]) == 1, "连按只提醒一次，不刷屏")
    guard.simulate("step", offline=True)                       # 过了一会儿（演示时钟 +90 秒）
    snap = guard.elder_action("help", None, True)
    again = [e for e in snap["events"] if e["kind"] == "help"]
    check(len(again) == 2 and again[0]["title"] == "老人再次求助" and snap["help"]["count"] == 2,
          "过一会儿再按 → 再次提醒家属")
    snap = guard.ack_event(helps[0]["id"])
    check(snap["help"]["event_id"] == again[0]["id"] and not snap["help"].get("ack"),
          "确认旧事件不改变当前求助的待确认状态")
    card = guard.card(None, True)
    check(card["phase"] == "lost" and card["phase_time"] == helps[0]["time"] and card["help"]["count"] == 2,
          "协查卡：按疑似走失处理，「几点起」从第一次求助算", f'{card["phase"]} {card["phase_time"]}')
    snap = guard.resolve("found", None, True)
    check(not snap["help"], "有人找到老人 → 求助解除")

    print("· 在家附近求助")
    guard.simulate("reset", offline=True)
    guard.simulate("step", offline=True)
    snap = guard.elder_action("help", None, True)
    check(snap["status"] == "escalated" and snap["help"]["inside"] and not snap["guide"],
          "在家附近求助：立即提醒家属，不给老人走路指令")
    snap = guard.simulate("step", offline=True)
    check(snap["status"] == "escalated" and snap["elder"]["inside"]
          and not any(e["kind"] == "return" for e in snap["events"]),
          "定位仍在安全区内：求助不会被自动消掉")
    snap = guard.resolve("home", None, True)
    check(snap["status"] == "safe" and not snap["help"] and snap["events"][0]["title"] == "求助已处理",
          "家属确认后解除求助", snap["events"][0]["title"])

    print("· 演示可复现（讲解停顿不影响结果）")
    guard.simulate("reset", offline=True)
    for _ in range(esc_step + 3):
        guard.simulate("step", offline=True)
    state = guard.load_state()
    state["sim"]["clock_offset"] += 1800          # 模拟讲解时停顿了 30 分钟
    guard.save_state(state)
    for _ in range(3):
        snap = guard.simulate("back", offline=True)
    check(snap["sim"]["index"] == esc_step and snap["risk"]["score"] == esc["risk"]["score"]
          and snap["clock"] == esc["clock"] and snap["elder"]["battery"] == esc["elder"]["battery"],
          "停顿 30 分钟后回退到同一步：时钟 / 电量 / WRI 与首次一致",
          f'{snap["clock"]} WRI{snap["risk"]["score"]} vs {esc["clock"]} WRI{esc["risk"]["score"]}')

FAKE_KEY = "fake-key-for-tests"


def traced(call, *args, **kwargs):
    amap.begin_trace()
    try:
        result = call(*args, **kwargs)
    finally:
        trace = amap.end_trace()
    return result, trace


def has_trace(trace, source, fallback=None):
    return any(step["source"] == source and (fallback is None or fallback in step.get("fallback", "")) for step in trace)


def test_live_fallbacks() -> None:
    print("· 实时调用失败 / 无结果 / 无配额")
    recorded = amap.snapshot()
    home = recorded["meta"]["home"]
    walk = recorded["walking"][0]
    nearby = next(entry for entry in recorded["around"] if entry["pois"])
    adcode = recorded["weather"]["adcode"]
    cases = [
        ("步行", amap.walking, (walk["origin"], walk["destination"])),
        ("周边搜", amap.around, (nearby["center"], nearby["keywords"], nearby["radius"])),
        ("逆地理", amap.regeo, (home,)),
        ("天气", amap.weather, (adcode,)),
    ]
    for label, func, args in cases:
        expected = func(None, *args, offline=True)
        for desc, response, reason in [
            ("异常", OSError("network unavailable"), "调用失败"),
            ("超时", TimeoutError(), "超时"),
            ("上游拒绝", {"status": "0"}, "上游返回失败（status 0）"),
            ("无结果", {"status": "1"}, "无结果"),
            ("无配额", None, "额度"),
        ]:
            with patch.object(amap, "_CACHE", {}), \
                 patch.object(quota, "allow", return_value=response is not None), \
                 patch.object(quota, "record"), patch.object(amap, "get_json") as web_call, \
                 patch.object(mcp, "call_tool", side_effect=mcp.McpError("unavailable")) as mcp_call:
                if isinstance(response, Exception):
                    web_call.side_effect = response
                else:
                    web_call.return_value = response
                value, trace = traced(func, FAKE_KEY, *args)
                no_network = response is not None or not (web_call.called or mcp_call.called)
            check(bool(expected) and value == expected and has_trace(trace, "snapshot", reason) and no_network,
                  f"{label} · {desc}时使用原录制数据并标注来源", repr(trace))

    with patch.object(amap, "_CACHE", {}), patch.object(quota, "allow", return_value=True), \
         patch.object(quota, "record"), patch.object(amap, "get_json", return_value={"status": "1", "pois": []}), \
         patch.object(mcp, "around_search", return_value=nearby["pois"][:1]) as call:
        loc = nearby["center"]
        args = (FAKE_KEY, loc, nearby["keywords"], 5000)
        pois, trace = traced(amap.around, *args)
        cached, cached_trace = traced(amap.around, *args)
    check(bool(pois) and has_trace(trace, "mcp", "改用 MCP") and cached == pois
          and has_trace(cached_trace, "cache") and call.call_count == 1, "周边搜 Web → MCP → 缓存")

    with patch.object(quota, "allow", return_value=False):
        value, trace = traced(amap.walking, FAKE_KEY, "121.473700,31.230400", "121.480000,31.230400")
        wx, wx_trace = traced(amap.weather, FAKE_KEY, "310101")
    check(value is None and has_trace(trace, "estimate", "直线距离"), "无匹配录制路线时才用直线距离")
    check(not wx and not has_trace(wx_trace, "snapshot") and has_trace(wx_trace, "local", "无录制数据"),
          "外地天气不使用望京的录制数据")

    for denied in (False, True):
        with patch.object(amap, "_CACHE", {}), patch.object(quota, "allow", return_value=not denied), \
             patch.object(quota, "record"), patch.object(mcp, "taxi_uri", side_effect=mcp.McpError("调用失败：upstream unavailable")) as taxi, \
             patch.object(mcp, "call_tool", side_effect=TimeoutError()) as navi, \
             patch.object(mcp, "list_tools", side_effect=mcp.McpError("unavailable")) as list_tools:
            start = recorded["meta"]["sim_path"][0]
            trip, taxi_trace = traced(amap.taxi_uri, FAKE_KEY, start, home)
            nav, navi_trace = traced(amap.navi_uri, FAKE_KEY, start)
            tools, tools_trace = traced(amap.mcp_tools, FAKE_KEY)
        reason = "额度" if denied else "调用"
        check(trip["source"] == nav["source"] == "snapshot" and not trip["uri"] and not nav["uri"]
              and "uri.amap.com" in trip["web"] and "uri.amap.com" in nav["web"]
              and all(has_trace(t, "snapshot", "录制坐标") and has_trace(t, "snapshot", reason)
                      for t in (taxi_trace, navi_trace)) and (not denied or not (taxi.called or navi.called)),
              f"MCP 唤端{'无配额' if denied else '失败'}时由录制坐标生成网页链接")
        check(tools == recorded["meta"]["mcp_tools"] and has_trace(tools_trace, "snapshot", reason)
              and (not denied or not list_tools.called), f"MCP 工具清单{'无配额' if denied else '失败'}时回放录制清单")

    with patch.object(amap, "_CACHE", {}), patch.object(quota, "allow", return_value=True), \
         patch.object(quota, "record"), patch.object(amap, "get_json", return_value={"status": "1", "regeocode": {
             "formatted_address": "测试实时地址", "addressComponent": {"adcode": adcode}}}) as web:
        live, live_trace = traced(amap.regeo, FAKE_KEY, home)
        with patch.object(quota, "allow", return_value=False):
            shifted = amap.fmt(*amap.offset(*amap.point(home), 90, 0.5))
            cache, cache_trace = traced(amap.regeo, FAKE_KEY, shifted)
    check(live["address"] == "测试实时地址" and cache == live and web.call_count == 1
          and has_trace(live_trace, "live") and has_trace(cache_trace, "cache"), "实时地址优先，邻近坐标命中缓存且不再扣额度")

    with patch.object(quota, "allow", return_value=False), patch.object(mcp, "cached_tools", return_value=[{"name": "cached"}]), \
         patch.object(mcp, "list_tools") as call:
        tools, trace = traced(amap.mcp_tools, FAKE_KEY)
    check(tools == ["cached"] and has_trace(trace, "cache") and not call.called, "MCP 工具清单缓存优先于配额")


def test_mcp_walking_and_regeo() -> None:
    print("· 步行与逆地理 Web → MCP → 录制")
    recorded = amap.snapshot()
    walk = recorded["walking"][0]
    origin, home = walk["origin"], walk["destination"]
    geometry = [list(amap.point(location)) for location in (origin, home)]
    raw_route = {"route": {"paths": [{"distance": "253", "duration": "198", "steps": [
        {"distance": "220", "instruction": "沿测试路步行，右转经过天桥", "road": "测试路"},
        {"distance": "33", "instruction": "过人行横道", "walk_type": "1", "polyline": f"{origin};{home}"},
    ]}]}}
    raw_address = {"regeocode": {"formatted_address": "测试地址", "addressComponent": {
        "province": "北京市", "city": [], "district": "朝阳区", "adcode": "110105",
        "streetNumber": {"street": "测试路", "number": "1号"}}, "pois": [{"name": "测试地标"}]}}
    want_address = {"address": "测试地址", "adcode": "110105", "city": "北京市", "district": "朝阳区",
                    "street": "测试路1号", "poi": "测试地标"}
    tools = [{"name": "maps_direction_walking"}, {"name": "maps_regeocode"}]

    def reply(data):
        return {"result": {"content": [{"type": "text", "text": json.dumps(data)}]}}

    with tempfile.TemporaryDirectory() as tmp, patch.object(quota, "QUOTA_PATH", os.path.join(tmp, "quota.json")), \
         patch.object(quota, "VISITOR_DAILY_LIMIT", 4), quota.visitor("route-regeo", "198.51.100.40"), \
         patch.object(amap, "_CACHE", {}), patch.object(amap, "get_json", return_value={"status": "0"}) as web, \
         patch.object(mcp, "_TOOLS_CACHE", {}), patch.object(mcp, "_post_json", side_effect=[
             {"result": {}}, {"result": {"tools": tools}}, reply(raw_route), reply(raw_address)]) as rpc:
        route, route_trace = traced(amap.walking, FAKE_KEY, origin, home)
        address, address_trace = traced(amap.regeo, FAKE_KEY, home)
        check(route == amap.walking(FAKE_KEY, origin, home) and address == amap.regeo(FAKE_KEY, home),
              "访客预算用尽时仍可复用步行和逆地理的 MCP 缓存")
        used = quota.snapshot()["used"]
        check(web.call_count == 2 and rpc.call_count == used["mcp"] == 4
              and used["route"] == used["reverse"] == 1, "MCP RPC 只扣 MCP 桶，暖缓存不再出网")
        empty, exhausted = traced(amap.regeo, FAKE_KEY, "121.473700,31.230400")
        check(not any(empty.values()) and web.call_count == 2 and rpc.call_count == 4
              and has_trace(exhausted, "local", "本访客今日 4 次实时体验额度已用完"),
              "仅 tools/call 计入访客预算，耗尽后无匹配录制地址返回空结果")
        check([(c.args[1]["params"]["name"], c.args[1]["params"]["arguments"]) for c in rpc.call_args_list[2:]]
              == [("maps_direction_walking", {"origin": origin, "destination": home}),
                  ("maps_regeocode", {"location": home})], "真实封装以正确工具名和坐标组装请求")
    check(route["distance_m"] == 253 and route["duration_s"] == 198 and route["geometry"] == geometry
          and route["risk_unknown"] and route["risky"] == {"人行横道": 1} and route["steps"][0]["walk_type"] is None
          and route["steps"][0]["walk_type_name"] == "未知" and not route["complexity"]["self_return"],
          "步行复用路线结构，缺失 walk_type 的路段不编造风险类型")
    guide = guard.build_guide({"home": {"location": home}}, origin, "walk", None, route, [])
    check(guide["leg"]["road"] == "测试路" and guide["leg"]["distance_m"] == 220, "守护引导可读取 MCP 路线步骤")
    check(address == want_address, "逆地理保留地址、行政区、街道和地标")
    for api, trace in (("maps_direction_walking", route_trace), ("maps_regeocode", address_trace)):
        check(trace[-1]["api"] == api and trace[-1]["source"] == "mcp" and trace[-1]["ok"]
              and trace[-1]["fallback"].startswith("Web服务上游返回失败"), f"{api} 标注 Web 失败原因")

    sparse_route = {"route": {"paths": [{"distance": "253", "duration": "198", "steps": [
        {"distance": "253", "instruction": "沿测试路步行", "road": "测试路"}]}]}}
    with patch.object(amap, "_CACHE", {}), patch.object(amap, "get_json", side_effect=TimeoutError()), \
         patch.object(mcp, "walking", return_value=sparse_route), \
         patch.object(mcp, "regeo", return_value={"provice": "北京市", "city": [], "district": "朝阳区"}):
        route, trace = traced(amap.walking, FAKE_KEY, origin, home)
        address = amap.regeo(FAKE_KEY, home)
    check(route["geometry"] == [] and route["risky"] == {} and route["risk_unknown"]
          and "未返回路线几何" in trace[-1]["detail"], "简化版 MCP 步行保留路线信息，不生成虚假轨迹")
    check(address == dict(want_address, address="北京市朝阳区", adcode="", street="", poi=""),
          "简化版 MCP 逆地理使用已有行政区显示地址")

    with patch.object(amap, "_CACHE", {}), patch.object(amap, "get_json", return_value={"status": "0"}) as web, \
         patch.object(mcp, "walking", side_effect=mcp.McpError("MCP 工具执行失败")) as walk_tool, \
         patch.object(mcp, "regeo", return_value={"unexpected": True}) as regeo_tool:
        route, route_trace = traced(amap.walking, FAKE_KEY, origin, home)
        address, address_trace = traced(amap.regeo, FAKE_KEY, home)
        offline_route = amap.walking(FAKE_KEY, origin, home, offline=True)
        offline_address = amap.regeo(FAKE_KEY, home, offline=True)
        check(web.call_count == 2 and walk_tool.call_count == regeo_tool.call_count == 1,
              "离线模式跳过 Web 服务和 MCP")
    check(route == offline_route and has_trace(route_trace, "snapshot", "Web服务上游返回失败（status 0）；MCP"),
          "MCP 步行失败后继续回退到原录制路线")
    check(address == offline_address and has_trace(address_trace, "snapshot", "MCP上游无结果"),
          "MCP 逆地理无有效地址后继续回退到原录制地址")


def test_live_simulation() -> None:
    print("· 同一路径的实时演示 / 缓存 / 猎鹰")
    meta = amap.snapshot_meta()
    home = meta["home"]
    # 真实模式只用假 Key。Web 与 MCP 失败，猎鹰围栏状态调用明确返回失败。
    fal = {"sid": "test-service", "tid": "test-terminal", "gfid": "test-fence",
           "fence": {"center": home, "radius": meta["radius"]}}
    profile = {"name": "演示用户"}

    def run(key, offline):
        with tempfile.TemporaryDirectory() as tmp, patch.object(guard, "STATE_PATH", os.path.join(tmp, "state.json")):
            if key:
                guard.save_state({"falcon": dict(fal)})
            guard.setup(home, key=key, offline=offline, profile=profile)
            result = guard.simulate("reset", key, offline)
            path = guard.load_state()["sim"]["path"]
            check(result["profile"]["name"] == profile["name"], "重复设置并覆盖同名档案字段")
            steps = [result]
            for action in ["step"] * len(path) + ["back"] * 4 + ["step"] * 4:
                steps.append(guard.simulate(action, key, offline))
            return path, steps

    def compare(step):
        # 唯一预期的事件文案差异：实时初始化会提示已同步的猎鹰围栏。
        events = [(e["time"], e["kind"], e["title"], e["text"].replace("，猎鹰围栏已同步", ""))
                  for e in step["events"]]
        return step["clock"], step["elder"]["battery"], step["risk"]["score"], step["status"], events

    with patch.object(amap, "_CACHE", {}), patch.object(quota, "allow", return_value=True), \
         patch.object(quota, "record"), patch.object(amap, "get_json", side_effect=TimeoutError()) as web, \
         patch.object(mcp, "call_tool", side_effect=mcp.McpError("unavailable")), \
         patch.object(falcon, "_request", return_value={"errcode": "1"}) as falcon_call, \
         patch.object(falcon, "ensure_terminal", return_value="test-terminal"), \
         patch.object(falcon, "upload") as upload, patch.object(falcon, "start_trace") as start_trace:
        offline_path, offline_steps = run(None, True)
        live_path, live_steps = run(FAKE_KEY, False)
        before = web.call_count, falcon_call.call_count
        again_path, again_steps = run(FAKE_KEY, False)
        after = web.call_count, falcon_call.call_count
    check(any(row.get("api") == "geofence-local" and "errcode=1" in row.get("fallback", "")
              for step in live_steps for row in step.get("trace", [])),
          "猎鹰 errcode 经 guard 围栏本地兜底透传到前端 trace")
    check(live_path == offline_path == again_path == meta["sim_path"], "实时与离线使用同一录制路径")
    differences = [(i, compare(a), compare(b)) for i, (a, b) in enumerate(zip(live_steps, offline_steps))
                   if compare(a) != compare(b)]
    check(not differences, "回退再前进时钟 / 电量 / WRI / 事件内容与离线一致", repr(differences[:1]))
    check([compare(s) for s in live_steps] == [compare(s) for s in again_steps], "重复实时 reset → step → back 结果相同")
    check(before == after and before[0] > 0 and before[1] > 0, "重复演示命中缓存或失败冷却", f"{before} → {after}")
    check(any(has_trace(s["trace"], "local", "猎鹰") for s in live_steps), "猎鹰故障时 trace 标注本地围栏")
    check(not upload.called and not start_trace.called, "录制演示轨迹不写入猎鹰真实追踪")
    with patch.object(amap, "walking", return_value={"geometry": [[121.47, 31.23], [121.48, 31.23]]}) as walk:
        far_home = {"home": {"location": "121.470000,31.230000"}, "anchors": [{"location": "121.480000,31.230000"}]}
        far_path = guard._demo_path(far_home, FAKE_KEY, False)
    check(walk.call_count == 1 and bool(far_path) and far_path != live_path, "非演示小区走实时规划")

    with patch.object(amap, "_CACHE", {}), patch.object(quota, "allow", return_value=True), \
         patch.object(quota, "record"), patch.object(falcon, "_request", return_value={"errcode": "0", "data": {
             "results": [{"in": "0"}]}}) as request:
        first, first_trace = traced(falcon.fence_status, FAKE_KEY, fal, home)
        second, second_trace = traced(falcon.fence_status, FAKE_KEY, fal, home)
    check(first is False and second is False and request.call_count == 1 and has_trace(first_trace, "live")
          and has_trace(second_trace, "cache"), "猎鹰缓存区外判定且来源正确")

    with patch.object(guard, "load_state", return_value={"trail": [{"location": home}]}), \
         patch.object(falcon, "corrected_track", side_effect=falcon.FalconError("unavailable")):
        track, trace = traced(guard.corrected_track, FAKE_KEY, False)
    check(track["source"] == "local" and track["counts"] == 1 and has_trace(trace, "local", "unavailable"),
          "真实轨迹纠偏失败时保留本地轨迹")


@contextmanager
def local_server(port=0):
    class QuietHandler(app.Handler):
        def log_message(self, fmt, *args):
            pass

    with app.DemoServer(("127.0.0.1", port), QuietHandler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join()


def request(port, method, path, data=None, forwarded="", *, cookie="", proto=""):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    headers = {"Content-Type": "application/json"}
    if forwarded:
        headers["X-Forwarded-For"] = forwarded
    if cookie:
        headers["Cookie"] = cookie
    if proto:
        headers["X-Forwarded-Proto"] = proto
    try:
        client.request(method, path, body=json.dumps(data) if data is not None else None, headers=headers)
        response = client.getresponse()
        body = response.read()
        if body and "application/json" in response.headers.get("Content-Type", ""):
            body = json.loads(body)
        return response.status, response.headers, body
    finally:
        client.close()


def request_raw(port, path, payload, headers=None):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    req_headers = {"Content-Type": "application/json"}
    if headers is not None:
        req_headers.update(headers)
    try:
        client.request("POST", path, body=payload, headers=req_headers)
        response = client.getresponse()
        raw = response.read()
        return response.status, json.loads(raw) if raw else {}
    finally:
        client.close()


def send_raw_http(port, raw_request: bytes):
    with app.socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
        sock.sendall(raw_request)
        sock.shutdown(app.socket.SHUT_WR)
        chunks = []
        while True:
            data = sock.recv(4096)
            if not data:
                break
            chunks.append(data)
    raw = b"".join(chunks)
    head, _, body = raw.partition(b"\r\n\r\n")
    status = int(head.splitlines()[0].split()[1])
    return status, json.loads(body) if body else {}


def test_http() -> None:
    print("· HTTP 方法 / 底图 / 防刷")
    class ProxyResponse:
        status = 200
        headers = {"Content-Type": "application/json"}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self, limit):
            return b'{"ok":true}'

    with local_server() as port, patch.object(app, "_RATE_BUCKETS", app.OrderedDict()):
        status, headers, _ = request(port, "GET", "/guard")
        check(status == 200 and headers.get("X-Content-Type-Options") == "nosniff"
              and headers.get("Referrer-Policy") == "strict-origin-when-cross-origin"
              and headers.get("Content-Security-Policy-Report-Only")
              and "unsafe-inline" in headers.get("Content-Security-Policy-Report-Only", "")
              and "https:" in headers.get("Content-Security-Policy-Report-Only", "")
              and not headers.get("Strict-Transport-Security"),
              "默认响应带宽松 CSP Report-Only 与 Referrer/内容嗅探保护，HTTP 不带 HSTS")
        _, secure_headers, _ = request(port, "GET", "/guard", proto="https")
        check(secure_headers.get("Strict-Transport-Security") == "max-age=31536000",
              "可信 HTTPS 代理请求才带 HSTS")
        model_path = "/web/models/elder.glb"
        loader_path = "/web/vendor/GLTFLoader.js"
        status, headers, model = request(port, "GET", model_path)
        check(status == 200 and headers.get("Content-Type") == "model/gltf-binary"
              and model[:4] == b"glTF" and len(model) <= 4_000_000, "老人模型可访问、类型正确且不超过 4 MB")
        if model[:4] == b"glTF":
            gltf = json.loads(model[20:20 + int.from_bytes(model[12:16], "little")])
            check(len(gltf["skins"]) == 1 and sorted(a["name"] for a in gltf["animations"]) ==
                  ["check_watch", "look_around", "walk"], "老人共用一套骨骼并包含三段剧情动作")
            check(all(m.get("alphaMode", "OPAQUE") in {"OPAQUE", "MASK"} and not m.get("extensions")
                      for m in gltf["materials"]), "人物材质无透射、异常高光或半透明混合")
        with patch.object(app, "load_config", return_value={"amap_js_key": "public-js-key", "amap_js_security_code": "server-secret"}), \
             patch.object(app, "runtime", return_value=(FAKE_KEY, False)), \
             patch.object(app, "FORCE_MOCK", False), \
             patch.object(app.urllib.request, "urlopen", return_value=ProxyResponse()) as upstream:
            status, _, config = request(port, "GET", "/api/config")
            status_proxy, headers_proxy, body_proxy = request(port, "GET", "/_AMapService/v3/vectormap?key=public-js-key&jscode=attacker")
            target = urllib.parse.urlsplit(upstream.call_args.args[0].full_url)
            query = urllib.parse.parse_qs(target.query)
            check(status == 200 and "securityCode" not in config and config["serviceHost"] == "/_AMapService",
                  "JS 配置不再下发安全密钥，只暴露同源代理地址")
            check(status_proxy == 200 and headers_proxy.get("Content-Type") == "application/json"
                  and body_proxy == {"ok": True} and target.netloc == "restapi.amap.com"
                  and query.get("jscode") == ["server-secret"]
                  and "attacker" not in target.query,
                  "JS 安全代理固定高德上游并覆盖客户端 jscode")
            check(request(port, "GET", "/_AMapService/https://example.com/steal")[0] == 404
                  and upstream.call_count == 1, "JS 安全代理拒绝任意主机和越界路径")
        sw = request(port, "GET", "/sw.js")[2]
        manifests = dict(re.findall(r"const (SHELL|LARGE)\s*=\s*\[(.*?)\];", sw.decode(), re.S))
        groups = [re.findall(r"['\"](/[^'\"]*)['\"]", manifests[name]) for name in ("SHELL", "LARGE")]
        with patch.object(app, "runtime", return_value=(None, True)):
            missing = [url for urls in groups for url in urls if request(port, "GET", url)[0] != 200]
        check(all(groups) and not missing, "SW 核心与可选预缓存资源全部可访问", str(missing))
        check(request(port, "GET", loader_path)[0] == 200 and loader_path.encode() in sw
              and model_path.encode() in sw, "本地 GLTFLoader 可访问，加载器与模型均纳入离线缓存")
        for method, paths, allowed in (("GET", app.POST_ROUTES, "POST"), ("POST", app.GET_ROUTES, "GET")):
            replies = [request(port, method, path + "/?q=1", {} if method == "POST" else None) for path in sorted(paths)]
            check(all(status == 405 and headers.get("Allow") == allowed and body == {
                      "error": f"这个接口只接受 {allowed}", "allow": allowed} for status, headers, body in replies),
                  f"{method} 调用另一种方法的所有 API 返回 405 / Allow: {allowed}")
        with patch.object(app, "runtime", return_value=(None, True)):
            status, headers, body = request(port, "HEAD", "/api/health")
            denied = request(port, "HEAD", "/api/guard/simulate")
            check(status == 200 and int(headers["Content-Length"]) > 0 and not body and denied[0] == 405
                  and not denied[2] and request(port, "GET", "/api/health")[0] == 200, "HEAD 无 body，服务继续响应")
            check(request(port, "POST", "/api/missing")[0] == 404 and request(port, "GET", "/api/missing")[0] == 404,
                  "未知路径维持 404")
            with patch.object(app, "web_key", side_effect=AssertionError("静态地图不应另取真实 Key")):
                check(request(port, "POST", "/api/static_map", {"center": app.DEMO_HOME})[0] == 400,
                      "离线静态地图入口不会读取或使用真实 Key")
        guard.simulate("reset", offline=True)
        for _ in range(17):
            guard.simulate("step", offline=True)
        dispatched = guard.dispatch()
        token = next(v.get("helper_token") for v in guard.load_state()["volunteers"] if v.get("status") == "notified")
        with patch.object(app, "runtime", return_value=(None, True)):
            status, _, helper = request(port, "GET", f"/api/helper/state?token={urllib.parse.quote(token)}")
            check(status == 200 and helper["ready"] and helper["kind"] == "guardian" and helper["status"] == "notified",
                  "守护者 H5 token 可读取派单状态")
            client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                client.request("POST", "/api/helper/action", body=json.dumps({"action": "on_way"}),
                               headers={"Content-Type": "application/json", "X-Helper-Token": token})
                response = client.getresponse()
                helper = json.loads(response.read())
                status = response.status
            finally:
                client.close()
        check(status == 200 and helper["ready"] and helper["status"] == "accepted",
              "守护者 H5 状态动作回写指挥台", f"HTTP {status}: {helper}")
        check("helper_url" in dispatched["volunteers"][0] and "helper_token" not in dispatched["volunteers"][0]
              and "station_helper_url" in dispatched,
              "指挥台只展示受限接应链接，不暴露原始 token")
        with patch.object(app, "runtime", return_value=(FAKE_KEY, False)), patch.object(app, "_STATIC_CACHE", {}), \
             patch.object(amap, "_CACHE", {}), patch.object(quota, "allow", return_value=True), \
             patch.object(quota, "record"), patch.object(amap, "get_bytes", side_effect=TimeoutError()) as get_bytes:
            for zoom, field in ((15, "basemap"), (14, "basemap_wide")):
                with patch.object(amap, "_CACHE", {}), patch.object(quota, "allow", return_value=zoom == 15):
                    status, headers, body = request(port, "POST", "/api/static_map", {"center": app.DEMO_HOME, "zoom": zoom})
                expected = amap.snapshot_meta()[field]
                trace = json.loads(urllib.parse.unquote(headers.get("X-Map-Trace", "[]")))
                with open(os.path.join(app.DATA_DIR, expected["file"]), "rb") as f:
                    recorded = f.read()
                check(status == 200 and body == recorded and headers["X-Map-Source"] == "snapshot"
                      and headers["X-Map-Zoom"] == str(expected["zoom"]) and headers["X-Map-Center"] == expected["center"]
                      and has_trace(trace, "snapshot", "超时" if zoom == 15 else "额度"),
                      f"静态地图{'超时' if zoom == 15 else '无配额'}时返回底图及录制元数据")
            check(get_bytes.call_count == 1, "静态地图无配额时跳过网络")
            status, _, payload = request(port, "POST", "/api/static_map", {"center": "121.473700,31.230400"})
            check(status == 502 and has_trace(payload.get("trace", []), "local", "无录制底图"), "异地不返回演示底图")
        app._RATE_BUCKETS.clear()
        fake_now = [100.0]
        with patch.object(app, "runtime", return_value=(FAKE_KEY, False)), \
             patch.object(app.time, "monotonic", lambda: fake_now[0]), \
             patch.object(app.Handler, "_ensure_state", return_value={"ready": True}), \
             patch.object(guard, "simulate", return_value={"ready": True}) as simulate:
            ip = "203.0.113.9, 198.51.100.3"   # 网关把真实访客地址追加在最后
            polls = []
            for _ in range(120):
                polls.append(request(port, "GET", "/api/guard/state", forwarded=ip)[0])
                fake_now[0] += 1.5
            check(all(status == 200 for status in polls) and "198.51.100.3" not in app._RATE_BUCKETS,
                  "指挥台每 1.5 秒轮询状态不计入限流")
            actions = [request(port, "POST", "/api/guard/simulate", {"action": "step"}, ip)[0]
                       for _ in range(app.RATE_BURST)]
            check(actions == [200] * app.RATE_BURST, "首轮连续人工操作的突发额度充足")
            status, headers, body = request(port, "POST", "/api/guard/simulate", {"action": "step"},
                                            "203.0.113.77, 198.51.100.3")
            check(status == 429 and int(headers["Retry-After"]) == body["retryAfter"] == 1
                  and body["error"] == "操作有点快，请稍等几秒再试" and simulate.call_count == app.RATE_BURST,
                  "突发刷量返回 429，按网关追加的最后一项识别，伪造首项绕不过，且不调用处理器")
            check(request(port, "POST", "/api/guard/simulate", {"action": "step"}, "198.51.100.4")[0] == 200,
                  "其他 IP 的桶独立")
            fake_now[0] += 1
            check(request(port, "POST", "/api/guard/simulate", {"action": "step"}, ip)[0] == 200,
                  "Retry-After 到期后可以重试")
            check(request(port, "POST", "/api/guard/simulate", {"action": "step"})[0] == 200
                  and "127.0.0.1" in app._RATE_BUCKETS, "无转发头时使用 socket 地址")
            statuses = []
            for _ in range(int(240 / 0.7)):          # 一键演示自动播放：安全区内每 0.7 秒一步，持续 4 分钟
                statuses.append(request(port, "POST", "/api/guard/simulate", {"action": "step"}, "198.51.100.8")[0])
                fake_now[0] += 0.7
            check(429 not in statuses, "一键演示自动播放的节奏不会被限流")
        direct = SimpleNamespace(client_address=("203.0.113.5", 40000), headers={"X-Forwarded-For": "198.51.100.66"})
        proxied = SimpleNamespace(client_address=("127.0.0.1", 40001),
                                  headers={"X-Forwarded-For": "1.1.1.1, 198.51.100.67"})
        docker_gw = SimpleNamespace(client_address=("10.255.1.3", 40002),
                                    headers={"X-Forwarded-For": "6.6.6.6, 198.51.100.68"})
        check(app.Handler._client_ip(docker_gw) == "198.51.100.68",
              "公网网关在 Docker 网桥上（私有地址）时同样采信它追加的最后一项")
        check(app._trusted_peer("10.255.1.3") and app._trusted_peer("127.0.0.1")
              and not app._trusted_peer("203.0.113.5") and not app._trusted_peer("169.254.1.1"),
              "只把回环和私有网段当作网关")
        check(app.Handler._client_ip(direct) == "203.0.113.5" and app.Handler._client_ip(proxied) == "198.51.100.67",
              "只信任本机网关转来的 X-Forwarded-For，且只认最后一项")
        with patch.object(app, "runtime", return_value=(None, True)), \
             patch.object(app, "_retry_after", return_value=10) as limiter:
            statuses = [request(port, "GET", "/api/place/tips")[0] for _ in range(app.RATE_BURST + 1)]
            status, _, payload = request(port, "GET", "/api/quota")
            check(all(code == 200 for code in statuses) and not limiter.called, "离线模式不启用限流")
            check(status == 200 and "ledger" in payload and "used" in payload and "remaining" in payload,
                  "GET /api/quota 保留旧字段并增加台账")

    with patch.object(app, "_RATE_BUCKETS", app.OrderedDict()), patch.object(app, "RATE_MAX_CLIENTS", 2), \
         patch.object(app.time, "monotonic", return_value=0):
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(app._retry_after, ["198.51.100.5"] * (app.RATE_BURST + 8)))
        app._retry_after("198.51.100.6")
        check(results.count(0) == app.RATE_BURST and app._retry_after("198.51.100.7") > 0
              and len(app._RATE_BUCKETS) == 2, "令牌桶线程安全且有内存上限")


def test_ledger() -> None:
    print("· 按自然日统计能力台账")
    meta = amap.snapshot_meta()
    with tempfile.TemporaryDirectory() as tmp, patch.object(quota, "QUOTA_PATH", os.path.join(tmp, "quota.json")), \
         patch.object(quota, "_today", return_value="2026-12-07") as today, \
         patch.object(quota, "_LEDGER_ROWS", {}), patch.object(quota, "_LEDGER_DATE", ""), \
         patch.object(amap, "_CACHE", {}), patch.object(amap, "get_json", side_effect=TimeoutError()), \
         patch.object(quota, "_LIMITS", dict(quota.DEFAULT_LIMITS, mcp=0)):
        amap.regeo(FAKE_KEY, meta["home"])
        amap.regeo(None, meta["home"], True)
        amap.note("本地模型", "geofence-local", "安全区判定")
        amap.note("MCP", "tools/list", "工具清单", source="mcp")
        snap = quota.snapshot()
        ledger = snap["ledger"]
        totals = ledger["totals"]
        check(totals == {"live": 1, "cache": 0, "snapshot": 2, "mcp": 1, "local": 1, "estimate": 0, "fail": 1}
              and ledger["external_calls"] == 2 and ledger["local_decisions"] == 1
              and ledger["saved_ratio"] == 0.2 and snap["used"]["reverse"] == 1,
              "真实尝试、失败、本地与录制数据分别计数", repr(ledger))
        live_row = next(row for row in ledger["rows"] if row["api"] == "v3/geocode/regeo" and row["provider"] == "Web服务")
        mcp_row = next(row for row in ledger["rows"] if row["api"] == "tools/list" and row["provider"] == "MCP")
        check(live_row["fail"] == live_row["live"] == 1 and mcp_row["last_success_at"],
              "台账按 (provider, api) 聚合并记录最近实时成功时间")
        today.return_value = "2026-12-08"
        fresh = quota.snapshot()
        check(fresh["date"] == fresh["ledger"]["date"] == today.return_value and not fresh["ledger"]["rows"]
              and not any(fresh["used"].values()), "台账、每日配额跨日归零")
        with patch.object(quota, "_LIMITS", dict(quota.DEFAULT_LIMITS, route=4)), ThreadPoolExecutor(max_workers=8) as pool:
            attempts = list(pool.map(quota.claim, ["route"] * 16))
        check(sum(attempts) == 4 and quota.snapshot()["used"]["route"] == 4, "并发预占不会超过每日额度")

    # Persisted capability ledger: failures must never become verification successes.
    with tempfile.TemporaryDirectory() as tmp, patch.object(quota, "QUOTA_PATH", os.path.join(tmp, "quota.json")), \
         patch.object(quota, "_today", return_value="2026-12-07"), \
         patch.object(quota, "_LEDGER_ROWS", {}), patch.object(quota, "_LEDGER_DATE", ""):
        quota.note("Web\u670d\u52a1", "v3/weather/weatherInfo", "\u5929\u6c14", "live", False)
        failed = next(row for row in quota.snapshot()["ledger"]["rows"] if row["api"] == "v3/weather/weatherInfo")
        failed_cap = next(x for group in capabilities.payload(quota.snapshot()["ledger"])["groups"]
                          for x in group["items"] if x["name"] == "v3/weather/weatherInfo")
        check(failed["failures"] == 1 and failed["successes"] == 0 and not failed["last_success_at"]
              and not failed_cap["verified"] and failed_cap["successCount"] == 0, "failed attempts do not verify a capability")
        quota.note("Web\u670d\u52a1", "v3/weather/weatherInfo", "\u5929\u6c14", "cache", True)
        quota._LEDGER_ROWS.clear()
        quota._LEDGER_DATE = ""
        cached = next(row for row in quota.snapshot()["ledger"]["rows"] if row["api"] == "v3/weather/weatherInfo")
        check(cached["successes"] == 0 and not cached["last_success_at"], "cache success is not external verification evidence")
        quota.note("Web\u670d\u52a1", "v3/weather/weatherInfo", "\u5929\u6c14", "live", True)
        quota._LEDGER_ROWS.clear()
        quota._LEDGER_DATE = ""
        restored_ledger = quota.snapshot()["ledger"]
        restored = restored_ledger["rows"]
        row = next(row for row in restored if row["api"] == "v3/weather/weatherInfo"
                   and row["provider"] == "Web\u670d\u52a1")
        restored_cap = next(x for group in capabilities.payload(restored_ledger)["groups"] for x in group["items"]
                            if x["name"] == "v3/weather/weatherInfo")
        check(row["failures"] == 1 and row["successes"] == 1 and row["last_success_at"]
              and restored_cap["verified"] and restored_cap["successCount"] == 1,
              "ledger reload restores counters and verifies a matching successful capability")
        with patch.object(quota, "_today", return_value="2026-12-08"):
            next_day = quota.snapshot()["ledger"]
            cap = next(x for group in capabilities.payload(next_day)["groups"] for x in group["items"]
                       if x["name"] == "v3/weather/weatherInfo")
            check(not next_day["rows"] and cap["verified"] and not cap["verifiedToday"],
                  "lifetime verification remains visible after the daily window resets")
        legacy = {"version": 1, "history": {"2026-12-09": {"rows": [
            {"provider": "Web\u670d\u52a1", "api": "legacy", "live": 2,
             "last_success_at": "2026-12-07T10:00:00+08:00"}]}}}
        with open(quota._ledger_path(), "w", encoding="utf-8") as ledger_file:
            json.dump(legacy, ledger_file)
        with patch.object(quota, "_today", return_value="2026-12-09"):
            quota._LEDGER_ROWS.clear()
            quota._LEDGER_DATE = ""
            old = next(row for row in quota.snapshot()["ledger"]["rows"] if row["api"] == "legacy")
            check(old["successes"] == 1 and old["live"] == 2 and old["cache"] == 0,
                  "legacy partial ledger rows normalize safely without inventing multiple successes")
        with patch.object(quota, "_today", return_value="2026-12-10"):
            quota._LEDGER_ROWS.clear()
            quota._LEDGER_DATE = ""
            quota.note("Web\u670d\u52a1", "v3/weather/weatherInfo", "\u5929\u6c14", "live", True)
            migrated = quota.snapshot()["ledger"]["lifetime_rows"]
            migrated_legacy = next(row for row in migrated if row["api"] == "legacy")
            check(migrated_legacy["successes"] == 1,
                  "v1 history rows stay conservatively normalized after v2 ledger upgrade")

    # MCP 冷启动会发 initialize、tools/list、tools/call 三个 RPC。
    with tempfile.TemporaryDirectory() as tmp, patch.object(quota, "QUOTA_PATH", os.path.join(tmp, "quota.json")), patch.object(quota, "_LEDGER_ROWS", {}), patch.object(quota, "_LEDGER_DATE", ""), \
         patch.object(quota, "allow", return_value=True), patch.object(quota, "record"), \
         patch.object(mcp, "_TOOLS_CACHE", {}), patch.object(amap, "_CACHE", {}), \
         patch.object(mcp, "_post_json", side_effect=[{"result": {}}, {"result": {"tools": [{"name": "nav"}]}},
             {"result": {"content": [{"type": "text", "text": "amapuri://test"}]}}]) as rpc:
        result = amap.navi_uri(FAKE_KEY, meta["home"])
        counts = quota.snapshot()["ledger"]
        check(result["source"] == "mcp" and rpc.call_count == 3 and counts["external_calls"] == 3
              and {row["api"] for row in counts["rows"]} == {"initialize", "tools/list", "maps_schema_navi"},
              "MCP 冷启动的 RPC 在出网台账逐次计数")
    with tempfile.TemporaryDirectory() as tmp, patch.object(quota, "QUOTA_PATH", os.path.join(tmp, "quota.json")), patch.object(quota, "_LEDGER_ROWS", {}), patch.object(quota, "_LEDGER_DATE", ""), \
         patch.object(quota, "allow", return_value=True), patch.object(quota, "record"), \
         patch.object(mcp, "_TOOLS_CACHE", {}), patch.object(amap, "_CACHE", {}), \
         patch.object(mcp, "_post_json", return_value={"error": {"code": -1}}):
        result, trace = traced(amap.navi_uri, FAKE_KEY, meta["home"])
        counts = quota.snapshot()["ledger"]
        check(result["source"] == "snapshot" and counts["external_calls"] == 1
              and trace[0]["api"] == "initialize" and not trace[0]["ok"], "MCP 冷启动失败准确归到 initialize")


def test_public_sessions() -> None:
    print("· 公开演示 / Cookie 会话 / 配对")
    home = amap.fmt(*amap.point(amap.snapshot_meta()["home"]))
    with tempfile.TemporaryDirectory() as tmp, patch.object(app, "SESSION_DIR", tmp), \
         patch.object(app, "PUBLIC_DEMO", True), patch.object(app, "SESSION_MAX", 3), \
         patch.object(app, "_PAIR_CODES", {}), patch.object(app, "_RATE_BUCKETS", app.OrderedDict()), \
         patch.object(app, "load_config", return_value={"origin": "114.3,30.6"}), \
         patch.object(app, "runtime", return_value=(FAKE_KEY, False)), \
         patch.object(falcon, "ensure_readonly_fence", side_effect=falcon.FalconError("测试离线")), local_server() as port:
        status, headers, _ = request(port, "GET", "/guard", proto="https")
        cookie = headers["Set-Cookie"].split(";", 1)[0]
        config = request(port, "GET", "/api/config", cookie=cookie)[2]
        state = request(port, "GET", "/api/guard/state", cookie=cookie)[2]
        check(status == 200 and all(flag in headers["Set-Cookie"] for flag in
              ("HttpOnly", "SameSite=Lax", "Secure", "Max-Age=86400")) and len(cookie.split("=")[1]) == 22,
              "公开入口在页面访问时发 128 位会话 Cookie")
        check(config["publicDemo"] and config["mode"] == state["mode"] == "live" and state["home"]["location"] == home
              and state["home_locked"] and not any(t["source"] == "live" for t in state["trace"]),
              "公开实时会话用快照和本地数据初始化，忽略配置中的武汉 origin")
        blocked = request(port, "POST", "/api/guard/location", {"source": "elder"}, cookie=cookie)[2]
        forged = request(port, "POST", "/api/guard/location", {"source": "simulate", "location": "114.3,30.6"}, cookie=cookie)[2]
        setup = request(port, "POST", "/api/guard/setup", {"homeLocation": "114.3,30.6", "homeLocked": False,
                        "profile": {"name": "甲访客"}}, cookie=cookie)[2]
        offline = None
        with patch.object(app, "runtime", return_value=(None, True)):
            offline = request(port, "POST", "/api/guard/location", {"source": "elder"}, cookie=cookie)[2]
        check(blocked.get("ignored") and forged.get("ignored") and offline.get("ignored") and offline["mode"] == "mock"
              and setup["home"]["location"] == home and setup["home_locked"],
              "公开实时和离线都忽略外部定位，setup 无法改动演示家的坐标或解锁")
        _, second_headers, second = request(port, "GET", "/api/guard/state")
        second_cookie = second_headers["Set-Cookie"].split(";", 1)[0]
        check(second["profile"]["name"] == guard.DEFAULT_PROFILE["name"] and second_cookie != cookie
              and request(port, "GET", "/api/guard/state", cookie=cookie)[2]["profile"]["name"] == "甲访客",
              "另一位访客看到演示初始档案，修改不串会话")
        link = request(port, "POST", "/api/session/pair", {}, cookie=cookie)[2]
        head_status, head_headers, head_body = request(port, "HEAD", link["url"], cookie=second_cookie, proto="https")
        invalid_head_status, invalid_head_headers, invalid_head_body = request(
            port, "HEAD", "/elder?s=invalid-pair-code", cookie=second_cookie, proto="https")
        status, preview_headers, _ = request(port, "GET", link["url"], cookie=second_cookie, proto="https")
        repeated_status, _, _ = request(port, "GET", link["url"], cookie=second_cookie, proto="https")
        paired_status, reply, paired = request(port, "POST", "/api/session/pair/redeem", {"code": link["code"]},
                                               cookie=second_cookie, proto="https")
        paired_cookie = reply.get("Set-Cookie", "").split(";", 1)[0]
        request(port, "POST", "/api/guard/elder", {"action": "help"}, cookie=paired_cookie)
        check(head_status == 200 and "Set-Cookie" not in head_headers and not head_body
              and invalid_head_status == 404 and "Set-Cookie" not in invalid_head_headers and not invalid_head_body
              and status == repeated_status == 200 and "Set-Cookie" not in preview_headers
              and paired_status == 200 and paired.get("ok") is True
              and paired_cookie == cookie and request(port, "GET", "/api/guard/state", cookie=cookie)[2].get("help")
              and not request(port, "GET", "/api/guard/state", cookie=second_cookie)[2].get("help"),
              "链接预览不消耗配对码，老人端主动兑换后双向共享状态")
        check(request(port, "POST", "/api/session/pair/redeem", {"code": link["code"]})[0] == 404,
              "配对码兑换后不能重复使用")
        link = request(port, "POST", "/api/session/pair", {}, cookie=cookie)[2]
        sid = cookie.split("=")[1]
        with app._SESSION_LOCK:
            app._PAIR_CODES[link["code"]] = (sid, time.time() - 1)
        check(request(port, "GET", link["url"])[0] == 404, "过期配对码拒绝兑换")
        with patch.object(amap, "regeo", wraps=amap.regeo) as lookup:
            request(port, "GET", "/api/guard/card", cookie=cookie)
        check(not any(call.args and call.args[0] for call in lookup.call_args_list), "公开协查卡轮询不进行实时查询")
        real_attempt = "attempt_live_location_0001"
        real = request(port, "POST", "/api/guard/experience", {
            "action": "real", "attemptId": real_attempt, "homeLocation": "114.300000,30.600000", "coordSystem": "WGS-84",
            "accuracy": 35, "elderName": "\u8bd5\u7528\u8001\u4eba", "familyName": "\u8bd5\u7528\u5bb6\u5c5e", "familyPhone": "13800000000",
        }, cookie=cookie)
        real_state = real[2]
        precise_home = real_state.get("home", {}).get("location")
        private_state_path = app._session_path(cookie.split("=")[1])
        with open(private_state_path, encoding="utf-8") as f:
            private_disk_state = json.load(f)
        rejected_forged = request(port, "POST", "/api/guard/location", {
            "location": "114.31,30.60", "coordSystem": "WGS-84", "source": "simulate", "accuracy": 10,
        }, cookie=cookie)
        rejected_accuracy = request(port, "POST", "/api/guard/location", {
            "location": "114.31,30.60", "coordSystem": "WGS-84", "source": "elder", "accuracy": 900,
        }, cookie=cookie)
        rejected_nan = request(port, "POST", "/api/guard/location", {
            "location": "114.31,30.60", "coordSystem": "WGS-84", "source": "elder", "accuracy": float("nan"),
        }, cookie=cookie)
        rejected_setup = request(port, "POST", "/api/guard/setup", {
            "homeLocation": "114.31,30.60", "radius": 500,
        }, cookie=cookie)
        rejected_device = request(port, "POST", "/api/guard/device", {"action": "bind"}, cookie=cookie)
        rejected_card = request(port, "POST", "/api/guard/card/publish", {}, cookie=cookie)
        rejected_weather = request(port, "POST", "/api/guard/weather_mode", {"mode": "scene"}, cookie=cookie)
        blocked_taxi = request(port, "GET", "/api/guard/taxi", cookie=cookie)
        blocked_navi = request(port, "GET", "/api/guard/navi", cookie=cookie)
        blocked_track = request(port, "GET", "/api/guard/track", cookie=cookie)
        blocked_resolve = request(port, "POST", "/api/guard/resolve", {"how": "home"}, cookie=cookie)
        blocked_photo = request(port, "POST", "/api/guard/photo", {"photo": ""}, cookie=cookie)
        trial_settings = request(port, "POST", "/api/guard/profile", {
            "profile": {"name": "Trial User", "age": "78"},
            "family": {"name": "Family User", "phone": "13900000000"},
            "phrase": "I am watching your location.",
            "anchors": [{"name": "Park", "location": "114.31,30.60", "poi": "Park POI", "address": "Park Road"}],
            "radius": 1200,
            "requireRealTrial": True,
        }, cookie=cookie)
        rejected_trial_settings = request(port, "POST", "/api/guard/profile", {
            "homeLocation": "116.4704,39.9952", "radius": 500,
        }, cookie=cookie)
        rejected_boolean_radius = request(port, "POST", "/api/guard/profile", {
            "radius": True, "requireRealTrial": True,
        }, cookie=cookie)
        rejected_anchor = request(port, "POST", "/api/guard/profile", {
            "anchors": [{"name": "Bad", "location": "invalid"}], "requireRealTrial": True,
        }, cookie=cookie)
        other_after_real = request(port, "GET", "/api/guard/state", cookie=second_cookie)[2]
        accepted = request(port, "POST", "/api/guard/location", {
            "location": "114.3045,30.6045", "coordSystem": "WGS-84", "source": "elder", "accuracy": 28,
        }, cookie=cookie)
        wangjing_home = str(amap.snapshot_meta()["home"])
        with patch.object(app, "runtime", return_value=(FAKE_KEY, False)), patch.object(app, "_STATIC_CACHE", {}), \
             patch.object(amap, "_CACHE", {}), patch.object(quota, "allow", return_value=True), \
             patch.object(quota, "record"), patch.object(amap, "get_bytes", side_effect=TimeoutError()):
            trial_map = request(port, "POST", "/api/static_map", {"center": wangjing_home, "zoom": 15}, cookie=cookie)
        after_report = request(port, "GET", "/api/guard/state", cookie=cookie)[2]
        narrow_radius = request(port, "POST", "/api/guard/profile", {
            "radius": 300, "requireRealTrial": True,
        }, cookie=cookie)
        wide_radius = request(port, "POST", "/api/guard/profile", {
            "radius": 1200, "requireRealTrial": True,
        }, cookie=cookie)
        blocked_simulation = request(port, "POST", "/api/guard/simulate", {"action": "step"}, cookie=cookie)
        reset_demo = request(port, "POST", "/api/guard/experience", {"action": "demo"}, cookie=cookie)[2]
        cancelled_attempt = "attempt_cancelled_0001"
        cancel_before_start = request(port, "POST", "/api/guard/experience", {
            "action": "cancel_real", "attemptId": cancelled_attempt,
        }, cookie=cookie)
        cancelled_real = request(port, "POST", "/api/guard/experience", {
            "action": "real", "attemptId": cancelled_attempt, "homeLocation": "114.300000,30.600000",
            "coordSystem": "WGS-84", "accuracy": 35,
        }, cookie=cookie)
        cancel_active_attempt = "attempt_active_000001"
        active_real = request(port, "POST", "/api/guard/experience", {
            "action": "real", "attemptId": cancel_active_attempt, "homeLocation": "114.300000,30.600000",
            "coordSystem": "WGS-84", "accuracy": 35,
        }, cookie=cookie)
        invalid_cancel = request(port, "POST", "/api/guard/experience", {
            "action": "cancel_real", "attemptId": "short",
        }, cookie=cookie)
        cancel_extra = request(port, "POST", "/api/guard/experience", {
            "action": "cancel_real", "attemptId": "attempt_extra_000001", "unexpected": True,
        }, cookie=cookie)
        cancel_mismatch = request(port, "POST", "/api/guard/experience", {
            "action": "cancel_real", "attemptId": "attempt_other_000001",
        }, cookie=cookie)
        cross_session_cancel = request(port, "POST", "/api/guard/experience", {
            "action": "cancel_real", "attemptId": cancel_active_attempt,
        }, cookie=second_cookie)
        cross_session_real = request(port, "POST", "/api/guard/experience", {
            "action": "real", "attemptId": cancel_active_attempt, "homeLocation": "114.300000,30.600000",
            "coordSystem": "WGS-84", "accuracy": 35,
        }, cookie=second_cookie)
        active_after_mismatch = request(port, "GET", "/api/guard/state", cookie=cookie)[2]
        cancel_active = request(port, "POST", "/api/guard/experience", {
            "action": "cancel_real", "attemptId": cancel_active_attempt,
        }, cookie=cookie)
        rejected_mode_drift = request(port, "POST", "/api/guard/profile", {
            "profile": {"name": "must not drift"}, "requireRealTrial": True,
        }, cookie=cookie)
        check(real[0] == 200 and real_state.get("real_location_mode")
              and private_disk_state["home"]["location"] == precise_home and private_disk_state["real_location_mode"]
              and real_state["profile"]["name"] == "\u8bd5\u7528\u8001\u4eba" and real_state["family"]["phone"] == "13800000000"
              and other_after_real["profile"]["name"] == guard.DEFAULT_PROFILE["name"]
              and rejected_forged[0] == 400 and rejected_accuracy[0] == 400 and rejected_nan[0] == 400
              and rejected_setup[0] == 409 and rejected_device[0] == 409 and rejected_card[0] == 409
              and rejected_weather[0] == 409 and blocked_taxi[0] == 409 and blocked_navi[0] == 409
              and blocked_track[0] == 409 and blocked_resolve[0] == 409 and blocked_photo[0] == 409
              and trial_settings[0] == 200 and trial_settings[2].get("real_location_mode")
              and trial_settings[2]["home"]["location"] == precise_home
              and trial_settings[2]["home"]["radius"] == 1200
              and trial_settings[2]["profile"]["name"] == "Trial User"
              and trial_settings[2]["family"]["phone"] == "13900000000"
              and trial_settings[2]["anchors"][0]["name"] == "Park"
              and trial_settings[2]["anchors"][0]["poi"] == "Park POI"
              and trial_settings[2]["anchors"][0]["address"] == "Park Road"
              and rejected_trial_settings[0] == 400 and rejected_boolean_radius[0] == 400
              and rejected_anchor[0] == 400
              and narrow_radius[0] == 200 and narrow_radius[2]["elder"]["inside"] is False
              and wide_radius[0] == 200 and wide_radius[2]["elder"]["inside"] is True
              and not real_state.get("weather")
              and real_state.get("weatherInfo", {}).get("used", {}).get("source") == "unavailable"
              and accepted[0] == 200 and accepted[2].get("elder", {}).get("source") == "elder"
              and after_report.get("last_report_ts") and after_report["elder"].get("accuracy") == 28
              and trial_map[0] == 502 and not has_trace(trial_map[2].get("trace", []), "snapshot")
              and after_report.get("weatherInfo", {}).get("used", {}).get("source") != "snapshot"
              and blocked_simulation[0] == 409 and reset_demo.get("real_location_mode") is False
              and rejected_mode_drift[0] == 409
              and request(port, "GET", "/api/config", cookie=cookie)[2].get("realLocationMode") is False
              and cancel_before_start[0] == 200 and cancelled_real[2].get("cancelled") is True
              and not cancelled_real[2].get("real_location_mode") and active_real[2].get("real_location_mode")
              and invalid_cancel[0] == 400 and cancel_extra[0] == 400
              and cancel_mismatch[0] == 200 and cancel_mismatch[2].get("real_location_mode") is True
              and active_after_mismatch.get("real_location_mode") is True
              and cross_session_cancel[0] == 200 and cross_session_cancel[2].get("cancelled") is True
              and cross_session_real[2].get("cancelled") is True
              and cancel_active[0] == 200 and cancel_active[2].get("real_location_mode") is False
              and cancel_active[2].get("weatherMode") == "scene"
              and cancel_active[2].get("weatherInfo", {}).get("mode") == "scene"
              and cancel_active[2].get("weatherInfo", {}).get("used", {}).get("source") == "snapshot"
              and reset_demo.get("weatherMode") == "scene"
              and reset_demo.get("weatherInfo", {}).get("mode") == "scene",
              "public trial isolation, input validation, report ack, and demo reset")
        second_path = app._session_path(second_cookie.split("=")[1])
        expired = time.time() - app.SESSION_TTL - 1
        with app._SESSION_LOCK:
            os.utime(second_path, (expired, expired))
        _, new_headers, new_state = request(port, "GET", "/api/guard/state", cookie=second_cookie)
        check(not os.path.exists(second_path) and new_headers["Set-Cookie"].split(";", 1)[0] != second_cookie
              and new_state["profile"]["name"] == guard.DEFAULT_PROFILE["name"], "24 小时不活动回收会话并拒绝旧 Cookie")
        request(port, "GET", "/api/config", cookie='guitu_session=../../guard_state')
        with app._visit(sid):
            for _ in range(5):
                request(port, "GET", "/api/config")
        check(len(os.listdir(tmp)) == app.SESSION_MAX and os.path.exists(app._session_path(sid)),
              "磁盘会话数有上限，淘汰最旧的空闲会话，活动会话不被删除")
        deadline = time.monotonic() + 2   # 服务线程在回完响应后才释放会话锁，给它一点时间
        while app._ACTIVE_SESSIONS and time.monotonic() < deadline:
            time.sleep(0.01)
        check(not app._ACTIVE_SESSIONS and len(app._PAIR_CODES) <= app.SESSION_MAX,
              "请求结束释放会话锁，配对码表随会话回收")
    with patch.object(app, "runtime", return_value=(None, True)), \
         patch.object(app, "load_config", return_value={}), local_server() as port:
        _, headers, cfg = request(port, "GET", "/api/config")
        check(cfg["publicDemo"] is False and not headers.get("Set-Cookie") and
              request(port, "POST", "/api/session/pair", {})[0] == 404, "本地实例保持共享状态，无演示 Cookie 和配对")


def test_visitor_budget() -> None:
    print("· 会话与 IP 公平预算")
    with tempfile.TemporaryDirectory() as tmp, patch.object(quota, "QUOTA_PATH", os.path.join(tmp, "quota.json")), \
         quota.visitor("reserved", "198.51.100.4"):
        with quota.demo_visitor_budget():
            for _ in range(quota.VISITOR_DAILY_LIMIT - quota.VISITOR_RESERVED_LIMIT):
                quota.claim("search")
            try:
                quota.claim("search")
                stopped = False
            except quota.VisitorLimit:
                stopped = True
        before = quota.snapshot()["visitor"]
        allowed = quota.claim("search")
        after = quota.snapshot()["visitor"]
        check(stopped and allowed and before["remaining"] == 4 and after["remaining"] == 3 and after["resetAt"].endswith("+08:00"),
              "演示保留访客额度供手动交互，接口显示剩余与北京时间重置")
    meta = amap.snapshot_meta()
    home = meta["home"]
    with tempfile.TemporaryDirectory() as tmp, patch.object(app, "SESSION_DIR", os.path.join(tmp, "sessions")), \
         patch.object(quota, "QUOTA_PATH", os.path.join(tmp, "quota.json")), \
         patch.object(quota, "_LIMITS", dict(quota.DEFAULT_LIMITS, mcp=0)), \
         patch.object(quota, "VISITOR_DAILY_LIMIT", 2), patch.object(amap, "_CACHE", {}), \
         patch.object(app, "PUBLIC_DEMO", True), patch.object(app, "runtime", return_value=(FAKE_KEY, False)), \
         patch.object(app, "_RATE_BUCKETS", app.OrderedDict()), \
         patch.object(amap, "get_json", return_value={"status": "0"}) as fetch, local_server() as port:
        reverse = f"/api/place/reverse?location={home}"
        ip1, ip2 = "198.51.100.20", "198.51.100.21"
        _, headers, _ = request(port, "GET", reverse, forwarded=ip1)
        cookie = headers["Set-Cookie"].split(";", 1)[0]
        request(port, "GET", reverse, forwarded=ip1, cookie=cookie)
        request(port, "GET", "/api/place/tips?keywords=" + urllib.parse.quote("公交站"), forwarded=ip1, cookie=cookie)
        calls = fetch.call_count
        reason = "本访客今日 2 次实时体验额度已用完"
        result = request(port, "GET", reverse, forwarded=ip2, cookie=cookie)[2]
        check(any(reason in t.get("fallback", "") for t in result.get("trace", [])),
              "same session remains limited by session budget")
        fresh_result = request(port, "GET", reverse, forwarded=ip1)[2]
        check(not any(reason in t.get("fallback", "") for t in fresh_result.get("trace", [])),
              "new cookie does not inherit the shared IP session budget")
        check(calls == fetch.call_count == 2 and quota.snapshot()["used"]["reverse"] == 1,
              "只扣实际出网，失败计费，失败冷却与预算拒绝不重复记账")
        status, _, _ = request(port, "GET", reverse, forwarded=ip2)
        check(status == 200 and fetch.call_count == 2, "另一位访客可复用失败冷却和录制数据")
        with patch.object(quota, "_today", return_value="2100-01-01"), patch.object(amap, "_CACHE", {}):
            request(port, "GET", reverse, forwarded=ip1, cookie=cookie)
            check(fetch.call_count == 3 and quota.snapshot()["used"]["reverse"] == 1, "北京自然日切换后恢复访客预算")

    with tempfile.TemporaryDirectory() as tmp, patch.object(quota, "QUOTA_PATH", os.path.join(tmp, "quota.json")), \
         patch.object(quota, "VISITOR_DAILY_LIMIT", 2), quota.visitor("mcp-visitor", "198.51.100.30"), \
         patch.object(mcp, "_TOOLS_CACHE", {}), patch.object(amap, "_CACHE", {}), \
         patch.object(mcp, "_post_json", side_effect=[{"result": {}}, {"result": {"tools": [{"name": "nav"}]}},
             {"result": {"content": [{"type": "text", "text": "amapuri://route/plan?sourceApplication=guitu"}]}}]) as rpc:
        result, trace = traced(amap.navi_uri, FAKE_KEY, home)
        check(result["source"] == "mcp" and rpc.call_count == quota.snapshot()["used"]["mcp"] == 3
              and quota.visitor_status()["used"] == 1, "MCP 冷启动握手仅计全站，tools/call 只扣一次访客额度")
        tools, trace = traced(amap.mcp_tools, FAKE_KEY)
        check(tools == ["nav"] and rpc.call_count == 3 and has_trace(trace, "cache"), "预算耗尽后可用成功缓存")


def test_round_two_geo() -> None:
    print("· 北京时间 / 坐标转换 / 周边类型 / 逆地理和周边搜节流")
    source = "116.397128,39.916527"
    target = amap.wgs84_to_gcj02(source)
    check(amap.dist(target, "116.403372,39.917931") < 3 and 400 < amap.dist(source, target) < 700
          and amap.wgs84_to_gcj02("-74.006,40.7128") == "-74.006000,40.712800", "已知北京坐标转换约偏移半公里，区域外保持原值")
    with patch.object(app, "runtime", return_value=(FAKE_KEY, False)), \
         patch.object(guard, "handle_location", return_value={"ready": True}) as handle, local_server() as port:
        request(port, "POST", "/api/guard/location", {"location": source, "coordSystem": "WGS-84"})
        check(handle.call_args.args == (target,), "真实 WGS-84 上报在进入守护状态机前转换")
        request(port, "POST", "/api/guard/location", {"location": source, "coordSystem": "GCJ-02"})
        check(handle.call_args.args == (source,), "已有 GCJ-02 客户端不会重复转换")
    midnight = datetime(2026, 12, 6, 16, 1, tzinfo=timezone.utc).timestamp()
    with patch.object(time, "localtime", side_effect=AssertionError("宿主时区")):
        check(guard.hms(midnight) == "00:01:00" and risk._hour_factor(midnight)[0] == 12,
              "北京跨日时间与夜间 WRI 因子无需宿主时区")
    with patch.object(amap, "_CACHE", {}), patch.object(amap, "web_json", return_value={"pois": [{
             "name": "示例药房", "location": source, "typecode": "090601"}]}) as fetch:
        pois, _ = traced(amap.around, FAKE_KEY, source, guard.LANDMARK_KEYWORDS, types=guard.LANDMARK_TYPES)
        params = fetch.call_args.args[1]
        check(pois[0]["typecode"] == "090601" and params["types"] == "150700|060200|090601|160100|060400"
              and "keywords" not in params, "Web 周边搜按五码请求，离线关键字保留")
    with patch.object(falcon, "_request", return_value={"errcode": 0, "data": {"tracks": [{
             "points": [{"location": source}]}]}}) as fetch:
        track, trace = traced(falcon.corrected_track, FAKE_KEY, {"sid": "1", "tid": "2", "trid": "3"})
        params = fetch.call_args.args[2]
        check(track.get("counts") == 1 and params["recoup"] == 0 and "mapmatch=0" in params["correction"]
              and "mode=driving" in params["correction"] and "去噪" in trace[-1]["title"] and "绑路" not in trace[-1]["title"],
              "猎鹰请求和 trace 使用官方去噪参数")

    home = "116.400000,39.900000"
    point = lambda east: amap.fmt(*amap.offset(*amap.point(home), 90, east))
    pois = [{"name": "先到公交站", "location": point(1120)}, {"name": "下一家便利店", "location": point(1010)}]
    ts = [datetime(2026, 12, 6, 2, tzinfo=timezone.utc).timestamp()]
    with tempfile.TemporaryDirectory() as tmp, guard.bind_state_file(os.path.join(tmp, "state.json")), \
         patch.object(guard, "clock", lambda _: ts[0]), patch.object(amap, "regeo", return_value={"adcode": "110105"}) as reverse, \
         patch.object(amap, "around", return_value=pois) as around, patch.object(amap, "walking", return_value=None), \
         patch.object(amap, "_CACHE", {}), patch.object(mcp, "call_tool", side_effect=RuntimeError("MCP 不可用")),          patch.object(amap, "web_json", return_value={"lives": [
             {"weather": "晴", "temperature": "20"}]}) as weather:
        guard.setup(home, offline=True, radius=800)
        guard.set_weather_mode("live", {"mode": "live", "live": None, "liveAvailable": False})
        reverse.reset_mock()
        first = guard.handle_location(point(1160), key=FAKE_KEY)
        ts[0] += 28
        passed = guard.handle_location(point(1080), key=FAKE_KEY)
        check(first["guide"]["landmark"] == "先到公交站" and passed["guide"]["landmark"] == "下一家便利店"
              and reverse.call_count == around.call_count == 1, "走过首个地标时缓存内重选，无新搜索")
        ts[0] += 28
        guard.handle_location(point(1020), key=FAKE_KEY)
        check(reverse.call_count == around.call_count == 2, "累计移动 120 米后刷新逆地理和周边搜")
        ts[0] += 179
        guard.handle_location(point(1020), key=FAKE_KEY)
        ts[0] += 1
        guard.handle_location(point(1020), key=FAKE_KEY)
        check(reverse.call_count == around.call_count == 3 and weather.call_count == 1,
              "三分钟到期刷新两项，同一行政区天气依旧命中缓存")


def test_return_home() -> None:
    print("· 已找到后陪同返程（不瞬移回家）")
    meta = amap.snapshot_meta()
    guard.setup(meta["home"], offline=True, home_name="家", radius=800)
    s = guard.simulate("reset", offline=True)
    for _ in range(len(meta["sim_path"])):
        s = guard.simulate("step", offline=True)
        if s["status"] == "escalated":
            break
    check(s["status"] == "escalated", "演示先走到疑似走失", s["status"])
    found = guard.resolve("found", offline=True)
    start_d = found["elder"]["distance_m"]
    dists, clocks = [], [found["clock"]]
    for _ in range(12):
        s = guard.simulate("return", offline=True)
        dists.append(s["elder"]["distance_m"])
        clocks.append(s["clock"])
        if s["sim"]["return_index"] == 0:
            break
    check(len(dists) >= 3 and dists[0] < start_d and all(a >= b for a, b in zip(dists, dists[1:])) and dists[-1] == 0,
          "陪同返程分几段走回家，距家逐段变近、最后到家", [start_d] + dists)
    check(clocks == sorted(clocks), "返程时演示时钟一直往前走", clocks)
    check(s["returning"] and s["guide"]["mode"] == "return" and "陪着您" in s["guide"]["text"]
          and any(e.get("title") == "陪同返程" for e in s["events"]), "返程中引导改为陪同回家，并记入事件流")
    final = guard.resolve("home", offline=True)
    check(final["status"] == "safe" and not final["returning"] and final["elder"]["distance_m"] == 0,
          "接回家后恢复安全守护", final["status"])
    # 手动找到后直接接回（录屏闭环不逐段返程）也必须完成播放器进度。
    guard.simulate("reset", offline=True)
    direct = guard.simulate("step", offline=True)
    while direct["status"] != "escalated":
        direct = guard.simulate("step", offline=True)
    guard.resolve("found", offline=True)
    direct = guard.resolve("home", offline=True)
    check(direct["status"] == "safe" and direct["sim"]["progress_done"]
          and direct["sim"]["progress_index"] == direct["sim"]["total"],
          "未逐段返程而直接接回时演示进度也正确完成")
    rewound = guard.simulate("back", offline=True)
    check(not rewound["sim"]["progress_done"] and not rewound["found_by"],
          "完成接回后手动后退清理终点标志并恢复可继续状态")
    again = guard.simulate("reset", offline=True)
    check(not again["returning"] and again["sim"]["return_index"] is None, "重新演示时返程状态清零")
    s = guard.simulate("step", offline=True)
    while s["status"] != "escalated":
        s = guard.simulate("step", offline=True)
    found = guard.resolve("found", offline=True)
    total, path_index = found["sim"]["total"], found["sim"]["index"]
    check(found["sim"]["progress_index"] == path_index and not found["sim"]["progress_done"],
          "\u627e\u5230\u8001\u4eba\u540e\u8fdb\u5ea6\u4ece\u53bb\u7a0b\u7d22\u5f15\u8fde\u7eed\u5f00\u59cb")
    next_after_found = guard.simulate("step", offline=True)
    check(next_after_found["returning"] and next_after_found["found_by"]
          and next_after_found["sim"]["index"] == path_index
          and next_after_found["sim"]["return_index"] < path_index,
          "找到后继续下一步按返程路径回退并保留去程索引")
    found = next_after_found
    previous = path_index
    saw_inside_return = False
    while found["sim"]["return_index"] != 0:
        found = guard.simulate("return", offline=True)
        progress = found["sim"]["progress_index"]
        check(progress >= previous and progress < total and found["sim"]["index"] == path_index,
              "\u8fd4\u7a0b\u8fdb\u5ea6\u8fde\u7eed\u524d\u8fdb\u4e14\u4fdd\u7559\u53bb\u7a0b\u7d22\u5f15")
        previous = progress
        if found["elder"]["inside"]:
            saw_inside_return = True
            state = guard.load_state()
            state["help"] = {"count": 1}
            guard.save_state(state)
            check(guard.snapshot()["devices"]["watch"]["screen"]["level"] == "help",
                  "\u6c42\u52a9\u72b6\u6001\u4f18\u5148\u4e8e\u8fd4\u7a0b\u8868\u76d8")
            state = guard.load_state()
            state["help"] = None
            state["devices"]["watch"]["bound"] = False
            guard.save_state(state)
            check(guard.snapshot()["devices"]["watch"]["screen"] is None,
                  "\u672a\u7ed1\u5b9a\u65f6\u4e0d\u663e\u793a\u8868\u76d8\u72b6\u6001")
            state = guard.load_state()
            state["devices"]["watch"]["bound"] = True
            guard.save_state(state)
            expected_level = "home" if found["sim"]["return_index"] == 0 else "return"
            check(found["devices"]["watch"]["screen"]["level"] == expected_level,
                  "\u8fdb\u5165\u5b89\u5168\u5708\u540e\u624b\u8868\u7ee7\u7eed\u5f15\u5bfc\uff0c\u771f\u6b63\u5230\u5bb6\u624d\u5207\u6362")
    check(saw_inside_return and found["sim"]["progress_index"] == total - 1
          and not found["sim"]["progress_done"] and found["devices"]["watch"]["screen"]["level"] == "home",
          "\u5230\u5bb6\u8def\u5f84\u771f\u6b63\u7ed3\u675f\u65f6\u624b\u8868\u663e\u793a\u5df2\u5230\u5bb6\uff0c\u8fdb\u5ea6\u4ecd\u9700\u786e\u8ba4")
    found = guard.resolve("home", offline=True)
    check(found["sim"]["progress_index"] == total and found["sim"]["progress_done"]
          and found["devices"]["watch"]["screen"]["level"] == "home",
          "\u786e\u8ba4\u63a5\u56de\u540e\u8fdb\u5ea6\u6ee1\u683c\u5e76\u663e\u793a\u5df2\u5230\u5bb6")

    state = guard.load_state()
    for field in ("return_index", "return_start_index", "progress_index", "return_complete", "return_confirmed"):
        state["sim"].pop(field, None)
    state["found_by"] = "\u5bb6\u5c5e"
    state["returning"] = True
    state["sim"]["index"] = path_index
    guard.save_state(state)
    legacy = guard.simulate("return", offline=True)
    check(legacy["sim"]["return_index"] == max(0, path_index - guard.RETURN_STEP_POINTS)
          and legacy["sim"]["progress_index"] >= path_index,
          "\u65e7\u72b6\u6001\u6ca1\u6709\u8fd4\u7a0b\u7d22\u5f15\u65f6\u4ece\u8def\u5f84\u7d22\u5f15\u56de\u9000")
    stepped_back = guard.simulate("back", offline=True)
    check(stepped_back["sim"]["return_index"] > legacy["sim"]["return_index"], "\u8fd4\u7a0b\u4e2d\u624b\u52a8\u540e\u9000")
    stepped_forward = guard.simulate("step", offline=True)
    check(stepped_forward["sim"]["return_index"] < stepped_back["sim"]["return_index"], "\u8fd4\u7a0b\u4e2d\u624b\u52a8\u524d\u8fdb")
    reset = guard.simulate("reset", offline=True)
    check(reset["sim"]["progress_index"] == 0 and not reset["sim"]["progress_done"]
          and not reset["returning"] and not reset["found_by"], "\u91cd\u7f6e\u6e05\u7a7a\u8fd4\u7a0b\u8fdb\u5ea6")
    advanced = guard.simulate("step", offline=True)
    reversed_step = guard.simulate("back", offline=True)
    check(advanced["sim"]["progress_index"] == advanced["sim"]["index"]
          and reversed_step["sim"]["progress_index"] == reversed_step["sim"]["index"],
          "\u666e\u901a\u6f14\u793a\u624b\u52a8\u524d\u8fdb\u540e\u9000\u7684\u8fdb\u5ea6\u4e0e\u8def\u5f84\u7d22\u5f15\u4e00\u81f4")


def test_review_fixes() -> None:
    print("· 外部评审整改：能力注册表 / 场景天气 / 驾车 ETA")
    def read(name):
        with open(os.path.join(ROOT, name), encoding="utf-8") as f:
            return f.read()
    reg = capabilities.CAPABILITIES
    names = lambda key: {x["name"] for x in reg[key]}
    code_mcp = set(re.findall(r'"(maps_[a-z_]+)"', read("amap.py")))
    check(code_mcp == names("mcp"), "MCP 注册表与 amap.py 实际调用点一一对应", f"{code_mcp ^ names('mcp')}")
    code_web = set(re.findall(r'"(v3/[A-Za-z/]+)"', read("amap.py") + read("app.py")))
    check(code_web == names("web"), "Web 服务注册表与实际调用点一一对应", f"{code_web ^ names('web')}")
    code_falcon = set(re.findall(r'"((?:service|terminal|trace|point|geofence)/[a-z/]+)"', read("falcon.py")))
    reg_falcon = {a for x in reg["falcon"] for a in x["apis"]}
    check(code_falcon == reg_falcon, "猎鹰注册表与 falcon.py 实际接口一一对应", f"{code_falcon ^ reg_falcon}")
    snap_tools = set(re.findall(r"maps_[a-z_]+", json.dumps(amap.snapshot(), ensure_ascii=False)))
    check(set(capabilities.MCP_LISTED_TOOLS) == snap_tools and len(snap_tools) == 15
          and names("mcp") <= snap_tools, "官方清单 15 项与录制 tools/list 一致，已接入项都在清单内")
    counts = capabilities.counts()
    marks = re.findall(r'data-cap="(\w+)"[^>]*>\s*([^<]*)<', read(os.path.join("web", "landing.html")))
    check(marks and all(k in counts and v.strip() == str(counts[k]) for k, v in marks),
          "首页每个 data-cap 静态数字与注册表 counts 一致", str([(k, v) for k, v in marks if str(counts.get(k)) != v.strip()]))
    landing = read(os.path.join("web", "landing.html"))
    check(not re.search(r"15\s*个[^<]{0,6}MCP|MCP[^<]{0,6}15\s*个工具", landing), "首页不再出现「15 个 MCP 工具」口径")

    status_view = capabilities.payload({"rows": [
        {"provider": "MCP", "api": "maps_weather", "mcp": 2, "live": 0, "last_success_at": "2026-12-13T12:00:00+08:00"},
        {"provider": "Web服务", "api": "v3/direction/walking", "snapshot": 4, "live": 0, "mcp": 0},
        {"provider": "猎鹰", "api": "trace/add", "live": 1, "mcp": 0, "last_success_at": "2026-12-13T12:01:00+08:00"},
        {"provider": "猎鹰", "api": "point/upload", "local": 8, "live": 0, "mcp": 0},
    ]})
    status_groups = {group["key"]: group["items"] for group in status_view["groups"]}
    mcp_weather = next(x for x in status_groups["mcp"] if x["name"] == "maps_weather")
    web_walk = next(x for x in status_groups["web"] if x["name"] == "v3/direction/walking")
    falcon_trace = next(x for x in status_groups["falcon"] if x["name"] == "trace")
    check(mcp_weather["implemented"] and mcp_weather["verified"] and mcp_weather["lastSuccessAt"]
          and web_walk["implemented"] and not web_walk["verified"]
          and not falcon_trace["verified"] and falcon_trace["apiStatus"]["trace/add"]["verified"]
          and not falcon_trace["apiStatus"]["point/upload"]["verified"]
          and all(x["implemented"] and not x["verified"] for x in status_groups["jsapi"]),
          "能力清单区分已接线与实时验证，猎鹰逐 API 披露状态")

    with patch.object(amap, "_CACHE", {}), patch.object(quota, "allow", return_value=True), \
         patch.object(quota, "claim", return_value=True), patch.object(quota, "check_visitor"):
        with patch.object(mcp, "call_tool", return_value={"lives": [{"weather": "多云", "temperature": "2"}]}) as call, \
             patch.object(amap, "web_json", side_effect=AssertionError("MCP 成功时不调 Web")):
            wx, trace = traced(amap.weather, FAKE_KEY, "110105", False)
            again, _ = traced(amap.weather, FAKE_KEY, "110105", False)
        check(wx.get("weather") == "多云" and call.call_args.args[1] == "maps_weather" and has_trace(trace, "mcp")
              and again == wx and call.call_count == 1, "今日实况走 MCP maps_weather 主路径，30 分钟内命中缓存")
        noon = datetime(2026, 12, 8, 4, tzinfo=timezone.utc).timestamp()     # 北京时间 12:00
        night = datetime(2026, 12, 8, 13, tzinfo=timezone.utc).timestamp()   # 北京时间 21:00
        reply = {"city": "朝阳区", "forecasts": [
            {"date": "2026-12-08", "dayweather": "多云", "nightweather": "小雪", "daytemp": "0", "nighttemp": "-7",
             "daywind": "东北", "nightwind": "东北", "daypower": "1-3", "nightpower": "1-3"}]}
        with patch.object(amap.time, "time", return_value=noon):
            day = amap._weather_payload(reply)
        with patch.object(amap.time, "time", return_value=night):
            eve = amap._weather_payload(reply)
        check(day["weather"] == "多云" and day["temperature"] == "0" and eve["weather"] == "小雪" and eve["temperature"] == "-7"
              and eve["forecast"] is True and "预报" in eve["reporttime"], "MCP 天气只有逐日预报：按北京时间白天/夜间取当日一栏并标明预报")
        with patch.object(amap, "_CACHE", {}), patch.object(mcp, "call_tool", return_value=reply), \
             patch.object(amap.time, "time", return_value=noon):
            wx, trace = traced(amap.weather, FAKE_KEY, "110105", False)
            cached_wx, cached_trace = traced(amap.weather, FAKE_KEY, "110105", False)
            live_item = amap.live_weather_item(cached_wx, cached_trace[-1])
        check(cached_wx == wx and live_item is not None and live_item.get("forecast") is True
              and "预报" in live_item.get("label", "") and "实况" not in live_item.get("label", ""),
              "MCP 预报天气命中缓存时仍标明预报而非实况")
        with patch.object(amap, "_CACHE", {}), patch.object(mcp, "call_tool", side_effect=RuntimeError("断开")), \
             patch.object(amap, "web_json", return_value={"lives": [{"weather": "晴", "temperature": "5"}]}) as web_wx:
            wx, trace = traced(amap.weather, FAKE_KEY, "110105", False)
            cached_wx, cached_trace = traced(amap.weather, FAKE_KEY, "110105", False)
            live_item = amap.live_weather_item(cached_wx, cached_trace[-1])
        check(wx.get("weather") == "晴" and has_trace(trace, "live", "MCP") and web_wx.call_count == 1
              and cached_trace[-1]["provider"] == "Web服务" and cached_trace[-1]["api"] == "v3/weather/weatherInfo"
              and live_item is not None and "实况" in live_item.get("label", ""),
              "MCP 天气失败时 Web 兜底并写明原因，缓存命中沿用 Web 服务来源")
        o, d = "116.478804,39.995256", "116.470000,39.990000"
        with patch.object(amap, "_CACHE", {}), patch.object(mcp, "call_tool", return_value={"paths": [
                {"distance": "2140", "duration": "480"}]}):
            drive, trace = traced(amap.driving, FAKE_KEY, o, d)
        check(drive["source"] == "mcp" and drive["distance_m"] == 2140 and drive["api"] == "maps_direction_driving"
              and has_trace(trace, "mcp"), "打车前驾车路线走 MCP maps_direction_driving")
        with patch.object(amap, "_CACHE", {}), patch.object(mcp, "call_tool", side_effect=RuntimeError("断开")), \
             patch.object(amap, "web_json", return_value={"route": {"paths": [{"distance": "2300", "duration": "540"}]}}):
            drive, _ = traced(amap.driving, FAKE_KEY, o, d)
        check(drive["source"] == "live" and drive["duration_s"] == 540, "MCP 驾车失败时 Web 驾车兜底")
        with patch.object(amap, "_CACHE", {}), patch.object(mcp, "call_tool", side_effect=RuntimeError("断开")), \
             patch.object(amap, "web_json", side_effect=RuntimeError("断开")):
            drive, trace = traced(amap.driving, FAKE_KEY, o, d)
        check(drive["source"] == "estimate" and "估算" in drive["text"] and drive.get("fallback")
              and has_trace(trace, "estimate"), "两路都失败时直线估算并明确标注")

    with local_server() as port, patch.object(app, "_RATE_BUCKETS", app.OrderedDict()), \
         patch.object(app, "runtime", return_value=(None, True)):
        health_status, health_headers, health = request(port, "GET", "/api/health?detail=1")
        health_status_2, health_headers_2, _ = request(port, "GET", "/api/health?detail=1")
        check(health_status == 200 and health.get("ok") is True and health.get("version") == app.VERSION
              and health.get("mode") == "mock" and health.get("keyReady") is False
              and "visitorSessions" in health and "activeRequestSessions" in health
              and "activeRequests" in health and "activeSessions" not in health
              and health_headers.get("X-Guitu-Version") == app.VERSION
              and health_headers.get("X-Request-Id")
              and health_headers.get("X-Request-Id") != health_headers_2.get("X-Request-Id"),
              "GET /api/health?detail=1 字段与响应标识稳定且不暴露旧会话口径")
        status, _, caps = request(port, "GET", "/api/capabilities")
        check(status == 200 and caps["counts"] == capabilities.counts() and caps["counts"]["mcpListed"] == 15
              and caps.get("verificationNote") and all("verified" in item and "implemented" in item
              for group in caps["groups"] for item in group["items"]),
              "GET /api/capabilities 返回注册表 counts")
        request(port, "POST", "/api/guard/simulate", {"action": "reset"})
        request(port, "POST", "/api/guard/simulate", {"action": "step"})
        step2 = request(port, "POST", "/api/guard/simulate", {"action": "step"})[2]
        before_invalid = guard.load_state()
        invalid_payloads = [b'{"action":', b'   ', b'\xff\xfe', b'["step"]', b'null', b'123', b'"step"', b'true',
                            b'', b'{"action":"bogus"}', b'{"action":1}', b'{"action":true}',
                            b'{"action":"step","step":27}', b'{"action":"step","unknown":1}', b'{}']
        with patch.object(guard, "simulate", side_effect=AssertionError("invalid request mutated demo state")) as simulate:
            invalid_replies = [request_raw(port, "/api/guard/simulate", payload)
                               for payload in invalid_payloads]
        header_invalid = [
            send_raw_http(port, b"POST /api/guard/simulate HTTP/1.0\r\nContent-Type: application/json\r\n\r\n"),
            send_raw_http(port, b"POST /api/guard/simulate HTTP/1.0\r\nContent-Length: abc\r\n\r\n{}"),
            send_raw_http(port, b"POST /api/guard/simulate HTTP/1.0\r\nContent-Length: -5\r\n\r\n"),
            send_raw_http(port, b"POST /api/guard/simulate HTTP/1.0\r\nContent-Length: 2000000\r\n\r\n{}"),
            send_raw_http(port, b"POST /api/guard/simulate HTTP/1.0\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\n{}"),
            send_raw_http(port, b'POST /api/guard/simulate HTTP/1.0\r\nContent-Length: 30\r\n\r\n{"action":"step"}'),
        ]
        real_invalid = [request_raw(port, "/api/guard/simulate", payload)
                        for payload in (b'\xff\xfe', b'{"action":', b'{"action":"step","step":27}', b'{"action":"bogus"}')]
        after_invalid = request(port, "GET", "/api/guard/state")[2]
        check(all(status == 400 and isinstance(body.get("error"), str) and body["error"]
                  and "Traceback" not in body["error"] and os.sep not in body["error"]
                  for status, body in invalid_replies + header_invalid + real_invalid)
              and simulate.call_count == 0
              and guard.load_state() == before_invalid
              and after_invalid["sim"]["index"] == step2["sim"]["index"] == 2
              and after_invalid["clock"] == step2["clock"],
              "simulate strict UTF-8/JSON/Content-Length/action/step contract rejects invalid requests without state changes",
              str(invalid_replies + header_invalid))
        check(request_raw(port, "/api/unknown", b'{"action":')[0] == 404
              and request_raw(port, "/api/unknown", b'')[0] == 404,
              "unknown POST route with invalid or empty body still returns 404")
        back_status, _, back_body = request(port, "POST", "/api/guard/simulate", {"action": "back"})
        check(back_status == 200 and back_body["sim"]["index"] == 1, "POST /api/guard/simulate accepts action=back")
        for _ in range(16):
            request(port, "POST", "/api/guard/simulate", {"action": "step"})
        request(port, "POST", "/api/guard/resolve", {"how": "found"})
        ret_status, _, ret_body = request(port, "POST", "/api/guard/simulate", {"action": "return"})
        check(ret_status == 200 and ret_body.get("returning") is True, "POST /api/guard/simulate accepts action=return")
        with tempfile.TemporaryDirectory() as pub_tmp, patch.object(app, "SESSION_DIR", pub_tmp), \
             patch.object(app, "PUBLIC_DEMO", True), patch.object(app, "_PAIR_CODES", {}):
            bad_pub_status, _, bad_pub_body = request(port, "POST", "/api/guard/simulate", {"action": "bogus"})
            check(bad_pub_status == 400 and "invalid_action" in bad_pub_body.get("error", "")
                  and os.listdir(pub_tmp) == [],
                  "PUBLIC_DEMO rejects invalid simulate action without creating session or state")
        request(port, "POST", "/api/guard/simulate", {"action": "reset"})
        status, _, state = request(port, "GET", "/api/guard/state")
        info = state.get("weatherInfo") or {}
        check(status == 200 and state.get("weatherMode") == "scene" and info.get("used", {}).get("weather") == "大雪"
              and info.get("used", {}).get("source") == "snapshot", "默认场景天气为 12-06 录制大雪")
        status, _, body = request(port, "POST", "/api/guard/weather_mode", {"mode": "live"})
        info = body.get("weatherInfo") or {}
        check(status == 200 and body.get("weatherMode") == "scene" and body.get("notice") and info.get("live") is None
              and info.get("liveAvailable") is False and "离线回放" in info.get("liveNote", ""),
              "离线模式切今日实况：保持场景天气并说明原因")
        check(request(port, "POST", "/api/guard/weather_mode", {"mode": "x"})[0] == 400, "weather_mode 非法参数返回 400")
        status, _, taxi = request(port, "GET", "/api/guard/taxi")
        drive = taxi.get("drive") or {}
        check(status == 200 and taxi.get("uri") is not None and drive.get("source") == "estimate"
              and "估算" in drive.get("text", ""), "离线打车：驾车 ETA 只做估算，不编造路线", str(drive))
    with tempfile.TemporaryDirectory() as state_tmp, \
         patch.object(guard, "STATE_PATH", os.path.join(state_tmp, "guard_state.json")), \
         patch.object(app, "_RATE_BUCKETS", app.OrderedDict()), \
         patch.object(app, "runtime", return_value=(FAKE_KEY, False)), \
         patch.object(app.Handler, "_ensure_state", return_value={"ready": True}), \
         patch.object(amap, "_CACHE", {}), patch.object(quota, "allow", return_value=True), \
         patch.object(quota, "claim", return_value=True), local_server() as port:
        home = amap.snapshot_meta()["home"]
        guard.setup(home, offline=True, home_name="?", radius=800)
        guard.simulate("reset", offline=True)
        for _ in range(13):
            live_probe = guard.simulate("step", offline=True)
        before_weather_score = live_probe["risk"]["score"]
        before_weather_factor = next(f for f in live_probe["risk"]["factors"] if f["key"] == "weather")
        with patch.object(quota, "check_visitor", side_effect=quota.VisitorLimit()):
            status, _, body = request(port, "POST", "/api/guard/weather_mode", {"mode": "live"})
        info = body.get("weatherInfo") or {}
        check(status == 200 and body.get("weatherMode") == "scene" and info.get("live") is None
              and info.get("used", {}).get("source") == "snapshot" and "额度" in info.get("liveNote", "")
              and "额度" in body.get("notice", ""), "今日实况拿不到时不冒充实况：保持录制天气并写明原因", str(info)[:200])
        with patch.object(quota, "check_visitor"),              patch.object(mcp, "call_tool", return_value={"lives": [{"weather": "多云", "temperature": "2"}]}):
            status, _, body = request(port, "POST", "/api/guard/weather_mode", {"mode": "live"})
        info = body.get("weatherInfo") or {}
        after_weather_factor = next(f for f in body["risk"]["factors"] if f["key"] == "weather")
        check(status == 200 and body.get("weatherMode") == "live" and info.get("used", {}).get("weather") == "多云"
              and info.get("used", {}).get("source") == "mcp" and body.get("weather", {}).get("weather") == "多云"
              and info.get("liveAvailable") is True
              and body["risk"]["score"] < before_weather_score
              and after_weather_factor["points"] < before_weather_factor["points"],
              "切到今日实况：同响应重算 WRI 并改用 MCP 天气")
        status, _, body = request(port, "POST", "/api/guard/weather_mode", {"mode": "scene"})
        check(body.get("weatherMode") == "scene" and body.get("weather", {}).get("weather") == "大雪"
              and body["risk"]["score"] == before_weather_score
              and (body.get("weatherInfo") or {}).get("live", {}).get("weather") == "多云", "切回场景天气，同响应恢复 WRI 且保留实况")


def test_watch_concept() -> None:
    print("· 穿戴设备：智能手表（概念）")
    meta = amap.snapshot_meta()
    guard.setup(meta["home"], offline=True, home_name="家", radius=800)
    s = guard.simulate("reset", offline=True)
    w = s["devices"]["watch"]
    check(w["concept"] and w["bound"] and w["wearing"] and w["screen"]["level"] == "safe" and w["screen"]["vibrate"] == "none",
          "默认绑定一块演示手表，安全区内表盘为绿色无震动")
    levels, texts, low = [], [], 0
    for _ in range(27):
        s = guard.simulate("step", offline=True)
        sc = s["devices"]["watch"]["screen"]
        levels.append(sc["level"])
        texts.append(sc["text"] + sc["sub"])
        low = sum(e.get("title") == "手表电量低" for e in s["events"])
    order = [x for i, x in enumerate(levels) if i == 0 or levels[i - 1] != x]
    check(order[:3] == ["safe", "out", "escalated"], "表盘随一键演示 safe → out → escalated", str(order))
    outs = [s2 for s2, lv in zip(texts, levels) if lv == "out"]
    bad = [t for t in outs if re.search(r"[往向朝][东南西北]|[东南西北][边面方侧]", re.sub(r"「[^」]*」|沿[^，]*走", "", t))]
    check(outs and not bad, "手表引导不说东南西北（路名除外）", str(bad[:2]))
    w = s["devices"]["watch"]
    check(w["battery"] < 20 and w["lastReport"] == s["elder"]["updated"] and low == 1
          and [a["type"] for a in w["alerts"]] == ["low_battery"], "演示步进耗电、刷新最后上报，低电量只告警一次")
    again = guard.simulate("reset", offline=True)
    check(guard.simulate("reset", offline=True)["devices"]["watch"] == again["devices"]["watch"], "重新演示手表状态可复现")
    with local_server() as port, patch.object(app, "_RATE_BUCKETS", app.OrderedDict()),          patch.object(app, "runtime", return_value=(None, True)):
        check(request(port, "GET", "/watch")[0] == 200, "/watch 表盘页面可访问")
        check(b'src="/watch?guard=1"' in request(port, "GET", "/guard")[2]
              and b'id="sosBtn"' in request(port, "GET", "/watch?guard=1")[2], "指挥台内嵌可求助的同源手表页")
        check(request(port, "GET", "/api/guard/device")[0] == 405, "GET /api/guard/device 返回 405")
        check(request(port, "POST", "/api/guard/device", {"action": "x"})[0] == 400, "非法 action 返回 400")
        request(port, "POST", "/api/guard/simulate", {"action": "reset"})
        _, _, body = request(port, "POST", "/api/guard/device", {"action": "unwear"})
        w = body["devices"]["watch"]
        check(not w["wearing"] and any(a["type"] == "off_wrist" for a in w["alerts"])
              and any(e["title"] == "手表已摘下" for e in body["events"]), "摘下手表告警并记入事件流")
        _, _, body = request(port, "POST", "/api/guard/device", {"action": "wear"})
        check(body["devices"]["watch"]["wearing"] and not body["devices"]["watch"]["alerts"], "戴回后清除摘下告警")
        _, _, body = request(port, "POST", "/api/guard/device", {"action": "sos"})
        check(body.get("help") and body["devices"]["watch"]["screen"]["level"] == "help"
              and any(e["title"] == "手表 SOS 长按求助" for e in body["events"]), "手表 SOS 等同老人端求助")
        _, _, body = request(port, "POST", "/api/guard/device", {"action": "unbind"})
        status, _, err = request(port, "POST", "/api/guard/device", {"action": "sos"})
        check(not body["devices"]["watch"]["bound"] and body["devices"]["watch"]["screen"] is None
              and status == 409 and err.get("error") == "手表未绑定", "解绑后表盘为空，SOS 返回 409")
        _, _, body = request(port, "POST", "/api/guard/device", {"action": "bind"})
        check(body["devices"]["watch"]["bound"] and body["devices"]["watch"]["battery"] == 38, "重新绑定恢复演示手表")



def test_audit_repairs() -> None:
    print("· 审查修复：绑定 / 离线 / 代理 / 错误 / 配额 / 协查卡")
    meta = amap.snapshot_meta()
    check(meta["radius"] == 800 and all("未签约" in s["note"] and "培训" not in s["note"] for s in meta["stations"]),
          "标准半径为 800 米，候选驿站快照不含受训承诺")
    guard.setup(meta["home"], offline=True, radius=800, reset_demo=True)
    guard.simulate("reset", offline=True)
    bound = []
    for step in range(1, 28):
        snap = guard.simulate("step", offline=True)
        if step in (17, 27):
            snap = guard.dispatch()
            state = guard.load_state()
            token = state["station_helper_token"]
            view = guard.helper_view(token)
            bound.append(view["station_name"] == snap["guide"]["landmark"] == snap["station_helper_target"]["name"])
    check(all(bound) and len(bound) == 2, "第 17/27 步驿站令牌分别绑定当前引导门店")
    state = guard.load_state()
    state["guide"]["landmark"] = "无匹配地标"
    guard.save_state(state)
    snap = guard.dispatch()
    nearest = min(snap["stations"], key=lambda s: amap.dist(s["location"], snap["elder"]["location"]))
    check(snap["station_helper_target"]["name"] == nearest["name"], "无匹配引导地标时选离老人最近的候选驿站")
    state = guard.load_state()
    token = state["station_helper_token"]
    state["help"] = {"time": "18:00", "first_time": "18:00", "count": 1}
    guard.save_state(state)
    view = guard.helper_action(token, "checked_in")
    check(view["status"] == "elder_inside" and guard.snapshot()["station_status"] == "elder_inside"
          and guard.snapshot()["help"] is None, "老人进店回写安置状态并清除已响应求助")
    with open(os.path.join(ROOT, "tools/make_snapshot.py"), encoding="utf-8") as fh:
        generator = fh.read()
    check("店员受过培训" not in generator and "不代表门店合作或接待" in generator
          and "真实场景由社区签约" not in generator, "快照生成脚本不残留培训/签约承诺")
    with open(os.path.join(ROOT, "web/guard.js"), encoding="utf-8") as fh:
        js = fh.read()
    check("function shouldShowSearchSector(s)" in js and "!s.returning" in js
          and "active && shouldShowSearchSector(s)" in js,
          "老人陪同返家期间隐藏搜寻红色扇形")
    check("已安置（老人已进候选驿站）· 等候接回" in js
          and "!isStationSettled(s)" in js and "isStationSettled(s) ? STATION_SETTLED_TEXT" in js,
          "指挥台顶部、处置提示与红色横幅读取驿站安置状态")
    check("data-copy-helper" in js and "data-qr-helper" in js and "navigator.clipboard.writeText(url)" in js
          and "qrcodegen.QrCode.encodeText" in js, "守护者/驿站入口有真实复制和本地二维码交互")
    check("if (options.backgroundQuotaRefresh) void refreshVisitorQuota();" in js
          and "else await refreshVisitorQuota();" in js
          and "backgroundQuotaRefresh: true" in js and "\u6700\u8fd1\u7684 3 \u4f4d" not in js,
          "\u5904\u7f6e\u8fd4\u56de\u5237\u65b0\u989d\u5ea6\uff0c\u771f\u5b9e\u5b9a\u4f4d\u9000\u51fa\u4e0d\u7b49\u5f85\u914d\u989d\u63a5\u53e3")
    for page in ("helper", "station"):
        with open(os.path.join(ROOT, "web", page + ".html"), encoding="utf-8") as fh:
            check("serviceWorker.register('/sw.js')" in fh.read(), page + " 入口独立安装 SW")
    with open(os.path.join(ROOT, "web/sw.js"), encoding="utf-8") as fh:
        sw = fh.read()
    check("guitu-shell-v81" in sw and "'/web/landing-route.js'" in sw and "'/watch?guard=1'" in sw
          and "tokenPage ? url.pathname : request" in sw and "cache.put(shellKey, copy)" in sw
          and "cache.match(url.pathname)" in sw and "key.startsWith('guitu-shell-')" in sw
          and "await caches.delete(CACHE_NAME)" in sw and "throw error" in sw
          and "|| caches.match('/')" not in sw,
          "SW \u53ea\u56de\u843d\u5f53\u524d\u7248\u672c\u7f13\u5b58\u3001\u5b89\u88c5\u5931\u8d25\u4e0d\u6fc0\u6d3b\u6b8b\u7f3a\u58f3\u4e14\u4e0d\u8de8\u7248\u672c/\u6839\u9875\u515c\u5e95")
    with open(os.path.join(ROOT, "web/elder.js"), encoding="utf-8") as fh:
        elder_js = fh.read()
    with open(os.path.join(ROOT, "web/elder.html"), encoding="utf-8") as fh:
        elder_html = fh.read()
    check("/api/session/pair/redeem" in elder_js and "history.replaceState(null, '', location.pathname + location.hash)" in elder_js
          and "/api/session/pair/redeem" in app.POST_ROUTES,
          "老人端页面打开后兑换配对码并移除地址栏令牌")
    check("navigator.serviceWorker.register('/sw.js')" in elder_js
          and elder_js.index("await fetchJSON('/api/session/pair/redeem'") < elder_js.index("navigator.serviceWorker.register('/sw.js')")
          and "serviceWorker.register" not in elder_html,
          "Service Worker registration follows pairing redemption")
    check("healthPayloadError" in js and "capabilitiesPayloadError" in js
          and "value.ok !== true" in js and "Number.isSafeInteger(counts[key])" in js
          and "接口响应不是有效 JSON" in js and "health.capabilities" not in js,
          "运行态势拒绝空/非 JSON/缺字段响应，不把无效数据报为在线")
    with open(os.path.join(ROOT, "app.py"), encoding="utf-8") as f:
        config_route = f.read()
    with open(os.path.join(ROOT, "web", "guard.js"), encoding="utf-8") as f:
        guard_js = f.read()
    with open(os.path.join(ROOT, "web", "elder.js"), encoding="utf-8") as f:
        elder_js = f.read()
    with open(os.path.join(ROOT, "web", "elder.html"), encoding="utf-8") as f:
        elder_html = f.read()
    real_location_button = guard_js[guard_js.index("button.onclick = async () => {", guard_js.index("function bindRealLocation()")):guard_js.index("start.onclick = async () => {", guard_js.index("function bindRealLocation()"))]
    real_location_flow = guard_js[guard_js.index("function bindRealLocation()"):guard_js.index("function bindUI()", guard_js.index("function bindRealLocation()"))]
    check('"realLocationMode": bool(guard.snapshot().get("real_location_mode"))' in config_route
          and "function bindRealLocation()" in guard_js and "getCurrentPosition" in guard_js
          and "requestId !== locationRequest || !dialog.open" not in real_location_button
          and "toast('danger'," in real_location_button
          and "result.real_location_mode !== false" in real_location_button
          and guard_js.index("if (!window.isSecureContext)", guard_js.index("function bindRealLocation()")) < guard_js.index("window.crypto.getRandomValues(attemptBytes)")
          and "pendingCancellation = pendingCancellation.then(() => sendCancellation(attemptId))" in guard_js
          and "await sendCancellation(pendingCancelAttempt)" in guard_js
          and "{ isCurrent: () => requestId === locationRequest && dialog.open, returnError: true }" in real_location_flow
          and "if (pendingRealAttempt === attemptId) pendingRealAttempt = ''" in real_location_flow
          and "button.setAttribute('aria-busy', 'true')" in real_location_button
          and "button.removeAttribute('aria-busy')" in real_location_button
          and r"button.textContent = '\u6b63\u5728\u9000\u51fa\u2026'" in real_location_button
          and "dialog.addEventListener('close', () => {" in guard_js
          and "action: 'cancel_real', attemptId" in guard_js
          and '"real_location_attempt"] = attempt_id' in config_route
          and "if (requestId === locationRequest && dialog.open)" in guard_js
          and "previousRealMode && !s.real_location_mode" in guard_js
          and r"\u64cd\u4f5c\u5931\u8d25" in guard_js
          and "renderLocationStatus" in elder_js and "guard.ignored" in elder_js
          and 'id="location-status"' in elder_html and "locationError" in elder_js
          and "window.isSecureContext" in elder_js,
          "real-location UI covers consent, report status, disconnect and secure context")
    with open(os.path.join(ROOT, "web/guard.css"), encoding="utf-8") as fh:
        css = fh.read()
    check("flex-wrap: wrap; gap: 4px; min-width: 0; max-width: 100%; overflow: visible" in css
          and "@media (min-width: 1081px) and (max-width: 1440px)" in css
          and "max-width: calc(100% - 78px)" in css
          and ".links { flex: 1 1 100%; width: 100%; justify-content: flex-start; }" in css
          and "min-height: 44px; padding-inline: 10px; color: var(--warn);" in css
          and ".real-location-fields { grid-template-columns: minmax(0, 1fr); }" in css
          and ".settings .real-location-form { max-height: 90vh; max-height: 90dvh; }" in css
          and "font-size: 16px; padding: 8px 9px;" in css
          and "max-height: 90dvh;" in css
          and "pip.hidden = narrowMap;" in guard_js and "pipOpen.hidden = !narrowMap;" in guard_js
          and "MAP.cancelPendingBasemapLoads();" in guard_js
          and "cancelPendingBasemapLoads()" in open(os.path.join(ROOT, "web/map.js"), encoding="utf-8").read()
          and "img._cancelPendingLoad" in open(os.path.join(ROOT, "web/map.js"), encoding="utf-8").read()
          and "if (this._cancelBaseLoad) this._cancelBaseLoad();" in open(os.path.join(ROOT, "web/map.js"), encoding="utf-8").read(),
          "指挥台顶栏操作可换行完整显示，移动端地图图例与工具留有间距")
    with open(os.path.join(ROOT, "web/helper.js"), encoding="utf-8") as fh:
        check("if (flushedCount > 0 && !pending.length)" in fh.read(), "空离线队列不覆盖正常同步反馈")
    with patch.object(app, "load_config", return_value={"amap_js_key": "test-js", "amap_js_security_code": "secret"}), \
         patch.object(app, "runtime", return_value=(None, True)), \
         patch.object(app.urllib.request, "urlopen", side_effect=AssertionError("mock 禁止出网")) as upstream, local_server() as port:
        config = request(port, "GET", "/api/config")[2]
        code = request(port, "GET", "/_AMapService/v3/vectormap?key=test-js")[0]
        check(config["serviceHost"] == "" and code == 503 and not upstream.called, "mock 配置不提供代理且代理 503 零出网")
    with patch.object(app, "FORCE_MOCK", False), patch.object(app, "runtime", return_value=(FAKE_KEY, False)), \
         patch.object(app, "load_config", return_value={"amap_js_key": "test-js", "amap_js_security_code": "secret"}), \
         patch.object(app, "_RATE_BUCKETS", app.OrderedDict()), \
         patch.object(app.urllib.request, "urlopen", side_effect=AssertionError("非法代理禁止出网")) as upstream, local_server() as port:
        codes = [request(port, "GET", suffix)[0] for suffix in (
            "/_AMapService/v3/place/around?key=test-js", "/_AMapService/v3/vectormap?key=other",
            "/_AMapService/v3/vectormap", "/_AMapService/v4/map/styles?key=test-js&key=other")]
        check(codes == [404, 403, 403, 403] and not upstream.called, "代理拒绝 Web 配额路径、异 Key、缺 Key 和重复 Key")
        log_status, log_headers, _ = request(port, "GET", "/_AMapService/v3/log/init?eventId=resource.load&product=JsInit")
        check(log_status == 200 and "javascript" in str(log_headers.get("Content-Type", "")) and not upstream.called,
              "JS API 埋点 v3/log/init 本地空脚本应答、不出网、控制台不报 404")
    http_error = urllib.error.HTTPError("http://test", 403, "denied", {}, io.BytesIO(b'{"infocode":"10003","errmsg":"INVALID_USER_KEY"}'))
    check("infocode=10003" in amap._http_error_text(http_error), "高德 Web HTTP 错误响应体的 infocode/errmsg 透传")
    with patch.object(amap, "get_json", return_value={"status": "0", "errcode": "9", "infocode": "10003", "info": "INVALID_USER_KEY"}):
        try:
            amap.web_json("test", {})
            web_error = ""
        except amap.AmapError as exc:
            web_error = str(exc)
    check(all(value in web_error for value in ("status 0", "errcode 9", "infocode 10003", "INVALID_USER_KEY")),
          "高德 Web JSON 业务失败透传 status/errcode/infocode/info")
    mcp_http_error = urllib.error.HTTPError("http://test", 429, "limited", {}, io.BytesIO(b'{"error":{"code":-32001,"message":"TOO_MANY_REQUESTS"}}'))
    falcon_http_error = urllib.error.HTTPError("http://test", 403, "denied", {}, io.BytesIO(b'{"errcode":10001,"errmsg":"INVALID_USER_KEY"}'))
    check("TOO_MANY_REQUESTS" in mcp._http_error_text(mcp_http_error)
          and "errcode=10001" in falcon._http_error_text(falcon_http_error), "MCP/Falcon HTTP 错误响应体文本/errcode 透传")
    with patch.object(falcon.urllib.request, "urlopen", side_effect=urllib.error.HTTPError("http://test", 403, "denied", {}, None)):
        try:
            falcon._request("GET", "service/list", {})
            message = ""
        except falcon.FalconError as exc:
            message = str(exc)
    check("HTTP 403" in message, "猎鹰 HTTP 状态透传")
    with patch.object(quota, "claim", return_value=True), patch.object(falcon, "_request", return_value={"errcode": 10001, "errmsg": "INVALID_USER_KEY"}):
        try:
            falcon._call("GET", "service/list", {}, "测试")
            message = ""
        except falcon.FalconError as exc:
            message = str(exc)
    check("10001" in message and "INVALID_USER_KEY" in message, "猎鹰 errcode 与 errmsg 透传")
    messages = []
    for response in ({"error": {"code": -32001, "message": "UPSTREAM_DENIED"}},
                     {"result": {"isError": True, "content": [{"type": "text", "text": "infocode 10003"}]}}):
        with patch.object(quota, "claim", return_value=True), patch.object(mcp, "_post_json", return_value=response):
            try:
                mcp._rpc(FAKE_KEY, "tools/call")
                messages.append("")
            except mcp.McpError as exc:
                messages.append(str(exc))
    check("-32001" in messages[0] and "UPSTREAM_DENIED" in messages[0] and "10003" in messages[1],
          "MCP JSON-RPC 错误码/文本与 isError 文本保留")
    check("UPSTREAM_DENIED" in amap._failure_reason(mcp.McpError("UPSTREAM_DENIED")), "amap 兜底保留 MCP 具体错误")
    with tempfile.TemporaryDirectory() as tmp, patch.object(quota, "QUOTA_PATH", os.path.join(tmp, "quota.json")), \
         quota.visitor("audit-auto", "198.51.100.60"), quota.demo_visitor_budget():
        for _ in range(12):
            quota.claim("search")
        reason = quota.visitor_failure_reason()
        check("自动演示 12 次额度已用完" in reason and "另保留 4 次供手动体验" in reason
              and "全站剩余" in reason and quota.visitor_status()["remaining"] == 4, "自动演示额度明确保留 4 次手动体验")
    with patch.object(amap, "_CACHE", {}), patch.object(quota, "check_visitor", side_effect=quota.VisitorLimit()), \
         patch.object(quota, "visitor_failure_reason", return_value="本访客今日 16 次实时体验额度已用完（全站剩余：mcp 90）"):
        _, trace = traced(amap.navi_uri, FAKE_KEY, "121.473700,31.230400")
        check(any("全站剩余" in row.get("fallback", "") for row in trace), "自定义坐标导航兜底也显示访客与全站额度")
    state = guard.load_state()
    state["elder"]["location"] = meta["sim_path"][13]
    state["status"] = "out"
    guard.save_state(state)
    photo = "data:image/jpeg;base64,/9j/AA=="
    saved = guard.save_card_photo(photo)
    check(saved["has_photo"] and "photo" not in guard.snapshot()["profile"], "协查照片保存到档案但不进入公开状态档案")
    published = guard.publish_card()
    token = published["token"]
    shared = guard.card(None, True, token)
    check(published["expires_in"] == 86400 and shared["has_photo"] and shared["profile"]["photo"] == photo
          and "age" not in shared["profile"] and "condition" not in shared["profile"] and not shared["trail"]
          and not shared["search"] and "location" not in (shared["stations"][0] if shared["stations"] else {}),
          "24 小时协查链接含近照但最小披露敏感档案/轨迹/驿站坐标")
    with patch.object(guard.time, "time", return_value=published["expires_at"] + 1):
        check(guard.card(None, True, token).get("expired"), "协查链接到期失效")
    guard.revoke_card(token)
    check(guard.card(None, True, token).get("revoked"), "协查链接撤回立即失效")
    guard.resolve("home", offline=True)
    check(not guard.snapshot()["station_helper_url"] and not guard.helper_view(state["station_helper_token"])["ready"],
          "接回家后撤销本次驿站令牌，避免下一次外出复用旧安置状态")


def main() -> None:
    # http.client 只访问当前用例的 loopback 服务，所有 urllib 上游调用都必须打桩。
    with tempfile.TemporaryDirectory() as tmp, \
         patch.object(guard, "STATE_PATH", os.path.join(tmp, "state.json")), \
         patch.object(quota, "QUOTA_PATH", os.path.join(tmp, "quota.json")), \
         patch.object(app, "load_config", side_effect=AssertionError("测试不读取 Key 配置")), \
         patch.object(urllib.request, "urlopen", side_effect=AssertionError("测试不允许联网")) as urlopen:
        test_units()
        test_scenario()
        test_live_fallbacks()
        test_mcp_walking_and_regeo()
        test_live_simulation()
        test_http()
        test_ledger()
        test_public_sessions()
        test_visitor_budget()
        test_round_two_geo()
        test_return_home()
        test_review_fixes()
        test_watch_concept()
        test_audit_repairs()
        check(not urlopen.called, "全部测试均未尝试访问外网")
    passed = sum(1 for ok, _ in RESULTS if ok)
    print(f"\n{passed}/{len(RESULTS)} 通过")
    sys.exit(0 if passed == len(RESULTS) else 1)


if __name__ == "__main__":
    main()




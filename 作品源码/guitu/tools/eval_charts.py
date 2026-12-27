"""用带 Pillow 的离线 Python 渲染 A4 可用的归途雷达评估图。"""
from __future__ import annotations

import argparse
from functools import lru_cache
import json
import os
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
WIDTH, HEIGHT = 1500, 850
INK = "#173241"
MUTED = "#46616D"
TEAL = "#007875"
BLUE = "#2776A5"
RUST = "#AD5039"
VIOLET = "#6952A1"
GRID = "#D6E2E7"
FONT_DIR = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"


@lru_cache(maxsize=None)
def font(size, bold=False):
    return ImageFont.truetype(str(FONT_DIR / ("msyhbd.ttc" if bold else "msyh.ttc")), size)


class Chart:
    def __init__(self, title, subtitle, note):
        self.image = Image.new("RGB", (WIDTH, HEIGHT), "white")
        self.draw = ImageDraw.Draw(self.image)
        self.text(65, 55, title, INK, 53, bold=True)
        self.text(66, 132, subtitle, MUTED, 28)
        self.draw.line((65, 187, 1435, 187), fill=GRID, width=2)
        self.draw.line((65, 760, 1435, 760), fill=GRID, width=2)
        self.text(65, 787, note, MUTED, 25)

    def text(self, x, y, text, color=INK, size=29, *, anchor="lt", bold=False):
        self.draw.text((x, y), str(text), fill=color, font=font(size, bold), anchor=anchor)

    def key(self, x, y, color, value):
        self.draw.rounded_rectangle((x, y + 4, x + 25, y + 26), radius=4, fill=color)
        self.text(x + 40, y, value, size=27)

    def save(self, out, name):
        self.image.save(out / name, dpi=(300, 300), optimize=True)


def percent(rate, digits=1):
    return f"{rate:.{digits}%}"


def bar(draw, x, y, width, height, color):
    draw.rounded_rectangle((x, y, x + max(2, width), y + height), radius=4, fill=color)


def boundary_chart(data, out):
    core = data["boundary"]["800"]["all"]["delay_s"]
    chart = Chart(f"800 米围栏的越界提醒 P90 为 {core['p90']:.1f} 秒",
                  "从首次越界真值到首次报点判定 · 仅配对首次真实出圈期间的首次系统判定",
                  "每秒定位回调与定位上报成功均为仿真假设。长尾与漏检见评估报告。")
    chart.key(995, 222, TEAL, "中位数")
    chart.key(1195, 222, BLUE, "P90")
    left, right = 330, 1360
    plot_width = right - left
    for tick in range(0, 35, 5):
        xx = left + plot_width * tick / 30
        chart.draw.line((xx, 300, xx, 670), fill=GRID, width=2)
        chart.text(xx, 695, tick, MUTED, 25, anchor="mt")
    for y, (radius, values) in zip((326, 447, 568), data["boundary"].items()):
        item = values["all"]["delay_s"]
        chart.text(74, y + 4, f"{radius} 米", size=32, bold=True)
        chart.text(74, y + 47, f"配对 {item['n']}/{values['all']['truth_crossed']} 趟", MUTED, 25)
        for i, (field, color) in enumerate((("p50", TEAL), ("p90", BLUE))):
            value = item[field]
            width = plot_width * value / 30
            bar(chart.draw, left, y + i * 40, width, 27, color)
            chart.text(left + width + 13, y + i * 40 - 1, f"{value:.1f}", color, 24)
    chart.text(1441, 695, "秒", MUTED, 25, anchor="rt")
    chart.save(out, "01-越界提醒时延.png")


def escalation_chart(data, out):
    chart = Chart("缩小围栏提高升级率，也增加误升级",
                  f"各半径使用相同 {data['n_per_class']} 趟走失型、{data['n_per_class']} 趟正常外出型 · 升级阈值 60 分",
                  "走失型以出门后 90 分钟为观察窗。正常外出型观察至返家或 155 分钟。")
    chart.key(775, 218, TEAL, "走失型升级比例")
    chart.key(1105, 218, RUST, "正常型误升级比例")
    left, right = 310, 1360
    for tick in range(0, 101, 20):
        xx = left + (right - left) * tick / 100
        chart.draw.line((xx, 285, xx, 665), fill=GRID, width=2)
        chart.text(xx, 691, f"{tick}%", MUTED, 25, anchor="mt")
    for y, (radius, item) in zip((310, 432, 554), data["escalation"].items()):
        chart.text(74, y + 4, f"{radius} 米", size=32, bold=True)
        for i, (measure, color) in enumerate((("lost_upgraded", TEAL), ("normal_upgraded", RUST))):
            rate = item[measure]["rate"]
            width = (right - left) * rate
            top = y + i * 42
            bar(chart.draw, left, top, width, 26, color)
            low, high = item[measure]["ci95"]
            x0, x1 = left + (right - left) * low, left + (right - left) * high
            chart.draw.line((x0, top + 13, x1, top + 13), fill=INK, width=3)
            for end in (x0, x1):
                chart.draw.line((end, top + 7, end, top + 19), fill=INK, width=2)
            chart.text(x1 + 12, top - 3, percent(rate), color, 24)
    chart.save(out, "02-围栏半径与升级.png")


def line_plot(chart, labels, series):
    left, right, top, bottom = 155, 1350, 296, 650
    for tick in range(0, 101, 20):
        y = bottom - (bottom - top) * tick / 100
        chart.draw.line((left, y, right, y), fill=GRID, width=2)
        chart.text(left - 18, y - 13, f"{tick}%", MUTED, 25, anchor="rt")
    xs = [left + 60 + (right - left - 120) * i / (len(labels) - 1) for i in range(len(labels))]
    for x, label in zip(xs, labels):
        chart.text(x, bottom + 24, label, MUTED, 27, anchor="mt")
    for color, values in series:
        pts = [(x, bottom - (bottom - top) * y) for x, y in zip(xs, values)]
        chart.draw.line(pts, fill=color, width=5)
        for x, y in pts:
            chart.draw.ellipse((x - 7, y - 7, x + 7, y + 7), fill=color)


def anchor_chart(data, out):
    items = data["anchor_prediction"]
    chart = Chart(f"第 5 个定位点的锚点前二命中率达 {percent(items['5']['all']['top2']['rate'], 0)}",
                  f"{items['5']['all']['top2']['n']} 趟锚点定向样本 · 其中 {data['sample']['route_counts']['lost_road']} 趟起步于实录道路",
                  "按出门后的有效上报点计数。路口转向与滞留会改变排序。")
    chart.key(744, 222, TEAL, "首位命中")
    chart.key(968, 222, BLUE, "前二命中")
    chart.key(1192, 222, RUST, "有行进方向")
    line_plot(chart, [f"第 {n} 点" for n in items], [(color, [row["all"][field]["rate"] for row in items.values()])
              for color, field in ((TEAL, "top1"), (BLUE, "top2"), (RUST, "heading_available"))])
    chart.save(out, "03-记忆锚点命中.png")


def search_chart(data, out):
    items = data["search"]["0"]
    half_hour = items["30"]["all"]
    chart = Chart(f"失联半小时，核心扇区用 {percent(half_hour['core_area_over_circle']['p50'])} 面积命中 {percent(half_hour['core_hit_all']['rate'])}",
                  f"{data['n_per_class']} 趟走失型样本 · 以最后位置和估计步速生成区域 · 仅计失联时长",
                  "扇区面积按有方向子集取中位数。扇区命中率包含无方向样本。")
    chart.key(335, 222, TEAL, "扇区命中率")
    chart.key(685, 222, BLUE, "全向圆命中率")
    chart.key(1050, 222, RUST, "扇区面积 / 圆面积")
    line_plot(chart, [f"{m} 分钟" for m in items], [(color, [row["all"][field][key] for row in items.values()])
              for color, field, key in ((TEAL, "core_hit_all", "rate"), (BLUE, "simple_circle_hit", "rate"),
                                        (RUST, "core_area_over_circle", "p50"))])
    chart.save(out, "04-搜寻面积与命中.png")


def quota_chart(data, out):
    scenarios = data["quota"]["scenarios"]
    chart = Chart(f"按需调用使正常外出估算调用量减少 {percent(scenarios['normal_only']['saved_ratio'])}",
                  f"{scenarios['mixed_stress']['n']} 趟实时分支打桩回放 · 每趟调用量均值 · 真实网络 0 次",
                  "每趟冷启动缓存，保留途中复用。已绕过公开演示访客和全局预算。")
    chart.key(936, 222, TEAL, "按需调用")
    chart.key(1164, 222, BLUE, "逐点全调用")
    left, right = 310, 1350
    maximum = 200 * max(1, int(max(row["per_trip"]["naive"]["mean"] for row in scenarios.values()) / 200) + 1)
    for tick in range(0, maximum + 1, 200):
        xx = left + (right - left) * tick / maximum
        chart.draw.line((xx, 294, xx, 667), fill=GRID, width=2)
        chart.text(xx, 691, tick, MUTED, 25, anchor="mt")
    for y, (scenario, label) in zip((318, 435, 552), (("normal_only", "正常外出"),
                                                    ("lost_only", "走失压力"), ("mixed_stress", "等量混合"))):
        row = scenarios[scenario]
        chart.text(74, y + 6, label, size=32, bold=True)
        chart.text(74, y + 49, f"{row['n']} 趟", MUTED, 25)
        for i, (field, color) in enumerate((("governed", TEAL), ("naive", BLUE))):
            value = row["per_trip"][field]["mean"]
            width = (right - left) * value / maximum
            top = y + i * 40
            bar(chart.draw, left, top, width, 27, color)
            chart.text(left + width + 13, top - 3, f"{value:.0f}", color, 24)
    chart.save(out, "05-配额节省.png")


def same_area_chart(data, out):
    items = data["search"]["0"]
    sample = items["30"]["all"]
    n = sample["core_hit_with_heading"]["n"]
    chart = Chart("同面积下，半小时的扇区命中率更高",
                  f"两种形状在同一批 {n} 趟有方向的样本上比较 · 均以最后成功报点为圆心",
                  "扇区优势随断报时长变化。纵轴为真值落入区域的比例。")
    chart.key(790, 222, TEAL, "核心扇区")
    chart.key(1100, 222, VIOLET, "同面积圆")
    line_plot(chart, [f"{m} 分钟" for m in items], [(color, [row["all"][field]["rate"] for row in items.values()])
              for color, field in ((TEAL, "core_hit_with_heading"), (VIOLET, "equal_area_circle_hit_with_heading"))])
    chart.save(out, "06-搜寻同面积对照.png")


def sensitivity_chart(data, out):
    items = data["sensitivity"]["one_factor_at_a_time"]
    labels = ("基准", "电量缺失", "正常长途 30%", "步速 −20%", "步速 +20%")
    chart = Chart("步速主要影响升级覆盖，合法长途增加误升级",
                  f"800 米围栏 · 各情景两类各 {data['n_per_class']} 趟 · 同用出门后 90 分钟观察窗",
                  "横线表示 Wilson 95% 区间。仿真生成比例用于压力测试。")
    chart.key(800, 222, TEAL, "走失型升级")
    chart.key(1100, 222, RUST, "正常型误升级")
    left, right = 305, 1360
    for tick in range(0, 101, 20):
        x = left + (right - left) * tick / 100
        chart.draw.line((x, 290, x, 692), fill=GRID, width=2)
        chart.text(x, 710, f"{tick}%", MUTED, 23, anchor="mt")
    for i, (label, item) in enumerate(zip(labels, items.values())):
        y = 305 + i * 77
        chart.text(72, y + 12, label, size=30, bold=True)
        for offset, (field, color) in enumerate((("lost_upgraded", TEAL), ("normal_upgraded", RUST))):
            stat = item[field] if offset == 0 else item["normal_upgraded_by_min"]["90"]
            top = y + offset * 30
            rate, (low, high) = stat["rate"], stat["ci95"]
            bar(chart.draw, left, top, (right - left) * rate, 19, color)
            x0, x1 = left + (right - left) * low, left + (right - left) * high
            chart.draw.line((x0, top + 9, x1, top + 9), fill=INK, width=2)
            chart.text(x1 + 10, top - 5, percent(rate), color, 23)
    chart.save(out, "07-升级敏感性.png")


def main():
    parser = argparse.ArgumentParser(description="用评估 JSON 生成归途雷达 PNG 图表")
    parser.add_argument("--report", type=Path, default=ROOT / "data/eval/eval_report.json")
    parser.add_argument("--out", type=Path, default=ROOT.parent / "docs/评估图表")
    args = parser.parse_args()
    result = json.loads(args.report.read_text(encoding="utf-8"))
    args.out.mkdir(parents=True, exist_ok=True)
    charts = (boundary_chart, escalation_chart, anchor_chart, search_chart, quota_chart, same_area_chart, sensitivity_chart)
    for draw in charts:
        draw(result, args.out)
    print(f"已生成 {len(charts)} 张 PNG 图表 · {args.out.resolve()}")


if __name__ == "__main__":
    main()

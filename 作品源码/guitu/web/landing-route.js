// 将上报时间轴映射到完整道路。坐标和返回的弧长均为世界单位。
(() => {
  'use strict';

  const UNIT = 0.075;
  const MAX_OFFSET = 100 * UNIT;
  const MATCH_SLACK = 3 * UNIT; // 路口、折返处允许保留与最近投影相差几米的候选
  const valid = p => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
  const length = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

  function original(points) {
    const distances = [];
    let d = 0;
    for (let i = 0; i < points.length; i++) {
      // 无效上报保留原索引，无法测量的相邻段不计长度。
      if (i && valid(points[i - 1]) && valid(points[i])) d += length(points[i - 1], points[i]);
      distances.push(d);
    }
    return { points, distances };
  }

  function projections(p, points, acc) {
    const candidates = [];
    let nearest = Infinity;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const x = p[0] - a[0], z = p[1] - a[1];
      const t = Math.max(0, Math.min(1, (x * dx + z * dz) / (dx * dx + dz * dz)));
      const error = Math.hypot(x - t * dx, z - t * dz);
      if (error > MAX_OFFSET) continue;
      nearest = Math.min(nearest, error);
      const d = acc[i - 1] + t * (acc[i] - acc[i - 1]);
      candidates.push({ d, error });
    }
    // 先看整条路的最近距离，不能为了单调把倒序上报硬推到远处的路段端点。
    return candidates.filter(c => c.error <= nearest + MATCH_SLACK);
  }

  function align(reports, geometry) {
    if (!Array.isArray(reports)) return original([]);
    if (reports.length < 2 || !Array.isArray(geometry)) return original(reports);
    for (const p of reports) if (!valid(p)) return original(reports);

    const points = [], acc = [];
    let total = 0;
    for (const p of geometry) {
      if (!valid(p)) return original(reports);
      if (points.length) {
        const step = length(points[points.length - 1], p);
        if (step === 0) continue; // 仅去相邻重复，保留环路再次经过的点
        total += step;
        if (!Number.isFinite(total)) return original(reports);
      }
      points.push(p);
      acc.push(total);
    }
    if (points.length < 2 || length(reports[0], points[0]) > MAX_OFFSET) return original(reports);

    // 家吸附到道路起点，不添加穿楼的连接线。候选按弧长有序，用前缀最小值
    // 求整条时间轴上误差平方和最小的单调路径，避免在折返处贪心选错方向。
    let previous = [{ d: 0, cost: 0 }];
    for (let i = 1; i < reports.length; i++) {
      const next = [];
      let j = 0, best = null;
      for (const { d, error } of projections(reports[i], points, acc)) {
        while (j < previous.length && previous[j].d <= d) {
          const candidate = previous[j++];
          if (!best || candidate.cost < best.cost) best = candidate;
        }
        if (best) next.push({ d, cost: best.cost + error * error, prev: best });
      }
      if (!next.length) return original(reports);
      previous = next;
    }

    let end = previous.reduce((a, b) => a.cost <= b.cost ? a : b);
    if (end.d === 0) return original(reports);
    const distances = new Array(reports.length);
    for (let i = distances.length - 1; i >= 0; i--, end = end.prev) distances[i] = end.d;
    return { points, distances };
  }

  const api = { align };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.LandingRoute = api;
})();

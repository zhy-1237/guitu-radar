// node --test tests/landing_route.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { align } = require('../web/landing-route.js');
const { meta } = require('../data/demo_snapshot.json');

const UNIT = 0.075;
const gap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function demo() {
  const [lon, lat] = meta.home.split(',').map(Number);
  const kz = 6371000 * Math.PI / 180 * UNIT;
  const kx = kz * Math.cos(lat * Math.PI / 180);
  function world(v) {
    const [x, y] = Array.isArray(v) ? v : v.split(',').map(Number);
    return [(x - lon) * kx, (lat - y) * kz];
  }
  return {
    reports: [meta.home, ...meta.sim_path].map(world),
    geometry: meta.route_to_anchor.geometry.map(world),
  };
}

function pointAt(points, d) {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], len = gap(a, b);
    if (d <= len) return a.map((v, k) => v + (b[k] - v) * d / len);
    d -= len;
  }
  return points.at(-1);
}

function expectOriginal(reports, geometry) {
  let total = 0;
  const distances = reports.map((p, i) => i ? (total += gap(reports[i - 1], p)) : 0);
  assert.deepEqual(align(reports, geometry), { points: reports, distances });
}

test('实际快照：完整道路去重、不从家拉线，每个时间键对应实际沿路位置，保留未走尾段', () => {
  const { reports, geometry } = demo();
  const { points, distances } = align(reports, geometry);
  assert.deepEqual(points, geometry.filter((p, i) => !i || gap(p, geometry[i - 1]) > 0));
  assert.ok(points.length < geometry.length && points.length > reports.length);
  assert.ok(gap(points[0], reports[0]) > 0);
  assert.equal(distances.length, reports.length);
  assert.equal(distances[0], 0);
  for (let i = 1; i < reports.length; i++) {
    assert.ok(distances[i] > distances[i - 1]);
    assert.ok(Math.abs(distances[i] / UNIT - i * meta.step_m) < 0.2, `第 ${i} 个时间键的里程`);
    assert.ok(gap(pointAt(points, distances[i]), reports[i]) < 0.1 * UNIT, `第 ${i} 个上报点的投影`);
  }
  const total = points.slice(1).reduce((d, p, i) => d + gap(points[i], p), 0);
  assert.ok(total - distances.at(-1) > 90 * UNIT);
});

test('投影在线段内部，沿折角累计；重复上报保留时间键，输入可冻结', () => {
  const reports = Object.freeze([[0, 0], [4, 1.5], [4, 1.5], [7.5, 6]].map(Object.freeze));
  const geometry = Object.freeze([[1, 1], [7, 1], [7, 1], [7, 9]].map(Object.freeze));
  assert.deepEqual(align(reports, geometry), {
    points: [[1, 1], [7, 1], [7, 9]], distances: [0, 3, 3, 11],
  });
});

test('折返路段：首个定位略偏向回程，结合后续上报判定去程', () => {
  const geometry = [[0, 0], [10, 0], [10, 0.3], [0, 0.3]];
  const reports = [[0, 0], [3, 0.2], [8, 0], [3, 0.3]];
  assert.deepEqual(align(reports, geometry), { points: geometry, distances: [0, 3, 8, 17.3] });
});

test('环路：非相邻的相同道路点不能去掉，二次经过时使用后面的弧长', () => {
  const geometry = [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0], [-4, 0]];
  const reports = [[0, 0], [2, 4], [0, 0], [-2, 0]];
  assert.deepEqual(align(reports, geometry), { points: geometry, distances: [0, 10, 16, 18] });
});

test('实际快照：倒序、相邻上报交换、离路异常均整条回退', () => {
  const { reports, geometry } = demo();
  expectOriginal(reports, [...geometry].reverse());
  [reports[10], reports[11]] = [reports[11], reports[10]];
  expectOriginal(reports, geometry);
  [reports[10], reports[11]] = [reports[11], reports[10]];
  reports[12] = [-100, 100];
  expectOriginal(reports, geometry);
});

test('离路门限按米折算；不能用道路端点掩盖倒序或完全没有前进的轨迹', () => {
  const road = [[0, 0], [5, 0], [10, 0]];
  assert.deepEqual(align([[0, 0], [3, 99 * UNIT]], road).distances, [0, 3]);
  expectOriginal([[0, 0], [3, 101 * UNIT]], road);
  expectOriginal([[0, 0], [8, 0], [4, 0]], road);
  expectOriginal([[0, 0], [-2, 0]], road);
});

test('路线缺失、退化或含无效点时不拼接断路，回退保留原始重复上报', () => {
  const reports = [[0, 0], [3, 4], [3, 4], [6, 0]];
  for (const road of [undefined, null, {}, [], [[0, 0]], [[0, 0], [0, 0]]]) expectOriginal(reports, road);
  for (const bad of [null, [], [2], ['2', 3], [NaN, 2], [3, Infinity]]) {
    expectOriginal(reports, [[0, 0], bad, [8, 0]]);
  }
});

test('空、单点及无效上报：保留索引，不让 NaN 传播到后续里程', () => {
  const road = [[0, 0], [10, 0]];
  assert.deepEqual(align(null, road), { points: [], distances: [] });
  expectOriginal([], road);
  expectOriginal([[0, 0]], road);
  for (const bad of [null, [1], [NaN, 3], [4, Infinity]]) {
    const reports = [[0, 0], [1, 0], bad, [4, 0], [7, 4]];
    assert.deepEqual(align(reports, road), { points: reports, distances: [0, 1, 1, 1, 6] });
  }
});

test('无 DOM、无 CommonJS 时使用 globalThis.LandingRoute，输出与 Node 一致', () => {
  const context = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../web/landing-route.js'), 'utf8'), context);
  const { reports, geometry } = demo();
  const result = context.LandingRoute.align(reports, geometry);
  assert.deepEqual([...result.points], align(reports, geometry).points);
  assert.deepEqual([...result.distances], align(reports, geometry).distances);
});

test('开屏路线来源一致：老人、主 trail、青色纠偏与虚线均复用 canonical walk', () => {
  const landing = fs.readFileSync(require.resolve('../web/landing.js'), 'utf8');
  assert.match(landing, /W\.trail = ribbon\(W\.walk\.pts/);
  assert.match(landing, /W\.track = ribbon\(cutAt\(W\.walk/);
  assert.match(landing, /const routeHome = polyline\(cutAt\(W\.walk/);
  assert.match(landing, /const geom = W\.walk && W\.walk\.pts\.length > 1/);
  assert.match(landing, /W\.routes\[ri\] = ribbon\(geom,/);
  assert.doesNotMatch(landing, /ribbon\(geom\.map/);
  assert.doesNotMatch(landing, /const tw = D\.track\.map\(\(q\) => toW\(q\)\)/);
  assert.doesNotMatch(landing, /const geom = \(D\.steps\[ri\]\.route_home/);
});

test('底图 bounds 与快照 PNG 配准元数据保持明确且 wide 不被近景 bounds 缩小', () => {
  const snapshot = JSON.parse(fs.readFileSync(require.resolve('../data/demo_snapshot.json'), 'utf8'));
  const near = snapshot.meta.basemap.bounds;
  const wide = snapshot.meta.basemap_wide.bounds;
  assert.deepEqual(near, { west: 116.463822, east: 116.485794, south: 39.986113, north: 40.002946 });
  assert.deepEqual(wide, { west: 116.452835, east: 116.496781, south: 39.977695, north: 40.011361 });
  assert.equal(snapshot.meta.basemap.size[0], 1024);
  assert.equal(snapshot.meta.basemap.scale, 2);
  assert.equal(snapshot.meta.basemap.file, 'demo_basemap.png');
});
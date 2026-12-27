// node --test tests/lab.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {
  decodeHeatFrame,
  interpolateGrid, interpolateZoneProbabilities, zoneSegmentsAt, zoneBand,
  blendHeatGrid,
  bayesUpdate,
  bayesChange,
  searchedPayload,
  recordedTime, segmentLocation, priorityList, curveWindow, curveAt,
  activeRoutes, runFailure, updateBody, initialParams, sanitize,
  zonePercent, restoreCommittedTimelineState, timelineInteractionState,
} = require('../web/lab.js');
const fixture = require('./fixtures/lab-results.cjs');

const encoded = (values) => Buffer.from(Uint8Array.from(values)).toString('base64');

test('录制时间保留录制地时区，优先使用分区名称中的百米距离，缺少名称则取整', () => {
  assert.equal(recordedTime('2026-12-26T18:31:03+08:00'), '2026-12-26 18:31');
  assert.equal(segmentLocation({direction: '附近', name: '最后位置附近'}), '最后位置附近');
  assert.equal(segmentLocation({direction: '东', name: '东，约 400 米', ringLabel: '距最后位置约 450 米'}), '往东约 400 米');
  assert.equal(segmentLocation({direction: '西南', name: '西南，约 636 米'}), '往西南约 600 米');
  assert.equal(segmentLocation({direction: '东北', ringLabel: '距最后位置约 899 米'}), '往东北约 900 米');
  assert.equal(segmentLocation({direction: '北'}), '往北');
});

test('429 限速保留重试入口，只有预算明确归零才提示额度用完', () => {
  for (const retryAfter of [4, '4']) {
    const failure = runFailure({ status: 429, retryAfter });
    assert.ok(!failure.exhausted);
    assert.match(failure.message, /4 秒后重试/);
  }
  assert.ok(!runFailure({ status: 429 }).exhausted);
  assert.ok(!runFailure({ status: 429, budget: { runsRemaining: 3 } }).exhausted);
  assert.equal(runFailure({ status: 429, budget: { runsRemaining: 0 } }).exhausted, true);
  assert.match(runFailure({ status: 429, budget: { runsRemaining: 0 }, retryAfter: 2 }).message, /2 秒后重试/);
  assert.match(runFailure({ status: 503, message: '服务不可用' }).message, /服务不可用/);
});

test('场景请求失败后恢复已提交时刻并清除预览状态', () => {
  assert.deepEqual(restoreCommittedTimelineState({ input: { elapsedMin: 30 } }), {
    elapsedMin: 30,
    previewing: false,
    updating: false,
    previewSegments: null,
    previewSelectedSegment: null,
  });
});

test('时间轴回到已提交时刻时解除预览锁定并允许标记搜空', () => {
  const result = { input: { elapsedMin: 30 } };
  assert.deepEqual(timelineInteractionState(result, 30), {
    elapsedMin: 30, previewing: false, updating: false, canMarkSearch: true,
  });
  assert.deepEqual(timelineInteractionState(result, 90), {
    elapsedMin: 90, previewing: true, updating: false, canMarkSearch: false,
  });
});

test('地图分区编号在 10% 以下保留一位小数', () => {
  assert.equal(zonePercent(.03), '3.0%');
  assert.equal(zonePercent(.026), '2.6%');
  assert.equal(zonePercent(.1), '10%');
  assert.equal(zonePercent(.351), '35%');
});

test('410 重载后的 update 采用新场景并完整重发参数与已搜记录，保留未知朝向与待撤销操作', () => {
  const params = { elapsedMin: 78, headingDeg: null, hour: 18.5, searchers: 4, weather: 'rain', anchors: [] };
  const searched = { C3: .9, H7: .5 };
  const before = updateBody({ sceneId: 'old' }, params, searched);
  const after = updateBody({ sceneId: 'new' }, params, searched);
  assert.deepEqual(after, { ...before, sceneId: 'new' });
  assert.deepEqual(after, { ...params, sceneId: 'new', searched: [{ id: 'C3', pod: .9 }, { id: 'H7', pod: .5 }] });
  assert.deepEqual(updateBody({ sceneId: 'new' }, params, {}).searched, []);
});

test('恢复初始参数保留场景天气和未知朝向', () => {
  assert.deepEqual(initialParams({input:{
    elapsedMin:30, headingDeg:null, hour:18.05, searchers:3, anchors:[{name:'家'}],
  }}), {elapsedMin:30,headingDeg:null,hour:18.05,weather:'scene',searchers:3,anchors:[{name:'家'}]});
});

test('地图只保留参与推演的锚点走廊与回家路线', () => {
  const home = { kind: 'home', to: '家' };
  const park = { kind: 'anchor', to: '公园' };
  const routes = [home, park, { kind: 'anchor', to: '超市' }];
  assert.deepEqual(activeRoutes({ input: { anchors: [{name:'公园'}] }, routes }), [home, park]);
  assert.deepEqual(activeRoutes({ input: { anchors: [] }, routes }), [home]);
  assert.equal(routes.length, 3);
});

test('将已搜分区移出优先序列，按后端排名重排未搜项，保留 polygon 和原始列表', () => {
  const rows = [{rank:3,id:'C9',status:'todo'}, {rank:1,id:'C8',status:'searched'}, {rank:2,id:'C7',status:'todo', polygon:[[1,2]]}];
  assert.deepEqual(priorityList(rows).map(row=>row.id), ['C7','C9']);
  assert.equal(priorityList(rows)[0].polygon, rows[2].polygon);
  assert.equal(rows[1].id, 'C8');
});

test('模型预期截取 240 分钟，60 分钟读取上一个已完成方格，允许由近到远占优', () => {
  const raw = [{min:54.5,model:.27,ring:.29}, {min:60.1,model:.31,ring:.29}, {min:1854.6000000000001,model:.8,ring:.75}];
  const points = curveWindow(raw);
  assert.deepEqual(points.map(row => row.min), [0,54.5,60.1,240]);
  assert.deepEqual(curveAt(points,60), {min:60,model:.27,ring:.29});
  assert.deepEqual(curveAt(points,240), {min:240,model:.31,ring:.29});
  assert.equal(curveAt(points,0).model, 0);
  assert.equal(raw.length,3);
});

test('base64 热力帧按无符号字节解码并校验网格大小', () => {
  assert.deepEqual([...decodeHeatFrame(encoded([0, 4, 127, 255]), 4)], [0, 4, 127, 255]);
  assert.deepEqual([...decodeHeatFrame([2, 300, -4], 3)], [2, 255, 0]);
  assert.deepEqual([...decodeHeatFrame(new Uint8Array([7, 9]), 2)], [7, 9]);
  assert.throws(() => decodeHeatFrame(encoded([1, 2]), 3), /长度不符/);
});

test('热力帧按时间线性插值，边界时间钳制到首尾帧', () => {
  const grid = {
    west: 0, south: 0, east: 1, north: 1, cols: 2, rows: 1,
    frames: [
      { t: 15, data: encoded([100, 200]) },
      { t: 5, data: encoded([0, 100]) },
    ],
  };
  assert.deepEqual([...interpolateGrid(grid, 10).data], [50, 150]);
  assert.deepEqual([...interpolateGrid(grid, 1).data], [0, 100]);
  assert.deepEqual([...interpolateGrid(grid, 50).data], [100, 200]);
  assert.deepEqual([...blendHeatGrid(interpolateGrid(grid, 5), interpolateGrid(grid, 15), 0.25).data], [25, 125]);
});

test('分区帧按绝对概率线性插值，帧时刻保持模型值', () => {
  const grid = { frames: [{ t: 30, poa: [.351, .108] }, { t: 180, poa: [.319, .066] }] };
  assert.deepEqual(interpolateZoneProbabilities(grid, 30), { t: 30, poa: [.351, .108] });
  assert.deepEqual(interpolateZoneProbabilities(grid, 105), { t: 105, poa: [.335, .087] });
  assert.deepEqual(interpolateZoneProbabilities(grid, 300), { t: 180, poa: [.319, .066] });
});

test('绝对概率分档使用 3%、6%、12%、20% 界限', () => {
  assert.deepEqual([0, .0299, .03, .0599, .06, .1199, .12, .1999, .20].map(zoneBand),
    [0, 0, 1, 1, 2, 2, 3, 3, 4]);
});

test('琥珀分档在深色底上相邻 OKLab ΔE×100 至少为 8 且亮度递增', () => {
  const tokens = fs.readFileSync(require.resolve('../web/tokens.css'), 'utf8');
  const hex = index => tokens.match(new RegExp('--gt-zone-' + index + ':\\s*(#[0-9a-f]{6})', 'i'))[1];
  const alpha = index => Number(tokens.match(new RegExp('--gt-zone-alpha-' + index + ':\\s*([.0-9]+)'))[1]);
  const rgb = value => [0, 2, 4].map(index => parseInt(value.slice(1 + index, 3 + index), 16) / 255);
  const linear = value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  const oklab = value => {
    const [r, g, b] = rgb(value).map(linear);
    const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
    const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
    const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
    return [.2104542553 * l + .793617785 * m - .0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + .4505937099 * s,
      .0259040371 * l + .7827717662 * m - .808675766 * s];
  };
  const composite = (foreground, background, opacity) => {
    const fg = rgb(foreground), bg = rgb(background);
    return '#' + fg.map((value, index) => Math.round((value * opacity + bg[index] * (1 - opacity)) * 255).toString(16).padStart(2, '0')).join('');
  };
  for (const background of ['#070c14', '#0e1622']) {
    const values = [0, 1, 2, 3, 4].map(index => oklab(composite(hex(index), background, alpha(index))));
    for (let index = 1; index < values.length; index += 1) {
      const delta = Math.hypot(...values[index].map((value, axis) => value - values[index - 1][axis])) * 100;
      assert.ok(delta >= 8, `${background} band ${index - 1}/${index} ΔE×100=${delta}`);
      assert.ok(values[index][0] > values[index - 1][0], `${background} lightness is not monotonic at ${index}`);
    }
  }
});

test('预览只返回当时概率最高的 16 个分区', () => {
  const segments = Array.from({ length: 17 }, (_, index) => ({ id: 'A' + index, rank: index + 1, status: 'todo', polygon: [[index, 0]] }));
  const grid = { zones: segments.map(segment => ({ id: segment.id, polygon: segment.polygon })), frames: [{ t: 30, poa: segments.map((_, index) => (index + 1) / 100) }] };
  const rows = zoneSegmentsAt(grid, segments, 30);
  assert.equal(rows.length, 16);
  assert.equal(rows[0].id, 'A16');
  assert.equal(rows.at(-1).id, 'A1');
});

test('已搜索分区按贝叶斯未检出公式降低后验概率', () => {
  const before = 0.34;
  const pod = 0.7;
  const after = bayesUpdate(before, pod);
  assert.ok(Math.abs(after - (before * (1 - pod)) / (1 - before * pod)) < 1e-12);
  assert.ok(after < before);
  assert.equal(bayesUpdate(0, pod), 0);
});

test('搜索前后有匹配分区时显示概率迁移，没有有效搜索动作时不显示', () => {
  const before = [
    { id: 'a', name: '东南区', poa: 0.34 },
    { id: 'b', name: '东区', poa: 0.19 },
    { id: 'c', name: '南区', poa: 0.13 },
  ];
  const after = [
    { id: 'a', name: '东南区', poa: 0.14 },
    { id: 'b', name: '东区', poa: 0.27 },
    { id: 'c', name: '南区', poa: 0.18 },
  ];
  const change = bayesChange(before, after, [{ id: 'a', pod: 0.7 }]);
  assert.equal(change.show, true);
  assert.equal(change.searchedRows[0].before, 0.34);
  assert.equal(change.searchedRows[0].after, 0.14);
  assert.equal(change.receivers[0].id, 'b');
  assert.equal(bayesChange(before, after, []).show, false);
  assert.equal(bayesChange(before, [{ id: 'unknown', poa: 0.4 }], [{ id: 'unknown', pod: 0.7 }]).show, false);
});

test('接口分区数和编号不设上限，polygon 原样解码并渲染输入', () => {
  const rows = Array.from({ length: 16 }, (_, i) => ({
    id: 'C' + (i + 1), rank: i + 1,
    polygon: [[116 + i / 100, 39], [116 + i / 100 + .004, 39], [116 + i / 100 + .004, 39.004]],
    poa: .08, poaInitial: .1, status: 'todo', sweepMin: 23, walkMin: 4,
  }));
  const result = fixture.resultFor('bj-sample');
  result.segments = rows;
  assert.equal(result.segments.length, 16);
  assert.deepEqual(result.segments.map(x => x.id), rows.map(x => x.id));
  assert.deepEqual(result.segments.map(x => x.polygon), rows.map(x => x.polygon));
});

test('搜空分区离开当前结果后，历史仍可展示并单独撤销', () => {
  const change = bayesChange(
    [{ id: 'C4', name: 'C4', poa: .25 }, { id: 'C5', poa: .2 }],
    [{ id: 'C5', poa: .3 }],
    [{ id: 'C4', pod: .7 }],
    { C4: { id: 'C4', name: 'C4', poa: .25 } },
  );
  assert.equal(change.show, true);
  assert.deepEqual(change.searchedRows[0], { id: 'C4', name: 'C4', pod: .7, before: .25, after: null });
  assert.equal(change.receivers[0].id, 'C5');
  assert.deepEqual(searchedPayload({ C4: .7 }), [{ id: 'C4', pod: .7 }]);
  assert.deepEqual(searchedPayload({}), []);
});

test('update 请求携带完整的当前已搜分区列表，移除项不再发送', () => {
  assert.deepEqual(searchedPayload({ 'north': 0.5, 'east': 0.9 }), [
    { id: 'north', pod: 0.5 }, { id: 'east', pod: 0.9 },
  ]);
  assert.deepEqual(searchedPayload({ 'east': 0.9 }), [{ id: 'east', pod: 0.9 }]);
});

test('Result 合成 fixture 覆盖四城、升序帧、0..1 概率与 sweepMin', () => {
  assert.equal(fixture.presets.length, 4);
  const result = fixture.resultFor('bj-sample');
  assert.equal(result.mode, 'recorded');
  assert.ok(result.grid.frames.every((frame, index, frames) => index === 0 || frames[index - 1].t < frame.t));
  assert.ok(result.segments.every((segment) => segment.poa >= 0 && segment.poa <= 1 && segment.poaInitial >= 0 && segment.poaInitial <= 1));
  assert.ok(result.segments.every((segment) => Number.isFinite(segment.sweepMin) && segment.sweepMin >= 0));
  assert.ok(result.plan.curve.every((point) => point.model >= 0 && point.model <= 1 && point.ring >= 0 && point.ring <= 1));
  assert.match(result.notices[0], /开发合成样例/);
});

test('fixture 搜索更新重算分区与每个时间帧，撤销空列表恢复概率', () => {
  const result = fixture.resultFor('bj-sample');
  const before = result.grid.frames[2].data;
  const searched = fixture.update(result, { elapsedMin: 30, headingDeg: null, searched: [{ id: result.segments[0].id, pod: 0.7 }] });
  assert.equal(searched.input.headingDeg, null);
  assert.equal(searched.segments.find((segment) => segment.id === result.segments[0].id).status, 'searched');
  assert.notEqual(searched.grid.frames[2].data, before);
  const undone = fixture.update(searched, { searched: [] });
  assert.ok(undone.segments.every((segment) => segment.status === 'todo'));
  assert.deepEqual(undone.segments.map((segment) => segment.poa), result.segments.map((segment) => segment.poa));
});

test('调用链脱敏会隐藏凭据字段，但保留普通参数', () => {
  assert.deepEqual(sanitize({ apiKey: 'secret', params: { radius: 800 }, token: 'abc' }), {
    apiKey: '[已隐藏]', params: { radius: 800 }, token: '[已隐藏]',
  });
});

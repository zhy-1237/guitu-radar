// 更新评估报告后，用 node tests/landing_evidence.test.cjs --sync 同步公开字段。
// 普通 node --test 只核对，不改文件。完整报告不需要对浏览器公开。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const report = require('../data/eval/search_report.json');
const file = path.join(__dirname, '../web/landing.js');
const html = fs.readFileSync(path.join(__dirname, '../web/landing.html'), 'utf8');
const pattern = /const SEARCH_EVAL = (\{[^;]*\});/;
const { seed, nPerGroup, groups, horizonsMin } = report;
const elapsedMin = horizonsMin.find((t) => t === 30);
const laterMin = horizonsMin.find((t) => t === 60);
const direction = groups.synthetic_direction[elapsedMin];
const walk = groups.random_walk[elapsedMin];
const later = groups.synthetic_direction[laterMin];
const areaKey = Object.keys(walk.methods.spm.fixedAreaHitRate).find((key) => Number(key) === 2);
const pair = (group, read) => ({
  spm: read(group.methods.spm).estimate,
  near_to_far: read(group.methods.near_to_far).estimate,
});
const source = {
  seed, nPerGroup, elapsedMin, laterMin, areaKm2: Number(areaKey),
  p50Km2: pair(direction, (m) => m.areaToTargetKm2.p50),
  hitRate: pair(walk, (m) => m.fixedAreaHitRate[areaKey]),
  top3HitRate: later.methods.spm.top3HitRate.estimate,
};
let js = fs.readFileSync(file, 'utf8');
if (process.argv.includes('--sync')) {
  const json = JSON.stringify(source, null, 2).replaceAll('\n', '\n  ');
  js = js.replace(pattern, 'const SEARCH_EVAL = ' + json + ';');
  fs.writeFileSync(file, js, 'utf8');
}

test('搜寻评估公开字段逐项取自未复用录制折线的两组，结论和排序一致', () => {
  for (const group of [direction, walk, later]) assert.equal(group.n, nPerGroup);
  assert.deepEqual(JSON.parse(js.match(pattern)[1]), source);
  assert.ok(source.p50Km2.spm < source.p50Km2.near_to_far);
  assert.ok(source.hitRate.spm < source.hitRate.near_to_far);
  const content = html.slice(html.indexOf('id="search-evidence"'), html.indexOf('id="amap"'));
  assert.match(content, /合成方向组[\s\S]*按概率找，搜的面积更小/);
  assert.match(content, /随机游走组[\s\S]*由近到远，命中率更高/);
  assert.match(content, /最后一次上报的朝向[\s\S]*没有可测增益/);
  assert.doesNotMatch(content, /录制路线/);
});

test('图表按面积三位小数、命中率一位百分数显示，注明样本和长时失联局限', () => {
  const nodes = {};
  const $ = (id) => nodes[id] ??= {};
  const dom = { searchEvidence: { hidden: true } };
  const percentage = js.match(/const percentage = [^;]+;/)[0];
  const charts = js.slice(js.indexOf('function drawBarChart('), js.indexOf('function drawInterval('));
  vm.runInNewContext(percentage + charts + 'renderSearchEvidence(SEARCH_EVAL);', { $, dom });
  assert.equal(dom.searchEvidence.hidden, false);
  assert.ok($('#search-sample').textContent.includes(`合成仿真 · 每组 ${nPerGroup} 趟 · 种子 ${seed} · 失联 ${elapsedMin} 分钟`));
  assert.ok($('#hit-metric').textContent.includes(`${Number(areaKey)} km²`));
  for (const v of Object.values(source.p50Km2)) assert.ok($('#area-chart').innerHTML.includes(v.toFixed(3) + ' km²'));
  for (const v of Object.values(source.hitRate)) assert.ok($('#hit-chart').innerHTML.includes((100 * v).toFixed(1) + '%'));
  assert.ok($('#search-limit').innerHTML.includes(`${laterMin} 分钟`));
  assert.ok($('#search-limit').innerHTML.includes((100 * source.top3HitRate).toFixed(1) + '%'));
});

test('地图、家属端和 HUD 使用当帧同一个整数距家距离，不单独滚动或取整到十米', () => {
  assert.match(js, /W\.tDist\.set\(`距家 \$\{S\.elderDistM\} 米`\)/);
  assert.match(js, /put\(dom\.cpDist, 'cdist', String\(S\.elderDistM\)\)/);
  assert.doesNotMatch(js, /S\.hudDist|S\.hudRemain|S\.elderDistM\s*\/\s*10/);
});

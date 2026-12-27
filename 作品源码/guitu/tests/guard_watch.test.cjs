// node --test tests/guard_watch.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = file => fs.readFileSync(`${__dirname}/../web/${file}`, 'utf8');

function element() {
  const classes = new Set();
  return {
    style: {}, dataset: {}, toggleAttribute(attr, flag) { this[attr] = flag; },
    addEventListener(type, fn) { this['on' + type] = fn; },
    classList: {
      add(...names) { names.forEach(n => classes.add(n)); },
      remove(...names) { names.forEach(n => classes.delete(n)); },
      toggle(name, flag) { if (flag) classes.add(name); else classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    appendChild() {},
  };
}
function elements(page) {
  return Object.fromEntries([...read(page).matchAll(/id="(\w+)"/g)].map(([, id]) => [id, element()]));
}
function dial(search = '?guard=1') {
  const nodes = elements('watch.html');
  const document = Object.assign(element(), { body: element(), getElementById: id => nodes[id], createElement: element });
  const window = Object.assign(element(), { parent: {} });
  vm.runInNewContext(read('watch.js'), {
    document, window, location: { search }, URLSearchParams, performance: { now: () => 100 },
    requestAnimationFrame(fn) { nodes.tick = fn; return 1; },
    cancelAnimationFrame() { nodes.tick = null; },
    fetch() { assert.fail('内嵌表盘不单独轮询或写入'); },
  });
  document.onDOMContentLoaded();
  return { nodes, window, document };
}
function snapshot(overrides = {}) {
  return { ready: true, devices: { watch: {
    bound: true, wearing: true, battery: 18, lastReport: '12:01:02',
    screen: { level: 'out', arrow: 'left', text: '往左拐', sub: '家人能看到位置', vibrate: 'short' }, ...overrides,
  } } };
}
test('guard player renders return progress without rewriting route index', () => {
  const source = read('guard.js');
  const match = source.match(/  function renderPlayer\(s\) \{[\s\S]*?\n  \}/);
  assert.ok(match, 'renderPlayer is present');
  const nodes = Object.fromEntries(['simCount', 'simFill', 'simExit', 'simEsc', 'simLabel', 'simStep', 'simPlay'].map(id => [id, element()]));
  const context = {
    CFG: { demo: { simPath: Array(27).fill('') } }, S: { home: { location: '', radius: 800 } },
    $: selector => nodes[selector.slice(1)], exitIndex: () => null, escIndex: null, autoTimer: null,
    renderStoryPath() {},
    renderStoryPath() {},
  };
  vm.runInNewContext(match[0].trim(), context);
  const render = vm.runInNewContext('renderPlayer', context);
  const snapshot = progress_index => ({
    status: 'escalated', found_by: 'family', returning: true,
    elder: { inside: true, distance_m: 580 },
    sim: { active: true, index: 17, total: 27, progress_index, progress_done: false, done: false },
  });
  render(snapshot(23));
  assert.equal(nodes.simCount.textContent, '23 / 27');
  assert.equal(nodes.simFill.style.width, `${23 / 27 * 100}%`);
  render(snapshot(26));
  assert.equal(nodes.simCount.textContent, '26 / 27');
  assert.equal(nodes.simStep.disabled, false);
  const finished = snapshot(27);
  finished.sim.progress_done = true;
  render(finished);
  assert.equal(nodes.simCount.textContent, '27 / 27');
  assert.equal(nodes.simStep.disabled, true);
});

test('watch dial distinguishes escorting from home', () => {
  const { nodes: n, window } = dial();
  window.renderGuardDial(snapshot({ screen: { level: 'return', text: '\u966a\u540c\u56de\u5bb6\u4e2d', sub: 'away', vibrate: 'none' } }), false, () => {});
  assert.equal(n.watchStatusTag.textContent, '\u966a\u540c\u56de\u5bb6\u4e2d');
  assert.equal(n.watchText.textContent, '\u966a\u540c\u56de\u5bb6\u4e2d');
  window.renderGuardDial(snapshot({ screen: { level: 'home', text: '\u5df2\u5230\u5bb6', sub: 'family', vibrate: 'none' } }), false, () => {});
  assert.equal(n.watchStatusTag.textContent, '\u5df2\u5230\u5bb6');
  assert.equal(n.watchText.textContent, '\u5df2\u5230\u5bb6');
});

test('嵌入表盘使用守护快照，长按期间的轮询不打断计时，短按、失焦、弹窗、解绑均取消', () => {
  const { nodes: n, window, document } = dial();
  let sent = 0;
  const sync = (s = snapshot(), locked = false) => window.renderGuardDial(s, locked, () => sent++);
  sync();
  assert.equal(n.watchArrowSvg.style.transform, 'rotate(-90deg)');
  assert.equal(n.watchText.textContent, '往左拐');
  assert.equal(n.watchBatText.textContent, '18%');
  assert.ok(n.watchBattery.classList.contains('low'));
  const button = n.sosBtn;
  const press = () => button.onpointerdown({ pointerId: 1 });
  for (const cancel of [() => button.onpointerup({ pointerId: 1 }), window.onblur, () => sync(snapshot(), true), () => sync(snapshot({ bound: false, screen: null }))]) {
    sync(); press(); n.tick(3099); cancel();
    assert.equal(n.tick, null);
    assert.equal(sent, 0);
  }
  assert.equal(button.disabled, true);
  sync();
  button.onkeydown({ key: ' ', preventDefault() {} });
  n.tick(1700); sync(); n.tick(3100);
  assert.equal(sent, 1);
  sync(snapshot({ screen: { level: 'help', text: '求助已发出' } }));
  assert.equal(n.sosLabel.textContent, '已求助');
  document.onvisibilitychange();
  const story = dial('?story=1');
  assert.equal(typeof story.window.renderStoryDial, 'function');
  assert.equal(story.nodes.sosBtn.onpointerdown, undefined);
});

for (const search of ['', '?tour=1']) test(search ? '自动演示退出后恢复设备操作与 SOS' : '守护台与内嵌表盘共用一次设备写入，等待、刷新、失败和恢复均同步', async () => {
  const n = elements('guard.html');
  const child = dial();
  n.watchFrame.contentWindow = child.window;
  const posts = [];
  let finish;
  const window = element();
  // 隔离地图和其他业务面板，保留实际的 API、事件绑定、设备渲染与 iframe 回调。
  const js = read('guard.js').replace(/  function render\(s\) \{[\s\S]*?\n  \}/, '  function render(s) { S = s; renderWatchPanel(s); }')
    .replace('  boot();', '  window.draw = render; window.start = startTour;')
    .replace('    runTourLoop(tok);', '').replace(/  function renderPlayer\(s\) \{[\s\S]*?\n  \}/, '  function renderPlayer() {}');
  vm.runInNewContext(js, {
    document: { body: element(), addEventListener() {}, querySelector: s => n[s.slice(1)], querySelectorAll: s => s === '[data-device-act]' ? [n.watchBindBtn, n.watchWearBtn] : [] },
    window, URLSearchParams, location: { search }, setInterval() {}, setTimeout() {}, clearTimeout() {},
    fetch(url, options) {
      if (url === '/api/quota') return Promise.resolve({ ok: true, json: async () => ({}) });
      posts.push([url, JSON.parse(options.body).action]);
      return new Promise((resolve, reject) => { finish = data => data instanceof Error ? reject(data) : resolve({ ok: true, json: async () => data }); });
    },
  });
  window.draw(snapshot());
  if (search) {
    assert.ok(n.watchWearBtn.disabled && child.nodes.sosBtn.disabled);
    window.start();
    assert.ok(window.GuituTour.active() && n.watchBindBtn.disabled && child.nodes.sosBtn.disabled);
    n.watchWearBtn.onclick();
    assert.equal(posts.length, 0);
    window.GuituTour.exit();
    assert.ok(!window.GuituTour.active() && !n.watchWearBtn.disabled && !child.nodes.sosBtn.disabled);
  }
  assert.equal(n.watchReport.textContent, '12:01:02');
  assert.match(n.watchGuide.textContent, /往左拐/);
  assert.doesNotMatch(n.watchGuide.textContent, /\d+\s*米/);
  assert.match(n.watchBatVal.textContent, /低电/);
  const pending = n.watchWearBtn.onclick();
  window.draw(snapshot());
  assert.ok(n.watchBindBtn.disabled && n.watchWearBtn.disabled && child.nodes.sosBtn.disabled);
  assert.match(n.watchFeedback.textContent, /正在/);
  n.watchBindBtn.onclick();
  assert.deepEqual(posts, [['/api/guard/device', 'unwear']]);
  finish(snapshot({ wearing: false, alerts: [{ text: '手表已摘下' }] }));
  await pending;
  assert.equal(n.watchWearBtn.dataset.deviceAct, 'wear');
  assert.match(n.watchAlerts.innerHTML, /摘下/);
  const failed = n.watchBindBtn.onclick();
  finish(new Error('网络中断'));
  await failed;
  assert.equal(n.watchFeedback.dataset.error, 'true');
  assert.ok(!n.watchBindBtn.disabled && !child.nodes.sosBtn.disabled);
  child.nodes.sosBtn.onpointerdown({ pointerId: 3 });
  child.nodes.tick(3100);
  assert.deepEqual(posts.at(-1), ['/api/guard/device', 'sos']);
  finish(snapshot({ screen: { level: 'help', text: '求助已发出' } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(child.nodes.sosLabel.textContent, '已求助');
  window.draw(snapshot({ bound: false, screen: null }));
  assert.equal(n.watchBindBtn.dataset.deviceAct, 'bind');
  assert.ok(n.watchWearBtn.disabled && child.nodes.sosBtn.disabled);
});

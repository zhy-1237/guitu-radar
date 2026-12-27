// node --test tests/guard_intro.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(`${__dirname}/../web/guard.html`, 'utf8');
const js = fs.readFileSync(`${__dirname}/../web/guard.js`, 'utf8');

function load(search, localStorage) {
  const nodes = { requests: [], scrolled: [], view: { width: 360, height: 640 } };
  for (const id of ['simPlay', 'fitBtn', 'actDispatch', 'actCard', 'elderLink', 'watchControls', 'settingsBtn']) {
    assert.ok(html.includes(`id="${id}"`));
    nodes[id] = {
      id, rect: { left: 260, right: 300, top: 540, bottom: 580, width: 40, height: 40 },
      getBoundingClientRect() { return this.rect; }, closest() {},
      scrollIntoView(options) { assert.equal(options.behavior, 'instant'); nodes.scrolled.push(id); },
      click() { assert.fail(`指引触发了 ${id}`); },
    };
  }
  for (const [, id, attrs] of html.matchAll(/id="(guardIntro|intro\w+)"([^>]*)>/g)) {
    nodes[id] = { style: {}, hidden: attrs.includes('hidden'), focus() { this.focused = true; } };
  }
  nodes.introPanel.offsetHeight = 220;
  Object.assign(nodes.guardIntro, {
    open: false,
    showModal() { this.open = true; },
    addEventListener(name, fn) { this['on' + name] = fn; },
    close() { this.open = false; this.onclose(); },
  });
  // 保持数据请求挂起，验证指引不依赖地图或服务端。
  vm.runInNewContext(js, {
    location: { search }, localStorage, URLSearchParams,
    document: { querySelectorAll: () => [], querySelector: s => nodes[s.slice(1)], addEventListener() {} },
    window: { visualViewport: nodes.view, addEventListener() {} }, setInterval() {},
    getComputedStyle: () => ({ visibility: 'visible' }),
    requestAnimationFrame(fn) { nodes.redraw = fn; return 1; },
    cancelAnimationFrame() { nodes.redraw = null; },
    fetch(url) { nodes.requests.push(url); return new Promise(() => {}); },
  });
  return nodes;
}

test('首访不弹出，菜单打开、换步、完成、再次打开与强制查看', () => {
  const data = new Map();
  const store = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) };
  const n = load('', store);
  assert.ok(!n.guardIntro.open && !n.introBtn.hidden);
  n.introBtn.onclick();
  assert.ok(n.guardIntro.open && n.introPrev.disabled);
  assert.match(n.introText.textContent, /WRI/);
  assert.equal(n.introNext.textContent, '了解，继续');
  n.introNext.onclick();
  assert.match(n.introTitle.textContent, /全局/);
  n.introPrev.onclick();
  assert.match(n.introStep.textContent, /1 \/ 7/);
  for (let i = 0; i < 6; i++) n.introNext.onclick();
  assert.deepEqual(n.scrolled.slice(-7), ['simPlay', 'fitBtn', 'actDispatch', 'actCard', 'elderLink', 'watchControls', 'settingsBtn']);
  assert.deepEqual(n.requests, ['/api/quota', '/api/config']);
  assert.equal(n.introNext.textContent, '完成');
  n.introNext.onclick();
  assert.ok(!n.guardIntro.open && n.introBtn.focused);
  assert.equal(n.redraw, null);
  const repeat = load('', store);
  assert.ok(!repeat.guardIntro.open && !repeat.introBtn.hidden);
  repeat.introBtn.onclick();
  assert.ok(repeat.guardIntro.open && repeat.introPrev.disabled);
  assert.ok(load('?guide=1', store).guardIntro.open);
  data.clear();
  repeat.introSkip.onclick();
  assert.equal(load('', store).guardIntro.open, false);
});

test('录屏优先于首次显示及强制指引', () => {
  for (const query of ['?tour=1', '?tour=1&guide=1', '?tour=true']) {
    const n = load(query);
    assert.ok(!n.guardIntro.open && n.introBtn.hidden);
  }
});

test('禁用存储仍可关闭', () => {
  const n = load('');
  assert.equal(n.guardIntro.open, false);
  n.introBtn.onclick();
  assert.ok(n.guardIntro.open);
  n.guardIntro.close();
  assert.equal(n.guardIntro.open, false);
});
test('窄屏方框跟随控件与视口，目标消失或越界时退回居中说明', () => {
  const n = load('?guide=1');
  const frame = n.introFrame, panel = n.introPanel;
  assert.equal(frame.hidden, false);
  assert.equal(frame.style.left, '255px');
  assert.equal(frame.style.width, '50px');
  assert.equal(panel.style.left, '12px');
  assert.ok(parseFloat(panel.style.top) + panel.offsetHeight < 535);
  Object.assign(n.simPlay.rect, { top: 30, bottom: 70 });
  n.view.width = 768;
  n.redraw();
  assert.equal(frame.style.top, '25px');
  assert.ok(parseFloat(panel.style.top) > 75);
  assert.equal(panel.style.width, '380px');
  n.simPlay.rect.top = -10;
  n.redraw();
  assert.equal(frame.hidden, true);
  delete n.fitBtn;
  n.introNext.onclick();
  assert.equal(frame.hidden, true);
  assert.equal(panel.style.top, '210px');
  n.actDispatch.disabled = true;
  n.introNext.onclick();
  assert.equal(frame.hidden, false);
  assert.equal(n.actDispatch.disabled, true);
  assert.deepEqual(n.requests, ['/api/quota', '/api/config']);
});

test('手表步骤圈住表盘及操作，横屏可缩至操作行，缺失时降级并跟随恢复', () => {
  const n = load('?guide=1');
  const controls = n.watchControls;
  delete n.watchControls;
  for (let i = 0; i < 5; i++) n.introNext.onclick();
  assert.equal(n.introTitle.textContent, '智能手表');
  assert.match(n.introText.textContent, /安全状态.*电量.*摘下.*SOS 3 秒/);
  assert.equal(n.introFrame.hidden, true);
  n.watchControls = controls;
  controls.rect = { left: 35, right: 325, top: 14, bottom: 289, width: 290, height: 275 };
  n.redraw();
  assert.equal(n.scrolled.at(-1), 'watchControls');
  assert.equal(n.introFrame.style.height, '285px');
  assert.ok(parseFloat(n.introPanel.style.top) > 294);
  Object.assign(n.view, { width: 850, height: 390 });
  Object.assign(controls.rect, { left: 280, right: 570, top: 58, bottom: 333 });
  n.redraw();
  assert.equal(n.introFrame.hidden, false);
  assert.ok(parseFloat(n.introPanel.style.left) + parseFloat(n.introPanel.style.width) < 275);
  Object.assign(n.view, { width: 568, height: 320 });
  n.watchActions = { ...controls, id: 'watchActions', rect: { left: 139, right: 429, top: 14, bottom: 58, width: 290, height: 44 } };
  n.redraw();
  assert.equal(n.introFrame.style.height, '54px');
  assert.deepEqual(n.requests, ['/api/quota', '/api/config']);
});

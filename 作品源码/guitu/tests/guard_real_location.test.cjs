const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const guardSource = fs.readFileSync(path.join(root, 'web/guard.js'), 'utf8');
const radarCss = fs.readFileSync(path.join(root, 'web/radar.css'), 'utf8');
const guardCss = fs.readFileSync(path.join(root, 'web/guard.css'), 'utf8');
const guardHtml = fs.readFileSync(path.join(root, 'web/guard.html'), 'utf8');

function extractFunction(signature, nextSignature) {
  const start = guardSource.indexOf(signature);
  const end = guardSource.indexOf(nextSignature, start + signature.length);
  assert.ok(start >= 0 && end > start, `missing source section: ${signature}`);
  return guardSource.slice(start, end).trim();
}

function mobileRules(css, maxWidth) {
  const start = css.indexOf(`@media (max-width: ${maxWidth}px)`);
  assert.ok(start >= 0, `missing ${maxWidth}px media query`);
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  assert.fail(`unclosed ${maxWidth}px media query`);
}

function rule(block, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing CSS rule ${selector}`);
  return match[1];
}

function jsonResponse(status, payload) {
  return { status, ok: status >= 200 && status < 300, async json() { return payload; } };
}

function invalidJsonResponse(status) {
  return { status, ok: false, async json() { throw new Error('invalid json'); } };
}

function realLocationHarness({
  failRealRequest = false,
  deferDemo = false,
  cancelConfirm = false,
  quotaNeverReturns = false,
  realResponse = jsonResponse(409, { error: '服务器拒绝建立试用会话' }),
} = {}) {
  const posts = [];
  const listeners = new Map();
  const nodes = {};
  let resolveDemo;
  const element = () => ({
    textContent: '', value: '', disabled: false, hidden: false, dataset: {}, onclick: null,
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    removeAttribute(name) { delete this.attrs[name]; },
  });
  for (const id of ['realLocationBtn', 'realLocationStatus', 'realLocationStart', 'realLocationClose',
    'realLocationCancel', 'realElderName', 'realFamilyName', 'realFamilyRelation', 'realFamilyPhone']) {
    nodes[id] = element();
  }
  nodes.realLocationDialog = {
    open: false,
    showModal() { this.open = true; },
    close() {
      this.open = false;
      for (const listener of listeners.get('close') || []) listener();
    },
    addEventListener(name, listener) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(listener);
    },
  };
  const deps = {
    nodes, posts,
    realResponse,
    failRealRequest,
    deferDemo,
    resolveDemo: value => resolveDemo(value),
    setResolveDemo: value => { resolveDemo = value; },
    refreshVisitorQuota: quotaNeverReturns ? () => new Promise(() => {}) : async () => {},
    render(snapshot) {
      nodes.realLocationBtn.textContent = snapshot.real_location_mode ? '退出真实定位' : '真实定位体验';
    },
    toast() {}, stopAuto() {}, exitTour() {},
    confirm: () => !cancelConfirm,
    window: {
      isSecureContext: true,
      crypto: { getRandomValues(bytes) { bytes.fill(7); return bytes; } },
    },
    navigator: {
      geolocation: {
        getCurrentPosition(resolve) {
          resolve({ coords: { longitude: 116.4704, latitude: 39.9952, accuracy: 20 } });
        },
      },
    },
    Uint8Array,
  };
  const requestJSONSource = extractFunction('async function requestJSON(url, options, retry429 = 3) {', '\n  const api = {');
  const actSource = extractFunction('async function act(path, body, options = {}) {', '\n  function render(s) {');
  const bindSource = extractFunction('function bindRealLocation() {', '\n  function bindUI() {');
  const setup = new Function('deps', `
    const { nodes, posts, setResolveDemo, refreshVisitorQuota, render, toast, stopAuto, exitTour, confirm, window, navigator, Uint8Array, realResponse, failRealRequest, deferDemo } = deps;
    const $ = selector => nodes[selector.slice(1)];
    const requestRaw = async () => realResponse;
    ${requestJSONSource}
    const api = {
      async post(url, body) {
        posts.push(body.action);
        if (body.action === 'real') {
          if (failRealRequest) throw new Error('network interrupted');
          return requestJSON(url, {}, 0);
        }
        if (body.action === 'cancel_real') return { cancelled: true, cancelledAttemptId: body.attemptId };
        if (body.action === 'demo') {
          if (deferDemo) return new Promise(resolve => setResolveDemo(resolve));
          return { error: 'server could not exit real location' };
        }
        throw new Error('unexpected action: ' + body.action);
      },
    };
    let epoch = 0;
    let S = null;
    ${actSource}
    ${bindSource}
    bindRealLocation();
    return {
      open: () => nodes.realLocationBtn.onclick(),
      start: () => nodes.realLocationStart.onclick(),
      close: () => nodes.realLocationDialog.close(),
      status: nodes.realLocationStatus,
      button: nodes.realLocationBtn,
      posts,
      setRealMode: () => { S = { real_location_mode: true }; nodes.realLocationBtn.textContent = '退出真实定位'; },
      resolveDemo: value => deps.resolveDemo(value),
    };
  `);
  return { ...setup(deps), posts };
}

test('explicit real-session error is shown in modal and closing does not send cancellation', async () => {
  const h = realLocationHarness();
  await h.open();
  await h.start();

  assert.equal(h.status.textContent, '服务器拒绝建立试用会话');
  assert.equal(h.status.dataset.state, 'warn');
  assert.deepEqual(h.posts, ['real']);
  h.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.posts, ['real']);
});

test('explicit 503 application refusal is recognized as definitely rejected', async () => {
  const h = realLocationHarness({ realResponse: jsonResponse(503, { error: 'service unavailable' }) });
  await h.open();
  await h.start();
  assert.equal(h.status.textContent, 'service unavailable');
  h.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.posts, ['real']);
});

test('4xx fallback text without an explicit application error stays cancellable', async () => {
  const h = realLocationHarness({ realResponse: jsonResponse(400, {}) });
  await h.open();
  await h.start();
  assert.match(h.status.textContent, /HTTP 400/);
  h.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.posts, ['real', 'cancel_real']);
});

test('server response cannot spoof the definitely-rejected marker', async () => {
  const h = realLocationHarness({ realResponse: jsonResponse(500, {
    error: 'server failed after request', requestDefinitelyRejected: true,
  }) });
  await h.open();
  await h.start();
  h.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.posts, ['real', 'cancel_real']);
});

test('500 JSON error keeps attempt cancellable when modal closes', async () => {
  const h = realLocationHarness({ realResponse: jsonResponse(500, { error: 'server failed after request' }) });
  await h.open();
  await h.start();
  assert.equal(h.status.textContent, 'server failed after request');
  h.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.posts, ['real', 'cancel_real']);
});

test('502 non-JSON response keeps attempt cancellable when modal closes', async () => {
  const h = realLocationHarness({ realResponse: invalidJsonResponse(502) });
  await h.open();
  await h.start();
  assert.match(h.status.textContent, /HTTP 502/);
  h.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.posts, ['real', 'cancel_real']);
});

test('abnormal 200 response keeps attempt cancellable when modal closes', async () => {
  const h = realLocationHarness({ realResponse: jsonResponse(200, []) });
  await h.open();
  await h.start();
  assert.match(h.status.textContent, /HTTP 200/);
  h.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.posts, ['real', 'cancel_real']);
});

test('uncertain transport failure keeps attempt cancellable when modal closes', async () => {
  const h = realLocationHarness({ failRealRequest: true });
  await h.open();
  await h.start();

  assert.equal(h.status.textContent, 'network interrupted');
  assert.equal(h.status.dataset.state, 'warn');
  assert.deepEqual(h.posts, ['real']);
  h.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.posts, ['real', 'cancel_real']);
});

test('exit returns to demo without waiting for the visitor quota request', async () => {
  const h = realLocationHarness({ deferDemo: true, quotaNeverReturns: true });
  h.setRealMode();
  const pending = h.open();
  await new Promise(resolve => setImmediate(resolve));
  h.resolveDemo({ ready: true, real_location_mode: false });
  await pending;
  assert.equal(h.button.textContent, '\u771f\u5b9e\u5b9a\u4f4d\u4f53\u9a8c');
  assert.equal(h.button.attrs['aria-busy'], undefined);
});

test('360px and 375px elder signal wraps without shrinking touch controls', () => {
  const block = mobileRules(radarCss, 430);
  const header = rule(block, '.elder-header');
  const signal = rule(block, '.signal');
  const signalText = rule(block, '.signal span');
  const helpButton = rule(radarCss, '.help-btn');

  for (const width of [360, 375]) {
    assert.ok(width <= 430);
    assert.match(header, /flex-wrap:\s*wrap/);
    assert.match(signal, /flex:\s*1\s+1\s+100%/);
    assert.match(signal, /min-width:\s*0/);
    assert.match(signal, /white-space:\s*normal/);
    assert.match(signalText, /overflow-wrap:\s*anywhere/);
  }
  assert.match(helpButton, /min-height:\s*88px/);
});

test('360x800 real-location dialog keeps status visible between scroll body and fixed footer', () => {
  const bodyClose = guardHtml.indexOf('</div>', guardHtml.indexOf('class="real-location-body"'));
  const statusPosition = guardHtml.indexOf('id="realLocationStatus"');
  const footerPosition = guardHtml.indexOf('<footer>', statusPosition);
  assert.ok(bodyClose >= 0 && statusPosition > bodyClose && footerPosition > statusPosition);
  const dialog = rule(guardCss, '.real-location-dialog');
  const form = rule(guardCss, '.settings .real-location-form');
  const body = rule(guardCss, '.real-location-body');
  const status = rule(guardCss, '.real-location-status');
  const emptyStatus = rule(guardCss, '.real-location-status:empty');
  const footer = rule(guardCss, '.settings .real-location-form > footer');

  assert.match(dialog, /height:\s*90dvh/);
  assert.match(dialog, /max-height:\s*90dvh/);
  assert.match(form, /display:\s*flex/);
  assert.match(form, /height:\s*100%/);
  assert.match(form, /max-height:\s*100%/);
  assert.match(body, /min-height:\s*0/);
  assert.match(body, /overflow-y:\s*auto/);
  assert.match(status, /flex:\s*0\s+0\s+auto/);
  assert.match(status, /max-height:\s*120px/);
  assert.match(status, /overflow-y:\s*auto/);
  assert.match(emptyStatus, /display:\s*none/);
  assert.match(footer, /flex:\s*0\s+0\s+auto/);
  const mobile = guardCss.slice(guardCss.lastIndexOf('@media (max-width: 720px)'));
  assert.match(rule(mobile, '.settings .real-location-form > header'), /flex:\s*0\s+0\s+auto/);
  assert.match(rule(mobile, '.real-location-dialog #realLocationClose'), /min-height:\s*44px/);
  assert.match(rule(mobile, '.real-location-dialog .real-location-form > footer .btn'), /min-height:\s*44px/);
  assert.match(footer, /flex-wrap:\s*wrap/);
});

test('exit action shows busy text, success render restores label, failure restores exit label', async () => {
  const success = realLocationHarness({ deferDemo: true });
  success.setRealMode();
  const pending = success.open();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(success.button.textContent, '正在退出…');
  assert.equal(success.button.attrs['aria-busy'], 'true');
  success.resolveDemo({ ready: true, real_location_mode: false });
  await pending;
  assert.equal(success.button.textContent, '真实定位体验');
  assert.equal(success.button.attrs['aria-busy'], undefined);

  const failure = realLocationHarness();
  failure.setRealMode();
  await failure.open();
  assert.equal(failure.button.textContent, '退出真实定位');
  assert.equal(failure.button.attrs['aria-busy'], undefined);

  const cancelled = realLocationHarness({ cancelConfirm: true });
  cancelled.setRealMode();
  await cancelled.open();
  assert.equal(cancelled.button.textContent, '退出真实定位');
  assert.equal(cancelled.button.attrs['aria-busy'], undefined);
  assert.deepEqual(cancelled.posts, []);
});
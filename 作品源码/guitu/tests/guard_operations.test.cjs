'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../web/guard.js'), 'utf8');

function functionSource(name) {
  const match = source.match(new RegExp(`  (?:async )?function ${name}\\([\\s\\S]*?\\n  }`));
  assert.ok(match, `${name} exists`);
  return match[0];
}

function operations(api) {
  const code = [
    functionSource('healthPayloadError'),
    functionSource('capabilitiesPayloadError'),
    functionSource('loadOperations'),
    'loadOperations',
  ].join('\n');
  const context = { api, OPS: {} };
  const load = vm.runInNewContext(code, context);
  return { load, context };
}

test('health and capabilities only become ready with valid response structures', async () => {
  const counts = { web: 0, falconApis: 0, jsapi: 0, mcpWired: 0, mcpListed: 0 };
  const good = operations({ get: async path => path.startsWith('/api/health')
    ? { ok: true, version: '3.0.0', mode: 'mock', uptimeSec: 0 }
    : { version: 1, counts } });
  const ready = await good.load();
  assert.equal(ready.healthReady, true);
  assert.equal(ready.capabilitiesReady, true);

  const invalid = operations({ get: async path => path.startsWith('/api/health')
    ? {}
    : { counts: { web: '8', falconApis: 0, jsapi: 1, mcpWired: 1, mcpListed: 15 } } });
  const unavailable = await invalid.load();
  assert.equal(unavailable.healthReady, false);
  assert.match(unavailable.healthError, /健康检查/);
  assert.equal(unavailable.capabilitiesReady, false);
  assert.match(unavailable.capabilitiesError, /web/);
  assert.equal(Object.keys(unavailable.health).length, 0);
  assert.equal(Object.keys(unavailable.capabilities).length, 0);
});

test('requestJSON preserves valid object JSON and rejects non-JSON or non-object responses', async () => {
  const requestJSONSource = functionSource('requestJSON');
  const read = async response => vm.runInNewContext(`${requestJSONSource}\nrequestJSON`, {
    requestRaw: async () => response,
  })('/api/health');
  const response = data => ({ status: 200, ok: true, json: async () => data });

  assert.deepEqual(await read(response({ ok: true })), { ok: true });
  const notJson = await read({ status: 200, ok: true, json: async () => { throw new SyntaxError('bad json'); } });
  assert.match(notJson.error, /不是有效 JSON/);
  assert.match(notJson.error, /200/);
  const empty = await read(response(null));
  assert.match(empty.error, /格式无效/);
  const array = await read(response([]));
  assert.match(array.error, /格式无效/);
});

test('search sector is hidden as soon as the elder is returning home', () => {
  const predicate = functionSource('shouldShowSearchSector');
  const show = vm.runInNewContext(`${predicate}\nshouldShowSearchSector`);
  const search = { center: '116.47,39.99', polygon: [[1, 2], [2, 3], [3, 2]] };
  assert.equal(show({ status: 'escalated', returning: false, search }), true);
  assert.equal(show({ status: 'escalated', returning: true, search }), false);
  assert.equal(show({ status: 'safe', returning: false, search }), false);
  assert.equal(show({ status: 'out', returning: false, search: {} }), false);
});

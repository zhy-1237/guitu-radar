'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('../web/sw.js'), 'utf8');

function worker({ failCore = false, failModel = false } = {}) {
  const origin = 'https://demo.test';
  const old = 'guitu-shell-v54';
  const events = {};
  const actions = [];
  const buckets = new Map([[old, new Map([['/missing.js', 'stale']])], ['other-app', new Map()]]);
  const key = req => typeof req === 'string' ? req : req.url.slice(origin.length);
  const caches = {
    keys: async () => [...buckets.keys()],
    delete: async name => buckets.delete(name),
    async open(name) {
      if (!buckets.has(name)) buckets.set(name, new Map());
      const entries = buckets.get(name);
      return {
        async addAll(paths) {
          if (failCore) throw new Error('core unavailable');
          for (const path of paths) entries.set(path, path);
        },
        async add(path) {
          if (failModel) throw new Error('model unavailable');
          entries.set(path, path);
        },
        match: async req => entries.get(key(req)),
      };
    },
  };
  const self = {
    location: { origin },
    addEventListener(type, handler) { events[type] = handler; },
    skipWaiting() { actions.push('skip'); },
    clients: { claim() { actions.push('claim'); } },
  };
  const fetch = async () => { throw new Error('offline'); };
  vm.runInNewContext(source, { self, caches, URL, Response, fetch });
  function run(type, path = '/', mode = 'navigate') {
    let result;
    const capture = promise => { result = promise; };
    events[type]({ waitUntil: capture, respondWith: capture, request: { method: 'GET', url: origin + path, mode } });
    return result;
  }
  return { run, actions, buckets, old };
}

test('核心资源缺失：安装失败，旧版本继续可用', async () => {
  const { run, actions, buckets, old } = worker({ failCore: true });
  await assert.rejects(run('install'), /core unavailable/);
  assert.deepEqual(actions, []);
  assert.deepEqual([...buckets.keys()], [old, 'other-app']);
});

test('模型下载失败不阻断安装，激活仅清理旧版作品缓存', async () => {
  const { run, actions, buckets } = worker({ failModel: true });
  await run('install');
  await run('activate');
  assert.deepEqual(actions, ['skip', 'claim']);
  assert.deepEqual([...buckets.keys()], ['other-app', 'guitu-shell-v81']);
  assert.equal(await run('fetch', '/guard?tour=1'), '/guard');
});

test('断网只读当前版本：保留精确表盘地址，不用旧脚本或首页替代缺失资源', async () => {
  const { run } = worker();
  await run('install'); // 同源仍有旧版缓存，且当前版本已缓存首页。
  assert.equal(await run('fetch', '/watch?story=1'), '/watch?story=1');
  assert.equal(await run('fetch', '/helper?token=example'), '/helper');
  assert.equal((await run('fetch', '/missing.js', 'cors')).type, 'error');
  assert.equal((await run('fetch', '/missing')).type, 'error');
  assert.equal(run('fetch', '/elder?s=example'), undefined);
  assert.equal(run('fetch', '/api/config'), undefined);
});




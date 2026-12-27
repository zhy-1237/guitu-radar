/* 安步 · Service Worker
 * 目的：让「添加到主屏幕」体验成立（有启动画面、无浏览器地址栏），
 *       并在弱网时仍能打开界面。策略：网络优先，失败回退缓存。
 */
'use strict';

const CACHE_NAME = 'guitu-shell-v81';
// 人物模型 2.6 MB，单独缓存：弱网下下载失败不连累其余页面的离线缓存。
const LARGE = ['/web/models/elder.glb'];
const SHELL = [
  '/',
  '/guard',
  '/elder',
  '/card',
  '/helper',
  '/station',
  '/watch',
  '/lab',
  '/watch?story=1',
  '/watch?guard=1',
  '/api/demo/story',
  '/web/landing.css',
  '/web/landing-route.js',
  '/web/landing.js',
  '/web/vendor/three.min.js',
  '/web/vendor/GLTFLoader.js',
  '/web/radar.css',
  '/web/guard.css',
  '/web/guard.js',
  '/web/tokens.css',
  '/web/lab.css',
  '/web/lab.js',
  '/web/qr.js',
  '/web/map.js',
  '/web/card.css',
  '/web/card.js',
  '/web/elder.js',
  '/web/helper.css',
  '/web/helper.js',
  '/web/watch.css',
  '/web/watch.js',
  '/web/manifest.webmanifest',
  '/web/icons/icon-192.png',
  '/web/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL)
        .then(() => Promise.all(LARGE.map((url) => cache.add(url).catch(() => {}))))
        .catch(async (error) => {
          // Never activate a partial shell: keep the previous worker/cache usable on weak networks.
          await caches.delete(CACHE_NAME);
          throw error;
        }))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((key) => key.startsWith('guitu-shell-') && key !== CACHE_NAME)
        .map((key) => caches.delete(key)),
    )).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // 单次配对导航需要网络，避免链接进入离线缓存。
  if (url.pathname === '/elder' && url.searchParams.has('s')) return;
  // 录制的演示剧本和底图是固定数据，允许表盘与人物在断网时同一时间线回放。
  // 其余接口只走网络，不缓存实时状态、配对信息或配置。
  if (url.pathname.startsWith('/api/') && url.pathname !== '/api/demo/story' && !url.pathname.startsWith('/api/demo/basemap')) return;

  const tokenPage = [...url.searchParams.keys()].some((key) => /token|share|pair/i.test(key));
  const shellKey = tokenPage ? url.pathname : request;
  // 安全壳只缓存 pathname；令牌仍只留在地址栏与 H5 本机暂存中。
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(shellKey, copy)).catch(() => {});
        }
        return response;
      })
      .catch(async () => {
        // Fallback only to this exact release's cache; never cross-release or serve '/' for a missing asset.
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match(shellKey))
          || (request.mode === 'navigate' ? await cache.match(url.pathname) : undefined)
          || Response.error();
      }),
  );
});


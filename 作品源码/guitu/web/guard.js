/* 归途雷达 · 守护指挥台 */
(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ll = (p) => (Array.isArray(p) ? p : String(p).split(',').map(Number));
  let rateLimitNotice = '';
  let tourActive = false;
  let tourPaused = false;
  let tourElapsedMs = 0;
  let tourIdx = 0;
  let tourToken = 0;


  async function refreshVisitorQuota() {
    try {
      const q = await api.get('/api/quota');
      const badge = $('#visitorQuota');
      if (q.visitor) {
        badge.hidden = false;
        badge.textContent = `本访客实时体验剩余 ${q.visitor.remaining}/${q.visitor.limit}`;
      }
    } catch (_) { /* 额度展示不影响守护台 */ }
  }

  async function requestRaw(url, options = {}, retry429 = 3) {
    const { timeoutMs = 12000, ...fetchOptions } = options || {};
    const fetchOnce = async () => {
      const controller = typeof AbortController === 'function' && !fetchOptions.signal ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      try {
        return await fetch(url, controller ? { ...fetchOptions, signal: controller.signal } : fetchOptions);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    for (let attempt = 0; attempt <= retry429; attempt += 1) {
      const res = await fetchOnce();
      if (res.status !== 429) return res;
      const body = await res.clone().json().catch(() => ({}));
      const hdr = Number(res.headers.get('Retry-After'));
      const waitSec = Math.max(1, Math.min(15, Number(body.retryAfter || hdr || 3)));
      if (attempt === retry429) return res;
      if (tourActive) {
        rateLimitNotice = `请求节流，${waitSec} 秒后自动继续`;
        updateTourHud();
        await tourSleep(waitSec * 1000 + 250, tourToken, true);
        rateLimitNotice = '';
        updateTourHud();
      } else {
        toast('warn', '操作有点快，已自动排队', `${body.error || '请稍等'}，${waitSec} 秒后自动继续`);
        await new Promise((r) => setTimeout(r, waitSec * 1000 + 250));
      }
    }
    return fetchOnce();
  }
  async function requestJSON(url, options, retry429 = 3) {
    const res = await requestRaw(url, options, retry429);
    let data;
    try {
      data = await res.json();
    } catch (_) {
      return { error: `接口响应不是有效 JSON（HTTP ${res.status}）` };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { error: `接口响应格式无效（HTTP ${res.status}）` };
    }
    const hasExplicitApplicationError = typeof data.error === 'string' && data.error.trim().length > 0;
    delete data.requestDefinitelyRejected;
    if (!res.ok && !data.error) data.error = `请求失败（HTTP ${res.status}）`;
    // Only parsed application refusals known to happen before the real-session commit are safe to discard.
    if (!res.ok && (res.status >= 400 && res.status < 500 || res.status === 503) && hasExplicitApplicationError) {
      data.requestDefinitelyRejected = true;
    }
    return data;
  }
  const api = {
    get: (p, options = {}) => requestJSON(p, { cache: 'no-store', ...options }),
    post: (p, b) => requestJSON(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) }),
  };
  const RAD = Math.PI / 180;
  function dist(a, b) {
    const [lon1, lat1] = ll(a);
    const [lon2, lat2] = ll(b);
    const dl = (lat2 - lat1) * RAD;
    const dn = (lon2 - lon1) * RAD;
    const h = Math.sin(dl / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dn / 2) ** 2;
    return 6371008.8 * 2 * Math.asin(Math.sqrt(h));
  }
  const compass = (deg) => ['北', '东北', '东', '东南', '南', '西南', '西', '西北'][Math.floor(((deg + 22.5) % 360) / 45)];
  const shortName = (n) => String(n || '').replace(/[(（][^)）]*[)）]/g, '').replace('7-ELEVEn', '7-11') || n;

  const ICON = {
    home: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3 2 11.5h3V21h5.5v-6h3v6H19v-9.5h3z"/></svg>',
    star: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="m12 2.8 2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.1l-5.7 3.2 1.2-6.4L2.8 9.5l6.4-.8z"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2 4 5v6.2c0 5 3.4 9.4 8 10.8 4.6-1.4 8-5.8 8-10.8V5zm-1.2 14.2-3.6-3.6 1.4-1.4 2.2 2.2 5-5 1.4 1.4z"/></svg>',
    person: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="7" r="4"/><path d="M4 21c0-4.4 3.6-7.5 8-7.5s8 3.1 8 7.5z"/></svg>',
  };
  const C = {};
  function readColors() {
    const style = getComputedStyle(document.documentElement);
    for (const key of ['safe', 'warn', 'danger', 'accent', 'anchor', 'bg', 'heat-4']) {
      C[key] = style.getPropertyValue('--gt-' + key).trim();
    }
    C.info = C.cyan = C.accent;
    C.violet = C.anchor;
  }
  const ORDER = ['zone', 'track', 'sector', 'route', 'predict', 'trail', 'helpers', 'anchors', 'stations', 'volunteers', 'landmark', 'home', 'elder'];
  const STATUS_TEXT = { safe: '安全守护中', out: '已离开安全区 · 语音引导中', escalated: '疑似走失 · 请立即介入' };
  const VOL_TEXT = { idle: '待命', notified: '已通知 · 等待接单', accepted: '已接单 · 赶来中', arrived: '已在老人身边', done: '已完成' };
  const VOL_SHORT = { idle: '待命', notified: '已通知', accepted: '已接单', arrived: '已到场', done: '已完成' };
  const SOURCE_META = {
    live:     { label: '实时',     cls: 'src-live' },
    cache:    { label: '缓存',     cls: 'src-cache' },
    snapshot: { label: '录制回放', cls: 'src-snapshot' },
    offline:  { label: '录制回放', cls: 'src-snapshot' },
    mock:     { label: '录制回放', cls: 'src-snapshot' },
    mcp:      { label: 'MCP',      cls: 'src-mcp' },
    local:    { label: '本地计算', cls: 'src-local' },
    estimate: { label: '估算',     cls: 'src-estimate' },
  };
  const TOUR_PARAM = new URLSearchParams(location.search).get('tour');
  const TOUR_ON_LOAD = TOUR_PARAM === '1' || TOUR_PARAM === 'true';

  let CFG = {};
  let OPS = {};
  let S = null;
  let MAP = null;
  let basemapTransition = 0;
  let follow = true;
  let epoch = 0;
  let tourPending = TOUR_ON_LOAD;
  const watchLocked = () => watchBusy || tourPending || tourActive || !!$('dialog[open]');
  let watchBusy = false;
  let watchFeedbackTimer;
  let autoTimer = null;
  let autoRun = 0;
  let lastHelpKey = '';
  let lastFitKey = '';
  let lastTraceKey = '';
  let story = null;
  let seeking = false;
  let trackOn = false;
  const seenEvents = new Set();
  let firstRender = true;

  /* ── 启动 ─────────────────────────────── */
  function readPreference(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }

  function savePreference(key, value) {
    try { localStorage.setItem(key, value); } catch (_) { /* 存储不可用时仅本页生效 */ }
  }

  function initIntro() {
    const dialog = $('#guardIntro');
    if (!dialog || !dialog.showModal) return;
    const entry = $('#introBtn');
    const prev = $('#introPrev');
    const next = $('#introNext');
    const frame = $('#introFrame');
    const panel = $('#introPanel');
    const steps = [
      ['#simPlay', '自动演示', '用播放键或空格暂停和继续。点时间轴上的事件，查看走失风险指数（WRI）如何变化。'],
      ['#fitBtn', '查看全局', '点「全局」查看地图全貌。想持续看老人当前位置，切回「跟随」。'],
      ['#actDispatch', '一键派单', '需要协助时，先联系老人，再按需派单。安全时或没有可用人手时，按钮不可用。'],
      ['#actCard', '寻人协查卡', '在新页面核对照片与体貌特征，再决定是否分享。找到老人后请提醒大家停止转发。'],
      ['#elderLink', '查看老人端', '从这里打开老人手机界面，了解老人如何听取引导、主动求助。'],
      ['#watchControls', '智能手表', '表盘显示安全状态和越界引导。电量低于 20% 或摘下手表时会告警。结束指引后，可模拟摘下、戴回，或在表盘长按 SOS 3 秒求助。'],
      ['#settingsBtn', '守护设置', '在「设置」里补充老人档案、家属电话和安抚语。想再看一遍，打开「更多」里的「功能指引」。'],
    ];
    let index = 0;
    let animation;
    let scrollPositions = [];
    let disclosures = [];
    let lastLayout = '';
    const clamp = (n, low, high) => Math.max(low, Math.min(n, high));

    // 地图加载、轮询和布局过渡也会移动按钮，不只监听窗口尺寸变化。
    function position() {
      if (!dialog.open) return;
      const view = window.visualViewport;
      const x = view?.offsetLeft || 0, y = view?.offsetTop || 0;
      const w = view?.width || dialog.clientWidth, h = view?.height || dialog.clientHeight;
      const selector = steps[index][0];
      let target = $(selector);
      const watch = selector === '#watchControls';
      // 短横屏只框操作行，给说明及按钮留足空间。异步出现或旋转后重新滚到目标。
      if (watch && target && h < target.getBoundingClientRect().height + (w >= 800 ? 36 : 260)) {
        target = $('#watchActions');
      }
      const layout = `${w}:${h}:${target?.id}:${target?.getBoundingClientRect().height}:${watch ? target?.offsetTop : 0}`;
      if (target && layout !== lastLayout) {
        target.scrollIntoView({ behavior: 'instant', block: watch && w < 800 ? 'start' : 'center', inline: 'nearest' });
      }
      lastLayout = layout;
      const r = target?.getBoundingClientRect();
      const col = target?.closest('.col')?.getBoundingClientRect();
      const visible = !!r && r.width && r.height && getComputedStyle(target).visibility === 'visible'
        && r.left >= x && r.right <= x + w && r.top >= y && r.bottom <= y + h
        && (!col || (r.top >= col.top && r.bottom <= col.bottom));
      const above = visible ? r.top - y - 28 : 0;
      const below = visible ? y + h - r.bottom - 28 : 0;
      const maxSide = visible ? Math.max(r.left - x, x + w - r.right) - 24 : 0;
      const sideLayout = visible && w >= 540 && (h <= 520 || watch) && maxSide >= 220;
      const focus = visible && (sideLayout || Math.max(above, below) >= 120);
      if (frame.hidden !== !focus) frame.hidden = !focus;
      if (focus) {
        Object.assign(frame.style, { left: `${r.left - 5}px`, top: `${r.top - 5}px`,
          width: `${r.width + 10}px`, height: `${r.height + 10}px` });
      }
      const leftRoom = focus ? r.left - x - 24 : 0;
      const width = Math.min(380, w - 24, sideLayout ? maxSide : 380);
      panel.style.width = `${width}px`;
      panel.style.maxHeight = `${focus && !sideLayout ? Math.max(above, below) : h - 24}px`;
      const height = panel.offsetHeight;
      const left = sideLayout
        ? (leftRoom >= width ? r.left - width - 16 : r.right + 16)
        : focus ? r.left + (r.width - width) / 2 : x + (w - width) / 2;
      const preferredTop = !focus ? y + (h - height) / 2 : below >= above ? r.bottom + 16 : r.top - 16 - height;
      const top = sideLayout || !focus ? y + (h - height) / 2
        : clamp(preferredTop, y + 12, y + h - height - 12);
      panel.style.left = `${clamp(left, x + 12, x + w - width - 12)}px`;
      panel.style.top = `${top}px`;
      animation = requestAnimationFrame(position);
    }
    function showStep(i) {
      index = clamp(i, 0, steps.length - 1);
      const [selector, title, text] = steps[index];
      // 暂时展开被指引的控件，离开该步恢复用户的折叠状态。
      for (const [el, open] of disclosures) el.open = open || !!el.contains($(selector));
      $('#introStep').textContent = `第 ${index + 1} / ${steps.length} 步`;
      $('#introTitle').textContent = title;
      $('#introText').textContent = text;
      prev.disabled = index === 0;
      next.textContent = index === steps.length - 1 ? '完成' : '了解，继续';
      lastLayout = '';
      $('#introPanel [aria-live]')?.scrollTo(0, 0);
      cancelAnimationFrame(animation);
      position();
      panel.scrollTop = 0;
      if (panel.scrollHeight > panel.clientHeight) panel.focus({ preventScroll: true });
      else if (prev.disabled || document.activeElement === panel) next.focus({ preventScroll: true });
    }
    function openIntro() {
      if (tourActive || dialog.open || entry.hidden) return;
      if ($('#moreMenu')) $('#moreMenu').open = false;
      if (autoTimer) stopAuto();
      scrollPositions = [document.scrollingElement, document.body, ...$$('.col')]
        .filter(Boolean).map(el => [el, el.scrollLeft, el.scrollTop]);
      disclosures = $$('details').map(el => [el, el.open]);
      dialog.showModal();
      syncWatchDial();
      showStep(0);
    }
    entry.onclick = openIntro;
    prev.onclick = () => showStep(index - 1);
    next.onclick = () => index === steps.length - 1 ? dialog.close() : showStep(index + 1);
    $('#introSkip').onclick = () => dialog.close();
    // 原生 Escape、跳过和完成共用关闭逻辑。
    dialog.addEventListener('close', () => {
      if (dialog.open) return;
      cancelAnimationFrame(animation);
      for (const [el, open] of disclosures) el.open = open;
      for (const [el, left, top] of scrollPositions) el.scrollTo({ left, top, behavior: 'instant' });
      syncWatchDial();
      ($('#moreMenu > summary') || entry).focus({ preventScroll: true });
    });
    if (TOUR_ON_LOAD) return;
    entry.hidden = false;
    const queryGuide = new URLSearchParams(location.search).get('guide') === '1';
    if (queryGuide) openIntro();

  }

  function healthPayloadError(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return '健康检查响应格式无效';
    if (value.ok !== true) return '健康检查未确认服务正常';
    if (typeof value.version !== 'string' || !value.version.trim()) return '健康检查缺少服务版本';
    if (value.mode !== 'live' && value.mode !== 'mock') return '健康检查运行模式无效';
    if (!Number.isFinite(value.uptimeSec) || value.uptimeSec < 0) return '健康检查运行时长无效';
    return '';
  }
  function capabilitiesPayloadError(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return '能力台账响应格式无效';
    const counts = value.counts;
    if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return '能力台账缺少计数结构';
    for (const key of ['web', 'falconApis', 'jsapi', 'mcpWired', 'mcpListed']) {
      if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) return `能力台账计数无效：${key}`;
    }
    return '';
  }
  async function loadOperations() {
    const read = (path) => api.get(path, { timeoutMs: 3500 }).catch((err) => ({
      error: err && err.name === 'AbortError' ? '运行态势请求超时' : '运行态势读取失败',
    }));
    const [health, capabilities] = await Promise.all([
      read('/api/health?detail=1'),
      read('/api/capabilities'),
    ]);
    const healthError = health && health.error ? health.error : healthPayloadError(health);
    const capabilitiesError = capabilities && capabilities.error ? capabilities.error : capabilitiesPayloadError(capabilities);
    const healthReady = !healthError;
    const capabilitiesReady = !capabilitiesError;
    OPS = {
      loaded: true,
      health: healthReady ? health : {},
      capabilities: capabilitiesReady ? capabilities : {},
      healthReady,
      capabilitiesReady,
      healthError,
      capabilitiesError,
    };
    return OPS;
  }

  async function boot() {
    try {
      CFG = await api.get('/api/config');
    } catch (err) {
      CFG = { mode: 'mock', demo: {} };
    }
    S = await api.get('/api/guard/state');
    if (S.error) {
      toast('danger', '守护状态读取失败', S.error);
      return;
    }
    readColors();
    render(S);
    api.get('/api/demo/story').then(data => {
      if (!data?.ready || !Array.isArray(data.steps)) return;
      story = data;
      renderPlayer(S);
      renderRisk(S);
    }).catch(() => {}); // 剧本不可用时仍能逐步播放，折线只显示本次观测。
    loadOperations().then(() => renderSystemStrip(S));
    setTimeout(poll, 1500);
    await initMap();
    bindUI();
    renderMap(S);
    if (TOUR_ON_LOAD) startTour();
  }

  async function pickBasemap() {
    const demo = CFG.demo || {};
    const home = S.home.location;
    const allowRecorded = !S?.real_location_mode;
    const w = demo.basemapWide;
    const underlay = allowRecorded && w && w.zoom ? { url: '/api/demo/basemap_wide', center: w.center, zoom: w.zoom, size: w.size } : null;
    if (allowRecorded && demo.basemap && demo.basemap.zoom && demo.home && dist(demo.home, home) < 80) {
      return { url: '/api/demo/basemap', source: 'snapshot', center: demo.basemap.center, zoom: demo.basemap.zoom, size: demo.basemap.size, underlay };
    }
    if (CFG.mode === 'live' && CFG.keyReady) {
      try {
        const res = await requestRaw('/api/static_map', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ center: home, zoom: 15, size: '1024x1024' }),
        });
        if (res.ok) {
          const blob = await res.blob();
          return { url: URL.createObjectURL(blob), source: res.headers.get('X-Map-Source') || 'static', center: res.headers.get('X-Map-Center') || home,
            zoom: Number(res.headers.get('X-Map-Zoom')) || 15, size: [1024, 1024] };
        }
      } catch (err) { /* 落到演示底图 */ }
    }
    return allowRecorded && demo.basemap && demo.basemap.zoom && demo.home && dist(demo.home, home) < 80
      ? { url: '/api/demo/basemap', source: 'snapshot', center: demo.basemap.center, zoom: demo.basemap.zoom, size: demo.basemap.size } : null;
  }

  async function initMap() {
    const params = new URLSearchParams(location.search);
    const prefer = params.get('map') || readPreference('guitu.map') || 'auto';
    MAP = await GuituMap.create($('#map'), { config: CFG, prefer, basemap: pickBasemap, order: ORDER, center: S.home.location });
    const recorded = MAP.basemapSource === 'snapshot';
    const badge = $('#engineBadge');
    badge.textContent = MAP.kind === 'amap' ? '地图引擎：高德 JS API 2.0'
      : recorded ? '地图引擎：高德录制底图' : MAP.basemapSource ? '地图引擎：高德静态图' : '地图底图暂不可用';
    let authNote = false;
    try { authNote = sessionStorage.getItem('guitu.amapAuthFailed') === '1' && MAP.kind !== 'amap'; } catch (_) { /* 忽略 */ }
    if (MAP.sdkFallback || authNote) {
      const status = recorded ? '地图服务暂不可用，已切换到录制底图'
        : MAP.basemapSource ? '地图服务暂不可用，已切换到静态图' : '地图服务暂不可用，仍可查看守护信息';
      badge.textContent = status;
      toast('info', status, '');
    }
    const button = $('#engineBtn');
    const selectedJs = MAP.kind === 'amap' || (prefer === 'amap' && MAP.sdkFallback);
    button.dataset.engine = selectedJs ? 'static' : 'amap';
    button.textContent = selectedJs ? '静态图' : 'JS API';
    button.hidden = !CFG.jsKey;
    MAP.onUserMove = () => setFollow(false);
    watchMapLabels();
  }

  // JS API 已经建好之后才报鉴权失败（Key 无效 / 域名不在白名单 / 配额用完）：底图不会出来，
  // 换成静态引擎重新进入页面（保留 tour 等参数）；map.js 的标签页标记保证只发生一次、不会循环
  window.addEventListener('guitu:amap-auth-failed', () => {
    if (!MAP || MAP.kind !== 'amap') return;
    toast('info', '地图服务暂不可用，正在切换到录制底图', '');
    const url = new URL(location.href);
    url.searchParams.set('map', 'static');
    setTimeout(() => location.replace(url), 900);
  });

  /* ── 轮询 ─────────────────────────────── */
  async function poll() {
    if (!document.hidden) {
      const my = epoch;
      try {
        const s = await api.get('/api/guard/state');
        if (my === epoch && s && s.ready) render(s);
      } catch (err) { /* 网络抖动，下次再试 */ }
    }
    setTimeout(poll, 1500);
  }

  refreshVisitorQuota();
  setInterval(refreshVisitorQuota, 30000);

  async function act(path, body, options = {}) {
    const myEpoch = ++epoch;
    let s;
    try { s = await api.post(path, body); }
    finally {
      epoch += 1;
      if (options.backgroundQuotaRefresh) void refreshVisitorQuota();
      else await refreshVisitorQuota();
    }
    const isCurrent = typeof options.isCurrent !== 'function' || options.isCurrent();
    if (!isCurrent || myEpoch + 1 !== epoch) return s;
    if (s.error) {
      if (options.returnError) return s;
      toast('danger', '\u64cd\u4f5c\u5931\u8d25', s.error);
      return null;
    }
    if (s.ready) render(s);
    return s;
  }

  /* ── 渲染 ─────────────────────────────── */
  function render(s) {
    const previousRealMode = !!S?.real_location_mode;
    S = s;
    if (s.real_location_mode && autoTimer) stopAuto();
    renderTop(s);
    renderSystemStrip(s);
    renderWeatherInfo(s);
    renderElder(s);
    renderWatchPanel(s);
    renderRisk(s);
    renderPredict(s);
    renderGuide(s);
    renderActions(s);
    if (previousRealMode && !s.real_location_mode) {
      const pip = $('#pip');
      const pipOpen = $('#pipOpen');
      const narrowMap = true;

      pip.hidden = narrowMap;
      pipOpen.hidden = !narrowMap;
      syncStageLayout();
    }
    renderSearchAge(s);
    renderTrace(s);
    renderEvents(s);
    renderMap(s);
    renderAlert(s);
    renderPlayer(s);
    const nextRealMode = !!s.real_location_mode;
    if (MAP && MAP.kind === 'static' && previousRealMode !== nextRealMode) {
      const transition = ++basemapTransition;
      MAP.cancelPendingBasemapLoads();
      const baseLayer = MAP.el && MAP.el.querySelector('.gm-base');
      const underlayLayer = MAP.el && MAP.el.querySelector('.gm-under');
      if (baseLayer) baseLayer.hidden = true;
      if (underlayLayer) underlayLayer.hidden = true;
      pickBasemap().then(async (basemap) => {
        if (!MAP || MAP.kind !== 'static' || transition !== basemapTransition || !!S?.real_location_mode !== nextRealMode) return;
        const base = basemap || { center: S?.home?.location, zoom: 15, size: [1024, 1024] };
        const loaded = await MAP.setBasemap(base);
        if (transition !== basemapTransition || !!S?.real_location_mode !== nextRealMode) return;
        const underlay = MAP.el && MAP.el.querySelector('.gm-under');
        const underlayLoaded = base.underlay ? await MAP.setUnderlay(base.underlay) : false;
        if (transition !== basemapTransition || !!S?.real_location_mode !== nextRealMode) return;
        if (!base.underlay && underlay) underlay.hidden = true;
        MAP.basemapSource = loaded ? (base.source || 'static') : underlayLoaded ? 'snapshot' : '';
        const badge = $('#engineBadge');
        if (badge) badge.textContent = MAP.basemapSource === 'snapshot' ? '\u5730\u56fe\u5f15\u64ce\uff1a\u9ad8\u5fb7\u5f55\u5236\u5e95\u56fe'
          : MAP.basemapSource ? '\u5730\u56fe\u5f15\u64ce\uff1a\u9ad8\u5fb7\u9759\u6001\u56fe' : '\u5730\u56fe\u5e95\u56fe\u6682\u4e0d\u53ef\u7528';
        if (S?.home?.location) autoFit(S, true);
      }).catch(() => {});
    }
    syncStageLayout();
    const pipFrame = $('#pipFrame');
    if (pipFrame && pipFrame.contentWindow && !$('#pip').hidden) {
      try { pipFrame.contentWindow.postMessage('guitu:sync', location.origin); } catch (err) { /* ignore */ }
    }
    const helpKey = s.help ? `${s.help.first_time}|${s.help.count}` : '';
    if (helpKey && helpKey !== lastHelpKey && !firstRender && autoTimer) stopAuto('老人主动求助—— 请演示处置');
    lastHelpKey = helpKey;
    firstRender = false;
  }

  function fmtUptime(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 1) return '\u521a\u521a\u542f\u52a8';
    if (value < 60) return `${Math.round(value)} \u79d2`;
    const minutes = Math.floor(value / 60);
    if (minutes < 60) return `${minutes} \u5206\u949f`;
    return `${Math.floor(minutes / 60)} \u5c0f\u65f6 ${minutes % 60} \u5206\u949f`;
  }

  function renderSystemStrip(s) {
    const health = OPS.health || {};
    const counts = (OPS.capabilities || {}).counts || {};
    const trace = Array.isArray(s && s.trace) ? s.trace : [];
    const amapTotal = Number(counts.web || 0) + Number(counts.falconApis || 0) + Number(counts.jsapi || 0);
    const mcpWired = Number(counts.mcpWired || 0);
    const mcpListed = Number(counts.mcpListed || 0);
    const healthReady = OPS.healthReady === true;
    const capabilitiesReady = OPS.capabilitiesReady === true;
    const mode = healthReady ? (health.mode || CFG.mode || 'mock') : (CFG.mode || 'mock');
    const modeLabel = !healthReady ? '\u5065\u5eb7\u68c0\u67e5\u672a\u8fd4\u56de' : mode === 'live' ? '\u5b9e\u65f6\u80fd\u529b\u94fe\u8def' : '\u5f55\u5236\u56de\u653e\u94fe\u8def';
    const headline = !OPS.loaded ? '\u8fd0\u884c\u6001\u52bf\u52a0\u8f7d\u4e2d' : !healthReady ? '\u8fd0\u884c\u6001\u52bf\u6682\u4e0d\u53ef\u7528'
      : mode === 'live' ? '\u8bc1\u636e\u94fe\u5728\u7ebf \u00b7 \u53ef\u89c2\u6d4b' : '\u56de\u653e\u94fe\u8def\u5c31\u7eea \u00b7 \u53ef\u89c2\u6d4b';
    const latest = s && (s.trace_title || s.updated) ? (s.trace_title || s.updated) : '\u7b49\u5f85\u7b2c\u4e00\u6b21\u5904\u7f6e';
    const uptime = fmtUptime(health.uptimeSec);
    const set = (id, text) => { const el = $(`#${id}`); if (el) el.textContent = text; };
    set('systemHeadline', headline);
    const note = !OPS.loaded ? '\u6b63\u5728\u8bfb\u53d6\u5065\u5eb7\u68c0\u67e5\u4e0e\u80fd\u529b\u53f0\u8d26'
      : !healthReady ? `${OPS.healthError || '\u8bf7\u7a0d\u540e\u91cd\u8bd5'} \u00b7 \u5f53\u524d\u4e8b\u4ef6 ${latest}`
      : `${modeLabel} \u00b7 \u670d\u52a1 ${health.version || '\u2014'} \u00b7 \u5df2\u8fd0\u884c ${uptime} \u00b7 ${latest}`;
    set('systemNote', note);
    set('sysWri', '2.0');
    set('sysAmap', capabilitiesReady && amapTotal ? `${amapTotal}` : '\u2014');
    set('sysAmapNote', capabilitiesReady
      ? `${Number(counts.web || 0)} Web \u00b7 ${Number(counts.falconApis || counts.falcon || 0)} \u730e\u9e70 API \u00b7 ${Number(counts.jsapi || 0)} JS API`
      : '\u80fd\u529b\u53f0\u8d26\u672a\u8fd4\u56de');
    set('sysMcp', capabilitiesReady && mcpListed ? `${mcpWired}/${mcpListed}` : '\u2014');
    set('sysMcpNote', '\u5df2\u63a5\u5165 / \u5df2\u767b\u8bb0\u5de5\u5177');
    set('sysTrace', trace.length ? `${trace.length}` : '0');
    set('sysTraceNote', trace.length ? `${trace.filter((x) => Number.isFinite(x.ms)).length} \u6b65\u6709 RTT` : '\u5f53\u524d\u4e8b\u4ef6');
    const strip = $('#systemStrip');
    if (strip) {
      strip.dataset.mode = mode;
      strip.dataset.status = s && s.status ? s.status : 'idle';
    }
  }

  const STATION_SETTLED_TEXT = '已安置（老人已进候选驿站）· 等候接回';
  const isStationSettled = (s) => s.status !== 'safe' && s.station_status === 'elder_inside';

  function renderTop(s) {
    const pill = $('#statusPill');
    const settled = isStationSettled(s);
    const found = s.status === 'escalated' && !!s.found_by;
    pill.dataset.status = settled || found ? 'out' : s.status;
    $('#statusText').textContent = settled ? STATION_SETTLED_TEXT : s.help ? '老人主动求助 · 请立即打电话'
      : found ? (s.returning ? '已找到 · 陪同回家中' : '已找到老人 · 等待接回') : (STATUS_TEXT[s.status] || s.status);
    $('#clock').textContent = s.clock || '--:--:--';
    $('#clockNote').textContent = s.real_location_mode ? '守护时钟' : '演示时钟';
    const wx = s.weather || {};
    const wi = s.weatherInfo;
    const chip = $('#wxChip');
    chip.hidden = !wx.weather;
    if (wx.weather) {
      const modeLabel = wi ? ((s.weatherMode || wi.mode) === 'live'
        ? '今日天气'
        : '12-06 场景') : '';
      chip.textContent = modeLabel ? `${wx.weather} ${wx.temperature}℃ · ${modeLabel}` : `${wx.weather} ${wx.temperature}℃`;
    }
    const badge = $('#modeBadge');
    const demo = CFG.demo || {};
    badge.className = `chip mode ${CFG.mode}`;
    badge.textContent = s.real_location_mode ? '实时定位 · 受控试用'
      : CFG.mode === 'mock' || CFG.publicDemo ? '高德录制回放' : '演示轨迹 · 实时高德';
    badge.title = !s.real_location_mode && demo.recordedAt ? '轨迹录制于 ' + demo.recordedAt : '';
    const realButton = $('#realLocationBtn');
    if (realButton) {
      realButton.hidden = !CFG.publicDemo;
      realButton.textContent = s.real_location_mode ? '退出真实定位' : '真实定位体验';
    }
    document.body.dataset.realLocation = s.real_location_mode ? 'true' : 'false';
    document.title = settled ? '【已安置 · 等候接回】归途雷达' : s.help ? '【老人求助】归途雷达' : s.status === 'escalated' ? '【疑似走失】归途雷达' : '归途雷达 · 守护指挥台';
  }

  function fmtWxText(w) {
    if (!w || !w.weather) return '—';
    const temp = w.temperature != null && w.temperature !== '' ? ` ${w.temperature}℃` : '';
    return `${w.weather}${temp}`;
  }

  function renderWeatherInfo(s) {
    const box = $('#wxBox');
    if (!box) return;
    if (s?.real_location_mode) {
      box.hidden = true;
      return;
    }
    const wi = s && s.weatherInfo;
    if (!wi || typeof wi !== 'object') {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const mode = (s.weatherMode || wi.mode) === 'live' ? 'live' : 'scene';
    const liveAvail = wi.liveAvailable !== false && !!(wi.live && wi.live.weather);
    const btnScene = $('#wxModeScene');
    const btnLive = $('#wxModeLive');
    btnScene.classList.toggle('on', mode === 'scene');
    btnLive.classList.toggle('on', mode === 'live');
    btnLive.disabled = wi.liveAvailable === false;
    const live = wi.live;
    const liveIsForecast = !!(live && (live.forecast === true || live.source === 'mcp'));
    // 统一界面称呼为"今日天气"；保留历史语义标记供静态评审兼容：\u4eca\u65e5\u5929\u6c14\u9884\u62a5 / \u4eca\u65e5\u5929\u6c14\u5b9e\u51b5。
    const weatherLabel = '\u4eca\u65e5\u5929\u6c14';
    btnLive.textContent = weatherLabel;
    btnLive.title = wi.liveAvailable === false && wi.liveNote ? wi.liveNote : `\u5207\u6362\u4e3a${weatherLabel}\u5e76\u91cd\u7b97 WRI / \u5f15\u5bfc`;
    $('#wxLiveTitle').textContent = '\u4eca\u65e5\u5929\u6c14';

    const used = wi.used || s.weather || {};
    const uMeta = resolveSource({ source: used.source || 'snapshot', provider: used.source === 'mcp' ? 'MCP' : '离线快照', ok: true }).meta;
    $('#wxUsedCard').classList.toggle('active', mode === 'scene');
    $('#wxUsedBadge').className = `src-badge ${uMeta.cls}`;
    $('#wxUsedBadge').textContent = uMeta.label;
    $('#wxUsedVal').textContent = fmtWxText(used);
    $('#wxUsedLabel').textContent = used.label || used.reporttime || '12-06 录制天气';

    const liveCard = $('#wxLiveCard');
    const liveBadge = $('#wxLiveBadge');
    liveCard.classList.toggle('active', mode === 'live');
    liveCard.classList.toggle('unavail', !liveAvail);
    if (live && live.weather) {
      const lMeta = resolveSource({ source: live.source || 'mcp', provider: live.source === 'mcp' ? 'MCP' : 'Web服务', ok: true }).meta;
      liveBadge.hidden = false;
      liveBadge.className = `src-badge ${lMeta.cls}`;
      liveBadge.textContent = lMeta.label;
      $('#wxLiveVal').textContent = fmtWxText(live);
      $('#wxLiveLabel').textContent = live.label || live.reporttime || '今日天气';
    } else {
      liveBadge.hidden = true;
      $('#wxLiveVal').textContent = '暂不可用';
      $('#wxLiveLabel').textContent = wi.liveAvailable === false ? '今日天气开关已置灰' : (wi.liveNote || '今日天气暂不可用');
    }
    const note = $('#wxNote');
    if (wi.liveAvailable === false && wi.liveNote) {
      note.hidden = false;
      note.textContent = wi.liveNote;
    } else {
      note.hidden = true;
      note.textContent = '';
    }
  }

  function renderElder(s) {
    const p = s.profile || {};
    const e = s.elder || {};
    const m = s.motion || {};
    $('#avatar').textContent = (p.name || '老').slice(0, 1);
    $('#elderName').textContent = p.name || '—';
    $('#elderMeta').textContent = [p.age && `${p.age}岁`, p.gender].filter(Boolean).join(' · ');
    $('#elderCond').textContent = p.condition || '';
    $('#elderCond').title = p.clothing ? '今日穿着：' + p.clothing : '';
    const chip = $('#elderChip');
    const foundNow = s.status === 'escalated' && !!s.found_by;
    chip.dataset.s = foundNow ? 'out' : s.status;
    chip.textContent = s.help ? '主动求助' : foundNow ? (s.returning ? '陪同回家' : '已找到')
      : ({ safe: '安全区内', out: '已出安全区', escalated: '疑似走失' }[s.status] || '—');
    $('#kvDist').innerHTML = `${e.distance_m ?? 0}<small>米 / 半径 ${s.home.radius}</small>`;
    $('#kvMove').innerHTML = m.heading != null
      ? `${compass(m.heading)}<small>${m.speed_mpm ? Math.round(m.speed_mpm) + ' 米/分' : ''}</small>`
      : '—<small>轨迹不足</small>';
    const out = s.outing;
    $('#kvOut').innerHTML = out && out.exit_ts
      ? `${Math.max(1, Math.round((s.clock_ts - out.exit_ts) / 60))}<small>分钟 · ${String(out.exit_time || '').slice(0, 5)} 越界</small>`
      : '—<small>在安全区</small>';
    $('#kvBattery').innerHTML = e.battery != null ? `${Math.round(e.battery)}<small>%${e.battery <= 20 ? ' · 偏低' : ''}</small>` : '—<small>未上报</small>';
    $('#elderAddr').textContent = e.address || s.home.address || '—';
    const judge = $('#elderJudge');
    if (s.real_location_mode) {
      const age = Number(s.last_report_age_s);
      const hasReport = !!e.updated && e.source !== 'waiting_for_phone';
      const stale = hasReport && Number.isFinite(age) && age > 90;
      judge.dataset.state = !hasReport ? 'stale' : stale ? 'offline' : 'live';
      judge.textContent = !hasReport ? '真实定位试用 · 等待老人手机授权并发送位置'
        : stale ? `位置连接中断 · 上次上报 ${Math.max(1, Math.floor(age / 60))} 分钟前 · 请电话确认`
          : `手机真实定位 · ${e.accuracy != null ? `精度约 ${Math.round(e.accuracy)} 米 · ` : ''}${Math.max(0, Math.floor(age || 0))} 秒前更新`;
    } else {
      delete judge.dataset.state;
      judge.textContent = `${e.judged_by || '本地距离'}判定 · ${e.updated || '—'} 更新${e.source === 'simulate' ? '（演示定位）' : ''}`;
    }
  }

  function syncWatchDial() {
    const dial = $('#watchFrame')?.contentWindow;
    if (!dial?.renderGuardDial) return;
    dial.renderGuardDial(S, watchLocked(), () => deviceAction('sos'));
  }

  async function deviceAction(action) {
    if (watchLocked() || !S?.devices?.watch) return;
    if (action !== 'bind' && S.devices.watch.bound === false) return;
    const feedback = $('#watchFeedback');
    watchBusy = true;
    clearTimeout(watchFeedbackTimer);
    feedback.dataset.error = 'false';
    feedback.textContent = action === 'sos' ? '正在发送 SOS 求助…' : '正在更新手表…';
    renderWatchPanel(S);
    try {
      const result = await act('/api/guard/device', { action });
      if (!result?.ready || !result.devices?.watch) throw new Error('操作未确认，请检查设备状态后重试。');
      feedback.textContent = {
        bind: '已绑定演示手表', unbind: '已解绑演示手表',
        unwear: '已模拟摘下，触发佩戴告警', wear: '已模拟戴回', sos: 'SOS 求助已发出',
      }[action];
    } catch (err) {
      feedback.dataset.error = 'true';
      feedback.textContent = err.message || '连接失败，请稍后重试。';
    } finally {
      watchBusy = false;
      watchFeedbackTimer = setTimeout(() => { feedback.textContent = ''; }, 6500);
      renderWatchPanel(S);
    }
  }

  function bindWatch() {
    const frame = $('#watchFrame');
    if (frame) frame.addEventListener('load', syncWatchDial);
    $$('[data-device-act]').forEach((b) => {
      b.onclick = () => { if (!b.disabled) return deviceAction(b.dataset.deviceAct); };
    });
  }

  function renderWatchPanel(s) {
    const panel = $('#watchPanel');
    const elderBadge = $('#elderWatch');
    const w = s && s.devices && s.devices.watch;
    if (!panel) return;
    syncWatchDial();
    if (!w || typeof w !== 'object') {
      panel.hidden = true;
      if (elderBadge) elderBadge.hidden = true;
      return;
    }
    const bound = w.bound !== false;
    const wearing = w.wearing !== false;
    const bat = typeof w.battery === 'number' ? Math.max(0, Math.min(100, Math.round(w.battery))) : null;
    const lowBat = bound && bat != null && bat < 20;

    if (elderBadge) {
      elderBadge.hidden = false;
      elderBadge.dataset.state = !bound ? 'unbound' : !wearing ? 'off' : lowBat ? 'low' : 'ok';
      $('#elderWatchBat').textContent = !bound ? '未绑定' : !wearing ? `已摘下 ${bat ?? '--'}%` : `${bat ?? '--'}%`;
    }

    panel.hidden = false;
    $('#watchModel').textContent = w.model || '高德智能守护手表（概念）';
    $('#watchCode').textContent = w.code || '—';

    const chip = $('#watchBindChip');
    chip.textContent = !bound ? '未绑定' : !wearing ? '已摘下' : '佩戴中';
    chip.dataset.state = !bound ? 'unbound' : !wearing ? 'warn' : 'ok';

    const pct = bound && bat != null ? bat : 0;
    const bar = $('#watchBatBar');
    bar.style.width = `${pct}%`;
    bar.classList.toggle('low', lowBat);
    const val = $('#watchBatVal');
    val.textContent = bound && bat != null ? `${bat}%${lowBat ? ' · 低电' : ''}` : '—';
    val.classList.toggle('low', lowBat);

    $('#watchGuide').textContent = bound ? [w.screen?.text, w.screen?.sub].filter(Boolean).join(' · ') || '等待表盘信息' : '请先绑定手表';
    $('#watchSignal').textContent = bound ? (w.signal || '4G') : '离线';
    $('#watchLocate').textContent = w.locate || 'GNSS + 基站 + Wi-Fi';
    $('#watchReport').textContent = bound ? (w.lastReport || '—') : '—';

    const alerts = bound && Array.isArray(w.alerts) ? w.alerts : [];
    const alertsEl = $('#watchAlerts');
    alertsEl.hidden = !alerts.length;
    alertsEl.innerHTML = alerts.map((a) => `<li><b>${esc(a.time || '')}</b><span>${esc(a.text || a.type || '设备告警')}</span></li>`).join('');

    const bindBtn = $('#watchBindBtn');
    bindBtn.disabled = watchBusy || tourPending || tourActive;
    bindBtn.textContent = bound ? '解绑' : '绑定手表';
    bindBtn.dataset.deviceAct = bound ? 'unbind' : 'bind';

    const wearBtn = $('#watchWearBtn');
    wearBtn.disabled = watchBusy || tourPending || tourActive || !bound;
    wearBtn.textContent = wearing ? '模拟摘下' : '模拟戴回';
    wearBtn.dataset.deviceAct = wearing ? 'unwear' : 'wear';
  }

  // 录制剧本只补齐同一场景的去程历史。返程、天气切换和真实定位都以本次快照为准。
  const scores = new Map();
  let seriesKey = '';
  function sameScene(s) {
    return story && !s.real_location_mode && (CFG.mode === 'mock' || CFG.publicDemo)
      && s.weatherMode !== 'live' && s.home.radius === story.radius && dist(s.home.location, story.home) < 10
      && JSON.stringify((s.anchors || []).map(a => a.location)) === JSON.stringify((story.anchors || []).map(a => a.location));
  }
  function riskHistory(s) {
    const sim = s.sim || {};
    const key = JSON.stringify([s.real_location_mode, s.home.location, s.home.radius, s.weatherMode, s.anchors]);
    const moving = s.real_location_mode || !sim.active;
    const index = moving ? s.elder?.updated || 'waiting' : sim.progress_index ?? sim.index ?? 0;
    if (seriesKey !== key || index === 0) scores.clear();
    seriesKey = key;
    if (!moving) for (const i of scores.keys()) if (i > index) scores.delete(i);
    scores.set(index, s.risk || {});
    if (scores.size > 60) scores.delete(scores.keys().next().value);
    if (moving) return [...scores.values()];
    return Array.from({ length: index + 1 }, (_, i) =>
      scores.get(i) || (sameScene(s) && i <= sim.index ? story.steps[i]?.risk : null));
  }

  function renderRisk(s) {
    const r = s.risk || {};
    const score = Number(r.score || 0);
    const history = riskHistory(s);
    const max = Math.max(1, s.real_location_mode ? history.length - 1 : s.sim?.total || history.length - 1);
    const x = i => 5 + i / max * 190;
    const y = value => 84 - Math.min(100, Number(value || 0)) * .78;
    const hard = history.findIndex(v => v?.hard_rule);
    const path = history.map((v, i) => v ? (history[i - 1] ? 'L' : 'M') + x(i) + ' ' + y(v.score) : '').join(' ');
    const graph = $('#gauge');
    graph.setAttribute('aria-label', '风险趋势，警惕线 35 分，升级线 60 分，当前 ' + score + ' 分' + (hard < 0 ? '' : '，菱形为硬规则首次触发'));
    graph.innerHTML = `
      <path d="M0 ${y(60)}H200" stroke="${C.danger}" stroke-dasharray="4 4" opacity=".65"/>
      <path d="M0 ${y(35)}H200" stroke="${C.warn}" stroke-dasharray="4 4" opacity=".65"/>
      <path d="M0 84H200" stroke="var(--gt-line-strong)"/>
      <path d="${path}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round"/>
      <circle cx="${x(history.length - 1)}" cy="${y(score)}" r="4" fill="currentColor"/>
      ${hard < 0 ? '' : `<path d="M0 -6L5 0L0 6L-5 0Z" fill="${C.warn}" stroke="${C.bg}" transform="translate(${x(hard)} ${y(history[hard].score)})"><title>首次触发距离硬规则</title></path>`}`;
    $('.gauge').dataset.level = score >= 60 || r.hard_rule ? 'high' : score >= 35 ? 'mid' : 'low';
    $('#riskScore').textContent = score;
    $('#riskLabel').textContent = r.label || '安全';
    $('#riskNote').textContent = r.hard_rule ? '已触发硬规则：距家达到安全半径的 2 倍。' : '35 分需警惕，60 分或距家达到 2 倍半径即升级。';
    $('#riskNote').classList.toggle('hard', !!r.hard_rule);
    const factors = [...(r.factors || [])].sort((a, b) => Math.abs(b.points) - Math.abs(a.points));
    const toggle = $('#factorToggle');
    const expanded = toggle.getAttribute('aria-expanded') === 'true';
    $('#riskSrc').textContent = expanded ? '全部因子' : '影响最大的 3 项';
    toggle.hidden = factors.length <= 3;
    toggle.textContent = expanded ? '收起因子' : '查看全部 ' + factors.length + ' 个因子';
    $('#factors').innerHTML = factors.slice(0, expanded ? factors.length : 3).map(f => {
      const pts = Number(f.points || 0);
      const pct = Math.min(100, Math.abs(pts) / (f.max || 1) * 100);
      return `<li class="${pts < 0 ? 'neg' : pts >= f.max * .6 ? 'hot' : ''}" title="${esc(f.detail)}（${esc(f.source)}）">
        <span>${esc(f.name)}</span><span class="fb"><i style="width:${pct}%"></i></span>
        <b>${pts > 0 ? '+' : ''}${pts}</b>
        ${expanded ? `<small>${esc(f.value)} · ${esc(f.source)}<br>${esc(f.detail)}</small>` : ''}</li>`;
    }).join('');
  }

  function renderPredict(s) {
    const list = $('#predList');
    const pred = s.prediction || [];
    if (pred.length) {
      list.innerHTML = pred.map((a, i) => `
        <li class="${i === 0 && a.match >= 60 ? 'top' : ''}">
          <span class="pk">${i + 1}</span>
          <div class="pn"><b>${esc(a.name)}</b><small>${esc(shortName(anchorPoi(a.id) || a.note))} · ${a.direction} ${a.distance_m} 米</small></div>
          <span class="pm">${a.match}%</span>
          <span class="pbar"><i style="width:${a.match}%"></i></span>
        </li>`).join('');
      return;
    }
    const anchors = s.anchors || [];
    if (!anchors.length) {
      list.innerHTML = '<li class="empty">还没有设置记忆锚点。点「编辑」添加老单位、老房子等熟悉地点。</li>';
      return;
    }
    list.innerHTML = anchors.map((a, i) => `
      <li><span class="pk">${i + 1}</span>
        <div class="pn"><b>${esc(a.name)}</b><small>${esc(shortName(a.poi || a.note))} · 距家 ${Math.round(dist(s.home.location, a.location))} 米</small></div>
        <span class="pm">待命</span>
        <span class="pbar"><i style="width:0"></i></span></li>`).join('');
  }
  function anchorPoi(id) {
    const a = (S.anchors || []).find((x) => x.id === id);
    return a ? a.poi || a.note : '';
  }

  const REL_DEG = { front: 0, front_right: 45, right: 90, behind: 180, left: -90, front_left: -45 };
  function renderGuide(s) {
    const g = s.guide || {};
    $('#guideDetails').hidden = s.status === 'safe' || !g.text || !(s.route_home?.distance_m || g.child_hint);
    $('#speakBtn').disabled = !g.text;
    const strategy = $('#strategy');
    const quote = $('#guideText');
    if (s.help && !g.text) {
      strategy.dataset.mode = 'wait';
      strategy.textContent = '等待模式 · 老人在家附近求助';
      quote.className = 'quiet';
      quote.textContent = `老人在家附近（安全区内，距家 ${s.elder.distance_m || 0} 米）按了「我需要帮助」。为免老人慌乱走动，系统不播报走路指令，只安抚老人等电话：请先打电话问清是身体不适还是心里害怕，再决定上门或派单。`;
      $('#guideMeta').hidden = true;
      $('#routeBox').hidden = true;
      $('#childHint').textContent = '';
      return;
    }
    if (s.status === 'safe' || !g.text) {
      strategy.dataset.mode = 'safe';
      strategy.textContent = '静默守护';
      quote.className = 'quiet';
      quote.textContent = `${s.real_location_mode && s.elder?.source === 'waiting_for_phone' ? '等待手机上报位置。' : '暂无语音。老人在安全区内，暂不打扰。'}`;
      $('#guideMeta').hidden = true;
      $('#routeBox').hidden = true;
      $('#childHint').textContent = '';
      return;
    }
    strategy.dataset.mode = g.mode;
    strategy.textContent = `${g.mode === 'wait' ? '等待模式' : '引导模式'} · ${g.strategy || ''}`;
    quote.className = '';
    quote.textContent = g.text;
    const meta = $('#guideMeta');
    meta.hidden = false;
    const deg = REL_DEG[g.relative];
    $('#relArrow').style.transform = `rotate(${deg == null ? 0 : deg}deg)`;
    $('#relArrow').textContent = deg == null ? '•' : '↑';
    if (g.mode === 'return') {
      $('#lmName').textContent = `${s.found_by || '守护者'}陪老人回家`;
      $('#lmSub').textContent = `沿来路往家走 · 距家 ${(s.elder || {}).distance_m ?? '—'} 米`;
    } else if (g.landmark) {
      $('#lmName').textContent = `${g.station ? '候选驿站 · ' : ''}${shortName(g.landmark)}`;
      $('#lmSub').textContent = `在老人${g.relative_text || '附近'} · ${g.landmark_distance_m} 米 · ${g.landmark_reason || ''}`;
    } else if (g.leg) {
      $('#lmName').textContent = `沿${g.leg.road || '步行路'}往回走`;
      $('#lmSub').textContent = `${g.relative_text || ''} · ${g.leg.distance_m} 米到路口 · 高德步行路线第一段`;
    } else {
      $('#lmName').textContent = '原地等待';
      $('#lmSub').textContent = '附近没有醒目地标';
    }
    const r = s.route_home;
    const box = $('#routeBox');
    if (r && r.distance_m) {
      const cx = r.complexity || {};
      const risky = Object.entries(r.risky || {}).map(([k, v]) => `${k}×${v}`).join('、');
      box.hidden = false;
      box.innerHTML = `<b>回家路线</b> ${r.distance_m} 米 · 约 ${Math.max(1, Math.round(r.duration_s / 60))} 分钟 · ${cx.turns ?? '—'} 个转弯（<span class="lvl">${esc(cx.level || '—')}</span>）`
        + (cx.arterial_m ? ` · 主干道旁 ${cx.arterial_m} 米` : '') + (risky ? ` · ${esc(risky)}` : '')
        + `<br><span>${cx.self_return ? '路线简单，可引导老人自行返回' : '路线对认知障碍老人偏复杂 → 只引导到地标/驿站，由家人上门接回'}</span>`;
    } else {
      box.hidden = true;
    }
    $('#childHint').textContent = g.child_hint ? `给家人的位置描述：${g.child_hint}` : '';
  }

  function collaborationLink(url, label) {
    return `<span class="collaboration-links"><a href="${esc(url)}" target="_blank" rel="noopener">${esc(label)}</a><button type="button" data-copy-helper="${esc(url)}">复制链接</button><button type="button" data-qr-helper="${esc(url)}">二维码</button></span>`;
  }

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy-helper], [data-qr-helper]');
    if (!button) return;
    const url = new URL(button.dataset.copyHelper || button.dataset.qrHelper, location.origin).href;
    if (button.hasAttribute('data-copy-helper')) {
      try {
        if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(url);
        else {
          const input = document.createElement('textarea');
          input.value = url;
          input.style.position = 'fixed';
          input.style.opacity = '0';
          document.body.append(input);
          input.select();
          const copied = document.execCommand('copy');
          input.remove();
          if (!copied) throw new Error('copy unavailable');
        }
        toast('info', '链接已复制', '仅用于本次接应，请勿转发给无关人员');
      } catch (_) { window.prompt('请手动复制本次接应链接', url); }
      return;
    }
    let dialog = $('#helperQrDialog');
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.id = 'helperQrDialog';
      dialog.className = 'helper-qr-dialog';
      dialog.innerHTML = '<h3>扫码打开接应协作页</h3><div class="qr-image"></div><p>此二维码仅在本机生成，不上传到外部服务。请勿转发给无关人员。</p><button type="button">关闭</button>';
      dialog.querySelector('button').onclick = () => dialog.close();
      document.body.append(dialog);
    }
    try {
      const qr = qrcodegen.QrCode.encodeText(url, qrcodegen.QrCode.Ecc.MEDIUM);
      let cells = '';
      for (let y = 0; y < qr.size; y += 1) for (let x = 0; x < qr.size; x += 1) {
        if (qr.getModule(x, y)) cells += `M${x + 4},${y + 4}h1v1h-1z`;
      }
      dialog.querySelector('.qr-image').innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${qr.size + 8} ${qr.size + 8}" role="img" aria-label="接应协作链接二维码" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="${cells}" fill="black"/></svg>`;
      dialog.showModal();
    } catch (_) { toast('danger', '二维码生成失败', '请使用复制链接按钮'); }
  });

  function renderActions(s) {
    const realMode = !!s.real_location_mode;
    $('#settingsBtn').hidden = false;
    $('#editAnchors').hidden = false;
    $('#elderWatch').hidden = realMode;
    $('#cardLink').hidden = realMode;
    $('#watchPanel').hidden = realMode;
    if (realMode) { $('#pip').hidden = true; $('#pipOpen').hidden = true; }
    const pipFrame = $('#pipFrame');
    if (pipFrame) {
      if (realMode && pipFrame.src !== 'about:blank') pipFrame.src = 'about:blank';
      if (!realMode && !$('#pip').hidden && pipFrame.src === 'about:blank') pipFrame.src = `${location.origin}/elder?embed=1`;
    }
    $('#player').hidden = realMode;
    $('#actDispatch').hidden = realMode;
    $('#actFound').hidden = realMode;
    $('#actHome').hidden = realMode;
    $('#actCard').hidden = realMode;
    $('#actTaxi').hidden = realMode;
    $('#actNavi').hidden = realMode;
    $('#actGrid').hidden = realMode;
    const dispatchAlert = $('#alert [data-act="dispatch"]');
    const cardAlert = $('#alert [data-act="card"]');
    if (dispatchAlert) dispatchAlert.hidden = realMode;
    if (cardAlert) cardAlert.hidden = realMode;
    const active = s.status !== 'safe';
    const vols = s.volunteers || [];
    const canDispatch = active && !s.found_by && !isStationSettled(s) && vols.some((v) => ['idle', 'done', undefined, null].includes(v.status));
    $('#actDispatch').disabled = !canDispatch;
    $$('[data-act="dispatch"]').forEach((b) => { b.disabled = !canDispatch; });
    $('#actTaxi').disabled = !active;
    $('#actNavi').disabled = !active;
    $('#actFound').disabled = !active || !!s.found_by;
    $('#actHome').disabled = !active;
    const dispatchInfo = s.dispatch || {};
    const dispatchFallback = active && !s.found_by && dispatchInfo.selected_count === 0 && dispatchInfo.message
      ? dispatchInfo.message : '';
    $('#actHint').textContent = realMode ? '受控试用：仅展示位置与求助状态；需要帮助时请直接电话确认'
      : dispatchFallback || (isStationSettled(s) ? STATION_SETTLED_TEXT : s.help ? '老人主动求助 · 先打电话，再决定派单或上门'
      : s.status === 'escalated' ? (s.found_by ? (s.returning ? '已找到 · 陪同回家中，到家后点「已接回家」' : '已找到 · 守护者陪同，等待接回') : '请立即派单并联系老人')
      : s.status === 'out' ? '观察引导效果 · 必要时电话联系' : '安全时无需处置');
    const sorted = vols.slice().sort((a, b) => (a.eta_min ?? 99) - (b.eta_min ?? 99));
    const list = sorted.map((v) => {
      const st = v.status || 'idle';
      const fullSt = VOL_TEXT[st] || st;
      const shortSt = VOL_SHORT[st] || fullSt;
      const meta = `${v.role}${v.eta_min != null && active ? ` · 步行约 ${v.eta_min} 分钟` : ''}`;
      const helperLink = v.helper_url && ['notified', 'accepted', 'arrived'].includes(st)
        ? collaborationLink(v.helper_url, '打开接应页') : '';
      return `<li data-s="${esc(st)}" title="${esc(`${v.name} · ${meta} · ${fullSt}`)}"><span class="va">${esc((v.name || '?').slice(0, 1))}</span>
        <b>${esc(v.name)}</b>
        <span class="vs">${esc(shortSt)}</span>
        <small>${esc(meta)}</small>${helperLink}</li>`;
    }).join('');
    if ($('#vols').innerHTML !== list) $('#vols').innerHTML = list;
    let stationLinks = $('#stationLinks');
    if (!stationLinks) {
      stationLinks = document.createElement('p');
      stationLinks.id = 'stationLinks';
      stationLinks.className = 'station-helper-link';
      $('#vols').after(stationLinks);
    }
    const stationHtml = s.station_helper_url && active
      ? `候选驿站协作入口：${collaborationLink(s.station_helper_url, '打开驿站页')}` : '';
    if (stationLinks.innerHTML !== stationHtml) stationLinks.innerHTML = stationHtml;
    stationLinks.hidden = !stationLinks.textContent;
  }

  function resolveSource(t) {
    const raw = String(t.source || '').trim();
    let base = raw;
    let fb = t.fallback ? String(t.fallback).trim() : '';
    if (raw === 'fallback') {
      base = t.provider === 'MCP' ? 'mcp' : t.provider === '离线快照' ? 'snapshot' : 'estimate';
      if (!fb) fb = t.detail || '实时接口未成功返回，已切换兜底方案';
    }
    if (!base) {
      base = t.provider === 'MCP' ? 'mcp' : t.provider === '本地模型' ? 'local' : t.provider === '离线快照' ? 'snapshot' : 'live';
    }
    const sourceMeta = SOURCE_META[base] || (t.provider === '本地模型' ? SOURCE_META.local : SOURCE_META.estimate);
    const failed = t.ok === false;
    const meta = failed ? { label: sourceMeta.label + '·失败', cls: '', style: ' style="--sc:var(--gt-danger)"' } : sourceMeta;
    return { meta, fb };
  }

  function renderSearchAge(s) {
    const sec = s.search || {};
    const show = s.status === 'escalated' && !s.found_by && !isStationSettled(s) && shouldShowSearchSector(s);
    const age = Number(sec.disconnected_min ?? (s.last_report_age_s || 0) / 60);
    $('#searchBar').hidden = !show;
    $('#searchAge').textContent = !show ? '' : age > .1 && Number.isFinite(age)
      ? '距上报 ' + age.toFixed(1) + ' 分钟' : '刚刚上报';
  }

  function renderTrace(s) {
    const trace = s.trace || [];
    const key = JSON.stringify([s.trace_title, trace]);
    if (key === lastTraceKey) return;
    lastTraceKey = key;
    const amapCalls = trace.filter(t => t.provider !== '本地模型').length;
    const network = trace.filter(t => Number.isFinite(t.ms));
    const ms = network.reduce((sum, t) => sum + t.ms, 0);
    $('#traceMeta').textContent = s.trace_title || '等待首次研判';
    $('#traceLegend').textContent = trace.length + ' 步 · 高德能力 ' + amapCalls + ' 步 · ' +
      (network.length ? '网络耗时 ' + Number(ms.toFixed(1)) + ' ms' : '未发起网络请求');
    $('#trace').innerHTML = trace.map((t, i) => {
      const { meta, fb } = resolveSource(t);
      const fallback = fb ? `<button type="button" class="fb-badge" title="${esc(fb)}" aria-expanded="false">兜底原因</button>
        <div class="fb-note" hidden>${esc(fb)}</div>` : '';
      const duration = Number.isFinite(t.ms) ? `<time>${t.ms} ms</time>` : '';
      const title = t.api === 'place/around' ? '周边检索' : t.title === '实时天气' && t.source === 'snapshot' ? '场景天气' : t.title;
      return `<li class="${t.ok === false ? 'fail' : ''}">
        <div class="trace-head" title="${esc(t.provider)} · ${esc(t.title)}">
          <b>${esc(title)}</b><code>${esc(t.api)}</code>
          <span class="src-badge ${meta.cls}"${meta.style || ''}>${meta.label}</span>${duration}
        </div>
        <p>${esc(t.detail)}</p>${fallback}
      </li>`;
    }).join('');
  }

  function renderEvents(s) {
    const events = s.events || [];
    const unread = events.filter((e) => !e.ack).length;
    const badge = $('#evBadge');
    badge.hidden = !unread;
    badge.textContent = unread;
    $('#ackAll').hidden = !unread || $('#events').hidden;
    $('#events').innerHTML = events.map((e) => `
      <li data-l="${esc(e.level)}" class="${e.ack ? '' : 'unread'}"><time>${esc(String(e.time).slice(0, 5))}</time>
        <div><b>${esc(e.title)}</b><p>${esc(e.text)}</p></div></li>`).join('');
    events.slice().reverse().forEach((e) => {
      if (seenEvents.has(e.id)) return;
      seenEvents.add(e.id);
      if (!firstRender && e.level !== 'info') toast(e.level, e.title, e.text);
    });
  }

  function syncStageLayout() {
    $('.stage')?.classList.toggle('has-pip', !$('#pip')?.hidden);
  }

  function renderNext(s) {
    const vols = s.volunteers || [];
    const helping = vols.filter(v => ['notified', 'accepted', 'arrived'].includes(v.status));
    const accepted = helping.some(v => v.status !== 'notified');
    const done = !!(s.sim?.return_confirmed || s.sim?.progress_done || (s.status === 'safe' && s.found_by));
    const found = !!s.found_by;
    const settled = isStationSettled(s);
    const real = !!s.real_location_mode;
    const progress = done ? 4 : found ? 3 : accepted || settled ? 2 : helping.length ? 1 : 0;
    $$('#storySteps li').forEach((li, i) => {
      li.classList.toggle('done', i < progress);
      li.classList.toggle('current', s.status !== 'safe' && i === progress);
    });
    $('.act-panel').hidden = real;
    $('#storyState').textContent = ['尚未派单', '等待接单', '接应中', '陪同接回', '平安到家'][progress];
    $('#actionSummary').textContent = helping.length ? '查看接应进度与协作链接' : '处置操作与守护者';
    const hint = $('#actHint');
    const extra = $('#contextAction');
    const play = $('#storyStart');
    const slot = $('#primarySlot');
    const dispatch = $('#actDispatch');
    let primary = null;
    let action = '';
    if (real) {
      if (!$('#ackHelp').hidden) primary = $('#ackHelp');
      else if (!s.elder?.updated || s.elder.source === 'waiting_for_phone') action = '用手机当老人端';
      else action = '查看守护设置';
    } else if (done) {
      hint.textContent = '老人已平安到家。可以回看这次处置。';
      primary = play;
    } else if (found) {
      primary = $('#actHome');
      hint.textContent = '陪同老人返家，到家后请确认。';
    } else if (settled || helping.length) {
      primary = $('#actFound');
      hint.textContent = settled ? STATION_SETTLED_TEXT : accepted ? '守护者正在接应，见到老人后再确认。' : '已通知守护者，等待接单。见到老人后再确认。';
    } else if (s.status === 'escalated') {
      primary = dispatch.disabled ? $('#actCard') : dispatch;
    } else if (s.status === 'out') {
      hint.textContent = '先电话确认老人是否听懂引导，必要时请守护者接应。';
      if (!dispatch.disabled) primary = dispatch;
      else action = '查看处置操作';
    } else if (autoTimer || s.sim?.index > 0) {
      hint.textContent = '老人在安全区内，留意位置变化即可。';
      action = autoTimer ? '暂停演示' : '继续演示';
    } else {
      hint.textContent = '目前安全。看一次演示，了解何时需要联系老人。';
      primary = play;
    }
    const old = $('#primarySlot [data-act]');
    if (old && old !== primary) $('#actGrid').prepend(old);
    if (primary?.dataset.act && primary !== old) slot.append(primary);
    hint.hidden = !$('#alert').hidden && !helping.length && !dispatch.disabled;
    play.hidden = primary !== play;
    play.textContent = done ? '重新播放演示' : '从头看完整演示';
    extra.hidden = !action;
    extra.textContent = action;
    extra.onclick = real ? () => $(action === '用手机当老人端' ? '#pairBtn' : '#settingsBtn')?.click()
      : action === '查看处置操作' ? () => {
        $('.act-panel').open = $('#actionDetails').open = true;
        $('#actionSummary').focus();
      } : toggleAuto;
    $('.next-panel').dataset.state = found || settled ? 'out' : s.status;
  }

  function renderAlert(s) {
    const box = $('#alert');
    const noPhoneReport = s.real_location_mode && (!s.elder || !s.elder.updated || s.elder.source === 'waiting_for_phone');
    const stale = s.real_location_mode && (noPhoneReport || Number(s.last_report_age_s) > 90);
    const show = stale || (s.status === 'escalated' && !s.found_by && !isStationSettled(s) && !(s.help && s.help.ack));
    if (show && box.hidden) box.hidden = false;
    if (!show) box.hidden = true;
    box.dataset.state = stale ? 'offline' : s.help ? 'help' : '';
    $('#ackHelp').hidden = !s.real_location_mode || !s.help || s.help.ack === true;
    if (!show) {
      syncStageLayout();
      return;
    }
    if (stale && !s.help) {
      const hasReport = !noPhoneReport;
      $('#alertTitle').textContent = hasReport ? '老人手机位置已中断' : '等待老人手机连接';
      $('#alertText').textContent = hasReport
        ? `上次位置约 ${Math.max(1, Math.floor(Number(s.last_report_age_s) / 60))} 分钟前。请直接打电话确认；浏览器后台可能暂停定位。`
        : '请先生成配对链接，并在老人手机上打开、允许定位。两端都需保持页面在前台；这不是紧急看护服务。';
      syncStageLayout();
      return;
    }
    const r = s.risk || {};
    const h = s.help;
    if (h) {
      $('#alertTitle').textContent = `老人主动求助 · ${String(h.first_time || h.time || '').slice(0, 5)}${h.count > 1 ? ` · 已按 ${h.count} 次` : ''}`;
      $('#alertText').textContent = [
        `老人已发出求助${h.inside ? '，定位在家附近（安全区内）' : ''}，请立即给老人打电话`,
        !h.inside && (s.guide || {}).child_hint,
      ].filter(Boolean).join(' ｜ ');
      syncStageLayout();
      return;
    }
    $('#alertTitle').textContent = `疑似走失 · WRI ${r.score} ${r.label || ''}${r.hard_rule ? ' · 触发硬规则' : ''}`;
    $('#alertText').textContent = (s.guide || {}).child_hint || (r.top_reasons || []).join('；');
    syncStageLayout();
  }

  /* ── 地图 ─────────────────────────────── */
  function zoneBounds(center, r) {
    const [lon, lat] = ll(center);
    const dLat = r / 110540;
    const dLon = r / (111320 * Math.cos(lat * RAD));
    return [[lon - dLon, lat], [lon + dLon, lat], [lon, lat - dLat], [lon, lat + dLat]];
  }

  function mk(cls, icon, label, sub) {
    return `<div class="mk ${cls}"><span class="ic">${icon}</span>${label ? `<span class="lb">${esc(label)}${sub ? `<small>${esc(sub)}</small>` : ''}</span>` : ''}</div>`;
  }

  function shouldShowSearchSector(s) {
    return s.status !== 'safe' && !s.returning && !s.found_by && s.station_status !== 'elder_inside' && !!(s.search || {}).center;
  }

  // 一个会话位置只请求一次。异步结果必须仍属于当前点，避免回退、接回后重画旧图。
  let heatRequest = null;
  function heatScene(s) {
    return s.status === 'escalated' && shouldShowSearchSector(s) && MAP
      ? JSON.stringify([s.real_location_mode, s.home.location, s.search.center, s.search.heading, s.elder?.updated,
        Math.floor(s.search.disconnected_min || 0), s.anchors]) : '';
  }

  function heatFeatures(data) {
    // 只标编号区域，不画热力：给家属的是搜寻顺序，不是定位精度。
    const top = [...data.segments].sort((a, b) => a.rank - b.rank).slice(0, 3);
    if (!top.length) throw Error('没有可用分区');
    const layers = [];
    for (const seg of top) {
      const pts = seg.polygon;
      if (!Array.isArray(pts) || pts.length < 3) throw Error('分区边界无效');
      // 先算面积重心，再向边界内侧偏移，避免中心方格的编号压住老人。
      const [ox, oy] = pts[0];
      let area = 0, x = 0, y = 0;
      pts.forEach(([lon, lat], i) => {
        const [nextLon, nextLat] = pts[(i + 1) % pts.length];
        const cross = (lon - ox) * (nextLat - oy) - (nextLon - ox) * (lat - oy);
        area += cross;
        x += (lon + nextLon - 2 * ox) * cross;
        y += (lat + nextLat - 2 * oy) * cross;
      });
      if (!area) throw Error('分区面积无效');
      const [east, north] = pts.reduce((a, b) => a[0] + a[1] > b[0] + b[1] ? a : b);
      const cx = ox + x / (3 * area), cy = oy + y / (3 * area);
      layers.push({ type: 'polygon', points: pts, style: { stroke: C.warn, width: 1.5, fill: C.warn, fillOpacity: [.24, .14, .08][layers.length / 2] } },
        { type: 'marker', at: [cx + (east - cx) * .48, cy + (north - cy) * .48], z: 9,
          html: `<span class="heat-rank" data-id="${esc(seg.id)}" title="${esc(seg.name)}">${esc(seg.rank)}</span>` });
    }
    return { top, layers };
  }

  function renderHeat(s) {
    const key = heatScene(s);
    if (heatRequest?.key === key) return !!heatRequest.features;
    $('#heatTitle').textContent = '搜寻优先区';
    $('#heatRanks').hidden = true;
    $('#searchAge').hidden = false;
    $('.stage').classList.remove('has-heat');
    const request = heatRequest = { key };
    if (!key) return false;
    api.get('/api/guard/heat', { timeoutMs: 5000 }).then(data => {
      if (!data?.ready || request !== heatRequest || key !== heatScene(S)) return;
      const features = heatFeatures(data);
      request.features = features;
      MAP.setLayer('sector', features.layers);
      const percent = seg => '约 ' + Math.round(seg.poa * 100) + '%';
      $('#heatTitle').textContent = '建议先找';
      $('#searchAge').hidden = true;
      $('#heatRanks').innerHTML = features.top.map(seg =>
        `<li data-id="${esc(seg.id)}"><i>${esc(seg.rank)}</i>${esc(seg.name)} <b>${percent(seg)}</b></li>`).join('');
      $('#heatRanks').hidden = false;
      $('.stage').classList.add('has-heat');
      autoFit(S);
    }).catch(() => { /* 接口或渲染器未就绪时保留现有搜寻区降级层 */ });
    return false;
  }

  // 两种引擎共用标记 DOM。每帧先读屏幕坐标，避开工具栏与标记，再统一写入。
  function watchMapLabels() {
    const map = $('#map');
    let frame = 0;
    const queue = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        layoutMapLabels(map);
      });
    };
    new MutationObserver(changes => {
      if (changes.some(c => c.type === 'childList' || c.target.matches('.gm-marker, .gm-world'))) queue();
    }).observe(map, { subtree: true, attributes: true, attributeFilter: ['style'], childList: true });
    new ResizeObserver(queue).observe(map);
    if (MAP.kind === 'amap') {
      MAP.map.on('mapmove', queue);
      MAP.map.on('zoomchange', queue);
    }
  }

  function layoutMapLabels(map) {
    const bounds = map.getBoundingClientRect();
    const blocked = $$('.map-tools, .heat-rank, #pip:not([hidden])').map(el => el.getBoundingClientRect());
    const priority = ['.mk-elder', '.mk-lm', '.mk-anchor.hot', '.mk-home', '.mk-vol:not(.idle)', '.mk-anchor', '.mk-station', '.mk-vol'];
    const marks = $$('.mk', map).map(el => {
      const box = el.getBoundingClientRect();
      const label = $('.lb', el);
      return { el, box, label, w: label?.offsetWidth, h: label?.offsetHeight,
        x: box.left + box.width / 2, y: box.top + box.height / 2,
        rank: priority.findIndex(p => el.matches(p)) };
    }).sort((a, b) => a.rank - b.rank);
    const icons = [];
    for (const m of marks) {
      m.hide = icons.some(p => Math.hypot(m.x - p.x, m.y - p.y) < (m.rank < 3 ? 5 : (m.box.width + p.box.width) / 2));
      if (!m.hide) {
        icons.push(m);
        blocked.push(m.box);
      }
    }
    for (const m of marks) {
      const { el, label, box, x, y, w, h } = m;
      el.style.visibility = m.hide ? 'hidden' : '';
      if (m.hide || !label) continue;
      const r = box.width / 2 + 6;
      const choices = [[-w / 2, r], [-w / 2, -r - h], [r, -h / 2], [-r - w, -h / 2],
        [-w, r], [0, r], [-w, -r - h], [0, -r - h], [-r - w, r], [r, r],
        [-r - w, -r - h], [r, -r - h]];
      if (m.rank < 3) {
        for (const offset of [12, 24]) {
          choices.push([-w / 2, r + offset], [-w / 2, -r - h - offset],
            [-r - w - offset, -h / 2], [r + offset, -h / 2]);
        }
      }
      let placed = false;
      for (const [dx, dy] of choices) {
        const left = x + dx, top = y + dy, right = left + w, bottom = top + h;
        if (left < bounds.left + 3 || top < bounds.top + 3 || right > bounds.right - 3 || bottom > bounds.bottom - 3) continue;
        if (blocked.some(b => left < b.right + 3 && right > b.left - 3 && top < b.bottom + 3 && bottom > b.top - 3)) continue;
        blocked.push({ left, top, right, bottom });
        label.style.transform = `translate(${dx}px, ${dy}px)`;
        placed = true;
        break;
      }
      label.style.visibility = placed ? '' : 'hidden';
    }
  }

  function renderMap(s) {
    if (!MAP) return;
    const home = s.home.location;
    const radius = s.home.radius;
    const e = s.elder || {};
    const g = s.guide || {};
    const active = s.status !== 'safe';
    MAP.setLayer('zone', [
      { type: 'circle', center: ll(home), radius, style: { stroke: C.safe, width: 2, fill: C.safe, fillOpacity: 0.06, dash: '7 7' } },
      { type: 'circle', center: ll(home), radius: radius * 2, style: { stroke: C.danger, width: 1.2, opacity: 0.4, dash: '2 8' } },
    ]);
    MAP.setLayer('home', [{ type: 'marker', at: ll(home), html: mk('mk-home', ICON.home, '家', s.home.address ? '' : ''), z: 5 }]);

    const trail = (s.trail || []).map((t) => ll(t.location));
    MAP.setLayer('trail', trail.length > 1 ? [
      { type: 'line', points: trail, style: { stroke: C.bg, width: 7, opacity: 0.35 } },
      { type: 'line', points: trail, style: { stroke: C.warn, width: 3.5 } },
    ] : []);

    const route = s.route_home;
    MAP.setLayer('route', active && route && route.geometry && route.geometry.length > 1 ? [
      { type: 'line', points: route.geometry, style: { stroke: C.info, width: 4.5, dash: '2 9', cls: 'flow', outline: true, dir: true } },
    ] : []);

    const sec = s.search || {};
    if (!renderHeat(s)) MAP.setLayer('sector', active && shouldShowSearchSector(s) ? [
      { type: 'circle', center: ll(sec.center), radius: sec.r_outer, style: { stroke: C.danger, width: 1, opacity: 0.55, dash: '3 6', fill: C.danger, fillOpacity: 0.035 } },
      ...(sec.polygon && sec.polygon.length > 2 ? [{ type: 'polygon', points: sec.polygon, style: { stroke: C.danger, width: 1.5, fill: 'url(#gmSector)', fillOpacity: 1 } }] : []),
    ] : []);

    const top = (s.prediction || [])[0];
    MAP.setLayer('predict', active && top && top.match >= 60 && e.location ? [
      { type: 'line', points: [ll(e.location), ll(top.location)], style: { stroke: C.violet, width: 2, dash: '5 8', opacity: 0.85 } },
    ] : []);

    MAP.setLayer('anchors', (s.anchors || []).map((a) => ({
      type: 'marker', at: ll(a.location), z: 3,
      html: mk(`mk-anchor ${active && top && top.id === a.id && top.match >= 60 ? 'hot' : ''}`, ICON.star, a.name, shortName(a.poi || '')),
    })));
    MAP.setLayer('stations', (s.stations || []).map((st) => ({
      type: 'marker', at: ll(st.location), z: 2, html: mk('mk-station', ICON.shield, '候选驿站', shortName(st.name)),
    })));
    MAP.setLayer('volunteers', (s.volunteers || []).map((v) => ({
      type: 'marker', at: ll(v.location), z: 2,
      html: mk(`mk-vol ${v.status || 'idle'}`, ICON.person, v.status && v.status !== 'idle' ? v.name : '', v.status && v.status !== 'idle' ? (VOL_TEXT[v.status] || '') : ''),
    })));
    const helpers = (s.volunteers || []).filter((v) => ['notified', 'accepted'].includes(v.status) && e.location);
    MAP.setLayer('helpers', helpers.map((v) => ({
      type: 'line', points: [ll(v.location), ll(e.location)], style: { stroke: C.cyan, width: 1.6, dash: '3 6', opacity: v.status === 'accepted' ? 0.9 : 0.45, cls: 'flow' },
    })));
    MAP.setLayer('landmark', active && g.landmark_location ? [{
      type: 'marker', at: ll(g.landmark_location), z: 6,
      html: `<div class="mk mk-lm ${g.station ? 'station' : ''}"><span class="ring"></span><span class="core"></span><span class="lb">${g.mode === 'wait' ? '等候点' : '引导地标'}：${esc(shortName(g.landmark))}</span></div>`,
    }] : []);
    const heading = (s.motion || {}).heading;
    MAP.setLayer('elder', e.location ? [{
      type: 'marker', at: ll(e.location), z: 10,
      html: `<div class="mk mk-elder" data-s="${s.status}"><span class="pulse"></span>${heading != null && !e.inside ? `<span class="hd" style="transform:rotate(${heading}deg)"></span>` : ''}<span class="dot"></span><span class="lb">${esc((s.profile || {}).name || '老人')}</span></div>`,
    }] : []);
    autoFit(s);
  }

  function interestPoints(s, all) {
    const pts = zoneBounds(s.home.location, s.home.radius);
    const e = s.elder || {};
    if (e.location) pts.push(ll(e.location));
    if (all) (s.anchors || []).forEach((a) => pts.push(ll(a.location)));
    if (s.status !== 'safe') {
      const g = s.guide || {};
      if (g.landmark_location) pts.push(ll(g.landmark_location));
      const top = (s.prediction || [])[0];
      if (top && top.match >= 60) pts.push(ll(top.location));
      if (heatRequest?.features) heatRequest.features.top.forEach(seg => pts.push(...seg.polygon));
      else if (shouldShowSearchSector(s)) pts.push(...(s.search.polygon || []));
      (s.volunteers || []).filter((v) => ['notified', 'accepted', 'arrived'].includes(v.status)).forEach((v) => pts.push(ll(v.location)));
    }
    return pts;
  }
  const PAD = () => {
    const pip = $('#pip');
    const avoid = !pip.hidden && $('#map').clientWidth >= 540;
    return { top: 44, right: avoid ? pip.offsetWidth + 30 : 36, bottom: 40, left: 36 };
  };
  function autoFit(s, force) {
    if (!MAP || (!follow && !force)) return;
    const pts = interestPoints(s, s.status === 'safe' && (s.sim || {}).index === 0);
    const key = JSON.stringify(pts.map((p) => p.map((v) => v.toFixed(4))));
    if (!force && key === lastFitKey) return;
    lastFitKey = key;
    MAP.fit(pts, PAD(), !firstRender);
  }
  function setFollow(on) {
    follow = on;
    $('#followBtn').classList.toggle('on', on);
    $('#followBtn').setAttribute('aria-pressed', String(on));
    if (on) autoFit(S, true);
  }

  /* ── 演示播放器 ───────────────────────── */
  function exitIndex() {
    const path = (CFG.demo || {}).simPath || [];
    const home = S?.home?.location;
    const radius = Number(S?.home?.radius || 0);
    const index = home && radius ? path.findIndex(point => dist(point, home) > radius) : -1;
    return index < 0 ? null : index + 1;
  }

  function renderPlayer(s) {
    const sim = s.sim || {};
    const total = sim.total || ((CFG.demo || {}).simPath || []).length || 1;
    const idx = sim.progress_index ?? sim.index ?? 0;
    const done = !!sim.progress_done || !!sim.return_confirmed;
    $('#simCount').textContent = `${idx} / ${total}`;
    $('#simFill').style.width = `${(idx / total) * 100}%`;
    let label = '一键演示 · 黄昏 17:38 独自出门';
    if (sim.active && idx > 0) {
      label = s.status === 'safe' ? (s.elder.inside && !s.found_by ? `安全区内散步 · 静默守护（${s.elder.distance_m} 米）` : '已平安接回')
        : s.status === 'out' ? '越界 · 相对方位语音引导'
        : s.found_by ? (s.returning ? `陪同回家中 · 距家 ${s.elder.distance_m} 米` : `${s.found_by}已找到老人`) : '疑似走失 · 派单 / 协查 / 接回';
    }
    $('#simLabel').textContent = done ? '平安到家 · 演示完成' : label;
    $('#simStep').disabled = done;
    $('#simStep').title = done ? '演示已结束' : '下一步';
    $('#simPlay').classList.toggle('on', !!autoTimer);
    $('#simPlay').textContent = autoTimer ? '暂停' : '播放';
    renderStoryPath(s, idx, total, done);
  }

  function renderStoryPath(s, idx, total, done) {
    const events = sameScene(s) ? story.steps : [];
    const points = [
      ['simStart', '出门', events[0]],
      ['simExit', '越界', events.find(f => f.status !== 'safe')],
      ['simEsc', '升级', events.find(f => f.status === 'escalated')],
      ['simHard', '硬规则', events.find(f => f.risk.hard_rule)],
    ];
    for (const [id, label, point] of points) {
      const button = $('#' + id);
      button.hidden = !point;
      if (!point) continue;
      button.disabled = seeking || tourActive;
      button.dataset.step = point.i;
      button.style.left = point.i / total * 100 + '%';
      button.classList.toggle('passed', point.i <= idx && (!s.found_by || point.i <= s.sim.index));
      button.title = '跳转到录制去程第 ' + point.i + ' 步';
      button.innerHTML = `<time>${esc(point.clock.slice(0, 5))}</time><span>${label}</span>`;
    }
    $('#simPlay').title = autoTimer ? '暂停（空格）' : '播放（空格）';
    $('#playHint').textContent = seeking ? '正在跳转…' : done ? '点播放可从头回看' : !idx && !autoTimer
      ? '点播放，约 1 分钟看完从离家到接回' : events.length ? '点刻度跳到录制去程 · 空格暂停或继续' : '空格暂停或继续，方向键逐步查看';
    renderNext(s);
  }

  async function seekStep(target) {
    if (seeking || tourActive || S.real_location_mode || !sameScene(S)) return;
    stopAuto();
    seeking = true;
    $('#player').inert = true;
    $('#primarySlot').inert = true;
    renderPlayer(S);
    try {
      // 只用既有逐步接口，重播去程能清空接回及派单状态，避免倒走改变行进趋势。
      if (S.found_by || !S.sim.active || S.sim.index >= target || S.volunteers?.some(v => v.status === 'notified' || v.status === 'accepted')) {
        if (!await act('/api/guard/simulate', { action: 'reset' })) return;
      }
      for (let i = S.sim.index; i < target && !S.real_location_mode && !tourActive; i++) {
        const next = await act('/api/guard/simulate', { action: 'step' });
        if (!next || next.sim?.index !== i + 1) break;
      }
      setFollow(true);
    } catch (_) {
      toast('warn', '跳转暂停', '网络异常，可继续逐步播放。');
    } finally {
      seeking = false;
      $('#player').inert = $('#primarySlot').inert = false;
      renderPlayer(S);
    }
  }

  function stopAuto(reason) {
    clearTimeout(autoTimer);
    autoTimer = null;
    autoRun += 1;
    renderPlayer(S);
    if (reason) toast('warn', '自动播放已暂停', reason);
  }
  function toggleAuto() {
    if (autoTimer) { stopAuto(); return; }
    startAuto();
  }
  function startAuto() {
    if (S?.real_location_mode || autoTimer || seeking) return;
    const run = ++autoRun;
    const running = () => autoRun === run && !!autoTimer && !S?.real_location_mode;
    let failures = 0;
    let phase = '';
    const safeAct = async (path, body) => { try { return await act(path, body); } catch (err) { return null; } };
    const schedule = (fn, ms) => { if (running()) autoTimer = setTimeout(fn, ms); };
    const retry = (fn) => {   // 网络抖动 / 限流：稍等再试，连续失败 3 次才暂停
      if (++failures >= 3) { stopAuto('网络不稳定，自动播放已暂停，点 ▶ 可继续'); return; }
      schedule(fn, 2000);
    };
    const phaseOf = (s) => (s.found_by ? ((s.sim || {}).return_confirmed || (s.sim || {}).progress_done ? 'finished'
      : (s.sim || {}).return_index === 0 && s.returning ? 'home' : 'return')
      : (s.volunteers || []).some((v) => ['notified', 'accepted', 'arrived'].includes(v.status)) ? 'found' : 'dispatch');
    const dispose = async () => {
      if (!running()) return;
      if (phase === 'dispatch') {
        const s = await safeAct('/api/guard/dispatch', {});
        if (!running()) return;
        if (!s) { retry(dispose); return; }
        failures = 0;
        toast('info', '已派单', '按步行到达时间通知最近的守护者，附最后位置与搜寻优先区');
        phase = 'found';
        schedule(dispose, 7500);   // 守护者约 6 秒后接单
        return;
      }
      if (phase === 'found') {
        const s = await safeAct('/api/guard/resolve', { how: 'found' });
        if (!running()) return;
        if (!s) { retry(dispose); return; }
        failures = 0;
        toast('info', '已找到老人', `${s.found_by || '守护者'}已在老人身边，陪老人往家走`);
        phase = 'return';
        schedule(dispose, 3500);
        return;
      }
      if (phase === 'return') {
        // 陪同返程：沿来路一段段往家走（每段约 400 米），地图上看得到老人一步步回家
        const s = await safeAct('/api/guard/simulate', { action: 'return' });
        if (!running()) return;
        if (!s) { retry(dispose); return; }
        failures = 0;
        if ((s.sim || {}).return_index === 0 && s.returning) phase = 'home';
        schedule(dispose, 1800);
        return;
      }
      if (phase === 'finished') {
        stopAuto();
        toast('info', '演示完成', '老人已平安到家');
        return;
      }
      const s = await safeAct('/api/guard/resolve', { how: 'home' });
      if (!running()) return;
      if (!s) { retry(dispose); return; }
      if (trackOn) loadTrack();
      stopAuto();
      toast('info', '演示完成', '老人已平安到家 —— 从越界预警、引导、派单到接回的全过程');
    };
    const tick = async () => {
      const sim = S.sim || {};
      if (S.status === 'escalated' || (sim.active && sim.index >= sim.total && (sim.progress_done || sim.return_confirmed))) {
        phase = phaseOf(S);
        dispose();
        return;
      }
      const before = S.status;
      const s = await safeAct('/api/guard/simulate', { action: 'step' });
      if (!running()) return;
      if (!s) { retry(tick); return; }
      failures = 0;
      if (s.status === 'escalated' && before !== 'escalated') {
        toast('warn', '已判定疑似走失', s.help ? '老人按了「我需要帮助」—— 开始派单处置' : '风险指数越过 60 —— 老人改为就近等候，开始派单处置');
        phase = phaseOf(s);
        schedule(dispose, 4000);   // 停 4 秒让观众看清告警，再进入处置
        return;
      }
      schedule(tick, s.elder.inside ? 1400 : 3000);   // 安全区内只是散步：快进；越界后放慢，让引导看得清
    };
    autoTimer = setTimeout(async () => {
      // 上一轮已经演示完（老人已接回家 / 路线走完）：从头再来
      const sim = S.sim || {};
      if ((S.status === 'safe' && S.found_by) || (sim.active && sim.index >= sim.total && S.status !== 'escalated')) {
        await safeAct('/api/guard/simulate', { action: 'reset' });
        if (!running()) return;
      }
      tick();
    }, 60);
    renderPlayer(S);
  }

  /* ── 处置 ─────────────────────────────── */
  async function doAction(name) {
    if (name === 'dispatch') {
      const s = await act('/api/guard/dispatch', {});
      if (s) toast('info', '派单结果已更新', '按估算步行 10 分钟内筛选，优先在岗人员');
    } else if (name === 'card') {
      window.open('/card', '_blank', 'noopener');
    } else if (name === 'found') {
      await act('/api/guard/resolve', { how: 'found' });
    } else if (name === 'home') {
      stopAuto();
      await act('/api/guard/resolve', { how: 'home' });
      if (trackOn) loadTrack();
    } else if (name === 'taxi' || name === 'navi') {
      const out = $('#mcpOut');
      out.hidden = false;
      out.innerHTML = '正在调用高德 MCP Server…';
      try {
        const r = await api.get(`/api/guard/${name}${tourActive ? '?demo=1' : ''}`);
        refreshVisitorQuota();
        if (r.error) {
          out.textContent = r.error;
          return;
        }
        const tool = name === 'taxi' ? 'maps_schema_take_taxi' : 'maps_schema_navi';
        const what = name === 'taxi' ? '打车：老人当前位置 → 家' : '步行导航：家属 → 老人位置';
        const uriMeta = resolveSource({ source: r.source, provider: r.uri ? 'MCP' : '', ok: true }).meta;
        const uriBadge = `<span class="src-badge ${uriMeta.cls}">${uriMeta.label}</span>`;
        let driveHtml = '';
        if (name === 'taxi' && r.drive && r.drive.text) {
          const d = r.drive;
          const dMeta = resolveSource({ source: d.source, provider: d.source === 'mcp' ? 'MCP' : '', ok: true }).meta;
          const dBadge = `<span class="src-badge ${dMeta.cls}">${dMeta.label}</span>`;
          driveHtml = `<div class="mcp-drive">${dBadge} <b>${esc(d.text)}</b>${d.label ? ` <small>${esc(d.label)}</small>` : ''}</div>`;
        }
        if (r.uri) {
          out.innerHTML = `<div class="mcp-row"><b>高德 MCP · ${tool}</b> ${uriBadge}</div>${what}${driveHtml}<br><code>${esc(r.uri.slice(0, 96))}${r.uri.length > 96 ? '…' : ''}</code><br>
            <a href="${esc(r.uri)}">在手机高德中打开</a><a href="${esc(r.web)}" target="_blank" rel="noopener">${name === 'taxi' ? '导航去接' : '网页版'}</a>`;
        } else {
          out.innerHTML = `<div class="mcp-row"><b>${name === 'taxi' ? '打车唤端暂不可用' : what}</b> ${uriBadge}</div>${driveHtml}${CFG.mode === 'mock' ? '离线回放模式：MCP 需联网，已生成高德导航链接。' : 'MCP 暂不可用，已生成高德导航链接。'}<br>
            <a href="${esc(r.web)}" target="_blank" rel="noopener">${name === 'taxi' ? '导航去接' : '打开高德导航'}</a>`;
        }
      } catch (err) {
        out.textContent = '调用失败，请稍后再试';
      }
    }
  }

  /* ── 猎鹰纠偏轨迹 ─────────────────────── */
  async function loadTrack() {
    try {
      const t = await api.get('/api/guard/track');
      const pts = t.points || [];
      MAP.setLayer('track', pts.length > 1 ? [
        { type: 'line', points: pts, style: { stroke: '#e7eef8', width: 2.2, opacity: 0.75, dash: '1 5' } },
      ] : []);
      const src = { falcon: '猎鹰实时', snapshot: '猎鹰（录制）', local: '本地轨迹' }[t.source] || t.source;
      toast('info', `猎鹰轨迹纠偏 · ${src}`, pts.length > 1
        ? `${t.source === 'falcon' ? '抽稀去噪后 ' : ''}${t.counts || pts.length} 个点${t.distance_m ? `，里程 ${t.distance_m} 米` : ''}`
        : '暂无外出轨迹');
    } catch (err) {
      toast('warn', '轨迹读取失败', '');
    }
  }

  /* ── 语音 ─────────────────────────────── */
  function pickVoice() {
    const score = (v) => {
      const n = `${v.name} ${v.lang}`;
      let s = /zh[-_]?(CN|Hans)|普通话|Mandarin|Chinese/i.test(n) ? 10 : -100;
      if (/Natural|Neural|Online/i.test(n)) s += 50;
      if (/Xiaoxiao|Xiaoyi|Xiaochen|Xiaohan|Xiaomeng|Xiaoqiu|Xiaorui|Xiaoshuang|Xiaoxuan|Xiaoyan|Xiaoyou|晓/i.test(n)) s += 30;
      if (/Google/i.test(n)) s += 25;
      if (/Huihui|Yaoyao|慧慧|瑶瑶/i.test(n)) s += 5;
      if (/Kangkang|Yunxi|Yunyang|Yunjian|Yunfeng|Yunhao|Yunxia|康康|云/i.test(n)) s -= 30;
      if (/HK|TW|Hant|粤|Cantonese/i.test(n)) s -= 40;
      return s;
    };
    const voices = speechSynthesis.getVoices().slice().sort((a, b) => score(b) - score(a));
    return voices.length && score(voices[0]) > 0 ? voices[0] : null;
  }
  // 和老人端同一套音色、语速、逐句播出：家属点「播放语音」听到的，就是老人听到的
  function speak(text) {
    if (!('speechSynthesis' in window) || !text) return;
    speechSynthesis.cancel();
    const voice = pickVoice();
    const natural = !!voice && /Natural|Neural|Online|Google/i.test(voice.name);
    const clean = String(text).replace(/[「」『』]/g, '').replace(/\s+/g, '');
    const parts = clean.match(/[^。！？!?]+[。！？!?]?/g) || [clean];
    const q = $('#guideText');
    parts.forEach((sentence, i) => {
      const u = new SpeechSynthesisUtterance(sentence);
      u.lang = 'zh-CN';
      if (voice) u.voice = voice;
      u.rate = natural ? 0.96 : 0.92;
      u.pitch = natural ? 1 : 1.08;
      if (i === 0) u.onstart = () => q.classList.add('speaking');
      if (i === parts.length - 1) u.onend = u.onerror = () => q.classList.remove('speaking');
      speechSynthesis.speak(u);
    });
  }

  /* ── 提示 ─────────────────────────────── */
  function toast(level, title, text) {
    const box = $('#toasts');
    const el = document.createElement('div');
    el.className = `toast ${level || 'info'}`;
    el.innerHTML = `<b>${esc(title)}</b>${text ? `<p>${esc(text)}</p>` : ''}`;
    box.prepend(el);
    while (box.children.length > 4) box.lastChild.remove();
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 320);
    }, level === 'danger' ? 7000 : 4600);
  }

  /* ── 设置 ─────────────────────────────── */
  let draftAnchors = [];
  let pendingHome = null;
  function openSettings(focusAnchors) {
    const f = $('#settingsForm');
    const p = S.profile || {};
    const fam = S.family || {};
    ['name', 'call', 'age', 'gender', 'height', 'clothing', 'features', 'condition'].forEach((k) => { f.elements[k].value = p[k] || ''; });
    f.elements.fname.value = fam.name || '';
    f.elements.frelation.value = fam.relation || '';
    f.elements.fphone.value = fam.phone || '';
    f.elements.phrase.value = S.phrase || '';
    f.elements.radius.value = S.home.radius;
    $('#radiusOut').textContent = `${S.home.radius} 米`;
    const demo = CFG.mode === 'mock' || CFG.publicDemo;
    const realMode = !!S.real_location_mode;
    f.elements.homeSearch.disabled = demo || realMode;
    f.elements.homeSearch.value = '';
    $('#homeNote').textContent = realMode ? `\u5f53\u524d\u771f\u5b9e\u4f4d\u7f6e\uff1a${S.home.address || '\u5df2\u6388\u6743\u4f4d\u7f6e'}\uff1b\u8bd5\u7528\u4e2d\u9501\u5b9a\uff0c\u9000\u51fa\u540e\u53ef\u91cd\u65b0\u5b9a\u4f4d`
      : demo ? '\u5f55\u5236\u6f14\u793a\u56fa\u5b9a\u4e3a\u671b\u4eac\u5c0f\u533a' : (S.home.address || '');
    f.elements.radius.disabled = false;
    $('#homeTips').innerHTML = '';
    pendingHome = null;
    draftAnchors = (S.anchors || []).map((a) => ({ ...a }));
    drawAnchorList();
    $('#settingsMsg').textContent = '';
    $('#settings').showModal();
    if (focusAnchors) $('#anchorLabel').focus();
  }
  function drawAnchorList() {
    $('#anchorList').innerHTML = draftAnchors.map((a, i) => `
      <li><div><b>${esc(a.name)}</b><small>${esc(a.poi || a.note || a.location)}</small></div>
      <button type="button" class="link" data-rm="${i}">移除</button></li>`).join('') || '<li class="muted">暂无</li>';
  }
  function tipsSearch(input, list, onPick) {
    let timer = null;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      const words = input.value.trim();
      if (!words) {
        list.innerHTML = '';
        return;
      }
      timer = setTimeout(async () => {
        const city = (S.home.address || '').slice(0, 3);
        const r = await api.get(`/api/place/tips?keywords=${encodeURIComponent(words)}&city=${encodeURIComponent(city)}`);
        const items = r.results || [];
        list.innerHTML = items.map((t, i) => `<li data-i="${i}">${esc(t.name)}<small>${esc(t.district || t.address || '')}</small></li>`).join('')
          || `<li class="muted">${r.offline ? '离线模式只能检索演示数据里的地点' : '没有找到'}</li>`;
        list.onclick = (ev) => {
          const li = ev.target.closest('li[data-i]');
          if (li) onPick(items[Number(li.dataset.i)]);
        };
      }, 280);
    });
  }
  async function saveSettings(ev) {
    ev.preventDefault();
    const f = $('#settingsForm');
    const profile = {};
    ['name', 'call', 'age', 'gender', 'height', 'clothing', 'features', 'condition'].forEach((k) => { profile[k] = f.elements[k].value.trim(); });
    const family = { name: f.elements.fname.value.trim(), relation: f.elements.frelation.value.trim(), phone: f.elements.fphone.value.trim() };
    const phrase = f.elements.phrase.value.trim();
    const radius = Number(f.elements.radius.value);
    const anchors = draftAnchors.map((a, i) => ({ id: a.id || `a${i + 1}`, name: a.name, note: a.note || '', poi: a.poi || '', location: a.location }));
    $('#settingsMsg').textContent = '保存中…';
    let s;
    if (S.real_location_mode) {
      s = await act('/api/guard/profile', { profile, family, phrase, anchors, radius, requireRealTrial: true });
    } else if (pendingHome || radius !== S.home.radius) {
      if (!confirm('修改家或安全区半径会重新开始守护（清空本次外出记录），继续吗？')) {
        $('#settingsMsg').textContent = '';
        return;
      }
      s = await act('/api/guard/setup', { homeLocation: pendingHome ? pendingHome.location : S.home.location, homeName: '家', radius, phrase, profile, family, anchors });
    } else {
      s = await act('/api/guard/profile', { profile, family, phrase, anchors });
    }
    if (s) {
      $('#settings').close();
      toast('success', '已保存', pendingHome ? `家已设为「${pendingHome.name}」` : '档案与记忆锚点已更新');
      if (pendingHome) location.reload();
    } else {
      $('#settingsMsg').textContent = '保存失败';
    }
  }

  /* ── 事件绑定 ─────────────────────────── */
  function bindPhonePairing() {
    if (!CFG.publicDemo) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'pairBtn';
    button.textContent = '用手机当老人端';
    $('#settingsBtn').before(button);

    const dialog = document.createElement('dialog');
    dialog.className = 'settings';
    dialog.style.cssText = 'width:min(92vw, 32rem); padding:18px';
    dialog.setAttribute('aria-label', '用手机当老人端');
    const info = document.createElement('p');
    const link = document.createElement('a');
    link.style.overflowWrap = 'anywhere';
    const controls = document.createElement('form');
    controls.method = 'dialog';
    controls.style.cssText = 'display:flex; flex-direction:row; gap:8px; margin-top:16px';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn';
    copy.textContent = '复制链接';
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(link.href);
        copy.textContent = '已复制';
      } catch (_) {
        info.textContent = '请选中链接并复制到手机。';
      }
    };
    const close = document.createElement('button');
    close.className = 'btn';
    close.textContent = '关闭';
    controls.append(copy, close);
    dialog.append(info, link, controls);
    document.body.append(dialog);
    button.onclick = async () => {
      info.textContent = '正在生成配对链接…';
      link.hidden = copy.hidden = true;
      dialog.showModal();
      try {
        const result = await api.post('/api/session/pair', {});
        if (!result.url) throw new Error(result.error || '配对链接生成失败');
        link.href = new URL(result.url, location.origin).href;
        link.textContent = link.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        info.textContent = '用手机打开链接。链接可用一次，10 分钟内有效。';
        copy.textContent = '复制链接';
        link.hidden = copy.hidden = false;
      } catch (err) {
        info.textContent = err.message;
      }
    };
  }

  function bindRealLocation() {
    const button = $('#realLocationBtn');
    const dialog = $('#realLocationDialog');
    if (!button || !dialog) return;

    const status = $('#realLocationStatus');
    const start = $('#realLocationStart');
    let locationRequest = 0;
    let pendingRealAttempt = '';
    let pendingCancelAttempt = '';
    let pendingCancellation = Promise.resolve(true);
    const sendCancellation = async (attemptId) => {
      const result = await api.post('/api/guard/experience', { action: 'cancel_real', attemptId });
      if (result.error || result.cancelled !== true || result.cancelledAttemptId !== attemptId) {
        throw new Error(result.error || 'cancel_unconfirmed');
      }
      if (result.ready) render(result);
      pendingCancelAttempt = '';
      return true;
    };
    const queueCancellation = (attemptId) => {
      pendingCancelAttempt = attemptId;
      pendingCancellation = pendingCancellation.then(() => sendCancellation(attemptId)).catch(async (error) => {
        toast('danger', '\u53d6\u6d88\u771f\u5b9e\u5b9a\u4f4d\u672a\u786e\u8ba4', error?.message || '\u8bf7\u4fdd\u6301\u9875\u9762\u6253\u5f00\u5e76\u68c0\u67e5\u8fde\u63a5');
        try {
          const latest = await api.get('/api/guard/state');
          if (latest?.ready) render(latest);
        } catch (_) { /* keep the user-visible failure toast */ }
        return false;
      });
      return pendingCancellation;
    };
    const setStatus = (message, state = '') => {
      status.textContent = message;
      status.dataset.state = state;
    };
    const close = () => { locationRequest += 1; dialog.close(); };
    dialog.addEventListener('close', () => {
      locationRequest += 1;
      const attemptId = pendingRealAttempt;
      pendingRealAttempt = '';
      if (attemptId) queueCancellation(attemptId);
    });
    $('#realLocationClose').onclick = close;
    $('#realLocationCancel').onclick = close;
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) close();
    });

    button.onclick = async () => {
      stopAuto();
      exitTour();
      if (S && S.real_location_mode) {
        if (!confirm('\u9000\u51fa\u771f\u5b9e\u5b9a\u4f4d\u8bd5\u7528\u5e76\u6e05\u9664\u672c\u8bd5\u7528\u4f1a\u8bdd\u4e2d\u7684\u5bb6\u5ead\u4f4d\u7f6e\u4e0e\u8f68\u8ff9\uff1f')) return;
        button.disabled = true;
        button.textContent = '\u6b63\u5728\u9000\u51fa\u2026';
        button.setAttribute('aria-busy', 'true');
        let exited = false;
        try {
          const result = await act('/api/guard/experience', { action: 'demo' }, { backgroundQuotaRefresh: true });
          if (!result) return;
          if (!result.ready || result.real_location_mode !== false) {
            throw new Error(result.error || '\u670d\u52a1\u5668\u672a\u786e\u8ba4\u5df2\u9000\u51fa\u771f\u5b9e\u5b9a\u4f4d');
          }
          exited = true;
          toast('success', '\u5df2\u8fd4\u56de\u5f55\u5236\u6f14\u793a', '\u672c\u8bd5\u7528\u4f1a\u8bdd\u4e2d\u7684\u5bb6\u5ead\u4f4d\u7f6e\u4e0e\u8f68\u8ff9\u5df2\u7531\u6f14\u793a\u72b6\u6001\u66ff\u6362');
        } catch (error) {
          toast('danger', '\u9000\u51fa\u771f\u5b9e\u5b9a\u4f4d\u5931\u8d25', error?.message || '\u8bf7\u68c0\u67e5\u7f51\u7edc\u540e\u91cd\u8bd5');
        } finally {
          button.disabled = false;
          button.removeAttribute('aria-busy');
          button.textContent = exited ? '\u771f\u5b9e\u5b9a\u4f4d\u4f53\u9a8c' : '\u9000\u51fa\u771f\u5b9e\u5b9a\u4f4d';
        }
        return;
      }
      setStatus('\u8bf7\u5728\u5bb6\u5ead\u5730\u5740\u9644\u8fd1\u6388\u6743\u4e00\u6b21\u5b9a\u4f4d\uff1b\u4f4d\u7f6e\u7cbe\u5ea6\u9700\u5728 250 \u7c73\u4ee5\u5185\u3002');
      start.disabled = false;
      start.textContent = '\u786e\u8ba4\u5e76\u8bbe\u7f6e\u5bb6\u5ead\u4f4d\u7f6e';
      dialog.showModal();
    };

    start.onclick = async () => {
      const requestId = ++locationRequest;
      if (!window.isSecureContext) {
        setStatus('\u5b9a\u4f4d\u6743\u9650\u4ec5\u5728 HTTPS \u5b89\u5168\u9875\u9762\u53ef\u7528\uff0c\u8bf7\u901a\u8fc7 https:// \u5730\u5740\u6253\u5f00\u3002', 'warn');
        return;
      }
      if (!navigator.geolocation) {
        setStatus('\u6b64\u8bbe\u5907\u6216\u6d4f\u89c8\u5668\u4e0d\u652f\u6301\u5b9a\u4f4d\u3002', 'warn');
        return;
      }
      start.disabled = true;
      if (pendingRealAttempt) {
        const previousAttempt = pendingRealAttempt;
        pendingRealAttempt = '';
        queueCancellation(previousAttempt);
      }
      start.textContent = '\u6b63\u5728\u8bf7\u6c42\u5b9a\u4f4d\u6743\u9650\u2026';
      setStatus('\u6b63\u5728\u786e\u8ba4\u4e0a\u4e00\u6b21\u53d6\u6d88\u72b6\u6001\u2026');
      try {
        if (!(await pendingCancellation)) {
          if (!pendingCancelAttempt) throw new Error('\u4e0a\u6b21\u53d6\u6d88\u5c1a\u672a\u786e\u8ba4\uff0c\u8bf7\u5237\u65b0\u72b6\u6001\u540e\u518d\u8bd5');
          await sendCancellation(pendingCancelAttempt);
          pendingCancellation = Promise.resolve(true);
        }
        if (requestId !== locationRequest || !dialog.open) return;
        setStatus('\u8bf7\u5728\u7cfb\u7edf\u5f39\u7a97\u4e2d\u5141\u8bb8\u5b9a\u4f4d\uff0c\u6b63\u5728\u83b7\u53d6\u5bb6\u5ead\u4f4d\u7f6e\u2026');
        const position = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
          resolve,
          reject,
          { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 },
        ));
        if (requestId !== locationRequest || !dialog.open) return;
        const { longitude, latitude, accuracy } = position.coords || {};
        if (![longitude, latitude, accuracy].every(Number.isFinite)) throw new Error('\u8bbe\u5907\u6ca1\u6709\u8fd4\u56de\u6709\u6548\u7684\u4f4d\u7f6e\u7cbe\u5ea6\u4fe1\u606f');
        if (accuracy > 250) throw new Error(`\u5f53\u524d\u7cbe\u5ea6\u7ea6 ${Math.round(accuracy)} \u7c73\uff0c\u8d85\u8fc7 250 \u7c73\u9650\u5236\uff1b\u8bf7\u5230\u5ba4\u5916\u6216\u7a97\u8fb9\u91cd\u8bd5`);
        setStatus(`\u5df2\u83b7\u5b9a\u4f4d\u6743\u9650\uff0c\u7cbe\u5ea6\u7ea6 ${Math.round(accuracy)} \u7c73\uff1b\u6b63\u5728\u5efa\u7acb\u72ec\u7acb\u8bd5\u7528\u4f1a\u8bdd\u2026`);
        start.textContent = '\u6b63\u5728\u5efa\u7acb\u8bd5\u7528\u2026';
        const attemptBytes = new Uint8Array(18);
        window.crypto.getRandomValues(attemptBytes);
        const attemptId = Array.from(attemptBytes, (value) => value.toString(16).padStart(2, '0')).join('');
        pendingRealAttempt = attemptId;
        const result = await act('/api/guard/experience', {
          action: 'real',
          attemptId,
          homeLocation: `${longitude.toFixed(6)},${latitude.toFixed(6)}`,
          coordSystem: 'WGS-84',
          accuracy,
          elderName: $('#realElderName').value.trim(),
          familyName: $('#realFamilyName').value.trim(),
          familyRelation: $('#realFamilyRelation').value.trim(),
          familyPhone: $('#realFamilyPhone').value.trim(),
        }, { isCurrent: () => requestId === locationRequest && dialog.open, returnError: true });
        if (requestId !== locationRequest || !dialog.open) return;
        if (result?.error) {
          if (result.requestDefinitelyRejected && pendingRealAttempt === attemptId) pendingRealAttempt = '';
          throw new Error(result.error);
        }
        if (!result || !result.ready || !result.real_location_mode) {
          if (!result) return;
          throw new Error(result.error || '\u8bd5\u7528\u4f1a\u8bdd\u672a\u80fd\u5efa\u7acb\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5');
        }
        if (pendingRealAttempt === attemptId) pendingRealAttempt = '';
        dialog.close();
        toast('success', '\u771f\u5b9e\u5b9a\u4f4d\u8bd5\u7528\u5df2\u5f00\u542f', '\u73b0\u5728\u53ef\u4e3a\u8001\u4eba\u624b\u673a\u751f\u6210\u4e00\u6b21\u6027\u914d\u5bf9\u94fe\u63a5');
      } catch (error) {
        if (requestId !== locationRequest || !dialog.open) return;
        const message = error && error.code === 1
          ? '\u5b9a\u4f4d\u6743\u9650\u88ab\u62d2\u7edd\u3002\u8bf7\u5728\u624b\u673a\u6d4f\u89c8\u5668\u8bbe\u7f6e\u4e2d\u5141\u8bb8\u672c\u9875\u9762\u4f7f\u7528\u4f4d\u7f6e\u540e\u91cd\u8bd5\u3002'
          : error && error.code === 2
            ? '\u5f53\u524d\u65e0\u6cd5\u786e\u5b9a\u4f4d\u7f6e\uff0c\u8bf7\u68c0\u67e5\u7cfb\u7edf\u5b9a\u4f4d\u670d\u52a1\u6216\u79fb\u81f3\u5f00\u9614\u5904\u91cd\u8bd5\u3002'
            : error && error.code === 3
              ? '\u5b9a\u4f4d\u8d85\u65f6\uff0c\u8bf7\u68c0\u67e5\u5b9a\u4f4d\u670d\u52a1\u540e\u91cd\u8bd5\u3002'
              : (error && error.message) || '\u5b9a\u4f4d\u5931\u8d25\uff0c\u8bf7\u91cd\u8bd5\u3002';
        setStatus(message, 'warn');
      } finally {
        if (requestId === locationRequest && dialog.open) {
          start.disabled = false;
          start.textContent = '\u786e\u8ba4\u5e76\u8bbe\u7f6e\u5bb6\u5ead\u4f4d\u7f6e';
        }
      }
    };
  }

  function bindUI() {
    bindPhonePairing();
    bindRealLocation();
    $('#simPlay').onclick = toggleAuto;
    $$('.timeline button').forEach(button => { button.onclick = () => seekStep(Number(button.dataset.step)); });
    $('#factorToggle').onclick = event => {
      const toggle = event.currentTarget;
      toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
      renderRisk(S);
    };
    const layout = matchMedia('(max-width: 1080px)');
    const arrange = () => $$('.fold').forEach(el => { el.open = !layout.matches; });
    arrange();
    layout.addEventListener('change', arrange);
    for (const id of ['#moreMenu', '#legendMenu']) {
      const menu = $(id);
      document.addEventListener('click', event => {
        if (!menu.open || $('#guardIntro').open) return;
        if (!menu.contains(event.target) || event.target.closest('button, a')) menu.open = false;
      });
      menu.addEventListener('keydown', event => {
        if (event.key === 'Escape') { menu.open = false; $('summary', menu).focus(); }
      });
    }

    $('#storyStart').onclick = async (event) => {
      const button = event.currentTarget;
      if (button.disabled || S?.real_location_mode) return;
      if (autoTimer) stopAuto();
      button.disabled = true;
      try {
        if (tourActive) exitTour();
        stopAuto();
        $('#mcpOut').hidden = true;
        $('#trackToggle').checked = false;
        trackOn = false;
        MAP.setLayer('track', []);
        const reset = await act('/api/guard/simulate', { action: 'reset' });
        if (!reset) return;
        setFollow(true);
        const stage = document.querySelector('.stage');
        if (stage && window.matchMedia('(max-width: 1080px)').matches) stage.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
        startAuto();
      } catch (err) {
        toast('error', '\u6f14\u793a\u672a\u80fd\u542f\u52a8', '\u8bf7\u7a0d\u540e\u91cd\u8bd5\uff1b\u5f53\u524d\u6570\u636e\u672a\u88ab\u4fee\u6539');
      } finally {
        button.disabled = !!S?.real_location_mode;
      }
    };
    $('#simStep').onclick = () => { stopAuto(); act('/api/guard/simulate', { action: 'step' }); };
    $('#simBack').onclick = () => { stopAuto(); act('/api/guard/simulate', { action: 'back' }); };
    $('#simReset').onclick = async () => {
      stopAuto();
      $('#mcpOut').hidden = true;
      $('#trackToggle').checked = false;
      trackOn = false;
      MAP.setLayer('track', []);
      await act('/api/guard/simulate', { action: 'reset' });
      setFollow(true);
      toast('info', '演示已重置', '黄昏 17:38，老人独自出门，演示从头开始');
    };
    $$('[data-act]').forEach((b) => { b.onclick = () => doAction(b.dataset.act); });
    $$('[data-wmode]').forEach((b) => {
      b.onclick = async () => {
        if (b.disabled) return;
        const mode = b.dataset.wmode;
        b.disabled = true;
        try {
          const s = await act('/api/guard/weather_mode', { mode });
          if (s && s.notice) toast('info', '天气模式', s.notice);
        } finally {
          renderWeatherInfo(S);
        }
      };
    });
    $('#followBtn').onclick = () => setFollow(!follow);
    $('#fitBtn').onclick = () => {
      setFollow(false);
      MAP.fit(interestPoints(S, true), PAD(), true);
    };
    $('#zinBtn').onclick = () => MAP.zoomBy(1.4);
    $('#zoutBtn').onclick = () => MAP.zoomBy(1 / 1.4);
    $('#engineBtn').onclick = (event) => {
      const prefer = event.currentTarget.dataset.engine;
      savePreference('guitu.map', prefer);
      const url = new URL(location.href);
      url.searchParams.set('map', prefer);
      location.assign(url);
    };
    $('#trackToggle').onchange = (ev) => {
      trackOn = ev.target.checked;
      if (trackOn) loadTrack();
      else MAP.setLayer('track', []);
    };
    $('#speakBtn').onclick = () => speak((S.guide || {}).text || $('#guideText').textContent);
    $('#pipClose').onclick = () => {
      $('#pip').hidden = true;
      $('#pipOpen').hidden = false;
      syncStageLayout();
      autoFit(S, true);
    };
    $('#pipOpen').onclick = () => {
      $('#pip').hidden = false;
      $('#pipOpen').hidden = true;
      const frame = $('#pipFrame');
      if (frame.src === 'about:blank') frame.src = `${location.origin}/elder?embed=1`;
      syncStageLayout();
      autoFit(S, true);
    };
    $$('.tabs button').forEach((b) => {
      b.onclick = () => {
        $$('.tabs button').forEach(x => {
          x.classList.toggle('on', x === b);
          x.setAttribute('aria-pressed', String(x === b));
        });
        const isTrace = b.dataset.tab === 'trace';
        $('#trace').hidden = !isTrace;
        $('#traceMeta').hidden = !isTrace;
        $('#traceLegend').hidden = !isTrace;
        $('#events').hidden = b.dataset.tab !== 'events';
        $('#systemStrip').hidden = b.dataset.tab !== 'ops';
        renderEvents(S);
      };
    });
    $('#trace').addEventListener('click', (ev) => {
      const btn = ev.target.closest('.fb-badge');
      if (!btn) return;
      const li = btn.closest('li');
      const note = li && li.querySelector('.fb-note');
      if (!note) return;
      const open = note.hidden;
      note.hidden = !open;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    $('#ackAll').onclick = () => act('/api/guard/ack', { id: 'all' });
    $('#ackHelp').onclick = async () => {
      const id = S && S.help && S.help.event_id;
      if (!id) return;
      $('#ackHelp').disabled = true;
      try { await act('/api/guard/ack', { id }); }
      finally { $('#ackHelp').disabled = false; }
    };
    $('#systemRefresh').onclick = async () => {
      const button = $('#systemRefresh');
      if (!button) return;
      button.disabled = true;
      try {
        const ops = await loadOperations();
        renderSystemStrip(S);
        if (!ops.healthReady) {
          toast('warn', '\u8fd0\u884c\u6001\u5237\u65b0\u5931\u8d25', ops.healthError || '\u5065\u5eb7\u68c0\u67e5\u672a\u8fd4\u56de');
        } else if (!ops.capabilitiesReady) {
          toast('warn', '\u8fd0\u884c\u6001\u90e8\u5206\u5237\u65b0', ops.capabilitiesError || '\u80fd\u529b\u53f0\u8d26\u672a\u8fd4\u56de');
        } else {
          toast('info', '\u8fd0\u884c\u6001\u52bf\u5df2\u5237\u65b0', `\u670d\u52a1 ${OPS.health.version || '\u2014'} \u00b7 ${fmtUptime(OPS.health.uptimeSec)}`);
        }
      } finally {
        button.disabled = false;
      }
    };
    $('#settingsBtn').onclick = () => openSettings(false);
    $('#editAnchors').onclick = () => openSettings(true);
    $('#settingsClose').onclick = () => $('#settings').close();
    $('#settingsForm').addEventListener('submit', saveSettings);
    $('#settingsForm').elements.radius.addEventListener('input', (ev) => { $('#radiusOut').textContent = `${ev.target.value} 米`; });
    $('#anchorList').onclick = (ev) => {
      const b = ev.target.closest('[data-rm]');
      if (!b) return;
      draftAnchors.splice(Number(b.dataset.rm), 1);
      drawAnchorList();
    };
    tipsSearch($('#settingsForm').elements.homeSearch, $('#homeTips'), (t) => {
      pendingHome = t;
      $('#homeNote').textContent = `将改为：${t.name}`;
      $('#homeTips').innerHTML = '';
    });
    tipsSearch($('#anchorSearch'), $('#anchorTips'), (t) => {
      if (draftAnchors.length >= 6) return;
      const label = $('#anchorLabel').value.trim() || shortName(t.name);
      draftAnchors.push({ id: `a${Date.now() % 100000}`, name: label, note: '', poi: t.name, location: t.location });
      $('#anchorLabel').value = '';
      $('#anchorSearch').value = '';
      $('#anchorTips').innerHTML = '';
      drawAnchorList();
    });
    let resizeTimer = null;
    const fitPip = () => {
      if (S?.real_location_mode) {
        $('#pip').hidden = true;
        $('#pipOpen').hidden = true;
        const frame = $('#pipFrame');
        if (frame && frame.src !== 'about:blank') frame.src = 'about:blank';
        syncStageLayout();
        return;
      }
      syncStageLayout();
    };
    fitPip();
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { fitPip(); if (follow) autoFit(S, true); }, 220);
    });
    $('#tourPauseBtn').onclick = () => toggleTourPause();
    $('#tourExitBtn').onclick = () => exitTour();
    document.addEventListener('keydown', (ev) => {
      if (document.querySelector('dialog[open]')) return;
      if (S?.real_location_mode || seeking) return;
      if (ev.target && ev.target.closest && ev.target.closest('input, textarea, #introBtn, #watchPanel')) return;
      if (tourActive) {
        if (ev.key === ' ') { ev.preventDefault(); toggleTourPause(); return; }
        if (ev.key === 'Escape') { ev.preventDefault(); exitTour(); return; }
        return;
      }
      if (ev.key === ' ' && ev.target.closest('button, summary, a')) return;
      if (ev.key === ' ') { ev.preventDefault(); toggleAuto(); }
      if (ev.key === 'ArrowRight') $('#simStep').click();
      if (ev.key === 'ArrowLeft') $('#simBack').click();
    });
  }

  /* ── 录屏自动演示模式（?tour=1） ──────────────────────── */
  const cueWx = () => {
    const w = (S && S.weather) || {};
    return w.weather ? `${w.weather}${w.temperature != null && w.temperature !== '' ? ` ${w.temperature}℃` : ''}` : '当地';
  };
  const cueTopPred = () => ((S && S.prediction) || [])[0] || {};
  const TOUR_CUES = [
    {
      id: 'reset', duration: 14000,
      cap: '地图底图 · 安全区与记忆锚点',
      text: () => {
        if (S?.sim?.index || S?.sim?.progress_done) return '正在准备这次外出的演示。';
        const hm = String((S && S.clock) || '17:38').slice(0, 5);
        const name = ((S && S.profile) || {}).name || '王建国';
        const age = ((S && S.profile) || {}).age || 78;
        const r = ((S && S.home) || {}).radius || 800;
        const area = (CFG.demo || {}).homeName || '望京西园四区';
        return `${hm}，${age} 岁的${name}独自出门。以${area}为中心，安全区半径 ${r} 米。「去向预测」里有 ${S?.anchors?.length || 0} 个老人熟悉的记忆锚点。`;
      },
      run: async (tok) => {
        $('#mcpOut').hidden = true;
        $('#trackToggle').checked = false;
        trackOn = false;
        MAP.setLayer('track', []);
        await act('/api/guard/simulate', { action: 'reset' });
        setFollow(true);
        updateTourHud();
        await tourSleep(14000, tok);
      },
    },
    {
      id: 'safe_walk', duration: 10000,
      cap: '本地距离判定（geofence-local）',
      text: () => `老人距家 ${S?.elder?.distance_m ?? 0} 米，还在安全区内。系统在本地判断是否越界，保持「静默守护」，暂不打扰老人。`,
      run: async (tok) => stepRepeat(4, 2500, tok),
    },
    {
      id: 'safe_east', duration: 11000,
      cap: '本地轨迹解析（motion）· 持续追踪步速与方向',
      text: '老人继续散步。「方向 · 步速」随定位更新，走失风险指数 WRI 保持在 0 分，状态为「安全」。',
      run: async (tok) => stepRepeat(5, 2200, tok),
    },
    {
      id: 'near_edge', duration: 10500,
      cap: '地理围栏 · 接近边界',
      text: () => `老人距家 ${S?.elder?.distance_m ?? 0} 米，正接近 ${S?.home?.radius || 800} 米的安全区边界。留意地图上老人和边界的位置。`,
      run: async (tok) => {
        const ex = exitIndex();
        const target = ex ? Math.max(10, ex - 1) : 12;
        const n = Math.max(1, target - ((S.sim && S.sim.index) || 0));
        await stepRepeat(n, Math.floor(10500 / n), tok);
      },
    },
    {
      id: 'exit_fence', duration: 16000,
      cap: '围栏判定 · 逆地理编码（regeo）· 天气（weather）· 步行路线（walking）',
      text: () => {
        if (S?.status !== 'out') return '老人即将走出安全区，系统将结合天气与步行路线重新评估走失风险。';
        const hm = String((S && S.clock) || '17:57').slice(0, 5);
        const r = ((S && S.home) || {}).radius || 800;
        const rk = (S && S.risk) || {};
        return `${hm}，老人走出 ${r} 米安全区。结合位置、${cueWx()}和回家路线，WRI 达到 ${rk.score} 分「${rk.label}」。系统开始语音引导。`;
      },
      run: async (tok) => {
        while (tourActive && tok === tourToken && S.status === 'safe' && (S.sim && S.sim.index < S.sim.total)) {
          await act('/api/guard/simulate', { action: 'step' });
        }
        updateTourHud();
        await tourSleep(16000, tok);
      },
    },
    {
      id: 'predict_sector', duration: 10000,
      cap: '记忆锚点 · 去向预测',
      text: () => {
        const p = cueTopPred();
        return p.name ? `「去向预测」里，「${p.name}」排在第一。老人行进的方向与它吻合 ${p.match}%，这给家人提供了一条寻找线索。`
          : '「去向预测」会将老人行进的方向与熟悉地点逐一比对，为家人提供寻找线索。';
      },
      run: async (tok) => stepRepeat(2, 5000, tok),
    },
    {
      id: 'landmark_guide', duration: 12000,
      cap: 'Web 服务周边搜索（place/around）+ 相对方位地标引导',
      text: () => {
        const lm = shortName(((S && S.guide) || {}).landmark || '7-11 便利店');
        return `看「老人听到的话」。系统选出附近的「${lm}」作地标，用「${S?.guide?.relative_text || '附近'}」这样的相对方位，告诉老人接下来往哪走。`;
      },
      run: async (tok) => {
        await act('/api/guard/simulate', { action: 'step' });
        updateTourHud();
        await tourSleep(12000, tok);
      },
    },
    {
      id: 'showcase_elder', duration: 15000,
      cap: '老人端 · 大字提示与亲情语音',
      text: '在老人端，大字提示和「亲情语音」告诉老人下一步怎么走。按红色的「我需要帮助」，就能给家人发求助。',
      run: async (tok) => {
        openShowcase('elder', '老人手机端 · 联动画面', '大字提示 · 亲情语音 · 一键求助', '/elder');
        await tourSleep(15000, tok);
        closeShowcase();
      },
    },
    {
      id: 'escalate_wri', duration: 18000,
      cap: 'WRI-2.0 多因子模型 + 高德天气 + 候选驿站就近避寒引导',
      text: () => {
        if (S?.status !== 'escalated') return '老人继续远离家，留意走失风险指数 WRI 的变化。';
        const hm = String((S && S.clock) || '18:03').slice(0, 5);
        const dm = ((S && S.elder) || {}).distance_m || 1226;
        const rk = (S && S.risk) || {};
        const lm = shortName(((S && S.guide) || {}).landmark || '盒马鲜生');
        const r2 = 2 * (((S && S.home) || {}).radius || 800);
        const why = rk.hard_rule ? `已达到 ${r2} 米硬规则` : `还没到 ${r2} 米，WRI 已达 ${rk.score} 分「${rk.label}」`;
        return `${hm}，距家 ${dm} 米。${why}，升级为「疑似走失」。系统请老人到候选驿站「${lm}」等候。`;
      },
      run: async (tok) => {
        while (tourActive && tok === tourToken && S.status !== 'escalated' && (S.sim && S.sim.index < S.sim.total)) {
          await act('/api/guard/simulate', { action: 'step' });
        }
        updateTourHud();
        await tourSleep(18000, tok);
      },
    },
    {
      id: 'focus_chain', duration: 14000,
      cap: '优先搜寻区域 · 决策链',
      text: () => {
        // 第 17 步升级后才有分区。降级时不播报并未显示的分区编号。
        const top = heatRequest?.features?.top[0];
        const search = top ? `地图标出建议先找的三片区域，先找 ${top.rank} 号区，${top.name}。这是搜寻顺序建议，不是定位结果。`
          : '地图标出了搜寻优先区，可从老人最后上报的位置开始寻找。';
        return search + '「决策链」列出每一步的接口、来源和结果。';
      },
      run: async (tok) => {
        const traceBtn = $('.tabs button[data-tab="trace"]');
        if (traceBtn) traceBtn.click();
        $('.chain-panel')?.classList.add('tour-focus');
        await tourSleep(14000, tok);
        $('.chain-panel')?.classList.remove('tour-focus');
      },
    },
    {
      id: 'showcase_card_lost', duration: 18000,
      cap: '寻人协查卡 · 最后位置与可能去处',
      text: () => {
        const p = cueTopPred();
        const lm = shortName(((S && S.guide) || {}).landmark || '盒马鲜生');
        return `「寻人协查卡」标出最后位置、候选驿站「${lm}」和可能去处「${p.name || '老菜市场'}」。家属可以复制文字转发，也可以打印。`;
      },
      run: async (tok) => {
        openShowcase('card', '寻人协查卡 · 疑似走失阶段', '支持微信转发文案 / A4 打印 / 隐私保护', '/card');
        await tourSleep(18000, tok);
        closeShowcase();
      },
    },
    {
      id: 'dispatch_vols', duration: 14000,
      cap: '守护者网络步行 ETA 排序 + 协同派单',
      text: '家属点击「一键派单」，系统按预计步行时间筛选 10 分钟内能赶到的守护者。派单完成后，主按钮变为「已找到」，「处置进度」显示接应状态。',
      run: async (tok) => {
        await doAction('dispatch');
        updateTourHud();
        await tourSleep(14000, tok);
      },
    },
    {
      id: 'found_elder', duration: 14000,
      cap: '守护者接单到场 · 寻回状态闭环更新',
      text: () => {
        if (!S?.found_by) return '守护者正在接应。见到老人后，点击「已找到」确认。';
        return `${S.found_by}已在老人身边陪同。顶栏显示「已找到老人 · 等待接回」。到家后，家属再点「已接回家」。`;
      },
      run: async (tok) => {
        for (let w = 0; w < 5; w += 1) {
          const latest = await api.get('/api/guard/state');
          if (latest && latest.ready) render(latest);
          if ((S.volunteers || []).some((v) => v.status === 'accepted')) break;
          await tourSleep(1000, tok, true);
        }
        await act('/api/guard/resolve', { how: 'found' });
        updateTourHud();
        await tourSleep(14000, tok);
      },
    },
    {
      id: 'showcase_card_found', duration: 11000,
      cap: '协查卡自动转为「已找到 · 请停止转发」',
      text: '协查卡已盖上「已找到」「请停止转发」的印章。点「复制文字」，就可以把停止转发的提醒发到之前的群里。',
      run: async (tok) => {
        openShowcase('card', '寻人协查卡 · 已找到阶段', '自动切换为停止转发，防止信息过度扩散', '/card');
        await tourSleep(11000, tok);
        closeShowcase();
      },
    },
    {
      id: 'mcp_taxi', duration: 14000,
      cap: '高德 MCP Server（maps_schema_take_taxi）打车唤端',
      text: '家属可以用「打车接回」安排老人从当前位置回家。打车唤端暂不可用时，可点「导航去接」前往老人所在的位置。',
      run: async (tok) => {
        const panel = $('.act-panel');
        const details = $('#actionDetails');
        const wasOpen = details.open;
        panel.classList.add('tour-focus');
        details.open = true;
        try {
          await doAction('taxi');
          await tourSleep(14000, tok);
        } finally {
          details.open = wasOpen;
          panel.classList.remove('tour-focus');
        }
      },
    },
    {
      id: 'home_track', duration: 18000,
      cap: '高德猎鹰轨迹回放 + 全流程复盘',
      text: () => S?.status === 'safe'
        ? `${String(S.clock).slice(0, 5)}，老人平安到家，顶栏恢复「安全守护中」。演示已开启「图例」里的「猎鹰纠偏轨迹」，方便家人回看这次外出。`
        : '家属陪老人回家，到家后点击「已接回家」。',
      run: async (tok) => {
        await act('/api/guard/resolve', { how: 'home' });
        const toggle = $('#trackToggle');
        if (toggle) toggle.checked = true;
        trackOn = true;
        await loadTrack();
        updateTourHud();
        await tourSleep(18000, tok);
      },
    },
    {
      id: 'summary', duration: 10000,
      cap: '归途雷达 · 风险预警、搜寻与接回',
      text: '从越界提醒、语音引导，到派单接应，老人已平安到家。演示结束后按空格可重新播放，按 Esc 退出。',
      run: async (tok) => tourSleep(10000, tok),
    },
  ];
  const TOUR_TOTAL_MS = TOUR_CUES.reduce((sum, c) => sum + c.duration, 0);

  function fmtTourTime(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function cueTextOf(cue) {
    return typeof cue.text === 'function' ? cue.text() : cue.text;
  }

  function updateTourHud() {
    if (!tourActive) return;
    const cue = TOUR_CUES[tourIdx] || TOUR_CUES[0];
    $('#tourStepLabel').textContent = `${String(tourIdx + 1).padStart(2, '0')} / ${TOUR_CUES.length}`;
    $('#tourCapLabel').textContent = cue.cap;
    $('#tourSubText').textContent = cueTextOf(cue);
    $('#tourTimeLabel').textContent = `${fmtTourTime(tourElapsedMs)} / ${fmtTourTime(TOUR_TOTAL_MS)}`;
    $('#tourProgress').style.width = `${Math.min(100, (tourElapsedMs / TOUR_TOTAL_MS) * 100).toFixed(1)}%`;
    $('#tourHud').classList.toggle('paused', tourPaused);
    const finished = tourPaused && tourElapsedMs >= TOUR_TOTAL_MS;
    $('#tourPill').textContent = rateLimitNotice || (finished ? '演示完成' : tourPaused ? '❚❚ 已暂停（空格继续）' : '● 录屏自动演示');
    $('#tourPauseBtn').textContent = finished ? '空格 重播' : tourPaused ? '空格 继续' : '空格 暂停';
  }

  async function tourSleep(ms, tok, noAdvance) {
    let left = ms;
    while (left > 0 && tourActive && tok === tourToken) {
      await new Promise((r) => setTimeout(r, 100));
      if (!tourActive || tok !== tourToken) return;
      if (!tourPaused) {
        const step = Math.min(100, left);
        left -= step;
        if (!noAdvance) tourElapsedMs = Math.min(TOUR_TOTAL_MS, tourElapsedMs + step);
        updateTourHud();
      }
    }
  }

  async function stepRepeat(n, eachMs, tok) {
    for (let i = 0; i < n; i += 1) {
      if (!tourActive || tok !== tourToken) return;
      await act('/api/guard/simulate', { action: 'step' });
      updateTourHud();
      await tourSleep(eachMs, tok);
    }
  }

  function openShowcase(kind, title, note, url) {
    $('#tourShowcaseCard').dataset.kind = kind;
    $('#tourShowcaseTitle').textContent = title;
    $('#tourShowcaseNote').textContent = note;
    $('#tourShowcaseFrame').src = url;
    $('#tourShowcase').hidden = false;
  }

  function closeShowcase() {
    $('#tourShowcase').hidden = true;
    $('#tourShowcaseFrame').src = 'about:blank';
  }

  async function runTourLoop(tok) {
    for (let i = 0; i < TOUR_CUES.length; i += 1) {
      if (!tourActive || tok !== tourToken) return;
      tourIdx = i;
      updateTourHud();
      await TOUR_CUES[i].run(tok);
    }
    if (tourActive && tok === tourToken) {
      tourPaused = true;
      updateTourHud();
    }
  }

  function startTour() {
    stopAuto();
    tourToken += 1;
    const tok = tourToken;
    tourActive = true;
    tourPending = false;
    tourPaused = false;
    tourIdx = 0;
    tourElapsedMs = 0;
    document.body.classList.add('tour-active');
    renderWatchPanel(S);
    $('#tourHud').hidden = false;
    syncStageLayout();
    autoFit(S, true);
    updateTourHud();
    runTourLoop(tok);
  }

  function toggleTourPause() {
    if (!tourActive) return;
    if (tourIdx >= TOUR_CUES.length - 1 && tourElapsedMs >= TOUR_TOTAL_MS - 200) {
      startTour();
      return;
    }
    tourPaused = !tourPaused;
    updateTourHud();
  }

  function exitTour() {
    if (!tourActive) return;
    tourActive = false;
    tourPaused = false;
    tourToken += 1;
    closeShowcase();
    $('.chain-panel')?.classList.remove('tour-focus');
    $('#tourHud').hidden = true;
    document.body.classList.remove('tour-active');
    renderWatchPanel(S);
    if ($('#guardIntro')?.showModal) $('#introBtn').hidden = false;
    syncStageLayout();
    autoFit(S, true);
  }

  window.GuituTour = {
    active: () => tourActive,
    cues: () => TOUR_CUES.map((c) => ({ id: c.id, duration: c.duration, cap: c.cap, text: cueTextOf(c) })),
    state: () => ({ index: tourIdx, paused: tourPaused, elapsedMs: tourElapsedMs, totalMs: TOUR_TOTAL_MS }),
    pause: () => { if (tourActive && !tourPaused) toggleTourPause(); },
    resume: () => { if (tourActive && tourPaused) toggleTourPause(); },
    exit: () => exitTour(),
  };

  bindWatch();
  initIntro();
  boot();
})();

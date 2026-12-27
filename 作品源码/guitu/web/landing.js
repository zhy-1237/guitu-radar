/* 归途雷达 · 开场页 3D 演示（43 秒 · 8 个阶段）
 *   设置安全区 → 黄昏外出 → 越界 → WRI 研判 → 回家引导 → 去向预测 / 升级 → 守护者派单 → 交通辅助接回
 * 场景里的位置、时间、距离、风险分全部来自 /api/demo/story：服务端把守护指挥台的离线演示完整跑一遍的结果；
 * 地面是录制的高德静态地图（着色器做夜间调色），全程离线可用。
 * 画面完全由时间轴 t 推导：可点步骤跳转、暂停、拖动旋转；?t=秒数 直达某一刻（&pause=1 停在那一刻）。
 */
(function () {
  'use strict';

  // ── 时间轴 ─────────────────────────────────────────────
  const TOTAL = 43;
  const HOLD_END = 2.2;                         // 到家后定格，留出收束时间
  const PHASES = [0, 5, 10, 14, 19.5, 25, 30.5, 36.5]
    .map((start, i, all) => ({ start, end: i + 1 < all.length ? all[i + 1] : TOTAL }));
  const T = {
    walk: 5, walkEnd: 10, report: 11.2, wri: 14, guide: 19.5, predict: 25, esc: 28,
    toStation: 28.8, inStation: 32.4, dispatch: 30.9, accept: 31.9, found: 35,
    taxiCall: 36.7, pickup: 38.3, depart: 38.7, trackIn: 39.2, home: 42.2,
  };
  const CHIP_STEP = 0.62;                       // WRI 研判时每个因子出现的间隔
  const UNIT = 60 / 800;                        // 世界单位 / 米（800 米安全区半径 = 60）
  const DEFAULT_HOME = '116.470400,39.995200';
  const HEX = {
    bg: 0x050b16, safe: 0x2ee6a6, warn: 0xffb547, danger: 0xff4d5e, violet: 0xa78bfa,
    cyan: 0x38d6ff, blue: 0x2b8cff, taxi: 0xffd23f,
  };
  const STATUS_HEX = { safe: HEX.safe, out: HEX.warn, esc: HEX.danger, found: HEX.warn, home: HEX.safe };
  const STATUS_TEXT = { safe: '安全区内', out: '已离开安全区', esc: '疑似走失', found: '已找到 · 等待接回', ride: '家属接回途中', home: '已安全到家' };
  const ELDER_NOTE = { safe: '安全区内 · 零打扰', out: '已离开安全区', esc: '疑似走失', found: '已找到 · 等待接回', ride: '家属接回途中', home: '已安全到家' };
  const DEFAULT_CAPTIONS = [
    '子女在高德地图上圈出家周边的安全区，再标出老人记得的旧地点。',
    '黄昏，老人独自出门。安全区内只做本地距离判定：不调接口、不打扰。',
    '走出安全区：猎鹰围栏判定越界，子女端即时收到提醒。',
    '走失风险指数 WRI 随演示定位逐步研判：越界深度、行进趋势、时段、天气、电量、记忆锚点……',
    '沿高德步行回家路线引导：不说东南西北，按老人自己的前后左右说，一次只给一个指令。',
    '去向预测：方向与已设置的熟悉地点吻合时列为候选；风险升高后不再引导远行，可选择就近候选地点等候。',
    '向步行 10 分钟内可达的演示守护者派单；接单与到达均为模拟状态，真实社区响应流程尚待验证。',
    '家属通过高德 MCP 生成打车链接，确认叫车后接回；平安到家，猎鹰纠偏轨迹留档复盘。',
  ];
  const HAS_THREE = typeof window.THREE !== 'undefined';

  // ── 小工具 ─────────────────────────────────────────────
  const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
  const lerp = (a, b, k) => a + (b - a) * k;
  const span = (t, a, b) => clamp((t - a) / (b - a));
  function watchWindows() {
    return [T.cross, T.esc].map((at, i) => ({
      key: i ? 'escalation' : 'cross', tier: i + 1, at,
      start: at + 0.12, end: at + 2.45, duration: 2.33,
    }));
  }
  function watchCueAt(t) {
    return W.cues.find(c => t >= c.start && t < c.end);
  }
  const smooth = (k) => { k = clamp(k); return k * k * (3 - 2 * k); };
  const easeInOutCubic = (k) => { k = clamp(k); return k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2; };
  const easeOut = (k) => 1 - Math.pow(1 - clamp(k), 3);
  const inOut = (t, a, b, c, d) => Math.min(span(t, a, b), 1 - span(t, c, d));   // a→b 渐入，c→d 渐出
  const shortestAngleDiff = (a, b) => Math.atan2(Math.sin(b - a), Math.cos(b - a));
  const cardinal = (deg) => ['正北', '东北', '正东', '东南', '正南', '西南', '正西', '西北'][Math.round(((deg % 360) + 360) % 360 / 45) % 8];
  const esc = (s) => String(s == null ? '' : s)
    .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function keyed(keys, t) {
    if (t <= keys[0][0]) return keys[0][1];
    for (let i = 1; i < keys.length; i++) {
      const [t1, v1] = keys[i];
      if (t <= t1) {
        const [t0, v0] = keys[i - 1];
        return t1 === t0 ? v1 : lerp(v0, v1, (t - t0) / (t1 - t0));
      }
    }
    return keys[keys.length - 1][1];
  }
  function parseLL(v) {
    if (Array.isArray(v)) return v.length >= 2 && Number.isFinite(+v[0]) && Number.isFinite(+v[1]) ? [+v[0], +v[1]] : null;
    const parts = String(v || '').split(',').map(Number);
    return parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) ? [parts[0], parts[1]] : null;
  }
  function haversine(a, b) {
    const p = parseLL(a), q = parseLL(b);
    if (!p || !q) return Infinity;
    const rad = Math.PI / 180;
    const dLat = (q[1] - p[1]) * rad, dLon = (q[0] - p[0]) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(p[1] * rad) * Math.cos(q[1] * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(h));
  }
  function clockSec(text) {
    const m = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(text || '');
    return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+(m[3] || 0)) : null;
  }
  function hhmm(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    return String(Math.floor(s / 3600) % 24).padStart(2, '0') + ':' + String(Math.floor(s / 60) % 60).padStart(2, '0');
  }
  const shortName = (name) => String(name || '').replace('7-ELEVEn', '7-11').replace(/[(（][^)）]*[)）]/g, '').trim();
  function mulberry32(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let r = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ── 页面元素 ───────────────────────────────────────────
  const $ = (sel) => document.querySelector(sel);
  const dom = {
    stage: $('#stage'), viewport: $('#viewport'), dial: $('#story-watch'), canvas: $('#scene-canvas'), dusk: $('#dusk'), tags: $('#tags'),
    clock: $('#scene-clock'), clockTime: $('#clock-time'), clockNote: $('#clock-note'),
    telemetry: $('#hud-telemetry'), htFence: $('#ht-fence'), htBearing: $('#ht-bearing'), htRemain: $('#ht-remain'),
    subs: $('#subs'), childToast: $('#child-toast'), ctStatus: $('#ct-status'), ctEvent: $('#ct-event'),
    voice: $('#voice'), voiceMode: $('#voice-mode'), voiceText: $('#voice-text'),
    caption: $('#caption'), capBadge: $('#caption-badge'), capText: $('#caption-text'),
    progressTrack: $('#story-progress'), storyCounter: $('#story-counter'), endCard: $('#story-end'), endReplay: $('#end-replay'),
    topbar: $('.topbar'), hero: $('#hero'), side: $('#side'),
    heroCopy: $('#hero-copy'), heroKicker: $('#hero-kicker'), heroTitle: $('#hero-title'),
    heroPrefix: $('#hero-prefix'), heroHighlight: $('#hero-highlight'), heroLead: $('#hero-lead'),
    steps: Array.from(document.querySelectorAll('#step-list .step')), progress: $('#progress'),
    pause: $('#pause-btn'), replay: $('#replay'), replay2: $('#replay-2'), replayJudge: $('#replay-judge'),
    modeBadge: $('#modeBadge'), modeBadgeText: $('#modeBadgeText'), quotaLedger: $('#quotaLedger'),
    child: $('#child'), cpStatus: $('#cp-status'), cpTime: $('#cp-time'), cpDist: $('#cp-dist'),
    cpGauge: $('#cp-gauge'), cpArc: null, cpScore: $('#cp-score'), cpLevel: $('#cp-level'),
    cpChips: $('#cp-chips'), cpEvent: $('#cp-event'), cpActions: $('#cp-actions'), cpTaxi: $('#cp-taxi'), cpCard: $('#cp-card'),
    riskHour: $('#risk-hour'), riskWeather: $('#risk-weather'), riskDistance: $('#risk-distance'), riskAnchor: $('#risk-anchor'),
    distanceLabel: $('#distance-label'), riskResult: $('#risk-result'), score: $('#score'), level: $('#level'), scoreFill: $('#score-fill'), factors: $('#factors'), riskStatic: $('#risk-static'), riskRetry: $('#risk-retry'),
    cities: $('#cities'), searchState: $('#search-state'), searchRetry: $('#search-retry'), searchDemo: $('#search-demo'), heat: $('#heat'), sceneTitle: $('#scene-title'), sceneSource: $('#scene-source'), elapsed: $('#elapsed'), elapsedLabel: $('#elapsed-label'), firstZone: $('#first-zone'), searchReason: $('#search-reason'), rankings: $('#rankings'), redistribute: $('#redistribute'), redistributeInfo: $('#redistribute-info'),
    undoSearch: $('#undo-search'), searchSummary: $('#search-summary'),
    capList: $('#cap-list'), searchEvidence: $('#search-evidence'), upgradeChart: $('#upgrade-chart'), thresholdChart: $('#threshold-chart'), leadChart: $('#lead-chart'),
  };
  const mqDesktop = window.matchMedia('(min-width: 1121px)');

  // ── 运行状态 ───────────────────────────────────────────
  const S = {
    t: 0, playing: true, ended: false, hold: 0, visible: true, ready: false, three: false,
    reduced: !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches),
    mobile: !!(window.matchMedia && window.matchMedia('(max-width: 767px), (pointer: coarse)').matches),
    user: { theta: 0, phi: 0, zoom: 1, idle: 99, autoBlend: 1, lockOrbit: false }, drag: null,
    elderDistM: 0, taxiDistM: null,
    dirty: true, elderRequested: false,
  };
  const markDirty = () => { S.dirty = true; };
  const view = { w: 1, h: 1, desktop: true, occluders: [], free: null, freeTarget: null, measuredAt: 0, sizeKey: '' };
  const ui = {};                                // DOM 写入缓存：值没变就不碰 DOM
  let D = null;                                 // 剧本（关键数字）

  function put(el, key, value) {
    if (!el || ui[key] === value) return;
    ui[key] = value;
    el.textContent = value;
  }
  function show(el, key, on) {
    if (!el || ui[key] === on) return;
    ui[key] = on;
    el.hidden = !on;
    view.measuredAt = -Infinity;
  }

  // ── 数据：演示剧本 ─────────────────────────────────────
  async function getJSON(url, retry429 = 2) {
    for (let attempt = 0; attempt <= retry429; attempt += 1) {
      const res = await fetch(url, { cache: 'no-store' });
      if (res.status === 429 && attempt < retry429) {
        const body = await res.clone().json().catch(() => ({}));
        const hdr = Number(res.headers.get('Retry-After'));
        const waitSec = Math.max(1, Math.min(10, Number(body.retryAfter || hdr || 2)));
        await new Promise((r) => setTimeout(r, waitSec * 1000 + 150));
        continue;
      }
      if (!res.ok) throw new Error(url + ' → HTTP ' + res.status);
      return res.json();
    }
    throw new Error(url + ' → HTTP 429');
  }
  async function loadData() {
    // 已安装离线外壳时只读录制剧本，不向实时接口索取过期状态。
    if (!navigator.onLine && navigator.serviceWorker?.controller) {
      const story = await getJSON('/api/demo/story').catch(() => null);
      return { cfg: { demo: { recordedAt: story?.recorded_at } }, story, quota: null, caps: null };
    }
    const [cfg, story, quota, caps] = await Promise.allSettled([
      getJSON('/api/config'), getJSON('/api/demo/story'), getJSON('/api/quota'),
      fetch('/api/capabilities', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    return {
      cfg: cfg.status === 'fulfilled' && cfg.value ? cfg.value : {},
      story: story.status === 'fulfilled' ? story.value : null,
      quota: quota.status === 'fulfilled' ? quota.value : null,
      caps: caps.status === 'fulfilled' ? caps.value : null,
    };
  }
  let wriRequest = 0;
  async function loadWriDemo() {
    if (!dom.riskDistance || !dom.riskResult) return;
    const request = ++wriRequest;
    const body = {
      distanceM: Number(dom.riskDistance.value || 1100), radius: 800, outsideMin: 10, radialMpm: 20,
      hour: Number(dom.riskHour?.value || 18), weather: dom.riskWeather?.value || 'snow',
      temperature: dom.riskWeather?.value === 'snow' ? 0 : 20, battery: 100,
      anchorMatch: dom.riskAnchor?.checked ? 90 : 0, anchorDistanceM: dom.riskAnchor?.checked ? 300 : 0,
      stationaryMin: 0,
    };
    try {
      const res = await fetch('/api/lab/wri', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
      if (!res.ok) throw new Error(`WRI ${res.status}`);
      const data = await res.json();
      if (request !== wriRequest) return;
      const score = Number(data.score);
      if (!Number.isFinite(score)) throw new Error('missing score');
      dom.riskStatic.hidden = true; dom.riskResult.hidden = false;
      dom.riskResult.dataset.risk = score >= 60 ? 'high' : score >= 35 ? 'watch' : 'safe';
      dom.score.textContent = String(Math.round(score)); dom.level.textContent = data.label || '关注';
      dom.scoreFill.style.width = `${Math.min(100, Math.max(0, score))}%`;
      dom.factors.innerHTML = (data.factors || []).filter((f) => Number(f.points) > 0).map((f) => `<div class="factor"><span>${esc(f.name)}</span><b>${Math.round(f.points)}</b><div class="bar"><i style="width:${Math.min(100, 100 * Number(f.points) / Math.max(1, Number(f.max)))}%"></i></div></div>`).join('');
    } catch {
      if (request !== wriRequest) return;
      dom.riskStatic.hidden = false; dom.riskResult.hidden = true;
    }
  }
  // 返回的分区、步行路径投影到同一个北朝上的网格。
  function activeZones(result) {
    return result.segments.filter((zone) => zone.status !== 'searched')
      .sort((a, b) => a.rank - b.rank);
  }

  // 只画分区和顺序，不画连续热力：模型给的是搜寻排序，不是定位精度。
  function drawZones(result, preview = false) {
    if (preview) return;                         // 拖动中保留上一张图，松手后按新分区重画
    const { grid, input, segments } = result;
    const { cols, rows, west, east, north, south } = grid;
    const canvas = dom.heat, ctx = canvas.getContext('2d');
    const size = canvas.width;
    const unit = size / (canvas.clientWidth || 330);
    const style = getComputedStyle(canvas);
    const token = (key) => style.getPropertyValue('--gt-' + key).trim();
    const gridPoint = (ll) => {
      const [x, y] = parseLL(ll);
      return [(x - west) / (east - west) * cols, (north - y) / (north - south) * rows];
    };
    let left = cols, top = rows, right = 0, bottom = 0;
    const include = ([x, y]) => {
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x); bottom = Math.max(bottom, y);
    };
    include(gridPoint(input.lastSeen));
    for (const zone of segments) zone.polygon.forEach((point) => include(gridPoint(point)));
    const span = Math.min(Math.max(right - left, bottom - top) * 1.12, cols, rows);
    const x0 = clamp((left + right - span) / 2, 0, cols - span);
    const y0 = clamp((top + bottom - span) / 2, 0, rows - span);
    const project = (ll) => {
      const [x, y] = gridPoint(ll);
      return [(x - x0) * size / span, (y - y0) * size / span];
    };
    ctx.fillStyle = token('bg');
    ctx.fillRect(0, 0, size, size);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const trace = (points, close) => {
      ctx.beginPath();
      points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
      if (close) ctx.closePath();
    };
    const stroke = (color, width) => {
      ctx.strokeStyle = token(color);
      ctx.lineWidth = width * unit;
      ctx.stroke();
    };
    const zones = activeZones(result);
    const order = new Map(zones.map((zone, i) => [zone.id, i + 1]));
    const cells = segments.map((zone) => {
      const points = zone.polygon.map(project);
      const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
      return { zone, rank: order.get(zone.id), points,
        x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
    });
    const best = zones[0]?.poa || 1;
    for (const cell of cells) {
      trace(cell.points, true);
      ctx.fillStyle = token(cell.rank ? 'warn' : 'line');
      ctx.globalAlpha = cell.rank ? .06 + .34 * Math.sqrt(cell.zone.poa / best) : 1;
      ctx.fill();
      ctx.globalAlpha = 1;
      stroke('line-strong', 1);
    }
    for (const route of result.routes || []) {
      trace(route.points.map(project), false);
      stroke('bg', 3.5);
      stroke('accent', 1.8);
    }
    for (const cell of cells) {
      if (cell.rank > 2) continue;
      trace(cell.points, true);
      if (!cell.rank) ctx.setLineDash([4 * unit, 4 * unit]);
      stroke(!cell.rank ? 'warn' : cell.rank === 1 ? 'accent' : 'text', 2);
      ctx.setLineDash([]);
    }
    const last = project(input.lastSeen);
    const anchors = (input.anchors || []).map((a) => ({ ...a, xy: project(a.location) }));
    const markers = [last, ...anchors.map((a) => a.xy)];
    const tags = [];
    const label = (text, x, y, color, big = false) => {
      ctx.font = 'bold ' + parseFloat(token(big ? 'fs-4' : 'fs-1')) * unit + 'px ' + token('font');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const w = Math.max(ctx.measureText(text).width + 10 * unit, (big ? 27 : 20) * unit);
      const h = (big ? 27 : 20) * unit;
      x = clamp(x, w / 2 + unit, size - w / 2 - unit);
      y = clamp(y, h / 2 + unit, size - h / 2 - unit);
      if (tags.some((r) => Math.abs(r.x - x) < (r.w + w) / 2 && Math.abs(r.y - y) < (r.h + h) / 2)) return false;
      tags.push({ x, y, w, h });
      ctx.fillStyle = token(color);
      ctx.beginPath();
      ctx.roundRect(x - w / 2, y - h / 2, w, h, h / 2);
      ctx.fill();
      ctx.fillStyle = token(color === 'bg' ? 'text' : 'bg');
      ctx.fillText(text, x, y);
      return true;
    };
    for (const { rank, x, y } of cells.sort((a, b) => (a.rank || Infinity) - (b.rank || Infinity))) {
      const near = markers.find(([mx, my]) => Math.hypot(x - mx, y - my) < 23 * unit);
      const offset = near ? (near[1] >= y ? -22 : 22) * unit : 0;
      label(rank || '已搜', x, y + offset, !rank ? 'warn' : rank === 1 ? 'accent' : rank === 2 ? 'text' : 'bg', rank <= 2);
    }
    for (const { xy: [x, y], name } of anchors) {
      if (x < 0 || y < 0 || x > size || y > size) continue;
      const r = 7 * unit;
      trace([[x, y - r], [x + r, y], [x, y + r], [x - r, y]], true);
      ctx.fillStyle = token('anchor'); ctx.fill(); stroke('text', 1.5);
      if (!label(name, x, y + 20 * unit, 'bg')) label(name, x, y - 20 * unit, 'bg');
    }
    ctx.beginPath();
    ctx.arc(...last, 6 * unit, 0, 2 * Math.PI);
    ctx.fillStyle = token('accent'); ctx.fill();
    stroke('bg', 4); stroke('text', 2);
  }

  const search = { id: null, result: null, searched: [], request: 0 };
  const percentage = (p) => `${(100 * p).toFixed(1)}%`;
  const selectedFrame = () => search.result.grid.frames[Number(dom.elapsed.value)];

  async function updateLab(sceneId, elapsedMin, searched) {
    const response = await fetch('/api/lab/update', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sceneId, elapsedMin, searched }), cache: 'no-store',
    });
    if (!response.ok) throw Object.assign(new Error('重算失败'), { expired: response.status === 410 });
    const data = await response.json();
    if (Number(data.input?.elapsedMin) !== elapsedMin) throw new Error('失联时间不符');
    return data;
  }

  function searchMessage(message = '', retry = null) {
    dom.searchState.hidden = !message;
    dom.searchState.textContent = message;
    dom.searchRetry.hidden = !retry;
    dom.searchRetry.onclick = retry;
  }

  function renderLabResult(result, searched) {
    const { grid, input, segments } = result;
    const frameIndex = grid.frames.findIndex((f) => f.t === input.elapsedMin);
    if (frameIndex < 0 || !Array.isArray(segments)) throw new Error('缺少当前帧或分区');
    dom.searchDemo.hidden = false;
    drawZones(result);
    dom.sceneTitle.textContent = result.title || result.city;
    dom.sceneSource.textContent = `录制案例 · ${input.weather?.text || '天气未知'} · 人物与家庭虚构`;
    dom.elapsed.max = String(grid.frames.length - 1);
    dom.elapsed.value = String(frameIndex);
    dom.elapsedLabel.textContent = `${input.elapsedMin} 分钟`;
    dom.elapsed.setAttribute('aria-valuetext', dom.elapsedLabel.textContent);
    const list = activeZones(result), [first, second] = list;
    dom.firstZone.textContent = first
      ? `先搜 1 号 ${first.id}` + (second ? `，再搜 2 号 ${second.id}` : '')
      : '当前推荐分区均已搜过';
    dom.searchReason.textContent = first ? (first.reasons || []).slice(0, 2).join('，') : '';
    dom.rankings.innerHTML = list.slice(0, 5).map((zone, i) =>
      `<li class="data-row"><span>${i + 1} 号 · ${esc(zone.id)}</span><div class="bar"><i style="width:${100 * zone.poa / first.poa}%"></i></div><b>${percentage(zone.poa)}</b></li>`
    ).join('');
    dom.searchSummary.hidden = false;
    dom.redistribute.hidden = !first;
    dom.redistribute.disabled = false;
    dom.undoSearch.hidden = !searched.length;
    dom.undoSearch.disabled = false;
    const last = searched.at(-1);
    const changed = last && segments.find((zone) => zone.id === last.id);
    dom.redistributeInfo.textContent = last
      ? `已搜 ${searched.map((s) => s.id).join('、')}。` +
        (changed ? `${last.id} 从初始 ${percentage(changed.poaInitial)} 降至 ${percentage(changed.poa)}。` : '该区已退出推荐列表。')
      : '';
    dom.heat.setAttribute('aria-label', `${result.title}，失联 ${input.elapsedMin} 分钟。上北，${dom.firstZone.textContent}。`);
  }

  // 只提交最后一次操作。历史记录保存稳定分区 id，不使用重排后会改变的名次。
  async function requestSearch(id, elapsedMin = 45, searched = [], reload = false) {
    const request = ++search.request;
    const changing = !search.result || search.id !== id;
    if (changing) dom.searchDemo.hidden = true;
    dom.redistribute.disabled = dom.undoSearch.disabled = true;
    searchMessage(changing ? '正在读取录制案例…' : '正在重算搜寻顺序…');
    try {
      let result = search.result;
      if (changing || reload) {
        result = await getJSON('/api/lab/preset?id=' + encodeURIComponent(id));
        if (request !== search.request) return;
      }
      result = await updateLab(result.sceneId, elapsedMin, searched);
      if (request !== search.request) return;
      renderLabResult(result, searched);
      Object.assign(search, { id, result, searched });
      dom.cities.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.id === id)));
      searchMessage();
    } catch (error) {
      if (request !== search.request) return;
      if (search.result) renderLabResult(search.result, search.searched);
      else dom.searchDemo.hidden = true;
      const cause = error.expired ? '场景已过期，重试将重新读取录制案例。' : changing ? '无法读取此录制案例。' : '未能重算，本次操作未生效。';
      searchMessage(cause + (search.result ? '仍显示上次的结果。' : ''), () => requestSearch(id, elapsedMin, searched, true));
    }
  }

  async function loadLabPreset() {
    searchMessage('正在读取录制案例…');
    try {
      const { presets } = await getJSON('/api/lab/presets');
      if (!presets?.length) throw new Error('没有预设');
      dom.cities.replaceChildren(...presets.map(({ id, city, title }) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.id = id;
        button.textContent = city.replace(/市$/, '');
        button.setAttribute('aria-label', city + ' · ' + title + '录制案例');
        button.addEventListener('click', () => requestSearch(id));
        return button;
      }));
      await requestSearch(presets[0].id);
    } catch {
      searchMessage('录制案例暂时不可用。', loadLabPreset);
    }
  }

  function bindExperiments() {
    let riskTimer;
    [dom.riskHour, dom.riskWeather, dom.riskDistance, dom.riskAnchor].forEach((el) => el.addEventListener('input', () => {
      dom.distanceLabel.textContent = `${dom.riskDistance.value} 米`;
      clearTimeout(riskTimer);
      riskTimer = setTimeout(loadWriDemo, 100);
    }));
    dom.riskRetry.addEventListener('click', loadWriDemo);
    dom.elapsed.addEventListener('input', () => {
      ++search.request;
      const frame = selectedFrame();
      if (frame.t === search.result.input.elapsedMin) {
        renderLabResult(search.result, search.searched);
        searchMessage();
        return;
      }
      drawZones(search.result, true);
      dom.elapsedLabel.textContent = `${frame.t} 分钟 · 预览`;
      dom.elapsed.setAttribute('aria-valuetext', dom.elapsedLabel.textContent);
      dom.heat.setAttribute('aria-label', dom.elapsedLabel.textContent);
      dom.searchSummary.hidden = true;
      dom.redistribute.disabled = dom.undoSearch.disabled = true;
      dom.redistributeInfo.textContent = '松开滑块后重算搜寻顺序。';
      searchMessage();
    });
    dom.elapsed.addEventListener('change', () => requestSearch(search.id, selectedFrame().t, search.searched));
    dom.redistribute.addEventListener('click', () => {
      const [first] = activeZones(search.result);
      if (first) requestSearch(search.id, selectedFrame().t, [...search.searched, { id: first.id, pod: 0.7 }]);
    });
    dom.undoSearch.addEventListener('click', () => requestSearch(search.id, selectedFrame().t, search.searched.slice(0, -1)));
    new ResizeObserver(() => {
      if (search.result && !dom.searchDemo.hidden) drawZones(search.result, dom.searchSummary.hidden);
    }).observe(dom.heat);
    loadLabPreset();
  }

  function renderEvaluation(data) {
    const e = data?.escalation?.['800']; const ts = data?.threshold_sensitivity?.['800'];
    if (!e || !ts) return;
    drawBarChart(dom.upgradeChart, [
      { label: 'WRI + 硬规则', value: e.lost_upgraded.rate },
      { label: '仅硬规则', value: e.hard_only?.lost_upgraded?.rate ?? 0, color: 'var(--gt-text-2)' },
    ]);
    const order = ['35/50', '35/60', '35/70'];
    dom.thresholdChart.innerHTML = order.map((key) => {
      const miss = percentage(1 - ts[key].lost_upgraded.rate);
      const falseAlarm = percentage(ts[key].normal_upgraded.rate);
      return `<div class="tradeoff ${key === '35/60' ? 'current' : ''}"><span>${key}</span>
        <div class="bar"><i style="width:${miss}"></i></div><span>漏报 ${miss}</span>
        <div class="bar"><i style="width:${falseAlarm}"></i></div><span>误报 ${falseAlarm}</span></div>`;
    }).join('');
    const lead = e.hard_only.delay_vs_baseline_paired_min;
    drawInterval(dom.leadChart, lead.p50, ...lead.ci95_median, 8);
  }
  function drawBarChart(el, rows, max = 1, format = percentage) {
    el.innerHTML = rows.map((r) => `<div class="data-row"><span>${r.label}</span>
      <div class="bar" style="--color:${r.color || 'var(--gt-accent)'}"><i style="width:${100 * r.value / max}%"></i></div>
      <b>${format(r.value)}</b></div>`).join('');
  }

  // 由 node tests/landing_evidence.test.cjs --sync 从 data/eval/search_report.json 提取。
  const SEARCH_EVAL = {
    "seed": 2026,
    "nPerGroup": 300,
    "elapsedMin": 30,
    "laterMin": 60,
    "areaKm2": 2,
    "p50Km2": {
      "spm": 1.215,
      "near_to_far": 1.8225
    },
    "hitRate": {
      "spm": 0.8633,
      "near_to_far": 0.9967
    },
    "top3HitRate": 0.03
  };
  function renderSearchEvidence(data) {
    const rows = (pair) => [
      { label: '按概率找', value: pair.spm },
      { label: '由近到远', value: pair.near_to_far, color: 'var(--gt-text-2)' },
    ];
    $('#search-sample').textContent = `合成仿真 · 每组 ${data.nPerGroup} 趟 · 种子 ${data.seed} · 失联 ${data.elapsedMin} 分钟`;
    $('#hit-metric').textContent = `搜 ${data.areaKm2} km² 的命中率`;
    drawBarChart($('#area-chart'), rows(data.p50Km2), Math.ceil(Math.max(...Object.values(data.p50Km2))), (v) => `${v.toFixed(3)} km²`);
    drawBarChart($('#hit-chart'), rows(data.hitRate));
    $('#search-limit').innerHTML = `失联 ${data.laterMin} 分钟后，合成方向组按概率排在前三的分区，命中率只有 <strong>${percentage(data.top3HitRate)}</strong>。`;
    dom.searchEvidence.hidden = false;
  }
  function drawInterval(el, value, lo, hi, max) { if (!el) return; el.innerHTML = `<p><strong>${value.toFixed(1)} 分钟</strong> 中位数</p><div class="interval"><i style="left:${100 * lo / max}%;width:${100 * (hi - lo) / max}%"></i><b style="left:${100 * value / max}%"></b><span style="left:${100 * lo / max}%">${lo.toFixed(1)}</span><span style="left:${100 * hi / max}%">${hi.toFixed(1)}</span></div>`; }
  // 图表数值由 data/eval/eval_report.json 生成于 2026-12-26，页面只携带证据段需要的字段。
  const LANDING_EVAL = {
    escalation: { '800': {
      lost_upgraded: { rate: 0.625 },
      hard_only: {
        lost_upgraded: { rate: 0.4375 },
        delay_vs_baseline_paired_min: { p50: 5.3667, ci95_median: [3.45, 6.75] },
      },
    } },
    threshold_sensitivity: { '800': {
      '35/50': { lost_upgraded: { rate: 0.765 }, normal_upgraded: { rate: 0.145 } },
      '35/60': { lost_upgraded: { rate: 0.625 }, normal_upgraded: { rate: 0.07 } },
      '35/70': { lost_upgraded: { rate: 0.4925 }, normal_upgraded: { rate: 0.0325 } },
    } },
  };
  function applyCapabilities(caps) {
    if (!caps || typeof caps !== 'object') {
      document.querySelectorAll('[data-cap-status]').forEach((el) => { el.textContent = '状态接口暂不可用'; });
      const evidence = $('#capabilityEvidence');
      if (evidence) evidence.textContent = '线上实测台账暂不可用；请以决策链的实时调用记录为准。';
      return;
    }
    const counts = caps.counts || {};
    document.querySelectorAll('[data-cap]').forEach((el) => {
      const k = el.dataset.cap;
      if (k && Object.prototype.hasOwnProperty.call(counts, k) && counts[k] != null) {
        el.textContent = String(counts[k]);
      }
    });
    const groups = Array.isArray(caps.groups) ? caps.groups : [];
    const groupByKey = (key) => groups.find((group) => group && group.key === key);
    const verifiedCount = (key) => {
      const group = groupByKey(key);
      const items = Array.isArray(group?.items) ? group.items : [];
      if (key === 'falcon') {
        return items.reduce((sum, item) => sum + Object.values(item?.apiStatus || {}).filter((api) => api?.verifiedToday === true).length, 0);
      }
      return items.filter((item) => item?.verifiedToday === true).length;
    };
    const evidence = $('#capabilityEvidence');
    if (evidence) {
      const counts = caps.counts || {};
      evidence.textContent = `本实例今日成功调用记录：MCP ${verifiedCount('mcp')}/${counts.mcpWired || 0} 项 · Web ${verifiedCount('web')}/${counts.web || 0} 项 · 猎鹰 ${verifiedCount('falcon')}/${counts.falconApis || 0} 个子接口。JS API 在浏览器端运行，单独检查；接入数量不代表实测成功。`;
    }
    const renderStatus = (name, use, it, key) => {
      const status = it.verified === true ? '已验证' : it.implemented === true ? '已接入' : '状态待核';
      const count = key === 'jsapi' ? '浏览器核验' : `今日成功 ${Number(it.todaySuccesses || 0)} 次`;
      return `<li><b>${esc(name)}</b><span>${esc(use || '')}</span><span class="${it.verifiedToday ? 'verified' : ''}">${status}<br>${count}</span></li>`;
    };
    document.querySelectorAll('[data-cap-status]').forEach((list) => {
      const key = list.dataset.capStatus;
      const items = groupByKey(key)?.items || [];
      list.innerHTML = items.flatMap((it) => {
        if (key !== 'falcon') return renderStatus(it.name, it.use, it, key);
        return Object.entries(it.apiStatus || {}).map(([api, info]) => renderStatus(api, it.name, info, key));
      }).join('') || '<li>状态接口暂不可用</li>';
    });
  }
  function applyModeAndQuota(cfg, quota) {
    if (dom.modeBadge && dom.modeBadgeText) {
      const mode = cfg && cfg.mode === 'live' ? 'live' : 'mock';
      const rec = String(((cfg && cfg.demo) || {}).recordedAt || '').slice(5) || '—';
      dom.modeBadge.className = `live-chip mode ${mode}`;
      dom.modeBadgeText.textContent = mode === 'mock'
        ? `离线回放 · 高德真实数据录制于 ${rec}`
        : '实时 · 高德开放平台';
    }
    if (dom.quotaLedger) {
      const visitor = quota && quota.visitor;
      if (visitor) {
        dom.quotaLedger.title = `本会话实时体验剩余 ${visitor.sessionRemaining ?? visitor.remaining}/${visitor.sessionLimit ?? visitor.limit} 次；同 IP 上限 ${visitor.ipRemaining ?? '?'}/${visitor.ipLimit ?? 200} 次/日（防滥用）`;
      }
      const lg = quota && quota.ledger;
      if (lg && typeof lg === 'object' && ('external_calls' in lg || 'local_decisions' in lg)) {
        const x = Number(lg.external_calls || 0);
        const y = Number(lg.local_decisions || 0);
        const pctRaw = Number(lg.saved_ratio || 0) * 100;
        const z = Math.abs(pctRaw - Math.round(pctRaw)) > 0.05 ? pctRaw.toFixed(1) : String(Math.round(pctRaw));
        dom.quotaLedger.innerHTML = `今日实际调用高德 <b>${x}</b> 次、本地判定 <b>${y}</b> 次、本地判定占比 <b>${z}%</b>`;
        dom.quotaLedger.hidden = false;
      } else {
        dom.quotaLedger.hidden = true;
      }
    }
  }

  function chipLabel(f) {
    switch (f.key) {
      case 'weather': return f.value || '天气';
      case 'battery': return '电量 ' + (f.value || '');
      case 'anchor': { const m = /「(.+?)」/.exec(f.value || ''); return m ? '朝' + m[1] : '记忆锚点'; }
      case 'time': return /夜/.test(f.value || '') ? '夜间' : '黄昏';
      case 'trend': return '持续远离';
      case 'depth': return '越界深度';
      case 'duration': return '围栏外时长';
      case 'still': return '原地滞留';
      default: return f.name || f.key;
    }
  }
  function chipsOf(step) {
    return ((step && step.risk && step.risk.factors) || [])
      .filter((f) => (f.points || 0) >= 1.5)
      .map((f) => ({ key: f.key, label: chipLabel(f), pts: Math.round(f.points) }))
      .sort((x, y) => y.pts - x.pts);
  }

  function prepare(story, cfg) {
    const demo = cfg.demo || {};
    const steps = story && story.ready && Array.isArray(story.steps) ? story.steps : [];
    const a = story && Number.isInteger(story.exit_index) ? story.exit_index : steps.findIndex((s) => s.status !== 'safe');
    const e = story && Number.isInteger(story.escalate_index) ? story.escalate_index : steps.findIndex((s) => s.status === 'escalated');
    const home = parseLL((story && story.home) || demo.home || cfg.origin) || parseLL(DEFAULT_HOME);
    const radius = (story && story.radius) || demo.radius || 800;
    const valid = steps.length > 4 && a >= 2 && e > a && steps.every((s) => parseLL(s.location));
    const recordedRaw = String((story && story.recorded_at) || demo.recordedAt || '').match(/\d{4}-\d{2}-\d{2}/)?.[0] || '';
    const recordedLabel = recordedRaw ? recordedRaw.slice(5).replace('-', '/') : '固定剧本';
    const out = { valid, cfg, demo, home, radius, steps, a, e, captions: DEFAULT_CAPTIONS.slice(),
      homeName: (story && story.home_name) || demo.homeName || '家', weatherText: '', recordedLabel };
    if (!valid) return out;

    // 老人沿真实轨迹前进的节奏：时间 t → 第几个定位点（可以是小数）
    const mid1 = Math.min(a + 1, e - 0.5);
    const mid2 = Math.max(mid1, e - 1);
    out.sKeys = [[0, 0], [T.walk, 0], [T.walkEnd, a - 1], [T.report, a], [T.wri, lerp(a, mid1, 0.3)],
      [T.guide, mid1], [T.predict, mid2], [T.esc, e]];
    out.n = steps.length - 1;
    out.stepS = story.step_s || 90;
    out.c0 = clockSec(steps[0].clock) ?? (17 * 3600 + 38 * 60);
    out.cEsc = clockSec(steps[e].clock) ?? out.c0 + e * out.stepS;
    out.cFound = clockSec(story.found_clock) ?? out.cEsc + 360;
    out.cHome = clockSec(story.home_clock) ?? out.cFound + 540;
    out.exitClock = hhmm(clockSec(steps[a].clock) ?? out.c0 + a * out.stepS);
    const hard = steps.findIndex((s, i) => i > e && s.distance_m >= 2 * radius);
    out.earlyMin = hard > 0 ? Math.round(((clockSec(steps[hard].clock) ?? 0) - out.cEsc) / 60) : null;

    const wx = story.weather || {};
    out.weatherText = wx.weather ? wx.weather + (wx.temperature !== undefined && wx.temperature !== '' ? ' ' + wx.temperature + '℃' : '') : '';
    const profile = story.profile || {};
    out.elderName = profile.name || '王建国';
    out.elderCall = out.elderName.charAt(0) + (profile.gender === '女' ? '奶奶' : '爷爷');
    out.homeName = story.home_name || demo.homeName || '家';
    out.anchors = story.anchors || [];
    out.stations = story.stations || [];

    const pred = ((steps[e].prediction || [])[0]) || ((steps[e - 1].prediction || [])[0]) || {};
    out.focusAnchor = out.anchors.find((x) => x.id === pred.id) || out.anchors[0] || null;
    out.match = pred.match || 0;
    const gA = steps[a].guide || {}, gE = steps[e].guide || {};
    let station = gE.station && gE.landmark_location ? { name: gE.landmark, location: gE.landmark_location } : null;
    if (!station && out.stations.length) {
      station = out.stations.slice().sort((x, y) => haversine(x.location, steps[e].location) - haversine(y.location, steps[e].location))[0];
    }
    out.station = station || { name: '候选驿站', location: steps[e].location };
    out.stationShort = shortName(out.station.name) || '候选驿站';
    out.relText = gA.relative_text || '身后';
    const fam = story.family || {};
    out.voiceWho = fam.name ? `${fam.relation || ''}${fam.name.length > 2 ? fam.name.slice(-2) : fam.name}的声音` : '亲情语音';
    out.walkText = String(gA.text || '').replace(/\s+/g, '');
    out.waitText = String(gE.text || '').replace(/\s+/g, '');
    out.strategy = gA.strategy || '沿回家路线分段引导';
    out.waitStrategy = gE.strategy || '引导进候选驿站等候';
    out.scoreA = (steps[a].risk || {}).score || 0;
    out.labelA = (steps[a].risk || {}).label || '警惕';
    out.scoreE = (steps[e].risk || {}).score || 0;
    steps.forEach((st) => { st._chips = chipsOf(st); });
    out.chipsA = steps[a]._chips;

    const notified = story.notified || [];
    out.vols = (story.volunteers || []).map((v) => Object.assign({}, v, { notified: notified.includes(v.id) }));
    const helperName = (/「(.+?)」/.exec(story.found_by || '') || [])[1];
    const byEta = (x, y) => (x.eta_min ?? 99) - (y.eta_min ?? 99);
    out.helper = out.vols.find((v) => v.name === helperName) || out.vols.filter((v) => v.notified).sort(byEta)[0] || null;
    out.foundBy = story.found_by || (out.helper ? `${out.helper.role}「${out.helper.name}」` : '守护者');
    out.nNotified = out.vols.filter((v) => v.notified).length;
    out.others = out.vols.filter((v) => v.notified && v !== out.helper).sort(byEta);
    out.track = Array.isArray(story.track) ? story.track : [];

    const call = out.elderCall;
    const anchorNames = out.anchors.map((x) => x.name).join('、');
    const focus = out.focusAnchor ? out.focusAnchor.name : '旧地点';
    const early = out.earlyMin ? `，比「2 倍半径」硬规则早 ${out.earlyMin} 分钟` : '';
    const helper = out.helper;
    out.captions = [
      `子女在高德地图上圈出家周边 ${radius} 米安全区，再标出${call}记得的 ${out.anchors.length} 个旧地点：${anchorNames}。`,
      `${hhmm(out.c0)}，${out.weatherText ? out.weatherText + '（' + out.recordedLabel + ' 录制）' : '天色渐暗'}，${call}独自出门散步。安全区内只做本地距离判定：不调接口、不打扰。`,
      `${out.exitClock} 走出 ${radius} 米安全区：猎鹰围栏判定越界，子女端即时收到提醒。`,
      `走失风险指数 WRI 随演示回放逐步研判：持续远离、${out.weatherText ? out.weatherText + '（' + out.recordedLabel + ' 录制）' : '天气'}、黄昏、朝「${focus}」走……合计 ${out.scoreA} 分「${out.labelA}」，启动语音引导。`,
      `沿高德步行回家路线引导：不说东南西北，按${call}自己的前后左右说，一次只给一个指令。`,
      `去向预测：行进方向与「${focus}」吻合 ${out.match}%。WRI 将在${hhmm(out.cEsc)}完成本阶段研判；该提前量仅为固定演示剧本单例，不代表总体效果。停止引导远行，可选择安全候选地点等候家属。`,
      helper
        ? `演示派单给 ${out.nNotified} 位守护者：${helper.name}按估算 ETA 到达候选 POI「${out.stationShort}」附近；人物与响应为模拟，不代表门店或志愿者的真实服务。`
        : DEFAULT_CAPTIONS[6],
      `家属在指挥台通过高德 MCP 生成打车链接，确认叫车后接回${call}；${hhmm(out.cHome)} 平安到家，猎鹰纠偏轨迹留档复盘。`,
    ];
    return out;
  }

  function syncStoryCopy() {
    document.querySelectorAll('[data-demo-duration]').forEach((el) => { el.textContent = `${TOTAL} 秒`; });
    if (!D || !D.valid) return;
    document.querySelectorAll('[data-recorded-at]').forEach((el) => { el.textContent = D.recordedLabel; });
    const focus = D.focusAnchor ? D.focusAnchor.name : '熟悉地点';
    const summaries = [
      `${D.radius} 米安全区 · ${D.anchors.length} 个记忆锚点`,
      `${hhmm(D.c0)} · ${D.weatherText || '黄昏场景'}（${D.recordedLabel}录制）· 区内静默`,
      `${D.exitClock} 越界 · 猎鹰围栏判定`,
      '8 个因子逐步累加 · 当前分值见态势读数',
      `步行回家路线 · 相对方位 · 一次一个指令`,
      `朝「${focus}」方向吻合 ${D.match}% · 风险连续研判`,
      `守护者响应为仿真 · 候选 POI 未签约`,
      '家属确认接回 · 纠偏轨迹留档复盘',
    ];
    dom.steps.forEach((button, index) => {
      const small = button.querySelector('small');
      if (small && summaries[index]) small.textContent = summaries[index];
    });
  }

  // 时间 t → 剧本里的状态
  const phaseAt = (t) => { let p = 0; for (let i = 0; i < PHASES.length; i++) if (t >= PHASES[i].start) p = i; return p; };
  const sAt = (t) => (t < T.esc ? keyed(D.sKeys, t) : D.e);
  const reportIdx = (t) => Math.min(D.e, Math.floor(sAt(t) + 1e-6));
  function recoveryStageAt(t) {
    if (t < T.found) return 'searching';
    if (t < T.taxiCall) return 'offer';
    if (t < T.depart) return 'pending';
    if (t < T.home) return 'ride';
    return 'home';
  }
  function taxiLabelAt(stage) {
    if (stage === 'pending') return '打车链接已生成 <small>等待家属确认（演示）</small>';
    if (stage === 'ride') return '家属接回途中 <small>已确认（演示）</small>';
    return '';
  }
  function statusAt(t) {
    const crossT = T.cross != null ? T.cross : T.report;
    if (t < crossT) return 'safe';
    if (t < T.esc) return 'out';
    if (t < T.found) return 'esc';
    if (t < T.depart) return 'found';
    if (t < T.home) return 'ride';
    return 'home';
  }
  function clockAt(t) {
    if (!D || !D.valid) return 17 * 3600 + 38 * 60 + Math.max(0, t - T.walk) * 60;
    if (t < T.esc) return D.c0 + keyed(D.sKeys, t) * D.stepS;
    const cDepart = D.cFound + 180;              // 演示：找到后约 3 分钟家属确认接回出发
    return keyed([[T.esc, D.cEsc], [T.found, D.cFound], [T.pickup, cDepart], [T.depart, cDepart], [T.home, D.cHome]], t);
  }

  // ── 3D 世界：坐标 ──────────────────────────────────────
  // 以家为原点：x 向东、z 向南，1 单位 = 800/60 米（与守护指挥台的球面距离同一口径）
  const M_PER_DEG = 6371000 * Math.PI / 180;
  let geo = { lon0: 116.4704, lat0: 39.9952, kx: 1, kz: 1 };
  function setOrigin(ll) {
    geo = { lon0: ll[0], lat0: ll[1], kx: M_PER_DEG * Math.cos(ll[1] * Math.PI / 180) * UNIT, kz: M_PER_DEG * UNIT };
  }
  const toW = (v) => { const ll = parseLL(v); return ll ? [(ll[0] - geo.lon0) * geo.kx, -(ll[1] - geo.lat0) * geo.kz] : [0, 0]; };
  const mix2 = (a, b, k) => [lerp(a[0], b[0], k), lerp(a[1], b[1], k)];
  const len2 = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const bearingW = (a, b) => (Math.atan2(b[0] - a[0], -(b[1] - a[1])) * 180 / Math.PI + 360) % 360;   // 0 = 北，顺时针

  function polyline(points) {
    const pts = [];
    // Retain every real sample: sKeys and the visible GPS trail both index the same source points.
    for (const q of points) if (q) pts.push(q);
    if (!pts.length) pts.push([0, 0]);
    const acc = [0];
    for (let i = 1; i < pts.length; i++) acc.push(acc[i - 1] + len2(pts[i - 1], pts[i]));
    return { pts, acc, total: acc[acc.length - 1] };
  }
  function pointAt(pl, d) {                     // → [x, z, 行进方向弧度]
    const { pts, acc, total } = pl;
    if (pts.length < 2) return [pts[0][0], pts[0][1], 0];
    d = clamp(d, 0, total);
    let i = 1;
    while (i < pts.length - 1 && acc[i] < d) i++;
    const a = pts[i - 1], b = pts[i];
    const k = (d - acc[i - 1]) / ((acc[i] - acc[i - 1]) || 1);
    return [lerp(a[0], b[0], k), lerp(a[1], b[1], k), Math.atan2(b[1] - a[1], b[0] - a[0])];
  }
  function cutAt(pl, d) {                       // 折线的前 d 段
    const out = [];
    for (let i = 0; i < pl.pts.length && pl.acc[i] < d; i++) out.push(pl.pts[i]);
    const end = pointAt(pl, d);
    out.push([end[0], end[1]]);
    return out;
  }

  // ── 3D 世界：着色器 ────────────────────────────────────
  const TIME = { value: 0 };                    // 所有材质共用的动画时钟（= 时间轴 t）
  const WPP = { value: 0.1 };                   // 相机焦点处 1 像素 = 多少世界单位（线宽、虚线按像素算）
  const GROUND_VS = `varying vec2 vUv; varying vec3 vWorld;
    void main() { vUv = uv; vec4 w = modelMatrix * vec4(position, 1.0); vWorld = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`;
  // 高德静态地图（浅色）→ 夜间配色：按颜色识别道路 / 主干道 / 绿地 / 水系 / 文字，分别重新着色
  const GROUND_FS = `uniform sampler2D uMap; uniform float uHasMap; uniform float uDusk; uniform vec3 uBg; uniform float uLayer;
    uniform vec2 uFocus; uniform float uFade0; uniform float uFade1;
    varying vec2 vUv; varying vec3 vWorld;
    void main() {
      if (uLayer > 0.5 && uHasMap < 0.5) discard;
      vec2 e2 = abs(vUv - 0.5) * 2.0;
      float edge = max(e2.x, e2.y);
      vec3 col = vec3(0.035, 0.07, 0.125);
      if (uHasMap > 0.5) {
        vec3 c = texture2D(uMap, vUv).rgb;
        float mn = min(c.r, min(c.g, c.b));
        float lum = dot(c, vec3(0.299, 0.587, 0.114));
        float road = smoothstep(0.955, 0.985, mn);
        float block = smoothstep(0.925, 0.945, mn) * (1.0 - road);
        float major = smoothstep(0.26, 0.42, c.r - c.b) * smoothstep(0.82, 0.92, c.r);
        float park = smoothstep(0.04, 0.09, c.g - c.r) * smoothstep(0.1, 0.2, c.g - c.b);
        float water = smoothstep(0.12, 0.24, c.b - c.r) * smoothstep(0.02, 0.08, c.b - c.g);
        float label = (1.0 - smoothstep(0.38, 0.7, lum)) * (1.0 - major);
        col = mix(col, vec3(0.075, 0.13, 0.21), block);
        col = mix(col, vec3(0.045, 0.19, 0.15), park);
        col = mix(col, vec3(0.045, 0.19, 0.34), water);
        col = mix(col, vec3(0.15, 0.25, 0.39), road);
        col = mix(col, mix(vec3(0.22, 0.37, 0.58), vec3(0.48, 0.39, 0.24), uDusk * 0.55), major);
        col = mix(col, vec3(0.52, 0.62, 0.74), label * 0.44);
      } else {
        vec2 q = vWorld.xz / 10.0;
        vec2 g = abs(fract(q - 0.5) - 0.5) / fwidth(q);
        col += vec3(0.04, 0.09, 0.16) * (1.0 - min(min(g.x, g.y), 1.0));
      }
      // Keep road, park and water separation legible after dusk; lift the captured map without flattening contrast.
      col = pow(max(col, vec3(0.0)), vec3(0.92)) * mix(1.08, 0.99, uDusk);
      float fade = smoothstep(uFade0, uFade1, distance(vWorld.xz, uFocus));
      float alpha = 1.0;
      if (uLayer > 0.5) alpha = 1.0 - smoothstep(0.8, 0.98, edge);
      else fade = max(fade, smoothstep(0.72, 0.99, edge));
      gl_FragColor = vec4(mix(col, uBg, fade), alpha);
    }`;
  const LOCAL_VS = `varying vec2 vUv; varying vec3 vLocal;
    void main() { vUv = uv; vLocal = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
  // 安全区地面：半透明圆盘 + 雷达扫描；uReveal 控制从正北顺时针画出
  const DISC_FS = `uniform vec3 uColor; uniform float uOpacity; uniform float uR; uniform float uReveal; uniform float uSweep; uniform float uTime;
    varying vec3 vLocal;
    void main() {
      float r = length(vLocal.xy) / uR;
      float ang = fract(atan(vLocal.x, vLocal.y) / 6.2831853);
      if (ang > uReveal) discard;
      float a = 0.035 + 0.16 * smoothstep(0.55, 1.0, r);
      float x = fract(fract(uTime * 0.11) - ang);
      a += uSweep * pow(1.0 - x, 14.0) * 0.28 * (0.35 + 0.65 * r);
      gl_FragColor = vec4(uColor, a * uOpacity);
    }`;
  const RINGLINE_FS = `uniform vec3 uColor; uniform float uOpacity; uniform float uReveal;
    varying vec3 vLocal;
    void main() {
      float ang = fract(atan(vLocal.x, vLocal.y) / 6.2831853);
      if (ang > uReveal) discard;
      float head = smoothstep(uReveal - 0.03, uReveal, ang) * step(uReveal, 0.999);
      gl_FragColor = vec4(mix(uColor, vec3(1.0), head * 0.7), uOpacity);
    }`;
  // 围栏光墙：竖条纹 + 上扫光带
  const WALL_FS = `uniform vec3 uColor; uniform float uOpacity; uniform float uReveal; uniform float uTime;
    varying vec3 vLocal; varying vec2 vUv;
    void main() {
      float ang = fract(atan(vLocal.x, -vLocal.z) / 6.2831853);
      if (ang > uReveal) discard;
      float h = vUv.y;
      float stripe = 0.72 + 0.28 * step(0.5, fract(ang * 180.0));
      float band = exp(-pow((h - fract(uTime * 0.32)) * 8.0, 2.0)) * 0.4;
      float crest = exp(-pow((h - 0.96) * 34.0, 2.0)) * 0.78;
      float body = (0.08 + 0.16 * h) * stripe + band * (0.55 + 0.45 * h) + crest;
      gl_FragColor = vec4(mix(uColor, vec3(1.0), crest * 0.7), body * uOpacity);
    }`;
  const HALO_FS = `uniform vec3 uColor; uniform float uOpacity; varying vec2 vUv;
    void main() { float d = clamp(distance(vUv, vec2(0.5)) * 2.0, 0.0, 1.0); gl_FragColor = vec4(uColor, uOpacity * pow(1.0 - d, 2.2)); }`;
  const BEAM_FS = `uniform vec3 uColor; uniform float uOpacity; varying vec2 vUv;
    void main() { gl_FragColor = vec4(uColor, uOpacity * pow(1.0 - vUv.y, 1.4)); }`;
  // 线：带状网格（WebGL 线宽恒为 1px，所以用面片画）。uHead/uTail 控制画出的范围，可虚线、可流动
  const RIBBON_VS = `attribute float aDist; attribute float aSide; attribute vec2 aNormal; attribute float aHeight; attribute float aFace; uniform float uWidth; uniform float uScale;
    varying float vDist; varying float vSide; varying float vFace;
    void main() {
      vDist = aDist; vSide = aSide; vFace = aFace;
      vec3 p = position + vec3(aNormal.x, 0.0, aNormal.y) * aSide * uWidth * 0.5 * uScale;
      p.y += aHeight;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
    }`;
  const RIBBON_FS = `uniform vec3 uColor; uniform vec3 uColor2; uniform float uSplit; uniform float uOpacity;
    uniform float uHead; uniform float uTail; uniform float uDash; uniform float uDashLen; uniform float uFlow; uniform float uTime; uniform float uScale;
    varying float vDist; varying float vSide; varying float vFace;
    void main() {
      if (vDist > uHead || vDist < uTail) discard;
      if (uDash > 0.5 && fract(vDist / (uDashLen * uScale) - uTime * uFlow) > 0.55) discard;
      float edge = smoothstep(0.72, 0.98, abs(vSide));
      float head = smoothstep(uHead - 26.0 * uScale, uHead, vDist);
      vec3 c = vDist < uSplit ? uColor : uColor2;
      c *= mix(0.34, 1.0, vFace);
      c = mix(c, vec3(1.0), edge * 0.78 + head * 0.22 * (1.0 - edge));
      float a = uOpacity * mix(0.42, 0.96, vFace) * mix(0.78, 1.0, edge);
      gl_FragColor = vec4(c, a);
    }`;
  // 搜寻扇区：外缘更亮 + 向外扫描的光带
  const FAN_FS = `uniform vec3 uColor; uniform float uOpacity; uniform float uTime; varying float vR;
    void main() {
      float a = 0.08 + 0.24 * smoothstep(0.65, 1.0, vR);
      a += exp(-pow((vR - fract(uTime * 0.45)) * 7.0, 2.0)) * 0.3;
      gl_FragColor = vec4(uColor, a * uOpacity);
    }`;
  const FAN_VS = `attribute float aR; varying float vR;
    void main() { vR = aR; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
  const SNOW_VS = `uniform float uTime; uniform vec3 uCenter; uniform float uBox; uniform float uH; uniform float uSize; uniform float uRef;
    attribute float aSeed; varying float vA;
    void main() {
      float y = mod(position.y * uH - uTime * uH * (0.05 + aSeed * 0.04), uH);
      float x = position.x * uBox + sin(uTime * 0.8 + aSeed * 40.0) * uBox * 0.004;
      vec4 mv = viewMatrix * vec4(uCenter.x + x, y, uCenter.z + position.z * uBox, 1.0);
      gl_PointSize = uSize * (0.55 + aSeed) * (uRef / max(1.0, -mv.z));
      vA = smoothstep(0.0, uH * 0.12, y) * (1.0 - smoothstep(uH * 0.82, uH, y));
      gl_Position = projectionMatrix * mv;
    }`;
  const SNOW_FS = `uniform float uOpacity; varying float vA;
    void main() { float d = length(gl_PointCoord - 0.5); if (d > 0.5) discard; gl_FragColor = vec4(0.9, 0.95, 1.0, smoothstep(0.5, 0.05, d) * vA * uOpacity); }`;
  const ELDER_VS = `varying vec3 vNormal; varying vec3 vViewDir; varying vec3 vWorldPos;
    void main() {
      vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
      vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
      vNormal = normalize(normalMatrix * normal);
      vViewDir = normalize(-mvPos.xyz);
      gl_Position = projectionMatrix * mvPos;
    }`;
  const ELDER_FS = `uniform vec3 uColor; uniform float uTime; uniform float uAlert;
    varying vec3 vNormal; varying vec3 vViewDir; varying vec3 vWorldPos;
    void main() {
      float ndv = abs(dot(normalize(vNormal), normalize(vViewDir)));
      float fresnel = pow(1.0 - ndv, 2.2);
      vec3 core = mix(vec3(0.02, 0.055, 0.125), uColor * 0.24, 0.36);
      float scan = 0.87 + 0.13 * sin(vWorldPos.y * 16.0 - uTime * 3.6);
      float grid = 0.94 + 0.06 * sin(vWorldPos.y * 46.0);
      float band = exp(-pow(fract(vWorldPos.y * 0.24 - uTime * 0.36) - 0.5, 2.0) * 32.0) * 0.28;
      float rim = clamp(fresnel * 1.18 + 0.12 + uAlert * 0.14, 0.0, 1.0);
      vec3 col = mix(core, uColor * 1.42, rim) * scan * grid + uColor * (fresnel * 0.58 + band);
      gl_FragColor = vec4(col, 1.0);
    }`;
  const GLASS_VS = `varying vec3 vNormal; varying vec3 vViewDir; varying vec3 vLocal;
    void main() {
      vLocal = position;
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vNormal = normalize(mat3(modelMatrix) * normal);
      vViewDir = normalize(cameraPosition - wp.xyz);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }`;
  const GLASS_FS = `uniform vec3 uColor; uniform float uOpacity;
    varying vec3 vNormal; varying vec3 vViewDir; varying vec3 vLocal;
    void main() {
      float ndv = abs(dot(normalize(vNormal), normalize(vViewDir)));
      float fresnel = pow(1.0 - ndv, 2.4);
      vec3 core = mix(vec3(0.02, 0.05, 0.11), uColor * 0.2, 0.32);
      float sheen = 0.9 + 0.1 * sin(vLocal.y * 8.0);
      vec3 col = mix(core, uColor * 1.15, fresnel * 0.85) * sheen;
      gl_FragColor = vec4(col, clamp(uOpacity + fresnel * 0.42, 0.22, 0.88));
    }`;
  const RADAR_FS = `uniform vec3 uColor; uniform float uOpacity; uniform float uTime; uniform float uSpeed;
    varying vec2 vUv;
    void main() {
      float r = length(vUv - 0.5) * 2.0;
      if (r > 1.0) discard;
      float w1 = exp(-pow(fract(r * 2.2 - uTime * uSpeed) - 0.15, 2.0) * 90.0);
      float w2 = exp(-pow(fract(r * 2.2 - uTime * uSpeed + 0.5) - 0.15, 2.0) * 90.0) * 0.65;
      float edge = exp(-pow((r - 0.985) * 42.0, 2.0));
      float a = (w1 * 0.9 + w2 * 0.55 + edge * 0.34) * (1.0 - smoothstep(0.78, 1.0, r)) * uOpacity;
      gl_FragColor = vec4(mix(uColor, vec3(1.0), edge * 0.7), a);
    }`;
  const DUST_VS = `uniform float uTime; uniform vec3 uCenter; uniform float uBox; uniform float uH; uniform float uSize; uniform float uRef;
    attribute float aSeed; varying float vA;
    void main() {
      float y = mod(position.y * uH + uTime * uH * (0.014 + aSeed * 0.018), uH);
      float x = position.x * uBox + sin(uTime * 0.45 + aSeed * 31.0) * uBox * 0.015;
      float z = position.z * uBox + cos(uTime * 0.38 + aSeed * 23.0) * uBox * 0.015;
      vec4 mv = viewMatrix * vec4(uCenter.x + x, y, uCenter.z + z, 1.0);
      gl_PointSize = uSize * (0.5 + aSeed * 0.9) * (uRef / max(1.0, -mv.z));
      vA = smoothstep(0.0, uH * 0.18, y) * (1.0 - smoothstep(uH * 0.78, uH, y));
      gl_Position = projectionMatrix * mv;
    }`;
  const DUST_FS = `uniform float uOpacity; varying float vA;
    void main() { float d = length(gl_PointCoord - 0.5); if (d > 0.5) discard; gl_FragColor = vec4(0.45, 0.85, 1.0, smoothstep(0.5, 0.0, d) * vA * uOpacity); }`;

  // ── 3D 世界：构件 ──────────────────────────────────────
  let renderer = null, scene = null, camera = null;
  const W = {};
  const tags = [];

  function shader(fs, uniforms, opts = {}) {
    const params = {
      uniforms, vertexShader: opts.vs || LOCAL_VS, fragmentShader: fs,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: opts.normal ? THREE.NormalBlending : THREE.AdditiveBlending,
    };
    if (opts.derivatives) params.extensions = { derivatives: true };
    return new THREE.ShaderMaterial(params);
  }
  const col = (hex) => new THREE.Color(hex);
  const flat = (mesh, y = 0) => { mesh.rotation.x = -Math.PI / 2; mesh.position.y = y; return mesh; };
  const basic = (hex, opacity = 1) => new THREE.MeshBasicMaterial({ color: hex, transparent: opacity < 1, opacity });
  const standard = (hex, roughness = 0.62, metalness = 0.08, extra = {}) =>
    new THREE.MeshStandardMaterial({ color: hex, roughness, metalness, ...extra });
  function markShadowCasters(root) {
    root.traverse((o) => {
      if (!o.isMesh || o.userData.noShadow) return;
      o.castShadow = true;
      o.receiveShadow = false;
    });
  }
  function mergeStaticMeshes(root) {
    root.updateMatrixWorld(true);
    const batches = new Map(), sources = new Set(), meshes = [];
    const invRoot = root.matrixWorld.clone().invert();
    root.traverse((mesh) => {
      if (mesh.isMesh && !mesh.isSkinnedMesh && !Array.isArray(mesh.material)) meshes.push(mesh);
    });
    for (const mesh of meshes) {
      let geometry = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
      const relative = invRoot.clone().multiply(mesh.matrixWorld);
      geometry.applyMatrix4(relative);
      sources.add(mesh.geometry);
      const material = mesh.material;
      if (!batches.has(material)) batches.set(material, []);
      batches.get(material).push(geometry);
      mesh.parent.remove(mesh);
    }
    batches.forEach((geometries, material) => {
      const attrs = ['position', 'normal', 'uv'].filter((name) => geometries.every((g) => g.getAttribute(name)));
      const merged = new THREE.BufferGeometry();
      for (const name of attrs) {
        const itemSize = geometries[0].getAttribute(name).itemSize;
        const total = geometries.reduce((n, g) => n + g.getAttribute(name).count, 0);
        const values = new Float32Array(total * itemSize);
        let offset = 0;
        for (const g of geometries) {
          const attr = g.getAttribute(name), array = attr.array;
          values.set(array, offset); offset += array.length;
        }
        merged.setAttribute(name, new THREE.BufferAttribute(values, itemSize));
      }
      merged.computeBoundingSphere();
      const combined = new THREE.Mesh(merged, material);
      combined.castShadow = true;
      root.add(combined);
      geometries.forEach((g) => g.dispose());
    });
    sources.forEach((g) => g.dispose());
  }
  function signTexture(text, bg = '#163849', fg = '#f3fffb') {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 128;
    const g = c.getContext('2d');
    g.fillStyle = bg; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = fg;
    g.font = '800 58px "Microsoft YaHei","PingFang SC",sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, c.width / 2, c.height / 2 + 2, c.width - 28);
    const tex = new THREE.CanvasTexture(c);
    tex.encoding = THREE.sRGBEncoding;
    tex.anisotropy = Math.min(4, renderer ? renderer.capabilities.getMaxAnisotropy() : 1);
    return tex;
  }

  function halo(hex, r, y = 0.08) {
    const m = flat(new THREE.Mesh(new THREE.CircleGeometry(r, 48),
      shader(HALO_FS, { uColor: { value: col(hex) }, uOpacity: { value: 0.55 } })), y);
    m.renderOrder = 2;
    return m;
  }
  function beam(hex, h, r = 0.22) {
    const g = new THREE.CylinderGeometry(r, r, h, 12, 1, true);
    g.translate(0, h / 2, 0);
    const m = new THREE.Mesh(g, shader(BEAM_FS, { uColor: { value: col(hex) }, uOpacity: { value: 0.6 } }));
    m.renderOrder = 4;
    return m;
  }
  function pulse(hex) {
    const m = flat(new THREE.Mesh(new THREE.RingGeometry(0.86, 1, 64),
      new THREE.MeshBasicMaterial({ color: hex, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending })), 0.15);
    m.renderOrder = 3;
    return m;
  }
  function setPulse(m, phase, size, strength = 1) {     // phase 0..1 循环：由小到大、由亮到淡
    const k = phase - Math.floor(phase);
    m.scale.setScalar(0.6 + k * size);
    m.material.opacity = strength * (1 - k) * 0.85;
  }

  let _glowTex = null;
  function getGlowTex() {
    if (_glowTex) return _glowTex;
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grad.addColorStop(0, 'rgba(255,255,255,0.95)');
    grad.addColorStop(0.22, 'rgba(255,255,255,0.45)');
    grad.addColorStop(0.55, 'rgba(255,255,255,0.12)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
    _glowTex = new THREE.CanvasTexture(c);
    return _glowTex;
  }
  function glowSprite(hex, scale = 5, opacity = 0.65) {
    const mat = new THREE.SpriteMaterial({
      map: getGlowTex(), color: hex, transparent: true, opacity,
      depthWrite: false, blending: THREE.AdditiveBlending,
    });
    const s = new THREE.Sprite(mat);
    s.scale.setScalar(scale);
    s.renderOrder = 6;
    return s;
  }
  function glassSolid(geo, bodyHex, edgeHex, bodyOpacity = 0.42, edgeOpacity = 0.88) {
    const grp = new THREE.Group();
    const mat = new THREE.ShaderMaterial({
      uniforms: { uColor: { value: col(bodyHex) }, uOpacity: { value: bodyOpacity } },
      vertexShader: GLASS_VS, fragmentShader: GLASS_FS,
      transparent: false, depthWrite: true,
      side: THREE.FrontSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(geo, 22),
      new THREE.LineBasicMaterial({ color: edgeHex, transparent: true, opacity: edgeOpacity })
    );
    grp.add(mesh, edges);
    return grp;
  }
  function radarDisc(hex, r, speed = 0.55, y = 0.09) {
    const m = flat(new THREE.Mesh(new THREE.CircleGeometry(r, 96),
      shader(RADAR_FS, { uColor: { value: col(hex) }, uOpacity: { value: 0.45 }, uTime: TIME, uSpeed: { value: speed } })), y);
    const rim = new THREE.Mesh(new THREE.TorusGeometry(1, 0.045, 7, 64),
      new THREE.MeshBasicMaterial({ color: hex, transparent: true, opacity: 0.7, depthWrite: false, blending: THREE.AdditiveBlending }));
    rim.position.z = 0.025;
    rim.scale.setScalar(r * 0.16);
    rim.renderOrder = 3;
    m.add(rim);
    m.userData.rim = rim;
    m.userData.rimRadius = r;
    m.userData.radarSpeed = speed;
    m.renderOrder = 2;
    return m;
  }
  function updateRadarRim(m, t) {
    if (!m || !m.userData.rim) return;
    const phase = (t * m.userData.radarSpeed) % 1;
    const r = m.userData.rimRadius * (0.14 + phase * 0.78);
    m.userData.rim.scale.setScalar(r);
    m.userData.rim.material.opacity = (1 - phase) * 0.72;
    m.userData.rim.material.color.copy(m.material.uniforms.uColor.value);
  }

  // 程序化老年人模型：约 8 头身（总高 ~3.48），连续肩-胸-腰-下摆外套轮廓、裤管覆盖膝区、修长步态、眼镜/眉弓/耳朵、鸭舌帽、右手拐杖
  function buildElderModel(colorU) {
    const elderMat = new THREE.ShaderMaterial({
      uniforms: { uColor: colorU, uTime: TIME, uAlert: { value: 0 } },
      vertexShader: ELDER_VS, fragmentShader: ELDER_FS,
      transparent: false, depthWrite: true,
      side: THREE.FrontSide,
    });
    elderMat.color = colorU.value; // 兼容 W.elderMat.color 引用
    const accentMat = new THREE.ShaderMaterial({
      uniforms: { uColor: colorU, uTime: TIME, uAlert: { value: 0.35 } },
      vertexShader: ELDER_VS, fragmentShader: ELDER_FS,
      transparent: false, depthWrite: true, side: THREE.FrontSide,
    });
    const rig = new THREE.Group();
    rig.renderOrder = 5;

    // 腿部工厂：连续锥形裤管覆盖膝区（无明显球关节接缝）+ 前掌略扁椭球鞋
    const kneeY = -0.78;
    const trouserProfile = [
      [0.01, -1.69], [0.063, -1.685], [0.068, -1.58], [0.081, -1.29],
      [0.09, -0.96], [0.092, -0.86], [0.094, kneeY], [0.097, -0.70],
      [0.102, -0.58], [0.112, -0.25], [0.116, -0.02], [0.01, -0.02],
    ].map(([r, y]) => new THREE.Vector2(r, y));
    const trouserRest = new THREE.LatheGeometry(trouserProfile, 18);
    trouserRest.scale(0.94, 1, 1.02);

    const shoeGeo = new THREE.SphereGeometry(1, 16, 12);
    const sPos = shoeGeo.attributes.position;
    for (let i = 0; i < sPos.count; i++) {
      let x = sPos.getX(i), y = sPos.getY(i), z = sPos.getZ(i);
      if (y < -0.15) y = -0.15 + (y + 0.15) * 0.22; // 鞋底平贴地面
      if (x > 0) {
        y *= 1 - 0.34 * x;                           // 前掌略扁
        z *= 1 - 0.28 * x * x;                       // 鞋头微收
      }
      sPos.setXYZ(i, x * 0.17, y * 0.064, z * 0.076);
    }
    shoeGeo.computeVertexNormals();
    shoeGeo.computeBoundingBox();

    const makeLeg = (sideZ) => {
      const hip = new THREE.Group();
      hip.position.set(0, 1.72, sideZ);
      const trouser = new THREE.Mesh(trouserRest.clone(), elderMat);
      trouser.frustumCulled = false;
      const knee = new THREE.Group();
      knee.position.y = kneeY;
      const shoe = new THREE.Mesh(shoeGeo, accentMat);
      shoe.position.set(0.055, -hip.position.y - knee.position.y - shoeGeo.boundingBox.min.y, 0);
      knee.add(shoe);
      hip.add(trouser, knee);
      return { hip, knee, shoe, trouser, rest: trouserRest, lastBend: 0 };
    };
    const legL = makeLeg(-0.125);
    const legR = makeLeg(0.125);
    rig.add(legL.hip, legR.hip);

    // 上身脊柱：一条连续 LatheGeometry（下摆 → 腰 → 胸 → 圆润肩线 → 领口）+ 微驼背塑形
    const torso = new THREE.Group();
    torso.position.set(0, 1.92, 0);
    torso.rotation.z = -0.075;

    const coatPts = [
      [0.01, -0.44], [0.325, -0.44], [0.318, -0.28], [0.285, -0.12],
      [0.248, 0.05], [0.258, 0.26], [0.292, 0.50], [0.302, 0.68],
      [0.282, 0.80], [0.222, 0.88], [0.132, 0.94], [0.01, 0.94],
    ].map(([r, y]) => new THREE.Vector2(r, y));
    const coatGeo = new THREE.LatheGeometry(coatPts, 28);
    const cPos = coatGeo.attributes.position;
    for (let i = 0; i < cPos.count; i++) {
      let x = cPos.getX(i), y = cPos.getY(i), z = cPos.getZ(i);
      const hFrac = clamp((y + 0.44) / 1.38);
      x *= 0.74;
      z *= lerp(0.96, 1.15, smooth(hFrac));
      if (y > 0.08) {
        const k = clamp((y - 0.08) / 0.86);
        x += Math.sin(k * Math.PI * 0.55) * 0.022;    // 上身自然微前倾
        if (x < 0) x -= Math.sin(k * Math.PI) * 0.045; // 背微驼轮廓
      }
      cPos.setXYZ(i, x, y, z);
    }
    coatGeo.computeVertexNormals();
    const coat = new THREE.Mesh(coatGeo, elderMat);

    const collar = new THREE.Mesh(new THREE.TorusGeometry(0.142, 0.032, 8, 20), accentMat);
    collar.rotation.x = Math.PI / 2;
    collar.rotation.y = 0.12;
    collar.position.set(0.022, 0.94, 0);
    const trim = new THREE.MeshLambertMaterial({ color: 0x577387 });
    const lining = new THREE.MeshLambertMaterial({ color: 0x344755 });
    const front = (y, z) => {
      let i = 2;
      while (coatPts[i].y < y) i++;
      const a = coatPts[i - 1], b = coatPts[i];
      const radius = lerp(a.x, b.x, span(y, a.y, b.y));
      const width = radius * lerp(0.96, 1.15, smooth((y + 0.44) / 1.38));
      return 0.74 * radius * Math.sqrt(Math.max(0, 1 - (z / width) ** 2))
        + 0.022 * Math.sin(clamp((y - 0.08) / 0.86) * Math.PI * 0.55) + 0.005;
    };
    function coatStrip(rows, material) {
      const vertices = [], indices = [];
      rows.forEach(([y, left, right], i) => {
        vertices.push(front(y, left), y, left, front(y, right), y, right);
        if (i) { const n = i * 2; indices.push(n - 2, n, n - 1, n - 1, n, n + 1); }
      });
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
      geometry.setIndex(indices); geometry.computeVertexNormals();
      torso.add(new THREE.Mesh(geometry, material));
    }
    for (const sign of [-1, 1]) {
      coatStrip([[0.48, 0.009, 0.018], [0.68, 0.042, 0.12], [0.78, 0.07, 0.145], [0.85, 0.096, 0.18], [0.91, 0.1, 0.15]]
        .map(([y, l, r]) => sign > 0 ? [y, l, r] : [y, -r, -l]), trim);
    }
    coatStrip([-0.43, -0.28, -0.12, 0.05, 0.26, 0.50, 0.68, 0.8].map(y => [y, -0.012, 0.012]), lining);
    torso.add(coat, collar);

    // 颈部 + 头部 + 五官/眼镜/耳朵/银发/老人帽
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.086, 0.104, 0.2, 14), elderMat);
    neck.position.set(0.04, 0.98, 0);
    neck.rotation.z = -0.06;
    torso.add(neck);

    const head = new THREE.Group();
    head.position.set(0.075, 1.2, 0);
    const skullGeo = new THREE.SphereGeometry(0.208, 22, 16);
    const kPos = skullGeo.attributes.position;
    for (let i = 0; i < kPos.count; i++) {
      let x = kPos.getX(i), y = kPos.getY(i), z = kPos.getZ(i);
      if (y < 0) {
        const jaw = clamp(-y / 0.208);
        z *= 1 - jaw * 0.22;                        // 下颌收窄
        if (x > 0) x += jaw * 0.024 * (1 - jaw * 0.4); // 下巴微凸
      }
      kPos.setXYZ(i, x * 1.02, y * 1.14, z * 0.89);
    }
    skullGeo.computeVertexNormals();
    const skull = new THREE.Mesh(skullGeo, elderMat);

    // 眉弓、鼻梁、眼镜框、双耳
    const brow = new THREE.Mesh(new THREE.TorusGeometry(0.088, 0.013, 6, 14, Math.PI * 0.72), accentMat);
    brow.rotation.x = Math.PI / 2;
    brow.rotation.z = -Math.PI * 0.36;
    brow.position.set(0.138, 0.062, 0);

    const nose = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.024, 0.072, 8), accentMat);
    nose.position.set(0.212, 0.002, 0);
    nose.rotation.z = 0.24;

    const rimGeo = new THREE.TorusGeometry(0.037, 0.007, 6, 18);
    const rimL = new THREE.Mesh(rimGeo, accentMat);
    rimL.rotation.y = Math.PI / 2;
    rimL.position.set(0.198, 0.022, -0.056);
    const rimR = new THREE.Mesh(rimGeo, accentMat);
    rimR.rotation.y = Math.PI / 2;
    rimR.position.set(0.198, 0.022, 0.056);
    const bridge = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.044, 6), accentMat);
    bridge.rotation.x = Math.PI / 2;
    bridge.position.set(0.202, 0.026, 0);
    const templeGeo = new THREE.CylinderGeometry(0.005, 0.005, 0.16, 6);
    const templeL = new THREE.Mesh(templeGeo, accentMat);
    templeL.rotation.z = Math.PI / 2;
    templeL.position.set(0.115, 0.024, -0.095);
    const templeR = new THREE.Mesh(templeGeo, accentMat);
    templeR.rotation.z = Math.PI / 2;
    templeR.position.set(0.115, 0.024, 0.095);

    const earGeo = new THREE.TorusGeometry(0.034, 0.011, 6, 12, Math.PI * 1.3);
    const earL = new THREE.Mesh(earGeo, elderMat);
    earL.rotation.z = -Math.PI * 0.65;
    earL.position.set(-0.018, -0.012, -0.186);
    const earR = new THREE.Mesh(earGeo, elderMat);
    earR.rotation.z = -Math.PI * 0.65;
    earR.position.set(-0.018, -0.012, 0.186);

    const hair = new THREE.Mesh(
      new THREE.SphereGeometry(0.214, 18, 10, 0, Math.PI * 2, 0, Math.PI * 0.54),
      accentMat
    );
    hair.rotation.z = 0.28;
    hair.position.set(-0.02, 0.02, 0);
    // 经典老年人鸭舌帽（剪影辨识度核心）
    const capCrown = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2), accentMat);
    capCrown.scale.set(1.1, 1, 0.96);
    capCrown.position.set(0.01, 0.205, 0);
    capCrown.rotation.z = -0.08;
    const capBrim = new THREE.Mesh(
      new THREE.SphereGeometry(1, 24, 10),
      accentMat
    );
    capBrim.position.set(0.145, 0.158, 0);
    capBrim.rotation.z = -0.18;
    head.add(skull, brow, nose, rimL, rimR, bridge, templeL, templeR, earL, earR, hair, capCrown, capBrim);
    const skin = new THREE.MeshLambertMaterial({ color: 0xe5b497 });
    for (const part of [neck, skull, nose, earL, earR]) part.material = skin;
    for (const part of [rimL, rimR, bridge, templeL, templeR, brow]) part.material = lining;
    hair.material = new THREE.MeshLambertMaterial({ color: 0xc4c7c5 });
    hair.scale.set(0.89, 0.94, 0.9);
    hair.position.x = -0.033;
    capCrown.scale.set(0.228, 0.113, 0.202); capCrown.position.y = 0.148;
    capBrim.scale.set(0.148, 0.018, 0.179); capBrim.position.set(0.123, 0.147, 0);
    capCrown.material = trim; capBrim.material = lining;
    for (const sign of [-1, 1]) {
      const eye = new THREE.Mesh(new THREE.SphereGeometry(0.011, 10, 8), lining);
      eye.position.set(0.198, 0.025, sign * 0.057); head.add(eye);
    }
    torso.add(head);

    // 连续袖筒几何
    const uArmPts = [
      [0.01, -0.49], [0.066, -0.49], [0.076, -0.26], [0.084, -0.04], [0.065, 0.03], [0.01, 0.05],
    ].map(([r, y]) => new THREE.Vector2(r, y));
    const uArmGeo = new THREE.LatheGeometry(uArmPts, 12);
    const fArmPts = [
      [0.01, -0.44], [0.052, -0.44], [0.062, -0.20], [0.064, 0.0], [0.01, 0.02],
    ].map(([r, y]) => new THREE.Vector2(r, y));
    const fArmGeo = new THREE.LatheGeometry(fArmPts, 12);

    // 左臂
    const armL = new THREE.Group();
    armL.position.set(0.01, 0.80, -0.325);
    const uArmL = new THREE.Mesh(uArmGeo, elderMat);
    const elbowL = new THREE.Group();
    elbowL.position.y = -0.48;
    elbowL.rotation.z = 0.16;
    const fArmL = new THREE.Mesh(fArmGeo, elderMat);
    const handL = new THREE.Mesh(new THREE.SphereGeometry(0.058, 16, 12), accentMat);
    handL.material = skin; handL.scale.set(0.62, 1.32, 0.88);
    handL.position.set(0.012, -0.46, 0);
    const thumbL = new THREE.Mesh(new THREE.SphereGeometry(0.025, 12, 10), accentMat);
    thumbL.material = skin; thumbL.scale.set(1.05, 1.45, 0.9);
    thumbL.position.set(0.038, -0.435, -0.045);
    elbowL.add(fArmL, handL, thumbL);
    armL.add(uArmL, elbowL);
    torso.add(armL);

    // 右臂 + 拐杖
    const armR = new THREE.Group();
    armR.position.set(0.02, 0.80, 0.325);
    const uArmR = new THREE.Mesh(uArmGeo, elderMat);
    const elbowR = new THREE.Group();
    elbowR.position.y = -0.48;
    elbowR.rotation.z = 0.38;
    const fArmR = new THREE.Mesh(fArmGeo, elderMat);
    const handR = new THREE.Mesh(new THREE.SphereGeometry(0.058, 16, 12), accentMat);
    handR.material = skin; handR.scale.set(0.74, 1.1, 0.88);
    handR.position.set(0.012, -0.46, 0);
    const thumbR = new THREE.Mesh(new THREE.SphereGeometry(0.025, 12, 10), accentMat);
    thumbR.material = skin; thumbR.scale.set(1.05, 1.45, 0.9);
    thumbR.position.set(0.038, -0.435, 0.045);

    const canePivot = new THREE.Group();
    canePivot.position.set(0.02, -0.47, 0);
    canePivot.rotation.z = -0.30;
    const caneShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.018, 1.88, 8), accentMat);
    caneShaft.position.y = -0.94;
    const caneHook = new THREE.Mesh(new THREE.TorusGeometry(0.068, 0.022, 8, 14, Math.PI), accentMat);
    caneHook.position.set(-0.068, 0.01, 0);
    const caneTip = new THREE.Mesh(new THREE.SphereGeometry(0.036, 8, 8), accentMat);
    caneTip.position.y = -1.88;
    canePivot.add(caneShaft, caneHook, caneTip);

    elbowR.add(fArmR, handR, thumbR, canePivot);
    armR.add(uArmR, elbowR);
    torso.add(armR);

    rig.add(torso);
    rig.traverse((obj) => { obj.renderOrder = 5; });
    return {
      rig, elderMat, accentMat,
      parts: { coat, torso, head, legL, legR, armL, elbowL, armR, elbowR, canePivot },
    };
  }

  // A single trouser surface spans the joint. Blend its bend across the knee rings.
  function bendTrouser(leg) {
    const bend = leg.knee.rotation.z;
    if (bend === leg.lastBend) return;
    leg.lastBend = bend;
    const rest = leg.rest.attributes, posed = leg.trouser.geometry.attributes;
    const pivot = leg.knee.position.y;
    for (let i = 0; i < rest.position.count; i++) {
      const x = rest.position.getX(i), y = rest.position.getY(i) - pivot;
      if (y >= 0.12) continue;
      const angle = bend * smooth(clamp((0.12 - y) / 0.24));
      const c = Math.cos(angle), s = Math.sin(angle);
      posed.position.setXY(i, c * x - s * y, pivot + s * x + c * y);
      const nx = rest.normal.getX(i), ny = rest.normal.getY(i);
      posed.normal.setXY(i, c * nx - s * ny, s * nx + c * ny);
    }
    posed.position.needsUpdate = true; posed.normal.needsUpdate = true;
  }
  // The ankle counter-rotates so the flat sole stays level. Plant the lower of the two feet.
  function soleHeight(leg) {
    const hip = leg.hip.rotation.z, shin = hip + leg.knee.rotation.z;
    leg.shoe.rotation.z = -shin;
    return leg.hip.position.y + leg.knee.position.y * Math.cos(hip)
      + leg.shoe.position.x * Math.sin(shin) + leg.shoe.position.y * Math.cos(shin)
      + leg.shoe.geometry.boundingBox.min.y;
  }
  function groundFeet(P) {
    W.elderRig.position.y = -Math.min(soleHeight(P.legL), soleHeight(P.legR));
  }
  // 原场景直接输出显示色。只在人物材质上将线性光照结果编码为 sRGB，避免改变底图和 HUD。
  function encodeElderColor(shader) {
    shader.fragmentShader = shader.fragmentShader.replace('#include <encodings_fragment>', 'gl_FragColor = LinearTosRGB(gl_FragColor);');
  }

  async function loadElder() {
    const caps = renderer.capabilities;
    if (caps.maxTextureSize < 1024 || !D.valid) return;
    try {
      if (!THREE.GLTFLoader) {
        await new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.onload = resolve;
          script.onerror = reject;
          script.src = '/web/vendor/GLTFLoader.js';
          document.head.appendChild(script);
        });
      }
      const { scene: root, animations } = await new THREE.GLTFLoader().loadAsync('/web/models/elder.glb');
      const shoe = root.getObjectByName('shoes04Mesh');
      if (!shoe || !shoe.isSkinnedMesh) return;
      if (!caps.floatVertexTextures && caps.maxVertexUniforms < 20 + 4 * shoe.skeleton.bones.length) return;
      const mixer = new THREE.AnimationMixer(root);
      const actions = {};
      for (const name of ['walk', 'look_around', 'check_watch']) {
        const clip = THREE.AnimationClip.findByName(animations, name);
        if (!clip || !(clip.duration > 0)) return;
        actions[name] = mixer.clipAction(clip);
      }
      actions.check_watch.setLoop(THREE.LoopOnce, 1);
      actions.check_watch.clampWhenFinished = true;
      root.traverse((o) => {
        if (!o.isSkinnedMesh) return;
        o.frustumCulled = false;
        o.renderOrder = 5;
        o.castShadow = true;
        o.receiveShadow = false;
        o.material.onBeforeCompile = encodeElderColor;
      });
      const sole = [], pos = shoe.geometry.attributes.position;
      for (let i = 0; i < pos.count; i++) if (pos.getY(i) < 0.04) sole.push(i);
      if (!sole.length) return;
      // 每帧要对鞋底顶点做蒙皮变换，抽稀到 ≤32 个，手机上开销可忽略。
      const stride = Math.ceil(sole.length / 32);
      const soleSample = sole.filter((_, k) => k % stride === 0);
      // 三段动作的站立高度约 2.05，原镜头和标签避让按 3.48 计算。
      root.scale.setScalar(3.48 / 2.05);
      const actor = { root, mixer, actions, shoe, sole: soleSample, point: new THREE.Vector3(), current: null, last: null };
      W.elder.add(root);
      W.elderRig.visible = false;
      W.actor = actor;
      markDirty();
    } catch (err) {
      console.warn('[归途雷达] 人物资源不可用，继续使用几何模型', err);
    }
  }

  function animateActor(t, el, cue) {
    const a = W.actor;
    const name = cue ? 'check_watch' : el.moving ? 'walk' : 'look_around';
    const action = a.actions[name];
    const delta = a.last == null ? 0 : t - a.last;
    const seek = a.last == null || delta < 0 || delta > 0.15 || (!S.playing && delta !== 0);
    if (seek || a.current !== action) {
      if (seek) a.mixer.stopAllAction();
      action.reset().play();
      if (!seek && a.current) action.crossFadeFrom(a.current, 0.4, false);
      a.current = action;
    }
    // 以剧情时间采样，暂停、拖动和 ?t= 截图均可复现。跳过抬腕前的等待段。
    const duration = action.getClip().duration;
    const time = cue ? lerp(1.05, duration - 0.01, span(t, cue.start, cue.end)) : t % duration;
    const dt = seek ? 0 : delta;
    action.time = time - dt;
    a.mixer.update(dt);
    a.last = t;
    a.root.rotation.y = W.elderDir + Math.PI / 2; // 模型 +Z 朝前，地图 +X 朝前
    a.root.position.y = 0;
    W.elder.updateMatrixWorld(true);
    const pos = a.shoe.geometry.attributes.position;
    let bottom = Infinity;
    for (const i of a.sole) {
      a.shoe.boneTransform(i, a.point.fromBufferAttribute(pos, i));
      bottom = Math.min(bottom, a.point.y);
    }
    a.root.position.y = -bottom * a.root.scale.y;
  }

  function animateElder(t, el, st) {
    if (!W.elderRig || !W.elderParts) return;
    const P = W.elderParts;
    // 平滑转向行进方向（+X 朝向，rotation.y = -dir）
    const targetRot = -el.dir;
    if (W.elderDir == null || !S.playing || W.portrait > 0) W.elderDir = targetRot;
    else W.elderDir += shortestAngleDiff(W.elderDir, targetRot) * 0.25;
    W.elderRig.rotation.y = W.elderDir;

    // 疑似走失阶段：步态略迟疑 + 左右张望
    const hesitate = st === 'esc' ? 1 : (t >= T.predict && t < T.inStation ? smooth(span(t, T.predict, T.esc)) : 0);
    const cue = watchCueAt(t);
    const wristRaise = cue
      ? smooth(span(t, cue.start, cue.start + 0.18)) * (1 - smooth(span(t, cue.at + 1.95, cue.end)))
      : 0;
    if (W.actor) animateActor(t, el, cue);
    else animateFallback(t, el, st, P, hesitate, wristRaise);
  }

  function animateFallback(t, el, st, P, hesitate, wristRaise) {
    if (el.moving) {
      const speed = lerp(7.4, 5.0, hesitate);
      const wp = t * speed + (hesitate > 0.2 ? Math.sin(t * 2.1) * 0.25 * hesitate : 0);
      const sw = Math.sin(wp);
      const cw = Math.cos(wp);
      const stride = lerp(0.28, 0.22, hesitate);
      P.legL.hip.rotation.z = sw * stride;
      P.legR.hip.rotation.z = -sw * stride;
      P.legL.knee.rotation.z = -Math.max(0, -cw) * 0.36;
      P.legR.knee.rotation.z = -Math.max(0, cw) * 0.36;
      // 对侧摆臂 + 右手拐杖点地循环
      P.armL.rotation.z = -sw * stride * 0.34 + wristRaise * 0.90;
      P.elbowL.rotation.z = 0.16 + wristRaise * 0.92;
      P.armR.rotation.z = 0.12 + sw * stride * 0.65;
      P.elbowR.rotation.z = 0.38 - Math.max(0, sw) * 0.12;
      P.canePivot.rotation.z = -0.30 - sw * 0.16;
      // 重心起伏与肩部反向扭转
      P.torso.rotation.y = -sw * 0.085;
      P.torso.rotation.x = sw * 0.025;
      P.torso.rotation.z = -0.085 - Math.abs(sw) * 0.018;
    } else {
      // 停住：微呼吸待机
      const breath = Math.sin(t * 2.2);
      P.legL.hip.rotation.z *= 0.82;
      P.legR.hip.rotation.z *= 0.82;
      P.legL.knee.rotation.z *= 0.82;
      P.legR.knee.rotation.z *= 0.82;
      P.armL.rotation.z = breath * 0.022 + wristRaise * 0.90;
      P.elbowL.rotation.z = 0.16 + wristRaise * 0.92;
      P.armR.rotation.z = 0.08 + breath * 0.014;
      P.elbowR.rotation.z = 0.38;
      P.canePivot.rotation.z = -0.32;
      P.torso.rotation.y *= 0.85;
      P.torso.rotation.x *= 0.85;
      P.torso.rotation.z = -0.075 + breath * 0.012;
    }
    groundFeet(P);
    bendTrouser(P.legL); bendTrouser(P.legR);
    // 迟疑张望 vs 自然微动
    if (hesitate > 0.05) {
      P.head.rotation.y = Math.sin(t * 2.1) * 0.44 * hesitate;
      P.head.rotation.x = Math.sin(t * 1.4) * 0.08 * hesitate;
    } else {
      P.head.rotation.y = Math.sin(t * 0.9) * 0.05;
      P.head.rotation.x = 0;
    }
    P.head.rotation.y = lerp(P.head.rotation.y, 0.32, wristRaise);
    P.head.rotation.z = -0.32 * wristRaise;
    P.elbowL.rotation.x = -0.55 * wristRaise;
    W.elderMat.uniforms.uAlert.value = st === 'esc' ? 0.65 + 0.35 * Math.sin(t * 7) : 0;
  }

  function ribbonGeo(pts) {
    const n = pts.length, vertices = n * 4;
    const pos = new Float32Array(vertices * 3), nrm = new Float32Array(vertices * 2);
    const dist = new Float32Array(vertices), side = new Float32Array(vertices);
    const height = new Float32Array(vertices), face = new Float32Array(vertices);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      if (i) acc += len2(pts[i - 1], pts[i]);
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
      let tx = b[0] - a[0], tz = b[1] - a[1];
      const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
      const base = i * 4;
      for (let j = 0; j < 4; j++) {
        const k = base + j;
        pos.set([pts[i][0], 0, pts[i][1]], k * 3);
        nrm.set([-tz, tx], k * 2);
        dist[k] = acc;
        side[k] = (j === 0 || j === 2) ? 1 : -1;
        height[k] = j < 2 ? 0.09 : 0;
        face[k] = j < 2 ? 1 : 0.32;
      }
    }
    const index = [];
    for (let i = 0; i < n - 1; i++) {
      const a = i * 4, b = a + 4;
      index.push(a, a + 1, b, a + 1, b + 1, b);             // illuminated top
      index.push(a, b, a + 2, b, b + 2, a + 2);             // left wall
      index.push(a + 1, a + 3, b + 1, b + 1, a + 3, b + 3); // right wall
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aNormal', new THREE.BufferAttribute(nrm, 2));
    g.setAttribute('aDist', new THREE.BufferAttribute(dist, 1));
    g.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
    g.setAttribute('aHeight', new THREE.BufferAttribute(height, 1));
    g.setAttribute('aFace', new THREE.BufferAttribute(face, 1));
    g.setIndex(index);
    g.computeBoundingSphere();
    return g;
  }
  function ribbonMat(hex, o = {}, width = 3) {
    return new THREE.ShaderMaterial({
      uniforms: {
        uWidth: { value: width }, uScale: WPP,
        uColor: { value: col(hex) }, uColor2: { value: col(o.color2 != null ? o.color2 : hex) }, uSplit: { value: 1e9 },
        uOpacity: { value: 0 }, uHead: { value: 1e9 }, uTail: { value: -1 },
        uDash: { value: o.dash ? 1 : 0 }, uDashLen: { value: o.dashLen || 3 }, uFlow: { value: o.flow || 0 }, uTime: TIME,
      },
      vertexShader: RIBBON_VS, fragmentShader: RIBBON_FS,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: o.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
  }
  function ribbon(points, width, hex, o = {}, y = 0.25) {
    const pl = polyline(points);
    const pts = pl.pts.length > 1 ? pl.pts : [pl.pts[0], [pl.pts[0][0] + 0.01, pl.pts[0][1]]];
    const m = new THREE.Mesh(ribbonGeo(pts), ribbonMat(hex, o, width));
    const depthMaterial = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
    depthMaterial.onBeforeCompile = (shader) => {
      for (const name of ['uWidth', 'uScale', 'uHead', 'uTail', 'uDash', 'uDashLen', 'uFlow', 'uTime']) {
        shader.uniforms[name] = m.material.uniforms[name];
      }
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aSide; attribute vec2 aNormal; attribute float aHeight; attribute float aDist; uniform float uWidth; uniform float uScale; varying float vRibbonDist;')
        .replace('#include <begin_vertex>', 'vec3 transformed = vec3(position); transformed += vec3(aNormal.x, 0.0, aNormal.y) * aSide * uWidth * 0.5 * uScale; transformed.y += aHeight; vRibbonDist = aDist;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vRibbonDist; uniform float uHead; uniform float uTail; uniform float uDash; uniform float uDashLen; uniform float uScale; uniform float uFlow; uniform float uTime;')
        .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (vRibbonDist > uHead || vRibbonDist < uTail) discard; if (uDash > 0.5 && fract(vRibbonDist / (uDashLen * uScale) - uTime * uFlow) > 0.55) discard;');
    };
    m.customDepthMaterial = depthMaterial;
    m.position.y = Math.max(0.04, y - 0.09);
    m.renderOrder = o.order || 3;
    m.frustumCulled = false;
    m.castShadow = true;
    m.receiveShadow = false;
    m.userData.pl = pl;
    scene.add(m);
    return m;
  }
  function segment(hex, width, o = {}, y = 0.3) {   // 两点之间的线，端点每帧可变
    const m = ribbon([[0, 0], [1, 0]], width, hex, o, y);
    const posA = m.geometry.attributes.position, nrmA = m.geometry.attributes.aNormal, distA = m.geometry.attributes.aDist;
    m.userData.set = (a, b) => {
      let tx = b[0] - a[0], tz = b[1] - a[1];
      const l = Math.hypot(tx, tz) || 1e-6; tx /= l; tz /= l;
      for (let k = 0; k < 4; k++) {
        posA.setXYZ(k, a[0], 0, a[1]);
        nrmA.setXY(k, -tz, tx);
      }
      for (let k = 4; k < 8; k++) {
        posA.setXYZ(k, b[0], 0, b[1]);
        nrmA.setXY(k, -tz, tx);
        distA.setX(k, l);
      }
      posA.needsUpdate = true; nrmA.needsUpdate = true; distA.needsUpdate = true;
      m.geometry.computeBoundingSphere();
      m.userData.len = l;
    };
    return m;
  }
  function textSprite(ch, hex) {
    const c = document.createElement('canvas');
    c.width = c.height = 96;
    const g = c.getContext('2d');
    g.fillStyle = 'rgba(5, 12, 26, 0.88)';
    g.beginPath(); g.arc(48, 48, 40, 0, Math.PI * 2); g.fill();
    g.lineWidth = 5; g.strokeStyle = hex; g.stroke();
    g.fillStyle = '#ffffff';
    g.font = '700 46px "PingFang SC","Microsoft YaHei",sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(ch, 48, 52);
    const tex = new THREE.CanvasTexture(c);
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, opacity: 0 }));
    s.renderOrder = 9;
    return s;
  }

  // 场景里的 HTML 标签：按三维坐标投影到屏幕
  function tag(cls, html) {
    const el = document.createElement('div');
    el.className = 'tag ' + cls + ' off';
    dom.tags.appendChild(el);
    const tg = { el, html: null, on: false, shown: null, p: new THREE.Vector3(), pri: 1, w: 0, h: 0 };
    tg.set = (h) => { if (h !== tg.html) { tg.html = h; el.innerHTML = h; tg.w = 0; } return tg; };
    if (html) tg.set(html);
    tags.push(tg);
    return tg;
  }

  function buildWorld() {
    scene = new THREE.Scene();
    scene.background = col(HEX.bg);
    camera = new THREE.PerspectiveCamera(38, 1, 0.5, 4000);
    const R = D.radius * UNIT;
    W.R = R;
    W.H = [0, 0];

    // 地面：录制的高德静态地图（14 级大范围 + 15 级近处叠加，近景更清晰）
    W.groundU = [];
    const layer = (meta, url, overlay) => {
      const ok = !!(meta && meta.bounds);
      if (overlay && !ok) return;
      let gw = 900, gh = 900, gc = [0, 0];
      if (ok) {
        const b = meta.bounds;
        const nw = toW([b.west, b.north]), se = toW([b.east, b.south]);
        gw = se[0] - nw[0]; gh = se[1] - nw[1]; gc = [(nw[0] + se[0]) / 2, (nw[1] + se[1]) / 2];
      }
      const U = {
        uMap: { value: null }, uHasMap: { value: 0 }, uDusk: { value: 0 }, uBg: { value: col(HEX.bg) },
        uLayer: { value: overlay ? 1 : 0 }, uFocus: { value: new THREE.Vector2(0, 0) }, uFade0: { value: 150 }, uFade1: { value: 320 },
      };
      const mat = new THREE.ShaderMaterial({
        uniforms: U, vertexShader: GROUND_VS, fragmentShader: GROUND_FS, extensions: { derivatives: true },
        transparent: overlay, depthWrite: !overlay,
        polygonOffset: !overlay, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      });
      const m = flat(new THREE.Mesh(new THREE.PlaneGeometry(gw, gh), mat), overlay ? 0.02 : 0);
      m.position.x = gc[0]; m.position.z = gc[1];
      if (overlay) m.renderOrder = -1;
      scene.add(m);
      if (!overlay) {
        const shadowReceiver = flat(new THREE.Mesh(new THREE.PlaneGeometry(gw, gh),
          new THREE.ShadowMaterial({ color: 0x020914, opacity: 0.48 })), 0.035);
        shadowReceiver.position.x = gc[0]; shadowReceiver.position.z = gc[1];
        shadowReceiver.receiveShadow = true; shadowReceiver.renderOrder = 0;
        scene.add(shadowReceiver);
      }
      W.groundU.push(U);
      if (ok) {
        new THREE.TextureLoader().load(url, (tex) => {
          tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
          U.uMap.value = tex;
          U.uHasMap.value = 1;
          markDirty();
        }, undefined, () => { /* 底图加载失败：保持网格地面 */ });
      }
    };
    layer(D.demo.basemapWide, '/api/demo/basemap_wide', false);
    layer(D.demo.basemap, '/api/demo/basemap', true);

    // 安全区：圆盘 + 地面圈 + 光墙
    W.zone = new THREE.Group();
    W.discU = { uColor: { value: col(HEX.safe) }, uOpacity: { value: 1 }, uR: { value: R }, uReveal: { value: 0 }, uSweep: { value: 1 }, uTime: TIME };
    W.zone.add(flat(new THREE.Mesh(new THREE.CircleGeometry(R, 160), shader(DISC_FS, W.discU)), 0.06));
    W.lineU = { uColor: { value: col(HEX.safe) }, uOpacity: { value: 1 }, uReveal: { value: 0 } };
    W.zone.add(flat(new THREE.Mesh(new THREE.RingGeometry(R - 0.32, R + 0.32, 256), shader(RINGLINE_FS, W.lineU)), 0.14));
    W.wallU = { uColor: { value: col(HEX.safe) }, uOpacity: { value: 1 }, uReveal: { value: 0 }, uTime: TIME };
    const wallG = new THREE.CylinderGeometry(R, R, 3.2, 200, 1, true);
    wallG.translate(0, 1.6, 0);
    W.wall = new THREE.Mesh(wallG, shader(WALL_FS, W.wallU));
    W.wallTopMat = new THREE.MeshBasicMaterial({ color: HEX.safe, transparent: true, opacity: 0.92, depthWrite: false, blending: THREE.AdditiveBlending });
    W.wallTop = new THREE.Mesh(new THREE.TorusGeometry(R, 0.16, 8, 256), W.wallTopMat);
    W.wallTop.rotation.x = Math.PI / 2; W.wallTop.position.y = 3.2; W.wallTop.renderOrder = 2;
    W.wallBaseMat = new THREE.MeshBasicMaterial({ color: HEX.safe, transparent: true, opacity: 0.72, depthWrite: false, blending: THREE.AdditiveBlending });
    W.wallBase = new THREE.Mesh(new THREE.TorusGeometry(R, 0.12, 6, 256), W.wallBaseMat);
    W.wallBase.rotation.x = Math.PI / 2; W.wallBase.position.y = 0.11; W.wallBase.renderOrder = 2;
    W.zone.add(W.wall, W.wallTop, W.wallBase);
    W.zone.children.forEach((m) => { m.renderOrder = 1; });
    scene.add(W.zone);

    // 家（暗玻璃体 + 边缘发光线框 + 脉冲雷达波纹 + additive 发光）
    W.home = new THREE.Group();
    const homeModel = new THREE.Group();
    homeModel.position.z = -1.55;
    const addHomeBox = (w, h, d, material, x, y, z) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
      m.position.set(x, y, z); homeModel.add(m); return m;
    };
    const homeStone = standard(0x526c71, 0.8, 0.03);
    const homeWall = standard(0x71877f, 0.82, 0.02);
    const homeTrim = standard(0x344c55, 0.48, 0.18);
    const homeRoofMat = standard(0x183947, 0.52, 0.24);
    const homeDoorMat = standard(0x64492e, 0.68, 0.04);
    const homeWindowMat = standard(0xffca72, 0.28, 0.02, { emissive: 0xff9f42, emissiveIntensity: 1.25 });
    const addHomeBoxLabeled = (w, h, d, material, x, y, z) => addHomeBox(w, h, d, material, x, y, z);
    addHomeBoxLabeled(4.0, 0.32, 3.5, homeStone, 0, 0.16, 0);
    addHomeBoxLabeled(3.66, 2.18, 3.06, homeWall, 0, 1.38, 0);
    const roofProfile = new THREE.Shape();
    roofProfile.moveTo(-2.08, 2.42); roofProfile.lineTo(0, 3.92); roofProfile.lineTo(2.08, 2.42); roofProfile.closePath();
    const roofGeo = new THREE.ExtrudeGeometry(roofProfile, { depth: 3.52, bevelEnabled: true, bevelSegments: 2, steps: 1, bevelSize: 0.055, bevelThickness: 0.045 });
    roofGeo.translate(0, 0, -1.76);
    const roof = new THREE.Mesh(roofGeo, homeRoofMat); roof.castShadow = true; homeModel.add(roof);
    const gable = new THREE.Shape();
    gable.moveTo(-1.81, 2.45); gable.lineTo(1.81, 2.45); gable.lineTo(0, 3.73); gable.closePath();
    const gableFront = new THREE.Mesh(new THREE.ShapeGeometry(gable), homeWall); gableFront.position.z = 1.54; homeModel.add(gableFront);
    const gableBack = new THREE.Mesh(new THREE.ShapeGeometry(gable), homeWall); gableBack.position.z = -1.54; gableBack.rotation.y = Math.PI; homeModel.add(gableBack);
    const ridge = new THREE.Mesh(new THREE.CylinderGeometry(0.105, 0.105, 3.56, 12), homeTrim);
    ridge.rotation.x = Math.PI / 2; ridge.position.set(0, 3.82, 0); homeModel.add(ridge);
    addHomeBoxLabeled(0.48, 0.9, 0.52, homeTrim, -1.24, 2.9, -0.55);
    addHomeBoxLabeled(0.86, 1.82, 0.14, homeTrim, 0, 1.15, 1.58);
    const door = addHomeBoxLabeled(0.68, 1.57, 0.08, homeDoorMat, 0, 1.02, 1.67);
    door.castShadow = true;
    const knob = new THREE.Mesh(new THREE.SphereGeometry(0.055, 12, 8), standard(0xe2bd71, 0.24, 0.72));
    knob.position.set(0.22, 1.02, 1.73); homeModel.add(knob);
    for (const x of [-1.06, 1.06]) {
      addHomeBoxLabeled(0.82, 0.96, 0.14, homeTrim, x, 1.6, 1.59);
      addHomeBoxLabeled(0.64, 0.78, 0.06, homeWindowMat, x, 1.6, 1.68);
      addHomeBoxLabeled(0.055, 0.84, 0.045, homeTrim, x, 1.6, 1.72);
      addHomeBoxLabeled(0.68, 0.055, 0.045, homeTrim, x, 1.6, 1.72);
    }
    addHomeBoxLabeled(1.5, 0.13, 0.74, homeRoofMat, 0, 2.28, 1.88);
    for (const x of [-0.62, 0.62]) addHomeBoxLabeled(0.1, 0.74, 0.1, homeTrim, x, 1.94, 2.12);
    addHomeBoxLabeled(1.48, 0.16, 0.6, homeStone, 0, 0.12, 1.95);
    addHomeBoxLabeled(1.22, 0.14, 0.42, homeStone, 0, 0.29, 1.66);
    const porchLampMat = standard(0xffc76b, 0.3, 0.02, { emissive: 0xff9e3b, emissiveIntensity: 1.8 });
    addHomeBoxLabeled(0.16, 0.2, 0.12, porchLampMat, -0.72, 2.08, 1.7);
    const homeSign = new THREE.Mesh(new THREE.PlaneGeometry(0.66, 0.18), new THREE.MeshBasicMaterial({ map: signTexture('\u5bb6', '#243c49', '#fff1c4'), toneMapped: false }));
    homeSign.position.set(0.78, 2.0, 1.73); homeModel.add(homeSign);
    // Side and rear windows break up blank walls in oblique and rear camera views.
    for (const side of [-1, 1]) {
      addHomeBoxLabeled(0.1, 0.92, 1.12, homeTrim, side * 1.84, 1.48, -0.28);
      addHomeBoxLabeled(0.045, 0.68, 0.9, homeWindowMat, side * 1.9, 1.48, -0.28);
      addHomeBoxLabeled(0.045, 0.72, 0.055, homeTrim, side * 1.93, 1.48, -0.28);
      addHomeBoxLabeled(0.14, 0.14, 3.45, homeTrim, side * 1.98, 2.42, -0.02);
    }
    for (const x of [-0.92, 0.92]) {
      addHomeBoxLabeled(0.86, 0.94, 0.1, homeTrim, x, 1.5, -1.56);
      addHomeBoxLabeled(0.66, 0.7, 0.045, homeWindowMat, x, 1.5, -1.62);
      addHomeBoxLabeled(0.045, 0.74, 0.045, homeTrim, x, 1.5, -1.65);
    }
    addHomeBoxLabeled(3.9, 0.14, 0.14, homeTrim, 0, 2.42, -1.62);
    mergeStaticMeshes(homeModel);
    markShadowCasters(homeModel);
    W.homeGlow = glowSprite(HEX.safe, 4.4, 0.24);
    W.homeGlow.position.y = 1.6;
    W.homeHalo = halo(HEX.safe, 5);
    W.homeRadar = radarDisc(HEX.safe, 11, 0.45, 0.09);
    W.homeBeam = beam(HEX.safe, 16);
    W.homePulse = pulse(HEX.safe);
    W.home.add(homeModel, W.homeGlow, W.homeHalo, W.homeRadar, W.homeBeam, W.homePulse);
    scene.add(W.home);

    // Mobile/desktop particle counts are fixed at creation; shadow casters remain limited to the story actors.
    const N = S.mobile ? 480 : 1400, rnd = mulberry32(20261206);
    const sp = new Float32Array(N * 3), seed = new Float32Array(N);
    for (let i = 0; i < N; i++) { sp[i * 3] = rnd() - 0.5; sp[i * 3 + 1] = rnd(); sp[i * 3 + 2] = rnd() - 0.5; seed[i] = rnd(); }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
    sg.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    W.snowU = { uTime: TIME, uCenter: { value: new THREE.Vector3() }, uBox: { value: 200 }, uH: { value: 60 },
      uSize: { value: 2.4 }, uRef: { value: 300 }, uOpacity: { value: 0 } };
    W.snow = new THREE.Points(sg, new THREE.ShaderMaterial({ uniforms: W.snowU, vertexShader: SNOW_VS, fragmentShader: SNOW_FS,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    W.snow.frustumCulled = false;
    W.snow.renderOrder = 10;
    scene.add(W.snow);

    const DN = S.mobile ? 110 : 340;
    const dp = new Float32Array(DN * 3), dseed = new Float32Array(DN);
    for (let i = 0; i < DN; i++) { dp[i * 3] = rnd() - 0.5; dp[i * 3 + 1] = rnd(); dp[i * 3 + 2] = rnd() - 0.5; dseed[i] = rnd(); }
    const dg = new THREE.BufferGeometry();
    dg.setAttribute('position', new THREE.BufferAttribute(dp, 3));
    dg.setAttribute('aSeed', new THREE.BufferAttribute(dseed, 1));
    W.dustU = { uTime: TIME, uCenter: { value: new THREE.Vector3() }, uBox: { value: 220 }, uH: { value: 48 },
      uSize: { value: 3.1 }, uRef: { value: 300 }, uOpacity: { value: 0.48 } };
    W.dust = new THREE.Points(dg, new THREE.ShaderMaterial({ uniforms: W.dustU, vertexShader: DUST_VS, fragmentShader: DUST_FS,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    W.dust.frustumCulled = false;
    W.dust.renderOrder = 9;
    scene.add(W.dust);

    W.tHome = tag('t-home big', `家 <small>${esc(D.homeName)}</small>`);
    W.tRing = tag('t-ring', `安全区 ${D.radius} 米`);
    if (!D.valid) return;

    // 记忆锚点（紫）
    W.anchors = D.anchors.map((a) => {
      const g = new THREE.Group();
      const p = toW(a.location);
      g.position.set(p[0], 0, p[1]);
      const gem = new THREE.Mesh(new THREE.OctahedronGeometry(1.25), basic(HEX.violet));
      const ring = flat(new THREE.Mesh(new THREE.RingGeometry(1.7, 2.05, 48), basic(HEX.violet, 0.8)), 0.12);
      const b = beam(HEX.violet, 22, 0.28);
      g.add(gem, ring, halo(HEX.violet, 4.5), b);
      g.visible = false;
      scene.add(g);
      return { a, g, gem, beam: b, p, tag: tag('t-anchor') };
    });

    // 候选驿站（暗玻璃体 + 边缘发光线框）
    W.stations = D.stations.map((s) => {
      const g = new THREE.Group();
      const p = toW(s.location);
      g.position.set(p[0], 0, p[1]);
      const towardElder = W.P[D.e] || p;
      g.rotation.y = Math.atan2(towardElder[0] - p[0], towardElder[1] - p[1]);
      const model = new THREE.Group();
      const addShopBox = (w, h, d, material, x, y, z) => {
        const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
        m.position.set(x, y, z); model.add(m); return m;
      };
      const shopWall = standard(0x354e56, 0.72, 0.12);
      const shopTrim = standard(0x193842, 0.44, 0.24);
      const shopAccent = standard(0x117a68, 0.4, 0.2, { emissive: 0x063c30, emissiveIntensity: 0.5 });
      const shopGlass = standard(0x9bcbba, 0.22, 0.12, { emissive: 0xffb45c, emissiveIntensity: 0.55 });
      const shopFloor = standard(0x697b77, 0.84, 0.02);
      addShopBox(3.55, 0.3, 2.55, shopFloor, 0, 0.15, 0);
      addShopBox(3.35, 2.28, 2.35, shopWall, 0, 1.38, 0);
      addShopBox(3.82, 0.22, 2.72, shopTrim, 0, 2.56, 0);
      addShopBox(3.82, 0.58, 0.16, shopAccent, 0, 2.17, 1.23);
      const fascia = new THREE.Mesh(new THREE.PlaneGeometry(3.35, 0.36),
        new THREE.MeshBasicMaterial({ map: signTexture('\u5b88\u62a4\u9a7f\u7ad9', '#0b5d51', '#eafff3'), toneMapped: false }));
      fascia.position.set(0, 2.17, 1.32); model.add(fascia);
      addShopBox(3.78, 0.18, 0.78, shopAccent, 0, 1.92, 1.62); // projecting rain canopy
      addShopBox(3.72, 0.1, 0.16, standard(0xe9bb65, 0.35, 0.36), 0, 1.81, 2.02);
      addShopBox(3.02, 1.42, 0.1, shopTrim, -0.1, 1.04, 1.23);
      addShopBox(2.72, 1.18, 0.055, shopGlass, -0.1, 1.05, 1.31);
      addShopBox(0.08, 1.3, 0.07, shopTrim, -0.1, 1.05, 1.36);
      addShopBox(0.62, 1.82, 0.16, shopAccent, 1.25, 1.22, 1.25);
      addShopBox(0.5, 1.66, 0.06, standard(0x24434a, 0.28, 0.2), 1.25, 1.22, 1.35);
      const doorPane = standard(0x8db8ad, 0.2, 0.1, { emissive: 0xffb96b, emissiveIntensity: 0.72 });
      addShopBox(0.34, 1.26, 0.045, doorPane, 1.25, 1.17, 1.39);
      for (let i = 0; i < 6; i++) {
        const shelfColor = [0xd8a95e, 0x6baf91, 0xd16d54][i % 3];
        addShopBox(0.22, 0.24, 0.16, standard(shelfColor, 0.62, 0.02), -1.05 + (i % 3) * 0.42, 0.74 + Math.floor(i / 3) * 0.38, 1.02);
      }
      addShopBox(1.02, 0.16, 0.64, shopFloor, 0.55, 0.1, 1.95);
      // Lit display windows and continuous eaves wrap both side walls and the rear facade.
      for (const side of [-1, 1]) {
        addShopBox(0.08, 0.98, 1.14, shopTrim, side * 1.69, 1.36, -0.08);
        addShopBox(0.04, 0.72, 0.92, shopGlass, side * 1.74, 1.36, -0.08);
        addShopBox(0.04, 0.78, 0.055, shopTrim, side * 1.77, 1.36, -0.08);
        addShopBox(0.08, 0.1, 2.36, shopAccent, side * 1.7, 2.44, -0.02);
      }
      for (const x of [-0.86, 0.86]) {
        addShopBox(0.88, 0.9, 0.08, shopTrim, x, 1.42, -1.2);
        addShopBox(0.66, 0.68, 0.04, shopGlass, x, 1.42, -1.25);
        addShopBox(0.045, 0.72, 0.04, shopTrim, x, 1.42, -1.28);
      }
      addShopBox(3.62, 0.1, 0.1, shopAccent, 0, 2.44, -1.22);
      mergeStaticMeshes(model);
      markShadowCasters(model);
      const h = halo(HEX.safe, 4.2);
      const b = beam(HEX.safe, 12, 0.3);
      const gl = glowSprite(HEX.safe, 3.9, 0.26);
      gl.position.y = 1.6;
      g.add(model, gl, h, b);
      g.visible = false;
      scene.add(g);
      return { s, g, p, halo: h, beam: b, main: D.station && s.name === D.station.name };
    });

    // The retained polyline is also the simulation path: visible trail and elder interpolation share samples and arc lengths.
    W.trail = ribbon(W.walk.pts, 5, HEX.safe, { color2: HEX.warn }, 0.22);
    W.trail.material.uniforms.uSplit.value = W.exitArc;

    // 老人（程序化全息玻璃模型 + additive 发光 Sprite + 地面雷达波纹）
    W.elder = new THREE.Group();
    const elderColorU = { value: col(HEX.cyan) };
    const built = buildElderModel(elderColorU);
    W.elderMat = built.elderMat;
    W.elderRig = built.rig;
    W.elderParts = built.parts;
    markShadowCasters(W.elderRig);
    W.elderGlow = glowSprite(HEX.cyan, 5.2, 0.62);
    W.elderGlow.position.y = 2.05;
    W.elderHalo = halo(HEX.cyan, 4.8, 0.1);
    W.elderRadar = radarDisc(HEX.cyan, 7.2, 0.72, 0.11);
    W.elderBeam = beam(HEX.cyan, 26, 0.15);
    W.elderPulse = [pulse(HEX.cyan), pulse(HEX.cyan)];
    W.elder.add(W.elderRig, W.elderGlow, W.elderHalo, W.elderRadar, W.elderBeam, ...W.elderPulse);
    scene.add(W.elder);

    // 越界冲击波
    W.shock = pulse(HEX.warn);
    W.shock.position.set(W.exitP[0], 0.2, W.exitP[1]);
    scene.add(W.shock);

    // 家 → 老人：距家直线
    W.distLine = segment(HEX.blue, 3, { dash: true, dashLen: 14, flow: 0.6 }, 0.32);
    // 前后左右：按老人自己的朝向
    W.rel = new THREE.Group();
    W.relRing = flat(new THREE.Mesh(new THREE.RingGeometry(5.6, 6.0, 72), basic(0xbfd6ff, 0.5)), 0.2);
    W.relSector = new THREE.Group();
    W.relSector.add(flat(new THREE.Mesh(new THREE.RingGeometry(6.2, 10.5, 24, 1, -Math.PI / 4, Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: HEX.safe, transparent: true, opacity: 0.4, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending })), 0.22));
    W.relWords = ['前', '右', '后', '左'].map((ch) => textSprite(ch, '#7fa8ff'));
    W.rel.add(W.relRing, W.relSector, ...W.relWords);
    W.rel.visible = false;
    scene.add(W.rel);

    // 回家路线（每个上报点的高德步行路线）
    W.routes = {};
    // The visible amber route is built from the exact polyline used by taxiAt().
    W.taxiRoute = ribbon(W.taxiOut.pts, 4.2, HEX.taxi, { dash: true, dashLen: 10, flow: 0.9 }, 0.26);
    W.taxiRoute.visible = false;
    // 去向预测线 → 记忆锚点；引导进驿站的线
    W.predLine = segment(HEX.violet, 3.2, { dash: true, dashLen: 16, flow: 0.8 }, 0.34);
    W.stationLine = segment(HEX.safe, 4, { dash: true, dashLen: 12, flow: 1.2 }, 0.36);

    // 搜寻扇区（升级那一步的扇区）
    const search = D.steps[D.e].search || {};
    if (Array.isArray(search.polygon) && search.polygon.length > 3) {
      const ring = search.polygon.map((q) => toW(q));
      const c = ring[0];
      const rel = ring.map((q) => [q[0] - c[0], q[1] - c[1]]);
      const arc = rel.slice(1, -1);
      const rmax = Math.max(...arc.map((q) => Math.hypot(q[0], q[1]))) || 1;
      const pos = [], aR = [];
      for (let i = 0; i < arc.length - 1; i++) {
        pos.push(0, 0, 0, arc[i][0], 0, arc[i][1], arc[i + 1][0], 0, arc[i + 1][1]);
        aR.push(0, Math.hypot(arc[i][0], arc[i][1]) / rmax, Math.hypot(arc[i + 1][0], arc[i + 1][1]) / rmax);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('aR', new THREE.Float32BufferAttribute(aR, 1));
      W.fanU = { uColor: { value: col(HEX.danger) }, uOpacity: { value: 0 }, uTime: TIME };
      W.fan = new THREE.Mesh(g, shader(FAN_FS, W.fanU, { vs: FAN_VS }));
      W.fan.position.set(c[0], 0.18, c[1]);
      W.fan.renderOrder = 2;
      scene.add(W.fan);
      W.fanEdge = ribbon(rel, 2.4, HEX.danger, { dash: true, dashLen: 12, flow: 0.5 }, 0.3);
      W.fanEdge.position.x = c[0]; W.fanEdge.position.z = c[1];
      const mid = arc[Math.floor(arc.length / 2)];
      W.fanTip = [c[0] + mid[0], c[1] + mid[1]];
      W.search = search;
    }

    // 守护者（青）
    W.vols.forEach((vo) => {
      const g = new THREE.Group();
      g.position.set(vo.p[0], 0, vo.p[1]);
      const ball = new THREE.Mesh(new THREE.SphereGeometry(0.75, 16, 12), basic(HEX.cyan));
      ball.position.y = 0.9;
      const ring = flat(new THREE.Mesh(new THREE.RingGeometry(1.2, 1.45, 40), basic(HEX.cyan, 0.85)), 0.12);
      const b = beam(HEX.cyan, 14, 0.2);
      const pl = pulse(HEX.cyan);
      g.add(ball, ring, halo(HEX.cyan, 3.4), b, pl);
      g.visible = false;
      scene.add(g);
      const line = vo.v.notified ? segment(HEX.cyan, 2.6, { dash: true, dashLen: 12, flow: 1 }, 0.38) : null;
      Object.assign(vo, { g, beam: b, pulse: pl, line, tag: vo.v.notified ? tag('t-vol') : null });
    });

    // 高德打车：沿真实路网开到驿站，再沿回家路线开回家（暗玻璃体 + 边缘发光线框）
    W.taxi = new THREE.Group();
    W.taxiBody = new THREE.Group();
    const taxiBodyMat = standard(0xe0ad18, 0.38, 0.18, { emissive: 0x332300, emissiveIntensity: 0.18 });
    const taxiTrimMat = standard(0x172932, 0.36, 0.26);
    const taxiGlassMat = standard(0x153647, 0.18, 0.48, { emissive: 0x0b2635, emissiveIntensity: 0.25, side: THREE.DoubleSide });
    const taxiMetalMat = standard(0xb8c4c5, 0.3, 0.78);
    const tireMat = standard(0x101820, 0.86, 0.02);
    const lightMat = standard(0xfff0bd, 0.24, 0.04, { emissive: 0xffd37a, emissiveIntensity: 1.35 });
    const redLampMat = standard(0xff3949, 0.28, 0.04, { emissive: 0xff2434, emissiveIntensity: 1.0 });
    const bodyShape = new THREE.Shape();
    bodyShape.moveTo(-2.04, 0.24); bodyShape.lineTo(1.98, 0.24); bodyShape.lineTo(2.08, 0.58);
    bodyShape.lineTo(1.78, 0.92); bodyShape.lineTo(-1.66, 0.92); bodyShape.lineTo(-2.02, 0.7); bodyShape.closePath();
    const carGeo = new THREE.ExtrudeGeometry(bodyShape, { depth: 1.84, bevelEnabled: true, bevelSegments: 3, steps: 1, bevelSize: 0.085, bevelThickness: 0.065, curveSegments: 3 });
    carGeo.translate(0, 0, -0.92);
    const car = new THREE.Mesh(carGeo, taxiBodyMat); W.taxiBody.add(car);
    const cabinShape = new THREE.Shape();
    cabinShape.moveTo(-1.18, 0.86); cabinShape.lineTo(-0.63, 1.67); cabinShape.lineTo(0.7, 1.67);
    cabinShape.lineTo(1.38, 0.86); cabinShape.closePath();
    const cabinGeo = new THREE.ExtrudeGeometry(cabinShape, { depth: 1.52, bevelEnabled: true, bevelSegments: 2, steps: 1, bevelSize: 0.035, bevelThickness: 0.035, curveSegments: 2 });
    cabinGeo.translate(0, 0, -0.76);
    const cabin = new THREE.Mesh(cabinGeo, taxiBodyMat); W.taxiBody.add(cabin);
    const addTaxiBox = (w, h, d, material, x, y, z) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
      m.position.set(x, y, z); W.taxiBody.add(m); return m;
    };
    addTaxiBox(0.16, 0.2, 1.8, taxiTrimMat, 2.04, 0.3, 0);
    addTaxiBox(0.16, 0.2, 1.8, taxiTrimMat, -2.02, 0.3, 0);
    for (const side of [-1, 1]) {
      const z = side * 0.79;
      const rearWindow = new THREE.Mesh(new THREE.ShapeGeometry((() => {
        const sh = new THREE.Shape(); sh.moveTo(-1.02, 0.98); sh.lineTo(-0.57, 1.54); sh.lineTo(-0.08, 1.54); sh.lineTo(-0.08, 0.98); sh.closePath(); return sh;
      })()), taxiGlassMat);
      rearWindow.position.z = z; W.taxiBody.add(rearWindow);
      const frontWindow = new THREE.Mesh(new THREE.ShapeGeometry((() => {
        const sh = new THREE.Shape(); sh.moveTo(0.06, 0.98); sh.lineTo(0.06, 1.54); sh.lineTo(0.64, 1.54); sh.lineTo(1.23, 0.98); sh.closePath(); return sh;
      })()), taxiGlassMat);
      frontWindow.position.z = z; W.taxiBody.add(frontWindow);
      addTaxiBox(0.62, 0.07, 0.035, taxiTrimMat, -0.72, 0.82, side * 0.94);
      addTaxiBox(0.08, 0.12, 0.05, taxiMetalMat, -0.22, 0.64, side * 0.96);
      for (const x of [-1.22, 1.18]) {
        const tire = new THREE.Mesh(new THREE.CylinderGeometry(0.39, 0.39, 0.24, 20), tireMat);
        tire.rotation.x = Math.PI / 2; tire.position.set(x, 0.39, side * 0.91); W.taxiBody.add(tire);
        const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.205, 0.205, 0.255, 16), taxiMetalMat);
        hub.rotation.x = Math.PI / 2; hub.position.copy(tire.position); W.taxiBody.add(hub);
        const hubCap = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.27, 12), taxiTrimMat);
        hubCap.rotation.x = Math.PI / 2; hubCap.position.copy(tire.position); W.taxiBody.add(hubCap);
      }
      addTaxiBox(0.16, 0.2, 0.28, lightMat, 2.04, 0.65, side * 0.58);
      addTaxiBox(0.12, 0.2, 0.28, redLampMat, -2.04, 0.62, side * 0.58);
    }
    const cabinGlassGeo = (verts) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      g.setIndex([0, 1, 2, 0, 2, 3]);
      g.computeVertexNormals();
      return g;
    };
    const windshield = new THREE.Mesh(cabinGlassGeo([
      0.806, 1.639, -0.69, 0.806, 1.639, 0.69, 1.366, 0.979, 0.69, 1.366, 0.979, -0.69, // 沿斜面法向外推 0.06，避开座舱倒角
    ]), taxiGlassMat);
    W.taxiBody.add(windshield);
    const rearGlass = new THREE.Mesh(cabinGlassGeo([
      -0.750, 1.613, -0.69, -0.750, 1.613, 0.69, -1.160, 0.993, 0.69, -1.160, 0.993, -0.69, // 同上
    ]), taxiGlassMat);
    W.taxiBody.add(rearGlass);
    addTaxiBox(0.62, 0.17, 0.48, taxiTrimMat, -0.12, 1.78, 0);
    const taxiSignMat = new THREE.MeshBasicMaterial({ map: signTexture('TAXI', '#d5a71a', '#16212a'), toneMapped: false, side: THREE.DoubleSide });
    const taxiSign = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.13), taxiSignMat);
    taxiSign.position.set(-0.12, 1.79, 0.246); W.taxiBody.add(taxiSign);
    const taxiSignBack = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.13), taxiSignMat);
    taxiSignBack.position.set(-0.12, 1.79, -0.246); taxiSignBack.rotation.y = Math.PI; W.taxiBody.add(taxiSignBack);
    W.taxiGlow = glowSprite(HEX.taxi, 5.2, 0.48);
    W.taxiGlow.position.y = 1.1;
    mergeStaticMeshes(W.taxiBody);
    markShadowCasters(W.taxiBody);
    W.taxi.add(W.taxiBody, halo(HEX.taxi, 4.2, 0.1));
    W.taxi.visible = false;
    scene.add(W.taxi);

    // The visible cyan correction trail reuses the canonical road polyline.
    // Recorded Falcon points remain story data, not a second visual route.
    if (W.walk && W.walk.pts.length > 1) {
      W.track = ribbon(cutAt(W.walk, W.arcAt[D.e]), 4, HEX.cyan, {}, 0.4);
    }

    // 标签
    W.tExit = tag('t-danger', `${esc(D.exitClock)} 越界 <small>猎鹰围栏判定</small>`);
    W.tElder = tag('t-elder big');
    W.tDist = tag('t-ring');
    W.tRel = tag('t-home', '回家方向 = 老人的「身后」');
    W.tSearch = tag('t-danger');
    W.tStation = tag('t-station big', `候选驿站 <small>${esc(D.stationShort)}</small>`);
    W.tTaxi = tag('t-taxi big', `打车链接已生成 <small>家属确认接${esc(D.elderCall)}回家</small>`);
    W.tTrack = tag('t-ring', '猎鹰纠偏轨迹 <small>抽稀去噪</small>');
  }

  // ── 路径与位置（无 WebGL 时 HUD 也要用） ────────────────
  function computePaths() {
    W.H = [0, 0];
    W.R = D.radius * UNIT;
    W.zonePts = [[W.R, 0], [-W.R, 0], [0, W.R], [0, -W.R]];
    W.vols = [];
    W.notifiedPos = [];
    if (!D.valid) {
      T.cross = T.walkEnd;
      PHASES[1].end = T.cross;
      PHASES[2].start = T.cross;
      return;
    }
    W.P = D.steps.map((s) => toW(s.location));
    // Keep report points as the time-axis source, but render movement on the
    // recorded road geometry so the elder stays on the same roads as the map.
    const rawGeometry = ((D.demo || {}).routeToAnchor || {}).geometry;
    const roadGeometry = Array.isArray(rawGeometry)
      ? rawGeometry.map((q) => parseLL(q) ? toW(q) : null)
      : [];
    const aligned = globalThis.LandingRoute && roadGeometry.length > 1
      ? globalThis.LandingRoute.align(W.P, roadGeometry)
      : null;
    if (aligned && aligned.points !== W.P && aligned.distances.length === W.P.length) {
      W.walk = polyline(aligned.points);
      W.reportArc = aligned.distances;
    } else {
      W.walk = polyline(W.P);
      W.reportArc = W.walk.acc.slice();
    }
    // W.arcAt is the cumulative distance for report indices, not the vertex
    // indices of the denser rendered road polyline.
    W.arcAt = W.reportArc;
    // 越界点：在上报点 a-1（圈内）和 a（圈外）之间找与围栏的交点
    const p0 = pointAtTo(W.walk, W.arcAt[D.a - 1], [0, 0, 0]);
    const p1 = pointAtTo(W.walk, W.arcAt[D.a], [0, 0, 0]);
    let lo = 0, hi = 1;
    if (Math.hypot(p0[0], p0[1]) < W.R && Math.hypot(p1[0], p1[1]) >= W.R) {
      for (let k = 0; k < 32; k++) {
        const m = (lo + hi) / 2;
        const q = pointAtTo(W.walk, lerp(W.arcAt[D.a - 1], W.arcAt[D.a], m));
        if (Math.hypot(q[0], q[1]) < W.R) lo = m; else hi = m;
      }
    } else { lo = hi = 0.5; }
    const kc = (lo + hi) / 2;
    W.exitArc = lerp(W.arcAt[D.a - 1], W.arcAt[D.a], kc);
    const exitPoint = pointAtTo(W.walk, W.exitArc);
    W.exitP = [exitPoint[0], exitPoint[1]];
    T.cross = lerp(T.walkEnd, T.report, kc);
    PHASES[1].end = T.cross;
    PHASES[2].start = T.cross;
    W.anchorP = D.anchors.map((a) => toW(a.location));
    const routeEnd = pointAtTo(W.walk, W.arcAt[D.e]);
    W.routeEndP = [routeEnd[0], routeEnd[1]];
    W.focusA = D.focusAnchor ? toW(D.focusAnchor.location) : W.routeEndP;
    W.stationP = toW(D.station.location);
    const pe = W.routeEndP;
    const gap = len2(W.stationP, pe);
    W.doorP = gap > 2.2 ? mix2(W.stationP, pe, 2.2 / gap) : pe;              // 驿站门口
    W.toStation = polyline([pe, W.doorP]);
    W.stationDir = Math.atan2(W.doorP[1] - pe[1], W.doorP[0] - pe[0]);
    const side = gap > 0 ? [-(pe[1] - W.stationP[1]) / gap, (pe[0] - W.stationP[0]) / gap] : [1, 0];
    W.helperDest = [W.doorP[0] + side[0] * 1.9, W.doorP[1] + side[1] * 1.9];
    W.vols = D.vols.map((v) => ({ v, p: toW(v.location), helper: v === D.helper, cur: toW(v.location) }));
    for (let i = 0; i < W.vols.length; i++) {
      if (W.vols[i].v.notified) W.notifiedPos.push([W.vols[i].cur[0], W.vols[i].cur[1]]);
    }
    // Keep taxi and return visuals on the same road path as the elder.
    const routeHome = polyline(cutAt(W.walk, W.arcAt[D.e]).reverse());
    const taxiHomeClearance = 14;
    let parkIndex = -1;
    for (let i = routeHome.pts.length - 1; i >= 0; i--) {
      if (len2(routeHome.pts[i], W.H) >= taxiHomeClearance) { parkIndex = i; break; }
    }
    let taxiHomePts;
    if (parkIndex >= 0 && parkIndex < routeHome.pts.length - 1) {
      const a = routeHome.pts[parkIndex], b = routeHome.pts[parkIndex + 1];
      let lo = 0, hi = 1;
      for (let i = 0; i < 28; i++) {
        const mid = (lo + hi) / 2;
        if (len2(mix2(a, b, mid), W.H) >= taxiHomeClearance) lo = mid; else hi = mid;
      }
      taxiHomePts = cutAt(routeHome, routeHome.acc[parkIndex] + len2(a, b) * lo);
    } else if (parkIndex === routeHome.pts.length - 1) {
      taxiHomePts = routeHome.pts.slice();
    } else {
      const end = routeHome.pts[routeHome.pts.length - 1];
      const prev = routeHome.pts[Math.max(0, routeHome.pts.length - 2)];
      let dx = prev[0] - end[0], dz = prev[1] - end[1];
      const len = Math.hypot(dx, dz) || 1;
      taxiHomePts = routeHome.pts.slice();
      taxiHomePts.push([end[0] + dx / len * taxiHomeClearance, end[1] + dz / len * taxiHomeClearance]);
    }
    W.homeSpot = taxiHomePts[taxiHomePts.length - 1].slice();
    W.elderHomeSpot = [W.H[0] + 5.8, W.H[1] + 2.0];
    W.taxiOut = polyline([W.doorP, ...taxiHomePts]);
    // Replay the approach on the reverse of the exact rendered homebound route.
    W.taxiIn = polyline(W.taxiOut.pts.slice().reverse());
    W.relOffset = { '正前方': 0, '右前方': 45, '右手边': 90, '身后': 180, '左手边': -90, '左前方': -45 }[D.relText] ?? 180;
  }

  function walkD(t) {                           // 老人沿真实轨迹走过的距离（世界单位）
    if (t >= T.esc) return W.arcAt[D.e];
    const s = sAt(t), i = Math.min(Math.floor(s), W.P.length - 2);
    return lerp(W.arcAt[i], W.arcAt[i + 1], s - i);
  }
  function pointAtTo(pl, d, out = [0, 0, 0]) {
    const { pts, acc, total } = pl;
    if (pts.length < 2) { out[0] = pts[0][0]; out[1] = pts[0][1]; out[2] = 0; return out; }
    d = clamp(d, 0, total);
    let i = 1;
    while (i < pts.length - 1 && acc[i] < d) i++;
    const a = pts[i - 1], b = pts[i];
    const k = (d - acc[i - 1]) / ((acc[i] - acc[i - 1]) || 1);
    out[0] = lerp(a[0], b[0], k);
    out[1] = lerp(a[1], b[1], k);
    out[2] = Math.atan2(b[1] - a[1], b[0] - a[0]);
    return out;
  }
  const _taxiBuf = [0, 0, 0];
  function taxiAt(t) {
    if (!D.valid || t < T.taxiCall || t > T.home + 0.8) return null;
    if (t < T.pickup) return pointAtTo(W.taxiIn, easeOut(span(t, T.taxiCall, T.pickup)) * W.taxiIn.total, _taxiBuf);
    if (t < T.depart) return pointAtTo(W.taxiIn, W.taxiIn.total, _taxiBuf);
    return pointAtTo(W.taxiOut, smooth(span(t, T.depart, T.home)) * W.taxiOut.total, _taxiBuf);
  }
  const _elderPos = [0, 0];
  const _elderState = { p: _elderPos, dir: 0, moving: false, visible: false, inTaxi: false };
  function elderAt(t) {
    _elderState.inTaxi = false;
    if (!D.valid) { _elderPos[0] = 0; _elderPos[1] = 0; _elderState.dir = 0; _elderState.moving = false; _elderState.visible = false; return _elderState; }
    if (t < T.esc) {
      const q = pointAtTo(W.walk, walkD(t));
      _elderPos[0] = q[0]; _elderPos[1] = q[1];
      // 用轨迹切线跨过折线拐点，并在二级告警前平滑转向驿站。
      let dir = q[2];
      if (t > T.cross - 1.2 && t < T.cross + 3.8) {
        const before = pointAtTo(W.walk, walkD(t - 0.12));
        const x = before[0], z = before[1]; // pointAtTo 共用缓冲区
        const after = pointAtTo(W.walk, walkD(t + 0.12));
        dir = Math.atan2(after[1] - z, after[0] - x);
      }
      _elderState.dir = dir + shortestAngleDiff(dir, W.stationDir) * smooth(span(t, T.esc - 0.85, T.esc));
      _elderState.moving = t > T.walk && walkD(Math.min(T.esc, t + 0.05)) - walkD(t) > 0.004;
      _elderState.visible = t >= T.walk - 0.3;
      return _elderState;
    }
    if (t < T.pickup) {
      const k = smooth(span(t, T.toStation, T.inStation));
      const q = pointAtTo(W.toStation, k * W.toStation.total);
      _elderPos[0] = q[0]; _elderPos[1] = q[1];
      _elderState.dir = q[2];
      _elderState.moving = k > 0 && k < 1;
      _elderState.visible = true;
      return _elderState;
    }
    if (t < T.home) {
      const q = taxiAt(t);
      _elderPos[0] = q ? q[0] : 0; _elderPos[1] = q ? q[1] : 0;
      _elderState.dir = q ? q[2] : 0;
      _elderState.moving = false;
      _elderState.visible = false;
      _elderState.inTaxi = true;
      return _elderState;
    }
    _elderPos[0] = W.elderHomeSpot[0]; _elderPos[1] = W.elderHomeSpot[1];
    _elderState.dir = Math.PI / 2;
    _elderState.moving = false;
    _elderState.visible = true;
    return _elderState;
  }
  function distAt(t, el) {                      // 每帧只在这里将距家距离取整到米，地图、家属端和手表共用。
    if (!D.valid || t < T.walk) return 0;
    if (t >= T.home) return 0;
    if (t < T.esc) {
      const s = sAt(t), i = Math.min(Math.floor(s), D.steps.length - 2), k = s - i;
      return Math.round(lerp(D.steps[i].distance_m, D.steps[i + 1].distance_m, k));
    }
    const k = D.steps[D.e].distance_m / Math.max(1, len2(W.H, W.P[D.e]) / UNIT);
    return Math.round(len2(W.H, el.p) / UNIT * k);
  }

  // ── 每帧：3D 世界 ──────────────────────────────────────
  const COLOR_KEYS = (on) => {
    const crossT = T.cross != null ? T.cross : T.report;
    return [[0, 'safe'], [crossT - 0.05, 'safe'], [crossT + 0.45, on.out], [T.esc, on.out],
      [T.esc + 0.55, 'esc'], [T.found, 'esc'], [T.found + 0.55, 'found'], [T.home, 'found'], [T.home + 0.55, 'home']];
  };
  function colorAt(keys, t, out) {
    let i = 1;
    while (i < keys.length - 1 && t > keys[i][0]) i++;
    const [t0, c0] = keys[i - 1], [t1, c1] = keys[i];
    return out.copy(c0).lerp(c1, t1 > t0 ? clamp((t - t0) / (t1 - t0)) : 1);
  }
  function setU(mesh, name, v) { mesh.material.uniforms[name].value = v; }

  function updateWorld(t, el, taxi) {
    TIME.value = t;
    const reveal = smooth(span(t, 0.3, 2.6));
    W.discU.uReveal.value = reveal; W.lineU.uReveal.value = reveal; W.wallU.uReveal.value = reveal;
    colorAt(W.zoneKeys, t, W.cTmp);
    W.discU.uColor.value.copy(W.cTmp); W.lineU.uColor.value.copy(W.cTmp); W.wallU.uColor.value.copy(W.cTmp);
    // 安全区圆环呼吸
    const ringBreath = S.reduced ? 1 : 1 + 0.16 * Math.sin(t * 1.9);
    W.lineU.uOpacity.value = ringBreath;
    W.discU.uOpacity.value = S.reduced ? 1 : 0.92 + 0.1 * Math.sin(t * 1.9);
    const alarm = inOut(t, T.esc, T.esc + 0.6, T.found, T.found + 0.6);
    W.wallU.uOpacity.value = (0.85 + 0.55 * alarm) * (S.reduced ? 1 : 0.94 + 0.08 * Math.sin(t * 2.4));
    W.wallTopMat.color.copy(W.cTmp); W.wallBaseMat.color.copy(W.cTmp);
    W.wallTopMat.opacity = 0.72 + alarm * 0.2;
    W.wallBaseMat.opacity = 0.5 + alarm * 0.16;
    const duskG = smooth(span(t, T.walk, T.walk + 3));
    for (const U of W.groundU) {
      U.uDusk.value = duskG;
      U.uFocus.value.set(cam.tx, cam.tz);
      U.uFade0.value = Math.max(140, cam.r);
      U.uFade1.value = Math.max(300, cam.r * 2);
    }
    W.snowU.uOpacity.value = !S.reduced && /雪/.test(D.weatherText || '') ? smooth(span(t, T.walk + 0.5, T.walk + 3)) : 0;
    W.snow.visible = W.snowU.uOpacity.value > 0.01;
    W.snowU.uCenter.value.set(cam.tx, 0, cam.tz);
    W.snowU.uBox.value = clamp(cam.r * 1.5, 120, 900);
    W.snowU.uH.value = clamp(cam.r * 0.55, 40, 320);
    W.snowU.uRef.value = cam.r * S.user.zoom;
    W.snowU.uSize.value = 2.4 * renderer.getPixelRatio();
    if (W.dust) {
      W.dustU.uOpacity.value = S.reduced ? 0 : (S.mobile ? 0.12 : 0.34);
      W.dustU.uCenter.value.set(cam.tx, 0, cam.tz);
      W.dustU.uBox.value = clamp(cam.r * 1.4, 100, 720);
      W.dustU.uH.value = clamp(cam.r * 0.42, 32, 220);
      W.dustU.uRef.value = cam.r * S.user.zoom;
      W.dustU.uSize.value = 3.0 * renderer.getPixelRatio();
    }

    const ms = W.ms;
    W.wall.scale.y = ms;
    W.home.scale.setScalar(ms);
    if (W.rel) W.rel.scale.setScalar(ms);
    // 家：出门前与到家时脉冲 + 地面雷达波纹
    const homeGlow = Math.max(1 - span(t, T.walk, T.walk + 1), smooth(span(t, T.home, T.home + 0.4)));
    setPulse(W.homePulse, t * 0.45, 9, 0.85 * homeGlow);
    setU(W.homeBeam, 'uOpacity', 0.18 + 0.22 * homeGlow);
    if (W.homeGlow) W.homeGlow.material.opacity = 0.14 + 0.14 * homeGlow;
    if (W.homeRadar) { setU(W.homeRadar, 'uOpacity', 0.25 + 0.35 * homeGlow); updateRadarRim(W.homeRadar, t); }
    if (!D.valid) return;

    // 记忆锚点
    const focusHi = Math.max(inOut(t, T.wri, T.wri + 0.5, T.guide, T.guide + 0.5), inOut(t, T.predict, T.predict + 0.5, T.found, T.found + 0.6));
    W.anchors.forEach((A, i) => {
      const k = easeOut(span(t, 2.2 + i * 0.45, 2.7 + i * 0.45));
      A.g.visible = k > 0.001;
      A.g.scale.setScalar(Math.max(0.001, k) * ms);
      A.gem.rotation.y = t * 1.3 + i;
      A.gem.position.y = 2.6 + Math.sin(t * 2 + i) * 0.25;
      const hi = A.a === D.focusAnchor ? focusHi : 0;
      setU(A.beam, 'uOpacity', (t < T.walk ? 0.55 : 0.25) + hi * 0.65);
    });
    // 候选驿站
    const mainHi = inOut(t, T.esc, T.esc + 0.5, T.depart, T.depart + 1);
    W.stations.forEach((St, i) => {
      // 正面取景时，位于镜头与老人之间的驿站图标同步收起。
      const k = easeOut(span(t, T.predict + 0.4 + i * 0.25, T.predict + 0.9 + i * 0.25))
        * (1 - smooth(span(W.portrait, 0.25, 0.72)));
      St.g.visible = k > 0.001;
      St.g.scale.setScalar(Math.max(0.001, k) * ms);
      const hi = St.main ? mainHi : 0;
      setU(St.beam, 'uOpacity', 0.25 + hi * 0.65);
      St.halo.scale.setScalar(1 + hi * (0.45 + 0.15 * Math.sin(t * 5)));
    });

    // 老人（贴图人物或几何回退，风险色由光晕、光束和脉冲表达）
    const pop = Math.min(easeOut(span(t, T.walk - 0.6, T.walk)), t >= T.home ? easeOut(span(t, T.home, T.home + 0.5)) : 1);
    W.elder.visible = el.visible && pop > 0.001;
    W.elder.scale.setScalar(Math.max(0.001, pop) * ms);
    W.elder.position.set(el.p[0], 0, el.p[1]);
    colorAt(W.elderKeys, t, W.cTmp);
    if (!W.actor) W.elderMat.uniforms.uColor.value.copy(W.cTmp);
    W.elderHalo.material.uniforms.uColor.value.copy(W.cTmp);
    W.elderBeam.material.uniforms.uColor.value.copy(W.cTmp);
    if (W.elderRadar) W.elderRadar.material.uniforms.uColor.value.copy(W.cTmp);
    if (W.elderGlow) {
      W.elderGlow.material.color.copy(W.cTmp);
      const gp = 0.62 + 0.14 * Math.sin(t * 4.2);
      const stGlow = { safe: 0.76, out: 0.9, esc: 1.0, found: 0.85, ride: 0.8, home: 0.78 }[statusAt(t)] || 0.76;
      W.elderGlow.material.opacity = stGlow * gp;
      W.elderGlow.scale.setScalar(5.2 + 0.6 * Math.sin(t * 4.2));
    }
    const st = statusAt(t);
    animateElder(t, el, st);
    const pz = { safe: [5, 0.45, 0.5], out: [9, 0.8, 0.8], esc: [15, 1, 1.25], found: [8, 0.7, 0.7], ride: [8, 0.7, 0.7], home: [6, 0.6, 0.55] }[st];
    W.elderPulse.forEach((m, j) => { m.material.color.copy(W.cTmp); setPulse(m, t * pz[2] + j * 0.5, pz[0], pz[1]); });
    setU(W.elderBeam, 'uOpacity', (st === 'esc' ? 0.75 : 0.5) * (1 - W.portrait));
    if (W.elderRadar) { setU(W.elderRadar, 'uOpacity', st === 'esc' ? 0.65 : 0.36); updateRadarRim(W.elderRadar, t); }

    // 轨迹（安全区内绿 → 越界后琥珀）；纠偏轨迹出现后变淡
    setU(W.trail, 'uHead', walkD(t));
    setU(W.trail, 'uOpacity', (t >= T.walk - 0.2 ? 0.95 : 0) * (1 - 0.65 * smooth(span(t, T.trackIn, T.trackIn + 1.5))));
    // 越界冲击波
    if (t >= T.cross && t < T.cross + 1.6) setPulse(W.shock, span(t, T.cross, T.cross + 1.6) * 0.999, 28 * ms, 1);
    else W.shock.material.opacity = 0;
    // 家 → 老人
    const dl = inOut(t, T.report, T.report + 0.5, T.predict, T.predict + 0.6);
    W.distLine.visible = dl > 0.01;
    if (W.distLine.visible) { W.distLine.userData.set(W.H, el.p); setU(W.distLine, 'uOpacity', 0.9 * dl); }

    // 前后左右（按老人自己的朝向）
    const rv = inOut(t, T.guide, T.guide + 0.6, T.predict - 0.4, T.predict + 0.2);
    W.rel.visible = rv > 0.01;
    if (W.rel.visible) {
      W.rel.position.set(el.p[0], 0.05, el.p[1]);
      W.relRing.material.opacity = 0.5 * rv;
      W.relSector.rotation.y = -(el.dir + W.relOffset * Math.PI / 180);
      W.relSector.children[0].material.opacity = 0.42 * rv;
      const lit = { 0: '前', 45: '前', '-45': '前', 90: '右', '-90': '左', 180: '后' }[W.relOffset] || '后';
      W.relWords.forEach((sp, j) => {
        const a = el.dir + j * Math.PI / 2;
        sp.position.set(Math.cos(a) * 8.4, 1.3, Math.sin(a) * 8.4);
        const on = '前右后左'[j] === lit;
        sp.material.opacity = (on ? 1 : 0.5) * rv;
        sp.material.color.setRGB(on ? 0.6 : 1, 1, on ? 0.8 : 1);
        sp.scale.setScalar(on ? 3.6 : 2.8);
      });
    }

    // 回家路线（当前上报点的高德步行路线）
    const ri = reportIdx(t);
    const rvis = inOut(t, T.guide, T.guide + 0.4, T.esc - 0.6, T.esc);
    for (const k in W.routes) W.routes[k].visible = false;
    const geom = W.walk && W.walk.pts.length > 1
      ? cutAt(W.walk, W.arcAt[ri]).reverse()
      : [];
    if (rvis > 0.01 && geom.length > 1) {
      let rm = W.routes[ri];
      if (!rm) rm = W.routes[ri] = ribbon(geom, 4.5, HEX.safe, { dash: true, dashLen: 14, flow: -0.9 }, 0.3);
      rm.visible = true;
      setU(rm, 'uOpacity', 0.95 * rvis);
      setU(rm, 'uHead', rm.userData.pl.total * easeOut(span(t, T.guide, T.guide + 1.8)));
    }

    // 去向预测 → 记忆锚点
    const pv = inOut(t, T.predict, T.predict + 0.6, T.found, T.found + 0.6);
    W.predLine.visible = pv > 0.01;
    if (W.predLine.visible) {
      W.predLine.userData.set(el.p, W.focusA);
      setU(W.predLine, 'uOpacity', 0.85 * pv);
      setU(W.predLine, 'uHead', W.predLine.userData.len * easeOut(span(t, T.predict, T.predict + 1.4)));
    }
    // 搜寻扇区
    if (W.fan) {
      const fv = inOut(t, T.esc - 0.2, T.esc + 0.6, T.found, T.found + 0.8);
      W.fan.visible = W.fanEdge.visible = fv > 0.005;
      W.fanU.uOpacity.value = fv;
      setU(W.fanEdge, 'uOpacity', 0.8 * fv);
      const g = Math.max(0.001, easeOut(span(t, T.esc - 0.2, T.esc + 0.9)));
      W.fan.scale.setScalar(g); W.fanEdge.scale.setScalar(g);
    }
    // 引导进驿站
    const sv = inOut(t, T.esc + 0.3, T.esc + 0.8, T.inStation - 0.3, T.inStation + 0.2);
    W.stationLine.visible = sv > 0.01;
    if (W.stationLine.visible) { W.stationLine.userData.set(el.p, W.doorP); setU(W.stationLine, 'uOpacity', 0.95 * sv); }

    // 守护者：按步行 ETA 赶来（最近的那位在 T.found 到达）
    const helperEta = (D.helper && D.helper.eta_min) || 6;
    const vf = span(t, T.accept, T.found);
    let ni = 0;
    for (let i = 0; i < W.vols.length; i++) {
      const V = W.vols[i];
      if (!V.g) continue;
      const k = easeOut(span(t, T.dispatch - 0.2, T.dispatch + 0.4));
      const fade = V.helper ? 1 - smooth(span(t, T.depart + 0.6, T.depart + 1.4)) : 1 - smooth(span(t, T.found + 0.6, T.found + 1.4));
      const vis = k * fade * (V.v.notified ? 1 : 0.75);
      V.g.visible = vis > 0.01;
      const dest = V.helper ? W.helperDest : W.doorP;
      let px = V.p[0], pz = V.p[1];
      if (V.v.notified && t > T.accept) {
        const frac = V.helper ? smooth(vf) : vf * helperEta / Math.max(helperEta, V.v.eta_min || 20);
        px = lerp(px, dest[0], frac);
        pz = lerp(pz, dest[1], frac);
      }
      V.cur[0] = px; V.cur[1] = pz;
      if (V.v.notified && W.notifiedPos && ni < W.notifiedPos.length) {
        W.notifiedPos[ni][0] = px; W.notifiedPos[ni][1] = pz; ni++;
      }
      V.g.position.set(px, 0, pz);
      V.g.scale.setScalar(Math.max(0.001, vis) * ms);
      setPulse(V.pulse, t * 0.9 + (V.helper ? 0 : 0.35), 6, V.v.notified ? inOut(t, T.dispatch, T.dispatch + 0.3, T.found, T.found + 0.5) : 0);
      setU(V.beam, 'uOpacity', V.v.notified ? 0.55 : 0.2);
      if (V.line) {
        const lv = inOut(t, T.dispatch, T.dispatch + 0.5, T.found - 0.3, T.found + 0.2) * k;
        V.line.visible = lv > 0.01;
        if (V.line.visible) { V.line.userData.set(V.cur, dest); setU(V.line, 'uOpacity', 0.8 * lv); }
      }
    }

    // 高德打车及其同轨迹琥珀色路线带
    W.taxi.visible = !!taxi;
    if (taxi) {
      W.taxi.position.set(taxi[0], 0, taxi[1]);
      W.taxiBody.rotation.y = -taxi[2];
      W.taxi.scale.setScalar(Math.max(0.001, Math.min(easeOut(span(t, T.taxiCall, T.taxiCall + 0.4)), 1 - span(t, T.home + 0.3, T.home + 0.8))) * ms);
    }
    const taxiRouteFade = inOut(t, T.taxiCall, T.taxiCall + 0.25, T.home + 0.25, T.home + 0.8);
    W.taxiRoute.visible = taxiRouteFade > 0.01;
    if (W.taxiRoute.visible) {
      const routeHead = t < T.depart
        ? W.taxiOut.total * (1 - easeOut(span(t, T.taxiCall, T.pickup)))
        : W.taxiOut.total * smooth(span(t, T.depart, T.home));
      setU(W.taxiRoute, 'uOpacity', 0.9 * taxiRouteFade);
      setU(W.taxiRoute, 'uHead', routeHead);
      setU(W.taxiRoute, 'uTail', -1);
    }
    // 猎鹰纠偏轨迹
    if (W.track) {
      const tv = smooth(span(t, T.trackIn, T.trackIn + 0.5));
      W.track.visible = tv > 0.01;
      setU(W.track, 'uOpacity', 0.9 * tv);
      setU(W.track, 'uHead', W.track.userData.pl.total * easeOut(span(t, T.trackIn, T.trackIn + 2.2)));
    }
  }

  // ── 每帧：相机（阶段关键帧 + 呼吸漂移 + 抬腕时正面全身构图） ──
  const cam = { tx: 0, tz: 0, r: 320, phi: 0.85, theta: -0.2, fov: 40, init: false };
  const _camA = { tx: 0, tz: 0, r: 320, phi: 0.85, theta: -0.2, fov: 40 };
  const _camB = { tx: 0, tz: 0, r: 320, phi: 0.85, theta: -0.2, fov: 40 };
  const _camNow = { tx: 0, tz: 0, r: 320, phi: 0.85, theta: -0.2, fov: 40 };
  const _camPrev = { tx: 0, tz: 0, r: 320, phi: 0.85, theta: -0.2, fov: 40 };
  const _camOut = { tx: 0, tz: 0, r: 320, phi: 0.85, theta: -0.2, fov: 40 };
  const _fb = { x0: 0, x1: 0, y0: 0, y1: 0 };
  const _eb = { x0: 0, x1: 0, y0: 0, y1: 0 };
  const _F = { l: 0, r: 0, t: 0, b: 0 };
  const _wd = { l: 0, r: 0, t: 0, b: 0 };
  const _gr = [1, 0], _gf = [0, -1];
  // 相机朝向：站在家这一侧、顺着老人走的方向看（家 → 候选驿站的方位角）
  const baseTheta = () => (D && D.valid && W.stationP ? -bearingW(W.H, W.stationP) * Math.PI / 180 : -0.25);
  const followTheta = (el) => Math.atan2(-Math.cos(el.dir || 0), -Math.sin(el.dir || 0));

  function blendCam(A, B, k, out) {
    out.tx = lerp(A.tx, B.tx, k); out.tz = lerp(A.tz, B.tz, k);
    out.r = lerp(A.r, B.r, k); out.phi = lerp(A.phi, B.phi, k);
    out.theta = A.theta + shortestAngleDiff(A.theta, B.theta) * k;
    out.fov = lerp(A.fov, B.fov, k);
    return out;
  }
  function keyShots(frames, t, out) {
    if (t <= frames[0][0]) return fit(frames[0][1], out);
    for (let i = 1; i < frames.length; i++) {
      const f1 = frames[i], t1 = f1[0];
      if (t <= t1 || i === frames.length - 1) {
        const f0 = frames[i - 1], t0 = f0[0];
        const k = t1 > t0 ? easeInOutCubic(span(t, t0, t1)) : 1;
        return blendCam(fit(f0[1], _camA), fit(f1[1], _camB), k, out);
      }
    }
    return fit(frames[frames.length - 1][1], out);
  }

  function ensureShots() {
    if (W.shots) return W.shots;
    const pEl = [0, 0], b9a = [0, 0], b9b = [0, 0], b6a = [0, 0], b6b = [0, 0], b13a = [0, 0], b13b = [0, 0];
    const m30 = [0, 0], m35 = [0, 0], m60 = [0, 0], pTaxi = [0, 0];
    const focus1a = [b9a, b9b], focus1b = [b6a, b6b], focus1c = [pEl, W.exitP];
    const focus4 = [b13a, b13b];
    const fanExtra = W.fanTip ? [W.fanTip] : [];
    const s6Extra0 = [...W.zonePts, ...W.notifiedPos];
    const s6Extra2 = [W.H, ...W.notifiedPos];
    const s7Focus0 = [W.H, W.doorP];
    const s7Extra0 = [];
    const s7Focus1 = [W.H, W.doorP, W.elderHomeSpot];
    const s7Extra2 = [W.homeSpot, W.elderHomeSpot, [-12, -12], [12, 12]];
    W.shots = {
      pEl, b9a, b9b, b6a, b6b, b13a, b13b, m30, m35, m60, pTaxi, s7Focus0, s7Extra0, s7Focus1,
      fallback: { focus: [W.H], extra: W.zonePts, phi: 0.82, theta: -0.25, pad: 8, fov: 40 },
      phases: [
        [
          [0.0, { focus: W.zonePts, extra: W.anchorP, phi: 0.44, theta: 0, pad: 14, fov: 44 }],
          [2.5, { focus: [W.H], extra: W.zonePts, phi: 0.72, theta: 0, pad: 5, near: true, fov: 40 }],
          [5.0, { focus: W.zonePts, extra: W.anchorP, phi: 0.80, theta: 0, pad: 8, fov: 39 }],
        ],
        [
          [5.0, { focus: focus1a, extra: [W.H], phi: 1.08, theta: 0, minR: 48, pad: 4, fov: 40 }],
          [7.6, { focus: focus1b, phi: 1.15, theta: 0, minR: 34, pad: 3, fov: 42 }],
          [10.0, { focus: focus1c, phi: 1.04, theta: 0, minR: 34, pad: 6, fov: 44 }],
        ],
        [
          [10.0, { focus: [pEl], phi: 0.88, theta: 0.36, pad: 4.5, minR: 42, fov: 42 }],
          [10.42, { focus: [pEl], phi: 0.88, theta: 0.36, pad: 4.5, minR: 42, fov: 42 }],
          [10.95, { focus: [pEl], phi: 0.88, theta: 0.36, pad: 4.5, minR: 42, fov: 42 }],
          [14.0, { focus: [W.H, W.exitP, pEl], phi: 0.86, theta: 0, pad: 15, minR: 105, fov: 40 }],
        ],
        [
          [14.0, { focus: [W.H, pEl], extra: [W.focusA], phi: 0.86, theta: 0, pad: 14, fov: 40 }],
          [16.8, { focus: [W.H, pEl], extra: [W.focusA], phi: 0.80, theta: 0, pad: 14, fov: 39 }],
          [19.5, { focus: [W.H, pEl], extra: [W.focusA], phi: 0.78, theta: 0, pad: 13, fov: 39 }],
        ],
        [
          [19.5, { focus: focus4, extra: [m30], phi: 0.86, theta: 0, minR: 64, pad: 3, fov: 40 }],
          [22.3, { focus: focus4, extra: [m35], phi: 0.76, theta: 0, minR: 60, pad: 3, fov: 38 }],
          [25.0, { focus: focus4, extra: [m35], phi: 0.82, theta: 0, minR: 66, pad: 3, fov: 39 }],
        ],
        [
          [25.0, { focus: [pEl, m60], extra: [W.focusA], phi: 0.86, theta: 0, pad: 12, fov: 39 }],
          [28.0, { focus: [pEl, W.stationP], extra: fanExtra, phi: 0.82, theta: 0, pad: 14, minR: 88, fov: 42 }],
          [30.5, { focus: [pEl, W.stationP], extra: fanExtra, phi: 0.76, theta: 0, pad: 14, minR: 96, fov: 42 }],
        ],
        [
          [30.5, { focus: [W.H, W.doorP, pEl], extra: s6Extra0, phi: 0.70, theta: 0, pad: 16, minR: 132, fov: 43 }],
          [33.6, { focus: [W.H, W.exitP, W.doorP, pEl], extra: s6Extra0, phi: 0.62, theta: 0, pad: 18, minR: 150, fov: 44 }],
          [36.5, { focus: [W.doorP, pEl], extra: s6Extra2, phi: 0.78, theta: 0, pad: 14, minR: 96, fov: 41 }],
        ],
        [
          [36.5, { focus: s7Focus0, extra: s7Extra0, phi: 0.84, theta: 0, pad: 16, fov: 41 }],
          [39.8, { focus: s7Focus1, phi: 0.88, theta: 0, pad: 14, minR: 88, fov: 39 }],
          [43.0, { focus: [W.H], extra: s7Extra2, phi: 0.96, theta: 0, pad: 6, minR: 54, fov: 38 }],
        ],
      ],
    };
    return W.shots;
  }

  function shotAt(i, t, el, taxi, out) {
    const sh = ensureShots();
    const b = baseTheta();
    if (!D.valid) {
      sh.fallback.theta = b + 0.08 * Math.sin(t * 0.15);
      return fit(sh.fallback, out);
    }
    const fth = followTheta(el);
    sh.pEl[0] = el.p[0]; sh.pEl[1] = el.p[1];
    const frames = sh.phases[Math.min(i, 7)];
    switch (i) {
      case 0:
        frames[0][1].theta = b - 0.56;
        frames[1][1].theta = b - 0.30;
        frames[2][1].theta = b - 0.18;
        return keyShots(frames, t, out);
      case 1:
        sh.b9a[0] = el.p[0] - 9; sh.b9a[1] = el.p[1] - 9; sh.b9b[0] = el.p[0] + 9; sh.b9b[1] = el.p[1] + 9;
        sh.b6a[0] = el.p[0] - 6; sh.b6a[1] = el.p[1] - 6; sh.b6b[0] = el.p[0] + 6; sh.b6b[1] = el.p[1] + 6;
        frames[0][1].theta = fth + 0.34;
        frames[1][1].theta = fth + 0.24;
        frames[2][0] = T.cross != null ? T.cross : T.walkEnd;
        frames[2][1].theta = fth + 0.14;
        return keyShots(frames, t, out);
      case 2: {
        const crossT = T.cross != null ? T.cross : T.walkEnd;
        frames[0][0] = crossT; frames[0][1].theta = fth + 0.16;
        frames[1][0] = crossT + 0.42; frames[1][1].theta = fth + 0.14;
        frames[2][0] = crossT + 0.95; frames[2][1].theta = b - 0.04;
        frames[3][1].theta = b + 0.04;
        return keyShots(frames, t, out);
      }
      case 3:
        frames[0][1].theta = b + 0.04;
        frames[1][1].theta = b + 0.14;
        frames[2][1].theta = b + 0.22;
        return keyShots(frames, t, out);
      case 4: {
        const homeAng = Math.atan2(-(W.H[0] - el.p[0]), -(W.H[1] - el.p[1]));
        sh.b13a[0] = el.p[0] - 13; sh.b13a[1] = el.p[1] - 13; sh.b13b[0] = el.p[0] + 13; sh.b13b[1] = el.p[1] + 13;
        sh.m30[0] = lerp(el.p[0], W.H[0], 0.3); sh.m30[1] = lerp(el.p[1], W.H[1], 0.3);
        sh.m35[0] = lerp(el.p[0], W.H[0], 0.35); sh.m35[1] = lerp(el.p[1], W.H[1], 0.35);
        frames[0][1].theta = homeAng - 0.42;
        frames[1][1].theta = homeAng - 0.05;
        frames[2][1].theta = homeAng + 0.30;
        return keyShots(frames, t, out);
      }
      case 5:
        sh.m60[0] = lerp(W.H[0], el.p[0], 0.6); sh.m60[1] = lerp(W.H[1], el.p[1], 0.6);
        frames[0][1].theta = b + 0.14;
        frames[1][1].theta = b + 0.08;
        frames[2][1].theta = b + 0.04;
        return keyShots(frames, t, out);
      case 6:
        frames[0][1].theta = b + 0.02;
        frames[1][1].theta = b - 0.06;
        frames[2][1].theta = b - 0.08;
        return keyShots(frames, t, out);
      default: {
        sh.s7Focus0.length = 2;
        if (taxi) {
          sh.pTaxi[0] = taxi[0]; sh.pTaxi[1] = taxi[1];
          sh.s7Focus0.push(sh.pTaxi);
          sh.s7Focus1[1] = sh.pTaxi;
        } else {
          sh.s7Focus1[1] = W.doorP;
        }
        sh.s7Extra0.length = 0;
        if (t < T.pickup && W.taxiIn && W.taxiIn.pts.length) sh.s7Extra0.push(W.taxiIn.pts[0]);
        frames[0][1].theta = b + 0.04;
        frames[1][1].theta = b - 0.14;
        frames[2][1].theta = b - 0.30;
        return keyShots(frames, t, out);
      }
    }
  }
  function fitBox(pts1, pts2, pad, cph, out) {
    out.x0 = Infinity; out.x1 = -Infinity; out.y0 = Infinity; out.y1 = -Infinity;
    const scan = (pts) => {
      if (!pts) return;
      for (let i = 0; i < pts.length; i++) {
        const q = pts[i];
        if (!q) continue;
        const x = q[0] * _gr[0] + q[1] * _gr[1], y = -(q[0] * _gf[0] + q[1] * _gf[1]) * cph;
        if (x - pad < out.x0) out.x0 = x - pad;
        if (x + pad > out.x1) out.x1 = x + pad;
        if (y - pad * cph < out.y0) out.y0 = y - pad * cph;
        if (y + pad * cph > out.y1) out.y1 = y + pad * cph;
      }
    };
    scan(pts1);
    scan(pts2);
  }
  function bound1(f0, f1, e0, e1, a0, a1, b0, b1) {
    let v = Infinity;
    if (f1 > f0) v = Math.min(v, (a1 - a0) / (f1 - f0));
    if (e1 > f0) v = Math.min(v, (b1 - a0) / (e1 - f0));
    if (f1 > e0) v = Math.min(v, (a1 - b0) / (f1 - e0));
    if (e1 > e0) v = Math.min(v, (b1 - b0) / (e1 - e0));
    return v;
  }
  function pos1(s, f0, f1, e0, e1, a0, a1, b0, b1) {
    const lo = Math.max(a0 - s * f0, b0 - s * e0), hi = Math.min(a1 - s * f1, b1 - s * e1);
    const ideal = (a0 + a1) / 2 - s * (f0 + f1) / 2;
    return lo <= hi ? clamp(ideal, lo, hi) : (lo + hi) / 2;
  }
  function fit(shot, out) {
    const th = shot.theta, ph = shot.phi, cph = Math.cos(ph);
    const fov = shot.fov || 40;
    const tanHalf = Math.tan(fov * Math.PI / 360);
    _gr[0] = Math.cos(th); _gr[1] = -Math.sin(th);
    _gf[0] = -Math.sin(th); _gf[1] = -Math.cos(th);
    const pad = shot.pad == null ? 8 : shot.pad;
    fitBox(shot.focus, null, pad, cph, _fb);
    fitBox(shot.focus, shot.extra, pad, cph, _eb);
    const fr = view.free;
    if (shot.near) {
      _wd.l = -view.w * 0.05; _wd.r = view.w * 1.05; _wd.t = fr.t - 30; _wd.b = fr.b + 10;
    } else {
      _wd.l = view.wide.l; _wd.r = view.wide.r; _wd.t = view.wide.t; _wd.b = view.wide.b;
    }
    _F.l = fr.l + 8; _F.r = fr.r - 8; _F.t = fr.t + 44; _F.b = fr.b - 6;
    const kpx = view.h / (2 * tanHalf);
    let s = Math.min(bound1(_fb.x0, _fb.x1, _eb.x0, _eb.x1, _F.l, _F.r, _wd.l, _wd.r),
      bound1(_fb.y0, _fb.y1, _eb.y0, _eb.y1, _F.t, _F.b, _wd.t, _wd.b));
    s = clamp(s, kpx / 950, kpx / (shot.minR || 55));
    const u = pos1(s, _fb.x0, _fb.x1, _eb.x0, _eb.x1, _F.l, _F.r, _wd.l, _wd.r);
    const v = pos1(s, _fb.y0, _fb.y1, _eb.y0, _eb.y1, _F.t, _F.b, _wd.t, _wd.b);
    const X = (fr.cx - u) / s, Y = (fr.cy - v) / s;
    out.tx = _gr[0] * X - _gf[0] * Y / cph;
    out.tz = _gr[1] * X - _gf[1] * Y / cph;
    out.r = kpx / s * 1.08;
    out.phi = ph;
    out.theta = th;
    out.fov = fov;
    return out;
  }
  function desiredCam(t, el, taxi) {
    const i = phaseAt(t);
    const now = shotAt(i, t, el, taxi, _camNow);
    const blendDur = i === 2 ? 0.35 : 1.1;
    const k = i > 0 ? easeInOutCubic(span(t, PHASES[i].start, PHASES[i].start + blendDur)) : 1;
    if (k >= 1) return now;
    const prev = shotAt(i - 1, t, el, taxi, _camPrev);
    return blendCam(prev, now, k, _camOut);
  }
  // 同源只读表盘复用 /watch；表盘只给老人动作提示，不显示距离数字。
  function updateDial(t, el, size, left, top) {
    const cue = watchCueAt(t), dial = dom.dial;
    show(dial, 'dialVisible', !!cue);
    if (!cue) return;
    if (!dial.src && dial.dataset.src) { dial.src = dial.dataset.src; markDirty(); return; }
    const esc = cue.tier === 2;
    const target = esc ? W.stationP : W.H;
    const distance = esc ? Math.round(len2(el.p, target) / UNIT) : S.elderDistM;
    const angle = bearingW(el.p, target) - 90 - el.dir * 180 / Math.PI;
    const alpha = smooth(inOut(t, cue.start, cue.start + 0.32, cue.end - 0.32, cue.end));
    dial.style.cssText = `left:${left}px;top:${top}px;width:${size}px;height:${size}px;opacity:${alpha}`;
    const render = dial.contentWindow.renderStoryDial;
    if (!render) return;
    const clock = hhmm(clockAt(t)), battery = D.steps[reportIdx(t)].battery;
    const key = `${cue.tier}:${clock}:${battery}:${distance}:${Math.round(angle)}`;
    if (ui.dialKey === key && ui.dialRender === render) return;
    ui.dialKey = key; ui.dialRender = render;
    render({
      clock, battery, angle: Math.round(angle),
      level: esc ? 'escalated' : 'out', label: esc ? '二级告警' : '越界提醒',
      text: esc ? '请到驿站等候家人' : '您已走出安全区',
      sub: esc ? D.stationShort : '家人能看到位置',
    });
  }

  // 字幕替换、手机通知出现和语音逐字换行都会改变 DOM 高度。
  // 按两段剧情各自的最大字幕高度预留空间，在进出镜前后平滑交接给普通构图。
  function portraitFrame(t, shot) {
    // 窄屏字幕已移到沙盘之外，画面内无需再留第二份字幕高度。
    if (!shot || !view.desktop) return view.free;
    const f = view.free, late = shot.tier === 2;
    const reserve = late ? 216 : 114;
    const blend = smooth(inOut(t, shot.at - 1.7, shot.at - 1.1, shot.at + 5.2, shot.at + 6.2));
    const t0 = lerp(f.t, view.safeTop, blend);
    const b = lerp(f.b, Math.max(view.safeTop + 100, view.hudBottom - reserve), blend);
    return { ...f, t: t0, b, h: b - t0, cy: (t0 + b) / 2 };
  }

  function updateCamera(t, el, taxi, dt) {
    const shot = W.cues.find(c => t >= c.at - 1.7 && t <= c.at + 6.2);
    const f = portraitFrame(t, shot);
    const targetOx = view.w / 2 - f.cx;
    const targetOy = view.h / 2 - f.cy;
    const k = shot ? smooth(inOut(t, shot.at - 1.1, shot.at + 0.40, shot.at + 2.22, shot.at + 3.8)) : 0;
    // 自动运镜按剧情时间采样。提前接入关键帧，消除上一帧阻尼与播放帧率的影响。
    const sync = shot ? smooth(inOut(t, shot.at - 1.7, shot.at - 1.1, shot.at + 3.8, shot.at + 4.25)) : 0;
    const vk = view.oxInit && S.playing ? lerp(1 - Math.exp(-dt * 4), 1, sync) : 1;
    view.ox = lerp(view.ox || 0, targetOx, vk);
    view.oy = lerp(view.oy || 0, targetOy, vk);
    view.oxInit = true;

    const normalFrame = view.free, normalWide = view.wide;
    view.free = f;  // fit() 与人物构图共用同一个安全区域
    if (shot) {
      const blend = smooth(inOut(t, shot.at - 1.7, shot.at - 1.1, shot.at + 5.2, shot.at + 6.2));
      view.wide = { ...view.wide, b: lerp(view.wide.b, f.b + 4, blend) };
    }
    const d = desiredCam(t, el, taxi);
    view.free = normalFrame; view.wide = normalWide;
    const crossT = T.cross != null ? T.cross : T.report;
    const userControlling = !!S.drag || S.user.lockOrbit || S.user.idle < 2.2;
    if (userControlling && cam.init) {
      S.user.autoBlend = 0;
    } else {
      S.user.autoBlend = cam.init ? easeInOutCubic(span(S.user.idle, 2.2, 4.6)) : 1;
      const rate = (phaseAt(t) === 2 && t < crossT + 1.0) ? 6.5 : 3.0;
      const damping = cam.init && S.playing ? lerp(1 - Math.exp(-dt * rate), 1, sync) * S.user.autoBlend : 1;
      cam.tx = lerp(cam.tx, d.tx, damping);
      cam.tz = lerp(cam.tz, d.tz, damping);
      cam.r = lerp(cam.r, d.r, damping);
      cam.phi = lerp(cam.phi, d.phi, damping);
      cam.fov = lerp(cam.fov, d.fov, damping);
      cam.theta = cam.init ? cam.theta + shortestAngleDiff(cam.theta, d.theta) * damping : d.theta;
    }
    cam.init = true;

    const driftScale = (S.reduced ? 0.12 : 1) * S.user.autoBlend;
    const breathTh = Math.cos(t * 0.42) * 0.018 * driftScale;
    const breathPh = Math.sin(t * 0.55) * 0.014 * driftScale;
    const breathR = Math.sin(t * 0.65) * 1.3 * driftScale;

    // 跟随阶段低频小幅手持噪声 (<0.3)
    let nx = 0, nz = 0;
    if (!S.reduced && !S.mobile && phaseAt(t) === 1 && S.user.autoBlend > 0.3) {
      nx = (Math.sin(t * 1.9) * 0.16 + Math.sin(t * 3.1) * 0.08) * S.user.autoBlend;
      nz = (Math.cos(t * 1.7) * 0.16 + Math.cos(t * 2.9) * 0.07) * S.user.autoBlend;
    }
    const baseTh = cam.theta + S.user.theta + breathTh;
    const basePh = clamp(cam.phi + S.user.phi + breathPh, 0.28, 1.32);
    const baseR = (cam.r + breathR) * S.user.zoom;
    const size = Math.round(Math.min(232, f.w * 0.48, f.h * 0.92));
    const cx = (f.l + f.r - size) / 2;
    const cy = f.cy;
    updateDial(t, el, size, f.r - size, cy - size / 2);
    W.portrait = k;
    dom.tags.style.opacity = String(1 - smooth(span(k, 0.15, 0.68)));
    // 绕人物走圆弧，半径按比例变化。正面方向为地图平面上的 (cos(dir), sin(dir))。
    const front = Math.PI / 2 - el.dir;
    const th = baseTh + shortestAngleDiff(baseTh, front) * k;
    const ph = lerp(basePh, 1.49, k);
    camera.fov = lerp(clamp(cam.fov, 32, 52), 36, k);
    const pixels = Math.max(1, Math.min(f.h * 0.80, (f.w - size) * 1.95));
    const radius = 3.48 * view.h / (2 * pixels * Math.tan(36 * Math.PI / 360));
    const r = baseR * Math.pow(radius / baseR, k);
    // 地图焦点与人物可相距几十个世界单位。先锁住人物再绕拍，拉远后再交回地图焦点。
    const mapWeight = (r / baseR) * Math.pow(1 - k, 3);
    const tx = lerp(el.p[0], cam.tx + nx * 0.5, mapWeight);
    const tz = lerp(el.p[1], cam.tz + nz * 0.5, mapWeight);
    const ty = 1.74 * k;
    camera.setViewOffset(view.w, view.h, lerp(view.ox, view.w / 2 - cx, k),
      lerp(view.oy, view.h / 2 - cy, k), view.w, view.h);
    camera.position.set(
      tx + nx * 0.5 * (1 - k) + r * Math.sin(ph) * Math.sin(th),
      ty + r * Math.cos(ph),
      tz + nz * 0.5 * (1 - k) + r * Math.sin(ph) * Math.cos(th)
    );
    camera.lookAt(tx, ty, tz);
    camera.near = Math.max(0.5, r * 0.08);
    camera.far = r * 6 + 800;
    camera.updateProjectionMatrix();
    WPP.value = r * 2 * Math.tan(camera.fov * Math.PI / 360) / view.h;
    W.ms = Math.max(1, 10 * WPP.value);
  }

  // ── 每帧：场景标签（零每帧分配 + 避让老人投影矩形） ──
  const V3 = HAS_THREE ? new THREE.Vector3() : null;
  const _placed = [], _tagList = [], _boxPool = [];
  const _elderRect = { l: 0, t: 0, r: 0, b: 0, valid: false };
  const TAG_OFFSETS = [0, 0, -1, 0, 1, 0, 0, 1, -1, 1, 1, 1];
  const cmpTagPri = (a, b) => b.pri - a.pri;
  function getTagBox(idx) {
    while (_boxPool.length <= idx) _boxPool.push({ l: 0, t: 0, r: 0, b: 0 });
    return _boxPool[idx];
  }
  function rectInAllowed(b, allowed) {
    for (let i = 0; i < allowed.length; i++) {
      const a = allowed[i];
      if (b.l >= a.l && b.r <= a.r && b.t >= a.t && b.b <= a.b) return true;
    }
    return false;
  }
  function rectBlocked(b, occ) {
    for (let i = 0; i < occ.length; i++) {
      const o = occ[i];
      if (b.l < o.r && b.r > o.l && b.t < o.b && b.b > o.t) return true;
    }
    return false;
  }
  function rectClash(b, placed) {
    for (let i = 0; i < placed.length; i++) {
      const o = placed[i];
      if (b.l < o.r + 4 && b.r > o.l - 4 && b.t < o.b + 3 && b.b > o.t - 3) return true;
    }
    return false;
  }
  function place(tg, x, y, z, on, pri) {
    tg.on = on;
    tg.pri = pri;
    if (on) tg.p.set(x, y, z);
  }
  function updateTags(t, el, taxi) {
    const st = statusAt(t);
    const ms = W.ms;
    place(W.tHome, 0, 4.6 * ms, 0, t > 0.4, 7);
    const thR = cam.theta + S.user.theta + 0.35;          // 安全区标签放在画面右侧的圈上
    place(W.tRing, W.R * Math.cos(thR), 0.6, -W.R * Math.sin(thR), inOut(t, 1.6, 2.2, T.walkEnd, T.walkEnd + 0.3) > 0.5, 3);
    if (D.valid) {
      for (let i = 0; i < W.anchors.length; i++) {
        const A = W.anchors[i];
        const focus = A.a === D.focusAnchor;
        const early = t >= 2.5 + i * 0.45 && t < T.walkEnd;
        const later = focus && ((t >= T.wri && t < T.guide) || (t >= T.predict && t < T.found));
        let match = D.match;
        if (later) {
          const pred = (D.steps[reportIdx(t)] || {}).prediction;
          if (pred) {
            for (let j = 0; j < pred.length; j++) {
              if (pred[j].id === A.a.id && pred[j].match) { match = pred[j].match; break; }
            }
          }
        }
        const degA = Math.round(bearingW(W.H, A.p));
        const distA = Math.round(len2(W.H, A.p) / UNIT);
        A.tag.set(later
          ? `${esc(A.a.name)} <small>${cardinal(degA)} ${degA}° · 吻合 ${match}%</small>`
          : `${esc(A.a.name)} <small>${cardinal(degA)} ${distA}m · ${esc(A.a.note || '记忆锚点')}</small>`);
        place(A.tag, A.p[0], 4.8 * ms, A.p[1], (early || later), later ? 6 : 4);
      }
      place(W.tExit, W.exitP[0], 3.2, W.exitP[1], t >= T.cross && t < T.wri, 9);
      const inSt = t >= T.inStation && t < T.pickup;
      W.tElder.set(`${esc(D.elderCall)} <small>${inSt ? '在驿站里等候' : ELDER_NOTE[st]}</small>`);
      const ds = st === 'esc' ? 'esc' : (st === 'out' || st === 'found') ? 'out' : st === 'home' ? 'home' : '';
      if (W.tElder.el.dataset.s !== ds) W.tElder.el.dataset.s = ds;
      place(W.tElder, el.p[0], 4.6 * ms, el.p[1], el.visible && t >= T.walk, 10);
      const dl = inOut(t, T.report, T.report + 0.5, T.predict, T.predict + 0.6);
      W.tDist.set(`距家 ${S.elderDistM} 米`);
      place(W.tDist, lerp(W.H[0], el.p[0], 0.5), 1.2, lerp(W.H[1], el.p[1], 0.5), dl > 0.5, 5);
      const ra = el.dir + W.relOffset * Math.PI / 180;
      W.tRel.set(`回家方向 = ${esc(D.elderCall)}的「${esc(D.relText)}」`);
      place(W.tRel, el.p[0] + Math.cos(ra) * 11 * ms, 1.6, el.p[1] + Math.sin(ra) * 11 * ms,
        inOut(t, T.guide, T.guide + 0.6, T.predict - 0.4, T.predict + 0.2) > 0.5, 8);
      if (W.fan && W.search) {
        W.tSearch.set(`搜寻优先区 <small>±${Math.round(W.search.half_angle || 35)}° · ${W.search.r_core} 米</small>`);
        place(W.tSearch, W.fanTip[0], 1.2, W.fanTip[1], inOut(t, T.esc, T.esc + 0.6, T.found, T.found + 0.6) > 0.5, 6);
      } else W.tSearch.on = false;
      const stDeg = Math.round(bearingW(el.p, W.stationP));
      const stDist = Math.round(len2(el.p, W.stationP) / UNIT);
      W.tStation.set(`候选驿站 <small>${esc(D.stationShort)} · ${cardinal(stDeg)} ${stDist}m</small>`);
      place(W.tStation, W.stationP[0], 4.2 * ms, W.stationP[1], t >= T.esc + 0.3 && t < T.inStation, 9);
      for (let i = 0; i < W.vols.length; i++) {
        const V = W.vols[i];
        if (!V.tag) continue;
        const eta = V.v.eta_min;
        const arrived = V.helper && t >= T.found;
        V.tag.set(arrived ? `${esc(V.v.name)} <small>已到达 · 陪同等候</small>`
          : t >= T.accept ? `${esc(V.v.name)} <small>已接单 · 步行 ${eta} 分钟</small>`
            : `${esc(V.v.name)} <small>${esc(V.v.role)} · 已通知</small>`);
        const until = V.helper ? T.depart : T.found + 0.2;
        place(V.tag, V.cur[0], 3.6 * ms, V.cur[1], t >= T.dispatch + 0.3 && t < until, V.helper ? 8 : 4);
      }
      const recoveryStage = recoveryStageAt(t);
      W.tTaxi.set(taxiLabelAt(recoveryStage));
      const taxiStageVisible = recoveryStage === 'pending' || recoveryStage === 'ride';
      place(W.tTaxi, taxi ? taxi[0] : 0, 3.8 * ms, taxi ? taxi[1] : 0, !!taxi && taxiStageVisible, 11);
      if (W.track) {
        const q = pointAtTo(W.track.userData.pl, W.track.userData.pl.total * 0.42);
        place(W.tTrack, q[0], 1.4, q[1], t >= T.trackIn + 1.2, 5);
      }
    }
    // 投影到屏幕：只放在没有被标题 / 面板挡住的区域；互相重叠时按优先级取舍，并避让老人投影矩形
    _placed.length = 0;
    _elderRect.valid = false;
    if (W.elder && W.elder.visible && D && D.valid) {
      const es = W.elder.scale.y;
      const hw = 0.55 * es, hh = 3.48 * es;
      let l = Infinity, r = -Infinity, tp = Infinity, bt = -Infinity, any = false;
      for (let sx = -1; sx <= 1; sx += 2) {
        for (let sy = 0; sy <= 1; sy++) {
          for (let sz = -1; sz <= 1; sz += 2) {
            V3.set(el.p[0] + sx * hw, sy * hh, el.p[1] + sz * hw).project(camera);
            if (V3.z >= -1 && V3.z <= 1) {
              const px = (V3.x + 1) / 2 * view.w, py = (1 - V3.y) / 2 * view.h;
              if (px < l) l = px; if (px > r) r = px;
              if (py < tp) tp = py; if (py > bt) bt = py;
              any = true;
            }
          }
        }
      }
      if (any) {
        _elderRect.l = l - 4; _elderRect.r = r + 4;
        _elderRect.t = tp - 4; _elderRect.b = bt + 2;
        _elderRect.valid = true;
        _placed.push(_elderRect);
      }
    }
    _tagList.length = 0;
    for (let i = 0; i < tags.length; i++) {
      const tg = tags[i];
      if (tg.on) _tagList.push(tg);
      else hideTag(tg);
    }
    _tagList.sort(cmpTagPri);
    let boxIdx = 0;
    for (let i = 0; i < _tagList.length; i++) {
      const tg = _tagList[i];
      V3.copy(tg.p).project(camera);
      if (V3.z > 1 || V3.z < -1) { hideTag(tg); continue; }
      if (!tg.w) { tg.w = tg.el.offsetWidth; tg.h = tg.el.offsetHeight; }
      const x = (V3.x + 1) / 2 * view.w, y = (1 - V3.y) / 2 * view.h;
      const shift = Math.max(0, tg.w / 2 - 14);
      let chosen = null, below = false;
      for (let k = 0; k < 6; k++) {
        const dx = TAG_OFFSETS[k * 2] * shift, dn = TAG_OFFSETS[k * 2 + 1];
        const top = dn ? y + 16 : y - tg.h - 12;
        const b = getTagBox(boxIdx);
        b.l = x - tg.w / 2 + dx; b.t = top; b.r = x + tg.w / 2 + dx; b.b = dn ? top + tg.h : y;
        below = !!dn;
        if (rectInAllowed(b, view.allowed) && !rectBlocked(b, view.occluders) && !rectClash(b, _placed)) {
          chosen = b;
          boxIdx++;
          break;
        }
      }
      if (!chosen) { hideTag(tg); continue; }
      _placed.push(chosen);
      tg.el.style.transform = `translate3d(${chosen.l.toFixed(1)}px, ${chosen.t.toFixed(1)}px, 0)`;
      const lx = Math.round(x - chosen.l) + 'px';
      if (tg.lx !== lx) { tg.lx = lx; tg.el.style.setProperty('--lx', lx); }
      if (tg.below !== below) { tg.below = below; tg.el.classList.toggle('below', below); }
      if (tg.shown !== true) { tg.shown = true; tg.el.classList.remove('off'); }
    }
  }
  function hideTag(tg) {
    if (tg.shown !== false) { tg.shown = false; tg.el.classList.add('off'); }
  }

  // ── HUD：字幕、语音、步骤、子女端 ──────────────────────
  const ARC_LEN = Math.PI * 50;
  function buildGauge() {
    const arc = 'M10 62 A50 50 0 0 1 110 62';
    const tick = (v, color) => {
      const a = Math.PI * (1 - v / 100);
      const p = (r) => `${(60 + Math.cos(a) * r).toFixed(1)} ${(62 - Math.sin(a) * r).toFixed(1)}`;
      return `<path d="M${p(42)} L${p(57)}" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/>`;
    };
    dom.cpGauge.innerHTML =
      `<path d="${arc}" fill="none" stroke="rgba(120,165,230,0.16)" stroke-width="9" stroke-linecap="round"/>` +
      `<path id="cp-arc" d="${arc}" fill="none" stroke="#ffb547" stroke-width="9" stroke-linecap="round" stroke-dasharray="${ARC_LEN.toFixed(2)}" stroke-dashoffset="${ARC_LEN.toFixed(2)}" opacity="0"/>` +
      tick(35, 'rgba(255,181,71,0.9)') + tick(60, 'rgba(255,77,94,0.95)');
    dom.cpArc = dom.cpGauge.querySelector('#cp-arc');
  }
  const levelColor = (score) => (score >= 60 ? '#ff4d5e' : score >= 35 ? '#ffb547' : '#2ee6a6');

  const _wriRes = { score: 0, label: '研判中', step: null, shown: 0 };
  const _emptyChips = [];
  function wriAt(t) {                            // → { score, label, chips: 第几个因子已出现 }
    if (t < T.wri) { _wriRes.score = null; _wriRes.label = '研判中'; _wriRes.step = null; _wriRes.shown = 0; return _wriRes; }
    if (t < T.guide) {
      const n = Math.min(D.chipsA.length, Math.floor((t - T.wri) / CHIP_STEP) + 1);
      let sum = 0;
      for (let i = 0; i < n; i++) sum += D.chipsA[i].pts;
      const all = n >= D.chipsA.length;
      _wriRes.score = all ? D.scoreA : sum;
      _wriRes.label = all ? D.labelA : '研判中';
      _wriRes.step = D.steps[D.a];
      _wriRes.shown = n;
      return _wriRes;
    }
    if (t < T.esc) {
      const st = D.steps[reportIdx(t)];
      _wriRes.score = st.risk.score; _wriRes.label = st.risk.label; _wriRes.step = st; _wriRes.shown = 99;
      return _wriRes;
    }
    if (t < T.home) {
      _wriRes.score = D.scoreE; _wriRes.label = t < T.found ? '高危' : '已找到'; _wriRes.step = D.steps[D.e]; _wriRes.shown = 99;
      return _wriRes;
    }
    _wriRes.score = 0; _wriRes.label = '安全'; _wriRes.step = null; _wriRes.shown = 0;
    return _wriRes;
  }

  function setChips(list, limit = list.length) {
    const n = Math.min(list.length, limit);
    let keyOf = '';
    for (let i = 0; i < n; i++) keyOf += (i ? '|' : '') + list[i].key;
    const ul = dom.cpChips;
    if (ui.chipKeys !== keyOf) {
      ui.chipKeys = keyOf;
      const old = {};
      for (let i = 0; i < ul.children.length; i++) {
        const li = ul.children[i];
        old[li.dataset.k] = li;
      }
      // 只插入新出现的、只移动顺序变了的：已有的标签不重播入场动画
      for (let i = 0; i < n; i++) {
        const c = list[i];
        let li = old[c.key];
        if (!li) { li = document.createElement('li'); li.dataset.k = c.key; }
        if (ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null);
      }
      while (ul.children.length > n) ul.removeChild(ul.lastChild);
    }
    for (let i = 0; i < n; i++) {
      const c = list[i];
      const li = ul.children[i];
      const html = `${esc(c.label)}<b>+${c.pts}</b>`;
      if (li.dataset.h !== html) { li.dataset.h = html; li.innerHTML = html; }
      li.classList.toggle('hot', c.pts >= 10);
    }
  }

  function eventAt(t) {
    const h = D.helper;
    if (t < T.wri) return `${D.exitClock} 走出 ${D.radius} 米安全区：猎鹰围栏判定越界，子女端即时弹出。`;
    if (t < T.guide) {
      const w = wriAt(t);
      return w.score == null || w.label === '研判中'
        ? `走失风险指数 WRI 研判中 · 已累计 ${w.score == null ? 0 : w.score} 分……`
        : `WRI ${w.score}「${w.label}」：启动亲情语音引导回家。`;
    }
    if (t < T.predict) return `引导策略：${D.strategy}。`;
    if (t < T.esc) {
      const w = wriAt(t);
      return `去向预测：正朝「${D.focusAnchor ? D.focusAnchor.name : '旧地点'}」走，方向吻合 ${D.match}%。WRI 当前 ${w.score ?? '研判中'} 分，将在 ${hhmm(D.cEsc)} 完成本阶段研判。`;
    }
    if (t < T.dispatch) return `${hhmm(D.cEsc)} WRI ${D.scoreE} ≥ 60，判定疑似走失 → ${D.waitStrategy}。`;
    if (t < T.accept) return `已向 ${D.nNotified} 位守护者派单（步行 10 分钟内可达，在岗优先），附最后位置与搜寻优先区。`;
    if (t < T.found) return h ? `${h.role}${h.name}已接单，步行约 ${h.eta_min} 分钟赶到${D.stationShort}。` : '守护者已接单。';
    if (t < T.taxiCall) return `${D.foundBy}已在${D.stationShort}陪同，等待家人接回。`;
    if (t < T.depart) return `已生成高德打车链接（${D.stationShort} → 家），等待家属确认叫车。`;
    if (t < T.home) return `家属已确认接回（演示），${D.helper ? D.helper.name + '陪同' : '守护者陪同'}沿回家路线返回。`;
    return `${hhmm(D.cHome)} 已安全到家 · 猎鹰纠偏轨迹已存档复盘。`;
  }

  // 首尾复用 HTML 中的宣传语。只替换讲解文字，不重建按钮，也不抢走键盘焦点。
  const opening = {
    kicker: dom.heroKicker.textContent, title: dom.heroTitle.textContent, prefix: dom.heroPrefix.textContent,
    highlight: dom.heroHighlight.textContent, lead: dom.heroLead.textContent,
  };
  const closingChapter = { prefix: '', title: '家属接回', highlight: '陪老人回家', lead: '家属确认接回，到家后留存轨迹，方便复盘。' };
  const heroChapters = [
    opening,
    { title: '安静守护', prefix: '', highlight: '不打扰日常',
      lead: '在家附近散步，手机只在本地判断距离。老人不用操作，家人不用追问。' },
    { title: '猎鹰电子围栏', prefix: '', highlight: '感知越界',
      lead: '越过边界，先提醒家属留意。一次越界不等于走失，还要看老人接下来往哪儿走。' },
    { title: 'WRI 风险研判', prefix: '', highlight: '看懂每一分',
      lead: '离家多远、是否还在走远、天色和天气如何？每项风险都能看到分值。' },
    { title: '相对方位引导', prefix: '', highlight: '不用看地图',
      lead: '用眼前的地标和身边的左右方向说路线。一次只说一步，让老人跟得上。' },
    { title: '记忆锚点预测', prefix: '', highlight: '先去哪儿找？',
      lead: '从行进方向、步速和熟悉地点推测去向。方向吻合也可能没去那里。' },
    { title: '多端协同', prefix: '', highlight: '就近接应',
      lead: '共享最后位置，按预计步行时间安排接应。接单和到达均为模拟。' },
    closingChapter,
  ];
  function heroKickerAt(p, t) {
    const valid = D && D.valid;
    switch (p) {
      case 1: return valid ? `02 · 安全区半径 ${D.radius} 米` : '02 · 安全区内';
      case 2: return valid ? `03 · ${D.exitClock} 越界提醒` : '03 · 越界提醒';
      case 3: return valid ? `04 · 8 因子分析 · 当前 ${wriAt(t).score} 分` : '04 · 8 因子分析';
      case 4: return '05 · 地标语音引导';
      case 5: return valid && D.focusAnchor ? `06 · 方向吻合 ${D.match}%` : '06 · 动态搜寻优先区';
      case 6: return '07 · 预计步行 10 分钟内可达';
      case 7: return t >= T.home ? '08 · 安全到家' : (t >= T.depart ? '08 · 家属接回途中' : '08 · 等待家属确认');
      default: return opening.kicker;
    }
  }
  function updateHero(p, t) {
    put(dom.heroKicker, 'heroKicker', heroKickerAt(p, t));
    if (ui.heroPhase === p) return;
    const firstFrame = ui.heroPhase == null;
    ui.heroPhase = p;
    const copy = heroChapters[p];
    put(dom.heroTitle, 'heroTitle', copy.title);
    put(dom.heroPrefix, 'heroPrefix', copy.prefix || '');
    put(dom.heroHighlight, 'heroHighlight', copy.highlight);
    put(dom.heroLead, 'heroLead', copy.lead);
    view.measuredAt = -Infinity;
    if (!firstFrame && !S.reduced) {
      dom.heroCopy.animate?.([{ opacity: 0.62, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
        { duration: 280, easing: 'ease-out' });
    }
  }

  function updateHud(t, el) {
    const p = phaseAt(t);
    updateHero(p, t);
    // 步骤 + 进度（切镜点与字幕同步切换）
    if (ui.phase !== p) {
      ui.phase = p;
      dom.steps.forEach((b, i) => {
        b.classList.toggle('active', i === p);
        b.classList.toggle('done', i < p);
        if (i === p) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
      });
      if (!mqDesktop.matches) {
        const active = dom.steps[p], strip = $('#step-list');
        const left = active.getBoundingClientRect().left - strip.getBoundingClientRect().left;
        strip.scrollLeft += left + (active.offsetWidth - strip.clientWidth) / 2;
      }
      put(dom.capBadge, 'badge', String(p + 1).padStart(2, '0'));
      put(dom.capText, 'cap', (D && D.captions[p]) || DEFAULT_CAPTIONS[p]);
      if (dom.caption && !S.reduced) {
        dom.caption.classList.remove('cut');
        void dom.caption.offsetWidth;
        dom.caption.classList.add('cut');
      }
    }
    const cue = watchCueAt(t);
    const caption = cue
      ? (cue.tier > 1 ? '二级告警已发出，请抬腕查看前往候选驿站的方向。' : '王爷爷已走出安全区，请抬腕查看回家方向。')
      : ((D && D.captions[p]) || DEFAULT_CAPTIONS[p]);
    put(dom.capBadge, 'badge', cue ? (cue.tier > 1 ? '二级' : '越界') : String(p + 1).padStart(2, '0'));
    if (D && D.valid && p === 3) {
      const w = wriAt(t);
      const current = w.score == null ? '研判中' : `${w.score} 分「${w.label}」`;
      const small = dom.steps[p]?.querySelector('small');
      put(small, 'step-summary-3', `8 个因子逐步累加 · 当前 ${current}`);
      put(dom.capText, 'cap', `走失风险指数 WRI 随演示剧本逐步研判：${current}；因子逐步累加，达到阶段阈值后启动语音引导。`);
    } else if (D && D.valid && p === 5) {
      const w = wriAt(t);
      const small = dom.steps[p]?.querySelector('small');
      const destination = D.focusAnchor ? D.focusAnchor.name : '旧地点';
      const stageScore = t >= T.esc ? `${w.score} 分·已升级疑似走失` : `当前 ${w.score ?? '研判中'} 分`;
      put(small, 'step-summary-5', `与「${destination}」吻合 ${D.match}% · ${stageScore}`);
      const statusText = t >= T.esc
        ? `WRI 已达到 ${w.score} 分并升级为疑似走失；这是固定演示剧本的单例状态。`
        : `WRI 当前 ${w.score ?? '研判中'} 分，将在 ${hhmm(D.cEsc)} 完成本阶段研判。`;
      put(dom.capText, 'cap', `去向预测：行进方向与「${destination}」吻合 ${D.match}%。${statusText}`);
    } else {
      const returning = p === 7 && t < T.home;
      put(dom.capText, 'cap', returning
        ? (t < T.depart ? '家属在指挥台通过高德 MCP 生成打车链接，确认叫车后再出发接回老人。' : '家属正陪老人回家。返程轨迹经过猎鹰纠偏，方便事后复盘。')
        : caption);
    }

    const pct = (t / TOTAL * 100).toFixed(1) + '%';
    if (ui.pct !== pct) { ui.pct = pct; dom.progress.style.width = pct; }
    const progressValue = Math.round(t / TOTAL * 100);
    if (ui.progressValue !== progressValue) { ui.progressValue = progressValue; dom.progressTrack?.setAttribute('aria-valuenow', String(progressValue)); }
    const elapsed = `0:${String(Math.floor(t)).padStart(2, '0')}`;
    const storyTime = S.ended ? `闭环完成 · ${elapsed} / 0:${String(TOTAL).padStart(2, '0')}` : `第 ${String(p + 1).padStart(2, '0')}/${String(PHASES.length).padStart(2, '0')} 段 · ${elapsed} / 0:${String(TOTAL).padStart(2, '0')}`;
    put(dom.storyCounter, 'storyCounter', storyTime);
    if (ui.ended !== S.ended) { ui.ended = S.ended; dom.stage.classList.toggle('story-ended', S.ended); }
    show(dom.endCard, 'endCard', S.ended);
    const duskK = smooth(span(t, T.walk, T.walk + 3));
    const dk = duskK.toFixed(2);
    if (ui.dusk !== dk) { ui.dusk = dk; dom.dusk.style.opacity = String(duskK * 0.9); }

    // 场景时钟 + 空间态势遥测 HUD
    show(dom.clock, 'clock', t >= T.walk - 0.3);
    if (t >= T.walk - 0.3) {
      put(dom.clockTime, 'clockT', hhmm(clockAt(t)));
      const wx = D && D.weatherText ? ' · ' + D.weatherText + '（' + D.recordedLabel + '录制回放）' : '';
      put(dom.clockNote, 'clockN', (t >= T.home ? '已到家' : '黄昏') + wx);
    }

    const st = D && D.valid ? statusAt(t) : 'safe';
    show(dom.telemetry, 'teleOn', !!(D && D.valid));
    if (D && D.valid) {
      if (ui.teleS !== st) { ui.teleS = st; dom.telemetry.dataset.s = st; }
      const fenceText = {
        safe: '安全区内 · 本地静默',
        out: '已越界 · 猎鹰围栏触发',
        esc: '疑似走失 · 二级告警',
        found: '演示已找到 · 等候家属',
        ride: '高德 MCP 打车接回中',
        home: '已安全到家 · 轨迹留档',
      }[st];
      put(dom.htFence, 'htF', fenceText);

      const curP = (el && el.p) || W.H;
      let bearStr = `${D.homeName} · 安全区`;
      let distanceLabel = st === 'safe' ? '距围栏' : '距家';
      let targetRemain = st === 'safe' ? Math.max(0, Math.round(D.radius - S.elderDistM)) : S.elderDistM;
      if (t >= T.walk && t < (T.cross != null ? T.cross : T.report)) {
        const dHome = Math.round(bearingW(W.H, curP));
        bearStr = `${cardinal(dHome)} ${dHome}° · 安全区内`;
      } else if (st === 'out' && t < T.guide) {
        const dHome = Math.round(bearingW(W.H, curP));
        bearStr = `离家 ${cardinal(dHome)} ${dHome}°`;
      } else if (t >= T.guide && t < T.predict) {
        const dHome = Math.round(bearingW(curP, W.H));
        bearStr = `「${D.relText}」· 回 ${cardinal(dHome)} ${dHome}°`;
      } else if (t >= T.predict && t < T.esc) {
        const dAnc = Math.round(bearingW(curP, W.focusA));
        bearStr = `${cardinal(dAnc)} ${dAnc}° · ${shortName(D.focusAnchor ? D.focusAnchor.name : '旧地点')}`;
        distanceLabel = '距旧地点';
        targetRemain = Math.round(len2(curP, W.focusA) / UNIT);
      } else if (st === 'esc' || st === 'found') {
        const dSt = Math.round(bearingW(curP, W.stationP));
        bearStr = `${cardinal(dSt)} ${dSt}° · ${D.stationShort}`;
        distanceLabel = '距驿站';
        targetRemain = Math.round(len2(curP, W.stationP) / UNIT);
      } else if (st === 'ride') {
        const dHm = Math.round(bearingW(curP, W.H));
        bearStr = `${cardinal(dHm)} ${dHm}° · 返回${D.homeName}`;
      } else if (st === 'home') {
        bearStr = `已抵达 · ${D.homeName}`;
        targetRemain = 0;
      }
      put(dom.htBearing, 'htB', bearStr);
      put(dom.htRemain, 'htR', `${distanceLabel} ${targetRemain} 米`);
    }

    if (!D || !D.valid) { show(dom.voice, 'voice', false); show(dom.child, 'child', false); show(dom.childToast, 'childToast', false); return; }

    // 老人此刻听到的话（逐字出现，切镜点对齐 T.guide / T.esc）
    let mode = null, text = '', t0 = 0, cps = 16;
    if (t >= T.guide && t < T.predict) { mode = 'walk'; text = D.walkText; t0 = T.guide; }
    else if (t >= T.esc && t < T.found) { mode = 'wait'; text = D.waitText; t0 = T.esc; cps = 22; }
    show(dom.voice, 'voice', !!(mode && text));
    if (mode && text) {
      if (ui.vmode !== mode) { ui.vmode = mode; dom.voice.dataset.mode = mode; }
      put(dom.voiceMode, 'vwho', `${D.voiceWho} · ${mode === 'wait' ? '原地等候' : '回家引导'}`);
      const n = S.reduced ? text.length : Math.min(text.length, Math.floor((t - t0) * cps));
      put(dom.voiceText, 'vtext', text.slice(0, n));
      const done = n >= text.length;
      if (ui.vdone !== done) { ui.vdone = done; dom.voice.classList.toggle('done', done); }
    }

    // 子女端画面（+ 窄屏单行通知）：越界那一帧（T.cross）同步弹出
    const crossT = T.cross != null ? T.cross : T.report;
    const childOn = t >= crossT;
    show(dom.child, 'child', childOn);
    show(dom.childToast, 'childToast', childOn);
    if (!childOn) return;
    const ds = st === 'esc' ? 'esc' : (st === 'home' || st === 'ride') ? 'safe' : 'out';
    if (ui.cds !== ds) { ui.cds = ds; dom.child.dataset.s = ds; dom.cpStatus.dataset.s = ds; }
    if (dom.childToast && ui.ctds !== ds) { ui.ctds = ds; dom.childToast.dataset.s = ds; }
    put(dom.cpStatus, 'cst', STATUS_TEXT[st]);
    put(dom.ctStatus, 'ctSt', '子女端 · ' + STATUS_TEXT[st]);
    put(dom.cpTime, 'ctime', hhmm(clockAt(t)));
    put(dom.cpDist, 'cdist', String(S.elderDistM));
    const w = wriAt(t);
    if (w.score == null) {
      put(dom.cpScore, 'cscore', '—');
    } else {
      // 字幕、仪表与事件必须读取同一刻的原始 WRI，避免平滑动画造成同屏不同数。
      put(dom.cpScore, 'cscore', String(Math.round(w.score)));
    }
    put(dom.cpLevel, 'clevel', w.score == null ? 'WRI 研判中' : 'WRI · ' + w.label);
    const sc = w.score || 0;
    const off = (ARC_LEN * (1 - sc / 100)).toFixed(1);
    if (ui.arc !== off) {
      ui.arc = off;
      dom.cpArc.setAttribute('stroke-dashoffset', off);
      dom.cpArc.setAttribute('stroke', levelColor(sc));
      dom.cpArc.setAttribute('opacity', sc > 0 ? '1' : '0');
      dom.cpScore.style.color = w.score == null ? '' : levelColor(sc);
    }
    if (t < T.guide) setChips(D.chipsA, w.shown);
    else setChips((w.step && w.step._chips) || _emptyChips);
    const evtText = eventAt(t);
    put(dom.cpEvent, 'cevt', evtText);
    put(dom.ctEvent, 'ctEvt', evtText);
    const recoveryStage = recoveryStageAt(t);
    show(dom.cpActions, 'cact', t >= T.found && recoveryStage !== 'home');
    show(dom.cpTaxi, 'ctaxi', recoveryStage === 'offer');
    const pressed = recoveryStage === 'offer' && t >= T.taxiCall - 0.45 && t < T.taxiCall + 0.5;
    if (ui.press !== pressed) { ui.press = pressed; dom.cpTaxi.classList.toggle('pressed', pressed); }
    const btn = '播放接回流程（演示）';
    if (ui.btn !== btn) { ui.btn = btn; dom.cpTaxi.textContent = btn; }
    const recoveryCopy = {
      searching: '等待守护者接应',
      offer: '协查卡已生成',
      pending: '链接已生成 · 等待家属确认（演示）',
      ride: '已确认接回 · 途中（演示）',
      home: '已安全到家 · 轨迹留档复盘',
    }[recoveryStage];
    put(dom.cpCard, 'cpCard', recoveryCopy);
    if (dom.cpCard && ui.cpCardStage !== recoveryStage) {
      ui.cpCardStage = recoveryStage;
      dom.cpCard.dataset.stage = recoveryStage;
    }
  }

  // ── 布局：哪些区域被标题、面板、字幕挡住 ───────────────
  function tightRects(root) {
    const out = [];
    if (!root) return out;
    for (const c of root.children) {
      const cs = getComputedStyle(c);
      if (cs.display === 'none') continue;
      if (cs.display === 'flex' || cs.display === 'grid') {
        for (const k of c.children) out.push(k.getBoundingClientRect());
      } else if (cs.display === 'block') {
        const rg = document.createRange();
        rg.selectNodeContents(c);
        out.push(rg.getBoundingClientRect());
      } else out.push(c.getBoundingClientRect());
    }
    return out.filter((r) => r.width > 0 && r.height > 0);
  }
  function measure(force) {
    const now = performance.now();
    if (!force && now - view.measuredAt < 280) return;
    view.measuredAt = now;
    const vr = dom.viewport.getBoundingClientRect();
    const w = Math.max(1, Math.round(vr.width)), h = Math.max(1, Math.round(vr.height));
    const rel = (r) => ({ l: r.left - vr.left, t: r.top - vr.top, r: r.right - vr.left, b: r.bottom - vr.top });
    const visibleRect = (el) => {
      if (!el || el.hidden) return null;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? rel(r) : null;
    };
    view.desktop = mqDesktop.matches;
    const occ = [];
    const clock = visibleRect(dom.clock), tele = visibleRect(dom.telemetry),
      childToast = visibleRect(dom.childToast), voice = visibleRect(dom.voice), cap = visibleRect(dom.caption);
    [clock, tele, childToast, voice, cap].forEach((r) => r && occ.push(r));
    const subsTop = Math.min(h, ...[childToast, voice, cap].filter(Boolean).map((r) => r.t));
    const topHudB = Math.max(clock ? clock.b : 0, tele ? tele.b : 0);
    let f;
    if (view.desktop) {
      const hero = tightRects(dom.hero).map(rel).map((r) => ({ l: r.l - 12, t: r.t - 10, r: r.r + 12, b: r.b + 10 }));
      const top = visibleRect(dom.topbar), side = visibleRect(dom.side);
      occ.push(...hero);
      [top, side].forEach((r) => r && occ.push(r));
      const heroR = hero.length ? Math.max(...hero.map((r) => r.r)) : w * 0.4;
      f = {
        l: heroR + 28,
        r: (side ? side.l : w) - 28,
        t: Math.max(top ? top.b : 0, topHudB) + 10,
        b: Math.min(subsTop, h) - 14,
      };
      if (f.r - f.l < 300) { const c = (f.l + f.r) / 2; f.l = c - 150; f.r = c + 150; }
      view.wide = { l: 16, r: (side ? side.l : w) - 16, t: (top ? top.b : 0) + 6, b: Math.min(subsTop, h) - 8 };
    } else {
      f = { l: 10, r: w - 10, t: topHudB + 8, b: subsTop - 10 };
      view.wide = { l: 8, r: w - 8, t: 8, b: subsTop - 6 };
    }
    view.safeTop = f.t;
    if (f.b - f.t < 180) { const c = Math.min(h - 90, Math.max(90, (f.t + f.b) / 2)); f.t = c - 90; f.b = c + 90; }
    f.w = f.r - f.l; f.h = f.b - f.t; f.cx = (f.l + f.r) / 2; f.cy = (f.t + f.b) / 2;
    view.free = f;
    view.hudBottom = h;
    view.occluders = occ;
    view.allowed = [{ l: 6, t: 6, r: w - 6, b: h - 6 }];
    if (w !== view.w || h !== view.h) {
      view.w = w; view.h = h;
      tags.forEach((tg) => { tg.w = 0; });
      markDirty();
    }
    if (renderer && view.rKey !== w + 'x' + h) {
      view.rKey = w + 'x' + h;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      markDirty();
    }
  }

  // ── 交互 ───────────────────────────────────────────────
  function jump(t, play = true) {
    S.t = clamp(t, 0, TOTAL);
    S.ended = false;
    view.measuredAt = -Infinity;
    S.hold = 0;
    S.user.idle = 99;
    S.user.autoBlend = 1;
    W.elderDir = null;
    if (W.actor) W.actor.last = null;
    ui.phase = -1;
    setPlaying(!!play);
    if (D) renderOnce();
  }
  function setPlaying(on) {
    if (on) S.ended = false;
    S.playing = on;
    S.dirty = true;
    const label = S.ended ? '↺ 再看一遍' : (on ? '暂停' : '继续播放');
    put(dom.pause, 'pause', label);
    dom.pause.setAttribute('aria-pressed', on ? 'false' : 'true');
    dom.pause.setAttribute('aria-label', S.ended ? '从头重播演示' : (on ? '暂停演示' : '继续播放演示'));
  }
  function bindUI() {
    dom.steps.forEach((b) => b.addEventListener('click', () => {
      const i = +b.dataset.step || 0;
      S.user.theta = 0; S.user.phi = 0; S.user.zoom = 1;
      jump(PHASES[i].start + (i ? 0.02 : 0));
    }));
    const listen = $('#voice-listen');
    if ('speechSynthesis' in window && 'SpeechSynthesisUtterance' in window) {
      listen.hidden = false;
      listen.addEventListener('click', () => {
        const text = dom.voice.dataset.mode === 'wait' ? D.waitText : D.walkText;
        if (!text || dom.voice.hidden) return;
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'zh-CN'; utterance.rate = 0.88;
        window.speechSynthesis.speak(utterance);
      });
    }
    dom.pause.addEventListener('click', () => { if (S.ended) replay(false); else setPlaying(!S.playing); });
    const replay = (scroll) => {
      if (scroll) {
        const target = mqDesktop.matches ? document.body : dom.viewport;
        if (target === document.body) window.scrollTo({ top: 0, behavior: S.reduced ? 'auto' : 'smooth' });
        else dom.viewport.scrollIntoView({ behavior: S.reduced ? 'auto' : 'smooth', block: 'center' });
      }
      S.user.theta = 0; S.user.phi = 0; S.user.zoom = 1; S.user.idle = 99; S.user.autoBlend = 1;
      jump(0);
    };
    dom.replay.addEventListener('click', () => replay(!mqDesktop.matches));
    if (dom.replay2) dom.replay2.addEventListener('click', () => replay(true));
    if (dom.replayJudge) dom.replayJudge.addEventListener('click', () => replay(true));
    if (dom.endReplay) dom.endReplay.addEventListener('click', () => { replay(false); dom.pause.focus({ preventScroll: true }); });
    if (dom.cpTaxi) dom.cpTaxi.addEventListener('click', () => { if (recoveryStageAt(S.t) === 'offer') jump(T.taxiCall - 0.5); });

    const cv = dom.canvas;
    cv.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      S.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, type: e.pointerType };
      S.user.idle = 0;
      S.user.autoBlend = 0;
      cv.classList.add('dragging');
      markDirty();
      try { cv.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    });
    cv.addEventListener('pointermove', (e) => {
      if (!S.drag || S.drag.id !== e.pointerId) return;
      const dx = e.clientX - S.drag.x, dy = e.clientY - S.drag.y;
      S.drag.x = e.clientX; S.drag.y = e.clientY;
      S.user.theta -= dx * 0.006;
      if (S.drag.type === 'mouse') S.user.phi = clamp(S.user.phi - dy * 0.004, -0.55, 0.4);
      S.user.idle = 0;
      S.user.autoBlend = 0;
      markDirty();
    });
    const end = (e) => {
      if (!S.drag || S.drag.id !== e.pointerId) return;
      S.drag = null;
      S.user.idle = 0;
      cv.classList.remove('dragging');
      markDirty();
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    cv.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return;                     // 普通滚轮留给页面滚动；Ctrl+滚轮 / 触控板捏合 = 缩放
      e.preventDefault();
      S.user.zoom = clamp(S.user.zoom * Math.exp(e.deltaY * 0.0015), 0.55, 1.8);
      S.user.idle = 0;
      S.user.autoBlend = 0;
      markDirty();
    }, { passive: false });
    cv.addEventListener('dblclick', () => { S.user.theta = 0; S.user.phi = 0; S.user.zoom = 1; S.user.idle = 99; S.user.autoBlend = 1; markDirty(); });
    document.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || !S.visible) return;
      const target = e.target instanceof Element ? e.target : document.activeElement;
      if (target?.closest('input, textarea, select, button, a, [role="button"], [contenteditable="true"]')) return;
      if (e.code === 'Space') {
        if (S.ended) replay(false); else setPlaying(!S.playing);
        e.preventDefault();
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const p = phaseAt(S.t) + (e.key === 'ArrowRight' ? 1 : -1);
        jump(PHASES[(p + PHASES.length) % PHASES.length].start + 0.02);
        e.preventDefault();
      }
    });
    if ('IntersectionObserver' in window) {
      new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          const prev = S.visible;
          S.visible = en.isIntersecting;
          if (S.visible && !prev) markDirty();
        });
      }, { threshold: 0.05 }).observe(dom.viewport);
    }
    document.addEventListener('visibilitychange', () => { if (!document.hidden) markDirty(); });
    window.addEventListener('resize', () => { measure(true); markDirty(); });
  }

  // ── 主循环 ─────────────────────────────────────────────
  function advance(dt) {
    if (S.playing && S.visible && !document.hidden) {
      if (S.t >= TOTAL) {
        S.hold += dt;
        if (S.hold >= HOLD_END) { S.hold = 0; S.ended = true; setPlaying(false); }
      } else S.t = Math.min(TOTAL, S.t + dt);
    }
    if (!S.drag && !S.user.lockOrbit) {
      const prevIdle = S.user.idle;
      S.user.idle += dt;
      if (!S.playing && prevIdle < 3.1 && S.user.idle >= 2.2) markDirty();
      if (S.user.idle > 2.2) {
        const hasOffset = Math.abs(S.user.theta) > 5e-4 || Math.abs(S.user.phi) > 5e-4 || Math.abs(S.user.zoom - 1) > 5e-4;
        if (hasOffset) {
          const easeBack = easeInOutCubic(span(S.user.idle, 2.2, 4.2));
          const k = 1 - Math.exp(-dt * 2.6 * easeBack);
          S.user.theta *= 1 - k; S.user.phi *= 1 - k; S.user.zoom = lerp(S.user.zoom, 1, k);
          if (Math.abs(S.user.theta) <= 5e-4 && Math.abs(S.user.phi) <= 5e-4 && Math.abs(S.user.zoom - 1) <= 5e-4) {
            S.user.theta = 0; S.user.phi = 0; S.user.zoom = 1;
          }
          markDirty();
        }
      }
    }
  }
  function renderOnce(dt = 0) {
    S.dirty = false;
    const t = S.t;
    const el = elderAt(t);
    const taxi = D && D.valid ? taxiAt(t) : null;
    S.elderDistM = D && D.valid ? distAt(t, el) : 0;
    updateHud(t, el);
    measure(false);
    if (!S.three) return;
    updateCamera(t, el, taxi, dt);
    updateWorld(t, el, taxi);
    camera.updateMatrixWorld();
    updateTags(t, el, taxi);
    renderer.render(scene, camera);
  }
  function sampleElderCollision() {
    if (!W.elderParts || !W.elderRig) return null;
    const P = W.elderParts, samples = 32;
    const rootTransform = {
      position: W.elder.position.clone(), scale: W.elder.scale.clone(), rotationY: W.elder.rotation.y,
    };
    W.elder.position.set(0, 0, 0);
    W.elder.scale.setScalar(1);
    W.elder.rotation.y = 0;
    W.elder.updateMatrixWorld(true);
    const hits = { caneLeg: 0, forearmTorso: 0, handTorso: 0, legCoatHem: 0, shoeBelowGround: 0 };
    const joints = [P.legL.hip, P.legR.hip, P.legL.knee, P.legR.knee, P.armL, P.armR, P.elbowL, P.elbowR, P.canePivot];
    const savedZ = joints.map((joint) => joint.rotation.z);
    const distSegment = (a0, a1, b0, b1) => {
      const u = new THREE.Vector3().subVectors(a1, a0), v = new THREE.Vector3().subVectors(b1, b0);
      const w = new THREE.Vector3().subVectors(a0, b0);
      const aa = u.dot(u), bb = u.dot(v), cc = v.dot(v), dd = u.dot(w), ee = v.dot(w);
      const den = aa * cc - bb * bb;
      const sc = den > 1e-8 ? clamp((bb * ee - cc * dd) / den) : 0;
      const tc = den > 1e-8 ? clamp((aa * ee - bb * dd) / den) : clamp(ee / Math.max(cc, 1e-8));
      return a0.clone().addScaledVector(u, sc).distanceTo(b0.clone().addScaledVector(v, tc));
    };
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), d = new THREE.Vector3();
    const torsoCenter = new THREE.Vector3();
    const rigY = W.elderRig.position.y, shoeL = P.legL.shoe.rotation.z, shoeR = P.legR.shoe.rotation.z;
    let maxSupportGap = 0;
    try {
      for (let i = 0; i < samples; i++) {
        const phase = i / samples * Math.PI * 2, sw = Math.sin(phase), cw = Math.cos(phase);
        P.legL.hip.rotation.z = sw * 0.28; P.legR.hip.rotation.z = -sw * 0.28;
        P.legL.knee.rotation.z = -Math.max(0, -cw) * 0.36; P.legR.knee.rotation.z = -Math.max(0, cw) * 0.36;
        P.armL.rotation.z = -sw * 0.095; P.armR.rotation.z = 0.12 + sw * 0.18;
        P.elbowL.rotation.z = 0.16 - sw * 0.12;
        P.elbowR.rotation.z = 0.38 - Math.max(0, sw) * 0.12;
        P.canePivot.rotation.z = -0.30 - sw * 0.16;
        groundFeet(P);
        W.elderRig.updateMatrixWorld(true);
        let lowest = Infinity;
        P.canePivot.localToWorld(a.set(0, -0.08, 0)); P.canePivot.localToWorld(b.set(0, -1.88, 0));
        P.torso.localToWorld(torsoCenter.set(0, 0.20, 0));
        // The coat is a broad, shallow ellipsoid around the torso. Only check distal arm
        // segments against it; the shoulder joints intentionally emerge from the coat.
        for (const side of ['L', 'R']) {
          const arm = P[`arm${side}`], elbow = P[`elbow${side}`];
          arm.localToWorld(c.set(0, -0.14, 0)); elbow.localToWorld(d.set(0, -0.44, 0));
          if (distSegment(c, d, torsoCenter, torsoCenter) < 0.43) hits.forearmTorso++;
          const hand = elbow.localToWorld(new THREE.Vector3(0, -0.46, 0));
          if (hand.distanceTo(torsoCenter) < 0.42) hits.handTorso++;
        }
        for (const leg of [P.legL, P.legR]) {
          leg.hip.localToWorld(c.set(0, -0.18, 0)); leg.knee.localToWorld(d.set(0, -0.72, 0));
          if (distSegment(a, b, c, d) < 0.13) hits.caneLeg++;
          const vertices = leg.shoe.geometry.attributes.position;
          let sole = Infinity;
          for (let v = 0; v < vertices.count; v++) sole = Math.min(sole, leg.shoe.localToWorld(c.fromBufferAttribute(vertices, v)).y);
          lowest = Math.min(lowest, sole);
          if (sole < -1e-6) hits.shoeBelowGround++;
          // The coat hem ends at rig y=1.48; report leg penetration through its central
          // skirt envelope only below the hem, where the leg should already be outside.
          const hipWorld = leg.hip.getWorldPosition(new THREE.Vector3());
          const hemY = 1.48;
          if (hipWorld.y < hemY && Math.abs(hipWorld.z) < 0.255 && Math.abs(hipWorld.x) < 0.23) hits.legCoatHem++;
        }
        maxSupportGap = Math.max(maxSupportGap, Math.abs(lowest));
      }
    } finally {
      W.elderRig.position.y = rigY; P.legL.shoe.rotation.z = shoeL; P.legR.shoe.rotation.z = shoeR;
      joints.forEach((joint, i) => { joint.rotation.z = savedZ[i]; });
      W.elder.position.copy(rootTransform.position);
      W.elder.scale.copy(rootTransform.scale);
      W.elder.rotation.y = rootTransform.rotationY;
      W.elderRig.updateMatrixWorld(true);
      W.elder.updateMatrixWorld(true);
    }
    return {
      samples, hits, maxSupportGap,
      method: '32 gait phases; capsule distances (cane/leg <0.13), distal arm/torso bounding sphere (<0.43), hand/torso sphere (<0.42), lower-leg/coat-hem envelope, transformed shoe vertices (<-1e-6). Approximate screen; shoulder and cane/hand contacts are intentionally excluded.'
    };
  }

  let lastTs = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = lastTs ? Math.min(0.1, Math.max(0, (now - lastTs) / 1000)) : 1 / 60;
    lastTs = now;
    advance(dt);
    if (S.three && !S.elderRequested && S.visible && S.t >= T.walk) { S.elderRequested = true; loadElder(); }
    if (S.visible && !document.hidden && (S.playing || S.dirty)) renderOnce(dt);
  }

  function initThree() {
    if (!HAS_THREE) return false;
    try {
      renderer = new THREE.WebGLRenderer({ canvas: dom.canvas, antialias: !S.mobile, powerPreference: 'high-performance' });
    } catch (err) {
      return false;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, S.mobile ? 1 : 2));
    renderer.setClearColor(HEX.bg, 1);
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.shadowMap.autoUpdate = true;
    buildWorld();
    scene.add(new THREE.HemisphereLight(0xdcecff, 0x526d78, 0.72));
    const shadowLight = new THREE.DirectionalLight(0xfff0d7, 1.45);
    const points = (W.P || []).concat(W.anchorP || [], W.vols ? W.vols.map((v) => v.p) : [], [W.H || [0, 0], W.stationP || [0, 0], W.doorP || [0, 0], W.homeSpot || [0, 0]]);
    const bounds = points.reduce((b, p) => ({ minX: Math.min(b.minX, p[0]), maxX: Math.max(b.maxX, p[0]), minZ: Math.min(b.minZ, p[1]), maxZ: Math.max(b.maxZ, p[1]) }),
      { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity });
    const pad = Math.max(18, (W.R || 0) * 0.34);
    const cx = (bounds.minX + bounds.maxX) / 2, cz = (bounds.minZ + bounds.maxZ) / 2;
    const sx = Math.max(28, (bounds.maxX - bounds.minX) / 2 + pad);
    const sz = Math.max(28, (bounds.maxZ - bounds.minZ) / 2 + pad);
    shadowLight.position.set(cx + sx * 0.52, Math.max(90, Math.max(sx, sz) * 1.4), cz + sz * 0.62);
    shadowLight.target.position.set(cx, 0, cz);
    shadowLight.castShadow = true;
    shadowLight.shadow.mapSize.set(S.mobile ? 512 : 2048, S.mobile ? 512 : 2048);
    shadowLight.shadow.camera.left = -sx; shadowLight.shadow.camera.right = sx;
    shadowLight.shadow.camera.top = sz; shadowLight.shadow.camera.bottom = -sz;
    shadowLight.shadow.camera.near = 1; shadowLight.shadow.camera.far = shadowLight.position.y + 60;
    shadowLight.shadow.bias = -0.00032; shadowLight.shadow.normalBias = 0.035;
    shadowLight.shadow.radius = S.mobile ? 2 : 3;
    scene.add(shadowLight, shadowLight.target);
    shadowLight.shadow.updateMatrices(shadowLight);
    const fill = new THREE.DirectionalLight(0x70bcff, 0.42);
    fill.position.set(cx - sx * 0.78, Math.max(24, sx * 0.5), cz - sz * 0.4); scene.add(fill);
    const rim = new THREE.DirectionalLight(0x40d6ff, 0.72);
    rim.position.set(cx - sx * 0.25, Math.max(48, sx * 0.9), cz + sz * 0.95); scene.add(rim);
    W.cTmp = new THREE.Color();
    W.ms = 1;
    const CZ = { safe: col(HEX.safe), out: col(HEX.warn), esc: col(HEX.danger), found: col(HEX.warn), home: col(HEX.safe) };
    const CE = { safe: col(HEX.cyan), out: col(HEX.warn), esc: col(HEX.danger), found: col(HEX.warn), home: col(HEX.safe) };
    W.zoneKeys = D.valid ? COLOR_KEYS({ out: 'out' }).map(([tt, k]) => [tt, CZ[k]]) : [[0, CZ.safe], [1, CZ.safe]];
    W.elderKeys = D.valid ? COLOR_KEYS({ out: 'out' }).map(([tt, k]) => [tt, CE[k]]) : [[0, CE.safe], [1, CE.safe]];
    dom.canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); S.three = false; document.body.classList.add('no-webgl'); });
    return true;
  }

  async function boot() {
    dom.dial.addEventListener('load', markDirty);
    buildGauge();
    if (dom.capText) dom.capText.setAttribute('aria-live', 'polite');
    if (dom.child) dom.child.removeAttribute('aria-live');
    const params = new URLSearchParams(location.search);
    const forced = parseFloat(params.get('t'));
    const orbitTheta = parseFloat(params.get('theta'));
    const orbitPhi = parseFloat(params.get('phi'));
    if (Number.isFinite(orbitTheta)) { S.user.theta = clamp(orbitTheta, -Math.PI, Math.PI); S.user.lockOrbit = true; }
    if (Number.isFinite(orbitPhi)) S.user.phi = clamp(orbitPhi, -0.55, 0.4);
    if (Number.isFinite(forced)) S.t = clamp(forced, 0, TOTAL);
    else if (S.reduced) S.t = 0;
    // ?t=秒 默认跳到该时刻并暂停（除非明确传入 play=1）；无 ?t= 时照常自动播放
    const shouldPlay = Number.isFinite(forced)
      ? params.get('play') === '1'
      : !(params.get('pause') === '1' || S.reduced);
    setPlaying(shouldPlay);
    bindUI();
    const { cfg, story, quota, caps } = await loadData();
    applyModeAndQuota(cfg, quota);
    applyCapabilities(caps);
    bindExperiments();
    loadWriDemo();
    renderEvaluation(LANDING_EVAL);
    renderSearchEvidence(SEARCH_EVAL);
    D = prepare(story, cfg);
    syncStoryCopy();
    setOrigin(D.home);
    computePaths();
    W.cues = D.valid ? watchWindows() : [];
    ui.phase = -1;
    window.GuituLanding = {
      get t() { return S.t; }, phases: PHASES, times: T, total: TOTAL,
      jump: (t, play = false) => jump(t, play), play: () => setPlaying(true), pause: () => setPlaying(false),
      data: () => D, view: () => view, elderBox: () => (_elderRect.valid ? _elderRect : null),
      elderAction: () => W.actor?.current?.getClip().name || null,
      sampleElderCollision,
      watchWindows,
    };
    if (S.mobile && 'IntersectionObserver' in window) {
      await new Promise((resolve) => {
        const observer = new IntersectionObserver(([entry]) => {
          if (!entry.isIntersecting) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(dom.viewport);
      });
    }
    S.three = initThree();
    if (!S.three) document.body.classList.add('no-webgl');
    measure(true);
    if (S.three) {
      S.loop = true;
      requestAnimationFrame(frame);
    } else {
      renderOnce();
      setInterval(() => { advance(0.1); if (S.visible && !document.hidden && (S.playing || S.dirty)) renderOnce(0.1); }, 100);
    }
  }

  boot().catch((err) => {
    document.body.classList.add('no-webgl');
    if (window.console) console.error('[归途雷达] 开场演示初始化失败', err);
  });
})();

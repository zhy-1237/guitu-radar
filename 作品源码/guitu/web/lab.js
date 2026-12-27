/* 归途雷达 · 走失推演台 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GuituLab = api;
  if (root && root.document) api.mount(root.document);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const zonePercent = (value) => {
    const p = Math.max(0, Number(value) || 0);
    return p < .1 ? (p * 100).toFixed(1) + '%' : Math.round(p * 100) + '%';
  };
  const percent = (value) => `${Math.round((Number(value) || 0) * 100)}%`;
  const number = (value, digits = 1) => Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : '—';
  const asLL = (value) => Array.isArray(value) ? value.map(Number) : String(value || '').split(',').map(Number);

  // 保留录制地的钟面时间，避免按浏览器所在时区转换。
  const recordedTime = value => String(value || '').replace(/^(\d{4}-\d{2}-\d{2})T(\d\d:\d\d).*$/, '$1 $2');
  const formatNumber = value => String(Number(number(value)));
  const CURVE_END = 240;
  function zoneBand(probability) {
    const p = Number(probability) || 0;
    return p >= .20 ? 4 : p >= .12 ? 3 : p >= .06 ? 2 : p >= .03 ? 1 : 0;
  }

  function restoreCommittedTimelineState(result) {
    const elapsedMin = Number(result?.input?.elapsedMin);
    return {
      elapsedMin: Number.isFinite(elapsedMin) ? elapsedMin : null,
      previewing: false,
      updating: false,
      previewSegments: null,
      previewSelectedSegment: null,
    };
  }

  function timelineInteractionState(result, value) {
    const elapsedMin = Number(result?.input?.elapsedMin);
    const minute = Number(value);
    const previewing = Number.isFinite(minute) && Number.isFinite(elapsedMin) && minute !== elapsedMin;
    return { elapsedMin: minute, previewing, updating: false, canMarkSearch: !previewing };
  }

  function curveWindow(curve) {
    const points = curve.filter(p => p.min >= 0 && p.min <= CURVE_END);
    if (!points.length || points[0].min > 0) points.unshift({ min: 0, model: 0, ring: 0 });
    const end = points[points.length - 1];
    if (end.min < CURVE_END) points.push({ ...end, min: CURVE_END });
    return points;
  }

  function curveAt(points, minute) {
    const min = clamp(minute, 0, CURVE_END);
    // 以该分钟已完成的搜索为准，不提前计入下一格。
    let current = points[0];
    for (const point of points) {
      if (point.min > min) break;
      current = point;
    }
    return { ...current, min };
  }

  function priorityList(segments) {
    return segments.filter(s => s.status !== 'searched').sort((a, b) => a.rank - b.rank);
  }

  function segmentLocation(segment) {
    const { direction, name, ringLabel } = segment;
    if (direction === '附近' || !direction) return name || '最后位置附近';
    const distance = (name + ' ' + ringLabel).match(/约\s*(\d+(?:\.\d+)?)\s*米/);
    return '往' + direction + (distance ? '约 ' + Math.round(Number(distance[1]) / 100) * 100 + ' 米' : '');
  }

  function activeRoutes(result) {
    const names = new Set((result.input.anchors || []).map(anchor => anchor.name));
    return (result.routes || []).filter(route => route.kind === 'home' || names.has(route.to));
  }

  function runFailure(error) {
    if (error.status === 429) {
      const seconds = Math.ceil(Number(error.retryAfter));
      if (Number.isFinite(seconds) && seconds > 0) {
        return { title: '请求过于频繁', message: '请等待' + seconds + ' 秒后重试。已保留选定的位置。' };
      }
      if (error.budget?.runsRemaining === 0) {
        return { exhausted: true, title: '今日实时推演额度已用完', message: '请切换到录制城市，调参和标记已搜不消耗实时额度。' };
      }
      return { title: '请求过于频繁', message: '请稍等几秒后重试。已保留选定的位置。' };
    }
    return { title: '新地点推演失败', message: (error.status ? error.message : '网络异常或请求超时') + '。保留原场景，可重试或改用录制城市。' };
  }

  function decodeHeatFrame(data, expectedLength) {
    let bytes;
    if (data instanceof Uint8Array) bytes = new Uint8Array(data);
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data.slice(0));
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    else if (Array.isArray(data)) bytes = Uint8Array.from(data.map((v) => clamp(Math.round(Number(v) || 0), 0, 255)));
    else if (typeof data === 'string') {
      const compact = data.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
      const encoded = compact.padEnd(Math.ceil(compact.length / 4) * 4, '=');
      if (typeof atob === 'function') {
        const raw = atob(encoded);
        bytes = Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
      } else if (typeof Buffer !== 'undefined') {
        bytes = Uint8Array.from(Buffer.from(encoded, 'base64'));
      } else {
        throw new Error('当前环境不支持 base64 网格解码');
      }
    } else {
      throw new TypeError('热力帧需要 base64、字节数组或数字数组');
    }
    if (expectedLength != null && bytes.length !== Number(expectedLength)) {
      throw new RangeError(`热力网格长度不符，期望 ${expectedLength}，收到 ${bytes.length}`);
    }
    return bytes;
  }

  function interpolateGrid(grid, minute) {
    if (!grid || !(Number(grid.cols) > 0) || !(Number(grid.rows) > 0)) return null;
    const length = Number(grid.cols) * Number(grid.rows);
    const frames = (Array.isArray(grid.frames) ? grid.frames : []).map((frame) => ({
      t: Number(frame.t), data: frame.data instanceof Uint8Array && frame.data.length === length ? frame.data : decodeHeatFrame(frame.data, length),
    })).filter((frame) => Number.isFinite(frame.t)).sort((a, b) => a.t - b.t);
    if (!frames.length) {
      if (!grid.data) return null;
      return { ...grid, data: decodeHeatFrame(grid.data, length) };
    }
    const t = Number(minute);
    if (!Number.isFinite(t) || t <= frames[0].t) return { ...grid, data: new Uint8Array(frames[0].data), t: frames[0].t };
    const last = frames[frames.length - 1];
    if (t >= last.t) return { ...grid, data: new Uint8Array(last.data), t: last.t };
    let upper = 1;
    while (upper < frames.length && frames[upper].t < t) upper += 1;
    const a = frames[upper - 1];
    const b = frames[upper];
    if (a.t === t) return { ...grid, data: new Uint8Array(a.data), t };
    if (b.t === t) return { ...grid, data: new Uint8Array(b.data), t };
    const ratio = (t - a.t) / (b.t - a.t);
    const data = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) data[i] = Math.round(a.data[i] + (b.data[i] - a.data[i]) * ratio);
    return { ...grid, data, t };
  }

  function interpolateZoneProbabilities(grid, minute) {
    const frames = (Array.isArray(grid?.frames) ? grid.frames : [])
      .filter(frame => Array.isArray(frame.poa) && Number.isFinite(Number(frame.t)))
      .map(frame => ({ t: Number(frame.t), poa: frame.poa.map(Number) }))
      .sort((a, b) => a.t - b.t);
    if (!frames.length) return null;
    const t = Number(minute);
    if (!Number.isFinite(t) || t <= frames[0].t) return { t: frames[0].t, poa: frames[0].poa.slice() };
    const last = frames[frames.length - 1];
    if (t >= last.t) return { t: last.t, poa: last.poa.slice() };
    let upper = 1;
    while (upper < frames.length && frames[upper].t < t) upper += 1;
    const a = frames[upper - 1], b = frames[upper];
    if (a.t === t) return { t, poa: a.poa.slice() };
    if (b.t === t) return { t, poa: b.poa.slice() };
    const ratio = (t - a.t) / (b.t - a.t);
    return { t, poa: a.poa.map((value, i) => Number((value + (b.poa[i] - value) * ratio).toFixed(10))) };
  }

  function zoneSegmentsAt(grid, segments, minute) {
    const values = interpolateZoneProbabilities(grid, minute);
    if (!values || !Array.isArray(grid?.zones)) return (segments || []).slice(0, 16);
    const byId = new Map((segments || []).map(segment => [segment.id, segment]));
    const rows = grid.zones.map((zone, index) => {
      const source = byId.get(zone.id) || { id: zone.id, name: zone.id, status: zone.status || 'todo' };
      return { ...source, polygon: zone.polygon || source.polygon, poa: Number(values.poa[index]) || 0 };
    });
    // 并集沿用服务端网格顺序，同概率时也按此顺序入选。
    rows.sort((a, b) => b.poa - a.poa);
    rows.forEach((row, index) => { row.rank = index + 1; });
    return rows.slice(0, 16);
  }

  function blendHeatGrid(from, to, ratio) {
    if (!from || !to || !from.data || !to.data || from.data.length !== to.data.length) return to;
    const k = clamp(Number(ratio) || 0, 0, 1);
    const data = new Uint8Array(to.data.length);
    for (let i = 0; i < data.length; i += 1) data[i] = Math.round(from.data[i] + (to.data[i] - from.data[i]) * k);
    return { ...to, data };
  }

  function bayesUpdate(probability, pod) {
    const p = clamp(Number(probability) || 0, 0, 1);
    const detection = clamp(Number(pod) || 0, 0, 1);
    const numerator = p * (1 - detection);
    const denominator = 1 - p * detection;
    return denominator <= 0 ? 0 : numerator / denominator;
  }

  function bayesChange(beforeSegments, afterSegments, searched, snapshots = {}) {
    const before = new Map((beforeSegments || []).map((segment) => [segment.id, segment]));
    const after = new Map((afterSegments || []).map((segment) => [segment.id, segment]));
    const searchedRows = (searched || []).map(item => {
      const initial = before.get(item.id) || snapshots[item.id];
      const current = after.get(item.id);
      if (!initial) return null;
      return { id: item.id, name: current?.name || initial.name || item.id, pod: Number(item.pod),
        before: Number(initial.poa), after: current ? Number(current.poa) : null };
    }).filter(Boolean);
    const movedRows = [...after.values()].map((segment) => {
      const oldSegment = before.get(segment.id);
      if (!oldSegment) return null;
      const previous = Number(oldSegment.poa);
      const current = Number(segment.poa);
      return { id: segment.id, name: segment.name || segment.id, before: previous, after: current, delta: current - previous };
    }).filter((row) => row && Number.isFinite(row.before) && Number.isFinite(row.after));
    const searchedIds = new Set(searchedRows.map((row) => row.id));
    const receivers = movedRows.filter((row) => !searchedIds.has(row.id) && row.delta > 0.0001).sort((a, b) => b.delta - a.delta);
    return { show: searchedRows.length > 0 && movedRows.length > 0, searchedRows, movedRows, receivers };
  }

  function searchedPayload(searches) {
    return Object.entries(searches || {}).map(([id, pod]) => ({ id, pod: Number(pod) })).filter((row) => Number.isFinite(row.pod));
  }

  function updateBody(scene, params, searches) {
    return { sceneId: scene.sceneId, ...params, searched: searchedPayload(searches) };
  }

  function initialParams(result) {
    const input = result.input;
    const time = Math.round(input.hour * 60) % 1440;
    return {
      elapsedMin: input.elapsedMin, headingDeg: input.headingDeg,
      hour: time / 60, weather: 'scene', searchers: input.searchers,
      anchors: input.anchors || [],
    };
  }

  function sanitize(value, key = '') {
    if (/(?:key|token|secret|password|authorization|jscode|signature)/i.test(key)) return '[已隐藏]';
    if (Array.isArray(value)) return value.map((item) => sanitize(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, sanitize(item, name)]));
    return value;
  }

  function mount(doc) {
    if (!doc || !doc.querySelector('#map')) return;
    const $ = (selector, scope = doc) => scope.querySelector(selector);
    const $$ = (selector, scope = doc) => Array.from(scope.querySelectorAll(selector));
    const state = {
      cfg: {}, map: null, result: null, baseline: null, presets: [], searches: {}, caseId: '',
      selectedSegment: null, pendingPodFor: null, searchSnapshots: {}, serial: 0, paramTimer: 0, placeTimer: 0, timelineTimer: 0, heatAnimation: 0,
      picking: false, point: null, manualView: false, updating: false, live: false, previewing: false, interrupted: false, showHeat: false,
      previewSegments: null, previewSelectedSegment: null, zonePalette: null,
    };
    const mobile = matchMedia('(max-width: 850px)');
    const precise = (p) => p > 0 && p < 0.0005 ? '<0.1%' : (p * 100).toFixed(1) + '%';
    const firstTodo = (result) => priorityList(result.segments)[0];
    const sourceLabel = (mode) => ({ live: '实时', mixed: '混合数据', recorded: '录制' })[mode] || '来源未知';

    let toastTimer = 0;

    async function requestJSON(url, options = {}) {
      const response = await fetch(url, { cache: 'no-store', ...options });
      let body;
      try { body = await response.json(); } catch (_) { body = {error: `服务返回无效 JSON（HTTP ${response.status}）`}; }
      if (!response.ok || body.error) {
        throw Object.assign(new Error(body.error || `请求失败（HTTP ${response.status}）`), {
          status: response.status, budget: body.budget, retryAfter: body.retryAfter ?? response.headers.get('Retry-After'),
        });
      }
      return body;
    }

    function postJSON(url, body, signal) {
      return requestJSON(url, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    }

    function toast(message) {
      const node = $('#toastRegion');
      node.textContent = message;
      node.classList.add('is-visible');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => node.classList.remove('is-visible'), 2800);
    }

    function setSource(node, result) {
      node.textContent = sourceLabel(result.mode);
      node.dataset.kind = result.mode;
    }

    function minuteLabel(value) {
      const n = Math.max(0, Math.round(Number(value) || 0));
      if (n < 60) return `${n} 分钟`;
      const hours = Math.floor(n / 60);
      const mins = n % 60;
      return mins ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
    }

    function areaLabel(value) {
      return number(value, 2) + ' km²';
    }

    function showError(message) {
      if (!state.result) {
        $('#resultHeadline').textContent = '暂时无法推演';
        $('#resultSubline').textContent = message;
        $('#modeLabel').textContent = '未载入';
      }
      $('#controlStatus').textContent = message;
      toast(message);
    }

    function currentParams() {
      const [hh, mm] = ($('#hourInput').value || '18:00').split(':').map(Number);
      const anchors = $$('#anchorList input:checked').map((box) => state.baseline.input.anchors[Number(box.dataset.anchorIndex)]);
      return {
        elapsedMin: Number($('#timelineInput').value),
        headingDeg: $('#headingInput').value === '' ? null : Number($('#headingInput').value),
        hour: hh + mm / 60, weather: $('#weatherInput').value,
        searchers: Number($('#searchersInput').value), anchors,
      };
    }

    function syncControlOutputs() {
      $('#searchersValue').textContent = $('#searchersInput').value + ' 人';
      const heading = $('#headingInput').value;
      $('#headingValue').textContent = heading === '' ? '' : formatNumber(heading) + '°';
      const compass = $('#compass');
      compass.classList.toggle('unknown', heading === '');
      compass.style.setProperty('--heading', Number(heading) + 'deg');
      compass.setAttribute('aria-valuenow', heading || '0');
      compass.setAttribute('aria-valuetext', heading ? heading + ' 度' : '未知');
    }

    function setHeading(deg) {
      const select = $('#headingInput');
      select.querySelector('[data-angle]')?.remove();
      if (deg != null && deg % 45 !== 0) {
        const dir = ['北','东北','东','东南','南','西南','西','西北'][Math.round(deg / 45) % 8];
        const opt = new Option(dir + '附近', String(deg));
        opt.dataset.angle = 'true';
        select.appendChild(opt);
      }
      select.value = deg == null ? '' : String(deg);
      syncControlOutputs();
    }

    function populateCaseOptions(presets) {
      state.presets = Array.isArray(presets) ? presets : [];
      const select = $('#caseSelect');
      select.replaceChildren();
      state.presets.forEach((preset) => {
        const option = doc.createElement('option');
        option.value = String(preset.id);
        option.textContent = `${preset.city || '城市'} · ${preset.title || '录制案例'}`;
        select.appendChild(option);
      });
      $('#caseBadge').textContent = state.presets.length ? `录制 · ${state.presets.length} 城` : '无案例';
      const beijing = state.presets.find((preset) => /北京/.test(String(preset.city || '')));
      if (beijing) select.value = String(beijing.id);
      return select.value;
    }

    function renderAnchors(anchors) {
      const host = $('#anchorList');
      const selected = new Set((anchors || []).map((anchor) => anchor.name));
      host.replaceChildren();
      if (!anchors || !anchors.length) {
        host.innerHTML = '<span class="field-note">此案例没有记录锚点。</span>';
        return;
      }
      anchors.forEach((anchor, index) => {
        const label = doc.createElement('label');
        label.className = 'anchor-item';
        const check = doc.createElement('input');
        check.type = 'checkbox';
        check.value = anchor.name || `anchor-${index + 1}`;
        check.checked = selected.has(anchor.name);
        check.dataset.anchorIndex = String(index);
        const dot = doc.createElement('i');
        dot.className = 'anchor-kind';
        const text = doc.createElement('span');
        text.textContent = anchor.name || `锚点 ${index + 1}`;
        label.append(check, dot, text);
        host.appendChild(label);
      });
    }

    function resetControls(result) {
      const input = result.input;
      const mins = Math.round(input.hour * 60) % 1440;
      $('#hourInput').value = [Math.floor(mins / 60), mins % 60].map(x => String(x).padStart(2, '0')).join(':');
      $('#weatherInput option[value="scene"]').textContent = input.weather?.text || '场景天气';
      $('#weatherInput').value = 'scene';
      $('#searchersInput').value = input.searchers;
      renderAnchors(input.anchors || []);
      $('#lastSeenReadout').textContent = input.lastSeenName || result.address || input.lastSeen;
      $('#lastSeenReadout').title = input.lastSeen;
      $('#radiusReadout').textContent = '熟悉活动范围 ' + formatNumber(input.radius) + ' 米';
      setHeading(input.headingDeg);
      $('#placeSearch').value = '';
      $('#placeChooser').open = false;
      clearPick();
    }

    function localPoint(origin, eastM, northM) {
      const [lon, lat] = asLL(origin);
      const latScale = 111320;
      const lonScale = 111320 * Math.cos(lat * Math.PI / 180);
      return [lon + eastM / lonScale, lat + northM / latScale];
    }

    function cssToken(name, fallback) {
      const value = getComputedStyle(doc.documentElement).getPropertyValue(name).trim();
      return value || fallback;
    }

    function referenceGrid(center) {
      const features = [];
      for (let i = -3000; i <= 3000; i += 200) {
        const style = { stroke: cssToken('--gt-text-3'), width: 1, opacity: i % 1000 === 0 ? .27 : .1 };
        for (const [x, y] of [[3000, 0], [0, 3000]]) {
          const points = [-1, 1].map(sign => localPoint(center, x ? x * sign : i, y ? y * sign : i));
          features.push({ type: 'line', points, style });
        }
      }
      [500, 1000, 1500].forEach(radius => {
        features.push({ type: 'circle', center, radius, style: { stroke: cssToken('--gt-text-3'), opacity: .48, width: 1, dash: '3 6' } });
        features.push({ type: 'marker', at: localPoint(center, -radius * .6, radius * .8), cls: 'radius-note', html: '<span>' + radius + ' m</span>' });
      });
      return features;
    }

    // 分区的标识放在内部靠左上方，给中央热力和最后出现点留出空间。
    function labelPoint(polygon) {
      const points = polygon.filter((pt, i) => !i || pt[0] !== polygon[0][0] || pt[1] !== polygon[0][1]);
      const corner = points.reduce((a, b) => a[0] - a[1] < b[0] - b[1] ? a : b);
      return [0, 1].map(i => {
        const mean = points.reduce((sum, p) => sum + p[i], 0) / points.length;
        return polygon.length > 6 ? mean : mean * .54 + corner[i] * .46;
      });
    }

    function fitMap(animate = false) {
      if (!state.map || !state.result) return;
      // 同一场景用时间帧并集取景，松手重算时不随前 16 区的移动而平移地图。
      const points = (state.result.grid.zones || state.result.segments).flatMap(s => s.polygon);
      points.push(state.result.input.lastSeen);
      state.map.fit(points, mobile.matches
        ? { left: 12, right: 12, top: 54, bottom: 43 }
        : { left: 58, right: 58, top: 85, bottom: 80 }, animate);
      state.manualView = false;
    }

    function pointMarkers(result) {
      const origin = asLL(result.input.lastSeen);
      const points = [];
      const labels = [];
      const scale = 111320 * Math.cos(origin[1] * Math.PI / 180);
      const available = (location, gap) => {
        const [x, y] = asLL(location);
        return !labels.some(([lon, lat]) => Math.abs((lon - x) * scale) < gap && Math.abs((lat - y) * 111320) < gap / 3);
      };
      const add = (location, name, cls, z) => {
        const at = asLL(location);
        points.push({ type: 'marker', at, z, cls, title: name, html: '<span><i></i><b>' + esc(name) + '</b></span>' });
        labels.push(at);
      };
      add(origin, '最后出现', 'lab-map-last-seen', 50);
      priorityList(result.segments).slice(0, mobile.matches ? 5 : 8).forEach(s => labels.push(labelPoint(s.polygon)));
      (result.input.anchors || []).forEach(a => add(a.location, a.name, 'lab-map-anchor', 15));
      if (result.input.home) add(result.input.home, '家', 'lab-map-home', 14);
      for (const poi of result.pois || []) {
        if (!poi.location) continue;
        const show = !mobile.matches && labels.length < 17 && available(poi.location, 335);
        if (show) add(poi.location, poi.name, 'lab-map-poi', 3);
        else points.push({ type: 'marker', at: poi.location, cls: 'lab-map-poi', z: 1, title: poi.name, html: '<span><i></i></span>' });
      }
      return points;
    }

    // 两种地图都把标记投影到屏幕像素。先为最后位置和首选区留位，再排其余标记。
    function arrangeMarkers() {
      cancelAnimationFrame(state.markerFrame);
      state.markerFrame = requestAnimationFrame(() => {
        const map = $('#map');
        const occupied = [];
        const collides = r => occupied.some(o => o.left < r.right + 2 && r.left < o.right + 2 && o.top < r.bottom + 2 && r.top < o.bottom + 2);
        const last = $('.lab-map-last-seen b', map);
        if (last) {
          occupied.push(last.getBoundingClientRect(), $('.lab-map-last-seen i', map).getBoundingClientRect());
        }
        const ranks = $$('.lab-segment-marker', map).sort((a, b) => a.dataset.order - b.dataset.order);
        const others = $$('.lab-map-anchor b, .lab-map-home b, .lab-map-poi b, .radius-note span', map);
        for (const node of [...ranks, ...others]) {
          node.classList.remove('label-shifted');
          let rect = node.getBoundingClientRect();
          const first = node === ranks[0];
          if (node.classList.contains('lab-segment-marker') && collides(rect)) {
            node.classList.add('label-shifted');
            rect = node.getBoundingClientRect();
          }
          const hidden = !first && collides(rect);
          node.classList.toggle('label-hidden', hidden);
          if (!hidden) occupied.push(rect);
        }
      });
    }

    function mapPalette() {
      if (!state.zonePalette) {
        state.zonePalette = {
          colors: [0, 1, 2, 3, 4].map(index => cssToken('--gt-zone-' + index)),
          opacity: [0, 1, 2, 3, 4].map(index => Number(cssToken('--gt-zone-alpha-' + index, '.3'))),
          searched: cssToken('--gt-zone-searched', cssToken('--gt-text-3')),
          searchedOpacity: Number(cssToken('--gt-zone-searched-alpha', '.18')),
          accent: cssToken('--gt-accent'),
          text2: cssToken('--gt-text-2'),
          text3: cssToken('--gt-text-3'),
        };
      }
      return state.zonePalette;
    }

    function zoneStyle(probability, searched = false) {
      const palette = mapPalette();
      if (searched) return { fill: palette.searched, fillOpacity: palette.searchedOpacity };
      const band = zoneBand(probability);
      return { fill: palette.colors[band], fillOpacity: palette.opacity[band] };
    }

    function mapSegmentsAt(result, minute) {
      return zoneSegmentsAt(result.grid, result.segments, minute);
    }

    function renderMapLayers(result, fit, drawHeat = true) {
      const map = state.map;
      if (!map) return;
      if (drawHeat && state.showHeat) showHeat(interpolateGrid(result.grid, $('#timelineInput').value));
      map.setLayer('routes', activeRoutes(result).flatMap(route => {
        const stroke = cssToken(route.kind === 'home' ? '--gt-safe' : '--gt-anchor');
        return [ { type: 'line', points: route.points, style: { stroke, width: 10, opacity: .16 } },
          { type: 'line', points: route.points, style: { stroke, width: 2.2, opacity: .9 } } ];
      }));
      map.setLayer('poi', pointMarkers(result));
      renderZones(result, null);
      if (fit) fitMap();
    }

    function renderZones(result, segmentOverride) {
      const map = state.map;
      if (!map) return;
      const polygons = [], labels = [];
      const segments = segmentOverride || result.segments;
      state.previewSegments = segmentOverride;
      const selectedId = segmentOverride
        ? segments.find(s => s.id === state.previewSelectedSegment)?.id || segments.find(s => s.status !== 'searched')?.id
        : state.selectedSegment;
      const limit = mobile.matches ? 5 : 8;
      const palette = mapPalette();
      for (const s of segments) {
        const searched = s.status === 'searched';
        const selected = s.id === selectedId;
        const stroke = selected ? palette.accent : searched ? palette.text3 : palette.text2;
        const fill = state.showHeat ? { fill: null, fillOpacity: 0 } : zoneStyle(s.poa, searched);
        const shape = { type: 'polygon', points: s.polygon, style: {
          stroke, width: selected ? 2.5 : searched ? 1.2 : 1, strokeOpacity: selected ? 1 : searched ? .72 : .68,
          ...fill,
          dash: searched ? '4 4' : undefined,
        } };
        if (selected) polygons.push(shape);
        else polygons.unshift(shape);
        const order = s.rank - 1;
        if (order >= limit && !selected && !searched) continue;
        labels.push({ type: 'marker', at: labelPoint(s.polygon), cls: 'lab-map-rank', z: order === 0 ? 45 : 20,
          title: s.name + ' · ' + percent(s.poa),
          html: '<span class="lab-segment-marker" data-selected="' + selected + '" data-searched="' + searched + '" data-order="' + order + '">' +
            esc(s.id) + '<em class="lab-segment-percent">' + esc(zonePercent(s.poa)) + '</em></span>' });
      }
      map.setLayer('segments', polygons);
      map.setLayer('rank-labels', labels);
      arrangeMarkers();
    }

    function showHeat(grid) {
      if (state.map && grid) state.map.setHeat('probability', state.showHeat ? { ...grid, opacity: .6 } : null);
    }

    function hitSegment(point) {
      return (state.previewSegments || state.result.segments).find(({ polygon }) => {
        let inside = false;
        const [x, y] = point;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
          const [ax, ay] = polygon[i], [bx, by] = polygon[j];
          if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
        }
        return inside;
      });
    }

    function drawCurve(curve) {
      const svg = $('#searchCurve');
      if (!curve?.length) {
        svg.onpointermove = svg.onpointerdown = svg.onkeydown = null;
        $('#curveReadout').textContent = '';
        svg.innerHTML = '<text x="160" y="62" text-anchor="middle" class="curve-axis-label">暂无曲线数据</text>';
        return;
      }
      const x0 = 40, x1 = 311, y0 = 10, y1 = 96;
      const values = curveWindow(curve);
      const maxMin = CURVE_END;
      const x = p => x0 + p.min / maxMin * (x1 - x0);
      const y = v => y1 - v * (y1 - y0);
      // 只有搜完一块时才增加累计找到概率，避免把阶梯画成连续增益。
      const path = key => values.map((p, i) => (i ? 'H' + x(p) + 'V' : 'M' + x(p) + ',') + y(p[key])).join(' ');
      svg.innerHTML = [0, .5, 1].map(v => `<line x1="${x0}" y1="${y(v)}" x2="${x1}" y2="${y(v)}" class="curve-gridline"/>
        <text x="1" y="${y(v) + 4}" class="curve-axis-label">${percent(v)}</text>`).join('') +
        `<path d="${path('model')}" class="curve-path-model"/><path d="${path('ring')}" class="curve-path-ring"/>
        ${[0,60,120,180,240].map(min => `<text x="${x({min})}" y="116" text-anchor="${min === maxMin ? 'end' : 'middle'}" class="curve-axis-label">${min}${min === maxMin ? ' 分钟' : ''}</text>`).join('')}
        <g id="curveCursor"><line y1="6" y2="${y1}" stroke="var(--gt-text-3)" stroke-dasharray="2 4"/>
        <circle class="curve-point-model" r="5"/><circle class="curve-point-ring" r="3"/></g>`;
      svg.setAttribute('aria-valuemax', maxMin);
      let cursor;
      const read = minute => {
        const p = curveAt(values, Math.round(minute));
        cursor = p.min;
        $('#curveCursor').setAttribute('transform', 'translate(' + x(p) + ',0)');
        $('.curve-point-model').setAttribute('cy', y(p.model));
        $('.curve-point-ring').setAttribute('cy', y(p.ring));
        const label = formatNumber(p.min) + ' 分钟　按概率 ' + precise(p.model) + '　由近到远 ' + precise(p.ring);
        $('#curveReadout').textContent = label;
        svg.setAttribute('aria-valuenow', cursor);
        svg.setAttribute('aria-valuetext', label);
      };
      svg.onpointermove = svg.onpointerdown = (e) => {
        const pos = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse()).x;
        read((pos - x0) * maxMin / (x1 - x0));
      };
      svg.onkeydown = e => {
        const target = { ArrowLeft: cursor - 1, ArrowRight: cursor + 1, Home: 0, End: maxMin }[e.key];
        if (target != null) { e.preventDefault(); read(target); }
      };
      read(60);
    }

    function renderBayes(change) {
      const panel = $('#bayesPanel');
      panel.hidden = !change?.show;
      if (panel.hidden) return;
      const s = change.searchedRows.at(-1), receiver = change.receivers[0];
      $('#undoSearchButton').dataset.remove = s.id;
      $('#bayesSummary').textContent = s.id + ' 区搜空，按 ' + percent(s.pod) + ' 检出率重算。' +
        (receiver ? '未搜区域按比例上调，' + receiver.id + ' 区增幅最大。' : '仍有漏检的可能。');
      $('#bayesRows').innerHTML = [s, ...change.receivers.slice(0, 2)].map(row =>
        `<div class="bayes-row"><span>${esc(row.id)} 区</span><strong>${esc(precise(row.before))} → ${row.after == null ? '退出优先列表' : esc(precise(row.after))}</strong></div>`).join('');
    }

    function renderSegments(result) {
      const host = $('#segmentList');
      const segments = priorityList(result.segments);
      host.innerHTML = segments.map((s, index) => {
        const selected = s.id === state.selectedSegment;
        const reasons = (s.reasons || []).join(' · ');
        return `<li class="segment-row${selected ? ' is-selected' : ''}" data-segment-id="${esc(s.id)}">
          <button type="button" class="segment-select" data-select-id="${esc(s.id)}" aria-pressed="${selected}">
            <span class="segment-rank">${index + 1}</span>
            <strong>${esc(s.id)}　${esc(s.direction || s.name)}</strong>
            <span class="segment-area">${areaLabel(s.areaKm2)}</span>
            <span class="segment-probability">${esc(precise(s.poa))}</span>
            <span class="segment-reason" title="${esc(reasons)}">${esc(reasons || s.ringLabel || s.name)}</span>
          </button>
          <div class="segment-actions">
            <span>步行 ${Math.round(s.walkMin)} 分 · 搜寻 ${Math.round(s.sweepMin)} 分</span>
            <button type="button" class="search-mark-button" data-search-id="${esc(s.id)}">搜过了，没找到</button>
          </div>
        </li>`;
      }).join('');
      $('#coveredLabel').textContent = '未搜 ' + segments.length + ' 区，合计 ' + precise(segments.reduce((sum,s) => sum + s.poa, 0));
      const searches = searchedPayload(state.searches).reverse();
      $('#searchedGroup').hidden = !searches.length;
      $('#searchedHeading').textContent = '已搜 ' + searches.length + ' 区';
      $('#searchedList').innerHTML = searches.map(({ id, pod }) => {
        const row = result.segments.find(s => s.id === id);
        return `<li data-segment-id="${esc(id)}"><strong>${esc(id)} 区</strong><span>检出率 ${percent(pod)}</span>
          <span>${row ? '剩余 ' + esc(precise(row.poa)) : '已退出优先列表'}</span>
          <button type="button" class="undo-button" data-remove="${esc(id)}" aria-label="撤销 ${esc(id)} 区的搜索">撤销</button></li>`;
      }).join('');
      const teams = result.plan.assign || [];
      $('#planDetail').innerHTML = '<p>' + esc(result.plan.summary) + '</p>' + teams.map(team =>
        `<p>第 ${esc(team.searcher)} 人　${team.segmentIds.map(esc).join(' → ') || '待命'}　${minuteLabel(team.totalMin)}</p>`).join('') +
        '<h3>风险点仅作提醒，不计入概率</h3>' + ((result.hazards || []).map(h =>
          `<p>${esc(h.name)} · ${esc(h.kind)} · ${Math.round(h.distanceM)} 米<br>${esc(h.advice)}</p>`).join('') || '<p>本场景未返回风险点。</p>');
    }

    function renderPipeline(result) {
      const list = $('#pipelineList');
      list.replaceChildren();
      (result.pipeline || []).forEach((step, index) => {
        const li = doc.createElement('li');
        li.className = 'pipeline-step';
        li.style.animationDelay = `${Math.min(index * 70, 420)}ms`;
        li.dataset.ok = String(step.ok !== false);
        const safe = sanitize(step);
        const recorded = step.recordedAt || (result.mode === 'recorded' && step.source !== 'local' && state.recordedAt);
        const sources = { mcp: '高德 MCP', live: '高德 Web', local: '本地计算', snapshot: '录制快照', cache: '缓存', estimate: '估算', mock: '模拟' };
        const origin = (recorded ? '录制 ' + recordedTime(recorded) + ' · ' : step.reused ? '复用 · ' : ['mcp', 'live'].includes(step.source) ? '实时 · ' : '') +
          (sources[step.source] || step.source || step.provider);
        li.innerHTML = `<h3>${esc(step.title || step.api || step.id)}</h3>
          <div class="pipeline-meta">${esc(step.api || '本地计算')} · ${esc(origin)} · ${formatNumber(step.ms || 0)} ms</div>
          <p class="pipeline-effect">${esc(step.contributes || step.detail || '本步骤未改变排序')}</p>
          ${step.fallback ? '<p class="field-note">降级原因　' + esc(step.fallback) + '</p>' : ''}
          <details><summary>查看脱敏参数与响应摘要</summary><pre class="pipeline-json">${esc(JSON.stringify(safe, null, 2))}</pre>
          <button class="quiet-button" type="button" data-copy-pipeline="${index}">复制此步骤 JSON</button></details>`;
        list.appendChild(li);
      });
      $('#pipelineIntro').textContent = sourceLabel(result.mode) + '场景 · ' + (result.externalCalls ? '本次外呼 ' + result.externalCalls + ' 次' : '本次未外呼') +
        '。复用步骤显示原始来源和当时耗时。';
    }

    function renderModel(result) {
      const model = result.model || {};
      const host = $('#modelParams');
      host.replaceChildren();
      (model.params || []).forEach((param) => {
        const row = doc.createElement('div');
        row.className = 'model-param';
        row.innerHTML = `<strong>${esc(param.label || param.key || '模型参数')}</strong><span>${esc(param.value == null ? '—' : param.value)} · ${esc(param.basis || '设计假设')}</span><small>${esc(param.note || '')}</small>`;
        host.appendChild(row);
      });
      if (!host.children.length) host.innerHTML = '<div class="model-param"><strong>模型参数</strong><span>服务端未返回</span><small>当前结论仍以接口 Result 为准。</small></div>';
      const limits = $('#modelLimits');
      limits.replaceChildren();
      (model.limits || ['概率是搜索决策参考，不是位置保证。', '曲线展示模型预期，真实搜寻效果尚未验证。']).forEach((text) => {
        const li = doc.createElement('li'); li.textContent = text; limits.appendChild(li);
      });
      const address = `${location.origin}/mcp`;
      $('#mcpAddress').textContent = address;
      $('#mcpConfig').textContent = JSON.stringify({ mcpServers: { guitu: { url: address } } }, null, 2);
    }

    function renderResult(result, options = {}) {
      if (!result?.input || !result.grid) throw new Error('推演缺少场景或热力数据');
      stopPlayback();
      cancelAnimationFrame(state.heatAnimation);
      if (state.recordedAt) result.mode = 'recorded';
      state.result = result;
      state.previewSelectedSegment = null;
      const frames = result.grid.frames;
      for (const f of frames) {
        if (typeof f.data === 'string') f.data = decodeHeatFrame(f.data, result.grid.rows * result.grid.cols);
      }
      if (options.reset) {
        state.baseline = result;
        state.searches = {};
        state.searchSnapshots = {};
        resetControls(result);
      }
      const top = firstTodo(result);
      state.selectedSegment = top?.id;
      $('#leadTime').textContent = '失联 ' + minuteLabel(result.input.elapsedMin) + ' · ' + result.input.searchers + ' 人搜寻';
      $('#resultHeadline').textContent = top ? '先搜 ' + top.id + ' 区，' + segmentLocation(top) : '优先区域已搜完';
      $('#leadProbability').textContent = top ? precise(top.poa) : '—';
      $('#leadArea').textContent = top ? areaLabel(top.areaKm2) : '—';
      $('#leadWalk').textContent = top ? minuteLabel(top.walkMin) : '—';
      $('#resultSubline').textContent = top ? '预计搜寻 ' + minuteLabel(top.sweepMin) + '。' + (top.reasons || []).slice(0, 2).join('，') + '。' : '请扩大范围或复查。';
      $('#riskReadout').textContent = result.wri ? '走失风险 ' + result.wri.score + ' 分 · ' + result.wri.label : '没有家庭位置，未计算走失风险';
      setSource($('#resultSource'), result);
      $('#modeLabel').textContent = (state.caseId === 'guard' ? '守护会话' : result.city || result.title) + ' · ' + sourceLabel(result.mode);
      $('#modeLabel').parentElement.dataset.kind = result.mode;
      $('#noticeList').innerHTML = (result.notices || []).map(note => '<p>' + esc(note) + '</p>').join('');
      const input = $('#timelineInput');
      input.min = Math.floor(Math.min(frames[0].t, state.baseline.input.elapsedMin));
      input.max = Math.ceil(Math.max(frames[frames.length - 1].t, state.baseline.input.elapsedMin));
      input.value = result.input.elapsedMin;
      $('#timelineTicks').innerHTML = [input.min, input.max].map(t => '<span>' + minuteLabel(t) + '</span>').join('');
      displayTime(false);
      renderSegments(result);
      drawCurve(result.plan.curve);
      const searched = searchedPayload(state.searches);
      const initial = options.before || result.segments.map(s => ({ ...s, poa: s.poaInitial ?? s.poa }));
      renderBayes(bayesChange(initial, result.segments, searched, state.searchSnapshots));
      renderMapLayers(result, options.reset || !state.manualView, !options.from);
      if (options.from) animateHeat(options.from, result, Number(input.value));
      $('.result-scroll').scrollTop = 0;
      $('#controlStatus').textContent = options.status || '';
      setBusy(state.updating);
    }

    function restoreTimelineAfterFailure(result) {
      const restored = restoreCommittedTimelineState(result);
      state.previewing = restored.previewing;
      state.updating = restored.updating;
      state.previewSegments = restored.previewSegments;
      state.previewSelectedSegment = restored.previewSelectedSegment;
      if (restored.elapsedMin != null) $('#timelineInput').value = restored.elapsedMin;
      displayTime();
      setBusy(false);
    }

    function setupMap(result) {
      const map = state.map;
      if (map.kind === 'static') {
        const center = result.input.lastSeen;
        map.setBasemap({ center, zoom: 14, size: [1024, 1024] });
        const b = state.cfg.demo?.basemapWide;
        const [lon, lat] = asLL(center);
        const bounds = b?.bounds;
        const covered = bounds && lon > bounds.west && lon < bounds.east && lat > bounds.south && lat < bounds.north;
        map.setUnderlay(covered ? { ...b, url: '/api/demo/basemap_wide' } : null).then(loaded => {
          if (state.result?.sceneId !== result.sceneId) return;
          $('#mapAttribution').textContent = loaded ? '录制底图 © 高德地图' : '空间示意 · 无街道底图';
        });
        map.setLayer('context', referenceGrid(center));
      }
      $('#engineBadge').textContent = map.kind === 'amap' ? '高德 JS API' : '静态地图';
    }

    async function initMap(result) {
      const center = result.input.lastSeen;
      const prefer = new URLSearchParams(location.search).get('map') || 'auto';
      state.map = await GuituMap.create($('#map'), {
        config: state.cfg, prefer, center, basemap: { center, zoom: 14, size: [1024, 1024] }, sdkTimeout: 1600,
        order: ['context', 'segments', 'routes', 'poi', 'rank-labels'],
      });
      state.map.onClick = (point) => {
        if (state.picking) return choosePoint(point, '地图选点');
        const s = hitSegment(point);
        if (s) selectSegment(s.id, true);
      };
      state.map.onUserMove = () => { state.manualView = true; };
      if (state.map.kind === 'amap') {
        state.map.map.on('dragstart', state.map.onUserMove);
        state.map.map.on('zoomend', arrangeMarkers);
        state.map.map.on('moveend', arrangeMarkers);
        $('#mapAttribution').textContent = '';
      } else {
        new MutationObserver(arrangeMarkers).observe(state.map.world, {attributes: true, attributeFilter: ['style']});
      }
      setupMap(state.result);
      renderMapLayers(state.result, true);
      new ResizeObserver(() => {
        if (!state.manualView) fitMap();
      }).observe($('#map'));
    }

    function showScene(result, id, status) {
      const preset = state.presets.find(p => p.id === id);
      state.caseId = id;
      state.recordedAt = preset?.recordedAt || '';
      if (preset) result.mode = 'recorded';
      $('#caseSelect option[data-extra]')?.remove();
      if (!preset) {
        const extra = new Option(id === 'guard' ? '当前守护场景' : '我的地点', id);
        extra.dataset.extra = 'true';
        $('#caseSelect').appendChild(extra);
      }
      $('#caseSelect').value = id;
      $('#caseMeta').textContent = preset ? recordedTime(preset.recordedAt) + ' 录制 · 人物与家庭信息为虚构' : result.address || result.title;
      const origin = id === 'guard' ? '来自当前守护会话 · 已沿用最后位置和失联时长' : state.guardFallback;
      $('#sceneOrigin').textContent = origin || '';
      $('#sceneOrigin').hidden = !origin;
      state.guardFallback = '';
      doc.title = '走失推演台' + (id === 'guard' ? ' · 来自守护会话' : '') + ' · 归途雷达';
      if (state.map) setupMap(result);
      renderResult(result, { reset: true, status });
      if (!state.map && !state.mapPending) state.mapPending = initMap(result).catch(error => showError(error.message));
    }

    function beginRequest() {
      clearTimeout(state.paramTimer);
      stopPlayback();
      state.previewing = false;
      state.interrupted = false;
      state.updating = true;
      return ++state.serial;
    }

    async function loadPreset(id) {
      const previous = state.result;
      const serial = beginRequest();
      setBusy(true);
      $('#controlStatus').textContent = '载入录制案例…';
      try {
        const result = await requestJSON('/api/lab/preset?id=' + encodeURIComponent(id));
        if (serial === state.serial) showScene(result, id, '参数调整不消耗实时额度');
      } catch (error) {
        if (serial !== state.serial) return;
        $('#caseSelect').value = state.caseId;
        if (previous) restoreTimelineAfterFailure(previous);
        showError(error.message);
      } finally {
        if (serial === state.serial) { state.updating = false; setBusy(false); }
      }
    }

    function setAvailability({live, budget}) {
      state.live = live && budget?.runsRemaining !== 0;
      $('#budgetLabel').textContent = live ? '实时剩余 ' + budget.runsRemaining + ' 次' : '离线模式';
      $('#placeHint').textContent = state.live ? '确认后使用实时额度。新地点不会沿用案例的家庭位置与锚点。' :
        (live ? '今日实时推演额度已用完，请切换录制城市。' : '离线模式不能推演新地点。请选择录制城市，仍可调参和标记已搜。');
      $('.place-search-wrap').hidden = $('#mapPickButton').hidden = !state.live;
      $('#chooseRecording').hidden = state.live;
      if (!state.live) clearPick();
    }

    function refreshBudget() {
      requestJSON('/api/lab/presets').then(setAvailability).catch(() => { $('#budgetLabel').textContent = '实时额度待刷新'; });
    }

    async function fetchGuardScene() {
      const heat = await requestJSON('/api/guard/heat');
      if (!heat.ready || !heat.sceneId) throw new Error('守护会话尚未升级为走失搜寻');
      return postJSON('/api/lab/update', { sceneId: heat.sceneId, searched: [] });
    }

    async function bootstrap() {
      const [cfg, payload] = await Promise.all([requestJSON('/api/config').catch(() => ({ mode: 'mock' })), requestJSON('/api/lab/presets')]);
      state.cfg = cfg;
      const id = populateCaseOptions(payload.presets);
      setAvailability(payload);
      try { $('#firstHint').hidden = localStorage.getItem('lab.searchHint') === 'seen'; }
      catch (_) { $('#firstHint').hidden = false; }
      if (new URLSearchParams(location.search).get('from') === 'guard') {
        try {
          const result = await fetchGuardScene();
          showScene(result, 'guard', '已接管当前守护场景，本次未外呼');
          return;
        } catch (error) { state.guardFallback = error.message + '，已打开北京录制案例。'; }
      }
      if (!id) throw new Error('没有可用的录制案例');
      await loadPreset(id);
    }

    function selectSegment(id, fromMap = false) {
      if (state.previewSegments) {
        if (!state.previewSegments.some(s => s.id === id)) return;
        state.previewSelectedSegment = id;
        renderZones(state.result, state.previewSegments);
        return;
      }
      state.selectedSegment = id;
      if (fromMap) {
        const searched = $$('#searchedList li').find(row => row.dataset.segmentId === id);
        searched?.scrollIntoView({ block: 'nearest' });
      }
      $$('.segment-row').forEach(row => {
        const selected = row.dataset.segmentId === id;
        row.classList.toggle('is-selected', selected);
        $('.segment-select', row).setAttribute('aria-pressed', String(selected));
        if (selected && fromMap) row.scrollIntoView({ block: 'nearest' });
      });
      if (!fromMap && state.manualView) fitMap(true);
      renderZones(state.result, null);
    }

    function animateHeat(fromResult, toResult, minute) {
      if (!state.map) return;
      cancelAnimationFrame(state.heatAnimation);
      const from = interpolateGrid(fromResult.grid, minute);
      const to = interpolateGrid(toResult.grid, minute);
      if (!from || !to || from.data.length !== to.data.length) {
        renderMapLayers(toResult, false);
        return;
      }
      const started = performance.now();
      const duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : 460;
      const tick = (now) => {
        const ratio = clamp((now - started) / duration, 0, 1);
        const blended = blendHeatGrid(from, to, 1 - Math.pow(1 - ratio, 3));
        showHeat(blended);
        if (ratio < 1) state.heatAnimation = requestAnimationFrame(tick);
        else state.heatAnimation = 0;
      };
      state.heatAnimation = requestAnimationFrame(tick);
    }

    function offerReload(nextSearches, action, params) {
      const custom = state.caseId === 'custom';
      const dialog = $('#expiredDialog');
      $('#expiredMessage').textContent = custom && !state.live
        ? '当前无法实时推演。可保留上次结果，或在参数中切换录制城市。'
        : '将恢复推演参数和已搜清单。' + (custom ? '重新查询此地点可能消耗 1 次实时额度。'
          : state.caseId === 'guard' ? '若守护会话的最后位置已变，将改用新位置并清空旧分区记录。' : '重新载入录制案例不消耗实时额度。');
      $('#reloadScene').hidden = custom && !state.live;
      $('#reloadScene').textContent = custom ? '重新推演此地点' : state.caseId === 'guard' ? '重新载入守护会话' : '重新载入当前案例';
      // 保留未提交的时长和本次搜空或撤销动作。只有用户明确点击才可能触发新的 run。
      const retry = { params };
      $('#reloadScene').onclick = () => updateScene(nextSearches, action, retry);
      dialog.showModal();
    }

    async function reloadBaseline() {
      if (state.caseId === 'guard') return fetchGuardScene();
      if (state.caseId !== 'custom') return requestJSON('/api/lab/preset?id=' + encodeURIComponent(state.caseId));
      try {
        return await postJSON('/api/lab/run', state.customInput, AbortSignal.timeout(60000));
      } finally {
        refreshBudget();
      }
    }

    async function updateScene(nextSearches = state.searches, action = null, retry = null) {
      const previous = state.result;
      if (!previous) return;
      const serial = beginRequest();
      setBusy(true);
      const params = retry?.params || (action?.reset ? initialParams(state.baseline) : currentParams());
      const dialog = $('#expiredDialog');
      $('#controlStatus').textContent = retry ? '正在重新载入…' : '正在重算…';
      try {
        if (retry) {
          $('#expiredMessage').textContent = '正在重新载入并恢复参数与已搜清单…';
          // 获取新场景后如重算遇到网络错误，重试只发 update，避免重复扣费。
          if (!retry.baseline) retry.baseline = await reloadBaseline();
          if (serial !== state.serial) return;
          if (retry.baseline.input.lastSeen !== previous.input.lastSeen) {
            dialog.close();
            showScene(retry.baseline, state.caseId, '最后位置已变，已重新开始推演');
            toast('最后位置已变，未沿用旧分区记录');
            return;
          }
        }
        const result = await postJSON('/api/lab/update', updateBody(retry?.baseline || previous, params, nextSearches));
        if (serial !== state.serial) return;
        if (retry) {
          state.baseline = retry.baseline;
          $('#weatherInput option[value="scene"]').textContent = state.baseline.input.weather?.text || '场景天气';
          dialog.close();
          toast('已恢复推演参数与已搜清单');
        }
        const marked = action?.pod && previous.segments.find(s => s.id === action.id);
        if (marked) state.searchSnapshots[action.id] = marked;
        for (const id of Object.keys(state.searchSnapshots)) if (!(id in nextSearches)) delete state.searchSnapshots[id];
        state.searches = nextSearches;
        renderResult(result, {
          reset: action?.reset === true,
          from: action && !action.reset ? previous : null,
          before: action?.pod ? previous.segments : null,
          status: action?.pod ? '已记录搜索结果，概率图重新归一' : action?.reset ? '已恢复初始参数' : action ? '已撤销搜索' : '已按新参数重算',
        });
        if (action?.pod) $('#undoSearchButton').focus({ preventScroll: true });
        else if (action) $('.segment-select')?.focus({ preventScroll: true });
      } catch (error) {
        if (serial !== state.serial) return;
        restoreTimelineAfterFailure(previous);
        if (retry) {
          if (error.status === 410) retry.baseline = null;
          const failure = runFailure(error);
          if (failure.exhausted && state.caseId === 'custom') {
            setAvailability({ live: true, budget: error.budget });
            $('#reloadScene').hidden = true;
          }
          $('#expiredMessage').textContent = error.status === 429 ? failure.title + '。' + failure.message :
            '重新载入失败。' + error.message + '。可重试或保留上次结果。';
          $('#controlStatus').textContent = '重载失败，仍显示上次结果';
        } else if (error.status === 410) {
          $('#controlStatus').textContent = '场景已过期，仍显示上次结果';
          offerReload(nextSearches, action, params);
        } else showError(error.message + '。仍显示上次结果。');
      } finally {
        if (serial === state.serial) { state.updating = false; setBusy(false); }
      }
    }

    function setBusy(busy) {
      $('#caseSelect').disabled = busy;
      $('#resetCaseButton').disabled = busy;
      $('#reloadScene').disabled = $('#keepScene').disabled = busy;
      $$('.search-mark-button').forEach(button => { button.disabled = busy; });
      $('#runButton').disabled = busy || !state.live;
    }

    function scheduleParamUpdate() {
      syncControlOutputs();
      if (!state.result) return;
      beginRequest();
      state.paramTimer = setTimeout(() => updateScene(), 160);
    }

    function openPodDialog(id) {
      if (state.updating || state.previewing) return toast('请先暂停播放，等待分区更新后再标记');
      state.pendingPodFor = id;
      $('#podTitle').textContent = id + ' 区 · 选择搜寻仔细程度';
      $('#podDialog').showModal();
    }

    function removeSearch(id) {
      if (state.updating || state.previewing) return toast('请等待分区更新后再撤销');
      const next = { ...state.searches };
      delete next[id];
      updateScene(next, { id });
    }

    function toggleControls(open) {
      $('#controlsPanel').classList.toggle('is-open', open);
      $('#mobileControlsOpen').setAttribute('aria-expanded', String(open));
      if (mobile.matches) {
        $('.lab-map-stage').inert = open;
        $('.lab-results').inert = open;
        if (open) $('#mobileControlsClose').focus();
        else $('#mobileControlsOpen').focus();
      }
    }

    function clearPick() {
      clearTimeout(state.placeTimer);
      state.lookup = null;
      $('#placeProgress').hidden = true;
      state.picking = false;
      state.point = null;
      $('#pickPrompt').hidden = true;
      $('#placeChoice').hidden = true;
      $('#placeSuggestions').hidden = true;
      $('#map').classList.remove('is-picking');
      state.map?.setLayer('pick', []);
    }

    function choosePoint(point, name) {
      if (point.length !== 2 || !point.every(Number.isFinite)) return toast('地点缺少有效坐标');
      clearPick();
      state.point = { lastSeen: point.map(n => n.toFixed(6)).join(','), lastSeenName: name };
      placeProgress(2, '已选定位置，请确认后推演。');
      $('#placeChoice').hidden = false;
      $('#pickReadout').textContent = name + ' · ' + state.point.lastSeen;
      $('#runButton').disabled = !state.live;
      $('#placeChooser').open = true;
      state.map?.setLayer('pick', [{ type: 'marker', at: point, z: 80, html: '<span class="pick-dot"></span>' }]);
      if (mobile.matches) toggleControls(true);
      $('#placeChoice').scrollIntoView({ block: 'nearest' });
      $('#runButton').focus();
    }

    function placeProgress(step, message) {
      $('#placeProgress').hidden = false;
      $('#placeProgress progress').value = step;
      $('#placeProgress span').textContent = message;
    }

    async function runAt() {
      if (!state.live || !state.point || !state.result || state.updating) return;
      const previous = state.result;
      const serial = beginRequest();
      setBusy(true);
      const params = currentParams();
      const request = { ...params, ...state.point, anchors: [], weather: params.weather === 'scene' ? 'live' : params.weather };
      const dialog = $('#runDialog');
      const done = $('#runDone');
      const steps = $$('#runSteps li');
      steps.forEach(step => delete step.dataset.state);
      steps[0].dataset.state = 'done';
      done.hidden = true;
      $('#runLocation').textContent = state.point.lastSeenName;
      $('#runTitle').textContent = '正在推演新地点';
      dialog.dataset.phase = 'pending';
      dialog.showModal();
      // run 是单次请求。等待服务端返回期间只显示真实耗时，不模拟子步骤完成时间。
      const started = performance.now();
      const progress = () => { $('#runStatus').textContent = '等待实时查询结果 · ' + Math.floor((performance.now() - started) / 1000) + ' 秒'; };
      progress();
      const timer = setInterval(progress, 1000);
      try {
        const result = await postJSON('/api/lab/run', request, AbortSignal.timeout(60000));
        if (serial !== state.serial) return;
        state.customInput = request;
        showScene(result, 'custom', '新地点推演完成');
        if (mobile.matches) toggleControls(false);
        dialog.dataset.phase = 'done';
        $('#runTitle').textContent = '新地点推演完成';
        const degraded = (result.pipeline || []).some(step => step.source !== 'local' && step.ok === false);
        steps[1].dataset.state = degraded ? 'partial' : 'done';
        steps[2].dataset.state = 'done';
        $('#runStatus').textContent = $('#resultHeadline').textContent + '。' +
          (degraded ? '部分查询未成功，已保留降级说明。' : '实时查询已完成。') +
          '可在推演步骤查看各项来源。';
        done.textContent = '查看结果';
      } catch (error) {
        if (serial !== state.serial) return;
        restoreTimelineAfterFailure(previous);
        const failure = runFailure(error);
        if (failure.exhausted) setAvailability({ live: true, budget: error.budget });
        dialog.dataset.phase = 'error';
        $('#runTitle').textContent = failure.title;
        $('#runStatus').textContent = failure.message;
        done.textContent = failure.exhausted ? '选择录制城市' : '返回选点';
      } finally {
        clearInterval(timer);
        if (serial === state.serial) { state.updating = false; setBusy(false); }
        done.hidden = false;
        done.focus();
        if (state.live && dialog.dataset.phase === 'done') refreshBudget();
      }
    }

    function mapCenterPoint() {
      if (!state.map) return null;
      if (state.map.kind === 'amap') {
        const center = state.map.map.getCenter();
        return [center.getLng(), center.getLat()];
      }
      const rect = $('#map').getBoundingClientRect();
      const x = (rect.width / 2 - state.map.view.tx) / state.map.view.s;
      const y = (rect.height / 2 - state.map.view.ty) / state.map.view.s;
      return state.map.unproject([x, y]);
    }

    function displayTime(draw = true) {
      if (!state.result) return;
      const value = Number($('#timelineInput').value);
      const label = minuteLabel(value);
      const preview = value !== Number(state.result.input.elapsedMin);
      $('#timelineValue').textContent = label;
      $('#timelineInput').setAttribute('aria-valuetext', label);
      $('#mapElapsedLabel').textContent = (preview ? '预览 ' : '') + label;
      $('#timelineReset').disabled = value === Number(state.baseline.input.elapsedMin) && !state.timelineTimer;
      $('#timelineReset').textContent = '恢复初始时长 · ' + minuteLabel(state.baseline.input.elapsedMin);
      $('#map').classList.toggle('is-preview', preview);
      $('#previewNotice').hidden = !preview;
      $('.lab-results').classList.toggle('is-preview', preview);
      if (draw) {
        cancelAnimationFrame(state.heatAnimation);
        if (state.showHeat) showHeat(interpolateGrid(state.result.grid, value));
        renderZones(state.result, state.previewing ? mapSegmentsAt(state.result, value) : null);
      }
    }

    function stopPlayback() {
      clearInterval(state.timelineTimer);
      state.timelineTimer = 0;
      $('#playTimelineButton').textContent = '▶';
      $('#playTimelineButton').setAttribute('aria-label', '播放时间变化');
    }

    function previewTime() {
      if (!state.result) return;
      const next = timelineInteractionState(state.result, Number($('#timelineInput').value));
      if (state.updating) {
        state.serial += 1;
        state.updating = false;
        state.interrupted = true;
        setBusy(false);
      }
      if (next.previewing && !state.previewing) {
        clearTimeout(state.paramTimer);
        state.serial += 1;
        state.previewing = true;
        state.previewSelectedSegment = null;
      }
      if (!next.previewing) {
        state.previewing = false;
        state.previewSegments = null;
        state.previewSelectedSegment = null;
      }
      displayTime();
      // 拖动打断过参数重算，回到原时刻时浏览器未必触发 change，须在此补算。
      if (!next.previewing && state.interrupted) scheduleParamUpdate();
    }

    function commitTime() {
      stopPlayback();
      if (!state.result) return;
      if (!state.updating && Number($('#timelineInput').value) === Number(state.result.input.elapsedMin)) {
        state.previewing = false;
        state.previewSegments = null;
        state.previewSelectedSegment = null;
        state.updating = false;
        setBusy(false);
        displayTime();
        return;
      }
      state.previewing = false;
      updateScene();
    }

    function toggleTimelinePlay() {
      if (state.timelineTimer) { commitTime(); return; }
      if (!state.result || state.updating) return;
      $('#playTimelineButton').textContent = 'Ⅱ';
      $('#playTimelineButton').setAttribute('aria-label', '暂停时间变化');
      const input = $('#timelineInput');
      if (Number(input.value) >= Number(input.max)) input.value = input.min;
      previewTime();
      state.timelineTimer = setInterval(() => {
        input.value = Number(input.value) + 1;
        previewTime();
        if (Number(input.value) >= Number(input.max)) commitTime();
      }, 90);
    }

    async function lookupPlaces(query) {
      const q = query.trim();
      if (!state.live || q.length < 2) return;
      const lookup = state.lookup = {};
      placeProgress(0, '正在查询地点…');
      try {
        const city = (state.result && state.result.city) || '';
        const payload = await requestJSON(`/api/place/tips?keywords=${encodeURIComponent(q)}&city=${encodeURIComponent(city)}`);
        if (state.lookup !== lookup) return;
        const places = payload.results || [];
        const host = $('#placeSuggestions');
        host.replaceChildren();
        places.forEach((place) => {
          const button = doc.createElement('button');
          button.type = 'button'; button.className = 'place-suggestion'; 
          button.innerHTML = `<strong>${esc(place.name || place.title || '地点')}</strong><small>${esc(place.address || place.district || place.location || '')}</small>`;
          button.addEventListener('click', () => {
            host.hidden = true;
            if (!place.location) { toast('该地点没有可用坐标'); return; }
            choosePoint(asLL(place.location), place.name || place.title || '地图搜索地点');
          });
          host.appendChild(button);
        });
        host.hidden = !places.length;
        placeProgress(1, places.length ? '请选择最后出现的位置。' : '没有匹配的地点，请换个关键词或在地图上选点。');
      } catch (error) {
        if (state.lookup !== lookup) return;
        $('#placeSuggestions').hidden = true;
        placeProgress(0, error.status === 429 ? '地点查询次数已达上限，请在地图上选点或切换录制城市。' : '查询地点失败，请重试或在地图上选点。');
      }
    }

    async function copyText(text, source) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {
        const node = doc.createElement('textarea');
        node.value = text; node.setAttribute('readonly', '');
        node.style.position = 'fixed'; node.style.opacity = '0';
        source.closest('dialog').appendChild(node); node.select();
        let copied = false;
        try { copied = doc.execCommand('copy'); } catch (_) {} finally { node.remove(); }
        if (copied) return 'copied';
        const selection = window.getSelection();
        const range = doc.createRange();
        range.selectNodeContents(source);
        selection.removeAllRanges();
        selection.addRange(range);
        source.tabIndex = 0;
        source.focus();
        return 'selected';
      }
    }

    function bind() {
      $('#heatToggle').addEventListener('click', () => {
        state.showHeat = !state.showHeat;
        $('#heatToggle').setAttribute('aria-pressed', String(state.showHeat));
        $('#heatToggle').textContent = state.showHeat ? '隐藏概率分布' : '显示概率分布';
        $('.legend-heat').hidden = !state.showHeat;
        $('.legend-zones').hidden = state.showHeat;
        if (state.map && state.result) {
          cancelAnimationFrame(state.heatAnimation);
          if (state.showHeat) showHeat(interpolateGrid(state.result.grid, $('#timelineInput').value));
          else state.map.setHeat('probability', null);
          renderZones(state.result, state.previewSegments);
        }
      });
      $('#caseSelect').addEventListener('change', () => {
        loadPreset($('#caseSelect').value);
        if (mobile.matches) toggleControls(false);
      });
      ['headingInput', 'hourInput', 'weatherInput', 'searchersInput', 'anchorList'].forEach(id => {
        $('#' + id).addEventListener('input', scheduleParamUpdate);
      });
      const compass = $('#compass');
      const pointHeading = event => {
        const r = compass.getBoundingClientRect();
        const x = event.clientX - r.x - r.width / 2;
        const y = event.clientY - r.y - r.height / 2;
        setHeading(Math.hypot(x, y) < 6 ? null : (Math.round(Math.atan2(x, -y) * 180 / Math.PI) + 360) % 360);
        scheduleParamUpdate();
      };
      compass.onpointerdown = event => { compass.setPointerCapture(event.pointerId); pointHeading(event); };
      compass.onpointermove = event => { if (compass.hasPointerCapture(event.pointerId)) pointHeading(event); };
      compass.onkeydown = event => {
        const delta = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
        if (!delta && event.key !== 'Delete') return;
        event.preventDefault();
        setHeading(delta ? (Math.round(Number($('#headingInput').value)) + 360 + delta * (event.shiftKey ? 15 : 1)) % 360 : null);
        scheduleParamUpdate();
      };
      $('#timelineInput').oninput = () => { stopPlayback(); previewTime(); };
      $('#timelineInput').onchange = commitTime;
      $('#timelineReset').onclick = () => {
        if (!state.result) return;
        stopPlayback();
        $('#timelineInput').value = state.baseline.input.elapsedMin;
        previewTime();
        commitTime();
      };
      $('#playTimelineButton').onclick = toggleTimelinePlay;
      $('#mapPickButton').onclick = () => {
        if (!state.map) return;
        clearPick();
        state.picking = true;
        $('#map').classList.add('is-picking');
        $('#pickPrompt').hidden = false;
        if (mobile.matches) toggleControls(false);
        $('#map').focus();
      };
      $('#keepScene').onclick = () => $('#expiredDialog').close();
      $('#expiredDialog').oncancel = event => { if (state.updating) event.preventDefault(); };
      $('#expiredDialog').onclose = () => { $('#reloadScene').onclick = null; };
      $('#runButton').onclick = runAt;
      $('#runDialog').oncancel = event => {
        if ($('#runDialog').dataset.phase === 'pending') event.preventDefault();
      };
      $('#runDone').onclick = () => {
        $('#runDialog').close();
        if ($('#runDialog').dataset.phase === 'done') $('#map').focus();
        else if (!state.live) $('#chooseRecording').click();
        else $('#runButton').focus();
      };
      $('#chooseRecording').onclick = () => { $('#placeChooser').open = false; $('#caseSelect').focus(); };
      $('#cancelPick').onclick = $('#exitPick').onclick = clearPick;
      $('#placeChooser').ontoggle = () => { if (!$('#placeChooser').open) clearPick(); };
      $('#fitMapButton').onclick = () => fitMap(true);
      $('#zoomInButton').onclick = () => { state.manualView = true; state.map?.zoomBy(1.3); };
      $('#zoomOutButton').onclick = () => { state.manualView = true; state.map?.zoomBy(1 / 1.3); };
      $('#mobileControlsOpen').onclick = () => toggleControls(!$('#controlsPanel').classList.contains('is-open'));
      $('#mobileControlsClose').onclick = () => toggleControls(false);
      mobile.onchange = () => {
        $('.lab-map-stage').inert = $('.lab-results').inert = false;
        toggleControls(false);
        if (state.previewSegments) renderZones(state.result, state.previewSegments);
        else if (state.result) renderMapLayers(state.result, !state.manualView, false);
      };
      $('#resetCaseButton').onclick = () => {
        if (!state.baseline) return;
        $('#caseSelect').value = state.caseId;
        updateScene({}, { reset: true });
      };
      $('#segmentList').onclick = event => {
        const target = event.target.closest('button');
        if (!target) return;
        const { selectId, searchId } = target.dataset;
        if (selectId) {
          if (state.previewing) return;
          selectSegment(selectId);
        }
        else if (state.searches[searchId] != null) removeSearch(searchId);
        else openPodDialog(searchId);
      };
      const hideHint = () => {
        $('#firstHint').hidden = true;
        try { localStorage.setItem('lab.searchHint', 'seen'); } catch (_) {}
      };
      $('#dismissHint').onclick = hideHint;
      $('#trySearch').onclick = () => {
        const top = state.result && firstTodo(state.result);
        if (top) openPodDialog(top.id);
      };
      $('.result-scroll').addEventListener('click', event => {
        const button = event.target.closest('[data-remove]');
        if (button) removeSearch(button.dataset.remove);
      });

      $('#placeSearch').addEventListener('input', () => {
        clearPick();
        const query = $('#placeSearch').value;
        state.placeTimer = setTimeout(() => lookupPlaces(query), 280);
      });
      $('#placeSearch').addEventListener('keydown', (event) => {
        if (event.key === 'Escape') $('#placeSuggestions').hidden = true;
      });
      $('#podDialog').addEventListener('click', (event) => {
        const button = event.target.closest('[data-pod]');
        if (!button || !state.pendingPodFor) return;
        const id = state.pendingPodFor; const pod = Number(button.dataset.pod);
        hideHint();
        const next = { ...state.searches, [id]: pod };
        state.pendingPodFor = null; $('#podDialog').close();
        updateScene(next, { id, pod });
      });
      $('#planOpen').onclick = () => $('#planDialog').showModal();
      $('#modelOpen').onclick = () => {
        if (!state.result) return;
        renderModel(state.result);
        $('#modelDialog').showModal();
      };
      $('#pipelineOpen').onclick = () => {
        if (!state.result) return;
        renderPipeline(state.result);
        $('#pipelineDialog').showModal();
        $('#pipelineDialog .dialog-body').scrollTop = 0;
      };

      $$('[data-close-dialog]').forEach((button) => button.addEventListener('click', () => button.closest('dialog').close()));
      $('#copyMcpButton').addEventListener('click', async () => {
        const result = await copyText($('#mcpConfig').textContent, $('#mcpConfig'));
        $('#mcpCopyStatus').textContent = result === true || result === 'copied' ? '已复制' :
          result === 'selected' ? '已选中配置，请按 Ctrl+C 复制' : '复制失败，请手动选择配置';
      });
      $('#pipelineList').addEventListener('click', async (event) => {
        const button = event.target.closest('[data-copy-pipeline]');
        if (!button) return;
        const index = Number(button.dataset.copyPipeline);
        const step = (state.result.pipeline || [])[index];
        const result = await copyText(JSON.stringify(sanitize(step || {}), null, 2), button.previousElementSibling);
        button.textContent = result === true || result === 'copied' ? '已复制' :
          result === 'selected' ? '已选中，按 Ctrl+C 复制' : '复制失败';
      });
      $('#map').addEventListener('keydown', (event) => {
        if (!state.map) return;
        const moves = { ArrowUp: [0, 48], ArrowDown: [0, -48], ArrowLeft: [48, 0], ArrowRight: [-48, 0] };
        if (moves[event.key] && typeof state.map.panBy === 'function') {
          event.preventDefault(); state.map.panBy(...moves[event.key]);
        } else if (event.key === 'Home') {
          event.preventDefault(); fitMap(true);
        } else if (['+', '=', '-'].includes(event.key)) {
          event.preventDefault(); state.manualView = true;
          state.map.zoomBy(event.key === '-' ? 1 / 1.3 : 1.3);
        } else if (state.picking && event.key === 'Enter') {
          event.preventDefault(); choosePoint(mapCenterPoint(), '地图中心');
        }
      });
      doc.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || $('dialog[open]')) return;
        if (state.picking || state.point) clearPick();
        else if (!$('#placeSuggestions').hidden) $('#placeSuggestions').hidden = true;
        else if (mobile.matches) toggleControls(false);
      });
    }

    bind();
    bootstrap().catch((error) => showError(error.message));
    return state;
  }

  return { decodeHeatFrame, interpolateGrid, interpolateZoneProbabilities, zoneSegmentsAt, zoneBand, blendHeatGrid, bayesUpdate, bayesChange, searchedPayload,
    curveWindow, curveAt, recordedTime, segmentLocation, priorityList, activeRoutes, runFailure, updateBody, initialParams, sanitize,
    zonePercent, restoreCommittedTimelineState, timelineInteractionState, mount };
});

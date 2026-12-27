(() => {
  'use strict';
  const params = new URLSearchParams(location.search);
  const token = params.get('token') || '';
  const stationPage = location.pathname === '/station';
  const cacheKey = `guitu.helper.view:${token}`;
  const queueKey = `guitu.helper.queue:${token}`;
  const $ = (s) => document.querySelector(s);
  let view = null;
  let pending = [];

  function read(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key) || JSON.stringify(fallback)); } catch (_) { return fallback; }
  }
  function write(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (_) { return false; }
  }
  function showNotice(text) { $('#notice').textContent = text; }
  function action(label, value, secondary = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    if (secondary) button.className = 'secondary';
    button.addEventListener('click', () => submit(value));
    return button;
  }
  function render() {
    if (!view || !view.ready) return;
    $('#connection').textContent = navigator.onLine ? '在线' : '离线';
    const kind = $('#kind');
    if (kind) kind.textContent = view.kind === 'station' ? '候选驿站 · 协作入口' : `${view.role || '守护者'} · 接应任务`;
    $('#title').textContent = stationPage ? (view.status === 'elder_inside' ? '已标记老人进店' : '老人是否已进入此地点？')
      : `${view.elder_name || '老人'} · ${view.name || '守护者'}`;
    $('#detail').textContent = stationPage
      ? `${view.station_name || '候选驿站'}${view.status === 'elder_inside' ? ' · 等候家属接回' : ''}`
      : `步行约 ${view.eta_min ?? '—'} 分钟 · 当前状态：${({ notified: '待响应', accepted: '在路上', arrived: '已到场', declined: '暂时无法接应' })[view.status] || view.status || '待响应'}`;
    const host = $('#actions');
    host.replaceChildren();
    if (stationPage) {
      if (view.status !== 'elder_inside') host.append(action('老人已进店', 'checked_in'));
      else host.append(action('已记录', 'checked_in', true));
    } else {
      if (!['accepted', 'arrived', 'declined'].includes(view.status)) host.append(action('我在路上', 'on_way'));
      if (view.status !== 'arrived') host.append(action('我到了', 'arrived', true));
      if (!['arrived', 'declined'].includes(view.status)) host.append(action('我没空', 'unavailable', true));
    }
    host.hidden = !host.childElementCount;
  }
  async function refresh() {
    if (!token) { $('#title').textContent = '链接无效'; showNotice('请从守护指挥台重新打开接应链接。'); return; }
    try {
      const response = await fetch(`/api/helper/state?token=${encodeURIComponent(token)}`, { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok || !data.ready) throw new Error(data.error || '接应链接无效或已过期');
      view = data;
      write(cacheKey, view);
      $('#connection').textContent = '在线';
      showNotice(pending.length ? `有 ${pending.length} 项操作待同步` : '状态已同步到守护指挥台');
      render();
      await flush();
    } catch (err) {
      const cached = read(cacheKey, null);
      $('#connection').textContent = '离线';
      if (cached) { view = cached; render(); showNotice('离线显示最近同步状态；新操作将在恢复连接后提交。'); }
      else { $('#title').textContent = '暂时无法连接'; showNotice('请检查网络。首次打开需要联网验证链接。'); }
    }
  }
  async function send(value) {
    const response = await fetch('/api/helper/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Helper-Token': token },
      body: JSON.stringify({ action: value }), cache: 'no-store',
    });
    const data = await response.json();
    if (!response.ok || !data.ready) throw new Error(data.error || '操作未能提交');
    view = data;
    write(cacheKey, view);
    render();
  }
  async function submit(value) {
    try {
      if (!navigator.onLine) throw new Error('offline');
      await send(value);
      showNotice('已同步到守护指挥台');
    } catch (_) {
      pending = read(queueKey, []);
      pending.push({ action: value, at: Date.now() });
      if (!write(queueKey, pending)) { showNotice('本机空间不足，操作未能暂存，请联网后重试。'); return; }
      if (view) {
        if (value === 'on_way') view.status = 'accepted';
        if (value === 'arrived') view.status = 'arrived';
        if (value === 'unavailable') view.status = 'declined';
        if (value === 'checked_in') view.status = 'elder_inside';
        write(cacheKey, view);
        render();
      }
      showNotice('网络不可用，操作已暂存到本机，恢复连接后自动同步。');
    }
  }
  async function flush() {
    pending = read(queueKey, []);
    let flushedCount = 0;
    while (pending.length && navigator.onLine) {
      try { await send(pending[0].action); pending.shift(); flushedCount += 1; write(queueKey, pending); }
      catch (err) { showNotice(err.message || '同步失败，操作仍保留在本机'); return; }
    }
    if (flushedCount > 0 && !pending.length) showNotice('离线操作已全部同步');
  }
  window.addEventListener('online', () => { pending = read(queueKey, []); refresh(); });
  window.addEventListener('offline', () => { $('#connection').textContent = '离线'; });
  refresh();
  setInterval(() => { if (navigator.onLine) refresh(); }, 12000);
})();

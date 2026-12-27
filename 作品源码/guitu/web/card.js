/* 归途雷达 · 寻人协查卡
 *
 * 数据：/api/guard/card（只读守护状态），每 5 秒刷新一次，内容有变化才重绘。
 * 一张卡三种用法：屏幕上看 / A4 打印张贴 / 复制文字转发（支持系统分享时直接分享）。
 * 阶段：standby 平时预备 · out 已越界 · lost 疑似走失 · found 已找到 · returned 已到家。
 *       找到、到家后整张卡改成「请停止转发」，复制出来的也是停止转发的说明，避免旧消息一直在群里传。
 * 照片经确认后上传至本次守护档案，持有效协查链接者可查看；断网时显示最后一次成功读取的卡片。
 */
(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ll = (p) => (Array.isArray(p) ? p.map(Number) : String(p).split(',').map(Number));
  const RAD = Math.PI / 180;
  function dist(a, b) {
    const [lon1, lat1] = ll(a);
    const [lon2, lat2] = ll(b);
    const dl = (lat2 - lat1) * RAD;
    const dn = (lon2 - lon1) * RAD;
    const h = Math.sin(dl / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dn / 2) ** 2;
    return 6371008.8 * 2 * Math.asin(Math.sqrt(h));
  }
  const compass = (deg) => ['北', '东北', '东', '东南', '南', '西南', '西', '西北'][Math.floor((((deg % 360) + 360 + 22.5) % 360) / 45)];
  // 地点名：去掉括号里的分店名；公交站保留「公交站」三个字，路人一看就懂
  const shortName = (n) => {
    const s = String(n || '');
    if (/[(（]公交站[)）]/.test(s)) return s.replace(/[(（]公交站[)）]/, '') + '公交站';
    return s.replace(/[(（][^)）]*[)）]/g, '').replace('7-ELEVEn', '7-11') || s;
  };
  const brand = (n) => shortName(n).replace(/^(7-11).*/, '$1');
  // 沿途地标：再去掉分店名（「中国工商银行北京方恒支行」→「中国工商银行」）
  const poiShort = (n) => brand(n).replace(/^(.*?银行).+(支行|分行|营业部)$/, '$1');
  // 地址：去掉括号里的补充说明，合并高德 POI 地址里常见的重复前缀（「酒仙桥路7号酒仙桥路7号院」→「酒仙桥路7号院」）
  const cleanAddr = (a) => {
    let s = String(a || '').replace(/[(（][^)）]*[)）]/g, '').trim();
    for (let k = Math.floor(s.length / 2); k >= 2; k -= 1) {
      if (s.slice(k).startsWith(s.slice(0, k))) { s = s.slice(k); break; }
    }
    return s;
  };
  const fmtPhone = (s) => (/^1\d{10}$/.test(s) ? `${s.slice(0, 3)} ${s.slice(3, 7)} ${s.slice(7)}` : s);
  const fmtDist = (m) => (m == null || isNaN(m) ? '' : m < 1000 ? `${Math.round(m)} 米` : `${(m / 1000).toFixed(1)} 公里`);
  const round50 = (m) => Math.max(50, Math.round(m / 50) * 50);
  const hm = (t) => String(t || '').slice(0, 5);
  const secOf = (t) => {
    const [h, m, s] = String(t || '').split(':').map(Number);
    return isNaN(h) ? null : h * 3600 + (m || 0) * 60 + (s || 0);
  };
  const isCold = (w) => /雪|雨|冰|雹|冻/.test(w.weather || '') || (w.temperature !== '' && w.temperature != null && Number(w.temperature) <= 5);

  const ICON = {
    home: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3 2 11.5h3V21h5.5v-6h3v6H19v-9.5h3z"/></svg>',
    star: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="m12 2.8 2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.1l-5.7 3.2 1.2-6.4L2.8 9.5l6.4-.8z"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2 4 5v6.2c0 5 3.4 9.4 8 10.8 4.6-1.4 8-5.8 8-10.8V5zm-1.2 14.2-3.6-3.6 1.4-1.4 2.2 2.2 5-5 1.4 1.4z"/></svg>',
    flag: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 2h2v20H6zM9 3h10l-2.5 4L19 11H9z"/></svg>',
  };
  const C = { red: '#cf1f2e', amber: '#c96a00', green: '#0c8f63', violet: '#6a4de0', trail: '#ef8a0a' };
  const ORDER = ['zone', 'sector', 'trail', 'predict', 'stations', 'landmark', 'places', 'home', 'elder'];
  // 与 card.css 桌面 / 打印版式的地图尺寸一致：找人时 300×350，平时 / 已到家 300×300
  const printMap = () => (['standby', 'returned'].includes(document.body.dataset.phase) ? [300, 300] : [300, 350]);
  const POLL_MS = 5000;
  const LAST_KEY = 'guitu.card.last';
  const shareToken = new URLSearchParams(location.search).get('share') || '';
  let shareUrl = shareToken ? location.href : (sessionStorage.getItem('guitu.card.shareUrl') || '');

  const PHASE = {
    standby: { kicker: '寻人协查卡 · 预先备好', title: '平时备好，走失时立刻转发', state: '安全守护中' },
    out: { kicker: '寻人协查', title: '请帮忙留意这位老人', state: '已离开安全区' },
    lost: { kicker: '寻人协查', title: '请帮忙寻找这位老人', state: '疑似走失' },
    found: { kicker: '寻人协查 · 已结束', title: '老人已找到，谢谢大家', state: '已找到' },
    returned: { kicker: '寻人协查 · 已结束', title: '老人已平安到家，谢谢大家', state: '已到家' },
  };

  let CFG = {};
  let D = null;
  let MAP = null;
  let mapPending = null;
  let lastKey = '';
  let fitPts = [];
  let offline = false;
  let printing = false;
  let toastTimer = null;

  // 「家住」：家的名字是泛称「家」时，用小区名
  const homeLabel = (d) => {
    const h = d.home || {};
    return h.name && h.name !== '家' ? h.name : h.area || h.name || '家';
  };
  const phaseOf = (d) => (PHASE[d.phase] ? d.phase : d.status === 'escalated' ? 'lost' : d.status === 'out' ? 'out' : 'standby');

  // 称呼与人称：路人叫「王大爷」，安抚时提到家人的名字（「您女儿小雨马上就来接您」）
  function people(d) {
    const p = d.profile || {};
    const f = d.family || {};
    const female = p.gender === '女';
    const surname = String(p.name || '').slice(0, 1);
    const old = (Number(p.age) || 70) >= 60;
    const fname = String(f.name || '');
    return {
      ta: female ? '她' : '他',
      honor: surname + (old ? (female ? '奶奶' : '大爷') : (female ? '阿姨' : '叔叔')),
      fname: fname || '家属',
      given: fname.length >= 3 ? fname.slice(1) : fname,
      rel: f.relation || '家人',
      phone: String(f.phone || '').replace(/[\s-]/g, ''),
    };
  }

  // 等待模式下，语音请老人在哪儿等（与后端 build_guide 同一规则）：
  // 候选驿站 200 米内 → 进店；地标 60 米内 → 在旁边等；再远的地标只是参照 → 原地等
  function waitSpot(g) {
    if (!g || g.mode !== 'wait') return '';
    if (!g.landmark) return 'stay';
    const m = Number(g.landmark_distance_m);
    if (g.station && !(m > 200)) return 'station';
    return m <= 60 ? 'beside' : 'stay';
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function fetchWith429(url, options, tries = 2) {
    for (let attempt = 0; attempt <= tries; attempt += 1) {
      const res = await fetch(url, options);
      if (res.status !== 429) return res;
      const body = await res.clone().json().catch(() => ({}));
      const hdr = Number(res.headers.get('Retry-After'));
      const waitSec = Math.max(1, Math.min(15, Number(body.retryAfter || hdr || 3)));
      if (attempt === tries) return res;
      toast(`${body.error || '操作有点快'}，${waitSec} 秒后自动刷新`);
      await sleep(waitSec * 1000 + 200);
    }
    return fetch(url, options);
  }

  /* ── 读取 ─────────────────────────────── */
  async function boot() {
    bindUI();
    try {
      CFG = await fetchWith429('/api/config', { cache: 'no-store' }).then((r) => r.json());
    } catch (err) {
      CFG = { mode: 'mock', demo: {} };
    }
    await load(true);
    setInterval(() => { if (!document.hidden) load(false); }, POLL_MS);
  }

  async function load(first) {
    let d = null;
    try {
      const res = await fetchWith429(`/api/guard/card${shareToken ? `?share=${encodeURIComponent(shareToken)}` : ''}`, { cache: 'no-store' });
      d = await res.json();
      if (res.status === 429 || (d && d.error) || !res.ok) throw new Error((d && d.error) || `HTTP ${res.status}`);
      offline = false;
      if (d && d.ready) {
        try { localStorage.setItem(LAST_KEY, JSON.stringify(d)); } catch (err) { /* 存不下就算了 */ }
      }
    } catch (err) {
      offline = true;
      if (D) { setStatus(); return; }
      try { d = JSON.parse(localStorage.getItem(LAST_KEY) || 'null'); } catch (e) { d = null; }
      if (d) d.cached = true;
    }
    if (!d || !d.ready) { showEmpty(d, offline); return; }
    const key = JSON.stringify({ ...d, generated: 0 });
    if (key === lastKey && !first) {
      D.generatedLive = d.generated;
      updateAgo();
      setStatus();
      return;
    }
    lastKey = key;
    render(d);
  }

  /* ── 渲染 ─────────────────────────────── */
  function render(d) {
    D = d;
    const ph = phaseOf(d);
    const meta = PHASE[ph];
    const pp = people(d);
    const p = d.profile || {};
    const ls = d.last_seen || {};
    const over = ph === 'found' || ph === 'returned';
    document.body.dataset.phase = ph;
    $('#empty').hidden = true;
    $('#sheet').hidden = false;
    $('#dock').hidden = false;
    $('.tools-actions').hidden = false;
    $('#btnPublish').hidden = !!d.shared || ['standby', 'found', 'returned'].includes(d.phase);
    $('#btnRevoke').hidden = !!d.shared || !d.share_active;
    $$('.photo-tools').forEach((el) => { el.hidden = !!d.shared; });
    const expiresAt = d.expires_at || d.share_expires_at;
    $('#shareExpiry').hidden = !expiresAt;
    $('#shareExpiry').textContent = expiresAt
      ? `分享链接有效至 ${new Date(expiresAt * 1000).toLocaleString()}；链接可撤回，已打印或保存的副本无法远程删除。` : '';
    if (!d.has_photo && !d.shared) $('#photoCap').textContent = '未附照片 · 建议上传近期照片';
    document.title = ph === 'standby' ? `寻人协查卡（预备）· ${p.name || ''}` : `寻人协查 · ${meta.state} · ${p.name || ''}`;

    // 顶部色带
    $('#bandKicker').textContent = meta.kicker;
    $('#bandTitle').textContent = meta.title;
    $('#bandState').textContent = meta.state;
    $('#bandTime').textContent = {
      standby: `截至 ${hm(d.generated)}`,
      out: `${hm(d.phase_time || d.exit_time)} 起`,
      lost: `${ls.date || ''} ${hm(d.phase_time || ls.time)} 起`.trim(),
      found: `${hm(d.phase_time)} 找到 · 请停止转发`,
      returned: `${hm(d.phase_time)} 到家 · 请停止转发`,
    }[ph];
    const note = {
      standby: `老人目前在家附近的安全区内，<b>无需协查</b>；万一走失，最后位置和搜寻范围会自动补上。`,
      out: `${pp.ta}刚离开家附近的安全区，手机正在语音引导${pp.ta}，<b>尚未确认走失</b>，可先请邻居帮忙留意。`,
      lost: d.help ? `${pp.ta}在 ${esc(hm(d.help.first_time || d.help.time))} 自己按了手机上的「我需要帮助」，<b>正在等人帮忙</b>，请尽快到最后位置附近找${pp.ta}。` : '',
      found: `<b>${esc(d.found_by || '守护者')}</b>已在${pp.ta}身边陪同，等待家人接回。谢谢大家，<b>请停止转发</b>。`,
      returned: `${pp.ta}已于 ${esc(hm(d.phase_time))} 平安到家。谢谢大家帮忙，<b>请停止转发</b>。`,
    }[ph];
    $('#bandNote').hidden = !note;
    $('#bandNote').innerHTML = note;

    // 体貌
    $('#name').textContent = p.name || '老人';
    $('#basic').textContent = [p.gender, p.age ? `${p.age} 岁` : '', p.height ? `身高约 ${p.height}` : ''].filter(Boolean).join(' · ');
    $('#cond').innerHTML = `${p.condition ? `<b>${esc(p.condition)}</b> · ` : ''}可能说不清自己的名字和住址`;
    $('#clothing').textContent = p.clothing || '—';
    $('#features').textContent = p.features || '—';
    $('#homeName').textContent = homeLabel(d);
    $('#photoInitial').textContent = String(p.name || '?').slice(0, 1);
    $('#stamp').hidden = !over;
    $('#stampText').textContent = ph === 'found' ? '已找到' : '已到家';
    showPhoto(p.photo || '');

    renderSeen(d, ph, pp);
    renderLook(d, ph, pp);
    renderTips(d, ph, pp);

    // 联系方式
    $('.contact-k').textContent = ph === 'out' || ph === 'lost' ? '请立即联系家属' : '家属联系方式';
    const tel = pp.phone ? `tel:${pp.phone}` : '#';
    $('#phone').textContent = fmtPhone(pp.phone) || '—';
    $('#phone').href = tel;
    $('#familyWho').textContent = `${pp.fname}（${pp.rel}）`;
    $('#dockCall').href = tel;
    $('#dockCall').textContent = `打给${pp.given || '家属'}`;

    $('#genTime').textContent = `本卡生成于 ${ls.date ? ls.date + ' ' : ''}${d.generated || ''}` +
      (d.mode === 'mock' ? ' · 演示数据：回放 2026-12-06 录制的高德接口返回，老人档案为虚构' : '');
    setStatus();
    ensureMap(d).then(() => renderMap(d, ph));
  }

  function renderSeen(d, ph, pp) {
    const ls = d.last_seen || {};
    const w = d.weather || {};
    const home = d.home || {};
    const facts = [];
    if (ph === 'standby') {
      $('#seenTitle').textContent = '目前';
      $('#lastTime').textContent = hm(d.generated);
      $('#lastDate').textContent = ls.date || '';
      $('#lastAddr').textContent = `在家附近（${homeLabel(d)}）的安全区内`;
      $('#lastHint').textContent = '可以先打印一份放在家里，或发给邻居、楼栋长备用。';
    } else if (ph === 'returned') {
      $('#seenTitle').textContent = '已到家';
      $('#lastTime').textContent = hm(d.phase_time);
      $('#lastDate').textContent = ls.date || '';
      $('#lastAddr').textContent = homeLabel(d) === '家' ? '已回到家' : `已回到家（${homeLabel(d)}）`;
      $('#lastHint').textContent = d.found_by ? `由${d.found_by}找到并陪同，家人已接回。` : '家人已接回。';
    } else {
      $('#seenTitle').textContent = '最后出现';
      $('#lastTime').textContent = hm(ls.time) || '--:--';
      $('#lastDate').textContent = ls.date || '';
      $('#lastAddr').textContent = ls.address || '（地址解析中）';
      $('#lastHint').textContent = String(ls.hint || '').replace(/老人/g, pp.ta).replace(/([东南西北]{1,2})方）/g, '$1边）').replace(/[。.]$/, '');
      if (d.exit_time) facts.push({ t: `${hm(d.exit_time)} 离开家附近` });
      if (w.weather) facts.push({ t: `${w.weather}${w.temperature !== '' && w.temperature != null ? ` ${w.temperature}℃` : ''}`, warn: isCold(w) });
      if (ls.battery != null) facts.push({ t: `手机电量 ${Math.round(ls.battery)}%${ls.battery <= 20 ? '，可能随时关机' : ''}`, warn: ls.battery <= 20 });
    }
    $('#facts').innerHTML = facts.map((f) => `<li${f.warn ? ' class="warn"' : ''}>${esc(f.t)}</li>`).join('');
    $('#facts').hidden = !facts.length;
    updateAgo();
  }

  // 「几分钟前」只在屏幕上显示，打印出来没有意义
  function updateAgo() {
    if (!D) return;
    const ph = phaseOf(D);
    const el = $('#lastDate');
    let ago = $('#lastAgo');
    if (!ago) {
      ago = document.createElement('em');
      ago.id = 'lastAgo';
      ago.className = 'no-print';
      el.after(ago);
    }
    const now = secOf(D.generatedLive || D.generated);
    const then = secOf((D.last_seen || {}).time);
    const mins = now != null && then != null ? Math.floor(((now - then + 86400) % 86400) / 60) : null;
    ago.hidden = !(ph === 'out' || ph === 'lost') || mins == null || mins > 600;
    ago.textContent = mins == null ? '' : mins < 1 ? '刚刚' : `${mins} 分钟前`;
  }

  function renderLook(d, ph, pp) {
    const items = [];
    const g = d.guide || {};
    const ls = d.last_seen || {};
    const sec = d.search || {};
    const places = d.places || [];
    const active = ph === 'out' || ph === 'lost' || ph === 'found';
    const placeLine = (p) => `<b>${esc(p.name)}</b>${p.poi ? `（${esc(shortName(p.poi))}）` : ''}`;
    if (!active) {
      $('#lookTitle').textContent = `${pp.ta}常去的地方`;
      places.forEach((p) => items.push({ cls: 'k-place', html: `${placeLine(p)}<small>${esc([p.note, cleanAddr(p.address)].filter(Boolean).join(' · '))}</small>` }));
      const near = (d.stations || []).filter((s) => s.distance_m == null || s.distance_m <= 2000).slice(0, 3);
      if (near.length) {
        items.push({ cls: 'k-station', html: `家附近的候选驿站：${near.map((s) => `<b>${esc(brand(s.name))}</b>`).join('、')}<small>未签约·示意</small>` });
      }
    } else {
      $('#lookTitle').textContent = ph === 'found' ? '当时的搜寻重点' : '请先去这些地方找';
      const guideAt = g.landmark ? g.landmark_location : null;
      if (g.landmark) {
        const d0 = ls.location && guideAt ? dist(ls.location, guideAt) : null;
        const far = d0 != null ? ` · 离最后位置约 ${fmtDist(d0)}` : '';
        const spot = waitSpot(g);
        items.push(spot === 'station' || spot === 'beside'
          ? { cls: g.station ? 'k-station' : '', html: `<b>${esc(shortName(g.landmark))}</b>${g.station ? '（候选驿站）' : ''}<small>已用手机语音请${pp.ta}${spot === 'station' ? '进店等候' : '在这里等候'}${far}</small>` }
          : spot === 'stay'
            ? { cls: '', html: `<b>${esc(shortName(g.landmark))}</b>附近<small>已用手机语音请${pp.ta}原地等候${far}</small>` }
            : { cls: '', html: `<b>${esc(shortName(g.landmark))}</b><small>手机正在用语音引导${pp.ta}走向这里${far}</small>` });
      }
      if (sec.heading != null && sec.r_core) {
        const seen = [poiShort(g.landmark)];
        const lms = [];
        (sec.landmarks || []).map(poiShort).forEach((n) => {
          if (n && !seen.some((s) => s && n.startsWith(s))) { seen.push(n); lms.push(n); }
        });
        items.push({ cls: '', html: `最后位置往<b>${compass(sec.heading)}</b>约 ${round50(sec.r_core)} 米内<small>地图上的搜寻优先区${lms.length ? ` · 沿途有${lms.slice(0, 2).map(esc).join('、')}` : ''}</small>` });
      }
      const top = places.find((p) => (p.match || 0) >= 60);
      if (top) {
        items.push({ cls: 'k-place', html: `${placeLine(top)}<small>${esc(top.note || '')}${top.note ? ' · ' : ''}${pp.ta}可能正往这里去${top.distance_m ? ` · 约 ${fmtDist(top.distance_m)}` : ''}</small>` });
      }
      const others = (d.stations || []).filter((s) => !(guideAt && dist(s.location, guideAt) < 30) && s.distance_m != null && s.distance_m <= 1500).slice(0, 2);
      if (others.length) {
        items.push({ cls: 'k-station', html: `候选驿站：${others.map((s) => `<b>${esc(brand(s.name))}</b> ${fmtDist(s.distance_m)}`).join(' · ')}<small>未签约·示意</small>` });
      }
      const rest = places.filter((p) => p !== top && p.name);
      if (rest.length) {
        // 路人不知道「老房子」指哪儿，这里直接给地名
        items.push({ cls: 'k-plain', html: `${pp.ta}还常去：${rest.map((p) => esc(p.poi ? shortName(p.poi) : p.name)).join('、')}` });
      }
    }
    $('#look').innerHTML = items.length
      ? items.map((it) => `<li class="${it.cls}">${it.html}</li>`).join('')
      : '<li class="empty-line">暂无更多线索，请以最后位置为中心向外寻找。</li>';
  }

  // 四条提示与引导话术的四条规矩一致：从正面、慢慢说、只让原地等、数字留给家属
  function renderTips(d, ph, pp) {
    const ta = pp.ta;
    const cold = isCold(d.weather || {});
    $('#helpTitle').textContent = ph === 'standby' ? `如果您看到${ta}独自在外、神情迷茫` : `如果您看到${ta}`;
    const tips = [
      ['从正面慢慢走近', `先叫${ta}「${pp.honor}」，别从背后拍、别大声喊。`],
      ['说话慢，一次只说一件事', `别争辩，别追问「家住哪儿」，${ta}会更慌。`],
      [`陪${ta}安心等着`, `告诉${ta}「您${pp.rel}${pp.given}马上就来接您」，${cold ? '天冷请进附近店里等' : '在附近坐下等'}，别让${ta}独自走开。`],
      ['马上打电话', `打下面的电话找${pp.fname}；联系不上就拨 110。`],
    ];
    $('#tips').innerHTML = tips.map(([t, s]) => `<li><b>${esc(t)}</b><p>${esc(s)}</p></li>`).join('');
  }

  function setStatus() {
    if (!D) return;
    const meta = PHASE[phaseOf(D)];
    const src = D.mode === 'mock' ? '演示数据（离线回放）' : '实时守护';
    const tail = offline || D.cached ? `网络断开，显示的是 ${esc(hm(D.generated))} 的内容` : '每 5 秒自动更新';
    $('#toolsStatus').innerHTML = `<b>${esc(meta.state)}</b> · ${src} · ${tail}`;
  }

  function showEmpty(d, failed) {
    D = null;
    lastKey = '';
    document.body.dataset.phase = 'empty';
    $('#sheet').hidden = true;
    $('#dock').hidden = true;
    $('.tools-actions').hidden = true;
    $('#empty').hidden = false;
    if (failed) {
      $('#emptyTitle').textContent = '暂时连不上守护服务';
      $('#emptyText').textContent = '请确认归途雷达服务已经启动；页面会每 5 秒自动重试。';
      $('#toolsStatus').textContent = '连接中断，自动重试中…';
    } else {
      $('#emptyTitle').textContent = '还没有可用的协查卡';
      $('#emptyText').textContent = '请先在守护指挥台设置家的位置与老人档案，开启守护后这里会自动生成。';
      $('#toolsStatus').textContent = '守护尚未开启';
    }
  }

  /* ── 地图 ─────────────────────────────── */
  function ensureMap(d) {
    if (!mapPending) {
      mapPending = (async () => {
        const host = $('#map');
        const basemap = await pickBasemap(d);
        if (!basemap || !window.GuituMap) {
          host.classList.add('no-map');
          host.textContent = '暂时无法加载地图底图，请以文字描述为准。';
          $('#legend').hidden = true;
          return null;
        }
        MAP = await GuituMap.create(host, { config: CFG, prefer: 'static', basemap, order: ORDER, interactive: false });
        let raf = 0;
        new ResizeObserver(() => {
          cancelAnimationFrame(raf);
          raf = requestAnimationFrame(refit);
        }).observe(host);
        return MAP;
      })().catch((err) => {
        console.warn('[card] 地图加载失败：', err);
        return null;
      });
    }
    return mapPending;
  }

  async function pickBasemap(d) {
    const demo = CFG.demo || {};
    const home = d.home && d.home.location;
    if (!home) return null;
    const w = demo.basemapWide;
    const underlay = w && w.zoom ? { url: '/api/demo/basemap_wide', center: w.center, zoom: w.zoom, size: w.size } : null;
    if (demo.basemap && demo.basemap.zoom && demo.home && dist(demo.home, home) < 80) {
      return { url: '/api/demo/basemap', center: demo.basemap.center, zoom: demo.basemap.zoom, size: demo.basemap.size, underlay };
    }
    if (CFG.keyReady) {
      // 以家和最后位置的中点为中心取一张静态图，两者都能落在图里
      const a = ll(home);
      const b = ll((d.last_seen && d.last_seen.location) || home);
      const center = `${((a[0] + b[0]) / 2).toFixed(6)},${((a[1] + b[1]) / 2).toFixed(6)}`;
      try {
        const res = await fetchWith429('/api/static_map', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ center, zoom: 15, size: '1024x1024' }),
        });
        if (res.ok) {
          const blob = await res.blob();
          return { url: URL.createObjectURL(blob), center: res.headers.get('X-Map-Center') || center,
            zoom: Number(res.headers.get('X-Map-Zoom')) || 15, size: [1024, 1024] };
        }
      } catch (err) { /* 没有底图就只显示文字 */ }
    }
    return null;
  }

  function mk(cls, icon, label, sub, pri, pref) {
    return `<div class="mk ${cls}" data-pri="${pri || 0}" data-pref="${pref || 'b,t,r,l'}"><span class="ic">${icon}</span>` +
      (label ? `<span class="lb">${esc(label)}${sub ? `<small>${esc(sub)}</small>` : ''}</span>` : '') + '</div>';
  }

  function zoneBounds(center, r) {
    const [lon, lat] = ll(center);
    const dLat = r / 110540;
    const dLon = r / (111320 * Math.cos(lat * RAD));
    return [[lon - dLon, lat], [lon + dLon, lat], [lon, lat - dLat], [lon, lat + dLat]];
  }

  function renderMap(d, ph) {
    if (!MAP) return;
    const home = ll(d.home.location);
    const ls = d.last_seen || {};
    const g = d.guide || {};
    const sec = d.search || {};
    const places = d.places || [];
    const active = ph === 'out' || ph === 'lost' || ph === 'found';
    const elder = active && ls.location ? ll(ls.location) : null;
    const top = active ? places.find((p) => (p.match || 0) >= 60 && p.location) : null;
    const trail = active ? (d.trail || []).map((t) => ll(t.location)) : [];
    const guideAt = active && g.landmark_location ? g.landmark_location : null;
    const pp = people(d);
    let guideIsStation = false;

    MAP.setLayer('zone', [{ type: 'circle', center: home, radius: d.home.radius || 800,
      style: { stroke: C.green, width: 1.6, fill: C.green, fillOpacity: 0.05, dash: '6 6' } }]);
    MAP.setLayer('sector', active && sec.polygon && sec.polygon.length > 2
      ? [{ type: 'polygon', points: sec.polygon.map(ll), style: { stroke: C.red, width: 1.6, fill: C.red, fillOpacity: 0.15 } }] : []);
    MAP.setLayer('trail', trail.length > 1 ? [
      { type: 'line', points: trail, style: { stroke: '#fff', width: 7, opacity: 0.95 } },
      { type: 'line', points: trail, style: { stroke: C.trail, width: 3.6 } },
    ] : []);
    MAP.setLayer('predict', top && elder
      ? [{ type: 'line', points: [elder, ll(top.location)], style: { stroke: C.violet, width: 2, dash: '5 6', opacity: 0.9 } }] : []);
    MAP.setLayer('stations', (d.stations || []).map((st) => {
      const hot = !!(guideAt && g.station && dist(st.location, guideAt) < 30);
      if (hot) guideIsStation = true;
      return { type: 'marker', at: ll(st.location), z: hot ? 6 : 2,
        html: hot
          ? mk('mk-station hot', ICON.shield, `候选驿站 · ${brand(st.name)}`, waitSpot(g) === 'station' ? `已请${pp.ta}进店等候` : '', 90, 'b,r,l,t')
          : mk('mk-station', ICON.shield, brand(st.name), '', 40) };
    }));
    MAP.setLayer('landmark', guideAt && !guideIsStation ? [{ type: 'marker', at: ll(guideAt), z: 6,
      html: mk('mk-station hot', ICON.flag, `${{ station: '等候点', beside: '等候点', stay: '参照地标' }[waitSpot(g)] || '引导点'} · ${shortName(g.landmark)}`, '', 85, 'b,r,l,t') }] : []);
    const shown = active ? (top ? [top] : []) : places.filter((p) => p.location);
    MAP.setLayer('places', shown.map((p) => ({ type: 'marker', at: ll(p.location), z: 4,
      html: mk(`mk-place${active ? ' hot' : ''}`, ICON.star, active ? `可能去 · ${p.name}` : p.name, shortName(p.poi || ''), active ? 70 : 50) })));
    MAP.setLayer('home', [{ type: 'marker', at: home, z: 5,
      html: mk('mk-home', ICON.home, ph === 'returned' ? '已到家' : '家', homeLabel(d) === '家' ? '' : homeLabel(d), 80) }]);
    MAP.setLayer('elder', elder ? [{ type: 'marker', at: elder, z: 10,
      html: `<div class="mk mk-elder" data-pri="100" data-pref="t,r,l,b"><span class="pulse"></span><span class="dot"></span><span class="lb">最后位置 ${esc(hm(ls.time))}</span></div>` }] : []);

    // 视野：走失时看搜寻区（家、轨迹、优先搜寻区、可能去处）；平时看安全区和常去的地方
    fitPts = [];
    if (active) {
      fitPts.push(home);
      if (elder) fitPts.push(elder);
      trail.forEach((p) => fitPts.push(p));
      (sec.polygon || []).forEach((p) => fitPts.push(ll(p)));
      if (top) fitPts.push(ll(top.location));
      if (guideAt) fitPts.push(ll(guideAt));
    } else {
      zoneBounds(d.home.location, d.home.radius || 800).forEach((p) => fitPts.push(p));
      shown.forEach((p) => fitPts.push(ll(p.location)));
    }

    const legend = active
      ? [elder && ['lg-elder', '最后位置'], trail.length > 1 && ['lg-trail', '走过的路'], sec.polygon && sec.polygon.length > 2 && ['lg-sector', '优先搜寻区'],
        top && ['lg-place', '可能去处'], (d.stations || []).length && ['lg-station', '候选驿站'], ['lg-home', '家']]
      : [['lg-home', '家'], ['lg-zone', '安全区'], shown.length && ['lg-place', '常去的地方'], (d.stations || []).length && ['lg-station', '候选驿站']];
    $('#legend').innerHTML = legend.filter(Boolean).map(([c, t]) => `<li><i class="${c}"></i>${t}</li>`).join('');
    refit();
  }

  function refit() {
    if (!MAP || !fitPts.length) return;
    MAP.fit(fitPts, { top: 30, right: 26, bottom: 34, left: 26 }, false);
    placeLabels();
  }

  // 标签避让：按重要程度依次摆放（老人 > 引导去的驿站 > 家 > 可能去处 > 其他），
  // 每个标签试 下/上/右/左，和已摆好的标签、其他图标都不压、且不出图框才用；都不行就只留图标
  const hit = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  const grow = (r, k) => ({ left: r.left - k, right: r.right + k, top: r.top - k, bottom: r.bottom + k });
  function placeLabels() {
    const host = $('#map');
    const box = host.getBoundingClientRect();
    if (!box.width) return;
    const items = $$('.gm-marker .mk', host).map((el) => {
      const core = el.querySelector('.ic, .dot');
      return { el, lb: el.querySelector('.lb'), core: core ? grow(core.getBoundingClientRect(), 1) : null,
        pri: Number(el.dataset.pri) || 0, pref: (el.dataset.pref || 'b,t,r,l').split(',') };
    });
    const placed = [];
    items.filter((it) => it.lb).sort((a, b) => b.pri - a.pri).forEach((it) => {
      let ok = false;
      for (const pos of it.pref) {
        it.lb.classList.remove('p-t', 'p-r', 'p-l', 'off');
        it.lb.style.removeProperty('--dx');
        it.lb.style.removeProperty('--dy');
        if (pos !== 'b') it.lb.classList.add(`p-${pos}`);
        let r = it.lb.getBoundingClientRect();
        const vertical = pos === 'b' || pos === 't';
        const shift = vertical
          ? Math.max(0, box.left + 3 - r.left) - Math.max(0, r.right - (box.right - 3))
          : Math.max(0, box.top + 3 - r.top) - Math.max(0, r.bottom - (box.bottom - 16));
        if (shift) {
          it.lb.style.setProperty(vertical ? '--dx' : '--dy', `${shift > 0 ? Math.ceil(shift) : Math.floor(shift)}px`);
          r = it.lb.getBoundingClientRect();
        }
        if (r.left < box.left + 3 || r.right > box.right - 3 || r.top < box.top + 3 || r.bottom > box.bottom - 16) continue;
        if (placed.some((q) => hit(q, r))) continue;
        if (items.some((o) => o !== it && o.core && hit(o.core, r))) continue;
        placed.push(grow(r, 2));
        ok = true;
        break;
      }
      if (!ok) {
        it.lb.classList.remove('p-t', 'p-r', 'p-l');
        it.lb.classList.add('off');
      }
    });
  }

  // 手机上打印：纸面版式里地图尺寸固定，打印前按纸面尺寸重新取景，打印后恢复
  function beforePrint() {
    // 桌面版式即纸面版式：量一下卡面高度，超出一页 A4（1122px）就整体等比缩小
    const sheet = $('#sheet');
    if (window.innerWidth >= 820 && !sheet.hidden) {
      const h = sheet.offsetHeight;
      document.documentElement.style.setProperty('--print-zoom', h > 1122 ? (1122 / h).toFixed(3) : '1');
    }
    const host = $('#map');
    const [pw, ph] = printMap();
    if (!MAP || (host.clientWidth === pw && host.clientHeight === ph)) return;
    printing = true;
    host.style.width = `${pw}px`;
    host.style.height = `${ph}px`;
    refit();
  }
  function afterPrint() {
    if (!printing) return;
    printing = false;
    const host = $('#map');
    host.style.width = '';
    host.style.height = '';
    refit();
  }

  /* ── 转发文字 ─────────────────────────── */
  function cardText(d) {
    if (!d) return '';
    const ph = phaseOf(d);
    const p = d.profile || {};
    const pp = people(d);
    const ls = d.last_seen || {};
    const g = d.guide || {};
    const sec = d.search || {};
    const body = [p.gender, p.age ? `${p.age} 岁` : '', p.height ? `身高约 ${p.height}` : ''].filter(Boolean).join('，');
    const contact = `${pp.fname}（${pp.rel}）${fmtPhone(pp.phone)}`;
    if (ph === 'found' || ph === 'returned') {
      return [
        `【寻人协查 · ${ph === 'found' ? '已找到' : '已到家'}】`,
        ph === 'found'
          ? `${p.name}（${body}）已于 ${hm(d.phase_time)} 找到，${d.found_by || '守护者'}正陪着${pp.ta}等家人接回。`
          : `${p.name}（${body}）已于 ${hm(d.phase_time)} 平安到家。`,
        '谢谢大家帮忙留意和转发，请停止继续转发。',
        `—— ${pp.fname}（${pp.rel}）`,
      ].join('\n');
    }
    const L = [];
    const who = `${p.name}，${body}${p.condition ? `，患${p.condition}` : ''}`;
    if (ph === 'standby') {
      L.push('【请邻里帮忙留意】');
      L.push(`${who}，有时会独自出门，可能说不清自己的名字和住址。`);
    } else {
      L.push(ph === 'lost' ? '【寻人协查】请帮忙寻找这位老人（疑似走失）' : '【寻人协查】请帮忙留意这位老人（已离开家附近）');
      L.push(`${who}，可能说不清自己的名字和住址。`);
    }
    if (p.clothing) L.push(`穿着：${p.clothing}`);
    if (p.features) L.push(`特征：${p.features}`);
    if (ph === 'standby') {
      const places = (d.places || []).map((x) => `${x.name}${x.poi ? `（${shortName(x.poi)}）` : ''}`);
      if (places.length) L.push(`${pp.ta}常去：${places.join('、')}`);
      L.push(`如果看到${pp.ta}独自在外、神情迷茫，请联系：${contact}。`);
      return L.join('\n');
    }
    const near = String(ls.hint || '').split(/[，,]/)[0].replace(/^老人在/, '在');
    L.push(`最后出现：${ls.date ? `${ls.date} ` : ''}${hm(ls.time)}${ls.address ? `，${ls.address}` : ''}${near ? `（${near}）` : ''}`);
    if (d.help) L.push(`${hm(d.help.first_time || d.help.time)} ${pp.ta}自己按了手机上的「我需要帮助」，正在等人帮忙。`);
    const go = [];
    if (g.landmark) {
      const spot = waitSpot(g);
      go.push({
        station: `${shortName(g.landmark)}（已用手机语音请${pp.ta}进店等候）`,
        beside: `${shortName(g.landmark)}（已用手机语音请${pp.ta}在那里等候）`,
        stay: `${shortName(g.landmark)}附近（已用手机语音请${pp.ta}原地等候）`,
      }[spot] || `${shortName(g.landmark)}（手机正引导${pp.ta}走向这里）`);
    }
    if (sec.heading != null && sec.r_core) go.push(`最后位置往${compass(sec.heading)}约 ${round50(sec.r_core)} 米内`);
    const top = (d.places || []).find((x) => (x.match || 0) >= 60);
    if (top) go.push(`${pp.ta}可能去「${top.name}」（${[shortName(top.poi), cleanAddr(top.address)].filter(Boolean).join('，')}）`);
    if (go.length) L.push(`请先去找：${go.join('；')}`);
    L.push(`如果您看到${pp.ta}：从正面走近，叫${pp.ta}「${pp.honor}」，告诉${pp.ta}「您${pp.rel}${pp.given}马上就来接您」，陪${pp.ta}就近进店等候，别让${pp.ta}独自离开。`);
    L.push(`请立即联系：${contact}；联系不上或老人身体不适，请拨 110 / 120。`);
    L.push('（家属发出，找到后会通知大家停止转发）');
    return L.join('\n');
  }

  async function copyText() {
    if (!D) return;
    if (!window.confirm('协查信息包含个人资料。请确认已获得监护人授权，并仅发送给本次寻人所需的对象。')) return;
    const text = `${cardText(D)}${shareUrl ? `\n协查卡链接（24 小时有效）：${shareUrl}` : ''}`;
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (err) { /* 换老办法 */ }
    if (!ok) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
      ta.remove();
    }
    const ph = phaseOf(D);
    if (ok) {
      toast(ph === 'found' || ph === 'returned' ? '已复制「请停止转发」的说明，发到之前转发过的群里'
        : `已复制，可以直接粘贴到微信群${loadPhoto() ? '，记得附上照片' : ''}`);
    } else {
      $('#copyText').value = text;
      $('#copyDlg').showModal();
      $('#copyText').select();
    }
  }

  async function shareText() {
    if (!D) return;
    if (!window.confirm('即将向系统分享面板交付协查信息。请确认已获得监护人授权，并只分享给必要对象。')) return;
    try {
      await navigator.share({ title: document.title, text: `${cardText(D)}${shareUrl ? `\n协查卡链接（24 小时有效）：${shareUrl}` : ''}` });
    } catch (err) {
      if (err && err.name !== 'AbortError') copyText();
    }
  }

  /* ── 照片（确认后保存至当前守护档案） ── */
  const photoKey = () => `guitu.card.photo:${((D && D.profile) || {}).name || ''}`;
  function loadPhoto() {
    try { return localStorage.getItem(photoKey()) || ''; } catch (err) { return ''; }
  }
  function showPhoto(url) {
    const img = $('#photoImg');
    $('#photo').classList.toggle('has-photo', !!url);
    img.hidden = !url;
    if (url) img.src = url;
    else img.removeAttribute('src');
    img.alt = url ? `${((D && D.profile) || {}).name || '老人'}的近照` : '';
    $('#photoBtn').textContent = url ? '更换' : '添加近照';
    $('#photoDel').hidden = !url;
  }
  function downscale(file, max) {
    return new Promise((resolve, reject) => {
      const src = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * k);
        c.height = Math.round(img.naturalHeight * k);
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, c.width, c.height);
        const band = Math.max(30, Math.round(c.width * 0.09));
        ctx.fillStyle = 'rgba(15, 30, 36, .58)';
        ctx.fillRect(0, c.height - band, c.width, band);
        ctx.fillStyle = '#fff';
        ctx.font = `600 ${Math.max(14, Math.round(band * .42))}px sans-serif`;
        ctx.fillText('归途雷达 · 协查专用', 10, c.height - Math.round(band * .35));
        URL.revokeObjectURL(src);
        resolve(c.toDataURL('image/jpeg', 0.86));
      };
      img.onerror = () => {
        URL.revokeObjectURL(src);
        reject(new Error('图片读不出来'));
      };
      img.src = src;
    });
  }
  async function pickPhoto(file) {
    if (!file || !/^image\//.test(file.type)) return;
    if (!window.confirm('照片将上传并保存在本次守护档案中；持有效协查链接的人可查看。找到后请撤回链接。继续吗？')) return;
    let url;
    try {
      url = await downscale(file, 720);
    } catch (err) {
      toast('这张图片读不出来，换一张试试');
      return;
    }
    try {
      const response = await fetch('/api/guard/photo', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ photo: url }), cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || !result.ready) throw new Error(result.error || '保存失败');
      await load(true);
    } catch (err) {
      toast(err.message || '照片上传失败，请检查网络后重试');
      return;
    }
    showPhoto(url);
    toast('照片已保存到守护档案，卡面已加协查水印');
  }

  /* ── 交互 ─────────────────────────────── */
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
  }

  function bindUI() {
    const confirmPrint = () => {
      if (window.confirm('打印或存为 PDF 会生成无法远程撤回的副本。请确认已获授权，并妥善控制副本流转。')) window.print();
    };
    $('#btnPrint').addEventListener('click', confirmPrint);
    $('#dockPrint').addEventListener('click', confirmPrint);
    $('#btnCopy').addEventListener('click', copyText);
    if (navigator.share) {
      $('#btnShare').hidden = false;
      $('#btnShare').addEventListener('click', shareText);
      $('#dockCopy').textContent = '分享转发';
      $('#dockCopy').addEventListener('click', shareText);
    } else {
      $('#dockCopy').addEventListener('click', copyText);
    }
    $('#photoBtn').addEventListener('click', () => $('#photoInput').click());
    $('#photoInput').addEventListener('change', (e) => {
      pickPhoto(e.target.files && e.target.files[0]);
      e.target.value = '';
    });
    $('#photoDel').addEventListener('click', () => {
      if (!window.confirm('从守护档案删除这张照片？')) return;
      fetch('/api/guard/photo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ photo: '' }) })
        .then((r) => r.json()).then((r) => { if (r.ready) { showPhoto(''); load(true); } });
    });
    $('#btnPublish').addEventListener('click', async () => {
      if (!window.confirm('将生成可被持链接者查看的 24 小时协查链接。共享卡会隐藏病情、年龄、身高并降低位置精度。确认继续？')) return;
      try {
        const response = await fetch('/api/guard/card/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const result = await response.json();
        if (!response.ok || !result.ready) throw new Error(result.error || '生成链接失败');
        shareUrl = `${location.origin}/card?share=${encodeURIComponent(result.token)}`;
        sessionStorage.setItem('guitu.card.shareUrl', shareUrl);
        toast('分享链接已生成，有效 24 小时；请用“分享”或“复制文字”发送');
        load(true);
      } catch (err) { toast(err.message || '生成链接失败'); }
    });
    $('#btnRevoke').addEventListener('click', async () => {
      if (!window.confirm('立即撤回当前链接？在线链接将失效；已打印或下载的副本无法远程删除。')) return;
      const response = await fetch('/api/guard/card/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const result = await response.json();
      if (result.ready) { shareUrl = ''; sessionStorage.removeItem('guitu.card.shareUrl'); toast('链接已撤回；请联系接收者停止传播'); load(true); }
      else toast(result.error || '撤回失败');
    });
    window.addEventListener('beforeprint', beforePrint);
    window.addEventListener('afterprint', afterPrint);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) load(false); });
  }

  window.GuituCard = { data: () => D, text: () => cardText(D), refit, reload: () => load(true) };
  boot();
})();

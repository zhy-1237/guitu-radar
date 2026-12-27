/* 归途雷达 · 老人端（极简 / 零操作 / 语音安抚） */
'use strict';

const elderState = {
  config: null,
  guard: null,
  watchId: null,
  lastPostAt: 0,
  lastLocation: null,
  lastReported: null,
  lastReportAt: 0,
  lastAccuracy: null,
  locationError: '',
  lastSpeech: '',
  lastSpeechKey: '',
  lastSpeechAt: 0,
  speechTimer: null,    // 指令变化后等状态稳定再播（演示连点时只播最后一条）
  lastSpeechLevel: '',  // safe / out / escalated / help：等级变了才允许打断正在播的话
  lastSpokenText: '',   // 最近一次自动播报的原文：同一句话不自动重复
  started: false,
  pollTimer: null,
  homeLocation: null,
  helpBusy: false,      // 求助请求发送中
  helpFail: '',         // 没发出去的原因：offline / not-ready
  helpSentAt: 0,        // 刚发出去的几秒内，不被旧的轮询结果闪回按钮
};

const $ = (id) => document.getElementById(id);

// 家属的称呼：「王小雨」→「小雨」（老人平时就这么叫）；拨号只留数字
function familyOf(guard) {
  const f = (guard && guard.family) || {};
  const full = String(f.name || '').trim();
  return {
    given: full.length >= 3 ? full.slice(1) : (full || '家人'),
    phone: String(f.phone || '').replace(/[^\d+]/g, ''),
  };
}

function fmtPhone(p) {
  return /^1\d{10}$/.test(p) ? `${p.slice(0, 3)} ${p.slice(3, 7)} ${p.slice(7)}` : p;
}

// 「大山桥北(公交站)」→「大山桥北公交站」，「盒马鲜生(望京万科店)」→「盒马鲜生」
function placeName(guide) {
  const raw = String(guide.landmark || '');
  const base = raw.replace(/[（(].*?[)）]/g, '').trim() || raw;
  return guide.landmark_kind === 'bus' && !/站$/.test(base) ? `${base}公交站` : base;
}

async function fetchJSON(url, options, retry429 = 2) {
  for (let attempt = 0; attempt <= retry429; attempt += 1) {
    const resp = await fetch(url, Object.assign({ cache: 'no-store' }, options || {}));
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 429 && attempt < retry429) {
      const hdr = Number(resp.headers.get('Retry-After'));
      const waitSec = Math.max(1, Math.min(15, Number(data.retryAfter || hdr || 3)));
      toast(`${data.error || '操作有点快'}，${waitSec} 秒后自动继续`, waitSec * 1000);
      await new Promise((r) => setTimeout(r, waitSec * 1000 + 200));
      continue;
    }
    if (!resp.ok) throw new Error(data.error || `请求失败（HTTP ${resp.status}）`);
    return data;
  }
  throw new Error('请求失败，请稍后再试');
}

function toast(message, ms = 3200) {
  const existing = document.querySelector('.elder-toast');
  if (existing) existing.remove();
  const node = document.createElement('div');
  node.className = 'elder-toast';
  node.textContent = message;
  document.body.appendChild(node);
  setTimeout(() => node.remove(), ms);
}

// 亲情语音：挑设备上最像真人的中文女声（Edge 的「晓晓 Natural」神经音色、Chrome 的「Google 普通话」），
// 避开机械感重的旧版 SAPI 音色和男声；语速接近真人说话，逐句播出，句间自然停顿。
let familyVoice = null;
function pickFamilyVoice() {
  if (!('speechSynthesis' in window)) return null;
  const score = (v) => {
    const n = `${v.name} ${v.lang}`;
    let s = /zh[-_]?(CN|Hans)|普通话|Mandarin|Chinese/i.test(n) ? 10 : -100;
    if (/Natural|Neural|Online/i.test(n)) s += 50;
    if (/Xiaoxiao|Xiaoyi|Xiaochen|Xiaohan|Xiaomeng|Xiaoqiu|Xiaorui|Xiaoshuang|Xiaoxuan|Xiaoyan|Xiaoyou|晓/i.test(n)) s += 30;
    if (/Google/i.test(n)) s += 25;
    if (/Huihui|Yaoyao|慧慧|瑶瑶/i.test(n)) s += 5;
    if (/Kangkang|Yunxi|Yunyang|Yunjian|Yunfeng|Yunhao|Yunxia|康康|云/i.test(n)) s -= 30;   // 男声不像女儿
    if (/HK|TW|Hant|粤|Cantonese/i.test(n)) s -= 40;
    return s;
  };
  const voices = window.speechSynthesis.getVoices().slice().sort((a, b) => score(b) - score(a));
  return voices.length && score(voices[0]) > 0 ? voices[0] : null;
}
if ('speechSynthesis' in window) {
  familyVoice = pickFamilyVoice();
  window.speechSynthesis.onvoiceschanged = () => { familyVoice = pickFamilyVoice() || familyVoice; };
}

function speak(text, force, queue) {
  if (!text) return;
  if (!('speechSynthesis' in window)) return;
  if (!force && elderState.lastSpeech === text) return;
  elderState.lastSpeech = text;
  if (!queue) window.speechSynthesis.cancel();   // queue：排在正在播的那句后面，不打断
  // 音色列表是异步加载的，页面刚打开时常常还是空的：每次播报前没选到就再选一次，避免退回系统默认的机械音
  if (!familyVoice) familyVoice = pickFamilyVoice();
  const natural = !!familyVoice && /Natural|Neural|Online|Google/i.test(familyVoice.name);
  const clean = String(text).replace(/[「」『』]/g, '').replace(/\s+/g, '');
  const sentences = clean.match(/[^。！？!?]+[。！？!?]?/g) || [clean];
  sentences.forEach((sentence) => {
    const utter = new SpeechSynthesisUtterance(sentence);
    utter.lang = 'zh-CN';
    if (familyVoice) utter.voice = familyVoice;
    utter.rate = natural ? 0.96 : 0.92;   // 太慢反而像机器
    utter.pitch = natural ? 1 : 1.08;     // 本地音色略提一点音高，更像年轻的女儿
    window.speechSynthesis.speak(utter);
  });
}

document.addEventListener('DOMContentLoaded', init);

async function init() {
  if (new URLSearchParams(location.search).get('embed') === '1') {
    document.body.classList.add('is-embed');
  }
  window.addEventListener('message', (ev) => {
    if (ev.origin === location.origin && ev.data === 'guitu:sync') syncState();
  });
  $('start-btn').addEventListener('click', startGuard);
  $('stop-btn').addEventListener('click', stopGuard);
  $('replay-btn').addEventListener('click', () => {
    speak($('voice-text').textContent, true);
  });
  $('home-btn').addEventListener('click', markHome);
  $('help-btn').addEventListener('click', askHelp);
  renderHelp(null);
  const pairCode = new URLSearchParams(location.search).get('s');
  if (pairCode) {
    try {
      await fetchJSON('/api/session/pair/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairCode }),
      });
      history.replaceState(null, '', location.pathname + location.hash);
    } catch (err) {
      $('hint-text').textContent = err.message;
      $('elder-title').textContent = '配对链接已失效';
      $('elder-sub').textContent = '请让家人在守护指挥台重新生成配对链接。';
      ['help-btn', 'home-btn', 'start-btn', 'stop-btn', 'replay-btn'].forEach((id) => {
        const button = $(id);
        if (button) button.disabled = true;
      });
      return;
    }
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  try {
    elderState.config = await fetchJSON('/api/config');
  } catch (err) {
    $('hint-text').textContent = `无法连接守护服务：${err.message}`;
  }
  if (isDemo()) applyDemoMode();
  await syncState();
  elderState.pollTimer = setInterval(syncState, 3000);
  // 已开启过（刷新页面后）自动恢复定位
  if (elderState.config && !isDemo() && localStorage.getItem('guitu_watch') === '1') {
    startGuard();
  }
}

// 演示位置由守护台的一键演示控制。
function isDemo() {
  const cfg = elderState.config || {};
  if (cfg.mode === 'mock') return true;
  if (!cfg.publicDemo) return false;
  const realMode = elderState.guard
    ? elderState.guard.real_location_mode === true
    : cfg.realLocationMode === true;
  return !realMode;
}

function isRealLocationTrial() {
  return !!(elderState.config && elderState.config.publicDemo && !isDemo());
}

function applyDemoMode() {
  $('start-btn').hidden = true;
  $('stop-btn').hidden = true;
  $('signal').className = 'signal on';
  $('signal-text').textContent = '演示模式';
  $('hint-text').textContent = '演示模式：位置由守护台控制；「我需要帮助」「我到家了」可直接点击。';
  $('location-status').hidden = true;
}

function renderLocationStatus(guard = elderState.guard) {
  const box = $('location-status');
  if (!box) return;
  if (!isRealLocationTrial()) { box.hidden = true; return; }
  box.hidden = false;
  const elder = (guard && guard.elder) || {};
  const age = Number(guard && guard.last_report_age_s);
  const hasReport = !!(guard && Number(guard.last_report_ts) > 0 && elder.source !== 'waiting_for_phone');
  box.dataset.state = '';
  if (elderState.locationError) {
    box.dataset.state = 'warn'; box.textContent = elderState.locationError; return;
  }
  if (!hasReport) {
    box.dataset.state = elderState.started ? 'warn' : '';
    box.textContent = elderState.started ? '定位权限：已允许 · 正在等待首次位置上报。请保持本页在前台。'
      : '定位权限：尚未请求 · 尚未收到本手机的位置。点“开启守护”后再允许定位。';
    return;
  }
  if (Number.isFinite(age) && age > 90) {
    box.dataset.state = 'offline';
    box.textContent = `位置连接中断 · 上次上报约 ${Math.max(1, Math.floor(age / 60))} 分钟前。请检查网络、定位权限并保持页面打开。`;
    return;
  }
  const reportedAt = Number(guard.last_report_ts) * 1000;
  const time = Number.isFinite(reportedAt) && reportedAt > 0
    ? new Date(reportedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '刚刚';
  const accuracy = elder.accuracy != null ? ` · 精度约 ${Math.round(Number(elder.accuracy))} 米` : '';
  box.textContent = `定位权限：已允许 · 最近上报 ${time}${accuracy} · 后台或锁屏可能暂停`;
}

async function syncState() {
  try {
    const guard = await fetchJSON('/api/guard/state');
    const wasTracking = elderState.started;
    elderState.guard = guard;
    if (elderState.config && elderState.config.publicDemo) elderState.config.realLocationMode = guard.real_location_mode === true;
    if (isDemo()) {
      if (wasTracking) stopGuard();
      applyDemoMode();
    } else renderLocationStatus(guard);
    render(guard);
  } catch (err) {
    $('signal-text').textContent = '连接中断'; $('signal').className = 'signal warn';
    if (isRealLocationTrial()) {
      const box = $('location-status'); box.hidden = false; box.dataset.state = 'offline';
      box.textContent = '与家属端服务连接中断 · 当前上报未确认，请检查网络；不能据此确认家属已收到位置。';
    }
  }
}

function render(guard, queueSpeech = false) {
  renderHelp(guard);
  if (!guard || !guard.ready) {
    $('elder-title').textContent = '等待子女开启守护';
    $('elder-sub').textContent = '请让家人先在手机上打开守护台。';
    $('elder-distance').textContent = '';
    return;
  }
  const status = guard.status || 'safe';
  const guide = guard.guide || {};
  const helping = !!guard.help;
  const helpHome = helping && !!(guard.elder || {}).inside;   // 在家附近按了求助
  // 等待模式里语音会请老人进附近的驿站 / 站到店门口：屏幕上的字要和语音说的一致
  const waitAt = status === 'escalated' && guide.mode === 'wait' && guide.landmark
    ? (guide.station && guide.landmark_distance_m <= 200 ? 'station' : guide.landmark_distance_m <= 60 ? 'beside' : '')
    : '';
  const card = $('elder-state');
  card.className = `elder-state ${guard.returning ? 'out' : status}`;
  const companion = ((guard.volunteers || []).find((v) => v.status === 'arrived') || {}).name || familyOf(guard).given;

  if (guard.returning) {
    // 已找到、正被陪着往家走
    $('elder-emoji').textContent = '🚶';
    $('elder-title').textContent = `${companion}陪您回家`;
    $('elder-sub').textContent = '跟着慢慢走，不着急，快到家了。';
  } else if (status === 'safe') {
    $('elder-emoji').textContent = '🏠';
    $('elder-title').textContent = '您在家附近，很安全';
    $('elder-sub').textContent = '守护已经开启，慢慢走，不用怕。';
  } else if (status === 'out') {
    $('elder-emoji').textContent = '🚶';
    $('elder-title').textContent = '您走远了一点';
    $('elder-sub').textContent = '别着急，听家里的声音，一步一步往回走。';
  } else if (helpHome) {
    // 在家附近求助：警报留给家属那边，老人这边要让他安下心来
    card.className = 'elder-state safe';
    $('elder-emoji').textContent = '🏠';
    $('elder-title').textContent = '您在家附近，不用怕';
    $('elder-sub').textContent = '先坐下歇一歇，不着急。';
  } else if (waitAt === 'station') {
    $('elder-emoji').textContent = '🏪';
    $('elder-title').textContent = helping ? '先到候选驿站歇一歇' : '先到店里歇一歇';
    $('elder-sub').textContent = `先到「${placeName(guide)}」里歇一歇，家人正赶来接您。`;
  } else {
    $('elder-emoji').textContent = '🤝';
    $('elder-title').textContent = '请在这里等一等';
    const waitHere = waitAt === 'beside' ? `就在「${placeName(guide)}」旁边等一等。` : '就站在原地歇一歇。';
    $('elder-sub').textContent = waitHere;
  }
  // 公里数对认知障碍老人没有意义：越界后不再显示"距家 X 米"，只给一句能听懂的话
  const distance = (guard.elder || {}).distance_m;
  if (guard.returning) {
    $('elder-distance').textContent = '离家越来越近了';
  } else if (status === 'escalated') {
    $('elder-distance').textContent = helping ? '' : pickupLine(guard);
  } else if (status === 'out') {
    $('elder-distance').textContent = guide.landmark ? `先走到「${guide.landmark}」` : '先停一下，听家里的声音';
  } else {
    $('elder-distance').textContent = distance
      ? `距离家约 ${distance >= 1000 ? (distance / 1000).toFixed(1) + ' 公里' : distance + ' 米'}`
      : (document.body.classList.contains('is-embed') ? '守护已开启 · 随时联系' : '守护已开启 · 家人随时能联系上');
  }

  const message = helping ? helpMessage(guard) : null;
  const voice = message ? `${message.title}。${message.text}` : guide.text;
  if (voice) {
    $('voice-text').textContent = voice;
    // 只在「指令」真正变化时播：等级（区内 / 越界 / 疑似走失 / 求助）+ 引导模式 + 目标地标。
    // 老人边走边转身导致的相对方位变化（前方 → 右前方）不重播；演示连续推进时等状态稳定 1.8 秒再播，只播最后一条。
    // 真实使用每 60 秒温和提醒一次；演示模式不自动重复（想再听就按「再听一遍」）。
    const level = helping ? 'help' : status;
    const target = helping ? `${(guard.help || {}).ack === true}` : (guide.landmark || guide.mode || '');
    const key = `${level}|${guide.mode || ''}|${target}`;
    const now = Date.now();
    const repeatDue = !isDemo() && key === elderState.lastSpeechKey && now - elderState.lastSpeechAt > 60000;
    if (isDemo()) {
      clearTimeout(elderState.speechTimer);
      elderState.speechTimer = null;
    } else if (queueSpeech) {
      clearTimeout(elderState.speechTimer);
      elderState.lastSpeechKey = key;
      elderState.lastSpeechLevel = level;
      elderState.lastSpeechAt = now;
      speak(voice, true, true);
    } else if (key !== elderState.lastSpeechKey || repeatDue) {
      elderState.lastSpeechKey = key;
      clearTimeout(elderState.speechTimer);
      // 等级变了（如越界 → 疑似走失、求助）1.8 秒后就播；同一等级里两次播报至少隔 12 秒，期间只留最新的一条
      const levelChanged = level !== elderState.lastSpeechLevel;
      const delay = repeatDue ? 0 : levelChanged ? 1800 : Math.max(1800, 12000 - (now - elderState.lastSpeechAt));
      elderState.speechTimer = setTimeout(() => {
        const latest = $('voice-text').textContent;
        const urgent = level !== elderState.lastSpeechLevel;
        // 同一句话不自动重复说（演示模式一律不重复；真实使用至少隔 60 秒才温和提醒一次）
        if (!urgent && latest === elderState.lastSpokenText && (isDemo() || Date.now() - elderState.lastSpeechAt < 60000)) return;
        elderState.lastSpeechLevel = level;
        elderState.lastSpeechAt = Date.now();
        elderState.lastSpokenText = latest;
        // 同一等级里换了指令：不打断正在说的那句，排在后面；等级变了才立刻打断
        speak(latest, true, !urgent && window.speechSynthesis && window.speechSynthesis.speaking);
      }, delay);
    }
  } else if (status === 'safe') {
    clearTimeout(elderState.speechTimer);
    elderState.lastSpeechKey = '';
    elderState.lastSpeechLevel = 'safe';
    elderState.lastSpokenText = '';
    $('voice-text').textContent = `${guard.phrase || '别着急，慢慢走。'} 您在家附近，很安全。`;
  }
}

// 等候时屏幕上那一行：没有任何人确认之前，只说「已经通知」；家属确认了告警、或守护者接单后，才说「正在赶来」
function pickupLine(guard) {
  const { given } = familyOf(guard);
  if (guard.found_by) {
    return guard.returning ? `${guard.found_by}正在陪您回家` : `${guard.found_by}已经找到您，就在身边`;
  }
  const comer = (guard.volunteers || []).find((v) => v.status === 'accepted' || v.status === 'arrived');
  if (comer) return comer.status === 'arrived' ? `${comer.name}已经到了，就在您身边` : `${comer.name}正在赶来，请在这里等一等`;
  const acked = (guard.events || []).some((e) => e.kind === 'escalate' && e.ack);
  return acked ? `${given}收到了，正在赶来` : `已经通知${given}，请在这里等一等`;
}

/* ── 求助 ─────────────────────────────────── */
function helpMessage(guard) {
  const { given } = familyOf(guard);
  const acknowledged = (guard.help || {}).ack === true;
  const title = acknowledged ? `${given}收到了求助` : `求助已经发出去了，正在等${given}回话`;
  const guide = guard.guide || {};
  const outside = (guard.elder || {}).inside === false;
  const directions = outside && guide.mode === 'wait' && guide.text
    ? guide.text.replaceAll('，家人马上就来接您。', '。')
    : '您先在安全的地方歇一歇。';
  return { title, text: `${directions}电话响了就接。` };
}

// 家属点了已找到或已接回家后，面板随服务器的求助状态收起。
function renderHelp(guard) {
  const ready = !!(guard && guard.ready);
  const fresh = Date.now() - elderState.helpSentAt < 6000;
  const active = ready && (!!guard.help || fresh);
  if (active) elderState.helpFail = '';
  const mode = active ? 'sent' : elderState.helpFail ? 'fail' : '';
  const fam = familyOf(ready ? guard : elderState.guard);
  const box = $('help-sent');
  box.hidden = !mode;
  box.classList.toggle('fail', mode === 'fail');
  $('help-btn').hidden = mode === 'sent';
  if (!elderState.helpBusy) {
    $('help-btn').disabled = false;
    $('help-label').textContent = mode === 'fail' ? '再按一次试试' : '我需要帮助';
    $('help-small').textContent = mode === 'fail' ? '或者直接打下面的电话' : '按一下，给家人发求助';
  }
  if (!mode) return;
  $('help-check').textContent = mode === 'fail' ? '!' : '✓';
  const message = mode === 'sent' ? helpMessage(guard) : null;
  $('help-sent-title').textContent = message ? message.title
    : elderState.helpFail === 'not-ready' ? '守护还没开启，没发出去' : '网络不好，没发出去';
  $('help-sent-text').textContent = message ? message.text
    : `请直接给${fam.given}打电话，或者请身边的人帮帮您。`;
  const call = $('call-btn');
  if (fam.phone) {
    call.href = `tel:${fam.phone}`;
    $('call-label').textContent = `给${fam.given}打电话`;
    $('call-number').textContent = fmtPhone(fam.phone);
  } else {
    call.href = 'tel:110';
    $('call-label').textContent = '拨打 110 求助';
    $('call-number').textContent = '';
  }
}

// 一按就发，不弹确认框、不倒计时：真走丢时多一步就多一分慌，误按了家属打个电话就解除
async function askHelp() {
  if (elderState.helpBusy) return;
  elderState.helpBusy = true;
  const fam = familyOf(elderState.guard);
  $('help-btn').disabled = true;
  const sending = `正在向${fam.given}发送求助`;
  $('help-label').textContent = sending;
  $('help-small').textContent = '请稍等';
  if (navigator.vibrate) navigator.vibrate(150);
  // 点按的当下先出声，发送结果排在这句后面播。
  speak(`${sending}，请稍等。`, true);

  let guard = null;
  let failWhy = 'offline';
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;
  try {
    guard = await fetchJSON('/api/guard/elder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'help' }),
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!guard.ready) failWhy = 'not-ready';
  } catch (err) {
    guard = null;
  } finally {
    if (timer) clearTimeout(timer);
  }
  elderState.helpBusy = false;

  if (guard && guard.ready && guard.help) {
    elderState.guard = guard;
    elderState.helpFail = '';
    elderState.helpSentAt = Date.now();
    render(guard, true);
  } else {
    elderState.helpFail = failWhy;
    render(elderState.guard);
    speak(`${$('help-sent-title').textContent}。${$('help-sent-text').textContent}`, true, true);
  }
}

/* ── 定位与上报 ─────────────────────────────── */
function startGuard() {
  if (!elderState.config) return;
  if (isDemo()) { applyDemoMode(); return; }
  if (!('geolocation' in navigator)) { toast('这台设备不支持定位，请换一台手机'); return; }
  if (!window.isSecureContext) {
    toast('真实定位需要 HTTPS：请用 https:// 地址打开本页', 6000);
    if (isRealLocationTrial()) { elderState.locationError = '当前不是 HTTPS 安全页面，浏览器无法提供定位。'; renderLocationStatus(); }
    return;
  }
  if (elderState.watchId != null) return;
  elderState.locationError = '';
  $('signal').className = 'signal'; $('signal-text').textContent = '正在请求定位权限…';
  elderState.watchId = navigator.geolocation.watchPosition(onPosition, onPositionError,
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 });
  elderState.started = true; $('start-btn').hidden = true; $('stop-btn').hidden = false;
  localStorage.setItem('guitu_watch', '1');
  $('hint-text').textContent = isRealLocationTrial()
    ? '受控定位试用：位置会发送到本次配对的家属端；请保持本页打开，锁屏或切到后台可能暂停。'
    : '守护已开启：您可以慢慢走，走远了会有人提醒您。';
  renderLocationStatus();
}

function stopGuard() {
  if (elderState.watchId != null) { navigator.geolocation.clearWatch(elderState.watchId); elderState.watchId = null; }
  elderState.started = false; $('start-btn').hidden = false; $('stop-btn').hidden = true;
  $('signal').className = 'signal'; $('signal-text').textContent = '已停止'; localStorage.removeItem('guitu_watch');
  if (isRealLocationTrial()) { elderState.locationError = '定位已停止 · 家属端不会再收到新位置。'; renderLocationStatus(); }
}

function onPositionError(error) {
  $('signal').className = 'signal warn';
  const messages = { 1: '定位权限被拒绝：请在浏览器设置里允许本页面使用位置',
    2: '暂时定位不到：走到开阔一点的地方试试', 3: '定位超时：请检查网络或稍后再试' };
  $('signal-text').textContent = '定位失败'; elderState.locationError = messages[error.code] || `定位失败：${error.message}`;
  if (error.code === 1) {
    if (elderState.watchId != null && navigator.geolocation) navigator.geolocation.clearWatch(elderState.watchId);
    elderState.watchId = null; elderState.started = false; $('start-btn').hidden = false; $('stop-btn').hidden = true;
    localStorage.removeItem('guitu_watch');
  }
  renderLocationStatus(); toast(elderState.locationError, 6000);
}

async function onPosition(position) {
  const { longitude, latitude, accuracy } = position.coords;
  if (isDemo()) return;
  if (![longitude, latitude, accuracy].every(Number.isFinite) || accuracy < 0 || accuracy > 250) {
    elderState.locationError = `定位精度不足（${Number.isFinite(accuracy) ? `约 ${Math.round(accuracy)} 米` : '无精度数据'}），暂不发送；请到开阔处重试。`;
    $('signal').className = 'signal warn'; $('signal-text').textContent = '定位精度不足'; renderLocationStatus(); return;
  }
  elderState.locationError = ''; elderState.lastAccuracy = accuracy;
  const location = `${longitude.toFixed(6)},${latitude.toFixed(6)}`; elderState.lastLocation = location;
  $('signal').className = 'signal'; $('signal-text').textContent = '定位已授权 · 正在上报'; renderLocationStatus();
  const now = Date.now();
  if (elderState.lastReported) {
    const [plon, plat] = elderState.lastReported.split(',').map(Number);
    const dLon = (longitude - plon) * 111320 * Math.cos((latitude * Math.PI) / 180);
    const dLat = (latitude - plat) * 110540;
    if (Math.sqrt(dLon * dLon + dLat * dLat) < 20 && now - elderState.lastPostAt < 30000) return;
  }
  if (now - elderState.lastPostAt < 4000) return;
  elderState.lastPostAt = now;
  try {
    if (!elderState.homeLocation) {
      const current = elderState.guard;
      if (current && current.ready && current.home_locked) elderState.homeLocation = (current.home || {}).location || location;
      else if (isRealLocationTrial()) throw new Error('未收到家属设置的家庭位置，请让家属重新开启真实定位试用');
      else {
        elderState.homeLocation = location;
        const guard = await fetchJSON('/api/guard/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ homeLocation: location, coordSystem: 'WGS-84', homeName: '家', radius: 800, elderName: '老人', homeLocked: true }) });
        elderState.guard = guard; render(guard);
      }
    }
    const guard = await fetchJSON('/api/guard/location', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ location, coordSystem: 'WGS-84', source: 'elder', accuracy }) });
    if (guard.ignored) throw new Error(guard.ignored);
    elderState.guard = guard; elderState.lastReported = location;
    elderState.lastReportAt = Number(guard.last_report_ts) > 0 ? Number(guard.last_report_ts) * 1000 : Date.now();
    elderState.locationError = ''; $('signal').className = 'signal on';
    $('signal-text').textContent = accuracy > 120 ? '已上报 · 定位信号较弱' : '位置已上报';
    renderLocationStatus(guard); render(guard);
  } catch (err) {
    elderState.locationError = `位置上报未确认：${err.message || '网络连接失败'}。请检查网络并保持页面打开。`;
    $('signal').className = 'signal warn'; $('signal-text').textContent = '上报未确认'; renderLocationStatus();
  }
}

async function markHome() {
  try {
    if (elderState.lastLocation) {   // 先报最新位置，家属那边才能判断是不是真到家了
      await fetchJSON('/api/guard/location', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ location: elderState.lastLocation, coordSystem: 'WGS-84', source: 'elder', accuracy: elderState.lastAccuracy }),
      });
    }
    const guard = await fetchJSON('/api/guard/elder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'home' }),
    });
    if (!guard.ready) {
      toast('守护还没开启，请让家人先打开守护台');
      return;
    }
    elderState.guard = guard;
    render(guard);
    toast(`好的，已经告诉${familyOf(guard).given}您到家了`);
  } catch (err) {
    toast('网络不好，没发出去，过一会儿再试');
  }
}

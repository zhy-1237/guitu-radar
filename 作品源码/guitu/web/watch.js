/* 归途雷达 · 智能手表表盘模拟器（概念演示） */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const guardDial = window.parent !== window && new URLSearchParams(location.search).get('guard') === '1';
  let sendGuardSos;
  const POLL_MS = 1500;
  const SOS_HOLD_MS = 3000;
  const RING_CIRCUMFERENCE = 2 * Math.PI * 39; // r=39 => ~245.04

  const ARROW_DEG = {
    front: 0,
    'front-right': 45,
    front_right: 45,
    right: 90,
    'back-right': 135,
    back_right: 135,
    back: 180,
    behind: 180,
    'back-left': -135,
    back_left: -135,
    left: -90,
    'front-left': -45,
    front_left: -45,
  };

  const LEVEL_LABEL = {
    safe: '安全守护中',
    home: '已到家',
    return: '陪同回家中',
    out: '越界单步引导',
    escalated: '疑似走失 · 原地等',
    help: 'SOS 求助已发出',
    unbound: '未绑定',
    waiting: '等待手表数据',
  };

  const state = {
    pollTimer: null,
    lastVibrateKey: '',
    toastTimer: null,
    sosRaf: null,
    sosDownAt: 0,
    sosBusy: false,
    sosPointerId: null,
    bound: true,
    hasDevices: false,
  };

  function showToast(msg, level = 'info', ms = 3200) {
    const el = $('watchToast');
    if (!el) return;
    clearTimeout(state.toastTimer);
    el.textContent = msg;
    el.className = `watch-toast ${level}`;
    el.hidden = false;
    state.toastTimer = setTimeout(() => {
      el.hidden = true;
    }, ms);
  }

  async function requestJSON(url, options, retry429 = 2) {
    for (let attempt = 0; attempt <= retry429; attempt += 1) {
      const res = await fetch(url, Object.assign({ cache: 'no-store' }, options || {}));
      const data = await res.json().catch(() => ({}));
      if (res.status === 429 && attempt < retry429) {
        const hdr = Number(res.headers.get('Retry-After'));
        const waitSec = Math.max(1, Math.min(15, Number(data.retryAfter || hdr || 3)));
        showToast(`${data.error || '操作有点快'}，${waitSec} 秒后自动继续`, 'warn', waitSec * 1000);
        await new Promise((r) => setTimeout(r, waitSec * 1000 + 200));
        continue;
      }
      if (res.status === 405) {
        const err = new Error(data.error || '请求方式不支持（HTTP 405）');
        err.status = 405;
        throw err;
      }
      if (!res.ok) {
        const err = new Error(data.error || `请求失败（HTTP ${res.status}）`);
        err.status = res.status;
        throw err;
      }
      return data;
    }
    throw new Error('请求失败，请稍后再试');
  }

  function triggerDeviceVibrate(vibrateMode, level) {
    const key = `${level}|${vibrateMode}`;
    if (key === state.lastVibrateKey) return;
    state.lastVibrateKey = key;
    if (vibrateMode !== 'short' && vibrateMode !== 'long') return;
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
    // 浏览器未获得用户交互前调用 navigator.vibrate 可能触发控制台拦截警告，仅在有交互激活时调用
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
    try {
      navigator.vibrate(vibrateMode === 'long' ? [300, 120, 300, 120, 300] : [180, 90, 180]);
    } catch (_) {
      // 忽略不支持震动的环境
    }
  }

  function setEmblemIcon(level) {
    const svg = $('watchEmblemSvg');
    if (!svg) return;
    if (level === 'escalated' || level === 'help') {
      svg.innerHTML = '<circle cx="32" cy="32" r="22" stroke="currentColor" stroke-width="3.4" fill="currentColor" fill-opacity="0.16"/><path d="M32 20 V35" stroke="currentColor" stroke-width="4" stroke-linecap="round"/><circle cx="32" cy="43" r="2.6" fill="currentColor"/>';
    } else if (level === 'unbound' || level === 'waiting') {
      svg.innerHTML = '<circle cx="32" cy="32" r="20" stroke="currentColor" stroke-width="3" stroke-dasharray="6 5"/><circle cx="32" cy="32" r="5" fill="currentColor"/>';
    } else {
      svg.innerHTML = '<path d="M32 8 L50 16 V31 C50 43.5 42.3 53.5 32 57 C21.7 53.5 14 43.5 14 31 V16 L32 8 Z" stroke="currentColor" stroke-width="3.2" fill="currentColor" fill-opacity="0.14"/><path d="M24 32 L30 38 L41 25" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>';
    }
  }

  function renderWaiting(reason) {
    state.hasDevices = false;
    state.bound = false;
    const bezel = $('watchBezel');
    bezel.dataset.level = 'waiting';
    bezel.classList.remove('vib-short', 'vib-long');

    $('watchSignal').classList.add('off');
    $('watchSignalText').textContent = '—';
    $('watchClock').textContent = '--:--';
    $('watchBatText').textContent = '--%';
    $('watchBatFill').style.width = '0%';
    $('watchBattery').classList.remove('low');

    $('watchStatusTag').textContent = '等待手表数据';
    $('watchVibrateTag').hidden = true;
    $('watchWearTag').hidden = true;

    $('watchArrowSvg').toggleAttribute('hidden', true);
    setEmblemIcon('waiting');
    $('watchEmblemSvg').toggleAttribute('hidden', false);

    $('watchText').textContent = '等待手表数据';
    $('watchSub').textContent = reason || '后端状态暂未返回手表字段';

    $('watchCode').textContent = '—';
    $('watchLocate').textContent = '定位方式：—';
    $('watchReport').textContent = '最后上报：—';
    $('watchUnboundGuide').hidden = true;
    $('watchAlerts').hidden = true;
    $('sosBtn').disabled = true;
  }

  function renderWatch(s) {
    const watch = s && s.devices && s.devices.watch;
    if (!watch || typeof watch !== 'object') {
      renderWaiting(s && s.ready ? '当前接口暂未下发 devices.watch' : '正在等待守护服务就绪');
      return;
    }

    state.hasDevices = true;
    state.bound = watch.bound !== false;

    const bezel = $('watchBezel');
    const clockText = String(watch.lastReport || s.clock || '--:--').slice(0, 5);
    $('watchClock').textContent = clockText || '--:--';

    // 信号
    const sigEl = $('watchSignal');
    const hasSig = state.bound && !!watch.signal;
    sigEl.classList.toggle('off', !hasSig);
    $('watchSignalText').textContent = state.bound ? (watch.signal || '4G') : '离线';

    // 电量
    const bat = typeof watch.battery === 'number' ? Math.max(0, Math.min(100, Math.round(watch.battery))) : null;
    const batEl = $('watchBattery');
    batEl.classList.toggle('low', state.bound && bat != null && bat < 20);
    $('watchBatText').textContent = state.bound && bat != null ? `${bat}%` : '--%';
    $('watchBatFill').style.width = state.bound && bat != null ? `${bat}%` : '0%';

    // 设备信息卡
    $('watchModel').textContent = watch.model || '高德智能守护手表（概念）';
    $('watchCode').textContent = watch.code || '—';
    $('watchLocate').textContent = `定位方式：${watch.locate || 'GNSS + 基站 + Wi-Fi'}`;
    $('watchReport').textContent = `最后上报：${watch.lastReport || '—'}`;

    const alerts = Array.isArray(watch.alerts) ? watch.alerts : [];
    const alertsEl = $('watchAlerts');
    if (alerts.length) {
      alertsEl.hidden = false;
      alertsEl.innerHTML = '';
      alerts.forEach((al) => {
        const div = document.createElement('div');
        div.className = 'watch-alert-item';
        div.textContent = `${al.time ? `${al.time} · ` : ''}${al.text || al.type || '设备告警'}`;
        alertsEl.appendChild(div);
      });
    } else {
      alertsEl.hidden = true;
      alertsEl.innerHTML = '';
    }

    // 未绑定分支
    if (!state.bound) {
      bezel.dataset.level = 'unbound';
      bezel.classList.remove('vib-short', 'vib-long');
      $('watchStatusTag').textContent = LEVEL_LABEL.unbound;
      $('watchVibrateTag').hidden = true;
      $('watchWearTag').hidden = true;
      $('watchArrowSvg').toggleAttribute('hidden', true);
      setEmblemIcon('unbound');
      $('watchEmblemSvg').toggleAttribute('hidden', false);
      $('watchText').textContent = '未绑定';
      $('watchSub').textContent = '请在指挥台「智能手表」卡片绑定手表';
      $('watchUnboundGuide').hidden = false;
      $('sosBtn').disabled = true;
      $('sosBtn').classList.remove('sent');
      resetSosHold();
      return;
    }

    $('watchUnboundGuide').hidden = true;
    if (!state.sosBusy) $('sosBtn').disabled = false;

    // 佩戴状态
    const wearTag = $('watchWearTag');
    wearTag.hidden = watch.wearing !== false;
    wearTag.textContent = '已摘下';

    const screen = watch.screen || {};
    const level = screen.level || (s.help ? 'help' : s.status || 'safe');
    bezel.dataset.level = level;
    $('watchStatusTag').textContent = LEVEL_LABEL[level] || '守护中';

    // 震动提示
    const vib = screen.vibrate || 'none';
    bezel.classList.toggle('vib-short', vib === 'short');
    bezel.classList.toggle('vib-long', vib === 'long');
    const vibTag = $('watchVibrateTag');
    if (vib === 'short' || vib === 'long') {
      vibTag.hidden = false;
      vibTag.textContent = vib === 'long' ? '持续震动' : '短震提醒';
    } else {
      vibTag.hidden = true;
    }
    if (!guardDial) triggerDeviceVibrate(vib, level);

    // 箭头或状态徽标（优先读 screen.arrow，out 状态下若后端未填 arrow 则兼容 guide.relative）
    const arrowKey = screen.arrow != null ? screen.arrow : (level === 'out' && s.guide ? s.guide.relative : null);
    const deg = arrowKey != null ? ARROW_DEG[String(arrowKey)] : undefined;
    if (deg != null) {
      $('watchArrowSvg').toggleAttribute('hidden', false);
      $('watchEmblemSvg').toggleAttribute('hidden', true);
      $('watchArrowSvg').style.transform = `rotate(${deg}deg)`;
    } else {
      $('watchArrowSvg').toggleAttribute('hidden', true);
      setEmblemIcon(level);
      $('watchEmblemSvg').toggleAttribute('hidden', false);
    }

    const mainText = screen.text || (level === 'safe' ? '在安全区内' : '守护中');
    const textEl = $('watchText');
    textEl.textContent = mainText;
    textEl.classList.toggle('long', mainText.length > 16);
    $('watchSub').textContent = screen.sub || (watch.wearing === false ? '检测到手表未佩戴' : '长按下方 SOS 可随时求助');

    if (level === 'help') {
      $('sosBtn').classList.add('sent');
      if (!state.sosRaf && !state.sosBusy) {
        $('sosLabel').textContent = '已求助';
        $('sosHint').textContent = '长按可重发';
      }
    } else {
      $('sosBtn').classList.remove('sent');
      if (!state.sosRaf && !state.sosBusy) {
        $('sosLabel').textContent = 'SOS';
        $('sosHint').textContent = '长按 3 秒';
      }
    }
  }

  async function syncState() {
    if (!document.hidden) {
      try {
        const s = await requestJSON('/api/guard/state');
        renderWatch(s);
      } catch (err) {
        renderWaiting(err.message || '连接守护服务中断');
      }
    }
    state.pollTimer = setTimeout(syncState, POLL_MS);
  }

  function resetSosHold() {
    if (state.sosRaf) {
      cancelAnimationFrame(state.sosRaf);
      state.sosRaf = null;
    }
    state.sosDownAt = 0;
    state.sosPointerId = null;
    const btn = $('sosBtn');
    btn.classList.remove('pressing');
    $('sosProgress').style.strokeDashoffset = String(RING_CIRCUMFERENCE);
    if (!state.sosBusy) {
      const sent = btn.classList.contains('sent');
      $('sosLabel').textContent = sent ? '已求助' : 'SOS';
      $('sosHint').textContent = sent ? '长按可重发' : '长按 3 秒';
    }
  }

  async function triggerSos() {
    if (state.sosBusy) return;
    if (!state.hasDevices) {
      showToast('当前未获取到手表数据，暂无法发送 SOS', 'warn');
      return;
    }
    if (!state.bound) {
      showToast('手表未绑定，请先到指挥台绑定', 'warn');
      return;
    }
    // 指挥台统一管理写入、反馈和轮询，避免两个窗口分别更新设备状态。
    if (guardDial) {
      resetSosHold();
      await sendGuardSos?.();
      return;
    }
    state.sosBusy = true;
    $('sosBtn').disabled = true;
    $('sosLabel').textContent = '发送中';
    $('sosHint').textContent = '正在呼叫家人';
    try {
      const s = await requestJSON('/api/guard/device', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sos' }),
      });
      renderWatch(s);
      showToast('SOS 求助已发出，家人马上联系您', 'danger', 4500);
    } catch (err) {
      if (err.status === 409) {
        showToast('手表未绑定，请先在指挥台绑定', 'warn');
      } else {
        showToast(err.message || 'SOS 发送失败，请重试', 'danger');
      }
    } finally {
      state.sosBusy = false;
      $('sosBtn').disabled = !state.bound;
      resetSosHold();
    }
  }

  function startSosHold(pointerId) {
    if (state.sosBusy || state.sosRaf || $('sosBtn').disabled) return;
    if (!state.hasDevices || !state.bound) {
      showToast(state.hasDevices ? '手表未绑定，请先在指挥台绑定' : '等待手表数据中', 'warn');
      return;
    }
    state.sosDownAt = performance.now();
    state.sosPointerId = pointerId;
    $('sosBtn').classList.add('pressing');

    const step = (now) => {
      if (!state.sosDownAt) return;
      const elapsed = now - state.sosDownAt;
      const ratio = Math.min(1, elapsed / SOS_HOLD_MS);
      $('sosProgress').style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - ratio));
      const leftSec = Math.max(1, Math.ceil((SOS_HOLD_MS - elapsed) / 1000));
      $('sosLabel').textContent = `${leftSec}s`;
      $('sosHint').textContent = '按住不松';

      if (elapsed >= SOS_HOLD_MS) {
        cancelAnimationFrame(state.sosRaf);
        state.sosRaf = null;
        state.sosDownAt = 0;
        $('sosBtn').classList.remove('pressing');
        triggerSos();
        return;
      }
      state.sosRaf = requestAnimationFrame(step);
    };

    state.sosRaf = requestAnimationFrame(step);
  }

  function bindEvents() {
    const btn = $('sosBtn');
    btn.addEventListener('contextmenu', (ev) => ev.preventDefault());
    btn.addEventListener('pointerdown', (ev) => {
      if (ev.button != null && ev.button !== 0 && ev.pointerType === 'mouse') return;
      if (btn.setPointerCapture) {
        try { btn.setPointerCapture(ev.pointerId); } catch (_) { /* ignore */ }
      }
      startSosHold(ev.pointerId);
    });
    const endHold = (ev) => {
      if (state.sosPointerId != null && ev.pointerId != null && ev.pointerId !== state.sosPointerId) return;
      if (state.sosDownAt) resetSosHold();
    };
    btn.addEventListener('pointerup', endHold);
    btn.addEventListener('pointercancel', endHold);
    btn.addEventListener('lostpointercapture', endHold);

    btn.addEventListener('keydown', (ev) => {
      if ((ev.key === ' ' || ev.key === 'Enter') && !ev.repeat) {
        ev.preventDefault();
        startSosHold('kbd');
      }
    });
    btn.addEventListener('keyup', (ev) => {
      if (ev.key === ' ' || ev.key === 'Enter') {
        if (state.sosDownAt) resetSosHold();
      }
    });

    btn.addEventListener('blur', resetSosHold);
    window.addEventListener('blur', resetSosHold);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) resetSosHold();
      else if (!guardDial) {
        clearTimeout(state.pollTimer);
        syncState();
      }
    });
  }

  function init() {
    // 仅在落地页嵌入时启用。无轮询、震动、SOS 事件及独立时钟。
    if (window.parent !== window && new URLSearchParams(location.search).get('story') === '1') {
      document.body.classList.add('embedded-dial', 'story-dial');
      window.renderStoryDial = ({ clock, battery, angle, level, label, text, sub }) => {
        renderWatch({ clock, devices: { watch: { signal: '4G', battery, screen: { level, text, sub, arrow: 'front' } } } });
        $('watchStatusTag').textContent = label;
        $('watchArrowSvg').style.transform = `rotate(${angle}deg)`;
      };
      return;
    }
    $('sosProgress').style.strokeDasharray = String(RING_CIRCUMFERENCE);
    $('sosProgress').style.strokeDashoffset = String(RING_CIRCUMFERENCE);
    bindEvents();
    if (guardDial) {
      document.body.classList.add('embedded-dial', 'guard-dial');
      renderWaiting();
      window.renderGuardDial = (snapshot, locked, onSos) => {
        sendGuardSos = onSos;
        renderWatch(snapshot);
        if (locked || !state.bound) {
          resetSosHold();
          $('sosBtn').disabled = true;
        }
      };
      return;
    }
    syncState();
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
      });
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();

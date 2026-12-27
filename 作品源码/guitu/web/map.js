/* 归途雷达 · 地图层（零依赖）
 *
 * 一套图层接口，两种渲染器：
 *   StaticRenderer —— 高德静态地图做底图（离线快照 / 服务端代理），SVG 矢量叠加，Web 墨卡托投影，可拖拽缩放
 *   AmapRenderer   —— 高德 JS API 2.0（配置了 JS Key 时），darkblue 深色样式
 *
 * 用法：
 *   const map = await GuituMap.create(el, { config, basemap, order: [...] })
 *   map.setLayer('trail', [{ type:'line', points:[[lon,lat],...], style:{stroke:'#ffb547', width:3} }])
 *   map.setHeat('probability', { west, south, east, north, cols, rows, data: Uint8Array, opacity: 0.86 })
 *   map.setHeat('probability', null)
 *   map.fit([[lon,lat], ...], 60)
 * feature: circle{center,radius} | line{points} | polygon{points} | marker{at, html, cls, anchor}
 */
(function () {
  'use strict';

  const TILE = 256;
  const RAD = Math.PI / 180;
  const mercX = (lon, z) => ((lon + 180) / 360) * TILE * Math.pow(2, z);
  const mercY = (lat, z) => {
    const s = Math.sin(lat * RAD);
    return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE * Math.pow(2, z);
  };
  const toLL = (p) => (Array.isArray(p) ? p : String(p).split(',').map(Number));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function heatPalette(el) {
    const style = getComputedStyle(el);
    return ['--gt-heat-0', '--gt-heat-1', '--gt-heat-2', '--gt-heat-3', '--gt-heat-4', '--gt-heat-5']
      .map((key, i) => style.getPropertyValue(key).trim() || ['#1b2a4a', '#5b3a86', '#b63d78', '#f2704f', '#ffc65c', '#fff6cf'][i]);
  }

  function parseHexColor(value) {
    const raw = String(value || '').trim().replace(/^#/, '');
    if (/^[0-9a-f]{3}$/i.test(raw)) return raw.split('').map((c) => parseInt(c + c, 16));
    if (/^[0-9a-f]{6}$/i.test(raw)) return [parseInt(raw.slice(0, 2), 16), parseInt(raw.slice(2, 4), 16), parseInt(raw.slice(4, 6), 16)];
    return [255, 255, 255];
  }

  function paintHeat(canvas, data, cols, rows, opacity, palette) {
    if (!canvas || !data || !cols || !rows || data.length < cols * rows) return false;
    const source = document.createElement('canvas');
    source.width = cols;
    source.height = rows;
    const sourceCtx = source.getContext('2d', { willReadFrequently: false });
    if (!sourceCtx) return false;
    const image = sourceCtx.createImageData(cols, rows);
    const stops = palette.map(parseHexColor);
    for (let i = 0; i < cols * rows; i += 1) {
      const value = Number(data[i]) || 0;
      const px = i * 4;
      if (!value) {
        image.data[px + 3] = 0;
        continue;
      }
      // 每帧的峰值归一为 255，大多数有效格点只有 1~10。用固定对数色阶保留长尾。
      const level = Math.log1p(value) / Math.log(256);
      const scaled = level * (stops.length - 1);
      const segment = Math.min(stops.length - 2, Math.floor(scaled));
      const t = scaled - segment;
      const a = stops[segment];
      const b = stops[segment + 1];
      image.data[px] = a[0] + (b[0] - a[0]) * t;
      image.data[px + 1] = a[1] + (b[1] - a[1]) * t;
      image.data[px + 2] = a[2] + (b[2] - a[2]) * t;
      image.data[px + 3] = Math.round(255 * Math.min(1, level * 2.3) * opacity);
    }
    sourceCtx.putImageData(image, 0, 0);
    const scale = 4;
    canvas.width = Math.max(1, cols * scale);
    canvas.height = Math.max(1, rows * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'low';
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return true;
  }

  function validHeat(grid) {
    return !!grid && Number.isFinite(Number(grid.west)) && Number.isFinite(Number(grid.south))
      && Number.isFinite(Number(grid.east)) && Number.isFinite(Number(grid.north))
      && Number(grid.east) > Number(grid.west) && Number(grid.north) > Number(grid.south)
      && Number(grid.cols) > 0 && Number(grid.rows) > 0 && grid.data && grid.data.length >= Number(grid.cols) * Number(grid.rows);
  }

  /* ── 静态底图渲染器 ─────────────────────────────────────── */
  class StaticRenderer {
    constructor(el, opts) {
      this.kind = 'static';
      this.el = el;
      this.opts = opts || {};
      this.order = this.opts.order || [];
      el.classList.add('gm');
      el.innerHTML =
        '<div class="gm-world"><img class="gm-under" alt="" draggable="false" hidden><img class="gm-base" alt="" draggable="false">' +
        '<svg class="gm-svg" xmlns="http://www.w3.org/2000/svg"><defs>' +
        '<radialGradient id="gmSector" cx="0" cy="0" r="1" gradientUnits="objectBoundingBox">' +
        '<stop offset="0" stop-color="#ff4d5e" stop-opacity=".55"/><stop offset="1" stop-color="#ff4d5e" stop-opacity=".06"/>' +
        '</radialGradient></defs></svg></div>' +
        '<div class="gm-markers"></div>' +
        '<div class="gm-attrib">底图 © 高德地图</div>';
      this.world = el.querySelector('.gm-world');
      this.img = el.querySelector('.gm-base');
      this.svg = el.querySelector('.gm-svg');
      this.markerBox = el.querySelector('.gm-markers');
      this.groups = {};
      this.order.forEach((name) => this._group(name));
      this.layers = {};
      this.heats = {};
      this.view = { s: 1, tx: 0, ty: 0 };
      this.W = 1024;
      this.H = 1024;
      this.interactive = this.opts.interactive !== false;
      if (this.interactive) this._bind();
      this._ro = new ResizeObserver(() => this._onResize());
      this._ro.observe(el);
      this._lastSize = [el.clientWidth, el.clientHeight];
    }

    _group(name) {
      if (this.groups[name]) return this.groups[name];
      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.dataset.layer = name;
      this.svg.appendChild(g);
      this.groups[name] = g;
      return g;
    }

    cancelPendingBasemapLoads() {
      if (this._cancelBaseLoad) this._cancelBaseLoad();
      this._baseLoadId = (this._baseLoadId || 0) + 1;
      const underlay = this.el.querySelector('.gm-under');
      if (underlay) {
        if (underlay._cancelPendingLoad) underlay._cancelPendingLoad();
        underlay.dataset.loadId = String((Number(underlay.dataset.loadId) || 0) + 1);
        underlay.onload = underlay.onerror = null;
        underlay.hidden = true;
      }
      this.img.onload = this.img.onerror = null;
      this.img.hidden = true;
    }

    setBasemap(b) {
      // b: { url, center:'lon,lat', zoom, size:[w,h] }
      if (this._cancelBaseLoad) this._cancelBaseLoad();
      this.W = (b.size && b.size[0]) || 1024;
      this.H = (b.size && b.size[1]) || 1024;
      this.z = Number(b.zoom) || 15;
      const [clon, clat] = toLL(b.center);
      this.lat0 = clat;
      this.x0 = mercX(clon, this.z) - this.W / 2;
      this.y0 = mercY(clat, this.z) - this.H / 2;
      this.world.style.width = this.W + 'px';
      this.world.style.height = this.H + 'px';
      this.svg.setAttribute('width', this.W);
      this.svg.setAttribute('height', this.H);
      this.svg.setAttribute('viewBox', `0 0 ${this.W} ${this.H}`);
      this.img.width = this.W;
      this.img.height = this.H;
      const loadId = (this._baseLoadId || 0) + 1;
      this._baseLoadId = loadId;
      return new Promise((resolve) => {
        const finish = (loaded) => {
          if (loadId !== this._baseLoadId) return;
          clearTimeout(timer);
          this._cancelBaseLoad = null;
          this.img.onload = this.img.onerror = null;
          this.img.hidden = !loaded;
          resolve(loaded);
        };
        const timer = setTimeout(() => finish(false), 3500);
        this._cancelBaseLoad = () => { clearTimeout(timer); resolve(false); this._cancelBaseLoad = null; };
        this.img.onload = () => finish(true);
        this.img.onerror = () => finish(false);
        if (b.url) {
          if (this.img.getAttribute('src') === b.url && this.img.complete && this.img.naturalWidth > 0) finish(true);
          else this.img.src = b.url;
        } else {
          this.img.removeAttribute('src');
          finish(false);
        }
        Object.entries(this.layers).forEach(([name, layer]) => {
          layer.key = null; // 保留旧 DOM 的引用，重投影时由 setLayer 一并清理
          this.setLayer(name, layer.features);
        });
        Object.keys(this.heats).forEach((name) => this.setHeat(name, this.heats[name]));
      });
    }

    project(p) {
      const [lon, lat] = toLL(p);
      return [mercX(lon, this.z) - this.x0, mercY(lat, this.z) - this.y0];
    }

    // 衬底：低一级缩放、覆盖更大范围的底图，铺在主底图下面；窄屏或缩小视野时不露黑边
    setUnderlay(u) {
      const img = this.el.querySelector('.gm-under');
      if (!img) return Promise.resolve(false);
      if (!u || !u.url || !u.zoom || this.z == null) {
        if (img._cancelPendingLoad) img._cancelPendingLoad();
        img.dataset.loadId = String((Number(img.dataset.loadId) || 0) + 1);
        img.onload = img.onerror = null;
        img.hidden = true;
        return Promise.resolve(false);
      }
      const k = Math.pow(2, this.z - Number(u.zoom));
      const w = ((u.size && u.size[0]) || 1024) * k;
      const h = ((u.size && u.size[1]) || 1024) * k;
      const [cx, cy] = this.project(u.center);
      Object.assign(img.style, { left: `${cx - w / 2}px`, top: `${cy - h / 2}px`, width: `${w}px`, height: `${h}px` });
      if (img._cancelPendingLoad) img._cancelPendingLoad();
      const loadId = (Number(img.dataset.loadId) || 0) + 1;
      img.dataset.loadId = String(loadId);
      return new Promise((resolve) => {
        const finish = (loaded) => {
          if (Number(img.dataset.loadId) !== loadId) return;
          clearTimeout(timer);
          img._cancelPendingLoad = null;
          img.onload = img.onerror = null;
          img.hidden = !loaded;
          resolve(loaded);
        };
        const timer = setTimeout(() => finish(false), 3500);
        img._cancelPendingLoad = () => { clearTimeout(timer); resolve(false); img._cancelPendingLoad = null; };
        img.onload = () => finish(true);
        img.onerror = () => finish(false);
        if (img.getAttribute('src') === u.url && img.complete && img.naturalWidth > 0) finish(true);
        else img.src = u.url;
      });
    }

    metersPerPx() {
      return (156543.03392 * Math.cos(this.lat0 * RAD)) / Math.pow(2, this.z);
    }

    setLayer(name, features) {
      features = features || [];
      const key = JSON.stringify(features);
      const prev = this.layers[name];
      if (prev && prev.key === key) return;
      if (prev) {
        prev.nodes.forEach((n) => n.remove());
        prev.markers.forEach((m) => m.el.remove());
      }
      const layer = { key, features, nodes: [], markers: [] };
      const g = this._group(name);
      features.forEach((f) => {
        if (f.type === 'marker') {
          const [x, y] = this.project(f.at);
          const el = document.createElement('div');
          el.className = 'gm-marker ' + (f.cls || '');
          el.innerHTML = f.html || '';
          if (f.title) el.title = f.title;
          if (f.z) el.style.zIndex = f.z;
          this.markerBox.appendChild(el);
          layer.markers.push({ el, x, y });
        } else {
          const node = this._shape(f);
          if (node) {
            g.appendChild(node);
            layer.nodes.push(node);
          }
        }
      });
      this.layers[name] = layer;
      this._place(layer.markers);
    }

    setHeat(name, grid) {
      const previous = this.heats[name];
      if (!grid) {
        if (previous && previous.canvas) previous.canvas.remove();
        delete this.heats[name];
        return;
      }
      if (!validHeat(grid)) return;
      const opacity = clamp(Number(grid.opacity == null ? 0.86 : grid.opacity), 0, 1);
      const canvas = previous && previous.canvas ? previous.canvas : document.createElement('canvas');
      canvas.className = 'gm-heat';
      canvas.setAttribute('aria-hidden', 'true');
      const nw = this.project([Number(grid.west), Number(grid.north)]);
      const se = this.project([Number(grid.east), Number(grid.south)]);
      Object.assign(canvas.style, {
        position: 'absolute', pointerEvents: 'none', display: 'block',
        left: `${Math.min(nw[0], se[0])}px`,
        top: `${Math.min(nw[1], se[1])}px`,
        width: `${Math.abs(se[0] - nw[0])}px`,
        height: `${Math.abs(se[1] - nw[1])}px`,
        opacity: '1',
      });
      if (!canvas.parentNode) this.world.insertBefore(canvas, this.svg);
      if (paintHeat(canvas, grid.data, Number(grid.cols), Number(grid.rows), opacity, heatPalette(this.el))) {
        this.heats[name] = { ...grid, opacity, canvas };
      }
    }

    unproject(point) {
      const scale = TILE * Math.pow(2, this.z);
      const x = (Number(point[0]) + this.x0) / scale;
      const y = (Number(point[1]) + this.y0) / scale;
      const lon = x * 360 - 180;
      const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) / RAD;
      return [lon, lat];
    }

    _shape(f) {
      const ns = 'http://www.w3.org/2000/svg';
      const st = f.style || {};
      let node;
      if (f.type === 'circle') {
        const [x, y] = this.project(f.center);
        node = document.createElementNS(ns, 'circle');
        node.setAttribute('cx', x);
        node.setAttribute('cy', y);
        node.setAttribute('r', Math.max(1, f.radius / this.metersPerPx()));
      } else if (f.type === 'line' || f.type === 'polygon') {
        if (!f.points || f.points.length < 2) return null;
        node = document.createElementNS(ns, f.type === 'line' ? 'polyline' : 'polygon');
        node.setAttribute('points', f.points.map((p) => this.project(p).map((v) => v.toFixed(1)).join(',')).join(' '));
      } else {
        return null;
      }
      node.setAttribute('vector-effect', 'non-scaling-stroke');
      node.setAttribute('fill', f.type === 'line' ? 'none' : st.fill || 'none');
      if (st.fillOpacity != null) node.setAttribute('fill-opacity', st.fillOpacity);
      node.setAttribute('stroke', st.stroke || 'none');
      node.setAttribute('stroke-width', st.width || 2);
      if (st.strokeOpacity != null) node.setAttribute('stroke-opacity', st.strokeOpacity);
      if (st.opacity != null) node.setAttribute('opacity', st.opacity);
      if (st.dash) node.setAttribute('stroke-dasharray', st.dash);
      node.setAttribute('stroke-linecap', 'round');
      node.setAttribute('stroke-linejoin', 'round');
      if (st.cls) node.setAttribute('class', st.cls);
      return node;
    }

    _place(markers) {
      const { s, tx, ty } = this.view;
      markers.forEach((m) => {
        m.el.style.transform = `translate(${(tx + s * m.x).toFixed(1)}px, ${(ty + s * m.y).toFixed(1)}px)`;
      });
    }

    _apply() {
      const { s, tx, ty } = this.view;
      this.world.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`;
      Object.values(this.layers).forEach((l) => this._place(l.markers));
      this.el.style.setProperty('--gm-scale', s);
    }

    _limits() {
      const cw = this.el.clientWidth || 800;
      const ch = this.el.clientHeight || 600;
      return { min: Math.min(cw / this.W, ch / this.H) * 0.75, max: 4.5, cw, ch };
    }

    _tween(target, ms) {
      cancelAnimationFrame(this._raf);
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) ms = 0;
      const from = { ...this.view };
      const t0 = performance.now();
      const step = (now) => {
        const k = Math.min(1, (now - t0) / (ms || 1));
        const e = 1 - Math.pow(1 - k, 3);
        this.view = {
          s: from.s + (target.s - from.s) * e,
          tx: from.tx + (target.tx - from.tx) * e,
          ty: from.ty + (target.ty - from.ty) * e,
        };
        this._apply();
        if (k < 1) this._raf = requestAnimationFrame(step);
      };
      if (!ms) {
        this.view = target;
        this._apply();
      } else {
        this._raf = requestAnimationFrame(step);
      }
    }

    fit(points, pad, animate) {
      const pts = (points || []).filter(Boolean).map((p) => this.project(p));
      if (!pts.length) return;
      const { min, max, cw, ch } = this._limits();
      pad = pad == null ? 60 : pad;
      const padL = typeof pad === 'object' ? pad.left : pad;
      const padR = typeof pad === 'object' ? pad.right : pad;
      const padT = typeof pad === 'object' ? pad.top : pad;
      const padB = typeof pad === 'object' ? pad.bottom : pad;
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      const bw = Math.max(80, Math.max(...xs) - Math.min(...xs));
      const bh = Math.max(80, Math.max(...ys) - Math.min(...ys));
      const s = clamp(Math.min((cw - padL - padR) / bw, (ch - padT - padB) / bh), min, max);
      const cx = (Math.max(...xs) + Math.min(...xs)) / 2;
      const cy = (Math.max(...ys) + Math.min(...ys)) / 2;
      const tx = padL + (cw - padL - padR) / 2 - s * cx;
      const ty = padT + (ch - padT - padB) / 2 - s * cy;
      this._tween({ s, tx, ty }, animate === false ? 0 : 650);
    }

    zoomBy(factor, mx, my) {
      const { min, max, cw, ch } = this._limits();
      mx = mx == null ? cw / 2 : mx;
      my = my == null ? ch / 2 : my;
      const s = clamp(this.view.s * factor, min, max);
      const k = s / this.view.s;
      this._tween({ s, tx: mx - (mx - this.view.tx) * k, ty: my - (my - this.view.ty) * k }, 220);
    }

    panBy(dx, dy) {
      this._tween({ s: this.view.s, tx: this.view.tx + Number(dx || 0), ty: this.view.ty + Number(dy || 0) }, 180);
      if (this.onUserMove) this.onUserMove();
    }

    _bind() {
      const el = this.el;
      el.addEventListener('wheel', (e) => {
        e.preventDefault();
        const r = el.getBoundingClientRect();
        this.zoomBy(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.clientX - r.left, e.clientY - r.top);
      }, { passive: false });
      let drag = null;
      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target.closest('button, a, input, .gm-nodrag')) return;
        drag = { x: e.clientX, y: e.clientY, tx: this.view.tx, ty: this.view.ty, id: e.pointerId, moved: false };
        el.setPointerCapture(e.pointerId);
        el.classList.add('gm-dragging');
        cancelAnimationFrame(this._raf);
      });
      el.addEventListener('pointermove', (e) => {
        if (!drag || drag.id !== e.pointerId) return;
        if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 5) drag.moved = true;
        this.view = { s: this.view.s, tx: drag.tx + e.clientX - drag.x, ty: drag.ty + e.clientY - drag.y };
        this._apply();
      });
      const end = (e) => {
        if (drag && drag.id === e.pointerId) {
          const click = !drag.moved && e.type === 'pointerup';
          const point = click ? this.unproject([(e.clientX - el.getBoundingClientRect().left - this.view.tx) / this.view.s,
            (e.clientY - el.getBoundingClientRect().top - this.view.ty) / this.view.s]) : null;
          drag = null;
          el.classList.remove('gm-dragging');
          if (this.onUserMove) this.onUserMove();
          if (point && this.onClick) this.onClick(point);
        }
      };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      el.addEventListener('dblclick', (e) => {
        const r = el.getBoundingClientRect();
        this.zoomBy(1.6, e.clientX - r.left, e.clientY - r.top);
      });
    }

    _onResize() {
      const w = this.el.clientWidth;
      const h = this.el.clientHeight;
      const [pw, ph] = this._lastSize;
      this._lastSize = [w, h];
      if (!pw || !ph) return;
      this.view = { s: this.view.s, tx: this.view.tx + (w - pw) / 2, ty: this.view.ty + (h - ph) / 2 };
      this._apply();
    }
  }

  /* ── 高德 JS API 渲染器 ─────────────────────────────────── */
  class AmapRenderer {
    constructor(el, AMap, opts) {
      this.kind = 'amap';
      this.el = el;
      this.AMap = AMap;
      this.opts = opts || {};
      this.order = this.opts.order || [];
      el.classList.add('gm', 'gm-amap');
      const inner = document.createElement('div');
      inner.className = 'gm-amap-host';
      el.innerHTML = '';
      el.appendChild(inner);
      this.markerBox = el;
      this.map = new AMap.Map(inner, {
        zoom: 15,
        center: toLL(this.opts.center || '116.4704,39.9952'),
        viewMode: '2D',
        mapStyle: this.opts.mapStyle || 'amap://styles/darkblue',
        showIndoorMap: false,
        resizeEnable: true,
      });
      this.layers = {};
      this.heats = {};
      this.map.on('click', (event) => {
        if (event.lnglat && this.onClick) this.onClick([event.lnglat.getLng(), event.lnglat.getLat()]);
      });
    }

    _z(name) {
      const i = this.order.indexOf(name);
      return 10 + (i < 0 ? 0 : i) * 2;
    }

    setLayer(name, features) {
      features = features || [];
      const key = JSON.stringify(features);
      const prev = this.layers[name];
      if (prev && prev.key === key) return;
      if (prev && prev.overlays.length) this.map.remove(prev.overlays);
      const A = this.AMap;
      const overlays = [];
      features.forEach((f) => {
        const st = f.style || {};
        const fillVal = st.fill && st.fill.startsWith('#') ? st.fill : (st.fill ? (st.stroke || '#ff4d5e') : '#ff4d5e');
        const fillOp = st.fill
          ? (st.fill.startsWith('#') ? (st.fillOpacity == null ? 0.2 : st.fillOpacity) : 0.22)
          : 0;
        const common = {
          strokeColor: st.stroke || '#3d8bff',
          strokeWeight: st.width || 2,
          strokeOpacity: st.strokeOpacity == null ? (st.opacity == null ? 1 : st.opacity) : st.strokeOpacity,
          fillColor: fillVal,
          fillOpacity: fillOp,
          strokeStyle: st.dash ? 'dashed' : 'solid',
          strokeDasharray: st.dash ? String(st.dash).split(/[ ,]+/).map(Number) : undefined,
          zIndex: this._z(name),
          bubble: true,
        };
        let o = null;
        if (f.type === 'circle') {
          o = new A.Circle({ ...common, center: toLL(f.center), radius: f.radius });
        } else if (f.type === 'line' && f.points && f.points.length > 1) {
          o = new A.Polyline({ ...common, path: f.points.map(toLL), lineJoin: 'round', lineCap: 'round',
            showDir: !!st.dir, isOutline: !!st.outline, outlineColor: '#06101f', borderWeight: st.outline ? 2 : 0 });
        } else if (f.type === 'polygon' && f.points && f.points.length > 2) {
          o = new A.Polygon({ ...common, path: f.points.map(toLL) });
        } else if (f.type === 'marker') {
          o = new A.Marker({
            position: toLL(f.at),
            content: `<div class="gm-marker gm-amap-marker ${f.cls || ''}">${f.html || ''}</div>`,
            bubble: true, anchor: 'center',
            offset: new A.Pixel(0, 0),
            zIndex: 200 + (f.z || 0) + this._z(name),
            title: f.title || '',
          });
        }
        if (o) overlays.push(o);
      });
      if (overlays.length) this.map.add(overlays);
      this.layers[name] = { key, features, overlays };
    }

    setHeat(name, grid) {
      const previous = this.heats[name];
      if (!grid) {
        if (previous) this.map.remove(previous.layer);
        delete this.heats[name];
        return;
      }
      if (!validHeat(grid)) return;
      const opacity = clamp(Number(grid.opacity == null ? 0.86 : grid.opacity), 0, 1);
      const canvas = previous ? previous.canvas : document.createElement('canvas');
      if (!paintHeat(canvas, grid.data, Number(grid.cols), Number(grid.rows), opacity, heatPalette(this.el))) return;
      const bounds = new this.AMap.Bounds([Number(grid.west), Number(grid.south)], [Number(grid.east), Number(grid.north)]);
      let layer = previous && previous.layer;
      if (!layer) {
        layer = new this.AMap.CanvasLayer({ canvas, bounds, zooms: [3, 20], opacity: 1, zIndex: 6 });
        this.map.add(layer);
      } else {
        if (typeof layer.setCanvas === 'function') layer.setCanvas(canvas);
        if (typeof layer.setBounds === 'function') layer.setBounds(bounds);
        if (typeof layer.reFresh === 'function') layer.reFresh();
        else if (typeof this.map.render === 'function') this.map.render();
      }
      this.heats[name] = { ...grid, opacity, canvas, layer };
    }

    fit(points, pad) {
      const pts = (points || []).filter(Boolean).map(toLL);
      if (!pts.length) return;
      const lons = pts.map((p) => p[0]);
      const lats = pts.map((p) => p[1]);
      const p = typeof pad === 'object' ? pad : { top: pad || 60, right: pad || 60, bottom: pad || 60, left: pad || 60 };
      const bounds = new this.AMap.Bounds([Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]);
      // 换城市时直接跳转：跨城飞行动画会一路加载途中瓦片，画面长时间空白。
      const now = this.map.getCenter();
      const far = !now || Math.abs(now.getLng() - (Math.min(...lons) + Math.max(...lons)) / 2) > 0.3
        || Math.abs(now.getLat() - (Math.min(...lats) + Math.max(...lats)) / 2) > 0.3;
      this.map.setBounds(bounds, far, [p.top, p.bottom, p.left, p.right]);
    }

    zoomBy(factor) {
      this.map.setZoom(this.map.getZoom() + (factor > 1 ? 1 : -1));
    }

    panBy(dx, dy) {
      this.map.panBy(Number(dx || 0), Number(dy || 0));
      if (this.onUserMove) this.onUserMove();
    }
  }

  /* ── 加载 ──────────────────────────────────────────────── */
  const SDK_HOST = /https?:\/\/(?:[\w-]+\.)*(?:amap\.com|autonavi\.com)\//i;
  // Key 无效、域名不在白名单、配额用完等：SDK 往往只打印 console.error（FlyDataAuthTask error: XXX），
  // 地图照样触发 complete，但瓦片出不来 → 必须单独识别，否则指挥台是一片空白
  const SDK_AUTH = /\b(?:INVALID_USER_KEY|INVALID_USER_SCODE|INVALID_USER_DOMAIN|USERKEY_PLAT_NOMATCH|INVALID_USER_SIGNATURE|INVALID_USER_IP|INSUFFICIENT_PRIVILEGES|DAILY_QUERY_OVER_LIMIT|USER_DAILY_QUERY_OVER_LIMIT|ACCESS_TOO_FREQUENT|SERVICE_NOT_AVAILABLE)\b/i;
  const AUTH_FLAG = 'guitu.amapAuthFailed';   // 本标签页内记住：JS API 鉴权失败过，自动模式下直接用录制底图 / 静态图
  const authFailed = () => { try { return sessionStorage.getItem(AUTH_FLAG) === '1'; } catch (_) { return false; } };
  const sdkFailures = new Set();
  let sdkHandlersInstalled = false;

  function observeSdkFailures() {
    if (sdkHandlersInstalled) return;
    sdkHandlersInstalled = true;
    const onError = (event) => {
      const error = event.error || event.reason;
      const message = error && error.message || event.message || String(error || '');
      const source = [event.filename, error && error.stack, event.target && event.target.src].join(' ');
      if (!SDK_HOST.test(source) && !SDK_AUTH.test(message)) return;
      event.preventDefault();
      sdkFailures.forEach((fail) => fail(new Error('AMap SDK 加载失败')));
    };
    window.addEventListener('error', onError, true);
    window.addEventListener('unhandledrejection', onError);
    const rawError = console.error.bind(console);
    console.error = (...args) => {
      const text = args.map((a) => (a && a.message) || String(a)).join(' ');
      if (SDK_AUTH.test(text)) {
        const first = !authFailed();
        try { sessionStorage.setItem(AUTH_FLAG, '1'); } catch (_) { /* 隐私模式 */ }
        sdkFailures.forEach((fail) => fail(new Error('AMap 鉴权失败')));          // 还在创建：直接降级
        if (first) window.dispatchEvent(new CustomEvent('guitu:amap-auth-failed', { detail: text }));  // 已创建：通知页面切换
      }
      rawError(...args);
    };
  }

  function loadAmap(config, signal) {
    if (window.AMap && window.AMap.Map) return Promise.resolve(window.AMap);
    return new Promise((resolve, reject) => {
      if (config.serviceHost) {
        window._AMapSecurityConfig = { serviceHost: new URL(config.serviceHost, location.origin).href };
      }
      const script = document.createElement('script');
      script.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(config.jsKey)}`;
      script.async = true;
      const cancel = () => finish(new Error('AMap SDK 加载已取消'));
      function finish(error) {
        signal.removeEventListener('abort', cancel);
        script.onload = script.onerror = null;
        if (error) {
          script.remove();
          reject(error);
        } else {
          resolve(window.AMap);
        }
      }
      signal.addEventListener('abort', cancel, { once: true });
      script.onload = () => finish(window.AMap && window.AMap.Map ? null : new Error('AMap SDK 未初始化'));
      script.onerror = () => finish(new Error('AMap SDK 脚本加载失败'));
      document.head.appendChild(script);
    });
  }

  async function createAmap(el, opts) {
    observeSdkFailures();
    const controller = new AbortController();
    let renderer;
    let onComplete;
    let onMapError;
    let rejectReady;
    let timer;
    try {
      const ready = new Promise((resolve, reject) => {
        rejectReady = reject;
        sdkFailures.add(reject);
        timer = setTimeout(() => reject(new Error('AMap 底图加载超时')), opts.sdkTimeout || 6500);
        loadAmap(opts.config, controller.signal).then((AMap) => {
          if (controller.signal.aborted) return;
          renderer = new AmapRenderer(el, AMap, opts);
          onComplete = () => resolve(renderer);
          onMapError = () => reject(new Error('AMap 底图加载失败'));
          renderer.map.on('complete', onComplete);
          renderer.map.on('error', onMapError);
        }).catch(reject);
      });
      return await ready;
    } catch (error) {
      try { if (renderer) renderer.map.destroy(); } catch (_) { /* SDK 可能只完成了部分初始化 */ }
      el.classList.remove('gm-amap');
      el.replaceChildren();
      throw error;
    } finally {
      clearTimeout(timer);
      sdkFailures.delete(rejectReady);
      controller.abort();
      try {
        if (onComplete) renderer.map.off('complete', onComplete);
        if (onMapError) renderer.map.off('error', onMapError);
      } catch (_) { /* 地图可能已销毁 */ }
    }
  }

  async function create(el, opts = {}) {
    const want = opts.prefer || 'auto';
    const offline = opts.config && opts.config.mode === 'mock' && opts.basemap;
    // 自动模式下，本标签页 JS API 鉴权失败过就不再尝试；用户手动选 JS API 时照常再试一次
    const useJs = want === 'amap' || (want === 'auto' && !offline && !authFailed());
    let fallback = want === 'auto' && !offline && authFailed() && !!(opts.config && opts.config.jsKey);
    if (useJs && opts.config && opts.config.jsKey) {
      try {
        return await createAmap(el, opts);
      } catch (_) {
        fallback = true;
      }
    }
    const basemap = typeof opts.basemap === 'function' ? await opts.basemap() : opts.basemap;
    const r = new StaticRenderer(el, opts);
    const grid = { center: opts.center || '116.4704,39.9952', zoom: 15, size: [1024, 1024] };
    const [hasBase, hasUnderlay] = await Promise.all([
      r.setBasemap(basemap || grid),
      r.setUnderlay(basemap && basemap.underlay),
    ]);
    r.basemapSource = hasBase ? (basemap.source || 'static') : hasUnderlay ? 'snapshot' : '';
    r.sdkFallback = fallback;
    return r;
  }

  window.GuituMap = { create, StaticRenderer, AmapRenderer, mercX, mercY };
})();

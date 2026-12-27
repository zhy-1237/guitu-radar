// 合成界面样例，仅供本地联调与测试使用，不表示真实案例或模型效果。
const CITIES = [
  { id: 'bj-sample', city: '北京', title: '城区步行 · 开发样例', center: [116.4704, 39.9952], address: '北京 · 样例街区' },
  { id: 'sh-sample', city: '上海', title: '公园边缘 · 开发样例', center: [121.4737, 31.2304], address: '上海 · 样例街区' },
  { id: 'cd-sample', city: '成都', title: '社区道路 · 开发样例', center: [104.0665, 30.5723], address: '成都 · 样例街区' },
  { id: 'gz-sample', city: '广州', title: '商业街区 · 开发样例', center: [113.2644, 23.1291], address: '广州 · 样例街区' },
];

const directions = [
  { label: '东南', deg: 135, probability: 0.34, walkMin: 7, distance: 370 },
  { label: '东', deg: 90, probability: 0.19, walkMin: 12, distance: 620 },
  { label: '南', deg: 180, probability: 0.13, walkMin: 9, distance: 520 },
  { label: '东北', deg: 45, probability: 0.10, walkMin: 16, distance: 850 },
  { label: '西南', deg: 225, probability: 0.08, walkMin: 18, distance: 930 },
  { label: '北', deg: 0, probability: 0.045, walkMin: 22, distance: 1150 },
  { label: '西', deg: 270, probability: 0.035, walkMin: 25, distance: 1320 },
  { label: '西北', deg: 315, probability: 0.02, walkMin: 29, distance: 1490 },
];
const FRAME_MINUTES = [5, 15, 30, 45, 60, 90, 120, 180];
const RAD = Math.PI / 180;

function pointAt(center, eastM, northM) {
  const [lon, lat] = center;
  return [lon + eastM / (111320 * Math.cos(lat * RAD)), lat + northM / 111320];
}

function makeHeatFrame(city, minute, cols, rows) {
  const bytes = new Uint8Array(cols * rows);
  const spread = 240 + Math.sqrt(minute) * 58;
  const drift = Math.min(minute * 2.7, 460);
  let max = 0;
  const raw = new Float64Array(cols * rows);
  for (let row = 0; row < rows; row += 1) {
    const north = 1700 - (row / (rows - 1)) * 3400;
    for (let col = 0; col < cols; col += 1) {
      const east = -1700 + (col / (cols - 1)) * 3400;
      const x = east - drift * 0.55;
      const y = north - drift * 0.7;
      const primary = Math.exp(-((x + 270) ** 2 / (2 * spread ** 2) + (y + 210) ** 2 / (2 * (spread * 0.78) ** 2)));
      const corridor = Math.exp(-((north - east * 0.48 - 120) ** 2) / (2 * (spread * 0.55) ** 2)) * Math.exp(-(east ** 2 + north ** 2) / (2 * (spread * 2.7) ** 2)) * 0.45;
      const anchor = Math.exp(-((east - 750) ** 2 + (north + 540) ** 2) / (2 * (spread * 0.9) ** 2)) * 0.32;
      const value = primary + corridor + anchor;
      raw[row * cols + col] = value;
      if (value > max) max = value;
    }
  }
  for (let i = 0; i < raw.length; i += 1) bytes[i] = Math.round((raw[i] / max) * 255);
  return Buffer.from(bytes).toString('base64');
}

function sectorPolygon(center, direction, radius = 1680) {
  const middle = direction.deg * RAD;
  const spread = Math.PI / 8;
  const points = [center, pointAt(center, Math.sin(middle - spread) * radius, Math.cos(middle - spread) * radius)];
  for (let step = 1; step <= 8; step += 1) {
    const angle = middle - spread + (spread * 2 * step) / 8;
    points.push(pointAt(center, Math.sin(angle) * radius, Math.cos(angle) * radius));
  }
  return points;
}

function makeResult(city) {
  const cols = 40;
  const rows = 40;
  const grid = {
    west: city.center[0] - 0.018,
    south: city.center[1] - 0.015,
    east: city.center[0] + 0.018,
    north: city.center[1] + 0.015,
    cols, rows, cellM: 84,
    frames: FRAME_MINUTES.map((t) => ({ t, data: makeHeatFrame(city, t, cols, rows) })),
  };
  const segments = directions.map((direction, index) => ({
    id: `${city.id}-${index + 1}`,
    rank: index + 1,
    name: `${direction.label}侧步行走廊`,
    direction: direction.label,
    ringLabel: `第 ${index + 1} 优先区`,
    polygon: sectorPolygon(city.center, direction),
    poa: direction.probability,
    poaInitial: direction.probability,
    areaKm2: 0.42 + index * 0.07,
    density: direction.probability / (0.42 + index * 0.07),
    walkMin: direction.walkMin,
    sweepMin: Math.round(18 + index * 4),
    reasons: [
      index === 0 ? '与记录朝向相符' : '距离与时间可达性',
      index < 3 ? '步行走廊与生活设施' : '周边空间线索较少',
    ],
    status: 'todo',
    pod: 0,
  }));
  const pois = [
    { name: '社区公园（样例）', type: 'park', category: '公园', location: pointAt(city.center, -280, -190), distanceM: 340, weight: 0.7 },
    { name: '公交站点（样例）', type: 'transit', category: '公交站', location: pointAt(city.center, 680, -240), distanceM: 710, weight: 0.5 },
    { name: '便民商店（样例）', type: 'shop', category: '商店', location: pointAt(city.center, 270, 540), distanceM: 620, weight: 0.4 },
    { name: '街心绿地（样例）', type: 'park', category: '绿地', location: pointAt(city.center, -840, 520), distanceM: 990, weight: 0.35 },
    { name: '社区服务点（样例）', type: 'service', category: '服务点', location: pointAt(city.center, 1040, 610), distanceM: 1210, weight: 0.25 },
  ];
  const anchors = [
    { name: '熟悉公园（样例）', location: pointAt(city.center, -280, -190) },
    { name: '常用公交站（样例）', location: pointAt(city.center, 680, -240) },
  ];
  const curve = [
    { min: 0, model: 0, ring: 0 }, { min: 20, model: 0.23, ring: 0.15 },
    { min: 40, model: 0.46, ring: 0.32 }, { min: 60, model: 0.63, ring: 0.47 },
    { min: 90, model: 0.79, ring: 0.64 }, { min: 120, model: 0.88, ring: 0.76 },
  ];
  return {
    sceneId: `fixture-${city.id}`,
    mode: 'recorded',
    generatedAt: '2026-12-26T09:00:00Z',
    title: `${city.city} · 开发合成样例`,
    city: city.city,
    address: city.address,
    input: {
      lastSeen: city.center.join(','), lastSeenName: `${city.city} · 最后出现点`, home: pointAt(city.center, -420, -300).join(','),
      radius: 800, elapsedMin: 30, headingDeg: 135, hour: 18.05,
      weather: { text: '案例天气', temperature: 18, source: 'scene' }, anchors, searchers: 3,
    },
    wri: null,
    grid,
    segments,
    plan: {
      searchers: 3,
      coveredPoa: segments.reduce((sum, segment) => sum + segment.poa, 0),
      assign: [{ searcher: 1, segmentIds: segments.slice(0, 3).map((segment) => segment.id), totalMin: 63 }, { searcher: 2, segmentIds: segments.slice(3, 6).map((segment) => segment.id), totalMin: 77 }, { searcher: 3, segmentIds: segments.slice(6).map((segment) => segment.id), totalMin: 58 }],
      curve,
      summary: '开发合成样例：用于联调界面与交互，不代表真实走失案例或搜索效果。',
    },
    pois,
    hazards: [{ name: '主干道（样例）', kind: 'road', location: pointAt(city.center, 240, 360), distanceM: 430, advice: '出队前确认道路两侧分工。' }],
    routes: [{ to: anchors[0].name, kind: 'anchor', points: [city.center, anchors[0].location], distanceM: 340, durationMin: 6 }, { to: '家（样例）', kind: 'home', points: [city.center, pointAt(city.center, -420, -300)], distanceM: 510, durationMin: 9 }],
    pipeline: [
      { id: 'person', title: '读取失联条件', provider: 'local', api: 'scene.input', params: { elapsedMin: 30, headingDeg: 135 }, source: '录制场景', ok: true, ms: 1, detail: '形成时间与方向先验。', fallback: '', contributes: '确定搜索起点与推演时间。' },
      { id: 'weather', title: '天气与步行条件', provider: 'web', api: 'weather.current', params: { city: city.city }, source: '录制回放', ok: true, ms: 12, detail: '使用场景内的天气记录。', fallback: '', contributes: '调整可达性与步行速度。' },
      { id: 'poi', title: '读取周边兴趣点', provider: 'amap', api: 'place.around', params: { radius: 1600, types: ['公园', '公交站', '商店'] }, source: '录制回放', ok: true, ms: 24, detail: '用于锚点与生活设施吸引项。', fallback: '', contributes: '改变周边区域的相对概率。' },
      { id: 'walk', title: '步行走廊分析', provider: 'amap', api: 'direction.walking', params: { candidates: 3 }, source: '录制回放', ok: true, ms: 31, detail: '构造到锚点与回家的候选走廊。', fallback: '', contributes: '把部分概率沿可走通路分布。' },
      { id: 'spm', title: '搜索概率与资源编排', provider: 'local', api: 'SPM-1.0', params: { grid: `${cols}×${rows}`, searchers: 3 }, source: '本地计算', ok: true, ms: 8, detail: '输出网格、分区与模型预期曲线。', fallback: '', contributes: '生成优先搜索顺序与分工。' },
    ],
    model: {
      name: 'SPM-1.0',
      params: [
        { key: 'distance', label: '距离先验', value: '城市样本分位拟合', basis: '文献', note: '径向距离分布按面积密度铺到网格。' },
        { key: 'direction', label: '方向保持', value: 'κ₀=3.0，T=45 分钟', basis: '设计假设', note: '朝向影响随失联时长衰减。' },
        { key: 'anchor', label: '锚点与兴趣点', value: '有界乘性调制', basis: '设计假设', note: '锚点、生活设施与走廊影响均设上限。' },
        { key: 'update', label: '搜索后更新', value: '贝叶斯未检出更新', basis: '搜索理论', note: '按检出率降低已搜区后，从初始网格重算。' },
      ],
      limits: ['本文件为合成界面样例，不表示真实场景数据。', '搜索概率是行动排序参考，不是位置保证。', '模型预期曲线尚未通过真实搜寻效果验证。'],
    },
    notices: ['开发合成样例，仅供界面联调，不代表真实案例或模型效果。'],
  };
}

const presets = CITIES.map((city) => ({ id: city.id, city: city.city, title: city.title, story: '开发合成样例', lastSeen: city.center.join(','), home: pointAt(city.center, -420, -300).join(','), recordedAt: '开发样例', fixture: true }));

module.exports = {
  presets,
  budget: { runsUsed: 0, runsLimit: 4, runsRemaining: 4 },
  live: false,
  resultFor(id) {
    const city = CITIES.find((item) => item.id === id) || CITIES[0];
    return makeResult(city);
  },
  update(result, body) {
    const next = JSON.parse(JSON.stringify(result));
    if (body.elapsedMin != null) next.input.elapsedMin = Number(body.elapsedMin);
    if (body.headingDeg !== undefined) next.input.headingDeg = body.headingDeg;
    const searched = Array.isArray(body.searched) ? body.searched : [];
    const podById = new Map(searched.map((row) => [row.id, Number(row.pod)]));
    const totalFound = next.segments.reduce((sum, segment) => sum + Number(segment.poaInitial) * (podById.get(segment.id) || 0), 0);
    next.segments.forEach((segment) => {
      const pod = podById.get(segment.id) || 0;
      segment.pod = pod;
      segment.status = pod > 0 ? 'searched' : 'todo';
      segment.poa = Number((Number(segment.poaInitial) * (1 - pod) / Math.max(0.0001, 1 - totalFound)).toFixed(5));
    });
    next.segments.sort((a, b) => b.poa - a.poa).forEach((segment, index) => { segment.rank = index + 1; });
    next.plan.coveredPoa = next.segments.reduce((sum, segment) => sum + segment.poa, 0);
    next.grid.frames = next.grid.frames.map((frame) => {
      const values = Uint8Array.from(Buffer.from(frame.data, 'base64'));
      if (!searched.length) return frame;
      const before = next.grid.frames.find((item) => item.t === frame.t);
      const original = Uint8Array.from(Buffer.from(before.data, 'base64'));
      const changed = new Uint8Array(original.length);
      const latSpan = next.grid.north - next.grid.south;
      const lonSpan = next.grid.east - next.grid.west;
      const searchedDirections = searched.map((item) => {
        const segment = result.segments.find((row) => row.id === item.id);
        const index = segment ? Math.max(0, Number(segment.rank) - 1) : -1;
        const entry = directions[index];
        return entry ? { center: entry.deg, pod: Number(item.pod) } : null;
      }).filter(Boolean);
      for (let row = 0; row < next.grid.rows; row += 1) {
        const lat = next.grid.north - (row / (next.grid.rows - 1)) * latSpan;
        for (let col = 0; col < next.grid.cols; col += 1) {
          const lon = next.grid.west + (col / (next.grid.cols - 1)) * lonSpan;
          const east = (lon - next.input.lastSeen.split(',').map(Number)[0]) * 111320 * Math.cos(lat * RAD);
          const north = (lat - next.input.lastSeen.split(',').map(Number)[1]) * 111320;
          const angle = (Math.atan2(east, north) / RAD + 360) % 360;
          let factor = 1;
          searchedDirections.forEach((item) => {
            const diff = Math.abs(((angle - item.center + 540) % 360) - 180);
            if (diff <= 22.5) factor *= 1 - item.pod;
          });
          const index = row * next.grid.cols + col;
          changed[index] = Math.round(original[index] * factor);
        }
      }
      const maxValue = Math.max(1, ...changed);
      for (let i = 0; i < changed.length; i += 1) changed[i] = Math.round((changed[i] / maxValue) * 255);
      return { ...frame, data: Buffer.from(changed).toString('base64') };
    });
    next.pipeline[next.pipeline.length - 1].params.searchedCount = searched.length;
    next.notices = ['开发合成样例，仅供界面联调，不代表真实案例或模型效果。'];
    return next;
  },
};

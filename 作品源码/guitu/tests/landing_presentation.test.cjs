// node --test tests/landing_presentation.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const html = read('web/landing.html');
const js = read('web/landing.js');
const css = read('web/landing.css');
// 录屏脚本在源码包之外；评委单独解压作品包时没有它，相关检查跳过。
const docsDir = path.join(__dirname, '..', '..', 'docs');
const recordingName = fs.existsSync(docsDir)
  && fs.readdirSync(docsDir).find((name) => name.endsWith('.md') && name.includes('录屏脚本'));
const recording = recordingName ? fs.readFileSync(path.join(docsDir, recordingName), 'utf8') : null;

test('首屏有单一叙事主线，回放边界明确，保留功能入口', () => {
  const visible = html.replace(/<!--[\s\S]*?-->/g, '');
  assert.match(visible, /<button [^>]*id="replay"[^>]*>[^]*?看 <span data-demo-duration>43 秒<\/span>故事<\/button>/);
  assert.match(visible, /href="\/guard">进入守护指挥台<\/a>/);
  assert.match(html, /固定场景回放 · 非实时老人轨迹/);
  assert.match(html, /角色与派单为仿真/);
  assert.doesNotMatch(html, /<ul class="hero-tech"/);
  assert.doesNotMatch(html, /<div class="stats" id="stats"/);
  for (const route of ['/guard', '/elder', '/card']) assert.ok(html.includes(`href="${route}"`), `入口 ${route} 仍可发现`);
});

test('故事数字、天气与录制日期由同一剧本派生，WRI阶段显示当前分值', () => {
  assert.match(js, /const TOTAL = 43/);
  assert.match(js, /querySelectorAll\('\[data-demo-duration\]'\)/);
  assert.match(js, /querySelectorAll\('\[data-recorded-at\]'\)/);
  assert.match(js, /D\.radius/);
  assert.match(js, /D\.scoreA/);
  assert.match(js, /step-summary-3/);
  assert.match(js, /step-summary-5/);
  assert.match(js, /const stageScore = t >= T\.esc \? `\$\{w\.score\} 分·已升级疑似走失`/);
  const step06Start = js.indexOf('} else if (D && D.valid && p === 5) {');
  const step06End = js.indexOf('\n    } else {', step06Start);
  const step06 = js.slice(step06Start, step06End);
  assert.match(step06, /const w = wriAt\(t\)/);
  assert.match(step06, /\$\{w\.score\}/);
  assert.doesNotMatch(step06, /D\.scoreE/);
  assert.doesNotMatch(html, /8 个因子打分 46|吻合 93%，WRI 62/);
});

test('左侧讲解持续保留并与八段时间轴同步；章节数值只引用当前演示剧本', () => {
  assert.match(html, /<section class=\"hero\" id=\"hero\"[\s\S]*?id=\"hero-copy\"/);
  assert.match(html, /id=\"hero-kicker\"[\s\S]*?id=\"hero-title\"[\s\S]*?id=\"hero-highlight\"[\s\S]*?id=\"hero-lead\"/);
  assert.match(js, /const heroChapters = \[[\s\S]*?\n  \];/);
  assert.equal((js.match(/\{ title: '/g) || []).length, 6, '六个中间章与独立的开场、收尾组成八段');
  assert.match(js, /function updateHero\(p, t\)/);
  assert.match(js, /updateHero\(p, t\);/);
  assert.doesNotMatch(js + css, /story-started|cinematic/);
  assert.match(js, /D\.radius/);
  assert.match(js, /D\.match/);
  assert.match(js, /预计步行 10 分钟内可达/);
  assert.match(js, /t >= T\.home \? '08 · 安全到家/);
  assert.match(js, /const returning = p === 7 && t < T\.home/);
  assert.match(css, /hero \.lead \{ min-height: 3\.4em/);
  assert.match(css, /story-end \{/);
  assert.match(html, /id=\"end-replay\"[\s\S]*?href=\"\/guard\"/);
});

test('家属接回 CTA 随演示状态互斥；流程按钮仅推进固定回放', () => {
  const times = { found: 35, taxiCall: 36.7, depart: 38.7, home: 42.2 };
  const source = js.match(/function recoveryStageAt\(t\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(source, 'recovery state function exists');
  const recoveryStageAt = vm.runInNewContext(`(${source})`, { T: times });
  const taxiLabelSource = js.match(/function taxiLabelAt\(stage\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(taxiLabelSource, 'taxi marker copy follows the recovery state');
  const taxiLabelAt = vm.runInNewContext(`(${taxiLabelSource})`);
  assert.equal(taxiLabelAt('pending'), '打车链接已生成 <small>等待家属确认（演示）</small>');
  assert.equal(taxiLabelAt('ride'), '家属接回途中 <small>已确认（演示）</small>');
  assert.equal(taxiLabelAt('home'), '');
  assert.equal(recoveryStageAt(times.found - 0.001), 'searching');
  assert.equal(recoveryStageAt(times.found), 'offer');
  assert.equal(recoveryStageAt(times.taxiCall - 0.001), 'offer');
  assert.equal(recoveryStageAt(times.taxiCall), 'pending');
  assert.equal(recoveryStageAt(times.depart - 0.001), 'pending');
  assert.equal(recoveryStageAt(times.depart), 'ride');
  assert.equal(recoveryStageAt(times.home - 0.001), 'ride');
  assert.equal(recoveryStageAt(times.home), 'home');
  assert.match(js, /show\(dom\.cpTaxi, 'ctaxi', recoveryStage === 'offer'\)/);
  assert.match(js, /已确认接回 · 途中（演示）/);
  assert.match(js, /W\.tTaxi\.set\(taxiLabelAt\(recoveryStage\)\)/);
  assert.match(js, /const taxiStageVisible = recoveryStage === 'pending' \|\| recoveryStage === 'ride'/);
  assert.match(js, /if \(recoveryStageAt\(S\.t\) === 'offer'\) jump\(T\.taxiCall - 0\.5\)/);
  assert.match(html, /仅推进固定剧本回放，不会发起真实叫车或派单/);
  assert.match(html, /id="cp-card" role="status"/);
});

test('播放、暂停、键盘与减少动态偏好有明确状态；结尾定格而非循环', () => {
  assert.match(js, /else if \(S\.reduced\) S\.t = 0/);
  assert.match(js, /\!\(params\.get\('pause'\) === '1' \|\| S\.reduced\)/);
  assert.match(js, /if \(S\.ended\) replay\(false\); else setPlaying\(!S\.playing\);/);
  assert.match(js, /if \(S\.hold >= HOLD_END\) \{ S\.hold = 0; S\.ended = true; setPlaying\(false\); \}/);
  assert.match(js, /if \(e\.code === 'Space'\)/);
  assert.match(js, /e\.key === 'ArrowRight' \|\| e\.key === 'ArrowLeft'/);
  assert.match(js, /if \(dom\.endReplay\) dom\.endReplay\.addEventListener/);
  assert.doesNotMatch(js, /if \(S\.hold >= HOLD_END\) \{ S\.t = 0/);
  assert.match(html, /id="story-end"[\s\S]*?id="end-replay"/);
  assert.match(html, /role="progressbar"[\s\S]*?aria-valuenow="0"/);
});

test('移动端限制3D像素密度；人物近景避免正面程序感；录屏说明与实现一致', () => {
  assert.match(js, /S\.mobile \? 1 : 2/);
  assert.match(js, /\[10\.0, \{ focus: \[pEl\], phi: 0\.88, theta: 0\.36, pad: 4\.5, minR: 42/);
  assert.match(css, /grid-area: scene;[^}]*height: clamp\(210px, 60vw, 320px\)/);
  assert.match(css, /grid-area: captions/);
  assert.match(css, /\.step-list \{ display: flex; overflow-x: auto/);
  assert.match(css, /\[hidden\] \{ display: none !important;/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  if (recording) assert.match(recording, /MCP 4\/7、Web 3\/8、猎鹰子接口 3\/11/);
});

test('手机按标题、独立画面、紧贴字幕、横向故事步进排列', () => {
  assert.match(css, /grid-template: "top" auto "hero" auto "scene" auto "captions" auto "side" auto/);
  assert.match(css, /\.topbar \{ grid-area: top/);
  assert.match(css, /\.hero, \.side, \.viewport, \.subs \{/);
  assert.match(css, /\.viewport \{ position: relative; grid-area: scene;[^}]*height: clamp\(210px, 60vw, 320px\)/);
  assert.match(css, /\.subs \{ position: static; grid-area: captions/);
  assert.match(css, /\.step-list \{ display: flex; overflow-x: auto/);
  assert.match(js, /if \(S\.mobile && 'IntersectionObserver' in window\)/);
  assert.doesNotMatch(html, /兼容录屏脚本与评审断言/);
});

test('移动端勾选目标不少于44px，搜寻证据单列排版', () => {
  assert.match(css, /\.check input \{ width: 44px; height: 44px/);
  assert.match(css, /\.search-comparison \{ grid-template-columns: 1fr/);
});

test('搜寻图按返回边界、路线和0..1概率绘制；时间与搜空都请求重算并可撤销', () => {
  assert.match(js, /\/api\/lab\/update/);
  assert.match(js, /JSON\.stringify\(\{ sceneId, elapsedMin, searched \}\)/);
  assert.match(js, /dom\.elapsed\.addEventListener\('change', \(\) => requestSearch/);
  assert.match(js, /dom\.redistribute\.addEventListener\('click'/);
  assert.match(js, /dom\.undoSearch\.addEventListener\('click'/);
  assert.match(js, /zone\.polygon\.map\(project\)/);
  assert.match(js, /route\.points\.map\(project\)/);
  assert.match(js, /percentage\(zone\.poa\)/);
  assert.match(css, /\[hidden\] \{ display: none !important;/);
  assert.match(html, /id="undo-search" hidden/);
});

// Local-only UI preview server. This does not modify the application or call external services.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const fixture = require('./lab-results.cjs');

const root = path.resolve(__dirname, '..', '..');
const port = Number(process.argv[2] || 8022);
const scenes = new Map();
let runNumber = 0;
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
  res.end(data);
}

function bodyOf(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { data += chunk; if (data.length > 1000000) reject(new Error('request too large')); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (error) { reject(error); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/lab' || url.pathname === '/')) {
      url.pathname = '/web/lab.html';
    }
    if (req.method === 'GET' && url.pathname === '/api/config') return json(res, 200, { mode: 'mock', keyReady: false, jsKey: '' });
    if (req.method === 'GET' && url.pathname === '/api/lab/presets') return json(res, 200, fixture);
    if (req.method === 'GET' && url.pathname === '/api/lab/preset') {
      const result = fixture.resultFor(url.searchParams.get('id'));
      scenes.set(result.sceneId, result);
      return json(res, 200, result);
    }
    if (req.method === 'GET' && url.pathname === '/api/guard/heat') return json(res, 200, { ready: false });
    if (req.method === 'GET' && url.pathname === '/api/place/tips') {
      const result = [...scenes.values()][0] || fixture.resultFor('bj-sample');
      return json(res, 200, { tips: [{ name: '地图选点附近（开发样例）', address: '本地界面预览', location: result.input.lastSeen }] });
    }
    if (req.method === 'POST' && url.pathname === '/api/lab/update') {
      const payload = await bodyOf(req);
      const current = scenes.get(payload.sceneId) || fixture.resultFor('bj-sample');
      const updated = fixture.update(current, payload);
      scenes.set(updated.sceneId, updated);
      return json(res, 200, updated);
    }
    if (req.method === 'POST' && url.pathname === '/api/lab/run') {
      const payload = await bodyOf(req);
      const current = [...scenes.values()][0] || fixture.resultFor('bj-sample');
      const result = JSON.parse(JSON.stringify(current));
      result.sceneId = `fixture-run-${++runNumber}`;
      result.input.lastSeen = payload.lastSeen || result.input.lastSeen;
      result.input.lastSeenName = payload.lastSeenName || result.input.lastSeenName;
      result.input.elapsedMin = payload.elapsedMin || result.input.elapsedMin;
      result.input.headingDeg = payload.headingDeg;
      result.input.radius = payload.radius || result.input.radius;
      result.input.searchers = payload.searchers || result.input.searchers;
      result.input.anchors = payload.anchors || result.input.anchors;
      result.notices = ['开发合成样例，仅供界面联调，不代表真实案例或模型效果。'];
      scenes.set(result.sceneId, result);
      return json(res, 200, result);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/web/')) {
      const file = path.resolve(root, url.pathname.slice(1));
      if (!file.startsWith(path.join(root, 'web') + path.sep) || !fs.existsSync(file)) return json(res, 404, { error: 'not found' });
      const data = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Content-Length': data.length });
      return res.end(data);
    }
    json(res, 404, { error: 'not found' });
  } catch (error) {
    json(res, 500, { error: error.message });
  }
});

server.listen(port, '0.0.0.0', () => process.stdout.write(`Fixture preview server listening on ${port}\n`));
process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));

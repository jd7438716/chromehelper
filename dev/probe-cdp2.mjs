// dev/probe-cdp2.mjs — 深挖 WebSocket 握手被拒的原因
import http from 'node:http';

const HOST = '127.0.0.1';
const PORT = Number(process.argv[2] || 9222);

function ws(path, extraHeaders) {
  return new Promise((resolve) => {
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      ...extraHeaders,
    };
    const req = http.request({ host: HOST, port: PORT, path, method: 'GET', headers, timeout: 5000 });
    req.on('upgrade', (res) => { resolve({ ok: true, status: res.statusCode, headers: res.headers }); req.destroy(); });
    req.on('response', (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ ok: false, status: res.statusCode, headers: res.headers, body: b }));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
    req.end();
  });
}

const variants = [
  ['无 Origin', {}],
  ['Origin: chrome://inspect', { Origin: 'chrome://inspect' }],
  ['Origin: devtools://devtools', { Origin: 'devtools://devtools' }],
  ['Origin: null', { Origin: 'null' }],
  ['Host: 127.0.0.1:9222', { Host: `127.0.0.1:${PORT}` }],
  ['Origin+Host 都带', { Origin: 'chrome://inspect', Host: `localhost:${PORT}` }],
];

for (const path of ['/', '/devtools/browser']) {
  console.log(`\n=== 路径 ${path} ===`);
  for (const [label, h] of variants) {
    const r = await ws(path, h);
    if (r.ok) console.log(`  ${label.padEnd(26)} ✅ 101 升级成功！`);
    else if (r.error) console.log(`  ${label.padEnd(26)} ✗ ${r.error}`);
    else console.log(`  ${label.padEnd(26)} ${r.status}  body=${JSON.stringify((r.body || '').slice(0, 120))}`);
  }
}

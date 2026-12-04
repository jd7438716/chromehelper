// dev/probe-cdp.mjs — 彻底探查 Chrome 的远程调试端口
// 用法: node dev/probe-cdp.mjs [port]
// 1) 枚举常见 DevTools HTTP 路径
// 2) 尝试 WebSocket 升级（/devtools/browser 等）
// 3) 扫描本机所有 chrome 监听端口
import http from 'node:http';
import net from 'node:net';
import { execSync } from 'node:child_process';

const PORT = Number(process.argv[2] || 9222);
const HOST = '127.0.0.1';

function httpGet(path, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: HOST, port: PORT, path, method: 'GET', headers, timeout: 4000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: body.slice(0, 300) }));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
    req.end();
  });
}

function wsProbe(path) {
  return new Promise((resolve) => {
    const req = http.request({
      host: HOST, port: PORT, path, method: 'GET', timeout: 4000,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        Host: `localhost:${PORT}`,
      },
    });
    req.on('upgrade', (res) => {
      resolve({ upgraded: true, status: res.statusCode, headers: res.headers });
      req.destroy();
    });
    req.on('response', (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ upgraded: false, status: res.statusCode, headers: res.headers, body: b.slice(0, 200) }));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
    req.end();
  });
}

const PATHS = [
  '/', '/json', '/json/', '/json/version', '/json/list', '/json/protocol', '/json/new', '/json/activate',
  '/devtools/browser', '/devtools/page/1', '/devtools/protocol', '/version', '/status', '/health', '/mcp',
];

console.log(`\n=== 1. HTTP 探测 ${HOST}:${PORT} ===`);
for (const p of PATHS) {
  const r = await httpGet(p);
  if (r.error) console.log(`  ${p.padEnd(18)} ✗ ${r.error}`);
  else {
    const ct = r.headers['content-type'] || '-';
    const extra = [r.headers['server'], r.headers['x-devtools'], r.headers['content-length'] && 'len=' + r.headers['content-length']].filter(Boolean).join(' ');
    console.log(`  ${p.padEnd(18)} ${r.status}  ct=${ct} ${extra}  ${r.body ? 'body=' + JSON.stringify(r.body) : ''}`);
  }
}

console.log(`\n=== 2. WebSocket 升级尝试 ===`);
for (const p of ['/devtools/browser', '/', '/json/version']) {
  const r = await wsProbe(p);
  if (r.upgraded) console.log(`  ${p.padEnd(18)} ✅ 101 Upgrade 成功  ${JSON.stringify(r.headers).slice(0, 200)}`);
  else if (r.error) console.log(`  ${p.padEnd(18)} ✗ ${r.error}`);
  else console.log(`  ${p.padEnd(18)} ${r.status}  ${JSON.stringify(r.headers).slice(0, 160)}`);
}

console.log(`\n=== 3. 本机 chrome 监听端口 ===`);
try {
  const out = execSync('netstat -ano -p TCP', { encoding: 'utf8' });
  const chromePids = execSync('tasklist /FI "IMAGENAME eq chrome.exe" /FO CSV /NH', { encoding: 'utf8' })
    .split('\n').map((l) => l.split(',')[1]).filter(Boolean).map((s) => s.replace(/"/g, ''));
  const listening = out.split('\n').filter((l) => l.includes('LISTENING'));
  const rows = [];
  for (const line of listening) {
    const parts = line.trim().split(/\s+/);
    const local = parts[1] || '';
    const pid = parts[parts.length - 1];
    if (/^127\.0\.0\.1:/.test(local) && chromePids.includes(pid)) rows.push(local + '  pid=' + pid);
  }
  if (rows.length) rows.forEach((r) => console.log('  ' + r));
  else console.log('  （没找到 chrome 在 127.0.0.1 上的监听端口）');
} catch (e) {
  console.log('  netstat 失败:', e.message);
}

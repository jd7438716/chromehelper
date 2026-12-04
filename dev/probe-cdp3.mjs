// dev/probe-cdp3.mjs — 找出本机 chrome / edge 的调试端口并逐个探测
// 用法: node dev/probe-cdp3.mjs
import http from 'node:http';
import { execSync } from 'node:child_process';

const IMAGES = ['chrome.exe', 'msedge.exe', 'brave.exe', 'chromium.exe'];

function pidsOf(image) {
  try {
    const out = execSync(`tasklist /FI "IMAGENAME eq ${image}" /FO CSV /NH`, { encoding: 'utf8' });
    return out.split('\n')
      .map((l) => l.split(','))
      .filter((c) => c.length > 1)
      .map((c) => c[1].replace(/"/g, '').trim())
      .filter((s) => /^\d+$/.test(s));
  } catch { return []; }
}

function listeningPorts() {
  const out = execSync('netstat -ano -p TCP', { encoding: 'utf8' });
  const rows = [];
  for (const line of out.split('\n')) {
    if (!line.includes('LISTENING')) continue;
    const p = line.trim().split(/\s+/);
    const local = p[1] || '';
    const pid = p[p.length - 1];
    const m = /^(127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d+)$/.exec(local);
    if (m) rows.push({ port: Number(m[2]), pid });
  }
  return rows;
}

function get(port, path) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', timeout: 2500 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b.slice(0, 400) }));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
    req.end();
  });
}

const want = new Map();
for (const img of IMAGES) for (const pid of pidsOf(img)) want.set(pid, img);

const ports = listeningPorts().filter((r) => want.has(r.pid));
if (!ports.length) {
  console.log('没找到 chrome/edge 在 127.0.0.1 或 0.0.0.0 上的监听端口');
  process.exit(0);
}

console.log(`\n找到 ${ports.length} 个候选端口：\n`);
for (const { port, pid } of ports) {
  const v = await get(port, '/json/version');
  const l = await get(port, '/json/list');
  const tag = `${port} (${want.get(pid)})`;
  if (v.error && l.error) console.log(`  ${tag.padEnd(26)} ✗ ${v.error}`);
  else {
    console.log(`  ${tag.padEnd(26)} /json/version=${v.status ?? v.error}  /json/list=${l.status ?? l.error}`);
    if (v.body && v.status === 200) console.log(`      version: ${v.body.slice(0, 200)}`);
    if (l.body && l.status === 200) {
      try {
        const arr = JSON.parse(l.body);
        console.log(`      targets: ${arr.length}`);
        for (const t of arr.slice(0, 20)) console.log(`        [${t.type}] ${(t.title || '').slice(0, 40)} — ${String(t.url || '').slice(0, 80)}`);
      } catch { console.log('      list body:', l.body.slice(0, 200)); }
    }
  }
}

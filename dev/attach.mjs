// dev/attach.mjs — 接入 Edge/Chrome 的 DevTools 端口，读目标列表并尝试执行脚本
// 用法: node dev/attach.mjs [port]
const PORT = Number(process.argv[2] || 9223);
const BASE = `http://127.0.0.1:${PORT}`;

const list = await (await fetch(`${BASE}/json/list`)).json();
console.log(`\n=== ${list.length} 个 target ===`);
for (const t of list) {
  const extra = t.url && t.url.includes('chrome-extension://') ? '  ← 扩展' : '';
  console.log(`  [${t.type}] ${(t.title || '').slice(0, 45).padEnd(46)} ${String(t.url || '').slice(0, 110)}${extra}`);
}

// 试着连一个页面 target
const page = list.find((t) => t.type === 'page');
if (!page) { console.log('\n没有 page target'); process.exit(0); }

console.log(`\n=== 尝试 WS 连接 ===\n  ${page.url}`);
try {
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', (e) => rej(new Error('ws error: ' + (e && e.message || e))), { once: true });
    setTimeout(() => rej(new Error('open timeout')), 5000);
  });
  console.log('  ✅ WebSocket 已连接');

  const send = (method, params = {}) => new Promise((resolve) => {
    const id = Math.floor(Math.random() * 1e6);
    const onMsg = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === id) { ws.removeEventListener('message', onMsg); resolve(m); }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });

  await send('Runtime.enable');
  const r = await send('Runtime.evaluate', { expression: '({title: document.title, url: location.href, n: document.querySelectorAll("*").length})', returnByValue: true });
  console.log('  ✅ Runtime.evaluate 可用:', JSON.stringify(r.result && r.result.result && r.result.result.value));
  ws.close();
} catch (e) {
  console.log('  ✗ 连接失败:', e.message);
}

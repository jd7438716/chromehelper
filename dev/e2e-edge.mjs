// dev/e2e-edge.mjs — 真 Edge + 真扩展 + 真页面的端到端验证
// 前置：已用 --load-extension 启动一个带调试端口的 Edge（dev/launch-edge.ps1 或手动）
// 用法: node dev/e2e-edge.mjs [port]
const PORT = Number(process.argv[2] || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const API_KEY = process.env.DEEPSEEK_API_KEY;
if (!API_KEY) {
  console.error('\n需要环境变量 DEEPSEEK_API_KEY：');
  console.error('  PowerShell:  $env:DEEPSEEK_API_KEY="sk-..."; node dev/e2e-edge.mjs');
  console.error('  bash:        DEEPSEEK_API_KEY=sk-... node dev/e2e-edge.mjs\n');
  process.exit(1);
}
const FIXTURE = 'http://127.0.0.1:8099/dev/fixtures/tab-a.html';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = () => fetch(`${BASE}/json/list`).then((r) => r.json());

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((res, rej) => {
    const myId = ++id;
    pending.set(myId, (m) => (m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)));
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const open = () => new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('ws error')), { once: true });
    setTimeout(() => rej(new Error('open timeout')), 8000);
  });
  const evalAsync = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('页面异常：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  return { ws, send, open, evalAsync };
}

async function newPage(url) {
  for (const method of ['PUT', 'GET']) {
    const r = await fetch(`${BASE}/json/new?${encodeURIComponent(url)}`, { method });
    if (r.ok) return r.json();
  }
  throw new Error('无法创建页面：' + url);
}

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? '  → ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? '  → ' + extra : ''}`); }
};

// ── 1. 找到我们的扩展 ──
console.log('\n[1] 识别扩展');
const targets = await list();
const swTargets = targets.filter((t) => t.type === 'service_worker' && /background\.js$/.test(t.url) && t.url.startsWith('chrome-extension://'));
let extId = null;
for (const t of swTargets) {
  const c = cdp(t.webSocketDebuggerUrl);
  try {
    await c.open();
    await c.send('Runtime.enable');
    const name = await c.evalAsync('return chrome.runtime.getManifest().name;');
    if (String(name).includes('DeepSeek')) { extId = new URL(t.url).host; c.ws.close(); break; }
    c.ws.close();
  } catch { try { c.ws.close(); } catch {} }
}
ok('找到扩展 service worker', !!extId, extId);

// ── 2. 打开 fixture 页面（并保持为活动标签）──
console.log('\n[2] 打开测试页面');
const fixtureTarget = await newPage(FIXTURE);
await sleep(1500);
ok('fixture 页面已打开', !!fixtureTarget);

// 连上 fixture，读它自己的日志（判定依据）
const fp = cdp(fixtureTarget.webSocketDebuggerUrl);
await fp.open();
await fp.send('Runtime.enable');
const before = await fp.evalAsync('const l=document.getElementById("log"); return l ? l.textContent.trim() : "(no log)";');
ok('初始日志为「暂无」', before.includes('暂无'), before);

// ── 3. 打开侧栏页（作为普通标签页），写入设置 ──
console.log('\n[3] 打开侧栏页并配置');
const panelTarget = await newPage(`chrome-extension://${extId}/sidepanel.html`);
await sleep(1200);
const panelList = await list();
const panel = panelList.find((t) => t.url.includes(`${extId}/sidepanel.html`));
if (!panel) throw new Error('侧栏页 target 未出现');
const pp = cdp(panel.webSocketDebuggerUrl);
await pp.open();
await pp.send('Runtime.enable');
await sleep(800);

await pp.evalAsync(`
  await chrome.storage.local.set({ settings: { apiKey: ${JSON.stringify(API_KEY)}, model: 'deepseek-flash', mode: 'agent', thinking: false, maxTokens: 4096, permission: 'auto' } });
  return true;
`);
await pp.send('Page.reload');
await sleep(2000);
const ready = await pp.evalAsync('return !!window.__APP__;');
ok('侧栏运行时已就绪', ready === true);

// 关键：让 fixture 成为「浏览器活动标签」，模拟真实场景里用户在页面上、helper 在侧栏
const tabInfo = await pp.evalAsync(`
  const [t] = await chrome.tabs.query({ url: ${JSON.stringify(FIXTURE)} });
  if (!t) return { ok: false };
  await chrome.tabs.update(t.id, { active: true });
  return { ok: true, id: t.id, url: t.url };
`);
ok('已把 fixture 设为活动标签', tabInfo.ok, JSON.stringify(tabInfo));

// ── 4. 跑一轮真实对话 ──
console.log('\n[4] 驱动一轮真实 agent 运行（需要等模型）');
const prompt = '读一下当前页面，在输入框里写 hello，然后点页面上的按钮。';
const t0 = Date.now();
const run = await pp.evalAsync(`
  try {
    await window.__APP__.runTurn(${JSON.stringify(prompt)});
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
`);
console.log(`  运行结束，耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
ok('runTurn 正常结束', run.ok, run.error || '');

// ── 5. 检查模型实际调了哪些工具 ──
console.log('\n[5] 检查工具调用与结果');
const msgs = await pp.evalAsync(`
  const s = window.__APP__.S.sessions[0];
  return JSON.stringify(s.messages);
`);
const parsed = JSON.parse(msgs);
const toolUses = [];
const toolResults = [];
for (const m of parsed) {
  if (m.role === 'assistant' && Array.isArray(m.content)) for (const b of m.content) if (b.type === 'tool_use') toolUses.push(b);
  if (m.role === 'user' && Array.isArray(m.content)) for (const b of m.content) if (b.type === 'tool_result') toolResults.push(b);
}
console.log('  工具调用：' + toolUses.map((t) => t.name + JSON.stringify(t.input).slice(0, 40)).join(' | '));
ok('至少调用了一次 browser_snapshot', toolUses.some((t) => t.name === 'browser_snapshot'));
ok('调用了 browser_type 和 browser_click', toolUses.some((t) => t.name === 'browser_type') && toolUses.some((t) => t.name === 'browser_click'));
ok('工具结果里没有报错', !toolResults.some((r) => r.is_error), toolResults.filter((r) => r.is_error).map((r) => String(r.content).slice(0, 60)).join('; '));
ok('工具结果带人工/规则放行痕迹', toolResults.some((r) => /自动档放行|站点规则放行|用户已确认/.test(String(r.content))), '');

// ── 6. 页面自己的日志（最硬的判据）──
console.log('\n[6] 页面自身的操作日志');
await sleep(500);
const after = await fp.evalAsync('const l=document.getElementById("log"); return l ? l.textContent.trim() : "(no log)";');
console.log('  --- 页面日志 ---\n' + after.split('\n').map((l) => '    ' + l).join('\n'));
ok('页面记录了输入', /输入框被写入「hello」/.test(after), '');
ok('页面记录了点击', /按钮被点击/.test(after), '');

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

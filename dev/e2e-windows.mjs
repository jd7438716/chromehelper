// dev/e2e-windows.mjs — 跨窗口验证（不调模型，直接驱动扩展的 host 层）
// 前置：node dev/build.mjs + dev/start-edge.ps1 -Fresh（见 docs/dev-setup.md）
// 用法: node dev/e2e-windows.mjs [port]
//
// 验的是「能不能看见并操作别的窗口」：
//   - browser_list_tabs 列出所有窗口、标出聚焦窗口与操作目标窗口
//   - switch_tab 跨窗口切目标；focus=false 不抢焦点，focus=true 会聚焦那个窗口
//   - 目标窗口不在前台时，snapshot / 点击仍然生效（脚本注入不依赖窗口焦点）
//   - open_tab 能开到指定窗口；switch_tab 用 index 时按 windowId 解析
const PORT = Number(process.argv[2] || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const A = 'http://127.0.0.1:8099/dev/fixtures/tab-a.html';
const B = 'http://127.0.0.1:8099/dev/fixtures/tab-b.html';

import { findExtensionId, openPanelPage, DIST_DIR } from './ext-id.mjs';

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
    setTimeout(() => rej(new Error('rpc timeout: ' + method)), 20000);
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

// ── 1. 扩展 + 扩展页 ──
console.log('\n[1] 准备');
const extId = await findExtensionId({ base: BASE, dist: DIST_DIR, cdp, list });
ok('找到扩展', !!extId, extId || '');
if (!extId) process.exit(1);
const { pp } = await openPanelPage({ base: BASE, extId, cdp, list, newPage });

// 侧栏页的未捕获异常：工具结果看起来正常、但页面里其实已经炸了的那种失败
await pp.evalAsync(`
  window.__e2eErrors = [];
  window.addEventListener('error', (e) => window.__e2eErrors.push('error: ' + (e && e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__e2eErrors.push('rejection: ' + String((e && e.reason && e.reason.message) || (e && e.reason))));
  return true;
`);

// ── 2. 开两个窗口，分别放 A / B 两个夹具页 ──
console.log('\n[2] 造两个窗口');
const made = await pp.evalAsync(`
  // 清掉历史遗留的夹具标签页，避免 query 选到旧页
  for (const t of await chrome.tabs.query({})) {
    if (${JSON.stringify(A)} === t.url || ${JSON.stringify(B)} === t.url) await chrome.tabs.remove(t.id).catch(() => {});
  }
  const wA = await chrome.windows.create({ url: ${JSON.stringify(A)}, focused: true });
  await new Promise((r) => setTimeout(r, 1200));
  const wB = await chrome.windows.create({ url: ${JSON.stringify(B)}, focused: true });
  // create 的 focused 在自动化环境里不一定生效，显式再聚焦一次，保证后面的「不抢焦点」有基线
  await chrome.windows.update(wB.id, { focused: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 800));
  const tabA = wA.tabs[0].id, tabB = wB.tabs[0].id;
  const last = await chrome.windows.getLastFocused();
  return { wA: wA.id, wB: wB.id, tabA, tabB, focusedNow: last.id };
`);
ok('两个窗口都建好了', !!(made && made.wA && made.wB), JSON.stringify(made));
ok('测试前提：wB 已聚焦', made.focusedNow === made.wB, `focus=${made.focusedNow} (期望 ${made.wB})`);

// ── 3. list_tabs 必须看见两个窗口 ──
console.log('\n[3] browser_list_tabs');
const listOut = await pp.evalAsync(`
  const tool = window.__APP__.host.tools.find((t) => t.name === 'browser_list_tabs');
  return String(await tool.run({}));
`);
ok('列出两个窗口', listOut.includes(`窗口 #${made.wA}`) && listOut.includes(`窗口 #${made.wB}`));
ok('标出「当前聚焦」窗口', /窗口 #\d+ · 当前聚焦/.test(listOut), (listOut.match(/窗口 #\d+ · [^\n]*/) || [''])[0]);
ok('标出「操作目标在这个窗口」', /操作目标在这个窗口/.test(listOut));
ok('两个夹具标签页都列出来了', listOut.includes('标签页 A') && listOut.includes('标签页 B'));

// ── 4. 跨窗口切目标：focus=false 不抢焦点 ──
console.log('\n[4] 跨窗口切目标');
const sw1 = await pp.evalAsync(`
  const tool = window.__APP__.host.tools.find((t) => t.name === 'browser_switch_tab');
  const out = String(await tool.run({ tabId: ${made.tabA}, focus: false }));
  const last = await chrome.windows.getLastFocused();
  return { out, focusedWindow: last.id };
`);
ok('切换成功且说明是后台接管', /已切换操作目标/.test(sw1.out) && /后台接管/.test(sw1.out), String(sw1.out).split('\n')[0].slice(0, 80));
ok('后台接管没有抢走窗口焦点', sw1.focusedWindow === made.wB, `focus=${sw1.focusedWindow} (期望 ${made.wB})`);

// 目标窗口不在前台时，快照/操作仍然生效
const snapA = await pp.evalAsync(`
  try { return String(await window.__APP__.host.snapshot('full')); }
  catch (e) { return 'ERR: ' + String((e && e.message) || e); }
`);
ok('非前台窗口也能快照', snapA.includes('标签页 A'), snapA.slice(0, 60).replace(/\n/g, ' '));

const clicked = await pp.evalAsync(`
  const s = String(await window.__APP__.host.snapshot('full'));
  const line = s.split('\\n').find((l) => l.includes('在 A 里点一下'));
  const m = line && line.match(/\\[(e[a-z0-9]+_\\d+_\\d+)\\]/);
  if (!m) return { err: 'no id', head: s.slice(0, 120) };
  const tool = window.__APP__.host.tools.find((t) => t.name === 'browser_click');
  try { return { ok: true, out: String(await tool.run({ id: m[1], reason: 'e2e-windows' })) }; }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
`);
ok('非前台窗口里也能点击', clicked.ok, clicked.ok ? String(clicked.out).slice(0, 60) : clicked.error);

// ── 5. focus=true 时必须聚焦到目标窗口 ──
console.log('\n[5] 前台切换会聚焦窗口');
const sw2 = await pp.evalAsync(`
  const tool = window.__APP__.host.tools.find((t) => t.name === 'browser_switch_tab');
  const out = String(await tool.run({ tabId: ${made.tabA}, focus: true }));
  await new Promise((r) => setTimeout(r, 400));
  const last = await chrome.windows.getLastFocused();
  return { out, focusedWindow: last.id };
`);
ok('前台切换后目标窗口被聚焦', sw2.focusedWindow === made.wA, `focus=${sw2.focusedWindow} (期望 ${made.wA})`);
ok('回报里带窗口号', new RegExp(`窗口 #${made.wA}`).test(sw2.out), String(sw2.out).split('\n')[0].slice(0, 70));

// ── 6. open_tab 能开到指定窗口 ──
console.log('\n[6] 指定窗口开标签页');
const opened = await pp.evalAsync(`
  const tool = window.__APP__.host.tools.find((t) => t.name === 'browser_open_tab');
  const out = String(await tool.run({ url: ${JSON.stringify(B)}, windowId: ${made.wB}, background: true }));
  const tabs = await chrome.tabs.query({ windowId: ${made.wB} });
  return { out, count: tabs.length, windowId: tabs[0] && tabs[0].windowId };
`);
ok('新标签页落在指定窗口', opened.windowId === made.wB && opened.count === 2, JSON.stringify({ count: opened.count, win: opened.windowId }));

// ── 7. switch_tab 用 index + windowId 解析 ──
console.log('\n[7] index 按窗口解析');
const byIndex = await pp.evalAsync(`
  const tool = window.__APP__.host.tools.find((t) => t.name === 'browser_switch_tab');
  const out = String(await tool.run({ index: 1, windowId: ${made.wB}, focus: false }));
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const snap = String(await window.__APP__.host.snapshot('full'));
  return { out, url: t && t.url, snapHead: snap.slice(0, 80) };
`);
ok('index 解析到指定窗口的第 1 个标签页', /标签页 B/.test(byIndex.out) || byIndex.snapHead.includes('标签页 B'), String(byIndex.out).split('\n')[0].slice(0, 70));

// ── 8. 关掉测试窗口，收尾干净 ──
console.log('\n[8] 清理');
const cleaned = await pp.evalAsync(`
  for (const id of [${made.wA}, ${made.wB}]) await chrome.windows.remove(id).catch(() => {});
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
  return wins.length;
`);
ok('测试窗口已关闭', typeof cleaned === 'number', '剩余窗口数 ' + cleaned);

const panelErrors = await pp.evalAsync('return (window.__e2eErrors || []).slice(0, 5);');
ok('运行期间侧栏页无未捕获异常', Array.isArray(panelErrors) && panelErrors.length === 0, (panelErrors || []).join(' | ').slice(0, 140));

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

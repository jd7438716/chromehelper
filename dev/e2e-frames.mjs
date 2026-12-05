// dev/e2e-frames.mjs — 跨域 iframe 的端到端验证（不调模型，直接驱动扩展的 host 层）
// 前置：已用 --load-extension 起 Edge（见 docs/dev-setup.md），并跑过 node dev/build.mjs
// 用法: node dev/e2e-frames.mjs [port]
//
// 判据全部来自「页面自己记录的日志」和 host 的返回值，不看模型自述：
//   - 跨域 frame 里的按钮/输入框能被 snapshot 看到
//   - 按 id 点击/输入会路由到正确的 frame（跨域页面的日志真的增加）
//   - 二级跨域（frame 套 frame）也能操作
//   - sandbox 框架不会让整次快照报错
//   - 主 frame 的老路径没被改坏
import { findExtensionId, openPanelPage, DIST_DIR } from './ext-id.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.argv[2] || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const FIXTURE = 'http://127.0.0.1:8099/dev/fixtures/frames.html';
const DIST = DIST_DIR;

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

// ── 1. 找扩展（service worker 可能已休眠，交给 findExtensionId 兜底）──
console.log('\n[1] 识别扩展');
const extId = await findExtensionId({ base: BASE, dist: DIST, cdp, list });
ok('找到扩展 id', !!extId, extId || '(未找到，检查 Edge 是否带 --load-extension 启动)');
if (!extId) process.exit(1);

// ── 2. 打开夹具页并设为活动标签 ──
console.log('\n[2] 打开跨域 iframe 夹具');
const existing = (await list()).filter((t) => t.type === 'page' && t.url === FIXTURE);
for (const t of existing) await fetch(`${BASE}/json/close/${t.id}`).catch(() => {});
const fixture = await newPage(FIXTURE);
// 临时 profile 里可能混进别的标签页（Edge 首次运行导入 / 同步 / 上次残留）。它们一旦被激活就会把
// currentTabId 抢走，表现成一批莫名其妙的失败。**先开夹具再清场**：关掉最后一个标签页会让浏览器直接退出。
for (const t of await list()) {
  if (t.type !== 'page') continue;
  if (t.url === FIXTURE || String(t.url).startsWith('chrome-extension://') || String(t.url).startsWith('devtools://')) continue;
  await fetch(`${BASE}/json/close/${t.id}`).catch(() => {});
}
await sleep(1800);
const fp = cdp(fixture.webSocketDebuggerUrl);
await fp.open();
await fp.send('Runtime.enable');
const logOf = async () => {
  const l = await fp.evalAsync('const l=document.getElementById("log"); return l ? l.textContent.trim() : "(no log)"');
  return String(l);
};
const startLog = await logOf();
ok('夹具页已打开且日志干净', startLog.includes('暂无'), startLog.slice(0, 60));

// 冷启动时 iframe 可能还没挂好，太快快照会只看到主 frame（会表现成一批断言失败）
let fixtureReady = false;
for (let i = 0; i < 25 && !fixtureReady; i++) {
  fixtureReady = await fp
    .evalAsync("return document.readyState === 'complete' && document.querySelectorAll('iframe').length >= 3 && !!document.getElementById('cross');")
    .catch(() => false);
  if (!fixtureReady) await sleep(300);
}
ok('夹具页的 3 个框架都已挂载', fixtureReady === true);

// ── 3. 打开侧栏页（host 层在扩展页里跑）──
console.log('\n[3] 打开扩展页并驱动 host');
const { pp } = await openPanelPage({ base: BASE, extId, cdp, list, newPage });
ok('扩展页可用（不是被浏览器阻止的空壳）', true);

// 侧栏页的未捕获异常：工具结果看起来正常、但页面里其实已经炸了的那种失败
await pp.evalAsync(`
  window.__e2eErrors = [];
  window.addEventListener('error', (e) => window.__e2eErrors.push('error: ' + (e && e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__e2eErrors.push('rejection: ' + String((e && e.reason && e.reason.message) || (e && e.reason))));
  return true;
`);

const tabInfo = await pp.evalAsync(`
  const [t] = await chrome.tabs.query({ url: ${JSON.stringify(FIXTURE)} });
  if (!t) return { ok: false };
  // 显式钉住操作目标（host 的 targetTabId）：Edge 首次运行/同步会在后台弹标签页并激活，
  // 不钉住的话 currentTabId 会跟着活动标签漂走，整段测试变成在别的页面上跑
  const sw = window.__APP__.host.tools.find((x) => x.name === 'browser_switch_tab');
  const r = String(await sw.run({ tabId: t.id, focus: true }));
  return { ok: true, id: t.id, r: r.slice(0, 40) };
`);
ok('夹具已设为操作目标（钉住，不受其他标签页干扰）', tabInfo.ok, JSON.stringify(tabInfo).slice(0, 80));

// ── 4. 快照：跨域 frame 的元素必须出现 ──
console.log('\n[4] 快照（逐帧扫描）');
const snap = await pp.evalAsync(`
  try { return await window.__APP__.host.snapshot('full'); }
  catch (e) { return 'SNAPSHOT ERROR: ' + String((e && e.message) || e); }
`);
ok('快照没有报错', !String(snap).startsWith('SNAPSHOT ERROR'), String(snap).slice(0, 80));
ok('能看到跨域 frame 的元素', String(snap).includes('跨域按钮'));
ok('能看到二级跨域 frame 的元素', String(snap).includes('深层按钮'));
ok('跨域元素的行带 [frame#N] 前缀', /\[frame#\d+\][^\n]*跨域按钮/.test(String(snap)));
ok('仍能看到主 frame 的元素', String(snap).includes('主页面的按钮'));
ok('sandbox 框架没有拖垮快照', /内嵌框架：\d+ 个/.test(String(snap)));

const idOf = (kw) => {
  const line = String(snap).split('\n').find((l) => l.includes(kw));
  const m = line && /\[(e[a-z0-9]+_\d+_\d+)\]/.exec(line);
  return m ? m[1] : null;
};
const crossBtn = idOf('跨域按钮');
const crossInp = idOf('跨域输入框');
const deepBtn = idOf('深层按钮');
const topBtn = idOf('主页面的按钮');
const crossLink0 = idOf('跨域链接');
ok('解析出跨域按钮 id', !!crossBtn, crossBtn);
ok('解析出跨域输入框 id', !!crossInp, crossInp);
ok('解析出二级跨域按钮 id', !!deepBtn, deepBtn);

// ── 5. 通过 host 的工具点跨域元素（含审批门禁链路）──
console.log('\n[5] 点击/输入路由到正确的 frame');
const clickRes = await pp.evalAsync(`
  const { host } = window.__APP__;
  const tool = host.tools.find((t) => t.name === 'browser_click');
  try {
    const r = await tool.run({ id: ${JSON.stringify(crossBtn)}, reason: 'e2e' });
    return { ok: true, out: String(r) };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
`);
ok('browser_click 成功', clickRes.ok, clickRes.ok ? String(clickRes.out).slice(0, 60) : clickRes.error);
await sleep(500);
ok('跨域框架的日志真的增加了（页面自己记的）', /跨域按钮被点击/.test(await logOf()), '');

const typeRes = await pp.evalAsync(`
  const { host } = window.__APP__;
  const tool = host.tools.find((t) => t.name === 'browser_type');
  try {
    const r = await tool.run({ id: ${JSON.stringify(crossInp)}, text: 'hello-frame' });
    return { ok: true, out: String(r) };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
`);
ok('browser_type 成功', typeRes.ok, typeRes.ok ? String(typeRes.out).slice(0, 60) : typeRes.error);
await sleep(500);
ok('跨域输入框的写入被页面记录', /跨域输入框被写入「hello-frame」/.test(await logOf()), '');

// 二级跨域（frame 套 frame）
const deepRes = await pp.evalAsync(`
  const { host } = window.__APP__;
  const tool = host.tools.find((t) => t.name === 'browser_click');
  try { return { ok: true, out: String(await tool.run({ id: ${JSON.stringify(deepBtn)}, reason: 'e2e-deep' })) }; }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
`);
ok('二级跨域 frame 也能点', deepRes.ok, deepRes.ok ? String(deepRes.out).slice(0, 60) : deepRes.error);
await sleep(600);
const logAfterDeep = await logOf();
ok('二级跨域的日志冒泡到顶层', /深层按钮被点击/.test(logAfterDeep), logAfterDeep.replace(/\n/g, ' | ').slice(0, 120));

// 页面里 iframe 可能已经刷新过（frameId 会变、旧 id 会失效），后面几步
// 改用重新快照拿到的 id —— 断言要测"路由能力"，不是"我的 id 有没有过期"
const snap2 = await pp.evalAsync(`
  try { return String(await window.__APP__.host.snapshot('full')); }
  catch (e) { return 'ERR: ' + String((e && e.message) || e); }
`);
ok('重新快照成功', snap2.includes('跨域 iframe 测试'), snap2.slice(0, 50).replace(/\n/g, ' '));
const idOf2 = (kw) => {
  const line = String(snap2).split('\n').find((l) => l.includes(kw));
  const m = line && /\[(e[a-z0-9]+_\d+_\d+)\]/.exec(line);
  return m ? m[1] : null;
};
const crossBtn2 = idOf2('跨域按钮') || crossBtn;
const crossLink2 = idOf2('跨域链接') || crossLink0;
const topBtn2 = idOf2('主页面的按钮') || topBtn;
const crossFrame2 = Number((String(snap2).match(/\[frame#(\d+)\][^\n]*跨域按钮/) || [])[1]);

// 主 frame 回归
const topRes = await pp.evalAsync(`
  const { host } = window.__APP__;
  const tool = host.tools.find((t) => t.name === 'browser_click');
  try { return { ok: true, out: String(await tool.run({ id: ${JSON.stringify(topBtn2)}, reason: 'e2e-top' })) }; }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
`);
ok('主 frame 的元素照旧可点（没改坏）', topRes.ok, topRes.ok ? String(topRes.out).slice(0, 50) : topRes.error);
await sleep(500);
const logAfterTop = await logOf();
ok('主 frame 的日志增加', /主页面按钮被点击/.test(logAfterTop), logAfterTop.replace(/\n/g, ' | ').slice(0, 140));

// ── 5b. 滚动要能落到 frame 内部 ──
console.log('\n[5b] 滚 frame 内部');
const crossFrameNo = crossFrame2;
const scrollRes = await pp.evalAsync(`
  const { host } = window.__APP__;
  const tool = host.tools.find((t) => t.name === 'browser_scroll');
  try { return { ok: true, out: String(await tool.run({ dy: 400, frame: ${Number.isFinite(crossFrameNo) ? crossFrameNo : 0} })) }; }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
`);
ok('browser_scroll 支持 frame 参数', scrollRes.ok, scrollRes.ok ? String(scrollRes.out).slice(0, 70) : scrollRes.error);

const scrollState = await pp.evalAsync(`
  const [t] = await chrome.tabs.query({ url: ${JSON.stringify(FIXTURE)} });
  const res = await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, func: function () { return { y: Math.round(window.scrollY), sameTop: window === window.top }; } });
  const main = res.find((r) => r.frameId === 0);
  const sub = res.find((r) => r.result && !r.result.sameTop && r.result.y > 0);
  return { mainY: main && main.result && main.result.y, subY: sub && sub.result && sub.result.y };
`);
ok('滚动发生在子 frame 内部，主页面没动', scrollState.mainY === 0 && scrollState.subY > 0, JSON.stringify(scrollState));

// ── 6. 审批门禁也要打到正确的 frame（读不到元素信息就不该放行）──
console.log('\n[6] 审批门禁走同一路由');
const authRead = await pp.evalAsync(`
  const { host } = window.__APP__;
  const r = await host.authorize({ name: 'browser_click', input: { id: ${JSON.stringify(crossLink2)} } });
  return JSON.stringify(r);
`);
ok('读类元素直接放行（说明元信息读到了跨域 frame）', /true/.test(String(authRead)) && !/未执行|无法读取/.test(String(authRead)), String(authRead).slice(0, 90));

// 提交类会真弹审批卡 —— E2E 里没人点，所以显式切自动档，验证「元信息确实读到了」而不是「读不到 → 未执行」
const authSubmit = await pp.evalAsync(`
  const { host, S } = window.__APP__;
  const before = S.settings.permission;
  S.settings.permission = 'auto';
  try {
    const r = await host.authorize({ name: 'browser_click', input: { id: ${JSON.stringify(crossBtn2)} } });
    return JSON.stringify({ r, before });
  } finally { S.settings.permission = before; }
`);
ok('提交类按自动档放行（不是「未执行/读不到元信息」）', /自动档放行/.test(String(authSubmit)), String(authSubmit).slice(0, 110));

// ── 7. 增量快照不丢 frame ──
console.log('\n[7] 增量快照');
const delta = await pp.evalAsync(`
  try { return await window.__APP__.host.snapshot('auto'); }
  catch (e) { return 'DELTA ERROR: ' + String((e && e.message) || e); }
`);
ok('增量快照没有报错', !String(delta).startsWith('DELTA ERROR'), String(delta).slice(0, 60));

// ── 8. iframe 重建：旧 id 必须说清「失效了，请重新快照」，而不是把裸 chrome 文案丢给模型 ──
// （旧 id 里带的是旧隔离世界的 token，新世界里永远不合法 —— 这里锁住这个行为，别再出现「重扫一次就好了」的幻觉）
console.log('\n[8] iframe 重建后的旧 id');
await fp.evalAsync(`
  const old = document.getElementById('cross');
  const fresh = document.createElement('iframe');
  fresh.id = 'cross';
  fresh.src = 'http://localhost:8099/dev/fixtures/frame-inner.html?r=' + Date.now();
  old.replaceWith(fresh); // 换成新 frame 节点：frameId 一定变
  await new Promise((r) => setTimeout(r, 1500));
  return true;
`);
const staleRes = await pp.evalAsync(`
  const { host } = window.__APP__;
  const tool = host.tools.find((t) => t.name === 'browser_click');
  try { return { ok: true, out: String(await tool.run({ id: ${JSON.stringify(crossBtn2)}, reason: 'e2e-stale' })) }; }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
`);
ok('旧 id 报可读错误（不是裸的 No frame with id）', !staleRes.ok && /已经失效/.test(String(staleRes.error || '')), String(staleRes.error || staleRes.out).slice(0, 80));
ok('错误里给出下一步：重新 browser_snapshot', /browser_snapshot/.test(String(staleRes.error || '')), String(staleRes.error || '').slice(0, 110));

const snap3 = await pp.evalAsync(`
  try { return String(await window.__APP__.host.snapshot('full')); }
  catch (e) { return 'ERR: ' + String((e && e.message) || e); }
`);
const crossBtn3 = (() => {
  const line = String(snap3).split('\n').find((l) => l.includes('跨域按钮'));
  const m = line && /\[(e[a-z0-9]+_\d+_\d+)\]/.exec(line);
  return m ? m[1] : null;
})();
ok('重建后重新快照拿到新 id（token 变了）', !!crossBtn3 && crossBtn3 !== crossBtn2, crossBtn3);
const logBeforeRecover = (await logOf()).length;
const recover = await pp.evalAsync(`
  const { host } = window.__APP__;
  const tool = host.tools.find((t) => t.name === 'browser_click');
  try { return { ok: true, out: String(await tool.run({ id: ${JSON.stringify(crossBtn3)}, reason: 'e2e-recover' })) }; }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
`);
await sleep(600);
const logAfterRecover = await logOf();
ok('用新 id 继续操作成功（页面日志为证）', recover.ok && logAfterRecover.length > logBeforeRecover, logAfterRecover.replace(/\n/g, ' | ').slice(-90));

const panelErrors = await pp.evalAsync('return (window.__e2eErrors || []).slice(0, 5);');
ok('运行期间侧栏页无未捕获异常', Array.isArray(panelErrors) && panelErrors.length === 0, (panelErrors || []).join(' | ').slice(0, 140));

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

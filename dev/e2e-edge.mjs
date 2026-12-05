// dev/e2e-edge.mjs — 真 Edge + 真扩展 + 真页面的端到端验证
// 前置：已用 --load-extension 启动一个带调试端口的 Edge（见 README「真浏览器端到端」）
// 用法: node dev/e2e-edge.mjs [port]      （key 从 .env 或环境变量读）
import { loadEnv, requireEnv } from './load-env.mjs';
import { findExtensionId, openPanelPage, DIST_DIR } from './ext-id.mjs';

loadEnv();
const API_KEY = requireEnv('DEEPSEEK_API_KEY', 'key 只用于让自动化浏览器能调用模型，不会写进仓库。');

const PORT = Number(process.argv[2] || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const FIXTURE = 'http://127.0.0.1:8099/dev/fixtures/tab-a.html';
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
const extId = await findExtensionId({ base: BASE, dist: DIST, cdp, list });
ok('找到扩展', !!extId, extId || '(SW 休眠且 loadUnpacked 失败 —— 检查 Edge 启动参数)');
if (!extId) process.exit(1);

// ── 2. 打开 fixture 页面（并保持为活动标签）──
console.log('\n[2] 打开测试页面');
// 复用 profile 时 Edge 会恢复上次的标签页；旧的 fixture 标签页会让后续 chrome.tabs.query 选错人
for (const t of (await list()).filter((x) => x.type === 'page' && x.url === FIXTURE)) {
  await fetch(`${BASE}/json/close/${t.id}`).catch(() => {});
}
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
const { pp } = await openPanelPage({ base: BASE, extId, cdp, list, newPage });

await pp.evalAsync(`
  // 顺手清掉历史会话：复用 profile 时上一轮的失败记录会留在 messages 里，
  // 让「工具结果里没有报错」这类断言假失败
  await chrome.storage.local.set({ settings: { apiKey: ${JSON.stringify(API_KEY)}, model: 'deepseek-flash', mode: 'agent', thinking: false, maxTokens: 4096, permission: 'auto' }, sessions: [], currentId: null });
  return true;
`);
await pp.send('Page.reload');
await sleep(2000);
const ready = await pp.evalAsync('return !!window.__APP__;');
ok('侧栏运行时已就绪', ready === true);

// 从这里开始记录侧栏页的未捕获异常：agent 循环里 throw 了但被 try/catch 吞掉的情况，
// 工具结果看起来"成功"，只有控制台能看见
await pp.evalAsync(`
  window.__e2eErrors = [];
  window.addEventListener('error', (e) => window.__e2eErrors.push('error: ' + (e && e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__e2eErrors.push('rejection: ' + String((e && e.reason && e.reason.message) || (e && e.reason))));
  return true;
`);

// 关键：让 fixture 成为「浏览器活动标签」，模拟真实场景里用户在页面上、helper 在侧栏。
// 同时显式钉住操作目标 —— Edge 首次运行/同步会在后台弹标签页并激活，只设 active 会被抢走，
// 表现成 agent 跑到别的页面上操作、后面一串断言假失败。
const tabInfo = await pp.evalAsync(`
  const [t] = await chrome.tabs.query({ url: ${JSON.stringify(FIXTURE)} });
  if (!t) return { ok: false };
  await chrome.tabs.update(t.id, { active: true });
  const sw = window.__APP__.host.tools.find((x) => x.name === 'browser_switch_tab');
  await sw.run({ tabId: t.id, focus: true });
  return { ok: true, id: t.id, url: t.url };
`);
ok('已把 fixture 设为活动标签并钉住操作目标', tabInfo.ok, JSON.stringify(tabInfo));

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

// ── 7. 侧栏页有没有未捕获异常（工具结果看不出来的那类失败）──
console.log('\n[7] 侧栏页未捕获异常');
const panelErrors = await pp.evalAsync('return (window.__e2eErrors || []).slice(0, 5);');
ok('运行期间没有未捕获异常 / 未处理的 rejection', Array.isArray(panelErrors) && panelErrors.length === 0, (panelErrors || []).join(' | ').slice(0, 140));

// ── 8. 会话导出 / 搜索 / 用量（0.7.0）──
console.log('\n[8] 会话导出与搜索');
const usageLine = await pp.evalAsync("const el = document.querySelector('#usageLine'); return el ? el.textContent : '(missing)';");
ok('底部显示本会话与累计 token', /本会话 ↑\d/.test(String(usageLine)) && /累计 ↑/.test(String(usageLine)), String(usageLine).slice(0, 90));

const searchState = await pp.evalAsync(`
  document.querySelector('#btnSessions').click();
  await new Promise((r) => setTimeout(r, 120));
  const input = document.querySelector('.session-search');
  if (!input) return { err: 'search input 不存在' };
  const total = document.querySelectorAll('.session-item').length;
  input.value = 'hello';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 120));
  const items = [...document.querySelectorAll('.session-item')];
  return { total, filtered: items.length, text: items.map((i) => i.textContent).join(' | ').slice(0, 160) };
`);
ok('搜索框能按正文过滤会话', searchState.filtered === 1 && /hello/.test(String(searchState.text)), JSON.stringify(searchState).slice(0, 140));

const exportState = await pp.evalAsync(`
  const app = window.__APP__;
  const md = app.sessionTools.toMarkdown(app.S.sessions[0], { model: app.S.settings.model });
  const btn = document.querySelector('.session-exp');
  let clicked = false;
  if (btn) { btn.click(); clicked = true; }
  await new Promise((r) => setTimeout(r, 150));
  const notice = [...document.querySelectorAll('.notice, .msg, .bubble')].map((n) => n.textContent).join(' ').slice(-200);
  return { clicked, hasMd: md.includes('# ') && md.includes('hello'), notice };
`);
ok('导出 markdown 含对话内容', exportState.hasMd === true);
ok('点导出会给出反馈', exportState.clicked === true && /导出/.test(String(exportState.notice)), String(exportState.notice).slice(-60));

const costLine = await pp.evalAsync(`
  const app = window.__APP__;
  const before = app.S.settings.priceIn;
  app.S.settings.priceIn = 1;
  app.S.settings.priceOut = 2;
  app.renderUsage();
  const withPrice = document.querySelector('#usageLine').textContent;
  app.S.settings.priceIn = before;
  app.S.settings.priceOut = null;
  app.renderUsage();
  const without = document.querySelector('#usageLine').textContent;
  return { withPrice, without };
`);
ok('填了单价才显示费用估算', /约 ¥/.test(String(costLine.withPrice)) && !/¥/.test(String(costLine.without)), costLine.withPrice.slice(0, 70));

// ── 9. 消息级操作与会话重命名 ──
console.log('\n[9] 消息操作 / 重命名');
const actions = await pp.evalAsync(`
  const labels = (el) => el ? [...el.querySelectorAll('.msg-action')].map((b) => b.textContent) : [];
  return { assistant: labels(document.querySelector('.msg.assistant .msg-actions')), user: labels(document.querySelector('.msg.user .msg-actions')) };
`);
ok('助手消息有「复制」', actions.assistant.includes('复制'), JSON.stringify(actions.assistant));
ok('用户消息有「复制」和「编辑重发」', actions.user.includes('复制') && actions.user.includes('编辑重发'), JSON.stringify(actions.user));

const editFlow = await pp.evalAsync(`
  const app = window.__APP__;
  const before = app.S.sessions[0].messages.length;
  const user = [...document.querySelectorAll('.msg.user')].pop();
  const btn = [...user.querySelectorAll('.msg-action')].find((b) => b.textContent === '编辑重发');
  btn.click();
  await new Promise((r) => setTimeout(r, 120));
  const notice = [...document.querySelectorAll('.notice.warn')].pop();
  const labels = notice ? [...notice.querySelectorAll('.msg-action')].map((b) => b.textContent) : [];
  const cancel = notice && [...notice.querySelectorAll('.msg-action')].find((b) => b.textContent === '取消');
  if (cancel) cancel.click();
  await new Promise((r) => setTimeout(r, 120));
  return { before, labels, after: app.S.sessions[0].messages.length };
`);
ok('编辑重发先要确认（不直接删内容）', editFlow.labels.includes('确认删除并编辑'), JSON.stringify(editFlow.labels));
ok('取消后消息条数不变', editFlow.after === editFlow.before, `${editFlow.before} → ${editFlow.after}`);

const rename = await pp.evalAsync(`
  const app = window.__APP__;
  document.querySelector('#btnSessions').click();
  await new Promise((r) => setTimeout(r, 120));
  const title = document.querySelector('.session-item .title');
  title.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 120));
  const input = document.querySelector('.session-rename');
  if (!input) return { err: '没有出现重命名输入框' };
  input.value = 'E2E 改名';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await new Promise((r) => setTimeout(r, 180));
  return { title: app.S.sessions[0].title, shown: [...document.querySelectorAll('.session-item .title')].map((e) => e.textContent) };
`);
ok('双击标题重命名并写入会话', rename.title === 'E2E 改名' && (rename.shown || []).includes('E2E 改名'), JSON.stringify(rename).slice(0, 140));

// ── 10. 双击 / 拖拽（直接驱动 host，不调模型，免费）──
console.log('\n[10] 双击 / 拖拽（直接驱动 host）');
const logBeforeDblDrag = await fp.evalAsync('const l=document.getElementById("log"); return l ? l.textContent : "";');
const dblDrag = await pp.evalAsync(`
  const app = window.__APP__;
  const snap = String(await app.host.snapshot('full'));
  const idOf = (kw) => {
    const line = snap.split('\\n').find((l) => l.includes(kw));
    const m = line && /\\[(e[a-z0-9]+_\\d+_\\d+)\\]/.exec(line);
    return m ? m[1] : null;
  };
  const out = {};
  try {
    const tool = app.host.tools.find((t) => t.name === 'browser_double_click');
    out.dblId = idOf('双击我');
    out.dbl = String(await tool.run({ id: out.dblId, reason: 'e2e-dbl' }));
  } catch (e) { out.dblErr = String((e && e.message) || e); }
  try {
    const tool = app.host.tools.find((t) => t.name === 'browser_drag');
    out.srcId = idOf('拖我');
    out.dstId = idOf('拖到这里');
    out.drag = String(await tool.run({ from: out.srcId, to: out.dstId, reason: 'e2e-drag' }));
  } catch (e) { out.dragErr = String((e && e.message) || e); }
  return out;
`);
ok('双击工具执行成功', !!dblDrag.dblId && /已双击/.test(String(dblDrag.dbl || '')), dblDrag.dblErr || String(dblDrag.dbl || '').split('\n')[0]);
ok('拖拽工具执行成功', !!dblDrag.srcId && !!dblDrag.dstId && /已拖动/.test(String(dblDrag.drag || '')), dblDrag.dragErr || String(dblDrag.drag || '').split('\n')[0]);
await sleep(400);
const logAfterDblDrag = await fp.evalAsync('const l=document.getElementById("log"); return l ? l.textContent : "";');
const newLog = String(logAfterDblDrag).slice(String(logBeforeDblDrag).length);
ok('页面记录了双击事件', /双击按钮被双击/.test(newLog), newLog.replace(/\n/g, ' | ').slice(-80));
ok('页面记录了拖拽落点', /被拖到落点/.test(newLog), newLog.replace(/\n/g, ' | ').slice(-80));

// ── 11. 悬停 / 右键 / 中键 / 长按 / 轨迹 / 滚轮 / 键盘 / 选区（直接驱动 host，不调模型）──
console.log('\n[11] 鼠标手势 / 键盘 / 选区（直接驱动 host）');
const logBeforeGestures = await fp.evalAsync('const l=document.getElementById("log"); return l ? l.textContent : "";');
const gestures = await pp.evalAsync(`
  const app = window.__APP__;
  const snap = String(await app.host.snapshot('full'));
  const idOf = (kw) => {
    const line = snap.split('\\n').find((l) => l.includes(kw));
    const m = line && /\\[(e[a-z0-9]+_\\d+_\\d+)\\]/.exec(line);
    return m ? m[1] : null;
  };
  const tool = (name) => app.host.tools.find((t) => t.name === name);
  const out = {};
  try {
    out.hoverId = idOf('悬停我');
    out.hover = String(await tool('browser_hover').run({ id: out.hoverId, reason: 'e2e-hover' }));
  } catch (e) { out.hoverErr = String((e && e.message) || e); }
  try {
    out.rcId = idOf('右键我');
    out.rc = String(await tool('browser_mouse').run({ action: 'right_click', id: out.rcId, reason: 'e2e-rc' }));
  } catch (e) { out.rcErr = String((e && e.message) || e); }
  try {
    out.midId = idOf('中键我');
    out.mid = String(await tool('browser_mouse').run({ action: 'middle_click', id: out.midId }));
  } catch (e) { out.midErr = String((e && e.message) || e); }
  try {
    out.lpId = idOf('长按我');
    out.lp = String(await tool('browser_mouse').run({ action: 'long_press', id: out.lpId, holdMs: 700 }));
  } catch (e) { out.lpErr = String((e && e.message) || e); }
  try {
    out.padId = idOf('轨迹区');
    out.ges = String(await tool('browser_mouse').run({ action: 'gesture', shape: 'circle', radius: 25, steps: 24, id: out.padId }));
  } catch (e) { out.gesErr = String((e && e.message) || e); }
  try {
    out.wheelId = idOf('滚轮我');
    out.wheel = String(await tool('browser_mouse').run({ action: 'wheel', id: out.wheelId, deltaY: 120, times: 3 }));
  } catch (e) { out.wheelErr = String((e && e.message) || e); }
  try {
    out.keyId = idOf('按键目标');
    out.key = String(await tool('browser_press_key').run({ key: 'Escape', id: out.keyId }));
  } catch (e) { out.keyErr = String((e && e.message) || e); }
  try {
    out.selId = idOf('第一段');
    out.sel = String(await tool('browser_select_text').run({ id: out.selId, mode: 'element' }));
  } catch (e) { out.selErr = String((e && e.message) || e); }
  return out;
`);
ok('悬停工具执行成功', !!gestures.hoverId && /已悬停/.test(String(gestures.hover || '')), gestures.hoverErr || String(gestures.hover || '').split('\n')[0]);
ok('悬停后新菜单出现在增量快照里', /悬停菜单项/.test(String(gestures.hover || '')), String(gestures.hover || '').slice(0, 60));
ok('右键工具执行成功', !!gestures.rcId && /已右键/.test(String(gestures.rc || '')), gestures.rcErr || String(gestures.rc || '').split('\n')[0]);
ok('右键后自定义菜单出现在增量快照里', /右键菜单项/.test(String(gestures.rc || '')), String(gestures.rc || '').slice(0, 60));
ok('中键工具执行成功', !!gestures.midId && /已中键点击/.test(String(gestures.mid || '')), gestures.midErr || String(gestures.mid || '').split('\n')[0]);
ok('长按工具执行成功', !!gestures.lpId && /已长按/.test(String(gestures.lp || '')), gestures.lpErr || String(gestures.lp || '').split('\n')[0]);
ok('轨迹手势执行成功', !!gestures.padId && /已画圈/.test(String(gestures.ges || '')), gestures.gesErr || String(gestures.ges || '').split('\n')[0]);
ok('滚轮工具执行成功', !!gestures.wheelId && /已对/.test(String(gestures.wheel || '')), gestures.wheelErr || String(gestures.wheel || '').split('\n')[0]);
ok('按键工具执行成功', !!gestures.keyId && /已按键 Escape/.test(String(gestures.key || '')), gestures.keyErr || String(gestures.key || '').split('\n')[0]);
ok('选区工具执行成功', !!gestures.selId && /已选中 element/.test(String(gestures.sel || '')), gestures.selErr || String(gestures.sel || '').split('\n')[0]);

await sleep(400);
const pageState = await fp.evalAsync(`return {
  log: document.getElementById("log") ? document.getElementById("log").textContent : "",
  selection: String(window.getSelection()).slice(0, 40),
  wheelScroll: Math.round((document.getElementById("wheelbox") || {}).scrollTop || 0),
};`);
const newLog2 = String(pageState.log).slice(String(logBeforeGestures).length);
ok('页面记录了全部手势事件', /悬停菜单出现/.test(newLog2) && /右键菜单出现/.test(newLog2) && /中键被按下/.test(newLog2) && /长按被识别/.test(newLog2) && /轨迹收到/.test(newLog2) && /滚轮被触发/.test(newLog2) && /收到按键 Escape/.test(newLog2), newLog2.replace(/\n/g, ' | ').slice(-200));
ok('滚轮真的滚动了最近的可滚动容器', pageState.wheelScroll > 0, 'scrollTop=' + pageState.wheelScroll);
ok('选区落在页面上（Selection API）', String(pageState.selection).length > 0, String(pageState.selection));

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

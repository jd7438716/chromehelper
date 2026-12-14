// dev/test-host.mjs — 浏览器工具宿主（lib/host-chrome.js）的纯逻辑测试
// 用法: node dev/test-host.mjs
//
// chrome.* 全部用假实现；PAGE 里的函数只当「句柄」用（靠引用相等判断被调的是哪个）。
// 盯的是：动作分级、审批分支（三档权限 × 站点规则）、错误还原、跨 frame 路由、快照合并。
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
// 深比较：录音链路里多处要断言「数组/对象完全等于」
const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want),
  'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));

// ── 假的 PAGE 句柄（只用来做引用比较）──
const PAGE = {
  snapshotPage: function snapshotPage() {},
  elementMeta: function elementMeta() {},
  clickElement: function clickElement() {},
  doubleClickElement: function doubleClickElement() {},
  typeIntoElement: function typeIntoElement() {},
  dragElement: function dragElement() {},
  mouseGestureElement: function mouseGestureElement() {},
  pressKeyOnElement: function pressKeyOnElement() {},
  selectTextInElement: function selectTextInElement() {},
  scrollPage: function scrollPage() {},
  waitForPage: function waitForPage() {},
  domSnapshot: function domSnapshot() {},
  // 页面内录音（默认路径）：recordStart / recordPoll / recordStop
  recordStart: function recordStart() {},
  recordPoll: function recordPoll() {},
  recordStop: function recordStop() {},
  // 旧 tabCapture 路径的页面侧辅助（只作句柄用于引用比较；默认路径不再调用）
  recordProbe: function recordProbe() {},
  recordPrep: function recordPrep() {},
  recordRestore: function recordRestore() {},
};

function makeChromeStub() {
  const state = {
    calls: [],
    meta: { found: true, tag: 'button', type: 'button', label: '提交订单', isSubmit: true, isPayment: false, isPassword: false },
    metaById: null,         // { id: meta } —— 让拖拽的起点/终点拿到不同的元信息
    snapshotFrames: null,   // allFrames 的返回
    snapshotMain: null,     // 单帧 snapshotPage 的返回
    execError: null,        // 让 executeScript 抛错
    throwOn: null,          // 'error' | 'undef' | 'errfield'
    frameGone: {},          // { 12: 'No frame with id 12 …' } —— 打这个 frameId 时抛错（模拟 iframe 被替换）
    // ── 标签页录音相关 ──
    tabMuted: false,        // chrome.tabs.get 返回的 muted
    tabUpdates: [],         // chrome.tabs.update 的调用顺序（muted 的开关）
    captureCalls: [],       // tabCapture.getMediaStreamId 的入参（默认路径必须为 0 次）
    captureError: '',       // 非空 → getMediaStreamId 抛错
    streamId: 'stream-1',   // getMediaStreamId 的成功返回值
    recordPrep: null,       // 旧路径：PAGE.recordPrep 的返回
    recordProbeSeq: null,   // PAGE.recordProbe 依次返回的数组（用完后重复最后一项）
    recordProbeIdx: 0,
    // ── 页面内录音（recordStart / recordPoll / recordStop）──
    recordStart: null,      // PAGE.recordStart 的返回（null = 默认成功 duration 60）
    pollSeq: null,          // PAGE.recordPoll 依次返回的数组（用完后重复最后一项）
    pollIdx: 0,
    stopCalls: 0,           // PAGE.recordStop 调用次数
  };
  const chrome = {
    tabs: {
      query: async () => [{ id: 7, active: true, windowId: 1, url: 'https://a.com/x', title: 'A' }],
      get: async (id) => ({ id, active: true, windowId: 1, url: 'https://a.com/x', title: 'A', status: 'complete', muted: !!state.tabMuted }),
      update: async (id, props) => { state.tabUpdates.push({ id, props: props || {} }); return {}; },
      create: async () => ({ id: 9, windowId: 1, url: 'https://a.com/new', title: 'new', status: 'complete' }),
      remove: async () => {},
    },
    tabCapture: {
      getMediaStreamId: async (opts) => {
        state.captureCalls.push(opts || {});
        if (state.captureError) throw new Error(state.captureError);
        return state.streamId;
      },
    },
    windows: {
      getLastFocused: async () => ({ id: 1 }),
      getAll: async () => [{ id: 1, focused: true, tabs: [{ id: 7, index: 0, active: true, title: 'A', url: 'https://a.com/x' }] }],
      update: async () => ({}),
      get: async () => ({ id: 1 }),
    },
    scripting: {
      executeScript: async ({ target, func, args, world }) => {
        state.calls.push({ target, func, args, world });
        const frameId = Array.isArray(target.frameIds) ? target.frameIds[0] : 0;
        if (state.frameGone && state.frameGone[frameId]) throw new Error(state.frameGone[frameId]);
        if (state.throwOn === 'error') throw new Error('Cannot access contents of url "chrome://extensions/"');
        if (state.throwOn === 'undef') return [{ frameId, result: undefined }];
        if (state.throwOn === 'errfield') return [{ frameId, result: { __err: '页面还没快照' } }];
        if (func === PAGE.elementMeta) {
          const per = state.metaById && args && state.metaById[args[0]];
          return [{ frameId, result: per || state.meta }];
        }
        if (func === PAGE.snapshotPage) {
          if (target.allFrames) return state.snapshotFrames || [{ frameId: 0, result: state.snapshotMain }];
          return [{ frameId, result: state.snapshotMain }];
        }
        if (func === PAGE.doubleClickElement) return [{ frameId, result: { ok: true, tag: 'button', text: '双击目标' } }];
        if (func === PAGE.dragElement) {
          return [{ frameId, result: { ok: true, from: { tag: 'div', text: '拖动项' }, to: null, hit: { tag: 'div', text: '落点' }, steps: 9, distance: 40, end: { x: 10, y: 20 } } }];
        }
        if (func === PAGE.mouseGestureElement) {
          const action = (args && args[1]) || 'hover';
          return [{ frameId, result: { ok: true, action, tag: 'button', text: '手势目标', shape: 'circle', points: 20, end: { x: 5, y: 6 }, scrolled: true, scrollTop: 120 } }];
        }
        if (func === PAGE.pressKeyOnElement) {
          return [{ frameId, result: { ok: true, key: (args && args[1]) || '', target: args && args[0] ? 'button' : 'body', label: '', focused: !!(args && args[0]) } }];
        }
        if (func === PAGE.selectTextInElement) {
          return [{ frameId, result: { ok: true, mode: (args && args[2]) || 'element', text: '选中的文字', length: 5 } }];
        }
        if (func === PAGE.waitForPage) {
          return [{ frameId, result: state.waitResult || { ok: true, waitedMs: 123, reason: '条件已满足' } }];
        }
        if (func === PAGE.domSnapshot) {
          return [{ frameId, result: state.domResult || { ok: true, lines: 2, chars: 18, truncated: false, text: 'main\n  h1 "标题"' } }];
        }
        // ── 标签页录音：页面侧三个函数（recordProbe / recordPrep / recordRestore）──
        if (func === PAGE.recordProbe) {
          if (state.recordProbeSeq && state.recordProbeSeq.length) {
            const i = Math.min(state.recordProbeIdx, state.recordProbeSeq.length - 1);
            state.recordProbeIdx++;
            return [{ frameId, result: state.recordProbeSeq[i] }];
          }
          return [{ frameId, result: { ok: true, hasVideo: true, duration: 60, currentTime: 60, paused: false, ended: true, playbackRate: 1, muted: false, readyState: 4 } }];
        }
        if (func === PAGE.recordStart) {
          return [{ frameId, result: state.recordStart || { ok: true, mime: 'audio/webm;codecs=opus', duration: 60 } }];
        }
        if (func === PAGE.recordPoll) {
          const seq = state.pollSeq;
          if (seq && seq.length) {
            const i = Math.min(state.pollIdx, seq.length - 1);
            state.pollIdx++;
            return [{ frameId, result: seq[i] }];
          }
          return [{ frameId, result: { ok: true, state: 'stopped', base64: '', bytes: 0, done: true, mime: 'audio/webm;codecs=opus', currentTime: 60, duration: 60 } }];
        }
        if (func === PAGE.recordStop) {
          state.stopCalls++;
          return [{ frameId, result: { ok: true, state: 'stopped', bytes: 0 } }];
        }
        if (func === PAGE.recordPrep) {
          return [{ frameId, result: state.recordPrep || { ok: true, duration: 60, currentTime: 3, prev: { playbackRate: 1, muted: false }, playbackRate: 1, played: true } }];
        }
        if (func === PAGE.recordRestore) return [{ frameId, result: { ok: true, playbackRate: (args && args[0] && args[0].playbackRate) || 1 } }];
        return [{ frameId, result: { ok: true } }];
      },
    },
  };
  return { chrome, state, PAGE };
}

async function loadHost() {
  const { chrome, state } = makeChromeStub();
  state.dbg = [];
  const DEBUGLOG = {
    log: (e) => { state.dbg.push(e); },
    list: () => [],
    timeline: () => [],
    stats: () => ({ mem: 0, persisted: 0, oldest: null, newest: null, dropped: 0 }),
    clear: () => {},
  };
  const sandbox = { console, chrome, PAGE, URL, setTimeout, clearTimeout, AbortController, DEBUGLOG, atob, btoa, Blob, Uint8Array };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // lib/recorder.js 提供录音协议的中文文案与夹取（真实侧栏按 same 顺序先加载它）
  vm.runInContext(await readFile('lib/recorder.js', 'utf8'), sandbox);
  vm.runInContext(await readFile('lib/host-chrome.js', 'utf8'), sandbox);
  return { CHROME_HOST: sandbox.CHROME_HOST, state, sandbox };
}

const { CHROME_HOST, state, sandbox } = await loadHost();

// ── [1] 动作分级（纯函数）──
console.log('\n[1] 动作分级 classify');
{
  const { classify } = CHROME_HOST;
  ok('空/未找到 → read', classify(null).level === 'read');
  ok('密码字段 → forbidden', classify({ found: true, isPassword: true }).level === 'forbidden');
  ok('支付 → payment', classify({ found: true, isPayment: true, label: '立即支付' }).level === 'payment');
  ok('提交 → submit', classify({ found: true, isSubmit: true }).level === 'submit');
  ok('普通元素 → read', classify({ found: true }).level === 'read');
  ok('密码优先于支付（同时命中时更严）', classify({ found: true, isPassword: true, isPayment: true }).level === 'forbidden');
}

// ── 构造 host 的小工具 ──
function mkHost(over = {}) {
  const log = [];
  let approvals = 0;
  const metas = [];
  const host = CHROME_HOST.makeHost({
    getSiteRule: over.rule ? () => over.rule : () => 'ask',
    getTier: () => over.tier || 'standard',
    requestApproval: async (toolUse, meta) => {
      approvals++;
      metas.push(meta || {});
      return over.approve !== false;
    },
    onLog: (e) => log.push(e),
    ...over.extra,
  });
  return { host, log, approvals: () => approvals, metas };
}
const META = (patch) => { state.meta = { found: true, tag: 'button', isSubmit: false, isPayment: false, isPassword: false, ...patch }; };

// ── [2] authorize 分支 ──
console.log('\n[2] 审批门禁 authorize');
{
  META({});
  const { host } = mkHost();
  ok('非点击类工具直接放行', (await host.authorize({ name: 'browser_snapshot', input: {} })) === true);
  ok('没有 id 直接放行', (await host.authorize({ name: 'browser_click', input: {} })) === true);
}
{
  META({ isSubmit: false });
  const { host } = mkHost();
  ok('读类点击放行', (await host.authorize({ name: 'browser_click', input: { id: 'e1_1_1' } })) === true);
}
{
  META({ isPassword: true });
  const { host } = mkHost({ tier: 'auto', rule: 'allow' });
  const r = await host.authorize({ name: 'browser_click', input: { id: 'e1_1_1' } });
  ok('密码字段：自动档 + 站点放行也拦', r.allow === false && /已拦截/.test(r.note), r.note);
}
{
  META({ isPayment: true, isSubmit: false, label: '立即支付' });
  const { host, approvals } = mkHost({ tier: 'auto', rule: 'allow', approve: true });
  const r = await host.authorize({ name: 'browser_click', input: { id: 'e1_1_1' } });
  ok('支付类：自动档也要弹确认', approvals() === 1 && r.allow === true && /用户已确认/.test(r.note), r.note);
}
{
  META({ isPayment: true, isSubmit: false });
  const { host, approvals } = mkHost({ tier: 'standard', rule: 'allow', approve: false });
  const r = await host.authorize({ name: 'browser_click', input: { id: 'e1_1_1' } });
  ok('用户拒绝 → allow:false 且理由带「用户拒绝」', r.allow === false && /用户拒绝/.test(r.note) && approvals() === 1, r.note);
}
{
  META({ isSubmit: true, isPayment: false });
  const { host, approvals } = mkHost({ tier: 'auto' });
  const r = await host.authorize({ name: 'browser_click', input: { id: 'e1_1_1' } });
  ok('提交类 + 自动档：不弹卡直接放行', r.allow === true && approvals() === 0 && /自动档放行/.test(r.note), r.note);
}
{
  META({ isSubmit: true });
  const { host, approvals } = mkHost({ tier: 'strict' });
  const r = await host.authorize({ name: 'browser_click', input: { id: 'e1_1_1' } });
  ok('提交类 + 严格档：必须确认', approvals() === 1 && r.allow === true, r.note);
}
{
  META({ isSubmit: true });
  const { host, approvals } = mkHost({ tier: 'standard', rule: 'allow' });
  const r = await host.authorize({ name: 'browser_click', input: { id: 'e1_1_1' } });
  ok('提交类 + 标准档 + 站点放行：不弹卡', approvals() === 0 && r.allow === true && /站点规则放行/.test(r.note), r.note);
}
{
  META({ isSubmit: true });
  const { host, approvals } = mkHost({ tier: 'auto', rule: 'block' });
  const r = await host.authorize({ name: 'browser_click', input: { id: 'e1_1_1' } });
  ok('站点规则禁止：自动档也拦', r.allow === false && approvals() === 0 && /禁止/.test(r.note), r.note);
}
{
  state.meta = { found: false, error: '元素不在当前快照里' };
  const { host, log } = mkHost();
  const r = await host.authorize({ name: 'browser_click', input: { id: 'gone' } });
  ok('读不到元信息：不放行也不弹卡', r.allow === false && /未执行/.test(r.note), r.note);
  ok('note 里带着底层真实原因（不是笼统的「无法读取」）', /元素不在当前快照里/.test(r.note), r.note);
  ok('并且留了一条 warning 日志', log.some((e) => e.level === 'warn'));
  META({});
}

// 双击 / 拖拽的门禁
{
  META({ isSubmit: false });
  const { host } = mkHost();
  ok('双击读类元素放行', (await host.authorize({ name: 'browser_double_click', input: { id: 'e1_1_1' } })) === true);
}
{
  META({ isSubmit: true, isPayment: false });
  const { host, approvals } = mkHost({ tier: 'strict' });
  const r = await host.authorize({ name: 'browser_double_click', input: { id: 'e1_1_1' } });
  ok('双击提交类按档位要确认', approvals() === 1 && r.allow === true, r.note);
}
{
  // 起点是普通元素，终点是「删除」区域 —— 按更严的一档走
  state.metaById = {
    a: { found: true, tag: 'div', label: '拖动项', isSubmit: false, isPayment: false, isPassword: false },
    b: { found: true, tag: 'div', label: '删除', isSubmit: true, isPayment: false, isPassword: false },
  };
  const { host, approvals } = mkHost({ tier: 'strict' });
  const r = await host.authorize({ name: 'browser_drag', input: { from: 'a', to: 'b' } });
  ok('拖拽取起点/终点里更严的档位（终点是删除 → 提交类）', approvals() === 1 && r.allow === true, r.note);

  const { host: hostAuto, approvals: approvalsAuto } = mkHost({ tier: 'auto' });
  const r2 = await hostAuto.authorize({ name: 'browser_drag', input: { from: 'a', to: 'b' } });
  ok('拖拽 + 自动档：提交类放行、不弹卡', approvalsAuto() === 0 && r2.allow === true && /自动档放行/.test(r2.note), r2.note);

  const { host: hostPay } = mkHost({ tier: 'auto', rule: 'allow' });
  state.metaById = { a: { found: true, tag: 'div', label: '拖动项' }, b: { found: true, tag: 'div', label: '立即支付', isPayment: true } };
  const r3 = await hostPay.authorize({ name: 'browser_drag', input: { from: 'a', to: 'b' } });
  ok('拖拽终点是支付类：自动档 + 站点放行也要确认', r3.allow === true && /用户已确认/.test(r3.note), r3.note);
  state.metaById = null;
}
{
  state.metaById = { ok1: { found: true, tag: 'div', label: '拖动项', isSubmit: false } };
  state.meta = { found: false, error: '元素不在当前快照里' };
  const { host } = mkHost();
  const r = await host.authorize({ name: 'browser_drag', input: { from: 'ok1', to: 'missing' } });
  ok('拖拽任一端读不到元信息：整体拒绝且带真实原因', r.allow === false && /未执行/.test(r.note) && /元素不在当前快照里/.test(r.note), r.note);
  state.metaById = null;
  META({});
}
// 按键带 id 时才按元素分级；右键/中键/长按/轨迹/滚轮本身不产生危险动作，不弹审批
{
  META({ isSubmit: true });
  const { host, approvals } = mkHost({ tier: 'strict' });
  const r = await host.authorize({ name: 'browser_press_key', input: { key: 'Enter', id: 'e1_1_1' } });
  ok('带 id 的按键按元素分级（提交类 → 确认）', approvals() === 1 && r.allow === true, r.note);
}
{
  META({ isSubmit: true });
  const { host } = mkHost({ tier: 'strict' });
  ok('不带 id 的按键直接放行（发给当前焦点，没有可判定元素）', (await host.authorize({ name: 'browser_press_key', input: { key: 'Escape' } })) === true);
}
{
  const { host, approvals } = mkHost({ tier: 'strict' });
  const r = await host.authorize({ name: 'browser_mouse', input: { action: 'right_click', id: 'e1_1_1' } });
  ok('右键/中键/长按本身不弹审批（后续 click 才拦）', r === true && approvals() === 0);
}

// 页面脚本执行（devtools_eval）：档位语义与「提交类」一致（2026-12-14 修：以前无条件弹卡）
{
  const { host, approvals } = mkHost({ tier: 'auto' });
  const r = await host.authorize({ name: 'devtools_eval', input: { expression: 'document.title' } });
  ok('devtools_eval + 自动档：不弹卡直接放行', r.allow === true && approvals() === 0 && /自动档放行/.test(r.note), r.note);
}
{
  const { host, approvals } = mkHost({ tier: 'standard', rule: 'allow' });
  const r = await host.authorize({ name: 'devtools_eval', input: { expression: 'document.title' } });
  ok('devtools_eval + 标准档 + 站点放行：不弹卡', r.allow === true && approvals() === 0 && /站点规则放行/.test(r.note), r.note);
}
{
  const { host, approvals, metas } = mkHost({ tier: 'strict' });
  const r = await host.authorize({ name: 'devtools_eval', input: { expression: 'document.querySelectorAll("a").length' } });
  ok('devtools_eval + 严格档：必须确认', approvals() === 1 && r.allow === true && /用户已确认/.test(r.note), r.note);
  ok('确认卡片带得出「在执行什么」（tag=页面脚本 + 表达式摘要）',
    metas[0] && metas[0].tag === '页面脚本' && /querySelectorAll/.test(String(metas[0].label)),
    JSON.stringify(metas[0]));
  ok('确认卡片写明类型（在页面里执行脚本）', metas[0] && metas[0].reason === '在页面里执行脚本', JSON.stringify(metas[0] && metas[0].reason));
}
{
  const { host, approvals } = mkHost({ tier: 'standard', rule: 'ask', approve: false });
  const r = await host.authorize({ name: 'devtools_eval', input: { expression: 'location.href' } });
  ok('devtools_eval + 标准档未放行 + 用户拒绝 → 不放行', r.allow === false && approvals() === 1 && /用户拒绝/.test(r.note), r.note);
}
{
  const { host, approvals } = mkHost({ tier: 'auto', rule: 'block' });
  const r = await host.authorize({ name: 'devtools_eval', input: { expression: '1' } });
  ok('devtools_eval + 站点规则禁止：自动档也拦（不弹卡）', r.allow === false && approvals() === 0 && /禁止/.test(r.note), r.note);
}
// 页面同源接口提交（page_request 非 GET）：确认卡片同样要写清目标是哪个接口
{
  const { host, approvals, metas } = mkHost({ tier: 'strict' });
  const r = await host.authorize({ name: 'page_request', input: { method: 'POST', url: '/aweme/v1/web/aweme/detail/' } });
  ok('page_request POST + 严格档：必须确认', approvals() === 1 && r.allow === true, r.note);
  ok('接口卡片带得出「提交的是什么」（tag=接口 + 方法与路径）',
    metas[0] && metas[0].tag === '接口' && /POST \/aweme/.test(String(metas[0].label)),
    JSON.stringify(metas[0]));
}
{
  const { host, approvals } = mkHost({ tier: 'auto' });
  const r = await host.authorize({ name: 'page_request', input: { method: 'POST', url: '/x' } });
  ok('page_request POST + 自动档：不弹卡（既有行为不回归）', r.allow === true && approvals() === 0, r.note);
}

// ── [3] callTab 的错误还原 ──
console.log('\n[3] callTab 错误还原');
{
  state.throwOn = 'error';
  const { host } = mkHost();
  let msg = '';
  try { await host.callTab(PAGE.clickElement, ['e1'], 7); } catch (e) { msg = e.message; }
  ok('受保护页面 → 友好提示', msg.includes('无法访问该页面'), msg);
  state.throwOn = 'undef';
  try { await host.callTab(PAGE.clickElement, ['e1'], 7); } catch (e) { msg = e.message; }
  ok('空结果 → 提示「没有返回结果」', /没有返回结果/.test(msg), msg);
  state.throwOn = 'errfield';
  try { await host.callTab(PAGE.clickElement, ['e1'], 7); } catch (e) { msg = e.message; }
  ok('{__err} → 原样还原成错误', msg === '页面还没快照', msg);

  state.dbg.length = 0;
  state.throwOn = 'error';
  try { await host.callTab(PAGE.clickElement, ['e1'], 7); } catch (_) {}
  ok('callTab 失败写一条 page/warn 调试日志（带函数名）',
    state.dbg.some((e) => e.kind === 'page' && e.level === 'warn' && /clickElement/.test(String(e.text))),
    JSON.stringify(state.dbg.map((e) => e.text)));
  state.dbg.length = 0;
  await host.callTab(PAGE.clickElement, ['e1'], 7).catch(() => {});
  state.throwOn = null;
  state.dbg.length = 0;
  await host.callTab(PAGE.clickElement, ['e1'], 7);
  ok('callTab 成功不记 page 日志（避免噪音）', state.dbg.filter((e) => e.kind === 'page').length === 0);
  state.throwOn = null;
}
{
  const { host } = mkHost();
  state.calls.length = 0;
  await host.callTab(PAGE.clickElement, ['e1'], 7, 12);
  const c = state.calls[state.calls.length - 1];
  ok('指定 frameId 时用 frameIds 注入', c && c.target.tabId === 7 && c.target.frameIds[0] === 12, JSON.stringify(c && c.target));
}

// ── [4] 快照合并与跨 frame 路由 ──
console.log('\n[4] 快照合并 / frame 路由');
const snapOf = (frameId, extra = {}) => ({
  frameId,
  result: {
    url: 'https://a.com/x', title: frameId === 0 ? 'A' : 'frame', scrolled: 0, pageHeight: 900, viewportHeight: 600,
    count: 1, mode: 'full', ids: ['e' + frameId + '_1_1'], elements: '[e' + frameId + '_1_1] button "按钮' + frameId + '"', text: '',
    ...extra,
  },
});
{
  state.snapshotFrames = [snapOf(0), snapOf(12)];
  const { host } = mkHost();
  const out = await host.snapshot('full');
  ok('列出框架数量与跨域标记', /内嵌框架：1 个/.test(out), (out.split('\n').find((l) => l.includes('内嵌框架')) || ''));
  ok('子 frame 的元素行带 [frame#12] 前缀', out.includes('[frame#12] [e12_1_1]'));
  ok('主 frame 的元素不带前缀', /^\[e0_1_1\]/m.test(out));
  ok('头部给出 frame 索引', /\[frame#12\] a\.com/.test(out), '');

  state.calls.length = 0;
  const metaBackup = state.meta;
  state.meta = { found: true, isSubmit: false };
  await host.authorize({ name: 'browser_click', input: { id: 'e12_1_1' } });
  const c = state.calls[state.calls.length - 1];
  ok('按 id 找回 frameId 并注入到那个 frame', c && c.target.frameIds && c.target.frameIds[0] === 12, JSON.stringify(c && c.target));
  state.meta = metaBackup;
}
{
  // 增量：子 frame 返回 newElements
  state.snapshotFrames = [
    { frameId: 0, result: { url: 'https://a.com/x', title: 'A', scrolled: 0, pageHeight: 900, viewportHeight: 600, count: 1, mode: 'delta', ids: [], newElements: '', newCount: 0, goneCount: 0, scrollChanged: false, heightChanged: false, text: '' } },
    { frameId: 12, result: { url: 'https://a.com/x', title: 'f', scrolled: 0, pageHeight: 900, viewportHeight: 600, count: 1, mode: 'delta', ids: [], newElements: '[e12_1_2] button "新按钮"', newCount: 1, goneCount: 0, scrollChanged: false, heightChanged: false, text: '' } },
  ];
  const { host } = mkHost();
  const out = await host.snapshot('auto');
  ok('增量：子 frame 的新元素也带前缀', out.includes('[frame#12] [e12_1_2]'), '');
  ok('增量：明确说明新增数量', /新增元素（1 个/.test(out), '');
}
{
  // 子 frame 第一次快照返回 full → 整体退回 full
  state.snapshotFrames = [
    { frameId: 0, result: { url: 'https://a.com/x', title: 'A', scrolled: 0, pageHeight: 900, viewportHeight: 600, count: 1, mode: 'delta', ids: [], newElements: '', newCount: 0, goneCount: 0, scrollChanged: false, heightChanged: false, text: '' } },
    snapOf(12),
  ];
  const { host } = makeHostAgain();
  state.calls.length = 0;
  const out = await host.snapshot('auto');
  ok('子 frame 首次返回 full 时整体重跑 full', state.calls.filter((c) => c.target.allFrames).length === 2, 'allFrames 调用 ' + state.calls.filter((c) => c.target.allFrames).length + ' 次');
  ok('最终输出是全量格式', /可交互元素（\d+ 个/.test(out), '');
}
function makeHostAgain() {
  const log = [];
  const host = CHROME_HOST.makeHost({ getSiteRule: () => 'ask', getTier: () => 'standard', requestApproval: async () => false, onLog: (e) => log.push(e) });
  return { host, log };
}
{
  // 超过 12 个 frame 时写明跳过数
  state.snapshotFrames = [snapOf(0), ...Array.from({ length: 15 }, (_, i) => snapOf(20 + i))];
  const { host } = makeHostAgain();
  const out = await host.snapshot('full');
  ok('超出上限的 frame 被写明跳过', /另有 3 个框架超出单次上限未扫描/.test(out), (out.split('\n').find((l) => l.includes('内嵌框架')) || '').slice(0, 80));
}

// ── [4b] id 失效：说清原因（iframe 重载） vs 补表重试（路由表被清） ──
console.log('\n[4b] id 失效的处理');
{
  state.snapshotFrames = [snapOf(0), snapOf(12)];
  const { host } = makeHostAgain();
  const click = host.tools.find((t) => t.name === 'browser_click');
  await host.snapshot('full'); // 建路由表

  // ① iframe 被替换：frameId 12 已经不存在。旧 id 带的是旧隔离世界的 token，扫也扫不回来 —— 必须说清下一步
  state.frameGone = { 12: 'No frame with id 12 in tab with id 7' };
  let msg = '';
  try { await click.run({ id: 'e12_1_1' }); } catch (e) { msg = String((e && e.message) || e); }
  state.frameGone = {};
  ok('旧 id 报可读错误（不是裸的 No frame with id）', /已经失效/.test(msg) && /browser_snapshot/.test(msg), msg.slice(0, 70));
  ok('错误里保留底层原因，排查时看得出是 frame 没了', /No frame with id 12/.test(msg), msg.slice(0, 110));

  // ② 路由表被清过（换过标签页）但元素所在的世界还活着 —— 补表后应当真的打过去
  await host.tools.find((t) => t.name === 'browser_switch_tab').run({ tabId: 7, focus: false });
  state.calls.length = 0;
  let out = '';
  try { out = String(await click.run({ id: 'e12_1_1' })); } catch (e) { out = 'ERR ' + ((e && e.message) || e); }
  const hits = state.calls.filter((c) => c.target.frameIds && c.target.frameIds[0] === 12);
  ok('路由表被清后补表找回 frame 并点击', hits.length > 0 && /已点击/.test(out), out.split('\n')[0]);
  ok('补表只在路由缺失时扫一次', state.calls.filter((c) => c.target.allFrames).length === 1, 'allFrames=' + state.calls.filter((c) => c.target.allFrames).length);
}

// ── [4c] 双击 / 拖拽：工具存在、同 frame 路由、跨 frame 拒绝 ──
console.log('\n[4c] 双击 / 拖拽');
{
  state.snapshotFrames = [snapOf(0), snapOf(12)];
  state.meta = { found: true, tag: 'button', isSubmit: false, isPayment: false, isPassword: false, label: '按钮' };
  const { host } = makeHostAgain();
  await host.snapshot('full');
  const dbl = host.tools.find((t) => t.name === 'browser_double_click');
  const drag = host.tools.find((t) => t.name === 'browser_drag');
  ok('新增 browser_double_click / browser_drag 工具', !!dbl && !!drag);

  state.calls.length = 0;
  const dblOut = String(await dbl.run({ id: 'e12_1_1', reason: 'test' }));
  const dblCall = state.calls.find((c) => c.func === PAGE.doubleClickElement);
  ok('双击按 id 路由到元素所在 frame', dblCall && dblCall.target.frameIds && dblCall.target.frameIds[0] === 12 && dblCall.args[0] === 'e12_1_1', JSON.stringify(dblCall && dblCall.target));
  ok('双击回报带元素标签', /已双击/.test(dblOut), dblOut.split('\n')[0]);

  state.calls.length = 0;
  const dragOut = String(await drag.run({ from: 'e12_1_1', to: 'e12_1_1', dx: 0, dy: 0, steps: 9 }));
  const dragCall = state.calls.find((c) => c.func === PAGE.dragElement);
  ok('拖拽按 from 的 frame 路由，并带上 to/dx/dy/steps', !!dragCall && dragCall.target.frameIds[0] === 12 && dragCall.args[0] === 'e12_1_1' && dragCall.args[1] === 'e12_1_1' && dragCall.args[4] === 9, JSON.stringify(dragCall && dragCall.args));
  ok('拖拽回报说明落点', /已拖动/.test(dragOut), dragOut.split('\n')[0]);

  // 不传 steps 时参数不能是 undefined —— chrome.scripting 的 args 序列化不了 undefined
  state.calls.length = 0;
  await drag.run({ from: 'e12_1_1', dx: 20 });
  const dragCall2 = state.calls.find((c) => c.func === PAGE.dragElement);
  ok('无 to 时补 null 占位、不传 steps 也用 null（undefined 过不了 executeScript）',
    !!dragCall2 && dragCall2.args.length === 6 && dragCall2.args[1] === null && dragCall2.args[4] === null && dragCall2.args.every((a) => a !== undefined),
    JSON.stringify(dragCall2 && dragCall2.args));

  // 跨 frame：坐标是 frame 局部的，合成事件做不到 —— 必须在注入前拒绝并说清
  state.calls.length = 0;
  let crossErr = '';
  try { await drag.run({ from: 'e0_1_1', to: 'e12_1_1' }); } catch (e) { crossErr = String((e && e.message) || e); }
  ok('跨 frame 拖拽被拒绝并列出各自 frame', /不在同一个 frame/.test(crossErr) && /frame#0/.test(crossErr) && /frame#12/.test(crossErr), crossErr.slice(0, 120));
  ok('跨 frame 时没有向页面注入拖拽事件', !state.calls.some((c) => c.func === PAGE.dragElement));

  let argErr = '';
  try { await drag.run({ from: 'e0_1_1' }); } catch (e) { argErr = String((e && e.message) || e); }
  ok('拖拽缺 to 且无位移时明确报错', /dx/.test(argErr) && /dy/.test(argErr), argErr);
}

// ── [4d] 悬停 / 鼠标手势 / 键盘 / 选区 ──
console.log('\n[4d] 悬停 / 鼠标手势 / 键盘 / 选区');
{
  state.snapshotFrames = [snapOf(0), snapOf(12)];
  state.meta = { found: true, tag: 'button', isSubmit: false, isPayment: false, isPassword: false, label: '按钮' };
  const { host } = makeHostAgain();
  await host.snapshot('full');
  const byName = (n) => host.tools.find((t) => t.name === n);
  ok('新增 browser_hover / browser_mouse / browser_press_key / browser_select_text',
    !!byName('browser_hover') && !!byName('browser_mouse') && !!byName('browser_press_key') && !!byName('browser_select_text'));
  ok('工具总数 24（17 旧 + 6 页面取数 + tab_record）', host.tools.length === 24, 'tools=' + host.tools.length);
  ok('新增 video_transcript / video_note，且都要求 url',
    !!byName('video_transcript') && !!byName('video_note')
    && byName('video_transcript').input_schema.required.includes('url')
    && byName('video_note').input_schema.required.includes('url'));
  ok('不加载 lib/douyin.js 时没有 save_note（条件注册）', !host.tools.some((t) => t.name === 'save_note'));

  state.calls.length = 0;
  const hov = String(await byName('browser_hover').run({ id: 'e12_1_1' }));
  const hovCall = state.calls.find((c) => c.func === PAGE.mouseGestureElement);
  ok('悬停按 id 路由到元素所在 frame，动作是 hover', !!hovCall && hovCall.target.frameIds[0] === 12 && hovCall.args[1] === 'hover', JSON.stringify(hovCall && hovCall.args));
  ok('悬停回报带确认', /已悬停/.test(hov), hov.split('\n')[0]);

  state.calls.length = 0;
  const rc = String(await byName('browser_mouse').run({ action: 'right_click', id: 'e12_1_1' }));
  const rcCall = state.calls.find((c) => c.func === PAGE.mouseGestureElement);
  ok('右键手势路由到 frame', !!rcCall && rcCall.target.frameIds[0] === 12 && rcCall.args[1] === 'right_click', JSON.stringify(rcCall && rcCall.args));
  ok('右键回报带确认', /已右键/.test(rc), rc.split('\n')[0]);

  state.calls.length = 0;
  const lp = String(await byName('browser_mouse').run({ action: 'long_press', id: 'e12_1_1', holdMs: 100 }));
  const lpActs = state.calls.filter((c) => c.func === PAGE.mouseGestureElement).map((c) => c.args[1]);
  ok('长按 = down → 等待 → up', lpActs[0] === 'down' && lpActs[1] === 'up', lpActs.join(' → '));
  ok('长按回报带时长', /已长按 .*100ms/.test(lp), lp.split('\n')[0]);

  state.calls.length = 0;
  const wh = String(await byName('browser_mouse').run({ action: 'wheel', id: 'e12_1_1', deltaY: 120, times: 2 }));
  const whCall = state.calls.find((c) => c.func === PAGE.mouseGestureElement);
  ok('滚轮把 delta/times 传给页面函数', !!whCall && whCall.args[1] === 'wheel' && whCall.args[2].deltaY === 120 && whCall.args[2].times === 2, JSON.stringify(whCall && whCall.args[2]));
  ok('滚轮回报说明容器滚动位置', /容器已滚动到 120px/.test(wh), wh);

  state.calls.length = 0;
  const ge = String(await byName('browser_mouse').run({ action: 'gesture', id: 'e12_1_1', shape: 'circle', radius: 30, steps: 20 }));
  const geCall = state.calls.find((c) => c.func === PAGE.mouseGestureElement);
  ok('轨迹手势把形状/半径/步数传给页面函数', !!geCall && geCall.args[2].shape === 'circle' && geCall.args[2].radius === 30 && geCall.args[2].steps === 20, JSON.stringify(geCall && geCall.args[2]));
  ok('轨迹手势回报画圈', /已画圈/.test(ge), ge.split('\n')[0]);

  let actErr = '';
  try { await byName('browser_mouse').run({ action: 'dance', id: 'e12_1_1' }); } catch (e) { actErr = String((e && e.message) || e); }
  ok('未知手势明确报错', /未知的鼠标手势/.test(actErr), actErr);

  state.calls.length = 0;
  const pk = String(await byName('browser_press_key').run({ key: 'esc', id: 'e12_1_1' }));
  const pkCall = state.calls.find((c) => c.func === PAGE.pressKeyOnElement);
  ok('按键按 id 路由到 frame，并归一化 Esc→Escape', !!pkCall && pkCall.target.frameIds[0] === 12 && pkCall.args[0] === 'e12_1_1' && pkCall.args[1] === 'Escape', JSON.stringify(pkCall && pkCall.args));
  ok('按键回报带键名', /Escape/.test(pk), pk.split('\n')[0]);

  state.calls.length = 0;
  await byName('browser_press_key').run({ key: 'Tab', modifiers: ['ctrl', 'shift', 'bogus'] });
  const pkNoId = state.calls.find((c) => c.func === PAGE.pressKeyOnElement);
  ok('不带 id 时直接在主 frame 按当前焦点键，修饰键被过滤', !!pkNoId && pkNoId.args[0] === null && pkNoId.args[1] === 'Tab' && pkNoId.args[2].join(',') === 'ctrl,shift', JSON.stringify(pkNoId && pkNoId.args));

  state.calls.length = 0;
  const st = String(await byName('browser_select_text').run({ id: 'e12_1_1', mode: 'word' }));
  const stCall = state.calls.find((c) => c.func === PAGE.selectTextInElement);
  ok('选区按 id 路由，单元素时 to 补 null', !!stCall && stCall.target.frameIds[0] === 12 && stCall.args[0] === 'e12_1_1' && stCall.args[1] === null && stCall.args[2] === 'word', JSON.stringify(stCall && stCall.args));
  ok('选区回报带模式与字数', /已选中 word（5 字）/.test(st), st);

  state.calls.length = 0;
  await byName('browser_drag').run({ from: 'e12_1_1', to: 'e12_1_1', modifiers: ['ctrl'] });
  const dgCall = state.calls.find((c) => c.func === PAGE.dragElement);
  ok('拖拽把修饰键传给页面函数', !!dgCall && dgCall.args[5].join(',') === 'ctrl', JSON.stringify(dgCall && dgCall.args));

  let crossSel = '';
  try { await byName('browser_select_text').run({ id: 'e0_1_1', to: 'e12_1_1', mode: 'range' }); } catch (e) { crossSel = String((e && e.message) || e); }
  ok('跨 frame 的区间选择被拒绝', /不在同一个 frame/.test(crossSel), crossSel.slice(0, 80));
}

// ── [4e] page_wait / page_dom：等待与 DOM 快照 ──
console.log('\n[4e] page_wait / page_dom');
{
  const { host } = makeHostAgain();
  const wait = host.tools.find((t) => t.name === 'page_wait');
  const dom = host.tools.find((t) => t.name === 'page_dom');
  ok('新增 page_wait / page_dom', !!wait && !!dom);

  state.calls.length = 0;
  const out = String(await wait.run({ selector: 'main', text: '完成', timeoutMs: 500, pollMs: 100 }));
  const c = state.calls.find((x) => x.func === PAGE.waitForPage);
  ok('page_wait 参数按顺序传（selector/text/expr/timeoutMs/pollMs）',
    !!c && c.args[0] === 'main' && c.args[1] === '完成' && c.args[2] === '' && c.args[3] === 500 && c.args[4] === 100,
    JSON.stringify(c && c.args));
  ok('page_wait 命中时回报等待时长', /条件已满足/.test(out) && /123ms/.test(out), out);
  ok('没有 expr 时不强行用 MAIN world', !!c && !c.world);

  state.calls.length = 0;
  await wait.run({ expr: 'window.ytcfg.data_' });
  const c2 = state.calls.find((x) => x.func === PAGE.waitForPage);
  ok('expr 去掉 window. 前缀并按 MAIN 注入', !!c2 && c2.args[2] === 'ytcfg.data_' && c2.world === 'MAIN', JSON.stringify(c2 && c2.args));

  state.calls.length = 0;
  let exprErr = '';
  try { await wait.run({ expr: 'document.querySelector("#a")' }); } catch (e) { exprErr = String((e && e.message) || e); }
  ok('表达式形式的 expr 被拒绝并解释清楚', /点分路径/.test(exprErr) && /new Function|不支持/.test(exprErr), exprErr.slice(0, 80));
  ok('非法 expr 没有注入页面', !state.calls.some((x) => x.func === PAGE.waitForPage));

  let emptyErr = '';
  try { await wait.run({}); } catch (e) { emptyErr = String((e && e.message) || e); }
  ok('三个条件都不给时明确报错', /selector \/ text \/ expr/.test(emptyErr), emptyErr);

  state.waitResult = { ok: false, waitedMs: 500, reason: '超时 500ms：等元素出现：.done' };
  const to = String(await wait.run({ selector: '.done', timeoutMs: 500 }));
  ok('超时给中文说明（写清还在等什么）', /没等到/.test(to) && /超时 500ms/.test(to) && /\.done/.test(to), to.split('\n')[0]);
  state.waitResult = null;

  state.calls.length = 0;
  const d = String(await dom.run({ selector: '#app', maxChars: 900, maxDepth: 3 }));
  const dc = state.calls.find((x) => x.func === PAGE.domSnapshot);
  ok('page_dom 传 selector / maxChars / maxDepth', !!dc && dc.args[0] === '#app' && dc.args[1] === 900 && dc.args[2] === 3, JSON.stringify(dc && dc.args));
  ok('page_dom 输出带行数/字符数', /DOM：2 行/.test(d) && /main/.test(d), d.split('\n')[0]);

  let domErr = '';
  try { await dom.run({}); } catch (e) { domErr = String((e && e.message) || e); }
  ok('page_dom 缺 selector 时明确报错', /page_dom 需要 selector/.test(domErr), domErr);
}

// ── [4f] debugTools：独立数组 + 开发者模式闸门 ──
console.log('\n[4f] debugTools（开发者模式才可见）');
{
  const { host } = makeHostAgain();
  const names = (host.debugTools || []).map((t) => t.name).sort();
  ok('debugTools 独立数组 5 个', JSON.stringify(names) === JSON.stringify(['debug_clear', 'debug_export', 'debug_log', 'debug_selftest', 'debug_timeline']), names.join(','));
  ok('基础 tools 里没有 debug_*（不进主列表）', !host.tools.some((t) => /^debug_/.test(t.name)));

  let closedErr = '';
  try { await host.debugTools.find((t) => t.name === 'debug_log').run({}); } catch (e) { closedErr = String((e && e.message) || e); }
  ok('开发者模式关时 debug_log 拒绝并说明去哪开', /开发者模式未开启/.test(closedErr), closedErr.slice(0, 60));

  const saved = [];
  const open = CHROME_HOST.makeHost({
    getDeveloperMode: () => true,
    saveNote: (t, f) => saved.push({ t: t, f: f }),
  });
  const rep = String(await open.debugTools.find((t) => t.name === 'debug_export').run({}));
  ok('debug_export 通过 saveNote 下载 debug-report-*.md',
    saved.length === 1 && /^debug-report-/.test(saved[0].f) && /已导出调试报告/.test(rep), saved[0] && saved[0].f);
  ok('报告含「自检 / 最近 200 条日志 / 统计」三节',
    /## 自检/.test(saved[0].t) && /## 最近 200 条日志/.test(saved[0].t) && /## 统计/.test(saved[0].t));
  ok('报告不出现 token 值（只写已配置/未配置）', !/Bearer /.test(saved[0].t));

  const st = String(await open.debugTools.find((t) => t.name === 'debug_selftest').run({}));
  ok('debug_selftest 逐项给 PASS/FAIL/SKIP 并汇总',
    /页面注入（snapshotPage）/.test(st) && /同源 page_request/.test(st) && /DevTools 桥（CDP）/.test(st)
    && /后端健康检查/.test(st) && /[0-9]+ PASS \/ [0-9]+ FAIL \/ [0-9]+ SKIP/.test(st), st.split('\n').pop());
  ok('未配后端时后端健康检查记 SKIP（不是 FAIL）', /- SKIP · 后端健康检查：未配置后端地址或 token/.test(st), '');
}

// ── [4g] 健康检查端点探测：先 /healthz，404/405 再 /health；两者都 404 = SKIP ──
// std: STD-158 | RFC 9110（2022）| 404/405 = 端点不存在，不等于后端不可用
console.log('\n[4g] 后端健康探测（/healthz → /health）');
{
  const mkOpen = () => CHROME_HOST.makeHost({
    getDeveloperMode: () => true,
    getSettings: () => ({ douyinBackend: 'https://api.example.com', douyinToken: 'tok' }),
  });
  const selftest = async () => String(await mkOpen().debugTools.find((t) => t.name === 'debug_selftest').run({}));
  const diag = async () => String(await mkOpen().tools.find((t) => t.name === 'self_diag').run({}));

  // ① 两个端点都 404 → SKIP（可读中文，不叫 FAIL）
  {
    const calls = [];
    const methods = [];
    sandbox.fetch = async (u, init) => { calls.push(u); methods.push(init && init.method); return { ok: false, status: 404 }; };
    const out = await selftest();
    ok('先探 /healthz、404 后探 /health',
      calls.length === 2 && calls[0] === 'https://api.example.com/healthz' && calls[1] === 'https://api.example.com/health',
      calls.join(' → '));
    // 实测后端 /healthz 只挂 GET（HEAD → 405）：探活必须用 GET，否则会把有健康检查的后端误报成没端点
    ok('探活用 GET（HEAD 会被 405 挡掉）', methods.join(',') === 'GET,GET', methods.join(','));
    ok('两个端点都 404 → 结果是 SKIP', /- SKIP · 后端健康检查：/.test(out), out.split('\n').find((l) => /后端健康检查/.test(l)));
    ok('文案含「未提供健康检查端点」', /后端可达，但未提供健康检查端点（\/healthz 404）/.test(out), '');
    ok('不把「没端点」记成 FAIL', !/- FAIL · 后端健康检查/.test(out), '');
  }

  // ② /healthz 200 → PASS，且不再探 /health
  {
    const calls = [];
    sandbox.fetch = async (u) => { calls.push(u); return { ok: true, status: 200 }; };
    const out = await selftest();
    ok('/healthz 200 → PASS', /- PASS · 后端健康检查：HTTP 200（\/healthz）/.test(out), '');
    ok('/healthz 通了就不再探 /health', calls.length === 1, calls.join(','));
  }

  // ③ /healthz 404 但 /health 200 → PASS（旧后端仍被认出来）
  {
    const calls = [];
    sandbox.fetch = async (u) => { calls.push(u); return u.endsWith('/healthz') ? { ok: false, status: 404 } : { ok: true, status: 200 }; };
    const out = await selftest();
    ok('/healthz 404 → /health 200 记 PASS', /- PASS · 后端健康检查：HTTP 200（\/health）/.test(out), '');
    ok('探了两个端点', calls.length === 2, calls.join(','));
  }

  // ④ 401 仍是 FAIL（认证问题不是「没端点」）
  {
    sandbox.fetch = async () => ({ ok: false, status: 401 });
    const out = await selftest();
    ok('401 → FAIL 且说明 token', /- FAIL · 后端健康检查：HTTP 401（token 可能不对）/.test(out), '');
  }

  // ⑤ 连不上 → FAIL（这时才是后端不可用）
  {
    sandbox.fetch = async () => { throw new Error('fetch failed'); };
    const out = await selftest();
    ok('连不上 → FAIL：连不上', /- FAIL · 后端健康检查：连不上/.test(out), '');
  }

  // ⑥ self_diag / debug_export 与 selftest 同一口径（diagLines 共用）
  {
    sandbox.fetch = async () => ({ ok: false, status: 404 });
    const out = await diag();
    ok('self_diag 也写「未提供健康检查端点」+ SKIP', /后端健康：SKIP：后端可达，但未提供健康检查端点（\/healthz 404）/.test(out),
      out.split('\n').find((l) => l.startsWith('后端健康')));
    ok('self_diag 后端健康行不含 FAIL', !/后端健康：FAIL/.test(out), '');

    sandbox.fetch = async () => ({ ok: true, status: 204 });
    const okOut = await diag();
    ok('self_diag 通时写「可达（HTTP 204）」', /后端健康：可达（HTTP 204（\/healthz））/.test(okOut),
      okOut.split('\n').find((l) => l.startsWith('后端健康')));

    const saved = [];
    sandbox.fetch = async () => ({ ok: false, status: 404 });
    const rep = String(await CHROME_HOST.makeHost({
      getDeveloperMode: () => true,
      getSettings: () => ({ douyinBackend: 'https://api.example.com', douyinToken: 'tok' }),
      saveNote: (t, f) => saved.push({ t, f }),
    }).debugTools.find((t) => t.name === 'debug_export').run({}));
    ok('debug_export 报告里同一口径', saved.length === 1 && /未提供健康检查端点/.test(saved[0].t), rep.split('\n')[0]);
  }

  delete sandbox.fetch;
}

// ── [5] 多窗口工具 ──
console.log('\n[5] 多窗口');
{
  const { host } = makeHostAgain();
  const list = host.tools.find((t) => t.name === 'browser_list_tabs');
  const out = String(await list.run({}));
  ok('list_tabs 按窗口分组并标出聚焦窗口', /共 \d+ 个窗口/.test(out) && /窗口 #1 · 当前聚焦/.test(out), out.split('\n')[0]);
  ok('list_tabs 标出操作目标', /操作目标在这个窗口/.test(out), '');
  const sw = host.tools.find((t) => t.name === 'browser_switch_tab');
  const back = String(await sw.run({ tabId: 7, focus: false }));
  ok('switch_tab 回报窗口号并说明后台接管', /窗口 #1/.test(back) && /后台接管/.test(back), back.split('\n')[0]);
}

// ── [6] tab_record：页面内录音（recordStart / recordPoll / recordStop，无需授权）──
console.log('\n[6] tab_record（页面内录音，无需授权）');
{
  const resetRec = () => {
    state.tabMuted = false;
    state.tabUpdates.length = 0;
    state.captureCalls.length = 0;
    state.captureError = '';
    state.recordPrep = null;
    state.recordProbeSeq = null;
    state.recordProbeIdx = 0;
    state.recordStart = null;
    state.pollSeq = null;
    state.pollIdx = 0;
    state.stopCalls = 0;
    state.calls.length = 0;
  };
  const B64 = (n) => Buffer.alloc(n).toString('base64');
  const POLL = (b64, bytes, extra) => Object.assign({
    ok: true, state: 'recording', base64: b64 || '', bytes: bytes || 0, done: false,
    mime: 'audio/webm;codecs=opus', currentTime: 0, duration: 60,
  }, extra || {});
  const DONE = (extra) => Object.assign(POLL('', 0), { state: 'stopped', done: true }, extra || {});
  const clock = () => {
    const sleeps = [];
    let now = 0;
    return {
      sleeps,
      now: () => now,
      sleep: async (ms) => { sleeps.push(ms); now += Number(ms) || 0; },
    };
  };
  const inj = (fn) => state.calls.filter((c) => c.func === fn);

  // ① 正常：两片 → 自己结束；全程不碰 tabCapture / 不动标签页 muted / 不调旧 offscreen 录音
  resetRec();
  {
    const t = clock();
    state.pollSeq = [POLL(B64(1024), 1024, { currentTime: 5 }), DONE({ base64: B64(1024), bytes: 1024, currentTime: 60 })];
    let legacyCalls = 0;
    const { host } = mkHost({ extra: {
      recordTab: async () => { legacyCalls++; return { bytes: 1 }; },
      sleep: t.sleep, now: t.now,
    } });
    const byName = (n) => host.tools.find((x) => x.name === n);
    ok('注册了 tab_record（进基础 tools，+1）', !!byName('tab_record'), 'tools=' + host.tools.length);
    ok('tab_record 无必填参数（tabId 缺省 = 当前操作标签）',
      Array.isArray(byName('tab_record').input_schema.required) && byName('tab_record').input_schema.required.length === 0);
    ok('描述写明实时 1x / rate 上限 2 / 与站点无关',
      /实时/.test(byName('tab_record').description) && /rate 最高 2/.test(byName('tab_record').description)
      && /站点/.test(byName('tab_record').description));
    ok('描述写明「无需任何授权」且不再以 tabCapture 为主路径',
      /无需任何授权/.test(byName('tab_record').description)
      && !/Chrome tabCapture \+ MediaRecorder/.test(byName('tab_record').description),
      byName('tab_record').description.slice(0, 40));

    const out = String(await byName('tab_record').run({}));
    ok('输出「已录制 N 秒 · KB · mime」，不打印 base64',
      out === '已录制 1 秒 · 2 KB · audio/webm;codecs=opus' && out.indexOf('base64') < 0, out);
    eq('recordStart 只调一次，rate=1', [inj(PAGE.recordStart).length, inj(PAGE.recordStart)[0].args[0]], [1, 1]);
    eq('每次轮询都要 1MiB 分片', inj(PAGE.recordPoll).map((c) => c.args[0]), [1048576, 1048576]);
    eq('finally 里 recordStop 只调一次（幂等）', state.stopCalls, 1);
    ok('三次注入都在 MAIN world（__DSH_REC 是 world 级全局）',
      inj(PAGE.recordStart).concat(inj(PAGE.recordPoll), inj(PAGE.recordStop)).every((c) => c.world === 'MAIN'),
      inj(PAGE.recordStart).concat(inj(PAGE.recordPoll)).map((c) => (c.func && c.func.name) + ':' + c.world).join(','));
    eq('全程不调用 chrome.tabCapture.getMediaStreamId', state.captureCalls.length, 0);
    eq('全程不动标签页 muted（页面内录制不需要）', state.tabUpdates.length, 0);
    eq('旧 offscreen 录音通道不再被调用（保留但默认不使用）', legacyCalls, 0);
    eq('每次轮询前只 sleep 一次（无残留定时器）', t.sleeps, [700, 700]);
    ok('没有任何一次注入新开定时器/轮询仍在跑', inj(PAGE.recordPoll).length === t.sleeps.length);
  }

  // ② 参数夹取：rate 3 → 2
  resetRec();
  {
    const t = clock();
    state.pollSeq = [DONE({ base64: B64(64), bytes: 64, currentTime: 60 })];
    const { host } = mkHost({ extra: { sleep: t.sleep, now: t.now } });
    await host.tools.find((x) => x.name === 'tab_record').run({ rate: 3 });
    eq('rate 夹到 2 后传给 recordStart', inj(PAGE.recordStart)[0].args[0], 2);
  }

  // ②b fromStart：显式 true 才从头录；默认不动用户当前播放位置
  resetRec();
  {
    const t = clock();
    state.pollSeq = [DONE({ base64: B64(64), bytes: 64, currentTime: 60 })];
    const { host } = mkHost({ extra: { sleep: t.sleep, now: t.now } });
    const tool = host.tools.find((x) => x.name === 'tab_record');
    ok('input_schema 提供 fromStart（boolean，非必填）',
      tool.input_schema.properties.fromStart.type === 'boolean'
      && tool.input_schema.required.indexOf('fromStart') < 0);
    await tool.run({ fromStart: true });
    eq('fromStart:true → recordStart 第 2 个参数 true', inj(PAGE.recordStart)[0].args[1], true);
    resetRec();
    state.pollSeq = [DONE({ base64: B64(64), bytes: 64, currentTime: 60 })];
    const t2 = clock();
    const { host: host2 } = mkHost({ extra: { sleep: t2.sleep, now: t2.now } });
    await host2.tools.find((x) => x.name === 'tab_record').run({});
    eq('默认 → recordStart 第 2 个参数 false', inj(PAGE.recordStart)[0].args[1], false);
  }

  // ③ 到 maxSeconds 收尾（视频没播完也不能挂死）
  resetRec();
  {
    const t = clock();
    state.recordStart = { ok: true, mime: 'audio/webm', duration: 600 };
    state.pollSeq = [POLL(B64(512), 512, { currentTime: 1 })];
    const { host } = mkHost({ extra: { sleep: t.sleep, now: t.now } });
    const out = String(await host.tools.find((x) => x.name === 'tab_record').run({ maxSeconds: 2 }));
    eq('maxSeconds=2 → 轮询 3 次（700/1400/2100ms）后停', inj(PAGE.recordPoll).length, 3);
    ok('按实际录制时长回报（约 2 秒），不冒充整段视频', /^已录制 2 秒/.test(out), out);
    eq('到点也照样 recordStop', state.stopCalls, 1);
  }

  // ④ 视频播完（currentTime ≥ duration-0.5）→ 立刻收尾
  resetRec();
  {
    const t = clock();
    state.recordStart = { ok: true, mime: 'audio/webm', duration: 60 };
    state.pollSeq = [POLL(B64(2048), 2048, { currentTime: 59.6, duration: 60 })];
    const { host } = mkHost({ extra: { sleep: t.sleep, now: t.now } });
    await host.tools.find((x) => x.name === 'tab_record').run({});
    eq('currentTime ≥ duration-0.5 → 第 1 次轮询就停', inj(PAGE.recordPoll).length, 1);
    eq('照样 recordStop', state.stopCalls, 1);
  }

  // ⑤ 超过 60MiB → 立刻停并如实报 upload-too-large（不静默截断当成功）
  resetRec();
  {
    const t = clock();
    state.recordStart = { ok: true, mime: 'audio/webm', duration: 3600 };
    state.pollSeq = [POLL('', 61 * 1024 * 1024, { currentTime: 10 })];
    const { host } = mkHost({ extra: { sleep: t.sleep, now: t.now } });
    let msg = '';
    try { await host.tools.find((x) => x.name === 'tab_record').run({}); } catch (e) { msg = String((e && e.message) || e); }
    ok('超过 60MiB → 中文「音频过大（>60MB）」', /音频过大（>60MB）/.test(msg), msg);
    eq('超限时只轮询一次就停', inj(PAGE.recordPoll).length, 1);
    eq('超限也释放页面录音', state.stopCalls, 1);
  }

  // ⑥ 页面侧 __err → 中文可归因（且一定释放录音）
  resetRec();
  {
    const cases = [
      ['no-video', /没有 <video> 元素/, /播放/],
      ['no-capture', /不支持 captureStream/, null],
      ['no-audio-track', /没有可用音轨/, null],
      ['no-recorder', /不支持 MediaRecorder/, null],
    ];
    for (const [code, re, extra] of cases) {
      resetRec();
      state.recordStart = { __err: code };
      const t = clock();
      const { host } = mkHost({ extra: { sleep: t.sleep, now: t.now } });
      let msg = '';
      try { await host.tools.find((x) => x.name === 'tab_record').run({}); } catch (e) { msg = String((e && e.message) || e); }
      ok(code + ' → 中文归因', re.test(msg) && (!extra || extra.test(msg)), msg.slice(0, 60));
      eq(code + ' → 不求 tabCapture 授权', state.captureCalls.length, 0);
      eq(code + ' → 仍调用 recordStop 释放页面状态', state.stopCalls, 1);
      eq(code + ' → 一次都不轮询', inj(PAGE.recordPoll).length, 0);
    }
  }

  // ⑦ 录到 0 字节 → 中文「没录到声音」（不冒充成功）
  resetRec();
  {
    const t = clock();
    state.pollSeq = [DONE()];
    const { host } = mkHost({ extra: { sleep: t.sleep, now: t.now } });
    let msg = '';
    try { await host.tools.find((x) => x.name === 'tab_record').run({}); } catch (e) { msg = String((e && e.message) || e); }
    ok('0 字节 → 中文「没录到声音 / 空的」', /没录到声音|空的/.test(msg), msg.slice(0, 60));
  }

  // ⑧ 页面录制自己结束（ended → recorder.stop → done）→ 正常返回，不多轮询
  resetRec();
  {
    const t = clock();
    state.pollSeq = [POLL(B64(4096), 4096, { currentTime: 30 }), DONE({ currentTime: 30 })];
    const { host } = mkHost({ extra: { sleep: t.sleep, now: t.now } });
    const out = String(await host.tools.find((x) => x.name === 'tab_record').run({}));
    eq('done:true 后立即收尾', inj(PAGE.recordPoll).length, 2);
    ok('回报 4KB', /· 4 KB ·/.test(out), out);
  }

  resetRec();
}


// ── [6b] 录音归因：开录失败码 + 0 字节三向（AC4）──
console.log('\n[6b] 录音归因：播放失败码 + 0 字节三向（AC4）');
{
  const resetRec = () => {
    state.tabMuted = false;
    state.tabUpdates.length = 0;
    state.captureCalls.length = 0;
    state.recordPrep = null;
    state.recordProbeSeq = null;
    state.recordProbeIdx = 0;
    state.recordStart = null;
    state.pollSeq = null;
    state.pollIdx = 0;
    state.stopCalls = 0;
    state.calls.length = 0;
  };
  const clock = () => {
    let now = 0;
    return { now: () => now, sleep: async (ms) => { now += Number(ms) || 0; } };
  };
  const DONE0 = () => ({
    ok: true, state: 'stopped', base64: '', bytes: 0, done: true,
    mime: 'audio/webm;codecs=opus', currentTime: 60, duration: 60,
  });
  /** 跑一次 tab_record，返回抛出的中文（成功则空串） */
  const run = async (patch) => {
    const p = patch || {};
    resetRec();
    if (Object.prototype.hasOwnProperty.call(p, 'recordStart')) state.recordStart = p.recordStart;
    state.pollSeq = p.poll || [DONE0()];
    const t = clock();
    const { host } = mkHost({ extra: { sleep: t.sleep, now: t.now } });
    let msg = '';
    try { await host.tools.find((x) => x.name === 'tab_record').run(p.input || {}); }
    catch (e) { msg = String((e && e.message) || e); }
    return msg;
  };
  const polls = () => state.calls.filter((c) => c.func === PAGE.recordPoll).length;

  // [6b.1] play() 被拒 → 中文可归因「自动播放」；不轮询；仍释放页面
  const m1 = await run({ recordStart: { __err: 'autoplay-blocked' } });
  ok('[6b.1] autoplay-blocked → 中文含「自动播放」+「下一步：」',
    /自动播放/.test(m1) && m1.indexOf('下一步：') >= 0, m1.slice(0, 70));
  eq('[6b.1] 开录失败 → 零轮询', polls(), 0);
  eq('[6b.1] 仍调用 recordStop 释放页面', state.stopCalls, 1);

  // [6b.2] play() 未拒但进度不动 → 与 [6b.1] 不同的可归因文案
  const m2 = await run({ recordStart: { __err: 'not-playing' } });
  ok('[6b.2] not-playing → 「没…播」语义且与 [6b.1] 文案不同',
    /没[^。]*播/.test(m2) && m2 !== m1 && m2.indexOf('下一步：') >= 0, m2.slice(0, 70));
  eq('[6b.2] 零轮询', polls(), 0);
  eq('[6b.2] recordStop 1 次', state.stopCalls, 1);

  // [6b.3] 三种 0 字节 → 三句互不相同，且「下一步」各自对应真因
  const z1 = await run({ recordStart: { ok: true, mime: 'audio/webm', duration: 60 } });
  const z2 = await run({ recordStart: { ok: true, mime: 'audio/webm', duration: 60, playingConfirmed: true, notBuffered: true } });
  const z3 = await run({ recordStart: { ok: true, mime: 'audio/webm', duration: 60, playingConfirmed: true } });
  ok('[6b.3] 三种 0 字节文案互不相同', new Set([z1, z2, z3]).size === 3, String(new Set([z1, z2, z3]).size));
  ok('[6b.3] 未确认在播 → 下一步指向「点播放」', z1.indexOf('点播放') >= 0, z1.slice(0, 60));
  ok('[6b.3] 开头未缓冲 → 下一步指向「缓冲」', z2.indexOf('缓冲') >= 0, z2.slice(0, 60));
  ok('[6b.3] 已确认在播且已缓冲 → 下一步指向「音量」', z3.indexOf('音量') >= 0, z3.slice(0, 60));
  // [6b.4] 既有 [6]⑦ 的措辞仍成立：三句都保留「没录到声音」
  ok('[6b.4] 三句 0 字节文案都保留「没录到声音」',
    [z1, z2, z3].every((m) => m.indexOf('没录到声音') >= 0));
  ok('[6b.4] 不再出现「可能刚开始就被停止」这一万能话术',
    [z1, z2, z3].every((m) => m.indexOf('可能刚开始就被停止') < 0));

  // [6b.5] 页面中途消失（page-gone）造成的 0 字节：不得复用三种「没录到声音」原因里的任何一句
  const z4 = await run({
    recordStart: { ok: true, mime: 'audio/webm', duration: 60, playingConfirmed: true },
    poll: [{ ok: false }],
  });
  ok('[6b.5] 页面消失 → 中文指向「页面」+「下一步：」，且与三种 0 字节文案互不相同',
    z4.indexOf('页面') >= 0 && z4.indexOf('下一步：') >= 0
    && new Set([z1, z2, z3, z4]).size === 4, z4.slice(0, 80));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

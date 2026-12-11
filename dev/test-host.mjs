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
  };
  const chrome = {
    tabs: {
      query: async () => [{ id: 7, active: true, windowId: 1, url: 'https://a.com/x', title: 'A' }],
      get: async (id) => ({ id, active: true, windowId: 1, url: 'https://a.com/x', title: 'A', status: 'complete' }),
      update: async () => ({}),
      create: async () => ({ id: 9, windowId: 1, url: 'https://a.com/new', title: 'new', status: 'complete' }),
      remove: async () => {},
    },
    windows: {
      getLastFocused: async () => ({ id: 1 }),
      getAll: async () => [{ id: 1, focused: true, tabs: [{ id: 7, index: 0, active: true, title: 'A', url: 'https://a.com/x' }] }],
      update: async () => ({}),
      get: async () => ({ id: 1 }),
    },
    scripting: {
      executeScript: async ({ target, func, args }) => {
        state.calls.push({ target, func, args });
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
        return [{ frameId, result: { ok: true } }];
      },
    },
  };
  return { chrome, state, PAGE };
}

async function loadHost() {
  const { chrome, state } = makeChromeStub();
  const sandbox = { console, chrome, PAGE, URL, setTimeout, clearTimeout, AbortController };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await readFile('lib/host-chrome.js', 'utf8'), sandbox);
  return { CHROME_HOST: sandbox.CHROME_HOST, state };
}

const { CHROME_HOST, state } = await loadHost();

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
  const host = CHROME_HOST.makeHost({
    getSiteRule: over.rule ? () => over.rule : () => 'ask',
    getTier: () => over.tier || 'standard',
    requestApproval: async () => {
      approvals++;
      return over.approve !== false;
    },
    onLog: (e) => log.push(e),
    ...over.extra,
  });
  return { host, log, approvals: () => approvals };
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
  ok('工具总数 17（11 旧 + 4 手势 + 2 视频）', host.tools.length === 17, 'tools=' + host.tools.length);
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

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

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
  typeIntoElement: function typeIntoElement() {},
  scrollPage: function scrollPage() {},
};

function makeChromeStub() {
  const state = {
    calls: [],
    meta: { found: true, tag: 'button', type: 'button', label: '提交订单', isSubmit: true, isPayment: false, isPassword: false },
    snapshotFrames: null,   // allFrames 的返回
    snapshotMain: null,     // 单帧 snapshotPage 的返回
    execError: null,        // 让 executeScript 抛错
    throwOn: null,          // 'error' | 'undef' | 'errfield'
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
      executeScript: async ({ target, func }) => {
        state.calls.push({ target, func });
        if (state.throwOn === 'error') throw new Error('Cannot access contents of url "chrome://extensions/"');
        const frameId = Array.isArray(target.frameIds) ? target.frameIds[0] : 0;
        if (state.throwOn === 'undef') return [{ frameId, result: undefined }];
        if (state.throwOn === 'errfield') return [{ frameId, result: { __err: '页面还没快照' } }];
        if (func === PAGE.elementMeta) return [{ frameId, result: state.meta }];
        if (func === PAGE.snapshotPage) {
          if (target.allFrames) return state.snapshotFrames || [{ frameId: 0, result: state.snapshotMain }];
          return [{ frameId, result: state.snapshotMain }];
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
  ok('并且留了一条 warning 日志', log.some((e) => e.level === 'warn'));
  META({});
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

// dev/test-douyin-collection.mjs — 抖音收藏夹 / 合集批量转笔记（douyin_collection）单测
// 用法: node dev/test-douyin-collection.mjs
//
// 覆盖 spec AC8 的七组：[1] 链接归一 [2] 进度合并/跳过 [3] 进度 key [4] 合集 md 组装
// [5] 熔断判定 [6] 页面枚举（假 DOM）[7] 工具层集成（宿主桩）。
// 不联网、不依赖真实站点、不读真实 chrome；沙箱只给浏览器内置对象 + 桩。
// std: STD-014 | 项目测试口径（测试即契约）| vm.createContext 载入 classic script + eq/ok + process.exit(失败即非 0)
// std: STD-001 | Chrome MV3 scripting.executeScript | [6] 锁自包含/只读，[7] 锁隔离世界注入与 __err 还原
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const ID1 = '7300000000000000001';
const ID2 = '7300000000000000002';
const ID3 = '7300000000000000003';
const ID4 = '7300000000000000004';
const LIST_URL = 'https://www.douyin.com/user/self?showTab=favorite_collection';

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  if (good) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)); }
};
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

const [douyinCode, pageCode, hostCode] = await Promise.all([
  readFile('lib/douyin.js', 'utf8'),
  readFile('lib/page-fns.js', 'utf8'),
  readFile('lib/host-chrome.js', 'utf8'),
]);

/** 纯函数层：沙箱只给 console / URL（不得依赖宿主对象） */
function loadPure() {
  const s = { console, URL };
  s.globalThis = s;
  vm.createContext(s);
  vm.runInContext(douyinCode, s);
  return s.DOUYIN;
}
const D = loadPure();
if (!D) throw new Error('lib/douyin.js 没挂载 g.DOUYIN');

/** 页面枚举：假 DOM；给 scrollTop 装 setter，模拟「每滚一轮就多出一批链接」 */
function pageEnv(cfg = {}) {
  const rounds = (cfg.rounds || []).slice();
  const anchors = [];
  let top = 0;
  const el = {
    scrollHeight: cfg.scrollHeight == null ? 1000 : cfg.scrollHeight,
    clientHeight: cfg.clientHeight == null ? 100 : cfg.clientHeight,
  };
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get() { return top; },
    set(v) {
      if (cfg.readonly) return; // 只读容器：赋值不生效 → 无法滚动
      top = v;
      const g = rounds.shift();
      if (g) for (const h of g) anchors.push({ getAttribute: () => h });
    },
  });
  const s = {
    console, URL, setTimeout, Promise,
    getComputedStyle: () => ({ overflowY: 'auto' }),
    document: { documentElement: el, scrollingElement: el, querySelectorAll: () => anchors.slice() },
    window: {},
    location: { pathname: '/user/self', search: '' },
  };
  s.globalThis = s;
  vm.createContext(s);
  vm.runInContext(pageCode, s);
  return s.PAGE;
}

const rawOf = (desc, id) => ({
  aweme_id: id || '', desc, author: { nickname: '作者' },
  statistics: { play_count: 2, digg_count: 1 }, images: [], create_time: '', music: { title: '' },
});
const infoOk = (id) => ({ ok: true, source: 'pathname', raw: rawOf('作品 ' + id, id), pageIdentity: { awemeId: id, source: 'pathname' } });
const infoErr = (msg) => ({ __err: msg });

/**
 * 工具层：宿主桩（tabs / scripting / storage 全部假）。
 * 虚拟时钟：30 条 × 1.5s 的真实等待会让 7 个新组跑到几分钟，这里让 setTimeout 只记录「请求了多少毫秒」
 * 并立刻回调、把虚拟时间推进同样的量。间隔断言因此仍按宿主自己的 Date.now 计算（Δ = 请求值），
 * 另配 state.sleeps 断言「宿主确实请求了 ≥1500ms 的等待」——不靠墙钟省事。
 */
async function loadCollectionHost(opts = {}) {
  const o = opts;
  const ids = o.listIds || [];
  const listUrl = o.listUrl || LIST_URL;
  const currentUrl = o.currentUrl !== undefined ? o.currentUrl : listUrl;
  const existing = o.existingTabs || [
    { id: 1, status: 'complete', url: currentUrl },
    ...ids.map((id, i) => ({ id: 20 + i, status: 'complete', url: 'https://www.douyin.com/video/' + id })),
  ];
  const store = o.store || {};
  if (o.seen) store['douyin:seen'] = o.seen;
  const state = { saved: [], removed: [], created: [], inject: [], removedKeys: [], set: [], logs: [], sleeps: [] };
  let vnow = Date.now();
  const clockNow = () => vnow;
  const realSetTimeout = setTimeout;
  const fakeSetTimeout = (fn, ms) => {
    const d = Number(ms) || 0;
    state.sleeps.push(d);
    return realSetTimeout(() => { vnow += d; fn(); }, 0);
  };
  const FakeDate = class extends Date {
    static now() { return vnow; }
  };
  const tabs = {
    query: async (q) => (q && q.active ? [{ id: 1 }] : existing),
    get: async (id) => {
      const hit = existing.find((t) => t.id === id);
      if (hit) return hit;
      const made = state.created.find((c) => c.id === id);
      if (made) return { id, status: 'complete', url: made.url };
      return { id, status: 'complete', url: currentUrl };
    },
    create: async (arg) => { const id = 100 + state.created.length; state.created.push({ id, url: arg.url, active: arg.active }); return { id }; },
    update: async () => ({}),
    remove: async (id) => { state.removed.push(id); },
  };
  const s = {
    console, URL, setTimeout: fakeSetTimeout, clearTimeout, AbortController, Date: FakeDate,
    fetch: async () => ({ url: '' }),
    chrome: {
      tabs,
      windows: { getLastFocused: async () => ({ id: 1 }), get: async () => ({ id: 1 }) },
      scripting: {
        executeScript: async (req) => {
          const name = req.func && req.func.name;
          state.inject.push({ name, id: req.args && req.args[0], tabId: req.target.tabId, world: req.world, at: clockNow() });
          if (name === 'douyinListIds') return [{ result: { ok: true, ids: ids.slice(), scanned: 1, atEnd: false, noNewRounds: 0, reason: '轮次上限' } }];
          if (name === 'douyinComments') return [{ result: { ok: true, comments: [], atBottom: true, hasArea: false, modal: false, login: false } }];
          if (name === 'douyinInfo') return [{ result: (o.infoFor ? o.infoFor(String(req.args[0])) : infoOk(String(req.args[0]))) }];
          return [{ result: { ok: true } }];
        },
      },
    },
  };
  if (o.storage !== false) {
    s.chrome.storage = {
      local: {
        get: async (k) => ({ [k]: store[k] }),
        set: async (obj) => { Object.assign(store, obj); state.set.push(obj); },
        remove: async (k) => { delete store[k]; state.removedKeys.push(k); },
      },
    };
  }
  s.globalThis = s;
  vm.createContext(s);
  for (const f of [douyinCode, pageCode, hostCode]) vm.runInContext(f, s);
  const host = s.CHROME_HOST.makeHost({
    saveNote: (md, name) => state.saved.push({ md, name }),
    onLog: (e) => state.logs.push(e),
  });
  const tool = host.tools.find((t) => t.name === 'douyin_collection');
  return { host, tool, state, store, now: clockNow };
}

const infoCalls = (state) => state.inject.filter((x) => x.name === 'douyinInfo');

console.log('\n[1] 链接归一：去重保序 / limit / 脏输入');
{
  eq('协议相对链接', D.normalizeListIds(['//www.douyin.com/video/' + ID1]), [ID1]);
  eq('绝对链接 + 裸 id + 重复只留首次', D.normalizeListIds(['https://www.douyin.com/video/' + ID1, ID2, '//www.douyin.com/video/' + ID2]), [ID1, ID2]);
  eq('limit=2 截断', D.normalizeListIds(['/video/' + ID1, '/video/' + ID2, '/video/' + ID3].map((x) => 'https://www.douyin.com' + x), 2), [ID1, ID2]);
  ok('limit=999 → 50', D.normalizeListIds(Array.from({ length: 60 }, (_, i) => '73000000000000000' + String(10 + i)), 999).length === 50);
  eq('limit=0 → 1', D.normalizeListIds([ID1, ID2], 0), [ID1]);
  eq('负 limit → 1', D.normalizeListIds([ID1, ID2], -5), [ID1]);
  eq('默认 limit=20', D.normalizeListIds(Array.from({ length: 30 }, (_, i) => '73000000000000000' + String(10 + i))).length, 20);
  eq('/user/ 链接 / 短 id / javascript: / null / {} 全部丢弃', D.normalizeListIds(['/user/x', 'https://www.douyin.com/video/123', 'javascript:void(0)', null, {}, 5, '']), []);
  eq('20 位 id 也认', D.normalizeListIds(['73000000000000000001']), ['73000000000000000001']);
  ok('脏输入不抛错', Array.isArray(D.normalizeListIds('not-an-array', 5)));
}

console.log('\n[2] 进度合并 / 跳过（幂等并集 + 容错）');
{
  const all = ['a', 'b', 'c'];
  eq('pendingIds 去掉已完成、保持顺序', D.pendingIds(all, { v: 1, done: ['b'] }), ['a', 'c']);
  eq('pendingIds(null) 全返回', D.pendingIds(all, null), all);
  eq('done 非数组 → 全返回', D.pendingIds(all, { done: 'x' }), all);
  eq('progress 是数组 → 当 done', D.pendingIds(all, ['a']), ['b', 'c']);
  const p1 = D.mergeProgress(null, ['a'], { url: 'u', at: 't1' });
  eq('首次合并', p1, { v: 1, url: 'u', done: ['a'], updatedAt: 't1' });
  const p2 = D.mergeProgress(p1, ['b', 'a'], { at: 't2' });
  eq('并集幂等 + 保持首次顺序', p2.done, ['a', 'b']);
  eq('版本仍 1 / 时间更新', [p2.v, p2.updatedAt], [1, 't2']);
  eq('空 ids 不改变 done', D.mergeProgress(p2, [], { at: 't3' }).done, ['a', 'b']);
  eq('垃圾 prev 容错', D.mergeProgress({ done: 'x' }, ['c'], {}).done, ['c']);
}

console.log('\n[3] 进度 key：同列表收敛、不同列表隔离、非抖音空');
{
  const base = 'https://www.douyin.com/user/self?showTab=favorite_collection';
  const noisy = 'https://www.douyin.com/user/self?modal_id=' + ID1 + '&from_tab_name=main&utm_source=share&showTab=favorite_collection';
  const reordered = 'https://www.douyin.com/user/self?showTab=favorite_collection&utm_medium=x&previous_page=app';
  const key = D.collectionKey(base);
  ok('key 形态 douyin:collection:<8hex>', /^douyin:collection:[0-9a-f]{8}$/.test(key), key);
  eq('modal_id / from_tab_name / utm / 参数顺序不影响', D.collectionKey(noisy), key);
  eq('previous_page 也不影响', D.collectionKey(reordered), key);
  ok('不同 pathname → 不同 key', D.collectionKey('https://www.douyin.com/user/other?showTab=favorite_collection') !== key);
  ok('不同 showTab → 不同 key', D.collectionKey('https://www.douyin.com/user/self?showTab=post') !== key);
  eq('非抖音 → 空', D.collectionKey('https://example.com/user/self?showTab=favorite_collection'), '');
  eq('空 / 垃圾 → 空', [D.collectionKey(''), D.collectionKey('foo'), D.collectionKey(null)], ['', '', '']);
  ok('normListUrl 不带协议', D.normListUrl(base).indexOf('://') < 0, D.normListUrl(base));
}

console.log('\n[4] 合集 md 组装（frontmatter / 目录 / 五字段 / 未完成 / 转义）');
{
  const infoA = { awemeId: ID1, title: '标题 A', author: '某某', tags: ['a', 'b'], stats: { play: 12000, digg: 300, comment: 12, collect: 8, share: 3 } };
  const infoB = { awemeId: ID2, title: '', author: '', tags: [], statsKnown: false };
  const doc = D.buildCollection({
    items: [{ info: infoA, comments: [{ text: '第一条评论' }] }, { info: infoB, comments: [], commentsReason: '评论区未加载' }],
    failures: [{ id: ID3, error: '被风控拦截：x' }],
    url: LIST_URL,
    fetchedAt: '2026-12-11',
    stopReason: '被风控拦截：x',
    untried: 2,
  });
  const md = doc.md;
  eq('frontmatter 恰好一对 ---', (md.match(/^---$/gm) || []).length, 2);
  ok('title 字段', md.indexOf('title: "合集 - 2条 - 2026-12-11"') >= 0);
  ok('collection_url 字段', md.indexOf('collection_url: "' + LIST_URL + '"') >= 0);
  ok('fetched 字段', md.indexOf('fetched: "2026-12-11"') >= 0);
  ok('count 是无引号整数', /^count: 2$/m.test(md));
  ok('source 字段', md.indexOf('source: "douyin-collection"') >= 0);
  ok('目录表头', md.indexOf('| # | 标题 | 作品 id |') >= 0);
  ok('目录行 1', md.indexOf('| 1 | 标题 A | ' + ID1 + ' |') >= 0);
  ok('目录行 2（空标题 → 抖音作品 <id>）', md.indexOf('| 2 | 抖音作品 ' + ID2 + ' | ' + ID2 + ' |') >= 0);
  ok('无话题占位', md.indexOf('（无话题）') >= 0);
  ok('statsKnown=false → 未取到', md.indexOf('- 数据：未取到') >= 0);
  ok('未知数据不写 0', md.indexOf('点赞 0') < 0 && md.indexOf('播放 0 ') < 0);
  ok('有评论 → N 条（最新：…）', md.indexOf('评论摘要：1 条（最新：第一条评论）') >= 0);
  ok('0 评论 → 带原因', md.indexOf('评论摘要：0 条（评论区未加载）') >= 0);
  const order = ['- 作者：', '- 数据：', '- 文案：', '- 话题：', '- 评论摘要：'].map((k) => md.indexOf(k));
  ok('五字段顺序固定', order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), JSON.stringify(order));
  ok('未完成小节', md.indexOf('## 未完成') >= 0);
  ok('失败逐条', md.indexOf('- ' + ID3 + '：被风控拦截：x') >= 0);
  ok('未尝试条数', md.indexOf('- （后续 2 条未尝试：被风控拦截：x）') >= 0);
  eq('count / missing / title / fileName', [doc.count, doc.missing, doc.title, doc.fileName], [2, 3, '合集 - 2条 - 2026-12-11', '合集 - 2条 - 2026-12-11.md']);
  const clean = D.buildCollection({ items: [{ info: infoA, comments: [] }], failures: [], url: LIST_URL, fetchedAt: '2026-12-11' });
  ok('无失败且无未尝试 → 不出现未完成小节', clean.md.indexOf('## 未完成') < 0);
  const piped = D.buildCollection({ items: [{ info: Object.assign({}, infoA, { title: 'a|b\nc' }), comments: [] }], failures: [], url: LIST_URL, fetchedAt: '2026-12-11' });
  ok('表格 | 转义 + 换行压单行', piped.md.indexOf('a\\|b c') >= 0 && piped.md.indexOf('## a|b c') >= 0);
}

console.log('\n[5] 熔断判定（风控 / 登录优先；连续 3）');
{
  const risk = D.breakerState(1, '被风控拦截：抖音返回了验证码');
  eq('风控 → stop/kind', [risk.stop, risk.kind], [true, 'risk']);
  ok('风控 reason 是中文且含关键词', /被风控拦截/.test(risk.reason) && !/[A-Za-z]{4,}/.test(risk.reason), risk.reason.slice(0, 24));
  const login = D.breakerState(1, '需要登录：这个抖音页面要求登录');
  eq('登录 → stop/kind', [login.stop, login.kind], [true, 'login']);
  const fail3 = D.breakerState(3, '页面结构变更：没在页面里找到作品数据');
  eq('连续 3 → stop/kind', [fail3.stop, fail3.kind], [true, 'fails']);
  eq('连续 2 不停', D.breakerState(2, '页面结构变更').stop, false);
  eq('单条普通失败不停', D.breakerState(1, '页面结构变更').stop, false);
  eq('空错误 + 0 次 → 不停', D.breakerState(0, undefined), { stop: false, kind: '', reason: '' });
}

console.log('\n[6] 页面枚举（假 DOM / 只读 / 停止条件）');
{
  const P = pageEnv({
    rounds: [
      ['//www.douyin.com/video/' + ID1, 'https://www.douyin.com/video/' + ID2],
      ['//www.douyin.com/video/' + ID1, '//www.douyin.com/video/' + ID3],
    ],
  });
  ok('PAGE.douyinListIds 是函数', typeof P.douyinListIds === 'function');
  ok('既有注入函数仍在', ['snapshotPage', 'clickElement', 'douyinInfo', 'douyinComments', 'youtubePlayer'].every((k) => typeof P[k] === 'function'));
  const r1 = await P.douyinListIds(20, { limit: 50, delayMs: 0 });
  eq('去重保序（文档顺序）', r1.ids, [ID1, ID2, ID3]);
  ok('返回形状', r1.ok === true && typeof r1.scanned === 'number' && typeof r1.atEnd === 'boolean' && typeof r1.reason === 'string');
  const r2 = await pageEnv({ rounds: [['//www.douyin.com/video/' + ID1, '//www.douyin.com/video/' + ID2]] }).douyinListIds(20, { limit: 2, delayMs: 0 });
  eq('limit 提前停 ids', r2.ids, [ID1, ID2]);
  eq('limit 提前停 reason', r2.reason, '达到上限');
  const r3 = await pageEnv({ scrollHeight: 300, rounds: [['//www.douyin.com/video/' + ID1]] }).douyinListIds(20, { delayMs: 0 });
  eq('已到底 ids', r3.ids, [ID1]);
  eq('已到底 reason/atEnd', [r3.reason, r3.atEnd], ['已到底', true]);
  const r4 = await pageEnv({ readonly: true }).douyinListIds(20, { delayMs: 0 });
  eq('无法滚动', r4.reason, '无法滚动');
  const noDoc = { console, URL, setTimeout, Promise };
  noDoc.globalThis = noDoc;
  vm.createContext(noDoc);
  vm.runInContext(pageCode, noDoc);
  const r5 = await noDoc.PAGE.douyinListIds(3, { delayMs: 0 });
  ok('无 document → __err', !!r5 && typeof r5.__err === 'string', r5 && r5.__err);
  const r6 = await pageEnv({}).douyinListIds(99, { delayMs: 0 });
  ok('maxScroll 夹 1..20', r6.scanned <= 20 && r6.scanned >= 1, 'scanned=' + r6.scanned);
  const src = String(P.douyinListIds);
  for (const bad of ['.click(', 'dispatchEvent(', 'innerHTML =', 'removeChild(']) ok('只读：源码不含 ' + bad, src.indexOf(bad) < 0);
  ok('源码不引用宿主对象（DOUYIN / PAGE）', src.indexOf('DOUYIN') < 0 && src.indexOf('PAGE') < 0);
}

console.log('\n[7] 工具层集成（宿主桩）');
{
  const schema = await loadCollectionHost({ listIds: [] });
  ok('douyin_collection 已注册', !!schema.tool);
  const p = schema.tool.input_schema.properties || {};
  eq('schema 六属性类型', [p.url && p.url.type, p.limit && p.limit.type, p.intervalMs && p.intervalMs.type,
    p.reset && p.reset.type, p.forgetSeen && p.forgetSeen.type, p.dedupe && p.dedupe.type],
  ['string', 'integer', 'integer', 'boolean', 'boolean', 'string']);
  ok('required 为空数组', Array.isArray(schema.tool.input_schema.required) && schema.tool.input_schema.required.length === 0);
  for (const w of ['默认不限量', '只读', '不点赞', '不收藏']) ok('描述含「' + w + '」', (schema.tool.description || '').indexOf(w) >= 0);
  ok('C2 limit 描述：默认不限量 / 0 = 不限 / 上限 500',
    /默认不限量/.test(p.limit.description) && /0 或省略 = 不限/.test(p.limit.description) && /上限 500/.test(p.limit.description));
  ok('C1 不再出现旧的「默认 20 条 / 上限 50」', !/默认 20 条/.test(schema.tool.description) && !/上限 50(?!0)/.test(p.limit.description));
  ok('reset 描述写明不动 douyin:seen', /douyin:seen/.test(p.reset.description));
  ok('dedupe 描述含 off 与全局去重', /off/.test(p.dedupe.description) && /全局去重/.test(p.dedupe.description));
  ok('intervalMs 描述默认/下限', /默认 2500/.test(p.intervalMs.description) && /下限 1500/.test(p.intervalMs.description));
}
{
  const { tool } = await loadCollectionHost({ listIds: [ID1], currentUrl: 'https://www.douyin.com/video/' + ID1 });
  let msg = '';
  try { await tool.run({}); } catch (e) { msg = String((e && e.message) || e); }
  ok('单作品页被拒（不是列表页）', /不是列表页/.test(msg), msg.slice(0, 40));
}
{
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2, ID3] });
  const report = await tool.run({});
  eq('saveNote 恰好一次', state.saved.length, 1);
  ok('文件名格式', /^合集 - 3条 - \d{4}-\d{2}-\d{2}\.md$/.test(state.saved[0].name), state.saved[0].name);
  const md = state.saved[0].md;
  eq('目录 + 3 个作品小节', (md.match(/^## /gm) || []).length, 4);
  ok('无未完成小节', md.indexOf('## 未完成') < 0);
  ok('摘要含成功/跳过/未尝试计数', /成功 3/.test(report) && /跳过 0/.test(report) && /未尝试 0/.test(report), report.split('\n')[1]);
  ok('每条都以规范作品页 url 入参', infoCalls(state).map((x) => x.id).join(',') === [ID1, ID2, ID3].join(','));
  eq('枚举注入在隔离世界（不带 world）', state.inject.filter((x) => x.name === 'douyinListIds').every((x) => !x.world), true);
}
{
  const { tool, state } = await loadCollectionHost({
    listIds: [ID1, ID2, ID3],
    infoFor: (id) => (id === ID2 ? infoErr('页面结构变更：没在页面里找到作品数据') : infoOk(id)),
  });
  await tool.run({});
  eq('单条失败仍保存', state.saved.length, 1);
  const md = state.saved[0].md;
  eq('目录 + 2 个成功小节 + 未完成', (md.match(/^## /gm) || []).length, 4);
  ok('未完成含第 2 条原因', md.indexOf('## 未完成') >= 0 && md.indexOf('- ' + ID2 + '：页面结构变更') >= 0);
}
{
  const { tool, state } = await loadCollectionHost({
    listIds: [ID1, ID2, ID3, ID4],
    infoFor: (id) => (id === ID2 ? infoErr('被风控拦截：抖音返回了验证码 / 安全验证 / 空数据（429）。') : infoOk(id)),
  });
  const report = await tool.run({});
  eq('风控后只尝试 2 条', infoCalls(state).length, 2);
  ok('第 3/4 条未尝试', infoCalls(state).every((x) => x.id === ID1 || x.id === ID2));
  const md = state.saved[0].md;
  ok('仍保存且写明未尝试条数', state.saved.length === 1 && md.indexOf('（后续 2 条未尝试：') >= 0);
  ok('摘要含停止原因', /停止原因：/.test(report) && /未尝试 2/.test(report), report.split('\n')[2]);
}
{
  const store = {};
  store[D.collectionKey(LIST_URL)] = { v: 1, done: [ID1, ID2], updatedAt: 't' };
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2, ID3], store });
  const report = await tool.run({});
  eq('续跑只抓第 3 条', infoCalls(state).map((x) => x.id), [ID3]);
  ok('摘要跳过数为 2', /跳过 2/.test(report));
  const again = await tool.run({});
  eq('第二次 0 次作品注入', infoCalls(state).length, 1);
  eq('第二次不写文件', state.saved.length, 1);
  ok('第二次摘要含全部已完成', /全部已完成/.test(again), again.split('\n')[0]);
}
{
  const store = {};
  const key = D.collectionKey(LIST_URL);
  store[key] = { v: 1, done: [ID1, ID2, ID3], updatedAt: 't' };
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2, ID3], store });
  await tool.run({ reset: true });
  ok('reset 先删进度 key', state.removedKeys.indexOf(key) >= 0);
  eq('reset 后全部重抓', infoCalls(state).length, 3);
}
{
  const { tool, state } = await loadCollectionHost({ listIds: [ID1], storage: false });
  const report = await tool.run({});
  eq('无 storage 仍保存成功', state.saved.length, 1);
  ok('摘要说明未保存进度', /未保存进度/.test(report));
}
{
  const { tool, state } = await loadCollectionHost({ listIds: [] });
  const report = await tool.run({});
  eq('无 ids 不写文件', state.saved.length, 0);
  ok('无 ids 明确说明没有作品链接', /作品链接/.test(report) || /没有/.test(report), report.split('\n')[0]);
}
{
  const reused = await loadCollectionHost({ listIds: [ID1, ID2] });
  await reused.tool.run({});
  eq('复用列表页：不关任何标签页', reused.state.removed, []);
  const created = await loadCollectionHost({
    listIds: [ID1, ID2],
    existingTabs: [{ id: 20, status: 'complete', url: 'https://www.douyin.com/video/' + ID1 }, { id: 21, status: 'complete', url: 'https://www.douyin.com/video/' + ID2 }],
  });
  await created.tool.run({});
  eq('新建列表页：只关自己创建的那一个', created.state.removed, [100]);
  eq('新建的列表页是后台静音（active:false）', created.state.created.filter((c) => c.url === LIST_URL).map((c) => c.active), [false]);
}
{
  const t0 = Date.now();
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2] });
  await tool.run({ intervalMs: 1500 });
  const times = infoCalls(state).map((x) => x.at);
  eq('串行：两次作品注入', times.length, 2);
  ok('间隔 ≥ intervalMs', times[1] - times[0] >= 1500, 'Δ=' + (times[1] - times[0]) + 'ms');
  ok('总时长可控（≤8s）', Date.now() - t0 < 8000);
}

console.log('\n[8] AC1 续跑推进：全量过滤后再取 limit');
{
  const ids30 = Array.from({ length: 30 }, (_, i) => '73000000000000000' + String(10 + i));
  ok('ids30 = 30 × 19–20 位', ids30.length === 30 && ids30.every((x) => /^\d{19,20}$/.test(x)));
  {
    const store = {};
    store[D.collectionKey(LIST_URL)] = { v: 1, done: ids30.slice(0, 20), updatedAt: 't' };
    const { tool, state } = await loadCollectionHost({ listIds: ids30, store });
    const report = await tool.run({});
    eq('T8-1 前 20 条已 done → 抓第 21–30 条', infoCalls(state).map((x) => x.id), ids30.slice(20));
    eq('T8-1 写 1 个文件', state.saved.length, 1);
    eq('T8-1 md = 目录 + 10 小节', (state.saved[0].md.match(/^## /gm) || []).length, 11);
    const line2 = report.split('\n')[1];
    ok('T8-1 摘要「成功 10」「跳过 20」', /成功 10/.test(line2) && /跳过 20/.test(line2), line2);
    // T8-2 再跑一次（此时 30 条全 done）
    const again = await tool.run({});
    eq('T8-2 再跑仍只有 10 次作品注入', infoCalls(state).length, 10);
    eq('T8-2 再跑不再写文件', state.saved.length, 1);
    const first = again.split('\n')[0];
    ok('T8-2 首行含「全部已完成」与「30 条」', /全部已完成/.test(first) && /30 条/.test(first), first);
  }
  {
    const { tool, state } = await loadCollectionHost({ listIds: ids30 });
    const report = await tool.run({});
    eq('C3 T8-3 无进度、limit 缺省 → 抓 30 条（默认不限量）', infoCalls(state).length, 30);
    eq('T8-3 写 1 个文件', state.saved.length, 1);
    eq('AC1.4 md = 目录 + 30 小节 → 31 个「## 」', (state.saved[0].md.match(/^## /gm) || []).length, 31);
    ok('C4 T8-3 limit 缺省时不再有「limit 外」行', !/limit 外/.test(report), report.split('\n').find((l) => l.indexOf('本次范围') >= 0));
    ok('T8-3 首行不是全部已完成', !/全部已完成/.test(report.split('\n')[0]));
  }
  {
    // C4 的反面：limit>0 时仍然给出「limit 外 K 条留待下次」
    const { tool, state } = await loadCollectionHost({ listIds: ids30 });
    const report = await tool.run({ limit: 5 });
    eq('C4 limit=5 → 只抓 5 条', infoCalls(state).length, 5);
    ok('C4 limit=5 摘要「limit 外 25 条留待下次」', /limit 外 25 条留待下次/.test(report), report.split('\n').find((l) => l.indexOf('本次范围') >= 0));
  }
  {
    const store = {};
    store[D.collectionKey(LIST_URL)] = { v: 1, done: [ID1, ID2], updatedAt: 't' };
    const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2, ID3], store });
    await tool.run({});
    eq('T8-4 待抓不足 limit（1 < 20）仍正常', infoCalls(state).map((x) => x.id), [ID3]);
    eq('T8-4 写 1 个文件', state.saved.length, 1);
  }
}

console.log('\n[9] AC2 工具层夹取：limit 的 0/负数 = 不限（不夹成 1）、intervalMs=0 → 1500');
{
  for (const lim of [0, -3]) {
    const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2, ID3] });
    await tool.run({ limit: lim });
    eq(`T9 C7 limit=${lim} → 不限（3 条全抓）`, infoCalls(state).length, 3);
  }
  for (const lim of [null, '', 'abc']) {
    const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2, ID3] });
    await tool.run({ limit: lim });
    eq(`T9 limit=${JSON.stringify(lim)}（非法/缺省）→ 不限（3 条）`, infoCalls(state).length, 3);
  }
  {
    const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2] });
    await tool.run({ intervalMs: 0 });
    const at = infoCalls(state).map((x) => x.at);
    const d = at[1] - at[0];
    ok('T9 intervalMs=0 → 夹到 1500（不回 2500）', d >= 1500 && d < 2400, 'Δ=' + d + 'ms');
    ok('T9 intervalMs 与 limit 不共用夹取：0 仍等 1500', state.sleeps.indexOf(1500) >= 0, JSON.stringify(state.sleeps));
  }
  {
    const two = await loadCollectionHost({ listIds: [ID1, ID2] });
    await two.tool.run({ limit: 20 });
    eq('T9 合法 limit=20 行为不变', infoCalls(two.state).length, 2);
    const three = await loadCollectionHost({ listIds: [ID1, ID2, ID3] });
    await three.tool.run({ limit: 999 });
    eq('T9 limit=999 只夹上界，3 条全抓', infoCalls(three.state).length, 3);
  }
}

console.log('\n[10] AC2 页面层夹取：maxScroll=0 / opts.limit=0 都是「不限」');
{
  const mkId = (n) => ('7000000000000000' + String(100 + n)).slice(0, 19);
  const fresh = () => Array.from({ length: 6 }, (_, r) =>
    Array.from({ length: 5 }, (_, i) => 'https://www.douyin.com/video/' + mkId(r * 5 + i)));
  const p0 = await pageEnv({ rounds: fresh() }).douyinListIds(0, { delayMs: 0 });
  eq('T10-1 C5 maxScroll=0 → 不限：跑到已到底（ids 30 条）', p0.ids.length, 30);
  eq('T10-1 C5 maxScroll=0 → reason/atEnd', [p0.reason, p0.atEnd], ['已到底', true]);
  ok('T10-1 C5 maxScroll=0 不是「只扫 1 轮」', p0.scanned > 1, 'scanned=' + p0.scanned);
  const p1 = await pageEnv({ rounds: fresh() }).douyinListIds(20, { limit: 0, delayMs: 0 });
  eq('T10-2 C6 opts.limit=0 → 不限（30 条全收）', p1.ids.length, 30);
  const p2 = await pageEnv({ rounds: fresh() }).douyinListIds(99, { delayMs: 0 });
  ok('T10-3 maxScroll=99 → 上界 20', p2.scanned <= 20 && p2.scanned >= 1, 'scanned=' + p2.scanned);
}

console.log('\n[11] AC3 空枚举文案 + AC4 失败码');
{
  const junk = ['/user/x', 'abc', 'javascript:void(0)'];
  const { tool, state } = await loadCollectionHost({ listIds: junk });
  const report = await tool.run({});
  eq('T11-1 原串非空但无合法 id → 首行', report.split('\n')[0], '没有从这个列表里枚举到作品（页面还没加载完或不是作品列表页）');
  ok('T11-1 首行不含「全部已完成」', report.split('\n')[0].indexOf('全部已完成') < 0);
  eq('T11-2 不写文件', state.saved.length, 0);
  eq('T11-2 不发任何作品注入', infoCalls(state).length, 0);
}
{
  const { tool, state } = await loadCollectionHost({ listIds: [] });
  const report = await tool.run({});
  ok('T11-3 空数组走旧分支', /这个列表页上没有枚举到作品链接/.test(report.split('\n')[0]), report.split('\n')[0]);
  eq('T11-3 不写文件', state.saved.length, 0);
}
{
  const runErr = async (opts, input) => {
    const { tool } = await loadCollectionHost(opts);
    try { await tool.run(input); return ''; } catch (e) { return String((e && e.message) || e); }
  };
  const notDouyin = await runErr({ listIds: [] }, { url: 'https://example.com/x' });
  ok('T11-4 非抖音域名 → 这不是抖音链接', /这不是抖音链接/.test(notDouyin), notDouyin.slice(0, 32));
  const noTab = await runErr({ listIds: [], currentUrl: '' }, {});
  ok('T11-4 无可用标签页 → 当前没有抖音标签页', /当前没有抖音标签页/.test(noTab), noTab.slice(0, 32));
  const single = await runErr({ currentUrl: 'https://www.douyin.com/video/' + ID1 }, {});
  ok('T11-4 单作品页 → 这是作品页，不是列表页', /这是作品页，不是列表页/.test(single), single.slice(0, 32));
}

// ── [12]–[18]：本次修复新增（默认不限量 / 全局去重 / 断点语义 / 输出 / 回报）──────────
const idN = (i) => '73000000000000000' + String(10 + i); // 19 位；i < 90
const padId = (i) => '7300000000000000' + String(i).padStart(3, '0'); // 19 位；i < 1000
const LIST_B = 'https://www.douyin.com/user/other?showTab=favorite_collection';
const ids30 = Array.from({ length: 30 }, (_, i) => idN(i));

console.log('\n[12] AC8① 默认不限量：30 条 + 前 20 已 done → 默认参数抓 10 条；无进度 → 30 条');
{
  const store = {};
  store[D.collectionKey(LIST_URL)] = { v: 1, done: ids30.slice(0, 20), updatedAt: 't' };
  const { tool, state } = await loadCollectionHost({ listIds: ids30, store });
  const report = await tool.run({});
  eq('前 20 已 done → 抓第 21–30 条', infoCalls(state).map((x) => x.id), ids30.slice(20));
  eq('写 1 个文件', state.saved.length, 1);
  eq('md = 目录 + 10 小节', (state.saved[0].md.match(/^## /gm) || []).length, 11);
  const line2 = report.split('\n')[1];
  ok('摘要「重复 0」「跳过 20」', /重复 0/.test(line2) && /跳过 20/.test(line2), line2);
}
{
  const { tool, state } = await loadCollectionHost({ listIds: ids30 });
  const report = await tool.run({});
  eq('无进度 + 默认参数 → 抓 30 条', infoCalls(state).length, 30);
  eq('写 1 个文件 + 31 个「## 」', [state.saved.length, (state.saved[0].md.match(/^## /gm) || []).length], [1, 31]);
  ok('摘要「成功 30」', /成功 30/.test(report.split('\n')[1]), report.split('\n')[1]);
}

console.log('\n[13] AC3 全局去重：索引形状 / 同列表再跑 0 条 / 跨列表同 id 被跳过');
{
  const ids5 = [ID1, ID2, ID3, ID4, idN(5)];
  const { tool, state, store } = await loadCollectionHost({ listIds: ids5 });
  await tool.run({});
  const seen = store['douyin:seen'];
  ok('写入 key douyin:seen', !!seen && typeof seen === 'object' && !Array.isArray(seen));
  const entry = seen && seen[ID1];
  ok('条目 = { title, fetchedAt(ISO UTC), listKey }',
    !!entry && typeof entry.title === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(entry.fetchedAt)
    && entry.listKey === D.collectionKey(LIST_URL), JSON.stringify(entry));
  eq('索引 5 条', Object.keys(seen || {}).length, 5);

  const before = infoCalls(state).length;
  const again = await tool.run({});
  eq('同列表再跑：0 次作品注入', infoCalls(state).length - before, 0);
  eq('同列表再跑：不写文件', state.saved.length, 1);
  ok('同列表再跑：首行「全部已完成」', /全部已完成/.test(again.split('\n')[0]), again.split('\n')[0]);

  const b = await loadCollectionHost({ listIds: [ID1, ID2], listUrl: LIST_B, seen });
  const rb = await b.tool.run({});
  eq('跨列表：0 次作品注入', infoCalls(b.state).length, 0);
  eq('跨列表：不写文件', b.state.saved.length, 0);
  ok('跨列表首行「跳过重复 2 条」', /跳过重复 2 条/.test(rb.split('\n')[0]), rb.split('\n')[0]);
  eq('listKey 溯源到第一次（列表 A）', b.store['douyin:seen'][ID1].listKey, D.collectionKey(LIST_URL));
}

console.log('\n[14] AC4 断点语义：reset 不动 seen / forgetSeen 不动进度 / 5000 上限 / 脏索引容错');
{
  const seen = { [ID1]: { title: 'T', fetchedAt: '2026-12-11T00:00:00Z', listKey: 'kA' } };
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2], seen });
  await tool.run({ reset: true });
  ok('reset 删除当前列表进度 key', state.removedKeys.indexOf(D.collectionKey(LIST_URL)) >= 0, JSON.stringify(state.removedKeys));
  eq('reset 不删 douyin:seen', state.removedKeys.indexOf('douyin:seen'), -1);
  eq('reset 后仍按索引跳过 ID1（只抓 ID2）', infoCalls(state).map((x) => x.id), [ID2]);
}
{
  const key = D.collectionKey(LIST_URL);
  const store = {
    [key]: { v: 1, done: [ID2], updatedAt: 't' },
    'douyin:seen': { [ID1]: { title: 'T', fetchedAt: '2026-12-11T00:00:00Z', listKey: 'kA' } },
  };
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2], store });
  await tool.run({ forgetSeen: true });
  ok('forgetSeen 删除 douyin:seen', state.removedKeys.indexOf('douyin:seen') >= 0, JSON.stringify(state.removedKeys));
  eq('forgetSeen 不删进度 key', state.removedKeys.indexOf(key), -1);
  eq('forgetSeen 后 ID1 重新抓（ID2 已完成不动）', infoCalls(state).map((x) => x.id), [ID1]);
}
{
  const key = D.collectionKey(LIST_URL);
  const store = {
    [key]: { v: 1, done: [ID1, ID2], updatedAt: 't' },
    'douyin:seen': { [ID1]: { title: 'T', fetchedAt: '2026-12-11T00:00:00Z', listKey: 'kA' } },
  };
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2], store });
  await tool.run({ forgetSeen: true, reset: true });
  ok('两者同传：两个 key 都被删（完全重来）',
    ['douyin:seen', key].every((k) => state.removedKeys.indexOf(k) >= 0), JSON.stringify(state.removedKeys));
  eq('两者同传：2 条全抓', infoCalls(state).length, 2);
}
{
  // F3：字符串 "false" 不得被 `!!` 当成 true —— reset / forgetSeen 都是破坏性操作（删进度 / 删去重索引）
  const key = D.collectionKey(LIST_URL);
  const store = {
    [key]: { v: 1, done: [ID1, ID2], updatedAt: 't' },
    'douyin:seen': { [ID1]: { title: 'T', fetchedAt: '2026-12-11T00:00:00Z', listKey: 'kA' } },
  };
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2], store });
  await tool.run({ reset: 'false', forgetSeen: 'false' });
  eq('字符串 "false" 不删任何 key（reset/forgetSeen 未开启）', state.removedKeys, []);
  eq('字符串 "false" 时仍按索引跳过 ID1 / 进度跳过 ID2（0 次注入）', infoCalls(state).length, 0);
}
{
  // 显式 true / 字符串 "true" 仍应生效（只收紧、不误伤）
  const key = D.collectionKey(LIST_URL);
  const store = {
    [key]: { v: 1, done: [ID2], updatedAt: 't' },
    'douyin:seen': { [ID1]: { title: 'T', fetchedAt: '2026-12-11T00:00:00Z', listKey: 'kA' } },
  };
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2], store });
  await tool.run({ forgetSeen: 'TRUE', reset: true });
  ok('字符串 "TRUE" 仍被认作 true（大小写不敏感）',
    ['douyin:seen', key].every((k) => state.removedKeys.indexOf(k) >= 0), JSON.stringify(state.removedKeys));
}
{
  const big = {};
  for (let i = 0; i < 5001; i++) {
    big['k' + i] = { title: 't' + i, fetchedAt: new Date(Date.UTC(2020, 0, 1) + i * 1000).toISOString(), listKey: 'k' };
  }
  const pruned = D.pruneSeen(big, 5000);
  eq('pruneSeen 5001 → 5000 条', Object.keys(pruned).length, 5000);
  ok('淘汰的是最旧一条（k0 没了，k5000 还在）',
    !Object.prototype.hasOwnProperty.call(pruned, 'k0') && Object.prototype.hasOwnProperty.call(pruned, 'k5000'));
  eq('pruneSeen(x, 0) → {}', D.pruneSeen(big, 0), {});
  eq('pruneSeen 缺省上限 5000', Object.keys(D.pruneSeen(big)).length, 5000);
}
{
  for (const bad of ['garbage', [1, 2, 3], { [ID1]: 'x' }]) {
    const { tool, state } = await loadCollectionHost({ listIds: [ID1], seen: bad });
    await tool.run({});
    eq('脏索引 ' + JSON.stringify(bad).slice(0, 10) + ' → 仍抓 1 条并写 1 文件',
      [infoCalls(state).length, state.saved.length], [1, 1]);
  }
}

console.log('\n[15] AC1/AC8④ limit 语义：0=不限 / 5 → 5 / 501 → 500 / 0.9 → 不限');
{
  for (const [lim, want] of [[0, 30], [5, 5], [0.9, 30], [-3, 30], [1, 1]]) {
    const { tool, state } = await loadCollectionHost({ listIds: ids30 });
    await tool.run({ limit: lim });
    eq(`limit=${JSON.stringify(lim)} → ${want} 条`, infoCalls(state).length, want);
  }
}
{
  const ids600 = Array.from({ length: 600 }, (_, i) => padId(i));
  const { tool, state } = await loadCollectionHost({ listIds: ids600 });
  const report = await tool.run({ limit: 501 });
  eq('limit=501 → 夹上界 500', infoCalls(state).length, 500);
  ok('摘要「limit 外 100 条留待下次」', /limit 外 100 条留待下次/.test(report));
}

console.log('\n[16] AC2 页面枚举：0=不限 / 连续 5 轮无新增 / 已到底 / 轮次硬上限');
{
  const staticStub = () => pageEnv({ scrollHeight: 100000 }); // 滚动生效但 DOM 不增长
  const r = await staticStub().douyinListIds(0, { delayMs: 0 });
  eq('静态桩：noNewRounds=5', r.noNewRounds, 5);
  eq('静态桩：reason', r.reason, '连续 5 轮无新增');
  eq('静态桩：scanned=5', r.scanned, 5);
  eq('静态桩：atEnd=false', r.atEnd, false);
  const r0 = await staticStub().douyinListIds(undefined, { delayMs: 0 });
  eq('maxScroll 缺省 = 不限（与 0 同）', [r0.reason, r0.scanned, r0.noNewRounds], ['连续 5 轮无新增', 5, 5]);

  const mk = (n) => ('7000000000000000' + String(100 + n)).slice(0, 19);
  const data = Array.from({ length: 6 }, (_, row) =>
    Array.from({ length: 5 }, (_, i) => 'https://www.douyin.com/video/' + mk(row * 5 + i)));
  const r6 = await pageEnv({ rounds: data }).douyinListIds(0, { delayMs: 0 });
  eq('6 屏到底：atEnd=true', r6.atEnd, true);
  eq('6 屏到底：reason', r6.reason, '已到底');
  eq('6 屏到底：ids = 全部 30 条', r6.ids.length, 30);
  eq('6 屏到底：noNewRounds=1', r6.noNewRounds, 1);

  const many = Array.from({ length: 25 }, (_, row) => ['https://www.douyin.com/video/' + mk(200 + row)]);
  const hi = await pageEnv({ rounds: many, scrollHeight: 100000 }).douyinListIds(99, { delayMs: 0 });
  eq('maxScroll=99 → 20 轮后停「轮次上限」', [hi.scanned, hi.reason], [20, '轮次上限']);
  const huge = Array.from({ length: 250 }, (_, row) => ['https://www.douyin.com/video/' + mk(400 + row)]);
  const cap = await pageEnv({ rounds: huge, scrollHeight: 100000 }).douyinListIds(0, { delayMs: 0 });
  eq('不限模式硬上限 200 轮', [cap.scanned, cap.reason], [200, '轮次上限']);
}

console.log('\n[17] AC5 合集 md：skipped_duplicates / 目录 / count / 文件名');
{
  const seen = {
    [ID1]: { title: '旧', fetchedAt: '2026-12-11T00:00:00Z', listKey: 'kA' },
    [ID2]: { title: '旧2', fetchedAt: '2026-12-11T00:00:00Z', listKey: 'kA' },
  };
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2, ID3, ID4], seen });
  const report = await tool.run({});
  const md = state.saved[0].md;
  eq('frontmatter 恰好一对 ---', (md.match(/^---$/gm) || []).length, 2);
  const fmKeys = md.split('\n').slice(1, 7).map((l) => l.split(':')[0]);
  eq('frontmatter 六字段顺序', fmKeys, ['title', 'collection_url', 'fetched', 'count', 'skipped_duplicates', 'source']);
  ok('skipped_duplicates 是无引号整数 2', /^skipped_duplicates: 2$/m.test(md));
  ok('count 是无引号整数 2', /^count: 2$/m.test(md));
  const fetched = (md.match(/^fetched: "(.+)"$/m) || [])[1];
  eq('文件名与 count / fetched 一致', state.saved[0].name, '合集 - 2条 - ' + fetched + '.md');
  eq('目录行数 = 去重后条数', (md.match(/^\| \d+ \|/gm) || []).length, 2);
  eq('## 小节 = 目录 + 2 小节', (md.match(/^## /gm) || []).length, 3);
  ok('摘要与 frontmatter 的重复数一致（跳过重复 2 条）', /跳过重复 2 条/.test(report));
}
{
  const doc = D.buildCollection({
    items: [{ info: { awemeId: ID1, title: 'A' } }, { info: { awemeId: ID1, title: 'A2' } }],
    skippedDuplicates: 2, url: LIST_URL, fetchedAt: '2026-12-11',
  });
  eq('纯函数：同 id 两条 → count 1', doc.count, 1);
  eq('纯函数：fileName 用去重后 count', doc.fileName, '合集 - 1条 - 2026-12-11.md');
  eq('纯函数：目录只 1 行', (doc.md.match(/^\| \d+ \|/gm) || []).length, 1);
  eq('纯函数：skipped_duplicates 传递', doc.skippedDuplicates, 2);
}

console.log('\n[18] AC7/AC6 回报：onLog 进度行 / 前 3 条错误 / dedupe:off / 无 storage / 节奏');
{
  const { tool, state } = await loadCollectionHost({ listIds: ids30 });
  const report = await tool.run({});
  eq('30 条 → 恰好 3 行进度（10/20/30）', state.logs.length, 3);
  const texts = state.logs.map((l) => l.text);
  ok('第 1 行含 已处理 10/30 与 成功/失败/跳过',
    /已处理 10\/30/.test(texts[0]) && /成功/.test(texts[0]) && /失败/.test(texts[0]) && /跳过/.test(texts[0]), texts[0]);
  ok('第 2/3 行含 20/30 与 30/30', /已处理 20\/30/.test(texts[1]) && /已处理 30\/30/.test(texts[2]), texts[2]);
  eq('走 notice/info 通道', [state.logs[0].type, state.logs[0].level], ['notice', 'info']);
  const lines = report.split('\n');
  eq('摘要行 1 = 成功/未完成/跳过/重复/未尝试',
    lines[1], '成功 30 · 未完成 0 · 跳过 0 · 重复 0 · 未尝试 0');
  ok('摘要行 2 = 进度行（无熔断时）', /^进度：/.test(lines[2]), lines[2]);
  ok('摘要含本次范围与列表来源', /^本次范围：/.test(lines[3]) && /^列表来源：/.test(lines[4]));
}
{
  const ids5 = [ID1, ID2, ID3, ID4, idN(5)];
  const { tool, state, store } = await loadCollectionHost({
    listIds: ids5,
    infoFor: () => infoErr('页面结构变更：没在页面里找到作品数据'),
  });
  const report = await tool.run({});
  eq('连续 3 条失败即停（3 次注入）', infoCalls(state).length, 3);
  const errLine = report.split('\n').find((l) => l.indexOf('前 3 条错误：') === 0) || '';
  eq('摘要「前 3 条错误」列 3 条', [errLine.split('；').length, errLine.indexOf(ID1) > 0], [3, true]);
  ok('摘要「未尝试 2」', /未尝试 2/.test(report), report.split('\n')[1]);
  eq('熔断时仍写 1 个文件', state.saved.length, 1);
  ok('md 里写「后续 2 条未尝试」', state.saved[0].md.indexOf('（后续 2 条未尝试：') >= 0);
  ok('失败条目不进索引（无 seen 或为空）',
    !store['douyin:seen'] || Object.keys(store['douyin:seen']).length === 0);
}
{
  const key = D.collectionKey(LIST_URL);
  const store = {
    [key]: { v: 1, done: [ID2], updatedAt: 't' },
    'douyin:seen': { [ID1]: { title: 'T', fetchedAt: '2026-12-11T00:00:00Z', listKey: 'kA' } },
  };
  const snapshot = JSON.stringify(store['douyin:seen']);
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2], store });
  const report = await tool.run({ dedupe: 'off' });
  eq('dedupe:off → ID1 不被索引跳过（进度仍生效：只抓 ID1）', infoCalls(state).map((x) => x.id), [ID1]);
  eq('dedupe:off → 索引原样不动', JSON.stringify(store['douyin:seen']), snapshot);
  ok('dedupe:off → 摘要无「跳过重复」/「去重：」', !/跳过重复/.test(report) && !/去重：/.test(report), report);
}
{
  const seen = { [ID1]: { title: 'T', fetchedAt: '2026-12-11T00:00:00Z', listKey: 'kA' } };
  const g = await loadCollectionHost({ listIds: [ID1, ID2], seen });
  await g.tool.run({ dedupe: 'GLOBAL' });
  eq('dedupe=GLOBAL（非 off）→ 仍全局去重（只抓 ID2）', infoCalls(g.state).map((x) => x.id), [ID2]);
}
{
  const { tool, state } = await loadCollectionHost({ listIds: [ID1, ID2], storage: false });
  const report = await tool.run({});
  eq('无 storage：仍写 1 个文件', state.saved.length, 1);
  ok('摘要含「去重索引未保存」', /去重索引未保存/.test(report));
  ok('摘要含「未保存进度」', /未保存进度/.test(report));
}
{
  const a = await loadCollectionHost({ listIds: [ID1, ID2] });
  await a.tool.run({});
  const at = infoCalls(a.state).map((x) => x.at);
  ok('默认间隔 Δ ≥ 2400（默认 2500）', at[1] - at[0] >= 2400, 'Δ=' + (at[1] - at[0]) + 'ms');
  ok('确实请求了等待（不是空转）', a.state.sleeps.length >= 1, JSON.stringify(a.state.sleeps));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

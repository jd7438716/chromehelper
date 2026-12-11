// dev/test-douyin-page.mjs — 抖音页面注入层（lib/page-fns.js#douyinInfo / #douyinComments）行为单测
// 用法: node dev/test-douyin-page.mjs
//
// 为什么单独一个文件：dev/test-douyin.mjs 只测纯函数层（spec AC1「覆盖且仅覆盖纯函数层」）；
// 而"登录墙 / 风控页 / 已删除页不能被当成作品交付"只依赖 DOM 形状，可以离线用假 document 锁死。
// 不联网、不依赖真实站点；沙箱只给浏览器内置对象（对齐 scripting.executeScript 的真实环境）。
// std: STD-014 | 项目测试口径（测试即契约）| vm.createContext 载入 classic script + eq/ok + process.exit(失败即非 0)
// std: STD-001 | Chrome MV3 scripting.executeScript | 注入函数自包含、失败 return {__err} 不 throw
// std: STD-004 | RFC 2119/8174 | AC4「不得用标题编造视频内容」：og:title 单独存在时必须判失败
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const code = await readFile('lib/page-fns.js', 'utf8');
const TARGET = '7300000000000000001';
const OTHER = '7300000000000000009';

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)); }
};
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

/** 构造一个只有浏览器内置对象的沙箱；document / window / location 可为 null（模拟"不在页面里"） */
function load({ document = null, window = null, location = null } = {}) {
  const s = { console, URL, decodeURIComponent, getComputedStyle: () => ({ overflowY: 'auto' }) };
  if (document) s.document = document;
  if (window) s.window = window;
  if (location) s.location = location;
  s.globalThis = s;
  vm.createContext(s);
  vm.runInContext(code, s);
  return s;
}

/** 载入「douyin.js + page-fns.js + host-chrome.js」三个 classic script，返回带 CHROME_HOST 的沙箱 */
async function loadHost({ tabs, executeScript, fetch = async () => ({ url: '' }) }) {
  const [hostCode, douyinCode] = await Promise.all([
    readFile('lib/host-chrome.js', 'utf8'),
    readFile('lib/douyin.js', 'utf8'),
  ]);
  const s = {
    console, URL, setTimeout, clearTimeout, AbortController, fetch,
    chrome: {
      tabs,
      windows: { getLastFocused: async () => ({ id: 1 }), get: async () => ({ id: 1 }) },
      scripting: { executeScript },
    },
  };
  s.globalThis = s;
  vm.createContext(s);
  for (const f of [douyinCode, code, hostCode]) vm.runInContext(f, s);
  return s;
}

/** 注入桩：作品数据 / 评论分别返回；req.target.tabId 交给调用方按页决定内容 */
const commentsStub = (ctx = {}) => [{ result: Object.assign({ ok: true, comments: [], atBottom: true, hasArea: false, modal: false, login: false }, ctx) }];
const infoStub = (raw, pageIdentity) => [{ result: { ok: true, source: 'dom', raw, pageIdentity } }];
const rawOf = (desc, extra = {}) => Object.assign({
  aweme_id: '', desc, author: { nickname: '' }, statistics: {}, images: [], create_time: '', music: { title: '' },
}, extra);

const el = (text) => ({ textContent: text });
const meta = (content) => ({ getAttribute: () => content });

/** doc: { '[选择器]': 文本 | node }；all: { '[选择器]': [node...] }；title: document.title（可见 DOM 富提取用例用） */
function mkDoc(doc, bodyText, all, title) {
  return {
    title,
    querySelector(sel) {
      if (!(sel in doc)) return null;
      const v = doc[sel];
      if (v === null) return null;
      return v && typeof v === 'object' ? v : el(v);
    },
    querySelectorAll(sel) { return (all && all[sel]) || []; },
    body: { innerText: bodyText, textContent: bodyText },
    documentElement: { scrollHeight: 0 },
  };
}
const noScrollWindow = { scrollBy() {}, innerHeight: 0 };

console.log('\n[1] 不在页面里：返回 {__err} 而不是 throw（注入契约）');
{
  const s = load();
  const r = s.PAGE.douyinInfo(TARGET);
  ok('douyinInfo 返回 {__err}', !!r && typeof r.__err === 'string', r && r.__err);
  const c = s.PAGE.douyinComments(20);
  ok('douyinComments 返回 {__err}', !!c && typeof c.__err === 'string', c && c.__err);
}

console.log('\n[2] 失败场景：登录墙 / 风控 / 已删除都不能被当成作品文案（F-1 blocker）');
{
  const login = load({
    document: mkDoc({ 'meta[property="og:title"]': meta('抖音 - 记录美好生活') }, '登录后查看 扫码登录'),
    window: noScrollWindow,
  }).PAGE.douyinInfo(TARGET);
  ok('登录墙 → __err 含「需要登录」', !!login && /需要登录/.test(login.__err || ''), login && login.__err);

  const risk = load({
    document: mkDoc({ 'meta[property="og:title"]': meta('抖音') }, '请完成验证 访问过于频繁'),
    window: noScrollWindow,
  }).PAGE.douyinInfo(TARGET);
  ok('风控页 → __err 含「被风控拦截」', !!risk && /被风控拦截/.test(risk.__err || ''), risk && risk.__err);

  const deleted = load({
    document: mkDoc({ 'meta[property="og:title"]': meta('某个推荐视频 - 抖音') }, '该作品已删除。猜你喜欢'),
    window: noScrollWindow,
  }).PAGE.douyinInfo(TARGET);
  ok('只有 og:title 的页面 → 不 ok', !deleted || deleted.ok !== true);
  ok('只有 og:title 时不许拿站点标题当文案', !(deleted && deleted.raw && deleted.raw.desc));
  ok('已删除页 → __err 含「页面结构变更」', !!deleted && /页面结构变更/.test(deleted.__err || ''), deleted && deleted.__err);
}

console.log('\n[3] DOM 兜底：只有真读到作品文案元素才算成功，且不自证身份');
{
  const r = load({
    document: mkDoc({
      '[data-e2e="video-desc"]': '真实文案第一行',
      '[data-e2e="video-author-name"]': '作者甲',
      'meta[property="og:title"]': meta('x'),
    }, ''),
    window: noScrollWindow,
  }).PAGE.douyinInfo(TARGET);
  eq('source=dom', r.source, 'dom');
  eq('文案来自 [data-e2e="video-desc"]', r.raw.desc, '真实文案第一行');
  eq('作者来自 video-author-name', r.raw.author.nickname, '作者甲');
  eq('不把请求 id 写进 raw（身份交给宿主按 URL 判）', r.raw.aweme_id, '');
}

console.log('\n[4] SSR 宽容读取 + 身份优先（F-2）—— 这里的 window 即「页面主世界」：宿主用 world:\'MAIN\' 注入，见 [7]');
{
  const w1 = { _ROUTER_DATA: { loaderData: {
    related: { aweme_list: [{ aweme_id: OTHER, desc: '别的作品' }] },
    detail: { aweme_detail: { aweme_id: TARGET, desc: '目标作品', statistics: { digg_count: 5 } } },
  } } };
  const r1 = load({ document: mkDoc({}, ''), window: w1 }).PAGE.douyinInfo(TARGET);
  eq('页面里有多个作品时返回请求的那个 id', r1.raw.aweme_id, TARGET);
  eq('返回请求那个作品的文案', r1.raw.desc, '目标作品');
  eq('source=router', r1.source, 'router');

  const w2 = { _ROUTER_DATA: { loaderData: {
    related: { aweme_list: [{ aweme_id: OTHER, desc: '别的作品' }] },
  } } };
  const r2 = load({ document: mkDoc({}, ''), window: w2 }).PAGE.douyinInfo(TARGET);
  eq('页面里只有别的作品时如实返回它的 id（交给宿主拒绝）', r2.raw.aweme_id, OTHER);
  ok('不会把请求 id 冒充成页面 id', r2.raw.aweme_id !== TARGET);

  // #[data] 容器未命中 + 字段缺失：不抛错，缺失字段给空值
  const r3 = load({
    document: mkDoc({ '#RENDER_DATA': encodeURIComponent(JSON.stringify({ x: { aweme_id: TARGET, desc: '' } })) }, ''),
    window: noScrollWindow,
  }).PAGE.douyinInfo(TARGET);
  ok('字段缺失时不抛错', !!r3 && typeof r3 === 'object');
}

console.log('\n[5] 评论：只读收集 / 去重 / 限额 / 无评论区不报错');
{
  const item = (author, text, likes) => ({
    textContent: (author || '') + (text || ''),
    querySelector(sel) {
      if (sel === '[data-e2e="comment-level-1"]') return text ? { textContent: text } : null;
      if (sel === '[data-e2e="comment-like-count"]') return likes ? { textContent: likes } : null;
      if (sel === 'a[href*="/user/"]' || sel === 'a') return author ? { textContent: author } : null;
      return null;
    },
  });
  const items = [
    item('甲', '第一条', '3'),
    item('甲', '第一条', '3'), // 去重
    item('乙', '第二条', ''),
  ];
  const doc = mkDoc({}, '', { '[data-e2e="comment-item"], [data-e2e="comment-item-v2"]': items });

  const r = load({ document: doc, window: noScrollWindow }).PAGE.douyinComments(20);
  ok('ok=true', r.ok === true);
  eq('去重后 2 条', r.comments.length, 2);
  eq('评论作者', r.comments[0].author, '甲');
  eq('评论文本', r.comments[0].text, '第一条');
  eq('点赞数按页面文本带出', r.comments[0].likes, '3');

  const limited = load({ document: doc, window: noScrollWindow }).PAGE.douyinComments(1);
  eq('limit 生效', limited.comments.length, 1);

  const none = load({ document: mkDoc({}, ''), window: noScrollWindow }).PAGE.douyinComments(20);
  eq('没有评论区 → 0 条', none.comments, []);
  eq('没有评论区 → atBottom=true', none.atBottom, true);
  ok('没有评论区不报错', !none.__err);
}

console.log('\n[6] PAGE 仍暴露既有注入函数（只加两个键，不覆盖）');
{
  const s = load();
  for (const k of ['snapshotPage', 'clickElement', 'youtubePlayer', 'youtubeCaptionText', 'douyinInfo', 'douyinComments']) {
    ok('PAGE.' + k + ' 是函数', typeof s.PAGE[k] === 'function');
  }
}

console.log('\n[7] 宿主注入必须走页面主世界（world=MAIN）—— 否则 SSR 分支是死代码（F-V1 blocker）');
{
  const [hostCode, douyinCode] = await Promise.all([
    readFile('lib/host-chrome.js', 'utf8'),
    readFile('lib/douyin.js', 'utf8'),
  ]);
  const calls = [];
  const chromeStub = {
    tabs: {
      query: async () => [],
      get: async () => ({ id: 9, status: 'complete', url: 'https://www.douyin.com/video/' + TARGET }),
      create: async () => ({ id: 9 }),
      update: async () => ({}),
      remove: async () => {},
    },
    windows: { getLastFocused: async () => ({ id: 1 }), get: async () => ({ id: 1 }) },
    scripting: {
      executeScript: async (req) => {
        calls.push(req);
        const fn = req.func && req.func.name;
        if (fn === 'douyinComments') return [{ result: { ok: true, comments: [], atBottom: true } }];
        return [{
          result: {
            ok: true,
            source: 'router',
            raw: { aweme_id: TARGET, desc: '主世界读到的文案', statistics: { digg_count: 3 } },
            debug: { containers: ['router:_ROUTER_DATA'], selectors: [], keys: ['loaderData'] },
          },
        }];
      },
    },
  };
  const s = { console, URL, chrome: chromeStub, setTimeout, clearTimeout, AbortController, fetch: async () => ({ url: '' }) };
  s.globalThis = s;
  vm.createContext(s);
  for (const f of [douyinCode, code, hostCode]) vm.runInContext(f, s);
  const host = s.CHROME_HOST.makeHost({});
  const tool = host.tools.find((x) => x.name === 'douyin_info');
  ok('douyin_info 已注册', !!tool);
  const report = await tool.run({ url: TARGET, comments: 1 });
  const infoCalls = calls.filter((c) => c.func && c.func.name === 'douyinInfo');
  ok('作品数据注入带 world=MAIN', infoCalls.length > 0 && infoCalls[0].world === 'MAIN', 'world=' + (infoCalls[0] && infoCalls[0].world));
  const commentCalls = calls.filter((c) => c.func && c.func.name === 'douyinComments');
  ok('评论注入仍在隔离世界（只读 DOM，不碰页面全局）', commentCalls.length > 0 && commentCalls.every((c) => !c.world));
  ok('报告用的是主世界读到的数据', /主世界读到的文案/.test(report));
  const dbgReport = await tool.run({ url: TARGET, comments: 1, mode: 'debug' });
  ok('mode=debug 时报告里写明注入世界 world=MAIN', /"world":"MAIN"/.test(dbgReport), 'debug');
}

console.log('\n[8] 页面身份提取：canonical > og:url > pathname > 空');
{
  const descDoc = (extra) => mkDoc(Object.assign({ '[data-e2e="video-desc"]': '身份测试文案' }, extra || {}), '');

  const rCanon = load({
    document: descDoc({
      'link[rel="canonical"]': { getAttribute: (n) => (n === 'href' ? `https://www.douyin.com/video/${TARGET}` : null) },
    }),
    window: noScrollWindow,
  }).PAGE.douyinInfo(TARGET);
  eq('canonical 命中 → source=canonical', rCanon.pageIdentity, { awemeId: TARGET, source: 'canonical' });

  const rOg = load({
    document: descDoc({ 'meta[property="og:url"]': meta(`https://www.douyin.com/video/${OTHER}`) }),
    window: noScrollWindow,
  }).PAGE.douyinInfo(TARGET);
  eq('仅 og:url → source=og:url', rOg.pageIdentity, { awemeId: OTHER, source: 'og:url' });

  const rPath = load({
    document: descDoc(),
    window: noScrollWindow,
    location: { href: `https://www.douyin.com/video/${TARGET}`, pathname: `/video/${TARGET}`, search: '' },
  }).PAGE.douyinInfo(TARGET);
  eq('仅 pathname → source=pathname', rPath.pageIdentity, { awemeId: TARGET, source: 'pathname' });

  const rNone = load({ document: descDoc(), window: noScrollWindow }).PAGE.douyinInfo(TARGET);
  eq('三种来源都没有 → 空身份', rNone.pageIdentity, { awemeId: '', source: '' });

  const rNote = load({
    document: descDoc(),
    window: noScrollWindow,
    location: { href: `https://www.douyin.com/note/${OTHER}`, pathname: `/note/${OTHER}`, search: '' },
  }).PAGE.douyinInfo(TARGET);
  eq('/note/<id> 也作为兼容身份', rNote.pageIdentity, { awemeId: OTHER, source: 'pathname' });
}

console.log('\n[9] 评论上下文：弹层页 ≠「没有评论区」');
{
  const modalCtx = load({
    document: mkDoc({}, ''),
    window: noScrollWindow,
    location: { href: `https://www.douyin.com/user/self?modal_id=${TARGET}`, pathname: '/user/self', search: `?modal_id=${TARGET}` },
  }).PAGE.douyinComments(20);
  eq('弹层页 → modal:true', modalCtx.modal, true);
  eq('弹层页无评论列表 → hasArea:false', modalCtx.hasArea, false);
  eq('弹层页评论 0 条仍是 ok', modalCtx.ok, true);

  const plainCtx = load({
    document: mkDoc({}, ''),
    window: noScrollWindow,
    location: { href: `https://www.douyin.com/video/${TARGET}`, pathname: `/video/${TARGET}`, search: '' },
  }).PAGE.douyinComments(20);
  eq('标准作品页 → modal:false', plainCtx.modal, false);
}

console.log('\n[10] AC5-1 双标签页：弹层页 B 永不被读取');
{
  const A = { id: 1, status: 'complete', discarded: false, url: `https://www.douyin.com/video/${TARGET}` };
  const B = { id: 2, status: 'complete', discarded: false, url: `https://www.douyin.com/user/self?modal_id=${TARGET}` };
  const hitTabs = [];
  let created = 0;
  const s = await loadHost({
    tabs: {
      query: async () => [A, B],
      get: async (id) => (id === 1 ? A : B),
      create: async () => { created++; return { id: 9 }; },
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      hitTabs.push(req.target.tabId);
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return infoStub(rawOf(req.target.tabId === 2 ? 'B 的内容不该出现' : 'A 的内容'), { awemeId: TARGET, source: 'pathname' });
    },
  });
  const tool = s.CHROME_HOST.makeHost({}).tools.find((x) => x.name === 'douyin_info');
  const report = await tool.run({ url: TARGET, comments: 1 });
  ok('只读 A（tab 1），从未打 B', hitTabs.length > 0 && hitTabs.every((id) => id === 1), 'tabs=' + hitTabs.join(','));
  ok('报告含 A 的内容', /A 的内容/.test(report));
  ok('报告不含 B 的内容', !/B 的内容/.test(report));
  eq('没有新开标签页', created, 0);
}

console.log('\n[11] AC5-2 DOM 兜底且无任何身份来源：报错且不落盘');
{
  const saved = [];
  const s = await loadHost({
    tabs: {
      query: async () => [],
      get: async () => ({ id: 9, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 9 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return infoStub(rawOf('兜底文案'), { awemeId: '', source: '' });
    },
  });
  const tool = s.CHROME_HOST.makeHost({ saveNote: (md, name) => saved.push(name) }).tools.find((x) => x.name === 'douyin_note');
  let msg = '';
  try { await tool.run({ url: TARGET }); } catch (e) { msg = String((e && e.message) || e); }
  ok('抛中文错误（含「无法确认页面显示的是请求的那个作品」）', /无法确认页面显示的是请求的那个作品/.test(msg), msg.slice(0, 60));
  eq('saveNote 未被调用', saved.length, 0);
}

console.log('\n[12] AC5-3 输入含 modal_id：只开规范作品页');
{
  const createdArgs = [];
  const s = await loadHost({
    tabs: {
      query: async () => [],
      get: async () => ({ id: 5, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async (arg) => { createdArgs.push(arg); return { id: 5 }; },
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return infoStub(rawOf('x'), { awemeId: TARGET, source: 'pathname' });
    },
  });
  const tool = s.CHROME_HOST.makeHost({}).tools.find((x) => x.name === 'douyin_info');
  await tool.run({ url: `https://www.douyin.com/user/self?modal_id=${TARGET}`, comments: 1 });
  eq('新建标签页用规范 url', createdArgs[0] && createdArgs[0].url, `https://www.douyin.com/video/${TARGET}`);
  eq('后台打开（active:false）', createdArgs[0] && createdArgs[0].active, false);
}

console.log('\n[13] AC5-4 文案/话题尾部开关词：端到端报告里消失');
{
  const s = await loadHost({
    tabs: {
      query: async () => [],
      get: async () => ({ id: 3, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 3 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return infoStub(rawOf('文案…展开 #网络工程师展开'), { awemeId: TARGET, source: 'pathname' });
    },
  });
  const tool = s.CHROME_HOST.makeHost({}).tools.find((x) => x.name === 'douyin_info');
  const report = await tool.run({ url: TARGET, comments: 1 });
  ok('报告文案去掉尾部「展开」', report.includes('文案：文案…'), '文案行');
  ok('报告话题清洗成 #网络工程师', report.includes('话题：#网络工程师') && !report.includes('网络工程师展开'));
}

console.log('\n[14] AC5-5 canonical 指向别的 id：报错且不落盘');
{
  const saved = [];
  const s = await loadHost({
    tabs: {
      query: async () => [],
      get: async () => ({ id: 7, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 7 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return infoStub(rawOf('被读到的别的内容'), { awemeId: OTHER, source: 'canonical' });
    },
  });
  const tool = s.CHROME_HOST.makeHost({ saveNote: (md) => saved.push(md) }).tools.find((x) => x.name === 'douyin_note');
  let msg = '';
  try { await tool.run({ url: TARGET }); } catch (e) { msg = String((e && e.message) || e); }
  ok('报 mismatch/unverified（可归因）', /不一致|无法确认/.test(msg), msg.slice(0, 60));
  eq('saveNote 未被调用', saved.length, 0);
  ok('错误文案不含被读到的内容', !/被读到的别的内容/.test(msg));
}

console.log('\n[15] AC3d 作者为空：douyin_info 报告写「未取到」');
{
  const s = await loadHost({
    tabs: {
      query: async () => [],
      get: async () => ({ id: 4, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 4 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return infoStub(rawOf('无作者文案'), { awemeId: TARGET, source: 'pathname' });
    },
  });
  const tool = s.CHROME_HOST.makeHost({}).tools.find((x) => x.name === 'douyin_info');
  const report = await tool.run({ url: TARGET, comments: 1 });
  ok('报告作者写「未取到」', report.includes('作者：未取到'));
  ok('报告作者不写「(未知)」', !report.includes('作者：(未知)'));
}

console.log('\n[16] AC5-1 无 SSR + 无 data-e2e + pathname 身份 → 可见 DOM 富提取（dom-title）');
{
  // 复现事故页：URL 身份可自证、document.title 是真实作品标题、话题/作者都是可见链接
  const TITLE = '如何制作2D水面 第二期 #2D水面制作后期干货分享 #游戏制作 #2d游戏 #独立游戏 - 抖音';
  const topics = ['#2D水面制作后期干货分享', '#游戏制作', '#2d游戏', '#独立游戏'].map((textContent) => ({ textContent }));
  const authorLink = { textContent: '迷有事', getAttribute: (n) => (n === 'href' ? '/user/MS4wLjABAAAAPBYOtest' : null) };
  const richDoc = (t) => mkDoc({}, '', { 'a[href*="/search/"]': topics, 'a[href*="/user/"]': [authorLink] }, t);
  const loc = { href: `https://www.douyin.com/video/${TARGET}`, pathname: `/video/${TARGET}`, search: '' };

  const r = load({ document: richDoc(TITLE), window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('ok=true（页面可读，不等于交付）', r.ok, true);
  eq('source=dom-title', r.source, 'dom-title');
  eq('desc=标题去掉尾部「 - 抖音」', r.raw.desc, TITLE.replace(' - 抖音', ''));
  eq('tags 4 个话题', r.raw.tags, ['2D水面制作后期干货分享', '游戏制作', '2d游戏', '独立游戏']);
  eq('作者取自用户链接', r.raw.author.nickname, '迷有事');
  eq('作者 uid 取自 /user/<sec_uid>', r.raw.author.uid, 'MS4wLjABAAAAPBYOtest');
  eq('统计不猜：raw.statistics 为空', r.raw.statistics, {});
  eq('不自证身份：raw.aweme_id 仍为空', r.raw.aweme_id, '');
  eq('标记来源 desc_source=title', r.raw.desc_source, 'title');
  eq('顶层 descSource=title', r.descSource, 'title');
  eq('身份来自 pathname', r.pageIdentity, { awemeId: TARGET, source: 'pathname' });
  ok('debug 记录实际用到的选择器', Array.isArray(r.debug.selectors) && r.debug.selectors.includes('document.title'));

  // 身份为空：不把 title 当文案（不越界），交宿主 unverified
  const noId = load({ document: richDoc(TITLE), window: noScrollWindow }).PAGE.douyinInfo(TARGET);
  eq('无身份来源 → source=dom-unverified', noId.source, 'dom-unverified');
  eq('无身份来源 → raw.desc 为空', noId.raw.desc, '');
  eq('无身份来源 → 不读话题/作者', [noId.raw.tags, noId.raw.author.nickname], [[], '']);

  // canonical 指向别的 id：同样不提取内容，交宿主 mismatch
  const otherDoc = richDoc(TITLE);
  otherDoc.querySelector = ((orig) => (sel) => (sel === 'link[rel="canonical"]'
    ? { getAttribute: (n) => (n === 'href' ? `https://www.douyin.com/video/${OTHER}` : null) }
    : orig(sel)))(otherDoc.querySelector);
  const mism = load({ document: otherDoc, window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('身份不一致 → source=dom-identity-mismatch', mism.source, 'dom-identity-mismatch');
  eq('身份不一致 → raw.desc 为空', mism.raw.desc, '');
  eq('身份不一致 → pageIdentity 指向别的 id', mism.pageIdentity, { awemeId: OTHER, source: 'canonical' });

  // 纯站点标题：即使身份匹配也不当文案（走 login/risk/structure）
  const siteOnly = load({ document: richDoc('抖音 - 记录美好生活'), window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  ok('纯站点标题不返回 title 文案', !(siteOnly && siteOnly.raw && siteOnly.raw.desc));
  ok('纯站点标题页落到结构变更（页面确实没内容）', !!(siteOnly && /页面结构变更/.test(siteOnly.__err || '')));
}

console.log('\n[17] AC5-2 宿主层：无身份来源（dom-unverified）→ 报错且不落盘');
{
  const saved = [];
  const s = await loadHost({
    tabs: {
      query: async () => [],
      get: async () => ({ id: 9, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 9 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return infoStub(rawOf(''), { awemeId: '', source: '' });
    },
  });
  const tool = s.CHROME_HOST.makeHost({ saveNote: (md, name) => saved.push(name) }).tools.find((x) => x.name === 'douyin_note');
  let msg = '';
  try { await tool.run({ url: TARGET }); } catch (e) { msg = String((e && e.message) || e); }
  ok('抛中文错误：无法确认页面显示的是请求的那个作品', /无法确认页面显示的是请求的那个作品/.test(msg), msg.slice(0, 60));
  eq('saveNote 未被调用', saved.length, 0);
}

console.log('\n[18] AC5-3 宿主层：canonical 指向别的 id（dom-identity-mismatch）→ mismatch 且不落盘');
{
  const saved = [];
  let infoCalls = 0;
  const s = await loadHost({
    tabs: {
      query: async () => [],
      get: async () => ({ id: 7, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 7 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      infoCalls++;
      // 第一次身份不一致 → 宿主换新页重读；重读仍不一致 → 必须报错
      return [{ result: { ok: true, source: 'dom-identity-mismatch', raw: rawOf('被读到的别的内容'), pageIdentity: { awemeId: OTHER, source: 'canonical' } } }];
    },
  });
  const tool = s.CHROME_HOST.makeHost({ saveNote: (md) => saved.push(md) }).tools.find((x) => x.name === 'douyin_note');
  let msg = '';
  try { await tool.run({ url: TARGET }); } catch (e) { msg = String((e && e.message) || e); }
  ok('报 mismatch（可归因中文）', /不一致|无法确认/.test(msg), msg.slice(0, 60));
  eq('saveNote 未被调用', saved.length, 0);
  ok('错误文案不含被读到的内容', !/被读到的别的内容/.test(msg));
  ok('身份不一致时会换新页重读一次', infoCalls >= 1, 'infoCalls=' + infoCalls);
}

console.log('\n[19] AC1 端到端：dom-title 兜底报告（4 话题 / 作者 / 统计写「未取到」）');
{
  const titleRaw = {
    aweme_id: '',
    desc: '如何制作2D水面 第二期',
    author: { nickname: '迷有事', uid: 'MS4wLjABAAAAPBYOtest' },
    statistics: {},
    images: [],
    create_time: '',
    music: { title: '' },
    tags: ['2D水面制作后期干货分享', '游戏制作', '2d游戏', '独立游戏'],
    desc_source: 'title',
  };
  const s = await loadHost({
    tabs: {
      query: async () => [],
      get: async () => ({ id: 3, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 3 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return [{ result: { ok: true, source: 'dom-title', raw: titleRaw, descSource: 'title', pageIdentity: { awemeId: TARGET, source: 'pathname' }, debug: { containers: [], selectors: ['document.title'], keys: [], descSource: 'title' } } }];
    },
  });
  const host = s.CHROME_HOST.makeHost({});
  const tool = host.tools.find((x) => x.name === 'douyin_info');
  const report = await tool.run({ url: TARGET, comments: 1 });
  ok('报告含 4 个话题', ['#2D水面制作后期干货分享', '#游戏制作', '#2d游戏', '#独立游戏'].every((t) => report.includes(t)), '话题行');
  ok('报告含作者「迷有事」', report.includes('作者：迷有事'));
  ok('统计写「未取到」而不是 0', report.includes('播放 未取到') && !report.includes('播放 0'), '数据行');
  ok('报告不再出现「页面结构变更」', !/页面结构变更/.test(report));
  const dbgReport = await tool.run({ url: TARGET, comments: 1, mode: 'debug' });
  ok('mode=debug 透传 descSource=title', /"descSource":"title"/.test(dbgReport), 'debug');
}

console.log('\n[20] 封面与图片白名单（页面层）');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面/DOM 上的图片地址同样过白名单，外域丢弃并计数
  // std: STD-001 | Chrome MV3 scripting.executeScript | 全部只读 getAttribute，不 throw
  const GOOD = 'https://p3-sign.douyinpic.com/poster.jpg';
  const IMG = 'https://p26.byteimg.com/title.jpg';
  const BAD = 'https://example.com/evil.jpg';
  const posterNode = (p) => ({ getAttribute: (n) => (n === 'poster' ? p : null) });
  const imgNode = (s) => ({ getAttribute: (n) => (n === 'src' ? s : null) });
  const docWith = (extra, all) => mkDoc(Object.assign({ '[data-e2e="video-desc"]': '文案' }, extra), '', all);

  const r1 = load({ document: docWith({ video: posterNode(GOOD) }), window: noScrollWindow }).PAGE.douyinInfo(TARGET);
  eq('video[poster]（白名单）→ raw.cover', r1.raw.cover, GOOD);
  eq('DOM 分支 images 仍为空数组', r1.raw.images, []);

  const r2 = load({ document: docWith({}, { img: [imgNode(IMG)] }), window: noScrollWindow }).PAGE.douyinInfo(TARGET);
  eq('无 poster 时取首个 img[src]', r2.raw.cover, IMG);

  const r3 = load({ document: docWith({}), window: noScrollWindow }).PAGE.douyinInfo(TARGET);
  eq('都没有 → 空串', r3.raw.cover, '');

  const r4 = load({ document: docWith({ video: posterNode(BAD) }), window: noScrollWindow }).PAGE.douyinInfo(TARGET);
  eq('外域 poster → 空串', r4.raw.cover, '');
  ok('外域 poster 计入 coverDropped', r4.debug.coverDropped >= 1, 'coverDropped=' + r4.debug.coverDropped);

  const w5 = { _ROUTER_DATA: { loaderData: { d: { aweme_detail: {
    aweme_id: TARGET, desc: '图文', images: [{ url_list: [GOOD] }, BAD, { url_list: [GOOD] }],
  } } } } };
  const r5 = load({ document: mkDoc({}, ''), window: w5 }).PAGE.douyinInfo(TARGET);
  eq('SSR images 只留白名单并按 URL 去重', r5.raw.images, [GOOD]);
  ok('SSR 外域图计入 imageDropped', r5.debug.imageDropped >= 1, 'imageDropped=' + r5.debug.imageDropped);
  ok('raw.images 是字符串数组', r5.raw.images.every((u) => typeof u === 'string'));
}

console.log('\n[17-host] 评论默认 30 / 参数夹取（运行时证据）');
{
  // 桩用 comments:[], atBottom:true → 单轮即停（不跑满 30 轮，测试不会被 sleep(350) 拖慢）
  const make = async () => {
    const calls = [];
    const s = await loadHost({
      tabs: {
        query: async () => [],
        get: async () => ({ id: 3, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
        create: async () => ({ id: 3 }),
        update: async () => ({}),
        remove: async () => {},
      },
      executeScript: async (req) => {
        if (req.func && req.func.name === 'douyinComments') { calls.push(req.args); return commentsStub(); }
        return infoStub(rawOf('默认值测试'), { awemeId: TARGET, source: 'pathname' });
      },
    });
    return { calls, tool: s.CHROME_HOST.makeHost({}).tools.find((x) => x.name === 'douyin_info') };
  };

  const a = await make();
  await a.tool.run({ url: TARGET });
  eq('省略 comments → 首轮注入 30', a.calls[0] && a.calls[0][0], 30);

  const b = await make();
  await b.tool.run({ url: TARGET, comments: 50 });
  eq('comments:50 → 50', b.calls[0] && b.calls[0][0], 50);

  const c = await make();
  await c.tool.run({ url: TARGET, comments: 0 });
  eq('comments:0 → 夹到 1', c.calls[0] && c.calls[0][0], 1);

  const d = await make();
  await d.tool.run({ url: TARGET, comments: 1 });
  eq('comments:1 → 1', d.calls[0] && d.calls[0][0], 1);

  const e = await make();
  await e.tool.run({ url: TARGET, comments: 999 });
  eq('comments:999 → 上限 50', e.calls[0] && e.calls[0][0], 50);

  // AC2.3（host 面）：页面层的丢弃计数必须出现在 mode:'debug' 的报告里（不静默吞掉）
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 被白名单拒绝的输入要可观测
  const s2 = await loadHost({
    tabs: {
      query: async () => [],
      get: async () => ({ id: 3, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 3 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return [{ result: {
        ok: true, source: 'dom', raw: rawOf('debug 透传'),
        pageIdentity: { awemeId: TARGET, source: 'pathname' },
        debug: { containers: [], selectors: [], imageDropped: 3, coverDropped: 2 },
      } }];
    },
  });
  const dbgTool = s2.CHROME_HOST.makeHost({}).tools.find((x) => x.name === 'douyin_info');
  const dbgOut = await dbgTool.run({ url: TARGET, comments: 1, mode: 'debug' });
  ok('mode:debug 报告含 imageDropped', /"imageDropped":3/.test(dbgOut), 'imageDropped');
  ok('mode:debug 报告含 coverDropped', /"coverDropped":2/.test(dbgOut), 'coverDropped');

  // AC2/AC4（M3）：页面层 statsFound 透传到宿主 debug；douyin_note 文件名用去话题短标题
  const statDenv = () => ({
    tabs: {
      query: async () => [],
      get: async () => ({ id: 3, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 3 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return [{ result: {
        ok: true,
        source: 'dom-title',
        raw: {
          aweme_id: '', desc: '如何制作2D水面 第二期 #a #b', author: { nickname: '迷有事', uid: 'MS4x' },
          statistics: { digg_count: 834 }, images: [], cover: '', create_time: '', music: { title: '' }, tags: ['a', 'b'],
        },
        pageIdentity: { awemeId: TARGET, source: 'pathname' },
        debug: { containers: [], selectors: [], statsFound: { digg: true, comment: false, collect: false, share: false } },
      } }];
    },
  });
  const s3 = await loadHost(statDenv());
  const statTool = s3.CHROME_HOST.makeHost({}).tools.find((x) => x.name === 'douyin_info');
  const statOut = await statTool.run({ url: TARGET, comments: 1, mode: 'debug' });
  ok('mode:debug 报告含 statsFound', /"statsFound":\{"digg":true/.test(statOut), 'statsFound');
  // verify F1：只解析到 digg 时，报告里其余项写「未取到」，不能写 0
  ok('mode:debug 报告部分统计缺失项写「未取到」', /数据：播放 未取到 · 点赞 834 · 评论 未取到 · 收藏 未取到 · 分享 未取到/.test(statOut), statOut.split('\n').find((l) => l.startsWith('数据：')));

  const savedNames = [];
  const s4 = await loadHost(statDenv());
  const noteTool = s4.CHROME_HOST.makeHost({ saveNote: (md, name) => savedNames.push(name) }).tools.find((x) => x.name === 'douyin_note');
  await noteTool.run({ url: TARGET });
  ok('douyin_note 文件名用短标题', !!savedNames[0] && savedNames[0].startsWith(`如何制作2D水面 第二期 - ${TARGET}`), savedNames[0]);
  ok('文件名不含 # 话题', !!savedNames[0] && !savedNames[0].includes('#'), savedNames[0]);

  // verify F8：空文案时 buildNote 标题回落「抖音 <id>」，文件名必须同源（不能是 slugify 的兜底 douyin - <id>）
  const emptyEnv = {
    tabs: {
      query: async () => [],
      get: async () => ({ id: 3, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 3 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return [{ result: {
        ok: true,
        source: 'dom-title',
        raw: {
          aweme_id: '', desc: '', author: { nickname: '迷有事' }, statistics: {},
          images: [], cover: '', create_time: '', music: { title: '' }, tags: [],
        },
        pageIdentity: { awemeId: TARGET, source: 'pathname' },
        debug: {},
      } }];
    },
  };
  const savedEmpty = [];
  const s5 = await loadHost(emptyEnv);
  const noteEmpty = s5.CHROME_HOST.makeHost({ saveNote: (md, name) => savedEmpty.push({ md, name }) }).tools.find((x) => x.name === 'douyin_note');
  await noteEmpty.run({ url: TARGET });
  ok('空文案：frontmatter 标题回落「抖音 <id>」', !!savedEmpty[0] && /title: "抖音 \d+"/.test(savedEmpty[0].md), savedEmpty[0] && savedEmpty[0].name);
  ok('空文案：文件名与标题同源', !!savedEmpty[0] && savedEmpty[0].name.startsWith(`抖音 ${TARGET} - `), savedEmpty[0] && savedEmpty[0].name);

  // verify F7：文案含独立 --- 行时，文件名必须与 frontmatter 标题同源（都走 noteTitle）
  const dashEnv = {
    tabs: {
      query: async () => [],
      get: async () => ({ id: 3, status: 'complete', url: `https://www.douyin.com/video/${TARGET}` }),
      create: async () => ({ id: 3 }),
      update: async () => ({}),
      remove: async () => {},
    },
    executeScript: async (req) => {
      if (req.func && req.func.name === 'douyinComments') return commentsStub();
      return [{ result: {
        ok: true,
        source: 'dom-title',
        raw: rawOf('第一段\n---\n第二段 #话题'),
        pageIdentity: { awemeId: TARGET, source: 'pathname' },
        debug: {},
      } }];
    },
  };
  const savedDash = [];
  const s6 = await loadHost(dashEnv);
  const noteDash = s6.CHROME_HOST.makeHost({ saveNote: (md, name) => savedDash.push({ md, name }) }).tools.find((x) => x.name === 'douyin_note');
  await noteDash.run({ url: TARGET });
  const dashTitle = savedDash[0] ? (savedDash[0].md.match(/^title: "(.*)"$/m) || [])[1] : '';
  ok('--- 边界：文件名与 frontmatter 标题同源', !!savedDash[0] && !!dashTitle && savedDash[0].name.startsWith(`${dashTitle} - `), savedDash[0] && savedDash[0].name);
}

console.log('\n[21] 评论注入只读（静态源码断言）');
{
  // std: STD-006 | OWASP Top 10 2021 A03 | 只读 DOM 文本；不点击、不派发事件、不 innerHTML / document.write
  const from = code.indexOf('function douyinComments(');
  const to = code.indexOf('function douyinListIds(');
  ok('能截到 douyinComments 片段', from >= 0 && to > from, `${from} → ${to}`);
  // 去掉注释行再断言：注释里描述「不得 innerHTML」不算违规，断言只看可执行代码
  const body = (from >= 0 && to > from ? code.slice(from, to) : '')
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
    })
    .join('\n');
  ok('不点「展开更多回复」：片段无 .click(', !body.includes('.click('));
  ok('片段无 dispatchEvent(', !body.includes('dispatchEvent('));
  ok('片段不写 innerHTML', !body.includes('innerHTML'));
  ok('片段不用 document.write', !body.includes('document.write'));
}

console.log('\n[22] 作者排除站点导航 self（AC1）');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 导航「我的 / 我的主页」(/user/self) 一律不是作品作者
  const navSelf = { textContent: '我的', getAttribute: (n) => (n === 'href' ? '/user/self' : null) };
  const navSelf2 = { textContent: '我的主页', getAttribute: (n) => (n === 'href' ? '/user/self' : null) };
  const realAuthor = { textContent: '迷有事', getAttribute: (n) => (n === 'href' ? '/user/MS4wLjABAAAAPBYOtest' : null) };
  const TITLE = '如何制作2D水面 第二期 #游戏制作';
  const doc = mkDoc({}, '', { 'a[href*="/user/"]': [navSelf, navSelf2, realAuthor] }, TITLE);
  const loc = { href: `https://www.douyin.com/video/${TARGET}`, pathname: `/video/${TARGET}`, search: '' };
  const r = load({ document: doc, window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('导航 self 链在前仍取真实作者', r.raw.author.nickname, '迷有事');
  ok('作者 uid 以 MS4 开头', /^MS4/.test(r.raw.author.uid || ''), r.raw.author.uid);
  ok('author uid 不为 self', r.raw.author.uid !== 'self');

  // verify F2：作者名节点（data-e2e）命中时也必须拿到 sec_uid（不能是空串）
  const nameEl = { textContent: '迷有事', getAttribute: () => null, querySelector: () => null };
  const doc2 = mkDoc({ '[data-e2e="video-desc"]': '文案', '[data-e2e="video-author-name"]': nameEl }, '', { 'a[href*="/user/"]': [navSelf, realAuthor] });
  const r2 = load({ document: doc2, window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('authorEl 命中时仍取昵称', r2.raw.author.nickname, '迷有事');
  eq('authorEl 命中时仍能拿 sec_uid', r2.raw.author.uid, 'MS4wLjABAAAAPBYOtest');

  // verify F3：昵称不是链接时，祖先链里先出现的「推荐作者」链接不能冒充作者 sec_uid
  const recLink = { textContent: '推荐作者', getAttribute: (n) => (n === 'href' ? '/user/RECOMMENDED_UID_0001' : null) };
  const recWrap = { querySelectorAll: () => [recLink], querySelector: () => recLink, parentElement: null };
  const midNode = { querySelector: () => null, parentElement: recWrap };
  const nameEl2 = { textContent: '迷有事', getAttribute: () => null, querySelector: () => null, parentElement: midNode };
  const doc3 = mkDoc({ '[data-e2e="video-desc"]': '文案', '[data-e2e="video-author-name"]': nameEl2 }, '', { 'a[href*="/user/"]': [recLink] });
  const r3 = load({ document: doc3, window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('推荐作者链接不冒充作者（宁可空，不写别人）', r3.raw.author, { nickname: '迷有事', uid: '' });

  // verify 第 5 轮 F2：信息区容器里**唯一**一条 /user/ 链接是「推荐作者」时也不得采信（删除「唯一即作者」猜测）
  const infoBox = { getAttribute: (n) => (n === 'data-e2e' ? 'video-info' : null), querySelectorAll: () => [recLink] };
  const nameEl3 = { textContent: '迷有事', getAttribute: () => null, querySelector: () => null, parentElement: null };
  const doc4 = mkDoc({
    '[data-e2e="video-desc"]': '文案',
    '[data-e2e="video-author-name"]': nameEl3,
    '[data-e2e="video-info"]': infoBox,
  }, '', { 'a[href*="/user/"]': [recLink] });
  const r4 = load({ document: doc4, window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('信息区唯一链接是推荐作者时不冒充', r4.raw.author, { nickname: '迷有事', uid: '' });
}

console.log('\n[23] 统计 DOM 解析（AC2）');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面统计文本整串匹配：834/1.2万/1,234/1.9w
  const stat = (name, text) => ({ getAttribute: (n) => (n === 'data-e2e' ? name : null), textContent: text });
  const nodes = [
    stat('video-action-digg', '834'),
    stat('video-action-comment', '1.2万'),
    stat('video-action-collect', '1,234'),
    stat('video-action-share', '1.9w'),
  ];
  const TITLE = '统计数据 #x';
  const loc = { href: `https://www.douyin.com/video/${TARGET}`, pathname: `/video/${TARGET}`, search: '' };
  const r = load({ document: mkDoc({}, '', { '[data-e2e]': nodes }, TITLE), window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('digg 834', r.raw.statistics.digg_count, 834);
  eq('comment 1.2万 → 12000', r.raw.statistics.comment_count, 12000);
  eq('collect 1,234 → 1234', r.raw.statistics.collect_count, 1234);
  eq('share 1.9w → 19000', r.raw.statistics.share_count, 19000);
  eq('statsFound 全 true', r.debug.statsFound, { digg: true, comment: true, collect: true, share: true });

  // 无统计节点 → statistics {} 且 statsFound 全 false（与 [16] 的 statistics 为空兼容）
  const empty = load({ document: mkDoc({}, '', {}, TITLE), window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('无节点 → statistics 仍为空', empty.raw.statistics, {});
  eq('无节点 → statsFound 全 false', empty.debug.statsFound, { digg: false, comment: false, collect: false, share: false });

  // verify F1：评论区节点不是作品统计（否则 comment-like-count 会变成点赞数、用户名变成评论数）
  const commentNodes = [stat('comment-like-count', '834'), stat('comment-username-1', '26')];
  const rc1 = load({ document: mkDoc({}, '', { '[data-e2e]': commentNodes }, TITLE), window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('评论节点不当统计', rc1.raw.statistics, {});
  eq('评论节点 → statsFound 全 false', rc1.debug.statsFound, { digg: false, comment: false, collect: false, share: false });

  // verify F1：作品 digg 文本不可解析时，不能由评论点赞数补位
  const mixedNodes = [stat('video-action-digg', '点赞'), stat('comment-like-count', '777')];
  const rc2 = load({ document: mkDoc({}, '', { '[data-e2e]': mixedNodes }, TITLE), window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('不可解析的 digg 不被评论点赞补位', rc2.raw.statistics, {});

  // verify F2：数字内部空白不得拼成一个数（"12 34" ≠ 1234）
  const spaceWrap = { getAttribute: (n) => (n === 'aria-label' ? '点赞' : null), textContent: '12 34' };
  const rc3 = load({ document: mkDoc({}, '', { '[aria-label], [title]': [spaceWrap] }, TITLE), window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('"12 34" 不拼成 1234', rc3.raw.statistics, {});

  // verify 第 5 轮 F1：二级 aria-label 兜底必须限定在作品信息区/动作栏内。
  // 页面别处（相关推荐卡片 / 作者也看了）同样带「点赞 1.2万」，整页扫会把别人的数字写成本作品统计。
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 来源限域：区域外的数字一律不采信
  const infoBox = { getAttribute: (n) => (n === 'data-e2e' ? 'video-info' : null), querySelectorAll: () => [] };
  const recCard = { getAttribute: (n) => (n === 'aria-label' ? '点赞' : null), textContent: '1.2万', closest: () => null };
  const inRegion = {
    getAttribute: (n) => (n === 'aria-label' ? '点赞' : null),
    textContent: '834',
    closest: (sel) => (/video-info/.test(String(sel)) ? infoBox : null),
  };
  const rc4 = load({ document: mkDoc({ '[data-e2e="video-info"]': infoBox }, '', { '[aria-label], [title]': [recCard] }, TITLE), window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('区域外 aria-label 不当统计', rc4.raw.statistics, {});
  eq('区域外 → statsFound 全 false', rc4.debug.statsFound, { digg: false, comment: false, collect: false, share: false });
  const rc5 = load({ document: mkDoc({ '[data-e2e="video-info"]': infoBox }, '', { '[aria-label], [title]': [recCard, inRegion] }, TITLE), window: noScrollWindow, location: loc }).PAGE.douyinInfo(TARGET);
  eq('区域内 aria-label 仍解析（取区域内的 834）', rc5.raw.statistics, { digg_count: 834 });
  eq('区域内 → 只有命中的键为 true', rc5.debug.statsFound, { digg: true, comment: false, collect: false, share: false });
}

console.log('\n[24] 封面 og:image + 回复 isReply（AC3 / AC5）');
{
  // std: STD-094 | RFC 3986（URI）| og:image 过白名单；外域丢弃并计数
  const GOOD = 'https://p3-sign.douyinpic.com/og.jpg';
  const BAD = 'https://example.com/og.jpg';
  const rOg = load({ document: mkDoc({ '[data-e2e="video-desc"]': '文案', 'meta[property="og:image"]': meta(GOOD) }, ''), window: noScrollWindow }).PAGE.douyinInfo(TARGET);
  eq('无 poster 时用 og:image', rOg.raw.cover, GOOD);

  const rBad = load({ document: mkDoc({ '[data-e2e="video-desc"]': '文案', 'meta[property="og:image"]': meta(BAD) }, ''), window: noScrollWindow }).PAGE.douyinInfo(TARGET);
  eq('外域 og:image → 空串', rBad.raw.cover, '');
  ok('外域 og:image 计入 coverDropped', rBad.debug.coverDropped >= 1, 'coverDropped=' + rBad.debug.coverDropped);

  // AC5：reply 节点不是主评论后代时单独成条并标 isReply:true，正文保留
  const mainItem = {
    textContent: '甲主评论',
    querySelector(sel) {
      if (sel === '[data-e2e="comment-level-1"]') return { textContent: '主评论' };
      if (sel === '[data-e2e="comment-like-count"]') return null;
      if (sel === 'a[href*="/user/"]' || sel === 'a') return { textContent: '甲' };
      return null;
    },
  };
  const replyItem = {
    textContent: '乙回复正文',
    querySelector(sel) {
      if (sel === '[data-e2e="comment-level-1"]') return { textContent: '回复正文' };
      if (sel === '[data-e2e="comment-like-count"]') return null;
      if (sel === 'a[href*="/user/"]' || sel === 'a') return { textContent: '乙' };
      return null;
    },
    closest: () => null,
  };
  const cdoc = mkDoc({}, '', {
    '[data-e2e="comment-item"], [data-e2e="comment-item-v2"]': [mainItem],
    '[data-e2e="comment-reply-item"], [data-e2e="comment-item-reply"]': [replyItem],
  });
  const rc = load({ document: cdoc, window: noScrollWindow }).PAGE.douyinComments(20);
  const rep = (rc.comments || []).find((c) => c.isReply === true);
  ok('独立 reply 节点 → isReply:true', !!rep, JSON.stringify(rc.comments));
  eq('回复正文保留', rep && rep.text, '回复正文');
  eq('主评论 isReply:false', (rc.comments[0] || {}).isReply, false);

  // verify F2：回复挂在主评论下（closest 命中主评论）且主评论正文只取 comment-level-1 时，
  // 回复不能被「nested → continue」吞掉，必须单独成条（AC5 不丢正文）
  const nestedReply = Object.assign({}, replyItem, { closest: () => mainItem });
  const cdoc2 = mkDoc({}, '', {
    '[data-e2e="comment-item"], [data-e2e="comment-item-v2"]': [mainItem],
    '[data-e2e="comment-reply-item"], [data-e2e="comment-item-reply"]': [nestedReply],
  });
  const rc2 = load({ document: cdoc2, window: noScrollWindow }).PAGE.douyinComments(20);
  const rep2 = (rc2.comments || []).find((c) => c.isReply === true);
  ok('嵌套回复单独成条', !!rep2, JSON.stringify(rc2.comments));
  eq('嵌套回复正文不丢', rep2 && rep2.text, '回复正文');

  // 反向：主评论整段文本里已经含这条回复 → 不重复成条（去重，不产生双份）
  const mainSwallow = {
    textContent: '甲主评论 回复正文',
    querySelector(sel) {
      if (sel === '[data-e2e="comment-like-count"]') return null;
      if (sel === 'a[href*="/user/"]' || sel === 'a') return { textContent: '甲' };
      return null;
    },
  };
  const swallowReply = Object.assign({}, replyItem, { closest: () => mainSwallow });
  const cdoc3 = mkDoc({}, '', {
    '[data-e2e="comment-item"], [data-e2e="comment-item-v2"]': [mainSwallow],
    '[data-e2e="comment-reply-item"], [data-e2e="comment-item-reply"]': [swallowReply],
  });
  const rc3 = load({ document: cdoc3, window: noScrollWindow }).PAGE.douyinComments(20);
  eq('正文已被主评论包含时不重复成条', (rc3.comments || []).length, 1);
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

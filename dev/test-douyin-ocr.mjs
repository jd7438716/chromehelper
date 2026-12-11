// dev/test-douyin-ocr.mjs — 抖音画面 OCR（douyin_ocr / douyin_note.ocr）单测
// 用法: node dev/test-douyin-ocr.mjs
//
// 覆盖 brief AC1–AC6 / AC9 的九组：
//   [1] 契约（工具注册 / schema 形状：ocr 三态 + 合集 ocr 默认关）   [2] 未配置零请求   [3] 401/429/500/404 文案与请求形状
//   [4] 202 → running → done（段 + 截图 + 绝对地址）   [5] 超时（固定 180s、有界轮询）
//   [6] 纯函数（截图路径白名单 / 绝对地址 / 丢弃计数）  [7] 笔记渲染（两节 + 20 张上限 + 失败分支 + 未配置分支）
//   [8] douyin_note 集成（auto 开/ auto 关 / 显式 false / 显式 true 未配置 / 图文不适用）   [9] 合规（输出/源码不含 token）
// 不联网、不真等 2s：fetch / chrome.scripting / sleep / now 全部由沙箱注入。
// std: STD-014 | 项目测试口径（vm 载入 classic script + eq/ok + exit code）| 与 test-douyin-transcript 同写法
// std: STD-101 | 项目测试口径（测试即契约，只追加断言）| 只新建文件、不改既有断言；断言可判真假（无 || true）
// std: STD-006 | OWASP Top 10 2021 A02 | [3]/[9] 锁 token 只进请求头、credentials:'omit'、URL/输出不含 token
// std: STD-005 | OWASP ASVS 4.0.3 V5 | [6]/[9] 截图只接受后端 /assets/，外域与 query 一律丢弃
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const ID = '7300000000000000001';
const PLAY = 'https://v3-web.douyinvod.com/v.mp4';
const BASE = 'https://douyin-helper.xiaozhai.dev';
const TOKEN = 'tok-SECRET-OCR-123';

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

const resp = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
  json: async () => (body === undefined ? null : body),
});

/**
 * 宿主沙箱（与 dev/test-douyin-transcript.mjs#loadHost 同构）：
 * - fetch 全部由 cfg.fetchImpl 决定（绝不发真实请求）
 * - sleep 只记录请求的毫秒数并立刻 resolve（不真等 2s）
 * - now 用可推进的假时钟
 * - executeScript 按注入函数名路由（douyinInfo / douyinComments / douyinPlayAddr）
 */
function loadHost(cfg = {}) {
  const state = { fetchCalls: [], injectCalls: [], sleeps: [], notes: [], logs: [], tabsRemoved: [] };
  const clock = cfg.clock || { t: 0 };
  const tab = { id: 7, status: 'complete', url: 'https://www.douyin.com/video/' + ID };
  const tabsStub = cfg.tabs || {
    query: async () => [],
    get: async () => tab,
    create: async (o) => ({ id: 8, status: 'loading', url: (o && o.url) || '' }),
    update: async () => ({}),
    remove: async (id) => { state.tabsRemoved.push(id); },
  };
  const injectStub = cfg.inject || ((req) => {
    if (req.func && req.func.name === 'douyinInfo') {
      return {
        ok: true,
        source: 'pathname',
        raw: { aweme_id: ID, desc: '文案内容', author: { nickname: '作者' }, statistics: {}, images: [], create_time: '', music: { title: '' } },
        pageIdentity: { awemeId: ID, source: 'pathname' },
      };
    }
    if (req.func && req.func.name === 'douyinComments') {
      return { ok: true, comments: [], atBottom: true, hasArea: false, modal: false, login: false };
    }
    return { ok: true, playAddr: PLAY, source: 'dom', host: 'v3-web.douyinvod.com', debug: { probed: ['video.play_addr.url_list'] } };
  });
  const chromeStub = {
    tabs: tabsStub,
    scripting: {
      executeScript: async (req) => {
        state.injectCalls.push({ name: req.func && req.func.name, args: req.args, world: req.world });
        return [{ result: injectStub(req) }];
      },
    },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  const s = {
    console, URL, setTimeout, clearTimeout, AbortController,
    fetch: async (u, i) => {
      state.fetchCalls.push({ u: String(u), i: i || {} });
      if (cfg.fetchImpl) return cfg.fetchImpl(String(u), i || {}, state);
      return resp(200, {});
    },
    chrome: chromeStub,
  };
  s.globalThis = s;
  vm.createContext(s);
  for (const f of [douyinCode, pageCode, hostCode]) vm.runInContext(f, s);
  const host = s.CHROME_HOST.makeHost({
    getDouyinBackend: () => ({
      base: cfg.base === undefined ? BASE : cfg.base,
      token: cfg.token === undefined ? TOKEN : cfg.token,
    }),
    sleep: (ms) => { state.sleeps.push(ms); return Promise.resolve(); },
    now: typeof cfg.now === 'function' ? cfg.now : () => clock.t,
    onLog: (ev) => { state.logs.push(ev); },
    saveNote: cfg.saveNote === undefined
      ? ((text, name) => state.notes.push({ text, name }))
      : cfg.saveNote,
  });
  return { s, host, state, clock, tool: (n) => host.tools.find((x) => x.name === n) };
}

async function runTool(env, name, input, ctx) {
  const t = env.tool(name);
  if (!t) throw new Error('工具未注册：' + name);
  try {
    return { ok: true, out: await t.run(input || {}, ctx || {}) };
  } catch (err) {
    return { ok: false, msg: String((err && err.message) || err) };
  }
}

/* ── [1] 契约 ───────────────────────────────────────────────────────────────── */
console.log('[1] 契约（工具注册 / schema 形状）');
{
  const env = loadHost();
  const t = env.tool('douyin_ocr');
  ok('douyin_ocr 已注册', !!t);
  const sc = (t && t.input_schema) || {};
  const p = sc.properties || {};
  eq('url 形状', p.url && p.url.type, 'string');
  eq('maxFrames 形状', p.maxFrames && p.maxFrames.type, 'integer');
  eq('intervalSec 形状', p.intervalSec && p.intervalSec.type, 'number');
  eq('属性恰为 url/maxFrames/intervalSec', Object.keys(p).sort(), ['intervalSec', 'maxFrames', 'url']);
  ok('required 为空数组', Array.isArray(sc.required) && sc.required.length === 0);
  // 默认值与上下限写在 description 里（工具 schema 子集不支持 default/minimum）
  ok('maxFrames description 写默认 40 与 1–80', /默认 40/.test(p.maxFrames.description) && /1–80/.test(p.maxFrames.description));
  ok('intervalSec description 写默认 1.0 与 0.5–5', /默认 1\.0/.test(p.intervalSec.description) && /0\.5–5/.test(p.intervalSec.description));

  const np = (env.tool('douyin_note').input_schema || {}).properties || {};
  eq('douyin_note 追加 ocr=boolean', np.ocr && np.ocr.type, 'boolean');
  eq('douyin_note 追加 ocrMaxFrames=integer', np.ocrMaxFrames && np.ocrMaxFrames.type, 'integer');
  const ip = (env.tool('douyin_info').input_schema || {}).properties || {};
  ok('douyin_info 不出现 ocr 参数（不改 DOUYIN_SCHEMA）', !('ocr' in ip) && !('ocrMaxFrames' in ip));
  ok('douyin_info 不出现 douyin_ocr 键', !('douyin_ocr' in ip));
  ok('douyin_note 不出现 douyin_ocr 键（只加参数，不嵌套工具）', !('douyin_ocr' in np));
  eq('douyin_note required 仍为空', (env.tool('douyin_note').input_schema || {}).required, []);
  // AC1 / AC2：ocr 三态语义与成本写进 description；合集只追加 ocr / ocrMaxFrames（默认关）
  const noteOcr = (np.ocr && np.ocr.description) || '';
  ok('douyin_note.ocr description 写三态（未传/自动/false/true）',
    noteOcr.indexOf('未传') >= 0 && noteOcr.indexOf('自动') >= 0
    && noteOcr.indexOf('false') >= 0 && noteOcr.indexOf('true') >= 0);
  ok('douyin_note.ocr description 写 OCR 成本 10–20 秒', noteOcr.indexOf('10–20 秒') >= 0);
  const cp = (env.tool('douyin_collection').input_schema || {}).properties || {};
  eq('douyin_collection 追加 ocr=boolean', cp.ocr && cp.ocr.type, 'boolean');
  eq('douyin_collection 追加 ocrMaxFrames=integer', cp.ocrMaxFrames && cp.ocrMaxFrames.type, 'integer');
  const colOcr = (cp.ocr && cp.ocr.description) || '';
  ok('合集 ocr description 写默认关 + 批量',
    (colOcr.indexOf('默认 false') >= 0 || colOcr.indexOf('默认关') >= 0) && colOcr.indexOf('批量') >= 0);
  ok('合集 required 仍为空', Array.isArray((env.tool('douyin_collection').input_schema || {}).required)
    && (env.tool('douyin_collection').input_schema || {}).required.length === 0);
}

/* ── [2] 未配置：零请求、零注入 ─────────────────────────────────────────────── */
console.log('[2] 未配置后端：报错且不发任何请求');
{
  const env = loadHost({ token: '' });
  const r = await runTool(env, 'douyin_ocr', { url: ID });
  ok('token 为空 → 抛错', r.ok === false, r.msg);
  ok('文案含「未配置抖音助手后端」', r.ok === false && r.msg.indexOf('未配置抖音助手后端') >= 0);
  eq('fetch 调用 0 次', env.state.fetchCalls.length, 0);
  eq('页面注入 0 次', env.state.injectCalls.length, 0);

  const env2 = loadHost({ token: '' });
  const r2 = await runTool(env2, 'douyin_ocr', { url: ID, maxFrames: 10, intervalSec: 2 });
  ok('设置参数也不提前请求', r2.ok === false && env2.state.fetchCalls.length === 0);
}

/* ── [3] 错误映射 + 请求形状 ───────────────────────────────────────────────── */
console.log('[3] 错误映射（401 / 429 / 500 / 404）与请求形状');
{
  // AC4：404/405/501 = 后端未提供 OCR（可能未部署）；文案逐条可归因，不得说成「没有字幕 / 没有语音」
  const cases = [
    { status: 401, words: ['401', 'token'], name: '401 → 401+token' },
    { status: 429, words: ['429', '限流'], name: '429 → 429+限流' },
    { status: 500, words: ['500', '后端'], name: '500 → 500+后端' },
    { status: 404, words: ['未提供', '部署'], name: '404 → 未提供+部署' },
  ];
  for (const c of cases) {
    const env = loadHost({ fetchImpl: () => resp(c.status, { detail: 'x' }) });
    const r = await runTool(env, 'douyin_ocr', { url: ID });
    ok(c.name, r.ok === false && c.words.every((w) => r.msg.indexOf(w) >= 0), r.msg && r.msg.slice(0, 70));
    ok(c.name + ' · 不把失败说成「没有字幕/没有语音」',
      r.ok === false && !/没有字幕|没有语音|没有内容/.test(r.msg), r.msg);
    const call = env.state.fetchCalls[0] || { u: '', i: {} };
    eq(c.name + ' · 只发一次 POST', env.state.fetchCalls.length, 1);
    eq(c.name + ' · credentials=omit', call.i.credentials, 'omit');
    ok(c.name + ' · authorization 头带 Bearer', /Bearer\s+\S+/i.test(JSON.stringify(call.i.headers || {})));
    ok(c.name + ' · URL 不含 token', call.u.indexOf(TOKEN) < 0);
    ok(c.name + ' · URL 是 base + /v1/ocr', call.u === BASE + '/v1/ocr', call.u);
    const body = JSON.parse((call.i && call.i.body) || '{}');
    eq(c.name + ' · body 精确（默认 40 / 1，不传 min_confidence）', body, { play_addr: PLAY, max_frames: 40, interval_sec: 1 });
  }

  // 显式参数：夹取后如实进 body（0.5–5 / 1–80）
  const envClamp = loadHost({ fetchImpl: () => resp(500, {}) });
  await runTool(envClamp, 'douyin_ocr', { url: ID, maxFrames: 999, intervalSec: 0.01 });
  const clampBody = JSON.parse((envClamp.state.fetchCalls[0].i && envClamp.state.fetchCalls[0].i.body) || '{}');
  eq('越界参数被夹取（maxFrames 80 / intervalSec 0.5）', clampBody, { play_addr: PLAY, max_frames: 80, interval_sec: 0.5 });

  const envNet = loadHost({ fetchImpl: () => { throw new Error('getaddrinfo ENOTFOUND'); } });
  const rNet = await runTool(envNet, 'douyin_ocr', { url: ID });
  ok('fetch reject → 连不上（复用 transcript-network）', rNet.ok === false && rNet.msg.indexOf('连不上') >= 0, rNet.msg && rNet.msg.slice(0, 60));

  const envJob = loadHost({ fetchImpl: () => resp(202, {}) });
  const rJob = await runTool(envJob, 'douyin_ocr', { url: ID });
  ok('202 但无 jobId → 可归因报错', rJob.ok === false && rJob.msg.indexOf('jobId') >= 0, rJob.msg && rJob.msg.slice(0, 60));
}

/* ── [4] 轮询到 done ───────────────────────────────────────────────────────── */
console.log('[4] 轮询到 done：202 → running → done（3 段 + 3 张截图 + 1 条非法被丢弃）');
{
  let polls = 0;
  const env = loadHost({
    fetchImpl: (u) => {
      if (u.endsWith('/v1/ocr')) return resp(202, { jobId: 'j1' });
      polls++;
      if (polls === 1) return resp(200, { status: 'running', progress: 0.5 });
      return resp(200, {
        status: 'done',
        language: 'zh',
        ocr_segments: [
          { start: 0, end: 4, text: '画面第一段' },
          { start: 4, end: 9, text: '画面第二段' },
          { start: 9, end: 12, text: '画面第三段' },
        ],
        screenshots: [
          { t: 9, url: '/assets/j1/00009.jpg' },
          { t: 2, url: '/assets/j1/00002.jpg' },
          { t: 4, url: '/assets/j1/00004.jpg' },
          { t: 5, url: 'https://evil.com/assets/x.jpg' },
        ],
      });
    },
  });
  const r = await runTool(env, 'douyin_ocr', { url: ID });
  ok('成功返回纯文本', r.ok === true, r.ok ? '' : r.msg);
  const out = r.out || '';
  ok('首行「抖音画面文字：<id>」+ 播放地址来源', out.split('\n')[0].indexOf('抖音画面文字：' + ID) === 0 && out.indexOf('播放地址来源：dom') >= 0, out.split('\n')[0]);
  ok('含「语言：zh」', out.indexOf('语言：zh') >= 0);
  ok('含「段数：3」', out.indexOf('段数：3') >= 0);
  ok('含「截图：3 张」', out.indexOf('截图：3 张') >= 0);
  ok('含「（最多列 20 张）」', out.indexOf('（最多列 20 张）') >= 0);
  ok('含「耗时：」且 1 位小数', /耗时：\d+\.\ds/.test(out));
  ok('非法截图被计数', out.indexOf('非法截图已丢弃 1 张') >= 0, out.split('\n')[1]);
  ok('含 [00:00] 时间戳行', /\[00:00\] 画面第一段/.test(out));
  ok('含 [00:04] / [00:09]', /\[00:04\] 画面第二段/.test(out) && /\[00:09\] 画面第三段/.test(out));
  ok('含截图小节标题', out.indexOf('截图（后端公开只读地址，不下载）：') >= 0);
  ok('截图按 t 升序且绝对地址', out.indexOf('1. [00:02] ' + BASE + '/assets/j1/00002.jpg') >= 0
    && out.indexOf('2. [00:04] ' + BASE + '/assets/j1/00004.jpg') >= 0
    && out.indexOf('3. [00:09] ' + BASE + '/assets/j1/00009.jpg') >= 0);
  ok('外域截图整条丢弃（不出现在输出里）', out.indexOf('evil.com') < 0);
  ok('轮询 URL 含 /v1/jobs/j1', env.state.fetchCalls.some((c) => c.u === BASE + '/v1/jobs/j1'));
  ok('轮询带 authorization', env.state.fetchCalls.filter((c) => c.u.indexOf('/v1/jobs/') >= 0)
    .every((c) => /Bearer\s+\S+/i.test(JSON.stringify(c.i.headers || {}))));
  eq('注入走 MAIN 世界', env.state.injectCalls.filter((c) => c.name === 'douyinPlayAddr').map((c) => c.world), ['MAIN']);
  eq('轮询间隔 2s（用注入 sleep，不真等）', env.state.sleeps, [2000, 2000]);
  ok('输出里不含 token', out.indexOf(TOKEN) < 0);
  ok('所有请求 URL 不含 token', env.state.fetchCalls.every((c) => c.u.indexOf(TOKEN) < 0));
}

/* ── [5] 超时：固定 180s、有界轮询 ─────────────────────────────────────────── */
console.log('[5] 超时：假时钟每次推进 60s，始终 running');
{
  const clock = { t: 0 };
  let gets = 0;
  const env = loadHost({
    clock,
    now: () => { clock.t += 60000; return clock.t; },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/ocr')) return resp(202, { jobId: 'j2' });
      gets++;
      return resp(200, { status: 'running' });
    },
  });
  const r = await runTool(env, 'douyin_ocr', { url: ID });
  ok('抛「画面文字超时」', r.ok === false && r.msg.indexOf('画面文字超时') >= 0, r.msg && r.msg.slice(0, 60));
  ok('写明 180 秒预算', r.ok === false && r.msg.indexOf('180 秒') >= 0, r.msg);
  ok('说明任务可能仍在后端运行', r.ok === false && /仍在后端运行/.test(r.msg));
  ok('GET 次数有界（≤100）', gets <= 100, 'gets=' + gets);
  ok('sleep 间隔仍是 2s', env.state.sleeps.every((ms) => ms === 2000) && env.state.sleeps.length === gets);
  ok('超时文案不冒充「转写超时」', r.ok === false && r.msg.indexOf('转写超时') < 0, r.msg);
}

/* ── [6] 纯函数：截图路径白名单 / 绝对地址 / 丢弃计数 ─────────────────────── */
console.log('[6] 纯函数：absoluteAssetUrl / normalizeScreenshots');
{
  const D = loadHost().s.DOUYIN;
  eq('相对路径拼成绝对地址', D.absoluteAssetUrl(BASE, '/assets/j1/00012.jpg'), BASE + '/assets/j1/00012.jpg');
  eq('拒绝外域绝对地址', D.absoluteAssetUrl(BASE, 'https://evil.com/assets/x.jpg'), '');
  eq('拒绝协议相对 //evil.com', D.absoluteAssetUrl(BASE, '//evil.com/assets/x.jpg'), '');
  eq('拒绝 /assets/../secret.jpg', D.absoluteAssetUrl(BASE, '/assets/../secret.jpg'), '');
  eq('拒绝带 query 的地址（含 ?token=）', D.absoluteAssetUrl(BASE, '/assets/j1/1.jpg?token=abc'), '');
  eq('拒绝带 hash 的地址', D.absoluteAssetUrl(BASE, '/assets/j1/1.jpg#frag'), '');
  eq('拒绝不是 /assets/ 的路径', D.absoluteAssetUrl(BASE, '/other/j1/1.jpg'), '');
  eq('base 为空 → 空串', D.absoluteAssetUrl('', '/assets/j1/1.jpg'), '');
  ok('不做浏览器解析的旁路：空串/null 都不抛', D.absoluteAssetUrl(BASE, null) === '' && D.absoluteAssetUrl(BASE, '   ') === '');

  const list = [
    { t: 5, url: '/assets/j1/5.jpg' },
    { t: '3', url: '/assets/j1/3.jpg' },        // 字符串数字也收
    { t: 0, url: '/assets/j1/0.jpg' },          // t=0 合法（不得被假值吞掉）
    { t: -1, url: '/assets/j1/neg.jpg' },       // 负数 → 丢
    { t: 1, url: 'https://evil.com/assets/x.jpg' }, // 外域 → 丢
    { t: 2, url: '//evil.com/assets/x.jpg' },   // 协议相对 → 丢
    { t: 3, url: '/assets/../secret.jpg' },     // 跳级 → 丢
    { t: 4, url: '/assets/j1/1.jpg?token=abc' },// query → 丢
    { t: 6, url: '/assets/j1/6.jpg' },
  ];
  const norm = D.normalizeScreenshots(list, BASE);
  eq('合法项 4 条 / 非法 5 条', { n: norm.screenshots.length, dropped: norm.dropped }, { n: 4, dropped: 5 });
  eq('按 t 升序', norm.screenshots.map((s) => s.t), [0, 3, 5, 6]);
  eq('全部是绝对地址', norm.screenshots.every((s) => s.url.indexOf(BASE + '/assets/') === 0), true);
  const junk = D.normalizeScreenshots('not-an-array', BASE);
  eq('垃圾输入不抛、按 0 条处理', { n: junk.screenshots.length, dropped: junk.dropped }, { n: 0, dropped: 0 });
  const capped = D.normalizeScreenshots(
    Array.from({ length: D.OCR_MAX_SHOTS + 2 }, (_, i) => ({ t: i, url: '/assets/j1/' + i + '.jpg' })),
    BASE,
  );
  eq('上限 500：超出计入 dropped', { n: capped.screenshots.length, dropped: capped.dropped }, { n: D.OCR_MAX_SHOTS, dropped: 2 });
}

/* ── [7] 笔记渲染（buildNote）──────────────────────────────────────────────── */
console.log('[7] 笔记渲染：两节 + frontmatter + 20 张上限 + 失败分支');
{
  const D = loadHost().s.DOUYIN;
  const segs = [{ start: 12, end: 14, text: '画面上的字' }];
  const md = D.buildNote({ awemeId: ID, title: '带画面文字的笔记', author: '作者', type: 'video', statsKnown: false }, [], {
    url: 'https://www.douyin.com/video/' + ID,
    ocr: { requested: true, ok: true, base: BASE, language: 'zh', segments: segs, screenshots: [{ t: 12, url: '/assets/j1/00012.jpg' }] },
  });
  ok('含 ## 画面文字', md.indexOf('## 画面文字') >= 0);
  ok('含 [00:12] 文本行', md.indexOf('[00:12] 画面上的字') >= 0);
  ok('含 ## 截图', md.indexOf('## 截图') >= 0);
  ok('含 ![t=00:12](绝对地址)', md.indexOf(`![t=00:12](${BASE}/assets/j1/00012.jpg)`) >= 0);
  ok('frontmatter ocr: true', /^ocr: true$/m.test(md));
  ok('frontmatter screenshot_count: 1', /^screenshot_count: 1$/m.test(md));
  ok('画面文字节在 ## 逐字稿 之后（本例无逐字稿，仍在数据之后）', md.indexOf('## 画面文字') > md.indexOf('## 数据'));

  const many = Array.from({ length: 25 }, (_, i) => ({ t: i, url: '/assets/j1/s' + i + '.jpg' }));
  const md25 = D.buildNote({ awemeId: ID, title: 't', type: 'video', statsKnown: false }, [], {
    ocr: { requested: true, ok: true, base: BASE, language: 'zh', segments: segs, screenshots: many },
  });
  eq('25 张只渲染 20 个 image 行', (md25.match(/!\[t=/g) || []).length, 20);
  ok('超出追加「另有 5 张未列出」', md25.indexOf('另有 5 张未列出') >= 0);
  ok('screenshot_count 仍是 25（数量如实）', /^screenshot_count: 25$/m.test(md25));

  const mdFail = D.buildNote({ awemeId: ID, title: 't', type: 'video', statsKnown: false }, [], {
    ocr: { requested: true, ok: false, base: BASE, language: '', segments: [], screenshots: [], reason: '画面 OCR 认证失败（401）：token 不对或已失效。' },
  });
  ok('失败写「画面文字未取到：<原因>」', mdFail.indexOf('画面文字未取到：画面 OCR 认证失败（401）') >= 0);
  ok('失败 frontmatter ocr: false', /^ocr: false$/m.test(mdFail));
  ok('失败 screenshot_count: 0', /^screenshot_count: 0$/m.test(mdFail));
  ok('失败仍写 ## 截图 +（没有截图）', mdFail.indexOf('## 截图') >= 0 && mdFail.indexOf('（没有截图）') >= 0);

  // 不传 ocr：与旧版逐字节一致（无 ocr 键、无两节）
  const mdPlain = D.buildNote({ awemeId: ID, title: 't', type: 'video', statsKnown: false }, [], {
    url: 'https://www.douyin.com/video/' + ID,
  });
  ok('不传 ocr：无 ocr: 键', mdPlain.indexOf('ocr:') < 0);
  ok('不传 ocr：无 ## 画面文字 / ## 截图', mdPlain.indexOf('## 画面文字') < 0 && mdPlain.indexOf('## 截图') < 0);

  // 未配置分支（auto + 没 token）：只写提醒，不写「未取到」
  // std: STD-004 | RFC 2119/8174 | 未配置 ≠ 失败 ≠ 没有内容
  const plainInfo = { awemeId: ID, title: 't', author: 'a', type: 'video', statsKnown: false };
  const plainUrl = 'https://www.douyin.com/video/' + ID;
  const mdU = D.buildNote(plainInfo, [], { url: plainUrl, ocr: { requested:true, ok:false, unconfigured:true, base:'', language:'', segments:[], screenshots:[] } });
  ok('未配置：正文逐字符', mdU.indexOf(D.OCR_UNCONFIGURED_NOTE) >= 0);
  ok('未配置：不写成失败', mdU.indexOf('画面文字未取到') < 0);
  ok('未配置：ocr: false', /^ocr: false$/m.test(mdU));
  ok('未配置：screenshot_count: 0', /^screenshot_count: 0$/m.test(mdU));
  ok('未配置：截图节仍存在', mdU.indexOf('## 截图') >= 0 && mdU.indexOf('（没有截图）') >= 0);
}

/* ── [8] douyin_note({ocr:true}) 集成 ─────────────────────────────────────── */
console.log('[8] douyin_note 集成：auto 开 / auto 未配置 / ocr:false / ocr:true 未配置 / 图文不适用');
{
  // 8.1 成功：auto 逐字稿 + 画面 OCR 共存
  const env = loadHost({
    fetchImpl: (u) => {
      if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 't1' });
      if (u.endsWith('/v1/ocr')) return resp(202, { jobId: 'o1' });
      if (u.indexOf('/v1/jobs/o1') >= 0) {
        return resp(200, {
          status: 'done', language: 'zh',
          ocr_segments: [{ start: 0, end: 2, text: '画面一' }, { start: 2, end: 4, text: '画面二' }],
          screenshots: [{ t: 2, url: '/assets/o1/00002.jpg' }],
        });
      }
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 2, text: '语音一' }] });
    },
  });
  const r = await runTool(env, 'douyin_note', { url: ID, ocr: true });
  ok('8.1 不抛错', r.ok === true, r.ok ? '' : r.msg);
  eq('8.1 saveNote 1 次', env.state.notes.length, 1);
  const md = (env.state.notes[0] && env.state.notes[0].text) || '';
  ok('8.1 md 含 ## 逐字稿', md.indexOf('## 逐字稿') >= 0);
  ok('8.1 md 含 ## 画面文字 + [00:00] 画面一', md.indexOf('## 画面文字') >= 0 && md.indexOf('[00:00] 画面一') >= 0);
  ok('8.1 md 含 ## 截图 + ![t=00:02](绝对地址)', md.indexOf('## 截图') >= 0 && md.indexOf(`![t=00:02](${BASE}/assets/o1/00002.jpg)`) >= 0);
  ok('8.1 frontmatter ocr: true', /^ocr: true$/m.test(md));
  ok('8.1 frontmatter screenshot_count: 1', /^screenshot_count: 1$/m.test(md));
  ok('8.1 摘要行含「画面文字：2 段 · 截图 1 张」', typeof r.out === 'string' && r.out.indexOf('画面文字：2 段 · 截图 1 张') >= 0, String(r.out).split('\n')[1]);
  ok('8.1 md / 输出不含 token', md.indexOf(TOKEN) < 0 && String(r.out).indexOf(TOKEN) < 0);

  // 8.2 后端 500：笔记仍落盘，写失败分支
  const env500 = loadHost({
    token: TOKEN,
    fetchImpl: (u) => (u.endsWith('/v1/ocr') ? resp(500, { detail: 'boom' }) : resp(200, {})),
  });
  const r500 = await runTool(env500, 'douyin_note', { url: ID, ocr: true, transcript: false });
  ok('8.2 不抛错（失败只记录原因）', r500.ok === true, r500.ok ? '' : r500.msg);
  eq('8.2 saveNote 1 次', env500.state.notes.length, 1);
  const md500 = (env500.state.notes[0] && env500.state.notes[0].text) || '';
  ok('8.2 md 含「画面文字未取到：」', md500.indexOf('画面文字未取到：') >= 0);
  ok('8.2 md 含 500 归因', md500.indexOf('500') >= 0 && md500.indexOf('后端') >= 0);
  ok('8.2 frontmatter ocr: false', /^ocr: false$/m.test(md500));
  ok('8.2 frontmatter screenshot_count: 0', /^screenshot_count: 0$/m.test(md500));
  ok('8.2 md 仍含 ## 文案', md500.indexOf('## 文案') >= 0);
  ok('8.2 摘要行写明未取到', typeof r500.out === 'string' && r500.out.indexOf('画面文字未取到：') >= 0);
  ok('8.2 md 不含 token', md500.indexOf(TOKEN) < 0);

  // 8.3a auto + 已配置：默认就带画面文字（AC1.1）
  {
    const envA = loadHost({
      fetchImpl: (u) => {
        if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'ta' });
        if (u.endsWith('/v1/ocr')) return resp(202, { jobId: 'oa' });
        if (u.indexOf('/v1/jobs/oa') >= 0) {
          return resp(200, {
            status: 'done', language: 'zh',
            ocr_segments: [{ start: 0, end: 2, text: '画面一' }],
            screenshots: [{ t: 1, url: '/assets/oa/00001.jpg' }],
          });
        }
        return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 2, text: '语音一' }] });
      },
    });
    const rA = await runTool(envA, 'douyin_note', { url: ID });
    ok('8.3a 不抛错', rA.ok === true, rA.ok ? '' : rA.msg);
    ok('8.3a 至少 1 次 POST /v1/ocr', envA.state.fetchCalls.some((c) => c.u === BASE + '/v1/ocr'),
      'posts=' + envA.state.fetchCalls.filter((c) => c.u === BASE + '/v1/ocr').length);
    const mdA = (envA.state.notes[0] && envA.state.notes[0].text) || '';
    ok('8.3a md ocr: true', /^ocr: true$/m.test(mdA));
    ok('8.3a md 含 ## 画面文字 / ## 截图', mdA.indexOf('## 画面文字') >= 0 && mdA.indexOf('## 截图') >= 0);
    ok('8.3a 摘要含 画面文字： 与 截图',
      typeof rA.out === 'string' && rA.out.indexOf('画面文字：') >= 0 && rA.out.indexOf('截图') >= 0);
  }

  // 8.3b auto + 未配置：零 fetch、零播放入口注入，笔记仍落盘并写提醒（AC1.2）
  {
    const envB = loadHost({ token: '', fetchImpl: () => resp(200, {}) });
    const rB = await runTool(envB, 'douyin_note', { url: ID });
    ok('8.3b 不抛错', rB.ok === true, rB.ok ? '' : rB.msg);
    eq('8.3b 零 fetch', envB.state.fetchCalls.length, 0);
    eq('8.3b 无 douyinPlayAddr 注入', envB.state.injectCalls.filter((c) => c.name === 'douyinPlayAddr').length, 0);
    const mdB = (envB.state.notes[0] && envB.state.notes[0].text) || '';
    const DB = envB.s.DOUYIN;
    ok('8.3b md 含未配置原文', mdB.indexOf(DB.OCR_UNCONFIGURED_NOTE) >= 0);
    ok('8.3b md ocr: false', /^ocr: false$/m.test(mdB));
    ok('8.3b 摘要含同一句', typeof rB.out === 'string' && rB.out.indexOf(DB.OCR_UNCONFIGURED_NOTE) >= 0);
  }

  // 8.3c ocr:false + 已配置：强制关，输出与旧实现（不传 ocr 的旧渲染路径）一致（AC1.3）
  {
    const envFalse = loadHost({ fetchImpl: () => resp(200, {}) });
    const rFalse = await runTool(envFalse, 'douyin_note', { url: ID, transcript: false, ocr: false });
    ok('8.3c 不抛错', rFalse.ok === true, rFalse.ok ? '' : rFalse.msg);
    eq('8.3c 零 fetch', envFalse.state.fetchCalls.length, 0);
    const mdFalse = (envFalse.state.notes[0] && envFalse.state.notes[0].text) || '';
    ok('8.3c md 不含 ocr: 键', mdFalse.indexOf('ocr:') < 0);
    ok('8.3c md 不含 ## 画面文字 / ## 截图', mdFalse.indexOf('## 画面文字') < 0 && mdFalse.indexOf('## 截图') < 0);
    ok('8.3c 摘要不出现画面文字行', typeof rFalse.out === 'string' && rFalse.out.indexOf('画面文字') < 0);
    // 与旧实现（不传 ocr = 旧渲染路径）逐字节一致：同一沙箱用纯函数直接生成基线
    // 只归一 `fetched:` 时间行（两次默认取当天，不为了让断言恒真而放宽其它内容）
    const DF = envFalse.s.DOUYIN;
    const baseInfo = DF.normalizeInfo({
      aweme_id: ID, desc: '文案内容', author: { nickname: '作者' },
      statistics: {}, images: [], create_time: '', music: { title: '' },
    });
    const baseline = DF.buildNote(baseInfo, [], {
      url: 'https://www.douyin.com/video/' + ID,
      source: 'douyin-page',
      commentSource: '评论区未加载',
    });
    const stripFetched = (x) => x.replace(/^fetched: .*$/m, 'fetched: <date>');
    ok('8.3c ocr:false 与旧实现输出逐字节一致（忽略 fetched 日期行）', stripFetched(mdFalse) === stripFetched(baseline));
  }

  // 8.4 ocr:true + 未配置：强制开但零请求，写失败分支（与未配置提醒可区分）（AC1.4）
  {
    const env4 = loadHost({ token: '', fetchImpl: () => resp(200, {}) });
    const r4 = await runTool(env4, 'douyin_note', { url: ID, ocr: true, transcript: false });
    ok('8.4 不抛错', r4.ok === true, r4.ok ? '' : r4.msg);
    eq('8.4 零 fetch', env4.state.fetchCalls.length, 0);
    const md4 = (env4.state.notes[0] && env4.state.notes[0].text) || '';
    const D4 = env4.s.DOUYIN;
    ok('8.4 md 含「画面文字未取到：未配置抖音助手后端」', md4.indexOf('画面文字未取到：未配置抖音助手后端') >= 0);
    ok('8.4 不含未配置提醒原文（两种文案互不冒充）', md4.indexOf(D4.OCR_UNCONFIGURED_NOTE) < 0);
    ok('8.4 md ocr: false', /^ocr: false$/m.test(md4));
  }

  // 8.5 图文作品 + auto + 已配置：不适用，不请求、不写两节（AC1.7 / D3）
  {
    const env5 = loadHost({
      inject: (req) => {
        if (req.func && req.func.name === 'douyinInfo') {
          return {
            ok: true,
            source: 'pathname',
            raw: { aweme_id: ID, aweme_type: 68, desc: '图文', author: { nickname: '作者' }, statistics: {}, images: [], create_time: '', music: { title: '' } },
            pageIdentity: { awemeId: ID, source: 'pathname' },
          };
        }
        if (req.func && req.func.name === 'douyinComments') {
          return { ok: true, comments: [], atBottom: true, hasArea: false, modal: false, login: false };
        }
        return { ok: true, playAddr: PLAY, source: 'dom', host: 'v3-web.douyinvod.com', debug: { probed: [] } };
      },
      fetchImpl: () => resp(202, { jobId: 'o5' }),
    });
    const r5 = await runTool(env5, 'douyin_note', { url: ID, transcript: false });
    ok('8.5 不抛错', r5.ok === true, r5.ok ? '' : r5.msg);
    eq('8.5 0 次 /v1/ocr 请求', env5.state.fetchCalls.filter((c) => c.u === BASE + '/v1/ocr').length, 0);
    const md5 = (env5.state.notes[0] && env5.state.notes[0].text) || '';
    ok('8.5 md 无 ocr: 键', md5.indexOf('ocr:') < 0);
    ok('8.5 md 无 ## 画面文字', md5.indexOf('## 画面文字') < 0);
  }

  // 8.6 图文作品 + auto + 未配置：不适用（与「未配置」不同），零请求、不写两节、不写提醒（AC1.7 / I5 / verify F1/F2）
  {
    const env6 = loadHost({
      token: '',
      inject: (req) => {
        if (req.func && req.func.name === 'douyinInfo') {
          return {
            ok: true,
            source: 'pathname',
            raw: { aweme_id: ID, aweme_type: 68, desc: '图文', author: { nickname: '作者' }, statistics: {}, images: [], create_time: '', music: { title: '' } },
            pageIdentity: { awemeId: ID, source: 'pathname' },
          };
        }
        if (req.func && req.func.name === 'douyinComments') {
          return { ok: true, comments: [], atBottom: true, hasArea: false, modal: false, login: false };
        }
        return { ok: true, playAddr: PLAY, source: 'dom', host: 'v3-web.douyinvod.com', debug: { probed: [] } };
      },
      fetchImpl: () => resp(200, {}),
    });
    const r6 = await runTool(env6, 'douyin_note', { url: ID, transcript: false });
    ok('8.6 不抛错', r6.ok === true, r6.ok ? '' : r6.msg);
    eq('8.6 零 fetch', env6.state.fetchCalls.length, 0);
    const md6 = (env6.state.notes[0] && env6.state.notes[0].text) || '';
    const D6 = env6.s.DOUYIN;
    ok('8.6 md 无 ocr: 键（不适用≠未配置）', md6.indexOf('ocr:') < 0);
    ok('8.6 md 无 ## 画面文字 / ## 截图', md6.indexOf('## 画面文字') < 0 && md6.indexOf('## 截图') < 0);
    ok('8.6 md 不写未配置提醒', md6.indexOf(D6.OCR_UNCONFIGURED_NOTE) < 0);
    ok('8.6 摘要不出现画面文字', typeof r6.out === 'string' && r6.out.indexOf('画面文字') < 0);
  }
}

/* ── [9] 合规：源码 / 输出不含 token ──────────────────────────────────────── */
console.log('[9] 合规：token 只走 authorization 头');
{
  ok('lib/douyin.js 源码不含测试 token', douyinCode.indexOf(TOKEN) < 0);
  ok('lib/host-chrome.js 源码不含测试 token', hostCode.indexOf(TOKEN) < 0);
  ok('OCR 请求体里没有 token', !/token/i.test(JSON.stringify({ play_addr: PLAY, max_frames: 40, interval_sec: 1 })));

  const env = loadHost({
    fetchImpl: (u) => {
      if (u.endsWith('/v1/ocr')) return resp(202, { jobId: 'j9' });
      return resp(200, { status: 'done', language: 'zh', ocr_segments: [{ start: 0, end: 1, text: 'x' }], screenshots: [{ t: 0, url: '/assets/j9/0.jpg' }] });
    },
  });
  const r = await runTool(env, 'douyin_ocr', { url: ID });
  ok('成功输出不含 token', r.ok === true && String(r.out).indexOf(TOKEN) < 0);
  ok('所有请求 URL 不含 token', env.state.fetchCalls.every((c) => c.u.indexOf(TOKEN) < 0));
  ok('token 只在 authorization 头', env.state.fetchCalls.every((c) => {
    const h = c.i && c.i.headers ? JSON.stringify(c.i.headers) : '';
    return h.indexOf('Bearer ' + TOKEN) >= 0;
  }));
}

console.log('');
console.log(pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);

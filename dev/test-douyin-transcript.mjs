// dev/test-douyin-transcript.mjs — 抖音逐字稿（douyin_transcript / douyin_note.transcript）单测
// 用法: node dev/test-douyin-transcript.mjs
//
// 覆盖 spec AC7 的八组 + 三态新增组：
//   [1] 未配置零请求   [2] 错误映射与请求形状   [3] 轮询到 done   [4] 超时（有界轮询）
//   [5] play_addr 白名单/兜底   [6] 笔记失败仍落盘   [7] transcript:false 强制关   [8] 取消
//   [9] auto 三态   [10] 后端地址一致性   [11] douyin_info 三态
// 不联网、不真等 2s：fetch / chrome.scripting / sleep / now 全部由沙箱注入。
// std: STD-053 | 项目测试口径（测试即契约，只追加断言）| 只新建文件、不修改既有断言；断言可判真假（无 || true）
// std: STD-001 | Chrome MV3 scripting.executeScript | [5] 锁自包含 / 只读 / 不 throw
// std: STD-006 | OWASP Top 10 2021 A02 | [2] 锁 token 只进请求头、credentials:'omit'、URL 不含 token
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const ID = '7300000000000000001';
const PLAY = 'https://v3-web.douyinvod.com/v.mp4';
const BASE = 'https://douyin-helper.xiaozhai.dev';
const TOKEN = 'tok-SECRET-123';
// 提醒文案独立字面量（spec §3 逐字符；与 lib/douyin.js#TRANSCRIPT_UNCONFIGURED_NOTE 由 test-douyin 组 [12] 比对）
const NOTICE = '逐字稿：未配置抖音助手后端（设置里填地址与 token 后可自动生成）';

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
 * 宿主沙箱：只给浏览器内置对象 + 桩。
 * - fetch 全部由 cfg.fetchImpl 决定（绝不发真实请求）
 * - sleep 只记录请求的毫秒数并立刻 resolve（不真等 2s）
 * - now 用可推进的假时钟
 * - executeScript 按注入函数名路由（douyinInfo / douyinComments / douyinPlayAddr）
 */
function loadHost(cfg = {}) {
  const state = { fetchCalls: [], injectCalls: [], sleeps: [], notes: [], tabsRemoved: [] };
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
    saveNote: cfg.saveNote || ((text, name) => state.notes.push({ text, name })),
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

/* ── [0] 契约 ───────────────────────────────────────────────────────────────── */
console.log('[0] 契约（工具注册 / schema 形状）');
{
  const env = loadHost();
  eq('DOUYIN 载入后工具数 21', env.host.tools.length, 21);
  const names = env.host.tools.filter((x) => /^douyin_/.test(x.name)).map((x) => x.name).sort();
  eq('抖音工具集', names, ['douyin_collection', 'douyin_info', 'douyin_note', 'douyin_transcript']);
  const t = env.tool('douyin_transcript');
  ok('douyin_transcript 已注册', !!t);
  const p = (t && t.input_schema && t.input_schema.properties) || {};
  eq('url 形状', p.url && p.url.type, 'string');
  eq('maxWaitSec 形状', p.maxWaitSec && p.maxWaitSec.type, 'integer');
  ok('required 为空数组', Array.isArray(t.input_schema.required) && t.input_schema.required.length === 0);
  const np = (env.tool('douyin_note').input_schema.properties) || {};
  eq('douyin_note 追加 transcript', np.transcript && np.transcript.type, 'boolean');
  eq('douyin_note 追加 transcriptMaxWaitSec', np.transcriptMaxWaitSec && np.transcriptMaxWaitSec.type, 'integer');
  ok('douyin_info 不出现逐字稿参数（不改 DOUYIN_SCHEMA）', !('transcript' in (env.tool('douyin_info').input_schema.properties || {})));
}

/* ── [1] 未配置：零请求、零注入 ─────────────────────────────────────────────── */
console.log('[1] 未配置后端：报错且不发任何请求');
{
  const env = loadHost({ token: '' });
  const r = await runTool(env, 'douyin_transcript', { url: ID });
  ok('token 为空 → 抛错', r.ok === false, r.msg);
  ok('文案含「未配置抖音助手后端」', r.ok === false && r.msg.indexOf('未配置抖音助手后端') >= 0);
  eq('fetch 调用 0 次', env.state.fetchCalls.length, 0);
  eq('页面注入 0 次', env.state.injectCalls.length, 0);

  const env2 = loadHost({ token: '' });
  const r2 = await runTool(env2, 'douyin_transcript', { url: ID, maxWaitSec: 60 });
  ok('设置 maxWaitSec 也不提前请求', r2.ok === false && env2.state.fetchCalls.length === 0);
}

/* ── [2] 错误映射 + 请求形状 ───────────────────────────────────────────────── */
console.log('[2] 错误映射（401 / 429 / 500 / 连不上）与请求形状');
{
  const cases = [
    { status: 401, words: ['401', 'token'], name: '401 → 401+token' },
    { status: 429, words: ['429', '限流'], name: '429 → 429+限流' },
    { status: 500, words: ['500', '后端'], name: '500 → 500+后端' },
  ];
  for (const c of cases) {
    const env = loadHost({ fetchImpl: () => resp(c.status, { detail: 'x' }) });
    const r = await runTool(env, 'douyin_transcript', { url: ID });
    ok(c.name, r.ok === false && c.words.every((w) => r.msg.indexOf(w) >= 0), r.msg && r.msg.slice(0, 60));
    const call = env.state.fetchCalls[0] || { u: '', i: {} };
    eq(c.name + ' · 只发一次 POST', env.state.fetchCalls.length, 1);
    eq(c.name + ' · credentials=omit', call.i.credentials, 'omit');
    ok(c.name + ' · authorization 头带 Bearer', /Bearer\s+\S+/i.test(JSON.stringify(call.i.headers || {})));
    ok(c.name + ' · URL 不含 token', call.u.indexOf(TOKEN) < 0);
    ok(c.name + ' · URL 是 /v1/transcribe', call.u === BASE + '/v1/transcribe', call.u);
    const body = JSON.parse((call.i && call.i.body) || '{}');
    eq(c.name + ' · body 精确', body, { play_addr: PLAY, lang: 'zh' });
  }

  const envNet = loadHost({ fetchImpl: () => { throw new Error('getaddrinfo ENOTFOUND'); } });
  const rNet = await runTool(envNet, 'douyin_transcript', { url: ID });
  ok('fetch reject → 连不上', rNet.ok === false && rNet.msg.indexOf('连不上') >= 0, rNet.msg && rNet.msg.slice(0, 60));

  const envBad = loadHost({ base: 'http://192.168.1.9:8000' });
  const rBad = await runTool(envBad, 'douyin_transcript', { url: ID });
  ok('公网 http base → 后端地址不合法', rBad.ok === false && rBad.msg.indexOf('后端地址不合法') >= 0);
  eq('base 非法时零请求', envBad.state.fetchCalls.length, 0);

  const envJob = loadHost({ fetchImpl: () => resp(202, {}) });
  const rJob = await runTool(envJob, 'douyin_transcript', { url: ID });
  ok('202 但无 jobId → 可归因报错', rJob.ok === false && rJob.msg.indexOf('jobId') >= 0, rJob.msg && rJob.msg.slice(0, 60));
}

/* ── [3] 轮询到 done ───────────────────────────────────────────────────────── */
console.log('[3] 轮询到 done：先 202，再 running → done');
{
  let polls = 0;
  const env = loadHost({
    fetchImpl: (u) => {
      if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'j1' });
      polls++;
      if (polls === 1) return resp(200, { status: 'running', progress: 0.5 });
      return resp(200, {
        status: 'done',
        language: 'zh',
        segments: [
          { start: 0, end: 4, text: '第一段' },
          { start: 4, end: 9, text: '第二段' },
          { start: 9, end: 12, text: '第三段' },
        ],
      });
    },
  });
  const r = await runTool(env, 'douyin_transcript', { url: ID });
  ok('成功返回纯文本', r.ok === true, r.ok ? '' : r.msg);
  const out = r.out || '';
  ok('含「语言：zh」', out.indexOf('语言：zh') >= 0);
  ok('含「段数：3」', out.indexOf('段数：3') >= 0);
  ok('含「耗时：」且 1 位小数', /耗时：\d+\.\ds/.test(out));
  ok('含 [00:00] 时间戳行', /\[00:00\] 第一段/.test(out));
  ok('含 [00:04] / [00:09]', /\[00:04\] 第二段/.test(out) && /\[00:09\] 第三段/.test(out));
  ok('轮询 URL 含 /v1/jobs/j1', env.state.fetchCalls.some((c) => c.u === BASE + '/v1/jobs/j1'));
  ok('轮询带 authorization', env.state.fetchCalls.filter((c) => c.u.indexOf('/v1/jobs/') >= 0)
    .every((c) => /Bearer\s+\S+/i.test(JSON.stringify(c.i.headers || {}))));
  eq('注入走 MAIN 世界', env.state.injectCalls.filter((c) => c.name === 'douyinPlayAddr').map((c) => c.world), ['MAIN']);
  eq('轮询间隔 2s（用注入 sleep，不真等）', env.state.sleeps, [2000, 2000]);
  ok('输出里不含 token', out.indexOf(TOKEN) < 0);
}

/* ── [4] 超时：有界轮询 ───────────────────────────────────────────────────── */
console.log('[4] 超时：假时钟越过 maxWaitSec');
{
  const clock = { t: 0 };
  let gets = 0;
  const env = loadHost({
    clock,
    now: () => { clock.t += 2000; return clock.t; },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'j2' });
      gets++;
      return resp(200, { status: 'running' });
    },
  });
  const r = await runTool(env, 'douyin_transcript', { url: ID, maxWaitSec: 30 });
  ok('抛「转写超时」', r.ok === false && r.msg.indexOf('转写超时') >= 0, r.msg && r.msg.slice(0, 60));
  ok('说明任务可能仍在运行', r.ok === false && /仍在|仍在后端/.test(r.msg));
  ok('GET 次数有界（≤16）', gets <= 16, 'gets=' + gets);
  ok('sleep 间隔仍是 2s', env.state.sleeps.every((ms) => ms === 2000) && env.state.sleeps.length === gets);
}

/* ── [5] play_addr：页面层白名单 / 兜底 / 自包含 ───────────────────────────── */
console.log('[5] play_addr：SSR 精确命中 / DOM 兜底 / 白名单 / 无页面');
{
  const loadPage = (o = {}) => {
    const s = { console, URL, decodeURIComponent };
    if (o.document) s.document = o.document;
    if (o.window) s.window = o.window;
    s.location = { href: 'https://www.douyin.com/video/' + ID };
    s.globalThis = s;
    vm.createContext(s);
    vm.runInContext(pageCode, s);
    return s;
  };
  const emptyDoc = { querySelector: () => null, querySelectorAll: () => [] };
  const want = 'https://v3-web.douyinvod.com/want.mp4';
  const ssr = {
    aweme_list: [
      { aweme_id: '7300000000000000009', video: { play_addr: { url_list: ['https://v3-web.douyinvod.com/other.mp4'] } } },
      { aweme_id: ID, video: { play_addr: { url_list: [want, 'https://p3.douyinvod.com/want2.mp4'] } } },
    ],
  };
  let r = loadPage({ document: emptyDoc }).PAGE.douyinPlayAddr(ID);
  ok('无 window/document → __err', typeof r.__err === 'string');
  r = loadPage({ document: emptyDoc, window: { _ROUTER_DATA: ssr } }).PAGE.douyinPlayAddr(ID);
  ok('SSR 按 id 精确命中', r.ok === true && r.playAddr === want && /^ssr/.test(r.source));
  ok('debug.probed 非空', Array.isArray(r.debug.probed) && r.debug.probed.length > 0);
  const bad = { aweme_list: [{ aweme_id: ID, video: { play_addr: { url_list: ['https://evil.example.com/x.mp4'] } } }] };
  r = loadPage({ document: emptyDoc, window: { _ROUTER_DATA: bad } }).PAGE.douyinPlayAddr(ID);
  ok('白名单外 → blocked-domain 且不回直链', r.ok === false && r.reason === 'blocked-domain' && !r.playAddr);
  // verify F1：请求的作品不在 SSR 里、页面只有别的作品时，绝不能把别的作品直链当成功返回
  const onlyOther = {
    aweme_list: [{ aweme_id: '7300000000000000009', video: { play_addr: { url_list: ['https://v3-web.douyinvod.com/other.mp4'] } } }],
  };
  r = loadPage({ document: emptyDoc, window: { _ROUTER_DATA: onlyOther } }).PAGE.douyinPlayAddr(ID);
  ok('SSR 只有别的作品 → 失败且不回直链（F1 锁定）', r.ok === false && !r.playAddr, String(r.reason || ''));
  const vdoc = {
    querySelector: (sel) => (sel === 'video' ? { currentSrc: 'https://v3-web.douyinvod.com/dom.mp4', getAttribute: () => null } : null),
    querySelectorAll: () => [],
  };
  r = loadPage({ document: vdoc, window: {} }).PAGE.douyinPlayAddr(ID);
  ok('DOM <video> 兜底', r.ok === true && /dom\.mp4$/.test(r.playAddr) && r.source === 'dom');
  r = loadPage({ document: emptyDoc, window: {} }).PAGE.douyinPlayAddr(ID);
  ok('取不到 → no-play-addr', r.ok === false && r.reason === 'no-play-addr');
  const src = String(loadPage({ document: emptyDoc }).PAGE.douyinPlayAddr);
  ok('自包含：不引用 DOUYIN / PAGE.', src.indexOf('DOUYIN') < 0 && src.indexOf('PAGE.') < 0);
  ok('只读：不写 DOM / 不 eval', !/innerHTML|document\.write|eval\(/.test(src));

  const D = loadHost().s.DOUYIN;
  ok('白名单：douyinvod 子域', D.isAllowedPlayAddr('https://v3-web.douyinvod.com/a.mp4'));
  ok('白名单：bytecdn', D.isAllowedPlayAddr('https://v3.bytecdn.cn/a.mp4'));
  ok('白名单：douyin 子域', D.isAllowedPlayAddr('https://www.douyin.com/a'));
  ok('拒绝：evil.com', !D.isAllowedPlayAddr('https://evil.com/a.mp4'));
  ok('拒绝：javascript:', !D.isAllowedPlayAddr('javascript:alert(1)'));
  ok('拒绝：blob:', !D.isAllowedPlayAddr('blob:https://www.douyin.com/abc'));
  // verify F7：bytecdn 必须是点分段后缀，不能是子串（否则 notbytecdn.com / bytecdn.attacker.example 也放行）
  ok('拒绝：notbytecdn.com', !D.isAllowedPlayAddr('https://notbytecdn.com/a.mp4'));
  ok('拒绝：bytecdn.attacker.example', !D.isAllowedPlayAddr('https://bytecdn.attacker.example/a.mp4'));

  // verify F2：纯函数契约 —— ok:true 但 0 段必须按失败写 frontmatter（与正文一致）
  const emptyT = D.buildNote({ awemeId: ID, title: 't', author: 'a', type: 'video', statsKnown: false }, [], {
    url: 'https://www.douyin.com/video/' + ID,
    transcript: { requested: true, ok: true, language: 'zh', segments: [], reason: '' },
  });
  ok('0 段：transcript: false', /^transcript: false$/m.test(emptyT) && /^transcript_language: ""$/m.test(emptyT));
  ok('0 段：正文含「不代表」', emptyT.indexOf('不代表') >= 0);
}

/* ── [6] 笔记失败仍落盘 ───────────────────────────────────────────────────── */
console.log('[6] douyin_note{transcript:true} + 后端 500：文案笔记照常落盘');
{
  const env = loadHost({
    token: TOKEN,
    fetchImpl: (u) => (u.endsWith('/v1/transcribe') ? resp(500, { detail: 'boom' }) : resp(200, {})),
  });
  const r = await runTool(env, 'douyin_note', { url: ID, transcript: true });
  ok('不抛错（失败只记录原因）', r.ok === true, r.ok ? '' : r.msg);
  eq('saveNote 调用 1 次', env.state.notes.length, 1);
  const md = (env.state.notes[0] && env.state.notes[0].text) || '';
  ok('md 含 ## 文案', md.indexOf('## 文案') >= 0);
  ok('md 含 ## 逐字稿', md.indexOf('## 逐字稿') >= 0);
  ok('md 含「逐字稿未取到：」', md.indexOf('逐字稿未取到：') >= 0);
  ok('frontmatter transcript: false', /^transcript: false$/m.test(md));
  ok('frontmatter transcript_language: ""', /^transcript_language: ""$/m.test(md));
  ok('md 不含 token', md.indexOf(TOKEN) < 0);
  ok('报告行写明未取到原因', typeof r.out === 'string' && r.out.indexOf('逐字稿未取到') >= 0);

  // AC5 成功分支（verify F8：原八组只覆盖失败分支，成功路径没锁）
  const envOk = loadHost({
    token: TOKEN,
    fetchImpl: (u) => {
      if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'j6' });
      return resp(200, {
        status: 'done',
        language: 'zh',
        segments: [
          { start: 0, end: 2, text: '第一句' },
          { start: 2, end: 4, text: '第二句' },
          { start: 4, end: 6, text: '第三句' },
        ],
      });
    },
  });
  const okR = await runTool(envOk, 'douyin_note', { url: ID, transcript: true });
  ok('成功分支不抛错', okR.ok === true, okR.ok ? '' : okR.msg);
  eq('成功分支 saveNote 1 次', envOk.state.notes.length, 1);
  const mdOk = (envOk.state.notes[0] && envOk.state.notes[0].text) || '';
  ok('成功分支 transcript: true', /^transcript: true$/m.test(mdOk));
  ok('成功分支 transcript_language: "zh"', /^transcript_language: "zh"$/m.test(mdOk));
  ok('成功分支含 ## 逐字稿 + [00:00] 第一句', mdOk.indexOf('## 逐字稿') >= 0 && mdOk.indexOf('[00:00] 第一句') >= 0);
  ok('成功分支 md 不含 token', mdOk.indexOf(TOKEN) < 0);
}

/* ── [7] transcript:false 强制关：输出与既有笔记一致（不传=auto 见 [9]） ──────── */
console.log('[7] transcript:false 强制关：输出与既有笔记一致（不传=auto 见 [9]）');
{
  for (const input of [{ url: ID, transcript: false }]) {
    const env = loadHost({ fetchImpl: () => resp(200, {}) });
    const r = await runTool(env, 'douyin_note', input);
    ok('不传/关掉时成功落盘（' + JSON.stringify(input.transcript) + '）', r.ok === true && env.state.notes.length === 1);
    const md = (env.state.notes[0] && env.state.notes[0].text) || '';
    ok('md 不含 transcript: 键（' + JSON.stringify(input.transcript) + '）', md.indexOf('transcript:') < 0);
    ok('md 不含 ## 逐字稿（' + JSON.stringify(input.transcript) + '）', md.indexOf('## 逐字稿') < 0);
    eq('零 fetch（' + JSON.stringify(input.transcript) + '）', env.state.fetchCalls.length, 0);
    ok('报告不出现逐字稿行（' + JSON.stringify(input.transcript) + '）', r.ok && r.out.indexOf('逐字稿') < 0);
  }
}

/* ── [8] 取消 ─────────────────────────────────────────────────────────────── */
console.log('[8] 取消：已 abort / 轮询中 abort');
{
  const ac = new AbortController();
  ac.abort();
  const env = loadHost({ fetchImpl: () => resp(202, { jobId: 'j3' }) });
  const r = await runTool(env, 'douyin_transcript', { url: ID }, { signal: ac.signal });
  ok('预先 abort → 抛「已取消」', r.ok === false && r.msg.indexOf('已取消') >= 0, r.msg && r.msg.slice(0, 60));
  eq('abort 后零请求', env.state.fetchCalls.length, 0);

  const ac2 = new AbortController();
  let gets = 0;
  const env2 = loadHost({
    fetchImpl: async (u, i) => {
      if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'j4' });
      gets++;
      ac2.abort();
      return resp(200, { status: 'running' });
    },
  });
  const r2 = await runTool(env2, 'douyin_transcript', { url: ID }, { signal: ac2.signal });
  ok('轮询中 abort → 抛「已取消」', r2.ok === false && r2.msg.indexOf('已取消') >= 0, r2.msg && r2.msg.slice(0, 60));
  eq('abort 后 GET 不再增长', gets, 1);
  eq('总请求数 = 1 POST + 1 GET', env2.state.fetchCalls.length, 2);
}

/* ── [9] auto：未配置零请求 + 提醒；已配置自动转写；transcript:false 强制关 ────── */
console.log('[9] auto：未配置零请求 + 提醒；已配置自动转写；transcript:false 强制关');
{
  // 9.1 未配 token + auto（未传参数）
  // std: STD-005 | OWASP ASVS 4.0.3 V5 | 未配置零外发：0 fetch、0 次 douyinPlayAddr 注入
  const env = loadHost({ token: '', fetchImpl: () => resp(200, {}) });
  const r = await runTool(env, 'douyin_note', { url: ID });
  ok('9.1 auto 未配置：不抛错（笔记照常执行）', r.ok === true, r.ok ? '' : r.msg);
  eq('9.1 notes 落盘 1 次', env.state.notes.length, 1);
  eq('9.1 零 fetch', env.state.fetchCalls.length, 0);
  ok('9.1 无 douyinPlayAddr 注入', env.state.injectCalls.every((c) => c.name !== 'douyinPlayAddr'),
    JSON.stringify(env.state.injectCalls.map((c) => c.name)));
  const md = (env.state.notes[0] && env.state.notes[0].text) || '';
  ok('9.1 md 含 ## 逐字稿 小节', md.indexOf('## 逐字稿') >= 0);
  ok('9.1 md 含 NOTICE 原文', md.indexOf(NOTICE) >= 0);
  ok('9.1 md 不含「逐字稿未取到」（未配置 ≠ 失败）', md.indexOf('逐字稿未取到') < 0);
  ok('9.1 md 写 transcript: false', /^transcript: false$/m.test(md));
  ok('9.1 md 写 transcript_language: ""（成对不变量）', /^transcript_language: ""$/m.test(md));
  ok('9.1 摘要行含 NOTICE', typeof r.out === 'string' && r.out.indexOf(NOTICE) >= 0);
  ok('9.1 md 不含 token', md.indexOf(TOKEN) < 0);

  // 9.2 已配 token + auto（未传参数）→ 自动转写
  let polls = 0;
  const env2 = loadHost({
    token: TOKEN,
    fetchImpl: (u) => {
      if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'j9' });
      polls++;
      if (polls === 1) return resp(200, { status: 'running' });
      return resp(200, {
        status: 'done',
        language: 'zh',
        segments: [
          { start: 0, end: 2, text: '第一句' },
          { start: 2, end: 4, text: '第二句' },
          { start: 4, end: 6, text: '第三句' },
        ],
      });
    },
  });
  const r2 = await runTool(env2, 'douyin_note', { url: ID });
  ok('9.2 auto 已配置：不抛错', r2.ok === true, r2.ok ? '' : r2.msg);
  ok('9.2 fetch ≥ 2（1 POST + ≥1 GET）', env2.state.fetchCalls.length >= 2, 'calls=' + env2.state.fetchCalls.length);
  eq('9.2 首个请求是 POST /v1/transcribe', env2.state.fetchCalls[0] && env2.state.fetchCalls[0].u, BASE + '/v1/transcribe');
  const playCalls = env2.state.injectCalls.filter((c) => c.name === 'douyinPlayAddr');
  ok('9.2 取播放直链且走 MAIN 世界', playCalls.length === 1 && playCalls[0].world === 'MAIN',
    JSON.stringify(playCalls.map((c) => c.world)));
  const md2 = (env2.state.notes[0] && env2.state.notes[0].text) || '';
  ok('9.2 md 含 ## 逐字稿 + [00:00] 第一句', md2.indexOf('## 逐字稿') >= 0 && md2.indexOf('[00:00] 第一句') >= 0);
  ok('9.2 md 写 transcript: true', /^transcript: true$/m.test(md2));
  ok('9.2 摘要行含「逐字稿：3 段」', typeof r2.out === 'string' && r2.out.indexOf('逐字稿：3 段') >= 0);
  ok('9.2 md 不含 token', md2.indexOf(TOKEN) < 0);
  ok('9.2 返回值不含 token', typeof r2.out === 'string' && r2.out.indexOf(TOKEN) < 0);

  // 9.3 transcript:false + 已配 token → 强制关（零请求、无键）
  const env3 = loadHost({ token: TOKEN, fetchImpl: () => resp(200, {}) });
  const r3 = await runTool(env3, 'douyin_note', { url: ID, transcript: false });
  ok('9.3 强制关：不抛错', r3.ok === true, r3.ok ? '' : r3.msg);
  eq('9.3 零 fetch', env3.state.fetchCalls.length, 0);
  ok('9.3 无 douyinPlayAddr 注入', env3.state.injectCalls.every((c) => c.name !== 'douyinPlayAddr'));
  const md3 = (env3.state.notes[0] && env3.state.notes[0].text) || '';
  ok('9.3 md 不含 transcript: 键', md3.indexOf('transcript:') < 0);
  ok('9.3 md 不含 ## 逐字稿', md3.indexOf('## 逐字稿') < 0);
  ok('9.3 报告不出现逐字稿行', typeof r3.out === 'string' && r3.out.indexOf('逐字稿') < 0);

  // 9.4 强制开但未配置 → 零请求 + 失败分支（「逐字稿未取到：」，不是 NOTICE 一行）
  const env4 = loadHost({ token: '', fetchImpl: () => resp(200, {}) });
  const r4 = await runTool(env4, 'douyin_note', { url: ID, transcript: true });
  ok('9.4 强制开未配置：不抛错', r4.ok === true, r4.ok ? '' : r4.msg);
  eq('9.4 零 fetch', env4.state.fetchCalls.length, 0);
  eq('9.4 notes 落盘 1 次', env4.state.notes.length, 1);
  const md4 = (env4.state.notes[0] && env4.state.notes[0].text) || '';
  ok('9.4 md 含「逐字稿未取到：」', md4.indexOf('逐字稿未取到：') >= 0);
  ok('9.4 md 写 transcript: false', /^transcript: false$/m.test(md4));
  ok('9.4 失败分支不写 NOTICE 一行（与 9.1 语义区分）', md4.indexOf(NOTICE) < 0);
  ok('9.4 摘要行含「逐字稿未取到：」', typeof r4.out === 'string' && r4.out.indexOf('逐字稿未取到：') >= 0);
}

/* ── [10] 后端地址一致性（AC3 机检 / AC4 唯一写法）───────────────────────────── */
console.log('[10] 后端地址一致性：源码/文档只有一种写法 + README/HANDOFF 写明地址');
{
  // std: STD-046 | 项目既有约定（地址单源）| 代码里只有 DOUYIN_DEFAULT_BASE 一个源，文档与它逐字符一致
  const CANON = BASE; // 'https://douyin-helper.xiaozhai.dev'
  // 禁写形状用拼接构造：避免本文件自身的断言字符串被扫描命中
  const BAD_HTTP = 'http' + '://douyin-helper';
  const BAD_PORT = 'douyin-helper.xiaozhai.dev' + ':';
  const FILES = [
    'sidepanel.js', 'sidepanel.html', 'lib/host-chrome.js', 'lib/douyin.js',
    'README.md', 'docs/HANDOFF.md', 'skills/douyin-to-markdown.md',
    'dev/test-douyin-transcript.mjs', 'dev/test-douyin.mjs',
  ];
  const text = {};
  await Promise.all(FILES.map(async (f) => { text[f] = await readFile(f, 'utf8'); }));

  const URL_RE = /https?:\/\/[^\s"'`)<>\]]*douyin-helper[^\s"'`)<>\]]*/g;
  const hits = [];
  for (const f of FILES) {
    const found = String(text[f] || '').match(URL_RE) || [];
    for (const u of found) hits.push({ file: f, url: u });
  }
  ok('10.1 扫到 douyin-helper 地址（文件路径有效）', hits.length > 0, 'hits=' + hits.length);
  const badUrls = hits.filter((h) => h.url !== CANON);
  ok('10.2 所有地址逐字符等于规范地址', badUrls.length === 0,
    badUrls.map((h) => h.file + ' → ' + h.url).join(' | '));
  const withHttp = FILES.filter((f) => String(text[f] || '').indexOf(BAD_HTTP) >= 0);
  ok('10.3 无明文 http 写法', withHttp.length === 0, withHttp.join(','));
  const withPort = FILES.filter((f) => String(text[f] || '').indexOf(BAD_PORT) >= 0);
  ok('10.4 无带端口的写法', withPort.length === 0, withPort.join(','));
  ok('10.5 README.md 写明后端地址', String(text['README.md']).indexOf(CANON) >= 0);
  ok('10.6 docs/HANDOFF.md 写明后端地址', String(text['docs/HANDOFF.md']).indexOf(CANON) >= 0);
  ok('10.7 DOUYIN_DEFAULT_BASE 仍是规范地址（唯一代码源）',
    String(text['lib/host-chrome.js']).indexOf("const DOUYIN_DEFAULT_BASE = '" + CANON + "'") >= 0);
}

/* ── [11] douyin_info 三态（schema 不变，运行期读 input.transcript）───────────── */
console.log('[11] douyin_info：auto 未配置给提醒 / auto 已配置给逐字稿 / transcript:false 不追加');
{
  // 11.1 auto + 未配置 → 一行 NOTICE（不是「逐字稿（」块）
  const env = loadHost({ token: '', fetchImpl: () => resp(200, {}) });
  const r = await runTool(env, 'douyin_info', { url: ID });
  ok('11.1 不抛错', r.ok === true, r.ok ? '' : r.msg);
  eq('11.1 零 fetch', env.state.fetchCalls.length, 0);
  ok('11.1 out 含 NOTICE', typeof r.out === 'string' && r.out.indexOf(NOTICE) >= 0);
  ok('11.1 out 不含「逐字稿（」块', typeof r.out === 'string' && r.out.indexOf('逐字稿（') < 0);

  // 11.2 auto + 已配置 → 逐字稿块
  const env2 = loadHost({
    token: TOKEN,
    fetchImpl: (u) => {
      if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'j11' });
      return resp(200, {
        status: 'done',
        language: 'zh',
        segments: [
          { start: 0, end: 2, text: '第一句' },
          { start: 2, end: 4, text: '第二句' },
          { start: 4, end: 6, text: '第三句' },
        ],
      });
    },
  });
  const r2 = await runTool(env2, 'douyin_info', { url: ID });
  ok('11.2 不抛错', r2.ok === true, r2.ok ? '' : r2.msg);
  ok('11.2 fetch ≥ 2（1 POST + ≥1 GET）', env2.state.fetchCalls.length >= 2, 'calls=' + env2.state.fetchCalls.length);
  const out2 = typeof r2.out === 'string' ? r2.out : '';
  ok('11.2 out 含「逐字稿（3 段，语言 zh）：」', out2.indexOf('逐字稿（3 段，语言 zh）：') >= 0);
  ok('11.2 out 含 [00:00] 第一句', /\[00:00\] 第一句/.test(out2));
  ok('11.2 out 不含 token', out2.indexOf(TOKEN) < 0);

  // 11.3 transcript:false → 不追加任何内容（运行期可读到，schema 不变）
  const env3 = loadHost({ token: TOKEN, fetchImpl: () => resp(200, {}) });
  const r3 = await runTool(env3, 'douyin_info', { url: ID, transcript: false });
  ok('11.3 不抛错', r3.ok === true, r3.ok ? '' : r3.msg);
  eq('11.3 零 fetch', env3.state.fetchCalls.length, 0);
  ok('11.3 out 不含「逐字稿」', typeof r3.out === 'string' && r3.out.indexOf('逐字稿') < 0);

  // 11.4 schema 不变：douyin_info 仍无 transcript 属性（spec C-1 既有断言回归）
  const env4 = loadHost();
  ok('11.4 douyin_info schema 仍无 transcript 参数',
    !('transcript' in (env4.tool('douyin_info').input_schema.properties || {})));
}

console.log('');
console.log(pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);

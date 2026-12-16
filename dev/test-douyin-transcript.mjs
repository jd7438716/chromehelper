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

const [douyinCode, pageCode, hostCode, videoCode, recorderCode] = await Promise.all([
  readFile('lib/douyin.js', 'utf8'),
  readFile('lib/page-fns.js', 'utf8'),
  readFile('lib/host-chrome.js', 'utf8'),
  readFile('lib/video.js', 'utf8'),
  readFile('lib/recorder.js', 'utf8'),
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
  const state = { fetchCalls: [], injectCalls: [], sleeps: [], notes: [], logs: [], tabsRemoved: [], storageSets: [], tabUpdates: [], tabCreated: 0 };
  const clock = cfg.clock || { t: 0 };
  const tab = { id: 7, status: 'complete', url: 'https://www.douyin.com/video/' + ID, mutedInfo: { muted: false } };
  const mutedById = new Map(); // 静音状态要能"读回"：录音前后是否真的恢复，只能靠它判
  const tabsStub = cfg.tabs || {
    query: async () => [],
    get: async (id) => Object.assign({}, tab, { id: id == null ? tab.id : id, mutedInfo: { muted: !!mutedById.get(id) } }),
    // 每次新建都给不同 id：多标签页并发时每条任务必须落在自己的页上
    create: async (o) => ({ id: 8 + state.tabCreated++, status: 'loading', url: (o && o.url) || '', mutedInfo: { muted: false } }),
    // 记下静音调用（录音期间静音 / 结束后恢复），供断言
    update: async (id, props) => {
      state.tabUpdates.push({ id: id, props: props || {} });
      if (props && Object.prototype.hasOwnProperty.call(props, 'muted')) mutedById.set(id, !!props.muted);
      return {};
    },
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
    storage: {
      local: {
        get: async () => ({}),
        // 只多记一笔（进度写入可见性），既有用例只读不写，行为不变
        set: async (v) => { state.storageSets.push(v); },
      },
    },
  };
  const s = {
    console, URL, setTimeout, clearTimeout, AbortController,
    // 录音兜底链路要用 Node 的同名全局（vm context 里没有浏览器/Node 全局）：
    // recordTabAudio 造 Blob、ytUploadAudio 用 FormData、分片解码用 atob。属新增，不改既有用例行为。
    Blob, FormData, atob,
    fetch: async (u, i) => {
      state.fetchCalls.push({ u: String(u), i: i || {} });
      if (cfg.fetchImpl) return cfg.fetchImpl(String(u), i || {}, state);
      return resp(200, {});
    },
    chrome: chromeStub,
  };
  s.globalThis = s;
  vm.createContext(s);
  // 可选：把笔记库桩挂到沙箱（B2 复用旧笔记要用 g.NOTES_STORE）；不传 = 既有行为（没有笔记库）
  // std: STD-053 | 项目测试口径（测试即契约，只追加）| 新增可选注入，既有用例一条断言都不改
  if (cfg.notesStore) s.NOTES_STORE = cfg.notesStore;
  // 录音兜底链路复用 ytUploadAudio / ytPollTranscribeJob（lib/host-chrome.js 里的上传+轮询），
  // 它们依赖 lib/video.js 的纯函数层 → 只有显式 withVideo 的组才加载真文件（会在该 env 里注册 youtube_* 工具，
  // 工具数断言在别组，不受影响；用真代码而不是桩，避免测桩）。
  if (cfg.withVideo) vm.runInContext(videoCode, s);
  // 生产顺序是 recorder → host（recorder.js 提供错误文案与码率/上限口径）；录音失败码的文案要靠它。
  if (cfg.withVideo) vm.runInContext(recorderCode, s);
  for (const f of [douyinCode, pageCode, hostCode]) vm.runInContext(f, s);
  const host = s.CHROME_HOST.makeHost({
    getDouyinBackend: () => ({
      base: cfg.base === undefined ? BASE : cfg.base,
      token: cfg.token === undefined ? TOKEN : cfg.token,
    }),
    sleep: (ms) => { state.sleeps.push(ms); return Promise.resolve(); },
    now: typeof cfg.now === 'function' ? cfg.now : () => clock.t,
    // 只新增收集器，既有用例默认行为不变（saveNote 默认仍是 notes 收集器）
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

/* ── [0] 契约 ───────────────────────────────────────────────────────────────── */
console.log('[0] 契约（工具注册 / schema 形状）');
{
  const env = loadHost();
  // 新增 douyin_ocr（AC1）：22 → 23（21 + save_note + douyin_ocr）；工具名集合同步加 douyin_ocr
  // 新增 douyin_batch（R3）：抖音工具 +1 → 30（23 + douyin_batch + 4 页面取数 + page_wait/page_dom）
  eq('DOUYIN 载入后工具数 32（24 + 6 页面取数 + tab_record + backend_jobs）', env.host.tools.length, 32);
  const names = env.host.tools.filter((x) => /^douyin_/.test(x.name)).map((x) => x.name).sort();
  eq('抖音工具集', names, ['douyin_batch', 'douyin_collection', 'douyin_info', 'douyin_note', 'douyin_ocr', 'douyin_transcript']);
  // AC1/AC2：save_note 与抖音工具同一闸门；schema 形状锁定
  ok('save_note 在工具名单内', env.host.tools.some((x) => x.name === 'save_note'));
  const sn = (env.tool('save_note') || {}).input_schema || {};
  eq('save_note required 含 filename / content / tags', sn.required, ['filename', 'content', 'tags']);
  eq('save_note filename/content/folder 是 string、tags 是 array<string>',
    [sn.properties.filename.type, sn.properties.content.type, sn.properties.folder.type, sn.properties.tags.type, sn.properties.tags.items.type],
    ['string', 'string', 'string', 'array', 'string']);
  eq('douyin_note 追加 embedImages=boolean',
    (env.tool('douyin_note').input_schema.properties.embedImages || {}).type, 'boolean');
  ok('douyin_info 不出现 embedImages（不改 DOUYIN_SCHEMA）',
    !('embedImages' in (env.tool('douyin_info').input_schema.properties || {})));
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

  // 多档 bit_rate 取最高清晰度（OCR 质量）+ 白名单由参数注入
  const ranked = { aweme_list: [{ aweme_id: ID, video: { bit_rate: [
    { gear_name: 'normal_540_0', play_addr: { url_list: ['https://v26-web.douyinvod.com/540.mp4'] } },
    { gear_name: 'normal_720_0', play_addr: { url_list: ['https://v26-web.douyinvod.com/720.mp4'] } },
    { gear_name: 'adapt_lowest_1440_1', play_addr: { url_list: ['https://v26-web.douyinvod.com/1440.mp4'] } },
  ] } }] };
  r = loadPage({ document: emptyDoc, window: { _ROUTER_DATA: ranked } }).PAGE.douyinPlayAddr(ID);
  ok('多档 bit_rate 取最高清晰度', r.ok === true && /1440/.test(r.playAddr), String(r.playAddr || r.reason));
  r = loadPage({ document: emptyDoc, window: { _ROUTER_DATA: ranked } }).PAGE.douyinPlayAddr(ID, ['example.com']);
  ok('白名单参数生效（宿主与页面同一份规则）', r.ok === false && !r.playAddr, String(r.reason || ''));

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
  const r = await runTool(env, 'douyin_note', { url: ID, transcript: true, ocr: false });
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
  const okR = await runTool(envOk, 'douyin_note', { url: ID, transcript: true, ocr: false });
  ok('成功分支不抛错', okR.ok === true, okR.ok ? '' : okR.msg);
  eq('成功分支 saveNote 1 次', envOk.state.notes.length, 1);
  const mdOk = (envOk.state.notes[0] && envOk.state.notes[0].text) || '';
  ok('成功分支 transcript: true', /^transcript: true$/m.test(mdOk));
  ok('成功分支 transcript_language: "zh"', /^transcript_language: "zh"$/m.test(mdOk));
  ok('成功分支含 ## 逐字稿 + [00:00] 第一句', mdOk.indexOf('## 逐字稿') >= 0 && mdOk.indexOf('[00:00] 第一句') >= 0);
  ok('成功分支 md 不含 token', mdOk.indexOf(TOKEN) < 0);
}

/* ── [7] transcript:false 强制关：输出与既有笔记一致（ocr 已显式关；不传=auto 见 [9]） ── */
console.log('[7] transcript:false 强制关：输出与既有笔记一致（ocr 已显式关；不传=auto 见 [9]）');
{
  for (const input of [{ url: ID, transcript: false, ocr: false }]) {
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
  // auto 逐字稿 + auto OCR 各取一次播放直链：默认两处增强都开，恰好 2 次（未配置才零外发）
  // AC5.2 要求不得放宽：原 ===1 精确更新为 ===2，而不是 >=2（>= 会放过 3 次以上的重复取链）
  ok('9.2 取播放直链恰好 2 次且走 MAIN 世界', playCalls.length === 2 && playCalls.every((c) => c.world === 'MAIN'),
    JSON.stringify(playCalls.map((c) => c.world)));
  const md2 = (env2.state.notes[0] && env2.state.notes[0].text) || '';
  ok('9.2 md 含 ## 逐字稿 + [00:00] 第一句', md2.indexOf('## 逐字稿') >= 0 && md2.indexOf('[00:00] 第一句') >= 0);
  ok('9.2 md 写 transcript: true', /^transcript: true$/m.test(md2));
  ok('9.2 摘要行含「逐字稿：3 段」', typeof r2.out === 'string' && r2.out.indexOf('逐字稿：3 段') >= 0);
  ok('9.2 md 不含 token', md2.indexOf(TOKEN) < 0);
  ok('9.2 返回值不含 token', typeof r2.out === 'string' && r2.out.indexOf(TOKEN) < 0);

  // 9.3 transcript:false + ocr:false + 已配 token → 强制关（零请求、无键）
  const env3 = loadHost({ token: TOKEN, fetchImpl: () => resp(200, {}) });
  const r3 = await runTool(env3, 'douyin_note', { url: ID, transcript: false, ocr: false });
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

/* ── [12] save_note：文件名清洗 / 体积 / 宿主不支持（AC1）────────────────────── */
console.log('[12] save_note：正常保存 / 路径穿越 / 体积上限 / 无宿主回调');
{
  // std: STD-005 | OWASP ASVS 4.0.3 V5/V12 | 文件名只取 basename + 非法字符 + `..`→`.` + 空名拒绝；目录由 folder 单独清洗
  const env = loadHost();
  const r = await runTool(env, 'save_note', { filename: '甲 - 学习笔记.md', content: '# 标题\n正文' });
  ok('正常保存不抛错', r.ok === true, r.ok ? '' : r.msg);
  eq('返回「已保存笔记：<name>」', r.out, '已保存笔记：甲 - 学习笔记.md');
  eq('saveNote 收到 (content, 清洗后文件名)', env.state.notes[0], { text: '# 标题\n正文', name: '甲 - 学习笔记.md' });
  eq('saveNote 只调用 1 次', env.state.notes.length, 1);

  const envPath = loadHost();
  const rPath = await runTool(envPath, 'save_note', { filename: '../../etc/passwd.md', content: 'x' });
  ok('路径穿越被削成 basename', rPath.ok === true && envPath.state.notes[0].name === 'passwd.md',
    envPath.state.notes[0] && envPath.state.notes[0].name);
  const envWin = loadHost();
  await runTool(envWin, 'save_note', { filename: '..\\..\\evil.md', content: 'x' });
  eq('反斜杠同样削成 basename', envWin.state.notes[0] && envWin.state.notes[0].name, 'evil.md');
  const envDots = loadHost();
  await runTool(envDots, 'save_note', { filename: 'a..b.md', content: 'x' });
  eq('`..` → `.`', envDots.state.notes[0] && envDots.state.notes[0].name, 'a.b.md');
  const envIllegal = loadHost();
  await runTool(envIllegal, 'save_note', { filename: 'bad<>:"|?*name.md', content: 'x' });
  eq('非法字符删除', envIllegal.state.notes[0] && envIllegal.state.notes[0].name, 'badname.md');
  const envCtl = loadHost();
  await runTool(envCtl, 'save_note', { filename: 'a\u0000\u001fb.md', content: 'x' });
  eq('控制字符删除', envCtl.state.notes[0] && envCtl.state.notes[0].name, 'ab.md');
  const envFolder = loadHost({
    saveNote: (text, name, meta) => {
      envFolder.state.notes.push({ text, name, folder: meta && meta.folder });
    },
  });
  await runTool(envFolder, 'save_note', { filename: 'n.md', content: 'x', folder: '学习笔记/抖音' });
  eq('folder 生效（名字仍取 basename，目录是 视频笔记/<主题>）', envFolder.state.notes[0],
    { text: 'x', name: 'n.md', folder: '视频笔记/学习笔记/抖音' });

  // 空内容允许（空笔记也落盘）；空文件名 / 全非法字符拒绝
  const envEmpty = loadHost();
  const rEmpty = await runTool(envEmpty, 'save_note', { filename: 'empty.md', content: '' });
  ok('content 空串允许落盘', rEmpty.ok === true && envEmpty.state.notes[0].text === '', rEmpty.ok ? '' : rEmpty.msg);

  const envNoName = loadHost();
  const rNoName = await runTool(envNoName, 'save_note', { filename: '   ', content: 'x' });
  ok('filename 空白 → 报错', rNoName.ok === false && rNoName.msg.indexOf('filename 不能为空') >= 0, rNoName.msg);
  eq('filename 空白不落盘', envNoName.state.notes.length, 0);

  const envJunk = loadHost();
  const rJunk = await runTool(envJunk, 'save_note', { filename: '///', content: 'x' });
  ok('清洗后为空 → 文件名不合法', rJunk.ok === false && rJunk.msg.indexOf('文件名不合法') >= 0, rJunk.msg);
  eq('清洗后为空不落盘', envJunk.state.notes.length, 0);

  const envBadContent = loadHost();
  const rBadContent = await runTool(envBadContent, 'save_note', { filename: 'x.md', content: 123 });
  ok('content 非字符串 → 报错', rBadContent.ok === false && rBadContent.msg.indexOf('content 必须是字符串') >= 0, rBadContent.msg);
  const envBadName = loadHost();
  const rBadName = await runTool(envBadName, 'save_note', { filename: 42, content: 'x' });
  ok('filename 非字符串 → 报错', rBadName.ok === false && rBadName.msg.indexOf('filename 不能为空') >= 0, rBadName.msg);

  // 体积：UTF-8 字节（不是字符数）
  const LIMIT = 5 * 1024 * 1024;
  const envExact = loadHost();
  const rExact = await runTool(envExact, 'save_note', { filename: 'limit.md', content: 'a'.repeat(LIMIT) });
  ok('ASCII 恰好 5MB → 允许', rExact.ok === true, rExact.ok ? '' : rExact.msg);
  const envOver = loadHost();
  const rOver = await runTool(envOver, 'save_note', { filename: 'over.md', content: 'a'.repeat(LIMIT + 1) });
  ok('ASCII 5MB+1 → 笔记内容过大', rOver.ok === false && rOver.msg.indexOf('笔记内容过大') >= 0, rOver.msg);
  eq('超限不落盘', envOver.state.notes.length, 0);
  const HAN_OK = Math.floor(LIMIT / 3); // 1747626 × 3 = 5242878 字节，仍在限内
  const envHanOk = loadHost();
  const rHanOk = await runTool(envHanOk, 'save_note', { filename: 'han.md', content: '汉'.repeat(HAN_OK) });
  ok('汉字按 3 字节计：限内通过', rHanOk.ok === true, rHanOk.ok ? '' : rHanOk.msg);
  const envHanOver = loadHost();
  const rHanOver = await runTool(envHanOver, 'save_note', { filename: 'han2.md', content: '汉'.repeat(HAN_OK + 1) });
  ok('汉字按 3 字节计：多 1 字越限', rHanOver.ok === false && rHanOver.msg.indexOf('笔记内容过大') >= 0, rHanOver.msg);

  // 宿主无 saveNote：返回字符串、不抛错、不落盘
  const envNull = loadHost({ saveNote: null });
  const rNull = await runTool(envNull, 'save_note', { filename: 'n.md', content: '预览内容' });
  ok('无 saveNote 不抛错', rNull.ok === true, rNull.ok ? '' : rNull.msg);
  ok('无 saveNote 返回「宿主不支持保存」', typeof rNull.out === 'string' && rNull.out.indexOf('宿主不支持保存') >= 0, String(rNull.out).slice(0, 40));
  ok('无 saveNote 返回内容预览', typeof rNull.out === 'string' && rNull.out.indexOf('预览内容') >= 0);
  eq('无 saveNote 不落盘', envNull.state.notes.length, 0);
}

/* ── [13] douyin_note.embedImages：取图 / base64 / 4MB / 非图片 / 失败（AC3 / AC4）── */
console.log('[13] douyin_note.embedImages：内嵌成功 / 超限跳过 / 非图片丢弃 / 取回失败 / 默认关');
{
  const IMG1 = 'https://p3-sign.douyinpic.com/a.jpg';
  const IMG2 = 'https://p3-sign.douyinpic.com/b.jpg';
  const COVER = 'https://p3-sign.douyinpic.com/c.jpg';
  const injectWith = (imgs, cover) => (req) => {
    if (req.func && req.func.name === 'douyinInfo') {
      return {
        ok: true,
        source: 'pathname',
        raw: {
          aweme_id: ID, desc: '带图作品',
          images: imgs.map((u) => ({ url_list: [u] })),
          cover: { url_list: [cover] },
          author: { nickname: '作者' }, statistics: {},
        },
        pageIdentity: { awemeId: ID, source: 'pathname' },
      };
    }
    if (req.func && req.func.name === 'douyinComments') {
      return { ok: true, comments: [], atBottom: true, hasArea: false, modal: false, login: false };
    }
    return { ok: true, playAddr: PLAY, source: 'dom' };
  };
  const imgResp = (type, bytes) => ({
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? type : null) },
    arrayBuffer: async () => bytes,
  });
  const small = new Uint8Array([1, 2, 3]);

  // 13.1 成功：封面 + 2 张图全部内嵌
  const envA = loadHost({ inject: injectWith([IMG1, IMG2], COVER), fetchImpl: () => imgResp('image/jpeg', small) });
  const rA = await runTool(envA, 'douyin_note', { url: ID, transcript: false, ocr: false, embedImages: true });
  ok('13.1 不抛错', rA.ok === true, rA.ok ? '' : rA.msg);
  const mdA = (envA.state.notes[0] && envA.state.notes[0].text) || '';
  // 有图集时 `## 图片` 只渲染图集（封面不占行），所以正文里是 2 条 data URI；封面也内嵌了（摘要 3 张）
  eq('13.1 图集两行都是 data URI', (mdA.match(/data:image\/jpeg;base64,/g) || []).length, 2);
  ok('13.1 原 URL 不再以 image 行出现',
    !mdA.includes(`![图片 1](${IMG1})`) && !mdA.includes(`![图片 2](${IMG2})`) && !mdA.includes(`![封面](${COVER})`));
  eq('13.1 串行顺序 = 封面 → 图集', envA.state.fetchCalls.map((c) => c.u), [COVER, IMG1, IMG2]);
  ok('13.1 取图 credentials=omit', envA.state.fetchCalls.every((c) => c.i.credentials === 'omit'));
  ok('13.1 摘要含内嵌计数', typeof rA.out === 'string' && rA.out.indexOf('图片内嵌：3 张 · 跳过 0 · 非图片 0') >= 0, String(rA.out).split('\n')[1]);
  eq('13.1 仍只落盘 1 次', envA.state.notes.length, 1);

  // 13.2 超 4MB：第一张图跳过，剩余不再请求
  const big = new Uint8Array(3 * 1024 * 1024); // base64 = 4MB，加封面后必超
  const envB = loadHost({
    inject: injectWith([IMG1, IMG2], COVER),
    fetchImpl: (u) => imgResp('image/jpeg', u === IMG1 ? big : small),
  });
  const rB = await runTool(envB, 'douyin_note', { url: ID, transcript: false, ocr: false, embedImages: true });
  ok('13.2 不抛错（超限不阻断）', rB.ok === true, rB.ok ? '' : rB.msg);
  const mdB = (envB.state.notes[0] && envB.state.notes[0].text) || '';
  ok('13.2 超限注记逐字符', mdB.includes(`（图片过大未内嵌：${IMG1}）`), '注记');
  ok('13.2 超限图无 image 行', !mdB.includes(`![图片 1](${IMG1})`) && !mdB.includes(`![图片 1](<`));
  ok('13.2 预算满后剩余图也写注记（不再请求）', mdB.includes(`（图片过大未内嵌：${IMG2}）`) && envB.state.fetchCalls.length === 2,
    'fetch=' + envB.state.fetchCalls.length);
  eq('13.2 仍落盘 1 次', envB.state.notes.length, 1);

  // 13.3 非图片类型：丢弃 + 保留 URL + 只记 debug + 摘要计数
  const envC = loadHost({
    inject: injectWith([IMG1], COVER),
    fetchImpl: (u) => imgResp(u === IMG1 ? 'text/html; charset=utf-8' : 'image/png', small),
  });
  const rC = await runTool(envC, 'douyin_note', { url: ID, transcript: false, ocr: false, embedImages: true });
  const mdC = (envC.state.notes[0] && envC.state.notes[0].text) || '';
  ok('13.3 非图片：正文无 data URI（封面不占行）', (mdC.match(/data:image\//g) || []).length === 0,
    'data=' + (mdC.match(/data:image\//g) || []).length);
  ok('13.3 非图片：原 URL 保留为 image 行', mdC.includes(`![图片 1](${IMG1})`));
  ok('13.3 非图片：不写注记', !mdC.includes('内嵌失败') && !mdC.includes('图片过大未内嵌'));
  ok('13.3 非图片：onLog 记 debug',
    envC.state.logs.some((e) => e && e.level === 'debug' && String(e.text).indexOf('非图片类型') >= 0),
    JSON.stringify(envC.state.logs.map((e) => e && e.text)));
  ok('13.3 摘要含「非图片 1」', typeof rC.out === 'string' && rC.out.indexOf('非图片 1') >= 0);

  // 13.4 取回失败：HTTP 500 → URL + 注记
  const envD = loadHost({
    inject: injectWith([IMG1], COVER),
    fetchImpl: (u) => (u === IMG1
      ? { ok: false, status: 500, headers: { get: () => null }, arrayBuffer: async () => small }
      : imgResp('image/png', small)),
  });
  const rD = await runTool(envD, 'douyin_note', { url: ID, transcript: false, ocr: false, embedImages: true });
  ok('13.4 不抛错（失败不阻断）', rD.ok === true, rD.ok ? '' : rD.msg);
  const mdD = (envD.state.notes[0] && envD.state.notes[0].text) || '';
  ok('13.4 失败：URL 保留 + 下一行注记', mdD.includes(`![图片 1](${IMG1})\n（内嵌失败：HTTP 500）`), '注记行');

  // 13.5 fetch 抛异常 → 可归因注记（截断）
  const envE = loadHost({
    inject: injectWith([IMG1], COVER),
    fetchImpl: (u) => {
      if (u === IMG1) throw new Error('boom-network');
      return imgResp('image/png', small);
    },
  });
  const rE = await runTool(envE, 'douyin_note', { url: ID, transcript: false, ocr: false, embedImages: true });
  const mdE2 = (envE.state.notes[0] && envE.state.notes[0].text) || '';
  ok('13.5 异常：URL + 「内嵌失败：」', rE.ok === true && mdE2.includes(`![图片 1](${IMG1})\n（内嵌失败：boom-network）`));

  // 13.6 embedImages 默认关（ocr 已显式关）：零图片请求、输出与旧版一致
  const envF = loadHost({ inject: injectWith([IMG1], COVER), fetchImpl: () => imgResp('image/jpeg', small) });
  const rF = await runTool(envF, 'douyin_note', { url: ID, transcript: false, ocr: false });
  eq('13.6 默认关：零 fetch', envF.state.fetchCalls.length, 0);
  const mdF = (envF.state.notes[0] && envF.state.notes[0].text) || '';
  ok('13.6 默认关：仍写 URL 行、无 data:', mdF.includes(`![图片 1](${IMG1})`) && !mdF.includes('data:'));
  ok('13.6 默认关：摘要不出现内嵌行', typeof rF.out === 'string' && rF.out.indexOf('图片内嵌') < 0);
  const envG = loadHost({ inject: injectWith([IMG1], COVER), fetchImpl: () => imgResp('image/jpeg', small) });
  await runTool(envG, 'douyin_note', { url: ID, transcript: false, ocr: false, embedImages: false });
  eq('13.6 embedImages:false 同样零 fetch', envG.state.fetchCalls.length, 0);
  const mdG = (envG.state.notes[0] && envG.state.notes[0].text) || '';
  ok('13.6 默认关与 false 输出逐字节一致', mdF === mdG);
}

/* ── [14] douyin_batch：注册 / schema / buildBatchNote 组装（R4）──────────────── */
console.log('[14] douyin_batch：注册 + urls 必填 + 系列笔记组装（目录/降级/未完成/脏输入）');
{
  const env = loadHost();
  const t = env.tool('douyin_batch');
  ok('douyin_batch 已注册', !!t);
  eq('input_schema.required 含 urls / tags', (t && t.input_schema && t.input_schema.required) || [], ['urls', 'tags']);
  eq('urls 是 array<string>',
    [t.input_schema.properties.urls.type, t.input_schema.properties.urls.items.type], ['array', 'string']);

  const D = env.s.DOUYIN;
  const part = (id, title) => [
    '---',
    `title: "${title}"`,
    `url: "https://www.douyin.com/video/${id}"`,
    '---',
    '',
    `# ${title}`,
    '',
    '## 文案',
    '',
    `正文 ${id}`,
    '',
  ].join('\n');
  const md = D.buildBatchNote([
    { id: ID, url: 'https://www.douyin.com/video/' + ID, title: '第一条', author: '甲', md: part(ID, '第一条') },
    { id: '7300000000000000002', url: 'https://www.douyin.com/video/7300000000000000002', title: '第二条', author: '乙', md: part('7300000000000000002', '第二条') },
  ], { generatedAt: '2026-12-12T00:00:00.000Z', failed: [], ocr: false, transcript: true, skipped: 0 });
  eq('目录 2 项', (md.match(/^\d+\. /gm) || []).length, 2);
  ok('存在 ## 1. 与 ## 2.', md.indexOf('## 1. 第一条') >= 0 && md.indexOf('## 2. 第二条') >= 0);
  ok('单条 ## 文案 降级为 ### 文案', md.indexOf('### 文案') >= 0 && !/^## 文案$/m.test(md));
  ok('frontmatter count: 2', /^count: 2$/m.test(md));
  ok('frontmatter source: douyin-batch', /^source: douyin-batch$/m.test(md));

  const mdFail = D.buildBatchNote([
    { id: ID, url: 'https://www.douyin.com/video/' + ID, title: '成功条', author: '甲', md: part(ID, '成功条') },
  ], { generatedAt: '2026-12-12T00:00:00.000Z', failed: [{ input: 'https://v.douyin.com/bad', reason: '短链解析失败' }], ocr: false, transcript: false, skipped: 0 });
  ok('有 failed → ## 未完成 + 原因', mdFail.indexOf('## 未完成') >= 0 && mdFail.indexOf('- https://v.douyin.com/bad：短链解析失败') >= 0);

  let dirty = null;
  let threw = false;
  try { dirty = D.buildBatchNote(null, null); } catch (_) { threw = true; }
  ok('buildBatchNote(null, null) 不抛且返回字符串', threw === false && typeof dirty === 'string', threw ? 'threw' : typeof dirty);
}

/* ── [15] 播放地址详情接口兜底 + record 三态（录音兜底）────────────────────────
 * 背景（2026-12-12 实测）：抖音作品页 SSR 已无 play_addr，`<video>.currentSrc` 是 MSE 的 blob:，
 * 直链取不到。第 1 项改动 = 页面内同源调 /aweme/v1/web/aweme/detail/ 取 play_addr（详情兜底）；
 * 第 2 项 = 用户显式 record:true 时录页面声音上传转写（实时成本，默认关）。
 * std: STD-053 | 项目测试口径（测试即契约，只追加断言）| 整组新增，既有断言一条未改
 * std: STD-006 | OWASP Top 10 2021 A02 | 断言 token 只进 Authorization 头、不进 URL / 输出
 */
console.log('[15] 详情接口兜底（detail-api）+ record 三态（录音兜底）');
{
  /* 12.0 页面层：PAGE.douyinDetailPlayAddr（async / 身份 / 白名单 / 失败分类） */
  const loadDetailPage = (fetchImpl) => {
    let calls = 0;
    const s = {
      console, URL, encodeURIComponent,
      fetch: (u, i) => { calls++; return fetchImpl(u, i); },
    };
    s.window = {};
    s.document = { querySelector: () => null, querySelectorAll: () => [] };
    s.location = { href: 'https://www.douyin.com/video/' + ID };
    s.globalThis = s;
    vm.createContext(s);
    vm.runInContext(pageCode, s);
    return { s, calls: () => calls };
  };
  const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status: status, json: async () => body });
  const detailBody = (id, video) => ({ aweme_detail: video === undefined ? { aweme_id: id } : { aweme_id: id, video: video } });
  const GOOD = 'https://v3-web.douyinvod.com/detail.mp4';

  let page = loadDetailPage(async () => jsonRes(200, detailBody(ID, { play_addr: { url_list: [GOOD] } })));
  let d = await page.s.PAGE.douyinDetailPlayAddr(ID, null);
  ok('15.0 详情接口成功：ok + source=detail-api + 直链', d.ok === true && d.source === 'detail-api' && d.playAddr === GOOD,
    JSON.stringify(d).slice(0, 90));
  ok('15.0 回带 awemeId 与 debug.status', d.awemeId === ID && d.debug.status === 200);

  d = await loadDetailPage(async () => jsonRes(200, detailBody('7300000000000000009', { play_addr: { url_list: [GOOD] } })))
    .s.PAGE.douyinDetailPlayAddr(ID, null);
  ok('15.0 身份不符 → mismatch 且不回直链', d.ok === false && d.reason === 'mismatch' && !d.playAddr, String(d.reason));

  d = await loadDetailPage(async () => jsonRes(200, detailBody(ID, { play_addr: { url_list: ['https://evil.example.com/x.mp4'] } })))
    .s.PAGE.douyinDetailPlayAddr(ID, null);
  ok('15.0 白名单外 → blocked-domain 且不回直链', d.ok === false && d.reason === 'blocked-domain' && !d.playAddr);

  page = loadDetailPage(async () => jsonRes(200, detailBody(ID, { play_addr: { url_list: [GOOD] } })));
  d = await page.s.PAGE.douyinDetailPlayAddr('', null);
  ok('15.0 无 id → no-id 且零请求', d.ok === false && d.reason === 'no-id' && page.calls() === 0);

  d = await loadDetailPage(async () => jsonRes(200, {})).s.PAGE.douyinDetailPlayAddr(ID, null);
  ok('15.0 响应里没有 aweme_detail → detail-empty', d.ok === false && d.reason === 'detail-empty');
  d = await loadDetailPage(async () => jsonRes(403, {})).s.PAGE.douyinDetailPlayAddr(ID, null);
  ok('15.0 403 → detail-http（带状态码）', d.ok === false && d.reason === 'detail-http' && d.debug.status === 403);
  d = await loadDetailPage(async () => { throw new Error('net down'); }).s.PAGE.douyinDetailPlayAddr(ID, null);
  ok('15.0 网络失败 → detail-network（不抛）', d.ok === false && d.reason === 'detail-network');
  d = await loadDetailPage(async () => jsonRes(200, detailBody(ID, {}))).s.PAGE.douyinDetailPlayAddr(ID, null);
  ok('15.0 详情里没有 video → no-play-addr', d.ok === false && d.reason === 'no-play-addr');
  const LOW = 'https://v3-web.douyinvod.com/540.mp4';
  const HIGH = 'https://v3-web.douyinvod.com/1080.mp4';
  d = await loadDetailPage(async () => jsonRes(200, detailBody(ID, {
    bit_rate: [
      { gear_name: 'normal_540_0', play_addr: { url_list: [LOW] } },
      { gear_name: 'normal_1080_0', play_addr: { url_list: [HIGH] } },
    ],
  }))).s.PAGE.douyinDetailPlayAddr(ID, null);
  ok('15.0 bit_rate 按清晰度取最高档', d.ok === true && d.playAddr === HIGH && d.quality === 'normal_1080_0', d.quality);
  // 自包含闸门：注入函数源码里不得出现宿主标识符（executeScript 只序列化函数自身）
  const detailSrc = String(page.s.PAGE.douyinDetailPlayAddr);
  ok('15.0 页面函数自包含（不引用 DOUYIN/宿主常量）', !/DOUYIN\.|[^a-zA-Z]PAGE\./.test(detailSrc));

  /* 12.1 detail-api 兜底成功：play 失败 → detail 成功 → 仍 POST {play_addr, lang} */
  const envDetail = loadHost({
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr') return { ok: false, reason: 'blocked-domain', debug: { candidates: [{ host: 'douyin.com', ok: false }] } };
      if (n === 'douyinDetailPlayAddr') {
        return { ok: true, playAddr: PLAY, source: 'detail-api', host: 'v3-web.douyinvod.com', quality: 'normal_720_0', awemeId: ID, debug: { status: 200 } };
      }
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'jd' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 3, text: '详情兜底' }] });
    },
  });
  const rDetail = await runTool(envDetail, 'douyin_transcript', { url: ID });
  ok('15.1 详情兜底成功', rDetail.ok === true, rDetail.ok ? '' : rDetail.msg);
  ok('15.1 输出标注来源 detail-api', typeof rDetail.out === 'string' && rDetail.out.indexOf('detail-api') >= 0);
  eq('15.1 注入顺序 play → detail',
    envDetail.state.injectCalls.map((c) => c.name), ['douyinPlayAddr', 'douyinDetailPlayAddr']);
  eq('15.1 detail 注入也走 MAIN 世界',
    envDetail.state.injectCalls.filter((c) => c.name === 'douyinDetailPlayAddr').map((c) => c.world), ['MAIN']);
  const dPost = envDetail.state.fetchCalls[0] || { u: '', i: {} };
  eq('15.1 POST 仍在 /v1/transcribe', dPost.u, BASE + '/v1/transcribe');
  eq('15.1 POST body 仍是 {play_addr, lang}', JSON.parse((dPost.i && dPost.i.body) || '{}'), { play_addr: PLAY, lang: 'zh' });
  ok('15.1 输出不含 token', typeof rDetail.out === 'string' && rDetail.out.indexOf(TOKEN) < 0);

  /* 12.2 detail 也失败 → 原文案 + detail 归因（reason + 状态码），零外发 */
  const envBoth = loadHost({
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinDetailPlayAddr') return { ok: false, reason: 'detail-empty', debug: { status: 200 } };
      return { ok: false, reason: 'no-play-addr', debug: { probed: ['video.play_addr.url_list'] } };
    },
  });
  const rBoth = await runTool(envBoth, 'douyin_transcript', { url: ID });
  ok('15.2 两段都失败 → 抛「没拿到播放地址」', rBoth.ok === false && rBoth.msg.indexOf('没拿到播放地址') >= 0,
    rBoth.msg && rBoth.msg.slice(0, 60));
  ok('15.2 摘要带 detail 归因（detail-empty(HTTP 200)）', rBoth.ok === false && rBoth.msg.indexOf('detail-empty(HTTP 200)') >= 0,
    rBoth.msg && rBoth.msg.slice(0, 160));
  ok('15.2 错误里不含 token', rBoth.ok === false && rBoth.msg.indexOf(TOKEN) < 0);
  eq('15.2 拿不到地址 → 零后端请求', envBoth.state.fetchCalls.length, 0);
  eq('15.2 detail 只试一次', envBoth.state.injectCalls.filter((c) => c.name === 'douyinDetailPlayAddr').length, 1);

  /* 12.3 record:true → 录音兜底：recordStart → POST /v1/upload → 轮询 done */
  const envRec = loadHost({
    // 录音兜底要复用 VIDEO 的上传/轮询实现 → 这一组加载真 lib/video.js
    withVideo: true,
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 4, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'recording', done: false, currentTime: 4.2, duration: 4 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'u1' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 5, text: '录音转写' }] });
    },
  });
  const rRec = await runTool(envRec, 'douyin_transcript', { url: ID, record: true });
  ok('15.3 record:true 兜底成功', rRec.ok === true, rRec.ok ? '' : String(rRec.msg).slice(0, 120));
  ok('15.3 注入过 recordStart', envRec.state.injectCalls.some((c) => c.name === 'recordStart'),
    JSON.stringify(envRec.state.injectCalls.map((c) => c.name)));
  ok('15.3 recordStart 走 MAIN 世界（__DSH_REC 是 world 级全局）',
    envRec.state.injectCalls.filter((c) => c.name === 'recordStart').map((c) => c.world).join(',') === 'MAIN',
    JSON.stringify(envRec.state.injectCalls.map((c) => c.name + ':' + c.world)));
  // 逐字稿要整段：必须 fromStart=true（recordStart(rate, fromStart) 的第二参数），
  // 否则只会录到「用户已经播到的那一段」，时间戳与内容都缺前半截。
  eq('15.3 recordStart 从视频开头录（rate=1, fromStart=true）',
    (envRec.state.injectCalls.find((c) => c.name === 'recordStart') || {}).args, [1, true]);
  const upCall = envRec.state.fetchCalls.find((c) => c.u.endsWith('/v1/upload')) || { u: '', i: {} };
  eq('15.3 上传到 /v1/upload', upCall.u, BASE + '/v1/upload');
  ok('15.3 上传带 Bearer 头', /Bearer\s+\S+/i.test(JSON.stringify(upCall.i.headers || {})));
  ok('15.3 上传 URL 不含 token', upCall.u.indexOf(TOKEN) < 0);
  ok('15.3 轮询到 /v1/jobs/u1', envRec.state.fetchCalls.some((c) => c.u === BASE + '/v1/jobs/u1'));
  ok('15.3 输出标注来源 record', typeof rRec.out === 'string' && rRec.out.indexOf('record(') >= 0,
    String(rRec.out).split('\n')[0]);
  ok('15.3 输出含转写段', typeof rRec.out === 'string' && rRec.out.indexOf('段数：1') >= 0);
  ok('15.3 输出不含 token', typeof rRec.out === 'string' && rRec.out.indexOf(TOKEN) < 0);

  /* 15.3b 长音频（74 分钟播客这类）：schema 暴露 maxSeconds；截断必须显式（录满 232s 只回 92s） */
  const tTrans = envRec.tool('douyin_transcript');
  ok('15.3b schema 暴露 maxSeconds（长音频整段录，不传仍是按视频时长 ≤900）',
    !!(tTrans && tTrans.input_schema && tTrans.input_schema.properties && tTrans.input_schema.properties.maxSeconds));
  const envShort = loadHost({
    withVideo: true,
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 232, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'recording', done: false, currentTime: 232.5, duration: 232 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'u2' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 92, text: '只回了前半段' }] });
    },
  });
  const rShort = await runTool(envShort, 'douyin_transcript', { url: ID, record: true });
  ok('15.3b 录音兜底成功但稿缺尾', rShort.ok === true, rShort.ok ? '' : String(rShort.msg).slice(0, 120));
  ok('15.3b 缺尾必须显式（完整性：缺尾 02:20）',
    typeof rShort.out === 'string' && rShort.out.indexOf('完整性：缺尾 02:20') >= 0,
    String(rShort.out || '').split('\n').slice(0, 3).join(' / '));
  ok('15.3b 缺尾带覆盖范围与全长',
    typeof rShort.out === 'string' && rShort.out.indexOf('覆盖 00:00–01:32 / 全长 03:52') >= 0);
  ok('15.3b 缺尾给下一步（建议重转写）',
    typeof rShort.out === 'string' && rShort.out.indexOf('建议重转写') >= 0);
  ok('15.3b 完整稿不加噪音行（15.3 那条没有「完整性：」）',
    typeof rRec.out === 'string' && rRec.out.indexOf('完整性：') < 0);

  /* 15.3c 多标签页并发（多开）：每条一个标签页、录音期间该页静音、结束后恢复 */
  const ID2 = '7300000000000000002';
  const envMulti = loadHost({
    withVideo: true,
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 4, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'recording', done: false, currentTime: 4.2, duration: 4 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'u3' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '并发转写' }] });
    },
  });
  const rMulti = await runTool(envMulti, 'douyin_transcript', { urls: ['https://www.douyin.com/video/' + ID, 'https://www.douyin.com/video/' + ID2], record: true, concurrency: 2 });
  ok('15.3c 多链接并发成功', rMulti.ok === true, rMulti.ok ? '' : String(rMulti.msg).slice(0, 140));
  ok('15.3c 摘要写清条数与成功数', typeof rMulti.out === 'string' && /抖音逐字稿批量：2 条 · 成功 2/.test(rMulti.out), String(rMulti.out || '').split('\n')[0]);
  ok('15.3c 两个作品都出现（各自小节）', typeof rMulti.out === 'string' && rMulti.out.indexOf(ID) >= 0 && rMulti.out.indexOf(ID2) >= 0);
  eq('15.3c 两条都各自录了一段（recordStart 注入 2 次）',
    envMulti.state.injectCalls.filter((c) => c.name === 'recordStart').length, 2);
  eq('15.3c 两次上传（各自一条）', envMulti.state.fetchCalls.filter((c) => String(c.u).endsWith('/v1/upload')).length, 2);
  ok('15.3c 录音期间标签页被静音（新开的页各自静音）',
    new Set(envMulti.state.tabUpdates.filter((x) => x.props.muted === true).map((x) => x.id)).size >= 2,
    JSON.stringify(envMulti.state.tabUpdates));
  ok('15.3c 两条任务落在不同标签页',
    new Set(envMulti.state.tabUpdates.filter((x) => x.props.muted === true).map((x) => x.id)).size
    === new Set(envMulti.state.tabsRemoved).size || envMulti.state.tabCreated >= 2,
    'created=' + envMulti.state.tabCreated + ' removed=' + JSON.stringify(envMulti.state.tabsRemoved));
  // 复用已有标签页（未静音）时：录音前静音、录完必须恢复，不能把用户的页留在静音状态
  const muteMap = new Map();
  const envMute = loadHost({
    withVideo: true,
    tabs: {
      query: async () => [{ id: 7, status: 'complete', url: 'https://www.douyin.com/video/' + ID, discarded: false }],
      get: async (id) => ({ id: id, status: 'complete', url: 'https://www.douyin.com/video/' + ID, mutedInfo: { muted: !!muteMap.get(id) } }),
      create: async () => ({ id: 99, status: 'complete', url: 'https://www.douyin.com/video/' + ID }),
      update: async (id, props) => {
        envMute.state.tabUpdates.push({ id: id, props: props || {} });
        if (props && Object.prototype.hasOwnProperty.call(props, 'muted')) muteMap.set(id, !!props.muted);
        return {};
      },
      remove: async (id) => { envMute.state.tabsRemoved.push(id); },
    },
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 4, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'recording', done: false, currentTime: 4.2, duration: 4 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'u4' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '复用页转写' }] });
    },
  });
  const rMute = await runTool(envMute, 'douyin_transcript', { url: ID, record: true });
  ok('15.3c 复用已有页录音成功', rMute.ok === true, rMute.ok ? '' : String(rMute.msg).slice(0, 120));
  ok('15.3c 复用页：录音前静音、录完恢复原状态',
    envMute.state.tabUpdates.some((x) => x.id === 7 && x.props.muted === true)
    && envMute.state.tabUpdates.some((x) => x.id === 7 && x.props.muted === false)
    && muteMap.get(7) === false,
    JSON.stringify(envMute.state.tabUpdates));
  const rNoUrls = await runTool(envMulti, 'douyin_transcript', { urls: [] });
  ok('15.3c 空 urls → 中文可归因报错（不静默成功）', rNoUrls.ok === false && /urls/.test(String(rNoUrls.msg)), String(rNoUrls.msg).slice(0, 80));
  // 并发上限不再压到 4：传 500 会被夹到 100（只断言夹取口径，不真跑 100 条）
  const rClamp = await runTool(envMulti, 'douyin_transcript', { urls: ['https://www.douyin.com/video/' + ID], concurrency: 500 });
  ok('15.3c concurrency 夹到 1–100（传 500 → 100）', rClamp.ok === true && /并发 100/.test(String(rClamp.out)),
    String(rClamp.out || '').split('\n')[0]);

  /* 15.3d 长视频分段：同一作品切 3 段、逐段多起点录音，按起点拼回（录音串行，前台锁） */
  const envSeg = loadHost({
    withVideo: true,
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordProbe') return { ok: true, hasVideo: true, duration: 300, currentTime: 0, paused: false, ended: false, playbackRate: 1, muted: true, readyState: 4 };
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 300, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'recording', done: false, currentTime: 300, duration: 300 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'us' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '分段转写' }] });
    },
  });
  const rSeg = await runTool(envSeg, 'douyin_transcript', { url: ID, record: true, segments: 3, concurrency: 3 });
  ok('15.3d 分段录音成功', rSeg.ok === true, rSeg.ok ? '' : String(rSeg.msg).slice(0, 140));
  ok('15.3d 摘要写清段数与成功数（录音串行，不再称并行）', /分段录音：3 段 × ~100s · 成功 3/.test(String(rSeg.out)), String(rSeg.out || '').split('\n')[0]);
  eq('15.3d 三段各录一次（recordStart 3 次）', envSeg.state.injectCalls.filter((c) => c.name === 'recordStart').length, 3);
  eq('15.3d 三次上传（每段一条 job）', envSeg.state.fetchCalls.filter((c) => String(c.u).endsWith('/v1/upload')).length, 3);
  const seekArgs = envSeg.state.injectCalls.filter((c) => c.name === 'recordStart').map((c) => c.args);
  ok('15.3d 起点各不相同且含 0（0 / 100 / 200 秒，0 也必须显式 seek）',
    seekArgs.length === 3
    && seekArgs.filter((a) => a[2] === 0).length === 1
    && seekArgs.filter((a) => a[2] === 100).length === 1
    && seekArgs.filter((a) => a[2] === 200).length === 1,
    JSON.stringify(seekArgs));
  ok('15.3d 时间戳按起点拼回整段（[01:40] / [03:20]）',
    String(rSeg.out).indexOf('[01:40]') >= 0 && String(rSeg.out).indexOf('[03:20]') >= 0,
    String(rSeg.out).split('\n').slice(1, 5).join(' / '));
  ok('15.3d 覆盖范围按总时长算（全长 05:00）', String(rSeg.out).indexOf('全长 05:00') >= 0, String(rSeg.out).split('\n')[0]);

  /* 15.3e 后台标签页不加载播放器（duration=0）→ 必须激活一次再录（否则真机全段失败） */
  const envHidden = loadHost({
    withVideo: true,
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      // 只有「标签页被激活过」之后播放器才就绪（复刻 2026-12-14 真机行为）
      if (n === 'recordProbe') {
        const activated = envHidden.state.tabUpdates.some((x) => x.props && x.props.active === true);
        return { ok: true, hasVideo: true, duration: activated ? 300 : 0, currentTime: 0, paused: activated ? false : true, ended: false, playbackRate: 1, muted: true, readyState: activated ? 4 : 0 };
      }
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 300, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'recording', done: false, currentTime: 300, duration: 300 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'uh' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '激活后转写' }] });
    },
  });
  const rHidden = await runTool(envHidden, 'douyin_transcript', { url: ID, record: true });
  ok('15.3e 后台页 duration=0 → 激活一次后仍能录', rHidden.ok === true, rHidden.ok ? '' : String(rHidden.msg).slice(0, 140));
  ok('15.3e 确实把标签页激活过（chrome.tabs.update active:true）',
    envHidden.state.tabUpdates.some((x) => x.props && x.props.active === true),
    JSON.stringify(envHidden.state.tabUpdates));
  ok('15.3e 激活后照常上传转写',
    envHidden.state.fetchCalls.some((c) => String(c.u).endsWith('/v1/upload')));

  // 反向：播放器本来就绪时不该抢焦点（不激活）
  const envReady = loadHost({
    withVideo: true,
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordProbe') return { ok: true, hasVideo: true, duration: 300, currentTime: 0, paused: false, ended: false, playbackRate: 1, muted: true, readyState: 4 };
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 300, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'recording', done: false, currentTime: 300, duration: 300 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'ur' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '就绪转写' }] });
    },
  });
  const rReady = await runTool(envReady, 'douyin_transcript', { url: ID, record: true });
  ok('15.3e 播放器已就绪 → 不抢焦点', rReady.ok === true
    && !envReady.state.tabUpdates.some((x) => x.props && x.props.active === true),
    JSON.stringify(envReady.state.tabUpdates));

  /* 15.3f 后台新页连 <video> 都还没有（hasVideo:false）也必须先激活，不能当成测试替身放过 */
  let envNoVideo = null;
  envNoVideo = loadHost({
    withVideo: true,
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordProbe') {
        const activated = envNoVideo.state.tabUpdates.some((x) => x.props && x.props.active === true);
        return { ok: true, hasVideo: activated, visible: activated, duration: activated ? 300 : 0, currentTime: 0, paused: !activated, ended: false, playbackRate: 1, muted: true, readyState: activated ? 4 : 0 };
      }
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 300, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'stopped', done: true, currentTime: 300, duration: 300 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'unv' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '无video激活后转写' }] });
    },
  });
  const rNoVideo = await runTool(envNoVideo, 'douyin_transcript', { url: ID, record: true });
  ok('15.3f hasVideo:false 的后台页 → 激活后仍能录', rNoVideo.ok === true, rNoVideo.ok ? '' : String(rNoVideo.msg).slice(0, 140));
  ok('15.3f hasVideo:false 时确实激活过（旧逻辑会直接返回 ok 不激活）',
    envNoVideo.state.tabUpdates.some((x) => x.props && x.props.active === true),
    JSON.stringify(envNoVideo.state.tabUpdates));
  ok('15.3f 激活后照常 recordStart + 上传',
    envNoVideo.state.injectCalls.filter((c) => c.name === 'recordStart').length === 1
    && envNoVideo.state.fetchCalls.some((c) => String(c.u).endsWith('/v1/upload')));

  /* 15.3g 复用页 duration 已有值但当前被挤到后台：也要重新激活，不能直接录 */
  const updatesB = [];
  const tabB = { id: 7, status: 'complete', url: 'https://www.douyin.com/video/' + ID, active: false, discarded: false };
  let envBack = null;
  envBack = loadHost({
    withVideo: true,
    tabs: {
      query: async () => [tabB],
      get: async (id) => Object.assign({}, tabB, { id: id, mutedInfo: { muted: false } }),
      create: async () => ({ id: 99, status: 'complete', url: tabB.url }),
      update: async (id, props) => { updatesB.push({ id: id, props: props || {} }); return {}; },
      remove: async () => {},
    },
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordProbe') {
        const activated = updatesB.some((x) => x.id === 7 && x.props.active === true);
        return { ok: true, hasVideo: true, visible: activated, duration: 300, currentTime: 0, paused: !activated, ended: false, playbackRate: 1, muted: true, readyState: 4 };
      }
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 300, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'stopped', done: true, currentTime: 300, duration: 300 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'ub' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '后台复用页转写' }] });
    },
  });
  const rBack = await runTool(envBack, 'douyin_transcript', { url: ID, record: true });
  ok('15.3g 复用页隐藏（duration>0 但 visible:false）→ 激活后仍能录',
    rBack.ok === true, rBack.ok ? '' : String(rBack.msg).slice(0, 140));
  ok('15.3g 隐藏复用页确实被重新激活',
    updatesB.some((x) => x.id === 7 && x.props.active === true), JSON.stringify(updatesB));

  /* 15.3h 同 URL 有多张页时优先活动页（不能被隐藏在后面的旧页抢去录） */
  const updatesC = [];
  const tabC1 = { id: 7, status: 'complete', url: 'https://www.douyin.com/video/' + ID, active: false, discarded: false };
  const tabC2 = { id: 8, status: 'complete', url: 'https://www.douyin.com/video/' + ID, active: true, discarded: false };
  const envActive = loadHost({
    withVideo: true,
    tabs: {
      query: async () => [tabC1, tabC2],
      get: async (id) => Object.assign({}, id === 8 ? tabC2 : tabC1, { mutedInfo: { muted: false } }),
      create: async () => ({ id: 99, status: 'complete', url: tabC2.url }),
      update: async (id, props) => { updatesC.push({ id: id, props: props || {} }); return {}; },
      remove: async () => {},
    },
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordProbe') return { ok: true, hasVideo: true, visible: true, duration: 300, currentTime: 0, paused: false, ended: false, playbackRate: 1, muted: true, readyState: 4 };
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 300, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'stopped', done: true, currentTime: 300, duration: 300 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'ua' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '活动页转写' }] });
    },
  });
  const rActive = await runTool(envActive, 'douyin_transcript', { url: ID, record: true });
  ok('15.3h 同 URL 两张页 → 选活动的那张（id 8），不选隐藏的 id 7',
    rActive.ok === true && updatesC.some((x) => x.id === 8 && x.props.muted === true)
    && !updatesC.some((x) => x.id === 7 && x.props.muted === true),
    JSON.stringify(updatesC));

  /* 15.3i 录制中途被切后台：不能把半截音频当成功上传 */
  const envPH = loadHost({
    withVideo: true,
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 300, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'recording', done: false, currentTime: 1, duration: 300, visible: false };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: () => resp(200, { status: 'done', segments: [{ start: 0, end: 4, text: '不该出现' }] }),
  });
  const rPH = await runTool(envPH, 'douyin_transcript', { url: ID, record: true });
  ok('15.3i 录制中途 visible:false → 失败且明确说后台',
    rPH.ok === false && /标签页在后台/.test(String(rPH.msg)), String(rPH.msg).slice(0, 120));
  eq('15.3i 中途隐藏 → 不上传半截音频', envPH.state.fetchCalls.filter((c) => String(c.u).endsWith('/v1/upload')).length, 0);

  /* 15.3j seek 未就位：直接失败，不能录错位置还按目标起点拼时间轴 */
  const envSeek = loadHost({
    withVideo: true,
    inject: (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 300, playbackRate: 1, seeked: false, notBuffered: true };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'stopped', done: true, currentTime: 300, duration: 300 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    },
    fetchImpl: () => resp(200, { status: 'done', segments: [{ start: 0, end: 4, text: '不该出现' }] }),
  });
  const rSeekFail = await runTool(envSeek, 'douyin_transcript', { url: ID, record: true });
  ok('15.3j seek 没成功 → 明确报「录音起点没就位」',
    rSeekFail.ok === false && /录音起点没就位/.test(String(rSeekFail.msg)), String(rSeekFail.msg).slice(0, 120));
  eq('15.3j seek 失败 → 不上传', envSeek.state.fetchCalls.filter((c) => String(c.u).endsWith('/v1/upload')).length, 0);

  /* 15.3k 分段：边界重叠 2 秒要裁掉；水印段要判为水印（旧代码写死 watermarkOnly:false） */
  const segInject = (req) => {
    const n = req.func && req.func.name;
    if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
    if (n === 'recordProbe') return { ok: true, hasVideo: true, visible: true, duration: 300, currentTime: 0, paused: false, ended: false, playbackRate: 1, muted: true, readyState: 4 };
    if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 300, playbackRate: 1, seeked: true, notBuffered: false };
    if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'stopped', done: true, currentTime: 300, duration: 300 };
    if (n === 'recordStop') return { ok: true, state: 'stopped' };
    return { ok: true, playAddr: PLAY, source: 'dom' };
  };
  const envTrim = loadHost({
    withVideo: true,
    inject: segInject,
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'ut' });
      return resp(200, { status: 'done', language: 'zh', segments: [
        { start: 0, end: 4, text: '段首' },
        { start: 4, end: 100, text: '正文' },
        { start: 100, end: 104, text: '重叠尾' },
      ] });
    },
  });
  const rTrim = await runTool(envTrim, 'douyin_transcript', { url: ID, record: true, segments: 3, concurrency: 3 });
  ok('15.3k 分段裁剪边界重叠（「重叠尾」只留最后一次）',
    rTrim.ok === true && (String(rTrim.out).match(/重叠尾/g) || []).length === 1,
    String(rTrim.out || '').split('\n').slice(0, 2).join(' / '));
  ok('15.3k 分段结果覆盖到全长（不因多录 2 秒错报）',
    String(rTrim.out).indexOf('全长 05:00') >= 0 && String(rTrim.out).indexOf('完整性：') < 0,
    String(rTrim.out).split('\n')[0]);

  const envWmSeg = loadHost({
    withVideo: true,
    inject: segInject,
    fetchImpl: (u) => {
      if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'uw' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '字幕by索兰娅' }] });
    },
  });
  const rWmSeg = await runTool(envWmSeg, 'douyin_transcript', { url: ID, record: true, segments: 3, concurrency: 3 });
  ok('15.3k 分段纯水印 → 判为水印而不是有效逐字稿',
    rWmSeg.ok === true && String(rWmSeg.out).indexOf('疑似仅识别到画面水印') >= 0
    && String(rWmSeg.out).indexOf('段数：0') >= 0,
    String(rWmSeg.out || '').split('\n').slice(0, 3).join(' / '));

  /* 15.3l 后端 Playwright 页面取音（engine=auto/backend/local） */
  {
    const recordStub = (req) => {
      const n = req.func && req.func.name;
      if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
      if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 4, playbackRate: 1 };
      if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'stopped', done: true, currentTime: 4, duration: 4 };
      if (n === 'recordStop') return { ok: true, state: 'stopped' };
      return { ok: true, playAddr: PLAY, source: 'dom' };
    };

    const envBackend = loadHost({
      withVideo: true,
      // 即使本机直链可用，record:true 的 auto/backend 也必须先把请求交给后端，不能先动本机标签页。
      inject: (req) => {
        const n = req.func && req.func.name;
        if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: true, playAddr: PLAY, source: 'dom' };
        return recordStub(req);
      },
      fetchImpl: (u) => {
        if (u.endsWith('/healthz')) return resp(200, { ok: true, browser: true });
        if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'jbe' });
        if (u.endsWith('/v1/jobs/jbe')) return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 5, text: '后端取音转写' }] });
        return resp(404, {});
      },
    });
    const tEngine = envBackend.tool('douyin_transcript').input_schema.properties.engine || {};
    ok('15.3l schema 暴露 engine，且说明 auto/backend/local',
      tEngine.type === 'string' && /auto/.test(tEngine.description || '') && /backend/.test(tEngine.description || '') && /local/.test(tEngine.description || ''),
      JSON.stringify(tEngine).slice(0, 160));
    const rBackend = await runTool(envBackend, 'douyin_transcript', { url: ID, record: true, engine: 'backend' });
    ok('15.3l engine=backend → 直链失败后走后端页面取音', rBackend.ok === true && String(rBackend.out).indexOf('backend-page') >= 0,
      rBackend.ok ? String(rBackend.out).split('\n')[0] : String(rBackend.msg).slice(0, 120));
    ok('15.3l 后端取音成功 → 不启动本机录音', envBackend.state.injectCalls.every((c) => c.name !== 'recordStart'),
      JSON.stringify(envBackend.state.injectCalls.map((c) => c.name)));
    ok('15.3l 后端优先 → 不先注入本机直链（不占用前端标签页）',
      envBackend.state.injectCalls.every((c) => c.name !== 'douyinPlayAddr' && c.name !== 'douyinDetailPlayAddr')
      && envBackend.state.tabCreated === 0,
      JSON.stringify({ inject: envBackend.state.injectCalls.map((c) => c.name), tabs: envBackend.state.tabCreated }));
    const hz = envBackend.state.fetchCalls.find((c) => String(c.u).endsWith('/healthz')) || { u: '', i: {} };
    eq('15.3l 先问 healthz', hz.u, BASE + '/healthz');
    const ph = envBackend.state.fetchCalls.find((c) => c.u === BASE + '/v1/transcribe') || { i: {} };
    eq('15.3l backend 提交体是 page_url + 幂等键 + label', JSON.parse(ph.i.body || '{}'),
      {
        page_url: 'https://www.douyin.com/video/' + ID,
        lang: 'zh',
        request_id: 'douyin:transcript:page:' + ID + ':zh',
        label: ID,
      });

    const envLocal = loadHost({
      withVideo: true,
      inject: recordStub,
      fetchImpl: (u) => {
        if (u.endsWith('/healthz')) return resp(200, { ok: true, browser: true });
        if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'jlo' });
        if (u.endsWith('/v1/jobs/jlo')) return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '本地录音' }] });
        return resp(404, {});
      },
    });
    const rLocal = await runTool(envLocal, 'douyin_transcript', { url: ID, record: true, engine: 'local' });
    ok('15.3l engine=local → 只走本地录音', rLocal.ok === true && envLocal.state.injectCalls.some((c) => c.name === 'recordStart')
      && String(rLocal.out).indexOf('backend-page') < 0 && String(rLocal.out).indexOf('record(') >= 0,
      rLocal.ok ? String(rLocal.out).split('\n')[0] : String(rLocal.msg).slice(0, 120));
    ok('15.3l engine=local 不请求 healthz（不因后端能力多花请求）',
      envLocal.state.fetchCalls.every((c) => !String(c.u).endsWith('/healthz')),
      JSON.stringify(envLocal.state.fetchCalls.map((c) => c.u)));

    const envAutoFallback = loadHost({
      withVideo: true,
      inject: recordStub,
      fetchImpl: (u) => {
        if (u.endsWith('/healthz')) return resp(200, { ok: true, browser: true });
        if (u.endsWith('/v1/transcribe')) return resp(500, { detail: 'boom' });
        if (u.endsWith('/v1/upload')) return resp(202, { jobId: 'jaf' });
        if (u.endsWith('/v1/jobs/jaf')) return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 4, text: '回退本地' }] });
        return resp(404, {});
      },
    });
    const rAutoFallback = await runTool(envAutoFallback, 'douyin_transcript', { url: ID, record: true });
    ok('15.3l engine=auto 后端失败 → 回退本地录音成功',
      rAutoFallback.ok === true && envAutoFallback.state.injectCalls.some((c) => c.name === 'recordStart')
      && String(rAutoFallback.out).indexOf('record(') >= 0,
      rAutoFallback.ok ? String(rAutoFallback.out).split('\n')[0] : String(rAutoFallback.msg).slice(0, 120));
    ok('15.3l auto 回退前确实尝试过后端页面取音',
      envAutoFallback.state.fetchCalls.some((c) => String(c.u).endsWith('/healthz'))
      && envAutoFallback.state.fetchCalls.some((c) => c.u === BASE + '/v1/transcribe')
      && envAutoFallback.state.fetchCalls.some((c) => String(c.u).endsWith('/v1/upload')),
      JSON.stringify(envAutoFallback.state.fetchCalls.map((c) => c.u)));

    const envBackendNoCap = loadHost({
      withVideo: true,
      inject: recordStub,
      fetchImpl: (u) => {
        if (u.endsWith('/healthz')) return resp(200, { ok: true, browser: false });
        return resp(404, {});
      },
    });
    const rBackendNoCap = await runTool(envBackendNoCap, 'douyin_transcript', { url: ID, record: true, engine: 'backend' });
    ok('15.3l engine=backend 且后端无浏览器能力 → 明确报错、不回退本地录音',
      rBackendNoCap.ok === false && String(rBackendNoCap.msg).indexOf('后端不支持页面取音') >= 0
      && envBackendNoCap.state.injectCalls.every((c) => c.name !== 'recordStart'),
      String(rBackendNoCap.msg).slice(0, 140));

    const envBackendWait = loadHost({
      withVideo: true,
      inject: recordStub,
      fetchImpl: (u) => {
        if (u.endsWith('/healthz')) return resp(200, { ok: true, browser: true });
        if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'jw' });
        if (u.endsWith('/v1/jobs/jw')) return resp(200, { status: 'running' });
        return resp(404, {});
      },
    });
    const rBackendWait = await runTool(envBackendWait, 'douyin_transcript', { url: ID, record: true, engine: 'backend' });
    ok('15.3l 后端页面取音未传 maxWaitSec → 默认等 600s（不再沿用 180s）',
      rBackendWait.ok === false
      && envBackendWait.state.sleeps.filter((ms) => ms === 2000).length >= 300,
      String(rBackendWait.msg).slice(0, 120) + ' · polls=' + envBackendWait.state.sleeps.filter((ms) => ms === 2000).length);
  }

  /* 12.4 record 未传 / false → 零录音、抛原错误 */
  for (const [label, input] of [['未传', { url: ID }], ['record:false', { url: ID, record: false }]]) {
    const envNo = loadHost({
      inject: (req) => ({ ok: false, reason: 'no-play-addr', debug: { status: 200 } }),
    });
    const rNo = await runTool(envNo, 'douyin_transcript', input);
    ok('15.4 ' + label + ' → 抛原「没拿到播放地址」', rNo.ok === false && rNo.msg.indexOf('没拿到播放地址') >= 0,
      rNo.msg && rNo.msg.slice(0, 50));
    eq('15.4 ' + label + ' → 零 recordStart 注入',
      envNo.state.injectCalls.filter((c) => c.name === 'recordStart').length, 0);
    eq('15.4 ' + label + ' → 零后端请求', envNo.state.fetchCalls.length, 0);
  }

  /* 12.5 douyin_note 的 record 三态：未传一律不录音（批量/笔记默认不录音） */
  const envNote = loadHost({
    inject: (req) => (req.func && req.func.name === 'douyinInfo'
      ? { ok: true, source: 'pathname', raw: { aweme_id: ID, desc: '文案', author: { nickname: '作者' }, statistics: {}, images: [], create_time: '', music: { title: '' } }, pageIdentity: { awemeId: ID, source: 'pathname' } }
      : { ok: false, reason: 'no-play-addr', debug: { status: 200 } }),
  });
  const rNote = await runTool(envNote, 'douyin_note', { url: ID, ocr: false });
  ok('15.5 笔记 auto 失败：不抛错（笔记照常落盘）', rNote.ok === true, rNote.ok ? '' : rNote.msg);
  eq('15.5 笔记未传 record → 零 recordStart 注入',
    envNote.state.injectCalls.filter((c) => c.name === 'recordStart').length, 0);
  const mdNote = (envNote.state.notes[0] && envNote.state.notes[0].text) || '';
  ok('15.5 笔记写「逐字稿未取到：」+ 失败原因', mdNote.indexOf('逐字稿未取到：') >= 0);
  /* 12.6 douyin_batch 摘要：成功写来源、0 段写原因（可观测性） */
  const envB1 = loadHost({
    fetchImpl: (u) => {
      if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'jb' });
      return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 2, text: '批量一句' }] });
    },
  });
  const rB1 = await runTool(envB1, 'douyin_batch', { urls: [ID], ocr: false });
  ok('15.6 批量成功：逐字稿行带播放地址来源', rB1.ok === true && /逐字稿 1 段（dom）/.test(String(rB1.out)),
    String(rB1.out).split('\n').slice(2, 3).join(''));

  const envB2 = loadHost({
    inject: (req) => (req.func && req.func.name === 'douyinInfo'
      ? { ok: true, source: 'pathname', raw: { aweme_id: ID, desc: '文案', author: { nickname: '作者' }, statistics: {}, images: [], create_time: '', music: { title: '' } }, pageIdentity: { awemeId: ID, source: 'pathname' } }
      : { ok: false, reason: 'no-play-addr', debug: { status: 200 } }),
    fetchImpl: () => resp(200, {}),
  });
  const rB2 = await runTool(envB2, 'douyin_batch', { urls: [ID], ocr: false });
  ok('15.6 批量 0 段：逐字稿行带未取到原因', rB2.ok === true && /逐字稿 0 段（未取到：没拿到播放地址/.test(String(rB2.out)),
    String(rB2.out).split('\n').slice(2, 3).join(''));
  eq('15.6 批量不录音（零 recordStart 注入）',
    envB2.state.injectCalls.filter((c) => c.name === 'recordStart').length, 0);
}

/* ── [16] 复用旧笔记：plan 只读清单 / auto 复用 / reuse:false 重取 / 不完整不复用 / 完成度（B3 / B4）
 * 背景：11 条链接重跑时不该整批重新取数 + 重新转写；有**完整**旧笔记（逐字稿段数 > 0）就直接用。
 * 全部桩：笔记库用内存 Map，注入/ fetch 计数验证「零取数、零转写」。
 * std: STD-053 | 项目测试口径（测试即契约，只追加断言）| 整组新增，既有断言一条未改
 * std: STD-007 | PIPL 2021 最小必要 | 复用只读本机笔记库，不联网、不上传
 */
console.log('[16] 复用旧笔记：plan:true 只读 / auto 复用 / reuse:false 重取 / 不完整不复用 / 完成度行');
{
  const ID2 = '7300000000000000002';
  /** 内存笔记库桩：get 按 id 命中，list 返回全部（createdAt 降序） */
  const makeNotesStore = (rows) => {
    const all = (Array.isArray(rows) ? rows : []).slice();
    return {
      get: async (id) => all.find((e) => e && String(e.id) === String(id).trim()) || null,
      list: async () => all.slice(),
      put: async () => true,
      remove: async () => true,
      clear: async () => true,
    };
  };
  // 完整旧笔记：type=video + 逐字稿 2 段（createdAt=2026-12-11T13:12Z → 东八区 21:12）
  const SAVED_AT = Date.parse('2026-12-11T13:12:00.000Z');
  const NOTE_FULL = [
    '---',
    'title: "旧笔记标题"',
    'type: "video"',
    `aweme_id: "${ID}"`,
    '---',
    '',
    '# 旧笔记标题',
    '',
    '> 作者：旧作者 · 类型：视频',
    '',
    '## 文案',
    '',
    '旧文案',
    '',
    '## 逐字稿',
    '',
    '[00:00] 甲的旧逐字稿',
    '[00:10] 第二句',
    '',
  ].join('\n');
  // 不完整旧笔记：有文案、没有逐字稿（不能复用）
  const NOTE_MATERIAL = [
    '---',
    'title: "只有素材"',
    'type: "video"',
    `aweme_id: "${ID}"`,
    '---',
    '',
    '# 只有素材',
    '',
    '## 文案',
    '',
    '素材正文',
    '',
  ].join('\n');
  const noteRow = (content) => ({ id: ID, content, createdAt: SAVED_AT, title: '旧笔记', type: 'video' });

  // 注入桩：aweme_id 跟随入参（多作品批量时不会身份不符）
  const injectFor = (failPlay) => (req) => {
    const n = req.func && req.func.name;
    if (n === 'douyinInfo') {
      const id = (req.args && req.args[0]) || ID;
      return {
        ok: true,
        source: 'pathname',
        raw: { aweme_id: id, desc: '文案 ' + id, author: { nickname: '作者' }, statistics: {}, images: [], create_time: '', music: { title: '' } },
        pageIdentity: { awemeId: id, source: 'pathname' },
      };
    }
    if (n === 'douyinComments') return { ok: true, comments: [], atBottom: true, hasArea: false, modal: false, login: false };
    if (failPlay) return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
    return { ok: true, playAddr: PLAY, source: 'dom', host: 'v3-web.douyinvod.com', debug: { probed: [] } };
  };

  /* 16.1 plan:true → 只读清单：零取数、零转写、零落盘、零进度写入 */
  {
    const env = loadHost({
      notesStore: makeNotesStore([noteRow(NOTE_FULL)]),
      inject: injectFor(false),
    });
    const r = await runTool(env, 'douyin_batch', { urls: [ID, ID2], plan: true, reset: true });
    ok('16.1 plan 不抛错', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    const out = String(r.out || '');
    eq('16.1 plan 零注入（不取数）', env.state.injectCalls.length, 0);
    eq('16.1 plan 零 fetch（不转写）', env.state.fetchCalls.length, 0);
    eq('16.1 plan 零落盘', env.state.notes.length, 0);
    eq('16.1 plan 零进度写入（reset:true 也不删不写）', env.state.storageSets.length, 0);
    ok('16.1 首行「计划：共 2 条（只读，未取数）」', out.split('\n')[0] === '计划：共 2 条（只读，未取数）', out.split('\n')[0]);
    ok('16.1 可复用行带段数 / 时间 / 来源',
      out.indexOf(`- 1. <可复用：逐字稿 2 段 · 旧笔记 2026-12-11 21:12 · 来源=笔记> https://www.douyin.com/video/${ID}`) >= 0,
      out.split('\n')[1]);
    ok('16.1 无旧笔记 → 需重取', out.indexOf(`- 2. <无旧笔记 → 需重取> https://www.douyin.com/video/${ID2}`) >= 0, out.split('\n')[2]);
    ok('16.1 尾部给下一步（reuse:false）', out.indexOf('直接重跑（默认复用完整的）；全部重取传 reuse:false。') >= 0);
    ok('16.1 提示当前 reuse 设定', out.indexOf('当前 reuse 设定：auto') >= 0);
  }

  /* 16.2 有完整旧笔记 + 未传 reuse → 直接复用：该条零播放地址注入、零转写 */
  {
    const env = loadHost({
      notesStore: makeNotesStore([noteRow(NOTE_FULL)]),
      inject: injectFor(false),
      fetchImpl: (u) => {
        if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'jx' });
        return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 2, text: '不该发生' }] });
      },
    });
    const r = await runTool(env, 'douyin_batch', { urls: [ID], ocr: false });
    ok('16.2 复用成功不抛错', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    eq('16.2 零 douyinPlayAddr 注入（不取播放地址）',
      env.state.injectCalls.filter((c) => c.name === 'douyinPlayAddr').length, 0);
    eq('16.2 零 fetch（不转写、不请求后端）', env.state.fetchCalls.length, 0);
    const out = String(r.out || '');
    ok('16.2 摘要写「复用旧笔记 1 条」', out.indexOf('复用旧笔记 1 条') >= 0, out.split('\n')[2]);
    ok('16.2 每条行尾带（复用）', /· 画面 0 段（复用）/.test(out), out.split('\n')[3]);
    ok('16.2 摘要含完成度行，复用计入完整', /完成度：完整 1 · 缺逐字稿 0 · 图文 0 · 失败 0/.test(out), out.split('\n')[1]);
    ok('16.2 断点提示前有复用说明', out.indexOf('复用说明：这 1 条直接用了本机已有笔记（逐字稿段数 > 0）；要全部重取传 reuse:false。') >= 0);
    ok('16.2 复用说明在断点提示之前',
      out.indexOf('复用说明：') < out.indexOf('（断点：再跑一次会跳过已完成'));
    const md = (env.state.notes[0] && env.state.notes[0].text) || '';
    ok('16.2 合集里带复用横幅（东八区时间）', md.indexOf('> 复用：本机旧笔记（2026-12-11 21:12 保存，本次未重新取数；要重取传 reuse:false）') >= 0,
      md.split('\n').filter((l) => l.indexOf('复用：') >= 0).join(' | '));
    ok('16.2 复用条目正文保留旧逐字稿', md.indexOf('[00:00] 甲的旧逐字稿') >= 0);
    ok('16.2 复用条目标题 / 作者从旧笔记取', md.indexOf('## 1. 旧笔记标题') >= 0 && md.indexOf('作者：旧作者') >= 0);
    ok('16.2 frontmatter transcript 如实写 true（文档里确有逐字稿）', /^transcript: true$/m.test(md));
  }

  /* 16.3 reuse:false → 照常取数（不复用） */
  {
    const env = loadHost({
      notesStore: makeNotesStore([noteRow(NOTE_FULL)]),
      inject: injectFor(false),
      fetchImpl: (u) => {
        if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'jr' });
        return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 2, text: '重取一句' }] });
      },
    });
    const r = await runTool(env, 'douyin_batch', { urls: [ID], ocr: false, reuse: false });
    ok('16.3 reuse:false 不抛错', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    ok('16.3 照常注入取数（douyinInfo + douyinPlayAddr）',
      env.state.injectCalls.some((c) => c.name === 'douyinInfo') && env.state.injectCalls.some((c) => c.name === 'douyinPlayAddr'),
      JSON.stringify(env.state.injectCalls.map((c) => c.name)));
    ok('16.3 照常转写（POST /v1/transcribe）', env.state.fetchCalls.some((c) => c.u === BASE + '/v1/transcribe'));
    const out = String(r.out || '');
    ok('16.3 不复用：无（复用）/ 无复用说明', out.indexOf('（复用）') < 0 && out.indexOf('复用说明') < 0);
    ok('16.3 摘要仍带完成度行且完整 1', /完成度：完整 1 · 缺逐字稿 0 · 图文 0 · 失败 0/.test(out), out.split('\n')[1]);
  }

  /* 16.4 旧笔记不完整 → 不复用、照常取数；0 段原因里带「旧笔记也不完整」 */
  {
    const env = loadHost({
      notesStore: makeNotesStore([noteRow(NOTE_MATERIAL)]),
      inject: injectFor(true), // 播放地址失败 → 逐字稿 0 段
    });
    const r = await runTool(env, 'douyin_batch', { urls: [ID], ocr: false });
    ok('16.4 不完整旧笔记不抛错', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    ok('16.4 照常取数（注入过 douyinInfo）', env.state.injectCalls.some((c) => c.name === 'douyinInfo'));
    const out = String(r.out || '');
    ok('16.4 摘要无（复用）/ 无复用说明', out.indexOf('（复用）') < 0 && out.indexOf('复用说明') < 0);
    ok('16.4 0 段原因里写「旧笔记也不完整」（no-video-text → 逐字稿与画面文字都没有）',
      out.indexOf('旧笔记也不完整：逐字稿与画面文字都没有') >= 0, out.split('\n').slice(3, 4).join(''));
    ok('16.4 完成度行：缺逐字稿 1 · 失败 0', /完成度：完整 0 · 缺逐字稿 1 · 图文 0 · 失败 0/.test(out), out.split('\n')[1]);
    const md = (env.state.notes[0] && env.state.notes[0].text) || '';
    ok('16.4 合集里没有复用横幅', md.indexOf('> 复用：本机旧笔记') < 0);
  }

  /* 16.5 plan 与不完整旧笔记：报「旧笔记不完整 → 需重取」+ 原因 */
  {
    const env = loadHost({ notesStore: makeNotesStore([noteRow(NOTE_MATERIAL)]) });
    const r = await runTool(env, 'douyin_batch', { urls: [ID], plan: true });
    const out = String(r.out || '');
    ok('16.5 plan 报不完整 + 需重取', out.indexOf('旧笔记不完整（逐字稿 0 段：逐字稿与画面文字都没有）→ 需重取') >= 0, out.split('\n')[1]);
    eq('16.5 plan 仍零注入', env.state.injectCalls.length, 0);
  }

  /* 16.6 合集分节复用：旧笔记是批量文件，按 aweme_id 切出这一条 */
  {
    const batchNote = [
      '# 抖音系列笔记',
      '',
      '## 1. 合集里的甲',
      '',
      `来源：https://www.douyin.com/video/${ID}`,
      '作者：合集作者',
      '',
      '### 逐字稿',
      '',
      '[00:01] 合集里的逐字稿',
      '',
      '## 2. 别人的',
      '',
      `来源：https://www.douyin.com/video/${ID2}`,
      '作者：乙',
      '',
      '### 文案',
      '',
      '别人的文案',
      '',
    ].join('\n');
    const env = loadHost({
      notesStore: makeNotesStore([{ id: '抖音系列笔记 - 2条 - 2026-12-10', content: batchNote, createdAt: SAVED_AT }]),
      inject: injectFor(false),
    });
    const r = await runTool(env, 'douyin_batch', { urls: [ID], ocr: false });
    ok('16.6 分节复用成功', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    eq('16.6 分节复用：零 fetch', env.state.fetchCalls.length, 0);
    const md = (env.state.notes[0] && env.state.notes[0].text) || '';
    ok('16.6 复用的是那一条分节（带它的逐字稿）', md.indexOf('[00:01] 合集里的逐字稿') >= 0);
    ok('16.6 不带别人的分节', md.indexOf('别人的文案') < 0);
    const p = await runTool(loadHost({ notesStore: makeNotesStore([{ id: 'x', content: batchNote, createdAt: SAVED_AT }]) }), 'douyin_batch', { urls: [ID], plan: true });
    ok('16.6 plan 标「来源=合集分节」', String(p.out || '').indexOf('来源=合集分节') >= 0, String(p.out || '').split('\n')[1]);
  }

  /* 16.7 笔记库缺失（沙箱没有 NOTES_STORE）→ 当「没有旧笔记」，行为与旧版一致 */
  {
    const env = loadHost({ inject: injectFor(false) });
    const r = await runTool(env, 'douyin_batch', { urls: [ID], ocr: false });
    ok('16.7 无笔记库时照常跑', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    ok('16.7 摘要无复用说明', String(r.out || '').indexOf('复用说明') < 0);
  }

  /* 16.8 douyin_note 单条：完成度行在「⚠️ 视频内文字未取到」之后 */
  {
    const envOkNote = loadHost({
      inject: injectFor(false),
      fetchImpl: (u) => {
        if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'jn' });
        return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 2, text: '一句' }] });
      },
    });
    const rOk = await runTool(envOkNote, 'douyin_note', { url: ID, ocr: false });
    ok('16.8 有逐字稿 → 完成度：完整（逐字稿 1 段）',
      String(rOk.out || '').indexOf('完成度：完整（逐字稿 1 段）') >= 0, String(rOk.out || '').split('\n')[0]);

    const envBad = loadHost({ inject: injectFor(true) });
    const rBad = await runTool(envBad, 'douyin_note', { url: ID, ocr: false });
    const lines = String(rBad.out || '').split('\n');
    ok('16.8 两项都取不到：首行仍是警示', lines[0].indexOf('⚠️ 视频内文字未取到') === 0, lines[0]);
    eq('16.8 完成度行紧跟警示之后（素材笔记）', lines[1], '完成度：素材笔记（缺视频内文字）');
  }

  /* 16.10 显式 ocr:true → auto 不复用（本次要的就是画面文字，旧笔记通常没有） */
  {
    const env = loadHost({
      notesStore: makeNotesStore([noteRow(NOTE_FULL)]),
      inject: injectFor(false),
      fetchImpl: (u) => {
        if (u.endsWith('/v1/transcribe')) return resp(202, { jobId: 'jo' });
        if (u.endsWith('/v1/ocr')) return resp(202, { jobId: 'oo' });
        if (u.indexOf('/v1/jobs/oo') >= 0) return resp(200, { status: 'done', language: 'zh', ocr_segments: [{ start: 1, end: 2, text: '画面' }], screenshots: [] });
        return resp(200, { status: 'done', language: 'zh', segments: [{ start: 0, end: 2, text: '本次逐字稿' }] });
      },
    });
    const r = await runTool(env, 'douyin_batch', { urls: [ID], ocr: true });
    ok('16.10 ocr:true 时不抛错', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    ok('16.10 ocr:true 照常取数（不复用旧笔记）',
      env.state.injectCalls.some((c) => c.name === 'douyinInfo') && env.state.injectCalls.some((c) => c.name === 'douyinPlayAddr'),
      JSON.stringify(env.state.injectCalls.map((c) => c.name)));
    ok('16.10 摘要无（复用）', String(r.out || '').indexOf('（复用）') < 0);
  }

  /* 16.9 schema：reuse / plan 都是可选 boolean（工具数不变，只加参数） */
  {
    const env = loadHost();
    const bp = (env.tool('douyin_batch').input_schema || {}).properties || {};
    eq('16.9 reuse 是 boolean', (bp.reuse || {}).type, 'boolean');
    eq('16.9 plan 是 boolean', (bp.plan || {}).type, 'boolean');
    eq('16.9 required 仍是 [urls, tags]', (env.tool('douyin_batch').input_schema || {}).required, ['urls', 'tags']);
    eq('16.9 工具数增加到 32（新增 backend_jobs）', env.host.tools.length, 32);
    ok('16.9 batch description 写明「完成度」是汇报口径',
      String(env.tool('douyin_batch').description).indexOf('返回里的「完成度」行是汇报口径') >= 0);
    ok('16.9 note description 写明「完成度」是汇报口径',
      String(env.tool('douyin_note').description).indexOf('返回里的「完成度」行是汇报口径') >= 0);
  }
}

/* ── [17] 断点复跑「都已收录」也要报完成度 / 图文单独计数 / 复用条目画面段数
 * 背景（用户真实事故）：断点只记「成功过」，上次那条可能是素材笔记（逐字稿 0 段）。
 * 所以 `已全部完成：这批 N 条之前都已收录` 本身就是另一种假完成 —— 必须逐条只读核对完整度。
 * std: STD-053 | 项目测试口径（测试即契约，只追加断言）| 整组新增
 * std: STD-004 | RFC 2119/8174 | MUST 先给完成度 / MUST NOT 把「之前跑过」说成「全部完成」
 */
console.log('[17] 断点复跑：都已收录也报完成度 / 图文单独计数 / 复用条目画面段数');
{
  const ID2 = '7300000000000000002';
  const SAVED_AT = Date.parse('2026-12-11T13:12:00.000Z');
  const makeNotesStore = (rows) => {
    const all = (Array.isArray(rows) ? rows : []).slice();
    return {
      get: async (id) => all.find((e) => e && String(e.id) === String(id).trim()) || null,
      list: async () => all.slice(),
      put: async () => true,
      remove: async () => true,
      clear: async () => true,
    };
  };
  const NOTE_FULL = [
    '---', 'title: "旧笔记标题"', 'type: "video"', `aweme_id: "${ID}"`, '---', '',
    '# 旧笔记标题', '', '> 作者：旧作者 · 类型：视频', '',
    '## 文案', '', '旧文案', '',
    '## 逐字稿', '', '[00:00] 甲的旧逐字稿', '[00:10] 第二句', '',
  ].join('\n');
  const NOTE_FULL_OCR = [
    '---', 'title: "旧笔记带画面"', 'type: "video"', `aweme_id: "${ID}"`, '---', '',
    '# 旧笔记带画面', '',
    '## 逐字稿', '', '[00:00] 甲的旧逐字稿', '',
    '## 画面文字', '', '[00:03] 画面一', '[00:07] 画面二', '',
  ].join('\n');
  const NOTE_MATERIAL = [
    '---', 'title: "只有素材"', 'type: "video"', `aweme_id: "${ID}"`, '---', '',
    '# 只有素材', '', '## 文案', '', '素材正文', '',
  ].join('\n');
  const NOTE_IMAGE = [
    '---', 'title: "旧图文"', 'type: "image"', `aweme_id: "${ID}"`, '---', '',
    '# 旧图文', '', '## 文案', '', '图文文案', '',
  ].join('\n');
  /** 把「这批都已跑过」写进本机断点（重跑时 pending 为空，走早退分支） */
  const seedDone = (env, ids) => {
    const key = env.s.DOUYIN.batchKey(ids);
    const done = {};
    for (const id of ids) done[id] = '旧标题';
    env.s.chrome.storage.local.get = async () => ({ [key]: { done, updatedAt: '2026-12-12T00:00:00.000Z' } });
    return key;
  };
  const injectFor = (opts) => (req) => {
    const n = req.func && req.func.name;
    if (n === 'douyinInfo') {
      const id = (req.args && req.args[0]) || ID;
      const raw = { aweme_id: id, desc: '文案 ' + id, author: { nickname: '作者' }, statistics: {}, images: [], create_time: '', music: { title: '' } };
      if (opts && opts.image) raw.aweme_type = 68;
      return { ok: true, source: 'pathname', raw, pageIdentity: { awemeId: id, source: 'pathname' } };
    }
    if (n === 'douyinComments') return { ok: true, comments: [], atBottom: true, hasArea: false, modal: false, login: false };
    if (opts && opts.failPlay) return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
    return { ok: true, playAddr: PLAY, source: 'dom', host: 'v3-web.douyinvod.com', debug: { probed: [] } };
  };

  /* 17.1 断点命中 + 旧笔记不完整 → 报缺逐字稿 + 下一步，且绝不写「已全部完成」 */
  {
    const env = loadHost({ notesStore: makeNotesStore([{ id: ID, content: NOTE_MATERIAL, createdAt: SAVED_AT }]), inject: injectFor({}) });
    seedDone(env, [ID]);
    const r = await runTool(env, 'douyin_batch', { urls: [ID] });
    ok('17.1 不抛错', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    const out = String(r.out || '');
    ok('17.1 首行改口径：跳过的只是「跑过」，不代表内容完整', out.indexOf('不代表内容完整') >= 0, out.split('\n')[0]);
    ok('17.1 不再出现「已全部完成」', out.indexOf('已全部完成') < 0, out.split('\n')[0]);
    ok('17.1 核对出缺逐字稿 1（图文 0）', /完成度：完整 0 · 缺逐字稿 1 · 图文 0/.test(out), out.split('\n')[1]);
    ok('17.1 给 reset:true 指路 + 单条兜底',
      out.indexOf('要补齐这 1 条的逐字稿：传 reset:true 重跑这批') >= 0
      && out.indexOf('douyin_transcript { url, record:true }') >= 0, out.split('\n')[2]);
    eq('17.1 核对是只读（零注入 / 零 fetch）', [env.state.injectCalls.length, env.state.fetchCalls.length], [0, 0]);
  }

  /* 17.2 断点命中 + 旧笔记完整 → 缺逐字稿 0，且不再给「要补齐」 */
  {
    const env = loadHost({ notesStore: makeNotesStore([{ id: ID, content: NOTE_FULL, createdAt: SAVED_AT }]), inject: injectFor({}) });
    seedDone(env, [ID]);
    const r = await runTool(env, 'douyin_batch', { urls: [ID] });
    const out = String(r.out || '');
    ok('17.2 完整 1 · 缺逐字稿 0', /完成度：完整 1 · 缺逐字稿 0 · 图文 0/.test(out), out.split('\n')[1]);
    ok('17.2 没有「要补齐」指路（确实不缺）', out.indexOf('要补齐') < 0);
    ok('17.2 仍不写「已全部完成」', out.indexOf('已全部完成') < 0);
  }

  /* 17.3 断点命中 + 笔记库不可用 → 不瞎猜，写「无法核对」并保留 reset:true 指路 */
  {
    const env = loadHost({ inject: injectFor({}) }); // 沙箱没有 NOTES_STORE
    seedDone(env, [ID]);
    const r = await runTool(env, 'douyin_batch', { urls: [ID] });
    const out = String(r.out || '');
    ok('17.3 写「无法核对（本机笔记库不可用）」', out.indexOf('完成度：无法核对（本机笔记库不可用）') >= 0, out.split('\n')[1]);
    ok('17.3 不瞎猜完整数（无「完成度：完整」）', out.indexOf('完成度：完整') < 0);
    ok('17.3 保留 reset:true 指路', out.indexOf('传 reset:true 重跑这批') >= 0, out.split('\n')[2]);
    ok('17.3 不写「已全部完成」', out.indexOf('已全部完成') < 0);
  }

  /* 17.4 复用条目：旧笔记里确有画面文字 → 该条「画面 K 段」不再是 0 */
  {
    const env = loadHost({ notesStore: makeNotesStore([{ id: ID, content: NOTE_FULL_OCR, createdAt: SAVED_AT }]), inject: injectFor({}) });
    const r = await runTool(env, 'douyin_batch', { urls: [ID], ocr: false });
    const out = String(r.out || '');
    ok('17.4 复用条目照实显示画面 2 段（不是 0）', /· 画面 2 段（复用）/.test(out), out.split('\n')[3]);
    ok('17.4 同时仍标（复用）与逐字稿段数', /逐字稿 1 段（reuse）/.test(out));
    eq('17.4 复用仍然零 fetch', env.state.fetchCalls.length, 0);
  }

  /* 17.5 图文条目：计入「图文 1」，不算「缺逐字稿」（没有逐字稿概念） */
  {
    const env = loadHost({ inject: injectFor({ image: true }) });
    const r = await runTool(env, 'douyin_batch', { urls: [ID], transcript: false, ocr: false });
    ok('17.5 图文批量不抛错', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    const out = String(r.out || '');
    ok('17.5 图文 1 · 缺逐字稿 0', /完成度：完整 0 · 缺逐字稿 0 · 图文 1 · 失败 0/.test(out), out.split('\n')[1]);
    ok('17.5 完成度行写明图文单独计数', out.indexOf('（完整 = 逐字稿段数 > 0；图文单独计数）') >= 0);
  }

  /* 17.6 plan：图文的旧笔记同样区分（「图文：可复用（无需逐字稿）」） */
  {
    const env = loadHost({ notesStore: makeNotesStore([{ id: ID, content: NOTE_IMAGE, createdAt: SAVED_AT }]) });
    const r = await runTool(env, 'douyin_batch', { urls: [ID], plan: true });
    const out = String(r.out || '');
    ok('17.6 plan 区分图文（无需逐字稿）', out.indexOf('图文：可复用（无需逐字稿）') >= 0, out.split('\n')[1]);
    ok('17.6 plan 仍零注入', env.state.injectCalls.length === 0);
  }
}

/* ── [18] 逐字稿可自证质量：水印段计 0 + 首行覆盖率（AC5/AC6，工具级）───────────── */
console.log('[18] 水印判定与覆盖率（工具级：douyin_transcript / douyin_note）');
{
  const firstLine = (out) => String(out || '').split('\n')[0];
  const doneResp = (segments) => resp(200, { status: 'done', language: 'zh', segments });

  /* 18.1 后端只回一段画面水印 → 段数记 0 + 明说「疑似水印」（改前无该语义 → 红） */
  {
    const env = loadHost({
      fetchImpl: (u) => (u.endsWith('/v1/transcribe')
        ? resp(202, { jobId: 'w1' })
        : doneResp([{ start: 0, end: 2, text: '字幕by索兰娅' }])),
    });
    const r = await runTool(env, 'douyin_transcript', { url: ID });
    const out = String(r.out || '');
    ok('18.1 输出含「疑似仅识别到画面水印」', r.ok === true && out.indexOf('疑似仅识别到画面水印') >= 0, out.split('\n')[1]);
    ok('18.1 输出含「段数：0」', out.indexOf('段数：0') >= 0);
    ok('18.1 不再出现「段数：1」（水印不算一段逐字稿）', out.indexOf('段数：1') < 0);
    ok('18.1 输出不含 token', out.indexOf(TOKEN) < 0);
  }

  /* 18.2 单段普通短句仍是「段数：1」（既有 15.3 口径不变） */
  {
    const env = loadHost({
      fetchImpl: (u) => (u.endsWith('/v1/transcribe')
        ? resp(202, { jobId: 'w2' })
        : doneResp([{ start: 0, end: 3, text: '录音转写' }])),
    });
    const r = await runTool(env, 'douyin_transcript', { url: ID });
    ok('18.2 单段普通短句仍计 1 段', r.ok === true && String(r.out).indexOf('段数：1') >= 0,
      String(r.out).split('\n')[1]);
  }

  /* 18.3 录音路径：回执 duration=169、段落到 159 → 首行带「覆盖 … / 全长 …」（改前无覆盖段 → 红） */
  {
    const envRec = loadHost({
      withVideo: true,
      inject: (req) => {
        const n = req.func && req.func.name;
        if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
        if (n === 'recordStart') return { ok: true, mime: 'audio/webm', duration: 169, playbackRate: 1, playingConfirmed: true };
        // currentTime 已到片尾 → 一次轮询即 eof 收尾（不真等）
        if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'recording', done: false, currentTime: 168.6, duration: 169 };
        if (n === 'recordStop') return { ok: true, state: 'stopped' };
        return { ok: true, playAddr: PLAY, source: 'dom' };
      },
      fetchImpl: (u) => (u.endsWith('/v1/upload')
        ? resp(202, { jobId: 'u3' })
        : doneResp([{ start: 0, end: 159, text: '整段逐字稿' }])),
    });
    const r = await runTool(envRec, 'douyin_transcript', { url: ID, record: true });
    ok('18.3 录音兜底成功', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    ok('18.3 首行带「覆盖 00:00–02:39 / 全长 02:49」',
      /覆盖 00:00–02:39 \/ 全长 02:49/.test(firstLine(r.out)), firstLine(r.out));
  }

  /* 18.4 无时长来源 → 首行只写覆盖段，不出现「全长」 */
  {
    const envRec = loadHost({
      withVideo: true,
      inject: (req) => {
        const n = req.func && req.func.name;
        if (n === 'douyinPlayAddr' || n === 'douyinDetailPlayAddr') return { ok: false, reason: 'no-play-addr', debug: { status: 200 } };
        if (n === 'recordStart') return { ok: true, mime: 'audio/webm', playbackRate: 1, playingConfirmed: true };
        if (n === 'recordPoll') return { ok: true, base64: 'QUJD', bytes: 3, state: 'stopped', done: true, currentTime: 5, duration: 0 };
        if (n === 'recordStop') return { ok: true, state: 'stopped' };
        return { ok: true, playAddr: PLAY, source: 'dom' };
      },
      fetchImpl: (u) => (u.endsWith('/v1/upload')
        ? resp(202, { jobId: 'u4' })
        : doneResp([{ start: 0, end: 5, text: '整段逐字稿' }])),
    });
    const r = await runTool(envRec, 'douyin_transcript', { url: ID, record: true });
    const out = String(r.out || '');
    ok('18.4 首行有「覆盖 00:00–00:05」', r.ok === true && /覆盖 00:00–00:05/.test(firstLine(out)), firstLine(out));
    ok('18.4 无时长来源 → 不写「全长」', out.indexOf('全长') < 0);
  }

  /* 18.5 笔记路径同口径：水印段 → frontmatter transcript_segments 记 0（不与摘要各算一套） */
  {
    const envNote = loadHost({
      inject: (req) => (req.func && req.func.name === 'douyinInfo'
        ? { ok: true, source: 'pathname', raw: { aweme_id: ID, desc: '文案', author: { nickname: '作者' }, statistics: {}, images: [], create_time: '', music: { title: '' } }, pageIdentity: { awemeId: ID, source: 'pathname' } }
        : { ok: true, playAddr: PLAY, source: 'dom', host: 'v3-web.douyinvod.com', debug: { probed: [] } }),
      fetchImpl: (u) => (u.endsWith('/v1/transcribe')
        ? resp(202, { jobId: 'w5' })
        : doneResp([{ start: 0, end: 2, text: '字幕by索兰娅' }])),
    });
    const r = await runTool(envNote, 'douyin_note', { url: ID, ocr: false });
    const md = (envNote.state.notes[0] && envNote.state.notes[0].text) || '';
    ok('18.5 笔记落盘成功', r.ok === true, r.ok ? '' : String(r.msg).slice(0, 120));
    ok('18.5 frontmatter 写 transcript_segments: 0', /^transcript_segments: 0$/m.test(md),
      md.split('\n').slice(0, 16).join(' | ').slice(0, 180));
  }
}

console.log('');
console.log(pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);

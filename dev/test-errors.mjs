// dev/test-errors.mjs — lib/errors.js（失败语义统一）单测
// 用法: node dev/test-errors.mjs
//
// 盯的是五件事：
//   1) 每个 kind 至少 2 个**真实样本**（样本串由 lib/*.js#errorText 现场生成，不手抄）
//   2) code 优先（err.code / err.name）→ 消息正则 → unknown 的判定顺序
//   3) 幂等（已带「类型：/下一步：」不再追加）与截断（只截 message，next 不动）
//   4) 「文案含关键词」类既有断言不因新增后缀失败（宽松 contains，不删断言）
//   5) table() / kinds() 与 README 排障表同源（两处漂移就红）
// std: STD-014 | 项目测试口径（测试即契约）| vm.createContext 载入 classic script + ok/eq + 失败 exit≠0
// std: STD-004 | RFC 2119/8174 | 断言必须可判真假（无 || true），失败给 got/want
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  if (good) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)); }
};

/* ── 载入被测文件 + 四个「真实文案」来源（都按 sidepanel.html 的加载顺序独立载入）── */
const errorsCode = await readFile('lib/errors.js', 'utf8');

function load(code, globals) {
  const sandbox = Object.assign({ console, URL }, globals || {});
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox;
}

const sbErr = load(errorsCode, {});
const K = sbErr.ERRCAT;
if (!K) throw new Error('lib/errors.js 没挂载 g.ERRCAT');

const [douyinCode, videoCode, bilibiliCode, recorderCode, cdpCode, readme] = await Promise.all([
  readFile('lib/douyin.js', 'utf8'),
  readFile('lib/video.js', 'utf8'),
  readFile('lib/bilibili.js', 'utf8'),
  readFile('lib/recorder.js', 'utf8'),
  readFile('lib/cdp.js', 'utf8'),
  readFile('README.md', 'utf8'),
]);
const D = load(douyinCode).DOUYIN;
const V = load(videoCode, { Date }).VIDEO;
const B = load(bilibiliCode, { Date, JSON }).BILIBILI;
const R = load(recorderCode, { TextEncoder }).RECORDER;
for (const [name, x] of [['DOUYIN', D], ['VIDEO', V], ['BILIBILI', B], ['RECORDER', R]]) {
  if (!x || typeof x.errorText !== 'function') throw new Error('lib 载入失败：' + name + ' 没有 errorText');
}

/* ════════════════════════════════════════════════════════════════════════════
 * [1] 六个 kind 的真实样本：kind / next / message 三件都要对
 *     样本一律用 errorText 现场生成 —— 文案改了、分类没跟上，这里就红。
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[1] classify：6 类 × 真实样本（kind / next / message）');
{
  // [样本, 期望 kind, 期望 next（字符串=全等；{ contains } = 宽松包含）, 必须保留的关键词]
  const CASES = [
    // ── config ──
    [D.errorText('backend-unconfigured'), 'config', K.NEXT.config, '未配置抖音助手后端'],
    [V.errorText('backend-unconfigured'), 'config', K.NEXT.config, '未配置后端'],
    [B.errorText('transcript-auth'), 'config', '在 ⚙ 里更新后端 token 后重试', '认证失败'],
    [B.errorText('backend-url'), 'config', '在 ⚙ 里改成 https 或本机 http 地址后重试', '后端地址不合法'],
    // ── site ──
    [D.errorText('login'), 'site', '登录该站点后重试', '需要登录'],
    [B.errorText('risk'), 'site', K.NEXT.site, '被风控拦截'],
    [B.errorText('structure'), 'site', '该站点已改版，先跑 page_probe 看新结构', '页面结构变更'],
    [D.errorText('no-play-addr'), 'content', '先点播放让页面加载视频后重试', '没拿到播放地址'],
    // ── network ──
    [D.errorText('transcript-network'), 'network', '检查网络与后端地址后重试', '连不上'],
    [V.errorText('transcript-timeout'), 'network', K.NEXT.network, '转写超时'],
    // 限流文案不再写死后端配额数字（后端可配），只断言语义关键词
    [D.errorText('ocr-rate'), 'network', { contains: '配额已满' }, '限流'],
    [B.errorText('transcript-server'), 'network', K.NEXT.network, '后端出错'],
    // ── permission ──
    [R.errorText('capture-permission'), 'permission', '点工具栏图标打开侧栏后重试', '拿不到这个标签页的声音'],
    ['该标签页已打开 DevTools，请先关闭 DevTools 再重试。', 'permission', K.NEXT.permission, 'DevTools'],
    ['无法接管这个标签页（浏览器内置页/商店页受保护，或权限被拒绝）：请切换到普通网页后再试。', 'permission', '切换到普通网页后再试', '内置页'],
    // ── content ──
    [D.errorText('transcript-empty'), 'content', K.NEXT.content, '返回 0 段'],
    [B.errorText('comments'), 'content', '等评论区加载后再重试', '评论没取到'],
    // std: STD-014 | 项目测试口径 | 样本用 errorText 现场生成（单源），只增断言
    [B.errorText('page-range'), 'content', { contains: 'pStart' }, '页范围不合法'],
    [B.errorText('batch-empty'), 'content', { contains: 'reset' }, '没有可处理的页'],
    [V.errorText('transcript-skipped'), 'site', '改用标签页录音兜底重试', '没有字幕轨道'],
    // ── unknown（errorText 的 default 分支 = 既有代码的真实现象）──
    [D.errorText('__no-such-code__'), 'unknown', K.NEXT.unknown, '未知原因'],
    [B.errorText('__no-such-code__'), 'unknown', K.NEXT.unknown, '未知原因'],
  ];

  // 两句 permission 样本来自 lib/cdp.js 原文（不是自造）：确认源文件里确实有这两句
  ok('permission 样本来自 lib/cdp.js 原文', cdpCode.includes('该标签页已打开 DevTools，请先关闭 DevTools 再重试。')
    && cdpCode.includes('无法接管这个标签页（浏览器内置页/商店页受保护，或权限被拒绝）：请切换到普通网页后再试。'));

  for (const [sample, kind, next, keyword] of CASES) {
    const c = K.classify(new Error(sample));
    const tag = kind + ' · ' + String(sample).slice(0, 18) + '…';
    ok(tag + ' → kind', c.kind === kind, c.kind);
    if (next && typeof next === 'object' && typeof next.contains === 'string') {
      ok(tag + ' → next 含「' + next.contains + '」', c.next.includes(next.contains), c.next);
      ok(tag + ' → next 不写死数字配额', !/[0-9]+\s*次\/小时/.test(c.next), c.next);
    } else {
      ok(tag + ' → next', c.next === next, c.next);
    }
    // message 不丢：原文案关键词必须还在（宽松 contains，允许后续加后缀）
    ok(tag + ' → message 未丢', c.message.includes(keyword), String(c.message).slice(0, 40));
  }

  // 每个 kind 至少 2 个样本（上面表里数出来的事实，不是口头承诺）
  const byKind = {};
  for (const [sample, kind] of CASES) {
    byKind[kind] = (byKind[kind] || 0) + 1;
    if (!K.KINDS.includes(kind)) fail++;
  }
  for (const k of K.KINDS) ok('kind ' + k + ' 至少 2 个真实样本', (byKind[k] || 0) >= 2, String(byKind[k] || 0));
}

/* ════════════════════════════════════════════════════════════════════════════
 * [2] 判定优先级：已有「类型：」→ err.code/name → 消息正则 → unknown
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[2] 判定优先级（code 覆盖消息 / name / 纯消息 / 空值）');
{
  // code 优先：消息本身看不出类型，但 err.code 能定性
  const e1 = new Error('(细节省略)');
  e1.code = 'transcript-rate';
  const c1 = K.classify(e1);
  eq('err.code 命中 → network', [c1.kind, c1.code], ['network', 'transcript-rate']);
  ok('err.code=transcript-rate → next 含「配额已满」', c1.next.includes('配额已满'), c1.next);
  ok('err.code=transcript-rate → next 不写死数字配额', !/[0-9]+\s*次\/小时/.test(c1.next), c1.next);

  // name 也能用（AbortError 没有 code）
  const e2 = new Error('The operation was aborted');
  e2.name = 'AbortError';
  eq('err.name=AbortError → network', [K.classify(e2).kind, K.classify(e2).code], ['network', 'AbortError']);

  // 纯消息兜底（没有 code）
  eq('纯消息：失败语义来自正则', K.classify(new Error(B.errorText('risk'))).kind, 'site');
  eq('没有 code 时 code 字段为空串', K.classify(new Error(B.errorText('risk'))).code, '');

  // 任何输入都不抛
  eq('null → unknown', [K.classify(null).kind, K.classify(null).message], ['unknown', '未知错误']);
  eq('字符串也能分类', K.classify('后端认证失败（401）：token 不对或已失效。').kind, 'config');
  eq('对象 {message} 可用', K.classify({ message: '连不上后端：检查网络' }).kind, 'network');
}

/* ════════════════════════════════════════════════════════════════════════════
 * [3] 幂等：已含「类型：/下一步：」不再追加
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[3] 幂等（同一错误分类两次只有一段后缀）');
{
  const base = new Error(D.errorText('login'));
  base.code = 'login';
  const once = K.decorate(base);
  eq('第一次追加两行', [K.isDecorated(once.message), (once.message.match(/类型：/g) || []).length], [true, 1]);
  ok('原错误对象未被改', base.message === D.errorText('login'));
  const twice = K.decorate(once);
  ok('第二次返回同一实例', twice === once);
  eq('「类型：」仍只 1 次', (twice.message.match(/类型：/g) || []).length, 1);
  eq('「下一步：」仍只 1 次', (twice.message.match(/下一步：/g) || []).length, 1);
  const c = K.classify(twice);
  eq('再分类仍读回原 kind/next', [c.kind, c.next], ['site', '登录该站点后重试']);

  // 字符串入口同样幂等（连续 decorate 两次）
  const s1 = K.decorate('页面结构变更：没找到 __INITIAL_STATE__.videoData');
  const s2 = K.decorate(s1.message);
  eq('字符串 decorate 幂等', (s2.message.match(/类型：/g) || []).length, 1);

  // 只有「类型：」缺「下一步：」→ 只补缺的那一行（不重复写类型）
  const half = K.decorate('x\n类型：site');
  eq('半结构化只补下一步', [(half.message.match(/类型：/g) || []).length, (half.message.match(/下一步：/g) || []).length,
    half.message.endsWith('下一步：换网络出口或登录该站点后重试')], [1, 1, true]);

  // 不吞错：stack / code / 自有字段都保留
  const e3 = new Error('x');
  e3.code = 'E_CUSTOM';
  e3.detail = 'extra';
  const d3 = K.decorate(e3);
  ok('保留 stack（同一份）', d3.stack === e3.stack);
  eq('保留 code', d3.code, 'E_CUSTOM');
  eq('保留自有字段', d3.detail, 'extra');
  ok('message 以原文案开头', d3.message.startsWith('x\n类型：'));
}

/* ════════════════════════════════════════════════════════════════════════════
 * [4] 截断：>200 字只截 message，next 不动
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[4] 截断（message ≤200 + 省略号；next 不截）');
{
  const long = '啊'.repeat(300);
  const c = K.classify(new Error(long));
  eq('message 截到 200 字 + 省略号', [c.message.length, c.message.endsWith('…')], [201, true]);
  eq('next 不受影响', c.next, K.NEXT.unknown);
  const d = K.decorate(new Error(long));
  ok('decorate 后仍带截断与完整 next', d.message.includes('…') && d.message.endsWith('下一步：' + K.NEXT.unknown));
  const short = K.classify(new Error('短消息'));
  ok('短消息不截断', !short.message.endsWith('…') && short.message === '短消息');
}

/* ════════════════════════════════════════════════════════════════════════════
 * [5] 回归：「文案含某关键词」类既有断言不因新增后缀失败
 *     既有断言允许 from exact 改 contains（见文件头注释），不允许删断言。
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[5] 回归：原有「文案含关键词」断言仍成立（宽松 contains）');
{
  const REG = [
    [D.errorText('login'), /需要登录/],
    [B.errorText('risk'), /被风控拦截/],
    [V.errorText('transcript-timeout'), /转写超时/],
    [D.errorText('backend-unconfigured'), /未配置抖音助手后端/],
    [R.errorText('capture-permission'), /拿不到这个标签页的声音/],
    [D.errorText('transcript-empty'), /返回 0 段/],
  ];
  for (const [src, re] of REG) {
    const msg = K.decorate(new Error(src)).message;
    ok('contains ' + re, re.test(msg), msg.split('\n')[0].slice(0, 30));
    ok('原消息是新消息前缀 ' + re, msg.indexOf(src) === 0);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [6] 表一致性：CODES / kinds() / README 同源
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[6] table() / kinds() / README 排障表同源');
{
  const t = K.table();
  const codes = Object.keys(t);
  ok('全表非空', codes.length >= 60, String(codes.length) + ' 条 code');
  let bad = 0;
  for (const c of codes) {
    const x = t[c];
    if (!K.KINDS.includes(x.kind) || !x.next || String(x.next).length > 40) {
      bad++;
      console.log('      ✗ ' + c + ' → ' + JSON.stringify(x));
    }
  }
  eq('每条 code 的 kind 合法、next 非空且 ≤40 字', bad, 0);

  // 三个库 errorText 的主 code 必须在表里（新增 code 忘了登记 → 这里红）
  const must = [
    'login', 'risk', 'structure', 'empty', 'comments', 'no-tab', 'short-link',
    'backend-unconfigured', 'backend-url', 'transcript-auth', 'transcript-rate',
    'transcript-server', 'transcript-network', 'transcript-timeout', 'transcript-empty',
    'ocr-unavailable', 'ocr-auth', 'ocr-rate', 'ocr-server', 'ocr-timeout', 'ocr-empty',
    'no-play-addr', 'blocked-domain', 'cancelled', 'capture-permission', 'unsupported',
    'media-http', 'media-network', 'upload-auth', 'upload-too-large', 'not-list', 'list-empty',
    'page-range', 'batch-empty',
  ];
  const missing = must.filter((c) => !t[c]);
  eq('主 code 全部登记在表里', missing, []);

  // table() 是副本：改返回值不影响源
  t.login.kind = 'unknown';
  eq('table() 返回副本', K.table().login.kind, 'site');

  // kinds() 6 行，与 README 表逐字对齐
  const kinds = K.kinds();
  eq('kinds() 恰好 6 行', kinds.length, 6);
  const sec = readme.slice(readme.indexOf('## 排障'), readme.indexOf('## 隐私与密钥'));
  ok('README 有排障节', readme.indexOf('## 排障') > 0 && sec.length > 100);
  for (const k of kinds) {
    const row = sec.split('\n').find((l) => l.startsWith('| `' + k.kind + '` '));
    ok('README 有 ' + k.kind + ' 行', !!row);
    if (!row) continue;
    const cells = row.split('|').map((s) => s.trim());
    eq('README ' + k.kind + ' 类型列', cells[1], '`' + k.kind + '` ' + k.label);
    eq('README ' + k.kind + ' 现象列', cells[2], k.symptom);
    eq('README ' + k.kind + ' 下一步列', cells[3], k.next);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
 * [7] summary()：debug_log error 条目 → 按类型计数 + 每类最近 1 条 message
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[7] summary()：按类型计数（self_diag / debug_export 末尾那段）');
{
  const entries = [
    { ts: 1, kind: 'error', level: 'error', text: 'douyin_info 失败 · 9ms · config · 未配置抖音助手后端', meta: { cat: 'config' } },
    { ts: 3, kind: 'error', level: 'error', text: 'bili_note 失败 · 12ms · network · 连不上后端（旧）', meta: { cat: 'network' } },
    { ts: 5, kind: 'error', level: 'error', text: 'bili_note 失败 · 8ms · network · 连不上后端（新）', meta: { cat: 'network' } },
    // 老条目：没有 meta.cat，只能从文本前缀 / 再分类推断
    { ts: 2, kind: 'error', level: 'error', text: 'tab_record 失败 · 5ms · permission · 已打开 DevTools' },
    { ts: 4, kind: 'error', level: 'error', text: '奇怪的现象（未知原因）' },
  ];
  const lines = K.summary(entries);
  eq('计数行格式固定',
    lines[0],
    '最近错误（按类型计数）：config 1 · site 0 · network 2 · permission 1 · content 0 · unknown 1');
  const find = (k) => lines.find((l) => l.startsWith('  · ' + k));
  ok('network 只列最近 1 条', /连不上后端（新）$/.test(find('network') || ''), find('network'));
  ok('permission 从文本前缀识别', /已打开 DevTools$/.test(find('permission') || ''), find('permission'));
  ok('unknown 兜底再分类', /奇怪的现象/.test(find('unknown') || ''), find('unknown'));
  ok('0 条的类不列明细', !find('site') && !find('content'));

  const empty = K.summary([]);
  ok('空日志也有一行计数 + 明确「没有」', /^最近错误（按类型计数）：config 0 · site 0 · network 0 · permission 0 · content 0 · unknown 0$/.test(empty[0])
    && /最近没有 error 级日志/.test(empty[1]));
  eq('非数组输入不抛', K.summary(null)[0].startsWith('最近错误（按类型计数）：config 0'), true);
}

/* ════════════════════════════════════════════════════════════════════════════
 * [8] 接线：工具出口抛统一结构 + self_diag / debug_export 末尾带计数
 * ════════════════════════════════════════════════════════════════════════════ */
console.log('\n[8] 接线（sidepanel 出口 / host-chrome 输出）');
{
  const [sp, html, hostSrc, pageFns] = await Promise.all([
    readFile('sidepanel.js', 'utf8'),
    readFile('sidepanel.html', 'utf8'),
    readFile('lib/host-chrome.js', 'utf8'),
    readFile('lib/page-fns.js', 'utf8'),
  ]);
  ok('sidepanel 出口调用 ERRCAT.classify + decorate', /ERRCAT\.classify/.test(sp) && /ERRCAT\.decorate/.test(sp));
  ok('sidepanel 日志 error 条目带类型（level + cat）', /kind:\s*'error'/.test(sp) && /cat:\s*c\.kind/.test(sp));
  ok('sidepanel.html 先加载 lib/errors.js 再加载 sidepanel.js',
    html.indexOf('lib/errors.js') > 0 && html.indexOf('lib/errors.js') < html.indexOf('src="sidepanel.js"'));
  ok('host-chrome 用 ERRCAT.summary 出计数', /ERRCAT\.summary/.test(hostSrc));
  ok('debug_log 渲染 error 条目的类型', /meta\.cat/.test(hostSrc));

  // 真跑一遍宿主：日志里塞 2 类错误 → self_diag / debug_export 末尾必须出现计数
  const entries = [
    { ts: 10, kind: 'error', level: 'error', text: 'douyin_info 失败 · 9ms · config · 未配置抖音助手后端', meta: { cat: 'config' } },
    { ts: 20, kind: 'error', level: 'error', text: 'bili_note 失败 · 5ms · network · 连不上后端', meta: { cat: 'network' } },
    { ts: 30, kind: 'error', level: 'error', text: 'bili_note 失败 · 6ms · network · 连不上后端（重试后）', meta: { cat: 'network' } },
  ];
  const saved = [];
  const sandbox = {
    console, URL, setTimeout, clearTimeout,
    PAGE: { snapshotPage: function snapshotPage() {} },
    DEBUGLOG: {
      log: () => {},
      list: () => entries,
      timeline: () => [],
      stats: () => ({ mem: 3, persisted: 0, oldest: 10, newest: 30, dropped: 0 }),
      clear: () => {},
    },
    chrome: {
      runtime: { getManifest: () => ({ version: '9.9.9' }), getURL: (p) => 'chrome-extension://x/' + p },
      permissions: { getAll: async () => ({ permissions: ['tabs', 'scripting'] }) },
      tabs: {
        query: async () => [{ id: 7, url: 'https://a.com/x', title: 'A' }],
        get: async (id) => ({ id, url: 'https://a.com/x', title: 'A' }),
      },
      scripting: { executeScript: async () => [{ frameId: 0, result: { ok: true } }] },
      storage: { local: { get: async () => ({}), set: async () => {} } },
      windows: { getLastFocused: async () => ({ id: 1 }) },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(errorsCode, sandbox); // ERRCAT
  vm.runInContext(pageFns, sandbox);    // PAGE 句柄（真实引用相等即可）
  vm.runInContext(hostSrc, sandbox);
  const HOST = sandbox.CHROME_HOST;
  const host = HOST.makeHost({
    getSettings: () => ({ model: 'm', mode: 'agent' }),
    getDeveloperMode: () => true,
    saveNote: (t, f) => saved.push({ t, f }),
  });

  const diagOut = String(await host.tools.find((t) => t.name === 'self_diag').run({}));
  ok('self_diag 末尾有「按类型计数」', /最近错误（按类型计数）：config 1 · site 0 · network 2 · permission 0 · content 0 · unknown 0/.test(diagOut),
    diagOut.split('\n').filter((l) => l.includes('最近错误')).join(' | '));
  ok('self_diag 列到 network 的最近 1 条', /· network（2 条）：连不上后端（重试后）/.test(diagOut));
  ok('self_diag 的计数段在最后', diagOut.trimEnd().endsWith('连不上后端（重试后）'), diagOut.split('\n').pop());

  const rep = String(await host.debugTools.find((t) => t.name === 'debug_export').run({}));
  ok('debug_export 通过 saveNote 落盘', saved.length === 1 && /已导出调试报告/.test(rep));
  const md = saved.length ? saved[0].t : '';
  ok('报告末尾有「## 最近错误（按类型计数）」', /## 最近错误（按类型计数）/.test(md));
  ok('报告末尾那节带计数行', /- 最近错误（按类型计数）：config 1 · site 0 · network 2/.test(md));
  ok('报告仍保留原三节（自检 / 日志 / 统计）', /## 自检/.test(md) && /## 最近 200 条日志/.test(md) && /## 统计/.test(md));
}

console.log('\n────────────────────────────────────────');
console.log((fail ? '✗ ' : '✓ ') + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);

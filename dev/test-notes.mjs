// dev/test-notes.mjs — 笔记库（lib/notes.js / lib/notes-store.js / host 接线）单测
// 用法: node dev/test-notes.mjs
//
// [1]-[5] 纯函数（vm 载入 classic script 取 sandbox.NOTES，另 require 一次验 module.exports）；
// [6] 存储层（createStore + 内存适配器，不碰真实 IndexedDB）；
// [7] 宿主接线与 note_list / note_get / note_delete（vm 沙箱 + chrome 桩）。
// std: STD-092 | 项目既有约定 — 测试即契约（dev/test-*.mjs）| vm.createContext 载入 + ok/eq + 失败 exit≠0；全部离线（零网络、零真实浏览器）
// std: STD-111 | 项目既有约定 — 分层与测试口径 | 纯函数层零 IO、测试失败 exit≠0、不改既有断言、不新增依赖
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createRequire } from 'node:module';

let pass = 0;
let fail = 0;
const eq = (name, got, want) => {
  const okd = JSON.stringify(got) === JSON.stringify(want);
  if (okd) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)); }
};
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

// ── 沙箱装载器（纯函数层只给 console；宿主层另给 chrome / PAGE / URL / 定时器）──
async function loadSandbox(files, extra) {
  const sandbox = Object.assign({ console }, extra || {});
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of files) vm.runInContext(await readFile(f, 'utf8'), sandbox);
  return sandbox;
}

const pure = await loadSandbox(['lib/notes.js']);
const N = pure.NOTES;
if (!N) throw new Error('lib/notes.js 没挂载 g.NOTES');

// ═════════════ [1] normalizeMeta ═════════════
console.log('\n[1] normalizeMeta（缺省 / 规范化 / tags 去空）');
{
  const m = N.normalizeMeta({});
  eq('缺省值', [m.title, m.author, m.url, m.awemeId, m.type, m.folder, m.createdAt, m.bytes], ['', '', '', '', '', '', 0, 0]);
  ok('tags 缺省是空数组', Array.isArray(m.tags) && m.tags.length === 0);
  ok('不返回 id/filename/size/content', ['id', 'filename', 'size', 'content'].every((k) => !(k in m)));
  const m2 = N.normalizeMeta({ title: 'T', author: 'A', url: 'u', awemeId: '123', tags: [' x ', '', ' y ', null], type: 'video', folder: '视频笔记/抖音/2026-12-14', createdAt: 5, bytes: 9 });
  eq('字符串字段原样', [m2.title, m2.author, m2.url, m2.awemeId, m2.type, m2.folder], ['T', 'A', 'u', '123', 'video', '视频笔记/抖音/2026-12-14']);
  eq('tags trim 去空', m2.tags, ['x', 'y']);
  eq('createdAt / bytes 数值', [m2.createdAt, m2.bytes], [5, 9]);
  ok('tags 非数组按 []', N.normalizeMeta({ tags: 'x' }).tags.length === 0);
  ok('非对象入参不炸', N.normalizeMeta(null).title === '' && N.normalizeMeta(undefined).tags.length === 0);
  eq('createdAt 非数值按 0', N.normalizeMeta({ createdAt: 'abc' }).createdAt, 0);
}

// ═════════════ [2] searchNotes ═════════════
console.log('\n[2] searchNotes（四字段 / 大小写 / 空查询 / 无命中 / 非数组）');
{
  const list = [
    { id: 'a', title: 'Alpha', author: 'Bob', tags: ['x'], url: 'https://z.com', createdAt: 2 },
    { id: 'b', title: 'beta', author: 'Amy', tags: ['Y'], url: 'https://a.com', createdAt: 1 },
  ];
  eq('空查询返回全部', N.searchNotes(list, '').length, 2);
  ok('空查询是浅拷贝（不改原数组）', N.searchNotes(list, '').length === 2 && list.length === 2);
  eq('标题大小写不敏感', N.searchNotes(list, 'ALPHA').map((e) => e.id), ['a']);
  eq('作者匹配', N.searchNotes(list, 'amy').map((e) => e.id), ['b']);
  eq('标签匹配（join 空格）', N.searchNotes(list, 'y').map((e) => e.id), ['b']);
  eq('链接匹配', N.searchNotes(list, 'z.com').map((e) => e.id), ['a']);
  eq('无命中', N.searchNotes(list, 'zzz'), []);
  eq('非数组', N.searchNotes(null, 'x'), []);
  eq('首尾空白不算查询词', N.searchNotes(list, '   ').length, 2);
  eq('目录匹配', N.searchNotes([
    { id: 'c', title: 'C', folder: '视频笔记/Rust 学习' },
    { id: 'd', title: 'D', folder: '视频笔记/抖音/2026-12-14' },
  ], 'rust').map((e) => e.id), ['c']);
  eq('目录匹配（日期段）', N.searchNotes([
    { id: 'c', title: 'C', folder: '视频笔记/Rust 学习' },
    { id: 'd', title: 'D', folder: '视频笔记/抖音/2026-12-14' },
  ], '2026-12-14').map((e) => e.id), ['d']);
}

// ═════════════ [3] sortNotes ═════════════
console.log('\n[3] sortNotes（newest / oldest / title / 非法回落 / 不原地改）');
{
  const list = [
    { id: 'a', title: 'Alpha', createdAt: 2 },
    { id: 'b', title: 'beta', createdAt: 1 },
    { id: 'c', title: 'Gamma' },
  ];
  const snapshot = list.map((e) => e.id);
  eq('newest（createdAt 降序，缺省 0 排后）', N.sortNotes(list, 'newest').map((e) => e.id), ['a', 'b', 'c']);
  eq('oldest（升序）', N.sortNotes(list, 'oldest').map((e) => e.id), ['c', 'b', 'a']);
  eq('title（localeCompare）', N.sortNotes(list, 'title').map((e) => e.id), ['a', 'b', 'c']);
  eq('非法 by 回落 newest', N.sortNotes(list, 'bogus').map((e) => e.id), ['a', 'b', 'c']);
  eq('不改原数组', list.map((e) => e.id), snapshot);
  ok('返回的是新数组', N.sortNotes(list, 'newest') !== list);
  eq('非数组', N.sortNotes(null, 'newest'), []);
}

// ═════════════ [3b] groupNotes ═════════════
console.log('\n[3b] groupNotes（按目录分组 / 空目录 / 顺序 / 容错）');
{
  const list = [
    { id: 'a', folder: '视频笔记/三先生', createdAt: 5 },
    { id: 'b', folder: '视频笔记/抖音/2026-12-14', createdAt: 4 },
    { id: 'c', folder: '视频笔记/三先生', createdAt: 3 },
    { id: 'd', folder: '   ', createdAt: 2 },
    { id: 'e', createdAt: 1 },
  ];
  const groups = N.groupNotes(list);
  eq('分组数量与顺序（按首次出现）', groups.map((g) => g.key), ['视频笔记/三先生', '视频笔记/抖音/2026-12-14', '']);
  eq('分组展示名（空目录 → 未分类）', groups.map((g) => g.label), ['视频笔记/三先生', '视频笔记/抖音/2026-12-14', '未分类']);
  eq('组内保持原顺序', groups[0].notes.map((e) => e.id), ['a', 'c']);
  eq('空白目录与缺字段归到同一「未分类」组', groups[2].notes.map((e) => e.id), ['d', 'e']);
  ok('不修改原数组与条目', list.length === 5 && list[0].folder === '视频笔记/三先生');
  eq('空数组 → []', N.groupNotes([]), []);
  eq('非数组 → []', N.groupNotes(null), []);
  eq('非对象条目跳过', N.groupNotes([null, { id: 'x', folder: 'T' }, 1]).map((g) => g.notes.map((e) => e.id)), [['x']]);
  eq('分组成员带原始 folder（trim 后用于归组）', N.groupNotes([{ id: 'y', folder: '  T  ' }])[0].key, 'T');
}

// ═════════════ [4] sanitizeId ═════════════
console.log('\n[4] sanitizeId（非法字符 / 限长 / 空回退）');
{
  const bad = N.sanitizeId('a<b>c:d/e\\f|g?h*i');
  ok('非法字符被替换', !/[<>:"/\\|?*]/.test(bad), bad);
  eq('连续分隔符折叠', N.sanitizeId('a///b'), 'a-b');
  eq('点号保留', N.sanitizeId('a.b.md'), 'a.b.md');
  eq('限长 ≤120', N.sanitizeId('x'.repeat(500)).length, 120);
  eq('空白回退 note', N.sanitizeId('   '), 'note');
  eq('非字符串入参', N.sanitizeId(null), 'note');
  eq('中文保留', N.sanitizeId('我的笔记'), '我的笔记');
}

// ═════════════ [5] entryFrom ═════════════
console.log('\n[5] entryFrom（id / size / bytes / 字段合并 / 无 meta）');
{
  const e = N.entryFrom('我的 笔记.md', '你好', { title: 'T', author: 'A', awemeId: '7300000000000000001', createdAt: 7, bytes: 999 });
  eq('id 用 awemeId 清洗', e.id, N.sanitizeId('7300000000000000001'));
  eq('size = 字符数', e.size, 2);
  eq('bytes = UTF-8 字节数（覆盖 meta.bytes）', e.bytes, 6);
  eq('filename 原样', e.filename, '我的 笔记.md');
  ok('元信息合并', e.title === 'T' && e.author === 'A' && e.createdAt === 7);
  ok('content 与 contentOmitted', e.content === '你好' && e.contentOmitted === false);
  const e2 = N.entryFrom('a.md', 'x');
  eq('无 meta 时 id 用 filename', e2.id, N.sanitizeId('a.md'));
  eq('filename 缺省 note.md', N.entryFrom('', 'x').filename, 'note.md');
  ok('content 非字符串归一为空串', N.entryFrom('a.md', null).content === '');
  const omitted = N.entryFrom('a.md', '', { contentOmitted: true });
  ok('显式 contentOmitted:true 透传（超 5MB 降级）', omitted.contentOmitted === true && omitted.content === '');
  ok('folder 透传到条目', N.entryFrom('a.md', 'x', { folder: '视频笔记/抖音/2026-12-14' }).folder === '视频笔记/抖音/2026-12-14');
  ok('无 meta 时 folder 为空串', N.entryFrom('a.md', 'x').folder === '');

  // AC1 双形态：module.exports 与 g.NOTES 同一套函数
  const require = createRequire(import.meta.url);
  const RN = require('../lib/notes.js');
  const names = ['normalizeMeta', 'searchNotes', 'sortNotes', 'groupNotes', 'sanitizeId', 'entryFrom'];
  ok('module.exports 六个函数齐全', names.every((k) => typeof RN[k] === 'function'));
  eq('module.exports 导出键恰为 6 个', Object.keys(RN).sort(), names.slice().sort());
}

// ═════════════ [6] store（createStore + 内存适配器）═════════════
console.log('\n[6] store：put/get/list/remove/clear/覆盖写/超限/无 id/无环境');
{
  const require = createRequire(import.meta.url);
  const NS = require('../lib/notes-store.js');
  const map = new Map();
  const adapter = {
    put: async (e) => { map.set(e.id, e); },
    get: async (id) => map.get(id) || null,
    list: async () => [...map.values()],
    remove: async (id) => { map.delete(id); },
    clear: async () => { map.clear(); },
  };
  const st = NS.createStore(adapter);
  await st.put({ id: 'a', content: 'hi', createdAt: 1 });
  eq('put / get', (await st.get('a')).content, 'hi');
  await st.put({ id: 'a', content: 'yo', createdAt: 1 });
  eq('同 id 覆盖写', (await st.get('a')).content, 'yo');
  await st.put({ id: 'b', content: 'b', createdAt: 2 });
  eq('list 按 createdAt 降序', (await st.list()).map((e) => e.id), ['b', 'a']);
  await st.remove('a');
  eq('remove 后 get → null', await st.get('a'), null);
  await st.clear();
  eq('clear 后 list 空', (await st.list()).length, 0);
  eq('get 不存在 → null', await st.get('nope'), null);

  let tooBig = null;
  try { await st.put({ id: 'big', content: 'x'.repeat(5 * 1024 * 1024 + 1) }); } catch (e) { tooBig = e; }
  ok('超限拒绝且中文可归因', !!tooBig && /过大/.test(tooBig.message) && /5\s*MB/.test(tooBig.message), tooBig && tooBig.message);
  eq('超限错误 code', tooBig && tooBig.code, 'NOTES_TOO_LARGE');
  ok('超限按 UTF-8 字节（中文 3 字节/字）', await (async () => {
    const s2 = NS.createStore(adapter);
    try { await s2.put({ id: 'cn', content: '中'.repeat(Math.floor(5 * 1024 * 1024 / 3) + 1) }); return false; } catch (e) { return e.code === 'NOTES_TOO_LARGE'; }
  })());

  let noId = '';
  try { await NS.createStore(adapter).put({ content: 'x' }); } catch (e) { noId = e.message; }
  ok('空 id 中文报错', /id/i.test(noId) || /标识/.test(noId), noId);

  const noEnv = NS.idbAdapter(() => undefined);
  let envErr = '';
  try { await noEnv.put({ id: 'a' }); } catch (e) { envErr = e.message; }
  ok('无 indexedDB → 中文错误', /IndexedDB/.test(envErr), envErr);

  ok('默认实例导出 5 个方法', ['put', 'get', 'list', 'remove', 'clear'].every((k) => typeof NS[k] === 'function'));
  ok('常量与 spec 一致', NS.DB_NAME === 'dsh-notes' && NS.STORE_NAME === 'notes' && NS.VERSION === 1 && NS.MAX_CONTENT_BYTES === 5 * 1024 * 1024);
}

// ═════════════ [7] host 接线 + 3 个工具 ═════════════
console.log('\n[7] host 接线：自动入库 / 失败降级 / 条件注册 / note_* 工具');
const CHROME_STUB = {}; // 保存链路与笔记工具不碰 chrome，空对象足够
const HOST_ENV = { chrome: CHROME_STUB, PAGE: {}, URL, setTimeout, clearTimeout, AbortController };

function makeStoreStub(rows) {
  const map = new Map((rows || []).map((r) => [r.id, r]));
  const stub = {
    removed: [],
    put: async (e) => { map.set(e.id, e); },
    get: async (id) => map.get(id) || null,
    list: async () => [...map.values()],
    remove: async (id) => { stub.removed.push(id); map.delete(id); },
    clear: async () => { map.clear(); },
  };
  return stub;
}

{
  // 17 基线：只载 host-chrome（既有 dev/test-host.mjs 的口径）
  const base = await loadSandbox(['lib/host-chrome.js'], HOST_ENV);
  const baseHost = base.CHROME_HOST.makeHost({});
  eq('[7] 不加载笔记库时工具总数 24（21 + page_wait / page_dom + tab_record）', baseHost.tools.length, 24);
  ok('[7] 不加载笔记库时没有 note_*', !baseHost.tools.some((t) => String(t.name).indexOf('note_') === 0));
}
{
  // 完整装载：douyin → notes → notes-store → host-chrome（顺序即 sidepanel.html 的顺序）
  const full = await loadSandbox(['lib/douyin.js', 'lib/notes.js', 'lib/notes-store.js', 'lib/host-chrome.js'], HOST_ENV);
  const order = [];
  const puts = [];
  const saves = [];
  const store = makeStoreStub([]);
  store.put = async (e) => { order.push('put'); puts.push(e); };
  full.NOTES_STORE = store;
  const FIXED_NOW = Date.UTC(2026, 11, 14, 12, 0, 0); // 东八区 2026-12-14 20:00
  const host = full.CHROME_HOST.makeHost({
    now: () => FIXED_NOW,
    saveNote: (t, f, m) => { order.push('save'); saves.push({ t, f, m }); },
  });

  const tool = (n) => host.tools.find((t) => t.name === n);
  ok('[7] 载入两库后 save_note 与 note_* 并存',
    !!tool('save_note') && !!tool('note_list') && !!tool('note_get') && !!tool('note_delete'));
  eq('[7] 载入两库后工具数 = 35（含 douyin 与 backend_jobs，新增 douyin_batch / douyin_ocr 与 6 页面取数 + tab_record）+ 3', host.tools.length, 35);

  const out = await tool('save_note').run({ filename: 'a.md', content: 'hello' });
  ok('[7] save_note 成功且无「未入库」后缀', out.split('\n')[0] === '已保存笔记：a.md', out.split('\n')[0]);
  eq('[7] 下载先于入库', order, ['save', 'put']);
  eq('[7] 入库正文', puts[0].content, 'hello');
  eq('[7] 入库 id（filename 派生）', puts[0].id, full.NOTES.sanitizeId('a.md'));
  eq('[7] 入库元信息（去 .md 标题 / generic / createdAt）', [puts[0].title, puts[0].type], ['a', 'generic']);
  ok('[7] createdAt 由 nowFn 注入', puts[0].createdAt > 0);
  eq('[7] 默认目录 = 视频笔记/通用/<东八区日期>', saves[0].m && saves[0].m.folder, '视频笔记/通用/2026-12-14');
  eq('[7] 入库 folder 与下载 meta 一致', puts[0].folder, '视频笔记/通用/2026-12-14');
}
{
  // save_note：folder 主题目录 / source 默认平台目录 / 清洗与拒绝（2026-12-14）
  const full = await loadSandbox(['lib/douyin.js', 'lib/notes.js', 'lib/notes-store.js', 'lib/host-chrome.js'], HOST_ENV);
  const store = makeStoreStub([]);
  full.NOTES_STORE = store;
  const saved = [];
  const host = full.CHROME_HOST.makeHost({
    now: () => Date.UTC(2026, 11, 14, 12, 0, 0),
    saveNote: (t, f, m) => saved.push(m),
  });
  const save = host.tools.find((t) => t.name === 'save_note');
  const run = (input) => save.run(Object.assign({ filename: 'n.md', content: 'x' }, input));

  await run({ folder: 'Rust 学习' });
  eq('[7] folder 主题目录', saved[saved.length - 1].folder, '视频笔记/Rust 学习');
  await run({ folder: '视频笔记/抖音/2026-12-14' });
  eq('[7] folder 带根前缀不重复', saved[saved.length - 1].folder, '视频笔记/抖音/2026-12-14');
  await run({ folder: '../../etc' });
  eq('[7] folder 路径穿越不逃出（只保留 etc）', saved[saved.length - 1].folder, '视频笔记/etc');
  await run({ source: 'YouTube' });
  eq('[7] source 决定默认平台目录（大小写不敏感）', saved[saved.length - 1].folder, '视频笔记/YouTube/2026-12-14');
  await run({ source: 'bilibili' });
  eq('[7] source=bilibili → 视频笔记/B站/<日期>', saved[saved.length - 1].folder, '视频笔记/B站/2026-12-14');
  await run({ source: 'douyin', folder: '主题' });
  eq('[7] 同时给 source 与 folder 时 folder 优先', saved[saved.length - 1].folder, '视频笔记/主题');

  let badFolder = '';
  try { await run({ folder: '///' }); } catch (e) { badFolder = e.message; }
  ok('[7] 清洗后为空的 folder → 中文报错', /folder 不合法/.test(badFolder), badFolder);
  let badSource = '';
  try { await run({ source: 'tiktok' }); } catch (e) { badSource = e.message; }
  ok('[7] 未知 source → 中文报错', /source 只能是/.test(badSource), badSource);
  const before = saved.length;
  let badNoSave = '';
  try { await run({ folder: '///' }); } catch (e) { badNoSave = e.message; }
  eq('[7] 非法 folder 不触发下载', saved.length, before);
}
{
  // tags：数组 / 分隔字符串 / 去空去重去 # / 限长限量；下载 meta 与入库同一份
  const full = await loadSandbox(['lib/douyin.js', 'lib/notes.js', 'lib/notes-store.js', 'lib/host-chrome.js'], HOST_ENV);
  const puts = [];
  const metas = [];
  const store = makeStoreStub([]);
  store.put = async (e) => { puts.push(e); };
  full.NOTES_STORE = store;
  const host = full.CHROME_HOST.makeHost({
    now: () => Date.UTC(2026, 11, 14, 12, 0, 0),
    saveNote: (t, f, m) => { metas.push(m); },
  });
  const save = host.tools.find((t) => t.name === 'save_note');
  const run = (input) => save.run(Object.assign({ filename: 'tags.md', content: 'x' }, input));

  await run({ tags: [' #营销 ', '定价', '营销', '', 'AI', 'ai', '   '] });
  eq('[7] tags 归一：去空 / 去 # / 去重（大小写不敏感）', puts[puts.length - 1].tags, ['营销', '定价', 'AI']);
  eq('[7] 下载 meta 与入库 tags 同口径', metas[metas.length - 1].tags, ['营销', '定价', 'AI']);
  await run({ tags: '营销，定价、消费心理学；营销' });
  eq('[7] tags 接受逗号 / 顿号 / 分号分隔字符串', puts[puts.length - 1].tags, ['营销', '定价', '消费心理学']);
  await run({ tags: Array.from({ length: 20 }, (_, i) => 't' + i) });
  eq('[7] tags 最多 12 个', puts[puts.length - 1].tags.length, 12);
  await run({ tags: ['x'.repeat(40)] });
  eq('[7] 单个标签最多 32 字', puts[puts.length - 1].tags[0].length, 32);
  await run({});
  eq('[7] 不传 tags 仍可保存（旧调用兼容）', puts[puts.length - 1].tags, []);
}
{
  // 入库失败：下载仍发生，结果行带中文原因
  const full = await loadSandbox(['lib/douyin.js', 'lib/notes.js', 'lib/notes-store.js', 'lib/host-chrome.js'], HOST_ENV);
  let saves = 0;
  const bad = makeStoreStub([]);
  bad.put = async () => { throw new Error('磁盘配额不足'); };
  full.NOTES_STORE = bad;
  const host = full.CHROME_HOST.makeHost({ saveNote: () => { saves++; } });
  const out = await host.tools.find((t) => t.name === 'save_note').run({ filename: 'b.md', content: 'x' });
  ok('[7] 入库失败只加后缀', out.split('\n')[0].indexOf('（未入库：磁盘配额不足）') >= 0, out.split('\n')[0]);
  eq('[7] 入库失败不影响下载', saves, 1);
}
{
  // 超 5MB：降级为元信息，并在结果里说明
  const full = await loadSandbox(['lib/douyin.js', 'lib/notes.js', 'lib/notes-store.js', 'lib/host-chrome.js'], HOST_ENV);
  const puts = [];
  const store = makeStoreStub([]);
  store.put = async (e) => {
    if (e.contentOmitted && e.content === '') { puts.push(e); return; }
    const err = new Error('笔记内容过大：1 字节（单条上限 5 MB）');
    err.code = 'NOTES_TOO_LARGE';
    throw err;
  };
  full.NOTES_STORE = store;
  const host = full.CHROME_HOST.makeHost({ saveNote: () => {} });
  const out = await host.tools.find((t) => t.name === 'save_note').run({ filename: 'big.md', content: '正文' });
  ok('[7] 超限降级为元信息', out.split('\n')[0].indexOf('（已存元信息：正文 6 超过 5 MB）') >= 0, out.split('\n')[0]);
  ok('[7] 元信息条目 contentOmitted', puts.length === 1 && puts[0].contentOmitted === true && puts[0].content === '');
}
{
  // 旧宿主（两个笔记库都没加载）：save_note 输出与旧版逐字节一致（I3），且没有 note_*
  const lean = await loadSandbox(['lib/douyin.js', 'lib/host-chrome.js'], HOST_ENV);
  let saves = 0;
  const host = lean.CHROME_HOST.makeHost({ saveNote: () => { saves++; } });
  const out = await host.tools.find((t) => t.name === 'save_note').run({ filename: 'c.md', content: 'hi' });
  eq('[7] 库缺失时输出与旧版逐字节一致', out, '已保存笔记：c.md');
  eq('[7] 库缺失仍下载', saves, 1);
  eq('[7] 库缺失工具数 32（含 douyin、backend_jobs 与 douyin_batch / douyin_ocr 与 6 页面取数 + tab_record，无 note_*）', host.tools.length, 32);
}
{
  // 只加载了一半（有 notes.js、缺 notes-store.js）：明确告知「笔记库未加载」
  const half = await loadSandbox(['lib/douyin.js', 'lib/notes.js', 'lib/host-chrome.js'], HOST_ENV);
  const host = half.CHROME_HOST.makeHost({ saveNote: () => {} });
  const out = await host.tools.find((t) => t.name === 'save_note').run({ filename: 'd.md', content: 'hi' });
  ok('[7] 半加载 → 未入库：笔记库未加载', out.split('\n')[0].indexOf('（未入库：笔记库未加载）') >= 0, out.split('\n')[0]);
}
{
  // note_list / note_get / note_delete
  const full = await loadSandbox(['lib/douyin.js', 'lib/notes.js', 'lib/notes-store.js', 'lib/host-chrome.js'], HOST_ENV);
  const rows = [
    { id: 'n1', title: '番茄学习法', author: '张三', createdAt: 1700000000000, bytes: 2048, size: 1000, tags: ['学习'], folder: '视频笔记/抖音/2026-12-14', content: 'x'.repeat(17000) },
    { id: 'n2', title: 'DeepSeek 笔记', author: '李四', createdAt: 1600000000000, bytes: 300, size: 300, tags: [], folder: '视频笔记/通用/2026-12-13', content: '短正文' },
  ];
  const store = makeStoreStub(rows);
  full.NOTES_STORE = store;
  const host = full.CHROME_HOST.makeHost({ saveNote: () => {} });
  const tool = (n) => host.tools.find((t) => t.name === n);

  const listed = await tool('note_list').run({});
  ok('[7] note_list 标题', listed.indexOf('番茄学习法') >= 0);
  ok('[7] note_list 作者', listed.indexOf('张三') >= 0);
  ok('[7] note_list 可复制 id', listed.indexOf('[n1]') >= 0);
  ok('[7] note_list 大小', listed.indexOf('大小：2.0 KB') >= 0);
  ok('[7] note_list 显示目录', listed.indexOf('目录：视频笔记/抖音/2026-12-14') >= 0);
  ok('[7] note_list 显示标签', listed.indexOf('标签：学习') >= 0);
  ok('[7] note_list newest 排序', listed.indexOf('[n1]') < listed.indexOf('[n2]'));
  const byFolder = await tool('note_list').run({ query: '通用/2026-12-13' });
  ok('[7] note_list 可按目录搜索', byFolder.indexOf('[n2]') >= 0 && byFolder.indexOf('[n1]') < 0);
  const limited = await tool('note_list').run({ limit: 1 });
  ok('[7] note_list limit 生效', limited.indexOf('[n1]') >= 0 && limited.indexOf('[n2]') < 0 && limited.indexOf('还有 1 条') >= 0);
  const searched = await tool('note_list').run({ query: '李四' });
  ok('[7] note_list query 搜索', searched.indexOf('[n2]') >= 0 && searched.indexOf('[n1]') < 0);
  const noHit = await tool('note_list').run({ query: 'zzz' });
  ok('[7] note_list 无命中中文', noHit.indexOf('没有匹配「zzz」') >= 0, noHit);

  const got = await tool('note_get').run({ id: 'n1' });
  ok('[7] note_get 头 + 续读提示', got.indexOf('共 17000 字') >= 0 && got.indexOf('本段 0–8000') >= 0 && got.indexOf('继续传 offset=8000') >= 0);
  ok('[7] note_get 头含目录', got.indexOf('目录：视频笔记/抖音/2026-12-14') >= 0);
  ok('[7] note_get 每段 ≤8000 字', got.indexOf('x'.repeat(8000)) >= 0 && got.indexOf('x'.repeat(8001)) < 0);
  const got2 = await tool('note_get').run({ id: 'n1', offset: 8000 });
  ok('[7] note_get offset 分段', got2.indexOf('本段 8000–16000') >= 0);
  const gotEnd = await tool('note_get').run({ id: 'n1', offset: 16000 });
  ok('[7] note_get 末尾提示', gotEnd.indexOf('已到末尾') >= 0 && gotEnd.indexOf('x'.repeat(1000)) >= 0);
  let miss = '';
  try { await tool('note_get').run({ id: 'nope' }); } catch (e) { miss = e.message; }
  ok('[7] note_get 不存在 → 中文报错', /没有 id/.test(miss), miss);

  const del = await tool('note_delete').run({ id: 'n2' });
  ok('[7] note_delete 固定文案', del.indexOf('文件仍在下载目录，需要手动删除') >= 0, del);
  eq('[7] note_delete 调 remove', store.removed, ['n2']);
  let delMiss = '';
  try { await tool('note_delete').run({ id: 'nope' }); } catch (e) { delMiss = e.message; }
  ok('[7] note_delete 不存在 → 中文报错', /没有 id/.test(delMiss));
}

// ═════════════ [8] 侧栏接线静态守卫（分组 / 多选 / 批量下载）═════════════
console.log('\n[8] 侧栏接线（分组 / 多选 / 批量下载按钮 / 关闭清空选择）');
{
  const html = await readFile('sidepanel.html', 'utf8');
  const js = await readFile('sidepanel.js', 'utf8');
  ok('笔记库工具栏控件齐全',
    ['id="noteSelectAll"', 'id="noteSelCount"', 'id="noteDownloadSelected"', 'id="noteClearSel"']
      .every((s) => html.indexOf(s) >= 0));
  ok('列表按目录分组（调用 groupNotes）', js.indexOf('api.groupNotes(rows)') >= 0);
  ok('批量下载函数与按钮接线齐全',
    js.indexOf('async function downloadSelectedNotes') >= 0 && js.indexOf("$('#noteDownloadSelected').onclick") >= 0);
  ok('批量下载跳过正文未入库 / 为空', js.indexOf('entry.contentOmitted || !entry.content') >= 0);
  ok('关闭笔记库时清空多选', js.indexOf("$('#notes').addEventListener('close'") >= 0 && js.indexOf('noteSelected.clear()') >= 0);
  ok('笔记列表不拼 innerHTML（XSS 守卫）', js.indexOf('noteList.innerHTML') < 0);
  ok('系统提示词要求每次保存给 tags', js.indexOf('每次保存笔记都必须给 tags') >= 0);
  let skillsOk = true;
  for (const f of ['skills/douyin-to-markdown.md', 'skills/bilibili-to-markdown.md', 'skills/youtube-to-markdown.md']) {
    const md = await readFile(f, 'utf8');
    if (md.indexOf('每次保存都必须传 `tags`') < 0) skillsOk = false;
  }
  ok('三份平台 skill 都要求保存时带 tags', skillsOk);
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail) process.exit(1);

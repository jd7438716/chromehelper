// dev/test-debug-log.mjs — lib/debug-log.js 的纯 Node 测试（vm，无 chrome）
// 用法: node dev/test-debug-log.mjs
//
// 盯的是：环形上限 / 脱敏（token·authorization·URL query）/ 时间线偏移 / clear / stats /
//        restore 失败静默 / log() 永不 throw / 持久化条数与体积上限。
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));

const code = await readFile('lib/debug-log.js', 'utf8');

function load(storage) {
  const sandbox = { console, URL, TextEncoder, setTimeout, clearTimeout, Date };
  if (storage) sandbox.chrome = { storage: { local: storage } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.DEBUGLOG;
}

function fakeStorage(initial) {
  const box = { data: initial === undefined ? {} : initial, sets: 0 };
  return {
    box,
    get: async (key) => {
      if (box.failGet) throw new Error('storage 读失败');
      if (typeof key === 'string') return key in box.data ? { [key]: box.data[key] } : {};
      return { ...box.data };
    },
    set: async (obj) => { box.sets++; Object.assign(box.data, obj); },
  };
}

/* ── [1] 环形缓冲 ─────────────────────────────────────────────────────────── */
console.log('\n[1] 环形缓冲：上限 1000 + 丢最旧');
{
  const D = load();
  for (let i = 0; i < 1200; i++) D.log({ kind: 'tool', text: 't' + i });
  const st = D.stats();
  eq('内存条数封顶 1000', st.mem, 1000);
  eq('丢弃计数 200', st.dropped, 200);
  const all = D.list({ limit: 1000 });
  eq('保留的是最新的 1000 条', [all[0].text, all[all.length - 1].text], ['t200', 't1199']);
  eq('默认 limit 50', D.list().length, 50);
  eq('limit 超上限被夹到 1000', D.list({ limit: 99999 }).length, 1000);
}

/* ── [2] 脱敏 ─────────────────────────────────────────────────────────────── */
console.log('\n[2] 脱敏：token / authorization / cookie / URL query');
{
  const D = load();
  const r = D.redact({
    authorization: 'Bearer sk-real-key-123456',
    token: 'tok-abc',
    Cookie: 'sid=xyz',
    'set-cookie': 'a=b',
    nested: { apiKey: 'k-1', access_token: 'at-1', safe: 'keep-me' },
    arr: ['https://www.douyin.com/video/123?token=secret&a=1'],
  });
  eq('authorization → ***', r.authorization, '***');
  eq('token → ***', r.token, '***');
  eq('cookie（大小写不敏感）→ ***', r.Cookie, '***');
  eq('set-cookie → ***', r['set-cookie'], '***');
  eq('嵌套 apiKey / access_token → ***', [r.nested.apiKey, r.nested.access_token], ['***', '***']);
  eq('普通字段不动', r.nested.safe, 'keep-me');
  eq('数组里的 URL 只留 origin+pathname', r.arr, ['https://www.douyin.com/video/123']);

  ok('文本里 Bearer 凭据被抹掉', D.redact('请求头 authorization: Bearer sk-live-abcdef123456 结束了').indexOf('sk-live-abcdef123456') < 0);
  ok('文本里 key=value 的值被抹掉', D.redact('token=abc123&x=1').indexOf('abc123') < 0, D.redact('token=abc123&x=1'));
  ok('文本里 URL query 整体丢弃', D.redact('POST https://api.example.com/v1/jobs?sign=deadbeef&sig=beef → 200').indexOf('deadbeef') < 0);
  eq('脱敏后的 URL 保留 origin+pathname',
    D.redact('https://api.example.com/v1/jobs?sign=deadbeef'), 'https://api.example.com/v1/jobs');
  eq('非 URL 文本原样保留', D.redact('POST /v1/transcribe → 202'), 'POST /v1/transcribe → 202');
}

/* ── [3] 时间线偏移 ───────────────────────────────────────────────────────── */
console.log('\n[3] timeline：升序 + 相对首条偏移');
{
  const D = load();
  D.log({ kind: 'tool', text: 'a', ts: 1000 });
  D.log({ kind: 'http', text: 'b', ts: 1500 });
  D.log({ kind: 'page', level: 'warn', text: 'c', ts: 2234 });
  const tl = D.timeline({ limit: 100 });
  eq('条数 3', tl.length, 3);
  eq('第一行 +0ms', tl[0].offsetMs, 0);
  eq('第二行 +500ms', tl[1].offsetMs, 500);
  eq('第三行 +1234ms', tl[2].offsetMs, 1234);
  eq('保持时间升序', tl.map((x) => x.text), ['a', 'b', 'c']);
  eq('limit 只取最近 N 条（基点是这 N 条的首条）', D.timeline({ limit: 1 })[0].offsetMs, 0);
}

/* ── [4] 过滤 / clear / stats ─────────────────────────────────────────────── */
console.log('\n[4] list 过滤 / clear / stats');
{
  const D = load();
  D.log({ kind: 'tool', level: 'info', text: 'x', ts: 10 });
  D.log({ kind: 'http', level: 'error', text: 'y', ts: 20 });
  D.log({ kind: 'http', level: 'info', text: 'z', ts: 30 });
  eq('按 kind 过滤', D.list({ kind: 'http' }).map((e) => e.text), ['y', 'z']);
  eq('按 level 过滤', D.list({ level: 'error' }).map((e) => e.text), ['y']);
  eq('按 sinceTs 过滤', D.list({ sinceTs: 20 }).map((e) => e.text), ['y', 'z']);
  const st = D.stats();
  eq('stats.oldest / newest', [st.oldest, st.newest], [10, 30]);
  D.clear();
  const st2 = D.stats();
  eq('clear 后内存为空', [st2.mem, st2.oldest, st2.newest], [0, null, null]);
}

/* ── [5] log() 永不 throw ─────────────────────────────────────────────────── */
console.log('\n[5] log() 永不 throw（undefined / 循环引用 / 怪类型）');
{
  const D = load();
  let threw = false;
  try {
    D.log(undefined);
    D.log(null);
    D.log({});
    D.log({ kind: '不认识的kind', level: '不认识的level', text: 123 });
    const a = { name: 'a' };
    a.self = a;
    D.log({ kind: 'note', text: '循环', meta: a });
    D.log({ text: 12n });
  } catch (e) { threw = true; }
  ok('全部调用都不抛', !threw);
  const cyc = D.list({ kind: 'note' }).find((x) => x.text === '循环');
  ok('循环引用被标记而不是崩', !!cyc && JSON.stringify(cyc.meta).includes('循环引用'), JSON.stringify(cyc && cyc.meta));
  eq('未知 kind 落到 note', D.list({ kind: 'note' }).length >= 1, true);
  eq('未知 level 落到 info', D.list().find((x) => x.text === '123').level, 'info');
}

/* ── [6] 持久化：条数 / 体积 / 恢复 ──────────────────────────────────────── */
console.log('\n[6] 持久化：最近 300 条 / ≤200KB / restore');
{
  const store = fakeStorage();
  const D = load(store);
  D.attachPersistence({ storage: store, debounceMs: 0 });
  for (let i = 0; i < 350; i++) D.log({ kind: 'mark', text: 'm' + i });
  D.flush();
  const saved = store.box.data.dshDebugLog;
  eq('只持久化最近 300 条', saved.length, 300);
  eq('存的是最新的那批', [saved[0].text, saved[saved.length - 1].text], ['m50', 'm349']);
  ok('总体积 ≤200KB', JSON.stringify(saved).length * 2 <= 200 * 1024, String(JSON.stringify(saved).length * 2));
  eq('stats.persisted 同步', D.stats().persisted, 300);

  // 另一实例（模拟侧栏重开）读回
  const D2 = load(store);
  D2.attachPersistence({ storage: store, debounceMs: 0 });
  const n = await D2.restore();
  eq('restore 读回 300 条', n, 300);
  eq('restore 后内存里是最新一条', D2.list({ limit: 1 })[0].text, 'm349');

  // clear 会把持久化那份也清掉
  D2.clear();
  eq('clear 后 storage 里的记录为空', store.box.data.dshDebugLog.length, 0);
}

/* ── [7] 持久化体积硬上限：超长文本也压到 200KB 内 ───────────────────────── */
console.log('\n[7] 体积上限：超长文本也压到 200KB');
{
  const store = fakeStorage();
  const D = load(store);
  D.attachPersistence({ storage: store, debounceMs: 0 });
  for (let i = 0; i < 300; i++) D.log({ kind: 'page', text: 'x'.repeat(1800) + i });
  D.flush();
  const saved = store.box.data.dshDebugLog;
  ok('条数被体积裁剪（<300）', saved.length > 0 && saved.length < 300, String(saved.length));
  ok('裁剪后仍在 200KB 内', Buffer.byteLength(JSON.stringify(saved), 'utf8') <= 200 * 1024, String(Buffer.byteLength(JSON.stringify(saved), 'utf8')));
}

/* ── [8] restore 失败静默 / 无 chrome 退化纯内存 ─────────────────────────── */
console.log('\n[8] restore 失败静默 / 无 chrome 退化纯内存');
{
  const store = fakeStorage({ dshDebugLog: [{ ts: 1, kind: 'tool', level: 'info', text: '旧' }] });
  store.box.failGet = true;
  const D = load(store);
  D.attachPersistence({ storage: store, debounceMs: 0 });
  let threw = false;
  let n = -1;
  try { n = await D.restore(); } catch (e) { threw = true; }
  ok('restore 读失败不抛异常', !threw);
  eq('restore 读失败返回 0', n, 0);

  const D2 = load();
  ok('无 chrome → attachPersistence 返回 false（纯内存）', D2.attachPersistence({}) === false);
  D2.log({ kind: 'note', text: '纯内存也能记' });
  eq('纯内存照常可查', D2.list().length, 1);
  eq('纯内存 stats.persisted 恒 0', D2.stats().persisted, 0);

  // 坏数据：不是数组 → 静默 0
  const bad = fakeStorage({ dshDebugLog: 'not-an-array' });
  const D3 = load(bad);
  D3.attachPersistence({ storage: bad });
  eq('坏持久化数据不崩，返回 0', await D3.restore(), 0);
}

/* ── [9] 默认防抖 1.5s（未到点不写）────────────────────────────────────── */
console.log('\n[9] 持久化默认 1.5s 防抖');
{
  const store = fakeStorage();
  const D = load(store);
  D.attachPersistence({ storage: store });
  D.log({ kind: 'tool', text: 'debounce' });
  eq('刚 log 完还没落盘', store.box.sets, 0);
  await new Promise((r) => setTimeout(r, 1600));
  ok('1.5s 后自动落盘一次', store.box.sets === 1, String(store.box.sets));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

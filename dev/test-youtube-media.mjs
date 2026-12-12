// dev/test-youtube-media.mjs — 页面内分块取流（lib/page-fns.js#fetchMediaChunk）行为单测
// 用法: node dev/test-youtube-media.mjs
//
// 为什么单独一个文件：fetchMediaChunk 跑在 YouTube 页面主世界（CORS + Range + btoa），
// 它的**安全边界**（白名单）和**序列化边界**（只回 base64 字符串）都不依赖 YouTube 行为，
// 可以离线用假 fetch + vm 沙箱锁死；真链路（真 googlevideo、真 CORS）见 lite/…/test.log 的真机证据。
// 不联网、不依赖真实站点；沙箱只给浏览器内置对象（对齐 scripting.executeScript 的真实环境）。
// std: STD-001 | Chrome MV3 scripting.executeScript | 注入函数自包含、失败 return {__err} 不 throw
// std: STD-160 | OWASP ASVS 4.0.3 V5 | 直链白名单在读之前判（https + googlevideo.com / youtube.com 及子域）
// std: STD-164 | WHATWG Fetch | Range 头按 RFC 9110 `bytes=<start>-<end>`；只看 200/206/416
// std: STD-014 | 项目测试口径（测试即契约）| vm.createContext 载入 classic script + eq/ok + 失败即非 0 退出
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const code = await readFile('lib/page-fns.js', 'utf8');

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

/** 构造沙箱：只给浏览器内置（URL / btoa / fetch）。fetch 由用例注入并记录调用。 */
function load({ fetch = null } = {}) {
  const calls = [];
  const s = {
    console, URL, btoa,
    fetch: async (u, i) => { calls.push({ u: String(u), i: i || {} }); return fetch(u, i || {}); },
  };
  s.globalThis = s;
  vm.createContext(s);
  vm.runInContext(code, s);
  return { s, calls, chunk: s.PAGE.fetchMediaChunk };
}

/** 假响应：headers 只实现 get()（页面里 Headers 的行为子集） */
const res = ({ status = 206, headers = {}, bytes = null, readThrows = null }) => ({
  status,
  headers: { get: (k) => { const v = headers[String(k).toLowerCase()]; return v === undefined ? null : v; } },
  arrayBuffer: async () => {
    if (readThrows) throw new Error(readThrows);
    if (bytes == null) return new ArrayBuffer(0);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  },
});

const A40 = 'https://rr1---sn-xxx.googlevideo.com/videoplayback?itag=140&n=abc';
const pattern = (n) => { const u = new Uint8Array(n); for (let i = 0; i < n; i++) u[i] = (i * 7 + 3) & 0xff; return u; };

console.log('\n[1] 白名单：只放 https + googlevideo.com / youtube.com（含子域）');
{
  // 正常：googlevideo 子域 → 放行并发出请求
  {
    const env = load({ fetch: async () => res({ bytes: pattern(16) }) });
    const r = await env.chunk(A40, 0, 15);
    eq('googlevideo 子域放行（status 原样回传）', r.status, 206);
    eq('发出 1 次请求', env.calls.length, 1);
  }
  // 各条边界的判定（全部只判 __err，不真的发请求）
  const blocked = [
    ['evil.com', 'https://evil.com/videoplayback?itag=140'],
    ['http://（非 https）', 'http://rr1---sn-xxx.googlevideo.com/videoplayback'],
    ['blob: URL', 'blob:https://www.youtube.com/1234'],
    ['data: URL', 'data:audio/mp4;base64,AAAA'],
    ['后缀伪装 evilgooglevideo.com', 'https://evilgooglevideo.com/videoplayback'],
    ['googlevideo.com.evil.com', 'https://googlevideo.com.evil.com/videoplayback'],
    ['空字符串', ''],
    ['null', null],
    ['不是 URL', 'not a url'],
  ];
  for (const [name, u] of blocked) {
    const env = load({ fetch: async () => res({ bytes: pattern(4) }) });
    const r = await env.chunk(u, 0, 3);
    eq('拒绝：' + name, r.__err, 'blocked-domain');
    eq('拒绝：' + name + ' → 零请求（先判后发）', env.calls.length, 0);
  }
  // 允许的其它主机
  for (const [name, u] of [
    ['www.youtube.com', 'https://www.youtube.com/api/timedtext?v=x'],
    ['m.youtube.com', 'https://m.youtube.com/watch?v=x'],
    ['googlevideo.com 裸域', 'https://googlevideo.com/x'],
    ['大写主机名', 'https://RR1---SN-XXX.GOOGLEVIDEO.COM/x'],
  ]) {
    const env = load({ fetch: async () => res({ status: 403 }) });
    const r = await env.chunk(u, 0, 3);
    ok('放行：' + name, !r.__err, JSON.stringify(r));
  }
}

console.log('\n[2] Range 头：bytes=<start>-<end>，单块 ≤1MiB，credentials:omit');
{
  const env = load({ fetch: async () => res({ bytes: pattern(1048576) }) });
  await env.chunk(A40, 0, 1048575);
  eq('Range 精确 = bytes=0-1048575', env.calls[0].i.headers.Range, 'bytes=0-1048575');
  eq('credentials=omit', env.calls[0].i.credentials, 'omit');
  eq('GET（不带 method，默认 GET）', env.calls[0].i.method, undefined);
  eq('没有 body', env.calls[0].i.body, undefined);

  const env2 = load({ fetch: async () => res({ bytes: pattern(8) }) });
  await env2.chunk(A40, 2097152, 3145727);
  eq('第二块 Range 起点正确', env2.calls[0].i.headers.Range, 'bytes=2097152-3145727');

  const env3 = load({ fetch: async () => res({ bytes: pattern(8) }) });
  await env3.chunk(A40, 0, 10 * 1024 * 1024);
  eq('end 超界时夹到 1MiB（单块上限）', env3.calls[0].i.headers.Range, 'bytes=0-1048575');

  const env4 = load({ fetch: async () => res({ bytes: pattern(8) }) });
  await env4.chunk(A40, -5, -1);
  eq('非法 start/end → 退化成 bytes=0-1048575', env4.calls[0].i.headers.Range, 'bytes=0-1048575');
}

console.log('\n[3] 返回值：base64 可解、字节数与声明一致');
{
  const want = pattern(3000);
  const env = load({
    fetch: async () => res({
      bytes: want,
      headers: { 'content-type': 'audio/mp4', 'content-range': 'bytes 0-2999/3000' },
    }),
  });
  const r = await env.chunk(A40, 0, 2999);
  eq('status=206', r.status, 206);
  eq('bytes = 实际字节数', r.bytes, 3000);
  ok('base64 是字符串且非空', typeof r.base64 === 'string' && r.base64.length > 0, String(r.base64.length));
  const back = new Uint8Array(Buffer.from(r.base64, 'base64'));
  eq('base64 解出来的长度一致', back.length, 3000);
  ok('base64 解出来的内容一致（首/中/尾各取 3 字节）',
    JSON.stringify(Array.from(back.slice(0, 3))) === JSON.stringify(Array.from(want.slice(0, 3)))
    && JSON.stringify(Array.from(back.slice(1500, 1503))) === JSON.stringify(Array.from(want.slice(1500, 1503)))
    && JSON.stringify(Array.from(back.slice(2997))) === JSON.stringify(Array.from(want.slice(2997))));
  eq('contentType 原样回传', r.contentType, 'audio/mp4');
  eq('contentRange 原样回传', r.contentRange, 'bytes 0-2999/3000');
  ok('返回值里不含 URL / query（CWE-532）', JSON.stringify(r).indexOf('googlevideo') < 0, JSON.stringify(r).slice(0, 80));
}

console.log('\n[4] 非 200/206：原样返回，不 throw（语义由宿主判）');
{
  for (const st of [403, 404, 410, 500, 416]) {
    const env = load({ fetch: async () => res({ status: st, headers: { 'content-type': 'text/plain' } }) });
    const r = await env.chunk(A40, 0, 1023);
    eq('状态 ' + st + ' 原样回传', [r.status, r.bytes, r.base64], [st, 0, '']);
    ok('状态 ' + st + ' 不抛异常（返回对象）', r && typeof r === 'object');
  }
  // 服务器忽略 Range 回 200 + 整段：照样把字节回传（end 由宿主判）
  const env = load({ fetch: async () => res({ status: 200, bytes: pattern(500) }) });
  const r = await env.chunk(A40, 0, 1023);
  eq('200 也回传字节', [r.status, r.bytes], [200, 500]);
}

console.log('\n[5] 失败路径：fetch 抛 / 读 body 抛 → {__err}，不污染宿主');
{
  const env = load({ fetch: async () => { throw new TypeError('Failed to fetch'); } });
  const r = await env.chunk(A40, 0, 1023);
  eq('fetch 抛 → __err=fetch-failed', r.__err, 'fetch-failed');
  eq('错误里只带异常名（不带直链）', r.error, 'TypeError');
  ok('错误对象不含 URL', JSON.stringify(r).indexOf('googlevideo') < 0, JSON.stringify(r));

  const env2 = load({ fetch: async () => res({ bytes: pattern(8), readThrows: 'boom' }) });
  const r2 = await env2.chunk(A40, 0, 1023);
  eq('读 body 抛 → 带状态 + __err=body-read-failed', [r2.status, r2.__err], [206, 'body-read-failed']);
  ok('读 body 抛 → 不返回半截 base64', r2.base64 === undefined, JSON.stringify(r2));
}

console.log('\n[6] 自包含：注入到「只有浏览器内置」的空上下文也能跑（无外层引用）');
{
  const env = load({ fetch: async () => res({ bytes: pattern(32) }) });
  eq('函数名固定为 fetchMediaChunk（宿主按名字调）', env.chunk.name, 'fetchMediaChunk');
  eq('已挂到 globalThis.PAGE', typeof env.s.PAGE.fetchMediaChunk, 'function');
  const r = await env.chunk(A40, 0, 1023);
  eq('空上下文仍能取数', r.status, 206);
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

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

/* ── [7] 播放器客户端矩阵（youtubeMedia / youtubePlayer）──────────────────────
 * 客户端参数**一律照抄 yt-dlp 源码**，不凭记忆（路径:行号写在此处，改动必须同步）：
 *   visionos   = VISIONOS 1.02 / RealityDevice17,1 / visionOS 26.5.23O471   ← _base.py:313-329
 *   tv_samsung = TVHTML5 5.20260707 / Samsung UKS9800 / Tizen 2.4.0         ← _base.py:384-397
 *   默认客户端集合 = ('tv_samsung', 'visionos')                              ← _video.py:144
 * 真机实测（2026-12-12 / 登录态 Chrome / kHInWxjK2Pc）：
 *   visionos 27 formats / 5 audio（itag 139/140/249/250/251），itag139 整段 206；
 *   tv_samsung UNPLAYABLE「The page needs to be reloaded.」/ 0 条；
 *   ANDROID(20.10.38) 26 条但直链 403；IOS(20.10.38) 16 条 / 2 audio。
 * 这里锁死四件产品契约：顺序（visionos 首位）、字段与源码一致、失败自动跳下一个、全失败时的归因字段。
 * std: STD-014 | 项目测试口径（测试即契约）| 假 fetch 只回 player JSON，不联网
 */
console.log('\n[7] 客户端矩阵：顺序 / 源码字段 / 跳下一个 / 全失败归因');
{
  const VID = 'kHInWxjK2Pc';
  const AUDIO_URL = 'https://rr1---sn-xxx.googlevideo.com/videoplayback?itag=139&n=abc';
  const okJson = (videoId) => ({
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: videoId || VID, title: 'T', channelId: 'UC1', lengthSeconds: '613' },
    streamingData: {
      expiresInSeconds: '21540',
      adaptiveFormats: [
        { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', url: AUDIO_URL, bitrate: 50566, contentLength: '3738073' },
        { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', url: 'https://rr1---sn-xxx.googlevideo.com/videoplayback?itag=137', width: 1920, height: 1080 },
      ],
    },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', kind: 'asr', baseUrl: 'https://www.youtube.com/api/timedtext?v=x&lang=en' }] } },
  });
  const errJson = { playabilityStatus: { status: 'ERROR', reason: 'YouTube is no longer supported in this application or device' } };
  const loginJson = { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: "Sign in to confirm you’re not a bot" } };

  // 期望的客户端上下文（键序与 page-fns 里构造顺序一致：clientName/clientVersion → 透传字段 → visitorData）
  const VISIONOS_CLIENT = {
    clientName: 'VISIONOS', clientVersion: '1.02',
    deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    visitorData: 'VISITOR-123',
  };
  const TVSAMSUNG_CLIENT = {
    clientName: 'TVHTML5', clientVersion: '5.20260707',
    deviceMake: 'Samsung', deviceModel: 'UKS9800', osName: 'Tizen', osVersion: '2.4.0',
    userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1',
    visitorData: 'VISITOR-123',
  };

  /** 页面沙箱：document + ytcfg（INNERTUBE_CONTEXT 带 visitorData）+ 可选页面数据 */
  function loadPage({ byName, visitorData = 'VISITOR-123', page = null }) {
    const calls = [];
    const s = {
      console, URL, btoa,
      document: { documentElement: { innerHTML: '{"INNERTUBE_API_KEY":"KEY-HTML"}' } },
      ytcfg: {
        get: (k) => (k === 'INNERTUBE_API_KEY' ? 'KEY-1'
          : k === 'INNERTUBE_CONTEXT' ? (visitorData ? { client: { visitorData: visitorData } } : {})
            : ''),
      },
      fetch: async (u, i) => {
        const init = i || {};
        calls.push({ u: String(u), i: init });
        const name = JSON.parse(init.body).context.client.clientName;
        const v = byName[name];
        return { ok: true, status: 200, json: async () => (v === undefined ? okJson() : v) };
      },
      window: {},
    };
    if (page) s.window.ytInitialPlayerResponse = page;
    s.globalThis = s;
    vm.createContext(s);
    vm.runInContext(code, s);
    return { s, calls, media: s.PAGE.youtubeMedia, player: s.PAGE.youtubePlayer };
  }
  const clients = (calls) => calls.map((c) => JSON.parse(c.i.body).context.client.clientName);
  const bodyOf = (call) => JSON.parse(call.i.body);

  // 7.1 第一个可用就停：矩阵首位是 visionos（唯一能整段读的客户端），只发 1 次请求
  {
    const env = loadPage({ byName: {} });
    const r = await env.media(VID);
    eq('矩阵首位 = VISIONOS（visionos）', clients(env.calls), ['VISIONOS']);
    eq('visionos 客户端字段与 yt-dlp 源码一致（_base.py:313-329）', bodyOf(env.calls[0]).context.client, VISIONOS_CLIENT);
    eq('客户端不再带 thirdParty（那是 embedded 客户端的字段）', bodyOf(env.calls[0]).context.thirdParty, undefined);
    eq('首个可用即采用：source 归因到客户端', r.source, 'innertube:VISIONOS');
    eq('client / clientVersion 同口径', [r.client, r.clientVersion], ['VISIONOS', '1.02']);
    eq('拿到 2 条 formats / 其中 1 条纯音频', [r.formats.length, r.formats.filter((f) => /^audio\//.test(f.mimeType)).length], [2, 1]);
    eq('expiresInSeconds 透出', r.expiresInSeconds, '21540');
    ok('visitorData 必须随请求发出（不带就 LOGIN_REQUIRED）',
      bodyOf(env.calls[0]).context.client.visitorData === 'VISITOR-123',
      JSON.stringify(bodyOf(env.calls[0]).context.client));
    eq('tried 记下 client@ver 与 visitorData 是否带上', [r.tried[0].client, r.tried[0].clientVersion, r.tried[0].visitorData], ['VISIONOS', '1.02', 'yes']);
  }

  // 7.2 visionos = ERROR → 自动跳 tv_samsung（TVHTML5，字段照源码），采用它的音频直链
  {
    const env = loadPage({ byName: { VISIONOS: errJson } });
    const r = await env.media(VID);
    eq('ERROR 自动跳下一个：请求顺序', clients(env.calls), ['VISIONOS', 'TVHTML5']);
    eq('tv_samsung 客户端字段与 yt-dlp 源码一致（_base.py:384-397）', bodyOf(env.calls[1]).context.client, TVSAMSUNG_CLIENT);
    eq('采用 tv_samsung', r.source, 'innertube:TVHTML5');
    eq('tried 记录两个客户端及各自 playability', r.tried.map((t) => [t.client, t.playability]),
      [['VISIONOS', 'ERROR'], ['TVHTML5', 'OK']]);
    eq('tried 记录音频条数', r.tried[1].audio, 1);
  }

  // 7.2b UNPLAYABLE（真机 tv_samsung 的真实形态）同样算「不可用」→ 继续往下跳
  {
    const unplayableJson = { playabilityStatus: { status: 'UNPLAYABLE', reason: 'The page needs to be reloaded.' } };
    const env = loadPage({ byName: { VISIONOS: unplayableJson, TVHTML5: unplayableJson } });
    const r = await env.media(VID);
    eq('UNPLAYABLE 也自动跳下一个（tv_samsung 真机 reason）', clients(env.calls), ['VISIONOS', 'TVHTML5', 'ANDROID']);
    eq('UNPLAYABLE 的归因原样记录', r.tried.slice(0, 2).map((t) => [t.client, t.playability, t.audio]),
      [['VISIONOS', 'UNPLAYABLE', 0], ['TVHTML5', 'UNPLAYABLE', 0]]);
    eq('最终采用 ANDROID', r.source, 'innertube:ANDROID');
  }

  // 7.3 visionos / tv_samsung 都 LOGIN_REQUIRED → 再跳 ANDROID（顺序不能乱）
  {
    const env = loadPage({ byName: { VISIONOS: loginJson, TVHTML5: loginJson } });
    const r = await env.media(VID);
    eq('LOGIN_REQUIRED 自动跳下一个：请求顺序', clients(env.calls), ['VISIONOS', 'TVHTML5', 'ANDROID']);
    eq('采用 ANDROID', r.source, 'innertube:ANDROID');
  }

  // 7.4 全客户端 OK 但都没有纯音频 → 不冒充「没音频」，交 host 按 playability 归因
  {
    const noAudio = (videoId) => {
      const j = okJson(videoId);
      j.streamingData.adaptiveFormats = j.streamingData.adaptiveFormats.filter((f) => /^video\//.test(f.mimeType));
      return j;
    };
    const env = loadPage({ byName: { VISIONOS: noAudio(), TVHTML5: noAudio(), ANDROID: noAudio(), IOS: noAudio() } });
    const r = await env.media(VID);
    eq('四个客户端都试过', clients(env.calls).length, 4);
    eq('全都没音频时仍返回 ok:true（结论交给宿主）', r.ok, true);
    eq('playability 原样透出', r.playability, 'OK');
    eq('只有视频轨时 formats 仍保留视频轨', r.formats.map((f) => f.itag), [137]);
  }

  // 7.5 全矩阵 LOGIN_REQUIRED → 归因是「要登录」，不能被某个客户端的 ERROR 盖掉
  {
    const env = loadPage({
      byName: { VISIONOS: errJson, TVHTML5: loginJson, ANDROID: loginJson, IOS: loginJson },
    });
    const r = await env.media(VID);
    eq('四个客户端都试过（含 ANDROID/IOS）', clients(env.calls), ['VISIONOS', 'TVHTML5', 'ANDROID', 'IOS']);
    eq('全失败文案的判据：playability=LOGIN_REQUIRED（不是 ERROR / 不是「没音频」）', r.playability, 'LOGIN_REQUIRED');
    eq('全失败时 formats 为空', r.formats, []);
    eq('全失败时 reason 原样回传', r.reason, 'Sign in to confirm you’re not a bot');
    ok('四个客户端都留下归因记录', r.tried.length === 4 && r.tried.every((t) => !!t.client), JSON.stringify(r.tried));
  }

  // 7.6 页面数据优先：页面这份带纯音频直链 → 零 innertube 请求
  {
    const page = {
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: VID, lengthSeconds: '613' },
      streamingData: { adaptiveFormats: [{ itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', url: AUDIO_URL }] },
    };
    const env = loadPage({ byName: {}, page });
    const r = await env.media(VID);
    eq('页面数据优先：source=page', r.source, 'page');
    eq('页面数据优先：零 innertube 请求', env.calls.length, 0);
  }

  // 7.7 显式客户端：只试那一个（向后兼容），且补齐该客户端的全部源码字段
  {
    const env = loadPage({ byName: {} });
    const r = await env.media(VID, 'IOS', '20.10.38');
    eq('显式客户端只发 1 次', clients(env.calls), ['IOS']);
    eq('显式 IOS 也带 deviceModel', bodyOf(env.calls[0]).context.client.deviceModel, 'iPhone16,2');
    eq('显式客户端 source 带归因', r.source, 'innertube:IOS');
  }
  {
    // tv_samsung 显式调用（真机抽检用的就是这条路径）：字段必须完整照源码
    const env = loadPage({ byName: {} });
    const r = await env.media(VID, 'TVHTML5', '5.20260707');
    eq('显式 tv_samsung 只发 1 次', clients(env.calls), ['TVHTML5']);
    eq('显式 tv_samsung 字段逐项等于源码', bodyOf(env.calls[0]).context.client, TVSAMSUNG_CLIENT);
    eq('显式 tv_samsung 归因', [r.client, r.clientVersion], ['TVHTML5', '5.20260707']);
  }

  // 7.8 youtubePlayer 同一套矩阵：无字幕视频也会把矩阵走完，最终仍可下「没字幕」结论
  {
    const noCaps = { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: VID, title: 'T', lengthSeconds: '613' } };
    const env = loadPage({
      byName: { VISIONOS: errJson, TVHTML5: noCaps, ANDROID: noCaps, IOS: noCaps },
    });
    const r = await env.player(VID);
    eq('player 矩阵顺序一致', clients(env.calls), ['VISIONOS', 'TVHTML5', 'ANDROID', 'IOS']);
    eq('无字幕时 ok:true / tracks=[]', [r.ok, r.tracks.length], [true, 0]);
    eq('player 兜底同样取「能播」那份', r.playability, 'OK');
    ok('player 也归因到客户端', typeof r.client === 'string' && r.client.length > 0, r.client);
  }
  {
    const env = loadPage({ byName: {} }); // 全客户端都有字幕 → 首个可用即采用
    const r = await env.player(VID);
    eq('有字幕时首个客户端即采用（不浪费请求）', clients(env.calls), ['VISIONOS']);
    eq('player 的 visionos 字段同样照源码', bodyOf(env.calls[0]).context.client, VISIONOS_CLIENT);
    eq('字幕轨被采用', [r.tracks.length, r.tracks[0].lang], [1, 'en']);
    eq('youtubePlayer 的 source 仍是 innertube（宿主按此分支）', r.source, 'innertube');
  }

  // 7.9 visitorData 取不到：不带这个字段，但必须留 visitorData=none 归因（不许静默）
  {
    const env = loadPage({ byName: {}, visitorData: '' });
    const r = await env.media(VID);
    eq('取不到 visitorData 时请求体里没有这个字段', bodyOf(env.calls[0]).context.client.visitorData, undefined);
    eq('取不到 visitorData 时 tried 标 none', r.tried[0].visitorData, 'none');
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

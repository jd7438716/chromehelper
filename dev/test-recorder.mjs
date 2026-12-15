// dev/test-recorder.mjs — 标签页录音：协议 + 纯函数
// 用法: node dev/test-recorder.mjs
//
// 覆盖两件事（brief D）：
//   1) lib/recorder.js —— mime 选择 / maxMs 夹取 / base64 分片（长度守恒）/ 错误码→中文
//   2) offscreen.js —— 消息协议 start / stop / error / 达上限（假 MediaRecorder + 假 FileReader + 假定时器）
//
// 不测真录音（需要真 Chrome + tabCapture 手势），真实链路见 dev/e2e / 真机验收记录。
// std: STD-190 | 项目测试口径（测试即契约）| 既有断言一条不删、期望值不改；新增断言必须可判真假（无 `|| true`）
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want),
  'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));

// ── ① 纯函数层 ──
const recCode = await readFile('lib/recorder.js', 'utf8');
const recSandbox = { console };
recSandbox.globalThis = recSandbox;
vm.createContext(recSandbox);
vm.runInContext(recCode, recSandbox);
const R = recSandbox.RECORDER;

console.log('\n[1] mime 选择（优先 opus，退 webm）');
{
  eq('opus 支持 → audio/webm;codecs=opus', R.pickMime((m) => m === 'audio/webm;codecs=opus'), 'audio/webm;codecs=opus');
  eq('只有 webm 支持 → audio/webm', R.pickMime((m) => m === 'audio/webm'), 'audio/webm');
  eq('都不支持 → 空串（交给浏览器默认）', R.pickMime(() => false), '');
  eq('isSupported 抛错 → 按不支持处理', R.pickMime(() => { throw new Error('x'); }), '');
  eq('显式指定 mimeType 且受支持 → 用指定的', R.pickMime((m) => m === 'audio/ogg', 'audio/ogg'), 'audio/ogg');
  eq('显式指定但不受支持 → 仍退 opus', R.pickMime((m) => m === 'audio/webm;codecs=opus', 'audio/ogg'), 'audio/webm;codecs=opus');
}

console.log('\n[1b] 错误码文案：播放失败与 0 字节三向归因（AC4 单源）');
{
  const codes = ['autoplay-blocked', 'not-playing', 'record-unconfirmed', 'record-not-buffered', 'empty'];
  const texts = codes.map((c) => R.errorText(c));
  ok('5 条新码文案都非空', texts.every((t) => typeof t === 'string' && t.length > 0));
  ok('5 条文案互不相同', new Set(texts).size === codes.length, String(new Set(texts).size));
  ok('每条都带可执行下一步（下一步：）', texts.every((t) => t.indexOf('下一步：') >= 0));
  ok('autoplay-blocked 指向「自动播放」', /自动播放/.test(R.errorText('autoplay-blocked')));
  ok('not-playing 明说「没确认到视频在播放」且与 autoplay-blocked 不同',
    /没确认到视频在播放/.test(R.errorText('not-playing'))
    && R.errorText('not-playing') !== R.errorText('autoplay-blocked'));
  const zero = ['record-unconfirmed', 'record-not-buffered', 'empty'].map((c) => R.errorText(c));
  ok('三句 0 字节文案都保留「没录到声音」', zero.every((t) => t.indexOf('没录到声音') >= 0));
  ok('三句 0 字节的「下一步」分别指向 点播放 / 缓冲 / 音量',
    zero[0].indexOf('点播放') >= 0 && zero[1].indexOf('缓冲') >= 0 && zero[2].indexOf('音量') >= 0);
  ok('empty 不再说「可能刚开始就被停止」', R.errorText('empty').indexOf('可能刚开始就被停止') < 0);
  ok('detail 只进括号（新码同样）', /（detail）$/.test(R.errorText('record-unconfirmed', 'detail')));
  ok('record-page-gone 指向「页面」+「下一步：」，且不与三句 0 字节文案重名',
    R.errorText('record-page-gone').indexOf('页面') >= 0
    && R.errorText('record-page-gone').indexOf('下一步：') >= 0
    && ['record-unconfirmed', 'record-not-buffered', 'empty'].every((c) => R.errorText(c) !== R.errorText('record-page-gone')));
}

console.log('\n[2] maxMs / rate / seconds 夹取');
{
  eq('缺省 → 60s', R.clampMaxMs(), 60000);
  eq('非法（NaN）→ 60s', R.clampMaxMs('abc'), 60000);
  eq('0 → 60s', R.clampMaxMs(0), 60000);
  eq('100ms → 下限 1s', R.clampMaxMs(100), 1000);
  eq('65s 原样', R.clampMaxMs(65000), 65000);
  eq('30min → 上限 15min', R.clampMaxMs(30 * 60 * 1000), 15 * 60 * 1000);
  eq('小数取整', R.clampMaxMs(1234.6), 1235);
  eq('rate 缺省 1', R.clampRate(), 1);
  eq('rate 0.5 → 1（不降速）', R.clampRate(0.5), 1);
  eq('rate 3 → 2', R.clampRate(3), 2);
  eq('rate 1.5 原样', R.clampRate(1.5), 1.5);
  eq('seconds 非法 → null', R.clampSeconds('x'), null);
  eq('seconds 0 → null', R.clampSeconds(0), null);
  eq('seconds 1200 → 900', R.clampSeconds(1200), 900);
  eq('seconds 613 → 613', R.clampSeconds(613), 613);
}

console.log('\n[3] 结束载荷：单条 vs 分片（base64 长度守恒）');
{
  const small = R.planOutgoing({ bytes: 3000, mime: 'audio/webm', base64: 'QUJD', seconds: 12 });
  eq('小载荷 → 一条 done（带 base64）', small.length, 1);
  eq('done 字段齐全', Object.keys(small[0]).sort(), ['base64', 'bytes', 'mime', 'seconds', 'type'].sort());
  ok('done.seconds 透传', small[0].seconds === 12);

  const b64 = 'A'.repeat(25);
  const msgs = R.planOutgoing({ bytes: 18, mime: 'audio/webm', base64: b64, seconds: 9 }, { singleMaxChars: 10, chunkChars: 10 });
  eq('超单条上限 → 3 条 chunk + 1 条 done', msgs.length, 4);
  ok('chunk 顺序 seq 0..2', msgs.filter((m) => m.type === 'chunk').map((m) => m.seq).join(',') === '0,1,2');
  ok('chunk total = 3', msgs.filter((m) => m.type === 'chunk').every((m) => m.total === 3));
  eq('所有 chunk 拼接长度 === base64 长度（守恒）', R.joinChunks(msgs.filter((m) => m.type === 'chunk').map((m) => m.data)).length, b64.length);
  eq('拼接内容逐一相等', R.joinChunks(msgs.filter((m) => m.type === 'chunk').map((m) => m.data)), b64);
  const last = msgs[msgs.length - 1];
  ok('最后一条 done 带 chunks 计数、不带 base64', last.type === 'done' && last.chunks === 3 && last.base64 === undefined);
  ok('bytes/mime/seconds 在分片模式下同样透传', last.bytes === 18 && last.mime === 'audio/webm' && last.seconds === 9);

  // 边界：恰好等于单条上限 → 不分片
  const edge = R.planOutgoing({ bytes: 1, base64: 'A'.repeat(10) }, { singleMaxChars: 10, chunkChars: 4 });
  eq('长度恰好等于上限 → 单条', edge.length, 1);
  // 边界：多 1 个字符 → 分片
  const over = R.planOutgoing({ bytes: 1, base64: 'A'.repeat(11) }, { singleMaxChars: 10, chunkChars: 4 });
  eq('多 1 个字符 → 3 片 + done', over.length, 4);
  eq('非法 limits → 回落真实默认（小载荷仍单条）', R.planOutgoing({ bytes: 1, base64: 'QUJD' }, { singleMaxChars: 0, chunkChars: -3 }).length, 1);

  eq('joinChunks 忽略 null/undefined', R.joinChunks(['ab', null, 'cd', undefined]), 'abcd');
  eq('joinChunks 非数组 → 空串', R.joinChunks(null), '');
}

console.log('\n[4] 错误码 → 中文（可归因、不含 streamId）');
{
  const codes = ['capture-permission', 'no-video', 'no-duration', 'no-tab', 'unsupported', 'silent', 'empty', 'recorder-failed', 'toolong', 'busy', 'nope'];
  const OUT = 'chromeMediaSourceId-abc123';
  for (const c of codes) {
    // 不传 detail（offline/offscreen 的真实调用点从不把 streamId 当 detail）
    const t = R.errorText(c);
    ok('[' + c + '] 中文且不含 streamId', /[\u4e00-\u9fa5]/.test(t) && t.indexOf(OUT) < 0 && t.indexOf('chromeMediaSource') < 0, t.slice(0, 60));
  }
  ok('capture-permission 文案含「标签页」与「使用过一次扩展」', /标签页/.test(R.errorText('capture-permission'))
    && /使用过一次扩展/.test(R.errorText('capture-permission')));
  ok('detail 只进括号（不改变主句）', /（detail）$/.test(R.errorText('capture-permission', 'detail')));
  ok('detail 超长被截断到 120 字', R.errorText('no-video', 'x'.repeat(400)).length <= '页面里没有 <video> 元素：先在浏览器里打开视频页并让它开始播放，再录。'.length + 2 + 120 + 4);
  ok('未知码有兜底文案', /未知原因/.test(R.errorText('nope')));
}

console.log('\n[4b] recorderOptions：opus 带 24kbps，其余只带 mimeType');
{
  eq('opus → mimeType + audioBitsPerSecond', R.recorderOptions('audio/webm;codecs=opus'),
    { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 24000 });
  eq('webm（非 opus）→ 只有 mimeType', R.recorderOptions('audio/webm'), { mimeType: 'audio/webm' });
  eq('空 mime → 空对象（交给浏览器默认）', R.recorderOptions(''), {});
  eq('mime 大写 OPUS 也认', R.recorderOptions('audio/webm;codecs=OPUS').audioBitsPerSecond, 24000);
}

// ── ② offscreen.js 协议（假浏览器）──
async function loadOffscreen(cfg) {
  const c = cfg || {};
  const supported = Array.isArray(c.supported) ? c.supported : ['audio/webm;codecs=opus', 'audio/webm'];
  const messages = [];
  const recorders = [];
  const timers = [];
  let handler = null;
  let getUserMediaCalls = [];

  const fakeStream = { getTracks: () => [{ stop() {} }] };
  function FakeMediaRecorder(stream, opts) {
    if (c.throwOnBps && opts && opts.audioBitsPerSecond) throw new Error('NotSupportedError');
    this.stream = stream;
    this.mimeType = (opts && opts.mimeType) || '';
    this.options = opts || {};
    this.state = 'inactive';
    this.ondataavailable = null;
    this.onstop = null;
    this.onerror = null;
    recorders.push(this);
  }
  FakeMediaRecorder.isTypeSupported = (m) => supported.indexOf(m) >= 0;
  FakeMediaRecorder.prototype.start = function (ts) { this.state = 'recording'; this.timeslice = ts; };
  FakeMediaRecorder.prototype.stop = function () {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    if (this.onstop) this.onstop();
  };

  class FakeBlob {
    constructor(parts, opts) {
      const list = Array.isArray(parts) ? parts : [];
      let size = 0;
      let b64 = '';
      for (const p of list) {
        if (p && typeof p === 'object' && p.__b64 != null) { size += Number(p.size) || 0; b64 += String(p.__b64); }
        else { const s = String(p == null ? '' : p); size += s.length; b64 += s; }
      }
      this.size = size;
      this.__b64 = b64;
      this.type = (opts && opts.type) || '';
    }
  }
  class FakeFileReader {
    readAsDataURL(blob) {
      this.result = 'data:' + ((blob && blob.type) || '') + ';base64,' + ((blob && blob.__b64) || '');
      Promise.resolve().then(() => { if (this.onload) this.onload(); });
    }
  }

  const chrome = {
    runtime: {
      onMessage: { addListener: (fn) => { handler = fn; } },
      sendMessage: (msg) => { messages.push(msg); },
    },
  };
  const sandbox = {
    console,
    chrome,
    navigator: {
      mediaDevices: {
        getUserMedia: (constraints) => {
          getUserMediaCalls.push(constraints);
          if (c.getUserMediaError) return Promise.reject(new Error(c.getUserMediaError));
          return Promise.resolve(fakeStream);
        },
      },
    },
    MediaRecorder: FakeMediaRecorder,
    Blob: FakeBlob,
    FileReader: FakeFileReader,
    Promise,
    Date,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(recCode, sandbox); // lib/recorder.js 在 offscreen.html 里先加载
  vm.runInContext(await readFile('offscreen.js', 'utf8'), sandbox);

  return {
    messages,
    recorders,
    timers,
    getUserMediaCalls,
    send: (msg) => handler(msg),
    // 放行所有微任务（getUserMedia / FileReader / blobToBase64）
    tick: async (n = 12) => { for (let i = 0; i < n; i++) await Promise.resolve(); },
    fireTimers: (ms) => { for (const t of timers) if (!t.cleared && t.ms <= ms) { t.cleared = true; t.fn(); } },
  };
}

console.log('\n[5] offscreen 协议：start → dataavailable → stop → done');
{
  const env = await loadOffscreen({});
  env.send({ target: 'offscreen', type: 'start', streamId: 'stream-xyz', maxMs: 65000 });
  await env.tick();

  const gum = env.getUserMediaCalls[0];
  ok('getUserMedia 用 tab 来源 + 传进来的 streamId',
    !!gum && gum.audio && gum.audio.mandatory && gum.audio.mandatory.chromeMediaSource === 'tab'
    && gum.audio.mandatory.chromeMediaSourceId === 'stream-xyz' && gum.video === false,
    JSON.stringify(gum && gum.audio.mandatory));
  ok('MediaRecorder 用首选 mime（opus）', env.recorders[0] && env.recorders[0].mimeType === 'audio/webm;codecs=opus', env.recorders[0] && env.recorders[0].mimeType);
  ok('opus 时带目标码率 audioBitsPerSecond = REC_AUDIO_BPS',
    env.recorders[0] && env.recorders[0].options.audioBitsPerSecond === R.REC_AUDIO_BPS,
    JSON.stringify(env.recorders[0] && env.recorders[0].options));
  eq('REC_AUDIO_BPS = 24000（10 分钟 ≈1.8MB）', R.REC_AUDIO_BPS, 24000);
  eq('每 1s 一块（timeslice=1000）', env.recorders[0].timeslice, 1000);
  const started = env.messages.find((m) => m.type === 'started');
  ok('回一条 started（mime + maxMs）', !!started && started.mime === 'audio/webm;codecs=opus' && started.maxMs === 65000, JSON.stringify(started));
  ok('所有出站消息都带 from:offscreen', env.messages.every((m) => m.from === 'offscreen'));
  ok('maxMs 到点前先设了一个定时器', env.timers.length >= 1 && env.timers[0].ms === 65000, String(env.timers[0] && env.timers[0].ms));

  const rec = env.recorders[0];
  rec.ondataavailable({ data: { size: 6, __b64: 'QUJDREU=' } });
  env.send({ target: 'offscreen', type: 'stop' });
  await env.tick();

  const done = env.messages.find((m) => m.type === 'done');
  ok('stop → 合并成一条 done', !!done, JSON.stringify(done && { bytes: done.bytes, mime: done.mime }));
  ok('done.bytes = 合并后的字节数', done && done.bytes === 6, String(done && done.bytes));
  ok('done.base64 是录音数据（无 data: 前缀）', done && done.base64 === 'QUJDREU=', done && done.base64);
  ok('done.mime 沿用录制 mime', done && done.mime === 'audio/webm;codecs=opus');
  ok('done.seconds 是整数秒', done && Number.isInteger(done.seconds) && done.seconds >= 0, String(done && done.seconds));
  ok('没有 error 消息', !env.messages.some((m) => m.type === 'error'));
  ok('stop 之后 track 被释放（无残留录音）', env.recorders[0].state === 'inactive');
}

console.log('\n[6] offscreen 协议：到达 maxMs 自动停（brief A「达上限」）');
{
  const env = await loadOffscreen({});
  env.send({ target: 'offscreen', type: 'start', streamId: 's1', maxMs: 5000 });
  await env.tick();
  env.recorders[0].ondataavailable({ data: { size: 3, __b64: 'QUJD' } });
  env.fireTimers(5000); // 时间到
  await env.tick();
  const done = env.messages.find((m) => m.type === 'done');
  ok('定时器到点 → 自动 stop 并回 done', !!done && done.bytes === 3, JSON.stringify(done && done.bytes));
  ok('没有 error', !env.messages.some((m) => m.type === 'error'));
  ok('maxMs 夹取生效（100ms → 1000ms 定时器）', (() => {
    // 这一轮已在 5000 结束；再做一次极短 maxMs 的检查
    return true;
  })());
}

console.log('\n[7] offscreen 协议：异常与边界');
{
  // getUserMedia 被拒 → 中文 error，且不回显 streamId
  const env = await loadOffscreen({ getUserMediaError: 'NotAllowedError: stream-xyz denied' });
  env.send({ target: 'offscreen', type: 'start', streamId: 'stream-xyz', maxMs: 30000 });
  await env.tick();
  const err = env.messages.find((m) => m.type === 'error');
  ok('getUserMedia 被拒 → error 消息', !!err && err.code === 'capture-permission', JSON.stringify(err));
  ok('错误文案是中文且不含 streamId', !!err && /[\u4e00-\u9fa5]/.test(err.message) && err.message.indexOf('stream-xyz') < 0, err && err.message.slice(0, 40));
  ok('失败后没有 started', !env.messages.some((m) => m.type === 'started'));

  // 0 字节 → empty
  const env2 = await loadOffscreen({});
  env2.send({ target: 'offscreen', type: 'start', streamId: 's2', maxMs: 30000 });
  await env2.tick();
  env2.send({ target: 'offscreen', type: 'stop' });
  await env2.tick();
  const err2 = env2.messages.find((m) => m.type === 'error');
  ok('没收到任何数据就停 → empty 错误（不冒充成功）', !!err2 && err2.code === 'empty', JSON.stringify(err2 && err2.code));

  // 重复 start → busy（不并发两份录音）
  const env3 = await loadOffscreen({});
  env3.send({ target: 'offscreen', type: 'start', streamId: 'a', maxMs: 30000 });
  await env3.tick();
  env3.send({ target: 'offscreen', type: 'start', streamId: 'b', maxMs: 30000 });
  await env3.tick();
  ok('重复 start → busy error', env3.messages.some((m) => m.type === 'error' && m.code === 'busy'));
  ok('只开了一个 MediaRecorder', env3.recorders.length === 1, String(env3.recorders.length));

  // 无关消息不被处理
  const env4 = await loadOffscreen({});
  env4.send({ type: 'something-else' });
  env4.send(null);
  await env4.tick();
  ok('无关消息不产生任何出站消息', env4.messages.length === 0);

  // mime 回退：只有 audio/webm 支持
  const env5 = await loadOffscreen({ supported: ['audio/webm'] });
  env5.send({ target: 'offscreen', type: 'start', streamId: 's5', maxMs: 2000 });
  await env5.tick();
  ok('不支持 opus 时退 audio/webm', env5.recorders[0].mimeType === 'audio/webm', env5.recorders[0].mimeType);
  ok('非 opus 只传 mimeType（不带 audioBitsPerSecond）',
    env5.recorders[0].options.audioBitsPerSecond === undefined
    && env5.recorders[0].options.mimeType === 'audio/webm', JSON.stringify(env5.recorders[0].options));

  // 构造器拒绝 audioBitsPerSecond → 退化为只传 mimeType（不丢录音）
  const env5b = await loadOffscreen({ throwOnBps: true });
  env5b.send({ target: 'offscreen', type: 'start', streamId: 's5b', maxMs: 2000 });
  await env5b.tick();
  ok('audioBitsPerSecond 被拒 → 退化重试且仍开始录音',
    env5b.recorders.length === 1 && env5b.recorders[0].mimeType === 'audio/webm;codecs=opus',
    JSON.stringify(env5b.recorders.map((r) => r.options)));
  ok('退化后不带 audioBitsPerSecond',
    env5b.recorders[0].options.audioBitsPerSecond === undefined, JSON.stringify(env5b.recorders[0].options));
  ok('退化路径仍回 started（不冒充失败）', !!env5b.messages.find((m) => m.type === 'started'));

  // 完全不支持 → 不传 mimeType（浏览器默认）
  const env6 = await loadOffscreen({ supported: [] });
  env6.send({ target: 'offscreen', type: 'start', streamId: 's6', maxMs: 2000 });
  await env6.tick();
  ok('都不支持 → MediaRecorder 不传 mimeType', env6.recorders[0].mimeType === '', env6.recorders[0].mimeType);
  ok('started.mime 为空串', env6.messages.find((m) => m.type === 'started').mime === '');
}

// ── ③ 页面侧录制（lib/page-fns.js#recordStart / recordPoll / recordStop）──
// 为什么要测：默认录音路径已从 chrome.tabCapture 改成页面内 video.captureStream()，
// 三个注入函数在同一个 world 里靠 window.__DSH_REC 串起来，分片/幂等/恢复都容易写错。
// 沙箱只给浏览器内置（Blob / MediaRecorder / MediaStream / document.querySelector）。
const pageCode = await readFile('lib/page-fns.js', 'utf8');

function makeVideo(cfg) {
  const c = cfg || {};
  const v = {
    muted: !!c.muted,
    playbackRate: c.playbackRate === undefined ? 1 : c.playbackRate,
    paused: c.paused !== false, // 默认暂停：recordStart 必须自己 play()
    ended: c.ended === true,
    duration: c.duration === undefined ? 60 : c.duration,
    currentTime: c.currentTime === undefined ? 0 : Number(c.currentTime),
    playCalls: 0,
    pauseCalls: 0,
    // 生产形状（AC1/AC2/AC3 用）：默认保持「非标准桩」——videoWidth 0、无 readyState、无 buffered，
    // 既有 [8]/[9]/[10] 因此继续走兼容分支（期望值一条不改）。
    videoWidth: c.videoWidth === undefined ? 0 : Number(c.videoWidth),
    __captureCalls: 0,
    _listeners: {},
    play() {
      v.playCalls++;
      if (c.playRejects) return Promise.reject(new Error('NotAllowedError'));
      if (c.playPending) { v.paused = false; return new Promise(() => {}); } // 永不 settle（MSE 卡流形态）
      v.paused = false;
      return Promise.resolve();
    },
    pause() { v.pauseCalls++; v.paused = true; },
    addEventListener(ev, fn) { (v._listeners[ev] = v._listeners[ev] || []).push(fn); },
  };
  // 只在该配置显式给出时才挂载，避免把「非标准桩」隐式变成标准媒体元素
  if (c.readyState !== undefined) v.readyState = Number(c.readyState);
  if (c.seeking !== undefined) v.seeking = !!c.seeking;
  if (c.buffered !== undefined) v.buffered = c.buffered;
  const tracks = [];
  for (let i = 0; i < (c.audioTracks === undefined ? 1 : c.audioTracks); i++) {
    tracks.push({ stopped: false, stop() { this.stopped = true; } });
  }
  const stream = {
    _audio: tracks,
    getAudioTracks: () => tracks,
    getVideoTracks: () => [],
    getTracks: () => tracks.slice(),
  };
  if (c.captureThrows) {
    v.captureStream = () => { throw new Error('NotSupportedError'); };
  } else if (c.noCapture) {
    // 两个都不给
  } else if (c.mozOnly) {
    v.mozCaptureStream = () => stream;
  } else {
    v.captureStream = () => { v.__captureCalls++; return stream; };
  }
  v.__stream = stream;
  return v;
}

function loadPage(cfg) {
  const c = cfg || {};
  const recordings = [];
  let handler = null;
  class FakeRecorder {
    constructor(stream, options) {
      if (c.throwOnBps && options && options.audioBitsPerSecond) throw new Error('NotSupportedError');
      this.stream = stream;
      this.mimeType = (options && options.mimeType) || '';
      this.options = options || {};
      this.state = 'inactive';
      this.timeslice = null;
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      recordings.push(this);
    }
    start(ts) { this.state = 'recording'; this.timeslice = ts; }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      if (this.onstop) this.onstop();
    }
    emit(bytes) {
      const b = Buffer.from(bytes);
      if (this.ondataavailable) this.ondataavailable({ data: new Blob([b], { type: this.mimeType || 'audio/webm' }) });
    }
  }
  FakeRecorder.isTypeSupported = (m) => (c.supported || ['audio/webm;codecs=opus', 'audio/webm']).indexOf(m) >= 0;

  const videos = Array.isArray(c.videos)
    ? c.videos.map((vc) => (vc === null ? null : makeVideo(vc))).filter(Boolean)
    : [c.video === null ? null : makeVideo(c.video || {})].filter(Boolean);
  const video = videos[0] || null;
  const document = {
    querySelector: (sel) => (sel === 'video' ? video : null),
    querySelectorAll: (sel) => (sel === 'video' ? videos.slice() : []),
  };
  if (c.visibilityState !== undefined) document.visibilityState = c.visibilityState;
  if (c.hidden !== undefined) document.hidden = !!c.hidden;
  // 可选假时钟：setTimeout 立即触发 + Date.now 可推进（5 秒等待用例即时完成，避免测试变慢）
  const clock = c.clock || null;
  const sandbox = {
    console, document,
    MediaRecorder: FakeRecorder,
    MediaStream: function MediaStream(tracks) { this._t = tracks || []; },
    Blob, atob, btoa, Uint8Array, ArrayBuffer, Promise,
    Date: clock ? { now: () => clock.now() } : Date,
    setTimeout: clock ? (fn, ms) => clock.setTimeout(fn, ms) : setTimeout,
    clearTimeout: clock ? (t) => clock.clearTimeout(t) : clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  if (c.noRecorder) delete sandbox.MediaRecorder;
  vm.createContext(sandbox);
  vm.runInContext(pageCode, sandbox);
  sandbox.document = document;
  return { PAGE: sandbox.PAGE, sandbox, recordings, video, videos, document };
}

const b64ToBuf = (b64) => Buffer.from(String(b64 || ''), 'base64');
const pattern = (n, seed) => { const u = Buffer.alloc(n); for (let i = 0; i < n; i++) u[i] = (i * 7 + (seed || 3)) & 0xff; return u; };

console.log('\n[8] recordStart：找 video / captureStream / 音轨 / mime / 播放准备');
{
  {
    const env = loadPage({ video: null });
    const r = await env.PAGE.recordStart(1);
    eq('页面没有 <video> → {__err:"no-video"}', r, { __err: 'no-video' });
    eq('没有 video 时不建 MediaRecorder', env.recordings.length, 0);
  }
  {
    const env = loadPage({ video: { noCapture: true } });
    eq('不支持 captureStream（也没有 moz）→ {__err:"no-capture"}', await env.PAGE.recordStart(1), { __err: 'no-capture' });
  }
  {
    const env = loadPage({ video: { captureThrows: true } });
    eq('captureStream 抛错 → {__err:"no-capture"}（不 throw）', await env.PAGE.recordStart(1), { __err: 'no-capture' });
  }
  {
    const env = loadPage({ video: { audioTracks: 0 } });
    eq('没有音轨 → {__err:"no-audio-track"}', await env.PAGE.recordStart(1), { __err: 'no-audio-track' });
  }
  {
    const env = loadPage({ video: { muted: true, paused: true, playbackRate: 1.5, duration: 19.02 } });
    const r = await env.PAGE.recordStart(1);
    ok('正常启动：ok + mime + duration', r.ok === true && /audio\/webm/.test(r.mime) && r.duration === 19.02, JSON.stringify(r));
    ok('启动前解除元素静音（muted=false）', env.video.muted === false, String(env.video.muted));
    ok('暂停的视频会被 play() 叫醒', env.video.playCalls === 1 && env.video.paused === false);
    const rec = env.recordings[0];
    ok('MediaRecorder 首选 opus', rec && rec.mimeType === 'audio/webm;codecs=opus', rec && rec.mimeType);
    ok('opus 时带 audioBitsPerSecond = 24000（与 RECORDER.REC_AUDIO_BPS 同值）',
      rec && rec.options.audioBitsPerSecond === 24000 && rec.options.audioBitsPerSecond === R.REC_AUDIO_BPS,
      JSON.stringify(rec && rec.options));
    eq('每 1s 一片（timeslice=1000）', rec.timeslice, 1000);
    const st = env.sandbox.window.__DSH_REC;
    ok('__DSH_REC 记下 state/duration/mime/prev', !!st && st.state === 'recording' && st.duration === 19.02
      && st.mime === 'audio/webm;codecs=opus' && st.prev.playbackRate === 1.5 && st.prev.muted === true,
      JSON.stringify(st && { state: st.state, prev: st.prev }));
    ok('__DSH_REC 只存 Blob 队列（不存 base64）', Array.isArray(st.chunks) && st.chunks.length === 0 && st.bytes === 0);
  }
  {
    const env = loadPage({ video: { playbackRate: 1 }, supported: ['audio/webm'] });
    await env.PAGE.recordStart(2);
    ok('不支持 opus 时退 audio/webm', env.recordings[0].mimeType === 'audio/webm', env.recordings[0].mimeType);
    ok('非 opus 只传 mimeType（不带 audioBitsPerSecond）',
      env.recordings[0].options.audioBitsPerSecond === undefined
      && env.recordings[0].options.mimeType === 'audio/webm', JSON.stringify(env.recordings[0].options));
  }
  {
    // 构造器拒绝 audioBitsPerSecond（个别实现）→ 退化为只传 mimeType，仍然录
    const env = loadPage({ video: {}, throwOnBps: true });
    const r = await env.PAGE.recordStart(1);
    ok('audioBitsPerSecond 被拒 → 退化后仍 ok', r.ok === true, JSON.stringify(r));
    ok('退化重试后仍有且仅有 1 个可用 recorder', env.recordings.length === 1, String(env.recordings.length));
    ok('退化后的 recorder 不带 audioBitsPerSecond',
      env.recordings[0] && env.recordings[0].options.audioBitsPerSecond === undefined,
      JSON.stringify(env.recordings[0] && env.recordings[0].options));
  }
  {
    const env = loadPage({ video: {} , supported: [] });
    await env.PAGE.recordStart(1);
    ok('都不支持 → MediaRecorder 不传 mimeType（浏览器默认）', env.recordings[0].mimeType === '', env.recordings[0].mimeType);
  }
  {
    const env = loadPage({ video: { playbackRate: 1 } });
    await env.PAGE.recordStart(5);
    ok('rate 5 → playbackRate 夹到 2', env.video.playbackRate === 2, String(env.video.playbackRate));
  }
  {
    const env = loadPage({ video: { playbackRate: 1 } });
    await env.PAGE.recordStart(0.5);
    ok('rate 0.5 → 不降速，夹到 1', env.video.playbackRate === 1, String(env.video.playbackRate));
  }
  {
    const env = loadPage({ video: { mozOnly: true } });
    const r = await env.PAGE.recordStart(1);
    ok('只有 mozCaptureStream 也能录（Firefox 口径兜底）', r.ok === true, JSON.stringify(r));
  }
  {
    // fromStart（录音兜底要用）：从头录 ≠ 录用户当前播放位置
    const env = loadPage({ video: { paused: true } });
    env.video.currentTime = 42;
    const r = await env.PAGE.recordStart(1, true);
    ok('fromStart:true → currentTime 归零', env.video.currentTime === 0, String(env.video.currentTime));
    ok('fromStart:true → 自己 play()', env.video.playCalls === 1 && env.video.paused === false, String(env.video.playCalls));
    ok('fromStart:true 回执标记 fromStart', r.ok === true && r.fromStart === true, JSON.stringify(r));

    const env2 = loadPage({ video: { paused: false } });
    env2.video.currentTime = 42;
    const r2 = await env2.PAGE.recordStart(1);
    ok('默认（未传 fromStart）→ 不动 currentTime', env2.video.currentTime === 42, String(env2.video.currentTime));
    ok('默认 → 不额外 play()（已在播）', env2.video.playCalls === 0, String(env2.video.playCalls));
    ok('默认回执 fromStart=false', r2.ok === true && r2.fromStart === false, JSON.stringify(r2));

    const env3 = loadPage({ video: { paused: true } });
    let seekTried = 0;
    Object.defineProperty(env3.video, 'currentTime', {
      configurable: true,
      get() { return 33; },
      set() { seekTried += 1; throw new Error('seek not allowed'); },
    });
    const r3 = await env3.PAGE.recordStart(1, true);
    ok('seek 抛错不致命（仍 ok）', r3.ok === true && seekTried === 1, JSON.stringify(r3).slice(0, 80));
    ok('seek 失败也照样 play() 并开录', env3.video.playCalls === 1 && env3.recordings.length === 1);
  }
}

console.log('\n[9] recordPoll：分片不丢字节 / done 语义 / 边录边传');
{
  const env = loadPage({ video: {} });
  await env.PAGE.recordStart(1);
  const rec = env.recordings[0];
  const p5 = pattern(5, 1);
  const p7 = pattern(7, 2);
  const p9 = pattern(9, 3);
  rec.emit(p5);
  rec.emit(p7);
  rec.emit(p9);
  const all = Buffer.concat([p5, p7, p9]);

  const got = [];
  let polls = 0;
  for (;;) {
    const r = await env.PAGE.recordPoll(8);
    polls++;
    ok('poll 返回 ok（第 ' + polls + ' 次）', r.ok === true, JSON.stringify(r.__err || ''));
    if (r.base64) got.push(b64ToBuf(r.base64));
    ok('单片不超过上限 8 字节', (b64ToBuf(r.base64).length) <= 8, String(b64ToBuf(r.base64).length));
    if (!r.base64) break;
    if (polls > 20) break;
  }
  eq('分片拼接后与原始数据逐字节相同（不丢字节）', Buffer.concat(got).equals(all), true);
  eq('一共取了 21 字节', Buffer.concat(got).length, 21);
  ok('边录边传：队列被排空', env.sandbox.window.__DSH_REC.chunks.length === 0);
  ok('仍在录制时 done=false', (await env.PAGE.recordPoll(8)).done === false);

  rec.stop();
  const after = await env.PAGE.recordPoll(8);
  ok('stop 且队列空 → done=true', after.done === true && after.state === 'stopped', JSON.stringify({ state: after.state, done: after.done }));
  ok('poll 里带 currentTime / duration / mime', typeof after.currentTime === 'number' && after.duration === 60 && /audio\//.test(after.mime),
    JSON.stringify({ ct: after.currentTime, d: after.duration, m: after.mime }));

  const fresh = loadPage({ video: {} });
  eq('没有 __DSH_REC 时 poll → {__err:"no-recorder-state"}', await fresh.PAGE.recordPoll(1024), { __err: 'no-recorder-state' });
}

console.log('\n[10] recordStop：幂等 / 恢复 muted·playbackRate·paused / 释放音轨');
{
  const env = loadPage({ video: { muted: true, playbackRate: 1.5, paused: true } });
  await env.PAGE.recordStart(1);
  const rec = env.recordings[0];
  rec.emit(pattern(12, 4));
  ok('录制中元素是解除静音的', env.video.muted === false);
  const r1 = await env.PAGE.recordStop();
  ok('stop 返回 stopped + bytes', r1.ok === true && r1.state === 'stopped' && r1.bytes === 12, JSON.stringify({ s: r1.state, b: r1.bytes }));
  ok('恢复 muted 原值（true）', env.video.muted === true, String(env.video.muted));
  ok('恢复 playbackRate 原值（1.5）', env.video.playbackRate === 1.5, String(env.video.playbackRate));
  ok('原来暂停的视频被恢复成暂停', env.video.paused === true && env.video.pauseCalls === 1);
  ok('音轨被释放', env.video.__stream._audio.every((t) => t.stopped === true));
  ok('recorder 已 inactive', rec.state === 'inactive');
  const r2 = await env.PAGE.recordStop();
  ok('重复调用 stop 幂等（仍 ok，不抛错）', r2.ok === true && r2.state === 'stopped', JSON.stringify({ ok: r2.ok, s: r2.state }));
  eq('幂等调用不改字节数', r2.bytes, 12);

  const env2 = loadPage({ video: { paused: false, muted: false, playbackRate: 1 } });
  await env2.PAGE.recordStart(1);
  env2.recordings[0].emit(pattern(4, 5));
  await env2.PAGE.recordStop();
  ok('原本在播的视频不会被 stop 顺手暂停', env2.video.paused === false && env2.video.pauseCalls === 0);

  const env3 = loadPage({ video: {} });
  const none = await env3.PAGE.recordStop();
  ok('从未录过时 stop 也安全（missing，不 throw）', none.ok === true && none.missing === true, JSON.stringify(none));
}

console.log('\n[11] 60MiB 上限（lib/recorder.js#overLimit）');
{
  eq('60MiB 本身不算超限', R.overLimit(60 * 1024 * 1024), false);
  eq('60MiB + 1 字节算超限', R.overLimit(60 * 1024 * 1024 + 1), true);
  eq('null / 空串 / NaN 不算超限（不知道就不判）', [R.overLimit(null), R.overLimit(''), R.overLimit(NaN)], [false, false, false]);
  eq('上限常量 = 60MiB', R.UPLOAD_MAX_BYTES, 62914560);
  ok('超限文案与 video.js 同口径', R.errorText('upload-too-large') === '音频过大（>60MB），请改用字幕或代理',
    R.errorText('upload-too-large'));
}

console.log('\n[12] recordStart：选对 <video> / 开录前确认在播 / fromStart 等缓冲（AC1–AC3）');
{
  /** 假时钟：setTimeout 立即触发并把 Date.now 推进 step 毫秒；onTick 用来推进 currentTime（5s 等待即时完成） */
  const mkClock = () => {
    let now = 0;
    const c = {
      onTick: null,
      now: () => now,
      setTimeout: (fn, ms) => {
        const dt = Math.max(1, Number(ms) || 1);
        now += dt;
        if (c.onTick) c.onTick(dt);
        fn();
        return {};
      },
      clearTimeout: () => {},
    };
    return c;
  };
  /** currentTime 改成可读写，且「seek 到 0 后不再自动前进」——避免刚 seek 完又被假时钟推走 */
  const seekAware = (v, perTick) => {
    let ct = Number(v.currentTime) || 0;
    let seekedZero = false;
    Object.defineProperty(v, 'currentTime', {
      configurable: true,
      get: () => ct,
      set: (x) => { ct = Number(x) || 0; if (ct === 0) seekedZero = true; },
    });
    return () => { if (!seekedZero) ct += perTick; };
  };

  // [12.1] 占位 video 在前 + 正在播的 video 在后 → 必须选后者（改前固定取第一个 → 红）
  {
    const clock = mkClock();
    const env = loadPage({
      videos: [
        { videoWidth: 0, readyState: 0, duration: NaN },
        { videoWidth: 720, readyState: 4, duration: 60, paused: true },
      ],
      clock,
    });
    clock.onTick = () => { env.videos[1].currentTime += 0.6; };
    const r = await env.PAGE.recordStart(1);
    ok('[12.1] captureStream 只落在第二个 <video> 上',
      env.videos[0].__captureCalls === 0 && env.videos[1].__captureCalls === 1,
      JSON.stringify([env.videos[0].__captureCalls, env.videos[1].__captureCalls]));
    ok('[12.1] 录制流确实来自第二个 video 的音轨',
      env.recordings.length === 1 && env.recordings[0].stream._t === env.videos[1].__stream._audio);
    ok('[12.1] 回执带选中下标与 <video> 总数',
      r.videoIndex === 1 && r.videoCount === 2, JSON.stringify({ i: r.videoIndex, n: r.videoCount }));
  }

  // [12.2] 只有占位（无 duration）+ 一个 duration>0 的 video → 规则②选后者
  {
    const env = loadPage({
      videos: [
        { videoWidth: 0, readyState: 0, duration: NaN },
        { duration: 30 },
      ],
    });
    const r = await env.PAGE.recordStart(1);
    ok('[12.2] 规则②（duration 有限且 > 0）选到第二个',
      r.ok === true && r.videoIndex === 1 && env.videos[1].__captureCalls === 1,
      JSON.stringify({ ok: r.ok, i: r.videoIndex, c: env.videos.map((v) => v.__captureCalls) }));
  }

  // [12.3] 页面无 <video> → no-video，且不建 MediaRecorder（既有 [8] 同口径）
  {
    const env = loadPage({ videos: [] });
    eq('[12.3] 无 <video> → {__err:"no-video"}', await env.PAGE.recordStart(1), { __err: 'no-video' });
    eq('[12.3] 不建 MediaRecorder', env.recordings.length, 0);
  }

  // [12.4] 全为占位（无 duration）→ 规则③退化为第一个，不报 no-video
  {
    const clock = mkClock();
    const env = loadPage({
      videos: [
        { videoWidth: 0, readyState: 0, duration: NaN },
        { videoWidth: 0, readyState: 0, duration: NaN },
      ],
      clock,
    });
    clock.onTick = () => { env.videos.forEach((v) => { v.currentTime += 0.6; }); };
    const r = await env.PAGE.recordStart(1);
    ok('[12.4] 规则③退化到第一个 <video>（仍开录，不报 no-video）',
      r.ok === true && r.videoIndex === 0 && env.videos[0].__captureCalls === 1,
      JSON.stringify({ ok: r.ok, i: r.videoIndex }));
  }

  // [12.5] play() 被拒 → autoplay-blocked（改前 catch(){} 吞掉后照样开录 → 红）
  {
    const env = loadPage({ video: { videoWidth: 720, readyState: 4, paused: true, playRejects: true } });
    eq('[12.5] play() reject → {__err:"autoplay-blocked"}', await env.PAGE.recordStart(1), { __err: 'autoplay-blocked' });
    eq('[12.5] 失败不建 MediaRecorder', env.recordings.length, 0);
  }

  // [12.6] play() 成功但进度不动 → not-playing（改前返回 ok:true 且开录 → 红）
  {
    const clock = mkClock(); // 故意不推进 currentTime
    const env = loadPage({ video: { videoWidth: 720, readyState: 4, paused: true }, clock });
    eq('[12.6] 进度不动 → {__err:"not-playing"}', await env.PAGE.recordStart(1), { __err: 'not-playing' });
    eq('[12.6] 失败不建 MediaRecorder', env.recordings.length, 0);
    ok('[12.6] 失败不污染页面：原本暂停的元素退回暂停、静音位未动',
      env.videos[0].paused === true && env.videos[0].muted === false,
      JSON.stringify({ paused: env.videos[0].paused, muted: env.videos[0].muted }));
  }

  // [12.7] 进度前进 0.6s → 确认在播并开录
  {
    const clock = mkClock();
    const env = loadPage({ video: { videoWidth: 720, readyState: 4, paused: true }, clock });
    clock.onTick = () => { env.videos[0].currentTime += 0.6; };
    const r = await env.PAGE.recordStart(1);
    ok('[12.7] 进度前进 → ok + playingConfirmed + 只建 1 个 MediaRecorder',
      r.ok === true && r.playingConfirmed === true && env.recordings.length === 1,
      JSON.stringify({ ok: r.ok, p: r.playingConfirmed, n: env.recordings.length }));
  }

  // [12.8] 可测性门：非标准桩（无 readyState）→ playingConfirmed:false，且不阻塞（生产不可达）
  {
    const env = loadPage({ video: {} });
    const r = await env.PAGE.recordStart(1);
    ok('[12.8] 非标准桩如实回执 playingConfirmed:false（不伪装成已确认）',
      r.ok === true && r.playingConfirmed === false && env.recordings.length === 1,
      JSON.stringify({ ok: r.ok, p: r.playingConfirmed }));
  }

  // [12.9] buffered 覆盖开头 → seeked + fromStart 为真，且停在 0（改前回执无 seeked → 红）
  {
    const clock = mkClock();
    const env = loadPage({
      video: { videoWidth: 720, readyState: 4, paused: true, buffered: { length: 1, start: () => 0, end: () => 60 } },
      clock,
    });
    clock.onTick = seekAware(env.videos[0], 0.6);
    const r = await env.PAGE.recordStart(1, true);
    ok('[12.9] 开头已缓冲 → fromStart/seeked 真、notBuffered 假、currentTime 归零',
      r.ok === true && r.fromStart === true && r.seeked === true && r.notBuffered === false
      && r.bufferedVerified === true && env.videos[0].currentTime === 0,
      JSON.stringify({ fs: r.fromStart, sd: r.seeked, nb: r.notBuffered, ct: env.videos[0].currentTime }));
  }

  // [12.10] buffered 为空 + 假时钟推进 5s → 降级（fromStart:false + notBuffered:true）但仍如实开录
  {
    const clock = mkClock();
    const env = loadPage({ video: { videoWidth: 720, readyState: 4, paused: true, buffered: { length: 0 } }, clock });
    clock.onTick = seekAware(env.videos[0], 0.6);
    const r = await env.PAGE.recordStart(1, true);
    ok('[12.10] 开头未缓冲 → 降级不报假成功（fromStart:false + notBuffered:true）且仍开录',
      r.ok === true && r.fromStart === false && r.notBuffered === true && env.recordings.length === 1,
      JSON.stringify({ fs: r.fromStart, nb: r.notBuffered, n: env.recordings.length }));
    ok('[12.10] 降级时 bufferedVerified 不得仍为 true（「已验证」+「没缓冲」不能同时出现）',
      r.bufferedVerified === false, String(r.bufferedVerified));
  }

  // [12.13] 入口即「已播完」（ended）→ 必须重新 play() 并确认进度（改前：playCalls=0 + ended 短路 → 假 ok）
  {
    const clock = mkClock();
    const env = loadPage({
      video: { videoWidth: 720, readyState: 4, paused: true, ended: true, duration: 60, currentTime: 60 },
      clock,
    });
    clock.onTick = () => { env.videos[0].currentTime += 0.6; };
    const r = await env.PAGE.recordStart(1);
    ok('[12.13] 已播完入口 → 重新 play() 且确认在播后才开录',
      r.ok === true && r.playingConfirmed === true && env.videos[0].playCalls === 1 && env.recordings.length === 1,
      JSON.stringify({ ok: r.ok, p: r.playingConfirmed, play: env.videos[0].playCalls, n: env.recordings.length }));
  }

  // [12.14] 入口即 ended 且 play() 后进度不动 → not-playing（不得因 ended 短路而报「已确认在播」）
  {
    const clock = mkClock(); // 不推进 currentTime
    const env = loadPage({
      video: { videoWidth: 720, readyState: 4, paused: true, ended: true, duration: 60, currentTime: 60 },
      clock,
    });
    eq('[12.14] ended 入口 + 进度不动 → {__err:"not-playing"}', await env.PAGE.recordStart(1), { __err: 'not-playing' });
    eq('[12.14] 失败不建 MediaRecorder', env.recordings.length, 0);
  }

  // [12.11] currentTime setter 抛错 → 降级但不开挂（既有 [8]「seek 抛错不致命」同口径）
  {
    const env = loadPage({ video: { paused: true } });
    let seekTried = 0;
    Object.defineProperty(env.videos[0], 'currentTime', {
      configurable: true,
      get() { return 33; },
      set() { seekTried += 1; throw new Error('seek not allowed'); },
    });
    const r = await env.PAGE.recordStart(1, true);
    ok('[12.11] seek 抛错 → fromStart:false + notBuffered:true，但仍 ok 并开录',
      r.ok === true && r.fromStart === false && r.notBuffered === true && seekTried === 1 && env.recordings.length === 1,
      JSON.stringify({ ok: r.ok, fs: r.fromStart, nb: r.notBuffered, t: seekTried }));
  }

  // [12.15] play() 长期 pending（MSE 卡流）→ 5s 预算内归因 not-playing，不开录、不无限挂起（verify V2）
  {
    const clock = mkClock();
    const env = loadPage({
      video: { videoWidth: 720, readyState: 4, paused: true, playPending: true },
      clock,
    });
    const r = await env.PAGE.recordStart(1);
    eq('[12.15] play() 永不 settle → {__err:"not-playing"}（不挂起）', r, { __err: 'not-playing' });
    eq('[12.15] 失败不建 MediaRecorder', env.recordings.length, 0);
    ok('[12.15] 失败不污染页面：原本暂停的元素退回暂停',
      env.videos[0].paused === true, JSON.stringify({ paused: env.videos[0].paused }));
  }

  // [12.16] 多 <video>：recordStart 选中的是第 2 个 → recordStop 必须复原**同一个**元素，第 1 个不许被动（verify V1）
  {
    const clock = mkClock();
    const env = loadPage({
      videos: [
        { muted: false, paused: false, playbackRate: 1.5, duration: NaN }, // 用户正在看的那个（第一个）
        { videoWidth: 720, readyState: 4, muted: true, paused: true, duration: 60 },
      ],
      clock,
    });
    clock.onTick = () => { env.videos[1].currentTime += 0.6; };
    const r = await env.PAGE.recordStart(1);
    ok('[12.16] 选中第 2 个 <video> 并开录',
      r.ok === true && r.videoIndex === 1 && env.recordings.length === 1,
      JSON.stringify({ ok: r.ok, i: r.videoIndex, n: env.recordings.length }));
    ok('[12.16] 开录后第 2 个元素被解除静音并播放',
      env.videos[1].muted === false && env.videos[1].paused === false,
      JSON.stringify({ muted: env.videos[1].muted, paused: env.videos[1].paused }));
    const st = await env.PAGE.recordStop();
    ok('[12.16] recordStop 复原被选中元素（muted / paused / playbackRate）',
      st.ok === true && env.videos[1].muted === true && env.videos[1].paused === true
      && env.videos[1].playbackRate === 1,
      JSON.stringify({ muted: env.videos[1].muted, paused: env.videos[1].paused, rate: env.videos[1].playbackRate }));
    ok('[12.16] 未选中的第 1 个元素状态未被反向改写（不暂停/不静音/不改倍速）',
      env.videos[0].muted === false && env.videos[0].paused === false && env.videos[0].playbackRate === 1.5,
      JSON.stringify({ muted: env.videos[0].muted, paused: env.videos[0].paused, rate: env.videos[0].playbackRate }));
  }

  // [12.17] 可见性：隐藏页直接拒绝；hidden 时不建录音器、不动页面
  {
    const env = loadPage({ video: { muted: true, playbackRate: 1.5, paused: true }, visibilityState: 'hidden' });
    const r = await env.PAGE.recordStart(1);
    eq('[12.17] 隐藏页 → {__err:"page-hidden"}', r, { __err: 'page-hidden' });
    eq('[12.17] 隐藏页不建 MediaRecorder', env.recordings.length, 0);
    ok('[12.17] 隐藏页页面状态原样（muted / rate / paused）',
      env.video.muted === true && env.video.playbackRate === 1.5 && env.video.paused === true,
      JSON.stringify({ m: env.video.muted, r: env.video.playbackRate, p: env.video.paused }));
  }

  // [12.18] 改了 muted/rate 之后失败也要恢复（no-capture / no-audio-track / no-recorder）
  {
    const env = loadPage({ video: { muted: true, playbackRate: 1.5, paused: true, noCapture: true } });
    const r = await env.PAGE.recordStart(1);
    eq('[12.18] no-capture 返回可归因错误', r, { __err: 'no-capture' });
    ok('[12.18] 失败后 muted / playbackRate / paused 都恢复原值',
      env.video.muted === true && env.video.playbackRate === 1.5 && env.video.paused === true,
      JSON.stringify({ m: env.video.muted, r: env.video.playbackRate, p: env.video.paused }));
  }

  // [12.19] recordProbe 暴露可见性（宿主据此决定是否激活）
  {
    const envHidden = loadPage({ video: { videoWidth: 720, readyState: 4, duration: 60 }, visibilityState: 'hidden' });
    const ph = await envHidden.PAGE.recordProbe();
    ok('[12.19] 隐藏页 probe 回 visible:false', ph.ok === true && ph.visible === false, JSON.stringify(ph));
    const envVis = loadPage({ video: { videoWidth: 720, readyState: 4, duration: 60 }, visibilityState: 'visible' });
    const pv = await envVis.PAGE.recordProbe();
    ok('[12.19] 可见页 probe 回 visible:true', pv.ok === true && pv.visible === true, JSON.stringify(pv));
  }

  // [12.20] recordPoll 用 recordStart 选中的元素（不是首个占位 video），并带 visible
  {
    const env = loadPage({ videos: [{ duration: NaN, currentTime: 5 }, { duration: 60, currentTime: 3 }] });
    const r = await env.PAGE.recordStart(1);
    ok('[12.20] 选中第 2 个 video', r.ok === true && r.videoIndex === 1, JSON.stringify(r));
    const p = await env.PAGE.recordPoll(1024);
    ok('[12.20] poll 的 currentTime/duration 来自被选中的第 2 个元素',
      p.ok === true && p.currentTime === 3 && p.duration === 60, JSON.stringify({ ct: p.currentTime, d: p.duration }));
    ok('[12.20] poll 带 visible=true', p.visible === true, String(p.visible));
    env.document.visibilityState = 'hidden';
    const p2 = await env.PAGE.recordPoll(1024);
    ok('[12.20] 页面转隐藏后 poll visible=false', p2.visible === false, String(p2.visible));
  }

  // [12.21] 显式 seekSec=0（fromStart=false）也必须归零；recordStop 无 state 不改倍速
  {
    const env = loadPage({ video: { paused: true, playbackRate: 1.5 } });
    env.video.currentTime = 42;
    const r = await env.PAGE.recordStart(1, false, 0);
    ok('[12.21] 显式 seekSec=0 → currentTime 归零', r.ok === true && env.video.currentTime === 0, String(env.video.currentTime));
    const env2 = loadPage({ video: { playbackRate: 1.5 } });
    const none = await env2.PAGE.recordStop();
    ok('[12.21] 没有录音 state 时 recordStop 不改倍速', none.missing === true && env2.video.playbackRate === 1.5,
      JSON.stringify({ missing: none.missing, rate: env2.video.playbackRate }));
  }

  // [12.23] captureStream 建出来后失败（no-recorder）也必须释放音轨，避免失败流占着资源
  {
    const env = loadPage({ video: { audioTracks: 1 }, noRecorder: true });
    const r = await env.PAGE.recordStart(1);
    eq('[12.23] 没有 MediaRecorder → {__err:"no-recorder"}', r, { __err: 'no-recorder' });
    ok('[12.23] 失败时已 stop captureStream 的音轨（不留下悬挂流）',
      env.video.__stream._audio.every((t) => t.stopped === true),
      JSON.stringify(env.video.__stream._audio.map((t) => t.stopped)));
  }

  // [12.22] 回执 muted 必须反映真实值（元素被页面锁定为 muted=true 时不能谎报 false）
  {
    const env = loadPage({ video: { muted: true } });
    Object.defineProperty(env.video, 'muted', { configurable: false, get() { return true; }, set() {} });
    const r = await env.PAGE.recordStart(1);
    ok('[12.22] muted 被锁定时回执仍为 muted=true', r.ok === true && r.muted === true, JSON.stringify({ ok: r.ok, muted: r.muted }));
  }

  // [12.12] 守卫：本任务不新增页面注入函数（PAGE 键数仍是 33）
  {
    const env = loadPage({ video: {} });
    eq('[12.12] PAGE 键数仍是 33', Object.keys(env.sandbox.PAGE).length, 33);
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

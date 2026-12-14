// dev/probe-attach-record.mjs — 真机 attach 探针（不关用户 tab，只关自己开的）
//
// 用途：验证「seek 到任意秒后 captureStream 能录到音轨」与「两个标签页可同时录音」——
// 这两条是 douyin_transcript 分段并行（segments）的底层假设，单测覆盖不到。
//
// 前置：Chrome 已开远程调试（chrome://inspect/#remote-debugging 勾选 + 允许一次）。
// 用法：node dev/probe-attach-record.mjs [--video <url>] [--seconds 3]
//
// 安全：只 Target.createTarget 开自己的标签页，结束时只 Target.closeTarget 关自己那两个；
// 绝不关闭/导航用户已有标签；不读 cookie/storage。

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const VIDEO_URL = arg('video', 'https://www.douyin.com/video/7717600117129432347');
const SECONDS = Number(arg('seconds', 3));

function readPort() {
  const p = join(homedir(), 'AppData/Local/Google/Chrome/User Data/DevToolsActivePort');
  const lines = readFileSync(p, 'utf8').split(/\r?\n/);
  return { port: lines[0], path: lines[1] };
}

async function connectBrowser() {
  const { port, path } = readPort();
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method && listeners.has(m.method)) listeners.get(m.method).forEach((f) => f(m));
  };
  const listeners = new Map();
  const send = (method, params, sessionId) => new Promise((res) => {
    const my = ++id;
    pending.set(my, res);
    ws.send(JSON.stringify({ id: my, method, params: params || {}, sessionId }));
  });
  return { send, close: () => ws.close() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const REC = (seekSec, seconds) => `(async () => {
  const v = document.querySelector('video');
  if (!v) return { err: 'no-video' };
  const dur = Number(v.duration) || 0;
  v.muted = false;
  v.currentTime = ${seekSec};
  await new Promise((r) => { v.addEventListener('seeked', r, { once: true }); setTimeout(r, 5000); });
  const seekedTo = Math.round((Number(v.currentTime) || 0) * 10) / 10;
  const ct0 = Number(v.currentTime) || 0;
  v.play().catch(() => {});
  const t0 = Date.now();
  while (Date.now() - t0 < 6000) {
    if (!v.paused && (Number(v.currentTime) || 0) > ct0 + 0.3) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (v.paused) return { err: 'not-playing', seekedTo, dur };
  let tracks = [];
  try { tracks = v.captureStream().getAudioTracks(); } catch (e) { return { err: 'capture-failed: ' + e.message, dur, seekedTo }; }
  if (!tracks.length) return { err: 'no-audio-track', dur, seekedTo };
  const rec = new MediaRecorder(new MediaStream(tracks), { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 24000 });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.start(500);
  await new Promise((r) => setTimeout(r, ${seconds * 1000}));
  rec.stop();
  await new Promise((r) => setTimeout(r, 400));
  const bytes = new Blob(chunks).size;
  v.pause();
  return { ok: true, dur: Math.round(dur), seekedTo, tracks: tracks.length, bytes, startedAt: Date.now() };
})()`;

async function openTab(b) {
  // 必须前台创建：隐藏页（document.hidden=true）抖音播放器不初始化，duration 恒为 0
  const t = await b.send('Target.createTarget', { url: VIDEO_URL, background: false });
  const targetId = t.result.targetId;
  const a = await b.send('Target.attachToTarget', { targetId, flatten: true });
  return { targetId, sessionId: a.result.sessionId };
}

async function evalOn(b, sessionId, expression) {
  // userGesture:true 让 play() 不被自动播放策略拒绝（真机上用户早已点过页面，等价）
  const r = await b.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
  const res = r.result || {};
  if (res.exceptionDetails) return { err: res.exceptionDetails.text };
  return res.result ? res.result.value : res;
}

async function waitVideo(b, sessionId, timeoutMs = 25000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    const info = await evalOn(b, sessionId, `(() => { const v = document.querySelector('video'); return { has: !!v, dur: v ? Number(v.duration) || 0 : 0, url: location.href, title: document.title } })()`);
    last = info;
    if (info && info.has && info.dur > 0) return info;
    await sleep(700);
  }
  return last;
}

const b = await connectBrowser();
const before = await b.send('Target.getTargets');
const mine = [];
try {
  console.log('目标视频：', VIDEO_URL);
  console.log('用户现有标签页（不动）：', before.result.targetInfos.filter((t) => t.type === 'page').length, '个');

  const A = await openTab(b);
  mine.push(A.targetId);
  console.log('\n[A] 等页面里的 <video> 加载完…');
  console.log('   →', JSON.stringify(await waitVideo(b, A.sessionId)));
  console.log('[A] seek 到 600s 录', SECONDS, '秒');
  const a = await evalOn(b, A.sessionId, REC(600, SECONDS));
  console.log('   →', JSON.stringify(a));

  const B = await openTab(b);
  mine.push(B.targetId);
  console.log('\n[并行] 等 B 的 <video> 加载完…');
  console.log('   →', JSON.stringify(await waitVideo(b, B.sessionId)));
  console.log('[并行] A 再 seek 到 900s 录一次，B 同时 seek 到 1200s 录一次');
  const t0 = Date.now();
  const [a2, b2] = await Promise.all([
    evalOn(b, A.sessionId, REC(900, SECONDS)),
    evalOn(b, B.sessionId, REC(1200, SECONDS)),
  ]);
  const wall = Date.now() - t0;
  console.log('   A(900s) →', JSON.stringify(a2));
  console.log('   B(1200s) →', JSON.stringify(b2));
  console.log('   墙钟：' + wall + 'ms（两段并行应 ≈ 单段耗时，而不是两倍）');

  const pass = [a, a2, b2].every((x) => x && x.ok === true && x.bytes > 0);
  console.log('\n结论：', pass ? 'PASS（seek 后能录到音轨；双标签可并行）' : 'FAIL（见上面返回）');
} finally {
  for (const targetId of mine) {
    await b.send('Target.closeTarget', { targetId }).catch(() => {});
  }
  const after = await b.send('Target.getTargets');
  console.log('收尾：只关了自己开的标签；用户标签页数量（前/后）=',
    before.result.targetInfos.filter((t) => t.type === 'page').length,
    after.result.targetInfos.filter((t) => t.type === 'page').length);
  b.close();
}

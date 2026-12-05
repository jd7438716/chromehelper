// dev/e2e-video.mjs — 真 Edge + 真扩展 + 真 YouTube 的端到端验证（不调模型，免费）
// 前置：powershell -File dev/start-edge.ps1 -Port 9333
// 用法: node dev/e2e-video.mjs [port]
//
// 验的是「接入 YouTube 字幕」这条真实链路：
//   页面注入拿 player（扩展 origin 会被 403，必须走页面 origin）
//   → 选轨道（跟 defaultCaptionTrackIndex，别选到机翻）→ 取 timedtext → 解析 → 组装笔记 / 下载
//
// 注意：YouTube 对短时间内的重复 player 请求会返回残缺响应（连标题都没有）。
// 工具会如实报「可能限流，请重试」而不是谎称"没字幕"；测试遇到这种情况等 15s 重试一次。
import { readdir, rm } from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { findExtensionId, openPanelPage, DIST_DIR } from './ext-id.mjs';

const PORT = Number(process.argv[2] || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const CAPTIONED = '8aGhZQkoFbQ';   // 26:52 的英文演讲，有手工字幕 + 20 条语言轨道
const NO_CAPTION = 'GT-D4n2jaVA';  // 22:23 的中文视频，零字幕轨道

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = () => fetch(`${BASE}/json/list`).then((r) => r.json());

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((res, rej) => {
    const myId = ++id;
    pending.set(myId, (m) => (m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)));
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const open = () => new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('ws error')), { once: true });
    setTimeout(() => rej(new Error('open timeout')), 8000);
  });
  const evalAsync = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('页面异常：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  return { ws, send, open, evalAsync };
}

async function newPage(url) {
  for (const method of ['PUT', 'GET']) {
    const r = await fetch(`${BASE}/json/new?${encodeURIComponent(url)}`, { method });
    if (r.ok) return r.json();
  }
  throw new Error('无法创建页面：' + url);
}

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? '  → ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? '  → ' + extra : ''}`); }
};

// ── 下载落到临时目录，别污染用户的「下载」文件夹 ──
const dlDir = path.join(os.tmpdir(), 'dsh-e2e-video-dl');
await rm(dlDir, { recursive: true, force: true });
fs.mkdirSync(dlDir, { recursive: true });

console.log('\n[1] 识别扩展并打开侧栏页');
const extId = await findExtensionId({ base: BASE, dist: DIST_DIR, cdp, list });
ok('找到扩展', !!extId, extId || '(SW 休眠且 loadUnpacked 失败)');
if (!extId) process.exit(1);

const ver = await (await fetch(`${BASE}/json/version`)).json();
const browser = cdp(ver.webSocketDebuggerUrl);
await browser.open();
// 注意：这个连接必须在测试期间保持打开，否则下载策略会被重置回默认目录
await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir }).catch(() => {});

const { pp } = await openPanelPage({ base: BASE, extId, cdp, list, newPage });
const ready = await pp.evalAsync('return !!window.__APP__ && Array.isArray(window.__APP__.host.tools);');
ok('侧栏运行时已就绪', ready === true);
await pp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir }).catch(() => {});

const youtubeTabs = async () =>
  (await list()).filter((t) => t.type === 'page' && /^https:\/\/(www\.|m\.)?youtube\.com\//.test(t.url)).length;

/** 在扩展页里直接调用产品工具（跟模型走的是同一条 run()） */
const callTool = (toolName, args) => pp.evalAsync(`
  const tool = window.__APP__.host.tools.find((t) => t.name === ${JSON.stringify(toolName)});
  try { return { ok: true, text: String(await tool.run(${JSON.stringify(args)})) }; }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
`);

/** YouTube 限流会让工具报「接口抖动」——这不是被测代码的问题，等一会儿重试一次 */
const isTransient = (r) => !r.ok && /接口抖动|限流/.test(r.error || '');
const withRetry = async (what, fn) => {
  let r = await fn();
  if (isTransient(r)) {
    console.log(`      （${what} 撞到 YouTube 限流，等 15s 重试一次）`);
    await sleep(15000);
    r = await fn();
  }
  return r;
};

console.log('\n[2] 工具注册');
const toolInfo = await pp.evalAsync(`
  const names = window.__APP__.host.tools.map((t) => t.name);
  const v = window.__APP__.host.tools.find((t) => t.name === 'video_transcript');
  return { hasTranscript: names.includes('video_transcript'), hasNote: names.includes('video_note'), descHasCaption: /字幕/.test((v && v.description) || '') };
`);
ok('video_transcript / video_note 都在工具表里', toolInfo.hasTranscript && toolInfo.hasNote);
ok('工具描述里写清「只支持有字幕」', toolInfo.descHasCaption === true);

console.log('\n[3] 有字幕的视频：video_transcript');
const before = await youtubeTabs();
const t0 = Date.now();
const tr = await withRetry('video_transcript', () => callTool('video_transcript', { url: `https://www.youtube.com/watch?v=${CAPTIONED}`, limit: 5 }));
const ms = Date.now() - t0;
ok('调用成功', tr.ok, tr.error || '');
ok('返回带标题/频道/时长', !!tr.text && /标题：/.test(tr.text) && /时长：\d/.test(tr.text), (tr.text || '').split('\n')[0]);
ok('标明实际语言与段数', /字幕：en（manual）\s*·\s*共 \d+ 段/.test(tr.text || ''), ((tr.text || '').split('\n')[1] || ''));
const tsLines = (tr.text || '').split('\n').filter((l) => /^\[\d+:\d{2}\] /.test(l));
ok('返回 5 段带时间戳的字幕', tsLines.length === 5, tsLines[0] || '(没有时间戳行)');
ok('还有剩余段数提示', /还有 \d+ 段，用 offset=5 继续/.test(tr.text || ''));
ok('实体已按浏览器渲染解两层（不残留 &gt; / &lt;）', !/&gt;|&lt;/.test(tr.text || ''), (tr.text || '').match(/&(gt|lt);/) ? '有残留' : '');
console.log(`      耗时 ${ms}ms`);

console.log('\n[3b] 用户已经开着 youtube 页时：复用，不新开、也不关掉他的');
const seed = await newPage('https://www.youtube.com/');
await sleep(2500);
const beforeReuse = await youtubeTabs();
const reuse = await withRetry('复用标签页', () => callTool('video_transcript', { url: CAPTIONED, limit: 2 }));
await sleep(400);
const afterReuse = await youtubeTabs();
ok('复用已有标签页时调用成功', reuse.ok, (reuse.text || '').split('\n')[1] || reuse.error);
ok('没有新开 youtube 标签页', afterReuse === beforeReuse, `${beforeReuse} → ${afterReuse}`);
await fetch(`${BASE}/json/close/${seed.id}`).catch(() => {});

console.log('\n[4] 语言选择：lang=zh');
const zh = await withRetry('lang=zh', () => callTool('video_transcript', { url: CAPTIONED, lang: 'zh', limit: 2 }));
ok('指定中文能命中区域变体', zh.ok && /字幕：zh-CN（/.test(zh.text || ''), ((zh.text || '').split('\n')[1] || zh.error));

console.log('\n[5] strict：找不到的语言要报错而不是回退');
const strict = await withRetry('strict', () => callTool('video_transcript', { url: CAPTIONED, lang: 'sw', strict: true }));
ok('strict 下报错', strict.ok === false && /没有匹配/.test(strict.error), (strict.error || '').slice(0, 120));
ok('错误里给出可选语言', /现有：/.test(strict.error || ''), (strict.error || '').slice(0, 140));

console.log('\n[6] video_note：生成并下载 .md');
const note = await withRetry('video_note', () => callTool('video_note', { url: CAPTIONED }));
ok('调用成功并报告已保存', note.ok && /已保存笔记：.+\.md/.test(note.text || ''), (note.text || '').split('\n')[0] || note.error);
ok('预览里是 frontmatter 开头', /预览（前 900 字符）：\n---\ntitle: /s.test(note.text || '') && /video_id: "8aGhZQkoFbQ"/.test(note.text || ''));
ok('报告了分段数与字符数', /分段：\d+ · 字符：\d+/.test(note.text || ''), ((note.text || '').split('\n')[1] || ''));

await sleep(1500);
const files = (await readdir(dlDir)).filter((f) => f.endsWith('.md'));
ok('文件真的落盘了', files.length >= 1, files.join(', ') || '(下载目录空)');
if (files.length) {
  const content = fs.readFileSync(path.join(dlDir, files[0]), 'utf8');
  ok('文件含完整 frontmatter', content.startsWith('---\n') && content.includes('caption_type: "manual"') && content.includes('language: "en"'));
  ok('时长用人类可读格式', /duration: "26m \d+s"/.test(content), (/duration: "[^"]+"/.exec(content) || [])[0] || '');
  ok('文件含逐段时间戳链接', /\[\d+:\d{2}\]\(https:\/\/www\.youtube\.com\/watch\?v=8aGhZQkoFbQ&t=\d+s\) /.test(content));
  const segCount = Number((/segment_count: (\d+)/.exec(content) || [])[1]);
  const lineCount = content.split('\n').filter((l) => /^\[\d+(:\d{2}){1,2}\]\(/.test(l)).length;
  ok('分段数与 frontmatter 对得上', segCount === lineCount, `segment_count=${segCount} 行数=${lineCount}`);
  console.log('      文件：' + files[0] + '（' + content.length + ' 字符）');
}

console.log('\n[7] 无字幕的视频：要清楚报错，不许瞎编');
const none = await withRetry('无字幕视频', () => callTool('video_note', { url: NO_CAPTION }));
ok('无字幕时抛错', none.ok === false, (none.error || '').slice(0, 100));
ok('错误说明「没有字幕轨道」并要求转写', /没有字幕轨道/.test(none.error || '') && /转写/.test(none.error || ''));

console.log('\n[8] 非 YouTube 链接');
const other = await callTool('video_transcript', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' });
ok('非 YouTube 直接拒绝', other.ok === false && /不是 YouTube 链接/.test(other.error || ''), (other.error || '').slice(0, 90));

console.log('\n[9] 后台标签页用完要收掉');
await sleep(600);
const after = await youtubeTabs();
ok('没有留下后台 youtube 标签页', after <= before, `before=${before} after=${after}`);

browser.ws.close();
await rm(dlDir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

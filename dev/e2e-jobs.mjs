// dev/e2e-jobs.mjs — 真 Edge 侧栏：后台任务 dialog（列表/筛选/加载更多/保存/重试/重开）
// 前置：dev/build.mjs；Edge 已由 dev/start-edge.ps1 起在调试端口；扩展由 Extensions.loadUnpacked 装载。
// 用法: node dev/e2e-jobs.mjs [port]   （默认 9333）
//
// 本地 mock 后端承载 101 条任务；判据来自页面 DOM、NOTES_STORE、chrome.downloads 与 mock 请求，不靠自述。
import http from 'node:http';
import { findExtensionId, openPanelPage, DIST_DIR } from './ext-id.mjs';

const PORT = Number(process.argv[2] || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = () => fetch(`${BASE}/json/list`).then((r) => r.json());
const TOKEN = 'tok-e2e-jobs';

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
    setTimeout(() => rej(new Error('rpc timeout: ' + method)), 20000);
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

/* ── 本地 mock 后端（101 条任务）──────────────────────────────────────────── */
const jobId = (i) => i.toString(16).padStart(32, '0');
const jobs = Array.from({ length: 101 }, (_, i) => ({
  id: jobId(i),
  status: i === 1 ? 'failed' : 'done',
  kind: i === 0 || i === 1 ? 'transcribe' : 'transcribe',
  lang: 'zh',
  label: i === 0 ? '保存测试' : i === 1 ? '重试测试' : '任务 ' + i,
  source_host: 'www.douyin.com',
  request_id: 'e2e-' + i,
  created_at: 1760000000 + i,
  started_at: 1760000001 + i,
  finished_at: i === 1 ? null : 1760000010 + i,
  elapsed_ms: i === 1 ? null : 9000,
  attempts: 1,
  segments: i === 0
    ? [{ start: 0, end: 1, text: 'e2e-seg-0' }, { start: 1, end: 2, text: 'e2e-seg-1' }, { start: 2, end: 3, text: 'e2e-seg-2' }]
    : (i === 1 ? null : [{ start: 0, end: 1, text: 'seg-' + i }]),
  ocr_segments: null,
  screenshots: null,
  error: i === 1 ? 'boom' : null,
  resumable: i === 1,
}));
const submissions = [];
function summary(j) {
  return {
    id: j.id, status: j.status, kind: j.kind, lang: j.lang, language: null,
    source_host: j.source_host, created_at: j.created_at, started_at: j.started_at,
    finished_at: j.finished_at, error: j.error, queue_ms: null, elapsed_ms: j.elapsed_ms,
    label: j.label, request_id: j.request_id, attempts: j.attempts,
    resumable: j.resumable,
    segments_count: Array.isArray(j.segments) ? j.segments.length : 0,
    ocr_segments_count: 0, screenshots_count: 0,
  };
}
function full(j) {
  return {
    id: j.id, status: j.status, kind: j.kind, lang: j.lang, language: null,
    source_host: j.source_host, created_at: j.created_at, started_at: j.started_at,
    finished_at: j.finished_at, error: j.error, queue_ms: null, elapsed_ms: j.elapsed_ms,
    label: j.label, request_id: j.request_id, attempts: j.attempts,
    resumable: j.resumable, segments: j.segments,
    ocr_segments: j.ocr_segments, screenshots: j.screenshots,
  };
}
function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const path = url.pathname;
  const query = Object.fromEntries(url.searchParams.entries());
  let body = null;
  if (req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    try { body = raw ? JSON.parse(raw) : null; } catch (_) { body = null; }
  }
  submissions.push({ method: req.method, path, query, body });
  if (path.startsWith('/v1/') && req.headers.authorization !== 'Bearer ' + TOKEN) {
    send(res, 401, { detail: 'unauthorized' });
    return;
  }
  if (path === '/healthz') { send(res, 200, { ok: true, browser: false }); return; }
  if (path === '/v1/jobs' && req.method === 'GET') {
    let rows = jobs.slice();
    if (query.status) rows = rows.filter((j) => j.status === query.status);
    const total = rows.length;
    const limit = Math.max(1, Number(query.limit) || 50);
    const offset = Math.max(0, Number(query.offset) || 0);
    const page = rows.slice(offset, offset + limit);
    send(res, 200, { jobs: page.map(summary), total, limit, offset, has_more: offset + page.length < total });
    return;
  }
  const m = /^\/v1\/jobs\/([^/]+)(\/retry)?$/.exec(path);
  if (m) {
    const job = jobs.find((j) => j.id === decodeURIComponent(m[1]));
    if (!job) { send(res, 404, { detail: 'not_found' }); return; }
    if (m[2] && req.method === 'POST') {
      if (job.status === 'failed' && job.resumable) {
        job.status = 'queued';
        send(res, 202, { job_id: job.id, status: 'queued', requeued: true });
      } else {
        send(res, 202, { job_id: job.id, status: job.status, requeued: false });
      }
      return;
    }
    if (req.method === 'GET') {
      const out = full(job);
      if (query.segments_limit != null) {
        const arr = Array.isArray(job.segments) ? job.segments : [];
        const limit = Math.max(1, Number(query.segments_limit) || 50);
        const offset = Math.max(0, Number(query.segments_offset) || 0);
        const page = arr.slice(offset, offset + limit);
        out.segments = page;
        out.result_part = 'segments';
        out.result_total = arr.length;
        out.result_offset = offset;
        out.result_limit = limit;
        out.result_has_more = offset + page.length < arr.length;
      }
      send(res, 200, out);
      return;
    }
  }
  send(res, 404, { detail: 'not_found' });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BACKEND = 'http://127.0.0.1:' + server.address().port;

/* ── 辅助 ─────────────────────────────────────────────────────────────────── */
async function waitExpr(pp, expr, tries = 80, delay = 150) {
  for (let i = 0; i < tries; i++) {
    const v = await pp.evalAsync(expr).catch(() => false);
    if (v) return true;
    await sleep(delay);
  }
  return false;
}
async function openPanel(extId) {
  const { target, pp } = await openPanelPage({ base: BASE, extId, cdp, list, newPage });
  await waitExpr(pp, 'return !!(window.__APP__ && window.__APP__.openJobs)');
  await pp.evalAsync(`
    window.__e2eErrors = [];
    if (!window.__e2eHooked) {
      window.__e2eHooked = true;
      window.addEventListener('error', (e) => window.__e2eErrors.push('error: ' + (e && e.message)));
      window.addEventListener('unhandledrejection', (e) => window.__e2eErrors.push('rejection: ' + String((e && e.reason && e.reason.message) || (e && e.reason))));
      const original = console.error;
      console.error = (...args) => {
        window.__e2eErrors.push('console.error: ' + args.map(String).join(' '));
        return original.apply(console, args);
      };
    }
    return true;
  `);
  return { target, pp };
}
async function setSettings(pp, patch) {
  return pp.evalAsync(`
    const cur = await chrome.storage.local.get(['settings']);
    await chrome.storage.local.set({ settings: Object.assign({}, cur.settings || {}, ${JSON.stringify(patch)}) });
    return true;
  `);
}

try {
  console.log('\n[0] 识别扩展');
  const extId = await findExtensionId({ base: BASE, dist: DIST_DIR, cdp, list });
  ok('找到扩展 id', !!extId, extId || '(未找到)');
  if (!extId) throw new Error('扩展未加载');

  console.log('\n[1] 写入测试后端配置（先开一个扩展页写 storage，再开干净的）');
  const first = await openPanel(extId);
  await first.pp.evalAsync(`
    const cur = await chrome.storage.local.get(['settings']);
    await chrome.storage.local.set({ settings: Object.assign({}, cur.settings || {}, {
      apiKey: 'sk-e2e-not-used',
      douyinBackend: ${JSON.stringify(BACKEND)},
      douyinToken: ${JSON.stringify(TOKEN)}
    }) });
    return true;
  `);
  try { first.pp.ws.close(); } catch (_) {}

  const { target, pp } = await openPanel(extId);
  const cfg = await pp.evalAsync(`return { base: window.__APP__.S.settings.douyinBackend, token: window.__APP__.S.settings.douyinToken };`);
  ok('侧栏读到测试后端配置', cfg.base === BACKEND && cfg.token === TOKEN, JSON.stringify(cfg));

  console.log('\n[2] 打开后台任务 dialog：首屏 100 条 + 加载更多');
  await pp.evalAsync('window.__APP__.openJobs(); return true;');
  ok('首屏 100 条', await waitExpr(pp, "return document.querySelectorAll('#jobList .job-row').length === 100"),
    String(await pp.evalAsync("return document.querySelectorAll('#jobList .job-row').length")));
  const meta1 = await pp.evalAsync("return { open: document.querySelector('#jobs').open, count: document.querySelector('#jobCount').textContent, more: !document.querySelector('#jobMore').hidden };");
  ok('dialog 打开、计数 101、加载更多可见', meta1.open === true && meta1.count.includes('101') && meta1.more === true, JSON.stringify(meta1));
  const firstRow = await pp.evalAsync("return (document.querySelector('#jobList .job-row') || {}).textContent || ''");
  ok('列表行显示状态/来源/段数/耗时/时间',
    ['完成', '来源', '逐字稿', '耗时', '创建', '任务 ID'].every((x) => firstRow.includes(x)),
    firstRow.slice(0, 220));

  console.log('\n[3] 状态筛选');
  await pp.evalAsync("const s = document.querySelector('#jobFilter'); s.value = 'failed'; s.dispatchEvent(new Event('change', { bubbles: true })); return true;");
  ok('筛选 failed 后只剩 1 条', await waitExpr(pp, "return document.querySelectorAll('#jobList .job-row').length === 1"),
    String(await pp.evalAsync("return document.querySelectorAll('#jobList .job-row').length")));
  ok('筛选结果是重试测试', /重试测试/.test(await pp.evalAsync("return document.querySelector('#jobList').textContent")));
  await pp.evalAsync("const s = document.querySelector('#jobFilter'); s.value = ''; s.dispatchEvent(new Event('change', { bubbles: true })); return true;");
  ok('清空筛选恢复 100 条', await waitExpr(pp, "return document.querySelectorAll('#jobList .job-row').length === 100"));

  await pp.evalAsync("document.querySelector('#jobMore').click(); return true;");
  ok('加载更多后 101 条且按钮隐藏',
    await waitExpr(pp, "return document.querySelectorAll('#jobList .job-row').length === 101 && document.querySelector('#jobMore').hidden === true"));

  console.log('\n[4] 保存完成的任务（下载 + 笔记库）');
  const clicked = await pp.evalAsync(`
    const rows = Array.from(document.querySelectorAll('#jobList .job-row'));
    const row = rows.find((r) => r.textContent.includes('保存测试'));
    const btn = row && Array.from(row.querySelectorAll('button')).find((b) => b.textContent === '保存');
    if (!btn) return false;
    btn.click();
    return true;
  `);
  ok('点击了保存按钮', clicked === true);
  let note = null;
  for (let i = 0; i < 50; i++) {
    note = await pp.evalAsync(`
      if (!window.NOTES_STORE) return null;
      const rows = await window.NOTES_STORE.list();
      const hit = rows.find((n) => String(n.filename || '').includes('保存测试'));
      return hit ? { filename: hit.filename, title: hit.title, text: String(hit.content || '') } : null;
    `).catch(() => null);
    if (note) break;
    await sleep(200);
  }
  ok('笔记库写入结果', !!note && note.text.includes('e2e-seg-0') && note.text.includes('e2e-seg-2'),
    note ? note.filename : '(未入库)');
  let download = null;
  for (let i = 0; i < 25; i++) {
    download = await pp.evalAsync(`
      const rows = await chrome.downloads.search({});
      return rows.some((d) => String(d.filename || '').includes('保存测试')) ? 'ok' : null;
    `).catch(() => null);
    if (download) break;
    await sleep(200);
  }
  ok('chrome.downloads 有保存文件', download === 'ok');

  console.log('\n[5] 重试失败任务（复用同一 job）');
  const retryClicked = await pp.evalAsync(`
    const rows = Array.from(document.querySelectorAll('#jobList .job-row'));
    const row = rows.find((r) => r.textContent.includes('重试测试'));
    const btn = row && Array.from(row.querySelectorAll('button')).find((b) => b.textContent === '重试');
    if (!btn) return false;
    btn.click();
    return true;
  `);
  ok('点击了重试按钮', retryClicked === true);
  ok('mock 后端收到 /retry', await (async () => {
    for (let i = 0; i < 40; i++) {
      if (submissions.some((x) => x.method === 'POST' && x.path.endsWith('/retry'))) return true;
      await sleep(100);
    }
    return false;
  })());
  ok('列表刷新后该任务变为排队',
    await waitExpr(pp, "const rows=Array.from(document.querySelectorAll('#jobList .job-row')); const row=rows.find((r)=>r.textContent.includes('重试测试')); return !!row && row.textContent.includes('排队') && !Array.from(row.querySelectorAll('button')).some((b)=>b.textContent==='重试');"));

  console.log('\n[6] 关闭并重开侧栏：同一任务仍能看到（后端事实源）');
  await fetch(`${BASE}/json/close/${target.id}`).catch(() => {});
  await sleep(500);
  const reopened = await openPanel(extId);
  await reopened.pp.evalAsync('window.__APP__.openJobs(); return true;');
  ok('重开后列表仍有 100 条', await waitExpr(reopened.pp, "return document.querySelectorAll('#jobList .job-row').length === 100"));
  ok('重开后仍能看到保存测试', /保存测试/.test(await reopened.pp.evalAsync("return document.querySelector('#jobList').textContent")));
  ok('重开后可继续加载更多',
    await (async () => {
      await reopened.pp.evalAsync("document.querySelector('#jobMore').click(); return true;").catch(() => {});
      return waitExpr(reopened.pp, "return document.querySelectorAll('#jobList .job-row').length === 101");
    })());

  console.log('\n[7] 页面无未捕获异常 / console.error');
  const errors = await reopened.pp.evalAsync('return Array.isArray(window.__e2eErrors) ? window.__e2eErrors : ["missing handler"]');
  ok('无未捕获异常/console.error', Array.isArray(errors) && errors.length === 0, JSON.stringify(errors).slice(0, 300));

  console.log('\n[8] 未配置 token / 后端不可达：明确错误，不崩');
  await setSettings(reopened.pp, { douyinToken: '' });
  const noToken = await openPanel(extId);
  await noToken.pp.evalAsync('window.__APP__.openJobs(); return true;');
  ok('token 未配置 → 明确中文错误',
    await waitExpr(noToken.pp, "return /未配置/.test(document.querySelector('#jobList').textContent)"));
  await setSettings(noToken.pp, { douyinToken: TOKEN, douyinBackend: 'http://127.0.0.1:1' });
  const down = await openPanel(extId);
  await down.pp.evalAsync('window.__APP__.openJobs(); return true;');
  ok('后端不可达 → 明确错误',
    await waitExpr(down.pp, "return /无法读取后台任务/.test(document.querySelector('#jobList').textContent)"));
  const downErrors = await down.pp.evalAsync('return Array.isArray(window.__e2eErrors) ? window.__e2eErrors : ["missing handler"]');
  ok('错误状态下仍无未捕获异常', Array.isArray(downErrors) && downErrors.length === 0, JSON.stringify(downErrors).slice(0, 300));
  try { down.pp.ws.close(); } catch (_) {}
} catch (err) {
  fail++;
  console.log('  ✗ 测试运行异常：' + String((err && err.stack) || err));
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

console.log('');
console.log(`${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

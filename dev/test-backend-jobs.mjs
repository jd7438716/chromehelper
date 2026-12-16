// dev/test-backend-jobs.mjs — 后台任务：后台提交 / 列表 / 分页 / 宿主保存 / 重试 / 健康检查
// 用法: node dev/test-backend-jobs.mjs
//
// 用本地 HTTP 服务器模拟 douyin-helper 的契约（不联网、不加载模型）。
// 覆盖：
//   [1] background 提交：立即返 jobId、不轮询、不开标签页/不注入/不录音
//   [2] request_id 幂等 + fresh 强制新任务 + 同批去重
//   [3] background 选项冲突 / 缺明确链接
//   [4] 健康检查：HTTP 失败/无 browser/不可达；失败不负缓存
//   [5] backend_jobs list / get 分页
//   [6] save：453 段完整保存（分页拉全、正文不进模型）、失败/空结果拒绝
//   [7] OCR 保存 + retry
//   [8] 旧后端 404 降级 / token 不泄露 / UI 接线静态守卫
import http from 'node:http';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};
const eq = (name, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  if (good) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)); }
};

const TOKEN = 'tok-test-secret-123';
const ID1 = '7300000000000000001';
const ID2 = '7300000000000000002';
const LONG = 'a'.repeat(32);
const OCR = 'b'.repeat(32);
const FAILED = 'c'.repeat(32);
const EMPTY = 'd'.repeat(32);
const RETRY = 'e'.repeat(32);
const BIG = 'f'.repeat(32);
const BILI = '1'.repeat(32);
const YT = '2'.repeat(32);

const segs = (n) => Array.from({ length: n }, (_, i) => ({ start: i, end: i + 1, text: 't' + i }));

const longJob = {
  id: LONG, status: 'done', kind: 'transcribe', lang: 'zh', label: '长视频',
  source_host: 'www.douyin.com', request_id: 'fixed-long',
  created_at: 1760000000, started_at: 1760000001, finished_at: 1760000010,
  elapsed_ms: 9000, attempts: 1, segments: segs(453), ocr_segments: null, screenshots: null,
  error: null, resumable: false,
};
const ocrJob = {
  id: OCR, status: 'done', kind: 'ocr', lang: 'zh', label: '画面任务',
  source_host: 'www.douyin.com', request_id: 'fixed-ocr',
  created_at: 1760000000, started_at: 1760000001, finished_at: 1760000010,
  elapsed_ms: 9000, attempts: 1, segments: null,
  ocr_segments: [{ start: 0, end: 1, text: '画面0' }, { start: 1, end: 2, text: '画面1' }],
  screenshots: [
    { t: 0, url: `/assets/${OCR}/00000.jpg`, text: '画面0' },
    { t: 1, url: `/assets/${OCR}/00001.jpg`, text: '画面1' },
  ],
  error: null, resumable: false,
};
const failedJob = {
  id: FAILED, status: 'failed', kind: 'transcribe', lang: 'zh', label: '失败任务',
  source_host: 'www.douyin.com', request_id: 'fixed-failed',
  created_at: 1760000000, started_at: 1760000001, finished_at: 1760000010,
  elapsed_ms: 9000, attempts: 1, segments: null, ocr_segments: null, screenshots: null,
  error: 'boom', resumable: true,
};
const emptyJob = {
  id: EMPTY, status: 'done', kind: 'transcribe', lang: 'zh', label: '空任务',
  source_host: 'www.douyin.com', request_id: 'fixed-empty',
  created_at: 1760000000, started_at: 1760000001, finished_at: 1760000010,
  elapsed_ms: 9000, attempts: 1, segments: [], ocr_segments: null, screenshots: null,
  error: null, resumable: false,
};
const retryJob = {
  id: RETRY, status: 'failed', kind: 'transcribe', lang: 'zh', label: '可重试',
  source_host: 'www.douyin.com', request_id: 'fixed-retry',
  created_at: 1760000000, started_at: 1760000001, finished_at: 1760000010,
  elapsed_ms: 9000, attempts: 1, segments: null, ocr_segments: null, screenshots: null,
  error: 'boom', resumable: true,
};
const bigJob = {
  id: BIG, status: 'done', kind: 'transcribe', lang: 'zh', label: '长文本',
  source_host: 'www.douyin.com', request_id: 'fixed-big',
  created_at: 1760000000, started_at: 1760000001, finished_at: 1760000010,
  elapsed_ms: 9000, attempts: 1,
  segments: Array.from({ length: 60 }, (_, i) => ({ start: i, end: i + 1, text: 'x'.repeat(300) })),
  ocr_segments: null, screenshots: null, error: null, resumable: false,
};
const biliJob = {
  id: BILI, status: 'done', kind: 'transcribe', lang: 'zh', label: 'B站测试',
  source_host: 'www.bilibili.com', request_id: 'fixed-bili',
  created_at: 1760000000, started_at: 1760000001, finished_at: 1760000010,
  elapsed_ms: 9000, attempts: 1, segments: [{ start: 0, end: 1, text: 'bili' }],
  ocr_segments: null, screenshots: null, error: null, resumable: false,
};
const ytJob = {
  id: YT, status: 'done', kind: 'transcribe', lang: 'en', label: 'YouTube测试',
  source_host: 'www.youtube.com', request_id: 'fixed-yt',
  created_at: 1760000000, started_at: 1760000001, finished_at: 1760000010,
  elapsed_ms: 9000, attempts: 1, segments: [{ start: 0, end: 1, text: 'yt' }],
  ocr_segments: null, screenshots: null, error: null, resumable: false,
};

const jobs = new Map([longJob, ocrJob, failedJob, emptyJob, retryJob, bigJob, biliJob, ytJob].map((j) => [j.id, j]));
const byRequest = new Map();
const srvState = {
  health: { status: 200, body: { ok: true, browser: true } },
  requests: [],
  created: 0,
  nextJob: 1,
  oldBackend: false,
};

function summary(j) {
  return {
    id: j.id,
    status: j.status,
    kind: j.kind,
    lang: j.lang,
    language: j.language || null,
    source_host: j.source_host,
    created_at: j.created_at,
    started_at: j.started_at,
    finished_at: j.finished_at,
    error: j.error,
    queue_ms: j.queue_ms || null,
    elapsed_ms: j.elapsed_ms,
    label: j.label || '',
    request_id: j.request_id || '',
    attempts: j.attempts || 0,
    resumable: j.resumable === true,
    segments_count: Array.isArray(j.segments) ? j.segments.length : 0,
    ocr_segments_count: Array.isArray(j.ocr_segments) ? j.ocr_segments.length : 0,
    screenshots_count: Array.isArray(j.screenshots) ? j.screenshots.length : 0,
  };
}
function publicFull(j) {
  return {
    id: j.id, status: j.status, kind: j.kind, lang: j.lang, language: j.language || null,
    source_host: j.source_host, created_at: j.created_at, started_at: j.started_at,
    finished_at: j.finished_at, elapsed_ms: j.elapsed_ms, queue_ms: j.queue_ms || null,
    label: j.label || '', request_id: j.request_id || '', attempts: j.attempts || 0,
    resumable: j.resumable === true, segments: j.segments,
    ocr_segments: j.ocr_segments, screenshots: j.screenshots, error: j.error,
  };
}
function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : null); } catch (_) { resolve(null); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const path = url.pathname;
  const query = Object.fromEntries(url.searchParams.entries());
  const body = req.method === 'POST' ? await readJson(req) : null;
  srvState.requests.push({
    method: req.method, path, query, body,
    auth: req.headers.authorization || '',
  });
  if (path.startsWith('/v1/') && req.headers.authorization !== 'Bearer ' + TOKEN) {
    send(res, 401, { detail: 'unauthorized' });
    return;
  }
  if (path === '/healthz') {
    if (srvState.health.hang) {
      // 模拟健康检查超时：不返回响应，让宿主的 6 秒 fetchJson 预算触发。
      setTimeout(() => { try { res.destroy(); } catch (_) {} }, 8000);
      return;
    }
    send(res, srvState.health.status, srvState.health.body);
    return;
  }
  if (path === '/v1/transcribe' && req.method === 'POST') {
    const rid = String((body && body.request_id) || '');
    if (rid && byRequest.has(rid)) {
      const old = byRequest.get(rid);
      send(res, 202, { jobId: old.id, status: old.status, deduplicated: true });
      return;
    }
    const job = {
      id: 'job-' + srvState.nextJob++,
      status: 'queued',
      kind: 'transcribe',
      lang: (body && body.lang) || 'zh',
      label: (body && body.label) || '',
      source_host: 'www.douyin.com',
      request_id: rid,
      created_at: 1760000100,
      segments: [],
      ocr_segments: null,
      screenshots: null,
      error: null,
      resumable: true,
    };
    jobs.set(job.id, job);
    if (rid) byRequest.set(rid, job);
    srvState.created++;
    send(res, 202, { jobId: job.id, status: job.status });
    return;
  }
  if (path === '/v1/jobs' && req.method === 'GET') {
    if (srvState.oldBackend) { send(res, 404, { detail: 'not_found' }); return; }
    let rows = [...jobs.values()];
    if (query.status) rows = rows.filter((j) => j.status === query.status);
    if (query.kind) rows = rows.filter((j) => j.kind === query.kind);
    if (query.request_id) rows = rows.filter((j) => j.request_id === query.request_id);
    const total = rows.length;
    const limit = Math.max(1, Number(query.limit) || 50);
    const offset = Math.max(0, Number(query.offset) || 0);
    const page = rows.slice(offset, offset + limit);
    send(res, 200, {
      jobs: page.map(summary), total, limit, offset, has_more: offset + page.length < total,
    });
    return;
  }
  const m = /^\/v1\/jobs\/([^/]+)(\/retry)?$/.exec(path);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const job = jobs.get(id);
    if (!job) { send(res, 404, { detail: 'not_found' }); return; }
    if (m[2] && req.method === 'POST') {
      if (!srvState.oldBackend && job.status === 'failed') {
        if (job.resumable !== true) {
          send(res, 409, { detail: 'not_resumable' });
          return;
        }
        job.status = 'queued';
        send(res, 202, { job_id: id, status: 'queued', requeued: true });
        return;
      }
      send(res, 202, { job_id: id, status: job.status, requeued: false });
      return;
    }
    if (req.method === 'GET') {
      const out = publicFull(job);
      const limitRaw = query.segments_limit;
      if (limitRaw != null) {
        const part = job.kind === 'ocr' ? 'ocr_segments' : 'segments';
        const arr = Array.isArray(job[part]) ? job[part] : [];
        const limit = Math.max(1, Number(limitRaw) || 50);
        const offset = Math.max(0, Number(query.segments_offset) || 0);
        const page = arr.slice(offset, offset + limit);
        out[part] = page;
        out.result_part = part;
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
const PORT = server.address().port;
const BASE = 'http://127.0.0.1:' + PORT;

const [douyinCode, pageCode, hostCode] = await Promise.all([
  readFile('lib/douyin.js', 'utf8'),
  readFile('lib/page-fns.js', 'utf8'),
  readFile('lib/host-chrome.js', 'utf8'),
]);

function makeEnv(base, token) {
  const chromeCalls = { tabs: 0, inject: 0 };
  const chromeStub = {
    tabs: {
      query: async () => { chromeCalls.tabs++; return []; },
      get: async () => { chromeCalls.tabs++; return null; },
      create: async () => { chromeCalls.tabs++; return { id: 1 }; },
      update: async () => { chromeCalls.tabs++; return {}; },
      remove: async () => { chromeCalls.tabs++; return {}; },
    },
    scripting: { executeScript: async () => { chromeCalls.inject++; return []; } },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    runtime: { getManifest: () => ({ version: 'test' }), getURL: (p) => p },
  };
  const state = { notes: [], sleeps: [] };
  const s = {
    console, URL, setTimeout, clearTimeout, AbortController,
    fetch: (u, i) => fetch(u, i),
    chrome: chromeStub, Blob, FormData, atob,
  };
  s.globalThis = s;
  vm.createContext(s);
  vm.runInContext(douyinCode, s);
  vm.runInContext(pageCode, s);
  vm.runInContext(hostCode, s);
  const host = s.CHROME_HOST.makeHost({
    getDouyinBackend: () => ({ base, token }),
    saveNote: (text, name, meta) => { state.notes.push({ text, name, meta }); },
    sleep: async (ms) => { state.sleeps.push(ms); },
    now: () => Date.now(),
    onLog: () => {},
    getSettings: () => ({}),
  });
  return { host, state, chromeCalls, s };
}

async function runTool(env, name, input) {
  const t = env.host.tools.find((x) => x.name === name);
  if (!t) return { ok: false, msg: '工具未注册：' + name };
  try {
    return { ok: true, out: await t.run(input || {}, {}) };
  } catch (err) {
    return { ok: false, msg: String((err && err.message) || err) };
  }
}

const healthCount = () => srvState.requests.filter((r) => r.path === '/healthz').length;
const postCount = () => srvState.requests.filter((r) => r.path === '/v1/transcribe' && r.method === 'POST').length;

/* ── [1] background 提交 ─────────────────────────────────────────────────── */
console.log('[1] background：立即返回、不轮询、不碰本机');
const env = makeEnv(BASE, TOKEN);
{
  const r = await runTool(env, 'douyin_transcript', { background: true, url: ID1, label: '标题一', record: true });
  ok('返回已受理', r.ok === true && /已受理/.test(String(r.out || '')), String(r.out || r.msg).slice(0, 120));
  ok('含 jobId', /jobId=job-\d+/.test(String(r.out || '')));
  const post = srvState.requests.find((x) => x.path === '/v1/transcribe' && x.method === 'POST');
  eq('body page_url', post && post.body.page_url, 'https://www.douyin.com/video/' + ID1);
  eq('确定性 request_id', post && post.body.request_id, 'douyin:transcript:page:' + ID1 + ':zh');
  eq('label', post && post.body.label, '标题一');
  eq('Authorization 头', post && post.auth, 'Bearer ' + TOKEN);
  eq('不轮询 /v1/jobs', srvState.requests.filter((x) => x.path.startsWith('/v1/jobs')).length, 0);
  eq('零 tabs', env.chromeCalls.tabs, 0);
  eq('零 inject', env.chromeCalls.inject, 0);
  eq('零 sleep', env.state.sleeps.length, 0);
}

/* ── [2] 幂等 / fresh / 同批去重 ─────────────────────────────────────────── */
console.log('[2] request_id 幂等 / fresh / 同批去重');
{
  const createdBefore = srvState.created;
  const r2 = await runTool(env, 'douyin_transcript', { background: true, url: ID1, label: '标题一', record: true });
  ok('重复提交复用已有任务', r2.ok === true && /复用已有任务/.test(String(r2.out || '')),
    String(r2.out || r2.msg).split('\n').slice(0, 4).join(' | '));
  eq('没有创建第二个 job', srvState.created, createdBefore);
  eq('同 request_id 只 POST 一次 job 创建路径（服务端去重）', postCount(), 2);

  const r3 = await runTool(env, 'douyin_transcript', { background: true, url: ID1, label: '标题一', fresh: true, record: true });
  ok('fresh:true 生成新 request_id / 新任务', r3.ok === true && srvState.created === createdBefore + 1);
  const lastPost = srvState.requests.filter((x) => x.path === '/v1/transcribe' && x.method === 'POST').pop();
  ok('fresh 的 request_id 带后缀', /:fresh:/.test(String(lastPost && lastPost.body.request_id)));

  const beforeBatch = srvState.created;
  const r4 = await runTool(env, 'douyin_transcript', {
    background: true,
    urls: ['https://www.douyin.com/video/' + ID2, ID2],
    labels: ['甲', '乙'],
  });
  ok('同批重复跳过 1', r4.ok === true && /批内重复跳过 1/.test(String(r4.out || '')),
    String(r4.out || r4.msg).split('\n').slice(0, 3).join(' | '));
  eq('同批只创建一个 job', srvState.created, beforeBatch + 1);
  eq('同批不碰标签页', env.chromeCalls.tabs, 0);
}

/* ── [2b] 超过 50 条 / 单条解析失败不影响同批 ─────────────────────────────── */
console.log('[2b] >50 提示 / 单条失败不拖垮同批');
{
  const over = await runTool(env, 'douyin_transcript', {
    background: true,
    urls: Array.from({ length: 51 }, () => ID1),
  });
  ok('超过 50 只提交前 50 且明确提示',
    over.ok === true && /单次后台提交最多 50 条/.test(String(over.out || ''))
    && /批内重复跳过 49/.test(String(over.out || '')),
    String(over.out || over.msg).split('\n').slice(0, 4).join(' | '));

  const mixed = await runTool(env, 'douyin_transcript', {
    background: true,
    urls: [ID2, 'not-a-douyin-link'],
    labels: ['可用', '坏链接'],
  });
  ok('单条解析失败不中断同批（1 成功 1 失败）',
    mixed.ok === true && /已受理 1/.test(String(mixed.out || ''))
    && /失败 1/.test(String(mixed.out || ''))
    && /not-a-douyin-link/.test(String(mixed.out || '')),
    String(mixed.out || mixed.msg).split('\n').slice(0, 4).join(' | '));
}

/* ── [3] background 选项冲突 / 缺明确链接 ───────────────────────────────── */
console.log('[3] background 选项冲突 / 缺链接');
{
  const before = srvState.requests.length;
  const a = await runTool(env, 'douyin_transcript', { background: true, url: ID1, engine: 'local' });
  ok('engine:local 冲突', a.ok === false && /engine/.test(a.msg), a.msg.slice(0, 120));
  const b = await runTool(env, 'douyin_transcript', { background: true, url: ID1, record: false });
  ok('record:false 冲突', b.ok === false && /record:false/.test(b.msg), b.msg.slice(0, 120));
  const c = await runTool(env, 'douyin_transcript', { background: true, url: ID1, segments: 2 });
  ok('segments>1 冲突', c.ok === false && /segments/.test(c.msg), c.msg.slice(0, 120));
  const d = await runTool(env, 'douyin_transcript', { background: true });
  ok('缺明确链接报错', d.ok === false && /明确的作品链接/.test(d.msg), d.msg.slice(0, 120));
  eq('冲突/缺链接零请求', srvState.requests.length, before);
}

/* ── [3b] 300 条：6 次 × 50 条的后台协议 ─────────────────────────────────── */
console.log('[3b] 300 条 = 6 × 50 条后台提交');
{
  const beforeCreated = srvState.created;
  const ids = Array.from(
    { length: 300 },
    (_, i) => '7' + (500000000000000000n + BigInt(i)).toString()
  );
  let accepted = 0;
  for (let round = 0; round < 6; round++) {
    const chunk = ids.slice(round * 50, (round + 1) * 50);
    const r = await runTool(env, 'douyin_transcript', {
      background: true,
      urls: chunk,
      concurrency: 10,
    });
    if (r.ok && /已受理 50/.test(String(r.out || ''))) accepted += 50;
  }
  eq('300 条全部被受理（6 × 50）', accepted, 300);
  eq('服务端创建 300 个 job', srvState.created, beforeCreated + 300);
  eq('300 条期间仍未碰标签页', env.chromeCalls.tabs, 0);
}

/* ── [4] 健康检查：失败不负缓存 / 无 browser / 不可达 ───────────────────── */
console.log('[4] 健康检查（失败不缓存 / no-browser / 不可达）');
{
  const env2 = makeEnv(BASE, TOKEN);
  srvState.health = { status: 503, body: { detail: 'down' } };
  const h0 = healthCount();
  const r = await runTool(env2, 'douyin_transcript', { background: true, url: ID1 });
  ok('HTTP 503 → 后端健康检查失败', r.ok === false && /后端健康检查失败（HTTP 503）/.test(r.msg), r.msg.slice(0, 140));
  srvState.health = { status: 200, body: { ok: true, browser: true } };
  const r2 = await runTool(env2, 'douyin_transcript', { background: true, url: ID1 });
  ok('失败后立刻恢复可重新探测并成功', r2.ok === true && healthCount() >= h0 + 2,
    'health=' + healthCount() + ' out=' + String(r2.out || r2.msg).slice(0, 80));

  const env3 = makeEnv(BASE, TOKEN);
  srvState.health = { status: 200, body: { ok: true, browser: false } };
  const r3 = await runTool(env3, 'douyin_transcript', { background: true, url: ID1 });
  ok('无 browser=true → 明确报错', r3.ok === false && /后端不支持页面取音/.test(r3.msg), r3.msg.slice(0, 140));
  srvState.health = { status: 200, body: { ok: true, browser: true } };
  const r4 = await runTool(env3, 'douyin_transcript', { background: true, url: ID1 });
  ok('no-browser 也不负缓存', r4.ok === true, String(r4.out || r4.msg).slice(0, 100));

  const dead = http.createServer();
  await new Promise((resolve) => dead.listen(0, '127.0.0.1', resolve));
  const deadPort = dead.address().port;
  await new Promise((resolve) => dead.close(resolve));
  const env4 = makeEnv('http://127.0.0.1:' + deadPort, TOKEN);
  const r5 = await runTool(env4, 'douyin_transcript', { background: true, url: ID1 });
  ok('端口关闭 → 报后端连不上', r5.ok === false && /后端连不上/.test(r5.msg), r5.msg.slice(0, 140));
  const r5b = await runTool(env4, 'douyin_transcript', { url: ID1, record: true, engine: 'backend' });
  ok('engine:backend 连不上 → 不再误报「未升级」',
    r5b.ok === false && /后端连不上/.test(r5b.msg) && !/未升级/.test(r5b.msg), r5b.msg.slice(0, 140));

  const env5 = makeEnv(BASE, TOKEN);
  srvState.health = { status: 200, body: { ok: true, browser: true }, hang: true };
  const r6 = await runTool(env5, 'douyin_transcript', { background: true, url: ID1 });
  ok('健康检查超时 → 明确报超时', r6.ok === false && /后端健康检查超时/.test(r6.msg), r6.msg.slice(0, 140));
  srvState.health = { status: 200, body: { ok: true, browser: true } };
}

/* ── [5] backend_jobs list / get ─────────────────────────────────────────── */
console.log('[5] backend_jobs 列表与分页读取');
{
  const r = await runTool(env, 'backend_jobs', { action: 'list', requestId: 'fixed-long', limit: 5, offset: 0 });
  ok('list 返回摘要', r.ok === true && /逐字稿 453 段/.test(String(r.out || '')),
    String(r.out || r.msg).slice(0, 160));
  const listReq = srvState.requests.filter((x) => x.path === '/v1/jobs' && x.method === 'GET').pop();
  eq('list 带 request_id / limit / offset', [listReq.query.request_id, listReq.query.limit, listReq.query.offset], ['fixed-long', '5', '0']);
  eq('list token 在 Authorization', listReq.auth, 'Bearer ' + TOKEN);
  ok('list 不输出正文（无 t0）', String(r.out || '').indexOf('t0') < 0);

  const g = await runTool(env, 'backend_jobs', { action: 'get', jobId: LONG, segmentsOffset: 1, segmentsLimit: 2 });
  ok('get 返回指定页', g.ok === true && /t1/.test(String(g.out || '')) && /t2/.test(String(g.out || ''))
    && !/t3\b/.test(String(g.out || '')), String(g.out || g.msg).slice(0, 160));
  ok('get 给出下一页提示', /还有下一页/.test(String(g.out || '')));
  const getReq = srvState.requests.filter((x) => x.path === '/v1/jobs/' + LONG && x.method === 'GET'
    && x.query.segments_limit).pop();
  eq('get 带分页参数', [getReq.query.segments_offset, getReq.query.segments_limit], ['1', '2']);

  const d = await runTool(env, 'backend_jobs', { action: 'get', jobId: LONG });
  ok('get 默认只取 50 段', /本页 50 \/ 共 453/.test(String(d.out || '')) && /还有下一页/.test(String(d.out || '')),
    String(d.out || d.msg).slice(0, 160));
  const dReq = srvState.requests.filter((x) => x.path === '/v1/jobs/' + LONG && x.method === 'GET'
    && x.query.segments_limit).pop();
  eq('get 默认请求 limit=50', dReq.query.segments_limit, '50');

  const m = await runTool(env, 'backend_jobs', { action: 'get', jobId: LONG, segmentsLimit: 9999 });
  ok('get limit 夹到上限 200', /本页 200 \/ 共 453/.test(String(m.out || '')));
  const mReq = srvState.requests.filter((x) => x.path === '/v1/jobs/' + LONG && x.method === 'GET'
    && x.query.segments_limit).pop();
  eq('get 上限请求 limit=200', mReq.query.segments_limit, '200');

  const t = await runTool(env, 'backend_jobs', { action: 'get', jobId: BIG });
  ok('get 输出超过 12000 字截断', /本页输出已截断/.test(String(t.out || ''))
    && String(t.out || '').length < 13000, 'len=' + String(t.out || '').length);
}

/* ── [6] save：453 段完整保存 + 拒绝失败/空结果 ─────────────────────────── */
console.log('[6] save：完整保存与拒绝空结果');
{
  const beforeNotes = env.state.notes.length;
  const reqStart = srvState.requests.length;
  const r = await runTool(env, 'backend_jobs', { action: 'save', jobId: LONG, tags: ['逐字稿', '测试'], filename: 'long.md' });
  ok('save 成功', r.ok === true && /已保存任务结果：long\.md/.test(String(r.out || ''))
    && /453 段逐字稿/.test(String(r.out || '')), String(r.out || r.msg).slice(0, 180));
  ok('工具输出不含正文', String(r.out || '').indexOf('t0') < 0);
  const note = env.state.notes[env.state.notes.length - 1];
  ok('笔记已写入宿主', env.state.notes.length === beforeNotes + 1 && note && note.name === 'long.md');
  ok('笔记包含首尾段', note && note.text.indexOf('t0') >= 0 && note.text.indexOf('t452') >= 0);
  ok('笔记 frontmatter 标明 task/job', note && /^job_id: /m.test(note.text) && /^segments: 453$/m.test(note.text));
  const pageReqs = srvState.requests.slice(reqStart).filter((x) => x.path === '/v1/jobs/' + LONG && x.method === 'GET'
    && x.query.segments_limit === '200');
  eq('完整保存按 200 段分页拉全', pageReqs.map((x) => x.query.segments_offset), ['0', '200', '400']);

  const a = await runTool(env, 'backend_jobs', { action: 'save', jobId: FAILED, tags: ['a', 'b'] });
  ok('失败任务拒绝保存', a.ok === false && /还没有完成/.test(a.msg), a.msg.slice(0, 120));
  const b = await runTool(env, 'backend_jobs', { action: 'save', jobId: EMPTY, tags: ['a', 'b'] });
  ok('0 段 done 任务拒绝冒充完整', b.ok === false && /没有逐字稿内容/.test(b.msg), b.msg.slice(0, 120));
  eq('拒绝时没有多写笔记', env.state.notes.length, beforeNotes + 1);
}

/* ── [7] OCR 保存 + retry ────────────────────────────────────────────────── */
console.log('[7] OCR 保存 / retry');
{
  const r = await runTool(env, 'backend_jobs', { action: 'save', jobId: OCR, tags: ['画面', '测试'] });
  ok('OCR 保存成功且摘要写画面段数', r.ok === true && /已保存任务结果/.test(String(r.out || ''))
    && /2 段画面文字 \/ 2 张截图/.test(String(r.out || '')), String(r.out || r.msg).slice(0, 160));
  const note = env.state.notes[env.state.notes.length - 1];
  ok('OCR 笔记含画面文字与截图', note && note.text.indexOf('## 画面文字') >= 0
    && note.text.indexOf('画面0') >= 0 && note.text.indexOf('## 截图') >= 0
    && note.text.indexOf('/assets/' + OCR + '/00000.jpg') >= 0);
  ok('OCR 截图 URL 绝对化', note && note.text.indexOf('http://127.0.0.1:' + PORT + '/assets/') >= 0);

  const retry = await runTool(env, 'backend_jobs', { action: 'retry', jobId: RETRY });
  ok('retry 复用 job 并重新排队', retry.ok === true && /已重新排队/.test(String(retry.out || '')),
    String(retry.out || retry.msg).slice(0, 160));
  const req = srvState.requests.filter((x) => x.method === 'POST' && x.path === '/v1/jobs/' + RETRY + '/retry').pop();
  ok('retry 是 POST 到 /retry', !!req);
}

/* ── [7b] 生产里已有的 B 站 / YouTube 任务也能取回与保存 ─────────────────── */
console.log('[7b] B 站 / YouTube 任务取回与保存');
{
  for (const [name, job, source] of [['B 站', biliJob, 'bilibili'], ['YouTube', ytJob, 'youtube']]) {
    const g = await runTool(env, 'backend_jobs', { action: 'get', jobId: job.id });
    ok(`${name} 任务可取回`, g.ok === true && /来源：/.test(String(g.out || '')),
      String(g.out || g.msg).slice(0, 100));
    const s = await runTool(env, 'backend_jobs', { action: 'save', jobId: job.id, tags: ['外部', '测试'] });
    const n = env.state.notes[env.state.notes.length - 1];
    ok(`${name} 任务保存到本平台来源`, s.ok === true && n && n.meta && n.meta.source === source,
      s.ok ? String(s.out).slice(0, 100) : s.msg.slice(0, 100));
  }
}

/* ── [8] 旧后端 404 / token 不泄露 / UI 接线 ────────────────────────────── */
console.log('[8] 旧后端降级 / token / UI 接线');
{
  srvState.oldBackend = true;
  const r = await runTool(env, 'backend_jobs', { action: 'list' });
  ok('旧后端无 /v1/jobs → 明确提示升级', r.ok === false && /后端版本过旧/.test(r.msg), r.msg.slice(0, 120));
  srvState.oldBackend = false;

  ok('所有请求都用了 Authorization，且 URL 不含 token',
    srvState.requests.filter((x) => x.path.startsWith('/v1/'))
      .every((x) => x.auth === 'Bearer ' + TOKEN && !JSON.stringify(x.query).includes(TOKEN)));
  ok('UI/工具输出与保存内容不含 token',
    env.state.notes.every((n) => n.text.indexOf(TOKEN) < 0));

  const timeoutTxt = env.s.DOUYIN.errorText('transcript-timeout');
  const ocrTimeoutTxt = env.s.DOUYIN.errorText('ocr-timeout');
  ok('超时文案指向后台任务且不再承诺「不会重复提交」',
    timeoutTxt.includes('后台任务') && !timeoutTxt.includes('不会重复提交')
    && ocrTimeoutTxt.includes('后台任务') && !ocrTimeoutTxt.includes('不会重复提交'),
    timeoutTxt.slice(0, 100));

  const [html, js, css] = await Promise.all([
    readFile('sidepanel.html', 'utf8'),
    readFile('sidepanel.js', 'utf8'),
    readFile('sidepanel.css', 'utf8'),
  ]);
  ok('侧栏有后台任务入口/dialog',
    html.includes('id="btnJobs"') && html.includes('id="jobs"')
    && html.includes('id="jobList"') && html.includes('id="jobFilter"'));
  ok('侧栏接线到 host.backendJobs', js.includes('host.backendJobs') && js.includes('openJobs')
    && js.includes('scheduleJobRefresh'));
  ok('CSS 有 job-row', css.includes('.job-row'));
}

server.closeAllConnections?.();
await new Promise((resolve) => server.close(resolve));
console.log('');
console.log(pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);

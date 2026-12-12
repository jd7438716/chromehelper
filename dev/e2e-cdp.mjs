// dev/e2e-cdp.mjs — 真 Chrome 里验证「debugger 桥 + 页面注入」三组能力（A 扩展面 / B 注入面 / C CDP 桥）
//
// 复用 dev/e2e.mjs 的启动参数（临时 profile + --load-extension + 关掉 Chrome 137+ 的装载限制）
// 与 dev/ext-id.mjs 的「找扩展 id / 开侧栏页」逻辑；静态资源走 dev/serve.mjs（PORT=8123）。
// 边界：只读验证，不改 lib/ · sidepanel.* · manifest.json；不碰用户正在用的 Chrome（固定 9345 + 临时 profile）。
// 用法: node dev/e2e-cdp.mjs
import { spawn } from 'node:child_process';
import { mkdtemp, rm, mkdir, appendFile, access, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findExtensionId, openPanelPage, DIST_DIR } from './ext-id.mjs';

const ROOT = process.cwd();
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const HTTP_PORT = Number(process.env.E2E_HTTP_PORT || 8123);
const DEBUG_PORT = Number(process.env.E2E_DEBUG_PORT || 9345);
const LOG_FILE = path.join(ROOT, 'butler', 'logs', 'e2e-cdp.log');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── 日志：stdout + butler/logs/e2e-cdp.log（逐条追加，不覆盖历史 run）── */
let buf = [];
function log(line) { buf.push(line); console.log(line); }
async function flush() {
  if (!buf.length) return;
  const chunk = buf.join('\n') + '\n';
  buf = [];
  try { await mkdir(path.dirname(LOG_FILE), { recursive: true }); await appendFile(LOG_FILE, chunk); } catch (e) { console.error('日志写入失败: ' + e.message); }
}

/* ── 极简 CDP 客户端（同 dev/e2e.mjs）── */
function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method) events.push(m);
  });
  const send = (method, params = {}) => new Promise((res, rej) => {
    const myId = ++id;
    pending.set(myId, (m) => (m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)));
    try { ws.send(JSON.stringify({ id: myId, method, params })); } catch (e) { rej(e); }
  });
  // ext-id.mjs 需要 evalAsync：包一层 async IIFE，异常转 Error
  const evalAsync = async (body) => {
    const r = await send('Runtime.evaluate', {
      expression: `(async () => { ${body} })()`,
      awaitPromise: true, returnByValue: true,
    });
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || 'eval 失败');
    }
    return r && r.result ? r.result.value : undefined;
  };
  return { ws, send, events, evalAsync, open: () => new Promise((r, j) => {
    ws.addEventListener('open', r);
    ws.addEventListener('error', () => j(new Error('WebSocket 连接失败')));
  }) };
}

/* ── 断言收集 ── */
const results = [];
async function record(name, pass, actual) {
  results.push({ name, pass: !!pass, actual: String(actual) });
  log(`${pass ? '✓' : '✗'} ${name} · ${actual}`);
  await flush();
}
async function check(name, fn) {
  try {
    const r = await fn();
    if (r && typeof r === 'object' && 'pass' in r) return record(name, r.pass, r.actual);
    return record(name, !!r, JSON.stringify(r));
  } catch (e) {
    return record(name, false, 'ERROR: ' + String((e && e.message) || e));
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ── 主流程 ── */
const profile = await mkdtemp(path.join(tmpdir(), 'dsh-e2e-cdp-'));
const thread = [];
let serve = null, chrome = null, panel = null, panelWs = null, extraWs = [];
const chromeErr = [];

const base = `http://127.0.0.1:${DEBUG_PORT}`;
const list = async () => (await (await fetch(base + '/json/list')).json());
const newPage = async (url) => {
  for (const method of ['PUT', 'GET']) {
    try {
      const r = await fetch(`${base}/json/new?${encodeURIComponent(url)}`, { method });
      if (r.ok) return await r.json();
    } catch {}
  }
  throw new Error('无法创建 target：' + url);
};

async function waitOk(url, timeout = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { const r = await fetch(url); if (r.ok) return r; } catch {}
    await sleep(250);
  }
  throw new Error('等待超时：' + url);
}

// 侧栏页里跑表达式并取回值（异常转 Error，附 Chrome 原文）
async function pv(expr) {
  if (!panel) throw new Error('侧栏页未就绪');
  const r = await panel.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r && r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || '页面脚本异常');
  }
  return r && r.result ? r.result.value : undefined;
}

await flush();
log('');
log(`===== e2e-cdp run ${new Date().toISOString()} =====`);
log(`chrome=${CHROME} debugPort=${DEBUG_PORT} httpPort=${HTTP_PORT} dist=${DIST_DIR}`);

try {
  /* ── 0. 前置：Chrome 可执行文件存在 ── */
  try {
    await access(CHROME);
  } catch {
    throw new Error(`找不到 Chrome：${CHROME}\n  请用 CHROME_PATH 指定 chrome.exe 的实际路径（本脚本不猜路径）。`);
  }

  /* ── 1. 静态服务（PORT=8123）── */
  serve = spawn(process.execPath, ['dev/serve.mjs'], { cwd: ROOT, env: { ...process.env, PORT: String(HTTP_PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  serve.stdout.on('data', () => {});
  serve.stderr.on('data', (d) => log('[serve] ' + String(d).trim()));
  await waitOk(`http://127.0.0.1:${HTTP_PORT}/dev/fixtures/api.json`);
  await record('S1 静态服务就绪', true, `http://127.0.0.1:${HTTP_PORT}/dev/fixtures/api.json → 200`);

  /* ── 2. Chrome（临时 profile / 9345 / load-extension=dist）── */
  chrome = spawn(CHROME, [
    '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${DEBUG_PORT}`,
    // 老版本/Chromium 分支还认 --load-extension；branded Chrome 137+ 会直接忽略（实测 158 忽略且不报错）
    `--load-extension=${DIST_DIR}`,
    // Chrome 137+ 默认禁用 --load-extension，需显式关掉这个 feature 才能在自动化里装载
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    // 关键：新版 branded Chrome 只有带上这个开关，Extensions.loadUnpacked 才真的安装
    // （不带时 --load-extension 被忽略、`--disable-extensions-except` 仍生效 → 所有扩展被禁用，
    //   打开 chrome-extension://<id>/sidepanel.html 会得到 ERR_BLOCKED_BY_CLIENT）
    '--enable-unsafe-extension-debugging',
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  chrome.stderr.on('data', (d) => {
    const s = String(d).trim();
    if (!s) return;
    chromeErr.push(s);
    if (chromeErr.join('\n').length < 4000) log('[chrome] ' + s);
  });

  try {
    await waitOk(base + '/json/version', 20000);
  } catch {
    throw new Error('CDP 未就绪（/json/version 20s 内无响应）。chrome stderr:\n' + chromeErr.join('\n'));
  }
  const ver = await (await fetch(base + '/json/version')).json();
  log(`  Chrome: ${ver.Browser}  protocol=${ver['Protocol-Version']}`);

  // branded Chrome 137+ 会静默忽略 --load-extension（实测 158），改用 CDP 显式安装（幂等，同路径同 id）
  try {
    const bc = cdp(ver.webSocketDebuggerUrl);
    await bc.open();
    const lu = await bc.send('Extensions.loadUnpacked', { path: DIST_DIR }).catch((e) => ({ __err: e.message }));
    bc.ws.close();
    log('  loadUnpacked: ' + (lu && lu.id ? lu.id : JSON.stringify(lu)));
  } catch (e) {
    log('  loadUnpacked 失败: ' + String((e && e.message) || e));
  }
  await sleep(900);

  /* ── 3. 扩展 id + 侧栏页 ── */
  const extId = await findExtensionId({ base, dist: DIST_DIR, cdp, list, nameMatch: 'DeepSeek' });
  if (!extId) {
    const dump = await list().catch(() => []);
    throw new Error(
      '扩展没装上（找不到 service worker，Extensions.loadUnpacked 也没给 id）。\n' +
      '  /json/list:\n' + JSON.stringify(dump.map((t) => ({ type: t.type, url: t.url })), null, 1) +
      '\n  chrome stderr:\n' + chromeErr.join('\n')
    );
  }
  log(`  扩展 id: ${extId}`);

  const opened = await openPanelPage({ base, extId, cdp, list, newPage });
  panel = opened.pp;
  panelWs = panel.ws;
  await record('S2 侧栏页可连（chrome.tabs 可用）', true, opened.target.url);

  /* ══ A 组：扩展面 ══ */
  // 版本断言不写死：读 build 产物 dist/manifest.json，再与运行中的扩展比对。
  // 读不到就直接失败并提示先 build（避免「忘了 build」被误读成代码错）。
  const manifestFile = path.join(DIST_DIR, 'manifest.json');
  let wantVersion = '';
  try { wantVersion = String(JSON.parse(await readFile(manifestFile, 'utf8')).version || '').trim(); } catch (_) { wantVersion = ''; }
  await check('A1 manifest version = dist/manifest.json', async () => {
    if (!wantVersion) return { pass: false, actual: '读不到 ' + manifestFile + '（先跑 node dev/build.mjs）' };
    const v = await pv('chrome.runtime.getManifest().version');
    return { pass: String(v) === wantVersion, actual: JSON.stringify(v) + ' ⇄ ' + JSON.stringify(wantVersion) };
  });

  await check('A2 manifest.permissions 含 debugger', async () => {
    const p = await pv('chrome.runtime.getManifest().permissions.join(",")');
    return { pass: String(p).split(',').includes('debugger'), actual: String(p) };
  });

  await check('A3 chrome.permissions.contains({debugger}) === true', async () => {
    const v = await pv("chrome.permissions.contains({permissions:['debugger']})");
    return { pass: v === true, actual: JSON.stringify(v) };
  });

  await check('A4 CDP 已注入且 available() === true', async () => {
    const v = await pv('({ t: typeof CDP, a: (typeof CDP === "object" && CDP) ? CDP.available() : null })');
    return { pass: v && v.t === 'object' && v.a === true, actual: JSON.stringify(v) };
  });

  await check('A5 DOUYIN.PLAY_HOST_SUFFIXES 含 douyinvod.com + bytecdn.net', async () => {
    const s = await pv('(DOUYIN && DOUYIN.PLAY_HOST_SUFFIXES) ? DOUYIN.PLAY_HOST_SUFFIXES.join(",") : "NO_SUFFIXES"');
    const str = String(s);
    return { pass: str.includes('douyinvod.com') && str.includes('bytecdn.net'), actual: str };
  });

  await check('A6 扩展内取 lib/cdp.js 源码长度 > 5000', async () => {
    const n = await pv("(async () => (await (await fetch(chrome.runtime.getURL('lib/cdp.js'))).text()).length)()");
    return { pass: typeof n === 'number' && n > 5000, actual: String(n) };
  });

  /* ══ B 组：页面注入面（同源请求 / 读页面全局）══ */
  const tabAUrl = `http://127.0.0.1:${HTTP_PORT}/dev/fixtures/tab-a.html`;
  await newPage(tabAUrl);
  await sleep(1200);
  const tabId = await pv(`(async () => {
    const ts = await chrome.tabs.query({ url: 'http://127.0.0.1:${HTTP_PORT}/*' });
    const t = ts.find((x) => String(x.url || '').includes('tab-a.html'));
    return t ? t.id : null;
  })()`);
  if (!tabId) throw new Error('拿不到 fixture tab-a 的 tabId（chrome.tabs.query 没匹配到）');
  log(`  tab-a tabId=${tabId}`);

  await check('B1 pageRequest 同源 GET → json.ok && items.length=2', async () => {
    const r = await pv(`(async () => {
      const out = await chrome.scripting.executeScript({
        target: { tabId: ${tabId} }, world: 'MAIN',
        func: PAGE.pageRequest,
        args: ['/dev/fixtures/api.json', 'GET', null, null, 65536],
      });
      return out && out[0] ? out[0].result : null;
    })()`);
    const pass = !!(r && r.json && r.json.ok === true && Array.isArray(r.json.items) && r.json.items.length === 2);
    const brief = r ? { status: r.status, ok: r.ok, chars: r.chars, json: r.json } : r;
    return { pass, actual: JSON.stringify(brief) };
  });

  await check('B2 pageRequest 跨域 → __err 含「只允许同源」', async () => {
    const r = await pv(`(async () => {
      const out = await chrome.scripting.executeScript({
        target: { tabId: ${tabId} }, world: 'MAIN',
        func: PAGE.pageRequest,
        args: ['https://example.com/x', 'GET', null, null, 65536],
      });
      return out && out[0] ? out[0].result : null;
    })()`);
    const err = r && r.__err ? String(r.__err) : '';
    return { pass: err.includes('只允许同源'), actual: err || JSON.stringify(r) };
  });

  // 用本脚本自己的 CDP 连 tab-a 写一个探针值（不碰 tab-b，避免和 chrome.debugger 抢 target）
  const tabATarget = (await list()).find((t) => t.url === tabAUrl);
  if (!tabATarget) throw new Error('fixture tab-a target 不在 /json/list 里');
  const ta = cdp(tabATarget.webSocketDebuggerUrl);
  extraWs.push(ta.ws);
  await ta.open();
  await ta.send('Runtime.enable');
  await ta.send('Runtime.evaluate', { expression: 'window.__probeTarget = { a: { b: [1, 2, 3] } }; 1', returnByValue: true });
  ta.ws.close();

  await check('B3 pageProbe 读 __probeTarget.a → {b:[1,2,3]} 且不存在的路径不 throw', async () => {
    const r = await pv(`(async () => {
      const out = await chrome.scripting.executeScript({
        target: { tabId: ${tabId} }, world: 'MAIN',
        func: PAGE.pageProbe,
        args: [['__probeTarget.a', 'window', '不存在的东西']],
      });
      return out && out[0] ? out[0].result : null;
    })()`);
    if (!r || r.ok !== true) return { pass: false, actual: 'pageProbe 返回异常: ' + JSON.stringify(r) };
    const vals = r.values || {};
    const first = vals['__probeTarget.a'];
    const missing = vals['不存在的东西'];
    const pass = same(first, { b: [1, 2, 3] }) && !(missing && missing.__err);
    return { pass, actual: `__probeTarget.a=${JSON.stringify(first)} 不存在的东西=${JSON.stringify(missing)} keys=${Object.keys(vals).join('|')}` };
  });

  // 补充：只问不存在的路径，确认返回 undefined 字面量而不是抛错/__err
  await check('B3b (补充) 只读不存在的路径 → "undefined" 无 __err', async () => {
    const r = await pv(`(async () => {
      const out = await chrome.scripting.executeScript({
        target: { tabId: ${tabId} }, world: 'MAIN',
        func: PAGE.pageProbe,
        args: [['不存在的东西']],
      });
      return out && out[0] ? out[0].result : null;
    })()`);
    const v = r && r.values ? r.values['不存在的东西'] : undefined;
    return { pass: r && r.ok === true && v === 'undefined', actual: JSON.stringify(v) };
  });

  /* ══ C 组：CDP 桥真 attach（tab-b，且本脚本不连它）══ */
  const tabBUrl = `http://127.0.0.1:${HTTP_PORT}/dev/fixtures/tab-b.html`;
  await newPage(tabBUrl);
  await sleep(1200);
  const tabId2 = await pv(`(async () => {
    const ts = await chrome.tabs.query({ url: 'http://127.0.0.1:${HTTP_PORT}/dev/fixtures/tab-b.html' });
    return ts.length ? ts[0].id : null;
  })()`);
  if (!tabId2) throw new Error('拿不到 fixture tab-b 的 tabId');
  log(`  tab-b tabId=${tabId2}`);

  await check('C1 CDP.attach(tab-b) 成功且 available() 仍 true', async () => {
    const r = await pv(`(async () => {
      try {
        const a = await CDP.attach(${tabId2});
        const tg = (await chrome.debugger.getTargets().catch(() => [])).filter((t) => t.attached && t.tabId === ${tabId2});
        return { ok: true, res: a, avail: CDP.available(), attached: tg.length };
      } catch (e) { return { ok: false, err: String((e && e.message) || e), avail: CDP.available() }; }
    })()`);
    if (!r || !r.ok) return { pass: false, actual: 'attach 失败: ' + JSON.stringify(r) };
    return { pass: r.avail === true, actual: `res=${JSON.stringify(r.res)} available=${r.avail} attachedTargets=${r.attached}` };
  });

  await check('C2 reload tab-b → netDrain(fixtures/tab-b, includeBody) 有 200', async () => {
    const n = await pv(`(async () => {
      await chrome.tabs.reload(${tabId2});
      await new Promise((r) => setTimeout(r, 1500));
      return await CDP.netDrain({ pattern: 'fixtures/tab-b', includeBody: true, limit: 5 });
    })()`);
    if (!Array.isArray(n)) return { pass: false, actual: JSON.stringify(n) };
    const hit = n.filter((e) => e.status === 200);
    const brief = n.map((e) => ({ status: e.status, url: e.url.slice(-40), bodyLen: (e.body || '').length, failed: !!e.failed }));
    return { pass: n.length >= 1 && hit.length >= 1, actual: `条数=${n.length} 200=${hit.length} ${JSON.stringify(brief)}` };
  });

  await check('C3 CDP.evaluate(tab-b, "1+1") === 2', async () => {
    const v = await pv(`CDP.evaluate(${tabId2}, '1+1', {})`);
    return { pass: v === 2, actual: JSON.stringify(v) };
  });

  await check('C4 CDP.screenshot(tab-b, {fullPage}) base64 长度 > 1000', async () => {
    const n = await pv(`(async () => { const b = await CDP.screenshot(${tabId2}, { fullPage: true }); return typeof b === 'string' ? b.length : -1; })()`);
    return { pass: typeof n === 'number' && n > 1000, actual: `len=${n}` };
  });

  await check('C5 CDP.perf(tab-b) 有 JSHeapUsedSize 或 Nodes', async () => {
    const m = await pv(`CDP.perf(${tabId2})`);
    const keys = m && typeof m === 'object' ? Object.keys(m) : [];
    const pass = keys.includes('JSHeapUsedSize') || keys.includes('Nodes');
    return { pass, actual: `keys=${keys.length} JSHeapUsedSize=${m && m.JSHeapUsedSize} Nodes=${m && m.Nodes}` };
  });

  // ══ C6 组：空闲释放后按需重连（惰性重连语义）══
  // 依据（lib/cdp.js）：
  //  - send()（259-267）第一句就是 await attach(tabId) —— 任何一次 send 都先确保接管，即「惰性重连」；
  //  - friendlyError()（59-61）对 not attached 的文案是「当前没有接管任何标签页（可能已超时释放）：重试一次即可，会自动重新接管」；
  //  - touch()/IDLE_MS（69-78, 16）空闲 60 秒自动 detach（浏览器黄条消失）。
  // 所以 detach 之后的正确断言是「浏览器侧确实释放了」+「下一次调用自动重新接管」，而不是「下一次调用必须报错」。
  const c6 = await pv(`(async () => {
    const d = await CDP.detach();
    const mine = async () => (await chrome.debugger.getTargets().catch(() => [])).filter((t) => t.attached && t.tabId === ${tabId2}).length;
    const at0 = await mine();
    await new Promise((r) => setTimeout(r, 600));
    const released = (await mine()) === 0;
    let val = null, threw = false, msg = '';
    try { val = await CDP.evaluate(${tabId2}, '1+1', {}); } catch (e) { threw = true; msg = String((e && e.message) || e); }
    const reattached = (await mine()) > 0;
    return { detach: d, attachedAt0: at0, released, threw, msg, val, reattached };
  })()`);

  const released = !!(c6 && c6.released);
  const reattached = !!(c6 && c6.reattached && c6.val === 2);

  await record(
    'C6 空闲释放后按需重连（惰性重连语义）',
    released && reattached,
    `released=${released} reattached=${reattached} detach=${JSON.stringify(c6 && c6.detach)}`
  );

  await record(
    'C6a 已释放：detach 后该 tab 无 attached（600ms 观察窗）',
    released,
    `attached@0ms=${c6 && c6.attachedAt0} attached@600ms=0 判定=${released}`
  );

  await record(
    'C6b 自动重连：detach 后 evaluate 返回 2 且该 tab 重新 attached',
    reattached,
    `返回=${JSON.stringify(c6 && c6.val)} threw=${c6 && c6.threw}${c6 && c6.msg ? ' msg=' + JSON.stringify(c6.msg) : ''} 重新attached=${c6 && c6.reattached}`
  );

  // 收尾：再释放一次，避免残留调试会话
  try { await pv('CDP.detach()'); } catch {}
} catch (e) {
  await record('FATAL', false, String((e && e.message) || e));
} finally {
  /* ── 7. 清理 ── */
  try { if (panel) await pv('CDP.detach()'); } catch {}
  try { if (panelWs) panelWs.close(); } catch {}
  for (const w of extraWs) { try { w.close(); } catch {} }
  if (chrome) chrome.kill();
  await sleep(600);
  if (serve) serve.kill();
  await sleep(200);
  try { await rm(profile, { recursive: true, force: true }); } catch {}

  const pass = results.filter((r) => r.pass).length;
  const fail = results.length - pass;
  log('');
  log(`---- 汇总：${pass} 通过 / ${fail} 失败 ----`);
  for (const r of results.filter((x) => !x.pass)) log(`  ✗ ${r.name} · ${r.actual}`);
  await flush();
  process.exitCode = fail ? 1 : 0;
}

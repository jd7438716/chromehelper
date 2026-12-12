// dev/e2e.mjs — 真 Chrome 端到端检查：装入扩展 → 打开侧栏页 → 读 DOM 与控制台异常 → 探 SW 全局
//
// 环境事实（实测 Chrome 158.0.8127.37，2026-12）：
//   branded Chrome 从 137 起**静默忽略** `--load-extension`（不报错、退出码 0、/json/list 里没有扩展的 SW），
//   但 `--disable-extensions-except` 仍然生效 → 反而把所有扩展禁用，
//   打开 chrome-extension://<id>/sidepanel.html 会得到 ERR_BLOCKED_BY_CLIENT（「此页面已被 Chrome 屏蔽」）。
//   现行可行组合（本脚本已采用）：
//     - 启动参数带 `--enable-unsafe-extension-debugging`（不带这个开关，loadUnpacked 装不上）；
//     - 拿到 /json/version 后对 **browser target** 发 `Extensions.loadUnpacked({ path: dist })`（幂等，
//       同路径同 id；158 上用 --remote-debugging-port 也生效，官方文档说的 pipe-only 已不成立）。
//   不要再传 `--load-extension` / `--disable-extensions-except`。
// 仍然需要**有头模式**（headless 下扩展页不渲染）。
import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
// 优先装载构建产物 dist/，没有就退回仓库根目录
const EXT = await stat(path.join(process.cwd(), 'dist', 'manifest.json')).then(() => path.join(process.cwd(), 'dist')).catch(() => process.cwd());
const PORT = 9334;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = await mkdtemp(path.join(tmpdir(), 'dsh-e2e-'));
const chrome = spawn(CHROME, [
  // 注意：headless 模式下扩展页不渲染，必须用有头模式
  '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`,
  // 装载扩展只走 CDP（Extensions.loadUnpacked），这个开关是它的前置条件
  '--enable-unsafe-extension-debugging',
  '--window-size=480,900',
  'about:blank',
], { stdio: 'ignore' });

const base = `http://127.0.0.1:${PORT}`;
async function waitForCDP(timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { const r = await fetch(base + '/json/version'); if (r.ok) return; } catch {}
    await sleep(300);
  }
  throw new Error('CDP 未就绪');
}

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
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  return { ws, send, events, open: () => new Promise((r) => ws.addEventListener('open', r)) };
}

try {
  await waitForCDP();

  // 装扩展：branded Chrome 137+/158 忽略 --load-extension，改用 CDP（browser target）
  const browserCdp = cdp((await (await fetch(base + '/json/version')).json()).webSocketDebuggerUrl);
  await browserCdp.open();
  let extId = null;
  try {
    const r = await browserCdp.send('Extensions.loadUnpacked', { path: EXT });
    extId = (r && r.id) || null;
  } catch (e) {
    throw new Error(
      'Extensions.loadUnpacked 失败：' + String((e && e.message) || e) + '\n' +
      '  Chrome 137+/158 的 --load-extension 已失效，改用 Extensions.loadUnpacked' +
      '（需 --enable-unsafe-extension-debugging，命令要发到 browser target）。'
    );
  } finally {
    browserCdp.ws.close();
  }
  if (!extId) throw new Error('Extensions.loadUnpacked 未返回扩展 id（dist/ 的 manifest.json 是否有效？）');
  console.log('✓ 扩展已装载  id=' + extId);

  // 找我们自己的 service worker target（后面要探它的全局）
  let sw = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    const list = await (await fetch(base + '/json/list')).json();
    sw = list.find((t) => t.type === 'service_worker' && t.url.endsWith('/background.js') && t.url.includes(extId));
    if (sw) break;
    await sleep(400);
  }
  if (!sw) {
    throw new Error(
      '后台 service worker 未注册（扩展装上了但没启动）。\n' +
      '  排查：chrome://extensions 看是否为「已启用」；Chrome 137+/158 的 --load-extension 已失效，本脚本改用 Extensions.loadUnpacked。'
    );
  }

  // 打开侧栏页
  const panelUrl = `chrome-extension://${extId}/sidepanel.html`;
  let created;
  for (const method of ['PUT', 'GET']) {
    try { const r = await fetch(`${base}/json/new?${encodeURIComponent(panelUrl)}`, { method }); if (r.ok) { created = await r.json(); break; } } catch {}
  }
  if (!created) throw new Error('无法创建侧栏页 target');
  await sleep(2500);

  const list2 = await (await fetch(base + '/json/list')).json();
  const page = list2.find((t) => t.url === panelUrl);
  if (!page) throw new Error('侧栏页 target 不存在');

  const p = cdp(page.webSocketDebuggerUrl);
  await p.open();
  await p.send('Runtime.enable');
  await p.send('Log.enable');
  await sleep(2200);

  const probe = await p.send('Runtime.evaluate', {
    expression: `(() => ({
      title: document.title,
      topbar: !!document.querySelector('.topbar'),
      emptyHint: document.body.innerText.includes('说一句话'),
      sessionItems: document.querySelectorAll('.session-item').length,
      modePill: (document.querySelector('#modePill')||{}).textContent,
      dotClass: (document.querySelector('#modeDot')||{}).className,
      sendBtn: !!(document.querySelector('#btnSend')),
      dialogOpen: !!(document.querySelector('#settings') && document.querySelector('#settings').open),
      text: document.body.innerText.slice(0, 160)
    }))()`,
    returnByValue: true,
  });
  const v = probe.result.value;
  console.log('✓ 侧栏页渲染');
  for (const [k, val] of Object.entries(v)) console.log(`    ${k}: ${JSON.stringify(val)}`);

  const errs = p.events
    .filter((e) => e.method === 'Runtime.exceptionThrown' || (e.method === 'Log.entryAdded' && e.params.entry.level === 'error'))
    .map((e) => (e.method === 'Runtime.exceptionThrown'
      ? e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text
      : e.params.entry.text));
  console.log(errs.length ? '✗ 控制台异常:\n    ' + errs.join('\n    ') : '✓ 无控制台异常');

  // SW 全局：验证 importScripts 生效
  const s = cdp(sw.webSocketDebuggerUrl);
  await s.open();
  await s.send('Runtime.enable');
  await sleep(500);
  const swProbe = await s.send('Runtime.evaluate', {
    expression: `({ DS: typeof DS, AGENT: typeof AGENT, PAGE: typeof PAGE, sys: typeof SYSTEM_AGENT })`,
    returnByValue: true,
  });
  console.log('✓ SW 全局:', JSON.stringify(swProbe.result.value));

  const diag = await s.send('Runtime.evaluate', {
    expression: `(async () => {
      const m = chrome.runtime.getManifest();
      const u = chrome.runtime.getURL('sidepanel.html');
      const st = await fetch(u).then((x) => x.status).catch((e) => 'ERR:' + e.message);
      const st2 = await fetch(chrome.runtime.getURL('lib/deepseek.js')).then((x) => x.status).catch((e) => 'ERR:' + e.message);
      return { name: m.name, hasSidePanel: !!m.side_panel, perms: m.permissions, url: u, sidepanelStatus: st, libStatus: st2 };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  console.log('✓ 诊断:', JSON.stringify(diag.result.value, null, 1));
  p.ws.close(); s.ws.close();
} finally {
  chrome.kill();
  await sleep(600);
  try { await rm(profile, { recursive: true, force: true }); } catch {}
}

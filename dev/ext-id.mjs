// dev/ext-id.mjs — 找到未打包扩展的 id（供 e2e 脚本共用）
//
// 为什么要兜底：复用同一个 --user-data-dir 再启动时，扩展虽然装上了，但不会触发 onInstalled，
// MV3 的 service worker 处于休眠状态 —— `/json/list` 里根本看不到它。
// 只按 service worker 扫描会误报「扩展没加载」。Extensions.loadUnpacked 是幂等的，
// 对已装载路径会直接返回那个 id，所以拿它当兜底最稳。

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

export async function findExtensionId({ base, dist, cdp, list, nameMatch = 'DeepSeek' }) {
  for (const t of (await list()).filter((x) => x.type === 'service_worker' && /background\.js$/.test(x.url))) {
    const c = cdp(t.webSocketDebuggerUrl);
    try {
      await c.open();
      await c.send('Runtime.enable');
      const name = await c.evalAsync('return chrome.runtime.getManifest().name;');
      c.ws.close();
      if (String(name).includes(nameMatch)) return new URL(t.url).host;
    } catch { try { c.ws.close(); } catch {} }
  }
  // 兜底：SW 休眠 / 尚未装载
  try {
    const v = await (await fetch(`${base}/json/version`)).json();
    const c = cdp(v.webSocketDebuggerUrl);
    await c.open();
    const r = await c.send('Extensions.loadUnpacked', { path: dist }).catch(() => null);
    c.ws.close();
    if (r && r.id) return r.id;
  } catch {}
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 打开扩展页并确认它真的能用。
 * 只看「有个 id」不够：profile 曾被杀软/浏览器本身禁用时，id 还在、页面却是
 * ERR_BLOCKED_BY_CLIENT（表现为 chrome.tabs 为 undefined）。这种情况必须给出可执行的处置，
 * 而不是让 E2E 报一个看不懂的 TypeError。
 */
export async function openPanelPage({ base, extId, cdp, list, newPage }) {
  const panelUrl = `chrome-extension://${extId}/sidepanel.html`;
  // 复用 profile 时 Edge 会把上次的标签页恢复回来 —— 旧的侧栏页里扩展上下文已经失效，
  // 连上去只会得到莫名其妙的结果。先全部关掉，再开一个干净的。
  for (const t of (await list()).filter((x) => x.type === 'page' && x.url.includes(`${extId}/sidepanel.html`))) {
    await fetch(`${base}/json/close/${t.id}`).catch(() => {});
  }
  let target = null;
  try {
    target = await newPage(panelUrl);
  } catch (e) {
    throw new Error('打不开扩展页：' + String((e && e.message) || e));
  }
  await sleep(1800);
  const found = (await list()).find((t) => t.url.includes(`${extId}/sidepanel.html`));
  if (!found) throw new Error('扩展页 target 未出现（扩展是否被禁用？）');
  const pp = cdp(found.webSocketDebuggerUrl);
  await pp.open();
  await pp.send('Runtime.enable');
  await sleep(700);
  const state = await pp.evalAsync(
    "return { tabs: typeof (globalThis.chrome && chrome.tabs), href: location.href, blocked: /已阻止|ERR_BLOCKED|blocked/i.test(document.body ? document.body.innerText : '') };"
  );
  if (!state || state.tabs !== 'object') {
    pp.ws.close();
    throw new Error(
      '扩展装了但被浏览器阻止运行（' + (state && state.blocked ? '页面提示「已阻止 / ERR_BLOCKED_BY_CLIENT」' : 'chrome.tabs 不可用') + '）。\n' +
      '  处置：换一个干净的 --user-data-dir 重新启动 Edge（删掉旧目录再起也行），旧的可以留着当日常浏览器。'
    );
  }
  return { target: found, pp };
}


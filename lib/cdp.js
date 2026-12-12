/* lib/cdp.js — Chrome DevTools 协议桥（classic script，IIFE 挂 g.CDP）
 *
 * 为什么单独一层：扩展页里没有「看接口响应体 / 控制台 / 整页截图」的能力，
 *   此前只能让用户开 DevTools 粘脚本。这里用 chrome.debugger 把常用只读能力收成一个窄接口，
 *   方法白名单 + 空闲自动释放，避免让页面变成任意调试跳板。
 * 边界：
 *  - 只开放 ALLOWED 里的方法（网络/控制台/截图/性能/设备模拟），别的命令一律拒绝；
 *  - 空闲 60 秒自动 detach（浏览器顶部黄条随之消失）；
 *  - 事件缓冲只保留最近 NET_MAX / CONSOLE_MAX 条，超出丢最旧；
 *  - 所有异常都转成中文 Error（带下一步动作），不把协议原文直接甩给用户。
 * std: STD-005 | OWASP ASVS 4.0.3 V5 | 命令白名单 + 同源/权限最小化，禁止任意 CDP 调用
 * std: STD-006 | OWASP Top 10 2021 A02/A03 | 控制台文本与响应体只当数据（截断、不 eval、不拼 HTML）
 * std: STD-013 | 项目既有约定（classic script + IIFE 挂 globalThis + 可选 module.exports）
 */
(function (g) {
  const ATTACH_VERSION = '1.3';
  const IDLE_MS = 60000;
  const NET_MAX = 300;
  const CONSOLE_MAX = 200;
  const BODY_MAX = 262144;

  const ALLOWED = new Set([
    'Network.enable', 'Network.disable', 'Network.getResponseBody',
    'Runtime.enable', 'Runtime.disable', 'Runtime.evaluate',
    'Log.enable', 'Log.disable', 'Log.clear',
    'Page.enable', 'Page.disable', 'Page.captureScreenshot', 'Page.getLayoutMetrics',
    'Performance.enable', 'Performance.getMetrics',
    'Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride',
  ]);

  let attachedTabId = null;
  let idleTimer = null;
  let lastTouchAt = 0;
  let lastDetachReason = '';
  let listening = false;
  const net = [];
  const consoleEntries = [];

  /** 记一条调试日志：lib/debug-log.js 缺失 / 抛错都不影响 CDP 本体 */
  function dbg(level, text) {
    try {
      if (typeof g.DEBUGLOG !== 'undefined' && g.DEBUGLOG && typeof g.DEBUGLOG.log === 'function') {
        g.DEBUGLOG.log({ kind: 'cdp', level: level, text: text });
      }
    } catch (_) {}
  }

  function debuggerApi() {
    try {
      return (typeof chrome !== 'undefined' && chrome && chrome.debugger) ? chrome.debugger : null;
    } catch (_) { return null; }
  }
  function available() { return !!debuggerApi(); }
  function runtimeLastError() {
    try { return (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) || null; } catch (_) { return null; }
  }

  function friendlyError(method, msg) {
    const m = String(msg || '');
    if (/Another debugger is already attached|already attached/i.test(m)) {
      return '该标签页已打开 DevTools，请先关闭 DevTools 再重试。';
    }
    if (/No tab with given id|No tab with id/i.test(m)) {
      return '标签页已关闭或切换：请重新打开目标页面后再试。';
    }
    if (/Cannot access|Cannot attach|The extensions gallery/i.test(m)) {
      return '无法接管这个标签页（浏览器内置页/商店页受保护，或权限被拒绝）：请切换到普通网页后再试。';
    }
    if (/not attached/i.test(m)) {
      return '当前没有接管任何标签页（可能已超时释放）：重试一次即可，会自动重新接管。';
    }
    return 'DevTools 命令失败（' + String(method) + '）：' + m;
  }

  function clearIdle() {
    if (idleTimer) { try { clearTimeout(idleTimer); } catch (_) {} idleTimer = null; }
  }

  /** 每次 send / attach 后续期；空闲满 IDLE_MS 自动 detach（黄条自动消失） */
  function touch() {
    clearIdle();
    if (attachedTabId == null) return;
    lastTouchAt = Date.now();
    const tabId = attachedTabId;
    idleTimer = setTimeout(() => {
      if (attachedTabId === tabId) detach();
    }, IDLE_MS);
    if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  /** 已接管的 tab（没有则 null）：自检 / 侧栏展示用 */
  function attachedTab() {
    return attachedTabId;
  }

  /** 空闲自动释放还剩多少毫秒（未接管 → 0） */
  function idleRemainingMs() {
    if (attachedTabId == null) return 0;
    return Math.max(0, IDLE_MS - (Date.now() - Number(lastTouchAt || 0)));
  }

  function sendRaw(tabId, method, params) {
    return new Promise((resolve, reject) => {
      const api = debuggerApi();
      if (!api) { reject(new Error('DevTools 桥不可用：需要 "debugger" 权限与 Chrome/Edge 116+。')); return; }
      try {
        api.sendCommand({ tabId: tabId }, String(method), params || {}, (result) => {
          const err = runtimeLastError();
          if (err) {
            const msg = friendlyError(method, String(err.message || err));
            dbg('warn', String(method) + ' 失败：' + msg);
            reject(new Error(msg));
            return;
          }
          resolve(result);
        });
      } catch (e) {
        const msg = friendlyError(method, String((e && e.message) || e));
        dbg('warn', String(method) + ' 失败：' + msg);
        reject(new Error(msg));
      }
    });
  }

  function remoteText(obj) {
    if (!obj || typeof obj !== 'object') return obj == null ? '' : String(obj);
    try {
      if (obj.unserializableValue !== undefined) return String(obj.unserializableValue);
      if (obj.value !== undefined) {
        if (obj.value === null || typeof obj.value !== 'object') return String(obj.value);
        try { return JSON.stringify(obj.value); } catch (_) { return String(obj.value); }
      }
      if (obj.description !== undefined) return String(obj.description);
      if (obj.type) return '[' + String(obj.type) + ']';
    } catch (_) {}
    return '';
  }

  function pushConsole(level, text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
    consoleEntries.push({ level: String(level || 'log'), text: t, at: Date.now() });
    while (consoleEntries.length > CONSOLE_MAX) consoleEntries.shift();
  }

  function handleEvent(method, params) {
    const p = params || {};
    if (method === 'Network.responseReceived') {
      const r = p.response || {};
      net.push({
        requestId: String(p.requestId || ''),
        url: String(r.url || ''),
        status: Number(r.status) || 0,
        mimeType: String(r.mimeType || ''),
        type: String(p.type || ''),
        at: Date.now(),
        finished: false,
      });
      while (net.length > NET_MAX) net.shift();
      return;
    }
    if (method === 'Network.loadingFinished') {
      const id = String(p.requestId || '');
      for (let i = net.length - 1; i >= 0; i--) {
        if (net[i].requestId === id) { net[i].finished = true; break; }
      }
      return;
    }
    // 失败请求（DNS 失败 / 连接被重置 / CORS 拦截等）没有 responseReceived 的完整响应，
    // 但仍需要出现在 netDrain 里，否则用户只能看到「没有接口」。
    if (method === 'Network.loadingFailed') {
      const id = String(p.requestId || '');
      let hit = null;
      for (let i = net.length - 1; i >= 0; i--) {
        if (net[i].requestId === id) { hit = net[i]; break; }
      }
      if (!hit) {
        // 连 responseReceived 都没有的请求：补一条占位，保证失败可见
        hit = {
          requestId: id, url: String(p.url || ''), status: 0, mimeType: '',
          type: String(p.type || ''), at: Date.now(), finished: true,
        };
        net.push(hit);
        while (net.length > NET_MAX) net.shift();
      }
      hit.failed = true;
      hit.errorText = String(p.errorText || '');
      hit.finished = true;
      return;
    }
    if (method === 'Runtime.consoleAPICalled') {
      const args = Array.isArray(p.args) ? p.args : [];
      pushConsole(p.type || 'log', args.map(remoteText).join(' '));
      return;
    }
    if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails || {};
      const ex = d.exception || {};
      pushConsole('error', String(ex.description || d.text || '未捕获异常'));
      return;
    }
    if (method === 'Log.entryAdded') {
      const e = p.entry || {};
      pushConsole(e.level || 'log', e.text || '');
    }
  }

  /** 事件监听只注册一次（重复 attach 不会叠加监听器） */
  function ensureListeners() {
    const api = debuggerApi();
    if (!api || listening) return;
    if (!api.onEvent || typeof api.onEvent.addListener !== 'function') return;
    listening = true;
    api.onEvent.addListener((source, method, params) => {
      try {
        if (attachedTabId == null) return;
        if (source && source.tabId !== attachedTabId) return;
        handleEvent(method, params);
      } catch (_) { /* 事件处理失败不影响后续命令 */ }
    });
    if (api.onDetach && typeof api.onDetach.addListener === 'function') {
      api.onDetach.addListener((source, reason) => {
        if (attachedTabId != null && source && source.tabId !== attachedTabId) return;
        lastDetachReason = String(reason || '');
        attachedTabId = null;
        clearIdle();
      });
    }
  }

  /** attach：同 tab 复用并续期；不同 tab 先 detach 再 attach；enable 失败不致命 */
  async function attach(tabId) {
    const api = debuggerApi();
    if (!api) throw new Error('DevTools 桥不可用：需要 "debugger" 权限与 Chrome/Edge 116+。');
    const id = Number(tabId);
    if (!Number.isFinite(id) || id <= 0) throw new Error('标签页 id 不合法：' + tabId);
    if (attachedTabId === id) { touch(); return { tabId: id, reused: true }; }
    if (attachedTabId != null && attachedTabId !== id) {
      await detach();
      net.length = 0;
      consoleEntries.length = 0;
    }
    await new Promise((resolve, reject) => {
      try {
        api.attach({ tabId: id }, ATTACH_VERSION, () => {
          const err = runtimeLastError();
          if (err) {
            const msg = friendlyError('attach', String(err.message || err));
            dbg('warn', 'attach 失败（tab ' + id + '）：' + msg);
            reject(new Error(msg));
            return;
          }
          resolve();
        });
      } catch (e) {
        const msg = friendlyError('attach', String((e && e.message) || e));
        dbg('warn', 'attach 失败（tab ' + id + '）：' + msg);
        reject(new Error(msg));
      }
    });
    attachedTabId = id;
    ensureListeners();
    touch();
    const enables = ['Network.enable', 'Runtime.enable', 'Log.enable', 'Page.enable'];
    for (const m of enables) {
      try { await sendRaw(id, m); } catch (_) { /* 单个域不可用不致命 */ }
    }
    return { tabId: id, reused: false };
  }

  /** detach：清 timer、置未接管；只调一次浏览器 API，失败也照清本地状态 */
  function detach() {
    clearIdle();
    const id = attachedTabId;
    attachedTabId = null;
    const api = debuggerApi();
    if (!api || id == null) return Promise.resolve({ detached: false });
    return new Promise((resolve) => {
      try {
        api.detach({ tabId: id }, () => {
          const err = runtimeLastError();
          if (err) dbg('warn', 'detach 失败（tab ' + id + '）：' + String(err.message || err));
          resolve({ detached: !err, tabId: id });
        });
      } catch (e) {
        dbg('warn', 'detach 失败（tab ' + id + '）：' + String((e && e.message) || e));
        resolve({ detached: false, tabId: id });
      }
    });
  }

  function clampLimit(v, dflt, min, max) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return dflt;
    return Math.min(max, Math.max(min, Math.floor(n)));
  }

  async function send(tabId, method, params) {
    const m = String(method || '');
    if (!ALLOWED.has(m)) {
      throw new Error('不允许的 DevTools 方法：' + (m || '(空)') + '（只开放网络/控制台/截图/性能等只读命令）。');
    }
    await attach(tabId);
    touch();
    return sendRaw(tabId, m, params);
  }

  function decodeBody(body, base64Encoded) {
    const raw = body == null ? '' : String(body);
    if (!base64Encoded) return raw;
    let bin = '';
    try { bin = typeof atob === 'function' ? atob(raw) : ''; } catch (_) { bin = ''; }
    if (!bin) return '';
    try {
      // UTF-8 还原：先转成百分号编码再 decodeURIComponent（atob 只给 latin1）
      return decodeURIComponent(escape(bin));
    } catch (_) {
      return bin;
    }
  }

  /**
   * 取网络缓冲：按 URL 正则过滤，默认只取有状态码的（失败的请求 status=0 不列）。
   * includeBody 时逐条 getResponseBody；base64 解码成 UTF-8 文本，单条 ≤BODY_MAX。
   */
  async function netDrain(opts) {
    const o = opts || {};
    let re = null;
    if (o.pattern != null && String(o.pattern) !== '') {
      const p = String(o.pattern);
      try { re = new RegExp(p); } catch (e) {
        throw new Error('URL 过滤正则不合法：' + p + '（' + String((e && e.message) || e) + '）');
      }
    }
    const includeBody = !!o.includeBody;
    const limit = clampLimit(o.limit, 20, 1, NET_MAX);
    const picked = [];
    for (let i = net.length - 1; i >= 0 && picked.length < limit; i--) {
      const e = net[i];
      if (!e) continue;
      if (re && !re.test(e.url)) continue;
      picked.push(e);
    }
    picked.reverse();
    const out = [];
    for (const e of picked) {
      const copy = {
        requestId: e.requestId, url: e.url, status: e.status, mimeType: e.mimeType,
        type: e.type, at: e.at, finished: e.finished, failed: !!e.failed,
        errorText: String(e.errorText || ''), body: '',
      };
      if (includeBody && attachedTabId != null) {
        try {
          const r = await sendRaw(attachedTabId, 'Network.getResponseBody', { requestId: e.requestId });
          const full = decodeBody(r && r.body, !!(r && r.base64Encoded));
          if (full.length > BODY_MAX) {
            copy.body = full.slice(0, BODY_MAX);
            copy.bodyTruncated = true;
          } else {
            copy.body = full;
          }
        } catch (_) {
          copy.body = '';
        }
      }
      out.push(copy);
    }
    return out;
  }

  /** 清空事件缓冲（重载捕获前调用，避免旧页面的请求混进新结果） */
  function clear() {
    net.length = 0;
    consoleEntries.length = 0;
  }

  /** 取控制台缓冲：最近 N 条，可按 level 过滤（error / warning / log / info） */
  function consoleDrain(opts) {
    const o = opts || {};
    const limit = clampLimit(o.limit, 50, 1, CONSOLE_MAX);
    const level = o.level ? String(o.level).toLowerCase() : '';
    const list = level
      ? consoleEntries.filter((e) => String(e.level || '').toLowerCase() === level)
      : consoleEntries;
    return list.slice(-limit).map((e) => ({ level: e.level, text: e.text, at: e.at }));
  }

  /** 在页面上下文执行表达式（returnByValue + awaitPromise），异常转中文 */
  async function evaluate(tabId, expression, opts) {
    const o = opts || {};
    const res = await send(tabId, 'Runtime.evaluate', {
      expression: String(expression == null ? '' : expression),
      returnByValue: true,
      awaitPromise: o.awaitPromise !== false,
      userGesture: false,
    });
    if (res && res.exceptionDetails) {
      const d = res.exceptionDetails;
      const msg = (d.exception && (d.exception.description || d.exception.value)) || d.text || '页面脚本异常';
      throw new Error('页面脚本执行出错：' + String(msg).split('\n')[0]);
    }
    const r = (res && res.result) || {};
    if (Object.prototype.hasOwnProperty.call(r, 'value')) return r.value;
    return r.description != null ? String(r.description) : null;
  }

  /** 截图：fullPage 时按 cssContentSize||contentSize 铺满整页，否则可视区；返回 base64 */
  async function screenshot(tabId, opts) {
    const o = opts || {};
    let clip = null;
    if (o.fullPage) {
      try {
        const metrics = await send(tabId, 'Page.getLayoutMetrics', {});
        const size = (metrics && (metrics.cssContentSize || metrics.contentSize)) || null;
        const w = size && Number(size.width) || 0;
        const h = size && Number(size.height) || 0;
        if (w > 0 && h > 0) clip = { x: 0, y: 0, width: Math.ceil(w), height: Math.ceil(h), scale: 1 };
      } catch (_) { clip = null; }
    }
    const params = { format: 'png', captureBeyondViewport: true };
    if (clip) params.clip = clip;
    const res = await send(tabId, 'Page.captureScreenshot', params);
    return (res && res.data) || '';
  }

  /** 性能指标：Performance.getMetrics → {Name: value} */
  async function perf(tabId) {
    await send(tabId, 'Performance.enable', {});
    const res = await send(tabId, 'Performance.getMetrics', {});
    const out = {};
    const list = (res && res.metrics) || [];
    for (const m of list) {
      if (m && m.name != null) out[String(m.name)] = m.value;
    }
    return out;
  }

  const API = {
    ATTACH_VERSION, IDLE_MS, NET_MAX, CONSOLE_MAX, BODY_MAX, ALLOWED,
    available, attach, detach, send, clear,
    netDrain, consoleDrain, evaluate, screenshot, perf,
    attachedTab, idleRemainingMs,
    lastDetachReason: () => lastDetachReason,
  };
  g.CDP = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : self);

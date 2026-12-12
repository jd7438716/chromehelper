/* lib/debug-log.js — 本机调试日志（classic script，IIFE 挂 g.DEBUGLOG）
 *
 * 为什么需要它：取数失败时用户只能看到最后一句话，模型也只能猜。这里把「工具调用 / HTTP /
 * 页面注入 / CDP / 入队」这些动作按时间线记下来，让 `debug_timeline` 能直接看到
 * 「先调了什么、卡在哪一步、耗了多久」，不必让用户开 DevTools 截图。
 *
 * 边界（硬）：
 *  - 只存本机：内存环形缓冲 1000 条；可选持久化到 chrome.storage.local.dshDebugLog（最近 300 条 / ≤200KB）；
 *  - `log()` 永不 throw、永不阻塞调用方：持久化走 1.5s 防抖，失败静默；
 *  - 写入前**脱敏**：authorization / token / cookie / set-cookie / ?sig= / &sign= 的值一律 `***`，
 *    URL 只保留 origin + pathname（query 直接丢弃）；
 *  - 无 chrome 环境（单测 / 纯 Node）自动退化为纯内存。
 * std: STD-005 | OWASP ASVS 4.0.3 V7/V9 | 凭据与签名参数不落日志、不出口
 * std: STD-006 | OWASP Top 10 2021 A02 | 日志文本只当数据，不 eval、不拼 HTML
 * std: STD-013 | 项目既有约定（classic script + IIFE 挂 globalThis + 可选 module.exports）| 纯函数与 IO 同层自守
 */
(function (g) {
  const MEM_MAX = 1000;
  const PERSIST_KEY = 'dshDebugLog';
  const PERSIST_MAX = 300;
  const PERSIST_BYTES = 200 * 1024;
  const TEXT_MAX = 2000;
  const KINDS = ['tool', 'http', 'page', 'cdp', 'note', 'mark', 'error'];
  const LEVELS = ['info', 'warn', 'error'];

  // 键名命中即脱敏（键先做 normKey：小写 + 去掉空格/-/_ 再比对）
  const SENS_KEYS = {
    authorization: 1, proxyauthorization: 1, token: 1, accesstoken: 1, refreshtoken: 1,
    idtoken: 1, cookie: 1, setcookie: 1, apikey: 1, xapikey: 1, password: 1, secret: 1,
    sig: 1, sign: 1, signature: 1, xsignature: 1,
  };
  // 文本里的 key=value / key: value（只替换值，保留键名便于排障）
  const INLINE_RE = /((?:proxy-)?authorization|set-cookie|cookie|access[_-]?token|refresh[_-]?token|id[_-]?token|token|api[_-]?key|apikey|x-api-key|password|secret|sig|sign|signature|x-signature)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&"'}]+)/gi;
  const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi;
  const URL_RE = /https?:\/\/[^\s"'<>()]+/gi;

  const buf = [];
  let seq = 0;
  let dropped = 0;
  let persistedCount = 0;
  let storage = null;
  let debounceMs = 1500;
  let timer = null;

  function bytesOf(s) {
    try {
      if (typeof TextEncoder === 'function') return new TextEncoder().encode(String(s)).length;
    } catch (_) {}
    return String(s == null ? '' : s).length * 2;
  }

  /** 只保留 origin + pathname：query / hash 里的签名与 token 一律不进日志 */
  function urlKeep(u) {
    try {
      const x = new URL(String(u));
      return x.origin + x.pathname;
    } catch (_) {
      return String(u == null ? '' : u);
    }
  }

  function redactString(s) {
    let t = String(s == null ? '' : s);
    // 1) 完整 URL → 去掉 query 与 hash
    t = t.replace(URL_RE, (m) => urlKeep(m));
    // 2) Bearer 凭据（必须在 key=value 之前：否则 `authorization: Bearer xxx` 先被换成
    //    `authorization: ***`，剩下的裸凭据就没人管了）
    t = t.replace(BEARER_RE, (m, head) => head + '***');
    // 3) key=value / key: value 的值
    t = t.replace(INLINE_RE, (m, key, sep) => key + sep + '***');
    return t;
  }

  function normKey(k) {
    return String(k || '').toLowerCase().replace(/[\s_-]/g, '');
  }

  function isSensitiveKey(k) {
    return !!SENS_KEYS[normKey(k)];
  }

  /** 深拷贝 + 脱敏；深度/条目数有界，循环引用不抛 */
  function redactValue(v, depth, seen) {
    if (v == null) return v;
    const t = typeof v;
    if (t === 'string') return redactString(v);
    if (t === 'number' || t === 'boolean') return v;
    if (t === 'bigint') return String(v);
    if (t === 'function') return '[函数]';
    if (t !== 'object') return String(v);
    const d = depth || 0;
    if (d > 5) return '[层级过深]';
    const s = seen || [];
    if (s.indexOf(v) >= 0) return '[循环引用]';
    s.push(v);
    try {
      if (typeof Array.isArray === 'function' && Array.isArray(v)) {
        const out = [];
        const n = Math.min(v.length, 50);
        for (let i = 0; i < n; i++) out.push(redactValue(v[i], d + 1, s));
        if (v.length > n) out.push('…（还有 ' + (v.length - n) + ' 项）');
        return out;
      }
      const out = {};
      let keys = [];
      try { keys = Object.keys(v); } catch (_) { keys = []; }
      const n = Math.min(keys.length, 60);
      for (let i = 0; i < n; i++) {
        const k = keys[i];
        if (isSensitiveKey(k)) { out[k] = '***'; continue; }
        let child;
        try { child = v[k]; } catch (e) { out[k] = '[读取失败]'; continue; }
        out[k] = redactValue(child, d + 1, s);
      }
      if (keys.length > n) out.__more = keys.length - n;
      return out;
    } catch (_) {
      return '[无法序列化]';
    } finally {
      s.pop();
    }
  }

  /** 对外：脱敏任意值（不修改入参） */
  function redact(v) {
    try { return redactValue(v, 0, []); } catch (_) { return String(v); }
  }

  function normalize(entry) {
    const e = entry && typeof entry === 'object' ? entry : { text: entry };
    const kindRaw = String(e.kind || '').toLowerCase();
    const kind = KINDS.indexOf(kindRaw) >= 0 ? kindRaw : 'note';
    const levelRaw = String(e.level || '').toLowerCase();
    const level = LEVELS.indexOf(levelRaw) >= 0 ? levelRaw : (kind === 'error' ? 'error' : 'info');
    let text = redactString(e.text == null ? '' : e.text).replace(/\s+/g, ' ').trim();
    if (text.length > TEXT_MAX) text = text.slice(0, TEXT_MAX) + '…';
    const ts = Number.isFinite(Number(e.ts)) && Number(e.ts) > 0 ? Number(e.ts) : Date.now();
    return {
      id: ++seq,
      ts: ts,
      kind: kind,
      level: level,
      text: text,
      meta: e.meta === undefined || e.meta === null ? null : redact(e.meta),
    };
  }

  function pickForPersist(e) {
    return { ts: e.ts, kind: e.kind, level: e.level, text: e.text, meta: e.meta };
  }

  function persistNow() {
    if (!storage || typeof storage.set !== 'function') return;
    try {
      const list = buf.slice(-PERSIST_MAX).map(pickForPersist);
      let json = JSON.stringify(list);
      while (list.length && bytesOf(json) > PERSIST_BYTES) {
        list.shift();
        json = JSON.stringify(list);
      }
      persistedCount = list.length;
      const payload = {};
      payload[PERSIST_KEY] = list;
      const p = storage.set(payload);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {
      // 持久化失败不影响内存日志（也不打扰用户）
    }
  }

  function schedulePersist() {
    if (!storage) return;
    if (timer) return;
    try {
      timer = setTimeout(() => { timer = null; persistNow(); }, Math.max(0, Number(debounceMs) || 0));
      if (timer && typeof timer.unref === 'function') timer.unref();
    } catch (_) {
      timer = null;
    }
  }

  /** 记一条：永不 throw（坏输入也要安静吞掉），永不阻塞（持久化防抖） */
  function log(entry) {
    try {
      const e = normalize(entry);
      buf.push(e);
      if (buf.length > MEM_MAX) {
        const n = buf.length - MEM_MAX;
        buf.splice(0, n);
        dropped += n;
      }
      schedulePersist();
      return e;
    } catch (_) {
      return null;
    }
  }

  function list(opts) {
    try {
      const o = opts || {};
      const limitRaw = Number(o.limit);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(MEM_MAX, Math.floor(limitRaw)) : 50;
      const kind = o.kind ? String(o.kind).toLowerCase() : '';
      const level = o.level ? String(o.level).toLowerCase() : '';
      const sinceTs = Number.isFinite(Number(o.sinceTs)) ? Number(o.sinceTs) : null;
      const out = [];
      for (let i = buf.length - 1; i >= 0 && out.length < limit; i--) {
        const e = buf[i];
        if (kind && e.kind !== kind) continue;
        if (level && e.level !== level) continue;
        if (sinceTs != null && e.ts < sinceTs) continue;
        out.push({ id: e.id, ts: e.ts, kind: e.kind, level: e.level, text: e.text, meta: e.meta });
      }
      out.reverse();
      return out;
    } catch (_) {
      return [];
    }
  }

  /** 时间线：时间升序，offsetMs 相对本条时间线的第一条（首个恒为 +0ms） */
  function timeline(opts) {
    try {
      const o = opts || {};
      const limitRaw = Number(o.limit);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(MEM_MAX, Math.floor(limitRaw)) : 100;
      const slice = buf.slice(Math.max(0, buf.length - limit));
      const base = slice.length ? slice[0].ts : 0;
      return slice.map((e) => ({
        offsetMs: Math.max(0, e.ts - base),
        ts: e.ts,
        kind: e.kind,
        level: e.level,
        text: e.text,
      }));
    } catch (_) {
      return [];
    }
  }

  function clear() {
    try {
      buf.length = 0;
      dropped = 0;
      persistedCount = 0;
      if (storage) persistNow(); // 立刻把持久化那份也清掉（不防抖）
    } catch (_) {}
    return true;
  }

  function stats() {
    return {
      mem: buf.length,
      persisted: persistedCount,
      oldest: buf.length ? buf[0].ts : null,
      newest: buf.length ? buf[buf.length - 1].ts : null,
      dropped: dropped,
      capacity: MEM_MAX,
      persistCap: PERSIST_MAX,
    };
  }

  /**
   * 接上持久化：默认用 chrome.storage.local；显式传 {storage} 可注入（单测）。
   * debounceMs 默认 1500（要求）；单测可传小值，不影响线上默认。
   */
  function attachPersistence(opts) {
    try {
      const o = opts || {};
      if (o.storage && typeof o.storage.set === 'function') storage = o.storage;
      if (!storage) {
        try {
          if (typeof chrome !== 'undefined' && chrome && chrome.storage && chrome.storage.local) {
            storage = chrome.storage.local;
          }
        } catch (_) { storage = null; }
      }
      if (Number.isFinite(Number(o.debounceMs)) && Number(o.debounceMs) >= 0) debounceMs = Number(o.debounceMs);
    } catch (_) {
      storage = null;
    }
    return !!storage;
  }

  /** 启动时读回（失败静默）：只恢复形状合法的条目，最多 MEM_MAX 条 */
  async function restore() {
    if (!storage || typeof storage.get !== 'function') return 0;
    try {
      const got = await storage.get(PERSIST_KEY);
      const list = got && got[PERSIST_KEY];
      if (!Array.isArray(list) || !list.length) return 0;
      const back = list.slice(-MEM_MAX).map((e) => {
        const n = normalize(e);
        // 恢复的条目不重新编号（避免与本次会话 id 冲突无意义），保留原始时间
        return { id: ++seq, ts: n.ts, kind: n.kind, level: n.level, text: n.text, meta: n.meta };
      });
      buf.length = 0;
      for (const e of back) buf.push(e);
      persistedCount = list.length;
      return back.length;
    } catch (_) {
      return 0;
    }
  }

  const API = {
    MEM_MAX, PERSIST_KEY, PERSIST_MAX, PERSIST_BYTES,
    log, list, timeline, clear, stats,
    redact,
    attachPersistence, restore,
    // 单测用：不等防抖直接落盘
    flush: () => { if (timer) { try { clearTimeout(timer); } catch (_) {} timer = null; } persistNow(); },
  };
  g.DEBUGLOG = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : self);

/* lib/mcp.js — MCP 客户端（Streamable HTTP）
 * 为什么只做 HTTP：MV3 里没法 spawn 子进程，stdio 服务器必须先有个本地桥接程序。
 * 这里实现的是 MCP 2025-06-18 的 Streamable HTTP 传输：
 *   initialize → notifications/initialized → tools/list → tools/call
 * 响应既支持 application/json，也支持 text/event-stream（逐条 data: 解析）。
 */
(function (g) {
  const PROTOCOL = '2025-06-18';
  const CLIENT_INFO = { name: 'deepseek-browser-helper', version: '0.1.0' };

  function slug(s) {
    return String(s || 'srv').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 16) || 'srv';
  }

  /** MCP 工具名 → 模型可见的工具名（限长、限定字符集，带 server 前缀避免冲突） */
  function toolName(serverId, name) {
    const raw = 'mcp__' + slug(serverId) + '__' + String(name).replace(/[^a-zA-Z0-9_-]+/g, '_');
    return raw.slice(0, 64);
  }

  async function readSse(res, wantId, timeoutMs) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const payload = t.slice(5).trim();
        if (!payload) continue;
        let msg;
        try { msg = JSON.parse(payload); } catch (_) { continue; }
        if (wantId == null || msg.id === wantId) {
          try { await reader.cancel(); } catch (_) {}
          return msg;
        }
      }
    }
    try { await reader.cancel(); } catch (_) {}
    throw new Error('MCP 流式响应超时（' + timeoutMs + 'ms）');
  }

  function createClient(opts) {
    const o = opts || {};
    const getServers = o.getServers || (() => []);
    const onLog = o.onLog || (() => {});
    const onToolsChanged = o.onToolsChanged || (() => {});
    // 工具列表多久内认为还是新的（每轮都 tools/list 是纯浪费；靠 list_changed 通知来失效）
    const LIST_TTL = o.listTtl != null ? o.listTtl : 30000;
    let cache = []; // [{server, ok, tools, error}]

    async function rpc(server, body, timeoutMs) {
      const timeout = timeoutMs || 12000;
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(server.headers || {}),
      };
      if (server._sessionId) headers['Mcp-Session-Id'] = server._sessionId;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      let res;
      try {
        res = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
      } catch (err) {
        throw new Error('连不上 MCP 服务器 ' + server.url + '：' + ((err && err.message) || err));
      } finally {
        clearTimeout(timer);
      }

      const sid = res.headers.get('mcp-session-id');
      if (sid) server._sessionId = sid;

      if (res.status === 202 || res.status === 204) return null;
      if (!res.ok) {
        let detail = '';
        try { detail = (await res.text()).slice(0, 200); } catch (_) {}
        throw new Error('MCP HTTP ' + res.status + (detail ? '：' + detail : ''));
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/event-stream')) {
        const msg = await readSse(res, body.id, timeout);
        if (msg && msg.error) throw new Error('MCP 错误：' + (msg.error.message || JSON.stringify(msg.error)));
        return msg ? msg.result : null;
      }
      const json = await res.json().catch(() => null);
      if (!json) return null;
      if (json.error) throw new Error('MCP 错误：' + (json.error.message || JSON.stringify(json.error)));
      return json.result;
    }

    let seq = 1;
    const nextId = () => seq++;
    const streamServers = []; // 已开通知流的服务器（删掉服务器时要一起关掉）

    function stopStream(server) {
      if (server._streamAbort) {
        try { server._streamAbort.abort(); } catch (_) {}
        server._streamAbort = null;
      }
      server._streamTried = false;
    }

    /**
     * 打开服务器 → 客户端的通知流（GET + text/event-stream）。
     * MCP 允许服务器主动推 notifications/tools/list_changed；收到就把该服务器的工具缓存标记为脏，
     * 下一次 refresh() 才会重新拉列表。服务器不支持 GET 时不报错，只是退化成 TTL 失效。
     */
    function ensureStream(server) {
      const caps = server._caps;
      if (!caps || !caps.tools || !caps.tools.listChanged) return;
      if (server._streamAbort || server._streamTried) return;
      server._streamTried = true;
      if (!streamServers.includes(server)) streamServers.push(server);
      const ac = new AbortController();
      server._streamAbort = ac;
      const headers = { Accept: 'text/event-stream', ...(server.headers || {}) };
      if (server._sessionId) headers['Mcp-Session-Id'] = server._sessionId;
      (async () => {
        try {
          const res = await fetch(server.url, { method: 'GET', headers, signal: ac.signal });
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (!res.ok || !res.body || !ct.includes('text/event-stream')) throw new Error('no stream');
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop();
            for (const line of lines) {
              const t = line.trim();
              if (!t.startsWith('data:')) continue;
              let msg;
              try { msg = JSON.parse(t.slice(5).trim()); } catch (_) { continue; }
              if (msg && msg.method === 'notifications/tools/list_changed') {
                server._dirty = true;
                onToolsChanged(server);
              }
            }
          }
        } catch (_) {
          // 流断了/服务器不支持：下一次 refresh 会重建（_streamTried 复位）
          if (server._streamAbort === ac) { server._streamAbort = null; server._streamTried = false; }
        }
      })();
    }

    async function handshake(server) {
      server._sessionId = null;
      stopStream(server);
      const init = await rpc(server, {
        jsonrpc: '2.0',
        id: nextId(),
        method: 'initialize',
        params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT_INFO },
      });
      server._caps = (init && init.capabilities) || {};
      // 初始化完成通知（无 id，服务器返回 202）
      await rpc(server, { jsonrpc: '2.0', method: 'notifications/initialized' }, 5000).catch(() => {});
      ensureStream(server);
    }

    async function listTools(server) {
      const out = [];
      let cursor = null;
      for (let page = 0; page < 10; page++) {
        const result = await rpc(server, {
          jsonrpc: '2.0',
          id: nextId(),
          method: 'tools/list',
          params: cursor ? { cursor } : {},
        });
        const list = (result && result.tools) || [];
        out.push(...list);
        cursor = result && result.nextCursor;
        if (!cursor) break;
      }
      return out;
    }

    /** 重新握手并拉取所有启用服务器的工具（工具列表按 TTL + list_changed 复用，不每轮都拉） */
    async function refresh(opts) {
      const force = !!(opts && opts.force);
      const servers = (getServers() || []).filter((s) => s.enabled !== false && s.url);
      // 服务器被删除/禁用后，别留着它的通知流
      for (let i = streamServers.length - 1; i >= 0; i--) {
        if (!servers.includes(streamServers[i])) {
          stopStream(streamServers[i]);
          streamServers.splice(i, 1);
        }
      }
      if (force) for (const s of servers) { s._dirty = true; s._lastListAt = 0; }
      const next = [];
      for (const s of servers) {
        try {
          if (!s._ready) { await handshake(s); s._ready = true; }
          const fresh = Array.isArray(s._tools) && !s._dirty && Date.now() - (s._lastListAt || 0) < LIST_TTL;
          if (fresh) {
            next.push({ server: s, ok: true, tools: s._tools, cached: true });
            continue;
          }
          const list = await listTools(s);
          s._tools = list;
          s._lastListAt = Date.now();
          s._dirty = false;
          next.push({ server: s, ok: true, tools: list });
        } catch (err) {
          s._ready = false;
          s._tools = null;
          stopStream(s);
          next.push({ server: s, ok: false, tools: [], error: (err && err.message) || String(err) });
          onLog({ type: 'notice', level: 'warn', text: `MCP「${s.name || s.url}」不可用：${(err && err.message) || err}` });
        }
      }
      cache = next;
      return cache;
    }

    /** 转成 agent 可用的工具定义 */
    function tools() {
      const out = [];
      for (const entry of cache) {
        if (!entry.ok) continue;
        for (const t of entry.tools) {
          out.push({
            name: toolName(entry.server.id || entry.server.name, t.name),
            description: `[MCP:${entry.server.name || entry.server.id}] ${t.description || t.name}`,
            input_schema: t.inputSchema && t.inputSchema.type ? t.inputSchema : { type: 'object', properties: {} },
            run: async (args) => {
              const call = () => rpc(
                entry.server,
                { jsonrpc: '2.0', id: nextId(), method: 'tools/call', params: { name: t.name, arguments: args || {} } },
                60000,
              );
              let result;
              try {
                result = await call();
              } catch (err) {
                // 会话过期（服务器重启/会话被清）时重握手一次再试
                if (/session|404|410|terminated/i.test((err && err.message) || '')) {
                  entry.server._ready = false;
                  await handshake(entry.server);
                  entry.server._ready = true;
                  result = await call();
                } else {
                  throw err;
                }
              }
              const content = (result && result.content) || [];
              const text = content
                .map((c) => (c.type === 'text' ? c.text : c.type === 'image' ? '[图片]' : '[' + c.type + ']'))
                .join('\n');
              if (result && result.isError) throw new Error(text || 'MCP 工具返回错误');
              return text || '(工具无输出)';
            },
          });
        }
      }
      return out;
    }

    function status() {
      return cache.map((e) => ({
        id: e.server.id,
        name: e.server.name || e.server.url,
        url: e.server.url,
        ok: e.ok,
        toolCount: (e.tools || []).length,
        error: e.error || '',
      }));
    }

    /** 测试单个服务器（设置界面用） */
    async function probe(server) {
      const tmp = { ...server, _ready: false, _sessionId: null };
      try {
        await handshake(tmp);
        const list = await listTools(tmp);
        return { ok: true, toolCount: list.length, sample: list.slice(0, 3).map((t) => t.name) };
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    }

    return { refresh, tools, status, probe };
  }

  g.MCP = { createClient, toolName, PROTOCOL };
})(typeof globalThis !== 'undefined' ? globalThis : self);

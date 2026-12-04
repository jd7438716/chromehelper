/* lib/deepseek.js — DeepSeek 客户端（classic script，供 SW / preview 共用）
 * 走 Anthropic 兼容端点：/anthropic/v1/messages（流式）
 * 搜索/抓取走 REST：/v1/tools/search、/v1/tools/fetch
 */
(function (g) {
  const BASE = 'https://api.deepseek.com';

  function authHeaders(apiKey) {
    return {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + apiKey,
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    };
  }

  async function readError(res) {
    let body = '';
    try { body = await res.text(); } catch (_) {}
    let msg = body;
    try {
      const j = JSON.parse(body);
      msg = j?.error?.message || j?.message || body;
    } catch (_) {}
    return 'DeepSeek HTTP ' + res.status + ': ' + String(msg).slice(0, 400);
  }

  /**
   * 流式对话。yield 事件：
   *   {type:'block_start', index, block}
   *   {type:'text', index, text}        {type:'thinking', index, text}
   *   {type:'input_json', index, partial}
   *   {type:'block_stop', index}
   *   {type:'message_delta', stopReason, usage}
   */
  async function* streamMessages({ apiKey, model, system, messages, tools, maxTokens = 4096, thinking, signal }) {
    const body = { model, max_tokens: maxTokens, messages, stream: true };
    if (system) body.system = system;
    if (tools && tools.length) body.tools = tools;
    if (thinking === false) body.thinking = { type: 'disabled' };

    const res = await fetch(BASE + '/anthropic/v1/messages', {
      method: 'POST',
      headers: authHeaders(apiKey),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error(await readError(res));
    if (!res.body) throw new Error('响应无 body（当前环境不支持流式读取）');

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let done = false;
    while (!done) {
      const r = await reader.read();
      if (r.done) break;
      buf += dec.decode(r.value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      let evName = null;
      for (const line of lines) {
        if (line.startsWith('event:')) { evName = line.slice(6).trim(); continue; }
        if (!line.startsWith('data:')) { if (!line.trim()) evName = null; continue; }
        const raw = line.slice(5).trim();
        if (!raw) continue;
        let j; try { j = JSON.parse(raw); } catch (_) { continue; }
        const t = evName || j.type;
        if (t === 'content_block_start') {
          yield { type: 'block_start', index: j.index, block: j.content_block };
        } else if (t === 'content_block_delta') {
          const d = j.delta || {};
          if (d.type === 'text_delta') yield { type: 'text', index: j.index, text: d.text };
          else if (d.type === 'thinking_delta') yield { type: 'thinking', index: j.index, text: d.thinking };
          else if (d.type === 'input_json_delta') yield { type: 'input_json', index: j.index, partial: d.partial_json };
        } else if (t === 'content_block_stop') {
          yield { type: 'block_stop', index: j.index };
        } else if (t === 'message_delta') {
          yield { type: 'message_delta', stopReason: j.delta?.stop_reason, usage: j.usage };
        } else if (t === 'message_stop') {
          done = true;
          break;
        } else if (t === 'error') {
          throw new Error('DeepSeek 流错误: ' + String(j?.error?.message || raw).slice(0, 300));
        }
      }
      if (done) break;
    }
    try { await reader.cancel(); } catch (_) {}
  }

  /** REST 搜索（5 元/千次，只有成功且有结果才计费） */
  async function search({ apiKey, query, count = 8, needContent = true }) {
    const res = await fetch(BASE + '/v1/tools/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ query, count, need_content: needContent }),
    });
    if (!res.ok) throw new Error(await readError(res));
    return res.json();
  }

  /** REST 抓取网页正文（Markdown） */
  async function fetchUrl({ apiKey, url }) {
    const res = await fetch(BASE + '/v1/tools/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) throw new Error(await readError(res));
    return res.json();
  }

  /**
   * 把一次流式调用收成完整的 blocks 数组（agent 循环需要「完整的一轮」）。
   * 同时把增量事件透传给 onEvent，供 UI 实时渲染。
   * 返回 { blocks, stopReason, usage }
   */
  async function collect(req, onEvent) {
    const blocks = new Map();
    let stopReason = null;
    let usage = null;
    const emit = onEvent || (() => {});

    for await (const ev of streamMessages(req)) {
      if (ev.type === 'block_start') {
        const b = { ...ev.block };
        if (b.type === 'text') b.text = '';
        if (b.type === 'thinking') b.thinking = '';
        if (b.type === 'tool_use') b._json = '';
        blocks.set(ev.index, b);
        if (b.type === 'tool_use') emit({ type: 'tool_block', index: ev.index, id: b.id, name: b.name });
      } else if (ev.type === 'text') {
        const b = blocks.get(ev.index); if (b) b.text += ev.text;
        emit({ type: 'delta', kind: 'text', text: ev.text });
      } else if (ev.type === 'thinking') {
        const b = blocks.get(ev.index); if (b) b.thinking += ev.text;
        emit({ type: 'delta', kind: 'thinking', text: ev.text });
      } else if (ev.type === 'input_json') {
        const b = blocks.get(ev.index); if (b) b._json += ev.partial;
      } else if (ev.type === 'block_stop') {
        const b = blocks.get(ev.index);
        if (b && b.type === 'tool_use') {
          try { b.input = JSON.parse(b._json || '{}'); } catch (_) { b.input = {}; }
          delete b._json;
          emit({ type: 'tool_input', index: ev.index, id: b.id, input: b.input });
        }
      } else if (ev.type === 'message_delta') {
        if (ev.stopReason) stopReason = ev.stopReason;
        if (ev.usage) usage = ev.usage;
      }
    }

    const out = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
    return { blocks: out, stopReason, usage };
  }

  g.DS = { streamMessages, collect, search, fetchUrl };
})(typeof globalThis !== 'undefined' ? globalThis : self);

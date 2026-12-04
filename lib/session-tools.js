/* lib/session-tools.js — 会话导出 / 搜索 / 用量统计（纯函数，不碰 chrome 与 DOM，可单测）
 *
 * 放在 lib 里而不是 sidepanel.js 里，是为了能用 node 直接测：
 * dev/test-sessions.mjs 加载本文件，验 markdown 结构、搜索命中、用量累加与费用估算。
 */
(function (g) {
  const SKIP_THINKING = true;

  function pad(n) { return String(n).padStart(2, '0'); }

  function stamp(t) {
    const d = new Date(t || Date.now());
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /** 内容里出现三反引号时换成四反引号，避免把 markdown 结构撑破 */
  function fence(text, lang) {
    const s = String(text == null ? '' : text);
    const mark = s.includes('```') ? '````' : '```';
    return mark + (lang || '') + '\n' + s.replace(/\s+$/, '') + '\n' + mark;
  }

  function blockText(b) {
    if (!b) return '';
    if (typeof b === 'string') return b;
    if (b.type === 'text') return String(b.text || '');
    if (b.type === 'tool_result') {
      const c = b.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.map((x) => (x && x.type === 'text' ? x.text : x && x.type === 'image' ? '[图片]' : '[' + (x && x.type) + ']')).join('\n');
      return c == null ? '' : JSON.stringify(c);
    }
    return '';
  }

  function argsText(input) {
    if (input == null) return '';
    try { return JSON.stringify(input, null, 2); } catch (_) { return String(input); }
  }

  function messageToMarkdown(msg) {
    const out = [];
    const role = msg && msg.role;
    const blocks = Array.isArray(msg && msg.content) ? msg.content : [{ type: 'text', text: String((msg && msg.content) || '') }];
    const title = role === 'assistant' ? '助手' : role === 'user' ? '用户' : role || '消息';
    const pieces = [];
    for (const b of blocks) {
      if (!b) continue;
      if (b.type === 'thinking') {
        if (SKIP_THINKING) continue;
        pieces.push('（思考）\n' + fence(b.thinking || b.text || ''));
        continue;
      }
      if (b.type === 'text') {
        const t = String(b.text || '').trim();
        // 正文里自带三反引号（用户贴了代码）时，用四反引号围栏包住，别把导出文档的结构撑破
        if (t) pieces.push(t.includes('```') ? fence(t) : t);
        continue;
      }
      if (b.type === 'tool_use') {
        pieces.push('**调用工具** `' + b.name + '`\n' + fence(argsText(b.input), 'json'));
        continue;
      }
      if (b.type === 'tool_result') {
        const t = blockText(b).trim();
        pieces.push((b.is_error ? '**工具结果（失败）**' : '**工具结果**') + '\n' + fence(t || '(空)'));
        continue;
      }
    }
    if (!pieces.length) return out;
    out.push('## ' + title, '', pieces.join('\n\n'), '');
    return out;
  }

  /** 单个会话 → markdown 文本 */
  function toMarkdown(session, opts) {
    const o = opts || {};
    const s = session || {};
    const lines = [];
    lines.push('# ' + (s.title || '未命名对话'), '');
    const meta = [];
    if (o.model) meta.push('模型 ' + o.model);
    if (s.updatedAt) meta.push('更新于 ' + stamp(s.updatedAt));
    if (s.usage) meta.push(`用量 ↑${s.usage.input || 0} ↓${s.usage.output || 0}` + (s.usage.turns ? ` · ${s.usage.turns} 轮` : ''));
    if (meta.length) lines.push('> ' + meta.join(' · '), '');
    if (s.summary) lines.push('> 早前对话摘要：' + String(s.summary).replace(/\n+/g, ' ').slice(0, 400), '');
    const msgs = Array.isArray(s.messages) ? s.messages : [];
    if (!msgs.length) {
      lines.push('_（空对话）_', '');
    } else {
      for (const m of msgs) lines.push(...messageToMarkdown(m));
    }
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  /**
   * 关键词搜索：标题与消息正文都算。
   * 返回 [{ session, hits, snippet }]，顺序与传入顺序一致（调用方保证新的在前）。
   */
  function search(sessions, query) {
    const list = Array.isArray(sessions) ? sessions : [];
    const q = String(query == null ? '' : query).trim().toLowerCase();
    if (!q) return list.map((session) => ({ session, hits: 0, snippet: null }));
    const out = [];
    for (const s of list) {
      let hits = 0;
      let snippet = null;
      const title = String(s.title || '');
      if (title.toLowerCase().includes(q)) {
        hits++;
        snippet = snippet || title;
      }
      const msgs = Array.isArray(s.messages) ? s.messages : [];
      for (const m of msgs) {
        const text = blockText({ type: 'tool_result', content: m && m.content }) + ' ' + (Array.isArray(m && m.content)
          ? m.content.map((b) => blockText(b)).join(' ')
          : String((m && m.content) || ''));
        const lower = text.toLowerCase();
        let at = lower.indexOf(q);
        while (at >= 0) {
          hits++;
          if (snippet == null) {
            const from = Math.max(0, at - 40);
            const to = Math.min(text.length, at + q.length + 40);
            snippet = (from > 0 ? '…' : '') + text.slice(from, to).replace(/\s+/g, ' ').trim() + (to < text.length ? '…' : '');
          }
          at = lower.indexOf(q, at + q.length);
          if (hits > 50) break;
        }
      }
      if (hits) out.push({ session: s, hits, snippet });
    }
    return out;
  }

  function addUsage(session, usage) {
    if (!session || !usage) return session;
    const cur = session.usage || { input: 0, output: 0, turns: 0 };
    session.usage = {
      input: (cur.input || 0) + (Number(usage.input) || 0),
      output: (cur.output || 0) + (Number(usage.output) || 0),
      turns: (cur.turns || 0) + 1,
    };
    return session;
  }

  function sumUsage(sessions) {
    const total = { input: 0, output: 0, turns: 0 };
    for (const s of Array.isArray(sessions) ? sessions : []) {
      const u = s && s.usage;
      if (!u) continue;
      total.input += Number(u.input) || 0;
      total.output += Number(u.output) || 0;
      total.turns += Number(u.turns) || 0;
    }
    return total;
  }

  /**
   * 费用估算：单价单位是「元 / 百万 tokens」。
   * 单价没填就返回 null —— 宁可显示"未配置"，也不要编一个假价格。
   */
  function estimateCost(usage, priceIn, priceOut) {
    const pin = Number(priceIn);
    const pout = Number(priceOut);
    if (!usage || !isFinite(pin) || !isFinite(pout) || pin < 0 || pout < 0) return null;
    if (!(pin > 0) && !(pout > 0)) return null;
    const cost = ((Number(usage.input) || 0) / 1e6) * pin + ((Number(usage.output) || 0) / 1e6) * pout;
    return Math.round(cost * 1e6) / 1e6;
  }

  function formatTokens(n) {
    const v = Number(n) || 0;
    if (v < 1000) return String(v);
    if (v < 1e6) return (v / 1000).toFixed(v < 1e4 ? 1 : 0) + 'k';
    return (v / 1e6).toFixed(2) + 'M';
  }

  function formatCost(c) {
    if (c == null) return '';
    if (c > 0 && c < 0.01) return '¥' + c.toFixed(4);
    return '¥' + c.toFixed(2);
  }

  /** 合法的下载文件名：去掉路径分隔符与危险字符 */
  function fileName(label, at) {
    const d = new Date(at || Date.now());
    const t = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    const safe = String(label || '对话').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || '对话';
    return `${safe}-${t}.md`;
  }

  g.SESSION_TOOLS = { toMarkdown, search, addUsage, sumUsage, estimateCost, formatTokens, formatCost, fileName, stamp };
})(typeof globalThis !== 'undefined' ? globalThis : self);

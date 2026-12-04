/* lib/compact.js — 上下文压缩
 * 思路：长对话不能整体塞给模型。把「较老的完整轮次」交给模型压成一段工作记录，
 * 存到会话的 summary 里并注入 system prompt；messages 只保留最近几轮。
 * 这样既能无限对话，又不会破坏 tool_use / tool_result 的配对。
 */
(function (g) {
  /** 粗略 token 估算：中英混排按 3 字符 ≈ 1 token，偏保守 */
  function estimateTokens(messages) {
    if (!messages || !messages.length) return 0;
    let n = 0;
    for (const m of messages) {
      let s;
      try { s = JSON.stringify(m); } catch (_) { s = String(m); }
      n += Math.ceil(s.length / 3);
    }
    return n;
  }

  /**
   * 计算压缩切点。
   * 切点只能落在「用户发起的普通消息」（content 是字符串）之前 —— 这样 head 内部
   * 的 tool_use / tool_result 一定成对，tail 也一定从一条干净的用户消息开始。
   */
  function planCompaction(messages, opts) {
    const o = opts || {};
    const keepTail = o.keepTail || 6;
    const list = messages || [];
    if (list.length <= keepTail + 2) return null;

    let cut = list.length - keepTail;
    while (cut > 0) {
      const m = list[cut];
      if (m && m.role === 'user' && typeof m.content === 'string') break;
      cut--;
    }
    if (cut <= 1) return null; // 前面没有足够的历史可压缩

    return { head: list.slice(0, cut), tail: list.slice(cut), cutIndex: cut };
  }

  /** 构造摘要请求：不带工具、关思考，要求保留可复用的结论 */
  function buildSummarizeRequest(opts) {
    const o = opts || {};
    const lines = [];
    const system = [
      '你在压缩一段「浏览器操作助手」与用户的历史对话，供后续轮次继续工作使用。',
      '要求：',
      '1. 输出不超过 400 字的结构化工作记录，直接输出内容本身，不要客套话。',
      '2. 必须保留：用户的目标与偏好、已确认的事实（商品/价格/型号/结论/来源）、已经执行过的关键操作及其结果。',
      '3. 必须标注未完成的下一步。',
      '4. 不要保留页面元素的 id（如 e12）——它们在页面刷新后必定失效，保留会造成误点。',
      '5. 不要编造对话里没有的信息。',
    ].join('\n');

    const messages = [];
    if (o.previous) {
      messages.push({ role: 'user', content: '【更早的摘要，需要与新内容合并】\n' + o.previous });
      messages.push({ role: 'assistant', content: [{ type: 'text', text: '已了解，继续。' }] });
    }
    messages.push({ role: 'user', content: '【需要压缩的历史对话】\n以下是原始消息序列，请按上面的要求压缩。' });
    messages.push({ role: 'assistant', content: [{ type: 'text', text: '开始压缩。' }] });
    // 历史原样作为「工具结果/上下文」附在最后一条用户消息里，避免与角色交替冲突
    lines.push('--- 以下为历史消息 ---');
    for (const m of o.head || []) {
      const role = m.role === 'assistant' ? '助手' : m.role === 'user' ? '用户' : m.role;
      let text = '';
      if (typeof m.content === 'string') text = m.content;
      else if (Array.isArray(m.content)) {
        text = m.content.map((b) => {
          if (b.type === 'text') return b.text;
          if (b.type === 'thinking') return '';
          if (b.type === 'tool_use') return `[调用工具 ${b.name} 参数 ${JSON.stringify(b.input).slice(0, 200)}]`;
          if (b.type === 'tool_result') return `[工具结果 ${String(b.content || '').slice(0, 600)}]`;
          return '';
        }).filter(Boolean).join('\n');
      }
      if (text) lines.push(`\n### ${role}\n${text}`);
    }
    messages.push({ role: 'user', content: lines.join('\n') });
    return { system, messages, tools: [] };
  }

  /** 从 collect 的 blocks 里取出纯文本 */
  function extractText(blocks) {
    return (blocks || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text || '')
      .join('')
      .trim();
  }

  g.COMPACT = { estimateTokens, planCompaction, buildSummarizeRequest, extractText };
})(typeof globalThis !== 'undefined' ? globalThis : self);

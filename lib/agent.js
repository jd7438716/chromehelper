/* lib/agent.js — 通用 agent 循环（classic script）
 * 不关心宿主：工具执行、流式回调、审批回调都从参数注入。
 * 宿主要提供：
 *   callModel(req, handlers)  -> 见 background.js
 *   tools: [{name, description, input_schema, run(input, ctx)}]
 *   onEvent(e)                 UI 事件
 *   authorize(toolUse)         -> Promise<boolean>  true 表示允许执行（可在此弹人工确认）
 */
(function (g) {
  const MAX_STEPS = 12;

  function toBlocks(raw) {
    // 只回传 Anthropic 接受的块；补充 name/id 以便下一轮正确配对
    return raw
      .map((b) => {
        if (!b) return null;
        if (b.type === 'text') return { type: 'text', text: b.text || '' };
        if (b.type === 'thinking') return b.signature ? { type: 'thinking', thinking: b.thinking || '', signature: b.signature } : { type: 'thinking', thinking: b.thinking || '' };
        if (b.type === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input || {} };
        return null;
      })
      .filter(Boolean);
  }

  /** 把工具的返回值压成一段文本（模型读的是文本） */
  function renderToolResult(text, ok) {
    const head = ok ? '' : '[工具执行失败] ';
    return head + String(text ?? '').slice(0, 12000);
  }

  /**
   * 跑一轮完整对话（可能包含多次工具调用）。
   * 返回 { messages, usage, stopReason }
   */
  async function runTurn({ apiKey, model, system, history, tools, callModel, onEvent, authorize, signal, thinking }) {
    const toolMap = new Map(tools.map((t) => [t.name, t]));
    const decls = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
    const messages = history.slice();
    let usage = { input: 0, output: 0 };

    for (let step = 0; step < MAX_STEPS; step++) {
      if (signal && signal.aborted) throw new Error('已停止');
      onEvent({ type: 'step_start', step });

      const { blocks, stopReason, usage: u } = await callModel(
        { apiKey, model, system, messages, tools: decls, thinking, signal },
        onEvent,
      );
      if (u) {
        usage.input += u.input_tokens || 0;
        usage.output += u.output_tokens || 0;
      }
      const assistantBlocks = toBlocks(blocks);
      messages.push({ role: 'assistant', content: assistantBlocks });

      const toolUses = assistantBlocks.filter((b) => b.type === 'tool_use');
      if (stopReason !== 'tool_use' || toolUses.length === 0) {
        return { messages, usage, stopReason };
      }

      const results = [];
      for (const tu of toolUses) {
        if (signal && signal.aborted) throw new Error('已停止');
        const tool = toolMap.get(tu.name);
        onEvent({ type: 'tool_start', id: tu.id, name: tu.name, input: tu.input });

        if (!tool) {
          const text = '未知工具：' + tu.name;
          results.push({ type: 'tool_result', tool_use_id: tu.id, content: text, is_error: true });
          onEvent({ type: 'tool_end', id: tu.id, ok: false, summary: text });
          continue;
        }
        try {
          let gateNote = '';
          if (authorize) {
            const d = await authorize(tu);
            const isObj = d !== null && typeof d === 'object';
            const ok = isObj ? !!d.allow : !!d;
            if (isObj && d.note) gateNote = String(d.note);
            if (!ok) {
              const content = gateNote || '用户拒绝执行该操作。';
              results.push({ type: 'tool_result', tool_use_id: tu.id, content, is_error: true });
              onEvent({ type: 'tool_end', id: tu.id, ok: false, summary: content, denied: true });
              continue;
            }
          }
          const out = await tool.run(tu.input || {}, { signal, step });
          const text = renderToolResult(out, true);
          // 把「人工确认过」这件事写进工具结果，模型下一轮才知道自己是被放行的
          const content = gateNote ? `（${gateNote}）\n` + text : text;
          results.push({ type: 'tool_result', tool_use_id: tu.id, content });
          onEvent({ type: 'tool_end', id: tu.id, ok: true, summary: (gateNote ? gateNote + ' · ' : '') + text.slice(0, 300) });
        } catch (err) {
          const text = '执行出错：' + (err && err.message ? err.message : String(err));
          results.push({ type: 'tool_result', tool_use_id: tu.id, content: text, is_error: true });
          onEvent({ type: 'tool_end', id: tu.id, ok: false, summary: text, error: true });
        }
      }
      messages.push({ role: 'user', content: results });
    }
    return { messages, usage, stopReason: 'max_steps' };
  }

  g.AGENT = { runTurn, MAX_STEPS };
})(typeof globalThis !== 'undefined' ? globalThis : self);

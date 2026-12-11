/* lib/agent.js — 通用 agent 循环（classic script）
 * 不关心宿主：工具执行、流式回调、审批回调都从参数注入。
 * 宿主要提供：
 *   callModel(req, handlers)  -> 见 background.js
 *   tools: [{name, description, input_schema, run(input, ctx)}]
 *   onEvent(e)                 UI 事件
 *   authorize(toolUse)         -> Promise<boolean>  true 表示允许执行（可在此弹人工确认）
 */
(function (g) {
  // std: STD-001 | Anthropic Messages API 2023-06-01（tool_use ↔ tool_result 配对）| 同一步的每个 tool_use 都必须有且只有一个 tool_result
  // std: STD-011 | 项目代码约定（IIFE / 零依赖 / 中文注释）| 常量集中定义，各只一处
  const MAX_STEPS = 40; // 单轮最多模型调用步数（原 12 步会在抖音类长流程中途静默停下）
  const MAX_CONTINUATIONS = 3; // 宿主最多自动续跑次数（由 sidepanel.js#runAgent 消费）
  const STUCK_HINT = '同一调用已连续失败两次，停止重试，改用其它办法或向用户说明';
  const CONTINUE_PROMPT = '继续完成刚才没做完的事，不要重复已经失败的调用';
  const UNSENT_PREFIX = '因同一调用连续失败，本轮已停止：未执行该调用。';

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
   * 稳定序列化：键序无关、深度受限（≤6 层）。
   * std: STD-005 | OWASP ASVS 4.0.3 V5（输入校验 / 反序列化）| tool_use.input 视为不可信：不 eval、限深、异常降级为 String()
   */
  function stableKey(v, depth) {
    const d = depth || 0;
    if (d > 6) return '"…"'; // 超深直接裁剪，防环/防爆
    if (v === null || typeof v !== 'object') {
      const s = JSON.stringify(v === undefined ? null : v);
      return s === undefined ? '"?"' : s;
    }
    if (Array.isArray(v)) return '[' + v.map((x) => stableKey(x, d + 1)).join(',') + ']';
    const keys = Object.keys(v).sort(); // 键序无关（AC2.5）
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableKey(v[k], d + 1)).join(',') + '}';
  }

  /** 失败签名 = 工具名 + 稳定入参 + 错误文案；任一段不同即视为不同失败（AC2.1 / AC2.6） */
  function failSig(name, input, errText) {
    try { return name + '\u0000' + stableKey(input, 0) + '\u0000' + errText; }
    catch (_) { return name + '\u0000' + String(input) + '\u0000' + errText; }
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
    // 失败连击状态：作用域=本次 runTurn（跨 step 累计，不跨轮）
    let lastSig = '';
    let streak = 0;

    /** 返回 true = 命中早停（连续第 2 次同一签名失败，AC2.1） */
    function noteResult(ok, sig) {
      if (ok) { lastSig = ''; streak = 0; return false; } // 成功重置连击（AC2.5）
      if (sig && sig === lastSig) streak += 1;
      else { lastSig = sig; streak = 1; }
      return streak >= 2;
    }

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
      let stuck = false;

      /** 统一落库 + 事件上报；ok=false 时判连击，命中则追加 STUCK_HINT 并置 stuck（AC2.3） */
      function pushResult(ok, tu, content, extra) {
        let text = content;
        let hit = false;
        if (ok) {
          noteResult(true, '');
        } else {
          hit = noteResult(false, failSig(tu.name, tu.input, content));
          if (hit) { text = content + '\n\n' + STUCK_HINT; stuck = true; }
        }
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: text, is_error: !ok });
        // summary 必须让 UI 也能看到「别再重试」（AC2.3）
        const summary = hit
          ? (content.length > 200 ? content.slice(0, 200) + '… ' : content + ' ') + STUCK_HINT
          : text.slice(0, 300);
        onEvent({ type: 'tool_end', id: tu.id, ok, summary, ...(extra || {}) });
      }

      for (const tu of toolUses) {
        if (signal && signal.aborted) throw new Error('已停止');
        const tool = toolMap.get(tu.name);
        onEvent({ type: 'tool_start', id: tu.id, name: tu.name, input: tu.input });

        if (!tool) {
          pushResult(false, tu, '未知工具：' + tu.name);
          if (stuck) break;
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
              pushResult(false, tu, gateNote || '用户拒绝执行该操作。', { denied: true });
              if (stuck) break;
              continue;
            }
          }
          const out = await tool.run(tu.input || {}, { signal, step });
          const text = renderToolResult(out, true);
          // 把「人工确认过」这件事写进工具结果，模型下一轮才知道自己是被放行的
          const content = gateNote ? `（${gateNote}）\n` + text : text;
          pushResult(true, tu, content);
        } catch (err) {
          const text = '执行出错：' + (err && err.message ? err.message : String(err));
          pushResult(false, tu, text, { error: true });
          if (stuck) break;
        }
      }

      if (stuck) {
        // 提前返回前补齐同一步未执行的 tool_use，保证无悬挂 id（AC2.4 / INV-1）
        for (let k = results.length; k < toolUses.length; k++) {
          const rest = toolUses[k];
          results.push({ type: 'tool_result', tool_use_id: rest.id, content: UNSENT_PREFIX, is_error: true });
          onEvent({ type: 'tool_end', id: rest.id, ok: false, summary: UNSENT_PREFIX });
        }
        messages.push({ role: 'user', content: results });
        return { messages, usage, stopReason: 'stuck' };
      }

      messages.push({ role: 'user', content: results });
    }
    return { messages, usage, stopReason: 'max_steps' };
  }

  // std: STD-002 | 项目内部运行期契约（AGENT 全局导出 / stopReason 取值）| 只追加键；stopReason 新增 'stuck'
  g.AGENT = { runTurn, MAX_STEPS, MAX_CONTINUATIONS, STUCK_HINT, CONTINUE_PROMPT };
})(typeof globalThis !== 'undefined' ? globalThis : self);

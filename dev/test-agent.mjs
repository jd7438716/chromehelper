// dev/test-agent.mjs — agent 循环（lib/agent.js）的纯逻辑测试
// 用法: node dev/test-agent.mjs
//
// 这里不碰 DOM 也不碰 chrome：工具执行、模型调用、审批全用假实现注入，
// 专门盯「最容易静默回归」的几条：工具结果配对、审批拒绝、异常包装、最大步数、中止。
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

const code = await readFile('lib/agent.js', 'utf8');
const sandbox = { console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const { runTurn, MAX_STEPS } = sandbox.AGENT;

// 一次模型回答：text / tool_use 由参数拼
const reply = (parts, stopReason = 'end_turn', usage = { input_tokens: 10, output_tokens: 5 }) => ({
  blocks: parts,
  stopReason,
  usage,
});
const text = (t) => ({ type: 'text', text: t });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });

/** 按顺序吐出预设回答的假模型；记录每次收到的 messages 快照 */
function fakeModel(replies) {
  const seen = [];
  let i = 0;
  return {
    seen,
    callModel: async (req) => {
      seen.push(JSON.parse(JSON.stringify(req.messages)));
      const r = replies[Math.min(i, replies.length - 1)];
      i++;
      if (typeof r === 'function') return r(req);
      return r;
    },
    calls: () => i,
  };
}

const baseTools = (run) => [{ name: 'do_thing', description: 'd', input_schema: { type: 'object' }, run }];

console.log('\n[1] 纯文本回答');
{
  const m = fakeModel([reply([text('你好')])]);
  const events = [];
  const res = await runTurn({ history: [], tools: [], callModel: m.callModel, onEvent: (e) => events.push(e.type) });
  ok('只跑一步', m.calls() === 1);
  ok('messages = 助手一条', res.messages.length === 1 && res.messages[0].role === 'assistant');
  ok('返回 stopReason', res.stopReason === 'end_turn');
  ok('usage 累加', res.usage.input === 10 && res.usage.output === 5);
  ok('事件有 step_start', events[0] === 'step_start');
  ok('history 原数组不被改', (() => { const h = []; runTurn({ history: h, tools: [], callModel: m.callModel, onEvent: () => {} }); return h.length === 0; })());
}

console.log('\n[2] 工具调用与结果配对');
{
  let ran = null;
  const tool = { name: 'do_thing', description: 'd', input_schema: { type: 'object' }, run: async (input) => { ran = input; return '工具输出'; } };
  const m = fakeModel([
    reply([text('我来做'), toolUse('t1', 'do_thing', { a: 1 })], 'tool_use'),
    reply([text('做完了')]),
  ]);
  const events = [];
  const res = await runTurn({ history: [], tools: [tool], callModel: m.callModel, onEvent: (e) => events.push(e) });
  ok('工具被执行且拿到参数', ran && ran.a === 1);
  ok('消息顺序：assistant → user(tool_result) → assistant', res.messages.map((x) => x.role).join(',') === 'assistant,user,assistant');
  const tr = res.messages[1].content[0];
  ok('tool_result 对应 tool_use_id', tr.type === 'tool_result' && tr.tool_use_id === 't1');
  ok('结果文本正确', tr.content === '工具输出');
  ok('tool_start / tool_end 事件成对', events.filter((e) => e.type === 'tool_start').length === 1 && events.filter((e) => e.type === 'tool_end').length === 1);
  ok('usage 跨两步累加', res.usage.input === 20 && res.usage.output === 10);
  ok('第二轮模型能看到 tool_result', JSON.stringify(m.seen[1]).includes('工具输出'));
}

console.log('\n[3] 审批与门禁');
{
  const mk = (auth) => {
    const calls = { run: 0, auth: 0 };
    const tool = { name: 'do_thing', description: 'd', input_schema: { type: 'object' }, run: async () => { calls.run++; return 'ok'; } };
    const m = fakeModel([reply([toolUse('t1', 'do_thing', {})], 'tool_use'), reply([text('done')])]);
    return {
      calls,
      run: () => runTurn({
        history: [], tools: [tool], callModel: m.callModel,
        onEvent: () => {},
        authorize: async () => { calls.auth++; return auth; },
      }),
      m,
    };
  };

  {
    const t = mk(false);
    const res = await t.run();
    ok('authorize=false → 工具不执行', t.calls.run === 0);
    ok('拒绝理由是默认文案', res.messages[1].content[0].content.includes('用户拒绝'));
    ok('拒绝结果标了 is_error', res.messages[1].content[0].is_error === true);
  }
  {
    const t = mk({ allow: false, note: '未执行（元素不在当前快照里）' });
    const res = await t.run();
    ok('authorize 返回对象时用它的 note', res.messages[1].content[0].content === '未执行（元素不在当前快照里）');
  }
  {
    const t = mk({ allow: true, note: '自动档放行 · 提交类 · a.com' });
    const res = await t.run();
    ok('放行时工具真执行', t.calls.run === 1);
    ok('门禁说明写进工具结果（模型才知道被放行）', res.messages[1].content[0].content.startsWith('（自动档放行 · 提交类 · a.com）'));
  }
}

console.log('\n[4] 异常包装');
{
  const boom = { name: 'do_thing', description: 'd', input_schema: { type: 'object' }, run: async () => { throw new Error('页面炸了'); } };
  const m = fakeModel([reply([toolUse('t1', 'do_thing', {})], 'tool_use'), reply([text('done')])]);
  const res = await runTurn({ history: [], tools: [boom], callModel: m.callModel, onEvent: () => {} });
  const tr = res.messages[1].content[0];
  ok('工具抛错被包成 tool_result', tr.is_error === true && tr.content.startsWith('执行出错：页面炸了'));
}
{
  const m = fakeModel([reply([toolUse('t9', 'ghost_tool', {})], 'tool_use'), reply([text('done')])]);
  const res = await runTurn({ history: [], tools: [], callModel: m.callModel, onEvent: () => {} });
  ok('未知工具不炸循环', res.messages[1].content[0].content.includes('未知工具：ghost_tool'));
}
{
  const tool = { name: 'big', description: 'd', input_schema: { type: 'object' }, run: async () => 'x'.repeat(20000) };
  const m = fakeModel([reply([toolUse('t1', 'big', {})], 'tool_use'), reply([text('done')])]);
  const res = await runTurn({ history: [], tools: [tool], callModel: m.callModel, onEvent: () => {} });
  ok('超长工具输出被截断到 12000', res.messages[1].content[0].content.length === 12000);
}

console.log('\n[5] 最大步数与中止');
{
  let n = 0;
  const loopModel = async () => { n++; return reply([toolUse('t' + n, 'do_thing', {})], 'tool_use'); };
  const tool = { name: 'do_thing', description: 'd', input_schema: { type: 'object' }, run: async () => 'again' };
  const res = await runTurn({ history: [], tools: [tool], callModel: loopModel, onEvent: () => {} });
  ok('到达 MAX_STEPS 就收手', res.stopReason === 'max_steps' && n === MAX_STEPS, `steps=${n}/${MAX_STEPS}`);
  ok('每步都留下了 tool_result', res.messages.filter((m) => m.role === 'user').length === MAX_STEPS);
}
{
  const ac = new AbortController();
  ac.abort();
  let threw = '';
  try {
    await runTurn({ history: [], tools: [], callModel: async () => reply([text('hi')]), onEvent: () => {}, signal: ac.signal });
  } catch (e) { threw = e.message; }
  ok('已中止时立刻抛「已停止」', threw === '已停止', threw);
}
{
  // 第二步之前中止：工具执行中检查 signal
  const ac = new AbortController();
  const tool = { name: 'do_thing', description: 'd', input_schema: { type: 'object' }, run: async () => { ac.abort(); return 'x'; } };
  const m = fakeModel([reply([toolUse('t1', 'do_thing', {})], 'tool_use'), reply([text('done')])]);
  let threw = '';
  try {
    await runTurn({ history: [], tools: [tool], callModel: m.callModel, onEvent: () => {}, signal: ac.signal });
  } catch (e) { threw = e.message; }
  ok('工具执行中途中止也会抛', threw === '已停止', threw);
}

console.log('\n[6] 块清洗');
{
  const m = fakeModel([
    reply([
      { type: 'thinking', thinking: '内部', signature: 'sig-1' },
      { type: 'text', text: '答案' },
      { type: 'unknown_block', foo: 1 },
    ]),
  ]);
  const res = await runTurn({ history: [], tools: [], callModel: m.callModel, onEvent: () => {} });
  const blocks = res.messages[0].content;
  ok('保留 thinking 与 signature', blocks[0].type === 'thinking' && blocks[0].signature === 'sig-1');
  ok('丢弃未知块', blocks.length === 2);
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

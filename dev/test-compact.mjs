// dev/test-compact.mjs — 上下文压缩的纯逻辑测试
// 用法: node dev/test-compact.mjs
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const code = await readFile('lib/compact.js', 'utf8');
const sandbox = { console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const C = sandbox.COMPACT;

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

// 构造一段包含工具调用的真实形态历史
function buildHistory(turns) {
  const m = [];
  for (let i = 0; i < turns; i++) {
    m.push({ role: 'user', content: `第 ${i} 个问题：帮我查点什么` });
    m.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'browser_snapshot', input: {} }] });
    m.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: '页面内容'.repeat(50) }] });
    m.push({ role: 'assistant', content: [{ type: 'text', text: `第 ${i} 轮的回答` }] });
  }
  return m;
}

console.log('\n[1] token 估算');
{
  const small = [{ role: 'user', content: 'hi' }];
  const big = [{ role: 'user', content: 'x'.repeat(3000) }];
  ok('空数组为 0', C.estimateTokens([]) === 0);
  ok('null 安全', C.estimateTokens(null) === 0);
  ok('大文本估算更大', C.estimateTokens(big) > C.estimateTokens(small));
  ok('3000 字符 ≈ 1000 token 量级', C.estimateTokens(big) >= 900 && C.estimateTokens(big) <= 1200, String(C.estimateTokens(big)));
}

console.log('\n[2] 切点规划');
{
  const short = buildHistory(1);
  ok('太短不压缩', C.planCompaction(short, { keepTail: 6 }) === null);

  const long = buildHistory(8); // 32 条
  const plan = C.planCompaction(long, { keepTail: 6 });
  ok('长历史会压缩', !!plan);
  ok('head + tail 等于原长度', plan && plan.head.length + plan.tail.length === long.length);
  ok('tail 从一条「字符串 content 的用户消息」开始', plan && plan.tail[0].role === 'user' && typeof plan.tail[0].content === 'string');
  ok('head 不含未被回应的 tool_use', plan && (() => {
    const uses = new Set();
    const results = new Set();
    for (const m of plan.head) {
      const blocks = Array.isArray(m.content) ? m.content : [];
      for (const b of blocks) {
        if (b.type === 'tool_use') uses.add(b.id);
        if (b.type === 'tool_result') results.add(b.tool_use_id);
      }
    }
    return [...uses].every((id) => results.has(id));
  })());
}

console.log('\n[3] 切点永不拆散工具对（穷举 keepTail）');
{
  const long = buildHistory(6);
  let bad = 0;
  for (let k = 1; k <= 12; k++) {
    const plan = C.planCompaction(long, { keepTail: k });
    if (!plan) continue;
    const startsClean = plan.tail[0].role === 'user' && typeof plan.tail[0].content === 'string';
    const blocks = Array.isArray(plan.head[plan.head.length - 1].content) ? plan.head[plan.head.length - 1].content : [];
    const endsOpen = blocks.some((b) => b.type === 'tool_use');
    if (!startsClean || endsOpen) bad++;
  }
  ok('所有 keepTail 下切点都安全', bad === 0, 'bad=' + bad);
}

console.log('\n[4] 摘要请求结构');
{
  const long = buildHistory(8);
  const plan = C.planCompaction(long, { keepTail: 6 });
  const req = C.buildSummarizeRequest({ head: plan.head, previous: '' });
  ok('有 system', typeof req.system === 'string' && req.system.includes('压缩'));
  ok('不带工具', Array.isArray(req.tools) && req.tools.length === 0);
  ok('角色交替合法（无连续相同 role）', (() => {
    let prev = null;
    for (const m of req.messages) { if (m.role === prev && m.role !== 'user') return false; prev = m.role; }
    return true;
  })());
  ok('包含历史正文', JSON.stringify(req.messages).includes('第 0 个问题'));
  ok('明确要求不保留元素 id', req.system.includes('e12'));

  const withPrev = C.buildSummarizeRequest({ head: plan.head, previous: '旧摘要内容 ABC' });
  ok('带旧摘要时包含它', JSON.stringify(withPrev.messages).includes('旧摘要内容 ABC'));
}

console.log('\n[5] 文本抽取');
{
  ok('拼接 text 块', C.extractText([{ type: 'text', text: 'a' }, { type: 'thinking', thinking: 'x' }, { type: 'text', text: 'b' }]) === 'ab');
  ok('无文本返回空串', C.extractText([{ type: 'thinking', thinking: 'x' }]) === '');
  ok('空数组安全', C.extractText([]) === '');
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

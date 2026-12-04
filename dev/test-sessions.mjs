// dev/test-sessions.mjs — 会话导出 / 搜索 / 用量统计的纯逻辑测试
// 用法: node dev/test-sessions.mjs
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

const code = await readFile('lib/session-tools.js', 'utf8');
const sandbox = { console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const T = sandbox.SESSION_TOOLS;

const session = {
  id: 's1',
  title: '京东比价',
  updatedAt: new Date('2026-12-04T19:05:00+08:00').getTime(),
  usage: { input: 1200, output: 300, turns: 2 },
  messages: [
    { role: 'user', content: [{ type: 'text', text: '帮我比一下这个价格' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '内部推理不要导出' },
        { type: 'text', text: '我先看一下页面。' },
        { type: 'tool_use', id: 't1', name: 'browser_snapshot', input: { mode: 'full' } },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '可交互元素（3 个）' }] },
  ],
};

console.log('\n[1] 导出 markdown');
{
  const md = T.toMarkdown(session, { model: 'deepseek-flash' });
  ok('包含标题', md.startsWith('# 京东比价'));
  ok('包含用户原话', md.includes('帮我比一下这个价格'));
  ok('包含助手文本', md.includes('我先看一下页面。'));
  ok('包含工具名', md.includes('browser_snapshot'));
  ok('包含工具参数 JSON', md.includes('"mode": "full"'));
  ok('包含工具结果', md.includes('可交互元素（3 个）'));
  ok('默认不导出思考过程', !md.includes('内部推理不要导出'));
  ok('元信息带模型与用量', md.includes('deepseek-flash') && md.includes('↑1200'));
  ok('结尾只有一个换行', md.endsWith('\n') && !md.endsWith('\n\n'));

  const empty = T.toMarkdown({ id: 'x', title: '空', messages: [] });
  ok('空会话不炸且提示为空', empty.includes('# 空') && empty.includes('空对话'));

  const tricky = T.toMarkdown({
    id: 'y',
    title: '含反引号',
    messages: [{ role: 'assistant', content: [{ type: 'text', text: '代码：```js\n1\n```' }] }],
  });
  ok('内容里有三反引号时改用四反引号围栏', tricky.includes('````'));
  const fences = (tricky.match(/^````/gm) || []).length;
  ok('四反引号成对出现', fences === 2, 'fences=' + fences);
}

console.log('\n[2] 搜索');
{
  const other = {
    id: 's2',
    title: '天气',
    updatedAt: Date.now(),
    messages: [{ role: 'user', content: [{ type: 'text', text: '上海明天天气怎么样' }] }],
  };
  const list = [session, other];

  ok('空查询返回全部', T.search(list, '   ').length === 2);
  ok('命中标题', T.search(list, '京东').length === 1 && T.search(list, '京东')[0].session.id === 's1');
  ok('命中正文', T.search(list, '天气')[0].session.id === 's2');
  ok('命中工具结果里的字', T.search(list, '可交互元素')[0].session.id === 's1');
  ok('无命中返回空数组', T.search(list, '不存在的词').length === 0);

  const hit = T.search(list, '价格')[0];
  ok('片段包含关键词', typeof hit.snippet === 'string' && hit.snippet.includes('价格'), hit.snippet);
  ok('命中次数 >= 1', hit.hits >= 1, 'hits=' + hit.hits);

  const en = [{ id: 'e', title: 'Hello World', messages: [] }];
  ok('英文大小写不敏感', T.search(en, 'hello').length === 1);
}

console.log('\n[3] 用量与费用');
{
  const s = { messages: [] };
  T.addUsage(s, { input: 100, output: 20 });
  T.addUsage(s, { input: 50, output: 10 });
  ok('累加 tokens', s.usage.input === 150 && s.usage.output === 30);
  ok('累加轮数', s.usage.turns === 2);

  const total = T.sumUsage([s, { usage: { input: 5, output: 5, turns: 1 } }]);
  ok('汇总多个会话', total.input === 155 && total.output === 35 && total.turns === 3);

  ok('按单价估算（元/百万）', T.estimateCost({ input: 1e6, output: 500000 }, 1, 2) === 2);
  ok('单价为空时不估算', T.estimateCost({ input: 100, output: 100 }) === null);
  ok('单价为 0 时不估算', T.estimateCost({ input: 100, output: 100 }, 0, 0) === null);
  ok('负数单价不估算', T.estimateCost({ input: 100, output: 100 }, -1, 2) === null);

  ok('小额费用保留 4 位', T.formatCost(0.0012) === '¥0.0012');
  ok('常规费用保留 2 位', T.formatCost(0.5) === '¥0.50');
  ok('tokens 千位缩写', T.formatTokens(1200) === '1.2k' && T.formatTokens(3) === '3');
  ok('文件名合法（无分隔符/空格）', /^[^\\/:*?"<>|\s]+-\d{8}-\d{4}\.md$/.test(T.fileName('京东 / 比价', Date.now())), T.fileName('京东 / 比价'));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

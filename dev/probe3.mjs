// 第三轮：确认 Anthropic 端点上「自定义工具 + 服务端搜索」能否在同一轮混合使用，并摸清流式事件结构
const KEY = process.env.DEEPSEEK_API_KEY;
if (!KEY) {
  console.error('缺少 DEEPSEEK_API_KEY 环境变量，请先设置后再运行（不要把密钥写进代码）。');
  process.exit(1);
}
const BASE = 'https://api.deepseek.com/anthropic/v1/messages';
const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'x-api-key': KEY };
const log = (...a) => console.log(...a);
const hr = (t) => log(`\n${'-'.repeat(66)}\n${t}\n${'-'.repeat(66)}`);

const tools = [
  {
    name: 'snapshot_page',
    description: '读取当前网页标题与正文摘要',
    input_schema: { type: 'object', properties: { detail: { type: 'string', enum: ['short', 'full'] } }, required: [] },
  },
  { type: 'deepseek_web_search', name: 'deepseek_web_search' },
];

async function raw(body) {
  const res = await fetch(BASE, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

hr('1. 非流式：同一轮既用自定义工具又用服务端搜索');
{
  const r = await raw({
    model: 'deepseek-flash', max_tokens: 500, tools,
    messages: [{ role: 'user', content: '先用 snapshot_page 读一下当前页面，再用联网搜索查北京今天天气，最后一起汇报。' }],
  });
  log('HTTP', r.status, '| stop_reason:', r.json?.stop_reason);
  const blocks = r.json?.content || [];
  for (const b of blocks) {
    if (b.type === 'server_tool_use') log(`  server_tool_use: ${b.input?.action} ${JSON.stringify(b.input).slice(0, 90)}`);
    else if (b.type === 'web_search_tool_result') log(`  web_search_result: ${(b.content || []).length} 条`);
    else if (b.type === 'tool_use') log(`  TOOL_USE(自定义): ${b.name} ${JSON.stringify(b.input)} id=${b.id}`);
    else if (b.type === 'text') log(`  text: ${String(b.text).slice(0, 100)}`);
    else if (b.type === 'thinking') log(`  thinking: ${String(b.thinking).slice(0, 60)}...`);
    else log('  ', b.type);
  }
  if (r.status !== 200) log(r.text.slice(0, 300));
}

hr('2. 流式：事件类型与增量结构');
{
  const res = await fetch(BASE, {
    method: 'POST', headers: H,
    body: JSON.stringify({
      model: 'deepseek-flash', max_tokens: 400, tools, stream: true,
      messages: [{ role: 'user', content: '用 snapshot_page 读当前页面，然后告诉我页面标题。' }],
    }),
  });
  log('HTTP', res.status);
  const reader = res.body.getReader(); const dec = new TextDecoder();
  let buf = '', evts = new Map(), order = [];
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('event:')) continue;
      const ev = line.slice(6).trim();
      evts.set(ev, (evts.get(ev) || 0) + 1);
      if (!order.includes(ev)) order.push(ev);
    }
  }
  log('  事件顺序:', order.join(' → '));
  log('  计数:', JSON.stringify([...evts.entries()]));
}

hr('3. 工具结果回传（tool_use → tool_result 闭环）');
{
  const first = await raw({
    model: 'deepseek-flash', max_tokens: 300, tools,
    messages: [{ role: 'user', content: '用 snapshot_page 读当前页面。' }],
  });
  const blocks = first.json?.content || [];
  const tu = blocks.find((b) => b.type === 'tool_use');
  log('  第一轮 stop_reason:', first.json?.stop_reason, '| tool_use:', tu ? tu.name + ' id=' + tu.id : '(无)');
  if (tu) {
    const second = await raw({
      model: 'deepseek-flash', max_tokens: 300, tools,
      messages: [
        { role: 'user', content: '用 snapshot_page 读当前页面。' },
        { role: 'assistant', content: blocks },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu.id, content: '页面标题：百度一下，你就知道\n正文：搜索框、新闻列表……' }] },
      ],
    });
    const txt = (second.json?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    log('  第二轮 HTTP', second.status, '| stop:', second.json?.stop_reason, '| 回答:', String(txt).slice(0, 120));
  }
}

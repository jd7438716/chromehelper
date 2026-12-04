// 第二轮探针：Chat Completions vs Anthropic Messages 端点，在「自定义工具 + 服务端联网工具」混装时的真实行为
const KEY = process.env.DEEPSEEK_API_KEY;
if (!KEY) {
  console.error('缺少 DEEPSEEK_API_KEY 环境变量，请先设置后再运行（不要把密钥写进代码）。');
  process.exit(1);
}
const BASE = 'https://api.deepseek.com';
const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };
const log = (...a) => console.log(...a);
const cut = (s, n = 400) => (s == null ? '(null)' : String(s).slice(0, n));
const hr = (t) => log(`\n${'-'.repeat(66)}\n${t}\n${'-'.repeat(66)}`);

async function post(path, body) {
  const res = await fetch(BASE + path, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

const fnPage = { type: 'function', function: { name: 'snapshot_page', description: '读取当前网页内容', parameters: { type: 'object', properties: {} } } };
const srvNamed = { type: 'deepseek_web_search', name: 'deepseek_web_search' };
const srvBare = { type: 'deepseek_web_search' };
const Q = '用联网搜索查一下今天北京天气，不要调用任何页面工具。';

async function cc(label, tools, prompt = Q) {
  const r = await post('/chat/completions', { model: 'deepseek-flash', messages: [{ role: 'user', content: prompt }], tools, max_tokens: 300 });
  const m = r.json?.choices?.[0]?.message || {};
  const ann = m.annotations?.length || 0;
  const tc = m.tool_calls?.map((t) => t.function.name) || [];
  log(`${label}: HTTP ${r.status} | tool_calls=[${tc}] | citations=${ann} | content=${cut(m.content, 90)}`);
  if (r.status !== 200) log('   ', cut(r.text, 200));
  return { tc, ann };
}

async function anth(label, tools, prompt = Q) {
  const r = await post('/anthropic/v1/messages', { model: 'deepseek-flash', max_tokens: 300, tools, messages: [{ role: 'user', content: prompt }] });
  const blocks = r.json?.content?.map((b) => b.type + (b.type === 'server_tool_use' ? `:${b.input?.action}` : b.type === 'tool_use' ? `:${b.name}` : '')) || [];
  log(`${label}: HTTP ${r.status} | blocks=[${blocks.join(', ')}] | stop=${r.json?.stop_reason}`);
  if (r.status !== 200) log('   ', cut(r.text, 200));
  return blocks;
}

hr('A. CC: 只声明服务端工具');
await cc('  A1 named ', [srvNamed]);

hr('B. CC: 服务端工具 + 自定义工具 混装');
await cc('  B1 [srvNamed, fnPage]', [srvNamed, fnPage]);
await cc('  B2 [fnPage, srvNamed]', [fnPage, srvNamed]);
await cc('  B3 [srvBare, fnPage] ', [srvBare, fnPage]);
await cc('  B4 仅 fnPage（对照）', [fnPage]);

hr('C. Anthropic: 服务端工具 + 自定义工具 混装');
await anth('  C1 [srvNamed, fnPage]', [srvNamed, fnPage]);
await anth('  C2 仅 fnPage', [fnPage], '用 snapshot_page 读取当前网页');
await anth('  C3 仅服务端', [srvNamed]);

hr('D. REST Fetch 接口');
const f1 = await post('/v1/tools/fetch', { url: 'https://www.deepseek.com/' });
log('  fetch deepseek.com:', f1.status, '| title=', cut(f1.json?.title, 60), '| len=', f1.json?.content?.length, '| err=', cut(f1.json?.error?.message, 120));
const f2 = await post('/v1/tools/fetch', { url: 'https://www.baidu.com/' });
log('  fetch baidu.com   :', f2.status, '| title=', cut(f2.json?.title, 60), '| len=', f2.json?.content?.length, '| err=', cut(f2.json?.error?.message, 120));

hr('E. CC: 服务端工具在流式下的表现');
{
  const res = await fetch(BASE + '/chat/completions', {
    method: 'POST', headers: H,
    body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: Q }], tools: [srvNamed, fnPage], stream: true, max_tokens: 300 }),
  });
  const reader = res.body.getReader(); const dec = new TextDecoder();
  let buf = '', text = '', keys = new Map();
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const d = line.slice(6).trim(); if (d === '[DONE]') continue;
      let j; try { j = JSON.parse(d); } catch { continue; }
      const delta = j.choices?.[0]?.delta || {};
      for (const k of Object.keys(delta)) if (delta[k] != null) keys.set(k, (keys.get(k) || 0) + 1);
      if (delta.content) text += delta.content;
    }
  }
  log('  delta keys:', JSON.stringify([...keys.entries()]), '| text:', cut(text, 120));
}

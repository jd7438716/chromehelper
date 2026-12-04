// DeepSeek API 能力探针 —— 决定 agent 架构的关键问题，一次问清。
// 用法: node dev/probe.mjs            (全部)
//       node dev/probe.mjs stream     (只跑某组)
const KEY = process.env.DEEPSEEK_API_KEY;
if (!KEY) {
  console.error('缺少 DEEPSEEK_API_KEY 环境变量，请先设置后再运行（不要把密钥写进代码）。');
  process.exit(1);
}
const BASE = 'https://api.deepseek.com';
const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };

const log = (...a) => console.log(...a);
const cut = (s, n = 600) => (typeof s === 'string' ? s.slice(0, n) : JSON.stringify(s).slice(0, n));
const hr = (t) => log(`\n${'='.repeat(70)}\n${t}\n${'='.repeat(70)}`);

const fnPage = {
  type: 'function',
  function: {
    name: 'snapshot_page',
    description: '读取当前网页的可交互元素列表与正文摘要',
    parameters: { type: 'object', properties: {}, required: [] },
  },
};
const fnSearch = {
  type: 'function',
  function: {
    name: 'web_search',
    description: '搜索互联网，返回标题、链接、摘要',
    parameters: {
      type: 'object',
      properties: {
        queries: { type: 'array', items: { type: 'string' }, description: '搜索词列表' },
        count: { type: 'integer', description: '返回条数 1-50' },
      },
      required: ['queries'],
    },
  },
};
const serverSearch = { type: 'deepseek_web_search', name: 'deepseek_web_search' };

async function post(path, body) {
  const res = await fetch(BASE + path, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

// ── 1. 自定义 function 工具 + 服务端联网工具 是否能共存并被实际调用 ──
async function pCoexist() {
  hr('P1  自定义工具 + 服务端联网工具：共存 & 实际调用');
  const r = await post('/chat/completions', {
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: '先搜一下 2026 年诺贝尔文学奖得主是谁，再读取当前页面，然后告诉我两者。' }],
    tools: [fnPage, serverSearch],
    max_tokens: 400,
  });
  log('HTTP', r.status);
  if (r.json?.choices) {
    const m = r.json.choices[0].message;
    log('finish_reason:', r.json.choices[0].finish_reason);
    log('tool_calls:', JSON.stringify(m.tool_calls)?.slice(0, 300));
    log('content:', cut(m.content, 300));
    log('annotations:', JSON.stringify(m.annotations)?.slice(0, 300) || '(无)');
    log('usage:', JSON.stringify(r.json.usage));
  } else log(cut(r.text, 400));
}

// ── 2. 流式：分片结构（reasoning / tool_calls / finish） ──
async function pStream() {
  hr('P2  流式分片结构（含 reasoning_content 与 tool_calls）');
  const res = await fetch(BASE + '/chat/completions', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: '调用 snapshot_page 看下当前页面' }],
      tools: [fnPage],
      stream: true,
      max_tokens: 300,
    }),
  });
  log('HTTP', res.status);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', n = 0, kinds = new Map();
  const samples = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (data === '[DONE]') { log('--- [DONE] after', n, 'chunks ---'); break; }
      let j; try { j = JSON.parse(data); } catch { continue; }
      n++;
      const d = j.choices?.[0]?.delta || {};
      const keys = Object.keys(d).filter((k) => d[k] !== null && d[k] !== undefined);
      for (const k of keys) kinds.set(k, (kinds.get(k) || 0) + 1);
      if (samples.length < 4 || d.tool_calls) {
        if (samples.length < 12) samples.push(cut(JSON.stringify(d), 220));
      }
      const fr = j.choices?.[0]?.finish_reason;
      if (fr) log('finish_reason ->', fr);
    }
  }
  log('delta key histogram:', JSON.stringify([...kinds.entries()]));
  log('samples:\n  ' + samples.join('\n  '));
}

// ── 3. Anthropic 兼容端点：自定义工具 + 联网工具 ──
async function pAnthropic() {
  hr('P3  Anthropic Messages 端点：自定义工具 + 联网工具');
  const r = await post('/anthropic/v1/messages', {
    model: 'deepseek-flash',
    max_tokens: 300,
    tools: [
      { name: 'snapshot_page', description: '读取当前页面', input_schema: { type: 'object', properties: {} } },
      { type: 'deepseek_web_search', name: 'deepseek_web_search' },
    ],
    messages: [{ role: 'user', content: '搜一下 DeepSeek V4 的发布时间' }],
  });
  log('HTTP', r.status);
  if (r.json?.content) {
    log('stop_reason:', r.json.stop_reason);
    log('blocks:', r.json.content.map((b) => b.type).join(','));
    log(cut(JSON.stringify(r.json.content), 500));
  } else log(cut(r.text, 400));
}

// ── 4. REST Search / Fetch 接口 ──
async function pRest() {
  hr('P4  REST /v1/tools/search + /v1/tools/fetch');
  const s = await post('/v1/tools/search', { query: 'DeepSeek V4 发布时间', count: 3, need_content: false });
  log('search HTTP', s.status);
  if (s.json?.results) {
    log('results:', s.json.results.length);
    log(cut(JSON.stringify(s.json.results[0]), 400));
    const f = await post('/v1/tools/fetch', { url: s.json.results[0].url });
    log('fetch HTTP', f.status, '| title:', cut(f.json?.title, 80), '| len:', f.json?.content?.length);
  } else log(cut(s.text, 300));
}

// ── 5. 嵌套 array 参数是否会被序列化成字符串（Cebian 提到过的坑） ──
async function pNestedArray() {
  hr('P5  嵌套 array 参数序列化行为');
  const r = await post('/chat/completions', {
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: '用 web_search 同时查「上海天气」和「北京天气」两个词' }],
    tools: [fnSearch],
    max_tokens: 300,
  });
  log('HTTP', r.status);
  const tc = r.json?.choices?.[0]?.message?.tool_calls?.[0];
  if (tc) {
    log('arguments raw:  ', tc.function.arguments);
    const args = JSON.parse(tc.function.arguments);
    log('queries type:  ', Array.isArray(args.queries) ? 'array ✅' : typeof args.queries + ' ❌');
  }
}

// ── 6. 关闭思考 / reasoning_effort ──
async function pThinking() {
  hr('P6  思考模式开关');
  for (const [label, extra] of [
    ['默认(含 thinking)', {}],
    ['thinking 关闭', { thinking: { type: 'disabled' } }],
    ['reasoning_effort=low', { reasoning_effort: 'low' }],
  ]) {
    const r = await post('/chat/completions', {
      model: 'deepseek-flash', messages: [{ role: 'user', content: '1+1=?' }], max_tokens: 100, ...extra,
    });
    const m = r.json?.choices?.[0]?.message;
    log(`${label}: HTTP ${r.status} | reasoning=${m?.reasoning_content ? '有(' + m.reasoning_content.length + '字)' : '无'} | content=${cut(m?.content, 60)}`);
    if (r.status !== 200) log('   err:', cut(r.text, 200));
  }
}

const groups = {
  coexist: pCoexist, stream: pStream, anthropic: pAnthropic,
  rest: pRest, nested: pNestedArray, thinking: pThinking,
};
const want = process.argv[2];
for (const [name, fn] of Object.entries(groups)) {
  if (want && want !== name) continue;
  try { await fn(); } catch (e) { log('❌', name, e.message); }
}

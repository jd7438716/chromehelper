// dev/mcp-test-server.mjs — 最小 MCP Streamable HTTP 服务器，用来端到端验证客户端
// 用法: node dev/mcp-test-server.mjs        (默认 8098)
//       POST /mcp             → JSON 响应
//       POST /mcp?mode=sse    → text/event-stream 响应（验证 SSE 解析）
//       GET  /mcp             → 服务器→客户端通知流（验证 notifications/tools/list_changed）
//       POST /__control/add-tool  → 动态加一个工具并广播 list_changed（测试用）
//       GET  /__stats         → { toolsList } 计数器（验证客户端有没有省掉 tools/list）
import http from 'node:http';

const PORT = Number(process.env.MCP_PORT || 8098);
let sessionSeq = 0;
let toolsListCalls = 0;
const subscribers = new Set(); // { res }

const TOOLS = [
  {
    name: 'echo',
    description: '原样返回输入文本（测试用）',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'add',
    description: '两个数相加（测试用）',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
  },
  {
    name: 'fail',
    description: '总是返回错误（测试错误处理）',
    inputSchema: { type: 'object', properties: {} },
  },
];

function result(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function error(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function handle(msg) {
  const { method, params, id } = msg || {};
  switch (method) {
    case 'initialize':
      return result(id, {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'mcp-test-server', version: '0.0.2' },
      });
    case 'notifications/initialized':
      return null;
    case 'tools/list':
      toolsListCalls++;
      return result(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      if (name === 'echo') return result(id, { content: [{ type: 'text', text: 'echo: ' + String(args.text) }] });
      if (name === 'add') {
        const sum = Number(args.a || 0) + Number(args.b || 0);
        return result(id, { content: [{ type: 'text', text: String(sum) }] });
      }
      if (name === 'late') return result(id, { content: [{ type: 'text', text: 'late-ok' }] });
      if (name === 'fail') return result(id, { isError: true, content: [{ type: 'text', text: '故意失败：这是测试服务器' }] });
      return error(id, -32601, '未知工具: ' + name);
    }
    default:
      return error(id, -32601, '未知方法: ' + method);
  }
}

const server = http.createServer((req, res) => {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id',
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors).end();
    return;
  }
  const reqUrl = req.url || '';
  // 服务器→客户端通知流
  if (req.method === 'GET' && /^\/mcp/.test(reqUrl)) {
    res.writeHead(200, {
      ...cors,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Mcp-Session-Id': 'sess-1',
    });
    res.write(': connected\n\n');
    const sub = { res };
    subscribers.add(sub);
    req.on('close', () => subscribers.delete(sub));
    return;
  }
  if (req.method === 'GET' && reqUrl.startsWith('/__stats')) {
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
      .end(JSON.stringify({ toolsList: toolsListCalls, subscribers: subscribers.size }));
    return;
  }
  // 测试控制面：动态加工具并广播 list_changed
  if (req.method === 'POST' && reqUrl.startsWith('/__control/add-tool')) {
    if (!TOOLS.some((t) => t.name === 'late')) {
      TOOLS.push({ name: 'late', description: '后来才出现的工具（测试 list_changed）', inputSchema: { type: 'object', properties: {} } });
    }
    const note = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' };
    let delivered = 0;
    for (const s of subscribers) {
      try { s.res.write('data: ' + JSON.stringify(note) + '\n\n'); delivered++; } catch (_) {}
    }
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
      .end(JSON.stringify({ ok: true, tools: TOOLS.length, delivered }));
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, cors).end('只支持 POST');
    return;
  }
  const sse = /[?&]mode=sse/.test(req.url || '');
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let msg;
    try {
      msg = JSON.parse(body || '{}');
    } catch {
      res.writeHead(400, { ...cors, 'Content-Type': 'application/json' }).end(JSON.stringify(error(null, -32700, '解析失败')));
      return;
    }
    const isNotification = msg.id === undefined || msg.id === null;
    const out = handle(msg);
    console.log(`[mcp] ${msg.method}${msg.params && msg.params.name ? '(' + msg.params.name + ')' : ''}${isNotification ? ' [notif]' : ''}${sse ? ' [sse]' : ''}`);

    if (isNotification || out === null) {
      res.writeHead(202, { ...cors, 'Mcp-Session-Id': 'sess-' + (sessionSeq || (sessionSeq = 1)) }).end();
      return;
    }

    const headers = { ...cors, 'Mcp-Session-Id': 'sess-' + (sessionSeq || (sessionSeq = 1)), 'Content-Type': 'application/json' };
    if (sse) {
      res.writeHead(200, { ...cors, 'Mcp-Session-Id': 'sess-' + (sessionSeq || (sessionSeq = 1)), 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('event: message\n');
      res.write('data: ' + JSON.stringify(out) + '\n\n');
      res.end();
      return;
    }
    res.writeHead(200, headers).end(JSON.stringify(out));
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`MCP 测试服务器: http://127.0.0.1:${PORT}/mcp   （加 ?mode=sse 走 SSE）`);
});

// dev/mcp-test-server.mjs — 最小 MCP Streamable HTTP 服务器，用来端到端验证客户端
// 用法: node dev/mcp-test-server.mjs        (默认 8098)
//       POST /mcp             → JSON 响应
//       POST /mcp?mode=sse    → text/event-stream 响应（验证 SSE 解析）
import http from 'node:http';

const PORT = Number(process.env.MCP_PORT || 8098);
let sessionSeq = 0;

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
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'mcp-test-server', version: '0.0.1' },
      });
    case 'notifications/initialized':
      return null;
    case 'tools/list':
      return result(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      if (name === 'echo') return result(id, { content: [{ type: 'text', text: 'echo: ' + String(args.text) }] });
      if (name === 'add') {
        const sum = Number(args.a || 0) + Number(args.b || 0);
        return result(id, { content: [{ type: 'text', text: String(sum) }] });
      }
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

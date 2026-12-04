// dev/test-mcp.mjs — MCP 客户端端到端测试（自带拉起测试服务器）
// 用法: node dev/test-mcp.mjs
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const PORT = 8097;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const srv = spawn(process.execPath, ['dev/mcp-test-server.mjs'], {
  env: { ...process.env, MCP_PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stdout.on('data', () => {});
srv.stderr.on('data', (d) => console.error('[srv]', String(d).trim()));

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  → ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

try {
  // 加载 lib/mcp.js（classic script）
  const code = await readFile('lib/mcp.js', 'utf8');
  const sandbox = { console, fetch, AbortController, setTimeout, clearTimeout, TextDecoder, URL };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const MCP = sandbox.MCP;

  await sleep(700);

  const mk = (url, name) => ({ id: name || 'test', name: name || 'test', url, enabled: true, headers: {} });

  console.log('\n[1] probe（握手 + tools/list）');
  {
    const c = MCP.createClient({ getServers: () => [] });
    const r = await c.probe(mk(`http://127.0.0.1:${PORT}/mcp`));
    ok('probe 成功', r.ok, r.ok ? r.toolCount + ' 个工具' : r.error);
    ok('工具数 = 3', r.ok && r.toolCount === 3);
  }

  console.log('\n[2] refresh + tools 命名空间');
  {
    const servers = [mk(`http://127.0.0.1:${PORT}/mcp`, 'demo')];
    const c = MCP.createClient({ getServers: () => servers });
    const list = await c.refresh();
    ok('refresh 成功', list.length === 1 && list[0].ok, list[0] && list[0].error);
    const tools = c.tools();
    ok('产出 3 个工具', tools.length === 3);
    ok('名字带 mcp__ 前缀', tools.every((t) => t.name.startsWith('mcp__demo__')));
    ok('名字合法（≤64 且仅 [a-zA-Z0-9_-]）', tools.every((t) => t.name.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(t.name)));
    ok('schema 透传', tools.find((t) => t.name.endsWith('add')).input_schema.required.join(',') === 'a,b');
    const st = c.status();
    ok('status 正确', st[0].ok && st[0].toolCount === 3);
  }

  console.log('\n[3] tools/call');
  {
    const servers = [mk(`http://127.0.0.1:${PORT}/mcp`, 'demo')];
    const c = MCP.createClient({ getServers: () => servers });
    await c.refresh();
    const tools = c.tools();
    const echo = tools.find((t) => t.name.endsWith('__echo'));
    const add = tools.find((t) => t.name.endsWith('__add'));
    const bad = tools.find((t) => t.name.endsWith('__fail'));

    ok('echo 返回正确', (await echo.run({ text: 'hi' })) === 'echo: hi');
    ok('add 返回正确', (await add.run({ a: 2, b: 3 })) === '5');

    let threw = false;
    let msg = '';
    try { await bad.run({}); } catch (e) { threw = true; msg = e.message; }
    ok('isError 的工具会抛错', threw, msg);
  }

  console.log('\n[4] SSE 响应模式');
  {
    const servers = [mk(`http://127.0.0.1:${PORT}/mcp?mode=sse`, 'sse')];
    const c = MCP.createClient({ getServers: () => servers });
    const list = await c.refresh();
    ok('SSE 握手成功', list[0].ok, list[0].error);
    const echo = c.tools().find((t) => t.name.endsWith('__echo'));
    ok('SSE 调用成功', echo ? (await echo.run({ text: 'sse' })) === 'echo: sse' : false);
  }

  console.log('\n[5] 故障处理');
  {
    const bad = [mk('http://127.0.0.1:9/mcp', 'dead')];
    const c = MCP.createClient({ getServers: () => bad });
    const list = await c.refresh();
    ok('连不上时不崩溃', list.length === 1 && list[0].ok === false);
    ok('有错误信息', !!(list[0].error || '').length, list[0].error);
    ok('坏服务器不产出工具', c.tools().length === 0);
  }

  console.log('\n[6] 多服务器并行');
  {
    const servers = [
      mk(`http://127.0.0.1:${PORT}/mcp`, 'a'),
      mk(`http://127.0.0.1:9/mcp`, 'bad'),
      mk(`http://127.0.0.1:${PORT}/mcp?mode=sse`, 'b'),
    ];
    const c = MCP.createClient({ getServers: () => servers });
    await c.refresh();
    ok('两个好的都连上', c.status().filter((s) => s.ok).length === 2);
    ok('坏的不影响好的', c.tools().length === 6);
  }
  console.log('\n[7] 工具列表缓存 + list_changed');
  {
    const stats = async () => (await fetch(`http://127.0.0.1:${PORT}/__stats`)).json();
    const servers = [mk(`http://127.0.0.1:${PORT}/mcp`, 'cache')];
    const dirtyEvents = [];
    const c = MCP.createClient({ getServers: () => servers, onToolsChanged: (s) => dirtyEvents.push(s.id) });

    const first = await c.refresh();
    ok('首次 refresh 拉到 3 个工具', first[0].ok && first[0].tools.length === 3, first[0].error);
    const s1 = await stats();

    const second = await c.refresh();
    const s2 = await stats();
    ok('TTL 内第二次 refresh 不再 tools/list', s2.toolsList === s1.toolsList, `tools/list ${s1.toolsList} → ${s2.toolsList}`);
    ok('命中缓存时标注 cached', second[0].cached === true);

    const add = await (await fetch(`http://127.0.0.1:${PORT}/__control/add-tool`, { method: 'POST' })).json();
    ok('控制面加了工具并广播了通知', add.ok && add.delivered >= 1, JSON.stringify(add));
    await sleep(400);
    ok('收到 list_changed 回调', dirtyEvents.length >= 1, 'events=' + dirtyEvents.length);

    const after = await c.refresh();
    ok('通知后 refresh 拿到新工具（4 个）', after[0].tools.length === 4, 'tools=' + after[0].tools.length);
    const late = c.tools().find((t) => t.name.endsWith('__late'));
    ok('新工具可以直接调用', late ? (await late.run({})) === 'late-ok' : false);

    const s3 = await stats();
    await c.refresh({ force: true });
    const s4 = await stats();
    ok('force 刷新绕过缓存', s4.toolsList > s3.toolsList, `tools/list ${s3.toolsList} → ${s4.toolsList}`);
  }
} finally {
  srv.kill();
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

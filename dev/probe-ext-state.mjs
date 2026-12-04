// dev/probe-ext-state.mjs — 检查某个调试端口上扩展是不是真装上了（不是「有个 id」而是页面能渲染）
// 用法: node dev/probe-ext-state.mjs [port]
const PORT = Number(process.argv[2] || 9333);
const BASE = `http://127.0.0.1:${PORT}`;

const list = () => fetch(`${BASE}/json/list`).then((r) => r.json());
function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((res, rej) => {
    const myId = ++id;
    pending.set(myId, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const open = () => new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('ws error')), { once: true });
  });
  const evalAsync = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.exceptionDetails ? { __exc: r.exceptionDetails.text } : r.result.value;
  };
  return { ws, send, open, evalAsync };
}

const v = await (await fetch(`${BASE}/json/version`)).json();
const bc = cdp(v.webSocketDebuggerUrl);
await bc.open();
let id = null;
try { id = (await bc.send('Extensions.loadUnpacked', { path: 'D:\\xiaozhai.dev\\chrome-extension-helper\\dist' })).id; } catch (e) { console.log('loadUnpacked 失败:', e.message); }
bc.ws.close();
console.log('loadUnpacked 返回 id =', id);

const r = await fetch(`${BASE}/json/new?${encodeURIComponent(`chrome-extension://${id}/sidepanel.html`)}`, { method: 'PUT' });
const target = await r.json();
await new Promise((res) => setTimeout(res, 1500));
const c = cdp(target.webSocketDebuggerUrl);
await c.open();
const state = await c.evalAsync(`({ href: location.href, blocked: /已阻止|ERR_BLOCKED/.test(document.body ? document.body.innerText : ''), chromeTabs: typeof (globalThis.chrome && chrome.tabs), title: document.title })`);
console.log('扩展页状态 =', JSON.stringify(state));
c.ws.close();
process.exit(state && state.chromeTabs === 'object' ? 0 : 1);

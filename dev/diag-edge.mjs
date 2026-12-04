// dev/diag-edge.mjs — 看一眼正在跑的侧栏页卡在哪
const PORT = Number(process.argv[2] || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const list = await fetch(`${BASE}/json/list`).then((r) => r.json());
const panel = list.find((t) => t.url.includes('sidepanel.html'));
if (!panel) { console.log('侧栏页不存在'); process.exit(0); }

const ws = new WebSocket(panel.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); setTimeout(() => rej(new Error('timeout')), 5000); });
let id = 0;
const send = (method, params = {}) => new Promise((res) => {
  const myId = ++id;
  const h = (ev) => { const m = JSON.parse(ev.data); if (m.id === myId) { ws.removeEventListener('message', h); res(m); } };
  ws.addEventListener('message', h);
  ws.send(JSON.stringify({ id: myId, method, params }));
});
await send('Runtime.enable');

const r = await send('Runtime.evaluate', {
  expression: `(() => {
    const S = window.__APP__ && window.__APP__.S;
    const st = document.querySelector('#status');
    const chat = document.querySelector('#chat');
    const notices = [...document.querySelectorAll('#chat .notice')].map(n => n.textContent.slice(0, 120));
    const msgs = S && S.sessions && S.sessions[0] ? S.sessions[0].messages : [];
    const last = msgs.slice(-2).map(m => ({
      role: m.role,
      blocks: Array.isArray(m.content) ? m.content.map(b => b.type).join(',') : 'text',
      preview: typeof m.content === 'string' ? m.content.slice(0, 80) : (m.content || []).map(b => String(b.text || b.content || '').slice(0, 60)).join(' | '),
    }));
    return { status: st ? st.textContent : null, msgCount: msgs.length, last, notices, chatLen: chat ? chat.innerText.length : 0, chatTail: chat ? chat.innerText.slice(-400) : '' };
  })()`,
  returnByValue: true,
});
console.log(JSON.stringify(r.result.result.value, null, 1));
ws.close();

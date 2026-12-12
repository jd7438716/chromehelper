// dev/probe-douyin-detail.mjs — 真机探针：作品页内同源详情接口到底能不能取到 play_addr
// 用法: node dev/probe-douyin-detail.mjs [port]
//
// 为什么需要它：这是唯一还没被真机证实的环节。抖音作品页 SSR 已不带 play_addr，
//   `<video>.currentSrc` 是 MSE 的 `blob:`（不可下发），于是改为「在页面里用自己的登录态同源
//   GET /aweme/v1/web/aweme/detail/」取 `aweme_detail.video.play_addr`——这条能不能成功取决于
//   页面是否带得上 cookie / 是否缺签名参数（宿主 fetch 一定 403，见 lib/page-fns.js#douyinDetailPlayAddr）。
//
// 约束（硬）：只读——不改页面、不点播放、不写文件、不发其它网络请求；
//   除 localhost 的 /json/list 外，唯一的请求就是被测的那一条详情接口（由页面自己发出）。
// std: STD-001 | Chrome DevTools Protocol | 连接方式沿用 dev/attach.mjs（/json/list + WebSocket + Runtime.evaluate）
// std: STD-006 | OWASP Top 10 2021 A02 | 输出只打协议/主机/计数/状态，绝不打完整 URL、绝不打 cookie
// std: STD-004 | RFC 2119/8174 | 取不到就说「取不到」，不伪造结论；没有作品页标签页是正常情况（exit 0）

const PORTS = process.argv[2] ? [Number(process.argv[2])] : [9222, 9223];
// 与 lib/douyin.js#PLAY_HOST_SUFFIXES / lib/page-fns.js#douyinDetailPlayAddr 同一份白名单
const PLAY_HOSTS = ['douyinvod.com', 'douyin.com', 'bytecdn.cn', 'bytecdn.com', 'bytecdn.net'];
const DETAIL_PATH = '/aweme/v1/web/aweme/detail/?device_platform=webapp&aid=6383&channel=channel_pc_web'
  + '&pc_client_type=1&cookie_enabled=true&platform=PC';

/** 失败：打印中文原因后 exit 1（不抛栈，给使用的人看的一句话） */
function fail(msg) {
  console.log(`探针失败：${msg}`);
  process.exit(1);
}

/** 协议 + 主机（`blob:https://www.douyin.com/…` → `blob:www.douyin.com`；从不返回完整 URL） */
function srcShape(src) {
  const s = String(src || '');
  if (!s) return '（空）';
  if (/^blob:/i.test(s)) {
    try { return 'blob:' + (new URL(s.slice(5)).hostname || '（无主机）'); } catch (_) { return 'blob:（无法解析）'; }
  }
  try { const u = new URL(s); return `${u.protocol}//${u.hostname}`; } catch (_) { return '（无法解析）'; }
}

/** 点分段后缀整体匹配（不做 indexOf 子串匹配，防 douyin.com.evil.example） */
function hostAllowed(url) {
  let h = '';
  try { h = String(new URL(String(url)).hostname || '').toLowerCase(); } catch (_) { return { host: '', ok: false }; }
  const ok = PLAY_HOSTS.some((suf) => h === suf || h.slice(-(suf.length + 1)) === '.' + suf);
  return { host: h, ok };
}

async function listTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list)) throw new Error('返回的不是 target 列表');
  return list;
}

/** 依次试端口；全部连不上 → 中文原因 + exit 1 */
async function pickPort() {
  const errs = [];
  for (const port of PORTS) {
    try {
      if (!Number.isFinite(port) || port <= 0) throw new Error('端口不合法');
      const list = await listTargets(port);
      return { port, list };
    } catch (e) {
      errs.push(`${port}: ${String((e && e.message) || e).split('\n')[0].slice(0, 80)}`);
    }
  }
  fail(`连不上 DevTools 端口（${errs.join('；')}）。先用 dev/start-edge.ps1 起一个带 --remote-debugging-port 的浏览器，或在日常浏览器里开远程调试。`);
}

const { port, list } = await pickPort();

const target = list.find((t) => t && t.type === 'page'
  && /^https:\/\/www\.douyin\.com\/video\/\d+/.test(String(t.url || '')));
if (!target) {
  console.log('没有抖音作品页标签页');
  console.log(`（端口 ${port}；page target 共 ${list.filter((t) => t && t.type === 'page').length} 个；`
    + '需要形如 https://www.douyin.com/video/<id> 的页面）');
  process.exit(0);
}

const awemeId = (String(target.url).match(/\/video\/(\d+)/) || [])[1] || '';
if (!awemeId) fail('作品页 URL 里认不出作品 id（应形如 https://www.douyin.com/video/<id>）');

let ws = null;
try {
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('WebSocket 连接超时')), 5000);
    ws.addEventListener('open', () => { clearTimeout(timer); res(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(timer); rej(new Error('WebSocket 连接失败：' + ((e && e.message) || e))); }, { once: true });
  });
} catch (e) {
  fail(String((e && e.message) || e));
}

const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = Math.floor(Math.random() * 1e6);
  const onMsg = (ev) => {
    let m = null;
    try { m = JSON.parse(ev.data); } catch (_) { return; }
    if (m && m.id === id) { ws.removeEventListener('message', onMsg); resolve(m); }
  };
  ws.addEventListener('message', onMsg);
  try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { ws.removeEventListener('message', onMsg); reject(e); }
});

/** Runtime.evaluate 的薄封装：解开 Promise、按期取 value，异常 → 中文原因 */
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r && r.error) throw new Error(`CDP 报错：${String(r.error.message || '').slice(0, 120)}`);
  const ex = r && r.result && r.result.exceptionDetails;
  if (ex) throw new Error(`页面内执行出错：${String((ex.exception && ex.exception.description) || ex.text || '').split('\n')[0].slice(0, 120)}`);
  return r && r.result ? r.result.result && r.result.result.value : undefined;
}

console.log(`抖音详情接口探针（CDP 端口 ${port} · 作品 ${awemeId}）`);

// 1–3) 页面 + <video> 现状（只读；不打完整地址）
const pageInfo = await evaluate(`(() => {
  const v = document.querySelector('video');
  return {
    title: String(document.title || ''),
    url: String(location.href || ''),
    hasVideo: !!v,
    currentSrc: v ? String(v.currentSrc || '') : '',
    paused: v ? v.paused : null,
    duration: v ? v.duration : null,
    readyState: v ? v.readyState : null,
  };
})()`);

console.log(`title: ${pageInfo.title || '（空）'}`);
console.log(`url:   ${pageInfo.url}`);
if (!pageInfo.hasVideo) {
  console.log('video.currentSrc: （页面里没有 <video> 元素）');
  console.log('video: 无法取 paused / duration / readyState');
} else {
  console.log(`video.currentSrc: ${srcShape(pageInfo.currentSrc)}`);
  const dur = typeof pageInfo.duration === 'number' && Number.isFinite(pageInfo.duration)
    ? pageInfo.duration.toFixed(1) + 's' : String(pageInfo.duration);
  console.log(`video: paused=${pageInfo.paused} · duration=${dur} · readyState=${pageInfo.readyState}`);
}

// 4) 页面内同源详情接口（页面自己的 cookie；只发这一条）
const detail = await evaluate(`(async () => {
  const id = ${JSON.stringify(awemeId)};
  const api = ${JSON.stringify(DETAIL_PATH)} + '&aweme_id=' + encodeURIComponent(id);
  const res = await fetch(api, { credentials: 'same-origin', headers: { accept: 'application/json' } });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch (_) { j = null; }
  const d = j && j.aweme_detail ? j.aweme_detail : null;
  const pa = d && d.video && d.video.play_addr ? d.video.play_addr : null;
  const list = pa && Array.isArray(pa.url_list)
    ? pa.url_list.filter((x) => typeof x === 'string' && /^https?:\\/\\//i.test(x)) : [];
  return {
    status: res.status,
    contentType: String(res.headers.get('content-type') || ''),
    bodyStart: text.slice(0, 40),
    statusCode: j && j.status_code != null ? Number(j.status_code) : null,
    hasDetail: !!d,
    detailId: d && d.aweme_id != null ? String(d.aweme_id) : '',
    listLen: list.length,
    firstUrl: list.length ? list[0] : '',
  };
})()`);

const hit = detail.listLen ? hostAllowed(detail.firstUrl) : { host: '', ok: false };
const yes = (b) => (b ? '是' : '否');
console.log(`详情接口：HTTP ${detail.status}`
  + ` · status_code=${detail.statusCode === null ? '（无 JSON）' : detail.statusCode}`
  + ` · aweme_detail=${yes(detail.hasDetail)}`
  + ` · aweme_id 匹配=${yes(detail.detailId === awemeId)}`
  + ` · play_addr.url_list=${detail.listLen} 条`
  + (detail.listLen
    ? ` · 第一条主机=${hit.host} · 白名单=${yes(hit.ok)}`
    : ' · 第一条主机=（无）'));

// 5) 一句结论
let verdict;
if (detail.status >= 400) verdict = '结论：详情接口 4xx/5xx';
else if (detail.hasDetail && detail.listLen > 0 && hit.ok) verdict = '结论：详情接口可用（play_addr 命中白名单）';
else verdict = '结论：详情接口返回空（缺签名或需要登录）';
console.log(verdict);
// 无 JSON 时给一行取证（前 40 字符，已去地址栏噪声；不含 cookie）
if (detail.statusCode === null && detail.bodyStart) {
  console.log(`（响应体开头：${String(detail.bodyStart).replace(/\s+/g, ' ')}）`);
}

try { ws.close(); } catch (_) { /* 关不掉也不影响结论 */ }
process.exit(0);

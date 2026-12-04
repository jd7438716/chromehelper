/* dev/preview-host.js — 在普通网页里 stub 掉 chrome.* API
 * 注意：这里不再复刻 agent 逻辑。sidepanel.js 里的运行时、工具、Skill、MCP 全部真实运行，
 * 只有「页面读写」被换成一个假商品页。这样预览测的就是产品代码本身。
 */
(function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── 假页面 ──
  const PAGE_URL = 'https://item.jd.com/100012345.html';
  const PAGE_TITLE = '【某牌 X3】主动降噪蓝牙耳机 - 京东';
  const LABELS = [
    'input(text) ph="搜索商品"',
    'button "搜索"',
    'a "某牌 X3 降噪耳机 ¥399" → https://item.jd.com/100012345.html',
    'button "加入购物车"',
    'button "立即购买" ⚠提交类',
    'a "评价(2.3万)" → #comments',
  ];
  const TEXT = '某牌 X3 主动降噪蓝牙耳机，40dB 深度降噪，续航 36 小时，售价 ¥399。月销 2 万+，好评率 98%。';

  const META = {
    e1: { found: true, id: 'e1', tag: 'input', type: 'text', label: '搜索商品', inForm: true, isSubmit: false, isPayment: false, isPassword: false, risky: false },
    e2: { found: true, id: 'e2', tag: 'button', type: 'submit', label: '搜索', inForm: true, isSubmit: true, isPayment: false, isPassword: false, risky: true },
    e4: { found: true, id: 'e4', tag: 'button', type: '', label: '加入购物车', inForm: false, isSubmit: false, isPayment: false, isPassword: false, risky: false },
    e5: { found: true, id: 'e5', tag: 'button', type: '', label: '立即购买', inForm: false, isSubmit: true, isPayment: true, isPassword: false, risky: true },
    e6: { found: true, id: 'e6', tag: 'a', type: '', label: '评价(2.3万)', inForm: false, isSubmit: false, isPayment: false, isPassword: false, risky: false },
  };

  let snapState = null; // 模拟页面侧 __dshSnap
  let snapGen = 0;

  // 与真页面一致：id 带快照代号 e{gen}_{n}
  const normId = (id) => {
    const m = /^e\d+_(\d+)$/.exec(String(id || ''));
    return m ? 'e' + m[1] : id;
  };

  function fakeSnapshotPage(limit, mode) {
    snapGen++;
    const lines = LABELS.map((l, i) => `[e${snapGen}_${i + 1}] ${l}`);
    const base = { url: PAGE_URL, title: PAGE_TITLE, scrolled: 0, pageHeight: 3200, viewportHeight: 800, count: lines.length, framesSame: 0, framesCross: 0 };
    if (mode === 'delta' && snapState) {
      const prev = new Set(snapState.keys);
      const fresh = lines.filter((l, i) => !prev.has(LABELS[i]));
      snapState = { keys: LABELS.slice() };
      return { ...base, mode: 'delta', newElements: fresh.join('\n'), goneCount: 0, scrollChanged: false, heightChanged: false, text: '' };
    }
    snapState = { keys: LABELS.slice() };
    return { ...base, mode: 'full', elements: lines.join('\n'), text: TEXT };
  }

  function fakeClickElement(id) {
    const m = META[normId(id)];
    if (!m) throw new Error('元素不存在或已过期: ' + id + '（请重新 snapshot）');
    return { ok: true, tag: m.tag, text: m.label };
  }
  function fakeTypeIntoElement(id, text) {
    const m = META[normId(id)];
    if (!m) throw new Error('元素不存在或已过期: ' + id);
    if (m.isPassword) throw new Error('拒绝向密码字段输入内容，请用户手动输入。');
    return { ok: true, tag: m.tag, value: text };
  }
  function fakeScrollPage(dy) {
    return { ok: true, before: 0, pageHeight: 3200, viewportHeight: 800 };
  }

  const HANDLERS = {
    snapshotPage: (args) => fakeSnapshotPage(args[0], args[1]),
    elementMeta: (args) => META[normId(args[0])] || { found: false, id: args[0] },
    clickElement: (args) => fakeClickElement(args[0]),
    typeIntoElement: (args) => fakeTypeIntoElement(args[0], args[1]),
    scrollPage: (args) => fakeScrollPage(args[0]),
  };

  // ── storage（localStorage 模拟 chrome.storage.local）──
  const PREFIX = 'prev.storage.';
  const storage = {
    async get(keys) {
      const list = keys == null ? null : Array.isArray(keys) ? keys : [keys];
      const out = {};
      const all = list || Object.keys(localStorage).filter((k) => k.startsWith(PREFIX)).map((k) => k.slice(PREFIX.length));
      for (const k of all) {
        const raw = localStorage.getItem(PREFIX + k);
        if (raw != null) { try { out[k] = JSON.parse(raw); } catch (_) {} }
      }
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj || {})) localStorage.setItem(PREFIX + k, JSON.stringify(v));
    },
  };

  const tab = { id: 1, url: PAGE_URL, title: PAGE_TITLE, status: 'complete', windowId: 1 };

  const chromeMock = window.chrome || {};
  chromeMock.storage = { local: storage };
  chromeMock.tabs = {
    async query() { return [tab]; },
    async get() { return tab; },
    async update(_id, props) { Object.assign(tab, props || {}); return tab; },
  };
  chromeMock.scripting = {
    async executeScript({ func, args }) {
      await sleep(120);
      const fn = HANDLERS[func && func.name];
      if (!fn) return [{ result: null }];
      try {
        return [{ result: fn(args || []) }];
      } catch (err) {
        // 真 Chrome 里页面函数抛错会让 executeScript reject
        throw new Error((err && err.message) || String(err));
      }
    },
  };
  chromeMock.runtime = {
    connect() {
      return { onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} };
    },
    async sendMessage() { return null; },
    getURL(p) { return '/' + String(p).replace(/^\/+/, ''); },
  };
  window.chrome = chromeMock;

  // URL 参数预置：?key=sk-xxx&mode=agent
  const q = new URLSearchParams(location.search);
  if (q.get('key')) {
    const cur = JSON.parse(localStorage.getItem(PREFIX + 'settings') || '{}');
    cur.apiKey = q.get('key');
    localStorage.setItem(PREFIX + 'settings', JSON.stringify(cur));
  }
  if (q.get('mode')) {
    const cur = JSON.parse(localStorage.getItem(PREFIX + 'settings') || '{}');
    cur.mode = q.get('mode');
    localStorage.setItem(PREFIX + 'settings', JSON.stringify(cur));
  }
})();

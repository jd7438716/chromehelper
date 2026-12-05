/* dev/preview-host.js — 在普通网页里 stub 掉 chrome.* API
 * 产品代码（agent / 工具 / Skill / UI）真实运行，只有「页面读写」和「标签页管理」是假的。
 * 这里模拟 3 个标签页，用来验证跨标签功能。
 */
(function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── 假页面内容 ──
  const PAGES = {
    jd: {
      labels: [
        'input(text) ph="搜索商品"',
        'button "搜索"',
        'a "某牌 X3 降噪耳机 ¥399" → https://item.jd.com/100012345.html',
        'button "加入购物车"',
        'button "立即购买" ⚠提交类',
        'a "评价(2.3万)" → #comments',
      ],
      text: '某牌 X3 主动降噪蓝牙耳机，40dB 深度降噪，续航 36 小时，售价 ¥399。月销 2 万+，好评率 98%。',
      meta: {
        1: { tag: 'input', type: 'text', label: '搜索商品', isSubmit: false, isPayment: false },
        2: { tag: 'button', type: 'submit', label: '搜索', isSubmit: true, isPayment: false },
        4: { tag: 'button', type: '', label: '加入购物车', isSubmit: false, isPayment: false },
        5: { tag: 'button', type: '', label: '立即购买', isSubmit: true, isPayment: true },
        6: { tag: 'a', type: '', label: '评价(2.3万)', isSubmit: false, isPayment: false },
      },
    },
    news: {
      labels: [
        'a "今日要闻：某地发布新政" → https://news.example.com/a1',
        'a "科技：新芯片发布" → https://news.example.com/a2',
        'input(text) ph="站内搜索"',
        'button "搜索"',
      ],
      text: '今日要闻列表：某地发布新政、新芯片发布、体育赛事综述。',
      meta: {
        1: { tag: 'a', type: '', label: '今日要闻：某地发布新政', isSubmit: false, isPayment: false },
        2: { tag: 'a', type: '', label: '科技：新芯片发布', isSubmit: false, isPayment: false },
        3: { tag: 'input', type: 'text', label: '站内搜索', isSubmit: false, isPayment: false },
        4: { tag: 'button', type: 'submit', label: '搜索', isSubmit: true, isPayment: false },
      },
    },
    blank: { labels: [], text: '', meta: {} },
  };

  const KIND_OF = (url) => {
    if (!url) return 'blank';
    if (url.includes('item.jd.com')) return 'jd';
    if (url.includes('news.example.com')) return 'news';
    return 'blank';
  };

  // ── 假标签页 ──
  let nextTabId = 4;
  const TABS = [
    { id: 1, index: 0, url: 'https://item.jd.com/100012345.html', title: '【某牌 X3】主动降噪蓝牙耳机 - 京东', active: true, status: 'complete', windowId: 1 },
    { id: 2, index: 1, url: 'https://news.example.com/today', title: '今日要闻 - 示例新闻', active: false, status: 'complete', windowId: 1 },
    { id: 3, index: 2, url: 'about:blank', title: '新标签页', active: false, status: 'complete', windowId: 1 },
  ];

  // 每个标签页各自一个随机 token，与真实实现一致（防跨页 id 碰撞）
  const TOKENS = new Map();
  const tokenOf = (tabId) => {
    if (!TOKENS.has(tabId)) TOKENS.set(tabId, Math.random().toString(36).slice(2, 6));
    return TOKENS.get(tabId);
  };
  // id → 元素归属（格式 e{token}_{gen}_{n}）
  const normId = (id) => {
    const m = /^e[a-z0-9]+_\d+_(\d+)$/.exec(String(id || ''));
    return m ? Number(m[1]) : null;
  };
  const REG = new Map();
  const gens = new Map();
  const snaps = new Map();

  function snapshotFor(tab, mode) {
    const kind = KIND_OF(tab.url);
    const page = PAGES[kind];
    const gen = (gens.get(tab.id) || 0) + 1;
    gens.set(tab.id, gen);
    const tok = tokenOf(tab.id);
    const lines = page.labels.map((l, i) => {
      const id = `e${tok}_${gen}_${i + 1}`;
      REG.set(id, { tabId: tab.id, kind, n: i + 1, gen });
      return `[${id}] ${l}`;
    });
    const base = { url: tab.url, title: tab.title, scrolled: 0, pageHeight: 1600, viewportHeight: 800, count: lines.length, framesSame: 0, framesCross: 0 };
    if (mode === 'delta' && snaps.has(tab.id)) {
      const prev = new Set(snaps.get(tab.id));
      snaps.set(tab.id, page.labels.slice());
      const fresh = lines.filter((l, i) => !prev.has(page.labels[i]));
      return { ...base, mode: 'delta', newElements: fresh.join('\n'), goneCount: 0, scrollChanged: false, heightChanged: false, text: '' };
    }
    snaps.set(tab.id, page.labels.slice());
    return { ...base, mode: 'full', elements: lines.join('\n'), text: page.text };
  }

  function metaFor(id) {
    const info = REG.get(id);
    if (!info) return { found: false, id, error: '元素不在当前快照里' };
    const page = PAGES[info.kind];
    const m = page.meta[info.n] || { tag: 'div', type: '', label: '(元素)', isSubmit: false, isPayment: false };
    return {
      found: true, id, tag: m.tag, type: m.type, label: m.label,
      inForm: false, inShadow: false,
      isSubmit: !!m.isSubmit, isPayment: !!m.isPayment, isPassword: false,
      risky: !!m.isSubmit,
    };
  }

  const HANDLERS = {
    snapshotPage: (args, tabId) => {
      const tab = TABS.find((t) => t.id === tabId) || TABS[0];
      return snapshotFor(tab, args[1]);
    },
    elementMeta: (args) => metaFor(args[0]),
    clickElement: (args) => {
      const m = metaFor(args[0]);
      if (!m.found) throw new Error('元素不存在或已过期: ' + args[0]);
      return { ok: true, tag: m.tag, text: m.label };
    },
    doubleClickElement: (args) => {
      const m = metaFor(args[0]);
      if (!m.found) throw new Error('元素不存在或已过期: ' + args[0]);
      return { ok: true, tag: m.tag, text: m.label };
    },
    dragElement: (args) => {
      const m = metaFor(args[0]);
      if (!m.found) throw new Error('元素不存在或已过期: ' + args[0]);
      const to = args[1] ? metaFor(args[1]) : null;
      if (args[1] && !to.found) throw new Error('元素不存在或已过期: ' + args[1]);
      return {
        ok: true,
        from: { tag: m.tag, text: m.label },
        to: to ? { tag: to.tag, text: to.label } : null,
        hit: null,
        steps: Math.max(2, Math.round(Number(args[4])) || 12),
        distance: Math.round(Math.hypot(Number(args[2]) || 0, Number(args[3]) || 0)),
        end: { x: 0, y: 0 },
      };
    },
    typeIntoElement: (args) => {
      const m = metaFor(args[0]);
      if (!m.found) throw new Error('元素不存在或已过期: ' + args[0]);
      return { ok: true, tag: m.tag, value: String(args[1] || '') };
    },
    mouseGestureElement: (args) => {
      const m = metaFor(args[0]);
      if (!m.found) throw new Error('元素不存在或已过期: ' + args[0]);
      const action = String(args[1] || '');
      const opts = args[2] || {};
      const base = { ok: true, action, tag: m.tag, text: m.label };
      if (action === 'wheel') {
        const deltaY = (Number(opts.deltaY) || 0) * (Number(opts.times) || 1);
        return { ...base, deltaY, scrolled: true, scrollTop: Math.max(0, deltaY / 2) };
      }
      if (action === 'gesture') {
        return { ...base, shape: opts.shape === 'circle' ? 'circle' : 'line', points: Number(opts.steps) || 12, end: { x: 0, y: 0 } };
      }
      return base;
    },
    pressKeyOnElement: (args) => ({
      ok: true,
      key: String(args[1] || ''),
      target: args[0] ? 'button' : 'body',
      label: args[0] ? '示例目标' : '',
      focused: !!args[0],
    }),
    selectTextInElement: (args) => ({
      ok: true,
      mode: String(args[2] || 'element'),
      text: '示例选中文字',
      length: 6,
    }),
    scrollPage: () => ({ ok: true, before: 0, pageHeight: 1600, viewportHeight: 800 }),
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

  const chromeMock = window.chrome || {};
  chromeMock.storage = { local: storage };
  chromeMock.windows = { async update() {} };
  // 暴露出来，便于测试断言「前台有没有被抢」
  window.__TABS__ = TABS;
  chromeMock.tabs = {
    async query(q) {
      if (q && q.active) return TABS.filter((t) => t.active).slice(0, 1);
      return TABS.slice();
    },
    async get(id) {
      const t = TABS.find((x) => x.id === id);
      if (!t) throw new Error('No tab with id: ' + id);
      return t;
    },
    async update(id, props) {
      const t = TABS.find((x) => x.id === id);
      if (!t) throw new Error('No tab with id: ' + id);
      if (props && props.active) TABS.forEach((x) => { x.active = x.id === id; });
      if (props && props.url) { t.url = props.url; t.title = '（新页面）' + props.url.slice(0, 30); }
      return t;
    },
    async create(props) {
      const id = nextTabId++;
      // 模拟真实行为：刚创建时 URL 为空、状态是 loading，稍后才加载完
      const t = { id, index: TABS.length, url: '', title: '(加载中)', active: false, status: 'loading', windowId: 1 };
      TABS.push(t);
      if (props.active) TABS.forEach((x) => { x.active = x.id === id; });
      setTimeout(() => {
        t.url = props.url || 'about:blank';
        t.title = (props.url || '').includes('example.com') ? 'Example Domain' : '（新页面）' + String(props.url || '').slice(0, 30);
        t.status = 'complete';
      }, 900);
      return t;
    },
    async remove(id) {
      const i = TABS.findIndex((x) => x.id === id);
      if (i >= 0) TABS.splice(i, 1);
    },
  };
  chromeMock.scripting = {
    async executeScript({ target, func, args }) {
      await sleep(120);
      const fn = HANDLERS[func && func.name];
      if (!fn) return [{ result: null }];
      try {
        return [{ result: fn(args || [], target && target.tabId) }];
      } catch (err) {
        // 真 Chrome 里页面函数抛错会让 executeScript reject；产品代码要能兜住
        throw new Error((err && err.message) || String(err));
      }
    },
  };
  chromeMock.runtime = {
    connect() { return { onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }; },
    async sendMessage() { return null; },
    getURL(p) { return '/' + String(p).replace(/^\/+/, ''); },
    getManifest() { return { version: '0.3.0-dev' }; },
  };
  window.chrome = chromeMock;

  // URL 参数预置：?key=sk-xxx&mode=agent
  const q = new URLSearchParams(location.search);
  const patch = (k, v) => {
    const cur = JSON.parse(localStorage.getItem(PREFIX + 'settings') || '{}');
    cur[k] = v;
    localStorage.setItem(PREFIX + 'settings', JSON.stringify(cur));
  };
  if (q.get('key')) patch('apiKey', q.get('key'));
  if (q.get('mode')) patch('mode', q.get('mode'));
  if (q.get('permission')) patch('permission', q.get('permission'));
})();

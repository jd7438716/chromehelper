/* lib/page-fns.js — 注入到页面执行的函数集（classic script）
 *
 * ⚠️ 铁律：这里每个函数都必须【完全自包含】。
 * chrome.scripting.executeScript({func}) 只序列化函数自身的源码，注入到页面的隔离世界执行；
 * 任何对外层变量/辅助函数的引用都会变成 ReferenceError（表现为"执行成功但没返回值"）。
 * 曾经因为把 resolveEl 抽到外层，导致 snapshot 能用、click/type 全挂。
 * dev/fixtures/dom-test.html 里有「序列化执行」测试专门盯这条。
 */

function snapshotPage(limit, mode, opts) {
  try {
  const LIMIT = limit || 150;
  // topOnly：宿主用 chrome.scripting allFrames 逐 frame 扫描时传 true。
  // 此时每个 frame 只扫自己的文档（同源 iframe 会被当成独立 frame 再注入一次），
  // 否则同源 iframe 里的元素会被主 frame 和子 frame 各扫一遍、重复出现在快照里。
  const topOnly = !!(opts && opts.topOnly);
  const MAX_SCAN = 6000;
  const riskyRe = /提交|确定|确认|下单|支付|付款|购买|结算|删除|发送|保存|授权|登录|注册|开户|转账|退款/;

  const reg = globalThis.__dshReg || (globalThis.__dshReg = { els: new Map(), byKey: new Map(), seq: 0, gen: 0, snap: null });
  if (!reg.token) reg.token = Math.random().toString(36).slice(2, 6);
  reg.gen = (reg.gen || 0) + 1;

  // id 按「元素身份」复用：元素没变，id 就不变；只有新出现的元素才拿新 id
  const prevById = reg.els || new Map();
  const prevByKey = reg.byKey || new Map();
  const nextById = new Map();
  const nextByKey = new Map();
  const seen = new Map();
  let seq = reg.seq || 0;

  const SEL_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
  const SEL_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'switch', 'textbox', 'combobox']);

  function isInteractive(el) {
    const tag = el.tagName;
    if (tag === 'A') return !!el.getAttribute('href');
    if (SEL_TAGS.has(tag)) return true;
    const role = el.getAttribute && el.getAttribute('role');
    if (role && SEL_ROLES.has(role)) return true;
    return !!el.isContentEditable;
  }
  function visible(el) {
    let s;
    try { s = getComputedStyle(el); } catch (_) { return false; }
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    if (r.bottom < -2000 || r.top > (window.innerHeight + 4000)) return false;
    return true;
  }
  function nameOf(el) {
    const raw =
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      (el.innerText || '').trim() ||
      el.value ||
      el.getAttribute('title') ||
      el.getAttribute('alt') ||
      el.getAttribute('name') ||
      '';
    return String(raw).replace(/\s+/g, ' ').trim().slice(0, 40);
  }

  const items = [];
  let scanned = 0;
  let framesSame = 0;
  let framesCross = 0;

  function walk(root, kind) {
    if (items.length >= LIMIT || scanned >= MAX_SCAN) return;
    let nodes;
    try { nodes = root.querySelectorAll('*'); } catch (_) { return; }
    for (const el of nodes) {
      if (items.length >= LIMIT) return;
      scanned++;
      if (scanned >= MAX_SCAN) return;

      if (isInteractive(el) && visible(el)) {
        const tag = el.tagName.toLowerCase();
        const label = nameOf(el);
        if (label || tag === 'input' || tag === 'textarea') {
          // 元素身份（不含当前值）：值变了身份不变，id 才能跨快照复用
          const ph0 = el.getAttribute('placeholder') || '';
          const base = [tag, label, ph0, el.getAttribute('type') || '', el.getAttribute('name') || '', el.getAttribute('href') || ''].join('|');
          const occ = (seen.get(base) || 0) + 1;
          seen.set(base, occ);
          const identity = base + '#' + occ;

          // 同一元素复用旧 id；只有新出现的元素才拿新 id（仍带每页 token 防跨页碰撞）
          let id = prevByKey.get(identity);
          const reuse = !!(id && prevById.get(id) === el);
          if (!reuse) id = 'e' + reg.token + '_' + reg.gen + '_' + (++seq);
          nextById.set(id, el);
          nextByKey.set(identity, id);
          el.setAttribute('data-dsh-id', id);

          let line;
          if (tag === 'input' || tag === 'textarea') {
            const type = el.getAttribute('type') || 'text';
            const ph = el.getAttribute('placeholder');
            line = `[${id}] ${tag}(${type}) ${el.value ? 'value="' + String(el.value).slice(0, 40) + '"' : ''}${ph ? ' ph="' + ph + '"' : ''}${label && !ph ? ' label="' + label + '"' : ''}`;
            if (type === 'password') line += ' [密码字段·需人工]';
          } else if (tag === 'select') {
            const opts = [...el.options].slice(0, 6).map((o) => o.text.trim()).filter(Boolean);
            line = `[${id}] select "${label}" 选项: ${opts.join(' / ') || '(空)'}`;
          } else if (tag === 'a') {
            line = `[${id}] a "${label}" → ${String(el.getAttribute('href')).slice(0, 100)}`;
          } else {
            line = `[${id}] ${tag} "${label}"`;
            if (tag === 'button' || el.getAttribute('type') === 'submit' || riskyRe.test(label)) line += ' ⚠提交类';
          }
          if (riskyRe.test(label) && !line.includes('⚠')) line += ' ⚠提交类';
          if (kind) line = '[' + kind + '] ' + line;

          const key = identity;
          items.push({ id, key, identity, isNew: !reuse, line });
        }
      }

      if (el.shadowRoot) walk(el.shadowRoot, 'shadow');

      const tn = el.tagName;
      if (tn === 'IFRAME' || tn === 'FRAME') {
        let doc = null;
        try { doc = el.contentDocument; } catch (_) { doc = null; }
        if (doc && doc.documentElement) { framesSame++; if (!topOnly) walk(doc, 'iframe'); }
        else framesCross++;
      }
    }
  }

  walk(document, '');

  const url = location.href;
  const title = document.title;
  const scrolled = Math.round(window.scrollY);
  const pageHeight = Math.round(document.documentElement.scrollHeight);
  const prev = reg.snap;
  const samePage = !!prev && prev.url === url;
  const wantDelta = mode === 'delta' && samePage;

  const res = {
    url, title, scrolled, pageHeight, viewportHeight: window.innerHeight,
    count: items.length, mode: wantDelta ? 'delta' : 'full',
    framesSame, framesCross, shadowSeen: items.some((it) => it.line.startsWith('[shadow]')),
    // 宿主据此建立「元素 id → frameId」路由表（跨域 frame 里点的就是它）
    ids: items.map((it) => it.id),
  };

  if (wantDelta) {
    const prevKeys = new Set(prev.keys);
    const fresh = items.filter((it) => it.isNew);
    const nowKeys = new Set(items.map((it) => it.key));
    res.newElements = fresh.map((it) => it.line).join('\n');
    res.newCount = fresh.length;
    res.goneCount = prev.keys.filter((k) => !nowKeys.has(k)).length;
    res.scrollChanged = scrolled !== prev.scrolled;
    res.heightChanged = pageHeight !== prev.pageHeight;
    res.text = '';
  } else {
    res.elements = items.map((it) => it.line).join('\n');
    res.text = String(document.body ? document.body.innerText : '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 1500);
  }

  reg.els = nextById;
  reg.byKey = nextByKey;
  reg.seq = seq;

  reg.snap = { url, keys: items.map((it) => it.key), scrolled, pageHeight };
  return res;
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

/* 下面几个函数都内联了同一段「按 id 取元素」逻辑，原因是自包含铁律（见文件头）。
 * 改动任意一处时，全部都要同步（elementMeta / clickElement / typeIntoElement / doubleClickElement /
 * dragElement / mouseGestureElement / pressKeyOnElement / selectTextInElement）。 */

function elementMeta(id) {
  try {
  const reg = globalThis.__dshReg;
  const riskyRe = /提交|确定|确认|下单|支付|付款|购买|结算|删除|发送|保存|授权|登录|注册|开户|转账|退款/;
  const paymentRe = /支付|付款|下单|结算|购买|转账|退款/;
  if (!reg || !reg.els) return { found: false, id, error: '页面还没有做过 snapshot，请先调用 browser_snapshot。' };
  const m = /^e([a-z0-9]+)_(\d+)_(\d+)$/.exec(String(id || ''));
  if (!m) return { found: false, id, error: 'id 格式不对，应形如 ek3f9_1_12。' };
  if (m[1] !== reg.token) {
    return { found: false, id, error: '该 id 属于另一个页面/会话，请重新 snapshot。' };
  }
  const el = reg.els.get(id);
  if (!el) return { found: false, id, error: '元素不在当前快照里，请重新 snapshot。' };
  if (!el.isConnected) return { found: false, id, error: '元素已从页面移除，请重新 snapshot。' };
  // 标签取值顺序：aria-label → 正文 → value → placeholder → name → title → 图标 alt → svg <title>
  // 最后两档是给「无文字图标按钮」兜底的：以前这种情况审批卡只能显示「(无文字)」，用户没法判断点的是什么。
  // std: STD-004 | RFC 2119/8174 | 审批卡是唯一判断依据，标签必须尽量取到可读文本
  const iconAlt = (() => {
    try {
      const im = el.querySelector && el.querySelector('img[alt]');
      if (im) return im.getAttribute('alt') || '';
      const sv = el.querySelector && el.querySelector('svg title');
      if (sv) return sv.textContent || '';
    } catch (_) {}
    return '';
  })();
  const label = String(el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('title') || iconAlt || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const type = (el.getAttribute('type') || '').toLowerCase();
  const tag = el.tagName.toLowerCase();
  return {
    found: true,
    id,
    tag,
    type,
    label,
    inForm: !!el.closest('form'),
    inShadow: !!el.getRootNode && el.getRootNode() !== document,
    isSubmit: (tag === 'button' && (el.getAttribute('type') || 'submit') === 'submit') || type === 'submit' || riskyRe.test(label),
    isPayment: paymentRe.test(label),
    isPassword: type === 'password',
    risky: riskyRe.test(label) || type === 'password',
  };
  } catch (e) {
    return { found: false, id, error: String((e && e.message) || e) };
  }
}

function clickElement(id) {
  try {
  const reg = globalThis.__dshReg;
  if (!reg || !reg.els) throw new Error('页面还没有做过 snapshot，请先调用 browser_snapshot 获取元素 id。');
  const m = /^e([a-z0-9]+)_(\d+)_(\d+)$/.exec(String(id || ''));
  if (!m) throw new Error(`id 格式不对：${id}。请使用 browser_snapshot 返回的形如 ek3f9_1_12 的 id。`);
  if (m[1] !== reg.token) {
    throw new Error(`id ${id} 属于另一个页面/会话。请重新调用 browser_snapshot 拿最新 id 再操作。`);
  }
  const el = reg.els.get(id);
  if (!el) throw new Error(`元素 id ${id} 不在当前快照里（可能已被移除）。请重新调用 browser_snapshot。`);
  if (!el.isConnected) throw new Error(`元素 ${id} 已从页面移除（弹窗关闭或列表刷新）。请重新调用 browser_snapshot 获取最新 id。`);

  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const point = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  const base = { bubbles: true, composed: true, cancelable: true, view, button: 0, ...point };
  const down = { ...base, buttons: 1 };
  const up = { ...base, buttons: 0 };
  const px = { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 };
  el.dispatchEvent(new view.PointerEvent('pointerover', { ...up, ...px, pressure: 0 }));
  el.dispatchEvent(new view.MouseEvent('mouseover', up));
  el.dispatchEvent(new view.PointerEvent('pointermove', { ...up, ...px, pressure: 0 }));
  el.dispatchEvent(new view.MouseEvent('mousemove', up));
  el.dispatchEvent(new view.PointerEvent('pointerdown', { ...down, ...px, pressure: 0.5 }));
  el.dispatchEvent(new view.MouseEvent('mousedown', down));
  el.dispatchEvent(new view.PointerEvent('pointerup', { ...up, ...px, pressure: 0 }));
  el.dispatchEvent(new view.MouseEvent('mouseup', up));
  el.dispatchEvent(new view.MouseEvent('click', { ...up, detail: 1 }));
  return { ok: true, tag: el.tagName.toLowerCase(), text: String(el.innerText || el.value || '').slice(0, 60) };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

/* 双击：两次完整的按下/抬起 + 两次 click（detail 1/2）+ 一次 dblclick。
 * 很多页面（文件管理、表格单元格、桌面式界面）只监听 dblclick 或依赖 click 的 detail=2。 */
function doubleClickElement(id) {
  try {
  const reg = globalThis.__dshReg;
  if (!reg || !reg.els) throw new Error('页面还没有做过 snapshot，请先调用 browser_snapshot 获取元素 id。');
  const m = /^e([a-z0-9]+)_(\d+)_(\d+)$/.exec(String(id || ''));
  if (!m) throw new Error(`id 格式不对：${id}。请使用 browser_snapshot 返回的形如 ek3f9_1_12 的 id。`);
  if (m[1] !== reg.token) {
    throw new Error(`id ${id} 属于另一个页面/会话。请重新调用 browser_snapshot 拿最新 id 再操作。`);
  }
  const el = reg.els.get(id);
  if (!el) throw new Error(`元素 id ${id} 不在当前快照里（可能已被移除）。请重新调用 browser_snapshot。`);
  if (!el.isConnected) throw new Error(`元素 ${id} 已从页面移除（弹窗关闭或列表刷新）。请重新调用 browser_snapshot 获取最新 id。`);

  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const point = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  const base = { bubbles: true, composed: true, cancelable: true, view, button: 0, ...point };
  const down = { ...base, buttons: 1 };
  const up = { ...base, buttons: 0 };
  const px = { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 };
  el.dispatchEvent(new view.PointerEvent('pointerover', { ...up, ...px, pressure: 0 }));
  el.dispatchEvent(new view.MouseEvent('mouseover', up));
  el.dispatchEvent(new view.PointerEvent('pointermove', { ...up, ...px, pressure: 0 }));
  el.dispatchEvent(new view.MouseEvent('mousemove', up));
  // detail：真实浏览器里第一击 click detail=1，第二击 click detail=2，dblclick detail=2
  const press = (detail) => {
    el.dispatchEvent(new view.PointerEvent('pointerdown', { ...down, ...px, pressure: 0.5 }));
    el.dispatchEvent(new view.MouseEvent('mousedown', { ...down, detail }));
    el.dispatchEvent(new view.PointerEvent('pointerup', { ...up, ...px, pressure: 0 }));
    el.dispatchEvent(new view.MouseEvent('mouseup', { ...up, detail }));
    el.dispatchEvent(new view.MouseEvent('click', { ...up, detail }));
  };
  press(1);
  press(2);
  el.dispatchEvent(new view.MouseEvent('dblclick', { ...up, detail: 2 }));
  return { ok: true, tag: el.tagName.toLowerCase(), text: String(el.innerText || el.value || '').slice(0, 60) };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

/* 拖拽：从 from 元素中心按住，按 steps 步插值移动到 to 元素中心（或 from 中心 + dx/dy），最后松开。
 * 走 pointer/mouse 合成事件，适用于滑块、列表排序、画布/地图平移、面板改尺寸这类
 * 「pointerdown + pointermove + pointerup」驱动的拖拽。
 * 已知边界：
 *  - 原生 HTML5 draggable（图片/文件拖放、dragstart/drop）由浏览器原生拖拽机制接管，
 *    合成事件触发不了，这类页面拖不动；
 *  - 依赖 setPointerCapture 的库可能拿不到指针捕获（合成事件没有真实活动指针）；
 *  - 跨 iframe 无法拖：坐标是 frame 局部的，中间移动必须落在同一个 document 里。 */
function dragElement(fromId, toId, dx, dy, steps, modifiers) {
  try {
  const reg = globalThis.__dshReg;
  if (!reg || !reg.els) throw new Error('页面还没有做过 snapshot，请先调用 browser_snapshot 获取元素 id。');
  const resolve = (raw) => {
    if (raw == null || raw === '') return null;
    const m = /^e([a-z0-9]+)_(\d+)_(\d+)$/.exec(String(raw));
    if (!m) throw new Error(`id 格式不对：${raw}。请使用 browser_snapshot 返回的形如 ek3f9_1_12 的 id。`);
    if (m[1] !== reg.token) {
      throw new Error(`id ${raw} 属于另一个页面/会话。请重新调用 browser_snapshot 拿最新 id 再操作。`);
    }
    const el = reg.els.get(raw);
    if (!el) throw new Error(`元素 id ${raw} 不在当前快照里（可能已被移除）。请重新调用 browser_snapshot。`);
    if (!el.isConnected) throw new Error(`元素 ${raw} 已从页面移除（弹窗关闭或列表刷新）。请重新调用 browser_snapshot 获取最新 id。`);
    return el;
  };
  const fromEl = resolve(fromId);
  if (!fromEl) throw new Error('缺少拖拽起点（from 元素 id）。');
  const toEl = resolve(toId);
  if (!toEl && !Number(dx) && !Number(dy)) {
    throw new Error('需要终点元素 to，或非零的 dx/dy 位移。');
  }

  const view = (fromEl.ownerDocument && fromEl.ownerDocument.defaultView) || window;
  const labelOf = (el) => String((el && (el.innerText || el.value)) || '').replace(/\s+/g, ' ').trim().slice(0, 40);

  fromEl.scrollIntoView({ block: 'center', behavior: 'instant' });
  let fr = fromEl.getBoundingClientRect();
  let tr = toEl ? toEl.getBoundingClientRect() : null;
  if (toEl) {
    const vw0 = view.innerWidth;
    const vh0 = view.innerHeight;
    if (tr.bottom < 0 || tr.top > vh0 || tr.right < 0 || tr.left > vw0) {
      toEl.scrollIntoView({ block: 'center', behavior: 'instant' });
      fr = fromEl.getBoundingClientRect();
      tr = toEl.getBoundingClientRect();
    }
  }

  const sx = fr.left + fr.width / 2;
  const sy = fr.top + fr.height / 2;
  const vw = Math.max(1, view.innerWidth);
  const vh = Math.max(1, view.innerHeight);
  let ex = toEl ? tr.left + tr.width / 2 : sx + Number(dx || 0);
  let ey = toEl ? tr.top + tr.height / 2 : sy + Number(dy || 0);
  ex = Math.max(0, Math.min(vw - 1, ex));
  ey = Math.max(0, Math.min(vh - 1, ey));

  const dist = Math.hypot(ex - sx, ey - sy);
  const n = Math.max(2, Math.min(60, Math.round(Number(steps)) || 12));
  const pts = [];
  const ux = dist > 0 ? (ex - sx) / dist : 0;
  const uy = dist > 0 ? (ey - sy) / dist : 0;
  // 先越过常见拖拽启动阈值（3~5px），否则 dnd-kit / Sortable 这类库不会进入拖拽态
  if (dist > 6) pts.push({ x: sx + ux * 6, y: sy + uy * 6 });
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    pts.push({ x: sx + (ex - sx) * t, y: sy + (ey - sy) * t });
  }

  const mods = Array.isArray(modifiers) ? modifiers : [];
  const base = {
    bubbles: true, composed: true, cancelable: true, view, button: 0,
    ctrlKey: mods.indexOf('ctrl') >= 0, shiftKey: mods.indexOf('shift') >= 0,
    altKey: mods.indexOf('alt') >= 0, metaKey: mods.indexOf('meta') >= 0,
  };
  const px = { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 };
  const at = (x, y) => ({ ...base, clientX: x, clientY: y });
  const elementAt = (x, y) => {
    let hit = null;
    try { hit = view.document.elementFromPoint(x, y); } catch (_) { hit = null; }
    return hit || view.document.body || fromEl;
  };

  fromEl.dispatchEvent(new view.PointerEvent('pointerover', { ...at(sx, sy), ...px, pressure: 0, buttons: 0 }));
  fromEl.dispatchEvent(new view.MouseEvent('mouseover', at(sx, sy)));
  fromEl.dispatchEvent(new view.PointerEvent('pointermove', { ...at(sx, sy), ...px, pressure: 0, buttons: 0 }));
  fromEl.dispatchEvent(new view.MouseEvent('mousemove', at(sx, sy)));
  fromEl.dispatchEvent(new view.PointerEvent('pointerdown', { ...at(sx, sy), ...px, pressure: 0.5, buttons: 1 }));
  fromEl.dispatchEvent(new view.MouseEvent('mousedown', at(sx, sy)));
  if (fromEl.focus && typeof fromEl.focus === 'function') { try { fromEl.focus(); } catch (_) {} }

  for (const p of pts) {
    const el = elementAt(p.x, p.y);
    el.dispatchEvent(new view.PointerEvent('pointermove', { ...at(p.x, p.y), ...px, pressure: 0.5, buttons: 1 }));
    el.dispatchEvent(new view.MouseEvent('mousemove', at(p.x, p.y)));
  }

  const last = pts[pts.length - 1] || { x: sx, y: sy };
  const dropEl = elementAt(last.x, last.y);
  dropEl.dispatchEvent(new view.PointerEvent('pointerup', { ...at(last.x, last.y), ...px, pressure: 0, buttons: 0 }));
  dropEl.dispatchEvent(new view.MouseEvent('mouseup', at(last.x, last.y)));

  return {
    ok: true,
    from: { tag: fromEl.tagName.toLowerCase(), text: labelOf(fromEl) },
    to: toEl ? { tag: toEl.tagName.toLowerCase(), text: labelOf(toEl) } : null,
    hit: toEl ? null : { tag: dropEl.tagName.toLowerCase(), text: labelOf(dropEl) },
    steps: pts.length,
    distance: Math.round(dist),
    end: { x: Math.round(last.x), y: Math.round(last.y) },
  };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

/* 鼠标手势（点击/双击/拖拽之外）：
 *   hover        悬停（触发 hover 菜单/提示）
 *   right_click  右键（派发 mousedown/mouseup/contextmenu，页面自定义菜单能收到；浏览器原生菜单出不来）
 *   middle_click 中键（mousedown/mouseup/auxclick；原生「新标签打开」不会发生）
 *   down / up    供宿主拼长按：按下 → 宿主等待 → 松开
 *   wheel        滚轮事件（页面自己的缩放/画布/轮播监听能收到）；合成 wheel 不触发原生滚动，
 *                所以顺带滚动最近的可滚动祖先
 *   gesture      轨迹手势：circle 绕元素中心画圈，line 从中心按 dx/dy 画线
 * 输出仍是「完整事件序列」，但按钮/修饰键由参数控制。 */
function mouseGestureElement(id, action, opts) {
  try {
  const reg = globalThis.__dshReg;
  if (!reg || !reg.els) throw new Error('页面还没有做过 snapshot，请先调用 browser_snapshot 获取元素 id。');
  const m = /^e([a-z0-9]+)_(\d+)_(\d+)$/.exec(String(id || ''));
  if (!m) throw new Error(`id 格式不对：${id}。请使用 browser_snapshot 返回的形如 ek3f9_1_12 的 id。`);
  if (m[1] !== reg.token) {
    throw new Error(`id ${id} 属于另一个页面/会话。请重新调用 browser_snapshot 拿最新 id 再操作。`);
  }
  const el = reg.els.get(id);
  if (!el) throw new Error(`元素 id ${id} 不在当前快照里（可能已被移除）。请重新调用 browser_snapshot。`);
  if (!el.isConnected) throw new Error(`元素 ${id} 已从页面移除（弹窗关闭或列表刷新）。请重新调用 browser_snapshot 获取最新 id。`);

  const act = String(action || '');
  const o = opts || {};
  const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  let btn = 0;
  if (act === 'right_click') btn = 2;
  else if (act === 'middle_click') btn = 1;
  else if (o.button === 1) btn = 1;
  else if (o.button === 2) btn = 2;
  const mods = Array.isArray(o.modifiers) ? o.modifiers : [];
  const modInit = {
    ctrlKey: mods.indexOf('ctrl') >= 0, shiftKey: mods.indexOf('shift') >= 0,
    altKey: mods.indexOf('alt') >= 0, metaKey: mods.indexOf('meta') >= 0,
  };
  const buttonsMask = btn === 2 ? 2 : btn === 1 ? 4 : 1;
  const px = { pointerId: 1, pointerType: 'mouse', isPrimary: btn === 0, width: 1, height: 1 };
  const labelOf = (node) => String((node && (node.innerText || node.value)) || '').replace(/\s+/g, ' ').trim().slice(0, 40);

  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const sx = r.left + r.width / 2;
  const sy = r.top + r.height / 2;
  const at = (x, y) => ({ bubbles: true, composed: true, cancelable: true, view, detail: 1, button: btn, ...modInit, clientX: x, clientY: y });
  const downEv = (x, y) => ({ ...at(x, y), buttons: buttonsMask });
  const upEv = (x, y) => ({ ...at(x, y), buttons: 0 });
  const elementAt = (x, y) => {
    let hit = null;
    try { hit = view.document.elementFromPoint(x, y); } catch (_) { hit = null; }
    return hit || view.document.body || el;
  };
  const hover = (target) => {
    target.dispatchEvent(new view.PointerEvent('pointerover', { ...upEv(sx, sy), ...px, pressure: 0 }));
    target.dispatchEvent(new view.MouseEvent('mouseover', upEv(sx, sy)));
    target.dispatchEvent(new view.PointerEvent('pointerenter', { ...upEv(sx, sy), ...px, pressure: 0, bubbles: false }));
    target.dispatchEvent(new view.MouseEvent('mouseenter', { ...upEv(sx, sy), bubbles: false }));
    target.dispatchEvent(new view.PointerEvent('pointermove', { ...upEv(sx, sy), ...px, pressure: 0 }));
    target.dispatchEvent(new view.MouseEvent('mousemove', upEv(sx, sy)));
  };
  const press = (target, x, y) => {
    target.dispatchEvent(new view.PointerEvent('pointerdown', { ...downEv(x, y), ...px, pressure: 0.5 }));
    target.dispatchEvent(new view.MouseEvent('mousedown', downEv(x, y)));
  };
  const release = (target, x, y) => {
    target.dispatchEvent(new view.PointerEvent('pointerup', { ...upEv(x, y), ...px, pressure: 0 }));
    target.dispatchEvent(new view.MouseEvent('mouseup', upEv(x, y)));
    if (btn === 2) target.dispatchEvent(new view.MouseEvent('contextmenu', upEv(x, y)));
    else if (btn === 1) target.dispatchEvent(new view.MouseEvent('auxclick', upEv(x, y)));
    else target.dispatchEvent(new view.MouseEvent('click', upEv(x, y)));
  };
  const base = { ok: true, action: act, tag: el.tagName.toLowerCase(), text: labelOf(el) };

  if (act === 'hover') {
    hover(el);
    return base;
  }
  if (act === 'right_click' || act === 'middle_click') {
    hover(el);
    press(el, sx, sy);
    release(el, sx, sy);
    return base;
  }
  if (act === 'down') {
    hover(el);
    press(el, sx, sy);
    return base;
  }
  if (act === 'up') {
    release(el, sx, sy);
    return base;
  }
  if (act === 'wheel') {
    hover(el);
    const dx = Number(o.deltaX) || 0;
    const dy = Number(o.deltaY) || 0;
    const times = Math.max(1, Math.min(20, Math.round(Number(o.times)) || 1));
    const wheelInit = { bubbles: true, composed: true, cancelable: true, view, deltaMode: 0, deltaX: dx, deltaY: dy, clientX: sx, clientY: sy, ...modInit };
    for (let i = 0; i < times; i++) el.dispatchEvent(new view.WheelEvent('wheel', wheelInit));
    // 合成 wheel 不触发原生滚动：找最近的可滚动祖先补一次（只滚容器，不滚整页）
    let scroller = null;
    let node = el;
    while (node && node !== view.document.documentElement && node !== view.document.body) {
      let st = null;
      try { st = view.getComputedStyle(node); } catch (_) { st = null; }
      if (st && /(auto|scroll|overlay)/.test(st.overflowY) && node.scrollHeight > node.clientHeight) { scroller = node; break; }
      node = node.parentElement;
    }
    if (scroller) scroller.scrollBy({ top: dy * times, left: dx * times, behavior: 'instant' });
    return {
      ...base, deltaX: dx * times, deltaY: dy * times, times,
      scrolled: !!scroller, scrollTop: scroller ? Math.round(scroller.scrollTop) : null,
    };
  }
  if (act === 'gesture') {
    const shape = o.shape === 'circle' ? 'circle' : 'line';
    const steps = Math.max(6, Math.min(80, Math.round(Number(o.steps)) || (shape === 'circle' ? 24 : 12)));
    const pts = [];
    if (shape === 'circle') {
      const radius = Math.max(2, Math.min(600, Number(o.radius) || 40));
      for (let i = 1; i <= steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        pts.push({ x: sx + Math.cos(a) * radius, y: sy + Math.sin(a) * radius });
      }
    } else {
      const ex = sx + (Number(o.dx) || 0);
      const ey = sy + (Number(o.dy) || 0);
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        pts.push({ x: sx + (ex - sx) * t, y: sy + (ey - sy) * t });
      }
    }
    hover(el);
    press(el, sx, sy);
    for (const p of pts) {
      const target = elementAt(p.x, p.y);
      target.dispatchEvent(new view.PointerEvent('pointermove', { ...downEv(p.x, p.y), ...px, pressure: 0.5 }));
      target.dispatchEvent(new view.MouseEvent('mousemove', downEv(p.x, p.y)));
    }
    const last = pts[pts.length - 1] || { x: sx, y: sy };
    release(elementAt(last.x, last.y), last.x, last.y);
    return { ...base, shape, points: pts.length, end: { x: Math.round(last.x), y: Math.round(last.y) } };
  }
  throw new Error('未知的鼠标动作：' + act + '（可用：hover / right_click / middle_click / down / up / wheel / gesture）。');
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

/* 键盘按键：发给当前焦点元素（或 id 指向的元素）。合成按键不会触发浏览器原生行为
 * （Tab 不会移焦点、Enter 不会提交表单），只对页面自己的 keydown/keyup 监听生效。 */
function pressKeyOnElement(id, key, modifiers) {
  try {
  const reg = globalThis.__dshReg;
  let el = null;
  if (id) {
    if (!reg || !reg.els) throw new Error('页面还没有做过 snapshot，请先调用 browser_snapshot 获取元素 id。');
    const m = /^e([a-z0-9]+)_(\d+)_(\d+)$/.exec(String(id));
    if (!m) throw new Error(`id 格式不对：${id}。请使用 browser_snapshot 返回的形如 ek3f9_1_12 的 id。`);
    if (m[1] !== reg.token) {
      throw new Error(`id ${id} 属于另一个页面/会话。请重新调用 browser_snapshot 拿最新 id 再操作。`);
    }
    el = reg.els.get(id);
    if (!el) throw new Error(`元素 id ${id} 不在当前快照里（可能已被移除）。请重新调用 browser_snapshot。`);
    if (!el.isConnected) throw new Error(`元素 ${id} 已从页面移除（弹窗关闭或列表刷新）。请重新调用 browser_snapshot 获取最新 id。`);
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    try { el.focus(); } catch (_) {}
  }
  const view = (el && el.ownerDocument && el.ownerDocument.defaultView) || window;
  const target = el || view.document.activeElement || view.document.body || view.document.documentElement;
  const mods = Array.isArray(modifiers) ? modifiers : [];
  let k = String(key == null ? '' : key);
  if (!k) throw new Error('缺少要按的键。');
  const lower = k.toLowerCase();
  if (lower === 'esc' || lower === 'escape') k = 'Escape';
  else if (lower === 'return' || lower === 'enter') k = 'Enter';
  else if (lower === 'tab') k = 'Tab';
  else if (lower === 'space' || lower === 'spacebar') k = ' ';
  else if (/^(up|down|left|right)$/.test(lower)) k = 'Arrow' + lower.charAt(0).toUpperCase() + lower.slice(1);
  else if (/^arrow(up|down|left|right)$/.test(lower)) k = 'Arrow' + lower.slice(5).replace(/^./, (c) => c.toUpperCase());
  const KEYCODES = {
    Escape: 27, Enter: 13, Tab: 9, Backspace: 8, Delete: 46, ' ': 32,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    PageUp: 33, PageDown: 34, Home: 36, End: 35, Insert: 45,
    F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
  };
  let keyCode = KEYCODES[k] || 0;
  let code = KEYCODES[k] ? k : '';
  if (!keyCode && k.length === 1) {
    keyCode = k.toUpperCase().charCodeAt(0);
    code = /[a-z]/i.test(k) ? 'Key' + k.toUpperCase() : /[0-9]/.test(k) ? 'Digit' + k : '';
  }
  const init = {
    key: k, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true, view,
    ctrlKey: mods.indexOf('ctrl') >= 0, shiftKey: mods.indexOf('shift') >= 0,
    altKey: mods.indexOf('alt') >= 0, metaKey: mods.indexOf('meta') >= 0,
  };
  target.dispatchEvent(new view.KeyboardEvent('keydown', init));
  if (k.length === 1) target.dispatchEvent(new view.KeyboardEvent('keypress', { ...init, charCode: keyCode }));
  target.dispatchEvent(new view.KeyboardEvent('keyup', init));
  return {
    ok: true, key: k,
    target: target.tagName ? target.tagName.toLowerCase() : 'document',
    label: String((target.innerText || target.value || '')).replace(/\s+/g, ' ').trim().slice(0, 40),
    focused: !!el,
  };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

/* 选区：用 Selection API 选中元素内容（element）、中心处的词（word），或两个元素之间的区间（range）。
 * 注意：双击选词/Shift+点击选区间是浏览器原生行为，合成事件做不出来，这里直接用 Range 实现同样的选区结果。 */
function selectTextInElement(id, toId, mode) {
  try {
  const reg = globalThis.__dshReg;
  if (!reg || !reg.els) throw new Error('页面还没有做过 snapshot，请先调用 browser_snapshot 获取元素 id。');
  const resolve = (raw) => {
    if (raw == null || raw === '') return null;
    const m = /^e([a-z0-9]+)_(\d+)_(\d+)$/.exec(String(raw));
    if (!m) throw new Error(`id 格式不对：${raw}。请使用 browser_snapshot 返回的形如 ek3f9_1_12 的 id。`);
    if (m[1] !== reg.token) {
      throw new Error(`id ${raw} 属于另一个页面/会话。请重新调用 browser_snapshot 拿最新 id 再操作。`);
    }
    const el = reg.els.get(raw);
    if (!el) throw new Error(`元素 id ${raw} 不在当前快照里（可能已被移除）。请重新调用 browser_snapshot。`);
    if (!el.isConnected) throw new Error(`元素 ${raw} 已从页面移除（弹窗关闭或列表刷新）。请重新调用 browser_snapshot 获取最新 id。`);
    return el;
  };
  const el = resolve(id);
  if (!el) throw new Error('缺少要选中的元素 id。');
  const toEl = resolve(toId);
  const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  const doc = view.document;
  const sel = doc.getSelection ? doc.getSelection() : (view.getSelection ? view.getSelection() : null);
  if (!sel) throw new Error('当前页面不支持 Selection API。');
  const m = String(mode || (toEl ? 'range' : 'element'));
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const range = doc.createRange();
  let what = 'element';
  if (m === 'range') {
    if (!toEl) throw new Error('mode="range" 需要同时给 to（区间终点元素 id）。');
    range.setStartBefore(el);
    range.setEndAfter(toEl);
    what = 'range';
  } else if (m === 'word') {
    let caret = null;
    try {
      caret = doc.caretRangeFromPoint ? doc.caretRangeFromPoint(cx, cy) : null;
      if (!caret && doc.caretPositionFromPoint) {
        const pos = doc.caretPositionFromPoint(cx, cy);
        if (pos && pos.offsetNode) {
          caret = doc.createRange();
          caret.setStart(pos.offsetNode, pos.offset);
        }
      }
    } catch (_) { caret = null; }
    if (caret && caret.startContainer && caret.startContainer.nodeType === 3) {
      const node = caret.startContainer;
      const text = node.data || '';
      const off = caret.startOffset;
      const isWord = (ch) => /[\p{L}\p{N}_]/u.test(ch);
      let a = off;
      let b = off;
      while (a > 0 && isWord(text[a - 1])) a--;
      while (b < text.length && isWord(text[b])) b++;
      if (a === b) {
        a = Math.max(0, off - 1);
        b = Math.min(text.length, off + 1);
      }
      range.setStart(node, a);
      range.setEnd(node, b);
    } else {
      range.selectNodeContents(el);
    }
    what = 'word';
  } else {
    range.selectNodeContents(el);
  }
  sel.removeAllRanges();
  sel.addRange(range);
  // 部分页面的选区工具监听 mouseup 才弹出工具条：补一个（只 mouseup，不触发 click）
  const up = { bubbles: true, composed: true, cancelable: true, view, button: 0, buttons: 0, clientX: cx, clientY: cy };
  el.dispatchEvent(new view.PointerEvent('pointerup', { ...up, pointerId: 1, pointerType: 'mouse', isPrimary: true, pressure: 0 }));
  el.dispatchEvent(new view.MouseEvent('mouseup', up));
  const text = sel.toString();
  return { ok: true, mode: what, text: text.slice(0, 300), length: text.length };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

function typeIntoElement(id, text, submit) {
  try {
  const reg = globalThis.__dshReg;
  if (!reg || !reg.els) throw new Error('页面还没有做过 snapshot，请先调用 browser_snapshot 获取元素 id。');
  const m = /^e([a-z0-9]+)_(\d+)_(\d+)$/.exec(String(id || ''));
  if (!m) throw new Error(`id 格式不对：${id}。请使用 browser_snapshot 返回的形如 ek3f9_1_12 的 id。`);
  if (m[1] !== reg.token) {
    throw new Error(`id ${id} 属于另一个页面/会话。请重新调用 browser_snapshot 拿最新 id 再操作。`);
  }
  const el = reg.els.get(id);
  if (!el) throw new Error(`元素 id ${id} 不在当前快照里（可能已被移除）。请重新调用 browser_snapshot。`);
  if (!el.isConnected) throw new Error(`元素 ${id} 已从页面移除（弹窗关闭或列表刷新）。请重新调用 browser_snapshot 获取最新 id。`);
  if ((el.getAttribute('type') || '').toLowerCase() === 'password') {
    throw new Error('拒绝向密码字段输入内容，请用户手动输入。');
  }

  const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  el.focus();
  const isField = el instanceof view.HTMLInputElement || el instanceof view.HTMLTextAreaElement;
  if (isField) {
    const proto = el instanceof view.HTMLTextAreaElement ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, text);
    el.dispatchEvent(new view.Event('input', { bubbles: true }));
    el.dispatchEvent(new view.Event('change', { bubbles: true }));
  } else if (el.isContentEditable) {
    el.textContent = text;
    el.dispatchEvent(new view.InputEvent('input', { bubbles: true, data: text }));
  } else {
    throw new Error('该元素不可输入');
  }
  if (submit) {
    const code = 13;
    const init = { key: 'Enter', code: 'Enter', keyCode: code, which: code, bubbles: true, cancelable: true, composed: true };
    el.dispatchEvent(new view.KeyboardEvent('keydown', init));
    el.dispatchEvent(new view.KeyboardEvent('keypress', init));
    el.dispatchEvent(new view.KeyboardEvent('keyup', init));
    if (el.form && typeof el.form.requestSubmit === 'function') { try { el.form.requestSubmit(); } catch (_) {} }
  }
  return { ok: true, tag: el.tagName.toLowerCase(), value: String(el.value || el.textContent || '').slice(0, 60) };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

function scrollPage(dy) {
  try {
  const before = window.scrollY;
  window.scrollBy({ top: dy, behavior: 'smooth' });
  return { ok: true, before: Math.round(before), pageHeight: Math.round(document.documentElement.scrollHeight), viewportHeight: window.innerHeight };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

/* ── 页面同源请求（注入页面主世界）────────────────────────────────────────────
 * 为什么需要：有些数据只在接口响应里（不是 DOM、不是 SSR），此前只能让用户把 hook 脚本
 *   粘到 DevTools 控制台再复制结果。这里直接把同源请求能力交给工具层。
 * 边界：只允许同源（origin 相等），方法白名单，响应 ≤1MB 且默认 256KB 截断；
 *   不读 cookie（credentials:'same-origin' 由浏览器管），不拼 HTML，不 eval。
 * std: STD-005 | OWASP ASVS 4.0.3 V5 | 同源校验按 origin 整体比对，禁止把页面变成跳板
 * std: STD-001 | Chrome MV3 scripting.executeScript | 完全自包含、不 throw、返回值可 JSON 序列化
 */
function pageRequest(url, method, headers, body, maxBytes) {
  return (async () => {
    try {
      if (typeof location === 'undefined') return { __err: '不在页面里（没有 location），无法发同源请求。' };
      const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
      const m = String(method == null ? 'GET' : method).toUpperCase();
      if (METHODS.indexOf(m) < 0) return { __err: '不支持的方法：' + m + '（只允许 GET/HEAD/POST/PUT/PATCH/DELETE）。' };
      let u;
      try { u = new URL(String(url == null ? '' : url), location.href); } catch (_) { return { __err: '地址不合法：' + String(url == null ? '' : url).slice(0, 200) }; }
      if (u.origin !== location.origin) {
        return { __err: '只允许同源请求（' + location.origin + '）；' + u.origin + ' 跨域请用 read_url。' };
      }
      const hdrs = {};
      if (headers != null) {
        if (typeof headers !== 'object' || Array.isArray(headers)) return { __err: 'headers 只接受普通对象（键值对）。' };
        const keys = Object.keys(headers).slice(0, 20);
        for (let i = 0; i < keys.length; i++) {
          const k = String(keys[i]);
          const lk = k.toLowerCase();
          if (lk === 'cookie' || lk === 'host' || lk === 'content-length') continue;
          const v = headers[keys[i]];
          if (v == null) continue;
          hdrs[k] = String(v).slice(0, 2000);
        }
      }
      const cap = Math.min(1048576, Math.max(1024, Number(maxBytes) || 262144));
      const init = { method: m, headers: hdrs, credentials: 'same-origin' };
      if (m !== 'GET' && m !== 'HEAD' && body != null) init.body = String(body).slice(0, 65536);
      let timer = null;
      try {
        if (typeof AbortController !== 'undefined') {
          const ctrl = new AbortController();
          init.signal = ctrl.signal;
          timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 15000);
        }
        const res = await fetch(u.href, init);
        let ct = '';
        try { ct = String((res.headers && res.headers.get ? res.headers.get('content-type') : '') || ''); } catch (_) { ct = ''; }
        let raw = '';
        try { raw = String((await res.text()) || ''); } catch (_) { raw = ''; }
        const total = raw.length;
        const truncated = total > cap;
        const bodyText = truncated ? raw.slice(0, cap) : raw;
        let json = null;
        let parsed = false;
        let text = bodyText;
        if (/json/i.test(ct) || /^\s*[\{\[]/.test(bodyText)) {
          try { json = JSON.parse(bodyText); parsed = true; text = ''; } catch (_) { json = null; }
        }
        return {
          ok: !!res.ok, status: Number(res.status) || 0, url: String(res.url || u.href),
          contentType: ct, truncated: truncated, chars: total,
          json: parsed ? json : null, text: text,
        };
      } finally {
        if (timer) { try { clearTimeout(timer); } catch (_) {} }
      }
    } catch (e) {
      const name = String((e && e.name) || '');
      const msg = String((e && e.message) || e);
      return { __err: /abort/i.test(name) || /abort/i.test(msg)
        ? '同源请求超时（15 秒）：接口没有响应，稍后再试。'
        : '同源请求失败：' + msg };
    }
  })();
}

/** 在 YouTube 页面里按 Range 取一块媒体字节，base64 回传（跨 executeScript 只能传可序列化值）。
 *  自包含；GET only；单块 ≤1MiB；失败返回 {__err} 或 {status, ...}。
 *
 *  为什么要「在页面里取」：googlevideo 对**没有 Range 的整段 GET** 一律 403（扩展页与页面一样），
 *  而真机实测宿主路径的 8MiB Range 首发就被拒、同一 URL 在页面里 1MiB Range 稳定 206。
 *  这里只做「一块 Range + 读 body + base64」，判定（2xx/416/上限/重试）全部留在宿主。
 *
 *  std: STD-001 | Chrome MV3 scripting.executeScript | 自包含、不引用外层变量、失败 return {__err} 不 throw
 *  std: STD-160 | OWASP ASVS 4.0.3 V5 | 直链白名单（https + googlevideo.com/youtube.com 及子域）在读之前判
 *  std: STD-162 | CWE-532 | 返回值不含 URL；错误文本只带异常名，不带直链与 query
 *  std: STD-164 | WHATWG Fetch | Range 语义按 RFC 9110：bytes=<start>-<end>，只看 200/206/416
 */
async function fetchMediaChunk(url, start, end) {
  try {
    const CHUNK_MAX = 1048576; // 单块上限 1 MiB（宿主按这个粒度调用）
    const raw = String(url == null ? '' : url);
    if (!/^https:\/\//i.test(raw)) return { __err: 'blocked-domain' };
    let u = null;
    try { u = new URL(raw); } catch (_) { return { __err: 'blocked-domain' }; }
    const host = String((u && u.hostname) || '').toLowerCase();
    const under = (h, suf) => h === suf || (h.length > suf.length && h.slice(-(suf.length + 1)) === '.' + suf);
    if (!under(host, 'googlevideo.com') && !under(host, 'youtube.com')) return { __err: 'blocked-domain' };
    if (typeof fetch !== 'function') return { __err: 'no-fetch' };

    const s0 = Math.floor(Number(start));
    const a = Number.isFinite(s0) && s0 > 0 ? s0 : 0;
    const e0 = Math.floor(Number(end));
    const want = Number.isFinite(e0) && e0 >= a ? e0 : (a + CHUNK_MAX - 1);
    const b = Math.min(want, a + CHUNK_MAX - 1);

    let res = null;
    try {
      res = await fetch(raw, { credentials: 'omit', headers: { Range: 'bytes=' + a + '-' + b } });
    } catch (e) {
      return { __err: 'fetch-failed', error: String((e && e.name) || 'Error') };
    }
    const status = Number(res && res.status) || 0;
    let ct = '';
    let cr = '';
    try { ct = String((res.headers && res.headers.get && res.headers.get('content-type')) || ''); } catch (_) { ct = ''; }
    try { cr = String((res.headers && res.headers.get && res.headers.get('content-range')) || ''); } catch (_) { cr = ''; }

    // 非 200/206（含 403/416）也原样回传，由宿主判语义；不 throw、不在这儿换文案
    if (status !== 200 && status !== 206) {
      return { status: status, contentType: ct, contentRange: cr, bytes: 0, base64: '' };
    }

    let buf = null;
    try { buf = await res.arrayBuffer(); } catch (e) {
      return { status: status, __err: 'body-read-failed', error: String((e && e.name) || 'Error') };
    }
    const bytes = new Uint8Array(buf || new ArrayBuffer(0));
    // 分片转 base64：String.fromCharCode.apply 对超大数组会爆栈，按 8KiB 一段拼
    let bin = '';
    const SLICE = 8192;
    for (let i = 0; i < bytes.length; i += SLICE) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + SLICE, bytes.length)));
    }
    let base64 = '';
    try { base64 = bytes.length ? btoa(bin) : ''; } catch (e) { return { status: status, __err: 'encode-failed' }; }
    return { status: status, contentType: ct, contentRange: cr, bytes: bytes.length, base64: base64 };
  } catch (e) {
    return { __err: 'chunk-failed', error: String((e && e.name) || 'Error') };
  }
}

/* ── 读页面全局（注入页面主世界）─────────────────────────────────────────────
 * 按点分路径读 window 上的公开数据（_ROUTER_DATA / __INIT_PROPS 等），不 eval；
 * 限深度 3、每层 40 键、单值 400 字符、总输出 8KB，超限标 __truncated。
 */
function pageProbe(paths) {
  try {
    if (typeof window === 'undefined') return { __err: '不在页面里（没有 window），读不到页面全局。' };
    const list = Array.isArray(paths) ? paths.slice(0, 20) : [];
    if (!list.length) return { __err: '需要 paths（字符串数组，例如 ["_ROUTER_DATA"]）。' };
    const BUDGET = 8192;
    let used = 0;
    let truncated = false;
    function ser(v, depth) {
      if (used >= BUDGET) { truncated = true; return '…'; }
      const t = typeof v;
      if (v === null) return null;
      if (v === undefined) return 'undefined';
      if (t === 'string') {
        const s = v.length > 400 ? v.slice(0, 400) + '…' : v;
        used += s.length;
        return s;
      }
      if (t === 'number' || t === 'boolean') { used += 8; return v; }
      if (t === 'function') return '[function]';
      if (t === 'symbol') return '[symbol]';
      if (t === 'bigint') return String(v);
      if (depth >= 3) return Array.isArray(v) ? '[array]' : '[object]';
      if (Array.isArray(v)) {
        const out = [];
        const n = Math.min(v.length, 20);
        for (let i = 0; i < n; i++) {
          if (used >= BUDGET) { truncated = true; break; }
          out.push(ser(v[i], depth + 1));
        }
        if (v.length > n) out.push('…共 ' + v.length + ' 项');
        return out;
      }
      const out = {};
      let keys = [];
      try { keys = Object.keys(v); } catch (_) { keys = []; }
      const n = Math.min(keys.length, 40);
      for (let i = 0; i < n; i++) {
        if (used >= BUDGET) { truncated = true; break; }
        const k = keys[i];
        let child;
        try { child = v[k]; } catch (_) { out[k] = '[getter 抛错]'; used += 12; continue; }
        out[k] = ser(child, depth + 1);
      }
      if (keys.length > n) out.__more = keys.length - n;
      return out;
    }
    const values = {};
    for (let i = 0; i < list.length; i++) {
      if (used >= BUDGET) { truncated = true; break; }
      const path = String(list[i] == null ? '' : list[i]);
      if (!path) { values[''] = '[空路径]'; continue; }
      const segs = path.split('.');
      let cur = window;
      let err = '';
      for (let j = 0; j < segs.length; j++) {
        try {
          if (cur == null) throw new Error('中间值为空');
          cur = cur[segs[j]];
        } catch (e) { err = '读取失败：' + String((e && e.message) || e); break; }
      }
      values[path] = err ? { __err: err } : ser(cur, 0);
    }
    if (truncated) values.__truncated = true;
    return { ok: true, origin: typeof location !== 'undefined' ? String(location.origin || '') : '', values: values };
  } catch (e) {
    return { __err: '读取页面全局失败：' + String((e && e.message) || e) };
  }
}

/* ── YouTube 字幕 / 播放源 ────────────────────────────────────────────────────
 * 为什么必须在页面里发这个请求：
 *   chrome-extension:// 这个 origin 发 POST /youtubei/v1/player 会被 YouTube 返回 403
 *   （1103 字节的 "Sorry…" 页）。实测与 cookie、UA、请求头都无关，只跟 origin 有关；
 *   注入函数发出的是页面 origin（https://www.youtube.com），所以 200。
 *   反过来，拿到的签名 baseUrl 在扩展侧 fetch 是通的（200），所以正文可以回扩展里取。
 *
 * 客户端矩阵（有序，2026-12-12 真机实测 / 登录态 Chrome 158 / kHInWxjK2Pc）：
 *   visionos(VISIONOS 1.02)          → OK，27 条 formats / 5 条 audio（itag 139/140/249/250/251），
 *                                      itag139 整段 206 = 3,738,073 B（= contentLength）
 *   tv_samsung(TVHTML5 5.20260707)   → UNPLAYABLE「The page needs to be reloaded.」/ 0 条
 *                                      （参数已按源码抄准；该 client 另有 cookie / PO token 要求，不绕过）
 *   ANDROID(20.10.38)                → OK + 26 条，但直链一律 403（c=ANDROID，2026-08-17 起被限）
 *   IOS(20.10.38)                    → OK + 16 条 / 2 条 audio（itag 139/140）
 * 参数一律照抄 yt-dlp 源码，不凭记忆：`_video.py:144`（_DEFAULT_CLIENTS = ('tv_samsung', 'visionos')）、
 *   `_base.py:313-329`（visionos）、`_base.py:384-397`（tv_samsung）。
 * ANDROID / IOS 仍留 20.10.38：源码版本 21.26.364 / 21.26.4 在本机实测返回 **0 条 formats**（SABR-only，无 url），
 *   照抄反而把最后一档兜底削掉 —— 「顺序与字段都对得上源码」不等于「源码版本必然更强」，以实测为准。
 * 顺序把 visionos 放首位：它唯一能整段读（见下），tv_samsung 排在它后面做互备。
 * 两个额外硬条件（缺一个就只剩 ANDROID 能拿到格式）：
 *   · **visitorData 必须带**：不带时除 ANDROID 外一律 LOGIN_REQUIRED「Sign in to confirm you're not a bot」；
 *   · **credentials:'omit'** 足够（实测 omit 与 include 结果一致），所以不把 cookie 带进任何请求。
 * 这两个函数同样受「完全自包含」约束，不许引用外层变量（矩阵因此各写一份，口径必须一致）。
 * std: STD-004 | RFC 2119/8174 | 每个客户端都要留下可归因结论（playability + 轨道数），失败才换下一个
 * std: STD-005 | OWASP ASVS 4.0.3 V5 | 只交白名单内的直链，凭据不随请求外发
 */
async function youtubePlayer(videoId, clientName, clientVersion) {
  try {
    // 同一份 player JSON 的字段映射（页面 / innertube 两条来源共用，避免两处口径分叉）
    function mapTracks(caps) {
      const list = (caps && caps.captionTracks) || [];
      return list
        .map((t, i) => ({
          index: i,
          lang: t.languageCode || '',
          kind: t.kind || '',
          name: (t.name && (t.name.simpleText || (t.name.runs || []).map((r) => r.text).join(''))) || '',
          // &fmt=srv3 会让响应用不了，去掉（同 youtube-transcript-api 的做法）
          baseUrl: String(t.baseUrl || '').replace(/&fmt=srv3/, ''),
        }))
        .filter((t) => t.lang && t.baseUrl);
    }
    // 原语言默认轨下标藏在 audioTracks 里（顶层只有 defaultAudioTrackIndex）。
    // ANDROID 客户端把机翻轨排在 captionTracks 前面，不拿这个下标就会默认选到机翻。
    function defaultTrackIndex(caps) {
      const audioTracks = (caps && caps.audioTracks) || [];
      const dai = Number(caps && caps.defaultAudioTrackIndex);
      const defAudio = Number.isFinite(dai) && audioTracks[dai] ? audioTracks[dai] : audioTracks[0];
      const raw = defAudio ? Number(defAudio.defaultCaptionTrackIndex) : NaN;
      return Number.isFinite(raw) ? raw : null;
    }
    function mapChapters(list) {
      return Array.isArray(list)
        ? list.map((c) => ({ start_time_ms: c && c.start_time_ms, title: c && c.title }))
        : [];
    }

    /* ── 页面数据优先 ────────────────────────────────────────────────────────
     * 页面自己的 ytInitialPlayerResponse 是「浏览器已通过 PO token 校验」的那一份：
     * 出口 IP 被 YouTube 判 bot 时，裸调 innertube 会 LOGIN_REQUIRED，而页面这份仍然 OK。
     * 必须自证身份：videoDetails.videoId 严格等于请求 id，否则视为不可用（避免拿别的视频）。
     * （宿主用 world:'MAIN' 注入本函数，否则隔离世界读不到页面全局）
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 身份不成立不采用（fail-closed）
     * std: STD-004 | RFC 2119/8174 | 两种来源都要能归因（source 字段写明）
     */
    const page = (typeof window !== 'undefined' && window && window.ytInitialPlayerResponse) || null;
    const pvd = page && page.videoDetails;
    if (page && pvd && String(pvd.videoId || '') === String(videoId)) {
      const pps = page.playabilityStatus || {};
      const pmf = (page.microformat && page.microformat.playerMicroformatRenderer) || {};
      const pcaps = (page.captions && page.captions.playerCaptionsTracklistRenderer) || {};
      // 章节：页面里可能没有 chapters；pvd / microformat 有什么用什么，都没有给 []
      let chapterSrc = page.chapters;
      if (!Array.isArray(chapterSrc) && Array.isArray(pvd.chapters)) chapterSrc = pvd.chapters;
      if (!Array.isArray(chapterSrc) && Array.isArray(pmf.chapters)) chapterSrc = pmf.chapters;
      return {
        ok: true,
        source: 'page',
        playability: pps.status || '',
        reason: pps.reason || '',
        videoId: String(pvd.videoId || ''),
        title: pvd.title || '',
        channel: pvd.author || '',
        channelId: pvd.channelId || '',
        lengthSeconds: Number(pvd.lengthSeconds || 0),
        description: pvd.shortDescription || '',
        uploadDate: pmf.publishDate || pmf.uploadDate || '',
        chaptersRaw: mapChapters(chapterSrc),
        defaultCaptionTrackIndex: defaultTrackIndex(pcaps),
        tracks: mapTracks(pcaps),
      };
    }

    const html = document.documentElement ? document.documentElement.innerHTML : '';
    let key = '';
    try {
      if (typeof ytcfg !== 'undefined' && ytcfg && typeof ytcfg.get === 'function') key = ytcfg.get('INNERTUBE_API_KEY') || '';
    } catch (_) {}
    if (!key) key = (html.match(/"INNERTUBE_API_KEY":"([A-Za-z0-9_-]+)"/) || [])[1] || '';
    if (!key) return { __err: '这个标签页里没有 INNERTUBE_API_KEY（需要在 youtube.com 页面上执行）' };

    /* visitorData：不带它时除 ANDROID 外一律 LOGIN_REQUIRED（见函数上方注释）*/
    let visitorData = '';
    try {
      const c0 = (typeof ytcfg !== 'undefined' && ytcfg && typeof ytcfg.get === 'function') ? ytcfg.get('INNERTUBE_CONTEXT') : null;
      visitorData = String((c0 && c0.client && c0.client.visitorData) || '');
    } catch (_) {}
    if (!visitorData) visitorData = (html.match(/"visitorData":"([^"]{8,})"/) || [])[1] || '';

    // 显式传 clientName 时只试那一个（向后兼容旧调用方与单测）；不传就走矩阵
    /* 字段严格照抄 yt-dlp（路径:行号见函数上方注释）；ANDROID / IOS 用实测可用版本，理由见上 */
    const CLIENTS = [
      { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15' },
      { clientName: 'TVHTML5', clientVersion: '5.20260707', deviceMake: 'Samsung', deviceModel: 'UKS9800', osName: 'Tizen', osVersion: '2.4.0', userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1' },
      { clientName: 'ANDROID', clientVersion: '20.10.38' },
      { clientName: 'IOS', clientVersion: '20.10.38', deviceModel: 'iPhone16,2' },
    ];
    // 客户端上下文里要原样透传的字段（缺 deviceModel 会 400；TV/visionOS 还认 deviceMake / osName / osVersion / userAgent）
    const CLIENT_FIELDS = ['deviceMake', 'deviceModel', 'osName', 'osVersion', 'userAgent'];
    function oneClient(name, ver) {
      const hit = CLIENTS.filter((c) => c.clientName === String(name))[0] || null;
      const spec = { clientName: String(name), clientVersion: String(ver || (hit ? hit.clientVersion : '20.10.38')) };
      if (hit) {
        for (let k = 0; k < CLIENT_FIELDS.length; k++) {
          if (hit[CLIENT_FIELDS[k]]) spec[CLIENT_FIELDS[k]] = hit[CLIENT_FIELDS[k]];
        }
        if (hit.thirdParty) spec.thirdParty = hit.thirdParty;
      }
      return spec;
    }
    const plan = clientName ? [oneClient(clientName, clientVersion)] : CLIENTS;

    // 兜底优先级：能播 > 要登录 > 其它（归因用；不影响「第一个可用就采用」的主路径）
    function clientRank(play) {
      const p = String(play || '');
      if (p === 'OK') return 2;
      if (p === 'LOGIN_REQUIRED') return 1;
      return 0;
    }
    const tried = [];
    let best = null;
    let httpErr = '';
    for (let i = 0; i < plan.length; i++) {
      const spec = plan[i];
      const client = { clientName: String(spec.clientName), clientVersion: String(spec.clientVersion) };
      // IOS / VISIONOS 缺 deviceModel 会 400；TV / visionOS 还认 deviceMake / osName / osVersion / userAgent
      for (let k = 0; k < CLIENT_FIELDS.length; k++) {
        if (spec[CLIENT_FIELDS[k]]) client[CLIENT_FIELDS[k]] = String(spec[CLIENT_FIELDS[k]]);
      }
      if (visitorData) client.visitorData = visitorData;
      const context = { client: client };
      if (spec.thirdParty) context.thirdParty = spec.thirdParty;

      let res = null;
      try {
        res = await fetch('https://www.youtube.com/youtubei/v1/player?key=' + encodeURIComponent(key), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ context: context, videoId: String(videoId) }),
          credentials: 'omit',
        });
      } catch (e) {
        httpErr = 'player 请求没有发出去：' + String((e && e.message) || e);
        continue;
      }
      if (!res.ok) {
        httpErr = 'player 接口返回 HTTP ' + res.status + '（说明 YouTube 改了接口或拦了这个 origin）';
        continue;
      }
      const j = await res.json();
      const ps = j.playabilityStatus || {};
      const vd = j.videoDetails || {};
      const mf = (j.microformat && j.microformat.playerMicroformatRenderer) || {};
      const caps = (j.captions && j.captions.playerCaptionsTracklistRenderer) || {};
      const play = String(ps.status || '');
      const tracks = mapTracks(caps);
      tried.push({ client: spec.clientName, clientVersion: spec.clientVersion, playability: play, tracks: tracks.length, visitorData: visitorData ? 'yes' : 'none' });

      const out = {
        ok: true,
        source: 'innertube',
        client: spec.clientName,
        clientVersion: spec.clientVersion,
        playability: play,
        reason: ps.reason || '',
        videoId: String(videoId),
        title: vd.title || '',
        channel: vd.author || '',
        channelId: vd.channelId || '',
        lengthSeconds: Number(vd.lengthSeconds || 0),
        description: vd.shortDescription || '',
        uploadDate: mf.publishDate || mf.uploadDate || '',
        chaptersRaw: mapChapters(j.chapters),
        defaultCaptionTrackIndex: defaultTrackIndex(caps),
        tracks: tracks,
        tried: tried.slice(),
      };
      // 采用条件：能播 + 有字幕轨；否则留「能播但没轨」这份兜底（宿主据此下「没字幕」结论，而不是说全失败）
      if (play === 'OK' && tracks.length) return out;
      // 兜底优先级同上：OK > LOGIN_REQUIRED > 其它，避免 tv_samsung 的 ERROR 盖掉「要登录」
      if (!best || clientRank(play) > clientRank(best.playability)) best = out;
    }
    if (best) {
      // 兜底返回时 tried 补齐到最后一次尝试（排障时要能看到「矩阵全走完了」）
      best.tried = tried.slice();
      return best;
    }
    return { __err: httpErr || '所有播放器客户端都没有返回播放信息' };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

/**
 * 取媒体直链 / 频道 id / 章节（供宿主交给用户自己的后端 ASR/OCR）。
 * 只搬运，不挑选、不判白名单（挑选与白名单在 lib/video.js#pickMedia / isAllowedMediaUrl）：
 * 注入层做判定会让错误无法离线单测，也会让「和抖音/B 站同一套规则」分叉。
 * 完全自包含：executeScript 只序列化函数源码，不能引用 PAGE/VIDEO 或任何外层变量。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 自包含、不 throw（统一 {__err}）、返回值可 JSON 序列化；宿主显式传 world:'MAIN'
 * std: STD-006 | OWASP Top 10 2021 A03/A08 | player JSON 只 JSON.parse，不拼 HTML、不 eval；页面字段只当数据
 */
async function youtubeMedia(videoId, clientName, clientVersion, opts) {
  try {
    // skipPage：宿主在「页面那份没有需要的轨道」时要一次纯 innertube（见宿主 captureYouTubeMedia）
    const skipPage = !!(opts && opts.skipPage);
    // 只映射 6 个字段；缺 itag 时写 0（不用 `Number(x) || 0` 掩盖 NaN）
    function mapOne(f) {
      return {
        itag: Number.isFinite(Number(f && f.itag)) ? Number(f.itag) : 0,
        mimeType: String((f && f.mimeType) || ''),
        url: String((f && f.url) || ''),
        width: Number.isFinite(Number(f && f.width)) ? Number(f.width) : 0,
        height: Number.isFinite(Number(f && f.height)) ? Number(f.height) : 0,
        bitrate: Number.isFinite(Number(f && f.bitrate)) ? Number(f.bitrate) : 0,
      };
    }
    /* adaptiveFormats（分轨）与 formats（progressive / 混流 itag 18）**一起收**：
     * SABR 型页面的 adaptiveFormats 30 条 url 全空、也没有 signatureCipher，
     * 而 formats[0]（itag 18，muxed，带 mp4a 音轨）仍然带可用 url —— 只认 adaptive 会全空。
     * std: STD-004 | RFC 2119/8174 | 字段口径与 innertube 分支完全一致（宿主只做归一，不猜） */
    function mapFormats(sd) {
      const out = [];
      const push = (list) => {
        const arr = Array.isArray(list) ? list : [];
        for (let i = 0; i < arr.length; i++) out.push(mapOne(arr[i]));
      };
      push(sd && sd.adaptiveFormats);
      push(sd && sd.formats);
      return out;
    }
    function mapChapters(list) {
      return Array.isArray(list)
        ? list.map((c) => ({ start_time_ms: c && c.start_time_ms, title: c && c.title }))
        : [];
    }

    /* ── 页面数据优先（同 youtubePlayer）────────────────────────────────────
     * ytInitialPlayerResponse.streamingData 是浏览器已通过 PO token 校验的那一份；
     * 出口被判 bot 时裸调 innertube 拿不到 formats，页面这份仍然有。
     * 身份自证：videoDetails.videoId 严格等于请求 id，否则不采用（回退 innertube）。
     * skipPage：调用方明确要「纯 innertube」（页面这份没有需要的轨道时用），此时不读页面数据。
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 身份不成立不交付（fail-closed）
     */
    const page = (!skipPage && typeof window !== 'undefined' && window && window.ytInitialPlayerResponse) || null;
    const pvd = page && page.videoDetails;
    if (page && pvd && String(pvd.videoId || '') === String(videoId)) {
      const pps = page.playabilityStatus || {};
      const psd = page.streamingData || {};
      // 只交付带 url 的条目（空 url 对宿主毫无用处，还会让 pickMedia 判 no-media 时说不清原因）
      const pageFormats = mapFormats(psd).filter((f) => f.url);
      /* 采用条件：归一后**至少一条 url 非空**。
       * SABR 型页面里 adaptiveFormats 的 url 全空（也没有 signatureCipher），若照旧直接返回，
       * 宿主 mapFormats → pickMedia 会判 no-audio，并因为「页面优先」彻底放弃 innertube。
       * 一条可用直链都没有 = 这份页面数据不成立 → 落到下面的 innertube 分支（source:'innertube'）。
       * std: STD-004 | RFC 2119/8174 | 「没取到直链」不得冒充「没有媒体流」：不采用、改走另一条来源
       */
      if (pageFormats.length) {
        return {
          ok: true,
          source: 'page',
          videoId: String(pvd.videoId || ''),
          playability: pps.status || '',
          reason: pps.reason || '',
          lengthSeconds: Number(pvd.lengthSeconds || 0),
          channelId: pvd.channelId || '',
          chaptersRaw: mapChapters(page.chapters),
          expiresInSeconds: String(psd.expiresInSeconds || ''),
          formats: pageFormats,
        };
      }
    }

    const html = document.documentElement ? document.documentElement.innerHTML : '';
    let key = '';
    try {
      if (typeof ytcfg !== 'undefined' && ytcfg && typeof ytcfg.get === 'function') key = ytcfg.get('INNERTUBE_API_KEY') || '';
    } catch (_) {}
    if (!key) key = (html.match(/"INNERTUBE_API_KEY":"([A-Za-z0-9_-]+)"/) || [])[1] || '';
    if (!key) return { __err: '这个标签页里没有 INNERTUBE_API_KEY（需要在 youtube.com 页面上执行）' };

    /* visitorData：不带它时除 ANDROID 外一律 LOGIN_REQUIRED（见 youtubePlayer 上方注释）
     * std: STD-004 | RFC 2119/8174 | 「需要身份」要能被识别成客户端问题，而不是假装「这个视频没音频」 */
    let visitorData = '';
    try {
      const c0 = (typeof ytcfg !== 'undefined' && ytcfg && typeof ytcfg.get === 'function') ? ytcfg.get('INNERTUBE_CONTEXT') : null;
      visitorData = String((c0 && c0.client && c0.client.visitorData) || '');
    } catch (_) {}
    if (!visitorData) visitorData = (html.match(/"visitorData":"([^"]{8,})"/) || [])[1] || '';

    /* 客户端矩阵（有序）：visionos → tv_samsung → ANDROID → IOS。
     * 第一个「playability OK 且至少 1 条 audio/* 带 url」的直接采用，source 归因到具体客户端。
     * 2026-12-12 真机实测：只有 visionos 的直链能整段读（itag139：bytes=0-3985000 → 206 / 3,738,073 B），
     * ANDROID 直链 403，tv_samsung（参数已抄准 5.20260707）仍是 UNPLAYABLE / 0 条，IOS 可用性不稳定
     * —— 顺序与结论都要能对上（证据见函数上方注释与 lite/youtube-client-source-matrix/test.log）。
     * 显式传 clientName 时只试那一个（向后兼容旧调用方与单测）。
     * std: STD-004 | RFC 2119/8174 | 每个客户端都留可归因结论（playability + 音频条数），失败才换下一个
     */
    const CLIENTS = [
      { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15' },
      { clientName: 'TVHTML5', clientVersion: '5.20260707', deviceMake: 'Samsung', deviceModel: 'UKS9800', osName: 'Tizen', osVersion: '2.4.0', userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1' },
      { clientName: 'ANDROID', clientVersion: '20.10.38' },
      { clientName: 'IOS', clientVersion: '20.10.38', deviceModel: 'iPhone16,2' },
    ];
    // 客户端上下文里要原样透传的字段（缺 deviceModel 会 400）
    const CLIENT_FIELDS = ['deviceMake', 'deviceModel', 'osName', 'osVersion', 'userAgent'];
    function oneClient(name, ver) {
      const hit = CLIENTS.filter((c) => c.clientName === String(name))[0] || null;
      const spec = { clientName: String(name), clientVersion: String(ver || (hit ? hit.clientVersion : '20.10.38')) };
      if (hit) {
        for (let k = 0; k < CLIENT_FIELDS.length; k++) {
          if (hit[CLIENT_FIELDS[k]]) spec[CLIENT_FIELDS[k]] = hit[CLIENT_FIELDS[k]];
        }
        if (hit.thirdParty) spec.thirdParty = hit.thirdParty;
      }
      return spec;
    }
    const plan = clientName ? [oneClient(clientName, clientVersion)] : CLIENTS;

    // 兜底优先级：能播 > 要登录 > 其它（归因用；不影响「第一个可用就采用」的主路径）
    function clientRank(play) {
      const p = String(play || '');
      if (p === 'OK') return 2;
      if (p === 'LOGIN_REQUIRED') return 1;
      return 0;
    }
    const tried = [];
    let best = null;
    let httpErr = '';
    for (let i = 0; i < plan.length; i++) {
      const spec = plan[i];
      const client = { clientName: String(spec.clientName), clientVersion: String(spec.clientVersion) };
      for (let k = 0; k < CLIENT_FIELDS.length; k++) {
        if (spec[CLIENT_FIELDS[k]]) client[CLIENT_FIELDS[k]] = String(spec[CLIENT_FIELDS[k]]);
      }
      if (visitorData) client.visitorData = visitorData;
      const context = { client: client };
      if (spec.thirdParty) context.thirdParty = spec.thirdParty;

      let res = null;
      try {
        res = await fetch('https://www.youtube.com/youtubei/v1/player?key=' + encodeURIComponent(key), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ context: context, videoId: String(videoId) }),
          credentials: 'omit',
        });
      } catch (e) {
        httpErr = 'player 请求没有发出去：' + String((e && e.message) || e);
        continue;
      }
      if (!res.ok) {
        httpErr = 'player 接口返回 HTTP ' + res.status + '（说明 YouTube 改了接口或拦了这个 origin）';
        continue;
      }
      const j = await res.json();
      const ps = j.playabilityStatus || {};
      const vd = j.videoDetails || {};
      const sd = j.streamingData || {};
      const play = String(ps.status || '');
      const formats = mapFormats(sd).filter((f) => f.url);
      const audioCount = formats.filter((f) => /^audio\//i.test(String(f.mimeType || ''))).length;
      tried.push({ client: spec.clientName, clientVersion: spec.clientVersion, playability: play, audio: audioCount, visitorData: visitorData ? 'yes' : 'none' });

      const out = {
        ok: true,
        source: 'innertube:' + spec.clientName,
        client: spec.clientName,
        clientVersion: spec.clientVersion,
        // 身份用响应自证（不是入参回显）：宿主用 VIDEO.identityOk 比对
        videoId: String(vd.videoId || ''),
        playability: play,
        reason: ps.reason || '',
        lengthSeconds: Number(vd.lengthSeconds || 0),
        channelId: vd.channelId || '',
        chaptersRaw: mapChapters(j.chapters),
        expiresInSeconds: String(sd.expiresInSeconds || ''),
        formats: formats,
        tried: tried.slice(),
      };
      // 采用条件：能播 + 至少一条纯音频直链（ASR 要的就是这一条）
      if (play === 'OK' && audioCount > 0) return out;
      // 兜底优先级：OK > LOGIN_REQUIRED > 其它（ERROR/UNPLAYABLE）。
      // 全矩阵都拿不到音频时，宿主需要知道该归因成「要登录」还是「不可播放」——
      // 不能让 tv_samsung 的 ERROR 盖掉后面几个客户端的 LOGIN_REQUIRED（2026-12-12 实测就是这个组合）。
      if (!best || clientRank(play) > clientRank(best.playability)) best = out;
    }
    if (best) {
      // 兜底返回时 tried 补齐到最后一次尝试（排障时要能看到「矩阵全走完了」）
      best.tried = tried.slice();
      return best;
    }
    return { __err: httpErr || '所有播放器客户端都没有返回播放信息' };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

async function youtubeCaptionText(baseUrl) {
  try {
    const res = await fetch(String(baseUrl), { credentials: 'omit' });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

/* ── 抖音作品 / 评论 ──────────────────────────────────────────────────────────
 * 为什么深搜必须内联：executeScript 只序列化函数自身源码，DOUYIN.findAweme 在页面里不存在。
 * 为什么不 throw：注入函数抛异常会被 chrome.scripting 吞掉、只留空结果；统一 return { __err }，
 *   由 lib/host-chrome.js#unwrapInjection 还原成真实错误（同 youtubePlayer 的契约）。
 * 为什么评论只做单趟同步：滚动次数 / 时间 / 条数预算放在宿主（captureDouyin），一个地方可调；
 *   一次注入跑 8 秒会让 executeScript 长时间挂起，页面导航时还会撞 "Frame removed"。
 * std: STD-001 | Chrome MV3 scripting.executeScript | func 自包含、不引用外层变量、返回值 JSON 可序列化；
 *   页面 world 的全局（window._ROUTER_DATA 等）在隔离世界读不到 → 宿主用 world:'MAIN' 注入作品数据
 * std: STD-006 | OWASP Top 10 2021 A03 注入 | 页面文本只当字符串读，不写 innerHTML、不 eval
 * std: STD-013 | 项目既有约定（HANDOFF §4.1/§4.2）| 注入函数完全自包含、失败一律 return { __err } 不 throw
 */
function douyinInfo(awemeId) {
  try {
    if (typeof document === 'undefined' && typeof window === 'undefined') {
      return { __err: '不在抖音页面里（没有 document / window），读不到作品数据。' };
    }
    const debug = { containers: [], selectors: [], keys: [], imageDropped: 0, coverDropped: 0 };
    // 页面自证身份：canonical > og:url > pathname（与宿主 judgeDouyinIdentity 的优先级一致）。
    // 完全自包含：不引用 DOUYIN / PAGE 等外层标识符（executeScript 只序列化函数自身）。
    // std: STD-001 | Chrome MV3 scripting.executeScript | 注入函数自包含、不引用外层变量、不 throw
    function idFrom(u) {
      try {
        const base = (typeof location !== 'undefined' && location.href) || undefined;
        const x = new URL(String(u), base);
        const segs = String(x.pathname || '').split('/').filter(Boolean);
        for (let i = 0; i < segs.length; i++) if (/^\d{19,20}$/.test(segs[i])) return segs[i];
        const q = x.searchParams.get('modal_id') || x.searchParams.get('aweme_id') || x.searchParams.get('item_id');
        return q && /^\d{19,20}$/.test(q) ? q : '';
      } catch (_) { return ''; }
    }
    function readIdentity() {
      const pickEl = (s) => { try { return document.querySelector(s); } catch (_) { return null; } };
      const c = pickEl('link[rel="canonical"]');
      const cId = c ? idFrom(c.getAttribute('href') || c.href || '') : '';
      if (cId) return { awemeId: cId, source: 'canonical' };
      const og = pickEl('meta[property="og:url"]');
      const ogId = og ? idFrom(og.getAttribute('content') || '') : '';
      if (ogId) return { awemeId: ogId, source: 'og:url' };
      let p = '';
      try { p = (typeof location !== 'undefined' && location.pathname) || ''; } catch (_) {}
      const m = /^\/(?:video|note)\/(\d{19,20})\/?$/.exec(p);
      if (m) return { awemeId: m[1], source: 'pathname' };
      return { awemeId: '', source: '' };
    }
    const pageIdentity = readIdentity();
    const DESC = ['desc', 'description', 'caption', 'preview_title'];
    const IDK = ['aweme_id', 'awemeId', 'item_id', 'itemId'];
    const seen = new Set(); // 防环：SSR 数据里可能出现自引用
    let visited = 0;

    function has(o, keys) {
      if (!o || typeof o !== 'object') return false;
      for (let i = 0; i < keys.length; i++) {
        const v = o[keys[i]];
        if (v !== undefined && v !== null && v !== '') return true;
      }
      return false;
    }
    function pick(o, keys) {
      if (!o || typeof o !== 'object') return undefined;
      for (let i = 0; i < keys.length; i++) {
        const v = o[keys[i]];
        if (v !== undefined && v !== null && v !== '') return v;
      }
      return undefined;
    }

    /* ── 图片白名单（AC2）───────────────────────────────────────────────────
     * 与 lib/douyin.js#isAllowedImageUrl 同规则，这里**内联一份**：
     * executeScript 只序列化函数自身源码，引用外层常量在页面里根本不存在（A9 / I1）。
     * std: STD-001 | Chrome MV3 scripting.executeScript | 注入函数完全自包含，不引用 DOUYIN / PAGE 等外层标识符
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 主机名点分段后缀整体匹配，禁止 indexOf 子串判断
     */
    function allowedImage(u) {
      try {
        const s = String(u == null ? '' : u).trim();
        if (!/^https?:\/\//i.test(s)) return false;
        let h = '';
        try { h = String(new URL(s).hostname || '').toLowerCase(); } catch (_) { return false; }
        if (!h) return false;
        if (h === 'douyinpic.com' || /\.douyinpic\.com$/.test(h)) return true;
        if (h === 'byteimg.com' || /\.byteimg\.com$/.test(h)) return true;
        if (h === 'douyin.com' || /\.douyin\.com$/.test(h)) return true;
        return /(^|\.)bytecdn\.(cn|com|net)$/.test(h);
      } catch (_) { return false; }
    }

    /** SSR 图片对象/字符串 → URL 候选（与 lib/douyin.js#pushUrls 同口径，内联一份） */
    function pushImageUrls(out, v) {
      if (!v) return;
      if (typeof v === 'string') {
        const s = v.trim();
        if (s) out.push(s);
        return;
      }
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) pushImageUrls(out, v[i]);
        return;
      }
      if (typeof v === 'object') {
        pushImageUrls(out, v.url_list);
        pushImageUrls(out, v.urlList);
        pushImageUrls(out, v.urls);
        pushImageUrls(out, v.url);
        pushImageUrls(out, v.display_image);
        pushImageUrls(out, v.origin_url);
        pushImageUrls(out, v.download_url);
      }
    }

    /** 候选里第一个白名单 URL；一个都没有 → ''（不编造） */
    function firstAllowedUrl(v) {
      const urls = [];
      try { pushImageUrls(urls, v); } catch (_) {}
      for (let i = 0; i < urls.length; i++) if (allowedImage(urls[i])) return urls[i];
      return '';
    }
    // 限深 12 / 限节点 20000：页面数据是不可信输入，不能让它把侧栏拖死。
    // 身份优先：页面里常有"关联/推荐位"的 aweme 节点，纯 DFS 首命中会读到别人的作品（F-2）。
    // 所以先收第一个命中当兜底，继续找 id 恰好等于请求 id 的那个；找到就立刻停。
    const targetId = String(awemeId || '').trim();
    let anyHit = null;
    let anyFrom = '';
    let exactHit = null;
    function find(node, depth) {
      if (exactHit || !node || typeof node !== 'object') return;
      if (depth > 12 || visited > 20000 || seen.has(node)) return;
      seen.add(node);
      visited++;
      if (!Array.isArray(node) && has(node, DESC) && has(node, IDK)) {
        if (!anyHit) anyHit = node;
        if (targetId && String(pick(node, IDK) || '') === targetId) { exactHit = node; return; }
      }
      const children = Array.isArray(node) ? node : Object.keys(node).map((k) => node[k]);
      for (let i = 0; i < children.length; i++) find(children[i], depth + 1);
    }
    function parseMaybeJson(text) {
      const s = String(text == null ? '' : text).trim();
      if (!s) return null;
      try { return JSON.parse(s); } catch (_) {}
      // #RENDER_DATA 的内容可能是 encodeURIComponent 过的 JSON，两种都试
      try { return JSON.parse(decodeURIComponent(s)); } catch (_) {}
      return null;
    }
    function attempt(name, val) {
      if (val === undefined || val === null || val === '') return null;
      debug.containers.push(name);
      const data = typeof val === 'string' ? parseMaybeJson(val) : val;
      if (!data || typeof data !== 'object') return null;
      if (!Array.isArray(data)) {
        try { debug.keys = Object.keys(data).slice(0, 20); } catch (_) {}
      }
      find(data, 0);
      if (anyHit && !anyFrom) anyFrom = name.split(':')[0];
      return exactHit || null;
    }
    function trimRaw(node) {
      const author = pick(node, ['author', 'author_info', 'authorInfo']) || {};
      const st = pick(node, ['statistics', 'stats', 'stat']) || {};
      const music = pick(node, ['music', 'music_info']) || {};
      // 图片：递归抽 URL → 白名单过滤 → 按完整 URL 去重保序；丢弃数量写 debug（AC2.3 不静默吞掉）
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面 SSR 是不可信输入：URL 过白名单，外域/非法 scheme 丢弃并计数
      const rawImgs = [];
      try {
        pushImageUrls(rawImgs, pick(node, ['images', 'image_list', 'image_infos', 'image_urls']));
        const post = pick(node, ['image_post_info', 'imagePostInfo']);
        if (post) pushImageUrls(rawImgs, pick(post, ['images', 'image_list']));
      } catch (_) {}
      const seenImg = new Set();
      const imageList = [];
      for (let i = 0; i < rawImgs.length; i++) {
        const u = rawImgs[i];
        if (!allowedImage(u)) { debug.imageDropped++; continue; }
        if (seenImg.has(u)) continue;
        seenImg.add(u);
        imageList.push(u);
      }
      // 封面优先级：origin_cover > cover > video.origin_cover > video.cover > video.dynamic_cover > video_cover
      // （A4；封面与图文原图语义不同，永不回退到 images[0]）
      const videoNode = pick(node, ['video', 'video_info', 'videoInfo']);
      const vn = videoNode && typeof videoNode === 'object' ? videoNode : {};
      const coverCandidates = [
        pick(node, ['origin_cover', 'originCover']),
        pick(node, ['cover']),
        pick(vn, ['origin_cover', 'originCover']),
        pick(vn, ['cover']),
        pick(vn, ['dynamic_cover', 'dynamicCover']),
        pick(node, ['video_cover', 'videoCover']),
      ];
      let cover = '';
      let coverDropped = 0;
      for (let i = 0; i < coverCandidates.length; i++) {
        const c = coverCandidates[i];
        if (!c) continue;
        const urls = [];
        try { pushImageUrls(urls, c); } catch (_) {}
        for (let j = 0; j < urls.length; j++) {
          if (allowedImage(urls[j])) { if (!cover) cover = urls[j]; }
          else coverDropped++;
        }
        if (cover) break;
      }
      debug.coverDropped += coverDropped;
      return {
        aweme_id: String(pick(node, IDK) || ''),
        desc: String(pick(node, DESC) || ''),
        author: {
          nickname: String((author && (author.nickname || author.nickName || author.name)) || ''),
          uid: String((author && (author.uid || author.sec_uid || author.short_id)) || ''),
        },
        statistics: {
          play_count: st.play_count,
          digg_count: st.digg_count,
          comment_count: st.comment_count,
          collect_count: st.collect_count,
          share_count: st.share_count,
        },
        images: imageList,
        cover: cover,
        create_time: pick(node, ['create_time', 'createTime']) || '',
        music: { title: String((music && (music.title || music.music_name)) || '') },
      };
    }

    // 三段式第一步：候选容器逐个尝试（顺序写死，命中即停）
    const order = [
      ['router', '_ROUTER_DATA'],
      ['render', '__RENDER_DATA__'],
      ['ssr', '_SSR_DATA'],
      ['initial', '__INITIAL_STATE__'],
    ];
    let hit = null;
    let from = '';
    if (typeof window !== 'undefined') {
      for (let i = 0; i < order.length; i++) {
        let val;
        try { val = window[order[i][1]]; } catch (_) { continue; }
        const got = attempt(order[i][0] + ':' + order[i][1], val);
        if (got) { hit = got; from = order[i][0]; break; }
      }
    }
    if (!hit) {
      let el = null;
      try { el = document.querySelector('#RENDER_DATA'); } catch (_) {}
      if (el) {
        const got = attempt('render:#RENDER_DATA', el.textContent || '');
        if (got) { hit = got; from = 'render'; }
      }
    }
    // 有"首命中"但没有 id 对得上的节点：仍交给宿主做身份校验（不一致会换页重读/报错）
    if (!hit && anyHit) { hit = anyHit; from = anyFrom || 'first'; }
    if (hit) return { ok: true, source: from, raw: trimRaw(hit), pageIdentity, debug };

    // 三段式第三步：DOM 兜底（页面没内嵌数据时读渲染后的文本）
    const sel = (s) => { try { return document.querySelector(s); } catch (_) { return null; } };
    const txt = (el) => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
    // DOM 兜底封面（AC6.1/6.2）：video[poster] → 首个 img[src]，都要过白名单；取不到给 ''（不编造）。
    // 全部 try/catch + 属性存在性判断：页面结构千变万化，注入函数绝不能 throw（I2）。
    // std: STD-001 | Chrome MV3 scripting.executeScript | 只读 DOM 属性，失败回落空值不抛错
    // std: STD-005 | OWASP ASVS 4.0.3 V5 | DOM 上的图片地址同样过白名单，外域丢弃并计入 coverDropped
    function domCover() {
      try {
        const v = sel('video');
        if (v) {
          let p = '';
          try { p = v.getAttribute ? String(v.getAttribute('poster') || '') : ''; } catch (_) {}
          if (!p) { try { p = String(v.poster || ''); } catch (_) {} }
          if (p) {
            if (allowedImage(p)) return p;
            debug.coverDropped++;
            return '';
          }
        }
      } catch (_) {}
      // AC3：video[poster] 之后、首个 img 之前插入 og:image 一级（每一级都过白名单）。
      // 外域 og:image 计入 coverDropped 并**继续下一级**（poster 级的「外域即空」语义保持不变，[20] r4 依赖它）。
      // std: STD-094 | RFC 3986（URI）| og:image 作为 URI 解析取 hostname 再过白名单，非 http(s) 丢弃
      try {
        const og = sel('meta[property="og:image"]');
        if (og) {
          let c = '';
          try { c = String(og.getAttribute ? (og.getAttribute('content') || '') : ''); } catch (_) {}
          if (c) {
            if (allowedImage(c)) return c;
            debug.coverDropped++;
          }
        }
      } catch (_) {}
      try {
        const imgs = document.querySelectorAll('img');
        for (let i = 0; imgs && i < imgs.length; i++) {
          let s = '';
          try { s = imgs[i] && imgs[i].getAttribute ? String(imgs[i].getAttribute('src') || '') : ''; } catch (_) {}
          if (!s) continue;
          if (allowedImage(s)) return s;
          debug.coverDropped++;
          return ''; // 只认首个带 src 的 img，避免把整页外域图都算成"丢弃"
        }
      } catch (_) {}
      return '';
    }

    /* ── 统计（AC2）：SSR 缺失时从页面 DOM 两级降级取数 ──────────────────────
     * 一级 [data-e2e] 命名（digg/like、comment、collect/favorite、share），二级 aria-label/title 关键词。
     * 规则与 lib/douyin.js#parseDomCount 一致（**内联一份**，executeScript 只序列化函数自身）。
     * 解析不到 → 键缺席（statistics 保持 {}）→ statsKnown=false；绝不写 0 冒充真实数据。
     * std: STD-001 | Chrome MV3 scripting.executeScript | 全部内联在本函数体内，不引用外层标识符、不 throw
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面文本整串数字匹配，非数字一律 null（不猜）
     */
    function parseCountText(v) {
      try {
        // verify F2：只去千分位逗号，**不**吞数字内部空白——否则 "12 34" 会被拼成 1234，凭空造出统计值。
        // 数字与单位之间允许 1 段空白（"1.2 万"），其余位置出现空白即解析失败（null）。
        // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面文本整串匹配：只允许「数字[空白]单位」
        const s = String(v == null ? '' : v).replace(/[,，]/g, '').trim();
        if (!s) return null;
        const m = /^(\d+(?:\.\d+)?)\s*(万|w|W|亿)?$/.exec(s);
        if (!m) return null;
        const n = Number(m[1]);
        if (!isFinite(n)) return null;
        const mul = m[2] === '亿' ? 1e8 : (m[2] ? 1e4 : 1);
        return Math.round(n * mul);
      } catch (_) { return null; }
    }
    function readStats() {
      const statistics = {};
      const found = { digg: false, comment: false, collect: false, share: false };
      // 统计节点命名白名单：只认「点赞/评论/收藏/分享」语义的动作节点。
      // 评论区节点（comment-like-count / comment-username-1）与卡片/推荐位**必须排除**：
      // 否则会把评论点赞数写成本作品点赞、把用户名当评论数（verify F1；AC2 要的是「本作品」的统计）。
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面 DOM 不可信：来源限域 + 命名白名单 + 整串数字
      const kindOfName = (name) => {
        const s = String(name || '').toLowerCase();
        if (!s) return '';
        // 先排除「别的区域」：评论项 / 回复 / 用户名 / 卡片 / 推荐 / 搜索 / 文案 / 时间
        if (/^(?:comment|reply|user|author|time|desc|text|card|feed|recommend|search)[-_]/.test(s)) return '';
        if (/username|avatar|nickname|content|reply|author|time|desc|card|recommend|feed|hover|suggest/.test(s)) return '';
        // 语义要按「词」命中（video-action-digg ✔ / community ✘），避免 like 命中 unlike、comment 命中 commentary
        const tokens = s.split(/[-_]+/);
        const has = (w) => tokens.indexOf(w) >= 0;
        if (has('digg') || has('like') || has('likes')) return 'digg';
        if (has('comment') || has('comments')) return 'comment';
        if (has('collect') || has('collection') || has('favorite')) return 'collect';
        if (has('share') || has('shares')) return 'share';
        return '';
      };
      const kindOfLabel = (label) => {
        if (!label) return '';
        if (/点赞|赞/.test(label)) return 'digg';
        if (/评论/.test(label)) return 'comment';
        if (/收藏/.test(label)) return 'collect';
        if (/分享/.test(label)) return 'share';
        return '';
      };
      const take = (kind, node) => {
        if (!kind || found[kind]) return;
        let t = '';
        try { t = String(node.textContent || ''); } catch (_) {}
        const n = parseCountText(t);
        if (n != null) { statistics[kind + '_count'] = n; found[kind] = true; }
      };
      // 一级：作品信息区 / 动作栏内的 data-e2e（容器优先，缩小到本作品区域）
      const scan = (root) => {
        let nodes = [];
        try { nodes = (root && typeof root.querySelectorAll === 'function' ? root.querySelectorAll('[data-e2e]') : []) || []; } catch (_) { return; }
        for (let i = 0; i < nodes.length; i++) {
          let name = '';
          try { name = nodes[i] && nodes[i].getAttribute ? String(nodes[i].getAttribute('data-e2e') || '') : ''; } catch (_) {}
          take(kindOfName(name), nodes[i]);
        }
      };
      const scopes = ['[data-e2e="video-info"]', '[data-e2e="video-detail"]', '[data-e2e="video-desc-container"]'];
      for (let i = 0; i < scopes.length; i++) {
        let box = null;
        try { box = document.querySelector(scopes[i]); } catch (_) {}
        if (box && typeof box.querySelectorAll === 'function') scan(box);
      }
      // 一级兜底：整页扫（命名白名单已排除评论/卡片/推荐位，故不会把别人的数字算进来）
      scan(document);
      // 二级：aria-label / title 关键词（verify 第 5 轮 F1：**必须**限定在作品信息区/动作栏内）
      // 为什么不能整页扫：页面其他位置（相关推荐卡片 / 作者也看了 / 侧栏）也带「点赞 1.2万」，
      // 一级没命中时整页兜底会把别人的数字写成本作品统计——那是凭空造数，与 STD-004「不得猜测统计」冲突。
      // 判定：节点自身或祖先命中作品信息/动作容器；取不到就「未取到」，绝不跨区域猜。
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 来源限域：作品区域外的数字一律不采信（宁可未取到，不写别人的数）
      // std: STD-004 | RFC 2119/8174 | 解析不到 MUST NOT 写 0，也 MUST NOT 用别处数字冒充
      const INFO_SEL = '[data-e2e="video-info"], [data-e2e="video-detail"], [data-e2e="video-desc-container"], [data-e2e="video-action"]';
      const inInfoRegion = (node) => {
        if (!node) return false;
        try {
          if (typeof node.closest === 'function' && node.closest(INFO_SEL)) return true;
        } catch (_) {}
        // 没有 closest（老环境 / 简化 DOM）：沿 parentElement 上溯比对区域容器标记
        let p = node;
        for (let d = 0; p && d < 30; d++) {
          let name = '';
          try { name = p.getAttribute ? String(p.getAttribute('data-e2e') || '') : ''; } catch (_) {}
          if (/^(?:video-info|video-detail|video-desc-container|video-action)$/.test(name)) return true;
          try { p = p.parentElement || null; } catch (_) { p = null; }
        }
        return false;
      };
      try {
        const nodes = document.querySelectorAll('[aria-label], [title]') || [];
        for (let i = 0; i < nodes.length; i++) {
          // 区域外（推荐卡片等）与评论区内的节点都不算本作品统计
          if (!inInfoRegion(nodes[i])) continue;
          let inComment = false;
          try {
            inComment = typeof nodes[i].closest === 'function'
              && !!nodes[i].closest('[data-e2e="comment-item"], [data-e2e="comment-item-v2"], [data-e2e="comment-reply-item"], [data-e2e="comment-item-reply"]');
          } catch (_) {}
          if (inComment) continue;
          let label = '';
          try {
            label = nodes[i] && nodes[i].getAttribute
              ? String(nodes[i].getAttribute('aria-label') || nodes[i].getAttribute('title') || '')
              : '';
          } catch (_) {}
          take(kindOfLabel(label), nodes[i]);
        }
      } catch (_) {}
      return { statistics: statistics, found: found };
    }
    const descEl = sel('[data-e2e="video-desc"]') || sel('[data-e2e="video-desc-text"]');
    const authorEl = sel('[data-e2e="video-author-name"]');
    const ogEl = sel('meta[property="og:title"]');
    const ogTitle = ogEl ? String(ogEl.getAttribute('content') || '').trim() : '';
    if (descEl) debug.selectors.push('[data-e2e="video-desc"]');
    if (authorEl) debug.selectors.push('[data-e2e="video-author-name"]');
    if (ogTitle) debug.selectors.push('meta[property="og:title"]');
    // og:title 只是站点标题（"抖音" / "某个推荐视频 - 抖音"），**不得**当作品文案（F-1）。
    // 只有真的读到作品文案元素才算 DOM 成功；否则先分清"登录墙 / 风控 / 改版"。
    const domDesc = txt(descEl);
    if (domDesc) {
      // AC1/AC2：作者走统一的 readAuthor（排除 /user/self 与导航词）；统计走 readStats（解析不到即空）
      const who = readAuthor();
      const st = readStats();
      debug.statsFound = st.found;
      return {
        ok: true,
        source: 'dom',
        raw: {
          // 不把请求 id 抄进结果自证身份：DOM 兜底没有页面给出的 id，
          // 身份由宿主用 pageIdentity（canonical / og:url / pathname）判定（F-1）
          aweme_id: '',
          desc: domDesc,
          author: { nickname: who.name, uid: who.uid },
          statistics: st.statistics,
          images: [],
          cover: domCover(),
          create_time: '',
          music: { title: '' },
        },
        pageIdentity,
        debug,
      };
    }

    // 三段式第三步的一半：没有 SSR、也没有 data-e2e 文案节点时，若页面身份已自证（与请求 id 一致），
    // 允许用**可见 DOM 真实文本**做富提取（title / 话题链接 / 作者链接）；统计不猜，读不到即空。
    // 为什么必须过身份门：document.title 可能被站点改写，也可能只是站点名；只有身份匹配才敢用（A2/A6）。
    // 为什么身份为空/不一致还要返回 ok:true：{__err} 会被 unwrapInjection throw 并丢弃 pageIdentity，
    // 宿主就分不清 unverified / mismatch；返回空 raw + pageIdentity 让 judgeDouyinIdentity 统一判定。
    // std: STD-001 | Chrome MV3 scripting.executeScript | 助手全部内联在本函数体内，不引用 DOUYIN/PAGE 等外层标识符
    // std: STD-004 | RFC 2119/8174 | 身份为空/不一致 MUST NOT 提取可见 DOM 内容；统计未知 MUST NOT 写 0
    // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面可控文本（title/话题/作者名）校验、压空白、截断后才使用
    // std: STD-006 | OWASP Top 10 2021 A03 | 只读 textContent，不 eval、不 innerHTML
    function stripSiteSuffix(t) {
      return String(t == null ? '' : t).replace(/\s+/g, ' ').trim()
        .replace(/\s*[-–—|｜]\s*抖音\s*$/, '').trim(); // 去尾部「 - 抖音」
    }
    function isSiteOnly(t) {
      const s = String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
      if (s.length < 3) return true;
      if (/记录美好生活/.test(s)) return true;
      if (/^(抖音|douyin|抖音短视频)$/i.test(s)) return true;
      return s.replace(/[\s\-–—|｜_]/g, '') === '抖音';
    }
    function readTopics() {
      const out = [];
      let list = null;
      const scopes = ['[data-e2e="video-info"]', '[data-e2e="video-detail"]', '[data-e2e="video-desc-container"]'];
      for (let i = 0; i < scopes.length && !list; i++) {
        let box = null;
        try { box = document.querySelector(scopes[i]); } catch (_) {}
        if (box && typeof box.querySelectorAll === 'function') {
          try { list = box.querySelectorAll('a[href*="/search/"]'); } catch (_) { list = null; }
          if (list && !list.length) list = null; // 容器在但没话题：继续找下一个容器，最后整页兜底
        }
      }
      if (!list) { try { list = document.querySelectorAll('a[href*="/search/"]'); } catch (_) { return out; } }
      for (let i = 0; list && i < list.length && out.length < 10; i++) {
        const a = list[i];
        // 只认文本以 # 开头的话题链接；按钮词（展开）、推荐位普通链接一律跳过
        const t = a ? String(a.textContent || '').replace(/\s+/g, ' ').trim() : '';
        if (!/^#/.test(t)) continue;
        const name = t.replace(/^#/, '').replace(/[\s#]/g, '').trim().slice(0, 40);
        if (name && out.indexOf(name) < 0) out.push(name);
      }
      return out;
    }
    /* ── 作者（AC1）：data-e2e 名 → 信息区 /user/ 链接 → 全页 /user/ 链接 ──────────
     * 每一级都排除站点导航「我的 / 我的主页」（href 含 /user/self、文本命中导航词、sec_uid 命中 ^self）：
     * 否则全页第一个 /user/ 链接往往就是侧栏「我的」，会把笔记作者写成「我的」、author_id 写成 self。
     * std: STD-001 | Chrome MV3 scripting.executeScript | 全部内联在本函数体内，不引用 DOUYIN/PAGE
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | sec_uid 用受限字符集 /user/([A-Za-z0-9_-]{4,64})，拒绝 self
     */
    function readAuthor() {
      let name = '';
      let uid = '';
      if (authorEl) name = txt(authorEl).slice(0, 100); // 既有 data-e2e 作者名优先（AC4）
      // verify F2：作者名节点命中时也要拿 sec_uid（真实页常把昵称放在 <a href="/user/MS4…"> 内，
      // 或紧邻信息区第一条作者链接）。只取 uid，不覆盖已读到的昵称（保持 [3] 断言）。
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | sec_uid 只认 /user/([A-Za-z0-9_-]{4,64})，拒绝 self
      if (name) {
        const nameKey = name.replace(/\s+/g, ' ').trim().replace(/^@/, '');
        const linkText = (a) => {
          try { return String(a.textContent || '').replace(/\s+/g, ' ').trim().replace(/^@/, ''); } catch (_) { return ''; }
        };
        // verify F3：只有「链接文本 ≈ 昵称」才认作者链接。昵称不是链接时，祖先链/整页里
        // 先出现的 /user/ 链接往往是「作者也看了 / 推荐作者」，把它的 sec_uid 当作者等于写别人身份。
        const nameMatched = (a) => {
          const t = linkText(a);
          if (!t || !nameKey) return false;
          return t === nameKey || t.indexOf(nameKey) >= 0 || (nameKey.indexOf(t) >= 0 && t.length >= 2);
        };
        const uidOf = (a) => {
          if (!a) return '';
          let href = '';
          try { href = typeof a.getAttribute === 'function' ? String(a.getAttribute('href') || '') : ''; } catch (_) {}
          if (!href) { try { href = String(a.href || ''); } catch (_) {} }
          if (!href || /\/user\/self(?:[\/?#]|$)/i.test(href)) return '';
          const m = /\/user\/([A-Za-z0-9_-]{4,64})/.exec(href);
          const u = m ? m[1] : '';
          return /^self$/i.test(u) ? '' : u;
        };
        // ① authorEl 自身 / 子树里的链接：链接属于作者名节点本身，直接采信（不必再比文本）
        try { uid = uidOf(authorEl); } catch (_) {}
        if (!uid) {
          try { uid = uidOf(typeof authorEl.querySelector === 'function' ? authorEl.querySelector('a[href*="/user/"]') : null); } catch (_) {}
        }
        // ② 祖先链（≤6 层）：只采信文本与昵称一致的链接（verify F3：不跨出作者身份）
        let node = authorEl;
        for (let d = 0; node && d < 6 && !uid; d++) {
          let links = [];
          try { links = (typeof node.querySelectorAll === 'function' ? node.querySelectorAll('a[href*="/user/"]') : []) || []; } catch (_) {}
          for (let j = 0; j < links.length && !uid; j++) if (nameMatched(links[j])) uid = uidOf(links[j]);
          try { node = node.parentElement || null; } catch (_) { node = null; }
        }
        // ③ 信息区容器：只采信「链接文本≈昵称」的链接。
        // verify 第 5 轮 F2：删掉「容器里只有一条 /user/ 链接就采信」的猜测——那条链接可能是
        // 「推荐作者 / 作者也看了」里的别人，会把 author_id 写成别人（AC1 要的是作者本人的 sec_uid）。
        const scopes = ['[data-e2e="video-info"]', '[data-e2e="video-detail"]', '[data-e2e="video-desc-container"]'];
        for (let i = 0; i < scopes.length && !uid; i++) {
          let box = null;
          try { box = document.querySelector(scopes[i]); } catch (_) {}
          if (!box || typeof box.querySelectorAll !== 'function') continue;
          let links = [];
          try { links = box.querySelectorAll('a[href*="/user/"]') || []; } catch (_) {}
          for (let j = 0; j < links.length && !uid; j++) {
            if (nameMatched(links[j])) uid = uidOf(links[j]);
          }
        }
        // ④ 整页兜底：只认文本与昵称一致的链接（不再「第一个 /user/ 就是作者」）
        if (!uid) {
          let links = [];
          try { links = document.querySelectorAll('a[href*="/user/"]') || []; } catch (_) {}
          for (let j = 0; j < links.length && !uid; j++) if (nameMatched(links[j])) uid = uidOf(links[j]);
        }
      }
      let hit = null;
      if (!name) {
        // 信息区内找作者链接（容器优先，避免撞到推荐位 / 侧栏）
        const scopes = ['[data-e2e="video-info"]', '[data-e2e="video-detail"]', '[data-e2e="video-desc-container"]'];
        for (let i = 0; i < scopes.length && !hit; i++) {
          let box = null;
          try { box = document.querySelector(scopes[i]); } catch (_) {}
          if (!box || typeof box.querySelectorAll !== 'function') continue;
          let links = [];
          try { links = box.querySelectorAll('a[href*="/user/"]') || []; } catch (_) {}
          for (let j = 0; j < links.length && !hit; j++) hit = parseUserLink(links[j]);
        }
        if (!hit) {
          let links = [];
          try { links = document.querySelectorAll('a[href*="/user/"]') || []; } catch (_) {}
          for (let j = 0; j < links.length && !hit; j++) hit = parseUserLink(links[j]);
        }
      }
      const out = { name: name, uid: uid };
      if (hit) { out.name = hit.name; out.uid = hit.uid; }
      return out;
    }
    /** 单个 /user/ 链接 → {name, uid}；导航「我的」/ 我的主页 / /user/self 一律回 null。 */
    function parseUserLink(a) {
      if (!a) return null;
      let href = '';
      try { href = a.getAttribute ? String(a.getAttribute('href') || '') : ''; } catch (_) {}
      if (!href) { try { href = String(a.href || ''); } catch (_) {} }
      // 站点「我的」入口：href 里出现 /user/self → 一律不是作品作者
      if (/\/user\/self(?:[/?#]|$)/i.test(href)) return null;
      const t = String(a.textContent || '').replace(/\s+/g, ' ').trim().replace(/^@/, '');
      if (!t || /^(我的|我的主页|我|首页|登录|注册|抖音)$/.test(t)) return null;
      const m = /\/user\/([A-Za-z0-9_-]{4,64})/.exec(href);
      let uid = m ? m[1] : '';
      if (/^self$/i.test(uid)) uid = '';
      return { name: t.slice(0, 100), uid: uid };
    }
    const pageTitle = stripSiteSuffix(typeof document !== 'undefined' ? document.title : '');
    const identityMatched = !!pageIdentity.awemeId && !!targetId
      && pageIdentity.awemeId === targetId
      && /^(canonical|og:url|pathname)$/.test(String(pageIdentity.source || ''));
    if (!isSiteOnly(pageTitle)) {
      if (identityMatched) {
        const topics = readTopics();
        const who = readAuthor();
        const st = readStats();
        if (topics.length) debug.selectors.push('a[href*="/search/"]');
        if (who.name) debug.selectors.push('a[href*="/user/"]');
        debug.selectors.push('document.title');
        debug.descSource = 'title';
        debug.statsFound = st.found;
        return {
          ok: true,
          source: 'dom-title',
          descSource: 'title',
          raw: {
            aweme_id: '', // 不自证：身份由 pageIdentity 交宿主判定（沿用既有约定）
            desc: pageTitle.slice(0, 500),
            author: { nickname: who.name, uid: who.uid },
            // AC2：SSR 缺失时读页面 DOM 统计；一个都解析不到 → {} → statsKnown=false（不写 0）
            statistics: st.statistics,
            images: [],
            cover: domCover(),
            create_time: '',
            music: { title: '' },
            tags: topics, // 页面真实话题，交给 normalizeInfo#collectTags 承接
            desc_source: 'title',
          },
          pageIdentity,
          debug,
        };
      }
      // 身份为空 / 不一致：不提取任何可见内容（不越界、不编造），交宿主判 unverified / mismatch
      return {
        ok: true,
        source: pageIdentity.awemeId ? 'dom-identity-mismatch' : 'dom-unverified',
        raw: {
          aweme_id: '', desc: '', author: { nickname: '', uid: '' },
          statistics: {}, images: [], cover: '', create_time: '', music: { title: '' }, tags: [],
        },
        pageIdentity,
        debug,
      };
    }

    // 全失败：把"登录墙 / 风控 / 改版"分清，别让用户只看到"拿不到"
    let visible = '';
    try {
      visible = String((document.body && document.body.innerText) || '') + ' ' + String((document.body && document.body.textContent) || '');
    } catch (_) {}
    visible = visible.slice(0, 4000);
    if (/验证码|安全验证|访问过于频繁|操作频繁|请完成验证/.test(visible)) {
      return { __err: '被风控拦截：抖音页面出现了验证码 / 安全验证 / 访问过于频繁，先完成验证再试。', debug };
    }
    if (/登录后查看|扫码登录|手机号登录|立即登录|请先登录/.test(visible)) {
      return { __err: '需要登录：这个抖音页面要求登录后才能看到作品数据。请先在这个浏览器里登录抖音。', debug };
    }
    return { __err: '页面结构变更：没在页面里找到作品数据（抖音可能改了字段）。可传 mode:"debug" 看探测摘要。', debug };
  } catch (e) {
    return { __err: '读取抖音页面数据失败：' + String((e && e.message) || e) };
  }
}

function douyinComments(limit) {
  try {
    if (typeof document === 'undefined') {
      return { __err: '不在抖音页面里（没有 document），读不到评论。' };
    }
    // AC4.3：limit 夹到 1..50，缺省 30（宿主已夹过；这里兜住直接调用注入函数的场景）。
    // 不用 `Number(limit) || 20`：那样显式 0 会被吞成默认值（STD-032）。
    // std: STD-032 | OWASP ASVS 4.0.3 V5 | 数值先判空值再判有限数，不靠 `||` 默认
    const n = Number(limit);
    const max = Number.isFinite(n) && n > 0 ? Math.min(50, Math.floor(n)) : 30;
    const all = (s) => { try { return Array.prototype.slice.call(document.querySelectorAll(s)); } catch (_) { return []; } };

    // 1) 找滚动容器：评论面板最近的可滚动祖先，否则退到 window
    let scroller = null;
    const listEl = all('[data-e2e="comment-list"]')[0];
    let node = listEl ? listEl.parentElement : null;
    while (node) {
      try {
        const cs = getComputedStyle(node);
        if (/(auto|scroll)/.test(cs.overflowY || '') && node.scrollHeight > node.clientHeight + 20) { scroller = node; break; }
      } catch (_) {}
      node = node.parentElement;
    }

    // 2) 只滚一屏（不 await、不反复滚；预算在宿主）
    let atBottom = true;
    let scrolledY = 0;
    try {
      if (scroller) {
        scroller.scrollTop = scroller.scrollTop + Math.max(200, Math.round(scroller.clientHeight * 0.8));
        scrolledY = scroller.scrollTop;
        atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8;
      } else if (typeof window !== 'undefined') {
        window.scrollBy(0, Math.max(200, Math.round((window.innerHeight || 600) * 0.8)));
        scrolledY = window.scrollY || window.pageYOffset || 0;
        const doc = document.documentElement;
        atBottom = doc ? scrolledY + (window.innerHeight || 0) >= (doc.scrollHeight || 0) - 8 : true;
      }
    } catch (_) {}

    // 3) 收集公开可见的评论文本（只读，不点"展开更多"，不点赞）
    //    AC5：主评论与独立回复共用同一提取逻辑；回复单独成条并标记 isReply:true，不丢正文。
    const items = all('[data-e2e="comment-item"], [data-e2e="comment-item-v2"]');
    const seen = new Set();
    const comments = [];
    const readOne = (item, isReply) => {
      if (!item) return null;
      const likeEl = item.querySelector('[data-e2e="comment-like-count"]');
      const likeText = likeEl ? String(likeEl.textContent || '').trim() : '';
      const textEl = item.querySelector('[data-e2e="comment-level-1"]');
      let text = textEl ? String(textEl.textContent || '').trim() : '';
      if (!text) {
        // 没有专用选择器时，整条文本里去掉点赞数，再压成单行
        text = String(item.textContent || '').replace(likeText, '').replace(/\s+/g, ' ').trim();
      }
      if (!text) return null;
      // 作者：专用 data-e2e → /user/ 链接（排除 /user/self）→ 任意 a → 首个 span（保留既有兜底链）
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 作者链先排除站点「我的」链接，避免把导航当成评论作者
      const userLink = item.querySelector('a[href*="/user/"]');
      let userLinkOk = false;
      if (userLink) {
        let href = '';
        try { href = typeof userLink.getAttribute === 'function' ? String(userLink.getAttribute('href') || '') : ''; } catch (_) {}
        userLinkOk = !/\/user\/self(?:[/?#]|$)/i.test(href);
      }
      const authorEl = item.querySelector('[data-e2e="comment-username-1"]')
        || (userLinkOk ? userLink : null)
        || item.querySelector('a');
      let author = authorEl ? String(authorEl.textContent || '').trim() : '';
      if (!author) {
        const spanEl = item.querySelector('span');
        author = spanEl ? String(spanEl.textContent || '').trim() : '';
      }
      if (author === text) author = '';
      // 时间：comment-time-1 → comment-time → class*=comment-time；压空白、截 40 字符（没有则空串）
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面文本是不可信数据：压空白 + 截断
      const timeEl = item.querySelector('[data-e2e="comment-time-1"]')
        || item.querySelector('[data-e2e="comment-time"]')
        || item.querySelector('[class*="comment-time"]');
      const timeText = timeEl
        ? String(timeEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)
        : '';
      const key = author + '\u0000' + text;
      if (seen.has(key)) return null;
      seen.add(key);
      // 保留既有 likes（页面原文），新增 likeCount（同值）/ timeText / isReply；去重键与顺序不变
      return { author, text: text.slice(0, 2000), likes: likeText, likeCount: likeText, timeText, isReply: !!isReply };
    };
    // 主评论捕获文本：回复若挂在主评论下、且正文已被主评论 textContent 吞并，才跳过（去重，不丢内容）
    const mainText = new Map();
    for (let i = 0; i < items.length && comments.length < max; i++) {
      const one = readOne(items[i], false);
      if (one) {
        comments.push(one);
        try { mainText.set(items[i], one.text); } catch (_) {}
      }
    }
    // 回复节点：不管它是不是主评论的后代，都要保证正文不丢（AC5）。
    // 只有「主评论正文里已经包含这条回复正文」时才跳过，避免同一段文字出现两次（verify F2）。
    // std: STD-005 | OWASP ASVS 4.0.3 V5 | 去重用已清洗的可见文本包含关系，不靠 DOM 层级猜测
    if (comments.length < max) {
      const replies = all('[data-e2e="comment-reply-item"], [data-e2e="comment-item-reply"]');
      for (let i = 0; i < replies.length && comments.length < max; i++) {
        const node = replies[i];
        let host = null;
        try {
          host = (node && typeof node.closest === 'function')
            ? node.closest('[data-e2e="comment-item"], [data-e2e="comment-item-v2"]')
            : null;
        } catch (_) {}
        const one = readOne(node, true);
        if (!one) continue;
        if (host && mainText.has(host)) {
          const hostText = mainText.get(host) || '';
          if (hostText && hostText.indexOf(one.text) >= 0) continue;
        }
        comments.push(one);
      }
    }

    // 4) 评论区上下文：0 条时宿主据此给出可归因原因（弹层页 ≠「没有评论区」）
    // 自包含：全部加 typeof 守卫；读不到就按默认值，不 throw
    const search = (typeof location !== 'undefined' && location.search) || '';
    const path = (typeof location !== 'undefined' && location.pathname) || '';
    const modal = /[?&](?:modal_id|aweme_id|item_id)=/.test(search)
      || !/^\/(?:video|note)\/\d{19,20}\/?$/.test(path);
    const hasArea = !!listEl;
    let login = false;
    try {
      const t = String((document.body && document.body.innerText) || '');
      login = /登录后查看|扫码登录|手机号登录|请先登录/.test(t);
    } catch (_) {}

    return { ok: true, comments, atBottom, scrolledY, hasArea, modal, login };
  } catch (e) {
    return { __err: '收集抖音评论失败：' + String((e && e.message) || e) };
  }
}

/* ── 抖音列表页枚举（收藏夹 / 合集 / 主页作品列表）────────────────────────────
 * 为什么是 async：一次注入内要完成「收集 → 滚动 → 等懒加载 → 再收集」。
 *   executeScript 对返回 Promise 的函数会等它 settle 再取结果（STD-001），callTab/unwrapInjection 不用改。
 * 为什么只读：只 querySelectorAll 读 href + 给滚动容器赋 scrollTop；不点击卡片
 *   （点卡片会打开弹层、改 DOM，属于写操作）。
 * 参数语义：maxScroll 缺省 / 0 = 不限（硬上限 200 轮）；>0 夹 1..20。opts.limit 缺省 / 0 = 不限；>0 夹 1..50。
 * 返回值：{ ok, ids, scanned, atEnd, noNewRounds, reason }，noNewRounds = 停止时连续无新增轮数。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 完全自包含、不引用外层变量、返回 Promise 会被等待、异常一律 {__err}
 * std: STD-006 | OWASP Top 10 2021 A03 注入 | href 是不可信数据：只抽 19–20 位数字，不拼 HTML、不 eval
 * std: STD-004 | RFC 2119/8174 | 只读：不得点击 / dispatch / 改 innerHTML；maxScroll/limit 的 0 是「不限」，不得夹成 1
 */
async function douyinListIds(maxScroll, opts) {
  try {
    if (typeof document === 'undefined') {
      return { __err: '不在抖音页面里（没有 document），读不到作品列表。' };
    }
    const o = opts || {};
    // 夹取语义（spec §3.2）：maxScroll / opts.limit 的 0 表示「不限」，不得夹成 1；
    // 只有 >0 才夹上界。缺省 / null / '' / NaN / 非数字串 与 0 等价（不限）。
    // std: STD-001 | Chrome MV3 scripting.executeScript | 注入函数必须自包含，不得引用模块作用域
    // std: STD-032 | OWASP ASVS 4.0.3 V5 | 入参夹到闭区间；禁止用 || 把有意义的显式 0 吞成默认值
    const MAX_ROUNDS_UNLIMITED = 200; // 不限模式的硬上限：防 findScroller 选错导致死循环
    const rawRounds = maxScroll === undefined || maxScroll === null || maxScroll === '' ? 0 : Number(maxScroll);
    const maxRounds = Number.isFinite(rawRounds) && Math.floor(rawRounds) > 0
      ? Math.min(20, Math.floor(rawRounds))
      : MAX_ROUNDS_UNLIMITED;
    const rawLimit = o.limit === undefined || o.limit === null || o.limit === '' ? 0 : Number(o.limit);
    const limit = Number.isFinite(rawLimit) && Math.floor(rawLimit) > 0
      ? Math.min(50, Math.floor(rawLimit))
      : Infinity;
    const rawDelay = o.delayMs === undefined || o.delayMs === null ? 300 : Number(o.delayMs);
    const delayMs = Math.max(0, Math.min(2000, Number.isFinite(rawDelay) ? rawDelay : 300));
    const ID_RE = /(?:video)\/(\d{19,20})(?!\d)/;
    const ids = [];
    const seen = {};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // 收集本轮的 a[href*="/video/"]：去重保序（文档顺序），够 limit 就停
    function collect() {
      let nodes = [];
      try { nodes = Array.prototype.slice.call(document.querySelectorAll('a[href*="/video/"]')); } catch (_) { nodes = []; }
      let added = 0;
      for (let i = 0; i < nodes.length; i++) {
        let href = '';
        try { href = String(nodes[i].getAttribute('href') || ''); } catch (_) { href = ''; }
        const m = ID_RE.exec(href);
        if (!m) continue;
        const id = m[1];
        if (seen[id]) continue;
        seen[id] = 1;
        ids.push(id);
        added++;
        if (ids.length >= limit) break;
      }
      return added;
    }

    // 找滚动容器：优先第一个作品链接的最近可滚动祖先（收藏夹/合集面板内部滚动），否则退到整页
    function findScroller() {
      let node = null;
      try {
        const first = document.querySelector('a[href*="/video/"]');
        node = first && first.parentElement ? first.parentElement : null;
      } catch (_) { node = null; }
      while (node) {
        try {
          const cs = getComputedStyle(node);
          if (/(auto|scroll)/.test((cs && cs.overflowY) || '') && node.scrollHeight > node.clientHeight + 20) return node;
        } catch (_) {}
        node = node.parentElement;
      }
      return document.scrollingElement || document.documentElement || null;
    }

    let scanned = 0;
    let prevTop = 0;
    let stuck = 0;
    let noNew = 0;
    let atEnd = false;
    let reason = '';
    const limitReached = () => ids.length >= limit;
    collect();
    while (scanned < maxRounds) {
      if (limitReached()) { reason = '达到上限'; break; }
      const box = findScroller();
      scanned++;
      let top = 0;
      let ch = 0;
      let sh = 0;
      try {
        if (box) {
          ch = Number(box.clientHeight) || 0;
          sh = Number(box.scrollHeight) || 0;
          prevTop = Number(box.scrollTop) || 0;
          box.scrollTop = prevTop + Math.max(200, Math.round(ch * 0.8));
          top = Number(box.scrollTop) || 0;
        }
      } catch (_) {}
      await sleep(delayMs);
      const added = collect();
      if (limitReached()) { reason = '达到上限'; break; }
      if (added === 0) noNew++; else noNew = 0;
      const reachedEnd = sh > 0 && top + ch >= sh - 8;
      // 停止顺序不可乱（spec §3.2）：达到上限 > 已到底 > 无法滚动 > 连续 5 轮无新增 > 轮次上限。
      // 「已到底」必须先于「无法滚动」：到底时 top 也不再变化，否则会被误判成滚不动。
      if (reachedEnd && added === 0) { atEnd = true; reason = '已到底'; break; }
      if (top === prevTop) stuck++; else stuck = 0;
      if (stuck >= 2) { reason = '无法滚动'; break; }
      if (noNew >= 5) { reason = '连续 5 轮无新增'; break; }
    }
    if (!reason) reason = scanned === 0 ? '页面上没有作品链接' : '轮次上限';
    return { ok: true, ids, scanned, atEnd, noNewRounds: noNew, reason };
  } catch (e) {
    return { __err: '收集抖音作品列表失败：' + String((e && e.message) || e) };
  }
}

/* ── 抖音播放地址（逐字稿用）─────────────────────────────────────────────────
 * 为什么必须由浏览器取：后端/服务器直接抓 www.douyin.com/video/... 会被 403（ArgusSecurityPlugin），
 *   所以只把浏览器里已经拿到的 CDN 直链交给用户配置的后端转写。
 * 为什么自包含：executeScript 只序列化函数自身源码，注入后不存在宿主层任何标识符，
 *   域名白名单必须内联（与 lib/douyin.js#isAllowedPlayAddr 保持同一规则）。
 * 为什么先 SSR 再 DOM：SSR 节点带作品身份，能按请求 id 精确命中；DOM 里只有当前播放的那个地址，
 *   只能当兜底（不猜、不拼）。**SSR 只认 id 精确等于请求 id 的节点**：对不上就退 DOM 兜底或失败，
 *   绝不把同页里别的作品的直链当成本次结果（交付另一个作品的事故，见 verify F1）。
 *   取不到就返回 debug 摘要，让宿主给出可归因的中文原因。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 完全自包含、不引用外层变量、不 throw、返回值 JSON 可序列化
 * std: STD-005 | OWASP ASVS 4.0.3 V5 | SSR 数据是不可信输入：限深 12 / 限节点 20000 / 防环；URL 过白名单
 * std: STD-006 | OWASP Top 10 2021 A03 | 只读：不点播放、不写 DOM、不 eval；URL 只当字符串
 * std: STD-046 | 项目分层约定 | DOM 取值归页面注入层，HTTP/轮询归宿主层
 */
function douyinPlayAddr(awemeId, allowedHosts) {
  try {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return { __err: '不在抖音页面里（没有 document / window），读不到播放地址。' };
    }
    const debug = { containers: [], keys: [], probed: [], candidates: [], videoTag: false };
    const targetId = String(awemeId == null ? '' : awemeId).trim();
    // 白名单由宿主注入（与 lib/douyin.js#PLAY_HOST_SUFFIXES 同一份）；缺省回退内联，保证函数自包含可独立运行
    const HOSTS = Array.isArray(allowedHosts) && allowedHosts.length
      ? allowedHosts.map((x) => String(x)).filter(Boolean)
      : ['douyinvod.com', 'douyin.com', 'bytecdn.cn', 'bytecdn.com', 'bytecdn.net'];
    const MAX_DEPTH = 12;
    const MAX_NODES = 20000;
    const MAX_LIST = 20;

    function note(what) {
      if (debug.probed.length < MAX_LIST) debug.probed.push(String(what).slice(0, 60));
    }
    function hostOf(u) {
      try { return String(new URL(String(u)).hostname || '').toLowerCase(); } catch (_) { return ''; }
    }
    // 白名单按「点分段后缀」整体匹配（HOSTS 由宿主注入或上方内联回退），别用 indexOf：
    // 否则 notbytecdn.com / bytecdn.attacker.example 会被放行
    // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面数据不可信，URL 主机名必须整体匹配白名单，不做子串匹配
    function allowed(u) {
      const s = String(u == null ? '' : u).trim();
      if (!/^https?:\/\//i.test(s)) return false;
      const h = hostOf(s);
      if (!h) return false;
      for (let i = 0; i < HOSTS.length; i++) {
        const suf = HOSTS[i];
        if (h === suf || h.slice(-(suf.length + 1)) === '.' + suf) return true;
      }
      return false;
    }
    function record(u) {
      const s = String(u == null ? '' : u).trim();
      if (!s) return false;
      const good = allowed(s);
      if (debug.candidates.length < MAX_LIST) debug.candidates.push({ host: hostOf(s), ok: good });
      return good;
    }
    // 清晰度权重：OCR 需要 720 以上；同档取第一个（顺序即页面给的优先级）
    function gearRank(g) {
      const s = String(g || '');
      if (/1440/.test(s)) return 100;
      if (/normal_1080|1080_1_1/.test(s)) return 90;
      if (/normal_720/.test(s)) return 86;
      if (/720_[1-4]_1/.test(s)) return 82;
      if (/720/.test(s)) return 78;
      if (/normal_540/.test(s)) return 60;
      if (/540/.test(s)) return 50;
      return 40;
    }
    // 只认实测路径（不猜别的键）：解析出该节点上的全部候选直链（带清晰度档位），按顺序
    function fromNode(node) {
      const out = [];
      if (!node || typeof node !== 'object') return out;
      const v = node.video || node.video_info || node.videoInfo;
      if (!v || typeof v !== 'object') return out;
      note('video.play_addr.url_list');
      const p1 = v.play_addr;
      if (p1 && Array.isArray(p1.url_list)) {
        for (let i = 0; i < p1.url_list.length; i++) out.push({ url: p1.url_list[i], gear: '' });
      }
      note('video.playAddr.urlList');
      const p2 = v.playAddr;
      if (p2 && Array.isArray(p2.urlList)) {
        for (let i = 0; i < p2.urlList.length; i++) out.push({ url: p2.urlList[i], gear: '' });
      }
      if (Array.isArray(v.bit_rate)) {
        for (let i = 0; i < v.bit_rate.length && i < MAX_LIST; i++) {
          const b = v.bit_rate[i];
          note('video.bit_rate[' + i + '].play_addr');
          if (b && b.play_addr && Array.isArray(b.play_addr.url_list)) {
            const gear = String(b.gear_name || b.gearName || '');
            for (let j = 0; j < b.play_addr.url_list.length; j++) out.push({ url: b.play_addr.url_list[j], gear: gear });
          }
        }
      }
      return out;
    }

    const ID_KEYS = ['aweme_id', 'awemeId', 'item_id', 'itemId'];
    const seen = new Set();
    let visited = 0;
    let exact = null;      // 只有 id 恰好等于请求 id 的节点给的白名单内直链才算命中
    let anyCandidate = false; // 是否探测到过任何直链（含白名单外）→ 用来区分 blocked-domain / no-play-addr

    function pickId(node) {
      for (let i = 0; i < ID_KEYS.length; i++) {
        const v = node[ID_KEYS[i]];
        if (v !== undefined && v !== null && v !== '') return String(v);
      }
      return '';
    }
    function take(node, from) {
      const list = fromNode(node);
      if (!list.length) return null;
      let best = null;
      for (let i = 0; i < list.length; i++) {
        const c = list[i] || {};
        if (!record(c.url)) continue;
        const rank = gearRank(c.gear);
        if (!best || rank > best.rank) {
          best = { url: String(c.url).trim(), from: from, gear: String(c.gear || ''), rank: rank };
        }
      }
      if (!best) anyCandidate = true;
      return best;
    }
    function walk(node, depth, from) {
      if (exact || !node || typeof node !== 'object') return;
      if (depth > MAX_DEPTH || visited >= MAX_NODES || seen.has(node)) return;
      seen.add(node);
      visited++;
      if (!Array.isArray(node)) {
        // 身份必须自证：只有 id 精确等于请求 id 的节点才取址。
        // 别的作品节点（同页推荐/预加载）一律跳过 —— 它们的地址不是本次要转写的视频。
        // std: STD-004 | RFC 2119/8174 | 不得猜测、不得把另一个作品的直链当成本次结果
        const id = pickId(node);
        if (id && targetId && id === targetId) {
          const got = take(node, from);
          if (got) { exact = got; return; }
        }
      }
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i], depth + 1, from);
        return;
      }
      let keys = [];
      try { keys = Object.keys(node); } catch (_) { keys = []; }
      for (let i = 0; i < keys.length; i++) {
        let child;
        try { child = node[keys[i]]; } catch (_) { continue; }
        walk(child, depth + 1, from);
      }
    }
    function parseMaybeJson(text) {
      const s = String(text == null ? '' : text).trim();
      if (!s) return null;
      try { return JSON.parse(s); } catch (_) {}
      try { return JSON.parse(decodeURIComponent(s)); } catch (_) {}
      return null;
    }
    function attempt(label, val) {
      if (val === undefined || val === null || val === '') return;
      if (debug.containers.length < MAX_LIST) debug.containers.push(label);
      const data = typeof val === 'string' ? parseMaybeJson(val) : val;
      if (!data || typeof data !== 'object') return;
      if (!Array.isArray(data) && !debug.keys.length) {
        try { debug.keys = Object.keys(data).slice(0, MAX_LIST); } catch (_) {}
      }
      walk(data, 0, label);
    }
    // awemeId 只在 SSR 精确命中时带上（DOM 兜底无法自证身份，传空串由宿主自己判断）
    function okResult(hit, source, id) {
      return { ok: true, playAddr: hit.url, source: source, host: hostOf(hit.url), awemeId: id || '', quality: hit.gear || '', debug: debug };
    }

    // 1) SSR 容器（顺序同作品数据读取，命中即停）
    const order = [
      ['router', '_ROUTER_DATA'],
      ['render', '__RENDER_DATA__'],
      ['ssr', '_SSR_DATA'],
      ['initial', '__INITIAL_STATE__'],
    ];
    for (let i = 0; i < order.length && !exact; i++) {
      let val;
      try { val = window[order[i][1]]; } catch (_) { continue; }
      attempt(order[i][0], val);
    }
    if (!exact) {
      let el = null;
      try { el = document.querySelector('#RENDER_DATA'); } catch (_) {}
      if (el) attempt('element', el.textContent || '');
    }
    // SSR 只认精确命中；没有精确命中就走 DOM 兜底（DOM 读的是当前页正在播放的视频），
    // 不再有「首个任意命中」这种会把别的作品当成功返回的分支（verify F1）
    if (exact) return okResult(exact, 'ssr-' + exact.from, targetId);

    // 2) DOM 兜底：当前 <video> 的 currentSrc / src，再退 <video><source src>
    let video = null;
    try { video = document.querySelector('video'); } catch (_) { video = null; }
    debug.videoTag = !!video;
    let domUrl = '';
    if (video) {
      domUrl = String(video.currentSrc || video.src || '');
      if (!domUrl && typeof video.getAttribute === 'function') {
        try { domUrl = String(video.getAttribute('src') || ''); } catch (_) { domUrl = ''; }
      }
    }
    if (!domUrl) {
      let list = [];
      try { list = document.querySelectorAll('video source') || []; } catch (_) { list = []; }
      for (let i = 0; i < list.length; i++) {
        let s = '';
        try { s = String(list[i].getAttribute('src') || ''); } catch (_) { s = ''; }
        if (s) { domUrl = s; break; }
      }
    }
    if (domUrl) {
      // blob: / data: 一律被白名单拒掉（这是预期行为，不放行）
      if (record(domUrl)) return okResult({ url: String(domUrl).trim() }, 'dom', '');
      anyCandidate = true;
    }

    return { ok: false, reason: anyCandidate ? 'blocked-domain' : 'no-play-addr', debug: debug };
  } catch (e) {
    return { __err: '读取抖音播放地址失败：' + String((e && e.message) || e) };
  }
}

/* ── 抖音详情接口取播放地址（逐字稿第二段兜底）───────────────────────────────
 * 为什么要这一条：2026-12-12 起作品页 SSR 里不再带 play_addr（详情改由客户端拉），
 *   `<video>.currentSrc` 是 MSE 的 `blob:https://…`（被白名单拒，且不是可下发的直链）。
 *   于是**在页面里**用页面自己的登录态同源 GET `/aweme/v1/web/aweme/detail/` 取 `aweme_detail.video.play_addr`。
 * 为什么在页面里而不是宿主里：宿主 fetch 带不了 douyin 的 cookie / 设备指纹，接口会 403（同 /video 页 403 同因）。
 * 为什么异步：executeScript 会把返回的 Promise 解开（Chrome MV3 原生支持 async 注入函数）。
 * 为什么自包含：executeScript 只序列化函数自身源码 → 白名单、清晰度权重、键名全部内联一份。
 * 身份：`aweme_detail.aweme_id` 必须等于请求 id，不等 → mismatch，绝不返回别人的地址。
 * 安全：只读已知键；不读 cookie 内容（credentials:'same-origin' 由浏览器自己带）；URL 只当字符串；
 *   失败只回主机名/键名，不回完整 URL。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 完全自包含、不引用外层变量、不 throw、返回值 JSON 可序列化
 * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面数据不可信：URL 主机名整体匹配白名单；键名限定已知路径
 * std: STD-006 | OWASP Top 10 2021 A03 | 只读：不做 eval / 不写 DOM；响应体只按 JSON 解析
 * std: STD-007 | PIPL 2021 最小必要 | 不读取、不外传 cookie；只取当前作品的公开播放地址
 */
async function douyinDetailPlayAddr(awemeId, allowedHosts) {
  try {
    const debug = { status: 0, keys: [], candidates: [], awemeId: '' };
    const targetId = String(awemeId == null ? '' : awemeId).trim();
    // 白名单由宿主注入（与 lib/douyin.js#PLAY_HOST_SUFFIXES 同一份）；缺省回退内联，保证自包含
    const HOSTS = Array.isArray(allowedHosts) && allowedHosts.length
      ? allowedHosts.map((x) => String(x)).filter(Boolean)
      : ['douyinvod.com', 'douyin.com', 'bytecdn.cn', 'bytecdn.com', 'bytecdn.net'];
    const MAX_LIST = 20;

    function hostOf(u) {
      try { return String(new URL(String(u)).hostname || '').toLowerCase(); } catch (_) { return ''; }
    }
    // 点分段后缀整体匹配（与 douyinPlayAddr 同一规则）：不做 indexOf 子串匹配
    function allowed(u) {
      const s = String(u == null ? '' : u).trim();
      if (!/^https?:\/\//i.test(s)) return false;
      const h = hostOf(s);
      if (!h) return false;
      for (let i = 0; i < HOSTS.length; i++) {
        const suf = HOSTS[i];
        if (h === suf || h.slice(-(suf.length + 1)) === '.' + suf) return true;
      }
      return false;
    }
    function record(u) {
      const s = String(u == null ? '' : u).trim();
      if (!s) return false;
      const good = allowed(s);
      if (debug.candidates.length < MAX_LIST) debug.candidates.push({ host: hostOf(s), ok: good });
      return good;
    }
    // 清晰度权重（与 douyinPlayAddr 内联同一份）：同档取第一个（顺序即页面给的优先级）
    function gearRank(g) {
      const s = String(g || '');
      if (/1440/.test(s)) return 100;
      if (/normal_1080|1080_1_1/.test(s)) return 90;
      if (/normal_720/.test(s)) return 86;
      if (/720_[1-4]_1/.test(s)) return 82;
      if (/720/.test(s)) return 78;
      if (/normal_540/.test(s)) return 60;
      if (/540/.test(s)) return 50;
      return 40;
    }

    // 没有作品 id 就没法自证身份：不发请求（避免把「当前页随便什么作品」的地址当成本次结果）
    if (!targetId || !/^[0-9]{6,32}$/.test(targetId)) return { ok: false, reason: 'no-id', debug: debug };
    if (typeof fetch !== 'function') return { ok: false, reason: 'detail-network', debug: debug };

    const api = '/aweme/v1/web/aweme/detail/?device_platform=webapp&aid=6383&channel=channel_pc_web'
      + '&pc_client_type=1&cookie_enabled=true&platform=PC&aweme_id=' + encodeURIComponent(targetId);
    let res;
    try {
      // cookie 由浏览器按 same-origin 自动带；这里不读、不拼 cookie
      res = await fetch(api, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
    } catch (_) {
      return { ok: false, reason: 'detail-network', debug: debug };
    }
    debug.status = Number((res && res.status) || 0);
    if (!res || res.ok !== true) return { ok: false, reason: 'detail-http', debug: debug };

    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (!data || typeof data !== 'object') return { ok: false, reason: 'detail-json', debug: debug };
    const detail = data.aweme_detail;
    if (!detail || typeof detail !== 'object') {
      try { debug.keys = Object.keys(data).slice(0, MAX_LIST); } catch (_) { debug.keys = []; }
      return { ok: false, reason: 'detail-empty', debug: debug };
    }
    try { debug.keys = Object.keys(detail).slice(0, MAX_LIST); } catch (_) { debug.keys = []; }

    // 身份必须自证：id 对不上就不返回地址（同页别的作品 / 接口回退到推荐位都会走到这里）
    // std: STD-004 | RFC 2119/8174 | 不得把另一个作品的直链当成本次结果
    const gotId = String(detail.aweme_id == null ? '' : detail.aweme_id).trim();
    debug.awemeId = gotId;
    if (gotId !== targetId) return { ok: false, reason: 'mismatch', debug: debug };

    // 只读实测已知路径（不猜别的键）
    const v = detail.video && typeof detail.video === 'object' ? detail.video : null;
    if (!v) return { ok: false, reason: 'no-play-addr', debug: debug };
    const list = [];
    const push = (node, gear) => {
      if (!node || !Array.isArray(node.url_list)) return;
      for (let i = 0; i < node.url_list.length; i++) list.push({ url: node.url_list[i], gear: String(gear || '') });
    };
    push(v.play_addr, '');
    push(v.play_addr_h264, '');
    if (Array.isArray(v.bit_rate)) {
      for (let i = 0; i < v.bit_rate.length && i < MAX_LIST; i++) {
        const b = v.bit_rate[i];
        if (b && typeof b === 'object') push(b.play_addr, b.gear_name || b.gearName || '');
      }
    }
    push(v.download_addr, '');
    if (!list.length) return { ok: false, reason: 'no-play-addr', debug: debug };

    let best = null;
    for (let i = 0; i < list.length; i++) {
      const c = list[i] || {};
      if (!record(c.url)) continue;
      const rank = gearRank(c.gear);
      if (!best || rank > best.rank) {
        best = { url: String(c.url).trim(), gear: String(c.gear || ''), rank: rank };
      }
    }
    // 探测到候选但全被白名单拒 → blocked-domain（与 douyinPlayAddr 同一归因口径）
    if (!best) return { ok: false, reason: 'blocked-domain', debug: debug };

    return {
      ok: true,
      playAddr: best.url,
      source: 'detail-api',
      host: hostOf(best.url),
      quality: best.gear,
      awemeId: targetId,
      debug: debug,
    };
  } catch (_) {
    // 注入函数不 throw：任何意外都退化成可归因的失败对象（executeScript 会吞异常）。
    // 归到最接近的枚举原因（detail-json）；正常路径不会走到这里。
    return { ok: false, reason: 'detail-json', debug: { status: 0, keys: [], candidates: [], awemeId: '' } };
  }
}

/* ── B 站作品数据（注入页面主世界）─────────────────────────────────────────────
 * 为什么必须自包含：executeScript 只序列化函数自身源码，注入后不存在宿主层任何标识符；
 *   pageIdentity 的正则、字段白名单全部在函数内内联一份。
 * 为什么只读：只读 window.__INITIAL_STATE__.videoData / window.__playinfo__ / <video> 当前地址；
 *   不点播放、不改 DOM、不 eval。
 * 为什么只裁剪必需字段：整棵 SSR state 序列化回扩展页体积大且把无关用户数据带出页面。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 完全自包含、不引用外层变量、不 throw、返回值 JSON 可序列化
 * std: STD-006 | OWASP Top 10 2021 A03/A08 | 页面数据不可信：只读已知键、不拼 HTML、不做 eval
 * std: STD-007 | PIPL 2021 最小必要 | 只读当前作品公开字段，不读 cookie / 登录态
 */
function biliInfo(bvid) {
  try {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return { __err: '不在 B 站页面里（没有 document / window），读不到作品数据。' };
    }
    let state = null;
    try { state = window.__INITIAL_STATE__ || null; } catch (_) { state = null; }
    const vd = state && typeof state === 'object' ? state.videoData : null;
    if (!vd || typeof vd !== 'object') {
      return { __err: '页面结构变更：没找到 __INITIAL_STATE__.videoData（可能未加载完 / 需要登录 / B 站改版）' };
    }
    const s = (v) => (v === undefined || v === null ? '' : String(v));
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };
    // 身份：优先页路径（/video/BV…/），退 canonical —— 只由页面自证，绝不回抄请求参数
    let ident = { bvid: '', source: '' };
    try {
      const p = String((typeof location !== 'undefined' && location.pathname) || '');
      const m = /\/video\/(BV[0-9A-Za-z]{10})/.exec(p);
      if (m) ident = { bvid: m[1], source: 'pathname' };
    } catch (_) {}
    if (!ident.bvid) {
      try {
        const link = document.querySelector('link[rel="canonical"]');
        let href = '';
        if (link) {
          try { href = String(link.getAttribute('href') || ''); } catch (_) { href = ''; }
          if (!href) href = String(link.href || '');
        }
        const m = /\/video\/(BV[0-9A-Za-z]{10})/.exec(href);
        if (m) ident = { bvid: m[1], source: 'canonical' };
      } catch (_) {}
    }
    const ownerRaw = vd.owner && typeof vd.owner === 'object' ? vd.owner : {};
    const statRaw = vd.stat && typeof vd.stat === 'object' ? vd.stat : {};
    const statKeys = ['view', 'danmaku', 'reply', 'favorite', 'coin', 'share', 'like'];
    const stat = {};
    for (let i = 0; i < statKeys.length; i++) {
      const k = statKeys[i];
      const v = statRaw[k];
      if (v !== undefined && v !== null) stat[k] = v;
    }
    const pages = [];
    const rawPages = Array.isArray(vd.pages) ? vd.pages : [];
    for (let i = 0; i < rawPages.length && i < 200; i++) {
      const p = rawPages[i];
      if (!p || typeof p !== 'object') continue;
      pages.push({ cid: s(p.cid), page: num(p.page), part: s(p.part) });
    }
    let playinfo = null;
    try { playinfo = window.__playinfo__ || null; } catch (_) { playinfo = null; }
    let videoSrc = '';
    try {
      const v = document.querySelector('video');
      if (v) videoSrc = String(v.currentSrc || v.src || '');
      if (!videoSrc && v && typeof v.getAttribute === 'function') {
        videoSrc = String(v.getAttribute('src') || '');
      }
    } catch (_) { videoSrc = ''; }
    return {
      ok: true,
      source: 'ssr',
      pageIdentity: ident,
      raw: {
        videoData: {
          bvid: s(vd.bvid),
          aid: s(vd.aid),
          cid: s(vd.cid),
          title: s(vd.title),
          desc: s(vd.desc),
          pic: s(vd.pic),
          owner: { mid: s(ownerRaw.mid), name: s(ownerRaw.name) },
          stat: stat,
          duration: num(vd.duration),
          pubdate: num(vd.pubdate),
          pages: pages,
        },
        playinfo: playinfo,
        videoSrc: videoSrc,
      },
      debug: { hasState: !!state, hasPlayinfo: !!playinfo, pages: pages.length },
    };
  } catch (e) {
    return { __err: '读取 B 站作品数据失败：' + String((e && e.message) || e) };
  }
}

/* ── B 站评论（注入页面，只读公开 DOM）─────────────────────────────────────────
 * 为什么走 DOM：评论接口要 wbi 签名，本轮不接；DOM 只读可见文本，不点赞、不点「展开」。
 * 节点 / 字段选择器全部内联；0 条时回上下文（hasArea / login）让宿主给出可归因原因。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 完全自包含、不 throw、失败 return {__err}
 * std: STD-006 | OWASP Top 10 2021 A03 | 页面文本只当字符串，不拼 HTML、不 innerHTML
 * std: STD-005 | OWASP ASVS 4.0.3 V5 | limit 夹 [1,50]（显式 0 夹到 1，不用 || 默认）
 */
function biliComments(limit) {
  try {
    if (typeof document === 'undefined') {
      return { __err: '不在 B 站页面里（没有 document），读不到评论。' };
    }
    const rawLimit = limit === undefined || limit === null || limit === '' ? 20 : Number(limit);
    const max = Math.max(1, Math.min(50, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 20));
    const all = (sel) => {
      // 不在这里静默吞异常：querySelectorAll 失败由外层 catch 统一转成 {__err}（调用方据此给出可归因原因）
      return Array.prototype.slice.call(document.querySelectorAll(sel));
    };
    const textOf = (node) => {
      if (!node) return '';
      try { return String(node.textContent || node.innerText || '').replace(/\s+/g, ' ').trim(); } catch (_) { return ''; }
    };
    const nodes = all('[class*="reply-item"]');
    const hasArea = nodes.length > 0;
    let login = false;
    try {
      const bodyText = String((document.body && document.body.innerText) || '');
      login = /登录后查看|扫码登录|请先登录/.test(bodyText);
    } catch (_) { login = false; }
    const comments = [];
    for (let i = 0; i < nodes.length && comments.length < max; i++) {
      const node = nodes[i];
      if (!node || typeof node.querySelector !== 'function') continue;
      const one = (sel) => {
        try { return node.querySelector(sel); } catch (_) { return null; }
      };
      const author = textOf(one('[class*="user-name"], [class*="author"]')).slice(0, 80);
      const text = textOf(one('[class*="content"], [class*="reply-content"]'));
      if (!text) continue;
      const timeText = textOf(one('[class*="time"]')).slice(0, 40);
      const likes = textOf(one('[class*="like"]'));
      comments.push({ author: author, text: text, likes: likes, timeText: timeText });
    }
    return { ok: true, comments: comments, hasArea: hasArea, login: login };
  } catch (e) {
    return { __err: '收集 B 站评论失败：' + String((e && e.message) || e) };
  }
}

/* ── B 站合集 / 系列列表枚举（只读）──────────────────────────────────────────
 * 为什么 async：一次注入内完成「收集 → 滚动 → 等懒加载 → 再收集」；executeScript 会等 Promise settle。
 * 为什么只读：只 querySelectorAll 读 href + 给滚动容器赋 scrollTop；不点卡片（点卡片会打开弹层、改 DOM）。
 * 参数：maxScroll 缺省 / 0 = 不限（硬上限 200 轮）；>0 夹 1..20。opts.limit 缺省 / 0 = 不限；>0 夹 1..500。
 * 返回 { ok, ids, scanned, atEnd, noNewRounds, reason }；登录/风控额外 login/risk + 对应 reason。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 完全自包含、不引用外层变量、返回 Promise、异常一律 {__err}
 * std: STD-006 | OWASP Top 10 2021 A03 注入 | href 是不可信数据：只抽 10 位 BV，不拼 HTML、不 eval
 * std: STD-004 | RFC 2119/8174 | 只读：不得点击 / dispatch / 改 innerHTML；maxScroll/limit 的 0 是「不限」
 */
async function biliListIds(maxScroll, opts) {
  try {
    if (typeof document === 'undefined') {
      return { __err: '不在 B 站页面里（没有 document），读不到合集列表。' };
    }
    const o = opts || {};
    const rawRounds = maxScroll === undefined || maxScroll === null || maxScroll === '' ? 0 : Number(maxScroll);
    const maxRounds = Number.isFinite(rawRounds) && Math.floor(rawRounds) > 0
      ? Math.min(20, Math.floor(rawRounds))
      : 200;
    const rawLimit = o.limit === undefined || o.limit === null || o.limit === '' ? 0 : Number(o.limit);
    const limit = Number.isFinite(rawLimit) && Math.floor(rawLimit) > 0
      ? Math.min(500, Math.floor(rawLimit))
      : Infinity;
    const rawDelay = o.delayMs === undefined || o.delayMs === null ? 300 : Number(o.delayMs);
    const delayMs = Math.max(0, Math.min(2000, Number.isFinite(rawDelay) ? rawDelay : 300));
    const ID_RE = /\/video\/(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])/;
    const SEL = 'a[href*="/video/BV"]';
    const ids = [];
    const seen = {};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function collect() {
      let nodes = [];
      try { nodes = Array.prototype.slice.call(document.querySelectorAll(SEL)); } catch (_) { nodes = []; }
      let added = 0;
      for (let i = 0; i < nodes.length; i++) {
        let href = '';
        try { href = String(nodes[i].getAttribute('href') || ''); } catch (_) { href = ''; }
        const m = ID_RE.exec(href);
        if (!m) continue;
        const id = m[1];
        if (seen[id]) continue;
        seen[id] = 1;
        ids.push(id);
        added++;
        if (ids.length >= limit) break;
      }
      return added;
    }

    function findScroller() {
      let node = null;
      try {
        const first = document.querySelector(SEL);
        node = first && first.parentElement ? first.parentElement : null;
      } catch (_) { node = null; }
      while (node) {
        try {
          const cs = getComputedStyle(node);
          if (/(auto|scroll)/.test((cs && cs.overflowY) || '') && node.scrollHeight > node.clientHeight + 20) return node;
        } catch (_) {}
        node = node.parentElement;
      }
      return document.scrollingElement || document.documentElement || null;
    }

    // 登录墙 / 风控：页面正文只当关键词证据（截断 2000），不写进任何输出
    function probe() {
      let text = '';
      try { text = String((document.body && document.body.innerText) || '').slice(0, 2000); } catch (_) { text = ''; }
      if (!text) return '';
      if (/需要登录|登录后查看|请先登录|扫码登录/.test(text)) return 'login';
      // std: STD-057 | RFC 9110 | 只认带 HTTP/状态码 前缀的 4xx 与明确短语；播放数/弹幕数等裸数字不触发
      if (/风控|验证码|安全验证|访问过于频繁|(?:HTTP|状态码)\s*(?:412|429)(?![0-9])/.test(text)) return 'risk';
      return '';
    }

    const early = probe();
    if (early === 'login') {
      return { ok: true, ids, scanned: 0, atEnd: false, noNewRounds: 0, login: true, reason: '需要登录' };
    }
    if (early === 'risk') {
      return { ok: true, ids, scanned: 0, atEnd: false, noNewRounds: 0, risk: true, reason: '被风控拦截' };
    }

    let scanned = 0;
    let prevTop = 0;
    let stuck = 0;
    let noNew = 0;
    let atEnd = false;
    let reason = '';
    collect();
    while (scanned < maxRounds) {
      if (ids.length >= limit) { reason = '达到上限'; break; }
      const box = findScroller();
      scanned++;
      let top = 0;
      let ch = 0;
      let sh = 0;
      try {
        if (box) {
          ch = Number(box.clientHeight) || 0;
          sh = Number(box.scrollHeight) || 0;
          prevTop = Number(box.scrollTop) || 0;
          box.scrollTop = prevTop + Math.max(300, Math.round(ch * 0.8));
          top = Number(box.scrollTop) || 0;
        }
      } catch (_) {}
      await sleep(delayMs);
      const added = collect();
      if (ids.length >= limit) { reason = '达到上限'; break; }
      if (added === 0) noNew++; else noNew = 0;
      const reachedEnd = sh > 0 && top + ch >= sh - 8;
      // 停止顺序不可乱：达到上限 > 已到底 > 无法滚动 > 连续 5 轮无新增 > 轮次上限
      if (reachedEnd && added === 0) { atEnd = true; reason = '已到底'; break; }
      if (top === prevTop) stuck++; else stuck = 0;
      if (stuck >= 2) { reason = '无法滚动'; break; }
      if (noNew >= 5) { reason = '连续 5 轮无新增'; break; }
      const late = added === 0 ? probe() : '';
      if (late === 'login') {
        return { ok: true, ids, scanned, atEnd, noNewRounds: noNew, login: true, reason: '需要登录' };
      }
      if (late === 'risk') {
        return { ok: true, ids, scanned, atEnd, noNewRounds: noNew, risk: true, reason: '被风控拦截' };
      }
    }
    if (!reason) reason = scanned === 0 ? '页面上没有作品链接' : '轮次上限';
    return { ok: true, ids, scanned, atEnd, noNewRounds: noNew, reason };
  } catch (e) {
    return { __err: '收集 B 站合集列表失败：' + String((e && e.message) || e) };
  }
}

/* ── YouTube 播放列表枚举（只读）──────────────────────────────────────────────
 * 播放列表是虚拟滚动，但只读 DOM + 赋 scrollTop，不点击条目。
 * 选择器 `a[href*="watch?v="]`；id 只抽 11 位 v 参数；listId 从 location.search 取（不合法再从 href 兜底）。
 * 参数 / 停止顺序 / 只读纪律与 biliListIds 相同；滚动步长 max(600, 0.9*clientHeight)。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 完全自包含、不引用外层变量、异常一律 {__err}
 * std: STD-006 | OWASP Top 10 2021 A03 注入 | href 是不可信数据：只抽 11 位 videoId，不拼 HTML、不 eval
 * std: STD-004 | RFC 2119/8174 | 只读；maxScroll/limit 的 0 是「不限」，不得夹成 1
 */
async function youtubePlaylistIds(maxScroll, opts) {
  try {
    if (typeof document === 'undefined') {
      return { __err: '不在 YouTube 页面里（没有 document），读不到播放列表。' };
    }
    const o = opts || {};
    const rawRounds = maxScroll === undefined || maxScroll === null || maxScroll === '' ? 0 : Number(maxScroll);
    const maxRounds = Number.isFinite(rawRounds) && Math.floor(rawRounds) > 0
      ? Math.min(20, Math.floor(rawRounds))
      : 200;
    const rawLimit = o.limit === undefined || o.limit === null || o.limit === '' ? 0 : Number(o.limit);
    const limit = Number.isFinite(rawLimit) && Math.floor(rawLimit) > 0
      ? Math.min(500, Math.floor(rawLimit))
      : Infinity;
    const rawDelay = o.delayMs === undefined || o.delayMs === null ? 300 : Number(o.delayMs);
    const delayMs = Math.max(0, Math.min(2000, Number.isFinite(rawDelay) ? rawDelay : 300));
    const ID_RE = /watch\?(?:[^\s"'#]*&)?v=([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/;
    const LIST_RE = /[?&]list=([A-Za-z0-9_-]{10,64})/;
    const SEL = 'a[href*="watch?v="]';
    // 播放列表容器优先（推荐区/侧栏混排在容器外）：全内部常量，保持注入函数自包含
    const CONTAINER_SEL = 'ytd-playlist-video-renderer a[href*="watch?v="],'
      + 'ytd-playlist-panel-video-renderer a[href*="watch?v="],'
      + 'ytd-playlist-video-list-renderer a[href*="watch?v="]';
    const LIST_MAX = 8;
    const ids = [];
    const seen = {};
    // 列表身份证据：listIds = 页面上出现过的 list 参数（去重保序，最多 8）；foreign = 明确属于其它列表的锚点数
    // std: STD-005 | OWASP ASVS 4.0.3 V5 | 身份证据只做本地判定，不落盘不外发
    const listIds = [];
    const seenLists = {};
    const seenForeign = {};
    let foreign = 0;
    let listId = '';
    try {
      const search = (typeof location !== 'undefined' && location.search) || '';
      const ls = LIST_RE.exec(String(search));
      if (ls) listId = ls[1];
    } catch (_) { listId = ''; }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function collect() {
      let nodes = [];
      try {
        const inside = Array.prototype.slice.call(document.querySelectorAll(CONTAINER_SEL));
        nodes = inside.length ? inside : Array.prototype.slice.call(document.querySelectorAll(SEL));
      } catch (_) { nodes = []; }
      let added = 0;
      for (let i = 0; i < nodes.length; i++) {
        let href = '';
        try { href = String(nodes[i].getAttribute('href') || ''); } catch (_) { href = ''; }
        const lm = LIST_RE.exec(href);
        const lp = lm ? lm[1] : '';
        if (lp && !listId) listId = lp;
        // 已知本页 list 时，属于其它 list 的锚点一律丢弃（不抽 id，避免混入推荐/别的列表）
        // 每轮都会重新扫全部锚点，所以按 href 去重计数（报「忽略了几条」而不是「扫了几次」）
        if (lp && listId && lp !== listId) {
          if (!seenForeign[href]) { seenForeign[href] = 1; foreign++; }
          continue;
        }
        const m = ID_RE.exec(href);
        if (!m) continue;
        const id = m[1];
        if (seen[id]) continue;
        seen[id] = 1;
        ids.push(id);
        added++;
        const lid = lp || listId;
        if (lid && listIds.length < LIST_MAX && !seenLists[lid]) { seenLists[lid] = 1; listIds.push(lid); }
        if (ids.length >= limit) break;
      }
      return added;
    }

    function findScroller() {
      let node = null;
      try {
        const first = document.querySelector(SEL);
        node = first && first.parentElement ? first.parentElement : null;
      } catch (_) { node = null; }
      while (node) {
        try {
          const cs = getComputedStyle(node);
          if (/(auto|scroll)/.test((cs && cs.overflowY) || '') && node.scrollHeight > node.clientHeight + 20) return node;
        } catch (_) {}
        node = node.parentElement;
      }
      return document.scrollingElement || document.documentElement || null;
    }

    function probe() {
      let text = '';
      try { text = String((document.body && document.body.innerText) || '').slice(0, 2000); } catch (_) { text = ''; }
      if (!text) return '';
      if (/Sign in to confirm|confirm you'?re not a bot|机器人验证|请登录/i.test(text)) return 'login';
      // std: STD-057 | RFC 9110 | 只认带 HTTP/状态码 前缀的 4xx 与明确短语；页面统计数字（412 播放等）不触发
      if (/(?:HTTP|状态码)\s*(?:403|429)(?![0-9])|too many requests|请求过于频繁/i.test(text)) return 'risk';
      return '';
    }

    const early = probe();
    if (early === 'login') {
      return { ok: true, ids, listId, listIds, foreign, scanned: 0, atEnd: false, noNewRounds: 0, login: true, reason: '需要登录' };
    }
    if (early === 'risk') {
      return { ok: true, ids, listId, listIds, foreign, scanned: 0, atEnd: false, noNewRounds: 0, risk: true, reason: '被风控拦截' };
    }

    let scanned = 0;
    let prevTop = 0;
    let stuck = 0;
    let noNew = 0;
    let atEnd = false;
    let reason = '';
    collect();
    while (scanned < maxRounds) {
      if (ids.length >= limit) { reason = '达到上限'; break; }
      const box = findScroller();
      scanned++;
      let top = 0;
      let ch = 0;
      let sh = 0;
      try {
        if (box) {
          ch = Number(box.clientHeight) || 0;
          sh = Number(box.scrollHeight) || 0;
          prevTop = Number(box.scrollTop) || 0;
          box.scrollTop = prevTop + Math.max(600, Math.round(ch * 0.9));
          top = Number(box.scrollTop) || 0;
        }
      } catch (_) {}
      await sleep(delayMs);
      const added = collect();
      if (ids.length >= limit) { reason = '达到上限'; break; }
      if (added === 0) noNew++; else noNew = 0;
      const reachedEnd = sh > 0 && top + ch >= sh - 8;
      if (reachedEnd && added === 0) { atEnd = true; reason = '已到底'; break; }
      if (top === prevTop) stuck++; else stuck = 0;
      if (stuck >= 2) { reason = '无法滚动'; break; }
      if (noNew >= 5) { reason = '连续 5 轮无新增'; break; }
      const late = added === 0 ? probe() : '';
      if (late === 'login') {
        return { ok: true, ids, listId, listIds, foreign, scanned, atEnd, noNewRounds: noNew, login: true, reason: '需要登录' };
      }
      if (late === 'risk') {
        return { ok: true, ids, listId, listIds, foreign, scanned, atEnd, noNewRounds: noNew, risk: true, reason: '被风控拦截' };
      }
    }
    // 空结果且明确忽略了别的列表的锚点：说清原因（仍 ok:true，由宿主 listMatch 判死）
    if (ids.length === 0 && foreign > 0) reason = `页面上的视频属于其它播放列表（已忽略 ${foreign} 条）`;
    if (!reason) reason = scanned === 0 ? '页面上没有视频链接' : '轮次上限';
    return { ok: true, ids, listId, listIds, foreign, scanned, atEnd, noNewRounds: noNew, reason };
  } catch (e) {
    return { __err: '收集 YouTube 播放列表失败：' + String((e && e.message) || e) };
  }
}

/* ── 通用页面等待 / DOM 快照 ──────────────────────────────────────────────────
 * 这两个是「任何站点都用得上」的只读能力：
 *   page_wait —— 等某个选择器 / 正文关键词 / 页面全局路径变真（宁可多等一次，也不让模型瞎重试）；
 *   page_dom  —— 把某个区域的 DOM 压成缩进文本（比整页 innerText 更有结构，比 snapshot 更轻）。
 * 完全自包含：executeScript 只序列化函数源码，不能引用外层变量、不能引用 PAGE。
 * expr 只支持 page_probe 风格的点分路径（window.xxx.yyy），**不 eval、不 new Function**。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 自包含、不 throw（统一 {__err}）、返回值可 JSON 序列化
 * std: STD-006 | OWASP Top 10 2021 A03 | 不执行任意表达式；页面文本只当数据
 */
async function waitForPage(sel, text, expr, timeoutMs, pollMs) {
  try {
    if (typeof document === 'undefined') return { __err: '不在页面里（没有 document），无法等待页面元素。' };
    var selS = String(sel == null ? '' : sel).trim();
    var textS = String(text == null ? '' : text);
    var pathS = String(expr == null ? '' : expr).trim();
    if (pathS.slice(0, 7) === 'window.') pathS = pathS.slice(7);
    if (!selS && !textS && !pathS) return { __err: 'page_wait 需要 selector / text / expr 至少一个条件。' };
    var total = Math.max(100, Math.min(60000, Number(timeoutMs) || 8000));
    var step = Math.max(50, Math.min(2000, Number(pollMs) || 250));
    var t0 = Date.now();

    // 返回 '' = 条件已满足；否则返回「还在等什么」（中文，超时直接用）
    function pending() {
      if (selS) {
        var el = null;
        try { el = document.querySelector(selS); } catch (e) { return '选择器非法：' + String((e && e.message) || e); }
        if (!el) return '等元素出现：' + selS;
      }
      if (textS) {
        var body = '';
        try { body = String((document.body && (document.body.innerText || document.body.textContent)) || ''); } catch (_) { body = ''; }
        if (body.indexOf(textS) < 0) return '等正文出现「' + textS.slice(0, 40) + '」';
      }
      if (pathS) {
        var segs = pathS.split('.');
        var cur = window;
        var bad = '';
        for (var i = 0; i < segs.length; i++) {
          try {
            if (cur == null) { bad = '中间值为空'; break; }
            cur = cur[segs[i]];
          } catch (e) { bad = String((e && e.message) || e); break; }
        }
        if (bad || !cur) return '等 ' + pathS + ' 为真值' + (bad ? '（' + bad + '）' : '');
      }
      return '';
    }

    // MutationObserver 只用来「提前唤醒」，不承担正确性；轮询兜底保证最终一定判得出来
    var notify = null;
    var obs = null;
    try {
      if (typeof MutationObserver === 'function' && document.documentElement) {
        obs = new MutationObserver(function () { if (notify) notify(); });
        obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      }
    } catch (_) { obs = null; }

    function waitTick(ms) {
      return new Promise(function (resolve) {
        var t = setTimeout(function () { notify = null; resolve(); }, ms);
        notify = function () { try { clearTimeout(t); } catch (_) {} notify = null; resolve(); };
      });
    }

    try {
      while (true) {
        var why = pending();
        if (!why) return { ok: true, waitedMs: Date.now() - t0, reason: '条件已满足' };
        var waited = Date.now() - t0;
        if (waited >= total) return { ok: false, waitedMs: waited, reason: '超时 ' + total + 'ms：' + why };
        await waitTick(Math.min(step, Math.max(30, total - waited)));
      }
    } finally {
      if (notify) { try { notify(); } catch (_) {} }
      if (obs) { try { obs.disconnect(); } catch (_) {} }
    }
  } catch (e) {
    return { __err: '等待页面失败：' + String((e && e.message) || e) };
  }
}

/**
 * 区域 DOM → 缩进文本（`tag#id.class [attr=…] "直接文本"`）。
 * 跳过 script/style/noscript 等噪音；按 maxChars 截断、按 maxDepth 限深。
 */
function domSnapshot(sel, maxChars, maxDepth) {
  try {
    if (typeof document === 'undefined') return { __err: '不在页面里（没有 document），读不到 DOM。' };
    var rootSel = String(sel == null ? '' : sel).trim();
    if (!rootSel) return { __err: 'page_dom 需要 selector（例如 "main"、"#app"、"article"）。' };
    var root = null;
    try { root = document.querySelector(rootSel); } catch (e) { return { __err: '选择器非法：' + String((e && e.message) || e) }; }
    if (!root) return { __err: '没找到元素：' + rootSel + '（先确认页面已加载，或换个 selector）' };
    var budget = Math.max(200, Math.min(20000, Number(maxChars) || 6000));
    var depthMax = Math.max(1, Math.min(20, Number(maxDepth) || 6));
    var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, LINK: 1, META: 1, TEMPLATE: 1, HEAD: 1 };
    var out = [];
    var used = 0;
    var truncated = false;

    function clip(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; }

    function lineOf(el) {
      var tag = String(el.tagName || '').toLowerCase();
      var s = tag || '?';
      try { if (el.id) s += '#' + String(el.id); } catch (_) {}
      var cls = '';
      try { cls = typeof el.className === 'string' ? el.className : ''; } catch (_) { cls = ''; }
      cls = String(cls).trim();
      if (cls) {
        var parts = cls.split(/\s+/).slice(0, 3);
        s += '.' + parts.join('.');
      }
      var attrs = [];
      try {
        var list = el.attributes || [];
        for (var i = 0; i < list.length && attrs.length < 3; i++) {
          var a = list[i];
          var nm = String(a.name || '');
          if (nm === 'id' || nm === 'class' || nm === 'style') continue;
          attrs.push(nm + '=' + clip(String(a.value == null ? '' : a.value), 30));
        }
      } catch (_) {}
      if (attrs.length) s += ' [' + attrs.join(' ') + ']';
      var direct = '';
      try {
        var kids = el.childNodes || [];
        for (var j = 0; j < kids.length; j++) {
          if (kids[j] && kids[j].nodeType === 3) direct += String(kids[j].nodeValue || '') + ' ';
        }
        direct = direct.replace(/\s+/g, ' ').trim();
      } catch (_) { direct = ''; }
      if (direct) s += ' "' + clip(direct, 60) + '"';
      return s;
    }

    function walk(el, depth, indent) {
      if (truncated) return;
      var tag = String(el.tagName || '').toUpperCase();
      if (SKIP[tag]) return;
      var line = new Array(indent + 1).join('  ') + lineOf(el);
      if (used + line.length > budget) { truncated = true; return; }
      out.push(line);
      used += line.length + 1;
      if (depth >= depthMax) {
        var more = 0;
        try { more = (el.children || []).length; } catch (_) { more = 0; }
        if (more > 0) { out[out.length - 1] += '  …（还有 ' + more + ' 个子节点，depth 已到上限）'; }
        return;
      }
      var children = [];
      try { children = el.children || []; } catch (_) { children = []; }
      for (var i = 0; i < children.length; i++) {
        walk(children[i], depth + 1, indent + 1);
        if (truncated) return;
      }
    }

    walk(root, 0, 0);
    var text = out.join('\n');
    if (truncated) text += '\n…（已截断：调小 selector 范围，或加大 maxChars / maxDepth）';
    return { ok: true, lines: out.length, chars: text.length, truncated: truncated, text: text };
  } catch (e) {
    return { __err: '读 DOM 失败：' + String((e && e.message) || e) };
  }
}

/* ── 标签页录音：页面侧只读 <video> 状态 + 准备/恢复播放 ────────────────────────
 * 只碰第一个 <video>（YouTube / 抖音 / B 站都只有一个主播放器）；不改 muted（那是 chrome.tabs 的事）。
 * 全部自包含：不得引用外层变量（chrome.scripting 只序列化函数源码）。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 注入函数必须自包含
 */
function recordProbe() {
  try {
    // 可见性是录音能否成立的必要条件：后台页抖音播放器不初始化/会停音频。
    // 老页面或测试桩没有 visibilityState → 不判断为隐藏（只有显式 hidden 才算隐藏）。
    var visible = true;
    try { if (typeof document.visibilityState === 'string') visible = document.visibilityState !== 'hidden'; } catch (_) {}
    var v = document.querySelector('video');
    if (!v) {
      return { ok: true, hasVideo: false, visible: visible, duration: 0, currentTime: 0, paused: true, ended: false, playbackRate: 1, muted: false, readyState: 0 };
    }
    var d = Number(v.duration);
    var hasDur = isFinite(d) && d > 0;
    return {
      ok: true,
      hasVideo: true,
      visible: visible,
      duration: hasDur ? d : 0,
      currentTime: Number(v.currentTime) || 0,
      paused: !!v.paused,
      ended: !!v.ended,
      playbackRate: Number(v.playbackRate) || 1,
      muted: !!v.muted,
      readyState: Number(v.readyState) || 0,
    };
  } catch (e) {
    return { __err: '读取 <video> 失败：' + String((e && e.message) || e) };
  }
}

function recordPrep(rate) {
  try {
    var v = document.querySelector('video');
    if (!v) {
      return { ok: false, reason: '页面里没有 <video> 元素：先在浏览器里打开视频页并让它开始播放，再录。' };
    }
    var d = Number(v.duration);
    if (!isFinite(d) || d <= 0) {
      return { ok: false, reason: '视频还没加载好（拿不到时长）：等页面播放起来、进度条出现后再试。' };
    }
    var prevRate = Number(v.playbackRate);
    if (!isFinite(prevRate) || prevRate <= 0) prevRate = 1;
    var prev = { playbackRate: prevRate, muted: !!v.muted };
    var r = Number(rate);
    if (!isFinite(r) || r <= 0) r = 1;
    r = Math.max(1, Math.min(2, r));
    var applied = prevRate;
    try { v.playbackRate = r; applied = Number(v.playbackRate) || r; } catch (_) { applied = prevRate; }
    var played = false;
    if (v.paused) {
      try {
        var p = v.play();
        if (p && typeof p.catch === 'function') p.catch(function () {});
        played = true;
      } catch (_) { played = false; }
    }
    return {
      ok: true,
      duration: d,
      currentTime: Number(v.currentTime) || 0,
      prev: prev,
      playbackRate: applied,
      played: played,
    };
  } catch (e) {
    return { __err: '准备播放失败：' + String((e && e.message) || e) };
  }
}

function recordRestore(prev) {
  try {
    var v = document.querySelector('video');
    if (!v) return { ok: true, missing: true };
    var p = prev && typeof prev === 'object' ? prev : {};
    var r = Number(p.playbackRate);
    if (isFinite(r) && r > 0) {
      try { v.playbackRate = r; } catch (_) {}
    }
    return { ok: true, playbackRate: Number(v.playbackRate) || 1 };
  } catch (e) {
    return { ok: false };
  }
}

/* ── 页面内录音：<video>.captureStream() + MediaRecorder（**无需任何授权**）──────────
 * 参数：rate 播放倍速（1–2）；fromStart=true 时先把 currentTime 归零再播（录音兜底要从头转写）。
 * 为什么不用 chrome.tabCapture.getMediaStreamId：
 *   background.js 设了 setPanelBehavior({openPanelOnActionClick:true})，点图标只切侧栏；
 *   Chrome 的 extension_action_runner#RunAction 在这种情形**提前 return kToggleSidePanel**，
 *   跳过 GrantTabPermissions → tab 级 kTabCaptureForTab 永远拿不到，
 *   生产形态下 getMediaStreamId 必然报 "Extension has not been invoked for the current page"。
 * captureStream 拿的是 <video> 元素自己的输出流：不需要 tabCapture / activeTab，
 *   也不受标签页静音位影响（只要元素 muted=false；音频只走本机内存 → 分片回传）。
 * 三个函数共用 window.__DSH_REC，所以宿主的三次注入必须落在**同一个 world**
 *   （lib/host-chrome.js 统一用 world:'MAIN'）。宿主轮询 drain 后再从数组里移除，边录边传，内存不涨。
 * std: STD-001 | Chrome MV3 scripting.executeScript | 完全自包含、不引用外层变量、不 throw（一律 {__err}）、返回值可 JSON 序列化
 * std: STD-004 | RFC 2119/8174 | 没有 video / 不支持 captureStream / 没有音轨必须给可归因码，不得用空音频冒充成功
 * std: STD-163 | PIPL 2021 最小必要 | 音频只在页面会话内存（Blob）→ 宿主分片回传；不落盘、不外发
 */
function recordStart(rate, fromStart, seekSec) {
  /* 本函数是页面注入函数：完全自包含（辅助函数定义在体内）、任何异常都收敛为 {__err}、
   * 返回值可 JSON 序列化；Chrome 会等待返回的 Promise（executeScript settled value）。
   * std: STD-001 | Chrome MV3 scripting.executeScript | 自包含 + async 返回值被等待
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面对象（video / buffered / play()）一律当不可信输入
   * std: STD-193 | W3C HTML Standard（HTMLMediaElement）| 判据只用 readyState / currentTime / seeking / buffered 标准属性
   */
  async function run() {
    var doc = typeof document !== 'undefined' ? document : null;
    if (!doc) return { __err: 'no-video' };

    // 隐藏页不解码/会被站点暂停，录出来只会是 0 字节或半截；开录前显式拦下，别把真因说成「查音量」。
    var hiddenNow = false;
    try { hiddenNow = doc.visibilityState === 'hidden' || doc.hidden === true; } catch (_) {}
    if (hiddenNow) return { __err: 'page-hidden' };

    // ── ① 选对 <video>（AC1）：抖音作品页常有「空占位 video」排在真播放器前面 ──
    // 优先级：videoWidth>0 且 readyState>=2 → duration 有限且>0 → 第一个
    var list = [];
    try {
      if (typeof doc.querySelectorAll === 'function') {
        var all = doc.querySelectorAll('video');
        for (var li = 0; li < (all ? all.length : 0); li++) list.push(all[li]);
      } else if (typeof doc.querySelector === 'function') {
        var one = doc.querySelector('video');
        if (one) list.push(one);
      }
    } catch (_) { list = []; }
    if (!list.length) return { __err: 'no-video' };
    var pick = null;
    var pickIndex = 0;
    for (var a = 0; a < list.length; a++) {
      try {
        var va = list[a];
        if (va && Number(va.videoWidth) > 0 && Number(va.readyState) >= 2) { pick = va; pickIndex = a; break; }
      } catch (_) {}
    }
    if (!pick) {
      for (var b = 0; b < list.length; b++) {
        try {
          var vb = list[b];
          var db = Number(vb && vb.duration);
          if (isFinite(db) && db > 0) { pick = vb; pickIndex = b; break; }
        } catch (_) {}
      }
    }
    if (!pick) { pick = list[0]; pickIndex = 0; }
    if (!pick) return { __err: 'no-video' };
    var videoCount = list.length;
    var v = pick;

    // 上一轮残留：先停掉（幂等），避免两条录制往同一个 __DSH_REC 里写。
    // 必须放在**所有 await 之前**（并发两次 recordStart 时先到者先清场）。
    try {
      var old = window.__DSH_REC;
      if (old && old.recorder && old.recorder.state !== 'inactive') old.recorder.stop();
    } catch (_) {}

    var d = Number(v.duration);
    var duration = isFinite(d) && d > 0 ? d : 0;
    var prevRate = Number(v.playbackRate);
    if (!isFinite(prevRate) || prevRate <= 0) prevRate = 1;
    // 复原用：结束/失败都要把页面恢复原状（muted / playbackRate / paused）——在改动之前取快照
    var prev = { playbackRate: prevRate, muted: !!v.muted, paused: !!v.paused };

    // 失败出口统一走这里：改了 muted/playbackRate 之后就算中途失败，也不能把页面留在被改过的状态。
    // （宿主 finally 会再调 recordStop；既没有 state 时有这个兜底才不会漏恢复。）
    function fail(code) {
      try { v.playbackRate = prev.playbackRate; } catch (_) {}
      try { v.muted = !!prev.muted; } catch (_) {}
      try { if (prev.paused === true && !v.ended) v.pause(); } catch (_) {}
      // captureStream 已经建出来的音轨也要释放，否则失败后流会一直占着解码/录音资源。
      try {
        if (stream && typeof stream.getTracks === 'function') {
          var ts = stream.getTracks() || [];
          for (var ti = 0; ti < ts.length; ti++) { try { ts[ti].stop(); } catch (_) {} }
        }
      } catch (_) {}
      return { __err: code };
    }

    var r = Number(rate);
    if (!isFinite(r) || r <= 0) r = 1;
    r = Math.max(1, Math.min(2, r));

    // 自包含等待器：setTimeout 轮询 + Date.now 截止（不引用外层标识符）
    function waitUntil(pred, timeoutMs, stepMs) {
      return new Promise(function (resolve) {
        var started = Date.now();
        function tick() {
          var okNow = false;
          try { okNow = pred() === true; } catch (_) { okNow = false; }
          if (okNow) { resolve(true); return; }
          if (Date.now() - started >= timeoutMs) { resolve(false); return; }
          try { setTimeout(tick, stepMs); } catch (_) { resolve(false); }
        }
        tick();
      });
    }

    // TimeRanges 是否覆盖 [from, from+len]（start<=from 且 end-from>=len）
    function covers(range, from, len) {
      try {
        var n = Number(range && range.length) || 0;
        for (var i = 0; i < n; i++) {
          var s = Number(range.start(i));
          var e = Number(range.end(i));
          if (!isFinite(s) || !isFinite(e)) continue;
          if (s <= from && e - from >= len) return true;
        }
      } catch (_) {}
      return false;
    }

    // ── ② 开录前确认真的在播（AC2）：必须在 captureStream 之前；失败不建 MediaRecorder、不改页面 ──
    // 可测性门（design §7.1）：只对标准媒体元素（有数字 readyState）强制进度确认。
    // 生产环境 HTMLMediaElement.readyState 恒为 0–4 → 严格分支必走；非标准测试桩如实回执 playingConfirmed:false。
    var measurable = typeof v.readyState === 'number';
    var playingConfirmed = false;
    // 「确认在播」总预算 5000ms：play() 与进度等待共用同一个截止时刻。
    // play() 在媒体永不起来时（MSE 卡流 / 无数据）可长期 pending，裸 await 会让 executeScript 永不 settle。
    // std: STD-193 | W3C HTML Standard（HTMLMediaElement）| play() 返回 Promise 且可长期 pending；调用方必须给上界
    // std: STD-005 | OWASP ASVS 4.0.3 V5 | play() 可能同步抛错，一律收敛为 {__err}
    var confirmDeadline = Date.now() + 5000;
    // 入口即「已播完」（ended）也必须重新播：浏览器对 ended 元素 play() 会从头续播，
    // 不调 play 就对暂停元素 captureStream → 0 帧 → 0 字节，还会把真因（根本没在播）误归因成「查音量」。
    // std: STD-193 | W3C HTML Standard（HTMLMediaElement）| ended 元素的 play() 语义：从头续播并复位 ended
    var entryEnded = v.ended === true;
    if (entryEnded) { try { v.currentTime = 0; } catch (_) {} }
    var playState = 'none';
    if (v.paused || entryEnded) {
      try {
        var pp = v.play();
        if (pp && typeof pp.then === 'function') {
          playState = 'pending';
          // 两个回调都要挂：否则 play() 之后的 reject 变成未处理拒绝
          pp.then(function () { playState = 'ok'; }, function () { playState = 'blocked'; });
        } else {
          playState = 'ok';
        }
      } catch (_) { playState = 'blocked'; }
    }
    if (playState === 'blocked') return fail('autoplay-blocked');
    if (playState === 'pending') {
      // 让「立即 settle」的 play()（真实浏览器常见）先落地，避免多花一次轮询
      await Promise.resolve();
      if (playState === 'blocked') return fail('autoplay-blocked');
      if (playState === 'pending') {
        var playSettled = await waitUntil(function () { return playState !== 'pending'; }, 5000, 50);
        if (playState === 'blocked') return fail('autoplay-blocked');
        if (!playSettled) {
          // 5s 内 play() 仍未 settle：归因为「没确认到在播放」，复原暂停位（I2），绝不空等
          return fail('not-playing');
        }
      }
    }
    if (measurable) {
      var t0 = Number(v.currentTime);
      if (!isFinite(t0)) t0 = 0;
      // 进度等待只花掉「确认在播」预算的余额（play() 已经用掉的不重复计）
      var remainMs = confirmDeadline - Date.now();
      if (!isFinite(remainMs) || remainMs <= 0) remainMs = 1;
      var advanced = await waitUntil(function () {
        var cur = Number(v.currentTime);
        var moved = (isFinite(cur) ? cur : 0) - t0;
        if (moved > 0.5) return true;
        // `ended` 只允许作「等待期间自然播完且确实走了一小段」的通过理由；
        // 入口即 ended（entryEnded）不得短路，否则暂停元素会被误判成「已确认在播」。
        return !entryEnded && v.ended === true && moved > 0;
      }, remainMs, 50);
      if (!advanced) {
        // 失败不污染页面（I2）：刚才 play() 可能已经把「原本暂停」的元素叫醒（含 ended 入口），退回暂停
        return fail('not-playing');
      }
      playingConfirmed = true;
    }

    // 等待进度期间标签页可能被切到后台（并行任务互相抢焦点）：此时确认继续也没有音轨。
    try { if (doc.visibilityState === 'hidden' || doc.hidden === true) return fail('page-hidden'); } catch (_) {}

    // 元素静音位会静音输出流 → 确认在播之后才解除（失败路径不污染页面）
    try { v.muted = false; } catch (_) {}
    try { v.playbackRate = r; } catch (_) {}

    // ── ③ seek：fromStart=true → 拨回 0；显式 seekSec≥0 → 拨到指定秒（含 0；长视频分段用）──
    // 超时 / seek 抛错 → 不报假成功：notBuffered=true，由调用方决定降级或报错
    var hasSeek = seekSec !== undefined && seekSec !== null && seekSec !== '';
    var seekNum = Number(seekSec);
    var seekTarget = -1;
    if (hasSeek && isFinite(seekNum) && seekNum >= 0) seekTarget = seekNum;
    else if (fromStart === true) seekTarget = 0;
    var seeked = false;
    var notBuffered = false;
    var bufferedVerified = false;
    if (seekTarget >= 0) {
      var seekOk = true;
      try { v.currentTime = seekTarget; } catch (_) { seekOk = false; }
      if (!seekOk) {
        notBuffered = true;
      } else if (typeof v.buffered !== 'undefined' && v.buffered !== null) {
        var ready = await waitUntil(function () {
          return v.seeking !== true && covers(v.buffered, seekTarget, 1);
        }, 8000, 100);
        // bufferedVerified = 「已等到目标位置缓冲」而非「buffered 可读」：超时降级时必须是 false，
        // 否则同一回执会出现「已验证」+「没缓冲」自相矛盾。
        if (ready) { seeked = true; bufferedVerified = true; }
        else { notBuffered = true; }
      } else {
        // buffered 不可读（非标准桩）→ 无法验证 ≠ 失败
        seeked = true;
      }
    }

    // seek/等缓冲也可能花了数秒：再确认一次页面仍可见，隐藏就恢复后失败。
    try { if (doc.visibilityState === 'hidden' || doc.hidden === true) return fail('page-hidden'); } catch (_) {}

    // ── ④ captureStream / 音轨 / mime / MediaRecorder（既有逻辑，逐字不动）──────────
    var stream = null;
    try {
      if (typeof v.captureStream === 'function') stream = v.captureStream();
      else if (typeof v.mozCaptureStream === 'function') stream = v.mozCaptureStream();
    } catch (_) { stream = null; }
    if (!stream) return fail('no-capture');

    var tracks = [];
    try { tracks = stream.getAudioTracks ? stream.getAudioTracks() : []; } catch (_) { tracks = []; }
    if (!tracks || !tracks.length) return fail('no-audio-track');
    if (typeof MediaRecorder === 'undefined') return fail('no-recorder');

    // mime 顺序与 lib/recorder.js#pickMime 一致：opus → webm → 浏览器默认
    var MIMES = ['audio/webm;codecs=opus', 'audio/webm'];
    var mime = '';
    for (var i = 0; i < MIMES.length; i++) {
      var sup = false;
      try { sup = !!(MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(MIMES[i])); } catch (_) { sup = false; }
      if (sup) { mime = MIMES[i]; break; }
    }
    // 只把音轨交给 MediaRecorder（视频轨不参与录制）
    var recStream = stream;
    try {
      if (typeof MediaStream === 'function') recStream = new MediaStream(tracks);
    } catch (_) { recStream = stream; }

    // 目标码率 24kbps（与 lib/recorder.js#REC_AUDIO_BPS 同值）：10 分钟 ≈1.8MB。
    // 注：注入函数必须完全自包含，不能引用外层常量，故此处内联；改常量时两处同步。
    // 只对 opus 生效（其它容器 audioBitsPerSecond 支持不一致）→ 其余只传 mimeType。
    var REC_BPS = 24000;
    var recOpts = null;
    if (mime) {
      recOpts = mime.toLowerCase().indexOf('opus') >= 0
        ? { mimeType: mime, audioBitsPerSecond: REC_BPS }
        : { mimeType: mime };
    }

    var rec = null;
    try {
      rec = recOpts ? new MediaRecorder(recStream, recOpts) : new MediaRecorder(recStream);
    } catch (_) {
      // 构造器拒绝 audioBitsPerSecond（个别实现）→ 退化为只传 mimeType，不丢录音
      try {
        rec = mime ? new MediaRecorder(recStream, { mimeType: mime }) : new MediaRecorder(recStream);
      } catch (e2) { rec = null; mime = ''; }
    }
    if (!rec) return fail('recorder-failed');

    var store = {
      chunks: [], bytes: 0, startedAt: Date.now(), state: 'recording',
      duration: duration, mime: mime || String(rec.mimeType || ''),
      prev: prev, recorder: rec, stream: stream,
      // 复原必须作用在「本函数选中的这个元素」上：多 <video> 页面上第一个常常是空占位。
      // std: STD-193 | W3C HTML Standard（HTMLMediaElement）| 复原 muted / playbackRate / paused 的对象 = 被采集的那个元素
      video: v,
    };
    window.__DSH_REC = store;
    // 只存 Blob，不留 base64（内存不随录制时长翻倍）
    rec.ondataavailable = function (ev) {
      try {
        if (!ev || !ev.data) return;
        var size = Number(ev.data.size) || 0;
        if (size <= 0) return;
        store.chunks.push(ev.data);
        store.bytes += size;
      } catch (_) {}
    };
    rec.onerror = function () { store.state = 'error'; };
    rec.onstop = function () { if (store.state !== 'error') store.state = 'stopped'; };
    try {
      var onEnded = function () {
        try { if (rec.state !== 'inactive') rec.stop(); } catch (_) {}
      };
      store.onEnded = onEnded;
      v.addEventListener('ended', onEnded);
    } catch (_) {}
    try { rec.start(1000); } catch (_) { return fail('recorder-failed'); }
    // 回执即观测面（design §6）：选谁 / 是否确认在播 / 是否等到缓冲。只加布尔与下标，不含 URL/src。
    return {
      ok: true, mime: store.mime, duration: duration, playbackRate: r, muted: !!v.muted,
      fromStart: seekTarget === 0 && !notBuffered,
      seekedFrom: seekTarget > 0 ? seekTarget : 0,
      playingConfirmed: playingConfirmed,
      seeked: seeked,
      notBuffered: notBuffered,
      bufferedVerified: bufferedVerified,
      videoIndex: pickIndex,
      videoCount: videoCount,
    };
  }

  return run().catch(function (e) {
    // 兜底：任何未预期异常都收敛为可序列化的 __err（绝不 throw 出去让宿主拿 undefined）
    return { __err: String((e && e.message) || e) };
  });
}

/* 取一片（≤maxBytes）已录数据 → base64。
 * 头部块大于剩余额度时切开，剩余留在队列里 —— 边录边传，且**不丢字节**（单测盯这条）。
 * 不阻塞录制：只做 Blob 切分 + arrayBuffer + btoa。
 * std: STD-005 | OWASP ASVS 4.0.3 V12 | 单次回传有上限，超出必须分片
 */
async function recordPoll(maxBytes) {
  try {
    var store = typeof window !== 'undefined' ? window.__DSH_REC : null;
    if (!store) return { __err: 'no-recorder-state' };
    var cap = Number(maxBytes);
    if (!isFinite(cap) || cap <= 0) cap = 1048576;
    cap = Math.max(1, Math.min(4194304, Math.floor(cap)));

    var picked = [];
    var want = 0;
    while (store.chunks.length && want < cap) {
      var head = store.chunks[0];
      var size = Number(head && head.size) || 0;
      if (size <= 0) { store.chunks.shift(); continue; }
      if (want + size <= cap) {
        store.chunks.shift();
        picked.push(head);
        want += size;
        continue;
      }
      var room = cap - want;
      var piece = null;
      try { piece = head.slice(0, room); } catch (_) { piece = null; }
      if (!piece) break;
      try { store.chunks[0] = head.slice(room); } catch (_) { store.chunks.shift(); }
      picked.push(piece);
      want += room;
    }

    var base64 = '';
    var got = 0;
    if (picked.length) {
      var blob = new Blob(picked, { type: store.mime || '' });
      var buf = await blob.arrayBuffer();
      var u8 = new Uint8Array(buf || new ArrayBuffer(0));
      got = u8.length;
      var bin = '';
      var STEP = 8192;
      for (var i = 0; i < u8.length; i += STEP) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + STEP, u8.length)));
      }
      base64 = u8.length ? btoa(bin) : '';
    }

    var state = String(store.state || 'recording');
    // 必须读 recordStart 选中的那个元素：与首段占位 <video> 混用会让「到片尾即停」看错进度。
    var v = null;
    try { v = store.video || (typeof document !== 'undefined' ? document.querySelector('video') : null); } catch (_) { v = null; }
    var visible = true;
    try { if (typeof document !== 'undefined' && typeof document.visibilityState === 'string') visible = document.visibilityState !== 'hidden'; } catch (_) {}
    return {
      ok: true,
      state: state,
      base64: base64,
      bytes: got,
      // done：录制已结束且队列已排空（宿主据此收尾；只排空一半会拿到 done:false）
      done: state !== 'recording' && store.chunks.length === 0,
      mime: String(store.mime || ''),
      seconds: Math.max(0, Math.round((Date.now() - (Number(store.startedAt) || Date.now())) / 1000)),
      currentTime: v ? (Number(v.currentTime) || 0) : 0,
      duration: Number(store.duration) || 0,
      visible: visible,
      totalBytes: Number(store.bytes) || 0,
    };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

/* 停止并复原页面（幂等）：等 final chunk 入列（≤1.5s），释放音轨，恢复 muted/playbackRate/paused。
 * 重复调用安全（宿主 finally 里还会再调一次）。
 */
async function recordStop() {
  try {
    var store = typeof window !== 'undefined' ? window.__DSH_REC : null;
    // 没开过录音就只报 missing，绝不碰页面（此前会把第一个 <video> 的倍速强制改成 1）。
    if (!store) return { ok: true, state: 'stopped', bytes: 0, missing: true };
    var v = null;
    // 复原对象必须是 recordStart 选中的那个元素（多 <video> 页面：占位在前、真播放器在后）。
    // 取错元素会把「用户正在看的那一个」暂停/静音/改倍速，且被采集元素的状态永远回不去（I2）。
    // std: STD-193 | W3C HTML Standard（HTMLMediaElement）| muted / playbackRate / paused 按被采集元素复原
    // std: STD-001 | Chrome MV3 scripting.executeScript | 选中元素经 world 级 __DSH_REC 传递（三次注入同 world）
    try { v = store.video || null; } catch (_) { v = null; }
    if (!v) { try { v = typeof document !== 'undefined' ? document.querySelector('video') : null; } catch (_) { v = null; } }
    var rec = store.recorder;
    if (rec && rec.state !== 'inactive') {
      try { rec.stop(); } catch (_) {}
      var t0 = Date.now();
      while (store.state === 'recording' && Date.now() - t0 < 1500) {
        await new Promise(function (res) { setTimeout(res, 50); });
      }
    }
    store.state = 'stopped';
    // 每轮 recordStart 都会挂一个 ended 监听：不摘会随重试累积（旧闭包会反复 stop 已停的录音器）。
    try {
      if (v && store.onEnded && typeof v.removeEventListener === 'function') v.removeEventListener('ended', store.onEnded);
    } catch (_) {}
    // 释放音轨（不影响 <video> 元素本身的播放）
    try {
      if (store.stream && store.stream.getTracks) {
        var all = store.stream.getTracks() || [];
        for (var i = 0; i < all.length; i++) { try { all[i].stop(); } catch (_) {} }
      }
    } catch (_) {}
    if (v) {
      var prev = store.prev || {};
      var pr = Number(prev.playbackRate);
      if (isFinite(pr) && pr > 0) { try { v.playbackRate = pr; } catch (_) {} }
      try { v.muted = !!prev.muted; } catch (_) {}
      if (prev.paused === true && !v.ended) { try { v.pause(); } catch (_) {} }
    }
    var pending = 0;
    try {
      for (var j = 0; j < store.chunks.length; j++) pending += Number(store.chunks[j] && store.chunks[j].size) || 0;
    } catch (_) { pending = 0; }
    return {
      ok: true, state: 'stopped', bytes: Number(store.bytes) || 0,
      mime: String(store.mime || ''), pendingBytes: pending,
      seconds: Math.max(0, Math.round((Date.now() - (Number(store.startedAt) || Date.now())) / 1000)),
    };
  } catch (e) {
    return { ok: false, __err: String((e && e.message) || e) };
  }
}

if (typeof globalThis !== 'undefined') {
  globalThis.PAGE = {
    snapshotPage, elementMeta, clickElement, doubleClickElement, typeIntoElement, dragElement,
    mouseGestureElement, pressKeyOnElement, selectTextInElement, scrollPage,
    pageRequest, pageProbe, fetchMediaChunk,
    waitForPage, domSnapshot,
    youtubePlayer, youtubeCaptionText, youtubeMedia, douyinInfo, douyinComments, douyinListIds,
    douyinPlayAddr, douyinDetailPlayAddr, biliInfo, biliComments, biliListIds, youtubePlaylistIds,
    // 页面内录音（默认路径，无需授权）
    recordStart, recordPoll, recordStop,
    // 旧 tabCapture 路径的页面侧辅助：tabCapture 在生产形态拿不到授权（见上方注释），
    // 默认不使用，保留仅为兼容旧入口与离线单测（recordProbe 仍被 probeRecordSource 用）。
    recordProbe, recordPrep, recordRestore,
  };
}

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
  const label = String(el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('name') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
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

/* ── YouTube 字幕 ────────────────────────────────────────────────────────────
 * 为什么必须在页面里发这个请求：
 *   chrome-extension:// 这个 origin 发 POST /youtubei/v1/player 会被 YouTube 返回 403
 *   （1103 字节的 "Sorry…" 页）。实测与 cookie、UA、请求头都无关，只跟 origin 有关；
 *   注入函数发出的是页面 origin（https://www.youtube.com），所以 200。
 *   反过来，拿到的签名 baseUrl 在扩展侧 fetch 是通的（200），所以正文可以回扩展里取。
 * 为什么用 ANDROID 客户端：
 *   watch 页 HTML 里 WEB 客户端的 baseUrl 抓下来是「200 空 body」（需要 PO token），
 *   ANDROID(20.10.38) 的 player 响应给的 baseUrl 不需要 pot，实测能取到完整字幕。
 * 这两个函数同样受「完全自包含」约束，不许引用外层变量。
 */
async function youtubePlayer(videoId, clientName, clientVersion) {
  try {
    const html = document.documentElement ? document.documentElement.innerHTML : '';
    let key = '';
    try {
      if (typeof ytcfg !== 'undefined' && ytcfg && typeof ytcfg.get === 'function') key = ytcfg.get('INNERTUBE_API_KEY') || '';
    } catch (_) {}
    if (!key) key = (html.match(/"INNERTUBE_API_KEY":"([A-Za-z0-9_-]+)"/) || [])[1] || '';
    if (!key) return { __err: '这个标签页里没有 INNERTUBE_API_KEY（需要在 youtube.com 页面上执行）' };

    const client = { clientName: String(clientName || 'ANDROID'), clientVersion: String(clientVersion || '20.10.38') };
    // IOS 客户端也要 deviceModel，缺了会 400
    if (client.clientName === 'IOS') client.deviceModel = 'iPhone16,2';

    const res = await fetch('https://www.youtube.com/youtubei/v1/player?key=' + encodeURIComponent(key), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: { client }, videoId: String(videoId) }),
      credentials: 'omit',
    });
    if (!res.ok) return { __err: 'player 接口返回 HTTP ' + res.status + '（说明 YouTube 改了接口或拦了这个 origin）' };
    const j = await res.json();
    const ps = j.playabilityStatus || {};
    const vd = j.videoDetails || {};
    const mf = (j.microformat && j.microformat.playerMicroformatRenderer) || {};
    const caps = (j.captions && j.captions.playerCaptionsTracklistRenderer) || {};
    const tracks = (caps.captionTracks || [])
      .map((t, i) => ({
        index: i,
        lang: t.languageCode || '',
        kind: t.kind || '',
        name: (t.name && (t.name.simpleText || (t.name.runs || []).map((r) => r.text).join(''))) || '',
        // &fmt=srv3 会让响应用不了，去掉（同 youtube-transcript-api 的做法）
        baseUrl: String(t.baseUrl || '').replace(/&fmt=srv3/, ''),
      }))
      .filter((t) => t.lang && t.baseUrl);

    // 原语言默认轨下标藏在 audioTracks 里（顶层只有 defaultAudioTrackIndex）。
    // ANDROID 客户端把机翻轨排在 captionTracks 前面，不拿这个下标就会默认选到机翻。
    const audioTracks = caps.audioTracks || [];
    const dai = Number(caps.defaultAudioTrackIndex);
    const defAudio = Number.isFinite(dai) && audioTracks[dai] ? audioTracks[dai] : audioTracks[0];
    const defIdxRaw = defAudio ? Number(defAudio.defaultCaptionTrackIndex) : NaN;
    const defaultCaptionTrackIndex = Number.isFinite(defIdxRaw) ? defIdxRaw : null;

    return {
      ok: true,
      playability: ps.status || '',
      reason: ps.reason || '',
      videoId: String(videoId),
      title: vd.title || '',
      channel: vd.author || '',
      lengthSeconds: Number(vd.lengthSeconds || 0),
      description: vd.shortDescription || '',
      uploadDate: mf.publishDate || mf.uploadDate || '',
      defaultCaptionTrackIndex,
      tracks,
    };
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

if (typeof globalThis !== 'undefined') {
  globalThis.PAGE = {
    snapshotPage, elementMeta, clickElement, doubleClickElement, typeIntoElement, dragElement,
    mouseGestureElement, pressKeyOnElement, selectTextInElement, scrollPage,
    youtubePlayer, youtubeCaptionText,
  };
}

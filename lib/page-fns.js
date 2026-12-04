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

/* 下面三个函数都内联了同一段「按 id 取元素」逻辑，原因是自包含铁律（见文件头）。
 * 改动任意一处时，三处都要同步。 */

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

if (typeof globalThis !== 'undefined') {
  globalThis.PAGE = { snapshotPage, elementMeta, clickElement, typeIntoElement, scrollPage };
}

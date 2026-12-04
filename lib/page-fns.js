/* lib/page-fns.js — 注入到页面执行的函数集（classic script）
 * 关键设计：元素用「注册表」而不是 DOM 属性查找
 *   - 能穿透 open shadow root 和同源 iframe（querySelector 到不了这些地方）
 *   - id 失效时能给出准确原因（元素被移除 vs 没重新快照），而不是静默失败
 * 约束：每个函数必须自包含（chrome.scripting 只序列化函数体，闭包变量拿不到）。
 */

function snapshotPage(limit, mode) {
  const LIMIT = limit || 150;
  const MAX_SCAN = 6000;
  const riskyRe = /提交|确定|确认|下单|支付|付款|购买|结算|删除|发送|保存|授权|登录|注册|开户|转账|退款/;

  const reg = globalThis.__dshReg || (globalThis.__dshReg = { els: new Map(), seq: 0, snap: null });
  reg.els.clear();
  reg.seq = 0;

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
          const id = 'e' + ++reg.seq;
          reg.els.set(id, el);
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

          const key = [tag, label, el.getAttribute('type') || '', el.value || '', el.getAttribute('href') || ''].join('|');
          items.push({ id, key, line });
        }
      }

      // 穿透 open shadow root
      if (el.shadowRoot) walk(el.shadowRoot, 'shadow');

      // 穿透同源 iframe
      const tn = el.tagName;
      if (tn === 'IFRAME' || tn === 'FRAME') {
        let doc = null;
        try { doc = el.contentDocument; } catch (_) { doc = null; }
        if (doc && doc.documentElement) { framesSame++; walk(doc, 'iframe'); }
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
  };

  if (wantDelta) {
    const prevKeys = new Set(prev.keys);
    const fresh = items.filter((it) => !prevKeys.has(it.key));
    const nowKeys = new Set(items.map((it) => it.key));
    res.newElements = fresh.map((it) => it.line).join('\n');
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

  reg.snap = { url, keys: items.map((it) => it.key), scrolled, pageHeight };
  return res;
}

/** 从注册表取元素；失效时给出可操作的原因 */
function resolveEl(id) {
  const reg = globalThis.__dshReg;
  if (!reg || !reg.els) {
    throw new Error('页面还没有做过 snapshot，请先调用 browser_snapshot 获取元素 id。');
  }
  const el = reg.els.get(id);
  if (!el) {
    throw new Error(`元素 id ${id} 不在当前快照里。id 只对最近一次 browser_snapshot 有效，请重新 snapshot 后再操作。`);
  }
  if (!el.isConnected) {
    throw new Error(`元素 ${id} 已从页面移除（弹窗关闭或列表刷新）。请重新调用 browser_snapshot 获取最新 id。`);
  }
  return el;
}

/** 取元素元信息（用于风险判定，不依赖模型自述） */
function elementMeta(id) {
  let el;
  try { el = resolveEl(id); } catch (err) { return { found: false, id, error: err.message }; }
  const riskyRe = /提交|确定|确认|下单|支付|付款|购买|结算|删除|发送|保存|授权|登录|注册|开户|转账|退款/;
  const paymentRe = /支付|付款|下单|结算|购买|转账|退款/;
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
}

/** 真实指针/鼠标事件序列点击（兼容 React / Radix / 原生） */
function clickElement(id) {
  const el = resolveEl(id);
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
}

/** 输入文本：原生 setter + input/change，可选回车提交 */
function typeIntoElement(id, text, submit) {
  const el = resolveEl(id);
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
}

/** 滚动页面 */
function scrollPage(dy) {
  const before = window.scrollY;
  window.scrollBy({ top: dy, behavior: 'smooth' });
  return { ok: true, before: Math.round(before), pageHeight: Math.round(document.documentElement.scrollHeight), viewportHeight: window.innerHeight };
}

if (typeof globalThis !== 'undefined') {
  globalThis.PAGE = { snapshotPage, elementMeta, clickElement, typeIntoElement, scrollPage };
}

/* lib/markdown.js — 极简安全 Markdown 渲染（先转义再解析，不引外部依赖） */
(function (g) {
  const esc = (s) =>
    String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  function safeUrl(u) {
    const s = String(u).trim();
    if (/^(https?:\/\/|mailto:|#|\/)/i.test(s)) return s;
    return '#';
  }

  function inline(s) {
    let out = s;
    // 行内代码先占位，避免内部被其他规则改写
    const codes = [];
    out = out.replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push('<code>' + c + '</code>');
      return '\u0000' + (codes.length - 1) + '\u0000';
    });
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => `<a href="${safeUrl(u)}" target="_blank" rel="noreferrer noopener">${t}</a>`);
    out = out.replace(/(^|[\s（(])(https?:\/\/[^\s<>"）)]+)/g, (_, p, u) => `${p}<a href="${safeUrl(u)}" target="_blank" rel="noreferrer noopener">${u}</a>`);
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
    return out;
  }

  function render(src) {
    let text = String(src == null ? '' : src).replace(/\r\n?/g, '\n');

    // 1. 抽出代码块（保留原文，最后统一转义）
    const fences = [];
    text = text.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
      fences.push({ lang, code });
      return '\n\u0001' + (fences.length - 1) + '\u0001\n';
    });

    // 2. 整体转义，之后所有替换都作用在已转义文本上
    text = esc(text);

    // 3. 行级解析
    const lines = text.split('\n');
    const html = [];
    let para = [];
    let list = null; // 'ul' | 'ol'
    const flushPara = () => {
      if (para.length) {
        html.push('<p>' + inline(para.join(' ')) + '</p>');
        para = [];
      }
    };
    const flushList = () => {
      if (list) {
        html.push(`<${list}>` + (list === 'ul' ? ulBuf : olBuf) + `</${list}>`);
        list = null; ulBuf = ''; olBuf = '';
      }
    };
    let ulBuf = '', olBuf = '';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const t = line.trim();

      if (/^\u0001\d+\u0001$/.test(t)) {
        flushPara(); flushList();
        html.push(t);
        continue;
      }
      if (!t) { flushPara(); flushList(); continue; }

      const h = /^(#{1,6})\s+(.*)$/.exec(t);
      if (h) {
        flushPara(); flushList();
        const lv = Math.min(6, h[1].length);
        html.push(`<h${lv}>${inline(h[2])}</h${lv}>`);
        continue;
      }
      if (/^([-*_])\1{2,}$/.test(t)) { flushPara(); flushList(); html.push('<hr>'); continue; }

      // 表格
      if (t.includes('|') && /^\|?[\s:-]*\|[\s:|-]*$/.test(lines[i + 1] || '')) {
        flushPara(); flushList();
        const cells = (l) => l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        const head = cells(t);
        let body = '';
        i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          body += '<tr>' + cells(lines[i]).map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>';
          i++;
        }
        i--;
        html.push('<table><thead><tr>' + head.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>' + body + '</tbody></table>');
        continue;
      }

      if (/^&gt;\s?/.test(t)) {
        flushPara(); flushList();
        const buf = [];
        while (i < lines.length && /^&gt;\s?/.test(lines[i].trim())) {
          buf.push(lines[i].trim().replace(/^&gt;\s?/, ''));
          i++;
        }
        i--;
        html.push('<blockquote>' + inline(buf.join(' ')) + '</blockquote>');
        continue;
      }

      const ul = /^[-*+]\s+(.*)$/.exec(t);
      if (ul) {
        flushPara();
        if (list !== 'ul') { flushList(); list = 'ul'; }
        ulBuf += '<li>' + inline(ul[1]) + '</li>';
        continue;
      }
      const ol = /^\d+[.)]\s+(.*)$/.exec(t);
      if (ol) {
        flushPara();
        if (list !== 'ol') { flushList(); list = 'ol'; }
        olBuf += '<li>' + inline(ol[1]) + '</li>';
        continue;
      }

      flushList();
      para.push(t);
    }
    flushPara(); flushList();

    // 4. 还原代码块
    let out = html.join('\n');
    out = out.replace(/\u0001(\d+)\u0001/g, (_, i) => {
      const f = fences[Number(i)] || { code: '' };
      const cls = f.lang ? ` class="language-${esc(f.lang)}"` : '';
      return `<pre><code${cls}>${esc(f.code.replace(/\n$/, ''))}</code></pre>`;
    });
    return out;
  }

  g.MD = { render, esc };
})(typeof globalThis !== 'undefined' ? globalThis : window);

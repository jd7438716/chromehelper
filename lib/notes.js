/* lib/notes.js — 笔记库纯函数层（零依赖 / 零 IO / 不引用 chrome 与 document）
 * 职责：元信息规范化、搜索、排序、分组、id 清洗、条目组装。宿主（lib/host-chrome.js）、
 * 侧栏（sidepanel.js）与单测共用同一份口径，避免三处各写一套。
 * std: STD-111 | 项目既有约定 — 分层与测试口径 | 纯函数层零 IO；IIFE 挂 g.NOTES + 可选 module.exports（对齐 lib/douyin.js）
 */
(function (g) {
  // 需要归一成字符串的元信息键（缺字段给空串）
  // folder = 下载目录内的相对子目录（如 视频笔记/抖音/2026-12-14）；旧条目没有该字段 → ''
  const STRING_KEYS = ['title', 'author', 'url', 'awemeId', 'type', 'folder'];

  /**
   * 手写 UTF-8 字节数（代理对按 4 字节；孤立代理按 3 字节）——不依赖 TextEncoder/Buffer。
   * 与 lib/host-chrome.js#utf8Bytes 同算法，但**不跨文件复用**：纯函数层不依赖宿主。
   * std: STD-106 | OWASP ASVS 4.0.3 — V5 输入校验 | 体积按 UTF-8 字节判定，中文笔记不漏判
   */
  function utf8Bytes(str) {
    const s = String(str == null ? '' : str);
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) { n += 4; i++; } else n += 3;
      } else n += 3;
    }
    return n;
  }

  /**
   * 元信息规范化：字符串缺省 ''；tags 逐项 trim 去空（非数组按 []）；createdAt / bytes 缺省 0。
   * **不返回** id / filename / size / content（那几项由 entryFrom 组装）。
   */
  function normalizeMeta(meta) {
    const m = meta && typeof meta === 'object' ? meta : {};
    const out = {};
    for (const k of STRING_KEYS) out[k] = m[k] == null ? '' : String(m[k]);
    out.tags = Array.isArray(m.tags)
      ? m.tags.map((t) => String(t == null ? '' : t).trim()).filter(Boolean)
      : [];
    const created = Number(m.createdAt);
    const bytes = Number(m.bytes);
    out.createdAt = Number.isFinite(created) ? created : 0;
    out.bytes = Number.isFinite(bytes) ? bytes : 0;
    // 键顺序与文档一致（对 JS 语义无影响，只为可读）
    return {
      title: out.title,
      author: out.author,
      url: out.url,
      awemeId: out.awemeId,
      tags: out.tags,
      type: out.type,
      folder: out.folder,
      createdAt: out.createdAt,
      bytes: out.bytes,
    };
  }

  /**
   * 搜索：大小写不敏感，匹配 title / author / tags（join 空格）/ url / folder 任一。
   * list 非数组 → []；空查询 → 浅拷贝（不改原数组）；无命中 → []。
   */
  function searchNotes(list, query) {
    if (!Array.isArray(list)) return [];
    const q = String(query == null ? '' : query).trim().toLowerCase();
    if (!q) return list.slice();
    return list.filter((e) => {
      if (!e || typeof e !== 'object') return false;
      const tags = Array.isArray(e.tags) ? e.tags.join(' ') : '';
      const hay = [e.title, e.author, tags, e.url, e.folder]
        .map((x) => String(x == null ? '' : x))
        .join(' ')
        .toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }

  /**
   * 排序：newest（createdAt 降序）/ oldest（升序）/ title（localeCompare）；非法 by 回落 newest。
   * **返回新数组，不原地改**。
   */
  function sortNotes(list, by) {
    const rows = Array.isArray(list) ? list.slice() : [];
    const at = (e) => {
      const n = Number(e && e.createdAt);
      return Number.isFinite(n) ? n : 0;
    };
    if (by === 'title') {
      rows.sort((a, b) => String((a && a.title) || '').localeCompare(String((b && b.title) || '')));
    } else if (by === 'oldest') {
      rows.sort((a, b) => at(a) - at(b));
    } else {
      rows.sort((a, b) => at(b) - at(a));
    }
    return rows;
  }

  /**
   * 分组：按 folder 归组（空 / 只有空白 → '未分类'）。
   * - 组与组内条目都保持传入顺序（调用方先 sortNotes 再 groupNotes 即可得到「新组在前、组内新在前」）
   * - 返回 [{ key, label, notes }]；key 是原始 folder 字符串，label 是展示名
   * - 非数组 / 非对象条目跳过，不抛错
   * std: STD-107 | OWASP Top 10 2021 — A03 注入（XSS）| label 是纯文本，渲染方仍须 textContent
   */
  function groupNotes(list) {
    const rows = Array.isArray(list) ? list : [];
    const groups = [];
    const byKey = new Map();
    for (const e of rows) {
      if (!e || typeof e !== 'object') continue;
      const key = String(e.folder == null ? '' : e.folder).trim();
      let g = byKey.get(key);
      if (!g) {
        g = { key, label: key || '未分类', notes: [] };
        byKey.set(key, g);
        groups.push(g);
      }
      g.notes.push(e);
    }
    return groups;
  }

  /**
   * id 清洗：String → trim → 非法字符 `[^\p{L}\p{N}._-]` → `-` → 连续 `-` 折叠 → 去首尾 `-`
   * → 截断 ≤120 → 空则 'note'。id 同时是 IndexedDB 主键与工具入参，必须稳定且无分隔符歧义。
   * std: STD-106 | OWASP ASVS 4.0.3 — V5 输入校验 | 只保留字母/数字/._-，限长 120，空回退 'note'
   */
  function sanitizeId(s) {
    let id = String(s == null ? '' : s)
      .trim()
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (id.length > 120) id = id.slice(0, 120);
    return id || 'note';
  }

  /**
   * 条目组装：{id, filename, size, ...normalizeMeta, bytes, contentOmitted, content}。
   * - id = sanitizeId(meta.awemeId || filename)：同一作品重复保存 → 同 id → put 覆盖写
   * - bytes 由本函数按正文重算并强制覆盖 meta.bytes（不信任调用方传入值）
   * - contentOmitted 只在调用方显式传 true 时成立（超 5MB 的降级路径）
   * std: STD-103 | W3C Indexed Database API 3.0 | put 为 upsert，稳定 id 才能「同一笔记覆盖」而不是堆重复条目
   * std: STD-112 | CommonMark 0.30 / GFM（内容完整性）| content 原样 String 存储，不解析、不改写、不重新渲染
   */
  function entryFrom(filename, content, meta) {
    const m = normalizeMeta(meta);
    const src = meta && typeof meta === 'object' ? meta : {};
    const name = String(filename || 'note.md');
    const text = String(content == null ? '' : content);
    return {
      id: sanitizeId(src.awemeId || name),
      filename: name,
      size: text.length,
      title: m.title,
      author: m.author,
      url: m.url,
      awemeId: m.awemeId,
      tags: m.tags,
      type: m.type,
      folder: m.folder,
      createdAt: m.createdAt,
      bytes: utf8Bytes(text),
      contentOmitted: src.contentOmitted === true,
      content: text,
    };
  }

  const API = { normalizeMeta, searchNotes, sortNotes, groupNotes, sanitizeId, entryFrom };
  g.NOTES = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : self);

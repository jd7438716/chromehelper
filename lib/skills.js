/* lib/skills.js — Skill 解析与合并（classic script，无宿主依赖）
 * 格式：Markdown + YAML frontmatter
 *   ---
 *   name: 京东比价
 *   description: 一句话说明（模型靠它决定要不要用）
 *   when: 什么时候该用（更具体的触发条件）
 *   requires: [browser_snapshot, web_search]
 *   ---
 *   正文：具体步骤、站点知识、注意事项
 */
(function (g) {
  /** 拆 frontmatter 与正文 */
  function splitFrontmatter(text) {
    const src = String(text || '').replace(/\r\n?/g, '\n');
    const m = /^---\n([\s\S]*?)\n---\n?/.exec(src);
    if (!m) return { meta: {}, body: src.trim() };
    const meta = {};
    for (const line of m[1].split('\n')) {
      const mm = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
      if (!mm) continue;
      let v = mm[2].trim();
      if (v.startsWith('[') && v.endsWith(']')) {
        meta[mm[1]] = v.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
      } else {
        meta[mm[1]] = v.replace(/^["']|["']$/g, '');
      }
    }
    return { meta, body: src.slice(m[0].length).trim() };
  }

  /** 由 name 生成稳定 id */
  function slug(name) {
    return String(name || '')
      .trim()
      .toLowerCase()
      .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'skill-' + Math.random().toString(36).slice(2, 7);
  }

  /** 解析一份 skill；缺失关键字段返回 null */
  function parseSkill(raw, opts) {
    const o = opts || {};
    const { meta, body } = splitFrontmatter(raw);
    let name = String(meta.name || '').trim();
    if (!name) {
      const h = /^#\s+(.+)$/m.exec(body);
      name = h ? h[1].trim() : '';
    }
    if (!name) return null;
    let description = String(meta.description || '').trim();
    if (!description) description = body.split('\n').find((l) => l.trim()) || '';
    return {
      id: String(meta.id || slug(name)),
      name,
      description: description.slice(0, 200),
      when: String(meta.when || '').trim(),
      requires: Array.isArray(meta.requires) ? meta.requires : [],
      body,
      source: o.source || 'custom',
      updatedAt: o.updatedAt || Date.now(),
    };
  }

  /**
   * 合并：内置 + 自定义，自定义按 id 覆盖内置；disabled 里的 id 过滤掉
   * 返回启用中的 skill 列表（顺序：自定义在前，便于用户自己的优先命中）
   */
  function merge(builtin, custom, disabled) {
    const off = new Set(disabled || []);
    const byId = new Map();
    for (const s of builtin || []) byId.set(s.id, s);
    for (const s of custom || []) byId.set(s.id, s);
    return [...byId.values()].filter((s) => !off.has(s.id));
  }

  /** system prompt 里的索引：只放名字/描述/时机，正文靠 load_skill 取 */
  function indexPrompt(skills, limit) {
    const list = (skills || []).slice(0, limit || 40);
    if (!list.length) return '';
    const lines = list.map((s) => {
      const when = s.when ? `（适用：${s.when}）` : '';
      return `- **${s.id}** — ${s.name}：${s.description}${when}`;
    });
    return [
      '',
      '## 可用的 Skill',
      'skill 是一套已经验证过的做法（站点知识 + 步骤）。**不要凭名字猜内容**，要执行先调用 `load_skill` 取正文，再按正文操作。',
      '如果用户的需求和某个 skill 的适用条件吻合，优先用该 skill，而不是自由发挥。',
      '',
      ...lines,
    ].join('\n');
  }

  g.SKILLS = { splitFrontmatter, slug, parseSkill, merge, indexPrompt };
})(typeof globalThis !== 'undefined' ? globalThis : self);

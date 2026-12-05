/* lib/video.js — YouTube 字幕 → Markdown（纯函数，无宿主依赖，classic script）
 *
 * 为什么单独一层：URL 解析、字幕 XML 解析、语言选择、Markdown 组装全是纯计算，
 * 跟 chrome.* 无关，所以能在 dev/test-video.mjs 里逐条单测。
 * 网络那半截在 lib/page-fns.js（页面注入）和 lib/host-chrome.js（工具）里。
 *
 * 格式参照 JimmySadek/video-fetcher-to-markdown 的 frontmatter 约定，
 * 但只实现「有字幕的 YouTube」这一条：下载 + Whisper 转写在本项目里没有（扩展跑不了 ffmpeg/whisper）。
 */
(function (g) {
  const YT_HOST = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i;
  const ID_RE = /^[A-Za-z0-9_-]{11}$/;

  /** 从任意输入里认出 YouTube 视频 id：URL（watch/youtu.be/shorts/embed/live）或裸 id */
  function videoId(input) {
    const s = String(input == null ? '' : input).trim();
    if (!s) return null;
    if (ID_RE.test(s)) return s;
    let u;
    try { u = new URL(s); } catch (_) { return null; }
    if (!YT_HOST.test(u.hostname)) return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const seg = u.pathname.split('/').filter(Boolean)[0] || '';
      return ID_RE.test(seg) ? seg : null;
    }
    const v = u.searchParams.get('v');
    if (v && ID_RE.test(v)) return v;
    const m = /\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/.exec(u.pathname);
    return m ? m[1] : null;
  }

  /** 规范化语言码：小写、下划线转连字符（zh_CN → zh-cn） */
  function normLang(l) {
    return String(l == null ? '' : l).trim().toLowerCase().replace(/_/g, '-');
  }

  /** en 命中 en / en-US / en-GB；zh 命中 zh-CN（不会命中 zh-Hant 之外的误配） */
  function langMatches(trackLang, want) {
    const t = normLang(trackLang);
    const w = normLang(want);
    if (!t || !w) return false;
    return t === w || t.startsWith(w + '-');
  }

  /** 轨道优先级：手工字幕(0) < 其他 CC(1) < 自动识别 ASR(2)，同档保持原顺序 */
  function trackRank(track) {
    const k = String((track && track.kind) || '').toLowerCase();
    if (!k) return 0;
    if (k === 'asr') return 2;
    return 1;
  }

  /**
   * 选字幕轨道。规则对齐原 skill 的 --lang 语义：
   *   'auto'    → 先跟 YouTube 的 defaultCaptionTrackIndex（那是原语言轨）；
   *               没有就手工字幕优先，否则第一条 ASR
   *   'en,zh'   → 按给出的顺序找，每种语言允许区域变体
   *   找不到时（strict=false）→ 回退英文，再回退任意轨道；strict=true 直接返回 null
   * 返回 { track, requested, fallback }，fallback 为 'none' | 'en' | 'any'
   */
  function pickTrack(tracks, langSpec, opts) {
    const o = opts || {};
    const strict = !!o.strict;
    const list = (tracks || []).filter((t) => t && t.lang);
    if (!list.length) return null;
    const spec = String(langSpec == null ? '' : langSpec).trim() || 'auto';
    const sorted = list.slice().sort((a, b) => trackRank(a) - trackRank(b));

    if (spec.toLowerCase() === 'auto') {
      // defaultCaptionTrackIndex 指向原语言默认轨（可能是 ASR），比"第一条手工字幕"可靠得多：
      // ANDROID 客户端会把机翻轨排在 captionTracks 前面
      const di = o.defaultIndex;
      if (di != null && Number.isFinite(Number(di))) {
        const want = Number(di);
        const hit = list.find((t) => Number(t.index) === want) || (want >= 0 && want < list.length ? list[want] : null);
        if (hit) return { track: hit, requested: 'auto', fallback: 'none' };
      }
      const manual = sorted.find((t) => trackRank(t) === 0);
      return { track: manual || sorted[0], requested: 'auto', fallback: manual ? 'none' : 'any' };
    }
    for (const want of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
      const hit = sorted.find((t) => langMatches(t.lang, want));
      if (hit) return { track: hit, requested: spec, fallback: 'none' };
    }
    if (strict) return null;
    const en = sorted.find((t) => langMatches(t.lang, 'en'));
    if (en) return { track: en, requested: spec, fallback: 'en' };
    return { track: sorted[0], requested: spec, fallback: 'any' };
  }

  /** YAML/HTML 实体解码。&amp; 必须最后解，否则 &amp;lt; 会被解码成 < */
  function decodeEntities(s) {
    return String(s == null ? '' : s)
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#0*39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
        try { return String.fromCodePoint(parseInt(h, 16)); } catch (_) { return ''; }
      })
      .replace(/&#(\d+);/g, (_, d) => {
        try { return String.fromCodePoint(Number(d)); } catch (_) { return ''; }
      })
      .replace(/&amp;/g, '&');
  }

  /**
   * 解析 timedtext XML：<text start=".." dur="..">…</text>
   * 文本里可能有内联标签（<c>、<i>、换行），一律剥掉并压成单行。
   * 注意 YouTube 的 timedtext 是**双重转义**的：`>>` 在 XML 里是 `&amp;gt;&amp;gt;`。
   * 浏览器的转录面板、以及原 skill 的 Python 版都解两次（解完是 `>>`），所以这里也解两次。
   * 返回 [{ start, dur, text }]，按出现顺序。
   */
  function parseTimedtext(xml) {
    const src = String(xml == null ? '' : xml);
    const out = [];
    const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let m;
    while ((m = re.exec(src))) {
      const attrs = m[1] || '';
      const start = Number((/\bstart\s*=\s*"([^"]*)"/.exec(attrs) || [])[1]);
      const dur = Number((/\bdur\s*=\s*"([^"]*)"/.exec(attrs) || [])[1]);
      if (!isFinite(start)) continue;
      // 第一遍解 XML 实体，第二遍解被双层转义过的 HTML 实体
      const text = decodeEntities(decodeEntities(m[2].replace(/<[^>]*>/g, '')))
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      out.push({ start, dur: isFinite(dur) ? dur : 0, text });
    }
    return out;
  }

  /** 秒 → m:ss（超过 1 小时给 h:mm:ss） */
  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
  }

  /** 秒 → 人类可读时长（26m 52s），frontmatter 与标题栏用（对齐原 skill 的 duration 字段） */
  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    const parts = [];
    if (h) parts.push(h + 'h');
    if (m) parts.push(m + 'm');
    if (ss || !parts.length) parts.push(ss + 's');
    return parts.join(' ');
  }

  /** 带时间锚点的原视频链接（与 youtube-transcript-api / 原 skill 一致的 t=Ns） */
  function timestampLink(sec, videoId_) {
    return `https://www.youtube.com/watch?v=${videoId_}&t=${Math.max(0, Math.floor(Number(sec) || 0))}s`;
  }

  /** YAML 双引号字符串：转义反斜杠和引号 */
  function yamlQuote(v) {
    return '"' + String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ') + '"';
  }

  /** 文件名安全化：保留中日韩文字，去掉 Windows 非法字符，压掉连续空白 */
  function slugify(text, max) {
    const s = String(text == null ? '' : text)
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '')
      .slice(0, max || 60)
      .trim();
    return s || 'video';
  }

  /** 笔记文件名：`<标题> - <videoId>.md`，id 让同名不同视频的笔记不互相覆盖 */
  function fileName(title, videoId_) {
    return `${slugify(title)} - ${videoId_}.md`;
  }

  /** 描述里的 --- 会破坏 frontmatter/分隔线语义，单独出现的分隔行替换掉 */
  function sanitizeBody(text) {
    return String(text == null ? '' : text)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => (/^\s*-{3,}\s*$/.test(l) ? '—' : l))
      .join('\n')
      .trim();
  }

  /**
   * 组装 Obsidian 风格笔记。
   * 字段对齐原 skill：title / channel / url / video_id / fetched / language /
   * caption_type / duration / upload_date / metadata_source。
   */
  function buildNote(o) {
    const opt = o || {};
    const segs = opt.segments || [];
    const id = opt.videoId || '';
    const title = opt.title || `YouTube ${id}`;
    const lines = [];
    lines.push('---');
    lines.push(`title: ${yamlQuote(title)}`);
    if (opt.channel) lines.push(`channel: ${yamlQuote(opt.channel)}`);
    lines.push(`url: ${yamlQuote(opt.url || `https://www.youtube.com/watch?v=${id}`)}`);
    lines.push(`video_id: ${yamlQuote(id)}`);
    lines.push(`fetched: ${yamlQuote(opt.fetchedAt || new Date().toISOString().slice(0, 10))}`);
    lines.push(`language: ${yamlQuote(opt.lang || '')}`);
    if (opt.requestedLang && opt.requestedLang !== opt.lang && String(opt.requestedLang).toLowerCase() !== 'auto') {
      lines.push(`requested_language: ${yamlQuote(opt.requestedLang)}`);
    }
    lines.push(`caption_type: ${yamlQuote(opt.captionType || 'unknown')}`);
    if (opt.duration) lines.push(`duration: ${yamlQuote(opt.duration)}`);
    if (opt.uploadDate) lines.push(`upload_date: ${yamlQuote(opt.uploadDate)}`);
    lines.push(`segment_count: ${segs.length}`);
    lines.push(`transcript_source: ${yamlQuote(opt.source || 'youtube-captions')}`);
    lines.push('---');
    lines.push('');
    lines.push(`# ${title}`);
    lines.push('');
    const meta = [
      opt.channel ? `频道：${opt.channel}` : '',
      opt.duration ? `时长：${opt.duration}` : '',
      `字幕：${opt.lang || '?'}（${opt.captionType || 'unknown'}）`,
    ].filter(Boolean).join(' · ');
    if (meta) lines.push(`> ${meta}`);
    lines.push('');
    const desc = sanitizeBody(opt.description);
    if (desc) {
      lines.push('## 描述');
      lines.push('');
      lines.push(desc);
      lines.push('');
    }
    lines.push('## 字幕');
    lines.push('');
    if (!segs.length) {
      lines.push('（没有可用的字幕分段）');
    } else {
      for (const s of segs) {
        lines.push(`[${formatTime(s.start)}](${timestampLink(s.start, id)}) ${s.text}`);
      }
    }
    lines.push('');
    return lines.join('\n');
  }

  /** 纯文本字幕（供问答/摘要用），timestamps=true 时行首带 [m:ss] */
  function transcriptText(segments, opts) {
    const withTs = !(opts && opts.timestamps === false);
    return (segments || []).map((s) => (withTs ? `[${formatTime(s.start)}] ${s.text}` : s.text)).join('\n');
  }

  /** 前端列表展示用：'en（manual）' 这种 */
  function describeTrack(t) {
    if (!t) return '(无)';
    const kind = String(t.kind || '');
    const label = kind === 'asr' ? 'auto' : kind ? kind : 'manual';
    return `${t.lang}（${label}）`;
  }

  const API = {
    videoId, normLang, langMatches, trackRank, pickTrack,
    decodeEntities, parseTimedtext, formatTime, formatDuration, timestampLink,
    yamlQuote, slugify, fileName, sanitizeBody, buildNote, transcriptText, describeTrack,
  };
  g.VIDEO = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : self);

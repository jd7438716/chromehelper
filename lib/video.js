/* lib/video.js — YouTube 字幕 → Markdown（纯函数，无宿主依赖，classic script）
 *
 * 为什么单独一层：URL 解析、字幕 XML 解析、语言选择、Markdown 组装全是纯计算，
 * 跟 chrome.* 无关，所以能在 dev/test-video.mjs 里逐条单测。
 * 网络那半截在 lib/page-fns.js（页面注入）和 lib/host-chrome.js（工具）里。
 *
 * 格式参照 JimmySadek/video-fetcher-to-markdown 的 frontmatter 约定。
 * 字幕优先；无字幕时由宿主取 googlevideo 直链交给用户自己的后端 ASR/OCR，
 * 判定（三态/白名单/状态码→文案）全部留在这一层，宿主只做接线。
 * std: STD-013 | 项目既有约定（HANDOFF §3.1 中文单源 / §4.1-4.2 分层）| 纯函数层零 IO，不引用 chrome/document/DOUYIN/BILIBILI
 */
(function (g) {
  const YT_HOST = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i;
  const ID_RE = /^[A-Za-z0-9_-]{11}$/;
  /** 媒体直链白名单：只放行 googlevideo.com 及子域（按点分段后缀匹配，禁 indexOf） */
  const MEDIA_SUFFIXES = ['googlevideo.com'];
  const YT_REFERER = 'https://www.youtube.com/';
  const OCR_NOTE_SCREENSHOTS = 20;
  const OCR_DEFAULT_MAX_FRAMES = 40;
  // 上传兜底（直链取流失败时的第二路）：上限与 multipart 字段名都在本层定，宿主只接线
  // std: STD-164 | WHATWG Fetch（Living）+ W3C File API | Range 按 bytes=<start>-<end>，上限只认有限数字
  // std: STD-163 | PIPL 2021 最小必要 | 音频只在内存：上限硬夹 60 MiB，超限直接放弃、不发 upload
  const UPLOAD_MAX_BYTES = 60 * 1024 * 1024; // 62914560（60 MiB）
  const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // 8388608（8 MiB / 块，最多 8 块）
  const UPLOAD_FILE_NAME = 'audio.m4a';
  const UPLOAD_LANG = 'zh';
  /** 候选直链上限（逐条降级用）：每条都要探一次首块，多了只是白等，5 条覆盖 140/139/251/249/18 */
  const AUDIO_CANDIDATE_MAX = 5;
  // std: STD-013 | 项目既有约定（中文文案单源）| 未配置提醒只在这里维护一份，宿主不得手抄
  const TRANSCRIPT_UNCONFIGURED_NOTE = '逐字稿：未配置后端（设置里填地址与 token 后可自动生成）';
  const OCR_UNCONFIGURED_NOTE = '画面文字：未配置后端，本次未生成';
  // 合集条目正文上限（brief【未决】默认值 A1）：节选 40 行 / 单条正文 6000 code point / 截断标记
  // std: STD-004 | RFC 2119/8174 | 「没取到」与「没有」四态互不冒充；截断标记必须自证（MUST）
  // std: STD-006 | OWASP Top 10 2021 | 截断按 code point（Array.from）避免劈开代理对
  const SUB_LINES = 40;
  const BODY_MAX = 6000;
  const BODY_TRUNC = '…（已截断）';

  function trim(v) {
    return String(v == null ? '' : v).trim();
  }

  /** 单行化：换行/连续空白压成一个空格（页面文本与后端文本都不可信） */
  function singleLine(v) {
    return trim(v).replace(/\s+/g, ' ');
  }

  function hostOf(url) {
    try { return String(new URL(url).hostname || '').toLowerCase(); } catch (_) { return ''; }
  }

  function hasSuffix(host, suffix) {
    return host === suffix || host.slice(-(suffix.length + 1)) === '.' + suffix;
  }

  /** 数值读取：空 / 非数字 → null（禁用 `Number(x) || 0`，0 是合法值） */
  function numOrNull(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    const s = trim(v);
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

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
   * 实际写进正文的分段数：有 transcript.segments 时用其长度，否则用 segments 长度。
   * frontmatter 的 segment_count 与宿主摘要行都走这里（同一口径，不许各算一份）。
   * std: STD-008 | YAML 1.2 | segment_count 是整数标量；0 是合法值
   */
  function segmentCountOf(o) {
    const opt = o || {};
    const tr = opt.transcript && typeof opt.transcript === 'object' ? opt.transcript : null;
    if (tr && Array.isArray(tr.segments)) return tr.segments.length;
    return Array.isArray(opt.segments) ? opt.segments.length : 0;
  }

  /**
   * 组装 Obsidian 风格笔记。
   * 字段对齐原 skill：title / channel / url / video_id / fetched / language /
   * caption_type / duration / upload_date / metadata_source。
   * 追加键（cover / channel_id / chapters / comments）固定在 transcript_source 之后、闭合 --- 之前。
   * 未传 transcript / ocr / cover / channelId / chapters 时，正文与旧版逐字节一致。
   * std: STD-021 | YAML 1.2（双引号标量子集 + 内联 flow 序列）| 字符串走 yamlQuote；comments 是无引号整数；缺失的键整键不写
   * std: STD-011 | CommonMark 0.30 + GFM | 新小节用二级标题；截图是合法 inline image；文本过 sanitizeBody 防 --- 破坏结构
   * std: STD-004 | RFC 2119/8174 | 未配置 ≠ 失败 ≠ 没有内容：三种文案互不冒充
   */
  function buildNote(o) {
    const opt = o || {};
    const segs = opt.segments || [];
    const id = opt.videoId || '';
    const title = opt.title || `YouTube ${id}`;
    const tr = opt.transcript && typeof opt.transcript === 'object' ? opt.transcript : null;
    const ocr = opt.ocr && typeof opt.ocr === 'object' ? opt.ocr : null;
    // 字幕轨在、正文取不到（timedtext 200 + 空 body）：笔记照常产出，只把原因写进「## 逐字稿」。
    // 与「真的没有字幕轨」区分（后者仍是「## 字幕 /（没有可用的字幕分段）」）。
    // std: STD-004 | RFC 2119/8174 | 有轨无正文 ≠ 没字幕；已知原因必须写原因，不许整篇失败
    const capEmptyReason = opt.captionEmpty === true
      ? (singleLine(opt.captionEmptyReason) || '字幕接口返回空内容，这次拿不到正文')
      : '';
    const asrOk = !!(tr && tr.ok === true);
    const asrSegs = asrOk && Array.isArray(tr.segments) ? tr.segments : [];
    // 录音兜底（tabCapture）：本次逐字稿来自「标签页录音 → 上传转写」，必须在笔记里如实写明
    // （实时成本：录了多久就等了多久，不能让人误以为是秒级 ASR）。
    // std: STD-004 | RFC 2119/8174 | 来源必须如实标注，不用 asr 一词吞掉「录音转写」这个事实
    const rec = asrOk && tr.recording && typeof tr.recording === 'object' ? tr.recording : null;
    const recSeconds = rec ? Math.max(1, Math.round(Number(rec.seconds) || 0)) : 0;
    const trKind = !tr ? (capEmptyReason ? 'failed' : 'caption')
      : tr.unconfigured ? 'unconfigured'
        : tr.skipped ? 'skipped'
          : tr.ok === true ? 'asr' : 'failed';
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
    lines.push(`caption_type: ${yamlQuote(asrOk ? 'asr' : (opt.captionType || 'unknown'))}`);
    if (opt.duration) lines.push(`duration: ${yamlQuote(opt.duration)}`);
    if (opt.uploadDate) lines.push(`upload_date: ${yamlQuote(opt.uploadDate)}`);
    lines.push(`segment_count: ${segmentCountOf(opt)}`);
    lines.push(`transcript_source: ${yamlQuote(asrOk ? (rec ? 'tab-recording' : 'youtube-asr') : (opt.source || 'youtube-captions'))}`);
    if (opt.cover) lines.push(`cover: ${yamlQuote(opt.cover)}`);
    if (opt.channelId) lines.push(`channel_id: ${yamlQuote(opt.channelId)}`);
    const chapters = parseChapters(opt.chapters);
    if (chapters.length) {
      lines.push(`chapters: [${chapters.map((c) => `{start: ${c.start}, title: ${yamlQuote(c.title)}}`).join(', ')}]`);
    }
    // comments 恒写：0 表示「本轮不取评论」，不是「这条视频没有评论」（A9）
    lines.push('comments: 0');
    lines.push('---');
    lines.push('');
    lines.push(`# ${title}`);
    lines.push('');
    const meta = [
      opt.channel ? `频道：${opt.channel}` : '',
      opt.duration ? `时长：${opt.duration}` : '',
      `字幕：${opt.lang || '?'}（${asrOk ? 'asr' : (opt.captionType || 'unknown')}）`,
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
    if (trKind === 'asr') {
      lines.push('## 逐字稿');
      lines.push('');
      // 录音转写：把「实时成本」写在正文最前面，避免被当成秒级 ASR
      if (rec) {
        lines.push(`> 本次为录音转写（实时 ${recSeconds} 秒 · 标签页录音）。`);
        lines.push('');
      }
      if (!asrSegs.length) {
        lines.push('（没有可用的逐字稿分段）');
      } else {
        for (const s of asrSegs) {
          lines.push(`[${formatTime(s.start)}](${timestampLink(s.start, id)}) ${sanitizeBody(singleLine(s.text))}`);
        }
      }
      lines.push('');
    } else if (trKind === 'unconfigured') {
      lines.push('## 字幕');
      lines.push('');
      lines.push(TRANSCRIPT_UNCONFIGURED_NOTE);
      lines.push('');
    } else if (trKind === 'skipped') {
      lines.push('## 字幕');
      lines.push('');
      if (segs.length) {
        // transcript:false 只关后端 ASR，不砍已有字幕（A2）
        for (const s of segs) {
          lines.push(`[${formatTime(s.start)}](${timestampLink(s.start, id)}) ${s.text}`);
        }
      } else {
        // 字幕轨在但正文空 ≠「没有字幕轨道」：两种情况都别冒充另一种
        lines.push(capEmptyReason
          ? `字幕正文为空（${sanitizeBody(capEmptyReason)}）；已按 transcript:false 跳过转写`
          : '没有字幕轨道；已按 transcript:false 跳过转写（不代表视频没有内容）');
      }
      lines.push('');
    } else if (trKind === 'failed') {
      lines.push('## 逐字稿');
      lines.push('');
      // 复用同一条「逐字稿未取到：<原因>」路径（ASR 失败 / 字幕正文空共用）
      const why = (tr && singleLine(tr.reason)) || capEmptyReason || errorText('transcript-failed');
      lines.push(`逐字稿未取到：${sanitizeBody(why)}`);
      lines.push('');
    } else {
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
    }
    if (ocr) {
      lines.push('## 画面文字');
      lines.push('');
      if (ocr.unconfigured) {
        lines.push(OCR_UNCONFIGURED_NOTE);
      } else if (ocr.ok === true) {
        const ocrSegs = Array.isArray(ocr.segments) ? ocr.segments : [];
        if (!ocrSegs.length) {
          lines.push('（没有可用的画面文字）');
        } else {
          for (const s of ocrSegs) lines.push(`[${formatTime(s.start)}] ${sanitizeBody(singleLine(s.text))}`);
        }
      } else {
        lines.push(`画面文字未取到：${sanitizeBody(singleLine(ocr.reason) || errorText('ocr-failed'))}`);
      }
      lines.push('');
      lines.push('## 截图');
      lines.push('');
      const shots = Array.isArray(ocr.screenshots) ? ocr.screenshots : [];
      if (shots.length) {
        for (const s of shots.slice(0, OCR_NOTE_SCREENSHOTS)) {
          lines.push(`![t=${formatTime(s.t)}](${s.url})`);
        }
        if (shots.length > OCR_NOTE_SCREENSHOTS) {
          lines.push(`另有 ${shots.length - OCR_NOTE_SCREENSHOTS} 张未列出`);
        }
      } else {
        lines.push('（没有截图）');
      }
      lines.push('');
    }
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

  /* ── 播放源：白名单 / 挑选 / 身份 ─────────────────────────────────────────────
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 直链只接受 https + googlevideo.com 点分段后缀，绝不把任意地址发给后端
   * std: STD-004 | RFC 2119/8174 | 取不到就失败（no-audio / no-video），不猜不拼
   */

  function isAllowedMediaUrl(url) {
    const s = trim(url);
    if (!s || !/^https:\/\//i.test(s)) return false;
    const h = hostOf(s);
    if (!h) return false;
    return MEDIA_SUFFIXES.some((suf) => hasSuffix(h, suf));
  }

  /**
   * 从 player 的 adaptiveFormats / formats 里挑音频/视频直链（选择只在纯函数层做，注入层只搬运）。
   * audio：纯音频（audio/mp4 > audio/webm）优先，混流（muxed，video/mp4 带 mp4a 音轨）排最后；
   *        同档按 bitrate 降序。
   * video：itag===18 优先，否则 height 降序（并列 bitrate 降序）；混流同时算 video（供 OCR 抽帧）。
   * 返回 {ok, audio, video, hasAudio, hasVideo, reason}；ok = hasAudio || hasVideo。
   * reason ∈ ''|'no-media'|'blocked-domain'——单轨是否够用由 mediaFor 按消费方判定。
   * std: STD-001 | SemVer 2.0.0 | 只增字段：audio/video/reason 保留，新增 hasAudio/hasVideo，ok 放宽
   * std: STD-004 | RFC 2119/8174 | 带音轨的混流能当音频用（SABR 页面只有 itag 18 可下载时是唯一活路）
   */
  function pickMedia(formats) {
    const list = Array.isArray(formats) ? formats : [];
    const audio = [];
    const video = [];
    let blocked = 0;
    let passed = 0;
    for (const f of list) {
      if (!f || typeof f !== 'object') continue;
      const url = trim(f.url);
      if (!url) continue;
      if (!isAllowedMediaUrl(url)) { blocked++; continue; }
      passed++;
      const mime = String(f.mimeType || '');
      const lower = mime.toLowerCase();
      const itag = numOrNull(f.itag);
      const bitrate = numOrNull(f.bitrate) || 0;
      const isAudio = lower.indexOf('audio/') >= 0;
      // 混流判定：video/mp4 且 codecs 里带 mp4a（典型 itag 18：avc1 + mp4a）。
      // 只认 mp4a，不看 itag 数字：itag 编号会变，编解码串是语义。
      const isMuxed = !isAudio && lower.indexOf('video/mp4') >= 0 && /mp4a/i.test(mime);
      if (isAudio) {
        audio.push({ url, mimeType: mime, itag: itag == null ? 0 : itag, bitrate });
      } else if (isMuxed) {
        // 只有混流才写 muxed:true（纯音频保持原对象形状，避免既有断言/消费方受影响）
        audio.push({ url, mimeType: mime, itag: itag == null ? 0 : itag, bitrate, muxed: true });
      }
      if (lower.indexOf('video/mp4') >= 0) {
        video.push({
          url,
          mimeType: mime,
          itag: itag == null ? 0 : itag,
          width: numOrNull(f.width) || 0,
          height: numOrNull(f.height) || 0,
          bitrate,
        });
      }
    }
    // 音频排序：纯 audio/mp4(0) → 其它纯音频(1) → 混流(2)；同档 bitrate 降序
    const audioRank = (x) => {
      if (x.muxed === true) return 2;
      return /audio\/mp4/i.test(x.mimeType) ? 0 : 1;
    };
    audio.sort((a, b) => {
      const ar = audioRank(a);
      const br = audioRank(b);
      if (ar !== br) return ar - br;
      return b.bitrate - a.bitrate;
    });
    video.sort((a, b) => {
      const a18 = a.itag === 18;
      const b18 = b.itag === 18;
      if (a18 !== b18) return a18 ? -1 : 1;
      if (a.height !== b.height) return b.height - a.height;
      return b.bitrate - a.bitrate;
    });
    const bestAudio = audio[0] || null;
    const bestVideo = video[0] || null;
    const hasAudio = !!bestAudio;
    const hasVideo = !!bestVideo;
    let reason = '';
    if (!hasAudio && !hasVideo) {
      // 全被白名单拒绝是安全硬失败，优先于「没有媒体」（不把被拦截说成没有）
      reason = (blocked > 0 && passed === 0) ? 'blocked-domain' : 'no-media';
    }
    /* audioCandidates：**同一排序**下最多 5 条音频直链，供取流时逐条降级（2026-12-12 真机实测）：
     * 同一条签名直链只允许取前 ~1–1.5 MiB（无 PO token 的 prefetch 窗口），越界即 403 text/plain；
     * 但不同 itag 的直链窗口各自独立，因此「首选 403 就换下一条」是唯一可能救回来的路径。
     * 语义边界：`audio` 仍是「最好的一条」，字段与含义完全不变（向后兼容，STD-001 只增字段）。
     * std: STD-001 | Chrome MV3 / SemVer 2.0.0 | 只增字段，不改既有 audio/video/reason 语义
     * std: STD-004 | RFC 2119/8174 | 候选列表是「可试的顺序」，不是「都能用」的承诺
     * std: STD-160 | OWASP ASVS 4.0.3 V5 | 候选同样只在白名单内收集
     */
    const audioCandidates = audio.slice(0, AUDIO_CANDIDATE_MAX);
    return { ok: hasAudio || hasVideo, audio: bestAudio, video: bestVideo, hasAudio, hasVideo, reason, audioCandidates };
  }

  /**
   * 「下载 → 上传」兜底专用候选：按**码率升序**（体积最小先试），最多 5 条。
   * 为什么不复用 pickMedia 的顺序（2026-12-12 真机，本机链路 50–70KB/s）：
   *   「最佳音质」是**直链路径**的诉求（后端自己取流，快，且 403 时换条就行）；
   *   上传路径的诉求是「先用最小的把逐字稿拿到」：itag 140（128k，10 分钟≈9.5MB）结构上就要 >150s，
   *   itag 139（48k，≈3.7MB）才有机会进预算。音质差一点，但全文都在。
   * 收哪几种：mime 含 `audio/` 的纯音频轨，以及混流（video/mp4 + mp4a，典型 itag 18）——
   *   SABR 页面只有混流可下载时它是唯一活路，所以不能把混流排除，只能排最后。
   * 排序：bitrate 升序（缺 bitrate 视为 +∞，排最后）；同 bitrate 时 audio/mp4 → audio/webm → 其它纯音频 → 混流。
   * 语义边界：**不碰** pickMedia 的 audio / audioCandidates（直链路径仍用「最佳音质」）。
   * std: STD-160 | OWASP ASVS 4.0.3 V5 | 候选同样只收白名单直链（https + googlevideo.com 后缀）
   * std: STD-004 | RFC 2119/8174 | 这是「先试哪条」的顺序，不是「哪条一定能取到」的承诺
   * std: STD-001 | SemVer 2.0.0 | 只新增导出，既有键名与语义不变
   */
  function audioCandidatesForUpload(formats, max) {
    const list = Array.isArray(formats) ? formats : [];
    const n = numOrNull(max);
    const cap = n != null && n >= 1 ? Math.min(Math.floor(n), AUDIO_CANDIDATE_MAX) : AUDIO_CANDIDATE_MAX;
    const out = [];
    for (const f of list) {
      if (!f || typeof f !== 'object') continue;
      const url = trim(f.url);
      if (!url) continue;
      if (!isAllowedMediaUrl(url)) continue;
      const mime = String(f.mimeType || '');
      const lower = mime.toLowerCase();
      const isAudio = lower.indexOf('audio/') >= 0;
      // 混流判定与 pickMedia 同一口径（只认 mp4a：itag 编号会变，编解码串是语义）
      const isMuxed = !isAudio && lower.indexOf('video/mp4') >= 0 && /mp4a/i.test(mime);
      if (!isAudio && !isMuxed) continue;
      const bitrate = numOrNull(f.bitrate);
      const itag = numOrNull(f.itag);
      const item = { url, mimeType: mime, itag: itag == null ? 0 : itag, bitrate: bitrate == null ? 0 : bitrate };
      if (isMuxed) item.muxed = true;
      out.push({ item, known: bitrate != null });
    }
    const tierOf = (x) => {
      if (x.muxed === true) return 3;
      if (/audio\/mp4/i.test(x.mimeType)) return 0;
      if (/audio\/webm/i.test(x.mimeType)) return 1;
      return 2;
    };
    out.sort((a, b) => {
      const ka = a.known ? a.item.bitrate : Infinity;
      const kb = b.known ? b.item.bitrate : Infinity;
      if (ka !== kb) return ka < kb ? -1 : 1;
      const ta = tierOf(a.item);
      const tb = tierOf(b.item);
      return ta - tb;
    });
    return out.slice(0, cap).map((x) => x.item);
  }

  /**
   * 按消费方需求判断单轨可用性：文字只需要音频、OCR 只需要画面（AC3）。
   * 两轨皆无时保留安全硬失败原因（blocked-domain），否则给消费方专属原因。
   * 返回 {ok, url, reason}；reason ∈ ''|'no-audio'|'no-video'|'blocked-domain'。
   * std: STD-004 | RFC 2119/8174 | 需要什么说什么：缺音频说 no-audio，缺画面说 no-video
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | blocked-domain 不被降级为 no-media
   */
  function mediaFor(kind, picked) {
    const p = picked || {};
    const needVideo = trim(kind).toLowerCase() === 'video';
    const track = needVideo ? p.video : p.audio;
    if (track && trim(track.url)) return { ok: true, url: track.url, reason: '' };
    if (p.reason === 'blocked-domain') return { ok: false, url: '', reason: 'blocked-domain' };
    return { ok: false, url: '', reason: needVideo ? 'no-video' : 'no-audio' };
  }

  /** 身份以 player 响应自证：两侧都是 11 位 id 且严格相等才算对得上 */
  function identityOk(returnedId, requestedId) {
    const a = trim(returnedId);
    const b = trim(requestedId);
    if (!ID_RE.test(a) || !ID_RE.test(b)) return false;
    return a === b;
  }

  /** 章节归一：接受 start_time_ms（毫秒）或 start（秒）；标题单行≤200；非法丢弃；上限 100 */
  function parseChapters(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (out.length >= 100) break;
      if (!item || typeof item !== 'object') continue;
      const title = singleLine(item.title).slice(0, 200);
      if (!title) continue;
      let start = null;
      const ms = numOrNull(item.start_time_ms);
      if (ms != null) start = Math.round(ms / 1000);
      else {
        const sec = numOrNull(item.start);
        if (sec != null) start = Math.round(sec);
      }
      if (start == null || start < 0) continue;
      out.push({ start, title });
    }
    return out;
  }

  /** 封面两个常量模板；非法 id → 两个空串（不在失败路径上编 URL） */
  function coverUrls(videoId_) {
    const id = trim(videoId_);
    if (!ID_RE.test(id)) return { primary: '', fallback: '' };
    return {
      primary: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`,
      fallback: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    };
  }

  /* ── 三态判定（严格 === true/false，禁 truthy 兜底）──────────────────────────
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | "false"/1/0/null/{} 一律按 auto 处理，不当成开关
   * std: STD-007 | PIPL 2021（最小必要 / 未配置零外发）| unconfigured=true 时宿主在取媒体前短路
   */

  function transcriptPlan(raw, hasCaption, configured) {
    if (hasCaption) return { source: 'caption', requested: false, unconfigured: false };
    const mode = raw === true ? 'on' : raw === false ? 'off' : 'auto';
    if (mode === 'on') return { source: 'asr', requested: true, unconfigured: false };
    if (mode === 'off') return { source: 'none', requested: false, unconfigured: false };
    const on = !!configured;
    return { source: on ? 'asr' : 'none', requested: on, unconfigured: !on };
  }

  function ocrPlan(raw, configured) {
    const mode = raw === true ? 'on' : raw === false ? 'off' : 'auto';
    const requested = mode === 'on' || (mode === 'auto' && !!configured);
    return { mode, requested, unconfigured: mode === 'auto' && !configured };
  }

  /** 帧数夹取：缺省 40，其余 Math.floor 后夹 [1,80]（0 合法但被夹成 1；'abc' 回默认） */
  function clampFrames(v) {
    if (v == null || v === '') return OCR_DEFAULT_MAX_FRAMES;
    const n = Number(v);
    if (!Number.isFinite(n)) return OCR_DEFAULT_MAX_FRAMES;
    return Math.min(80, Math.max(1, Math.floor(n)));
  }

  /* ── 后端响应归一（YouTube 链路独立，不依赖 DOUYIN/BILIBILI 加载）────────────
   * std: STD-005 | OWASP ASVS 4.0.3 V9 | 后端只允许 https（http 仅 loopback），防止 token/直链明文外发
   * std: STD-007 | PIPL 2021 最小必要 | 截图只写公开只读 URL，不下载、不转存
   */

  function isAllowedBackend(base) {
    const s = trim(base);
    if (!s) return false;
    let u;
    try { u = new URL(s); } catch (_) { return false; }
    const proto = String(u.protocol || '').toLowerCase();
    if (proto === 'https:') return !!u.hostname;
    if (proto !== 'http:') return false;
    const h = String(u.hostname || '').toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
  }

  function normalizeBase(base) {
    const s = trim(base);
    if (!s) return '';
    let u;
    try { u = new URL(s); } catch (_) { return ''; }
    const proto = String(u.protocol || '').toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return '';
    if (!u.hostname) return '';
    return proto + '//' + String(u.host || '').replace(/\/+$/, '');
  }

  /** 截图路径白名单：必须 /assets/…（ASCII 文件名段）；`..` / query / hash 一律拒绝 */
  function normalizeAssetPath(path) {
    const s = trim(path);
    if (!s || s.length > 512) return '';
    if (!/^\/assets\/[A-Za-z0-9._\-\/]*$/.test(s)) return '';
    if (s.indexOf('..') >= 0) return '';
    return s;
  }

  function assetPathOf(raw, base) {
    const s = trim(raw);
    if (!s) return '';
    if (s.charAt(0) === '/') return normalizeAssetPath(s);
    const b = normalizeBase(base);
    if (!b) return '';
    let u;
    let bu;
    try { u = new URL(s); bu = new URL(b); } catch (_) { return ''; }
    if (String(u.origin || '') !== String(bu.origin || '')) return '';
    return normalizeAssetPath(String(u.pathname || ''));
  }

  /** 截图归一：只收对象 + 有限 t(≥0) + /assets 地址；非法整条丢弃并计数；按 t 升序；上限 500 */
  function normalizeScreenshots(list, base) {
    const out = [];
    let dropped = 0;
    const b = normalizeBase(base);
    try {
      const arr = Array.isArray(list) ? list : [];
      for (const raw of arr) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { dropped++; continue; }
        const t = numOrNull(raw.t);
        if (t == null || t < 0) { dropped++; continue; }
        if (!b) { dropped++; continue; }
        const path = assetPathOf(raw.url, b);
        if (!path) { dropped++; continue; }
        if (out.length >= 500) { dropped++; continue; }
        out.push({ t, url: b + path });
      }
    } catch (_) { /* 纯函数不抛 */ }
    out.sort((a, b2) => a.t - b2.t);
    return { screenshots: out, dropped };
  }

  /** 分段归一：{start,text} 有限数 + 非空文本；按 start 升序；上限 5000；单段 2000 字符 */
  function normalizeSegments(list) {
    const out = [];
    const flat = [];
    const push = (v) => {
      if (Array.isArray(v)) { for (const x of v) push(x); return; }
      flat.push(v);
    };
    push(list);
    for (const raw of flat) {
      if (out.length >= 5000) break;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const text = singleLine(raw.text).slice(0, 2000);
      if (!text) continue;
      const s = numOrNull(raw.start);
      const start = s == null ? 0 : (s < 0 ? 0 : s);
      const e = numOrNull(raw.end);
      let end = e == null ? start : e;
      if (end < start) end = start;
      out.push({ start, end, text });
    }
    out.sort((a, b) => a.start - b.start);
    return out;
  }

  /* ── 失败语义（中文单源）───────────────────────────────────────────────────
   * 每条都能归因到具体原因；不回显服务端原文；不得把失败说成「视频没有内容」。
   * std: STD-006 | OWASP Top 10 2021 A02 | 文案只含状态码与截断 detail，不含任何凭据
   * std: STD-013 | 项目既有约定（中文文案单源）| 宿主不手抄第二份
   * std: STD-004 | RFC 2119/8174 | MUST NOT 把失败表述成缺内容
   */

  /**
   * 后端状态码 → 中文文案（纯函数，可单测）。
   * kind:'transcribe'|'ocr'；status 可传数字、0（连不上）、'timeout'、'job-failed'。
   * 400/403/404/410/422 或 job failed → 「YouTube 直链可能绑定 IP，服务端取流失败」（403 额外提示 token）。
   */
  function mapBackendError(kind, status, detail) {
    const k = trim(kind).toLowerCase() === 'ocr' ? 'ocr' : 'transcribe';
    const rawStatus = trim(status);
    const asNum = Number(rawStatus);
    const d = trim(detail);
    const tail = d ? `（${d.slice(0, 200)}）` : '';
    if (rawStatus && !Number.isFinite(asNum)) {
      if (/timeout/i.test(rawStatus)) return errorText(k === 'ocr' ? 'ocr-timeout' : 'transcript-timeout');
      return errorText(k === 'ocr' ? 'ocr-stream-blocked' : 'asr-stream-blocked', tail);
    }
    const s = rawStatus ? asNum : 0;
    if (k === 'ocr') {
      if (s === 404 || s === 405 || s === 501) return errorText('ocr-unavailable', tail);
      if (s === 401) return errorText('ocr-auth', tail);
      if (s === 429) return errorText('ocr-rate', tail);
      if (s >= 500) return errorText('ocr-server', 'HTTP ' + s + tail);
      if (s === 0) return errorText('transcript-network', tail);
      if (s === 400 || s === 403 || s === 410 || s === 422) {
        return errorText('ocr-stream-blocked', (s === 403 ? '403 也可能是刚改过 token 导致认证被拒 ' : '') + tail);
      }
      return errorText('ocr-failed', 'HTTP ' + s + tail);
    }
    if (s === 401) return errorText('transcript-auth', tail);
    if (s === 429) return errorText('transcript-rate', tail);
    if (s >= 500) return errorText('transcript-server', 'HTTP ' + s + tail);
    if (s === 0) return errorText('transcript-network', tail);
    if (s === 400 || s === 403 || s === 404 || s === 410 || s === 422) {
      return errorText('asr-stream-blocked', (s === 403 ? '403 也可能是刚改过 token 导致认证被拒 ' : '') + tail);
    }
    return errorText('transcript-failed', 'HTTP ' + s + tail);
  }

  /**
   * @param {string} code 错误码
   * @param {string} [detail] 细节（状态码 / 后端说明），最多 200 字
   * @param {string} [source] 取流来源：'page'（页面内分块）/ 'ext'（扩展上下文）；只对 media-http 生效
   * @param {object} [extra] 仅 media-http 用：{ tried } = 本轮试过几条候选直链
   */
  function errorText(code, detail, source, extra) {
    const c = trim(code).toLowerCase();
    const d = trim(detail);
    const tail = d ? `（${d.slice(0, 200)}）` : '';
    const x = extra && typeof extra === 'object' ? extra : {};
    const nTried = Number(x.tried);
    const triedText = Number.isFinite(nTried) && nTried > 0 ? `，已尝试 ${Math.floor(nTried)} 条候选直链` : '';
    // 取流来源只进 media-http 文案：排障时要区分「页面分块取流被拒」与「扩展上下文取流被拒」，
    // 两者失败面完全不同（页面走 CORS、扩展走 host 权限），混在一起会再走一遍上一轮的弯路。
    // std: STD-004 | RFC 2119/8174 | 失败必须可归因到真实拒方与实际路径
    const from = trim(source) === 'page' ? '，来自页面取流' : trim(source) === 'ext' ? '，来自扩展取流' : '';
    switch (c) {
      case 'mismatch':
        return '页面返回的视频与请求的不一致：可能页面还在显示上一个视频。请重新打开这个视频页再试。若你刚切换视频，请等页面加载完再试。' + tail;
      case 'blocked-domain':
        return '直链不在白名单内：YouTube 给的是 blob:/data: 或非 googlevideo.com 地址，出于安全不转发给后端。' + tail;
      case 'no-audio':
        return '没有可转写的音频流：这个视频的 player 响应里没有 audio/* 直链。' + tail;
      case 'no-video':
        return '没有可截图的视频流：这个视频的 player 响应里没有 video/mp4 直链。' + tail;
      case 'no-media':
        return '这个视频的 player 响应里既没有音频流也没有视频流：无法转写，也无法抽帧识别画面。' + tail;
      /* 播放器客户端矩阵全部 LOGIN_REQUIRED：不是「这个视频没有音频」，而是当前出口/身份被要求登录。
       * 2026-12-12 真机实测：不带 visitorData 时 tv/visionos/IOS 全报 LOGIN_REQUIRED，补上就 OK ——
       * 所以这条文案必须指向「身份/出口」，不能写成「没有音轨」（否则用户会去换视频）。
       * std: STD-004 | RFC 2119/8174 | MUST NOT 把「需要登录」降级成「没有可用音轨」 */
      case 'media-login':
        return '需要登录 / 人机验证：YouTube 要求先确认你不是机器人（换播放器客户端也没用）。'
          + '请先在浏览器里直接打开这个视频并确认能正常播放；仍不行就登录 YouTube 或换一个网络出口再试。' + tail;
      case 'asr-unconfigured':
        return '这个视频没有字幕轨道，需要走后端语音转写，但还没配置后端（到侧栏 ⚙ 设置里填后端地址与 token 后可自动生成）。';
      case 'backend-unconfigured':
        return '未配置后端：逐字稿/画面文字需要后端，到侧栏 ⚙ 设置里填「后端地址 + token」后再试（文案笔记不需要）。';
      case 'backend-url':
        return '后端地址不合法：只允许 https:// 或 http://127.0.0.1 / http://localhost（不接受 http 公网地址）。' + tail;
      case 'transcript-auth':
        return '后端认证失败（401）：token 不对或已失效。到侧栏 ⚙ 设置里更新 token 后再试（不自动重试）。';
      case 'transcript-rate':
        return '后端限流（429）：请求太频繁，稍等一会儿再试（不做自动重试，避免加剧风控）。';
      case 'transcript-server':
        return '后端出错（5xx）：服务端暂时不可用，请稍后再试；文案笔记不受影响。' + tail;
      case 'transcript-network':
        return '连不上后端：检查网络，以及设置里的后端地址是否可达。' + tail;
      case 'transcript-timeout':
        return '转写超时：等待超过预算，任务可能仍在后端运行；可在「后台任务」里查看状态，稍后重试（不要重复提交同一任务）。';
      case 'transcript-failed':
        return '转写失败：后端报告任务失败。' + tail;
      case 'transcript-empty':
        return '后端返回 0 段：这不代表没有语音，也不代表视频没有内容（可能是纯音乐 / 静音 / 模型没识别到），可以稍后重试。';
      case 'transcript-skipped':
        return '没有字幕轨道；已按 transcript:false 跳过转写（不代表视频没有内容）。';
      case 'asr-stream-blocked':
        return 'YouTube 直链可能绑定 IP，服务端取流失败：直链有时效且常与客户端 IP 绑定，换网络或稍后重试可能好转。' + tail;
      case 'ocr-stream-blocked':
        return 'YouTube 直链可能绑定 IP，服务端取流失败：后端抽帧取流被拒，直链有时效且常与客户端 IP 绑定，换网络或稍后重试可能好转。' + tail;
      case 'ocr-unavailable':
        return '后端未提供画面 OCR（可能未部署）：部署完成前会返回 404；文案笔记不受影响。' + tail;
      case 'ocr-auth':
        return '画面 OCR 认证失败（401）：token 不对或已失效。到侧栏 ⚙ 设置里更新 token 后再试（不自动重试）。';
      case 'ocr-rate':
        return '画面 OCR 限流（429）：请求太频繁，稍等一会儿再试（不做自动重试）。';
      case 'ocr-server':
        return '画面 OCR 后端出错（5xx）：服务端暂时不可用，请稍后再试；文案笔记不受影响。' + tail;
      case 'ocr-timeout':
        return '画面文字超时：等待超过预算（180 秒），任务可能仍在后端运行；可在「后台任务」里查看状态，稍后重试（不要重复提交同一任务）。';
      case 'ocr-failed':
        return '画面 OCR 失败：后端报告任务失败。' + tail;
      case 'ocr-empty':
        return '后端返回 0 段画面文字：可能画面里确实没有文字，也可能模型没识别到；这不代表视频没有内容。';
      case 'cancelled':
        return '已取消：本次请求被停止，后续请求没有再发出。';
      /* ── 上传兜底（直链取流失败 → 扩展取字节 → POST /v1/upload）──────────────
       * 直链被后端拒时的第二路；文案与既有 ASR 路径严格区分，避免用户误以为是视频没内容。
       * std: STD-158 | RFC 9110（2022）| 401/413/429/5xx 各自独立文案，不合并成「失败」
       * std: STD-165 | 项目既有约定（中文文案单源）| 宿主不得手抄这些句子
       */
      case 'upload-too-large':
        return '音频过大（>60MB），请改用字幕或代理' + tail;
      case 'upload-auth':
        return '上传兜底认证失败（401）：token 不对或已失效。到侧栏 ⚙ 设置里更新 token 后再试（不自动重试）。' + tail;
      case 'upload-too-large-server':
        return '上传兜底被后端拒绝（413）：音频过大，改用字幕或代理。' + tail;
      case 'upload-unavailable':
        return '后端没有上传接口（HTTP 404/405/501）：可能未部署 /v1/upload；请改用字幕或代理。' + tail;
      case 'upload-server':
        return '上传兜底后端出错（5xx）：服务端暂时不可用，请稍后再试。' + tail;
      case 'upload-network':
        return '上传兜底连不上后端：检查网络与后端地址。' + tail;
      case 'upload-failed':
        return '上传兜底失败：后端拒绝了这次上传。' + tail;
      case 'upload-unsupported':
        return '当前环境不支持上传兜底（缺 FormData/Blob）：请在侧栏扩展页里重试，或改用字幕 / 代理。';
      case 'upload-empty':
        return '取到的音频是空的：直链返回 0 字节，请改用字幕或代理。';
      case 'upload-media-timeout':
        return '取音频超时（60 秒）：直链取流太慢，请改用字幕或代理。';
      /* ── 直链取流本身被拒 / 中断 ────────────────────────────────────────────
       * 与「上传失败」严格分开：取流被 CDN 拒 ≠ 后端拒绝上传。
       * 这两件事曾经共用 mapUploadError 的文案，把 googlevideo 的 403 说成
       * 「后端拒绝了这次上传（HTTP 403）」，把排查方向直接带偏（实测 googlevideo 对没有
       * Range 头的 GET 一律回 403，而 /v1/upload 一次都没发）。
       * 2026-12-12 真机复测补齐：「同一 URL 四组 1KiB Range 全 206，越出 ~1–1.5 MiB 窗口即 403」，
       * 所以文案必须写清「已尝试 N 条直链」，而不是让用户以为换清晰度就能好。
       * std: STD-004 | RFC 2119/8174 | 失败文案必须可归因到真实拒方（MUST）
       * std: STD-158 | RFC 9110（2022）| 状态码原样进文案，不合并成「失败」
       */
      case 'media-http': {
        const head = '下载音频失败（HTTP ' + (d || '?') + from + '）：CDN 拒绝了本次取流（HTTP ' + (d || '?') + '）';
        // 403 的成因已定案（2026-12-12 真机实测）：签名直链只放行开头约 1.2 MiB，
        // 拿不到完整音频。文案要让用户知道「换清晰度/重试也没用」，而不是留个模糊的「一小段字节」。
        if (String(d) === '403') {
          return head + '——该直链仅放行开头约 1.2 MiB，拿不到完整音频'
            + (triedText ? triedText.replace('，', '；') : '') + '。';
        }
        return head + triedText + '；直链签名只放行开头一小段字节，可稍后重试或换一个清晰度。';
      }
      case 'media-network':
        return '下载音频失败：取流请求没有完成（网络中断或直链已失效），可稍后重试。' + tail;
      /* ── 播放列表批量（youtube_collection）─────────────────────────────────
       * std: STD-013 | 项目既有约定（中文文案单源）| 列表相关文案只在本文件维护一份
       */
      case 'not-playlist':
        return '这不是 YouTube 播放列表页。本工具只处理 youtube.com/playlist?list=… 或带 list= 的 watch 链接；单个视频、频道整页都不支持。' + tail;
      case 'playlist-empty':
        return '这个播放列表页上没有枚举到视频：可能还没滚动加载出来，或列表是空的。请先把列表滚动加载出来再试。' + tail;
      case 'list-login':
        return '需要登录 / 人机验证：这个 YouTube 播放列表要求登录或确认不是机器人。请先在这个浏览器里登录 YouTube 再试。';
      case 'risk':
        return '被风控拦截：YouTube 返回了 403 / 429 / 请求过于频繁。已停止后续条目，稍后再试。';
      case 'open-list-timeout':
        return '后台打开 YouTube 播放列表超时：请先在浏览器里打开这个列表，确认能看到视频后再试。';
      case 'list-mismatch':
        return '列表不匹配：这个标签页里的播放列表和链接里的 list 不一致（可能跳到了别的列表，或页面把推荐视频混排进来了）。'
          + '为避免把无关视频写进合集，已停止。请重新打开播放列表页（youtube.com/playlist?list=…）后再试。' + tail;
      default:
        return 'YouTube 数据处理失败（未知原因）。请重试，或先把视频链接在浏览器里打开一次再试。' + tail;
    }
  }

  /* ── 上传兜底判定（纯函数层）─────────────────────────────────────────────────
   * 直链取流失败时是否转「扩展取字节 + multipart 上传」，以及怎么切块/判上限/说人话。
   * 宿主只按返回值接线，不做判定也不写中文。
   * std: STD-158 | RFC 9110（2022）| 202 = 已受理必须轮询；401/429 属客户端问题，不转兜底
   * std: STD-160 | OWASP ASVS 4.0.3 V5 | 判定只认「有限数字 + 明确文本特征」，禁止 truthy 兜底
   * std: STD-164 | WHATWG Fetch | Content-Range 总量按 `bytes s-e/total` 或 `bytes 星号/total` 解析
   */

  /**
   * 直链 ASR 失败后是否允许上传兜底。
   * status = 引发失败的状态码（可数字/字符串/'job-failed'/'timeout'；无则 0），reason = 已经成型的失败文案。
   * 401/429 先返回 false（认证/限流与「取流被拒」无关，上传也会同样失败）；
   * reason 里已含「上传兜底」时返回 false（防递归、防一次调用两轮上传）。
   */
  function uploadFallbackEligible(status, reason) {
    const rawStatus = trim(status);
    const asNum = rawStatus ? Number(rawStatus) : 0;
    const s = Number.isFinite(asNum) ? asNum : 0;
    const r = trim(reason);
    if (s === 401 || s === 429) return false;
    if (r.indexOf('上传兜底') >= 0) return false;
    // 后端取流被拒 / 出网受限：细节可能出现在 detail 里（5xx + Network is unreachable 也算）
    if (/取流失败|直链可能绑定\s*IP|Network is unreachable|ENETUNREACH|getaddrinfo|ECONNRESET|download failed/i.test(r)) return true;
    return s === 400 || s === 403 || s === 404 || s === 410 || s === 422;
  }

  /** Range 请求头：`bytes=<offset>-<offset+chunk-1>`；非法 offset → 0，非法 chunk → 8 MiB */
  function uploadRangeHeader(offset, chunkBytes) {
    const o = numOrNull(offset);
    const start = o != null && o >= 0 ? Math.floor(o) : 0;
    const c = numOrNull(chunkBytes);
    const size = c != null && c > 0 ? Math.floor(c) : UPLOAD_CHUNK_BYTES;
    return 'bytes=' + start + '-' + (start + size - 1);
  }

  /**
   * 从 Content-Range 里取总字节数：`bytes 0-8388607/62914560` 与 `bytes * /62914560` 都认。
   * 未知（`*`）/ 乱码 / 缺头 → null（`/0` 是合法数字 0，不当成无效）。
   */
  function parseContentRangeTotal(header) {
    const s = trim(header);
    const i = s.lastIndexOf('/');
    if (i < 0) return null;
    const right = s.slice(i + 1).trim();
    if (!/^\d+$/.test(right)) return null;
    return Number(right);
  }

  /** 是否超过 60 MiB 上传上限（只认有限数字；null/NaN/'' 一律 false） */
  function uploadOverLimit(bytes) {
    const n = numOrNull(bytes);
    return n != null && n > UPLOAD_MAX_BYTES;
  }

  /**
   * 上传接口的失败状态 → 中文文案（401/413/404·405·501/429/5xx/0/其它各自独立）。
   * detail 一律压空白 + 截断 200 进括号，不回显服务端原文 HTML。
   * std: STD-161 | RFC 6750 + OWASP A02 | 401 只提示换 token，不改路径绕过、不重试
   * std: STD-162 | CWE-532 | 文案只含状态码 + 截断 detail，不含音频字节与 token
   */
  function mapUploadError(status, detail) {
    const rawStatus = trim(status);
    const asNum = rawStatus ? Number(rawStatus) : 0;
    const s = Number.isFinite(asNum) ? asNum : 0;
    const d = String(detail == null ? '' : detail).replace(/\s+/g, ' ').trim().slice(0, 200);
    const tail = d ? `（${d}）` : '';
    if (s === 401) return errorText('upload-auth', tail);
    if (s === 413) return errorText('upload-too-large-server', tail);
    if (s === 404 || s === 405 || s === 501) return errorText('upload-unavailable', tail);
    if (s === 429) return errorText('transcript-rate', tail);
    if (s >= 500) return errorText('upload-server', 'HTTP ' + s + tail);
    if (s === 0) return errorText('upload-network', tail);
    return errorText('upload-failed', 'HTTP ' + s + tail);
  }

  /**
   * 失败拼接：保留原错误，再追加「；上传兜底也失败：<上传错误>」。
   * 幂等：原错误里已有「上传兜底也失败」时原样返回（不叠第二层后缀）。
   */
  function withUploadFailure(original, uploadReason) {
    const o = trim(original);
    const u = trim(uploadReason);
    if (o && o.indexOf('上传兜底也失败') >= 0) return o;
    if (o && u) return o + '；上传兜底也失败：' + u;
    if (o) return o;
    if (u) return '上传兜底也失败：' + u;
    return errorText('upload-failed');
  }

  /* ── 播放列表批量（纯函数层）─────────────────────────────────────────────────
   * 与 lib/bilibili.js 合集层同构（各自独立实现，不跨模块引用）。
   * std: STD-009 | SemVer 2.0.0 | 只追加导出键，既有键名与语义逐字不变
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面 href / 进度对象是不可信输入：只抽 11 位 videoId，playlist id 不认作视频
   * std: STD-007 | PIPL 2021 最小必要 | 进度 key 用 djb2 派生，不把用户播放列表 URL 明文写进 storage 键
   */

  /** 东八区当天 YYYY-MM-DD（不得用 UTC 的 toISOString().slice(0,10)，跨日会写错一天） */
  function cstDate(d) {
    const t = d.getTime();
    if (Number.isNaN(t)) return '';
    return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  /** djb2（h=5381，h=((h*33)^code)>>>0）→ 8 位小写 hex */
  function djb2hex(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(16).padStart(8, '0');
  }

  /** 取 `list` 参数：只认 10–64 位 [A-Za-z0-9_-]，否则 ''（不猜） */
  function playlistId(url) {
    const s = trim(url);
    if (!s) return '';
    let u;
    try { u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch (_) { return ''; }
    const v = u.searchParams.get('list');
    return v && /^[A-Za-z0-9_-]{10,64}$/.test(v) ? v : '';
  }

  /**
   * 播放列表页白名单：YouTube 域 + 合法 list 参数。
   * 单视频（无 list）/ 频道页 / 外域 → false。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 域名按 YT_HOST 整体匹配，list 长度与字符集严格限定
   */
  function isPlaylistUrl(url) {
    const s = trim(url);
    if (!s) return false;
    let u;
    try { u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch (_) { return false; }
    if (!YT_HOST.test(u.hostname)) return false;
    return !!playlistId(u.href);
  }

  /** 列表身份归一：统一到 `youtube.com/playlist?list=<id>`（丢 v / index / t / si / pp / utm_*） */
  function normListUrl(url) {
    const id = playlistId(url);
    if (!id || !isPlaylistUrl(url)) return '';
    return 'youtube.com/playlist?list=' + id;
  }

  /** 进度 key：`youtube:collection:<8hex>`；非播放列表 → '' */
  function collectionKey(url) {
    const norm = normListUrl(url);
    return norm ? 'youtube:collection:' + djb2hex(norm) : '';
  }

  /**
   * 全量归一：watch?v= / youtu.be/<id> / /shorts/<id> / 裸 11 位 id → videoId 列表。
   * 去重保序、**不截断**；显式排除 playlist id（`PL…` 不是视频）。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 只抽 11 位 [A-Za-z0-9_-]；裸串先排除 PL 前缀
   */
  function normalizeListIdsAll(items) {
    const out = [];
    const seen = new Set();
    const arr = Array.isArray(items) ? items : [];
    for (const raw of arr) {
      if (typeof raw !== 'string') continue;
      const s = raw.trim();
      if (!s) continue;
      let id = '';
      if (ID_RE.test(s) && !/^PL/i.test(s)) id = s;
      else {
        const m = /watch\?(?:[^\s"'#]*&)?v=([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(s)
          || /youtu\.be\/([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(s)
          || /\/shorts\/([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(s);
        if (m) id = m[1];
      }
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  /** 加 limit 版本：缺省 / null / '' / 非有限数 / floor<=0 → 不限；>0 → min(500, n)（0 = 不限） */
  function normalizeListIds(items, limit) {
    const all = normalizeListIdsAll(items);
    if (limit === undefined || limit === null || limit === '') return all;
    const n = Number(limit);
    if (!Number.isFinite(n)) return all;
    const f = Math.floor(n);
    if (f <= 0) return all;
    return all.slice(0, Math.min(500, f));
  }

  function isPlainMap(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  /** 全局去重过滤：脏 seen 当空索引；hasOwnProperty 防原型链误判 */
  function filterSeen(ids, seen) {
    const arr = Array.isArray(ids) ? ids : [];
    if (!isPlainMap(seen)) return { kept: arr.slice(), skipped: 0 };
    const hit = (id) => Object.prototype.hasOwnProperty.call(seen, id) && isPlainMap(seen[id]);
    const kept = [];
    let skipped = 0;
    for (const id of arr) {
      if (typeof id === 'string' && hit(id)) { skipped++; continue; }
      kept.push(id);
    }
    return { kept, skipped };
  }

  /**
   * 合并去重索引：只接受 11 位 id；已存在的保留首次 listKey，只刷新 title / fetchedAt。
   * std: STD-040 | RFC 3339 | fetchedAt 用 ISO-8601 UTC
   * std: STD-043 | PIPL 2021 最小必要 | 只存 videoId / title / fetchedAt / listKey
   */
  function mergeSeen(prev, adds) {
    const next = {};
    if (isPlainMap(prev)) {
      for (const k of Object.keys(prev)) {
        const v = prev[k];
        if (!isPlainMap(v)) continue;
        next[k] = { title: trim(v.title), fetchedAt: trim(v.fetchedAt), listKey: trim(v.listKey) };
      }
    }
    const list = Array.isArray(adds) ? adds : [];
    for (const a of list) {
      if (!isPlainMap(a)) continue;
      const id = typeof a.id === 'string' ? a.id.trim() : '';
      if (!ID_RE.test(id)) continue;
      const title = singleLine(a.title).slice(0, 120);
      const at = trim(a.fetchedAt) || new Date().toISOString();
      const key = trim(a.listKey);
      const old = next[id];
      if (old) {
        next[id] = { title: title || old.title, fetchedAt: at || old.fetchedAt, listKey: old.listKey || key };
      } else {
        next[id] = { title, fetchedAt: at, listKey: key };
      }
    }
    return next;
  }

  /** 按 fetchedAt 倒序保留 maxEntries（缺省 5000；<=0 → 空；解析失败排最后） */
  function pruneSeen(seen, maxEntries) {
    if (!isPlainMap(seen)) return {};
    const rawMax = maxEntries === undefined || maxEntries === null || maxEntries === ''
      ? 5000
      : Math.floor(Number(maxEntries));
    const max = Number.isFinite(rawMax) ? rawMax : 5000;
    if (max <= 0) return {};
    const keys = Object.keys(seen);
    const tsOf = (k) => {
      const v = seen[k];
      const s = isPlainMap(v) ? trim(v.fetchedAt) : '';
      const t = Date.parse(s);
      return Number.isFinite(t) ? t : -Infinity;
    };
    keys.sort((a, b) => {
      const ta = tsOf(a);
      const tb = tsOf(b);
      if (ta !== tb) return tb - ta;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const out = {};
    for (const k of keys.slice(0, max)) {
      const v = seen[k];
      out[k] = isPlainMap(v)
        ? { title: trim(v.title), fetchedAt: trim(v.fetchedAt), listKey: trim(v.listKey) }
        : { title: '', fetchedAt: '', listKey: '' };
    }
    return out;
  }

  /** 顺序子集：去掉 progress.done；垃圾进度按「没有已完成」容错 */
  function pendingIds(allIds, progress) {
    const arr = Array.isArray(allIds) ? allIds : [];
    let done = [];
    if (progress && typeof progress === 'object') {
      if (Array.isArray(progress.done)) done = progress.done;
      else if (Array.isArray(progress)) done = progress;
    }
    const set = new Set(done.filter((x) => typeof x === 'string'));
    return arr.filter((id) => !set.has(id));
  }

  /** 进度并集（幂等、只多不少、保持首次出现顺序） */
  function mergeProgress(prev, ids, meta) {
    const m = meta || {};
    const prevDone = prev && Array.isArray(prev.done) ? prev.done.filter((x) => typeof x === 'string') : [];
    const next = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : [];
    const done = [];
    const seen = new Set();
    for (const id of prevDone.concat(next)) {
      if (seen.has(id)) continue;
      seen.add(id);
      done.push(id);
    }
    return {
      v: 1,
      url: trim(m.url) || (prev && trim(prev.url)) || '',
      done,
      updatedAt: trim(m.at) || (prev && trim(prev.updatedAt)) || '',
    };
  }

  /**
   * 熔断判定：登录 / 人机验证优先（A8），其次明显风控信号，最后连续 ≥3 条失败。
   * reason 只写中文，不回显服务端原文。
   * std: STD-057 | RFC 9110 | 状态码只在「HTTP 4xx / 状态码 4xx」上下文里算证据；裸数字（412/4290/1403）不是证据
   */
  function breakerState(consecutive, lastError) {
    const msg = trim(lastError);
    const n = Math.max(0, Math.floor(Number(consecutive) || 0));
    if (/LOGIN_REQUIRED|sign in|需要登录|要求登录|机器人验证|判定为机器人|确认你不是机器人|confirm you'?re not a bot/i.test(msg)) {
      return {
        stop: true,
        kind: 'login',
        reason: '需要登录 / 人机验证：这个 YouTube 播放列表要求登录或确认不是机器人。已停止后续条目，请先在这个浏览器里登录 YouTube。',
      };
    }
    if (/(?:HTTP|状态码)\s*(?:403|429)(?![0-9])|too many requests|请求过于频繁/i.test(msg)) {
      return {
        stop: true,
        kind: 'risk',
        reason: '被风控拦截：YouTube 返回了 403 / 429 / 请求过于频繁。已停止后续条目，稍后再试。',
      };
    }
    if (n >= 3) return { stop: true, kind: 'fails', reason: `连续 ${n} 条失败，已停止后续条目` };
    return { stop: false, kind: '', reason: '' };
  }

  /** 码点长度 / 码点截断（与既有 clipCodePoints 同口径：中文 1 字 = 1，不劈代理对） */
  function cpLen(s) { return Array.from(String(s == null ? '' : s)).length; }
  function cpClip(s, max) {
    if (max <= 0) return '';
    const chars = Array.from(String(s == null ? '' : s));
    return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
  }

  /**
   * 字幕 / ASR 节选行：最多 SUB_LINES 行 `  - [m:ss] 文本`，超出只报剩余行数。
   * std: STD-006 | OWASP Top 10 2021 A03 | 页面/后端文本先 singleLine + sanitizeBody 再进 Markdown
   */
  function subLines(segs) {
    const out = [];
    const shown = Math.min(SUB_LINES, segs.length);
    for (let i = 0; i < shown; i++) {
      out.push(`  - [${formatTime(segs[i].start)}] ${sanitizeBody(singleLine(segs[i].text))}`);
    }
    if (segs.length > SUB_LINES) out.push(`  - （另有 ${segs.length - SUB_LINES} 行未列出）`);
    return out;
  }

  /**
   * 条目「字幕（节选）」小节：恒出三级标题，四态文案互不冒充。
   * 有字幕段 → 摘要行 + 节选；无字幕 + 未配置 → 原因行 + 既有提醒行；
   * 无字幕 + ASR 成功 → 逐字稿行 + 节选；无字幕 + 失败 → 原因行；都没有 → 明确说没发起 ASR。
   * std: STD-004 | RFC 2119/8174 | MUST NOT 把「未取到」写成「没有字幕 / 没有内容」
   * std: STD-011 | CommonMark 0.30 + GFM | `###` 三级标题 + 嵌套列表项，不破坏 `^## ` 计数
   */
  function captionBlock(it) {
    const cap = it && it.caption && typeof it.caption === 'object' ? it.caption : null;
    const tr = it && it.transcript && typeof it.transcript === 'object' ? it.transcript : null;
    const out = ['### 字幕（节选）'];
    const capSegs = cap ? normalizeSegments(cap.segments) : [];
    if (cap && (Number(cap.count) > 0 || capSegs.length)) {
      const count = Math.floor(Number(cap.count) || 0) || capSegs.length;
      out.push(`- 字幕：${singleLine(cap.lang) || '?'}（${singleLine(cap.kind) || 'manual'}）· ${count} 段`);
    }
    if (capSegs.length) {
      for (const l of subLines(capSegs)) out.push(l);
    } else if (cap) {
      // 旧调用方只传了段数没传 segments：说清原因，不用 0 段冒充
      out.push('- （未取到文字，原因：字幕段未随条目回传）');
    }
    if (tr && tr.requested === true) {
      if (tr.unconfigured === true) {
        out.push('- （未取到文字，原因：未配置后端，未发起 ASR）');
        out.push(`- ${TRANSCRIPT_UNCONFIGURED_NOTE}`);
      } else {
        const segs = tr.ok === true ? normalizeSegments(tr.segments) : [];
        if (tr.ok === true && segs.length) {
          out.push(`- 逐字稿：${segs.length} 段（asr）`);
          for (const l of subLines(segs)) out.push(l);
        } else {
          out.push(`- （未取到文字，原因：${sanitizeBody(singleLine(tr.reason) || errorText('transcript-failed'))}）`);
        }
      }
    } else if (!cap) {
      out.push('- （未取到文字，原因：本条没有字幕轨，且未发起 ASR）');
    }
    return out;
  }

  /**
   * 单条正文截断（不含 `## 标题`）：按 code point 计 ≤ BODY_MAX；超限在行边界切 + 追加截断标记。
   * 截断标记本身计入预算，所以输出正文不会超过上限。
   * std: STD-006 | OWASP Top 10 2021 | 按 code point 截断，不产生超限正文、不劈代理对
   */
  function capBody(lines) {
    const marker = '- ' + BODY_TRUNC;
    const budget = Math.max(0, BODY_MAX - cpLen(marker) - 1); // 预留「标记行 + 它前面的换行」
    const out = [];
    let total = 0;
    for (const line of lines) {
      const add = cpLen(line) + (out.length ? 1 : 0);
      if (total + add <= budget) { out.push(line); total += add; continue; }
      const remain = budget - total - (out.length ? 1 : 0);
      if (remain > 0) out.push(cpClip(line, remain));
      out.push(marker);
      return { lines: out, truncated: true };
    }
    return { lines: out, truncated: false };
  }

  /**
   * 列表身份判定（纯函数，永不 throw）：只有「页面 listId = want」或「页面引用集合全部 = want」才放行。
   * 返回 { ok, want, got, reason }；reason ∈ want-invalid / page-list-differs / dom-list-mixed / dom-list-missing / no-identity。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 输入校验 fail-closed：非法 want / 不一致 / 混入 / 无证据一律拒绝
   * std: STD-009 | SemVer 2.0.0 | 只追加导出键（既有 API 零变更）
   */
  function listMatch(want, gotListId, gotListIds) {
    const w = trim(want);
    const got = trim(gotListId);
    const res = { ok: false, want: w, got: got, reason: '' };
    if (!/^[A-Za-z0-9_-]{10,64}$/.test(w)) { res.reason = 'want-invalid'; return res; }
    if (got) {
      if (got === w) { res.ok = true; return res; }
      res.reason = 'page-list-differs';
      return res;
    }
    const list = [];
    const seenList = {};
    const arr = Array.isArray(gotListIds) ? gotListIds : [];
    for (const v of arr) {
      const s = trim(v);
      if (!/^[A-Za-z0-9_-]{10,64}$/.test(s) || seenList[s]) continue;
      seenList[s] = 1;
      list.push(s);
    }
    if (!list.length) { res.reason = 'no-identity'; return res; }
    if (list.indexOf(w) < 0) { res.got = list[0]; res.reason = 'dom-list-missing'; return res; }
    if (list.length > 1) {
      res.got = list.filter((x) => x !== w)[0] || '';
      res.reason = 'dom-list-mixed';
      return res;
    }
    res.ok = true;
    return res;
  }

  /**
   * 合集 Markdown 组装（单文件）：frontmatter 6 键 → `# 标题` → 来源行（>50 提示）→ 3 列目录
   * → 每条 `## 标题` 小节（频道 / 时长·发布 / 简介 / 字幕节选）→ 未完成。
   * std: STD-011 | CommonMark 0.30 + GFM | 单 frontmatter、目录行数 = count、| 转义、换行压空格
   * std: STD-021 | YAML 1.2（双引号标量子集）| 字符串 yamlQuote；count / skipped_duplicates 无引号整数
   * std: STD-004 | RFC 2119/8174 | 未配置 ≠ 失败 ≠ 0 段；未完成写清原因
   */
  function buildCollection(opts) {
    const o = opts || {};
    const incoming = Array.isArray(o.items) ? o.items : [];
    const failures = Array.isArray(o.failures) ? o.failures : [];
    const untried = Math.max(0, Math.floor(Number(o.untried) || 0));
    const skippedDuplicates = Math.max(0, Math.floor(Number(o.skippedDuplicates) || 0));
    const items = [];
    const seenIds = new Set();
    for (const it of incoming) {
      const dupId = trim(it && it.video && it.video.videoId);
      if (ID_RE.test(dupId)) {
        if (seenIds.has(dupId)) continue;
        seenIds.add(dupId);
      }
      items.push(it);
    }
    const fetched = trim(o.fetchedAt) || cstDate(new Date());
    const count = items.length;
    const missing = failures.length + untried;
    const title = `YouTube 合集 - ${count}条 - ${fetched}`;
    const url = trim(o.url);
    const source = trim(o.source) || 'youtube-playlist';
    const cell = (v) => singleLine(v).replace(/\|/g, '\\|');
    const titleOf = (v, id) => singleLine(v && v.title) || (id ? `YouTube ${id}` : 'YouTube');

    const lines = [];
    lines.push('---');
    lines.push(`title: ${yamlQuote(title)}`);
    lines.push(`collection_url: ${yamlQuote(url)}`);
    lines.push(`fetched: ${yamlQuote(fetched)}`);
    lines.push(`count: ${count}`);
    lines.push(`skipped_duplicates: ${skippedDuplicates}`);
    lines.push(`source: ${yamlQuote(source)}`);
    lines.push('---');
    lines.push('');
    lines.push(`# ${title}`);
    lines.push('');
    lines.push(`> 来源：${url} · 成功 ${count} 条 · 未完成 ${missing} 条`
      + (skippedDuplicates > 0 ? ` · 跳过重复 ${skippedDuplicates} 条` : ''));
    if (count > 50) lines.push(`> 本合集共 ${count} 条（超过 50 条，建议按批查看）`);
    lines.push('');
    lines.push('## 目录');
    lines.push('');
    lines.push('| # | 标题 | 视频 id |');
    lines.push('|---|---|---|');
    items.forEach((it, i) => {
      const v = (it && it.video) || {};
      const id = trim(v.videoId);
      lines.push(`| ${i + 1} | ${cell(titleOf(v, id))} | ${cell(id)} |`);
    });
    items.forEach((it) => {
      const v = (it && it.video) || {};
      const id = trim(v.videoId);
      const body = [];
      body.push(`- 频道：${singleLine(v.channel) || '未取到'}`);
      body.push(`- 时长：${singleLine(v.durationText) || '未取到'} · 发布：${singleLine(v.uploadDate) || '未取到'}`);
      body.push(`- 简介：${singleLine(sanitizeBody(v.description)).slice(0, 200) || '（无简介）'}`);
      for (const l of captionBlock(it)) body.push(l);
      const capped = capBody(body);
      lines.push('');
      lines.push(`## ${titleOf(v, id)}`);
      lines.push('');
      for (const l of capped.lines) lines.push(l);
    });
    if (failures.length || untried > 0) {
      lines.push('');
      lines.push('## 未完成');
      lines.push('');
      for (const f of failures) lines.push(`- ${trim(f && f.id)}：${singleLine(f && f.error)}`);
      if (untried > 0) {
        lines.push(`- （后续 ${untried} 条未尝试：${singleLine(o.stopReason) || '已停止'}）`);
      }
    }
    const md = lines.join('\n');
    return { md, fileName: `${title}.md`, title, count, missing, skippedDuplicates };
  }

  const API = {
    videoId, normLang, langMatches, trackRank, pickTrack,
    decodeEntities, parseTimedtext, formatTime, formatDuration, timestampLink,
    yamlQuote, slugify, fileName, sanitizeBody, buildNote, transcriptText, describeTrack,
    isAllowedMediaUrl, pickMedia, mediaFor, segmentCountOf, identityOk, parseChapters, coverUrls,
    transcriptPlan, ocrPlan, clampFrames, mapBackendError, errorText,
    normalizeSegments, normalizeBase, isAllowedBackend, normalizeScreenshots,
    YT_REFERER, OCR_NOTE_SCREENSHOTS, OCR_DEFAULT_MAX_FRAMES,
    TRANSCRIPT_UNCONFIGURED_NOTE, OCR_UNCONFIGURED_NOTE,
    // 播放列表批量（spec AC2/AC3/AC4）
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    playlistId, isPlaylistUrl, normListUrl, collectionKey, normalizeListIds, normalizeListIdsAll,
    filterSeen, mergeSeen, pruneSeen, pendingIds, mergeProgress, breakerState, buildCollection,
    // 列表身份判定（AC3；只追加）
    listMatch,
    // 上传兜底（直链取流失败时的第二路；只追加）
    // std: STD-169 | SemVer 2.0.0 | 只追加导出键，既有键名与语义逐字不变
    UPLOAD_MAX_BYTES, UPLOAD_CHUNK_BYTES, UPLOAD_FILE_NAME, UPLOAD_LANG, AUDIO_CANDIDATE_MAX,
    uploadFallbackEligible, uploadRangeHeader, parseContentRangeTotal, uploadOverLimit,
    mapUploadError, withUploadFailure, audioCandidatesForUpload,
  };
  g.VIDEO = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : self);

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
  // std: STD-013 | 项目既有约定（中文文案单源）| 未配置提醒只在这里维护一份，宿主不得手抄
  const TRANSCRIPT_UNCONFIGURED_NOTE = '逐字稿：未配置后端（设置里填地址与 token 后可自动生成）';
  const OCR_UNCONFIGURED_NOTE = '画面文字：未配置后端，本次未生成';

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
    const asrOk = !!(tr && tr.ok === true);
    const asrSegs = asrOk && Array.isArray(tr.segments) ? tr.segments : [];
    const trKind = !tr ? 'caption'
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
    lines.push(`transcript_source: ${yamlQuote(asrOk ? 'youtube-asr' : (opt.source || 'youtube-captions'))}`);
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
        lines.push('没有字幕轨道；已按 transcript:false 跳过转写（不代表视频没有内容）');
      }
      lines.push('');
    } else if (trKind === 'failed') {
      lines.push('## 逐字稿');
      lines.push('');
      lines.push(`逐字稿未取到：${sanitizeBody(singleLine(tr.reason) || errorText('transcript-failed'))}`);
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
   * 从 player 的 adaptiveFormats 里挑音频/视频直链（选择只在纯函数层做，注入层只搬运）。
   * audio：audio/mp4 优先，同档 bitrate 降序；video：itag===18 优先，否则 height 降序（并列 bitrate 降序）。
   * 返回 {ok, audio, video, hasAudio, hasVideo, reason}；ok = hasAudio || hasVideo。
   * reason ∈ ''|'no-media'|'blocked-domain'——单轨是否够用由 mediaFor 按消费方判定。
   * std: STD-001 | SemVer 2.0.0 | 只增字段：audio/video/reason 保留，新增 hasAudio/hasVideo，ok 放宽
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
      const itag = numOrNull(f.itag);
      const bitrate = numOrNull(f.bitrate) || 0;
      if (mime.toLowerCase().indexOf('audio/') >= 0) {
        audio.push({ url, mimeType: mime, itag: itag == null ? 0 : itag, bitrate });
      }
      if (mime.toLowerCase().indexOf('video/mp4') >= 0) {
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
    audio.sort((a, b) => {
      const am = /audio\/mp4/i.test(a.mimeType) ? 1 : 0;
      const bm = /audio\/mp4/i.test(b.mimeType) ? 1 : 0;
      if (am !== bm) return bm - am;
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
    return { ok: hasAudio || hasVideo, audio: bestAudio, video: bestVideo, hasAudio, hasVideo, reason };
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

  function errorText(code, detail) {
    const c = trim(code).toLowerCase();
    const d = trim(detail);
    const tail = d ? `（${d.slice(0, 200)}）` : '';
    switch (c) {
      case 'mismatch':
        return '页面返回的视频与请求的不一致：可能页面还在显示上一个视频。请重新打开这个视频页再试。' + tail;
      case 'blocked-domain':
        return '直链不在白名单内：YouTube 给的是 blob:/data: 或非 googlevideo.com 地址，出于安全不转发给后端。' + tail;
      case 'no-audio':
        return '没有可转写的音频流：这个视频的 player 响应里没有 audio/* 直链。' + tail;
      case 'no-video':
        return '没有可截图的视频流：这个视频的 player 响应里没有 video/mp4 直链。' + tail;
      case 'no-media':
        return '这个视频的 player 响应里既没有音频流也没有视频流：无法转写，也无法抽帧识别画面。' + tail;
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
        return '转写超时：等待超过预算，任务可能仍在后端运行，稍后可以再试一次（不会重复提交）。';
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
        return '画面文字超时：等待超过预算（180 秒），任务可能仍在后端运行，稍后可以再试一次（不会重复提交）。';
      case 'ocr-failed':
        return '画面 OCR 失败：后端报告任务失败。' + tail;
      case 'ocr-empty':
        return '后端返回 0 段画面文字：可能画面里确实没有文字，也可能模型没识别到；这不代表视频没有内容。';
      case 'cancelled':
        return '已取消：本次请求被停止，后续请求没有再发出。';
      default:
        return 'YouTube 数据处理失败（未知原因）。请重试，或先把视频链接在浏览器里打开一次再试。' + tail;
    }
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
  };
  g.VIDEO = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : self);

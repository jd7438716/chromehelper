/* lib/douyin.js — 抖音单个作品 → Markdown 笔记（纯函数层，无宿主依赖，classic script）
 *
 * 为什么单独一层：链接/短链/分享口令识别、SSR 数据的宽容归一、笔记组装、文件名安全化
 * 全是纯计算，跟 chrome.* 无关，所以能在 dev/test-douyin.mjs 里逐条单测。
 * 网络那半截在 lib/page-fns.js（页面注入）与 lib/host-chrome.js（工具编排）里。
 *
 * std: STD-005 | OWASP ASVS 4.0.3 V5 | 分享文案 / SSR JSON / 评论一律不可信：限深限长、只 JSON.parse 不 eval
 * std: STD-011 | CommonMark 0.30 + GFM | 笔记正文纯文本拼接，独立 --- 行由 sanitizeBody 消掉
 * std: STD-012 | Obsidian 笔记约定（项目事实标准 lib/video.js#buildNote）| frontmatter 扁平 + 小节二级标题 + <标题> - <id>.md
 * std: STD-013 | 项目既有约定（HANDOFF §4 + 代码风格）| classic script + IIFE 挂 globalThis + 可选 module.exports，注释中文
 */
(function (g) {
  const AWEME_RE = /^\d{19,20}$/;
  const SHORT_CODE_RE = /^[A-Za-z0-9_-]{5,64}$/;
  const URL_RE = /https?:\/\/[^\s"'<>]+/gi;
  const DESC_KEYS = ['desc', 'description', 'caption', 'preview_title'];
  const ID_KEYS = ['aweme_id', 'awemeId', 'item_id', 'itemId'];
  const MAX_TEXT = 4000;

  function str(v) { return v == null ? '' : String(v); }
  function trim(v) { return str(v).trim(); }

  function hostOf(url) {
    try { return String(new URL(String(url)).hostname || '').toLowerCase(); } catch (_) { return ''; }
  }

  /** 域名白名单：douyin.com（含 www / v 子域）/ iesdouyin.com。别的一律不认。 */
  function isDouyinUrl(url) {
    const h = hostOf(url);
    return !!h && /(^|\.)(douyin\.com|iesdouyin\.com)$/i.test(h);
  }

  /** URL 只可能是 ASCII：抹掉分享口令里紧贴链接的中文/emoji（否则会把尾随文本带进 fetch） */
  function cutAscii(u) {
    return str(u)
      .replace(/[^\x20-\x7e].*$/, '')
      .replace(/[，。,.;；:：!！?？)）\]】"'<>]+$/, '');
  }

  function urlsIn(text) {
    const list = str(text).match(URL_RE) || [];
    return list.map(cutAscii).filter(Boolean);
  }

  /** 分享口令整段文字 → 第一条抖音域名的 http(s) 链接（其余文本丢弃） */
  function shareUrl(text) {
    const s = trim(text);
    if (!s) return null;
    if (/^https?:\/\//i.test(s) && isDouyinUrl(s)) return cutAscii(s);
    for (const u of urlsIn(s)) if (isDouyinUrl(u)) return u;
    // 分享文案偶尔不带协议头：v.douyin.com/xxx
    const bare = /((?:v\.)?(?:www\.)?douyin\.com\/[^\s"'<>]+)/i.exec(s);
    if (bare) {
      const u = cutAscii('https://' + bare[1]);
      if (isDouyinUrl(u)) return u;
    }
    return null;
  }

  /** 从任意输入里认出作品 id：只接受 19–20 位数字（宁可拒绝，也不误认别的数字段） */
  function awemeId(input) {
    const s = trim(input);
    if (!s) return null;
    if (AWEME_RE.test(s)) return s;
    const url = /^https?:\/\//i.test(s) ? cutAscii(s) : shareUrl(s);
    if (!url || !isDouyinUrl(url)) return null;
    if (/^v\.douyin\.com$/i.test(hostOf(url))) return null; // 短链离线认不出 id，交给 shortCode
    let u;
    try { u = new URL(url); } catch (_) { return null; }
    const segs = String(u.pathname || '').split('/').filter(Boolean);
    for (let i = 0; i < segs.length; i++) {
      if (AWEME_RE.test(segs[i])) return segs[i];
    }
    const q = u.searchParams.get('modal_id') || u.searchParams.get('aweme_id') || u.searchParams.get('item_id');
    return q && AWEME_RE.test(q) ? q : null;
  }

  /** v.douyin.com/<code> → code（纯离线识别，绝不联网） */
  function shortCode(input) {
    const s = trim(input);
    if (!s) return null;
    const url = shareUrl(s);
    if (!url || !/^v\.douyin\.com$/i.test(hostOf(url))) return null;
    let seg = '';
    try { seg = String(new URL(url).pathname || '').split('/').filter(Boolean)[0] || ''; } catch (_) { return null; }
    return SHORT_CODE_RE.test(seg) ? seg : null;
  }

  /**
   * 输入分类：bare-id / video-url / short-url / share-text / none。
   * share-text 表示"整段分享口令"，此时 url / awemeId / shortCode 至少有一个已抠出。
   */
  function parseShare(input) {
    const out = { kind: 'none', awemeId: null, shortCode: null, url: null };
    const s = trim(input);
    if (!s) return out;
    if (AWEME_RE.test(s)) {
      out.kind = 'bare-id';
      out.awemeId = s;
      return out;
    }
    const url = shareUrl(s);
    if (!url) return out;
    out.url = url;
    const onlyUrl = s === url || s.replace(/[\s)）\]】]+$/, '') === url;
    if (/^v\.douyin\.com$/i.test(hostOf(url))) {
      out.shortCode = shortCode(url);
      out.kind = onlyUrl ? 'short-url' : 'share-text';
      return out;
    }
    out.awemeId = awemeId(url);
    out.kind = onlyUrl ? 'video-url' : 'share-text';
    return out;
  }

  /** 多个候选键取第一个"有值"的（0 / false 也算有值，空串不算） */
  function firstOf(list) {
    for (const v of list) {
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
  }

  function pick(obj, keys) {
    if (!obj || typeof obj !== 'object') return undefined;
    for (const k of keys) {
      const v = obj[k];
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
  }

  function hasKey(obj, keys) {
    if (!obj || typeof obj !== 'object') return false;
    for (const k of keys) {
      const v = obj[k];
      if (v !== undefined && v !== null && v !== '') return true;
    }
    return false;
  }

  /**
   * 深度优先找"同时含文案键与作品 id 键"的对象。
   * 限深 12 / 限节点 20000 / Set 防环 —— 页面数据是外部输入，不能让它把宿主拖死。
   */
  function findAweme(root) {
    if (!root || typeof root !== 'object') return null;
    const seen = new Set();
    let budget = 20000;
    function walk(node, depth) {
      if (!node || typeof node !== 'object') return null;
      if (depth > 12) return null;
      if (seen.has(node)) return null;
      seen.add(node);
      if (budget-- <= 0) return null;
      if (!Array.isArray(node) && hasKey(node, DESC_KEYS) && hasKey(node, ID_KEYS)) return node;
      const children = Array.isArray(node) ? node : Object.keys(node).map((k) => node[k]);
      for (let i = 0; i < children.length; i++) {
        const hit = walk(children[i], depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    try { return walk(root, 0); } catch (_) { return null; }
  }

  /** 计数：数字 / "1.2万" / "3,456" / undefined 都收敛成非负整数 */
  function toCount(v) {
    if (v === undefined || v === null || v === '') return 0;
    if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
    const s = str(v).replace(/[,，\s]/g, '');
    const m = /^(\d+(?:\.\d+)?)\s*(万|w|W|亿)?/.exec(s);
    if (!m) return 0;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) return 0;
    const mul = m[2] === '亿' ? 1e8 : m[2] ? 1e4 : 1;
    return Math.round(n * mul);
  }

  function trimNum(x) {
    return (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, '');
  }

  /** 展示用：12345 → "1.2 万"；1234 → "1234" */
  function formatCount(v) {
    const n = toCount(v);
    if (n >= 100000000) return trimNum(n / 100000000) + ' 亿';
    if (n >= 10000) return trimNum(n / 10000) + ' 万';
    return String(n);
  }

  /** 秒 / 毫秒 / ISO / "2024-10-09" → YYYY-MM-DD；认不出 → ''
   *  时间戳按**东八区**取日期（抖音是国内站，CST 00:00–07:59 发布的作品不能显示成前一天），
   *  且不依赖运行机器的本地时区（CI / 海外机器结果一致，F-5）。 */
  function cstDate(d) {
    const t = d.getTime();
    if (Number.isNaN(t)) return '';
    return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  function toDate(v) {
    if (v === undefined || v === null || v === '') return '';
    try {
      const s = str(v).trim();
      if (typeof v === 'number' || /^\d{10,13}$/.test(s)) {
        let n = Number(s);
        if (!Number.isFinite(n) || n <= 0) return '';
        if (n < 1e12) n *= 1000;
        return cstDate(new Date(n));
      }
      const m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(s);
      if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
      return cstDate(new Date(s));
    } catch (_) { return ''; }
  }

  function clipText(v, max) {
    const t = str(v).replace(/\r\n?/g, '\n').trim();
    return t.length > max ? t.slice(0, max) : t;
  }

  /**
   * 去掉文案/话题**尾部**的「展开 / 收起」开关词（含中间被空格 / 换行 / 全角空格隔开的情况）。
   * 只认尾部：正文中间的「展开方式」这类正常词不能被误伤。
   * std: STD-013 | 项目既有约定（HANDOFF §4 + 代码风格）| 纯函数可单测，文案清洗只在 pure 层做一份
   */
  const TOGGLE_RE = /(?:[\s\u00a0]*(?:展\s*开|收\s*起))+\s*$/;
  function stripToggle(v) { return str(v).replace(TOGGLE_RE, '').replace(/\s+$/, ''); }

  function pushUrls(out, v) {
    if (!v) return;
    if (typeof v === 'string') {
      if (/^https?:\/\//i.test(v.trim())) out.push(v.trim());
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) pushUrls(out, x);
      return;
    }
    if (typeof v === 'object') {
      pushUrls(out, v.url_list);
      pushUrls(out, v.urlList);
      pushUrls(out, v.urls);
      pushUrls(out, v.url);
      pushUrls(out, v.display_image);
      pushUrls(out, v.origin_url);
      pushUrls(out, v.download_url);
    }
  }

  function dedupe(list) {
    const out = [];
    const seen = new Set();
    for (const v of list) {
      if (seen.has(v)) continue;
      seen.add(v);
      out.push(v);
    }
    return out;
  }

  /**
   * 图片地址白名单（AC2）：只接受 http(s) + 抖音图片 CDN 域名，按**点分段后缀**整体匹配。
   * 允许：douyinpic.com / byteimg.com / douyin.com / bytecdn.(cn|com|net) 及其子域。
   * 为什么不用 indexOf/includes 子串判断：douyinpic.com.evil.example、notbytecdn.com 这类
   * 伪造域会直接放行，页面被投毒时攻击者域名会写进用户笔记（点击即外发 Referer）。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | URL 白名单，主机名整体匹配，非法 scheme 一律拒绝
   * std: STD-009 | SemVer 2.0.0 | 新增导出，不改既有键名与语义
   */
  function isAllowedImageUrl(url) {
    const s = trim(url);
    if (!s) return false;
    if (!/^https?:\/\//i.test(s)) return false;
    let h = '';
    try { h = String(new URL(s).hostname || '').toLowerCase(); } catch (_) { return false; }
    if (!h) return false;
    if (h === 'douyinpic.com' || /\.douyinpic\.com$/.test(h)) return true;
    if (h === 'byteimg.com' || /\.byteimg\.com$/.test(h)) return true;
    if (h === 'douyin.com' || /\.douyin\.com$/.test(h)) return true;
    return /(^|\.)bytecdn\.(cn|com|net)$/.test(h);
  }

  /* ── 图片内嵌（data URI）纯函数层 ─────────────────────────────────────────────
   * 为什么放这里：MIME 白名单、base64、data URI、跳过/失败文案全是纯计算，能离线单测；
   * 宿主（lib/host-chrome.js#embedNoteImages）只负责 fetch 与预算编排。
   * std: STD-009 | SemVer 2.0.0 | 只追导出，既有键名与语义不变
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | content-type 严格白名单；只信响应头，不猜二进制格式
   * std: STD-006 | OWASP Top 10 2021 A03/A08 | base64 只由本地编码器产出，不 eval / 不 innerHTML
   */
  const EMBED_MAX_BYTES = 4 * 1024 * 1024;
  const EMBED_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  /** content-type → 白名单 MIME（去参数、trim、小写）；不在白名单给 ''（含 svg/bmp/空值） */
  function imageMime(contentType) {
    const s = trim(contentType).toLowerCase();
    if (!s) return '';
    const base = s.split(';')[0].trim();
    return EMBED_MIMES.indexOf(base) >= 0 ? base : '';
  }

  /**
   * 手写 base64（不依赖 btoa / Buffer / TextEncoder）：接受字符串 / Uint8Array / ArrayBuffer / 字节数组。
   * 空输入 → ''；按 3 字节一组输出 4 字符，末尾补 `=`；大输入分段拼接（不 push 大数组，避免爆栈）。
   */
  function base64Encode(bytes) {
    if (bytes == null) return '';
    let len = 0;
    let get = null;
    if (typeof bytes === 'string') {
      len = bytes.length;
      get = (i) => bytes.charCodeAt(i) & 0xff;
    } else if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(bytes)) {
      // 跨 realm 也可靠：ArrayBuffer.isView 不依赖 instanceof；Buffer / TypedArray / DataView 都命中
      const u = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      len = u.length;
      get = (i) => u[i];
    } else if (Array.isArray(bytes)) {
      len = bytes.length;
      get = (i) => Number(bytes[i]) & 0xff;
    } else if (typeof bytes.byteLength === 'number') {
      const u = new Uint8Array(bytes);
      len = u.length;
      get = (i) => u[i];
    } else {
      return '';
    }
    if (!len) return '';
    const parts = [];
    let chunk = '';
    for (let i = 0; i < len; i += 3) {
      const b0 = get(i);
      const b1 = i + 1 < len ? get(i + 1) : 0;
      const b2 = i + 2 < len ? get(i + 2) : 0;
      chunk += B64_ALPHABET[b0 >> 2];
      chunk += B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
      chunk += i + 1 < len ? B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
      chunk += i + 2 < len ? B64_ALPHABET[b2 & 63] : '=';
      if (chunk.length >= 65536) { parts.push(chunk); chunk = ''; }
    }
    if (chunk) parts.push(chunk);
    return parts.join('');
  }

  /** `data:<mime>;base64,<b64>`；mime 不在白名单或内容为空 → ''（调用方据此回退成 URL 行） */
  function toDataUri(mime, bytes) {
    const m = imageMime(mime);
    if (!m) return '';
    const b64 = base64Encode(bytes);
    return b64 ? 'data:' + m + ';base64,' + b64 : '';
  }

  /** 注记文案单一真源（宿主与纯函数层共用一份，避免中文在两处漂移）
   *  kind='oversize' → `（图片过大未内嵌：<url>）`；kind='fail' → `（内嵌失败：<reason>）`
   *  std: STD-086 | 项目既有约定（HANDOFF §3.1 中文单源）| 文案只在 lib/douyin.js 维护
   */
  function embedAnnotation(kind, url, reason) {
    const k = trim(kind).toLowerCase();
    if (k === 'oversize') return `（图片过大未内嵌：${trim(url)}）`;
    if (k === 'fail') return `（内嵌失败：${trim(reason)}）`;
    return '';
  }

  /** 图文作品的图片：既可能是 {url_list:[...]}，也可能是裸字符串，统一抽成 http(s) 列表。
   *  不回退到 cover/video_cover：封面是视频的，不是"图文作品"（否则视频会被误判成图文，F-4）。
   *  AC2：先白名单过滤再按完整 URL 去重保序（外域 / ftp: / data: / javascript: 一律丢弃）。 */
  function collectImages(src) {
    const out = [];
    try {
      pushUrls(out, pick(src, ['images', 'image_list', 'image_infos', 'image_urls']));
      const post = pick(src, ['image_post_info', 'imagePostInfo']);
      if (post) pushUrls(out, pick(post, ['images', 'image_list']));
    } catch (_) {}
    // std: STD-005 | OWASP ASVS 4.0.3 V5 | 图片 URL 走主机名白名单；非白名单丢弃而不是写进笔记
    return dedupe(out.filter(isAllowedImageUrl));
  }

  /**
   * 封面（AC1.2）：按优先级取第一个白名单 URL，取不到给 ''。
   * 优先级：src.origin_cover > src.cover > video.origin_cover > video.cover > video.dynamic_cover > video_cover。
   * 为什么不回退到 images[0]：封面与图文原图语义不同（A4 / F-4），图文作品的首图不是"封面"。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 封面 URL 与图片同一条白名单，非法 scheme/外域一律丢弃
   * std: STD-004 | RFC 2119/8174 | 取不到封面写空串，MUST NOT 编造封面地址
   */
  function collectCover(src) {
    try {
      const video = pick(src, ['video', 'video_info', 'videoInfo']);
      const v = video && typeof video === 'object' ? video : {};
      const candidates = [
        pick(src, ['origin_cover', 'originCover']),
        pick(src, ['cover']),
        pick(v, ['origin_cover', 'originCover']),
        pick(v, ['cover']),
        pick(v, ['dynamic_cover', 'dynamicCover']),
        pick(src, ['video_cover', 'videoCover']),
      ];
      for (const c of candidates) {
        if (!c) continue;
        const urls = [];
        pushUrls(urls, c);
        for (const u of urls) if (isAllowedImageUrl(u)) return u;
      }
    } catch (_) {}
    return '';
  }

  function collectTags(src, desc) {
    const out = [];
    const push = (v) => {
      // 话题尾部也会带「展开」（#网络工程师展开）：与文案走同一条清洗，避免把按钮文字当话题
      const s = stripToggle(trim(v)).replace(/^#/, '').trim();
      if (s && !out.includes(s)) out.push(s);
    };
    try {
      // 页面可见 DOM 富提取（lib/page-fns.js#douyinInfo 的 dom-title 分支）把真实话题放进 raw.tags；
      // 这里优先承接它，与 SSR 的 text_extra / challenges / 文案 # 派生并存并去重（A10）。
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面可控文本只接受字符串，清洗去 # / 尾部展开、去重
      // std: STD-013 | 项目既有约定（分层）| 页面只抽文本，话题清洗/去重/上限留在纯函数层
      const direct = pick(src, ['tags']);
      if (Array.isArray(direct)) {
        for (const t of direct) if (typeof t === 'string') push(t); // 非字符串忽略，不抛错
      }
      const te = pick(src, ['text_extra', 'textExtra', 'tag_list']);
      if (Array.isArray(te)) {
        for (const t of te) push(pick(t, ['hashtag_name', 'hashtagName', 'tag_name', 'tagName', 'cha_name', 'name']));
      }
      const ch = pick(src, ['challenges', 'cha_list']);
      if (Array.isArray(ch)) {
        for (const t of ch) push(pick(t, ['cha_name', 'chaName', 'tag_name', 'name']));
      }
    } catch (_) {}
    if (!out.length && desc) {
      const re = /#([^\s#@]+)/g;
      let m;
      while ((m = re.exec(desc))) push(m[1]);
    }
    return out.slice(0, 30);
  }

  /**
   * SSR 数据 / 页面裁剪后的 raw → 扁平结构。
   * 宽容规则（设计 §2.1，实现不得加严）：键名多别名逐层回退；缺失给空值/0；任何输入都不抛错。
   */
  function normalizeInfo(raw) {
    const stats = { play: 0, digg: 0, comment: 0, share: 0, collect: 0 };
    const out = {
      awemeId: '', type: 'video', title: '', author: '', authorId: '',
      createTime: '', tags: [], images: [], cover: '', musicTitle: '', stats,
      // statsKnown=false 表示**页面没提供**互动数据（不是平台真的是 0）：
      // 两者在笔记/问答里必须能区分，否则会把"没取到"当成真实数据交付（F-V3）。
      statsKnown: false,
      // 逐项「这一项页面到底给没给」：部分解析时缺的项必须写「未取到」，不能写成 0
      statsFound: { play: false, digg: false, comment: false, share: false, collect: false },
    };
    try {
      if (!raw || typeof raw !== 'object') return out;
      let src = raw;
      if (!(hasKey(src, DESC_KEYS) && hasKey(src, ID_KEYS))) src = findAweme(raw) || src;
      if (!src || typeof src !== 'object') return out;

      out.awemeId = trim(pick(src, ID_KEYS));
      // DOM 兜底与 SSR 数据都经过这里：尾部「展开/收起」是页面按钮文字，不是文案
      out.title = stripToggle(clipText(pick(src, DESC_KEYS), MAX_TEXT));

      const author = pick(src, ['author', 'author_info', 'authorInfo']);
      if (author && typeof author === 'object') {
        out.author = clipText(firstOf([
          pick(author, ['nickname', 'nickName', 'name', 'unique_id']),
        ]), 200);
        out.authorId = trim(pick(author, ['uid', 'sec_uid', 'secUid', 'short_id']));
      } else {
        out.author = clipText(author, 200);
      }
      if (!out.author) out.author = clipText(pick(src, ['nickname', 'nickName', 'author_name']), 200);
      if (!out.authorId) out.authorId = trim(pick(src, ['author_id', 'authorId', 'uid', 'sec_uid']));
      // 站点「我的」入口（/user/self）不是作品作者：DOM 兜底若误取，这里统一归一为空串，
      // 避免笔记里出现 author_id: "self"。身份判定不看这个字段，不影响 judgeDouyinIdentity。
      // std: STD-004 | RFC 2119/8174 | author_id MUST NOT 为 self（站点导航是「我」，不是作者）
      if (/^self$/i.test(out.authorId)) out.authorId = '';

      out.createTime = toDate(pick(src, ['create_time', 'createTime', 'publish_time', 'timestamp']));

      const music = pick(src, ['music', 'music_info', 'musicInfo']);
      out.musicTitle = music && typeof music === 'object'
        ? clipText(pick(music, ['title', 'music_name', 'name']), 200)
        : clipText(music, 200);

      out.images = collectImages(src);
      // std: STD-004 | RFC 2119/8174 | 没有封面就写空串；封面不参与 type 判定（只有封面仍是 video）
      out.cover = collectCover(src);
      out.tags = collectTags(src, out.title);

      const st = pick(src, ['statistics', 'stats', 'stat', 'counts']) || {};
      const num = (keys) => toCount(firstOf([pick(st, keys), pick(src, keys)]));
      // 逐项记录"平台有没有给这个计数"（0 也算给了；'' / null 视为没给）。
      // 为什么逐项：DOM 兜底只解析到点赞/评论/收藏/分享时，播放没有对应节点——
      // 若整体 statsKnown 为 true 就把播放写成 0，等于冒充「平台确实 0 播放」（verify F1）。
      // std: STD-004 | RFC 2119/8174 | 未知统计 MUST NOT 写 0；逐项三态（有值 / 0 / 未取到）
      const keysOf = {
        play: ['play_count', 'playCount', 'play'],
        digg: ['digg_count', 'diggCount', 'digg', 'like_count'],
        comment: ['comment_count', 'commentCount', 'comment'],
        share: ['share_count', 'shareCount', 'share'],
        collect: ['collect_count', 'collectCount', 'collect'],
      };
      const found = {};
      for (const k of ['play', 'digg', 'comment', 'share', 'collect']) {
        found[k] = hasKey(st, keysOf[k]) || hasKey(src, keysOf[k]);
      }
      // statsKnown 保留"整体是否提供了任何一项"的既有语义（合集/问答仍用它做总开关）
      out.statsFound = found;
      out.statsKnown = found.play || found.digg || found.comment || found.share || found.collect;
      stats.play = num(keysOf.play);
      stats.digg = num(keysOf.digg);
      stats.comment = num(keysOf.comment);
      stats.share = num(keysOf.share);
      stats.collect = num(keysOf.collect);

      const kind = trim(pick(src, ['aweme_type', 'awemeType', 'media_type']));
      out.type = out.images.length || /^(68|2)$/.test(kind) || /image/i.test(kind) ? 'image' : 'video';
    } catch (_) {}
    return out;
  }

  /** 评论归一：脏数据丢弃而不是抛错；按 author+text 去重
   *  新增 likeCount（数值，与 likes 等值）与 timeText（单行 ≤40 字符）；去重键与顺序不变。
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面评论是不可信文本：压空白、截断（作者 80 / 正文 4000 / 时间 40）
   *  std: STD-009 | SemVer 2.0.0 | 只追加可选字段，既有 author/text/likes/time 键语义不变
   */
  function normalizeComments(list) {
    const out = [];
    try {
      const arr = Array.isArray(list) ? list : [];
      const seen = new Set();
      for (const item of arr) {
        if (!item) continue;
        let author = '';
        let rawText = '';
        let likes = 0;
        let hasLikes = false;
        let time = '';
        let timeText = '';
        let isReply = false;
        if (typeof item === 'string') {
          rawText = clipText(item, MAX_TEXT);
        } else if (typeof item === 'object') {
          const a = item.author;
          if (a && typeof a === 'object') author = trim(pick(a, ['nickname', 'nickName', 'name', 'unique_id']));
          else author = trim(a);
          if (!author) author = trim(pick(item, ['nickname', 'user_name', 'userName', 'author_name']));
          rawText = clipText(firstOf([pick(item, ['text', 'content', 'comment_text']), item.comment]), MAX_TEXT);
          const likeRaw = pick(item, ['likes', 'like_count', 'digg_count', 'diggCount']);
          if (likeRaw !== undefined && likeRaw !== null && likeRaw !== '') hasLikes = true;
          likes = toCount(firstOf([likeRaw, 0]));
          time = trim(pick(item, ['time', 'create_time', 'createTime']));
          // 时间显示：优先页面层已给的 timeText（别名 time_text），否则从 time 派生；单行、≤40 字符
          timeText = singleLine(firstOf([pick(item, ['timeText', 'time_text']), time])).slice(0, 40);
          isReply = item.isReply === true;
        }
        // 只留正文：前缀作者名/省略号、回复 @ 前缀、时间/地区/赞数/UI 尾缀全部剥掉
        // std: STD-005 | OWASP ASVS 4.0.3 V5 | 清洗在纯函数层做唯一一份，页面层不重复实现
        const text = cleanCommentText(rawText, author, isReply);
        if (!text) continue;
        // 没提供 timeText / 赞数时，从原始文本尾部补齐（页面层给了更准确的值就不覆盖）
        const meta = parseCommentMeta(rawText);
        if (!timeText) timeText = meta.timeText;
        if (!hasLikes && meta.likeCount) likes = meta.likeCount;
        const key = author + '\u0000' + text;
        if (seen.has(key)) continue;
        seen.add(key);
        // std: STD-009 | SemVer 2.0.0 | 只追加可选字段 isReply，既有键语义不变
        out.push({
          author: author.slice(0, 80), text, likes, likeCount: likes, time, timeText,
          isReply: !!isReply,
        });
        if (out.length >= 200) break;
      }
    } catch (_) {}
    return out;
  }

  /** YAML 双引号字符串：转义反斜杠和引号（同 lib/video.js）
   *  std: STD-021 | YAML 1.2（仅双引号标量子集）| 只输出 "…" 标量：反斜杠/引号转义、换行压成空格，避免歧义类型 */
  function yamlQuote(v) {
    return '"' + str(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ') + '"';
  }

  /** 文件名安全化：保留中日韩文字，去掉 Windows 非法字符，压掉连续空白
   *  截断按 **Unicode 码点**（同 clipCodePoints）：否则 emoji 标题会在代理对中间切开，
   *  产生孤立高/低代理进下载文件名，且文件名前缀与 frontmatter title 不再逐字一致（verify 第 5 轮 F4）。
   *  std: STD-071 | OWASP ASVS 4.0.3 V5（输入校验 / 文本截断）| 文件名截断以码点为单位，MUST NOT 切开代理对
   *  std: STD-093 | Chrome 下载契约 | 文件名由本函数生成，60 码点上限；与笔记标题同源
   */
  function slugify(text, max) {
    const s = str(text)
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '');
    const limit = (typeof max === 'number' && isFinite(max) && max > 0) ? Math.floor(max) : 60;
    const clipped = clipCodePoints(s, limit).trim();
    return clipped || 'douyin';
  }

  /** 笔记文件名：`<标题> - <awemeId>.md`（id 天然唯一，同名不同视频不覆盖） */
  function fileName(title, id) {
    return `${slugify(title)} - ${id}.md`;
  }

  /** 正文里独立成行的 --- 会破坏 frontmatter/分隔线语义，整行替换掉（同 lib/video.js） */
  function sanitizeBody(text) {
    return str(text)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => (/^\s*-{3,}\s*$/.test(l) ? '—' : l))
      .join('\n')
      .trim();
  }

  function singleLine(v) {
    return str(v).replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  /**
   * DOM 计数字面量 → 非负整数；解析不到给 **null（不是 0）**。
   * 规则：去 `,`/`，` → 整串 `^数字\s*(万|w|W|亿)?$` → 乘数 → Math.round。
   * 为什么只允许「数字与单位之间」的空白：`1.2 万` 合法，但 `12 34` 必须失败（否则把两个数字粘成 1234，verify F2）。
   * 为什么整串匹配：`123abc` / `1 天前` 里的数字都不能被当成统计值（否则会把时间当赞数）。
   * 为什么不返回 0：`未取到 ≠ 平台确实是 0`，0 会冒充真实数据（F-V3）。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面文本是不可信输入：整串数字匹配，非数字一律 null
   * std: STD-004 | RFC 2119/8174 | 解析不到 MUST NOT 写 0
   */
  function parseDomCount(v) {
    if (v === undefined || v === null) return null;
    if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
    // 阈值收紧（verify F2）：只去千分位逗号，不吞数字内部空白；数字与单位之间允许空白。
    const s = str(v).replace(/[,，]/g, '').trim();
    if (!s) return null;
    const m = /^(\d+(?:\.\d+)?)\s*(万|w|W|亿)?$/.exec(s);
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return null;
    const mul = m[2] === '亿' ? 1e8 : (m[2] ? 1e4 : 1);
    return Math.round(n * mul);
  }

  /**
   * 按 **Unicode 码点** 截断，绝不劈开代理对（emoji 会散成孤立高/低代理进 YAML 与文件名）。
   * `String.prototype.slice` 按 UTF-16 码元切，恰好切在代理对中间就会产出非法字符。
   * std: STD-071 | OWASP ASVS 4.0.3 V5（输入校验 / 文本截断）| 文本截断以码点为单位，MUST NOT 切开代理对（Unicode 15.0 / RFC 3629 良构）
   * std: STD-021 | YAML 1.2（双引号标量子集）| 标题最终走 yamlQuote，非法代理会被原样转义进 frontmatter
   */
  function clipCodePoints(s, max) {
    const chars = Array.from(str(s));
    return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
  }

  /**
   * frontmatter / `# 标题` 用的短标题：剥话题 → 压空白 → 超 60 截断加 `…`（总长 60 码点）。
   * 去话题后为空则回落「压空白后的原文」前 60 字；空 desc → 空串（由 buildNote 兜底）。
   * 与 collectTags 用同一条话题规则（/#[^\s#@]+/），保证 tags 与标题同源。
   * std: STD-071 | OWASP ASVS 4.0.3 V5（输入校验 / 文本截断）| emoji/补充平面字符按码点计数，截断不产生孤立代理（Unicode 15.0 / RFC 3629）
   * std: STD-021 | YAML 1.2（双引号标量子集）| 短标题最终走 yamlQuote，不在这里加引号
   * std: STD-012 | 项目既有约定（Obsidian 笔记）| 标题去话题，正文 `## 文案` 仍保留全文
   */
  function shortTitle(desc, tags) {
    const raw = str(desc);
    let s = singleLine(raw.replace(/#[^\s#@]+/g, ' '));
    if (!s) s = clipCodePoints(singleLine(raw), 60);
    if (Array.from(s).length > 60) s = clipCodePoints(s, 59) + '…';
    return s;
  }

  /**
   * 笔记标题（frontmatter `title` / `# 标题` / 下载文件名三者共用的**唯一**来源）。
   * verify F7：宿主此前直接 `shortTitle(info.title)`，没走 sanitizeBody/stripToggle，
   * 文案含独立 `---` 行时 frontmatter 写 `—` 而文件名留 `---`，两条路径漂移。
   * std: STD-012 | 项目既有约定（Obsidian 笔记）| 标题去话题，正文 `## 文案` 仍保留全文
   * std: STD-093 | Chrome storage / 文件下载契约 | 文件名与标题同源，都由本函数产出
   */
  function noteTitle(info) {
    const i = info || {};
    return shortTitle(singleLine(sanitizeBody(stripToggle(i.title))), i.tags);
  }

  /* 页面评论尾缀（时间[·地区] + 可选赞数 + UI 词）——clean 与 meta 抽取共用同一组规则。
   * 为什么「纯 UI 词重复」不再算尾缀：「请分享回复」「欢迎大家分享回复」是正常中文正文，
   * 只有时间（强信号）或赞数（≥2 个 UI 词）紧邻时才当按钮文案剥（verify F3）。
   * 时间也只在「紧邻 UI 尾缀」时才算 meta：正文中间的「3天前」不会误判成发布时间。
   */
  const CMT_UI = '(?:分享|回复|展开|收起)';
  const CMT_TAIL_TIME = new RegExp(
    '\\d{1,2}(?:秒|分钟|小时|天|周|月|年)前(?:\\s*[·・]\\s*[^\\s·・\\d]{1,12})?'
    + '(?:\\s*\\d+(?:\\.\\d+)?[万wW]?)?(?:\\s*' + CMT_UI + ')+\\s*$'
  );
  const CMT_TAIL_NUM = new RegExp('\\s*\\d+(?:\\.\\d+)?[万wW]?(?:\\s*' + CMT_UI + '){2,}\\s*$');
  const CMT_META_TAIL = new RegExp(
    '(\\d{1,2}(?:秒|分钟|小时|天|周|月|年)前(?:\\s*[·・]\\s*[^\\s·・\\d]{1,12})?)'
    + '(?:\\s*(\\d+(?:\\.\\d+)?[万wW]?))?(?:\\s*' + CMT_UI + ')+\\s*$'
  );
  const CMT_META_LIKE = new RegExp('\\s*(\\d+(?:\\.\\d+)?[万wW]?)(?:\\s*' + CMT_UI + '){2,}\\s*$');

  /**
   * 评论文本只留正文：剥「作者名+省略号」前缀、「回复 @甲：」结构性前缀（裸 `@提及` 仅回复剥）、时间/地区/赞数/UI 尾缀。
   * 前缀只在作者名后紧跟省略号时剥（作者「谢谢」+ 正文「谢谢分享」不能被剥成「分享」，verify F3）；
   * 尾缀只在时间/赞数紧邻 UI 词时剥（「请分享回复」这类正常正文原样保留）。
   * 纯表情 / 普通中文正文原样保留；只剩作者名 → ''。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面文本不可信：压单行后按白名单式规则剥前缀尾缀
   * std: STD-007 | PIPL 2021 最小必要 | 清洗只减少写入内容（UI 文案），不扩大采集
   */
  function cleanCommentText(text, author, isReply) {
    let s = singleLine(text);
    if (!s) return '';
    const a = singleLine(author);
    if (a) {
      const esc = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const withDots = new RegExp('^' + esc + '\\s*(?:\\.{2,}|…+|。{2,})\\s*');
      // 只有「作者名 + 省略号」才是页面拼接的前缀；同名开头的正常正文不动
      if (withDots.test(s)) s = s.replace(withDots, '');
      else if (s === a) s = '';
    }
    // 嵌套回复：`回复 @甲：内容` 是页面给的结构性前缀，任何评论都剥
    s = s.replace(/^回复\s*@[^：:]{1,30}[：:]\s*/, '');
    // verify F8：裸 `@提及` 只在**回复**语境里是页面前缀；普通评论 `@张三 今天几点`
    // 是用户正文，删掉等于丢内容（AC5 只要求剥作者名+省略号与时间/赞数/UI 尾缀）。
    // verify 第 5 轮 F3：`@甲：内容` 形状必须把冒号一起剥掉，否则 text 会残留前导「：」。
    if (isReply === true) s = s.replace(/^@[^：:\s]{1,30}\s*[：:]?\s*/, '');
    // 尾缀：只认「时间[·地区] [赞数] UI词+」与「赞数 + ≥2 UI 词」；纯 UI 词不算（verify F3）
    if (CMT_TAIL_TIME.test(s)) s = s.replace(CMT_TAIL_TIME, '');
    else if (CMT_TAIL_NUM.test(s)) s = s.replace(CMT_TAIL_NUM, '');
    return s.trim();
  }

  /**
   * 从原始评论文本尾部抽取 timeText（`15小时前·四川`，≤40）与 likeCount（UI 词前的数字）。
   * 捕获不到给 `{ timeText:'', likeCount:0 }`；normalizeComments 只在输入没提供时才采用。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 只抽取，不解释：捕获不到给空值，不猜
   * std: STD-009 | SemVer 2.0.0 | 新增纯函数导出，不改既有键
   */
  function parseCommentMeta(text) {
    const s = singleLine(text);
    // 只在「尾部确实是时间/赞数 + ≥2 UI 词」时抽取；正文中间的「3天前」不算（verify F4）
    const tail = CMT_META_TAIL.exec(s);
    if (tail) {
      const timeText = tail[1] ? tail[1].slice(0, 40) : '';
      const likeCount = tail[2] ? (parseDomCount(tail[2]) || 0) : 0;
      return { timeText, likeCount };
    }
    const lm = CMT_META_LIKE.exec(s);
    const likeCount = lm ? (parseDomCount(lm[1]) || 0) : 0;
    return { timeText: '', likeCount };
  }

  /* ── 逐字稿（纯函数层）───────────────────────────────────────────────────────
   * 为什么放这里：播放地址白名单、分段归一、时间戳、逐字稿行、失败文案全是可离线判定的计算，
   * 与 chrome.* 无关；网络与轮询在 lib/host-chrome.js，页面取值在 lib/page-fns.js。
   * std: STD-046 | 项目分层约定 | 白名单/分段/时间戳/Markdown 归纯函数层，宿主只做编排
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 后端/页面来的 URL 与文本一律当不可信：白名单 + 压空白 + 截断
   */

  /** 后端地址白名单：只允许 https；http 仅限本机回环（127.0.0.1 / localhost / [::1]）
   *  std: STD-005 | OWASP ASVS 4.0.3 V9 | 传输只允许 https，loopback http 例外，防止 token/直链明文外发
   *  std: STD-009 | SemVer 2.0.0 | 新增导出，不改既有键名与语义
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

  /** 规范化后端地址：只保留 scheme://host[:port]，去尾斜杠与路径；非法返回 ''
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 不接受 userinfo / query，避免把凭据塞进 base
   */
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

  /** 播放直链允许的主机后缀（唯一真源）：页面注入层通过参数接收同一份，避免两处规则漂移 */
  const PLAY_HOST_SUFFIXES = ['douyinvod.com', 'douyin.com', 'bytecdn.cn', 'bytecdn.com', 'bytecdn.net'];

  /** 播放地址白名单：http(s) + 域名属于 douyinvod.com / douyin.com（含子域）或 bytecdn.cn|com|net（含子域）
   *  只认这几类实测 CDN；不加入 douyinpic.com 等未证实域名，也不放行 blob:/data:/javascript:
   *  bytecdn 不用 indexOf 子串匹配：否则 notbytecdn.com / bytecdn.attacker.example 也能过，
   *  页面一旦被投毒就会把攻击者地址转发给用户后端（verify F7）。
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | URL 白名单，主机名整体匹配，非法 scheme 一律拒绝
   */
  function isAllowedPlayAddr(url) {
    const s = trim(url);
    if (!s) return false;
    if (!/^https?:\/\//i.test(s)) return false;
    let h = '';
    try { h = String(new URL(s).hostname || '').toLowerCase(); } catch (_) { return false; }
    if (!h) return false;
    for (const suf of PLAY_HOST_SUFFIXES) {
      if (h === suf || h.slice(-(suf.length + 1)) === '.' + suf) return true;
    }
    return false;
  }

  /** 秒 → 'mm:ss'（NaN/负 → '00:00'；超过 99 分钟不回绕，自然变三位）
   *  std: STD-011 | CommonMark 0.30 + GFM | 时间戳只作正文纯文本前缀，不生成链接
   */
  function formatTimestamp(sec) {
    const n = Number(sec);
    const total = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    const mm = Math.floor(total / 60);
    const ss = total % 60;
    return String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
  }

  /** 分段归一：过滤空文本、数值安全、end ≥ start、按 start 升序、上限 5000 段 / 单段 2000 字符
   *  对任意输入（null / 字符串 / 嵌套数组 / 巨长文本）都不抛错。
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 后端 JSON 是不可信输入：类型/长度都要夹
   *  std: STD-032 | OWASP ASVS 4.0.3 V5 | 禁止 `Number(x) || 默认` 吞掉显式 0：数值一律 Number.isFinite 判定
   */
  function normalizeSegments(list) {
    const out = [];
    const num = (v) => {
      if (typeof v === 'number') return Number.isFinite(v) ? v : null;
      const t = trim(v);
      if (!t) return null;
      const n = Number(t);
      return Number.isFinite(n) ? n : null;
    };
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
      const s = num(raw.start);
      const e = num(raw.end);
      const start = s == null ? 0 : (s < 0 ? 0 : s);
      let end = e == null ? start : e;
      if (end < start) end = start;
      out.push({ start, end, text });
    }
    out.sort((a, b) => a.start - b.start);
    return out;
  }

  /** 分段 → 正文行（只产行，不产小节标题；标题由 buildNote 负责，避免两处重复） */
  function transcriptLines(segs) {
    const list = Array.isArray(segs) ? segs : [];
    return list.map((s) => `[${formatTimestamp(s && s.start)}] ${singleLine(s && s.text)}`);
  }

  /** 画面水印样式表（窄正则：宁漏判，绝不误杀正常短句）
   *  只覆盖实测形态：`字幕by…` / `字幕：by …` / `@某人 制作|出品|剪辑`。
   *  std: STD-194 | 项目既有约定（判据可维护性：单段 + 长度 + 窄样式表）| 可枚举样式而非启发式
   *  std: STD-004 | RFC 2119/8174 | 「疑似水印」必须能在输出层显式表达，不得静默丢弃
   */
  const WATERMARK_PATTERNS = [/字幕\s*[bB][yY]/, /字幕\s*[：:]\s*by/i, /@\S{1,20}\s*(制作|出品|剪辑)/];

  /** 是否「只有一段画面水印」（单段 + ≤20 字 + 命中窄样式表）
   *  三重条件缺一不可；命中只代表「疑似」，调用方不得据此删除原文。
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 后端文本不可信：先判类型，压空白后按长度上限
   *  std: STD-004 | RFC 2119/8174 | 宁可漏判（不误杀有效语音），MUST NOT 用长度或主观猜测替代可枚举判据
   */
  function watermarkOnly(segs) {
    if (!Array.isArray(segs) || segs.length !== 1) return false;
    const t = singleLine(segs[0] && segs[0].text);
    if (!t || t.length > 20) return false;
    return WATERMARK_PATTERNS.some((re) => re.test(t));
  }

  /** 逐字稿覆盖范围 → { fromSec, toSec, durationSec? }
   *  - 没有可用分段 → null（不编造 0）
   *  - durationSec 缺失/非正 → **不写该键**（无数据不假造全长）
   *  - toSec 夹到 durationSec（后端时间戳偶尔越过总长）
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 时间戳一律按不可信输入清洗（NaN / 负 / 乱序）
   *  std: STD-004 | RFC 2119/8174 | 「覆盖到哪」必须可自证：缺数据就缺字段，不得写估值
   */
  function transcriptCoverage(segs, durationSec) {
    const flat = [];
    const push = (v) => {
      if (Array.isArray(v)) { for (const x of v) push(x); return; }
      flat.push(v);
    };
    push(segs);
    const spans = [];
    for (const raw of flat) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const s = Number(raw.start);
      const e = Number(raw.end);
      if (!Number.isFinite(s) && !Number.isFinite(e)) continue;
      const start = Number.isFinite(s) && s > 0 ? s : 0;
      const end = Number.isFinite(e) && e >= start ? e : start;
      spans.push({ start, end });
    }
    if (!spans.length) return null;
    spans.sort((a, b) => a.start - b.start);
    const fromSec = Math.floor(spans[0].start);
    let toSec = 0;
    for (const span of spans) toSec = Math.max(toSec, span.end);
    toSec = Math.ceil(toSec);
    const out = { fromSec, toSec };
    const dur = Number(durationSec);
    if (Number.isFinite(dur) && dur > 0) {
      out.durationSec = Math.round(dur);
      if (out.toSec > out.durationSec) out.toSec = out.durationSec;
    }
    return out;
  }

  /** 覆盖范围 → '覆盖 00:00–02:39 / 全长 02:49'（缺全长时只给覆盖段；无范围 → ''）
   *  用 en dash `–`（与证据文本逐字符一致，不用连字符）。
   *  std: STD-086 | 项目既有约定（中文单源）| 文案只在 lib/douyin.js 写一次
   */
  function coverageText(cov) {
    if (!cov || typeof cov !== 'object') return '';
    const fromSec = Number(cov.fromSec);
    const toSec = Number(cov.toSec);
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec)) return '';
    let s = '覆盖 ' + formatTimestamp(fromSec) + '–' + formatTimestamp(toSec);
    const dur = Number(cov.durationSec);
    if (Number.isFinite(dur) && dur > 0) s += ' / 全长 ' + formatTimestamp(dur);
    return s;
  }

  /* ── 录音时长与逐字稿完整性（长音频：74 分钟播客这类「整段一次录」） ─────────────
   * 为什么需要这一组：录音兜底的默认上限是 900s（实时成本的硬顶），超长作品过去只能拿到前
   * 15 分钟；更隐蔽的是**转写侧截断**——实测第 59 集录了 232s 只回 14 段（到 01:32），武大那条
   * 录了 275s 只回 21 段（到 02:18），调用方从输出里看不出「缺尾」，还当成整段成功。
   * 这里只做纯计算：① 显式 maxSeconds 放宽到 2 小时（体积仍在上传预算内）② 覆盖范围 vs 全长
   * → 可判定的「缺尾」结论 + 统一措辞。
   * std: STD-046 | 项目分层约定 | 纯计算放 lib/douyin.js，宿主只编排与透传
   * std: STD-004 | RFC 2119/8174 | 缺尾 MUST 可归因并给下一步；MUST NOT 把 1.5 分钟的转写当整段成功
   * std: STD-158 | RFC 9110（2022）| 体积预算不靠缩短时长绕过：24kbps opus 下 2 小时 ≈ 21.6MB，仍 < 60MiB
   */
  const RECORD_DEFAULT_MAX_SECONDS = 18000; // 不传 maxSeconds：按视频时长，最长 5 小时（不设 15 分钟小天花板）
  const RECORD_HARD_MAX_SECONDS = 18000; // 显式 maxSeconds 的上限（5 小时；5h × 24kbps ≈ 54MB，仍 < 60MiB）
  const RECORD_POLL_BUDGET_MAX_SECONDS = 18000; // 录音转写的轮询预算上限（同样是 5 小时，别让它成为第二个天花板）
  const RECORD_COMPLETE_TOLERANCE_SECONDS = 10; // 末段静音/时间戳误差的容忍带
  // 单段音频的上传预算：50MB（24kbps 下 ≈ 4.85 小时）。分段并行时每段都按这个上限切，
  // 这样永远不会撞 60MiB 上传硬顶；5 小时整段也就 54MB，分 2 段后每段 ~27MB。
  const RECORD_SEGMENT_UPLOAD_MAX_SECONDS = 17476; // ≈ 50MB / 3KB·s⁻¹

  /** maxSeconds 夹取：显式值 → [1, 18000]；省略 → min(时长+5, 18000)；无时长 → 60。
   *  与 RECORDER.clampMaxMs（页面侧 15 分钟）分工不同：这里管「要不要面向上传预算放开」。
   *  std: STD-032 | OWASP ASVS 4.0.3 V5 | 禁止 `Number(x) || 默认` 吞掉显式 0
   */
  function clampRecordSeconds(sec, duration) {
    const n = Number(sec);
    if (Number.isFinite(n) && n > 0) return Math.max(1, Math.min(RECORD_HARD_MAX_SECONDS, Math.round(n)));
    const dur = Number(duration);
    if (Number.isFinite(dur) && dur > 0) return Math.max(1, Math.min(RECORD_DEFAULT_MAX_SECONDS, Math.ceil(dur) + 5));
    return 60;
  }

  /** 录音后的转写轮询预算（秒）：默认 180；长音频按 **1× 实时** 给（5 小时 → 5 小时预算），上限 18000。
   *  显式 maxWaitSec 只增不减（用户明确要等更久时以它为准，仍夹到 600）。
   *  std: STD-158 | RFC 9110（2022）| 202 受理后的等待预算必须覆盖「排队 + 转写」，不能按固定 600s 一刀切
   */
  function recordPollBudget(seconds, waitSec) {
    const w = Number(waitSec);
    const base = Number.isFinite(w) && w > 0 ? Math.min(600, Math.floor(w)) : 0;
    const s = Number(seconds);
    const scaled = Number.isFinite(s) && s > 0 ? 60 + Math.ceil(s) : 0;
    return Math.max(180, base, Math.min(RECORD_POLL_BUDGET_MAX_SECONDS, scaled));
  }

  /** 覆盖范围 → 是否缺尾（缺 > 10s 才算；没有全长数据 → false，不猜）。
   *  std: STD-004 | RFC 2119/8174 | 缺数据时 MUST 沉默，不得写估值当结论
   */
  function coverageIncomplete(cov) {
    if (!cov || typeof cov !== 'object') return false;
    const to = Number(cov.toSec);
    const dur = Number(cov.durationSec);
    if (!Number.isFinite(to) || !Number.isFinite(dur) || dur <= 0) return false;
    return dur - to > RECORD_COMPLETE_TOLERANCE_SECONDS;
  }

  /** 缺尾 → '完整性：缺尾 02:20（覆盖 00:00–01:32 / 全长 03:52）· 建议重转写'；完整 / 无数据 → ''
   *  std: STD-086 | 项目既有约定（中文单源）| 措辞只在这里写一次，宿主只拼接
   */
  function incompletenessText(cov) {
    if (!coverageIncomplete(cov)) return '';
    const gap = Math.max(0, Math.round(Number(cov.durationSec) - Number(cov.toSec)));
    const covText = coverageText(cov);
    return '完整性：缺尾 ' + formatTimestamp(gap) + (covText ? '（' + covText + '）' : '') + ' · 建议重转写';
  }

  /** 未配置后端时正文/摘要共用的提醒（唯一真源；host 不得手抄第二份）
   *  std: STD-086 | 项目既有约定（HANDOFF §3.1 中文单源）| 中文文案只在 lib/douyin.js 维护一份
   *  std: STD-084 | OWASP Top 10 2021 A02 | 文案只含配置指引，不含任何凭据片段
   */
  const TRANSCRIPT_UNCONFIGURED_NOTE = '逐字稿：未配置抖音助手后端（设置里填地址与 token 后可自动生成）';

  /** 「只识别到画面水印」的统一措辞（唯一真源；host 的摘要行与笔记正文都引用它，不手抄第二份）
   *  std: STD-191 | 项目既有约定（中文单源）| 中文文案只在 lib/douyin.js 维护一份
   *  std: STD-004 | RFC 2119/8174 | 疑似水印必须显式表达，且 MUST NOT 冒充有效逐字稿
   */
  const TRANSCRIPT_WATERMARK_NOTE = '疑似仅识别到画面水印，判为无有效语音';

  /** 画面文字未配置提醒（正文与摘要共用，逐字符固定；host 不得手抄第二份）
   *  std: STD-086 | 项目既有约定（HANDOFF §3.1 中文单源）| 中文文案只在 lib/douyin.js 维护一份
   *  std: STD-084 | OWASP Top 10 2021 A02 | 文案只含状态说明，不含任何凭据片段
   *  std: STD-004 | RFC 2119/8174 | 未配置 ≠ 失败 ≠ 没有内容，四态文案互不冒充
   */
  const OCR_UNCONFIGURED_NOTE = '画面文字：未配置后端，本次未生成';

  /** 三态判定：raw 严格 === true/false，其余（含 "false" 字符串 / null / 0 / 对象）一律 auto
   *  返回 { mode, requested, unconfigured }；requested=false 时宿主必须零外发。
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 禁止 truthy/falsy 强转，避免 "false" 被误判为开
   *  std: STD-009 | SemVer 2.0.0 | 新增纯函数导出，不改既有导出键语义
   */
  function transcriptMode(raw, configured) {
    const mode = raw === true ? 'on' : raw === false ? 'off' : 'auto';
    const requested = mode === 'on' || (mode === 'auto' && !!configured);
    return { mode, requested, unconfigured: mode === 'auto' && !configured };
  }

  /** 画面 OCR 三态判定（与 transcriptMode 逐行同构）
   *  `=== true` 才开、`=== false` 才关；`"true"` / `"false"` / `1` / `0` / `null` / `{}` 一律 auto（禁止 truthy 兜底）。
   *  auto 时按「是否配了后端 token」决定；未配置时 requested=false 且 unconfigured=true（宿主必须零外发）。
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 严格布尔，禁止 !!v / Number(x) || 默认
   *  std: STD-009 | SemVer 2.0.0 | 新增纯函数导出，不改既有导出键语义
   */
  function ocrMode(raw, configured) {
    const mode = raw === true ? 'on' : raw === false ? 'off' : 'auto';
    const requested = mode === 'on' || (mode === 'auto' && !!configured);
    return { mode, requested, unconfigured: mode === 'auto' && !configured };
  }

  /* ── 画面 OCR（纯函数层）─────────────────────────────────────────────────────
   * 为什么放这里：截图地址白名单、段/图归一、笔记渲染全是可离线判定的计算；
   * 抽帧请求与轮询在 lib/host-chrome.js（HTTP/编排），页面取流复用 PAGE.douyinPlayAddr。
   * 不变量：截图只接受后端 `/assets/` 下的路径（外域 / 协议相对 / `..` / query·hash 一律丢弃），
   *   绝不下载图片；丢弃数量如实计数（可观测，不静默吞掉）。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 后端返回的 URL 当不可信输入：路径白名单 + 整条丢弃 + 计数
   * std: STD-007 | PIPL 2021 最小必要 | 截图只写公开只读 URL，不下载、不转存
   * std: STD-009 | SemVer 2.0.0 | 只新增导出，不改既有键名与语义
   */
  const OCR_DEFAULT_MAX_FRAMES = 40;
  const OCR_DEFAULT_INTERVAL_SEC = 1.0;
  const OCR_NOTE_SCREENSHOTS = 20; // 笔记/工具输出最多列 20 张，超出只给数量
  const OCR_MAX_SHOTS = 500;       // 归一上限：超出也计入 dropped

  /** 截图路径白名单：必须是 `/assets/…`（只允许 ASCII 文件名段），`..` / query / hash 一律空串
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 路径白名单优先于 URL 解析：`?token=` / `#` / 跳级段直接拒绝
   */
  function normalizeAssetPath(path) {
    const s = trim(path);
    if (!s || s.length > 512) return '';
    if (!/^\/assets\/[A-Za-z0-9._\-\/]*$/.test(s)) return '';
    if (s.indexOf('..') >= 0) return '';
    return s;
  }

  /** 绝对/相对截图地址 → `/assets/…` 路径：相对→原样归一；绝对→origin 必须等于 base 的 origin
   *  `//evil.com/assets/x` 走相对分支，被 `/assets/` 前缀校验拦下；任何异常都返回 ''
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 只接受与后端同源的绝对地址，外域整条丢弃
   */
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

  /** 相对路径 → `base + /assets/…`；base 或路径非法 → ''（调用方据此整条丢弃） */
  function absoluteAssetUrl(base, path) {
    const b = normalizeBase(base);
    if (!b) return '';
    const p = assetPathOf(path, base);
    return p ? b + p : '';
  }

  /** 截图归一：只收对象 + 有限 t（≥0）+ 合法 /assets 地址；非法整条丢弃并计数；按 t 升序；上限 500
   *  std: STD-032 | OWASP ASVS 4.0.3 V5 | 禁止 `Number(x) || 默认`：t=0 合法，用 Number.isFinite 判定
   */
  function normalizeScreenshots(list, base) {
    const out = [];
    let dropped = 0;
    try {
      const arr = Array.isArray(list) ? list : [];
      for (const raw of arr) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { dropped++; continue; }
        const tv = raw.t;
        const t = typeof tv === 'number'
          ? tv
          : (typeof tv === 'string' && tv.trim() ? Number(tv) : NaN);
        if (!Number.isFinite(t) || t < 0) { dropped++; continue; }
        const path = assetPathOf(raw.url, base);
        const url = path ? absoluteAssetUrl(base, path) : '';
        if (!url) { dropped++; continue; }
        if (out.length >= OCR_MAX_SHOTS) { dropped++; continue; }
        out.push({ t, url });
      }
    } catch (_) { /* 纯函数不抛：脏输入按 0 条处理 */ }
    out.sort((a, b) => a.t - b.t);
    return { screenshots: out, dropped };
  }

  /**
   * 组装 Obsidian 风格笔记（AC7）。
   * frontmatter 必含 title/author/url/aweme_id/fetched/source；正文含 文案/话题/数据 三节，评论有才写。
   */
  function buildNote(info, comments, opts) {
    const o = opts || {};
    const i = info || {};
    const cs = Array.isArray(comments) ? comments : [];
    const id = trim(i.awemeId);
    const tags = Array.isArray(i.tags) ? i.tags : [];
    // 文案可能多行，标题取"消掉独立 --- 行后压成单行"的版本（否则会多出一条假 frontmatter 分隔线）
    // stripToggle 是双保险：DOM 兜底/SSR 已清洗过，这里防外部直接构造 info 时漏网
    // AC4：frontmatter title 与 `# 标题` 用「去话题短标题」（≤60，超出加 …）；`## 文案` 仍保留全文。
    // std: STD-012 | 项目既有约定（Obsidian 笔记）| 标题去话题、正文全文、tags 单独保留
    const title = noteTitle(i) || (id ? `抖音 ${id}` : '抖音作品');
    // std: STD-012 | Obsidian 笔记约定（项目事实标准）| url 只写规范作品页；弹层/主页/share 链接挪到可选 source_url
    const rawUrl = trim(o.url);
    const canonical = id ? `https://www.douyin.com/video/${id}` : '';
    let url = rawUrl || canonical || 'https://www.douyin.com/';
    let sourceUrl = '';
    if (canonical && rawUrl && rawUrl !== canonical) { url = canonical; sourceUrl = rawUrl; }
    const fetched = trim(o.fetchedAt) || cstDate(new Date());
    const source = trim(o.source) || 'douyin-page';
    const isImage = i.type === 'image';
    const stats = i.stats || {};
    // 「平台是 0」与「没取到」必须分开写：未知数据不许冒充真实数据（F-V3）
    const statsUnknown = i.statsKnown === false;
    // verify F1：部分解析（DOM 只拿到点赞/评论/收藏/分享）时**逐项**判定；
    // 没有 statsFound 的旧调用方回退到「整体 statsKnown」的旧语义（向后兼容）。
    // std: STD-004 | RFC 2119/8174 | 未知统计 MUST NOT 写 0；逐项三态（有值 / 0 / 未取到）
    const statsFound = i.statsFound && typeof i.statsFound === 'object' ? i.statsFound : null;
    const statKnown = (k) => (statsFound ? statsFound[k] !== false : !statsUnknown);
    const images = Array.isArray(i.images) ? i.images : [];
    // 封面只写白名单 URL（页面层/纯函数层已过滤）；没有就是空串，绝不回退到 images[0]（A4）
    const cover = trim(i.cover);

    const lines = [];
    lines.push('---');
    lines.push(`title: ${yamlQuote(title)}`);
    lines.push(`author: ${yamlQuote(i.author || '')}`);
    lines.push(`url: ${yamlQuote(url)}`);
    // std: STD-021 | YAML 1.2（仅双引号标量子集）| source_url 只在 url 被规范化时出现，双引号转义
    if (sourceUrl) lines.push(`source_url: ${yamlQuote(sourceUrl)}`);
    lines.push(`aweme_id: ${yamlQuote(id)}`);
    lines.push(`fetched: ${yamlQuote(fetched)}`);
    lines.push(`source: ${yamlQuote(source)}`);
    lines.push(`type: ${yamlQuote(isImage ? 'image' : 'video')}`);
    // AC3.1：cover / image_count 紧跟 type: 之后（恒写，含 0 与空串；下游不必判断键是否存在）
    // std: STD-021 | YAML 1.2（仅双引号标量子集）| cover 走 yamlQuote 转义；image_count 只写无引号十进制整数
    lines.push(`cover: ${yamlQuote(cover)}`);
    lines.push(`image_count: ${images.length}`);
    // 逐字稿只在判定为「需要请求」时出现；强制关（未请求）时输出与既有版本逐字节一致
    // std: STD-021 | YAML 1.2（frontmatter 双引号标量子集）| transcript 用布尔字面量；transcript_language 失败写 ""（不写 null / 不省略）
    const trOpt = o.transcript;
    // 未配置（auto + 没 token）：成对写 transcript: false + transcript_language: ""（不变量 I5），提醒文案只进正文
    // std: STD-086 | 项目既有约定（HANDOFF §3.1）| 未配置不写长错误文案，只用 TRANSCRIPT_UNCONFIGURED_NOTE
    const trUnconfigured = !!(trOpt && trOpt.unconfigured === true);
    const trWanted = !!(trOpt && trOpt.requested === true);
    const trOk = !!(trWanted && trOpt.ok === true);
    // 0 段按失败处理（AC5）：ok:true 但没有任何分段时，frontmatter 不得写 true，
    // 否则会与正文「逐字稿未取到」自相矛盾（verify F2）
    const trSegsAll = trOk ? normalizeSegments(trOpt.segments) : [];
    // 单段画面水印 = 无有效语音：frontmatter `transcript:` / 正文段列表 / 段数三处同口径，
    // 否则会出现「自称有逐字稿却 0 段」的自相矛盾笔记，后续 plan/reuse 还会把它判成完整。
    // std: STD-004 | RFC 2119/8174 | 疑似水印必须显式表达，MUST NOT 冒充有效逐字稿
    // std: STD-194 | 项目既有约定（单段 + 长度 + 窄样式表）| 判据复用 watermarkOnly，不在此另写一份
    const trWatermark = trOk && watermarkOnly(trSegsAll);
    const trSegs = trWatermark ? [] : trSegsAll;
    const trDone = trWanted && trOk && trSegs.length > 0;
    if (trWanted) {
      lines.push(`transcript: ${trDone ? 'true' : 'false'}`);
      lines.push(`transcript_language: ${yamlQuote(trDone ? trim(trOpt.language) : '')}`);
      // 完成度写进**文件本身**（不只写在工具返回值里）：模型嘴上说错时文件仍是真话。
      // 口径 = 本次真正拿到的逐字稿段数；宿主显式传 opts.transcriptSegments 时以宿主为准（douyin_note 传 tr.segments.length）。
      // 只在「这次请求过逐字稿」时出现 → transcript_language 之后紧邻，未请求时输出与旧版逐字节一致。
      // std: STD-004 | RFC 2119/8174 | 没有逐字稿写 0，MUST NOT 省略该键（下游不必判断键是否存在）
      const trSegCount = typeof o.transcriptSegments === 'number' && Number.isFinite(o.transcriptSegments)
        ? Math.max(0, Math.floor(o.transcriptSegments))
        : trSegs.length;
      lines.push(`transcript_segments: ${trSegCount}`);
    }
    // 画面 OCR（AC3）：只在这次真的请求过（requested=true）时出现；不传 ocr 时输出与旧版逐字节一致
    // 截图归一在纯函数层做唯一一份（白名单 / 丢弃计数），宿主不再二次判定
    // std: STD-021 | YAML 1.2（frontmatter 双引号标量子集）| ocr 用布尔字面量；screenshot_count 只写无引号十进制整数
    // std: STD-005 | OWASP ASVS 4.0.3 V5 | 截图地址只接受后端 /assets/，非法项在渲染前已丢弃
    const ocrOpt = o.ocr;
    const ocrWanted = !!(ocrOpt && ocrOpt.requested === true);
    // 未配置（auto + 没 token）：成对写 ocr: false + screenshot_count: 0，正文只写 OCR_UNCONFIGURED_NOTE
    // std: STD-004 | RFC 2119/8174 | 未配置 MUST NOT 写成「未取到」/「没有内容」
    const ocrUnconfigured = !!(ocrOpt && ocrOpt.unconfigured === true);
    const ocrOk = !!(ocrWanted && ocrOpt.ok === true);
    const ocrSegs = ocrOk ? normalizeSegments(ocrOpt.segments) : [];
    const ocrShotRes = ocrOk ? normalizeScreenshots(ocrOpt.screenshots, ocrOpt.base) : { screenshots: [], dropped: 0 };
    const ocrShots = ocrShotRes.screenshots;
    const ocrDone = ocrOk && ocrSegs.length > 0;
    if (ocrWanted) {
      lines.push(`ocr: ${ocrDone ? 'true' : 'false'}`);
      lines.push(`screenshot_count: ${ocrShots.length}`);
    }
    if (i.authorId) lines.push(`author_id: ${yamlQuote(i.authorId)}`);
    if (i.createTime) lines.push(`create_time: ${yamlQuote(i.createTime)}`);
    if (i.musicTitle) lines.push(`music: ${yamlQuote(i.musicTitle)}`);
    if (tags.length) lines.push(`tags: ${yamlQuote(tags.map((t) => '#' + t).join(' '))}`);
    if (statsUnknown) {
      // 没取到就不写 0：0 是"平台确实 0 赞"，会误导下游与模型
      lines.push('stats_known: false');
    } else {
      // 只写**确有值**的项；缺失项整体省略（正文里逐项标「未取到」），避免 0 冒充
      // std: STD-004 | RFC 2119/8174 | 缺失项 MUST NOT 用 0 填充
      if (statKnown('play')) lines.push(`play_count: ${toCount(stats.play)}`);
      if (statKnown('digg')) lines.push(`like_count: ${toCount(stats.digg)}`);
      if (statKnown('comment')) lines.push(`comment_count: ${toCount(stats.comment)}`);
      if (statKnown('collect')) lines.push(`collect_count: ${toCount(stats.collect)}`);
      if (statKnown('share')) lines.push(`share_count: ${toCount(stats.share)}`);
    }
    if (cs.length) lines.push(`comments_collected: ${cs.length}`);
    if (o.commentSource) lines.push(`comment_source: ${yamlQuote(o.commentSource)}`);
    lines.push('---');
    lines.push('');
    lines.push(`# ${title}`);
    lines.push('');
    const meta = [
      // 作者没取到就明说「未取到」，不写「(未知)」：后者读起来像平台有个叫未知的作者
      `作者：${singleLine(sanitizeBody(i.author)) || '未取到'}`,
      `类型：${isImage ? '图文' : '视频'}`,
      i.createTime ? `发布：${i.createTime}` : '',
    ].filter(Boolean).join(' · ');
    if (meta) lines.push(`> ${meta}`);
    lines.push('');
    lines.push('## 文案');
    lines.push('');
    lines.push(sanitizeBody(i.title) || '（无文案）');
    lines.push('');
    lines.push('## 话题');
    lines.push('');
    if (tags.length) for (const t of tags) lines.push(`- #${t}`);
    else lines.push('（无话题）');
    lines.push('');
    // AC3.2/3.3：`## 图片` 在话题之后、数据之前；三分支互斥（图集 → 仅封面 → 都没有）
    // 只写 URL，不下载、不上传、不做 OCR（PIPL 最小必要）；外域 URL 已在收集阶段丢弃
    // std: STD-011 | CommonMark 0.30 + GFM | 合法 inline image：![图片 N](url) / ![封面](url)；URL 内括号转义
    // std: STD-004 | RFC 2119/8174 | 取不到图片写「（页面未提供图片）」，MUST NOT 编造图片地址
    lines.push('## 图片');
    lines.push('');
    // 空白与尖括号会让 `![图片](url)` 不再是合法 inline image（空格会截断 destination），
    // 统一百分号编码；`%` 已是合法 URL 字符，不动，避免二次编码
    // std: STD-011 | CommonMark 0.30 + GFM | inline image 的 destination 不得含未转义空白/尖括号
    const imgUrl = (u) => singleLine(u).replace(/[ ()\t<>]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
    // 可选内嵌（AC3/AC4）：三张表都是 url → 文本/URI 的映射；缺省（undefined）时输出与旧版逐字节一致
    // std: STD-009 | SemVer 2.0.0 | opts.embed 可选，缺省走旧渲染路径
    const emb = o.embed && typeof o.embed === 'object' ? o.embed : null;
    const embData = emb && emb.data && typeof emb.data === 'object' ? emb.data : null;
    const embSkip = emb && emb.skip && typeof emb.skip === 'object' ? emb.skip : null;
    const embFail = emb && emb.fail && typeof emb.fail === 'object' ? emb.fail : null;
    const lookup = (map, u) => (map && Object.prototype.hasOwnProperty.call(map, u) ? map[u] : '');
    // 渲染矩阵：超限 → 只写注记（不写 image 行）；成功 → data URI 放 <...>（CommonMark inline image destination）；
    // 失败 → 保留 URL 行 + 下一行注记；未命中 → 与旧版完全相同。
    // std: STD-011 | CommonMark 0.30 + GFM | data URI 无空白/尖括号，用 <...> 包裹更稳；注记是独立段落
    const pushImage = (label, u) => {
      if (lookup(embSkip, u)) { lines.push(embedAnnotation('oversize', u)); return; }
      const uri = lookup(embData, u);
      if (uri) { lines.push(`![${label}](<${uri}>)`); return; }
      lines.push(`![${label}](${imgUrl(u)})`);
      const why = lookup(embFail, u);
      if (why) lines.push(embedAnnotation('fail', u, why));
    };
    if (images.length) images.forEach((u, n) => pushImage(`图片 ${n + 1}`, u));
    else if (cover) pushImage('封面', cover);
    else lines.push('（页面未提供图片）');
    lines.push('');
    lines.push('## 数据');
    lines.push('');
    if (statsUnknown) {
      lines.push('播放：未取到 · 点赞：未取到 · 评论：未取到 · 收藏：未取到 · 分享：未取到');
      lines.push('');
      lines.push('（页面没有提供互动数据：这里是「未取到」，不是 0。）');
    } else {
      // 逐项三态：解析到的写数值，没解析到的写「未取到」（不得用 0 冒充）
      // std: STD-004 | RFC 2119/8174 | 部分解析时缺失项 MUST 标「未取到」
      const item = (k) => (statKnown(k) ? formatCount(stats[k]) : '未取到');
      lines.push(
        `播放：${item('play')} · 点赞：${item('digg')} · ` +
        `评论：${item('comment')} · 收藏：${item('collect')} · 分享：${item('share')}`
      );
      if (['play', 'digg', 'comment', 'collect', 'share'].some((k) => !statKnown(k))) {
        lines.push('');
        lines.push('（页面只提供了部分互动数据：标「未取到」的项不是 0。）');
      }
    }
    lines.push('');
    if (cs.length) {
      lines.push('## 评论');
      lines.push('');
      for (const c of cs) {
        const who = singleLine(c.author) || '匿名';
        // 时间并入赞数括号：无 timeText 时输出与旧版逐字符一致（既有断言依赖「（赞 3）」）
        const like = c.likes ? `赞 ${formatCount(c.likes)}` : '';
        const when = singleLine(c.timeText);
        const parts = [like, when].filter(Boolean);
        // 回复条在括号里追加「· 回复」：非回复条逐字符不变（[4-cmt] 依赖这一点）
        // std: STD-011 | CommonMark 0.30 + GFM | 列表项 `- **作者**（meta）：正文`，回复只多加一个词，不破坏列表
        if (c.isReply) parts.push('回复');
        const meta = parts.length ? `（${parts.join(' · ')}）` : '';
        // std: STD-005 | OWASP ASVS 4.0.3 V5 | 评论正文是页面不可信文本：压单行后再写
        lines.push(`- **${who}**${meta}：${singleLine(c.text)}`);
      }
      lines.push('');
    }
    if (trWanted) {
      // std: STD-011 | CommonMark 0.30 + GFM | 普通二级标题 + 纯文本行；文本过 sanitizeBody 防独立 --- 破坏结构
      lines.push('## 逐字稿');
      lines.push('');
      if (trDone) {
        for (const line of transcriptLines(trSegs)) lines.push(line);
      } else if (trWatermark) {
        // 命中水印：显式写「疑似」，且不写 `[mm:ss]` 行 —— 否则完成度会数进 1 段，把水印笔记判成完整
        // std: STD-004 | RFC 2119/8174 | 疑似水印必须显式表达，MUST NOT 静默丢弃，也不得冒充分段
        lines.push(TRANSCRIPT_WATERMARK_NOTE);
      } else if (trUnconfigured) {
        // auto 但没配 token：只写一行提醒（不是「逐字稿未取到」，那是失败分支）
        lines.push(TRANSCRIPT_UNCONFIGURED_NOTE);
      } else {
        // 0 段 ≠ 没有语音：原因里必须说清，不许把失败写成「视频没有语音」
        const why = singleLine(trOpt.reason)
          || (trOk ? errorText('transcript-empty') : errorText('transcript-failed'));
        lines.push(`逐字稿未取到：${sanitizeBody(why)}`);
      }
      lines.push('');
    }
    // 画面文字 / 截图（AC3）：只在 requested 时出现，位置固定在 `## 逐字稿` 之后
    // 截图是后端公开只读地址：只写 URL，不下载、不转存；最多列 20 张，超出只给数量
    // std: STD-011 | CommonMark 0.30 + GFM | 二级标题 + 纯文本行 / inline image；文本过 sanitizeBody 防独立 --- 破坏结构
    // std: STD-004 | RFC 2119/8174 | 失败写「画面文字未取到：<原因>」，MUST NOT 说成「视频没有内容」
    if (ocrWanted) {
      lines.push('## 画面文字');
      lines.push('');
      if (ocrDone) {
        for (const line of transcriptLines(ocrSegs)) lines.push(sanitizeBody(line));
      } else if (ocrUnconfigured) {
        // auto 但没配 token：只写一行提醒（不是「画面文字未取到」，那是失败分支）
        lines.push(OCR_UNCONFIGURED_NOTE);
      } else {
        const why = singleLine(ocrOpt.reason)
          || (ocrOk ? errorText('ocr-empty') : errorText('ocr-failed'));
        lines.push(`画面文字未取到：${sanitizeBody(why)}`);
      }
      lines.push('');
      lines.push('## 截图');
      lines.push('');
      if (ocrShots.length) {
        const shown = ocrShots.slice(0, OCR_NOTE_SCREENSHOTS);
        for (const s of shown) lines.push(`![t=${formatTimestamp(s.t)}](${imgUrl(s.url)})`);
        if (ocrShots.length > OCR_NOTE_SCREENSHOTS) {
          lines.push(`另有 ${ocrShots.length - OCR_NOTE_SCREENSHOTS} 张未列出`);
        }
      } else {
        lines.push('（没有截图）');
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  /** 失败语义文案：每种失败都能归因到具体原因（HANDOFF §8：不许"拿不到"这种废话） */
  function errorText(code, detail) {
    const c = trim(code).toLowerCase();
    const d = trim(detail);
    const tail = d ? `（${d.slice(0, 200)}）` : '';
    switch (c) {
      case 'login':
        return '需要登录：这个抖音页面要求登录后才能看到作品数据。请先在这个浏览器里登录抖音，再把链接发我。';
      case 'risk':
        return '被风控拦截：抖音返回了验证码 / 安全验证 / 空数据（429）。稍等一会儿再试，不要连续刷。';
      case 'structure':
        return '页面结构变更：没在页面里找到作品数据（抖音可能改了字段）。可以带 mode:"debug" 再跑一次看探测摘要。' + tail;
      case 'short-link':
        return '短链解析失败：这个 v.douyin.com 短链没解析出作品 id。请先在浏览器里打开它一次（让浏览器跳转），再把地址发我。';
      case 'not-douyin':
        return '这不是抖音链接。本工具只处理 douyin.com / v.douyin.com / iesdouyin.com 下的单个作品。' + tail;
      case 'not-video':
        return '这是抖音链接，但不是单个作品：地址指向主页 / 用户页 / 搜索页 / 直播等，读不到作品数据。请打开具体视频后复制地址。' + tail;
      case 'mismatch':
        return '页面内容与请求的作品不一致：读到的页面是另一个作品（复用了你正开着的标签页，或页面数据还没刷新）。已换新标签页重读仍对不上，请把要导出的那个作品页单独打开一次再试。' + tail;
      case 'unverified':
        // std: STD-004 | RFC 2119/8174 | 取不到可验证身份时不得交付：宁可不产出文件，也不交付另一个作品
        return '无法确认页面显示的是请求的那个作品，请把这个作品单独打开（不要从主页/弹层里读），确认地址是 /video/<作品id> 后再试。' + tail;
      case 'no-tab':
        return '当前没有抖音标签页，也没有给链接。请贴一个抖音链接（或先在浏览器里打开那个作品）。';
      case 'comments':
        return '评论没取到（评论区可能未加载 / 已到底 / 有限次滚动内没有新增）。按 0 条处理，不编造评论内容。';
      case 'list':
        // std: STD-004 | RFC 2119/8174 | 单作品页不得批量：给的是 /video|note/<id> 时必须明确拒绝，不去猜列表
        return '这是作品页，不是列表页：请打开收藏夹 / 合集 / 主页的作品列表页再批量处理。' + tail;
      case 'empty':
        return '没拿到作品数据：页面返回的是空的。可能未登录、被风控，或作品已删除。';
      /* ── 逐字稿（后端转写）────────────────────────────────────────────────
       * 每条都必须能归因到具体原因，且**不得**把失败说成「视频没有语音」。
       * token 只可能是「没配置 / 不对」，文案里不出现任何凭据值。
       * std: STD-084 | OWASP Top 10 2021 A02 | 错误文案只含状态码与截断 detail，不回显服务端原文
       * std: STD-005 | OWASP ASVS 4.0.3 V9 | 只允许 https / loopback http
       */
      case 'backend-unconfigured':
        return '未配置抖音助手后端：到侧栏 ⚙ 设置里填「抖音助手后端地址 + token」后再试（逐字稿需要它，文案笔记不需要）。';
      case 'backend-url':
        return '后端地址不合法：只允许 https:// 或 http://127.0.0.1 / http://localhost（不接受 http 公网地址）。' + tail;
      case 'transcript-auth':
        return '抖音助手后端认证失败（401）：token 不对或已失效。到侧栏 ⚙ 设置里更新 token 后再试（不自动重试）。';
      case 'transcript-rate':
        return '抖音助手后端限流（429）：请求太频繁，稍等一会儿再试（不做自动重试，避免加剧风控）。';
      case 'transcript-server':
        return '抖音助手后端出错（5xx）：服务端暂时不可用，请稍后再试；文案笔记不受影响。' + tail;
      case 'transcript-network':
        return '连不上抖音助手后端：检查网络，以及设置里的后端地址是否可达。' + tail;
      case 'transcript-timeout':
        return '转写超时：等待超过预算，任务可能仍在后端运行；可在「后台任务」里查看状态，稍后重试（不要重复提交同一任务）。';
      case 'transcript-failed':
        return '转写失败：后端报告任务失败。' + tail;
      case 'transcript-empty':
        return '后端返回 0 段：这不代表没有语音（可能是纯音乐 / 静音 / 模型没识别到），可以稍后重试。';
      case 'no-play-addr':
        // 2026-12-12 真机实测：抖音作品页已把播放交给 MSE 流式播放器，页面里没有可直接下发的视频地址；
        // 内嵌数据（SSR）里也不再带 play_addr。点播放不会改变这一点（旧文案「先点一下播放」已实测误导，删除）。
        // 可用的出口：① 页面内同源调 /aweme/v1/web/aweme/detail/ 取 play_addr（自动，已内置）
        //   ② 用户明确要逐字稿时 record:true 录页面声音再转写（实时 ≈ 视频时长）。
        return '没拿到播放地址：这个作品页的播放器走 MSE 流式播放，页面里没有可直接下发的视频地址，内嵌数据（SSR）里也没有 play_addr。'
          + '已尝试页面内同源调详情接口取地址，仍未取到。'
          + '用户明确要逐字稿时可以传 record:true：录这个页面正在播放的声音再转写（实时，约等于视频时长，需要这个页面能播放；'
          + '会自动开始播放并临时解除静音，结束后复原）。' + tail;
      /* ── 画面 OCR（抽帧识别画面文字 + 关键截图）──────────────────────────────
       * 与逐字稿分开归因：OCR 失败不得说成「没有字幕 / 没有语音 / 视频没有内容」。
       * token 只可能是「没配置 / 不对」，文案里不出现任何凭据值。
       * std: STD-084 | OWASP Top 10 2021 A02 | 文案只含状态码与截断 detail，不回显服务端原文
       */
      case 'ocr-unavailable':
        return '后端未提供画面 OCR（可能未部署）：部署完成前会返回 404；文案笔记不受影响。';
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
        return '已取消：本次转写被停止，后续请求没有再发出。';
      default:
        return '抖音数据读取失败（未知原因）。请重试，或先把链接在浏览器里打开一次再试。' + tail;
    }
  }

  /* ── 合集 / 收藏夹批量（纯函数层）─────────────────────────────────────────────
   * 为什么这一层只放纯计算：列表 URL 规范化、进度 key、id 归一、续跑过滤、熔断判定、合集组装
   * 全都能离线单测；页面枚举在 lib/page-fns.js，串行编排在 lib/host-chrome.js。
   * std: STD-013 | 项目既有约定（HANDOFF §4 + 代码风格）| 纯计算进 lib/douyin.js，零宿主依赖、可单测
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面 href / 进度对象都是不可信输入：只抽 19–20 位数字 id，垃圾一律丢弃
   * std: STD-007 | PIPL 2021 最小必要 | 进度 key 用 djb2 哈希派生，不把用户 URL 明文写进 storage 键
   */

  /** 列表 URL 里与「列表身份」无关的参数：弹层打开的那条作品、来源标记、风控 token 等 */
  const LIST_DROP = [
    'modal_id', 'aweme_id', 'item_id', 'from_tab_name', 'previous_page',
    'enter_from', 'ms_token', 'share_token', 'sender_device', 'is_from_webapp',
  ];

  /**
   * 列表来源 URL 规范化（进度 key 的真源）。
   * 规则（spec §4.2）：丢弃 modal_id / utm_* 等易变参数 → 其余按参数名升序 → 去 hash、去尾斜杠 → 不带协议。
   * 为什么不用 awemeId 判身份：收藏夹/合集常带 `modal_id=<某条>`，那只是「当前打开的那条」，不是列表。
   */
  function normListUrl(url) {
    const s = trim(url);
    if (!s || !isDouyinUrl(s)) return '';
    let u;
    try { u = new URL(s); } catch (_) { return ''; }
    const proto = String(u.protocol || '').toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return '';
    let path = String(u.pathname || '/');
    if (path.length > 1) path = path.replace(/\/+$/, '') || '/';
    const pairs = [];
    try {
      u.searchParams.forEach((v, k) => {
        const lk = String(k).toLowerCase();
        if (LIST_DROP.indexOf(lk) >= 0) return;
        if (lk.indexOf('utm_') === 0) return;
        pairs.push([String(k), String(v)]);
      });
    } catch (_) {}
    // 同名多值保持原相对顺序（Array#sort 在 V8 里稳定）
    pairs.sort((a, b) => {
      const x = a[0].toLowerCase();
      const y = b[0].toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
    const search = pairs.length
      ? '?' + pairs.map((p) => encodeURIComponent(p[0]) + '=' + encodeURIComponent(p[1])).join('&')
      : '';
    const host = String(u.hostname || '').toLowerCase();
    return host ? host + path + search : '';
  }

  /** djb2（h=5381，h=((h*33)^code)>>>0）→ 8 位小写 hex；确定性、零依赖、不暴露原 URL */
  function djb2hex(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(16).padStart(8, '0');
  }

  /** 进度 key：`douyin:collection:<8hex>`；非抖音 / 无效 URL → ''（调用方据此跳过进度） */
  function collectionKey(url) {
    const norm = normListUrl(url);
    return norm ? 'douyin:collection:' + djb2hex(norm) : '';
  }

  /**
   * 全量归一：任意数组（链接 / 协议相对链接 / 裸 id / 脏值）→ 19–20 位 id 列表。
   * 去重保序（首次出现），**不截断**。normalizeListIds 是它的「加 limit」版本。
   * std: STD-044 | 项目既有约定：分层 | 纯计算、零宿主依赖，可单测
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
      if (AWEME_RE.test(s)) id = s;
      else {
        const m = /(?:video)\/(\d{19,20})(?!\d)/.exec(s);
        if (m) id = m[1];
      }
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  /**
   * 任意数组（链接 / 协议相对链接 / 裸 id / 脏值）→ 19–20 位 id 列表：去重保序，limit 夹 1..50（缺省 20）。
   * 语义与历史版本逐字一致（组 [1] 的 10 条断言锁住）：0 / 负数夹到 1，这是**条数上限**，不是「不限」。
   */
  function normalizeListIds(items, limit) {
    const n = limit === undefined || limit === null || limit === '' ? 20 : Number(limit);
    const max = Math.max(1, Math.min(50, Number.isFinite(n) ? Math.floor(n) : 20));
    return normalizeListIdsAll(items).slice(0, max);
  }

  /** plain object（排除数组 / null / 函数）——storage 读到的结构只当数据，不信任 */
  function isPlainMap(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  /**
   * 用全局去重索引过滤 id：已见的不进 kept，返回跳过数。
   * seen 缺失 / 脏值 → 当作空索引；用 hasOwnProperty 比对（防原型链误判）。
   * std: STD-041 | 数据兼容：douyin:seen v1 | 缺失/脏值容错为空索引，不迁移、不报错
   */
  function filterSeen(ids, seen) {
    const arr = Array.isArray(ids) ? ids : [];
    if (!isPlainMap(seen)) return { kept: arr.slice(), skipped: 0 };
    const hit = (id) => Object.prototype.hasOwnProperty.call(seen, id)
      && isPlainMap(seen[id]); // 条目不是 object（脏值）→ 不认，当没看过（不报错、不迁移）
    const kept = [];
    let skipped = 0;
    for (const id of arr) {
      if (typeof id === 'string' && hit(id)) { skipped++; continue; }
      kept.push(id);
    }
    return { kept, skipped };
  }

  /**
   * 合并索引：prev 不动，返回新 map。adds: [{ id, title, fetchedAt, listKey }]
   * - 只接受 19–20 位字符串 id（页面不可信，别把任意串当 key）
   * - 已存在的 id 保留首次 listKey（溯源到第一次），只刷新 title / fetchedAt（有新值才刷）
   * std: STD-040 | RFC 3339 | fetchedAt 用 ISO-8601 UTC（new Date().toISOString()）
   * std: STD-043 | PIPL 最小必要 | 只存 awemeId / title / fetchedAt / listKey，不存登录态或用户标识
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
      if (!AWEME_RE.test(id)) continue;
      const title = singleLine(a.title).slice(0, 120);
      const at = trim(a.fetchedAt) || new Date().toISOString();
      const key = trim(a.listKey);
      const old = next[id];
      if (old) {
        next[id] = {
          title: title || old.title,
          fetchedAt: at || old.fetchedAt,
          listKey: old.listKey || key,
        };
      } else {
        next[id] = { title, fetchedAt: at, listKey: key };
      }
    }
    return next;
  }

  /**
   * 裁剪索引：按 fetchedAt 倒序保留最新 maxEntries 条（缺省 5000，<=0 → 空）。
   * fetchedAt 解析失败的排最后（最先被淘汰）；同时间按 key 字典序保证确定性。
   * std: STD-039 | Chrome storage MV3 | 条目上限 5000 控制配额（≈0.6MB / 10MB）
   */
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
      if (ta !== tb) return tb - ta; // 新 → 旧；-Infinity 自然排最后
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

  /** allIds 里未被 progress.done 覆盖的顺序子集；progress 垃圾（null / 非数组 done）按「没有已完成」容错 */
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

  /** 进度并集（幂等，只多不少，保持首次出现顺序）；at 由调用方传入 → 纯函数可复现 */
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
   * 熔断判定：风控 / 登录优先（第 2 条就停），其次连续 ≥3 条失败。
   * reason 面向用户，只能是中文（英文异常不外泄，对齐 mapDouyinError 的口径）。
   */
  function breakerState(consecutive, lastError) {
    const msg = trim(lastError);
    const n = Math.max(0, Math.floor(Number(consecutive) || 0));
    if (/被风控拦截|风控|验证码|安全验证|访问过于频繁|429/.test(msg)) {
      return {
        stop: true,
        kind: 'risk',
        reason: '被风控拦截：抖音返回了验证码 / 安全验证 / 空数据（429）。已停止后续条目，稍等一会儿再试，不要连续刷。',
      };
    }
    if (/需要登录|登录后查看|扫码登录|请先登录/.test(msg)) {
      return {
        stop: true,
        kind: 'login',
        reason: '需要登录：这个抖音页面要求登录后才能看到作品数据。已停止后续条目，请先在这个浏览器里登录抖音。',
      };
    }
    if (n >= 3) return { stop: true, kind: 'fails', reason: `连续 ${n} 条失败，已停止后续条目` };
    return { stop: false, kind: '', reason: '' };
  }

  /**
   * 合集 Markdown 组装（只出一份文件）。
   * 不复用 buildNote：它自带 frontmatter 与 `# 标题`，拼在一起会出现多对 ---。
   * std: STD-042 | CommonMark 0.30 + GFM | 单 frontmatter、目录表列数一致与目录行数 = 去重后条数、单元格 | 转义为 \|、换行压成空格
   * std: STD-028 | YAML 1.2（双引号标量子集）| 字符串字段 yamlQuote；count / skipped_duplicates 只写无引号十进制整数
   */
  function buildCollection(opts) {
    const o = opts || {};
    const incoming = Array.isArray(o.items) ? o.items : [];
    const failures = Array.isArray(o.failures) ? o.failures : [];
    const untried = Math.max(0, Math.floor(Number(o.untried) || 0));
    const skippedDuplicates = Math.max(0, Math.floor(Number(o.skippedDuplicates) || 0));
    // 组装时再按 awemeId 去重一次（防御性：枚举已按 id 去重，正常不会触发）：保首次出现，
    // 空 / 非法 id 的条目保留且不参与去重（宁可多存一条，不错删用户内容）。
    // std: STD-044 | 项目既有约定：分层 | 去重保序是纯函数职责，编排层不得再排序
    const items = [];
    const seenIds = new Set();
    for (const it of incoming) {
      const dupId = trim(it && it.info && it.info.awemeId);
      if (AWEME_RE.test(dupId)) {
        if (seenIds.has(dupId)) continue;
        seenIds.add(dupId);
      }
      items.push(it);
    }
    const fetched = trim(o.fetchedAt) || cstDate(new Date());
    const count = items.length;
    const missing = failures.length + untried;
    const title = `合集 - ${count}条 - ${fetched}`;
    const url = trim(o.url);
    const source = trim(o.source) || 'douyin-collection';

    const cell = (v) => singleLine(v).replace(/\|/g, '\\|');
    const titleOf = (info, id) => singleLine(info.title) || (id ? `抖音作品 ${id}` : '抖音作品');
    const statLine = (info) => {
      const st = (info && info.stats) || {};
      // 逐项三态：DOM 兜底只解析到 点赞/评论/收藏/分享（没有 play）时，缺失项必须写「未取到」，
      // 不能因为整体 statsKnown=true 就写「播放 0」冒充平台真实数据（verify F1，不变量 I3）。
      // std: STD-004 | RFC 2119/8174 | 未知统计 MUST NOT 写 0：合集与单作品同一口径
      // std: STD-013 | 项目既有约定（分层）| 逐项判定在纯函数层做唯一一份，宿主不再二次解释
      const sf = info && info.statsFound && typeof info.statsFound === 'object' ? info.statsFound : null;
      const known = (k) => (sf ? sf[k] !== false : !(info && info.statsKnown === false));
      const items = [['播放', 'play'], ['点赞', 'digg'], ['评论', 'comment'], ['收藏', 'collect'], ['分享', 'share']];
      // 一项都没取到 → 保持既有单值「未取到」（合集摘要与既有断言逐字兼容）
      if (!items.some((pair) => known(pair[1]))) return '未取到';
      return items
        .map((pair) => `${pair[0]} ${known(pair[1]) ? formatCount(st[pair[1]]) : '未取到'}`)
        .join(' · ');
    };
    const commentLine = (it) => {
      const cs = it && Array.isArray(it.comments) ? it.comments : [];
      if (cs.length) {
        const latest = singleLine(cs[0] && cs[0].text).slice(0, 60);
        return `${cs.length} 条（最新：${latest}）`;
      }
      return `0 条（${singleLine(it && it.commentsReason) || '未取到'}）`;
    };
    // 逐条 OCR 小节（合集 opt-in）：无 it.ocr 时一行不加（旧输出逐字节一致）
    // 契约：- 画面文字：N 段 / 未配置提醒 / 未取到：原因；- 截图：K 张；段≤20 行、截图≤3 条
    // std: STD-004 | RFC 2119/8174 | 未配置 / 失败 / 0 段 / 不适用 四态文案互不冒充
    // std: STD-011 | CommonMark 0.30 + GFM | 列表项 + 2 空格缩进子行；文本过 sanitizeBody
    // std: STD-005 | OWASP ASVS 4.0.3 V5 | 截图只接受 normalizeScreenshots 白名单结果
    const COLLECTION_OCR_LINES = 20;
    const COLLECTION_OCR_SHOTS = 3;
    const ocrBlock = (ocr) => {
      if (!ocr || ocr.requested !== true) return [];
      const out = [];
      const segs = normalizeSegments(ocr.segments);
      const ok = ocr.ok === true && segs.length > 0;
      if (ocr.unconfigured === true) {
        out.push(`- ${OCR_UNCONFIGURED_NOTE}`);
      } else if (ok) {
        out.push(`- 画面文字：${segs.length} 段`);
        const shown = segs.slice(0, COLLECTION_OCR_LINES);
        for (const s of shown) {
          out.push(`  - [${formatTimestamp(s.start)}] ${sanitizeBody(singleLine(s.text))}`);
        }
        if (segs.length > COLLECTION_OCR_LINES) {
          out.push(`  - （另有 ${segs.length - COLLECTION_OCR_LINES} 行未列出）`);
        }
      } else {
        const why = singleLine(ocr.reason)
          || (ocr.ok === true ? errorText('ocr-empty') : errorText('ocr-failed'));
        out.push(`- 画面文字未取到：${sanitizeBody(why)}`);
      }
      const shots = ocr.ok === true
        ? normalizeScreenshots(ocr.screenshots, ocr.base).screenshots
        : [];
      out.push(`- 截图：${shots.length} 张`);
      if (shots.length) {
        for (const s of shots.slice(0, COLLECTION_OCR_SHOTS)) {
          out.push(`  - [${formatTimestamp(s.t)}] ${s.url}`);
        }
        if (shots.length > COLLECTION_OCR_SHOTS) {
          out.push(`  - （另有 ${shots.length - COLLECTION_OCR_SHOTS} 张未列出）`);
        }
      }
      return out;
    };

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
    lines.push(`> 来源：${url} · 成功 ${count} 条 · 未完成 ${missing} 条` +
      (skippedDuplicates > 0 ? ` · 跳过重复 ${skippedDuplicates} 条` : ''));
    lines.push('');
    lines.push('## 目录');
    lines.push('');
    lines.push('| # | 标题 | 作品 id |');
    lines.push('|---|---|---|');
    items.forEach((it, i) => {
      const info = (it && it.info) || {};
      const id = trim(info.awemeId);
      lines.push(`| ${i + 1} | ${cell(titleOf(info, id))} | ${cell(id)} |`);
    });
    items.forEach((it) => {
      const info = (it && it.info) || {};
      const id = trim(info.awemeId);
      const tags = Array.isArray(info.tags) ? info.tags : [];
      lines.push('');
      lines.push(`## ${titleOf(info, id)}`);
      lines.push('');
      lines.push(`- 作者：${singleLine(info.author) || '未取到'}`);
      lines.push(`- 数据：${statLine(info)}`);
      lines.push(`- 文案：${singleLine(sanitizeBody(info.title)) || '（无文案）'}`);
      lines.push(`- 话题：${tags.length ? tags.map((t) => '#' + t).join(' ') : '（无话题）'}`);
      lines.push(`- 评论摘要：${commentLine(it)}`);
      for (const l of ocrBlock(it && it.ocr)) lines.push(l);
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

  /* ── 多个单作品链接 → 一份系列笔记（douyin_batch 纯函数层）─────────────────────
   * 输入是宿主抓回来的单条笔记全文（含它自己的 frontmatter）；这一层只做组装：
   * 去 frontmatter → 标题降一级 → 目录锚点 → 未完成小节。
   * std: STD-013 | 项目既有约定（HANDOFF §4 + 代码风格）| 纯计算进 lib/douyin.js，零宿主依赖、可单测
   * std: STD-042 | CommonMark 0.30 + GFM | 单 frontmatter；`## `→`### ` 等逐级降一级，不破坏层级
   * std: STD-028 | YAML 1.2（双引号标量子集）| title 走 yamlQuote；count / 布尔写无引号字面量
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | parts / meta 是不可信输入：类型不对按空处理，绝不 throw
   */

  /** 只剥离**文件开头**的一对 `---` 分隔线；找不到就原样返回（正文里的 --- 不碰） */
  function stripFrontmatter(text) {
    const s = String(text == null ? '' : text);
    if (s.slice(0, 4) !== '---\n') return s;
    const end = s.indexOf('\n---\n', 4);
    if (end < 0) return s;
    return s.slice(end + 5).replace(/^\n+/, '');
  }

  /** 标题降一级：`## x`→`### x`、`### x`→`#### x`、`#### x`→`##### x`；`#` 与 5 级以上不动 */
  function demoteHeadings(text) {
    return String(text == null ? '' : text)
      .split('\n')
      .map((line) => line.replace(/^(#{2,4})(?=\s)/, '#$1'))
      .join('\n');
  }

  /**
   * 目录锚点：小写 → 空白变 `-` → 去标点/符号（保留字母/数字/`-`）→ 连续 `-` 合一 → 去首尾 `-`。
   * 同一文档内重复时补 `-2` / `-3`；空标题回落 `note`。
   */
  function batchAnchor(text, used) {
    let s = String(text == null ? '' : text).toLowerCase().replace(/\s+/g, '-');
    s = s.replace(/[^\p{L}\p{N}-]+/gu, '');
    s = s.replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    if (!s) s = 'note';
    let anchor = s;
    let n = 2;
    while (used.has(anchor)) { anchor = s + '-' + n; n++; }
    used.add(anchor);
    return anchor;
  }

  /**
   * 系列笔记组装（R2）：固定顺序 frontmatter → 标题 → 目录 → 每条小节 → 未完成。
   * parts: [{ id, url, title, author, md }]；meta: { title?, generatedAt, failed, ocr, transcript, skipped }
   */
  function buildBatchNote(parts, meta) {
    const m = meta && typeof meta === 'object' ? meta : {};
    const raw = Array.isArray(parts) ? parts : [];
    // 元素缺字段 / md 非字符串 → 字段当空处理（count 仍按 parts.length；不 throw）
    const list = raw.map((p) => {
      const o = p && typeof p === 'object' ? p : {};
      const id = trim(o.id);
      return {
        id,
        url: trim(o.url),
        title: singleLine(o.title) || (id ? `抖音 ${id}` : '抖音作品'),
        author: singleLine(o.author) || '未取到',
        md: typeof o.md === 'string' ? o.md : '',
      };
    });
    const count = list.length;
    const title = singleLine(m.title) || '抖音系列笔记';
    const generatedAt = singleLine(m.generatedAt) || new Date().toISOString();
    const ocr = m.ocr === true;
    const transcript = m.transcript === true;
    const skipped = Math.max(0, Math.floor(Number(m.skipped) || 0));
    const failed = (Array.isArray(m.failed) ? m.failed : []).filter((f) => f && typeof f === 'object');

    const lines = [];
    lines.push('---');
    lines.push(`title: ${yamlQuote(title)}`);
    lines.push('source: douyin-batch');
    lines.push(`count: ${count}`);
    lines.push(`generated_at: ${generatedAt}`);
    lines.push(`ocr: ${ocr ? 'true' : 'false'}`);
    lines.push(`transcript: ${transcript ? 'true' : 'false'}`);
    // 完成度写进文件本身（三个计数）：meta 未提供 → 三项都写 0（不 throw），插在 transcript 之后，其它行序不变
    // 口径：完整 = 视频条目里逐字稿段数 > 0（含复用旧笔记）；图文没有逐字稿概念，单独计数、不算「缺逐字稿」
    // 命名：批量用 image_item_count =「图文条目数」（图片条目的条数），单条笔记的 image_count =「图片张数」，
    //       同名不同义会误导下游 → 批量一律不叫 image_count（键名与单条笔记明确区分）
    // std: STD-004 | RFC 2119/8174 | 缺逐字稿 MUST NOT 说成「视频没有内容」；正文完成度行随同一口径
    const num = (v) => Math.max(0, Math.floor(Number(v) || 0));
    const completeCount = num(m.completeCount);
    const missingTranscriptCount = num(m.missingTranscriptCount);
    const imageItemCount = num(m.imageItemCount);
    lines.push(`complete_count: ${completeCount}`);
    lines.push(`missing_transcript_count: ${missingTranscriptCount}`);
    lines.push(`image_item_count: ${imageItemCount}`);
    lines.push('---');
    lines.push('');
    lines.push(`# ${title}`);
    lines.push('');
    lines.push(`> 完成度：完整 ${completeCount} / 缺逐字稿 ${missingTranscriptCount} / 图文 ${imageItemCount}（缺逐字稿 = 本机没取到，≠ 视频没有内容）`);
    lines.push('');
    lines.push('## 目录');
    lines.push('');
    const used = new Set();
    const anchors = list.map((p) => batchAnchor(p.title, used));
    list.forEach((p, i) => {
      lines.push(`${i + 1}. ${p.title}（#${anchors[i]}）`);
    });
    if (skipped > 0) {
      lines.push('');
      lines.push(`（跳过重复 / 已完成 ${skipped} 条）`);
    }
    list.forEach((p, i) => {
      lines.push('');
      lines.push(`## ${i + 1}. ${p.title}`);
      lines.push('');
      lines.push(`来源：${p.url || '（未取到）'}`);
      lines.push(`作者：${p.author}`);
      lines.push('');
      // 单条笔记自己的 frontmatter 在这里必须去掉，否则一份文件里会出现多对 ---
      lines.push(demoteHeadings(stripFrontmatter(p.md)));
    });
    if (failed.length) {
      lines.push('');
      lines.push('## 未完成');
      lines.push('');
      for (const f of failed) {
        const input = singleLine(f.input) || '（空输入）';
        const reason = singleLine(f.reason) || '未取到原因';
        lines.push(`- ${input}：${reason}`);
      }
    }
    return lines.join('\n');
  }

  /**
   * 批次断点 key：`douyin:batch:<8hex>`，哈希输入 = **排序后**的作品 id 直接拼接。
   * 不含用户 URL 明文；同一批链接（顺序不同）落到同一个 key。
   * std: STD-007 | PIPL 2021 最小必要 | storage 键只放哈希，不放链接明文
   */
  function batchKey(ids) {
    const arr = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string' && AWEME_RE.test(x)) : [];
    if (!arr.length) return '';
    return 'douyin:batch:' + djb2hex(arr.slice().sort().join(''));
  }

  /* ── 复用旧笔记（纯函数层）───────────────────────────────────────────────────
   * 为什么要它：同一批链接重跑时，本机可能已经有**完整**旧笔记（含逐字稿）。
   * 再整批重新取数 + 重新转写既慢又贵，用户要的是「有完整的就用旧的」。
   * 这一层只做纯文本判定（零 IO）：数逐字稿段数、判完整度、从合集里切出某一条小节。
   * 判定口径（与 A3 的「完成度」一致）：抖音/YouTube 视频笔记完整 = 逐字稿段数 > 0；
   * type=image（图文）没有逐字稿概念，直接算完整。
   * std: STD-013 | 项目既有约定（HANDOFF §4 + 代码风格）| 纯计算进 lib/douyin.js，零宿主依赖、可单测
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 入参非字符串按空处理，绝不 throw
   */

  /** 时间戳行：`[mm:ss]` / `[m:ss]`（逐字稿与画面文字的分段行都是这个形状） */
  const TS_LINE_RE = /^\[\d{1,2}:\d{2}\]/;

  /** 取 `## <name>` / `### <name>` 小节正文（到下一个 2–6 级标题为止）；找不到 → null
   *  同时认二、三级标题：合集里的单条笔记会被降一级（`## 逐字稿` → `### 逐字稿`）。 */
  function sectionBody(text, name) {
    const s = String(text == null ? '' : text);
    const want = String(name == null ? '' : name).trim();
    if (!s || !want) return null;
    const lines = s.split('\n');
    const head = new RegExp('^#{2,3}\\s+' + want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$');
    let start = -1;
    for (let i = 0; i < lines.length; i++) {
      if (head.test(lines[i].trim())) { start = i + 1; break; }
    }
    if (start < 0) return null;
    const out = [];
    for (let i = start; i < lines.length; i++) {
      if (/^#{2,6}\s/.test(lines[i])) break;
      out.push(lines[i]);
    }
    return out.join('\n');
  }

  /** 数 `[mm:ss]` 行（trim 后按行首匹配，不把正文中间的方括号当分段） */
  function countTsLines(text) {
    const s = String(text == null ? '' : text);
    if (!s) return 0;
    let n = 0;
    for (const raw of s.split('\n')) if (TS_LINE_RE.test(raw.trim())) n++;
    return n;
  }

  /** frontmatter 里某个标量键的值（只解析文件开头那一对 `---`）；没有/解析不出 → '' */
  function frontmatterValue(md, key) {
    const s = String(md == null ? '' : md);
    if (s.slice(0, 4) !== '---\n') return '';
    const end = s.indexOf('\n---\n', 4);
    if (end < 0) return '';
    const m = new RegExp('^' + key + ':\\s*(.*)$', 'm').exec(s.slice(4, end));
    if (!m) return '';
    return m[1].trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  }

  /** 恰好一个 `[mm:ss]` 行时返回该行文本；0 行或多行 → ''（用于判「单段水印」） */
  function singleTsText(text) {
    const s = String(text == null ? '' : text);
    let found = '';
    for (const raw of s.split('\n')) {
      const line = raw.trim();
      if (!TS_LINE_RE.test(line)) continue;
      if (found) return '';
      found = line.replace(/^\[\d{1,2}:\d{2}\]\s*/, '');
    }
    return found;
  }

  /**
   * 逐字稿段数：优先只数 `## 逐字稿`（含降级后的 `### 逐字稿`）小节里的 `[mm:ss]` 行；
   * 没有该小节时数全文同规则的行，**但跳过「画面文字」小节**——OCR 的分段行不是逐字稿，
   * 数进来会把「只有画面文字」的素材笔记误判成完整（不完整的旧笔记不得复用）。
   */
  function transcriptSegments(md) {
    const s = String(md == null ? '' : md);
    if (!s) return 0;
    const body = sectionBody(s, '逐字稿');
    if (body !== null) {
      const n = countTsLines(body);
      // 只有一行且正好是画面水印 → 不算逐字稿：旧版写下的水印笔记同样判「不完整」，不得被复用为完整稿
      // std: STD-194 | 项目既有约定（单段 + 长度 + 窄样式表）| 判据与 watermarkOnly 同口径，不另写一份
      if (n === 1) {
        const only = singleTsText(body);
        if (only && watermarkOnly([{ text: only }])) return 0;
      }
      return n;
    }
    let inOcr = false;
    let n = 0;
    for (const raw of s.split('\n')) {
      const line = raw.trim();
      if (/^#{2,3}\s/.test(line)) { inOcr = /^#{2,3}\s+画面文字\s*$/.test(line); continue; }
      if (inOcr) continue;
      if (TS_LINE_RE.test(line)) n++;
    }
    return n;
  }

  /**
   * 完整度判定（决定「这条旧笔记能不能直接复用」）：
   * `ok = 逐字稿段数 > 0`；`type === 'image'`（图文）没有逐字稿概念 → ok。
   * 失败原因：`no-transcript`（有画面文字、没逐字稿）/ `no-video-text`（两者都没有）/ `empty`（空文件）。
   */
  function noteCompleteness(md) {
    const s = String(md == null ? '' : md);
    const type = frontmatterValue(s, 'type');
    const segments = transcriptSegments(s);
    const ocrBody = sectionBody(s, '画面文字');
    const ocr = ocrBody === null ? 0 : countTsLines(ocrBody);
    if (type === 'image') return { ok: true, segments, ocr, type, reason: '' };
    if (segments > 0) return { ok: true, segments, ocr, type, reason: '' };
    if (!s.trim()) return { ok: false, segments: 0, ocr: 0, type, reason: 'empty' };
    if (ocr > 0) return { ok: false, segments: 0, ocr, type, reason: 'no-transcript' };
    return { ok: false, segments: 0, ocr: 0, type, reason: 'no-video-text' };
  }

  /**
   * 从一份合集 / 批量笔记里切出**某一条**的 `## ` 小节（含小节标题，到下一个 `## ` 或文末）。
   * 命中判据（只要一条）：小节里有 `来源：…` 行含该作品 id（`/video/<id>` 也算），
   * 或有 `aweme_id: "<id>"` 行。找不到 → ''（调用方据此判「没有旧笔记」）。
   */
  function sliceBatchSection(md, awemeId) {
    const s = String(md == null ? '' : md);
    const id = String(awemeId == null ? '' : awemeId).trim();
    if (!s || !id) return '';
    const lines = s.split('\n');
    const heads = [];
    for (let i = 0; i < lines.length; i++) if (/^## /.test(lines[i])) heads.push(i);
    if (!heads.length) return '';
    const idRe = new RegExp('^aweme_id:\\s*"?' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"?\\s*$');
    for (let h = 0; h < heads.length; h++) {
      const start = heads[h];
      const end = h + 1 < heads.length ? heads[h + 1] : lines.length;
      for (let i = start; i < end; i++) {
        const line = lines[i].trim();
        if (/^来源[:：]/.test(line) && line.indexOf(id) >= 0) return lines.slice(start, end).join('\n').replace(/\s+$/, '');
        if (idRe.test(line)) return lines.slice(start, end).join('\n').replace(/\s+$/, '');
      }
    }
    return '';
  }

  const API = {
    awemeId, shortCode, shareUrl, parseShare, isDouyinUrl,
    findAweme, normalizeInfo, normalizeComments,
    buildNote, fileName, slugify, yamlQuote, sanitizeBody, formatCount, errorText, stripToggle,
    // 抖音脏数据清洗（AC1/AC2/AC4/AC5）：计数字面量解析 / 短标题 / 评论前缀尾缀清洗
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    parseDomCount, shortTitle, cleanCommentText, parseCommentMeta, noteTitle,
    // 合集 / 收藏夹批量（spec §4.1）
    normListUrl, collectionKey, normalizeListIds, normalizeListIdsAll,
    filterSeen, mergeSeen, pruneSeen,
    pendingIds, mergeProgress, breakerState, buildCollection,
    // 多个单作品链接批量（douyin_batch）：系列笔记组装 + 批次断点 key
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    buildBatchNote, batchKey, stripFrontmatter, demoteHeadings, batchAnchor,
    // 复用旧笔记（B1）：逐字稿段数 / 完整度判定 / 合集分节切片
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    transcriptSegments, noteCompleteness, sliceBatchSection,
    // 逐字稿（spec AC3 / AC4 / AC5）
    // std: STD-046 | 项目分层约定 | 纯计算导出给宿主与单测共用，不在宿主另写一份
    isAllowedBackend, normalizeBase, isAllowedPlayAddr, formatTimestamp,
    // 播放直链白名单（唯一真源）：只追加导出键，页面注入层由宿主传参复用同一份
    PLAY_HOST_SUFFIXES,
    normalizeSegments, transcriptLines,
    // 逐字稿可自证质量（AC5/AC6）：水印判定 / 覆盖范围 / 覆盖文案 / 水印措辞单源
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    watermarkOnly, transcriptCoverage, coverageText, TRANSCRIPT_WATERMARK_NOTE,
    // 录音时长与完整性（长音频 + 缺尾判定）：常量 / 夹取 / 轮询预算 / 缺尾措辞
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    RECORD_DEFAULT_MAX_SECONDS, RECORD_HARD_MAX_SECONDS, RECORD_POLL_BUDGET_MAX_SECONDS,
    RECORD_COMPLETE_TOLERANCE_SECONDS, RECORD_SEGMENT_UPLOAD_MAX_SECONDS,
    clampRecordSeconds, recordPollBudget, coverageIncomplete, incompletenessText,
    // 三态判定 + 未配置提醒（spec AC1/AC2）
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    transcriptMode, TRANSCRIPT_UNCONFIGURED_NOTE,
    // 画面 OCR 三态 + 未配置提醒（spec AC1 / AC2）
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    ocrMode, OCR_UNCONFIGURED_NOTE,
    // 图片（AC2 白名单）
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    isAllowedImageUrl,
    // 图片内嵌（AC3/AC4）：MIME 白名单 / base64 / data URI / 注记文案
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    EMBED_MAX_BYTES, imageMime, base64Encode, toDataUri, embedAnnotation,
    // 画面 OCR（AC2/AC3/AC5）：截图路径白名单 / 归一 / 绝对地址 / 默认值常量
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    OCR_DEFAULT_MAX_FRAMES, OCR_DEFAULT_INTERVAL_SEC, OCR_NOTE_SCREENSHOTS, OCR_MAX_SHOTS,
    normalizeAssetPath, assetPathOf, absoluteAssetUrl, normalizeScreenshots,
  };
  g.DOUYIN = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : self);

/* lib/bilibili.js — B 站单个视频作品 → Markdown 笔记（纯函数层，无宿主依赖，classic script）
 *
 * 为什么单独一层：链接/BV 识别、SSR 数据归一、身份判定、播放源白名单、评论清洗、笔记组装、
 * 文件名安全化全是纯计算，跟 chrome.* 无关，所以能在 dev/test-bilibili.mjs 里逐条单测。
 * 网络那半截在 lib/page-fns.js（页面注入）与 lib/host-chrome.js（工具编排）。
 *
 * 与 lib/douyin.js 的关系：**不得引用** g.DOUYIN（douyin 可缺省加载），只共享同一套项目风格。
 * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面 SSR / playinfo / 评论 / 后端响应一律不可信：限字段、只 JSON.parse 不 eval、按主机名白名单
 * std: STD-006 | OWASP Top 10 2021 A02/A03/A08 | 凭据不进笔记；页面文本不拼 HTML；JSON 只解析不求值
 * std: STD-011 | CommonMark 0.30 + GFM | 笔记正文纯文本拼接，独立 --- 行由 sanitizeBody 消掉
 * std: STD-013 | 项目既有约定（HANDOFF §4 + 代码风格）| classic script + IIFE 挂 globalThis + 可选 module.exports，注释中文
 */
(function (g) {
  const BV_RE = /^BV[0-9A-Za-z]{10}$/;
  const BILIBILI_REFERER = 'https://www.bilibili.com/';
  const OCR_NOTE_SCREENSHOTS = 20; // 笔记里最多列 20 张截图，超出只给数量
  const OCR_DEFAULT_MAX_FRAMES = 40;
  const OCR_DEFAULT_INTERVAL_SEC = 1.0;
  const COMMENT_LIMIT_DEFAULT = 20;
  const MAX_TEXT = 4000;
  const MAX_TITLE = 4000;

  function str(v) { return v == null ? '' : String(v); }
  function trim(v) { return str(v).trim(); }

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

  function toInt(v, def) {
    if (v === undefined || v === null || v === '') return def;
    const n = Number(v);
    return Number.isFinite(n) ? Math.floor(n) : def;
  }

  function singleLine(v) {
    return str(v).replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function clipText(v, max) {
    const t = str(v).replace(/\r\n?/g, '\n').trim();
    return t.length > max ? t.slice(0, max) : t;
  }

  function hostOf(url) {
    try { return String(new URL(String(url)).hostname || '').toLowerCase(); } catch (_) { return ''; }
  }

  /** URL 只可能是 ASCII：抹掉紧贴链接的中文 / emoji（否则会把尾随文本带进 fetch / 笔记） */
  function cutAscii(u) {
    return str(u)
      .replace(/[^\x20-\x7e].*$/, '')
      .replace(/[，。,.;；:：!！?？)）\]】"'<>]+$/, '');
  }

  /** B 站站点白名单：bilibili.com 及其子域（仿冒域 bilibili.com.evil.example 不放行） */
  function isBilibiliUrl(url) {
    const h = hostOf(url);
    return !!h && /(^|\.)bilibili\.com$/i.test(h);
  }

  /** 短链域**严格等于** b23.tv（www.b23.tv / b23.tv.evil.example 都不认） */
  function isShortUrl(url) {
    return hostOf(url) === 'b23.tv';
  }

  /** 从任意输入里认出 BV 号：裸 BV 或 B 站视频页路径里的 BV；不猜 */
  function bvidOf(input) {
    const s = trim(input);
    if (!s) return null;
    if (BV_RE.test(s)) return s;
    const url = /^https?:\/\//i.test(s) ? cutAscii(s) : (/(?:^|\.)bilibili\.com\//i.test(s) ? 'https://' + cutAscii(s) : '');
    if (!url || !isBilibiliUrl(url)) return null;
    const m = /\/video\/(BV[0-9A-Za-z]{10})/.exec(url);
    if (m) return m[1];
    const loose = /(BV[0-9A-Za-z]{10})/.exec(url);
    return loose ? loose[1] : null;
  }

  /** b23.tv/<code> → code（纯离线识别，绝不联网） */
  function shortCode(input) {
    const s = trim(input);
    if (!s) return null;
    const url = /^https?:\/\//i.test(s) ? cutAscii(s) : ('https://' + cutAscii(s));
    if (!isShortUrl(url)) return null;
    let seg = '';
    try { seg = String(new URL(url).pathname || '').split('/').filter(Boolean)[0] || ''; } catch (_) { return null; }
    return /^[A-Za-z0-9]{4,32}$/.test(seg) ? seg : null;
  }

  /** 规范作品页地址：page>1 时追加 ?p=n */
  function videoUrl(bvid, page) {
    const id = trim(bvid);
    if (!id) return '';
    const p = toInt(page, 1);
    return BILIBILI_REFERER.replace(/\/+$/, '') + '/video/' + id + '/' + (p > 1 ? '?p=' + p : '');
  }

  /**
   * 输入分类：bare-bvid / video-url / short-url / none。
   * 解析纯离线、绝不联网；非法 scheme / 仿冒域一律拒绝；b23.tv 之外的短链域不认。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 域名白名单整体匹配，非法 scheme 拒绝，短链只认 b23.tv
   */
  function parseInput(input) {
    const out = { kind: 'none', bvid: null, page: 1, url: null, shortUrl: null, reason: '' };
    const raw = trim(input);
    if (!raw) { out.reason = 'no-bvid'; return out; }
    if (BV_RE.test(raw)) {
      out.kind = 'bare-bvid';
      out.bvid = raw;
      return out;
    }
    // 无协议头：只对 b23.tv / *.bilibili.com 补 https（别的域名一律当非 B 站）
    let url = '';
    if (/^https?:\/\//i.test(raw)) url = cutAscii(raw);
    else if (/^b23\.tv\//i.test(raw)) url = cutAscii('https://' + raw);
    else if (/(?:^|\.)bilibili\.com\//i.test(raw)) url = cutAscii('https://' + raw);
    if (!url) { out.reason = 'not-bilibili'; return out; }
    if (isShortUrl(url)) {
      out.kind = 'short-url';
      out.shortUrl = url;
      return out;
    }
    if (!isBilibiliUrl(url)) { out.reason = 'not-bilibili'; return out; }
    out.url = url;
    let u;
    try { u = new URL(url); } catch (_) { out.reason = 'not-bilibili'; return out; }
    const proto = String(u.protocol || '').toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') { out.reason = 'not-bilibili'; return out; }
    const m = /^\/video\/(BV[0-9A-Za-z]{10})/.exec(String(u.pathname || ''));
    if (!m) { out.reason = 'unsupported-kind'; return out; }
    out.kind = 'video-url';
    out.bvid = m[1];
    const pRaw = u.searchParams.get('p');
    if (pRaw !== null && pRaw !== '' && /^\d+(?:\.\d+)?$/.test(pRaw)) {
      const n = Math.floor(Number(pRaw));
      out.page = Number.isFinite(n) && n > 1 ? n : 1;
    }
    return out;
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

  /** 时间戳按**东八区**取日期（B 站是国内站，CST 00:00–07:59 发布的作品不能显示成前一天） */
  function cstDate(d) {
    const t = d.getTime();
    if (Number.isNaN(t)) return '';
    return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  /** 秒 → 'mm:ss'；≥1 小时 → 'h:mm:ss' */
  function formatTimestamp(sec) {
    const n = Number(sec);
    const total = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    const h = Math.floor(total / 3600);
    const mm = Math.floor((total % 3600) / 60);
    const ss = total % 60;
    const pad = (x) => String(x).padStart(2, '0');
    return h > 0 ? h + ':' + pad(mm) + ':' + pad(ss) : pad(mm) + ':' + pad(ss);
  }

  /** 播放时长：0 / 非法 → ''（调用方写「未取到」） */
  function formatDuration(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return '';
    return formatTimestamp(n);
  }

  /** 按 **Unicode 码点**截断，绝不劈开代理对（emoji 会散成孤立高/低代理进 YAML 与文件名） */
  function clipCodePoints(s, max) {
    const chars = Array.from(str(s));
    return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
  }

  /**
   * SSR 数据（注入层已裁剪）→ 扁平结构。
   * 规则：缺失给空值/0；`empty=true` 表示没有 videoData；任意脏输入不抛错。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面数据是不可信输入：只读已知键、类型夹取
   * std: STD-013 | 项目既有约定（分层）| 归一/统计三态/封面白名单都在纯函数层做唯一一份
   */
  function normalizeInfo(raw, opts) {
    const o = opts || {};
    const out = {
      bvid: '', aid: '', cid: '', title: '', desc: '', cover: '',
      owner: { mid: '', name: '' },
      stat: { view: 0, danmaku: 0, reply: 0, favorite: 0, coin: 0, share: 0, like: 0 },
      statsKnown: false,
      statsFound: { view: false, danmaku: false, reply: false, favorite: false, coin: false, share: false, like: false },
      duration: 0,
      pubdate: 0,
      pubDate: '',
      pages: [],
      page: 1,
      pageTitle: '',
      empty: true,
    };
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
      let src = raw.videoData;
      if (!src || typeof src !== 'object' || Array.isArray(src)) {
        // 兼容直接传 videoData 的调用方（注入层永远包一层，这里只是宽容）
        src = (raw.bvid || raw.title || raw.pages) ? raw : null;
      }
      if (!src) return out;
      out.empty = false;

      out.bvid = trim(pick(src, ['bvid', 'bv_id', 'bvid_str']));
      out.aid = trim(pick(src, ['aid', 'avid']));
      out.title = singleLine(clipText(pick(src, ['title']), MAX_TITLE));
      out.desc = clipText(pick(src, ['desc', 'description']), MAX_TEXT);

      const owner = src.owner && typeof src.owner === 'object' ? src.owner : {};
      out.owner = {
        mid: trim(pick(owner, ['mid', 'uid'])),
        name: singleLine(clipText(pick(owner, ['name', 'uname']), 200)),
      };

      // 封面只接受白名单 URL（https + hdslb.com），否则空串 —— 不编造地址
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 封面同一条主机名白名单
      out.cover = isAllowedCoverUrl(pick(src, ['pic', 'cover'])) ? trim(pick(src, ['pic', 'cover'])) : '';

      const rawPages = Array.isArray(src.pages) ? src.pages : [];
      const pages = [];
      for (const p of rawPages) {
        if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
        pages.push({
          cid: trim(pick(p, ['cid'])),
          page: toInt(pick(p, ['page']), pages.length + 1),
          part: singleLine(clipText(pick(p, ['part', 'title']), 200)),
        });
      }
      if (!pages.length) pages.push({ cid: trim(pick(src, ['cid'])), page: 1, part: '' });
      out.pages = pages;

      const want = toInt(o.page, 1);
      out.page = want >= 1 && want <= pages.length ? want : 1;
      out.cid = pages[out.page - 1] ? pages[out.page - 1].cid : '';
      out.pageTitle = pages[out.page - 1] ? pages[out.page - 1].part : '';

      out.duration = Math.max(0, toInt(pick(src, ['duration']), 0));
      const pd = Number(pick(src, ['pubdate', 'pub_time', 'ctime']));
      if (Number.isFinite(pd) && pd > 0) {
        out.pubdate = Math.floor(pd);
        const d = new Date(out.pubdate * 1000);
        if (!Number.isNaN(d.getTime())) out.pubDate = cstDate(d);
      }

      // 统计三态：逐项记「这一项页面到底给没给」；未知项不得写成 0（A13 同口径）
      // std: STD-004 | RFC 2119/8174 | 未知统计 MUST NOT 写 0；逐项三态（有值 / 0 / 未取到）
      const stat = src.stat && typeof src.stat === 'object' ? src.stat : {};
      const keys = ['view', 'danmaku', 'reply', 'favorite', 'coin', 'share', 'like'];
      for (const k of keys) {
        const found = hasKey(stat, [k]);
        out.statsFound[k] = found;
        out.stat[k] = found ? toCount(stat[k]) : 0;
      }
      out.statsKnown = keys.some((k) => out.statsFound[k]);
    } catch (_) { /* 纯函数不抛：脏输入按空数据返回 */ }
    return out;
  }

  /**
   * 身份判定：**只认页面自证**（pathname / canonical）；不得用请求 bvid 自证。
   * unverified → 不交付；mismatch → 不交付；no-such-page → 不交付。
   * std: STD-004 | RFC 2119/8174 | 取不到可验证身份时不得交付
   */
  function judgeIdentity(info, pageIdentity, bvid, page) {
    const pi = pageIdentity && typeof pageIdentity === 'object' ? pageIdentity : {};
    const pid = trim(pi.bvid);
    const source = pid ? trim(pi.source) : '';
    const want = trim(bvid);
    if (!pid) return { ok: false, kind: 'unverified', source: '', id: '' };
    if (pid !== want) return { ok: false, kind: 'mismatch', source, id: pid };
    const dataId = trim(info && info.bvid);
    if (dataId && dataId !== want) return { ok: false, kind: 'mismatch', source: 'data', id: dataId };
    const n = info && Array.isArray(info.pages) ? info.pages.length : 0;
    const p = toInt(page, 1);
    if (n > 0 && p > n) return { ok: false, kind: 'no-such-page', source, id: pid };
    return { ok: true, kind: '', source, id: pid };
  }

  /* ── URL 白名单 ─────────────────────────────────────────────────────────────
   * 全部按主机名**点分段后缀**整体匹配；禁止 indexOf 子串判断（否则 bilivideo.com.evil.example 放行）。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | URL 白名单，主机名整体匹配，非法 scheme 一律拒绝
   */
  const MEDIA_SUFFIXES = ['bilivideo.com', 'bilivideo.cn', 'szbdyd.com', 'hdslb.com', 'akamaized.net', 'bilibili.com'];

  function hasSuffix(host, suffix) {
    return host === suffix || host.slice(-(suffix.length + 1)) === '.' + suffix;
  }

  /** 播放直链白名单：https + 已知 CDN 后缀（含子域）；blob:/data:/外域一律 false */
  function isAllowedMediaUrl(url) {
    const s = trim(url);
    if (!s || !/^https:\/\//i.test(s)) return false;
    const h = hostOf(s);
    if (!h) return false;
    return MEDIA_SUFFIXES.some((suf) => hasSuffix(h, suf));
  }

  /** 封面白名单：https + hdslb.com（B 站图床） */
  function isAllowedCoverUrl(url) {
    const s = trim(url);
    if (!s || !/^https:\/\//i.test(s)) return false;
    const h = hostOf(s);
    return !!h && hasSuffix(h, 'hdslb.com');
  }

  /**
   * 播放源优先级：dash.audio[0] / dash.video[0] → 顺序扫描后续条目 → DOM <video> 兜底（仅视频）。
   * 绝不返回未过白名单的地址；有候选但全被拒 → blocked-domain。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 直链只接受白名单，绝不转发任意地址给后端（防 SSRF 跳板）
   * std: STD-004 | RFC 2119/8174 | 取不到就失败，不猜不拼
   */
  function pickPlayAddr(playinfo, domSrc) {
    const out = { ok: false, audio: '', video: '', audioSource: '', videoSource: '', reason: '', detail: '' };
    const blocked = [];
    try {
      let data = playinfo;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch (_) { data = null; }
      }
      const root = data && typeof data === 'object'
        ? (data.data && typeof data.data === 'object' ? data.data : data)
        : null;
      const dash = root && root.dash && typeof root.dash === 'object' ? root.dash : null;

      const record = (u) => {
        const s = trim(u);
        const h = hostOf(s);
        blocked.push(h || (/^blob:/i.test(s) ? 'blob:' : /^data:/i.test(s) ? 'data:' : s.slice(0, 20)));
      };
      // 每个 dash 条目收集**全部**候选（不再只取第一个非空）：
      //   baseUrl → base_url → url → backupUrl（字符串或数组）→ backup_url（字符串或数组）
      // 真实 dash 的 backupUrl 就是数组；非字符串 / 空串 / null 一律跳过，不抛。
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 全部候选（含备份）统一过白名单，防 SSRF 跳板
      const pushUrl = (arr, v) => {
        if (Array.isArray(v)) {
          for (const x of v) pushUrl(arr, x);
          return;
        }
        if (typeof v !== 'string') return;
        const s = trim(v);
        if (s) arr.push(s);
      };
      const urlsOf = (list) => {
        const res = [];
        if (!Array.isArray(list)) return res;
        for (const it of list) {
          if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
          pushUrl(res, it.baseUrl);
          pushUrl(res, it.base_url);
          pushUrl(res, it.url);
          pushUrl(res, it.backupUrl);
          pushUrl(res, it.backup_url);
        }
        return res;
      };
      const pickAllowed = (list) => {
        for (const u of urlsOf(list)) {
          if (isAllowedMediaUrl(u)) return trim(u);
          record(u);
        }
        return '';
      };

      if (dash) {
        out.audio = pickAllowed(dash.audio);
        if (out.audio) out.audioSource = 'dash';
        out.video = pickAllowed(dash.video);
        if (out.video) out.videoSource = 'dash';
      }
      // DOM 兜底只对视频流有效（<video> 的 src 是画面/音轨合流，不是单独的音频轨）
      const dom = trim(domSrc);
      if (!out.video && dom) {
        if (isAllowedMediaUrl(dom)) { out.video = dom; out.videoSource = 'dom'; }
        else record(dom);
      }
      out.ok = !!(out.audio || out.video);
      if (!out.ok) {
        if (blocked.length) {
          out.reason = 'blocked-domain';
          out.detail = blocked.slice(0, 3).join(' / ').slice(0, 200);
        } else {
          out.reason = 'no-play-addr';
        }
      }
    } catch (_) { /* 纯函数不抛：脏输入按无播放地址处理 */ }
    return out;
  }

  /* ── 评论清洗 ───────────────────────────────────────────────────────────────
   * 规则：压单行 → 剥「作者名 + 冒号/省略号」前缀 → 剥尾部 时间[·地区][赞数] UI 词 → 只留正文。
   * 「纯正文不误伤」是硬要求：没有时间（强信号）就不动尾部。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面文本不可信：压空白后按白名单式规则剥前缀尾缀
   * std: STD-007 | PIPL 2021 最小必要 | 清洗只减少写入内容（UI 文案），不扩大采集
   */
  const CMT_UI = '(?:点赞|回复|举报)';
  const CMT_TIME = '(?:\\d{1,2}(?:秒|分钟|小时|天|周|月|年)前|昨天|\\d{4}-\\d{1,2}-\\d{1,2})';
  const CMT_TAIL = new RegExp(
    '\\s*' + CMT_TIME
    + '(?:\\s*[·・]\\s*[^\\s·・\\d]{1,12})?'
    + '(?:\\s*\\d+(?:\\.\\d+)?\\s*[万wW]?)?'
    + '(?:\\s*' + CMT_UI + ')*\\s*$'
  );

  function cleanCommentText(raw, author) {
    try {
      let s = singleLine(raw);
      if (!s) return '';
      const a = singleLine(author);
      if (a) {
        const esc = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // 作者名 + 冒号/省略号才是页面拼接的前缀；同名开头的正常正文不动
        const withMark = new RegExp('^' + esc + '\\s*(?:[:：]|\\.{2,}|…+|。{2,})\\s*');
        if (withMark.test(s)) s = s.replace(withMark, '');
        else if (s === a) s = '';
      }
      if (CMT_TAIL.test(s)) s = s.replace(CMT_TAIL, '');
      s = s.trim();
      return s === a ? '' : s;
    } catch (_) { return ''; }
  }

  /**
   * 评论归一：只收字符串/对象；limit 缺省 20、夹 [1,50]（显式 0 夹到 1，不用 `||` 默认）；
   * 正文 ≤2000 字符；按 author+text 去重保序；likes 走 toCount。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面评论是不可信文本：类型夹取、长度夹取
   * std: STD-032 | OWASP ASVS 4.0.3 V5 | 禁止 `Number(x) || 默认` 吞掉显式 0
   */
  function normalizeComments(list, limit) {
    const out = [];
    let dropped = 0;
    try {
      const rawLimit = limit === undefined || limit === null || limit === ''
        ? COMMENT_LIMIT_DEFAULT
        : Number(limit);
      const max = Number.isFinite(rawLimit)
        ? Math.min(50, Math.max(1, Math.floor(rawLimit)))
        : COMMENT_LIMIT_DEFAULT;
      const arr = Array.isArray(list) ? list : [];
      const seen = new Set();
      for (const item of arr) {
        if (out.length >= max) break;
        let author = '';
        let text = '';
        let likes = 0;
        let timeText = '';
        if (typeof item === 'string') {
          text = cleanCommentText(item, '');
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const a = item.author;
          author = singleLine(a && typeof a === 'object' ? pick(a, ['name', 'nickname']) : a).slice(0, 80);
          const body = firstOf([pick(item, ['text', 'content', 'reply_content']), item.comment]);
          text = cleanCommentText(body, author);
          likes = toCount(firstOf([pick(item, ['likes', 'like', 'like_count']), 0]));
          timeText = singleLine(firstOf([pick(item, ['timeText', 'time_text', 'time']), ''])).slice(0, 40);
        } else {
          dropped++;
          continue;
        }
        text = clipText(text, 2000);
        if (!text) { dropped++; continue; }
        const key = author + '\u0000' + text;
        if (seen.has(key)) { dropped++; continue; }
        seen.add(key);
        out.push({ author: author.slice(0, 80), text, likes, timeText });
      }
    } catch (_) { /* 纯函数不抛：脏输入按 0 条处理 */ }
    return { comments: out, dropped };
  }

  /* ── 文本 / 文件 / YAML 小工具 ─────────────────────────────────────────────── */

  /** YAML 双引号字符串：转义反斜杠和引号、换行压空格
   *  std: STD-021 | YAML 1.2（仅双引号标量子集）| 只输出 "…" 标量：反斜杠/引号转义、换行压成空格
   */
  function yamlQuote(v) {
    return '"' + str(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ') + '"';
  }

  /** 文件名安全化：保留中日韩文字，去掉 Windows 非法字符，压掉连续空白，按码点截断 60
   *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 文件名截断以码点为单位，MUST NOT 切开代理对
   *  std: STD-013 | 项目既有约定（Obsidian 笔记）| 文件名由本函数生成，与标题同源
   */
  function slugify(text, max) {
    const s = str(text)
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '');
    const limit = (typeof max === 'number' && isFinite(max) && max > 0) ? Math.floor(max) : 60;
    const clipped = clipCodePoints(s, limit).trim();
    return clipped || 'bilibili';
  }

  /** 笔记文件名：`<标题> - <bvid>.md`（bvid 天然唯一，同名不同视频不覆盖） */
  function fileName(title, bvid) {
    return `${slugify(title)} - ${trim(bvid)}.md`;
  }

  /** 正文里独立成行的 --- 会破坏 frontmatter/分隔线语义，整行替换成 — */
  function sanitizeBody(text) {
    return str(text)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => (/^\s*-{3,}\s*$/.test(l) ? '—' : l))
      .join('\n')
      .trim();
  }

  /** 笔记标题：title（分 P 时追加 part）→ 消独立 --- 行 → 压单行 → 超 60 码点截断加 … */
  function noteTitle(info) {
    const i = info || {};
    let t = str(i.title);
    if (toInt(i.page, 1) > 1 && trim(i.pageTitle)) t = t + ' - ' + trim(i.pageTitle);
    t = singleLine(sanitizeBody(t));
    if (Array.from(t).length > 60) t = clipCodePoints(t, 59) + '…';
    if (!t) t = 'B 站 ' + trim(i.bvid);
    return t.trim();
  }

  /* ── 后端地址 / 截图路径白名单（与抖音同一套规则，独立导出）────────────────────
   * std: STD-005 | OWASP ASVS 4.0.3 V9 | 传输只允许 https，loopback http 例外，防止 token/直链明文外发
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

  /** 截图路径白名单：必须是 `/assets/…`（只允许 ASCII 文件名段），`..` / query / hash 一律空串 */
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
        const t = typeof tv === 'number' ? tv : (typeof tv === 'string' && tv.trim() ? Number(tv) : NaN);
        if (!Number.isFinite(t) || t < 0) { dropped++; continue; }
        const path = assetPathOf(raw.url, base);
        const url = path ? absoluteAssetUrl(base, path) : '';
        if (!url) { dropped++; continue; }
        if (out.length >= 500) { dropped++; continue; }
        out.push({ t, url });
      }
    } catch (_) { /* 纯函数不抛 */ }
    out.sort((a, b) => a.t - b.t);
    return { screenshots: out, dropped };
  }

  /** 分段归一：过滤空文本、数值安全、end ≥ start、按 start 升序、上限 5000 段 / 单段 2000 字符 */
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

  /* ── 三态判定（严格布尔，禁 truthy 兜底）───────────────────────────────────── */
  function transcriptMode(raw, configured) {
    const mode = raw === true ? 'on' : raw === false ? 'off' : 'auto';
    const requested = mode === 'on' || (mode === 'auto' && !!configured);
    return { mode, requested, unconfigured: mode === 'auto' && !configured };
  }

  function ocrMode(raw, configured) {
    const mode = raw === true ? 'on' : raw === false ? 'off' : 'auto';
    const requested = mode === 'on' || (mode === 'auto' && !!configured);
    return { mode, requested, unconfigured: mode === 'auto' && !configured };
  }

  /** 未配置后端时正文/摘要共用的提醒（唯一真源；host 不得手抄第二份）
   *  std: STD-013 | 项目既有约定（中文文案单源）| 文案只在 lib/bilibili.js 维护一份
   */
  const TRANSCRIPT_UNCONFIGURED_NOTE = '逐字稿：未配置抖音助手后端（设置里填地址与 token 后可自动生成）';
  const OCR_UNCONFIGURED_NOTE = '画面文字：未配置后端，本次未生成';

  /* ── 笔记组装 ─────────────────────────────────────────────────────────────── */

  function statKnownFn(info) {
    const i = info || {};
    const found = i.statsFound && typeof i.statsFound === 'object' ? i.statsFound : null;
    const overall = i.statsKnown !== false;
    return (k) => (found ? found[k] === true : overall);
  }

  /**
   * 组装 Obsidian 风格笔记。
   * frontmatter 顺序固定：title/author/url/bvid/fetched/type/cover/stats_known → 已知统计项 →
   *   page/cid → transcript 对 → ocr 对 → comments_collected/comment_source/source。
   * 正文顺序：`# 标题` → `> UP主 · 时长 · 发布` → 简介 → 数据 → 评论 → 逐字稿 → 画面文字 → 截图。
   * std: STD-011 | CommonMark 0.30 + GFM | 二级标题 + 纯文本行；独立 --- 行消成 —；截图是合法 inline image
   * std: STD-021 | YAML 1.2（仅双引号标量子集）| 字符串走 yamlQuote；布尔用字面量；计数不加引号
   * std: STD-004 | RFC 2119/8174 | 未配置 ≠ 失败 ≠ 没有内容：三种文案互不冒充
   */
  function buildNote(info, comments, opts) {
    const o = opts || {};
    const i = info || {};
    const cs = Array.isArray(comments) ? comments : [];
    const bvid = trim(i.bvid);
    const page = toInt(i.page, 1);
    const pages = Array.isArray(i.pages) ? i.pages : [];
    const multi = pages.length > 1;
    const title = noteTitle(i) || (bvid ? `B 站 ${bvid}` : 'B 站作品');
    const canonical = videoUrl(bvid, page);
    const rawUrl = trim(o.url);
    let url = rawUrl || canonical;
    let sourceUrl = '';
    if (canonical && rawUrl && rawUrl !== canonical) { url = canonical; sourceUrl = rawUrl; }
    const fetched = trim(o.fetchedAt) || cstDate(new Date());
    const source = trim(o.source) || 'bilibili-page';
    const author = singleLine(i.owner && i.owner.name);
    const cover = trim(i.cover);
    const statsUnknown = i.statsKnown === false || !i.statsFound;
    const known = statKnownFn(i);
    const st = i.stat || {};
    const imgUrl = (u) => singleLine(u).replace(/[ ()\t<>]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());

    const trOpt = o.transcript;
    const trWanted = !!(trOpt && trOpt.requested === true);
    const trUnconfigured = !!(trOpt && trOpt.unconfigured === true);
    const trOk = !!(trWanted && trOpt.ok === true);
    const trSegs = trOk ? normalizeSegments(trOpt.segments) : [];
    const trDone = trWanted && trOk && trSegs.length > 0;

    const ocrOpt = o.ocr;
    const ocrWanted = !!(ocrOpt && ocrOpt.requested === true);
    const ocrUnconfigured = !!(ocrOpt && ocrOpt.unconfigured === true);
    const ocrOk = !!(ocrWanted && ocrOpt.ok === true);
    const ocrSegs = ocrOk ? normalizeSegments(ocrOpt.segments) : [];
    const ocrShotRes = ocrOk ? normalizeScreenshots(ocrOpt.screenshots, ocrOpt.base) : { screenshots: [], dropped: 0 };
    const ocrShots = ocrShotRes.screenshots;
    const ocrDone = ocrOk && ocrSegs.length > 0;

    const lines = [];
    lines.push('---');
    lines.push(`title: ${yamlQuote(title)}`);
    lines.push(`author: ${yamlQuote(author)}`);
    lines.push(`url: ${yamlQuote(url)}`);
    if (sourceUrl) lines.push(`source_url: ${yamlQuote(sourceUrl)}`);
    lines.push(`bvid: ${yamlQuote(bvid)}`);
    lines.push(`fetched: ${yamlQuote(fetched)}`);
    lines.push(`type: ${yamlQuote(multi ? 'video-multi' : 'video')}`);
    lines.push(`cover: ${yamlQuote(cover)}`);
    lines.push(`stats_known: ${statsUnknown ? 'false' : 'true'}`);
    if (!statsUnknown) {
      // 只写**确有值**的项；缺失项整体省略（正文里逐项标「未取到」），避免 0 冒充
      // std: STD-004 | RFC 2119/8174 | 缺失项 MUST NOT 用 0 填充
      if (known('view')) lines.push(`view_count: ${toCount(st.view)}`);
      if (known('danmaku')) lines.push(`danmaku_count: ${toCount(st.danmaku)}`);
      if (known('reply')) lines.push(`reply_count: ${toCount(st.reply)}`);
      if (known('favorite')) lines.push(`favorite_count: ${toCount(st.favorite)}`);
      if (known('coin')) lines.push(`coin_count: ${toCount(st.coin)}`);
      if (known('like')) lines.push(`like_count: ${toCount(st.like)}`);
      if (known('share')) lines.push(`share_count: ${toCount(st.share)}`);
    }
    if (multi) lines.push(`page: ${page}`);
    lines.push(`cid: ${yamlQuote(trim(i.cid))}`);
    if (trWanted) {
      lines.push(`transcript: ${trDone ? 'true' : 'false'}`);
      lines.push(`transcript_language: ${yamlQuote(trDone ? trim(trOpt.language) : '')}`);
    }
    if (ocrWanted) {
      lines.push(`ocr: ${ocrDone ? 'true' : 'false'}`);
      lines.push(`screenshot_count: ${ocrShots.length}`);
    }
    if (cs.length) lines.push(`comments_collected: ${cs.length}`);
    if (o.commentSource) lines.push(`comment_source: ${yamlQuote(o.commentSource)}`);
    lines.push(`source: ${yamlQuote(source)}`);
    lines.push('---');
    lines.push('');
    lines.push(`# ${title}`);
    lines.push('');
    const dur = formatDuration(i.duration);
    const meta = [
      `UP主：${author || '未取到'}`,
      `时长：${dur || '未取到'}`,
      `发布：${trim(i.pubDate) || '未取到'}`,
    ].join(' · ');
    lines.push(`> ${meta}`);
    lines.push('');
    lines.push('## 简介');
    lines.push('');
    lines.push(sanitizeBody(i.desc) || '（无简介）');
    lines.push('');
    lines.push('## 数据');
    lines.push('');
    const items = [['播放', 'view'], ['弹幕', 'danmaku'], ['评论', 'reply'], ['收藏', 'favorite'], ['投币', 'coin'], ['点赞', 'like'], ['分享', 'share']];
    if (statsUnknown) {
      lines.push(items.map((p) => `${p[0]}：未取到`).join(' · '));
      lines.push('');
      lines.push('（页面没有提供互动数据：这里是「未取到」，不是 0。）');
    } else {
      lines.push(items.map((p) => `${p[0]}：${known(p[1]) ? formatCount(st[p[1]]) : '未取到'}`).join(' · '));
      if (items.some((p) => !known(p[1]))) {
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
        const like = c.likes ? `赞 ${formatCount(c.likes)}` : '';
        const when = singleLine(c.timeText);
        const parts = [like, when].filter(Boolean);
        const cm = parts.length ? `（${parts.join(' · ')}）` : '';
        lines.push(`- **${who}**${cm}：${singleLine(c.text)}`);
      }
      lines.push('');
    }
    if (trWanted) {
      lines.push('## 逐字稿');
      lines.push('');
      if (trDone) {
        for (const s of trSegs) lines.push(`[${formatTimestamp(s.start)}] ${sanitizeBody(singleLine(s.text))}`);
      } else if (trUnconfigured) {
        lines.push(TRANSCRIPT_UNCONFIGURED_NOTE);
      } else {
        // 0 段 ≠ 没有语音：失败必须写清原因，不得说成「视频没有语音」
        const why = singleLine(trOpt.reason) || errorText(trOk ? 'transcript-empty' : 'transcript-failed');
        lines.push(`逐字稿未取到：${sanitizeBody(why)}`);
      }
      lines.push('');
    }
    if (ocrWanted) {
      lines.push('## 画面文字');
      lines.push('');
      if (ocrDone) {
        for (const s of ocrSegs) lines.push(`[${formatTimestamp(s.start)}] ${sanitizeBody(singleLine(s.text))}`);
      } else if (ocrUnconfigured) {
        lines.push(OCR_UNCONFIGURED_NOTE);
      } else {
        const why = singleLine(ocrOpt.reason) || errorText(ocrOk ? 'ocr-empty' : 'ocr-failed');
        lines.push(`画面文字未取到：${sanitizeBody(why)}`);
      }
      lines.push('');
      lines.push('## 截图');
      lines.push('');
      if (ocrShots.length) {
        for (const s of ocrShots.slice(0, OCR_NOTE_SCREENSHOTS)) {
          lines.push(`![t=${formatTimestamp(s.t)}](${imgUrl(s.url)})`);
        }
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

  /* ── 失败语义文案（唯一真源）─────────────────────────────────────────────────
   * 每条都能归因到具体原因；不回显服务端原文；不得把失败说成「没有语音 / 没有内容」。
   * std: STD-006 | OWASP Top 10 2021 A02 | 文案只含状态码与截断 detail，不含任何凭据
   * std: STD-013 | 项目既有约定（中文文案单源）| host 不手抄第二份
   */
  function errorText(code, detail) {
    const c = trim(code).toLowerCase();
    const d = trim(detail);
    const tail = d ? `（${d.slice(0, 200)}）` : '';
    switch (c) {
      case 'not-bilibili':
        return '这不是 B 站链接。本工具只处理 bilibili.com/video/<BV…> 单个视频、b23.tv 短链或裸 BV 号。' + tail;
      case 'unsupported-kind':
        return '这是 B 站链接，但不是单个视频作品：番剧 / 课程 / 专栏 / 空间 / 搜索 / 首页都读不到作品数据。请打开具体视频页再复制地址。' + tail;
      case 'short-link':
        return '短链解析失败：这个 b23.tv 短链没解析出视频 BV 号。请先在浏览器里打开它一次（让浏览器跳转），再把地址发我。';
      case 'no-bvid':
        return '没找到 BV 号：请贴一个 /video/BV… 的视频页链接、b23.tv 短链或裸 BV 号。' + tail;
      case 'structure':
        return '页面结构变更：没找到 __INITIAL_STATE__.videoData（可能未加载完 / 需要登录 / B 站改版）。先在浏览器里刷新这个视频页再试。' + tail;
      case 'login':
        return '需要登录：这个 B 站页面要求登录后才能看到作品数据。请先在这个浏览器里登录 B 站，再把链接发我。';
      case 'empty':
        return '没拿到作品数据：页面返回的是空的。可能未登录、被风控，或视频已删除。';
      case 'mismatch':
        return '页面内容与请求的作品不一致：读到的页面是另一个作品。请把要导出的那个视频页单独打开一次再试。' + tail;
      case 'unverified':
        // std: STD-004 | RFC 2119/8174 | 取不到可验证身份时不得交付
        return '无法确认页面显示的是请求的那个作品：页面地址与 canonical 都没给出 BV 号。请把视频页单独打开（不要从主页/搜索里读）后再试。' + tail;
      case 'no-such-page':
        return '请求的分 P 不存在：这个视频没有这个页号。去掉 p 参数或用 ?p=1 再试。' + tail;
      /* ── 多 P 批量（bili_batch）─────────────────────────────────────────────
       * std: STD-013 | 项目既有约定（中文文案单源）| 多 P 文案只在本文件维护一份
       */
      case 'page-range':
        return '页范围不合法：pStart 不能大于 pEnd，且必须在 1..该视频总页数 之内。去掉 pStart/pEnd 或用 ?p=N 只处理某一页。' + tail;
      case 'batch-empty':
        return '这次没有可处理的页：要么都已经完成（想重来传 reset:true），要么链接里没有可用 BV 号。';
      case 'no-tab':
        return '当前没有 B 站视频页，也没有给链接。请贴一个 B 站视频链接（或先在浏览器里打开那个视频）。';
      case 'open-timeout':
        return '后台打开 B 站视频页超时：请先在浏览器里打开这个视频，确认能看到内容后再试。';
      /* ── 合集 / 系列批量（bili_collection）─────────────────────────────────
       * std: STD-013 | 项目既有约定（中文文案单源）| 列表相关文案只在本文件维护一份
       */
      case 'not-list':
        return '这不是 B 站的合集 / 系列页。本工具只处理 space.bilibili.com/<mid>/lists/<sid>、/channel/seriesdetail、/channel/collectiondetail；单个视频页、UP 主空间整页、番剧、课程、搜索页都不支持。' + tail;
      case 'list-empty':
        return '这个列表页上没有枚举到作品链接：可能还没滚动加载出来，或不是合集 / 系列页。请先把列表滚动加载出来再试。' + tail;
      case 'list-login':
        return '需要登录：这个 B 站列表页要求登录后才能看到条目。请先在这个浏览器里登录 B 站，再把列表页发我。';
      case 'risk':
        return '被风控拦截：B 站返回了验证码 / 安全验证 / 访问过于频繁（412/429）。已停止后续条目，稍后再试，不要连续刷。';
      case 'open-list-timeout':
        return '后台打开 B 站列表页超时：请先在浏览器里打开这个合集页，确认能看到条目后再试。';
      case 'no-play-addr':
        return '没拿到播放地址：页面还没加载视频，或未登录只有低清/无直链。先在页面上点一下播放（必要时先登录）再试。' + tail;
      case 'blocked-domain':
        return '播放地址不在白名单内：页面给的是 blob:/data: 或非 B 站 CDN 地址，出于安全不转发给后端。' + tail;
      case 'comments':
        return '评论没取到（评论区可能未加载 / 需要登录 / 有限次读取内没有读到）。按 0 条处理，不编造评论内容。';
      case 'backend-unconfigured':
        return '未配置抖音助手后端：到侧栏 ⚙ 设置里填「后端地址 + token」后再试（逐字稿/画面文字需要它，文案笔记不需要）。';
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
        return '后端返回 0 段：这不代表没有语音（可能是纯音乐 / 静音 / 模型没识别到），可以稍后重试。';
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
        return 'B 站数据读取失败（未知原因）。请重试，或先把视频链接在浏览器里打开一次再试。' + tail;
    }
  }

  /* ── 合集 / 系列批量（纯函数层）───────────────────────────────────────────────
   * 与 lib/douyin.js#buildCollection 语义同构，但**独立实现**（不引用 DOUYIN，可单独加载）。
   * 纯计算：列表 URL 归一 / BV 归一 / 去重索引 / 进度 / 熔断 / 合集组装。注入在 lib/page-fns.js，
   * 串行编排在 lib/host-chrome.js。
   * std: STD-009 | SemVer 2.0.0 | 只追加导出键，既有键名与语义逐字不变
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 列表 URL / 页面 id / 进度对象都是不可信输入：只抽严格 BV，脏值一律丢弃
   * std: STD-007 | PIPL 2021 最小必要 | 进度 key 用 djb2 派生，不把用户列表 URL 明文写进 storage 键
   */

  /** 与「列表身份」无关的易变参数（分享/风控/打开层标记）；utm_* 另行前缀匹配 */
  const LIST_DROP = ['spm_id_from', 'vd_source', 'share_source', 'share_medium', 'from_spmid', 'buvid', 'timestamp', 'unique_k'];

  /**
   * 列表页白名单：space.bilibili.com 的合集 / 系列三类路径。
   * 番剧 / 课程 / 搜索 / 首页 / UP 主空间整页 / 单作品页都不是列表页（不猜、不尽力而为）。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 主机名严格等于 space.bilibili.com，路径按白名单正则整体匹配
   */
  function isListUrl(url) {
    let s = trim(url);
    if (!s) return false;
    if (!/^https?:\/\//i.test(s)) {
      if (!/^space\.bilibili\.com(\/|$)/i.test(s)) return false;
      s = 'https://' + s;
    }
    let u;
    try { u = new URL(s); } catch (_) { return false; }
    const proto = String(u.protocol || '').toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return false;
    if (String(u.hostname || '').toLowerCase() !== 'space.bilibili.com') return false;
    const p = String(u.pathname || '');
    return /^\/\d+\/lists\/\d+\/?$/.test(p)
      || /^\/\d+\/channel\/(?:seriesdetail|collectiondetail)\/?$/.test(p);
  }

  /**
   * 列表身份归一（进度 key 的真源）：丢 LIST_DROP / utm_* → 参数名升序 → 去 hash / 尾斜杠 → 不带协议。
   * 保留 sid / type（它们决定是哪个系列）。非列表 → ''。
   */
  function normListUrl(url) {
    if (!isListUrl(url)) return '';
    let s = trim(url);
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    let u;
    try { u = new URL(s); } catch (_) { return ''; }
    const path = String(u.pathname || '/').replace(/\/+$/, '') || '/';
    const pairs = [];
    try {
      u.searchParams.forEach((v, k) => {
        const lk = String(k).toLowerCase();
        if (LIST_DROP.indexOf(lk) >= 0) return;
        if (lk.indexOf('utm_') === 0) return;
        pairs.push([String(k), String(v)]);
      });
    } catch (_) {}
    pairs.sort((a, b) => {
      const x = a[0].toLowerCase();
      const y = b[0].toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
    const search = pairs.length
      ? '?' + pairs.map((p) => encodeURIComponent(p[0]) + '=' + encodeURIComponent(p[1])).join('&')
      : '';
    return 'space.bilibili.com' + path + search;
  }

  /** djb2（h=5381，h=((h*33)^code)>>>0）→ 8 位小写 hex；确定性、零依赖、不暴露原 URL */
  function djb2hex(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(16).padStart(8, '0');
  }

  /** 进度 key：`bili:collection:<8hex>`；非列表 → ''（调用方据此跳过进度） */
  function collectionKey(url) {
    const norm = normListUrl(url);
    return norm ? 'bili:collection:' + djb2hex(norm) : '';
  }

  /**
   * 全量归一：任意数组（链接 / 协议相对 / 裸 BV / 脏值）→ BV 列表；去重保序、**不截断**。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 只认 `BV` + 10 位 [0-9A-Za-z]，不猜其它形态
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
      if (BV_RE.test(s)) id = s;
      else {
        const m = /\/video\/(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])/.exec(s);
        if (m) id = m[1];
      }
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  /**
   * 加 limit 版本：缺省 / null / '' / 非有限数 / floor<=0 → 不限；>0 → min(500, n)。
   * 与 douyin 的「0 夹到 1」不同：合集默认不限量（spec A3）。
   * std: STD-032 | OWASP ASVS 4.0.3 V5 | 禁止 `Number(x) || 默认`：显式 0 是「不限」，不能被吞成默认值
   */
  function normalizeListIds(items, limit) {
    const all = normalizeListIdsAll(items);
    if (limit === undefined || limit === null || limit === '') return all;
    const n = Number(limit);
    if (!Number.isFinite(n)) return all;
    const f = Math.floor(n);
    if (f <= 0) return all;
    return all.slice(0, Math.min(500, f));
  }

  /** plain object（排除数组 / null）——storage 读到的结构只当数据 */
  function isPlainMap(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  /** 用全局去重索引过滤：已见的不进 kept；脏 seen 当空索引；hasOwnProperty 防原型链误判 */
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
   * 合并去重索引：只接受合法 BV；已存在的保留首次 listKey，只刷新 title / fetchedAt。
   * std: STD-040 | RFC 3339 | fetchedAt 用 ISO-8601 UTC（new Date().toISOString()）
   * std: STD-043 | PIPL 2021 最小必要 | 只存 bvid / title / fetchedAt / listKey，不含登录态或用户标识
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
      if (!BV_RE.test(id)) continue;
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

  /**
   * 裁剪索引：按 fetchedAt 倒序保留 maxEntries（缺省 5000，<=0 → 空）。
   * fetchedAt 解析失败的排最后；同时间按 key 字典序保证确定性。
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

  /** allIds 里未被 progress.done 覆盖的顺序子集；垃圾进度按「没有已完成」容错 */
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

  /** 进度并集（幂等、只多不少、保持首次出现顺序）；at 由调用方传入 → 纯函数可复现 */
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
   * 熔断判定：登录优先（A8，避免把 LOGIN_REQUIRED 归成风控），其次风控 / 412 / 429，最后连续 ≥3 条失败。
   * reason 面向用户，只写中文（不回显服务端原文）。
   *
   * opts.strict（多 P 批量用）：只认「确定性」登录 / 风控信号。
   * 为什么需要：errorText('structure') / errorText('empty') 的文案本身带「需要登录 / 被风控」提示词，
   * 宽松匹配会把**单页结构变更**误判成登录墙 → 第一页失败就整批熔断（违反「单页失败不中断」）。
   * strict 下只匹配 login / risk 专属措辞（errorText('login') / errorText('list-risk') / 页面 __err 原文），
   * 单页数据错误一律按「连续失败」计（≥3 才停）。
   * std: STD-004 | RFC 2119/8174 | 熔断只对真登录 / 真风控 / 连续 3 条失败生效，不静默中断整批
   */
  function breakerState(consecutive, lastError, opts) {
    const msg = trim(lastError);
    const n = Math.max(0, Math.floor(Number(consecutive) || 0));
    const strict = !!(opts && opts.strict);
    const loginRe = strict
      ? /需要登录：|要求登录后才能看到|登录后查看|扫码登录|请先登录/
      : /需要登录|登录后查看|扫码登录|请先登录/;
    const riskRe = strict
      ? /被风控拦截|验证码|安全验证|访问过于频繁|(?:HTTP|状态码)\s*(?:412|429)(?![0-9])/
      : /被风控拦截|风控|验证码|安全验证|访问过于频繁|(?:HTTP|状态码)\s*(?:412|429)(?![0-9])/;
    if (loginRe.test(msg)) {
      return {
        stop: true,
        kind: 'login',
        reason: '需要登录：这个 B 站列表页要求登录后才能看到条目。已停止后续条目，请先在这个浏览器里登录 B 站。',
      };
    }
    if (riskRe.test(msg)) {
      return {
        stop: true,
        kind: 'risk',
        reason: '被风控拦截：B 站返回了验证码 / 安全验证 / 访问过于频繁（412/429）。已停止后续条目，稍后再试，不要连续刷。',
      };
    }
    if (n >= 3) return { stop: true, kind: 'fails', reason: `连续 ${n} 条失败，已停止后续条目` };
    return { stop: false, kind: '', reason: '' };
  }

  /**
   * 合集 Markdown 组装（只出一份文件；循环内绝不落盘）。
   * 结构：单 frontmatter → `# 标题` → 来源行（>50 加提示）→ 3 列目录 → 每条 `## 标题` 小节 → 未完成。
   * std: STD-011 | CommonMark 0.30 + GFM | 单 frontmatter、目录行数 = count、单元格 | 转义为 \|、换行压空格
   * std: STD-021 | YAML 1.2（双引号标量子集）| 字符串走 yamlQuote；count / skipped_duplicates 只写无引号十进制整数
   * std: STD-004 | RFC 2119/8174 | 未知统计 MUST NOT 写 0；未完成条目写清原因，不冒充「没有内容」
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
      const dupId = trim(it && it.info && it.info.bvid);
      if (BV_RE.test(dupId)) {
        if (seenIds.has(dupId)) continue;
        seenIds.add(dupId);
      }
      items.push(it);
    }
    const fetched = trim(o.fetchedAt) || cstDate(new Date());
    const count = items.length;
    const missing = failures.length + untried;
    const title = `B站合集 - ${count}条 - ${fetched}`;
    const url = trim(o.url);
    const source = trim(o.source) || 'bilibili-collection';
    const cell = (v) => singleLine(v).replace(/\|/g, '\\|');
    const titleOf = (info, id) => singleLine(info && info.title) || (id ? `B站视频 ${id}` : 'B站视频');
    const knownOf = (info) => {
      const sf = info && info.statsFound && typeof info.statsFound === 'object' ? info.statsFound : null;
      return (k) => (sf ? sf[k] === true : !(info && info.statsKnown === false));
    };
    const statLine = (info) => {
      const st = (info && info.stat) || {};
      const known = knownOf(info);
      const pairs = [['播放', 'view'], ['弹幕', 'danmaku'], ['评论', 'reply'], ['收藏', 'favorite'], ['投币', 'coin'], ['点赞', 'like'], ['分享', 'share']];
      if (!pairs.some((p) => known(p[1]))) return '未取到';
      return pairs.map((p) => `${p[0]} ${known(p[1]) ? formatCount(st[p[1]]) : '未取到'}`).join(' · ');
    };
    const commentLine = (it) => {
      const cs = it && Array.isArray(it.comments) ? it.comments : [];
      if (cs.length) {
        const latest = singleLine(cs[0] && cs[0].text).slice(0, 60);
        return `${cs.length} 条（最新：${latest}）`;
      }
      return `0 条（${singleLine(it && it.commentsReason) || '未取到'}）`;
    };
    // 逐字稿 3 态：未配置 ≠ 失败 ≠ 0 段；最多列 20 行（超出只报数量）
    // 合集恒不发画面 OCR（A2），这里不渲染画面文字小节
    const TR_LINES = 20;
    const transcriptBlock = (tr) => {
      if (!tr || tr.requested !== true) return [];
      if (tr.unconfigured === true) return [`- ${TRANSCRIPT_UNCONFIGURED_NOTE}`];
      const segs = tr.ok === true ? normalizeSegments(tr.segments) : [];
      if (tr.ok === true && segs.length) {
        const out = [`- 逐字稿：${segs.length} 段`];
        for (const s of segs.slice(0, TR_LINES)) {
          out.push(`  - [${formatTimestamp(s.start)}] ${sanitizeBody(singleLine(s.text))}`);
        }
        if (segs.length > TR_LINES) out.push(`  - （另有 ${segs.length - TR_LINES} 行未列出）`);
        return out;
      }
      return [`- 逐字稿未取到：${sanitizeBody(singleLine(tr.reason) || errorText('transcript-failed'))}`];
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
    lines.push(`> 来源：${url} · 成功 ${count} 条 · 未完成 ${missing} 条`
      + (skippedDuplicates > 0 ? ` · 跳过重复 ${skippedDuplicates} 条` : ''));
    if (count > 50) lines.push(`> 本合集共 ${count} 条（超过 50 条，建议按批查看）`);
    lines.push('');
    lines.push('## 目录');
    lines.push('');
    lines.push('| # | 标题 | BV号 |');
    lines.push('|---|---|---|');
    items.forEach((it, i) => {
      const info = (it && it.info) || {};
      const id = trim(info.bvid);
      lines.push(`| ${i + 1} | ${cell(titleOf(info, id))} | ${cell(id)} |`);
    });
    items.forEach((it) => {
      const info = (it && it.info) || {};
      const id = trim(info.bvid);
      lines.push('');
      lines.push(`## ${titleOf(info, id)}`);
      lines.push('');
      lines.push(`- UP主：${singleLine(info.owner && info.owner.name) || '未取到'}`);
      lines.push(`- 时长：${formatDuration(info.duration) || '未取到'} · 发布：${trim(info.pubDate) || '未取到'}`);
      lines.push(`- 数据：${statLine(info)}`);
      lines.push(`- 简介：${singleLine(sanitizeBody(info.desc)) || '（无简介）'}`);
      lines.push(`- 评论摘要：${commentLine(it)}`);
      for (const l of transcriptBlock(it && it.transcript)) lines.push(l);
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

  /* ── 多 P 批量（纯函数层）──────────────────────────────────────────────────────
   * 为什么另起一套：buildCollection 的去重键是 info.bvid（一条多 P 视频会被折成 1 条），
   * 多 P 必须是 `BV#cid`，目录/小节要带 P{n}，source 要区分。独立实现避免动已上线渲染路径。
   * std: STD-009 | SemVer 2.0.0 | 只追加导出键，既有键名与语义逐字不变
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | pages[] 来自 SSR = 不可信输入：只 toInt + 夹取，脏值丢弃
   * std: STD-007 | PIPL 2021 最小必要 | 进度 key 用 djb2 派生，不把视频 URL 明文写进 storage 键
   */

  /** 夹取整数：[min,max] 闭区间；undefined/null/''/非有限数 → def（显式 0 不吞成 def） */
  function clampPageInt(v, min, max, def) {
    if (v === undefined || v === null || v === '') return def;
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.floor(n)));
  }

  /**
   * 页范围展开：只认 pages[] 里真实存在的页；pStart 缺省 1、pEnd 缺省总页数，
   * 都夹到 [1, pages.length]；limit 缺省 500、夹到 [1,500]；pStart > pEnd → []。
   * 返回 [{ cid, page, part }]，按 pages 原顺序（不重排）。
   */
  function expandPages(pages, opts) {
    const out = [];
    try {
      const o = opts || {};
      const arr = Array.isArray(pages) ? pages : [];
      const clean = [];
      for (let idx = 0; idx < arr.length; idx++) {
        const p = arr[idx];
        if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
        // 没有页号的条目 = 脏值（合成页号会让脏数据冒充真实分 P）
        const rawPage = pick(p, ['page', 'index']);
        if (rawPage === undefined) continue;
        const page = toInt(rawPage, idx + 1);
        if (!(page >= 1)) continue;
        clean.push({ cid: trim(p.cid), page, part: singleLine(clipText(p.part, 200)) });
      }
      const n = clean.length;
      if (!n) return out;
      const start = clampPageInt(o.pStart, 1, n, 1);
      const end = clampPageInt(o.pEnd, 1, n, n);
      const limit = clampPageInt(o.limit, 1, 500, 500);
      if (start > end) return out;
      for (const p of clean) {
        if (p.page < start || p.page > end) continue;
        if (out.length >= limit) break;
        out.push(p);
      }
    } catch (_) { /* 纯函数不抛：脏输入按无页处理 */ }
    return out;
  }

  /** 条目去重键：`<bvid>#<cid>`，cid 空才退回 `<bvid>#p<page>`；bvid 非 BV → '' */
  function pageItemKey(bvid, page, cid) {
    const id = trim(bvid);
    if (!BV_RE.test(id)) return '';
    const c = trim(cid);
    if (c) return id + '#' + c;
    return id + '#p' + Math.max(1, toInt(page, 1));
  }

  /** 多 P 进度 key：`bili:multipage:<8hex>`（hex = djb2('multipage:' + bvid)）；非 BV → '' */
  function multipageKey(bvid) {
    const id = trim(bvid);
    if (!BV_RE.test(id)) return '';
    return 'bili:multipage:' + djb2hex('multipage:' + id);
  }

  /**
   * 多 P 单文件 md（只出一份；循环内绝不落盘）。
   * 结构：单 frontmatter → `# B站多P - N页 - 日期` → 来源行 → 4 列目录 → 每页 `## P{n} …` → 未完成。
   * std: STD-011 | CommonMark 0.30 + GFM | 单 frontmatter、目录行数 = count、单元格 | 转义为 \|、独立 --- 行消成 —
   * std: STD-021 | YAML 1.2（双引号标量子集）| 字符串走 yamlQuote；count / skipped_duplicates 只写无引号十进制整数
   * std: STD-004 | RFC 2119/8174 | 未知统计 MUST NOT 写 0；未完成写清原因，不冒充「没有内容」
   */
  function buildPageCollection(opts) {
    const o = opts || {};
    const incoming = Array.isArray(o.items) ? o.items : [];
    const failures = Array.isArray(o.failures) ? o.failures : [];
    const untried = Math.max(0, Math.floor(Number(o.untried) || 0));
    const skippedDuplicates = Math.max(0, Math.floor(Number(o.skippedDuplicates) || 0));
    const items = [];
    const seen = new Set();
    for (const it of incoming) {
      const info = (it && it.info) || {};
      const key = pageItemKey(info.bvid, info.page, info.cid);
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      items.push(it);
    }
    const fetched = trim(o.fetchedAt) || cstDate(new Date());
    const count = items.length;
    const missing = failures.length + untried;
    const title = `B站多P - ${count}页 - ${fetched}`;
    const url = trim(o.url);
    const source = trim(o.source) || 'bilibili-multipage';
    const cell = (v) => singleLine(v).replace(/\|/g, '\\|');
    const titleOf = (info) => singleLine(info && info.title) || (trim(info && info.bvid) ? `B站视频 ${trim(info.bvid)}` : 'B站视频');
    const statLine = (info) => {
      const st = (info && info.stat) || {};
      const sf = info && info.statsFound && typeof info.statsFound === 'object' ? info.statsFound : null;
      const known = (k) => (sf ? sf[k] === true : !(info && info.statsKnown === false));
      const pairs = [['播放', 'view'], ['弹幕', 'danmaku'], ['评论', 'reply'], ['收藏', 'favorite'], ['投币', 'coin'], ['点赞', 'like'], ['分享', 'share']];
      if (!pairs.some((p) => known(p[1]))) return '未取到';
      return pairs.map((p) => `${p[0]} ${known(p[1]) ? formatCount(st[p[1]]) : '未取到'}`).join(' · ');
    };
    const commentLine = (it) => {
      const cs = it && Array.isArray(it.comments) ? it.comments : [];
      if (cs.length) {
        const latest = singleLine(cs[0] && cs[0].text).slice(0, 60);
        return `${cs.length} 条（最新：${latest}）`;
      }
      return `0 条（${singleLine(it && it.commentsReason) || '未取到'}）`;
    };
    // 逐字稿三态：未配置 ≠ 失败 ≠ 0 段；最多列 20 行（超出只报数量）
    const TR_LINES = 20;
    const transcriptBlock = (tr) => {
      if (!tr || tr.requested !== true) return [];
      if (tr.unconfigured === true) return [`- ${TRANSCRIPT_UNCONFIGURED_NOTE}`];
      const segs = tr.ok === true ? normalizeSegments(tr.segments) : [];
      if (tr.ok === true && segs.length) {
        const out = [`- 逐字稿：${segs.length} 段`];
        for (const s of segs.slice(0, TR_LINES)) {
          out.push(`  - [${formatTimestamp(s.start)}] ${sanitizeBody(singleLine(s.text))}`);
        }
        if (segs.length > TR_LINES) out.push(`  - （另有 ${segs.length - TR_LINES} 行未列出）`);
        return out;
      }
      return [`- 逐字稿未取到：${sanitizeBody(singleLine(tr.reason) || errorText('transcript-failed'))}`];
    };
    // 画面文字：开启后必须真的落进 md（花了后端算力就不能丢）；截图最多列 20 张，超出只报数量
    // std: STD-011 | CommonMark 0.30 + GFM | 截图是合法 inline image；只写后端 /assets/ 白名单地址
    // std: STD-004 | RFC 2119/8174 | 0 段 ≠ 没有内容；未配置 ≠ 失败 ≠ 空结果
    const ocrBlock = (oc) => {
      if (!oc || oc.requested !== true) return [];
      if (oc.unconfigured === true) return [`- ${OCR_UNCONFIGURED_NOTE}`];
      const segs = oc.ok === true ? normalizeSegments(oc.segments) : [];
      const shots = oc.ok === true && Array.isArray(oc.screenshots) ? oc.screenshots : [];
      const dropped = Math.max(0, Math.floor(Number(oc && oc.droppedScreenshots) || 0));
      if (oc.ok === true) {
        const out = [`- 画面文字：${segs.length} 段 · 截图 ${shots.length} 张`];
        for (const s of segs.slice(0, TR_LINES)) {
          out.push(`  - [${formatTimestamp(s.start)}] ${sanitizeBody(singleLine(s.text))}`);
        }
        if (segs.length > TR_LINES) out.push(`  - （另有 ${segs.length - TR_LINES} 行未列出）`);
        for (const s of shots.slice(0, OCR_NOTE_SCREENSHOTS)) {
          out.push(`  - ![t=${formatTimestamp(s.t)}](${s.url})`);
        }
        if (shots.length > OCR_NOTE_SCREENSHOTS) out.push(`  - （另有 ${shots.length - OCR_NOTE_SCREENSHOTS} 张未列出）`);
        if (dropped > 0) out.push(`  - （另有 ${dropped} 张外域截图被丢弃）`);
        return out;
      }
      return [`- 画面文字未取到：${sanitizeBody(singleLine(oc.reason) || errorText('ocr-failed'))}`];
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
    lines.push(`> 来源：${url} · 成功 ${count} 页 · 未完成 ${missing} 页`
      + (skippedDuplicates > 0 ? ` · 跳过重复 ${skippedDuplicates} 页` : ''));
    if (count > 50) lines.push(`> 本视频共 ${count} 页（超过 50 页，建议按批查看）`);
    lines.push('');
    lines.push('## 目录');
    lines.push('');
    lines.push('| # | 页 | 标题 | cid |');
    lines.push('|---|---|---|---|');
    items.forEach((it, i) => {
      const info = (it && it.info) || {};
      lines.push(`| ${i + 1} | P${toInt(info.page, 1)} | ${cell(titleOf(info))} | ${cell(trim(info.cid))} |`);
    });
    items.forEach((it) => {
      const info = (it && it.info) || {};
      const page = toInt(info.page, 1);
      const part = singleLine(info.pageTitle);
      lines.push('');
      lines.push(`## P${page} ${part || titleOf(info)}`);
      lines.push('');
      lines.push(`- UP主：${singleLine(info.owner && info.owner.name) || '未取到'}`);
      lines.push(`- 时长：${formatDuration(info.duration) || '未取到'} · 发布：${trim(info.pubDate) || '未取到'}`);
      lines.push(`- 数据：${statLine(info)}`);
      lines.push(`- 简介：${singleLine(sanitizeBody(info.desc)) || '（无简介）'}`);
      lines.push(`- 评论摘要：${commentLine(it)}`);
      for (const l of transcriptBlock(it && it.transcript)) lines.push(l);
      for (const l of ocrBlock(it && it.ocr)) lines.push(l);
    });
    if (failures.length || untried > 0) {
      lines.push('');
      lines.push('## 未完成');
      lines.push('');
      for (const f of failures) lines.push(`- ${trim(f && f.id)}：${singleLine(f && f.error)}`);
      if (untried > 0) {
        // std: STD-004 | RFC 2119/8174 | limit 到顶 ≠ 已停止：stopReason 为空（⇔ 仅 limit 截断）才用此默认串
        lines.push(`- （后续 ${untried} 页未尝试：${singleLine(o.stopReason) || '本次 limit 外，留待下次'}）`);
      }
    }
    const md = lines.join('\n');
    return { md, fileName: `${title}.md`, title, count, missing, skippedDuplicates };
  }

  const API = {
    BV_RE, BILIBILI_REFERER,
    // 解析
    parseInput, bvidOf, shortCode, isBilibiliUrl, isShortUrl, videoUrl,
    // 归一 / 身份 / 展示
    normalizeInfo, judgeIdentity, toCount, formatCount, formatDuration, formatTimestamp,
    // 播放源
    pickPlayAddr, isAllowedMediaUrl, isAllowedCoverUrl,
    // 评论
    cleanCommentText, normalizeComments, COMMENT_LIMIT_DEFAULT,
    // 笔记
    buildNote, noteTitle, fileName, slugify, yamlQuote, sanitizeBody, clipCodePoints,
    // 后端纯函数
    isAllowedBackend, normalizeBase, normalizeSegments, normalizeAssetPath, assetPathOf,
    absoluteAssetUrl, normalizeScreenshots,
    // 三态 / 文案
    transcriptMode, ocrMode, errorText,
    TRANSCRIPT_UNCONFIGURED_NOTE, OCR_UNCONFIGURED_NOTE,
    OCR_NOTE_SCREENSHOTS, OCR_DEFAULT_MAX_FRAMES, OCR_DEFAULT_INTERVAL_SEC,
    // 合集 / 系列批量（spec AC1/AC3/AC4）
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    isListUrl, normListUrl, collectionKey, normalizeListIds, normalizeListIdsAll,
    filterSeen, mergeSeen, pruneSeen, pendingIds, mergeProgress, breakerState, buildCollection,
    // 多 P 批量（spec AC4 / AC5）
    // std: STD-009 | SemVer 2.0.0 | 只追加导出键，不改既有键名
    expandPages, pageItemKey, multipageKey, buildPageCollection,
  };
  g.BILIBILI = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : self);

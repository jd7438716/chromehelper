/* lib/errors.js — 失败语义统一（classic script，IIFE 挂 g.ERRCAT，可 module.exports）
 *
 * 为什么需要它：同一个「取不到」在抖音 / B 站 / YouTube / 录音 / 后端七条链路上各有各的说法，
 * 用户看到的是最后一句话，模型只能猜「该重试还是该改配置」。这里把任何失败都压成**同一结构**：
 *
 *   { kind, code, message, next }
 *     kind    —— 固定 6 类之一（config / site / network / permission / content / unknown）
 *     code    —— 命中的既有错误 code（lib/*.js#errorText 的 code 或 err.code），没有则 ''
 *     message —— 原错误文案（不丢弃，只截断到 200 字）
 *     next    —— 可执行的下一步（动作句，≤40 字、动宾结构）
 *
 * 判定优先级（不许反过来）：① 已有「类型：」段（幂等，第二次分类不重复追加）
 *                          ② err.code / err.name 命中 CODES 表
 *                          ③ 消息正则表 PATTERNS
 *                          ④ unknown
 *
 * 边界（硬）：
 *  - 纯函数、零 IO：不读 storage、不发请求、不 console；
 *  - 文案单源：CODES / PATTERNS / KIND_DOC 只在本文件维护，README 排障表、self_diag 计数、
 *    dev/test-errors.mjs 全部读这里，禁止在别处再抄一份；
 *  - 不吞错：decorate() 只加两行，原 message / stack / code 全保留。
 *
 * std: STD-004 | RFC 2119/8174 | 失败必须可归因到真实原因，并给出可执行的下一步（MUST）
 * std: STD-013 | 项目既有约定（classic script + IIFE 挂 globalThis + 可选 module.exports）| 单文件自守、可 vm 载入
 * std: STD-006 | OWASP Top 10 2021 A02 | 错误文本只当数据：不拼 HTML、不 eval、不回显凭据
 */
(function (g) {
  'use strict';

  /** 固定 6 类（只增不删会破坏「同一结构」的承诺，不要加第 7 类） */
  const KINDS = ['config', 'site', 'network', 'permission', 'content', 'unknown'];

  /** message 截断上限（只截 message，next 永不动） */
  const MESSAGE_MAX = 200;

  /** 每类默认动作句（≤40 字，动宾结构） */
  const NEXT = {
    config: '在 ⚙ 里填后端地址与 token 后重试',
    site: '换网络出口或登录该站点后重试',
    network: '稍后重试；持续失败看 debug_timeline',
    permission: '关闭该标签页的 DevTools 后重试',
    content: '确认该媒体确有字幕/语音后重试',
    unknown: '跑 self_diag 并把输出贴回来',
  };

  /** 类型文档：README「排障」表与 kinds() 同源（改这里必须同步 README） */
  const KIND_DOC = [
    { kind: 'config', label: '缺配置', symptom: '后端地址 / token / API Key 没填，或没开开发者模式', next: NEXT.config },
    { kind: 'site', label: '站点限制', symptom: '登录墙 / 机器人验证 / 地区限制 / 需要 PO token / 站点改版 / 无字幕轨 / 不可播', next: NEXT.site },
    { kind: 'network', label: '网络', symptom: '超时 / 连不上 / DNS / 连接中断 / 502·503·504 / 429 限流', next: NEXT.network },
    { kind: 'permission', label: '权限', symptom: '未授予权限 / 需要用户手势 / 内置页不可访问 / DevTools 占用', next: NEXT.permission },
    { kind: 'content', label: '内容', symptom: '内容真的有但取不到 / 解析失败 / 0 段 / 空响应 / 格式不认识', next: NEXT.content },
    { kind: 'unknown', label: '其它', symptom: '不匹配以上任何一类', next: NEXT.unknown },
  ];

  const C = (kind, next) => ({ kind: kind, next: next });

  /**
   * code → { kind, next }（唯一真源）。
   * code 来自 lib/douyin.js / lib/video.js / lib/bilibili.js / lib/recorder.js#errorText 的 code 名，
   * 或宿主抛错时挂上的 err.code / err.name。同名 code 跨库语义一致（不同时给两种 next）。
   */
  const CODES = {
    /* ── config：缺配置 / 凭据不对 / 后端能力未部署 ─────────────────────────── */
    'backend-unconfigured': C('config', NEXT.config),
    'asr-unconfigured': C('config', NEXT.config),
    'backend-url': C('config', '在 ⚙ 里改成 https 或本机 http 地址后重试'),
    'transcript-auth': C('config', '在 ⚙ 里更新后端 token 后重试'),
    'ocr-auth': C('config', '在 ⚙ 里更新后端 token 后重试'),
    'upload-auth': C('config', '在 ⚙ 里更新后端 token 后重试'),
    'ocr-unavailable': C('config', '确认后端已部署画面 OCR 后重试'),
    'upload-unavailable': C('config', '确认后端已部署 /v1/upload 后重试'),

    /* ── site：站点侧限制 ─────────────────────────────────────────────────── */
    login: C('site', '登录该站点后重试'),
    'list-login': C('site', '登录该站点后重试'),
    risk: C('site', NEXT.site),
    structure: C('site', '该站点已改版，先跑 page_probe 看新结构'),
    'asr-stream-blocked': C('site', '换网络出口或稍后重试'),
    'ocr-stream-blocked': C('site', '换网络出口或稍后重试'),
    'media-http': C('site', '换一个清晰度或稍后重试'),

    /* ── network：超时 / 限流 / 5xx / 连不上 ──────────────────────────────── */
    'transcript-rate': C('network', '等 60 秒后重试（后端转写配额已满）'),
    'ocr-rate': C('network', '等 60 秒后重试（后端 OCR 配额已满）'),
    'transcript-server': C('network', NEXT.network),
    'ocr-server': C('network', NEXT.network),
    'upload-server': C('network', NEXT.network),
    'transcript-network': C('network', '检查网络与后端地址后重试'),
    'upload-network': C('network', '检查网络与后端地址后重试'),
    'media-network': C('network', '检查网络与后端地址后重试'),
    'transcript-timeout': C('network', NEXT.network),
    'ocr-timeout': C('network', NEXT.network),
    'upload-media-timeout': C('network', NEXT.network),
    'open-timeout': C('network', '先在浏览器里打开目标页再试'),
    'open-list-timeout': C('network', '先在浏览器里打开列表页再试'),
    ECONNREFUSED: C('network', '检查网络与后端地址后重试'),
    ECONNRESET: C('network', '检查网络与后端地址后重试'),
    ENOTFOUND: C('network', '检查网络与后端地址后重试'),
    EAI_AGAIN: C('network', '检查网络与后端地址后重试'),
    ERR_NETWORK: C('network', '检查网络与后端地址后重试'),
    ERR_INTERNET_DISCONNECTED: C('network', '检查网络与后端地址后重试'),
    ETIMEDOUT: C('network', NEXT.network),
    UND_ERR_CONNECT_TIMEOUT: C('network', NEXT.network),
    AbortError: C('network', NEXT.network),
    TimeoutError: C('network', NEXT.network),

    /* ── content：真的有但取不到 / 解析失败 / 0 段 / 空响应 / 格式不认识 ──────── */
    'transcript-empty': C('content', NEXT.content),
    'ocr-empty': C('content', NEXT.content),
    'transcript-skipped': C('site', '改用标签页录音兜底重试'),
    'transcript-failed': C('content', '重试一次；仍失败看 debug_timeline'),
    'ocr-failed': C('content', '重试一次；仍失败看 debug_timeline'),
    'upload-failed': C('content', '重试一次；仍失败看 debug_timeline'),
    'upload-too-large': C('content', '改用字幕或代理后重试'),
    'upload-too-large-server': C('content', '改用字幕或代理后重试'),
    'upload-empty': C('content', '改用字幕或代理后重试'),
    'no-audio': C('content', NEXT.content),
    'no-video': C('content', '先点播放让页面加载视频后重试'),
    'no-media': C('content', NEXT.content),
    'no-play-addr': C('content', '先点播放让页面加载视频后重试'),
    'blocked-domain': C('content', '改用字幕或标签页录音后重试'),
    mismatch: C('content', '把目标页单独打开后重试'),
    unverified: C('content', '把目标页单独打开后重试'),
    'list-mismatch': C('content', '重新打开列表页后再试'),
    'not-douyin': C('content', '换成抖音作品链接后重试'),
    'not-bilibili': C('content', '换成 B 站视频链接后重试'),
    // std: STD-013 | 项目契约 ERRCAT | 只登记「码 → 类别 + ≤40 字动作句」，不复制 errorText 整句
    'page-range': C('content', '去掉 pStart/pEnd 或用 ?p=N 只处理某一页'),
    'batch-empty': C('content', '传 reset:true 重来，或换 /video/BV… 链接'),
    'not-playlist': C('content', '换成播放列表链接后重试'),
    'not-video': C('content', '打开单个作品页后复制地址重试'),
    'unsupported-kind': C('content', '打开单个作品页后复制地址重试'),
    list: C('content', '打开单个作品页后复制地址重试'),
    'not-list': C('content', '打开单个作品页后复制地址重试'),
    'short-link': C('content', '先在浏览器打开短链让它跳转后重试'),
    'no-bvid': C('content', '换成 /video/BV… 链接后重试'),
    'no-such-page': C('content', '去掉 p 参数或用 ?p=1 后重试'),
    'no-tab': C('content', '打开目标页面后再试'),
    empty: C('content', '刷新页面或确认作品未删除后重试'),
    comments: C('content', '等评论区加载后再重试'),
    'list-empty': C('content', '先把列表滚动加载出来再试'),
    'playlist-empty': C('content', '先把列表滚动加载出来再试'),
    toolong: C('content', '截取前 15 分钟或改用字幕'),
    'no-duration': C('content', '等页面播放起来后再试'),
    silent: C('content', '检查标签页音量与音轨后重试'),
    'page-hidden': C('content', '把标签页切到前台后重试'),
    'record-seek-failed': C('content', '等页面缓冲好再试'),

    /* ── permission：权限 / 手势 / 内置页 / DevTools ───────────────────────── */
    'capture-permission': C('permission', '点工具栏图标打开侧栏后重试'),
    'recorder-failed': C('permission', '点工具栏图标打开侧栏后重试'),
    unsupported: C('permission', '升级到 Chrome 116+ 后重试'),
    'upload-unsupported': C('permission', '在侧栏扩展页里重试'),
    ERR_BLOCKED_BY_CLIENT: C('permission', '切换到普通网页后再试'),

    /* ── unknown：取消 / 状态冲突 ─────────────────────────────────────────── */
    cancelled: C('unknown', '重新发起一次操作即可'),
    busy: C('unknown', '等当前录音结束后再试'),
  };

  /** 小写索引：err.code 大小写不可控（AbortError / abortError） */
  const CODE_INDEX = (function () {
    const m = {};
    for (const k of Object.keys(CODES)) m[k.toLowerCase()] = k;
    return m;
  })();

  /**
   * 消息正则表（没有 code 时的兜底）。顺序 = 判定顺序：越具体的越靠前。
   * 每条 { re, kind, next }；next 省略时用该类默认动作句。
   */
  const PATTERNS = [
    /* ── config（放最前：凭据问题不该被「后端」二字带成 network）────────────── */
    { re: /(未配置|没有配置|未填写|缺失|为空)[^。]{0,12}(API ?Key|apiKey|密钥)/i, kind: 'config', next: '在 ⚙ 里填 API Key 后重试' },
    { re: /(未配置|没有配置|未填写|缺失)[^。]{0,12}(后端|token|地址)/i, kind: 'config' },
    { re: /未配置/, kind: 'config' },
    { re: /(token|令牌)[^。]{0,6}(不对|失效|过期|无效)|认证失败|unauthorized/i, kind: 'config', next: '在 ⚙ 里更新后端 token 后重试' },
    { re: /后端地址不合法|只允许 https|不接受 http/i, kind: 'config', next: '在 ⚙ 里改成 https 或本机 http 地址后重试' },
    { re: /未部署|没有(上传|该)?接口|未提供[^。]{0,10}(OCR|上传|画面)/, kind: 'config', next: '确认后端已部署该能力后重试' },
    { re: /(开发者模式|developer mode)[^。]{0,6}(未开启|没开|关闭)|未开启开发者模式/i, kind: 'config', next: '在 ⚙ 里开启开发者模式后重试' },

    /* ── permission ─────────────────────────────────────────────────────── */
    { re: /DevTools 桥不可用|需要[^。]{0,8}debugger[^。]{0,8}权限|Chrome\/Edge 116/i, kind: 'permission', next: '升级浏览器或开启开发者模式后重试' },
    { re: /DevTools|debugger is already attached|already attached|正在调试此浏览器/i, kind: 'permission' },
    { re: /chrome:\/\/|chrome-extension:\/\/|edge:\/\/|extensions gallery|内置页|受保护|Cannot access|权限被拒绝|没有权限|permission|不允许访问|ERR_BLOCKED_BY_CLIENT/i, kind: 'permission', next: '切换到普通网页后再试' },
    { re: /拿不到这个标签页的声音|使用过一次扩展|工具栏图标|Extension has not been invoked|user gesture|用户手势/i, kind: 'permission', next: '点工具栏图标打开侧栏后重试' },

    /* ── 先判「结构改版」与「具体内容项」：它们的文案里常顺带提到登录/风控，别被后面的站点规则抢走 ── */
    { re: /结构变更|改版|__INITIAL_STATE__|页面结构/, kind: 'site', next: '该站点已改版，先跑 page_probe 看新结构' },
    { re: /短链/, kind: 'content', next: '先在浏览器打开短链让它跳转后重试' },
    { re: /分 P|页号|p 参数/, kind: 'content', next: '去掉 p 参数或用 ?p=1 后重试' },
    // std: STD-004 | RFC 2119/8174 | 新码走字符串入口时也须给真因下一步（必须排在「BV 号」「只处理」之前）
    { re: /页范围不合法|pStart/, kind: 'content', next: '去掉 pStart/pEnd 或用 ?p=N 只处理某一页' },
    { re: /没有可处理的页|reset:true|想重来/, kind: 'content', next: '传 reset:true 重来，或换 /video/BV… 链接' },
    { re: /BV 号|bvid/i, kind: 'content', next: '换成 /video/BV… 链接后重试' },
    { re: /播放地址/, kind: 'content', next: '先点播放让页面加载视频后重试' },
    { re: /评论/, kind: 'content', next: '等评论区加载后再重试' },
    { re: /白名单|blob:\/data:/, kind: 'content', next: '改用字幕或标签页录音后重试' },
    { re: /没有[^。]{0,6}标签页|找不到要录的标签页/, kind: 'content', next: '打开目标页面后再试' },
    { re: /不是[^。]{0,10}链接|不是单个|不是列表页|只处理|不支持/, kind: 'content', next: '换成该站点支持的链接后重试' },
    { re: /列表页|合集页/, kind: 'content', next: '打开单个作品页后复制地址重试' },

    /* ── site（在 network 之前：风控文案里常带 429）──────────────────────────── */
    { re: /需要登录|登录后查看|扫码登录|请先登录|要求登录|未登录/, kind: 'site', next: '登录该站点后重试' },
    { re: /风控|验证码|安全验证|人机验证|访问过于频繁|robot|bot 验证|地区限制|仅限[^。]{0,8}地区/, kind: 'site' },
    { re: /没有字幕轨道|PO token/i, kind: 'site', next: '改用标签页录音兜底重试' },
    { re: /不可播放|不能播放|无法播放/, kind: 'site', next: '改用标签页录音兜底重试' },

    /* ── network ────────────────────────────────────────────────────────── */
    { re: /429|限流|too many requests/i, kind: 'network', next: '等 60 秒后重试（后端配额已满）' },
    { re: /超时|timeout|timed out|ETIMEDOUT|abort/i, kind: 'network' },
    { re: /50[0234]|5xx|服务端暂时不可用|后端出错|网关错误/, kind: 'network' },
    { re: /Failed to fetch|net::ERR|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|DNS|连不上|网络中断|网络不可达|连接中断|无法连接|断网/, kind: 'network', next: '检查网络与后端地址后重试' },

    /* ── content（一般兜底）───────────────────────────────────────────────── */
    { re: /0 段|空响应|返回的是空|是空的|没拿到|没取到|解析失败|格式|不认识|未找到|没有[^。]{0,8}数据/, kind: 'content' },

    /* ── unknown ────────────────────────────────────────────────────────── */
    { re: /未知原因/, kind: 'unknown' },
  ];

  const HINT_KIND_RE = /(?:^|\n)类型：(config|site|network|permission|content|unknown)[ \t]*(?:\n|$)/;
  const HINT_NEXT_RE = /(?:^|\n)下一步：([^\n]+?)[ \t]*(?:\n|$)/;

  function isKind(k) {
    return KINDS.indexOf(k) >= 0;
  }

  /** 原错误文案：Error / 字符串 / 任意值都不抛，空值给一句话 */
  function messageOf(err) {
    let m = '';
    try {
      if (err && typeof err === 'object' && err.message !== undefined && err.message !== null) m = String(err.message);
      else if (err !== undefined && err !== null) m = String(err);
    } catch (_) {
      m = '';
    }
    const t = m.replace(/\s+$/, '');
    return t || '未知错误';
  }

  /** 只截 message（next 永不动）；>200 字补省略号 */
  function clipMessage(s) {
    const t = String(s == null ? '' : s);
    if (t.length <= MESSAGE_MAX) return t;
    return t.slice(0, MESSAGE_MAX) + '…';
  }

  /** 错误上已有的 code：err.code（字符串/数字）或 err.name（AbortError 等） */
  function codeOf(err) {
    if (!err || typeof err !== 'object') return '';
    try {
      const c = err.code;
      if (typeof c === 'string' && c.trim()) return c.trim();
      if (typeof c === 'number' && Number.isFinite(c)) return String(c);
      const n = err.name;
      if (typeof n === 'string' && n && n !== 'Error' && CODE_INDEX[n.toLowerCase()]) return n;
    } catch (_) {}
    return '';
  }

  function lookupCode(code) {
    if (!code) return null;
    const hit = CODE_INDEX[String(code).toLowerCase()];
    return hit ? { code: hit, kind: CODES[hit].kind, next: CODES[hit].next } : null;
  }

  /** 消息里已带「类型：/下一步：」→ 取出，保证幂等（第二次分类不重复追加） */
  function existingHint(message) {
    const km = HINT_KIND_RE.exec(message);
    if (!km) return null;
    const nm = HINT_NEXT_RE.exec(message);
    return { kind: km[1], next: nm ? nm[1] : NEXT[km[1]] };
  }

  function matchPattern(message) {
    for (const p of PATTERNS) {
      if (p.re.test(message)) return { kind: p.kind, next: p.next || NEXT[p.kind] };
    }
    return null;
  }

  /**
   * classify(err) → { kind, code, message, next }
   * 纯函数；err 可以是 Error / 字符串 / {code,message} / 任何值。
   */
  function classify(err) {
    const raw = messageOf(err);
    const code = codeOf(err);
    const message = clipMessage(raw);
    // ① 已带「类型：」段（幂等）
    const hinted = existingHint(raw);
    if (hinted) return { kind: hinted.kind, code: code, message: message, next: hinted.next };
    // ② code / name
    const byCode = lookupCode(code);
    if (byCode) return { kind: byCode.kind, code: byCode.code, message: message, next: byCode.next };
    // ③ 消息正则
    const byMsg = matchPattern(raw);
    if (byMsg) return { kind: byMsg.kind, code: '', message: message, next: byMsg.next };
    // ④ unknown
    return { kind: 'unknown', code: '', message: message, next: NEXT.unknown };
  }

  /**
   * decorate(err, c) → 新 Error：message = 原 message + 「类型：…」「下一步：…」
   * - 幂等：已带两段就原样返回（Error 实例直接返回同一个，字符串包一层）；
   *   只带「类型：」时只补「下一步：」，绝不重复写同一段
   * - 不吞错：stack / code / name / cause / 其它自有字段全部保留
   */
  function decorate(err, c) {
    const src = err && typeof err === 'object' ? err : null;
    const raw = messageOf(err);
    const hasKind = HINT_KIND_RE.test(raw);
    const hasNext = HINT_NEXT_RE.test(raw);
    if (hasKind && hasNext) return src || new Error(raw);
    const info = c && isKind(c.kind) && c.next ? c : classify(err);
    const lines = [clipMessage(raw)];
    if (!hasKind) lines.push('类型：' + info.kind);
    if (!hasNext) lines.push('下一步：' + info.next);
    const e = new Error(lines.join('\n'));
    if (src) {
      try {
        if (src.stack) e.stack = src.stack;
        if (src.name && src.name !== 'Error') e.name = src.name;
        if (src.code !== undefined) e.code = src.code;
        if (src.cause !== undefined) e.cause = src.cause;
        for (const k of Object.keys(src)) {
          if (k === 'message' || k === 'stack' || k === 'name' || k === 'code' || k === 'cause') continue;
          try { e[k] = src[k]; } catch (_) {}
        }
      } catch (_) {}
    }
    return e;
  }

  /** code → { kind, next } 全表（深拷贝，调用方改不动源） */
  function table() {
    const out = {};
    for (const k of Object.keys(CODES)) out[k] = { kind: CODES[k].kind, next: CODES[k].next };
    return out;
  }

  /** 6 类文档（README 排障表 / 文档生成共用） */
  function kinds() {
    return KIND_DOC.map((x) => ({ kind: x.kind, label: x.label, symptom: x.symptom, next: x.next }));
  }

  /** 从一条调试日志里取「类型 + 消息」：meta.cat 优先，其次文本前缀，最后再分类一次 */
  function entryInfo(e) {
    const text = String((e && e.text) || '');
    const metaCat = e && e.meta && typeof e.meta.cat === 'string' && isKind(e.meta.cat) ? e.meta.cat : '';
    if (metaCat) {
      const cut = text.indexOf(metaCat + ' · ');
      return { kind: metaCat, message: cut >= 0 ? text.slice(cut + metaCat.length + 3) : text };
    }
    const m = /(?:^| · )(config|site|network|permission|content|unknown) · ([\s\S]*)$/.exec(text);
    if (m) return { kind: m[1], message: m[2] };
    const c = classify(text);
    return { kind: c.kind, message: text };
  }

  /**
   * summary(entries) → string[]：「最近错误（按类型计数）」+ 每类最近 1 条 message。
   * entries = DEBUGLOG.list({ level: 'error' })；顺序不限（按 ts 取「最近」）。
   */
  function summary(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const counts = {};
    const latest = {};
    const latestTs = {};
    for (const k of KINDS) { counts[k] = 0; latest[k] = ''; latestTs[k] = -1; }
    for (const e of list) {
      const info = entryInfo(e);
      if (!isKind(info.kind)) continue;
      counts[info.kind] += 1;
      const ts = Number(e && e.ts);
      const at = Number.isFinite(ts) ? ts : 0;
      if (at >= latestTs[info.kind]) {
        latestTs[info.kind] = at;
        latest[info.kind] = clipMessage(info.message).slice(0, 120);
      }
    }
    const head = '最近错误（按类型计数）：' + KINDS.map((k) => k + ' ' + counts[k]).join(' · ');
    const lines = [head];
    if (!list.length) lines.push('  · 最近没有 error 级日志');
    for (const k of KINDS) {
      if (!counts[k]) continue;
      lines.push('  · ' + k + '（' + counts[k] + ' 条）：' + (latest[k] || '（无 message）'));
    }
    return lines;
  }

  const API = {
    KINDS: KINDS.slice(),
    MESSAGE_MAX: MESSAGE_MAX,
    NEXT: Object.assign({}, NEXT),
    classify, decorate, table, kinds, summary, isKind,
    // 单测用：判「这段文本是否已带统一结构」
    isDecorated: (msg) => HINT_KIND_RE.test(String(msg == null ? '' : msg)) && HINT_NEXT_RE.test(String(msg == null ? '' : msg)),
  };

  g.ERRCAT = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : self);

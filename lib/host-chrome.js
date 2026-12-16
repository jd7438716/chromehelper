/* lib/host-chrome.js — 浏览器工具层（在扩展页里运行，不依赖 Service Worker）
 * 职责：标签页读写执行、工具定义、站点规则与危险动作分级。
 * 风险分级放在这一层，是为了让 skill / 模型都说不动它。
 */
(function (g) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * AC2：视频内文字闸门 —— 逐字稿与画面文字**都取不到**时，note 工具摘要首行必须自证「没有文字」，
   * 不许让输出看起来像一份正常的学习笔记。
   * 口径（保守超集）：失败 / 未配置都算「取不到」；用户显式 false 关掉不算；图文作品不适用。
   * std: STD-004 | RFC 2119/8174 | 「未配置 ≠ 失败」仍属取不到文字：MUST NOT 用外部资料冒充视频内容
   * std: STD-013 | 项目既有约定（中文单源）| 警示文案只在这里写一次，三个 note 工具共用同一判定
   */
  const NO_VIDEO_TEXT_WARNING = '⚠️ 视频内文字未取到，本次只能给素材笔记';
  // AC3：身份不一致可能只是「页面还在切」→ 等一次再判（固定 1200ms，不做参数、不做退避）
  const VIDEO_TEXT_RETRY_MS = 1200;

  /**
   * 笔记保存目录参数（所有落盘笔记工具共用）。
   * 下载由侧栏 chrome.downloads 完成；这里是相对「下载目录」的子路径，目录由 Chrome 自动创建。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 只接受主题名，宿主另行清洗（拒绝绝对路径/`..`/非法字符）
   */
  const NOTE_FOLDER_PROP = {
    type: 'string',
    description: '可选主题 / 分组 / 分类目录：传「Rust 学习」→ 下载目录/视频笔记/Rust 学习/；不传 = 下载目录/视频笔记/<平台>/<日期>/（平台：抖音 / B站 / YouTube / 通用）。只传主题（可多级，最多 4 级），不要带「视频笔记」前缀；非法字符会被清掉，清洗后为空会报错。笔记库会按它分组显示。',
  };

  /**
   * 笔记标签 / 关键词参数（所有落盘笔记工具共用）。
   * 写入笔记库的 tags（可搜索、列表可见）；分组 / 分类目录请用 folder。
   * std: STD-005 | OWASP ASVS 4.0.3 V5 | 限长限量，避免超长标签撑爆列表与搜索结果
   */
  const NOTE_TAGS_PROP = {
    type: 'array',
    items: { type: 'string' },
    description: '必填：2–8 个标签 / 关键词 / 分类词（如 ["营销","定价","消费心理学"]）。写入笔记库 tags，可搜索、在列表里显示；去空白、去重，最多 12 个、每个最多 32 字。也接受逗号 / 顿号分隔的字符串。',
  };
  const NOTE_TAGS_MAX = 12;
  const NOTE_TAG_MAX_CHARS = 32;

  /**
   * 标签归一：数组或分隔字符串 → 去空白、去 # 前缀、压空白、去重（大小写不敏感）、限数量 / 限长。
   * 非数组 / 非字符串按空数组（旧调用方不传 tags 仍可保存，只是没有标签）。
   */
  function normalizeNoteTags(raw) {
    let list = [];
    if (Array.isArray(raw)) list = raw;
    else if (typeof raw === 'string') list = raw.split(/[,，、;；\n]+/);
    const out = [];
    const seen = new Set();
    for (const item of list) {
      let s = String(item == null ? '' : item)
        .trim()
        .replace(/^#+/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!s) continue;
      const chars = Array.from(s);
      if (chars.length > NOTE_TAG_MAX_CHARS) s = chars.slice(0, NOTE_TAG_MAX_CHARS).join('');
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= NOTE_TAGS_MAX) break;
    }
    return out;
  }

  /**
   * 字幕轨存在、但正文取不到时的**可归因原因**（不 throw）。
   * 实测（2026-12-12，本机）：YouTube timedtext 一律 200 + 空 body（ytcfg.PO_TOKEN=null）——
   * 这是「视频有字幕轨但本机拿不到正文」，不是「视频没字幕」，更不该让整篇笔记不产出。
   * std: STD-004 | RFC 2119/8174 | 已知原因必须给已知原因；增强失败只记 reason，笔记照常产出
   */
  const CAPTION_EMPTY_REASON = '字幕接口返回空内容（YouTube 收紧 timedtext / 需要 PO token）';
  const CAPTION_UNPARSABLE_REASON = '字幕接口返回的不是 timedtext XML（解析不出分段）';

  /** 判定「整条视频没有一个字」→ 摘要首行需要警示（p: {hasCaption, image, transcript, ocr}） */
  function videoTextMissing(p) {
    p = p || {};
    if (p.hasCaption) return false; // 有字幕 = 有文字（即使 OCR 失败）
    if (p.image) return false; // 图文作品没有视频帧，不该说「视频内文字」
    const tr = p.transcript || null;
    const ocr = p.ocr || null;
    const trText = !!(tr && tr.ok === true && Array.isArray(tr.segments) && tr.segments.length);
    const ocrText = !!(ocr && ocr.ok === true && Array.isArray(ocr.segments) && ocr.segments.length);
    if (trText || ocrText) return false;
    // 两项都被用户显式关掉（skipped / null）→ 用户要的是原始素材，不打扰
    return !!(tr && tr.skipped !== true) || !!ocr;
  }

  /** 命中时把警示行插到最前面；未命中原样返回（既有行序一个字节都不动） */
  const withVideoTextWarning = (lines, missing) => (missing ? [NO_VIDEO_TEXT_WARNING].concat(lines) : lines);

  /**
   * 动作分级：
   *   forbidden  密码字段 —— 永远拒绝，没有"允许"这个选项
   *   payment    支付/下单/结算/购买/转账/退款 —— 必须人工确认
   *   submit     提交/发送/删除/保存/授权 —— 按站点规则，默认要确认
   *   read       读取/滚动/跳转 —— 放行
   */
  function classify(meta) {
    if (!meta || !meta.found) return { level: 'read' };
    if (meta.isPassword) return { level: 'forbidden', reason: '密码字段' };
    if (meta.isPayment) return { level: 'payment', reason: '支付/下单类操作' };
    if (meta.isSubmit) return { level: 'submit', reason: '提交类操作' };
    return { level: 'read' };
  }

  function makeHost(opts) {
    const o = opts || {};
    const getSiteRule = o.getSiteRule || (() => 'ask'); // 'allow' | 'ask' | 'block'
    const getTier = o.getTier || (() => 'standard'); // 'strict' | 'standard' | 'auto'
    const requestApproval = o.requestApproval || (async () => false);
    const onLog = o.onLog || (() => {});
    const saveNote = o.saveNote || null; // (text, filename, meta) => void，meta.folder 是下载目录内的相对子目录
    // 逐字稿三注入（默认值与现状等价，既有工具零影响）：
    //   getDouyinBackend 由 UI 提供当前配置（宿主不直接读 chrome.storage）
    //   sleep / now 让测试注入 0ms 与假时钟，不真等 2s
    // std: STD-046 | 项目分层约定 | 宿主不直接读 storage；UI 注入配置，单测可替身
    const getDouyinBackend = typeof o.getDouyinBackend === 'function'
      ? o.getDouyinBackend
      : () => ({ base: '', token: '' });
    const getSettings = typeof o.getSettings === 'function' ? o.getSettings : () => ({});
    const getDeveloperMode = typeof o.getDeveloperMode === 'function' ? o.getDeveloperMode : () => false;
    const saveImage = typeof o.saveImage === 'function' ? o.saveImage : null; // (dataUrl, filename) => void
    const sleepFn = typeof o.sleep === 'function' ? o.sleep : sleep;
    const nowFn = typeof o.now === 'function' ? o.now : () => Date.now();
    // 标签页录音：真实实现由 UI 注入（sidepanel.js 里懒创建 offscreen 文档 + 收分片）
    // 未注入 = 当前宿主不支持录音（tab_record 明确报中文原因，不静默失败）
    // std: STD-046 | 项目分层约定 | 宿主不直接建 offscreen / 不碰 MediaRecorder；UI 注入，单测可替身
    const recordTab = typeof o.recordTab === 'function' ? o.recordTab : null;
    const VIDEO = g.VIDEO; // lib/video.js 提供的纯函数（URL / 字幕解析 / Markdown 组装）
    const RC = g.RECORDER || null; // lib/recorder.js：录音协议纯函数（mime / maxMs / 错误文案）
    const DOUYIN = g.DOUYIN; // lib/douyin.js 提供的纯函数（链接识别 / 宽容归一 / 笔记组装）
    // B 站（lib/bilibili.js）：未加载 = undefined，bili_info / bili_note 全部闸门关闭（工具数仍 24）
    // 与 DOUYIN 平级但**互不依赖**：douyin.js 可缺省加载，B 站链路不得调用 DOUYIN.*
    // std: STD-009 | SemVer 2.0.0 | 只追加可选模块，既有工具与闸门零变更
    const BILIBILI = g.BILIBILI;
    const CDP = g.CDP; // lib/cdp.js：DevTools 桥（未加载 = undefined，devtools_* 全部不可用）
    // lib/debug-log.js：本机调试日志（未加载 = undefined，采集点自动静默；绝不因日志失败影响业务）
    // std: STD-005 | OWASP ASVS 4.0.3 V7 | 日志只在本机内存/本机 storage；写入前由 DEBUGLOG 脱敏
    const DEBUGLOG = g.DEBUGLOG;
    // 笔记库（两个都可缺）：缺一即跳过入库与 3 个 note_* 工具，不抛错
    // std: STD-111 | 项目既有约定 — 分层与测试口径 | 宿主只经 g.NOTES* 使用纯函数与存储层，不直接 indexedDB.open
    const NOTES = g.NOTES; // lib/notes.js：元信息规范化 / 搜索 / 排序 / id 清洗 / 条目组装
    const NOTES_STORE = g.NOTES_STORE; // lib/notes-store.js：IndexedDB 封装（put/get/list/remove/clear）

    /** 当前操作目标 tab：默认跟随浏览器活动标签，切过去之后固定住 */
    let targetTabId = null;

    /** 记一条调试日志：lib/debug-log.js 缺失 / 抛错都不影响调用方 */
    function dbg(kind, level, text, meta) {
      try {
        if (DEBUGLOG && typeof DEBUGLOG.log === 'function') {
          DEBUGLOG.log({ kind: kind, level: level, text: text, meta: meta });
        }
      } catch (_) {}
    }

    /** HTTP 采集：只记「方法 + path + 状态 + 耗时」，不记 body、不记 header（token 只在 header 里） */
    function dbgHttp(url, method, status, ms, errMsg) {
      try {
        const raw = String(url || '');
        let path = raw;
        try { path = new URL(raw).pathname || raw; } catch (_) {}
        const m = String(method || 'GET').toUpperCase();
        const took = Math.max(0, Math.round(Number(ms) || 0));
        const tail = errMsg ? ' · ' + String(errMsg).split('\n')[0].slice(0, 120) : '';
        dbg('http', errMsg ? 'warn' : 'info', m + ' ' + path + ' → ' + (status || '失败') + ' · ' + took + 'ms' + tail);
      } catch (_) {}
    }

    async function focusedTabId() {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab && tab.id) return tab.id;
      const [t2] = await chrome.tabs.query({ active: true });
      if (t2 && t2.id) return t2.id;
      throw new Error('找不到活动标签页');
    }

    /** 最近聚焦的普通窗口（多窗口下 index 的默认解析范围） */
    async function focusedWindowId() {
      const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      return w && w.id != null ? w.id : null;
    }

    /** 目标 tab 还在就用它，否则回退到活动标签 */
    async function currentTabId() {
      if (targetTabId != null) {
        const t = await chrome.tabs.get(targetTabId).catch(() => null);
        if (t && t.id != null) return t.id;
        targetTabId = null;
      }
      return await focusedTabId();
    }

    function tabLabel(t) {
      if (!t) return '(未知标签页)';
      return `#${t.id}「${(t.title || '').slice(0, 40) || '(无标题)'}」${String(t.url || '').slice(0, 90)}`;
    }

    /** 交还控制权：回到「跟随浏览器活动标签」模式 */
    function resetTarget() {
      targetTabId = null;
    }

    /**
     * 元素 id → frameId 路由表。
     * 跨域 iframe 里的元素只在它自己的 frame 注册，只有把注入打到那个 frame 才点得到；
     * 所以每次快照都把「这一帧产出的 id」记下来，点击/输入/读元信息时按 id 找回 frameId。
     * id 本身不含 frame 维度 —— 这样 page-fns 的 id 解析与「旧 id 仍可用」契约都不用动。
     */
    let frameMap = new Map();
    let frameMapTab = null;

    function resetFrameMap(tabId) {
      frameMap = new Map();
      frameMapTab = tabId == null ? null : tabId;
    }

    function frameOfElement(id) {
      return frameMap.has(id) ? frameMap.get(id) : null;
    }

    function rememberFrames(tabId, frames) {
      if (frameMapTab !== tabId) resetFrameMap(tabId);
      for (const f of frames) {
        if (!f || !f.result || !Array.isArray(f.result.ids)) continue;
        for (const eid of f.result.ids) frameMap.set(eid, f.frameId);
      }
    }

    function targetOf(tabId, frameId) {
      return frameId != null ? { tabId, frameIds: [frameId] } : { tabId };
    }

    /** 单个注入结果 → 返回值；错误统一还原成真实原因（页面侧不 throw 的约定见 page-fns 头部） */
    function unwrapInjection(r) {
      if (r && r.error) throw new Error('页面脚本执行失败：' + String(r.error).split('\n')[0]);
      if (r && r.exceptionDetails) {
        const d = r.exceptionDetails;
        const msg = (d.exception && d.exception.description) || d.text || '页面脚本异常';
        throw new Error('页面脚本执行失败：' + String(msg).split('\n')[0]);
      }
      const out = r ? r.result : undefined;
      // 注入函数不该 throw —— chrome.scripting 会吞掉异常、只留空结果。
      // 所以页面侧统一返回 {__err} 或 {found:false,error}，由这里还原成真实错误。
      if (out && typeof out === 'object' && out.__err) throw new Error(String(out.__err));
      if (out === undefined || out === null) {
        throw new Error('页面脚本没有返回结果（页面可能正在跳转，或函数不是自包含的）。请重新 snapshot 后重试。');
      }
      return out;
    }

    function describeAccessError(m) {
      if (/Cannot access|chrome:\/\/|extension:\/\/|The extensions gallery|Missing host permission/i.test(m)) {
        return '无法访问该页面（浏览器内置页/商店页受保护，或缺少站点权限），请切换到普通网页后再试。';
      }
      return null;
    }

    async function callTab(fn, args, tabId, frameId, opts) {
      const id = tabId || (await currentTabId());
      // opts.world：默认缺省 = 隔离世界（既有行为不变）。
      // 需要读页面 world 的全局（window._ROUTER_DATA 等）时必须显式传 'MAIN'（Chrome ≥111）。
      const req = { target: targetOf(id, frameId), func: fn, args: args || [] };
      if (opts && opts.world) req.world = opts.world;
      let results;
      const fnName = (fn && fn.name) || '(匿名注入)';
      try {
        results = await chrome.scripting.executeScript(req);
      } catch (err) {
        const friendly = describeAccessError(String((err && err.message) || err));
        const out = friendly ? new Error(friendly) : err;
        // 页面注入失败才记（成功不记，避免噪音）；文案里不带任何页面数据
        // std: STD-005 | OWASP ASVS 4.0.3 V7 | 只记函数名与首行原因
        dbg('page', 'warn', fnName + ' 失败：' + String((out && out.message) || out).split('\n')[0]);
        throw out;
      }
      try {
        return unwrapInjection(results && results[0]);
      } catch (e) {
        const friendly = describeAccessError(String((e && e.message) || ''));
        const out = friendly ? new Error(friendly) : e;
        dbg('page', 'warn', fnName + ' 失败：' + String((out && out.message) || out).split('\n')[0]);
        throw out;
      }
    }

    /**
     * 逐 frame 注入（主 frame + 所有子 frame，含跨域与嵌套）。
     * 某个 frame 注入失败只记为那条的 error，不会拖垮整体；
     * 整体被 API 拒绝时抛给调用方，由它回退到「只扫主 frame」的老路径。
     */
    async function callAllFrames(fn, args, tabId) {
      const id = tabId || (await currentTabId());
      let results;
      try {
        results = await chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, func: fn, args: args || [] });
      } catch (err) {
        const friendly = describeAccessError(String((err && err.message) || err));
        if (friendly) throw new Error(friendly);
        throw err;
      }
      return results.map((r) => {
        let result = null;
        let error = null;
        try { result = unwrapInjection(r); } catch (e) { error = String((e && e.message) || e); }
        return { frameId: r.frameId, result, error };
      });
    }

    /**
     * 这两类错误等价于「那个 frame 里的 document 换了」：
     *  - No frame with id N in tab …（frame 被替换/进程换了）
     *  - 页面还没有做过 snapshot / id 属于另一个页面会话（新的隔离世界，注册表是空的）
     * 注意：不包含「不在当前快照里」「已从页面移除」——那是元素自己没了，不是 frame 换了。
     */
    function isStaleElementError(msg) {
      return /No frame with id|frameIds|页面还没有做过 snapshot|属于另一个页面\/会话/i.test(msg);
    }

    /**
     * 解析一批 id 所在的 frame。任何一个 id 不在路由表里（换过标签页 / 表被清过）时补一次表再查。
     * 双 id（拖拽）要求同 frame：坐标是 frame 局部的，中间移动不能跨 document。
     * 返回 { fid, byId, conflict }：fid 是这批元素应注入的 frame，conflict 表示它们分属不同 frame。
     */
    async function frameForIds(tabId, ids) {
      const byId = ids.map((id) => frameOfElement(id));
      if (byId.some((f) => f == null)) {
        await relinkFrame(tabId, ids[0]); // 一次全帧扫描补表
        for (let i = 0; i < ids.length; i++) {
          if (byId[i] == null) byId[i] = frameOfElement(ids[i]);
        }
      }
      const known = byId.filter((f) => f != null);
      const first = known.length ? known[0] : null;
      const conflict = known.some((f) => f !== first);
      return { fid: first, byId, conflict };
    }

    /**
     * 按 id 操作元素的统一入口。**不硬试**，只做两件各有依据的事：
     * 1. 路由表里没有这个 id（换过标签页 / 表被清过，但元素所在的世界可能还活着）→ 重新逐帧扫一遍补表，
     *    扫到了就打过去。这是真能救回来的场景。
     * 2. id 打过去却报「frame 不存在 / 页面还没快照」→ 元素所在的 document 已经重新加载。
     *    元素 id 里带产出它的隔离世界的随机 token（见 page-fns 头部），新世界里的旧 id 永远不合法，
     *    所以**扫也扫不回来**，只能让模型重新快照：抛一条说清原因和下一步的错误。
     *    （踩坑记录：0.9.3 曾在这里「重扫一次再拿旧 id 重试」，实测旧 id 在新世界必不合法，纯属白扫。）
     *
     * 支持一次传多个 id（双击/拖拽）：它们必须在同一个 frame 里，否则抛一条说明原因的错误。
     */
    async function callElements(fn, ids, extraArgs, tabId) {
      // undefined 不能穿 chrome.scripting 的 args（真浏览器会报 "Value is unserializable"），统一换成 null
      const args = ids.concat(extraArgs || []).map((a) => (a === undefined ? null : a));
      const { fid, byId, conflict } = await frameForIds(tabId, ids);
      if (conflict) {
        const pairs = ids.map((id, i) => `${id} → frame#${byId[i]}`).join('、');
        throw new Error(
          `这些元素不在同一个 frame 里（${pairs}）。跨 iframe 的拖拽无法用合成事件完成，` +
          '请把起点和终点换到同一个 frame 里，或改用页面上的入口（例如先切到子 frame 的页面再操作）。'
        );
      }
      try {
        return await callTab(fn, args, tabId, fid);
      } catch (e) {
        const msg = String((e && e.message) || '');
        // fid 为空也照样翻译：id 可能是别的标签页/上一次快照留下的，页面侧只会回一句「属于另一个会话」
        if (!isStaleElementError(msg)) throw e;
        const id = ids[0];
        throw new Error(
          `元素 ${id} 已经失效（底层原因：${msg}）。` +
          '最常见的原因是它所在的 iframe 或页面在快照之后重新加载了：请重新调用 browser_snapshot 拿最新 id 再操作。' +
          '如果这个 iframe 一直在刷新（广告/支付类），优先操作主页面上的入口。'
        );
      }
    }

    /** 单 id 版本（点击 / 输入 / 读元信息） */
    async function callElement(fn, id, extraArgs, tabId) {
      return await callElements(fn, [id], extraArgs, tabId);
    }

    /** 只重建 id → frameId 路由表（一次全帧扫描）；返回 id 当前所在的 frameId（找不到就是 null） */
    async function relinkFrame(tabId, id) {
      try {
        const frames = await callAllFrames(PAGE.snapshotPage, [400, 'full', { topOnly: true }], tabId);
        rememberFrames(tabId, frames);
      } catch (_) { /* 扫不动就算了，下面按「没找到」处理 */ }
      return frameMap.has(id) ? frameMap.get(id) : null;
    }

    async function waitForLoad(tabId, timeout = 15000) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab && tab.status === 'complete') return tab;
        await sleep(250);
      }
      return chrome.tabs.get(tabId).catch(() => null);
    }

    // 一次快照最多扫多少个 frame / 最多列多少行元素（防广告站把上下文撑爆）
    const FRAME_SCAN_MAX = 12;
    const ELEMENT_LINE_CAP = 200;

    function hostOf(url) {
      try { return new URL(String(url)).host || ''; } catch (_) { return ''; }
    }

    /** 快照：auto = 首次全量、后续增量；逐帧扫描，跨域 iframe 里的元素也能看到和操作 */
    async function snapshot(mode) {
      const tabId = await currentTabId();
      const m = mode === 'full' || mode === 'delta' ? mode : 'auto';
      const want = m === 'auto' ? 'delta' : m;

      let frames = null;
      try {
        // topOnly：每个 frame 只扫自己，同源 iframe 由它自己的那次注入负责，避免重复
        frames = await callAllFrames(PAGE.snapshotPage, [120, want, { topOnly: true }], tabId);
      } catch (_) {
        frames = null; // 逐帧注入整体不可用 → 退回老路径
      }

      let main = frames && frames.find((f) => f.frameId === 0 && f.result);
      if (!main) {
        const r = await callTab(PAGE.snapshotPage, [120, want], tabId);
        main = { frameId: 0, result: r, error: null };
        frames = [main];
      }

      const usableSubs = (frames || [])
        .filter((f) => f.frameId !== 0 && f.result)
        .sort((a, b) => a.frameId - b.frameId);
      const subs = usableSubs.slice(0, FRAME_SCAN_MAX);
      const skippedFrames = usableSubs.length - subs.length;

      // 子 frame 第一次被快照时只能返回全量 —— 那就整体退回全量，别把增量/全量混在一张快照里
      if (want === 'delta' && subs.some((f) => f.result.mode === 'full')) return await snapshot('full');

      rememberFrames(tabId, [main, ...subs]);

      const mainRes = main.result;
      const mainHost = hostOf(mainRes.url);
      const crossFrames = subs.filter((f) => hostOf(f.result.url) && hostOf(f.result.url) !== mainHost);
      const totalCount = mainRes.count + subs.reduce((n, f) => n + (f.result.count || 0), 0);

      const frameBlock = subs.length
        ? `内嵌框架：${subs.length} 个（同源 ${subs.length - crossFrames.length}、跨域 ${crossFrames.length}），已逐帧扫描` +
          (skippedFrames ? `；另有 ${skippedFrames} 个框架超出单次上限未扫描` : '')
        : '';
      const frameIndex = subs
        .map((f) => {
          const h = hostOf(f.result.url) || String(f.result.url || '').slice(0, 80);
          const isCross = h && mainHost && h !== mainHost;
          const tail = /^about:/.test(String(f.result.url || '')) ? '（无独立 URL）' : isCross ? '（跨域）' : '（同源）';
          return `  [frame#${f.frameId}] ${h}${tail}`;
        })
        .join('\n');

      // 把「当前站点规则 + 权限档位」一起告诉模型，否则它会以为"提交类居然没确认"是 bug
      let siteLine = '';
      try {
        const tab = await chrome.tabs.get(tabId);
        const host = tab && tab.url ? new URL(tab.url).hostname : '';
        const rule = getSiteRule(host);
        const tier = getTier();
        siteLine = [
          `当前操作标签页：${tabLabel(tab)}`,
          `站点规则：${host || '(未知)'} = ${rule === 'allow' ? '放行（提交类不再询问）' : rule === 'block' ? '禁止操作' : '每次询问'}`,
          `权限档位：${tier === 'auto' ? '自动（提交类直接放行）' : tier === 'strict' ? '严格（提交类一律确认）' : '标准（按站点规则）'}`,
          '注意：支付/下单类无论上面怎么设置都会弹确认卡；密码字段永远拒绝。',
        ].join('\n');
      } catch (_) {}

      if (want === 'delta') {
        const parts = [];
        let newCount = mainRes.newCount || 0;
        let goneCount = mainRes.goneCount || 0;
        // 没变化的 frame 不出现，避免噪音
        if (mainRes.newElements) parts.push(mainRes.newElements);
        for (const f of subs) {
          if (!f.result.newElements) continue;
          newCount += f.result.newCount || 0;
          goneCount += f.result.goneCount || 0;
          parts.push(
            String(f.result.newElements)
              .split('\n')
              .map((l) => `[frame#${f.frameId}] ${l}`)
              .join('\n')
          );
        }
        if (!newCount) {
          return (
            `页面无变化（${totalCount} 个可交互元素，id 不变，可直接用之前的 id）` +
            (siteLine ? '\n\n' + siteLine : '') +
            (frameBlock ? '\n' + frameBlock : '')
          );
        }
        return [
          `增量快照 —— URL: ${mainRes.url}`,
          `新增元素（${newCount} 个，id 仅本次新增的有效）:`,
          parts.join('\n') || '(无)',
          `消失元素: ${goneCount} 个 | 滚动变化: ${mainRes.scrollChanged ? '是' : '否'} | 页高变化: ${mainRes.heightChanged ? '是' : '否'}`,
          '未列出的元素 id 保持不变，可以继续用；需要完整列表时调用 browser_snapshot({mode:"full"})。',
          frameBlock,
          frameIndex,
          siteLine ? '\n' + siteLine : '',
        ]
          .filter((x) => x !== '' && x != null)
          .join('\n');
      }

      const chunks = [];
      if (mainRes.elements) chunks.push(mainRes.elements);
      for (const f of subs) {
        if (!f.result.elements) continue;
        chunks.push(
          String(f.result.elements)
            .split('\n')
            .map((l) => `[frame#${f.frameId}] ${l}`)
            .join('\n')
        );
      }
      const allLines = chunks.length ? chunks.join('\n').split('\n') : [];
      let elementsText = allLines.slice(0, ELEMENT_LINE_CAP).join('\n');
      if (allLines.length > ELEMENT_LINE_CAP) {
        elementsText += `\n（元素过多，只列前 ${ELEMENT_LINE_CAP} 个，共 ${allLines.length} 个）`;
      }

      // 正文摘要优先主 frame；主 frame 是空壳（正文都在 iframe 里）时退到第一个有内容的子 frame
      let bodyText = mainRes.text || '';
      if (!bodyText) bodyText = subs.map((f) => f.result.text).filter(Boolean)[0] || '';

      return [
        `URL: ${mainRes.url}`,
        `标题: ${mainRes.title}`,
        `滚动位置: ${mainRes.scrolled} / 页高 ${mainRes.pageHeight}（视口 ${mainRes.viewportHeight}）`,
        frameBlock,
        frameIndex,
        siteLine,
        '',
        `可交互元素（${allLines.length} 个，id 仅在本次 snapshot 后有效）:`,
        elementsText || '(无)',
        '',
        '正文摘要:',
        bodyText || '(空)',
      ]
        .filter((x) => x !== '' && x != null)
        .join('\n');
    }

    /** 手势动作后等页面反应，再给增量快照（悬停菜单/右键菜单/ESC 关弹窗这类变化模型要马上看到） */
    async function snapshotAfter(tabId, ms) {
      await sleep(ms || 300);
      try {
        return await snapshot('auto');
      } catch (_) {
        return null;
      }
    }

    /** 把模型给的键名/修饰键收敛成页面函数认识的形式 */
    function normalizeKey(raw) {
      const k = String(raw == null ? '' : raw).trim();
      if (!k) throw new Error('缺少 key（要按的键，例如 Enter / Escape / Tab / ArrowDown / a）。');
      const alias = {
        esc: 'Escape', escape: 'Escape', return: 'Enter', enter: 'Enter', tab: 'Tab',
        space: ' ', spacebar: ' ', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
        pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End', backspace: 'Backspace', delete: 'Delete', del: 'Delete',
      };
      const hit = alias[k.toLowerCase()];
      if (hit) return hit;
      if (/^arrow(up|down|left|right)$/i.test(k)) return 'Arrow' + k.slice(5).replace(/^./, (c) => c.toUpperCase());
      return k;
    }
    function normalizeMods(raw) {
      if (!Array.isArray(raw)) return [];
      return raw.map((m) => String(m).toLowerCase()).filter((m) => ['ctrl', 'shift', 'alt', 'meta'].includes(m));
    }

    const tools = [
      {
        name: 'browser_snapshot',
        description:
          '读取当前页面的 URL、标题、可交互元素（带 id）与正文摘要。会逐帧扫描：同源与跨域 iframe 里的元素也会列出，跨域 frame 的元素行带 [frame#N] 前缀。默认增量：同一页面第二次调用只返回新增/消失的元素；mode="full" 强制全量。执行点击/输入前必须先调用它。',
        input_schema: { type: 'object', properties: { mode: { type: 'string', enum: ['auto', 'full', 'delta'] } }, required: [] },
        run: async (input) => snapshot(input && input.mode),
      },
      {
        name: 'browser_click',
        description: '点击 snapshot 返回的某个 id 对应的元素（跨域 iframe 里的元素也可以，会自动路由到它所在的 frame）。提交/支付类按钮会先请求人工确认。',
        input_schema: {
          type: 'object',
          properties: { id: { type: 'string', description: '元素 id，形如 ek3f9_1_12（含快照代号，只对最近一次 snapshot 有效）' }, reason: { type: 'string', description: '一句话说明点击目的' } },
          required: ['id'],
        },
        run: async (input) => {
          const tabId = await currentTabId();
          const r = await callElement(PAGE.clickElement, input.id, [], tabId);
          const where = frameOfElement(input.id); // 取路由之后的值：补过表才不会报一个过期帧号
          await sleep(900);
          const after = await callTab(PAGE.snapshotPage, [0, 'full'], tabId).catch(() => null);
          return `已点击 ${r.tag}「${r.text}」${where != null ? `（frame#${where}）` : ''}${after ? `\n点击后 URL: ${after.url}\n点击后标题: ${after.title}` : ''}`;
        },
      },
      {
        name: 'browser_double_click',
        description:
          '双击 snapshot 返回的某个 id 对应的元素（派发两次 click + 一次 dblclick，等价于连按两下）。用于「双击打开/进入/编辑」这类页面：文件管理、表格单元格、桌面式界面。提交/支付类元素同样会先请求人工确认。',
        input_schema: {
          type: 'object',
          properties: { id: { type: 'string', description: '元素 id，形如 ek3f9_1_12' }, reason: { type: 'string', description: '一句话说明双击目的' } },
          required: ['id'],
        },
        run: async (input) => {
          const tabId = await currentTabId();
          const r = await callElement(PAGE.doubleClickElement, input.id, [], tabId);
          const where = frameOfElement(input.id);
          await sleep(900);
          const after = await callTab(PAGE.snapshotPage, [0, 'full'], tabId).catch(() => null);
          return `已双击 ${r.tag}「${r.text}」${where != null ? `（frame#${where}）` : ''}${after ? `\n双击后 URL: ${after.url}\n双击后标题: ${after.title}` : ''}`;
        },
      },
      {
        name: 'browser_hover',
        description:
          '把鼠标悬停到 snapshot 返回的某个 id 上（触发 hover 菜单、提示、悬停才出现的按钮），并返回悬停后新增的元素。只悬停、不点击。',
        input_schema: {
          type: 'object',
          properties: { id: { type: 'string', description: '元素 id' }, reason: { type: 'string', description: '一句话说明悬停目的' } },
          required: ['id'],
        },
        run: async (input) => {
          const tabId = await currentTabId();
          const r = await callElement(PAGE.mouseGestureElement, input.id, ['hover', {}], tabId);
          const after = await snapshotAfter(tabId, 450);
          return `已悬停 ${r.tag}「${r.text}」${after ? '\n' + String(after).slice(0, 3500) : ''}`;
        },
      },
      {
        name: 'browser_mouse',
        description:
          '鼠标手势（普通点击/双击/拖拽之外）：right_click 右键（页面自定义菜单能收到）、middle_click 中键、long_press 长按、gesture 轨迹（circle 画圈 / line 划线）、wheel 滚轮作用于某个元素。合成事件只对页面自己的监听器生效：浏览器原生右键菜单、原生中键开新标签、原生滚轮滚动都出不来（滚轮只额外滚动最近的可滚动祖先）。右键菜单出现后，菜单项仍用 browser_click 点、照常走审批。',
        input_schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['right_click', 'middle_click', 'long_press', 'gesture', 'wheel'], description: '手势类型' },
            id: { type: 'string', description: '目标元素 id（轨迹手势是起点元素）' },
            holdMs: { type: 'integer', description: 'long_press 按住时长，默认 700ms' },
            shape: { type: 'string', enum: ['circle', 'line'], description: 'gesture 轨迹形状，默认 line' },
            radius: { type: 'integer', description: 'circle 半径像素，默认 40' },
            dx: { type: 'integer', description: 'line 轨迹终点相对起点的横向位移' },
            dy: { type: 'integer', description: 'line 轨迹终点相对起点的纵向位移' },
            deltaX: { type: 'integer', description: 'wheel 横向滚动量' },
            deltaY: { type: 'integer', description: 'wheel 纵向滚动量（正 = 向下）' },
            times: { type: 'integer', description: 'wheel 连续触发次数，默认 1' },
            steps: { type: 'integer', description: '轨迹插值步数，默认 circle 24 / line 12' },
            modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] } },
            reason: { type: 'string' },
          },
          required: ['action', 'id'],
        },
        run: async (input) => {
          const action = String((input && input.action) || '');
          const id = input && input.id;
          if (!id) throw new Error('browser_mouse 需要 id（目标元素）。');
          const ALLOWED = ['right_click', 'middle_click', 'long_press', 'gesture', 'wheel'];
          if (!ALLOWED.includes(action)) throw new Error(`未知的鼠标手势「${action}」；可用：${ALLOWED.join(' / ')}。`);
          const tabId = await currentTabId();
          const mods = normalizeMods(input.modifiers);

          if (action === 'long_press') {
            const holdMs = Math.max(100, Math.min(5000, Math.round(Number(input.holdMs)) || 700));
            await callElement(PAGE.mouseGestureElement, id, ['down', { button: 0, modifiers: mods }], tabId);
            await sleep(holdMs);
            const r = await callElement(PAGE.mouseGestureElement, id, ['up', { button: 0, modifiers: mods }], tabId);
            const after = await snapshotAfter(tabId, 300);
            return `已长按 ${r.tag}「${r.text}」${holdMs}ms${after ? '\n' + String(after).slice(0, 3000) : ''}`;
          }
          if (action === 'wheel') {
            const deltaY = Math.round(Number(input.deltaY) || 0);
            const deltaX = Math.round(Number(input.deltaX) || 0);
            const times = Math.max(1, Math.min(20, Math.round(Number(input.times)) || 1));
            if (!deltaX && !deltaY) throw new Error('wheel 需要非零的 deltaY 或 deltaX。');
            const r = await callElement(PAGE.mouseGestureElement, id, ['wheel', { deltaX, deltaY, times, modifiers: mods }], tabId);
            return `已对 ${r.tag}「${r.text}」滚轮 ${deltaX},${deltaY}px ×${times}${r.scrolled ? `，容器已滚动到 ${r.scrollTop}px` : '（没有可滚动的祖先容器）'}`;
          }
          if (action === 'gesture') {
            const shape = input.shape === 'circle' ? 'circle' : 'line';
            const opts = {
              shape, radius: Math.round(Number(input.radius) || 40), dx: Math.round(Number(input.dx) || 0),
              dy: Math.round(Number(input.dy) || 0), steps: input.steps != null ? Math.round(Number(input.steps)) : null,
              modifiers: mods,
            };
            const r = await callElement(PAGE.mouseGestureElement, id, ['gesture', opts], tabId);
            const after = await snapshotAfter(tabId, 250);
            return `已画${r.shape === 'circle' ? `圈（${r.points} 个点）` : `线（${r.points} 个点，落点 ${r.end.x},${r.end.y}）`}：${r.tag}「${r.text}」${after ? '\n' + String(after).slice(0, 3000) : ''}`;
          }
          // right_click / middle_click
          const r = await callElement(PAGE.mouseGestureElement, id, [action, { modifiers: mods }], tabId);
          const after = await snapshotAfter(tabId, 350);
          return `已${action === 'right_click' ? '右键' : '中键点击'} ${r.tag}「${r.text}」${after ? '\n' + String(after).slice(0, 3500) : ''}`;
        },
      },
      {
        name: 'browser_drag',
        description:
          '按住 from 元素拖到 to 元素，或按 dx/dy 像素偏移拖动（不传 to 时用）。用于滑块、列表排序、画布/地图平移、面板改尺寸这类拖拽。实现是合成 pointer/mouse 事件：原生 HTML5 draggable（图片/文件拖放、dragstart/drop）不生效；依赖 setPointerCapture 的库可能拖不动；from/to 必须在同一个 frame（跨 iframe 不支持）。',
        input_schema: {
          type: 'object',
          properties: {
            from: { type: 'string', description: '起点元素 id' },
            to: { type: 'string', description: '终点元素 id（与 dx/dy 二选一）' },
            dx: { type: 'integer', description: '横向位移像素（不传 to 时用）' },
            dy: { type: 'integer', description: '纵向位移像素（不传 to 时用）' },
            steps: { type: 'integer', description: '中间移动步数，默认 12；越多越接近真人拖拽' },
            modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] }, description: '按住这些修饰键拖动（如列表多选排序）' },
            reason: { type: 'string', description: '一句话说明拖动目的' },
          },
          required: ['from'],
        },
        run: async (input) => {
          const from = input && input.from;
          const to = input && input.to;
          const dx = Math.round(Number(input && input.dx) || 0);
          const dy = Math.round(Number(input && input.dy) || 0);
          if (!from) throw new Error('缺少 from（拖拽起点元素 id）。');
          if (!to && dx === 0 && dy === 0) throw new Error('需要 to（终点元素 id），或非零的 dx / dy 位移。');
          const tabId = await currentTabId();
          const steps = input && input.steps != null ? Math.round(Number(input.steps)) : null;
          const mods = normalizeMods(input && input.modifiers);
          // 页面函数签名固定为 dragElement(fromId, toId, dx, dy, steps, modifiers)：没有 to 时要补一个 null 占位
          const ids = to ? [from, to] : [from];
          const extra = to ? [dx, dy, steps, mods] : [null, dx, dy, steps, mods];
          const r = await callElements(PAGE.dragElement, ids, extra, tabId);
          const where = frameOfElement(from);
          await sleep(500);
          const after = await callTab(PAGE.snapshotPage, [0, 'full'], tabId).catch(() => null);
          const fromLabel = `${r.from.tag}「${r.from.text}」`;
          const toLabel = r.to ? `元素 ${r.to.tag}「${r.to.text}」` : `偏移 ${dx},${dy}px`;
          return `已拖动 ${fromLabel} → ${toLabel}${where != null ? `（frame#${where}）` : ''}（${r.steps} 步，落点 ${r.end.x},${r.end.y}${r.hit ? `，落在 ${r.hit.tag}「${r.hit.text}」上` : ''}）${after ? `\n拖动后 URL: ${after.url}\n拖动后标题: ${after.title}` : ''}`;
        },
      },
      {
        name: 'browser_type',
        description: '向 snapshot 返回的输入框 id 输入文本（覆盖原内容）。submit=true 时回车提交。密码字段会被拒绝。',
        input_schema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            text: { type: 'string' },
            submit: { type: 'boolean', description: '是否回车提交' },
            reason: { type: 'string' },
          },
          required: ['id', 'text'],
        },
        run: async (input) => {
          const tabId = await currentTabId();
          const r = await callElement(PAGE.typeIntoElement, input.id, [input.text, !!input.submit], tabId);
          if (input.submit) { await sleep(1200); await waitForLoad(tabId, 8000); }
          return `已在 ${r.tag} 输入「${r.value}」${input.submit ? '并回车提交' : ''}`;
        },
      },
      {
        name: 'browser_press_key',
        description:
          '在页面上按一个键（keydown/keypress/keyup）：Escape 关弹窗、Enter 确认、Tab 移焦点、方向键选菜单项。默认发给当前焦点元素；给了 id 就先聚焦它。合成按键不会触发浏览器原生的焦点移动和表单提交，只对页面自己的键盘监听生效；给了 id 且该元素是提交类时会先问。',
        input_schema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: '键名：Enter / Escape / Tab / ArrowUp / ArrowDown / a / 1 …' },
            modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] }, description: '同时按住的修饰键' },
            id: { type: 'string', description: '可选：先聚焦这个元素再按键' },
            reason: { type: 'string' },
          },
          required: ['key'],
        },
        run: async (input) => {
          const key = normalizeKey(input && input.key);
          const mods = normalizeMods(input && input.modifiers);
          const tabId = await currentTabId();
          let r;
          if (input && input.id) r = await callElement(PAGE.pressKeyOnElement, input.id, [key, mods], tabId);
          else r = await callTab(PAGE.pressKeyOnElement, [null, key, mods], tabId);
          const after = await snapshotAfter(tabId, 250);
          const combo = (mods.length ? mods.join('+') + '+' : '') + r.key;
          return `已按键 ${combo}（焦点在 ${r.target}${r.label ? `「${r.label}」` : ''}）${after ? '\n' + String(after).slice(0, 2500) : ''}`;
        },
      },
      {
        name: 'browser_select_text',
        description:
          '用 Selection API 选中文字：默认选中元素全部文本；mode="word" 选元素中心处的一个词；mode="range" + to 选中两个元素之间的区间（用来替代做不出来的 Shift+点击选区间）。只改选区、不点击。',
        input_schema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '要选中的元素 id' },
            to: { type: 'string', description: 'mode="range" 时的区间终点元素 id' },
            mode: { type: 'string', enum: ['element', 'word', 'range'], description: '默认：无 to 时 element，有 to 时 range' },
            reason: { type: 'string' },
          },
          required: ['id'],
        },
        run: async (input) => {
          const tabId = await currentTabId();
          const mode = input.mode || (input.to ? 'range' : 'element');
          const r = input.to
            ? await callElements(PAGE.selectTextInElement, [input.id, input.to], [mode], tabId)
            : await callElement(PAGE.selectTextInElement, input.id, [null, mode], tabId);
          return `已选中 ${r.mode}（${r.length} 字）：「${String(r.text).slice(0, 150)}${r.length > 150 ? '…' : ''}」`;
        },
      },
      {
        name: 'browser_scroll',
        description: '滚动页面。dy 为正向下、为负向上，单位像素（一屏约 600-800）。frame 可指定滚哪个内嵌框架（数字取自快照里的 [frame#N]，不填则滚主页面）。',
        input_schema: {
          type: 'object',
          properties: {
            dy: { type: 'integer' },
            frame: { type: 'integer', description: '内嵌框架编号（[frame#N] 里的 N），不填 = 主页面' },
          },
          required: ['dy'],
        },
        run: async (input) => {
          const tabId = await currentTabId();
          const frameId = input && input.frame != null ? Number(input.frame) : null;
          const r = await callTab(PAGE.scrollPage, [input.dy || 600], tabId, frameId);
          await sleep(600);
          return `已滚动 ${input.dy}px${frameId != null ? `（frame#${frameId}）` : ''}（原 ${r.before} / 页高 ${r.pageHeight}）`;
        },
      },
      {
        name: 'browser_list_tabs',
        description: '列出**所有窗口**的标签页（id / 标题 / URL / 是否当前操作目标），按窗口分组并标出哪个窗口是当前聚焦、操作目标在哪个窗口。要操作其他标签页前先调用它拿 id。',
        input_schema: { type: 'object', properties: {}, required: [] },
        run: async () => {
          const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
          if (!wins.length) return '当前没有浏览器窗口';
          const totalTabs = wins.reduce((n, w) => n + ((w.tabs && w.tabs.length) || 0), 0);
          const cur = await currentTabId().catch(() => null);
          const curTab = cur != null ? await chrome.tabs.get(cur).catch(() => null) : null;
          const targetWin = curTab && curTab.windowId != null ? curTab.windowId : null;
          const MAX_WIN = 6;
          const MAX_TABS = 40;
          const blocks = wins.slice(0, MAX_WIN).map((w) => {
            const tabs = (w.tabs || []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
            const head = [
              `窗口 #${w.id}`,
              w.focused ? '当前聚焦' : '',
              w.id === targetWin ? '操作目标在这个窗口' : '',
              `${tabs.length} 个标签页`,
            ].filter(Boolean).join(' · ');
            const lines = tabs.slice(0, MAX_TABS).map((t) => {
              const marks = [];
              if (t.active) marks.push('窗口内活动');
              if (t.id === cur) marks.push('★ 我的操作目标');
              if (t.status && t.status !== 'complete') marks.push('加载中');
              if (t.discarded) marks.push('已休眠');
              const extra = marks.length ? '（' + marks.join('，') + '）' : '';
              return `#${t.id} [第${(t.index ?? 0) + 1}个] ${extra}\n  ${(t.title || '(无标题)').slice(0, 60)}\n  ${String(t.url || '').slice(0, 110) || '(URL 尚未加载)'}`;
            }).join('\n\n');
            const moreTabs = tabs.length > MAX_TABS ? `\n\n（本窗口还有 ${tabs.length - MAX_TABS} 个标签页未列出）` : '';
            return `${head}:\n\n${lines}${moreTabs}`;
          });
          const moreWins = wins.length > MAX_WIN ? `\n\n（另有 ${wins.length - MAX_WIN} 个窗口未列出）` : '';
          return `共 ${wins.length} 个窗口 / ${totalTabs} 个标签页：\n\n` + blocks.join('\n\n---\n\n') + moreWins;
        },
      },
      {
        name: 'browser_switch_tab',
        description: '把操作目标切到另一个标签页（可以跨窗口）。focus=false 表示只在后台接管、不把它激活到前台（只是要读内容时用这个，不要打断用户正在看的页面）。参数给 tabId 或 index 其一；index 默认按当前聚焦窗口解析，可配 windowId 指定窗口（窗口号来自 browser_list_tabs）。',
        input_schema: {
          type: 'object',
          properties: {
            tabId: { type: 'integer', description: '标签页 id（来自 browser_list_tabs）' },
            index: { type: 'integer', description: '从 1 开始的序号' },
            windowId: { type: 'integer', description: '按序号解析时所在的窗口 id，默认取当前聚焦窗口' },
            focus: { type: 'boolean', description: '是否激活到前台（跨窗口时会聚焦那个窗口），默认 true' },
          },
          required: [],
        },
        run: async (input) => {
          let t = null;
          if (input && input.tabId != null) t = await chrome.tabs.get(Number(input.tabId)).catch(() => null);
          else if (input && input.index != null) {
            const winId = input.windowId != null ? Number(input.windowId) : await focusedWindowId();
            const scope = winId != null ? { windowId: winId } : { currentWindow: true };
            const tabs = (await chrome.tabs.query(scope)).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
            t = tabs[Math.max(0, Number(input.index) - 1)] || null;
            if (!t) throw new Error(`窗口 #${winId ?? '(当前)'} 里没有第 ${input.index} 个标签页，先调用 browser_list_tabs 看现有窗口和标签页。`);
          }
          if (!t) throw new Error('找不到该标签页，先调用 browser_list_tabs 看看现有标签页。');
          const focus = !(input && input.focus === false);
          if (focus) {
            await chrome.tabs.update(t.id, { active: true });
            if (t.windowId != null) await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
          }
          targetTabId = t.id;
          // 切过去之后旧页面的快照状态必然失效，主动清掉，避免模型拿旧 id 误操作
          resetFrameMap(t.id);
          await callTab(() => { try { delete globalThis.__dshSnap; delete globalThis.__dshReg; } catch (_) {} return true; }, [], t.id).catch(() => {});
          return `已切换操作目标：${tabLabel(t)}（窗口 #${t.windowId}）${focus ? '（已激活到前台' + (t.windowId != null ? '并聚焦该窗口' : '') + '）' : '（后台接管，用户看到的页面没变）'}\n注意：之前的元素 id 全部失效，请重新 browser_snapshot。`;
        },
      },
      {
        name: 'browser_open_tab',
        description: '新开标签页。background=true 表示后台打开（不抢焦点），之后要 browser_switch_tab 切过去才能操作它。windowId 可指定开在哪个窗口（来自 browser_list_tabs；不给则开在当前聚焦窗口）。',
        input_schema: {
          type: 'object',
          properties: {
            url: { type: 'string' },
            background: { type: 'boolean' },
            windowId: { type: 'integer', description: '目标窗口 id，默认当前聚焦窗口' },
          },
          required: ['url'],
        },
        run: async (input) => {
          let url = String(input.url || '').trim();
          if (!/^https?:\/\//i.test(url)) url = 'https://' + url.replace(/^\/+/, '');
          const bg = !!input.background;
          const winId = input && input.windowId != null ? Number(input.windowId) : undefined;
          resetFrameMap(null);
          let t = await chrome.tabs.create({ url, active: !bg, ...(winId != null ? { windowId: winId } : {}) });
          if (!bg && t && t.id != null) targetTabId = t.id;
          // 等页面真正加载完再回报，否则模型会看到「(无标题)」误判成打开失败
          const loaded = t && t.id != null ? await waitForLoad(t.id, 12000) : t;
          if (loaded) t = loaded;
          const note = t && t.status !== 'complete' ? '\n（仍在加载，稍后可用 browser_list_tabs 复查）' : '';
          return `已${bg ? '后台' : '前台'}打开：${tabLabel(t)}（窗口 #${t && t.windowId}）${bg ? '\n（在后台，要操作它请先 browser_switch_tab）' : '\n（已设为操作目标，可直接 snapshot）'}${note}`;
        },
      },
      {
        name: 'browser_close_tab',
        description: '关闭标签页。不给 id 就关掉当前操作目标。',
        input_schema: { type: 'object', properties: { tabId: { type: 'integer' } }, required: [] },
        run: async (input) => {
          const id = input && input.tabId != null ? Number(input.tabId) : await currentTabId();
          const t = await chrome.tabs.get(id).catch(() => null);
          if (!t) throw new Error('找不到该标签页');
          const winId = t.windowId;
          await chrome.tabs.remove(id);
          const wasTarget = targetTabId === id;
          if (wasTarget) { targetTabId = null; resetFrameMap(null); }
          const winGone = winId != null && !(await chrome.windows.get(winId).catch(() => null));
          return `已关闭：${tabLabel(t)}（窗口 #${winId}）${wasTarget ? '\n（操作目标已交还给浏览器活动标签）' : ''}${winGone ? '\n（该窗口的最后一个标签页，窗口已一并关闭）' : ''}`;
        },
      },
      {
        name: 'browser_navigate',
        description: '在当前标签页打开一个 URL。',
        input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
        run: async (input) => {
          const tabId = await currentTabId();
          let url = String(input.url || '').trim();
          if (!/^https?:\/\//i.test(url)) url = 'https://' + url.replace(/^\/+/, '');
          await chrome.tabs.update(tabId, { url });
          resetFrameMap(tabId); // 新页面的 frameId 全变了，旧的路由表必须作废
          const tab = await waitForLoad(tabId);
          return `已打开 ${url}\n状态: ${tab ? tab.status : '未知'}\n标题: ${tab ? tab.title : ''}`;
        },
      },
      {
        name: 'video_transcript',
        description:
          '取 YouTube 视频的逐字稿（带时间戳），用于总结、问答、摘录某一段。有字幕就用字幕（零成本，行为不变）；没有字幕时，配了后端会取 googlevideo 直链走语音转写（ASR），没配后端会明确报「需要后端但未配置」。返回按时间顺序的分段，可用 offset/limit 翻页，并标明来源（caption / asr）。直链取流失败时（如后端报 Network is unreachable / 403）会自动改为扩展侧取音频（≤60MB）上传后端转写；超限或仍失败会如实说明。',
        input_schema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'YouTube 链接（watch / youtu.be / shorts / embed）或 11 位视频 id' },
            lang: { type: 'string', description: '语言优先级，逗号分隔（如 "zh,en"）；默认 auto = 跟 YouTube 的原语言默认轨（没有则手工字幕优先、再退自动字幕）' },
            strict: { type: 'boolean', description: 'true = 只要指定语言，找不到就报错，不回退英文/其他语言' },
            forceDirect: { type: 'boolean', description: 'true = 忽略「后端无法直连 YouTube」的 24h 记忆，仍先试直链投递（失败会刷新记录）；默认 false' },
            offset: { type: 'integer', description: '从第几段开始，默认 0' },
            limit: { type: 'integer', description: '最多返回多少段，默认 120，上限 400' },
          },
          required: ['url'],
        },
        run: async (input, ctx) => {
          const cap = await captureYouTube(input);
          // 字幕轨在、正文空：显式取字幕的工具**必须抛错**（它承诺的是逐字稿，不是素材笔记），
          // 文案与笔记里的「逐字稿未取到：…」同源，避免两套说法。
          // std: STD-004 | RFC 2119/8174 | 拿不到就报错，不用空内容冒充成功
          if (cap && cap.captionEmpty) throw new Error(cap.captionEmptyReason || CAPTION_EMPTY_REASON);
          let segsAll = cap.segments;
          let origin = 'caption';
          let recInfo = null;
          if (!segsAll.length) {
            // 无字幕：按三态决定 ASR / 跳过 / 未配置；失败必须可归因（A4）
            const tr = await resolveYouTubeTranscript(input, cap, ctx);
            if (tr && tr.unconfigured) throw new Error(VIDEO.errorText('asr-unconfigured'));
            if (tr && tr.skipped) throw new Error(VIDEO.errorText('transcript-skipped'));
            if (!tr || !tr.ok) throw new Error((tr && tr.reason) || VIDEO.errorText('transcript-empty'));
            segsAll = tr.segments;
            origin = 'asr';
            recInfo = tr.recording || null;
          }
          const offset = Math.max(0, Math.floor(Number(input && input.offset) || 0));
          const limit = Math.min(400, Math.max(1, Math.floor(Number(input && input.limit) || 120)));
          const segs = segsAll.slice(offset, offset + limit);
          const lines = [];
          lines.push(
            `标题：${cap.title || '(无)'}${cap.channel ? ' · 频道：' + cap.channel : ''}${cap.durationText ? ' · 时长：' + cap.durationText : ''}`,
          );
          if (origin === 'caption') {
            const fb = cap.picked && cap.picked.fallback !== 'none' ? `（请求 ${cap.picked.requested}，已回退到 ${cap.picked.track.lang}）` : '';
            lines.push(`字幕：${VIDEO.describeTrack(cap.picked && cap.picked.track)} · 共 ${segsAll.length} 段${fb}`);
            if (cap.tracks.length > 1) lines.push(`可用字幕：${cap.tracks.map(VIDEO.describeTrack).join('，')}`);
            lines.push('来源：caption');
          } else {
            lines.push(`逐字稿：共 ${segsAll.length} 段`);
            // 录音兜底是实时成本：必须在工具输出里如实写，不能只说「asr」
            lines.push(recInfo
              ? `来源：录音转写（实时 ${Math.max(1, Math.round(Number(recInfo.seconds) || 0))} 秒 · 标签页录音）`
              : '来源：asr');
          }
          lines.push(`—— 第 ${offset + 1}–${Math.min(offset + limit, segsAll.length)} 段 ——`);
          for (const s of segs) lines.push(`[${VIDEO.formatTime(s.start)}] ${s.text}`);
          if (offset + limit < segsAll.length) {
            lines.push(`（还有 ${segsAll.length - offset - limit} 段，用 offset=${offset + limit} 继续）`);
          }
          return lines.join('\n');
        },
      },
      {
        name: 'video_note',
        description:
          '把 YouTube 视频整理成 Obsidian 风格 Markdown 笔记（YAML frontmatter + 逐段时间戳 + 描述 + 封面/章节），并下载成 .md 文件。默认交付「学习笔记」素材：有字幕用字幕；无字幕时配了后端会自动走 ASR（约 30 秒/4 分钟视频）。`transcript` / `ocr` 未传 = auto：设置里配了后端 token 就自动带（有字幕时 transcript 仍用字幕），没配就零外发、只在笔记里写一行提醒；传 false 强制关、true 强制开。`ocr` 成功时追加 `## 画面文字` 与 `## 截图`（最多列 20 张，约 10–20 秒）。失败不编内容，原因写进笔记。直链取流失败时（如后端报 Network is unreachable / 403）会自动改为扩展侧取音频（≤60MB）上传后端转写；超限或仍失败会如实说明。',
        input_schema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'YouTube 链接或 11 位视频 id' },
            lang: { type: 'string', description: '语言优先级，逗号分隔（如 "zh,en"）；默认 auto = 原语言默认轨' },
            strict: { type: 'boolean', description: 'true = 找不到指定语言就报错，不回退' },
            forceDirect: { type: 'boolean', description: 'true = 忽略「后端无法直连 YouTube」的 24h 记忆，仍先试直链投递（失败会刷新记录）；默认 false' },
            title: { type: 'string', description: '覆盖笔记标题与文件名（默认用视频标题）' },
            folder: NOTE_FOLDER_PROP,
            tags: NOTE_TAGS_PROP,
            transcript: { type: 'boolean', description: '逐字稿三态：不传 = auto（配了后端且无字幕时才走 ASR），false = 强制关（仍保留字幕），true = 强制开' },
            ocr: { type: 'boolean', description: '画面文字三态：不传 = auto（配了后端就抽帧），false = 强制关，true = 强制开（未配置会报原因）' },
            ocrMaxFrames: { type: 'integer', description: '画面 OCR 最多抽多少帧：默认 40，夹 1–80' },
          },
          required: ['url', 'tags'],
        },
        run: async (input, ctx) => {
          const cap = await captureYouTube(input);
          // 两个增强串行；失败只记 reason，绝不中断笔记（与 B 站同口径）
          const tr = await resolveYouTubeTranscript(input, cap, ctx);
          const ocr = await resolveYouTubeOcr(input, cap, ctx);
          const cover = await probeCover(cap.videoId);
          const chapters = VIDEO.parseChapters(cap.chaptersRaw);
          const title = String((input && input.title) || cap.title || `YouTube ${cap.videoId}`).trim();
          const md = VIDEO.buildNote({
            title,
            channel: cap.channel,
            videoId: cap.videoId,
            url: cap.url,
            lang: (cap.picked && cap.picked.track.lang) || (tr && tr.language) || '',
            requestedLang: cap.picked && cap.picked.requested,
            captionType: cap.captionType,
            duration: cap.durationText,
            uploadDate: cap.uploadDate,
            description: cap.description,
            segments: cap.segments,
            fetchedAt: new Date().toISOString().slice(0, 10),
            source: 'youtube-captions',
            // 字幕正文空：buildNote 走「## 逐字稿 / 逐字稿未取到：<原因>」（与 ASR 失败同一条路径）
            // std: STD-004 | RFC 2119/8174 | 有字幕轨但取不到正文，也要如实写原因，不整篇失败
            captionEmpty: cap.captionEmpty === true,
            captionEmptyReason: cap.captionEmptyReason || '',
            cover: cover,
            channelId: cap.channelId,
            chapters: chapters,
            transcript: tr || undefined,
            ocr: ocr || undefined,
          });
          const name = VIDEO.fileName(title, cap.videoId);
          // 自动入库（AC3）：先下载，再写笔记库；入库结果只作结果行后缀
          // std: STD-099 | Chrome 下载契约（saveNote 宿主回调）| 调用顺序固定 saveNote(content, filename, meta)，单文件下载
          const persisted = await persistNote(md, name, {
            source: 'youtube',
            folder: input && input.folder,
            tags: input && input.tags,
          });
          const fb = cap.picked && cap.picked.fallback !== 'none' ? `（请求 ${cap.picked.requested}，已回退）` : '';
          const trLine = !tr ? ''
            : tr.unconfigured ? ` · 逐字稿：${VIDEO.TRANSCRIPT_UNCONFIGURED_NOTE.replace(/^逐字稿：/, '')}`
              : tr.skipped ? ''
                : tr.ok ? ` · 逐字稿：${transcriptCount(tr)} 段${tr.recording ? `（录音转写 · 实时 ${Math.max(1, Math.round(Number(tr.recording.seconds) || 0))} 秒）` : ''}`
                  : ` · 逐字稿未取到：${safeText(tr.reason, 60)}`;
          const ocrLine = !ocr ? ''
            : ocr.unconfigured ? ` · ${VIDEO.OCR_UNCONFIGURED_NOTE}`
              : ocr.ok ? ` · 画面文字：${ocr.segments.length} 段 · 截图 ${ocr.screenshots.length} 张`
                : ` · 画面文字未取到：${safeText(ocr.reason, 60)}`;
          // AC2：两项都取不到时首行加警示（既有第二行起逐字节不变）
          return withVideoTextWarning([
            `${saveNote ? `已保存笔记：${name}` : `笔记已生成但未落盘（宿主没提供下载回调）：${name}`}${noteSuffix(persisted)}`,
            `语言：${VIDEO.describeTrack(cap.picked && cap.picked.track)}${fb} · 分段：${VIDEO.segmentCountOf({ segments: cap.segments, transcript: tr || undefined })} · 字符：${md.length}${trLine}${ocrLine}`,
            '',
            '预览（前 900 字符）：',
            md.slice(0, 900),
          ], videoTextMissing({ hasCaption: cap.segments.length > 0, transcript: tr, ocr: ocr })).join('\n');
        },
      },
      {
        name: 'tab_record',
        description: '录制当前标签页里 <video> 正在播放的声音（页面内 video.captureStream() + MediaRecorder，**无需任何授权**，不用 tabCapture），这是与站点/出口无关的取音频方式：YouTube 的 blob: MSE、抖音没有 play_addr 的 SSR 页都适用。实时 1x —— 录 N 秒就要等 N 秒；rate 最高 2（2 倍速播放，音高会变、转写质量略降）。要求页面里有正在播放且带音轨的 <video>；录之前会自动解除元素静音（element.muted=false），结束后把 muted / playbackRate / 暂停状态恢复原值。fromStart=true 时先把播放进度归零再开始（从视频开头录；默认 false，不动你当前播放位置）。音频只在内存里分片回传，不落盘。',
        input_schema: {
          type: 'object',
          properties: {
            tabId: { type: 'integer', description: '要录的标签页 id，默认当前操作目标' },
            maxSeconds: { type: 'integer', description: '最多录多少秒：默认按视频时长（最长 18000 = 5 小时），显式夹 1–18000；与 douyin_transcript 同一套夹取规则（DOUYIN.clampRecordSeconds）' },
            rate: { type: 'number', description: '播放倍速：默认 1，夹 1–2' },
            fromStart: { type: 'boolean', description: '是否从 0 秒开始录：默认 false（保留当前播放位置）；从头录时先 seek 到 0 再播放' },
          },
          required: [],
        },
        run: async (input) => {
          const rec = await recordTabAudio(input);
          const kb = Math.max(1, Math.round(rec.bytes / 1024));
          return `已录制 ${rec.seconds} 秒 · ${kb} KB · ${rec.mime || 'audio/webm'}`;
        },
      },

      // ── 页面取数 / 自检 / 自读源码（P0：不再让用户粘 console 脚本或贴源码）─────────
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 页面请求只允许同源；诊断不输出凭据值（token 只报是否配置）
      {
        name: 'page_request',
        description: '在当前页面同源发一个 HTTP 请求（复用页面自己的登录态），返回状态码、内容类型与响应体。用于读取只在接口响应里出现、DOM/SSR 拿不到的数据。只允许同源；GET/HEAD 以外的写操作会走「提交类」审批。',
        input_schema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '同源地址，相对路径也可以（如 /aweme/v1/web/…）' },
            method: { type: 'string', description: 'HTTP 方法，默认 GET（只允许 GET/HEAD/POST/PUT/PATCH/DELETE）' },
            headers: { type: 'object', description: '额外请求头（cookie / host / content-length 会被剔除）' },
            body: { type: 'string', description: '请求体（仅非 GET/HEAD 时发送，最长 64KB）' },
            maxBytes: { type: 'integer', description: '最多读取多少字节，默认 262144，夹 1024–1048576' },
          },
          required: ['url'],
        },
        run: async (input) => {
          const url = String((input && input.url) || '').trim();
          if (!url) throw new Error('page_request 需要 url。');
          const method = String((input && input.method) || 'GET').toUpperCase();
          const headers = input && input.headers && typeof input.headers === 'object' && !Array.isArray(input.headers)
            ? input.headers : null;
          const body = input && input.body != null ? String(input.body) : null;
          const maxBytes = Number(input && input.maxBytes) || 262144;
          const tabId = await currentTabId();
          const r = await callTab(PAGE.pageRequest, [url, method, headers, body, maxBytes], tabId, null, { world: 'MAIN' });
          const head = `HTTP ${r.status} · ${r.contentType || '未知类型'} · ${r.chars} 字符${r.truncated ? '（已截断）' : ''}`;
          let text = '';
          if (r.text === '' && r.json !== null && r.json !== undefined) {
            try { text = JSON.stringify(r.json, null, 2); } catch (_) { text = String(r.text || ''); }
          } else {
            text = String(r.text || '');
          }
          if (text.length > 12000) {
            text = text.slice(0, 12000) + `\n…（已截断，共 ${text.length} 字符；用更小的 maxBytes / 更具体的接口范围，或 page_probe 读页面全局）`;
          }
          return [head, '', text].join('\n');
        },
      },
      {
        name: 'page_probe',
        description: '按点分路径读取当前页面 window 上的公开数据（例如 _ROUTER_DATA、__INIT_PROPS、ytcfg）。不 eval、只读；限深度 3、单值 400 字符、总量 8KB。用于拿页面内嵌的初始状态。',
        input_schema: {
          type: 'object',
          properties: {
            paths: { type: 'array', items: { type: 'string' }, description: '要读的路径（最多 20 条，如 ["_ROUTER_DATA","ytcfg.data_"]）' },
          },
          required: ['paths'],
        },
        run: async (input) => {
          const paths = Array.isArray(input && input.paths) ? input.paths : null;
          if (!paths || !paths.length) throw new Error('page_probe 需要 paths（字符串数组，例如 ["_ROUTER_DATA"]）。');
          const tabId = await currentTabId();
          const r = await callTab(PAGE.pageProbe, [paths], tabId, null, { world: 'MAIN' });
          const values = (r && r.values) || {};
          const lines = [];
          for (const p of paths) {
            const key = String(p);
            let s;
            try { s = JSON.stringify(values[key]); } catch (_) { s = String(values[key]); }
            lines.push(`${key} = ${s === undefined ? 'undefined' : s}`);
          }
          if (values.__truncated) lines.push('（内容过大已截断：缩小 paths 范围再取）');
          let out = lines.join('\n');
          if (out.length > 8000) out = out.slice(0, 8000) + '\n…（已截断）';
          return out;
        },
      },
      {
        name: 'page_wait',
        description: '等页面条件成立再继续（元素出现 / 正文包含某段文字 / 页面全局某路径为真值），默认最多等 8 秒、每 250ms 查一次；满足立即返回，超时给中文说明（说清还在等什么）。expr 只接受 page_probe 风格的点分路径（如 ytcfg.data_ / _ROUTER_DATA.loaderData），不支持任意表达式或函数——要跑代码请用 page_request 或开发者模式的 devtools_eval。',
        input_schema: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'CSS 选择器（如 main article、#app）；与 text / expr 至少给一个' },
            text: { type: 'string', description: '正文里必须出现的文字（子串匹配）' },
            expr: { type: 'string', description: '页面全局的点分路径，读到真值才算满足（如 ytcfg、_ROUTER_DATA.loaderData）；不支持表达式' },
            timeoutMs: { type: 'integer', description: '最多等多久（毫秒）：默认 8000，夹 100–60000' },
            pollMs: { type: 'integer', description: '轮询间隔（毫秒）：默认 250，夹 50–2000；MutationObserver 会提前唤醒，不必调太小' },
          },
          required: [],
        },
        run: async (input) => {
          const sel = String((input && input.selector) || '').trim();
          const text = input && input.text != null ? String(input.text) : '';
          let expr = String((input && input.expr) || '').trim();
          if (!sel && !text && !expr) throw new Error('page_wait 需要 selector / text / expr 至少一个条件。');
          // expr 只支持「点分路径读值」：这里就把表达式/函数挡在门外，避免变成页面里的任意代码执行
          // std: STD-006 | OWASP Top 10 2021 A03 | 不 eval、不 new Function；只按路径读 window 上的值
          if (expr) {
            const p = expr.indexOf('window.') === 0 ? expr.slice(7) : expr;
            if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(p)) {
              throw new Error('expr 只支持点分路径读值（例如 ytcfg.data_ / _ROUTER_DATA.loaderData），不支持表达式、函数、括号或 new Function。要跑代码请用 page_request，或开发者模式下的 devtools_eval。');
            }
            expr = p;
          }
          const timeoutMs = Math.max(100, Math.min(60000, Math.round(Number(input && input.timeoutMs)) || 8000));
          const pollMs = Math.max(50, Math.min(2000, Math.round(Number(input && input.pollMs)) || 250));
          const tabId = await currentTabId();
          // expr 读的是页面 window：必须注入 MAIN 世界；纯 selector/text 留在隔离世界（兼容旧 Chrome）
          const opts = expr ? { world: 'MAIN' } : undefined;
          const r = await callTab(PAGE.waitForPage, [sel, text, expr, timeoutMs, pollMs], tabId, null, opts);
          if (r && r.ok) return `条件已满足（等了 ${r.waitedMs}ms）。`;
          const why = (r && r.reason) || '未知原因';
          return `没等到（等了 ${(r && r.waitedMs) || timeoutMs}ms）：${why}\n下一步：确认页面已加载 / 选择器没写错；需要读接口数据可用 page_request，需要看整页结构用 browser_snapshot。`;
        },
      },
      {
        name: 'page_dom',
        description: '把某个区域的 DOM 压成缩进文本（tag#id.class [attr=…] "直接文本"），跳过 script/style 等噪音，按 maxChars 截断、按 maxDepth 限深。比 browser_snapshot 轻、比整页 innerText 有结构，适合确认「某个容器里到底有什么」。只读。',
        input_schema: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: '要导出的根元素 CSS 选择器（如 main、#app、article）' },
            maxChars: { type: 'integer', description: '最多返回多少字符：默认 6000，夹 200–20000' },
            maxDepth: { type: 'integer', description: '最多展开几层：默认 6，夹 1–20' },
          },
          required: ['selector'],
        },
        run: async (input) => {
          const selector = String((input && input.selector) || '').trim();
          if (!selector) throw new Error('page_dom 需要 selector（例如 "main"、"#app"、"article"）。');
          const maxChars = Math.max(200, Math.min(20000, Math.round(Number(input && input.maxChars)) || 6000));
          const maxDepth = Math.max(1, Math.min(20, Math.round(Number(input && input.maxDepth)) || 6));
          const tabId = await currentTabId();
          const r = await callTab(PAGE.domSnapshot, [selector, maxChars, maxDepth], tabId);
          if (!r || r.ok !== true) throw new Error((r && r.reason) || '没读到 DOM（页面可能正在加载，稍后再试）。');
          const body = String(r.text || '');
          const clipped = body.length > 12000 ? body.slice(0, 12000) + '\n…（宿主侧再截断到 12000 字符）' : body;
          return [`DOM：${r.lines} 行 · ${r.chars} 字符${r.truncated ? '（页面侧已截断）' : ''}`, '', clipped].join('\n');
        },
      },
      {
        name: 'self_diag',
        description: '自检：版本、权限、DevTools 桥与开发者模式、当前设置（token 只显示已配置/未配置）、后端健康、播放直链白名单、当前标签页、页面注入是否可用。用户说「取不到数据 / 不知道哪里不对」时先跑它，别让用户截图或贴配置。',
        input_schema: { type: 'object', properties: {}, required: [] },
        run: async () => (await diagLines()).join('\n'),
      },
      {
        name: 'source_read',
        description: '只读读取扩展自己的源码（lib/ 与 skills/ 下的相对路径，或 manifest.json / sidepanel.html / sidepanel.js / background.js），按 offset/limit 分段返回。用户问「这个功能怎么实现的 / 某段文案在哪」时用它，不需要用户贴源码。',
        input_schema: {
          type: 'object',
          properties: {
            file: { type: 'string', description: '相对路径，如 lib/douyin.js、skills/douyin-to-markdown.md、sidepanel.js' },
            offset: { type: 'integer', description: '起始字符偏移，默认 0' },
            limit: { type: 'integer', description: '返回多少字符，默认 4000，夹 200–20000' },
          },
          required: ['file'],
        },
        run: async (input) => {
          const file = String((input && input.file) || '').trim().replace(/\\/g, '/');
          if (!file) throw new Error('source_read 需要 file。');
          if (/^[a-z][a-z0-9+.-]*:/i.test(file) || file.indexOf('..') >= 0 || file.charAt(0) === '/') {
            throw new Error('不允许的路径：只接受扩展内相对路径（lib/… 或 skills/…），不能含 ..、不能是绝对路径或带 scheme。');
          }
          const bare = ['manifest.json', 'sidepanel.html', 'sidepanel.js', 'background.js'];
          if (!(/^lib\//.test(file) || /^skills\//.test(file) || bare.indexOf(file) >= 0)) {
            throw new Error('不允许的路径：只允许 lib/…、skills/…，或 manifest.json / sidepanel.html / sidepanel.js / background.js。');
          }
          const res = await fetch(chrome.runtime.getURL(file));
          if (!res.ok) throw new Error(`读不到 ${file}（HTTP ${res.status}）。`);
          const text = await res.text();
          const total = text.length;
          const offRaw = Number(input && input.offset);
          const offset = Number.isFinite(offRaw) && offRaw > 0 ? Math.floor(offRaw) : 0;
          const limRaw = Number(input && input.limit);
          const limit = Number.isFinite(limRaw) ? Math.min(20000, Math.max(200, Math.floor(limRaw))) : 4000;
          const start = Math.min(offset, total);
          const slice = text.slice(start, start + limit);
          const remain = total - (start + slice.length);
          const head = `文件：${file}（共 ${total} 字符）`;
          const tail = remain > 0 ? `\n\n还有 ${remain} 字符，用 offset=${start + slice.length} 继续` : '';
          return `${head}\n\n${slice}${tail}`;
        },
      },
    ];

    /**
     * 后端健康探测：先 `/healthz`，404/405 再退 `/health`（每个端点 6 秒超时）。
     * 两者都 404/405 → SKIP：后端**可达**，只是没提供健康检查端点 —— 不是服务不可用。
     * 返回 { state: 'PASS'|'FAIL'|'SKIP', text }；不抛。
     * std: STD-158 | RFC 9110（2022）| 404/405 = 端点不存在；401/403 = 认证问题；0 = 连不上
     * std: STD-004 | RFC 2119/8174 | 「可达但没端点」不得表述成后端不可用（不降级为 FAIL）
     */
    async function probeHealth(base) {
      const b = String(base || '');
      if (!b) return { state: 'SKIP', text: '地址不合法' };
      if (typeof fetch !== 'function') return { state: 'SKIP', text: '当前环境没有 fetch' };
      const fetchOnce = async (u) => {
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 6000) : null;
        // 用 GET 而不是 HEAD：实测 douyin-helper 的 /healthz 只挂了 GET，HEAD 直接 405，
        // 按「405 → 试下一个端点」的规则会把一个有健康检查的后端误报成「没有端点」。
        // 不读 body（连接关闭即止），所以 GET 不会拖大流量。
        const init = { method: 'GET', credentials: 'omit' };
        if (ctrl) init.signal = ctrl.signal;
        try {
          return await fetch(u, init);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const paths = ['/healthz', '/health'];
      let healthzStatus = 0;
      for (const p of paths) {
        let res;
        try {
          res = await fetchOnce(b + p);
        } catch (e) {
          // 连不上 / 超时：换端点也一样，直接 FAIL（不是「没有端点」）
          const name = String((e && e.name) || '');
          const msg = String((e && e.message) || e);
          const timedOut = /abort/i.test(name) || /abort|timeout/i.test(msg);
          return { state: 'FAIL', text: timedOut ? '超时（6 秒没有响应）' : '连不上' };
        }
        const status = Number(res && res.status) || 0;
        if (p === '/healthz') healthzStatus = status;
        if (status === 404 || status === 405) continue; // 这个端点不存在 → 试下一个
        if (status === 401 || status === 403) return { state: 'FAIL', text: `HTTP ${status}（token 可能不对）` };
        if (res && res.ok) return { state: 'PASS', text: `HTTP ${status}（${p}）` };
        return { state: 'FAIL', text: `HTTP ${status || '未知'}（${p}）` };
      }
      return { state: 'SKIP', text: `后端可达，但未提供健康检查端点（/healthz ${healthzStatus || 404}）` };
    }

    /**
     * 最近错误「按类型计数」（统一失败语义，见 lib/errors.js#summary）。
     * 不抛：ERRCAT 没加载 / 日志不可用都给一行可读的兜底。
     */
    function errSummaryLines() {
      let rows = [];
      try {
        rows = (DEBUGLOG && typeof DEBUGLOG.list === 'function' ? DEBUGLOG.list({ level: 'error', limit: 50 }) : []) || [];
      } catch (_) { rows = []; }
      if (typeof ERRCAT !== 'undefined' && ERRCAT && typeof ERRCAT.summary === 'function') {
        try { return ERRCAT.summary(rows); } catch (_) {}
      }
      return ['最近错误（按类型计数）：lib/errors.js 未加载'];
    }

    /**
     * 自检摘要（self_diag 与 debug_export 共用同一份口径）。
     * 不抛：每一项失败都变成一行可读的中文原因。
     * opts.withErrors === false → 不追加「最近错误按类型计数」（debug_export 单独放末尾）。
     */
    async function diagLines(opts) {
      const o = opts || {};
      const lines = [];
      let version = '未知';
      try { version = String((chrome.runtime.getManifest() || {}).version || '未知'); } catch (_) {}
      lines.push(`版本：${version}`);
      let perms = [];
      try {
        const all = chrome.permissions && chrome.permissions.getAll ? await chrome.permissions.getAll() : null;
        perms = (all && Array.isArray(all.permissions)) ? all.permissions : [];
      } catch (_) {}
      lines.push(`权限：${perms.length ? perms.join(', ') : '（读不到）'}`);
      const cdpOk = !!(CDP && typeof CDP.available === 'function' && CDP.available());
      lines.push(`DevTools 桥：${CDP ? (cdpOk ? '可用' : '不可用（缺少 debugger 权限或浏览器版本低于 116）') : '未加载 lib/cdp.js'}`);
      let devMode = false;
      try { devMode = !!getDeveloperMode(); } catch (_) {}
      lines.push(`开发者模式：${devMode ? '已开启' : '未开启（在侧栏 ⚙ 设置里勾选后可启用 devtools_* / debug_* 工具）'}`);
      let settings = {};
      try { settings = getSettings() || {}; } catch (_) {}
      lines.push(`模型：${settings.model || '未设置'} · 模式：${settings.mode || '未设置'} · 抖音 token：${settings.douyinToken ? '已配置' : '未配置'}`);
      // 后端健康：只在配了地址与 token 时探测（先 /healthz，404/405 再 /health）；任何分支都不抛
      let health = '未配置后端（跳过）';
      if (settings.douyinBackend && settings.douyinToken) {
        const base = (DOUYIN && DOUYIN.normalizeBase)
          ? (DOUYIN.normalizeBase(settings.douyinBackend) || '')
          : String(settings.douyinBackend).replace(/\/+$/, '');
        const probe = await probeHealth(base);
        health = probe.state === 'PASS' ? `可达（${probe.text}）` : `${probe.state}：${probe.text}`;
      }
      lines.push(`后端健康：${health}`);
      lines.push(`播放直链白名单：${DOUYIN && DOUYIN.PLAY_HOST_SUFFIXES ? DOUYIN.PLAY_HOST_SUFFIXES.join(', ') : '（未加载 lib/douyin.js）'}`);
      try {
        const tabId = await currentTabId();
        const tab = await chrome.tabs.get(tabId);
        lines.push(`当前标签页：${(tab && tab.url) || '（无 URL）'} · ${(tab && tab.title) || '（无标题）'}`);
      } catch (e) {
        lines.push('当前标签页：读取失败（' + String((e && e.message) || e).split('\n')[0] + '）');
      }
      try {
        await callTab(PAGE.snapshotPage, [1, 'auto']);
        lines.push('页面注入：可用');
      } catch (e) {
        lines.push('页面注入：失败（' + String((e && e.message) || e).split('\n')[0] + '）');
      }
      // B5：日志摘要（内存 / 持久化 / 最近错误）+ DevTools 接管状态
      // 有这两行，用户说「取不到数据」时先跑 self_diag 就能看到「最近有没有错、桥占着哪个 tab」
      if (DEBUGLOG && typeof DEBUGLOG.stats === 'function') {
        let st = { mem: 0, persisted: 0 };
        let errs = [];
        try { st = DEBUGLOG.stats() || st; } catch (_) {}
        try { errs = DEBUGLOG.list({ level: 'error', limit: 5 }) || []; } catch (_) { errs = []; }
        lines.push(`日志：${st.mem || 0} 条（内存）/ ${st.persisted || 0} 条（持久化）· 最近错误 ${errs.length} 条`);
        for (const e of errs) {
          let hhmmss = '';
          try { hhmmss = new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false }); } catch (_) {}
          lines.push(`  · ${hhmmss} ${e.kind} ${String(e.text || '').slice(0, 120)}`);
        }
      } else {
        lines.push('日志：未加载 lib/debug-log.js（调试日志不可用）');
      }
      let attached = null;
      try { attached = CDP && typeof CDP.attachedTab === 'function' ? CDP.attachedTab() : null; } catch (_) { attached = null; }
      if (attached != null) {
        let remain = 0;
        try { remain = typeof CDP.idleRemainingMs === 'function' ? CDP.idleRemainingMs() : 0; } catch (_) { remain = 0; }
        lines.push(`DevTools 桥：已接管 tab ${attached}（剩余 ${Math.max(0, Math.ceil((Number(remain) || 0) / 1000))}s）`);
      } else {
        lines.push('DevTools 桥：未接管任何标签页');
      }
      // 直连记忆：一眼看出「会不会先浪费 20–60s 试直链」
      try {
        const at = await readYtNoEgressAt();
        if (!at) lines.push('YouTube 直连：可用');
        else if (ytNoEgressActive(at)) {
          let when = '';
          try { when = new Date(at).toLocaleString('zh-CN', { hour12: false }); } catch (_) { when = String(at); }
          lines.push(`YouTube 直连：最近失败于 ${when}（24h 内走上传）`);
        } else {
          lines.push('YouTube 直连：未知（上次失败已超 24h，会先试直链）');
        }
      } catch (_) {
        lines.push('YouTube 直连：未知');
      }
      // 统一失败语义收口：最近错误按类型计数（config / site / network / permission / content / unknown）
      // 用户说「取不到数据」时，这一行就能区分「该改配置」还是「该换网络」。
      if (o.withErrors !== false) {
        for (const l of errSummaryLines()) lines.push(l);
      }
      return lines;
    }

    /**
     * 调试 / 交互工具（B3/B4 的一部分）：**独立数组**，不进 tools。
     * 侧栏只在「开发者模式」开启时把 debugTools 接进工具列表（见 sidepanel.js#buildTools），
     * 所以基础工具数不受影响；每个 run 里再校验一次开发者模式（防直接调用绕过）。
     * 只读 + 本机：日志只在本机内存/本机 storage，导出走既有 saveNote 下载回调。
     */
    const debugTools = [
      {
        name: 'debug_log',
        description: '【开发者模式】读本机调试日志（工具调用 / HTTP / 页面注入 / CDP / 入队），按时间倒序。日志已脱敏：token、authorization、cookie、URL query 都不会出现。用 kind / level / sinceSec 过滤缩小范围。',
        input_schema: {
          type: 'object',
          properties: {
            limit: { type: 'integer', description: '最多多少条，默认 50，夹 1–300' },
            kind: { type: 'string', enum: ['tool', 'http', 'page', 'cdp', 'note', 'mark', 'error'], description: '只看某一类' },
            level: { type: 'string', enum: ['info', 'warn', 'error'], description: '只看某一级别' },
            sinceSec: { type: 'integer', description: '只看最近多少秒（例如 60 = 最近一分钟）' },
          },
          required: [],
        },
        run: async (input) => {
          if (!getDeveloperMode()) throw new Error('开发者模式未开启：在侧栏 ⚙ 设置里勾选「开发者模式（DevTools 桥）」并保存后再试。');
          if (!DEBUGLOG || typeof DEBUGLOG.list !== 'function') throw new Error('调试日志不可用：lib/debug-log.js 没加载。');
          const limit = Math.max(1, Math.min(300, Math.round(Number(input && input.limit)) || 50));
          const sinceSec = Number(input && input.sinceSec);
          const opts = { limit: limit, kind: input && input.kind, level: input && input.level };
          if (Number.isFinite(sinceSec) && sinceSec > 0) opts.sinceTs = Date.now() - sinceSec * 1000;
          const rows = DEBUGLOG.list(opts) || [];
          if (!rows.length) return '没有匹配的日志（先做几次操作，或放宽 kind / level / sinceSec）。';
          return rows.map((e) => {
            let t = '';
            try { t = new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false }); } catch (_) {}
            // error 条目带统一语义的类型（meta.cat 由 sidepanel.js#withDebugLog 写入；老条目没有就留空）
            const cat = e.meta && typeof e.meta.cat === 'string' && e.meta.cat ? ' [' + e.meta.cat + ']' : '';
            return `[${t}] ${e.kind}${cat} ${e.level} ${e.text}`;
          }).join('\n');
        },
      },
      {
        name: 'debug_timeline',
        description: '【开发者模式】一句话时间线：按时间升序，每行带相对首条的 +Nms 偏移，工具 / HTTP / 页面 / CDP 混排。排障第一步——先看「先调了什么、卡在哪、耗了多久」。',
        input_schema: {
          type: 'object',
          properties: {
            limit: { type: 'integer', description: '最多多少条（取最近 N 条），默认 100，夹 1–500' },
          },
          required: [],
        },
        run: async (input) => {
          if (!getDeveloperMode()) throw new Error('开发者模式未开启：在侧栏 ⚙ 设置里勾选「开发者模式（DevTools 桥）」并保存后再试。');
          if (!DEBUGLOG || typeof DEBUGLOG.timeline !== 'function') throw new Error('调试日志不可用：lib/debug-log.js 没加载。');
          const limit = Math.max(1, Math.min(500, Math.round(Number(input && input.limit)) || 100));
          const rows = DEBUGLOG.timeline({ limit: limit }) || [];
          if (!rows.length) return '时间线为空（还没有任何记录）。';
          const head = `时间线：最近 ${rows.length} 条（+Nms 相对首条）`;
          const body = rows.map((e) => `+${e.offsetMs}ms ${e.kind} ${e.level} ${e.text}`).join('\n');
          return head + '\n' + body;
        },
      },
      {
        name: 'debug_export',
        description: '【开发者模式】导出一份 Markdown 调试报告（版本、权限、脱敏后的设置、自检摘要、最近 200 条日志、日志统计），并通过 saveNote 下载为 debug-report-<时间戳>.md。给用户/开发排查用，不含 token 与 cookie。',
        input_schema: { type: 'object', properties: {}, required: [] },
        run: async () => {
          if (!getDeveloperMode()) throw new Error('开发者模式未开启：在侧栏 ⚙ 设置里勾选「开发者模式（DevTools 桥）」并保存后再试。');
          const lines = [];
          let stamp = '';
          try { stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19); } catch (_) { stamp = String(Date.now()); }
          lines.push(`# 调试报告 ${stamp}`);
          lines.push('');
          lines.push('## 自检');
          const diag = await diagLines({ withErrors: false });
          for (const l of diag) lines.push('- ' + l);
          lines.push('');
          // 设置只输出「已配置 / 未配置」与白名单字段，绝不回显凭据
          let settings = {};
          try { settings = getSettings() || {}; } catch (_) {}
          lines.push('## 设置（脱敏）');
          lines.push(`- 模型：${settings.model || '未设置'}`);
          lines.push(`- 模式：${settings.mode || '未设置'}`);
          lines.push(`- 权限档位：${settings.permission || 'standard'}`);
          lines.push(`- 开发者模式：${settings.developerMode ? '开' : '关'}`);
          lines.push(`- DeepSeek API Key：${settings.apiKey ? '已配置' : '未配置'}`);
          lines.push(`- 抖音后端：${settings.douyinBackend || '（未设置）'}`);
          lines.push(`- 抖音 token：${settings.douyinToken ? '已配置' : '未配置'}`);
          lines.push('');
          lines.push('## 最近 200 条日志');
          let rows = [];
          try { rows = (DEBUGLOG && DEBUGLOG.list ? DEBUGLOG.list({ limit: 200 }) : []) || []; } catch (_) { rows = []; }
          if (!rows.length) lines.push('（无）');
          for (const e of rows) {
            let t = '';
            try { t = new Date(e.ts).toISOString().slice(11, 23); } catch (_) {}
            lines.push(`- ${t} ${e.kind} ${e.level} ${e.text}`);
          }
          lines.push('');
          lines.push('## 统计');
          let st = { mem: 0, persisted: 0, oldest: null, newest: null, dropped: 0 };
          try { st = (DEBUGLOG && DEBUGLOG.stats ? DEBUGLOG.stats() : st) || st; } catch (_) {}
          lines.push(`- 内存：${st.mem || 0} 条 · 持久化：${st.persisted || 0} 条 · 已丢弃：${st.dropped || 0} 条`);
          lines.push(`- 最旧：${st.oldest ? new Date(st.oldest).toISOString() : '—'} · 最新：${st.newest ? new Date(st.newest).toISOString() : '—'}`);
          lines.push('');
          // 统一失败语义：报告末尾给一份「按类型计数 + 每类最近 1 条 message」
          // std: STD-004 | RFC 2119/8174 | 报告要能直接回答「这是配置问题还是网络问题」
          lines.push('## 最近错误（按类型计数）');
          for (const l of errSummaryLines()) lines.push('- ' + l);
          const md = lines.join('\n');
          const name = `debug-report-${stamp}.md`;
          if (!saveNote) {
            return `调试报告已生成但未落盘（宿主没有下载回调）：${name}\n\n` + md.slice(0, 2000);
          }
          saveNote(md, name);
          return `已导出调试报告：${name}（${md.length} 字符，日志 ${rows.length} 条）`;
        },
      },
      {
        name: 'debug_clear',
        description: '【开发者模式】清空本机调试日志（内存与持久化一起清）。清完不可恢复。',
        input_schema: { type: 'object', properties: {}, required: [] },
        run: async () => {
          if (!getDeveloperMode()) throw new Error('开发者模式未开启：在侧栏 ⚙ 设置里勾选「开发者模式（DevTools 桥）」并保存后再试。');
          if (!DEBUGLOG || typeof DEBUGLOG.clear !== 'function') throw new Error('调试日志不可用：lib/debug-log.js 没加载。');
          DEBUGLOG.clear();
          return '已清空调试日志（内存与持久化）。';
        },
      },
      {
        name: 'debug_selftest',
        description: '【开发者模式】四项自测，逐条给 PASS / FAIL / SKIP：①页面注入（snapshotPage）②同源 page_request(location.href) ③CDP 桥可用性（不可用记 SKIP）④后端健康（先 /healthz，404/405 再 /health；未配 token 记 SKIP，两个端点都 404 记 SKIP）。任一项失败不影响其它项。',
        input_schema: { type: 'object', properties: {}, required: [] },
        run: async () => {
          if (!getDeveloperMode()) throw new Error('开发者模式未开启：在侧栏 ⚙ 设置里勾选「开发者模式（DevTools 桥）」并保存后再试。');
          const out = [];
          let pass = 0;
          let fail = 0;
          let skip = 0;
          const mark = (name, state, detail) => {
            if (state === 'PASS') pass++; else if (state === 'FAIL') fail++; else skip++;
            out.push(`- ${state} · ${name}${detail ? '：' + detail : ''}`);
          };

          // ① 页面注入
          try {
            await callTab(PAGE.snapshotPage, [1, 'auto']);
            mark('页面注入（snapshotPage）', 'PASS', '');
          } catch (e) {
            mark('页面注入（snapshotPage）', 'FAIL', String((e && e.message) || e).split('\n')[0]);
          }

          // ② 同源请求（page_request(location.href)），经 MAIN 世界注入
          try {
            const tabId = await currentTabId();
            const tab = await chrome.tabs.get(tabId);
            const href = String((tab && tab.url) || '');
            if (!href || !/^https?:/i.test(href)) {
              mark('同源 page_request', 'SKIP', '当前标签页不是 http(s) 页面（' + (href || '无 URL') + '）');
            } else {
              const r = await callTab(PAGE.pageRequest, [href, 'GET', null, null, 4096], tabId, null, { world: 'MAIN' });
              if (r && Number(r.status) > 0) mark('同源 page_request', 'PASS', `HTTP ${r.status}`);
              else mark('同源 page_request', 'FAIL', '没有拿到状态码');
            }
          } catch (e) {
            mark('同源 page_request', 'FAIL', String((e && e.message) || e).split('\n')[0]);
          }

          // ③ CDP 桥（不可用 = SKIP，不是失败）
          try {
            if (CDP && typeof CDP.available === 'function' && CDP.available()) mark('DevTools 桥（CDP）', 'PASS', '可用');
            else mark('DevTools 桥（CDP）', 'SKIP', CDP ? '当前浏览器不提供 chrome.debugger' : '未加载 lib/cdp.js');
          } catch (e) {
            mark('DevTools 桥（CDP）', 'SKIP', String((e && e.message) || e).split('\n')[0]);
          }

          // ④ 后端健康（先 /healthz，404/405 再 /health；两者都 404 = SKIP 不是 FAIL）
          try {
            let settings = {};
            try { settings = getSettings() || {}; } catch (_) {}
            const token = String(settings.douyinToken || '');
            const base = (DOUYIN && DOUYIN.normalizeBase)
              ? (DOUYIN.normalizeBase(settings.douyinBackend) || '')
              : String(settings.douyinBackend || '').replace(/\/+$/, '');
            if (!token || !base) {
              mark('后端健康检查', 'SKIP', '未配置后端地址或 token');
            } else {
              const probe = await probeHealth(base);
              mark('后端健康检查', probe.state, probe.text);
            }
          } catch (e) {
            mark('后端健康检查', 'SKIP', String((e && e.message) || e).split('\n')[0]);
          }

          out.push('');
          out.push(`汇总：${pass} PASS / ${fail} FAIL / ${skip} SKIP`);
          return out.join('\n');
        },
      },
    ];

    /**
     * DevTools 工具（P1/P2）：**单独一个数组**，不并入 tools —— 基础工具数不受影响；
     * 侧栏只在「开发者模式」开启时才把它们接进工具列表（见 sidepanel.js#buildTools）。
     * 全部只读或受限：网络响应体 / 控制台 / eval（逐次审批）/ 截图 / 性能指标。
     */
    const cdpTools = [
      {
        name: 'devtools_net',
        description: '读最近这段网络请求（含状态码与响应体），用于拿只在接口响应里的数据、或排查接口 4xx/5xx。可先用 urlPattern 过滤（正则）。默认会重新加载当前页以捕获它自己发出的接口请求；页面状态会重置，需要保留状态时传 reload:false。',
        input_schema: {
          type: 'object',
          properties: {
            urlPattern: { type: 'string', description: 'URL 正则过滤，如 /aweme/v1/web/' },
            includeBody: { type: 'boolean', description: '是否取响应体，默认 true' },
            limit: { type: 'integer', description: '最近多少条，默认 10，夹 1–20' },
            reload: { type: 'boolean', description: '默认 true：先接管再重载当前页，捕获它自己发出的请求（已发生的请求无法回放）；false 只看接管之后发生的' },
          },
          required: [],
        },
        run: async (input) => {
          if (!CDP || !CDP.available || !CDP.available()) throw new Error('DevTools 桥不可用：需要 "debugger" 权限与 Chrome/Edge 116+。');
          if (!getDeveloperMode()) throw new Error('开发者模式未开启：在侧栏 ⚙ 设置里勾选「开发者模式（DevTools 桥）」并保存后再试。');
          const tabId = await currentTabId();
          const reload = !(input && input.reload === false);
          await CDP.attach(tabId);
          if (reload) {
            // 已经发生过的请求无法回放：重载一次，让页面自己把接口再发一遍（可逆、无副作用）
            if (typeof CDP.clear === 'function') CDP.clear();
            await chrome.tabs.reload(tabId).catch(() => {});
            const t0 = Date.now();
            while (Date.now() - t0 < 20000) {
              const t = await chrome.tabs.get(tabId).catch(() => null);
              if (t && t.status === 'complete') break;
              await sleep(400);
            }
            await sleep(1200); // 等页面加载后异步发出的 XHR
          }
          const limit = Math.min(20, Math.max(1, Math.round(Number(input && input.limit)) || 10));
          const includeBody = !(input && input.includeBody === false);
          const entries = await CDP.netDrain({ pattern: input && input.urlPattern, includeBody, limit });
          if (!entries.length) return '没有匹配的网络请求（已重载并等待 1.2s）。可能是：接口在 iframe/Service Worker 里、或需要用户交互才触发；也可以传 reload:false 先接管再自己操作页面。';
          const lines = [];
          for (const e of entries) {
            const tail = e.failed ? `（${e.errorText || '无响应'}）` : '';
            lines.push(`HTTP ${e.status || '失败'} ${e.mimeType || ''} ${e.url}${tail}`.replace(/\s+/g, ' '));
            if (includeBody) {
              let b = String(e.body || '');
              if (b) {
                try { b = JSON.stringify(JSON.parse(b), null, 2); } catch (_) {}
              }
              if (e.failed && !b) {
                lines.push('（请求失败，无响应体）');
              } else {
                if (b.length > 6000) b = b.slice(0, 6000) + '\n…（已截断）';
                lines.push(b || '（响应体为空 / 未取到）');
              }
            }
            lines.push('');
          }
          return lines.join('\n').trim();
        },
      },
      {
        name: 'devtools_console',
        description: '读当前标签页的控制台输出与未捕获异常（最近若干条），用于排查「页面报错 / 数据没出来」。',
        input_schema: {
          type: 'object',
          properties: {
            limit: { type: 'integer', description: '最近多少条，默认 50，夹 1–200' },
            level: { type: 'string', enum: ['error', 'warning', 'log', 'info'], description: '只取某一级别' },
          },
          required: [],
        },
        run: async (input) => {
          if (!CDP || !CDP.available || !CDP.available()) throw new Error('DevTools 桥不可用：需要 "debugger" 权限与 Chrome/Edge 116+。');
          if (!getDeveloperMode()) throw new Error('开发者模式未开启：在侧栏 ⚙ 设置里勾选「开发者模式（DevTools 桥）」并保存后再试。');
          await CDP.attach(await currentTabId());
          await sleep(400);
          const limit = Math.min(200, Math.max(1, Math.round(Number(input && input.limit)) || 50));
          const level = input && input.level ? String(input.level) : '';
          const entries = CDP.consoleDrain({ limit, level });
          if (!entries.length) return '控制台缓冲为空：接管从刚才开始，之前的日志已不可见。刷新页面后立刻再调一次，或先用 devtools_net / devtools_eval 取数据。';
          return entries.map((e) => `[${e.level}] ${e.text}`).join('\n');
        },
      },
      {
        name: 'devtools_eval',
        description: '在当前页面上下文执行一段表达式并返回结果。每次执行都会请求人工确认；不传 userGesture，不绕过页面限制。',
        input_schema: {
          type: 'object',
          properties: {
            expression: { type: 'string', description: '要执行的表达式（同步或 Promise）' },
            awaitPromise: { type: 'boolean', description: '表达式返回 Promise 时是否等它结束，默认 true' },
          },
          required: ['expression'],
        },
        run: async (input) => {
          if (!CDP || !CDP.available || !CDP.available()) throw new Error('DevTools 桥不可用：需要 "debugger" 权限与 Chrome/Edge 116+。');
          if (!getDeveloperMode()) throw new Error('开发者模式未开启：在侧栏 ⚙ 设置里勾选「开发者模式（DevTools 桥）」并保存后再试。');
          const expression = String((input && input.expression) || '');
          if (!expression.trim()) throw new Error('devtools_eval 需要 expression。');
          const tabId = await currentTabId();
          const value = await CDP.evaluate(tabId, expression, { awaitPromise: !(input && input.awaitPromise === false) });
          let out;
          try { out = JSON.stringify(value, null, 2); } catch (_) { out = String(value); }
          if (out === undefined) out = 'undefined';
          if (out.length > 8000) out = out.slice(0, 8000) + '\n…（已截断）';
          return `结果：${out}`;
        },
      },
      {
        name: 'devtools_shot',
        description: '对当前标签页截图（默认整页）。开发者模式下默认保存为 PNG 下载。',
        input_schema: {
          type: 'object',
          properties: {
            fullPage: { type: 'boolean', description: '整页（true，默认）或仅可视区（false）' },
            save: { type: 'boolean', description: '是否保存成文件，默认 true' },
          },
          required: [],
        },
        run: async (input) => {
          if (!CDP || !CDP.available || !CDP.available()) throw new Error('DevTools 桥不可用：需要 "debugger" 权限与 Chrome/Edge 116+。');
          if (!getDeveloperMode()) throw new Error('开发者模式未开启：在侧栏 ⚙ 设置里勾选「开发者模式（DevTools 桥）」并保存后再试。');
          const fullPage = !(input && input.fullPage === false);
          const wantSave = !(input && input.save === false);
          const tabId = await currentTabId();
          const b64 = await CDP.screenshot(tabId, { fullPage });
          if (!b64) throw new Error('截图失败：没有拿到图像数据（页面可能正在加载，稍后再试）。');
          const kb = Math.max(1, Math.round((b64.length * 3) / 4 / 1024));
          if (wantSave && saveImage) {
            const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            saveImage('data:image/png;base64,' + b64, 'screenshot-' + ts + '.png');
            return `已保存${fullPage ? '整页' : '可视区'}截图（${kb} KB）`;
          }
          return `截图已生成（${fullPage ? '整页' : '可视区'}，约 ${kb} KB，base64 ${b64.length} 字符）。未保存：${wantSave ? '宿主没有下载回调' : 'save=false'}。`;
        },
      },
      {
        name: 'devtools_perf',
        description: '读当前标签页的 Performance 指标（JS 堆、DOM 节点数、布局/任务耗时等），用于判断页面卡顿来源。',
        input_schema: { type: 'object', properties: {}, required: [] },
        run: async () => {
          if (!CDP || !CDP.available || !CDP.available()) throw new Error('DevTools 桥不可用：需要 "debugger" 权限与 Chrome/Edge 116+。');
          if (!getDeveloperMode()) throw new Error('开发者模式未开启：在侧栏 ⚙ 设置里勾选「开发者模式（DevTools 桥）」并保存后再试。');
          const tabId = await currentTabId();
          const metrics = await CDP.perf(tabId);
          const keys = Object.keys(metrics || {});
          const prefer = ['JSHeapUsedSize', 'JSHeapTotalSize', 'Nodes', 'Documents', 'Frames', 'LayoutCount', 'RecalcStyleCount', 'ScriptDuration', 'TaskDuration', 'LayoutDuration', 'DomContentLoaded', 'NavigationStart'];
          const shown = prefer.filter((k) => keys.indexOf(k) >= 0);
          if (!shown.length) shown.push(...keys.slice(0, 20));
          const lines = shown.slice(0, 20).map((k) => {
            const v = metrics[k];
            let num = v;
            if (typeof v === 'number') num = Math.abs(v) >= 1 ? Math.round(v) : Number(v.toFixed(3));
            return `${k}: ${num}`;
          });
          return lines.join('\n') || '没有拿到性能指标。';
        },
      },
    ];

    /**
     * 抖音工具（决策 D1：条件注册）。
     * dev/test-host.mjs 的沙箱不加载 lib/douyin.js → 工具数仍是 24（dev/test-host.mjs:515 断言 tools.length === 24）；
     * 真实运行时 sidepanel.html 先加载 lib/douyin.js → 31（沙箱 24 + 抖音条件注册 7 个，dev/test-douyin-transcript.mjs:149 看守）。
     * 只读：不点击、不输入、不点赞、不发评论（I5）；不写 targetTabId（D6）。
     */
    const DOUYIN_SCHEMA = {
      // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；comments=integer；required 为空（不给 url 取当前抖音页）
      type: 'object',
      properties: {
        url: { type: 'string', description: '抖音链接 / 短链 / 分享口令 / 19–20 位作品 id；省略则用当前抖音标签页' },
        comments: { type: 'integer', description: '最多取多少条公开评论，默认 30，上限 50' },
        mode: { type: 'string', description: '传 debug 时在结果里附探测摘要（容器名 / 选择器 / 评论轮次）' },
      },
      required: [],
    };
    /**
     * 合集 / 收藏夹批量工具 schema（spec §3.1）。
     * 只表达「形状与语义」：默认值与上下限写在 description 里，运行期夹取（schema 子集不支持 default/minimum）。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object + url/limit/intervalMs/reset/forgetSeen/dedupe/ocr/ocrMaxFrames/tags + required tags
     */
    const COLLECTION_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: '列表页链接（收藏夹 / 合集 / 主页作品列表）；省略则用当前标签页（当前页必须是列表页）' },
        limit: { type: 'integer', description: '最多处理多少条：默认不限量（0 或省略 = 不限），上限 500；只约束本次批次，不影响枚举' },
        intervalMs: { type: 'integer', description: '两条之间的最小间隔（毫秒）：默认 2500，下限 1500' },
        reset: { type: 'boolean', description: 'true = 只清空当前列表的进度重新开始（不动全局去重索引 douyin:seen）；默认 false' },
        forgetSeen: { type: 'boolean', description: 'true = 本次开始前清空全局去重索引 douyin:seen（相当于所有作品都当没看过）；默认 false' },
        dedupe: { type: 'string', description: '缺省 global（跨列表/跨次按 awemeId 去重）；传 off 关闭全局去重（进度仍然生效）' },
        // AC2：合集 OCR 显式 opt-in（默认关；合集不适用 auto，严格 === true 才开）
        // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| 只追加可选 boolean / integer；默认值与成本写 description
        ocr: { type: 'boolean', description: '画面文字（抽帧 OCR）：默认 false（批量不 OCR，避免 30 条 × 10–20 秒）；true 时逐条请求后端，每条小节追加画面文字与截图计数；需要先在 ⚙ 设置里配置后端 token' },
        ocrMaxFrames: { type: 'integer', description: '逐条画面 OCR 最多抽多少帧：默认 40，夹到 1–80（仅 ocr:true 时生效）' },
        folder: NOTE_FOLDER_PROP,
        tags: NOTE_TAGS_PROP,
      },
      required: ['tags'],
    };
    /**
     * 逐字稿工具 schema（独立工具；后端转写）。
     * 默认值与上下限写在 description 里（schema 子集不支持 default/minimum），运行期夹取。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；url=string / maxWaitSec=integer；required 空数组
     */
    const TRANSCRIPT_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: '抖音作品链接 / 短链 / 19–20 位作品 id；省略则用当前抖音标签页' },
        urls: { type: 'array', items: { type: 'string' }, description: '**多条批量（多开）**：给 1–50 条作品链接，每条各自开/复用**一个标签页**；直链与后端转写可并行，但录音兜底会自动串行占前台（Chrome 同一窗口只有活动标签页稳定解码，不能可靠地多标签同时录音）；单条请用 url。background:true 时不开标签页、不录音，只提交后端 page_url。并发数见 concurrency（默认 4，夹 1–100）' },
        concurrency: { type: 'integer', description: '并发数：默认 4，运行期夹到 1–100（urls 批量与 segments 分段都用它；最终受后端队列深度与 8 核 CPU 限制）' },
        segments: { type: 'integer', description: '长视频**分段**：把同一个作品切成 N 段（2–20，默认不切），逐段从不同起点（seek）录音后按顺序拼回；需要 record:true。分段用于绕开单段上传/时长预算，**录音仍串行、不会提速**；每段按 50MB 上传预算切（24kbps ≈ 4.85 小时/段），5 小时分 4 段时每段约 13.5MB' },
        maxWaitSec: { type: 'integer', description: '最多等多久（秒）：默认 180；后端 page_url 取音未传时默认 600；显式值夹 30–600；长音频录音转写会按音频长度自动放宽到最多 18000' },
        maxSeconds: { type: 'integer', description: '录音兜底最多录多少秒：不传 = 按视频时长、最长 18000（5 小时）；显式传上限也是 18000（5 小时 × 24kbps ≈ 54MB，仍在上传 60MiB 预算内）。只对 record:true 生效；录 N 秒就等 N 秒，超长作品建议一次传够，别分段（分段总耗时不变）' },
        muteTab: { type: 'boolean', description: '录音期间是否把这个标签页静音（默认 true）：看的是页面音轨，静音不影响录制，只是你听不到；结束后自动恢复原静音状态' },
        record: { type: 'boolean', description: '取音兜底三态：不传 = auto（拿不到播放直链就只报原因，不取音）；true = 直链拿不到时按 engine 取这个作品的声音再上传转写（从视频开头；本地录音实时 ≈ 视频时长，需该作品页能播；会自动开始播放并临时解除静音，结束后复原播放状态与静音）；false = 强制不取音' },
        engine: { type: 'string', description: '取音引擎（仅 record:true 时生效）：auto（默认）= **先**让后端 Playwright 打开作品页取签名详情里的音频直链（需后端健康检查 browser=true；不先开本机标签页），后端不可用/失败才回退本机直链 → 本地录音；local = 只在本机直链/录音；backend = 只走后端页面取音，不回退本地（用于验证后端）' },
        background: { type: 'boolean', description: 'true = **后台提交**：只把任务提交给后端（固定 page_url 取音），立即返回 jobId，不轮询、不打开本机标签页、不录音；需要明确给 url 或 urls，且后端 healthz 的 browser=true。与 engine:"local"、record:false、segments>1 冲突会报错；maxSeconds/muteTab/maxWaitSec 在后台模式被忽略。关闭 Chrome 后后端继续处理，下次用侧栏「后台任务」或 backend_jobs 查看/保存。' },
        fresh: { type: 'boolean', description: 'true = 即使同一视频已提交过也强制新建任务（重新生成 request_id）；默认复用已有任务，避免重复转写。' },
        label: { type: 'string', description: '任务展示名（标题 / 作品号），写入后台任务列表和保存的笔记标题；不传用作品 id。' },
        labels: { type: 'array', items: { type: 'string' }, description: '与 urls 同序的展示名；缺项回退作品 id。' },
      },
      required: [],
    };
    /**
     * 画面 OCR 工具 schema（抽帧识别画面文字 + 关键截图；独立工具，需要后端）。
     * 默认值与上下限写在 description 里（工具 input_schema 子集不支持 default/minimum），运行期夹取。
     * 不传 min_confidence：用后端默认阈值（未决口径，不扩参数）。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；url=string / maxFrames=integer / intervalSec=number；required 空数组
     */
    const OCR_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: '抖音作品链接 / 短链 / 19–20 位作品 id；省略则用当前抖音标签页' },
        maxFrames: { type: 'integer', description: '最多抽多少帧做 OCR：默认 40，运行期夹到 1–80' },
        intervalSec: { type: 'number', description: '抽帧间隔（秒）：默认 1.0，运行期夹到 0.5–5' },
      },
      required: [],
    };
    /**
     * douyin_note 专用 schema：只在既有形状上追加两个可选参数。
     * **不改 DOUYIN_SCHEMA 本身**，否则 douyin_info 会多出无意义的逐字稿参数。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| 在既有 properties 上追加 transcript=boolean / transcriptMaxWaitSec=integer
     * std: STD-009 | SemVer 2.0.0 | 新增 tags 必填用于笔记库检索；既有参数语义不变
     */
    const DOUYIN_NOTE_SCHEMA = {
      type: 'object',
      properties: Object.assign({}, DOUYIN_SCHEMA.properties, {
        transcript: {
          type: 'boolean',
          description: '逐字稿三态：未传 = 自动（设置里配了 token 就转写，没配就不请求后端并在笔记里提醒）；false = 强制关；true = 强制开（没配 token 会写「未取到」）。约 30 秒/4 分钟视频；需要先在 ⚙ 设置里配置抖音助手后端地址 + token',
        },
        transcriptMaxWaitSec: { type: 'integer', description: '逐字稿最多等多久（秒）：默认 180，夹到 30–600' },
        // AC3（画面 OCR）：只加在 douyin_note（不改 DOUYIN_SCHEMA，douyin_info 的既有断言锁着）
        // 三态与 transcript 同构；默认 auto = 配了 token 就抽帧，没配零请求 + 笔记正文提醒。
        // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| 只追加可选 boolean / integer；默认值与成本写在 description
        ocr: {
          type: 'boolean',
          description: '画面文字（抽帧 OCR）三态：未传 = 自动（设置里配了 token 就抽帧，没配就不请求并在笔记里提醒）；false = 强制关；true = 强制开（没配 token 会写「未取到」）。配了后端时把播放直链发给你配置的后端，并在笔记里追写「## 画面文字」与「## 截图」；4 分钟视频约 40 帧、10–20 秒；截图是后端 /assets/ 的公开只读地址（不下载）',
        },
        ocrMaxFrames: { type: 'integer', description: '画面 OCR 最多抽多少帧：默认 40，夹到 1–80（仅 ocr:true 时生效）' },
        // AC3/AC4：只加在 douyin_note（不改 DOUYIN_SCHEMA，douyin_info 的既有断言锁着）
        // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| 只追加可选 boolean；默认/上限写在 description + 运行期
        embedImages: {
          type: 'boolean',
          description: 'true = 取回封面与图集图片并转 data URI 内嵌（离线可看）；默认 false 只写 URL；总上限 4MB，超限跳过并注明；非图片类型丢弃',
        },
        folder: NOTE_FOLDER_PROP,
        tags: NOTE_TAGS_PROP,
      }),
      required: ['tags'],
    };
    /**
     * 多个单作品链接批量（douyin_batch）schema：串行、去重、断点续跑、失败进「未完成」。
     * 默认值与上下限只写在 description 里（本 schema 子集不支持 default/minimum/minItems），运行期夹取。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object + urls(array<string>) 必填
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | urls 上限 50、intervalMs 下限 1500 运行期夹取，不做 truthy 兜底
     */
    const DOUYIN_BATCH_SCHEMA = {
      type: 'object',
      properties: {
        urls: {
          type: 'array',
          items: { type: 'string' },
          description: '多个单作品链接 / 短链 / 分享口令 / 19–20 位作品 id：必填，1–50 条（超出截断）',
        },
        comments: { type: 'integer', description: '每条最多取多少条公开评论，默认 30，上限 50' },
        transcript: {
          type: 'boolean',
          description: '逐字稿三态：未传 = 自动（设置里配了 token 就转写，没配就不请求并在笔记里提醒）；false = 强制关；true = 强制开',
        },
        ocr: {
          type: 'boolean',
          description: '画面文字三态：未传 = 自动（配了 token 就抽帧，没配就不请求并在笔记里提醒）；false = 强制关；true = 强制开；默认 40 帧',
        },
        ocrMaxFrames: { type: 'integer', description: '每条画面 OCR 最多抽多少帧：默认 40，夹到 1–80' },
        intervalMs: { type: 'integer', description: '两条之间的最小间隔（毫秒）：默认 2500，下限 1500' },
        reset: { type: 'boolean', description: 'true = 清空这批的断点重新开始（已完成的作品会重新抓）；默认 false' },
        // B3：复用旧笔记（默认 auto）。只读本机 IndexedDB，不上传不联网。
        // std: STD-005 | OWASP ASVS 4.0.3 V5 | 三态严格判定（只有显式 false 才关），不做 truthy 兜底
        reuse: {
          type: 'boolean',
          description: '复用本机旧笔记：未传 = auto（有**完整**旧笔记就用，不取数、不转写；显式 ocr:true 时 auto 不复用，因为本次要的是画面文字）；false = 全部重取；true 同 auto（显式同意复用）。旧笔记不完整（逐字稿 0 段）一律不复用，照常重取',
        },
        plan: {
          type: 'boolean',
          description: 'true = 只做「解析链接 + 查旧笔记 + 判完整」，不取数、不转写、不落盘、不写进度，只回一份清单（可复用 / 需重取）；用来先给用户看清单再决定复用还是重取。plan 时不消费 reuse（只提示当前设定）',
        },
        filename: { type: 'string', description: '保存文件名；省略 = 抖音系列笔记 - <N>条 - <YYYY-MM-DD>.md' },
        folder: NOTE_FOLDER_PROP,
        tags: NOTE_TAGS_PROP,
      },
      required: ['urls', 'tags'],
    };

    /**
     * `save_note` schema（AC1）：把助手生成的 Markdown（如学习笔记）保存成文件。
     * `folder` 可选：主题目录（视频笔记/<主题>/）；省略 = 视频笔记/通用/<日期>/。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；filename/content 均 string、tags 为 array；required 为 filename/content/tags
     */
    const SAVE_NOTE_SCHEMA = {
      type: 'object',
      properties: {
        filename: { type: 'string', description: '文件名（可带 .md）；路径分隔符与非法字符会被清掉，禁止 ..；空名报错' },
        content: { type: 'string', description: '要保存的 Markdown 全文（UTF-8 上限 5 MB）' },
        source: { type: 'string', description: '可选来源平台：youtube / bilibili / douyin / generic；不传 = generic。用于默认目录 视频笔记/<平台>/<日期>/；传了 folder 时以 folder 为准' },
        folder: NOTE_FOLDER_PROP,
        tags: NOTE_TAGS_PROP,
      },
      required: ['filename', 'content', 'tags'],
    };

    /**
     * 后台任务工具 schema（2026-12-16）：列任务 / 读结果分页 / 宿主保存 / 重试。
     * 列表和详情都按当前配置的 token 隔离；正文不经模型（save 在宿主侧取全量并落盘）。
     */
    const BACKEND_JOBS_SCHEMA = {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'list（默认）= 列任务；get = 按页读结果；save = 保存成笔记（正文不进模型）；retry = 重试失败任务' },
        jobId: { type: 'string', description: 'get / save / retry 的任务 id' },
        status: { type: 'string', description: 'list 过滤：queued | running | done | failed；不传 = 全部' },
        requestId: { type: 'string', description: 'list 按幂等键精确过滤' },
        kind: { type: 'string', description: 'list 过滤：transcribe | ocr；不传 = 全部' },
        limit: { type: 'integer', description: 'list 每页条数 1–200，默认 50' },
        offset: { type: 'integer', description: 'list 偏移，默认 0' },
        segmentsOffset: { type: 'integer', description: 'get 的结果偏移，默认 0' },
        segmentsLimit: { type: 'integer', description: 'get 本页段数 1–200，默认 50；长视频请分页读或直接 save' },
        filename: { type: 'string', description: 'save 的文件名（可选）；不传按任务 label + jobId 生成' },
        folder: NOTE_FOLDER_PROP,
        tags: NOTE_TAGS_PROP,
        source: { type: 'string', description: 'save 的默认目录平台：youtube / bilibili / douyin / generic；不传按 source_host 推断' },
      },
      required: [],
    };

    /* ── save_note（通用保存）＋ 图片内嵌（AC1 / AC3 / AC4）────────────────────────
     * 保存：只做字符串清洗与体积判定，然后交给宿主 saveNote(content, filename, meta)（与既有 video_note 同一回调）。
     * 内嵌：只为用户显式打开 embedImages 的单个作品取封面/图集；credentials:'omit'，不读 cookie。
     * std: STD-005 | OWASP ASVS 4.0.3 V5/V12 | 文件名只取 basename + 删控制/非法字符 + `..`→`.` + 空名拒绝；目录另由 sanitizeNoteFolder 清洗
     * std: STD-007 | PIPL 2021 最小必要 | 只为本次作品取图，默认关 = 零额外网络
     * std: STD-093 | Chrome 下载契约 | 调用顺序固定 saveNote(content, filename, meta)，单文件下载；folder 相对下载目录
     */
    const SAVE_NOTE_MAX_BYTES = 5 * 1024 * 1024;

    /** 手写 UTF-8 字节数（代理对按 4 字节；孤立代理按 3 字节）——不依赖 TextEncoder/Buffer */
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
     * 文件名清洗：取最后一段 → 删控制字符与 `<>:"|?*` → `..`→`.` → 去首尾空白与点。
     * 纯字符串处理，不碰文件系统、不建目录（V12）。
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 路径穿越 `../../etc/passwd.md` → `passwd.md`
     * 返回 { ok, name, error }：空名给中文可归因错误（调用方不落盘）。
     */
    function sanitizeSaveFilename(raw) {
      const src = String(raw == null ? '' : raw);
      const segs = src.split(/[\/\\]/);
      let name = '';
      for (let i = segs.length - 1; i >= 0; i--) {
        if (String(segs[i]).trim()) { name = segs[i]; break; }
      }
      name = name
        .replace(/[\x00-\x1F]/g, '')
        .replace(/[<>:"|?*]/g, '');
      // `..` → `.`：循环到不再出现，避免 `....` 归一后仍残留跳级片段
      let guard = 0;
      while (name.indexOf('..') >= 0 && guard++ < 64) name = name.replace(/\.\./g, '.');
      name = name.replace(/^[\s.]+|[\s.]+$/g, '');
      if (!name) return { ok: false, name: '', error: '文件名不合法：去掉非法字符后为空' };
      return { ok: true, name: name, error: '' };
    }

    /** save_note 的 run：类型 → 文件名清洗 → 体积 → 宿主回调（顺序固定，spec §3.1） */
    async function runSaveNote(input) {
      const content = input && input.content;
      const rawName = input && input.filename;
      const source = normalizeNoteSource(input && input.source);
      if (typeof content !== 'string') throw new Error('content 必须是字符串（要保存的 Markdown 全文）。');
      if (typeof rawName !== 'string' || !rawName.trim()) {
        throw new Error('filename 不能为空：请给一个文件名（可带 .md）。');
      }
      const clean = sanitizeSaveFilename(rawName);
      if (!clean.ok) throw new Error(clean.error);
      const bytes = utf8Bytes(content);
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 体积上限按 UTF-8 字节（不是字符数），超限拒绝且不落盘
      if (bytes > SAVE_NOTE_MAX_BYTES) throw new Error(`笔记内容过大：${bytes} 字节（上限 5 MB）`);
      // AC1：宿主没有下载回调时**返回**可读提示（不抛错），并给前 200 字预览
      if (!saveNote) {
        return [
          '宿主不支持保存：当前宿主没有提供 saveNote 下载回调，内容未落盘。',
          '',
          '预览（前 200 字符）：',
          String(content).slice(0, 200),
        ].join('\n');
      }
      // 自动入库（AC3）：下载已经发生；入库存否只体现在结果行后缀，不改成功语义
      const persisted = await persistNote(content, clean.name, {
        title: clean.name.replace(/\.[^.]+$/, '') || clean.name,
        type: 'generic',
        createdAt: nowFn(),
        source: source,
        folder: input && input.folder,
        tags: input && input.tags,
      });
      return `已保存笔记：${clean.name}${noteSuffix(persisted)}`;
    }

    /* ── 笔记目录（下载目录内的相对子目录）────────────────────────────────────────
     * 默认：视频笔记/<平台>/<日期>/；传了 folder（主题）→ 视频笔记/<主题>/。
     * 目录只由 Chrome downloads API 自动创建；宿主只生成/清洗相对路径，不碰文件系统。
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 目录段清洗：控制/非法字符、Windows 保留名、`..`、绝对路径、限长
     */
    const NOTE_DOWNLOAD_ROOT = '视频笔记';
    const NOTE_SOURCE_DIR = { youtube: 'YouTube', bilibili: 'B站', douyin: '抖音', generic: '通用' };
    const NOTE_FOLDER_MAX_SEGMENTS = 4;
    const NOTE_FOLDER_MAX_SEG_LEN = 60;

    /** 东八区当天 YYYY-MM-DD（目录名与 cstDate 同口径，不依赖运行机器时区） */
    function noteDay(ms) {
      const n = Number(ms);
      const d = new Date(Number.isFinite(n) ? n : Date.now());
      if (Number.isNaN(d.getTime())) return '未知日期';
      try { return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10); } catch (_) { return '未知日期'; }
    }

    /** 单个目录段清洗：去控制/非法字符 → 去首尾空白点 → `..`→`.` → Windows 保留名 → 限长；空返回 '' */
    function sanitizeNoteFolderSegment(raw) {
      let s = String(raw == null ? '' : raw)
        .replace(/[\x00-\x1F\x7F]/g, '')
        .replace(/[<>:"|?*]/g, '');
      s = s.replace(/^[\s.]+|[\s.]+$/g, '');
      let guard = 0;
      while (s.indexOf('..') >= 0 && guard++ < 64) s = s.replace(/\.\./g, '.');
      s = s.replace(/^[\s.]+|[\s.]+$/g, '');
      if (!s) return '';
      // Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）建目录会失败：前置 _ 规避
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(s)) s = '_' + s;
      const chars = Array.from(s);
      if (chars.length > NOTE_FOLDER_MAX_SEG_LEN) {
        s = chars.slice(0, NOTE_FOLDER_MAX_SEG_LEN).join('').replace(/[\s.]+$/g, '');
      }
      return s;
    }

    /** folder 入参 → { ok, folder, error }；folder 是相对「视频笔记」的主题子目录（可多级） */
    function sanitizeNoteFolder(raw) {
      const src = String(raw == null ? '' : raw).replace(/\\/g, '/');
      const segs = [];
      for (const part of src.split('/')) {
        const seg = sanitizeNoteFolderSegment(part);
        if (seg) segs.push(seg);
        if (segs.length >= NOTE_FOLDER_MAX_SEGMENTS + 1) break;
      }
      // 允许模型传「视频笔记/主题」：去掉重复根，避免 视频笔记/视频笔记/…
      while (segs.length && segs[0] === NOTE_DOWNLOAD_ROOT) segs.shift();
      if (segs.length > NOTE_FOLDER_MAX_SEGMENTS) segs.length = NOTE_FOLDER_MAX_SEGMENTS;
      if (!segs.length) {
        return { ok: false, folder: '', error: 'folder 不合法：清洗后为空（只传主题/子主题，不要传「视频笔记」根目录）' };
      }
      return { ok: true, folder: segs.join('/'), error: '' };
    }

    /** save_note 的可选来源平台：只接受已知键，空 = 通用；未知值给中文原因（不静默落通用） */
    function normalizeNoteSource(raw) {
      const s = String(raw == null ? '' : raw).trim().toLowerCase();
      if (!s) return 'generic';
      if (!Object.prototype.hasOwnProperty.call(NOTE_SOURCE_DIR, s)) {
        throw new Error('source 只能是 youtube / bilibili / douyin / generic');
      }
      return s;
    }

    /** 最终相对目录：topic 优先，否则平台/日期。默认目录永远有值。 */
    function resolveNoteFolder(meta) {
      const m = meta && typeof meta === 'object' ? meta : {};
      const raw = typeof m.folder === 'string' ? m.folder.trim() : '';
      if (raw) {
        const clean = sanitizeNoteFolder(raw);
        if (!clean.ok) return clean;
        return { ok: true, folder: NOTE_DOWNLOAD_ROOT + '/' + clean.folder, error: '' };
      }
      const label = NOTE_SOURCE_DIR[String(m.source || '')] || NOTE_SOURCE_DIR.generic;
      return { ok: true, folder: NOTE_DOWNLOAD_ROOT + '/' + label + '/' + noteDay(nowFn()), error: '' };
    }

    /* ── 自动入库（AC3）────────────────────────────────────────────────────────────
     * 顺序不可换：先把文件交给宿主下载，再写 IndexedDB（I1：入库异常绝不能挡住用户拿文件）。
     * 入库失败只回一个后缀，工具仍算成功（I2）。
     * std: STD-103 | W3C Indexed Database API 3.0 | 写成功以事务 oncomplete 为准（store.put 内部保证）
     * std: STD-109 | PIPL 2021（个人信息保护法）— 最小必要与本地处理 | 只存用户主动保存的正文 + 页面公开元信息；不存 token/cookie
     */
    async function persistNote(text, filename, meta) {
      if (!saveNote) return { saved: false };
      const resolved = resolveNoteFolder(meta);
      if (!resolved.ok) throw new Error(resolved.error);
      // folder 由宿主统一算出（不是调用方原始入参），tags 统一归一；Download + IndexedDB 用同一份
      const savedMeta = Object.assign({}, meta || {}, {
        folder: resolved.folder,
        tags: normalizeNoteTags(meta && meta.tags),
      });
      saveNote(text, filename, savedMeta); // 下载必须先发生
      const bytes = utf8Bytes(text);
      // 旧宿主（两个库都没加载）：输出与旧版逐字节一致 —— I3 与 dev/test-douyin-transcript [12] 的既有断言
      if (!NOTES && !NOTES_STORE) return { saved: true, indexed: false, legacy: true };
      // 只加载了一半（例如漏了 notes-store.js）：明确告知未入库，不静默
      if (!NOTES || !NOTES_STORE) return { saved: true, indexed: false, reason: '笔记库未加载' };
      try {
        await NOTES_STORE.put(NOTES.entryFrom(filename, text, savedMeta));
        return { saved: true, indexed: true };
      } catch (err) {
        const msg = String((err && err.message) || err);
        // 单条 >5MB：降级为「只存元信息」，仍然让这条笔记在库里可搜到（spec AC3 未决项）
        if (err && err.code === 'NOTES_TOO_LARGE') {
          try {
            await NOTES_STORE.put(NOTES.entryFrom(filename, '', Object.assign({}, savedMeta, { contentOmitted: true })));
            return { saved: true, indexed: 'meta', bytes };
          } catch (err2) {
            return { saved: true, indexed: false, reason: String((err2 && err2.message) || err2) };
          }
        }
        return { saved: true, indexed: false, reason: msg };
      }
    }

    /**
     * 入库结果 → 结果行后缀（只追加，不改既有成功/失败语义）。
     * std: STD-106 | OWASP ASVS 4.0.3 — V5 输入校验 | 错误信息截断 80 字，不回显内部对象
     */
    function noteSuffix(res) {
      if (!res || res.legacy || res.indexed === true || res.saved === false) return '';
      if (res.indexed === 'meta') return `（已存元信息：正文 ${res.bytes} 超过 5 MB）`;
      return `（未入库：${String(res.reason || '未知原因').slice(0, 80)}）`;
    }

    /* ── 复用旧笔记（B2）────────────────────────────────────────────────────────────
     * 重跑同一批链接时先查本机笔记库：**完整**的旧笔记直接用，不取数、不转写。
     * 只读本机 IndexedDB（NOTES_STORE），不上传、不联网；storage 缺失/报错一律当「没有旧笔记」。
     * 返回形状：`{ ok, md, segments, savedAt, from:'note'|'section', reason }`；没有旧笔记 → null。
     * std: STD-109 | PIPL 2021 最小必要 | 只读用户自己保存过的本地笔记，不外发
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 入参 trim + 空值拒绝；每条 try/catch，绝不阻断主流程
     */
    const REUSE_REASON_TEXT = {
      'no-transcript': '有画面文字、无逐字稿',
      'no-video-text': '逐字稿与画面文字都没有',
      empty: '旧笔记是空的',
    };
    const reuseReasonText = (code) => REUSE_REASON_TEXT[String(code || '')] || String(code || '');

    /** 东八区 `YYYY-MM-DD HH:mm`（plan 清单与复用横幅共用；不依赖运行机器时区） */
    function cstDateTime(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return '';
      try {
        return new Date(n + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
      } catch (_) { return ''; }
    }

    /**
     * 查一条作品可复用的旧笔记：
     *  ① `NOTES_STORE.get(<awemeId>)` 命中且正文未省略 → 用它的正文判完整度；
     *  ② 否则 `list()` 里逐份用 `sliceBatchSection(content, awemeId)` 找合集分节 → 用那一节判完整度；
     *  ③ 都不完整 → `{ ok:false, reason, savedAt }`（plan 报告用）；一份旧笔记都没有 → null。
     * 返回里带 `ocr` / `type`（只追加）：摘要要用旧笔记里真实的画面文字段数，图文作品也不该被当成「缺逐字稿」。
     */
    async function findReusableNote(awemeId) {
      const id = String(awemeId == null ? '' : String(awemeId)).trim();
      if (!id || !DOUYIN || !NOTES_STORE || typeof DOUYIN.noteCompleteness !== 'function') return null;
      let miss = null; // 找到过旧笔记但不完整 → 记最后一个原因/时间，plan 报告用
      // ① 单条笔记（入库 id = awemeId）
      try {
        const hit = await NOTES_STORE.get(id);
        if (hit && hit.contentOmitted !== true && typeof hit.content === 'string' && hit.content) {
          const c = DOUYIN.noteCompleteness(hit.content);
          if (c.ok === true) {
            return { ok: true, md: hit.content, segments: c.segments, ocr: c.ocr, type: c.type, savedAt: Number(hit.createdAt) || 0, from: 'note', reason: '' };
          }
          miss = { ok: false, md: '', segments: 0, ocr: 0, type: c.type, savedAt: Number(hit.createdAt) || 0, from: 'note', reason: c.reason || 'no-video-text' };
        }
      } catch (_) { /* storage 不可用 / 未加载：当没有旧笔记 */ }
      // ② 合集 / 批量笔记里的分节
      try {
        const all = await NOTES_STORE.list();
        for (const e of Array.isArray(all) ? all : []) {
          if (!e || e.contentOmitted === true || typeof e.content !== 'string' || !e.content) continue;
          const sec = DOUYIN.sliceBatchSection(e.content, id);
          if (!sec) continue;
          const c = DOUYIN.noteCompleteness(sec);
          if (c.ok === true) {
            return { ok: true, md: sec, segments: c.segments, ocr: c.ocr, type: c.type, savedAt: Number(e.createdAt) || 0, from: 'section', reason: '' };
          }
          miss = { ok: false, md: '', segments: 0, ocr: 0, type: c.type, savedAt: Number(e.createdAt) || 0, from: 'section', reason: c.reason || 'no-video-text' };
        }
      } catch (_) { /* 同上 */ }
      return miss;
    }

    /**
     * 复用条目的横幅：加在该条 md 的**正文开头**（frontmatter 之后，保证合集里仍只剥一次 frontmatter）。
     * std: STD-011 | CommonMark 0.30 + GFM | 引用块（`> `）独立一段，不污染后面的标题层级
     */
    function addReuseBanner(md, savedAt) {
      const s = String(md == null ? '' : md);
      const when = cstDateTime(savedAt);
      const line = `> 复用：本机旧笔记（${when ? when + ' 保存' : '保存时间未知'}，本次未重新取数；要重取传 reuse:false）`;
      if (s.slice(0, 4) === '---\n') {
        const end = s.indexOf('\n---\n', 4);
        if (end > 0) {
          const head = s.slice(0, end + 5); // `---\n…\n---\n`
          const rest = s.slice(end + 5).replace(/^\n+/, '');
          return head + '\n' + line + '\n\n' + rest;
        }
      }
      return line + '\n\n' + s;
    }

    /** 旧笔记 md 里的短标题（合集分节的 `## N. 标题` 或单条笔记的 `# 标题`）；取不到 → '' */
    function noteTitleOf(md) {
      const s = String(md == null ? '' : md);
      const m = /^##\s*\d+\.\s*(.+)$/m.exec(s) || /^#\s+(.+)$/m.exec(s);
      return m ? m[1].trim() : '';
    }

    /** 旧笔记正文里的 `作者：X · 类型：…` → X；取不到 → ''（不要把「未取到」写成空） */
    function noteAuthorOf(md) {
      const m = /^>?\s*作者：([^·\n]+)/m.exec(String(md == null ? '' : md));
      return m ? m[1].trim() : '';
    }

    /** 笔记时间显示（本地时区，固定 YYYY-MM-DD HH:mm；不依赖 Intl 默认格式） */
    function formatNoteTime(ts) {
      const n = Number(ts);
      if (!Number.isFinite(n) || n <= 0) return '未知时间';
      const d = new Date(n);
      const pad = (x) => String(x).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    /** 笔记体积显示：MB / KB / 字符（bytes 缺失时退回字符数） */
    function formatNoteSize(e) {
      const bytes = Number(e && e.bytes);
      const chars = Number(e && e.size);
      if (Number.isFinite(bytes) && bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
      if (Number.isFinite(bytes) && bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
      return `${Number.isFinite(chars) ? chars : 0} 字符`;
    }

    /**
     * 为单个作品取封面与图集并内嵌成 data URI（AC3/AC4）。
     * 串行（封面在前），单张 8s 预算，累计 data URI 长度 ≤ 4MB；超限/失败/非图片都**不中断**笔记。
     * 返回 { data, skip, fail, stats }：三张表 + 计数，交给 buildNote 渲染。
     * std: STD-007 | PIPL 2021 最小必要 | 只为本次作品取图；credentials:'omit'，不读 cookie/token，不落 storage
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | content-type 白名单；错误信息截断 80 字，不回显响应体
     */
    async function embedNoteImages(info) {
      const out = { data: {}, skip: {}, fail: {}, stats: { embedded: 0, skipped: 0, nonImage: 0 } };
      try {
        const i = info || {};
        const targets = [];
        const seen = new Set();
        const push = (u) => {
          const s = String(u == null ? '' : u).trim();
          if (!s || seen.has(s)) return;
          seen.add(s);
          targets.push(s);
        };
        push(i.cover);
        const imgs = Array.isArray(i.images) ? i.images : [];
        for (const u of imgs) push(u);
        let used = 0;
        let full = false;
        for (const url of targets) {
          // 预算已满：剩余全部跳过且不再发请求（避免无意义流量；正文仍写明原因）
          if (full) { out.skip[url] = '超出 4MB 总上限'; out.stats.skipped++; continue; }
          try {
            const res = await fetchWithTimeout(url, { credentials: 'omit' }, 8000);
            if (!res || res.ok === false) {
              out.fail[url] = 'HTTP ' + String((res && res.status) || '?');
              continue;
            }
            const rawType = res.headers && typeof res.headers.get === 'function'
              ? String(res.headers.get('content-type') || '')
              : '';
            const mime = DOUYIN.imageMime(rawType);
            if (!mime) {
              // AC4：非图片类型（text/html / svg / 空值）一律不转 base64，保留 URL，只记 debug + 计数
              out.stats.nonImage++;
              onLog({ type: 'notice', level: 'debug', text: `图片未内嵌（非图片类型）：${rawType || '(空)'}` });
              continue;
            }
            const buf = await res.arrayBuffer();
            const uri = DOUYIN.toDataUri(mime, buf);
            if (!uri) { out.fail[url] = '返回内容为空'; continue; }
            if (used + uri.length > DOUYIN.EMBED_MAX_BYTES) {
              out.skip[url] = '超出 4MB 总上限';
              out.stats.skipped++;
              full = true;
              continue;
            }
            used += uri.length;
            out.data[url] = uri;
            out.stats.embedded++;
          } catch (err) {
            out.fail[url] = safeText((err && err.message) || err, 80) || '取回失败';
          }
        }
      } catch (_) { /* 管线自身异常：保留已收集部分，绝不 throw（笔记必须照常产出） */ }
      return out;
    }

    if (DOUYIN) {
      tools.push(
        {
          name: 'douyin_info',
          description:
            '读取一个抖音作品的公开信息（文案 / 话题 / 点赞等数据 / 图文作品的图片链接 / 公开评论），只读、不落盘。用户问「这条抖音讲了什么 / 评论区怎么说」时用它；一次只处理一个作品，不遍历主页。',
          input_schema: DOUYIN_SCHEMA,
          // 运行期三态（schema 保持无 transcript 属性，见 spec C-1）：传 false 才强制关，其余按 auto
          run: async (input, ctx) => {
            const got = await captureDouyin(input);
            return formatDouyinInfo(got, await resolveTranscript(input, got, ctx));
          },
        },
        {
          name: 'douyin_note',
          description:
            '把一个抖音作品的文案/话题/数据/公开评论整理成 Obsidian 风格 Markdown 笔记（frontmatter + 文案/话题/数据/评论/可选逐字稿/可选画面文字），并下载成 .md 文件。用户贴抖音链接说「存成笔记 / 归档 / 导出 md」时用它；只想问内容时用 douyin_info。逐字稿与画面文字默认 auto：设置里配了抖音助手后端 token 就自动带（逐字稿约 30 秒 / 4 分钟视频，画面文字约 10–20 秒），没配就不请求并在笔记里提醒；传 transcript:false / ocr:false 可强制关、true 强制开。配了后端时逐字稿与画面文字都会自动带上；只要原始素材用 transcript:false / ocr:false。失败时文案笔记照常产出并写明原因。返回里的「完成度」行是汇报口径：有缺失时调用方不得说全部完成。',
          input_schema: DOUYIN_NOTE_SCHEMA,
          run: async (input, ctx) => {
            // R1：取数 → 逐字稿 → OCR → 笔记组装抽成 captureDouyinNote（douyin_batch 共用）；
            // 调用顺序与 buildNote 参数未变 → 返回的摘要与落盘内容逐字节不变。
            const note = await captureDouyinNote(input, ctx);
            const got = note.got;
            const tr = note.tr;
            const ocr = note.ocr;
            const embed = note.embed;
            const md = note.md;
            const name = note.name;
            const shortTitle = note.shortTitle;
            const noteId = note.noteId;
            // 自动入库（AC3）：awemeId 优先做 id → 同一作品重复保存是覆盖写，不堆重复条目
            // std: STD-103 | W3C Indexed Database API 3.0 | put 为 upsert（同 key 覆盖）
            const persisted = await persistNote(md, name, {
              title: shortTitle,
              author: got.info.author,
              url: got.url,
              awemeId: noteId,
              type: got.info.type,
              createdAt: nowFn(),
              source: 'douyin',
              folder: input && input.folder,
              tags: input && input.tags,
            });
            const commentLine = got.comments.length
              ? `· 评论：${got.comments.length} 条`
              : `· 评论：0 条（${got.commentsReason || '未取到'}）`;
            // 摘要行：未配置写提醒（去掉 NOTICE 自带的「逐字稿：」前缀，避免「逐字稿：逐字稿：」）
            const trLine = !tr ? ''
              : tr.unconfigured ? `· 逐字稿：${DOUYIN.TRANSCRIPT_UNCONFIGURED_NOTE.replace(/^逐字稿：/, '')}`
                : tr.ok ? `· 逐字稿：${transcriptCount(tr)} 段`
                  : `· 逐字稿未取到：${safeText(tr.reason, 60)}`;
            // AC3/AC4 摘要：仅在本次真的内嵌时出现（默认关不改变既有摘要行）
            const embedLine = embed
              ? `· 图片内嵌：${embed.stats.embedded} 张 · 跳过 ${embed.stats.skipped} · 非图片 ${embed.stats.nonImage}`
              : '';
            // 画面 OCR 摘要：只在本次真的请求/提醒时出现；未配置写提醒（单源常量，不手抄中文）
            // std: STD-086 | 项目既有约定（HANDOFF §3.1 中文单源）| 文案取自 DOUYIN.OCR_UNCONFIGURED_NOTE
            const ocrLine = !ocr ? ''
              : ocr.unconfigured ? `· ${DOUYIN.OCR_UNCONFIGURED_NOTE}`
                : ocr.ok
                  ? `· 画面文字：${ocr.segments.length} 段 · 截图 ${ocr.screenshots.length} 张`
                  : `· 画面文字未取到：${safeText(ocr.reason, 60)}`;
            // A3：完成度行是**汇报口径**——有缺失时调用方不得说「全部完成」。
            // 口径：视频笔记完整 = 逐字稿段数 > 0；图文没有逐字稿概念，直接算完整。
            // std: STD-004 | RFC 2119/8174 | MUST 先给完成度；MUST NOT 把「已保存」写成「已完成」
            const trSegsN = transcriptCount(tr);
            const ocrSegsN = ocr && ocr.ok === true && Array.isArray(ocr.segments) ? ocr.segments.length : 0;
            // 缺尾（只有录音路径有全长）：逐字稿段数 > 0 但覆盖不到片尾 → 完成度说「不完整」
            // std: STD-004 | RFC 2119/8174 | 「段数 > 0」不等于「整段转完」，缺尾必须显式
            const trGap = tr && tr.ok === true
              ? DOUYIN.incompletenessText(tr.coverage || DOUYIN.transcriptCoverage(tr.segments, tr.durationSec))
              : '';
            const completenessLine = got.info.type === 'image'
              ? '完成度：完整（图文作品，没有逐字稿概念）'
              : trSegsN > 0
                ? (trGap
                  ? `完成度：不完整（逐字稿 ${trSegsN} 段 · ${trGap.replace(/^完整性：/, '')}）`
                  : `完成度：完整（逐字稿 ${trSegsN} 段）`)
                : ocrSegsN > 0
                  ? `完成度：素材笔记（缺逐字稿；画面文字 ${ocrSegsN} 段）`
                  : '完成度：素材笔记（缺视频内文字）';
            // AC2：两项都取不到时首行加警示（图文作品不适用）；完成度行紧跟警示之后
            return withVideoTextWarning([
              completenessLine,
              `${saveNote ? `已保存笔记：${name}` : `笔记已生成但未落盘（宿主没提供下载回调）：${name}`}${noteSuffix(persisted)}`,
              `作者：${got.info.author || '未取到'} · 类型：${got.info.type === 'image' ? '图文' : '视频'} ${commentLine}${trLine ? ' ' + trLine : ''}${embedLine ? ' ' + embedLine : ''}${ocrLine ? ' ' + ocrLine : ''}`,
              '',
              '预览（前 900 字符）：',
              md.slice(0, 900),
            ], videoTextMissing({ image: got.info.type === 'image', transcript: tr, ocr: ocr })).join('\n');
          },
        },
        {
          // R3：多个单作品链接 → 一份系列笔记（串行 + 批内去重 + 断点续跑 + 失败进「未完成」）
          // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| DOUYIN_BATCH_SCHEMA（urls 必填）
          // std: STD-004 | RFC 2119/8174 | 只读：不点赞/收藏/关注/分享/评论；失败不中断、不编造内容
          name: 'douyin_batch',
          description:
            '把多个单作品链接（1–50 条）批量整理成一份「系列笔记」Markdown（frontmatter + 目录 + 每条小节 + 未完成小节）。串行逐条读取、按 awemeId 批内去重、两条间隔 ≥1.5s（默认 2500ms 防风控）、单条失败进「未完成」不中断；断点自动记在本机，再跑一次会跳过已完成（reset:true 重来）。逐字稿 / 画面文字默认 auto：设置里配了后端 token 就自动带，没配就不请求并提醒。**复用旧笔记**：reuse 未传 = auto（本机有完整旧笔记就直接用，不取数不转写）；reuse:false 全部重取。**重跑前先传 plan:true** 只读地拿到「可复用 / 需重取」清单给用户看，再问「复用还是重取」。只读：不点赞、不收藏、不关注、不评论、不输入。返回里的「完成度」行是汇报口径：有缺失时调用方不得说全部完成。',
          input_schema: DOUYIN_BATCH_SCHEMA,
          run: async (input, ctx) => captureDouyinBatch(input, ctx),
        },
        {
          name: 'douyin_transcript',
          description:
            '取一个抖音视频的语音逐字稿（带 [mm:ss] 时间戳的分段文本）。需要先在侧栏 ⚙ 设置里配置「抖音助手后端地址 + token」；浏览器把播放直链发给你的后端转写，约 30 秒+。**单条**用 url；**多条批量（多开）**传 urls（1–50 条）+ concurrency（1–100，默认 4）：直链/转写可并行，**录音兜底会自动串行占前台**（Chrome 同一窗口只有活动标签页稳定解码，多标签同时录音会 0 字节/半截）；**后台提交**传 `background:true`（需明确 url/urls，固定走后端 page_url；立即返回 jobId，不轮询、不开本机标签页、不录音；单个视频重复提交默认复用已有任务，要重转写传 fresh:true；单次最多 50 条，300 条请分 6 次或调用方自行分块）；**长视频分段**传 segments（2–20，需 record:true）把同一作品切段、逐段多起点录音再按序拼回（**录音串行，分段不提速**，只用于避开单段预算）；**无稿判定**：覆盖不到全长 >10s 时输出「完整性：缺尾 …· 建议重转写」。播放直链取不到时（作品页走 MSE 流式播放、内嵌数据里没有 play_addr）会自动改走页面内同源的详情接口取地址；仍然失败时可以传 `record:true` 取音（**实时 ≈ 视频时长**，需页面能播；不传 maxSeconds 时按视频时长、上限 5 小时；录音期间默认静音该标签页 muteTab）：默认 `engine:auto` 会先让**后端真实浏览器（Playwright）**打开作品页、读页面自己的签名详情取音频直链（健康检查 `browser=true` 时才走，约数秒，不依赖本机前台），失败再回退本地录音；`engine:local` 只本地，`engine:backend` 只后端、不本地回退。后台新开页的播放器需先激活一次（已自动处理）。用户明确要「逐字稿 / 完整文字稿 / 学习笔记」时用它；只要文案与评论用 douyin_info / douyin_note。**关掉 Chrome 后继续处理用 background:true；之后用 backend_jobs 查进度/保存/重试，侧栏「后台任务」也能看。**',
          input_schema: TRANSCRIPT_SCHEMA,
          run: async (input, ctx) => {
            // 先校验配置（未配置时零请求、零注入），再按「单条 / 多条并发」分流
            requireBackend();
            const i = input || {};
            if (i.background === true) return transcribeDouyinBackground(i, ctx);
            if (Array.isArray(i.urls)) return transcribeDouyinMulti(i, ctx);
            // 长视频分段：同一作品切 N 段，逐段多起点录音（前台锁串行），最后按序拼回
            if (i.record === true && Number(i.segments) > 1) return transcribeDouyinSegmented(i, ctx);
            return transcribeDouyinOne(i, ctx);
          },
        },
        {
          // AC1：抽帧 OCR 取画面文字 + 关键截图；与逐字稿同一个后端与 token（只走 authorization 头）
          // 轮询固定 180s（未决口径：不接受 maxWaitSec）；截图只列后端 /assets/ 公开只读地址，不下载
          // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| OCR_SCHEMA；默认值/上下限写 description + 运行期夹取
          // std: STD-058 | RFC 6750 | 凭据只放 Authorization: Bearer 头，不进 URL / 返回文本 / 笔记
          name: 'douyin_ocr',
          description:
            '取一个抖音视频的**画面文字**（抽帧 OCR，带 [mm:ss] 时间戳的分段）与关键截图地址。需要先在侧栏 ⚙ 设置里配置「抖音助手后端地址 + token」；浏览器把播放直链发给你的后端抽帧识别，默认最多 40 帧、1 秒间隔（4 分钟视频约 40 帧、10–20 秒）。截图是后端 /assets/ 的公开只读地址（只列 URL，不下载、不转存）。用户要「画面文字 / 截图 / 要完整」时用它；只要语音逐字稿用 douyin_transcript，只要文案与评论用 douyin_info / douyin_note。',
          input_schema: OCR_SCHEMA,
          run: async (input, ctx) => {
            requireBackend();
            const cap = await capturePlayAddr(input);
            const res = await ocrPlayAddr(cap.playAddr, {
              maxFrames: clampInt(input && input.maxFrames, 1, 80, DOUYIN.OCR_DEFAULT_MAX_FRAMES),
              intervalSec: clampNum(input && input.intervalSec, 0.5, 5, DOUYIN.OCR_DEFAULT_INTERVAL_SEC),
              signal: ctx && ctx.signal,
            });
            return formatOcr(res, cap);
          },
        },
        {
          name: 'douyin_collection',
          description:
            '把抖音收藏夹 / 合集 / 主页作品列表页里的多条作品批量整理成一个合集 Markdown（目录 + 每条小节 + 未完成小节）。默认不限量（跑完整列表；可用 limit 限制本次条数，上限 500），按 awemeId 全局去重（跨收藏夹/跨合集/跨次；dedupe:"off" 可关），串行逐条读取、间隔 ≥1.5s 防风控，单条失败进「未完成」不中断，支持断点续跑（reset:true 重来，forgetSeen:true 清空去重索引）。只读：不点赞、不收藏、不关注、不评论、不输入。',
          input_schema: COLLECTION_SCHEMA,
          run: async (input) => captureDouyinCollection(input),
        },
        {
          // AC1/AC2：与抖音工具同一 `if (DOUYIN)` 闸门（A1）—— 不加载 douyin.js = 17 且无 save_note
          // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| SAVE_NOTE_SCHEMA
          // std: STD-093 | Chrome 下载契约 | saveNote(content, filename, meta) 单文件下载；folder 交给 chrome.downloads 建目录
          name: 'save_note',
          description:
            '把助手生成/重构的 Markdown（如学习笔记）保存成本地 .md 文件并下载（下载目录/视频笔记/ 下自动建目录），同时写入笔记库。filename 会清洗（取最后一段、删非法字符、`..`→`.`、空名拒绝），content 按 UTF-8 上限 5 MB；folder 可选：传主题 / 分组 / 分类名（如「Rust 学习」）→ 视频笔记/Rust 学习/，省略 = 视频笔记/<平台>/<日期>/；平台由 source 指定（youtube / bilibili / douyin，不传 = 通用）；**tags 必填**：2–8 个标签 / 关键词 / 分类词（如 ["营销","定价","消费心理学"]），写入笔记库供搜索。只想回答不落盘时不要用它。',
          input_schema: SAVE_NOTE_SCHEMA,
          run: async (input) => runSaveNote(input),
        },
        {
          // 后台任务：后端是事实源（按 token 隔离）；列表/结果分页/宿主保存/失败重试。
          // 保存时正文只在宿主编排内流转，不进入模型上下文。
          name: 'backend_jobs',
          description:
            '查看 / 取回 / 保存 / 重试后台任务（同一个抖音助手后端里的转写/OCR 任务，按当前配置的 token 隔离）。list 列出 queued/running/done/failed；get 按页读结果（默认 50 段；长视频请分页或直接 save）；save 在宿主侧拉完整结果并保存成笔记，正文不会进入模型上下文；retry 只对失败且可恢复的任务重新排队（复用同一 jobId，不新建任务）。后台提交用 douyin_transcript({background:true})；同一视频重复提交默认复用已有任务，要重新转写传 fresh:true。',
          input_schema: BACKEND_JOBS_SCHEMA,
          run: async (input) => {
            const i = input || {};
            const action = String(i.action || 'list').trim().toLowerCase();
            if (action === 'list') {
              const limit = clampInt(i.limit, 1, 200, 50);
              const offset = clampInt(i.offset, 0, 1000000, 0);
              const res = await listBackendJobs({
                status: i.status || '',
                kind: i.kind || '',
                requestId: i.requestId || '',
                limit: limit,
                offset: offset,
              });
              return formatBackendJobsList(res);
            }
            if (action === 'get') {
              const jobId = String(i.jobId || '').trim();
              if (!jobId) throw new Error('get 需要 jobId。');
              const limit = clampInt(i.segmentsLimit, 1, 200, 50);
              const offset = clampInt(i.segmentsOffset, 0, 1000000, 0);
              const job = await getBackendJob(jobId, { segmentsOffset: offset, segmentsLimit: limit });
              const cfg = requireBackend();
              return formatBackendJobGetText(
                job,
                { offset: offset, limit: limit },
                DOUYIN.normalizeBase(cfg.base)
              );
            }
            if (action === 'save') {
              const jobId = String(i.jobId || '').trim();
              if (!jobId) throw new Error('save 需要 jobId。');
              const res = await saveBackendJob(jobId, {
                filename: i.filename,
                folder: i.folder,
                tags: i.tags,
                source: i.source,
              });
              const count = res.type === 'ocr'
                ? res.ocrSegments + ' 段画面文字 / ' + res.screenshots + ' 张截图'
                : res.segments + ' 段逐字稿';
              return '已保存任务结果：' + res.filename + '（' + count + '，' + res.bytes + ' 字节）'
                + noteSuffix(res.persisted);
            }
            if (action === 'retry') {
              const jobId = String(i.jobId || '').trim();
              if (!jobId) throw new Error('retry 需要 jobId。');
              const res = await retryBackendJob(jobId);
              return '重试请求已受理：' + String(res.job_id || jobId)
                + '（状态 ' + backendJobStatusLabel(res.status)
                + (res.requeued ? '，已重新排队' : '，无需重新排队') + '）';
            }
            throw new Error('action 只能是 list / get / save / retry。');
          },
        }
      );
    }

    /* ── B 站单作品：bili_info / bili_note（AC1–AC7）──────────────────────────────
     * 与抖音链路同构，但**独立闸门**：不加载 lib/bilibili.js ⇒ 工具数仍 24（只加载它 = 30，
     * 再加载 douyin.js = 37，即侧栏真实形态）。数字由 dev/test-bilibili.mjs [7][14] 断言看守。
     * 后端复用「抖音助手」配置（sidepanel.js 不可改，A6）：只发 media_url + referer + lang，
     * 中文文案单源在 lib/bilibili.js#errorText（宿主不手抄）。
     * std: STD-001 | Chrome MV3 scripting.executeScript | 页面 world 读 __INITIAL_STATE__，老 Chrome 退回隔离世界
     * std: STD-007 | PIPL 2021 最小必要 | 未配置后端零外发；ASR/OCR 只发当前作品直链 + Referer
     * std: STD-005 | OWASP ASVS 4.0.3 V9 | 只允许 https / loopback http；token 只进 authorization 头
     */
    const BILI_HTTP_MS = 20000;
    const BILI_POLL_MS = 2000;
    const BILI_OCR_WAIT_SEC = 180;

    /**
     * bili_info schema（AC1）：只看不发请求、不落盘，所以只有 url / comments。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；comments=integer；required 为空
     */
    const BILI_INFO_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'B 站视频链接 / b23.tv 短链 / 裸 BV 号；省略则用当前 B 站视频标签页' },
        comments: { type: 'integer', description: '最多取多少条公开评论：默认 20，上限 50' },
      },
      required: [],
    };

    /**
     * bili_note schema（AC7）：transcript / ocr 是 boolean 三态（未传 = auto），saveNote=false 只回预览。
     * 默认值与上下限写 description，运行期夹取（该 schema 子集不支持 default/minimum）。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| 10 属性、required ['tags']、布尔三态用 boolean
     */
    const BILI_NOTE_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'B 站视频链接 / b23.tv 短链 / 裸 BV 号；省略则用当前 B 站视频标签页' },
        p: { type: 'integer', description: '分 P 页号（覆盖链接里的 ?p=）：默认用链接里的页号，最小 1' },
        comments: { type: 'integer', description: '最多取多少条公开评论：默认 20，上限 50' },
        transcript: {
          type: 'boolean',
          description: '逐字稿三态：未传 = 自动（设置里配了 token 就转写，没配就不请求后端并在笔记里提醒）；false = 强制关；true = 强制开（没配 token 会写「未取到」）。无字幕时走 ASR，约 30 秒/4 分钟视频',
        },
        ocr: {
          type: 'boolean',
          description: '画面文字三态：未传 = 自动（配了 token 就抽帧，没配就不请求并在笔记里提醒）；false = 强制关；true = 强制开。默认 40 帧 / 1 秒间隔，约 10–20 秒；截图是后端 /assets/ 的公开只读地址（不下载）',
        },
        saveNote: { type: 'boolean', description: 'false = 只返回 md 预览、不落盘；默认 true（下载 .md 并入笔记库）' },
        ocrMaxFrames: { type: 'integer', description: '画面 OCR 最多抽多少帧：默认 40，夹到 1–80' },
        transcriptMaxWaitSec: { type: 'integer', description: '逐字稿最多等多久（秒）：默认 180，夹到 30–600' },
        folder: NOTE_FOLDER_PROP,
        tags: NOTE_TAGS_PROP,
      },
      required: ['tags'],
    };

    /** 页面注入的中文原因 → 统一失败语义（文案只在 lib/bilibili.js#errorText 维护一份） */
    function mapBiliError(msg) {
      const m = String(msg || '');
      if (/需要登录|登录后查看|扫码登录|请先登录/.test(m)) return BILIBILI.errorText('login');
      if (/不在 B 站页面|没有 document/.test(m)) return BILIBILI.errorText('no-tab');
      if (/页面结构变更|没在页面里找到|没找到 __INITIAL_STATE__/.test(m)) return BILIBILI.errorText('structure', m);
      return BILIBILI.errorText('empty', m);
    }

    /**
     * 输入 → { bvid, page, url }：短链只联网跟随**一次**；拿不到 BV 就报错（不猜、不回退当前标签页）。
     * std: STD-004 | RFC 2119/8174 | 解析不了就是解析不了，不得把没请求的作品当成本次结果
     */
    async function biliResolveUrl(text) {
      const s = String(text || '').trim();
      const parsed = BILIBILI.parseInput(s);
      if (parsed.bvid) return parsed;
      if (parsed.kind === 'short-url') {
        let next = '';
        try {
          const res = await fetchWithTimeout(parsed.shortUrl, { redirect: 'follow' }, 5000);
          next = String((res && res.url) || '');
        } catch (_) { next = ''; }
        const again = BILIBILI.parseInput(next);
        if (again.bvid) return again;
        throw new Error(BILIBILI.errorText('short-link'));
      }
      if (parsed.reason === 'unsupported-kind') throw new Error(BILIBILI.errorText('unsupported-kind', s.slice(0, 120)));
      if (parsed.reason === 'not-bilibili') throw new Error(BILIBILI.errorText('not-bilibili', s.slice(0, 120)));
      throw new Error(BILIBILI.errorText('no-bvid', s.slice(0, 120)));
    }

    /**
     * 复用 / 后台打开 B 站视频页：只复用 pathname 严格等于 /video/<bvid>（允许末尾 /）**且页号一致**的页。
     * 不满足就开一个静音后台页（created=true，调用方 finally 关）。
     * std: STD-004 | RFC 2119/8174 | 不得用子串匹配复用标签页（弹层/推荐位里也有 BV）
     */
    async function biliPickTab(bvid, page) {
      const wantPage = Number(page) > 1 ? Math.floor(Number(page)) : 1;
      const found = await chrome.tabs
        .query({ url: ['https://www.bilibili.com/video/*'] })
        .catch(() => []);
      const exact = (found || []).find((t) => {
        if (!t || t.id == null || t.status !== 'complete' || t.discarded) return false;
        let u;
        try { u = new URL(String(t.url || '')); } catch (_) { return false; }
        const p = String(u.pathname || '');
        if (!(p === '/video/' + bvid || p === '/video/' + bvid + '/')) return false;
        const raw = u.searchParams.get('p');
        const tp = raw && /^\d+$/.test(raw) ? Math.max(1, Math.floor(Number(raw))) : 1;
        return tp === wantPage;
      });
      if (exact) return { tabId: exact.id, created: false };
      const t = await chrome.tabs.create({ url: BILIBILI.videoUrl(bvid, wantPage), active: false });
      await chrome.tabs.update(t.id, { muted: true }).catch(() => {});
      const loaded = await waitForLoad(t.id, 25000);
      if (!loaded || loaded.status !== 'complete') {
        await chrome.tabs.remove(t.id).catch(() => {});
        throw new Error(BILIBILI.errorText('open-timeout'));
      }
      return { tabId: t.id, created: true };
    }

    /** B 站作品数据必须注入页面主世界（world:'MAIN'），否则 __INITIAL_STATE__ 恒 undefined */
    async function callBiliTab(fn, args, tabId) {
      try {
        return await callTab(fn, args, tabId, null, { world: 'MAIN' });
      } catch (err) {
        const m = String((err && err.message) || err);
        if (/world|csp|content security policy|invalid value|unexpected property|not supported|unsupported/i.test(m)) {
          return callTab(fn, args, tabId);
        }
        throw err;
      }
    }

    /**
     * 抓一个 B 站作品：url/BV → 作品数据 + 评论 + 播放源候选。
     * 身份不符（mismatch / unverified / no-such-page）一律抛错，**绝不交付**（I4）。
     * 评论失败不抛：comments:[] + commentsReason。
     * std: STD-004 | RFC 2119/8174 | 身份由页面自证；取不到或对不上 → 不产出笔记
     */
    async function biliCapture(input) {
      if (!BILIBILI) throw new Error('lib/bilibili.js 没加载（它必须先于 lib/host-chrome.js 引入）。');
      const i = input || {};
      const rawComments = i.comments;
      const nComments = Number(rawComments);
      const limit = rawComments === undefined || rawComments === null || rawComments === ''
        ? BILIBILI.COMMENT_LIMIT_DEFAULT
        : Math.min(50, Math.max(1, Number.isFinite(nComments) ? Math.floor(nComments) : BILIBILI.COMMENT_LIMIT_DEFAULT));

      const rawInput = String(i.url || '').trim();
      let parsed;
      let sourceUrl = '';
      if (rawInput) {
        parsed = await biliResolveUrl(rawInput);
        sourceUrl = rawInput;
      } else {
        const tabId = await currentTabId();
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const p = tab && tab.url ? BILIBILI.parseInput(tab.url) : null;
        if (!p || !p.bvid) throw new Error(BILIBILI.errorText('no-tab'));
        parsed = p;
        sourceUrl = String(tab.url || '');
      }
      const pageRaw = i.p;
      const page = (pageRaw === undefined || pageRaw === null || pageRaw === ''
        || !Number.isFinite(Number(pageRaw)))
        ? (parsed.page || 1)
        : Math.max(1, Math.floor(Number(pageRaw)));
      const bvid = parsed.bvid;
      const canonical = BILIBILI.videoUrl(bvid, page);

      let active = await biliPickTab(bvid, page);
      try {
        let infoRes;
        try {
          infoRes = await callBiliTab(PAGE.biliInfo, [bvid], active.tabId);
        } catch (err) {
          throw new Error(mapBiliError(String((err && err.message) || err)));
        }
        if (!infoRes || infoRes.ok !== true) {
          throw new Error(mapBiliError(String((infoRes && infoRes.__err) || '')));
        }
        const info = BILIBILI.normalizeInfo(infoRes.raw, { bvid, page });
        const verdict = BILIBILI.judgeIdentity(info, infoRes.pageIdentity, bvid, page);
        if (verdict.ok !== true) {
          throw new Error(BILIBILI.errorText(verdict.kind || 'unverified',
            `${bvid} ≠ ${verdict.id || '(无身份)'}（${verdict.source || 'unknown'}）`));
        }

        // 评论：只读 DOM，失败不抛（笔记照常产出）
        let comments = [];
        let commentsReason = '';
        try {
          const got = await callBiliTab(PAGE.biliComments, [limit], active.tabId);
          if (!got || got.ok !== true) {
            commentsReason = BILIBILI.errorText('comments');
          } else {
            const norm = BILIBILI.normalizeComments(got.comments, limit);
            comments = norm.comments;
            if (!comments.length) {
              commentsReason = got.login ? '未登录'
                : got.hasArea === false ? '评论区未加载（页面没有评论区节点）'
                  : '有限次读取内没有读到评论';
            }
          }
        } catch (_) {
          commentsReason = BILIBILI.errorText('comments');
        }

        const raw = infoRes.raw || {};
        const playAddr = BILIBILI.pickPlayAddr(raw.playinfo, raw.videoSrc);
        return {
          bvid: bvid,
          page: page,
          info: info,
          comments: comments,
          commentsReason: commentsReason,
          playAddr: playAddr,
          url: sourceUrl || canonical,
          canonicalUrl: canonical,
          pageIdentity: infoRes.pageIdentity || {},
        };
      } finally {
        if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
      }
    }

    /** bili_info 的纯文本报告（标题 / UP / 时长 / 发布 / 统计 / 简介前 300 / 评论 N 条） */
    function formatBiliInfo(got) {
      const i = got.info || {};
      const st = i.stat || {};
      const known = i.statsKnown !== false;
      const found = i.statsFound && typeof i.statsFound === 'object' ? i.statsFound : null;
      // std: STD-004 | RFC 2119/8174 | 未知统计写「未取到」，不写 0
      const cnt = (k) => ((known && (!found || found[k] !== false)) ? BILIBILI.formatCount(st[k]) : '未取到');
      const title = String(i.title || '').replace(/\s+/g, ' ').trim();
      const lines = [];
      lines.push(`标题：${title || '(未取到)'}`);
      lines.push(`UP主：${i.owner && i.owner.name ? i.owner.name : '未取到'}` +
        `${i.owner && i.owner.mid ? '（' + i.owner.mid + '）' : ''}`);
      lines.push(
        `类型：${i.type === 'video-multi' ? '多 P 视频' : '视频'}` +
        ` · 时长：${BILIBILI.formatDuration(i.duration) || '未取到'}` +
        ` · 发布：${i.pubDate || '未取到'}` +
        `${got.page > 1 ? ' · 分 P：' + got.page + (i.pageTitle ? ' ' + i.pageTitle : '') : ''}`
      );
      lines.push(
        `数据：播放 ${cnt('view')} · 弹幕 ${cnt('danmaku')} · 评论 ${cnt('reply')} · ` +
        `收藏 ${cnt('favorite')} · 投币 ${cnt('coin')} · 点赞 ${cnt('like')} · 分享 ${cnt('share')}` +
        (!known ? '（页面没有提供互动数据：这是「未取到」，不是 0）' : '')
      );
      lines.push(`简介（前 300 字）：${title && i.desc ? String(i.desc).slice(0, 300) : (i.desc ? String(i.desc).slice(0, 300) : '（无简介）')}`);
      if (got.comments.length) {
        lines.push(`评论（${got.comments.length} 条，来自页面公开评论）：`);
        for (const c of got.comments) {
          const who = String(c.author || '匿名').replace(/\s+/g, ' ').slice(0, 40);
          const like = c.likes ? `（赞 ${BILIBILI.formatCount(c.likes)}）` : '';
          lines.push(`- ${who}${like}：${String(c.text).replace(/\s+/g, ' ').slice(0, 400)}`);
        }
      } else {
        lines.push(`评论：0 条（原因：${got.commentsReason || '未取到'}）`);
      }
      lines.push('', `来源：${got.canonicalUrl || got.url}`);
      if (got.playAddr && got.playAddr.reason) lines.push(`播放源：${got.playAddr.reason}${got.playAddr.detail ? '（' + got.playAddr.detail + '）' : ''}`);
      return lines.join('\n');
    }

    /** 多 P 时的页号后缀：pages>1 才写 · P{n}（单 P 不打扰） */
    function biliPageSuffix(got) {
      const pages = got && got.info && Array.isArray(got.info.pages) ? got.info.pages.length : 0;
      const page = Number(got && got.page) || 1;
      return pages > 1 ? ` · P${page}` : '';
    }

    /**
     * 逐字稿纯文本（工具输出，不落盘）：首行摘要 + 每行 `[mm:ss] 文本`。
     * std: STD-004 | RFC 2119/8174 | 0 段 ≠ 没有语音：段数如实写，失败由上层抛错
     * std: STD-011 | CommonMark 0.30 + GFM | 正文纯文本；独立 --- 行由 sanitizeBody 消掉
     */
    function formatBiliTranscript(res, got, elapsedMs) {
      const segs = Array.isArray(res && res.segments) ? res.segments : [];
      const i = (got && got.info) || {};
      const title = BILIBILI.noteTitle(i);
      const lang = safeText(res && res.language, 40) || '未标注';
      const sec = Math.max(0, Math.round((Number(elapsedMs) || 0) / 1000));
      const out = [`逐字稿：${title}${biliPageSuffix(got)} · 语言 ${lang} · ${segs.length} 段 · ${sec}s`, ''];
      for (const s of segs) {
        out.push(`[${BILIBILI.formatTimestamp(s.start)}] ${BILIBILI.sanitizeBody(String(s.text || '').replace(/\s+/g, ' ').trim())}`);
      }
      return out.join('\n').replace(/\n+$/, '');
    }

    /**
     * 画面文字纯文本：首行摘要 + `[mm:ss]` 分段 + `## 截图`（最多 20 条，超出只报数量）。
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 截图只写后端 /assets/ 白名单绝对地址（纯函数层已过滤），不下载不转存
     * std: STD-007 | PIPL 2021 最小必要 | 外域截图被丢弃只报数量，不回显地址
     */
    function formatBiliOcr(res, got) {
      const segs = Array.isArray(res && res.segments) ? res.segments : [];
      const shots = Array.isArray(res && res.screenshots) ? res.screenshots : [];
      const dropped = Math.max(0, Math.floor(Number(res && res.droppedScreenshots) || 0));
      const i = (got && got.info) || {};
      const title = BILIBILI.noteTitle(i);
      const sec = Math.max(0, Math.round((Number(res && res.elapsedMs) || 0) / 1000));
      const out = [`画面文字：${title}${biliPageSuffix(got)} · ${segs.length} 段 · 截图 ${shots.length} 张 · ${sec}s`, ''];
      for (const s of segs) {
        out.push(`[${BILIBILI.formatTimestamp(s.start)}] ${BILIBILI.sanitizeBody(String(s.text || '').replace(/\s+/g, ' ').trim())}`);
      }
      out.push('');
      out.push('## 截图');
      out.push('');
      if (shots.length) {
        for (const s of shots.slice(0, BILIBILI.OCR_NOTE_SCREENSHOTS)) {
          out.push(`![t=${BILIBILI.formatTimestamp(s.t)}](${s.url})`);
        }
        if (shots.length > BILIBILI.OCR_NOTE_SCREENSHOTS) {
          out.push(`另有 ${shots.length - BILIBILI.OCR_NOTE_SCREENSHOTS} 张未列出`);
        }
      } else {
        out.push('（没有截图）');
      }
      if (dropped > 0) out.push(`另有 ${dropped} 张外域截图被丢弃`);
      return out.join('\n').replace(/\n+$/, '');
    }

    /* ── B 站后端客户端（media_url + referer）──────────────────────────────────────
     * 不复用 DOUYIN 文案/函数：B 站链路在 douyin.js 未加载时也必须能跑。
     * std: STD-057/STD-058 | RFC 9110 + RFC 6750 | 202=已受理必须轮询；401 不重试；token 只在 Authorization 头
     */
    function biliBackend() {
      const cfg = douyinBackend();
      return { base: cfg.base, token: cfg.token };
    }

    /** 调用前校验：token 空 → backend-unconfigured；base 非法 → backend-url；**零请求**即失败 */
    function biliRequireBackend() {
      const cfg = biliBackend();
      if (!cfg.token) throw new Error(BILIBILI.errorText('backend-unconfigured'));
      const base = BILIBILI.normalizeBase(cfg.base);
      if (!base || !BILIBILI.isAllowedBackend(cfg.base)) throw new Error(BILIBILI.errorText('backend-url'));
      return { base: base, token: cfg.token };
    }

    /** 单次 HTTP：20s 预算 + credentials:'omit' + 外部 signal 桥接；返回 {status, json, detail} */
    async function biliFetchJson(url, init, ms) {
      const spec = init || {};
      const ext = spec.signal || null;
      if (ext && ext.aborted) throw new Error(BILIBILI.errorText('cancelled'));
      const budget = Math.max(1000, Math.floor(Number(ms) || BILI_HTTP_MS));
      let ac = null;
      if (typeof AbortController === 'function') {
        try { ac = new AbortController(); } catch (_) { ac = null; }
      }
      let onAbort = null;
      if (ac && ext && typeof ext.addEventListener === 'function') {
        onAbort = () => { try { ac.abort(); } catch (_) {} };
        try { ext.addEventListener('abort', onAbort, { once: true }); } catch (_) { onAbort = null; }
      }
      const reqInit = Object.assign({ credentials: 'omit' }, spec);
      delete reqInit.signal;
      if (ac) reqInit.signal = ac.signal;
      let timedOut = false;
      let timer = null;
      let res = null;
      try {
        const req = fetch(String(url), reqInit);
        if (ac && typeof setTimeout === 'function') {
          const cutoff = new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              try { ac.abort(); } catch (_) {}
              reject(new Error('__timeout'));
            }, budget);
          });
          res = await Promise.race([req, cutoff]);
        } else {
          res = await req;
        }
      } catch (err) {
        if (timedOut) throw new Error(BILIBILI.errorText('transcript-timeout'));
        if (ext && ext.aborted) throw new Error(BILIBILI.errorText('cancelled'));
        throw new Error(BILIBILI.errorText('transcript-network', safeText((err && err.message) || err, 120)));
      } finally {
        if (timer) clearTimeout(timer);
        if (ac && ext && onAbort && typeof ext.removeEventListener === 'function') {
          try { ext.removeEventListener('abort', onAbort); } catch (_) {}
        }
      }
      const status = Number(res && res.status) || 0;
      let body = '';
      try {
        body = typeof res.text === 'function' ? String(await res.text()) : '';
        if (!body && typeof res.json === 'function') body = JSON.stringify(await res.json());
      } catch (_) { body = ''; }
      let json = null;
      try { json = body ? JSON.parse(body) : null; } catch (_) { json = null; }
      return { status: status, json: json, detail: body.slice(0, 400) };
    }

    function biliMapTranscriptError(status, detail) {
      const s = Number(status) || 0;
      const d = safeText(detail, 200);
      if (s === 401 || s === 403) return new Error(BILIBILI.errorText('transcript-auth'));
      if (s === 429) return new Error(BILIBILI.errorText('transcript-rate'));
      if (s >= 500) return new Error(BILIBILI.errorText('transcript-server', 'HTTP ' + s + (d ? ' ' + d : '')));
      if (s === 0) return new Error(BILIBILI.errorText('transcript-network'));
      return new Error(BILIBILI.errorText('transcript-failed', 'HTTP ' + s + (d ? ' ' + d : '')));
    }

    function biliMapOcrError(status, detail) {
      const s = Number(status) || 0;
      const d = safeText(detail, 200);
      if (s === 404 || s === 405 || s === 501) return new Error(BILIBILI.errorText('ocr-unavailable'));
      if (s === 401 || s === 403) return new Error(BILIBILI.errorText('ocr-auth'));
      if (s === 429) return new Error(BILIBILI.errorText('ocr-rate'));
      if (s >= 500) return new Error(BILIBILI.errorText('ocr-server', 'HTTP ' + s + (d ? ' ' + d : '')));
      if (s === 0) return new Error(BILIBILI.errorText('transcript-network'));
      return new Error(BILIBILI.errorText('ocr-failed', 'HTTP ' + s + (d ? ' ' + d : '')));
    }

    /** biliFetchJson 内部的超时文案是「转写超时」：OCR 里改写成 ocr-timeout（否则用户会看到错的原因） */
    function biliOcrWrap(e) {
      const msg = String((e && e.message) || e);
      if (msg === BILIBILI.errorText('transcript-timeout') || msg.indexOf('转写超时') >= 0) {
        return new Error(BILIBILI.errorText('ocr-timeout'));
      }
      return e;
    }

    /**
     * 播放直链 → 后端转写 → 有界轮询。
     * body 固定 `{ media_url, referer, lang:'zh' }`；只接受 202 + jobId；轮询 ≤ ceil(maxWaitSec/2)+1 次。
     * std: STD-057 | RFC 9110 | 202 是已受理不是完成，必须轮询；一次 POST 不重试
     * std: STD-058 | RFC 6750 | 凭据只放 Authorization: Bearer 头
     */
    async function biliTranscribe(mediaUrl, spec) {
      const s = spec || {};
      if (!BILIBILI.isAllowedMediaUrl(mediaUrl)) {
        throw new Error(BILIBILI.errorText('no-play-addr', '播放地址不在白名单内'));
      }
      const cfg = biliRequireBackend();
      const signal = s.signal || null;
      const checkAbort = () => {
        if (signal && signal.aborted) throw new Error(BILIBILI.errorText('cancelled'));
      };
      const maxWaitSec = clampWaitSec(s.maxWaitSec);
      checkAbort();
      const started = nowFn();

      const post = await biliFetchJson(cfg.base + '/v1/transcribe', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          media_url: String(mediaUrl),
          referer: BILIBILI.BILIBILI_REFERER,
          lang: 'zh',
        }),
        signal: signal,
      }, BILI_HTTP_MS);
      if (post.status !== 202) throw biliMapTranscriptError(post.status, post.detail);
      const jobId = post.json && (post.json.jobId || post.json.job_id);
      if (!jobId) throw new Error(BILIBILI.errorText('transcript-server', '受理响应里没有 jobId'));
      const jobUrl = cfg.base + '/v1/jobs/' + encodeURIComponent(String(jobId));

      const maxPolls = Math.ceil((maxWaitSec * 1000) / BILI_POLL_MS) + 1;
      let polls = 0;
      while (polls < maxPolls) {
        checkAbort();
        if (nowFn() - started > maxWaitSec * 1000) break;
        await sleepFn(BILI_POLL_MS);
        checkAbort();
        polls++;
        const got = await biliFetchJson(jobUrl, {
          headers: { authorization: 'Bearer ' + cfg.token },
          signal: signal,
        }, BILI_HTTP_MS);
        if (got.status !== 200) throw biliMapTranscriptError(got.status, got.detail);
        const job = got.json || {};
        const state2 = String(job.status || '').toLowerCase();
        if (state2 === 'failed' || state2 === 'error') {
          throw new Error(BILIBILI.errorText('transcript-failed', safeText(job.error, 200)));
        }
        if (state2 === 'done' || state2 === 'completed' || state2 === 'success') {
          const segments = BILIBILI.normalizeSegments(job.segments);
          if (!segments.length) throw new Error(BILIBILI.errorText('transcript-empty'));
          return {
            jobId: String(jobId),
            language: safeText(job.language, 40),
            segments: segments,
            elapsedMs: Math.max(0, nowFn() - started),
            polls: polls,
          };
        }
      }
      throw new Error(BILIBILI.errorText('transcript-timeout'));
    }

    /**
     * 播放直链（视频轨）→ 后端抽帧 OCR → 有界轮询（固定 180s）。
     * body 固定 `{ media_url, referer, max_frames, interval_sec }`；接受 202/200 + jobId。
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 截图只接受后端 /assets/ 路径（纯函数层白名单），外域整条丢弃并计数
     * std: STD-004 | RFC 2119/8174 | 0 段且 0 截图 = 失败（ocr-empty），不写「视频没有内容」
     */
    async function biliOcr(mediaUrl, spec) {
      const s = spec || {};
      const maxFrames = clampInt(s.maxFrames, 1, 80, BILIBILI.OCR_DEFAULT_MAX_FRAMES);
      const intervalSec = clampNum(s.intervalSec, 0.5, 5, BILIBILI.OCR_DEFAULT_INTERVAL_SEC);
      if (!BILIBILI.isAllowedMediaUrl(mediaUrl)) {
        throw new Error(BILIBILI.errorText('no-play-addr', '播放地址不在白名单内'));
      }
      const cfg = biliRequireBackend();
      const signal = s.signal || null;
      const checkAbort = () => {
        if (signal && signal.aborted) throw new Error(BILIBILI.errorText('cancelled'));
      };
      checkAbort();
      const started = nowFn();

      let post;
      try {
        post = await biliFetchJson(cfg.base + '/v1/ocr', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
          body: JSON.stringify({
            media_url: String(mediaUrl),
            referer: BILIBILI.BILIBILI_REFERER,
            max_frames: maxFrames,
            interval_sec: intervalSec,
          }),
          signal: signal,
        }, BILI_HTTP_MS);
      } catch (e) {
        throw biliOcrWrap(e);
      }
      if (post.status !== 202 && post.status !== 200) throw biliMapOcrError(post.status, post.detail);
      const jobId = post.json && (post.json.jobId || post.json.job_id);
      if (!jobId) throw new Error(BILIBILI.errorText('ocr-server', '受理响应里没有 jobId'));
      const jobUrl = cfg.base + '/v1/jobs/' + encodeURIComponent(String(jobId));

      const maxPolls = Math.ceil((BILI_OCR_WAIT_SEC * 1000) / BILI_POLL_MS) + 1;
      let polls = 0;
      while (polls < maxPolls) {
        checkAbort();
        if (nowFn() - started > BILI_OCR_WAIT_SEC * 1000) break;
        await sleepFn(BILI_POLL_MS);
        checkAbort();
        polls++;
        let got;
        try {
          got = await biliFetchJson(jobUrl, {
            headers: { authorization: 'Bearer ' + cfg.token },
            signal: signal,
          }, BILI_HTTP_MS);
        } catch (e) {
          throw biliOcrWrap(e);
        }
        if (got.status !== 200) throw biliMapOcrError(got.status, got.detail);
        const job = got.json || {};
        const state2 = String(job.status || '').toLowerCase();
        if (state2 === 'failed' || state2 === 'error') {
          throw new Error(BILIBILI.errorText('ocr-failed', safeText(job.error, 200)));
        }
        if (state2 === 'done' || state2 === 'completed' || state2 === 'success') {
          const segments = BILIBILI.normalizeSegments(job.ocr_segments || job.segments);
          const shots = BILIBILI.normalizeScreenshots(job.screenshots, cfg.base);
          if (!segments.length && !shots.screenshots.length) throw new Error(BILIBILI.errorText('ocr-empty'));
          return {
            jobId: String(jobId),
            language: safeText(job.language, 40),
            segments: segments,
            screenshots: shots.screenshots,
            droppedScreenshots: shots.dropped,
            elapsedMs: Math.max(0, nowFn() - started),
            polls: polls,
          };
        }
      }
      throw new Error(BILIBILI.errorText('ocr-timeout'));
    }

    /**
     * 逐字稿三态编排：unconfigured → 零请求 + 提醒对象；!requested → null；否则取 audio 直链后提交。
     * 任何异常只记 reason（笔记照常产出）。
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 严格三态，不做 truthy 兜底
     * std: STD-007 | PIPL 2021 最小必要 | 未配置分支不发任何请求
     */
    async function resolveBiliTranscript(input, got, ctx) {
      const decided = BILIBILI.transcriptMode(input && input.transcript, backendConfigured());
      if (decided.unconfigured) {
        return { requested: true, ok: false, unconfigured: true, language: '', segments: [], reason: '' };
      }
      if (!decided.requested) return null;
      try {
        const pa = got && got.playAddr;
        if (!pa || pa.ok !== true) {
          throw new Error(BILIBILI.errorText(pa && pa.reason === 'blocked-domain' ? 'blocked-domain' : 'no-play-addr', (pa && pa.detail) || ''));
        }
        if (!pa.audio) throw new Error(BILIBILI.errorText('no-play-addr', '这个页面没有可用的音频直链'));
        const res = await biliTranscribe(pa.audio, {
          maxWaitSec: (input || {}).transcriptMaxWaitSec,
          signal: ctx && ctx.signal,
        });
        return { requested: true, ok: true, unconfigured: false, language: res.language, segments: res.segments, reason: '' };
      } catch (err) {
        return {
          requested: true,
          ok: false,
          unconfigured: false,
          language: '',
          segments: [],
          reason: safeText((err && err.message) || err, 200) || '未取到逐字稿',
        };
      }
    }

    /** 画面文字三态编排（与逐字稿同构）；base 一并返回，供 buildNote 把截图拼成绝对地址 */
    async function resolveBiliOcr(input, got, ctx) {
      const decided = BILIBILI.ocrMode(input && input.ocr, backendConfigured());
      const base = BILIBILI.normalizeBase(biliBackend().base);
      if (decided.unconfigured) {
        return {
          requested: true, ok: false, unconfigured: true, base: base, language: '',
          segments: [], screenshots: [], droppedScreenshots: 0, elapsedMs: 0, reason: '',
        };
      }
      if (!decided.requested) return null;
      try {
        const pa = got && got.playAddr;
        if (!pa || pa.ok !== true) {
          throw new Error(BILIBILI.errorText(pa && pa.reason === 'blocked-domain' ? 'blocked-domain' : 'no-play-addr', (pa && pa.detail) || ''));
        }
        if (!pa.video) throw new Error(BILIBILI.errorText('no-play-addr', '这个页面没有可用的视频直链'));
        const res = await biliOcr(pa.video, {
          maxFrames: (input || {}).ocrMaxFrames,
          signal: ctx && ctx.signal,
        });
        return {
          requested: true,
          ok: true,
          unconfigured: false,
          base: BILIBILI.normalizeBase(biliBackend().base),
          language: res.language,
          segments: res.segments,
          screenshots: res.screenshots,
          droppedScreenshots: res.droppedScreenshots,
          elapsedMs: res.elapsedMs,
          reason: '',
        };
      } catch (err) {
        return {
          requested: true,
          ok: false,
          unconfigured: false,
          base: BILIBILI.normalizeBase(biliBackend().base),
          language: '',
          segments: [],
          screenshots: [],
          droppedScreenshots: 0,
          elapsedMs: 0,
          reason: safeText((err && err.message) || err, 200) || '未取到画面文字',
        };
      }
    }

    /* ── 合集 / 系列批量工具 schema（spec AC1）────────────────────────────────────
     * 只表达形状与语义：默认值与上下限写在 description，运行期夹取（schema 子集不支持 default/minimum）。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；url/limit/intervalMs/reset/tags；required ['tags']
     * std: STD-009 | SemVer 2.0.0 | 新工具独立 schema，不改既有工具参数
     */
    const BILI_COLLECTION_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'B 站合集 / 系列列表页（space.bilibili.com/<mid>/lists/<sid> 或 /channel/seriesdetail、/channel/collectiondetail）；省略则用当前标签页（当前页必须是列表页）' },
        limit: { type: 'integer', description: '最多处理多少条：默认不限量（0 或省略 = 不限），上限 500；只约束本次批次，不影响枚举' },
        intervalMs: { type: 'integer', description: '两条之间的最小间隔（毫秒）：默认 2500，下限 1500，上限 60000' },
        reset: { type: 'boolean', description: 'true = 只清空当前列表的进度重新开始（不动全局去重索引 bili:seen）；默认 false' },
        folder: NOTE_FOLDER_PROP,
        tags: NOTE_TAGS_PROP,
      },
      required: ['tags'],
    };

    /* ── 三新工具 schema（AC1）──────────────────────────────────────────────────
     * 只表达形状与语义：默认值与上下限写在 description，运行期夹取（schema 子集不支持 default/minimum）。
     * AC1 要求三个 name 字符串在宿主文件里各只出现 1 次 → 注释/描述里不得再写完整 name 字面量。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；transcript/ocr required []、bili_batch required ['tags']；默认值与边界写 description + 运行期夹取
     * std: STD-009 | SemVer 2.0.0 | 新工具独立 schema，不改既有工具参数
     */
    const BILI_TRANSCRIPT_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'B 站视频链接 / b23.tv 短链 / 裸 BV 号；省略则用当前 B 站视频标签页' },
        p: { type: 'integer', description: '分 P 页号（覆盖链接 ?p=）：默认用链接里的页号，最小 1' },
        maxWaitSec: { type: 'integer', description: '最多等多久（秒）：默认 180，夹到 30–600' },
      },
      required: [],
    };

    const BILI_OCR_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'B 站视频链接 / b23.tv 短链 / 裸 BV 号；省略则用当前 B 站视频标签页（同逐字稿工具）' },
        p: { type: 'integer', description: '分 P 页号（覆盖链接 ?p=）：默认用链接里的页号，最小 1' },
        ocrMaxFrames: { type: 'integer', description: '最多抽多少帧：默认 40，夹到 1–80（间隔固定 1 秒）' },
      },
      required: [],
    };

    const BILI_BATCH_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: '单个 B 站视频链接 / 短链 / 裸 BV；与 urls 二选一，省略则用当前标签页' },
        urls: { type: 'array', items: { type: 'string' }, description: '多条链接（1–50）：每条各自展开分 P；与 url 同给时 urls 优先' },
        pStart: { type: 'integer', description: '起始页号：默认 1' },
        pEnd: { type: 'integer', description: '结束页号：默认最后一页' },
        limit: { type: 'integer', description: '本次最多处理多少页：默认 500，夹到 1–500（只约束本次批次，不影响页范围展开）' },
        intervalMs: { type: 'integer', description: '相邻两页最小间隔（毫秒）：默认 2500，下限 1500，上限 60000' },
        reset: { type: 'boolean', description: 'true = 清空本视频的分 P 进度重新开始（不动 bili:seen）；默认 false' },
        transcript: { type: 'boolean', description: '逐字稿三态：未传 = auto（配了后端才转写）；false 强制关；true 强制开' },
        ocr: { type: 'boolean', description: '画面文字：默认 false（成本 × 页数）；true 才抽帧' },
        folder: NOTE_FOLDER_PROP,
        tags: NOTE_TAGS_PROP,
      },
      required: ['tags'],
    };

    /* 独立闸门：不加载 lib/bilibili.js ⇒ 24；只加载 ⇒ 30；再加载 douyin.js ⇒ 37（侧栏真实形态）。 */
    if (BILIBILI) {
      tools.push(
        {
          name: 'bili_info',
          description:
            '读取单个 B 站视频作品的公开信息（标题 / UP主 / 时长 / 发布 / 统计 / 简介 / 公开评论），只读、不落盘、**不发任何后端请求**。用户问「这条 B 站视频讲了什么 / 评论区怎么说」时用它；一次只处理一个作品（分 P 只处理指定页）。身份以页面路径的 BV 为准，对不上就报错。',
          input_schema: BILI_INFO_SCHEMA,
          run: async (input) => {
            const got = await biliCapture(input);
            return formatBiliInfo(got);
          },
        },
        {
          name: 'bili_note',
          description:
            '把一个 B 站视频作品整理成 Obsidian 风格 Markdown 笔记（frontmatter + 简介 / 数据 / 评论 + 可选 `## 逐字稿` / `## 画面文字` / `## 截图`）并下载、入笔记库。`transcript` / `ocr` 未传 = auto：设置里配了后端 token 就自动带（无字幕时走 ASR，约 30 秒/4 分钟视频；画面文字约 10–20 秒），没配就不请求并在笔记里写一行提醒；传 false 强制关、true 强制开。`saveNote:false` 只返回 md 预览不落盘。文件名 `<标题> - <bvid>.md`；身份不符（页面 BV ≠ 请求 BV）不落盘、不交付。只读：不点赞/投币/收藏/关注/发评论。',
          input_schema: BILI_NOTE_SCHEMA,
          run: async (input, ctx) => {
            const got = await biliCapture(input);
            // 逐字稿 / 画面文字都是附加项：失败只记原因，绝不中断笔记
            const tr = await resolveBiliTranscript(input, got, ctx);
            const ocr = await resolveBiliOcr(input, got, ctx);
            // fetched 默认按东八区取当天（不传 UTC 日期，避免 CST 00:00–08:00 写成前一天）
            const md = BILIBILI.buildNote(got.info, got.comments, {
              url: got.url,
              page: got.page,
              source: 'bilibili-page',
              commentSource: got.comments.length ? 'dom' : (got.commentsReason || ''),
              transcript: tr || undefined,
              ocr: ocr || undefined,
            });
            const shortTitle = BILIBILI.noteTitle(got.info);
            const name = BILIBILI.fileName(shortTitle, got.bvid);
            // saveNote:false = 只回预览，不落盘（严格 === false，不做 truthy 兜底）
            // std: STD-032 | OWASP ASVS 4.0.3 V5 | 布尔入参显式判定
            if (input && input.saveNote === false) {
              // AC2：预览分支同样给警示（与落盘分支同判定、同首行）
              return withVideoTextWarning([
                `笔记已生成（saveNote:false，未落盘）：${name}`,
                '',
                '预览（前 900 字符）：',
                md.slice(0, 900),
              ], videoTextMissing({ transcript: tr, ocr: ocr })).join('\n');
            }
            // 入库复用既有 persistNote：awemeId 传 bvid（唯一 id 键，不改 schema）
            // std: STD-103 | W3C Indexed Database API 3.0 | 先下载再入库；同 bvid 重复保存 = upsert
            const persisted = await persistNote(md, name, {
              title: shortTitle,
              author: got.info.owner && got.info.owner.name,
              url: got.url,
              awemeId: got.bvid,
              type: got.info.type,
              createdAt: nowFn(),
              source: 'bilibili',
              folder: input && input.folder,
              tags: input && input.tags,
            });
            const commentLine = got.comments.length
              ? `· 评论：${got.comments.length} 条`
              : `· 评论：0 条（${got.commentsReason || '未取到'}）`;
            const trLine = !tr ? ''
              : tr.unconfigured ? `· 逐字稿：${BILIBILI.TRANSCRIPT_UNCONFIGURED_NOTE.replace(/^逐字稿：/, '')}`
                : tr.ok ? `· 逐字稿：${tr.segments.length} 段`
                  : `· 逐字稿未取到：${safeText(tr.reason, 60)}`;
            const ocrLine = !ocr ? ''
              : ocr.unconfigured ? `· ${BILIBILI.OCR_UNCONFIGURED_NOTE}`
                : ocr.ok ? `· 画面文字：${ocr.segments.length} 段 · 截图 ${ocr.screenshots.length} 张`
                  : `· 画面文字未取到：${safeText(ocr.reason, 60)}`;
            // AC2：两项都取不到时首行加警示
            return withVideoTextWarning([
              `${saveNote ? `已保存笔记：${name}` : `笔记已生成但未落盘（宿主没提供下载回调）：${name}`}${noteSuffix(persisted)}`,
              `UP主：${(got.info.owner && got.info.owner.name) || '未取到'} · 类型：${got.info.type === 'video-multi' ? '多 P 视频' : '视频'}${commentLine}${trLine ? ' ' + trLine : ''}${ocrLine ? ' ' + ocrLine : ''}`,
              '',
              '预览（前 900 字符）：',
              md.slice(0, 900),
            ], videoTextMissing({ transcript: tr, ocr: ocr })).join('\n');
          },
        },
        {
          // AC1/AC3/AC4/AC5：在 if (BILIBILI) 闸门内（不加载 bilibili.js 时不注册）
          // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| BILI_COLLECTION_SCHEMA；默认值与边界写 description + 运行期夹取
          name: 'bili_collection',
          description:
            '把一个 B 站合集 / 系列页里的多条视频批量整理成一个合集 Markdown（目录 + 每条小节 + 未完成小节）。默认不限量（跑完整个列表；可用 limit 限制本次条数，上限 500），按 BV 号全局去重（跨系列/跨次），串行逐条读取、间隔 ≥1500ms（默认 2500）防风控，单条失败进「未完成」不中断，支持断点续跑（reset:true 只清当前列表进度）。只读：不点赞、不投币、不收藏、不关注、不发评论。',
          input_schema: BILI_COLLECTION_SCHEMA,
          run: async (input, ctx) => captureBiliCollection(input, ctx),
        },
        {
          // AC1/AC3：在既有 if (BILIBILI) 闸门内；后端前置校验必须先于任何取数（未配置 = 零注入零请求）
          // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| BILI_TRANSCRIPT_SCHEMA；默认值与边界写 description + 运行期夹取
          // std: STD-007 | PIPL 2021 最小必要 | 未配 token 时连页面注入都不发生
          name: 'bili_transcript',
          description:
            '只要**单个 B 站视频的逐字稿**（`[mm:ss]` 分段文本），不落盘、不生成笔记 —— 与 bili_note 的分工：要整篇学习笔记（简介 / 数据 / 评论 / 逐字稿）用 bili_note，只想要逐字稿用这个。需要先在 ⚙ 设置里配「后端地址 + token」：未配置会直接报中文原因、**零请求零注入**；一次只处理一个作品（分 P 用 `p` 或链接里的 `?p=`）。只用页面拿到的播放音频直链 + Referer 发给后端，不上传 cookie。0 段会如实报「不代表没有语音」。',
          input_schema: BILI_TRANSCRIPT_SCHEMA,
          run: async (input, ctx) => {
            biliRequireBackend(); // 必须在 biliCapture 之前（AC3：零请求零注入）
            const t0 = nowFn();
            const got = await biliCapture(input);
            const tr = await resolveBiliTranscript(
              { transcript: true, transcriptMaxWaitSec: input && input.maxWaitSec }, got, ctx
            );
            if (!tr || tr.ok !== true) throw new Error((tr && tr.reason) || BILIBILI.errorText('transcript-failed'));
            if (!Array.isArray(tr.segments) || !tr.segments.length) throw new Error(BILIBILI.errorText('transcript-empty'));
            return formatBiliTranscript(tr, got, nowFn() - t0);
          },
        },
        {
          // AC1/AC3：同上闸门与前置校验
          // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| BILI_OCR_SCHEMA
          // std: STD-005 | OWASP ASVS 4.0.3 V5 | 截图只列后端 /assets/ 白名单地址，不下载
          name: 'bili_ocr',
          description:
            '只要**单个 B 站视频的画面文字**（抽帧 OCR，`[mm:ss]` 分段）+ 关键截图地址，不落盘 —— 与 bili_note 的分工：整篇学习笔记用 bili_note，只想要画面文字用这个。同一后端同一 token，`ocrMaxFrames` 默认 40（1–80）、间隔固定 1 秒；截图是后端 `/assets/` 的公开只读地址（**只列 URL、不下载**），最多列 20 条；不做本地 OCR。未配置后端 → 中文可归因 + 零请求零注入；0 段且 0 截图 = 失败（不冒充「视频没有内容」）。',
          input_schema: BILI_OCR_SCHEMA,
          run: async (input, ctx) => {
            biliRequireBackend(); // 必须在 biliCapture 之前（AC3）
            const got = await biliCapture(input);
            const ocr = await resolveBiliOcr(
              { ocr: true, ocrMaxFrames: input && input.ocrMaxFrames }, got, ctx
            );
            if (!ocr || ocr.ok !== true) throw new Error((ocr && ocr.reason) || BILIBILI.errorText('ocr-failed'));
            const nSeg = Array.isArray(ocr.segments) ? ocr.segments.length : 0;
            const nShot = Array.isArray(ocr.screenshots) ? ocr.screenshots.length : 0;
            if (!nSeg && !nShot) throw new Error(BILIBILI.errorText('ocr-empty'));
            return formatBiliOcr(ocr, got);
          },
        },
        {
          // AC1/AC4：多 P 批量 —— 一条多 P 视频（或 urls 多条链接）→ 一份「B 站多P」md
          // std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| BILI_BATCH_SCHEMA
          // std: STD-009 | SemVer 2.0.0 | ?p=N 单页语义与既有工具完全一致，不改既有工具
          name: 'bili_batch',
          description:
            '把**一条多 P 视频**（或 `urls` 多条链接）的多个分 P 批量整理成**一份**「B 站多P」Markdown（4 列目录 + 每页小节 + 未完成）。页范围 `pStart`/`pEnd`（默认全页，本次上限 `limit` 默认 500 页），按 `BV+cid` 去重，串行逐页处理、相邻两页间隔 ≥1500ms（默认 2500），单页失败进「未完成」不中断，支持断点续跑（`reset:true` 只清本视频进度，不动 bili:seen）。链接里显式 `?p=N` 且未给 pStart/pEnd 时只处理第 N 页（与单页工具语义一致）。逐字稿 auto（配了后端才转写），画面 OCR 默认关（成本 × 页数）。**只读**：不点赞 / 不投币 / 不收藏 / 不关注 / 不发评论。',
          input_schema: BILI_BATCH_SCHEMA,
          run: async (input, ctx) => captureBiliBatch(input, ctx),
        }
      );
    }

    /**
     * 笔记库工具（决策：独立闸门）。
     * sidepanel.html 加载 lib/notes.js + lib/notes-store.js 才注册；不加载时工具数仍是 24
     * （笔记三件套 +3：抖音 31 → 34；数字由 dev/test-host.mjs:515 / dev/test-notes.mjs:215 断言看守），与 `if (DOUYIN)` 闸门解耦（D2）。
     * 三个工具只碰本机 IndexedDB：不联网、不碰下载目录里的文件（I6/I7）。
     * std: STD-105 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；required 只列真正必填；边界写 description + 运行期夹取
     * std: STD-104 | Chrome Extensions Manifest V3 平台约定（side panel / 扩展页）| 侧栏同源 IndexedDB；不新增 permissions
     */
    if (NOTES && NOTES_STORE) {
      tools.push(
        {
          name: 'note_list',
          description:
            '列出/搜索笔记库（浏览器本地 IndexedDB 里保存过的笔记）。按标题 / 作者 / 标签 / 链接 / 目录搜索，每条返回可复制的 id、标题、作者、时间、大小、标签、目录；要读正文用 note_get。不联网、不上传。',
          input_schema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '搜索词（匹配标题 / 作者 / 标签 / 链接 / 目录）；省略 = 全部' },
              limit: { type: 'integer', description: '最多返回多少条：默认 20，上限 100' },
            },
            required: [],
          },
          run: async (input) => {
            const rawQuery = input && typeof input.query === 'string' ? input.query : '';
            const kw = rawQuery.trim();
            const limit = clampInt(input && input.limit, 1, 100, 20);
            const all = await NOTES_STORE.list();
            const rows = NOTES.sortNotes(NOTES.searchNotes(Array.isArray(all) ? all : [], rawQuery), 'newest');
            if (!rows.length) {
              return kw
                ? `没有匹配「${kw}」的笔记。`
                : '笔记库还是空的。保存笔记（如生成抖音笔记）后会自动出现在这里。';
            }
            const show = rows.slice(0, limit);
            const lines = [`笔记库：共 ${rows.length} 条${kw ? `（匹配「${kw}」）` : ''}，显示 ${show.length} 条`, ''];
            show.forEach((e, i) => {
              const row = e || {};
              const title = String(row.title || row.filename || '(无标题)');
              const tags = Array.isArray(row.tags) ? row.tags.map(String).filter(Boolean) : [];
              lines.push(`${i + 1}. [${String(row.id || '')}] ${title}`);
              lines.push(
                `   作者：${String(row.author || '未取到')} · 时间：${formatNoteTime(row.createdAt)}` +
                ` · 大小：${formatNoteSize(row)}${row.folder ? ` · 目录：${String(row.folder)}` : ''}` +
                `${tags.length ? ` · 标签：${tags.join('、')}` : ''}` +
                `${row.contentOmitted ? ' · 正文未入库（>5MB）' : ''}`
              );
            });
            if (rows.length > show.length) {
              lines.push('', `还有 ${rows.length - show.length} 条没显示：加 query 缩小范围，或传更大的 limit（上限 100）。`);
            }
            return lines.join('\n');
          },
        },
        {
          name: 'note_get',
          description:
            '读取笔记库里某条笔记的正文（id 来自 note_list）。长笔记分段返回：每段最多 8000 字，尾部提示继续传 offset，避免一次把整篇塞进对话。',
          input_schema: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '笔记 id（note_list 结果里的 [id]）' },
              offset: { type: 'integer', description: '从第几个字符开始：默认 0' },
              limit: { type: 'integer', description: '本段最多多少字符：默认 8000，上限 8000' },
            },
            required: ['id'],
          },
          run: async (input) => {
            const id = String((input && input.id) || '').trim();
            if (!id) throw new Error('缺少 id（笔记的 id，可从 note_list 结果里的 [id] 复制）。');
            const entry = await NOTES_STORE.get(id);
            if (!entry) throw new Error(`没有 id 为「${id}」的笔记（可能已删除；用 note_list 查看现有 id）。`);
            const content = String(entry.content == null ? '' : entry.content);
            const total = content.length;
            const offset = clampInt(input && input.offset, 0, total, 0);
            const limit = clampInt(input && input.limit, 1, 8000, 8000);
            const end = Math.min(total, offset + limit);
            const head = [
              `笔记：${String(entry.title || entry.filename || '(无标题)')}（id：${entry.id}）`,
              `作者：${String(entry.author || '未取到')} · 时间：${formatNoteTime(entry.createdAt)} · 大小：${formatNoteSize(entry)}`,
            ];
            if (entry.url) head.push(`链接：${String(entry.url)}`);
            if (entry.folder) head.push(`目录：${String(entry.folder)}`);
            if (Array.isArray(entry.tags) && entry.tags.length) head.push(`标签：${entry.tags.join('、')}`);
            head.push('');
            if (entry.contentOmitted) {
              head.push('正文未入库（超过 5 MB，只保存了元信息）。');
              return head.join('\n');
            }
            if (!total) {
              head.push('（正文为空）');
              return head.join('\n');
            }
            head.push(content.slice(offset, end));
            head.push('');
            head.push(`共 ${total} 字，本段 ${offset}–${end}，${end >= total ? '已到末尾' : `继续传 offset=${end}`}`);
            return head.join('\n');
          },
        },
        {
          name: 'note_delete',
          description:
            '从笔记库删除一条笔记的索引（不动已下载的 .md 文件）。用户说「把这条笔记从库里删掉 / 清理笔记库」时用；删除不可撤销。',
          input_schema: {
            type: 'object',
            properties: { id: { type: 'string', description: '笔记 id（note_list 结果里的 [id]）' } },
            required: ['id'],
          },
          run: async (input) => {
            const id = String((input && input.id) || '').trim();
            if (!id) throw new Error('缺少 id（笔记的 id，可从 note_list 结果里的 [id] 复制）。');
            const entry = await NOTES_STORE.get(id);
            if (!entry) throw new Error(`没有 id 为「${id}」的笔记（可能已删除；用 note_list 查看现有 id）。`);
            await NOTES_STORE.remove(id);
            // std: STD-109 | PIPL 2021（删除权）| 删除只删索引；文件在下载目录，提示用户手动删
            return `已从笔记库删除索引：${String(entry.title || entry.filename || id)}（id：${id}）。文件仍在下载目录，需要手动删除。`;
          },
        }
      );
    }

    /**
     * YouTube 播放列表批量工具（spec AC2）。
     * **必须挂在 `if (VIDEO)` 闸门**：dev/test-host.mjs 不加载 lib/video.js → 不注册 → 仍是 24 条（数字由 dev/test-host.mjs:515 断言看守）。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| 5 属性、required ['tags']；默认/边界写 description
     * std: STD-009 | SemVer 2.0.0 | 新工具，既有工具 schema 零变更
     */
    const YT_COLLECTION_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'YouTube 播放列表链接（youtube.com/playlist?list=… 或带 list= 的 watch 链接）；省略则用当前标签页（当前页必须是播放列表）' },
        limit: { type: 'integer', description: '最多处理多少条：默认不限量（0 或省略 = 不限），上限 500；只约束本次批次，不影响枚举' },
        intervalMs: { type: 'integer', description: '两条之间的最小间隔（毫秒）：默认 2500，下限 1500，上限 60000' },
        reset: { type: 'boolean', description: 'true = 只清空当前播放列表的进度重新开始（不动全局去重索引 youtube:seen）；默认 false' },
        folder: NOTE_FOLDER_PROP,
        tags: NOTE_TAGS_PROP,
      },
      required: ['tags'],
    };

    if (VIDEO) {
      tools.push({
        name: 'youtube_collection',
        description:
          '把一个 YouTube 播放列表里的多条视频批量整理成一个合集 Markdown（目录 + 每条小节 + 未完成小节）。默认不限量（可用 limit 限制本次条数，上限 500），按 videoId 全局去重（跨列表/跨次），串行逐条读取、间隔 ≥1500ms（默认 2500），字幕优先、无字幕按 auto 走后端 ASR（配了后端才请求），画面 OCR 恒关，单条失败进「未完成」不中断，支持断点续跑（reset:true 只清当前列表进度）。只读：不订阅、不点赞、不收藏、不发评论。',
        input_schema: YT_COLLECTION_SCHEMA,
        run: async (input, ctx) => captureYouTubeCollection(input, ctx),
      });
    }

    /**
     * 抓一个 YouTube 视频的元数据（**不因「没有字幕轨」而抛错**）。
     * 字幕只是主路径之一：无字幕时由 resolveYouTubeTranscript 按三态决定「后端 ASR / 跳过 / 提醒」。
     * 仍然抛错的情形：player 响应残缺（限流/抖动）、不可播放（LOGIN_REQUIRED / ERROR / UNPLAYABLE 等）、
     *   strict 下没有匹配的轨道、timedtext 取不到或解析不出来 —— 这些都不是「没字幕」。
     * std: STD-004 | RFC 2119/8174 | 缺字幕 ≠ 缺内容；响应残缺也不能冒充「这个视频没字幕」
     * std: STD-001 | Chrome MV3 scripting.executeScript | youtubePlayer 显式 world:'MAIN'：
     *   页面数据优先分支要读 window.ytInitialPlayerResponse（隔离世界读不到页面全局）
     */
    /**
     * 字幕轨存在、但正文取不到时的**降级返回**（不 throw）：
     * 笔记层据此写「逐字稿未取到：<reason>」，显式取字幕的工具据此抛同一句中文原因。
     * 不重试、不转 ASR、不上传（空正文不是「取流失败」，上传配额换不来文字）。
     * std: STD-158 | RFC 9110（2022）| 空正文不属于可兜底的取流错误，不触发上传兜底
     * std: STD-004 | RFC 2119/8174 | caption_type 照实写（轨道真的存在），不改写成 unknown
     */
    function degradedCaption(videoId, pr, tracks, picked, activeTab, reason) {
      const totalSec = (pr && pr.lengthSeconds) || 0;
      return {
        videoId: videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title: (pr && pr.title) || '',
        channel: (pr && pr.channel) || '',
        channelId: (pr && pr.channelId) || '',
        durationText: totalSec ? VIDEO.formatDuration(totalSec) : '',
        uploadDate: (pr && pr.uploadDate) || '',
        description: (pr && pr.description) || '',
        chaptersRaw: (pr && pr.chaptersRaw) || [],
        tracks: tracks,
        picked: picked,
        segments: [],
        captionType: String((picked && picked.track && picked.track.kind) || '') === 'asr' ? 'auto' : 'manual',
        captionEmpty: true,
        captionEmptyReason: reason,
        tabId: (activeTab && activeTab.created) ? 0 : (Number(activeTab && activeTab.tabId) || 0),
      };
    }

    async function captureYouTube(input) {
      if (!VIDEO || !VIDEO.videoId) throw new Error('lib/video.js 没加载（它必须先于 lib/host-chrome.js 引入）');
      const raw = String((input && input.url) || '').trim();
      if (!raw) throw new Error('缺少 url（YouTube 视频链接或 11 位视频 id）。');
      const videoId = VIDEO.videoId(raw);
      if (!videoId) {
        throw new Error('这不是 YouTube 链接。本项目只支持 YouTube 视频；其他站点需要对应的站点工具。');
      }

      let activeTab = await pickYouTubeTab(videoId);
      try {
        /* 客户端顺序在页面函数里（矩阵：visionos → tv_samsung → ANDROID → IOS，见 lib/page-fns.js#youtubePlayer）：
         * 宿主不再自己钉客户端，只处理两种抖动：
         *  1) YouTube 加载后二次导航 → 注入报 "Frame with ID 0 was removed"，换个标签页重来
         *  2) 偶发返回「playability OK 但没有 captions」→ 隔 800ms 用 ANDROID 再确认一次
         *     （请求预算：矩阵一次最多 4 次；重确认只 1 次，不把矩阵再跑一遍）
         * std: STD-004 | RFC 2119/8174 | 「没字幕」要有两个来源都确认，不能一次空响应就下结论
         */
        let pr = null;
        let lastErr = null;
        for (let i = 0; i < 2; i++) {
          try {
            pr = await callTab(PAGE.youtubePlayer, [videoId, null, null], activeTab.tabId, null, { world: 'MAIN' });
            break;
          } catch (err) {
            lastErr = err;
            const msg = String((err && err.message) || err);
            const transient = /Frame with ID|No frame|was removed|页面还没做过|Cannot access/i.test(msg);
            if (i === 0 && transient) {
              if (activeTab.created) await chrome.tabs.remove(activeTab.tabId).catch(() => {});
              activeTab = await pickYouTubeTab(videoId);
              continue;
            }
            throw err;
          }
        }
        if (!pr) throw lastErr || new Error('拿不到播放信息（页面注入连续失败）。');
        // 偶发「能播但没轨」：同客户端重发一次（矩阵已把 4 个客户端都试过，这里只补一次机会）
        if (pr && pr.ok !== false && pr.source !== 'page' && String(pr.playability || '') === 'OK' && !(pr.tracks || []).length) {
          await sleep(800);
          const again = await callTab(PAGE.youtubePlayer, [videoId, 'ANDROID', '20.10.38'], activeTab.tabId, null, { world: 'MAIN' }).catch(() => null);
          if (again && again.ok !== false && (again.tracks || []).length) pr = again;
        }
        // AC3：player 自证的 videoId 与请求不一致时，先等 1200ms 重取一次（只一次）；缺失不判死
        // std: STD-001 | Chrome MV3 scripting.executeScript | 重取仍用同一 tab 与 world:'MAIN'
        // std: STD-005 | OWASP ASVS 4.0.3 V5 | 身份不成立就不交付（fail-closed）
        if (pr && pr.videoId && !VIDEO.identityOk(pr.videoId, videoId)) {
          await sleepFn(VIDEO_TEXT_RETRY_MS);
          pr = await callTab(PAGE.youtubePlayer, [videoId, null, null], activeTab.tabId, null, { world: 'MAIN' });
          if (!pr) throw new Error(VIDEO.errorText('mismatch'));
          if (pr.videoId && !VIDEO.identityOk(pr.videoId, videoId)) throw new Error(VIDEO.errorText('mismatch'));
        }
        // 归因顺序：**先判播放能力，再看轨道**。
        // 反过来（先看 tracks 为空）会把 LOGIN_REQUIRED / UNPLAYABLE 误报成「限流/抖动」，
        // 用户按限流去等一会儿重试，永远自愈不了。
        // 判据是 playability（youtubePlayer 恒 ok:true，playability 才是结论）；保留 ok:false 兼容旧响应。
        // std: STD-004 | RFC 2119/8174 | 已知原因必须给已知原因，不得降级成「可能限流」
        const play = String((pr && pr.playability) || '');
        const why = pr && pr.reason ? '：' + pr.reason : '';
        if (play === 'LOGIN_REQUIRED') {
          throw new Error('YouTube 要求登录/机器人验证（当前网络出口被判定为机器人）：请先在浏览器直接打开这个视频确认能播；必要时换网络出口或登录 YouTube 再试。');
        }
        if (play === 'ERROR' || play === 'UNPLAYABLE') {
          throw new Error(`这个视频不可播放（${play}）：可能是私享/已删除/地区限制。`);
        }
        if (pr.ok === false) {
          throw new Error(`没拿到播放信息（playability=${play || '未知'}${why}）。请重新打开该视频页确认可正常播放后再试。`);
        }
        if (play && play !== 'OK') {
          throw new Error(`这个视频当前拿不到播放信息（playability=${play}${why}）。请重新打开该视频页确认可正常播放后再试。`);
        }
        const tracks = pr.tracks || [];
        if (!tracks.length) {
          // 矩阵里每个客户端都返回过、且响应完整 → 可以下"没字幕"的结论；
          // 响应残缺（连标题都没有）说明是限流/抖动，不能对用户说"这个视频没字幕"
          if (!pr.title) {
            throw new Error('这次没拿到字幕轨道，而且 player 响应是残缺的（连标题都没有）——多半是 YouTube 限流或接口抖动，过一会儿重试即可。这不代表这个视频没有字幕。');
          }
          const totalSec = pr.lengthSeconds || 0;
          return {
            videoId,
            // tabId：仅供内部「页面内分块取流」用（不进 Markdown、不进笔记库）。
            // 为 null/0 表示这张 watch 页是本工具临时开的（captureYouTube 的 finally 会关掉），不可用于取流。
            // std: STD-001 | Chrome MV3 scripting.executeScript | 只在「复用用户已有页面」时把 tab 交给取流层
            tabId: activeTab.created ? 0 : (Number(activeTab.tabId) || 0),
            url: `https://www.youtube.com/watch?v=${videoId}`,
            title: pr.title || '',
            channel: pr.channel || '',
            channelId: pr.channelId || '',
            durationText: totalSec ? VIDEO.formatDuration(totalSec) : '',
            uploadDate: pr.uploadDate || '',
            description: pr.description || '',
            chaptersRaw: pr.chaptersRaw || [],
            tracks: [],
            picked: null,
            segments: [],
            captionType: '',
            tabId: activeTab.created ? 0 : (Number(activeTab.tabId) || 0),
          };
        }
        const picked = VIDEO.pickTrack(tracks, (input && input.lang) || 'auto', {
          strict: !!(input && input.strict),
          defaultIndex: pr.defaultCaptionTrackIndex,
        });
        if (!picked) {
          throw new Error(`没有匹配 "${(input && input.lang) || ''}" 的字幕轨道（现有：${tracks.map(VIDEO.describeTrack).join('，')}）。strict 模式下不回退，换个 lang 或去掉 strict。`);
        }

        // 正文先在扩展侧取（实测 200 可用）；为空再回页面里取一次
        let xml = '';
        try {
          const r = await fetch(picked.track.baseUrl, { credentials: 'omit' });
          if (r && r.ok) xml = await r.text();
        } catch (_) {}
        if (!xml || !xml.trim()) {
          const r2 = await callTab(PAGE.youtubeCaptionText, [picked.track.baseUrl], activeTab.tabId);
          if (r2 && r2.ok && r2.text) xml = r2.text;
        }
        if (!xml || !xml.trim()) {
          // 字幕轨在、正文空：**不 throw**。笔记照常产出，只把可归因原因写进笔记（video_note），
          // 显式取字幕的 video_transcript 由工具层把同一句原因抛给用户。
          // std: STD-004 | RFC 2119/8174 | 「有字幕但拿不到正文」≠「没字幕」≠「没内容」
          return degradedCaption(videoId, pr, tracks, picked, activeTab, CAPTION_EMPTY_REASON);
        }
        const segments = VIDEO.parseTimedtext(xml);
        if (!segments.length) {
          return degradedCaption(videoId, pr, tracks, picked, activeTab, CAPTION_UNPARSABLE_REASON);
        }

        const last = segments[segments.length - 1];
        const totalSec = pr.lengthSeconds || (last ? last.start + last.dur : 0);
        return {
          videoId,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          title: pr.title || '',
          channel: pr.channel || '',
          channelId: pr.channelId || '',
          durationText: totalSec ? VIDEO.formatDuration(totalSec) : '',
          uploadDate: pr.uploadDate || '',
          description: pr.description || '',
          chaptersRaw: pr.chaptersRaw || [],
          tracks,
          picked,
          segments,
          captionType: String(picked.track.kind || '') === 'asr' ? 'auto' : 'manual',
          tabId: activeTab.created ? 0 : (Number(activeTab.tabId) || 0),
        };
      } finally {
        if (activeTab.created) await chrome.tabs.remove(activeTab.tabId).catch(() => {});
      }
    }

    /**
     * 字幕薄包装：保持既有调用者语义（无轨道 → 抛原文案）。
     * 4 条既有错误文案逐字不变（e2e-video 与历史排障都依赖）：
     *   响应残缺 / 没有字幕轨道 / 没有匹配 lang / 字幕接口空内容。
     * 新的 video_* 工具用 captureYouTube（不抛），旧调用者仍可用这一层。
     */
    async function captureCaptions(input) {
      const cap = await captureYouTube(input);
      if (!cap.tracks.length) {
        throw new Error('这个视频没有字幕轨道：YouTube 既没提供人工字幕，也没提供自动字幕。这类视频只能本地语音转写，本项目暂不支持。');
      }
      return cap;
    }

    /**
     * player 接口只认 youtube.com 的页面 origin（扩展 origin 会被 403），
     * 所以要有一个 youtube 页面可注入。
     *
     * **只复用「同一个视频」的页面**：pathname 必须精确等于 `/watch` 且 `v=<请求的 videoId>`
     * （允许 `m.youtube.com`）。为什么不再「随便挑一个 complete 的 youtube 标签」：
     * 用户常开着十几个 YouTube 标签，挑中的陈旧页往往处在登录墙/残留播放器状态，
     * player 返回 LOGIN_REQUIRED 或残缺 title，最后被归因成「YouTube 限流」——误报就是这么来的。
     * 没有精确匹配就**后台新开**这张视频页（active:false + muted:true，等加载 ≤25s），
     * created=true，由调用方 finally 关掉；绝不拿别的视频页冒充。
     * 打开的是视频页而不是首页：首页上下文的 player 响应更容易被裁成残缺（连标题都没有）。
     * std: STD-004 | RFC 2119/8174 | 标签页复用只认路径同一性 + 目标 id，不做「任意页面」兜底
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 不把未验证的页面上下文当成请求目标的执行环境
     */
    async function pickYouTubeTab(videoId) {
      const want = String(videoId || '').trim();
      const found = await chrome.tabs
        .query({ url: ['https://www.youtube.com/*', 'https://m.youtube.com/*'] })
        .catch(() => []);
      const exact = want
        ? (found || []).find((t) => {
          if (!t || t.id == null || t.status !== 'complete' || t.discarded) return false;
          let u = null;
          try { u = new URL(String(t.url || '')); } catch (_) { return false; }
          if (u.pathname !== '/watch') return false;
          return String(u.searchParams.get('v') || '') === want;
        })
        : null;
      if (exact) return { tabId: exact.id, created: false };
      const url = want
        ? `https://www.youtube.com/watch?v=${encodeURIComponent(want)}&hl=en`
        : 'https://www.youtube.com/';
      const t = await chrome.tabs.create({ url, active: false });
      await chrome.tabs.update(t.id, { muted: true }).catch(() => {});
      const loaded = await waitForLoad(t.id, 25000);
      if (!loaded || loaded.status !== 'complete') {
        await chrome.tabs.remove(t.id).catch(() => {});
        throw new Error('后台打开 youtube 页面超时，拿不到 INNERTUBE_API_KEY 就发不了 player 请求。');
      }
      return { tabId: t.id, created: true };
    }

    /* ── YouTube 增强：googlevideo 直链 → 用户自己的后端 ASR / OCR ─────────────────
     * 形状照抄 B 站链路（biliTranscribe / biliOcr），但**不复用**它们：
     *   lib/douyin.js / lib/bilibili.js 在禁止清单内，且它们内部硬编码 DOUYIN/BILIBILI 文案；
     *   YouTube 工具是无条件注册的（不依赖这两个模块加载）。
     * 不变量：未配置不发请求；只有一次 POST（不重试）；轮询有界；abort 后不再发请求；
     *   token 只出现在 authorization 头，绝不进 URL / 返回值 / 日志 / 笔记。
     * std: STD-004 | RFC 9110 / RFC 6750 | 202 = 已受理必须轮询；401 不重试；Bearer 只放 Authorization 头
     * std: STD-005 | OWASP ASVS 4.0.3 V5/V9 | 直链白名单 + 三态严格布尔 + 传输只允许 https（http 仅 loopback）
     * std: STD-007 | PIPL 2021 最小必要 | 只发本条视频的 googlevideo 直链 + Referer；credentials:'omit'
     * std: STD-013 | 项目既有约定（中文单源）| 文案全部来自 lib/video.js#errorText / *_UNCONFIGURED_NOTE
     */
    const YT_HTTP_MS = 20000;
    const YT_POLL_MS = 2000;
    const YT_OCR_WAIT_SEC = 180;
    // 上传兜底的网络预算（直链取字节 60s/块；multipart 上传 120s）
    // std: STD-158 | RFC 9110（2022）| 每个请求都自带超时预算，不无限等
    const YT_MEDIA_MS = 60000;
    const YT_UPLOAD_MS = 120000;
    /* 页面内取流的块大小：1 MiB。真机实测（2026-12-12）：同一 itag 140 直链在页面上下文里
     * 1 MiB Range → 206、body 可读；宿主路径 8 MiB 首发即 403。块小一点换取「稳定 206」。
     * std: STD-158 | RFC 9110（2022）| Range 粒度是本实现的策略，收流语义不变（累计到 60 MiB 停）
     */
    const YT_PAGE_CHUNK_BYTES = 1024 * 1024;
    /* 单个页面分块的墙钟上限。页面侧 fetch 没有 AbortController 兜底（page-fns 只做 Range 取流），
     * 2026-12-12 真机实测：9.5MB 取到第 10 块后下一次请求 >90s 不返回（CDN 限速 + 无超时），
     * 整次取流就永远不结束。45s 高于实测单块 10–35s，超时按「候选在页面通道不可用」处理（回落扩展）。
     * std: STD-164 | WHATWG Fetch | 出站请求必须有界；挂死不等于失败，必须显式超时
     */
    const YT_PAGE_CHUNK_MS = 45000;

    /* ── 「后端没有 YouTube 出口」记忆（24h）──────────────────────────────────
     * 事实：用户本地用代理，但后端（mf01，国内）直连 *.googlevideo.com 必然
     * `Network is unreachable`。以前每次 ASR 都先浪费 20–60s 才转上传。
     * 这里把「直链投递失败且原因是出口不可达」记到本机 storage，24h 内直接走上传；
     * `forceDirect:true` 可忽略记忆重试（用户换了网络/后端也能自愈）。
     * std: STD-039 | Chrome Extensions storage API（MV3, chrome.storage.local）| 只存本机，读写 try/catch
     * std: STD-158 | RFC 9110（2022）| 记忆只影响「先试哪条路」，不改变 401/429/超时的归因
     */
    const YT_NO_EGRESS_KEY = 'yt:noEgressAt';
    const YT_NO_EGRESS_MS = 24 * 60 * 60 * 1000;

    /** 读记忆：epoch ms；没有 / 坏值 / storage 不可用 → 0 */
    async function readYtNoEgressAt() {
      const s = collectionStorage();
      if (!s) return 0;
      try {
        const got = await s.get(YT_NO_EGRESS_KEY);
        const raw = got && got[YT_NO_EGRESS_KEY];
        const n = typeof raw === 'string' ? Date.parse(raw) : Number(raw);
        return Number.isFinite(n) && n > 0 ? n : 0;
      } catch (_) {
        return 0;
      }
    }

    /** 记忆是否仍在 24h 内（now 由注入的 nowFn 提供，单测可拨钟） */
    function ytNoEgressActive(at) {
      const n = Number(at) || 0;
      return n > 0 && (nowFn() - n) < YT_NO_EGRESS_MS;
    }

    /** 写记忆 + 留一条 warn 日志（不阻塞：storage 失败也继续走本次流程） */
    async function markYtNoEgress() {
      const at = nowFn();
      const s = collectionStorage();
      if (s) {
        try { await s.set({ [YT_NO_EGRESS_KEY]: at }); } catch (_) {}
      }
      dbg('http', 'warn', '后端无法直连 YouTube，24h 内改走上传');
      return at;
    }

    /** 出口不可达类错误（直链投递失败 / job.error 里出现）→ 值得记住 */
    function isNoEgressError(msg) {
      return /Network is unreachable|ConnectError|Name or service not known|unreachable|timed out/i.test(String(msg || ''));
    }

    /** 响应头只取排障需要的三件（不记 header 全集） */
    function pickRespHeaders(res, names) {
      const out = {};
      try {
        const h = res && res.headers;
        if (!h || typeof h.get !== 'function') return out;
        for (const n of names) {
          const v = h.get(n);
          if (v) out[n] = String(v).slice(0, 120);
        }
      } catch (_) {}
      return out;
    }

    /** 响应体脱敏（优先用 DEBUGLOG.redact；它缺失时退化为本地最小脱敏） */
    function redactBodyText(s) {
      const raw = String(s == null ? '' : s);
      try {
        if (DEBUGLOG && typeof DEBUGLOG.redact === 'function') return String(DEBUGLOG.redact(raw));
      } catch (_) {}
      return raw
        .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
        .replace(/(authorization|set-cookie|cookie|token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1: ***');
    }

    /** 调用前校验：token 空 → backend-unconfigured；base 非法 → backend-url；**零请求**即失败 */
    function ytRequireBackend() {
      const cfg = douyinBackend();
      if (!cfg.token) throw new Error(VIDEO.errorText('backend-unconfigured'));
      const base = VIDEO.normalizeBase(cfg.base);
      if (!base || !VIDEO.isAllowedBackend(cfg.base)) throw new Error(VIDEO.errorText('backend-url'));
      return { base: base, token: cfg.token };
    }

    /** 单次 HTTP：20s 预算 + credentials:'omit' + 外部 signal 桥接；返回 {status, json, detail} */
    async function ytFetchJson(url, init, ms) {
      const spec = init || {};
      const ext = spec.signal || null;
      if (ext && ext.aborted) throw new Error(VIDEO.errorText('cancelled'));
      const budget = Math.max(1000, Math.floor(Number(ms) || YT_HTTP_MS));
      const t0 = nowFn();
      let ac = null;
      if (typeof AbortController === 'function') {
        try { ac = new AbortController(); } catch (_) { ac = null; }
      }
      let onAbort = null;
      if (ac && ext && typeof ext.addEventListener === 'function') {
        onAbort = () => { try { ac.abort(); } catch (_) {} };
        try { ext.addEventListener('abort', onAbort, { once: true }); } catch (_) { onAbort = null; }
      }
      const reqInit = Object.assign({ credentials: 'omit' }, spec);
      delete reqInit.signal;
      if (ac) reqInit.signal = ac.signal;
      let timedOut = false;
      let timer = null;
      let res = null;
      try {
        const req = fetch(String(url), reqInit);
        if (ac && typeof setTimeout === 'function') {
          const cutoff = new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              try { ac.abort(); } catch (_) {}
              reject(new Error('__timeout'));
            }, budget);
          });
          res = await Promise.race([req, cutoff]);
        } else {
          res = await req;
        }
      } catch (err) {
        if (timedOut) {
          dbgHttp(url, spec.method, 0, nowFn() - t0, '超时');
          throw new Error(VIDEO.errorText('transcript-timeout'));
        }
        if (ext && ext.aborted) {
          dbgHttp(url, spec.method, 0, nowFn() - t0, '已取消');
          throw new Error(VIDEO.errorText('cancelled'));
        }
        dbgHttp(url, spec.method, 0, nowFn() - t0, (err && err.message) || err);
        throw new Error(VIDEO.errorText('transcript-network', safeText((err && err.message) || err, 120)));
      } finally {
        if (timer) clearTimeout(timer);
        if (ac && ext && onAbort && typeof ext.removeEventListener === 'function') {
          try { ext.removeEventListener('abort', onAbort); } catch (_) {}
        }
      }
      const status = Number(res && res.status) || 0;
      let body = '';
      try {
        body = typeof res.text === 'function' ? String(await res.text()) : '';
        if (!body && typeof res.json === 'function') body = JSON.stringify(await res.json());
      } catch (_) { body = ''; }
      let json = null;
      try { json = body ? JSON.parse(body) : null; } catch (_) { json = null; }
      dbgHttp(url, spec.method, status, nowFn() - t0, null);
      return {
        status: status,
        json: json,
        detail: body.slice(0, 400),
        // 只留排障三件：谁拒的（网关/CDN/源站）——不记 header 全集，也不含 token
        headers: pickRespHeaders(res, ['server', 'cf-ray', 'x-request-id']),
      };
    }

    /** ytFetchJson 的超时文案是「转写超时」：OCR 里改写成 ocr-timeout（否则用户会看到错的原因） */
    function ytOcrWrap(e) {
      const msg = String((e && e.message) || e);
      if (msg === VIDEO.errorText('transcript-timeout') || msg.indexOf('转写超时') >= 0) {
        return new Error(VIDEO.errorText('ocr-timeout'));
      }
      return e;
    }

    /** 把状态码挂到 Error 上（上传兜底判定只读 status + message，不依赖内部结构） */
    function ytErrWithStatus(msg, status) {
      const e = new Error(msg);
      e.status = status;
      return e;
    }

    /**
     * 轮询 `/v1/jobs/{id}` 直到完成（由 ytTranscribe 抽出，行为与文案逐字保留）。
     * 直链 ASR 与上传兜底共用同一套：2s 间隔 / clampWaitSec 默认 180s / 错误映射不变。
     * std: STD-158 | RFC 9110（2022）| 202 之后必须轮询；429/5xx/超时各自可归因，不吞
     */
    async function ytPollTranscribeJob(cfg, jobId, spec) {
      const s = spec || {};
      const signal = s.signal || null;
      const checkAbort = () => {
        if (signal && signal.aborted) throw new Error(VIDEO.errorText('cancelled'));
      };
      const maxWaitSec = clampWaitSec(s.maxWaitSec);
      const started = s.started === undefined || s.started === null ? nowFn() : s.started;
      const jobUrl = cfg.base + '/v1/jobs/' + encodeURIComponent(String(jobId));

      checkAbort();
      const maxPolls = Math.ceil((maxWaitSec * 1000) / YT_POLL_MS) + 1;
      let polls = 0;
      while (polls < maxPolls) {
        checkAbort();
        if (nowFn() - started > maxWaitSec * 1000) break;
        await sleepFn(YT_POLL_MS);
        checkAbort();
        polls++;
        const got = await ytFetchJson(jobUrl, {
          headers: { authorization: 'Bearer ' + cfg.token },
          signal: signal,
        }, YT_HTTP_MS);
        if (got.status !== 200) throw ytErrWithStatus(VIDEO.mapBackendError('transcribe', got.status, got.detail), got.status);
        const job = got.json || {};
        const state2 = String(job.status || '').toLowerCase();
        if (state2 === 'failed' || state2 === 'error') {
          throw ytErrWithStatus(VIDEO.mapBackendError('transcribe', 'job-failed', safeText(job.error, 200)), 'job-failed');
        }
        if (state2 === 'done' || state2 === 'completed' || state2 === 'success') {
          const segments = VIDEO.normalizeSegments(job.segments);
          if (!segments.length) throw new Error(VIDEO.errorText('transcript-empty'));
          return {
            jobId: String(jobId),
            language: safeText(job.language, 40),
            segments: segments,
            elapsedMs: Math.max(0, nowFn() - started),
            polls: polls,
          };
        }
      }
      throw ytErrWithStatus(VIDEO.errorText('transcript-timeout'), 'timeout');
    }

    /**
     * 媒体字节请求（直链取音频用）：YT_MEDIA_MS 预算 + 外部 signal 桥接，返回原始 Response。
     * 不做 JSON 解析、不落盘、不记日志（字节与长度都不进 console）。
     * std: STD-160 | OWASP ASVS 4.0.3 V9 | 出站请求一律 credentials:'omit'（调用方传入），不读 cookie
     * std: STD-162 | CWE-532 | 字节/长度/直链 URL 一律不写日志
     */
    async function ytFetchMediaRes(url, init) {
      const spec = init || {};
      const ext = spec.signal || null;
      if (ext && ext.aborted) throw new Error(VIDEO.errorText('cancelled'));
      let ac = null;
      if (typeof AbortController === 'function') {
        try { ac = new AbortController(); } catch (_) { ac = null; }
      }
      let onAbort = null;
      if (ac && ext && typeof ext.addEventListener === 'function') {
        onAbort = () => { try { ac.abort(); } catch (_) {} };
        try { ext.addEventListener('abort', onAbort, { once: true }); } catch (_) { onAbort = null; }
      }
      const reqInit = Object.assign({}, spec);
      delete reqInit.signal;
      if (ac) reqInit.signal = ac.signal;
      let timedOut = false;
      let timer = null;
      try {
        const req = fetch(String(url), reqInit);
        if (ac && typeof setTimeout === 'function') {
          const cutoff = new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              try { ac.abort(); } catch (_) {}
              reject(new Error('__timeout'));
            }, YT_MEDIA_MS);
          });
          return await Promise.race([req, cutoff]);
        }
        return await req;
      } catch (err) {
        if (timedOut) throw new Error(VIDEO.errorText('upload-media-timeout'));
        if (ext && ext.aborted) throw new Error(VIDEO.errorText('cancelled'));
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        if (ac && ext && onAbort && typeof ext.removeEventListener === 'function') {
          try { ext.removeEventListener('abort', onAbort); } catch (_) {}
        }
      }
    }

    /**
     * 取音频字节：**页面优先、扩展兜底**，Range 分块顺序拼接，上限 60 MiB；只在内存（不写盘、不记直链）。
     * 为什么页面优先（2026-12-12 真机实测）：
     *  - 同一 itag 140 直链，页面上下文 1 MiB Range → 206、body 可读；扩展上下文 1 KiB/1 MiB/8 MiB 也是 206；
     *  - 但宿主在 innertube 取到直链后 ~200ms 内发 8 MiB Range **首发就被 403**（同一 URL 手工探测全 206），
     *    所以先把「取流」搬进页面、并按 1 MiB 切块；扩展路径保留作兜底（不改行为）。
     * 失败语义：
     *  - 页面路径「不可用」（没有 pageTabId / 注入失败 / 页面 fetch 直接抛）→ 回落扩展上下文；
     *  - 任一 Range 被 CDN 拒（非 200/206/416）→ `media-http`（带状态码 + 来源），页面路径同一 offset 只重试一次
     *    （必须换到一条新直链）；
     *  - **绝不发「无 Range 的整段 GET」**：实测 googlevideo 对没有 Range 头的 GET 一律 403 text/plain。
     * std: STD-164 | WHATWG Fetch + W3C File API | 206 用 arrayBuffer()；Content-Range 解析总量；缺 FormData/Blob 显式失败
     * std: STD-160 | OWASP ASVS 4.0.3 V5/V9 | 直链先过 isAllowedMediaUrl（页面侧再判一次）；每个出站请求 credentials:'omit'
     * std: STD-163 | PIPL 2021 最小必要 | 只取用户本次请求的那条音频，且只在内存
     * std: STD-158 | RFC 9110（2022）| 206/200/416/其它状态各自有明确语义，不吞码、不换拒方
     * std: STD-001 | Chrome MV3 scripting.executeScript | 页面取流显式 world:'MAIN'（CORS 下 body 可读）
     * std: STD-162 | CWE-532 | 日志只记「请求方法 + 主机类名 + 状态码」，不带直链与 query、不记字节数
     */
    async function ytFetchAudioBytes(mediaUrl, spec) {
      const s = spec || {};
      const signal = s.signal || null;
      const recapture = typeof s.recapture === 'function' ? s.recapture : null;
      const pageTabId = Number(s.pageTabId) || 0;
      const checkAbort = () => {
        if (signal && signal.aborted) throw new Error(VIDEO.errorText('cancelled'));
      };
      /** 取流失败统一挂标记：只有 __mediaRetryable 的错误才值得「换一条新直链」重试一次 */
      const mediaErr = (msg, retryable, info) => {
        const e = new Error(msg);
        e.__mediaRetryable = retryable === true;
        const it = info && typeof info === 'object' ? info : {};
        if (it.status) e.__mediaStatus = Number(it.status) || 0;
        if (it.source) e.__mediaSource = String(it.source);
        return e;
      };
      /** 沙箱/旧环境没有 FormData / Blob 时显式失败，不能 ReferenceError（I10） */
      const needBlobTypes = () => {
        if (typeof FormData !== 'function' || typeof Blob !== 'function') {
          throw new Error(VIDEO.errorText('upload-unsupported'));
        }
      };
      /** 页面回的 base64 → Uint8Array（不依赖 Buffer） */
      const decodeB64 = (b64) => {
        const raw = String(b64 == null ? '' : b64);
        if (!raw) return new Uint8Array(0);
        let bin = '';
        try { bin = atob(raw); } catch (_) { return new Uint8Array(0); }
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
        return out;
      };
      const mimeOf = (ct) => String(ct || '').split(';')[0].trim();
      /** 从直链取 itag（只取这一个参数，日志里用于定位「哪条轨被拒」；绝不记 query 其它字段） */
      const itagOf = (u) => {
        try {
          const v = new URL(String(u)).searchParams.get('itag');
          return v ? String(v).slice(0, 6) : '';
        } catch (_) { return ''; }
      };
      const tag = (u) => { const i = itagOf(u); return i ? ' · itag=' + i : ''; };
      /* 注入层本身坏掉（frame 没了 / 注入被拒 / 脚本异常 / 没返回值）→ 页面路径整体不可用；
       * 其余（fetch-failed / body-read-failed / CORS / chunk-failed）只是「这条候选在页面通道不可用」。
       * 为什么必须区分：callTab 会把页面侧 `{__err}` 还原成 `new Error(<code>)`，
       * 若一律当「页面路径死了」，首条候选的 CORS 就会把整次取流判死（2026-12-12 真机卡点）。
       * std: STD-004 | RFC 2119/8174 | 局部失败与整体不可用必须分开归因
       */
      const pageFatalMsg = (msg) => /页面脚本|页面脚本执行失败|没有返回结果|No frame|Frame with ID|was removed|Cannot access|Missing host permission|extensions gallery|chrome:\/\/|not allowed/i.test(String(msg || ''));

      /** 页面分块带墙钟上限（页面 fetch 自己不会超时；挂住 = 整次取流永远不返回）。
       * 超时按「这条候选在页面通道不可用」归因（走回落），不判整次失败。
       * std: STD-164 | WHATWG Fetch | 出站请求必须有界
       */
      const callTabChunk = (tabId, url, start, end) => new Promise((resolve, reject) => {
        let settled = false;
        const timer = typeof setTimeout === 'function'
          ? setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('page-chunk-timeout'));
          }, YT_PAGE_CHUNK_MS)
          : null;
        const done = (fn, v) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          fn(v);
        };
        callTab(PAGE.fetchMediaChunk, [url, start, end], tabId, null, { world: 'MAIN' })
          .then((v) => done(resolve, v), (e) => done(reject, e));
      });

      /* 单块超时是**瞬时**失败（CDN 限速 / 连接卡住），同一个 offset、同一条候选再给一次机会，
       * 比直接把这条候选判死更值：2026-12-12 真机，9.5MB 取到第 10 块后下一次请求 >90s 不返回，
       * 45s 超时后重试一次即可续上（原来一超时就整条候选作废）。
       * 只重试**超时**：403/404 这类确定性状态重试只会把 CDN 风控打成雪崩（见 [32] 的断言）。
       * std: STD-164 | WHATWG Fetch | 瞬时失败重试有界（每块最多 1 次），确定性失败不重试
       */
      const isChunkTimeout = (e) => String((e && e.message) || e) === 'page-chunk-timeout';
      const callTabChunkRetry = async (tabId, url, start, end) => {
        try {
          return await callTabChunk(tabId, url, start, end);
        } catch (err) {
          if (!isChunkTimeout(err)) throw err;
          dbg('http', 'warn', '页面取流单块超时（' + Math.round(YT_PAGE_CHUNK_MS / 1000) + 's）→ 同 offset 重试 1 次'
            + tag(url));
          return await callTabChunk(tabId, url, start, end);
        }
      };

      /* 已发过取流请求的直链（按传输通道分开记）。
       * 「候选首块探测」与「recapture 重试」都可能把同一条 URL 再送一次，这里按通道去重：
       * 同一 URL 在同一通道上**只请求一次首块**；recapture 回来的直链若已试过就直接放弃，
       * 候选之间也不重复（构建候选列表时另有一层 seenUrl 去重）。
       * std: STD-164 | WHATWG Fetch | 不重复发同一个 Range 请求，避免把 CDN 风控打成雪崩
       */
      const pageTried = new Set();
      const extTried = new Set();
      const triedOn = (set, u) => { if (set.has(String(u))) return true; set.add(String(u)); return false; };

      /* ── ① 页面内分块取流（1 MiB/块，base64 回传）────────────────────────────
       * 单块失败：**不就地 recapture**，只抛「本条候选在页面通道不可用」，由候选循环先回落
       * 扩展上下文 fetch 一次、仍失败才换下一条候选（一层层降级，不让单块失败判死整次）。
       * 页面「不可用」（注入失败 / fetch 直接抛 / body 读不出来）→ 抛 __pageUnavailable，由调用方归类。
       * seed：调用方已经探过的**首块**（1 MiB @0），直接并入结果、从它之后继续，避免同一块请求两次。
       */
      const fetchChunksViaPage = async (startUrl, tabId, seed) => {
        needBlobTypes();
        const limit = VIDEO.UPLOAD_MAX_BYTES;
        const chunk = YT_PAGE_CHUNK_BYTES;
        const parts = [];
        let total = 0;
        let mime = '';
        /* 进度日志：**每 2MB 一条**（`取流 <n>/<total>MB · <s>s`）。
         * 真机上一次 10 分钟音频（itag139 3.7MB / itag140 9.5MB）每块 10–35s，逐块打日志只会把
         * timeline 刷满（9.5MB = 10 行），2MB 一档刚好每 20–70s 一行，一眼能看出「还在动」。
         * 只记累计 MB / 总 MB / 已耗时，不记直链、不记字节细节。
         * std: STD-162 | CWE-532 | 日志不含直链与 query、不含音频字节
         */
        const startedAt = nowFn();
        let totalBytes = 0; // Content-Range 声明的总量（0 = 未知，显示 ?）
        let loggedBucket = 0; // 已记到第几个 2MB 档（1 = 2MB，2 = 4MB…）
        const logProgress = () => {
          const mb = total / 1048576;
          const bucket = Math.floor(mb / 2);
          if (bucket < 1 || bucket <= loggedBucket) return;
          loggedBucket = bucket;
          const sec = Math.max(0, Math.round((nowFn() - startedAt) / 1000));
          const totalMb = totalBytes > 0 ? (totalBytes / 1048576).toFixed(1) : '?';
          dbg('http', 'info', '取流 ' + mb.toFixed(1) + '/' + totalMb + 'MB · ' + sec + 's');
        };
        const over = () => { throw new Error(VIDEO.errorText('upload-too-large')); };
        const push = (arr, ct) => {
          if (arr && arr.length) { parts.push(arr); total += arr.length; }
          if (!mime && ct) mime = mimeOf(ct);
        };
        const unavailable = (msg, code) => {
          const e = new Error(VIDEO.errorText('media-network', String(msg || '页面取流不可用')));
          e.__pageUnavailable = true;
          e.__pageErrCode = String(code || 'page-unavailable');
          e.__pageSystemic = /^(inject-failed|no-result)$/.test(String(code || ''));
          return e;
        };

        /* 取一块（单次）：失败只标「本条候选在页面通道不可用」。
         * 这里**不再**就地 recapture 换新直链——换候选/换通道由候选循环统一负责，
         * 一次 403/CORS 不该把整次取流拖进 recapture（2026-12-12 真机：首条 140 fetch-failed 就把整次判死）。
         * std: STD-004 | RFC 2119/8174 | 一次失败只归因到「这条候选/这条通道」，不外扩成「整次失败」
         */
        const chunkOnce = async (url, offset) => {
          let got = null;
          triedOn(pageTried, url);
          try {
            got = await callTabChunkRetry(tabId, url, offset, offset + chunk - 1);
          } catch (err) {
            // callTab 把页面侧 {__err} 还原成 Error(<code>)：按「是不是注入层坏了」分类
            const msg = String((err && err.message) || err).split('\n')[0];
            throw unavailable(msg, pageFatalMsg(msg) ? 'inject-failed' : (msg || 'page-unavailable'));
          }
          if (!got || typeof got !== 'object') got = { __err: 'no-result' };
          if (got.__err === 'blocked-domain') throw new Error(VIDEO.errorText('blocked-domain'));
          if (got.__err) throw unavailable(got.error || got.__err, got.__err);
          const st = Number(got.status) || 0;
          if (st === 200 || st === 206 || st === 416) {
            got.__url = url;
            return got;
          }
          dbg('http', 'warn', 'GET googlevideo(page) → ' + (st || '失败') + tag(url));
          // 这条直链在续传中段被拒（典型：越过开头 ~1.2 MiB 的放行窗口）→ 归因为「本条候选用不了」，
          // 交给候选循环（先回落扩展上下文，再换下一条 itag），而不是把整次取流判死。
          const ce = mediaErr(VIDEO.errorText('media-http', String(st || '失败'), 'page'), false, { status: st, source: 'page' });
          ce.__mediaNextCandidate = true;
          throw ce;
        };
        let url = String(startUrl);
        let offset = 0;
        let ended = false;
        // 首块已由 pageProbe 取到并校验过（探针语义：只试第 1 块，得 206 才继续同一条的分块）
        if (seed && seed.arr) {
          const seedTotal = VIDEO.parseContentRangeTotal(seed.contentRange);
          if (VIDEO.uploadOverLimit(seedTotal)) over();
          if (seedTotal) totalBytes = seedTotal;
          push(seed.arr, seed.ct);
          if (VIDEO.uploadOverLimit(total)) over();
          logProgress();
          const seeded = Number(seed.arr.length) || 0;
          // 首块 200 = 服务器忽略了 Range，这一块就是整段 → 不再请求第二块（RFC 9110 §14.4）
          if (Number(seed.status) === 200) ended = true;
          else if (!seeded || seeded < chunk) ended = true;
          else offset = seeded;
        }
        while (offset < limit && !ended) {
          checkAbort();
          const got = await chunkOnce(url, offset);
          if (got.__url) url = got.__url;
          if (signal && signal.aborted) throw new Error(VIDEO.errorText('cancelled'));
          const st = Number(got.status) || 0;
          const arr = decodeB64(got.base64);
          const declared = Number(got.bytes) || 0;
          if (declared !== arr.length) {
            // base64 与声明字节数不一致 = 这一块不可信；按网络中断处理（宁可失败，也不上传截断音频）
            dbg('http', 'warn', '页面取流分块长度不一致 → 放弃该块');
            throw mediaErr(VIDEO.errorText('media-network'), true);
          }
          if (st === 416) { ended = true; break; } // 超出 EOF：RFC 9110 416 = 已经取完
          if (st === 206) {
            const rangeTotal = VIDEO.parseContentRangeTotal(got.contentRange);
            if (VIDEO.uploadOverLimit(rangeTotal)) over();
            if (rangeTotal && !totalBytes) totalBytes = rangeTotal;
            push(arr, got.contentType);
            if (VIDEO.uploadOverLimit(total)) over();
            if (!arr.length) break;
            // 进度：每 2MB 一条（见 logProgress 注释）
            logProgress();
            if (arr.length < chunk) ended = true;
            else offset += arr.length;
            continue;
          }
          // 200：服务器忽略了 Range，这一块就是整段，收到即结束
          push(arr, got.contentType);
          if (VIDEO.uploadOverLimit(total)) over();
          ended = true;
        }
        checkAbort();
        if (!total) throw new Error(VIDEO.errorText('upload-empty'));
        const type = mime || 'audio/mp4';
        return { blob: new Blob(parts, { type: type }), bytes: total, mime: type };
      };

      /** ② 扩展上下文取流（Range 8 MiB/块）——页面路径不可用时的兜底，行为与 2026-12-12 版本一致
       *  seed：调用方已探过的首块（含 arr/ct/contentRange），并入结果后从它之后继续。
       */
      const fetchChunks = async (url, seed) => {
        if (!VIDEO.isAllowedMediaUrl(url)) throw new Error(VIDEO.errorText('blocked-domain'));
        needBlobTypes();
        const limit = VIDEO.UPLOAD_MAX_BYTES;
        const chunk = VIDEO.UPLOAD_CHUNK_BYTES;
        const parts = [];
        let total = 0;
        let mime = '';
        const over = () => { throw new Error(VIDEO.errorText('upload-too-large')); };
        const headerOf = (res) => (res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '');
        /**
         * 读完整 body 追加：返回本次读到的字节数。
         * 读 body 中途失败**不能**当成「流结束」：那会把截断的音频上传出去、还回一份看起来
         * 正常的逐字稿（2026-12-12 复核发现的静默截断）。如实报 media-network，可换直链重试。
         */
        const take = async (res) => {
          let buf = null;
          try {
            buf = await res.arrayBuffer();
          } catch (_) {
            dbg('http', 'warn', '读取 googlevideo 响应体失败');
            throw mediaErr(VIDEO.errorText('media-network'), true);
          }
          const arr = buf ? new Uint8Array(buf) : new Uint8Array(0);
          if (arr.length) { parts.push(arr); total += arr.length; }
          const ct = String(headerOf(res) || '');
          if (!mime && ct) mime = ct.split(';')[0].trim();
          return arr.length;
        };

        let offset = 0;
        let ended = false;
        if (seed && seed.arr) {
          if (VIDEO.uploadOverLimit(VIDEO.parseContentRangeTotal(seed.contentRange))) over();
          if (seed.arr.length) { parts.push(seed.arr); total += seed.arr.length; }
          if (!mime && seed.ct) mime = String(seed.ct);
          if (VIDEO.uploadOverLimit(total)) over();
          const seeded = Number(seed.arr.length) || 0;
          // 首块 200 = 服务器忽略了 Range，整段已在 seed 里 → 不再请求第二块（RFC 9110 §14.4）
          if (Number(seed.status) === 200) ended = true;
          else if (!seeded || seeded < chunk) ended = true;
          else offset = seeded;
        }
        while (offset < limit && !ended) {
          checkAbort();
          let res = null;
          try {
            res = await ytFetchMediaRes(url, {
              credentials: 'omit',
              headers: { Range: VIDEO.uploadRangeHeader(offset) },
              signal: signal,
            });
          } catch (err) {
            if (signal && signal.aborted) throw new Error(VIDEO.errorText('cancelled'));
            const msg = String((err && err.message) || err);
            // 超时语义已经准确（取音频超时），不换成「网络中断」，也不重试
            if (msg === VIDEO.errorText('upload-media-timeout')) throw mediaErr(msg, false);
            dbg('http', 'warn', 'GET googlevideo → 失败');
            throw mediaErr(VIDEO.errorText('media-network'), true);
          }
          const st = Number(res && res.status) || 0;
          if (st === 206) {
            const totalHdr = VIDEO.parseContentRangeTotal(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-range') : '');
            if (VIDEO.uploadOverLimit(totalHdr)) over();
            const len = await take(res);
            if (VIDEO.uploadOverLimit(total)) over();
            if (len === 0) break;
            if (len < chunk) ended = true;
            else offset += len;
            continue;
          }
          if (st === 200) {
            // 服务器忽略 Range：整段只收这一次；先按 content-length 预判，读后再按实际长度判
            const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
            if (Number.isFinite(declared) && VIDEO.uploadOverLimit(declared)) over();
            await take(res);
            if (VIDEO.uploadOverLimit(total)) over();
            ended = true;
            break;
          }
          if (st === 416) break;
          // 其它状态（403/404/410/5xx…）= CDN 拒了本次取流：记路径（不带 query）后如实归因，绝不改口成「后端拒绝上传」
          dbg('http', 'warn', 'GET googlevideo → ' + (st || '失败') + tag(url));
          throw mediaErr(VIDEO.errorText('media-http', String(st), 'ext'), true, { status: st, source: 'ext' });
        }
        checkAbort();
        if (!total) throw new Error(VIDEO.errorText('upload-empty'));
        const type = mime || 'audio/mp4';
        return { blob: new Blob(parts, { type: type }), bytes: total, mime: type };
      };

      const startUrl = String(mediaUrl || '');
      if (!startUrl) throw new Error(VIDEO.errorText('blocked-domain'));

      /* 候选直链列表（逐条降级）：
       * 2026-12-12 真机实测（用户 Chrome / kHInWxjK2Pc / itag 140）：同一条 URL 上 1 KiB Range
       * 从头四次全 206；**越出开头 ~1–1.5 MiB 的窗口后一律 403 text/plain**（0–1MiB 206、
       * 0–1.17MiB 403、1MiB 起点 403、2MiB 起点 403、9.9MiB 全段 403，`cache:'no-store'` 复现）。
       * 说明 403 既不是发起者问题（MAIN/ISOLATED/页面原生 四组同 URL 都是 206），也不是签发批次问题
       * （新 mint 的 URL 表现一致），而是**该签名直链只放行开头一小段**。因此这里按 itag 逐条换：
       * 每条只探第 1 块（1 MiB），得 2xx 才继续同一条的分块；全被拒才如实失败（文案带「已尝试 N 条」）。
       * std: STD-004 | RFC 2119/8174 | 试了几条就写几条，不把「全都取不到」说成「换清晰度就好」
       * std: STD-160 | OWASP ASVS 4.0.3 V5 | 候选同样先过白名单，非白名单候选直接不参与尝试
       * std: STD-163 | PIPL 2021 最小必要 | 只探首块，绝不把每条候选整段拉一遍
       */
      const cands = [];
      const seenUrl = new Set();
      const maxCands = Number(VIDEO.AUDIO_CANDIDATE_MAX) || 5;
      const rawCands = Array.isArray(s.candidates) ? s.candidates : [];
      for (const u of [startUrl].concat(rawCands)) {
        const t = String(u == null ? '' : u).trim();
        if (!t || seenUrl.has(t)) continue;
        if (!VIDEO.isAllowedMediaUrl(t)) continue;
        seenUrl.add(t);
        cands.push(t);
        if (cands.length >= maxCands) break;
      }
      if (!cands.length) throw new Error(VIDEO.errorText('blocked-domain'));

      /** 探首块（1 MiB @0）：只判「这条直链现在能不能读」，不换直链、不重试
       * 页面回 `__err`（fetch-failed / body-read-failed / CORS…）= **这条候选在页面通道不可用**，
       * 由候选循环回落扩展上下文再试一次；只有注入层本身坏掉才把整个页面路径判死。
       * std: STD-004 | RFC 2119/8174 | 局部失败不得外扩成「整次取流失败」
       */
      const pageProbe = async (url, tabId) => {
        let got = null;
        try {
          got = await callTabChunkRetry(tabId, url, 0, YT_PAGE_CHUNK_BYTES - 1);
        } catch (err) {
          const msg = String((err && err.message) || err).split('\n')[0];
          throw unavailablePage(msg, pageFatalMsg(msg) ? 'inject-failed' : (msg || 'page-unavailable'));
        }
        if (!got || typeof got !== 'object') throw unavailablePage('探测没有返回值', 'no-result');
        if (got.__err === 'blocked-domain') throw new Error(VIDEO.errorText('blocked-domain'));
        if (got.__err) throw unavailablePage(got.error || got.__err, got.__err);
        return got;
      };
      const unavailablePage = (msg, code) => {
        const e = new Error(VIDEO.errorText('media-network', String(msg || '页面取流不可用')));
        e.__pageUnavailable = true;
        e.__pageErrCode = String(code || 'page-unavailable');
        // 注入层整体不可用（frame 没了 / 注入被拒 / 没返回值）→ 本轮后续候选不再尝试页面路径；
        // 其余（fetch-failed / body-read-failed / CORS / chunk-failed）只是「这条候选不可用」。
        e.__pageSystemic = /^(inject-failed|no-result)$/.test(String(code || ''));
        return e;
      };
      /** 扩展上下文探首块（Range 0..chunk-1）：只取一次，拿到字节就交给 fetchChunks 续传 */
      const extProbe = async (url) => {
        let res = null;
        try {
          res = await ytFetchMediaRes(url, {
            credentials: 'omit',
            headers: { Range: VIDEO.uploadRangeHeader(0) },
            signal: signal,
          });
        } catch (err) {
          if (signal && signal.aborted) throw new Error(VIDEO.errorText('cancelled'));
          const msg = String((err && err.message) || err);
          if (msg === VIDEO.errorText('upload-media-timeout')) throw mediaErr(msg, false);
          throw mediaErr(VIDEO.errorText('media-network'), true, { status: 0, source: 'ext' });
        }
        const st = Number(res && res.status) || 0;
        const hdr = (n) => (res && res.headers && typeof res.headers.get === 'function' ? String(res.headers.get(n) || '') : '');
        let arr = new Uint8Array(0);
        if (st === 200 || st === 206) {
          let buf = null;
          try { buf = await res.arrayBuffer(); } catch (_) { throw mediaErr(VIDEO.errorText('media-network'), true, { status: st, source: 'ext' }); }
          arr = buf ? new Uint8Array(buf) : new Uint8Array(0);
        }
        return { status: st, arr: arr, ct: hdr('content-type').split(';')[0].trim(), contentRange: hdr('content-range') };
      };

      let lastStatus = 0;
      let lastSource = '';
      const attempted = [];
      /** 页面注入是否已确认不可用（注入失败 / 页面 fetch 直接抛）：确认后不再对后续候选举手，省掉重复失败 */
      let pageDead = false;
      /** 逐条尝试给定直链；成功返回 {blob,bytes,mime}，全失败返回 null（并把最后一次状态留在 lastStatus） */
      /** 页面路径错误归类：一律降级为「本条候选不可用」（返回原因串），不再让整次取流失败。
       * 只有注入层坏掉（__pageSystemic）才把后续候选的页面路径整段关掉。
       * 取消 / 超时 / blocked-domain 仍然照原样上抛（那三条不是「候选不可用」）。
       * std: STD-004 | RFC 2119/8174 | 失败必须可归因到真实边界（候选 / 通道 / 全局），不得越级
       */
      const notePageErr = (e) => {
        if (e && e.__pageUnavailable === true) {
          const code = String(e.__pageErrCode || 'page-unavailable');
          if (e.__pageSystemic === true) {
            pageDead = true;
            dbg('http', 'warn', '页面取流不可用（' + code + '）→ 后续候选改用扩展上下文取流');
          }
          return code;
        }
        if (e && (e.__mediaRetryable === true || e.__mediaNextCandidate === true)) {
          lastStatus = e.__mediaStatus || 0;
          lastSource = 'page';
          return 'HTTP ' + (e.__mediaStatus || '?');
        }
        throw e;
      };

      /** 逐条尝试给定直链：每条 = 页面路径（有 pageTabId 时）→ 扩展上下文路径，最多各 1 次取流尝试。
       * 成功返回 {blob,bytes,mime}，全失败返回 null（最后一次状态留在 lastStatus）。
       * std: STD-160 | OWASP ASVS 4.0.3 V5 | 两条通道各自先过白名单；扩展路径 credentials:'omit' + Range
       */
      const attempt = async (list) => {
        for (let i = 0; i < list.length; i++) {
          const u = String(list[i]);
          checkAbort();
          if (attempted.indexOf(u) < 0) attempted.push(u);
          let pageWhy = '';
          // ① 页面优先（有 pageTabId 时）：探首块 → 2xx 就沿这条继续
          if (pageTabId && !pageDead) {
            if (triedOn(pageTried, u)) {
              // 这条通道上已经请求过这条直链（例如上一条候选 recapture 恰好回到它）→ 页面路径跳过，仍试扩展
              dbg('http', 'warn', 'googlevideo 取流：该直链已在本通道试过，跳过重复探测');
              pageWhy = '页面通道已试过';
            } else {
              let probe = null;
              try {
                probe = await pageProbe(u, pageTabId);
              } catch (e) {
                pageWhy = notePageErr(e);
              }
              if (probe && !pageWhy) {
                const st = Number(probe.status) || 0;
                if (st === 200 || st === 206 || st === 416) {
                  const arr = decodeB64(probe.base64);
                  const declared = Number(probe.bytes) || 0;
                  if (declared !== arr.length) {
                    dbg('http', 'warn', '页面取流首块长度不一致 → 回落扩展上下文');
                    lastStatus = st; lastSource = 'page';
                    pageWhy = '首块长度不一致';
                  } else {
                    try {
                      // 把首块状态一起传给续传：200 = 服务器忽略 Range，整段已到手，不再请求第二块
                      return await fetchChunksViaPage(u, pageTabId, {
                        arr: arr, ct: probe.contentType, contentRange: probe.contentRange, status: st,
                      });
                    } catch (e) {
                      pageWhy = notePageErr(e);
                    }
                  }
                } else {
                  dbg('http', 'warn', 'GET googlevideo(page) → ' + (st || '失败') + tag(u));
                  lastStatus = st; lastSource = 'page';
                  pageWhy = 'HTTP ' + (st || '失败');
                }
              }
            }
            // 页面路径失败 ≠ 整次失败：同一条候选先回落扩展上下文 fetch 一次，仍失败才换下一条候选
            if (pageWhy) dbg('http', 'warn', '候选' + tag(u) + ' 页面取流失败（' + pageWhy + '），回落扩展上下文 fetch');
          }
          // ② 扩展上下文（页面不可用 / 没有 pageTabId / 这条直链页面通道失败或已试过）
          let extWhy = '';
          if (triedOn(extTried, u)) {
            extWhy = '扩展通道已试过';
          } else {
            try {
              const seed = await extProbe(u);
              const st = Number(seed.status) || 0;
              if (st === 200 || st === 206 || st === 416) {
                try {
                  return await fetchChunks(u, seed);
                } catch (e) {
                  if (e && e.__mediaRetryable === true) {
                    lastStatus = e.__mediaStatus || 0; lastSource = 'ext';
                    extWhy = 'HTTP ' + (e.__mediaStatus || '?');
                  } else throw e;
                }
              } else {
                dbg('http', 'warn', 'GET googlevideo → ' + (st || '失败') + tag(u));
                lastStatus = st; lastSource = 'ext';
                extWhy = 'HTTP ' + (st || '失败');
              }
            } catch (e) {
              if (e && e.__mediaRetryable === true) {
                lastStatus = e.__mediaStatus || 0; lastSource = 'ext';
                extWhy = 'HTTP ' + (e.__mediaStatus || '?');
              } else throw e;
            }
          }
          if (extWhy) {
            dbg('http', 'warn', '候选' + tag(u) + ' 页面与扩展两路都取不到（'
              + [pageWhy, extWhy].filter(Boolean).join(' / ') + '），换下一条候选');
          }
        }
        return null;
      };

      const hit = await attempt(cands);
      if (hit) return hit;
      checkAbort();
      // 「已尝试 N 条候选」按候选列表计（不含后面 recapture 那一轮），否则 3 条候选会被写成 4 条
      const triedCount = attempted.length || cands.length;
      /* 全候选都失败后**才** recapture 一次（单条 403/CORS 时不做：那只会把风控打成雪崩）。
       * 直链绑 IP 且有时效，重取一条新直链再试一次能吃掉「刚好过期」这类偶发；
       * 新直链同样先判白名单、且不与本通道已试过的 URL 重复。
       * std: STD-164 | WHATWG Fetch | 一次调用里 recapture 至多一次，同一 URL 不重复请求
       * std: STD-004 | RFC 2119/8174 | 「已尝试 N 条候选」只数真实候选，不把重取那条算进去
       */
      if (recapture) {
        let fresh = '';
        try { fresh = String((await recapture()) || ''); } catch (_) { fresh = ''; }
        const t = String(fresh || '').trim();
        if (t && attempted.indexOf(t) < 0 && !pageTried.has(t) && !extTried.has(t) && VIDEO.isAllowedMediaUrl(t)) {
          dbg('http', 'warn', 'googlevideo 全候选取流失败 → 重新取一次直链后重试');
          const again = await attempt([t]);
          if (again) return again;
        }
      }
      checkAbort();
      // 全部候选都被拒：如实说「试了几条候选」，来源取最后一次真实拒方
      throw mediaErr(
        VIDEO.errorText('media-http', String(lastStatus || '403'), lastSource || 'ext', { tried: triedCount }),
        false,
        { status: lastStatus, source: lastSource || 'ext' }
      );
    }

    /**
     * multipart 上传音频：POST {base}/v1/upload → 只接受 202 + jobId。
     * 不手写 content-type（boundary 由浏览器生成）；token 只进 Authorization 头。
     * std: STD-159 | RFC 7578（2015）| FormData + 字段 file(audio.m4a) / lang(zh)，boundary 交给浏览器
     * std: STD-161 | RFC 6750 + OWASP A02 | Bearer 只在头；401 不重试、不换路径
     * std: STD-158 | RFC 9110（2022）| 202 = 已受理，必须轮询；非 202 各自映射文案
     */
    async function ytUploadAudio(blob, spec) {
      const s = spec || {};
      const cfg = ytRequireBackend();
      if (typeof FormData !== 'function') throw new Error(VIDEO.errorText('upload-unsupported'));
      // 每次尝试都重建 FormData（body 只能读一次，重试必须重新装）
      const makeBody = () => {
        const fd = new FormData();
        // fileName：录音兜底拿到的是 webm（audio/webm），文件名要跟 mime 一致（后端按扩展名判容器）；
        // 缺省仍是既有的 audio.m4a，直链/上传兜底两条老路径零变化
        fd.append('file', blob, s.fileName || VIDEO.UPLOAD_FILE_NAME);
        fd.append('lang', VIDEO.UPLOAD_LANG);
        return fd;
      };
      const postOnce = () => ytFetchJson(cfg.base + '/v1/upload', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + cfg.token },
        body: makeBody(),
        signal: s.signal || null,
      }, YT_UPLOAD_MS);

      /* 入口超时 / 网关抖动：0（无状态）/502/503/504 与「连接中断」重试 1 次（间隔 3s）。
       * 1KB 能过、7–10MB 被 502 或断连 → 问题在入口的 body/时长预算，不在鉴权；
       * 重试能吃掉偶发抖动，但重试后仍失败必须如实报，不得无限重试（401/413/429 不重试）。
       * std: STD-158 | RFC 9110（2022）| 幂等前提：后端以 jobId 受理，重复上传只多耗一次配额
       */
      const RETRYABLE = [0, 502, 503, 504];
      const UPLOAD_RETRY_MS = 3000;
      let retried = false;
      let post = null;
      try {
        post = await postOnce();
      } catch (e) {
        // 连接中断（Failed to fetch）/ 超时都走这里：同为传输层失败，重试 1 次
        if (s.signal && s.signal.aborted) throw e;
        retried = true;
        dbg('http', 'warn', 'POST /v1/upload → 连接失败（第 1 次，重试）');
        await sleepFn(UPLOAD_RETRY_MS);
        try {
          post = await postOnce();
        } catch (e2) {
          throw new Error(String((e2 && e2.message) || e2) + '（已重试 1 次）');
        }
      }
      if (!retried && post.status !== 202 && RETRYABLE.indexOf(post.status) >= 0) {
        retried = true;
        dbg('http', 'warn', `POST /v1/upload → ${post.status || '失败'}（第 1 次，重试）`);
        await sleepFn(UPLOAD_RETRY_MS);
        try {
          post = await postOnce();
        } catch (e2) {
          throw new Error(String((e2 && e2.message) || e2) + '（已重试 1 次）');
        }
      }
      if (post.status !== 202) {
        // 「谁拒的」必须进错误：应用层没有 403 时，403 来自网关/入口，响应头是唯一定位线索
        // std: STD-005 | OWASP ASVS 4.0.3 V7 | 正文与 header 先脱敏再进错误/日志，最多 200 字
        const h = post.headers || {};
        const bits = [];
        if (h.server) bits.push('server=' + h.server);
        if (h['cf-ray']) bits.push('cf-ray=' + h['cf-ray']);
        if (h['x-request-id']) bits.push('x-request-id=' + h['x-request-id']);
        const body = redactBodyText(post.detail).slice(0, 200);
        const suffix = retried ? '（已重试 1 次）' : '';
        dbg('http', 'error', `POST /v1/upload → ${post.status || '失败'}${bits.length ? ' · ' + bits.join(' · ') : ''} · ${body.length}B`);
        if (!bits.length) throw new Error(VIDEO.mapUploadError(post.status, post.detail) + suffix);
        throw new Error(`后端拒绝了这次上传（HTTP ${post.status || '失败'} · ${bits.join(' · ')}）${body ? '：' + body : ''}${suffix}`);
      }
      const jobId = post.json && (post.json.jobId || post.json.job_id);
      if (!jobId) throw new Error(VIDEO.mapUploadError(202, '受理响应里没有 jobId'));
      return { cfg: cfg, jobId: String(jobId) };
    }

    /**
     * 上传兜底编排：取字节 → 上传 → 复用同一套轮询（返回形状与 ytTranscribe 完全一致）。
     * 一次调用最多一次上传；上传失败不再取字节、不重试（I3）。
     * 轮询预算的**起点是「POST /v1/upload 返回 202」之后**：真机实测取流 101.8s + 上传 23.8s，
     * 若把预算起点放在取字节之前，180s 只剩 ~54s < 转写 87s，会稳定误报 transcript-timeout（2026-12-12）。
     * 预算还有 180s 下限：取流慢只该拖长总耗时，不该缩小「排队+转写」的等待窗口。
     * std: STD-163 | PIPL 2021 最小必要 | 只在用户显式调用工具的路径上发生；音频只在内存
     * std: STD-158 | RFC 9110（2022）| 202 = 已受理；预算必须覆盖「受理之后」的完成时间
     */
    async function ytTranscribeViaUpload(mediaUrl, spec) {
      const s = spec || {};
      const signal = s.signal || null;
      // recapture：首次取流失败时用「重新取到的新直链」再试一次（直链有时效、也会被风控）
      // pageTabId：优先在该 YouTube 页里按 1 MiB Range 取流（页面上下文实测稳定 206）；0 = 只用扩展上下文
      const got = await ytFetchAudioBytes(mediaUrl, {
        signal: signal,
        recapture: s.recapture,
        pageTabId: s.pageTabId,
        // 候选直链必须透传：取流被 CDN 拒时才有「换 itag 重试」的路（否则只试 1 条就放弃）
        candidates: s.candidates,
      });
      const up = await ytUploadAudio(got.blob, { signal: signal });
      // 起点在这里取（上传已受理）：预算只覆盖「排队 + 转写」
      const started = nowFn();
      const maxWaitSec = uploadPollBudget(s.maxWaitSec);
      dbg('http', 'info', 'poll 预算 ' + maxWaitSec + 's（起点=上传成功）');
      return ytPollTranscribeJob(up.cfg, up.jobId, { signal: signal, maxWaitSec: maxWaitSec, started: started });
    }

    /**
     * googlevideo 音频直链 → 后端转写 → 有界轮询。
     * body 固定 `{ media_url, referer:'https://www.youtube.com/', lang:'zh' }`；只接受 202 + jobId。
     */
    async function ytTranscribe(mediaUrl, spec) {
      const s = spec || {};
      if (!VIDEO.isAllowedMediaUrl(mediaUrl)) throw new Error(VIDEO.errorText('blocked-domain'));
      const cfg = ytRequireBackend();
      const signal = s.signal || null;
      const checkAbort = () => {
        if (signal && signal.aborted) throw new Error(VIDEO.errorText('cancelled'));
      };
      const maxWaitSec = clampWaitSec(s.maxWaitSec);
      checkAbort();
      const started = nowFn();

      const post = await ytFetchJson(cfg.base + '/v1/transcribe', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          media_url: String(mediaUrl),
          referer: VIDEO.YT_REFERER,
          lang: 'zh',
        }),
        signal: signal,
      }, YT_HTTP_MS);
      if (post.status !== 202) throw ytErrWithStatus(VIDEO.mapBackendError('transcribe', post.status, post.detail), post.status);
      const jobId = post.json && (post.json.jobId || post.json.job_id);
      if (!jobId) throw ytErrWithStatus(VIDEO.mapBackendError('transcribe', post.status, '受理响应里没有 jobId'), post.status);
      return ytPollTranscribeJob(cfg, jobId, { signal: signal, maxWaitSec: maxWaitSec, started: started });
    }

    /**
     * googlevideo 视频直链 → 后端抽帧 OCR → 有界轮询（固定 180s）。
     * body 固定 `{ media_url, referer, max_frames, interval_sec }`；接受 202/200 + jobId。
     */
    async function ytOcr(mediaUrl, spec) {
      const s = spec || {};
      const maxFrames = VIDEO.clampFrames(s.maxFrames);
      if (!VIDEO.isAllowedMediaUrl(mediaUrl)) throw new Error(VIDEO.errorText('blocked-domain'));
      const cfg = ytRequireBackend();
      const signal = s.signal || null;
      const checkAbort = () => {
        if (signal && signal.aborted) throw new Error(VIDEO.errorText('cancelled'));
      };
      checkAbort();
      const started = nowFn();

      let post;
      try {
        post = await ytFetchJson(cfg.base + '/v1/ocr', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
          body: JSON.stringify({
            media_url: String(mediaUrl),
            referer: VIDEO.YT_REFERER,
            max_frames: maxFrames,
            interval_sec: 1.0,
          }),
          signal: signal,
        }, YT_HTTP_MS);
      } catch (e) {
        throw ytOcrWrap(e);
      }
      if (post.status !== 202 && post.status !== 200) throw new Error(VIDEO.mapBackendError('ocr', post.status, post.detail));
      const jobId = post.json && (post.json.jobId || post.json.job_id);
      if (!jobId) throw new Error(VIDEO.mapBackendError('ocr', post.status, '受理响应里没有 jobId'));
      const jobUrl = cfg.base + '/v1/jobs/' + encodeURIComponent(String(jobId));

      const maxPolls = Math.ceil((YT_OCR_WAIT_SEC * 1000) / YT_POLL_MS) + 1;
      let polls = 0;
      while (polls < maxPolls) {
        checkAbort();
        if (nowFn() - started > YT_OCR_WAIT_SEC * 1000) break;
        await sleepFn(YT_POLL_MS);
        checkAbort();
        polls++;
        let got;
        try {
          got = await ytFetchJson(jobUrl, {
            headers: { authorization: 'Bearer ' + cfg.token },
            signal: signal,
          }, YT_HTTP_MS);
        } catch (e) {
          throw ytOcrWrap(e);
        }
        if (got.status !== 200) throw new Error(VIDEO.mapBackendError('ocr', got.status, got.detail));
        const job = got.json || {};
        const state2 = String(job.status || '').toLowerCase();
        if (state2 === 'failed' || state2 === 'error') {
          throw new Error(VIDEO.mapBackendError('ocr', 'job-failed', safeText(job.error, 200)));
        }
        if (state2 === 'done' || state2 === 'completed' || state2 === 'success') {
          const segments = VIDEO.normalizeSegments(job.ocr_segments || job.segments);
          const shots = VIDEO.normalizeScreenshots(job.screenshots, cfg.base);
          if (!segments.length && !shots.screenshots.length) throw new Error(VIDEO.errorText('ocr-empty'));
          return {
            jobId: String(jobId),
            language: safeText(job.language, 40),
            segments: segments,
            screenshots: shots.screenshots,
            droppedScreenshots: shots.dropped,
            elapsedMs: Math.max(0, nowFn() - started),
            polls: polls,
          };
        }
      }
      throw new Error(VIDEO.errorText('ocr-timeout'));
    }

    /**
     * 取本条视频的播放源（每次增强各取一次：直链有时效，A5）。
     * 身份以 player 响应自证，对不上就短路（不把任何直链交给后端）。
     * std: STD-001 | Chrome MV3 scripting.executeScript | youtubeMedia 显式 world:'MAIN'（Chrome ≥111）
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 只用白名单直链；identityOk 在 pickMedia 之前判
     */
    async function captureYouTubeMedia(videoId, spec) {
      const opts = spec || {};
      let active = await pickYouTubeTab(videoId);
      try {
        /* 客户端顺序在页面函数里（矩阵：visionos → tv_samsung → ANDROID → IOS，见 lib/page-fns.js#youtubeMedia）：
         * 宿主不再自己钉客户端，只负责「YouTube 二次导航把 frame 干掉」时的换 tab 重试。
         * 2026-12-12 真机实测：宿主钉 ANDROID 时直链一律 403；矩阵走到 visionos 后 itag139 整段 206。
         * std: STD-004 | RFC 2119/8174 | 选客户端是「取流能力」问题，归注入层；宿主只做重试与归因
         */
        let got = null;
        let lastErr = null;
        for (let i = 0; i < 2; i++) {
          try {
            got = await callTab(PAGE.youtubeMedia, [videoId, null, null], active.tabId, null, { world: 'MAIN' });
            break;
          } catch (err) {
            lastErr = err;
            const msg = String((err && err.message) || err);
            if (i === 0 && /Frame with ID|No frame|was removed|页面还没做过|Cannot access/i.test(msg)) {
              if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
              active = await pickYouTubeTab(videoId);
              continue;
            }
            throw err;
          }
        }
        if (!got) throw lastErr || new Error(VIDEO.errorText('mismatch', '页面注入连续失败'));
        if (got.ok === false) throw new Error(VIDEO.errorText('mismatch'));
        // AC3：身份不一致多半只是「页面还在切」→ 等 1200ms，用**同一 tab + world:'MAIN'** 重取一次
        // std: STD-001 | Chrome MV3 scripting.executeScript | 重取不换 tab、不换 world、不新增权限
        // std: STD-005 | OWASP ASVS 4.0.3 V5 | 身份不成立就不交付（fail-closed），只多给一次机会，不放宽判定
        if (!VIDEO.identityOk(got.videoId, videoId)) {
          await sleepFn(VIDEO_TEXT_RETRY_MS);
          try {
            got = await callTab(PAGE.youtubeMedia, [videoId, null, null], active.tabId, null, { world: 'MAIN' });
          } catch (err) {
            throw new Error(VIDEO.errorText('mismatch', safeText((err && err.message) || err, 120)));
          }
        }
        if (got.ok === false) throw new Error(VIDEO.errorText('mismatch'));
        if (!VIDEO.identityOk(got.videoId, videoId)) throw new Error(VIDEO.errorText('mismatch'));
        // 归因日志：哪个客户端@哪个版本、给了几条音频直链（N=0 也记；visitorData 取不到时标明）
        // 格式固定 `player client=<name>@<ver> → <N> audio`（验收与排障都按这一行取值）
        const audioUrlCount = (Array.isArray(got.formats) ? got.formats : [])
          .filter((f) => /^audio\//i.test(String((f && f.mimeType) || '')) && f && f.url).length;
        const clientLog = (x, n) => 'player client='
          + (x && x.client ? String(x.client) + '@' + String(x.clientVersion || '?') : String((x && x.source) || 'page'))
          + ' → ' + n + ' audio'
          + ((x && Array.isArray(x.tried) && x.tried.some((t) => t && t.visitorData === 'none')) ? ' · visitorData=none' : '');
        dbg('http', 'info', clientLog(got, audioUrlCount));
        /* ASR 需要「可直接下载的分轨音频」。实测（2026-12-12，登录态 Chrome / kHInWxjK2Pc）：
         *  - 页面这份 ytInitialPlayerResponse 只剩 1 条混流 progressive（itag 18，video/mp4）；
         *  - 该混流直链**下载必 403**（Range 也是 403，text/plain）——SABR 时代页面的签名直链不可直接取流；
         *  - 跳过页面这份走 innertube（矩阵 → visionos）：19 条、5 条 audio/*，itag139 整段 206 = 3,738,073 B。
         * 所以「页面这份没有纯音频直链」时再向 innertube 要一次（skipPage）；仍拿不到才用现有的混流兜底。
         * std: STD-004 | RFC 2119/8174 | 「这个来源没有可下载的音频轨」≠「这个视频没有音频」（不冒充结论）
         * std: STD-158 | RFC 9110（2022）| 只在需要音频、且页面这份确实没有纯音频直链时才多打一次接口
         */
        const hasPureAudioUrl = (list) => (Array.isArray(list) ? list : [])
          .some((f) => /^audio\//i.test(String((f && f.mimeType) || '')) && f && f.url);
        if (opts.wantAudio === true && got.source === 'page' && !hasPureAudioUrl(got.formats)) {
          try {
            const again = await callTab(
              PAGE.youtubeMedia,
              [videoId, null, null, { skipPage: true }],
              active.tabId,
              null,
              { world: 'MAIN' }
            );
            if (again && again.ok !== false && VIDEO.identityOk(again.videoId, videoId) && hasPureAudioUrl(again.formats)) {
              const againAudio = (Array.isArray(again.formats) ? again.formats : [])
                .filter((f) => /^audio\//i.test(String((f && f.mimeType) || '')) && f && f.url).length;
              dbg('page', 'info', '页面 media 无纯音频轨 → 改用 innertube 直链');
              dbg('http', 'info', clientLog(again, againAudio));
              got = again;
            }
          } catch (_) { /* 取不到就按现状往下走：no-audio 的归因仍然准确 */ }
        }
        const picked = VIDEO.pickMedia(got.formats);
        // 单轨是否够用由消费方判定（mediaFor）：这里只返回「有什么」，不因缺另一条轨短路
        return {
          audio: picked.audio,
          video: picked.video,
          hasAudio: picked.hasAudio,
          hasVideo: picked.hasVideo,
          ok: picked.ok,
          reason: picked.reason,
          // 归因：矩阵选中了哪个客户端、该响应的 playability（消费方据此区分「没音频」与「要求登录」）
          // std: STD-001 | Chrome MV3 / SemVer 2.0.0 | 只增字段，audio/video 语义不变
          client: String(got.client || ''),
          playability: String(got.playability || ''),
          // 候选直链（最多 5 条，同 pickMedia 的音频排序）：取流被 CDN 拒时逐条降级用
          // std: STD-001 | Chrome MV3 / SemVer 2.0.0 | 只增字段，audio/video 语义不变
          audioCandidates: Array.isArray(picked.audioCandidates) ? picked.audioCandidates : [],
          // 上传兜底候选（**码率升序**，最小先试）：本机链路 50–70KB/s，itag140（≈9.5MB）结构上 >150s，
          // itag139（≈3.7MB）才有机会进预算。直链路径仍用上面的 audio（最佳音质，后端自己取流快）。
          // std: STD-001 | Chrome MV3 / SemVer 2.0.0 | 只增字段；std: STD-160 | ASVS V5 | 白名单内收集
          uploadCandidates: VIDEO.audioCandidatesForUpload(got.formats),
          expiresInSeconds: got.expiresInSeconds || '',
        };
      } finally {
        if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
      }
    }

    /** 封面探测：一次 HEAD（≤3s，credentials omit）；非 200 / 异常 / 超时 → 回落 hqdefault（不 throw） */
    async function probeCover(videoId) {
      const urls = VIDEO.coverUrls(videoId);
      if (!urls.primary) return '';
      try {
        const res = await fetchWithTimeout(urls.primary, { method: 'HEAD' }, 3000);
        return res && res.ok ? urls.primary : urls.fallback;
      } catch (_) {
        return urls.fallback;
      }
    }

    /* ── 标签页录音（无字幕视频 ASR 的最后一层兜底）────────────────────────────
     * 为什么需要：YouTube 走 MSE（`<video>` 是 blob:），CDN 直链被限窗（实测只放行开头
     * 约 1.2 MiB）；抖音 SSR 已无 play_addr。唯一与「站点 / 出口」无关的取音频方式，
     * 就是录页面里正在播放的声音。代价是实时：录 N 秒就要等 N 秒 —— 所以只做
     * 「用户显式 tab_record」与「直链全 403」两条路。
     *
     * 默认路径 = **页面内 `<video>.captureStream()` + MediaRecorder（无需任何授权）**。
     * 为什么不用 chrome.tabCapture：background.js 设了
     *   setPanelBehavior({openPanelOnActionClick:true}) → 点图标只切侧栏；
     *   Chrome 的 extension_action_runner#RunAction 在这种情形**提前 return kToggleSidePanel**，
     *   跳过 GrantTabPermissions，tab 级 kTabCaptureForTab 永远拿不到 →
     *   生产形态下 getMediaStreamId 必然报
     *   "Extension has not been invoked for the current page"（已验证，与站点/出口无关）。
     *   captureStream 是元素自己的输出流：不要 tabCapture / activeTab，也不受标签页静音位影响
     *   （只要元素 muted=false）。旧 tabCapture + offscreen 实现保留在
     *   recordTabAudioViaTabCapture() 里，作为未来可选路径，默认不调用。
     * std: STD-001 | Chrome MV3 scripting.executeScript | 三次注入必须同一个 world（__DSH_REC 是 world 级全局）
     * std: STD-004 | RFC 2119/8174 | 拿不到就报可归因原因，不用空音频冒充成功
     * std: STD-158 | RFC 9110（2022）| 60MiB 上限与 /v1/upload 同口径，超出即停并如实报 upload-too-large
     * std: STD-163 | PIPL 2021 最小必要 | 只在显式调用 / 直链被拒时发生；音频只在内存，不落盘
     */

    const RECORD_MAX_SECONDS = 900; // 老默认值（DOUYIN 未加载时的兜底）；实际夹取走 DOUYIN.clampRecordSeconds（1–18000）
    const RECORD_POLL_MS = 1000; // 旧 tabCapture 路径：每秒看一次 <video> 状态
    // 页面内录制：每 700ms 取一次分片，单次 ≤1MiB（边录边传，内存不随时长涨）
    const CAPTURE_POLL_MS = 700;
    const CAPTURE_POLL_BYTES = 1024 * 1024;
    // 60MiB：后端 /v1/upload 的硬上限（VIDEO.UPLOAD_MAX_BYTES 同口径）
    const CAPTURE_LIMIT_BYTES = 60 * 1024 * 1024;
    // 三次页面注入共用同一个 world：__DSH_REC 挂在 window 上，换 world 就换了一份全局
    const RECORD_WORLD = { world: 'MAIN' };

    /** 逐字稿有效段数（唯一计数口径）：疑似只有画面水印时记 0，其余按归一后的段数。
     *  笔记摘要 / 完成度 / 批量摘要都走这里，避免「N 段」与完成度各算一套。
     *  std: STD-086 | 项目既有约定（中文单源 + 分层）| 计数口径只写一处
     *  std: STD-004 | RFC 2119/8174 | 不得把水印段当成有效语音（不冒充内容）
     */
    function transcriptCount(tr) {
      if (!tr || tr.ok !== true) return 0;
      const segs = Array.isArray(tr.segments) ? tr.segments : [];
      return tr.watermarkOnly === true ? 0 : segs.length;
    }

    const rcText = (code, detail) => (RC && typeof RC.errorText === 'function'
      ? RC.errorText(code, detail)
      : '标签页录音失败（' + String(code || '') + '）');

    /** 秒数夹取：显式值优先（1–7200，见 DOUYIN.RECORD_HARD_MAX_SECONDS）；否则按视频时长
     *  min(时长+5, 900)；都没有 → 60s。夹取口径的单一真源在 lib/douyin.js#clampRecordSeconds。
     *  std: STD-046 | 项目分层约定 | 宿主不另写一份夹取规则
     */
    function clampRecordSeconds(sec, duration) {
      if (DOUYIN && typeof DOUYIN.clampRecordSeconds === 'function') {
        return DOUYIN.clampRecordSeconds(sec, duration);
      }
      const n = Number(sec);
      if (Number.isFinite(n) && n > 0) return Math.max(1, Math.min(RECORD_MAX_SECONDS, Math.round(n)));
      const dur = Number(duration);
      if (Number.isFinite(dur) && dur > 0) return Math.max(1, Math.min(RECORD_MAX_SECONDS, Math.ceil(dur) + 5));
      return 60;
    }

    /** 读页面第一个 <video> 的状态（不 throw：注入失败/页面跳走都当「没有可用视频」） */
    async function probeRecordSource(tabId) {
      const r = await callTab(PAGE.recordProbe, [], tabId).catch(() => null);
      if (!r || r.ok !== true) return { ok: false, hasVideo: false, duration: 0, reason: rcText('no-video') };
      return r;
    }

    /**
     * 页面侧 __err 码 → 中文（页面只回码，文案集中在宿主：离线单测只需断言码）。
     * std: STD-165 | 项目既有约定（中文文案单源）| 码→句子只在这里写一次
     */
    function recordErrText(code) {
      const c = String(code == null ? '' : code).trim();
      switch (c) {
        case 'no-video': return rcText('no-video');
        case 'no-capture': return '这个 <video> 不支持 captureStream（浏览器太旧或不是可捕获的媒体元素），无法在页面内录音。';
        case 'no-audio-track': return '这个视频没有可用音轨（或音轨还没加载）：等它真正开始播放、有声音后再录。';
        case 'no-recorder': return '当前浏览器不支持 MediaRecorder，无法在页面内录音。';
        case 'no-recorder-state': return '页面里没有进行中的录音（可能刚跳转过）：重新调用一次。';
        case 'recorder-failed': return rcText('recorder-failed');
        // 开录前的两个播放失败码 + 0 字节的两个归因码：文案只在 lib/recorder.js 写一次，这里只做码转发
        // std: STD-086 | 项目既有约定（中文单源）| host 不手抄第二份中文
        case 'autoplay-blocked': return rcText('autoplay-blocked');
        case 'not-playing': return rcText('not-playing');
        case 'page-hidden': return rcText('page-hidden');
        case 'record-seek-failed': return rcText('record-seek-failed');
        case 'record-unconfirmed': return rcText('record-unconfirmed');
        case 'record-not-buffered': return rcText('record-not-buffered');
        case '': return rcText('recorder-failed');
        default: return c; // 已经是中文（页面兜底的异常文案）就原样带出
      }
    }

    /** 注入失败 → 中文：纯码走 recordErrText，其它（访问受限 / 注入异常）原样带出 */
    function recordErrOf(err) {
      const raw = String((err && err.message) || err || '').trim();
      const m = /^([a-z][a-z-]{2,24})$/.exec(raw);
      return m ? recordErrText(m[1]) : raw;
    }

    /** base64 → Uint8Array（不依赖 Buffer；所有分片拼接后一次解码，别每块解） */
    function b64ToBytes(b64) {
      const raw = String(b64 == null ? '' : b64);
      if (!raw) return new Uint8Array(0);
      let bin = '';
      try { bin = atob(raw); } catch (_) { return new Uint8Array(0); }
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
      return out;
    }

    /**
     * 录一段页面里正在播放的声音：`<video>.captureStream()` + MediaRecorder（**无需任何授权**）。
     * 顺序固定（测试盯这条）：recordStart(rate, fromStart, MAIN) → 每 700ms recordPoll(1MiB, MAIN) → 收尾
     *   → finally recordStop(MAIN)（幂等，负责恢复 muted / playbackRate / paused）。
     * 收尾条件（按优先级）：录制自己结束（done）> 超过 60MiB > 到 maxSeconds > currentTime≥duration-0.5
     * 返回 { blob, bytes, mime, seconds }。
     * std: STD-001 | Chrome MV3 scripting.executeScript | 三次注入同一 world、分片回传、返回可序列化值
     * std: STD-004 | RFC 2119/8174 | 拿不到音轨/不支持捕获就报可归因原因，不用空音频冒充成功
     * std: STD-158 | RFC 9110（2022）| 超过 60MiB 立即停止，报 upload-too-large（不静默截断当成功）
     */
    async function recordTabAudio(spec) {
      const s = spec || {};
      const tabId = Number(s.tabId) || (await currentTabId());
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) throw new Error(rcText('no-tab'));
      const rate = RC && typeof RC.clampRate === 'function' ? RC.clampRate(s.rate) : 1;
      // 录音预算的起点放在 recordStart 成功之后（见下）：seek/等缓冲的时间不该从 maxSeconds 里扣。
      let recordStarted = -1;
      // 录音期间把**标签页**静音（用户看不到画面时也不想被声音打扰）：
      // captureStream 取的是元素自己的输出流，标签页静音位不影响它（只有元素 muted 才会让流变静音，
      // 而 recordStart 已临时把元素解除静音）；结束后恢复原静音状态。
      // std: STD-004 | RFC 2119/8174 | 静音是「不打扰」的可选项，失败不阻断录音
      let restoreMute = false;
      if (s.muteTab === true && tab.mutedInfo && tab.mutedInfo.muted !== true) {
        try {
          await chrome.tabs.update(tabId, { muted: true });
          restoreMute = true;
        } catch (_) { restoreMute = false; }
      }
      // 分片按「每片独立 base64」收：base64 每片自带 '=' 填充，**不能**直接字符串拼接后再 atob
      // （填充符落在中间会解码失败/错位），所以每片各自解成字节再串起来；片数 = 10MB/1MiB 量级，成本可忽略。
      const byteParts = [];
      let bytesHeld = 0;
      let mime = '';
      let tooLarge = false;
      let reason = '';
      let maxSeconds = RECORD_MAX_SECONDS;
      // 0 字节三向归因（AC4）：页面的回执字段是唯一判据；旧回执（无字段）退化为「未确认在播」
      let playingConfirmed = false;
      let notBuffered = false;
      let polledDuration = 0;
      let videoIndex = -1;
      let videoCount = 0;
      try {
        let info;
        // 显式 seekSec≥0（含 0）= 从指定秒开始录（长视频分段/续录用）；只有明确传了 seekSec 才走 seek，
        // seekSec=0 不能再被当作「没传」而放弃归零。否则沿用 fromStart（默认从头录）。
        const seekRaw = s.seekSec;
        const hasSeekSec = seekRaw !== undefined && seekRaw !== null && seekRaw !== '';
        const seekNum = Number(seekRaw);
        const seekRequested = hasSeekSec && Number.isFinite(seekNum) && seekNum >= 0;
        const wantSeek = seekRequested ? Math.floor(seekNum) : 0;
        const startArgs = seekRequested ? [rate, false, wantSeek] : [rate, s.fromStart === true];
        try {
          info = await callTab(PAGE.recordStart, startArgs, tabId, null, RECORD_WORLD);
        } catch (e) {
          throw new Error(recordErrOf(e));
        }
        if (!info || info.ok !== true) throw new Error(recordErrText(info && info.__err));
        playingConfirmed = info.playingConfirmed === true;
        notBuffered = info.notBuffered === true;
        // 要录指定起点（分段/续录）或明确从头录时，seek 不成立就必须失败：
        // 否则会把当前位置的音频当成目标片段，时间戳却按目标起点相加，内容与时间轴错位。
        if ((seekRequested && (info.notBuffered === true || info.seeked === false))
          || (s.fromStart === true && !seekRequested && info.notBuffered === true)) {
          throw new Error(recordErrText('record-seek-failed'));
        }
        recordStarted = nowFn();
        videoIndex = Number.isInteger(info.videoIndex) ? info.videoIndex : -1;
        videoCount = Number(info.videoCount) || 0;
        mime = String(info.mime || '') || ((RC && RC.MIME_FALLBACK) || 'audio/webm');
        const duration = Number(info.duration) || 0;
        polledDuration = duration;
        maxSeconds = clampRecordSeconds(s.maxSeconds, duration);
        const budget = maxSeconds * 1000;
        for (;;) {
          await sleepFn(CAPTURE_POLL_MS);
          let poll = null;
          try {
            poll = await callTab(PAGE.recordPoll, [CAPTURE_POLL_BYTES], tabId, null, RECORD_WORLD);
          } catch (_) {
            poll = null; // 页面跳走 / 标签被关：按已录内容收尾（有内容就不算失败）
          }
          if (!poll || poll.ok !== true) { reason = 'page-gone'; break; }
          // 页面被切到后台：继续录也只会得到 0 字节/半截，尽早停下并如实归因。
          if (poll.visible === false) { reason = 'page-hidden'; break; }
          if (poll.mime) mime = String(poll.mime);
          if (poll.duration !== undefined && poll.duration !== null) {
            const pd = Number(poll.duration);
            if (Number.isFinite(pd) && pd > 0) polledDuration = pd;
          }
          if (poll.base64) {
            const seg = b64ToBytes(poll.base64);
            if (seg.length) byteParts.push(seg);
          }
          bytesHeld += Math.max(0, Number(poll.bytes) || 0);
          const state = String(poll.state || '');
          if (state !== 'recording' && poll.done === true) { reason = 'ended'; break; }
          const over = RC && typeof RC.overLimit === 'function'
            ? RC.overLimit(bytesHeld)
            : bytesHeld > CAPTURE_LIMIT_BYTES;
          if (over) { tooLarge = true; reason = 'too-large'; break; }
          if (nowFn() - recordStarted >= budget) { reason = 'timeout'; break; }
          const dur = duration > 0 ? duration : (Number(poll.duration) || 0);
          const cur = Number(poll.currentTime);
          if (dur > 0 && Number.isFinite(cur) && cur >= dur - 0.5) { reason = 'eof'; break; }
        }
      } finally {
        // 幂等：录制已结束时它就是「恢复页面 + 释放音轨」
        try { await callTab(PAGE.recordStop, [], tabId, null, RECORD_WORLD); } catch (_) {}
        // 静音是本次临时加的才恢复；本来就静音的标签页不动
        if (restoreMute) await chrome.tabs.update(tabId, { muted: false }).catch(() => {});
      }
      if (tooLarge) {
        // 生产必加载 lib/video.js，文案以它为单源；纯单测沙箱没有 VIDEO 时退到 recorder.js（逐字一致）
        throw new Error(VIDEO && typeof VIDEO.errorText === 'function'
          ? VIDEO.errorText('upload-too-large')
          : rcText('upload-too-large'));
      }
      // 页面被切后台就整段作废：有字节也是不可信的半截，不得当成功音频上传（避免把 0 字节说成"音量问题"）。
      if (reason === 'page-hidden') throw new Error(rcText('page-hidden'));
      let total = 0;
      for (const seg of byteParts) total += seg.length;
      // 0 字节先分因再报（AC4）：页面中途消失 / 未确认在播 / 开头未缓冲 / 已确认有声但录音器 0 段
      // std: STD-004 | RFC 2119/8174 | MUST 归因到真实原因并给下一步；MUST NOT 用一句万能话术覆盖多种原因
      if (!total) {
        throw new Error(rcText(reason === 'page-gone'
          ? 'record-page-gone'
          : !playingConfirmed
            ? 'record-unconfirmed'
            : notBuffered ? 'record-not-buffered' : 'empty'));
      }
      const u8 = new Uint8Array(total);
      let at = 0;
      for (const seg of byteParts) { u8.set(seg, at); at += seg.length; }
      const seconds = recordStarted >= 0 ? Math.max(0, Math.round((nowFn() - recordStarted) / 1000)) : 0;
      const durationOut = polledDuration;
      dbg('http', 'info', 'capStream 录音 ' + seconds + 's · ' + Math.round(u8.length / 1024) + 'KB'
        + (reason ? ' · ' + reason : ''));
      // 只记布尔 / 下标 / 秒数，不含 URL、src、音频字节明细
      // std: STD-162 | CWE-532 | 日志只含状态与计数，不含凭据 / 地址 / 音频内容
      dbg('http', 'info', 'capStream 归因 · video#' + videoIndex + '/' + videoCount
        + ' · playing=' + playingConfirmed + ' · buffered=' + !notBuffered
        + (durationOut > 0 ? ' · duration=' + Math.round(durationOut) + 's' : ''));
      return {
        blob: new Blob([u8], { type: mime }),
        bytes: u8.length,
        mime: mime,
        seconds: seconds,
        // 只供覆盖率（AC6）：不写日志、不外发；来自 recordStart 回执或最后一次轮询
        duration: Number.isFinite(durationOut) && durationOut > 0 ? durationOut : 0,
      };
    }

    /* ── 旧路径（chrome.tabCapture + offscreen）：保留但不调用 ──────────────────
     * 为什么不默认用：见上方块注释 —— 生产形态下点图标只切侧栏，Chrome 不会授予 tab 级
     * kTabCaptureForTab，getMediaStreamId 必然失败。这里只作为「未来若改了 action 入口」的可选项。
     * std: STD-162 | CWE-532 | 不透出 streamId / chromeMediaSourceId / 浏览器原文
     */

    /** 取 stream id：Chrome 116+ 的 `targetTabId` 参数（旧路径专用） */
    async function getTabMediaStreamId(tabId) {
      const cap = chrome.tabCapture;
      if (!cap || typeof cap.getMediaStreamId !== 'function') throw new Error(rcText('unsupported'));
      let id = '';
      try {
        id = await cap.getMediaStreamId({ targetTabId: tabId });
      } catch (e) {
        const msg = String((e && e.message) || e);
        const why = /gesture|user activation|activeTab|invoked/i.test(msg) ? '需要先在这个标签页上使用过一次扩展' : '';
        throw new Error(rcText('capture-permission', why));
      }
      if (!id) throw new Error(rcText('capture-permission'));
      return String(id);
    }

    /** 等结束（旧路径）：video.ended / currentTime ≥ duration-0.5 / 到达 maxSeconds */
    async function waitRecordEnd(tabId, duration, maxSeconds, started) {
      const dur = Number(duration) || 0;
      const budget = Math.max(1, Number(maxSeconds) || 1) * 1000;
      for (;;) {
        await sleepFn(RECORD_POLL_MS);
        if (nowFn() - started >= budget) return 'timeout';
        const st = await callTab(PAGE.recordProbe, [], tabId).catch(() => null);
        if (!st || st.ok !== true) return 'page-gone';
        if (st.ended) return 'ended';
        if (dur > 0 && Number(st.currentTime) >= dur - 0.5) return 'eof';
      }
    }

    /** 旧路径实现（chrome.tabCapture + offscreen）。
     * **当前不启用**：生产形态 `setPanelBehavior({openPanelOnActionClick:true})` 下点图标只切侧栏，
     * Chrome 不会授予 tab 级 kTabCaptureForTab，getMediaStreamId 必报
     * "Extension has not been invoked for the current page" —— 所以默认路径改用页面内
     * `<video>.captureStream()`（见 recordTabAudio）。本函数**保留作未来可选**：若入口改回
     * action.onClicked 形态，可一键切回。全仓无调用点（dev/test-host.mjs 断言
     * `chrome.tabCapture.getMediaStreamId` 被调用 0 次）。
     */
    async function recordTabAudioViaTabCapture(spec) {
      const s = spec || {};
      if (!recordTab) throw new Error(rcText('unsupported'));
      const tabId = Number(s.tabId) || (await currentTabId());
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) throw new Error(rcText('no-tab'));
      const prevMuted = !!tab.muted;
      const rate = RC && typeof RC.clampRate === 'function' ? RC.clampRate(s.rate) : 1;
      let prep = null;
      let ctrl = null;
      const started = nowFn();
      try {
        if (prevMuted) await chrome.tabs.update(tabId, { muted: false });
        prep = await callTab(PAGE.recordPrep, [rate], tabId);
        if (!prep || prep.ok !== true) throw new Error((prep && prep.reason) || rcText('no-video'));
        const duration = Number(prep.duration) || 0;
        const maxSeconds = clampRecordSeconds(s.maxSeconds, duration);
        const streamId = await getTabMediaStreamId(tabId);
        ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        const recP = Promise.resolve().then(() => recordTab({
          tabId: tabId,
          streamId: streamId,
          maxMs: maxSeconds * 1000,
          rate: rate,
          signal: ctrl ? ctrl.signal : undefined,
        }));
        recP.catch(() => {});
        await waitRecordEnd(tabId, duration, maxSeconds, started);
        if (ctrl) ctrl.abort();
        const rec = await recP;
        if (!rec || !(Number(rec.bytes) > 0)) throw new Error(rcText('empty'));
        const secs = Number(rec.seconds);
        return {
          blob: rec.blob,
          bytes: Number(rec.bytes) || 0,
          mime: String(rec.mime || ''),
          seconds: Number.isFinite(secs) && secs >= 0 ? Math.round(secs) : Math.max(0, Math.round((nowFn() - started) / 1000)),
        };
      } finally {
        if (ctrl) { try { ctrl.abort(); } catch (_) {} }
        if (prep && prep.ok === true) {
          await callTab(PAGE.recordRestore, [prep.prev || null], tabId).catch(() => null);
        }
        if (prevMuted) await chrome.tabs.update(tabId, { muted: true }).catch(() => {});
      }
    }

    /**
     * 录音兜底：直链与上传都被 CDN 拒（403）时，录标签页声音 → 现有 /v1/upload → 同一个轮询。
     * 页面没有可用 <video>（duration 未知）→ 返回 null（不适用，上层按原错误降级为素材笔记）。
     * std: STD-158 | RFC 9110（2022）| 只有「取流被拒」才值得换这条与出口无关的路
     */
    async function ytTranscribeViaRecording(tabId, spec) {
      const s = spec || {};
      const probe = await probeRecordSource(tabId);
      const duration = Number(probe && probe.duration) || 0;
      if (!probe || probe.ok !== true || !probe.hasVideo || !(duration > 0)) return null;
      const maxSeconds = Math.max(1, Math.min(RECORD_MAX_SECONDS, Math.ceil(duration) + 5));
      dbg('http', 'info', '录音兜底 ' + maxSeconds + 's → POST /v1/upload');
      // 兜底的目标是「整段转写」：用户可能已经把视频播到中段，必须 seek 回 0 再录，
      // 否则录到的只有后半段（时间戳对不上、内容缺一半）。用户自己显式调 tab_record 时不传（不动他的播放位置）。
      // std: STD-004 | RFC 2119/8174 | 意图显式：只在兜底路径传 fromStart
      dbg('note', 'info', '录音兜底：从 0 秒开始');
      const rec = await recordTabAudio({ tabId: tabId, maxSeconds: maxSeconds, rate: 1, fromStart: true });
      if (VIDEO.uploadOverLimit(rec.bytes)) throw new Error(VIDEO.errorText('upload-too-large'));
      const started = nowFn();
      const fileName = /webm/i.test(rec.mime) ? 'audio.webm' : VIDEO.UPLOAD_FILE_NAME;
      dbg('http', 'info', '录音完成 ' + rec.seconds + 's · ' + Math.round(rec.bytes / 1024) + 'KB → POST /v1/upload');
      const up = await ytUploadAudio(rec.blob, { signal: s.signal, fileName: fileName });
      const res = await ytPollTranscribeJob(up.cfg, up.jobId, { signal: s.signal, maxWaitSec: s.maxWaitSec, started: started });
      return {
        language: res.language,
        segments: res.segments,
        recording: { seconds: rec.seconds, mime: rec.mime, bytes: rec.bytes },
      };
    }

    /** 「直链/上传被 CDN 拒」判定：状态 403 或文案里带 403（media-http 文案恒带状态码） */
    function isMediaDenied(status, reason) {
      if (Number(status) === 403) return true;
      return /HTTP\s*403|（403）|\(403\)/.test(String(reason || ''));
    }


    /**
     * 逐字稿编排：字幕优先（零成本）；无字幕按三态决定 ASR / 跳过 / 未配置提醒。
     * 任何增强失败只记 reason，绝不 throw 到笔记层（笔记照常产出）。
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 三态判定只在 VIDEO.transcriptPlan，宿主不重写
     * std: STD-007 | PIPL 2021 最小必要 | unconfigured 分支在取媒体之前返回（零外发）
     */
    async function resolveYouTubeTranscript(input, cap, ctx) {
      const hasCaption = !!(cap && cap.segments && cap.segments.length);
      const plan = VIDEO.transcriptPlan(input && input.transcript, hasCaption, backendConfigured());
      if (plan.source === 'caption') return null;
      // 字幕轨在、正文空（timedtext 200 + 空 body）：不重试、不转 ASR、不上传（0 配额消耗），
      // 直接把可归因原因交给笔记层。transcript:false 仍优先（用户明确不要转写 → 走 skipped）。
      // std: STD-158 | RFC 9110（2022）| 空正文不属于可兜底的取流错误，绝不触发上传
      if (cap && cap.captionEmpty === true && !(input && input.transcript === false)) {
        return {
          requested: true,
          ok: false,
          unconfigured: false,
          language: '',
          segments: [],
          reason: cap.captionEmptyReason || CAPTION_EMPTY_REASON,
        };
      }
      if (plan.unconfigured) {
        return { requested: true, ok: false, unconfigured: true, language: '', segments: [], reason: '' };
      }
      if (plan.source !== 'asr') {
        return { requested: false, skipped: true, unconfigured: false, language: '', segments: [], reason: '' };
      }
      // 显式 true 但没 token：直接给可归因原因，不为了取直链去开页面（零外发）
      if (!backendConfigured()) {
        return { requested: true, ok: false, unconfigured: false, language: '', segments: [], reason: VIDEO.errorText('backend-unconfigured') };
      }
      // 兜底资格与页面 tab 必须在 try 外：catch 里的录音兜底要用它们
      // （合集显式传 uploadFallback:false = 不静默批量外发；tabId=0 表示页面是本工具临时开的、已关闭）
      const pageTabId = Number(cap && cap.tabId) || 0;
      const allowUpload = (input || {}).uploadFallback !== false;
      try {
        // wantAudio：ASR 要的是分轨音频；页面那份常常只剩 1 条混流 progressive（实测 itag 18），
        // 此时换 innertube 再取一次（详见 captureYouTubeMedia 注释）
        const media = await captureYouTubeMedia(cap.videoId, { wantAudio: true });
        // std: STD-004 | RFC 2119/8174 | 文字只需要音频：缺音频报 no-audio，不冒充「视频没有内容」；
        // 但矩阵全客户端 LOGIN_REQUIRED 时是「需要登录」，不是「没有音轨」（2026-12-12 真机实测）
        const need = VIDEO.mediaFor('audio', media);
        if (!need.ok) {
          if (String(media.playability || '') === 'LOGIN_REQUIRED') throw new Error(VIDEO.errorText('media-login'));
          throw new Error(VIDEO.errorText(need.reason));
        }
        // 取流失败（403/网络中断）时重新取一次直链再试一次：直链绑 IP 且有时效，
        // 用户切网络/换了 CDN 节点后重取往往能成；只重试一次，避免把风控打成雪崩
        const recaptureAudio = async () => {
          const again = await captureYouTubeMedia(cap.videoId, { wantAudio: true });
          const n2 = VIDEO.mediaFor('audio', again);
          return n2.ok ? n2.url : '';
        };
        /* 上传兜底用**码率升序**的候选，且第一条当起点（2026-12-12 真机定案）：
         * 链路 50–70KB/s，用「最佳音质」140（≈9.5MB）结构上就要 150s+；139（≈3.7MB）才进得了预算。
         * 音质差一点无所谓——上传兜底的目标本来就是「先把逐字稿拿到」。
         * 直链路径（ytTranscribe）仍用 need.url = pickMedia().audio（最佳音质），语义不变。
         * std: STD-004 | RFC 2119/8174 | 顺序是「先试哪条」，不是「一定能取到」的承诺
         */
        const uploadCandidates = (Array.isArray(media.uploadCandidates) ? media.uploadCandidates : [])
          .map((c) => String((c && c.url) || ''))
          .filter((u) => u && VIDEO.isAllowedMediaUrl(u));
        const uploadStartUrl = uploadCandidates[0] || need.url;
        // 直链 ASR 失败时按 uploadFallbackEligible 决定是否转「扩展取字节 → 上传」
        // std: STD-158 | RFC 9110（2022）| 401/429/超时/no-audio 不转兜底；只转「取流被拒」与出网受限
        // std: STD-163 | PIPL 2021 最小必要 | 合集显式传 uploadFallback:false = 不静默批量外发
        let res;
        const forceDirect = !!(input && input.forceDirect === true);
        const noEgressAt = await readYtNoEgressAt();
        // 24h 内记住「后端没有 YouTube 出口」→ 跳过直链，直接上传（省 20–60s）
        // 只在允许上传时跳过；合集（uploadFallback:false）仍按原语义只走直链
        const skipDirect = allowUpload && !forceDirect && ytNoEgressActive(noEgressAt);
        if (skipDirect) {
          dbg('http', 'info', '跳过直链（24h 内已知后端无 YouTube 出口）');
          res = await ytTranscribeViaUpload(uploadStartUrl, {
            maxWaitSec: (input || {}).transcriptMaxWaitSec,
            signal: ctx && ctx.signal,
            recapture: recaptureAudio,
            pageTabId: pageTabId,
            candidates: uploadCandidates,
          });
        } else {
          try {
            res = await ytTranscribe(need.url, {
              maxWaitSec: (input || {}).transcriptMaxWaitSec,
              signal: ctx && ctx.signal,
            });
          } catch (err) {
            const status = (err && err.status) || 0;
            const msg = String((err && err.message) || err);
            // 出口不可达 → 记住 24h（下一次直接上传；forceDirect 可忽略）
            if (isNoEgressError(msg)) await markYtNoEgress();
            if (!allowUpload || !VIDEO.uploadFallbackEligible(status, msg)) throw err;
            try {
              res = await ytTranscribeViaUpload(uploadStartUrl, {
                maxWaitSec: (input || {}).transcriptMaxWaitSec,
                signal: ctx && ctx.signal,
                recapture: recaptureAudio,
                pageTabId: pageTabId,
                candidates: uploadCandidates,
              });
            } catch (e2) {
              // 原错误必须保留（I5）：截短原错误，保证「；上传兜底也失败：…」不被上层 200 字截断吃掉。
              // 80 字是实测值：120 字 + 兜底那句（~83 字）会超过 200，把「已尝试 N 条直链」截掉。
              const orig = safeText(String((err && err.message) || err), 80);
              throw new Error(VIDEO.withUploadFailure(orig, String((e2 && e2.message) || e2)));
            }
          }
        }
        return { requested: true, ok: true, unconfigured: false, language: res.language, segments: res.segments, reason: '' };
      } catch (err) {
        const status = (err && err.status) || 0;
        const msg = safeText((err && err.message) || err, 200) || '未取到逐字稿';
        // 最后一层兜底：直链与上传都被 CDN 拒（403）→ 改录标签页声音（与站点 / 出口无关）。
        // 只在该 watch 页还开着时做；合集（uploadFallback:false）不启用（实时成本 × 条目数）。
        // std: STD-163 | PIPL 2021 最小必要 | 与直链同一条 /v1/upload 通道，不新增外发面
        if (allowUpload && pageTabId && isMediaDenied(status, msg) && !(ctx && ctx.signal && ctx.signal.aborted)) {
          try {
            const viaRec = await ytTranscribeViaRecording(pageTabId, {
              signal: ctx && ctx.signal,
              maxWaitSec: (input || {}).transcriptMaxWaitSec,
            });
            if (viaRec) {
              return {
                requested: true,
                ok: true,
                unconfigured: false,
                language: viaRec.language,
                segments: viaRec.segments,
                reason: '',
                recording: viaRec.recording,
              };
            }
          } catch (e2) {
            const why = safeText((e2 && e2.message) || e2, 120);
            return {
              requested: true,
              ok: false,
              unconfigured: false,
              language: '',
              segments: [],
              reason: safeText(msg + '；录音兜底也失败：' + why, 200),
            };
          }
        }
        return {
          requested: true,
          ok: false,
          unconfigured: false,
          language: '',
          segments: [],
          reason: msg,
        };
      }
    }

    /** 画面文字编排（与逐字稿同构）；base 一并返回，供 buildNote 把截图拼成绝对地址 */
    async function resolveYouTubeOcr(input, cap, ctx) {
      const decided = VIDEO.ocrPlan(input && input.ocr, backendConfigured());
      const base = VIDEO.normalizeBase(douyinBackend().base);
      if (decided.unconfigured) {
        return {
          requested: true, ok: false, unconfigured: true, base: base, language: '',
          segments: [], screenshots: [], droppedScreenshots: 0, elapsedMs: 0, reason: '',
        };
      }
      if (!decided.requested) return null;
      // 显式 true 但没 token：直接给可归因原因，不为了取直链去开页面（零外发）
      if (!backendConfigured()) {
        return {
          requested: true, ok: false, unconfigured: false, base: base, language: '',
          segments: [], screenshots: [], droppedScreenshots: 0, elapsedMs: 0,
          reason: VIDEO.errorText('backend-unconfigured'),
        };
      }
      try {
        const media = await captureYouTubeMedia(cap.videoId);
        // std: STD-004 | RFC 2119/8174 | OCR 只需要画面：缺画面报 no-video，不冒充「视频没有内容」
        const need = VIDEO.mediaFor('video', media);
        if (!need.ok) throw new Error(VIDEO.errorText(need.reason));
        const res = await ytOcr(need.url, {
          maxFrames: (input || {}).ocrMaxFrames,
          signal: ctx && ctx.signal,
        });
        return {
          requested: true,
          ok: true,
          unconfigured: false,
          base: VIDEO.normalizeBase(douyinBackend().base),
          language: res.language,
          segments: res.segments,
          screenshots: res.screenshots,
          droppedScreenshots: res.droppedScreenshots,
          elapsedMs: res.elapsedMs,
          reason: '',
        };
      } catch (err) {
        return {
          requested: true,
          ok: false,
          unconfigured: false,
          base: VIDEO.normalizeBase(douyinBackend().base),
          language: '',
          segments: [],
          screenshots: [],
          droppedScreenshots: 0,
          elapsedMs: 0,
          reason: safeText((err && err.message) || err, 200) || '未取到画面文字',
        };
      }
    }


    /* ── 抖音：短链解析 / 标签页复用 / 抓取 ─────────────────────────────────────
     * 与 YouTube 链路同构：复用用户已开的页面，否则后台开一个静音页、读完关掉。
     * 全程只读（不点、不输入、不点赞、不发评论）；评论走 DOM 增量，预算集中在这里（设计 D4）。
     * std: STD-001 | Chrome MV3 scripting.executeScript | 注入只到主 frame，tab 生命周期自己管理
     * std: STD-007 | PIPL 2021 最小必要 | 只读当前单个作品公开可见内容；fetch 一律 credentials:'omit'
     * std: STD-005 | OWASP ASVS 4.0.3 V14 | 不新增权限、零依赖，只复用既有 tabs/scripting
     */

    /** 带预算的 fetch：短链跟随重定向时，网络黑洞不能把工具调用挂死（F8）。 */
    async function fetchWithTimeout(url, opts, ms) {
      const budget = Math.max(1000, Number(ms) || 5000);
      const init = Object.assign({ credentials: 'omit' }, opts || {});
      if (typeof setTimeout !== 'function') return fetch(url, init);
      let ac = null;
      if (typeof AbortController === 'function') {
        try { ac = new AbortController(); } catch (_) { ac = null; }
      }
      let timer = null;
      const cutoff = new Promise((_, reject) => {
        timer = setTimeout(() => {
          if (ac) { try { ac.abort(); } catch (_) {} }
          reject(new Error('fetch timeout'));
        }, budget);
      });
      try {
        const req = ac ? fetch(url, Object.assign({}, init, { signal: ac.signal })) : fetch(url, init);
        return await Promise.race([req, cutoff]);
      } finally {
        clearTimeout(timer);
      }
    }

    /**
     * 分享文案 / 短链 / 标准链接 / 裸 id → { awemeId, url }。
     * 解析不了就是解析不了：**不回退到「当前标签页随便哪个抖音视频」**——
     * 那会把用户没请求的另一个作品的内容当成本次结果交付（F2）。
     */
    async function resolveDouyinUrl(text) {
      const s = String(text || '').trim();
      const parsed = DOUYIN.parseShare(s);
      if (parsed.awemeId) {
        return { awemeId: parsed.awemeId, url: parsed.url || `https://www.douyin.com/video/${parsed.awemeId}` };
      }
      if (parsed.url && /^https?:\/\/v\.douyin\.com\//i.test(parsed.url)) {
        // 短链只有联网跟随重定向才知道作品 id；5 秒预算，超时/失败都报「短链解析失败」
        let id = null;
        try {
          const res = await fetchWithTimeout(parsed.url, { redirect: 'follow' }, 5000);
          id = DOUYIN.awemeId(String((res && res.url) || ''));
        } catch (_) { /* 网络失败 / 超时 → 走统一失败语义 */ }
        if (id) return { awemeId: id, url: `https://www.douyin.com/video/${id}` };
        throw new Error(DOUYIN.errorText('short-link'));
      }
      // 抖音域名但没有作品 id（主页 / 用户页 / 搜索页 / 3 位数字 id），或压根不是抖音域名（F-7）
      const cand = parsed.url || s;
      if (DOUYIN.isDouyinUrl(cand)) throw new Error(DOUYIN.errorText('not-video', cand.slice(0, 120)));
      throw new Error(DOUYIN.errorText('not-douyin', s.slice(0, 120)));
    }

    /**
     * 后台标签页里抖音播放器**不会初始化**（`document.hidden=true` → `duration` 恒 0、title 空）。
     * 录音前必须让这张页「可见一次」：激活 → 等 `duration>0`（≤8s）。实测（2026-12-14，Chrome 158）：
     * 激活后约 2.5s 就绪；之后被其它标签挤回后台，音频**仍继续出**（3s 窗口内录制正常，见 dev/probe-attach-record.mjs）。
     * 返回 { ok, activated, duration }；超时 ok=false，由调用方报可归因错误（不猜、不拿 0 时长硬录）。
     * std: STD-004 | RFC 2119/8174 | 拿不到时长就是拿不到；MUST NOT 在 duration=0 时假装可录
     */
    let playableQueue = Promise.resolve();

    /** 前台录音锁：Chrome 同一窗口只有活动标签页可见，而可见是录音成立的前提。
     *  批量/分段任务可以并行开页、取直链、轮询 ASR，但「激活 + 录音」必须一段一段来；
     *  否则后一个任务激活自己的页时会把正在录的前一个挤到后台，录出 0 字节/半截。
     *  锁只包住前台录音；不包直链/转写网络等待（那些仍可并发）。 */
    let foregroundRecordQueue = Promise.resolve();
    function withForegroundRecord(fn) {
      const run = foregroundRecordQueue.then(() => fn(), () => fn());
      foregroundRecordQueue = run.then(() => {}, () => {});
      return run;
    }

    async function ensureVideoPlayable(tabId, timeoutMs) {
      const first = await probeRecordSource(tabId);
      const dur0 = Number(first && first.duration) || 0;
      const visible0 = !(first && first.visible === false);
      // 探针形状不可用（注入失败/旧页面/测试替身）：不强行激活，交给 recordStart 报自己的可归因错误。
      // 真实页面（含后台新页）一定有 hasVideo 布尔字段；hasVideo:false 正是「后台页还没建播放器」。
      const shapeOk = !!(first && first.ok === true && typeof first.hasVideo === 'boolean');
      if (shapeOk && dur0 > 0 && visible0) return { ok: true, activated: false, duration: dur0, visible: visible0 };
      if (!shapeOk) return { ok: true, activated: false, duration: dur0, visible: visible0 };
      // 播放器就绪 ≠ 可以录：隐藏页即使 duration 已有值，也会停音频（0 字节/半截）。
      // 隐藏、无 <video>（后台新页还没建播放器）、duration=0，都必须先激活再等。
      // 同一时刻只激活一张页（全局串行）；真正的录音串行由上层 withForegroundRecord 保证
      // std: STD-004 | RFC 2119/8174 | 多个任务同时激活会把对方挤回隐藏，必须消除这种竞态
      const run = playableQueue.then(() => activateAndWait(tabId, timeoutMs));
      playableQueue = run.then(() => {}, () => {});
      return run;
    }

    /** 激活一张页并等播放器就绪（只由 ensureVideoPlayable 的串行队列调用） */
    async function activateAndWait(tabId, timeoutMs) {
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      const budget = Math.max(2000, Number(timeoutMs) || 8000);
      const started = nowFn();
      // 轮数上限（16 轮 × 500ms = 8s）与时间预算双保险：sleep/now 被替身时不至于死循环
      for (let round = 0; round < 16; round++) {
        await sleepFn(500);
        const p = await probeRecordSource(tabId);
        const dur = Number(p && p.duration) || 0;
        const visible = !(p && p.visible === false);
        if (dur > 0 && visible) return { ok: true, activated: true, duration: dur, visible: visible };
        if (nowFn() - started >= budget) break;
      }
      return { ok: false, activated: true, duration: 0, visible: false };
    }

    /** 后台开一个静音抖音作品页并等它加载完（created=true，调用方在 finally 里关）
     *  opts.ensurePlayable=true 时额外做「激活一次等播放器就绪」（录音路径必须；抓数据路径不需要，避免抢焦点）
     */
    async function openDouyinTab(awemeId, opts) {
      const ensurePlayable = !!(opts && opts.ensurePlayable);
      const t = await chrome.tabs.create({ url: `https://www.douyin.com/video/${encodeURIComponent(awemeId)}`, active: false });
      await chrome.tabs.update(t.id, { muted: true }).catch(() => {});
      const loaded = await waitForLoad(t.id, 25000);
      if (!loaded || loaded.status !== 'complete') {
        await chrome.tabs.remove(t.id).catch(() => {});
        throw new Error('后台打开抖音作品页超时。请先在浏览器里打开这个链接，确认能看到内容后再试。');
      }
      let activated = false;
      if (ensurePlayable) {
        const r = await ensureVideoPlayable(t.id);
        activated = r.activated === true;
        if (!r.ok) {
          await chrome.tabs.remove(t.id).catch(() => {});
          throw new Error('打开了作品页但播放器没就绪（后台标签页不加载播放器，激活后 8s 内仍拿不到时长）。下一步：先在浏览器里手动打开这个作品页、确认能播，再重试。');
        }
      }
      return { tabId: t.id, created: true, activated };
    }

    /**
     * 复用已开的抖音页——**只复用 pathname 严格等于 /video/<id> 的那张**。
     * 「URL 里含这个 id」不可用：`/user/self?modal_id=<id>` 这类弹层页的 URL 里也有 id，
     * 但页面是主页浮层（内容可能是别的作品），复用就会把别的作品当成本次结果交付（F1 事故根因）。
     * 没有对得上的页就自己开一张干净的（created=true，读完关）。
     * std: STD-004 | RFC 2119/8174 | 不得用子串匹配复用标签页：只认路径同一性（允许末尾单个 /）
     */
    async function pickDouyinTab(awemeId, opts) {
      const want = '/video/' + encodeURIComponent(awemeId);
      const found = await chrome.tabs
        .query({ url: ['https://www.douyin.com/*', 'https://www.iesdouyin.com/*'] })
        .catch(() => []);
      const exacts = (found || []).filter((t) => {
        if (!t || t.id == null || t.status !== 'complete' || t.discarded) return false;
        let p = '';
        try { p = new URL(String(t.url || '')).pathname; } catch (_) { return false; }
        return p === want || p === want + '/';
      });
      // 同 URL 可能有多张页（反复重试/用户自己开过）：优先活动页，别复用隐藏在后面的那张。
      const exact = exacts.find((t) => t.active === true) || exacts[0];
      if (exact) {
        // 复用页也要保证可录：它可能 duration 已有值但正被别的标签挤到后台（或播放器没初始化），
        // 旧逻辑只在「新建页」时做 ensurePlayable，复用页直接跳过 → 录音 0 字节。
        if (opts && opts.ensurePlayable) {
          const ready = await ensureVideoPlayable(exact.id);
          if (!ready || ready.ok !== true) {
            throw new Error('复用的作品页播放器没就绪（后台标签页不加载播放器，激活后 8s 内仍拿不到时长）。下一步：先用 browser_switch_tab 切到该页确认能播，再重试。');
          }
        }
        return { tabId: exact.id, created: false };
      }
      return openDouyinTab(awemeId, opts);
    }

    /** 注入时的"页面还没准备好"类抖动（对齐 captureCaptions 的 transient 判定） */
    const isTransientInjection = (msg) => /Frame with ID|No frame|was removed|页面还没做过|Cannot access/i.test(String(msg || ''));

    /**
     * 抖音**作品数据**必须注入到页面主世界（world:'MAIN'）。
     * chrome.scripting.executeScript 默认在隔离世界执行：页面 window 上的 SSR 全局
     * （_ROUTER_DATA / __RENDER_DATA__ / _SSR_DATA / __INITIAL_STATE__）在隔离世界里恒为 undefined，
     * 那四条分支会变成死代码 —— 真实运行只剩 DOM 兜底，统计/图片/发布时间恒空且被写成 0（F-V1）。
     * 老版本 Chrome 不认 world 参数时退回隔离世界（DOM 兜底仍可用，不静默失效）。
     * std: STD-001 | Chrome MV3 scripting.executeScript | 页面 world 全局需 world:'MAIN'（Chrome ≥111），隔离世界读不到
     */
    async function callDouyinTab(fn, args, tabId) {
      try {
        return await callTab(fn, args, tabId, null, { world: 'MAIN' });
      } catch (err) {
        const m = String((err && err.message) || err);
        // API 级不支持 / 被拦：world 参数不认（<111）、CSP 拦截、参数非法 → 退回隔离世界（DOM 兜底仍可用）
        if (/world|csp|content security policy|invalid value|unexpected property|not supported|unsupported/i.test(m)) {
          return callTab(fn, args, tabId);
        }
        throw err;
      }
    }

    /** 页面侧的中文原因 → 统一失败语义（文案只在 lib/douyin.js#errorText 里维护一份） */
    function mapDouyinError(msg) {
      const m = String(msg || '');
      if (/风控|验证码|安全验证|访问过于频繁|429/.test(m)) return DOUYIN.errorText('risk');
      if (/需要登录|登录后查看|扫码登录|登录/.test(m)) return DOUYIN.errorText('login');
      if (/页面结构变更|没在页面里找到/.test(m)) return DOUYIN.errorText('structure', m);
      // 未命中任何已知原因时也不许把英文技术异常原样抛给用户（F-8）：落到中文兜底，原串作为细节
      return DOUYIN.errorText('empty', m);
    }

    /**
     * 身份判定：页面自证（canonical > og:url > pathname）优先，页面数据 id 次之；
     * **都不许用请求 id 自证**。取不到 → unverified；对不上 → mismatch。
     * std: STD-004 | RFC 2119/8174 | 取不到可验证身份时不得交付
     */
    function judgeDouyinIdentity(infoRes, info, target) {
      const pi = (infoRes && infoRes.pageIdentity) || {};
      const pageId = String(pi.awemeId || '');
      const dataId = String((info && info.awemeId) || '');
      const id = pageId || dataId;
      const source = pageId ? String(pi.source || 'canonical') : (dataId ? 'data' : '');
      if (!id) return { ok: false, kind: 'unverified', source: '' };
      if (id !== target.awemeId) return { ok: false, kind: 'mismatch', source, id };
      // 页面身份与页面数据互相矛盾：宁可拒绝，不交付
      if (dataId && dataId !== target.awemeId) return { ok: false, kind: 'mismatch', source: 'data', id: dataId };
      return { ok: true, source, id };
    }

    /* 评论抓取的三个预算常量（AC4.2-4.4）：集中在一处，测试与排障都只认这里。
     * 默认 30 条（工具参数仍可 1..50）；轮次上限 30；单次总时长上限 12s；每趟 sleep 350ms 不变。
     * std: STD-002 | JSON Schema 2020-12（工具子集）| 默认值与上限只写在 description，运行期按下面的常量夹取
     * std: STD-004 | RFC 2119/8174 | 预算耗尽时如实返回实际条数 + stopReason，不编造评论
     */
    const COMMENT_LIMIT_DEFAULT = 30;
    const COMMENT_ROUNDS = 30;
    const COMMENT_BUDGET_MS = 12000;

    /**
     * 抓一个抖音作品：url → awemeId → 作品数据 → 有限趟评论 → 归一。
     * 失败一律抛可归因的中文错误；评论取不到只返回 0 条 + 原因（不抛错）。
     */
    async function captureDouyin(input) {
      if (!DOUYIN) throw new Error('lib/douyin.js 没加载（它必须先于 lib/host-chrome.js 引入）。');
      const mode = String((input && input.mode) || '');
      // AC4.1/4.2：省略 → 默认 30；显式 0 / 负数 → 夹到 1；上限恒 ≤50（0 不能用 `||` 吞成默认值）
      // std: STD-032 | OWASP ASVS 4.0.3 V5 | 禁止 `Number(x) || 默认` 吞掉显式 0：先判空值再判有限数
      const rawComments = input && input.comments;
      const nComments = Number(rawComments);
      const limit = rawComments === undefined || rawComments === null || rawComments === ''
        ? COMMENT_LIMIT_DEFAULT
        : Math.min(50, Math.max(1, Number.isFinite(nComments) ? Math.floor(nComments) : COMMENT_LIMIT_DEFAULT));
      const rawInput = String((input && input.url) || '').trim();

      let target;
      if (rawInput) {
        target = await resolveDouyinUrl(rawInput);
      } else {
        const tabId = await currentTabId();
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const id = tab && tab.url ? DOUYIN.awemeId(tab.url) : null;
        if (!id) throw new Error(DOUYIN.errorText('no-tab'));
        target = { awemeId: id, url: tab.url };
      }

      const debug = { containers: [], selectors: [], rounds: 0, stopReason: '', world: 'MAIN', commentLimit: limit };
      let active = await pickDouyinTab(target.awemeId);
      try {
        // 1) 作品数据（transient: "Frame removed" 时重取一次标签页，对齐 captureCaptions）
        let infoRes;
        try {
          infoRes = await callDouyinTab(PAGE.douyinInfo, [target.awemeId], active.tabId);
        } catch (err) {
          const msg = String((err && err.message) || err);
          if (!isTransientInjection(msg)) throw new Error(mapDouyinError(msg));
          if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
          // 重取页 + 重试注入，两处失败都映射成可归因中文（F9：不许把英文技术异常抛给用户）
          try {
            active = await pickDouyinTab(target.awemeId);
            infoRes = await callDouyinTab(PAGE.douyinInfo, [target.awemeId], active.tabId);
          } catch (err2) {
            throw new Error(mapDouyinError(String((err2 && err2.message) || err2)));
          }
        }
        const dbg = infoRes && infoRes.debug;
        if (dbg) {
          debug.containers = dbg.containers || [];
          debug.selectors = dbg.selectors || [];
          // 页面层 desc_source（dom-title 富提取）→ 宿主 debug，供 mode:"debug" 区分「SSR 还是可见 DOM 兜底」
          // std: STD-013 | 项目既有约定（分层）| 宿主只做编排与 debug 透传，不改身份判定
          if (dbg.descSource) debug.descSource = dbg.descSource;
          // AC2.3：页面层丢弃计数必须透传到宿主 debug，否则 mode:"debug" 看不到「丢了几张图」（不静默吞掉）
          // std: STD-005 | OWASP ASVS 4.0.3 V5 | 被白名单拒绝的输入要可观测：计数 >=0 且如实透出
          if (Number.isFinite(Number(dbg.imageDropped))) debug.imageDropped = Number(dbg.imageDropped);
          if (Number.isFinite(Number(dbg.coverDropped))) debug.coverDropped = Number(dbg.coverDropped);
          // AC2：页面层统计解析结果（{digg,comment,collect,share} 布尔）原样透传，供 mode:"debug" 回答
          // 「为什么统计是未取到」。只透传不二次判定，缺省不写以保持旧 debug 形状。
          // std: STD-013 | 项目既有约定（分层）| 宿主只做编排与 debug 透传，不改取数逻辑
          if (dbg.statsFound && typeof dbg.statsFound === 'object') debug.statsFound = dbg.statsFound;
        }
        const readInfo = (r) => {
          // std: STD-001 | Chrome MV3 scripting.executeScript | 注入结果只当数据；身份不得由请求参数自证
          // DOM 兜底的 raw.aweme_id 恒为 ''，身份走 infoRes.pageIdentity（canonical/og:url/pathname）——
          // 不再把这个请求 id 抄进 info.awemeId（那就是事故的第二个根因）
          return DOUYIN.normalizeInfo(r && r.raw ? r.raw : r);
        };
        let info = readInfo(infoRes);

        // 读到的作品必须就是请求的那个：页面自证身份优先，页面数据 id 次之
        // std: STD-004 | RFC 2119/8174 | 取不到可验证身份 → 不交付；身份不一致 → 换新页重读一次仍不一致则报错
        let verdict = judgeDouyinIdentity(infoRes, info, target);
        debug.identity = verdict.ok ? verdict.source : (verdict.source || '');
        if (!verdict.ok) {
          debug.mismatch = `${target.awemeId} ≠ ${verdict.id || '(无身份)'}（${verdict.source || 'unknown'}）`;
          // 无任何身份来源：重试也拿不到，直接拒绝（报错必须在 saveNote 之前）
          if (verdict.kind === 'unverified') throw new Error(DOUYIN.errorText('unverified'));
          if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
          active = await openDouyinTab(target.awemeId);
          try {
            infoRes = await callDouyinTab(PAGE.douyinInfo, [target.awemeId], active.tabId);
          } catch (err) {
            throw new Error(mapDouyinError(String((err && err.message) || err)));
          }
          info = readInfo(infoRes);
          verdict = judgeDouyinIdentity(infoRes, info, target);
          if (!verdict.ok) {
            throw new Error(DOUYIN.errorText(verdict.kind === 'unverified' ? 'unverified' : 'mismatch',
              `${target.awemeId} ≠ ${verdict.id || '(无身份)'}（${verdict.source || 'unknown'}）`));
          }
          debug.identity = verdict.source;
        }
        // 校验通过后才允许把请求 id 归一进 info.awemeId（给 frontmatter / 文件名用），不是自证
        if (!info.awemeId) info.awemeId = target.awemeId;

        // 2) 评论：最多 30 趟 / 12 秒 / comments 条（默认 30，上限 50），每趟 350ms
        const collected = [];
        const seenKeys = new Set();
        const t0 = Date.now();
        let atBottom = false;
        let reason = '';
        let lastCtx = null; // 最后一趟页面的评论区上下文（登录 / 弹层 / 有没有评论区）
        while (debug.rounds < COMMENT_ROUNDS && Date.now() - t0 < COMMENT_BUDGET_MS && collected.length < limit && !atBottom) {
          debug.rounds++;
          let got = null;
          try {
            got = await callTab(PAGE.douyinComments, [limit - collected.length], active.tabId);
          } catch (err) {
            reason = '评论区读取失败：' + String((err && err.message) || err).slice(0, 120);
            break;
          }
          if (!got || got.ok === false) {
            reason = '评论区没有可读内容';
            break;
          }
          lastCtx = got;
          const batch = DOUYIN.normalizeComments(got.comments);
          let added = 0;
          for (const c of batch) {
            const key = c.author + '\u0000' + c.text;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            collected.push(c);
            added++;
            if (collected.length >= limit) break;
          }
          atBottom = !!got.atBottom;
          if (!added && atBottom) break;
          if (added || !atBottom) await sleep(350);
        }
        debug.stopReason = collected.length >= limit ? '达到条数上限'
          : atBottom ? '已到底'
          : debug.rounds >= COMMENT_ROUNDS ? '轮次上限' : '时间上限';
        if (!collected.length) {
          // 0 条要分清原因：弹层页没有渲染评论区 ≠ 这个作品没有评论区（AC3c）
          const ctx = lastCtx || {};
          reason = reason || (ctx.login ? '未登录'
            : (ctx.modal || ctx.hasArea === false)
              ? (ctx.modal ? '评论区未加载（弹层里没有渲染评论区）' : '评论区未加载')
            : atBottom ? '已到底'
            : '有限次滚动内没有读到评论（可能还没加载）');
        }

        return {
          awemeId: target.awemeId,
          url: target.url || `https://www.douyin.com/video/${target.awemeId}`,
          info,
          comments: collected,
          commentsReason: reason,
          debug: mode === 'debug' ? debug : null,
        };
      } finally {
        if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
      }
    }

    /* ── 抖音逐字稿：后端客户端（POST / 轮询 / 超时 / 取消 / 错误映射）──────────────
     * 为什么在宿主层：HTTP、轮询预算、标签页生命周期都是编排；白名单/分段/文案在纯函数层。
     * 不变量：未配置不发请求；只有一次 POST（不重试）；轮询有界；abort 后不再发请求；
     *   token 只出现在 authorization 头，绝不进 URL / 返回值 / 日志 / debug / 笔记。
     * std: STD-046 | 项目分层约定 | HTTP/轮询/编排归宿主层，不反向依赖 UI
     * std: STD-006 | OWASP Top 10 2021 A02 | 凭据只走请求头；错误文案不回显服务端原文 HTML
     * std: STD-007 | PIPL 2021 最小必要 | 只发播放直链 + lang，credentials:'omit'；默认 auto 但前提是用户主动填 token（未配 = 零外发）
     * std: STD-005 | OWASP ASVS 4.0.3 V9 | 只允许 https / loopback http（保存与调用双校验）
     */
    const DOUYIN_DEFAULT_BASE = 'https://douyin-helper.xiaozhai.dev';
    const TRANSCRIPT_HTTP_MS = 20000; // 单次请求超时：防黑洞连接
    const TRANSCRIPT_POLL_MS = 2000;  // 轮询间隔（brief 证据：后端 ~30s 完成，2s 粒度足够）

    /** 后端配置：trim 后 base 为空则用线上默认地址；token 只 trim，不做任何拼接 */
    function douyinBackend() {
      let got = null;
      try { got = getDouyinBackend() || {}; } catch (_) { got = {}; }
      const base = String(got.base == null ? '' : got.base).trim() || DOUYIN_DEFAULT_BASE;
      const token = String(got.token == null ? '' : got.token).trim();
      return { base: base, token: token };
    }

    /** 「已配置」判据：只认 token 非空（base 有线上默认值，空 base 不算未配置）
     *  base 非法不在这里拦：那要走「后端地址不合法」失败分支（spec §3 补充定义）
     *  std: STD-005 | OWASP ASVS 4.0.3 V5 | 未配置判定与地址校验分离，未配置时零外发
     */
    function backendConfigured() {
      return !!douyinBackend().token;
    }

    /**
     * 逐字稿三态编排（douyin_note / douyin_info 共用）：返回 null（强制关/未请求）或 tr 对象。
     * - auto + 未配置 → 零请求，tr.unconfigured=true（正文写 NOTICE，笔记照常产出）
     * - 其它需要请求 → requireBackend → 取播放直链 → 提交轮询；失败只记 reason，绝不 throw
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 未配置分支不发任何请求：不 requireBackend、不取直链
     * std: STD-046 | 项目既有约定（HANDOFF §4）| 编排只在宿主层；判定与中文文案都在纯函数层
     */
    async function resolveTranscript(input, got, ctx) {
      const decided = DOUYIN.transcriptMode(input && input.transcript, backendConfigured());
      // 未配置（auto + 无 token）优先：必须产出一个「提醒」对象，但零请求
      if (decided.unconfigured) {
        return { requested: true, ok: false, unconfigured: true, language: '', segments: [], reason: '' };
      }
      if (!decided.requested) return null;
      try {
        // 先校验配置：未配置时不要为了取直链去开/切页面（笔记已产出，逐字稿直接记原因）
        requireBackend();
        const cap = await capturePlayAddr({ awemeId: got && got.awemeId, url: got && got.url });
        const res = await transcribePlayAddr(cap.playAddr, {
          maxWaitSec: (input || {}).transcriptMaxWaitSec,
          signal: ctx && ctx.signal,
        });
        // source：播放地址来源（ssr-* / dom / detail-api），批量摘要用它区分「怎么取到的」
        return {
          requested: true,
          ok: true,
          language: res.language,
          segments: res.segments,
          reason: '',
          source: String(cap.source || ''),
          // AC5：水印段不计入有效逐字稿（摘要/完成度同口径）；直链路径无时长来源 → 不写 durationSec
          watermarkOnly: res.watermarkOnly === true,
        };
      } catch (err) {
        // 录音兜底只认显式 record:true（笔记/批量的 input 没有该字段 → 天然不录音）
        // std: STD-005 | OWASP ASVS 4.0.3 V5 | 默认零录音：未传 record 一律不碰页面播放
        if ((input || {}).record === true && !(ctx && ctx.signal && ctx.signal.aborted)) {
          try {
            const target = await douyinRecordTarget(input, { awemeId: got && got.awemeId, url: got && got.url });
            if (target) {
              return await withForegroundRecord(async () => {
                const active = await pickDouyinTab(target.awemeId, { ensurePlayable: true });
                try {
                  const rec = await douyinTranscribeViaRecord(active.tabId, {
                    maxSeconds: (input || {}).maxSeconds,
                    maxWaitSec: (input || {}).transcriptMaxWaitSec,
                    signal: ctx && ctx.signal,
                  });
                  // 覆盖率只在录音路径有分母（直链路径没有时长来源 → coverage 不含 durationSec）
                  const recCov = DOUYIN.transcriptCoverage(rec.segments, rec.durationSec);
                  return {
                    requested: true,
                    ok: true,
                    language: rec.language,
                    segments: rec.segments,
                    reason: '',
                    source: 'record(' + Math.max(1, Number(rec.seconds) || 0) + 's)',
                    recording: { seconds: rec.seconds, mime: rec.mime, bytes: rec.bytes },
                    // AC5/AC6：水印判定 + 录音时长（覆盖率分母）；只追加字段
                    watermarkOnly: rec.watermarkOnly === true,
                    durationSec: Number(rec.durationSec) > 0 ? Number(rec.durationSec) : undefined,
                    // 缺尾：录满 4 分钟只回 1.5 分钟时要能判出来（完成度行不许说「完整」）
                    // std: STD-004 | RFC 2119/8174 | 缺尾 MUST 可归因，MUST NOT 冒充整段
                    coverage: recCov || undefined,
                    incomplete: DOUYIN.coverageIncomplete(recCov),
                  };
                } finally {
                  if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
                }
              });
            }
          } catch (e2) {
            return {
              requested: true,
              ok: false,
              language: '',
              segments: [],
              reason: safeText(withRecordFailure(err, e2), 200),
              source: '',
            };
          }
        }
        return {
          requested: true,
          ok: false,
          language: '',
          segments: [],
          reason: safeText((err && err.message) || err, 200) || '未取到逐字稿',
        };
      }
    }

    /** 调用前校验：token 空 / base 非法都直接报中文原因，**一次请求都不发**（I1） */
    function requireBackend() {
      const cfg = douyinBackend();
      if (!cfg.token) throw new Error(DOUYIN.errorText('backend-unconfigured'));
      const base = DOUYIN.normalizeBase(cfg.base);
      if (!base || !DOUYIN.isAllowedBackend(cfg.base)) throw new Error(DOUYIN.errorText('backend-url'));
      return { base: base, token: cfg.token };
    }

    /** maxWaitSec 夹取：缺省 / 非数字 → 180；其余夹 [30, 600]（显式 0 会被夹成 30，是既定行为） */
    function clampWaitSec(v) {
      const raw = v === undefined || v === null || v === '' ? NaN : Number(v);
      const n = Number.isFinite(raw) ? Math.floor(raw) : 180;
      return Math.min(600, Math.max(30, n));
    }

    /**
     * 上传路径的轮询预算：下限 180s（用户值更小也不缩，取流慢不该压缩转写等待），
     * 上限仍由 clampWaitSec 夹到 600s。起点是上传受理成功后（见 ytTranscribeViaUpload）。
     */
    function uploadPollBudget(v) {
      return Math.max(180, clampWaitSec(v));
    }

    /** 后端来的文本（error / 段文本）一律不可信：String + 压空白 + 截断（I11） */
    function safeText(v, max) {
      return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200);
    }

    /** 状态码 → 中文错误（文案只在 lib/douyin.js#errorText 维护一份；这里不另写中文） */
    function mapTranscriptError(status, detail) {
      const s = Number(status) || 0;
      const d = safeText(detail, 200);
      if (s === 401 || s === 403) return new Error(DOUYIN.errorText('transcript-auth'));
      if (s === 429) return new Error(DOUYIN.errorText('transcript-rate'));
      if (s >= 500) return new Error(DOUYIN.errorText('transcript-server', 'HTTP ' + s + (d ? ' ' + d : '')));
      if (s === 0) return new Error(DOUYIN.errorText('transcript-network'));
      return new Error(DOUYIN.errorText('transcript-failed', 'HTTP ' + s + (d ? ' ' + d : '')));
    }

    /**
     * 单次 HTTP：20s 预算 + credentials:'omit' + 外部 signal 能中止。
     * 返回 { status, json, detail }：detail 是截断后的响应体（用于错误文案/排障，不含 token）。
     * std: STD-006 | OWASP Top 10 2021 A02 | 不带 cookie（credentials omit）；token 只在调用方放头里
     * std: STD-058 | RFC 6750（Bearer Token 用法）| 凭据只放 Authorization: Bearer 头，不进 URI query / 表单体 / 日志
     */
    async function fetchJson(url, init, ms) {
      const spec = init || {};
      const ext = spec.signal || null;
      if (ext && ext.aborted) throw new Error(DOUYIN.errorText('cancelled'));
      const budget = Math.max(1000, Math.floor(Number(ms) || TRANSCRIPT_HTTP_MS));
      const t0 = nowFn();
      let ac = null;
      if (typeof AbortController === 'function') {
        try { ac = new AbortController(); } catch (_) { ac = null; }
      }
      let onAbort = null;
      if (ac && ext && typeof ext.addEventListener === 'function') {
        onAbort = () => { try { ac.abort(); } catch (_) {} };
        try { ext.addEventListener('abort', onAbort, { once: true }); } catch (_) { onAbort = null; }
      }
      const reqInit = Object.assign({ credentials: 'omit' }, spec);
      delete reqInit.signal; // 外部 signal 已桥接到内部控制器，避免两套信号互相覆盖
      if (ac) reqInit.signal = ac.signal;
      let timedOut = false;
      let timer = null;
      let res = null;
      try {
        const req = fetch(String(url), reqInit);
        if (ac && typeof setTimeout === 'function') {
          const cutoff = new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              try { ac.abort(); } catch (_) {}
              reject(new Error('__timeout'));
            }, budget);
          });
          res = await Promise.race([req, cutoff]);
        } else {
          res = await req;
        }
      } catch (err) {
        if (timedOut) {
          dbgHttp(url, spec.method, 0, nowFn() - t0, '超时');
          throw new Error(DOUYIN.errorText('transcript-timeout'));
        }
        if (ext && ext.aborted) {
          dbgHttp(url, spec.method, 0, nowFn() - t0, '已取消');
          throw new Error(DOUYIN.errorText('cancelled'));
        }
        dbgHttp(url, spec.method, 0, nowFn() - t0, (err && err.message) || err);
        throw new Error(DOUYIN.errorText('transcript-network', safeText((err && err.message) || err, 120)));
      } finally {
        if (timer) clearTimeout(timer);
        if (ac && ext && onAbort && typeof ext.removeEventListener === 'function') {
          try { ext.removeEventListener('abort', onAbort); } catch (_) {}
        }
      }
      const status = Number(res && res.status) || 0;
      let body = '';
      try {
        body = typeof res.text === 'function' ? String(await res.text()) : '';
        if (!body && typeof res.json === 'function') body = JSON.stringify(await res.json());
      } catch (_) { body = ''; }
      let json = null;
      try { json = body ? JSON.parse(body) : null; } catch (_) { json = null; }
      dbgHttp(url, spec.method, status, nowFn() - t0, null);
      return { status: status, json: json, detail: body.slice(0, 400) };
    }

    /** 取音引擎：只认 auto / local / backend，其余（含不传）按 auto。 */
    function normalizeTranscriptEngine(v) {
      const s = String(v == null ? '' : v).trim().toLowerCase();
      return s === 'local' || s === 'backend' || s === 'auto' ? s : 'auto';
    }

    /** 后端能力探测（/healthz 的 browser 字段）。
     *  只缓存「可达且 browser=true」5 分钟；失败与 browser=false 不缓存（链路恢复后立刻可重试）。
     *  backendBrowserCapable 保留为布尔便捷入口；需要文案时用 backendCapability + backendCapabilityText。 */
    let browserCapCache = null;
    async function backendCapability(signal) {
      const cfg = douyinBackend();
      if (!cfg.token) {
        return { configured: false, ok: false, browser: false, reason: 'unconfigured' };
      }
      const cacheTtl = 5 * 60 * 1000;
      if (browserCapCache && browserCapCache.base === cfg.base
        && browserCapCache.browser === true
        && nowFn() - browserCapCache.at < cacheTtl) {
        return { configured: true, ok: true, browser: true, reason: 'ok' };
      }
      try {
        const got = await fetchJson(cfg.base + '/healthz', { signal: signal }, 6000);
        if (!got || got.status !== 200) {
          browserCapCache = null;
          return {
            configured: true,
            ok: false,
            browser: false,
            reason: 'http',
            status: got ? got.status : 0,
            error: safeText(got && got.detail, 120),
          };
        }
        const browser = !!(got.json && got.json.browser === true);
        if (browser) {
          browserCapCache = { base: cfg.base, browser: true, at: nowFn() };
          return { configured: true, ok: true, browser: true, reason: 'ok' };
        }
        browserCapCache = null;
        return { configured: true, ok: true, browser: false, reason: 'no-browser' };
      } catch (e) {
        browserCapCache = null;
        const msg = String((e && e.message) || e);
        const reason = msg.indexOf('超时') >= 0 ? 'timeout'
          : (msg.indexOf('已取消') >= 0 ? 'aborted' : 'unreachable');
        return {
          configured: true,
          ok: false,
          browser: false,
          reason: reason,
          error: safeText(msg, 120),
        };
      }
    }
    async function backendBrowserCapable(signal) {
      const cap = await backendCapability(signal);
      return !!(cap && cap.ok && cap.browser);
    }
    function backendCapabilityText(cap) {
      const c = cap || {};
      if (c.reason === 'unconfigured') return '未配置抖音助手后端 token';
      if (c.reason === 'timeout') return '后端健康检查超时';
      if (c.reason === 'http') return '后端健康检查失败（HTTP ' + (c.status || '?') + '）';
      if (c.reason === 'no-browser') return '后端不支持页面取音（健康检查没有 browser=true：后端未升级或未启用浏览器）';
      if (c.reason === 'aborted') return '已取消';
      return '后端连不上' + (c.error ? '（' + safeText(c.error, 80) + '）' : '');
    }

    /** 提交一个 /v1/transcribe 任务并轮询到 done。body 只放媒体源字段；lang 固定 zh。
     *  std: STD-057 | RFC 9110 | 202 是已受理，必须轮询；401 不重试、429 不自动退避、5xx 不吞掉
     *  std: STD-063 | 项目既有约定（轮询上限与取消 / 单写者）| 次数 ≤ ceil(maxWaitSec/2)+1；abort 后不再发请求 */
    async function transcribeJobBody(body, spec) {
      const s = spec || {};
      const maxWaitSec = clampWaitSec(s.maxWaitSec);
      const signal = s.signal || null;
      const checkAbort = () => {
        if (signal && signal.aborted) throw new Error(DOUYIN.errorText('cancelled'));
      };
      const cfg = requireBackend();
      checkAbort();
      const started = nowFn();

      // 1) 提交（只有一次 POST；带 request_id 时后端按 token + request_id 幂等复用）
      const postBody = Object.assign({}, body, { lang: 'zh' });
      if (s.requestId) postBody.request_id = String(s.requestId).slice(0, 128);
      if (s.label) postBody.label = String(s.label).slice(0, 200);
      const post = await fetchJson(cfg.base + '/v1/transcribe', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
        body: JSON.stringify(postBody),
        signal: signal,
      }, TRANSCRIPT_HTTP_MS);
      if (post.status !== 202) throw mapTranscriptError(post.status, post.detail);
      const jobId = post.json && (post.json.jobId || post.json.job_id);
      if (!jobId) throw new Error(DOUYIN.errorText('transcript-server', '受理响应里没有 jobId'));
      const jobUrl = cfg.base + '/v1/jobs/' + encodeURIComponent(String(jobId));

      // 后台模式：拿到 jobId 就返回，不轮询；Chrome 关闭后后端继续跑。
      if (s.background === true) {
        return {
          jobId: String(jobId),
          status: String((post.json && post.json.status) || ''),
          deduplicated: !!(post.json && post.json.deduplicated),
          background: true,
        };
      }

      // 2) 轮询：先查中止与总预算，再等 2s 取一次；上限硬性有界
      const maxPolls = Math.ceil((maxWaitSec * 1000) / TRANSCRIPT_POLL_MS) + 1;
      let polls = 0;
      while (polls < maxPolls) {
        checkAbort();
        if (nowFn() - started > maxWaitSec * 1000) break;
        await sleepFn(TRANSCRIPT_POLL_MS);
        checkAbort();
        polls++;
        const got = await fetchJson(jobUrl, {
          headers: { authorization: 'Bearer ' + cfg.token },
          signal: signal,
        }, TRANSCRIPT_HTTP_MS);
        if (got.status !== 200) throw mapTranscriptError(got.status, got.detail);
        const job = got.json || {};
        const st = String(job.status || '').toLowerCase();
        if (st === 'failed' || st === 'error') {
          throw new Error(DOUYIN.errorText('transcript-failed', safeText(job.error, 200)));
        }
        if (st === 'done' || st === 'completed' || st === 'success') {
          const segments = DOUYIN.normalizeSegments(job.segments);
          // 0 段是「后端说没有可转写内容」，不是「视频没有语音」：由 errorText 固定文案交代
          if (!segments.length) throw new Error(DOUYIN.errorText('transcript-empty'));
          return {
            jobId: String(jobId),
            language: safeText(job.language, 40),
            segments: segments,
            elapsedMs: Math.max(0, nowFn() - started),
            polls: polls,
            // 水印判定（AC5）：只追加字段，不改既有语义；调用方据此把「段数」记 0
            // std: STD-009 | SemVer 2.0.0 | 只追加返回字段，不改既有键
            watermarkOnly: DOUYIN.watermarkOnly(segments),
          };
        }
        // queued / running / 未识别状态 → 继续等（still 有界）
      }
      throw new Error(DOUYIN.errorText('transcript-timeout'));
    }

    /**
     * 播放直链 → 后端转写。
     * std: STD-057 | RFC 9110（HTTP 语义 / 状态码）| 202 是「已受理」不是完成，必须轮询
     */
    async function transcribePlayAddr(playAddr, spec) {
      if (!DOUYIN.isAllowedPlayAddr(playAddr)) {
        throw new Error(DOUYIN.errorText('no-play-addr', '播放地址不在白名单内'));
      }
      return transcribeJobBody({ play_addr: String(playAddr) }, spec);
    }

    /** 抖音作品页 → 后端 Playwright 取音 → 转写（不经过本机标签页）。
     *  后端必须支持 page_url 且 healthz.browser=true；失败由调用方决定回退本地录音还是报错。 */
    async function transcribeDouyinPage(pageUrl, spec) {
      return transcribeJobBody({ page_url: String(pageUrl) }, spec);
    }

    /* ── 抖音画面 OCR：后端客户端（POST /v1/ocr → 轮询 /v1/jobs/{id}）──────────────
     * 与逐字稿同构：一次 POST、有界轮询、abort 后不再发请求、token 只走 authorization 头。
     * 差异：轮询预算固定 180s（未决口径：不接受 maxWaitSec）；返回画面文字分段 + 截图绝对地址。
     * std: STD-057 | RFC 9110（HTTP 语义 / 状态码）| 202/200 是「已受理」，必须轮询；401 不重试、429 不自动退避
     * std: STD-063 | 项目既有约定（轮询上限与取消）| 次数 ≤ ceil(180/2)+1；abort 后不再发请求
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 截图只接受后端 /assets/ 路径（纯函数层白名单），外域整条丢弃并计数
     */
    const OCR_WAIT_SEC = 180;

    /** 数值夹取：undefined/null/''/NaN → 默认；其余夹闭区间（不取整，intervalSec 是小数） */
    function clampNum(v, min, max, def) {
      if (v === undefined || v === null || v === '') return def;
      const n = Number(v);
      if (!Number.isFinite(n)) return def;
      return Math.min(max, Math.max(min, n));
    }

    /** OCR 状态码 → 中文错误（文案只在 lib/douyin.js#errorText 维护一份；这里不另写中文）
     *  404/405/501 = 后端未部署 OCR；5xx = 服务端出错；0 = 连不上（复用 transcript-network）
     */
    function mapOcrError(status, detail) {
      const s = Number(status) || 0;
      const d = safeText(detail, 200);
      if (s === 404 || s === 405 || s === 501) return new Error(DOUYIN.errorText('ocr-unavailable'));
      if (s === 401 || s === 403) return new Error(DOUYIN.errorText('ocr-auth'));
      if (s === 429) return new Error(DOUYIN.errorText('ocr-rate'));
      if (s >= 500) return new Error(DOUYIN.errorText('ocr-server', 'HTTP ' + s + (d ? ' ' + d : '')));
      if (s === 0) return new Error(DOUYIN.errorText('transcript-network'));
      return new Error(DOUYIN.errorText('ocr-failed', 'HTTP ' + s + (d ? ' ' + d : '')));
    }

    /** fetchJson 内部硬编码的是**转写**超时文案：OCR 里必须改写成 ocr-timeout（否则用户会看到「转写超时」） */
    function fmtOcrWrap(e) {
      const msg = String((e && e.message) || e);
      if (msg === DOUYIN.errorText('transcript-timeout') || msg.indexOf('转写超时') >= 0) {
        return new Error(DOUYIN.errorText('ocr-timeout'));
      }
      return e;
    }

    /**
     * 播放直链 → 后端抽帧 OCR → 有界轮询。
     * 返回 { jobId, language, segments, screenshots:[{t,url}], droppedScreenshots, elapsedMs, polls }
     * 不传 min_confidence（用后端默认阈值）；截图转绝对地址 = normalizeBase(base) + '/assets/…'。
     * std: STD-004 | RFC 2119/8174 | 0 段且 0 截图 = 失败（ocr-empty），不写「视频没有内容」
     */
    async function ocrPlayAddr(playAddr, spec) {
      const s = spec || {};
      const maxFrames = clampInt(s.maxFrames, 1, 80, DOUYIN.OCR_DEFAULT_MAX_FRAMES);
      const intervalSec = clampNum(s.intervalSec, 0.5, 5, DOUYIN.OCR_DEFAULT_INTERVAL_SEC);
      const signal = s.signal || null;
      const checkAbort = () => {
        if (signal && signal.aborted) throw new Error(DOUYIN.errorText('cancelled'));
      };
      if (!DOUYIN.isAllowedPlayAddr(playAddr)) {
        throw new Error(DOUYIN.errorText('no-play-addr', '播放地址不在白名单内'));
      }
      const cfg = requireBackend();
      checkAbort();
      const started = nowFn();

      // 1) 提交（只有一次 POST；重试会重复产生后端 job）
      let post;
      try {
        post = await fetchJson(cfg.base + '/v1/ocr', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
          body: JSON.stringify({ play_addr: String(playAddr), max_frames: maxFrames, interval_sec: intervalSec }),
          signal: signal,
        }, TRANSCRIPT_HTTP_MS);
      } catch (e) {
        throw fmtOcrWrap(e);
      }
      if (post.status !== 202 && post.status !== 200) throw mapOcrError(post.status, post.detail);
      const jobId = post.json && (post.json.jobId || post.json.job_id);
      if (!jobId) throw new Error(DOUYIN.errorText('ocr-server', '受理响应里没有 jobId'));
      const jobUrl = cfg.base + '/v1/jobs/' + encodeURIComponent(String(jobId));

      // 2) 轮询：先查中止与总预算，再等 2s 取一次；上限硬性有界（与转写同形状）
      const maxPolls = Math.ceil((OCR_WAIT_SEC * 1000) / TRANSCRIPT_POLL_MS) + 1;
      let polls = 0;
      while (polls < maxPolls) {
        checkAbort();
        if (nowFn() - started > OCR_WAIT_SEC * 1000) break;
        await sleepFn(TRANSCRIPT_POLL_MS);
        checkAbort();
        polls++;
        let got;
        try {
          got = await fetchJson(jobUrl, {
            headers: { authorization: 'Bearer ' + cfg.token },
            signal: signal,
          }, TRANSCRIPT_HTTP_MS);
        } catch (e) {
          throw fmtOcrWrap(e);
        }
        if (got.status !== 200) throw mapOcrError(got.status, got.detail);
        const job = got.json || {};
        const st = String(job.status || '').toLowerCase();
        if (st === 'failed' || st === 'error') {
          throw new Error(DOUYIN.errorText('ocr-failed', safeText(job.error, 200)));
        }
        if (st === 'done' || st === 'completed' || st === 'success') {
          const segments = DOUYIN.normalizeSegments(job.ocr_segments || job.segments);
          const shots = DOUYIN.normalizeScreenshots(job.screenshots, cfg.base);
          // 0 段 + 0 截图 = 后端说没识别到任何画面文字：由 errorText 固定文案交代（≠ 视频没有内容）
          if (!segments.length && !shots.screenshots.length) throw new Error(DOUYIN.errorText('ocr-empty'));
          return {
            jobId: String(jobId),
            language: safeText(job.language, 40),
            segments: segments,
            screenshots: shots.screenshots,
            droppedScreenshots: shots.dropped,
            elapsedMs: Math.max(0, nowFn() - started),
            polls: polls,
          };
        }
        // queued / running / 未识别状态 → 继续等（仍有界）
      }
      throw new Error(DOUYIN.errorText('ocr-timeout'));
    }

    /**
     * douyin_note 的画面 OCR 编排（AC1）：三态与逐字稿同构，任何失败只记原因、绝不 throw。
     * - auto + 图文作品 → null（无视频帧，不适用；D3；**判在未配置之前**，无论是否配置 token 都不写两节）
     * - false / !requested → null（不渲染两节）
     * - auto + 未配置且非图文 → 零请求（不 requireBackend、不取直链），返回提醒对象 unconfigured:true
     * 返回 null（未请求）或 { requested:true, ok, unconfigured, base, language, segments, screenshots, droppedScreenshots, elapsedMs, reason }
     * std: STD-005 | OWASP ASVS 4.0.3 V5 | 严格三态判定走 DOUYIN.ocrMode，不做 truthy 兜底
     * std: STD-007 | PIPL 2021 最小必要 | 未配置零外发；图文 auto 不把无意义直链发给后端
     * std: STD-004 | RFC 2119/8174 | 未配置 ≠ 失败 ≠ 不适用：失败对象显式 unconfigured:false；图文 auto 不写进正文（I5）
     */
    async function resolveOcr(input, got, ctx) {
      const decided = DOUYIN.ocrMode(input && input.ocr, backendConfigured());
      const base = DOUYIN.normalizeBase(douyinBackend().base);
      // D3：auto 对图文作品不适用（capturePlayAddr 只对视频有效，请求必然失败 → 会把「不适用」伪装成「失败」）
      // 必须排在「未配置提醒」之前：图文 + auto 无论是否配置 token 都返回 null（不写两节、不写提醒，I5）
      // 显式 ocr:true 不跳过（用户明确要求，失败要如实写）
      // std: STD-004 | RFC 2119/8174 | 「不适用」≠「未配置」：图文 auto MUST NOT 写进正文
      if (decided.mode === 'auto' && got && got.info && got.info.type === 'image') return null;
      // 未配置（auto + 无 token）：必须产出一个「提醒」对象，但零请求
      if (decided.unconfigured) {
        return {
          requested: true, ok: false, unconfigured: true, base: base, language: '',
          segments: [], screenshots: [], droppedScreenshots: 0, elapsedMs: 0, reason: '',
        };
      }
      if (!decided.requested) return null;
      try {
        requireBackend(); // 先校验配置：未配置时不要为了取直链去开/切页面
        const cap = await capturePlayAddr({ awemeId: got && got.awemeId, url: got && got.url });
        const res = await ocrPlayAddr(cap.playAddr, {
          maxFrames: input.ocrMaxFrames,
          signal: ctx && ctx.signal,
        });
        return {
          requested: true,
          ok: true,
          unconfigured: false,
          base: DOUYIN.normalizeBase(douyinBackend().base),
          language: res.language,
          segments: res.segments,
          screenshots: res.screenshots,
          droppedScreenshots: res.droppedScreenshots,
          elapsedMs: res.elapsedMs,
          reason: '',
        };
      } catch (err) {
        return {
          requested: true,
          ok: false,
          unconfigured: false,
          base: DOUYIN.normalizeBase(douyinBackend().base),
          language: '',
          segments: [],
          screenshots: [],
          droppedScreenshots: 0,
          elapsedMs: 0,
          reason: safeText((err && err.message) || err, 200) || '未取到画面文字',
        };
      }
    }

    /**
     * 单条作品的取数 → 逐字稿 → OCR → 笔记组装（douyin_note / douyin_batch 共用）。
     * 顺序与拆分前的 douyin_note 完全一致（buildNote 参数未变 → 输出逐字节不变）。
     * embed 只在显式 embedImages 时取（批量不传，零额外请求）。
     * std: STD-004 | RFC 2119/8174 | 逐字稿/画面文字是「附加项」：失败只记原因，绝不中断笔记
     * std: STD-009 | SemVer 2.0.0 | 抽函数不改既有输出；调用方仍原样拼摘要
     */
    async function captureDouyinNote(input, ctx) {
      const got = await captureDouyin(input);
      // 逐字稿是「附加项」：任何失败都只记录原因，绝不中断笔记（I4）
      const tr = await resolveTranscript(input, got, ctx);
      // 画面 OCR（AC1）：三态 auto/on/off，判定在 resolveOcr（DOUYIN.ocrMode）；失败同样只记原因，笔记照常落盘
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 严格三态，不做 truthy 兜底（"false" 不得当开）
      const ocr = await resolveOcr(input, got, ctx);
      // 图片内嵌（AC3/AC4）：只有显式 true 才取图；默认关 = 零额外请求
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 严格 === true，不做 truthy 兜底（"false" 不得当开）
      const embed = input && input.embedImages === true ? await embedNoteImages(got.info) : null;
      // fetched 由 buildNote 默认按东八区取当天（不传 UTC 日期，否则 CST 00:00–08:00 会写成前一天，F-V4）
      const md = DOUYIN.buildNote(got.info, got.comments, {
        url: got.url,
        source: 'douyin-page',
        commentSource: got.comments.length ? 'dom' : got.commentsReason,
        transcript: tr || undefined,
        // 完成度写进文件：显式喂逐字稿段数（0 = 本机没取到），frontmatter 的 transcript_segments 以它为准
        transcriptSegments: transcriptCount(tr),
        // 画面 OCR：缺省 undefined → 旧渲染路径，输出逐字节不变（AC3）
        ocr: ocr || undefined,
        // embed 缺省为 undefined：buildNote 走旧渲染路径，输出逐字节不变（I3）
        embed: embed ? { data: embed.data, skip: embed.skip, fail: embed.fail } : undefined,
      });
      // AC4：文件名与 frontmatter 标题同源（都走去话题短标题），避免同一份笔记标题与文件名不一致。
      // 空文案的回落必须与 buildNote 完全一致（`抖音 <id>`），否则会出现「标题=抖音 123，文件名=douyin - 123」（verify F8）。
      // verify F7：标题计算**复用** buildNote 的 noteTitle（含 sanitizeBody/stripToggle），
      // 否则文案含独立 `---` 行时 frontmatter 写 `—`、文件名留 `---`，同源承诺不成立。
      // std: STD-093 | Chrome storage / 文件下载契约（saveNote）Chrome MV3 downloads | 文件名仍由 slugify 生成，只改喂给它的标题
      const noteId = got.info.awemeId || got.awemeId;
      const shortTitle = DOUYIN.noteTitle(got.info)
        || (noteId ? `抖音 ${noteId}` : '抖音作品');
      const name = DOUYIN.fileName(shortTitle, noteId);
      return { got, tr, ocr, md, name, shortTitle, noteId, embed };
    }

    /** 工具返回值纯文本（AC2）：目标行 + 「语言 / 段数 / 截图 / 耗时」+ 分段行 + 截图列表（最多 20 张）
     *  std: STD-006 | OWASP Top 10 2021 A02 | 输出只含 status/计数/截图 URL，绝不含 token
     */
    function formatOcr(res, cap) {
      const lang = String(res.language || '').trim() || '未标注';
      const secs = (Math.max(0, Number(res.elapsedMs) || 0) / 1000).toFixed(1);
      const shots = Array.isArray(res.screenshots) ? res.screenshots : [];
      const dropped = Math.max(0, Number(res.droppedScreenshots) || 0);
      const lines = [];
      lines.push(`抖音画面文字：${cap && cap.awemeId ? cap.awemeId : '(未知作品)'}` +
        (cap && cap.source ? `（播放地址来源：${cap.source}）` : ''));
      lines.push(
        `语言：${lang} · 段数：${res.segments.length} · 截图：${shots.length} 张（最多列 20 张） · 耗时：${secs}s` +
        (dropped ? ` · 非法截图已丢弃 ${dropped} 张` : ''),
      );
      lines.push('');
      for (const line of DOUYIN.transcriptLines(res.segments)) lines.push(line);
      if (shots.length) {
        lines.push('');
        lines.push('截图（后端公开只读地址，不下载）：');
        shots.slice(0, DOUYIN.OCR_NOTE_SCREENSHOTS).forEach((s, i) => {
          lines.push(`${i + 1}. [${DOUYIN.formatTimestamp(s.t)}] ${s.url}`);
        });
        if (shots.length > DOUYIN.OCR_NOTE_SCREENSHOTS) {
          lines.push(`（另有 ${shots.length - DOUYIN.OCR_NOTE_SCREENSHOTS} 张未列出）`);
        }
      }
      return lines.join('\n');
    }

    /** 失败时的 debug 摘要：只放容器名/键名/主机名（不含完整 URL、绝不含 token）
     *  std: STD-061 | 可观测性约定（错误可归因 / 无遥测）| 每个失败固定中文文案 + 状态码，不上报遥测，debug 只含容器/键/主机
     */
    function debugDigest(dbg) {
      if (!dbg || typeof dbg !== 'object') return '';
      const parts = [];
      if (Array.isArray(dbg.containers) && dbg.containers.length) parts.push('容器=' + dbg.containers.slice(0, 5).join('|'));
      if (Array.isArray(dbg.keys) && dbg.keys.length) parts.push('键=' + dbg.keys.slice(0, 5).join('|'));
      if (Array.isArray(dbg.candidates) && dbg.candidates.length) {
        parts.push('候选=' + dbg.candidates.slice(0, 3).map((c) => (c && c.host ? c.host : '?') + (c && c.ok ? '✓' : '✗')).join('|'));
      }
      if (Array.isArray(dbg.probed) && dbg.probed.length) parts.push('探测=' + dbg.probed.slice(0, 3).join('|'));
      return parts.join(' · ').slice(0, 200);
    }

    /**
     * 省略 url 时定位「当前页」：活动标签 → 已打开的抖音作品页。
     * 没有活动标签（无窗口 / 后台）时 tabs.get 会直接失败且无副作用，失败后再扫一遍抖音页。
     * std: STD-004 | RFC 2119/8174 | 只认页面自证；拿不到作品 id 就报「当前没有抖音标签页」，不猜
     */
    async function transcriptTab() {
      const cur = await currentTabId().catch(() => null);
      let tab = cur != null ? await chrome.tabs.get(cur).catch(() => null) : null;
      if (!tab) {
        try { tab = await chrome.tabs.get(null); } catch (_) { tab = null; }
      }
      if (!tab) {
        const list = await chrome.tabs
          .query({ url: ['https://www.douyin.com/*', 'https://www.iesdouyin.com/*'] })
          .catch(() => []);
        tab = (list && list[0]) || null;
      }
      return tab;
    }

    /**
     * 详情接口兜底（一次性、不重试）：注入 PAGE.douyinDetailPlayAddr（MAIN world，**同一个标签页**，不新开页）。
     * 2026-12-12 起作品页 SSR 已无 play_addr、`<video>.currentSrc` 是 MSE 的 `blob:`，
     * 唯一还在的出口是页面内同源 GET `/aweme/v1/web/aweme/detail/`（宿主 fetch 没有 douyin cookie，必 403）。
     * 失败不 throw：兜底失败要保留原来的「没拿到播放地址」文案，只把 reason + 状态码带进 debug 摘要。
     * std: STD-001 | Chrome MV3 scripting.executeScript | 复用既有标签页，注入函数自包含、不 throw
     * std: STD-004 | RFC 2119/8174 | 一次尝试，不做循环重试（重试会把风控打成雪崩）
     */
    async function detailPlayAddrOnce(tabId, awemeId) {
      try {
        return await callDouyinTab(
          PAGE.douyinDetailPlayAddr,
          [awemeId, (DOUYIN && DOUYIN.PLAY_HOST_SUFFIXES) || null],
          tabId
        );
      } catch (err) {
        // 注入失败只记函数名与首行原因（页面数据/URL 一律不进日志）
        dbg('page', 'warn', 'douyinDetailPlayAddr 失败：' + String((err && err.message) || err).split('\n')[0].slice(0, 80));
        return { ok: false, reason: 'detail-inject', debug: { status: 0 } };
      }
    }

    /** 兜底失败的摘要片段：`detail-empty(HTTP 200)` 这种形状（reason + 状态码，不含完整 URL） */
    function detailNoteOf(detail) {
      if (!detail || typeof detail !== 'object') return 'detail-inject';
      const reason = String(detail.reason || 'no-play-addr');
      const status = Number(detail.debug && detail.debug.status) || 0;
      return reason + (status ? '(HTTP ' + status + ')' : '');
    }

    /**
     * 取一个作品的播放直链：注入 PAGE.douyinPlayAddr（必须 world:'MAIN'，否则 SSR 分支是死代码）。
     * 失败后再注入一次 PAGE.douyinDetailPlayAddr（详情接口取 play_addr），仍失败才报错。
     * 只读：不点播放、不改 DOM；自建标签页 finally 关掉；不写 targetTabId。
     * std: STD-001 | Chrome MV3 scripting.executeScript | 页面 world 全局需 world:'MAIN'；注入函数不 throw
     * std: STD-046 | 项目分层约定 | 标签页生命周期归宿主层
     */
    async function capturePlayAddr(input) {
      const i = input || {};
      let target;
      let reuseTab = null;
      if (i.awemeId) {
        target = { awemeId: String(i.awemeId), url: String(i.url || '') };
      } else if (String(i.url || '').trim()) {
        target = await resolveDouyinUrl(i.url);
      } else {
        reuseTab = await transcriptTab();
        const id = reuseTab && reuseTab.url ? DOUYIN.awemeId(reuseTab.url) : null;
        if (!id) throw new Error(DOUYIN.errorText('no-tab'));
        target = { awemeId: id, url: String(reuseTab.url || '') };
      }

      let active = reuseTab && reuseTab.id != null
        ? { tabId: reuseTab.id, created: false }
        : await pickDouyinTab(target.awemeId);
      try {
        let got;
        try {
          got = await callDouyinTab(PAGE.douyinPlayAddr, [target.awemeId, (DOUYIN && DOUYIN.PLAY_HOST_SUFFIXES) || null], active.tabId);
        } catch (err) {
          const msg = String((err && err.message) || err);
          if (!isTransientInjection(msg)) throw new Error(mapDouyinError(msg));
          // 页面刚导航（"Frame removed"）：换一次页，仍失败就映射成可归因中文
          if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
          active = await pickDouyinTab(target.awemeId);
          try {
            got = await callDouyinTab(PAGE.douyinPlayAddr, [target.awemeId, (DOUYIN && DOUYIN.PLAY_HOST_SUFFIXES) || null], active.tabId);
          } catch (err2) {
            throw new Error(mapDouyinError(String((err2 && err2.message) || err2)));
          }
        }
        // 第二道身份校验：页面 SSR 命中时会回带 awemeId；对不上就拒绝，绝不把别的作品当本次结果（verify F1）
        // std: STD-004 | RFC 2119/8174 | 取不到可验证身份时不得交付：宁可不产出，也不交付另一个作品
        if (got && got.ok === true && got.awemeId && target.awemeId
          && String(got.awemeId) !== String(target.awemeId)) {
          throw new Error(DOUYIN.errorText('mismatch', `${target.awemeId} ≠ ${got.awemeId}`));
        }
        if (!got || got.ok !== true || !DOUYIN.isAllowedPlayAddr(got.playAddr)) {
          // 第二段：详情接口（SSR 无 play_addr / <video> 是 blob:MSE 时的唯一可用出口）。
          // 同一个标签页、同一个 MAIN world，只试一次；成功也必须过白名单 + 身份校验。
          const detail = await detailPlayAddrOnce(active.tabId, target.awemeId);
          if (detail && detail.ok === true && DOUYIN.isAllowedPlayAddr(detail.playAddr)
            && (!detail.awemeId || String(detail.awemeId) === String(target.awemeId))) {
            dbg('page', 'info', '播放地址来源：detail-api（' + String(detail.host || '') + '）');
            return {
              playAddr: String(detail.playAddr),
              source: String(detail.source || 'detail-api'),
              host: String(detail.host || ''),
              debug: detail.debug || null,
              awemeId: target.awemeId,
              url: target.url,
            };
          }
          const why = got && got.reason === 'blocked-domain' ? '探测到的地址不在白名单' : '';
          const digest = [debugDigest(got && got.debug), why, detailNoteOf(detail)].filter(Boolean).join(' · ');
          throw new Error(DOUYIN.errorText('no-play-addr', digest));
        }
        return {
          playAddr: String(got.playAddr),
          source: String(got.source || ''),
          host: String(got.host || ''),
          debug: got.debug || null,
          awemeId: target.awemeId,
          url: target.url,
        };
      } finally {
        if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
      }
    }

    /**
     * 单条抖音逐字稿。取音顺序（record:true 时）：
     *   后端页面取音（engine auto/backend）→ 本机直链 → 本机录音（auto 才回退）。
     * 明确 `record:true` 且后端可用时，**不先开本机标签页/不先注入直链**，避免前端卡顿。
     * `record:false`/未传保持旧行为（只试直链，不做任何取音兜底）。
     * std: STD-046 | 项目分层约定 | 单条逻辑只写一份，单条与多条共用
     */
    /** 幂等键：同一视频/模式默认复用后端任务；fresh:true 才生成新键。 */
    function jobFreshSuffix() {
      const rnd = String(Math.random()).replace(/[^0-9a-z]/gi, '').slice(2, 10);
      const t = Math.max(0, Math.floor(Number(nowFn()) || 0)).toString(36);
      return (t + rnd).replace(/[^0-9a-z]/gi, '').slice(0, 16) || 'x';
    }
    function douyinTranscriptRequestId(mode, awemeId, opts) {
      const id = String(awemeId || '').trim();
      const base = 'douyin:transcript:' + String(mode || 'page') + ':' + id + ':zh';
      const fresh = !!(opts && opts.fresh === true);
      return (fresh ? base + ':fresh:' + jobFreshSuffix() : base).slice(0, 128);
    }

    async function transcribeDouyinOne(i, ctx) {
      const maxWaitSec = clampWaitSec(i.maxWaitSec);
      const signal = (ctx && ctx.signal) || null;
      const engine = normalizeTranscriptEngine(i.engine);
      // 后端页面取音没有时长回报；长视频 ASR 可能超过普通直链的 180s 默认值。
      // 未显式传 maxWaitSec 时给 600s（上限仍由 clampWaitSec 夹住）；显式传则完全按调用方。
      const rawWait = i.maxWaitSec;
      const backendWaitSec = (rawWait === undefined || rawWait === null || rawWait === '') ? 600 : maxWaitSec;
      let target = null;
      let backendErr = null;

      // 后端优先：先只做网络/解析，不碰 chrome.tabs（前端零标签页）。
      if (i.record === true && engine !== 'local' && !(signal && signal.aborted)) {
        try {
          target = await douyinRecordTarget(i, null);
        } catch (e0) {
          backendErr = e0;
        }
        if (target) {
          const capability = await backendCapability(signal);
          if (capability.ok && capability.browser) {
            try {
              const res = await transcribeDouyinPage(
                'https://www.douyin.com/video/' + encodeURIComponent(target.awemeId),
                {
                  maxWaitSec: backendWaitSec,
                  signal: signal,
                  requestId: douyinTranscriptRequestId('page', target.awemeId, { fresh: i.fresh === true }),
                  label: safeText(i.label || target.awemeId, 200),
                }
              );
              return formatTranscript(res, { awemeId: target.awemeId, source: 'backend-page' });
            } catch (e3) {
              backendErr = e3;
              if (engine === 'backend') {
                throw new Error('后端页面取音失败：' + safeText(String((e3 && e3.message) || e3), 200));
              }
            }
          } else if (engine === 'backend') {
            throw new Error('后端页面取音失败：' + backendCapabilityText(capability));
          }
        } else if (engine === 'backend') {
          throw new Error('后端页面取音需要明确的作品链接或 id：拿不到目标作品，无法走后端');
        }
      }

      let cap = null;
      let firstErr = null;
      try {
        cap = await capturePlayAddr(i);
        const res = await transcribePlayAddr(cap.playAddr, { maxWaitSec, signal });
        return formatTranscript(res, cap);
      } catch (err) {
        firstErr = err;
      }
      // 取音兜底只在显式 record:true 时走（实时成本 ≈ 视频时长；单独取逐字稿才值得）
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 默认零取音：不传 / false 一律不碰页面播放
      if (i.record !== true) throw firstErr;
      if (signal && signal.aborted) throw firstErr;
      if (!target) {
        try {
          target = await douyinRecordTarget(i, cap);
        } catch (e0) {
          throw new Error(withRecordFailure(firstErr, e0));
        }
      }
      if (!target) throw firstErr;

      // 本地录音：一条一条占前台（Chrome 同窗口只有一个活动页；并行会互相挤成后台）。
      let active = null;
      try {
        return await withForegroundRecord(async () => {
          active = await pickDouyinTab(target.awemeId, { ensurePlayable: true });
          try {
            const rec = await douyinTranscribeViaRecord(active.tabId, {
              maxSeconds: i.maxSeconds,
              maxWaitSec: i.maxWaitSec,
              signal: signal,
              // 录音期间把这个标签页静音（不吵人）；captureStream 取的是元素输出流，标签页静音不影响它
              muteTab: true,
            });
            return formatTranscript(rec, {
              awemeId: target.awemeId,
              source: 'record(' + Math.max(1, Number(rec.seconds) || 0) + 's)',
            });
          } finally {
            if (active && active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
            active = null;
          }
        });
      } catch (e2) {
        // 原错误必须保留（I5）：后端页面取音失败时也保留第一因 + 本地失败原因
        if (!backendErr) throw new Error(withRecordFailure(firstErr, e2));
        throw new Error(withRecordFailure(firstErr, backendErr)
          + '；本地录音也失败：' + safeText(String((e2 && e2.message) || e2), 120));
      } finally {
        if (active && active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
      }
    }

    /**
     * 多条并发逐字稿（多标签页 = 多开）：每条在自己的标签页里取直链/录音，录音期间该标签页静音。
     * 并发上限 100（默认 4）：客户端不再把门槛压到 4，真正的并行度由后端队列深度与 8 核 CPU 决定。
     * 单条失败不拖垮整批，逐条写明失败原因（与 douyin_batch 的「未完成」同口径）。
     * std: STD-004 | RFC 2119/8174 | MUST 逐条可归因；MUST NOT 用一条失败冒充整批失败
     * std: STD-163 | PIPL 2021 最小必要 | 每条只录自己那个作品的声音，不落盘
     */
    async function transcribeDouyinMulti(i, ctx) {
      const raw = Array.isArray(i.urls) ? i.urls.filter((u) => typeof u === 'string' && u.trim()) : [];
      const list = raw.slice(0, 50);
      if (!list.length) throw new Error('urls 是空的：至少要给一个抖音作品链接（单条请直接用 url）。');
      const labelsIn = Array.isArray(i.labels) ? i.labels : [];
      const concurrency = clampInt(i.concurrency, 1, 100, 4);
      const results = new Array(list.length);
      let next = 0;
      const worker = async () => {
        while (next < list.length) {
          const idx = next++;
          const one = Object.assign({}, i, {
            url: list[idx],
            urls: null,
            label: safeText(labelsIn[idx] || '', 200),
          });
          try {
            results[idx] = { ok: true, out: await transcribeDouyinOne(one, ctx) };
          } catch (e) {
            results[idx] = { ok: false, err: safeText(String((e && e.message) || e), 200) };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, () => worker()));
      const okN = results.filter((r) => r && r.ok).length;
      const lines = [];
      lines.push(`抖音逐字稿批量：${list.length} 条 · 成功 ${okN} · 失败 ${list.length - okN} · 并发 ${concurrency}`
        + '（直链/转写并发；录音兜底串行占前台，录音期间该标签页静音）');
      results.forEach((r, idx) => {
        lines.push('');
        lines.push(`=== ${idx + 1}/${list.length} · ${list[idx]} ===`);
        lines.push(r && r.ok ? r.out : '失败：' + (r && r.err ? r.err : '未知原因'));
      });
      return lines.join('\n');
    }

    /**
     * 后台提交（关掉 Chrome 后由后端继续）：固定走 page_url，不轮询、不碰本机标签页/录音。
     * 明确禁止当前标签页回退；同批按 awemeId 先去重；每条各自幂等（fresh:true 才强制新任务）。
     * std: STD-046 | 项目分层约定 | 目标解析复用 douyinExplicitTarget，POST/幂等复用 transcribeJobBody
     */
    async function transcribeDouyinBackground(input, ctx) {
      const i = input || {};
      const signal = (ctx && ctx.signal) || null;
      if (i.engine === 'local') {
        throw new Error('后台模式只走后端页面取音，不支持 engine:"local"。');
      }
      if (i.record === false) {
        throw new Error('后台模式固定走后端页面取音，不能传 record:false。');
      }
      if (Number(i.segments) > 1) {
        throw new Error('后台模式不支持本地分段录音（segments）。');
      }
      const rawUrls = Array.isArray(i.urls)
        ? i.urls.filter((u) => typeof u === 'string' && u.trim())
        : [];
      const list = rawUrls.length
        ? rawUrls.slice(0, 50)
        : (typeof i.url === 'string' && i.url.trim() ? [i.url.trim()] : []);
      if (!list.length) {
        throw new Error('后台模式需要明确的作品链接或 id（不能用当前标签页）。');
      }
      const labelsIn = Array.isArray(i.labels) ? i.labels : [];
      const capability = await backendCapability(signal);
      if (!capability.ok || !capability.browser) {
        throw new Error('后台任务需要后端页面取音，但' + backendCapabilityText(capability) + '。');
      }
      const concurrency = clampInt(i.concurrency, 1, 100, 4);

      // 解析目标（不碰 chrome.tabs）：短链可能要联网，单条失败不拖垮整批。
      const targets = new Array(list.length);
      let nextResolve = 0;
      const resolveWorker = async () => {
        while (nextResolve < list.length) {
          const idx = nextResolve++;
          const raw = list[idx];
          const label = safeText(labelsIn[idx] || (list.length === 1 ? (i.label || '') : ''), 200);
          try {
            const target = await douyinExplicitTarget({ url: raw }, null);
            if (!target) throw new Error('无法解析作品 id');
            targets[idx] = {
              ok: true,
              awemeId: String(target.awemeId),
              label: label || String(target.awemeId),
            };
          } catch (e) {
            targets[idx] = {
              ok: false,
              raw: raw,
              err: safeText(String((e && e.message) || e), 120) || '无法解析作品 id',
            };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, () => resolveWorker()));

      // 同批按 awemeId 去重：保留第一条；重复条不再 POST（后端幂等是第二道保险）。
      const seen = new Set();
      const unique = [];
      for (const t of targets) {
        if (!t || !t.ok) {
          unique.push(t || { ok: false, err: '无法解析作品 id' });
          continue;
        }
        if (seen.has(t.awemeId)) {
          unique.push({ ok: false, duplicate: true, awemeId: t.awemeId, label: t.label });
          continue;
        }
        seen.add(t.awemeId);
        unique.push(t);
      }

      const results = new Array(unique.length);
      let nextSubmit = 0;
      const submitWorker = async () => {
        while (nextSubmit < unique.length) {
          const idx = nextSubmit++;
          const t = unique[idx];
          if (!t.ok) {
            results[idx] = t;
            continue;
          }
          try {
            const res = await transcribeDouyinPage(
              'https://www.douyin.com/video/' + encodeURIComponent(t.awemeId),
              {
                background: true,
                requestId: douyinTranscriptRequestId('page', t.awemeId, { fresh: i.fresh === true }),
                label: t.label,
                signal: signal,
              }
            );
            if (!res || !res.jobId) throw new Error('受理响应里没有 jobId');
            results[idx] = {
              ok: true,
              awemeId: t.awemeId,
              label: t.label,
              jobId: String(res.jobId),
              status: String(res.status || ''),
              deduplicated: res.deduplicated === true,
            };
          } catch (e) {
            results[idx] = {
              ok: false,
              awemeId: t.awemeId,
              label: t.label,
              err: safeText(String((e && e.message) || e), 160) || '提交失败',
            };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, () => submitWorker()));

      const okN = results.filter((r) => r && r.ok).length;
      const dupN = results.filter((r) => r && r.duplicate).length;
      const failN = results.filter((r) => r && !r.ok && !r.duplicate).length;
      const reusedN = results.filter((r) => r && r.ok && r.deduplicated).length;
      const lines = [];
      lines.push(
        `后台批量：${unique.length} 条 · 已受理 ${okN} · 失败 ${failN} · 批内重复跳过 ${dupN} · 复用已有任务 ${reusedN}`
      );
      if (rawUrls.length > 50) {
        lines.push('（单次后台提交最多 50 条；本次只提交前 50 条，其余请再调用一次）');
      }
      results.forEach((r, idx) => {
        if (!r) return;
        lines.push('');
        if (r.duplicate) {
          lines.push(`=== ${idx + 1}/${unique.length} · ${r.awemeId} ===`);
          lines.push('批内重复：跳过（同一批已有一条提交）');
        } else if (r.ok) {
          lines.push(`=== ${idx + 1}/${unique.length} · ${r.awemeId} ===`);
          lines.push(
            `已受理 · ${r.label} · jobId=${r.jobId} · 状态=${r.status || 'unknown'}`
            + (r.deduplicated ? ' · 复用已有任务' : '')
          );
        } else {
          lines.push(`=== ${idx + 1}/${unique.length} · ${r.awemeId || r.raw || '?'} ===`);
          lines.push('失败：' + (r.err || '未知原因'));
        }
      });
      lines.push('');
      lines.push('关闭 Chrome 后后端会继续处理；下次打开用侧栏「后台任务」查看，或用 backend_jobs 取回/保存/重试。');
      return lines.join('\n');
    }

    /**
     * 长视频分段（多开始位置）：把一个长作品切成 N 段，每段各开一张标签页、
     * seek 到本段起点、录音 + 转写，最后按起点排序拼回整段。
     * **录音仍逐个串行**（同一窗口只有一个可见活动页；并行录音会 0 字节/半截），分段只用于避开单段预算，
     * 不计作提速手段。
     * 每段按 **50MB 上传预算**切（24kbps ≈ 4.85 小时/段），永远不会撞 60MiB 硬顶。
     * std: STD-004 | RFC 2119/8174 | 某段失败必须逐段可归因，且 MUST NOT 把缺段拼成「完整」
     * std: STD-163 | PIPL 2021 最小必要 | 每段只录自己那一段的声音，不落盘
     */
    async function transcribeDouyinSegmented(i, ctx) {
      const signal = (ctx && ctx.signal) || null;
      const engine = normalizeTranscriptEngine(i.engine);
      if (engine !== 'local') {
        const capability = await backendCapability(signal);
        if (capability.ok && capability.browser) {
          // 后端能直接取音时没必要分段本地录：整段直链拿到后由后端转写。
          return transcribeDouyinOne(Object.assign({}, i, { segments: null }), ctx);
        }
        if (engine === 'backend') {
          throw new Error('后端页面取音失败：' + backendCapabilityText(capability));
        }
      }
      const target = await douyinRecordTarget(i, null);
      if (!target) throw new Error('分段录音需要明确的作品链接或 id：拿不到要录哪个作品，不猜页面。');
      const awemeId = target.awemeId;
      // 先借一张页拿总时长（之后每段各开一张，录完即关）。
      // 激活会抢前台，所以同样放进前台录音锁：别的任务正在录时不能在这里激活。
      let duration = 0;
      await withForegroundRecord(async () => {
        let probeTab = null;
        try {
          probeTab = await pickDouyinTab(awemeId, { ensurePlayable: true });
          const probe = await probeRecordSource(probeTab.tabId);
          duration = Number(probe && probe.duration) || 0;
        } finally {
          if (probeTab && probeTab.created) await chrome.tabs.remove(probeTab.tabId).catch(() => {});
        }
      });
      if (!(duration > 0)) {
        throw new Error('拿不到这个作品的总时长（页面没加载完或不可播），没法分段。先手动打开作品页确认能播再试。');
      }
      const n = clampInt(i.segments, 2, 20, 2);
      const maxByUpload = (DOUYIN && DOUYIN.RECORD_SEGMENT_UPLOAD_MAX_SECONDS) || 17476;
      // 段边界不额外加 2 秒：边界重合会让同一句话在相邻段各出现一次；采集时多录 2 秒做容错，
      // 合并时按各段名义终点裁掉超出的时间（见下），保证既不断档也不重复。
      const len = Math.min(Math.ceil(duration / n), maxByUpload);
      const slices = [];
      for (let off = 0; off < duration; off += len) {
        slices.push({ start: Math.floor(off), len: Math.max(1, Math.min(len, Math.ceil(duration - off))) });
      }
      const concurrency = clampInt(i.concurrency, 1, 100, Math.min(4, slices.length));
      const results = new Array(slices.length);
      let next = 0;
      const worker = async () => {
        while (next < slices.length) {
          const idx = next++;
          const slice = slices[idx];
          try {
            // 每个任务自己开页、激活、录音、关页，整段占前台锁：
            // 不能先把 N 张页都打开再一起录（一张窗口只有一个活动页，其余全是后台）。
            results[idx] = await withForegroundRecord(async () => {
              let tab = null;
              try {
                tab = await openDouyinTab(awemeId, { ensurePlayable: true });
                const rec = await douyinTranscribeViaRecord(tab.tabId, {
                  seekSec: slice.start,
                  maxSeconds: slice.len + 2, // 多录 2 秒做边界容错；合并时按名义终点裁掉
                  maxWaitSec: i.maxWaitSec,
                  signal: signal,
                  muteTab: true,
                });
                const shifted = (Array.isArray(rec.segments) ? rec.segments : []).map((s0) => ({
                  start: (Number(s0 && s0.start) || 0) + slice.start,
                  end: (Number(s0 && s0.end) || 0) + slice.start,
                  text: s0 && s0.text,
                }));
                return { ok: true, segments: shifted };
              } finally {
                if (tab) await chrome.tabs.remove(tab.tabId).catch(() => {});
              }
            });
          } catch (e) {
            results[idx] = { ok: false, err: safeText(String((e && e.message) || e), 160) };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, slices.length) }, () => worker()));
      const okParts = results.filter((r) => r && r.ok);
      if (!okParts.length) {
        const why = results.map((r) => (r && r.err) || '').filter(Boolean).join('；');
        throw new Error('分段录音全部失败：' + (why || '未知原因'));
      }
      const merged = [];
      results.forEach((r, idx) => {
        if (!r || !r.ok) return;
        const slice = slices[idx];
        for (const s of r.segments) {
          // 本段名义终点之后的文字属于下一段（采集时多录的 2 秒）：裁掉，避免边界重复。
          if (idx < slices.length - 1 && s.start >= slice.start + slice.len) continue;
          merged.push(s);
        }
      });
      merged.sort((a, b) => a.start - b.start);
      // 相邻段 ASR 偶尔会把同一句都吐一遍：同一文本且时间高度重叠的只留第一条。
      const deduped = [];
      for (const s of merged) {
        const prev = deduped[deduped.length - 1];
        if (prev && prev.text === s.text && Math.min(prev.end, s.end) - Math.max(prev.start, s.start) > 0.5) continue;
        deduped.push(s);
      }
      const failN = slices.length - okParts.length;
      // 分段后同一个画面水印可能在每段各出现一次（合并后变成 N 段），所以「全部段都各自命中
      // 窄水印样式」也应判为纯水印；单段判据仍复用 DOUYIN.watermarkOnly，不在这里重写正则。
      const watermarkOnly = DOUYIN && typeof DOUYIN.watermarkOnly === 'function'
        && (DOUYIN.watermarkOnly(deduped)
          || (deduped.length > 0 && deduped.every((s) => DOUYIN.watermarkOnly([s]))));
      const out = formatTranscript(
        { language: '', segments: deduped, durationSec: duration, watermarkOnly: watermarkOnly, elapsedMs: 0 },
        { awemeId: awemeId, source: '分段录音 ' + okParts.length + '/' + slices.length + ' 段' }
      );
      const head = `分段录音：${slices.length} 段 × ~${len}s · 成功 ${okParts.length} · 失败 ${failN}`;
      return failN ? `${head}\n${out}\n（缺 ${failN} 段的文字，别当成整段完整稿）` : `${head}\n${out}`;
    }

    /**
     * 录音兜底（只给单条逐字稿用）：录这个作品页正在播放的声音 → POST /v1/upload → 同一个轮询。
     * 与站点/出口无关：页面走 MSE（`blob:`）也能拿到音轨，而直链取不到的正是这类页面。
     * 代价是实时（≈ 视频时长）且要求页面能播：调用方只在 `record:true` 时进来。
     * **从视频开头录**（`fromStart:true`：先把播放进度归零再录）——逐字稿要的是整段；
     * 不 seek 就只会录到「用户已经播到的那一段」，时间戳与内容都缺前半截。
     * 录完/失败仍由既有的 `recordStop` 复原 muted / playbackRate / paused（页面不会停在「被改过的状态」）。
     * std: STD-004 | RFC 2119/8174 | 意图显式：兜底路径必须传 fromStart，语义是「整段转写」
     * std: STD-158 | RFC 9110（2022）| 上传受理 202 后必须轮询；超时/失败各自可归因
     * std: STD-162 | CWE-532 | 音频只在内存里（recordTabAudio 分片回传），token 只进 Authorization 头
     * std: STD-007 | PIPL 2021 最小必要 | 只上传这一个作品的音频，不落盘、不新增外发面
     */
    async function douyinTranscribeViaRecord(tabId, spec) {
      const s = spec || {};
      // fromStart:true = 从 0 秒开始录（会把播放位置移到 0，录完停在结尾）：逐字稿必须是整段
      // muteTab 默认开（s.muteTab !== false）：录音期间这个标签页静音，用户听不到但音轨照录
      const rec = await recordTabAudio({
        tabId: tabId,
        maxSeconds: s.maxSeconds,
        rate: 1,
        // 不传 seekSec = 整段（从 0 开始）；分段时才从这里传 seekSec 覆盖 start（含显式 0）
        fromStart: s.seekSec === undefined || s.seekSec === null ? s.fromStart !== false : false,
        seekSec: s.seekSec,
        muteTab: s.muteTab !== false,
      });
      // 后端按扩展名判容器：mp4 系（m4a）与 webm 各走各的文件名
      const up = await ytUploadAudio(rec.blob, {
        signal: s.signal,
        fileName: /mp4/.test(String(rec.mime || '')) ? 'audio.m4a' : 'audio.webm',
      });
      const res = await ytPollTranscribeJob(up.cfg, up.jobId, {
        signal: s.signal,
        // 轮询预算按录音长度伸缩（74 分钟 ≈ 1170s）：固定 600s 会把长音频的转写「等断」
        // std: STD-158 | RFC 9110（2022）| 202 受理后的等待预算必须覆盖排队 + 转写
        maxWaitSec: DOUYIN && typeof DOUYIN.recordPollBudget === 'function'
          ? DOUYIN.recordPollBudget(rec.seconds, s.maxWaitSec)
          : uploadPollBudget(s.maxWaitSec),
        started: nowFn(),
      });
      return {
        language: res.language,
        segments: res.segments,
        elapsedMs: res.elapsedMs,
        seconds: rec.seconds,
        mime: rec.mime,
        bytes: rec.bytes,
        // AC5/AC6：水印判定 + 覆盖率的分母（录音回执的时长；拿不到就是 0 = 省略「全长」）
        // std: STD-163 | PIPL 2021 最小必要 | 只加时长数值，不新增外发面、不采集页面标识
        watermarkOnly: DOUYIN.watermarkOnly(res.segments),
        durationSec: Number(rec.duration) > 0 ? Number(rec.duration) : 0,
      };
    }

    /**
     * 录音兜底要录哪个页面：cap 已知作品 id 就用它；否则用入参解析；再不行退回当前抖音标签页。
     * 定位不到就返回 null（调用方保留原错误，不猜一个页面去录别人的视频）。
     * std: STD-004 | RFC 2119/8174 | 拿不到可验证身份不录音，绝不把别的作品的声音当本次结果
     */
    /** 只从显式入参/cap 解析作品；**不**回退当前标签页（后台提交必须用这个）。 */
    async function douyinExplicitTarget(input, cap) {
      const i = input || {};
      let awemeId = String((cap && cap.awemeId) || i.awemeId || '').trim();
      let url = String((cap && cap.url) || i.url || '').trim();
      if (!awemeId && url) {
        try {
          const t = await resolveDouyinUrl(url);
          awemeId = String((t && t.awemeId) || '');
          url = String((t && t.url) || url);
        } catch (_) { awemeId = ''; }
      }
      if (!awemeId && url) {
        const parsed = DOUYIN.awemeId(url);
        if (parsed) awemeId = String(parsed);
      }
      return awemeId ? { awemeId: awemeId, url: url } : null;
    }

    async function douyinRecordTarget(input, cap) {
      const explicit = await douyinExplicitTarget(input, cap);
      if (explicit) return explicit;
      const tab = await transcriptTab().catch(() => null);
      const id = tab && tab.url ? DOUYIN.awemeId(tab.url) : null;
      if (!id) return null;
      return { awemeId: String(id), url: String(tab.url || '') };
    }

    /** 兜底失败也必须保留原错误（项目不变量 I5）：原错误截短 + 兜底原因，避免 200 字截断吃掉原归因 */
    function withRecordFailure(err, e2) {
      const orig = safeText(String((err && err.message) || err), 80);
      const why = safeText(String((e2 && e2.message) || e2), 120) || '未取到';
      return orig + '；录音兜底也失败：' + why;
    }

    /** 工具返回值：一行目标 + 「语言 / 段数 / 耗时」+ 覆盖段 + 每段 `[mm:ss] text`（纯文本，不含 token）
     *  AC5/AC6：水印段按「段数 0（疑似…）」呈现；首行尾追加「覆盖 …」，无覆盖数据时不加。
     *  std: STD-004 | RFC 2119/8174 | 疑似水印 MUST 显式表达；MUST NOT 静默丢弃或冒充有效逐字稿
     *  std: STD-009 | SemVer 2.0.0 | 正常路径第二行仍是「段数：N」，既有断言不受影响
     */
    function formatTranscript(res, cap) {
      const lang = String(res.language || '').trim();
      const secs = (Math.max(0, Number(res.elapsedMs) || 0) / 1000).toFixed(1);
      const segments = Array.isArray(res.segments) ? res.segments : [];
      const wm = res.watermarkOnly === true;
      const cov = DOUYIN.transcriptCoverage(segments, res.durationSec);
      const covText = DOUYIN.coverageText(cov);
      // 缺尾判定（只有拿到全长才有结论）：录满 232s 只回 92s 这类必须显式说出来
      // std: STD-004 | RFC 2119/8174 | 缺尾 MUST 可见且给下一步，MUST NOT 冒充整段成功
      const gapText = DOUYIN.incompletenessText(cov);
      const lines = [];
      lines.push(`抖音逐字稿：${cap && cap.awemeId ? cap.awemeId : '(未知作品)'}` +
        (cap && cap.source ? `（播放地址来源：${cap.source}）` : '') +
        (covText ? ` · ${covText}` : ''));
      lines.push(`语言：${lang || '未标注'} · 段数：${wm ? '0（' + DOUYIN.TRANSCRIPT_WATERMARK_NOTE + '）' : segments.length} · 耗时：${secs}s`);
      if (gapText) lines.push(gapText);
      lines.push('');
      if (wm) {
        lines.push(DOUYIN.TRANSCRIPT_WATERMARK_NOTE);
        lines.push('');
      }
      for (const line of DOUYIN.transcriptLines(segments)) lines.push(line);
      return lines.join('\n');
    }

    /**
     * 多 P 批量的单条链接解析：显式文本走 biliResolveUrl（支持短链一次 follow）；
     * 省略则用当前标签页（必须是 B 站视频页）。返回 { bvid, page, explicitPage, url }。
     * std: STD-004 | RFC 2119/8174 | 解析不了就报错，不回退当前标签页当成本次结果
     */
    async function resolveBiliBatchTarget(text) {
      const s = String(text || '').trim();
      if (!s) {
        const tabId = await currentTabId();
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const p = tab && tab.url ? BILIBILI.parseInput(tab.url) : null;
        if (!p || !p.bvid) throw new Error(BILIBILI.errorText('no-tab'));
        return { bvid: p.bvid, page: p.page || 1, explicitPage: 0, url: String(tab.url || '') };
      }
      const p = await biliResolveUrl(s);
      const u = String((p && p.url) || '');
      const m = /[?&]p=(\d+)/.exec(u);
      const n = m ? Math.floor(Number(m[1])) : 0;
      return { bvid: p.bvid, page: p.page || 1, explicitPage: n >= 1 ? n : 0, url: u || s };
    }

    /**
     * 多 P 批量主流水线（AC4；spec §5.3 / design §5.3）。
     * 顺序：夹取参数 → 解析链接 → 每条链接取一次 pages[] → expandPages → pageItemKey 去重
     *   → 进度过滤 → 全局 limit → 串行逐页（复用 biliCapture / resolveBili*）→ buildPageCollection → persistNote → 摘要
     * std: STD-004 | RFC 2119/8174 | 串行、单文件、单页失败不中断；未完成 / 未尝试写清，不静默截断
     * std: STD-039 | Chrome storage MV3 | 读写 await + try/catch；缺 storage 降级为「本次仅进程内」
     * std: STD-040 | RFC 3339 | 进度 updatedAt 用 new Date().toISOString()（UTC）
     * std: STD-038 | 单写者假设（design §4）| 每页成功写一次进度；mergeProgress 并集只多不少
     * std: STD-007 | PIPL 2021 最小必要 | 进度只存 BV/cid/页号/时间；不写 URL 明文键
     */
    async function captureBiliBatch(input, ctx) {
      if (!BILIBILI) throw new Error('lib/bilibili.js 没加载（它必须先于 lib/host-chrome.js 引入）。');
      const i = input || {};
      const limit = clampInt(i.limit, 1, 500, 500);
      const intervalMs = clampInt(i.intervalMs, 1500, 60000, 2500);
      const reset = boolFlag(i.reset);
      const hasStart = !(i.pStart === undefined || i.pStart === null || i.pStart === '');
      const hasEnd = !(i.pEnd === undefined || i.pEnd === null || i.pEnd === '');
      const hasRange = hasStart || hasEnd;
      const store = collectionStorage();

      // 显式给了反了的范围 → 直接报可归因错误（不白跑一次页面注入）
      if (hasStart && hasEnd) {
        const s = Number(i.pStart);
        const e = Number(i.pEnd);
        if (Number.isFinite(s) && Number.isFinite(e) && Math.floor(s) > Math.floor(e)) {
          throw new Error(BILIBILI.errorText('page-range'));
        }
      }

      // 1) 目标链接：urls 优先（1–50，超出截断并在摘要写清）→ url → 当前标签页
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 每元素都过 biliResolveUrl 的白名单解析，不信任外部串
      const rawUrls = Array.isArray(i.urls) ? i.urls.filter((u) => typeof u === 'string' && u.trim()) : [];
      const truncated = rawUrls.length > 50;
      let texts = rawUrls.length ? rawUrls.slice(0, 50) : [];
      if (!texts.length) texts = [typeof i.url === 'string' && i.url.trim() ? i.url : ''];
      const targets = [];
      for (const text of texts) targets.push(await resolveBiliBatchTarget(text));

      // 2) 每条链接取一次 pages[]（同一 bvid 只取一次；发现页优先用「本次会处理的那一页」，避免白跑）
      const cache = new Map(); // `${bvid}#${page}` → got
      const pagesOf = new Map(); // bvid → pages[]
      const capturePage = async (bvid, page) => {
        const ck = bvid + '#' + page;
        if (cache.has(ck)) return cache.get(ck);
        const got = await biliCapture({ url: BILIBILI.videoUrl(bvid, page), p: page, comments: 1 });
        cache.set(ck, got);
        if (!pagesOf.has(bvid) && got && got.info && Array.isArray(got.info.pages)) pagesOf.set(bvid, got.info.pages);
        return got;
      };
      for (const t of targets) {
        if (pagesOf.has(t.bvid)) continue;
        const preferred = (!hasRange && t.explicitPage)
          ? t.explicitPage
          : (hasStart ? clampInt(i.pStart, 1, 100000, 1) : (t.page || 1));
        try {
          await capturePage(t.bvid, preferred);
        } catch (e) {
          // 发现页越界（pStart 超过总页数）时退回第 1 页再判范围；其它错误照抛（不吞）
          if (!hasRange || preferred === 1) throw e;
          await capturePage(t.bvid, 1);
        }
      }

      // 3) 任务列表：页范围展开 + BV#cid 去重（保序，skippedDuplicates 计数）
      const jobs = [];
      const seenKeys = new Set();
      let skippedDuplicates = 0;
      for (const t of targets) {
        const pages = pagesOf.get(t.bvid) || [];
        const list = (!hasRange && t.explicitPage)
          ? pages.filter((p) => p.page === t.explicitPage)
          : BILIBILI.expandPages(pages, { pStart: i.pStart, pEnd: i.pEnd, limit: 500 });
        for (const p of list) {
          const key = BILIBILI.pageItemKey(t.bvid, p.page, p.cid);
          if (!key) continue;
          if (seenKeys.has(key)) { skippedDuplicates++; continue; }
          seenKeys.add(key);
          jobs.push({ bvid: t.bvid, page: p.page, cid: p.cid, key, url: BILIBILI.videoUrl(t.bvid, p.page) });
        }
      }

      // 4) 进度：每 bvid 一把 bili:multipage 键；reset 只清本视频前缀（不动 bili:seen）
      const byBvid = new Map(); // bvid → { key, progress, url }
      for (const job of jobs) {
        if (byBvid.has(job.bvid)) continue;
        const key = BILIBILI.multipageKey(job.bvid);
        if (reset && key) await removeCollectionProgress(key);
        const progress = key ? await readCollectionProgress(key) : null;
        byBvid.set(job.bvid, { key, progress, url: BILIBILI.videoUrl(job.bvid, 1) });
      }
      const pending = [];
      let progressSkipped = 0;
      for (const job of jobs) {
        const rec = byBvid.get(job.bvid);
        const left = rec && rec.key ? BILIBILI.pendingIds([job.key], rec.progress) : [job.key];
        if (left.length) pending.push(job);
        else progressSkipped++;
      }
      for (const t of targets) {
        const rec = byBvid.get(t.bvid);
        if (rec && !rec.url) rec.url = t.url;
      }

      const batch = pending.slice(0, limit);
      // limit 之外（本次预算没覆盖）与循环内熔断后没跑的页都要算「未尝试」，不能静默截断
      // std: STD-004 | RFC 2119/8174 | 未尝试页必须有交代（摘要 + md「未完成」）
      const notCovered = Math.max(0, pending.length - batch.length);
      const doneCount = (bvid) => {
        const rec = byBvid.get(bvid);
        return rec && rec.progress && Array.isArray(rec.progress.done) ? rec.progress.done.length : 0;
      };

      if (!batch.length) {
        // 没有可处理的页：已完成（提示 reset:true）或链接里没有可用 BV（AC4 不静默成功）
        const lines = [BILIBILI.errorText('batch-empty')];
        if (jobs.length) {
          const first = jobs[0];
          lines.push(`本次范围：共 ${jobs.length} 页 · 已完成 ${progressSkipped} 页 · 重复 ${skippedDuplicates} 页`);
          const rec = byBvid.get(first.bvid);
          lines.push(rec && rec.key
            ? `进度：${rec.key}（已记 ${doneCount(first.bvid)} 页）`
            : '进度：未保存进度（宿主没有 storage）');
        }
        if (truncated) lines.push('链接超过 50 条：本次只处理前 50 条。');
        return lines.join('\n');
      }

      // 5) 串行逐页：每页 biliCapture（缓存命中则复用）→ 逐字稿 auto → 画面 OCR 默认关
      // std: STD-004 | RFC 2119/8174 | 严格串行；单页失败进「未完成」，不并发开页
      const items = [];
      const failures = [];
      let stopReason = '';
      let consecutive = 0;
      let tried = 0;
      for (let j = 0; j < batch.length; j++) {
        const job = batch[j];
        const t0 = Date.now();
        tried++;
        try {
          const one = await capturePage(job.bvid, job.page);
          const tr = await resolveBiliTranscript({ transcript: i.transcript }, one, ctx);
          const ocr = await resolveBiliOcr({ ocr: i.ocr === true }, one, ctx);
          items.push({
            info: one.info,
            comments: one.comments,
            commentsReason: one.commentsReason,
            transcript: tr || undefined,
            ocr: ocr || undefined,
          });
          consecutive = 0;
          const rec = byBvid.get(job.bvid);
          if (rec && rec.key && store) {
            rec.progress = BILIBILI.mergeProgress(rec.progress, [job.key], {
              url: BILIBILI.videoUrl(job.bvid, 1),
              at: new Date().toISOString(),
            });
            await writeCollectionProgress(rec.key, rec.progress);
          }
        } catch (e) {
          const msg = safeText((e && e.message) || e, 200);
          failures.push({ id: job.key, error: msg });
          consecutive++;
          // strict：只把真登录 / 真风控当熔断；单页结构变更（文案里自带「需要登录」）按连续失败计
          // std: STD-004 | RFC 2119/8174 | 单页失败不中断；整批只在真登录 / 真风控 / 连续 3 条失败时停
          const st = BILIBILI.breakerState(consecutive, msg, { strict: true });
          if (st.stop) { stopReason = st.reason || ''; break; }
        }
        if (tried % 10 === 0) {
          onLog({
            type: 'notice',
            level: 'info',
            text: `多P进度 已处理 ${tried}/${batch.length} · 成功 ${items.length} · 失败 ${failures.length}` +
              ` · 跳过 ${progressSkipped} · 重复 ${skippedDuplicates}`,
          });
        }
        if (j < batch.length - 1) {
          const used = Date.now() - t0;
          if (used < intervalMs) await sleepFn(intervalMs - used);
        }
      }

      // 6) 一份 md + 落盘（循环内绝不 saveNote）
      // 未尝试 = 熔断后再没跑到的页 + limit 外的页（两者都必须在 md / 摘要里交代）
      const untried = Math.max(0, batch.length - tried) + notCovered;
      const docUrl = (targets[0] && targets[0].url) || BILIBILI.videoUrl(batch[0].bvid, 1);
      const doc = BILIBILI.buildPageCollection({
        items,
        failures,
        url: docUrl,
        bvid: batch[0].bvid,
        source: 'bilibili-multipage',
        stopReason,
        untried,
        skippedDuplicates,
      });
      const persisted = await persistNote(doc.md, doc.fileName, {
        source: 'bilibili',
        folder: input && input.folder,
        tags: input && input.tags,
      });
      // 7) 摘要（行序固定，spec §5.3；新增行只追加在尾部）
      const out = [];
      out.push(`${saveNote ? `已保存多P笔记：${doc.fileName}` : `多P笔记已生成但未落盘（宿主没提供下载回调）：${doc.fileName}`}${noteSuffix(persisted)}`);
      out.push(`成功 ${doc.count} · 未完成 ${failures.length} · 跳过已完成 ${progressSkipped} · 重复 ${skippedDuplicates} · 未尝试 ${untried}`);
      if (stopReason) out.push(`停止原因：${stopReason}`);
      const progParts = [];
      for (const [bvid, rec] of byBvid) {
        if (rec && rec.key) progParts.push(`${rec.key}（已记 ${doneCount(bvid)} 页）`);
      }
      out.push(store && progParts.length ? `进度：${progParts.join(' / ')}` : '进度：未保存进度（宿主没有 storage）');
      out.push(`本次范围：共 ${jobs.length} 页 · 已完成 ${progressSkipped} 页 · 重复 ${skippedDuplicates} 页 · 本次处理 ${tried} 页`
        + (notCovered > 0 ? ` · limit 外 ${notCovered} 页留待下次` : ''));
      out.push(`来源：${docUrl}`);
      if (failures.length) out.push(`前 3 条错误：${failures.slice(0, 3).map((f) => `${f.id}：${f.error}`).join('；')}`);
      if (truncated) out.push('链接超过 50 条：本次只处理前 50 条（其余请分批）。');
      return out.join('\n');
    }

    /**
     * 合集 / 收藏夹批量（spec §4.4 流水线；design §2.3）。
     * 关键不变量：
     *  - 只调 captureDouyin（身份/复用/评论语义全部继承单作品链路，这里不重复实现）；
     *  - 串行 + 补足 intervalMs；单条失败不中断，只有熔断才停；
     *  - 循环内不 saveNote（只出一个 md）；
     *  - 只关自己创建的列表页标签页，不写 targetTabId。
     * std: STD-004 | RFC 2119/8174 | 不得新写一套抓取/解析/身份判定；不得点击点赞/收藏/关注/分享/评论
     * std: STD-039 | Chrome Extensions storage API（MV3, chrome.storage.local）| 读写 await + try/catch；缺失时降级为不保存进度
     * std: STD-040 | RFC 3339 | 进度 updatedAt 用 new Date().toISOString()（UTC，展示日期仍走 cstDate）
     * std: STD-038 | 单写者假设（design §4）| 一条成功写一次进度；mergeProgress 并集，重跑只多不少
     */
    const COLLECTION_DROP_MSG = '这个列表页上没有枚举到作品链接';

    /** storage 可用性：单测桩 / 非扩展环境下 read 返回 null、write no-op，不报错 */
    function collectionStorage() {
      try {
        const s = chrome && chrome.storage && chrome.storage.local;
        if (!s || typeof s.get !== 'function' || typeof s.set !== 'function') return null;
        return s;
      } catch (_) { return null; }
    }

    async function readCollectionProgress(key) {
      const s = collectionStorage();
      if (!s || !key) return null;
      try {
        const got = await s.get(key);
        const v = got && got[key];
        // 读侧容错：只当数据，不信任结构（pendingIds 还会再过滤一层）
        return v && typeof v === 'object' ? v : null;
      } catch (_) { return null; }
    }

    async function writeCollectionProgress(key, value) {
      const s = collectionStorage();
      if (!s || !key) return false;
      try { await s.set({ [key]: value }); return true; } catch (_) { return false; }
    }

    async function removeCollectionProgress(key) {
      const s = collectionStorage();
      if (!s || !key) return false;
      try {
        if (typeof s.remove === 'function') await s.remove(key);
        return true;
      } catch (_) { return false; }
    }

    /* ── 全局去重索引 douyin:seen（AC3 / STD-041）───────────────────────────────
     * 形状：{ [awemeId]: { title, fetchedAt(ISO UTC), listKey } }（不包装版本号：brief AC3 的字面形状）
     * 单键读-改-写；条目上限 5000（≈0.6MB / Chrome 10MB 配额），超出按 fetchedAt 淘汰最旧。
     * 读写全部 try/catch：storage 缺失或写失败只降级，不阻断主流程（STD-039）。
     * std: STD-039 | Chrome storage API（MV3）| await + try/catch，失败降级为「未保存」，不用 sync
     * std: STD-043 | PIPL 2021 最小必要 + 删除权 | 只存 id/标题/时间/来源 key；forgetSeen 提供可执行删除
     */
    const SEEN_KEY = 'douyin:seen';
    const SEEN_MAX = 5000;
    // B 站 / YouTube 各自的去重索引（与 douyin:seen 键隔离；形状同构，旧代码忽略新键）
    // std: STD-009 | SemVer 2.0.0 | 只追加键与带默认值的参数，抖音调用点语义逐字不变
    // std: STD-041 | 数据兼容 | 新键无迁移；脏值读侧容错为空索引
    const BILI_SEEN_KEY = 'bili:seen';
    const YT_SEEN_KEY = 'youtube:seen';

    /** 读索引：key 可省（缺省 douyin:seen），抖音调用点（无参）语义不变 */
    async function readSeenIndex(key) {
      const k = key || SEEN_KEY;
      const s = collectionStorage();
      if (!s) return null;
      try {
        const got = await s.get(k);
        const v = got && got[k];
        return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
      } catch (_) { return null; }
    }

    /** 写索引：key 作为可选第二参（缺省 douyin:seen），既有 writeSeenIndex(map) 调用不变 */
    async function writeSeenIndex(map, key) {
      const k = key || SEEN_KEY;
      const s = collectionStorage();
      if (!s) return false;
      try { await s.set({ [k]: map }); return true; } catch (_) { return false; }
    }

    /** 清索引：key 可省（缺省 douyin:seen） */
    async function clearSeenIndex(key) {
      const k = key || SEEN_KEY;
      const s = collectionStorage();
      if (!s) return false;
      try {
        if (typeof s.remove === 'function') await s.remove(k);
        return true;
      } catch (_) { return false; }
    }

    /** 后台开一个静音列表页并等加载完（created=true，调用方在 finally 里关） */
    async function openListTab(url) {
      const t = await chrome.tabs.create({ url: String(url), active: false });
      await chrome.tabs.update(t.id, { muted: true }).catch(() => {});
      const loaded = await waitForLoad(t.id, 25000);
      if (!loaded || loaded.status !== 'complete') {
        await chrome.tabs.remove(t.id).catch(() => {});
        throw new Error('后台打开抖音列表页超时。请先在浏览器里打开这个列表页，确认能看到作品后再试。');
      }
      return { tabId: t.id, created: true };
    }

    /** 复用「规范化后是同一个列表」的抖音标签页；没有就后台开一个。用户自己开的页不关。 */
    async function pickDouyinListTab(url) {
      const want = DOUYIN.normListUrl(url);
      const found = await chrome.tabs
        .query({ url: ['https://www.douyin.com/*', 'https://www.iesdouyin.com/*'] })
        .catch(() => []);
      const exact = (found || []).find((t) => {
        if (!t || t.id == null || t.status !== 'complete' || t.discarded) return false;
        return !!want && DOUYIN.normListUrl(String(t.url || '')) === want;
      });
      if (exact) return { tabId: exact.id, created: false };
      return openListTab(url);
    }

    /** 列表来源：url 给了就用（必须是 douyin 列表页）；没给就用当前标签页 */
    async function resolveDouyinListUrl(input) {
      const raw = String((input && input.url) || '').trim();
      let listUrl = raw;
      if (!listUrl) {
        const tabId = await currentTabId();
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab || !tab.url) throw new Error(DOUYIN.errorText('no-tab'));
        listUrl = String(tab.url);
      }
      if (!DOUYIN.isDouyinUrl(listUrl)) throw new Error(DOUYIN.errorText('not-douyin', listUrl.slice(0, 120)));
      // 单作品页不是列表页（user/...?modal_id= 仍算列表页：它只是一个弹层，不改变列表身份）
      let pathname = '';
      try { pathname = String(new URL(listUrl).pathname || ''); } catch (_) {}
      if (/^\/(?:video|note)\/\d/.test(pathname)) throw new Error(DOUYIN.errorText('list'));
      return listUrl;
    }

    /**
     * 夹取：0/负数夹到下界；undefined/null/''/NaN/非数字串 → 默认值（spec AC2）。
     * 不得用 `Number(x) || 默认值`：显式 0 会被吞成默认值（STD-032）。
     * std: STD-032 | OWASP ASVS 4.0.3 V5 | 外部入参夹到闭区间，禁止假值兜底
     */
    function clampInt(v, min, max, def) {
      if (v === undefined || v === null || v === '') return def;
      const n = Number(v);
      if (!Number.isFinite(n)) return def;
      return Math.min(max, Math.max(min, Math.floor(n)));
    }

    /**
     * 合集批次条数夹取（与 douyin_collection 同口径）：缺省 / null / '' / 非有限数 → 0（不限）；
     * floor<=0 → 0（不限）；>0 → min(500, n)。不得复用 clampInt（它会把 0 夹成 1）。
     * std: STD-032 | OWASP ASVS 4.0.3 V5 | 显式 0 = 不限，禁止 `Number(x) || 默认` 把它吞成默认值
     */
    function clampLimit(v) {
      if (v === undefined || v === null || v === '') return 0;
      const n = Number(v);
      if (!Number.isFinite(n)) return 0;
      const f = Math.floor(n);
      return f <= 0 ? 0 : Math.min(500, f);
    }

    /**
     * 布尔入参：只有 true / 字符串 "true"（忽略大小写与首尾空白）算「开」。
     * 不得用 `!!v`：字符串 "false" 会被吞成 true，而 reset / forgetSeen 都是破坏性操作
     * （删进度 / 删去重索引），误判 = 用户数据被清且全量重抓（STD-032 禁隐式默认）。
     * std: STD-032 | OWASP ASVS 4.0.3 V5 | 布尔入参显式校验，禁 `!!` 隐式强转
     */
    function boolFlag(v) {
      if (v === true) return true;
      return typeof v === 'string' && v.trim().toLowerCase() === 'true';
    }

    /**
     * 主流水线（spec §3.4，顺序不可乱）：
     *   列表 URL 校验 → forgetSeen?清索引 → 枚举到底 → 全量归一 → 全局去重 → 进度过滤
     *   → 批次(limit) → 串行抓单条（写进度 + 索引；每 10 条 flush + 进度行）→ 一个 md → 摘要
     * std: STD-004 | RFC 2119/8174 | 默认不限量、不得静默截断、串行、单文件；进度过滤在全量枚举结果上算
     * std: STD-041 | 数据兼容 | 进度 key/schema 不变（旧进度可直接续跑）；douyin:seen 为新增 key，旧代码忽略
     */
    async function captureDouyinCollection(input) {
      if (!DOUYIN) throw new Error('lib/douyin.js 没加载（它必须先于 lib/host-chrome.js 引入）。');
      // limit 专用夹取（AC1 / STD-032）：缺省 / null / '' / NaN / 非数字串 → 0（不限）；
      // <=0（含 0 / 负数 / floor 后为 0 的小数）→ 0（不限）；>0 夹 1..500。
      // 不得复用 clampInt：它会把 0 夹成 min=1，把「不限」变成「只抓 1 条」。
      const rawLimit = input && input.limit;
      const limit = (() => {
        if (rawLimit === undefined || rawLimit === null || rawLimit === '') return 0;
        const n = Number(rawLimit);
        if (!Number.isFinite(n)) return 0;
        const f = Math.floor(n);
        return f <= 0 ? 0 : Math.min(500, f);
      })();
      const intervalMs = clampInt(input && input.intervalMs, 1500, 60000, 2500); // 0 仍夹 1500（与 limit 不同口径）
      // 布尔入参走 boolFlag：字符串 "false" 不得被 `!!` 当成 true（reset/forgetSeen 都是破坏性操作）
      const reset = boolFlag(input && input.reset);
      const forgetSeen = boolFlag(input && input.forgetSeen);
      const dedupeOff = String((input && input.dedupe) || '').trim().toLowerCase() === 'off';
      // AC2：合集 OCR 只认显式 true（不适用 auto，AC2.4）；字符串 "true" 不开
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 严格 === true，禁止 truthy 兜底
      const ocrOn = !!input && input.ocr === true;

      const listUrl = await resolveDouyinListUrl(input);
      const store = collectionStorage();

      let active = await pickDouyinListTab(listUrl);
      try {
        // 1) 去重索引：forgetSeen 先清（只清索引、不碰进度）；dedupe:"off" 不读不写不参与过滤
        if (forgetSeen) await clearSeenIndex();
        let seen = dedupeOff ? {} : ((await readSeenIndex()) || {});
        let seenDirty = false;
        let indexSaved = true;
        // 每 10 条 + 收尾（含熔断/异常）flush：失败的窗口最多 9 条，后果是下次重抓（幂等），不是漏抓
        const flushSeen = async () => {
          if (dedupeOff || !seenDirty) return;
          if (await writeSeenIndex(DOUYIN.pruneSeen(seen, SEEN_MAX))) seenDirty = false;
          else indexSaved = false;
        };

        // 2) 枚举（隔离世界，只读 DOM）：maxScroll 0 = 不限轮次、limit 0 = 不限条数 → 一直滚到列表到底
        const got = await callTab(PAGE.douyinListIds, [0, { limit: 0 }], active.tabId);
        const rawIds = got && Array.isArray(got.ids) ? got.ids : [];
        if (!rawIds.length) {
          return [
            `${COLLECTION_DROP_MSG}（页面上没有 a[href*="/video/"] 的链接）。`,
            `枚举结果：${(got && got.reason) || '页面上没有作品链接'}（扫描 ${(got && got.scanned) || 0} 轮）`,
            '请先把列表滚动加载出来，或确认这是收藏夹 / 合集 / 主页作品列表页（单个作品页不能批量）。',
          ].join('\n');
        }

        // 3) 全量归一（去重保序、不截断）：limit 只约束本次批次，不约束枚举
        const full = DOUYIN.normalizeListIdsAll(rawIds);
        if (!full.length) {
          // AC3：原串非空但没有合法 id —— 不得说成「全部已完成」
          return [
            '没有从这个列表里枚举到作品（页面还没加载完或不是作品列表页）',
            `枚举结果：${(got && got.reason) || '页面上的链接里没有作品 id'}（扫描 ${(got && got.scanned) || 0} 轮，原串 ${rawIds.length} 条）`,
            '请先把列表滚动加载出来，或确认这是收藏夹 / 合集 / 主页作品列表页（单个作品页不能批量）。',
          ].join('\n');
        }

        // 4) 全局去重：在全量枚举结果上过滤（不是先切片再过滤）
        const filtered = dedupeOff ? { kept: full.slice(), skipped: 0 } : DOUYIN.filterSeen(full, seen);
        const dupSkipped = filtered.skipped;

        // 5) 进度：reset 只清当前列表（不动 douyin:seen）；只记成功 id（失败的下次重试）
        const key = DOUYIN.collectionKey(listUrl);
        if (reset && key) await removeCollectionProgress(key);
        let progress = key ? await readCollectionProgress(key) : null;
        const pendingAll = DOUYIN.pendingIds(filtered.kept, progress);
        const progressSkipped = filtered.kept.length - pendingAll.length;
        if (!pendingAll.length) {
          return [
            `全部已完成：这个列表的 ${full.length} 条作品都已经收进合集（跳过重复 ${dupSkipped} 条 · 跳过已完成 ${progressSkipped} 条 · 进度 ${key || '未保存'}）。`,
            '想重新抓一遍请传 reset:true；想让已收录的作品重新参与去重请传 forgetSeen:true',
          ].join('\n');
        }

        // 6) 本批：limit 只约束「本次抓多少条」，0 = 不限（全部）
        const batch = limit > 0 ? pendingAll.slice(0, limit) : pendingAll;
        const notCovered = pendingAll.length - batch.length;

        // 7) 串行逐条：只调 captureDouyin（不新写抓取/身份逻辑）
        const items = [];
        const failures = [];
        let stopReason = '';
        let consecutive = 0;
        let tried = 0;
        try {
          for (let i = 0; i < batch.length; i++) {
            const id = batch[i];
            const t0 = Date.now();
            tried++;
            try {
              const one = await captureDouyin({ url: 'https://www.douyin.com/video/' + id });
              // AC2.3：逐条 OCR 仅在显式 ocr:true 时请求；resolveOcr 内部已 catch，这里不再包 try/catch
              // （OCR 失败是「增强失败」，不进 failures，不中断批量）
              // std: STD-046 | 项目既有约定（分层）| 判定/文案/渲染都在纯函数层，host 只传归一对象
              const itemOcr = ocrOn
                ? await resolveOcr({ ocr: true, ocrMaxFrames: input && input.ocrMaxFrames }, one)
                : null;
              items.push({ info: one.info, comments: one.comments, commentsReason: one.commentsReason, ocr: itemOcr || undefined });
              consecutive = 0;
              if (key && store) {
                progress = DOUYIN.mergeProgress(progress, [id], { url: listUrl, at: new Date().toISOString() });
                await writeCollectionProgress(key, progress);
              }
              // 只记成功：失败条目不进索引（下次会重试），保住「不漏抓」
              if (!dedupeOff) {
                const info = (one && one.info) || {};
                seen = DOUYIN.mergeSeen(seen, [{
                  id,
                  title: info.title || '',
                  fetchedAt: new Date().toISOString(),
                  listKey: key || '',
                }]);
                seenDirty = true;
              }
            } catch (e) {
              const msg = String((e && e.message) || e);
              failures.push({ id, error: msg });
              consecutive++;
              const st = DOUYIN.breakerState(consecutive, msg);
              if (st.stop) { stopReason = st.reason || ''; break; }
            }
            // 每处理 10 条：flush 索引 + 一行进度（最后不足 10 的余数由最终摘要承担）
            // std: STD-039 | Chrome storage API（MV3）| 每 10 条落一次盘，别逐条写放大
            if (tried % 10 === 0) {
              await flushSeen();
              onLog({
                type: 'notice',
                level: 'info',
                text: `合集进度 已处理 ${tried}/${batch.length} · 成功 ${items.length} · 失败 ${failures.length}` +
                  ` · 跳过 ${dupSkipped + progressSkipped} · 重复 ${dupSkipped}`,
              });
            }
            if (i < batch.length - 1) {
              const used = Date.now() - t0;
              if (used < intervalMs) await sleep(intervalMs - used);
            }
          }
        } finally {
          await flushSeen(); // 熔断 / 异常也要把已成功的 id 落盘
        }
        const untried = Math.max(0, batch.length - tried);

        // 8) 只出一个 md（循环内绝不 saveNote）
        const doc = DOUYIN.buildCollection({
          items,
          failures,
          url: listUrl,
          fetchedAt: '',
          source: 'douyin-collection',
          stopReason,
          untried,
          skippedDuplicates: dupSkipped,
        });
        // 自动入库（AC3）：合集同样是一次下载 + 一次入库（id 由文件名派生，同名合集覆盖写）
        // std: STD-109 | PIPL 2021（最小必要）| 只存本机 IndexedDB，不上传、不联网
        const persisted = await persistNote(doc.md, doc.fileName, {
          source: 'douyin',
          folder: input && input.folder,
          tags: input && input.tags,
        });

        // 9) 摘要（行序固定，见 spec AC7；新增行只追加在尾部，不打乱既有行号）
        const out = [];
        out.push(`${saveNote ? `已保存合集：${doc.fileName}` : `合集已生成但未落盘（宿主没提供下载回调）：${doc.fileName}`}${noteSuffix(persisted)}`);
        out.push(`成功 ${doc.count} · 未完成 ${failures.length} · 跳过 ${progressSkipped} · 重复 ${dupSkipped} · 未尝试 ${untried}`);
        if (stopReason) out.push(`停止原因：${stopReason}`);
        const doneCount = progress && Array.isArray(progress.done) ? progress.done.length : 0;
        out.push(store && key ? `进度：${key}（已记 ${doneCount} 条）` : '进度：未保存进度（宿主没有 storage）');
        out.push(`本次范围：列表共 ${full.length} 条 · 已完成 ${progressSkipped} 条 · 重复 ${dupSkipped} 条 · 本次处理 ${batch.length} 条` +
          (notCovered > 0 ? ` · limit 外 ${notCovered} 条留待下次` : ''));
        out.push(`列表来源：${listUrl}`);
        if (stopReason) out.push(`前 3 条错误：${failures.slice(0, 3).map((f) => `${f.id}：${f.error}`).join('；')}`);
        if (dupSkipped > 0) out.push(`去重：跳过重复 ${dupSkipped} 条（douyin:seen，跨列表/跨次）`);
        if (!dedupeOff && !indexSaved) out.push('去重索引未保存（宿主 storage 不可用），本次仅进程内去重');
        // AC2.3：OCR 摘要只在显式开启时追加（末尾一行，既有行序/行号不变）
        if (ocrOn) {
          const okCount = items.filter((x) => x.ocr && x.ocr.ok === true && Array.isArray(x.ocr.segments) && x.ocr.segments.length > 0).length;
          out.push(`画面文字：${okCount}/${items.length} 条成功`);
        }
        return out.join('\n');
      } finally {
        if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
      }
    }

    /**
     * 多个单作品链接批量（R3）：解析 → 批内去重 → 断点过滤 → 串行 captureDouyinNote → 一份系列笔记。
     * 不变量：
     *  - 单条复用 captureDouyinNote（身份/评论/逐字稿/OCR 语义全部继承 douyin_note，这里不重复实现）；
     *  - 解析失败的链接进 failed（保留原始输入串），不中断；
     *  - 进度 { done: { [id]: title }, updatedAt } 写在本机 storage；reset 只清这一批；
     *  - 两条之间补足 intervalMs（下限 1500）；熔断才停，失败进「未完成」。
     * std: STD-004 | RFC 2119/8174 | 串行；单文件；失败不中断、不编造内容
     * std: STD-039 | Chrome Extensions storage API（MV3）| 读写 await + try/catch，缺失时降级为不保存进度
     * std: STD-040 | RFC 3339 | generatedAt / updatedAt 用 new Date().toISOString()（UTC）
     * std: STD-007 | PIPL 2021 最小必要 | 进度只存 awemeId + 标题 + 时间；不存登录态
     */
    async function captureDouyinBatch(input, ctx) {
      if (!DOUYIN) throw new Error('lib/douyin.js 没加载（它必须先于 lib/host-chrome.js 引入）。');
      const rawUrls = input && input.urls;
      // urls 运行期夹 1–50：只认非空字符串，超出截断（schema 子集不支持 minItems/maxItems）
      const list = (Array.isArray(rawUrls) ? rawUrls : [])
        .filter((u) => typeof u === 'string' && u.trim())
        .slice(0, 50);
      if (!list.length) throw new Error('一条都没成功：没有可处理的链接（urls 至少要有 1 条，共 0 条失败）');
      const intervalMs = clampInt(input && input.intervalMs, 1500, 60000, 2500);
      const reset = boolFlag(input && input.reset);

      // 1) 逐个解析；失败保留原始输入串，不中断
      const failed = [];
      const targets = [];
      const seenIds = new Set();
      let skipped = 0;
      for (const raw of list) {
        try {
          const target = await resolveDouyinUrl(raw);
          // 2) 按 awemeId 批内去重（计数 skipped）
          if (seenIds.has(target.awemeId)) { skipped++; continue; }
          seenIds.add(target.awemeId);
          targets.push({ awemeId: target.awemeId, url: target.url });
        } catch (err) {
          failed.push({ input: raw, reason: safeText((err && err.message) || err, 160) || '链接解析失败' });
        }
      }

      // 3) plan：只读清单（不取数 / 不转写 / 不落盘 / 不写进度，也不碰断点）
      //    放在断点处理之前：plan 绝不能因为 reset:true 把进度删掉。
      if (input && input.plan === true) {
        const reuseLabel = input.reuse === false ? 'false（全部重取）'
          : input.reuse === true ? 'true（复用完整的旧笔记）'
            : input.ocr === true ? 'auto（但本次 ocr:true，直接重跑不复用旧笔记、要的就是画面文字）'
              : 'auto（复用完整的旧笔记）';
        const out = [`计划：共 ${targets.length} 条（只读，未取数）` + (failed.length ? ` · 解析失败 ${failed.length} 条` : '')];
        for (let i = 0; i < targets.length; i++) {
          const t = targets[i];
          const found = await findReusableNote(t.awemeId);
          let verdict;
          if (found && found.ok === true) {
            const src = found.from === 'section' ? '合集分节' : '笔记';
            const when = cstDateTime(found.savedAt);
            // 图文作品没有逐字稿概念：plan 也要区分，别写成「逐字稿 0 段」让人以为缺东西
            verdict = found.type === 'image'
              ? `图文：可复用（无需逐字稿） · 旧笔记 ${when || '时间未知'} · 来源=${src}`
              : `可复用：逐字稿 ${found.segments} 段 · 旧笔记 ${when || '时间未知'} · 来源=${src}`;
          } else if (found && found.ok === false) {
            verdict = `旧笔记不完整（逐字稿 ${found.segments} 段${found.reason ? '：' + reuseReasonText(found.reason) : ''}）→ 需重取`;
          } else {
            verdict = '无旧笔记 → 需重取';
          }
          out.push(`- ${i + 1}. <${verdict}> ${t.url}`);
        }
        for (const f of failed) out.push(`- （解析失败）${f.input}：${f.reason}`);
        out.push('直接重跑（默认复用完整的）；全部重取传 reuse:false。');
        out.push(`（当前 reuse 设定：${reuseLabel}；plan 只读，不消费 reuse）`);
        return out.join('\n');
      }

      // 4) 断点：key 只由排序后的 id 派生；reset 先删再读
      const key = DOUYIN.batchKey(targets.map((t) => t.awemeId));
      if (reset && key) await removeCollectionProgress(key);
      const progress = key ? await readCollectionProgress(key) : null;
      const done = progress && progress.done && typeof progress.done === 'object' && !Array.isArray(progress.done)
        ? progress.done
        : {};
      const pending = targets.filter((t) => !Object.prototype.hasOwnProperty.call(done, t.awemeId));
      const doneSkipped = targets.length - pending.length;
      if (!pending.length) {
        // 全部已完成 ≠ 全部失败：不要落一份空合集，也不要用失败文案误导。
        // 但**断点只记「成功过」**（上次那条可能是素材笔记）→ 这里也不许写「已全部完成」。
        // 逐条只读核对完整度：findReusableNote 只读本机笔记库，零取数、零转写、零联网。
        // std: STD-004 | RFC 2119/8174 | MUST 先给完成度；MUST NOT 把「之前跑过」说成「全部完成」
        const canCheck = !!(DOUYIN && NOTES_STORE);
        let fullN = 0;
        let imageN = 0;
        let missingN = 0;
        if (canCheck) {
          for (const t of targets) {
            const found = await findReusableNote(t.awemeId);
            if (found && found.ok === true && found.type === 'image') imageN++;
            else if (found && found.ok === true) fullN++;
            else missingN++; // 没有旧笔记 / 旧笔记不完整 → 无法证明完整
          }
        }
        const out = [`这批 ${targets.length} 条之前都已收录（跳过的只是「跑过」，不代表内容完整）`];
        out.push(canCheck
          ? `完成度：完整 ${fullN} · 缺逐字稿 ${missingN} · 图文 ${imageN}（完整 = 逐字稿段数 > 0 或图文作品）`
          : '完成度：无法核对（本机笔记库不可用）');
        out.push(`跳过已完成 ${doneSkipped} 条 · 跳过重复 ${skipped} · 失败 ${failed.length}`);
        // 有缺（或核不了）就必须给可执行的下一步，不要说「都好了」
        if (!canCheck || missingN > 0) {
          out.push(canCheck
            ? `要补齐这 ${missingN} 条的逐字稿：传 reset:true 重跑这批（会重新取数/转写），或对单条用 douyin_transcript { url, record:true }。`
            : '要核对 / 补齐内容：传 reset:true 重跑这批（会重新取数/转写），或对单条用 douyin_transcript { url, record:true }。');
        }
        out.push('（断点：再跑一次会跳过已完成；reset:true 重来）');
        return out.join('\n');
      }

      // 5) 串行逐条：失败进 failed，熔断才停；有完整旧笔记且没传 reuse:false → 直接用旧的（不取数不转写）
      const parts = [];
      const stats = [];
      let consecutive = 0;
      let stopReason = '';
      let trOn = false;
      let ocrOn = false;
      let reusedCount = 0;
      // 只读本机旧笔记；显式 false = 全部重取。
      // auto（未传）时还有一条保险：用户显式要 ocr:true 说明这次就要画面文字，旧笔记通常没有 → 不复用。
      // std: STD-004 | RFC 2119/8174 | 不把「复用的素材」冒充「本次要求的产物」
      const reuseOn = input && input.reuse === true
        ? true
        : input && input.reuse === false ? false : !(input && input.ocr === true);
      const comments = input && input.comments;
      for (let i = 0; i < pending.length; i++) {
        const t = pending[i];
        const t0 = Date.now();
        // 旧笔记里的「不完整」原因：重取后如果仍是 0 段，要把这条线索带进原因里（B4）
        let staleNote = null;
        try {
          if (reuseOn) {
            const found = await findReusableNote(t.awemeId);
            if (found && found.ok === true) {
              const title = noteTitleOf(found.md) || (t.awemeId ? `抖音 ${t.awemeId}` : '抖音作品');
              const author = noteAuthorOf(found.md) || '未取到';
              parts.push({
                id: t.awemeId,
                url: t.url,
                title,
                author,
                md: addReuseBanner(found.md, found.savedAt),
              });
              // 复用条目也算「完整」（逐字稿段数 > 0），并计入 完成度 / frontmatter 口径；
              // ocr 用旧笔记里真实的画面文字段数（旧笔记有 ## 画面文字 就照实显示，不要写成 0）
              if (found.segments > 0) trOn = true;
              stats.push({
                tr: Math.max(0, Number(found.segments) || 0),
                ocr: Math.max(0, Number(found.ocr) || 0),
                trWhy: '',
                trSrc: 'reuse',
                reused: true,
                image: found.type === 'image',
              });
              reusedCount++;
              consecutive = 0;
              if (key) {
                done[t.awemeId] = title;
                await writeCollectionProgress(key, { done: Object.assign({}, done), updatedAt: new Date().toISOString() });
              }
              onLog({ type: 'notice', level: 'info', text: `批量 ${parts.length}/${pending.length} · ${title}（复用旧笔记）` });
              continue;
            }
            if (found && found.ok === false && found.reason) staleNote = found.reason;
          }
          const one = await captureDouyinNote({
            awemeId: t.awemeId,
            url: t.url,
            comments,
            transcript: input && input.transcript,
            ocr: input && input.ocr,
            ocrMaxFrames: input && input.ocrMaxFrames,
          }, ctx);
          const info = (one.got && one.got.info) || {};
          parts.push({
            id: t.awemeId,
            url: t.url,
            title: one.shortTitle,
            author: info.author || '',
            md: one.md,
          });
          // 6) 只按「实际请求过后端」判定（未配置 ≠ 已生成）
          if (one.tr && one.tr.requested === true && one.tr.unconfigured !== true) trOn = true;
          if (one.ocr && one.ocr.requested === true && one.ocr.unconfigured !== true) ocrOn = true;
          stats.push({
            tr: transcriptCount(one.tr),
            ocr: one.ocr && one.ocr.ok === true && Array.isArray(one.ocr.segments) ? one.ocr.segments.length : 0,
            // 可观测性（追加字段，不影响既有 tr/ocr 口径）：失败原因 + 播放地址来源
            trWhy: one.tr && one.tr.ok !== true && one.tr.requested === true && one.tr.unconfigured !== true
              ? safeText(one.tr.reason, 120) : '',
            trSrc: one.tr && one.tr.ok === true ? String(one.tr.source || '') : '',
            // 旧笔记找到过但不完整（B4）：0 段原因里要能看出来，且不被 60 字截断吃掉
            stale: staleNote ? reuseReasonText(staleNote) : '',
            // 图文作品没有逐字稿概念：单独计数，不许记成「缺逐字稿」
            image: !!(one.got && one.got.info && one.got.info.type === 'image'),
          });
          consecutive = 0;
          // 只记成功：失败的下次会重试（断点语义 = 只跳过已完成）
          if (key) {
            done[t.awemeId] = one.shortTitle;
            await writeCollectionProgress(key, { done: Object.assign({}, done), updatedAt: new Date().toISOString() });
          }
          onLog({ type: 'notice', level: 'info', text: `批量 ${parts.length}/${pending.length} · ${one.shortTitle}` });
        } catch (e) {
          const msg = String((e && e.message) || e);
          failed.push({ input: t.url, reason: safeText(msg, 160) || '未取到' });
          consecutive++;
          const st = DOUYIN.breakerState(consecutive, msg);
          if (st.stop) { stopReason = st.reason || ''; break; }
        }
        if (i < pending.length - 1) {
          const used = Date.now() - t0;
          if (used < intervalMs) await sleepFn(intervalMs - used);
        }
      }
      if (!parts.length) {
        throw new Error(`一条都没成功：${(failed[0] && failed[0].reason) || '未取到'}（共 ${failed.length} 条失败）`);
      }

      // 5+6) 组装：ocr 只写「本次真的请求过后端」的布尔值；transcript 只要文档里确有逐字稿（含复用）就是 true
      // 完成度三计数先算好：既喂给 buildBatchNote（写进文件 frontmatter + 正文完成度行），也用于下面摘要行（同一口径，不许两处算两遍）
      // 图文作品没有逐字稿概念 → 单独计「图文」，不许算进「缺逐字稿」（否则又是一次误报）
      // 复用旧笔记的条目 tr>0 → 计入 complete_count（它有逐字稿）
      const batchTitle = '抖音系列笔记';
      const imageCount = stats.filter((s) => s && s.image === true).length;
      const fullCount = stats.filter((s) => !(s && s.image === true) && (Number(s && s.tr) || 0) > 0).length;
      const missingCount = stats.length - fullCount - imageCount;
      const md = DOUYIN.buildBatchNote(parts, {
        title: batchTitle,
        generatedAt: new Date().toISOString(),
        failed,
        ocr: ocrOn,
        transcript: trOn,
        skipped,
        completeCount: fullCount,
        missingTranscriptCount: missingCount,
        imageItemCount: imageCount,
      });
      // 7) 文件名：用户给了就清洗用户的，否则「抖音系列笔记 - N条 - YYYY-MM-DD.md」
      const pad = (x) => String(x).padStart(2, '0');
      const now = new Date(nowFn());
      const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      const clean = sanitizeSaveFilename((input && input.filename) || `${batchTitle} - ${parts.length}条 - ${day}.md`);
      if (!clean.ok) throw new Error(clean.error);
      const persisted = await persistNote(md, clean.name, {
        title: batchTitle,
        type: 'collection',
        createdAt: nowFn(),
        source: 'douyin',
        folder: input && input.folder,
        tags: input && input.tags,
      });

      // 8) 摘要（行序固定，见 R3）：完成度行在「共 N 条」之前（A3 汇报口径）
      const out = [];
      out.push(`${saveNote ? `已保存：${clean.name}` : `笔记已生成但未落盘（宿主没提供下载回调）：${clean.name}`}${noteSuffix(persisted)}`);
      out.push(`完成度：完整 ${fullCount} · 缺逐字稿 ${missingCount} · 图文 ${imageCount} · 失败 ${failed.length}（完整 = 逐字稿段数 > 0；图文单独计数）`);
      out.push(`共 ${parts.length} 条 · 跳过重复 ${skipped} · 失败 ${failed.length} · 间隔 ${intervalMs}ms` +
        (stopReason ? ` · 已停止：${stopReason}` : '') +
        (reusedCount > 0 ? ` · 复用旧笔记 ${reusedCount} 条` : ''));
      parts.forEach((p, i) => {
        const st = stats[i] || { tr: 0, ocr: 0 };
        // 可观测性：0 段时带失败原因（前 60 字）+「旧笔记也不完整」，成功时带播放地址来源；既有字段顺序不变
        const trNote = st.tr > 0
          ? (st.trSrc ? `（${st.trSrc}）` : '')
          : ((st.trWhy || st.stale)
            ? `（未取到：${safeText(st.trWhy, 60)}${st.stale ? `；旧笔记也不完整：${st.stale}` : ''}）`
            : '');
        out.push(`- ${i + 1}. ${p.title} · 逐字稿 ${st.tr} 段${trNote} · 画面 ${st.ocr} 段${st.reused ? '（复用）' : ''}`);
      });
      if (failed.length) {
        out.push('');
        out.push('未完成：');
        for (const f of failed) out.push(`- ${f.input}：${f.reason}`);
      }
      // B4：复用了旧笔记就说清是哪来的、怎么全部重取（放在断点提示之前）
      if (reusedCount > 0) {
        out.push(`复用说明：这 ${reusedCount} 条直接用了本机已有笔记（逐字稿段数 > 0）；要全部重取传 reuse:false。`);
      }
      out.push('（断点：再跑一次会跳过已完成；reset:true 重来）');
      return out.join('\n');
    }

    /* ── 合集批量：B 站合集 / 系列 + YouTube 播放列表（spec AC1–AC6）──────────────
     * 与 captureDouyinCollection 同构：校验列表 URL → reset 只删进度 → 读 seen → 取/开标签页 →
     * 枚举 → 空枚举引导 → 全量归一 → 全局去重 → 进度过滤 → limit 批次 → 串行逐条（复用单作品链路）
     * → 每 10 条 flush seen + onLog → 一个 md → 固定行序摘要。
     * 只读：只 querySelectorAll 读 href + 赋值 scrollTop；不点击卡片、不点赞、不收藏、不订阅。
     * std: STD-004 | RFC 2119/8174 | 不得新写抓取/身份逻辑；默认不限量；单文件；进度过滤在全量结果上算
     * std: STD-039 | Chrome Extensions storage（MV3）| 读写 await + try/catch；失败降级为「未保存」
     * std: STD-040 | RFC 3339 | 进度/索引时间用 ISO UTC；文件名日期走东八区 cstDate
     * std: STD-007 | PIPL 2021 最小必要 | 只读公开列表链接；seen 只存 id/标题/时间/来源 key
     */

    /** 后台开一个静音列表页并等加载完（created=true，调用方 finally 关） */
    async function openListTabFor(url, timeoutMsg) {
      const t = await chrome.tabs.create({ url: String(url), active: false });
      await chrome.tabs.update(t.id, { muted: true }).catch(() => {});
      const loaded = await waitForLoad(t.id, 25000);
      if (!loaded || loaded.status !== 'complete') {
        await chrome.tabs.remove(t.id).catch(() => {});
        throw new Error(timeoutMsg);
      }
      return { tabId: t.id, created: true };
    }

    /** 复用「规范化后是同一个列表」的 B 站标签页；没有就后台开一个。用户自己开的页不关。 */
    async function biliPickListTab(url) {
      const want = BILIBILI.normListUrl(url);
      const found = await chrome.tabs
        .query({ url: ['https://space.bilibili.com/*'] })
        .catch(() => []);
      const exact = (found || []).find((t) => {
        if (!t || t.id == null || t.status !== 'complete' || t.discarded) return false;
        return !!want && BILIBILI.normListUrl(String(t.url || '')) === want;
      });
      if (exact) return { tabId: exact.id, created: false };
      return openListTabFor(url, BILIBILI.errorText('open-list-timeout'));
    }

    /** 复用「同一个播放列表」的 YouTube 标签页；没有就后台开一个。逐条抓取会复用这个页。 */
    async function ytPickListTab(url) {
      const want = VIDEO.playlistId(url);
      const found = await chrome.tabs
        .query({ url: ['https://www.youtube.com/*', 'https://m.youtube.com/*'] })
        .catch(() => []);
      const exact = (found || []).find((t) => {
        if (!t || t.id == null || t.status !== 'complete' || t.discarded) return false;
        return !!want && VIDEO.playlistId(String(t.url || '')) === want;
      });
      if (exact) return { tabId: exact.id, created: false };
      // 兜底打开规范列表页（入参可能是 watch 页，直接把 watch+list 的推荐区混进来）
      // std: STD-005 | OWASP ASVS 4.0.3 V5 | 打开的目标由已校验的 listId 重建，不透传入参原始 URL
      return openListTabFor(want ? 'https://www.youtube.com/playlist?list=' + want : url, VIDEO.errorText('open-list-timeout'));
    }

    /** 列表来源：url 给了就用（必须过 isListUrl）；没给取当前标签页 */
    async function resolveBiliListUrl(input) {
      const raw = String((input && input.url) || '').trim();
      let listUrl = raw;
      if (!listUrl) {
        const tabId = await currentTabId();
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab || !tab.url) throw new Error(BILIBILI.errorText('not-list'));
        listUrl = String(tab.url);
      }
      if (!BILIBILI.isListUrl(listUrl)) throw new Error(BILIBILI.errorText('not-list', listUrl.slice(0, 120)));
      return listUrl;
    }

    /** 列表来源：url 给了就用（必须过 isPlaylistUrl）；没给取当前标签页 */
    async function resolveYtListUrl(input) {
      const raw = String((input && input.url) || '').trim();
      let listUrl = raw;
      if (!listUrl) {
        const tabId = await currentTabId();
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab || !tab.url) throw new Error(VIDEO.errorText('not-playlist'));
        listUrl = String(tab.url);
      }
      if (!VIDEO.isPlaylistUrl(listUrl)) throw new Error(VIDEO.errorText('not-playlist', listUrl.slice(0, 120)));
      return listUrl;
    }

    /** B 站合集 / 系列批量主流水线（顺序不可乱） */
    async function captureBiliCollection(input, ctx) {
      if (!BILIBILI) throw new Error('lib/bilibili.js 没加载（它必须先于 lib/host-chrome.js 引入）。');
      const limit = clampLimit(input && input.limit);
      const intervalMs = clampInt(input && input.intervalMs, 1500, 60000, 2500);
      const reset = boolFlag(input && input.reset);
      const listUrl = await resolveBiliListUrl(input);
      const key = BILIBILI.collectionKey(listUrl);
      const store = collectionStorage();
      let active = await biliPickListTab(listUrl);
      try {
        let seen = (await readSeenIndex(BILI_SEEN_KEY)) || {};
        let seenDirty = false;
        let indexSaved = true;
        const flushSeen = async () => {
          if (!seenDirty) return;
          if (await writeSeenIndex(BILIBILI.pruneSeen(seen, SEEN_MAX), BILI_SEEN_KEY)) seenDirty = false;
          else indexSaved = false;
        };

        // 枚举（MAIN 世界，带回退）：maxScroll 0 = 不限轮次、limit 0 = 不限条数 → 滚到列表到底
        const got = await callBiliTab(PAGE.biliListIds, [0, { limit: 0 }], active.tabId);
        if (got && got.login) throw new Error(BILIBILI.errorText('list-login'));
        if (got && got.risk) throw new Error(BILIBILI.errorText('risk'));
        const rawIds = got && Array.isArray(got.ids) ? got.ids : [];
        if (!rawIds.length) {
          return [
            `${BILIBILI.errorText('list-empty')}`,
            `枚举结果：${(got && got.reason) || '页面上没有作品链接'}（扫描 ${(got && got.scanned) || 0} 轮）`,
            '请先把合集页滚动加载出来，或确认这是合集 / 系列页（单个视频页不能批量）。',
          ].join('\n');
        }

        // 全量归一（去重保序、不截断）：limit 只约束本次批次，不约束枚举
        const full = BILIBILI.normalizeListIdsAll(rawIds);
        if (!full.length) {
          return [
            '没有从这个列表里枚举到作品（页面还没加载完或不是合集页）',
            `枚举结果：${(got && got.reason) || '页面上的链接里没有 BV 号'}（扫描 ${(got && got.scanned) || 0} 轮，原串 ${rawIds.length} 条）`,
            '请先把合集页滚动加载出来，或确认这是合集 / 系列页（单个视频页不能批量）。',
          ].join('\n');
        }

        // 全局去重（在全量枚举结果上过滤）× 进度（reset 只清当前列表，不动 bili:seen）
        const filtered = BILIBILI.filterSeen(full, seen);
        const dupSkipped = filtered.skipped;
        if (reset && key) await removeCollectionProgress(key);
        let progress = key ? await readCollectionProgress(key) : null;
        const pendingAll = BILIBILI.pendingIds(filtered.kept, progress);
        const progressSkipped = filtered.kept.length - pendingAll.length;
        if (!pendingAll.length) {
          return [
            `全部已完成：这个列表的 ${full.length} 条作品都已经收进合集（跳过重复 ${dupSkipped} 条 · 跳过已完成 ${progressSkipped} 条 · 进度 ${key || '未保存'}）。`,
            '想重新抓一遍请传 reset:true',
          ].join('\n');
        }

        const batch = limit > 0 ? pendingAll.slice(0, limit) : pendingAll;
        const notCovered = pendingAll.length - batch.length;
        const items = [];
        const failures = [];
        let stopReason = '';
        let consecutive = 0;
        let tried = 0;
        try {
          for (let i = 0; i < batch.length; i++) {
            const id = batch[i];
            const t0 = Date.now();
            tried++;
            try {
              const one = await biliCapture({ url: 'https://www.bilibili.com/video/' + id, comments: 1 });
              // 逐字稿 auto（配了后端才请求）；画面 OCR 合集恒关（A2）
              const tr = await resolveBiliTranscript({}, one, ctx);
              const ocr = await resolveBiliOcr({ ocr: false }, one, ctx);
              items.push({
                info: one.info,
                comments: one.comments,
                commentsReason: one.commentsReason,
                transcript: tr || undefined,
                ocr: ocr || undefined,
              });
              consecutive = 0;
              if (key && store) {
                progress = BILIBILI.mergeProgress(progress, [id], { url: listUrl, at: new Date().toISOString() });
                await writeCollectionProgress(key, progress);
              }
              seen = BILIBILI.mergeSeen(seen, [{
                id,
                title: (one.info && one.info.title) || '',
                fetchedAt: new Date().toISOString(),
                listKey: key || '',
              }]);
              seenDirty = true;
            } catch (e) {
              const msg = String((e && e.message) || e);
              failures.push({ id, error: msg });
              consecutive++;
              const st = BILIBILI.breakerState(consecutive, msg);
              if (st.stop) { stopReason = st.reason || ''; break; }
            }
            if (tried % 10 === 0) {
              await flushSeen();
              onLog({
                type: 'notice',
                level: 'info',
                text: `合集进度 已处理 ${tried}/${batch.length} · 成功 ${items.length} · 失败 ${failures.length}` +
                  ` · 跳过 ${dupSkipped + progressSkipped} · 重复 ${dupSkipped}`,
              });
            }
            if (i < batch.length - 1) {
              const used = Date.now() - t0;
              if (used < intervalMs) await sleepFn(intervalMs - used);
            }
          }
        } finally {
          await flushSeen();
        }
        const untried = Math.max(0, batch.length - tried);

        const doc = BILIBILI.buildCollection({
          items,
          failures,
          url: listUrl,
          fetchedAt: '',
          source: 'bilibili-collection',
          stopReason,
          untried,
          skippedDuplicates: dupSkipped,
        });
        const persisted = await persistNote(doc.md, doc.fileName, {
          source: 'bilibili',
          folder: input && input.folder,
          tags: input && input.tags,
        });

        // 摘要（行序固定，spec §3.4；新增行只追加在尾部）
        const out = [];
        out.push(`${saveNote ? `已保存合集：${doc.fileName}` : `合集已生成但未落盘（宿主没提供下载回调）：${doc.fileName}`}${noteSuffix(persisted)}`);
        out.push(`成功 ${doc.count} · 未完成 ${failures.length} · 跳过 ${progressSkipped} · 重复 ${dupSkipped} · 未尝试 ${untried}`);
        if (stopReason) out.push(`停止原因：${stopReason}`);
        const doneCount = progress && Array.isArray(progress.done) ? progress.done.length : 0;
        out.push(store && key ? `进度：${key}（已记 ${doneCount} 条）` : '进度：未保存进度（宿主没有 storage）');
        out.push(`本次范围：列表共 ${full.length} 条 · 已完成 ${progressSkipped} 条 · 重复 ${dupSkipped} 条 · 本次处理 ${batch.length} 条` +
          (notCovered > 0 ? ` · limit 外 ${notCovered} 条留待下次` : ''));
        out.push(`列表来源：${listUrl}`);
        if (stopReason) out.push(`前 3 条错误：${failures.slice(0, 3).map((f) => `${f.id}：${f.error}`).join('；')}`);
        if (dupSkipped > 0) out.push(`去重：跳过重复 ${dupSkipped} 条（bili:seen，跨列表/跨次）`);
        if (!indexSaved) out.push('去重索引未保存（宿主 storage 不可用），本次仅进程内去重');
        return out.join('\n');
      } finally {
        if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
      }
    }

    /** YouTube 播放列表批量主流水线（顺序不可乱；字幕优先、无字幕走 ASR，OCR 恒关） */
    async function captureYouTubeCollection(input, ctx) {
      if (!VIDEO) throw new Error('lib/video.js 没加载（它必须先于 lib/host-chrome.js 引入）。');
      const limit = clampLimit(input && input.limit);
      const intervalMs = clampInt(input && input.intervalMs, 1500, 60000, 2500);
      const reset = boolFlag(input && input.reset);
      const listUrl = await resolveYtListUrl(input);
      const key = VIDEO.collectionKey(listUrl);
      const want = VIDEO.playlistId(listUrl);
      const store = collectionStorage();
      let active = await ytPickListTab(listUrl);
      try {
        let seen = (await readSeenIndex(YT_SEEN_KEY)) || {};
        let seenDirty = false;
        let indexSaved = true;
        const flushSeen = async () => {
          if (!seenDirty) return;
          if (await writeSeenIndex(VIDEO.pruneSeen(seen, SEEN_MAX), YT_SEEN_KEY)) seenDirty = false;
          else indexSaved = false;
        };

        const got = await callTab(PAGE.youtubePlaylistIds, [0, { limit: 0 }], active.tabId);
        if (got && got.login) throw new Error(VIDEO.errorText('list-login'));
        if (got && got.risk) throw new Error(VIDEO.errorText('risk'));
        // 列表身份闸门：必须在空判断与归一之前（身份不一致优先报「不匹配」，不重试、不落盘）
        // std: STD-005 | OWASP ASVS 4.0.3 V5 | fail-closed：证据不足/不一致一律停止
        // std: STD-004 | RFC 2119/8174 | MUST NOT 混入其它列表的视频
        const match = VIDEO.listMatch(want, got && got.listId, got && got.listIds);
        if (!match.ok) {
          throw new Error(VIDEO.errorText('list-mismatch', `期望 ${want || '（链接里没有 list）'}，页面 ${match.got || '未知'}`));
        }
        const rawIds = got && Array.isArray(got.ids) ? got.ids : [];
        if (!rawIds.length) {
          return [
            `${VIDEO.errorText('playlist-empty')}`,
            `枚举结果：${(got && got.reason) || '页面上没有视频链接'}（扫描 ${(got && got.scanned) || 0} 轮）`,
            '请先把播放列表滚动加载出来，或确认这是播放列表页（单个视频不能批量）。',
          ].join('\n');
        }

        const full = VIDEO.normalizeListIdsAll(rawIds);
        if (!full.length) {
          return [
            '没有从这个播放列表里枚举到视频（页面还没加载完或不是播放列表页）',
            `枚举结果：${(got && got.reason) || '页面上的链接里没有视频 id'}（扫描 ${(got && got.scanned) || 0} 轮，原串 ${rawIds.length} 条）`,
            '请先把播放列表滚动加载出来，或确认这是播放列表页（单个视频不能批量）。',
          ].join('\n');
        }

        const filtered = VIDEO.filterSeen(full, seen);
        const dupSkipped = filtered.skipped;
        if (reset && key) await removeCollectionProgress(key);
        let progress = key ? await readCollectionProgress(key) : null;
        const pendingAll = VIDEO.pendingIds(filtered.kept, progress);
        const progressSkipped = filtered.kept.length - pendingAll.length;
        if (!pendingAll.length) {
          return [
            `全部已完成：这个播放列表的 ${full.length} 条视频都已经收进合集（跳过重复 ${dupSkipped} 条 · 跳过已完成 ${progressSkipped} 条 · 进度 ${key || '未保存'}）。`,
            '想重新抓一遍请传 reset:true',
          ].join('\n');
        }

        const batch = limit > 0 ? pendingAll.slice(0, limit) : pendingAll;
        const notCovered = pendingAll.length - batch.length;
        const items = [];
        const failures = [];
        let stopReason = '';
        let consecutive = 0;
        let tried = 0;
        try {
          for (let i = 0; i < batch.length; i++) {
            const id = batch[i];
            const t0 = Date.now();
            tried++;
            try {
              // 字幕优先（复用单视频链路）；无字幕才走 ASR（auto）
              const cap = await captureYouTube({ url: 'https://www.youtube.com/watch?v=' + id, lang: 'auto' });
              const hasCaption = !!(cap && cap.segments && cap.segments.length);
              // 合集显式关闭上传兜底（D4）：批量场景不静默外发 60MB/条的音频
              // std: STD-163 | PIPL 2021 最小必要 | 只在用户显式单条调用时才上传
              const tr = hasCaption ? null : await resolveYouTubeTranscript({ uploadFallback: false }, cap, ctx);
              const ocr = await resolveYouTubeOcr({ ocr: false }, cap, ctx);
              items.push({
                video: {
                  videoId: cap.videoId,
                  title: cap.title,
                  channel: cap.channel,
                  durationText: cap.durationText,
                  uploadDate: cap.uploadDate,
                  description: cap.description,
                },
                caption: hasCaption
                  ? {
                    lang: (cap.picked && cap.picked.track && cap.picked.track.lang) || '',
                    kind: cap.captionType || 'manual',
                    count: cap.segments.length,
                    segments: cap.segments, // 原样透传，纯函数层负责归一/裁剪（AC1）
                  }
                  : null,
                transcript: tr || undefined,
                ocr: ocr || undefined,
              });
              consecutive = 0;
              if (key && store) {
                progress = VIDEO.mergeProgress(progress, [id], { url: listUrl, at: new Date().toISOString() });
                await writeCollectionProgress(key, progress);
              }
              seen = VIDEO.mergeSeen(seen, [{
                id,
                title: cap.title || '',
                fetchedAt: new Date().toISOString(),
                listKey: key || '',
              }]);
              seenDirty = true;
            } catch (e) {
              const msg = String((e && e.message) || e);
              failures.push({ id, error: msg });
              consecutive++;
              const st = VIDEO.breakerState(consecutive, msg);
              if (st.stop) { stopReason = st.reason || ''; break; }
            }
            if (tried % 10 === 0) {
              await flushSeen();
              onLog({
                type: 'notice',
                level: 'info',
                text: `合集进度 已处理 ${tried}/${batch.length} · 成功 ${items.length} · 失败 ${failures.length}` +
                  ` · 跳过 ${dupSkipped + progressSkipped} · 重复 ${dupSkipped}`,
              });
            }
            if (i < batch.length - 1) {
              const used = Date.now() - t0;
              if (used < intervalMs) await sleepFn(intervalMs - used);
            }
          }
        } finally {
          await flushSeen();
        }
        const untried = Math.max(0, batch.length - tried);

        const doc = VIDEO.buildCollection({
          items,
          failures,
          url: listUrl,
          fetchedAt: '',
          source: 'youtube-playlist',
          stopReason,
          untried,
          skippedDuplicates: dupSkipped,
        });
        const persisted = await persistNote(doc.md, doc.fileName, {
          source: 'youtube',
          folder: input && input.folder,
          tags: input && input.tags,
        });

        const out = [];
        out.push(`${saveNote ? `已保存合集：${doc.fileName}` : `合集已生成但未落盘（宿主没提供下载回调）：${doc.fileName}`}${noteSuffix(persisted)}`);
        out.push(`成功 ${doc.count} · 未完成 ${failures.length} · 跳过 ${progressSkipped} · 重复 ${dupSkipped} · 未尝试 ${untried}`);
        if (stopReason) out.push(`停止原因：${stopReason}`);
        const doneCount = progress && Array.isArray(progress.done) ? progress.done.length : 0;
        out.push(store && key ? `进度：${key}（已记 ${doneCount} 条）` : '进度：未保存进度（宿主没有 storage）');
        out.push(`本次范围：列表共 ${full.length} 条 · 已完成 ${progressSkipped} 条 · 重复 ${dupSkipped} 条 · 本次处理 ${batch.length} 条` +
          (notCovered > 0 ? ` · limit 外 ${notCovered} 条留待下次` : ''));
        out.push(`列表来源：${listUrl}`);
        if (stopReason) out.push(`前 3 条错误：${failures.slice(0, 3).map((f) => `${f.id}：${f.error}`).join('；')}`);
        if (dupSkipped > 0) out.push(`去重：跳过重复 ${dupSkipped} 条（youtube:seen，跨列表/跨次）`);
        if (!indexSaved) out.push('去重索引未保存（宿主 storage 不可用），本次仅进程内去重');
        return out.join('\n');
      } finally {
        if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
      }
    }

    /** douyin_info 的纯文本报告（标题/作者/类型/数据/话题/文案/逐字稿/评论；mode=debug 附探测摘要） */
    function formatDouyinInfo(got, tr) {
      const i = got.info || {};
      const st = i.stats || {};
      // 平台没给数据时写「未取到」而不是 0（F-V3：0 是"平台确实 0 赞"，会把未知当事实）
      const known = i.statsKnown !== false;
      // verify F1：逐项判定——只解析到部分统计时，缺的项也必须写「未取到」，不能写 0
      // std: STD-004 | RFC 2119/8174 | 未知统计 MUST NOT 写 0；三态（有值 / 0 / 未取到）在报告里逐项可见
      const found = i.statsFound && typeof i.statsFound === 'object' ? i.statsFound : null;
      const cnt = (k) => ((known && (!found || found[k] !== false)) ? DOUYIN.formatCount(st[k]) : '未取到');
      const partial = known && !!found && ['play', 'digg', 'comment', 'collect', 'share'].some((k) => found[k] === false);
      const lines = [];
      const title = String(i.title || '').replace(/\s+/g, ' ').trim();
      lines.push(`文案：${title ? title.slice(0, 300) : '（无文案）'}`);
      lines.push(`作者：${i.author || '未取到'}${i.authorId ? '（' + i.authorId + '）' : ''}`);
      lines.push(
        `类型：${i.type === 'image' ? '图文' : '视频'}` +
        `${i.createTime ? ' · 发布：' + i.createTime : ''}` +
        `${i.musicTitle ? ' · 音乐：' + i.musicTitle : ''}`
      );
      lines.push(
        `数据：播放 ${cnt('play')} · 点赞 ${cnt('digg')} · ` +
        `评论 ${cnt('comment')} · 收藏 ${cnt('collect')} · 分享 ${cnt('share')}` +
        (!known ? '（页面没有提供互动数据：这是「未取到」，不是 0）'
          : partial ? '（页面只提供了部分互动数据：标「未取到」的项不是 0）' : '')
      );
      if (i.tags && i.tags.length) lines.push(`话题：${i.tags.map((t) => '#' + t).join(' ')}`);
      // 有封面就多一行（只多展示，不删既有行）；图片块放宽到 images.length，视频的封面图也可见
      if (i.cover) lines.push(`封面：${i.cover}`);
      if (i.images && i.images.length) {
        lines.push(`图片（${i.images.length} 张）：`);
        i.images.slice(0, 20).forEach((u, n) => lines.push(`  ${n + 1}. ${u}`));
      }
      lines.push('', '文案全文：', i.title || '（无文案）');
      lines.push('');
      // 逐字稿块（spec §3.1）：强制关（tr=null）不追加任何内容，输出与旧版逐字节一致
      // std: STD-046 | 项目既有约定（HANDOFF §3.1）| 中文文案来自纯函数层（NOTICE / errorText），host 不手抄
      if (tr) {
        const segs = tr.ok ? DOUYIN.normalizeSegments(tr.segments) : [];
        if (tr.unconfigured) {
          lines.push(DOUYIN.TRANSCRIPT_UNCONFIGURED_NOTE);
        } else if (segs.length) {
          lines.push(`逐字稿（${segs.length} 段，语言 ${String(tr.language || '').trim() || '未知'}）：`);
          for (const line of DOUYIN.transcriptLines(segs)) lines.push(line);
        } else {
          const why = safeText(tr.reason, 200)
            || (tr.ok ? DOUYIN.errorText('transcript-empty') : DOUYIN.errorText('transcript-failed'));
          lines.push(`逐字稿未取到：${why}`);
        }
        lines.push('');
      }
      if (got.comments.length) {
        lines.push(`评论（${got.comments.length} 条，来自页面公开评论）：`);
        for (const c of got.comments) {
          const who = String(c.author || '匿名').replace(/\s+/g, ' ').slice(0, 40);
          const like = c.likes ? `（赞 ${DOUYIN.formatCount(c.likes)}）` : '';
          lines.push(`- ${who}${like}：${String(c.text).replace(/\s+/g, ' ').slice(0, 400)}`);
        }
      } else {
        lines.push(`评论：0 条（原因：${got.commentsReason || '未取到'}）`);
      }
      lines.push('', `来源：${got.url}`);
      if (got.debug) lines.push('', 'debug：' + JSON.stringify(got.debug).slice(0, 1500));
      return lines.join('\n');
    }

    // 会把「按 id 操作元素」落到页面上的工具，才需要门禁；快照/滚动/标签页管理不需要
    const GATED_TOOLS = new Set(['browser_click', 'browser_double_click', 'browser_drag', 'browser_type', 'browser_press_key']);
    const LEVEL_RANK = { read: 0, submit: 1, payment: 2, forbidden: 3 };

    /** 工具执行前门禁：只看元素元信息 + 站点规则，不看模型说什么 */
    async function authorize(toolUse) {
      // 页面同源写请求 / 页面脚本执行没有元素 id，单列判定（先于 GATED_TOOLS）
      const name0 = toolUse && toolUse.name;
      const input0 = (toolUse && toolUse.input) || {};
      if (name0 === 'page_request') {
        const m = String(input0.method || 'GET').toUpperCase();
        if (m !== 'GET' && m !== 'HEAD') {
          let host = '';
          try {
            const tab = await chrome.tabs.get(await currentTabId());
            host = tab && tab.url ? new URL(tab.url).hostname : '';
          } catch (_) {}
          const rule = getSiteRule(host);
          const tier = getTier();
          if (rule === 'block') {
            const note = `站点规则禁止向该域名提交请求：${host}`;
            onLog({ type: 'notice', level: 'warn', text: note });
            return { allow: false, note };
          }
          if (tier === 'auto') return { allow: true, note: `自动档放行 · 提交类请求 · ${host || '未知站点'}` };
          // 卡片上要能看出「提交的是什么」：以前 meta 只有 level/reason，UI 只能渲染成「点击 (无文字)」
          // std: STD-004 | RFC 2119/8174 | 确认卡片必须写清目标，不许拿无文字标签糊弄用户
          const meta = {
            level: 'submit',
            reason: '向页面同源接口提交请求',
            host, tier, rule,
            tag: '接口',
            label: safeText(String(input0.method).toUpperCase() + ' ' + String(input0.url || ''), 80),
          };
          if (tier === 'strict') {
            const ok = await requestApproval(toolUse, meta);
            return ok
              ? { allow: true, note: `用户已确认 · 提交类请求 · ${host || '未知站点'}` }
              : { allow: false, note: `用户拒绝 · 提交类请求 · ${host || '未知站点'}` };
          }
          if (rule === 'allow') return { allow: true, note: `站点规则放行 · 提交类请求 · ${host}` };
          const ok = await requestApproval(toolUse, meta);
          return ok
            ? { allow: true, note: `用户已确认 · 提交类请求 · ${host || '未知站点'}` }
            : { allow: false, note: `用户拒绝 · 提交类请求 · ${host || '未知站点'}` };
        }
      }
      if (name0 === 'devtools_eval') {
        let host = '';
        try {
          const tab = await chrome.tabs.get(await currentTabId());
          host = tab && tab.url ? new URL(tab.url).hostname : '';
        } catch (_) {}
        const rule = getSiteRule(host);
        const tier = getTier();
        if (rule === 'block') {
          const note = `站点规则禁止在该域名执行页面脚本：${host}`;
          onLog({ type: 'notice', level: 'warn', text: note });
          return { allow: false, note };
        }
        // 与「提交类」同口径（2026-12-14 修）：以前这里**无条件**弹卡，用户明明把档位设成
        // 「自动」仍被每次 devtools_eval 打断，而且卡片还错写成「点击 (无文字)」。
        // std: STD-004 | RFC 2119/8174 | 档位语义必须一致：自动放行 / 严格必问 / 标准看站点规则
        const meta = {
          level: 'submit',
          reason: '在页面里执行脚本',
          host, tier, rule,
          tag: '页面脚本',
          label: safeText(input0.expression, 80) || '(空表达式)',
        };
        if (tier === 'auto') return { allow: true, note: `自动档放行 · 页面脚本执行 · ${host || '未知站点'}` };
        if (tier === 'strict') {
          const ok = await requestApproval(toolUse, meta);
          return ok
            ? { allow: true, note: `用户已确认 · 页面脚本执行 · ${host || '未知站点'}` }
            : { allow: false, note: '用户拒绝 · 页面脚本执行' };
        }
        if (rule === 'allow') return { allow: true, note: `站点规则放行 · 页面脚本执行 · ${host}` };
        const ok = await requestApproval(toolUse, meta);
        return ok
          ? { allow: true, note: `用户已确认 · 页面脚本执行 · ${host || '未知站点'}` }
          : { allow: false, note: '用户拒绝 · 页面脚本执行' };
      }
      if (!GATED_TOOLS.has(toolUse.name)) return true;
      const input = toolUse.input || {};
      const ids = [];
      if (toolUse.name === 'browser_drag') {
        // 拖拽同时看起点和终点：把元素拖进「删除」区域这类动作不能只看起点
        if (input.from) ids.push(input.from);
        if (input.to) ids.push(input.to);
      } else if (input.id) {
        ids.push(input.id);
      }
      // press_key 不带 id 时没有可判定的元素（发给当前焦点），按 read 放行
      // browser_mouse（右键/中键/长按/轨迹/滚轮）只改变悬停/菜单/画布状态，真正的危险动作在后续 click 上再拦
      if (!ids.length) return true;

      const tabId = await currentTabId();
      const metas = [];
      let why = '';
      let host = '';
      try {
        for (const id of ids) {
          const m = await callElement(PAGE.elementMeta, id, [], tabId);
          if (!m || !m.found) throw new Error((m && m.error) || '无法读取元素信息');
          metas.push(m);
        }
        const tab = await chrome.tabs.get(tabId);
        host = tab && tab.url ? new URL(tab.url).hostname : '';
      } catch (e) {
        why = String((e && e.message) || e);
      }

      const rule = getSiteRule(host);
      const tier = getTier();

      // 读不到元素元信息时不放行、也不弹卡 —— 直接拒绝并让模型重新快照
      // （弹卡让用户批准一个「(未知元素)」既没意义又可能卡住自动流程）
      if (why || !metas.length) {
        const why2 = why || '无法读取元素信息';
        onLog({ type: 'notice', level: 'warn', text: `未执行：${why2}` });
        // 失效类错误自己已经带了「请重新 snapshot」的指引，别在 note 里再说一遍
        const tail = /browser_snapshot/.test(why2) ? '' : '。请重新调用 browser_snapshot 拿最新 id 后重试。';
        return { allow: false, note: `未执行（${why2}）${tail}` };
      }

      // 多个元素（拖拽）时取更严的一档：例如拖进「删除」区域也会被识别成提交类
      let meta = metas[0];
      let level = 'read';
      let reason = '';
      for (const m of metas) {
        const c = classify(m);
        if (LEVEL_RANK[c.level] > LEVEL_RANK[level]) {
          level = c.level;
          reason = c.reason;
          meta = m;
        }
      }

      if (level === 'forbidden') {
        const note = `已拦截 · ${reason} · ${meta.label || meta.id || ids[0]} · 请用户手动操作`;
        onLog({ type: 'notice', level: 'warn', text: note });
        return { allow: false, note };
      }
      if (rule === 'block') {
        const note = `站点规则禁止操作该域名：${host}`;
        onLog({ type: 'notice', level: 'warn', text: note });
        return { allow: false, note };
      }
      if (level === 'read') return true;

      const ask = async (label) => {
        const ok = await requestApproval(toolUse, { ...meta, level, reason, host, tier, rule });
        return ok
          ? { allow: true, note: `用户已确认 · ${label} · ${host || '未知站点'}` }
          : { allow: false, note: `用户拒绝 · ${label} · ${host || '未知站点'}` };
      };

      // 支付类：任何档位、任何站点规则都必须人工确认
      if (level === 'payment') return await ask('支付/下单类');

      // 提交类：按档位
      if (tier === 'auto') return { allow: true, note: `自动档放行 · 提交类 · ${host || '未知站点'}` };
      if (tier === 'strict') return await ask('提交类');
      if (rule === 'allow') return { allow: true, note: `站点规则放行 · 提交类 · ${host}` };
      return await ask('提交类');
    }

    /* ── 后台任务（列表 / 分页取回 / 宿主保存 / 重试）──────────────────────────────
     * 后端是事实源：GET /v1/jobs 按当前 token 列任务；扩展不保存 jobId。
     * 保存结果在宿主侧拉全量 → 渲染 Markdown → persistNote，正文不进模型上下文。
     * std: STD-046 | 项目分层约定 | HTTP/保存编排在宿主，UI/工具只拿摘要
     * std: STD-058 | RFC 6750 | token 只进 Authorization 头，不进 URL / 返回 / 笔记 */
    function backendJobErrorText(status, detail) {
      const s = Number(status) || 0;
      if (s === 401 || s === 403) return '后端鉴权失败（401/403）：检查设置里的 token';
      if (s === 404) return '任务不存在或已过保留期（404）';
      if (s === 429) return '后端繁忙/限流（429）：稍后刷新';
      if (s >= 500) return '后端出错（HTTP ' + s + '）';
      if (s === 0) return '连不上后端（' + safeText(detail, 100) + '）';
      return '后端请求失败（HTTP ' + s + (detail ? ' ' + safeText(detail, 100) : '') + '）';
    }

    async function backendJobsRequest(path, spec) {
      const s = spec || {};
      const cfg = requireBackend();
      const headers = Object.assign(
        { authorization: 'Bearer ' + cfg.token },
        s.body != null ? { 'content-type': 'application/json' } : {}
      );
      const got = await fetchJson(cfg.base + path, {
        method: s.method || 'GET',
        headers: headers,
        body: s.body != null ? JSON.stringify(s.body) : undefined,
        signal: s.signal,
      }, 20000);
      return { cfg: cfg, got: got };
    }

    async function listBackendJobs(params) {
      const p = params || {};
      const q = [];
      if (p.status) q.push('status=' + encodeURIComponent(String(p.status)));
      if (p.kind) q.push('kind=' + encodeURIComponent(String(p.kind)));
      if (p.requestId) q.push('request_id=' + encodeURIComponent(String(p.requestId)));
      q.push('limit=' + encodeURIComponent(String(p.limit == null ? 50 : p.limit)));
      q.push('offset=' + encodeURIComponent(String(p.offset == null ? 0 : p.offset)));
      const res = await backendJobsRequest('/v1/jobs?' + q.join('&'), { signal: p.signal });
      const got = res.got;
      if (got.status === 404) {
        throw new Error('后端版本过旧：没有后台任务列表接口（/v1/jobs 404）。请升级 douyin-helper 后端。');
      }
      if (got.status !== 200) throw new Error(backendJobErrorText(got.status, got.detail));
      const body = got.json || {};
      return {
        jobs: Array.isArray(body.jobs) ? body.jobs : [],
        total: Number(body.total) || 0,
        limit: Number(body.limit) || 0,
        offset: Number(body.offset) || 0,
        has_more: body.has_more === true,
      };
    }

    async function getBackendJob(jobId, paging) {
      const id = String(jobId || '').trim();
      if (!id) throw new Error('缺少 jobId。');
      const p = paging || {};
      const q = [];
      if (p.segmentsOffset != null) q.push('segments_offset=' + encodeURIComponent(String(p.segmentsOffset)));
      if (p.segmentsLimit != null) q.push('segments_limit=' + encodeURIComponent(String(p.segmentsLimit)));
      const res = await backendJobsRequest(
        '/v1/jobs/' + encodeURIComponent(id) + (q.length ? '?' + q.join('&') : ''),
        { signal: p.signal }
      );
      const got = res.got;
      if (got.status === 404) throw new Error('任务不存在或已过保留期：' + id);
      if (got.status !== 200) throw new Error(backendJobErrorText(got.status, got.detail));
      return got.json || {};
    }

    /** 保存用：按后端分页接口拉完整结果（200 段/页），避免一次大响应；旧后端不支持分页时退回全量。 */
    async function getBackendJobFull(jobId, signal) {
      const first = await getBackendJob(jobId, { segmentsOffset: 0, segmentsLimit: 200, signal: signal });
      const part = first.result_part === 'ocr_segments'
        ? 'ocr_segments'
        : (first.kind === 'ocr' ? 'ocr_segments' : 'segments');
      const all = Array.isArray(first[part]) ? first[part].slice() : [];
      let hasMore = first.result_has_more === true;
      let guard = 0;
      while (hasMore && guard++ < 100) {
        const next = await getBackendJob(jobId, {
          segmentsOffset: all.length,
          segmentsLimit: 200,
          signal: signal,
        });
        const page = Array.isArray(next[part]) ? next[part] : [];
        if (!page.length) break;
        all.push.apply(all, page);
        hasMore = next.result_has_more === true;
      }
      const out = Object.assign({}, first);
      out[part] = all;
      out.result_has_more = false;
      return out;
    }

    async function retryBackendJob(jobId, signal) {
      const id = String(jobId || '').trim();
      if (!id) throw new Error('缺少 jobId。');
      const res = await backendJobsRequest(
        '/v1/jobs/' + encodeURIComponent(id) + '/retry',
        { method: 'POST', signal: signal }
      );
      const got = res.got;
      if (got.status === 404) throw new Error('任务不存在或已过保留期：' + id);
      if (got.status === 409) {
        const detail = got.json && got.json.detail;
        if (detail === 'not_resumable') {
          throw new Error('这个任务没有可恢复的来源（例如签名媒体地址）；请在 Chrome 里重新提交。');
        }
        if (detail === 'source_missing') {
          throw new Error('上传文件已不在服务器上；请在 Chrome 里重新上传。');
        }
        throw new Error('任务当前不可重试（' + String(detail || 'unknown') + '）。');
      }
      if (got.status === 429) throw new Error('后端队列已满（429），稍后再试。');
      if (got.status !== 202 && got.status !== 200) {
        throw new Error(backendJobErrorText(got.status, got.detail));
      }
      return got.json || {};
    }

    function backendJobSourceKey(host) {
      const h = String(host || '').trim().toLowerCase();
      if (!h || h === 'upload') return 'generic';
      if (h === 'douyin.com' || h.endsWith('.douyin.com')) return 'douyin';
      if (h === 'bilibili.com' || h.endsWith('.bilibili.com')
        || h.indexOf('bilivideo.com') >= 0 || h.indexOf('bilivideo.cn') >= 0
        || h.indexOf('szbdyd.com') >= 0 || h.indexOf('hdslb.com') >= 0) return 'bilibili';
      if (h === 'youtube.com' || h.endsWith('.youtube.com') || h === 'youtu.be') return 'youtube';
      return 'generic';
    }
    function backendJobStatusLabel(status) {
      const s = String(status || '').toLowerCase();
      if (s === 'queued') return '排队';
      if (s === 'running') return '运行中';
      if (s === 'done') return '完成';
      if (s === 'failed') return '失败';
      return s || '未知';
    }
    function backendJobKindLabel(kind) {
      return String(kind || '').toLowerCase() === 'ocr' ? '画面文字' : '逐字稿';
    }
    function backendJobTime(sec) {
      const n = Number(sec);
      return Number.isFinite(n) && n > 0 ? cstDateTime(n * 1000) : '';
    }
    function backendJobCounts(job) {
      if (String(job.kind || '') === 'ocr') {
        return `画面文字 ${Number(job.ocr_segments_count) || 0} 段 · 截图 ${Number(job.screenshots_count) || 0} 张`;
      }
      return `逐字稿 ${Number(job.segments_count) || 0} 段`;
    }

    /**
     * 渲染任务结果为逐字稿/画面文字 Markdown（不写入、不返回给模型之外的调用方展示）。
     * 0 段 / 失败任务直接拒绝；OCR 截图只列后端 /assets/ 白名单地址（最多 20 张，与既有笔记口径一致）。
     */
    function renderBackendJobMarkdown(job, opts) {
      const j = job || {};
      const o = opts || {};
      const kind = String(j.kind || '') === 'ocr' ? 'ocr' : 'transcribe';
      const segments = Array.isArray(j.segments) ? j.segments : [];
      const ocrSegments = Array.isArray(j.ocr_segments) ? j.ocr_segments : [];
      const shotsRaw = Array.isArray(j.screenshots) ? j.screenshots : [];
      if (kind === 'transcribe' && !segments.length) {
        throw new Error('这个任务没有逐字稿内容（0 段），未保存，避免把空结果当完整。');
      }
      if (kind === 'ocr' && !ocrSegments.length && !shotsRaw.length) {
        throw new Error('这个任务没有画面文字或截图内容，未保存。');
      }
      const label = safeText(j.label || ('任务 ' + String(j.id || '').slice(0, 8)), 100);
      const kindText = backendJobKindLabel(kind);
      const title = safeText(o.title || (label + ' · ' + kindText), 120);
      const source = normalizeNoteSource(o.source || backendJobSourceKey(j.source_host));
      const tags = normalizeNoteTags(o.tags);
      const created = backendJobTime(j.created_at);
      const finished = backendJobTime(j.finished_at);
      const elapsed = Number(j.elapsed_ms) > 0 ? (Number(j.elapsed_ms) / 1000).toFixed(1) + 's' : '';
      const id = String(j.id || '');
      const lines = [];
      lines.push('---');
      lines.push('title: ' + JSON.stringify(title));
      lines.push('job_id: ' + JSON.stringify(id));
      lines.push('kind: ' + JSON.stringify(kind));
      lines.push('source_host: ' + JSON.stringify(String(j.source_host || '')));
      lines.push('created: ' + JSON.stringify(created));
      lines.push('finished: ' + JSON.stringify(finished));
      lines.push('segments: ' + segments.length);
      lines.push('ocr_segments: ' + ocrSegments.length);
      lines.push('screenshots: ' + shotsRaw.length);
      lines.push('tags: ' + JSON.stringify(tags.map((t) => '#' + t).join(' ')));
      lines.push('---');
      lines.push('');
      lines.push('# ' + title);
      lines.push('');
      lines.push('- 任务 ID：' + id);
      lines.push('- 类型：' + kindText + ' · 状态：' + backendJobStatusLabel(j.status));
      lines.push('- 来源：' + String(j.source_host || '（未记录）'));
      if (created) lines.push('- 创建：' + created);
      if (finished) lines.push('- 完成：' + finished);
      if (elapsed) lines.push('- 耗时：' + elapsed);
      if (Number(j.attempts) > 0) lines.push('- 尝试次数：' + Number(j.attempts));

      if (kind === 'transcribe') {
        lines.push('');
        lines.push('## 逐字稿');
        lines.push('');
        for (const line of DOUYIN.transcriptLines(segments)) lines.push(line);
      } else {
        lines.push('');
        lines.push('## 画面文字');
        lines.push('');
        if (ocrSegments.length) {
          for (const line of DOUYIN.transcriptLines(ocrSegments)) lines.push(line);
        } else {
          lines.push('（没有识别到画面文字）');
        }
        const norm = DOUYIN.normalizeScreenshots(shotsRaw, String(o.base || ''));
        if (norm.screenshots.length) {
          lines.push('');
          lines.push('## 截图');
          lines.push('');
          norm.screenshots.forEach((s, i) => {
            lines.push(`![画面 ${i + 1} · ${DOUYIN.formatTimestamp(s.t)}](${s.url})`);
          });
          const extra = shotsRaw.length - norm.screenshots.length;
          if (extra > 0) lines.push('', `（另有 ${extra} 张截图未列出或未通过校验）`);
        }
      }

      const rawName = String(o.filename || '').trim()
        || (title + ' - ' + id.slice(0, 8));
      const withExt = /\.md$/i.test(rawName) ? rawName : rawName + '.md';
      const clean = sanitizeSaveFilename(withExt);
      if (!clean.ok) throw new Error(clean.error);
      return {
        md: lines.join('\n') + '\n',
        filename: clean.name,
        title: title,
        tags: tags,
        source: source,
        type: kind,
        segments: segments.length,
        ocrSegments: ocrSegments.length,
        screenshots: shotsRaw.length,
      };
    }

    async function saveBackendJob(jobId, opts, signal) {
      const o = opts || {};
      const tags = normalizeNoteTags(o.tags);
      if (tags.length < 2 || tags.length > 8) {
        throw new Error('保存任务结果需要 2–8 个 tags（标签 / 关键词 / 分类词）。');
      }
      const cfg = requireBackend();
      const job = await getBackendJobFull(jobId, signal);
      if (!job || String(job.status || '') !== 'done') {
        throw new Error('任务还没有完成（当前状态：' + backendJobStatusLabel(job && job.status) + '），完成后再保存。');
      }
      const rendered = renderBackendJobMarkdown(job, {
        base: DOUYIN.normalizeBase(cfg.base),
        tags: tags,
        source: o.source,
        title: o.title,
        filename: o.filename,
      });
      const bytes = utf8Bytes(rendered.md);
      if (bytes > SAVE_NOTE_MAX_BYTES) {
        throw new Error('笔记内容过大：' + bytes + ' 字节（上限 5 MB）');
      }
      if (!saveNote) {
        throw new Error('宿主不支持保存：当前宿主没有提供 saveNote 下载回调，内容未落盘。');
      }
      const persisted = await persistNote(rendered.md, rendered.filename, {
        title: rendered.title,
        type: rendered.type,
        createdAt: nowFn(),
        source: rendered.source,
        folder: o.folder,
        tags: tags,
      });
      return {
        filename: rendered.filename,
        title: rendered.title,
        tags: tags,
        source: rendered.source,
        type: rendered.type,
        segments: rendered.segments,
        ocrSegments: rendered.ocrSegments,
        screenshots: rendered.screenshots,
        bytes: bytes,
        persisted: persisted,
      };
    }

    function formatBackendJobsList(res) {
      const r = res || {};
      const jobs = Array.isArray(r.jobs) ? r.jobs : [];
      const lines = [];
      lines.push(`后台任务：共 ${Number(r.total) || jobs.length} 条（本页 ${Number(r.offset) || 0}–${(Number(r.offset) || 0) + jobs.length - 1}）`);
      if (!jobs.length) {
        lines.push('（没有符合条件的任务）');
      }
      for (const j of jobs) {
        const id = String(j.id || '');
        const label = safeText(j.label || id, 80);
        const when = backendJobTime(j.created_at);
        const err = j.error ? ' · 错误：' + safeText(j.error, 80) : '';
        lines.push(
          '- ' + id + ' · ' + backendJobStatusLabel(j.status) + ' · ' + backendJobKindLabel(j.kind)
          + ' · ' + label + ' · ' + String(j.source_host || '-') + ' · ' + backendJobCounts(j)
          + (when ? ' · ' + when : '') + err
        );
      }
      if (r.has_more) {
        lines.push(`还有更多：调用 backend_jobs({action:"list", offset:${(Number(r.offset) || 0) + jobs.length}})`);
      }
      return lines.join('\n');
    }

    function formatBackendJobGetText(job, paging, base) {
      const j = job || {};
      const p = paging || {};
      const kind = String(j.kind || '') === 'ocr' ? 'ocr' : 'transcribe';
      const part = j.result_part === 'ocr_segments' ? 'ocr_segments' : kind === 'ocr' ? 'ocr_segments' : 'segments';
      const list = Array.isArray(j[part]) ? j[part] : [];
      const total = Number(j.result_total) || list.length;
      const offset = Number(p.offset) || Number(j.result_offset) || 0;
      const hasMore = j.result_has_more === true;
      const lines = [];
      lines.push(`任务：${j.id || '(未知)'} · ${backendJobStatusLabel(j.status)} · ${backendJobKindLabel(kind)}`
        + (j.label ? ' · ' + safeText(j.label, 80) : ''));
      lines.push(`来源：${j.source_host || '-'} · 段数/总数：本页 ${list.length} / 共 ${total}`
        + (hasMore ? ` · 还有下一页（用 segmentsOffset=${offset + list.length}）` : ' · 已到末尾'));
      if (j.error) lines.push('错误：' + safeText(j.error, 200));
      if (j.resumable === false && String(j.status) === 'failed') {
        lines.push('不可恢复：需要在 Chrome 里重新提交。');
      }
      if (list.length) {
        lines.push('');
        for (const line of DOUYIN.transcriptLines(list)) lines.push(line);
      } else if (String(j.status) === 'done') {
        lines.push('');
        lines.push('（本页没有可显示的分段）');
      }
      if (kind === 'ocr') {
        const shots = DOUYIN.normalizeScreenshots(j.screenshots, String(base || ''));
        if (shots.screenshots.length) {
          lines.push('');
          lines.push('截图（后端公开只读地址，最多列 20 张）：');
          shots.screenshots.forEach((s, i) => {
            lines.push(`${i + 1}. [${DOUYIN.formatTimestamp(s.t)}] ${s.url}`);
          });
          const extra = (Array.isArray(j.screenshots) ? j.screenshots.length : 0) - shots.screenshots.length;
          if (extra > 0) lines.push(`（另有 ${extra} 张未列出或未通过校验）`);
        }
      }
      let out = lines.join('\n');
      if (out.length > 12000) {
        out = out.slice(0, 12000) + '\n…（本页输出已截断；继续用 segmentsOffset='
          + (offset + Math.max(1, list.length)) + '，或用 action:"save" 由宿主保存完整结果）';
      }
      return out;
    }

    const backendJobs = {
      list: (params) => listBackendJobs(params),
      get: (jobId, paging) => getBackendJob(jobId, paging),
      getFull: (jobId, signal) => getBackendJobFull(jobId, signal),
      save: (jobId, opts) => saveBackendJob(jobId, opts),
      retry: (jobId, signal) => retryBackendJob(jobId, signal),
    };

    return {
      tools,
      cdpTools,
      debugTools,
      authorize,
      callTab,
      currentTabId,
      focusedTabId,
      resetTarget,
      snapshot,
      classify,
      backendJobs,
    };
  }

  g.CHROME_HOST = { makeHost, classify };
})(typeof globalThis !== 'undefined' ? globalThis : self);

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
    const saveNote = o.saveNote || null; // (text, filename) => void，宿主提供时 video_note 直接落盘
    // 逐字稿三注入（默认值与现状等价，既有工具零影响）：
    //   getDouyinBackend 由 UI 提供当前配置（宿主不直接读 chrome.storage）
    //   sleep / now 让测试注入 0ms 与假时钟，不真等 2s
    // std: STD-046 | 项目分层约定 | 宿主不直接读 storage；UI 注入配置，单测可替身
    const getDouyinBackend = typeof o.getDouyinBackend === 'function'
      ? o.getDouyinBackend
      : () => ({ base: '', token: '' });
    const sleepFn = typeof o.sleep === 'function' ? o.sleep : sleep;
    const nowFn = typeof o.now === 'function' ? o.now : () => Date.now();
    const VIDEO = g.VIDEO; // lib/video.js 提供的纯函数（URL / 字幕解析 / Markdown 组装）
    const DOUYIN = g.DOUYIN; // lib/douyin.js 提供的纯函数（链接识别 / 宽容归一 / 笔记组装）
    // B 站（lib/bilibili.js）：未加载 = undefined，bili_info / bili_note 全部闸门关闭（工具数仍 17）
    // 与 DOUYIN 平级但**互不依赖**：douyin.js 可缺省加载，B 站链路不得调用 DOUYIN.*
    // std: STD-009 | SemVer 2.0.0 | 只追加可选模块，既有工具与闸门零变更
    const BILIBILI = g.BILIBILI;
    // 笔记库（两个都可缺）：缺一即跳过入库与 3 个 note_* 工具，不抛错
    // std: STD-111 | 项目既有约定 — 分层与测试口径 | 宿主只经 g.NOTES* 使用纯函数与存储层，不直接 indexedDB.open
    const NOTES = g.NOTES; // lib/notes.js：元信息规范化 / 搜索 / 排序 / id 清洗 / 条目组装
    const NOTES_STORE = g.NOTES_STORE; // lib/notes-store.js：IndexedDB 封装（put/get/list/remove/clear）

    /** 当前操作目标 tab：默认跟随浏览器活动标签，切过去之后固定住 */
    let targetTabId = null;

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
      try {
        results = await chrome.scripting.executeScript(req);
      } catch (err) {
        const friendly = describeAccessError(String((err && err.message) || err));
        if (friendly) throw new Error(friendly);
        throw err;
      }
      try {
        return unwrapInjection(results && results[0]);
      } catch (e) {
        const friendly = describeAccessError(String((e && e.message) || ''));
        if (friendly) throw new Error(friendly);
        throw e;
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
            offset: { type: 'integer', description: '从第几段开始，默认 0' },
            limit: { type: 'integer', description: '最多返回多少段，默认 120，上限 400' },
          },
          required: ['url'],
        },
        run: async (input, ctx) => {
          const cap = await captureYouTube(input);
          let segsAll = cap.segments;
          let origin = 'caption';
          if (!segsAll.length) {
            // 无字幕：按三态决定 ASR / 跳过 / 未配置；失败必须可归因（A4）
            const tr = await resolveYouTubeTranscript(input, cap, ctx);
            if (tr && tr.unconfigured) throw new Error(VIDEO.errorText('asr-unconfigured'));
            if (tr && tr.skipped) throw new Error(VIDEO.errorText('transcript-skipped'));
            if (!tr || !tr.ok) throw new Error((tr && tr.reason) || VIDEO.errorText('transcript-empty'));
            segsAll = tr.segments;
            origin = 'asr';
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
            lines.push('来源：asr');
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
            title: { type: 'string', description: '覆盖笔记标题与文件名（默认用视频标题）' },
            transcript: { type: 'boolean', description: '逐字稿三态：不传 = auto（配了后端且无字幕时才走 ASR），false = 强制关（仍保留字幕），true = 强制开' },
            ocr: { type: 'boolean', description: '画面文字三态：不传 = auto（配了后端就抽帧），false = 强制关，true = 强制开（未配置会报原因）' },
            ocrMaxFrames: { type: 'integer', description: '画面 OCR 最多抽多少帧：默认 40，夹 1–80' },
          },
          required: ['url'],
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
            cover: cover,
            channelId: cap.channelId,
            chapters: chapters,
            transcript: tr || undefined,
            ocr: ocr || undefined,
          });
          const name = VIDEO.fileName(title, cap.videoId);
          // 自动入库（AC3）：先下载，再写笔记库；入库结果只作结果行后缀
          // std: STD-099 | Chrome 下载契约（saveNote 宿主回调）| 调用顺序固定 saveNote(content, filename)，单文件下载
          const persisted = await persistNote(md, name);
          const fb = cap.picked && cap.picked.fallback !== 'none' ? `（请求 ${cap.picked.requested}，已回退）` : '';
          const trLine = !tr ? ''
            : tr.unconfigured ? ` · 逐字稿：${VIDEO.TRANSCRIPT_UNCONFIGURED_NOTE.replace(/^逐字稿：/, '')}`
              : tr.skipped ? ''
                : tr.ok ? ` · 逐字稿：${tr.segments.length} 段`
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

    ];

    /**
     * 抖音工具（决策 D1：条件注册）。
     * dev/test-host.mjs 的沙箱不加载 lib/douyin.js → 工具数仍是 17，既有断言不变；
     * 真实运行时 sidepanel.html 先加载 lib/douyin.js → 20（两个单作品工具 + douyin_collection）。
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
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object + url/limit/intervalMs/reset/forgetSeen/dedupe/ocr/ocrMaxFrames + required 为空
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
      },
      required: [],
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
        maxWaitSec: { type: 'integer', description: '最多等多久（秒）：默认 180，运行期夹到 30–600' },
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
     * std: STD-009 | SemVer 2.0.0 | 只追加可选参数，既有参数语义不变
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
      }),
      required: [],
    };

    /**
     * `save_note` schema（AC1）：把助手生成的 Markdown（如学习笔记）保存成文件。
     * `folder` 是保留字段：浏览器下载不能建目录，收下即忽略（spec C4）。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；filename/content 均 string；required 恰为两项
     */
    const SAVE_NOTE_SCHEMA = {
      type: 'object',
      properties: {
        filename: { type: 'string', description: '文件名（可带 .md）；路径分隔符与非法字符会被清掉，禁止 ..；空名报错' },
        content: { type: 'string', description: '要保存的 Markdown 全文（UTF-8 上限 5 MB）' },
        folder: { type: 'string', description: '保留字段：浏览器下载不能建目录，当前忽略' },
      },
      required: ['filename', 'content'],
    };

    /* ── save_note（通用保存）＋ 图片内嵌（AC1 / AC3 / AC4）────────────────────────
     * 保存：只做字符串清洗与体积判定，然后交给宿主 saveNote(content, filename)（与既有 video_note 同一回调）。
     * 内嵌：只为用户显式打开 embedImages 的单个作品取封面/图集；credentials:'omit'，不读 cookie。
     * std: STD-005 | OWASP ASVS 4.0.3 V5/V12 | basename + 删控制/非法字符 + `..`→`.` + 空名拒绝；不建目录、不拼路径
     * std: STD-007 | PIPL 2021 最小必要 | 只为本次作品取图，默认关 = 零额外网络
     * std: STD-093 | Chrome 下载契约 | 调用顺序固定 saveNote(content, filename)，单文件下载，不改权限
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
      });
      return `已保存笔记：${clean.name}${noteSuffix(persisted)}`;
    }

    /* ── 自动入库（AC3）────────────────────────────────────────────────────────────
     * 顺序不可换：先把文件交给宿主下载，再写 IndexedDB（I1：入库异常绝不能挡住用户拿文件）。
     * 入库失败只回一个后缀，工具仍算成功（I2）。
     * std: STD-103 | W3C Indexed Database API 3.0 | 写成功以事务 oncomplete 为准（store.put 内部保证）
     * std: STD-109 | PIPL 2021（个人信息保护法）— 最小必要与本地处理 | 只存用户主动保存的正文 + 页面公开元信息；不存 token/cookie
     */
    async function persistNote(text, filename, meta) {
      if (!saveNote) return { saved: false };
      saveNote(text, filename, meta); // 下载必须先发生
      const bytes = utf8Bytes(text);
      // 旧宿主（两个库都没加载）：输出与旧版逐字节一致 —— I3 与 dev/test-douyin-transcript [12] 的既有断言
      if (!NOTES && !NOTES_STORE) return { saved: true, indexed: false, legacy: true };
      // 只加载了一半（例如漏了 notes-store.js）：明确告知未入库，不静默
      if (!NOTES || !NOTES_STORE) return { saved: true, indexed: false, reason: '笔记库未加载' };
      try {
        await NOTES_STORE.put(NOTES.entryFrom(filename, text, meta));
        return { saved: true, indexed: true };
      } catch (err) {
        const msg = String((err && err.message) || err);
        // 单条 >5MB：降级为「只存元信息」，仍然让这条笔记在库里可搜到（spec AC3 未决项）
        if (err && err.code === 'NOTES_TOO_LARGE') {
          try {
            await NOTES_STORE.put(NOTES.entryFrom(filename, '', Object.assign({}, meta, { contentOmitted: true })));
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
            '把一个抖音作品的文案/话题/数据/公开评论整理成 Obsidian 风格 Markdown 笔记（frontmatter + 文案/话题/数据/评论/可选逐字稿/可选画面文字），并下载成 .md 文件。用户贴抖音链接说「存成笔记 / 归档 / 导出 md」时用它；只想问内容时用 douyin_info。逐字稿与画面文字默认 auto：设置里配了抖音助手后端 token 就自动带（逐字稿约 30 秒 / 4 分钟视频，画面文字约 10–20 秒），没配就不请求并在笔记里提醒；传 transcript:false / ocr:false 可强制关、true 强制开。配了后端时逐字稿与画面文字都会自动带上；只要原始素材用 transcript:false / ocr:false。失败时文案笔记照常产出并写明原因。',
          input_schema: DOUYIN_NOTE_SCHEMA,
          run: async (input, ctx) => {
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
            // 自动入库（AC3）：awemeId 优先做 id → 同一作品重复保存是覆盖写，不堆重复条目
            // std: STD-103 | W3C Indexed Database API 3.0 | put 为 upsert（同 key 覆盖）
            const persisted = await persistNote(md, name, {
              title: shortTitle,
              author: got.info.author,
              url: got.url,
              awemeId: noteId,
              type: got.info.type,
              createdAt: nowFn(),
            });
            const commentLine = got.comments.length
              ? `· 评论：${got.comments.length} 条`
              : `· 评论：0 条（${got.commentsReason || '未取到'}）`;
            // 摘要行：未配置写提醒（去掉 NOTICE 自带的「逐字稿：」前缀，避免「逐字稿：逐字稿：」）
            const trLine = !tr ? ''
              : tr.unconfigured ? `· 逐字稿：${DOUYIN.TRANSCRIPT_UNCONFIGURED_NOTE.replace(/^逐字稿：/, '')}`
                : tr.ok ? `· 逐字稿：${tr.segments.length} 段`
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
            // AC2：两项都取不到时首行加警示（图文作品不适用）
            return withVideoTextWarning([
              `${saveNote ? `已保存笔记：${name}` : `笔记已生成但未落盘（宿主没提供下载回调）：${name}`}${noteSuffix(persisted)}`,
              `作者：${got.info.author || '未取到'} · 类型：${got.info.type === 'image' ? '图文' : '视频'} ${commentLine}${trLine ? ' ' + trLine : ''}${embedLine ? ' ' + embedLine : ''}${ocrLine ? ' ' + ocrLine : ''}`,
              '',
              '预览（前 900 字符）：',
              md.slice(0, 900),
            ], videoTextMissing({ image: got.info.type === 'image', transcript: tr, ocr: ocr })).join('\n');
          },
        },
        {
          name: 'douyin_transcript',
          description:
            '取一个抖音视频的语音逐字稿（带 [mm:ss] 时间戳的分段文本）。需要先在侧栏 ⚙ 设置里配置「抖音助手后端地址 + token」；浏览器把播放直链发给你的后端转写，约 30 秒+，一次只处理一个作品。用户明确要「逐字稿 / 完整文字稿 / 学习笔记」时用它；只要文案与评论用 douyin_info / douyin_note。',
          input_schema: TRANSCRIPT_SCHEMA,
          run: async (input, ctx) => {
            // 顺序：先校验配置（未配置时零请求、零注入）→ 取播放地址 → 提交与轮询
            requireBackend();
            const maxWaitSec = clampWaitSec(input && input.maxWaitSec);
            const cap = await capturePlayAddr(input);
            const res = await transcribePlayAddr(cap.playAddr, { maxWaitSec, signal: ctx && ctx.signal });
            return formatTranscript(res, cap);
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
          // std: STD-093 | Chrome 下载契约 | saveNote(content, filename) 单文件下载，不建目录、不加权限
          name: 'save_note',
          description:
            '把助手生成/重构的 Markdown（如学习笔记）保存成本地 .md 文件并下载。filename 会清洗（取最后一段、删非法字符、`..`→`.`、空名拒绝），content 按 UTF-8 上限 5 MB；folder 是保留字段（浏览器下载不能建目录，忽略）。只想回答不落盘时不要用它。',
          input_schema: SAVE_NOTE_SCHEMA,
          run: async (input) => runSaveNote(input),
        }
      );
    }

    /* ── B 站单作品：bili_info / bili_note（AC1–AC7）──────────────────────────────
     * 与抖音链路同构，但**独立闸门**：不加载 lib/bilibili.js ⇒ 工具数仍 17（只加载它 = 19，
     * 再加载 douyin.js = 25，即侧栏真实形态）。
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
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| 7 属性、required []、布尔三态用 boolean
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
      },
      required: [],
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
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；url/limit/intervalMs/reset；required []
     * std: STD-009 | SemVer 2.0.0 | 新工具独立 schema，不改既有工具参数
     */
    const BILI_COLLECTION_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'B 站合集 / 系列列表页（space.bilibili.com/<mid>/lists/<sid> 或 /channel/seriesdetail、/channel/collectiondetail）；省略则用当前标签页（当前页必须是列表页）' },
        limit: { type: 'integer', description: '最多处理多少条：默认不限量（0 或省略 = 不限），上限 500；只约束本次批次，不影响枚举' },
        intervalMs: { type: 'integer', description: '两条之间的最小间隔（毫秒）：默认 2500，下限 1500，上限 60000' },
        reset: { type: 'boolean', description: 'true = 只清空当前列表的进度重新开始（不动全局去重索引 bili:seen）；默认 false' },
      },
      required: [],
    };

    /* 独立闸门：只加载 lib/bilibili.js ⇒ 19；再加载 douyin.js ⇒ 25（侧栏真实形态）。 */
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
        }
      );
    }

    /**
     * 笔记库工具（决策：独立闸门）。
     * sidepanel.html 加载 lib/notes.js + lib/notes-store.js 才注册；不加载时工具数仍是 17
     * （dev/test-host.mjs 既有断言不变），与 `if (DOUYIN)` 闸门解耦（D2）。
     * 三个工具只碰本机 IndexedDB：不联网、不碰下载目录里的文件（I6/I7）。
     * std: STD-105 | JSON Schema 2020-12（工具 input_schema 子集）| type=object；required 只列真正必填；边界写 description + 运行期夹取
     * std: STD-104 | Chrome Extensions Manifest V3 平台约定（side panel / 扩展页）| 侧栏同源 IndexedDB；不新增 permissions
     */
    if (NOTES && NOTES_STORE) {
      tools.push(
        {
          name: 'note_list',
          description:
            '列出/搜索笔记库（浏览器本地 IndexedDB 里保存过的笔记）。按标题 / 作者 / 标签 / 链接搜索，每条返回可复制的 id、标题、作者、时间、大小；要读正文用 note_get。不联网、不上传。',
          input_schema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '搜索词（匹配标题 / 作者 / 标签 / 链接）；省略 = 全部' },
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
              lines.push(`${i + 1}. [${String(row.id || '')}] ${title}`);
              lines.push(
                `   作者：${String(row.author || '未取到')} · 时间：${formatNoteTime(row.createdAt)}` +
                ` · 大小：${formatNoteSize(row)}${row.contentOmitted ? ' · 正文未入库（>5MB）' : ''}`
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
     * **必须挂在 `if (VIDEO)` 闸门**：dev/test-host.mjs 不加载 lib/video.js → 不注册 → 17 条不变。
     * std: STD-002 | JSON Schema 2020-12（工具 input_schema 子集）| 4 属性、required []；默认/边界写 description
     * std: STD-009 | SemVer 2.0.0 | 新工具，既有工具 schema 零变更
     */
    const YT_COLLECTION_SCHEMA = {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'YouTube 播放列表链接（youtube.com/playlist?list=… 或带 list= 的 watch 链接）；省略则用当前标签页（当前页必须是播放列表）' },
        limit: { type: 'integer', description: '最多处理多少条：默认不限量（0 或省略 = 不限），上限 500；只约束本次批次，不影响枚举' },
        intervalMs: { type: 'integer', description: '两条之间的最小间隔（毫秒）：默认 2500，下限 1500，上限 60000' },
        reset: { type: 'boolean', description: 'true = 只清空当前播放列表的进度重新开始（不动全局去重索引 youtube:seen）；默认 false' },
      },
      required: [],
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
     * 仍然抛错的情形：player 响应残缺（限流/抖动）、不可播放（LOGIN_REQUIRED 等）、
     *   strict 下没有匹配的轨道、timedtext 取不到或解析不出来 —— 这些都不是「没字幕」。
     * std: STD-004 | RFC 2119/8174 | 缺字幕 ≠ 缺内容；响应残缺也不能冒充「这个视频没字幕」
     * std: STD-001 | Chrome MV3 scripting.executeScript | youtubePlayer 仍用缺省世界（A1：只给 youtubeMedia 传 MAIN）
     */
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
        // 两种抖动都要容忍：
        //  1) YouTube 加载后二次导航 → 注入报 "Frame with ID 0 was removed"，换个标签页再来
        //  2) 偶发返回「playability OK 但没有 captions」→ 先隔 800ms 用同一客户端重发，
        //     再换 IOS 客户端重发（两个客户端走不同后端，实测 ANDROID/IOS 都能给字幕）
        const CLIENT_TRIES = [
          ['ANDROID', '20.10.38'],
          ['ANDROID', '20.10.38'],
          ['IOS', '20.10.38'],
        ];
        let pr = null;
        let lastErr = null;
        let lastClientName = CLIENT_TRIES[0][0];
        let lastClientVersion = CLIENT_TRIES[0][1];
        for (let i = 0; i < CLIENT_TRIES.length; i++) {
          const [clientName, clientVersion] = CLIENT_TRIES[i];
          try {
            const got = await callTab(PAGE.youtubePlayer, [videoId, clientName, clientVersion], activeTab.tabId);
            pr = got;
            lastClientName = clientName;
            lastClientVersion = clientVersion;
            const emptyButPlayable = got && got.ok && (got.tracks || []).length === 0 && got.playability === 'OK';
            if (emptyButPlayable && i < CLIENT_TRIES.length - 1) {
              await sleep(800);
              continue;
            }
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
        // AC3：player 自证的 videoId 与请求不一致时，先等 1200ms 重取一次（只一次）；缺失不判死
        // std: STD-001 | Chrome MV3 scripting.executeScript | 重取仍用同一 tab 与缺省世界
        // std: STD-005 | OWASP ASVS 4.0.3 V5 | 身份不成立就不交付（fail-closed）
        if (pr && pr.videoId && !VIDEO.identityOk(pr.videoId, videoId)) {
          await sleepFn(VIDEO_TEXT_RETRY_MS);
          pr = await callTab(PAGE.youtubePlayer, [videoId, lastClientName, lastClientVersion], activeTab.tabId);
          if (!pr) throw new Error(VIDEO.errorText('mismatch'));
          if (pr.videoId && !VIDEO.identityOk(pr.videoId, videoId)) throw new Error(VIDEO.errorText('mismatch'));
        }
        if (pr.ok === false) {
          const play = String((pr && pr.playability) || '');
          const why = pr && pr.reason ? '：' + pr.reason : '';
          if (play === 'LOGIN_REQUIRED') throw new Error('这个视频要登录 / 年龄验证 / 地区限制才能拿播放信息（YouTube 返回 LOGIN_REQUIRED）。');
          if (play === 'ERROR' || play === 'UNPLAYABLE') throw new Error(`YouTube 说这个视频不可播放（${play}${why}）。`);
          throw new Error(`没拿到播放信息（playability=${play || '未知'}${why}）。`);
        }
        const tracks = pr.tracks || [];
        if (!tracks.length) {
          // ANDROID 和 IOS 两个后端都说没有，且响应完整 → 可以下"没字幕"的结论；
          // 响应残缺（连标题都没有）说明是限流/抖动，不能对用户说"这个视频没字幕"
          if (!pr.title) {
            throw new Error('这次没拿到字幕轨道，而且 player 响应是残缺的（连标题都没有）——多半是 YouTube 限流或接口抖动，过一会儿重试即可。这不代表这个视频没有字幕。');
          }
          const totalSec = pr.lengthSeconds || 0;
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
            tracks: [],
            picked: null,
            segments: [],
            captionType: '',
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
          throw new Error('字幕接口返回空内容（YouTube 收紧 timedtext / 需要 PO token 的典型表现），这次拿不到正文。');
        }
        const segments = VIDEO.parseTimedtext(xml);
        if (!segments.length) throw new Error('字幕内容解析不出分段（返回的不是 timedtext XML），这次拿不到正文。');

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
     * 所以要有一个 youtube 页面可注入：优先复用用户已经开着的，否则后台开一个、用完关掉。
     * 打开的是**视频页**而不是首页：连续请求时首页上下文的 player 响应更容易被裁成残缺（连标题都没有），
     * 视频页更接近真实播放器上下文。后台标签会被静音，避免用户突然听到声音。
     */
    async function pickYouTubeTab(videoId) {
      const found = await chrome.tabs
        .query({ url: ['https://www.youtube.com/*', 'https://m.youtube.com/*'] })
        .catch(() => []);
      const reusable = (found || []).find((t) => t && t.id != null && t.status === 'complete' && !t.discarded);
      if (reusable) return { tabId: reusable.id, created: false };
      const url = videoId
        ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`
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
        if (timedOut) throw new Error(VIDEO.errorText('transcript-timeout'));
        if (ext && ext.aborted) throw new Error(VIDEO.errorText('cancelled'));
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
      return { status: status, json: json, detail: body.slice(0, 400) };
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
     * 扩展侧取音频字节：Range 分块（8 MiB/块）顺序拼接，上限 60 MiB；失败退化整段 GET 一次。
     * 只在内存：返回 { blob, bytes, mime }，不写盘、不缓存、不记日志。
     * std: STD-164 | WHATWG Fetch + W3C File API | 206 用 arrayBuffer()；Content-Range 解析总量；缺 FormData/Blob 显式失败
     * std: STD-160 | OWASP ASVS 4.0.3 V5/V9 | 直链先过 isAllowedMediaUrl；每个出站请求 credentials:'omit'
     * std: STD-163 | PIPL 2021 最小必要 | 只取用户本次请求的那条音频，且只在内存
     */
    async function ytFetchAudioBytes(mediaUrl, spec) {
      const s = spec || {};
      const signal = s.signal || null;
      if (!VIDEO.isAllowedMediaUrl(mediaUrl)) throw new Error(VIDEO.errorText('blocked-domain'));
      // 沙箱/旧环境没有 FormData / Blob 时显式失败，不能 ReferenceError（I10）
      if (typeof FormData !== 'function' || typeof Blob !== 'function') {
        throw new Error(VIDEO.errorText('upload-unsupported'));
      }
      const checkAbort = () => {
        if (signal && signal.aborted) throw new Error(VIDEO.errorText('cancelled'));
      };
      const limit = VIDEO.UPLOAD_MAX_BYTES;
      const chunk = VIDEO.UPLOAD_CHUNK_BYTES;
      const parts = [];
      let total = 0;
      let mime = '';
      const over = () => { throw new Error(VIDEO.errorText('upload-too-large')); };
      const headerOf = (res) => (res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '');
      /** 读完整 body 追加：返回本次读到的字节数 */
      const take = async (res) => {
        let buf = null;
        try { buf = await res.arrayBuffer(); } catch (_) { buf = null; }
        const arr = buf ? new Uint8Array(buf) : new Uint8Array(0);
        if (arr.length) { parts.push(arr); total += arr.length; }
        const ct = String(headerOf(res) || '');
        if (!mime && ct) mime = ct.split(';')[0].trim();
        return arr.length;
      };
      /** 退化：整段 GET 一次（无 Range 头），成功则替换已有分块；再失败抛原错误 */
      const replaceWithWhole = async (originalErr) => {
        checkAbort();
        let res = null;
        try {
          res = await ytFetchMediaRes(mediaUrl, { credentials: 'omit', signal: signal });
        } catch (e) {
          if (signal && signal.aborted) throw new Error(VIDEO.errorText('cancelled'));
          throw originalErr || e;
        }
        const st = Number(res && res.status) || 0;
        if (st !== 200 && st !== 206) throw originalErr || new Error(VIDEO.mapUploadError(st, ''));
        const pre = VIDEO.parseContentRangeTotal(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-range') : '');
        if (VIDEO.uploadOverLimit(pre)) over();
        parts.length = 0;
        total = 0;
        mime = '';
        await take(res);
        if (VIDEO.uploadOverLimit(total)) over();
        return total;
      };

      let offset = 0;
      let ended = false;
      while (offset < limit && !ended) {
        checkAbort();
        let res = null;
        try {
          res = await ytFetchMediaRes(mediaUrl, {
            credentials: 'omit',
            headers: { Range: VIDEO.uploadRangeHeader(offset) },
            signal: signal,
          });
        } catch (err) {
          if (signal && signal.aborted) throw new Error(VIDEO.errorText('cancelled'));
          // Range 自身失败（网络/抛错）→ 整段 GET 一次；再失败抛原错误
          await replaceWithWhole(err);
          ended = true;
          break;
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
        // 其它状态（403/500…）→ 整段 GET 一次替换
        await replaceWithWhole(null);
        ended = true;
        break;
      }
      checkAbort();
      if (!total) throw new Error(VIDEO.errorText('upload-empty'));
      const type = mime || 'audio/mp4';
      return { blob: new Blob(parts, { type: type }), bytes: total, mime: type };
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
      const fd = new FormData();
      fd.append('file', blob, VIDEO.UPLOAD_FILE_NAME);
      fd.append('lang', VIDEO.UPLOAD_LANG);
      const post = await ytFetchJson(cfg.base + '/v1/upload', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + cfg.token },
        body: fd,
        signal: s.signal || null,
      }, YT_UPLOAD_MS);
      if (post.status !== 202) throw new Error(VIDEO.mapUploadError(post.status, post.detail));
      const jobId = post.json && (post.json.jobId || post.json.job_id);
      if (!jobId) throw new Error(VIDEO.mapUploadError(202, '受理响应里没有 jobId'));
      return { cfg: cfg, jobId: String(jobId) };
    }

    /**
     * 上传兜底编排：取字节 → 上传 → 复用同一套轮询（返回形状与 ytTranscribe 完全一致）。
     * 一次调用最多一次上传；上传失败不再取字节、不重试（I3）。
     * std: STD-163 | PIPL 2021 最小必要 | 只在用户显式调用工具的路径上发生；音频只在内存
     */
    async function ytTranscribeViaUpload(mediaUrl, spec) {
      const s = spec || {};
      const signal = s.signal || null;
      const started = nowFn();
      const got = await ytFetchAudioBytes(mediaUrl, { signal: signal });
      const up = await ytUploadAudio(got.blob, { signal: signal });
      return ytPollTranscribeJob(up.cfg, up.jobId, { signal: signal, maxWaitSec: s.maxWaitSec, started: started });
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
    async function captureYouTubeMedia(videoId) {
      let active = await pickYouTubeTab(videoId);
      try {
        const CLIENT_TRIES = [
          ['ANDROID', '20.10.38'],
          ['ANDROID', '20.10.38'],
          ['IOS', '20.10.38'],
        ];
        let got = null;
        let lastErr = null;
        let lastClient = CLIENT_TRIES[0];
        for (let i = 0; i < CLIENT_TRIES.length; i++) {
          const [clientName, clientVersion] = CLIENT_TRIES[i];
          try {
            got = await callTab(PAGE.youtubeMedia, [videoId, clientName, clientVersion], active.tabId, null, { world: 'MAIN' });
            lastClient = [clientName, clientVersion];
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
        // AC3：身份不一致多半只是「页面还在切」→ 等 1200ms，用**同一客户端 + 同一 tab + world:'MAIN'** 重取一次
        // std: STD-001 | Chrome MV3 scripting.executeScript | 重取不换 tab、不换 world、不新增权限
        // std: STD-005 | OWASP ASVS 4.0.3 V5 | 身份不成立就不交付（fail-closed），只多给一次机会，不放宽判定
        if (!VIDEO.identityOk(got.videoId, videoId)) {
          await sleepFn(VIDEO_TEXT_RETRY_MS);
          try {
            got = await callTab(PAGE.youtubeMedia, [videoId, lastClient[0], lastClient[1]], active.tabId, null, { world: 'MAIN' });
          } catch (err) {
            throw new Error(VIDEO.errorText('mismatch', safeText((err && err.message) || err, 120)));
          }
        }
        if (got.ok === false) throw new Error(VIDEO.errorText('mismatch'));
        if (!VIDEO.identityOk(got.videoId, videoId)) throw new Error(VIDEO.errorText('mismatch'));
        const picked = VIDEO.pickMedia(got.formats);
        // 单轨是否够用由消费方判定（mediaFor）：这里只返回「有什么」，不因缺另一条轨短路
        return {
          audio: picked.audio,
          video: picked.video,
          hasAudio: picked.hasAudio,
          hasVideo: picked.hasVideo,
          ok: picked.ok,
          reason: picked.reason,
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
      try {
        const media = await captureYouTubeMedia(cap.videoId);
        // std: STD-004 | RFC 2119/8174 | 文字只需要音频：缺音频报 no-audio，不冒充「视频没有内容」
        const need = VIDEO.mediaFor('audio', media);
        if (!need.ok) throw new Error(VIDEO.errorText(need.reason));
        // 直链 ASR 失败时按 uploadFallbackEligible 决定是否转「扩展取字节 → 上传」
        // std: STD-158 | RFC 9110（2022）| 401/429/超时/no-audio 不转兜底；只转「取流被拒」与出网受限
        // std: STD-163 | PIPL 2021 最小必要 | 合集显式传 uploadFallback:false = 不静默批量外发
        let res;
        try {
          res = await ytTranscribe(need.url, {
            maxWaitSec: (input || {}).transcriptMaxWaitSec,
            signal: ctx && ctx.signal,
          });
        } catch (err) {
          const allow = (input || {}).uploadFallback !== false;
          const status = (err && err.status) || 0;
          if (!allow || !VIDEO.uploadFallbackEligible(status, String((err && err.message) || err))) throw err;
          try {
            res = await ytTranscribeViaUpload(need.url, {
              maxWaitSec: (input || {}).transcriptMaxWaitSec,
              signal: ctx && ctx.signal,
            });
          } catch (e2) {
            // 原错误必须保留（I5）：截短原错误，保证「；上传兜底也失败：…」不被上层 200 字截断吃掉
            const orig = safeText(String((err && err.message) || err), 120);
            throw new Error(VIDEO.withUploadFailure(orig, String((e2 && e2.message) || e2)));
          }
        }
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

    /** 后台开一个静音抖音作品页并等它加载完（created=true，调用方在 finally 里关） */
    async function openDouyinTab(awemeId) {
      const t = await chrome.tabs.create({ url: `https://www.douyin.com/video/${encodeURIComponent(awemeId)}`, active: false });
      await chrome.tabs.update(t.id, { muted: true }).catch(() => {});
      const loaded = await waitForLoad(t.id, 25000);
      if (!loaded || loaded.status !== 'complete') {
        await chrome.tabs.remove(t.id).catch(() => {});
        throw new Error('后台打开抖音作品页超时。请先在浏览器里打开这个链接，确认能看到内容后再试。');
      }
      return { tabId: t.id, created: true };
    }

    /**
     * 复用已开的抖音页——**只复用 pathname 严格等于 /video/<id> 的那张**。
     * 「URL 里含这个 id」不可用：`/user/self?modal_id=<id>` 这类弹层页的 URL 里也有 id，
     * 但页面是主页浮层（内容可能是别的作品），复用就会把别的作品当成本次结果交付（F1 事故根因）。
     * 没有对得上的页就自己开一张干净的（created=true，读完关）。
     * std: STD-004 | RFC 2119/8174 | 不得用子串匹配复用标签页：只认路径同一性（允许末尾单个 /）
     */
    async function pickDouyinTab(awemeId) {
      const want = '/video/' + encodeURIComponent(awemeId);
      const found = await chrome.tabs
        .query({ url: ['https://www.douyin.com/*', 'https://www.iesdouyin.com/*'] })
        .catch(() => []);
      const exact = (found || []).find((t) => {
        if (!t || t.id == null || t.status !== 'complete' || t.discarded) return false;
        let p = '';
        try { p = new URL(String(t.url || '')).pathname; } catch (_) { return false; }
        return p === want || p === want + '/';
      });
      if (exact) return { tabId: exact.id, created: false };
      return openDouyinTab(awemeId);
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
        return { requested: true, ok: true, language: res.language, segments: res.segments, reason: '' };
      } catch (err) {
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
        if (timedOut) throw new Error(DOUYIN.errorText('transcript-timeout'));
        if (ext && ext.aborted) throw new Error(DOUYIN.errorText('cancelled'));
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
      return { status: status, json: json, detail: body.slice(0, 400) };
    }

    /**
     * 播放直链 → 后端转写 → 有界轮询。
     * 状态机：提交 202 → 轮询 running/queued → done；failed / 4xx / 5xx / 网络 / 超时 / abort 全部抛中文原因。
     * std: STD-057 | RFC 9110（HTTP 语义 / 状态码）| 202 是「已受理」不是完成，必须轮询；401 不重试、429 不自动退避、5xx 不吞掉
     * std: STD-063 | 项目既有约定（轮询上限与取消 / 单写者）| 次数 ≤ ceil(maxWaitSec/2)+1；abort 后不再发请求
     */
    async function transcribePlayAddr(playAddr, spec) {
      const s = spec || {};
      const maxWaitSec = clampWaitSec(s.maxWaitSec);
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
      const post = await fetchJson(cfg.base + '/v1/transcribe', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
        body: JSON.stringify({ play_addr: String(playAddr), lang: 'zh' }),
        signal: signal,
      }, TRANSCRIPT_HTTP_MS);
      if (post.status !== 202) throw mapTranscriptError(post.status, post.detail);
      const jobId = post.json && (post.json.jobId || post.json.job_id);
      if (!jobId) throw new Error(DOUYIN.errorText('transcript-server', '受理响应里没有 jobId'));
      const jobUrl = cfg.base + '/v1/jobs/' + encodeURIComponent(String(jobId));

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
          };
        }
        // queued / running / 未识别状态 → 继续等（still 有界）
      }
      throw new Error(DOUYIN.errorText('transcript-timeout'));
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
     * 取一个作品的播放直链：注入 PAGE.douyinPlayAddr（必须 world:'MAIN'，否则 SSR 分支是死代码）。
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
          got = await callDouyinTab(PAGE.douyinPlayAddr, [target.awemeId], active.tabId);
        } catch (err) {
          const msg = String((err && err.message) || err);
          if (!isTransientInjection(msg)) throw new Error(mapDouyinError(msg));
          // 页面刚导航（"Frame removed"）：换一次页，仍失败就映射成可归因中文
          if (active.created) await chrome.tabs.remove(active.tabId).catch(() => {});
          active = await pickDouyinTab(target.awemeId);
          try {
            got = await callDouyinTab(PAGE.douyinPlayAddr, [target.awemeId], active.tabId);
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
          const why = got && got.reason === 'blocked-domain' ? '探测到的地址不在白名单' : '';
          throw new Error(DOUYIN.errorText('no-play-addr', [debugDigest(got && got.debug), why].filter(Boolean).join(' · ')));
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

    /** 工具返回值：一行目标 + 「语言 / 段数 / 耗时」+ 每段 `[mm:ss] text`（纯文本，不含 token） */
    function formatTranscript(res, cap) {
      const lang = String(res.language || '').trim();
      const secs = (Math.max(0, Number(res.elapsedMs) || 0) / 1000).toFixed(1);
      const lines = [];
      lines.push(`抖音逐字稿：${cap && cap.awemeId ? cap.awemeId : '(未知作品)'}` +
        (cap && cap.source ? `（播放地址来源：${cap.source}）` : ''));
      lines.push(`语言：${lang || '未标注'} · 段数：${res.segments.length} · 耗时：${secs}s`);
      lines.push('');
      for (const line of DOUYIN.transcriptLines(res.segments)) lines.push(line);
      return lines.join('\n');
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
        const persisted = await persistNote(doc.md, doc.fileName);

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
        const persisted = await persistNote(doc.md, doc.fileName);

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
        const persisted = await persistNote(doc.md, doc.fileName);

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

    return { tools, authorize, callTab, currentTabId, focusedTabId, resetTarget, snapshot, classify };
  }

  g.CHROME_HOST = { makeHost, classify };
})(typeof globalThis !== 'undefined' ? globalThis : self);

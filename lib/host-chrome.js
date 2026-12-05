/* lib/host-chrome.js — 浏览器工具层（在扩展页里运行，不依赖 Service Worker）
 * 职责：标签页读写执行、工具定义、站点规则与危险动作分级。
 * 风险分级放在这一层，是为了让 skill / 模型都说不动它。
 */
(function (g) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    const VIDEO = g.VIDEO; // lib/video.js 提供的纯函数（URL / 字幕解析 / Markdown 组装）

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

    async function callTab(fn, args, tabId, frameId) {
      const id = tabId || (await currentTabId());
      let results;
      try {
        results = await chrome.scripting.executeScript({ target: targetOf(id, frameId), func: fn, args: args || [] });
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
          '取 YouTube 视频的字幕（带时间戳），用于总结、问答、摘录某一段。只支持**有字幕**的 YouTube 视频；不下载视频、不做语音转写。返回按时间顺序的分段，可用 offset/limit 翻页。',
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
        run: async (input) => {
          const cap = await captureCaptions(input);
          const offset = Math.max(0, Math.floor(Number(input && input.offset) || 0));
          const limit = Math.min(400, Math.max(1, Math.floor(Number(input && input.limit) || 120)));
          const segs = cap.segments.slice(offset, offset + limit);
          const lines = [];
          lines.push(
            `标题：${cap.title || '(无)'}${cap.channel ? ' · 频道：' + cap.channel : ''}${cap.durationText ? ' · 时长：' + cap.durationText : ''}`,
          );
          const fb = cap.picked.fallback !== 'none' ? `（请求 ${cap.picked.requested}，已回退到 ${cap.picked.track.lang}）` : '';
          lines.push(`字幕：${VIDEO.describeTrack(cap.picked.track)} · 共 ${cap.segments.length} 段${fb}`);
          if (cap.tracks.length > 1) lines.push(`可用字幕：${cap.tracks.map(VIDEO.describeTrack).join('，')}`);
          lines.push(`—— 第 ${offset + 1}–${Math.min(offset + limit, cap.segments.length)} 段 ——`);
          for (const s of segs) lines.push(`[${VIDEO.formatTime(s.start)}] ${s.text}`);
          if (offset + limit < cap.segments.length) {
            lines.push(`（还有 ${cap.segments.length - offset - limit} 段，用 offset=${offset + limit} 继续）`);
          }
          return lines.join('\n');
        },
      },
      {
        name: 'video_note',
        description:
          '把 YouTube 视频的字幕整理成 Obsidian 风格 Markdown 笔记（YAML frontmatter + 逐段时间戳链接 + 视频描述），并下载成 .md 文件。只支持**有字幕**的 YouTube 视频。用户贴视频链接说“存下来 / 做笔记 / 归档”时用它；只想问内容时用 video_transcript。',
        input_schema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'YouTube 链接或 11 位视频 id' },
            lang: { type: 'string', description: '语言优先级，逗号分隔（如 "zh,en"）；默认 auto = 原语言默认轨' },
            strict: { type: 'boolean', description: 'true = 找不到指定语言就报错，不回退' },
            title: { type: 'string', description: '覆盖笔记标题与文件名（默认用视频标题）' },
          },
          required: ['url'],
        },
        run: async (input) => {
          const cap = await captureCaptions(input);
          const title = String((input && input.title) || cap.title || `YouTube ${cap.videoId}`).trim();
          const md = VIDEO.buildNote({
            title,
            channel: cap.channel,
            videoId: cap.videoId,
            url: cap.url,
            lang: cap.picked.track.lang,
            requestedLang: cap.picked.requested,
            captionType: cap.captionType,
            duration: cap.durationText,
            uploadDate: cap.uploadDate,
            description: cap.description,
            segments: cap.segments,
            fetchedAt: new Date().toISOString().slice(0, 10),
            source: 'youtube-captions',
          });
          const name = VIDEO.fileName(title, cap.videoId);
          if (saveNote) saveNote(md, name);
          const fb = cap.picked.fallback !== 'none' ? `（请求 ${cap.picked.requested}，已回退）` : '';
          return [
            saveNote ? `已保存笔记：${name}` : `笔记已生成但未落盘（宿主没提供下载回调）：${name}`,
            `语言：${VIDEO.describeTrack(cap.picked.track)}${fb} · 分段：${cap.segments.length} · 字符：${md.length}`,
            '',
            '预览（前 900 字符）：',
            md.slice(0, 900),
          ].join('\n');
        },
      },
    ];

    /**
     * 抓一个 YouTube 视频的字幕。整条链路的取舍在上面的文件头注释里，
     * 这里只负责：选 tab → 页面注入拿 player → 选轨道 → 取正文 → 解析。
     */
    async function captureCaptions(input) {
      if (!VIDEO || !VIDEO.videoId) throw new Error('lib/video.js 没加载（它必须先于 lib/host-chrome.js 引入）');
      const raw = String((input && input.url) || '').trim();
      if (!raw) throw new Error('缺少 url（YouTube 视频链接或 11 位视频 id）。');
      const videoId = VIDEO.videoId(raw);
      if (!videoId) {
        throw new Error('这不是 YouTube 链接。本项目只支持有字幕的 YouTube 视频；其他站点与无字幕视频需要本地 Whisper 转写，扩展里跑不了。');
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
        for (let i = 0; i < CLIENT_TRIES.length; i++) {
          const [clientName, clientVersion] = CLIENT_TRIES[i];
          try {
            const got = await callTab(PAGE.youtubePlayer, [videoId, clientName, clientVersion], activeTab.tabId);
            pr = got;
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
          throw new Error('这个视频没有字幕轨道：YouTube 既没提供人工字幕，也没提供自动字幕。这类视频只能本地语音转写，本项目暂不支持。');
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
          durationText: totalSec ? VIDEO.formatDuration(totalSec) : '',
          uploadDate: pr.uploadDate || '',
          description: pr.description || '',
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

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
     * 按 id 操作元素的统一入口：先按路由表打到对应 frame；
     * 如果那个 frame 已经重载（frameId 变了），重新扫一遍帧把 id 找回来再试一次。
     * 不加这层的话，页面里任何一个 iframe 刷新都会让跨域元素"突然读不到"。
     */
    async function callElement(fn, id, extraArgs, tabId) {
      const fid = frameOfElement(id);
      const args = [id].concat(extraArgs || []);
      try {
        return await callTab(fn, args, tabId, fid);
      } catch (e) {
        const msg = String((e && e.message) || '');
        const frameTrouble = /No frame|frame.*id|frameIds|not exist|不存在/i.test(msg);
        if (fid != null && frameTrouble) {
          const moved = await relinkFrame(tabId, id);
          if (moved != null) return await callTab(fn, args, tabId, moved);
        }
        throw e;
      }
    }

    /** 帧重载后重新建立 id → frameId 映射（只在出错时才走这里） */
    async function relinkFrame(tabId, id) {
      try {
        const frames = await callAllFrames(PAGE.snapshotPage, [400, 'full', { topOnly: true }], tabId);
        rememberFrames(tabId, frames);
        return frameMap.has(id) ? frameMap.get(id) : null;
      } catch (_) {
        return null;
      }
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
          const where = frameOfElement(input.id);
          const r = await callElement(PAGE.clickElement, input.id, [], tabId);
          await sleep(900);
          const after = await callTab(PAGE.snapshotPage, [0, 'full'], tabId).catch(() => null);
          return `已点击 ${r.tag}「${r.text}」${where != null ? `（frame#${where}）` : ''}${after ? `\n点击后 URL: ${after.url}\n点击后标题: ${after.title}` : ''}`;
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
    ];

    /** 工具执行前门禁：只看元素元信息 + 站点规则，不看模型说什么 */
    async function authorize(toolUse) {
      if (toolUse.name !== 'browser_click' && toolUse.name !== 'browser_type') return true;
      const id = toolUse.input && toolUse.input.id;
      if (!id) return true;

      const tabId = await currentTabId();
      let meta = null;
      let why = '';
      let host = '';
      try {
        meta = await callElement(PAGE.elementMeta, id, [], tabId);
        const tab = await chrome.tabs.get(tabId);
        host = tab && tab.url ? new URL(tab.url).hostname : '';
      } catch (e) {
        why = String((e && e.message) || e);
      }

      const rule = getSiteRule(host);
      const tier = getTier();

      // 读不到元素元信息时不放行、也不弹卡 —— 直接拒绝并让模型重新快照
      // （弹卡让用户批准一个「(未知元素)」既没意义又可能卡住自动流程）
      if (!meta || !meta.found) {
        const why2 = (meta && meta.error) || why || '无法读取元素信息';
        onLog({ type: 'notice', level: 'warn', text: `未执行：${why2}` });
        return { allow: false, note: `未执行（${why2}）。请重新调用 browser_snapshot 拿最新 id 后重试。` };
      }

      const { level, reason } = classify(meta);

      if (level === 'forbidden') {
        const note = `已拦截 · ${reason} · ${meta.label || id} · 请用户手动操作`;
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

/* lib/host-chrome.js — 浏览器工具层（在扩展页里运行，不依赖 Service Worker）
 * 职责：标签页读写执行、工具定义、站点规则与危险动作分级。
 * 风险分级放在这一层，是为了让 skill / MCP / 模型都说不动它。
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

    async function activeTabId() {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab && tab.id) return tab.id;
      const [t2] = await chrome.tabs.query({ active: true });
      if (t2 && t2.id) return t2.id;
      throw new Error('找不到活动标签页');
    }

    async function callTab(fn, args, tabId) {
      const id = tabId || (await activeTabId());
      let results;
      try {
        results = await chrome.scripting.executeScript({ target: { tabId: id }, func: fn, args: args || [] });
      } catch (err) {
        const m = String((err && err.message) || err);
        if (/Cannot access|chrome:\/\/|extension:\/\/|The extensions gallery|Missing host permission/i.test(m)) {
          throw new Error('无法访问该页面（浏览器内置页/商店页受保护，或缺少站点权限），请切换到普通网页后再试。');
        }
        throw err;
      }
      const r = results && results[0];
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

    async function waitForLoad(tabId, timeout = 15000) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab && tab.status === 'complete') return tab;
        await sleep(250);
      }
      return chrome.tabs.get(tabId).catch(() => null);
    }

    /** 快照：auto = 首次全量、后续增量 */
    async function snapshot(mode) {
      const tabId = await activeTabId();
      const m = mode === 'full' || mode === 'delta' ? mode : 'auto';
      let r = await callTab(PAGE.snapshotPage, [120, m === 'auto' ? 'delta' : m], tabId);
      if (r && r.mode === 'delta' && !r.newElements) {
        // 增量但没有任何变化：给模型一个明确的"没变化"结论，省它去瞎猜
        return `页面无变化（${r.count} 个可交互元素，URL ${r.url}）`;
      }
      if (r && r.mode === 'delta') {
        return [
          `增量快照 —— URL: ${r.url}`,
          `新增元素（${(r.newElements || '').split('\n').filter(Boolean).length} 个，id 仅本次有效）:`,
          r.newElements || '(无)',
          `消失元素: ${r.goneCount} 个 | 滚动变化: ${r.scrollChanged ? '是' : '否'} | 页高变化: ${r.heightChanged ? '是' : '否'}`,
          '需要完整列表时调用 browser_snapshot({mode:"full"})。',
        ].join('\n');
      }
      return [
        `URL: ${r.url}`,
        `标题: ${r.title}`,
        `滚动位置: ${r.scrolled} / 页高 ${r.pageHeight}（视口 ${r.viewportHeight}）`,
        r.framesSame || r.framesCross ? `内嵌框架：同源 ${r.framesSame} 个（已穿透扫描）、跨域 ${r.framesCross} 个（无法操作）` : '',
        '',
        `可交互元素（${r.count} 个，id 仅在本次 snapshot 后有效）:`,
        r.elements || '(无)',
        '',
        '正文摘要:',
        r.text || '(空)',
      ].filter((x) => x !== '').join('\n');
    }

    const tools = [
      {
        name: 'browser_snapshot',
        description:
          '读取当前页面的 URL、标题、可交互元素（带 id）与正文摘要。默认增量：同一页面第二次调用只返回新增/消失的元素；mode="full" 强制全量。执行点击/输入前必须先调用它。',
        input_schema: { type: 'object', properties: { mode: { type: 'string', enum: ['auto', 'full', 'delta'] } }, required: [] },
        run: async (input) => snapshot(input && input.mode),
      },
      {
        name: 'browser_click',
        description: '点击 snapshot 返回的某个 id 对应的元素。提交/支付类按钮会先请求人工确认。',
        input_schema: {
          type: 'object',
          properties: { id: { type: 'string', description: '元素 id，形如 e3_12（含快照代号，只对最近一次 snapshot 有效）' }, reason: { type: 'string', description: '一句话说明点击目的' } },
          required: ['id'],
        },
        run: async (input) => {
          const tabId = await activeTabId();
          const r = await callTab(PAGE.clickElement, [input.id], tabId);
          await sleep(900);
          const after = await callTab(PAGE.snapshotPage, [0, 'full'], tabId).catch(() => null);
          return `已点击 ${r.tag}「${r.text}」${after ? `\n点击后 URL: ${after.url}\n点击后标题: ${after.title}` : ''}`;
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
          const tabId = await activeTabId();
          const r = await callTab(PAGE.typeIntoElement, [input.id, input.text, !!input.submit], tabId);
          if (input.submit) { await sleep(1200); await waitForLoad(tabId, 8000); }
          return `已在 ${r.tag} 输入「${r.value}」${input.submit ? '并回车提交' : ''}`;
        },
      },
      {
        name: 'browser_scroll',
        description: '滚动页面。dy 为正向下、为负向上，单位像素（一屏约 600-800）。',
        input_schema: { type: 'object', properties: { dy: { type: 'integer' } }, required: ['dy'] },
        run: async (input) => {
          const tabId = await activeTabId();
          const r = await callTab(PAGE.scrollPage, [input.dy || 600], tabId);
          await sleep(600);
          return `已滚动 ${input.dy}px（原 ${r.before} / 页高 ${r.pageHeight}）`;
        },
      },
      {
        name: 'browser_navigate',
        description: '在当前标签页打开一个 URL。',
        input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
        run: async (input) => {
          const tabId = await activeTabId();
          let url = String(input.url || '').trim();
          if (!/^https?:\/\//i.test(url)) url = 'https://' + url.replace(/^\/+/, '');
          await chrome.tabs.update(tabId, { url });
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

      const tabId = await activeTabId();
      let meta = null;
      let host = '';
      try {
        meta = await callTab(PAGE.elementMeta, [id], tabId);
        const tab = await chrome.tabs.get(tabId);
        host = tab && tab.url ? new URL(tab.url).hostname : '';
      } catch (_) {}

      if (!meta || !meta.found) return true; // 交给工具自己报错

      const { level, reason } = classify(meta);
      const rule = getSiteRule(host);
      const tier = getTier();

      if (level === 'forbidden') {
        onLog({ type: 'notice', level: 'warn', text: `已拦截：${reason}（${meta.label || id}），请手动输入。` });
        return false;
      }
      if (rule === 'block') {
        onLog({ type: 'notice', level: 'warn', text: `站点规则禁止操作该域名：${host}` });
        return false;
      }
      if (level === 'read') return true;

      // 支付类：任何档位、任何站点规则都必须人工确认
      if (level === 'payment') {
        return await requestApproval(toolUse, { ...meta, level, reason, host, tier, rule });
      }

      // 提交类：按档位
      if (tier === 'auto') return true;                              // 自动放行（支付/密码仍然拦）
      if (tier === 'strict') return await requestApproval(toolUse, { ...meta, level, reason, host, tier, rule });
      if (rule === 'allow') return true;                             // 标准档 + 本站放行
      return await requestApproval(toolUse, { ...meta, level, reason, host, tier, rule });
    }

    return { tools, authorize, callTab, activeTabId, snapshot, classify };
  }

  g.CHROME_HOST = { makeHost, classify };
})(typeof globalThis !== 'undefined' ? globalThis : self);

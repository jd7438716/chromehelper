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

    /** 当前操作目标 tab：默认跟随浏览器活动标签，切过去之后固定住 */
    let targetTabId = null;

    async function focusedTabId() {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab && tab.id) return tab.id;
      const [t2] = await chrome.tabs.query({ active: true });
      if (t2 && t2.id) return t2.id;
      throw new Error('找不到活动标签页');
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

    async function callTab(fn, args, tabId) {
      const id = tabId || (await currentTabId());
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
      const tabId = await currentTabId();
      const m = mode === 'full' || mode === 'delta' ? mode : 'auto';
      let r = await callTab(PAGE.snapshotPage, [120, m === 'auto' ? 'delta' : m], tabId);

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

      if (r && r.mode === 'delta' && !r.newElements) {
        return `页面无变化（${r.count} 个可交互元素，id 不变，可直接用之前的 id）` + (siteLine ? '\n\n' + siteLine : '');
      }
      if (r && r.mode === 'delta') {
        return [
          `增量快照 —— URL: ${r.url}`,
          `新增元素（${r.newCount || 0} 个，id 仅本次新增的有效）:`,
          r.newElements || '(无)',
          `消失元素: ${r.goneCount} 个 | 滚动变化: ${r.scrollChanged ? '是' : '否'} | 页高变化: ${r.heightChanged ? '是' : '否'}`,
          '未列出的元素 id 保持不变，可以继续用；需要完整列表时调用 browser_snapshot({mode:"full"})。',
          siteLine ? '\n' + siteLine : '',
        ].join('\n');
      }
      return [
        `URL: ${r.url}`,
        `标题: ${r.title}`,
        `滚动位置: ${r.scrolled} / 页高 ${r.pageHeight}（视口 ${r.viewportHeight}）`,
        r.framesSame || r.framesCross ? `内嵌框架：同源 ${r.framesSame} 个（已穿透扫描）、跨域 ${r.framesCross} 个（无法操作）` : '',
        siteLine,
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
          properties: { id: { type: 'string', description: '元素 id，形如 ek3f9_1_12（含快照代号，只对最近一次 snapshot 有效）' }, reason: { type: 'string', description: '一句话说明点击目的' } },
          required: ['id'],
        },
        run: async (input) => {
          const tabId = await currentTabId();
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
          const tabId = await currentTabId();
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
          const tabId = await currentTabId();
          const r = await callTab(PAGE.scrollPage, [input.dy || 600], tabId);
          await sleep(600);
          return `已滚动 ${input.dy}px（原 ${r.before} / 页高 ${r.pageHeight}）`;
        },
      },
      {
        name: 'browser_list_tabs',
        description: '列出当前窗口的所有标签页（id / 标题 / URL / 是否当前操作目标）。要操作其他标签页前先调用它拿 id。',
        input_schema: { type: 'object', properties: {}, required: [] },
        run: async () => {
          const tabs = await chrome.tabs.query({ currentWindow: true });
          const cur = await currentTabId().catch(() => null);
          if (!tabs.length) return '当前窗口没有标签页';
          const lines = tabs.map((t) => {
            const marks = [];
            if (t.active) marks.push('浏览器当前活动');
            if (t.id === cur) marks.push('★ 我的操作目标');
            if (t.status && t.status !== 'complete') marks.push('加载中');
            if (t.discarded) marks.push('已休眠');
            const extra = marks.length ? '（' + marks.join('，') + '）' : '';
            const title = (t.title || '(无标题)').slice(0, 60);
            const u = String(t.url || '').slice(0, 110) || '(URL 尚未加载)';
            return `#${t.id} [第${(t.index ?? 0) + 1}个] ${extra}\n  ${title}\n  ${u}`;
          });
          return `共 ${tabs.length} 个标签页：\n\n` + lines.join('\n\n');
        },
      },
      {
        name: 'browser_switch_tab',
        description: '把操作目标切到另一个标签页。focus=false 表示只在后台接管、不把它激活到前台（只是要读内容时用这个，不要打断用户正在看的页面）。参数给 tabId 或 index 其一。',
        input_schema: {
          type: 'object',
          properties: {
            tabId: { type: 'integer', description: '标签页 id（来自 browser_list_tabs）' },
            index: { type: 'integer', description: '从 1 开始的序号' },
            focus: { type: 'boolean', description: '是否激活到前台，默认 true' },
          },
          required: [],
        },
        run: async (input) => {
          let t = null;
          if (input && input.tabId != null) t = await chrome.tabs.get(Number(input.tabId)).catch(() => null);
          else if (input && input.index != null) {
            const tabs = await chrome.tabs.query({ currentWindow: true });
            t = tabs[Math.max(0, Number(input.index) - 1)] || null;
          }
          if (!t) throw new Error('找不到该标签页，先调用 browser_list_tabs 看看现有标签页。');
          const focus = !(input && input.focus === false);
          if (focus) {
            await chrome.tabs.update(t.id, { active: true });
            if (t.windowId != null) await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
          }
          targetTabId = t.id;
          // 切过去之后旧页面的快照状态必然失效，主动清掉，避免模型拿旧 id 误操作
          await callTab(() => { try { delete globalThis.__dshSnap; delete globalThis.__dshReg; } catch (_) {} return true; }, [], t.id).catch(() => {});
          return `已切换操作目标：${tabLabel(t)}${focus ? '（已激活到前台）' : '（后台接管，用户看到的页面没变）'}\n注意：之前的元素 id 全部失效，请重新 browser_snapshot。`;
        },
      },
      {
        name: 'browser_open_tab',
        description: '新开标签页。background=true 表示后台打开（不抢焦点），之后要 browser_switch_tab 切过去才能操作它。',
        input_schema: { type: 'object', properties: { url: { type: 'string' }, background: { type: 'boolean' } }, required: ['url'] },
        run: async (input) => {
          let url = String(input.url || '').trim();
          if (!/^https?:\/\//i.test(url)) url = 'https://' + url.replace(/^\/+/, '');
          const bg = !!input.background;
          let t = await chrome.tabs.create({ url, active: !bg });
          if (!bg && t && t.id != null) targetTabId = t.id;
          // 等页面真正加载完再回报，否则模型会看到「(无标题)」误判成打开失败
          const loaded = t && t.id != null ? await waitForLoad(t.id, 12000) : t;
          if (loaded) t = loaded;
          const note = t && t.status !== 'complete' ? '\n（仍在加载，稍后可用 browser_list_tabs 复查）' : '';
          return `已${bg ? '后台' : '前台'}打开：${tabLabel(t)}${bg ? '\n（在后台，要操作它请先 browser_switch_tab）' : '\n（已设为操作目标，可直接 snapshot）'}${note}`;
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
          await chrome.tabs.remove(id);
          const wasTarget = targetTabId === id;
          if (wasTarget) targetTabId = null;
          return `已关闭：${tabLabel(t)}${wasTarget ? '\n（操作目标已交还给浏览器活动标签）' : ''}`;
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
      let host = '';
      try {
        meta = await callTab(PAGE.elementMeta, [id], tabId);
        const tab = await chrome.tabs.get(tabId);
        host = tab && tab.url ? new URL(tab.url).hostname : '';
      } catch (_) {}

      const rule = getSiteRule(host);
      const tier = getTier();

      // 读不到元素元信息时不放行、也不弹卡 —— 直接拒绝并让模型重新快照
      // （弹卡让用户批准一个「(未知元素)」既没意义又可能卡住自动流程）
      if (!meta || !meta.found) {
        const why = (meta && meta.error) || '无法读取元素信息';
        onLog({ type: 'notice', level: 'warn', text: `未执行：${why}` });
        return { allow: false, note: `未执行（${why}）。请重新调用 browser_snapshot 拿最新 id 后重试。` };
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

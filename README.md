# DeepSeek 浏览器助手

MV3 侧边栏 AI 助手：读当前页面、点按钮、填表单、联网搜索，并且**支持 Skill 与 MCP 两种扩展方式** —— 加能力不用改核心代码。

运行时零依赖（原生 JS + MV3），`chrome.scripting` 注入页面执行。

---

## 快速开始

```bash
node dev/build.mjs
```

Chrome → `chrome://extensions` → 开发者模式 → 「加载已解压的扩展程序」→ 选 **`dist/`** → 点工具栏图标打开侧栏 → 设置里填 DeepSeek API Key。

> 必须选 `dist/`：直接加载仓库根目录会把 `dev/`、`.research/` 一起打进扩展。

---

## 架构：运行时在侧栏页，不在 Service Worker

```
sidepanel.html/.css/.js      侧栏 UI + agent 运行时（会话、流式、工具卡、审批卡）
   ├─ lib/host-chrome.js     浏览器工具 + 站点规则 + 危险动作分级
   ├─ lib/mcp.js             MCP 客户端（Streamable HTTP）
   ├─ lib/skills.js          Skill 解析 / 合并 / 索引
   ├─ lib/agent.js           agent 循环（宿主无关）
   ├─ lib/deepseek.js        DeepSeek 客户端 + 流式收集
   ├─ lib/markdown.js        安全 Markdown
   └─ lib/page-fns.js        注入页面的快照与操作函数

background.js                只剩「点图标开侧栏」（3 个事件监听）
```

**为什么这么放**：MV3 的 Service Worker 空闲约 30 秒会被回收，面板与 SW 之间的 port 一断，`postMessage` 就静默失败——表现为"点了发送没反应"。把运行时放进侧栏页后，**port、心跳、消息重发这些防御性代码全部删掉**，故障类从根上消失。侧栏页本身就有 `scripting` / `tabs` / `storage` 权限，`fetch` 到 `api.deepseek.com` 也走 `host_permissions`，不需要 SW 中转。

### 两种对话模式（不能混用）

| 模式 | 工具集 | 联网 | 费用 |
|---|---|---|---|
| **Agent** | 5 个浏览器工具 + `web_search`/`read_url`/`load_skill` + MCP 工具 | 自己调 REST `/v1/tools/search`、`/v1/tools/fetch` | 搜索 5 元/千次 |
| **Chat** | 只有服务端工具 `deepseek_web_search`/`deepseek_read_url` | 模型在服务端搜索 | **免服务费**，只算 token |

这是实测结论，和文档写的"可以混用"不同：Chat Completions 里混装会**静默丢弃**服务端搜索；Anthropic 端点上混装虽然 200，但一旦本轮触发深度搜索，模型视野被搜索子工具占据、自定义工具被遮蔽。所以硬隔离。

---

## 扩展能力的三种方式

```
① Skill（零代码）   改一个 .md 文件就能加              ✅
② MCP 客户端        填个 URL 接外部工具服务器          ✅
③ 工具源码          写 lib/host-chrome.js 里的新工具    （贡献者层）
```

### ① Skill

一段带站点知识的操作步骤，Markdown + frontmatter。**渐进式披露**：system prompt 里只放「id + 名字 + 描述 + 何时用」，正文靠 `load_skill` 工具按需取 —— 装 40 个 skill 的开销约 40 行文本。

```markdown
---
id: jd-price-compare
name: 京东商品比价与购买建议
description: 读出价格规格，对比市场价，判断是否值得买
when: 当前页面是商品详情页，且用户问「值不值」
requires: [browser_snapshot, web_search]
---
# 步骤
1. ...
```

添加方式：侧栏 ✦ →「导入自己写的 skill」→ 粘贴 → **立即生效**。也可以「从 URL 拉取」一个 `.md`，或「导出全部」把自定义 skill 拼成一个文件分享。内置示例：`news-digest`、`jd-price-compare`。

### ② MCP

侧栏 ⛓ → 填名称 + URL（可选请求头 JSON）→「添加并测试」，会自动握手并列出工具，工具以 `mcp__<服务器>__<工具名>` 挂进 agent。

- 只支持 **Streamable HTTP**：MV3 不能 spawn 子进程，stdio 服务器得先用 `mcp-proxy` 之类转成 HTTP。
- 支持 `application/json` 与 `text/event-stream` 两种响应、`Mcp-Session-Id` 会话、`tools/list` 分页、`isError` 结果。
- 单个服务器连不上只影响它自己，不会拖垮整轮对话。

---

## 上下文压缩

长对话不会撑爆。估算 token 超过预算（24k）时，把**较老的完整轮次**交给模型压成一段工作记录，摘要注入 system prompt，`messages` 只保留最近几轮。

切点是关键：只能落在「用户发起的普通消息」之前，保证 head 里的 `tool_use` / `tool_result` 一定成对、tail 一定从干净的用户轮开始。`dev/test-compact.mjs` 用穷举 `keepTail` 的方式盯着这条不变量。

摘要提示词里**明确要求不保留页面元素 id** —— id 在刷新后必定失效，留在摘要里只会诱导模型误点。

## 安全：分层，而不是靠提示词

| 层 | 做法 |
|---|---|
| **动作分级** | `forbidden`（密码字段，永远拒绝）/ `payment`（支付、下单、结算、购买、转账、退款 → 必须确认）/ `submit`（提交、发送、删除、保存、授权 → 按站点规则）/ `read`（放行） |
| **判定依据** | 执行前注入 `elementMeta(id)` 读 `tag/type/label`，**不看模型自述**。模型说"这个按钮很安全"没用 |
| **元素 id 防误点** | id 形如 `e3_12`（`e{快照代号}_{序号}`）。**旧快照的 id 永远不会命中新快照的元素** —— 页面变了就必然报错让你重新快照，而不是静默点到别的按钮上 |
| **穿透但不越权** | open shadow root 与同源 iframe 会一起扫描；跨域 iframe 只计数、不操作 |
| **权限档位** | 三档可切：**严格**（提交类一律确认）/ **标准**（按站点规则，未配置则询问）/ **自动**（提交类直接放行）。支付类在三档下都必须确认，密码字段永远拒绝 |
| **站点规则** | 按域名设 放行 / 询问 / 禁止；审批卡上还有一键「本站点始终允许」，点完该站点提交类不再询问（支付类仍然会问） |
| **Skill / MCP 绕不过去** | 门禁在工具层，不在提示词层。恶意 skill 或恶意 MCP 服务器可以说服模型，但点不动危险按钮 |
| **数据最小化** | API Key 只存 `chrome.storage.local`，只发往 `api.deepseek.com`；Markdown 先整体转义；链接仅允许 `http/https/mailto/#/` |

---

## 已验证 / 未验证

**已实测（真 Chrome + 自动化测试）**

- DeepSeek 流式解析、多轮工具循环、证据驱动的拒绝执行（比价发现贵 60% 就拒绝下单）
- 审批闭环：支付类点击 → 确认卡（标题区分「支付/下单类」与「提交类」）→ 允许执行 / 拒绝后模型如实回报"页面保持原状"
- **增量快照**：同页二次调用返回"页面无变化（6 个可交互元素）"
- **上下文压缩**：`dev/test-compact.mjs` 19 项全通过（含穷举 keepTail 验证切点不拆散工具对）
- **DOM 穿透**：`dev/fixtures/dom-test.html` **18 项**全通过 —— open shadow root 内的按钮/输入框、同源 iframe 内的按钮都能读、能点、能输入；旧 id 会被准确拒绝；还有一组**「序列化执行」**测试（用 `new Function` 只保留函数源码，模拟 `chrome.scripting` 的隔离世界）
- **MCP**：`dev/test-mcp.mjs` 18 项全通过（JSON + SSE、会话头、错误隔离、多服务器）；UI 里接入本地服务器后模型成功调用 `mcp__…__add` 得到 579
- **Skill**：导入 → 立即出现在列表 → 模型调 `load_skill` 取正文并按步骤执行；解析器 24 项测试
- `chrome --pack-extension` 打包成功

**未验证**

- 真实站点上的注入效果（超复杂 DOM、跨域 iframe）
- 自动化装载扩展：本机 Chrome 158 已彻底移除 `--load-extension`（连日志都不提路径），`dev/e2e.mjs` 跑不通，只能手动加载。**Playwright 的 `launchPersistentContext` 走的是同一个开关，同样会被挡** —— 所以在当前 Chrome 上做不了自动化装载的回归，替代方案是 `dev/preview.html`（跑的是真实产品代码，只有 chrome.* 被 stub）

---

## 已知限制 / 待办

- [ ] 跨域 iframe：只能计数，不能操作（需要 `allFrames` 注入 + 每帧独立注册表，改动较大）
- [ ] 封闭 shadow root（`mode: "closed"`）：标准无法从外部访问
- [ ] MCP 通知（`notifications/tools/list_changed`）不处理，每轮重新拉取工具列表
- [ ] OAuth 类 MCP 服务器（目前只支持静态 Header 鉴权）
- [ ] 截图兜底（需要多模态模型，DeepSeek 文本模型不适用）
- [ ] Skill 无签名校验：从 URL 导入时无法验证来源，需要自己看清内容再导入

---

## 开发

```bash
node dev/serve.mjs          # preview：http://127.0.0.1:8099/dev/preview.html
node dev/test-compact.mjs   # 上下文压缩切点与摘要请求（19 项）
node dev/test-skills.mjs    # Skill 解析/合并/索引（24 项）
node dev/test-mcp.mjs       # MCP 客户端端到端（18 项，自带测试服务器）
node dev/probe.mjs          # DeepSeek 能力探针（端点差异、混合工具、流式结构）
node dev/mcp-test-server.mjs  # 独立的 MCP 测试服务器（8098）
node dev/build.mjs          # 产出 dist/
node dev/e2e.mjs            # 真 Chrome 端到端（需 Chrome 仍支持 --load-extension）
```

`dev/fixtures/dom-test.html` 是页面侧的回归页：造出 shadow root + 同源 iframe + 普通元素，验证快照穿透、点击、输入、旧 id 拒绝。浏览器打开 `http://127.0.0.1:8099/dev/fixtures/dom-test.html` 即可（17 项断言）。

## 踩过的坑（都留了测试）

| 坑 | 现象 | 教训 |
|---|---|---|
| **注入函数必须完全自包含** | 快照正常、点击/输入全部报错 `Cannot read properties of null (reading 'tag')` | `executeScript({func})` **只序列化函数自身源码**，注入到隔离世界后拿不到任何外层变量。当时把"按 id 取元素"抽成了外层 `resolveEl`，于是 `snapshotPage`（自包含）能用，另外三个（引用了它）全挂 |
| **注入函数不能 throw** | 友好错误（"id 来自第 1 次快照…"）全都退化成"页面脚本没有返回结果" | `executeScript` 会**吞掉**注入函数抛出的异常，只留一个空结果。现在页面侧统一 `return {__err: '...'}`，由 `host-chrome` 还原成真实错误 —— 这个 pattern 也是 Cebian 注释里踩过的 |
| **id 跨快照复用会误点** | 重新快照后旧 id 静默指向新元素 | id 带上快照代号 `e{gen}_{序号}`，旧 id 必然报错 |
| **SW 被回收后 port 静默失效** | 点发送毫无反应，无报错 | 运行时放进侧栏页，彻底不用 port |
| **服务端搜索与自定义工具混装会静默降级** | HTTP 200，但模型说"我没有联网搜索工具" | 两种模式硬隔离 |

`dev/preview.html` 是这套东西的主要回归手段：它 stub 掉 `chrome.*`，但 **agent 循环、工具、Skill、MCP、UI 全部是产品代码**，页面换成一个假京东商品页。参数：`?key=sk-xxx&mode=agent|chat`。

---

## 参考

- [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo)（MIT）— UI 交互形态与 Anthropic 协议选择
- [nanobrowser](https://github.com/nanobrowser/nanobrowser)（Apache-2.0）— 浏览器控制层三原则（稳定元素引用 / 真实输入 / 动作回执）
- [Model Context Protocol](https://modelcontextprotocol.io) — Streamable HTTP 传输
- [DeepSeek 联网工具](https://api-docs.deepseek.com/zh-cn/guides/web_tools/)、[Search/Fetch API](https://api-docs.deepseek.com/zh-cn/guides/search/)
- [Cebian](https://github.com/maotoumao/Cebian)（AGPL-3.0）— pointer 事件序列与 DPR 修正的实现细节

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

**只有跑测试脚本才需要 `.env`**（产品本身不需要任何文件和密钥）：

```powershell
Copy-Item .env.example .env      # 然后填 DEEPSEEK_API_KEY=sk-...
```

详细的密钥放置位置、三层测试、真浏览器 E2E 与排障见 **[docs/dev-setup.md](docs/dev-setup.md)**。

> **接手这个项目？先读 [docs/HANDOFF.md](docs/HANDOFF.md)** —— 自包含的交接说明：架构地图、不可违背的约束、待办优先级、验证方法。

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

## 工具集

| 工具 | 说明 |
|---|---|
| `browser_snapshot` | URL/标题/滚动位置 + **带 id 的可交互元素清单** + 正文摘要。默认增量：同页第二次调用只返回新增元素 |
| `browser_click` / `browser_type` | 按 id 点击 / 输入（原生 setter + input/change，可回车提交） |
| `browser_scroll` / `browser_navigate` | 滚动 / 在当前操作标签页跳转 |
| `browser_list_tabs` | 列出当前窗口所有标签页，标出「浏览器活动」与「★ 操作目标」 |
| `browser_switch_tab` | 切换操作目标（按 id 或序号），并激活到前台 |
| `browser_open_tab` / `browser_close_tab` | 新开（可后台）/ 关闭标签页 |
| `web_search` / `read_url` | REST 搜索 / 抓取（含 `authority`、`rerank_score`） |
| `load_skill` | 取 Skill 正文（渐进式披露） |
| `mcp__<server>__<tool>` | MCP 服务器提供的工具 |

## 跨标签

**目标标签页是显式状态**，不隐式跟随浏览器焦点 —— 否则你在操作中途切一下 tab，agent 就会在你不注意的页面上点东西。

- 默认目标 = 浏览器活动标签
- `browser_switch_tab` 之后目标**固定**在该页，直到你再切或关掉它
- `switch_tab` 支持 **`focus:false`**：只在后台接管、不把页面拉到前台。只是要读别的标签页时用它，不打断用户当前操作
- `browser_open_tab` 前台打开会自动接管为目标；`background:true` 只开不接管，并会等页面加载完再回报标题
- 目标页被关掉 → 自动回退到「跟随活动标签」
- 快照里始终有一行 `当前操作标签页：#2「标题」URL`，模型每次都知道自己在哪

**为什么 id 里要带随机 token**：每个标签页的快照计数器都从 1 开始，`e1_3` 在 A 页和 B 页都可能合法。若模型拿 A 的 id 去操作 B，而 B 恰好也有 `e1_3`，就会**静默点到 B 里编号相同的另一个元素**。现在 id 是 `ehbdm_1_3`（`e{每页随机 token}_{快照代数}_{序号}`），跨页碰撞不可能发生；切换标签页时还会主动清掉目标页的快照状态。

### 怎么测跨标签

先开两个可辨别来源的页面（本仓库自带，互相独立）：

```
http://127.0.0.1:8099/dev/fixtures/tab-a.html
http://127.0.0.1:8099/dev/fixtures/tab-b.html
```

它们各有「在 X 里点一下」按钮和输入框，**只有被真正操作时**才会往自己的记录区追加一行。

| 步骤 | 说给助手的话 | 期望看到 |
|---|---|---|
| 1 | 列出所有标签页 | 全部标签页，其中一个标「★ 我的操作目标」 |
| 2 | 切到 B，点一下它的按钮 | 浏览器聚焦到 B；**B 的记录多一行**，A 的不变 |
| 3 | 回到 A，在它的输入框里写 hello | 只有 A 的输入框被写入 |
| 4 | 后台新开 https://example.com，不要切过去 | 多一个标签页，焦点与操作目标都不变 |
| 5 | 读一下第 4 步那个页面的标题（不要切过去） | 模型应传 `focus:false`，读完后你看到的页面没变 |
| 5 | 关掉第 4 步那个标签页 | 数量回到原样；若关的是目标则回退给活动标签 |

**第 2 步是核心判据：看哪一页的记录变了**，比看模型怎么描述可靠得多。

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

### 密钥放哪、怎么防泄漏

- **产品代码里没有任何密钥。** API Key 只存在 `chrome.storage.local`，由用户在扩展设置里自己填，只发往 `api.deepseek.com`。
- 测试脚本一律从环境变量读：`$env:DEEPSEEK_API_KEY="sk-..."; node dev/e2e-edge.mjs`。
- `.gitignore` 挡掉 `.env*`、`*.key`、`*.pem`、`*.p12`、`secrets*.json`、`.research/`、`dist/`。
- **pre-commit 扫描**（仓库自带，防止源码里写死一行 key）：

  ```bash
  git config core.hooksPath dev/git-hooks   # 一次性启用
  ```

  之后如果暂存内容里出现 `sk-` 开头的长串，提交会被直接拒绝并指出文件与行号。
  `.gitignore` 只能挡住「整个文件」，挡不住「源码里硬编码」——这一层补的就是这个缺口。

## 上下文压缩

长对话不会撑爆。估算 token 超过预算（24k）时，把**较老的完整轮次**交给模型压成一段工作记录，摘要注入 system prompt，`messages` 只保留最近几轮。

切点是关键：只能落在「用户发起的普通消息」之前，保证 head 里的 `tool_use` / `tool_result` 一定成对、tail 一定从干净的用户轮开始。`dev/test-compact.mjs` 用穷举 `keepTail` 的方式盯着这条不变量。

摘要提示词里**明确要求不保留页面元素 id** —— id 在刷新后必定失效，留在摘要里只会诱导模型误点。

## 安全：分层，而不是靠提示词

| 层 | 做法 |
|---|---|
| **动作分级** | `forbidden`（密码字段，永远拒绝）/ `payment`（支付、下单、结算、购买、转账、退款 → 必须确认）/ `submit`（提交、发送、删除、保存、授权 → 按站点规则）/ `read`（放行） |
| **判定依据** | 执行前注入 `elementMeta(id)` 读 `tag/type/label`，**不看模型自述**。模型说"这个按钮很安全"没用 |
| **元素 id 稳定 + 防误点** | id 形如 `ehbdm_1_3`（`e{每页随机 token}_{首次出现时的快照代数}_{序号}`）。**元素没变，id 就不变**（跨快照可继续用）；元素被移除则 id 失效。token 保证跨标签页/跨页面不会撞号 |
| **穿透但不越权** | open shadow root 与同源 iframe 会一起扫描；跨域 iframe 只计数、不操作 |
| **权限档位** | 三档可切：**严格**（提交类一律确认）/ **标准**（按站点规则，未配置则询问）/ **自动**（提交类直接放行）。支付类在三档下都必须确认，密码字段永远拒绝 |
| **站点规则** | 按域名设 放行 / 询问 / 禁止；审批卡上还有一键「本站点始终允许」，点完该站点提交类不再询问（支付类仍然会问） |
| **Skill / MCP 绕不过去** | 门禁在工具层，不在提示词层。恶意 skill 或恶意 MCP 服务器可以说服模型，但点不动危险按钮 |
| **审批可追溯** | 每次拦截/放行都会把决策写进工具结果（`（用户已确认 · 提交类 · item.jd.com）`）。跑完重渲染、复制对话、模型复盘时都还在 —— 不会出现"说好要确认却没确认"的错觉 |
| **状态可见** | 快照里带一行「站点规则 / 权限档位」，模型每次读页面都知道当前是放行还是要问，不用猜 |
| **数据最小化** | API Key 只存 `chrome.storage.local`，只发往 `api.deepseek.com`；Markdown 先整体转义；链接仅允许 `http/https/mailto/#/` |

---

## 已验证 / 未验证

**已实测（真 Chrome + 自动化测试）**

- DeepSeek 流式解析、多轮工具循环、证据驱动的拒绝执行（比价发现贵 60% 就拒绝下单）
- 审批闭环：支付类点击 → 确认卡（标题区分「支付/下单类」与「提交类」）→ 允许执行 / 拒绝后模型如实回报"页面保持原状"；三档权限 + 站点规则 + 「本站点始终允许」实测生效，且决策会写进工具结果
- **增量快照**：同页二次调用返回"页面无变化（6 个可交互元素）"
- **上下文压缩**：`dev/test-compact.mjs` 19 项全通过（含穷举 keepTail 验证切点不拆散工具对）
- **DOM 穿透**：`dev/fixtures/dom-test.html` **20 项**全通过 —— open shadow root 内的按钮/输入框、同源 iframe 内的按钮都能读、能点、能输入；同一元素跨快照 id 不变、移除后失效；还有一组**「序列化执行」**测试（用 `new Function` 只保留函数源码，模拟 `chrome.scripting` 的隔离世界）
- **真浏览器端到端**：`dev/e2e-edge.mjs` 12/12 通过 —— 独立 Edge 实例装载 `dist/`，打开真页面，跑一轮真实对话，**以页面自己的操作日志为判据**（页面记录到「输入框被写入 hello」+「按钮被点击」）；一次运行 6 秒，无报错
- **MCP**：`dev/test-mcp.mjs` 18 项全通过（JSON + SSE、会话头、错误隔离、多服务器）；UI 里接入本地服务器后模型成功调用 `mcp__…__add` 得到 579
- **Skill**：导入 → 立即出现在列表 → 模型调 `load_skill` 取正文并按步骤执行；解析器 24 项测试
- **跨标签**：列/切/开（可后台）/关四个工具实测通过；目标固定不跟随焦点，切换后旧 id 失效；id 带每页随机 token，杜绝跨页同号误点
- `chrome --pack-extension` 打包成功

**未验证**

- 真实站点上的注入效果（超复杂 DOM、跨域 iframe）
- 自动化装载扩展：本机 Chrome 158 已彻底移除 `--load-extension`（连日志都不提路径），`dev/e2e.mjs` 跑不通，只能手动加载。**Playwright 的 `launchPersistentContext` 走的是同一个开关，同样会被挡** —— 所以在当前 Chrome 上做不了自动化装载的回归，替代方案是 `dev/preview.html`（跑的是真实产品代码，只有 chrome.* 被 stub）

---

## 已知限制 / 待办

- [ ] 跨窗口：目前只操作当前窗口，别的 Chrome 窗口里的标签页看不到
- [ ] 标签页分组（tab group）：没有做分组管理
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
```

### 真浏览器端到端（能验真扩展）

Chrome 158 已移除 `--load-extension`，改用**独立 Edge 实例**（独立 profile，不碰日常浏览器）。启动命令、密钥准备、注意事项与排障全部写在 **[docs/dev-setup.md](docs/dev-setup.md)**。

```bash
node dev/e2e-edge.mjs 9333      # key 从 .env 读，前置：Edge 实例已起、preview 服务器在跑
```

它会检查：扩展是否加载、工具调用序列、工具结果有无报错、以及**目标页面自己记录的操作日志**（最硬的判据）。

辅助脚本：`dev/attach.mjs`（连任意 CDP 端口看 target）、`dev/probe-cdp3.mjs`（枚举本机 chrome/edge 调试端口）。

`dev/fixtures/dom-test.html` 是页面侧的回归页：造出 shadow root + 同源 iframe + 普通元素，验证快照穿透、点击、输入、id 稳定性、序列化执行。浏览器打开 `http://127.0.0.1:8099/dev/fixtures/dom-test.html` 即可（20 项断言）。

## 踩过的坑（都留了测试）

| 坑 | 现象 | 教训 |
|---|---|---|
| **注入函数必须完全自包含** | 快照正常、点击/输入全部报错 `Cannot read properties of null (reading 'tag')` | `executeScript({func})` **只序列化函数自身源码**，注入到隔离世界后拿不到任何外层变量。当时把"按 id 取元素"抽成了外层 `resolveEl`，于是 `snapshotPage`（自包含）能用，另外三个（引用了它）全挂 |
| **注入函数不能 throw** | 友好错误（"id 来自第 1 次快照…"）全都退化成"页面脚本没有返回结果" | `executeScript` 会**吞掉**注入函数抛出的异常，只留一个空结果。现在页面侧统一 `return {__err: '...'}`，由 `host-chrome` 还原成真实错误 —— 这个 pattern 也是 Cebian 注释里踩过的 |
| **id 跨快照复用会误点** | 重新快照后旧 id 静默指向新元素 | 一开始我改成"每次快照全换代"，结果**每个动作都让所有 id 失效**：输入完再点按钮就找不到 id，模型只能多跑一轮 full 快照，实测直接把流程卡死（还误触发了一次审批卡）。最终方案是**按元素身份复用 id**：元素没变 id 不变，新增元素才拿新 id，移除则失效。`dev/fixtures/dom-test.html` 里有「同一元素跨快照保持同一 id」的断言 |
| **SW 被回收后 port 静默失效** | 点发送毫无反应，无报错 | 运行时放进侧栏页，彻底不用 port。**副作用**：重载扩展时旧面板页仍会跑旧代码，报 `disconnected port object` —— 关掉侧栏重开即可 |
| **服务端搜索与自定义工具混装会静默降级** | HTTP 200，但模型说"我没有联网搜索工具" | 两种模式硬隔离 |

`dev/preview.html` 是这套东西的主要回归手段：它 stub 掉 `chrome.*`，但 **agent 循环、工具、Skill、MCP、UI 全部是产品代码**，页面换成一个假京东商品页。参数：`?key=sk-xxx&mode=agent|chat`。

---

## 排障

设置面板标题右侧有版本号（如 `v0.3.0`），点 **「运行诊断」** 会就地打印权限、页面注入与 MCP 状态。

| 现象 | 原因 / 处理 |
|---|---|
| `Uncaught Error: Attempting to use a disconnected port object` | **旧面板页残留**：重载扩展时已打开的侧栏不会自动关闭，旧 JS 的心跳还在跑。**关掉侧栏重新打开**即可；当前版本没有任何长连接，结构上不会再出现 |
| 点了发送没反应、状态栏空白 | 老版本的 SW-port 问题，已随"运行时移入侧栏页"消失；若仍遇到，看版本号是否还是旧版 |
| 报 `页面脚本执行失败：...` | 注入函数抛了真实异常，消息即原因 |
| 报 `没有返回结果` | 注入函数引用了外层变量（必须自包含）或页面正在跳转 |
| 注入测试失败 | 当前是 `chrome://` / 商店页等受保护页面 |
| 元素 id 报"属于更早的快照或另一个标签页" | 页面变了或切了标签页，重新 `browser_snapshot` |

## 参考

- [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo)（MIT）— UI 交互形态与 Anthropic 协议选择
- [nanobrowser](https://github.com/nanobrowser/nanobrowser)（Apache-2.0）— 浏览器控制层三原则（稳定元素引用 / 真实输入 / 动作回执）
- [Model Context Protocol](https://modelcontextprotocol.io) — Streamable HTTP 传输
- [DeepSeek 联网工具](https://api-docs.deepseek.com/zh-cn/guides/web_tools/)、[Search/Fetch API](https://api-docs.deepseek.com/zh-cn/guides/search/)
- [Cebian](https://github.com/maotoumao/Cebian)（AGPL-3.0）— pointer 事件序列与 DPR 修正的实现细节

<div align="center">

# DeepSeek 浏览器助手

**能看见页面的侧边栏 AI —— 读懂你正在看的页面，动手操作，但危险动作先问你**

`Manifest V3` · `零运行时依赖` · `跨域 iframe` · `Skill / MCP 可扩展` · `MIT`

</div>

---

## 这是什么

一个跑在 Chrome 侧边栏里的 AI 助手。它不是把聊天框塞进浏览器，而是把**当前页面本身**变成模型的输入和输出：

- **读** —— 把页面整理成结构化快照：URL、标题、滚动位置、**带稳定 id 的可交互元素**、正文摘要
- **做** —— 按 id 点按钮、填输入框，走真实事件（原生 setter + `input` / `change`），不是伪造的 DOM 操作
- **管** —— 支付、下单、提交这类动作先过门禁和审批卡；模型自述"这个按钮很安全"不算数

加能力有两条不用改核心代码的路：写一个 Markdown 就是 **Skill**，填一个 URL 就接上 **MCP** 工具服务器。

## 快速开始

产品本身零依赖，只有构建 / 测试脚本需要 **Node.js 22+**。

```powershell
# 1. 构建：把运行时需要的文件复制进 dist/
node dev/build.mjs

# 2. 装扩展
#    chrome://extensions → 打开「开发者模式」→「加载已解压的扩展程序」→ 选 dist/
#    ⚠️ 必须选 dist/：直接加载仓库根目录会把 dev/、.research/ 一起打进扩展

# 3. 填 key
#    点工具栏图标 → 侧栏 ⚙ → DeepSeek API Key → 保存
#    key 只存 chrome.storage.local，只发往 api.deepseek.com
```

想先看看它长什么样、又不想花 token：`node dev/serve.mjs`，然后打开 <http://127.0.0.1:8099/dev/preview.html>。

preview 里 `chrome.*` 被 stub 掉，但 **agent 循环、工具、Skill、MCP、UI 全部是产品代码**，页面换成一个假的京东商品页。参数：`?key=sk-…&mode=agent|chat`。

> 只有跑测试脚本才需要 `.env`：`Copy-Item .env.example .env` 后填 `DEEPSEEK_API_KEY`。细节见 [docs/dev-setup.md](docs/dev-setup.md)。

## 它能做什么

| 能力 | 说明 |
|---|---|
| **页面快照** | 带 id 的可交互元素清单 + 正文摘要 + 滚动位置。默认增量：同页第二次调用只回报新增元素 |
| **点击 / 输入** | 原生 setter 和事件，可回车提交并等页面加载；跨快照 id 不变，能"先输入再点按钮" |
| **多标签** | 列 / 切 / 开（可后台）/ 关。操作目标是显式状态，**不跟着浏览器焦点跑** |
| **跨域 iframe** | 逐帧扫描主 frame 与所有子 frame（含跨域、含嵌套两级以上）；点的时候按 id→frame 路由到元素所在的 frame |
| **联网** | `web_search` / `read_url` 调 DeepSeek REST 搜索与抓取 |
| **长对话** | 超预算自动把老轮次压成工作记录，会话不会撑爆 |
| **可扩展** | Skill（Markdown 步骤）+ MCP（Streamable HTTP 工具服务器） |
| **安全阀** | 动作四级分类 + 审批卡 + 站点规则 + 三档权限，绕不过工具层 |

### 跨标签：目标页是显式状态

如果目标跟着浏览器焦点走，你在操作中途切一下 tab，agent 就会在你不注意的页面上点东西。所以：

- 默认目标 = 浏览器活动标签
- `browser_switch_tab` 之后目标**固定**，直到你再切或关掉它；目标被关 → 回退为跟随活动标签
- `switch_tab` 支持 `focus:false`：后台接管，不把页面拉到前台；`open_tab` 的 `background:true` 同理
- 快照里始终有一行 `当前操作标签页：#2「标题」URL`，模型每次都知道自己在哪

手动验一下：开 `dev/fixtures/tab-a.html` 和 `tab-b.html`（`node dev/serve.mjs` 之后），让助手"切到 B 点一下按钮"。**判据是页面自己的记录区 —— 哪一页多了一行**，比看模型怎么描述可靠得多。

### 跨域 iframe

登录、支付、客服大量嵌在跨域 frame 里，能不能操作它们决定了"能不能干活"。

- 快照用 `chrome.scripting` 的 `allFrames` 逐帧注入，每个 frame 各自扫描、各自持有元素注册表
- 跨域 frame 的元素行带 `[frame#N]` 前缀，快照头部给出 `[frame#N] host（跨域/同源）` 索引
- 单次快照最多扫 12 个 frame、列 200 行元素，被跳过的数量会写明，防止广告站把上下文撑爆

**已知边界**：`sandbox` 且没开 `allow-scripts` 的 frame 里页面脚本不执行 —— 能读到元素，但点了没有反应。这是沙箱语义，不是注入失败。

## Agent 还是 Chat

| 模式 | 工具集 | 联网方式 | 费用 |
|---|---|---|---|
| **Agent** | 9 个浏览器工具 + `web_search` / `read_url` / `load_skill` + MCP 工具 | 自己调 REST `/v1/tools/search`、`/v1/tools/fetch` | 搜索 5 元/千次 |
| **Chat** | 只有服务端工具 `deepseek_web_search` / `deepseek_read_url` | 模型在服务端搜索 | **免服务费**，只算 token |

两种模式**硬隔离，不能混用**。这是实测结论，和文档里"可以混用"不一致：Chat Completions 里混装服务端搜索 + 自定义工具会**静默丢弃**服务端搜索；Anthropic 端点上虽然返回 200，但一旦本轮触发深度搜索，模型视野被子搜索工具占据、自定义工具被遮蔽。

## 架构

运行时**全部在侧栏页里**，不经过 Service Worker：

```
sidepanel.html / .css / .js   侧栏 UI + agent 运行时（会话、流式、工具卡、审批卡）
├─ lib/host-chrome.js         浏览器工具、站点规则、动作分级、跨 frame 路由
├─ lib/agent.js               与宿主无关的 tool-use 循环（最多 12 步）
├─ lib/deepseek.js            DeepSeek 客户端 + 流式解析 + REST 搜索/抓取
├─ lib/compact.js             上下文压缩（切点规划 + 摘要请求）
├─ lib/skills.js              Skill 解析 / 合并 / 索引
├─ lib/mcp.js                 MCP 客户端（Streamable HTTP）
├─ lib/markdown.js            安全 Markdown（先转义再解析）
└─ lib/page-fns.js            注入页面执行的内联函数（必须完全自包含）
background.js                 只负责「点图标开侧栏」
skills/                       内置 Skill 示例
dev/                          构建、测试、探测、fixture 页面
docs/                         开发环境说明、交接文档
```

**为什么这么放**：MV3 的 Service Worker 空闲约 30 秒被回收，面板与 SW 之间的 port 一断，`postMessage` 就静默失败 —— 用户看到的是"点了发送没反应"。把运行时搬进侧栏页之后，**port、心跳、消息重发这些防御性代码全部删掉**，这一类故障从根上消失。侧栏页本来就有 `scripting` / `tabs` / `storage` 权限，`fetch` 到 `api.deepseek.com` 也走 `host_permissions`，不需要 SW 中转。

## 工具集

| 工具 | 说明 |
|---|---|
| `browser_snapshot` | 页面快照：可交互元素（带 id）+ 正文摘要 + 滚动位置，默认增量 |
| `browser_click` / `browser_type` | 按 id 点击 / 输入，`submit` 可回车提交并等加载 |
| `browser_scroll` / `browser_navigate` | 滚动 / 在当前操作标签页跳转 |
| `browser_list_tabs` | 列出当前窗口所有标签页，标出「浏览器活动」与「★ 操作目标」 |
| `browser_switch_tab` | 切换目标（id 或序号），可 `focus:false` 后台接管 |
| `browser_open_tab` / `browser_close_tab` | 新开（可后台）/ 关闭标签页 |
| `web_search` / `read_url` | REST 搜索 / 抓取（结果含 `authority`、`rerank_score`） |
| `load_skill` | 取 Skill 正文（渐进式披露） |
| `mcp__<server>__<tool>` | MCP 服务器提供的工具 |

**元素 id 为什么长这样**：`e{每页随机 token}_{快照代数}_{序号}`，例如 `ehbdm_1_3`。三件事同时成立：

1. **同页不撞号** —— 每个标签页有独立 token，避免"拿 A 页的 id 去点 B 页同号元素"的静默误点
2. **跨快照可复用** —— 元素没变，id 就不变；否则输入完再点按钮就找不到 id，模型只能重跑完整快照
3. **失效语义明确** —— 元素被移除或页面变了，旧 id 报错并提示重新快照

## 扩展能力的三种方式

```
① Skill（零代码）    写一个 .md 就能加能力           ✅ 普通用户
② MCP 客户端         填个 URL 接外部工具服务器       ✅ 普通用户
③ 工具源码           往 lib/host-chrome.js 加工具    贡献者
```

### ① Skill

一段带站点知识的操作步骤：Markdown + frontmatter。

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

**渐进式披露**：system prompt 里只放「id + 名字 + 描述 + 何时用」，正文靠 `load_skill` 按需取 —— 装 40 个 skill 的开销约 40 行文本。

添加方式：侧栏 **✦** → 粘贴导入（立即生效）、从 URL 拉取，或「导出全部」把自定义 skill 拼成一个文件分享。内置示例：`news-digest`、`jd-price-compare`。

### ② MCP

侧栏 **⛓** → 名称 + URL（可选请求头 JSON）→「添加并测试」，自动握手、列出工具，以 `mcp__<服务器>__<工具>` 挂进 agent。

- 只支持 **Streamable HTTP**：MV3 不能 spawn 子进程，stdio 服务器得先用 `mcp-proxy` 之类转成 HTTP
- 支持 `application/json` 与 `text/event-stream` 两种响应、`Mcp-Session-Id` 会话、`tools/list` 分页、`isError` 结果
- 单个服务器连不上只影响它自己，不会拖垮整轮对话

## 安全模型

安全靠分层，不靠提示词。

| 层 | 做法 |
|---|---|
| **动作分级** | `forbidden`（密码字段，永远拒绝）/ `payment`（支付、下单、结算、购买、转账、退款 → 必须确认）/ `submit`（提交、发送、删除、保存、授权 → 按站点规则）/ `read`（放行） |
| **判定依据** | 执行前注入 `elementMeta(id)` 读 `tag` / `type` / `label`，**不看模型自述** |
| **权限档位** | 严格（提交类一律确认）/ 标准（按站点规则，未配置则询问）/ 自动（提交类放行）。支付类三档都要确认，密码字段永远拒绝 |
| **站点规则** | 按域名设 放行 / 询问 / 禁止；审批卡上可一键「本站点始终允许」，但改变不了支付类和密码字段 |
| **Skill / MCP 绕不过去** | 门禁在工具层。恶意 skill 或 MCP 服务器可以说服模型，但点不动危险按钮 |
| **审批可追溯** | 每次拦截/放行都把决策写进工具结果（`（用户已确认 · 提交类 · item.jd.com）`），重渲染、复制对话后仍在 |
| **数据最小化** | Key 只存在 `chrome.storage.local`；Markdown 先整体转义；链接仅允许 `http/https/mailto/#/` |

## 上下文与成本

- **预算**：估算 token（中英混排按 3 字符 ≈ 1 token）超过 **24k** 时触发压缩 —— 较老的完整轮次交给模型压成一段工作记录，摘要注入 system prompt，`messages` 只保留最近几轮
- **切点**：只能落在「用户发起的普通消息」之前，保证 head 里的 `tool_use` / `tool_result` 一定成对、tail 一定从干净的用户轮开始；`dev/test-compact.mjs` 穷举 `keepTail` 盯着这条不变量
- **摘要不带元素 id**：id 刷新后必定失效，留在摘要里只会诱导模型误点

## 开发与测试

```powershell
node dev/build.mjs           # 产出 dist/（只复制扩展真正需要的文件）
node dev/serve.mjs           # preview 服务器（8099）
node dev/test-compact.mjs    # 上下文压缩切点与摘要请求（19 项）
node dev/test-skills.mjs     # Skill 解析 / 合并 / 索引（24 项）
node dev/test-mcp.mjs        # MCP 客户端端到端（18 项，自带测试服务器）
node dev/mcp-test-server.mjs # 独立的 MCP 测试服务器（8098）
node dev/probe.mjs           # DeepSeek 能力探针（端点差异、混合工具、流式结构）
```

页面侧回归页：`http://127.0.0.1:8099/dev/fixtures/dom-test.html`（22 项断言）—— open shadow root、同源 iframe、id 跨快照稳定性、"序列化执行"（用 `new Function` 只保留函数源码，模拟注入到隔离世界）。

### 真浏览器 E2E

Chrome 158 移除 `--load-extension` 之后，真扩展只能这么验：**独立 Edge + CDP 装载**（不碰日常浏览器的 profile）。

```powershell
node dev/build.mjs
powershell -File dev/start-edge.ps1 -Fresh     # 打印 pid 与调试端口（默认 9333）
node dev/e2e-frames.mjs 9333                   # 跨域 iframe：24 项，不调模型、免费
node dev/e2e-edge.mjs 9333                     # 模型端到端：12 项，真实调 DeepSeek
taskkill /PID <pid> /T /F                      # 用完关掉
```

两个脚本的判据都一样：**目标页面自己记录的操作日志**，不看模型自述。`e2e-frames` 用 `dev/fixtures/frames.html`（`127.0.0.1` 与 `localhost` 天然跨域，还能帧套帧，外加一个 `sandbox` 框架验证"某个 frame 注入不可用也不能拖垮整体"）。

辅助脚本：`dev/ext-id.mjs`（取扩展 id 并确认扩展页真能用）、`dev/probe-ext-state.mjs`（扩展是「能用」还是「被阻止」）、`dev/attach.mjs`（连任意 CDP 端口看 target）、`dev/probe-cdp3.mjs`（枚举本机调试端口）。

启动语义、密钥放置、排障清单全部在 **[docs/dev-setup.md](docs/dev-setup.md)**；接手项目先读 **[docs/HANDOFF.md](docs/HANDOFF.md)**。

## 现状

**已实测**（真 Chrome/Edge + 自动化）

- 流式解析、多轮工具循环、证据驱动的拒绝执行（比价发现贵 60% 就不下单）
- 审批闭环：支付类点击 → 确认卡 → 允许 / 拒绝后模型如实回报"页面保持原状"；三档权限、站点规则、「本站点始终允许」均实测生效
- 增量快照、上下文压缩、DOM 穿透（22 项）、跨域 iframe（24 项）、跨标签四个工具
- 模型端到端 12/12、MCP 18 项、Skill 解析 24 项全通过
- `chrome --pack-extension` 打包成功

**尚未验证**

- 真实站点上的效果：超复杂 DOM、层层嵌套的广告 / 支付 SDK
- 自动化装载扩展在 Chrome 上是否可行（Chrome 已移除该开关；Playwright 的 `launchPersistentContext` 走同一个开关，同样被挡）

## 已知限制与路线图

- [ ] **跨窗口** —— 目前只操作当前窗口，其他窗口的标签页看不到
- [ ] **标签页分组** —— 没有 tab group 管理
- [ ] **封闭 shadow root**（`mode: "closed"`）—— 标准无法从外部访问
- [ ] **sandbox frame** —— 未开 `allow-scripts` 的框架可读不可操作（沙箱语义）
- [ ] **MCP 通知** —— 不处理 `notifications/tools/list_changed`，每轮重新拉工具列表
- [ ] **OAuth 类 MCP** —— 目前只支持静态请求头鉴权
- [ ] **截图兜底** —— 需要多模态模型，DeepSeek 文本模型不适用
- [ ] **Skill 无签名** —— 从 URL 导入时无法验证来源，请先看清内容

<details>
<summary><b>设计笔记：踩过的坑（都留了测试）</b></summary>

| 坑 | 现象 | 教训 |
|---|---|---|
| 注入函数必须完全自包含 | 快照正常，点击/输入全部报 `Cannot read properties of null` | `executeScript({func})` **只序列化函数自身源码**，注入后拿不到任何外层变量。把"按 id 取元素"抽成外层函数，就等于让引用它的工具全挂 |
| 注入函数不能 throw | 友好错误退化成"页面脚本没有返回结果" | `executeScript` 会**吞掉**注入函数的异常。现在页面侧统一 `return {__err: '...'}`，由宿主还原成真实错误 |
| id 跨快照全换代会卡死流程 | 输入完再点按钮就找不到 id | 最终按元素身份复用 id：没变就不换，新增才发新号，移除则失效 |
| SW 被回收后 port 静默失效 | 点发送毫无反应、无报错 | 运行时搬进侧栏页，不再用长连接。副作用：重载扩展后旧面板页跑旧代码，关掉侧栏重开即可 |
| 服务端搜索 + 自定义工具混装 | HTTP 200，但模型说"我没有联网工具" | 两种模式硬隔离 |

</details>

## 排障

设置面板标题右侧有版本号，点 **「运行诊断」** 会就地打印权限、页面注入与 MCP 状态。

| 现象 | 原因 / 处理 |
|---|---|
| 点了发送没反应、状态栏空白 | 老版本的 SW-port 问题，已随"运行时移入侧栏页"消失；先看版本号是不是旧的 |
| `Attempting to use a disconnected port object` | 旧面板页残留：重载扩展时已打开的侧栏不会自动关闭。关掉侧栏重开 |
| `页面脚本执行失败：…` | 注入函数抛了真实异常，消息即原因 |
| `没有返回结果` | 注入函数引用了外层变量，或页面正在跳转 |
| 注入测试失败 | 当前是 `chrome://` / 商店页等受保护页面 |
| 元素 id 报"属于更早的快照或另一个标签页" | 页面变了或切了标签页，重新 `browser_snapshot` |
| `[frame#N]` 里的元素点了没反应 | 该 frame 是 `sandbox` 且未开 `allow-scripts` |

## 隐私与密钥

- **产品代码里没有任何密钥**。Key 由用户在设置里填写，存 `chrome.storage.local`，只发往 `api.deepseek.com`
- 测试脚本从 `.env` 或环境变量读 key（`dev/load-env.mjs` 只塞进 `process.env`，不打印）
- `.gitignore` 挡掉 `.env*`、`*.key`、`*.pem`、`*.p12`、`secrets*.json`、`.research/`、`dist/`
- 仓库自带 **pre-commit 密钥扫描**：`.gitignore` 挡不住"源码里硬编码一行 key"，这一层补的就是这个缺口

  ```bash
  git config core.hooksPath dev/git-hooks   # 每个 clone 做一次
  ```

- `chrome.storage.local` **不加密**，同机程序可读 —— 建议用限额的子 key，别放主 key

## 参考

- [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo)（MIT）— UI 交互形态与 Anthropic 协议选择
- [nanobrowser](https://github.com/nanobrowser/nanobrowser)（Apache-2.0）— 浏览器控制层三原则：稳定元素引用 / 真实输入 / 动作回执
- [Model Context Protocol](https://modelcontextprotocol.io) — Streamable HTTP 传输
- [DeepSeek 联网工具](https://api-docs.deepseek.com/zh-cn/guides/web_tools/) · [Search / Fetch API](https://api-docs.deepseek.com/zh-cn/guides/search/)
- [Cebian](https://github.com/maotoumao/Cebian)（AGPL-3.0）— pointer 事件序列与 DPR 修正的实现细节

## License

[MIT](LICENSE) © 2026 jd7438716

# 交接文档（HANDOFF）

> 给接手这个项目的下一个 session / 下一个人的**自包含**说明。
> 看完这份就能开始改，不需要原会话的上下文。
>
> 最后更新：2026-12-04（0.9.2：图标=双色风车+把手；消息级操作与会话重命名；单测补到 agent 循环与门禁）。扩展版本 `0.9.2`。
> 文中行号与数字会随代码漂移 —— 改动后请顺手更新对应位置和第 7 节。

---

## 接手先看这 5 行

- 当前版本 `0.9.2`，main 与 origin 同步；全部测试**实测绿**：137 单测 / 22 页面断言 / 27+17+23 三套 E2E
- 想改东西：先读 **第 4 节铁律**（5 条，全是踩坑换来的），再看 **第 2 节「想改什么去哪」**表
- 改完验证：`第 6 节` 三套命令，**测试通过 ≠ 浏览器里是新代码**（6.0 讲原因）
- 现在还没做的：**第 5 节 ⬜ 未完成**（最该做的是"真实站点实测"，只能真人跑）
- 明确不做的：上架商店、MCP（0.8.0 已删）

---

## 0. 一句话

一个 **Chrome MV3 侧边栏 AI 助手**：接 DeepSeek，能读当前页面、点按钮、填表单、切标签页、联网搜索；
加能力通过 **Skill（零代码）** 这一条路径，不用改核心代码。

---

## 1. 五分钟跑起来

```powershell
# 1. 构建扩展（产物在 dist/）
node dev/build.mjs

# 2. 装进 Chrome
#    chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → 选 dist/
#    （必须选 dist/，直接选仓库根目录会把 dev/、.research/ 打进扩展）

# 3. 填 key：侧栏 ⚙ → DeepSeek API Key → 保存
#    key 存在 chrome.storage.local，产品代码里没有任何密钥

# 4. 验证没坏（纯逻辑四套，全部应绿）
node dev/test-compact.mjs    # 19
node dev/test-skills.mjs     # 24
node dev/test-sessions.mjs   # 31
```

真浏览器端到端见第 6 节（需要额外起 Edge 实例）。

---

## 2. 架构地图

```
sidepanel.html/.css/.js   侧栏 UI + agent 运行时（全部跑在扩展页里，不用 Service Worker）
  ├─ lib/host-chrome.js   浏览器工具 + 站点规则 + 动作分级（makeHost / authorize / classify）
  ├─ lib/page-fns.js      注入页面执行的函数（snapshotPage / elementMeta / clickElement /
  │                       typeIntoElement / scrollPage）—— 必须自包含，见第 4 节铁律
  ├─ lib/agent.js         agent 循环（宿主无关，工具/审批/事件全注入）
  ├─ lib/deepseek.js      DeepSeek 客户端（Anthropic 端点流式 + REST 搜索/抓取）
  ├─ lib/skills.js        Skill 解析 / 合并 / 索引提示词
  ├─ lib/compact.js       上下文压缩（切点规划 + 摘要请求构造）
  ├─ lib/session-tools.js 会话导出 / 搜索 / 用量统计（纯函数，可单测）
  ├─ lib/markdown.js      安全 Markdown（先转义再解析）
  └─ background.js        只剩「点图标开侧栏」，11 行
```

**关键位置**（改代码时按这个找）：

| 想改什么 | 去哪 |
|---|---|
| 加/改浏览器工具 | `lib/host-chrome.js` → `makeHost()` 里的 `tools` 数组 |
| 改风险判定 / 审批 | `lib/host-chrome.js` → `classify()`（L15）与 `authorize()`（L521） |
| 页面侧能力（快照/点击） | `lib/page-fns.js`（注意铁律） |
| 系统提示词 | `sidepanel.js` → `SYSTEM_AGENT`（L15） |
| agent 循环 / 工具装配 | `sidepanel.js` → `buildTools()` L111、`runAgent()` L509 |
| 上下文压缩 | `sidepanel.js` → `maybeCompact()` L482 + `lib/compact.js` |
| 审批卡片 UI | `sidepanel.js` → `askApproval()` L376 |
| 跨域 frame 路由 | `lib/host-chrome.js` → `frameMap` / `frameOfElement()` / `rememberFrames()`（见 4.6） |
| 会话导出 / 搜索 / 用量 | `lib/session-tools.js`（纯逻辑）+ `sidepanel.js` 的「会话列表」段 |

**`dev/` 里哪些是活的**（第一次进来别乱挑脚本）：

| 脚本 | 状态 |
|---|---|
| `build.mjs` `serve.mjs` `e2e-edge.mjs` `e2e-frames.mjs` `e2e-windows.mjs` `test-*.mjs` `fixtures/` | 活的，见第 6 节 |
| `make-icons.py` | 生成 `icons/`：默认 `--variant flatpin2`（双色：蓝底 + 白色四叶风车 + 白木棍把手），另有 `flatbubble` / `flatpin` / `pinwheel` / `bubble` 变体，`--preview` 出 16/32/48/128 对比图 |
| `start-edge.ps1` | 起独立 Edge 给 E2E 用（只开调试端口，扩展由脚本装载） |
| `ext-id.mjs` | 取扩展 id + 确认扩展页真能用（SW 休眠 / 被浏览器阻止都靠它兜底） |
| `preview.html` + `preview-host.js` | 把侧栏当普通网页跑（stub 掉 `chrome.*`，页面读写是假的），不装扩展就能调 UI |
| `e2e.mjs` | **已废**：Chrome 时代的旧 E2E，新版 Chrome 上跑不起来（见 6.3）；但它会断言「控制台无异常」，这点值得移植 |
| `probe*.mjs` `attach.mjs` `diag-edge.mjs` | 一次性排查脚本（CDP 端口探测 / 附身 / 扩展是否被阻止），别再往里加东西 |

---

## 3. 已实现且已验证的能力

- **Agent 模式**：9 个浏览器工具（snapshot/click/type/scroll/list_tabs/switch_tab/open_tab/close_tab/navigate）
  + `web_search` / `read_url` / `load_skill`
- **Chat 模式**：服务端联网搜索（`deepseek_web_search`，**免服务费**）
- **Skill**：渐进式披露（prompt 里只放名字+何时用，正文靠 `load_skill` 取）；粘贴导入 / URL 拉取 / 导出 / 启停；内置 2 个
- **上下文压缩**：超 24k token 把旧轮次压成摘要注入 system
- **会话**：导出 Markdown（单个/全部）、关键词搜索（标题+正文）、累计 token 与可选费用估算（0.7.0）
- **消息级操作**（0.9.0）：每条消息可复制；用户消息可「编辑重发」（先确认，删掉其后内容并把文本放回输入框）；
  出错时提示条上带「重试」（摘掉失败的那条提问再发一次）；会话标题双击可改名
- **安全**：三档权限（严格/标准/自动）+ 站点规则 + 四级动作分级（read/submit/payment/forbidden）+ 审批决策写进工具结果
- **跨标签**：目标标签页是**显式状态**，`switch_tab({focus:false})` 后台接管不抢前台
- **跨窗口**（0.5.0）：`list_tabs` 按窗口分组列出全部窗口并标出聚焦窗口；`switch_tab`/`open_tab`
  支持 `windowId`；目标窗口在后台时读写照常生效，`focus:true` 才会把窗口拉到前台
- **DOM**：open shadow root + 同源 iframe 穿透；元素 id 按身份复用
- **跨域 iframe**（0.4.0）：`allFrames` 逐帧扫描，跨域 / 二级跨域 frame 里的元素带 `[frame#N]`
  出现在快照里，点击/输入/审批按「id → frameId」路由到元素所在 frame；`browser_scroll({frame:N})`
  可以滚 frame 内部；单次最多 12 个 frame、200 行元素；
  `sandbox` 且无 `allow-scripts` 的框架读得到、点了无反应（沙箱语义）

---

## 4. 不可违背的约束（都是踩过坑换来的）

### 4.1 注入页面的函数必须**完全自包含**

`chrome.scripting.executeScript({func})` **只序列化函数自身源码**，注入到页面隔离世界后拿不到任何外层变量。

```js
// ✗ 错：resolveEl 在注入环境里不存在
function clickElement(id) { const el = resolveEl(id); ... }
// ✓ 对：把逻辑内联进函数体（当前 page-fns.js 就是这么写的）
```

`dev/fixtures/dom-test.html` 里有一组「序列化执行」测试专门守这条（用 `new Function` 只保留源码再调用）。

### 4.2 注入函数**不能 throw**

`executeScript` 会**吞掉**异常只留空结果，错误信息退化成"没有返回结果"。
约定：页面侧一律 `return { __err: '...' }` 或 `return { found:false, error:'...' }`，
由 `lib/host-chrome.js` 的 `callTab()` 还原成真实错误。

### 4.3 两类工具**永不混装**（DeepSeek API 限制，实测）

| 端点 | 自定义 function 工具 + 服务端搜索 | 结果 |
|---|---|---|
| Chat Completions | 混装 | **HTTP 200 但服务端搜索被静默丢弃**（不报错！） |
| Anthropic Messages | 混装 | 服务端搜索可用，但触发深度搜索时**自定义工具被遮蔽** |

所以：**Agent 模式只放自定义工具**（搜索走 REST，5 元/千次）；**Chat 模式只放服务端工具**。
详见 `README.md` 的「Agent 还是 Chat」。

### 4.4 密钥永不进仓库

- 产品代码里没有任何 key，只从 `chrome.storage.local` 读（用户在 ⚙ 里填）
- 测试脚本从仓库根 `.env` 读（`dev/load-env.mjs`），`.env` 已被 gitignore
- 仓库有 pre-commit 扫描（`dev/git-hooks/pre-commit`），需要每个 clone 配一次：
  `git config core.hooksPath dev/git-hooks`

### 4.5 支付类必须人工确认，密码字段永远拒绝

`forbidden`（密码）→ 直接拒绝，连"允许"按钮都没有
`payment`（支付/下单/结算/购买/转账/退款）→ **任何档位、任何站点规则都要确认**
`submit`（提交/发送/删除/保存）→ 按档位
`read` → 放行

这条不要为了"少打扰用户"而放宽。

### 4.6 跨域 frame 靠「id → frameId 路由表」，不靠 id 里编码 frame

`lib/page-fns.js` 的 id 格式**故意没动**（仍是 `e{token}_{gen}_{seq}`）：元素只在它自己那个
frame 的隔离世界注册表里，所以宿主必须知道「这个 id 是哪个 frame 产出的」。

- 快照链路：`host.snapshot()` → `callAllFrames()` 逐帧注入 → `rememberFrames()` 记下每帧产出的 id
- 点击/输入/`authorize()` 读元信息时：`callTab(fn, args, tabId, frameOfElement(id))`，
  即 `target: { tabId, frameIds: [frameId] }`
- **新增任何「按 id 操作元素」的工具，都必须复用这条路由**，否则跨域元素会报"不在当前快照里"
- 路由表在 `switch_tab` / `open_tab` / `close_tab(目标)` / `navigate` 时清空（frameId 会变）
- **frame 重载自愈**：iframe 自己刷新后 frameId 会变，旧映射直接打过去就是 `No frame with id N in tab …`。
  现在 `callElement(fn, id, args, tabId)` 统一走这条：先按表打，报错像"frame 不存在"时
  `relinkFrame()` 重新逐帧扫一遍把 id 找回来再试一次（只在出错时触发，正常路径零开销）
- `authorize()` 读不到元信息时，**把底层真实原因写进 note**（以前被 `catch` 吞成"无法读取元素信息"，
  排查时看不出是 frame 没了还是 id 过期）

顺带一条实测事实：在隔离世界里 `dispatchEvent` 出来的点击，**页面自己的监听器会收到**
（跨域 frame 也一样），所以 `getBoundingClientRect` 不跨 frame 这件事不影响我们 ——
我们从来不在父页面算坐标，而是直接在元素所在 frame 里派发事件。

---

## 5. 待办（按价值排序）

### ✅ 已完成（0.4.0，原 P0）· 跨域 iframe 操作

做完了，但**落地的方案和当初写在下面的猜法不一样**，留档避免以后又绕回去：

1. `callTab(fn, args, tabId, frameId)` 支持定帧；新增 `callAllFrames()` 走 `target: { tabId, allFrames: true }`
2. **id 格式没动**（原计划 `e{token}_{frameId}_{gen}_{seq}`）。改成**宿主维护「id → frameId」路由表**：
   page-fns 的 3 处解析正则、错误文案、"旧 id 仍可用"契约全部不用改，dom-test 的老断言一句没动
3. 快照合并：`snapshotPage(limit, mode, { topOnly: true })` 让每个 frame 只扫自己
   （同源 iframe 会被 allFrames 当成独立帧再注入一次，不 topOnly 就会重复）；
   子帧元素行加 `[frame#N]` 前缀，头部给 `[frame#N] host（跨域/同源）` 索引
4. 任一子帧首次快照返回全量时，整体退回全量（避免增量/全量混在一张快照里）
5. 测试：`dev/fixtures/frames.html`（127.0.0.1 主页面 + `localhost` 跨域 + 二级跨域 + sandbox 框架）、
   `dev/e2e-frames.mjs` 29 项断言（不调模型、免费），dom-test 增了 `ids` 与 `topOnly` 两条

### ✅ 已完成（0.5.0，原 P1）· 跨窗口

- `browser_list_tabs` 改成按窗口分组列出**所有窗口**，标出「当前聚焦」「操作目标在这个窗口」
  「窗口内活动」；最多 6 个窗口 × 每窗 40 个标签页，超出会写明省略了多少
- `browser_switch_tab` 支持 `windowId`（`index` 默认按当前聚焦窗口解析，可指定窗口）；
  `focus:true` 会 `chrome.windows.update({focused:true})` 把那个窗口拉到前台，回报里带窗口号
- `browser_open_tab` 支持 `windowId`（开在指定窗口），回报带窗口号
- `browser_close_tab` 会额外说明「是该窗口最后一个标签页，窗口已一并关闭」
- **实测结论**：脚本注入不依赖窗口焦点 —— 目标窗口在后台时，`snapshot` 与 `click` 照常生效；
  所以"跨窗口读内容"可以完全不打搅用户（`focus:false`）
- 验证：`dev/e2e-windows.mjs` 17 项（造两个窗口、后台接管、前台聚焦、指定窗口开页、index 解析、清理）
- 踩坑：`chrome.windows.create({focused:true})` 在自动化环境里不一定真的聚焦，
  断言前要显式 `chrome.windows.update({focused:true})` 建立基线，否则"没抢焦点"这类断言会假失败

### ✅ 已完成（0.7.0）· 会话导出 / 搜索 + 成本可见性

- 纯逻辑抽到 `lib/session-tools.js`（`toMarkdown / search / addUsage / sumUsage / estimateCost /
  formatTokens / formatCost / fileName`），不碰 chrome 与 DOM，所以能 `node dev/test-sessions.mjs` 直接测
- **导出**：会话列表工具栏「导出全部」+ 每行 `⇩` 单个导出；Blob + `<a download>`，文件名带时间戳；
  正文里出现三反引号时自动换四反引号围栏，不会撑破文档
- **搜索**：会话栏顶部搜索框，匹配标题 + 全部消息正文（含工具结果），命中行显示高亮片段；
  输入时只重绘列表、不重绘输入框（否则每敲一个字就丢焦点）
- **用量**：每轮结束累加 `session.usage = {input, output, turns}`；底部常驻一行
  「本会话 ↑x ↓y · 累计 ↑a ↓b」，**填了单价才显示「约 ¥…」**（设置里两个可留空的 ¥/百万 tokens 字段）
  —— 没填就不估算，绝不编一个假价格
- 验证：`dev/test-sessions.mjs` 31 项；`dev/e2e-edge.mjs` 加 5 项（底部 token 行、搜索过滤、
  导出内容、导出反馈、填单价才出费用）→ 当时 18 项（后扩到 23）

### ✅ 已完成（0.9.0）· 消息级操作 / 重命名 / 核心单测

- **复制**：每条消息悬停出现「复制」（`navigator.clipboard` 失败退回 `execCommand`，扩展页没焦点时前者会拒绝）
- **编辑重发**：用户消息可编辑 —— 先弹**非阻塞确认**（不用 `window.confirm`，那是阻塞对话框且和审批卡风格不一致），
  确认后删掉其后内容、把文本放回输入框
- **重试**：出错提示条上带「重试」，实现是"摘掉失败的那条提问再发一次"，避免历史里出现两条一样的用户消息
- **重命名**：会话标题双击变输入框，Enter 保存 / Esc 取消 / 失焦保存
- **补上核心单测**（这一项最重要）：`dev/test-agent.mjs` 28 项 + `dev/test-host.mjs` 35 项，
  覆盖工具结果配对、审批拒绝与门禁说明注入、异常包装、MAX_STEPS、中止、
  动作分级、三档权限 × 站点规则组合、`{__err}` 还原、跨 frame 路由、快照合并与跳过计数
- E2E：`e2e-edge` 23 项（+5：复制按钮、编辑重发确认、取消不删、重命名落库）；
  顺手修了「复用 profile 时上一轮失败的会话留在 messages 里导致假失败」——现在 E2E 会先清空 sessions

### ⬜ 未完成（按价值排序；都不是"坏掉"，是还没做）

1. **真实站点实测**（最该做）：超复杂 DOM、广告/支付 SDK 层层嵌套、需要登录态的站点 —— 测试页覆盖不到，
   只能真人上手。发现的问题按第 8 节约定给可验证判据、补成 fixture。
2. **CI**：137 单测 + 3 套 E2E 全靠手跑。建议接 GitHub Actions：单测零依赖可直接跑；
   E2E 需要 Edge + `DEEPSEEK_API_KEY`，要么只本地跑，要么自托管 runner。
3. **标签页分组（tab groups）**：未做，需加 `tabGroups` 权限（属于新能力，不是修 bug）。
4. **全局快捷键**：`manifest` 没有 `commands` 字段，现在只能点工具栏图标开侧栏。
5. **E2E 只抓未捕获异常，不抓 `console.error`**：有些失败只打到 console.error，看不见。
6. **16px 图标偏糊**：32/48/128 已可接受；16px 可以单独画一版 3 叶简化图（按尺寸分别出图，不影响大图）。
   候选：会话列表按时间分组/置顶、成本按模型分档估算、Skill 更新提示。

### P1 · 明确不做

- **上架 / 商店发布**：用户明确不需要（不准备开发者账号、隐私政策 URL、正式宣传图）。
  `docs/privacy.md` 保留为**数据流向说明**（写着只发 `api.deepseek.com`、Key 只在本地、页面快照会外发），
  不是商店提交材料；`docs/publish.md` 已删除。
- **MCP**：0.8.0 已整条移除（用不上）。以后要接外部工具，直接往 `lib/host-chrome.js` 加工具。

### 已知无解

- 封闭 shadow root（`mode:"closed"`）：标准上从外部访问不到
- 截图视觉兜底：DeepSeek 文本模型不适用

---

## 6. 怎么验证你的改动没弄坏东西

### 6.0 先记住：测试通过 ≠ 你浏览器里跑的是新代码

`node dev/build.mjs` 只是把源码复制进 `dist/`。Chrome 里装的那份必须**去 `chrome://extensions`
点该扩展的重新加载，再关掉旧侧栏重新打开**才换成新的。

三层测试直接 `import` 仓库里的源码，**完全不读 `dist/`** —— 所以测试全绿也证明不了
浏览器里跑的是新代码。反过来，改了源码忘了重载，现象就是「一点效果都没有」。
（运行时报错也只有侧栏页自己的控制台看得到 —— 三套 E2E 现在都会断言「没有未捕获异常」，但仍不抓 console.error。）

### 6.1 纯逻辑（秒级，改完先跑这个）

```bash
node dev/test-compact.mjs   # 19 项
node dev/test-skills.mjs    # 24 项
node dev/test-sessions.mjs  # 31 项：会话导出 markdown / 搜索 / 用量与费用估算
node dev/test-agent.mjs     # 28 项：工具配对、审批拒绝、异常包装、最大步数、中止
node dev/test-host.mjs      # 35 项：动作分级、三档×站点规则、错误还原、跨 frame 路由、快照合并
```

### 6.2 页面能力（改 page-fns.js 必跑）

```bash
node dev/serve.mjs          # 起了之后常驻
# 浏览器打开 http://127.0.0.1:8099/dev/fixtures/dom-test.html
# 应显示「22 通过，0 失败」
```

这个页面会自己造 shadow root + 同源 iframe + 普通元素，并**模拟 `executeScript` 的序列化隔离**
（`new Function(只保留源码)`）来验证注入函数是否自包含；最近还加了「快照返回 ids」和
「topOnly 不重复扫同源 iframe」两条，守跨域帧改造的边界。

### 6.3 真浏览器 E2E（最硬，改任何东西都建议跑）

```powershell
# a. 起 preview 服务器（如果没跑）—— dom-test / E2E 夹具都从这上面取
node dev/serve.mjs

# b. build + 起独立 Edge（脚本会打印 pid；-Fresh 会重建临时 profile）
node dev/build.mjs
powershell -File dev/start-edge.ps1 -Fresh

# c. 跑三套（都不需要再手动装扩展，脚本用 CDP Extensions.loadUnpacked 装载）
node dev/e2e-frames.mjs 9333     # 跨域 iframe，29 项，不调模型（免费）
node dev/e2e-windows.mjs 9333    # 跨窗口，17 项，不调模型（免费）
node dev/e2e-edge.mjs 9333       # 模型端到端，23 项，key 从 .env 读

# d. 收尾
taskkill /PID <pid> /T /F
```

`e2e-edge` 的判据是目标页面自己记录的操作日志（`tab-a.html` 会记「输入框被写入」「按钮被点击」），
不是模型的自述。`e2e-frames` 的判据同样来自页面：跨域 frame 里的操作会 `postMessage` 冒泡到顶层日志。

> **不要再用 `--load-extension`**：Chrome 158 已移除；Edge 158 上名义可用，但复用 profile 时
> 扩展会变成「已阻止」（`ERR_BLOCKED_BY_CLIENT`），症状是脚本报"扩展装了但被浏览器阻止运行"。
> 现在 `dev/start-edge.ps1` 只开调试端口，扩展由 `dev/ext-id.mjs` 用 `Extensions.loadUnpacked` 装载。
>
> 为什么用 Edge 不用 Chrome：`chrome://inspect` 的调试端口对外部程序一律拒绝
> （`403 Rejected … use --remote-allow-origins`）。**不要**给日常浏览器加 `--remote-allow-origins=*`，
> 那等于把整个浏览器（含全部登录态）开放给本机任意程序。

详细版见 `docs/dev-setup.md`。

---

## 7. 当前状态快照

```
commit      以 git log -1 为准（0.9.2：双色风车图标 + 消息操作/重命名 + agent/host 单测）
version     0.9.2
dist/       20 个文件，约 143 KB（含 icons/ 四张图）
测试        19 + 24 + 31 + 28 + 35 = 137 单测；22 页面断言；29 跨域 frame；17 跨窗口；23 模型 E2E
```

**改完代码请回来更新本节**（commit / 数字 / 行号）—— 这里最容易过时。

**测试用的 Edge 实例是临时的**：`dev/start-edge.ps1` 默认 `--user-data-dir=%TEMP%\dsh-e2e-profile`，
跑完应该 `taskkill` 掉。日常使用的是 Chrome 里加载的 `dist/`，两者互不影响。

---

## 8. 沟通约定

- 用户是中文，回答用中文
- 这个用户会**亲自实测**并贴日志回来，而且经常能发现我漏掉的问题（跨标签误点、审批卡消失、
  id 频繁失效都是他实测发现的）。**不要只说"应该可以"，要给出可验证的判据。**
- 改完必须跑第 6 节的验证；失败信息要能指向原因，不要退化成"没有返回结果"这种废话
- 提交前跑一遍 `git status`，确认没有把 `dist/`、`.research/`、`.env` 带进去

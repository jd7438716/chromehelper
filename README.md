<div align="center">

# DeepSeek 浏览器助手

**能看见页面的侧边栏 AI —— 读懂你正在看的页面，动手操作，但危险动作先问你**

`Manifest V3` · `零运行时依赖` · `跨域 iframe` · `Skill 可扩展` · `MIT`

</div>

---

## 这是什么

一个跑在 Chrome 侧边栏里的 AI 助手。它不是把聊天框塞进浏览器，而是把**当前页面本身**变成模型的输入和输出：

- **读** —— 把页面整理成结构化快照：URL、标题、滚动位置、**带稳定 id 的可交互元素**、正文摘要
- **做** —— 按 id 点按钮、填输入框，走真实事件（原生 setter + `input` / `change`），不是伪造的 DOM 操作
- **管** —— 支付、下单、提交这类动作先过门禁和审批卡；模型自述"这个按钮很安全"不算数

加能力不用改核心代码：写一个 Markdown 就是 **Skill**。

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

preview 里 `chrome.*` 被 stub 掉，但 **agent 循环、工具、Skill、UI 全部是产品代码**，页面换成一个假的京东商品页。参数：`?key=sk-…&mode=agent|chat`。

> 只有跑测试脚本才需要 `.env`：`Copy-Item .env.example .env` 后填 `DEEPSEEK_API_KEY`。细节见 [docs/dev-setup.md](docs/dev-setup.md)。

## 它能做什么

| 能力 | 说明 |
|---|---|
| **页面快照** | 带 id 的可交互元素清单 + 正文摘要 + 滚动位置。默认增量：同页第二次调用只回报新增元素 |
| **点击 / 输入 / 双击 / 拖拽** | 原生 setter 和事件，可回车提交并等页面加载；双击派发两次 click + dblclick；拖拽走 pointer/mouse 事件序列（滑块、排序、画布平移、改尺寸）。跨快照 id 不变，能"先输入再点按钮" |
| **悬停 / 右键 / 手势 / 键盘** | 悬停弹菜单；右键、中键、长按、轨迹（画圈/划线）、元素上的滚轮；Escape/Enter/Tab/方向键等按键；选区（元素/词/区间）。都是合成事件：页面自己的监听器能收到，浏览器原生菜单/原生滚轮滚动/原生焦点移动做不到 |
| **多标签** | 列 / 切 / 开（可后台）/ 关。操作目标是显式状态，**不跟着浏览器焦点跑** |
| **跨域 iframe** | 逐帧扫描主 frame 与所有子 frame（含跨域、含嵌套两级以上）；点的时候按 id→frame 路由到元素所在的 frame |
| **联网** | `web_search` / `read_url` 调 DeepSeek REST 搜索与抓取 |
| **视频转笔记** | YouTube → Obsidian 学习笔记：**有字幕用字幕**（零成本，行为不变）；无字幕时配了后端走 ASR 逐字稿；可选画面文字 + 截图（最多列 20 张）；frontmatter 带封面 / 频道 id / 章节；播放列表批量见 `youtube_collection`。字幕与 player 走页面注入（扩展 origin 发 player 请求会被 YouTube 403）；失败可归因（直链常绑 IP），不编造内容。**无字幕音频按固定三层取，逐层降级**：① 直链投递（VISIONOS 客户端签的 `googlevideo` URL → `POST /v1/transcribe`，**秒级**，前提是后端能出网直连 YouTube；有 `yt:noEgressAt` 24h 记忆时自动跳过）→ ② 扩展下载 → `POST /v1/upload`（单条 **≤60MB**，约 **10–30 秒**；候选 itag **按体积（bitrate）升序**逐条换，单候选先走页面内 1MiB 分块（单块 45s 超时、重试 1 次），页面通道失败回落扩展上下文 `fetch`）→ ③ 实时录音兜底（`tab_record` / 页面内 `captureStream`，**≈ 实时 1×**，10 分钟视频约 10 分钟；只在 ①② 都失败且页面有可播 `<video>` 时启用，笔记会写「本次为录音转写（实时 N 秒）」）。**为什么需要 ②**：mf01 访问不到 `googlevideo.com`，后端只能收扩展上传的音频 |
| **抖音转笔记** | 单个抖音作品的文案 / 话题 / 数据 / 图文作品图片链接 / 封面 / 公开评论 → Obsidian 风格 `.md`；笔记带 `cover` 与 `image_count`、正文 `## 图片`（`![图片 N](url)` / `![封面](url)` / `（页面未提供图片）`）；**配了后端时默认自动带逐字稿与画面文字**（`transcript` / `ocr` 不传 = auto；没配 token 就不请求并在笔记正文各写一行提醒），要原样素材传 `false`；图片只写 URL、不下载、不做本地 OCR，只接受抖音 CDN 域名、外域丢弃（`embedImages:true` 时才本地转 base64 内嵌，见下）；评论默认 30 条（可到 50）、每条含作者/正文/点赞/时间；只读、一次一个视频、不传 cookie、不批量遍历主页；**身份校验失败会报错，不会交付别的作品**；作者排除站点导航（`/user/self` 的「我的」）、统计来自页面 DOM（限域在作品信息区/动作栏，逐项判定，解析不到写「未取到」而不是 0）、标题为去话题短标题（≤60，完整原文仍在正文；整条文案只有话题时回落原文、可能保留 `#`）、评论只保留正文（嵌套回复标 `isReply`，普通评论的 `@提及` 不当页面前缀删掉） |
| **抖音收藏夹 / 合集批量** | 收藏夹 / 合集 / 主页作品列表页 → **一个**合集 Markdown（目录 + 未完成小节）；默认不限量（`limit` 0 / 省略 = 不限，上限 500），按作品 id 全局去重（跨收藏夹/跨合集/跨次），串行 + 间隔 ≥1.5s，单条失败不中断，连续 3 条或风控/登录即停；进度与去重索引本地保存、可断点续跑（`reset` 清进度 / `forgetSeen` 清去重索引）；**合集默认不 OCR**（只出清单 + 每条小节），要每条画面文字才传 `ocr:true`（成本 × 条数）；只读、会滚动列表加载更多 |
| **抖音多链接批量** | 一次贴多个单作品链接 → **一份**系列笔记（目录 + 每条小节 + 未完成小节）；串行 + 间隔 ≥1.5s、按 awemeId 批内去重、断点续跑、单条失败不中断；**重跑前先 `plan:true`** 拿「可复用 / 需重取」清单给用户看，再问「复用还是重取」；`reuse` 未传 = auto（有**完整**旧笔记就直接用，不取数、不转写，只读本机笔记库），`false` 全部重取；**摘要第 2 行固定是「完成度」**（完整 / 缺逐字稿 / 图文 / 失败；断点复跑同样要报），「已保存 N 个文件」不等于完成——skill 与系统提示都写明：有缺失时不许说「全部完成」 |
| **抖音逐字稿** | `douyin_transcript`：浏览器把播放直链发给你配置的抖音助手后端转写，2s 轮询返回带 `[mm:ss]` 的分段文本（约 30 秒 / 4 分钟视频）；直链取不到时**自动兜底**：页面内同源调 `/aweme/v1/web/aweme/detail/` 取 `play_addr`（输出标来源 `detail-api`），仍取不到可传 `record:true` **取音 → 转写**（默认 `engine:auto`：先让后端真实浏览器打开作品页读页面自己的签名详情、取音频-only 直链，约数秒，不占本机前台；失败再回退本地 `captureStream` 录音；`engine:local` 只本地、`engine:backend` 只后端不回退）；本地录音**从视频开头录**，实时 ≈ 视频时长，默认关；**后台新开的作品页不加载播放器**（`duration=0`），录音前会自动把它激活一次等就绪、录时再静音，焦点会闪一下；`maxSeconds` 不传 = 按视频时长、最长 **18000（5 小时）**（长播客一次录完）；录音转写的轮询预算按音频长度伸缩（1× 实时，最长 18000s），输出首行带「覆盖 … / 全长 …」，**缺尾 > 10s 会直接写「完整性：缺尾 mm:ss（…）· 建议重转写」**，不再把半截稿当整段成功）；`douyin_note` / `douyin_info` 的 `transcript` 是**默认 auto**（未传：设置里配了 token 就自动带；没配就不请求后端、笔记照常产出并提醒「未配置抖音助手后端」），`false` 强制关、`true` 强制开；后端地址默认 `https://douyin-helper.xiaozhai.dev`，需要先在 ⚙ 填 token，未配置/401/429/5xx/超时/没拿到播放地址/0 段全部中文可归因，失败时文案笔记照常产出 |
| **抖音画面 OCR** | `douyin_ocr`（或 `douyin_note({ocr:true})`）：把播放直链发给同一个后端抽帧识别**画面文字**，返回 `[mm:ss]` 分段 + 关键截图地址（约 4 分钟 40 帧、10–20 秒）；**默认 auto**（配了后端 token 就自动带；没配就不请求、笔记正文写「画面文字：未配置后端，本次未生成」），`ocr:false` 可强制关；截图是后端 `/assets/` 的公开只读地址（只列 URL，不下载、不转存），笔记最多列 20 张；404（未部署）/401/429/5xx/超时全部中文可归因，失败时文案笔记照常产出 |
| **后台任务（关电脑续跑）** | `douyin_transcript({background:true, url/urls})` 把任务提交给后端后**立即返回 jobId**（固定走后端 page_url 取音，不轮询、不开本机标签页、不录音）；单次 1–50 条，300 条分多次提交。同一视频重复提交按 `request_id` 复用已有任务，`fresh:true` 才强制重新转写。关闭 Chrome 后后端继续；下次打开侧栏点 **⏳ 后台任务** 看 `queued/running/done/failed`、筛选、加载更多、保存、重试，或用 `backend_jobs({action:"list|get|save|retry"})`。保存由宿主按 200 段分页拉完整结果并落笔记库，正文不进模型上下文。需要后端支持 `GET /v1/jobs`、`POST /v1/jobs/{id}/retry`、`request_id` 幂等；旧后端会明确提示升级 |
| **抖音学习笔记（默认交付）** | 默认就按七段骨架（一句话结论 / 概念卡 / 操作步骤 / 原理与公式 / 易错点 / 自测题 / 时间锚点索引）**重构** → `save_note({ filename, content, source: "douyin", folder?, tags: [...] })` 落盘：`douyin_note({ comments: 30 })`（逐字稿/OCR auto）取原料后重构；只有用户说「原样 / 不要重构 / 只要素材」才直接交付原始 md。skill 明写两条禁令：不贴逐字稿原文、不编造视频没讲的步骤。图片可选 base64 内嵌（`douyin_note({embedImages:true})`，离线可看，4MB 上限） |
| **B 站转笔记** | 单个 B 站视频作品 → Obsidian 风格 `.md`（frontmatter + 简介 / 数据 / 评论 + 可选 `## 逐字稿` / `## 画面文字` / `## 截图`）；**没有字幕接口（需 wbi 签名），统一走后端 ASR**：浏览器把播放直链 + `Referer` 发给同一个后端，约 30 秒 / 4 分钟视频；`transcript` / `ocr` 默认 auto（配了 token 才请求，没配就零外发 + 正文提醒）；文件名 `<标题> - <bvid>.md`，多 P 单页用 `?p=`（标题带 part），整条批量见 `bili_batch`；只读、一次一个作品；**身份不符（页面 BV ≠ 请求 BV）不落盘、不交付**；番剧 / 课程不支持 |
| **笔记库** | 保存的笔记（视频/抖音/通用/合集）自动入库到本机 IndexedDB；**所有落盘工具（`save_note` / `*_note` / `*_batch` / `*_collection`）保存时都必须传 `tags`（2–8 个标签 / 关键词 / 分类词），并可用 `folder` 指定分组 / 分类目录**，两者都参与搜索；顶栏 📚 可搜索（标题/作者/标签/链接/目录），列表按 `folder` 目录**分组**（可折叠、组内全选），行内复选框**多选**，工具栏「全选当前结果 / 清空 / 下载选中」可**批量下载**（逐条按各自目录写回，跳过正文未入库/为空的条目）；还可预览、复制、单条重新下载、删除索引；单条正文上限 5 MB，超限只存元信息。**删除只删索引**，下载目录里的文件仍在，需要手动删除 |
| **笔记存放目录** | 下载目录下自动建 `视频笔记/<平台>/<日期>/`（平台：抖音 / B站 / YouTube / 通用）；note / save 工具传 `folder` 可指定主题 / 分组 / 分类目录（如 `Rust 学习` → `视频笔记/Rust 学习/`，笔记库按它分组），`save_note` 可传 `source` 指定默认平台目录；目录由 Chrome downloads API 创建，失败回退平铺并在侧栏提示。旧版本已下载的平铺文件不自动迁移 |
| **命令面板（`/` 与 `@`）** | 输入框打 `/` 唤起内置命令与已启用的 Skill；打 `@` 引用笔记库里的笔记（按标题/作者/标签/链接/目录过滤，插入「引用笔记 <id>（<标题>）：」）；键盘可上下翻选，Esc 关闭 |
| **不拿外部内容冒充** | 逐字稿与画面文字**都**取不到（失败或未配置都算）时只交付素材笔记，首行固定 `⚠️ 视频内文字未取到`；**不得**用描述外链 / 搜索结果 / 公开报道 / 评论区替代；用户明确要求时才单列 `## 外部资料（非视频内容）` 并逐条标来源 |
| **长对话** | 超预算自动把老轮次压成工作记录，会话不会撑爆 |
| **会话** | 历史对话可搜索（标题+正文）、导出 Markdown、双击改名；底部常驻累计 token（填了单价才估算费用） |
| **消息级操作** | 每条消息可复制；用户消息可「编辑重发」（先确认）；出错时提示条上带「重试」 |
| **可扩展** | Skill（写一段 Markdown 就加能力，零代码） |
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
| **Agent** | **基础 45 个工具**：浏览器与页面 21（15 个 `browser_*` + `page_request` / `page_probe` / `page_wait` / `page_dom` / `self_diag` / `source_read`）+ 标签页录音 1（`tab_record`）+ 视频 3（`video_transcript` / `video_note` / `youtube_collection`）+ 抖音 8（`douyin_info` / `douyin_note` / `douyin_batch` / `douyin_collection` / `douyin_transcript` / `douyin_ocr` / `save_note` / `backend_jobs`）+ B 站 6（`bili_info` / `bili_note` / `bili_collection` / `bili_transcript` / `bili_ocr` / `bili_batch`）+ 笔记库 3（`note_list` / `note_get` / `note_delete`）+ `web_search` / `read_url` / `load_skill`；开启「开发者模式」后再加 **10 个**（5 个 `devtools_*` + 5 个 `debug_*`），共 55 个 | 自己调 REST `/v1/tools/search`、`/v1/tools/fetch` | 搜索 5 元/千次 |
| **Chat** | 只有服务端工具 `deepseek_web_search` / `deepseek_read_url` | 模型在服务端搜索 | **免服务费**，只算 token |

两种模式**硬隔离，不能混用**。这是实测结论，和文档里"可以混用"不一致：Chat Completions 里混装服务端搜索 + 自定义工具会**静默丢弃**服务端搜索；Anthropic 端点上虽然返回 200，但一旦本轮触发深度搜索，模型视野被子搜索工具占据、自定义工具被遮蔽。

## 架构

运行时**全部在侧栏页里**，不经过 Service Worker：

```
sidepanel.html / .css / .js   侧栏 UI + agent 运行时（会话、流式、工具卡、审批卡）
├─ lib/host-chrome.js         浏览器工具、站点规则、动作分级、跨 frame 路由
├─ lib/video.js               YouTube 字幕解析 / 语言选择 / 笔记组装（纯函数，可单测）
├─ lib/douyin.js              抖音作品/评论：链接识别 / 宽容归一 / 笔记组装（纯函数，可单测）
├─ lib/bilibili.js            B 站单作品：链接/BV / 归一 / 身份 / 播放源白名单 / 笔记（纯函数，可单测）
├─ lib/errors.js              失败语义统一：6 类 kind（config/site/network/permission/content/unknown）+ 中文下一步
│                             —— README「排障」表与它同源，`dev/test-errors.mjs` 锁着两边一致
├─ lib/debug-log.js           本机调试日志：脱敏 / 环形缓冲（内存 1000 · 持久化 300）/ 时间线 / Markdown 导出
├─ lib/recorder.js            标签页录音协议：mime / 时长夹取 / 停止与错误码（纯函数；实测入口在 `lib/page-fns.js`）
├─ lib/notes.js               笔记库纯函数：元信息归一 / 搜索 / 排序 / 分组 / id 清洗
├─ lib/notes-store.js         笔记库存储层：IndexedDB `dsh-notes` / `notes`（put/get/list/remove/clear）
├─ lib/cdp.js                 DevTools 协议桥（chrome.debugger）：网络响应体 / 控制台 / 截图 / 性能（命令白名单 + 空闲自动释放）
├─ lib/agent.js               与宿主无关的 tool-use 循环（最多 12 步）
├─ lib/deepseek.js            DeepSeek 客户端 + 流式解析 + REST 搜索/抓取
├─ lib/compact.js             上下文压缩（切点规划 + 摘要请求）
├─ lib/skills.js              Skill 解析 / 合并 / 索引
├─ lib/session-tools.js       会话导出 / 搜索 / 用量统计（纯函数，可单测）
├─ lib/markdown.js            安全 Markdown（先转义再解析）
└─ lib/page-fns.js            注入页面执行的内联函数（必须完全自包含；含页面内分块取流与 captureStream 录音）
background.js                 只负责「点图标开侧栏」
offscreen.html / offscreen.js 旧 tabCapture 录音路径的 offscreen 文档（保留、当前不创建，见「扩展权限」）
skills/                       内置 Skill 示例
dev/                          构建、测试、探测、fixture 页面
docs/                         开发环境说明、交接文档
```

**为什么这么放**：MV3 的 Service Worker 空闲约 30 秒被回收，面板与 SW 之间的 port 一断，`postMessage` 就静默失败 —— 用户看到的是"点了发送没反应"。把运行时搬进侧栏页之后，**port、心跳、消息重发这些防御性代码全部删掉**，这一类故障从根上消失。侧栏页本来就有 `scripting` / `tabs` / `storage` 权限，`fetch` 到 `api.deepseek.com` 也走 `host_permissions`，不需要 SW 中转。

### 扩展权限（manifest.json）

| 权限 | 用途 | 缺了会怎样 |
|---|---|---|
| `sidePanel` | 侧栏就是产品本体（`side_panel.default_path` = `sidepanel.html`），agent 运行时全在这里 | 产品不存在 |
| `storage` | `chrome.storage.local` 存设置（API key、后端地址/token、权限档位、站点规则）、会话、去重索引（`douyin:seen` / `bili:seen` / `youtube:seen`）、调试日志 | 不能用 |
| `tabs` | 列 / 切 / 开 / 关标签页，读 URL 与标题，录音前后改 `muted` 再恢复 | 多标签能力全废 |
| `scripting` | `executeScript` 注入页面函数（快照 / 点击 / 输入 / 页面取数 / 页面内取流与录音）；跨域 iframe 靠 `allFrames` | 不能读写页面 |
| `downloads` | `chrome.downloads.download` 保存 `.md` 笔记：按 `视频笔记/<平台>/<日期>/` 或主题目录自动建子目录（只写入浏览器下载目录内） | 笔记仍能保存，但会平铺在下载目录根（回退 `<a download>` 并提示） |
| `host_permissions: <all_urls>` | 注入要在任意站点生效；扩展页 `fetch` 播放直链也靠它（不受 CORS 限制） | 只能在少数站点工作 |
| `debugger` | DevTools 桥（`lib/cdp.js`）：**只在你手动开「开发者模式」后**、且执行 `devtools_*` 期间临时接管当前标签页（顶部黄条可见，空闲 60 秒自动 detach）；只开白名单命令 | 五个 `devtools_*` 用不了，其余照常 |
| `tabCapture` | **当前不启用，仅为旧录音路径保留**：`openPanelOnActionClick` 形态下拿不到 tab 级授权（详见「已知限制」）；现行录音走页面内 `captureStream()`，与它无关 | 无影响 |
| `offscreen` | **当前不启用，同上**：旧录音路径要把 MediaRecorder 放进 `offscreen.html`/`offscreen.js`（侧栏被切走也不中断）；现行默认路径不创建该文档 | 无影响 |

`downloads` 只用于 `.md` 笔记建目录（图片仍只写 URL、不批量下载）；没有 `cookies` / `webRequest`（语音链路上送的只有直链与页面公开数据）。

## 工具集

| 工具 | 说明 |
|---|---|
| `browser_snapshot` | 页面快照：可交互元素（带 id）+ 正文摘要 + 滚动位置，默认增量；逐帧扫同源与**跨域** iframe |
| `browser_click` / `browser_double_click` | 按 id 点击 / 双击（两次 click + dblclick）；跨域 frame 里的元素也能操作 |
| `browser_type` | 按 id 输入文本，`submit` 可回车提交并等加载 |
| `browser_drag` | 从 `from` 拖到 `to`，或按 `dx`/`dy` 位移；可带 `modifiers`；合成 pointer/mouse 事件（滑块、排序、平移、改尺寸），原生 HTML5 拖放不支持 |
| `browser_hover` | 悬停某个 id 触发 hover 菜单/提示，并返回悬停后新增的元素 |
| `browser_mouse` | 手势：`right_click` 右键、`middle_click` 中键、`long_press` 长按、`gesture` 轨迹（circle/line）、`wheel` 元素滚轮（会滚动最近的可滚动祖先） |
| `browser_press_key` | 按键（`key` + `modifiers`，可先聚焦 `id`）；Escape/Enter/Tab/方向键等 |
| `browser_select_text` | 选区：元素全部文本、中心处一个词（`word`），或两个元素之间的区间（`range` + `to`） |
| `browser_scroll` / `browser_navigate` | 滚动（可指定 `frame` 滚 iframe 内部）/ 在当前操作标签页跳转 |
| `tab_record` | 录制当前标签页里 `<video>` 正在播放的声音（页面内 `captureStream()` + MediaRecorder，**无需任何授权**，不用 `tabCapture`）；实时 1x（`rate` 最高 2）、`maxSeconds` 夹 1–900（默认按视频时长）、`fromStart` 从 0 秒录；音频只在内存分片回传、不落盘，结束后恢复 `muted` / 倍速 / 播放状态 |
| `browser_list_tabs` | 列出**所有窗口**的标签页，标出「当前聚焦」「操作目标在这个窗口」 |
| `browser_switch_tab` | 切换目标（id 或 序号+`windowId`，可跨窗口），`focus:false` 后台接管 |
| `browser_open_tab` / `browser_close_tab` | 新开（可后台、可指定窗口）/ 关闭标签页 |
| `page_request` | 在当前页面**同源**发 HTTP 请求（复用页面登录态），拿只在接口响应里的数据；GET/HEAD 直接读，写方法按「提交类」审批；响应默认 256KB 截断 |
| `page_probe` | 按点分路径读页面 `window` 上的公开初始状态（`_ROUTER_DATA` / `__INIT_PROPS` 等），不 eval；限深度 3、单值 400 字符、总量 8KB |
| `page_wait` | 等页面条件成立再继续：元素出现（`selector`）/ 正文含某段文字（`text`）/ 页面全局点分路径为真值（`expr`，如 `ytcfg.data_`）；默认 8s、250ms 轮询，MutationObserver 提前唤醒，超时说清还在等什么；`expr` 不支持表达式与函数 |
| `page_dom` | 把某个区域的 DOM 压成缩进文本（`tag#id.class [attr=…] "直接文本"`）：跳过 script/style，按 `maxChars`（默认 6000）截断、`maxDepth`（默认 6）限深；只读 |
| `self_diag` | 自检：版本 / 权限 / DevTools 桥与开发者模式 / 设置（token 只报已配置）/ 后端健康 / 播放直链白名单 / 当前标签页 / 页面注入是否可用 |
| `source_read` | 只读读取扩展自身源码（`lib/`、`skills/` 或几个根文件），按 `offset` / `limit` 分段；不用用户贴源码 |
| `devtools_net` | 【开发者模式】读最近网络请求与响应体（`urlPattern` 正则过滤，`limit` 1–20）；**默认先接管再重载当前页，捕获页面自己发出的请求**（`reload:false` 只看接管之后）；失败请求显示 `HTTP 失败` + `errorText` |
| `devtools_console` | 【开发者模式】读控制台输出与未捕获异常（最近 N 条，可按 `level` 过滤）；**需先接管**（调用时开始监听，之前的日志不可见） |
| `devtools_eval` | 【开发者模式】在页面上下文执行表达式；**按权限档位走**：严格每次确认 / 标准看站点规则 / 自动直接放行，站点「禁止」一律拒绝（确认卡会显示要执行的表达式） |
| `devtools_shot` | 【开发者模式】整页 / 可视区截图，默认保存 PNG |
| `devtools_perf` | 【开发者模式】Performance 指标（JS 堆、DOM 节点数、布局/任务耗时） |
| `debug_log` | 【开发者模式】读本机调试日志（工具 / HTTP / 页面注入 / CDP / 入队），按时间倒序，可按 `kind` / `level` / `sinceSec` 过滤；日志已脱敏（token、authorization、cookie、URL query 都不落盘） |
| `debug_timeline` | 【开发者模式】时间线：时间升序，每行 `+Nms` 相对首条，工具 / HTTP / 页面 / CDP 混排——排障第一步 |
| `debug_export` | 【开发者模式】导出 Markdown 调试报告（版本、权限、脱敏设置、自检摘要、最近 200 条日志、日志统计），下载为 `debug-report-<时间戳>.md` |
| `debug_clear` | 【开发者模式】清空本机调试日志（内存 + 持久化），不可恢复 |
| `debug_selftest` | 【开发者模式】四项真跑自测：页面注入 / 同源 `page_request` / CDP 桥（不可用记 SKIP）/ 后端 `/health`（未配 token 记 SKIP），逐条 PASS/FAIL/SKIP + 汇总 |
| `video_transcript` | YouTube 逐字稿（带时间戳，`offset`/`limit` 翻页）：有字幕用字幕，无字幕配了后端走 ASR；输出标明 `来源：caption` / `来源：asr`；失败中文可归因，不下载不转写本地 |
| `video_note` | YouTube → Obsidian 笔记（frontmatter + 逐段时间戳 + 描述 + 封面/章节）：`transcript` 三态（未传 = auto，仅无字幕时走 ASR；`false` 强制关 ASR 但保留字幕；`true` 强制开）、`ocr` 三态 + `ocrMaxFrames`（默认 40，夹 1–80）；未配置后端零外发、只写提醒；失败不编内容 |
| `douyin_info` | 读单个抖音作品的文案/话题/数据/图文图片链接/公开评论/逐字稿（运行期三态，默认 auto）；只读、不落盘；身份以页面自证（canonical/og:url/路径）为准，对不上就报错 |
| `douyin_note` | 把抖音作品整理成 Obsidian 风格 `.md`（frontmatter + 文案/话题/数据/评论 + 可选 `## 逐字稿` / `## 画面文字` + `## 截图`）并下载；`transcript` 三态：未传 = 自动（配了 token 就转写，没配就提醒）、`false` = 关、`true` = 开；`ocr` 三态：未传 = auto（配了 token 就抽帧，没配就正文提醒）/ `false` 强制关 / `true` 强制开（`ocrMaxFrames` 默认 40，夹 1–80）；`embedImages` 默认 `false`，`true` 时把封面/图集内嵌为 data URI（4MB 上限，超限跳过并注明、非图片类型丢弃、失败保留 URL）；身份校验失败不落盘 |
| `douyin_batch` | 多个单作品链接（`urls` 1–50 条）→ **一份系列笔记** `.md`（frontmatter + 目录 + 每条小节 + 未完成小节）；串行、按 awemeId 批内去重、间隔 ≥1500ms（默认 2500）、单条失败进「未完成」不中断；断点记本机，再跑跳过已完成（`reset:true` 重来）；逐字稿/OCR 默认 auto（配了 token 才请求）；**`reuse` 三态**：未传 = auto（本机有**完整**旧笔记就直接用，不取数不转写）/ `false` 全部重取 / `true` 同 auto；**`plan:true`** 只读地回「可复用 / 需重取」清单（不取数、不转写、不落盘、不写进度）；摘要第 2 行是 `完成度：完整 X · 缺逐字稿 Y · 图文 Z · 失败 W`（图文单独计数，不算缺逐字稿）；断点复跑回「都已收录」时同样报完成度、不说「全部完成」；`plan:true` 只读地回「可复用 / 需重取」清单（不取数、不转写、不落盘、不写进度，图文标「可复用（无需逐字稿）」）；全失败不落盘（中文报错）；系列笔记 frontmatter 的 `image_item_count` 是**图文条目数**（单条笔记的 `image_count` 是图片张数——同名不同义，故批量用另一个键名，避免下游误读） |
| `save_note` | 把助手生成的 Markdown（如学习笔记）保存为文件并入库；`filename` 会清洗（取最后一段、去路径/非法字符、禁止 `..`），`content` UTF-8 上限 5MB；`folder` 可指定主题 / 分组 / 分类目录、`source`（youtube/bilibili/douyin/generic）决定默认平台目录；**`tags` 必填**（2–8 个标签 / 关键词 / 分类词，供笔记库搜索）；无宿主回调时返回「宿主不支持保存」 |
| `note_list` | 列出/搜索笔记库（本机 IndexedDB）：`query` 匹配标题/作者/标签/链接/目录，`limit` 默认 20（上限 100）；每条带可复制的 id、时间、大小、目录、标签 |
| `note_get` | 读某条笔记正文，分段返回（每段 ≤8000 字，尾部提示 `offset` 续读）；正文超 5MB 只存元信息时明确说明 |
| `note_delete` | 从笔记库删除索引；**文件仍在下载目录，需要手动删除**；id 不存在时中文报错 |
| `douyin_collection` | 收藏夹 / 合集 / 作品列表页批量 → 一个合集 `.md`；默认不限量（`limit` 0/省略 = 不限，上限 500）、按作品 id 全局去重、串行间隔 ≥1.5s、单条失败进「未完成」、可断点续跑（`reset` / `forgetSeen`）；只读 |
| `douyin_transcript` | 抖音视频逐字稿（`[mm:ss]` 分段）；浏览器上送播放直链给你配置的后端（默认 `https://douyin-helper.xiaozhai.dev`），2s 轮询、`maxWaitSec` 默认 180（后端页面取音未传时默认 600，显式夹 30–600；录音长音频按长度自动放宽到 ≤18000）；`record:true` 时可用 `maxSeconds`（1–18000，不传 = 按视频时长 ≤18000）一次录完整段长音频，`muteTab`（默认 true）在录音期间静音该标签页；**多条批量（多开）**传 `urls`（1–50 条）+ `concurrency`（1–100，默认 4）：直链/转写可并行，**录音兜底串行占前台**（同窗口只有活动标签页稳定解码）；**长视频分段**传 `segments`（2–20）把同一作品切段、逐段多起点（seek）录音再按序拼回（录音仍串行，分段不提速），每段按 50MB 上传预算切；输出带覆盖率，缺尾 > 10s 直接写「完整性：缺尾 …· 建议重转写」；`record:true` 时 `engine:auto`（默认）**先**让后端 Playwright 打开作品页、读页面自己的签名详情取音频直链（需 `/healthz` 的 `browser=true`，约数秒；不先开本机标签页），后端不可用/失败才回退本机直链 → 本地录音；`local` 只本机；`backend` 只后端、不回退本地；需要先配后端 token；不做本地转写 |
| `douyin_ocr` | 抖音画面文字（抽帧 OCR，`[mm:ss]` 分段）+ 关键截图地址；同一后端与 token，默认最多 40 帧 / 1 秒间隔（4 分钟约 40 帧、10–20 秒），轮询固定 180s；截图是后端 `/assets/` 公开只读地址（只列 URL，不下载）；`maxFrames` 1–80、`intervalSec` 0.5–5；`douyin_note` 里默认 auto 也走这条同后端链路；不做本地 OCR |
| `bili_info` | 读单个 B 站作品的标题 / UP主 / 封面 / 统计 / 时长 / 发布 / 简介 / 评论；只读、不落盘、**不发后端请求**；身份以页面路径的 BV 为准（pathname > canonical），不符就报错；`comments` 默认 20（上限 50） |
| `bili_note` | 把 B 站作品整理成 Obsidian 风格 `.md`（frontmatter + 简介 / 数据 / 评论 + 可选 `## 逐字稿` / `## 画面文字` / `## 截图`）并下载、入笔记库；`transcript` / `ocr` 未传 = auto（配了后端 token 才请求，没配就零外发 + 正文提醒），`false` 强制关、`true` 强制开；无字幕时走后端 ASR（`media_url` + `Referer`）；文件名 `<标题> - <bvid>.md`；多 P 只处理 `?p=`（`p` 可覆盖）；身份不符不落盘；`saveNote:false` 只回预览 |
| `bili_collection` | B 站合集 / 系列页 → 一个合集 `.md`（目录 + 每条小节 + 未完成）；默认不限量（`limit` 0/省略 = 不限，上限 500）、按 BV 号全局去重（`bili:seen`）、串行间隔 ≥1500ms（默认 2500）、单条失败进「未完成」、可断点续跑（`reset` 只清当前列表进度）；逐字稿 auto、画面 OCR 恒关；只读、不点赞/投币/收藏/关注 |
| `bili_transcript` | 单视频逐字稿（`[mm:ss]` 分段、不落盘）；**需要先在 ⚙ 配后端 token**，未配 → 零请求零注入 + 中文可归因；一次一个作品；只用播放音频直链 + `Referer`，不上传 cookie、不做本地转写；0 段明说「不代表没有语音」 |
| `bili_ocr` | 单视频画面文字（抽帧 OCR，`[mm:ss]` 分段）+ 关键截图地址；同后端同 token，`ocrMaxFrames` 默认 40（1–80）、间隔固定 1s；截图是后端 `/assets/` 公开只读地址（只列 URL、不下载）；不做本地 OCR；0 段且 0 截图 = 失败（不冒充「没有内容」） |
| `bili_batch` | 一条多 P 视频（或 `urls` 多条链接）→ **一份**「B 站多P」`.md`；按 `pStart`/`pEnd` 取页（默认全页、本次上限 500）、按 `BV+cid` 去重、串行间隔 ≥1500ms（默认 2500）、单页失败进「未完成」、断点续跑（`reset` 只清本视频进度）；`?p=N` 单页语义不变；逐字稿 auto、画面 OCR 默认关（开启后画面文字与截图都写进同一份 md）；只读 |
| `youtube_collection` | YouTube 播放列表 → 一个合集 `.md`；默认不限量（`limit` 0/省略 = 不限，上限 500）、按 videoId 全局去重（`youtube:seen`）、串行间隔 ≥1500ms（默认 2500）、字幕优先、无字幕走 ASR（auto）、OCR 恒关、单条失败进「未完成」、可断点续跑；只读、不订阅/点赞/收藏 |
| `web_search` / `read_url` | REST 搜索 / 抓取（结果含 `authority`、`rerank_score`） |
| `load_skill` | 取 Skill 正文（渐进式披露） |

**会话**：侧栏 ☰ 里可搜索（标题+正文）、导出 Markdown（单个或全部），底部常驻累计 token，填了单价才显示费用估算。

**元素 id 为什么长这样**：`e{每页随机 token}_{快照代数}_{序号}`，例如 `ehbdm_1_3`。三件事同时成立：

1. **同页不撞号** —— 每个标签页有独立 token，避免"拿 A 页的 id 去点 B 页同号元素"的静默误点
2. **跨快照可复用** —— 元素没变，id 就不变；否则输入完再点按钮就找不到 id，模型只能重跑完整快照
3. **失效语义明确** —— 元素被移除或页面变了，旧 id 报错并提示重新快照

## 扩展能力的两种方式

```
① Skill（零代码）    写一个 .md 就能加能力           ✅ 普通用户
② 工具源码           往 lib/host-chrome.js 加工具    贡献者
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

添加方式：侧栏 **✦** → 粘贴导入（立即生效）、从 URL 拉取，或「导出全部」把自定义 skill 拼成一个文件分享。内置示例：`news-digest`、`jd-price-compare`、`github-repo-eval`（开源仓库尽调：能不能用 / 能不能引依赖）、`youtube-to-markdown`（YouTube → 学习笔记：有字幕用字幕，无字幕走后端 ASR，可选画面文字）、`douyin-to-markdown`（单个抖音作品 → Markdown 笔记）。

### ② 工具源码

给模型加一个新动作，就在 `lib/host-chrome.js` 的 `tools` 数组里加一条（`name` / `description` / `input_schema` / `run`）。页面侧的读写函数放 `lib/page-fns.js`，**必须完全自包含** —— 见 [docs/HANDOFF.md](docs/HANDOFF.md) 第 4 节的铁律。

## 安全模型

安全靠分层，不靠提示词。

| 层 | 做法 |
|---|---|
| **动作分级** | `forbidden`（密码字段，永远拒绝）/ `payment`（支付、下单、结算、购买、转账、退款 → 必须确认）/ `submit`（提交、发送、删除、保存、授权 → 按站点规则）/ `read`（放行） |
| **判定依据** | 执行前注入 `elementMeta(id)` 读 `tag` / `type` / `label`，**不看模型自述** |
| **权限档位** | 严格（提交类与页面脚本一律确认）/ 标准（按站点规则，未配置则询问）/ 自动（提交类与页面脚本放行）。支付类三档都要确认，密码字段永远拒绝 |
| **站点规则** | 按域名设 放行 / 询问 / 禁止；审批卡上可一键「本站点始终允许」，但改变不了支付类和密码字段 |
| **Skill 绕不过去** | 门禁在工具层。恶意 skill 可以说服模型，但点不动危险按钮 |
| **审批可追溯** | 每次拦截/放行都把决策写进工具结果（`（用户已确认 · 提交类 · item.jd.com）`），重渲染、复制对话后仍在 |
| **数据最小化** | Key 只存在 `chrome.storage.local`；Markdown 先整体转义；链接仅允许 `http/https/mailto/#/` |

## 上下文与成本

- **预算**：估算 token（中英混排按 3 字符 ≈ 1 token）超过 **24k** 时触发压缩 —— 较老的完整轮次交给模型压成一段工作记录，摘要注入 system prompt，`messages` 只保留最近几轮
- **切点**：只能落在「用户发起的普通消息」之前，保证 head 里的 `tool_use` / `tool_result` 一定成对、tail 一定从干净的用户轮开始；`dev/test-compact.mjs` 穷举 `keepTail` 盯着这条不变量
- **摘要不带元素 id**：id 刷新后必定失效，留在摘要里只会诱导模型误点

## 开发与测试

> 版本：当前工作区 `0.9.7`（`manifest.json` 与侧栏标题一致）；工具数、单测套数与断言数见本节与「现状」，改动后请同步。

```powershell
node dev/build.mjs           # 产出 dist/（只复制扩展真正需要的文件）
node dev/serve.mjs           # preview 服务器（8099）
node dev/test-compact.mjs    # 上下文压缩切点与摘要请求（19 项）
node dev/test-skills.mjs     # Skill 解析 / 合并 / 索引（28 项）
node dev/test-sessions.mjs   # 会话导出 / 搜索 / 用量与费用估算（31 项）
node dev/test-agent.mjs      # agent 循环：工具配对、审批、异常、步数上限（51 项）
node dev/test-host.mjs       # 动作分级、门禁、跨 frame 路由、双击/拖拽/手势/键盘/选区 / 录音归因（播放失败码 + 0 字节四向：未确认在播 / 未缓冲 / 页面消失 / 空录音）（185 项）
node dev/test-commands.mjs   # 侧栏 / 与 @ 命令面板：前缀识别 / 过滤 / 插入文案 / 键盘互斥 / 防漂移（62 项）
node dev/test-video.mjs      # YouTube：URL 识别 / XML 解析 / 语言选择 / 媒体挑选与白名单 / ASR·OCR 三态与错误文案 / 章节·封面 / 笔记组装 / 页面注入 / 播放列表与 youtube_collection（797 项）
node dev/test-youtube-media.mjs # YouTube 页面取流：直链候选与续传 / Range 与放行窗口 / 403 换候选用例 / 上传兜底形状（104 项）
node dev/test-douyin.mjs     # 抖音：链接 / 短链 / 分享口令 / 宽容归一 / 笔记组装 / 图片白名单与封面 / 评论字段（含清洗）/ 统计「未取到」/ 文案清洗 / 页面话题承接 / 计数解析·短标题 / 逐字稿三态纯函数 / 图片内嵌（MIME·base64·data URI·渲染矩阵）/ 完成度写入产物（transcript_segments·合集三计数）/ 水印判定与逐字稿覆盖范围（441 项）
node dev/test-douyin-page.mjs # 抖音页面注入层：登录墙 / 风控 / 页面自证身份 / 评论上下文 / world:'MAIN' / 可见 DOM 富提取 / 作者排除 self / 统计 DOM 解析 / 封面白名单（含 og:image）/ 回复 isReply / 评论默认 30（151 项）
node dev/test-douyin-collection.mjs # 抖音收藏夹/合集批量：链接归一 / 进度续跑 / 全局去重 / 熔断 / 合集组装 / 页面枚举 / 工具层集成（242 项）
node dev/test-douyin-transcript.mjs # 抖音逐字稿 + save_note + embedImages：未配置零请求 / 401·429·5xx·网络 / 202→轮询 done / 超时 / play_addr 白名单与身份 / 笔记成功+失败 / transcript:false 强制关 / auto 三态 / 后端地址一致性 / douyin_info 三态 / 取消 / 文件名清洗与体积 / 图片内嵌与 4MB 预算 / 复用旧笔记 plan·reuse·完成度 / 水印段数记 0 与首行覆盖段 / 可见性激活·分段裁剪·seek 失败中止 / engine auto·backend·local / 后端优先不碰前端标签页（404 项）
node dev/test-douyin-ocr.mjs # 抖音画面 OCR：工具与 schema 契约 / 未配置零请求 / 401·429·5xx·404 归因与请求形状 / 202→轮询 done（段+截图绝对地址）/ 固定 180s 超时 / 截图路径白名单与丢弃计数 / 笔记两节与 20 张上限 / douyin_note auto 两态·显式 false·显式 true 未配置·图文不适用 / 合集 schema 默认关 / token 合规（176 项）
node dev/test-notes.mjs      # 笔记库：纯函数（含目录分组）/ 存储层（内存适配器）/ 宿主自动入库 / note_list·note_get·note_delete / 笔记目录 / 标签归一 / 侧栏接线静态守卫（133 项）
node dev/test-bilibili.mjs   # B 站：链接/BV/短链 / state 归一与身份 / 播放源白名单与优先级（含 backup 候选）/ 评论清洗 / 笔记渲染 / 注入层 / 工具与后端 media_url+referer / 合集纯函数与宿主集成 / 三新工具（逐字稿·画面文字·多P批量）与多 P 纯函数 / skill 与文档（547 项）
node dev/test-recorder.mjs   # 标签页录音：消息协议 / MediaRecorder 分片 / 停止与错误码 / 宿主接线 / 页面内 captureStream 路径 / 选 <video>·在播确认（含 ended 续播）·seek 后等缓冲·recordStop 复原选中元素 / 隐藏页与失败态恢复 / 失败释放捕获流（203 项）
node dev/test-debug-log.mjs  # 本机调试日志：脱敏（token/authorization/cookie/query）/ 环形缓冲 / debug_* 工具与导出（49 项）
node dev/test-errors.mjs     # 失败语义统一：6 类真实样本 / code 优先 / 幂等与截断 / 表与 README 同源 / self_diag·debug_export 计数接线（162 项）
node dev/test-backend-jobs.mjs # 后台任务：background 立即返回 / request_id 幂等 / 同批去重 / 健康检查不负缓存 / 列表分页 / get 默认·上限·截断 / 453 段完整保存 / OCR / B站·YouTube / retry / 旧后端 404 / UI 接线（72 项）
node dev/probe.mjs           # DeepSeek 能力探针（端点差异、混合工具、流式结构）
node dev/probe-douyin-detail.mjs 9222  # 真机探针：作品页内同源详情接口能否取到 play_addr（只读；port 缺省依次试 9222/9223）
node dev/probe-attach-record.mjs   # 真机 attach 现有 Chrome：验证 seek 后能录、双标签并行（只开/关自己的标签；前置见 §attach）
```

> **多工作流并发**：工作区可能同时存在其它工作流的未提交改动（例如 `lib/cdp.js`、`pageRequest`、`devtools_*`）。提交时**禁止 `git add -A`**，只显式 `git add` 本次文件，并用 `git status --short` 复核暂存区。

页面侧回归页：`http://127.0.0.1:8099/dev/fixtures/dom-test.html`（57 项断言）—— open shadow root、同源 iframe、id 跨快照稳定性、双击/拖拽/手势/键盘/选区的事件序列、"序列化执行"（用 `new Function` 只保留函数源码，模拟注入到隔离世界）。

### 真浏览器 E2E

Chrome 158 移除 `--load-extension` 之后，真扩展只能这么验：**独立 Edge + CDP 装载**（不碰日常浏览器的 profile）。

```powershell
node dev/build.mjs
powershell -File dev/start-edge.ps1 -Fresh     # 打印 pid 与调试端口（默认 9333）
node dev/e2e-frames.mjs 9333                   # 跨域 iframe：33 项，不调模型、免费
node dev/e2e-windows.mjs 9333                  # 跨窗口：17 项，不调模型、免费
node dev/e2e-video.mjs 9333                    # YouTube 字幕 → 笔记：27 项，不调模型、免费
node dev/e2e-jobs.mjs 9333                     # 后台任务 dialog：列表/筛选/加载更多/保存/重试/重开/错误态：22 项，不调模型、免费
node dev/e2e-edge.mjs 9333                     # 模型端到端：40 项，真实调 DeepSeek
taskkill /PID <pid> /T /F                      # 用完关掉
```

两个环境事实（实测 Chrome 158.0.8127.37）：

- Chrome 137+（含 158）branded 版**静默忽略** `--load-extension`（不报错、退出码 0），而 `--disable-extensions-except` 仍生效 → 所有扩展被禁用，扩展页只剩 `ERR_BLOCKED_BY_CLIENT`。`dev/e2e.mjs`、`dev/e2e-cdp.mjs` 已改用 `--enable-unsafe-extension-debugging` + CDP `Extensions.loadUnpacked`（不需要 pipe，`--remote-debugging-port` 即可）。
- DevTools 桥是**惰性重连**：空闲 60 秒自动释放（浏览器顶部黄条消失），下一次 `devtools_*` 调用会自动重新接管（黄条再出现一次）；所以「释放」的判据是 `chrome.debugger.getTargets()` 里该 tab 无 `attached`，而不是「下一次调用报错」。

三个脚本的判据都一样：**目标页面自己记录的操作日志**，不看模型自述；另外都会断言侧栏页没有未捕获异常。`e2e-frames` 用 `dev/fixtures/frames.html`（`127.0.0.1` 与 `localhost` 天然跨域，还能帧套帧，外加一个 `sandbox` 框架验证"某个 frame 注入不可用也不能拖垮整体"）。

辅助脚本：`dev/ext-id.mjs`（取扩展 id 并确认扩展页真能用）、`dev/probe-ext-state.mjs`（扩展是「能用」还是「被阻止」）、`dev/attach.mjs`（连任意 CDP 端口看 target）、`dev/probe-cdp3.mjs`（枚举本机调试端口）。

### attach 现有 Chrome（真机验证，含登录态）

`dev/probe-attach-record.mjs` 连你**正在用的 Chrome**（不新起浏览器、不动你的标签页），用来验证只有真机能回答的假设：

```powershell
# 前置：Chrome 打开 chrome://inspect/#remote-debugging → 允许远程调试（一次）
node dev/probe-attach-record.mjs --seconds 3            # 默认测 74 分钟播客那条
node dev/probe-attach-record.mjs --video "<url>"        # 换别的作品
```

它只做三件事：`Target.createTarget` 开自己的标签页 → `Runtime.evaluate`（seek + `captureStream()` + `MediaRecorder`）→ 关闭自己开的标签页；
**绝不关闭/导航你已有的标签，不读 cookie/storage**。

已验证的结论（2026-12-14，Chrome 158，40 个标签页的用户会话）：

- seek 到任意秒后 `captureStream()` 能录到音轨（1 轨，3 秒 ≈ 8.8KB）；
- 两个标签页可以同时录音，墙钟 ≈ 单段耗时（并行成立）；
- **后台新建的抖音作品页 `document.hidden=true` → 播放器不初始化**（`duration=NaN`、`readyState=0`、title 空），激活一次后 ~2.5s 就绪，再被挤回后台音频仍继续出；
  所以录音路径有 `ensureVideoPlayable`（`recordProbe` 报 `hasVideo && duration===0` 时激活一次，16×500ms），抓数据路径不激活；
- `play()` 在无用户手势时被自动播放策略拒绝——探针用 `userGesture:true` 复演真机条件（真机上你早已点过页面）。

踩过的坑：`/json/version` 返回 **404 属实例调试模式正常**（端口从 `DevToolsActivePort` 读）；默认 profile 单连接槽位，attach 超时**不要反复重试**，
去 `chrome://inspect/#remote-debugging` 把开关关掉再打开一次；脚本与 `dev/probe-douyin-detail.mjs` 共用同一套「先激活后台页再录」的约定。

启动语义、密钥放置、排障清单全部在 **[docs/dev-setup.md](docs/dev-setup.md)**；接手项目先读 **[docs/HANDOFF.md](docs/HANDOFF.md)**。

## YouTube 取流为什么这么难

- **直链是一次性票据**：`ip=` 绑出口、`expire≈6h`、`c=` 客户端身份、`sig=` 签名；改其中任何一个参数就 `403`（Range 也一样）。
- **能读多远由 client 决定**：`android_vr` 自 2026-08-17 起全量 `403`；`web` 系被强制 SABR（响应里没有直链）；`visionos` / `tv_samsung` 能拿到整段。
- **所以顺序固定**：页面数据（SABR 时无 url）→ innertube 客户端矩阵（`visionos` → `tv_samsung` → `ANDROID` → `IOS`）→ 直链投递 / 下载上传 → 录音兜底。
- **别在「换清晰度 / 换 Range」上花时间**：真机实测无效——同一 itag 换 Range 仍 `403`，问题在票据与客户端身份，不在分段。

客户端参数不是猜的，照抄 yt-dlp 源码：`_video.py:144`（`_DEFAULT_CLIENTS`）、`_base.py:313-329`（visionos）、`_base.py:384-397`（tv_samsung）。

## 现状

**已实测**（真 Chrome/Edge + 自动化）

- 流式解析、多轮工具循环、证据驱动的拒绝执行（比价发现贵 60% 就不下单）
- 审批闭环：支付类点击 → 确认卡 → 允许 / 拒绝后模型如实回报"页面保持原状"；三档权限、站点规则、「本站点始终允许」均实测生效
- 增量快照、上下文压缩、DOM 穿透（57 项）、跨域 iframe（33 项）、跨窗口（17 项）、跨标签四个工具、双击 / 拖拽 / 悬停 / 右键 / 中键 / 长按 / 轨迹 / 滚轮 / 键盘 / 选区（host 层实测）
- 会话导出 / 搜索 / 用量与费用估算、消息复制 / 编辑重发 / 重试 / 重命名、模型端到端 40/40、YouTube 字幕 E2E 本次 16/27（上游 `timedtext` 空内容/PO token；`dev/e2e-video.mjs` 的「无字幕必须报错」组已随 ASR 升级失效，见 knownConflicts）、**3857 项单测**全通过（19 套：host / douyin-page / douyin-transcript / douyin-ocr / douyin / douyin-collection / bilibili / notes / commands / video / youtube-media / recorder / debug-log / errors / agent / skills / sessions / compact / backend-jobs）、**后台任务 E2E 22 项**（真 Edge 扩展页：列表/筛选/加载更多/保存/重试/重开/未配置·不可达错误态/elapsed 显示）
- `chrome --pack-extension` 打包成功

**尚未验证**

- 真实站点上的效果：超复杂 DOM、层层嵌套的广告 / 支付 SDK
- 自动化装载扩展在 Chrome 上是否可行（Chrome 已移除该开关；Playwright 的 `launchPersistentContext` 走同一个开关，同样被挡）

## 已知限制与路线图

- [ ] **标签页分组** —— 没有 tab group 管理
- [ ] **封闭 shadow root**（`mode: "closed"`）—— 标准无法从外部访问
- [ ] **sandbox frame** —— 未开 `allow-scripts` 的框架可读不可操作（沙箱语义）
- [ ] **原生 HTML5 拖放** —— 合成事件触发不了 `dragstart` / `drop`（图片、文件拖放拖不动；依赖 `setPointerCapture` 的库也可能拖不动）
- [ ] **跨 iframe 拖拽** —— 坐标是 frame 局部的，`from` / `to` 必须在同一个 frame
- [ ] **原生鼠标行为** —— 原生右键菜单、中键开新标签、原生滚轮滚动、Tab 移焦点都出不来（只对页面自己的监听器生效）
- [ ] **触摸手势** —— 只做鼠标/指针事件，没做 `touchstart` 系列（移动端页面不适用）
- [ ] **截图兜底** —— 需要多模态模型，DeepSeek 文本模型不适用
- [ ] **B 站字幕接口** —— `player/v2` 要 wbi 签名，本版统一走后端 ASR（不是「视频没字幕」）
- [ ] **B 站番剧 / 课程** —— `/bangumi/play/`、`/cheese/`、`/read/` 不支持，只处理 `/video/BV…`
- [ ] **B 站分 P** —— 单页工具（`bili_info` / `bili_note`）仍只处理 URL 指定的那一 P；要整条批量用 `bili_batch`（`pStart`/`pEnd`，默认上限 500 页、串行间隔 ≥1500ms、按 `BV+cid` 去重，失败进「未完成」可续跑）
- [ ] **YouTube 画面 OCR 依赖后端直链** —— `ocr` 仍把 `googlevideo` 直链交给 `/v1/ocr`；mf01 到 `googlevideo.com` 不通时通常拿不到画面文字（属预期失败，不重试、不消耗上传配额）
- [ ] **ASR 有同音错** —— 后端语音转写存在同音字/专有名词误识别；学习笔记按上下文校正措辞，不能把逐字稿当逐字原文引用
- [ ] **OCR 只认烧录文字** —— 只识别画面中烧录的字幕/贴纸/PPT 文字；模型口播、浏览器渲染 UI、动态图表里的文字不在范围内
- [ ] **整页批量不支持** —— UP 主空间整页、YouTube 频道整页都不支持；只处理单个作品、合集 / 系列、播放列表
- [ ] **Skill 无签名** —— 从 URL 导入时无法验证来源，请先看清内容
- [ ] **YouTube 字幕正文 / 本机出口被判 bot**（2026-12-12 实测，本机环境）—— `timedtext` 一律 `200` + 空 body、直链仅放行开头约 1.2 MiB ⇒ 无字幕视频拿不到音频；扩展已改为**如实降级**（笔记照常产出、只标原因），不重试、不消耗上传配额
- [ ] **YouTube 上一条的规避** —— 换出口 IP / 给后端配置可出网代理；扩展侧不做 PO token
- [ ] **抖音 SSR 已无 `play_addr`**（2026-12-12 实测）—— 详情改由客户端拉取，`PAGE.douyinPlayAddr` 取不到播放直链（`<video>.currentSrc` 是 MSE 的 `blob:`）。
  已加三条出口：① **页面内同源调 `/aweme/v1/web/aweme/detail/`** 取 `aweme_detail.video.play_addr`（`PAGE.douyinDetailPlayAddr`，自动兜底一次）；② `douyin_transcript({ record:true })` **录页面声音 → `/v1/upload` 上传 → 同一条转写轮询**（**从视频开头录**，实时 ≈ 视频时长）；③ **`record:true` + `engine:auto/backend`** 让后端 Playwright 打开作品页读它自己的签名详情、取音频-only 直链（2026-12-15 上线，不占本机前台、不实时录）。
  验证状态：后端取音在 mf01 真机连续 6 条成功（3 分钟作品约 34–40 秒）；本机扩展直链兜底链路有单测，真机站点效果仍需按实际标签页状态验证。
- [ ] **本地录音兜底仍是实时成本**（2026-12-12 实测）—— 10 分钟视频 ≈ 10 分钟录音，且要求页面正在播放（`<video>` 有音轨）；`tab_record` 单次上限 900 秒、`rate` 最高 2；`douyin_transcript` 的 `maxSeconds` 默认就到 **18000（5 小时）**（24kbps opus ≈ 54MB，仍在上传 60MiB 内），但**总耗时仍等于音频时长**——分段录不会变快，多标签同时录也不可靠（同窗口只有一个活动页，网页/浏览器会停后台音频）。当前批量录音用前台锁串行。
  **后端 Playwright 取音已上线（2026-12-15）**：`record:true` 且 `/healthz` 返回 `browser=true` 时，auto/backend 引擎**先**让后端真实浏览器打开作品页读签名详情、取音频-only 直链（不用本机前台、不实时录、不先开标签页）；mf01 实测 3 分钟作品约 34–40 秒（含转写）。后端不可用/失败才回退本机直链/录音；未传 `maxWaitSec` 时后端页面取音默认等 600s（长视频 ASR 预算）。
- [ ] **录音可见性与 0 字节归因**（2026-12-15 修复）—— 开录前检查 `document.visibilityState`，隐藏页直接报 `page-hidden`；后台新页（`hasVideo:false`）和复用的隐藏页都会先激活；`recordPoll` 改读 `recordStart` 选中的 `<video>`，并带 `visible` 供宿主中途发现页面被切后台；0 字节按 `record-unconfirmed` / `record-not-buffered` / `record-page-gone` / `page-hidden` / `empty` 归因，各带「下一步」。**不要给 `<video>.muted` 加 `configurable:false` 写锁**（旧临时招会让解除/复原失效、回执失真）；需要安静用 `muteTab`
- [ ] **逐字稿可自证覆盖到哪**（2026-12-13）—— 单段 ≤20 字且命中窄样式（`字幕by` / `字幕：by` / `@某人 制作|出品|剪辑`）判为「疑似画面水印」，按 `段数：0` 呈现（宁漏判不误杀）；首行带 `覆盖 00:00–02:39 / 全长 02:49`，**缺尾 > 10 秒才标缺口**；无时长来源时不写「全长」
- [ ] **`tabCapture` 在当前入口形态下拿不到授权**（2026-12-12 实测）—— `setPanelBehavior({openPanelOnActionClick:true})` 下点图标只切侧栏，Chrome 跳过 tab 级授权，`getMediaStreamId` 必报 `Extension has not been invoked for the current page`；已改用页面内 `<video>.captureStream()`（无需授权），旧 `tabCapture` + `offscreen` 实现保留但不调用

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

设置面板标题右侧有版本号，点 **「运行诊断」** 会就地打印权限与页面注入状态。

**任何工具失败现在都是同一个结构**：一句话原因 + 类型 + 可执行的下一步。模型和用户看后两行就能决策，不用读源码猜。

真实输出（`douyin_info` 未登录时，前两行是工具原有文案、后两行是统一追加的）：

```
需要登录：这个抖音页面要求登录后才能看到作品数据。请先在这个浏览器里登录抖音，再把链接发我。
类型：site
下一步：登录该站点后重试
```

`debug_log` 的 error 条目带 `[类型]`，`self_diag` / `debug_export` 末尾会按类型计数（`config 1 · site 3 · network 0 …`）。

<!-- 下表与 lib/errors.js#ERRCAT.kinds() 同源：改错误语义时同步改 lib/errors.js，再更新本表。只改 README 不算改。 -->
| 类型 | 典型现象 | 下一步 |
|---|---|---|
| `config` 缺配置 | 后端地址 / token / API Key 没填，或没开开发者模式 | 在 ⚙ 里填后端地址与 token 后重试 |
| `site` 站点限制 | 登录墙 / 机器人验证 / 地区限制 / 需要 PO token / 站点改版 / 无字幕轨 / 不可播 | 换网络出口或登录该站点后重试 |
| `network` 网络 | 超时 / 连不上 / DNS / 连接中断 / 502·503·504 / 429 限流 | 稍后重试；持续失败看 debug_timeline |
| `permission` 权限 | 未授予权限 / 需要用户手势 / 内置页不可访问 / DevTools 占用 | 关闭该标签页的 DevTools 后重试 |
| `content` 内容 | 内容真的有但取不到 / 解析失败 / 0 段 / 空响应 / 格式不认识 | 确认该媒体确有字幕/语音后重试 |
| `unknown` 其它 | 不匹配以上任何一类 | 跑 self_diag 并把输出贴回来 |

### 后端运维（配额 / 429 / 改 `.env`）

> 插件只做客户端；下面这些是 `douyin-helper` 后端（mf01）侧的口径，排障时先分清「是配额还是网络」。

- **每小时配额**（滑动窗口、按 token 分桶、互不相吃）：转写（`/v1/transcribe` 与 `/v1/upload` **共用同一个桶**，上传也算一次转写）与画面 OCR 各一个桶。另有每 token **每分钟 60 次**的粗限流（`rate_limited`，`Retry-After: 60`）与队列深度上限（`queue_full`）。
  键名 `DOUYIN_HELPER_TRANSCRIBE_PER_HOUR` / `DOUYIN_HELPER_OCR_PER_HOUR`（代码缺省 5/h；**0 = 不限**）。生产 mf01 自 2026-12-14 起把转写桶设为 **0（关闭）**，给长音频/多标签页并发让路；OCR 桶仍是 60/h。客户端看到的提示不写死数字，改配置不用改扩展（`docker compose up -d` 重读 `.env`）。
- **`429` 有两种来源，看响应体就能分**：
  - **nginx**（上传洪泛，`limit_req`）→ **HTML 错误页**（`<html>…429 Too Many Requests…`），不是 JSON；
  - **应用**（FastAPI）→ **JSON** `{"detail":"transcribe_quota"}` / `{"detail":"ocr_quota"}` / `{"detail":"rate_limited"}` / `{"detail":"queue_full"}`。
    插件对前者只会报「网络/超时类」文案，对后者能说清「配额满了」——贴日志时请连响应体一起贴。
- **改 `.env` 必须 `docker compose up -d`**：`docker restart` **不会**重读 `env_file`（compose 只在**创建容器**时注入环境变量），改完跑 restart 的现象是「配置没生效」。
- **改前备份 + 回滚**（都是幂等的，先备份再动）：

  ```bash
  cd ~/douyin-helper
  cp .env .env.bak.$(date +%F-%H%M)     # 改前备份
  $EDITOR .env                          # 只改需要的键（token 键名 DOUYIN_HELPER_TOKEN）
  docker compose up -d                  # 不是 restart
  BASE=https://douyin-helper.xiaozhai.dev
  curl -fsS "$BASE/healthz"             # 期望 200
  # 回滚：恢复备份后同样用 up -d（不要 restart）
  cp .env.bak.<时间戳> .env && docker compose up -d

- **2026-12-16 后台任务部署**：`QUEUE_DEPTH=512`、`KEEP_JOBS=1000`；镜像 `ecff7ca…`（回滚锚点
  `douyin-helper:rollback-20261216114427`）；nginx 新增 `/v1/jobs` 与 `/v1/jobs/{id}/retry` 放行。
  真实联调：画生《2D游戏制作技巧》第5集提交 → `done` 8 段/15.2s → 列表/保存成功。当前生效值见后端 `RUNBOOK.md` §30。
- **2026-12-14 生产配置**：转写小时桶 `0`（不限）、`MAX_SECONDS=21600`（6h 媒体）、`JOB_TIMEOUT=21600`、`QUEUE_DEPTH=64`、`RATE_PER_MIN=600`；
  OCR 桶仍 `60/h`。同日把 `Settings.load()` 的小时配额改为 `minimum=0`（0=不限；以前会被夹成 1，写 0 反而更严）。
- **镜像源 403 时的热补丁上线**（2026-12-14 遇到）：`docker compose build` 因 `docker.xuanyuan.me` 拉 `python:3.11-slim` 返回 403；
  改动只在 `app/*.py` 时可用 `docker cp` 进容器 → `docker commit douyin-helper douyin-helper:local` → `docker compose up -d`；
  回滚锚点 `douyin-helper:rollback-20261215-preplaywright`（= `rollback-20261214` 之上的上一版；2026-12-15 的 Playwright 取音上线前镜像 `57bd88351d99`）；本轮生产镜像 `39b86f88896c`（3.3GB，含 Chromium+Xvfb，旧 1.59GB）
  镜源修好后应再用源码 `--build` 重建一次替换热补丁镜像。
  ```

  镜像级回滚见后端仓 `RUNBOOK.md` §8/§24（回滚锚点 tag 在 build 之前打）。

## 隐私与密钥

- **产品代码里没有任何密钥**。Key 由用户在设置里填写，存 `chrome.storage.local`，只发往 `api.deepseek.com`
- 测试脚本从 `.env` 或环境变量读 key（`dev/load-env.mjs` 只塞进 `process.env`，不打印）
- `.gitignore` 挡掉 `.env*`、`*.key`、`*.pem`、`*.p12`、`secrets*.json`、`.research/`、`dist/`
- 仓库自带 **pre-commit 密钥扫描**：`.gitignore` 挡不住"源码里硬编码一行 key"，这一层补的就是这个缺口

  ```bash
  git config core.hooksPath dev/git-hooks   # 每个 clone 做一次
  ```

- `chrome.storage.local` **不加密**，同机程序可读 —— 建议用限额的子 key，别放主 key
- **笔记库只存本机**：保存的笔记正文与页面公开元信息写入侧栏同源的 **IndexedDB（数据库 `dsh-notes`、对象仓库 `notes`，keyPath `id`）**，
  不上传、不联网、不含 token/cookie；单条正文上限 **5 MB**（超限只存元信息）。
  **删除只删索引** —— 下载目录里的 `.md` 文件不受影响，需要**手动删除**；
  **清空浏览器站点数据会丢索引**（文件还在下载目录，但笔记库查不到）。
- **抖音逐字稿 token** 只存本机 `chrome.storage.local.settings.douyinToken`，只发往你在设置里填的后端（`authorization: Bearer`，不带 cookie）；
  服务端那一份 token 在 mf01 服务器 `~/douyin-helper/.env` 的 `DOUYIN_HELPER_TOKEN`（客户端永不读取；**文档只写键名，不写 token 值**）。要停用在设置里勾「清除已保存的 token」再保存即可。
- **抖音助手后端**：默认地址 `https://douyin-helper.xiaozhai.dev`（只允许 https，本机联调可用 `http://127.0.0.1` / `http://localhost`）。
  设置项：UI「抖音助手后端地址」/「抖音助手 token（逐字稿用）」，键名 `douyinBackend` / `douyinToken`。
  **默认行为 auto**：未传 `transcript` 时——配了 token 就自动转写并把 `## 逐字稿` 写进笔记；没配就不发任何请求、笔记照常产出并写一行「逐字稿：未配置抖音助手后端（设置里填地址与 token 后可自动生成）」。
  成本约 30 秒 / 4 分钟视频（`maxWaitSec` 默认 180，夹 30–600，只有一次 POST）。
  失败语义：401（token 不对）/ 429（限流）/ 5xx（后端出错）/ 超时 / 没拿到播放地址 / 后端返回 0 段，各自中文可归因，
  **文案笔记照常产出**，`## 逐字稿` 里写「逐字稿未取到：<原因>」；转写只发送播放直链与 `lang:"zh"`，结果只写本机 `.md`。
  「没拿到播放地址」的两条出口：① 页面内同源调 `/aweme/v1/web/aweme/detail/`（自动，一次）；② `douyin_transcript({ record:true })` 录页面声音走 `/v1/upload`（显式、**从视频开头录**、实时 ≈ 视频时长；笔记/批量不录音）。
- **调试日志只存本机**：`lib/debug-log.js` 的日志只在本机内存（最近 1000 条）与 `chrome.storage.local.dshDebugLog`（最近 300 条 / ≤200KB），
  写盘前已脱敏（token / authorization / cookie / `?sig=` / `&sign=` 一律 `***`，URL 只留 origin + pathname），不上传；
  随时可用 `debug_clear` 一次清除（内存与持久化一起清）。
- **`debugger` 权限（DevTools 桥）默认不启用**：manifest 里声明它是为了让侧栏在**你手动打开「开发者模式」**后，
  能读接口响应体、控制台与整页截图（`devtools_*` 五个工具）。开启后只在**执行需要它的操作期间**临时接管当前标签页：
  浏览器顶部会出现「正在调试此浏览器」黄条（可随时点 Cancel 结束），**空闲 60 秒自动 detach**，不会常驻。
  桥只开放网络/控制台/截图/性能等白名单命令；`devtools_eval` 走权限档位（严格每次确认 / 标准按站点规则 / 自动放行）。
  不开启「开发者模式」时，这五个工具不会出现在工具列表里，也不会触发任何接管。

## 参考

- [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo)（MIT）— UI 交互形态与 Anthropic 协议选择
- [nanobrowser](https://github.com/nanobrowser/nanobrowser)（Apache-2.0）— 浏览器控制层三原则：稳定元素引用 / 真实输入 / 动作回执
- [DeepSeek 联网工具](https://api-docs.deepseek.com/zh-cn/guides/web_tools/) · [Search / Fetch API](https://api-docs.deepseek.com/zh-cn/guides/search/)
- [Cebian](https://github.com/maotoumao/Cebian)（AGPL-3.0）— pointer 事件序列与 DPR 修正的实现细节

## License

[MIT](LICENSE) © 2026 jd7438716

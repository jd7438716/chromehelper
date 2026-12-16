# 交接文档（HANDOFF）

> 给接手这个项目的下一个 session / 下一个人的**自包含**说明。
> 看完这份就能开始改，不需要原会话的上下文。
>
> 最后更新：2026-12-16（0.9.7：**后台任务（关电脑续跑）**—— 抖音 page_url 后台提交、`request_id` 幂等、后端任务列表/分页/重试/重启恢复、侧栏 ⏳ 后台任务 + `backend_jobs` 工具；推荐队列 512 / 终态保留 1000。上一版 0.9.6：YouTube 页面取流、页面内 `captureStream()` 录音、DevTools 桥 + 本机调试日志、B 站合集与 YouTube 播放列表批量）。扩展版本 `0.9.7`。
> 文中行号与数字会随代码漂移 —— 改动后请顺手更新对应位置和第 7 节。

---

## 接手先看这 5 行

- 当前版本 `0.9.7`；本次实测绿：3857 单测（19 套；含笔记库 133、命令面板 62、B 站 547、YouTube 797、页面录音 203、调试日志 49、失败语义 162、后台任务 72）+ 后端 pytest 290 + 后台任务真 Edge E2E 22；既有 E2E 重跑：跨域 frame 33、跨窗口 17 全绿；YouTube 字幕 16/27（上游 timedtext 空内容/PO token + 已登记的无字幕失效组）；`e2e-edge` 40 项未重跑（会真实调模型）
- 想改东西：先读 **第 4 节铁律**（8 条，全是踩坑换来的），再看 **第 2 节「想改什么去哪」**表
- 改完验证：`第 6 节` 四套命令，**测试通过 ≠ 浏览器里是新代码**（6.0 讲原因）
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

# 4. 验证没坏（纯逻辑十九套，全部应绿：19 + 28 + 31 + 51 + 185 + 62 + 797 + 104 + 441 + 151 + 242 + 404 + 176 + 133 + 547 + 203 + 49 + 162 + 72 = 3857）
node dev/test-compact.mjs    # 19
node dev/test-skills.mjs     # 28（新增 bilibili-to-markdown 多一条解析断言）
node dev/test-sessions.mjs   # 31
node dev/test-agent.mjs      # 51
node dev/test-host.mjs       # 185（抖音工具条件注册：不加载 douyin.js 时仍是 24 条且无 save_note；录音归因：播放失败码 + 0 字节四向）
node dev/test-commands.mjs   # 62（/ 与 @ 命令面板：前缀识别 / 过滤 / 插入文案与单行截断 / 键盘互斥 / 防漂移静态守卫）
node dev/test-video.mjs      # 797（YouTube：字幕解析 / 语言选择 / 笔记组装 + 媒体挑选·白名单·身份 / ASR·OCR 三态 / 错误文案全表 / 章节·封面 / 截图归一 / youtubeMedia 注入 / 播放列表枚举 + youtube_collection 宿主集成 + 闸门 + 文档 + 上传兜底（组 [24]–[28]））
node dev/test-youtube-media.mjs # 104（页面取流：直链候选与续传 / Range 与开头放行窗口 / 被拒后换候选 / 上传兜底形状）
node dev/test-douyin.mjs     # 441（抖音：链接 / 短链 / 分享口令 / 宽容归一 / 笔记组装 / 图片白名单与封面 / 评论字段 / 统计「未取到」/ 文案清洗 / 页面话题承接 / 逐字稿三态纯函数 / 计数解析·短标题·评论清洗 / 图片内嵌 MIME·base64·data URI·渲染矩阵 / 水印判定与覆盖范围）
node dev/test-douyin-page.mjs # 151（抖音页面注入层：登录墙 / 风控 / 页面自证身份 / 评论上下文 / world:'MAIN' / 无 SSR 时可见 DOM 富提取 / 封面白名单（含 og:image）/ 作者排除 self / 统计 DOM 解析 / 回复 isReply / 评论默认 30）
node dev/test-douyin-collection.mjs # 242（收藏夹/合集批量：链接归一 / 进度续跑 / 全局去重 / 熔断 / 合集组装 / 页面枚举 / 工具层集成）
node dev/test-douyin-transcript.mjs # 404（逐字稿 + save_note + embedImages：未配置零请求 / 401·429·5xx·网络 / 202→轮询 done / 超时 / play_addr 白名单与身份 / 笔记成功+失败分支 / transcript:false 强制关 / auto 三态 / 后端地址一致性 / douyin_info 三态 / 取消 / 文件名清洗与 5MB 体积 / 图片内嵌与 4MB 预算 / 水印段数记 0 与首行覆盖段 / 可见性激活 / engine 三态 + 后端优先）
node dev/test-douyin-ocr.mjs # 176（画面 OCR：契约（三态 description + 合集默认关）/ 未配置零请求 / 401·429·5xx·404 归因与请求形状 / 202→轮询 done / 固定 180s 超时 / 截图白名单与丢弃计数 / 笔记两节与 20 张上限 / douyin_note auto 两态·显式 false·显式 true 未配置·图文不适用 / token 合规）
node dev/test-notes.mjs     # 133（笔记库：纯函数（含目录分组）/ 存储层（内存适配器）/ 宿主自动入库与 note_list·note_get·note_delete / 笔记目录 / 标签归一与必填约定）
node dev/test-bilibili.mjs  # 547（B 站：链接/BV/短链 / state 归一与身份 / 播放源白名单与优先级 / 评论清洗 / 笔记渲染 / 注入层 / 工具与后端 media_url+referer / 合集纯函数 + 列表枚举 + bili_collection 宿主集成 / skill 与文档）
node dev/test-recorder.mjs  # 203（标签页录音：消息协议 / MediaRecorder 分片与停止 / 错误码 / 宿主接线 / 页面内 captureStream 路径 / 选 <video>·在播确认（含 ended 续播）·seek 后等缓冲·recordStop 复原选中元素）
node dev/test-debug-log.mjs # 49（调试日志：脱敏（token / authorization / cookie / URL query）/ 环形缓冲与上限 / debug_* 工具与 Markdown 导出）
node dev/test-errors.mjs    # 162（失败语义：6 类真实样本 / code 优先 / 幂等与截断 / 表与 README 同源 / 页范围·空批两码 / self_diag·debug_export 计数接线）
node dev/test-backend-jobs.mjs # 72（后台任务：background 立即返回 / request_id 幂等 / 同批去重 / 健康检查（含超时）/ 列表分页 / get 默认·上限·截断 / 453 段完整保存 / OCR / B站·YouTube / retry / 旧后端 404 / UI 接线）
```

真浏览器端到端见第 6 节（需要额外起 Edge 实例）。

---

## 2. 架构地图

```
sidepanel.html/.css/.js   侧栏 UI + agent 运行时（全部跑在扩展页里，不用 Service Worker）
  ├─ lib/host-chrome.js   浏览器工具 + 站点规则 + 动作分级（makeHost / authorize / classify）
  ├─ lib/video.js         YouTube：URL 识别 / timedtext 解析 / 语言选择 / 媒体挑选与白名单 / 三态 / 错误文案 / 笔记渲染（纯函数，可单测）
  ├─ lib/douyin.js        抖音作品/评论/合集：输入解析 / 宽容归一 / 笔记与合集组装（纯函数，可单测）
  ├─ lib/bilibili.js      B 站单作品：链接/BV 解析 / state 归一 / 身份判定 / 播放源白名单 / 评论清洗 / 笔记组装（纯函数，可单测）
  ├─ lib/errors.js        失败语义：6 类 kind + 中文下一步（README 排障表与它同源，dev/test-errors.mjs 锁）
  ├─ lib/debug-log.js     本机调试日志：脱敏 / 环形缓冲（1000 内存 · 300 持久化）/ 时间线 / Markdown 导出
  ├─ lib/recorder.js      标签页录音协议：mime / 时长夹取 / 停止与错误码（纯函数）
  ├─ lib/notes.js         笔记库纯函数：元信息归一 / 搜索 / 排序 / 分组 / id 清洗
  ├─ lib/notes-store.js   笔记库存储层：IndexedDB（dsh-notes / notes）
  ├─ lib/cdp.js           DevTools 桥（chrome.debugger，命令白名单 + 空闲 60s 自动 detach）
  ├─ lib/page-fns.js      注入页面执行的函数（snapshotPage / elementMeta / clickElement /
  │                       doubleClickElement / typeIntoElement / dragElement / mouseGestureElement /
  │                       pressKeyOnElement / selectTextInElement / scrollPage /
  │                       youtubePlayer / youtubeCaptionText / youtubeMedia / douyinInfo / douyinComments / douyinListIds /
  │                       douyinDetailPlayAddr / biliInfo / biliComments / biliListIds /
  │                       recordStart / recordPoll / recordStop（页面内 captureStream 录音））
  │                       —— 必须自包含，见第 4 节铁律
  ├─ lib/agent.js         agent 循环（宿主无关，工具/审批/事件全注入）
  ├─ lib/deepseek.js      DeepSeek 客户端（Anthropic 端点流式 + REST 搜索/抓取）
  ├─ lib/skills.js        Skill 解析 / 合并 / 索引提示词
  ├─ lib/compact.js       上下文压缩（切点规划 + 摘要请求构造）
  ├─ lib/session-tools.js 会话导出 / 搜索 / 用量统计（纯函数，可单测）
  ├─ lib/markdown.js      安全 Markdown（先转义再解析）
  ├─ offscreen.html/.js   旧 tabCapture 录音路径的 offscreen 文档（保留、当前不创建）
  └─ background.js        只剩「点图标开侧栏」，13 行
```

**关键位置**（改代码时按这个找）：

| 想改什么 | 去哪 |
|---|---|
| 加/改浏览器工具 | `lib/host-chrome.js` → `makeHost()` 里的 `tools` 数组 |
| 改风险判定 / 审批 | `lib/host-chrome.js` → `classify()`（L15）与 `authorize()`（L821） |
| 页面侧能力（快照/点击/双击/拖拽/手势/键盘/选区） | `lib/page-fns.js`（注意铁律） |
| 系统提示词 | `sidepanel.js` → `SYSTEM_AGENT`（L15） |
| agent 循环 / 工具装配 | `sidepanel.js` → `buildTools()` L112、`runAgent()` L517 |
| 上下文压缩 | `sidepanel.js` → `maybeCompact()` L490 + `lib/compact.js` |
| 审批卡片 UI | `sidepanel.js` → `askApproval()` L377 |
| 跨域 frame 路由 | `lib/host-chrome.js` → `frameMap` / `frameOfElement()` / `rememberFrames()`（见 4.6） |
| 会话导出 / 搜索 / 用量 | `lib/session-tools.js`（纯逻辑）+ `sidepanel.js` 的「会话列表」段 |

**`dev/` 里哪些是活的**（第一次进来别乱挑脚本）：

| 脚本 | 状态 |
|---|---|
| `build.mjs` `serve.mjs` `e2e-edge.mjs` `e2e-frames.mjs` `e2e-windows.mjs` `e2e-video.mjs` `e2e-jobs.mjs` `test-*.mjs` `fixtures/` | 活的，见第 6 节 |
| `make-icons.py` | 生成 `icons/`：默认 `--variant flatpin2`（双色：蓝底 + 白色四叶风车 + 白木棍把手），另有 `flatbubble` / `flatpin` / `pinwheel` / `bubble` 变体，`--preview` 出 16/32/48/128 对比图 |
| `start-edge.ps1` | 起独立 Edge 给 E2E 用（只开调试端口，扩展由脚本装载） |
| `ext-id.mjs` | 取扩展 id + 确认扩展页真能用（SW 休眠 / 被浏览器阻止都靠它兜底） |
| `preview.html` + `preview-host.js` | 把侧栏当普通网页跑（stub 掉 `chrome.*`，页面读写是假的），不装扩展就能调 UI |
| `e2e.mjs` | **已废**：Chrome 时代的旧 E2E，新版 Chrome 上跑不起来（见 6.3）；但它会断言「控制台无异常」，这点值得移植 |
| `probe*.mjs` `attach.mjs` `diag-edge.mjs` | 一次性排查脚本（CDP 端口探测 / 附身 / 扩展是否被阻止），别再往里加东西 |

---

## 3. 已实现且已验证的能力

### 3.0 三平台能力总表

| 平台 | 单条 | 合集 / 批量 | 关键口径 |
|---|---|---|---|
| **抖音** | `douyin_info` / `douyin_note`（另有 `douyin_transcript` / `douyin_ocr`） | `douyin_collection`（收藏夹 / 合集 / 作品列表） | 默认不限量、`awemeId` 全局去重、断点续跑；合集 OCR 默认关 |
| **B 站** | `bili_info` / `bili_note`（另有 `bili_transcript` / `bili_ocr`） | `bili_collection`（合集 / 系列）、`bili_batch`（多 P） | 分 P 单页只处理 URL 指定的那一 P；番剧 / 课程不支持 |
| **YouTube** | `video_transcript` / `video_note` | `youtube_collection`（播放列表） | 字幕优先；无字幕走后端 ASR；播放列表批量 |

- **默认交付 = 学习笔记**（三平台同口径）：`*_note` 取原料 → 助手按 7 段骨架（一句话结论 / 概念卡 / 操作步骤 / 原理与公式 / 易错点 / 自测题 / 时间锚点）重构 → `save_note` 落盘（`tags` 必填 + `folder` 分组）；只有用户说「原样 / 不要重构 / 只要素材」才直接交付原始 md。
- **auto 规则**：`transcript` / `ocr` **未传 = 配了后端就开**（没配就零请求 + 正文提醒）；`false` 强制关、`true` 强制开；**合集批量的 OCR 默认关**（只有显式 `ocr:true` 才逐条请求，成本 × 条数）。
- **不拿外部内容冒充**：视频内文字（逐字稿 + 画面文字）都取不到时只交素材笔记并在首行写 `⚠️ 视频内文字未取到`；详见 4.8。

- **Agent 模式**：15 个浏览器工具（snapshot/click/double_click/hover/mouse/drag/type/press_key/select_text/
  scroll/list_tabs/switch_tab/open_tab/close_tab/navigate）+ 页面取数 6（`page_request` / `page_probe` / `page_wait` /
  `page_dom` / `self_diag` / `source_read`）+ `tab_record`（录页面声音）+ `video_transcript` / `video_note` / `youtube_collection`
  + `douyin_info` / `douyin_note` / `douyin_batch` / `douyin_collection` / `douyin_transcript` / `douyin_ocr` / `save_note` / `backend_jobs`
  + `bili_info` / `bili_note` / `bili_collection` / `bili_transcript` / `bili_ocr` / `bili_batch`
  + 笔记库 `note_list` / `note_get` / `note_delete`
  + `web_search` / `read_url` / `load_skill`（基础 45 个；开发者模式再 +10 = 55）
- **抖音转笔记**（本次新增）：`douyin_info` 只读报告（文案 / 话题 / 数据 / 图文图片链接 / 公开评论），
  `douyin_note` 落成 Obsidian 风格 `.md`；一次一个作品、不传 cookie、评论只从页面 DOM 收集。
  **身份规则**：DOM 兜底必须由页面自证身份（canonical > og:url > pathname > 页面数据 id）；取不到即 `unverified`，不交付；
  标签页复用只认 `pathname === /video/<id>`（`user/...?modal_id=` 弹层页永不复用）。
  失败语义只在 `lib/douyin.js#errorText` 维护一份：新增 `unverified`（页面给不出可核对身份）；`mismatch`（身份不一致）复用；
  `structure` / `login` / `risk` 不变。评论 0 条的原因单独三分（未登录 / 评论区未加载（含弹层）/ 已到底 / 有限次滚动没读到）。
  两个工具**条件注册**（`lib/douyin.js` 先加载才出现）。**加载顺序是不变量**：`sidepanel.html` 里必须
  依次是 `lib/video.js` → `lib/douyin.js` → `lib/host-chrome.js`；顺序错了两个工具会静默消失
  （`dev/test-host.mjs` 锁的是"不加载即 24 条且无 `save_note`"，AC5 片段锁的是这个顺序）。
- **通用 `save_note`**（本次新增）：把助手重构的 Markdown（如学习笔记）保存成本地文件。挂在**同一个 `if (DOUYIN)` 闸门**内
  （不加载 `lib/douyin.js` → 24 条且没有 `save_note`；只加载 douyin → 31 条；侧栏真实形态 41 条，页内再补 3 个 = 44 条）。文件名只由 `sanitizeSaveFilename` 产出：
  取最后一段 → 删控制字符与 `<>:"|?*` → `..`→`.` → 去首尾空白/点 → 空名拒绝（`../../etc/passwd.md` → `passwd.md`）；
  `content` 按 **UTF-8 字节**限 5 MB（手写 `utf8Bytes`，不依赖 TextEncoder）；`folder` 可指定主题 / 分组 / 分类目录（宿主清洗后 `视频笔记/<主题>/`），`source` 决定默认平台目录；**`tags` 必填**（2–8 个标签 / 关键词 / 分类词），宿主归一后写进笔记库。
  宿主没有 `saveNote` 回调时**返回**「宿主不支持保存」+ 前 200 字预览（不抛错）。
- **图片内嵌 `douyin_note.embedImages`**（本次新增）：默认 **false**（零额外请求）；`true` 时宿主串行取封面（在前）与图集
  （`credentials:'omit'`、单张 8s 预算），只接受 `image/jpeg|png|webp|gif`，转 data URI 内嵌；**总上限 4MB**（按 data URI 长度累计），
  超限写 `（图片过大未内嵌：<url>）` 且不再请求后续图；取回失败保留 URL 并写 `（内嵌失败：<原因>）`；非图片类型丢弃、只记
  `onLog(debug)` 并在摘要里计数。失败/超限**不阻断**笔记。渲染在 `lib/douyin.js#buildNote` 的 `opts.embed`（三张表），缺省输出逐字节不变。
- **抖音图片与完整评论**（本次新增）：作品页新增 `cover` / `images` 两个键，**只写 URL**——不下载、不转存、不做 OCR，
  图片地址走主机名白名单（`douyinpic.com` / `byteimg.com` / `douyin.com` /
  `bytecdn.cn|com|net` 及其子域，按点分段后缀整体匹配，禁 `indexOf` 子串），外域与 `ftp:` / `data:` / `javascript:`
  一律丢弃并计入 `debug.imageDropped` / `debug.coverDropped`。封面优先级 `origin_cover > cover > video.origin_cover >
  video.cover > video.dynamic_cover > video_cover`；DOM 兜底再取 `video[poster]` → `og:image` → 首个 `img[src]`（同样过白名单）。
  笔记 frontmatter 恒写 `cover`（无封面 `""`）与 `image_count`，正文 `## 图片` 小节插在 `## 话题` 之后、`## 数据` 之前
  （图集逐行 `![图片 N](url)` / 仅封面 `![封面](url)` / 都没有 `（页面未提供图片）`），旧的 `图片 N：<url>` 纯文本行已删。
  评论默认 **30** 条（`comments` 可传 1..50，`0`/负数夹到 1）、轮次 ≤30、单次总时长 ≤12s、每趟 `sleep(350)`；
  每条带 `author / text / likeCount / timeText`，按 `作者+正文` 去重、保持页面 DOM 顺序（不按点赞重排），**不点「展开更多回复」**。
- **抖音脏数据清洗**（本次新增）：
  - **作者排除站点导航**：DOM 兜底优先视频信息区 `a[href*="/user/"]`，显式排除 `href` 含 `/user/self` 与文本
    「我的 / 我的主页 / 我 / 首页 / 登录 / 注册 / 抖音」的链接，`sec_uid` 命中 `^self` 也拒绝；即使
    `[data-e2e="video-author-name"]` 命中，也只在「链接文本≈昵称」时补 `sec_uid`（昵称节点自身/子树除外），
    避免把推荐位里的别的作者当成本人；纯函数层把 `author_id === "self"` 归一成空串，笔记里不再出现作者「我的」。
  - **统计来自页面 DOM**：SSR 缺失时按两级降级解析点赞/评论/收藏/分享——一级限定在视频信息区/动作栏的
    `[data-e2e]`（按词命中 `digg|like` / `comment` / `collect|favorite` / `share`，并排除 `comment-*` / `reply-*` /
    用户名 / 卡片 / 推荐位），二级 `aria-label` / `title` 关键词（**必须**落在作品信息区/动作栏内，区域外与评论项内的节点一律跳过，宁可未取到也不写别人的数）；文本必须**整串**
    匹配 `834` / `1.2万` / `1,234` / `1.9w` / `12.5亿`（数字内部空白不允许，`"12 34"` 不会拼成 `1234`）。**逐项三态**：解析到的项写数值，没解析到的项
    frontmatter 省略、正文写「未取到」；一个都解析不到才 `stats_known:false`，**不写 0 冒充**（平台确实 0 仍写 0）；
    `mode:"debug"` 报告里 `debug.statsFound`（`{digg,comment,collect,share}`）直接回答「为什么未取到」。
  - **封面多一级 `og:image`**：DOM 兜底顺序 `video[poster]` → `meta[property="og:image"]` → 首个 `img[src]`，每级都过主机名白名单。
  - **短标题**：frontmatter `title` 与 `# 标题` 用「去掉话题后的短标题」（≤60 **码点**，超出加 `…`；emoji 按码点截断不产生乱码），完整原文仍在 `## 文案`，
    `tags` 单独保留话题数组；`douyin_note` 的文件名与标题同源（有正文时不含 `#`；整条文案**只有话题**时按规格回落原文，可能保留 `#`）。
    标题与文件名共用同一个 `noteTitle`（含独立 `---` 行清洗），文案含 `---` 时两边仍逐字一致。
  - **评论只留正文**：剥掉「作者名+省略号」前缀与「N小时前·地区 N 分享 回复」尾缀，`author` / `timeText` / `likeCount`
    分别存储；嵌套回复单独成条并标 `isReply`（笔记里追加「· 回复」），「谢谢回复」「😀😀」这类正文不误伤；
    裸 `@提及` 只在回复语境当页面前缀，普通评论里的 `@张三` 属正文、不删。
- **抖音收藏夹 / 合集批量**（本次新增）：`douyin_collection` 把一个列表页（收藏夹 / 合集 / 主页作品列表）
  串行逐条走既有单作品管线，产出**一个**合集 `.md`（frontmatter + 目录表 + 每条 `## 标题` 小节 + `## 未完成`）。
  **默认不限量**：`limit` 省略 / `0` = 不限（枚举滚到底），`>0` 夹 1..500 且只约束本次批次；
  两条间隔 ≥1.5s；单条失败不中断，连续 3 条或风控/登录即停（已完成部分仍落盘）。
  **全局去重**（`douyin:seen`，`{awemeId: {title, fetchedAt, listKey}}`）：按 `awemeId` 跨收藏夹/跨合集/跨次去重，
  条目上限 5000（按 `fetchedAt` 淘汰最旧），每 10 条 + 收尾各 flush 一次；`dedupe:"off"` 关闭去重（进度仍生效）；
  写失败/无 storage 时降级为「去重索引未保存」，本次只在进程内去重。
  新增 `ocr` 参数（boolean，**默认关**，批量不 OCR）：只有 `ocr:true` 时才逐条请求 `/v1/ocr`，每条小节在「评论摘要」之后追加画面文字与截图计数（成本 × 条数）；合集不适用 auto（非 `true` 一律视为关）。
  两种清空语义：`reset:true` 只清当前列表进度（不动 `douyin:seen`）；`forgetSeen:true` 清空 `douyin:seen`（不动进度）。
  进度 key = `DOUYIN.collectionKey(规范化列表 URL)`，只记成功 id，无 storage 时降级为「未保存进度」。
  断点续跑：进度与去重过滤都在全量枚举结果上算，再从尚未完成的条目里取批次（`limit` 0 = 全部）。
  页面侧枚举是 `PAGE.douyinListIds`（async、自包含、只读 DOM + 滚动容器 `scrollTop`）：
  `maxScroll` 0 / 缺省 = 不限（硬上限 200 轮），返回 `{ ok, ids, scanned, atEnd, noNewRounds, reason }`，
  停止顺序 = 达到上限 → 已到底 → 无法滚动 → 连续 5 轮无新增 → 轮次上限。
  新增代码**只调 `captureDouyin`**，不重复实现抓取 / 身份判定（I7）。
  `douyin_collection` 与两个单作品工具一样**条件注册**（`lib/douyin.js` 先加载才出现 → 抖音侧共 31 条工具，含 `douyin_transcript` / `douyin_ocr` 与 `save_note`；再加载 `lib/bilibili.js` = 37 条；再加 `lib/video.js` 与笔记库 = 41 条（侧栏 `makeHost().tools`），页内再补 3 个 = 44 条）。
- **抖音逐字稿**（本次新增）：`douyin_transcript` 把播放直链发给**用户自建**的抖音助手后端做语音转写，
  2s 轮询有界返回带 `[mm:ss]` 的分段文本；`douyin_note` / `douyin_info` 的 `transcript` 是**默认 auto**
  （未传：配了 token 就转写，没配就不请求后端、笔记照常产出并提醒），`false` 强制关、`true` 强制开。
  **取直链的两条路**：服务器裸抓 `www.douyin.com/video/...` 会 403（`ArgusSecurityPlugin`）；老路是扩展在页面主世界
  （`world:'MAIN'`）从 SSR/`<video>` 取直链；2026-12-15 起后端也可用 Playwright **headful + Xvfb** 打开作品页读页面自己的签名详情
  （`page_url` 模式），`record:true` 且健康检查 `browser=true` 时优先走后端，不先占前端标签页。
  **不变量**：未配置零请求；只有一次 POST；轮询 ≤ `ceil(maxWaitSec/2)+1` 次；abort 后不再发请求；
  token 只进 `authorization` 头；失败一律中文可归因，**不得**把失败/0 段说成「没有语音」；逐字稿失败时文案笔记照常落盘。
- **抖音画面 OCR**（本次新增）：`douyin_ocr` / `douyin_note.ocr` 把播放直链发给同一个后端抽帧识别**画面文字**
  （`[mm:ss]` 分段）并给出关键截图地址（`/assets/` 公开只读，只列 URL、不下载、不转存）。`douyin_note.ocr` **默认 auto**（与逐字稿同构：未传 = 配了 token 就抽帧，没配就零请求并在正文写「画面文字：未配置后端，本次未生成」；`false` 强制关、`true` 强制开），
  默认 **40 帧 / 1s 间隔**（夹 1–80 / 0.5–5），轮询固定 **180s**；截图只接受与后端同源的 `/assets/` 路径，
  外域 / `//evil.com/...` / `..` / query·hash 整条丢弃并计入 `droppedScreenshots`；失败（404 未部署 / 401 / 429 / 5xx / 超时）
  一律中文可归因且**文案笔记照常落盘**；笔记最多列 20 张（超出写「另有 N 张未列出」）。测试 `dev/test-douyin-ocr.mjs` 176 项。
- **B 站单作品**（本次新增）：`bili_info` 只读报告（标题 / UP主 / 时长 / 发布 / 统计 / 简介 / 公开评论；**零后端请求、不落盘**），
  `bili_note` 落成 Obsidian 风格 `.md` 并入库（`awemeId` 传 `bvid`，同视频重复保存 = upsert）。
  数据源是页面主世界的 `__INITIAL_STATE__.videoData`（注入 `biliInfo`，`world:'MAIN'`）与 `__playinfo__`；
  评论走公开 DOM（`[class*="reply-item"]`，默认 20、上限 50），失败只给原因、不中断笔记。
  **身份**：只认页面自证（`location.pathname` 的 `/video/BV…/` > `link[rel=canonical]`）；
  `mismatch`（页面 BV ≠ 请求） / `unverified`（页面给不出 BV） / `no-such-page`（`?p=` 越界）一律**不落盘、不交付**。
  **播放源**：`pickPlayAddr` 优先 `dash.audio[0]` / `dash.video[0]`，视频可退 `<video>` 的 `currentSrc||src`；
  地址按主机名点分段后缀白名单（`bilivideo.com` / `bilivideo.cn` / `szbdyd.com` / `hdslb.com` / `akamaized.net` / `bilibili.com`，只认 https），
  `blob:` / `data:` / 外域 → `blocked-domain`，绝不把任意地址发给用户后端。
  **后端**（复用抖音助手同一地址 + token，`sidepanel.js` 不改）：`POST /v1/transcribe` body `{ media_url, referer:'https://www.bilibili.com/', lang:'zh' }`，
  `POST /v1/ocr` body `{ media_url, referer, max_frames, interval_sec }`；202/200 + `jobId` 后 2s 轮询 `/v1/jobs/{id}`（转写上限按参数，
  画面文字固定 180s）；401/403、429、5xx、网络、超时分别映射到 `transcript-*` / `ocr-*`，**token 只进 Authorization 头**。
  **没有字幕接口**（`player/v2` 需 wbi 签名）：无字幕统一走后端 ASR，skill 里如实写明成本与原因。
  工具**独立闸门**：只加载 `lib/bilibili.js` → 30 条；再加载 douyin → 37 条；都不加载 → 24 条（既有断言不变）。
  测试 `dev/test-bilibili.mjs` 547 项。
- **B 站合集 / 系列批量**（本次新增）：`bili_collection` 把一个合集 / 系列页（`space.bilibili.com/<mid>/lists/<sid>`、
  `/channel/seriesdetail`、`/channel/collectiondetail`）串行逐条走既有单作品链路，产出**一个** `B站合集 - N条 - <日期>.md`
  （frontmatter + 3 列目录 + 每条 `## 标题` 小节 + `## 未完成`）。默认不限量（`limit` 0/省略 = 不限，>0 夹 1..500）；
  间隔默认 2500ms、下限 1500ms；`bili:seen` 按 BV 跨系列 / 跨次去重（5000 上限，每 10 条 flush 一次）；
  进度 key = `bili:collection:<8hex>`，`reset:true` 只清当前列表进度、不动 `bili:seen`；
  登录 / 风控 / 412 / 429 立即停，连续 3 条失败停，已完成部分照常落盘并写「未完成 / 未尝试」。
  逐字稿 auto（配了后端才请求）、画面 OCR 恒关。页面枚举是 `PAGE.biliListIds`（async、自包含、只读 DOM + 滚动容器 `scrollTop`，
  走 `world:'MAIN'` 带回退）。UP 主空间整页 / 番剧 / 课程 / 搜索页明确报错，不做尽力而为。
- **YouTube 播放列表批量**（本次新增）：`youtube_collection` 把一个播放列表（`playlist?list=` 或带 `list=` 的 watch 链接）
  串行逐条走既有单视频链路，产出**一个** `YouTube 合集 - N条 - <日期>.md`。默认不限量；字幕优先、无字幕走 ASR（auto，未配置零请求）、
  OCR 恒关；`youtube:seen` 按 videoId 去重；进度 key = `youtube:collection:<8hex>`；熔断（需要登录 / 人机验证 / 403 / 429）与限速口径同 B 站。
  枚举是 `PAGE.youtubePlaylistIds`（隔离世界读 DOM，返回 listId）。**工具挂在 `if (VIDEO)` 闸门** —— 不加载 `lib/video.js` 时
  不注册，`dev/test-host.mjs` 的 `tools.length === 24` 断言不变。
- **工具数分档**（`makeHost().tools` 实测，不含侧栏另加的 3 个）：无可选模块 **24**（`test-host` 断言） / 仅 bilibili **30** /
  douyin **32**（含 `backend_jobs`） / douyin+bilibili **38** / 再 + video **39** / 侧栏真实形态（再 + 笔记库）**42**；
  侧栏页再补 `web_search` / `read_url` / `load_skill` → **45 个基础工具**，开发者模式再 +10（`devtools_*` 5 + `debug_*` 5）= **55**。
  两个合集工具都只读：不点赞 / 投币 / 收藏 / 关注 / 订阅 / 发评论。
- **Chat 模式**：服务端联网搜索（`deepseek_web_search`，**免服务费**）
- **Skill**：渐进式披露（prompt 里只放名字+何时用，正文靠 `load_skill` 取）；粘贴导入 / URL 拉取 / 导出 / 启停；内置 6 个（含 `youtube-to-markdown` / `douyin-to-markdown` / `bilibili-to-markdown`）
- **上下文压缩**：超 24k token 把旧轮次压成摘要注入 system
- **会话**：导出 Markdown（单个/全部）、关键词搜索（标题+正文）、累计 token 与可选费用估算（0.7.0）
- **消息级操作**（0.9.0）：每条消息可复制；用户消息可「编辑重发」（先确认，删掉其后内容并把文本放回输入框）；
  出错时提示条上带「重试」（摘掉失败的那条提问再发一次）；会话标题双击可改名
- **页面手势**（0.9.4）：`browser_double_click` 派发两次 click（detail 1/2）+ 一次 dblclick；
  `browser_drag` 合成 pointer/mouse 序列（pointerdown → N 步 pointermove → pointerup），
  支持 `from`→`to` 或 `from`+`dx/dy`、可带 `modifiers`；`browser_hover` 悬停并回增量快照；
  `browser_mouse` 覆盖右键/中键/长按/轨迹（circle/line）/元素滚轮；`browser_press_key` 发键盘事件；
  `browser_select_text` 用 Selection API 选元素/词/区间。拖拽门禁同时看起点和终点、取更严的一档。
  边界：原生 HTML5 拖放、原生右键菜单、原生中键开标签、原生滚轮滚动、Tab 移焦点都做不到
  （合成事件只对页面自己的监听器生效；见第 4.6 与「已知无解」）
- **安全**：三档权限（严格/标准/自动）+ 站点规则 + 四级动作分级（read/submit/payment/forbidden）+ 审批决策写进工具结果
- **跨标签**：目标标签页是**显式状态**，`switch_tab({focus:false})` 后台接管不抢前台
- **跨窗口**（0.5.0）：`list_tabs` 按窗口分组列出全部窗口并标出聚焦窗口；`switch_tab`/`open_tab`
  支持 `windowId`；目标窗口在后台时读写照常生效，`focus:true` 才会把窗口拉到前台
- **DOM**：open shadow root + 同源 iframe 穿透；元素 id 按身份复用
- **跨域 iframe**（0.4.0）：`allFrames` 逐帧扫描，跨域 / 二级跨域 frame 里的元素带 `[frame#N]`
  出现在快照里，点击/输入/审批按「id → frameId」路由到元素所在 frame；`browser_scroll({frame:N})`
  可以滚 frame 内部；单次最多 12 个 frame、200 行元素；
  `sandbox` 且无 `allow-scripts` 的框架读得到、点了无反应（沙箱语义）

### 3.1 抖音逐字稿后端（douyin-helper）

> 后端已上线（默认 `https://douyin-helper.xiaozhai.dev`）。本仓只做客户端，不托管转写、不存音频。

**设置项**（侧栏 ⚙，与其它 settings 一起存 `chrome.storage.local`，不写 sync）：

| 键 | 默认 | 说明 |
|---|---|---|
| `douyinBackend` | `https://douyin-helper.xiaozhai.dev` | 只允许 https，或 `http://127.0.0.1` / `http://localhost`（本机联调）；保存与调用各校验一次 |
| `douyinToken` | `''` | 只用于 `authorization: Bearer`；输入框 `type="password"`，只回填「已保存（前 6 位）」掩码占位、**永不回填完整值**，留空不覆盖；要停用逐字稿勾「清除已保存的 token」再保存（AC1：留空 = 保留旧值） |

设置项名：UI「抖音助手后端地址」（键 `douyinBackend`，默认 `https://douyin-helper.xiaozhai.dev`）与「抖音助手 token（逐字稿用）」（键 `douyinToken`）。

**默认行为（`transcript` 三态；判定只认严格 `=== true` / `=== false`，其余一律 auto）**：

| 传入 | 判定 | 后端请求 | 笔记 |
|---|---|---|---|
| 未传 / null / 非布尔（含字符串 `"false"`） | **auto** | 配了非空 token → 1 POST + 有界轮询；**没配 → 0 请求**（不取播放直链） | 配了：成功写 `[mm:ss]` 行；没配：正文一行 `逐字稿：未配置抖音助手后端（设置里填地址与 token 后可自动生成）`，frontmatter `transcript: false` + `transcript_language: ""` |
| `false` | 强制关 | 0 | 无 `## 逐字稿`，frontmatter **不出现** `transcript:` / `transcript_language:` 键 |
| `true` | 强制开 | 配了才有请求；没配仍是 0 请求，写「逐字稿未取到：…」 | 同 auto |

「未配置」只认 token 为空；token 非空但 base 非法 → 走「后端地址不合法」失败分支，不写成「未配置」。
提醒文案只有一份字面量（`lib/douyin.js#TRANSCRIPT_UNCONFIGURED_NOTE`），正文 / `douyin_note` 摘要 / `douyin_info` 输出都取自它。

**成本**：约 **30 秒 / 4 分钟视频**；`maxWaitSec` 默认 180、夹到 [30, 600]，只有一次 POST（不重试）。

**token 存放**：客户端只存本机 `chrome.storage.local.settings.douyinToken`；服务端那一份在 mf01 服务器 `~/douyin-helper/.env` 的
`DOUYIN_HELPER_TOKEN`（客户端永不读取，除 `Authorization: Bearer` 外不向任何地方下发凭据）。**文档只写键名，不写 token 值**。

**接口**（客户端只用这两个；不做 SSE）：

| 调用 | 请求 | 响应 |
|---|---|---|
| 提交 | `POST {base}/v1/transcribe`，`authorization: Bearer <token>`、`content-type: application/json`，body `{"play_addr":"<CDN 直链>","lang":"zh"}`，`credentials:'omit'` | `202 {"jobId":"…"}` |
| 轮询 | `GET {base}/v1/jobs/{jobId}`，同 Authorization | `{status:"queued"\|"running"\|"done"\|"failed", progress?, segments:[{start,end,text}], language, error?}` |
| 健康检查（排障用，运行期不自动调） | `GET {base}/healthz` | 200 |

轮询间隔 **2s**；`maxWaitSec` 默认 **180**、夹到 **[30, 600]**；单次请求另有 **20s** 超时；
轮询次数上限 `ceil(maxWaitSec/2)+1`；只有一次 POST（不重试，避免重复产生 job）。

**错误码 → 文案**（文案只在 `lib/douyin.js#errorText` 维护一份，host 不另写中文）：

| 情形 | 文案关键词 |
|---|---|
| 未配置 token | 未配置抖音助手后端（且零请求） |
| base 非法 | 后端地址不合法 |
| 401 / 403 | 401 + token |
| 429 | 429 + 限流（不自动退避） |
| 5xx | 5xx + 后端 |
| 网络失败 / DNS | 连不上 |
| 超时 | 转写超时（任务可能仍在后端运行） |
| job `failed` | 转写失败 + 后端 `error`（截断 200） |
| done 但 0 段 | 0 段 + 不代表没有语音 |
| 用户停止（abort） | 已取消 |
| 取不到播放地址 | 没拿到播放地址 + debug 摘要（容器/键/主机，不含完整 URL 与 token）+ 详情接口兜底的 `reason(HTTP 状态码)` |

取播放地址只认**三种有身份保证的来源**：SSR 里 `aweme_id` 精确等于请求 id 的节点、当前页 `<video>` 的
`currentSrc/src`（DOM 兜底）、或**页面内同源调 `/aweme/v1/web/aweme/detail/`** 回带的
`aweme_detail.video.play_addr`（`PAGE.douyinDetailPlayAddr`，仅在前两者不可用时试**一次**，且
`aweme_detail.aweme_id` 必须等于请求 id）。同页里别的作品（推荐/预加载）的直链一律不用；对不上就报「没拿到播放地址」，
**绝不把另一个作品当成本次结果**（宿主还会再校验一次回带的 `awemeId`）。
第三种存在的原因：2026-12-12 起作品页 SSR 已无 `play_addr`，`<video>.currentSrc` 是 MSE 的 `blob:`（被白名单拒）。

**录音兜底（`douyin_transcript({ record:true })`，默认关）**：直链与详情接口都取不到时，录这个作品页
`<video>.captureStream()` 的声音 → `POST /v1/upload`（webm）→ 同一条 `/v1/jobs/{id}` 轮询；**必须从视频开头录**
（`fromStart:true`：先把播放进度归零，录完停在结尾；不 seek 只会录到用户已经播到的那半截）、**实时成本 ≈ 视频时长**、
要求页面能播（自动开始播放并临时解除元素静音，结束后复原 muted / 倍速 / 暂停）；不传 `maxSeconds` 时按视频时长、上限 **18000s（5 小时）**，
显式 `maxSeconds`（1–18000）也可一次录完整段长音频（5 小时 opus ≈ 54MB，仍在上传 60MiB 内；分段总耗时不变）。
`record` 未传 / `false` 一律不录音；`douyin_batch` / `douyin_collection` 的条目没有该字段 → **批量不录音**。
工具参数变化（无障碍/脚本调用面）：`douyin_transcript` 的 `input_schema` 新增可选 `record`（boolean）、`maxSeconds`（integer，1–18000，仅 record:true 生效）、
`urls` / `concurrency`（多条批量；直链/转写并发、录音兜底串行占前台）与 `segments`（长视频分段；录音串行，分段不提速），既有 `url` / `maxWaitSec` 语义不变。

**长音频与「缺尾」口径（2026-12-14）**：录音转写的轮询预算不再固定 600s，改按音频长度伸缩（`DOUYIN.recordPollBudget`：`max(180, 60+秒)`，上限 18000），
避免长音频在转写侧被「等断」。同时**缺尾可判**：覆盖范围 vs 全长差 > 10s（`DOUYIN.RECORD_COMPLETE_TOLERANCE_SECONDS`）时，
`douyin_transcript` 输出多一行 `完整性：缺尾 02:20（覆盖 00:00–01:32 / 全长 03:52）· 建议重转写`，`douyin_note` 的完成度行从「完整」改为「不完整」。
实测依据：第 59 集录满 232s 只回 14 段（到 01:32）、武大那条录满 275s 只回 21 段（到 02:18）——旧口径把这种半截稿当整段成功。
夹取/判定全部在 `lib/douyin.js`（`clampRecordSeconds` / `recordPollBudget` / `coverageIncomplete` / `incompletenessText`），宿主只透传。

**多条批量 + 录音可见性（2026-12-15 修复）**：`douyin_transcript` 的 `urls`（1–50 条）+ `concurrency`（1–100，默认 4）+ `segments`（2–20）。
直链/转写可并发；**录音兜底串行占前台**（`withForegroundRecord`），因为同一 Chrome 窗口同一时刻只有一个活动标签页，
多标签同时录音会互相把对方挤到后台，结果 0 字节/半截。此前「并行」实现按创建顺序只激活一次、
复用页直接跳过 `ensureVideoPlayable`，且 `recordPoll` 不报告 `document.hidden`，导致问题被误归因为「页面没声音」。
录音期间对该标签页 `chrome.tabs.update({muted:true})`，结束后恢复原状态（本来静音的页不动）。

**后台标签页与可见性（2026-12-15 修订）**：`chrome.tabs.create({active:false})` 出的抖音页 `document.hidden=true`，
播放器不初始化，甚至可能还没有 `<video>`（`hasVideo:false`）；复用的旧页也可能 `duration>0` 但正在后台。
`recordProbe` 增加 `visible`；`ensureVideoPlayable` 在 `visible:false / hasVideo:false / duration:0` 时都先 `active:true` 等就绪（新建页与复用页都走）。
`recordStart` 开录前与 seek 后再检查可见性，隐藏直接失败 `page-hidden`；`recordPoll` 也带 `visible`，宿主发现页面中途隐藏立即中止，不再上传半截音频。
不要在页面里给 `<video>.muted` 加 `configurable:false` 写锁（旧会话里的临时招）：它会让 `recordStart` 无法解除静音、`recordStop` 无法复原，回执也会失真；需要安静就用 `muteTab`。
**结论**：此前 `dev/probe-attach-record.mjs` 的 3 秒并行探针不足以证明长录音可并行；单窗口多标签并行不可作为提速手段。
**后端 Playwright 页面取音（2026-12-15 上线）**：`record:true` 时 `engine:auto`（默认）先查后端 `/healthz` 的 `browser`；
为 true 时用 `{page_url,lang}` POST `/v1/transcribe`，后端真实浏览器打开作品页、读页面自己的签名详情、取音频-only 直链转写
（**不先开本机标签页、不注入、不实时录**）；后端不可用/失败才回退本机直链/录音。`engine:local` 跳过后端；`engine:backend` 只走后端、不回退。
后端页面取音没有时长回报：未传 `maxWaitSec` 时默认轮询 600s（普通直链仍 180s；显式传按 30–600 夹取），避免长视频 ASR 被 180s 误杀；
长录音的轮询预算仍按录音长度放宽到最多 18000s。后端子仓（`.refs/douyin-helper` → qcloud）已部署 Playwright Chromium + Xvfb
（**必须 headful**，headless 被抖音识别回空）；mf01 生产实测 6 条全部 `done`，3 分钟作品约 34–40 秒（5 条批量总墙钟 146.5 秒）。
老后端没有 `browser` 字段时 auto 仍走本机直链/录音，行为不变。

**长视频分段（2026-12-15 修订）**：`douyin_transcript({ url, record:true, segments:N })` 把一个长作品切成 N 段（2–20），
逐段开页、`recordStart(rate,false,seekSec)` seek 到起点（**显式 0 也走 seek**）、录音 → 上传转写，最后按起点排序拼回整段。
**录音逐个串行**（每个段任务在 `withForegroundRecord` 内开页/激活/录音/关页）；分段只用于绕开单段预算，**不是提速方案**。
段边界按名义终点裁剪多录的 2 秒，并丢弃高度重叠的同文本段；seek 未就绪直接失败 `record-seek-failed`，不再把错位内容按目标起点拼时间轴。
每段按 **50MB 上传预算**（`DOUYIN.RECORD_SEGMENT_UPLOAD_MAX_SECONDS` ≈ 4.85 小时）切；任一整段失败逐段报原因，全失败直接抛错。
`record` 未传 / `false` 一律不录音；`douyin_batch` / `douyin_collection` 的条目没有该字段 → **批量不录音**。

**录音回执已可自证（2026-12-13）**：`recordStart` 按「`videoWidth > 0 && readyState >= 2` → `duration > 0` → 第一个 `<video>`」三级选元素
（回执 `videoIndex` / `videoCount`，抖音作品页常有空占位 `<video>` 排在真播放器前面）；开录前**必须确认真的在播**
（`playingConfirmed`，`currentTime` 前进 > 0.5 秒；`play()` 被拒 = `autoplay-blocked`，进度不动 = `not-playing`，两者都**不建录音器、不改页面**）；
**入口即已播完（`ended`）时也会重新 `play()` 从头续播再确认**（否则对暂停元素 `captureStream` 只会拿到 0 帧，还把「没在播」误归因成「没声音」）。
`fromStart` seek 后等 `seeking` 为假且 `buffered` 覆盖开头 ≥1 秒；**显式 `seekSec≥0`（含 0）** 走同一套 seek。
页面级 `recordStart` 在 seek 失败时仍如实回执 `notBuffered:true / seeked:false`（该函数按契约不改页面状态），由宿主决定：
分段/续录（显式 seek）或明确 `fromStart` 时直接失败 `record-seek-failed`，不再降级录错位置。
**0 字节/不可信归因**：`record-unconfirmed`（开录前没确认在播）/ `record-not-buffered`（开头没缓冲好）/ `record-page-gone`（录音中页面被关掉或跳走）/
`page-hidden`（标签页在后台；开录前、中途都会拦）/ `empty`（已确认在播且已缓冲仍 0 字节），各带可执行「下一步」。
录制中途 `recordPoll` 报 `visible:false` → 宿主丢弃已录字节并抛 `page-hidden`，不让半截音频冒充成功。
「确认在播」有 **5 秒总预算**：`play()` 本身也被包住（媒体卡流时 `play()` 可长期 pending），等不到就按 `not-playing` 归因并复原暂停位，不会让工具调用永久挂起。
`recordStart` 在改了 muted/playbackRate 后的失败路径统一走 `fail()` 恢复（`no-capture` / `no-audio-track` / `no-recorder` / `recorder-failed`），
`recordStop` 无 state 时只报 `missing`，不再把第一个 `<video>` 的倍速改回 1；每轮挂的 `ended` 监听会在 stop 时移除。
`recordPoll` 改读 `__DSH_REC.video`（`recordStart` 选中的元素）并回传 `visible`，不再让占位 `<video>` 干扰「到片尾即停」。
逐字稿侧：**单段 + ≤20 字 + 命中窄样式**（`字幕by…` / `字幕：by …` / `@某人 制作|出品|剪辑`）=「疑似画面水印」，
按「段数：0（疑似仅识别到画面水印，判为无有效语音）」呈现（宁漏判、不误杀）；分段合并后若**每一段都命中**同一窄水印样式，也按纯水印判定。
首行追加 `覆盖 00:00–02:39 / 全长 02:49`（只有录音回执带时长时才写「全长」），**缺尾 > 10 秒才标缺口**（不是 90% 比例阈值），
不足要在笔记里标缺口、不得写「完整」；文件名统一 `<短标题> - <awemeId>.md`。
命中水印时**笔记本身**也同口径：frontmatter `transcript: false` + `transcript_segments: 0`，正文只写「疑似仅识别到画面水印」且不写 `[mm:ss]` 分段行
（否则完成度会数进 1 段，把水印笔记判成「完整」并在后续 `plan/reuse` 里被复用）。

默认 **auto**（未传 `transcript`：配了 token 就转写，没配则 0 请求 + 正文提醒）；`false` 强制关、`true` 强制开。
失败语义覆盖 401 / 429 / 5xx / 超时 / 没拿到播放地址 / 0 段，文案笔记一律照常产出。brief 证据：真实样本 34 段 / `elapsed≈30009ms`；
本仓测试全部用桩（不联网），**真机带 token 的端到端没有验证**。

**并发与长视频实测（来自 2026-12-15 的三先生处理日志，外部会话记录；其中「重复提交 / 健康检查负缓存 / jobId 不落盘」已在 0.9.7 修复，见 §3.7）**

- **并发**：并发 5 + 长视频的 9 条只有 2 条成功；同一批失败的 7 条降到并发 3 + `maxWaitSec 600` 后 7/7 成功。
  更早的短视频批次并发 4 的 7 条、并发 5 的 8 条都成功（约 2 分钟）——所以 3 只是「含长视频时的稳定档位」，
  根因是长视频占住后端队列，不是平台硬限制。
- **长视频单独串行**：日志里 >15 分钟改为单条；25:04 / 218 段约 203s、24:41 / 211 段约 360s、52:51 / 453 段约 425s。
  单条 52 分钟时后端其实跑完了（返回头是 `覆盖 00:00–52:51 / 453 段`），但工具输出体量超出模型上下文，
  只看到 00:00–29:32；批量 7/7 成功时输出在 3/7 处被截断，已成功的 80/81/82/84/85 后来又被重新转写。
  **任务成功 ≠ 结果能完整交付**，需要按 jobId 分页取回或直接落盘，不能只靠一次工具输出。
- **超时不可信**：`maxWaitSec` 到点只是客户端不再等，后端任务可能仍在跑；现在 `jobId` 不落盘，
  重试会重新 POST 生成重复 job（80/81/82/84/85 就是这样被重复转写的），而文案写的是「不会重复提交」。
- **后端被长任务拖到不可达**：跑完 52 分钟任务后 `/healthz` 6 秒超时、`/v1/transcribe` 报 Failed to fetch。
  此时扩展把「健康检查超时/连不上」也当成「没有 `browser=true`」，报「后端不支持页面取音（后端未升级）」——
  文案误导；且检查结果被缓存 5 分钟（`browserCapCache`，含失败结果），这段时间重试都直接拒绝。
  需要区分「不可达 / 超时 / 能力缺失」三种状态，且能力检查失败不要负缓存这么久。
- **本机录音兜底不可靠**：日志里多次出现「已确认在播、开头也缓冲好，录音器仍 0 字节」；
  不要把它当作后端不可用时的可靠后备。当时本机直链能拿到（detail-api），只是后端转写接口连不上。
- **恢复靠人工**：后端不可达后需要用户手动重启；没有重启策略/持久队列时，排队中的任务会丢。

### 3.2 笔记库（IndexedDB）

每次保存笔记（`save_note` / `video_note` / `douyin_note` / `douyin_batch` / `douyin_collection` / `bili_note` / `bili_batch` / `bili_collection` / `youtube_collection`）成功后，同一份 Markdown 与元信息
会自动写入侧栏同源的 **IndexedDB：数据库 `dsh-notes`、对象仓库 `notes`（keyPath `id`）**。本机保存，**不上传、不联网**，
库里不存 token / cookie。同一 id（抖音作品优先用 awemeId，否则文件名）再保存 = 覆盖写，不堆重复条目。

- 打开方式：侧栏顶栏 **📚**；可按标题 / 作者 / 标签 / 链接 / 目录搜索；列表按 `folder` **分组**（组头可折叠，组头复选框全选本组），行内复选框**多选**，工具栏「全选当前结果 / 清空 / 下载选中」可**批量下载**（逐条按各自 `folder` 写回目录，正文未入库 / 为空跳过并计数；目录回退时汇总提示一次，不逐条刷屏）；点条目预览正文，四个操作：复制 / 重新下载 / 删除 / 关闭；重新下载写回条目记录的目录。
- **笔记存放目录**（2026-12-14 新增）：宿主 `persistNote` 统一算 `meta.folder`——默认 `视频笔记/<平台>/<日期>/`（平台：抖音 / B站 / YouTube / 通用，日期按东八区），传 `folder` 主题 / 分组 / 分类则 `视频笔记/<主题>/`（最多 4 级，绝对路径 / `..` / 非法字符 / Windows 保留名均在宿主清洗）。侧栏用 `chrome.downloads.download({ filename: '视频笔记/…/x.md', conflictAction:'uniquify' })` 自动建目录（`manifest.json` 新增 `downloads` 权限）；API 不可用或建目录失败时回退原 `<a download>` 平铺到下载目录根并提示。`save_note` 另有 `source`（youtube / bilibili / douyin / generic）决定默认平台目录。笔记库条目多一个 `folder` 字段（旧条目为空 → 重新下载仍落下载目录根）；旧版本已平铺的文件不自动迁移。
- **标签 / 关键词**（2026-12-15 新增）：所有落盘笔记工具（`save_note` / `video_note` / `douyin_note` / `douyin_batch` / `douyin_collection` / `bili_note` / `bili_batch` / `bili_collection` / `youtube_collection`）都带 `tags`，schema 标为 required（2–8 个，数组或逗号 / 顿号分隔字符串都接受）；宿主 `normalizeNoteTags` 统一去空 / 去 `#` / 去重（大小写不敏感）/ 最多 12 个 / 每个最多 32 字后写入 IndexedDB 的 `tags`，`note_list` 与笔记库列表都会显示，搜索按标题 / 作者 / 标签 / 链接 / 目录匹配。系统提示第 12 条与三份平台 skill 都写明「每次保存必须传 tags」；旧调用不传仍可保存，只是没有标签。
- 单条正文上限 **5 MB**（UTF-8 字节，与 `save_note` 同口径）；超限的笔记只存元信息（`contentOmitted: true`），
  列表里仍可搜到，但复制 / 重新下载会禁用。
- **删除只删索引**：下载目录里的 `.md` 文件仍在，需要**手动删除**。
- **清空浏览器站点数据会丢索引**：文件还在下载目录，但笔记库查不到（无法从索引恢复）。
- 工具（条件注册，`lib/notes.js` + `lib/notes-store.js` 都加载才出现）：`note_list` / `note_get`（每段 ≤8000 字，`offset` 续读）/ `note_delete`；
  不加载这两个库时 `note_*` 三个不注册（侧栏真实形态 41 条，`makeHost().tools` 实测）。
- **输入框 `/` 与 `@`**：`/` 列出内置命令与已启用 Skill；`@` 按标题 / 作者 / 标签 / 链接 / 目录过滤笔记库并插入
  「引用笔记 <id>（<标题>）：」。`dev/test-commands.mjs` 62 项锁定前缀识别 / 过滤 / 插入文案 / 键盘互斥。
- 入库失败**不影响下载**：下载先发生，入库异常只在工具结果行追加「（未入库：<原因>）」。
- 测试：`node dev/test-notes.mjs`（纯函数（含目录分组 `groupNotes`）+ 存储层内存适配器 + 宿主接线 + 笔记目录 + 标签归一 / 必填约定 + 侧栏接线静态守卫，133 项）。

### 3.3 画面 OCR（douyin_ocr / douyin_note.ocr）

> **默认交付 = 学习笔记**：`douyin_note({ comments: 30, tags })`（逐字稿/OCR auto）→ 助手按 7 段骨架重构 → `save_note`（必带 `tags` + 可选 `folder` 分组）；
> 用户说「原样 / 不要重构 / 只要素材」时直接交付原始 md。成本：逐字稿 ≈ 30 秒 / 4 分钟视频，OCR ≈ 10–20 秒 / 4 分钟（40 帧）。

> 与逐字稿**同一个后端与 token**（`https://douyin-helper.xiaozhai.dev`），抽帧识别画面文字并给出关键截图地址。
> 本仓仍只做客户端：不托管 OCR、不下载图片、不转存。

**默认 auto**（`douyin_note.ocr`）：未传 = 配了 token 就请求 / 没配就零请求 + 正文提醒；`false` 强制关（严格 `=== false`）、`true` 强制开（`"true"` 字符串按 auto，不当作开）；单独工具 `douyin_ocr` 另有一份 schema。图文作品（无视频帧）auto 不适用，显式 `true` 才尝试。
工具参数：`url`（省略用当前抖音页）、`maxFrames`（默认 **40**，夹 **1–80**）、`intervalSec`（默认 **1.0**，夹 **0.5–5**）；
`douyin_note.ocrMaxFrames` 同上。**不传 `min_confidence`**（用后端默认阈值）。

| 调用 | 请求 | 响应 |
|---|---|---|
| 提交 | `POST {base}/v1/ocr`，`authorization: Bearer <token>`、`content-type: application/json`，body `{"play_addr":"<CDN 直链>","max_frames":40,"interval_sec":1}`，`credentials:'omit'` | `202`（也容忍 `200`）`{"jobId":"…"}` |
| 轮询 | `GET {base}/v1/jobs/{jobId}`，同 Authorization | `{status:"queued"\|"running"\|"done"\|"failed", language, ocr_segments:[{start,end,text}], screenshots:[{t,url}], error?}` |

- **截图 URL 规则**：后端给 `/assets/<job>/00012.jpg` 这类相对路径，客户端拼成 `normalizeBase(base) + path` 的**绝对地址**；
  只接受与后端同源且位于 `/assets/` 下的路径；外域绝对地址、`//evil.com/assets/x`、含 `..`、带 query/hash（含 `?token=`）**整条丢弃并计数**
  （`droppedScreenshots`）；**不下载图片**（`downloads` 权限只用于 `.md` 笔记建目录，图片仍只写 URL）。
- **成本**：默认 40 帧 / 1s 间隔，4 分钟视频约 **10–20 秒**；轮询固定 **180s**（不提供 `maxWaitSec`），2s 一次。
- **笔记形态**：`## 画面文字`（`[mm:ss] 文本`；失败写 `画面文字未取到：<原因>`）+ `## 截图`（`![t=mm:ss](绝对URL)`，最多 **20 张**，
  超出写「另有 N 张未列出」；没有截图写「（没有截图）」），固定在 `## 逐字稿` 之后；frontmatter 多 `ocr: true|false` 与 `screenshot_count: <整数>`
  （只在本次请求过时出现，不传 `ocr` 输出与旧版逐字节一致）。
- **失败语义**（文案只在 `lib/douyin.js#errorText`）：404/405/501 →「后端未提供画面 OCR（可能未部署）…部署完成前会返回 404；文案笔记不受影响」；
  401/403 → token 不对或已失效；429 → 限流（不自动重试）；5xx → 后端出错（带 `HTTP <code>`）；超时 →「画面文字超时 …（180 秒）」；
  job `failed` → 后端报告任务失败；0 段且 0 截图 →「后端返回 0 段画面文字 …这不代表视频没有内容」；网络失败复用「连不上抖音助手后端」。
  **任何 OCR 失败都照常落盘文案笔记**，`## 画面文字` 写原因、frontmatter 记 `ocr: false`；**不得**说成「没有字幕 / 没有语音」。
- **未决（口径固定，不扩参数）**：
  - 轮询固定 **180s**，**不提供** `maxWaitSec` / `timeout` 参数；
  - 笔记最多列 **20 张**截图，超出只给数量；工具输出同样最多 20 条；
  - `douyin_note.ocr` 默认 **auto**（配了 token 才请求；未配置零请求 + 正文提醒）；
  - 合集默认不 OCR（`ocr` 默认**关**，只有显式 `true` 才逐条请求，成本 × 条数）；
  - 部署前调用返回 **404** → 文案「后端未提供画面 OCR（可能未部署）」，不重试、不改写成其它失败；
  - 不做本地 OCR / 不做本地抽帧（抽帧在后端）。
- **测试**：`node dev/test-douyin-ocr.mjs`（176 项，全桩、不联网）。

### 3.4 上传兜底（YouTube：直链取流失败 → 扩展取音频 → `POST /v1/upload`）

后端拉 `*.googlevideo.com` 音频直链会报 `Network is unreachable` / 403（直链绑 IP + 有时效），浏览器侧却能播；
于是把「取流」搬到扩展侧，后端只负责转写。

- **触发**：`video_transcript` / `video_note` 的 ASR 直链路径失败，且**判定函数** `VIDEO.uploadFallbackEligible(status, reason)` 为真：
  400 / 403 / 404 / 410 / 422，或 5xx 且 detail 带 `Network is unreachable` / `ENETUNREACH` / `getaddrinfo` / `ECONNRESET` / `download failed`。
  **401 / 429 / 超时 / no-audio / blocked-domain 不兜底**（上传也会同样失败，或根本没有 URL）；reason 里已含「上传兜底」时也不兜底（防递归）。
- **形状**：扩展 `fetch`（`credentials:'omit'` + `Range: bytes=<o>-<o+8MiB-1>`，顺序拼接，**上限 60MiB**；
  Range 失败/非 206 → **退化整段 GET 一次**；206 用 `arrayBuffer()`，`416` 视为取完）
  → `POST {base}/v1/upload`（`FormData`：`file`=`audio.m4a`、`lang`=`zh`，**不手写 content-type**，Bearer 只在头）
  → 只接受 **202** `{jobId|job_id}` → **复用** `ytPollTranscribeJob`（`/v1/jobs/{id}`，2s 一次，`clampWaitSec` 默认 180s）。
- **成功**：返回形状与直链 ASR 完全一致（`{jobId, language, segments, elapsedMs, polls}`），所以 `buildNote` 自动产出
  `## 逐字稿` + `caption_type: "asr"` + `transcript_source: "youtube-asr"`，**不新增 frontmatter 键**。
- **失败**：保留原错误并追加「；上传兜底也失败：<上传错误>」（`VIDEO.withUploadFailure`，幂等）；
  401/413/404·405·501/429/5xx/网络/超限 各有独立文案（单源在 `lib/video.js#errorText`），笔记照常产出，原因写进正文。
- **为什么不在页面注入层取字节**：宿主（侧栏扩展页）有 `host_permissions:<all_urls>`，跨域 `fetch` 不受 CORS 限制，**零权限变更**；
  注入层约定「完全自包含 + 不能 throw + 只搬运小对象」（§4.1/§4.2），把 60MB `ArrayBuffer` 经 `executeScript` 搬回来要过结构化克隆，
  内存翻倍且失败语义难写（同样理由见 §4.7：字幕才必须走页面注入，取字节不是）。
- **合集不启用**：`youtube_collection` 内部固定 `{ uploadFallback: false }` —— 批量场景一次 60MB/条不可接受，也不该静默批量外发音频。
- **隐私**：音频只在内存（不写盘、不缓存、不记日志）；token 只进 `Authorization`；只发用户当次请求的那一条视频。
- **测试**：`dev/test-video.mjs` 组 `[24]`–`[28]`（纯函数边界 / 取字节 Range 与上限 / multipart 形状 / 成功落盘 / 失败映射·退化·合集关闭·token 不泄露；`[21]` 另扩 AC8 文档断言）。

### 3.5 本次会话关键决策（一行一条）

- **页面优先取数**：`youtubePlayer` / `youtubeMedia` 先读页面里的 `ytInitialPlayerResponse`（身份一致才用），未命中才走 innertube —— 页面上已经有数据时不再重复请求。
- **字幕分支认 `playability`**：`youtubePlayer` 恒 `ok:true`，结论看 `playability`（`ok:false` 只作旧响应兼容）；偶发「OK 但 0 轨」隔 800ms 用 ANDROID 再确认一次。
- **客户端矩阵固定** `VISIONOS(1.02) → TVHTML5/tv_samsung(5.20260707) → ANDROID(20.10.38) → IOS(20.10.38)`，后两个**故意钉旧版**（新版返回 0 条 formats），且**必须带 `visitorData`**（否则除 ANDROID 外全 `LOGIN_REQUIRED`）。
- **上传候选按体积（bitrate）升序**、单条候选页面内 1MiB 分块优先 → 页面通道失败回落扩展 `fetch` → 再换下一条；单块 45s 超时**同 offset 重试 1 次**（403/404 不重试）。
- **等待预算起点 = 上传成功**（`poll 预算 …（起点=上传成功）`），不含取字节与上传耗时，避免「取流慢」被误算成「转写超时」。
- **三层兜底不删层**：直链投递（秒级，需后端出网）→ 下载上传（10–30s）→ 页面内 `captureStream` 录音（实时 1×）；录音只在 ①② 都失败且页面有可播 `<video>` 时启用。
- **失败语义单一真源** `lib/errors.js`：6 类 `kind` + 中文下一步；README 排障表与 `ERRCAT.kinds()` 由 `dev/test-errors.mjs` 锁定同源，配额提示不写死数字。
- **调试日志本地化**：`lib/debug-log.js` 写盘前脱敏（token / authorization / cookie / `?sig=` / URL query），只在本机内存（1000 条）与 `chrome.storage.local`（300 条 / ≤200KB），`debug_clear` 可一次清除。
- **后端配额 60/60 且只有 `docker compose up -d` 才重读 `.env`**：转写与上传共用转写桶、OCR 独立桶；`docker restart` 不改 env（见 README「后端运维」）。
- **推送需代理**：本机 DNS 解析 github.com 不通（与扩展功能无关），`git push` 需在配好代理的终端里执行。

### 3.6 抖音多链接批量（douyin_batch）：复用旧笔记 + 完成度口径

> 背景：一次贴 11 条链接，工具产出 7 条「只有素材」（逐字稿/画面文字都没取到）+ 1 个批量文件，模型却说「11 条全部处理完了」。
> 两件事必须同时成立：**完成度诚实**、**不重复劳动**。

- **完成度是汇报口径**：`douyin_batch` 摘要第 2 行固定为
  `完成度：完整 X · 缺逐字稿 Y · 图文 Z · 失败 W（完整 = 逐字稿段数 > 0；图文单独计数）`；`douyin_note` 单条返回在「⚠️ 视频内文字未取到」之后写
  `完成度：完整（逐字稿 N 段）` / `完成度：素材笔记（缺视频内文字）`。两个工具的 `description` 都写明「有缺失时调用方不得说全部完成」。
- **断点复跑不是「全部完成」**（2026-12-12 补）：断点只记「成功过」，上次那条可能是素材笔记。`pending` 为空时输出
  `这批 N 条之前都已收录（跳过的只是「跑过」，不代表内容完整）` + `完成度：完整 X · 缺逐字稿 Y · 图文 Z`（用 `findReusableNote` 逐条只读核对）；
  有缺就给 `reset:true` / `douyin_transcript { url, record:true }` 指路；笔记库不可用时写 `完成度：无法核对（本机笔记库不可用）`，不瞎猜。
- **「已保存 N 个文件」≠「完成」**：skill（`skills/douyin-to-markdown.md#汇报纪律（硬规则）`）与侧栏系统提示（`sidepanel.js#SYSTEM_AGENT` 规则 11）同口径：
  有缺失时首句先给 `X/N 完整 · Y 条只有素材 · Z 条失败`，禁止「全部处理完了 / 都做完了 / 全部完成 / 已完成」。
- **`reuse` 三态**：未传 = auto（本机有**完整**旧笔记就直接用，不取数、不转写）/ `false` = 全部重取 / `true` = 同 auto（显式同意）。
  复用只读本机 `chrome.storage`→IndexedDB 笔记库（`NOTES_STORE`），不上传、不联网；**不完整的旧笔记一律不复用**。
- **`plan:true`**：只做「解析链接 + 查旧笔记 + 判完整」，不取数、不转写、不落盘、**不写进度**（也不因 `reset:true` 删进度），
  回一份清单（`可复用：逐字稿 N 段 · 旧笔记 <时间> · 来源=笔记/合集分节` / `旧笔记不完整（…）→ 需重取` / `无旧笔记 → 需重取`）。
  用法：重跑前先 plan 给用户看，再问「复用还是重取」。
- **判定纯函数**（`lib/douyin.js`，零 IO、可单测）：`transcriptSegments(md)`（只数 `## 逐字稿` 小节的 `[mm:ss]` 行，没有该小节时数全文但跳过 `## 画面文字`）、
  `noteCompleteness(md)`（`ok = 逐字稿段数 > 0`；`type=image` 直接 ok；失败 reason：`no-transcript` / `no-video-text` / `empty`）、
  `sliceBatchSection(md, awemeId)`（按 `来源：…/<id>` 或 `aweme_id: "<id>"` 切出合集里的那一条小节）。
- **产物**：复用条目在合集里带 `> 复用：本机旧笔记（<时间> 保存，本次未重新取数；要重取传 reuse:false）`，
  摘要每条行尾带 `（复用）`、第 2 行末尾 `· 复用旧笔记 N 条`、断点提示前一句复用说明；复用条目计入 `完成度：完整 X`。

### 3.7 后台任务（关电脑续跑，0.9.7，2026-12-16）

> 目标：Chrome 提交 → 关 Chrome/电脑 → 后端继续 → 下次打开侧栏看进度/取回/重试。
> **后端是事实源**：扩展不把 jobId 存进 `chrome.storage.local`；用同一个 token 调 `GET /v1/jobs` 就能列出来。
> 本期不做：扩展自动更新（商店/企业策略，用户明确不做）、七段式学习笔记的服务端生成（用户 16:37 明确只看插件）。

- **后端协议**（`D:/xiaozhai.dev/qcloud/douyin-helper`，单 worker、无 Redis）：
  - `GET /v1/jobs?status&kind&request_id&limit&offset`：按当前 token 隔离，只回摘要；`has_more` 分页。
  - `GET /v1/jobs/{id}?segments_offset&segments_limit`：分页结果（逐字稿 `segments` / OCR `ocr_segments`；截图保持全量）；不传分页参数仍全量。
  - `POST /v1/jobs/{id}/retry`：失败且可恢复的任务复用同一 jobId 重新排队；`queued/running/done` 幂等返回；`not_resumable` / `source_missing` 返回 409。
  - `POST /v1/transcribe|/v1/ocr|/v1/upload`：新增可选 `request_id`（同 token 同键返回已有 job，**不重复入队、不重复扣配额**，响应 `deduplicated:true`）；`/v1/transcribe` 另有可选 `label`。
  - 任务记录新增 `token_id`（Bearer token 指纹）、`request_id`、`label`、`resume`、`attempts`；`public()` 不含 `token_id`/`resume`，`summary()` 不含正文。
  - `resume` 只保存可恢复来源：**page_url（公开页）或上传临时文件路径**；签名媒体 URL 与 Referer/UA 不落盘。重启时 page_url 回队、upload 文件仍在则回队；不可恢复的明确 `failed: interrupted_by_restart`，不静默丢。
  - 保留策略：`keep_jobs` 只裁剪终态任务；`queued/running` 永不裁剪。默认 `QUEUE_DEPTH=512`、`KEEP_JOBS=1000`；**2026-12-16 已部署到 mf01**（`.env` 512/1000、容器重建、nginx 放行新端点）。生产联调：画生《2D游戏制作技巧》第5集真实提交 → `done` 8 段/15.2s → 列表/保存成功。
- **扩展**：
  - `douyin_transcript` 新增 `background` / `fresh` / `label` / `labels`。`background:true` 固定走后端 page_url，立即返回 jobId（不轮询/不开本机标签页/不录音）；必须给明确 `url/urls`，与 `engine:"local"` / `record:false` / `segments>1` 冲突会报错；单次最多 50 条，300 条=6×50。
  - page_url 模式生成确定性 `request_id = douyin:transcript:page:<awemeId>:zh`（`fresh:true` 加随机后缀）；前台 page_url 调用也带同一口径；同批按 awemeId 先去重。直接 play_addr / B 站 / YouTube / OCR 客户端本期不发 request_id（列表仍可见/可保存/可重试）。
  - 新工具 `backend_jobs`（在 `if (DOUYIN)` 闸门内）：`list` 摘要、`get` 分页（默认 50 段、上限 200、输出 >12000 字截断）、`save` 宿主侧按 200 段/页拉全量 → 渲染 Markdown → `persistNote`（正文不进模型；0 段/失败/5MB 超限拒绝）、`retry` 复用同一 jobId。工具数因此变为 24/30/32/38/39/42（侧栏基础 45），详见 §7。
  - 侧栏新增 **⏳ 后台任务** dialog：状态筛选、刷新、加载更多、保存、重试；DOM 一律 `textContent`，无新权限。打开时拉列表；有 queued/running 时 5 秒自动刷新。
  - 健康检查：`backendCapability` 区分未配置 / 连不上 / 超时 / HTTP / 无 `browser`；**只缓存成功**，失败不写 5 分钟负缓存；`engine:backend` 不可达时不再误报「未升级」。
  - 超时文案统一改为「任务可能仍在后端运行；可在「后台任务」查看/重试（不要重复提交）」，不再承诺「不会重复提交」。
- **测试**：`dev/test-backend-jobs.mjs` 72 项（本地 HTTP stub）；`dev/e2e-jobs.mjs` 22 项（真 Edge：列表/筛选/加载更多/保存下载+笔记库/重试/重开关侧栏/elapsed/未配置·不可达错误态）；后端 pytest 290 项。全量 19 套 Node = 3857 项。
- **已知限制**：token 轮换后旧任务不在列表（按 jobId 直查仍可用；旧记录 `token_id` 为空不在列表）；签名媒体 URL 类任务重启后需重提；上传任务仅在文件仍存在时可恢复；单 worker 串行，长视频仍会排队；`self_diag` 仍只报告后端可达性，页面取音能力由 `backendCapability`/逐字稿路径判断。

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

页面脚本执行（`devtools_eval`）与 `page_request` 的非 GET 请求按同一张表走（严格必问 / 标准看站点规则 / 自动放行，站点「禁止」一律拒绝）。
**2026-12-14 修正**：`devtools_eval` 以前无视档位无条件弹卡（用户把档位设成「自动」仍每次被问，卡片还错写成「点击（无文字）」）——
现在档位语义统一，卡片显示「在页面里执行脚本 + 表达式摘要」，`page_request` 卡片显示 `METHOD /路径`。
`read` → 放行

这条不要为了"少打扰用户"而放宽。

### 4.6 跨域 frame 靠「id → frameId 路由表」，不靠 id 里编码 frame

`lib/page-fns.js` 的 id 格式**故意没动**（仍是 `e{token}_{gen}_{seq}`）：元素只在它自己那个
frame 的隔离世界注册表里，所以宿主必须知道「这个 id 是哪个 frame 产出的」。

- 快照链路：`host.snapshot()` → `callAllFrames()` 逐帧注入 → `rememberFrames()` 记下每帧产出的 id
- 点击/输入/双击/`authorize()` 读元信息时统一走 `callElement(fn, id, 额外参数, tabId)`：
  先 `frameOfElement(id)` 查表，再 `callTab(..., frameId)`，即 `target: { tabId, frameIds: [frameId] }`
- 拖拽 / 区间选区这种**一次要两个 id** 的工具走 `callElements(fn, [from, to], 额外参数, tabId)`：要求两个 id
  在同一个 frame；分属不同 frame 时在注入前就报错（坐标是 frame 局部的，中间移动跨不了 document）
- 按键（`browser_press_key`）没有 id 时直接 `callTab` 打到主 frame，把事件发给当前焦点元素
- **新增任何「按 id 操作元素」的工具，都必须复用 `callElement` / `callElements`**，否则跨域元素会报"不在当前快照里"
- 路由表在 `switch_tab` / `open_tab` / `close_tab(目标)` / `navigate` 时清空（frameId 会变）
- **旧 id 失效要说清原因，不要硬试**：id 里的 `token` 是「产出它的那个隔离世界」的随机值
  （`page-fns` 的 `reg.token`），只在自己的世界里合法；iframe 一旦重载，**重扫也扫不回来**。
  （0.9.3 试过「重扫一次再拿旧 id 重试」，真浏览器实测旧 id 在新世界必不合法，纯属白扫，0.9.4 已改。）
  `callElement()` 现在分两种情况：
  · 路由表里没有这个 id（换过标签页/表被清过，但元素所在的世界可能还活着）→ `relinkFrame()` 补一次表，扫到了就打过去
  · 打过去报 `No frame with id N` / `页面还没做过 snapshot` / `属于另一个页面/会话` → 抛「元素 X 已经失效（底层原因：…）+ 请重新 browser_snapshot」
- `authorize()` 读不到元信息时，把这条真实原因写进 note（以前被 `catch` 吞成"无法读取元素信息"，
  排查时看不出是 frame 没了还是 id 过期）
- `dev/e2e-frames.mjs` 第 8 节锁住了这个行为：iframe 换节点 → 旧 id 报可读错误 → 重新快照能继续

顺带一条实测事实：在隔离世界里 `dispatchEvent` 出来的点击，**页面自己的监听器会收到**
（跨域 frame 也一样），所以 `getBoundingClientRect` 不跨 frame 这件事不影响我们 ——
我们从来不在父页面算坐标，而是直接在元素所在 frame 里派发事件。

### 4.7 YouTube 字幕必须走「页面注入」：扩展 origin 会被 403

`video_transcript` / `video_note` 取字幕的链路不是随手写的 fetch，实测矩阵（同机同视频）：

| 从哪里发 | `POST /youtubei/v1/player` | `GET timedtext`（ANDROID 签名 URL） |
|---|---|---|
| 扩展页 origin（`chrome-extension://…`） | **403**（1103 字节 `Sorry…` 页） | 200 |
| `https://www.youtube.com` 页面 origin | **200** | 200 |

- **跟 cookie 无关**：`credentials: omit` / `include` 结果一样；"用户登录了就能过"是错的。
- **跟请求头/UA 无关**：伪装 Android 头、`text/plain` 免预检，照样 403。**只有 origin 是变量。**
- watch 页 HTML 里 WEB 客户端的 `baseUrl`，**两个 origin 都是「200 空 body」**（需要 PO token）——
  "从 HTML 正则抠 captionTracks" 这条老路已死，网上很多教程还停在这里。
- 能用的组合：**页面 origin 发 POST**（`clientName: ANDROID` / `clientVersion: 20.10.38`，不要 pot）
  → 拿 `baseUrl` → 正文回扩展侧 fetch（扩展 origin 取正文是通的）。
  入口在 `lib/page-fns.js` 的 `youtubePlayer()` / `youtubeCaptionText()`，宿主侧是
  `host-chrome.js` 的 `captureCaptions()` / `pickYouTubeTab()`（优先复用用户已开的 youtube tab，
  没有才后台开一个、用完 `chrome.tabs.remove` 关掉）。
- **原语言轨道**看 `audioTracks[defaultAudioTrackIndex].defaultCaptionTrackIndex`（顶层没有这个字段）。
  ANDROID 客户端把机翻轨排在 `captionTracks` 前面，不拿这个下标就会默认选中机翻中文轨。
- timedtext 是**双重转义**：`>>` 存成 `&amp;gt;&amp;gt;`。要解两层才和浏览器转录面板一致
  （`lib/video.js` 的 `parseTimedtext` 解两次，`dev/test-video.mjs` 锁住了这条）。
- **别图省事改扩展侧直连**：那会静默拿到 403 页，表现成"这个视频没有字幕"，排查极难。
  同理，失败必须按 `无字幕轨道 / 登录限制 / 接口 403 / 空 body` 分开报，见 `captureYouTube()` / `captureCaptions()`。
- **无字幕增强（2026-12-11）**：`youtubeMedia`（`PAGE` 第 19 键）从 `youtubei/v1/player` 取
  `streamingData.adaptiveFormats`，**必须显式 `world:'MAIN'`**（宿主 `captureYouTubeMedia` 里传）。
  `youtubePlayer` 同理也用 `world:'MAIN'`（2026-12-12）：它现在**优先读页面自己的
  `window.ytInitialPlayerResponse`**（浏览器已过 PO token 校验的那一份），隔离世界读不到页面全局。
  出口 IP 被判 bot 时裸调 innertube 会 `LOGIN_REQUIRED`，页面这份仍 `OK`；命中要求
  `videoDetails.videoId` 严格等于请求 id（否则视为不可用，回退 innertube）。返回里用 `source:'page' | 'innertube'` 标明来源。
  直链是 `googlevideo.com` 且**常绑客户端 IP**：后端取流 403/400/404/410/422 属预期，文案已归因
  「YouTube 直链可能绑定 IP，服务端取流失败」，不许说成「视频没有内容」。
  身份以响应自证（`videoDetails.videoId`）为准，与请求不一致 → `mismatch`，不把直链交给后端。
  `transcript:false` **只关后端 ASR，不关已有字幕**；`ocr` 走同一后端 `/v1/ocr`（`media_url + referer`，默认 40 帧）。
- 已知覆盖边界：**有字幕的视频走字幕；无字幕需要用户自己配置后端 ASR/OCR**（扩展里仍不做本地 Whisper/ffmpeg）。
  评论与批量/播放列表本轮不做（`comments: 0` 表示不支持，不是没有评论）。
- **身份不一致只重取一次（2026-12-12）**：等 1200ms（注入的 `sleepFn`）用同一客户端 + 同一 tab 重取；仍不一致才 `mismatch`
  （文案含「若你刚切换视频，请等页面加载完再试」，原句逐字保留）。`sleepFn(VIDEO_TEXT_RETRY_MS)` 恰好 2 处（`captureYouTubeMedia` / `captureYouTube`），
  不许改 `CLIENT_TRIES`、不许参数化 1200、不许睡眠两次。

### 4.8 没有视频内文字时只出素材笔记

- 逐字稿与画面文字**都**取不到（失败或未配置都算）时：只交**素材笔记**（标题/作者/封面/描述/章节/评论），
  并在开头写 `无法生成学习笔记：视频内文字未取到（原因：…）`；**不得**用描述外链 / 搜索结果 / 公开报道 / 评论区替代。
- 三个 note 工具（`video_note` / `bili_note` / `douyin_note`）此时返回的**第一行**固定为
  `⚠️ 视频内文字未取到，本次只能给素材笔记`（单源常量在 `lib/host-chrome.js` 的 `NO_VIDEO_TEXT_WARNING`，
  判定函数 `videoTextMissing`，四个返回点共用 `withVideoTextWarning`：`video_note` / `douyin_note` / `bili_note` 预览 / `bili_note` 落盘）。
- 用户**明确要求**补外部资料时，才允许单独一节 `## 外部资料（非视频内容）`，每条带来源 URL 并标注「非视频内容」。
- 判定口径一句话：「逐字稿 / 画面文字**都取不到**才算」——失败或未配置都算取不到；显式 `transcript:false` + `ocr:false`
  关掉两项（用户要原始素材）不算；抖音图文作品不适用本条。
- 三份 skill（`youtube` / `bilibili` / `douyin`）同口径写死：`MUST NOT` 用外部资料替代 → `MUST` 只交素材笔记并自证「未取到」
  → `MAY` 用户显式要求时单独成节。`dev/test-video.mjs [23]` 逐字符锁定，改文案必须三份同时改。

### 4.9 多工作流并发：只 add 本次文件

工作区可能同时存在其它工作流的未提交改动（实测见过 `lib/cdp.js`、`pageRequest`、`devtools_*` 相关改动）。

- **禁止 `git add -A` / `git add .`** —— 会把别人的半成品一起提交。
- 只显式 `git add <本次文件>`；提交前 `git status --short` 复核暂存区，提交后 `git log -1 --stat` 复核提交内容。
- 目标文件已被其它会话改动时，先读 diff 再动；不确定就停下来，不要覆盖别人的改动。
- 不 force push。
- **同文件共有、但只想提交自己那几行**（2026-12-12 实测可行）：
  1. `git diff -- <file> > /tmp/f.patch`，按 `@@` 切 hunk，只保留增删行全部属于本次的 hunk（连同文件头拼回去）；
  2. `git apply --cached --recount /tmp/ours.patch` —— **只写索引，工作树一个字节都不动**；
  3. 提交前后对目标文件 `md5sum -c` 自证工作树未变；`git diff --cached -U0` 逐行确认归属；
  4. 提交后 `git diff -- <file>` 应仍能看到别人的全部 hunk（看不到就是误提交了）。
- **为什么不能整文件 add（实测）**：并发会话可能 `reset --hard` 到 `origin/main` 后把在制改动连带重提；整文件 add 会把别人的半成品卷进你的提交，`git log` 里会看到「你的改动散落在两个 commit」。
- 过滤 hunk 时按**语义**而不是按关键字粗筛：用「hunk 内出现 X」筛会把上下文行含 X 的他人 hunk 一起带上；用「`+` 行含 X」或「增删行全是注释」才准。

---

### 4.10 DAG 产物 `lite/<slug>/standards.md` 要 re-point 到台账真实 id

- `standards-lint` 的 `status` 闭集是 `待落实 / 已落实 / UNVERIFIED`；`已落实` **强制**要求 `landed` 指向的文件里存在 `std: <id> | <名称>` 标注，且名称要字面包含条目 `name`。
- 所以**不要给单次运行自造 `STD-17x` 之类的新 id**。台账 `butler/project/standards.md` 里已有同义条目，直接 re-point：OWASP Top10→`STD-006`、PIPL→`STD-007`、MV3→`STD-001`、RFC 6750→`STD-058`、CommonMark/GFM→`STD-011`、RFC 2119→`STD-004`、测试即契约→`STD-092`、只锁目标行→`STD-014`、既有约定/分层→`STD-013`、SemVer→`STD-009`、RFC 3339→`STD-040`。
- **绝不为了变绿补假标注**：找不到「台账有 + 代码有 `std:` 标注」的对应项，就说明这条不成立——合并进最相近条目并写明理由，别硬凑。
- `LEDGER_MISSING` 只是软告警（`ok` 仍为 true）：它来自 `name`/`version` 与台账行文本不逐字相同；清它要么改台账、要么改代码标注，不值得为它牺牲名称准确性。

### 4.11 `dev-lite` 的 plan 节点可能零进度挂死

- 实测一例：`run_mxkappme_ui5f8r` 的 plan 节点跑 1749 秒，`lite/<slug>/` 始终没创建；租约心跳正常（`renewals=6636`）但 `lastProgressAt == startedAt`（零进度事件），只能 `butler_bg_cancel`。
- 缓解：brief 里写**计划阶段时间盒**（如 5 分钟）+ 限定「只读哪几个文件 / 不跑全量测试」。同一任务收窄后 plan 从 1749s 降到 140s。
- 判死线：10 分钟仍无 `lite/<slug>/spec.md` → 直接取消重派，别等。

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
   `dev/e2e-frames.mjs` 33 项断言（不调模型、免费），dom-test 增了 `ids` 与 `topOnly` 两条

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
- **补上核心单测**（这一项最重要）：`dev/test-agent.mjs` 51 项 + `dev/test-host.mjs` 35 项（0.9.4 已扩到 80，0.9.6 已扩到 162），
  覆盖工具结果配对、审批拒绝与门禁说明注入、异常包装、MAX_STEPS、中止、
  动作分级、三档权限 × 站点规则组合、`{__err}` 还原、跨 frame 路由、快照合并与跳过计数
- E2E：`e2e-edge` 23 项（+5：复制按钮、编辑重发确认、取消不删、重命名落库）；
  顺手修了「复用 profile 时上一轮失败的会话留在 messages 里导致假失败」——现在 E2E 会先清空 sessions

### ✅ 已完成（0.9.4）· 页面手势（双击 / 拖拽 / 悬停 / 右键 / 中键 / 长按 / 轨迹 / 滚轮 / 键盘 / 选区）

- **双击**（`page-fns.js` → `doubleClickElement`）：两次 pointerdown/up + 两次 click（`detail` 依次 1/2）
  + 一次 `dblclick`（`detail: 2`）。文件管理、表格单元格、桌面式界面这类「双击打开/进入」的点法；
  不要用连点两次 `browser_click` 代替（页面收不到 `dblclick`，也拿不到第二击的 `detail`）
- **拖拽**（`page-fns.js` → `dragElement`）：pointerdown 在起点 → 按 `steps` 步插值派发 pointermove/
  mousemove（落点元素由 `elementFromPoint` 决定）→ pointerup 在终点。先走 6px 越过常见拖拽启动阈值；
  支持 `to`（终点元素）或 `dx/dy`（像素位移，滑块常用）、`modifiers`；终点会夹在视口内
- **悬停**（`mouseGestureElement` action hover）：pointerover/mouseover/mouseenter/pointerenter + move；
  host 等 450ms 后回增量快照，菜单/提示在同一个工具结果里就能看到
- **右键 / 中键 / 长按**：右键 = 完整按下/抬起 + `contextmenu`（button 2）；中键 = 按下/抬起 + `auxclick`
  （button 1）；长按 = `down` → 宿主等待 `holdMs`（默认 700ms）→ `up`，两个动作分两次注入
- **轨迹手势**（gesture）：circle 绕元素中心、line 按 dx/dy，按 `steps` 插值逐点派发 pointermove；
  落点元素同样用 `elementFromPoint` 找
- **滚轮**（wheel）：派发 `wheel` 事件（deltaX/deltaY/times），并顺手滚动最近的可滚动祖先 ——
  合成 wheel 不会触发浏览器的原生滚动，只能页面 JS 监听 + 容器 scrollBy 两条路
- **键盘**（`pressKeyOnElement`）：keydown/keypress/keyup，带修饰键；键名归一化（Esc/Escape、Return/Enter、
  Up/ArrowUp 等大小写都认）；焦点默认给当前活动元素，给了 id 就先 `focus()`
- **选区**（`selectTextInElement`）：Selection API 选元素内容（element）、中心处一个词（word）、
  两个元素之间的区间（range + to）。双击选词/Shift+点击这类原生行为做不出来，用 Range 得到同样的选区结果，
  再补一个 `mouseup` 给监听选区的工具条
- **工具**：`browser_hover`、`browser_mouse`、`browser_press_key`、`browser_select_text`；
  `browser_press_key` 只在带 id 时按元素分级（Enter/Space 可能提交）；右键/中键/长按/轨迹/滚轮本身
  不放行危险动作，不弹审批，真正危险的是后续 click
- **路由**：新增 `callElements()`，两个 id 必须在同一个 frame；跨 frame 在注入前直接报错
- **验证**：dom-test 57 项（双击 detail 序列、拖拽 down/move/up、修饰键、悬停、右键 contextmenu、
  中键 auxclick、长按间隔、轨迹移动数、滚轮 delta 与容器滚动、键盘修饰键、三种选区、`{__err}`、序列化执行）；
  `test-host.mjs` 162 项（同 frame 路由、跨 frame 拒绝、长按 down→up、键名归一化、工具数 24 且无 `save_note`）；
  `e2e-edge` 第 10/11 节 15 项用真 Edge 直接驱动 host（不调模型，页面日志为证）
- **已知边界**：原生 HTML5 `draggable` / `dragstart` / `drop`（图片、文件拖放）由浏览器原生拖拽机制接管，
  合成事件触发不了；依赖 `setPointerCapture` 的库可能拖不动；跨 iframe 拖拽不支持；原生右键菜单、
  中键开新标签、原生滚轮滚动、Tab 移焦点、触摸手势（touchstart）都不在能力范围内

### ✅ 已完成（2026-12-11，候选 0.9.5 → 随 0.9.6 发布）· B 站单作品（bili_info / bili_note + skill bilibili-to-markdown）

- **工具**：`bili_info`（元数据 / 简介 / 统计 / 评论，零后端请求、不落盘）、`bili_note`（Obsidian 风格 `.md` + 下载 + 入库）；
  独立闸门（只加载 `lib/bilibili.js` → 30；+ douyin → 37；都不加载 → 24）。
- **数据源**：`__INITIAL_STATE__.videoData` + `__playinfo__`（注入 `biliInfo`，`world:'MAIN'`）；评论走公开 DOM。
- **身份**：pathname > canonical；`mismatch` / `unverified` / `no-such-page` 一律不落盘、不交付。
- **后端**：复用抖音助手地址 + token；`media_url + referer` 发 `/v1/transcribe` 与 `/v1/ocr`，2s 有界轮询，失败中文可归因。
- **没有字幕接口**：`player/v2` 需 wbi 签名，本版统一走后端 ASR；番剧 / 课程不支持；分 P 一次一 P。
- **验证**：`dev/test-bilibili.mjs` 547 项；全量 18 套 3546 项 + `dev/build.mjs` 全绿。

### ✅ 已完成（2026-12-11，候选 0.9.5 → 随 0.9.6 发布）· YouTube 追平抖音/B 站（无字幕 ASR + 画面 OCR + 学习笔记）

- **能力**：`video_note` / `video_transcript` 不再要求视频有字幕。有字幕仍走字幕（零成本、行为不变）；
  无字幕且配了后端 → 取 `googlevideo` 直链走 `/v1/transcribe`；`ocr` 默认 40 帧走 `/v1/ocr`，
  笔记追加 `## 画面文字` 与 `## 截图`（最多列 20 张）。frontmatter 追加 `cover` / `channel_id`（有才写）/
  `chapters`（有才写）/ `comments: 0`（评论不支持）。
- **零新工具**：只给 `video_note` 追加 `transcript` / `ocr` / `ocrMaxFrames` 三个属性；工具数
  24 / 30 / 31 / 37 / 41 不变。`video_transcript` 输出新增 `来源：caption|asr`。
- **注入**：`PAGE.youtubeMedia` / `PAGE.youtubePlayer` 都走 `world:'MAIN'`（完全自包含）；两者都先读页面
  `ytInitialPlayerResponse`（身份一致才用，`source:'page'`），未命中再走 innertube（`source:'innertube'`）。
- **失败语义**：中文单源在 `lib/video.js#errorText` / `mapBackendError`；直链绑 IP、401/429/5xx/超时/0 段全部可归因，
  永不把失败说成「视频没有内容」；未配置后端零外发。
- **skill**：`youtube-to-markdown` 改为默认交付学习笔记（7 段骨架 + `save_note`），「原样 / 只要字幕」为例外。
- **验证**：`dev/test-video.mjs` 797 项（原 105 项一条未删）；全量 18 套 3546 项 + `dev/build.mjs` 全绿。
  `dev/e2e-video.mjs` 的「无字幕必须报错」组已按设计失效，登记在 `test-manifest.json#knownConflicts`，本轮不改该文件。

### ⬜ 未完成（按价值排序；都不是"坏掉"，是还没做）

1. **真实站点实测**（最该做）：超复杂 DOM、广告/支付 SDK 层层嵌套、需要登录态的站点 —— 测试页覆盖不到，
   只能真人上手。发现的问题按第 8 节约定给可验证判据、补成 fixture。
2. **CI**：3857 单测 + 5 套 E2E 全靠手跑。建议接 GitHub Actions：单测零依赖可直接跑；
   E2E 需要 Edge + `DEEPSEEK_API_KEY`，要么只本地跑，要么自托管 runner。
3. **标签页分组（tab groups）**：未做，需加 `tabGroups` 权限（属于新能力，不是修 bug）。
4. **全局快捷键**：`manifest` 没有 `commands` 字段，现在只能点工具栏图标开侧栏。
5. **E2E 只抓未捕获异常，不抓 `console.error`**：有些失败只打到 console.error，看不见。
6. **16px 图标偏糊**：32/48/128 已可接受；16px 可以单独画一版 3 叶简化图（按尺寸分别出图，不影响大图）。
7. **B 站多 P 批量真机手测**：`bili_batch` 已有 547 项单测覆盖，但 6 页以上的真实视频（单页失败、断点续跑、`ocr:true` 落盘）还没在真站点跑过；
   另 **B 站登录态字幕（`player/v2` 需 wbi 签名）**未做，仍统一走后端 ASR；番剧 `/bangumi/`、课程 `/cheese/` 不支持。

### 候选（还没排期，想到就记这里）

- 会话列表按时间分组/置顶、成本按模型分档估算、Skill 更新提示。
- **【注意】抖音「并发 3」是日志里的经验稳定档位，不是官方上限**：2026-12-15 三先生处理日志里，
  并发 5 + 长视频的 9 条中有 7 条超时；这 7 条改成并发 3 + `maxWaitSec 600` 后 7/7 成功。
  更早的短视频批次并发 4 的 7 条、并发 5 的 8 条也曾全部成功，说明真正相关的是「长视频 + 队列」。
  代码里 `concurrency` 仍是 1–100（默认 4），**不要据此硬编码**；长视频（>15 分钟）单独串行。
  完整实测数据与其它踩坑见 §3.1「并发与长视频实测」。

### P1 · 明确不做

- **上架 / 商店发布**：用户明确不需要（不准备开发者账号、隐私政策 URL、正式宣传图）。
  `docs/privacy.md` 保留为**数据流向说明**（写着只发 `api.deepseek.com`、Key 只在本地、页面快照会外发），
  不是商店提交材料；`docs/publish.md` 已删除。
- **MCP**：0.8.0 已整条移除（用不上）。以后要接外部工具，直接往 `lib/host-chrome.js` 加工具。

### 已知无解

- 封闭 shadow root（`mode:"closed"`）：标准上从外部访问不到
- 截图视觉兜底：DeepSeek 文本模型不适用
- 原生 HTML5 拖放（`dragstart` / `drop` / 文件拖放）：合成事件触发不了浏览器原生拖拽机制
- 跨 iframe 拖拽：合成坐标是 frame 局部的，中间移动不能跨 document；`from`/`to` 不同 frame 会直接报错
- 原生鼠标/键盘行为：右键菜单、中键开新标签、原生滚轮滚动、Tab 移焦点、Enter 提交表单都出不来
  （合成事件只对页面自己的监听器生效）
- 触摸手势：只做了 pointer/mouse 事件，没做 `touchstart` / `touchmove` 系列（移动端页面不适用）
- **YouTube 画面 OCR 依赖后端直链**：`/v1/ocr` 收的是 `googlevideo` 的 `media_url`；mf01 到 `googlevideo.com` 不通时通常拿不到
  （属预期失败，不重试、不消耗上传配额，笔记照常产出并写明原因）
- **ASR 同音错**：后端语音转写存在同音字 / 专有名词误识别；学习笔记按上下文校正措辞，不能把逐字稿当逐字原文引用
- **OCR 只认烧录文字**：只识别画面中烧录的字幕 / 贴纸 / PPT 文字，模型口播、浏览器渲染 UI、动态图表里的文字不在范围内
- **整页批量**：UP 主空间整页、YouTube 频道整页都不支持；只处理单个作品、合集 / 系列、播放列表
- `douyin_note({embedImages:true})` 的图片内嵌：串行取图、总 4MB（按 data URI 长度累计）、单张 8s 预算，超限/失败直接跳过；
  只信 `content-type` 白名单（不验二进制真实格式）、不压缩不转码；默认关（不做额外网络请求）

---

## 6. 怎么验证你的改动没弄坏东西

### 6.0 先记住：测试通过 ≠ 你浏览器里跑的是新代码

`node dev/build.mjs` 只是把源码复制进 `dist/`。Chrome 里装的那份必须**去 `chrome://extensions`
点该扩展的重新加载，再关掉旧侧栏重新打开**才换成新的。

三层测试直接 `import` 仓库里的源码，**完全不读 `dist/`** —— 所以测试全绿也证明不了
浏览器里跑的是新代码。反过来，改了源码忘了重载，现象就是「一点效果都没有」。
（运行时报错也只有侧栏页自己的控制台看得到 —— 五套 E2E 现在都会断言「没有未捕获异常」；`dev/e2e-jobs.mjs` 还收集 `console.error`。）

### 6.1 纯逻辑（秒级，改完先跑这个）

```bash
node dev/test-compact.mjs   # 19 项
node dev/test-skills.mjs    # 28 项
node dev/test-sessions.mjs  # 31 项：会话导出 markdown / 搜索 / 用量与费用估算
node dev/test-agent.mjs     # 51 项：工具配对、审批拒绝、异常包装、最大步数、中止
node dev/test-host.mjs      # 185 项：动作分级、三档×站点规则、错误还原、跨 frame 路由、快照合并、id 失效处理、双击/拖拽/手势/键盘/选区门禁与路由 / 录音归因（播放失败码 + 0 字节四向）
node dev/test-commands.mjs  # 62 项：/ 与 @ 命令面板（前缀识别 / 过滤 / 插入文案与单行截断 / 键盘互斥 / 防漂移静态守卫）
node dev/test-douyin.mjs    # 441 项：抖音纯函数层（链接 / 归一 / 笔记 / 图片与封面 / 评论字段与清洗 / 话题承接 / 计数解析·短标题 / 逐字稿三态 / 图片内嵌 MIME·base64·data URI·渲染矩阵 / 水印判定与覆盖范围 / 水印笔记同口径）
node dev/test-douyin-page.mjs # 151 项：抖音页面注入层（含可见 DOM 富提取与身份门 / 作者排除 self / 统计 DOM 解析 / 封面白名单（含 og:image）/ 回复 isReply / 评论默认 30 / 只读静态断言）
node dev/test-douyin-collection.mjs # 242 项：收藏夹/合集批量（纯函数 / 假 DOM / 宿主桩）
node dev/test-douyin-transcript.mjs # 404 项：逐字稿 + save_note + embedImages + 复用旧笔记（未配置 / 错误映射 / 轮询 / 超时 / play_addr 白名单与身份 / 笔记成功+失败 / auto 三态 / 地址一致性 / douyin_info 三态 / 取消 / 文件名清洗与 5MB / 4MB 内嵌预算 / plan:true 只读 / reuse 三态 / 完成度行 / 水印段数记 0 与首行覆盖段 / engine auto·backend·local / 后端优先不碰前端标签页）
node dev/test-douyin-ocr.mjs # 176 项：画面 OCR（契约（三态 + 合集默认关）/ 未配置零请求 / 401·429·5xx·404 归因与请求形状 / 202→轮询 done / 固定 180s 超时 / 截图白名单与丢弃计数 / 笔记两节与 20 张上限 / douyin_note auto 两态·显式 false·显式 true 未配置·图文不适用 / token 合规）
node dev/test-notes.mjs     # 133 项：笔记库纯函数（含目录分组）/ 存储层（内存适配器）/ 宿主自动入库与 note_list·note_get·note_delete / 笔记目录 / 标签归一与必填约定
node dev/test-bilibili.mjs  # 547 项：B 站（链接/BV/短链 / state 归一与身份 / 播放源白名单与优先级 / 评论清洗 / 笔记渲染 / 注入层 / 工具与后端 media_url+referer / 合集 / skill 文档）
node dev/test-video.mjs     # 797 项：YouTube（URL / 字幕 XML / 语言选择 / 笔记组装 / player·caption·media 注入 / 合集流水线 / 视频内文字闸门与身份重取一次 / 三份 skill 硬规则）
node dev/test-youtube-media.mjs # 104 项：YouTube 页面取流（直链候选与续传 / Range 与开头放行窗口 / 被拒换候选 / 上传兜底形状）
node dev/test-recorder.mjs  # 203 项：标签页录音（消息协议 / MediaRecorder 分片与停止 / 错误码 / 宿主接线 / 页面内 captureStream / 选 <video>·在播确认（含 ended 续播）·seek 后等缓冲·recordStop 复原选中元素）
node dev/test-debug-log.mjs # 49 项：调试日志（脱敏 / 环形缓冲与上限 / debug_* 工具与 Markdown 导出）
node dev/test-errors.mjs    # 162 项：失败语义（6 类真实样本 / code 优先 / 幂等与截断 / 表与 README 同源 / 页范围·空批两码）
```

### 6.2 页面能力（改 page-fns.js 必跑）

```bash
node dev/serve.mjs          # 起了之后常驻
# 浏览器打开 http://127.0.0.1:8099/dev/fixtures/dom-test.html
# 应显示「57 通过，0 失败」
```

这个页面会自己造 shadow root + 同源 iframe + 普通元素，并**模拟 `executeScript` 的序列化隔离**
（`new Function(只保留源码)`）来验证注入函数是否自包含；最近还加了「快照返回 ids」和
「topOnly 不重复扫同源 iframe」两条，守跨域帧改造的边界；双击/拖拽/手势/键盘/选区段落盯住事件序列与 `{__err}` 约定。

### 6.3 真浏览器 E2E（最硬，改任何东西都建议跑）

```powershell
# a. 起 preview 服务器（如果没跑）—— dom-test / E2E 夹具都从这上面取
node dev/serve.mjs

# b. build + 起独立 Edge（脚本会打印 pid；-Fresh 会重建临时 profile）
node dev/build.mjs
powershell -File dev/start-edge.ps1 -Fresh

# c. 跑四套（都不需要再手动装扩展，脚本用 CDP Extensions.loadUnpacked 装载）
node dev/e2e-frames.mjs 9333     # 跨域 iframe，33 项，不调模型（免费）
node dev/e2e-windows.mjs 9333    # 跨窗口，17 项，不调模型（免费）
node dev/e2e-video.mjs 9333      # YouTube 字幕 → 笔记，27 项，不调模型（免费，真打 YouTube）
node dev/e2e-jobs.mjs 9333       # 后台任务 dialog：列表/筛选/加载更多/保存/重试/重开/错误态，22 项，不调模型（本地 mock 后端）
node dev/e2e-edge.mjs 9333       # 模型端到端 + 双击/手势直驱，40 项，key 从 .env 读

# d. 收尾
taskkill /PID <pid> /T /F
```

`e2e-edge` 的判据是目标页面自己记录的操作日志（`tab-a.html` 会记「输入框被写入」「按钮被点击」
「双击按钮被双击」「元素被拖到落点」「悬停菜单出现」「收到按键 Escape」「选中了 N 字」等），
不是模型的自述；第 10/11 节直接驱动 host 跑双击/拖拽/悬停/右键/中键/长按/轨迹/滚轮/键盘/选区，
不调模型、不花钱。`e2e-frames` 的判据同样来自页面：跨域 frame 里的操作会 `postMessage` 冒泡到顶层日志。

> **跑出来一堆「在别的页面上」的失败？** 先看 `[3]` 那步有没有把夹具钉成操作目标。
> Edge 首次运行/同步会在后台弹标签页并激活，把 `currentTabId` 抢走；`e2e-edge` / `e2e-frames` /
> `e2e-windows` 都显式调用 `browser_switch_tab({tabId, focus:true})` 钉住目标，
> `e2e-frames` 还会先清掉不属于夹具/扩展的标签页。
> （`e2e-video` 不依赖操作目标，它自己开后台 youtube 标签页并注入。）
> 清理顺序必须是「先开夹具，再关别的标签页」—— 关掉最后一个标签页会让整个 Edge 退出。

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
commit      以 git log -1 为准（工作区：笔记自动分目录：下载目录/视频笔记/<平台>/<日期> 或 folder 主题目录、笔记库 folder 字段、downloads 权限）
version     0.9.7（manifest.json 与文档一致；发版统一 bump）
dist/       38 个条目（35 个文件），约 1243 KB（1,272,937 字节；含 icons/ 四张图、offscreen.html/js、cdp.js / debug-log.js / recorder.js / errors.js、notes.js / notes-store.js、bilibili.js）
工具数      makeHost().tools 实测：24（不加载 douyin / bilibili / video / notes，dev/test-host.mjs 锁）/ 30（只加载 bilibili）/ 32（只加载 douyin，含 backend_jobs）/ 38（douyin + bilibili）/ 39（再 + video）/ 42（再 + 笔记库 = 侧栏真实形态）；
            侧栏再补 web_search / read_url / load_skill → 45 个基础工具；开发者模式再 +10（devtools_* 5 + debug_* 5）= 55
测试        19 + 28 + 31 + 51 + 185 + 62 + 797 + 104 + 441 + 151 + 242 + 404 + 176 + 133 + 547 + 203 + 49 + 162 + 72 = 3857 单测（19 套）；57 页面断言（历史）；33 跨域 frame（本次重跑）；17 跨窗口（本次重跑）；YouTube 字幕 16/27（本次重跑，11 个上游/已登记失败）；40 模型 E2E（历史未重跑）；后台任务真 Edge E2E 22（本次实跑）
            （逐字稿与画面 OCR 只用桩，不联网；真机带 token 的端到端未验证）
```

**改完代码请回来更新本节**（commit / 数字 / 行号）—— 这里最容易过时。

<!-- std: STD-110 | SemVer 2.0.0（兼容语义）| 0.9.7 已 bump manifest：新增后台任务/工具属向后兼容 -->

**测试用的 Edge 实例是临时的**：`dev/start-edge.ps1` 默认 `--user-data-dir=%TEMP%\dsh-e2e-profile`，
跑完应该 `taskkill` 掉。日常使用的是 Chrome 里加载的 `dist/`，两者互不影响。

---

## 8. 沟通约定

- 用户是中文，回答用中文
- 这个用户会**亲自实测**并贴日志回来，而且经常能发现我漏掉的问题（跨标签误点、审批卡消失、
  id 频繁失效都是他实测发现的）。**不要只说"应该可以"，要给出可验证的判据。**
- 改完必须跑第 6 节的验证；失败信息要能指向原因，不要退化成"没有返回结果"这种废话
- 提交前跑一遍 `git status`，确认没有把 `dist/`、`.research/`、`.env` 带进去

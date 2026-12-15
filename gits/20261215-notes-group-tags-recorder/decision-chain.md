# 决策链（Decision Chain）

- logid：`20261215-notes-group-tags-recorder`
- 日期：2026-12-15
- 状态：已获许可并执行暂存 / 提交 / 推送；提交范围 = 20 个已跟踪修改文件 + 本目录 5 个决策文档（共 25 个文件）
- 基线：`main` @ `9bf652c`

## D1. 一次提交混合三类改动

- **上下文**：工作区同时存在三条相互独立的逻辑线——笔记库分组/多选批量下载、保存 tags 必填、录音可靠性修复；三者在 `sidepanel.js` / `lib/host-chrome.js` 中文件级交错（同一文件同时承载 tags 与录音改动），用户明确要求「提交并推送当前工作区全部改动」。
- **替代方案**：
  1. 拆成 3 条 commit：需要 `git add -p` 逐块拆分，且 `host-chrome.js` 改动稠密、存在共享 schema/工具注册上下文，拆错会破坏中间状态可运行性。
  2. 只提交一部分、其余留下：违背用户「全部改动」的指令。
- **选择**：按用户指令一次提交全部 25 个文件（20 个已跟踪修改文件 + 本目录 5 个决策文档），用本决策文档记录三类改动边界。
- **后果**：单条 commit 较大（20 个已跟踪文件 1300+/356-，另含本目录 5 个决策文档），不完全满足 `butler-commit`「一条 commit 一个逻辑改动」；审计与回滚需依赖本目录文档定位三类改动。若后续要拆分历史，可按 detail.md 的 A/B/C 分节 `git reset --soft` 后重切。注：summary.md 第 7 行记录的 1113+/337- 为补充测试前的早期统计，提交时以本条为准。
- **状态**：已接受（用户授权优先）。

## D2. `tags` 必填：schema required + 运行时容错归一

- **上下文**：原 `tags` 可选，模型经常省略，导致笔记库检索失效；但已有宿主调用/测试替身可能不传 tags，直接 throw 会破坏旧链路与单测。
- **替代方案**：
  1. 仅靠系统提示/skill 约束，不设 required——模型仍可能漏传。
  2. `required: ['tags']` 并在运行时缺失即报错——强约束但破坏旧调用与现有测试（无 tags 的保存）。
  3. `required: ['tags']` + `normalizeNoteTags` 归一，缺省/非数组/字符串兜底为 `[]`。
- **选择**：方案 3。schema 层强制模型必须传；运行时归一保证下载 meta 与 IndexedDB 同一口径、旧调用不崩。
- **后果**：模型侧会稳定给 tags；直接 MCP/测试调用仍可保存（只是没有标签）。**偏差**：描述写「2–8 个」，运行时上限是 12 个、每个 ≤32 字，未强制最少 2 个——宽松兜底是有意为之，但文档与实际约束存在口径差（见 tech-debt）。
- **状态**：已实施（`lib/host-chrome.js:34-68`、各 schema；`docs/HANDOFF.md:405`）。

## D3. 笔记库分组与批量下载放在侧栏，分组依据 `folder`

- **上下文**：笔记库已有 `folder` 字段作为存储目录，但没有 UI 分组；需要「分组 + 多选 + 批量下载」，且不能改动 IndexedDB 结构影响旧数据。
- **替代方案**：
  1. 新增独立 group 字段并迁移 IndexedDB——破坏旧数据、失败风险高。
  2. 按 `type`/来源平台分组——与下载目录语义不一致，重下时不能按主题归位。
  3. 按现有 `folder` 分组，空目录归「未分类」。
- **选择**：方案 3；分组纯函数放 `lib/notes.js` 与搜索/排序同层；选择集合、折叠集合只放侧栏内存，不落库。
- **后果**：旧笔记无需迁移，按 `folder` 自动分组；选择状态关闭对话框/刷新后丢失（有意，避免误重下）。分组顺序依赖传入排序（`sortNotes` newest），与现有「新组在前」一致。
- **状态**：已实施（`lib/notes.js:106-122`、`sidepanel.js:1771-2051`）。

## D4. 批量下载逐条串行 + 结果汇总

- **上下文**：多选后要逐条从 IndexedDB 取正文并按各自目录写回；Chrome downloads 回调在失败时可能有 `runtime.lastError`；逐条提示会刷屏。
- **替代方案**：
  1. 并行发起全部下载——Blob/下载接口压力大、失败难归因、提示刷屏。
  2. 复用旧 `downloadText`（无返回）——无法告知用户成功/失败/跳过数量。
  3. `downloadText` 改为返回 Promise，批量调用传 `silentFallback`，串行逐条并在最后汇总。
- **选择**：方案 3；跳过 `contentOmitted`/空正文并计数；按钮在下载中禁用。
- **后果**：批量下载可观测（按原目录/平铺/跳过/失败计数），旧单条调用不 await 仍兼容。失败下载仍在 `fail` 路径尝试 `<a download>` 兜底。**未验证**：未在真实 Chrome 侧栏跑过批量下载（仅静态接线守卫与单测）。
- **状态**：已实施（`sidepanel.js:1038-1082`、`sidepanel.js:2098-2149`）。

## D5. 录音并发：保留直链/转写并发，录音兜底改为前台串行

- **上下文**：实测同窗口只有活动标签页能稳定解码；多标签同时录会被互相激活挤到后台 → 0 字节/半截。旧实现把 `urls`/`segments` 宣传为「并行录音」，并在分段时先开 N 张页再并行录。
- **替代方案**：
  1. 继续多标签并行录音——不可靠，实测失败。
  2. 彻底串行所有批量任务（包括直链/转写）——简单但损失网络并发。
  3. 前台录音锁只包「激活 + 录音」，直链/转写网络等待仍并发。
- **选择**：方案 3（`withForegroundRecord`，`lib/host-chrome.js:5681-5686`）；分段改「逐段串行录音 + 多起点」，不再宣称提速；UI/schema/文档措辞同步改为「批量 / 逐段」。
- **后果**：批量录音总耗时按段/条累加（实时成本不变），但结果可信、不再互相挤；分段只解决单段上传/时长预算，不提升速度。**遗留**：真正并行/脱离实时成本需要后端浏览器或 MSE 音频截取（README 已知问题）。
- **状态**：已实施；单测覆盖 `dev/test-douyin-transcript.mjs:1119-1147`，真机站点效果未验证。

## D6. 录音失败尽早按真因归因，不把 0 字节说成「音量问题」

- **上下文**：旧链路隐藏页不拦截、seek 失败继续录、`recordPoll` 读第一个 `<video>`、`recordStop` 无 state 时改倍速、`ended` 监听累积、预算从 `tabRecord` 开始就计时（把 seek 等待算进 maxSeconds）。
- **替代方案**：
  1. 只在最后对 0 字节做一个通用错误——用户不知道下一步。
  2. 逐点加错误码：`page-hidden`（开录/确认在播后/seek 后/轮询中途）与 `record-seek-failed`（seek 未就位或 fromStart 未缓冲），并给中文「下一步」；预算起点移到 `recordStart` 成功后；失败统一 `fail()` 复原元素状态。
- **选择**：方案 2。`recordPoll` 改读 `recordStart` 选中的 `<video>` 并带 `visible`；`page-hidden` 中途命中则整段作废、不上传不可信半截；`recordStop` 无 state 立即返回且移除 `ended` 监听。
- **后果**：失败更快、更可解释；隐藏页/后台录制会被明确拒绝而不是产出坏稿。**权衡**：`page-hidden` 整段作废会丢弃已录字节（宁缺勿错）；`recordStart` 的 `fail()` 与宿主 `finally` 的 `recordStop` 可能各恢复一次，幂等。
- **状态**：已实施（`lib/page-fns.js:3335-3868`、`lib/host-chrome.js:5085-5232`、`lib/recorder.js:180-182`、`lib/errors.js:147-148`）；单测见 `dev/test-recorder.mjs:891-933`、`dev/test-host.mjs`。

## D7. 分段边界：不重复、不断档

- **上下文**：旧分段每段 `len+2` 秒且段边界额外 `+2`，会出现重叠文字；相邻段 ASR 也可能重复输出同一句；水印多段重复出现会破坏「纯水印」判定。
- **替代方案**：
  1. 保持重叠并原样拼接——重复句子、时间轴冲突。
  2. 段长去 `+2`，采集多录 2 秒容错，合并按名义终点裁剪 + 同文本高重叠去重，水印按整体判定。
- **选择**：方案 2（`lib/host-chrome.js:6826-6905`）。
- **后果**：分段拼接更干净；裁剪阈值（重叠 > 0.5s 同文本）可能误删 ASR 重复表达的短句，属可接受的保守取舍。**未验证**：无真机长视频分段验证。
- **状态**：已实施；单测 `dev/test-douyin-transcript.mjs`。

## D8. 文档与验证边界

- **上下文**：本次为 Git 提交助手阶段，用户已明确授权 add / commit / push；负责人要求完成暂存、提交、验证，并补写本决策链记录该决定。此前步骤 3-5 只写决策文档，未执行 git 写操作。
- **选择**：本次一次提交全部 25 个文件（含本目录 5 个决策文档），提交后 `git push origin main`；不执行历史拆分，也不在本阶段补 UI/真机运行时验证（不在本阶段范围）。
- **后果**：`gits/` 文档随本次提交入库，后续提交无需再处理本目录；UI 运行时验证与真机录音验证仍为遗留项（见 tech-debt.md），文档如实标注「仅静态验证 + 单测」。提交/推送后用 `git status` / `git log` 验证工作区干净与 HEAD 正确。
- **状态**：已执行（许可已授，见 D9）。

## D9. 暂存范围与提交信息（步骤 6-8）

- **许可**：主 agent 已转达用户明确授权 add / commit / push，本阶段不再另行询问。
- **暂存清单（25 个文件，无 `.env` / 密钥 / 构建产物）**：
  - 已跟踪修改（20）：`README.md`、`dev/test-bilibili.mjs`、`dev/test-douyin-collection.mjs`、`dev/test-douyin-ocr.mjs`、`dev/test-douyin-transcript.mjs`、`dev/test-notes.mjs`、`dev/test-recorder.mjs`、`dev/test-video.mjs`、`docs/HANDOFF.md`、`lib/errors.js`、`lib/host-chrome.js`、`lib/notes.js`、`lib/page-fns.js`、`lib/recorder.js`、`sidepanel.css`、`sidepanel.html`、`sidepanel.js`、`skills/bilibili-to-markdown.md`、`skills/douyin-to-markdown.md`、`skills/youtube-to-markdown.md`
  - 新增决策文档（5）：`gits/20261215-notes-group-tags-recorder/{summary,detail,decision-chain,tech-debt,lessons}.md`
- **方式**：按显式路径 `git add`（不用 `git add -A`）→ `git diff --cached --stat/--name-status` 复审 → `git commit -m "feat(notes): 笔记库分组批量下载与保存 tags 必填，录音可靠性修复"`（正文按用户给定要点）。
- **验证**：提交后 `git status --short --branch` 应无未提交改动、`git log -1` 指向新提交；随后 `GIT_TERMINAL_PROMPT=0 git push origin main` 非交互推送。
- **状态**：已执行。

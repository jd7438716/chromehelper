# 改动明细（文件 / 行 / 方法）

> 行号均指当前工作区文件（未提交状态）。基线 `9bf652c`。

## A. 笔记库：按目录分组 + 多选 + 批量下载

| 文件 | 位置 | 改了什么 |
|---|---|---|
| `lib/notes.js` | `groupNotes` `lib/notes.js:106-122`；导出 `lib/notes.js:170` | 新增纯函数：按 `folder`（trim 后）归组，空/空白 → label「未分类」；返回 `[{key,label,notes}]`，组与组内保持传入顺序；非数组/非对象条目跳过。 |
| `sidepanel.html` | `sidepanel.html:183-193` | 笔记库对话框新增工具栏：`#noteSelectAll` 全选当前结果、`#noteSelCount`（`role=status`、`aria-live=polite`）、`#noteDownloadSelected`（初始 disabled）、`#noteClearSel`（初始 hidden）。 |
| `sidepanel.css` | `sidepanel.css:391-425` | 工具栏、分组头/折叠/组体、行内复选框与 `.note-row.checked` 样式；`note-list` 最大高度 200→300；行布局由竖排改为「复选框 + 主内容」。 |
| `sidepanel.js` | `downloadText` `sidepanel.js:1038-1082` | 改为返回 Promise（值为 `folder` / `flat` / `fail`），新增 `opts.silentFallback`；旧单条调用不 await，行为兼容；批量下载可汇总结果。 |
| `sidepanel.js` | 状态 `sidepanel.js:1771-1778` | `noteSelected`（跨搜索/分组保留的 id 集合）、`noteCollapsed`（折叠组 key 集合）、`noteRefocus` 改为对象（区分还焦点到行或组头）、`noteDownloading` 防重复点击。 |
| `sidepanel.js` | `syncNoteSelectionUI` `sidepanel.js:1856-1888` | 不重建 DOM，只刷新行复选框、组复选框的 `checked/indeterminate/disabled`、工具栏全选框、计数、按钮禁用态与「清空」显隐。 |
| `sidepanel.js` | `renderNotes` `sidepanel.js:1896-2051` | 读取后先清理已不存在的选中 id；调用 `api.groupNotes(rows)` 渲染分组（`sidepanel.js:1944`）；支持折叠（`aria-expanded`）；行点击/键盘选择排除复选框；保持滚动位置；组内全选按当前渲染行生效；新增 `noteRefocus` 归还到行或组头。 |
| `sidepanel.js` | `downloadSelectedNotes` `sidepanel.js:2098-2149` | 逐条 `store.get(id)`；跳过 `contentOmitted`/空正文并计数；`downloadText(..., {silentFallback:true})`（`sidepanel.js:2118`）；汇总「按原目录 / 平铺 / 跳过 / 失败」一次提示；`finally` 恢复按钮且解除 `noteDownloading`。 |
| `sidepanel.js` | 事件接线 `sidepanel.js:2151-2166`、`sidepanel.js:2191-2196` | 全选当前结果、清空、下载选中；搜索输入时清空折叠并重渲染；对话框 `close` 时清空多选与焦点标记。 |
| `sidepanel.js` | 删除笔记 `sidepanel.js:2076-2092` | 删除索引时同步 `noteSelected.delete(String(entry.id))`。 |

## B. 保存笔记 `tags` 必填

| 文件 | 位置 | 改了什么 |
|---|---|---|
| `lib/host-chrome.js` | `NOTE_TAGS_PROP` `lib/host-chrome.js:34-39`；常量 `:41-42`；`normalizeNoteTags` `:46-68` | 标签参数定义（array<string>，描述 2–8 个）与运行时归一：数组或 `,，、;；\n` 分隔字符串 → trim、去 `#` 前缀、压空白、按小写去重、每个 ≤32 字、最多 12 个。缺省/非数组非字符串返回 `[]`（旧调用不崩）。 |
| `lib/host-chrome.js` | 各工具 schema | `video_note` `:1045`、`douyin_collection` `:1861`、`douyin_note` `:1928`、`douyin_batch` `:1970`、`save_note` `:1987`、`bili_note` `:2584`、`bili_collection` `:3208`、`bili_batch` `:3252`、`youtube_collection` `:3533` 的 `required` 均加入 `tags`。 |
| `lib/host-chrome.js` | `persistNote` / meta 归一 `:2158-2166` | 落盘 meta 统一 `tags: normalizeNoteTags(meta.tags)`，下载与 IndexedDB 同一份；`persistNote` 调用处补传 `tags`（`:1085`、`:2069`、`:2417`、`:3311`、`:7241`、`:7605`、`:7885`、`:8131`、`:8306`）。 |
| `lib/host-chrome.js` | 读取输出 `:3432-3440`、`:3479` | `note_list` 每行追加 `标签：...`；`note_get` 头部追加标签行（如有）。 |
| `sidepanel.js` | 系统提示 `sidepanel.js:29` | 新增「每次保存都必须给 tags（2–8 个标签 / 关键词 / 分类词 …）」；`folder` 说明补充分组/分类语义。 |
| `skills/bilibili-to-markdown.md`、`skills/douyin-to-markdown.md`、`skills/youtube-to-markdown.md` | 落盘步骤 | 保存示例加入 `tags`，明确不能省略或传空数组；`bili_note`/`douyin_note` 等直接落盘工具同样要传。 |

## C. 录音可靠性修复

### C1. 页面侧（`lib/page-fns.js`）

| 位置 | 改了什么 |
|---|---|
| `recordProbe` `:3335-3362` | 返回 `visible`（仅 `document.visibilityState === 'hidden'` 判隐藏；旧页面/测试桩无该字段按可见）。 |
| `recordStart` `:3433-3738` | 开录前 hidden 直接 `{__err:'page-hidden'}`（`:3441-3447`）；新增 `fail(code)` 统一失败出口（`:3500-3506`），在已改 muted/playbackRate 后的所有失败路径恢复元素状态（`autoplay-blocked` / `not-playing` / `no-capture` / `no-audio-track` / `no-recorder` / `recorder-failed`）。 |
| `recordStart` | 播放确认后与 seek 后再检查一次可见性（`:3604`、`:3640`），被切后台即 `page-hidden`。 |
| `recordStart` | seek 语义：仅显式 `seekSec≥0`（含 0）才 seek；`fromStart===true` 才回 0；回执 `fromStart` 不再要求 `fromStart===true`（`:3598-3610`、返回对象 `:3721-3731`）。 |
| `recordPoll` `:3745-3815` | 改用 `store.video`（`recordStart` 选中的元素）读取进度，fallback 才 `querySelector('video')`；返回 `visible`（`:3806`）。 |
| `recordStop` `:3817-3868` | 无 `store` 时直接返回 `missing:true`，不再把第一个 `<video>` 的 `playbackRate` 改成 1；停止后移除 `store.onEnded` 的 `ended` 监听，避免重试累积。 |

### C2. 宿主侧（`lib/host-chrome.js`）

| 位置 | 改了什么 |
|---|---|
| 错误文案映射 `:5085-5086`；`lib/errors.js:147-148`；`lib/recorder.js:180-182` | 新增 `page-hidden`、`record-seek-failed` 两个可归因错误码及「下一步」文案。 |
| `recordTabAudio` `:5122-5272` | 预算起点 `recordStarted` 改在 `recordStart` 成功之后（`:5179`）；`seekSec` 显式判断（含 0，`:5156-5164`）；seek 未就位或 fromStart 未缓冲 → 抛 `record-seek-failed`（`:5175-5178`）；轮询 `poll.visible===false` → 记 `page-hidden`（`:5197`）；`page-hidden` 整段作废并抛错（`:5232`），不再上传不可信半截。 |
| `withForegroundRecord` `:5681-5686` | 前台录音锁：`foregroundRecordQueue` 串行化「激活 + 录音」；不包直链/转写网络等待。 |
| `ensureVideoPlayable` `:5688-5721` | 真实页面以 `hasVideo` 布尔字段判断探针形状；`visible0` 为 false、`hasVideo:false`、`duration=0` 都会激活并等待（`:5695-5699`）；激活后同时要求 `duration>0 && visible`（`:5717`）。 |
| `pickDouyinTab` `:5754-5790` | 同 URL 多张页优先活动页；复用页在 `ensurePlayable` 时也要过 `ensureVideoPlayable`，失败抛可操作错误（`:5766-5774`）。 |
| 前台锁调用点 `:6069`、`:6729`、`:6812`、`:6844` | `douyin_note` 录音兜底、`transcribeDouyinOne` 录音路径、分段前探针取时长、分段每段录音都包进前台锁。 |
| 分段 `transcribeDouyinSegmented` `:6804-6918` | 段长不再 `+2`（`:6829`），采集时每段 `+2` 秒容错、合并按名义终点裁剪（`:6883-6886`）；相邻段同文本高重叠去重（`:6888-6893`）；分段水印整体判定（`:6897-6899`）；摘要/来源改称「分段录音 / 逐段」。 |
| 批量描述 `:6783-6788` 等 | 输出与 schema 说明改为「直链/转写并发；录音兜底串行占前台」「分段不提速」。 |

### C3. 测试与文档

| 文件 | 新增/调整 | 本次实跑 |
|---|---|---|
| `dev/test-notes.mjs` | `groupNotes` 用例 `:98-117`；`tags` 归一/必填约定 `:301-323`；侧栏接线静态守卫 `:422-434` | **133 通过，0 失败** |
| `dev/test-recorder.mjs` | 隐藏页拒绝与不建录音器 `:891-897`；probe visible `:916-919`；poll visible `:922-933`；显式 seekSec=0、无 state 的 recordStop、muted 锁定回执 | **201 通过，0 失败** |
| `dev/test-douyin-transcript.mjs` | schema required 含 tags `:165-167`；批量 required `:827`；分段录音/起点含 0 `:1119-1147`；seek 未就位即失败 `:1321-1337` | **392 通过，0 失败** |
| `dev/test-host.mjs` | 录音归因新增用例（185 项，原 175） | **185 通过，0 失败** |
| `dev/test-bilibili.mjs`、`dev/test-douyin-collection.mjs`、`dev/test-douyin-ocr.mjs`、`dev/test-video.mjs` | 各工具 `required` 含 `tags` 断言；`bili_note` 属性数 10 | 本次未重跑 |
| `README.md` | 功能表 `:64-65`、工具表 `:191-192`、测试清单 `:287`、总数 3771 `:366`、已知问题 `:397-398` | — |
| `docs/HANDOFF.md` | 版本与测试口径 `:13`；批量/可见性/分段修订 `:352-365`；笔记库与标签说明 `:403-405` | — |
| `dev/test-douyin-transcript.mjs` 等 | 测试数口径随 README/HANDOFF 同步（notes 133、recorder 201、transcript 392、host 185、douyin 441 …） | — |

## D. 未触及范围

- 未改 `manifest.json`、`lib/notes-store.js`（IndexedDB schema 不变，旧笔记仍可读，只是没有 tags/分组按「未分类」展示）。
- 未改 `.gitignore`；`gits/` 本次按 `decision-chain.md` D8 随提交入库（此前既未跟踪也未被忽略；后续如视为运行产物可再补忽略）。

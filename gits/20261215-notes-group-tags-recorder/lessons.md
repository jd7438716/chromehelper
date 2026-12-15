# Lessons（本次踩坑与可复用认知）

1. **Chrome 同窗口只有活动标签页能稳定解码——录音是「前台」能力，不能假设后台并行。**
   - 现象：批量/分段录音时后一个任务激活自己的页，会把前一个正在录的页挤到后台，结果是 0 字节或半截。
   - 处理：`withForegroundRecord` 串行「激活 + 录音」（`lib/host-chrome.js:5681-5686`），只让直链获取与后端转写并发；分段不再宣传提速（`docs/HANDOFF.md:352-365`）。
   - 可复用结论：做任何依赖页面媒体/渲染/焦点的能力，先问「是否要求页面可见/激活」，再把这类步骤串行化。

2. **0 字节 ≠ 音量问题。先把失败分因，再决定是否重试。**
   - 本次新增/强化归因：`page-hidden`（隐藏页/中途被切后台）、`record-seek-failed`（起点没就位）与既有 `record-unconfirmed` / `record-not-buffered` / `record-page-gone` / `empty`（`lib/recorder.js:178-191`、`lib/errors.js:146-148`）。
   - 可复用结论：静默失败要先做「状态可观测」（`visible` / `seeked` / `notBuffered` / `playingConfirmed`），否则错误文案只能猜。

3. **显式 0 是有效参数，不能用 `||` / `> 0` 吞掉。**
   - `seekSec=0` 必须触发 seek 到 0（`lib/page-fns.js:3598-3610`、`lib/host-chrome.js:5156-5164`），否则分段首段会沿用当前位置，时间轴整体错位。

4. **预算计时从「真正开始录」起算。**
   - `recordStarted` 移到 `recordStart` 成功之后（`lib/host-chrome.js:5129`、`:5179`），避免 seek/等缓冲吃掉 `maxSeconds`；秒数统计同源。

5. **录音器是元素级的：读进度、停录、复原都必须用同一个 `<video>`。**
   - `recordPoll` 改读 `store.video`（`lib/page-fns.js:3745-3815`）；`recordStop` 无 state 时不碰页面并移除 `ended` 监听（`lib/page-fns.js:3817-3868`）；`recordStart` 失败统一 `fail()` 复原 muted/playbackRate/paused（`:3500-3506`）。
   - 旧逻辑「取第一个 `<video>`」在多 `<video>` 页面上会误改用户正在看的播放器，也会让「到片尾即停」判断失效。

6. **旧页面/测试替身要向后兼容：新增观测字段不能改变既有归因。**
   - 探针无 `visibilityState` 时按可见（`lib/page-fns.js:3337-3340`）；宿主以 `hasVideo` 是否为布尔值判断「真实探针形状」，避免把测试替身强行激活（`lib/host-chrome.js:5688-5696`）。

7. **schema 强约束与运行时容错可以并存：required 管模型，归一化管旧调用。**
   - `tags` 在 schema 层必填，但 `normalizeNoteTags` 对缺省/非法输入返回 `[]`（`lib/host-chrome.js:46-68`）；下载 meta 与 IndexedDB 用同一份归一结果（`:2165`），避免「下载写一套、库里存另一套」。

8. **UI 新交互需要运行时验证，静态守卫只证明接线存在。**
   - 本次为笔记库分组/多选/批量下载写了静态接线守卫（`dev/test-notes.mjs:422-434`），但这不能证明折叠、checkbox indeterminate、批量下载提示在真实侧栏中表现正确。**下次同类改动必须在 Chrome 侧栏里实际点一遍并截图。**（本次未做，见 tech-debt.md）

9. **测试计数与文档同源：改行为时同步 README / HANDOFF 的项数与措辞，否则下一位维护者会按错的数字判断全绿。**
   - 本次同步：3771 项总数、notes 133、recorder 201、transcript 392、host 185（`README.md:287`、`:366`；`docs/HANDOFF.md:13`、`:41`）。

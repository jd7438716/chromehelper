# 本地开发与测试环境

这份文档记录**跑测试需要的东西**和**容易踩的坑**。产品使用的说明在 [README](../README.md)。

## 1. 密钥只放两个地方

| 用途 | 放哪 | 会不会进 git |
|---|---|---|
| 日常使用扩展 | 侧栏 **⚙ → DeepSeek API Key** → 存进 `chrome.storage.local` | 不会（在浏览器 profile 里） |
| 跑测试脚本 | 仓库根 `.env` 的 `DEEPSEEK_API_KEY`，或进程环境变量 | 不会（`.gitignore` 已忽略） |

**产品代码里没有任何密钥**，也不读任何文件。测试脚本通过 `dev/load-env.mjs` 读 `.env`，只塞进 `process.env`，不打印、不写日志。

首次准备：

```powershell
Copy-Item .env.example .env
# 编辑 .env：DEEPSEEK_API_KEY=sk-你的key
```

### 注意事项

1. **`chrome.storage.local` 不加密**。同机任何能读你用户目录的程序都能拿到，所以建议去 platform.deepseek.com 建**限额子 key**（设月度额度），别用主 key。
2. **换 key 要改两处**：`.env`（给测试脚本）和**扩展设置**（给产品用）。两边存的是不同副本，只改一处会出现"测试能跑、点开侧栏 401"或反过来。
3. `.env` 永远不进 git；`.env.example` 是模板，可以提交。
4. 仓库自带 pre-commit 扫描，暂存内容里出现 `sk-` 长串会直接拒绝提交：

   ```bash
   git config core.hooksPath dev/git-hooks   # 每个 clone 都要做一次
   ```

   原因是 `.gitignore` 只能挡住"整个文件"，挡不住"源码里硬编码一行 key"。

## 2. 三层验证

| 层 | 命令 / 入口 | 依赖 | 覆盖范围 |
|---|---|---|---|
| 纯逻辑单测 | `node dev/test-compact.mjs`<br>`node dev/test-skills.mjs`<br>`node dev/test-sessions.mjs`<br>`node dev/test-agent.mjs`<br>`node dev/test-host.mjs` | 无 | 压缩切点、Skill 解析、会话导出/搜索/用量、agent 循环、门禁与快照合并 |
| 页面能力 | 浏览器打开 `http://127.0.0.1:8099/dev/fixtures/dom-test.html` | preview 服务器 | DOM 穿透、id 稳定性、序列化执行、逐帧扫描、双击/拖拽/手势/键盘/选区事件序列（57 项） |
| UI + 运行时 | `http://127.0.0.1:8099/dev/preview.html?key=…` | preview 服务器 | 侧栏 UI、agent 循环（chrome.* 被 stub） |
| **真浏览器 E2E（跨域 frame）** | `node dev/e2e-frames.mjs 9333` | Edge 实例 + preview 服务器 | 跨域 / 二级跨域 iframe 的读、点、输入，id→frame 路由，审批门禁（33 项，不花钱） |
| **真浏览器 E2E（跨窗口）** | `node dev/e2e-windows.mjs 9333` | Edge 实例 + preview 服务器 | 多窗口列表、跨窗口切目标、后台接管不抢焦点、指定窗口开页（17 项，不花钱） |
| **真浏览器 E2E（模型）** | `node dev/e2e-edge.mjs 9333` | Edge 实例 + `.env` + preview 服务器 | 扩展真实装载、真实模型对话、真实页面操作、无未捕获异常、会话导出/搜索/用量、双击/拖拽/手势/键盘/选区直驱（40 项） |

preview 服务器：`node dev/serve.mjs`（监听 8099）。

## 3. 真浏览器 E2E：启动与清理

**先 build，再起一个独立 Edge，然后让脚本自己把扩展装进去。**

```powershell
node dev/build.mjs
powershell -File dev/start-edge.ps1 -Fresh    # 打印 pid 与端口，默认 9333
node dev/e2e-frames.mjs 9333                  # 跨域 iframe：不调模型，33 项
node dev/e2e-windows.mjs 9333                 # 跨窗口：不调模型，17 项
node dev/e2e-edge.mjs 9333                    # 模型端到端：40 项，会真实调 DeepSeek
taskkill /PID <pid> /T /F                     # 用完关掉
```

**为什么不再用 `--load-extension`**：Chrome 158 已移除；Edge 158 名义上还有，但复用 profile 时会把扩展标成「已阻止」（`ERR_BLOCKED_BY_CLIENT`），脚本看到的症状是「扩展装了但被浏览器阻止运行」。现在改成启动时只开调试端口，扩展由脚本通过 CDP 的 `Extensions.loadUnpacked` 装载 —— 幂等、可重复、不依赖 profile 历史状态（见 `dev/ext-id.mjs`）。

E2E 的判断依据是**目标页面自己记录的操作日志**（`dev/fixtures/tab-a.html` 里"被写入/被点击"会自增），不是模型的自述。

`dev/e2e-frames.mjs` 用的是 `dev/fixtures/frames.html`：

- 主页面跑在 `127.0.0.1:8099`，跨域 iframe 指向 **`localhost:8099`** —— 同一个服务、不同 host 就是不同 origin，不用起第二个端口
- 跨域 iframe 里再嵌一层 `127.0.0.1` 的二级跨域，验证"帧套帧"也能覆盖
- 另有一个 `sandbox`（不开 allow-scripts）的框架，专门验"某个 frame 注入不可用也不能拖垮整体"
- 跨域里的操作结果由子页面 `postMessage` 冒泡到顶层日志，E2E 只读顶层页面就能判定

## 4. 排查清单

| 现象 | 原因 |
|---|---|
| `✗ 缺少 DEEPSEEK_API_KEY` | `.env` 没填，或填的是占位符 |
| `e2e` 卡在「运行中…」 | 多半是弹了审批卡没人点；看侧栏里的 notice 文本 |
| 扩展装了但被浏览器阻止运行 | profile 状态坏了（`ERR_BLOCKED_BY_CLIENT`）：`start-edge.ps1 -Fresh` 重来，或手动删掉 profile 目录 |
| 找不到扩展 id | SW 休眠属正常，脚本会用 `Extensions.loadUnpacked` 兜底；两个都失败才是真问题（Edge 没起 / 端口不对 / dist 没 build） |
| 页面 `ERR_FILE_NOT_FOUND` | 拿 Chrome 内置扩展的 id 当成了我们的 |
| `Unable to connect` / `/json/version` 404 | 那个端口不是 DevTools 端口 |

## 5. 远程调试：为什么用 Edge 不用 Chrome

| | Chrome 158 | Edge 158 |
|---|---|---|
| `/json/*` HTTP 接口 | 全 404 | 正常 |
| WebSocket 握手 | `403 Rejected … use --remote-allow-origins` | 允许 |
| `--load-extension` | 已移除 | 名义可用，复用 profile 时会变「已阻止」→ **别用** |
| CDP `Extensions.loadUnpacked` | 需 `--enable-unsafe-extension-debugging` | 直接可用 |

Chrome 的 `chrome://inspect` 开关只启动服务器，仍拒绝所有 origin；要对主浏览器开放必须加 `--remote-allow-origins=*` —— **不要这么做**，那等于把整个浏览器（含全部登录态）开放给本机任意程序。

探测脚本：`dev/ext-id.mjs`（取扩展 id + 确认扩展页真能用）、`dev/probe-ext-state.mjs`（只看当前端口上扩展是「能用」还是「被阻止」）、`dev/probe-cdp3.mjs`（枚举本机 chrome/edge 的调试端口）、`dev/attach.mjs`（连上后列 target 并试跑脚本）。

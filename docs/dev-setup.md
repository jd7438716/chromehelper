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
| 纯逻辑单测 | `node dev/test-compact.mjs`<br>`node dev/test-skills.mjs`<br>`node dev/test-mcp.mjs` | 无 | 压缩切点、Skill 解析、MCP 客户端 |
| 页面能力 | 浏览器打开 `http://127.0.0.1:8099/dev/fixtures/dom-test.html` | preview 服务器 | DOM 穿透、id 稳定性、序列化执行（20 项） |
| UI + 运行时 | `http://127.0.0.1:8099/dev/preview.html?key=…` | preview 服务器 | 侧栏 UI、agent 循环（chrome.* 被 stub） |
| **真浏览器 E2E** | `node dev/e2e-edge.mjs 9333` | Edge 实例 + `.env` + preview 服务器 | 扩展真实装载、真实模型对话、真实页面操作（12 项） |

preview 服务器：`node dev/serve.mjs`（监听 8099）。

## 3. 真浏览器 E2E：启动与清理

Chrome 158 已移除 `--load-extension`，所以用**独立 Edge 实例**（独立 profile，不碰你日常浏览器）。

```powershell
$edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
$dist = "D:\xiaozhai.dev\chrome-extension-helper\dist"
Start-Process $edge -ArgumentList @(
  "--user-data-dir=$env:TEMP\dsh-edge-ext",
  "--remote-debugging-port=9333",
  "--load-extension=$dist",
  "--disable-extensions-except=$dist",
  "--no-first-run","--no-default-browser-check","--window-size=520,900","about:blank"
)

node dev/e2e-edge.mjs 9333          # 跑完会打印 12 项断言

taskkill /PID <pid> /T /F           # 用完关掉
```

E2E 的判断依据是**目标页面自己记录的操作日志**（`dev/fixtures/tab-a.html` 里"被写入/被点击"会自增），不是模型的自述。

## 4. 排查清单

| 现象 | 原因 |
|---|---|
| `✗ 缺少 DEEPSEEK_API_KEY` | `.env` 没填，或填的是占位符 |
| `e2e` 卡在「运行中…」 | 多半是弹了审批卡没人点；看侧栏里的 notice 文本 |
| `node dev/e2e-edge.mjs` 报 target 未出现 | Edge 没起、端口不是 9333、或 `dist/` 没先 `node dev/build.mjs` |
| 页面 `ERR_FILE_NOT_FOUND` | 拿 Chrome 内置扩展的 id 当成了我们的 |
| `Unable to connect` / `/json/version` 404 | 那个端口不是 DevTools 端口 |

## 5. 远程调试：为什么用 Edge 不用 Chrome

| | Chrome 158 | Edge 158 |
|---|---|---|
| `/json/*` HTTP 接口 | 全 404 | 正常 |
| WebSocket 握手 | `403 Rejected … use --remote-allow-origins` | 允许 |
| `--load-extension` | 已移除 | 仍支持 |

Chrome 的 `chrome://inspect` 开关只启动服务器，仍拒绝所有 origin；要对主浏览器开放必须加 `--remote-allow-origins=*` —— **不要这么做**，那等于把整个浏览器（含全部登录态）开放给本机任意程序。

探测脚本：`dev/probe-cdp3.mjs`（枚举本机 chrome/edge 的调试端口）、`dev/attach.mjs`（连上后列 target 并试跑脚本）。

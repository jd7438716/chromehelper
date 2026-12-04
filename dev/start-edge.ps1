# dev/start-edge.ps1 — 起一个独立的 Edge 实例给 E2E 用（不碰日常浏览器）
#
# 用法：
#   powershell -File dev/start-edge.ps1            # 用默认 profile（%TEMP%\dsh-e2e-profile）
#   powershell -File dev/start-edge.ps1 -Port 9333 -Fresh
#
# 为什么不带 --load-extension：Edge 158 上这个开关**不可靠**，复用 profile 时扩展会被
# 浏览器标记为「已阻止」（ERR_BLOCKED_BY_CLIENT）。改成只开调试端口，扩展由 E2E 脚本
# 通过 CDP 的 Extensions.loadUnpacked 装载（幂等，见 dev/ext-id.mjs）。
param(
  [int]$Port = 9333,
  [string]$Profile = "$env:TEMP\dsh-e2e-profile",
  [switch]$Fresh
)

$edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
if (-not (Test-Path $edge)) { $edge = "C:\Program Files\Microsoft\Edge\Application\msedge.exe" }
if (-not (Test-Path $edge)) { Write-Error "找不到 msedge.exe，请手动改路径"; exit 1 }

if ($Fresh) {
  # 先关掉还在用这个 profile 的 Edge。必须确认它们真的退干净，否则目录删一半、新实例起不来
  for ($i = 0; $i -lt 20; $i++) {
    $alive = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
      Where-Object { $_.CommandLine -and $_.CommandLine -like "*$Profile*" }
    if (-not $alive) { break }
    $alive | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 500
  }
  Start-Sleep -Milliseconds 800
  if (Test-Path $Profile) {
    Write-Host "删除旧 profile: $Profile"
    Remove-Item -Recurse -Force $Profile -ErrorAction SilentlyContinue
  }
}

$p = Start-Process $edge -PassThru -ArgumentList @(
  "--user-data-dir=$Profile",
  "--remote-debugging-port=$Port",
  "--no-first-run",
  "--no-default-browser-check",
  "--window-size=520,900",
  "about:blank"
)

# 冷启动（新建 profile）可能要十几秒，轮询而不是死等固定秒数
$ready = $null
for ($i = 0; $i -lt 25; $i++) {
  Start-Sleep -Milliseconds 800
  try { $ready = Invoke-RestMethod "http://127.0.0.1:$Port/json/version" -TimeoutSec 2; break } catch { }
}

if (-not $ready) {
  Write-Warning "调试端口 $Port 没起来。pid=$($p.Id)；重试时可加 -Fresh，或看上面进程是否还在。"
  exit 1
}

Write-Host "Edge 已起: $($ready.Browser)  pid=$($p.Id)"
Write-Host "调试端口: http://127.0.0.1:$Port"
Write-Host ""
Write-Host "下一步："
Write-Host "  node dev/e2e-frames.mjs $Port    # 跨域 iframe（不调模型，免费）"
Write-Host "  node dev/e2e-edge.mjs $Port      # 模型端到端（会真实调 DeepSeek）"
Write-Host ""
Write-Host "收尾：taskkill /PID $($p.Id) /T /F"

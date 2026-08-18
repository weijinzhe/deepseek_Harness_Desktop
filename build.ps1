# build.ps1 — 打包 DeepSeek Harness Desktop（NSIS 安装程序 + 便携版）
# 用法:  pwsh -File build.ps1
$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)

# 缓存目录重定向到项目内（沙箱/离线环境友好；普通环境也可用）
$env:npm_config_cache = Join-Path (Get-Location) ".npm-cache"
$env:ELECTRON_CACHE = Join-Path (Get-Location) ".electron-cache"
$env:electron_config_cache = Join-Path (Get-Location) ".electron-cache"
$env:ELECTRON_BUILDER_CACHE = Join-Path (Get-Location) ".electron-builder-cache"
$env:npm_config_update_notifier = "false"

if (-not (Test-Path "node_modules\electron")) {
    Write-Host "==> 安装依赖…"
    & npm.cmd install --no-audit --no-fund --no-update-notifier
    if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
}

Write-Host "==> 打包 Windows 安装程序 + 便携版…"
& npx.cmd electron-builder --win
if ($LASTEXITCODE -ne 0) { throw "electron-builder failed" }

Write-Host "==> 完成。产物在 dist/ 目录："
Get-ChildItem "dist" -File | Select-Object Name, @{n="SizeMB"; e={[math]::Round($_.Length/1MB,1)}}

<#
.SYNOPSIS
    把 trillion-context（billion-context 的分支）装成 Codex 桌面版插件。

.DESCRIPTION
    做四件事：
      1. 确保 trillion CLI 可用（插件的 MCP server 需要 dist/mcp.js）
      2. 把上游仓库注册成 Git marketplace —— 这是"有更新"检测的关键：
         只有 Git 源有版本推进语义，local / npm 源的版本号恒为 null
      3. 安装插件本身
      4. 打开 features.enable_mcp_apps（渲染 MCP App 组件用）

    安装后需要重启 Codex。

.EXAMPLE
    .\install.ps1
    .\install.ps1 -SkipCli   # 已经装好 trillion CLI 时
#>

[CmdletBinding()]
param(
    # 跳过 trillion CLI 的安装检查
    [switch]$SkipCli,
    # 只打印将要执行的操作，不真的执行
    [switch]$WhatIfOnly
)

$ErrorActionPreference = "Stop"

function Write-Step { param([string]$Message) Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok   { param([string]$Message) Write-Host "    $Message" -ForegroundColor Green }
function Write-Warn2{ param([string]$Message) Write-Host "    $Message" -ForegroundColor Yellow }

# ---------------------------------------------------------------- codex 可执行文件
function Resolve-Codex {
    $cmd = Get-Command codex -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    # 桌面版把 codex.exe 放在 AppData 下，不一定在 PATH
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA "OpenAI\Codex\bin"),
        (Join-Path $env:LOCALAPPDATA "Programs\codex")
    )
    foreach ($dir in $candidates) {
        if (-not (Test-Path $dir)) { continue }
        $hit = Get-ChildItem -Path $dir -Filter "codex.exe" -Recurse -ErrorAction SilentlyContinue |
               Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($hit) { return $hit.FullName }
    }
    return $null
}

function Invoke-Codex {
    param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Args)
    $global:CodexBin = Resolve-Codex
    if (-not $global:CodexBin) {
        throw "找不到 codex 可执行文件。请确认已安装 Codex 桌面版或 codex CLI。"
    }
    & $global:CodexBin @Args
    if ($LASTEXITCODE -ne 0) {
        throw "codex $($Args -join ' ') 退出码 $LASTEXITCODE"
    }
}

# ---------------------------------------------------------------- 1. trillion CLI
if (-not $SkipCli) {
    Write-Step "检查 trillion CLI"
    $bili = Get-Command trillion -ErrorAction SilentlyContinue
    if ($bili) {
        Write-Ok "已安装：$($bili.Source)"
    } else {
        Write-Warn2 "未找到 trillion，正在安装 npm 包 @mochi-fish/trillion-context…"
        if (-not $WhatIfOnly) {
            npm install -g @mochi-fish/trillion-context
            if ($LASTEXITCODE -ne 0) {
                throw "npm install -g @mochi-fish/trillion-context 失败"
            }
        }
    }
}

# ---------------------------------------------------------------- 2. marketplace
# 必须用 Git 源：只有 Git marketplace 才有版本推进语义，Codex 会把它识别成
# sourceType=git，并在后台自动拉取上游更新（plugins-marketplace-auto-upgrade）。
# local / npm 源的 PluginSummary.version 恒为 null，插件页面永远看不到"有更新"。
Write-Step "注册 Git marketplace（更新检测依赖它）"
$repo = "mochi-fish/trillion-context"
$codexBin = Resolve-Codex
if (-not $codexBin) {
    throw "找不到 codex 可执行文件。请确认已安装 Codex 桌面版或 codex CLI。"
}
$existing = & $codexBin plugin marketplace list 2>&1 | Out-String
# trillion-context 的 marketplace 和插件沿用了上游的名字 billion-context（Codex 里已装的
# 照旧认得），所以不能按名字判断「已注册」：上游 ranxianglei/billion-context 注册的也叫这个名字。
# 按仓库地址认我们的；名字被上游占着时停下，让用户先移除上游的 marketplace。
if ($existing -match [regex]::Escape($repo)) {
    Write-Ok "marketplace 已存在"
} elseif ($existing -match "billion-context") {
    throw "已注册的 billion-context marketplace 不是 $repo（多半是上游 ranxianglei/billion-context），和本插件同名。先执行 codex plugin marketplace remove billion-context，再重跑本脚本。"
} else {
    if (-not $WhatIfOnly) {
        Invoke-Codex plugin marketplace add $repo
    }
    Write-Ok "已注册 $repo"
}

# ---------------------------------------------------------------- 3. 安装插件
Write-Step "安装插件"
if (-not $WhatIfOnly) {
    Invoke-Codex plugin add "billion-context@billion-context"
}
Write-Ok "已安装 trillion-context 插件"

# ---------------------------------------------------------------- 4. MCP Apps
Write-Step "开启 features.enable_mcp_apps"
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }
$config = Join-Path $codexHome "config.toml"
if (Test-Path $config) {
    # 读写都走 .NET API 而不是 Get/Set-Content：PS 5.1 的 Get-Content 默认按
    # ANSI/GBK 解码，会把 config.toml 里的非 ASCII（如中文注释）读成乱码再原样
    # 写回；Set-Content -Encoding UTF8 在 5.1 又会加 BOM（已有 BOM 时变双 BOM）。
    # .NET 这对 API 恒定 UTF-8、不加 BOM、跨版本行为一致。
    $text = [System.IO.File]::ReadAllText($config)
    if ($text -notmatch "(?m)^\s*enable_mcp_apps\s*=") {
        if (-not $WhatIfOnly) {
            # 追加到 [features] 段；没有该段就新建一个
            if ($text -match "(?m)^\[features\]") {
                $text = $text -replace "(?m)^(\[features\]\r?\n)", "`$1enable_mcp_apps = true`n"
            } else {
                $text = $text.TrimEnd() + "`n`n[features]`nenable_mcp_apps = true`n"
            }
            [System.IO.File]::WriteAllText($config, $text, [System.Text.UTF8Encoding]::new($false))
        }
        Write-Ok "已开启"
    } else {
        Write-Ok "已开启"
    }
} else {
    Write-Warn2 "找不到 $config，跳过"
}

Write-Host ""
Write-Host "安装完成。" -ForegroundColor Green
Write-Host ""
Write-Host "接下来：" -ForegroundColor Cyan
Write-Host "  1. 重启 Codex 桌面版"
Write-Host "  2. 打开 插件 页面，确认列表里能看到 trillion-context"
Write-Host "  3. 在对话里说「查看上下文压缩状态」即可调用 acp_status 工具"
Write-Host ""
Write-Host "更新检测：Codex 会自动拉取上游 Git marketplace 的新提交。" -ForegroundColor Cyan
Write-Host "上游发新版本后，插件页面会显示新版本号，点更新即可。"
Write-Host ""
Write-Host "注意：压缩功能本身还需要 trillion 代理在跑（trillion start），" -ForegroundColor Yellow
Write-Host "      或者用 'trillion codex' 启动 Codex 以便代理与客户端同时运行。"

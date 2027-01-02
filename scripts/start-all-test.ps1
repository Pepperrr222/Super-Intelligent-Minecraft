param(
    [switch]$Check,
    [switch]$NoGame,
    [switch]$NoAutoJoin
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
$OutputEncoding = [System.Text.UTF8Encoding]::new()

$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot

function Test-TcpPort([string]$HostName, [int]$Port, [int]$TimeoutMs = 400) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect($HostName, $Port, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) { return $false }
        $client.EndConnect($async)
        return $true
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Find-PrismLauncher {
    $candidates = @(
        'D:\Programs\PrismLauncher\prismlauncher.exe',
        (Join-Path $env:LOCALAPPDATA 'Programs\PrismLauncher\prismlauncher.exe'),
        (Join-Path $env:ProgramFiles 'PrismLauncher\prismlauncher.exe'),
        'D:\Games\PrismLauncher\prismlauncher.exe',
        'C:\PrismLauncher\prismlauncher.exe'
    )
    $cmd = Get-Command prismlauncher -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { $candidates = @($cmd.Source) + $candidates }
    foreach ($p in $candidates) {
        if ($p -and (Test-Path -LiteralPath $p)) { return $p }
    }
    return $null
}

function Find-Vanilla1211Instance {
    $roots = @(
        (Join-Path $env:APPDATA 'PrismLauncher\instances'),
        (Join-Path $env:LOCALAPPDATA 'PrismLauncher\instances'),
        'D:\Games\PrismLauncher\instances'
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }

    $fallback = $null
    foreach ($root in $roots) {
        foreach ($dir in Get-ChildItem -LiteralPath $root -Directory) {
            $packPath = Join-Path $dir.FullName 'mmc-pack.json'
            if (-not (Test-Path -LiteralPath $packPath)) { continue }
            try {
                $pack = Get-Content -LiteralPath $packPath -Raw -Encoding UTF8 | ConvertFrom-Json
                $uids = @($pack.components | ForEach-Object { [string]$_.uid })
                $mc = $pack.components | Where-Object { $_.uid -eq 'net.minecraft' } | Select-Object -First 1
                if (-not $mc -or [string]$mc.version -ne '1.21.1') { continue }
                $hasLoader = ($uids | Where-Object { $_ -match 'forge|fabric|quilt|liteloader' }).Count -gt 0
                if (-not $hasLoader) { return $dir.Name }
                if (-not $fallback) { $fallback = $dir.Name }
            } catch {}
        }
    }
    return $fallback
}

try {
    # 1. Load optional per-machine override (.launcher.local.json)
    $launcherCfgPath = Join-Path $projectRoot '.launcher.local.json'
    $launcherCfg = if (Test-Path -LiteralPath $launcherCfgPath) {
        Get-Content -LiteralPath $launcherCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } else {
        $null
    }

    $serverDir = if ($launcherCfg -and $launcherCfg.serverDir) { [string]$launcherCfg.serverDir } else { 'D:\Games\MinecraftServers\1.21.1 Vanila' }
    $serverJar = if ($launcherCfg -and $launcherCfg.serverJar) { [string]$launcherCfg.serverJar } else { 'server.jar' }
    $serverJvmArgs = if ($launcherCfg -and $launcherCfg.serverJvmArgs) { [string]$launcherCfg.serverJvmArgs } else { '-Xmx2G -Xms1G' }
    $prismExe = if ($launcherCfg -and $launcherCfg.prismExe) { [string]$launcherCfg.prismExe } else { Find-PrismLauncher }
    $prismInstance = if ($launcherCfg -and $launcherCfg.prismInstance) { [string]$launcherCfg.prismInstance } else { Find-Vanilla1211Instance }
    $autoJoin = if ($NoAutoJoin) { $false } elseif ($launcherCfg -and $null -ne $launcherCfg.autoJoinServer) { [bool]$launcherCfg.autoJoinServer } else { $true }

    # 2. Read companion config for target host/port/owner
    $companionCfgPath = Join-Path $projectRoot '.companion.local.json'
    if (-not (Test-Path -LiteralPath $companionCfgPath)) {
        throw '找不到 .companion.local.json，请先运行一次 scripts\launchers\启动AI伙伴.cmd 完成基础配置。'
    }
    $companionCfg = Get-Content -LiteralPath $companionCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $serverHost = if ($companionCfg.host) { [string]$companionCfg.host } else { '127.0.0.1' }
    $serverPort = [int]$companionCfg.port
    $diagPort = 4318

    # 3. Validate tools & paths
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $nodeCmd) { throw '找不到 Node.js（需要 Node.js 22+）。' }
    $nodePath = $nodeCmd.Source
    $javaCmd = Get-Command java.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $javaCmd) { throw '找不到 Java（启动 server.jar 需要 Java 21+）。' }

    $serverJarPath = Join-Path $serverDir $serverJar
    if (-not (Test-Path -LiteralPath $serverJarPath)) {
        throw "找不到本地 Minecraft 服务器文件：$serverJarPath（可在 .launcher.local.json 中覆盖 serverDir/serverJar）。"
    }
    if (-not $NoGame) {
        if (-not $prismExe -or -not (Test-Path -LiteralPath $prismExe)) {
            throw '找不到 PrismLauncher（可在 .launcher.local.json 中设置 prismExe）。'
        }
        if (-not $prismInstance) {
            throw '在 PrismLauncher 中未找到 Minecraft 1.21.1 实例（可在 .launcher.local.json 中设置 prismInstance）。'
        }
    }

    # 4. Pre-compile SIM once & verify prompt approval
    $compiler = Join-Path $projectRoot 'node_modules\typescript\bin\tsc'
    if (-not (Test-Path -LiteralPath $compiler)) {
        throw '项目依赖尚未安装，请先运行 pnpm install --frozen-lockfile。'
    }
    Write-Host '[1/4] 正在编译 SIM 项目并核对大脑审批状态...' -ForegroundColor Cyan
    & $nodePath $compiler
    if ($LASTEXITCODE -ne 0) { throw 'TypeScript 编译失败，请检查上方错误。' }

    $approvalCheck = & $nodePath -e "import('./dist/src/agent-brain.js').then(async ({brainPromptManifest}) => { const {loadPromptApproval} = await import('./dist/src/prompt-approval.js'); const m = brainPromptManifest(); const a = loadPromptApproval(); console.log(m.version + ':' + (m.hash === a ? 'OK' : 'MISMATCH')); if (m.hash !== a) process.exit(2); })"
    if ($LASTEXITCODE -ne 0) {
        throw "大脑提示词审批状态未匹配（$approvalCheck），请先完成提示词审阅确认。"
    }
    Write-Host "      编译完成，大脑版本：$approvalCheck" -ForegroundColor Green

    if ($Check) {
        Write-Host ''
        Write-Host '=== 一键启动环境体检通过（-Check 模式，未拉起进程）===' -ForegroundColor Green
        Write-Host "  本地服务器：$serverJarPath (目标 ${serverHost}:${serverPort})"
        Write-Host "  AI 伙伴   ：$($companionCfg.username) (授权玩家：$($companionCfg.owners)，诊断台：http://127.0.0.1:$diagPort)"
        if (-not $NoGame) {
            $joinHint = if ($autoJoin) { "并自动直连 ${serverHost}:${serverPort}" } else { '仅打开主界面' }
            Write-Host "  原版游戏  ：$prismExe --launch `"$prismInstance`" ($joinHint)"
        }
        exit 0
    }

    # 5. Start Minecraft 1.21.1 Server (skip if port already listening)
    if (Test-TcpPort $serverHost $serverPort) {
        Write-Host "[2/4] 检测到本地服务器已在 ${serverHost}:${serverPort} 运行，跳过重复开服。" -ForegroundColor Yellow
    } else {
        Write-Host "[2/4] 正在启动本地 Minecraft 1.21.1 服务器..." -ForegroundColor Cyan
        $serverCmd = "title SIM-MC-1.21.1服务器 && cd /d `"$serverDir`" && java $serverJvmArgs -jar `"$serverJar`" nogui"
        Start-Process -FilePath 'cmd.exe' -ArgumentList '/k', $serverCmd -WorkingDirectory $serverDir | Out-Null

        Write-Host "      等待服务器就绪（监听 ${serverHost}:${serverPort}）..." -NoNewline
        $deadline = (Get-Date).AddSeconds(90)
        $ready = $false
        while ((Get-Date) -lt $deadline) {
            if (Test-TcpPort $serverHost $serverPort) {
                $ready = $true
                break
            }
            Write-Host '.' -NoNewline
            Start-Sleep -Milliseconds 500
        }
        Write-Host ''
        if (-not $ready) {
            throw "等待本地服务器监听 ${serverHost}:${serverPort} 超时（90 秒），请查看服务器窗口日志。"
        }
        Start-Sleep -Seconds 1
        Write-Host "      本地服务器已就绪（${serverHost}:${serverPort}）！" -ForegroundColor Green
    }

    # 6. Start AI Companion V2 in dedicated console window
    if (Test-TcpPort '127.0.0.1' $diagPort) {
        Write-Host "[3/4] 检测到 AI 伙伴诊断台（端口 $diagPort）已在运行，跳过重复启动伙伴。" -ForegroundColor Yellow
    } else {
        Write-Host '[3/4] 正在启动 AI 伙伴 V2（独立窗口）...' -ForegroundColor Cyan
        $companionScript = Join-Path $projectRoot 'scripts\start-companion.ps1'
        $companionCmd = "title SIM-AI伙伴V2 && set SIM_AGENT_MODE=v2 && cd /d `"$projectRoot`" && powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$companionScript`" -SkipBuild"
        Start-Process -FilePath 'cmd.exe' -ArgumentList '/k', $companionCmd -WorkingDirectory $projectRoot | Out-Null
        Start-Sleep -Seconds 2
        Write-Host "      AI 伙伴已启动（实时诊断台：http://127.0.0.1:$diagPort）" -ForegroundColor Green
    }

    # 7. Launch Minecraft 1.21.1 Vanilla via PrismLauncher
    if ($NoGame) {
        Write-Host '[4/4] 已跳过游戏客户端启动（-NoGame）。' -ForegroundColor Yellow
    } else {
        $prismArgs = @('--launch', $prismInstance)
        if ($autoJoin) {
            $prismArgs += @('--server', "${serverHost}:${serverPort}")
        }
        Write-Host "[4/4] 正在通过 PrismLauncher 启动原版 1.21.1（实例：$prismInstance）..." -ForegroundColor Cyan
        Start-Process -FilePath $prismExe -ArgumentList $prismArgs | Out-Null
        Write-Host "      原版游戏启动中$(if ($autoJoin) { "，进入后将自动直连 ${serverHost}:${serverPort}" } else { '' })！" -ForegroundColor Green
    }

    Write-Host ''
    Write-Host '============================================================' -ForegroundColor Green
    Write-Host '  SIM 一键测试环境已全部拉起！' -ForegroundColor Green
    Write-Host "  1. 服务器窗口：SIM-MC-1.21.1服务器（结束游戏时在里面输入 stop 存档关闭）"
    Write-Host "  2. 伙伴窗口  ：SIM-AI伙伴V2（实时诊断台 http://127.0.0.1:$diagPort）"
    Write-Host "  3. 游戏客户端：PrismLauncher 实例 `"$prismInstance`"（按 T 聊天直接对伙伴发指令）"
    Write-Host '============================================================' -ForegroundColor Green
    exit 0
} catch {
    Write-Host ''
    Write-Host "一键启动失败：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

<#
.SYNOPSIS
    一键启动 Remote ComfyUI 三件套：ComfyUI -> Gateway -> Windows 管理页。

.DESCRIPTION
    按顺序启动并等待各自就绪；已经在运行的服务会被复用，不会重复启动。
    ComfyUI 始终以 loopback (127.0.0.1) 启动，Gateway 才对外，管理页仅本机可见。
    日志写入 <DataDir>\logs\，进程记录写入 <DataDir>\logs\services.json。

.PARAMETER Stop
    停止上一次 start-all.ps1 启动的进程（按 services.json 记录）。

.EXAMPLE
    .\scripts\start-all.ps1

.EXAMPLE
    .\scripts\start-all.ps1 -ComfyUiDir "E:\ComfyUI_windows_portable"

.EXAMPLE
    .\scripts\start-all.ps1 -NoComfyUI -NoBrowser

.EXAMPLE
    .\scripts\start-all.ps1 -Stop
#>
[CmdletBinding()]
param(
    [string]$ProjectRoot = "",
    [string]$PythonExe = "",
    [string]$ComfyUiDir = "D:\AI\ComfyUI_windows_portable_nvidia\ComfyUI_windows_portable",
    [string]$ComfyUiUrl = "http://127.0.0.1:8188",
    [string]$PublicHost = "0.0.0.0",
    [int]$PublicPort = 3000,
    [int]$AdminPort = 3001,
    [string]$DataDir = "",
    [int]$StartupTimeoutSec = 300,
    [switch]$NoComfyUI,
    [switch]$NoBrowser,
    [switch]$Stop
)

$ErrorActionPreference = "Stop"

# 管理页与 ComfyUI 上游都只允许 loopback；只有 Gateway 对外。
$adminHost = "127.0.0.1"

function Write-Step {
    param([string]$Text)
    Write-Host ""
    Write-Host "== $Text" -ForegroundColor Cyan
}

function Write-Detail {
    param([string]$Text, [string]$Color = "Green")
    Write-Host "   $Text" -ForegroundColor $Color
}

function Test-HttpReady {
    param([string]$Url, [int]$TimeoutSec = 3)
    # 本机探活不使用环境代理；HttpWebRequest 也会为 HTTPS 正确协商 TLS。
    $response = $null
    try {
        $request = [System.Net.HttpWebRequest]::Create($Url)
        $request.Proxy = $null
        $request.Timeout = $TimeoutSec * 1000
        $request.ReadWriteTimeout = $TimeoutSec * 1000
        $request.AllowAutoRedirect = $false
        $response = $request.GetResponse()
        $status = [int]$response.StatusCode
        return ($status -ge 200 -and $status -lt 300)
    } catch {
        $exception = $_.Exception
        while ($null -ne $exception) {
            if ($exception -is [System.Net.WebException] -and $null -ne $exception.Response) {
                $exception.Response.Close()
                break
            }
            $exception = $exception.InnerException
        }
        return $false
    } finally {
        if ($null -ne $response) { $response.Close() }
    }
}

function Test-PortOpen {
    param([int]$Port, [string]$TargetHost = "127.0.0.1")
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $connect = $client.BeginConnect($TargetHost, $Port, $null, $null)
        if (-not $connect.AsyncWaitHandle.WaitOne(500)) { return $false }
        $client.EndConnect($connect)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

function Get-DuplicateEnvironmentName {
    $seen = @{}
    foreach ($name in @([Environment]::GetEnvironmentVariables().Keys)) {
        $key = $name.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { return $name }
        $seen[$key] = $true
    }
    return $null
}

function Clear-DuplicateEnvironmentNames {
    # PowerShell 5.1 的 Start-Process 一旦使用 -RedirectStandardOutput，就会把当前环境变量
    # 复制进大小写敏感的字典；本机同时存在 HTTPS_PROXY 与 https_proxy 时会抛
    # “已添加项。字典中的关键字…”。这里去掉仅大小写不同的重复项，Windows 下语义不变。
    $cleared = 0
    for ($round = 0; $round -lt 16; $round++) {
        $duplicate = Get-DuplicateEnvironmentName
        if (-not $duplicate) { break }
        [Environment]::SetEnvironmentVariable($duplicate, $null)
        $cleared++
    }
    return $cleared
}

function Start-ManagedProcess {
    param(
        [string]$Name,
        [string]$FilePath,
        [string[]]$ArgumentList,
        [string]$WorkingDirectory,
        [string]$LogDirectory
    )
    $stdout = Join-Path $LogDirectory "$Name.out.log"
    $stderr = Join-Path $LogDirectory "$Name.err.log"
    try {
        $process = Start-Process -FilePath $FilePath -ArgumentList $ArgumentList `
            -WorkingDirectory $WorkingDirectory `
            -RedirectStandardOutput $stdout -RedirectStandardError $stderr `
            -WindowStyle Hidden -PassThru
    } catch {
        throw "启动 $Name 失败：$($_.Exception.Message)"
    }
    Write-Detail "$Name PID $($process.Id)，日志 $LogDirectory\$Name.out.log" "DarkGray"
    return $process
}

function Wait-ServiceReady {
    param(
        [string]$Label,
        [string]$Url = "",
        [int]$Port = 0,
        [int]$TimeoutSec = 60,
        [System.Diagnostics.Process]$Process = $null,
        [string]$ErrorLog = ""
    )
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    while ($watch.Elapsed.TotalSeconds -lt $TimeoutSec) {
        $ready = $false
        if ($Port -gt 0) {
            # Gateway 的 /api/v1/health 会同步探测 ComfyUI，离线时要等几十秒，因此只看端口。
            $ready = Test-PortOpen -Port $Port
        } elseif (-not [string]::IsNullOrWhiteSpace($Url)) {
            $ready = Test-HttpReady -Url $Url -TimeoutSec 3
        }
        if ($ready) {
            Write-Host ""
            return $true
        }
        if ($null -ne $Process) {
            $exited = $false
            try {
                $Process.Refresh()
                $exited = $Process.HasExited
            } catch {
                $exited = $true
            }
            if ($exited) {
                Write-Host ""
                $exitCode = "未知"
                try { $exitCode = $Process.ExitCode } catch { }
                Write-Detail "$Label 启动失败：进程已退出（退出码 $exitCode）。" "Yellow"
                if ($ErrorLog -and (Test-Path -LiteralPath $ErrorLog)) {
                    Write-Detail "--- $ErrorLog 最后 20 行 ---" "DarkGray"
                    Get-Content -LiteralPath $ErrorLog -Tail 20 |
                        ForEach-Object { Write-Host "   $_" -ForegroundColor DarkGray }
                }
                return $false
            }
        }
        $elapsed = [int]$watch.Elapsed.TotalSeconds
        Write-Host ("`r   {0} 启动中 ... {1}s          " -f $Label, $elapsed) -NoNewline
        Start-Sleep -Milliseconds 1500
    }
    Write-Host ""
    $target = $Url
    if ($Port -gt 0) { $target = "端口 $Port" }
    Write-Detail "$Label 在 $TimeoutSec 秒内未就绪：$target" "Yellow"
    return $false
}

function Save-RunState {
    param($State, [string]$Path)
    $State | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $Path -Encoding UTF8
}

function Save-OrRemove-RunState {
    param($State, [string]$Path)
    if ($State.comfyui -or $State.gateway -or $State.admin) {
        Save-RunState -State $State -Path $Path
    } else {
        Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    }
}

function Get-ProcessIdentity {
    param($Process)
    try {
        # 先打开该进程实例的句柄，再读取 CIM 信息，避免 PID 被重用后停止新进程。
        $handle = $Process.Handle
        if (-not $handle) { return $null }
        $info = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($Process.Id)" -ErrorAction Stop
        if (-not $info -or -not $info.CreationDate -or
            [string]::IsNullOrWhiteSpace($info.ExecutablePath) -or
            [string]::IsNullOrWhiteSpace($info.CommandLine)) { return $null }
        $created = $info.CreationDate.ToUniversalTime()
        if ([Math]::Abs(($Process.StartTime.ToUniversalTime() - $created).TotalMilliseconds) -ge 1) { return $null }
        return @{
            pid = $Process.Id
            creationTime = $created.ToString('o')
            executablePath = $info.ExecutablePath
            commandLine = $info.CommandLine
        }
    } catch { return $null }
}

function Get-VerifiedProcess {
    param($Record)
    try {
        if (-not $Record -or -not $Record.pid -or
            [string]::IsNullOrWhiteSpace($Record.creationTime) -or
            [string]::IsNullOrWhiteSpace($Record.executablePath) -or
            [string]::IsNullOrWhiteSpace($Record.commandLine)) { return $null }
        $process = Get-Process -Id ([int]$Record.pid) -ErrorAction Stop
        $current = Get-ProcessIdentity -Process $process
        if (-not $current -or $current.creationTime -cne $Record.creationTime -or
            $current.executablePath -ine $Record.executablePath -or
            $current.commandLine -cne $Record.commandLine) { return $null }
        return $process
    } catch { return $null }
}

function Stop-ManagedProcess {
    param($Record)
    $process = Get-VerifiedProcess -Record $Record
    if (-not $process) { return $false }
    try {
        Stop-Process -InputObject $process -Force -ErrorAction Stop
        return $true
    } catch { return $false }
}

function Restore-RunState {
    # 网络切换（换 Wi-Fi、休眠唤醒、VPN 拉起）会让 uvicorn 的监听 socket 失效：
    # 进程还在，端口却不再监听，手机端表现为“连接已断开”。这里把这类僵尸进程清掉。
    param($State, [string]$Path, [int]$ComfyPort, [int]$GatewayPort, [int]$AdminPort)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $previous = $null
    try {
        $previous = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        return
    }
    foreach ($target in @(
            @{ Key = "comfyui"; Name = "ComfyUI"; Port = $ComfyPort },
            @{ Key = "gateway"; Name = "Gateway"; Port = $GatewayPort },
            @{ Key = "admin"; Name = "管理页"; Port = $AdminPort }
        )) {
        $record = $previous.($target.Key)
        if (-not $record) { continue }
        # 无法验证的记录仍保留供以后重试，但不能用于停止进程。
        $State[$target.Key] = $record
        $process = Get-VerifiedProcess -Record $record
        if (-not $process) { continue }
        if (Test-PortOpen -Port $target.Port) {
            # 仍在正常监听：保留记录，交给后面的复用逻辑。
            $State[$target.Key] = $record
            continue
        }
        $age = 0
        try { $age = ((Get-Date) - $process.StartTime).TotalSeconds } catch { $age = 0 }
        if ($age -lt 90) {
            # 可能还在冷启动（ComfyUI 加载模型），先不动它。
            $State[$target.Key] = $record
            continue
        }
        Write-Detail "清理失效进程 $($target.Name) (PID $($record.pid))：端口 $($target.Port) 已不再监听。" "Yellow"
        if (Stop-ManagedProcess -Record $record) { $State[$target.Key] = $null }
    }
    Save-OrRemove-RunState -State $State -Path $Path
}

# ---------------------------------------------------------------- 参数校验
if ($PublicPort -lt 1 -or $PublicPort -gt 65535) {
    throw "PublicPort 必须在 1 到 65535 之间。"
}
if ($AdminPort -lt 1 -or $AdminPort -gt 65535) {
    throw "AdminPort 必须在 1 到 65535 之间。"
}

try {
    $comfyUri = [Uri]$ComfyUiUrl
    $parsedIp = $null
    $isIp = [System.Net.IPAddress]::TryParse($comfyUri.Host, [ref]$parsedIp)
    if (-not $comfyUri.IsAbsoluteUri -or $comfyUri.Scheme -notin @("http", "https")) {
        throw "ComfyUiUrl 必须是 HTTP(S) 地址。"
    }
    if (($isIp -and -not [System.Net.IPAddress]::IsLoopback($parsedIp)) -or (-not $isIp -and $comfyUri.Host -ne "localhost")) {
        throw "ComfyUiUrl 必须指向 loopback 地址。"
    }
} catch {
    throw "无效的 ComfyUiUrl：$ComfyUiUrl。$($_.Exception.Message)"
}

$comfyPort = $comfyUri.Port
if ($comfyPort -le 0) { $comfyPort = 8188 }
if ($PublicPort -eq $AdminPort) { throw "PublicPort 与 AdminPort 不能相同。" }
if ($PublicPort -eq $comfyPort) { throw "PublicPort 不能与 ComfyUI 端口相同。" }
if ($AdminPort -eq $comfyPort) { throw "AdminPort 不能与 ComfyUI 端口相同。" }

if ([string]::IsNullOrWhiteSpace($ProjectRoot)) {
    $ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
} else {
    $ProjectRoot = (Resolve-Path $ProjectRoot).Path
}

if ([string]::IsNullOrWhiteSpace($DataDir)) {
    $DataDir = Join-Path $ProjectRoot "data"
} elseif (-not [System.IO.Path]::IsPathRooted($DataDir)) {
    $DataDir = Join-Path $ProjectRoot $DataDir
}
$DataDir = [System.IO.Path]::GetFullPath($DataDir)
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
$logDir = Join-Path $DataDir "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$statePath = Join-Path $logDir "services.json"

# ---------------------------------------------------------------- 停止模式
if ($Stop) {
    if (-not (Test-Path -LiteralPath $statePath)) {
        Write-Host "没有找到启动记录：$statePath"
        exit 0
    }
    $recorded = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
    $remaining = @{ comfyui = $recorded.comfyui; gateway = $recorded.gateway; admin = $recorded.admin }
    foreach ($entry in @(
            @{ Name = "ComfyUI"; Key = "comfyui"; Record = $recorded.comfyui },
            @{ Name = "Gateway"; Key = "gateway"; Record = $recorded.gateway },
            @{ Name = "Admin"; Key = "admin"; Record = $recorded.admin }
        )) {
        if (-not $entry.Record) { continue }
        if (Stop-ManagedProcess -Record $entry.Record) {
            $remaining[$entry.Key] = $null
            Write-Host "已停止 $($entry.Name) (PID $($entry.Record.pid))"
        } else {
            Write-Host "$($entry.Name) 未停止：进程不存在、身份无法验证或停止失败。"
        }
    }
    Save-OrRemove-RunState -State $remaining -Path $statePath
    exit 0
}

# ---------------------------------------------------------------- Python
if ([string]::IsNullOrWhiteSpace($PythonExe)) {
    $pythonCommand = Get-Command python -ErrorAction SilentlyContinue
    if (-not $pythonCommand) {
        throw "找不到 Python。请使用 -PythonExe 指定 Python 3.11 的完整路径。"
    }
    $PythonExe = $pythonCommand.Source
} else {
    $PythonExe = (Resolve-Path $PythonExe).Path
}

$comfyBase = $ComfyUiUrl.TrimEnd('/')
$adminUrl = "http://${adminHost}:${AdminPort}/admin"

$started = New-Object System.Collections.ArrayList
$startedIdentities = @{}
$startedKeys = @{}
$runState = @{ comfyui = $null; gateway = $null; admin = $null }

Restore-RunState -State $runState -Path $statePath -ComfyPort $comfyPort -GatewayPort $PublicPort -AdminPort $AdminPort

[void](Clear-DuplicateEnvironmentNames)

# 本机装了 HTTP_PROXY 时，httpx 会把 Gateway 到 ComfyUI 的 loopback 请求也发给代理，
# 表现为 502 / ConnectTimeout。这里为子进程显式声明 loopback 直连。
$noProxyValue = "127.0.0.1,localhost,::1"
$existingNoProxy = [Environment]::GetEnvironmentVariable("NO_PROXY")
if (-not [string]::IsNullOrWhiteSpace($existingNoProxy)) {
    $noProxyValue = "$existingNoProxy,$noProxyValue"
}
[Environment]::SetEnvironmentVariable("NO_PROXY", $noProxyValue)

Write-Host ""
Write-Host "Remote ComfyUI 一键启动" -ForegroundColor White
Write-Host "项目根目录: $ProjectRoot" -ForegroundColor DarkGray
Write-Host "数据目录  : $DataDir" -ForegroundColor DarkGray

try {
    # ------------------------------------------------------------ 1. ComfyUI
    Write-Step "1/3 ComfyUI (127.0.0.1:$comfyPort)"
    if (Test-HttpReady -Url "$comfyBase/system_stats") {
        Write-Detail "已在运行，复用现有实例。"
    } elseif ($NoComfyUI) {
        Write-Detail "已指定 -NoComfyUI，跳过（Gateway 会在 ComfyUI 离线状态下启动）。" "Yellow"
    } else {
        if (Test-PortOpen -Port $comfyPort) {
            throw "端口 $comfyPort 已被其他程序占用，且 $comfyBase/system_stats 不可用。请先释放该端口。"
        }
        $comfyPython = Join-Path $ComfyUiDir "python_embeded\python.exe"
        $comfyMain = Join-Path $ComfyUiDir "ComfyUI\main.py"
        if (-not (Test-Path -LiteralPath $comfyPython) -or -not (Test-Path -LiteralPath $comfyMain)) {
            throw "未找到 ComfyUI portable：$ComfyUiDir（需要 python_embeded\python.exe 与 ComfyUI\main.py）。请用 -ComfyUiDir 指定实际路径。"
        }
        # 显式钉住 loopback：不要把 ComfyUI 暴露到局域网。
        $comfyArguments = @(
            "-s", "ComfyUI\main.py", "--windows-standalone-build",
            "--listen", "127.0.0.1", "--port", [string]$comfyPort
        )
        $comfyProcess = Start-ManagedProcess -Name "comfyui" -FilePath $comfyPython `
            -ArgumentList $comfyArguments -WorkingDirectory $ComfyUiDir -LogDirectory $logDir
        [void]$started.Add($comfyProcess)
        $runState.comfyui = Get-ProcessIdentity -Process $comfyProcess
        $startedIdentities[$comfyProcess.Id] = $runState.comfyui
        $startedKeys[$comfyProcess.Id] = "comfyui"
        Save-RunState -State $runState -Path $statePath
        if (-not (Wait-ServiceReady -Label "ComfyUI" -Url "$comfyBase/system_stats" `
                    -TimeoutSec $StartupTimeoutSec -Process $comfyProcess `
                    -ErrorLog (Join-Path $logDir "comfyui.err.log"))) {
            throw "ComfyUI 未能启动，已中止；Gateway 依赖 ComfyUI 才能生成。"
        }
        Write-Detail "已就绪：$comfyBase"
    }

    # ------------------------------------------------------------ 2. Gateway
    Write-Step "2/3 Gateway (${PublicHost}:${PublicPort})"
    if (Test-PortOpen -Port $PublicPort) {
        Write-Detail "端口 $PublicPort 已在监听，复用现有实例（若不是 Gateway 请先释放该端口）。" "Yellow"
    } else {
        $env:REMOTE_COMFYUI_COMFYUI_URL = $comfyBase
        $env:REMOTE_COMFYUI_PUBLIC_HOST = $PublicHost
        $env:REMOTE_COMFYUI_PUBLIC_PORT = [string]$PublicPort
        $env:REMOTE_COMFYUI_DATA_DIR = $DataDir
        $gatewayArguments = @(
            "-m", "uvicorn", "app.main:create_public_app",
            "--factory", "--app-dir", "server",
            "--host", $PublicHost, "--port", [string]$PublicPort
        )
        $gatewayProcess = Start-ManagedProcess -Name "gateway" -FilePath $PythonExe `
            -ArgumentList $gatewayArguments -WorkingDirectory $ProjectRoot -LogDirectory $logDir
        [void]$started.Add($gatewayProcess)
        $runState.gateway = Get-ProcessIdentity -Process $gatewayProcess
        $startedIdentities[$gatewayProcess.Id] = $runState.gateway
        $startedKeys[$gatewayProcess.Id] = "gateway"
        Save-RunState -State $runState -Path $statePath
        if (-not (Wait-ServiceReady -Label "Gateway" -Port $PublicPort `
                    -TimeoutSec 60 -Process $gatewayProcess `
                    -ErrorLog (Join-Path $logDir "gateway.err.log"))) {
            throw "Gateway 未能在 60 秒内就绪，请查看 $logDir\gateway.err.log。"
        }
        Write-Detail "已就绪：http://${PublicHost}:${PublicPort}"
    }

    # ------------------------------------------------------------ 3. 管理页
    Write-Step "3/3 Windows 管理页 (127.0.0.1:$AdminPort)"
    $staticDir = Join-Path $ProjectRoot "apps\windows-admin\dist"
    if (-not (Test-Path -LiteralPath $staticDir)) {
        Write-Detail "未找到管理页构建产物：$staticDir" "Yellow"
        Write-Detail "请先在 apps\windows-admin 执行 npm ci; npm run build。" "Yellow"
    }
    if (Test-PortOpen -Port $AdminPort) {
        Write-Detail "端口 $AdminPort 已在监听，复用现有实例（若不是管理页请先释放该端口）。" "Yellow"
    } else {
        $env:REMOTE_COMFYUI_ADMIN_HOST = $adminHost
        $env:REMOTE_COMFYUI_ADMIN_PORT = [string]$AdminPort
        $env:REMOTE_COMFYUI_DATA_DIR = $DataDir
        $adminArguments = @(
            "-m", "uvicorn", "app.main:create_admin_app",
            "--factory", "--app-dir", "server",
            "--host", $adminHost, "--port", [string]$AdminPort
        )
        $adminProcess = Start-ManagedProcess -Name "admin" -FilePath $PythonExe `
            -ArgumentList $adminArguments -WorkingDirectory $ProjectRoot -LogDirectory $logDir
        [void]$started.Add($adminProcess)
        $runState.admin = Get-ProcessIdentity -Process $adminProcess
        $startedIdentities[$adminProcess.Id] = $runState.admin
        $startedKeys[$adminProcess.Id] = "admin"
        Save-RunState -State $runState -Path $statePath
        if (-not (Wait-ServiceReady -Label "管理页" -Port $AdminPort `
                    -TimeoutSec 60 -Process $adminProcess `
                    -ErrorLog (Join-Path $logDir "admin.err.log"))) {
            throw "管理页未能在 60 秒内就绪，请查看 $logDir\admin.err.log。"
        }
        Write-Detail "已就绪：$adminUrl"
    }

    # ------------------------------------------------------------ 汇总
    Write-Host ""
    Write-Host "---------------- 服务地址 ----------------" -ForegroundColor White
    Write-Host ("  ComfyUI    {0}" -f $comfyBase)
    Write-Host ("  Gateway    http://{0}:{1}" -f $PublicHost, $PublicPort)
    # 手机要填的地址：排除 WSL / VMware / APIPA 这类虚拟网卡，按路由度量从优先到次要排列。
    $lanIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object {
            $_.IPAddress -notmatch '^127\.' -and
            $_.IPAddress -notmatch '^169\.254\.' -and
            $_.AddressState -eq 'Preferred' -and
            $_.InterfaceAlias -notmatch 'vEthernet|WSL|VMware|VirtualBox|Hyper-V|Loopback|Bluetooth|Npcap|Tailscale|本地连接'
        } |
        Sort-Object {
            $metric = (Get-NetIPInterface -AddressFamily IPv4 -InterfaceIndex $_.InterfaceIndex -ErrorAction SilentlyContinue).InterfaceMetric
            if ($null -eq $metric) { 9999 } else { $metric }
        } |
        Select-Object -ExpandProperty IPAddress -Unique
    if ($lanIps) {
        foreach ($ip in $lanIps) {
            Write-Host ("  手机接入   http://{0}:{1}" -f $ip, $PublicPort) -ForegroundColor Green
        }
    }
    Write-Host ("  管理页     {0}" -f $adminUrl) -ForegroundColor Green
    Write-Host ("  日志目录   {0}" -f $logDir) -ForegroundColor DarkGray

    if (-not $NoBrowser) {
        Start-Process $adminUrl
    }

    if ($started.Count -eq 0) {
        Write-Host ""
        Write-Host "所有服务已在本机运行，本次未启动新进程。" -ForegroundColor Green
        return
    }

    Write-Host ""
    Write-Host "按 Ctrl+C 停止本次启动的服务；直接关闭窗口不会停止它们，可另开窗口执行 -Stop 清理。" -ForegroundColor DarkGray
    while ($true) {
        Start-Sleep -Seconds 3
        foreach ($process in $started) {
            $exited = $false
            try {
                $process.Refresh()
                $exited = $process.HasExited
            } catch {
                $exited = $true
            }
            if ($exited) {
                Write-Host ""
                Write-Detail "$($process.ProcessName) (PID $($process.Id)) 已退出，正在停止其余服务。" "Yellow"
                return
            }
        }
    }
} finally {
    if ($started.Count -gt 0) {
        Write-Host ""
        Write-Host "正在停止本次启动的服务 ..." -ForegroundColor Cyan
        foreach ($process in $started) {
            try {
                if (Stop-ManagedProcess -Record $startedIdentities[$process.Id]) {
                    $runState[$startedKeys[$process.Id]] = $null
                    Write-Detail "已停止 $($process.ProcessName) (PID $($process.Id))" "DarkGray"
                }
            } catch {
                # 进程已退出或无权限，忽略。
            }
        }
        Save-OrRemove-RunState -State $runState -Path $statePath
    }
}

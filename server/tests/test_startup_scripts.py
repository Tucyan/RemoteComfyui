from pathlib import Path
import json
import os
import shutil
import socket
import socketserver
import subprocess
import threading
import time

import pytest


ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.skipif(shutil.which("powershell") is None, reason="Windows PowerShell is required")
@pytest.mark.parametrize("status,expected", [(200, True), (204, True), (302, False), (404, False), (500, False)])
def test_http_readiness_requires_success_status_and_bypasses_proxy(tmp_path, status, expected):
    requests = []

    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            requests.append(self.request.recv(4096))
            self.request.sendall(f"HTTP/1.1 {status} Test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())

    with socketserver.TCPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            result = _run_http_readiness(tmp_path, f"http://127.0.0.1:{server.server_address[1]}/system_stats")
        finally:
            server.shutdown()
            thread.join()
    assert result is expected
    assert requests and requests[0].startswith(b"GET /system_stats ")


@pytest.mark.skipif(shutil.which("powershell") is None, reason="Windows PowerShell is required")
def test_http_readiness_rejects_unreachable_endpoint(tmp_path):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    assert _run_http_readiness(tmp_path, f"http://127.0.0.1:{port}/system_stats") is False


@pytest.mark.skipif(shutil.which("powershell") is None, reason="Windows PowerShell is required")
def test_http_readiness_times_out_if_server_stalls(tmp_path):
    release = threading.Event()

    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            self.request.recv(4096)
            release.wait(8)

    with socketserver.TCPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            started = time.monotonic()
            result = _run_http_readiness(tmp_path, f"http://127.0.0.1:{server.server_address[1]}/system_stats")
            elapsed = time.monotonic() - started
        finally:
            release.set()
            server.shutdown()
            thread.join()
    assert result is False
    assert elapsed < 7


@pytest.mark.skipif(shutil.which("powershell") is None, reason="Windows PowerShell is required")
def test_http_readiness_closes_wrapped_error_response(tmp_path):
    harness = tmp_path / "error-response.ps1"
    harness.write_text(r'''
param($ScriptPath)
Add-Type @'
using System;
using System.Net;
public class TestResponse : WebResponse {
    public static bool Closed;
    public override void Close() { Closed = true; }
}
public class TestRequest {
    public IWebProxy Proxy { get; set; }
    public int Timeout { get; set; }
    public int ReadWriteTimeout { get; set; }
    public bool AllowAutoRedirect { get; set; }
    public WebResponse GetResponse() {
        throw new WebException("error", null, WebExceptionStatus.ProtocolError, new TestResponse());
    }
}
'@
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$errors)
$function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-HttpReady' }, $false)
$definition = $function.Extent.Text.Replace('[System.Net.HttpWebRequest]::Create($Url)', '[TestRequest]::new()')
Invoke-Expression $definition
$ready = Test-HttpReady -Url 'http://127.0.0.1/'
if ($ready -or -not [TestResponse]::Closed) { throw 'Error response was not closed' }
''', encoding="utf-8")
    result = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(harness),
                             str(ROOT / "scripts" / "start-all.ps1")],
                            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=10)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.skipif(shutil.which("powershell") is None, reason="Windows PowerShell is required")
@pytest.mark.parametrize("scheme,response", [
    ("http", b"not an HTTP response\r\n\r\n"),
    ("https", b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
])
def test_http_readiness_rejects_malformed_or_plaintext_https(tmp_path, scheme, response):
    requests = []

    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            requests.append(self.request.recv(4096))
            self.request.sendall(response)

    with socketserver.TCPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            result = _run_http_readiness(tmp_path, f"{scheme}://127.0.0.1:{server.server_address[1]}/system_stats")
        finally:
            server.shutdown()
            thread.join()
    assert result is False
    assert requests
    if scheme == "https":
        assert requests[0].startswith(b"\x16\x03")  # TLS handshake, not a plaintext GET


def _run_http_readiness(tmp_path, url):
    harness = tmp_path / "http-ready.ps1"
    harness.write_text(r'''
param($ScriptPath, $Url)
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$errors)
$function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-HttpReady' }, $false)
Invoke-Expression $function.Extent.Text
Test-HttpReady -Url $Url -TimeoutSec 2
''', encoding="utf-8")
    env = os.environ.copy()
    env.update(HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1", NO_PROXY="")
    result = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(harness),
                             str(ROOT / "scripts" / "start-all.ps1"), url],
                            capture_output=True, text=True, encoding="utf-8", errors="replace", env=env, timeout=10)
    assert result.returncode == 0, result.stdout + result.stderr
    assert result.stdout.strip() in ("True", "False"), result.stdout + result.stderr
    return result.stdout.strip() == "True"


@pytest.mark.skipif(shutil.which("powershell") is None, reason="Windows PowerShell is required")
@pytest.mark.parametrize("mode", ["stop", "restore", "finally"])
@pytest.mark.parametrize("identity,expected", [
    ("match", True), ("legacy", False), ("creation", False),
    ("path", False), ("command", False), ("unreadable", False),
    ("missing_creation", False), ("missing_path", False), ("missing_command", False),
    ("not_found", False),
])
def test_start_all_only_stops_the_recorded_process_instance(tmp_path, mode, identity, expected):
    """Run the real stop/restore logic with process termination intercepted."""
    script = ROOT / "scripts" / "start-all.ps1"
    data_dir = tmp_path / "data"
    log_dir = data_dir / "logs"
    log_dir.mkdir(parents=True)
    stopped = tmp_path / "stopped.txt"
    harness = tmp_path / "harness.ps1"
    harness.write_text(r'''
param($ScriptPath, $DataDir, $StoppedPath, $Mode, $Identity)
$ErrorActionPreference = 'Stop'
$created = [datetime]'2020-01-01T00:00:00Z'
$record = @{ pid = 424242; creationTime = $created.ToUniversalTime().ToString('o'); executablePath = 'C:\portable\python.exe'; commandLine = 'python.exe -m uvicorn' }
switch ($Identity) {
    'legacy' { $record = 424242 }
    'creation' { $record.creationTime = '2019-01-01T00:00:00.0000000Z' }
    'path' { $record.executablePath = 'C:\other\python.exe' }
    'command' { $record.commandLine = 'python.exe unrelated.py' }
    'missing_creation' { $record.Remove('creationTime') }
    'missing_path' { $record.Remove('executablePath') }
    'missing_command' { $record.Remove('commandLine') }
}
@{ comfyui = $null; gateway = $record; admin = $null } | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 (Join-Path $DataDir 'logs\services.json')
function global:Get-Process {
    param($Id, $ErrorAction)
    if ($Identity -eq 'not_found') { throw 'process not found' }
    [pscustomobject]@{ Id = 424242; Handle = 1; StartTime = $created; HasExited = $false; ProcessName = 'python' }
}
function global:Get-CimInstance {
    param($ClassName, $Filter, $ErrorAction)
    if ($Identity -eq 'unreadable') { throw 'access denied' }
    [pscustomobject]@{ ProcessId = 424242; CreationDate = $created; ExecutablePath = 'C:\portable\python.exe'; CommandLine = 'python.exe -m uvicorn' }
}
function global:Stop-Process { param($Id, $InputObject, [switch]$Force, $ErrorAction) Add-Content -LiteralPath $StoppedPath -Value 'stopped' }
if ($Mode -eq 'stop') {
    & $ScriptPath -ProjectRoot (Split-Path (Split-Path $ScriptPath)) -DataDir $DataDir -Stop
} else {
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$errors)
    $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { Invoke-Expression $_.Extent.Text }
    if ($Mode -eq 'restore') {
        function Test-PortOpen { param($Port) return $false }
        $state = @{ comfyui = $null; gateway = $null; admin = $null }
        Restore-RunState -State $state -Path (Join-Path $DataDir 'logs\services.json') -ComfyPort 8188 -GatewayPort 3000 -AdminPort 3001
    } else {
        $started = @([pscustomobject]@{ Id = 424242; ProcessName = 'python' })
        $startedIdentities = @{ 424242 = $record }
        $startedKeys = @{ 424242 = 'gateway' }
        $runState = @{ comfyui = $null; gateway = $record; admin = $null }
        $statePath = Join-Path $DataDir 'logs\services.json'
        $cleanup = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.TryStatementAst] -and $null -ne $node.Finally }, $true) | Select-Object -Last 1
        $body = $cleanup.Finally.Extent.Text
        & ([scriptblock]::Create($body.Substring(1, $body.Length - 2)))
    }
}
''', encoding="utf-8")
    result = subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(harness),
         str(script), str(data_dir), str(stopped), mode, identity],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert stopped.exists() is expected, result.stdout + result.stderr
    if mode == "restore" and not expected:
        state = json.loads((log_dir / "services.json").read_text(encoding="utf-8-sig"))
        assert state["gateway"] is not None


def test_start_all_records_and_uses_identity_for_each_new_process():
    script = (ROOT / "scripts" / "start-all.ps1").read_text(encoding="utf-8")
    for name in ("comfy", "gateway", "admin"):
        assert f"Get-ProcessIdentity -Process ${name}Process" in script
        assert f"$startedIdentities[${name}Process.Id]" in script
    cleanup = script[script.rindex("} finally {"):]
    assert "Stop-ManagedProcess -Record $startedIdentities[$process.Id]" in cleanup
    assert "Stop-Process -Id" not in cleanup


@pytest.mark.skipif(shutil.which("powershell") is None, reason="Windows PowerShell is required")
@pytest.mark.parametrize("listener_open", [False, True])
def test_gateway_start_persists_identity_but_external_listener_is_not_owned(tmp_path, listener_open):
    script = ROOT / "scripts" / "start-all.ps1"
    harness = tmp_path / "start-harness.ps1"
    state_path = tmp_path / "services.json"
    harness.write_text(r'''
param($ScriptPath, $StatePath, $ListenerOpen)
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$errors)
$ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { Invoke-Expression $_.Extent.Text }
$created = [datetime]'2020-01-01T00:00:00Z'
function Test-PortOpen { param($Port) return ($ListenerOpen -eq 'true') }
function Start-ManagedProcess { param($Name, $FilePath, $ArgumentList, $WorkingDirectory, $LogDirectory) [pscustomobject]@{ Id = 424242; Handle = 1; StartTime = $created } }
function Get-CimInstance { param($ClassName, $Filter, $ErrorAction) [pscustomobject]@{ CreationDate = $created; ExecutablePath = 'C:\portable\python.exe'; CommandLine = 'python.exe -m uvicorn' } }
function Wait-ServiceReady { param($Label, $Port, $TimeoutSec, $Process, $ErrorLog) return $true }
function Start-Process { throw 'Unexpected real process start' }
function Stop-Process { throw 'Unexpected process stop' }
$PublicPort = 3000; $PublicHost = '0.0.0.0'; $PythonExe = 'python.exe'
$ProjectRoot = Split-Path $ScriptPath; $DataDir = Split-Path $StatePath; $logDir = $DataDir
$comfyBase = 'http://127.0.0.1:8188'; $statePath = $StatePath
$started = New-Object System.Collections.ArrayList; $startedIdentities = @{}; $startedKeys = @{}
$runState = @{ comfyui = $null; gateway = $null; admin = $null }
Save-RunState -State $runState -Path $statePath
$branch = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.IfStatementAst] -and $node.Extent.Text.StartsWith('if (Test-PortOpen -Port $PublicPort)') }, $true) | Select-Object -First 1
if (-not $branch) { throw 'Gateway branch not found' }
Invoke-Expression $branch.Extent.Text
''', encoding="utf-8")
    result = subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(harness),
         str(script), str(state_path), str(listener_open).lower()],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    assert result.returncode == 0, result.stdout + result.stderr
    state = json.loads(state_path.read_text(encoding="utf-8-sig"))
    if listener_open:
        assert state["gateway"] is None
    else:
        assert state["gateway"] == {
            "pid": 424242,
            "creationTime": "2020-01-01T00:00:00.0000000Z",
            "executablePath": r"C:\portable\python.exe",
            "commandLine": "python.exe -m uvicorn",
        }


@pytest.mark.skipif(shutil.which("powershell") is None, reason="Windows PowerShell is required")
@pytest.mark.parametrize("failure", ["unreadable", "stop_failed"])
def test_stop_retains_identity_after_temporary_failure_and_can_retry(tmp_path, failure):
    script = ROOT / "scripts" / "start-all.ps1"
    log_dir = tmp_path / "data" / "logs"
    log_dir.mkdir(parents=True)
    state_path = log_dir / "services.json"
    record = {"pid": 424242, "creationTime": "2020-01-01T00:00:00.0000000Z",
              "executablePath": r"C:\portable\python.exe", "commandLine": "python.exe -m uvicorn"}
    state_path.write_text(json.dumps({"gateway": record, "comfyui": None, "admin": None}), encoding="utf-8")
    harness = tmp_path / "retry.ps1"
    harness.write_text(r'''
param($ScriptPath, $DataDir, $Failure, $StoppedPath)
$created = [datetime]'2020-01-01T00:00:00Z'
function global:Get-Process { param($Id, $ErrorAction) [pscustomobject]@{ Id=424242; Handle=1; StartTime=$created } }
function global:Get-CimInstance {
    param($ClassName, $Filter, $ErrorAction)
    if ($Failure -eq 'unreadable') { throw 'access denied' }
    [pscustomobject]@{ CreationDate=$created; ExecutablePath='C:\portable\python.exe'; CommandLine='python.exe -m uvicorn' }
}
function global:Stop-Process {
    param($InputObject, [switch]$Force, $ErrorAction)
    if ($Failure -eq 'stop_failed') { throw 'stop failed' }
    Add-Content -LiteralPath $StoppedPath -Value 'stopped'
}
& $ScriptPath -ProjectRoot (Split-Path (Split-Path $ScriptPath)) -DataDir $DataDir -Stop
''', encoding="utf-8")
    def run(failure_mode):
        result = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(harness),
                                 str(script), str(log_dir.parent), failure_mode, str(tmp_path / "stopped")],
                                capture_output=True, text=True, encoding="utf-8", errors="replace")
        assert result.returncode == 0, result.stdout + result.stderr
    run(failure)
    assert json.loads(state_path.read_text(encoding="utf-8-sig"))["gateway"] == record
    assert not (tmp_path / "stopped").exists()
    run("none")
    assert (tmp_path / "stopped").exists()
    assert not state_path.exists()


@pytest.mark.skipif(shutil.which("powershell") is None, reason="Windows PowerShell is required")
@pytest.mark.parametrize("stop_success", [True, False])
def test_finally_preserves_reused_records_and_unsuccessful_stops(tmp_path, stop_success):
    script = ROOT / "scripts" / "start-all.ps1"
    state_path = tmp_path / "services.json"
    harness = tmp_path / "cleanup.ps1"
    harness.write_text(r'''
param($ScriptPath, $StatePath, $StopSuccess)
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$errors)
$ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { Invoke-Expression $_.Extent.Text }
function Stop-ManagedProcess { param($Record) return ($StopSuccess -eq 'true') }
$started = @([pscustomobject]@{ Id=2; ProcessName='python' })
$startedIdentities = @{ 2 = @{ pid=2; marker='new' } }
$startedKeys = @{ 2 = 'admin' }
$runState = @{ comfyui=$null; gateway=@{ pid=1; marker='reused' }; admin=$startedIdentities[2] }
$statePath = $StatePath
Save-RunState -State $runState -Path $statePath
$cleanup = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.TryStatementAst] -and $null -ne $node.Finally }, $true) | Select-Object -Last 1
$body = $cleanup.Finally.Extent.Text
& ([scriptblock]::Create($body.Substring(1, $body.Length - 2)))
''', encoding="utf-8")
    result = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(harness),
                             str(script), str(state_path), str(stop_success).lower()],
                            capture_output=True, text=True, encoding="utf-8", errors="replace")
    assert result.returncode == 0, result.stdout + result.stderr
    state = json.loads(state_path.read_text(encoding="utf-8-sig"))
    assert state["gateway"]["marker"] == "reused"
    assert (state["admin"] is None) is stop_success


def test_windows_scripts_resolve_project_root_from_their_own_location():
    for name in ("start-server.ps1", "start-admin.ps1", "install-autostart.ps1"):
        script = (ROOT / "scripts" / name).read_text(encoding="utf-8")
        assert "$PSScriptRoot" in script
        assert "Resolve-Path" in script
        assert "Set-Location $ProjectRoot" in script or "WorkingDirectory $ProjectRoot" in script


def test_scripts_keep_comfyui_loopback_and_use_separate_admin_listener():
    server = (ROOT / "scripts" / "start-server.ps1").read_text(encoding="utf-8")
    admin = (ROOT / "scripts" / "start-admin.ps1").read_text(encoding="utf-8")
    assert "http://127.0.0.1:8188" in server
    assert "REMOTE_COMFYUI_COMFYUI_URL" in server
    assert "create_public_app" in server
    assert "create_admin_app" in admin
    assert '"127.0.0.1"' in admin
    assert '"--port", "8188"' not in server
    assert "PublicPort 必须" in server
    assert "AdminHost 必须" in admin
    autostart = (ROOT / "scripts" / "install-autostart.ps1").read_text(encoding="utf-8")
    assert '[string]$DataDir' in autostart
    assert 'if ($Remove)' in autostart
    assert autostart.index('if ($Remove)') < autostart.index('Get-Command python')
    assert ' -DataDir $quote$resolvedDataDir$quote' in autostart


def test_scripts_do_not_launch_comfyui_or_forward_the_admin_listener():
    for name in ("start-server.ps1", "start-admin.ps1", "install-autostart.ps1"):
        script = (ROOT / "scripts" / name).read_text(encoding="utf-8").lower()
        assert "comfyui_windows_portable" not in script
        assert "--listen" not in script
        assert "3001" not in script or name == "start-admin.ps1"


def test_start_all_script_pins_comfyui_to_loopback_and_waits_for_readiness():
    script = (ROOT / "scripts" / "start-all.ps1").read_text(encoding="utf-8")
    assert "$PSScriptRoot" in script
    assert "Resolve-Path" in script
    # 三件套由同一个脚本按序拉起，且复用各服务自己的 app 工厂。
    assert "create_public_app" in script
    assert "create_admin_app" in script
    # ComfyUI 必须显式钉在 loopback，不能退化成 --listen 的全网卡形式。
    assert '"--listen", "127.0.0.1"' in script
    assert "0.0.0.0,::" not in script
    assert 'REMOTE_COMFYUI_COMFYUI_URL' in script
    # 管理页监听器只能是 loopback。
    assert '$adminHost = "127.0.0.1"' in script
    # 启动前必须确认 ComfyUI 就绪，并提供停止入口。
    assert "system_stats" in script
    assert "if ($Stop)" in script

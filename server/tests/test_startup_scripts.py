from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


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

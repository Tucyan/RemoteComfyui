# Remote ComfyUI

这是一个 Windows 主机上的 ComfyUI 局域网网关。手机端生成页提供四个固定工作流：Qwen Edit 2511、Qwen Image 2.1 8GB Edit、Qwen Image 2.1 8GB 文生图和 MiniMax H3 视频；工作流 JSON、节点参数和本机绝对路径不会暴露给手机。

## 运行边界

| 服务 | 地址 | 用途 |
| --- | --- | --- |
| ComfyUI | `127.0.0.1:8188` | 仅 Gateway 的本机上游，不开放防火墙 |
| Gateway | `0.0.0.0:3000` | 手机配对、任务、产物和白名单图库 API |
| Windows 管理页 | `127.0.0.1:3001` | 本机浏览器管理目录、配对设备和服务 |

Gateway 默认不会启动 ComfyUI。需要连 ComfyUI 一起拉起时用下一节的一键脚本；分步启动时请先启动 ComfyUI portable，并确认 `http://127.0.0.1:8188/system_stats` 可访问。

## 环境准备

- Windows 10/11
- Python 3.11，且已安装 `server/pyproject.toml` 的运行依赖
- Node.js 20 或更高版本、npm
- 已启动的 ComfyUI portable，默认目录为 `D:\AI\ComfyUI_windows_portable_nvidia\ComfyUI_windows_portable`
- 手机和电脑连接同一个专用网络

安装 Python 依赖：

```powershell
python -m pip install -e ".\server[test]"
```

构建 Windows 管理页：

```powershell
Push-Location .\apps\windows-admin
npm ci
npm run build
Pop-Location
```

## 一键启动（ComfyUI + Gateway + 管理页）

`scripts\start-all.ps1` 把三者合成一次启动：先起 ComfyUI，等 `/system_stats` 可访问，再起 Gateway，最后起管理页。

```powershell
.\scripts\start-all.ps1
```

- ComfyUI 用 portable 里的 `python_embeded\python.exe` 启动，显式带 `--listen 127.0.0.1`，不会因为默认值变化而暴露到局域网。
- 已经在运行的服务直接复用，不重复启动；端口被别的程序占用时会明确提示。
- 启动前会检查上次记录的进程：如果进程还在、端口却已不再监听（换 Wi-Fi、休眠唤醒后常见），会先把这类失效进程清掉再拉起，避免手机端一直显示“连接已断开”。
- 日志按服务分别写入 `data\logs\comfyui.*.log`、`gateway.*.log`、`admin.*.log`。
- 启动完成后打印手机要填的局域网地址，并自动打开管理页。

常用参数：

| 参数 | 作用 |
| --- | --- |
| `-ComfyUiDir "E:\ComfyUI_windows_portable"` | ComfyUI portable 不在默认路径时指定 |
| `-NoComfyUI` | 只启动 Gateway 和管理页，ComfyUI 自己另外管 |
| `-PublicPort 3000` / `-AdminPort 3001` | 改监听端口 |
| `-DataDir "D:\RemoteComfyUI\data"` | 改数据与日志目录 |
| `-StartupTimeoutSec 300` | ComfyUI 冷启动的等待上限 |
| `-NoBrowser` | 不自动打开管理页 |
| `-Stop` | 停止上一次 `start-all.ps1` 启动的进程 |

停止：在启动窗口按 `Ctrl+C`，或另开窗口执行：

```powershell
.\scripts\start-all.ps1 -Stop
```

直接关闭窗口不会结束已启动的服务（它们各自是独立进程），需要用 `-Stop` 收尾。

## 启动服务

分步启动（ComfyUI 已在别处运行时用这两个脚本）：

从任意当前目录执行，脚本都会根据自身位置解析项目根目录：

```powershell
& "C:\Users\ALmerb\Desktop\MyProgram\RemoteComfyui\scripts\start-server.ps1"
& "C:\Users\ALmerb\Desktop\MyProgram\RemoteComfyui\scripts\start-admin.ps1"
```

也可以从项目根目录执行：

```powershell
.\scripts\start-server.ps1
.\scripts\start-admin.ps1
```

Python 不在 PATH 时指定完整路径：

```powershell
.\scripts\start-server.ps1 -PythonExe "C:\Python311\python.exe"
```

覆盖数据目录、Gateway 端口或 ComfyUI 地址：

```powershell
.\scripts\start-server.ps1 `
  -DataDir "D:\RemoteComfyUI\data" `
  -ComfyUiUrl "http://127.0.0.1:8188" `
  -PublicPort 3000
```

如果使用自定义 `DataDir`，管理页也必须使用同一个目录：

```powershell
.\scripts\start-admin.ps1 -DataDir "D:\RemoteComfyUI\data"
```

`start-admin.ps1` 始终默认绑定 `127.0.0.1`，不能从手机或其他局域网设备访问。不要把 `ComfyUI` 的启动参数改成 `--listen 0.0.0.0`，也不要为 8188 创建防火墙入站规则。

浏览器打开：

```text
http://127.0.0.1:3001/admin
```

## 管理图片目录和配对

1. 打开管理页的“图片目录”，通过固定磁盘和目录树选择目录，或输入绝对路径后验证。
2. 保存后，Gateway 只读访问白名单目录；删除配置不会删除原始图片。
3. 在“设备/配对”区域生成 6 位、短时有效的一次性配对码。
4. 手机输入电脑局域网地址，例如 `http://192.168.1.20:3000`，再输入配对码。
5. 配对成功后只保存设备令牌；令牌可以从管理页撤销。

手机端支持：

- **Qwen Edit 2511**：1 到 3 张参考图，保留原有图片编辑流程
- **Qwen Image 2.1 8GB Edit**：1 到 10 张参考图，第一张是编辑目标；可按原图 0.5×–2.0× 调整倍率，也可输入固定原图比例的宽高，实际尺寸对齐到 32 像素并限制最长边为 2048 像素
- **Qwen Image 2.1 8GB 文生图**：不使用参考图；可选七种比例、0.2–1.5 MP 目标清晰度，或输入自定义宽高，实际尺寸对齐到 8 像素并限制最长边为 2048 像素
- **MiniMax H3 视频**：1 到 9 张参考图，以及符合工作流步长的分辨率和帧数
- 生成页用四张工作流卡片切换；每个工作流分别保留自己的提示词和参考图。需要图片的工作流可从手机或电脑白名单图库选择；底部“图库”点图可查看原图并保存到手机相册
- 视频可选七种比例、目标清晰度 0.2–1.5 MP，或输入 32 对齐的自定义宽高；帧数可输入 5–362 中满足 17n+5 的值，也可用按钮微调
- 产物可在手机内预览、保存和分享：图片支持双指缩放及放大后单指拖动，视频支持播放；点击删除并确认后，会永久删除 Gateway 数据目录中的该产物文件及记录，不删除电脑图库原图或 ComfyUI 原始输出

## Android 模拟器调试

先确认设备：

```powershell
& "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" devices
```

模拟器访问宿主机 Gateway 的推荐方式是端口反向代理：

```powershell
& "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" reverse tcp:3000 tcp:3000
```

此时在模拟器配对页输入 `http://127.0.0.1:3000`。真实手机不使用 `adb reverse`，请输入电脑的局域网 IPv4 地址。

启动 Metro 和 Android 调试包：

```powershell
Push-Location .\apps\mobile
npm ci
npm test
npm run typecheck
npm run export
npm run android
Pop-Location
```

直接安装到手机测试时请使用 `apps/mobile/android/app/build/outputs/apk/release/app-release.apk`。`app-debug.apk` 需要 Metro，脱离开发环境会显示 `Unable to load script`。源码变更后需重新运行 `apps/mobile/android/gradlew.bat assembleRelease`，旧 APK 不会自动更新。

Windows 上仓库路径较深，native 模块的 codegen 中间文件会超过 260 字符导致 ninja 报错，因此 `android/app/build.gradle` 把 CMake 暂存目录指到了 `%TEMP%\rc-comfyui-cxx`。删除该目录只会触发一次完整重编译，不影响 APK 产物。

## 局域网防火墙

只允许 Windows 防火墙在“专用网络”放行 TCP 3000。不要放行 TCP 3001 或 8188。示例（需要管理员 PowerShell）：

```powershell
New-NetFirewallRule `
  -DisplayName "Remote ComfyUI Gateway (Private)" `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3000 `
  -Profile Private
```

如果网络被识别为“公用网络”，不要直接扩大规则范围；先把电脑和手机连接到可信的专用网络，或改用后续的 VPN/Tailscale 方案。

## 登录后自动启动

安装两个当前用户的登录启动任务（Gateway 和本机管理页）：

```powershell
.\scripts\install-autostart.ps1 -ProjectRoot (Get-Location).Path
```

自定义数据目录时，安装任务也传入同一个 `-DataDir`；卸载任务不依赖 Python 仍在 PATH 中。

卸载：

```powershell
.\scripts\install-autostart.ps1 -ProjectRoot (Get-Location).Path -Remove
```

自动启动脚本不会启动 ComfyUI；ComfyUI 必须由 portable 启动方式或已有的 Windows 任务单独管理。若希望登录时连 ComfyUI 一起拉起，把计划任务或快捷方式的启动命令指向 `scripts\start-all.ps1`。登录任务使用当前用户的 Python 和项目路径，迁移项目或 Python 后应先卸载再重新安装。

## 验证命令

```powershell
python -m pytest server/tests -q

Push-Location .\apps\windows-admin
npm test -- --run
npm run build
Pop-Location

Push-Location .\apps\mobile
npm test
npm run typecheck
npm run export
Pop-Location
```

真实 GPU 生成不属于自动化测试。联调时先使用较低的视频参数，确认 `/api/v1/health`、配对、任务状态和产物读取后，再提交正式任务；不要在无人值守脚本中自动提交生图或生视频任务。

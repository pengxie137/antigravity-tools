# antigravity-tools

Antigravity 本地判定面补丁工具集。三个脚本，各管一段，互不重叠。

> 这些工具只改**本地文件字节**。服务端按源 IP 判定的拒绝（`UNSUPPORTED_LOCATION` / `SUBSCRIPTION_REQUIRED`）改不了，见 §边界。

## 组成

| 文件 | 角色 |
|---|---|
| `agpatch.mjs` | **补丁引擎**。幂等、只读优先、等长替换（绝不改文件长度，避免破坏 PE / 签名） |
| `agpatch-watch.mjs` | **守门**。指纹变化检测 → 重打 → 复核 → 原来在跑就重开。常驻循环或单次检查 |
| `fix-antigravity-launchers.ps1` | **快捷方式修复**。把 updater 改坏的 `.lnk` 重新指回带环境注入的 launcher |

## 三个补丁点

`agpatch.mjs` 打三处，全部等长替换：

| 目标 | 文件 | 字节 | 作用 |
|---|---|---|---|
| `manager` | `%LOCALAPPDATA%\Programs\antigravity\resources\bin\language_server.exe` | `80 78 08 00 74` → `C6 40 08 01 90 90` | `hasValidAuth` 恒真，绕过 `ineligible` |
| `ide` | `%LOCALAPPDATA%\Programs\Antigravity IDE\resources\app\out\main.js` | `resetIsTierGCPTos(),this._productService.isGoogleInternal)` → `,true)` | 跳过地区 tier 检查（仅未打包的 IDE 版本有落点） |
| `agy` | `%USERPROFILE%\.gemini\bin\agy.exe` | `48 85 C0 0F 84 ... 80 78 08 00 0F 85 ...` → `48 85 C0 90` | CLI eligibility 筛除失效 |

`patched` 与 `MISS` 的区别很重要：`MISS` 表示**该版本二进制里没有这个字节序列**（版本升级后落点消失），不是脚本坏了。

## 用法

```bash
# 看状态（只读）
node agpatch.mjs status
node agpatch.mjs json

# 打补丁（幂等，重复跑无副作用）
node agpatch.mjs apply

# 强制重打（指纹已记录但仍想再打一次）
node agpatch.mjs apply --force
```

```bash
# 单次检查并修正（开机 / 手动）
node agpatch-watch.mjs --once

# 常驻守门（默认 90 秒一轮，可用 AGPATCH_INTERVAL_MS 覆盖）
node agpatch-watch.mjs --watch

# 只看状态
node agpatch-watch.mjs --status
```

守门用 `size + mtimeMs` 先判指纹：未变直接跳过，**不读 450 MB 文件**——这是能常驻的前提。

```powershell
# 快捷方式修复（-VbsPath 必填，指向注入环境变量的 launcher）
pwsh -File fix-antigravity-launchers.ps1 -VbsPath 'C:\path\to\start-antigravity.vbs'

# 先看不改
pwsh -File fix-antigravity-launchers.ps1 -VbsPath ... -DryRun

# 桌面被搬走了加 -ExtraRoots
pwsh -File fix-antigravity-launchers.ps1 -VbsPath ... -ExtraRoots 'D:\Desktop'
```

`-VbsPath` 也可用环境变量 `AGY_LAUNCHER_VBS` 提供。退出码：`0` 完成、`3` launcher 缺失、`4` exe 缺失。

## 为什么需要 launcher 注入

裸起 `Antigravity.exe` 会丢两样东西（实测）：

1. **`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`** —— `language_server.exe` 是 Go 写的，**不读 WinINET**，只认环境变量。没有它，每个 `*.googleapis.com` 调用都变成 `dial tcp ... i/o timeout`。
2. **`--remote-debugging-port=0`** —— 缺了它，AGYStudioDaemon 会判定「需要 CDP 接管」，发 `WM_CLOSE`、等 8 秒、放弃，表现为「莫名其妙崩溃」。

updater 会把 Start Menu 的 `.lnk` 改回裸 exe，所以需要 `fix-antigravity-launchers.ps1` 周期性复位。

## 可移植性

三个脚本都用环境变量解析路径（`USERPROFILE` / `LOCALAPPDATA` / `APPDATA` / `ProgramData`），**没有硬编码用户名或机器路径**。`fix-antigravity-launchers.ps1` 的 launcher 路径由 `-VbsPath` 传入。

## 边界（重要）

补丁改的是**客户端本地判定**。以下两类错误来自**服务端响应体**，打补丁无效：

| 错误 | 来源 | 能否补丁解决 |
|---|---|---|
| `400 FAILED_PRECONDITION` / `User location is not supported` | 服务端按源 IP 判地理位置 | **否**。换出口 IP 才是解 |
| `ineligibleTiers[].reasonCode = UNSUPPORTED_LOCATION` | 同上，写在 `loadCodeAssist` 响应体里 | **否** |
| `403 SUBSCRIPTION_REQUIRED` / `#3501` | 服务端按账号 license 判 | **否**。换号或买订阅 |
| 客户端 `ineligible` 判定 | 本地 `hasValidAuth` 分支 | **是**（`manager` 补丁） |

判断是本地还是服务端，最快的办法：

```bash
curl -s -X POST 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist' \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"metadata":{"pluginType":"GEMINI"}}'
```

响应里出现 `ineligibleTiers` + `reasonCode` → 服务端拒，补丁无用；响应正常但客户端报错 → 才是本地判定，补丁有戏。

## 卸载 / 回滚

- `agpatch.mjs` 首次 apply 会在同目录留 `<file>.agybak`（原版备份）。要还原：把 `.agybak` 覆盖回去。
- `fix-antigravity-launchers.ps1` 每次改 `.lnk` 前留 `.lnk.bak-<时间戳>`。
- 守门状态在 `%LOCALAPPDATA%\AGPatch\`（`state.json` / `watch.log` / `watcher.pid`），删掉即重置。

## 环境

- Windows，Node.js ≥ 18（`agpatch-watch.mjs` 用 ESM + `child_process`）
- `fix-antigravity-launchers.ps1` 需 PowerShell 7（用 `[CmdletBinding()]` 与 `-LiteralPath`）

## License

MIT

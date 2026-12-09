# antigravity-tools

Antigravity 本地判定面补丁 + 服务端判定自检 + 插件加载自检工具集。五个脚本，各管一段，互不重叠。

> 这些工具只改**本地文件字节**。服务端按源 IP 判定的拒绝（`UNSUPPORTED_LOCATION` / `SUBSCRIPTION_REQUIRED`）改不了，见 §边界。

## 组成

| 文件 | 角色 |
|---|---|
| `agpatch.mjs` | **补丁引擎**。幂等、只读优先、等长替换（绝不改文件长度，避免破坏 PE / 签名） |
| `agpatch-watch.mjs` | **守门**。指纹变化检测 → 重打 → 复核 → 原来在跑就重开。常驻循环或单次检查 |
| `fix-antigravity-launchers.ps1` | **快捷方式修复**。把 updater 改坏的 `.lnk` 重新指回带环境注入的 launcher |
| `check-region.mjs` | **服务端判定自检**。换号/换节点前打一次 `loadCodeAssist`，把位置 / 客户端 / 账号三类拒绝翻译成人话与退出码 |
| `check-hooks.mjs` | **插件加载自检**。扫插件目录校验 `plugin.json` 与 `hooks.json` 形态，把「插件装了但钩子全不生效」提前抓出来。纯只读 |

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

```bash
# 换号 / 换节点前：先问服务端「这个 IP 能不能用」（只读，不改任何文件）
node check-region.mjs

# 机器可读（便于在换号脚本里做闸门）
node check-region.mjs --json

# 只测客户端实际用的 daily endpoint，跳过出口 IP 查询
node check-region.mjs --endpoint daily --no-ip
```

退出码：`0` 可以换号、`2` 位置被封（**换节点，别换号**）、`3` token 失效、`4` 探针身份不匹配、`5` 网络不通、`6` 其他 HTTP 错误、`7` 无可用 tier。

**用旧账号的 token 也能测节点** —— 位置判定与具体账号无关，所以「换号之前先测」是有效且推荐的做法。`--endpoint` 也接受完整 URL（`http://127.0.0.1:8080`），便于自测或指向自定义网关。

```bash
# 插件钩子加载自检（纯只读，不执行任何 hook、不改任何插件文件）
node check-hooks.mjs

# 用户插件目录 + 内置插件目录一起扫
node check-hooks.mjs --all

# 看每个插件每个事件的形态判定
node check-hooks.mjs --verbose

# 指定别的插件根目录（可重复）
node check-hooks.mjs --dir "C:\path\to\plugins"

# 接 CI：连 WARN / INFO 也算失败
node check-hooks.mjs --strict
```

退出码：`0` 全部可加载、`2` 有致命问题（该插件 hooks 会被**整份丢弃**）、`3` 目录或插件不存在、`4` 仅警告、`5` 参数错误。

## 插件的 hooks 形态（踩过的坑）

插件装好了、面板里也在，但它的钩子完全不生效（防漂移锚点、锁守卫、提交门禁全静默失效）。原因通常不是插件坏了，而是 `hooks.json` 里某个事件的**形态**写错：

> `hooks.go:350] failed to parse hooks for plugin at <dir>: invalid hook "<组名>": PreInvocation[0]: command hook must specify 'command'`

这条日志有误导性 —— 报的是「缺 command」，但真正的 command 明明写在里层。真因是外层多包了一层 `{"hooks":[...]}`，语言服务器把外壳当 hook 本体去读 command，读不到就**把整份 hooks.json 丢弃**，该插件四类钩子一起不加载。

形态规则（实测，两类事件要求相反）：

| 事件 | 形态 | 正确写法 |
|---|---|---|
| `PreToolUse` / `PostToolUse` | **GROUP**（必须有 `matcher` 外壳） | `[ { "matcher": "run_command\|edit_file", "hooks": [ {type,command,timeout} ] } ]` |
| `PreInvocation` / `PostInvocation` / `Stop` / `SubagentStop` / `SessionStart` / `SessionEnd` / `UserPromptSubmit` / `Notification` / `PreCompact` | **FLAT**（必须扁平，禁止外壳） | `[ { "type": "command", "command": "...", "timeout": 5 } ]` |

一句话记：**工具调用类要 `matcher` 分组，生命周期类直接扁着写**。把 FLAT 类写成 GROUP 形态，就是上面那条日志。

错误 → 正确的 diff：

```diff
  "maga-anchors": {
    "PreToolUse": [ { "matcher": "...", "hooks": [ {...} ] } ],   ← 外壳正确
    "Stop": [ { "type": "command", "command": "..." } ],          ← 扁平正确
-   "PreInvocation": [ { "hooks": [ { "type":"command", "command":"..." } ] } ]
+   "PreInvocation": [ { "type": "command", "command": "...", "timeout": 5 } ]
  }
```

改完**不需要重启**：语言服务器每轮都重读 `hooks.json`，`language_server.log` 里那句 `failed to parse hooks` 消失即生效。UI 面板若还挂着旧快照，`Ctrl+Shift+P` → `Reload Window`。

`check-hooks.mjs` 把这套规则固化成可跑自检，覆盖：

- `hooks.json` / `plugin.json` JSON 合法性
- 顶层是组名层还是事件表（两种都支持）
- 每个事件的形态是否符合上表（`GROUP` / `FLAT` / 混用）
- 每个 hook 的 `type` 是否存在且为 `command`、`command` 是否非空、`timeout` 是否为数字
- `command` 里引用的脚本 / exe 是否真实存在（相对路径按插件目录解析；PATH 里的裸命令不判）
- 组名与 `plugin.name` 不一致、缺 `version` / `displayName` —— 归为 INFO，**实测不影响加载**

## 为什么需要 launcher 注入

裸起 `Antigravity.exe` 会丢两样东西（实测）：

1. **`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`** —— `language_server.exe` 是 Go 写的，**不读 WinINET**，只认环境变量。没有它，每个 `*.googleapis.com` 调用都变成 `dial tcp ... i/o timeout`。
2. **`--remote-debugging-port=0`** —— 缺了它，AGYStudioDaemon 会判定「需要 CDP 接管」，发 `WM_CLOSE`、等 8 秒、放弃，表现为「莫名其妙崩溃」。

updater 会把 Start Menu 的 `.lnk` 改回裸 exe，所以需要 `fix-antigravity-launchers.ps1` 周期性复位。

## 可移植性

五个脚本都用环境变量解析路径（`USERPROFILE` / `LOCALAPPDATA` / `APPDATA` / `ProgramData`），**没有硬编码用户名或机器路径**。`fix-antigravity-launchers.ps1` 的 launcher 路径由 `-VbsPath` 传入；`check-hooks.mjs` 的插件根目录由 `--dir` 覆盖。

## 边界（重要）

补丁改的是**客户端本地判定**。以下两类错误来自**服务端响应体**，打补丁无效：

| 错误 | 来源 | 能否补丁解决 |
|---|---|---|
| `400 FAILED_PRECONDITION` / `User location is not supported` | 服务端按源 IP 判地理位置 | **否**。换出口 IP 才是解 |
| `ineligibleTiers[].reasonCode = UNSUPPORTED_LOCATION` | 同上，写在 `loadCodeAssist` 响应体里 | **否** |
| `403 SUBSCRIPTION_REQUIRED` / `#3501` | 服务端按账号 license 判 | **否**。换号或买订阅 |
| 客户端 `ineligible` 判定 | 本地 `hasValidAuth` 分支 | **是**（`manager` 补丁） |

判断是本地还是服务端，最快的办法是跑 `node check-region.mjs`。手写 curl 也能做，但 **`metadata` 三个字段缺一不可**：

```bash
curl -s -X POST 'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist' \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"metadata":{"pluginType":"CLOUD_CODE","ideName":"antigravity","ideType":"ANTIGRAVITY"}}'
```

**别只发 `pluginType`**（尤其别用 `GEMINI`）。实测对比：

| 请求 metadata | 服务端回 | 容易误读成 |
|---|---|---|
| `{pluginType:"GEMINI"}` | `ineligibleTiers[].reasonCode = UNSUPPORTED_CLIENT` | 「这个号废了」 |
| `{pluginType:"CLOUD_CODE", ideName:"antigravity", ideType:"ANTIGRAVITY"}` | `200`，`ineligibleTiers: []` | —— |

同一个账号、同一个 IP，只因为 metadata 不同，前者报「This client is no longer supported for Gemini Code Assist for individuals，请迁移到 Antigravity」，后者全绿。这是踩过的坑，别拿错误的探针结论去判断账号。

响应里出现 `ineligibleTiers` + `reasonCode` → 服务端拒，补丁无用；响应正常但客户端报错 → 才是本地判定，补丁有戏。

## 卸载 / 回滚

- `agpatch.mjs` 首次 apply 会在同目录留 `<file>.agybak`（原版备份）。要还原：把 `.agybak` 覆盖回去。
- `fix-antigravity-launchers.ps1` 每次改 `.lnk` 前留 `.lnk.bak-<时间戳>`。
- 守门状态在 `%LOCALAPPDATA%\AGPatch\`（`state.json` / `watch.log` / `watcher.pid`），删掉即重置。

## 环境

- Windows，Node.js ≥ 18（`agpatch-watch.mjs` 用 ESM + `child_process`；`check-region.mjs` 用内置 `fetch` + `AbortSignal.timeout`；`check-hooks.mjs` 只用 `node:fs` / `node:path`，无网络无依赖）
- `fix-antigravity-launchers.ps1` 需 PowerShell 7（用 `[CmdletBinding()]` 与 `-LiteralPath`）

## License

MIT

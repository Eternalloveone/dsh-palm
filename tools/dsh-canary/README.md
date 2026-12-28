# DSH 金丝雀（验证 dsh-palm 能在「最新 SDK」上真跑起来）

编译通过 ≠ 能跑起来。这里起一个**独立 DSH_HOME + 独立端口 3099**的宿主，装的是目标版本的
DSH（不是本机 checkout 的那份），专门用来验插件在新 SDK 上的启动与接口。

## 一条命令

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\dsh-canary\start.ps1
```

默认只绑定 `127.0.0.1`，适合本机预览。要让同一 Wi-Fi 的手机访问，可传入电脑网卡上
分配的一个具体 IPv4 地址（脚本会拒绝非本机地址与通配地址）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\dsh-canary\start.ps1 -HostAddress 192.168.4.200
```

手机打开 `http://<电脑局域网 IP>:3099/m/`。这条链路只适合可信的本地网络；不要把 canary
端口转发或公开到互联网。改源码后重新构建并刷新页面；当前宿主不是 Vite HMR 模式。

脚本从金丝雀目录中已安装的 DSH 读取版本，安装同版本的 settings，并链接当前仓库构建的 Palm。
它只挂载 base、web-app 和 dsh-palm，确认 `/m/` 返回 200 且 3099 由新进程监听。
可用 `-Canary <目录>` 改用独立目录。请为每次试验使用专用目录，脚本会写入其中的测试 profile。

先在仓库根目录构建，再在单独的目录安装目标版本。运行 0.4.0-rc.1 需要 Node.js `^24.22.3 || >=26.13.1`。

```powershell
pnpm install --frozen-lockfile
pnpm --filter @eternalloveone/dsh-palm run build
New-Item -ItemType Directory -Force D:\dsh-canary
npm install --prefix D:\dsh-canary --no-audit --no-fund --save-exact @deepseek-ai/dsh@0.4.0-rc.1
```

## 本地预验证

适用于 Windows PowerShell 7 和 Node 24.24。下面命令均在**单独的仓库副本**根目录执行。若日常 web profile 链接源码，直接构建会改变正在服务的文件。用新目录检出待测版本，未提交改动也要包含在副本里。以同一份打包文件依次验证两个宿主，避免重新构建或复用旧 profile。

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$env:CI = '1'
$env:PALM_PLAYWRIGHT = 'C:\path\to\node_modules\playwright'
$env:PALM_CHROMIUM = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$env:PALM_TEST_WORKERS = '2'
$run = Join-Path ([IO.Path]::GetTempPath()) ('palm-qa-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $run | Out-Null
$env:DSH_HOME = Join-Path $run 'build-home'
$env:DSH_AGENTS_HOME = Join-Path $env:DSH_HOME 'agents'
pnpm install --frozen-lockfile
$checks = Get-ChildItem -LiteralPath tools/dsh-canary,tools/mobile-perf,tools/mobile-render-audit -File -Filter '*.test.mjs'
node --test $checks.FullName
Push-Location packages/dsh-palm
try {
  pnpm build
  $meta = npm pack . --ignore-scripts --json --pack-destination $run | ConvertFrom-Json
  $archive = Join-Path $run $meta[0].filename
  Get-FileHash -LiteralPath $archive -Algorithm SHA256
  $pnpmDir = Join-Path $run 'pnpm'
  New-Item -ItemType Directory -Path $pnpmDir | Out-Null
  pnpm pack --pack-destination $pnpmDir
  $pnpmArchive = Join-Path $pnpmDir $meta[0].filename
  Get-FileHash -LiteralPath $pnpmArchive -Algorithm SHA256
  node scripts/adapt-matrix.mjs --local
} finally { Pop-Location }
```

设置 Playwright 安装目录与 Chrome 的真实路径。矩阵会固定一份快照，逐版安装六套 SDK 并检查类型与全量测试。不要向测试环境提供日常的配对材料。每套样本包含一个 140 轮会话、短会话、子会话、空会话、产物、另一个工作区和空工作区。

只设置 `DSH_HOME` 时，DSH 仍可读取上级进程中的服务凭据。对带有 `qa-session.json` 的合成样本，`start.ps1` 通过 [fixture-host.mjs](fixture-host.mjs) 启动安装和 web 子进程，使用独立用户目录并限制继承的环境变量。安装依赖时需要包源，启动后的 web 进程预加载 [local-only.cjs](local-only.cjs)，拒绝发往非回环地址的 TCP 连接。自动验收会核对启动标记。用量入口检查非空标签和错误状态，报告不记录账户金额。没有样本清单的手动预览仍使用原环境。

```powershell
function New-PalmFixture([string]$Name, [string]$Sdk) {
  $dir = Join-Path $run $Name
  New-Item -ItemType Directory -Path $dir | Out-Null
  npm install --prefix $dir --no-audit --no-fund --save-exact "@deepseek-ai/dsh@$Sdk" | Out-Host
  node tools/dsh-canary/fixtures.mjs $dir | Out-Host
  return $dir
}
$targets = @(
  @{ Sdk = '0.4.0-rc.1'; Port = 34751; Mode = 'release' }
  @{ Sdk = '0.3.0-rc.5'; Port = 34752; Mode = 'runtime' }
)
foreach ($target in $targets) {
  $canary = New-PalmFixture $target.Sdk $target.Sdk
  $env:PALM_CANARY_PORT = [string]$target.Port
  $env:PALM_BROWSER_OUT = Join-Path $canary 'browser'
  pwsh -NoProfile -File tools/dsh-canary/start.ps1 -Canary $canary -PalmArchive $archive -Port $target.Port
  try {
    node tools/dsh-canary/probe-compat.mjs $canary
    node tools/dsh-canary/probe-switch.mjs $canary 200
    node tools/dsh-canary/probe-pages.mjs $canary
    node tools/dsh-canary/probe-skins.mjs $canary (Join-Path $canary 'skin-review')
    node tools/dsh-canary/verify-local.mjs $canary $target.Mode
    node tools/dsh-canary/probe-api.mjs
    node tools/dsh-canary/probe-session.mjs
  } finally {
    pwsh -NoProfile -File tools/dsh-canary/stop.ps1 -Canary $canary
  }
}
```

- `probe-compat` 会检查合成数据身份、工作区边界、成员与旧路径算法差异、临时置顶与还原、错误队首拒绝、标题与正文、工具和子会话可见性。遇到明确的 `indexing` 时先验证本地命中仍在，再限时等宿主完成。它只输出差异数量。
- `probe-switch` 在一个 390 × 844 页面往返 140 轮与 6 轮样本，两边各保留一份未发送的草稿。次数可指定 2 到 1,000 的偶数，默认 60。需要观察长时间内存变化时另开一套隔离宿主运行 1,000 次。每 100 次输出一次统计，查看垃圾回收后堆、节点和监听器数量。首次加载等待 1,300 ms，切换后在目标正文出现 475 ms 时检查，保留逐批补齐期间的检查点。错会话、错草稿、重复、页面异常、发送、重新加载、离底大于 2 px 或挂载超过 97 个消息单元均失败。样本含额外交付卡。结果写入样本目录的 `switch-soak.json`，不包含正文、草稿或配对信息。
- `probe-skins` 在独立浏览器中检查皮肤试穿、取消、保存重载、自定义背景和减少动态效果。按 320、390、430 三种宽度检查 30 套皮肤的 9 个界面，结果保存在 `skin-review/skin-checks.json`。
- `probe-pages` 在合成长会话连续加载到第一轮，再回到第 140 轮。触摸后等滚动位置连续 160 ms 不动才记录阅读锚点，翻页后 950 ms 复测，位移上限 24 px。要求 140 轮均挂载过，峰值在 96–97 个单元，回底偏差不超过 2 px。结果见 `walk-stable.json`。
- `verify-local` 自动申请和撤销单次设备，不打印配对值。检查 `verify-release.json` 的 19 项和 `verify-runtime.json` 的 5 项。严格模式缺宿主或浏览器会失败。性能与视觉请串行运行，并复用原视觉基线。将每次运行的 `tools/mobile-verify/reports/`、`tools/mobile-visual/reports/` 结果分开保存。
- `probe-session` 创建空会话并在结束时请求归档，单独运行时确认端口确实属于隔离宿主。停止脚本检查测试目录、进程和监听端口，支持 `-WhatIf`。
- `probe-history` 专用于另建的[只读回放宿主](../../docs/MOBILE-DATA-REGRESSION.md#按手机端实际顺序读完所有历史页)。先验证成员表和列表，再以手机端游标翻到起点，核对正文、工具、回合时钟及重复行。它不在上面的合成会话循环中运行。
- 已有经验证的干净发布提交时，可以在 0.4 测试宿主存活期间执行 `node tools/dsh-canary/verify-local.mjs $canary dry-run $expectedSha`。传入测试过的完整小写提交号。它调用仓库发布脚本并重新跑严格验证，不接受 `--apply`，不提交、不打标签、不推送。

### 复查聊天、附件和历史搜索

在 0.4.0-rc.1 合成样本启动后，先跑下面的检查，再打开命令面板。脚本使用 Chromium 和 WebKit，向隔离宿主暂存一个 4 字节文本附件，检查搜索首条记录、空结果和分段补载，并在浏览器拦截目标操作和编辑重发请求。模拟回执未确认时应保留多行原文，重试应复用请求编号。真实队列和重连另用固定回复样本验证。

```powershell
node tools/dsh-canary/probe-chat-integrity.mjs $canary (Join-Path $canary 'chat-integrity')
```

### 补测斜杠命令

在 0.4.0-rc.1 合成样本宿主上串行运行。脚本会在合成短会话里执行无参数的 `/目标` 和 `/goal` 查询，产生查询记录。技能请求在浏览器里拦截，分别模拟已受理和缺少回执，验证草稿处理。另覆盖慢网切换、失败重试、未知命令、模型、权限和文件入口。WebKit 安装方法见下节。

```powershell
node tools/dsh-canary/probe-commands.mjs $canary chromium
node tools/dsh-canary/probe-commands.mjs $canary webkit
```

### 补测限速、横竖屏和 WebKit

用上面已启动的合成样本，在停止宿主前依次执行下列命令。单次配对要串行申请。Chrome 沿用 `PALM_CHROMIUM`，WebKit 需安装当前 Playwright 对应的版本。下面的安装目录只供此次验证使用。

```powershell
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $run 'qa-engine'
node (Join-Path $env:PALM_PLAYWRIGHT 'cli.js') install webkit
node tools/dsh-canary/probe-viewport.mjs $canary chromium
node tools/dsh-canary/probe-viewport.mjs $canary webkit
```

每次用独立浏览器上下文，启用触摸和减少动画，像素比 2，禁用 Service Worker 和 HTTP 缓存。探针拦截外部 HTTP 请求和模型发送。Chrome 浅色组模拟 4 倍 CPU 降速、125 ms 延迟、每秒下载 250,000 字节和上传 64,000 字节。WebKit 暗色组不施加限速。首屏计时到消息首次出现在聊天可视区域，保留原始耗时，不套用常规门禁的首屏预算。

在 390 × 844、390 × 492、844 × 390、320 × 568 和恢复竖屏后观察页面，再切换两份草稿并刷新。每次在目标正文出现后固定等 1,800 ms，检查输入框可见、页面宽度、归属、草稿、消息数、重复行和底部偏差。两份结果位于样本目录的 `viewport-chromium.json` 和 `viewport-webkit.json`，应各有 10 条记录且 `passed` 为真。视口缩短只检查布局。系统键盘、实际触摸手感和移动 Safari 仍需[实体设备验证](../../docs/MOBILE-DEVICE-SOP.md)。

### 同一手机页面升级和回退

用全新的 0.3.0-rc.5 样本和两个可信的本地安装包。下面示例从 npm 取得已发布的 2.1.0 包，候选包沿用上面的 `$pnpmArchive`。工具仅在这个新目录中更新插件和测试 profile 的锁文件，自动启动与停止测试宿主。已有 profile、设备记录或启动记录的目录会被拒绝。

```powershell
$upgrade = New-PalmFixture 'upgrade' '0.3.0-rc.5'
$release = npm pack '@eternalloveone/dsh-palm@2.1.0' --ignore-scripts --json --pack-destination $run | ConvertFrom-Json
$priorArchive = Join-Path $run $release[0].filename
Get-FileHash -LiteralPath $priorArchive -Algorithm SHA256
node tools/dsh-canary/probe-upgrade.mjs $upgrade $priorArchive $pnpmArchive
```

检查同一回环地址、浏览器上下文和设备配对下的应用入口、会话、草稿、切换、立即刷新、断网重载、重连和回退。旧版本先等草稿实际写入再升级。报告位于样本的 `upgrade-results.json`，不含草稿正文或配对材料。测试在回退到旧版本之后撤销临时配对，并停止宿主。实体手机上的系统安装、后台回收和键盘仍须另验。

### 本机固定回复与真实队列

为 0.3 和 0.4 分别创建从未启动过的样本。下面命令会在**隔离样本**中创建和归档会话，发出固定测试文本，模拟响应丢失和离线重连。宿主与回复服务只监听回环地址，使用随机端口，宿主子进程采用独立环境并限制外连。验证前检查当前模型为本机固定回复，整个过程不需要真实模型服务或账户。

```powershell
foreach ($sdk in '0.3.0-rc.5', '0.4.0-rc.1') {
  $delivery = New-PalmFixture "delivery-$sdk" $sdk
  pwsh -NoProfile -File tools/dsh-canary/start.ps1 -Canary $delivery -PalmArchive $pnpmArchive -PrepareOnly
  node tools/dsh-canary/probe-delivery.mjs $delivery --running
}
```

保留 `--running` 可增加运行中入场、过程卡、历史和切换采样。停止后，0.4 核对正确队首的恢复，0.3 核对保留队列、刷新与撤回。手动检查回执和重连自动核实各用一条会话，核对一次受理、历史中唯一的请求和两页显示。RPC 总次数随状态轮询变化。另见[五阶段回归记录](../../docs/MOBILE-DSH-04-REGRESSION.md)与[实体手机验收](../../docs/MOBILE-DEVICE-SOP.md)。

## 验收（宿主起着的时候跑）

```powershell
node tools\dsh-canary\probe-api.mjs       # 7 项，含搜索和预设列表
node tools\dsh-canary\probe-session.mjs   # 14 项，含空会话、历史、子代理、送达与归档
```

两个探针只访问回环地址，默认端口为 3099，其他端口用 `PALM_CANARY_PORT` 指定。
每次探针都会申请配对、接受配对并在退出前撤销自己的临时设备。会话探针会在隔离目录内创建空会话并归档，不发送模型请求。
接口报错或关键字段不符合预期时，探针以非零状态退出。排查启动失败可查看金丝雀目录中的
`canary.err.log`。请勿分享含启动令牌的 `canary.out.log`。

## 2026-12-27 早期实测（DSH 0.4.0-rc.1 + Palm 工作区源码）

Windows、Node 24.24.0 下，独立宿主启动成功。两个探针分别通过 7/7 和 13/13，
`mobile.sessionState` 可读取刚创建且没有聊天记录的会话。空设备库在验证后仍为零台。 后续探针增加归档核对，见[候选包复测](../../docs/MOBILE-DSH-04-REGRESSION.md)。

## 2026-12-15 实测（DSH 0.3.0-rc.2 + dsh-palm 2.1.0）

| 检查 | 结果 |
|---|---|
| 宿主启动 | ✅ 独立 HOME + 3099，约 4 秒 READY |
| 插件加载 | ✅ `[dsh-palm] device store: 1 device(s)`、依赖自检全 ok |
| `mobile.preferences` / `runningSessions` / `finishedRuns` / `workspace.list` / `session.list` | ✅ 5/5 |
| 新建会话后 `readChat` / `turnOutline` / `turnState` / `inbox` / `pending` | ✅ 5/5 |
| `mobile.sessionState` | ⚠️ 空会话返回 `unavailable`（与版本无关，原因同上） |
| 日志里的 settings / mux 报错 | 无 |

## 2026-10-29 实测（DSH 0.2.2-alpha.2 + dsh-palm 1.7.0）

| 检查 | 结果 |
|---|---|
| 宿主启动 | ✅ `dsh web: http://127.0.0.1:3099` |
| 插件加载 | ✅ `[dsh-palm] device store: 1 device(s)`、`依赖自检 … all ok` |
| `mobile.preferences` / `runningSessions` / `finishedRuns` / `workspace.list` / `session.list` | ✅ 5/5 |
| 新建会话后 `readChat` / `turnOutline` / `turnState` / `inbox` / `pending` | ✅ 5/5 |
| `mobile.sessionState` | ⚠️ 空会话返回 `unavailable` —— 与版本无关：新会话还没有日志，宿主侧 `readChatTailPage` 本来就返回 undefined |
| 日志里的 settings / mux 报错 | 无 |

## 两个 PowerShell 5.1 的坑（都踩过）

- `$HOME` 是只读自动变量：脚本里别用 `$Home`，否则路径会算成 `$HOME\profiles\web`；
- `Set-Content -Encoding utf8` 会写 BOM，宿主读 profile JSON 直接报错：用 `.NET` 的
  `UTF8Encoding($false)` 写无 BOM。

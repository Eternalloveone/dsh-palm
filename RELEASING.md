# 发布清单（dsh-palm）

候选提交标题用 `vX.Y.Z: release dsh-palm (...)`。保留已推送的中间提交，验证和打标使用同一个完整 SHA。
下面按顺序做，任何一关红了就停，不要往下走。

## 0. 开工前确认

| 检查 | 命令 | 期望 |
|---|---|---|
| 工作区干净 | `git status --short` | 空 |
| 分支与远端同步 | `git fetch origin main && git status -sb` | 候选分支包含 origin/main，正式发布前确认可以快进 |
| 版本号 | `node -p "require('./packages/dsh-palm/package.json').version"` | 与要发的号一致 |
| 上一版 tag | `git tag --list "v*" | tail -3` | 上一版在，便于写 changelog |

## 1. 文档归位

| 文件 | 要动什么 |
|---|---|
| `CHANGELOG.md` | `## [Unreleased]` 全部并入新版小节；标题写 `## [X.Y.Z] - YYYY-MM-DD`；Unreleased 留空并写「暂无」；底部补 `[X.Y.Z]:` 链接 |
| `COMPATIBILITY.md` | 兼容矩阵加一行（含实测证据与退化说明）；「版本带说明」换成新版的值；引擎/peer 与实际一致 |
| `README.md` / `README.en.md` | 特性列表、验收入口、破坏性变更（若有） |
| `packages/dsh-palm/package.json` | `version`、`dsh.engines.dsh`、`peerDependencies` 一处都不能漏 |
| 工具 README | `tools/mobile-verify/README.md`、`tools/dsh-canary/README.md` 的实测结论与当前版本对齐 |

## 2. 固定候选与隔离构建

逐项审查并按路径暂存，检查 `git diff --cached --check` 后在 test 提交。保存 `$sha = git rev-parse HEAD` 的 40 位值。在独立、干净的检出中工作，避免改写日用 profile 链接的 lib。使用锁文件安装依赖并按 [canary 指南](tools/dsh-canary/README.md) 生成夹具和候选包。

核对 npm 和 pnpm 包的文件清单、运行文件内容、版本和 peer 声明。应包含 lib 与资源，排除源码树、测试、探针、私有数据和 sourcemap。记录候选归档 SHA-256 并与灰度安装内容逐文件比对。

## 3. 发布前验证

- 在包目录运行 `node scripts/adapt-matrix.mjs --local`，逐项检查六组 SDK 的安装、类型检查与测试。在独立检出中复现 CI 的 Node 版本与检查项。
- 从仓库根目录对隔离的 0.4.0-rc.1 执行 `node tools/dsh-canary/verify-local.mjs $canary dry-run $sha`。核对严格发布检查全部通过（2.2.0 为 19 项）。另在 0.3.0-rc.5 检查旧接口，覆盖搜索、历史补载、斜杠命令、皮肤、离线投递和 2.1.0 升降级。
- 对同一候选包做 24 小时灰度，成功率至少 95%，最后一次成功距今不超过 30 分钟。复核探针覆盖与间隔、24 小时内的生命周期工具自测、真实手机验收记录。单独记录中文选词、附件、PWA 冷启动、离线恢复、通知和滚动。
- 发现失败先修复。候选变更后重新固定 SHA 和包摘要并重新验证。

## 4. 正式发布前确认

仅在验收通过且获准发布后，确认 origin/main 没有新分叉、远端无同名 tag、npm 尚无目标版本，再快进 main。保留预演时记录的 $sha，禁止以新 HEAD 覆盖。

```powershell
git switch main
git merge --ff-only test
if ($LASTEXITCODE -ne 0 -or (git rev-parse HEAD) -ne $sha) { throw 'Candidate mismatch' }
```

## 5. 发布（推送 main 和精确 tag，由 CI 发布）

**不要在本机跑 `npm publish`。** npm 页面上的绿色「Provenance」徽章只在发布当下由 CI 的 OIDC 证明生成，事后补不了：本机手发出来的版本永久缺徽章（2.0.0 就是这么丢的——18:12 手发，CI 18:18 才开跑，发现版本已存在就跳过了带证明的发布；1.2.0、1.3.1 同病）。

这道护栏现在有牙齿：`packages/dsh-palm/package.json` 的 `prepublishOnly` 会跑 `scripts/publish-guard.mjs`，在本机执行 `npm publish` / `pnpm publish` 直接 exit 1 并告诉你改成推 tag（CI 里 `GITHUB_ACTIONS=true` 才放行）。只有真应急才用 `PALM_ALLOW_LOCAL_PUBLISH=1` 绕过——该版本不会有徽章，记得在 release notes 里写明。

```powershell
node scripts/release.mjs --from-head --preserve-history --expect-sha $sha --apply --push --gh-release
```

推完去 Actions 看 `publish` 工作流跑完（质量门禁 + 真发，约 5–15 分钟，排队久时更慢），再验三样：

```powershell
npm view @eternalloveone/dsh-palm version                      # 应等于新号
npm view @eternalloveone/dsh-palm peerDependencies             # 应是新版声明
npm view @eternalloveone/dsh-palm dist.attestations.url --json  # 必须非空 → 徽章在
```

第三条输出**空**就是没有 provenance：该版本只能留白，改发下一个补丁版，别指望事后打补丁。

万一在别处手发了一个版本：CI 的 `Check whether this version is already on npmjs` 会**直接报红**并说明原因（不再静默跳过），按红字提示 bump 补丁版重发即可。

## 6. 发布后回归（用已发布的包，不是本地链接）

```powershell
# 在正式宿主的 profile 里把依赖从 link 改成版本号，重新安装，重启，再跑一次 sweep
# tools\dsh-canary\start.ps1 也可以指向已发布版本，验证 npm 包本身能加载
```

## 7. 回滚

| 情况 | 动作 |
|---|---|
| 刚 publish 就发现严重问题 | `npm deprecate @eternalloveone/dsh-palm@X.Y.Z "原因，请用 X.Y.(Z-1)"`（npm 不允许删版本，只能弃用） |
| 宿主升级后表现为「插件整块消失」 | 先用 `dsh plugin allow-version` 给精确豁免兜底，再发补丁版 |
| 手机端行为异常 | 让用户看 `设置 → 关于` 里的构建号，比对宿主 `/m/` 里的 `?v=`，先排除「跑的是旧包」 |

## 8. 常见坑（都踩过）

| 坑 | 现象 | 处理 |
|---|---|---|
| PowerShell 5.1 写 UTF-8 带 BOM | 宿主读 profile/JSON 直接 `SyntaxError: Unexpected token '﻿'` | 用 `.NET` 的 `UTF8Encoding($false)`，或本仓 `write`/`edit` 工具 |
| `$HOME` 是只读 | 脚本里 `$Home = ...` 报错，路径算成 `$HOME\profiles\web` | 换变量名 |
| 宿主编译产物不重载 | 改了 host 侧代码但手机行为没变 | 宿主侧改动必须重启 dsh；手机侧改动刷新页面即可 |
| 本地门禁全绿、CI 却红 | `pnpm verify` 原来**不含** gitleaks，而 CI 的 `release-preflight` 会用
它扫密钥；一个「名字带 `_KEY` 的 localStorage 常量」被判成泄露的密钥，本地 8/8 全绿，
push 之后 CI 直接红（2026-10-29 实测） | 现在 `pnpm verify` 第 7 步就是
`secret scan (gitleaks / builtin)`：有 gitleaks 就用它，没有就内置规则兜底
（高置信度凭据判失败；「名字像密钥」只提醒）。误报在该行加 `//gitleaks:allow` |
| 重启脚本会把验证脚本一起杀掉 | `restart-dsh.ps1` 结束整棵进程树，挂在它下面的
「重启后自动复验」脚本会在 `stopping DSH pids: …` 处直接消失（日志只有半截） | 重启与复验**分开**：
先让用户/独立进程触发重启，重启完成后再由当前会话手动跑探针与验收 |
| 本地先 `npm publish` 再推 tag | npm 页面没有绿色 Provenance 徽章；Actions 里 `Publish` 步骤 skipped，整条 run 还是绿的（2.0.0 实测：18:12 手发，CI 18:18 才开跑，版本已存在 → 跳过带证明的发布） | 徽章不可补，只能发下一个版本；发布一律只推 tag，见第 5 节 |
| 手机开着旧包 | 代码已修、手机还是老行为 | `build-refresh` 会自动换一次（可见时 5 分钟/切前台/联网）；也可手动彻底刷新 |
| 验收脚本自己时好时坏 | 同一用例间歇性失败 | 先怀疑用例（滚动位置、cookie 值、Playwright 自动滚动），别急着放宽阈值 |

# dsh-palm × DSH 版本兼容表

## 兼容矩阵

| dsh-palm 版本 | 兼容的 DSH 版本 | 验证状态 | 运行时契约命名 | 配对设备是否沿用 | 备注 |
|---|---|---|---|---|---|
| v0.4.2 – v1.2.0 | **0.1.1-rc.1**（0.1.1-rc 线） | ✅ 发布时实测 | `remote-web-ui` | 是 | 0.1.5 及以后需升级到 v1.3.0（旧 API 已移除） |
| v1.3.0 – v1.5.2 | **0.1.5-rc.1 – 0.1.7-rc.1**（0.1.5-rc 线与 0.1.7 线） | ✅ 实测：0.1.5-rc.2（typecheck 0 错 + build + 测试 1156/1165）、0.1.5-rc.3 与 0.1.7-rc.1（容器矩阵 PASS：11 契约 + 真配对 + host-rpc + mux-stream；**生产实跑 0.1.7-rc.1**：21 个设置命名空间（含 palm/see-image/subagent-model）、GUI 门禁 5/5 PASS、`/m/`→200、`/api/pair/status`→200、未激活 0 与 disabling 0） | `dsh-palm` | **否** — 升级后需重新扫码配对一次 | 与 dsh-remote-web-ui / dsh-webui 命名与依赖解耦；0.1.7 线仅需放宽 peer 上界（0.1.6 起新增插件版本门，声明窄会被直接跳过）；在 0.1.7-rc.1 上手机端权限面板缺失（见下行 v1.5.3） |
| v1.5.3 | **0.1.5-rc.1 – 0.1.7-rc.1**（同上） | ✅ 实测：0.1.7-rc.1 生产过程（`mobile.readChat` 的 `projections.values.permissions` 已带 `options`、手机端权限胶囊与权限面板恢复；本地门禁 8/8 PASS、1188 测试通过 / 9 跳过） | `dsh-palm` | **否** — 同上一行，升级后需重新扫码配对一次 | 0.1.7-rc.1 起 `permissions` 投影的 wire 收窄为 `{currentValue}`（选项搬到进程级 `permissionPresets.catalog()`）：**v1.5.2 及以前手机端权限胶囊与权限面板整块不渲染**（桌面端正常、两端都不报错），v1.5.3 起在宿主侧补挂进程目录恢复 |
| v1.5.4 | **0.1.5-rc.1 – 0.2.0-rc.2**（0.1.5-rc 线、0.1.7 线与 0.2.0 线） | ✅ 实测：0.2.0-rc.2 容器矩阵（改前 BOOT-FAIL —— 版本门读 peer 把整包跳过；改后 install ok + boot yes + 11 契约全 ok + 真配对，80s PASS）；0.1.7-rc.1 生产实跑沿用 v1.5.3 结论（本地门禁 8/8 PASS、1188 测试通过 / 9 跳过） | `dsh-palm` | **否** — 同上一行，升级后需重新扫码配对一次 | 0.2.0 线仅需放宽 peer 上界（`<0.1.8-0` → `<0.2.1-0`），**运行时零改动**；0.2.0 把自动化任务移到可选插件包，未装时「任务完成/失败」推送不触发（功能层，不是故障）；应急可在 0.2.0 上用 `dsh plugin allow-version` 给旧版本开精确豁免 |
| v1.6.0 | **0.1.5-rc.1 – 0.2.1-rc.2**（0.1.5-rc 线、0.1.7 线、0.2.0 线与 0.2.1 线） | ✅ 实测：本地门禁 8/8 PASS（install / build / coverage / typecheck / audit / hygiene / pack / commitlint）、1227 测试通过 / 9 跳过、构建出 618100 B 的 mobile bundle；**0.2.1-rc.2 容器矩阵实测 PASS**（2026-10-18，162s：install ok + boot yes + 11 契约全 ok + 真配对成功）；0.2.1-alpha.2 上放宽上界后探针 PASS | `dsh-palm` | **否** — 同上一行，升级后需重新扫码配对一次 | 本轮新增手机端步骤时间线与回合尾报告；peer 上界 `<0.2.1-0` → `<0.2.2-0`，运行时零改动 |
| v1.7.0 | **0.2.1-rc.2 – 0.2.2-alpha.2**（推荐窗口）；**0.1.5-rc.2 – 0.2.2-alpha.2** 可编译可跑 | ✅ 实测：容器矩阵逐版本装 SDK 后跑 `tsc` + 全量单测（0.1.5-rc.2 / 0.1.7-rc.2 / 0.2.0-rc.1 / 0.2.1-alpha.1 / 0.2.1-rc.2 / 0.2.1-rc.4 / 0.2.2-alpha.2：**全部 0 错误、2109 测试通过**）；手机端验收 **41/41**（连续多轮稳定）；**0.2.2-alpha.2 金丝雀真跑 PASS**（独立 HOME + 3099：宿主启动、插件加载、手机端 5/5 接口、建会话后 readChat/turnOutline/turnState/inbox/pending 全通、日志零报错） | `dsh-palm` | **是** — 配对设备继续沿用 | 0.2.x 删了三个 API（`SessionControlBaseline.queues/jobs`、`SettingsController.canOpenAgentPresetDirectory`、`SettingsForms.installSection`），v1.7.0 已改造完毕：mux 只镜像 projections（排队/后台任务走手机端直读通道），设置页改用 `configure({auto})` + `settings/document-updated`，目录探测两代都试。**0.1.x 仍能编译能跑但有两处退化**：宿主侧设置表单注册不了、后台任务完成推送降级为轮询 —— 故 `dsh.engines.dsh` 与 peer 下界都定在 `0.2.1-rc.2`。旁注：宿主开头的插件版本门还会把不满足 `peerDependencies` 的包整块跳过，0.2.0-rc.x 想用需 `dsh plugin allow-version` |
| **v2.0.0** | **0.2.1-rc.2 – 0.2.2-alpha.2**（沿用 v1.7.0 窗口，本轮未重跑容器矩阵） | ✅ 本地实测（2026-11-17）：`typecheck` 0 错、全量单测 **4262 通过 / 10 跳过**（370 文件）、渲染契约门禁 **6/6**（`chatViewLines 4386`、`layoutReads 50`、`scrollTopWrites 4`、`pxLiterals 1671`、`effects 25`、`cssLayers 0`）、行预算 19 文件 + 20 目录达标、`pnpm build` exit 0、`npm pack` **3.23 MB / 1401 文件**（无 sourcemap、无测试文件） | `dsh-palm` | **是** — 配对设备继续沿用（2026-11-11 撤销过的那台需重扫） | 2.0.0 只动 UI 与性能层（首屏一次成型、消息列表虚拟窗口、**24 套皮肤其中 16 套带独立素材层**、实时自愈），**未新增宿主 API 依赖**，与 v1.7.0 同一组 peer；缓存 `historyArchive` v2→v3，旧缓存首次进会话重拉；2026-11-17 渲染管线重构（阅读读数/交付相位/状态条收成纯投影、五项契约门禁、`pnpm verify:gate` 一条命令），**渲染行为无变化**；错误上报改为只写盘不推送（探测类告警默认只作证据，仅 send-no-echo / turn-duplicate 仍告警） |
| **v2.1.0** | **0.2.1-rc.2 – 0.3.0-rc.2** | ✅ 实测（2026-12-14）：`tsc` 在 0.2.2-alpha.2 与 0.3.0-rc.2 上均 **0 错误**；**0.3.0-rc.2 宿主真跑**（独立 HOME + 3099）：palm 加载、依赖自检全 ok、`/m/` 200（无需宿主登录 Cookie）、配对 / 建会话 / `events.mux` 投影帧全通；本机 0.3.0-rc.2 生产宿主上 `mobile.sessionState` / `session.history` 实测 ok；2026-12-15 复跑：`typecheck` 0 错、全量单测 **4318 通过 / 10 跳过**、`pnpm build` exit 0、`pnpm verify --profile release` **20/20**（真机 8 层缺 `PALM_PAIR` 跳过）；同日 `verify:mobile` **67 条全绿（65 通过 / 2 数据条件跳过）**、SDK 适配容器矩阵 5 个版本（含 0.3.0-rc.2）`tsc` 0 错 / 单测 **4318 通过 / 10 跳过**、0.3.0-rc.2 独立金丝雀 probe-api 5/5 + probe-session 5/6（`sessionState` 空会话为已知行为） | `dsh-palm` | **是** — 配对设备沿用 | 2.1.0 = 0.3.0 兼容 + 6 套移植皮肤（Gruvbox 暗 / Nord / Dracula / Solarized 亮 / 玫瑰松 黎明 / 永恒森林，来自 math-lrz/dsh-theme-pack · MIT，共 30 套）。兼容层三处：`ModelCatalog` 读取双路（`modelController.catalog()` 优先，退回 `session.modelCatalog()`）、projection 帧 `changes[]` 与 `key/value` 双形状、路由 `auth: anonymous`（0.3 默认要求桌面登录 Cookie）。0.2.x 行为不变。注意：0.3.0 宿主对所有路由拒绝 `Sec-Fetch-Site: cross-site`——Android 已安装 PWA 冷启动首次导航即此形态（上游 discussion #5362），反向代理需只对 `GET+navigate+/m/` 归一化该头；多入口时 Host 要钉成各自入口的 authority（见远程访问手册）。 |
| **v2.2.0** | `>=0.2.1-rc.2 <0.4.0-0 || 0.4.0-rc.1` | 候选验证范围为六组 SDK，运行时抽测 0.3.0-rc.5 和 0.4.0-rc.1 | `dsh-palm` | 是 | 搜索和队列恢复按宿主能力提供，详见下文 |

（本表为权威版本对应，`package.json` 的 `peerDependencies` / `dsh.engines.dsh` 为机器可读声明。**同一版本带内、运行时契约未变的版本合并为一行**——契约命名或兼容版本带发生变化时才新增行。）

## 版本带说明

### 2.2.0 兼容范围

SDK 矩阵使用 `--legacy-peer-deps` 隔离测试。npm 严格解析 peer 时对预发布版本有额外限制，不能据此推断区间内每个预发布版均可直接安装。

DSH 0.4.0-rc.1 使用 `session.searchStream`、`session.events` 和 `subagents.listDescendants`。Palm 汇总搜索批次、复用首屏事件页，只向子代理列表返回直接子节点。旧版宿主仍可使用 `search`、`page` 和 `listChildren`。不需要修改已有配对或对 Palm 设置版本例外。

在本次隔离样本中，0.3.0-rc.5 的 `session.search` 返回 `available: false`，手机的 `mobile.search` 仍可使用本地索引并返回 `source: 'index'`。0.4.0-rc.1 可在宿主索引构建期间先显示本地命中，完成后再更新结果。队列恢复按钮取决于宿主的 `resumeQueue` 能力和当前队首，本次在 0.4.0-rc.1 上验证恢复。详细范围见[五阶段回归记录](docs/MOBILE-DSH-04-REGRESSION.md)。

| 声明 | 当前源码 |
|---|---|
| `engines.dsh` 和 `dsh.engines.dsh` | `>=0.2.1-rc.2 <0.4.0-0` 或 `0.4.0-rc.1` |
| peer `@deepseek-ai/cordis` | `>=4.0.5 <5` |
| peer `@deepseek-ai/dsh-client-ui-slots` 和 `@deepseek-ai/dsh-settings` | 与 `engines.dsh` 一致 |
| peer `react` / `react-dom` | `^18.2.0` 或 `^19.0.0`，手机端独立构建仍使用 React 18 |
| devDeps（编译期） | `@deepseek-ai/dsh-*` 使用 `0.4.0-rc.1`，预设类型来自 `dsh-agent-preset-registry` |
| Node.js | `^22.19.0 \|\| >=24.0.0` |

> **为什么下界是 0.2.1-rc.2 而不是 0.1.5**：v1.7.0 把设置页注册与 control 流解析改到了 0.2.x 的 API 上。
> 0.1.x 下编译与单测仍全绿（见矩阵），但宿主侧设置表单注册不了、后台任务完成推送退化为轮询，
> 所以门与 peer 都收在 0.2.1-rc.2 起；0.1.x 想继续用请留在 v1.6.4。
>
> **0.4 预览版**仅开放已验证的 `0.4.0-rc.1`，宿主需要 Node `^24.22.3 || >=26.13.1`。
> 升级时先运行适配矩阵和独立宿主探针，再根据结果更新声明。

## 复现一次兼容结论

```powershell
# 容器里按目标 DSH 版本重装 SDK，再跑 tsc + 全量单测
docker run --rm -v "<repo>:/repo:ro" -v dsh-palm-npm:/root/.npm node:24-bookworm `
  bash /repo/docker-adapt-check.sh 0.4.0-rc.1

# 边界版本一次跑完
node packages/dsh-palm/scripts/adapt-matrix.mjs

# 「真能跑起来」：起一个独立 HOME + 3099 的金丝雀（见 tools/dsh-canary/README.md）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\dsh-canary\start.ps1
node tools\dsh-canary\probe-api.mjs
node tools\dsh-canary\probe-session.mjs
```

## 运行环境要求（v2.1.0）

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | `^22.19.0 \|\| >=24.0.0`（`engines`） | 构建/独立运行；DSH 装配环境已满足 |
| 包管理器 | `pnpm@11.7.0`（`packageManager`） | 构建约定 |
| DSH 装配 | web profile（`cordis.patch.yml` 插入插件行） | dsh-palm 宿主半运行在 DSH 进程内 |
| 桌面 GUI | 必须提供 `sidebar.footer.action` seat（dsh-webui 系 UI） | client 半的桌面配对入口挂在该槽位；依赖 GUI 的 `window.__ModuleLoader__` 装载 |
| 手机端浏览器 | 现代浏览器：PWA 需 HTTPS；Web Push 需 Android Chrome/Edge/Firefox 或 iOS Safari 16.4+ installed PWA | `/m/` 端到端要求 |
| 公网/隧道入口 | Tailscale / Cloudflare Tunnel / FRP 任一（可选） | 手机不在同一局域网时的配对与访问 |

## 插件/组件依赖（v1.7.0）

### host 半（DSH 进程内，注入的服务）
| 服务（`ctx` inject） | 提供包 |
|---|---|
| `webServer` | `@deepseek-ai/dsh-host-webserver`（peer 仅类型） |
| `sessionController` / `workspaceController` / `settingsController` | `@deepseek-ai/dsh-api-session-controller` / `dsh-api-workspace-controller` / `dsh-api-settings-controller` |
| `agentPresets` | `@deepseek-ai/dsh-agent-preset-registry` |
| `subagents` | `@deepseek-ai/dsh-subagent` |

### client 半（浏览器半，`dsh.client.inject` 服务提供者）
`dsh-api-remotes`、`dsh-client-connection`、`dsh-client-locale`、`dsh-client-ui-renderer`、`dsh-client-ui-settings`
（运行时由 DSH shell 装配注入；dsh-palm 代码仅以结构化类型访问，不静态依赖）

### 官方 peer 依赖
`@deepseek-ai/cordis`、`@deepseek-ai/dsh-client-ui-slots`（类型）、`@deepseek-ai/dsh-settings`、`react`、`react-dom`

### 自有运行时依赖（与 DSH 无关）
`clsx`、`qrcode.react`（配对二维码）、`schemastery`（配置 schema）、`web-push`（L2 通知）、`zod`

### 可选外部通道（通知/入口，非依赖）
WxPusher / Server酱 / Bark / Telegram / PushPlus（降级保留）（L3 通知）、FCM（Web Push 后端）、Tailscale / Cloudflare Tunnel / FRP（入口）

### 备注
- `mobile/` 半：**零** `@deepseek-ai` 依赖，纯自有 `/m/api` + SSE 契约。
- 配对持久化：`$DSH_HOME/dsh-palm-devices.json`；settings 段 `dsh-palm`（`settings.yaml`）。
- 与 dsh-remote-web-ui 的关系：**无**包依赖；仅 README/NOTICE 保留 Apache 衍生署名。

## DSH 升级时核对（每次 DSH 升级只需查这 5 处）

1. `src/api-proxy-adapter.ts` — 5 个 controller 服务名与方法签名（session / workspace / settings / agentPresets / subagents）
2. `src/index.ts` — `ctx.settings.installSection` 调用签名
3. `src/client/index.ts` — `SlotMap` 的 `sidebar.footer.action` shape + `package.json` 的 `dsh.client.inject` 列表
4. `package.json` — peer 版本带是否需放宽（`pnpm-workspace.yaml` 的 minimumReleaseAgeExclude 同步）
5. **投影（session projections）的 wire 形状** — 每个 key 的字段增删都算契约：0.1.7-rc.1 就把 `permissions` 从 `{options, currentValue}` 收窄成 `{currentValue}`（选项搬到进程级 `permissionPresets.catalog()`），插件若仍按旧形状解析，手机端会**静默少一块界面**（桌面端正常、两端都不报错）。判定：用手机配对凭据打 `mobile.readChat`，看 `projections.values` 里各 key 是否仍是客户端解析的形状。

判定方式：`plugin-compat-check.mjs`（Docker 全装配 + HTTP 200 实测）；0.1.x 内小迭代大概率直接通过。

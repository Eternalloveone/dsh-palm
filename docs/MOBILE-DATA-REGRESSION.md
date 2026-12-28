# DSH Palm 数据与渲染回归

这份记录对应 2026-12-27 的 Windows 本地复测。检查范围从宿主日志、投影、列表与搜索，到 HTTP、SSE、客户端缓存、待发队列和屏幕上的消息。入口是 `packages/dsh-palm/src/mobile/index.tsx`，下表中的源码路径相对 `packages/dsh-palm/src/`。

## 复现过的故障和修复位置

| 场景 | 可见后果或数据风险 | 修复与验证重点 |
| --- | --- | --- |
| 冷启动同时读历史和接实时帧 | 首屏缺最后一条，或老请求返回后把新消息覆盖 | `chat-window.ts`、`mobile-log-source.ts` 与 `mobile/api/mobile-session-state.ts` 固定读盘边界，合并在途读取，补齐读取期间的新事件。失效前的读取不能重新填充缓存。验证页面裁剪、空尾页、无可见行的事件和重复帧。 |
| 大日志、半行和压缩尾帧 | 半个 UTF-8 字符、未写完的记录会扰乱分页，整文件解压可用尽内存 | `session-log-tail.ts` 从尾部找完整行或完整 zstd 帧。压缩扫描和解码量分别限制在 16 MiB。最新完整帧超限时走错误和回退路径，避免把较早的片段当作最新结果。压缩回归用合成日志，测试不依赖用户的会话。 |
| 缓存片段与宿主尾页间存在空档 | 旧片段 1–16 与新片段 499–501 直接连起来，读者以为中间没有记录 | `mobile/session/history-continuity.ts`、`history-cache.ts`、`cached-tail.ts` 检查事件边界和逻辑行重叠。分离的片段保留新尾页并让用户继续向前翻页。相同回合和步骤按逻辑身份合并。 |
| 多个请求共享结果，或 A → B → A 快速切换 | 旧响应清掉新请求，标题、草稿、附件或录音回调串到其他会话 | `mobile/data/` 和 `mobile/views/chat/hooks/` 按调用方处理取消，异步写入前检查所属会话与请求版本。发送回执只消费发出时的内容。 |
| SSE 重连、快速断开重开 | 丢帧、重复卡片，界面错误显示任务还在执行 | `mobile/stream/mux.ts`、`mobile/render/messages.ts` 和 `use-chat-stream.ts` 拒收旧连接回调，按序号补缺，合并历史和实时事件，区分离线缓存和已确认运行态。 |
| 长会话滚动、搜索、加载更早内容 | 消息节点不断增长，锚点跳动，搜索漏掉窗口外的消息或漏掉同行第二个词 | `use-row-window.ts`、`chat-rows.tsx`、`use-stick-to-bottom.ts` 与 `use-search-marks.ts` 限制挂载范围，按实测行高补位。按消息身份和命中序号定位，加载更早内容时保持可见行的屏幕位置。 |
| 流式输出反复合并整页 | 长对话中每个增量都扫描已完成的消息正文 | `use-chat-session.ts` 对前缀引用未变、末尾独立助手消息仍处于同一步的更新复用已完成行。工具、跨步、替换和收尾继续完整合并。回归对照完整投影，并统计实际读取的字段。 |
| 首次离线刷新、503、配对失败 | 有缓存却白屏，或错误显示上一会话、假等待、丢失草稿 | `../assets/mobile-service-worker.js`、`mobile-pwa.ts`、`mobile/views/App.tsx` 区分可恢复的断连和明确拒绝。离线只打开校验通过的目标，首页使用最近定位，显式指定会话优先。恢复后补读，保留编辑中的草稿。 |
| 离线待发与回执丢失 | 已发内容再次提交，或仅凭相似文本误删待发项 | `mobile/platform/offline.ts` 在事务提交后认领，`mobile/api/session-handlers.ts` 按会话和 `requestId` 复用提交及成功记录。处于发送中但结果未知的旧项只接受明确的成功证明。离线附件和命令保留给用户处理。 |
| 旧配对、归档和缓存损坏 | 历史、置顶、待发、草稿或内存卡片残留，归档回执不完整时提前删除 | `mobile/platform/teardown.ts`、`palm-db.ts` 与 `mobile/session/list-persist.ts` 将配对清理和单会话删除分开。确认归档后才清理该会话。新配对和明确拒绝清理身份数据，数据库升级受阻后在下次读取前重试。保留设备外观偏好。 |
| 工作区切换、通知和二维码 | 空项目误入其他项目，刷新丢掉第一条草稿，重试新建出两个会话 | `mobile/views/App.tsx` 与 `drawer-rows.ts` 处理只有会话或只有工作区的链接。优先取宿主成员关系，缺失时才使用唯一的最长资源路径匹配，空草稿按工作区保存。新会话第一次发送被拒绝时保留输入，重试复用已创建的会话和请求标识。 |
| 空会话发送键 | 输入文字后只看见实心圆，箭头在浏览器里量到 0×0 | `mobile/views/chat/components/chat-empty.tsx` 使用和普通会话一致的 16×16 图标。浏览器对聊天、抽屉、子任务和空会话检查可见按钮内的图标尺寸。 |
| 花名册、搜索和子任务 | 改名后抽屉或搜索仍返回旧值，搜索进度停滞，切换子任务仍显示上一个输出 | `host/session-roster.ts`、`search-indexer.ts`、`mobile/api/` 使过时的列表与索引失效，按已观察到的事件进度续建。`SubagentView.tsx` 和 `use-chat-subagents.ts` 区分空结果、暂时失败和过期响应。 |

## 在本地复测

使用独立的工作副本和临时 `DSH_HOME`。下面的命令从仓库根目录运行，Windows 的 PowerShell 需要可执行的 Node.js、pnpm 和本机 Chrome。复测使用 Node.js 24 与 pnpm 11。

```powershell
$env:DSH_HOME = Join-Path ([IO.Path]::GetTempPath()) ("palm-test-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $env:DSH_HOME | Out-Null
pnpm install --frozen-lockfile
pnpm --filter @eternalloveone/dsh-palm typecheck
pnpm --filter @eternalloveone/dsh-palm build
node tools/check-budget.mjs
node tools/render-contract/check.mjs
node packages/dsh-palm/scripts/gen-skin-icons.mjs --check
Push-Location packages/dsh-palm
node scripts/secrets-scan.mjs --quiet
pnpm exec vitest run --coverage --maxWorkers=2
Pop-Location
```

### 浏览器和本机 HTTP 服务

`tests/mobile-browser.spec.ts` 会启动绑定在回环地址上的临时服务，加载构建后的前端，用真实的移动端路由、IndexedDB、服务工作线程、HTTP 与 SSE 驱动页面。测试提供合成的设备、宿主接口、流式回复和会话文件。没有设置 `PALM_PLAYWRIGHT` 时，这组用例会跳过。

```powershell
# 指向已安装的 Playwright 模块目录，或可由当前包解析的 playwright 模块名。
$env:PALM_PLAYWRIGHT = 'C:\path\to\node_modules\playwright'
$env:PALM_CHROMIUM = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$env:PALM_BROWSER_OUT = Join-Path $env:DSH_HOME 'screenshots'
Push-Location packages/dsh-palm
pnpm exec vitest run tests/mobile-browser.spec.ts --maxWorkers=1 --reporter=verbose
Pop-Location
```

只运行浏览器用例前也要先构建。改动 `src/mobile/styles/` 后需要同步生成 `src/mobile/mobile-styles.ts`。截图使用合成内容，失败时检查终端的请求路径、页面报错、行身份、位置和离底距离。

### 真实宿主和隔离数据

使用 [dsh-canary](../tools/dsh-canary/README.md) 的隔离目录与仅回环监听的宿主。准备一个含长短会话的工作区、另一个工作区和一个空工作区，分别检查重命名、工作区切换和空态。回归使用自建的 DSH V4 测试日志。脚本会创建、归档测试会话，不能对日常会话直接跑变更用例。

建议按 [本地隔离包与合成样本](../tools/dsh-canary/README.md#本地预验证) 创建专用宿主。自动配对包装只接受带样本清单的回环宿主。可以用同一个 Playwright 模块目录运行浏览器测试和宿主验收。

```powershell
node tools/dsh-canary/verify-local.mjs $canary runtime
node tools/dsh-canary/verify-local.mjs $canary release
```

第一条只跑渲染、压力、验收、性能和视觉，第二条包含这五项和独立的生产版浏览器回归。只需完整验收时直接运行第二条。两条都要求浏览器和配对可用。压力测试默认观察现有会话，不发送模型消息。`--running` 要求已有的运行中样本。检查隔离目录内的 `verify-*.json`、`tools/mobile-verify/reports/` 和截图，保留每项首次失败的原因。不要把配对材料或个人对话传入报告。

### 对照历史折叠与增量渲染

在已安装依赖的候选副本里运行。准备改动前的可信包源码目录和本地只读 V4 日志副本，分别用变量指向它们。不要传入线上会话目录或将原始日志归档到测试报告。

```powershell
node tools/mobile-perf/compare-transcript.mjs $baselinePackage $readonlyCopyA $readonlyCopyB
```

脚本同时保留两组对照。

- `compaction.rawRows`、`compaction.rawVisible` 和 `previousVisibleCount` 记录直接用旧代码折叠原始日志的结果。这里按位置比较字段，早期行错位会连带增加后续差异计数，不能将计数解释为丢失条数。
- `rows` 和 `visible` 使用独立参照。若出现 `compaction/prune` 与紧随的 `tool/result`，先核对旧结果序号、替换区间、调用身份、回合和步骤。校验通过后在旧事件位置替换数据、保留原始时刻，再由旧代码折叠。这份结果必须与候选版直接消费完整日志的结果一致。新增的非空 `requestId` 和有效的 `historySeq` 分别计数。后者必须指向同一步内的回复、分片或工具调用，且不晚于该行起点。其余字段不同或替换目标不匹配都失败。原始文件保持只读。

候选版每次追加 1、17 或 137 个事件，在中途及末尾对照全量重算，并重复注入部分批次。输出只含计数、序号与状态。首屏耗时和滚动仍要另跑浏览器。

### 按手机端实际顺序读完所有历史页

另用一套临时回环宿主，只装候选包和同一工作区的只读副本。保留 `home/sessions/<工作目录键>/<会话目录>/session.v4.jsonl.zstd` 的相对位置。禁止外连，不带入真实账号、设备、插件配置或原搜索索引。此检查只读取历史，不要在此宿主运行写入型探针。

临时根目录下的 `palm-host.json` 需包含当前 `pid`、`port`、`base`、`runner` 和 `home`，其中 `runner` 是临时根目录，`home` 为其同名子目录。`own.pid` 记录这次启动的进程号。`qa-session.json` 需指定一条待测 `sessionId` 及**当前宿主**的 `workspaceId`。独立宿主重建工作区时可能分配新 ID。先确认宿主进程和监听端口，再从该宿主的 `workspace.list` 取成员所属工作区。

```powershell
node tools/dsh-canary/probe-history.mjs $replayRoot $readonlyCopyA $readonlyCopyB
```

[逐页对照](../tools/dsh-canary/probe-history.mjs)检查临时根、回环地址、只读属性和工作区成员，再核对 `session.list`。首屏读 16 行，以第一行的历史游标逐次请求更早内容，沿用手机端的合并方式。翻页必须前进，所有页都要来自同一 `events` 快照。将结果与完整日志折叠后能实际绘制的消息逐行比较，包含请求身份、工具及步骤、耗时和回合起点。服务器额外提供的 `searchText` 检查类型，搜索结果另由合成样本校验。结果只输出数量和状态。空缺、重复、乱序、字段差异、游标停滞或快照变化都应使进程以非零状态退出。结束后核对设备已撤销、原件与副本校验和一致，并清理临时副本和派生索引。

## 早期回归记录

以下记录保留当时的环境与覆盖范围。本次五阶段改动和新一轮实测见 [DSH 0.4 适配回归](MOBILE-DSH-04-REGRESSION.md)。

| 观察点 | 结果 |
| --- | --- |
| 长会话 | 520 条起始消息，连续向前加载 8 页、跨窗口定位和搜索、切换会话、接收流式消息。可见消息的身份去重检查通过。正文同时挂载不超过 96 行，审计脚本额外统计一张交付卡时可读到 97 个单元。 |
| 位置与窄屏 | 历史前插曾出现 2,467 px 的位移。复测以同一可见消息为锚点，连续 8 页偏差在 1 px 内。混合工具、文本与交付记录的 140 回合样本，前插后偏差约 0.08 px。320、390、430 像素宽度下检查代码块与表格，页面无横向溢出。 |
| 投影开销 | 400 条历史加 20 次独立助手增量，读取旧行 `kind` 的次数从 168,000 降至 0。这里统计属性访问次数。前缀引用检查和数组复制仍随行数增长，不能据此推算帧率。 |
| 消息确认 | 在线点重试和离线补发都模拟了首次成功回执丢失。两种场景各产生两次 HTTP 尝试，模拟宿主各收下一条。核对送达时排除提交前已有的同文行，不能确认时保留草稿。在线重试编号保留在当前会话页，离线待发编号随队列保存。主机回执账本保留 10 分钟、最多 500 项，重启或记录淘汰后可能重复提交。 |
| 打包与断网 | 配对修复期间，曾出现聊天模块反向导入 `../mobile.js`，使带版本号的启动脚本重复执行，离线打开失败。`tsdown.config.ts` 现在检查产物的静态和动态导入。独立连续复测 10 轮均通过。浏览器同时检查入口请求次数、首次安装后清空 HTTP 缓存再离线重载、重新联网和新扫码隔离。 |
| 宿主范围 | DSH 0.4.0-rc.1 加本机构建产物，实际配对、HTTP、日志、搜索索引与撤销设备。现行验收脚本 65 项通过，2 项因宿主没有模型用量和运行中的子代理而跳过。保留原脚本，在合成数据服务上单独补跑 `composer.context-ring` 与 `runs.subchat-readonly` 均通过，分别看到 31% 用量和没有输入框的子任务页。 |
| 现场限制 | 测试浏览器为 Windows 上的 Chrome 移动视口。没有实机触摸键盘、移动系统冻结与唤醒、蜂窝网络或真实付费模型的验收。应用缓存只覆盖已经成功加载的本地资源和会话片段。 |

`tools/mobile-scenarios/run.mjs` 已在文件开头标为退役。实跑旧脚本曾记录 22 个未通过的判据，包含已删除的页面入口、用挂载总数比较不同窗口、样本会话不足和一处真实滚动跳动。该跳动已在独立用例及真实宿主上复测。旧脚本保留原样，未计入现行通过数。

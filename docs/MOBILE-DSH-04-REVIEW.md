# DSH Palm 适配 DSH 0.4 的架构审查

2026-12-27 · 本文保留重构前的发现与行号，基于 21b5acf 及当时的本地改动。各项实施情况、验证结果与未覆盖范围见 [五阶段回归记录](MOBILE-DSH-04-REGRESSION.md)。

本机 dsh --version 为 0.4.0-rc.1。核对时 [npm dist-tags](https://registry.npmjs.org/-/package/@deepseek-ai/dsh/dist-tags) 的 next 为该版本，latest 为 0.3.0-rc.5。[官方发布记录](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1) 将它列为预发布版。0.4 是首要适配目标，0.3 仍需验证。现有 engines 明确放行 0.4.0-rc.1，不能由此推断任意 0.4 兼容。

## 一、能复现什么

以下九项来自独立副本的定向反例。A1、A2 提取 ChatView 原有逻辑片段执行，其他调用实际函数、适配器或 React Hook。输入为构造数据，未操作个人会话。失败代表当前行为不满足下列拟定验收条件。A4 是可观测性缺口，A8 是上下层契约冲突。没有证据表明真实用户历史已丢失。

| 编号 | 触发与观察 | 后果及修复验收 |
|---|---|---|
| A1 | B 排队“ok”，A 历史有“ok”。打开 A 后 B 的本地副本从 1 变 0。ChatView.tsx 761–770 遍历全部会话，queued-echo.ts 按正文合并 | 可能丢失恢复底稿。先按 sessionId 隔离，再按 requestId 和宿主 itemId 关联。A、B 和同会话重复文本均须独立 |
| A2 | 已有一条旧助手回复时提交新文本，sendView 返回空。ChatView.tsx 2748–2756 对全历史做 some(hasModelOutput) | 新回显和等待提示消失。2793 的看门狗也会命中旧同文。由发送时的序号边界、会话和当前轮次判断，覆盖已完成旧轮、工具先到与重复正文 |
| A3 | 同会话离线消息 1、2，发送 1 暂时失败，2 仍发出。platform/offline.ts 170–202 | 后指令越过前置条件。每会话串行，失败暂停该会话，其他会话继续。验证两标签页同时 flush |
| A4 | sending=true 且查不到回执，队列仍有 1 条，flush 返回 sent=0、failed=0。use-chat-composer.ts 624–632 无提示 | 保留未知项并显示“待核实”，提供查看、核实、放弃和经用户确认的重试。不可把查不到当成未受理 |
| A5 | A/B 主目录相同，B 的 sessionIds 明确有 b，抽屉对 B 过滤结果为空。drawer-rows.ts 26–40 | 以宿主成员表定归属。不能用路径排序打破平局。互换工作区返回顺序仍应准确 |
| A6 | 主目录 D:/repo，已归属会话 cwd 为 D:/second，过滤后消失 | 目录变更、额外资源不能覆盖明确归属。抽屉、通知、搜索、冷启动使用同一解析器 |
| A7 | 模拟 updateQueue 删除请求网络失败，撤回仍调用 setInput 一次。use-queue-actions.ts 101–136 的内部 catch 吞掉失败 | 原队列可能仍会执行。返回已删除、已被认领、失败、未知四种结果。只在确认删除后恢复正文和附件，保留原草稿 |
| A8 | workspace.follow 首帧延迟 5 ms，第一次 list 得到空，后续有 1 项。api-proxy-workspace.ts 45–67 | 原单测允许 baseline 前 archivedChangedAt=0。mobile/api/workspace-list.ts 25–37 可缓存成功空响应 30 秒。首读等待有效基线或返回明确 loading，未就绪不得写权威空缓存 |
| A9 | 收到基线后流抛错，再次 list 总共只订阅 1 次。api-proxy-workspace.ts 60–96 catch 后 started 未复位 | 可能持续读旧列表。结束和异常均回收代次，保留带 stale 标记的最后快照，退避重订阅。dispose 后不得复活 |

## 二、宿主与手机的边界

代码路径相对 packages/dsh-palm/src。0.4 SDK 的核对位置为 @deepseek-ai/dsh-api-session-controller 和 dsh-api-workspace-controller 的 lib/types/{index,types}.d.ts，以及前者的 lib/index.js。

| 数据 | 现在发生的事情 | 建议的唯一写入点与回退 |
|---|---|---|
| 工作区 | api-proxy-workspace.ts 将 baseline 压成旧结构，忽略 environments、pinned、environment、environmentRemoved。App.tsx 927、1297–1511 反复按 cwd 过滤 | 工作区订阅维护 workspaceId、defaultEnvironmentId、资源、成员、顺序与置顶。成员未知才用旧宿主唯一匹配的路径，歧义留在未分组。目录访问权限独立核实 |
| 会话历史 | api-proxy-history.ts 已支持 follow + events / page，另有 mobile-log-source.ts 直接读取 JSONL 或 zstd，聊天首屏、日志和索引有不同的数据切面 | 默认沿宿主快照的 throughSeq 翻页。磁盘读取只在已识别格式且宿主路径无法满足时启用。保留来源和缺口，禁止把两个不连续片段当连续历史。模拟只提供 API、没有日志文件的宿主 |
| 实时状态 | mux.ts 管连接，session-store.ts 管队列，ChatView 还合并历史、补拉、超时与状态推断 | 一份会话状态接收基线、增量、投递回执。订阅重建增加代次，旧异步结果不得覆盖新基线。按事件流游标判重，投影版本单独管理。断流时才启动兜底轮询 |
| 投递 | SDK 0.4 的 hasPromptRequest 会从日志查 requestId，Palm 的 delivery-ledger.ts 只保留 10 分钟或 500 项。两种证据有效期不同 | 贯穿 requestId → 队列 itemId → 消息或轮次。受理、入队、写入历史、开始输出分别记录。重启后 Palm 查不到不代表宿主未受理。旧宿主未证实幂等时禁止盲重放 |
| 搜索 | api-proxy-adapter.ts 65–89 把流合成一次结果，丢失 available、complete、progress。SearchView 主路径另用 mobile.search 和自建索引，已具备部分结果提示 | 同一查询只选一条主要路径。优先试运行宿主流，保留匹配字段、高亮与完成度。对照中文、工具、思考和归档命中率后再切换。旧索引保留为兼容回退 |
| 渲染 | ChatView 3844 行，messages.ts 3002 行，App 1835 行。窗口限制 DOM，但 chat-rows.tsx 158–171 仍对全量行去重、过滤、生成时间标记 | 视图只读行、队列、状态和错误。将回显、历史、滚动分开。追加时更新受影响行和相邻时间分隔，翻页、撤回、压缩重放可全量重建。用全量折叠做结果对照 |
| 兼容层 | api-proxy-adapter.ts 有多处 as never，手机协议与宿主类型独立演进 | 在插件启动时按真实方法探测能力，按收到的帧校验形状。支持、未就绪、不可用、错误分开返回。优先迁移上述三类高风险数据，保留原 /m/api 给旧 PWA |

## 三、逐功能对账

以下逐组覆盖 mobile-api.ts 中检出的 62 个方法名及客户端功能。方法名用于追踪源码，不能证明每个方法在任一宿主均可用。标为“补齐”的项目来自 SDK 差距，其他为设计或待测风险。

| 功能与入口 | 当前依据与改造方向 | 发布前应观察到的结果 |
|---|---|---|
| 设备与扫码 · pair.devices、pair.rename、pair.revoke、pair.setPrimary | 保留桌面配对流程。所有内存快照、草稿与离线任务绑定配对代次，旧标签页同步失效 | 旧设备撤销后不能继续读缓存或发送；重配期间数据库被占用也须隔离 |
| 安装、离线入口、深链 · App、Service Worker | 版本化静态资源，通知优先按 sessionId 查归属；离线显示最后更新时间 | 冷启、更新、回滚均无重复启动；切换账号后旧深链不显示旧内容 |
| 工作区 · workspace.list、workspace.create、workspace.rename、workspace.delete | 保留已有增删改，补齐多目录读取，环境修改另评估 updateEnvironment、checkResources | A5、A6、A8、A9 通过；资源变动后不需刷新；删除失败不丢工作区 |
| 会话列表 · session.list、session.rename、workspace.archiveSession | 保留分页、归档确认和本地清理。对接宿主 pinSession、unpinSession 和归档恢复前明确本地与桌面语义 | 活跃会话被拒归档时保留行、草稿与列表。旧分页不能复活归档项 |
| 分组与置顶 · mobile.folders | 手机私有分组与宿主置顶分开存储，旧版按本地偏好处理 | 桌面置顶变更可见，工作区重名或改名不丢分组 |
| 新会话 · agentPreset.list、session.create | 以 workspaceId 或 cwd 二选一。保留首条消息草稿；核实团队协作偏好的宿主来源，再决定是否同步 | 双击、切工作区和建成后首次发送超时不创建第二条。预设失效有解释 |
| 首屏与翻页 · mobile.readChat、session.history、mobile.logTail | 首帧、历史页、快速日志尾部共用事件边界，模型和子代理附加信息可独立失败 | 空会话、旧日志、超长单轮、不可见事件、分页并发追加均无漏行和重复 |
| 实时与恢复 · events.mux、mobile.observe、mobile.sessionState、mobile.turnState | 复用现有 SSE，按能力接入 state、observeState、observeProjections。保留旧宿主轮询 | SSE 断开、重连、回前台、切 A→B→A 后状态收敛。丢帧补齐后退出补拉 |
| 正文、思考、工具、交付卡 · EventFolder、ChatRows | 同一事件只折叠一次；已完成卡片和真实正文优先于推测结果 | 压缩重放、流式半段、表格转义、代码块、附件卡与桌面抽样一致 |
| 滚动、定位、轮次导航 · mobile.turnOutline | 保留窗口、测高和阅读锚点。搜索和目录定位使用同一消息身份 | 向上读时新流不抢焦点，插入历史后锚点稳定，重复关键词可逐个定位 |
| 提交与回执 · session.prompt、session.deliveryCheck | 合并普通发送、编辑重发、首发的状态定义。A1、A2。不要用相同正文证明同一次提交 | 重复“继续”可分辨，旧回复不吞新提示，丢回执只产生一次业务受理 |
| 排队与停止 · mobile.inbox、session.updateQueue、session.cancel | A7。补齐 session.resumeQueue，空闲且有待处理输入时才显示恢复。旧宿主隐藏该动作 | 停止保留队列，恢复不重发正文；编辑保留文件，插话失败回滚，撤回失败不清底稿 |
| 离线、草稿、多标签 · offline、use-chat-draft | A3、A4。以会话为单位顺序发送，未知项可见。保留纯文本限制，命令和附件明确暂不可离线发送 | 双标签、杀进程、失联再恢复和配对变更均能说明每条消息去向 |
| 引用、复制、导出、重试 · use-chat-actions、use-chat-export | 保留 Markdown 源文，明确加载范围；对失败续写按宿主条件启用，区分重发 | 引用代码块不丢格式，导出避免把窗口内容误当完整历史，失败重试不生成重复指令 |
| 全局与会话内搜索 · session.search、mobile.search、mobile.searchAll、mobile.searchMessages | 保留 seen、expanded、continuation 语义；局部命中保留消息锚点。归档范围显式指定 | 索引不可用、未完成、无匹配有三种反馈。快速改词取消旧请求，翻页无重复 |
| 模型、上下文与用量 · session.models、session.selectModel、mobile.usage | 对齐模型目录、推理选项与上下文上限。主会话与标题、翻译、时间线、自动审查的辅助模型分开 | 切模型失败回滚；零用量与未知值区分；生成速度有有效样本才显示 |
| 设置与权限模式 · settings.read、settings.mutate、mobile.preferences | 保留 expectedRevision，宿主设置与手机偏好分开。仅展示宿主支持的键 | 两端同时编辑检测冲突，不覆盖他端修改；敏感值不进浏览器持久缓存 |
| 审批、提问与方案等待 · mobile.pending、mobile.respond | 保留 ownerOfRpcId 校验。统一 pending、resolved、expired 状态，区分等待授权与执行。CUA 先做状态显示 | 桌面抢先答复后手机自动消卡，过期响应不误发给新请求，断流恢复仍能看到待处理项 |
| 子代理 · subagent.list、SubagentView | 保留 listChildren、listDescendants、remoteExportList 适配。区分直系、后代、父会话不可用和空列表 | 多层代理不重复，旧父会话的延迟响应不覆盖新树；子会话只读 |
| 任务与运行态 · mobile.runningSessions、mobile.finishedRuns | 区分前台命令、后台作业、等待、已结束，优先展示任务描述 | 正常前台命令不重复计为后台任务，归档后可识别来源，断流不误报完成 |
| 目标与命令 · mobile.goal、mobile.goalAction、mobile.commands、mobile.commandExec | 目标暂停与队列暂停独立。只显示能在手机执行的命令，执行后按宿主投影刷新 | 暂停目标不停止队列；切会话期间过期回执不改新会话，命令失败不自动重放 |
| 文件与 Git · mobile.listDirectory、mobile.readFile、mobile.gitSummary | 资源选择与权限校验独立，按明确资源解析路径。大 diff 分段 | 同名文件、多根目录、不可读文件、二进制、大型变更均可区分来源与错误 |
| 图片、文件和预览 · mobile.uploadAttachment、mobile.readAttachment、mobile.previews | 保留宿主文件收据与图片引用，优先宿主附件能力。PDF、Office 长文档按需加载 | 长截图、撤销上传、切会话、重试和凭证过期不串文件，预览失败可回到正文 |
| 输入与语音 · mobile.voiceServices、mobile.transcribe | 录音、识别、输入法组合绑定会话和输入代次 | 真机测试中文拼音回车、键盘遮挡、权限拒绝、转写期间切会话 |
| 推送与收件箱 · push.config、push.subscribe、push.unsubscribe、mobile.notifyEvents | 配对设备、通知渠道、主设备与系统订阅分别记录状态 | 无外发的模拟测试先验证去重和通知跳转。真实通道单独授权验收送达、撤销及后台唤醒 |
| 外观与商店 · AppearanceView、MarketView | 保留皮肤、壁纸和预览；桌面插件管理、MCP 配置与手机外观商店分开评估 | 窄屏、明暗、字体缩放、横竖屏、主题资源失效均可回退。不承诺完整桌面管理能力 |
| 诊断与版本 · mobile.diagnostics、mobile.perf、mobile.error、mobile.latestVersion | 报告当前 SDK、能力、最后基线、补拉次数、未知投递数和版本渠道。避免记录正文与配对材料 | 诊断能解释没有数据的具体原因；检查更新时分清 latest、next 与当前安装版本 |

## 四、建议分批交付

1. **先固定证据。** 把 A1–A9 转成正式回归测试。片段测试改成组件测试或抽取纯函数。先用受控数据跑通，再对两条历史长会话做只读基准。记录结果和跳过原因。
2. **修工作区。** 改 WorkspaceListAdapter 和 workspace-list 缓存，补齐成员、环境和订阅生命周期。抽屉、首屏、搜索、通知共用归属判定。新旧解析器并行比对，只记录差异计数。
3. **修投递。** 从 ChatView 提取投递对账。先修跨会话、回显、撤回、离线顺序和未知项，再接 resumeQueue。旧 queuedEcho 缺少标识时只允许人工确认，避免迁移误删。禁止为了对照而双写宿主。
4. **统一读取。** 对历史页、投影、搜索建立带版本的适配接口。比较宿主与 Palm 索引结果，保留旧版日志回退。确认真实长会话一致后，逐项停用重复轮询和扫描。
5. **最后缩小渲染更新范围。** 按数据域拆分 ChatView 和 App，保留现有窗口化、滚动写入点和完整重算路径。性能回退时可单独关闭增量优化。新增桌面能力按使用需求独立交付。

### 发布前的本地验证条件

- **隔离运行。** 本机 web profile 链接当前源码包，构建选独立副本和 DSH_HOME。测试宿主绑定 loopback，采用临时配对与测试会话。真实历史只在本机只读对照，不对原会话执行写入、归档、推送或命令。
- **版本与契约。** packages/dsh-palm 下执行 node scripts/adapt-matrix.mjs。默认六版含 0.4.0-rc.1 与 0.3.0-rc.5。两版另跑真实宿主配对、probe-api、probe-session、工作区和队列场景，编译通过不能证明帧语义正确。
- **浏览器与性能。** 复用 [数据回归手册](MOBILE-DATA-REGRESSION.md)。用同一浏览器、视口、会话切面连续比较旧版和候选版的首屏、滚动、输入、内存与挂载行数。历史会话 44c4daaf 和 7a739939 分别报告。视觉比较固定数据和占位文字，保留原基线。
- **完整门禁。** 包目录运行 pnpm verify --profile release。逐项检查 render、stress、acceptance、perf、visual 的运行产物。verify.mjs 在缺配对时标 SKIP，宿主不可达的部分分支会直接返回 true。建议增加严格模式，任一必跑项未执行即阻断发布。另做[实体手机验收](MOBILE-DEVICE-SOP.md)。
- **发布策略。** scripts/release.mjs 限制每版一个提交，现有 main 已有 9 个公开提交在 v2.1.0 之后。建议为保留历史的发布增加显式模式，以已验证 SHA、版本、变更日志、干净工作区及远端标签检查为准。禁止为了满足该脚本而自动重写公开历史。以上通过后再决定版本和发布窗口。

# dsh-palm

[简体中文](https://github.com/Eternalloveone/dsh-palm/blob/main/README.md) | [English](https://github.com/Eternalloveone/dsh-palm/blob/main/README.en.md)

[![npm version](https://img.shields.io/npm/v/@eternalloveone/dsh-palm)](https://www.npmjs.com/package/@eternalloveone/dsh-palm)
[![CI](https://img.shields.io/github/actions/workflow/status/Eternalloveone/dsh-palm/ci.yml)](https://github.com/Eternalloveone/dsh-palm/actions)
[![License](https://img.shields.io/github/license/Eternalloveone/dsh-palm)](https://github.com/Eternalloveone/dsh-palm/blob/main/LICENSE)

**把 [dsh](https://github.com/deepseek-ai/deepseek-harness) 搬到手机上。** 手机上接着看电脑里的会话和进度，随手补一句话、处理审批，沿用桌面端的权限。

![会话正文](https://raw.githubusercontent.com/Eternalloveone/dsh-palm/main/docs/readme/shots-maid/chat.webp)

[开始](#安装与配对) · [本版更新](#本版更新) · [功能](#功能总览) · [界面](#界面一览) · [安全与数据](#安全和数据) · [常见问题](#常见问题) · [要求](#要求与兼容) · [文档](#文档)

## 安装与配对

下面的命令安装 npm 默认版本。使用 2.2.0 前，先核对[宿主和 Node 要求](#要求与兼容)。安装后可在手机「设置 → 其他 → 关于」确认实际运行的版本。

```sh
# 1. 装插件（在你的 dsh 机器上）
dsh plugin --profile web add @eternalloveone/dsh-palm

# 2. 重启 dsh，让它加载（按你平时的启动方式，例如）
dsh web
```

**3. 配对手机**

回到电脑上的 dsh 界面，左侧栏底部点「手机」图标，面板上会显示一个地址和一个二维码。
手机连上和电脑**同一个 Wi-Fi**，扫码，或者打开那个地址、输入面板上的 6 位码。

下面是示例，实际地址以面板为准。

```text
http://192.168.1.23:3080/m/
```

手机能打开这个地址就算装好了，不用装 App。

> 手机和电脑不在同一个网络？看 [手机怎么访问到这台机器](https://github.com/Eternalloveone/dsh-palm/blob/main/docs/remote-access.md)。

## 本版更新

**2.2.0**适配 DSH `0.4.0-rc.1`，保留较早版本的读取方式。完整改动见[版本记录](https://github.com/Eternalloveone/dsh-palm/blob/main/CHANGELOG.md)。

- **在聊天里使用命令和编辑消息**。输入框更紧凑，保留皮肤和鲸鱼尾动效。输入 / 查看斜杠命令和技能。编辑消息支持换行，发送失败可保留原文重试。
- **查找多目录项目**。工作区切换面板显示目录数，点「⋯」可展开附加路径，也可按路径查找。会话优先按 DSH 记录的归属显示。
- **选择置顶范围**。长按会话，选「置顶」只影响这台手机，选「在 DSH 置顶」会同步到桌面。
- **判断搜索是否查全**。索引还在更新或只能搜索本地索引时，页面会提示结果可能不完整。有更多结果时可继续加载，翻页失败可点「重试本页」。
- **接着读长对话**。从早期搜索结果返回时，点「加载中间消息」补齐历史。向上翻页时尽量保持阅读位置，修复部分历史回复缺失、工具次数重复和交付卡遮挡末尾内容的问题。
- **核实离线消息**。恢复网络后按会话顺序补发纯文本。如果无法确认是否送达，这个会话的后续补发会暂停，其他会话可继续。
- **恢复 DSH 队列**。在支持此功能的 DSH 上，手机联网、会话空闲、没有待审批事项或待答问题，且队首与 DSH 记录一致时，可点「继续执行」。在 `0.3.0-rc.5` 上未提供此按钮。

在手机「设置 → 其他 → 关于」可离线查看「本版更新」。联网后点「检查更新」，可对照本机与 npm 上的版本。

## 功能总览

在电脑上让 agent 跑测试，通勤时用手机看进度、补充要求，收到完成通知后点开会话查看改动。下表概括七类日常操作，更多入口和使用限制见[能力清单](https://github.com/Eternalloveone/dsh-palm/blob/main/docs/capabilities.md)。

| 类别 | 你能做的 |
|---|---|
| **看进度** | 在「任务」看各工作区的「进行中」和「刚完成」。展开过程条查看步骤、工具调用和差异，也能只读查看子代理的回答 |
| **对话** | 输入文字、拍照、发文件或语音转写（每次最多 60 秒）。任务运行时可先排队，编辑或撤回符合条件的纯文本。长按消息可复制、引用 |
| **审批** | 查看待审批的命令或代码差异，同意或拒绝仍有效的工具请求，回答提问 |
| **管会话** | 切换工作区，长按会话置顶、重命名或删除。搜索定位消息，从交付卡查看文件与改动，导出已加载的对话 |
| **通知** | 按事件开关提醒，支持应用内通知、Web Push 和已配置的第三方渠道（WxPusher、服务器酱、Bark、Telegram） |
| **外观** | 选择 30 套皮肤中的一套，更换壁纸，调整字号和列表密度 |
| **连接与恢复** | 添加到主屏幕、查看已缓存页面、核实离线消息、管理已配对设备。缓存可用性取决于浏览器存储和清理策略 |

## 界面一览

![交互演示](https://raw.githubusercontent.com/Eternalloveone/dsh-palm/main/docs/readme/demo.gif)

> 42 秒循环录屏使用女仆工坊皮肤和示例数据，演示从配对、查看进度到打开交付卡的过程。

| 会话抽屉 | 任务 / 运行总览 |
|---|---|
| ![会话抽屉](https://raw.githubusercontent.com/Eternalloveone/dsh-palm/main/docs/readme/shots-maid/drawer.webp) | ![任务与运行总览](https://raw.githubusercontent.com/Eternalloveone/dsh-palm/main/docs/readme/shots-maid/tasks.webp) |
| **设置** | **皮肤商店** |
| ![设置页](https://raw.githubusercontent.com/Eternalloveone/dsh-palm/main/docs/readme/shots-maid/settings.webp) | ![皮肤商店](https://raw.githubusercontent.com/Eternalloveone/dsh-palm/main/docs/readme/shots-maid/skins.webp) |
| **用量** | |
| ![用量页](https://raw.githubusercontent.com/Eternalloveone/dsh-palm/main/docs/readme/shots-maid/usage.webp) | |

> 截图中的路径、项目名、会话标题和金额均为演示值。具体入口以当前版本为准。

| 从聊天页出发 | 你能做什么 |
|---|---|
| **左上角打开抽屉** | 切换工作区、新建或切换会话，点头像换皮肤。从底部进入「任务」「用量」或「设置」。用量数据取决于模型服务和配置 |
| **抽屉 → 搜索会话和消息** | 跨会话查找，点正文命中可跳到对应消息 |
| **右上角 ⋯ → 在本会话内搜索** | 只在当前会话内查找，逐个跳转到匹配处 |
| **右上角 ⋯ → 导出会话** | 将已加载内容导出为 Markdown、单文件 HTML 或 PNG 长图。对话过长时长图可能截断 |
| **抽屉 → 设置** | 配置外观、通知、权限和语音服务。在「设备管理」查看设备、重命名或退出本机 |

## 安全和数据

- **没有中转服务器**：手机直连你自己的电脑，dsh-palm 只是宿主上的一个插件
- **配对是设备级的**：扫码或 6 位码换一枚设备 cookie，存在本机 `$DSH_HOME/dsh-palm-devices.json`，随时可撤销
- **凭据不出宿主**：通知渠道的 token、API key 都只在电脑上，手机只看得到"配没配"
- **权限跟着桌面走**：手机上做不了超出你桌面权限的事

公网暴露怎么做才安全（哪些做法绝对不要用），见 [远程接入](https://github.com/Eternalloveone/dsh-palm/blob/main/docs/remote-access.md) 里的"安全铁律"。

## 常见问题

**手机打开是白屏 / 打不开**
先确认手机和电脑在同一个网络、路由器没开"客户端隔离"、防火墙放行了端口。地址建议直接用面板给的那个。

**收不到通知**
先确认通知权限和事件开关。第三方渠道可在「设置 → 通知」点「发送测试」，再按[通知排查指南](https://github.com/Eternalloveone/dsh-palm/blob/main/docs/notifications.md)检查渠道配置、时长阈值和冷却时间。

**离线消息待核实，能直接重发吗？**
先点「核实送达」并检查聊天记录，再决定是否重试。旧版 DSH 可能重复处理同一条消息。「移除」只删本地记录，已被 DSH 接收的消息不会撤回。若显示「排队消息去向待核实」，可在核对后选「恢复到输入框」，由你决定是否发送。

**断网时能关页面吗？**
若提示「消息仅暂存在当前页」，请保持页面打开，联网发送前不要刷新。附件需联网发送，离线时留在草稿中。命令也需要联网。

**能不能连多台手机**
可以，每台单独配对。要撤销其他设备或设置主设备，请回到桌面端。

**换了电脑 / 重装了 dsh**
重新扫码配对一次。设备表在 `$DSH_HOME/dsh-palm-devices.json`，跟着这个目录走。

**手机上能做桌面端所有事吗**
安装插件、编辑权限预设等复杂配置仍在桌面端完成。

**不想用了怎么卸掉**
`dsh plugin --profile web remove @eternalloveone/dsh-palm`，然后重启 dsh。设备表留着不影响，重装后再配对会接着用同一份。

**以后怎么升级**
使用 npm 安装的用户可在「关于」检查更新。确认有兼容的新版本后，在电脑上重新执行安装命令并重启 dsh。已配对的手机通常不必重新扫码。

**6 位码输进去没反应**
码会过期，面板上刷新一次再输；地址必须用面板给的那个，电脑换了 IP 就要用新地址。

**要不要装 App**
不用。浏览器打开，或者"添加到主屏幕"当应用用。iOS 想收 Web Push 必须添加到主屏幕。

**用久了变卡**
先确认草稿和待发消息已经保存，再重新打开页面。如果仍然卡顿，反馈时请附上「关于」里的版本、构建号和复现步骤。

**会不会很费流量**
列表和对话按需加载，打开哪个才拉哪个；断网时不会再空转。

## 要求与兼容

| 项 | 要求 |
|---|---|
| dsh | 从 0.2.1-rc.2 起的 0.2.x、0.3.x，以及当前源码适配的 0.4.0-rc.1 |
| Node | `^22.19.0` 或 `>=24.0.0`，另须满足宿主要求 |
| 手机 | Android 用 Chrome / Edge / Firefox；iOS 用 Safari 并"添加到主屏幕" |

当前源码声明 `dsh >=0.2.1-rc.2 <0.4.0-0 || 0.4.0-rc.1` 和 `node ^22.19.0 || >=24.0.0`。
运行时还需满足宿主要求，DSH 0.4.0-rc.1 需要 Node `^24.22.3 || >=26.13.1`。该预览版适配尚未发布到 npm。

手机端和宿主可以分开升级。升级前请核对 [兼容性表](https://github.com/Eternalloveone/dsh-palm/blob/main/COMPATIBILITY.md)，从 1.x 升级另见 [UPGRADING](https://github.com/Eternalloveone/dsh-palm/blob/main/UPGRADING.md)。

## 文档

| 想了解 | 去哪 |
|---|---|
| 文档总索引 | [docs/README.md](https://github.com/Eternalloveone/dsh-palm/blob/main/docs/README.md) |
| 完整能力清单（更细） | [docs/capabilities.md](https://github.com/Eternalloveone/dsh-palm/blob/main/docs/capabilities.md) |
| 通知怎么配、收不到怎么排 | [docs/notifications.md](https://github.com/Eternalloveone/dsh-palm/blob/main/docs/notifications.md) |
| 手机怎么访问到电脑 | [docs/remote-access.md](https://github.com/Eternalloveone/dsh-palm/blob/main/docs/remote-access.md) |
| 1.x 升级注意 | [UPGRADING.md](https://github.com/Eternalloveone/dsh-palm/blob/main/UPGRADING.md) |
| 开发与发版 | [RELEASING.md](https://github.com/Eternalloveone/dsh-palm/blob/main/RELEASING.md) |
| 参与贡献 | [CONTRIBUTING.md](https://github.com/Eternalloveone/dsh-palm/blob/main/CONTRIBUTING.md) |
| 版本变更记录 | [CHANGELOG.md](https://github.com/Eternalloveone/dsh-palm/blob/main/CHANGELOG.md) |

## 出处与许可

dsh-palm 是 [dsh-remote-web-ui](https://github.com/zhu1090093659/dsh-web)（`@linxin666/dsh-remote-web-ui`，Apache-2.0）的衍生作品：配对协议、原始设备表格式和桌面面板骨架是继承的；整个 `/m/` 界面、渲染栈、`/m/api` 白名单、实时通道和离线层是重写的。细节见 [NOTICE](https://github.com/Eternalloveone/dsh-palm/blob/main/packages/dsh-palm/NOTICE)。

[Apache-2.0](https://github.com/Eternalloveone/dsh-palm/blob/main/LICENSE)

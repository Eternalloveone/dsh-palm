# dsh-palm

[简体中文](README.md) | [English](README.en.md)

Follow your [dsh](https://github.com/deepseek-ai/deepseek-harness) sessions on your phone. Check progress, reply, and approve requests using the same permissions as on your desktop.

## Quick start

These commands install the default npm release. To use 2.2.0, check the [host and Node requirements](#requirements) first. After pairing, check the version you are running under **Settings → Other → About**.

```sh
dsh plugin --profile web add @eternalloveone/dsh-palm
dsh web          # restart dsh so it loads
```

Then open the phone icon in the sidebar, and either scan the QR code or type the six-digit code on your phone. If the phone cannot reach this machine, see [remote access](docs/remote-access.md).

## What's new

**2.2.0** adds support for DSH `0.4.0-rc.1` and retains support for earlier hosts. See the [changelog](CHANGELOG.md) for details.

- **Use commands and edit messages.** Type / in the compact composer to see commands and skills. You can edit multiple lines and retry without losing your text if sending fails.
- **Find projects with multiple directories.** Check the directory count in the workspace picker, tap ⋯ to expand additional paths, or search by path. Palm uses the session's workspace membership in DSH when available.
- **Choose where to pin a session.** Long-press a session and choose “置顶” to pin it on this phone or “在 DSH 置顶” to sync the pin with your desktop.
- **Check search coverage.** The search page flags incomplete results while DSH updates its index or when only the local index is available. Load more results or retry a failed page.
- **Keep your place in long chats.** Tap “加载中间消息” to fill in missing messages after jumping to an earlier search result. Loading earlier messages causes fewer jumps. Fixes also address missing replies, duplicate tool counts, and delivery cards obscuring the end of a conversation.
- **Verify delivery after a disconnect.** Palm sends queued plain text in order within each session when connectivity returns. If it cannot confirm delivery, it pauses later messages in that session. Other sessions can continue.
- **Resume the DSH queue.** On supported hosts, “继续执行” appears when you are online, the session is idle, there are no pending approvals or questions, and the first queued item matches the host's record. This option was unavailable on `0.3.0-rc.5`.

**About** includes offline release notes. When online, tap “检查更新” to compare the installed version with the one on npm.

## What it does

| Need | On the phone |
|---|---|
| Track progress | Check running and recently finished tasks across workspaces. Expand a turn to see steps, tool calls, and diffs. View subagent replies in read-only mode |
| Reply | Type, take a photo, attach files, or dictate for up to 60 seconds. Queue messages during a turn, edit or withdraw eligible plain text, and long-press messages to copy or quote |
| Approve | Review commands or diffs, approve or deny active tool requests, and answer questions |
| Manage sessions | Switch workspaces. Long-press to pin, rename, or delete a session. Search for messages, inspect changes on delivery cards, and export loaded content |
| Get notified | Choose in-app notifications, Web Push, or configured channels such as WxPusher, ServerChan, Bark, and Telegram |
| Change the look | Choose from 30 skins, set a wallpaper, and adjust text size and list density |
| Stay connected | Add Palm to your home screen, open cached pages, check delivery, and manage paired devices. Cached content depends on browser storage and retention |

See the full [capability list](docs/capabilities.md) in Chinese. Install plugins and edit permission presets on your desktop.

## Finding your way around

Start in a chat and open the drawer at the top left to switch workspaces or sessions. Tasks, usage, and settings are at the bottom. Usage data depends on provider support and configuration.

- For **cross-session search**, tap “搜索会话和消息” in the drawer. For **this chat only**, tap ⋯ at the top right and choose “在本会话内搜索”.
- To **export** loaded messages, choose ⋯ → “导出会话” for Markdown, standalone HTML, or a PNG. Very long images may be truncated.
- In **Settings → Device management**, view paired devices, rename them, or sign out on this phone. Use the desktop to revoke other devices or set the primary device.

## When a message is pending

Only plain text can be queued offline. Attachments stay in the draft and commands require a connection. If Palm warns that the message is stored only in this page, keep the page open and avoid refreshing until the message has been sent.

For an unconfirmed offline message, tap “核实送达” and check the chat before retrying. Older hosts may process a retry twice. “移除” removes the local record only. If a queued message's status is unclear, “恢复到输入框” restores the text to the composer for review without sending it.

## Requirements

| Item | Value |
|---|---|
| dsh | `>=0.2.1-rc.2 <0.4.0-0` or `0.4.0-rc.1` (unreleased source build) |
| Node | `^22.19.0` or `>=24.0.0` |
| Phone | Android Chrome/Edge/Firefox; iOS Safari installed to the home screen |

The host's Node requirements also apply. DSH 0.4.0-rc.1 requires `^24.22.3 || >=26.13.1`.
Check the [version matrix](COMPATIBILITY.md) and [upgrade notes](UPGRADING.md) before updating.

## More

- [Documentation index](docs/README.md) · [Notifications](docs/notifications.md) · [Remote access](docs/remote-access.md)
- [Releasing](RELEASING.md)
- A derivative work of [dsh-remote-web-ui](https://github.com/zhu1090093659/dsh-web) (Apache-2.0); the UI and the API are rewritten. See [NOTICE](packages/dsh-palm/NOTICE)
- Licensed [Apache-2.0](LICENSE)

/** Primary workspace navigation with grouped sessions, activity and separate local/shared pins. */
import { useState } from 'react'
import { displaySessionTitle, type SessionView } from '../shared/session-view.ts'
import { ChevronDownIcon, ChevronRightIcon, GaugeIcon, RowsIcon, SearchIcon, SlidersIcon } from '../components/icons.tsx'
import { Button, ListRow } from './primitives.tsx'
import { SKIN_LABEL, getSkin } from '../platform/skin.ts'
import { Overlay } from './overlay.tsx'
import { StatusStrip, type StatusStripKind } from './status-strip.tsx'
import { drawerWhenLabel } from './drawer-when.ts'
import { useLongPress } from './use-long-press.ts'
import { SessionActions } from './session-actions.tsx'
import { useDrawerWindow } from './use-drawer-window.ts'

/** 一天（毫秒）：今天/昨天分界。 */
const DAY_MS = 86_400_000
/** 分组顺序（空的整组不画）。 */
const BUCKETS = ['今天', '昨天', '更早'] as const

/**
 * 行状态：等审批 > 运行中 > 完成。
 *
 * 「等审批」优先：一个等用户点批准的会话，用户最该看到的不是"它还在跑"。
 */
function statusOf(
  row: SessionView,
  finishedIds: ReadonlySet<string>,
  pendingIds: ReadonlySet<string>,
): { kind: StatusStripKind; label: string } | undefined {
  if (pendingIds.has(row.sessionId)) return { kind: 'approve', label: '等审批' }
  if (row.running) return { kind: 'test', label: '运行中' }
  if (finishedIds.has(row.sessionId)) return { kind: 'done', label: '完成' }
  return undefined
}

/**
 * 会话落在哪一桶（按本地午夜切）。
 *
 * @param updatedAt - 会话更新时间（毫秒）
 * @param now - 当前时间（毫秒）
 * @returns 今天 / 昨天 / 更早
 */
export function drawerBucketOf(updatedAt: number, now: number): (typeof BUCKETS)[number] {
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  if (updatedAt >= midnight) return '今天'
  return updatedAt >= midnight - DAY_MS ? '昨天' : '更早'
}

export interface SessionDrawerProps {
  workspace: { title: string; path: string; resourceCount?: number }
  rows: readonly SessionView[]
  /** 刚跑完的会话 id：这些行画「完成」mini 条。 */
  finishedIds: ReadonlySet<string>
  /** 等用户批准的会话 id（mux pending 镜像）：画「等审批」mini 条。 */
  pendingIds?: ReadonlySet<string>
  attention?: ReadonlyMap<string, string>
  /** 用户主动置顶的会话 id：这些行排在分组最前，标题前带一枚图钉。 */
  pinnedSessions?: ReadonlySet<string>
  sharedPins?: ReadonlySet<string>
  onToggleSharedPin?: (sessionId: string) => void
  /** 长按一行切换它的置顶状态（未传则长按无效）。 */
  onTogglePin?: ((sessionId: string) => void) | undefined
  /**
   * 删除一条会话（2026-11-12 用户：「会话删除功能，能做吗？」）。
   *
   * 底层是宿主的 `workspace.archiveSession`（插件侧 `archiveSession(sessionId)` 早就
   * 封装好并放行了，只是一直没有入口）。**不可撤销** —— 手机上恢复不了一条被归档的
   * 会话，所以动作条里要连点两次（「删除」→「确认删除？不可恢复」）。
   */
  onDelete?: ((sessionId: string) => void) | undefined
  /**
   * 重命名一条会话（2026-11-13 用户：「会话需要增加重命名的功能」）。
   *
   * 底层是宿主的 `session.rename`（插件侧 `renameSession(sessionId, title)` 早就封装好
   * 并放行了，和删除一样一直没有入口）。只改显示名，不动会话内容与宿主的磁盘文件。
   */
  onRename?: ((sessionId: string, title: string) => void) | undefined
  currentSessionId?: string
  /** 工作区数量：>1 时身份区画切换箭头（单工作区不画）。 */
  workspaceCount?: number
  /**
   * 会话列表还在路上（本地没缓存时首帧为 true）。
   *
   * 为 true 且一行都没有时画「正在读取会话…」—— 直接画「这个工作区还没有会话」
   * 会让用户在列表到达前先看到一句假话（2026-11-13 的三态收尾）。
   */
  listing?: boolean
  onRetryList?: (() => void) | undefined
  onSwitchWorkspace?: (() => void) | undefined
  /** 打开「外观」面板（点头像）：换皮肤与背景图。 */
  onOpenAppearance?(): void
  onClose(): void
  onNew(): void
  onSearch(): void
  onPick(session: SessionView): void
  /** 入口小字（「3 在跑 · 1 刚完成」）：undefined 时整行不画。 */
  /** 「N 在跑 · M 刚完成」；undefined = 此刻空闲（行照画，小字兜底「空闲」）。 */
  taskLabel?: string
  onOpenTasks?: (() => void) | undefined
  onOpenSettings(): void
  onOpenUsage(): void
  /**
   * 「用量」行右侧的小字：当前模型那家的余额/用量短语（`本周 32%` / `¥23.05`）。
   *
   * undefined = 还没查到（或查不了）：保持原来的「余额」两个字，不做占位闪烁。
   * 由 App 侧的 `views/use-usage-chip.ts` 负责查与缓存，抽屉只管画。
   */
  usageLabel?: string
  /** 正在播退出动画：遮罩与面板一起往左滑，播完由 App 卸载（约 240ms）。 */
  closing?: boolean
}

/**
 * 渲染会话抽屉。
 *
 * @param props - 工作区、会话行与动作
 * @returns 抽屉（Overlay 自带 Esc / 焦点陷阱 / 遮罩关闭）
 */
/**
 * 一条可「长按出动作面板」的抽屉行。
 *
 * 抽成组件而不是内联在 `map` 里的原因：`useLongPress` 是 hook，不能按行调用。
 *
 * 长按只负责**把面板叫出来**：置顶和删除是两个动作，一个长按只能对应一个意图，
 * 所以落点统一交给底部面板去选（面板见 `ui/session-actions.tsx`）。
 */
function PinnableRow({
  sessionId,
  current,
  pinned,
  held,
  onPick,
  onOpenMenu,
  children,
}: {
  sessionId: string
  current: boolean
  pinned: boolean
  /** 这一行的动作面板正开着：行本身给一个「选中了」的底色，并把长按让出去。 */
  held: boolean
  onPick(): void
  onOpenMenu(): void
  children: React.ReactNode
}): React.ReactElement {
  const handlers = useLongPress(held ? undefined : onOpenMenu)
  return (
    <li
      data-session-id={sessionId}
      onPointerDown={handlers.onPointerDown}
      onPointerMove={handlers.onPointerMove}
      onPointerUp={handlers.onPointerUp}
      onPointerLeave={handlers.onPointerLeave}
      onPointerCancel={handlers.onPointerCancel}
      onClickCapture={handlers.onClickCapture}
    >
      <ListRow
        className={`palm-drawer-row${current ? ' palm-drawer-row-current' : ''}${pinned ? ' palm-drawer-row-pinned' : ''}${held ? ' palm-drawer-row-held' : ''}`}
        onClick={onPick}
      >
        {pinned ? <PinGlyph /> : null}
        {children}
      </ListRow>
    </li>
  )
}

/** 置顶图钉。12px 线性，与抽屉里其它图标同一套笔画。 */
function PinGlyph(): React.ReactElement {
  return (
    <svg className="palm-drawer-pin" width="12" height="12" viewBox="0 0 16 16" aria-label="已置顶" role="img">
      <path
        d="M6 1.5h4l-.6 3.2 2.1 2.1-1 1-2.1-2.1H7.6L5.5 7.8l-1-1 2.1-2.1L6 1.5Zm2 7.2v5.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function SessionDrawer(props: SessionDrawerProps) {
  const now = Date.now()
  const pending = props.pendingIds ?? new Set<string>()
  /*
   * 置顶的行单独成组放最前（2026-11-12）。
   *
   * 只把置顶项排到数组最前是**不够的** —— 抽屉下面又按 `drawerBucketOf` 分「今天/昨天/
   * 更早」三组重画，置顶那条照样落回它原来的时间组里（真机实测：图钉出来了、
   * localStorage 也写了，但那一行还在原位）。所以这里先把它抽出来，
   * 原时间组里要排除掉，否则同一行会出现两次。
   */
  const shared = new Map([...props.sharedPins ?? []].map((id, index) => [id, index]))
  const pinnedIds = new Set([...props.pinnedSessions ?? [], ...shared.keys()])
  const pinnedRows = props.rows.filter(row => pinnedIds.has(row.sessionId)).sort((a, b) =>
    (shared.get(a.sessionId) ?? Infinity) - (shared.get(b.sessionId) ?? Infinity))
  const restRows = props.rows.filter(row => !pinnedIds.has(row.sessionId))
  const groups = [
    ...(pinnedRows.length === 0 ? [] : [{ title: '置顶', rows: pinnedRows }]),
    ...BUCKETS
      .map(title => ({ title, rows: restRows.filter(row => drawerBucketOf(row.updatedAt, now) === title) }))
      .filter(group => group.rows.length > 0),
  ]
  /**
   * 首屏只画看得见的那些（2026-11-14）。
   *
   * 实测（CDP，4× 降频）：打开抽屉 729ms，其中一次长任务冻住主线程 523ms；同条件点
   * 「设置」只有 57ms。差别就在这一下要往 DOM 里插几十行、每行还带状态条和时间小字 ——
   * 样式计算和布局是全量重算的，跟行数成正比。窗口化之后首帧只插 20 行，往下滚再补，
   * 单帧成本被摊平；已经画出来的行不回收，所以长按面板和滚动位置都不受影响。
   *
   * 当前正在看的那个会话必须落在窗口内：否则用户打开抽屉找不到"我在哪"，
   * 会当成会话丢了（比慢更糟），所以 `keepIndex` 会把窗口撑到它为止。
   */
  const flatRows = groups.flatMap(group => group.rows)
  const currentIndex = props.currentSessionId === undefined
    ? -1
    : flatRows.findIndex(row => row.sessionId === props.currentSessionId)
  const { limit: drawerLimit, listRef: drawerListRef, sentinelRef: drawerSentinelRef } =
    useDrawerWindow(currentIndex)
  /** 截断后的分组；`total` 是真实条数 —— 组标题上的数字不能因为窗口化而变小。 */
  let remaining = drawerLimit
  const shownGroups = groups
    .map((group) => {
      const take = Math.max(0, Math.min(group.rows.length, remaining))
      remaining -= take
      return { title: group.title, rows: group.rows.slice(0, take), total: group.rows.length }
    })
    .filter(group => group.rows.length > 0)
  const hasMore = drawerLimit < flatRows.length
  /**
   * 工作区名。
   *
   * 名字由 `session/workspace-directory.ts` 的 `resolveWorkspace` 统一解析后传进来
   * （2026-11-12 用户：「怎么有时候显示本机工作区」→「这是补丁吗，要系统解决」）。
   * 抽屉这里不再自己按路径猜 —— 以前每处各猜一次，三处三种结果。空串只是最后一道防线。
   */
  const name = props.workspace.title !== '' ? props.workspace.title : '工作区'
  const pathLabel = (props.workspace.resourceCount ?? 0) > 1
    ? `${props.workspace.resourceCount} 个目录 · ${props.workspace.path}` : props.workspace.path
  const showSwitch = props.onSwitchWorkspace !== undefined
  /*
   * 动作面板状态：哪一行的面板开着（`menuFor`）、是否已翻到删除确认页（`confirmFor`）。
   *
   * 放在抽屉这一层而不是每行自己管：同时只该有一块面板开着，而且关掉时要一起清干净。
   * `confirmFor` 与 `menuFor` 分开，是因为「确认页」是同一个面板的第二页 ——
   * 取消时退回第一页而不是整块关掉，用户不用重新长按一次。
   */
  const [menuFor, setMenuFor] = useState<string | undefined>(undefined)
  const [confirmFor, setConfirmFor] = useState<string | undefined>(undefined)
  /** 正在重命名的那一条：与 `confirmFor` 一样是「面板的第二页」，互斥，翻页时清掉对方。 */
  const [renameFor, setRenameFor] = useState<string | undefined>(undefined)
  const closeActions = (): void => {
    setMenuFor(undefined)
    setConfirmFor(undefined)
    setRenameFor(undefined)
  }
  /** 长按那一行对应的会话行：面板顶部要显示它的标题和时间。 */
  const actionRow = menuFor === undefined ? undefined : props.rows.find(row => row.sessionId === menuFor)
  const togglePinFor = (sessionId: string): void => {
    props.onTogglePin?.(sessionId)
    closeActions()
  }
  const requestDelete = (sessionId: string): void => {
    if (confirmFor !== sessionId) {
      setConfirmFor(sessionId)
      return
    }
    props.onDelete?.(sessionId)
    closeActions()
  }
  const startRename = (sessionId: string): void => {
    setRenameFor(sessionId)
    setConfirmFor(undefined)
  }
  const submitRename = (sessionId: string, title: string): void => {
    props.onRename?.(sessionId, title)
    closeActions()
  }
  return (
    <Overlay
      title="会话与工作区"
      onClose={props.onClose}
      scrimClassName={'palm-drawer-scrim' + (props.closing === true ? ' is-closing' : '')}
      panelClassName={'palm-drawer' + (props.closing === true ? ' is-closing' : '')}
    >
      <div className="palm-drawer-head">
        {/* 头像 = 外观入口（2026-11-14 用户选定）：换皮肤/壁纸不该藏在设置里 */}
        <Button
          type="button"
          className="palm-drawer-avatar-btn"
          aria-label="外观：换皮肤和背景图"
          onClick={props.onOpenAppearance}
        >
          <span className="palm-drawer-avatar" aria-hidden="true">{name.slice(0, 1)}</span>
        </Button>
        {showSwitch ? (
          /* 工作区语义收回到文字上：点名字/路径 = 切换工作区（原来头像也走这里，容易误触） */
          <Button
            type="button"
            className="palm-drawer-ws-btn"
            aria-label={(props.workspaceCount ?? 1) > 1 ? '切换工作区' : '管理工作区'}
            onClick={props.onSwitchWorkspace}
          >
            <span className="palm-drawer-ws"><b>{name}<ChevronDownIcon /></b><small title={pathLabel}>{pathLabel}</small></span>
          </Button>
        ) : (
          <span className="palm-drawer-ws"><b>{name}</b><small title={pathLabel}>{pathLabel}</small></span>
        )}
      </div>
      {/* 文案一律包一层 span：图标固定 16px 之后，折行的唯一来源就是文案本身，
          而 text-overflow 只对外层盒子生效 —— 裸文本节点在 flex 行里是匿名项，
          省略号挂不上去（实机就是「新建会话」被压成两行）。 */}
      <div className="palm-drawer-actions">
        <Button type="button" className="palm-drawer-new" onClick={props.onNew}>
          <span>新建会话</span>
        </Button>
        <Button type="button" className="palm-drawer-search" aria-label="搜索会话和消息" onClick={props.onSearch}>
          <SearchIcon /><span>搜索会话和消息</span>
        </Button>
      </div>
      <div className="palm-drawer-list" ref={drawerListRef}>
        {props.onRetryList ? (
          <p className="palm-drawer-empty">会话列表暂时无法读取 <Button type="button" onClick={props.onRetryList}>重试读取会话</Button></p>
        ) : groups.length === 0 ? (
          /* 空列表要说清楚"是真的没有"，而不是留一块空白让人以为界面坏了
             （2026-11-10「会话列表显示失效」的观感就是从这里来的）。 */
          <p className="palm-drawer-empty">
            {props.listing === true ? '正在读取会话…' : '这个工作区还没有会话'}
          </p>
        ) : null}
        {shownGroups.map(group => (
          <section className="palm-drawer-group" key={group.title}>
            <h2 className="palm-drawer-bucket">
              {group.title}
              {/* 条数只做视觉补充；读屏仍读「今天」这一句（aria-hidden）。 */}
              <span className="palm-drawer-bucket-count" aria-hidden="true">{group.total}</span>
            </h2>
            <ul className="palm-drawer-rows">
              {group.rows.map((row) => {
                const action = props.attention?.get(row.sessionId)
                const status = statusOf(row, props.finishedIds, pending)
                const pin = shared.has(row.sessionId) ? (props.pinnedSessions?.has(row.sessionId) ? '本机 + DSH' : 'DSH') : '本机'
                const when = drawerWhenLabel(row.updatedAt, now)
                return (
                  <PinnableRow
                    key={row.sessionId}
                    sessionId={row.sessionId}
                    current={row.sessionId === props.currentSessionId}
                    pinned={pinnedIds.has(row.sessionId)}
                    held={menuFor === row.sessionId}
                    onPick={() => { props.onPick(row) }}
                    onOpenMenu={() => { setMenuFor(row.sessionId); setConfirmFor(undefined) }}
                  >
                    <span className="palm-drawer-title">{displaySessionTitle(row)}{pinnedIds.has(row.sessionId) && <small>{pin}</small>}</span>
                    {action ? <small data-part="attention">{action}</small> : status === undefined ? null : <StatusStrip kind={status.kind} label={status.label} size="mini" />}
                    {/* 右侧那句「什么时候」：2026-11-11 用户「侧边栏的右边有点空」。 */}
                    {action || when === '' ? null : <small className="palm-drawer-when">{when}</small>}
                  </PinnableRow>
                )
              })}
            </ul>
          </section>
        ))}
        {/* 哨兵：滚到它附近就补一页（见 use-drawer-window）。1px 高、读屏不念、不占视觉。 */}
        {hasMore ? (
          <div className="palm-drawer-sentinel" ref={drawerSentinelRef} aria-hidden="true" style={{ blockSize: 1 }} />
        ) : null}
      </div>
      {/* 底部入口（2026-11-11 C 版）：一块带底色的圆角卡片：小标题「工具」+
          两行 46px（图标 / 文案 / 右侧补充 / 箭头），与上面的列表明确分层。
          「产物与文档」已从这里删掉（同日用户要求）：右上角「⋯ → 这一轮的产物」就是
          同一个入口，而且那里带「N 个文件」，比抽屉里再放一条更近。 */}
      <div className="palm-drawer-foot" aria-label="抽屉入口">
        <div className="palm-drawer-tools">
          {/*
           * 顺序：任务 → 用量 → 设置（2026-11-12 用户：「设置和用量要不要调换」）。
           *
           * 理由：任务是"有什么在跑"，用量是"还剩多少钱"，两者都是**看一眼就走的信息**；
           * 设置是**改东西**，而且是三个里最不常点、改完很久不回来的那种。
           * 信息类聚在上面、配置沉到最底下，也是大部分 App 的通用心智（设置永远在最后一行）。
           *
           * 2026-11-14 用户：「任务这一栏要固定显示出来，而不是有任务跑才显示」——
           * 2026-11-11 是"没有任务整行不画，不白占 46px"，代价是入口时有时无：用户想回看
           * 刚完成的活时，连点进去的地方都没有。现在只要有入口回调就画（入口是导航，
           * 不该由数据决定存亡），空闲时小字写「空闲」——与「N 在跑」同一句式，一眼可读。
           */}
          {props.onOpenTasks === undefined ? null : (
            <Button type="button" className="palm-drawer-tool" onClick={props.onOpenTasks}>
              <RowsIcon /><span>任务</span><small>{props.taskLabel ?? '空闲'}</small><ChevronRightIcon />
            </Button>
          )}
          <Button type="button" className="palm-drawer-tool" onClick={props.onOpenUsage}>
            {/* 2026-11-12 用户：「用量」底下显示「本机」是什么意思？
                它原来是写死的两个字，本意是"这台机器上配的提供方用量"，但用量页里的数字
                其实是宿主去各家查回来的余额，标「本机」容易被读成"手机自己的用量"。
                换成「余额」—— 页面里每一行就是某家的账户余额/累计已花，对得上。
                2026-11-14 用户：这里要显示**当前模型那家**的具体数字（`本周 32%` /
                `¥23.05`），别只写「余额」；查不到时才退回原来那两个字。 */}
            <GaugeIcon /><span>用量</span><small>{props.usageLabel ?? '余额'}</small><ChevronRightIcon />
          </Button>
          <Button type="button" className="palm-drawer-tool" onClick={props.onOpenSettings}>
            <SlidersIcon /><span>设置</span><small>{SKIN_LABEL[getSkin()]}</small><ChevronRightIcon />
          </Button>
        </div>
      </div>
      {/*
       * 动作面板（2026-11-12 用户：「置顶和删除按钮太丑了」）。
       *
       * 自己 portal 到 body，所以放在抽屉 JSX 里的任何位置都一样 ——
       * 放这里是为了不打断上面的列表渲染结构。
       */}
      {actionRow === undefined ? null : (
        <SessionActions
          title={displaySessionTitle(actionRow)}
          meta={`${drawerWhenLabel(actionRow.updatedAt, now)} · ${name}`}
          pinned={props.pinnedSessions?.has(actionRow.sessionId) === true}
          sharedPinned={shared.has(actionRow.sessionId)}
          onToggleSharedPin={!props.onToggleSharedPin ? undefined : () => {
            props.onToggleSharedPin?.(actionRow.sessionId)
            closeActions()
          }}
          confirming={confirmFor === actionRow.sessionId}
          renaming={renameFor === actionRow.sessionId}
          onTogglePin={() => { togglePinFor(actionRow.sessionId) }}
          onDelete={() => { requestDelete(actionRow.sessionId) }}
          onStartRename={() => { startRename(actionRow.sessionId) }}
          onRename={(next) => { submitRename(actionRow.sessionId, next) }}
          onCancelConfirm={() => { setConfirmFor(undefined); setRenameFor(undefined) }}
          onClose={closeActions}
        />
      )}
    </Overlay>
  )
}

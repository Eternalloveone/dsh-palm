/** 会话页顶栏和搜索条。匹配与翻页由会话层管理，组字期间推迟搜索。 */
import type { MutableRefObject, ReactNode } from 'react'
import { ChevronDownIcon, ChevronUpIcon, CloseIcon, MenuIcon, MoreIcon, SearchIcon } from '../../../components/icons.tsx'
import { Button } from '../../../ui/primitives.tsx'

export interface ChatHeaderProps {
  title: string
  /** 标题下方的工作区名（10.5px，拿不到就不画这一行）。 */
  workspaceName?: string | undefined
  /** 打开会话抽屉；不给就不画入口。 */
  onOpenDrawer?: (() => void) | undefined
  /** 从任务或搜索进入时，返回原页面优先于打开抽屉。 */
  onBack?: (() => void) | undefined
  onSearch?: () => void
  onMore: () => void
  /** 仅有活动任务时显示运行徽标。 */
  run?: ReactNode
}

export function ChatHeader({ title, workspaceName, onOpenDrawer, onBack, onMore, onSearch, run }: ChatHeaderProps) {
  return (
    <header className="mobile-header" data-searchable={onSearch ? true : undefined}>
      <div className="mobile-headerSlot">
        {onBack === undefined ? null : (
          <Button type="button" className="mobile-iconbtn" aria-label="返回" onClick={onBack}>‹</Button>
        )}
        {onBack !== undefined || onOpenDrawer === undefined ? null : (
          <Button type="button" className="mobile-iconbtn" aria-label="会话抽屉" onClick={onOpenDrawer}>
            <MenuIcon />
          </Button>
        )}
      </div>
      <div className="mobile-titleWrap">
        <h1 className="mobile-title mobile-titleInline">{title}</h1>
        {/*
         * 2026-11-11：运行徽标（代理/后台/任务）从右侧 48px 槽位搬到标题下面这一行。
         * 右槽是**定宽 48px** 的网格列，徽标比它宽，`justify-content: flex-end` 会把
         * 多出来的部分顶到左边，正好压在标题文字上（用户截图：「代理 4」盖住「评估」）。
         * 第二行本来就是次级信息区（工作区名），把运行状态并进去，标题拿回整行宽度。
         */}
        <div className="mobile-titlePath">
          {workspaceName === undefined || workspaceName === ''
            ? null
            : <span>{workspaceName}</span>}
          {run === undefined || run === null
            ? null
            : (
              <>
                {workspaceName === undefined || workspaceName === ''
                  ? null
                  : <span aria-hidden>·</span>}
                {run}
              </>
            )}
        </div>
      </div>
      <div className="mobile-headerSlot mobile-headerSlot-right">
        {onSearch && (
          <Button type="button" className="mobile-iconbtn" aria-label="搜索当前会话" onClick={onSearch}>
            <SearchIcon />
          </Button>
        )}
        <Button type="button" className="mobile-iconbtn" aria-label="更多" onClick={onMore}>
          <MoreIcon />
        </Button>
      </div>
    </header>
  )
}

export interface ChatSearchBarProps {
  open: boolean
  term: string
  setTerm: (next: string) => void
  /** 输入法组字中：这段时间不发查询。 */
  composingRef: MutableRefObject<boolean>
  /** 组字结束要"重新查一次"的信号（值本身无意义）。 */
  onCompositionEnded: () => void
  busy: boolean
  warming: boolean
  hits: number
  /** 当前命中下标（从 0 开始）。 */
  at: number
  hasMore: boolean
  /** 命中在窗口外、正在翻那一页。 */
  jumping: boolean
  onPrev: () => void
  onNext: () => void
  onClose: () => void
}

export function ChatSearchBar(props: ChatSearchBarProps) {
  const {
    open, term, setTerm, composingRef, onCompositionEnded, busy, warming, hits, at, hasMore, jumping,
    onPrev, onNext, onClose,
  } = props
  if (!open) return null
  return (
    <div className="chat-search" role="search">
      <input
        type="search"
        className="chat-search-input"
        placeholder="搜索本会话…"
        aria-label="搜索本会话"
        autoFocus
        value={term}
        onChange={(event) => { setTerm(event.target.value) }}
        onCompositionStart={() => { composingRef.current = true }}
        onCompositionEnd={(event) => {
          composingRef.current = false
          setTerm(event.currentTarget.value)
          onCompositionEnded()
        }}
      />
      <span className="chat-search-count" role="status">
        {/* 本地已经有命中时，数字立刻可见（屏幕优先）；"搜索中"只留给屏幕上一处都没有的阶段。 */}
        {busy && hits === 0
          ? '搜索中…'
          : warming && hits === 0
            ? '索引建立中'
            : hits === 0
              ? '无命中'
              : `${at + 1}/${hits}${hasMore ? '+' : ''}`}
      </span>
      {/* 命中在窗口外、正在翻那一页：计数旁边单独一句，别把数字挤掉。 */}
      {jumping && !busy && hits > 0 && (
        <span className="chat-search-hint">载入中…</span>
      )}
      <Button
        type="button"
        className="mobile-iconbtn"
        aria-label="上一个"
        disabled={hits === 0}
        onClick={onPrev}
      >
        <ChevronUpIcon />
      </Button>
      <Button
        type="button"
        className="mobile-iconbtn"
        aria-label="下一个"
        disabled={hits === 0}
        onClick={onNext}
      >
        <ChevronDownIcon />
      </Button>
      <Button
        type="button"
        className="mobile-iconbtn"
        aria-label="关闭搜索"
        onClick={onClose}
      >
        <CloseIcon />
      </Button>
    </div>
  )
}

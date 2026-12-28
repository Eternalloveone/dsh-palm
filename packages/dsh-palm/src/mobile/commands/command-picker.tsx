import { suggestions, aliasFor, descriptionFor } from '../../commands/slash.ts'
import type { CommandDescriptor } from '../mobile-types.ts'
import { Button } from '../ui/primitives.tsx'

export function CommandPicker({ commands, query, inline, pick, retry }: {
  commands: CommandDescriptor[] | undefined
  query: string
  inline?: boolean
  pick: (name: string) => void
  retry?: (() => void) | undefined
}) {
  const items = commands && suggestions(commands, query)
  return (
    <div role="menu" aria-label="斜杠命令" data-slash={inline ? 'inline' : 'sheet'}>
      {retry && <Button className="sheet-option" type="button" onClick={retry}>命令加载失败，点击重试</Button>}
      {!retry && !items && <p className="sheet-note">命令加载中…</p>}
      {items?.length === 0 && <p className="sheet-note">没有匹配的命令或技能</p>}
      {items?.map(item => (
        <Button key={item.name} type="button" role="menuitem" className="sheet-option"
          onMouseDown={event => { if (inline) event.preventDefault() }} onClick={() => { pick(item.name) }}>
          <span className="sheet-option-copy">
            <span className="sheet-option-title">/{item.name}</span>
            <span className="sheet-option-desc">{descriptionFor(item)} {item.input?.hint}</span>
          </span>
          <span className="sheet-option-desc">{item.kind === 'skill' ? '技能' : aliasFor(item)}</span>
        </Button>
      ))}
    </div>
  )
}

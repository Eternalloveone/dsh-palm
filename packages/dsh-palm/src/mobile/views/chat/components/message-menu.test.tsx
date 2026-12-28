// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageMenu, type MessageMenuProps } from './message-menu.tsx'

afterEach(cleanup)

function openMenu() {
  const props: MessageMenuProps = {
    menu: { x: 10, y: 10, text: 'Hello' },
    openedAtRef: { current: Date.now() },
    onClose: vi.fn(), onCopy: vi.fn(), onQuote: vi.fn(), onShare: vi.fn(),
    onSelectText: vi.fn(), onEdit: vi.fn(), edit: undefined,
    onCancelEdit: vi.fn(), onConfirmEdit: vi.fn(),
  }
  const view = render(<MessageMenu {...props} />)
  const copy = screen.getByRole('menuitem', { name: '复制' })
  const backdrop = view.container.querySelector('.ctx-backdrop')!
  return { props, copy, backdrop }
}

describe('message menu gesture ownership', () => {
  it('ignores the release click from a press that began on the message, even after a long hold', () => {
    const { props, copy, backdrop } = openMenu()
    props.openedAtRef.current -= 1500
    fireEvent.click(copy, { detail: 1 })
    fireEvent.click(backdrop, { detail: 1 })
    expect(props.onClose).not.toHaveBeenCalled()
    expect(props.onCopy).not.toHaveBeenCalled()
  })

  it('accepts a fresh tap immediately and only once', () => {
    const { props, copy } = openMenu()
    fireEvent.pointerDown(copy)
    fireEvent.click(copy, { detail: 1 })
    expect(props.onCopy).toHaveBeenCalledWith('Hello')
    expect(props.onClose).toHaveBeenCalledOnce()
  })

  it('accepts a new tap on the backdrop and keyboard activation without a pointer', () => {
    const { props, copy, backdrop } = openMenu()
    fireEvent.pointerDown(backdrop)
    fireEvent.click(backdrop, { detail: 1 })
    expect(props.onClose).toHaveBeenCalledOnce()
    fireEvent.click(copy, { detail: 0 })
    expect(props.onCopy).toHaveBeenCalledWith('Hello')
  })
})

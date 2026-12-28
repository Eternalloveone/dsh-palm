import { describe, expect, it } from 'vitest'
import { workspaceOwners } from './workspace-ownership.ts'

describe('跨平台工作区路径', () => {
  it('POSIX 根目录可接收没有更具体工作区的会话，不吸收 UNC 和相对路径', () => {
    const { byPath } = workspaceOwners([{ workspaceId: 'root', path: '/' }, { workspaceId: 'x', path: '/X' }])
    expect(byPath('/')).toBe('root')
    expect(byPath('/X/a')).toBe('x')
    expect(byPath('/x/a')).toBe('root')
    expect(byPath('relative/x')).toBeUndefined()
    expect(byPath('//server/share/a')).toBeUndefined()
  })
  it('Windows 驱动器根目录与 UNC 路径只吃完整目录', () => {
    const { byPath } = workspaceOwners([{ workspaceId: 'd', path: 'D:/' }, { workspaceId: 'share', path: '//Server/Share' }])
    expect(byPath('d:\\folder')).toBe('d')
    expect(byPath('E:/')).toBeUndefined()
    expect(byPath('//server/share/a')).toBe('share')
    expect(byPath('//Server/Shared/')).toBeUndefined()
  })
})

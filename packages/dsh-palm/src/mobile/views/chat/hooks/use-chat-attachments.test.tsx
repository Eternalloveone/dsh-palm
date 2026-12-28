// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_ATTACHED_FILES, MAX_ATTACHMENT_FILE_BYTES, useChatAttachments, type ChatAttachments } from './use-chat-attachments.ts'

vi.mock('../../../platform/image.ts', () => ({
  MAX_ATTACHED_IMAGES: 4,
  compressImageFile: vi.fn(),
  readAsDataURL: vi.fn(),
}))
vi.mock('../../../api.ts', () => ({ uploadAttachment: vi.fn() }))
vi.mock('../../../components/toast.tsx', () => ({ toast: vi.fn() }))

import { compressImageFile, readAsDataURL } from '../../../platform/image.ts'
import { uploadAttachment } from '../../../api.ts'
import { toast } from '../../../components/toast.tsx'

const compressMock = vi.mocked(compressImageFile)
const readMock = vi.mocked(readAsDataURL)
const uploadMock = vi.mocked(uploadAttachment)
const toastMock = vi.mocked(toast)

let api: ChatAttachments | undefined

function Harness({ sessionId = 's-1' }: { sessionId?: string }) {
  api = useChatAttachments({ sessionId })
  const statuses = api.attachFiles.map(item => item.status).join(',')
  return <div data-testid="state">{`${api.attachImages.length}|${api.attachFiles.length}|${api.uploadingFiles}|${statuses}`}</div>
}

const file = (name: string, bytes = 4): File => new File([new Uint8Array(bytes)], name, { type: 'application/octet-stream' })

beforeEach(() => {
  api = undefined
  vi.clearAllMocks()
  compressMock.mockResolvedValue({ image: { dataUrl: 'data:image/png;base64,QQ==', mediaType: 'image/png' } as never, failed: false })
  readMock.mockResolvedValue('data:application/octet-stream;base64,QUJD')
  uploadMock.mockResolvedValue({ receiptId: 'rcpt-1', name: 'a.bin', bytes: 3 })
})

afterEach(() => {
  cleanup()
})

describe('useChatAttachments', () => {
  it('图片还在压缩时也要阻止提前发送', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof compressImageFile>>>()
    compressMock.mockReturnValueOnce(pending.promise)
    render(<Harness />)
    act(() => api?.addImage(file('p.png')))
    expect(api?.uploadingFiles).toBe(1)
    await act(async () => pending.resolve({ image: { dataUrl: 'ok' } as never, failed: false }))
    expect(api?.uploadingFiles).toBe(0)
  })

  it('换会话后丢弃旧图片的压缩结果，新会话仍可加图', async () => {
    const old = Promise.withResolvers<Awaited<ReturnType<typeof compressImageFile>>>()
    compressMock.mockReturnValueOnce(old.promise)
    const view = render(<Harness sessionId="a" />)
    act(() => api?.addImage(file('old.png')))
    view.rerender(<Harness sessionId="b" />)
    await act(async () => old.resolve({ image: { dataUrl: 'old' } as never, failed: false }))
    expect(api?.attachImages).toHaveLength(0)
    await act(async () => api?.addImage(file('new.png')))
    expect(api?.attachImages).toHaveLength(1)
  })

  it('同批压缩完成与同帧多次选文件都不能越过上限', async () => {
    render(<Harness />)
    await act(async () => {
      for (let i = 0; i < 7; i++) api?.addImage(file('photo.png'))
      for (let i = 0; i < 7; i++) api?.addFiles([file('note.txt')])
    })
    expect(api?.attachImages).toHaveLength(4)
    expect(api?.attachFiles).toHaveLength(MAX_ATTACHED_FILES)
    expect(uploadMock).toHaveBeenCalledTimes(MAX_ATTACHED_FILES)
  })

  it('旧上传结束不会放行仍在上传的新附件，离开时中止上传', async () => {
    const a = Promise.withResolvers<Awaited<ReturnType<typeof uploadAttachment>>>()
    const b = Promise.withResolvers<Awaited<ReturnType<typeof uploadAttachment>>>()
    uploadMock.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    const view = render(<Harness sessionId="a" />)
    await act(async () => api?.addFiles([file('a.bin')]))
    const aSignal = uploadMock.mock.calls[0]![2]
    view.rerender(<Harness sessionId="b" />)
    await act(async () => api?.addFiles([file('b.bin')]))
    await act(async () => a.resolve({ receiptId: 'a', name: 'a.bin', bytes: 3 }))
    expect(api?.uploadingFiles).toBe(1)
    expect(aSignal?.aborted).toBe(true)
    view.unmount()
    expect(uploadMock.mock.calls[1]![2]?.aborted).toBe(true)
    b.resolve({ receiptId: 'b', name: 'b.bin', bytes: 3 })
  })

  it('appends a compressed image and refuses past the image cap', async () => {
    render(<Harness />)
    await act(async () => { api?.addImage(file('p.png')) })
    await waitFor(() => { expect(api?.attachImages.length).toBe(1) })
    for (let i = 0; i < 4; i += 1) {
      await act(async () => { api?.addImage(file('p.png')) })
    }
    expect(api?.attachImages.length).toBe(4)
    expect(toastMock).toHaveBeenCalledWith('最多附加 4 张图片')
  })

  it('drops an image that fails to decode, with a toast', async () => {
    compressMock.mockResolvedValue({ image: undefined as never, failed: true })
    render(<Harness />)
    await act(async () => { api?.addImage(file('p.heic')) })
    await waitFor(() => { expect(toastMock).toHaveBeenCalledWith('这张图读不出来，已跳过') })
    expect(api?.attachImages.length).toBe(0)
  })

  it('stages files immediately, then flips them to ready with the host receipt', async () => {
    // 宿主回执先扣住：chip 必须在回执之前就出现在发送框里（真机反馈的那个空窗）。
    const pending: Array<(value: { receiptId: string; name: string; bytes: number }) => void> = []
    uploadMock.mockImplementation(() => new Promise((resolve) => { pending.push(resolve) }) as never)
    const view = render(<Harness />)
    await act(async () => { api?.addFiles([file('a.bin'), file('b.bin')]) })
    expect(api?.attachFiles).toHaveLength(2)
    expect(api?.attachFiles.every(item => item.status === 'uploading')).toBe(true)
    await act(async () => {
      for (const resolve of pending) resolve({ receiptId: 'rcpt-1', name: 'a.bin', bytes: 3 })
    })
    await waitFor(() => { expect(view.getByTestId('state').textContent).toBe('0|2|0|ready,ready') })
    expect(api?.attachFiles.map(item => item.receiptId)).toEqual(['rcpt-1', 'rcpt-1'])
    expect(uploadMock).toHaveBeenCalledTimes(2)
  })

  it('caps the file count and skips oversized files', async () => {
    render(<Harness />)
    const many = Array.from({ length: MAX_ATTACHED_FILES + 1 }, (_, index) => file(`f${index}.bin`, 8))
    await act(async () => { api?.addFiles(many) })
    await waitFor(() => { expect(api?.attachFiles.length).toBe(MAX_ATTACHED_FILES) })
    expect(toastMock).toHaveBeenCalledWith(`最多附加 ${MAX_ATTACHED_FILES} 个文件`)
  })

  it('skips a file over the per-attachment byte cap', async () => {
    render(<Harness />)
    const huge = new File([new Uint8Array(8)], 'huge.bin')
    Object.defineProperty(huge, 'size', { value: MAX_ATTACHMENT_FILE_BYTES + 1 })
    await act(async () => { api?.addFiles([huge]) })
    expect(toastMock).toHaveBeenCalledWith('huge.bin 超过 20 MB，已忽略')
    expect(api?.attachFiles).toHaveLength(0)
  })

  it('keeps a failed chip and lets a tap retry it', async () => {
    uploadMock.mockRejectedValueOnce(new Error('tunnel down'))
    const view = render(<Harness />)
    await act(async () => { api?.addFiles([file('a.bin')]) })
    await waitFor(() => { expect(view.getByTestId('state').textContent).toBe('0|1|0|failed') })
    // 上传失败的那条必须留着（用户要知道是哪一条），重传后转 ready。
    await act(async () => { api?.retryStaged(api.attachFiles[0]?.localId ?? '') })
    await waitFor(() => { expect(view.getByTestId('state').textContent).toBe('0|1|0|ready') })
    expect(uploadMock).toHaveBeenCalledTimes(2)
  })

  /**
   * P4：实例跨会话复用后，待发附件必须跟着会话走 —— 留着上一场的 chip，用户在新
   * 会话一按发送就把别人的图/文件带出去（receiptId 还是上一场的）。
   */
  it('换会话：待发附件与在传计数一起归零', async () => {
    const pending: Array<(value: { receiptId: string; name: string; bytes: number }) => void> = []
    uploadMock.mockImplementation(() => new Promise((resolve) => { pending.push(resolve) }) as never)
    const view = render(<Harness sessionId="s-1" />)
    await act(async () => { api?.addImage(file('p.png')) })
    await act(async () => { api?.addFiles([file('a.bin')]) })
    await waitFor(() => { expect(view.getByTestId('state').textContent).toBe('1|1|1|uploading') })

    view.rerender(<Harness sessionId="s-2" />)

    expect(view.getByTestId('state').textContent).toBe('0|0|0|')
    // 上一场那个上传迟到的回执不许把 chip 塞进新会话。
    await act(async () => { for (const resolve of pending) resolve({ receiptId: 'rcpt-1', name: 'a.bin', bytes: 3 }) })
    expect(view.getByTestId('state').textContent).toBe('0|0|0|')
  })
})

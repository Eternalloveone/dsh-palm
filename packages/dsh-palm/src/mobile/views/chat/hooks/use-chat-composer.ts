/**
 * 发送 / 队列 / 插话状态机（S8a 从 `ChatView` 搬出）：三种发送模式（普通 queue /
 * 排队 / 插话 steer）、离线入队与补发、命令 chip。
 *
 * **纯搬运**：判定顺序、真机结论注释逐字保留。输入框/附件/命令的当前值与 setter 由
 * 调用方传入（它们同时被作曲区 UI 消费），本 hook 只持有真正属于自己的状态。
 */
import { localPanel, typedCommand } from '../../../../commands/slash.ts'
import { useCallback, useEffect, useLayoutEffect, useMemo } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { MuxClient } from '../../../stream/mux.ts'
import type { CommandDescriptor } from '../../../api.ts'
import { logTail } from '../../../data/diag.ts'
import { cancelSession, deliveryAccepted, inboxOf, newRequestId, prompt } from '../../../data/session.ts'
import { addOptimisticInsert, applyQueueAck, dropOptimisticInsert } from '../../../stream/session-store.ts'
import { createSubmitLedger, SUBMIT_INFLIGHT_MS, type SubmitVerdict } from '../../../kernels/intent.ts'
import { enqueuePrompt, flushOutbox, RejectedOutboxError, type OutboxEntry } from '../../../platform/offline.ts'
import { buildPromptParts, type AttachedImage, type PromptPart } from '../../../platform/image.ts'
import type { StagedFile } from './use-chat-attachments.ts'
import { errorText, isConclusiveRejection, staleHostHint } from '../../../shared/error-text.ts'
import { rememberQueuedEcho } from '../../../session/queued-echo.ts'
import { toast } from '../../../components/toast.tsx'
import type { StatusEvent } from '../../../stream/session-status.ts'

/** 发送意图：排队（默认）/ 插进当前回合 / 先停再排队。 */
export type SendIntent = 'queue' | 'steer' | 'interrupt'

/**
 * 发送互斥的判定窗口（带时间戳的旗标）。
 *
 * 2026-11-01 真机：一条会话里点发送**完全没反应** —— 输入框里的字不动、也不发请求。
 * 根因是这个互斥旗标是布尔值：只要有一次 `session.prompt` 挂住不返回（隧道抖动、
 * 请求被拦），`finally` 就永远跑不到，旗标永远是 true，之后所有发送都被静默吞掉。
 */
export const SEND_IN_FLIGHT_TIMEOUT_MS = SUBMIT_INFLIGHT_MS

/** Wrap a plain-text prompt (quote preamble / offline entry / regenerate) into parts. */
export function textParts(text: string): PromptPart[] {
  return [{ type: 'text', text }]
}

/** 送达核实的三种结论：确认送到 / 确认没到 / 查不到（网络也在抖，不敢下结论）。 */
export type DeliveryCheck = 'delivered' | 'absent' | 'unknown'

/** 核实重试的间隔（毫秒）：总共 ~8 秒，足够跨过一次隧道抖动或宿主排队写入延迟。 */
export const VERIFY_DELIVERY_BACKOFF_MS: readonly number[] = [0, 600, 1_200, 2_400, 4_000]

/**
 * 提交闸门拒掉时给用户的一句话（真机：静默 return 等于"点了没反应"）。
 *
 * 两种拒绝都**不是失败**，只是"别再发一次"：in-flight = 上一条还在等回执，
 * duplicate = 同一段正文 1.5 秒内又点了一下。所以只提示，不报错、不撤草稿。
 *
 * @param verdict - 闸门结论（不会传 `accept`）
 * @returns 一句提示文案
 */
export function sendGateHint(verdict: SubmitVerdict): string {
  return verdict === 'duplicate' ? '刚刚已经发出去了，稍等' : '上一条还在发送中…'
}

/** 核实的依赖注入（测试用；生产走真实的 mobile.inbox / 读页）。 */
export interface DeliveryProbe {
  /** 新提交只接受发送边界之后出现的同文证据。 */
  afterSeq?: number
  priorQueue?: ReadonlySet<string>
  inbox?: typeof inboxOf
  tail?: typeof logTail
  sleep?: (ms: number) => Promise<void>
  /** 问宿主"这笔受理过没有"（测试注入）。 */
  accepted?: (sessionId: string, requestId: string) => Promise<boolean>
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })

/**
 * 先认宿主的 requestId。旧宿主不回传编号时，只能用本次新增的队列项佐证。
 */
export async function probeQueueForRequest(
  sessionId: string,
  requestId: string,
  inbox: typeof inboxOf = inboxOf,
  /**
     * 无编号队列的备用依据，附件不使用文本旁证。
     */
  text?: string,
  priorQueue?: ReadonlySet<string>,
): Promise<'yes' | 'no' | 'error'> {
  try {
    const value = await inbox(sessionId, { fresh: true })
    const queue = (value as unknown as {
      inbox?: {
        nextTurn?: readonly { id?: string; requestId?: string; text?: string }[]
        nextStep?: readonly { id?: string; requestId?: string; text?: string }[]
      }
    }).inbox
    const items = [...(queue?.nextTurn ?? []), ...(queue?.nextStep ?? [])]
    if (items.some(item => item.requestId !== undefined && item.requestId === requestId)) return 'yes'
    const needle = (text ?? '').replace(/\s+/g, ' ').trim()
    if (needle === '') return 'no'
    return items.some(item => !item.requestId
      && (!priorQueue || (item.id !== undefined && !priorQueue.has(item.id)))
      && (item.text ?? '').replace(/\s+/g, ' ').trim() === needle) ? 'yes' : 'no'
  } catch {
    return 'error'
  }
}

/**
 * 送达核实（send 的失败分支用）：队列里有这个 requestId，或正文尾部已出现这条消息。
 *
 * 2026-11-11 用户：「提示排队发送失败、内容退回输入框，但其实已经排队成功了」。上一版只查
 * **一次**：宿主写队列比客户端超时慢一拍、或核实请求自己也在抖，就误报失败。现在按
 * `VERIFY_DELIVERY_BACKOFF_MS` 重试到 ~8 秒，并且**查不到 ≠ 没送到** → 返回 `unknown`。
 *
 * @param sessionId - 会话
 * @param text - 正文（尾部证据比对用）
 * @param requestId - 这次投递的客户端身份
 * @param probe - 可注入的探针（测试用）
 * @returns delivered / absent / unknown
 */
export async function verifyDelivered(
  sessionId: string,
  text: string,
  requestId: string,
  probe: DeliveryProbe = {},
): Promise<DeliveryCheck> {
  const readInbox = probe.inbox ?? inboxOf
  const readTail = probe.tail ?? logTail
  const sleep = probe.sleep ?? defaultSleep
  const needle = text.trim()
  /**
   * 正文比对前先归一化空白：宿主回显的正文可能被折过行/合并过空格，
   * 逐字比较会因为一个 `\n` 变成 ` ` 就判"不一样"。
   */
  const flatten = (candidate: string): string => candidate.replace(/\s+/g, ' ').trim()
  const target = flatten(needle)
  const same = (candidate: string): boolean => {
    const other = flatten(candidate)
    if (other === '' || target === '') return false
    if (other === target) return true
    // 只对宿主明确截短的长文本放宽。短词或共用一段引用的不同提问不是送达证据。
    const prefix = other.replace(/(?:…|\.\.\.)（已截断）$/u, '')
    return prefix !== other && prefix.length >= 40 && target.startsWith(prefix)
  }
  let queueRead = false
  /*
   * **先问账本**（2026-11-12）：宿主在 `session.prompt` 成功返回时记了一笔，
   * 这里问到就直接 delivered —— 这是全流程唯一一条不是推断的证据，
   * 不用再去读队列、也不用赌 60 行的窗口。
   * 没有记录（宿主重启 / 真没送到）就照旧往下走，最终仍然只会返回 unknown。
   */
  const readAccepted = probe.accepted ?? deliveryAccepted
  try {
    if (await readAccepted(sessionId, requestId)) return 'delivered'
  } catch {
    // 账本都读不到：继续用旧判据，别因此下结论。
  }
  for (const delay of VERIFY_DELIVERY_BACKOFF_MS) {
    if (delay > 0) await sleep(delay)
    const verdict = await probeQueueForRequest(sessionId, requestId, readInbox, needle, probe.priorQueue)
    if (verdict === 'yes') return 'delivered'
    queueRead = verdict === 'no'
  }
  // 第一次询问可能早于宿主返回成功，退避结束时再按投递编号确认。
  try {
    if (await readAccepted(sessionId, requestId)) return 'delivered'
  } catch { /* 老宿主没有账本 */ }
  try {
    const page = await readTail(sessionId, 60)
    if (page.rows.some(row => row.kind === 'user' && (!row.sourceKind || row.sourceKind === 'user')
      && (row.requestId ? row.requestId === requestId
        : (probe.afterSeq === undefined || row.seq > probe.afterSeq) && same(String(row.text ?? ''))))) return 'delivered'
    // 历史窗口不完整时不能仅凭队列为空认定投递失败。
    return page.hasMore || !queueRead ? 'unknown' : 'absent'
  } catch {
    return 'unknown'
  }
}

type Submission = { id: string; parts: PromptPart[]; intent: SendIntent; probe: DeliveryProbe }

function sameParts(a: PromptPart[], b: PromptPart[]): boolean {
  return a.length === b.length && a.every((part, i) => {
    const other = b[i]
    if (part.type === 'text') return other?.type === 'text' && part.text === other.text
    if (part.type === 'file') return other?.type === 'file' && part.receiptId === other.receiptId
    return other?.type === 'image' && part.mediaType === other.mediaType && part.name === other.name && part.data === other.data
  })
}

export interface UseChatComposerOptions {
  deliveryBoundary?: () => Pick<DeliveryProbe, 'afterSeq' | 'priorQueue'>
  sessionId: string
  mux?: MuxClient | undefined
  offline: boolean
  runningRef: { current: boolean }
  /**
   * 草稿**取值器**而不是字符串：`ChatView` 已经不再订阅草稿（打字时不重渲染），
   * 传字符串的话 `send` 永远只能看到挂载那一刻的内容。
   */
  getInput: () => string
  setInput: Dispatch<SetStateAction<string>>
  attachImages: AttachedImage[]
  setAttachImages: Dispatch<SetStateAction<AttachedImage[]>>
  attachFiles: StagedFile[]
  setAttachFiles: Dispatch<SetStateAction<StagedFile[]>>
  uploadingFiles: number
  quoted: string | undefined
  setQuoted: Dispatch<SetStateAction<string | undefined>>
  claimedCommand: string | undefined
  setClaimedCommand: Dispatch<SetStateAction<string | undefined>>
  /** 发送是否在途：**读实时的 store**（闭包里的旧值会漏掉"同一帧连点两下"）。 */
  getSending: () => boolean
  /** 发送在途开关（W3-2 起由 Chat Store 持有，故只收普通函数形态）。 */
  setSending: (sending: boolean) => void
  commands: CommandDescriptor[] | undefined
  openCommand?: (name: 'file' | 'model' | 'permission') => void
  shadowEvent: (event: StatusEvent) => void
  refreshInbox: (options?: { fresh?: boolean }) => void
  refreshGoal: () => void
  runCommand: (line: string) => Promise<void>
  removeDraft: (sessionId: string) => void
  /**
   * 显示一条瞬时错误（undefined 表示清除）。
   *
   * 收窄成普通函数而不是 `Dispatch<SetStateAction>`：这里从来只用字符串形态，
   * 留着 updater 形态会让"错误文案存在 Chat Store（W3-2）"这件事无法直接对接。
   */
  setError: (message: string | undefined) => void
  mountedRef: { current: boolean }
  focusComposer: () => void
  clearEditMessage: () => void
  /**
   * 「点下去就看得见」的幽灵用户行（2026-11-14）。
   *
   * 传 `undefined` = 撤掉。约定：
   * - 点发送、意图闸门通过之后立刻报一次（正文非空才报，纯附件沿用旧行为）；
   * - **送出成功不解**：宿主 `user/message` 帧落地后由 ChatView 认领（同文比对）或 8 秒
   *   兜底撤掉 —— 否则弱网下"点了一下、屏幕什么都没有"（真机反复反馈）。
   * - 明确失败（拒收 / 核实 absent）要立刻报 `undefined`，别留一条假的用户消息。
   */
  onOutgoing?: (flight: { id: string; text: string; at: number; acceptedAt?: number; afterSeq?: number; queued?: boolean } | undefined) => void
}

/** 作曲区的对外句柄（ChatView 只消费这一个对象）。 */
export interface ChatComposer {
  send: (intent?: SendIntent) => void
  sendEditedMessage: (newText: string, requestId: string) => Promise<void>
  claimCommand: (name: string, argument?: string) => void
  releaseCommand: () => void
  /** 连接恢复后补发离线队列。 */
  flushQueue: (retry?: OutboxEntry) => Promise<void>
}

export function useChatComposer(options: UseChatComposerOptions): ChatComposer {
  const {
    sessionId, deliveryBoundary,
    mux,
    offline,
    runningRef,
    getInput,
    setInput,
    attachImages,
    setAttachImages,
    attachFiles,
    setAttachFiles,
    uploadingFiles,
    quoted,
    setQuoted,
    claimedCommand,
    setClaimedCommand,
    getSending,
    setSending,
    commands, openCommand,
    shadowEvent,
    refreshInbox,
    refreshGoal,
    runCommand,
    removeDraft,
    setError,
    mountedRef,
    focusComposer,
    clearEditMessage,
    onOutgoing,
  } = options

  // ChatView 跨会话存活。旧请求仍可确认自己会话的队列，但不能解锁新一场或清掉新草稿。
  const visit = useMemo(() => ({
    ledger: createSubmitLedger(), active: true, latest: 0, pending: undefined as Submission | undefined,
  }), [sessionId])
  useLayoutEffect(() => {
    visit.active = true
    return () => { visit.active = false }
  }, [visit])

  const openLocal = useCallback((token: string): boolean => {
    const panel = localPanel(token)
    if (!openCommand || !panel) return false
    if (getInput().trimStart().startsWith('/')) setInput('')
    setClaimedCommand(undefined)
    openCommand(panel)
    return true
  }, [openCommand, getInput, setInput, setClaimedCommand])

  const claimCommand = useCallback((name: string, argument?: string): void => {
    if (name.trim() === '' || (argument === undefined && openLocal(name))) return
    setClaimedCommand(name.trim())
    setInput(argument ?? '')
    requestAnimationFrame(() => { focusComposer() })
  }, [openLocal, setClaimedCommand, setInput, focusComposer])

  /**
   * 撤掉 chip = 取消这条命令：chip 和参数一起清掉，回到普通输入状态。
   *
   * 这里曾经把命令词拼回输入框（想"不丢用户敲的字"），结果点了 × 框里反而冒出一行
   * `/goal`，看着像没生效——参数本来就只对这条命令有意义，取消命令就该一起撤销。
   */
  const releaseCommand = useCallback((): void => {
    if (claimedCommand === undefined) return
    setClaimedCommand(undefined)
    setInput('')
    removeDraft(sessionId)
    requestAnimationFrame(() => { focusComposer() })
  }, [claimedCommand, setClaimedCommand, setInput, sessionId, removeDraft])

  /**
   * 目录晚到的补认领：用户先敲了 `/goal 目标`，命令目录那一刻还没拉回来，于是那一
   * 次 onChange 认领不了。目录一到位就把命令词收成 chip，参数留在输入框。
   */
  useEffect(() => {
    if (claimedCommand !== undefined || commands === undefined || getSending()) return
    const typed = typedCommand(commands, getInput())
    if (typed) claimCommand(typed.name, typed.argument)
  }, [commands, claimedCommand, getInput, getSending, claimCommand])

  /** Send the drafted prompt (the echoed user/message arrives over mux).
   * Offline: queue in IndexedDB instead — the reconnect effect drains it.
   * @param intent - queue (default) / steer into the running turn / interrupt-then-queue. */
  const send = useCallback((intent: SendIntent = 'queue') => {
    if (!visit.active) return
    const draft = getInput()
    const text = draft.trim()
    if (getSending()) return
    if (claimedCommand === undefined && text.startsWith('/') && openLocal(text.slice(1))) return
    if (text === '' && claimedCommand === undefined && attachImages.length === 0 && attachFiles.length === 0) return
    // 同步互斥（Intent 内核，W3-6）放在**真正要发**那一刻，而不是函数开头：
    // 前面几道闸（附件还在上传 / 有附件失败 / 离线只能存文本）都会 return，
    // 若在那里就记账，一次被拦下的提交会把发送锁死 30 秒。
    // 记账点之前全是同步代码，所以"同一帧连点两下"照样只放行一条。
    // 附件还在上传：这一刻发出去会少一个文件，用户却以为发全了。
    if (uploadingFiles > 0 || attachFiles.some(item => item.status === 'uploading')) {
      toast('附件还在上传，稍等一下')
      return
    }
    // 失败的那条挡发送：带着它发出去等于用户以为发全了、实际少一个文件。
    if (attachFiles.some(item => item.status === 'failed' || !item.receiptId)) {
      toast('有附件上传失败，点一下那条重试或移除')
      return
    }
    // 点下发送这一刻回合是否在跑：**必须在发请求前定格**。宿主接单后立刻开出新回合，
    // turn/start 帧往往比这 promise 的 resolve 先到，回调里再读 running 就永远是 true
    // —— 明明没人跑，也会弹"已排队"。
    // steer 不进队列（插进正在跑的回合），所以它不参与"排队"语义。
    if (intent !== 'queue' && (!runningRef.current || offline)) { toast('当前无法插话或中断，请确认会话状态'); return }
    const queuedByRunning = intent !== 'steer' && runningRef.current
    const begin = (key: string): boolean => {
      const verdict = visit.ledger.attempt(sessionId, key)
      if (verdict !== 'accept') { toast(sendGateHint(verdict)); return false }
      visit.latest += 1
      setSending(true)
      return true
    }
    const attempt = visit.latest + 1
    const current = (): boolean => visit.active && visit.latest === attempt && mountedRef.current
    const finish = (): void => {
      if (!current()) return
      visit.ledger.settle()
      setSending(false)
    }
    const retryOf = (parts: PromptPart[]) => visit.pending?.intent === intent && sameParts(visit.pending.parts, parts)
      ? visit.pending : undefined
    const clearSubmitted = (): void => {
      if (!current()) return
      visit.pending = undefined
      if (getInput() === draft) {
        setInput(previous => previous === draft ? '' : previous)
        removeDraft(sessionId)
      }
      if (attachImages.length) setAttachImages(previous => previous.filter(item => !attachImages.includes(item)))
      if (attachFiles.length) setAttachFiles(previous => previous.filter(item => !attachFiles.includes(item)))
      if (quoted !== undefined) setQuoted(previous => previous === quoted ? undefined : previous)
    }
    if (offline) {
      if (attachImages.length || attachFiles.length) {
        toast('附件需联网发送，已保留草稿')
        return
      }
      if (text.startsWith('/') || claimedCommand !== undefined) {
        toast('离线状态暂不支持执行命令')
        return
      }
      const body = quoted !== undefined ? `引用消息：\n> ${quoted.replace(/\n+/g, ' ')}\n\n${text}` : text
      if (!begin(body)) return
      const id = retryOf(textParts(body))?.id ?? newRequestId()
      void Promise.resolve()
        .then(() => enqueuePrompt({ id, sessionId, text: body, queuedAt: Date.now() }))
        .then(storage => {
          if (!current()) return
          clearSubmitted()
          toast(storage === 'memory' ? '消息仅暂存在当前页，联网发送前请勿刷新或关闭' : '已离线保存，恢复网络后自动发送')
        }, () => {
          if (current()) toast('离线保存失败，已保留草稿')
        }).finally(finish)
      return
    }
    // Never reinterpret a slash command as a prompt because an attachment was added.
    const commandLine = claimedCommand === undefined
      ? (text.startsWith('/') ? text : undefined)
      : `/${claimedCommand}${text === '' ? '' : ` ${text}`}`
    if (commandLine !== undefined) {
      if (quoted !== undefined || attachImages.length || attachFiles.length) {
        toast('请移除引用和附件后再发送命令')
        return
      }
      if (!begin(commandLine)) return
      void runCommand(commandLine).then(
        () => {
          if (!current()) return
          clearSubmitted()
          setClaimedCommand(previous => previous === claimedCommand ? undefined : previous)
          // 命令不产生回合、也不进队列：`/goal …` 建完目标后必须立刻问一次，否则手机上的
          // 目标条要等到下一次轮询才出现（真机：宿主回 Goal created，条子没出来）。
          refreshGoal()
        },
        () => undefined,
      ).finally(finish)
      return
    }
    // A quoted draft composes the citation banner INTO the text part and
    // still carries the attached images (buildPromptParts appends them).
    // 只有 ready 的附件有收据；失败的那条留在 chip 上等用户处理。
    const readyFiles = attachFiles.flatMap(item => item.status === 'ready' && item.receiptId !== undefined
      ? [{ receiptId: item.receiptId }]
      : [])
    const body: PromptPart[] = quoted !== undefined && text !== ''
      ? buildPromptParts(`引用消息：\n> ${quoted.replace(/\n+/g, ' ')}\n\n${text}`, attachImages, readyFiles)
      : buildPromptParts(draft, attachImages, readyFiles)
    // 回合进行中发的消息会成为"排队"：**不再本地画乐观项**（C1b，2026-11-10）。
    // 发送 RPC 的应答已经带着宿主的权威队列（方案 A：读己之写），拿到就是定论；
    // 乐观项只会多出一条要跟权威结果对齐的假行。
    const queueText = body.find(part => part.type === 'text')?.text ?? ''
    // 到了要发的那一刻才记账（Intent 内核，W3-6）：在途窗口 + 同会话同正文去重
    // 两道判据都在内核里；被拒的尝试也**不会**刷新窗口。
    if (!begin(queueText || text)) return
    const retry = retryOf(body)
    const submission = retry ?? { id: newRequestId(), intent, parts: body, probe: deliveryBoundary?.() ?? {} }
    visit.pending = submission
    const sendRequestId = submission.id
    const verify = () => verifyDelivered(sessionId, body.length === 1 ? queueText : '', sendRequestId, submission.probe)
    // 幽灵用户行：点下去立刻在列表末尾画一条（不进 rows，也就不进账本/搜索）。
    const outgoingFlight = queueText === '' ? undefined : { id: sendRequestId, text: queueText, at: Date.now(), queued: queuedByRunning, afterSeq: submission.probe.afterSeq }
    if (outgoingFlight !== undefined) onOutgoing?.(outgoingFlight)
    // 插话（steer）不排队，但它同样要「点下去就可见」：写进插入队列的乐观项，
    // 等宿主 user/message 回执或 steering 快照按 id/正文认领。以前这里只弹 toast，
    // 宿主投影慢时输入框上方会空好几秒（真机「已插入本轮」条时而有时而没有）。
    const optimisticInsertId = intent === 'steer' && queueText !== ''
      ? addOptimisticInsert(sessionId, queueText)
      : undefined
    // 闸门在 send() 开头就已经记账（attempt 通过才算到这里），这里不再重复记账。
    // 停止和新消息有各自的回执。网络失败仍按原策略排队，重试不重复取消。
    let stopAccepted = false
    const queueNotice = () => intent !== 'interrupt' ? '已排队，本轮结束后自动发送'
      : stopAccepted ? '已请求停止，新消息已排队' : '未确认停止，新消息已排队'
    const beforeSend = intent === 'interrupt' && !retry
      ? cancelSession(sessionId).then(result => { stopAccepted = result?.accepted === true }, () => undefined)
      : Promise.resolve()
    void beforeSend
      .then(() => prompt(sessionId, body, sendRequestId, intent === 'steer' ? 'steer' : 'queue'))
      .then(
      (ack) => {
        // 方案 A：写操作的应答带权威队列（读己之写）—— 直接当定论，不再等投影。
        applyQueueAck(sessionId, ack)
        if (!current()) return
        // 回执 = 宿主**已接单**的权威事实（与模型何时开始无关）。带上这个时刻，
        // 客户端才能在"已送达、还没有任何输出"的长窗口里给出确定的等待态。
        if (outgoingFlight !== undefined) {
          onOutgoing?.(intent === 'steer' ? undefined : { ...outgoingFlight, acceptedAt: Date.now() })
        }
        finish()
        clearSubmitted()
        // 回合进行中发出去的消息是**排队**（session.prompt 的 mode=queue），本轮结束后
        // 宿主自己接着发：不告诉用户，他会以为消息丢了。判据用发请求前的那一刻。
        // steer 是插进当前回合，不排队也不留底稿；interrupt 走 queue，因此仍需留底稿。
        if (intent === 'steer') {
          toast('已插入当前回合')
        } else if (queuedByRunning) {
          toast(queueNotice())
          const item = ack?.queue?.find(entry => entry.requestId === sendRequestId)
          const boundary = submission.probe.afterSeq
          if (queueText) rememberQueuedEcho({
            sessionId, text: queueText, at: Date.now(), requestId: sendRequestId,
            ...(item ? { itemId: item.id } : {}),
            ...(boundary !== undefined && Number.isFinite(boundary) ? { afterSeq: boundary } : {}),
          })
        }
        // Host receipts carry the authoritative inbox. Older hosts refresh it below.
        shadowEvent({
          type: 'turn',
          at: Date.now(),
          source: 'local',
          running: true,
          lastActivityAt: Date.now(),
        })
        refreshInbox({ fresh: true })
        // `/goal …` 这类命令不产生回合，running 不会变，光等轮询的话新建的目标要等
        // 十几秒才冒出条子（真机：目标建好了、条子没出现）。发完就问一次。
        refreshGoal()
        // Fresh activity just started: drop the poll backoff so the mux
        // fallback picks the reply up immediately, not after the stall window.
        mux?.poke()
      },
      (reason: unknown) => {
        // The draft is deliberately NOT cleared on failure (only the success
        // path wipes it), so the user's text/images survive to be retried —
        // retry is just pressing send again. Surface the real reason (and the
        // stale-host hint when the host may still run an old allowlist) so a
        // failed send never looks silent.
        finish()
        if (!current()) {
          if (optimisticInsertId !== undefined) dropOptimisticInsert(sessionId, optimisticInsertId)
          return
        }
        // 没送出去：本地那条乐观排队项必须撤掉，否则会留一张永远不会发出去的卡。
        const message = errorText(reason)
        const hint = staleHostHint(message)
        const failText = hint !== undefined ? `${message} ${hint}` : message
        // 明确的拒收立刻报错。网络超时则仍保留首次提交编号，重试可由宿主去重。
        if (isConclusiveRejection(message)) {
          visit.pending = undefined
          if (optimisticInsertId !== undefined) dropOptimisticInsert(sessionId, optimisticInsertId)
          // 明确拒收：撤回幽灵行，别在列表末尾留一条永远不会被认领的假用户消息。
          onOutgoing?.(undefined)
          if (mountedRef.current) {
            setError(failText)
            toast(hint !== undefined ? '发送失败，请重启 dsh web 后再试' : `发送失败：${message}`)
          }
          return
        }
        void verify().then((check) => {
          if (!current()) {
            if (check === 'absent' && optimisticInsertId !== undefined) dropOptimisticInsert(sessionId, optimisticInsertId)
            return
          }
          if (check === 'delivered') {
            clearSubmitted()
            if (intent === 'steer') toast('已插入当前回合')
            else if (queuedByRunning) toast(queueNotice())
            refreshInbox({ fresh: true })
            mux?.poke()
            return
          }
          if (check === 'unknown') {
            // 未确认的文本与附件继续留在输入区，切换或刷新时仍能保存草稿。
            toast('正在确认消息是否送达…')
            refreshInbox({ fresh: true })
            mux?.poke()
            const confirmLater = async (): Promise<void> => {
              for (const delay of [5_000, 12_000, 25_000]) {
                await new Promise<void>((resolve) => { setTimeout(resolve, delay) })
                if (!current()) return
                // 用完整核实（队列 requestId / 同文行 / 会话尾部 user 消息），
                // 而不是只看队列 —— 发出去的消息已经从队列里消失了。
                const again = await verify()
                if (!current()) return
                if (again === 'unknown') continue
                if (again === 'delivered') {
                  clearSubmitted()
                  toast(queuedByRunning ? queueNotice() : '已送出')
                  refreshInbox({ fresh: true })
                  mux?.poke()
                  return
                }
                if (optimisticInsertId !== undefined) dropOptimisticInsert(sessionId, optimisticInsertId)
                onOutgoing?.(undefined)
                toast('消息未送达，请检查草稿')
                return
              }
              if (current()) toast('仍未确认送达，重试前请核对会话')
            }
            void confirmLater()
            return
          }
          if (optimisticInsertId !== undefined) dropOptimisticInsert(sessionId, optimisticInsertId)
          // 核实结论是"没送到"：幽灵行同样要撤（原文已经放回输入框了）。
          onOutgoing?.(undefined)
          if (!mountedRef.current) return
          setError(failText)
          toast(hint !== undefined ? '发送失败，请重启 dsh web 后再试' : `发送失败：${message}`)
        }).catch(() => {
          // 核实函数本身兜了所有异常，走到这里是意料之外：仍然按"不确定"处理，绝不谎报失败。
          if (!current()) return
          toast('消息可能已送出，正在确认…')
          refreshInbox({ fresh: true })
          mux?.poke()
        })
      },
    )
    // `offline` 必须在依赖里：B3 之前它靠 `input` 每次按键变化顺带刷新闭包，
    // 拿掉 `input` 之后漏掉它，断网写的字会走联网分支（真机表现：点了发送没反应）。
  }, [visit, deliveryBoundary, getInput, openLocal, offline, attachImages, attachFiles, uploadingFiles, getSending, sessionId, mux, quoted, runCommand, refreshInbox, refreshGoal, claimedCommand, onOutgoing,
    runningRef, mountedRef, setSending, setInput, removeDraft, setAttachImages, setAttachFiles, setQuoted, setClaimedCommand, setError, shadowEvent])

  const sendEditedMessage = useCallback(async (text: string, requestId: string) => {
    try {
      await prompt(sessionId, textParts(`用户修改了之前的提问，请忽略旧提问的回复，按修改后的内容重新回答：\n\n${text}`), requestId)
    } catch {
      if (visit.active) toast('未确认发送，修改已保留，请核实后重试')
      return
    }
    if (visit.active) clearEditMessage()
    mux?.poke()
  }, [sessionId, mux, visit, clearEditMessage])

  /** Deliver the queued prompts once the connection is back. */
  const flushQueue = useCallback(async (retry?: OutboxEntry): Promise<void> => {
    await flushOutbox(async entry => {
      try { await prompt(entry.sessionId, textParts(entry.text), entry.id) } catch (error) {
        const message = errorText(error)
        if (isConclusiveRejection(message)) throw new RejectedOutboxError(message)
        throw error
      }
    }, deliveryAccepted, retry).then(
      ({ sent, failed, uncertain }) => {
        if (uncertain) toast(`${uncertain} 条离线消息待核实，请从任务页查看`)
        else if (failed > 0) toast(`已同步 ${sent} 条，${failed} 条待重试`)
        else if (sent > 0) toast(`已同步 ${sent} 条消息`)
        if (sent > 0) mux?.poke()
      },
    )
  }, [mux])

  return { send, sendEditedMessage, claimCommand, releaseCommand, flushQueue }
}

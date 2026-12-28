/**
 * dsh-palm 适配层类型：复刻旧 `@deepseek-ai/dsh-host-apiproxy` 的契约形状。
 *
 * 0.1.5-rc.1 里 `@deepseek-ai/dsh-host-apiproxy` 已拆分为 dsh-api-* 系列，旧包不存在。
 * 本文件是 dsh-palm 对旧 apiProxy 形状的唯一类型来源：适配层把 host controllers
 * （`ctx.sessionController` 等）包装成这些旧形状，dsh-palm 其余代码（mobile-api.ts 的
 * dispatch 等）无需感知新架构。
 *
 * 类型依据：旧包 `@deepseek-ai/dsh-host-apiproxy/lib/types/api/*.d.ts`（0.1.1-rc.2）。
 */

import { z } from 'zod'
import { isMuxFrame } from './shared/mux-frames.ts'

// 本地宽松类型：避免从 @deepseek-ai/dsh-session 等包导入时解析到旧 checkout 的
// 重复类型（与 host controllers 的 npm 版本冲突）。这些类型只用于旧 apiProxy 形状，
// 运行时是普通 string/object。

/** 会话 id（宽松 string）。 */
export type SessionId = string
/** 会话事件（宽松：type 判别 + 任意字段）。 */
export type SessionEvent = { type: string; seq: number; time: number; data: unknown } & Record<string, unknown>
/** 消息 id（宽松 string）。 */
export type MessageId = string
/** 审批请求 id（宽松 string）。 */
export type ApprovalRequestId = string
/** 审批结果。 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
/** 一个问题项。 */
export interface AskUserQuestionItem {
  id: string
  question: string
  detail?: string
  header?: string
  options?: Array<{ label: string; description?: string }>
  multiSelect?: boolean
}

// ── 消息层：四象限 RPC 信封 ──────────────────────────────────────────────

/** 消息关联 id（branded string）。 */
export type RpcId = string & { readonly __rpcId: unique symbol }

/** 把字符串品牌化为 RpcId（编译期 cast，零运行时开销）。 */
export function RpcId(id: string): RpcId {
  return id as RpcId
}

/** 错误码 → details 类型映射（旧 RpcErrorDetailsMap 的 dsh-palm 用到的子集）。 */
export interface RpcErrorDetailsMap {
  'bad-request': { issues: unknown[] }
  'cancelled': Record<string, never>
  'session-not-found': { sessionId: SessionId }
  'session-running': { sessionId: SessionId }
  'model-unavailable': { provider: string; model: string }
  'session-conflict': { sessionId: SessionId; requestedCwd: string; existingCwd?: string }
  'invalid-time-zone': { value: string }
  'workspace-attach-failed': { sessionId: SessionId; workspaceId: string }
  'workspace-not-found': { workspaceId: string }
  'workspace-invalid-path': { path: string }
  'workspace-name-conflict': { name: string }
  'workspace-move-invalid': { workspaceId: string; sessionId: SessionId; beforeSessionId?: SessionId }
  'directory-unreadable': { path: string }
  'directory-exists': { path: string }
  'directory-create-failed': { path: string }
  'directory-picker-unavailable': { capability: string }
  'agent-preset-read-only': { agentPreset: string; reason: string }
  'agent-preset-locked': { sessionId: SessionId; agentPreset: string }
  'agent-preset-conflict': { sessionId: SessionId; requestedPreset: string; existingPreset?: string }
  'agent-preset-not-found': { agentPreset: string; available: string[] }
  'agent-preset-invalid': { agentPreset: string; reason: string }
  'agent-busy': { reason: string }
  'attachment-error': { reason: string }
  'queue-item-not-found': { itemId: MessageId }
  'steer-unavailable': { itemId: MessageId }
  'command-error': Record<string, never>
  'unknown-command': Record<string, never>
  'settings-rejected': { ns: string }
  'settings-conflict': { ns: string; expected: number; actual: number }
  'credential-rejected': { ref: string }
  'model-discovery-failed': { settingsNs: string; baseURL?: string }
  'title-invalid': { sessionId: SessionId }
  'fork-unavailable': { sessionId: SessionId }
  'subagent-parent-unavailable': { parentSessionId: SessionId }
  'subagent-not-found': { parentSessionId: SessionId; childSessionId: SessionId }
  'subagent-catalog-diagnostic': {
    parentSessionId: SessionId
    childSessionId: SessionId
    reason: 'corrupt' | 'unsupported' | 'unavailable'
  }
  'subagent-not-resumable': { childSessionId: SessionId }
  'subagent-unauthorized': { childSessionId: SessionId }
  'subagent-delivery-unavailable': { childSessionId: SessionId }
  'internal': Record<string, never>
  /**
   * Transport-level: the host dropped frames because a subscriber fell too far
   * behind (its queue hit the byte cap). The phone's only recovery is to re-read
   * the session, which is why this rides the normal frame channel.
   */
  'slow-consumer': Record<string, never>
}

/** 闭包错误码联合。 */
export type RpcErrorCode = keyof RpcErrorDetailsMap

/** 业务错误（code 为判别字段）。 */
export type RpcError = {
  [C in RpcErrorCode]: { code: C; message: string; details: RpcErrorDetailsMap[C] }
}[RpcErrorCode]

/** 业务成功/失败结果。 */
export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: RpcError }

/** 请求窄形：rpcId 显式，payload 为业务载荷。 */
export interface RpcRequest<P> {
  rpcId: RpcId
  payload: P
}

/** 响应窄形：rpcId 回显请求。 */
export interface RpcResponse<T> {
  rpcId: RpcId
  result: RpcResult<T>
}

/** 客户端发起的调用（wire 载体：POST /api/<method>）。 */
export interface ClientRequest {
  type: 'client-request'
  rpcId: RpcId
  method: string
  payload: unknown
}

/** 服务端响应（wire 载体：POST 的 HTTP 响应体）。 */
export interface ServerResponse {
  type: 'server-response'
  rpcId: RpcId
  result: RpcResult<unknown>
}

/** 服务端发起的消息（wire 载体：下游流帧）。 */
export interface ServerRequest {
  type: 'server-request'
  rpcId: RpcId
  method: string
  payload: unknown
}

/** 对 ServerRequest 的响应（wire 载体：POST /api/respond）。 */
export interface ClientResponse {
  type: 'client-response'
  rpcId: RpcId
  result: RpcResult<unknown>
}

/** 权威 wire 全形联合。 */
export type RpcMessage = ClientRequest | ServerResponse | ServerRequest | ClientResponse

/** 载体回执。 */
export type RpcReceipt = { accepted: true } | { accepted: false; reason: 'not-pending' | 'bad-response' }

// ── 域类型 ──────────────────────────────────────────────────────────────

/** 会话列表行。 */
export interface SessionSummary {
  sessionId: SessionId
  updatedAt: number
  running: boolean
  blank: boolean
  parentSessionId?: SessionId
  seedLength?: number
  origin?: 'subagent'
  cwd?: string
  agentPreset?: string
  projections?: SessionProjectionsBlock
}

/** 会话投影基线块。 */
export interface SessionProjectionsBlock {
  asOfSeq: number
  values: Record<string, unknown>
}

/** 会话模型目录（旧 SessionModels）。 */
export interface SessionModels {
  current: ModelSelection
  routable: boolean
  groups: ModelProviderGroup[]
  failures: ModelCatalogFailure[]
}

/** 完整模型选择。 */
export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

/** 一个 provider 及其成功加载的模型目录。 */
export interface ModelProviderGroup {
  id: string
  name: string
  models: ModelCatalogModel[]
}

/** 一个 provider 的目录查找失败。 */
export interface ModelCatalogFailure {
  id: string
  name: string
  message: string
}

/** 一个模型。 */
export interface ModelCatalogModel {
  id: string
  name: string
  description?: string
  reasoning?: ModelReasoning
}

/** 一个模型的推理元数据。 */
export interface ModelReasoning {
  efforts: ModelReasoningEffort[]
  defaultEffort?: string
}

/** 一个推理档位。 */
export interface ModelReasoningEffort {
  id: string
  name: string
  description?: string
}

/** The SDK resolves a child only through its own parent and durable mode. */
export interface SubagentParent {
  parentSessionId: string
  mode: 'one-shot' | 'continuable'
}

/** Host cursor stays fixed across reads of older pages. It is separate from a projection revision. */
export interface HistoryCut {
  throughSeq?: number
  source?: 'events' | 'page' | 'log'
  stale?: boolean
}

/** 一条历史页条目：原始事件 + 可选渲染意图。 */
export interface HistoryEntry {
  event: SessionEvent
  view?: unknown
}

/** 会话内容搜索结果。 */
export interface SessionSearchItem {
  sessionId: SessionId
  snippet: string
}

/** 工作区行。 */
export interface WorkspaceView {
  workspaceId: string
  path: string
  defaultEnvironmentId?: string
  resourcePaths?: string[]
  title: string
  sessionIds: SessionId[]
  createdAt: string
  updatedAt: string
}

/** 一个 agent preset 行。 */
export interface AgentPresetEntry {
  readonly id: string
  readonly trust?: 'system' | 'user'
  readonly isDefault: boolean
  readonly name?: string
  readonly description?: string
  readonly broken?: string
}

/** 子代理目录。 */
export interface SubagentCatalog {
  entries: SubagentListEntry[]
  parentAvailable: boolean
}

/** 子代理目录行。 */
export type SubagentListEntry =
  | {
    kind: 'child'
    id: SessionId
    activity: 'running' | 'inactive'
    hasChildren: boolean
    /** 这一轮开始的时间（activity==='running' 时才有意义）。 */
    turnStartAt?: number
    /** 子会话里最新事件的时间：显示"3 秒前有活动"，也用来识别卡住。 */
    lastEventAt?: number
  } & (
    | { mode: 'one-shot'; label?: string }
    | { mode: 'continuable'; label: string }
  )
  | { kind: 'diagnostic'; id: SessionId; reason: 'corrupt' | 'unsupported' | 'unavailable' }

/** 设置命名空间视图。 */
export interface SettingsNamespaceView {
  ns: string
  schema: unknown
  value: unknown
  base?: unknown
  user?: unknown
  applies: 'live' | 'restart'
  secrets: SettingsSecretView[]
  revision: number
}

/** 设置 secret 槽。 */
export interface SettingsSecretView {
  path: string[]
  set: boolean
}

/** 设置路径操作。 */
export type SettingsPathOpView =
  | { op: 'set'; path: string[]; value: unknown }
  | { op: 'unset'; path: string[] }

/** 后台任务行。 */
export interface JobView {
  id: string
  kind: string
  label: string
  status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  detail?: string
  startedAt: number
  finishedAt?: number
}

/** 工具渲染意图。 */
export type ToolEventView =
  | { for: 'call'; view: unknown }
  | { for: 'result'; view: unknown }

/** 待处理收件箱条目。 */
export interface QueuedInboxItem {
  id: MessageId
  placement: 'queued' | 'steering' | 'context'
  message: unknown
}

/** mux 流帧联合。 */
export type MuxFrame =
  | { type: 'host/workspaces-invalidated'; revision: number }
  | { type: 'session/event'; sessionId: SessionId; event: SessionEvent; view?: ToolEventView }
  | { type: 'session/subscribed'; sessionId: SessionId; lastSeq: number }
  // `risk` 是宿主对工具名的危险度判断（tool-risk.ts）。缺省=旧宿主，客户端按
  // `write` 处理（要求确认、展开参数），绝不因为"没声明"就放行。
  | { type: 'approval/requested'; sessionId: SessionId; approvalId: ApprovalRequestId; toolName: string; callId?: string; reason?: string; risk?: 'read' | 'write' | 'exec' | 'install' }
  | { type: 'approval/resolved'; sessionId: SessionId; approvalId: ApprovalRequestId; outcome: ApprovalOutcome }
  | { type: 'question/requested'; sessionId: SessionId; questions: AskUserQuestionItem[] }
  | { type: 'question/resolved'; sessionId: SessionId; questionRpcId: RpcId; outcome: 'answered' | 'cancelled' }
  | { type: 'session/queue'; sessionId: SessionId; items: QueuedInboxItem[] }
  | { type: 'session/jobs'; sessionId: SessionId; jobs: JobView[] }
  | { type: 'session/projection'; sessionId: SessionId; key: string; value: unknown; seq: number }
  // 目标服务的进程内授权变化（goal/activation-changed）。宿主的 goal 投影只发
  // durable 快照，撤授权不改相位，所以桌面端点「暂停」时投影帧根本不会来；
  // 手机端要把按钮从「暂停」换成「继续」，只能靠这一帧。
  | { type: 'goal/activation'; sessionId: SessionId; activation: 'armed' | 'disarmed' }
  // 会话列表的实时状态：宿主 `api-session/*` 五事件的镜像（桌面端消费同一批，
  // session-controller client/index.ts:102-110）。手机端的列表原来是拉取驱动，
  // 于是桌面端新建/关闭的会话、running 点、活动时间要等一次列表拉取才更新。
  | { type: 'session/added'; summary: SessionSummary }
  | { type: 'session/removed'; sessionId: SessionId }
  | { type: 'session/status'; sessionId: SessionId; running: boolean }
  // 轮次边界推断帧，与宿主总线的 `session/status` 分开。
  //
  // 两处都发同一个 `session/status` 时，同一个 socket 上会出现两条语义不同、
  // 没有版本号的帧：总线的权威结论与边界推断可以毫秒级互打脸（turn/end 后桌面
  // 立刻又起一轮时，「绿点闪一下」就是这么来的）。独立 discriminant 让客户端按
  // 来源仲裁；老 bundle 会按未知帧丢弃，正好退回"只由总线驱动"。
  | {
    type: 'session/turn-boundary'
    sessionId: SessionId
    running: boolean
    source: 'inferred'
    seq?: number
  }
  | { type: 'session/activity'; sessionId: SessionId; updatedAt: number }
  | { type: 'session/error'; sessionId: SessionId; message: string }
  // 传输层保活帧：不带任何状态，只用来证明这条 SSE 还在送东西。心跳必须是
  // 真帧而不是 SSE 注释行——注释会被 EventSource 规范直接丢掉，页面永远看不到，
  // 于是客户端按"多久没收到帧"判存活时会在空闲期误判成断流、掉回轮询。
  | { type: 'mux/ping' }
  | { type: 'stream/error'; error: RpcError }

/**
 * mux 流帧的本地宽松 zod schema（复刻旧 `events.schema` 的 muxFrameSchema）。
 * 只校验 `type` 判别字段是否属于已知 mux 帧类型（未知帧被丢弃，与旧行为一致），
 * 其余字段保持宽松——业务层已按 MuxFrame 形状消费，无需在此深校验。
 */
export const muxFrameSchema = z.custom<MuxFrame>((data) => isMuxFrame(data))

/**
 * 已知 mux 帧类型集合来自 `shared/mux-frames.ts` —— 宿主半与手机半共用同一份，
 * 不再各自手写（两份集合曾同时漏掉 `goal/activation`，导致目标条的暂停/继续
 * 按钮永远不跟随）。
 */
export { MUX_FRAME_TABLE, MUX_FRAME_TYPES, isMuxFrame } from './shared/mux-frames.ts'

/**
 * server-request 信封的本地宽松 zod schema（复刻旧 `rpc.schema` 的 serverRequestSchema）。
 * payload 槽保持宽松（业务层做第二层解析）。
 */
export const serverRequestSchema = z.object({
  type: z.literal('server-request'),
  rpcId: z.string(),
  method: z.string(),
  payload: z.unknown(),
})

/** host 流帧联合。 */
export type HostFrame =
  | { type: 'host/session-added'; sessionId: SessionId; blank: boolean; parentSessionId?: SessionId; origin?: 'subagent'; cwd?: string; agentPreset?: string }
  | { type: 'host/session-removed'; sessionId: SessionId }
  | { type: 'host/session-status'; sessionId: SessionId; running: boolean }
  | { type: 'host/agent-error'; sessionId: SessionId; message: string }
  | { type: 'host/workspace-changed'; workspace: WorkspaceView }
  | { type: 'host/workspace-removed'; workspaceId: string }
  | { type: 'host/workspace-order-changed'; workspaceIds: string[] }
  | { type: 'host/archived-sessions-changed'; archivedSessionIds: SessionId[] }
  | { type: 'host/remote-event'; event: string; args: unknown[] }
  | { type: 'stream/error'; error: RpcError }

// ── ApiProxy 根接口（适配层要复刻的形状） ────────────────────────────────

/** 旧 ApiProxy 根接口：dsh-palm 用到的 domain/method。 */
export interface ApiProxy {
  capabilities?(): import('./host-capabilities.ts').HostCapabilities
  readState?(sessionId: string): Promise<import('./host-capabilities.ts').PassiveState | undefined>
  searchStream?: import('./host/session-search.ts').HostSearchStream | undefined
  sessions: {
    list(request: RpcRequest<{ cursor?: string }>): Promise<RpcResponse<{ items: SessionSummary[] }>>
    history(request: RpcRequest<{ sessionId: SessionId; child?: SubagentParent; beforeSeq?: number; maxMessages?: number; fresh?: boolean; throughSeq?: number }>, signal?: AbortSignal): Promise<RpcResponse<HistoryCut & { events: HistoryEntry[]; hasMore: boolean; projections?: SessionProjectionsBlock }>>
    search(request: RpcRequest<{ query: string }>, signal: AbortSignal): Promise<RpcResponse<{ items: SessionSearchItem[]; hasMore: boolean }>>
    create(request: RpcRequest<{ workspaceId?: string; cwd?: string; sessionId?: SessionId; agentPreset?: string }>): Promise<RpcResponse<{ sessionId: SessionId; agentPreset?: string }>>
    prompt(request: RpcRequest<{ sessionId: SessionId; mode: 'queue' | 'steer'; content: unknown[]; clientTimeZone?: string }>): Promise<RpcResponse<{ accepted: true }>>
    models(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<SessionModels>>
    selectModel(request: RpcRequest<{ sessionId: SessionId; provider: string; model: string; reasoningEffort?: string }>): Promise<RpcResponse<{ selected: ModelSelection }>>
    rename(request: RpcRequest<{ sessionId: SessionId; title: string }>): Promise<RpcResponse<{ title: string; seq: number }>>
    cancel(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<{ accepted: true }>>
    updateQueue(request: RpcRequest<{ sessionId: SessionId; itemId: MessageId; action: unknown }>): Promise<RpcResponse<{ accepted: true }>>
    resumeQueue?(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<{ accepted: true }>>
  }
  workspace: {
    revision?(): number
    pinSession?(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<{ pinnedSessionIds: string[] }>>
    unpinSession?(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<{ pinnedSessionIds: string[] }>>
    /** `archivedChangedAt` = 归档集最后一次变化的时刻（0/缺省 = 还没有可信的 baseline）。 */
    list(request: RpcRequest<Record<string, never>>): Promise<RpcResponse<{ items: WorkspaceView[]; archivedSessionIds: SessionId[]; archivedChangedAt?: number; workspaceRevision?: number; pinnedSessionIds?: string[]; canPinSessions?: boolean }>>
    create(request: RpcRequest<{ path: string }>): Promise<RpcResponse<{ workspace: WorkspaceView; created: boolean }>>
    rename(request: RpcRequest<{ workspaceId: string; title: string }>): Promise<RpcResponse<{ workspace: WorkspaceView }>>
    delete(request: RpcRequest<{ workspaceId: string }>): Promise<RpcResponse<{ deleted: true }>>
    archiveSession(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<{ archivedSessionIds: SessionId[] }>>
  }
  agentPresets: {
    list(request: RpcRequest<Record<string, never>>): Promise<RpcResponse<{ presets: AgentPresetEntry[]; authorable: boolean; hasDocument: boolean }>>
  }
  subagents: {
    list(request: RpcRequest<{ parentSessionId: SessionId }>, signal?: AbortSignal): Promise<RpcResponse<SubagentCatalog>>
  }
  settings: {
    describe(request: RpcRequest<Record<string, never>>): Promise<RpcResponse<{ writable: boolean; hasDocument: boolean; namespaces: SettingsNamespaceView[] }>>
    mutate(request: RpcRequest<{ ns: string; ops: SettingsPathOpView[]; expectedRevision?: number }>): Promise<RpcResponse<SettingsNamespaceView>>
  }
  events: {
    mux(
      request: RpcRequest<{ since?: Record<SessionId, number> }>,
      signal: AbortSignal,
      accept?: (frame: MuxFrame) => boolean,
    ): AsyncIterable<RpcRequest<MuxFrame>>
  }
  respond(message: ClientResponse): Promise<RpcReceipt>
}

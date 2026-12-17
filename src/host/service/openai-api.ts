// src/host/service/openai-api.ts
//
// 模式二服务进程内的 OpenAI 兼容 API **核心**（不含 HTTP 适配，见 ./openai-http.ts）：
//   - 请求解析与校验（messages 末条 user 文本、userId 必填）；
//   - 鉴权与并发上限（in-flight 计数）；
//   - 一次编排运行：userId → 会话 → 根 Agent → 编排运行（有断点自动续跑）
//     → 父代理回合事件增量推进 → 回合结束且 run 终态后收尾；
//   - 会话事件流读取适配（DSH 0.1.2 的 seq/eventAt，兼容 0.1.1 的 events）。
//
// 轮询推进同时调用 sweep()（watchdog 单次扫描，跨请求在途去重）——服务进程内看护
// 周期默认 15s，请求等待需主动推进状态机（父代理回合终态判定/空闲超时）。
//
// 为什么与 HTTP 层分开：本核心只依赖编排运行时与数据层的抽象缝（可纯逻辑测试），
// HTTP/SSE 是 webServer 官方契约的适配层（路由注册、响应序列化、请求体读取）——
// 两者的变化依据不同（编排契约 vs webServer 契约）。

import { createHash, timingSafeEqual } from 'node:crypto'
import type { FlowStore } from '../storage/flow-store.js'
import { findResumableRun, type OrchestratorRuntime } from '../orchestrator/index.js'
import { resolveNewSessionCwd } from '../sessions/session-provider.js'
import type { RunStatus } from '../shared/types.js'

/** OpenAI 兼容错误（status 供 HTTP 层；type/code 供 error body）。 */
export class OpenAiError extends Error {
  readonly status: number
  readonly type: string
  readonly code: string
  constructor(status: number, type: string, code: string, message: string) {
    super(message)
    this.name = 'OpenAiError'
    this.status = status
    this.type = type
    this.code = code
  }
}

// 会话事件流读取（DSH 0.1.2 适配，A4-03/A4-04）：0.1.2 移除 session.events，改
// seq/eventAt() 按需读取（branded number 运行时仍是普通非负整数）；此处零官方类型
// 依赖守卫，兼容 0.1.1 的 events 数组。

/** 会话事件流当前长度：0.1.2 用 session.seq；旧版本回退 events.length。 */
function sessionEventLengthOf(session: unknown): number {
  if (!session || typeof session !== 'object') return 0
  const s = session as { seq?: unknown; events?: unknown[] }
  const viaEvents = Array.isArray(s.events) ? s.events.length : 0
  const seq = Number(s.seq)
  if (Number.isFinite(seq) && seq >= 0) {
    // seq 权威；但「seq 与 events 并存且 seq 为 0、events 非空」的过渡/fake 态下
    // 以 events 为准（防御性：0.1.2 真会话无 events 字段，不受此分支影响）。
    return seq > 0 || viaEvents === 0 ? seq : viaEvents
  }
  return viaEvents
}

/**
 * 读取第 index 个会话事件：eventAt(index) 仅为旧宿主降级路径（rc.3 已 deprecated，
 * UP/dsh-session-data/src/data.ts:186）；越界/缺失返回 undefined。
 * // fallback：此处 eventAt 是显式降级兜底，首选路径为 sessionEventsInRange 的 readEvents。
 */
function sessionEventAt(session: unknown, index: number): unknown {
  if (!session || typeof session !== 'object') return undefined
  const s = session as { eventAt?: (i: number) => unknown; events?: unknown[] }
  if (typeof s.eventAt === 'function') {
    try {
      return s.eventAt(index) // fallback: 旧宿主降级，rc.3 首选 readEvents
    } catch {
      return undefined // 越界/校验失败：按无事件处理
    }
  }
  return Array.isArray(s.events) ? s.events[index] : undefined
}

/**
 * 读取 [from, toExclusive) 区间的会话事件切片。
 * rc.3 首选 session.readEvents(from,toExclusive)（异步，UP/dsh-session-data/src/data.ts:171）；
 * 仅 eventAt/events 的旧宿主降级逐条读取（见 sessionEventAt 的 // fallback 标注）。
 */
async function sessionEventsInRange(session: unknown, from: number, toExclusive: number): Promise<unknown[]> {
  if (!session || typeof session !== 'object') return []
  const s = session as { readEvents?: (from?: number, toExclusive?: number) => Promise<unknown> }
  if (typeof s.readEvents === 'function') {
    try {
      const slice = await s.readEvents(from, toExclusive)
      if (Array.isArray(slice)) return slice
    } catch {
      // readEvents 失败 → 降级逐条读取（旧宿主/fake 兼容，不抛错）
    }
  }
  const out: unknown[] = []
  for (let index = from; index < toExclusive; index += 1) out.push(sessionEventAt(session, index))
  return out
}

/** 轮询间隔（流式增量刷新/终态检测）。 */
export const OPENAI_POLL_MS = 200

/** SSE 流式响应超时默认值（需求文档 §5：默认 5 分钟，可配置）。 */
export const DEFAULT_SSE_TIMEOUT_MS = 5 * 60 * 1000

/** 客户端断开时的内部错误码（HTTP 层用于静默收尾）。 */
export const CLIENT_CLOSED_CODE = 'client_closed'

export interface OpenAiApiDeps {
  /** 数据层（userId 映射/断点查找）。 */
  store: FlowStore
  /** 编排运行时（startRun/resumeRun/runSnapshot）。 */
  orchestrator: OrchestratorRuntime
  /** 服务 id（编排 flowId 与映射文件作用域）。 */
  serviceId: string
  /** 鉴权密钥（null 关闭）。 */
  apiKey: string | null
  /** 单服务并发请求上限（超出 429）。 */
  maxConcurrent: number
  /** userId → sessionId（SessionMap.resolve）。 */
  resolveSession(userId: string): Promise<string>
  /**
   * 新建会话（「服务级新会话」：服务文档 startNewSession=true 时每次请求新建
   * 独立会话运行，cwd=服务工作区路径；弱化同一 userId 的跨请求连续性）。
   * 缺省时回退 resolveSession（现有复用会话语义）。
   */
  createSession?(options: { agentPreset?: string; cwd?: string }): Promise<string>
  /** 按会话取/建根 Agent（服务进程内装配）。 */
  ensureRootAgent(sessionId: string): Promise<{ agent: unknown; provider?: string; model?: string }>
  /** watchdog 单次推进（回合终态/空闲判定）。 */
  sweep(): Promise<void>
  /** 轮询间隔（测试可控）。 */
  pollMs?: number
  /** SSE 流式响应超时（毫秒；需求文档 §5 默认 5 分钟，缺省取默认值）。 */
  sseTimeoutMs?: number
  /** 日志缝。 */
  logger?: { warn?(message: string): void }
}

/** runChat 扩展选项（客户端断开信号 + 超时控制，Bug 22/23）。 */
export interface RunChatOptions {
  /** 客户端断开信号：aborted 时停止后台运行并抛 client_closed 错误。 */
  signal?: AbortSignal
  /** 等待超时（毫秒）；缺省取 deps.sseTimeoutMs ?? DEFAULT_SSE_TIMEOUT_MS。 */
  timeoutMs?: number
}

/** 解析后的聊天请求。 */
export interface ParsedChatRequest {
  userId: string
  question: string
  stream: boolean
  model?: string
}

/** 一次编排运行的结果。 */
export interface ChatRunResult {
  /** 父代理最终回答文本（流式/非流式同源）。 */
  text: string
  /** run 终态（completed/failed/stopped/paused）。 */
  status: RunStatus
  /** 运行 id（诊断）。 */
  runId: string
  /** 失败时的错误描述。 */
  error?: string
}

/** 解析并校验请求（鉴权在路由层经 headers 完成；此处校验 userId/messages）。 */
export function parseChatRequest(body: unknown, userIdFromHeader?: string): ParsedChatRequest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new OpenAiError(400, 'invalid_request_error', 'bad_request', '请求体必须为 JSON 对象')
  }
  const raw = body as Record<string, unknown>
  const messages = raw.messages
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new OpenAiError(400, 'invalid_request_error', 'bad_request', 'messages 必须为非空数组')
  }
  const userId = String(raw.user_id ?? userIdFromHeader ?? '').trim()
  if (!userId) {
    throw new OpenAiError(400, 'invalid_request_error', 'missing_user_id', '必须提供 userId（body user_id 或 Header X-User-Id）')
  }
  let question = ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index] as { role?: unknown; content?: unknown } | null
    if (entry && entry.role === 'user') {
      question = extractText(entry.content)
      break
    }
  }
  if (!question.trim()) {
    throw new OpenAiError(400, 'invalid_request_error', 'bad_request', 'messages 中缺少 user 文本内容')
  }
  return {
    userId,
    question: question.trim(),
    stream: raw.stream === true,
    ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim() } : {}),
  }
}

/** content 字段文本提取（字符串直接返回；块数组取 text 块拼接）。 */
function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : ''))
      .join('')
  }
  return ''
}

/**
 * OpenAI 兼容 API 核心（纯逻辑可测；webServer 注册为薄壳，见 ./openai-http.ts）。
 */
export class OpenAiApi {
  /** in-flight 请求计数（并发上限）。 */
  private inflight = 0
  /** in-flight watchdog 扫描（跨请求重入去重；见 sweep）。 */
  private sweeping: Promise<void> | null = null

  constructor(private readonly deps: OpenAiApiDeps) {}

  /**
   * 单次 watchdog 推进（各请求的轮询循环共用入口）。
   *
   * 重入去重（与 SchedulerEngine.sweep 同构）：多个并发请求各有自己的轮询循环，
   * 若各自直接调用 deps.sweep()，同一时刻会并发扫描同一批运行——同一运行被并发
   * 判定终态/重复挂起。在途扫描共享同一个 Promise，扫描结束即释放（不粘住后续推进；
   * 顺序调用之间的次数语义不变）。
   */
  async sweep(): Promise<void> {
    if (this.sweeping) return this.sweeping
    const task = this.deps.sweep()
    this.sweeping = task
    try {
      await task
    } finally {
      if (this.sweeping === task) this.sweeping = null
    }
  }

  /** 鉴权校验：apiKey 配置非空时要求 Authorization: Bearer <apiKey>。 */
  authorize(authorization: unknown): void {
    const key = this.deps.apiKey
    if (!key) return
    const header = String(authorization ?? '').trim()
    const expected = `Bearer ${key}`
    // 恒定时间比较：普通 !== 会在首个不同字节短路，暴露「已匹配前缀长度」这一时序侧信道。
    // 先各自 sha256 到 32 字节再比，长度恒等，故无需先比长度。
    const provided = createHash('sha256').update(header).digest()
    const wanted = createHash('sha256').update(expected).digest()
    if (!timingSafeEqual(provided, wanted)) {
      throw new OpenAiError(401, 'authentication_error', 'invalid_api_key', 'API Key 无效')
    }
  }

  /** 获取并发槽；超限抛 429。返回释放函数（finally 必调）。 */
  acquire(): () => void {
    const limit = this.deps.maxConcurrent > 0 ? this.deps.maxConcurrent : 1
    if (this.inflight >= limit) {
      throw new OpenAiError(429, 'rate_limit_error', 'concurrent_limit', `并发请求超过上限（${limit}）`)
    }
    this.inflight += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.inflight -= 1
    }
  }

  /** 执行一次编排请求（wait 循环 + 事件增量回调）。 */
  async runChat(
    input: ParsedChatRequest,
    onDelta?: (delta: string) => void,
    options: RunChatOptions = {},
  ): Promise<ChatRunResult> {
    // 「服务级新会话」（旧数据兼容）：服务文档 startNewSession=true 时每请求新建
    // 独立会话（cwd=工作区），请求间不连续（不复用断点）；关闭时保持
    // userId→sessionId 映射 + 断点续跑。工作台全局化改版后新服务实例不再写入该
    // 字段（保存端点剥除）——新服务恒为「userId 固定会话 + 断点续跑」语义。
    const serviceDoc = await this.deps.store.getServiceById(this.deps.serviceId).catch(() => null)
    const startNewSession = serviceDoc?.startNewSession === true
    // 服务级新会话不继承服务归属会话的 cwd（无创建者语义）；cwd 决策仍走唯一实现。
    const workspacePath = await resolveNewSessionCwd({ workspacePath: serviceDoc?.workspacePath })
    const sessionId = startNewSession
      ? this.deps.createSession
        ? await this.deps.createSession({
            agentPreset: 'standard',
            ...(workspacePath ? { cwd: workspacePath } : {}),
          })
        : await this.deps.resolveSession(input.userId) // 能力缺失回退映射（防御）
      : await this.deps.resolveSession(input.userId)
    const { agent } = await this.deps.ensureRootAgent(sessionId)
    const agentLike = (agent ?? null) as {
      followup?(message: unknown): unknown
      session?: { seq?: unknown; events?: unknown[] }
    } | null
    if (!agentLike || typeof agentLike.followup !== 'function') {
      throw new OpenAiError(500, 'server_error', 'agent_unavailable', '服务会话 Agent 不可用')
    }

    // 有断点（暂停/中断）自动续跑；否则全新编排；新会话模式每请求全新启动
    const prev = startNewSession
      ? null
      : await findResumableRun(this.deps.store, { sessionId, flowId: this.deps.serviceId })
    const started = prev
      ? await this.deps.orchestrator.resumeRun({ sessionId, flowId: this.deps.serviceId, fromRunId: prev.id })
      : await this.deps.orchestrator.startRun({ sessionId, flowId: this.deps.serviceId, mode: 'mode2', question: input.question })
    const runId = started.runId

    // 父代理回合事件增量推进（assistant/message 累计文本）
    let baseSeq = Number(agentLike.session?.seq ?? 0)
    let text = ''
    const pollMs = this.deps.pollMs ?? OPENAI_POLL_MS
    // 等待上界（需求 §5：SSE 超时；Bug 22——之前无限轮询，超时后停止运行并抛错）
    const timeoutMs = options.timeoutMs ?? this.deps.sseTimeoutMs ?? DEFAULT_SSE_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs
    // 客户端提前断开：终止后台运行（Bug 23——之前轮询继续、并发槽被占满）
    const isAborted = (): boolean => options.signal?.aborted === true
    const abort = async (): Promise<void> => {
      await this.deps.orchestrator.stopRun(runId).catch(() => {})
    }
    const throwClientClosed = async (): Promise<never> => {
      await abort()
      throw new OpenAiError(499, 'client_error', CLIENT_CLOSED_CODE, '客户端已断开连接，已停止后台编排运行')
    }
    // 断开信号一到就停止运行，而不是等下一轮顶部再发现：轮询循环里「sweep + 事件推进 +
    // 终态判定 + sleep」整段都在 aborted 置位之后继续执行，断开到停止之间白占一个周期。
    // 监听器在 runChat 返回前摘除（正常终态/超时/断开三条出口都经 finally）。
    // stopRun 幂等：监听器与循环内的判定分支可能都调到它。
    const signal = options.signal
    const onAbort = (): void => { void abort() }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      for (;;) {
        if (isAborted()) await throwClientClosed()
        if (Date.now() >= deadline) {
          await abort()
          throw new OpenAiError(
            504,
            'server_error',
            'generation_timeout',
            `SSE 流式响应超时（${Math.round(timeoutMs / 1000)} 秒），已停止后台编排运行`,
          )
        }
        await this.sweep()
        // 断开判定必须在扫描返回后再做一次：监听器已把运行停成终态，
        // 若此处直接按终态返回，调用方会把「客户端断开导致的停止」当成正常收尾
        // （稳定语义 client_closed 丢失）。事件处理与终态返回之间无 await，故两次判定已覆盖整轮。
        if (isAborted()) await throwClientClosed()
        const eventLength = sessionEventLengthOf(agentLike.session)
        const events = await sessionEventsInRange(agentLike.session, baseSeq, eventLength)
        for (const event of events) {
          const typed = event as { type?: unknown; data?: { message?: { content?: unknown } } } | null
          if (!typed) continue
          if (typed.type === 'assistant/message' && typed.data?.message?.content !== undefined) {
            const joined = extractText(typed.data.message.content)
            if (joined && joined !== text) {
              const delta = joined.startsWith(text) ? joined.slice(text.length) : joined
              text = joined
              if (delta && onDelta) onDelta(delta)
            }
          }
        }
        baseSeq = eventLength

        const snapshot = this.deps.orchestrator.runSnapshot(runId)
        const status = snapshot?.status
        if (status !== undefined && status !== 'running') {
          return {
            text,
            status,
            runId,
            ...(status !== 'completed' ? { error: failureText(status, snapshot?.summary ?? '') } : {}),
          }
        }
        // 回合结束但 run 未终态时，继续等待 wf_finish 收尾/看护兜底（继续轮询）
        await sleep(pollMs)
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** GET /v1/models：服务模型信息（父代理节点模型；缺失返回空列表）。 */
  async models(): Promise<{ object: string; data: Array<{ id: string; object: string; owned_by: string; created: number }> }> {
    const service = await this.deps.store.getServiceById(this.deps.serviceId).catch(() => null)
    const parent = service?.nodes?.find((node) => node.kind === 'parent')
    const data = (parent as { data?: Record<string, unknown> } | undefined)?.data
    const model = typeof data?.model === 'string' && data.model ? data.model : undefined
    const provider = typeof data?.provider === 'string' && data.provider ? data.provider : undefined
    if (model) {
      return {
        object: 'list',
        data: [{ id: model, object: 'model', owned_by: provider ?? 'workflow', created: 0 }],
      }
    }
    return { object: 'list', data: [] }
  }
}

/** 终态失败的中文描述（SSE 错误行/非流式 error 用）。 */
export function failureText(status: RunStatus, summary: string): string {
  if (status === 'failed') return summary || '编排运行失败'
  if (status === 'stopped') return summary || '编排运行被停止'
  if (status === 'paused') return summary || '编排已暂停'
  return `编排异常结束（${status}）`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

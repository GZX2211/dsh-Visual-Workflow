// src/host/agent/agents-host.ts
//
// 会话根 Agent（父代理）服务适配：CordisAgentHost 实现编排运行时的 AgentHost 缝
// （可用性/取根 Agent/followup 注入/回合终态/子代理存活），以及 agents/subagents
// 服务的惰性解析（运行时守卫，零官方类型依赖）。

import type { Context } from '@deepseek-ai/cordis'
import type { AgentHost, RootAgentLike, RootInjectedMessage, TurnEndInfo } from '../orchestrator/index.js'
import type { FlowStore } from '../storage/flow-store.js'
import type { AgentsServiceLike, SubagentsServiceLike } from './runner.js'

// ---------------------------------------------------------------------------
// 会话事件流读取
// ---------------------------------------------------------------------------
// 事件流访问形态：seq（当前日志长度）/ eventAt(seq) 取单个事件 / events 数组。
// SessionSeq/SessionLogOffset 为 branded number，运行时仍是普通非负整数。
// 运行时守卫兼容双版本形态，避免零官方类型依赖被打破。

/** 会话事件倒序扫描上限（只关心最新若干条；防止极端长日志全量物化）。 */
const SESSION_EVENT_LOOKBACK = 200

/**
 * 自会话事件流末尾向前扫描，返回首个满足 predicate 的事件（最新优先）。
 * 兼容 DSH 0.1.2（seq/eventAt）与 0.1.1（events 数组）；读取失败返回 null（降级，
 * 不抛错——看护/产出读取属辅助路径）。
 */
function scanLatestSessionEvent(
  session: unknown,
  predicate: (event: Record<string, unknown>) => boolean,
): Record<string, unknown> | null {
  if (!session || typeof session !== 'object') return null
  const s = session as { seq?: unknown; eventAt?: (seq: number | unknown) => unknown; events?: unknown[] }
  // 长度：0.1.2 用 seq（当前日志长度）；旧版本回退 events.length。
  const seq = Number(s.seq)
  const length = Number.isFinite(seq) && seq >= 0 ? seq : (Array.isArray(s.events) ? s.events.length : 0)
  const from = Math.max(0, length - SESSION_EVENT_LOOKBACK)
  for (let index = length - 1; index >= from; index -= 1) {
    let event: unknown
    if (typeof s.eventAt === 'function') {
      try {
        // 仅无 readEvents 的旧宿主走此同步随机读；DSH 0.3.0 首选 readEvents
        // （见 async scanLatestSessionEventAsync）。
        event = s.eventAt(index) // fallback: deprecated 降级路径，旧宿主兼容
      } catch {
        event = undefined
      }
    }
    if (event === undefined && Array.isArray(s.events)) event = s.events[index]
    if (event !== null && typeof event === 'object' && predicate(event as Record<string, unknown>)) {
      return event as Record<string, unknown>
    }
  }
  return null
}

/**
 * DSH 0.3.0 首选事件扫描：优先 `await session.readEvents(from,to)` 读取回看切片，
 * 无 readEvents 的旧宿主降级到同步 `eventAt`/`events` 扫描；读取抛错返回 null（辅助路径）。
 *
 * 【官方依据】`ReadonlySessionData.readEvents(from?,toExclusive?)`（UP/dsh-session-data/src/data.ts:177）
 * 为首选；`eventAt`（:181）/`snapshotEvents`（:190）/@deprecated——新调用禁止。
 * readEvents 为异步，故作为新增异步增强方法暴露；同步 AgentHost 契约保持不变（R4 裁决）。
 */
async function scanLatestSessionEventAsync(
  session: unknown,
  predicate: (event: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown> | null> {
  if (!session || typeof session !== 'object') return null
  const s = session as {
    seq?: unknown
    readEvents?: (from?: number, to?: number) => Promise<readonly unknown[]>
  }
  if (typeof s.readEvents === 'function') {
    try {
      const seq = Number(s.seq)
      const length = Number.isFinite(seq) && seq >= 0 ? seq : 0
      const from = Math.max(0, length - SESSION_EVENT_LOOKBACK)
      const slice = await s.readEvents(from, length)
      const list = Array.isArray(slice) ? slice : []
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const event = list[index]
        if (event !== null && typeof event === 'object' && predicate(event as Record<string, unknown>)) {
          return event as Record<string, unknown>
        }
      }
      return null
    } catch {
      // readEvents 抛错：辅助路径不影响运行，降级 null（不回退到 deprecated eventAt）
      return null
    }
  }
  // 旧宿主（无 readEvents）：降级到同步 eventAt/events 扫描（含 // fallback 标注）。
  return scanLatestSessionEvent(session, predicate)
}

/** turn/end 事件 → TurnEndInfo 的翻译（同步/异步两路径共用，口径不变）。 */
function turnEndInfoOf(event: Record<string, unknown> | null, afterMs: number): TurnEndInfo | null {
  if (!event) return null
  if ((Number(event.time) || 0) < afterMs) return null
  const reason = (event.data as { reason?: { kind?: unknown; error?: unknown } } | undefined)?.reason
  const kind = reason?.kind
  if (kind === 'error') return { kind: 'error', error: reason?.error ?? {} }
  if (kind === 'blocked') return { kind: 'error', error: { message: '父代理回合被拒绝（blocked）：pre-step 未通过，编排无法继续推进', code: 'TURN_BLOCKED' } }
  if (kind === 'aborted') return { kind: 'aborted' }
  return null
}

/** assistant/message 事件 → 父代理文本（同步/异步两路径共用，口径不变）。 */
function assistantTextOf(event: Record<string, unknown> | null, afterMs: number): string | null {
  if (!event) return null
  if ((Number(event.time) || 0) < afterMs) return null
  const content = (event.data as { message?: { content?: unknown } } | undefined)?.message?.content
  if (Array.isArray(content)) {
    const joined = content
      .map((block) => {
        const value = block as { type?: unknown; text?: unknown } | null
        return value && value.type === 'text' ? String(value.text ?? '') : ''
      })
      .filter(Boolean)
      .join('\n')
      .trim()
    if (joined) return joined
  }
  return null
}

// ── agents 服务适配 ─────────────────────────────────────────────────────
// 会话根 Agent（父代理）服务的最小结构适配：零官方类型依赖，全部运行时守卫。

/** agents 服务注册表的最小结构（运行时守卫后收窄）。 */
interface AgentsRegistryLike {
  get(id: string): unknown
}

export class CordisAgentHost implements AgentHost {
  constructor(private readonly ctx: Context) {}

  /** 解析 agents 服务（缺省/不可用时返回 null，调用方给明确错误）。 */
  private agentsService(): AgentsRegistryLike | null {
    const service: unknown = this.ctx.get('agents')
    if (service !== null && typeof service === 'object' && typeof (service as { get?: unknown }).get === 'function') {
      return service as AgentsRegistryLike
    }
    return null
  }

  available(): boolean {
    return this.agentsService() !== null
  }

  getRootAgent(sessionId: string): RootAgentLike | null {
    const service = this.agentsService()
    if (!service) return null
    const raw = service.get(sessionId)
    if (raw === null || typeof raw !== 'object') return null
    return raw as RootAgentLike
  }

  /** 按会话 id 取子代理 agent（wf_send_message 投递缝用；未激活返回 null）。 */
  getChildAgent(childId: string): RootAgentLike | null {
    const service = this.agentsService()
    if (!service) return null
    try {
      const raw = service.get(childId)
      if (raw === null || typeof raw !== 'object') return null
      return raw as RootAgentLike
    } catch {
      return null
    }
  }

  followupRoot(agent: RootAgentLike, message: RootInjectedMessage): void {
    if (typeof agent.followup !== 'function') {
      throw new Error('当前会话 Agent 未激活；请先在对话区发送一条消息后重试')
    }
    agent.followup(message)
  }

  /**
   * 会话根 Agent 在 afterMs 之后的最新 turn/end（无则 null）。
   *
   * dsh-session 的 `TurnEndReasonMap`（merge-extensible）含 7 种 kind：
   * `completed` / `aborted`（带 cancel cause）/ `blocked` / `error`（结构化 LlmFailure）/
   * `max-tokens` / `interrupted`（崩溃孤儿回合事后收口）/ `forked`（fork 种子构造收口）。
   * 本适配的终态翻译口径：
   *   - `error` → 编排已死（模型/工具/官方内部错误）→ 运行 failed；
   *   - `blocked` → pre-step 被拒绝，父代理回合停住且不会自行恢复 → 同样按编排已死
   *     处理（运行 failed）。若不纳入，运行只能等空闲看护（默认 30 分钟）超时收敛；
   *   - `aborted` → 用户中止（对话区停止按钮）→ 保持运行，等下一次调度（见 watchdog）；
   *   - `completed` / `max-tokens` / `interrupted` / `forked` / 未知 kind → null（不判终态）：
   *     completed 是正常回合结束（父代理可能还有后续调度）；max-tokens 只表示本轮输出
   *     被截断、父代理仍可继续；interrupted/forked 只出现在冷读与 fork 种子，运行中
   *     看护不应据此判定。未知 kind 一律保守返回 null（官方可扩展，不得因未知而误判）。
   * 若将来需要把 max-tokens 也纳入终态判定，属编排语义变更：必须同时改
   * TurnEndInfo 契约、看护分支与测试（适配必须取证可追溯）。
   */
  latestTurnEnd(sessionId: string, afterMs: number): TurnEndInfo | null {
    const root = this.getRootAgent(sessionId)
    if (!root) return null
    // 同步契约（AgentHost，#6 watchdog 消费）保持不变；eventAt 降级路径已标 // fallback。
    const event = scanLatestSessionEvent(root.session, (candidate) => candidate.type === 'turn/end')
    return turnEndInfoOf(event, afterMs)
  }

  /**
   * DSH 0.3.0 首选异步终态读取：优先 `session.readEvents`（agent/created 之外的辅助路径增强）。
   * 同步 `latestTurnEnd` 契约保留给 #6 watchdog；本方法供可 await 的消费方（未来集成）使用，
   * 不改动 orchestrator seam（R4 跨任务接口变更须管理者仲裁）。
   */
  async readLatestTurnEnd(sessionId: string, afterMs: number): Promise<TurnEndInfo | null> {
    const root = this.getRootAgent(sessionId)
    if (!root) return null
    const event = await scanLatestSessionEventAsync(root.session, (candidate) => candidate.type === 'turn/end')
    return turnEndInfoOf(event, afterMs)
  }

  /**
   * 最近一条父代理 assistant/message 文本（afterMs 之后；无则 null）。
   * 官方 dsh-agent-loop 每步结束追加 assistant/message 事件（{ turn, step, message }，
   * message.content 为 ContentBlock[]）——取事件流中时间 >= afterMs 的最后一条
   * assistant/message 的 text 块拼接（执行者模式回写父代理节点输出用）。
   */
  latestRootAssistantText(sessionId: string, afterMs: number): string | null {
    const root = this.getRootAgent(sessionId)
    if (!root) return null
    // 同步契约保持；eventAt 降级路径已标 // fallback。
    const event = scanLatestSessionEvent(root.session, (candidate) => candidate.type === 'assistant/message')
    return assistantTextOf(event, afterMs)
  }

  /** DSH 0.3.0 首选异步文本读取：优先 session.readEvents；消费方需 await。 */
  async readLatestRootAssistantText(sessionId: string, afterMs: number): Promise<string | null> {
    const root = this.getRootAgent(sessionId)
    if (!root) return null
    const event = await scanLatestSessionEventAsync(root.session, (candidate) => candidate.type === 'assistant/message')
    return assistantTextOf(event, afterMs)
  }

  childRunning(childId: string): boolean {
    const service = this.agentsService()
    if (!service) return false
    try {
      const agent = service.get(childId)
      if (agent === null || typeof agent !== 'object') return false
      return (agent as { status?: unknown }).status === 'running'
    } catch {
      return true // 查询失败保守视为仍在运行
    }
  }
}

/**
 * 按会话取/建服务会话的根 Agent（模式二服务进程装配使用）。
 * 父代理节点声明的 provider/model 优先；会话已有 Agent 时直接复用（持久化上下文保留）。
 * 「取/建」的官方 agents 服务守卫与形状收敛归本模块——进程入口只做装配，不承载实现。
 *
 * @param options.cwd 根 Agent 工作目录（`string | undefined` **必填属性**：强制每个调用方
 *   显式给出已解析的值，杜绝「忘了传就静默取进程全局」）。由调用方按服务文档 workspacePath
 *   经 sessions 的 `resolveNewSessionCwd` 解析后传入；未配置工作区时传 `undefined`，此时
 *   **省略** `meta.cwd`，与同进程的会话创建路径（`CordisSessionProvider.createSession`）同口径，
 *   由官方默认工作区决定。本适配函数不得读进程全局 cwd——服务进程由 manager 以
 *   cwd=dataDir 启动，取进程 cwd 会让交付物写进插件数据目录而不是用户工作区。
 */
export async function createOrGetServiceAgent(
  ctx: Context,
  store: FlowStore,
  serviceId: string,
  sessionId: string,
  options: { cwd: string | undefined },
): Promise<{ agent: unknown; provider?: string; model?: string }> {
  const agents = ctx.get('agents') as {
    get?(id: string): unknown
    create?(options: Record<string, unknown>): Promise<{ agent?: unknown } | unknown>
  } | null
  if (!agents || typeof agents.get !== 'function' || typeof agents.create !== 'function') {
    throw new Error('agents 服务不可用，无法建立服务会话')
  }
  const service = await store.getServiceById(serviceId)
  const parent = service?.nodes?.find((node) => node.kind === 'parent')
  const data = (parent as { data?: Record<string, unknown> } | undefined)?.data
  const provider = typeof data?.provider === 'string' && data.provider ? data.provider : undefined
  const model = typeof data?.model === 'string' && data.model ? data.model : undefined

  let agent = agents.get(sessionId)
  if (!agent) {
    const created = await agents.create({
      sessionId,
      // 工作目录：显式解析值才落 meta.cwd；未配置工作区时**省略**该字段（由官方默认工作区
      // 决定），不回退进程全局 cwd——与 CordisSessionProvider.createSession 同口径。
      ...(options.cwd ? { meta: { cwd: options.cwd } } : {}),
      ...(provider && model ? { agentOptions: { provider, model } } : {}),
    })
    agent = (created as { agent?: unknown })?.agent ?? created
  }
  if (agent === null || agent === undefined) throw new Error('服务会话 Agent 建立失败')
  return { agent, provider, model }
}

/** agents 服务惰性解析（节点子代理执行引擎用；与 CordisAgentHost 同一官方服务）。 */
export function agentsServiceLike(ctx: Context): AgentsServiceLike | null {
  const service: unknown = ctx.get('agents')
  if (service !== null && typeof service === 'object' && typeof (service as { get?: unknown }).get === 'function') {
    return service as AgentsServiceLike
  }
  return null
}

/**
 * subagents 服务惰性解析（子代理创建/相邻投递/中断/provider 探测使用面）。
 *
 * 【DSH 0.3.0 取证】能力守卫只认三项公开能力：startActivation（创建，index.ts:260/275）、
 * sendMessage（相邻投递，:384）、interrupt（中断，:408）。已移除的 startContinuable/
 * queuePrompt 不再作为可用性判据——仅有旧方法的宿主判为不可用（由调用方降级/报错），
 * 避免把失效兜底面当成可用。
 */
export function subagentsServiceLike(ctx: Context): SubagentsServiceLike | null {
  const service: unknown = ctx.get('subagents')
  if (
    service !== null && typeof service === 'object'
    && typeof (service as { startActivation?: unknown }).startActivation === 'function'
    && typeof (service as { sendMessage?: unknown }).sendMessage === 'function'
    && typeof (service as { interrupt?: unknown }).interrupt === 'function'
  ) {
    return service as SubagentsServiceLike
  }
  return null
}

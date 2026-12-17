// src/host/agent/runner.ts
//
// 节点子代理执行引擎（T-022）：ensureNodeChild / 配置签名复用 / 工具白名单解析 /
// startNodeTask / interruptChild / 软截停消费。
//
// 官方 seam 取证（DSH 0.3.0-rc.3，UP/dsh-subagent/src）：
// - startActivation({ provider, label, prompt, parent, agentOptions?, signal, delivery }) →
//   {childId,name,result,dispose}；prompt/parent 为顶层字段，无 request 包装层
//   （types.ts:37-54,152-199）。parent 必须是 agents.get(id) 同一 live Agent，否则 UNAUTHORIZED
//   （index.ts:283-285）。工具白名单不进请求，由 host 在 agent/created 窗口自装 restrict（C4-E）。
// - 投递唯一通道 sendMessage(sender,targetId,content,{signal})（index.ts:384）；queuePrompt 已移除。
// - interrupt(childId,{kind:'user'}) 尽力中断（index.ts:408；types.ts:89-91 无 parentSessionId）。
// - 【0.2.2-rc.1 步进一致性】步进准备（agent/pre-step）先从 agent.model.current() 固化本次
//   selection，随后主循环派发 agent/request 瀑布；两者 provider/model/reasoningEffort 必须
//   完全一致，否则主循环抛「…after step preparation fixed…; use agent.model.select() before
//   step preparation」。故路由与思考强度只能在步进准备前经 AgentOptions（创建期提交）或
//   agent.model.select() 提交——创建后再改会被判成「步进后改路由」并抛错。
// - 每子代理作用域贡献：官方无 registerContinuableSetup，改为 agent/created 事件（0.1.7 前名为 agent/session-start）在创建窗口按 agent.ctx 安装四类贡献（可见性/软截停/模型选择/角色提示词），与 installModelSelection(agentCtx,…) 范式一致。
//
// 白名单规则：
// - combo：combo.tools ∩ 可见工具集（父代理）+ 所选 MCP 前缀工具；
// - 官方 preset：agentPresets.acquireScope 取 standing scope 租约 → 工具名 ∩ 可见（服务缺失回退全部可见）；旧 minimal/ptc 硬编码正则被真实 preset 解析取代；
// - 无强制追加：wf_ask_user/wf_send_message 仅组合勾选时进 allow（旧自动追加删除，PRD §4.4.2 规则 7）；
// - wf_db_query 仅存在 db-in 连线时追加（§4.4.3 规则 5）；
// - CHILD_AGENT_HIDDEN_TOOLS（wf_run_node/wf_run_node_wait/wf_finish + 自主编排两工具）永不进 allow，且 tools.restrict 显式 deny（双保险）。

import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import { dbInEdges } from '../graph/index.js'
import type { FlowStore } from '../storage/flow-store.js'
import type { GraphNode, RoleNode } from '../shared/graph-model.js'
import type { NodeRunner, NodeStartInput, OrchestratorLogger } from '../orchestrator/index.js'
import { consumeReactCappedOf, type ReactGuardBridge } from './guards.js'
import { renderTemplate, TASK_FALLBACK } from '../prompts/index.js'
import { CHILD_AGENT_HIDDEN_TOOLS, RESERVED_TRANSPORT_TOOL, TEAM_TOOL_NAMES, WF_FINISH, WF_RUN_NODE, WF_RUN_NODE_WAIT } from '../shared/protocol.js'
import { composeNodeSelection, providerHandleOf, resolveAgentOptionsForProvider } from './model-selection.js'
import type { ModelSelectionSetup, SelectionChildContext } from './model-selection.js'
import type { ChildPromptSetup, ChildPromptState } from './prompt-setup.js'
import type { ChildToolFilterSetup } from './child-tool-filter.js'
import type { TeamRuntimeLike } from '../team/index.js'
import type { TeamMemberStartResult } from './member-launcher.js'
import { TeamMemberLauncher } from './member-launcher.js'

// ---------------------------------------------------------------------------
// 纯函数（签名/复用键/provider 选择）
// ---------------------------------------------------------------------------

/** 子代理复用键：sessionId + flowId + nodeId（跨会话同 id 工作流各自独立）。 */
export function childKey(sessionId: string, flowId: string, nodeId: string): string {
  return `${sessionId}:${flowId}:${nodeId}`
}

/**
 * 影响子代理组成的配置签名（变化即重建；工具为解析后的清单）。
 * 字段依据架构文档 §4.2 L218：rolePrompt/provider/model/工具清单/reasoning
 * （另含 presetId——其决定工具清单，签名内显式保留以抵御同名清单歧义；
 * injectSystemPrompt 决定官方系统提示词开关；injectToolSections 决定工具散文段开关；
 * rolePrompt 为角色 Prompt 的实际注入文本——当 .md 文件路径设置时为其当前内容，文件改动即重建）。
 */
export function nodeChildSignature(node: GraphNode, resolvedTools: string[], rolePrompt: string, injectSystemPrompt = true, injectToolSections = true, collabPrompt = ''): string {
  const data = node.kind === 'parent' || node.kind === 'agent' ? node.data : undefined
  return JSON.stringify({
    rolePrompt: String(rolePrompt ?? ''),
    provider: String(data?.provider ?? ''),
    model: String(data?.model ?? ''),
    reasoning: String(data?.reasoning ?? ''),
    presetId: String(data?.presetId ?? ''),
    tools: [...resolvedTools].sort(),
    injectSystemPrompt: injectSystemPrompt !== false,
    injectToolSections: injectToolSections !== false,
    // 协作 Prompt 属于组级配置；变化时同样重建子代理，避免旧协作信息残留
    collabPrompt,
  })
}

/**
 * provider 首选序（spawn > fork > codex > claude-code > dsh-sdk > acp > 首个可用）。
 *
 * 为什么要 spawn 优先（用户裁决 + 官方取证）：
 *   - 官方 `dsh-subagent-fork-in-process`：`inheritsParentContext = true`，其
 *     `prepareContinuable()` 返回 `completedTurnPrefix(parent)` —— 把父代理（编排根
 *     Agent）从会话开头到最近一次 `turn/end` 的整段已完成对话作为种子灌进子代理，
 *     导致节点子代理拿到父代理的编排指令、提示词与完整上下文（越权）。
 *   - 官方 `dsh-subagent-spawn-in-process`：`inheritsParentContext = false`，
 *     `prepareContinuable()` 返回 `{}` —— 子代理是全新会话、own system prompt、
 *     zero parent context。这正是「每个节点独立角色 / 独立上下文」工作流所需语义。
 *   - 若 spawn 未注册（极少数部署只挂 fork）则回退 fork，保证运行仍可用。
 */
const PROVIDER_PREFERENCE = ['spawn', 'fork', 'codex', 'claude-code', 'dsh-sdk', 'acp'] as const

/** 从可用 provider 清单中挑选（首选序优先，否则清单第一个；无可选返回 null）。 */
export function pickProviderName(available: string[]): string | null {
  return PROVIDER_PREFERENCE.find((name) => available.includes(name)) ?? available[0] ?? null
}

/**
 * 探测可用延续子代理 provider：0.1.2 SubagentRuntime 移除 rc.2 的 list()，改为按名
 * getProvider(name)（未注册返回 undefined）探测候选顺序；旧宿主回退 list() 清单。
 */
export function detectSubagentProvider(service: SubagentsServiceLike): string | null {
  if (typeof service.getProvider === 'function') {
    return PROVIDER_PREFERENCE.find((name) => service.getProvider!(name) !== undefined) ?? null
  }
  return pickProviderName(service.list?.() ?? [])
}

/** 任务块为空的兜底首条消息（正常路径由 buildNodeBlocks 组装；正文见 prompts/texts/task-fallback.ts）。 */
function fallbackPrompt(node: RoleNode): string {
  return renderTemplate(TASK_FALLBACK, { nodeLabel: node.data.label ?? node.id })
}

/**
 * 解析节点的角色 Prompt 实际注入文本：
 *   - 设置了 promptFilePath（宿主绝对路径）→ 运行时读取该文件（读取失败回退 node.data.systemPrompt）；
 *   - 未设置 → 直接使用 node.data.systemPrompt（内联文本或 .md 内容快照）。
 * 返回的角色文本会纳入子代理签名：文件改动 → 内容变 → 签名变 → 重建子代理 → 自动重载。
 */
export async function resolveRolePrompt(node: RoleNode): Promise<string> {
  const inline = String(node.data?.systemPrompt ?? '')
  const filePath = String(node.data?.promptFilePath ?? '').trim()
  if (!filePath) return inline
  try {
    const content = await readFile(filePath, 'utf8')
    // 文件存在且可读：以文件内容为准（文件修改后新轮自动生效）
    return content
  } catch {
    // 文件不可读（不存在/权限/沙箱拒绝）：回退内联文本，不阻断节点启动
    return inline
  }
}

// ---------------------------------------------------------------------------
// 服务结构适配（官方服务经 ctx.get 解析，运行时守卫收窄；零官方类型依赖）
// ---------------------------------------------------------------------------

/**
 * agents 服务最小结构（注册表）。
 * 【DSH 0.3.0 取证】`roots()` 已从 AgentRegistry 彻底移除（UP/dsh-agent/src/index.ts:656
 * 只有 list()）；存活根枚举改 `list()`。保留 `list?()` 为可选以兼容 fake / 旧宿主降级。
 */
export interface AgentsServiceLike {
  get(id: string): unknown
  list?(): unknown[]
}

/**
 * DSH 0.3.0 子代理激活请求（顶层化）。
 * 【官方依据】`SubagentActivationSpec extends Omit<SubagentStartRequest,'label'|'signal'>`
 * （UP/dsh-subagent/src/types.ts:37-54）；`SubagentStartRequest` 的 `prompt`/`parent`/
 * `agentOptions`/`cwd`/`agentPreset` 均为顶层字段（:152-199），**无 request 包装层**。
 * `parent` 必须是 `agents.get(id)` 返回的同一 live Agent 对象——startActivation 内部强校验
 * `ctx.get('agents').get(spec.parent.id) !== spec.parent` 即抛 `UNAUTHORIZED`（index.ts:283-285）。
 * 工具白名单不进请求（官方不接受 toolFilter），由 host 在 agent/created 窗口自装 restrict（C4-E）。
 */
export interface SubagentActivationSpecLike {
  provider: string
  label: string
  prompt: Array<{ type: 'text'; text: string }>
  /** 精确 live 父 Agent（agents.get(sessionId) 同一对象引用）。 */
  parent: unknown
  /** 思考强度在创建时提交，避免步进准备后再改写选择（0.2.2-rc.1 步进一致性约束）。 */
  agentOptions?: { provider?: string; model?: string; reasoningEffort?: string }
  signal: AbortSignal
  /**
   * parent = 完成后向父代理发结算通知（父代理经 subagent/end 观察，编排回写依赖它）；
   * caller = 只把结果交给调用方。插件选 parent 保持既有行为。
   */
  delivery: 'parent' | 'caller'
}

/**
 * 旧宿主兜底面（≤0.2.0 `startContinuable`）——**DSH 0.3.0 已移除该公开方法**
 * （UP/dsh-subagent/src/index.ts 全文无 startContinuable）。保留此类型仅为兼容既有测试
 * fake 与声明历史；生产路径不再调用，能力守卫也不认它。
 * @deprecated 仅测试/历史用途，生产路径禁用（无 // fallback 语义——已彻底移除）。
 */
export interface SubagentContinuableSpecLike {
  provider: string
  label: string
  request: {
    prompt: Array<{ type: 'text'; text: string }>
    parent: unknown
    persona?: string
    toolFilter?: { allow: string[] }
    agentOptions?: { provider?: string; model?: string; reasoningEffort?: string }
  }
  signal: AbortSignal
}

/** 子代理服务最小结构（SubagentRuntime 使用面；零官方类型依赖，运行时守卫）。 */
export interface SubagentsServiceLike {
  /** 延续子代理 provider 名列表（旧面；新宿主改用 getProvider 按名探测）。 */
  list?(): string[]
  /** 0.2.1+ 统一激活入口：创建可延续子代理并提交首条 prompt（新宿主首选）。 */
  startActivation?(spec: SubagentActivationSpecLike): Promise<{ childId: string; messageId?: unknown }>
  /** ≤0.2.0 可延续子代理创建（旧宿主兜底；0.2.1 的公开面已无此方法）。 */
  startContinuable?(spec: SubagentContinuableSpecLike): Promise<{ childId: string; messageId?: unknown }>
  /** 相邻 Agent 投递（live 父 Agent → direct child 派发下一回合）；官方公开唯一投递通道（index.ts:384）。 */
  sendMessage?(sender: unknown, targetId: string, content: Array<{ type: 'text'; text: string }>, options: { signal?: AbortSignal }): Promise<unknown>
  /**
   * 尽力中断当前回合（同步签名 interrupt(target, authority)；保留会话，index.ts:408）。
   * 【DSH 0.3.0】authority 仅 `{kind:'user'}` 或 `{kind:'ancestor',agent}`（types.ts:89-91），
   * 无 `parentSessionId` 字段。保留 sessionId 形参仅兼容 NodeRunner 调用方签名，不再使用。
   */
  interrupt?(childId: string, authority: { kind: 'user' } | { kind: 'ancestor'; agent: unknown }): unknown
  /** provider 按名探测（探测 provider 是否注册；未注册返回 undefined）。 */
  getProvider?(name: string): unknown
  /** 旧宿主兜底（≤0.2.0）：DSH 0.3.0 已移除，生产路径不再调用；仅测试历史 fake 可选保留。 */
  startContinuable?(spec: SubagentContinuableSpecLike): Promise<{ childId: string; messageId?: unknown }>
  /** 旧宿主兜底（queuePrompt）：DSH 0.3.0 已移除，生产路径不再调用；仅测试历史 fake 可选保留。 */
  queuePrompt?(parent: unknown, childId: string, content: Array<{ type: 'text'; text: string }>, source?: unknown, signal?: AbortSignal): Promise<unknown>
}

/**
 * 工具服务最小结构。
 * 【DSH 0.3.0 取证】`schemas()/definitions()/resolve()/executable()` 全部移除
 * （UP/dsh-tools/src/index.ts:262）；读已注册工具改 `getAll(scope?)`（:387），
 * 返回 ToolDefinition[]，取 `.name`。`restrict` 保留（:273）作双保险。
 */
interface ToolsServiceLike {
  getAll(scope?: unknown): unknown
  restrict?(filter: { allow?: string[]; deny?: string[] }): () => void
}

/** agentPresets 服务最小结构（官方 preset standing scope 解析）。 */
export interface AgentPresetsServiceLike {
  list(): Promise<unknown[]>
  /**
   * 取得某 preset 当前 revision 的 standing scope 租约（`{ key: ScopeKey }`）。
   *
   * 【0.1.7-rc.1 取证】官方 0.1.5-rc.3 的 `standingKeyFor(id)` 已被移除
   * （dsh-agent-preset-registry/lib/types/index.d.ts L123-125 只保留 `acquireScope`；
   * 全官方包 grep `standingKeyFor` 零命中）。返回值为**引用租约**
   * （`{ key: ScopeKey } & AsyncDisposable`），读完后必须经 `Symbol.asyncDispose`
   * 释放——实现是 `users--` 并触发 generation 回收（同包 lib/index.js L787-799），
   * 不释放会让 preset standing scope 常驻不回收。官方同源范式见
   * dsh-api-session-controller 的 `scopeFor(agentPreset)`。
   */
  acquireScope(id?: string): Promise<{ key: unknown } & object>
}

/**
 * `Symbol.asyncDispose` 的运行时取值。
 * 为什么经类型断言取值：host program 的 lib 为 es2022（不含 esnext.disposable），
 * 直接书写 `Symbol.asyncDispose` 无法通过类型检查；该协议本身由 Node 运行时提供。
 */
const ASYNC_DISPOSE_SYMBOL: symbol | undefined = (Symbol as unknown as { asyncDispose?: symbol }).asyncDispose

/**
 * 释放 preset standing scope 租约（best-effort，幂等）。
 * 协议缺失或释放抛错都只跳过释放：清单读取属辅助路径，不得因回收失败而失败。
 */
export async function releasePresetLease(lease: unknown): Promise<void> {
  if (ASYNC_DISPOSE_SYMBOL === undefined) return
  if (lease === null || typeof lease !== 'object') return
  const disposer = (lease as Record<symbol, unknown>)[ASYNC_DISPOSE_SYMBOL]
  if (typeof disposer !== 'function') return
  try {
    await (disposer as () => unknown).call(lease)
  } catch {
    // 租约释放失败：引用计数至多多留一次，不影响本次清单读取的正确性
  }
}

/**
 * 解析官方 agentPresets 服务（能力守卫的**单一来源**：GUI 目录端点与节点工具白名单
 * 解析共用；缺失或不支持 standing scope 取用时返回 null，由调用方决定降级语义）。
 */
export function agentPresetsServiceOf(ctx: { get(name: string): unknown }): AgentPresetsServiceLike | null {
  const service: unknown = ctx.get('agentPresets')
  if (
    service !== null && typeof service === 'object'
    && typeof (service as { list?: unknown }).list === 'function'
    // standing scope 取用能力：0.1.7 起唯一通道是 acquireScope（见接口取证）
    && typeof (service as { acquireScope?: unknown }).acquireScope === 'function'
  ) {
    return service as AgentPresetsServiceLike
  }
  return null
}

/** 工具视图缝（白名单解析依赖；CordisToolsView 为真实实现，单测 fake）。 */
export interface ToolsView {
  /** 全部可见工具名（全局层 ∪ 存活 agent scope ∪ preset standing scope）。 */
  visibleToolNames(sessionId?: string): Promise<string[]>
  /** 官方 preset 的 standing scope 工具名；服务缺失返回 null（调用方回退）。 */
  presetToolNames(presetId: string): Promise<string[] | null>
  /**
   * 当前会话父代理（root agent）scope 视图工具名（全局层 ∪ 父代理链注册工具）。
   * 子代理创建时官方 tools.restrict 校验的 restrictableNames 恰为此边界
   * （官方 view() = 全局层 + 祖先 scope 层注册名；不含注入的 run_code、不含
   * own scope），因此 allow 名单只能取该集合子集——未注册/幽灵工具
   * （如 str_replace_editor 仅存在于无关 preset standing scope）由此剔除。
   * 无 agent/服务缺失回退全局层。
   */
  agentToolNames(sessionId?: string): Promise<string[]>
  /**
   * 某会话父代理 scope 的**同步**工具名视图（官方 Team 工具面判据专用）。
   *
   * 与 agentToolNames 同源（同一 scope key 语义），只做同步可达的部分：全局层 ∪ 该 agent
   * 自身 scope。为什么需要同步版本：成员启动路径判据（teamAvailable）是同步契约；而官方
   * Team 工具注册在**成员自身 scope**，不经过 preset standing scope，故判据不需要异步取用。
   */
  agentToolNamesSync(sessionId?: string): string[]
}

/**
 * 真实工具视图适配：并集 = 全局层 ∪ 每个存活 agent 的 scope 视图 ∪ 每个 agent
 * preset 的 standing scope 视图（旧项目 allToolsSchemas 同构移植）。
 * 历史坑注释（旧项目复盘）：scope key 必须是 agent 对象本身，不是 agent.ctx
 * （Cordis Context）——getAll(scope) 按 scope key 查找，传错必然只能看到全局层。
 */
export class CordisToolsView implements ToolsView {
  constructor(private readonly ctx: Context) {}

  private toolsService(): ToolsServiceLike | null {
    const service: unknown = this.ctx.get('tools')
    if (service !== null && typeof service === 'object' && typeof (service as { getAll?: unknown }).getAll === 'function') {
      return service as ToolsServiceLike
    }
    return null
  }

  private agentsService(): AgentsServiceLike | null {
    const service: unknown = this.ctx.get('agents')
    if (service !== null && typeof service === 'object' && typeof (service as { get?: unknown }).get === 'function') {
      return service as AgentsServiceLike
    }
    return null
  }

  private agentPresetsService(): AgentPresetsServiceLike | null {
    return agentPresetsServiceOf(this.ctx)
  }

  async visibleToolNames(sessionId?: string): Promise<string[]> {
    const tools = this.toolsService()
    const out = new Set<string>()
    if (tools) {
      const collect = (scope?: unknown): void => {
        const raw = scope === undefined ? tools.getAll() : tools.getAll(scope)
        const list: unknown[] = Array.isArray(raw) ? raw : []
        for (const schema of list) {
          const name = String((schema as { name?: unknown; title?: unknown })?.name ?? (schema as { title?: unknown })?.title ?? '')
          if (name) out.add(name)
        }
      }
      collect(undefined) // 全局层视图
      // 存活 agent 的 scope 视图（agent 对象即 scope key）
      const agents = this.agentsService()
      if (agents) {
        const candidates = new Set<unknown>()
        try {
          // DSH 0.3.0：roots() 已移除，改 list() 枚举存活根（UP/dsh-agent/src/index.ts:656）。
          for (const root of agents.list?.() ?? []) {
            if (root && String((root as { id?: unknown })?.id ?? '')) candidates.add(root)
          }
        } catch {
          // list 不可用
        }
        if (sessionId) {
          try {
            const agent = agents.get(sessionId)
            if (agent) candidates.add(agent)
          } catch {
            // 会话 agent 不可用
          }
        }
        for (const agent of candidates) collect(agent)
      }
      // agent preset 的 standing scope key（无存活会话时也能列全各 preset 工具）。
      // 0.1.7-rc.1：经 acquireScope 取租约，用完必须释放（见接口取证）。
      const presets = this.agentPresetsService()
      if (presets) {
        try {
          const items = await presets.list()
          for (const item of items ?? []) {
            const pid = String((item as { id?: unknown })?.id ?? '').trim()
            if (!pid) continue
            try {
              const lease = await presets.acquireScope(pid)
              try {
                if (lease?.key !== undefined) collect(lease.key)
              } finally {
                await releasePresetLease(lease)
              }
            } catch {
              // 单个 preset 失败跳过
            }
          }
        } catch {
          // agentPresets 不可用
        }
      }
    }
    return [...out]
  }

  async presetToolNames(presetId: string): Promise<string[] | null> {
    const tools = this.toolsService()
    const presets = this.agentPresetsService()
    if (!tools || !presets) return null
    let lease: unknown
    try {
      lease = await presets.acquireScope(presetId)
      const key = (lease as { key?: unknown } | null | undefined)?.key
      if (key === undefined) return null
      const list = (tools.getAll(key) ?? []) as unknown[]
      return (Array.isArray(list) ? list : [])
        .map((schema) => String((schema as { name?: unknown; title?: unknown })?.name ?? (schema as { title?: unknown })?.title ?? ''))
        .filter(Boolean)
    } catch {
      return null
    } finally {
      // 无论成功失败都释放租约（best-effort；见 AcquireScope 取证）
      await releasePresetLease(lease)
    }
  }

  async agentToolNames(sessionId?: string): Promise<string[]> {
    return this.agentToolNamesSync(sessionId)
  }

  agentToolNamesSync(sessionId?: string): string[] {
    const tools = this.toolsService()
    if (!tools) return []
    // 优先取当前会话父代理（root agent）scope 视图：全局层 ∪ 父代理链注册工具。
    // scope key 必须是 agent 对象本身（官方 ScopeKey 语义，历史坑见类注释）。
    const agents = this.agentsService()
    let scope: unknown
    if (agents && sessionId) {
      try {
        const agent = agents.get(sessionId)
        if (agent) scope = agent
      } catch {
        // 会话 agent 不可用 → 回退全局层
      }
    }
    const list = (scope === undefined ? tools.getAll() : tools.getAll(scope)) ?? []
    return (Array.isArray(list) ? list : [])
      .map((schema) => String((schema as { name?: unknown; title?: unknown })?.name ?? (schema as { title?: unknown })?.title ?? ''))
      .filter(Boolean)
  }
}

// ---------------------------------------------------------------------------
// 白名单解析（resolveAgentTools）
// ---------------------------------------------------------------------------

/** 白名单解析入参。 */
export interface ResolveToolsInput {
  store: FlowStore
  toolsView: ToolsView
  sessionId: string
  flowId: string
  /** 已解析为主节点的角色节点（虚拟节点在 T-021 已解析）。 */
  node: RoleNode
  /**
   * 运行模式（缺省按模式一处理，向后兼容）。模式二的服务文档存储在
   * services/ 目录、须经 getServiceAsFlow 读取——db-in 连线检测必须按
   * 模式分派，否则模式二下 getWorkflow 恒返回 null 导致 wf_db_query 永不注入。
   */
  mode?: 'mode1' | 'mode2'
  /**
   * 被全局关闭的工具名集合（tool-switches 模块的当前快照）。
   * 关闭工具 = 父代理上下文不可见 → 子代理不得携带（双保险第二层，
   * 第一层为 system-prompt/assemble 全局瀑布剔除）。
   */
  disabledTools?: ReadonlySet<string>
}

/**
 * 子代理永久隐藏工具：统一取自共享协议常量 CHILD_AGENT_HIDDEN_TOOLS
 * （wf_run_node / wf_run_node_wait / wf_finish + 自主编排两工具 wf_org_catalog /
 * wf_graph_patch），与 childVisibilityContribution 的 tools.restrict deny 同源。
 *
 * 历史 BUG（2026.09 修复）：本文件曾内联三工具数组，新增自主编排工具时漏改，
 * 导致「架构文档 §4.5 声明子代理永久隐藏」与实现不一致——组合勾选后子代理会拿到
 * 一个必然抛 WF_NOT_ROOT 的工具（或被全局开关静默剔除），用户看到的是「我勾了但
 * 对方没收到」。改为引用协议常量，杜绝再次漏改。
 */
const CHILD_BLOCKED_TOOLS: readonly string[] = CHILD_AGENT_HIDDEN_TOOLS

/**
 * 官方 Team 工具名（永不进入 allow 名单）。
 *
 * 运行事实：官方包把这 9 个工具注册在成员**自身作用域层**，而 `tools.restrict` 的 allow/deny
 * 只针对「可限制的全局工具名」校验并只过滤继承面——名字一旦进入名单，创建子代理时官方校验
 * 会以「unknown global tool」抛错；反过来它们也无需进入名单：自身层注册不受 restrict 影响，
 * 成员天然可见。因此本清单只用于**剔除**，不用于放行。
 */
const TEAM_BLOCKED_ALLOW_TOOLS: readonly string[] = TEAM_TOOL_NAMES

/**
 * 运行时解析节点工具白名单（架构文档 §4.2 L219）：
 *   - presetId 空 → []（无工具）；
 *   - combo- 前缀 → 组合勾选 ∩ 可见工具集 + 所选 MCP 服务器前缀工具（缺失组合报错）；
 *   - 官方 preset → standing scope 工具名 ∩ 可见（服务缺失回退全部可见）；
 *   - db-in 连线存在 → 追加 wf_db_query（§4.4.3 规则 5）；
 *   - CHILD_AGENT_HIDDEN_TOOLS 无条件剔除（即便被组合勾选也不进入子代理）。
 * 注意：无强制追加——wf_ask_user/wf_send_message 仅在组合勾选时进入（PRD §4.4.2 规则 7）。
 */
export async function resolveAgentTools(input: ResolveToolsInput): Promise<string[]> {
  const presetId = String(input.node.data?.presetId ?? '').trim()
  const visible = await input.toolsView.visibleToolNames(input.sessionId)
  let allow: string[]
  if (!presetId) {
    allow = []
  } else if (presetId.startsWith('combo-')) {
    const combos = await input.store.listToolCombos().catch(() => [])
    const combo = combos.find((item) => item.id === presetId)
    if (!combo) throw new Error(`工具组合不存在：${presetId}（请重新选择模式）`)
    allow = (combo.tools ?? []).filter((name) => visible.includes(name))
    // 所选 MCP 服务器提供的工具全部加入（mcp__<server>__* 前缀）
    for (const serverName of combo.mcpServers ?? []) {
      const prefix = `mcp__${serverName}__`
      for (const name of visible) {
        if (name.startsWith(prefix)) allow.push(name)
      }
    }
    allow = [...new Set(allow)]
  } else {
    const presetNames = await input.toolsView.presetToolNames(presetId)
    allow = presetNames ?? visible
  }
  // CHILD_AGENT_HIDDEN_TOOLS（wf_run_node/wf_run_node_wait/wf_finish + 自主编排两工具）
  // 永不可见（§4.4.2 规则 7 双保险第一层）；
  // 官方保留传输名 run_code 也必须剔除：它由官方自动注入子代理 scope（无需勾选），
  // 且进 allow 名单会让官方 tools.restrict 抛错（core/tools L1085 保留名校验）
  allow = allow.filter((name) => !CHILD_BLOCKED_TOOLS.includes(name) && name !== RESERVED_TRANSPORT_TOOL && !TEAM_BLOCKED_ALLOW_TOOLS.includes(name))
  // 未注册/幽灵工具兜底（core/tools L1088-1091 unknown 校验）：allow 只能取
  // 父代理 scope 视图（全局层 ∪ 父链注册）子集——str_replace_editor 这类仅存在于
  // 无关 preset standing scope 的工具即使被组合勾选也绝不进入 allow，否则子代理
  // 创建时官方 tools.restrict 抛 "names unknown global tool"。取不到视图时跳过（白名单仍兜底）。
  const agentNames = await input.toolsView.agentToolNames(input.sessionId)
  if (agentNames.length > 0) {
    allow = allow.filter((name) => agentNames.includes(name))
  }
  // db-in 连线 → wf_db_query 可选注入（§4.4.3 规则 5：有连线才进入工具集）
  if (await hasDbInLine(input)) {
    if (!allow.includes('wf_db_query')) allow.push('wf_db_query')
  }
  // 全局关闭的工具一律剔除（父代理不可见 → 子代理不得携带；配合 UI 置灰禁勾选）
  if (input.disabledTools && input.disabledTools.size > 0) {
    allow = allow.filter((name) => !input.disabledTools!.has(name))
  }
  return allow
}

/** 该节点是否存在 db-in 连线（运行中读最新流程，双向同步①；读失败按无连线处理）。 */
async function hasDbInLine(input: ResolveToolsInput): Promise<boolean> {
  try {
    // 模式二的服务文档在 services/ 目录，getWorkflow 读 workflows/ 恒为 null——
    // 必须按 mode 分派（与 runtime.currentResolvedFlow 的 Bug 20 修复同源），
    // 否则模式二下数据库连线检测失效、wf_db_query 永不注入（需求 §4.4.3 规则 5）。
    const flow = input.mode === 'mode2'
      ? await input.store.getServiceAsFlow(input.flowId)
      : await input.store.getWorkflow(input.sessionId, input.flowId)
    if (!flow) return false
    return dbInEdges(flow, input.node.id).length > 0
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// NodeAgentRunner（NodeRunner 真实实现）
// ---------------------------------------------------------------------------

/** runner 依赖（官方服务以惰性函数注入，缺省时报明确错误）。 */
export interface NodeAgentRunnerDeps {
  store: FlowStore
  /** agents 服务惰性解析（调用时求值）。 */
  agents: () => AgentsServiceLike | null
  /** subagents 服务惰性解析（调用时求值）。 */
  subagents: () => SubagentsServiceLike | null
  /**
   * Team 运行时面惰性解析（Team 成员路径用；rc.3 下沉到 ctx.subagents 原语）。
   * 返回 null 表示 Team 能力不可用：成员节点降级为普通可延续子代理（协作走 wf_send_message）。
   */
  teams: () => TeamRuntimeLike | null
  /**
   * 官方 Team 会话级成员名额上限（部署层 agent-team.maxMembers 的镜像）。
   * 官方语义是「本团队累计创建过的 teammate 数（含失败的）」；新建成员前用它预检，
   * 把运行期的官方类型化失败提前成可行动错误。
   */
  teamMemberLimit: number
  /** 工具视图（白名单解析）。 */
  toolsView: ToolsView
  /** 子代理工具白名单装配（Team 成员的创建窗口内安装；节点路径由官方创建请求携带）。 */
  toolFilter: ChildToolFilterSetup
  /** 软截停护栏桥（guards.ts）。 */
  react: ReactGuardBridge
  /** 模型选择装配（model-selection.ts）。 */
  modelSelection: ModelSelectionSetup
  /** 子代理系统提示词注入装配（prompt-setup.ts）。 */
  promptSetup: ChildPromptSetup
  /**
   * 全局关闭工具集快照（tool-switches 模块；缺省空集 = 不做过滤）。
   * host 注入的实现在取值前先做跨进程刷新（ensureFresh），因此允许返回 Promise；
   * 旧实现（同步返回）仍兼容——调用点统一 await。
   */
  toolSwitches?: () => ReadonlySet<string> | Promise<ReadonlySet<string>>
  logger?: OrchestratorLogger
}

/**
 * 节点子代理执行引擎：每个角色节点 = 一个可延续子代理
 * （ctx.subagents.startContinuable，带持久 Session）。
 *   - 复用键 sessionId:flowId:nodeId；配置签名变化时重建（旧子代理保留历史）；
 *   - 首条创建即把完整任务块作为 prompt 注入（杜绝创建即空转）；
 *   - 复用经相邻 Agent 通道派发本轮任务，立即返回（不阻塞父代理）。
 */
export class NodeAgentRunner implements NodeRunner {
  /** 子代理表：复用键 → { childId, signature }。 */
  private readonly nodeChildren = new Map<string, { childId: string; signature: string }>()
  /** 本类持有护栏登记的全部 childId（普通节点路径 + Team 成员路径）；dispose 据此释放。 */
  private readonly childIds = new Set<string>()
  /** 软截停消费适配（NodeRunner 契约）。 */
  readonly consumeReactCapped: NonNullable<NodeRunner['consumeReactCapped']>
  /** Team 成员启动器（官方 Team 路径；与普通节点路径共用同一套装配对象）。 */
  private readonly members: TeamMemberLauncher

  constructor(private readonly deps: NodeAgentRunnerDeps) {
    this.consumeReactCapped = consumeReactCappedOf(deps.react)
    this.members = new TeamMemberLauncher({
      store: deps.store,
      agents: deps.agents,
      subagents: deps.subagents,
      teams: deps.teams,
      toolsView: deps.toolsView,
      ...(deps.toolSwitches ? { toolSwitches: deps.toolSwitches } : {}),
      react: deps.react,
      modelSelection: deps.modelSelection,
      toolFilter: deps.toolFilter,
      promptSetup: deps.promptSetup,
      memberLimit: deps.teamMemberLimit,
      ...(deps.logger ? { logger: deps.logger } : {}),
      // 纯函数注入：与普通节点路径同源，杜绝成员与节点两套白名单/提示词口径
      resolveTools: (input) => resolveAgentTools({
        store: deps.store,
        toolsView: deps.toolsView,
        sessionId: input.sessionId,
        flowId: input.flowId,
        node: input.node,
        ...(input.disabledTools ? { disabledTools: input.disabledTools } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
      }),
      resolveRolePrompt,
      detectProvider: detectSubagentProvider,
      signatureOf: (node, resolvedTools, rolePrompt, injectSystemPrompt, injectToolSections, collabPrompt) =>
        nodeChildSignature(node, resolvedTools, rolePrompt, injectSystemPrompt, injectToolSections, collabPrompt),
    })
  }

  // ---- NodeRunner 官方 Team 契约 ---------------------------------------------

  /** 官方 Team 路径是否可用（成员启动路径选择与协作块文案的判据）。 */
  teamAvailable(sessionId: string): boolean {
    return this.members.available(sessionId)
  }

  /** 官方 Team 成员的当前状态（成员运行态权威读源；非成员或官方不可用返回 null）。 */
  teamMemberStatusOf(sessionId: string, nodeId: string): 'running' | 'inactive' | 'provisioning' | 'failed' | null {
    return this.members.memberStatusOf(sessionId, nodeId)
  }

  // ---- NodeRunner 契约 -------------------------------------------------------

  /**
   * 异步启动一个节点任务（消息驱动，立即返回）：
   *   - 首次创建：任务块已在首条 prompt 注入，子代理立即开始执行；
   *   - 复用：经相邻 Agent 通道派发本轮任务；
   *   - 配置签名变化：重建子代理并尽力中断旧子代理（见 ensureNodeChild）；
   *   - 完成事件由编排器监听 subagent/end 更新快照，本方法不等待执行结果。
   */
  async startNodeTask(input: NodeStartInput): Promise<{ childId: string; created: boolean; replacedChildId?: string }> {
    // Team 成员节点：官方 Team 可用时启动为官方 teammate（成员身份/消息/任务板/状态全交官方）；
    // 官方不可用时静默降级到下面的普通可延续子代理路径（协作通信走 wf_send_message）。
    if (input.teamMember === true && this.members.available(input.sessionId)) {
      const member: TeamMemberStartResult | null = await this.members.start(input)
      if (member) {
        // childId 登记与普通路径同源：dispose 据此回收护栏登记，每子代理状态必须有上界
        this.childIds.add(member.childId)
        return { childId: member.childId, created: member.created }
      }
    }
    const { childId, created, replacedChildId } = await this.ensureNodeChild(input)
    // 每轮派发前刷新护栏上限、模型选择与提示词状态（节点级参数可按次覆盖；官方 selection 可变态）。
    // 【时序】setLimit 必须位于任何 await 之前：子代理本轮第一步推理的 pre-step 事件
    // 一旦触发就读 limits 表——若先派发再登记，新回合（可能换了 limit）的第一步
    // 会读到旧上限/未登记值，软截停延迟生效（guards.ts 对 unknown childId 直接放行）。
    // 模型选择同理必须早于复用派发：复用消息会立即开启子代理下一回合，而官方在步进准备
    // 阶段固化 selection——晚写入只能等到再下一步，或在旧核上被判成「步进后改路由」。
    this.deps.react.setLimit(childId, input.iterationLimit)
    const subagents = this.requireSubagents()
    const parent = this.requireParent(input.sessionId)
    this.attachModelSelection(childId, input)
    await this.attachPromptState(childId, input)
    if (!created) {
      // 复用子代理：相邻投递派发本轮任务（0.1.5-rc.1：sendMessage 优先，queuePrompt 兜底）
      await this.deliverReuse(subagents, parent, childId, input.blocks, input.signal)
    }
    return replacedChildId === undefined ? { childId, created } : { childId, created, replacedChildId }
  }

  /** 尽力中断子代理当前回合（保留会话；官方 interrupt 语义）。 */
  async interruptChild(childId: string, sessionId: string): Promise<void> {
    const subagents = this.requireSubagents()
    try {
      // 官方 interrupt 同步签名 interrupt(target, authority)；await 兼容 Promise 形态。
      // rc.3 authority 仅 {kind:'user'}（无 parentSessionId）；sessionId 保留仅为调用方签名兼容。
      void sessionId
      const outcome = subagents.interrupt?.(childId, { kind: 'user' })
      if (outcome !== undefined && typeof (outcome as Promise<unknown>).then === 'function') {
        await (outcome as Promise<unknown>)
      }
    } catch {
      // 已停止/不存在视为成功（旧项目语义）
    }
  }

  /** 清理子代理表与护栏登记（宿主 dispose 调用；不中断**存活**子代理——由运行时统一中止）。
   *  （例外：配置签名变化重建时被替换的旧子代理立即尽力中断，见 ensureNodeChild。）
   *  每子代理作用域装配（角色提示词/工具可见性/模型选择/软截停）由 host 层
   *  `agent/created` 处理器在创建窗口内安装，其撤销函数归 host 的
   *  `childScopeDisposers` 管理（见 visual-workflow-host.ts），runner 不再持有。 */
  dispose(): void {
    for (const childId of this.childIds) {
      this.deps.react.drop(childId)
    }
    this.childIds.clear()
    this.nodeChildren.clear()
  }

  /**
   * 复用子代理的下一回合派发：官方公开唯一通道 sendMessage(sender,targetId,content,{signal})
   * （UP/dsh-subagent/src/index.ts:384，sender 即 live 父代理，来源由服务派生）。
   *
   * 【DSH 0.3.0 取证】queuePrompt 已从公开 SubagentRuntime 移除，followup 亦不存在
   * （index.ts 方法表无这两者）；兜底分支删除。sendMessage 缺席即明确报错，不静默降级。
   */
  private async deliverReuse(
    subagents: SubagentsServiceLike,
    parent: unknown,
    childId: string,
    content: Array<{ type: 'text'; text: string }>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (typeof subagents.sendMessage === 'function') {
      await subagents.sendMessage(parent, childId, content, { ...(signal ? { signal } : {}) })
      return
    }
    throw new Error('subagents 服务不支持复用派发（缺少 sendMessage）')
  }

  // ---- 子代理创建/复用 ---------------------------------------------------------

  /**
   * 确保节点子代理存在且配置匹配；返回 { childId, created, replacedChildId }。
   * 【关键时序】startContinuable 把 request.prompt 作为第一条 user 消息立即提交，
   * 子代理创建即开始第一轮推理——首次创建必须把完整任务块 blocks 作为 prompt 注入。
   *
   * 签名变化 = 重建：新 child 创建成功后**尽力中断旧 child**并把旧 childId 经
   * replacedChildId 上报编排器（见 NodeRunner.startNodeTask 契约）。
   * 为什么必须中断（2026.10 修复）：旧 child 若继续运行，其 subagent/end 会经编排
   * childIndex 回写**同一个节点**——旧配置的产出/结论覆写新子代理正在推进的状态，
   * 表现为「节点状态错位、输出张冠李戴」。中断是尽力而为（官方 interrupt 语义），
   * 因此编排器侧另有「旧 child 退役」兜底：即便中断未生效，其迟到事件也不再回写。
   * 时序：中断放在新 child 登记之后（登记先于中断，保证编排器先拿到 replaced 通知）。
   */
  async ensureNodeChild(input: NodeStartInput): Promise<{ childId: string; created: boolean; replacedChildId?: string }> {
    const subagents = this.requireSubagents()
    const parent = this.requireParent(input.sessionId)
    const node = input.node as RoleNode
    const key = childKey(input.sessionId, input.flowId, node.id)

    // 运行时解析工具清单（组合修改即时生效）；白名单 = 勾选 ∩ 可见 + db-in 注入 - 全局关闭
    const tools = await resolveAgentTools({
      store: this.deps.store,
      toolsView: this.deps.toolsView,
      sessionId: input.sessionId,
      flowId: input.flowId,
      node,
      disabledTools: await this.deps.toolSwitches?.(),
      ...(input.mode ? { mode: input.mode } : {}),
    })
    const collabPrompt = String(input.collabPrompt ?? '').trim()
    // 角色 Prompt 实际注入文本（.md 路径设置时读取文件当前内容；未设置用内联文本）
    const rolePrompt = await resolveRolePrompt(node)
    const injectSystemPrompt = node.data?.injectSystemPrompt !== false
    const injectToolSections = node.data?.injectToolSections !== false
    const signature = nodeChildSignature(node, tools, rolePrompt, injectSystemPrompt, injectToolSections, collabPrompt)
    const existing = this.nodeChildren.get(key)
    if (existing && existing.signature === signature) return { childId: existing.childId, created: false }

    const provider = detectSubagentProvider(subagents)
    if (!provider) throw new Error('没有可用的子代理 provider（预期 spawn 或 fork）')
    // DSH 0.3.0：工具白名单不进 startActivation 请求（官方不接受 toolFilter），
    // 由 host 在 agent/created 创建窗口自装 restrict（child-tool-filter）；该装配无状态持有。
    // CHILD_AGENT_HIDDEN_TOOLS 永不进入 allow（§4.4.2 规则 7）。
    const agentOptions: { provider?: string; model?: string; reasoningEffort?: string } = {}
    if (node.data?.provider) agentOptions.provider = node.data.provider
    if (node.data?.model) agentOptions.model = node.data.model
    // 思考强度必须在创建参数里给出：官方步进准备据此固化首条请求的选择，创建后再改
    // 会被 0.2.2-rc.1 主循环判为「步进后改强度」并抛错。
    const reasoning = String(input.thinking ?? node.data?.reasoning ?? '').trim()
    if (reasoning) agentOptions.reasoningEffort = reasoning
    // 【能力位防御】官方 assertCapabilities（UP/dsh-subagent/src/index.ts:275-281,666-682）在
    // provider 缺少 agentOptions 能力位时抛 UNSUPPORTED_CAPABILITY（外部后端声明
    // NO_START_CAPABILITIES，agentOptions:false）→ 节点创建直接失败。以**运行时能力位**为准
    // （不硬编码后端名）：不支持（或不可读）则不下发该参数，退回官方继承路由并记诊断日志。
    const agentOptionsDecision = resolveAgentOptionsForProvider(
      agentOptions,
      providerHandleOf(subagents, provider),
    )
    if (agentOptionsDecision.degraded) {
      this.deps.logger?.warn(
        `[visual-workflow] 节点「${node.id}」指定的模型路由未生效：子代理 provider「${provider}」` +
        `${agentOptionsDecision.reason}；已退回官方继承路由（父代理当前模型），节点仍可正常创建。`,
      )
    }

    const promptState: ChildPromptState = {
      systemPrompt: rolePrompt,
      injectSystemPrompt,
      injectToolSections,
    }
    // 【关键时序】每子代理作用域装配（角色提示词/工具可见性/模型选择/软截停）由 host 层
    // `agent/created` 处理器在子代理创建窗口内安装（该事件在 agents.create 发布、
    // 首轮 followup 组装之前串行 await 触发；此时 withPending 的 AsyncLocalStorage 状态仍在作用域内，
    // 各 contribution 能读到本次创建的 promptState/manifest）。因此创建调用只需要
    // 建立子代理并提交首条任务，不再在返回后重复安装——避免二次「工具已更新」。
    const label = node.data.label || `visual-workflow:${input.flowId}:${node.id}`
    const prompt = input.blocks.length > 0 ? input.blocks : [{ type: 'text' as const, text: fallbackPrompt(node) }]
    const started = await this.deps.promptSetup.withPending(promptState, async () => {
      // DSH 0.3.0：唯一创建入口 startActivation，prompt/parent/agentOptions 为顶层字段
      // （无 request 包装层，UP/dsh-subagent/src/types.ts:37-54,152-199）。parent 必须是
      // agents.get(sessionId) 同一 live Agent（startActivation 内部强校验 UNAUTHORIZED）。
      // 工具白名单不进请求（官方不接受 toolFilter），由 host 在 agent/created 窗口自装 restrict；
      // 角色 Prompt 由 prompt-setup 注册为系统提示词独立段，不占用官方人设。
      if (typeof subagents.startActivation === 'function') {
        return subagents.startActivation({
          provider,
          label,
          // 首条消息 = 完整任务块（任务 + 上下文），杜绝创建即空转；
          // 激活 API 直接读取顶层 parent/prompt，嵌套 request 会在身份校验时失败。
          prompt,
          parent,
          ...(agentOptionsDecision.agentOptions
            ? { agentOptions: agentOptionsDecision.agentOptions }
            : {}),
          signal: input.signal,
          // 父代理经 subagent/end 观察结算，保持既有编排回写行为。
          delivery: 'parent',
        })
      }
      // startContinuable/queuePrompt 已在 rc.3 公开面彻底移除，兜底分支删除；
      // 仅 startContinuable 的旧宿主明确报缺少 startActivation，不静默降级。
      throw new Error('subagents 服务不支持创建可延续子代理（缺少 startActivation）')
    })
    const previous = this.nodeChildren.get(key)
    const replacedChildId = previous && previous.childId !== started.childId ? previous.childId : undefined
    if (replacedChildId) {
      // 配置签名变化重建子代理：旧 child 的作用域装配归 host 的 childScopeDisposers 管理，
      // 由 host 监听 agent/disposed 回收，不再由 runner 撤销。
      this.deps.logger?.debug(`[visual-workflow] 子代理重建：${replacedChildId} -> ${started.childId}`)
    }
    this.nodeChildren.set(key, { childId: started.childId, signature })
    this.childIds.add(started.childId)
    // 创建即开始推理（官方 startActivation 语义）：软截停上限必须在创建调用
    // 返回后的同步块内立即登记（startNodeTask 会再次刷新，幂等）。保证事件循环中任何
    // pre-step 事件（宏任务）晚于登记发生；极端情况下官方在 resolve 前同步触发 pre-step
    // 仍无法覆盖，但该窗口已缩到官方内部实现边界（startNodeTask 复用路径已另行前置）。
    this.deps.react.setLimit(started.childId, input.iterationLimit)
    // 旧 child（被替换者）：登记已切换，旧 child 的软截停标记与护栏一并回收，
    // 再尽力中断其当前回合（保留会话；中断失败不影响新 child 的派发）。
    if (replacedChildId !== undefined) {
      this.deps.react.drop(replacedChildId)
      this.childIds.delete(replacedChildId)
      void this.interruptChild(replacedChildId, input.sessionId).catch(() => {
        // 中断是尽力而为（目标不存在/已停止视为成功）；startNodeTask 返回后不再观察
      })
    }
    return replacedChildId === undefined
      ? { childId: started.childId, created: true }
      : { childId: started.childId, created: true, replacedChildId }
  }

  // ---- 内部辅助 ---------------------------------------------------------------

  private requireSubagents(): SubagentsServiceLike {
    const subagents = this.deps.subagents()
    if (!subagents) throw new Error('subagents 服务不可用；请确认 Harness 已启用子代理能力')
    return subagents
  }

  private requireParent(sessionId: string): unknown {
    const agents = this.deps.agents()
    if (!agents) throw new Error('Agent 服务不可用；请确认 Harness 已启用子代理能力')
    const parent = agents.get(sessionId)
    if (!parent) throw new Error('当前会话 Agent 未激活；请先回到会话再运行')
    return parent
  }

  /**
   * 把节点级模型选择（provider/model/reasoningEffort）写入该 child 的 selection，
   * 并在新核（0.2.2+）经官方 `agent.model.select()` 提交——两者都必须在派发下一回合
   * 之前完成：官方在步进准备阶段固化 selection，agent/request 阶段再改会被主循环断言拒绝。
   *
   * 节点只配置思考强度时沿用官方当前路由（父代理继承或创建时 AgentOptions），节点全空时
   * 不动继承路由。selection 同时留存，供 modelOf 查询与冷恢复重装。
   */
  private attachModelSelection(childId: string, input: NodeStartInput): void {
    const node = input.node as RoleNode
    const agents = this.deps.agents()
    const agent = agents?.get(childId) as { ctx?: unknown } | null | undefined
    if (!agent || typeof agent !== 'object' || !agent.ctx) return
    const selection = composeNodeSelection(
      {
        provider: node.data?.provider,
        model: node.data?.model,
        reasoning: String(input.thinking ?? node.data?.reasoning ?? ''),
      },
      this.deps.modelSelection.currentOf(agent),
    )
    if (!selection) return
    try {
      this.deps.modelSelection.attach(agent.ctx as SelectionChildContext, selection)
      // 0.2.2+：提交官方 AgentModel，下一步步进准备即按节点强度固化；旧核无该能力时返回
      // false，由贡献的 agent/request 瀑布在下一步生效（见 model-selection.ts）。
      this.deps.modelSelection.applyTo(agent)
      // 同时按 childId 留存：attach 只写进该 child 的 ctx（无法按 id 反查），
      // 而「这个子代理在用哪个模型」是评价归因等消费方需要按身份查询的事实。
      this.deps.modelSelection.remember(childId, selection)
    } catch (error) {
      this.deps.logger?.warn(`[visual-workflow] model selection attach failed: ${String(error)}`)
    }
  }

  /**
   * 把节点级角色 Prompt、官方系统提示词开关与工具散文段开关写入该 child 的 prompt setup。
   * 角色 Prompt 由 prompt-setup 注册为系统提示词独立段；injectSystemPrompt=false 时
   * 开关过滤瀑布会清空官方段；injectToolSections=false 时移除 tool:* 散文段。
   * Code Mode 协议段（tools:sdk / tools:ptc-only，0.1.5-rc.1 更名前为 tools:code-only）
   * 与工具 Schema 始终保留，不受两开关影响。
   * 角色文本经 resolveRolePrompt 解析（.md 路径设置时读取文件当前内容），与创建期一致。
   */
  private async attachPromptState(childId: string, input: NodeStartInput): Promise<void> {
    const node = input.node as RoleNode
    const agents = this.deps.agents()
    const agent = agents?.get(childId) as { ctx?: unknown } | null | undefined
    if (!agent || typeof agent !== 'object' || !agent.ctx) return
    try {
      const rolePrompt = await resolveRolePrompt(node)
      this.deps.promptSetup.attach(agent.ctx, {
        systemPrompt: rolePrompt,
        injectSystemPrompt: node.data?.injectSystemPrompt !== false,
        injectToolSections: node.data?.injectToolSections !== false,
      })
    } catch (error) {
      this.deps.logger?.warn(`[visual-workflow] prompt setup attach failed: ${String(error)}`)
    }
  }
}

// ---------------------------------------------------------------------------
// 子代理 scope 双保险：CHILD_AGENT_HIDDEN_TOOLS 经 tools.restrict 显式隐藏
// ---------------------------------------------------------------------------

/**
 * 子代理工具可见性贡献：在 child scope 上 `tools.restrict({ deny: CHILD_AGENT_HIDDEN_TOOLS })`——
 * 与白名单 allow（永不包含）构成双保险（架构文档 §4.2 L219 / §4.5 父子可见性表）。
 * 覆盖 wf_run_node / wf_run_node_wait / wf_finish + 自主编排两工具
 * （wf_org_catalog / wf_graph_patch：改图是父代理的组织权限）。
 *
 * 贡献由宿主在子代理创建窗口内安装（官方 0.1.2 起无 registerContinuableSetup；
 * 撤销函数归宿主，见同目录 AGENTS.md § 状态所有权）。
 *
 * restrict 对未注册工具会抛错（官方 core/tools L1091），故此处尽力而为：
 * 全量名单失败时退回「三常驻工具」名单（自主编排工具注册失败也不至于连带丢掉
 * 三常驻工具的 deny），两者都失败即跳过——白名单 allow 仍兜底。
 */
export function childVisibilityContribution(): (childCtx: unknown) => () => void {
  return (rawChildCtx) => {
    try {
      const childCtx = rawChildCtx as { get?: (name: string) => unknown }
      if (typeof childCtx.get !== 'function') return () => {}
      const tools = childCtx.get('tools') as ToolsServiceLike | null | undefined
      if (tools && typeof tools.restrict === 'function') {
        try {
          return tools.restrict({ deny: [...CHILD_AGENT_HIDDEN_TOOLS] })
        } catch {
          return tools.restrict({ deny: [WF_RUN_NODE, WF_RUN_NODE_WAIT, WF_FINISH] })
        }
      }
    } catch {
      // 工具尚未注册或服务缺失：白名单 allow 已排除，双保险尽力而为
    }
    return () => {}
  }
}

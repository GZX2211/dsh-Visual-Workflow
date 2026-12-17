// src/host/agent/member-launcher.ts
//
// Team 成员启动器（DSH 0.3.0 rc.3）：把一个画布成员节点启动为 subagents 树中的成员。
//
// 官方事实（rc.3 源码实证，UP/dsh-subagent/src）：
//   - AgentTeam 的创建/通信/名册/等待 API 已全删；Team 能力下沉到 ctx.subagents 原语；
//   - 成员发现：listDescendants(root.id)（:465），name/label 匹配、activity→status；
//   - 新建：startActivation({provider,label,name,prompt,parent,signal,delivery})（:275），
//     parent 必须是 agents.get(sessionId) 同一 live Agent（否则 UNAUTHORIZED）；
//   - 投递：resolveName(root,name,signal)（:347）→ targetId，再 sendMessage（:384）；
//   - 名额：capacityOf(root) = {running,limit}（:316）；
//   - 中断/等待：interrupt（:408）/ waitForTreeWork（:367）。
//
// 插件只做官方工具不做、且只有插件能做的两件事：
//   ① 画布节点 id → 成员名（确定性派生；本树内唯一、永久不可复用）；
//   ② 在创建窗口内装配插件自定义参数（角色提示词 / 模型选择 / 工具白名单 / 护栏上限）。

import type { FlowStore } from '../storage/flow-store.js'
import type { RoleNode } from '../shared/graph-model.js'
import type {
  NodeStartInput,
  OrchestratorLogger,
} from '../orchestrator/index.js'
import { TEAM_SPAWN_TEAMMATE } from '../shared/protocol.js'
import {
  findMemberByName,
  isTeammateNameValid,
  projectMemberView,
  teammateNameOf,
  type SubagentListEntryLike,
  type TeamMemberViewLike,
  type TeamRuntimeLike,
} from '../team/index.js'
import type { ChildPromptSetup, ChildPromptState } from './prompt-setup.js'
import type { ChildToolFilterSetup } from './child-tool-filter.js'
import type { ModelSelectionLike, ModelSelectionSetup } from './model-selection.js'
import type { AgentsServiceLike, SubagentsServiceLike, ToolsView } from './runner.js'
import type { ReactGuardBridge } from './guards.js'

/** 成员启动结果（编排器据此登记事件归属与节点状态）。 */
export interface TeamMemberStartResult {
  /** 成员会话 id = 子代理 childId（resolveName 解析结果 / startActivation 返回）。 */
  childId: string
  /** 成员名（模型可见 name/label）。 */
  target: string
  /** true = 复用既有成员（本次仅派发新任务）；false = 本次新建。 */
  created: boolean
}

/** 成员启动器依赖（纯函数经注入传入，避免与 runner 形成运行时循环依赖）。 */
export interface TeamMemberLauncherDeps {
  store: FlowStore
  /** agents 服务惰性解析（取会话根 Agent 作为 subagents 树根/caller）。 */
  agents: () => AgentsServiceLike | null
  /** subagents 服务惰性解析（provider 探测）。 */
  subagents: () => SubagentsServiceLike | null
  /** Team 运行时面惰性解析（rc.3 下沉到 ctx.subagents）；null 即降级为普通子代理。 */
  teams: () => TeamRuntimeLike | null
  toolsView: ToolsView
  /** 全局关闭工具快照（取值前由宿主保证已跨进程刷新）。 */
  toolSwitches?: () => ReadonlySet<string> | Promise<ReadonlySet<string>>
  react: ReactGuardBridge
  modelSelection: ModelSelectionSetup
  toolFilter: ChildToolFilterSetup
  promptSetup: ChildPromptSetup
  /** 名额上限兜底（官方 capacityOf(root).limit 优先；config.ts teamMemberLimit 镜像）。 */
  memberLimit: number
  logger?: OrchestratorLogger
  /** 成员工具白名单解析（与普通节点路径同源：resolveAgentTools）。 */
  resolveTools: (input: {
    node: RoleNode
    sessionId: string
    flowId: string
    disabledTools?: ReadonlySet<string>
    mode?: 'mode1' | 'mode2'
  }) => Promise<string[]>
  /** 角色 Prompt 实际文本解析（resolveRolePrompt）。 */
  resolveRolePrompt: (node: RoleNode) => Promise<string>
  /** 延续子代理 provider 探测（detectSubagentProvider）。 */
  detectProvider: (service: SubagentsServiceLike) => string | null
  /** 子代理组成签名（nodeChildSignature）。 */
  signatureOf: (
    node: RoleNode,
    resolvedTools: string[],
    rolePrompt: string,
    injectSystemPrompt: boolean,
    injectToolSections: boolean,
    collabPrompt: string,
  ) => string
}

/**
 * Team 成员启动器（rc.3 subagents 原语；能力不可用时由调用方降级为普通子代理）。
 *
 * 内存表：成员组成签名 + 成员状态缓存（因官方 listDescendants 异步，而上游
 * teamMemberStatusOf 缝为同步契约——后者读最近一次 start 发现时缓存的 status）。
 */
export class TeamMemberLauncher {
  /** 成员名 → 上次生效的组成签名。 */
  private readonly memberSignatures = new Map<string, string>()
  /** 成员名 → 最近一次 listDescendants 发现的 status（供同步 memberStatusOf 读取）。 */
  private readonly memberStatusCache = new Map<string, TeamMemberViewLike['status']>()

  constructor(private readonly deps: TeamMemberLauncherDeps) {}

  /**
   * Team 路径是否可用（成员启动路径选择与协作块文案的唯一判据）。
   * 条件：Team 运行时面可用 + 根 Agent 存活 + 官方 Team 工具面下发给成员 + 可用 provider。
   */
  available(sessionId: string): boolean {
    if (!this.deps.teams()) return false
    if (!this.rootAgentOf(sessionId)) return false
    if (!this.deps.toolsView.agentToolNamesSync(sessionId).includes(TEAM_SPAWN_TEAMMATE)) return false
    const subagents = this.deps.subagents()
    return subagents !== null && this.deps.detectProvider(subagents) !== null
  }

  /**
   * 启动（或复用）一个成员节点的 subagents 成员并派发本轮任务。
   * @returns 成员启动结果；Team 面或根 Agent 不可用时返回 null（调用方降级）。
   */
  async start(input: NodeStartInput): Promise<TeamMemberStartResult | null> {
    const runtime = this.deps.teams()
    if (!runtime) return null
    const root = this.rootAgentOf(input.sessionId)
    if (!root) return null
    const subagents = this.deps.subagents()
    if (!subagents) return null
    const provider = this.deps.detectProvider(subagents)
    if (!provider) throw new Error('没有可用的子代理 provider（Team 成员无法创建）')

    const node = input.node as RoleNode
    const name = teammateNameOf(node.id)
    if (!isTeammateNameValid(name)) {
      throw new Error(`Team 成员名不合法：${name}（来自节点 ${node.id}）`)
    }
    const disabledTools = await this.deps.toolSwitches?.()

    // 成员发现：listDescendants(root.id) → 投影为成员视图，并按名缓存 status（同步缝读源）。
    const rootId = String((root as { id?: unknown }).id ?? input.sessionId)
    const descendants: readonly SubagentListEntryLike[] = await runtime.listDescendants(rootId, input.signal)
    this.refreshStatusCache(descendants)
    const existing = findMemberByName(descendants, name)

    const tools = await this.deps.resolveTools({
      node,
      sessionId: input.sessionId,
      flowId: input.flowId,
      ...(disabledTools ? { disabledTools } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
    })
    const rolePrompt = await this.deps.resolveRolePrompt(node)
    const injectSystemPrompt = node.data?.injectSystemPrompt !== false
    const injectToolSections = node.data?.injectToolSections !== false
    const selection = selectionOf(node, input.thinking)
    const signature = this.deps.signatureOf(node, tools, rolePrompt, injectSystemPrompt, injectToolSections, input.collabPrompt ?? '')

    if (existing) {
      if (existing.status === 'failed') {
        throw new Error(
          `Team 成员「${name}」此前创建失败且名字已被占用（成员名在同一树内不可复用）。` +
          '请新建会话后重新运行，或修改该成员节点的 id 以生成新名字。',
        )
      }
      if (existing.status === 'provisioning') {
        throw new Error(`Team 成员「${name}」仍在创建中，请稍后重试`)
      }
      // 投递：resolveName(root,name,signal) → targetId，再 sendMessage；
      // 已知 childId 时以目录行 id 为准（resolveName 缺席/失败也不阻断复用派发）。
      const targetId = await this.resolveTarget(runtime, root, name, existing.id, input.signal)
      await runtime.sendMessage(root, targetId, input.blocks, { signal: input.signal })
      this.applyMemberComposition(targetId, selection, tools, input.iterationLimit)
      this.reportSignatureChange(name, signature)
      return { childId: targetId, target: name, created: false }
    }

    // 名额预检（只对新建）：官方 capacityOf(root) = {running,limit} 优先，config 镜像兜底。
    const capacity = this.capacityOfSafely(runtime, root)
    const limit = capacity?.limit ?? this.deps.memberLimit
    const occupied = capacity?.running ?? this.countTeammates(descendants)
    if (occupied >= limit) {
      throw new Error(
        `官方 Team 成员名额已用尽（当前占用 ${occupied} / 上限 ${limit}）。` +
        '该上限按树累计，成员不可删除：请提高官方并发名额，或新建会话后重新运行。',
      )
    }

    const promptState: ChildPromptState = { systemPrompt: rolePrompt, injectSystemPrompt, injectToolSections }
    const spawned = await this.deps.promptSetup.withPending(promptState, () =>
      this.deps.toolFilter.withPending(tools, () =>
        this.deps.modelSelection.withPending(selection, () =>
          runtime.startActivation({
            provider,
            label: name, // 持久成员标签：listDescendants 按 label 命中实现复用
            name, // 模型可见名（本树内唯一）
            // parent 必须是 agents.get(sessionId) 同一 live Agent（rc.3 UNAUTHORIZED 强校验）
            parent: root,
            // 首条消息只放插件任务块；成员身份由官方上下文本身注入，不重复插前缀。
            prompt: [...input.blocks],
            signal: input.signal,
            delivery: 'parent',
          }))))
    const childId = String(spawned?.childId ?? '')
    if (!childId) throw new Error(`subagents 未返回成员标识：${name}`)
    // 新建成员无活动回合：同步状态缓存登记为 inactive（供 memberStatusOf 立即读得）
    this.memberStatusCache.set(name, 'inactive')
    this.applyMemberComposition(childId, selection, tools, input.iterationLimit)
    this.rememberSignature(name, signature)
    return { childId, target: name, created: true }
  }

  /** 会话根 Agent（subagents 树 caller/lead）：不存在即无法启动团队。 */
  private rootAgentOf(sessionId: string): unknown | null {
    const agents = this.deps.agents()
    if (!agents || typeof agents.get !== 'function') return null
    return agents.get(sessionId) ?? null
  }

  /** 复用投递的目标 SessionId：resolveName 优先，目录行 id 兜底。 */
  private async resolveTarget(
    runtime: TeamRuntimeLike,
    root: unknown,
    name: string,
    knownId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (typeof runtime.resolveName === 'function' && signal) {
      try {
        const resolved = await runtime.resolveName(root, name, signal)
        if (resolved) return String(resolved)
      } catch {
        // 解析失败（名字不在目录/信号中止）：退回已知目录行 id
      }
    }
    if (knownId) return String(knownId)
    throw new Error(`无法解析 Team 成员「${name}」的会话 id`)
  }

  /** capacityOf(root) 安全读取（能力缺席/抛错 → null，由调用方用 config 兜底）。 */
  private capacityOfSafely(runtime: TeamRuntimeLike, root: unknown): { running: number; limit: number } | null {
    if (typeof runtime.capacityOf !== 'function') return null
    try {
      const value = runtime.capacityOf(root)
      const running = Number(value?.running)
      const limit = Number(value?.limit)
      return Number.isFinite(running) && Number.isFinite(limit) ? { running, limit } : null
    } catch {
      return null
    }
  }

  /** 从目录行统计成员数（capacityOf 缺席时的兜底，diagnostic 行不计）。 */
  private countTeammates(descendants: readonly SubagentListEntryLike[]): number {
    return descendants.reduce((sum, entry) => sum + (entry.kind === 'diagnostic' ? 0 : 1), 0)
  }

  /** 按最近一次发现的目录行刷新同步状态缓存。 */
  private refreshStatusCache(descendants: readonly SubagentListEntryLike[]): void {
    this.memberStatusCache.clear()
    for (const entry of descendants) {
      const view = projectMemberView(entry)
      if (view) this.memberStatusCache.set(view.name, view.status)
    }
  }

  /**
   * 某成员节点的最近已知状态（同步缝；权威源为 listDescendants 的 activity 投影缓存）。
   * 返回 null：Team 面不可用、或该节点尚无可寻址成员（未创建 / 已降级）。
   */
  memberStatusOf(sessionId: string, nodeId: string): TeamMemberViewLike['status'] | null {
    if (!this.deps.teams()) return null
    if (!this.rootAgentOf(sessionId)) return null
    return this.memberStatusCache.get(teammateNameOf(nodeId)) ?? null
  }

  /**
   * 应用成员级组成：留存（供重发布重装）并登记本轮护栏上限。
   */
  private applyMemberComposition(
    childId: string,
    selection: ModelSelectionLike | undefined,
    tools: readonly string[],
    iterationLimit: number | undefined,
  ): void {
    if (!childId) return
    if (selection) this.deps.modelSelection.remember(childId, selection)
    this.deps.toolFilter.remember(childId, tools)
    this.deps.react.setLimit(childId, iterationLimit)
  }

  /** 记录成员组成签名（首次）。 */
  private rememberSignature(name: string, signature: string): void {
    this.memberSignatures.set(name, signature)
  }

  /**
   * 成员组成签名变化告警（不重建成员）。
   */
  private reportSignatureChange(name: string, signature: string): void {
    const previous = this.memberSignatures.get(name)
    if (previous === undefined) {
      this.memberSignatures.set(name, signature)
      return
    }
    if (previous === signature) return
    this.memberSignatures.set(name, signature)
    this.deps.logger?.warn(
      `[visual-workflow] Team 成员「${name}」的组成（角色提示词/模型/工具/协作说明）已变化，` +
      '但成员在会话内不可重建；本次仍沿用既有组成，新建会话后生效。',
    )
  }
}

/**
 * 成员模型选择：节点配置齐全时按节点路由，否则返回 undefined（沿用官方继承路由）。
 */
function selectionOf(node: RoleNode, thinking: string | undefined): ModelSelectionLike | undefined {
  const provider = String(node.data?.provider ?? '').trim()
  const model = String(node.data?.model ?? '').trim()
  if (!provider || !model) return undefined
  const reasoning = String(thinking ?? node.data?.reasoning ?? '').trim()
  return reasoning ? { provider, model, reasoningEffort: reasoning } : { provider, model }
}

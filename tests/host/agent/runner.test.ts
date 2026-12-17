// tests/host/agent/runner.test.ts
//
// 节点子代理执行引擎单测（T-022）：复用键/配置签名/白名单解析（可选注入）/
// ensureNodeChild（创建/签名重建）/startNodeTask（相邻 Agent 通道派发）/interruptChild/
// 软截停消费/可见性双保险。
//
// DoD（任务清单 T-022）：签名重建、白名单∩父代理工具集、wf_ask_user/wf_send_message 仅
// 勾选注入、wf_run_node/wf_finish 子代理不可见、ReAct 软截停输出结论（guards 单测）。
// 断言依据：架构文档 §4.2 L218-219、需求文档 §4.4.2 规则 7 / §4.4.3 规则 5。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FlowStore } from '../../../src/host/storage/flow-store.js'
import {
  CordisToolsView,
  NodeAgentRunner,
  childKey,
  childVisibilityContribution,
  detectSubagentProvider,
  nodeChildSignature,
  pickProviderName,
  resolveAgentTools,
  type AgentsServiceLike,
  type SubagentActivationSpecLike,
  type SubagentContinuableSpecLike,
  type SubagentsServiceLike,
  type ToolsView,
} from '../../../src/host/agent/runner.js'
import type { ReactGuardBridge } from '../../../src/host/agent/guards.js'
import { subagentsServiceLike } from '../../../src/host/agent/agents-host.js'
import { createChildToolFilterSetup, type ChildToolFilterSetup } from '../../../src/host/agent/child-tool-filter.js'
import { createModelSelectionSetup, type ModelSelectionLike, type ModelSelectionSetup } from '../../../src/host/agent/model-selection.js'
import { createChildPromptSetup, type ChildPromptSetup } from '../../../src/host/agent/prompt-setup.js'
import type { SubagentListEntryLike, TeamRuntimeLike } from '../../../src/host/team/index.js'
import type { NodeStartInput } from '../../../src/host/orchestrator/index.js'
import type { RoleNode, WorkflowDocument } from '../../../src/host/shared/graph-model.js'
import { CHILD_AGENT_HIDDEN_TOOLS } from '../../../src/host/shared/protocol.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

/** 角色节点（固定 id）。 */
function agentNode(id: string, extra: Partial<RoleNode['data']> = {}): RoleNode {
  return {
    id,
    kind: 'agent',
    position: { x: 0, y: 0 },
    data: {
      label: `节点${id}`,
      systemPrompt: `任务：${id}`,
      provider: 'deepseek',
      model: 'deepseek-chat',
      presetId: 'combo-c1',
      retryLimit: 3,
      reactLimit: null,
      inputSchema: '',
      outputSchema: '',
      groupId: null,
      ...extra,
    },
  }
}

function blocks(text = '任务块'): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text }]
}

/** 官方 provider 能力位（rc.3 SubagentCapabilities 形态；UP/dsh-subagent/src/types.ts:140-146）。 */
interface ProviderCapabilities {
  agentOptions: boolean
  agentPreset: boolean
  outputSchema: boolean
  depthLimit: boolean
}

/** 默认能力位 = spawn/fork in-process 形态（全部支持）。 */
const FULL_CAPABILITIES: ProviderCapabilities = {
  agentOptions: true,
  agentPreset: true,
  outputSchema: true,
  depthLimit: true,
}

/** 官方 provider 形态（rc.3 SubagentProvider）：能力位 + 父上下文继承标志。 */
function fakeProvider(name: string, capabilities: ProviderCapabilities = FULL_CAPABILITIES): unknown {
  return { name, capabilities: { ...capabilities }, inheritsParentContext: false }
}

/** 子代理服务 fake：记录创建/派发/中断（0.3.0 顶层 spec 面；getProvider 按名探测）。 */
class FakeSubagents implements SubagentsServiceLike {
  providers: string[] = ['spawn', 'fork', 'acp']
  /** provider 能力位（用例可改为「不支持 agentOptions」的外部后端形态）。 */
  providerCapabilities: ProviderCapabilities = { ...FULL_CAPABILITIES }
  started: SubagentActivationSpecLike[] = []
  /** 复用派发记录（sendMessage 为官方唯一投递通道）。 */
  dispatches: Array<{ sender: unknown; targetId: string; content: unknown[]; signal?: AbortSignal }> = []
  interrupts: Array<{ childId: string; authority: { kind: 'user' } }> = []
  failStart: unknown = null
  /** 时序断言钩子（派发触发时回调，用于验证 setLimit 先于派发）。 */
  onDispatch?: () => void
  private seq = 0
  list(): string[] {
    return [...this.providers]
  }
  /** 官方 provider 按名探测（返回带能力位的 provider 形态）。 */
  getProvider(name: string): unknown {
    return this.providers.includes(name) ? fakeProvider(name, this.providerCapabilities) : undefined
  }
  async startActivation(spec: SubagentActivationSpecLike): Promise<{ childId: string }> {
    this.started.push(spec)
    if (this.failStart !== null) {
      const error = this.failStart
      this.failStart = null
      throw error instanceof Error ? error : new Error(String(error))
    }
    this.seq += 1
    return { childId: `child-${this.seq}` }
  }
  /** 相邻 Agent 投递（live 父 Agent → direct child）。 */
  async sendMessage(sender: unknown, targetId: string, content: unknown[], options: { signal?: AbortSignal }): Promise<void> {
    this.onDispatch?.()
    this.dispatches.push({ sender, targetId, content, signal: options.signal })
  }
  /**
   * 尽力中断当前回合（可选能力：与生产 SubagentsServiceLike.interrupt? 同形）。
   * 声明为实例字段而非原型方法，使用例可显式置 undefined 覆盖「宿主未提供该能力」的旁路。
   */
  interrupt: ((childId: string, authority: { kind: 'user' }) => Promise<void>) | undefined =
    async (childId, authority) => {
      this.interrupts.push({ childId, authority })
    }
}

/** agents 服务 fake：父代理 + 子代理（带 ctx 供模型选择挂接）。 */
class FakeAgentsService implements AgentsServiceLike {
  parents = new Map<string, { id: string; status?: string }>()
  children = new Map<string, { id: string; ctx?: unknown }>()
  get(id: string): unknown {
    return this.parents.get(id) ?? this.children.get(id)
  }
}

/** 工具视图 fake：可见集与 preset 解析可控。 */
class FakeToolsView implements ToolsView {
  // run_code：官方在非 native 模式自动注入 scope（visible 含它，但不得进 allow 名单）；
  // str_replace_editor：官方简单模式专用工具——存在于可见并集（来自无关 preset standing
  // scope），但不在父代理 scope 视图（简单模式未启用），运行时被兜底剔除；
  // wf_run_node_wait / wf_org_catalog / wf_graph_patch：CHILD_AGENT_HIDDEN_TOOLS 成员，
  // 即使被组合勾选也永不进 allow（父代理专属）
  visible: string[] = ['read', 'write', 'edit', 'wf_ask_user', 'wf_send_message', 'wf_db_query', 'wf_run_node', 'wf_run_node_wait', 'wf_finish', 'wf_org_catalog', 'wf_graph_patch', 'run_code', 'str_replace_editor', 'mcp__srv1__a', 'mcp__srv1__b']
  presets = new Map<string, string[] | null>()
  /** 父代理 scope 视图（默认=可见集去掉 run_code 与幽灵工具；测试可覆盖）。 */
  agentTools: string[] | null = null
  async visibleToolNames(): Promise<string[]> {
    return [...this.visible]
  }
  async presetToolNames(presetId: string): Promise<string[] | null> {
    return this.presets.get(presetId) ?? null
  }
  async agentToolNames(): Promise<string[]> {
    return this.agentToolNamesSync()
  }
  agentToolNamesSync(): string[] {
    return this.agentTools ?? this.visible.filter((name) => name !== 'run_code' && name !== 'str_replace_editor')
  }
}

interface RunnerHarness<S extends SubagentsServiceLike = FakeSubagents> {
  runner: NodeAgentRunner
  store: FlowStore
  subagents: S
  agents: FakeAgentsService
  toolsView: FakeToolsView
    react: { setLimit: ReturnType<typeof vi.fn>; drop: ReturnType<typeof vi.fn>; consumeCapped: ReturnType<typeof vi.fn> }
    modelSelection: {
    contribution: ReturnType<typeof vi.fn>
    attach: ReturnType<typeof vi.fn>
    applyTo: ReturnType<typeof vi.fn>
    currentOf: ReturnType<typeof vi.fn>
  }
  promptSetup: { contribution: ReturnType<typeof vi.fn>; attach: ReturnType<typeof vi.fn> }
  logger: { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> }
}

async function makeHarness<S extends SubagentsServiceLike = FakeSubagents>(subagents?: S): Promise<RunnerHarness<S>> {
  const dir = await mkdtemp(join(tmpdir(), 'vw-runner-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const store = new FlowStore(dir)
  await store.init()
  const service = subagents ?? (new FakeSubagents() as unknown as S)
  const agents = new FakeAgentsService()
  agents.parents.set('session-1', { id: 'session-1' })
  const toolsView = new FakeToolsView()
  const react = { setLimit: vi.fn(), drop: vi.fn(), consumeCapped: vi.fn(() => false) }
  const modelSelection = {
    contribution: vi.fn(() => () => {}),
    attach: vi.fn(),
    applyTo: vi.fn(() => true),
    currentOf: vi.fn((): ModelSelectionLike | null => null),
  }
    const promptSetup = { contribution: vi.fn(() => () => {}), withPending: vi.fn((_state, operation) => operation()), attach: vi.fn() }
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() }
  const runner = new NodeAgentRunner({
    store,
    agents: () => agents,
    subagents: () => service,
    toolsView,
    ...fakeMemberDeps(),
    react: react as unknown as ReactGuardBridge,
    modelSelection: modelSelection as unknown as ModelSelectionSetup,
    promptSetup: promptSetup as unknown as ChildPromptSetup,
    logger,
  })
  return { runner, store, subagents: service, agents, toolsView, react, modelSelection, promptSetup, logger }
}

/**
 * Team 成员路径依赖桩：本文件只验证普通节点路径，故官方 Team 视为未挂载（teams 返回 null），
 * 工具白名单装配为无操作。成员路径自身的行为由其专属测试文件覆盖。
 */
function fakeMemberDeps(): { teams: () => null; teamMemberLimit: number; toolFilter: ChildToolFilterSetup } {
  return {
    teams: () => null,
    teamMemberLimit: 8,
    toolFilter: {
      contribution: () => () => {},
      withPending: async <T>(_allow: readonly string[] | undefined, operation: () => Promise<T>): Promise<T> => operation(),
      remember: () => {},
      restore: () => () => {},
    } as unknown as ChildToolFilterSetup,
  }
}

function taskInput(overrides: Partial<NodeStartInput> = {}): NodeStartInput {
  return {
    sessionId: 'session-1',
    flowId: 'flow-1',
    node: agentNode('n-a1'),
    blocks: blocks(),
    signal: new AbortController().signal,
    iterationLimit: 7,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

describe('childKey / nodeChildSignature / pickProviderName', () => {
  it('childKey：sessionId:flowId:nodeId 拼接', () => {
    expect(childKey('s1', 'f1', 'n1')).toBe('s1:f1:n1')
  })

  it('nodeChildSignature：工具清单排序；rolePrompt/injectSystemPrompt/provider/model/reasoning/presetId/tools 任一变化即签名变化', () => {
    const base = agentNode('n-a1')
    const signature = nodeChildSignature(base, ['read', 'bash'], '')
    expect(nodeChildSignature(base, ['bash', 'read'], '')).toBe(signature) // 排序无关
    expect(nodeChildSignature(base, ['read', 'bash'], '改')).not.toBe(signature) // rolePrompt 变化
    expect(nodeChildSignature(base, ['read', 'bash'], '', false)).not.toBe(signature) // injectSystemPrompt 关闭
    expect(nodeChildSignature(agentNode('n-a1', { provider: 'openai' }), ['read', 'bash'], '')).not.toBe(signature)
    expect(nodeChildSignature(agentNode('n-a1', { model: 'gpt-4' }), ['read', 'bash'], '')).not.toBe(signature)
    expect(nodeChildSignature(agentNode('n-a1', { reasoning: 'high' }), ['read', 'bash'], '')).not.toBe(signature)
    expect(nodeChildSignature(agentNode('n-a1', { presetId: 'combo-c2' }), ['read', 'bash'], '')).not.toBe(signature)
    expect(nodeChildSignature(base, ['read'], '')).not.toBe(signature)
  })

  it('pickProviderName：首选序 spawn>fork>codex>claude-code>dsh-sdk>acp；无首选回退首个；空清单 null', () => {
    expect(pickProviderName(['acp', 'spawn', 'fork'])).toBe('spawn')
    expect(pickProviderName(['acp', 'codex'])).toBe('codex')
    expect(pickProviderName(['unknown-only'])).toBe('unknown-only')
    expect(pickProviderName([])).toBeNull()
  })

  it('spawn 优先越权隔离回归：节点子代理不继承父编排上下文；仅 spawn 缺失时回退 fork', () => {
    // 官方：fork.inheritsParentContext=true（completedTurnPrefix 父会话种子）；spawn.inheritsParentContext=false（零父上下文）。
    // 工作流节点必须走 spawn（own session / own system prompt / zero parent context），否则父代理对话/提示词整段泄露给子节点。
    expect(pickProviderName(['fork', 'spawn'])).toBe('spawn')
    expect(pickProviderName(['spawn'])).toBe('spawn')
    // 仅 fork 可用（spawn 未注册）时仍可回退，保证运行可用而非崩溃
    expect(pickProviderName(['fork', 'acp'])).toBe('fork')
  })
})

// ---------------------------------------------------------------------------
// 白名单解析
// ---------------------------------------------------------------------------

describe('resolveAgentTools 白名单解析（§4.2 L219）', () => {
  async function saveCombo(h: RunnerHarness, id: string, tools: string[], mcpServers: string[] = []): Promise<void> {
    await h.store.saveToolCombo({ id: id as `combo-${string}`, name: id, tools, mcpServers })
  }

  it('presetId 空 → 空白名单；无 db 连线不注入 wf_db_query', async () => {
    const h = await makeHarness()
    const tools = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1', { presetId: '' }),
    })
    expect(tools).toEqual([])
  })

  it('combo：勾选 ∩ 可见（父代理工具集）+ 所选 MCP 前缀工具；CHILD_AGENT_HIDDEN_TOOLS/run_code/str_replace_editor 被白名单天然排除', async () => {
    const h = await makeHarness()
    await saveCombo(h, 'combo-c1', ['read', 'not-visible', 'wf_ask_user', 'wf_run_node', 'wf_run_node_wait', 'wf_finish', 'wf_org_catalog', 'wf_graph_patch', 'run_code', 'str_replace_editor'], ['srv1'])
    const tools = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1'),
    })
    expect(tools).not.toContain('run_code') // 官方保留名（presentation transport）永不进入 allow
    // 父代理专属工具（自主编排两工具 + 调度三工具）：勾选也不下发子代理
    // （架构文档 §4.5 父子可见性表；runner 侧双保险第一层）
    for (const name of CHILD_AGENT_HIDDEN_TOOLS) {
      expect(tools).not.toContain(name)
    }
    // str_replace_editor：官方简单模式专用工具，当前父代理视图（简单模式未启用）不含它
    // → 运行时兜底剔除，避免官方 tools.restrict 抛 "names unknown global tool"
    expect(tools).not.toContain('str_replace_editor')
    expect(tools.sort()).toEqual(['mcp__srv1__a', 'mcp__srv1__b', 'read', 'wf_ask_user'])
  })

  it('str_replace_editor：父代理视图含它（简单模式启用）→ 保留进 allow', async () => {
    const h = await makeHarness()
    h.toolsView.agentTools = [...h.toolsView.visible, 'str_replace_editor']
    await saveCombo(h, 'combo-c1', ['read', 'str_replace_editor'])
    const tools = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1'),
    })
    expect(tools).toContain('str_replace_editor')
    expect(tools).toContain('read')
  })

  it('wf_ask_user/wf_send_message 仅勾选注入（无强制追加，PRD §4.4.2 规则 7）', async () => {
    const h = await makeHarness()
    await saveCombo(h, 'combo-c1', ['read'])
    const tools = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1'),
    })
    expect(tools).not.toContain('wf_ask_user')
    expect(tools).not.toContain('wf_send_message')
    expect(tools).toContain('read')
  })

  it('经验三工具：经组合勾选才下发子代理；未勾选不下发', async () => {
    const h = await makeHarness()
    // 经验三工具属「每个主体自己可用」，不在 CHILD_AGENT_HIDDEN_TOOLS；此处显式补齐可见面
    h.toolsView.visible = [...h.toolsView.visible, 'wf_experience_learn', 'wf_experience_recall', 'wf_experience_feedback']
    await saveCombo(h, 'combo-exp-on', ['read', 'wf_experience_learn', 'wf_experience_recall'])
    const checked = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1', { presetId: 'combo-exp-on' }),
    })
    expect(checked.sort()).toEqual(['read', 'wf_experience_learn', 'wf_experience_recall'])

    await saveCombo(h, 'combo-exp-off', ['read'])
    const unchecked = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1', { presetId: 'combo-exp-off' }),
    })
    expect(unchecked).toEqual(['read'])
  })

  it('官方 preset：standing scope 工具名；服务缺失回退全部可见', async () => {
    const h = await makeHarness()
    h.toolsView.presets.set('standard', ['read', 'edit'])
    const tools = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1', { presetId: 'standard' }),
    })
    expect(tools.sort()).toEqual(['edit', 'read'])

    const fallback = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1', { presetId: 'unknown-preset' }),
    })
    // 回退全部可见，但 CHILD_AGENT_HIDDEN_TOOLS 仍被无条件剔除（§4.4.2 规则 7）；
    // run_code 为官方保留名、str_replace_editor 不在父代理视图（简单模式未启用）同样剔除
    expect(fallback.sort()).toEqual(
      h.toolsView.visible
        .filter((n) => !CHILD_AGENT_HIDDEN_TOOLS.includes(n as (typeof CHILD_AGENT_HIDDEN_TOOLS)[number]))
        .filter((n) => n !== 'run_code' && n !== 'str_replace_editor')
        .sort(),
    )
  })

  it('combo 不存在 → 明确报错', async () => {
    const h = await makeHarness()
    await expect(resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1'),
    })).rejects.toThrow(/工具组合不存在/)
  })

  it('db-in 连线 → 追加 wf_db_query（§4.4.3 规则 5）；无连线不注入', async () => {
    const h = await makeHarness()
    await saveCombo(h, 'combo-c1', ['read'])
    // 保存带 db 连线的流程：database 节点 db-out → n-a1 db-in
    await h.store.saveWorkflow({
      id: 'flow-1', sessionId: 'session-1', mode: 'mode1', name: 'f', description: '', revision: 1,
      nodes: [
        { id: 'n-db', kind: 'database', position: { x: 0, y: 0 }, data: { label: '库', description: '', dbType: 'local', dbKind: 'sqlite', localPath: '' } },
        agentNode('n-a1'),
      ],
      lines: [{ id: 'l-db', source: 'n-db', target: 'n-a1', sourceHandle: 'db-out', targetHandle: 'db-in' }],
    }, 'session-1', { force: true })

    const withDb = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1'),
    })
    expect(withDb).toContain('wf_db_query')

    const withoutDb = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-none',
      node: agentNode('n-a1'),
    })
    expect(withoutDb).not.toContain('wf_db_query')
  })

  it('模式二 db-in 连线同样注入 wf_db_query（服务文档按 mode 分派读取）', async () => {
    const h = await makeHarness()
    await saveCombo(h, 'combo-c1', ['read'])
    // 服务文档存于 services/ 目录（getWorkflow 读 workflows/ 恒为 null）
    const serviceFlow: WorkflowDocument = {
      id: 'svc-flow-1', sessionId: 'session-1', mode: 'mode2', name: '服务', description: '', revision: 1,
      nodes: [
        { id: 'n-db', kind: 'database', position: { x: 0, y: 0 }, data: { label: '库', description: '', dbType: 'local', dbKind: 'sqlite', localPath: '' } },
        agentNode('n-a1'),
      ],
      lines: [{ id: 'l-db', source: 'n-db', target: 'n-a1', sourceHandle: 'db-out', targetHandle: 'db-in' }],
    }
    await h.store.saveService(serviceFlow as never, 'session-1', { force: true })

    // 修复前：hasDbInLine 固定走 getWorkflow → null → wf_db_query 永不注入
    const withDb = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'svc-flow-1', mode: 'mode2',
      node: agentNode('n-a1'),
    })
    expect(withDb).toContain('wf_db_query')
    // 服务无 db 连线 → 不注入
    const noLineFlow: WorkflowDocument = { ...serviceFlow, id: 'svc-flow-2', lines: [] }
    await h.store.saveService(noLineFlow as never, 'session-1', { force: true })
    const withoutDb = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'svc-flow-2', mode: 'mode2',
      node: agentNode('n-a1'),
    })
    expect(withoutDb).not.toContain('wf_db_query')
  })

  it('全局关闭工具：组合勾选亦被剔除（父代理不可用 → 子代理不得携带，双保险第二层）', async () => {
    const h = await makeHarness()
    await saveCombo(h, 'combo-c1', ['read', 'write', 'wf_ask_user'], ['srv1'])
    const tools = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1'),
      disabledTools: new Set(['write', 'mcp__srv1__a']),
    })
    expect(tools).toContain('read')
    expect(tools).toContain('wf_ask_user')
    expect(tools).toContain('mcp__srv1__b')
    expect(tools).not.toContain('write')
    expect(tools).not.toContain('mcp__srv1__a')
  })

  it('全局关闭工具：db-in 注入的 wf_db_query 同样被剔除', async () => {
    const h = await makeHarness()
    await saveCombo(h, 'combo-c1', ['read'])
    await h.store.saveWorkflow({
      id: 'flow-1', sessionId: 'session-1', mode: 'mode1', name: 'f', description: '', revision: 1,
      nodes: [
        { id: 'n-db', kind: 'database', position: { x: 0, y: 0 }, data: { label: '库', description: '', dbType: 'local', dbKind: 'sqlite', localPath: '' } },
        agentNode('n-a1'),
      ],
      lines: [{ id: 'l-db', source: 'n-db', target: 'n-a1', sourceHandle: 'db-out', targetHandle: 'db-in' }],
    }, 'session-1', { force: true })
    const tools = await resolveAgentTools({
      store: h.store, toolsView: h.toolsView, sessionId: 'session-1', flowId: 'flow-1',
      node: agentNode('n-a1'),
      disabledTools: new Set(['wf_db_query']),
    })
    expect(tools).not.toContain('wf_db_query')
    expect(tools).toContain('read')
  })
})

// ---------------------------------------------------------------------------
// ensureNodeChild / startNodeTask
// ---------------------------------------------------------------------------

describe('NodeAgentRunner 创建/复用/派发', () => {
  it('首次创建：startActivation 顶层 spec（provider 首选/任务块首条注入/无 request 包装/白名单由 host 自装/agentOptions）+ 护栏登记', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read', 'wf_ask_user'], mcpServers: [] })
    const result = await h.runner.startNodeTask(taskInput({ thinking: 'high' }))

    expect(result).toEqual({ childId: 'child-1', created: true })
    expect(h.subagents.started).toHaveLength(1)
    const spec = h.subagents.started[0]
    expect(spec.provider).toBe('spawn') // 首选序（零父上下文，避免父编排/上下文泄露）
    expect(spec.label).toBe('节点n-a1')
    expect(spec.prompt).toEqual([{ type: 'text', text: '任务块' }]) // 顶层首条消息=完整任务块
    expect(spec).not.toHaveProperty('request') // request 包装层消失
    expect(spec).not.toHaveProperty('toolFilter') // 白名单不进请求，由 host 在 agent/created 窗口自装
    expect(spec.agentOptions).toEqual({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })
    expect(h.react.setLimit).toHaveBeenCalledWith('child-1', 7)
  })

  it('provider 不支持 agentOptions 能力位 → 不下发该参数并记录诊断（节点创建不硬失败）', async () => {
    // 官方 rc.3：startActivation → assertCapabilities（index.ts:275-281,666-682）会以
    // UNSUPPORTED_CAPABILITY 拒绝带 agentOptions 的请求（外部后端 NO_START_CAPABILITIES）。
    const h = await makeHarness()
    h.subagents.providerCapabilities = { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })

    const result = await h.runner.startNodeTask(taskInput())

    expect(result).toEqual({ childId: 'child-1', created: true })
    expect(h.subagents.started[0]).not.toHaveProperty('agentOptions')
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('agentOptions'))
  })

  it('签名一致复用：不重建；签名变化（rolePrompt）→ 重建且旧 child 上报 + 尽力中断', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    const first = await h.runner.ensureNodeChild(taskInput())
    const reused = await h.runner.ensureNodeChild(taskInput())
    expect(reused).toEqual({ childId: first.childId, created: false })
    expect(h.subagents.started).toHaveLength(1)
    expect(h.subagents.interrupts).toHaveLength(0)

    const rebuilt = await h.runner.ensureNodeChild(taskInput({ node: agentNode('n-a1', { systemPrompt: '新任务' }) }))
    // 行为变化（2026.10）：签名变化重建时额外上报被替换的旧 childId——编排器据此把旧
    // child 退役，使其迟到 subagent/end 不再覆写同一节点的状态（旧行为：无声替换，
    // 旧 child 的产出会张冠李戴）。create/reuse 两条路径的 created 语义不变。
    expect(rebuilt).toEqual({ childId: 'child-2', created: true, replacedChildId: 'child-1' })
    expect(h.subagents.started).toHaveLength(2)
    // 旧子代理被尽力中断（保留会话；authority 仅 {kind:'user'}，sessionId 不再进 authority）
    await vi.waitFor(() => {
      expect(h.subagents.interrupts).toEqual([
        { childId: 'child-1', authority: { kind: 'user' } },
      ])
    }, { timeout: 5000 })
  })

  it('复用路径（签名一致）不触发中断：只有重建才中断旧 child', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    await h.runner.ensureNodeChild(taskInput())
    await h.runner.ensureNodeChild(taskInput())
    await h.runner.ensureNodeChild(taskInput())
    expect(h.subagents.started).toHaveLength(1)
    expect(h.subagents.interrupts).toHaveLength(0)
  })

  it('白名单装配不在请求中（无论空否，均由 host 在 agent/created 窗口自装 restrict）', async () => {
    const h = await makeHarness()
    await h.runner.ensureNodeChild(taskInput({ node: agentNode('n-a1', { presetId: '' }) }))
    expect(h.subagents.started[0]).not.toHaveProperty('toolFilter')
  })

  it('父代理缺失 / subagents 缺失 / provider 不可用 → 明确报错', async () => {
    const h = await makeHarness()
    h.agents.parents.clear()
    await expect(h.runner.ensureNodeChild(taskInput())).rejects.toThrow(/Agent 未激活|Agent 服务不可用/)

    const h2 = await makeHarness()
    const runner2 = new NodeAgentRunner({
      store: h2.store,
      agents: () => null,
      subagents: () => new FakeSubagents(),
      toolsView: h2.toolsView,
      ...fakeMemberDeps(),
      react: h2.react as unknown as ReactGuardBridge,
      modelSelection: h2.modelSelection as unknown as ModelSelectionSetup,
      promptSetup: h2.promptSetup as unknown as ChildPromptSetup,
    })
    await expect(runner2.ensureNodeChild(taskInput())).rejects.toThrow(/Agent 服务不可用/)

    const h3 = await makeHarness()
    await h3.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    h3.subagents.providers = []
    await expect(h3.runner.ensureNodeChild(taskInput())).rejects.toThrow(/没有可用的子代理 provider/)
  })

  it('startNodeTask 复用派发：走 sendMessage（相邻 Agent 通道，signal 透传），立即返回', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    const signal = new AbortController().signal
    await h.runner.startNodeTask(taskInput({ signal }))
    const result = await h.runner.startNodeTask(taskInput({ signal, blocks: blocks('第二轮') }))

    expect(result).toEqual({ childId: 'child-1', created: false })
    expect(h.subagents.dispatches).toHaveLength(1)
    const dispatch = h.subagents.dispatches[0]
    expect(dispatch.targetId).toBe('child-1')
    expect(dispatch.sender).toEqual({ id: 'session-1' })
    expect(dispatch.content).toEqual([{ type: 'text', text: '第二轮' }])
    expect(dispatch.signal).toBe(signal)
  })

  it('复用路径：setLimit 先于派发（软截停上限按次覆盖立即生效）', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    await h.runner.startNodeTask(taskInput()) // 首次创建
    h.react.setLimit.mockClear()
    const order: string[] = []
    const setLimitSpy = vi.fn((_childId: string, limit: number | undefined) => order.push(`setLimit:${limit}`))
    h.react.setLimit = setLimitSpy
    h.subagents.onDispatch = () => order.push('dispatch')
    // 第二轮复用并按次覆盖 limit：修复前 setLimit 在派发（await）之后执行，
    // 新回合第一步 pre-step 会读到旧上限；修复后必须先在派发前登记
    await h.runner.startNodeTask(taskInput({ iterationLimit: 3, blocks: blocks('第二轮') }))
    expect(h.react.setLimit).toHaveBeenCalledWith('child-1', 3)
    expect(order).toEqual(['setLimit:3', 'dispatch'])
  })

  it('创建后挂接模型选择（经 child agent ctx）+ 复用派发后刷新护栏上限', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    const childCtx = { marker: 'ctx' }
    h.agents.children.set('child-1', { id: 'child-1', ctx: childCtx })

    await h.runner.startNodeTask(taskInput({ thinking: 'high' }))
    expect(h.modelSelection.attach).toHaveBeenCalledWith(childCtx, {
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    })
    // 新核：必须在派发前经官方 agent.model.select() 提交（否则下一回合会撞步进一致性断言）
    expect(h.modelSelection.applyTo).toHaveBeenCalledWith(expect.objectContaining({ id: 'child-1', ctx: childCtx }))
    expect(h.react.setLimit).toHaveBeenCalledWith('child-1', 7)
  })

  it('创建参数携带节点配置的 reasoningEffort：首步即按节点强度（不等第二步）', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })

    await h.runner.startNodeTask(taskInput({ node: agentNode('n-a1', { reasoning: 'low' }) }))

    // 官方 resolveChildAgentOptions 会把 requested.reasoningEffort 纳入子代理首条请求的选择；
    // 缺失时子代理继承父会话 effort（或 adapter default），与节点配置不一致即触发 Issue #27。
    expect(h.subagents.started[0]?.agentOptions).toEqual({
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'low',
    })
  })

  it('未配置思考强度：创建参数不携带 reasoningEffort（沿用官方继承/模型默认语义）', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })

    await h.runner.startNodeTask(taskInput())

    expect(h.subagents.started[0]?.agentOptions).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
  })

  it('节点只配置 reasoning：以官方当前路由为基准，只改强度（provider/model 留空不写空串）', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    const childCtx = { marker: 'ctx' }
    h.agents.children.set('child-1', { id: 'child-1', ctx: childCtx })
    h.modelSelection.currentOf.mockReturnValue({ provider: 'parent-provider', model: 'parent-model', reasoningEffort: 'high' })

    await h.runner.startNodeTask(taskInput({ node: agentNode('n-a1', { provider: '', model: '', reasoning: 'low' }) }))

    expect(h.modelSelection.attach).toHaveBeenCalledWith(childCtx, {
      provider: 'parent-provider',
      model: 'parent-model',
      reasoningEffort: 'low',
    })
    expect(h.modelSelection.applyTo).toHaveBeenCalledWith(expect.objectContaining({ id: 'child-1' }))
  })

  it('节点未配置模型/强度：不写 selection（保持官方继承路由，不产生空路由）', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    h.agents.children.set('child-1', { id: 'child-1', ctx: { marker: 'ctx' } })

    await h.runner.startNodeTask(taskInput({ node: agentNode('n-a1', { provider: '', model: '' }) }))

    expect(h.modelSelection.attach).not.toHaveBeenCalled()
    expect(h.modelSelection.applyTo).not.toHaveBeenCalled()
  })

  it('复用路径：模型选择在派发之前提交（新回合步进准备即可读到节点值）', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    h.agents.children.set('child-1', { id: 'child-1', ctx: { marker: 'ctx' } })
    await h.runner.startNodeTask(taskInput({ thinking: 'low' })) // 首次创建

    const order: string[] = []
    h.modelSelection.applyTo.mockImplementation(() => {
      order.push('applyTo')
      return true
    })
    h.subagents.onDispatch = () => order.push('dispatch')
    await h.runner.startNodeTask(taskInput({ thinking: 'medium', blocks: blocks('第二轮') }))

    expect(order).toEqual(['applyTo', 'dispatch'])
  })

  it('interruptChild：官方 interrupt（仅 kind=user，无 parentSessionId）', async () => {
    const h = await makeHarness()
    await h.runner.interruptChild('child-9', 'session-1')
    expect(h.subagents.interrupts).toEqual([{ childId: 'child-9', authority: { kind: 'user' } }])
  })

  it('interruptChild：官方 interrupt 抛错时静默成功（中断尽力而为，不改写 NodeRunner 契约）', async () => {
    const h = await makeHarness()
    h.subagents.interrupt = () => {
      throw new Error('target not found')
    }
    await expect(h.runner.interruptChild('child-9', 'session-1')).resolves.toBeUndefined()
    expect(h.subagents.interrupts).toEqual([])
  })

  it('interruptChild：官方 interrupt 返回 rejected Promise 时同样静默成功', async () => {
    const h = await makeHarness()
    h.subagents.interrupt = () => Promise.reject(new Error('already stopped'))
    await expect(h.runner.interruptChild('child-9', 'session-1')).resolves.toBeUndefined()
  })

  it('interruptChild：宿主未提供 interrupt 能力时旁路（不抛错、不记录）', async () => {
    const h = await makeHarness()
    // 官方能力缺失旁路：interrupt 是可选能力（与 SubagentsServiceLike.interrupt? 同形）
    h.subagents.interrupt = undefined
    await expect(h.runner.interruptChild('child-9', 'session-1')).resolves.toBeUndefined()
    expect(h.subagents.interrupts).toEqual([])
  })

  it('consumeReactCapped 委托护栏桥；dispose 清理全部登记', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    await h.runner.ensureNodeChild(taskInput())
    h.react.consumeCapped.mockReturnValueOnce(true)
    expect(h.runner.consumeReactCapped('child-1')).toBe(true)
    h.runner.dispose()
    expect(h.react.drop).toHaveBeenCalledWith('child-1')
  })
})

// ---------------------------------------------------------------------------
// 可见性双保险贡献
// ---------------------------------------------------------------------------

describe('childVisibilityContribution（CHILD_AGENT_HIDDEN_TOOLS 双保险隐藏）', () => {
  it('tools.restrict 可用 → deny CHILD_AGENT_HIDDEN_TOOLS（含自主编排两工具）并返回 disposer', () => {
    const denies: unknown[] = []
    const disposed: unknown[] = []
    const fakeTools = {
      restrict: (filter: { deny?: string[] }) => {
        denies.push(filter)
        return () => disposed.push('disposed')
      },
    }
    const contribution = childVisibilityContribution()
    const childCtx = { get: (name: string) => (name === 'tools' ? fakeTools : undefined) }
    const disposer = contribution(childCtx)
    // 全量名单与协议常量同源：新增父代理专属工具时自动纳入 deny（历史 BUG：内联三工具漏改）
    expect(denies).toEqual([{ deny: [...CHILD_AGENT_HIDDEN_TOOLS] }])
    expect([...CHILD_AGENT_HIDDEN_TOOLS]).toContain('wf_org_catalog')
    expect([...CHILD_AGENT_HIDDEN_TOOLS]).toContain('wf_graph_patch')
      disposer()
    expect(disposed).toEqual(['disposed'])
  })

  it('全量名单被官方拒绝（含未注册工具）→ 退回三常驻工具名单，双保险不整体失效', () => {
    const denies: Array<{ deny?: string[] }> = []
    const fakeTools = {
      restrict: (filter: { deny?: string[] }) => {
        denies.push(filter)
        if ((filter.deny ?? []).some((name) => name === 'wf_org_catalog' || name === 'wf_graph_patch')) {
          throw new Error('unknown global tool')
        }
        return () => {}
      },
    }
    const contribution = childVisibilityContribution()
    const disposer = contribution({ get: (name: string) => (name === 'tools' ? fakeTools : undefined) })
    expect(denies).toEqual([
      { deny: [...CHILD_AGENT_HIDDEN_TOOLS] },
      { deny: ['wf_run_node', 'wf_run_node_wait', 'wf_finish'] },
    ])
    expect(typeof disposer).toBe('function')
  })

  it('tools 缺失/两次 restrict 都抛错 → 返回 no-op（白名单仍兜底）', () => {
    const contribution = childVisibilityContribution()
    expect(contribution({ get: () => undefined })()).toBeUndefined()
    const throwingTools = { restrict: () => { throw new Error('unknown tool') } }
    expect(() => contribution({ get: () => throwingTools })()).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// DSH 0.1.2 子代理 seam（rc.1 SubagentRuntime 使用面）
// ---------------------------------------------------------------------------
// 取证（0.1.2-rc.1 类型）：rc.2 的 list()/followup/registerContinuableSetup 移除；
// 改 getProvider 按名探测、sendMessage/queuePrompt 相邻投递、interrupt(target, authority)。
// 每子代理作用域装配由宿主在 agent/created 创建窗口内安装到 childCtx（runner 只负责创建）。

/** rc1 面子代理服务 fake（getProvider 探测 / 顶层 startActivation / sendMessage / interrupt）。 */
class Rc1FakeSubagents implements SubagentsServiceLike {
  providers: Record<string, unknown> = { spawn: fakeProvider('spawn'), fork: fakeProvider('fork'), acp: fakeProvider('acp') }
  started: SubagentActivationSpecLike[] = []
  sent: Array<{ sender: unknown; targetId: string; content: unknown[]; signal?: AbortSignal }> = []
  interrupts: Array<{ childId: string; authority: { kind: 'user' } }> = []
  /** 创建成功后回调（模拟官方 provider 发布 child agent → agents.get(childId) 可达）。 */
  onStart?: (childId: string) => void
  private seq = 0

  getProvider(name: string): unknown {
    return this.providers[name]
  }
  async startActivation(spec: SubagentActivationSpecLike): Promise<{ childId: string }> {
    this.started.push(spec)
    this.seq += 1
    const childId = `rc1-${this.seq}`
    this.onStart?.(childId)
    return { childId }
  }
  async sendMessage(sender: unknown, targetId: string, content: Array<{ type: 'text'; text: string }>, options: { signal?: AbortSignal }): Promise<unknown> {
    this.sent.push({ sender, targetId, content, signal: options.signal })
    return `mid-${targetId}`
  }
  interrupt(childId: string, authority: { kind: 'user' }): void {
    this.interrupts.push({ childId, authority })
  }
}

/**
 * 「无 startActivation」的旧宿主 fake：仅 startContinuable（已移除）+ queuePrompt + interrupt。
 * 用于验证「仅有旧创建方法被判定不支持创建」「无 sendMessage 时投递明确报错」两条 rc.3 行为。
 */
class Rc1QueueOnlySubagents implements SubagentsServiceLike {
  providers: Record<string, unknown> = { spawn: fakeProvider('spawn') }
  started: SubagentContinuableSpecLike[] = []
  queued: Array<{ parent: unknown; childId: string; content: unknown[]; source: unknown; signal?: AbortSignal }> = []
  interrupts: Array<{ childId: string; authority: { kind: 'user' } }> = []
  onStart?: (childId: string) => void
  private seq = 0

  getProvider(name: string): unknown {
    return this.providers[name]
  }
  async startContinuable(spec: SubagentContinuableSpecLike): Promise<{ childId: string }> {
    this.started.push(spec)
    this.seq += 1
    const childId = `rc1-${this.seq}`
    this.onStart?.(childId)
    return { childId }
  }
  async queuePrompt(parent: unknown, childId: string, content: Array<{ type: 'text'; text: string }>, source?: unknown, signal?: AbortSignal): Promise<unknown> {
    this.queued.push({ parent, childId, content, source, signal })
    return `mid-${childId}`
  }
  interrupt(childId: string, authority: { kind: 'user' }): void {
    this.interrupts.push({ childId, authority })
  }
}

/**
 * 0.2.1+ 面子代理服务 fake：公开面只有 startActivation（startContinuable 已移除）。
 * 用于锁定新宿主的统一激活入口与请求形状。
 */
class ActivationFakeSubagents implements SubagentsServiceLike {
  providers: Record<string, unknown> = { spawn: fakeProvider('spawn'), fork: fakeProvider('fork') }
  activations: SubagentActivationSpecLike[] = []
  sent: Array<{ sender: unknown; targetId: string; content: unknown[]; signal?: AbortSignal }> = []
  interrupts: Array<{ childId: string; authority: { kind: 'user' } }> = []
  onStart?: (childId: string) => void
  private seq = 0

  getProvider(name: string): unknown {
    return this.providers[name]
  }
  async startActivation(spec: SubagentActivationSpecLike): Promise<{ childId: string; messageId: string }> {
    // 对齐宿主身份校验，防止错误嵌套的 request 被宽松 fake 接受。
    expect((spec.parent as { id: string }).id).toBe('session-1')
    this.activations.push(spec)
    this.seq += 1
    const childId = `activation-${this.seq}`
    this.onStart?.(childId)
    return { childId, messageId: `message-${childId}` }
  }
  async sendMessage(sender: unknown, targetId: string, content: Array<{ type: 'text'; text: string }>, options: { signal?: AbortSignal }): Promise<unknown> {
    this.sent.push({ sender, targetId, content, signal: options.signal })
    return `message-${targetId}`
  }
  interrupt(childId: string, authority: { kind: 'user' }): void {
    this.interrupts.push({ childId, authority })
  }
}

describe('DSH 0.1.2 子代理 seam（getProvider 探测 / childSetup 安装 / sendMessage 复用派发 / interrupt）', () => {
  it('detectSubagentProvider：getProvider 按名探测命中首选；缺失回退 list()', () => {
    const rc1 = new Rc1FakeSubagents()
    expect(detectSubagentProvider(rc1)).toBe('spawn') // spawn 注册 → 首选
    delete rc1.providers.spawn
    expect(detectSubagentProvider(rc1)).toBe('fork')
    rc1.providers = {}
    expect(detectSubagentProvider(rc1)).toBeNull()
    // 旧面 fake（仅 list）回退 list() 清单
    const legacy = new FakeSubagents()
    legacy.providers = ['acp', 'fork']
    expect(detectSubagentProvider(legacy)).toBe('fork')
  })

  it('创建：startActivation(provider=spawn)（getProvider 探测）返回 created=true；装配由 host 的 agent/created 负责', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    // 0.3.0 面 subagents：startActivation 即发布 child agent（带 ctx）
    const rc1 = new Rc1FakeSubagents()
    rc1.onStart = (childId) => { h.agents.children.set(childId, { id: childId, ctx: { tag: `ctx-${childId}` } }) }
    // 每子代理作用域装配（角色提示词/工具可见性/模型选择/软截停）不由 runner 在创建后安装，
    // 而是由 host 层监听 agent/created 在创建窗口内安装（见 visual-workflow-host.ts）；
    // runner 只负责创建。
    const runner = new NodeAgentRunner({
      store: h.store,
      agents: () => h.agents,
      subagents: () => rc1,
      toolsView: h.toolsView,
      ...fakeMemberDeps(),
      react: h.react as unknown as ReactGuardBridge,
      modelSelection: h.modelSelection as unknown as ModelSelectionSetup,
      promptSetup: h.promptSetup as unknown as ChildPromptSetup,
    })
    const result = await runner.startNodeTask(taskInput())
    expect(result).toEqual({ childId: 'rc1-1', created: true })
    expect(rc1.started).toHaveLength(1)
    expect(rc1.started[0].provider).toBe('spawn') // getProvider 探测，而非 list()
    runner.dispose()
  })

  it('复用派发走 sendMessage（live 父 Agent → direct child），不再调 followup', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    const rc1 = new Rc1FakeSubagents()
    rc1.onStart = (childId) => { h.agents.children.set(childId, { id: childId, ctx: { tag: `ctx-${childId}` } }) }
    const runner = new NodeAgentRunner({
      store: h.store,
      agents: () => h.agents,
      subagents: () => rc1,
      toolsView: h.toolsView,
      ...fakeMemberDeps(),
      react: h.react as unknown as ReactGuardBridge,
      modelSelection: h.modelSelection as unknown as ModelSelectionSetup,
      promptSetup: h.promptSetup as unknown as ChildPromptSetup,
    })
    const signal = new AbortController().signal
    await runner.startNodeTask(taskInput({ signal }))
    const result = await runner.startNodeTask(taskInput({ signal, blocks: blocks('第二轮') }))
    expect(result).toEqual({ childId: 'rc1-1', created: false })
    expect(rc1.sent).toHaveLength(1)
    expect(rc1.sent[0].targetId).toBe('rc1-1')
    expect(rc1.sent[0].sender).toEqual({ id: 'session-1' }) // sender = live 父 Agent
    expect(rc1.sent[0].content).toEqual([{ type: 'text', text: '第二轮' }])
    expect(rc1.sent[0].signal).toBe(signal)
    expect((rc1 as unknown as { followups?: unknown }).followups).toBeUndefined()
    runner.dispose()
  })

  it('仅含已移除创建方法（startContinuable）的旧宿主 → 创建明确报错；无 queuePrompt 兜底', async () => {
    const h = await makeHarness()
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    // 旧宿主仅提供 startContinuable/queuePrompt（无 startActivation）：rc.3 公开面已移除，不降级
    const queueOnly = new Rc1QueueOnlySubagents()
    const runner = new NodeAgentRunner({
      store: h.store,
      agents: () => h.agents,
      subagents: () => queueOnly,
      toolsView: h.toolsView,
      ...fakeMemberDeps(),
      react: h.react as unknown as ReactGuardBridge,
      modelSelection: h.modelSelection as unknown as ModelSelectionSetup,
      promptSetup: h.promptSetup as unknown as ChildPromptSetup,
    })
    await expect(runner.startNodeTask(taskInput())).rejects.toThrow(/缺少 startActivation/)
    expect(queueOnly.started).toHaveLength(0) // startContinuable 不再被调用
    expect(queueOnly.queued).toHaveLength(0) // queuePrompt 不再作为创建/投递兜底
    runner.dispose()
  })
})

// ---------------------------------------------------------------------------
// CordisToolsView：preset standing scope 经 acquireScope 租约取用
// ---------------------------------------------------------------------------
// 【0.1.7-rc.1】官方 agentPresets 移除 standingKeyFor，唯一通道是
// acquireScope(id?) → { key } & AsyncDisposable（引用租约，读完必须释放）。
// 这些用例锁定：取用路径、租约释放（不泄漏引用计数）、能力缺失/失败时的降级。

/** `Symbol.asyncDispose` 运行时取值（host program lib 为 es2022，不含 esnext.disposable）。 */
const ASYNC_DISPOSE = (Symbol as unknown as { asyncDispose: symbol }).asyncDispose

/** 构造 CordisToolsView 所需的最小 ctx fake。 */
function toolsViewCtx(services: Record<string, unknown>): never {
  return { get: (name: string) => services[name] } as never
}

describe('CordisToolsView / preset standing scope（acquireScope 租约）', () => {
  it('presetToolNames：取租约 → getAll(key) → 释放租约', async () => {
    const presetKey = { preset: 'standard' }
    let released = 0
    const view = new CordisToolsView(toolsViewCtx({
      tools: { getAll: (scope?: unknown) => (scope === presetKey ? [{ name: 'read' }, { name: 'write' }] : []) },
      agentPresets: {
        list: async () => [{ id: 'standard' }],
        acquireScope: async () => ({ key: presetKey, [ASYNC_DISPOSE]: async () => { released += 1 } }),
      },
    }))

    expect(await view.presetToolNames('standard')).toEqual(['read', 'write'])
    expect(released).toBe(1)
  })

  it('acquireScope 缺失（0.1.5 旧宿主）：能力守卫判为不可用 → presetToolNames 返回 null', async () => {
    const view = new CordisToolsView(toolsViewCtx({
      tools: { getAll: () => [{ name: 'read' }] },
      agentPresets: { list: async () => [{ id: 'standard' }], standingKeyFor: async () => ({}) },
    }))

    expect(await view.presetToolNames('standard')).toBeNull()
  })

  it('acquireScope 抛错：返回 null 不抛（降级为「无 preset 白名单」）', async () => {
    const view = new CordisToolsView(toolsViewCtx({
      tools: { getAll: () => [{ name: 'read' }] },
      agentPresets: {
        list: async () => [{ id: 'standard' }],
        acquireScope: async () => { throw new Error('preset 未激活') },
      },
    }))

    expect(await view.presetToolNames('standard')).toBeNull()
  })

  it('租约缺 key：返回 null，且租约仍被释放（不泄漏引用计数）', async () => {
    let released = 0
    const view = new CordisToolsView(toolsViewCtx({
      tools: { getAll: () => [{ name: 'read' }] },
      agentPresets: {
        list: async () => [{ id: 'standard' }],
        acquireScope: async () => ({ [ASYNC_DISPOSE]: async () => { released += 1 } }),
      },
    }))

    expect(await view.presetToolNames('standard')).toBeNull()
    expect(released).toBe(1)
  })

  it('visibleToolNames：并入全局层与各 preset standing scope，且每个租约都被释放', async () => {
    const scopeA = { preset: 'a' }
    const scopeB = { preset: 'b' }
    let released = 0
    const view = new CordisToolsView(toolsViewCtx({
      tools: {
        getAll: (scope?: unknown) => {
          if (scope === undefined) return [{ name: 'glob' }]
          if (scope === scopeA) return [{ name: 'read' }]
          if (scope === scopeB) return [{ name: 'write' }]
          return []
        },
      },
      agentPresets: {
        list: async () => [{ id: 'a' }, { id: 'b' }],
        acquireScope: async (id?: string) => ({
          key: id === 'a' ? scopeA : scopeB,
          [ASYNC_DISPOSE]: async () => { released += 1 },
        }),
      },
    }))

    expect((await view.visibleToolNames()).sort()).toEqual(['glob', 'read', 'write'])
    expect(released).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// DSH 0.3.0 工具/根 Agent 读取 seam（getAll / list）
// ---------------------------------------------------------------------------
// 官方 rc.3：ToolsService.schemas/definitions/resolve/executable 全移除，读已注册工具改
// getAll(scope)；AgentRegistry.roots() 已移除，存活根改 list()。以下用例的 fake **仅**
// 提供新面，旧面缺失即应读到工具——当前实现仍读 schemas/roots，故红灯。

describe('CordisToolsView / DSH 0.3.0 getAll + list seam', () => {
  it('visibleToolNames：fake 仅提供 getAll 时读到全局层工具名（schemas 缺席）', async () => {
    const view = new CordisToolsView(toolsViewCtx({
      tools: { getAll: (scope?: unknown) => (scope === undefined ? [{ name: 'glob' }] : []) },
    }))
    expect(await view.visibleToolNames()).toEqual(['glob'])
  })

  it('agentToolNamesSync：用 getAll(scope)，scope 为 agents.get(sessionId) 同一对象（非 agent.ctx）', () => {
    const parent = { id: 'session-1', ctx: { marker: 'ctx' } }
    const scopes: unknown[] = []
    const view = new CordisToolsView(toolsViewCtx({
      tools: {
        getAll: (scope?: unknown) => {
          scopes.push(scope)
          return scope === parent ? [{ name: 'team_tool' }] : []
        },
      },
      agents: { get: (id: string) => (id === 'session-1' ? parent : undefined) },
    }))
    expect(view.agentToolNamesSync('session-1')).toEqual(['team_tool'])
    expect(scopes).toContain(parent)
    expect(scopes).not.toContain(parent.ctx)
  })

  it('presetToolNames：用 getAll(lease.key) 且读后释放租约', async () => {
    const presetKey = { preset: 'standard' }
    let released = 0
    const scopes: unknown[] = []
    const view = new CordisToolsView(toolsViewCtx({
      tools: {
        getAll: (scope?: unknown) => {
          scopes.push(scope)
          return scope === presetKey ? [{ name: 'read' }] : []
        },
      },
      agentPresets: {
        list: async () => [],
        acquireScope: async () => ({ key: presetKey, [ASYNC_DISPOSE]: async () => { released += 1 } }),
      },
    }))
    expect(await view.presetToolNames('standard')).toEqual(['read'])
    expect(scopes).toContain(presetKey)
    expect(released).toBe(1)
  })

  it('visibleToolNames：用 agents.list() 枚举存活根（无 roots）', async () => {
    const rootA = { id: 'root-a' }
    const rootB = { id: 'root-b' }
    const scopes: unknown[] = []
    const view = new CordisToolsView(toolsViewCtx({
      tools: {
        getAll: (scope?: unknown) => {
          scopes.push(scope)
          if (scope === rootA) return [{ name: 'tool_a' }]
          if (scope === rootB) return [{ name: 'tool_b' }]
          return []
        },
      },
      agents: { get: () => undefined, list: () => [rootA, rootB] },
    }))
    expect((await view.visibleToolNames()).sort()).toEqual(['tool_a', 'tool_b'])
    expect(scopes).toContain(rootA)
    expect(scopes).toContain(rootB)
  })
})

// ---------------------------------------------------------------------------
// Team 成员路径：成员 childId 的登记与释放 / 官方不可用时的降级
// ---------------------------------------------------------------------------
// 为什么锁定此处：成员由官方 Team 创建（spawnTeammate），不经 ensureNodeChild，
// 因此其 childId 必须由本类显式登记——否则 dispose 时 drop 不到，护栏的 limits/cappedFlags
// 条目在宿主生命周期内只增不减（每子代理状态必须有释放条件与上界）。
// 官方 Team 不可用时成员必须降级为普通可延续子代理（同一登记语义、同一释放路径）。

describe('Team 成员路径：childId 登记、释放与降级', () => {
  /** 成员 harness：官方 Team 可用性与官方工具面可控。 */
  async function makeMemberHarness(options: { teams?: boolean; toolFace?: boolean } = {}): Promise<{
    runner: NodeAgentRunner
    subagents: FakeSubagents
    drop: ReturnType<typeof vi.fn>
    members: SubagentListEntryLike[]
  }> {
    const dir = await mkdtemp(join(tmpdir(), 'vw-runner-member-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const store = new FlowStore(dir)
    await store.init()
    // 成员节点的 presetId 指向真实组合：工具白名单解析需要组合存在（与普通节点路径同源）
    await store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    const subagents = new FakeSubagents()
    const agents = new FakeAgentsService()
    agents.parents.set('session-1', { id: 'session-1' })
    const react = { setLimit: vi.fn(), drop: vi.fn(), consumeCapped: vi.fn(() => false) }
    const members: SubagentListEntryLike[] = []
    let seq = 0
    // rc.3 Team 运行时面：subagents 原语（listDescendants 发现 / startActivation 创建 /
    // resolveName+sendMessage 投递 / capacityOf 名额）。
    const teams: TeamRuntimeLike = {
      rootOf: () => ({ id: 'session-1' }),
      capacityOf: () => ({ running: members.length, limit: 8 }),
      resolveName: async (_caller, name) => members.find((m) => m.name === name || m.label === name)?.id ?? name,
      listDescendants: async () => [...members],
      startActivation: async (spec) => {
        seq += 1
        members.push({ id: `member-child-${seq}`, kind: 'child', name: spec.name, label: spec.label, activity: 'inactive' })
        return { childId: `member-child-${seq}` }
      },
      sendMessage: async () => 'msg-1',
      interrupt: () => {},
    }
    const toolsView = new FakeToolsView()
    // 官方 Team 工具面：判据要求父代理 scope 可见 spawn_teammate（官方工具与策略在成员 scope 注册）
    toolsView.agentTools = options.toolFace === false
      ? ['read', 'write', 'edit']
      : ['read', 'write', 'edit', 'spawn_teammate', 'send_message']
    const runner = new NodeAgentRunner({
      store,
      agents: () => agents,
      subagents: () => subagents,
      teams: () => ((options.teams ?? true) ? teams : null),
      teamMemberLimit: 8,
      toolsView,
      toolFilter: createChildToolFilterSetup(),
      react: react as unknown as ReactGuardBridge,
      modelSelection: createModelSelectionSetup(),
      promptSetup: createChildPromptSetup(),
    })
    return { runner, subagents, drop: react.drop, members }
  }

  function memberTaskInput(nodeId: string, extra: Partial<NodeStartInput> = {}): NodeStartInput {
    return {
      sessionId: 'session-1',
      flowId: 'flow-1',
      mode: 'mode1',
      node: agentNode(nodeId),
      blocks: blocks('任务1'),
      teamMember: true,
      signal: new AbortController().signal,
      ...extra,
    }
  }

  it('成员路径：官方 teammate 创建成功，childId 登记且 dispose 释放', async () => {
    const h = await makeMemberHarness()
    const started = await h.runner.startNodeTask(memberTaskInput('n-m1'))

    expect(started).toEqual({ childId: 'member-child-1', created: true })
    // 两条路径互斥：官方成员路径不得同时触发普通子代理创建
    expect(h.subagents.started).toHaveLength(0)

    h.runner.dispose()
    expect(h.drop).toHaveBeenCalledWith('member-child-1')
  })

  it('成员复用：已存在同名成员时改派消息，created=false 且不重复创建', async () => {
    const h = await makeMemberHarness()
    await h.runner.startNodeTask(memberTaskInput('n-m1'))
    const again = await h.runner.startNodeTask(memberTaskInput('n-m1'))

    expect(again).toEqual({ childId: 'member-child-1', created: false })
    expect(h.members).toHaveLength(1)
  })

  it('降级：官方 Team 服务不可用时走普通可延续子代理路径', async () => {
    const h = await makeMemberHarness({ teams: false })
    const started = await h.runner.startNodeTask(memberTaskInput('n-m1'))

    expect(started.created).toBe(true)
    expect(h.subagents.started).toHaveLength(1)
  })

  it('降级：官方 Team 工具面未下发（只挂领域服务）时同样走普通子代理路径', async () => {
    const h = await makeMemberHarness({ toolFace: false })
    const started = await h.runner.startNodeTask(memberTaskInput('n-m1'))

    expect(started.created).toBe(true)
    expect(h.subagents.started).toHaveLength(1)
  })

  it('teamMember 缺省：普通节点永不进入官方成员路径', async () => {
    const h = await makeMemberHarness()
    const started = await h.runner.startNodeTask(memberTaskInput('n-m1', { teamMember: undefined }))

    expect(started.created).toBe(true)
    expect(h.subagents.started).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// DSH 0.2.1 子代理 seam（startActivation 统一激活入口）
// ---------------------------------------------------------------------------
// 取证（0.2.1-rc.2 dsh-subagent types）：startActivation(spec) 必填 delivery；
// prompt/parent/agentOptions 直接放在 spec 顶层，不嵌套 request。
// 插件只消费 prompt/parent/agentOptions；工具白名单由 host 在 agent/created 窗口内自装 restrict。

describe('DSH 0.2.1 子代理 seam（startActivation）', () => {
  it('仅 startActivation 可用时走统一激活入口：delivery=parent，顶层 spec 不传 toolFilter', async () => {
    const h = await makeHarness(new ActivationFakeSubagents())
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read', 'wf_ask_user'], mcpServers: [] })
    h.subagents.onStart = (childId) => {
      h.agents.children.set(childId, { id: childId, ctx: { tag: `ctx-${childId}` } })
    }

    const started = await h.runner.startNodeTask(taskInput())

    expect(started).toEqual({ childId: 'activation-1', created: true })
    expect(h.subagents.activations).toHaveLength(1)
    const spec = h.subagents.activations[0]
    expect(spec.provider).toBe('spawn')
    expect(spec.label).toBe('节点n-a1')
    expect(spec.delivery).toBe('parent')
    expect(spec.prompt).toEqual(blocks())
    expect(spec.parent).toEqual({ id: 'session-1' })
    expect(spec.agentOptions).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect('request' in spec).toBe(false)
    expect(spec).not.toHaveProperty('toolFilter')
    expect(spec.signal).toBeInstanceOf(AbortSignal)
  })

  it('激活首步携带节点思考强度及单次覆盖值', async () => {
    const h = await makeHarness(new ActivationFakeSubagents())
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })

    await h.runner.startNodeTask(taskInput({
      node: agentNode('n-a1', { reasoning: 'low' }),
      thinking: 'high',
    }))

    expect(h.subagents.activations[0]?.agentOptions).toEqual({
      provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high',
    })
  })

  it('复用：0.2.1 面仍走 sendMessage 相邻派发（不重复创建）', async () => {
    const h = await makeHarness(new ActivationFakeSubagents())
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read', 'wf_ask_user'], mcpServers: [] })
    h.subagents.onStart = (childId) => {
      h.agents.children.set(childId, { id: childId, ctx: { tag: `ctx-${childId}` } })
    }
    await h.runner.startNodeTask(taskInput())
    const again = await h.runner.startNodeTask(taskInput())

    expect(again).toEqual({ childId: 'activation-1', created: false })
    expect(h.subagents.activations).toHaveLength(1)
    expect(h.subagents.sent).toHaveLength(1)
    expect(h.subagents.sent[0]?.targetId).toBe('activation-1')
  })

  it('subagentsServiceLike：0.2.1 面（仅 startActivation）仍被判定为可用', () => {
    const service = new ActivationFakeSubagents()
    const ctx = { get: (name: string) => (name === 'subagents' ? service : undefined) } as unknown as Parameters<typeof subagentsServiceLike>[0]
    expect(subagentsServiceLike(ctx)).toBe(service)
  })

  it('创建入口缺失 → 明确报错（不静默降级）', async () => {
    const incomplete: SubagentsServiceLike = {
      getProvider: () => ({}),
      sendMessage: async () => undefined,
      interrupt: () => {},
    }
    const h = await makeHarness(incomplete)
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })

    await expect(h.runner.startNodeTask(taskInput())).rejects.toThrow('startActivation')
  })
})

// ---------------------------------------------------------------------------
// DSH 0.3.0 子代理 seam（startActivation 顶层化 / interrupt authority 收敛 / 兜底删除）
// ---------------------------------------------------------------------------
// 官方 rc.3：SubagentActivationSpec 继承 SubagentStartRequest，prompt/parent/agentOptions
// 为顶层字段（UP/dsh-subagent/src/types.ts:37-54,152-199），无 request 包装层；
// interrupt authority 仅 {kind:'user'} | {kind:'ancestor',agent}（:89-91），无 parentSessionId；
// startContinuable/queuePrompt 公开面已全删。本组用例锁定 rc.3 顶层 spec / 收敛 authority /
// 兜底删除三项行为（红灯→绿灯已完成）。

/** rc.3 面：仅 startActivation（顶层 spec）+ sendMessage + interrupt + getProvider。 */
class Rc3ActivationFakeSubagents implements SubagentsServiceLike {
  providers: Record<string, unknown> = { spawn: fakeProvider('spawn'), fork: fakeProvider('fork') }
  activations: SubagentActivationSpecLike[] = []
  sent: Array<{ sender: unknown; targetId: string; content: unknown[] }> = []
  interrupts: Array<{ childId: string; authority: unknown }> = []
  onStart?: (childId: string) => void
  private seq = 0

  getProvider(name: string): unknown { return this.providers[name] }
  async startActivation(spec: SubagentActivationSpecLike): Promise<{ childId: string }> {
    this.activations.push(spec)
    this.seq += 1
    const childId = `rc3-${this.seq}`
    this.onStart?.(childId)
    return { childId }
  }
  async sendMessage(sender: unknown, targetId: string, content: unknown[]): Promise<void> {
    this.sent.push({ sender, targetId, content })
  }
  interrupt(childId: string, authority: unknown): void {
    this.interrupts.push({ childId, authority })
  }
}

describe('DSH 0.3.0 startActivation 顶层化 / interrupt / 兜底删除', () => {
  it('startActivation 以顶层 prompt/parent/agentOptions 传参，request 包装层消失', async () => {
    const rc3 = new Rc3ActivationFakeSubagents()
    const h = await makeHarness(rc3)
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    await h.runner.startNodeTask(taskInput())

    expect(rc3.activations).toHaveLength(1)
    const spec = rc3.activations[0]
    expect(spec).not.toHaveProperty('request')
    expect(spec.prompt).toEqual([{ type: 'text', text: '任务块' }])
    expect(spec.agentOptions).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(spec.delivery).toBe('parent')
  })

  it('startActivation 的 parent 为 agents.get(sessionId) 同一 live Agent 对象（UNAUTHORIZED 强校验）', async () => {
    const rc3 = new Rc3ActivationFakeSubagents()
    const h = await makeHarness(rc3)
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    await h.runner.startNodeTask(taskInput())
    const liveParent = h.agents.parents.get('session-1')
    expect(rc3.activations[0].parent).toBe(liveParent)
  })

  it('仅有 startContinuable 的旧宿主被判定不支持创建（明确报缺少 startActivation）', async () => {
    const legacy: SubagentsServiceLike = {
      getProvider: () => ({}),
      startContinuable: async () => ({ childId: 'legacy-1' }),
      sendMessage: async () => undefined,
      interrupt: () => {},
    }
    const h = await makeHarness(legacy)
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    await expect(h.runner.startNodeTask(taskInput())).rejects.toThrow(/startActivation/)
  })

  it("interruptChild 只传 {kind:'user'}，无 parentSessionId", async () => {
    const rc3 = new Rc3ActivationFakeSubagents()
    const h = await makeHarness(rc3)
    await h.runner.interruptChild('child-9', 'session-1')
    expect(rc3.interrupts).toEqual([{ childId: 'child-9', authority: { kind: 'user' } }])
  })

  it('deliverReuse 仅 sendMessage 即可派发（queuePrompt 缺席不报错）', async () => {
    const rc3 = new Rc3ActivationFakeSubagents()
    const h = await makeHarness(rc3)
    rc3.onStart = (childId) => { h.agents.children.set(childId, { id: childId, ctx: {} }) }
    await h.store.saveToolCombo({ id: 'combo-c1', name: 'c1', tools: ['read'], mcpServers: [] })
    await h.runner.startNodeTask(taskInput())
    await h.runner.startNodeTask(taskInput({ blocks: blocks('第二轮') }))
    expect(rc3.sent).toHaveLength(1)
    expect(rc3.sent[0].content).toEqual([{ type: 'text', text: '第二轮' }])
  })
})

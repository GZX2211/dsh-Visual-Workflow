// tests/host/agent/member-launcher.test.ts
//
// Team 成员启动器单测（DSH 0.3.0 rc.3，subagents 原语路径）：
//   - available 判据：Team 运行时面 / 根 Agent / provider / 工具面 任一缺失即不可用；
//   - 创建路径：startActivation 顶层 spec（name/label/parent live/prompt），
//     成员级组成（角色提示词 / 模型选择 / 工具白名单）在创建窗口内生效；
//   - 复用路径：resolveName → targetId + sendMessage 派发；
//   - 失败路径：failed/provisioning、名额（capacityOf）、签名变化告警；
//   - 状态读源：listDescendants 的 activity 投影（同步缓存供 memberStatusOf）。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FlowStore } from '../../../src/host/storage/flow-store.js'
import { TeamMemberLauncher, type TeamMemberLauncherDeps } from '../../../src/host/agent/member-launcher.js'
import { createChildToolFilterSetup } from '../../../src/host/agent/child-tool-filter.js'
import { createChildPromptSetup } from '../../../src/host/agent/prompt-setup.js'
import { createModelSelectionSetup, type ModelSelectionLike } from '../../../src/host/agent/model-selection.js'
import type { NodeStartInput } from '../../../src/host/orchestrator/index.js'
import type { RoleNode } from '../../../src/host/shared/graph-model.js'
import type { SubagentListEntryLike, TeamActivationSpecLike, TeamRuntimeLike } from '../../../src/host/team/index.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

// ---------------------------------------------------------------------------
// Fake：子代理作用域上下文（模拟宿主在 agent/created 创建窗口内安装贡献）
// ---------------------------------------------------------------------------

type Listener = (payload: unknown, ...next: Array<() => Promise<unknown>>) => unknown

class FakeChildCtx {
  readonly sections: Array<{ name: string; order: number; text: unknown }> = []
  readonly restrictCalls: Array<{ allow?: string[]; deny?: string[] }> = []
  private readonly listeners = new Map<string, Listener[]>()

  readonly ctx = {
    on: (name: string, listener: Listener): (() => void) => {
      const list = this.listeners.get(name) ?? []
      list.push(listener)
      this.listeners.set(name, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    systemPrompt: {
      section: (input: { name: string; order: number; text: unknown }): (() => void) => {
        this.sections.push(input)
        return () => {}
      },
    },
    get: (name: string): unknown => (name === 'tools'
      ? { restrict: (filter: { allow?: string[]; deny?: string[] }): (() => void) => { this.restrictCalls.push(filter); return () => {} } }
      : undefined),
  }

  async dispatch(name: string, args: unknown[], terminal: () => Promise<unknown>): Promise<unknown> {
    const list = [...(this.listeners.get(name) ?? [])]
    let index = -1
    const chain = async (): Promise<unknown> => {
      index += 1
      const listener = list[index]
      if (!listener) return terminal()
      return (listener as (...rest: unknown[]) => unknown)(...args, chain)
    }
    return chain()
  }

  /** 已安装监听器数（断言新核不安装 agent/request 改写）。 */
  listenerCount(name: string): number {
    return this.listeners.get(name)?.length ?? 0
  }
}

// ---------------------------------------------------------------------------
// Fake：官方 Agent（0.2.2+ 的 AgentModel 选择面）
// ---------------------------------------------------------------------------

class FakeOfficialAgent {
  selected: ModelSelectionLike[] = []
  readonly ctx: FakeChildCtx['ctx']
  readonly model: { current: () => ModelSelectionLike | undefined; select: (selection: ModelSelectionLike) => void }
  private fixed: ModelSelectionLike | undefined

  constructor(ctx: FakeChildCtx['ctx'], initial?: ModelSelectionLike) {
    this.ctx = ctx
    this.fixed = initial ? { ...initial } : undefined
    this.model = {
      current: () => (this.fixed ? { ...this.fixed } : undefined),
      select: (selection: ModelSelectionLike) => {
        this.fixed = { ...selection }
        this.selected.push({ ...selection })
      },
    }
  }
}

// ---------------------------------------------------------------------------
// 装配 fake harness
// ---------------------------------------------------------------------------

interface SpawnCapture {
  spec: TeamActivationSpecLike
  child: FakeChildCtx
}

interface Harness {
  launcher: TeamMemberLauncher
  store: FlowStore
  runtime: {
    startActivation: ReturnType<typeof vi.fn>
    sendMessage: ReturnType<typeof vi.fn>
    listDescendants: ReturnType<typeof vi.fn>
    resolveName: ReturnType<typeof vi.fn>
    capacityOf: ReturnType<typeof vi.fn>
  }
  spawns: SpawnCapture[]
  memberRows: SubagentListEntryLike[]
  /** childId → 官方 Agent（含 AgentModel 选择面），模拟官方 agents 注册表。 */
  children: Map<string, FakeOfficialAgent>
  react: { setLimit: ReturnType<typeof vi.fn>; drop: ReturnType<typeof vi.fn>; consumeCapped: ReturnType<typeof vi.fn> }
  resolveTools: ReturnType<typeof vi.fn>
  logger: { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> }
  modelSelection: ReturnType<typeof createModelSelectionSetup>
  toolFilter: ReturnType<typeof createChildToolFilterSetup>
  promptSetup: ReturnType<typeof createChildPromptSetup>
  setSignature(value: string): void
}

/**
 * 官方 provider 能力位（rc.3 SubagentCapabilities 形态；UP/dsh-subagent/src/types.ts:140-146）。
 * agentOptions 位决定官方是否接受创建期 agentOptions（assertCapabilities 会以
 * UNSUPPORTED_CAPABILITY 拒绝不支持的后端）。
 */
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

async function makeHarness(options: { root?: boolean; provider?: string; service?: boolean; toolFace?: boolean; memberLimit?: number; capacityRunning?: number; capacityLimit?: number; providerCapabilities?: ProviderCapabilities } = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'vw-member-launcher-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const store = new FlowStore(dir)
  await store.init()

  const modelSelection = createModelSelectionSetup()
  const toolFilter = createChildToolFilterSetup()
  const promptSetup = createChildPromptSetup()
  let signature = 'signature-1'

  const memberRows: SubagentListEntryLike[] = []
  const spawns: SpawnCapture[] = []
  const children = new Map<string, FakeOfficialAgent>()
  /** Lead（会话根 Agent）当前路由：成员新建时官方继承它。 */
  const leadRoute: ModelSelectionLike = { provider: 'lead-provider', model: 'lead-model', reasoningEffort: 'high' }
  let seq = 0

  const runtime = {
    rootOf: vi.fn(() => ({ id: 'session-1' })),
    capacityOf: vi.fn(() => ({
      running: options.capacityRunning ?? memberRows.length,
      limit: options.capacityLimit ?? options.memberLimit ?? 8,
    })),
    resolveName: vi.fn(async (_caller: unknown, name: string) => memberRows.find((m) => m.name === name || m.label === name)?.id ?? name),
    listDescendants: vi.fn(async () => [...memberRows]),
    startActivation: vi.fn(async (spec: TeamActivationSpecLike) => {
      seq += 1
      const childId = `child-${seq}`
      const child = new FakeChildCtx()
      const agent = new FakeOfficialAgent(child.ctx, leadRoute)
      children.set(childId, agent)
      // 模拟宿主 agent/created：在创建窗口内安装每子代理作用域贡献（角色提示词/模型/工具白名单）
      promptSetup.contribution(child.ctx)
      modelSelection.contribution(child.ctx, agent)
      toolFilter.contribution(child.ctx)
      spawns.push({ spec, child })
      memberRows.push({ id: childId, kind: 'child', name: spec.name, label: spec.label, activity: 'inactive' })
      return { childId }
    }),
    sendMessage: vi.fn(async () => 'msg-1'),
    interrupt: vi.fn(),
    waitForTreeWork: vi.fn(async () => false),
  }

  const react = { setLimit: vi.fn(), drop: vi.fn(), consumeCapped: vi.fn(() => false) }
  const resolveTools = vi.fn(async () => ['read', 'write'])
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() }
  const agentTools = options.toolFace === false
    ? ['read', 'write', 'edit']
    : ['read', 'write', 'edit', 'spawn_teammate', 'send_message']

  const deps: TeamMemberLauncherDeps = {
    store,
    agents: () => ((options.root ?? true)
      ? {
          get: (id: string) => (id === 'session-1'
            ? { id, model: { current: () => ({ ...leadRoute }), select: () => {} } }
            : children.get(id)),
        } as never
      : null),
    subagents: () => ({
      // 官方 provider 形态：capabilities 能力位 + inheritsParentContext（rc.3 SubagentProvider）。
      getProvider: (name: string) => ((options.provider ?? 'spawn') === name
        ? {
            name,
            capabilities: { ...(options.providerCapabilities ?? FULL_CAPABILITIES) },
            inheritsParentContext: false,
          }
        : undefined),
    } as never),
    teams: () => ((options.service ?? true) ? (runtime as unknown as TeamRuntimeLike) : null),
    toolsView: {
      visibleToolNames: async () => [],
      presetToolNames: async () => null,
      agentToolNames: async () => agentTools,
      agentToolNamesSync: () => agentTools,
    },
    toolSwitches: async () => new Set(['disabled-tool']),
    react: react as never,
    modelSelection,
    toolFilter,
    promptSetup,
    memberLimit: options.memberLimit ?? 8,
    logger,
    resolveTools: resolveTools as never,
    resolveRolePrompt: async (node: RoleNode) => `角色提示词：${node.data.label}`,
    detectProvider: (service) => (service.getProvider?.('spawn') ? 'spawn' : null),
    signatureOf: () => signature,
  }

  return {
    launcher: new TeamMemberLauncher(deps),
    store,
    runtime,
    spawns,
    memberRows,
    children,
    react,
    resolveTools,
    logger,
    modelSelection,
    toolFilter,
    promptSetup,
    setSignature: (value: string) => { signature = value },
  }
}

function roleNode(id: string, label: string, extra: Record<string, unknown> = {}): RoleNode {
  return {
    id,
    kind: 'agent',
    position: { x: 0, y: 0 },
    data: {
      label,
      systemPrompt: `你是${label}`,
      provider: 'commandcode',
      model: 'deepseek/deepseek-v4.1-flash',
      retryLimit: 1,
      ...extra,
    },
  } as RoleNode
}

function memberInput(overrides: Partial<NodeStartInput> = {}): NodeStartInput {
  return {
    sessionId: 'session-1',
    flowId: 'flow-1',
    mode: 'mode1',
    node: roleNode('n-be-dev', '后端开发工程师'),
    blocks: [{ type: 'text', text: '任务1' }],
    teamMember: true,
    signal: new AbortController().signal,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

describe('TeamMemberLauncher.available', () => {
  it('运行时面 / 根 Agent / provider / 工具面任一缺失 → 不可用（调用方降级）', async () => {
    expect((await makeHarness()).launcher.available('session-1')).toBe(true)
    expect((await makeHarness({ service: false })).launcher.available('session-1')).toBe(false)
    expect((await makeHarness({ root: false })).launcher.available('session-1')).toBe(false)
    expect((await makeHarness({ provider: 'missing' })).launcher.available('session-1')).toBe(false)
    expect((await makeHarness({ toolFace: false })).launcher.available('session-1')).toBe(false)
  })
})

describe('TeamMemberLauncher.start（创建路径）', () => {
  it('Team 面不可用 → 返回 null（不抛错，由调用方降级）', async () => {
    const h = await makeHarness({ service: false })
    expect(await h.launcher.start(memberInput())).toBeNull()
    expect(h.runtime.startActivation).not.toHaveBeenCalled()
  })

  it('调用 startActivation：成员名派生、label=名、parent 为 live Agent、provider 探测、delivery=parent', async () => {
    const h = await makeHarness()
    const result = await h.launcher.start(memberInput())

    expect(result).toEqual({ childId: 'child-1', target: 'm-n-be-dev', created: true })
    expect(h.runtime.startActivation).toHaveBeenCalledTimes(1)
    const spec = h.spawns[0]?.spec
    expect(spec?.name).toBe('m-n-be-dev')
    expect(spec?.label).toBe('m-n-be-dev')
    expect(spec?.provider).toBe('spawn')
    expect(spec?.delivery).toBe('parent')
    // live Agent（UNAUTHORIZED 强校验入参）；根 Agent 另带官方 AgentModel 选择面
    // （成员继承 Lead 当前路由所需），故只断言身份字段而非全量深比较。
    expect(spec?.parent).toMatchObject({ id: 'session-1' })
  })

  it('首条 prompt 只含插件任务块', async () => {
    const h = await makeHarness()
    await h.launcher.start(memberInput())
    expect(h.spawns[0]?.spec.prompt).toEqual([{ type: 'text', text: '任务1' }])
  })

  it('成员级组成在创建窗口内生效：角色提示词段 / 工具白名单 / 模型选择', async () => {
    const h = await makeHarness()
    await h.launcher.start(memberInput())

    const child = h.spawns[0]?.child
    expect(child).toBeDefined()
    expect(child!.sections[0]?.name).toBe('visual-workflow:prompt')
    expect((child!.sections[0]?.text as () => string)()).toBe('角色提示词：后端开发工程师')
    expect(child!.restrictCalls[0]).toEqual({ allow: ['read', 'write'] })
    // 0.2.2+：成员路由经官方 AgentModel 提交（步进准备前），不再在 agent/request 阶段改写
    expect(child!.listenerCount('agent/request')).toBe(0)
    expect(h.children.get('child-1')?.selected).toEqual([{
      provider: 'commandcode',
      model: 'deepseek/deepseek-v4.1-flash',
    }])
  })

  it('成员只配置 reasoning：以 Lead 当前路由为基准，只改强度（创建窗口内提交官方）', async () => {
    const h = await makeHarness()
    await h.launcher.start(memberInput({
      node: roleNode('n-be-dev', '后端开发工程师', { provider: '', model: '', reasoning: 'low' }),
    }))

    expect(h.children.get('child-1')?.selected).toEqual([{
      provider: 'lead-provider',
      model: 'lead-model',
      reasoningEffort: 'low',
    }])
  })

  it('成员工具白名单解析沿用普通节点路径口径', async () => {
    const h = await makeHarness()
    await h.launcher.start(memberInput())
    const firstArg = h.resolveTools.mock.calls[0]?.[0] as Record<string, unknown>
    expect(firstArg.node).toMatchObject({ id: 'n-be-dev' })
    expect(firstArg.sessionId).toBe('session-1')
    expect(firstArg.flowId).toBe('flow-1')
    expect([...(firstArg.disabledTools as Set<string>)]).toEqual(['disabled-tool'])
  })

  it('软截停上限按成员 child 登记（iterationLimit 缺省即清除）', async () => {
    const h = await makeHarness()
    await h.launcher.start(memberInput({ iterationLimit: 7 }))
    expect(h.react.setLimit).toHaveBeenCalledWith('child-1', 7)

    const h2 = await makeHarness()
    await h2.launcher.start(memberInput())
    expect(h2.react.setLimit).toHaveBeenCalledWith('child-1', undefined)
  })
})

// ---------------------------------------------------------------------------
// 首回合模型指定（创建期 agentOptions）+ 官方能力位防御
// ---------------------------------------------------------------------------
// 官方事实（rc.3）：startActivation 是统一入口，SubagentStartRequest.agentOptions 对所有路径
// 可用（UP/dsh-subagent/src/types.ts:185）；官方 manager 用 spec.agentOptions 解析出
// initialModel 并在创建时交给 agents.create（manager.ts:360-361,409-411）。
// → Team 成员创建时下发 agentOptions，首回合即用节点指定模型。

describe('TeamMemberLauncher.start（首回合模型指定 / 能力位防御）', () => {
  it('创建成员时按节点配置下发 agentOptions（首回合即用节点指定模型）', async () => {
    const h = await makeHarness()
    const result = await h.launcher.start(memberInput({ thinking: 'high' }))

    expect(result?.created).toBe(true)
    expect(h.spawns[0]?.spec.agentOptions).toEqual({
      provider: 'commandcode',
      model: 'deepseek/deepseek-v4.1-flash',
      reasoningEffort: 'high',
    })
  })

  it('节点未配置强度：agentOptions 只带路由（留空=所选模型默认强度）', async () => {
    const h = await makeHarness()
    await h.launcher.start(memberInput())

    expect(h.spawns[0]?.spec.agentOptions).toEqual({
      provider: 'commandcode',
      model: 'deepseek/deepseek-v4.1-flash',
    })
  })

  it('只配置 reasoning：agentOptions 以 Lead 当前路由为基准只改强度', async () => {
    const h = await makeHarness()
    await h.launcher.start(memberInput({
      node: roleNode('n-be-dev', '后端开发工程师', { provider: '', model: '', reasoning: 'low' }),
    }))

    expect(h.spawns[0]?.spec.agentOptions).toEqual({
      provider: 'lead-provider',
      model: 'lead-model',
      reasoningEffort: 'low',
    })
  })

  it('节点未配置路由且无强度 → 不下发 agentOptions（保持官方继承路由）', async () => {
    const h = await makeHarness()
    await h.launcher.start(memberInput({
      node: roleNode('n-be-dev', '后端开发工程师', { provider: '', model: '', reasoning: '' }),
    }))

    expect(h.spawns[0]?.spec).not.toHaveProperty('agentOptions')
  })

  it('provider 不支持 agentOptions 能力位 → 不下发该参数并记录诊断（成员仍创建成功）', async () => {
    const h = await makeHarness({
      providerCapabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    })
    const result = await h.launcher.start(memberInput())

    expect(result?.created).toBe(true)
    expect(h.spawns[0]?.spec).not.toHaveProperty('agentOptions')
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('agentOptions'))
  })
})

describe('TeamMemberLauncher.start（复用路径）', () => {
  it('同名成员已存在 → 不重建，resolveName→sendMessage 派发（created=false）', async () => {
    const h = await makeHarness()
    h.memberRows.push({ id: 'child-existing', kind: 'child', name: 'm-n-be-dev', label: 'm-n-be-dev', activity: 'inactive' })

    const result = await h.launcher.start(memberInput())

    expect(h.runtime.startActivation).not.toHaveBeenCalled()
    expect(h.runtime.sendMessage).toHaveBeenCalledTimes(1)
    expect(h.runtime.sendMessage.mock.calls[0]?.[1]).toBe('child-existing') // targetId（resolveName 结果）
    expect(h.runtime.sendMessage.mock.calls[0]?.[2]).toEqual([{ type: 'text', text: '任务1' }])
    expect(result).toEqual({ childId: 'child-existing', target: 'm-n-be-dev', created: false })
  })

  it('复用路径同样刷新护栏上限并留存组成（供重发布重装）', async () => {
    const h = await makeHarness()
    h.memberRows.push({ id: 'child-existing', kind: 'child', name: 'm-n-be-dev', label: 'm-n-be-dev', activity: 'running' })
    await h.launcher.start(memberInput({ iterationLimit: 7 }))
    expect(h.react.setLimit).toHaveBeenCalledWith('child-existing', 7)
    expect(h.toolFilter.restore('child-existing', new FakeChildCtx().ctx)).toBeTypeOf('function')
  })

  it('复用不占新名额：名额已满时既有成员仍可正常派发', async () => {
    const h = await makeHarness({ capacityRunning: 5, capacityLimit: 5 })
    h.memberRows.push({ id: 'child-existing', kind: 'child', name: 'm-n-be-dev', label: 'm-n-be-dev', activity: 'inactive' })
    const result = await h.launcher.start(memberInput())
    expect(result).toEqual({ childId: 'child-existing', target: 'm-n-be-dev', created: false })
  })
})

describe('TeamMemberLauncher.start（失败与诊断路径）', () => {
  it('同名成员创建失败（failed）：不复用 → 抛出可行动错误', async () => {
    const h = await makeHarness()
    h.memberRows.push({ id: 'child-dead', kind: 'child', name: 'm-n-be-dev', label: 'm-n-be-dev', activity: 'inactive' })
    // rc.3 不产 failed status；注入 legacy status/role 形状（projectMemberView 识别后直返）触发诊断分支
    Object.assign(h.memberRows[0], { status: 'failed', role: 'teammate' })
    await expect(h.launcher.start(memberInput())).rejects.toThrow(/创建失败且名字已被占用/)
    expect(h.runtime.startActivation).not.toHaveBeenCalled()
    expect(h.runtime.sendMessage).not.toHaveBeenCalled()
  })

  it('同名成员仍在创建（provisioning）：提示稍后重试', async () => {
    const h = await makeHarness()
    h.memberRows.push({ id: 'child-pending', kind: 'child', name: 'm-n-be-dev', label: 'm-n-be-dev', activity: 'inactive' })
    Object.assign(h.memberRows[0], { status: 'provisioning', role: 'teammate' })
    await expect(h.launcher.start(memberInput())).rejects.toThrow(/仍在创建中/)
  })

  it('无可用 provider：抛出明确错误', async () => {
    const h = await makeHarness({ provider: 'missing' })
    await expect(h.launcher.start(memberInput())).rejects.toThrow(/没有可用的子代理 provider/)
  })

  it('名额耗尽（capacityOf.limit）：新建前给出可行动错误', async () => {
    const h = await makeHarness({ capacityRunning: 1, capacityLimit: 1 })
    await expect(h.launcher.start(memberInput())).rejects.toThrow(/名额已用尽（当前占用 1 \/ 上限 1）/)
    expect(h.runtime.startActivation).not.toHaveBeenCalled()
  })

  it('成员组成签名变化：复用既有成员并给出告警（成员在会话内不可重建）', async () => {
    const h = await makeHarness()
    h.memberRows.push({ id: 'child-existing', kind: 'child', name: 'm-n-be-dev', label: 'm-n-be-dev', activity: 'inactive' })
    await h.launcher.start(memberInput())
    h.setSignature('signature-2')
    await h.launcher.start(memberInput())
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('但成员在会话内不可重建'))
  })
})

describe('TeamMemberLauncher.memberStatusOf（activity 投影状态缓存）', () => {
  it('未发现返回 null；发现后按 activity 投影 status', async () => {
    const h = await makeHarness()
    expect(h.launcher.memberStatusOf('session-1', 'n-be-dev')).toBeNull()

    await h.launcher.start(memberInput()) // 发现阶段把 child-1 的 activity:'inactive' 缓存
    expect(h.launcher.memberStatusOf('session-1', 'n-be-dev')).toBe('inactive')

    h.memberRows[0].activity = 'running'
    await h.launcher.start(memberInput()) // 复用路径再次发现，刷新缓存
    expect(h.launcher.memberStatusOf('session-1', 'n-be-dev')).toBe('running')
  })

  it('Team 面不可用 → null（调用方退回图判定）', async () => {
    const h = await makeHarness({ service: false })
    expect(h.launcher.memberStatusOf('session-1', 'n-be-dev')).toBeNull()
  })
})

// tests/host/agent/model-selection.test.ts
//
// 思考强度模型选择单测（T-022；V-02）：
//   - 旧核（≤0.2.1）双瀑布移植：system-prompt/assemble 注入 provider/model 变量并捕获
//     selection.assembled；agent/request 改写 provider/model/reasoningEffort
//     （无 effort 时清除继承值）；
//   - 新核（0.2.2+）官方契约：步进准备先固化 agent.model.current()，agent/request 阶段
//     不允许改路由/强度——本装配只登记留存，经 agent.model.select() 在步进前提交；
//     贡献不得安装 agent/request 改写（正是 Issue #27 的崩溃点）；
//   - 节点配置合成（provider/model/reasoning 的「留空=默认」语义）与 WeakMap 身份匹配
//     attach（贡献与 runner 解耦、并发创建无竞态）。
// 断言依据：需求文档 V-02、架构文档 §4.2 L220、官方 0.2.1-rc.2 model-selection 双瀑布、
// 官方 0.2.2-rc.1 prepareRequest 的步进一致性断言。

import { describe, expect, it } from 'vitest'
import {
  agentOptionsCapabilityOf,
  composeNodeSelection,
  createModelSelectionSetup,
  normalizeAgentOptions,
  resolveAgentOptionsForProvider,
  type ModelSelectionLike,
  type SelectionAgentLike,
  type SelectionChildContext,
} from '../../../src/host/agent/model-selection.js'

/** 最小 childCtx fake：waterfall 事件链（可变参：assemble 为 (assembly, context, next)）。 */
class FakeChildCtx implements SelectionChildContext {
  private listeners = new Map<string, Array<(payload: unknown, ...next: Array<() => Promise<unknown>>) => unknown>>()

  on(name: string, listener: (payload: unknown, ...next: Array<() => Promise<unknown>>) => unknown): () => void {
    const list = this.listeners.get(name) ?? []
    list.push(listener)
    this.listeners.set(name, list)
    return () => {
      const index = list.indexOf(listener)
      if (index >= 0) list.splice(index, 1)
    }
  }

  /** 已安装监听器数（断言「新核不安装请求改写」的可观察事实）。 */
  listenerCount(name: string): number {
    return this.listeners.get(name)?.length ?? 0
  }

  /** 瀑布链派发：监听器依次执行（args 透传 + 尾位 next）；末位 next 返回终值。 */
  async dispatch(name: string, args: unknown[], terminal: () => Promise<unknown> | unknown): Promise<unknown> {
    const list = [...(this.listeners.get(name) ?? [])]
    let index = -1
    const chain = async (): Promise<unknown> => {
      index += 1
      const listener = list[index]
      if (!listener) return terminal()
      // args 逐个展开（数量由事件契约决定：pre-step/request 为 (payload, next)，
      // assemble 为 (assembly, context, next)）；测试内固定形状，运行时守卫见实现。
      return (listener as (...rest: unknown[]) => unknown)(...args, chain)
    }
    return chain()
  }
}

/** 新核官方 Agent fake：AgentModel 的 current/select 语义（select 立即成为下一步固化值）。 */
class FakeOfficialAgent implements SelectionAgentLike {
  selected: ModelSelectionLike[] = []
  readonly ctx: SelectionChildContext
  readonly model: { current: () => ModelSelectionLike | undefined; select: (selection: ModelSelectionLike) => void }
  private fixed: ModelSelectionLike | undefined

  constructor(ctx: SelectionChildContext, initial?: ModelSelectionLike) {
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

/** 模拟官方一步：先固化 selection，再组装，最后派发 agent/request（请求提议以固化为种子）。 */
async function officialStep(ctx: FakeChildCtx, agent: FakeOfficialAgent): Promise<{
  fixed: ModelSelectionLike | undefined
  proposed: Record<string, unknown>
}> {
  const fixed = agent.model.current()
  await ctx.dispatch('system-prompt/assemble', [{ variables: {} }, {}], async () => ({ variables: {} }))
  const proposed = (await ctx.dispatch('agent/request', [{}], async () => ({ ...fixed }))) as Record<string, unknown>
  return { fixed, proposed }
}

/** 官方时序：先组装（捕获 assembled）再请求（改写路由）。 */
async function assembleThenRequest(ctx: FakeChildCtx, config: () => unknown): Promise<unknown> {
  await ctx.dispatch('system-prompt/assemble', [{ variables: {} }, {}], async () => ({ variables: {} }))
  return ctx.dispatch('agent/request', [{}], async () => config())
}

describe('模型选择装配（model-selection.ts）', () => {
  it('agent/request：attach 后改写 provider/model 并写入 reasoningEffort（保留其他字段）', async () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    setup.contribution(ctx)
    setup.attach(ctx, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })

    const resolved = await assembleThenRequest(ctx, () => ({
      provider: 'old', model: 'old', reasoningEffort: 'low', maxTokens: 100,
    }))
    expect(resolved).toEqual({ maxTokens: 100, provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
  })

  it('agent/request：无 reasoningEffort 时清除继承 effort（恢复所选模型默认行为）', async () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    setup.contribution(ctx)
    setup.attach(ctx, { provider: 'deepseek', model: 'deepseek-chat' })

    const resolved = (await assembleThenRequest(ctx, () => ({
      provider: 'old', model: 'old', reasoningEffort: 'low', maxTokens: 50,
    }))) as Record<string, unknown>
    expect(resolved.provider).toBe('deepseek')
    expect(resolved.model).toBe('deepseek-chat')
    expect('reasoningEffort' in resolved).toBe(false)
    expect(resolved.maxTokens).toBe(50)
  })

  it('attach 前（selection 未挂接）：请求原样透传', async () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    setup.contribution(ctx)
    const resolved = await assembleThenRequest(ctx, () => ({ provider: 'p', model: 'm' }))
    expect(resolved).toEqual({ provider: 'p', model: 'm' })
  })

  it('system-prompt/assemble：注入 provider/model 变量（selected 未挂接时原样）', async () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    setup.contribution(ctx)

    const before = await ctx.dispatch('system-prompt/assemble', [{ variables: { cwd: '/w' } }, {}], async () => ({ variables: { cwd: '/w' } }))
    expect(before).toEqual({ variables: { cwd: '/w' } })

    setup.attach(ctx, { provider: 'deepseek', model: 'deepseek-chat' })
    const after = await ctx.dispatch('system-prompt/assemble', [{ variables: { cwd: '/w' } }, {}], async () => ({ variables: { cwd: '/w' } }))
    expect(after).toEqual({ variables: { cwd: '/w', provider: 'deepseek', model: 'deepseek-chat' } })
  })

  it('attach 未登记 ctx：静默忽略（不抛错）——非本贡献创建的子代理旁路', () => {
    const setup = createModelSelectionSetup()
    expect(() => setup.attach({ on: () => () => {} }, { provider: 'x', model: 'y' })).not.toThrow()
  })

  it('disposer：移除两条瀑布监听后不再改写', async () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    const dispose = setup.contribution(ctx)
    setup.attach(ctx, { provider: 'deepseek', model: 'deepseek-chat' })
    dispose()
    const resolved = await ctx.dispatch('agent/request', [{}], async () => ({ provider: 'p', model: 'm' }))
    expect(resolved).toEqual({ provider: 'p', model: 'm' })
  })

  it('并发 attach 各自独立（身份匹配，无 pending 竞态）', async () => {
    const setup = createModelSelectionSetup()
    const ctxA = new FakeChildCtx()
    const ctxB = new FakeChildCtx()
    setup.contribution(ctxA)
    setup.contribution(ctxB)
    setup.attach(ctxA, { provider: 'pa', model: 'ma', reasoningEffort: 'low' })
    setup.attach(ctxB, { provider: 'pb', model: 'mb', reasoningEffort: 'high' })

    const resolvedA = await assembleThenRequest(ctxA, () => ({ provider: 'x', model: 'x' }))
    const resolvedB = await assembleThenRequest(ctxB, () => ({ provider: 'x', model: 'x' }))
    expect(resolvedA).toEqual({ provider: 'pa', model: 'ma', reasoningEffort: 'low' })
    expect(resolvedB).toEqual({ provider: 'pb', model: 'mb', reasoningEffort: 'high' })
  })

  it('withPending：创建窗口内的选择在首次组装即就位（首条请求即用成员模型）', async () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()

    await setup.withPending({ provider: 'member', model: 'member-model' }, async () => {
      setup.contribution(ctx)
      return undefined
    })

    const resolved = await assembleThenRequest(ctx, () => ({ provider: 'parent', model: 'parent' }))
    expect(resolved).toEqual({ provider: 'member', model: 'member-model' })
  })

  it('withPending(undefined)：不写入选择（沿用官方继承路由）', async () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()

    await setup.withPending(undefined, async () => {
      setup.contribution(ctx)
      return undefined
    })

    const resolved = await assembleThenRequest(ctx, () => ({ provider: 'parent', model: 'parent' }))
    expect(resolved).toEqual({ provider: 'parent', model: 'parent' })
  })

  it('remember + restore：重发布（冷恢复）后按 childId 重装选择', async () => {
    const setup = createModelSelectionSetup()
    setup.remember('child-1', { provider: 'member', model: 'member-model', reasoningEffort: 'high' })

    // 模拟冷恢复：全新的子代理作用域（selection 初始为空）
    const restored = new FakeChildCtx()
    setup.contribution(restored)
    setup.restore('child-1', restored)

    const resolved = await assembleThenRequest(restored, () => ({ provider: 'parent', model: 'parent' }))
    expect(resolved).toEqual({ provider: 'member', model: 'member-model', reasoningEffort: 'high' })
  })

  it('restore：无留存记录 / 非本贡献作用域时静默跳过（不抛错）', async () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    setup.contribution(ctx)

    expect(() => setup.restore('child-unknown', ctx)).not.toThrow()
    const resolved = await assembleThenRequest(ctx, () => ({ provider: 'parent', model: 'parent' }))
    expect(resolved).toEqual({ provider: 'parent', model: 'parent' })
  })

  // ---------------------------------------------------------------------------
  // 按身份查询当前模型（经验评价的 evaluator_model 事实来源）：
  // 为什么必须有查询入口而不是让消费方各自推断：模型路由只在本装配内成事实，
  // 消费方（经验域）只能经此读取；读不到即「无法确定」，必须显式返回 null 而不是空对象。
  // ---------------------------------------------------------------------------

  it('test_按子代理身份查询模型_已留存选择时返回该选择_未留存时返回 null', () => {
    const setup = createModelSelectionSetup()
    setup.remember('child-1', { provider: 'member', model: 'member-model', reasoningEffort: 'high' })

    expect(setup.modelOf('child-1')).toEqual({ provider: 'member', model: 'member-model', reasoningEffort: 'high' })
    expect(setup.modelOf('child-unknown')).toBeNull()
    expect(setup.modelOf('')).toBeNull()
  })

  it('test_按会话查询父代理模型_已绑定会话时返回最新选择_未绑定时返回 null', () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    setup.bindParent(ctx, { provider: 'root', model: 'root-model' }, 'session-1')

    expect(setup.parentModelOf('session-1')).toEqual({ provider: 'root', model: 'root-model' })
    expect(setup.parentModelOf('session-unknown')).toBeNull()
  })

  it('test_按会话查询父代理模型_会话内改选后返回最新值（官方 selection 可变语义）', () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    setup.bindParent(ctx, { provider: 'root', model: 'first' }, 'session-1')
    setup.bindParent(ctx, { provider: 'root', model: 'second' }, 'session-1')

    expect(setup.parentModelOf('session-1')?.model).toBe('second')
  })
})

// ---------------------------------------------------------------------------
// 节点配置合成（纯函数）
// ---------------------------------------------------------------------------

describe('composeNodeSelection', () => {
  it('provider+model+reasoning 齐全：按节点路由与强度选择', () => {
    expect(composeNodeSelection(
      { provider: 'deepseek', model: 'deepseek-reasoner', reasoning: 'low' },
      null,
    )).toEqual({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'low' })
  })

  it('provider+model 齐全且 reasoning 留空：省略 effort（= 所选模型默认强度）', () => {
    expect(composeNodeSelection(
      { provider: 'deepseek', model: 'deepseek-chat', reasoning: '   ' },
      { provider: 'parent', model: 'parent-model', reasoningEffort: 'high' },
    )).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
  })

  it('只配置 reasoning：沿用官方当前路由，只改强度', () => {
    expect(composeNodeSelection(
      { reasoning: 'medium' },
      { provider: 'inherited', model: 'inherited-model', reasoningEffort: 'high' },
    )).toEqual({ provider: 'inherited', model: 'inherited-model', reasoningEffort: 'medium' })
  })

  it('全空 / 只配置 reasoning 但当前路由不可知：返回 null（保持官方继承路由）', () => {
    expect(composeNodeSelection({}, null)).toBeNull()
    expect(composeNodeSelection({ reasoning: 'low' }, null)).toBeNull()
    expect(composeNodeSelection({ provider: 'p', model: '' }, null)).toBeNull()
  })

  it('空白字符按未配置处理（节点面板留空语义）', () => {
    expect(composeNodeSelection({ provider: '  ', model: '  ', reasoning: '  ' }, null)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 新核（0.2.2+）官方 AgentModel 通道：步进前提交、请求阶段不得改写
// ---------------------------------------------------------------------------

describe('新核官方 AgentModel 通道（Agent.model.select）', () => {
  it('贡献不安装 agent/request 与 system-prompt/assemble 改写（Issue #27 崩溃点）', () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    const agent = new FakeOfficialAgent(ctx, { provider: 'deepseek', model: 'deepseek-chat' })
    setup.contribution(ctx, agent)
    setup.attach(ctx, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' })

    expect(ctx.listenerCount('agent/request')).toBe(0)
    expect(ctx.listenerCount('system-prompt/assemble')).toBe(0)
  })

  it('applyTo：步进前提交完整选择，官方固化值与请求提议一致（不触发步进一致性断言）', async () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    const agent = new FakeOfficialAgent(ctx, { provider: 'deepseek', model: 'deepseek-chat' })
    setup.contribution(ctx, agent)
    setup.attach(ctx, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'low' })

    expect(setup.applyTo(agent)).toBe(true)
    expect(agent.selected).toEqual([{ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'low' }])

    const { fixed, proposed } = await officialStep(ctx, agent)
    expect(fixed).toEqual({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'low' })
    expect(proposed).toEqual(fixed)
  })

  it('applyTo(selection)：显式选择覆盖留存值并提交官方', () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    const agent = new FakeOfficialAgent(ctx, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })
    setup.contribution(ctx, agent)

    expect(setup.applyTo(agent, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' })).toBe(true)
    expect(agent.model.current()).toEqual({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' })
  })

  it('applyTo：旧核（无 model.select）返回 false 且不改选择（由贡献瀑布兜底）', () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    setup.contribution(ctx)
    setup.attach(ctx, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' })

    expect(setup.applyTo({ ctx })).toBe(false)
  })

  it('applyTo：provider/model 不完整时不提交（不把空路由写入官方）', () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    const agent = new FakeOfficialAgent(ctx, { provider: 'deepseek', model: 'deepseek-chat' })
    setup.contribution(ctx, agent)

    expect(setup.applyTo(agent, { provider: '', model: '', reasoningEffort: 'low' })).toBe(false)
    expect(agent.selected).toEqual([])
  })

  it('currentOf：读官方步进固化值；旧核 / 形状漂移返回 null', () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    const agent = new FakeOfficialAgent(ctx, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })

    expect(setup.currentOf(agent)).toEqual({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })
    expect(setup.currentOf({ ctx })).toBeNull()
    expect(setup.currentOf(null)).toBeNull()
  })

  it('withPending + contribution：创建窗口内的成员选择可在首轮前提交官方（Team 成员路径）', async () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    const agent = new FakeOfficialAgent(ctx, { provider: 'parent', model: 'parent-model' })

    await setup.withPending({ provider: 'member', model: 'member-model', reasoningEffort: 'high' }, async () => {
      setup.contribution(ctx, agent)
      return undefined
    })
    expect(setup.applyTo(agent)).toBe(true)
    expect(agent.model.current()).toEqual({ provider: 'member', model: 'member-model', reasoningEffort: 'high' })
  })

  it('restore + applyTo：冷恢复重发布时按 childId 重装并提交官方', () => {
    const setup = createModelSelectionSetup()
    setup.remember('child-1', { provider: 'member', model: 'member-model', reasoningEffort: 'high' })

    const ctx = new FakeChildCtx()
    const agent = new FakeOfficialAgent(ctx, { provider: 'parent', model: 'parent-model' })
    setup.contribution(ctx, agent)
    setup.restore('child-1', ctx)
    setup.applyTo(agent)

    expect(agent.model.current()).toEqual({ provider: 'member', model: 'member-model', reasoningEffort: 'high' })
  })

  it('bindParent：新核不安装旧版瀑布，父代理路由经 model.select 提交（仅强度时沿用当前路由）', () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    const agent = new FakeOfficialAgent(ctx, { provider: 'root', model: 'root-model', reasoningEffort: 'high' })

    setup.bindParent(ctx, { provider: 'root', model: 'root-model', reasoningEffort: 'low' }, 'session-1', agent)

    expect(ctx.listenerCount('agent/request')).toBe(0)
    expect(agent.selected).toEqual([{ provider: 'root', model: 'root-model', reasoningEffort: 'low' }])
    expect(setup.parentModelOf('session-1')).toEqual({ provider: 'root', model: 'root-model', reasoningEffort: 'low' })
  })

  it('bindParent：节点未配置路由/强度时不提交（保持官方继承路由）', () => {
    const setup = createModelSelectionSetup()
    const ctx = new FakeChildCtx()
    const agent = new FakeOfficialAgent(ctx, { provider: 'root', model: 'root-model' })

    setup.bindParent(ctx, { provider: '', model: '' }, 'session-1', agent)

    expect(agent.selected).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 官方能力位防御（agentOptions 能力探测）
// ---------------------------------------------------------------------------
// 官方事实（rc.3）：
//   - SubagentCapabilities.agentOptions 是 provider 的能力位
//     （UP/dsh-subagent/src/types.ts:140-146）；
//   - startActivation → assertCapabilities：请求带 agentOptions 而 provider 能力位为 false
//     时抛 SubagentError(..., 'UNSUPPORTED_CAPABILITY')（index.ts:275-281,666-682）——
//     节点创建直接失败；
//   - spawn/fork in-process 声明 agentOptions:true；out-of-process 后端声明
//     NO_START_CAPABILITIES（agentOptions:false，out-of-process.ts:54-60）。
// 插件对策：以运行时能力位为准（不硬编码后端名），不支持则不下发该参数（退回继承路由）。

describe('官方能力位探测（agentOptions）', () => {
  it('capabilities.agentOptions === true → supported（可下发创建期路由）', () => {
    expect(agentOptionsCapabilityOf({
      name: 'spawn',
      capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
      inheritsParentContext: false,
    })).toBe('supported')
  })

  it('capabilities.agentOptions === false → unsupported（不得下发，否则官方硬失败）', () => {
    expect(agentOptionsCapabilityOf({
      name: 'acp',
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      inheritsParentContext: false,
    })).toBe('unsupported')
  })

  it('provider 缺席 / capabilities 缺席 / 形状漂移 → unknown（按不支持处理，宁可退回继承路由）', () => {
    expect(agentOptionsCapabilityOf(undefined)).toBe('unknown')
    expect(agentOptionsCapabilityOf(null)).toBe('unknown')
    expect(agentOptionsCapabilityOf({ name: 'spawn' })).toBe('unknown')
    expect(agentOptionsCapabilityOf({ capabilities: 'nope' })).toBe('unknown')
    expect(agentOptionsCapabilityOf({ capabilities: { agentOptions: 'yes' } })).toBe('unknown')
  })

  it('normalizeAgentOptions：空白字段按未配置剔除；全空返回 null', () => {
    expect(normalizeAgentOptions({ provider: ' deepseek ', model: 'chat', reasoningEffort: ' high ' }))
      .toEqual({ provider: 'deepseek', model: 'chat', reasoningEffort: 'high' })
    expect(normalizeAgentOptions({ provider: '', model: '  ', reasoningEffort: '' })).toBeNull()
    expect(normalizeAgentOptions(null)).toBeNull()
  })

  it('resolveAgentOptionsForProvider：能力位支持 → 下发规范化后的 agentOptions', () => {
    const decision = resolveAgentOptionsForProvider(
      { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
      { name: 'spawn', capabilities: { agentOptions: true } },
    )
    expect(decision).toEqual({
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
      degraded: false,
    })
  })

  it('resolveAgentOptionsForProvider：能力位不支持 → 不下发 agentOptions 且标记降级（附诊断原因）', () => {
    const decision = resolveAgentOptionsForProvider(
      { provider: 'deepseek', model: 'deepseek-chat' },
      { name: 'acp', capabilities: { agentOptions: false } },
    )
    expect(decision.agentOptions).toBeUndefined()
    expect(decision.degraded).toBe(true)
    expect(decision.reason).toContain('agentOptions')
  })

  it('resolveAgentOptionsForProvider：能力位不可读 → 同样降级（不让节点创建硬失败）', () => {
    const decision = resolveAgentOptionsForProvider(
      { provider: 'deepseek', model: 'deepseek-chat' },
      undefined,
    )
    expect(decision.agentOptions).toBeUndefined()
    expect(decision.degraded).toBe(true)
  })

  it('resolveAgentOptionsForProvider：无选择（节点未配置路由且无强度）→ 不下发也不降级', () => {
    const decision = resolveAgentOptionsForProvider(
      null,
      { name: 'acp', capabilities: { agentOptions: false } },
    )
    expect(decision.agentOptions).toBeUndefined()
    expect(decision.degraded).toBe(false)
  })
})

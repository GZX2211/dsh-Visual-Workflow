// tests/host/agent/agents-host.test.ts
//
// CordisAgentHost 的会话事件流读取（DSH 0.1.2 适配，A4-03/A4-04）：
//   - 0.1.1 直读 root.session.events（数组）；
//   - 0.1.2 移除 events getter，改为 seq / eventAt()（branded number 运行时仍为整数）。
// 本测试验证 latestTurnEnd / latestRootAssistantText 对两种形状都给出相同结果，
// 且 afterMs 过滤与终态词表翻译口径（error/blocked → 终态；aborted 单列；
// completed/max-tokens/未知 kind → 不判终态）保持不变。
//
// 另覆盖 createOrGetServiceAgent（模式二服务进程的会话根 Agent 取/建适配）：
// 服务缺失报错、已有 Agent 复用、新建时携带父代理节点 provider/model。

import { describe, expect, it } from 'vitest'
import { CordisAgentHost, createOrGetServiceAgent, subagentsServiceLike } from '../../../src/host/agent/agents-host.js'
import type { RootAgentLike, TurnEndInfo } from '../../../src/host/orchestrator/index.js'

/** 构造一个最小 root session：0.1.1 形状（events 数组）。 */
function rc2Session(events: Array<Record<string, unknown>>): { events: unknown[] } {
  return { events }
}

/** 构造一个 0.1.2 形状的 root session：seq + eventAt()（无 events 字段）。 */
function rc1Session(events: Array<Record<string, unknown>>): { seq: number; eventAt: (i: number) => unknown } {
  return { seq: events.length, eventAt: (i: number) => events[i] }
}

/** 构造事件样本：turn/end(error)、turn/end(aborted)、assistant/message。 */
function sampleEvents(): Array<Record<string, unknown>> {
  return [
    {
      type: 'turn/end',
      time: 900,
      data: { reason: { kind: 'completed' } },
    },
    {
      type: 'assistant/message',
      time: 950,
      data: { message: { content: [{ type: 'text', text: '执行者产出' }] } },
    },
    {
      type: 'turn/end',
      time: 1000,
      data: { reason: { kind: 'error', error: { code: 'E1' } } },
    },
  ]
}

/** fake ctx：仅提供 agents 服务（get 返回 registry，root 带 session）。 */
function hostWith(session: unknown): CordisAgentHost {
  const registry = { get: (id: string) => (id === 's1' ? { id: 's1', session } : undefined) }
  const ctx = { get: (name: string) => (name === 'agents' ? registry : undefined) } as never
  return new CordisAgentHost(ctx as never)
}

describe('CordisAgentHost 会话事件读取（0.1.2 seq/eventAt 与 0.1.1 events 双形状兼容）', () => {
  it('latestTurnEnd：0.1.1 与 0.1.2 形状命中同一 turn/end(error)（最新一条）', () => {
    const events = sampleEvents()
    const host2 = hostWith(rc2Session(events))
    const host1 = hostWith(rc1Session(events))
    const expect1: TurnEndInfo = { kind: 'error', error: { code: 'E1' } }
    expect(host1.latestTurnEnd('s1', 800)).toEqual(expect1)
    expect(host2.latestTurnEnd('s1', 800)).toEqual(expect1)
  })

  it('latestTurnEnd：afterMs 大于最新 turn/end → null（运行发起回合尚未结束）', () => {
    const host = hostWith(rc1Session(sampleEvents()))
    expect(host.latestTurnEnd('s1', 2000)).toBeNull()
  })

  it('latestRootAssistantText：两种形状返回 afterMs 后最新 assistant/message 文本', () => {
    const events = sampleEvents()
    expect(hostWith(rc1Session(events)).latestRootAssistantText?.('s1', 800)).toBe('执行者产出')
    expect(hostWith(rc2Session(events)).latestRootAssistantText?.('s1', 800)).toBe('执行者产出')
    // afterMs 过滤：没有任何晚于 2000 的 assistant/message → null
    expect(hostWith(rc1Session(events)).latestRootAssistantText?.('s1', 2000)).toBeNull()
  })

  it('session 形状缺失（无 seq/eventAt/events）→ 返回 null 而非抛错', () => {
    const host = hostWith({} as RootAgentLike['session'])
    expect(host.latestTurnEnd('s1', 0)).toBeNull()
    expect(host.latestRootAssistantText?.('s1', 0)).toBeNull()
  })

  it('latestTurnEnd 词表翻译：blocked → 终态 error（pre-step 被拒，编排无法推进）', () => {
    const host = hostWith(rc1Session([{ type: 'turn/end', time: 1000, data: { reason: { kind: 'blocked' } } }]))
    const terminal = host.latestTurnEnd('s1', 800)
    expect(terminal?.kind).toBe('error')
    expect((terminal as { error?: { code?: unknown } } | null)?.error?.code).toBe('TURN_BLOCKED')
  })

  it('latestTurnEnd 词表翻译：completed / max-tokens / interrupted / forked / 未知 kind → null（不判终态）', () => {
    for (const kind of ['completed', 'max-tokens', 'interrupted', 'forked', 'something-new']) {
      const host = hostWith(rc1Session([{ type: 'turn/end', time: 1000, data: { reason: { kind } } }]))
      expect(host.latestTurnEnd('s1', 800)).toBeNull()
    }
  })

  it('latestTurnEnd 词表翻译：aborted → aborted（用户中止，运行保持）', () => {
    const host = hostWith(rc1Session([{ type: 'turn/end', time: 1000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } }]))
    expect(host.latestTurnEnd('s1', 800)).toEqual({ kind: 'aborted' })
  })
})

// ---------------------------------------------------------------------------
// createOrGetServiceAgent（模式二服务进程的会话根 Agent 取/建）
// ---------------------------------------------------------------------------

/** fake ctx：仅提供 agents 服务（get/create 形状可控）。 */
function serviceCtx(agents: unknown): never {
  return { get: (name: string) => (name === 'agents' ? agents : undefined) } as never
}

/** fake store：服务文档含 parent 节点的 provider/model。 */
function serviceStore(nodes: unknown[] | null): never {
  return { getServiceById: async (id: string) => (id === 'svc-1' && nodes ? { nodes } : null) } as never
}

/** 调用方解析出的工作目录（模拟 service-runner 按服务文档 workspacePath 解析后的值）。 */
const SERVICE_CWD = '/srv/workspaces/demo'

describe('createOrGetServiceAgent（服务会话根 Agent 取/建）', () => {
  it('agents 服务缺失或形状不完整 → 明确报错（不含糊降级）', async () => {
    await expect(
      createOrGetServiceAgent(serviceCtx(undefined), serviceStore([]), 'svc-1', 'session-1', { cwd: undefined }),
    ).rejects.toThrow(/agents 服务不可用/)
    await expect(
      createOrGetServiceAgent(serviceCtx({ get: () => undefined }), serviceStore([]), 'svc-1', 'session-1', { cwd: undefined }),
    ).rejects.toThrow(/agents 服务不可用/)
  })

  it('会话已有 Agent → 直接复用（不重复创建）', async () => {
    const existing = { id: 'session-1', followup: () => {} }
    let createCalls = 0
    const ctx = serviceCtx({ get: () => existing, create: async () => { createCalls += 1; return existing } })
    const result = await createOrGetServiceAgent(
      ctx,
      serviceStore([{ kind: 'parent', data: { provider: 'p1', model: 'm1' } }]),
      'svc-1',
      'session-1',
      { cwd: SERVICE_CWD },
    )
    expect(result.agent).toBe(existing)
    expect(createCalls).toBe(0)
    // 父代理节点的 provider/model 仍从服务文档解析（供调用方回显）
    expect(result).toMatchObject({ provider: 'p1', model: 'm1' })
  })

  it('会话无 Agent → 创建并携带父代理节点 provider/model 与会话 id，且工作目录取传入值', async () => {
    const created = { id: 'session-1' }
    const options: Array<Record<string, unknown>> = []
    const ctx = serviceCtx({ get: () => undefined, create: async (input: Record<string, unknown>) => { options.push(input); return { agent: created } } })
    const result = await createOrGetServiceAgent(
      ctx,
      serviceStore([{ kind: 'parent', data: { provider: 'p1', model: 'm1' } }]),
      'svc-1',
      'session-1',
      { cwd: SERVICE_CWD },
    )
    expect(result.agent).toBe(created)
    expect(options).toHaveLength(1)
    expect(options[0]).toMatchObject({ sessionId: 'session-1', agentOptions: { provider: 'p1', model: 'm1' } })
    // 工作目录 = 调用方显式解析值（不是进程全局 cwd——服务进程的 cwd 是插件数据目录）
    expect((options[0].meta as { cwd?: unknown }).cwd).toBe(SERVICE_CWD)
    expect((options[0].meta as { cwd?: unknown }).cwd).not.toBe(process.cwd())
  })

  it('未配置工作区（cwd 为 undefined）→ 省略 meta.cwd，由官方默认工作区决定（不回退进程 cwd）', async () => {
    const options: Array<Record<string, unknown>> = []
    const ctx = serviceCtx({ get: () => undefined, create: async (input: Record<string, unknown>) => { options.push(input); return { id: 'session-1' } } })
    await createOrGetServiceAgent(
      ctx,
      serviceStore([{ kind: 'parent', data: { provider: 'p1', model: 'm1' } }]),
      'svc-1',
      'session-1',
      { cwd: undefined },
    )
    expect(options[0]).not.toHaveProperty('meta')
  })

  it('服务文档缺 parent 节点（或无 provider/model）→ 创建时不带 agentOptions（官方按默认选择）', async () => {
    const options: Array<Record<string, unknown>> = []
    const ctx = serviceCtx({ get: () => undefined, create: async (input: Record<string, unknown>) => { options.push(input); return { id: 'session-1' } } })
    await createOrGetServiceAgent(ctx, serviceStore([{ kind: 'agent', data: {} }]), 'svc-1', 'session-1', { cwd: SERVICE_CWD })
    expect(options[0].agentOptions).toBeUndefined()
  })

  it('create 返回空值 → 明确报错（不把 undefined 当 Agent 返回）', async () => {
    const ctx = serviceCtx({ get: () => undefined, create: async () => undefined })
    await expect(
      createOrGetServiceAgent(ctx, serviceStore([]), 'svc-1', 'session-1', { cwd: SERVICE_CWD }),
    ).rejects.toThrow(/建立失败/)
  })
})

// ---------------------------------------------------------------------------
// subagentsServiceLike 能力守卫（DSH 0.3.0：创建/投递/中断三能力，不含已移除兜底）
// ---------------------------------------------------------------------------

describe('subagentsServiceLike（DSH 0.3.0 三能力守卫）', () => {
  function ctxWith(service: unknown): never {
    return { get: (name: string) => (name === 'subagents' ? service : undefined) } as never
  }

  it('仅 startActivation + sendMessage + interrupt 三能力齐全 → 返回服务', () => {
    const service = { startActivation: () => {}, sendMessage: () => {}, interrupt: () => {} }
    expect(subagentsServiceLike(ctxWith(service))).toBe(service)
  })

  it('仅含已移除的 startContinuable/queuePrompt 的旧宿主 → null（不认兜底能力）', () => {
    const legacy = { startContinuable: () => {}, queuePrompt: () => {}, interrupt: () => {} }
    expect(subagentsServiceLike(ctxWith(legacy))).toBeNull()
  })

  it('缺创建/投递/中断任一能力 → null', () => {
    expect(subagentsServiceLike(ctxWith({ startActivation: () => {}, sendMessage: () => {} }))).toBeNull()
    expect(subagentsServiceLike(ctxWith({ startActivation: () => {}, interrupt: () => {} }))).toBeNull()
    expect(subagentsServiceLike(ctxWith({ sendMessage: () => {}, interrupt: () => {} }))).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// readEvents 优先路径（DSH 0.3.0；§3.1 C4-D 冲突规避决策：保留同步契约 + 新增异步增强）
// ---------------------------------------------------------------------------
// 官方 rc.3：SessionData.readEvents(from,to) 为首选（UP/dsh-session-data/src/data.ts:177），
// eventAt/snapshotEvents/ownEvents 均 @deprecated（:181/:190）。因 AgentHost.latestTurnEnd
// 契约为同步（orchestrator/seams.ts:148，由 #6 watchdog 消费，跨任务 seam 不擅改），
// 本路新增异步 readLatestTurnEnd/readLatestRootAssistantText 作为首选增强，同步面保留降级。

/** rc.3 形状：seq + readEvents(from,to)（无 eventAt/events）。 */
function rc3Session(events: Array<Record<string, unknown>>, opts: { throw?: boolean } = {}): {
  seq: number
  readEvents: (from?: number, to?: number) => Promise<readonly Record<string, unknown>[]>
} {
  return {
    seq: events.length,
    readEvents: async (from = 0, to = events.length) => {
      if (opts.throw) throw new Error('readEvents failed')
      return events.slice(from, to)
    },
  }
}

describe('CordisAgentHost readEvents 优先（异步增强）', () => {
  it('readLatestTurnEnd 用 readEvents 读到 turn/end 并翻译 blocked→error(TURN_BLOCKED)', async () => {
    const host = hostWith(rc3Session([
      { type: 'turn/end', time: 1000, data: { reason: { kind: 'blocked' } } },
    ]))
    const terminal = await (host as unknown as {
      readLatestTurnEnd(id: string, after: number): Promise<TurnEndInfo | null>
    }).readLatestTurnEnd('s1', 800)
    expect(terminal?.kind).toBe('error')
    expect((terminal as { error?: { code?: unknown } } | null)?.error?.code).toBe('TURN_BLOCKED')
  })

  it('readLatestTurnEnd：session 仅有 deprecated eventAt 时仍降级可读（兼容旧宿主）', async () => {
    const host = hostWith(rc1Session(sampleEvents()))
    const terminal = await (host as unknown as {
      readLatestTurnEnd(id: string, after: number): Promise<TurnEndInfo | null>
    }).readLatestTurnEnd('s1', 800)
    expect(terminal).toEqual({ kind: 'error', error: { code: 'E1' } })
  })

  it('readLatestTurnEnd：readEvents 抛出时降级 null（辅助路径不影响运行）', async () => {
    const host = hostWith(rc3Session([], { throw: true }))
    const terminal = await (host as unknown as {
      readLatestTurnEnd(id: string, after: number): Promise<TurnEndInfo | null>
    }).readLatestTurnEnd('s1', 0)
    expect(terminal).toBeNull()
  })

  it('readLatestRootAssistantText：用 readEvents 读到最新 assistant/message 文本', async () => {
    const host = hostWith(rc3Session(sampleEvents()))
    const text = await (host as unknown as {
      readLatestRootAssistantText(id: string, after: number): Promise<string | null>
    }).readLatestRootAssistantText('s1', 800)
    expect(text).toBe('执行者产出')
  })
})

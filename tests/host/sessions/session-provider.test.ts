// tests/host/sessions/session-provider.test.ts
//
// CordisSessionProvider.createSession「新会话」预设装配：
//   - 具备 agentPresets 服务时：先 resolve，再在 agents.create 的 setup 里 mount，
//     header 记录 resolved id —— 否则新会话根 Agent 只继承全局层（宿主+插件+MCP）工具，
//     官方 standard 预设工具全部缺失（「启动时开启新会话」只显示注册工具/MCP 工具的根因）。
//   - 缺失 agentPresets 服务时：降级为不挂载（会话按全局层运行），且不写 agentPreset header。
//
// sessionCwdResolver（新会话继承创建者 cwd）：
//   - 【0.1.5-rc.1 适配】host 侧 ctx.sessions 是 SessionStore：list() 是**方法**，
//     没有 list.getSnapshot()/get()/byId —— 旧读法恒返回 undefined，会让 cwd 继承静默失效。
//     正确读法：sessions.get(id)?.header?.cwd。旧快照读法保留为兜底。
//
// resolveNewSessionCwd（新会话工作目录决策的唯一实现）：
//   - 显式 workspacePath 优先（运行期不校验存在性，校验属保存端点）；
//   - 否则继承创建者会话 cwd（解析失败降级为省略）。

import { describe, expect, it, vi } from 'vitest'
import { CordisSessionProvider, resolveNewSessionCwd, sessionCwdResolver } from '../../../src/host/sessions/session-provider.js'

/** 记录 agents.create 参数的 fake（含 setup 捕获）。 */
interface CreateCall {
  sessionId: string
  meta?: { cwd?: string; agentPreset?: string }
  setup?: (agentCtx: unknown) => Promise<unknown> | void
}

function fakeAgents() {
  const calls: CreateCall[] = []
  return {
    calls,
    service: {
      create: vi.fn(async (options: CreateCall) => {
        calls.push(options)
        return { agent: { id: options.sessionId } }
      }),
    },
  }
}

/** 记录 resolve/mount 调用的 fake agentPresets。 */
function fakePresets(resolved = { id: 'standard' }) {
  const calls: { resolve: string[]; mount: Array<{ agentCtx: unknown; id: string }> } = {
    resolve: [],
    mount: [],
  }
  return {
    calls,
    service: {
      resolve: vi.fn(async (id?: string) => {
        calls.resolve.push(id ?? '')
        return { id: resolved.id }
      }),
      mount: vi.fn(async (agentCtx: unknown, id?: string) => {
        calls.mount.push({ agentCtx, id: id ?? '' })
        return {}
      }),
    },
  }
}

/** 最小 ctx fake：get(name) 返回已注册服务。 */
function fakeCtx(services: Record<string, unknown>) {
  return { get: (name: string) => services[name] } as never
}

describe('CordisSessionProvider.createSession 预设装配', () => {
  it('具备 agentPresets 服务：resolve 后写入 resolved id，并在 setup 内 mount', async () => {
    const agents = fakeAgents()
    const presets = fakePresets({ id: 'standard' })
    const provider = new CordisSessionProvider(fakeCtx({ agents: agents.service, agentPresets: presets.service }))

    const sessionId = await provider.createSession({ agentPreset: 'standard', cwd: 'D:\\work' })

    expect(sessionId).toMatch(/^sched-[0-9a-f]{16}$/)
    expect(presets.calls.resolve).toEqual(['standard'])
    const createCall = agents.calls[0]
    expect(createCall.meta).toMatchObject({ agentPreset: 'standard', cwd: 'D:\\work' })
    expect(typeof createCall.setup).toBe('function')

    // 触发 setup：把 preset 挂载到 agentCtx（官方工具/prompt 段对 agent 可见）
    const agentCtx = { marker: 'agent' }
    const setupResult = await (createCall.setup as (ctx: unknown) => Promise<unknown>)(agentCtx)
    expect(presets.calls.mount).toEqual([{ agentCtx, id: 'standard' }])
    // 回归（commit 非函数）：setup 必须「await 挂载但【不返回】mount 结果」。官方
    // agent 工厂在 setup 完成后对返回值调 `.commit()`（dsh-agent-loop）；mount 返回
    // 的是 preset 对象（无 commit），若把它当作 setup 返回值会抛
    // `(intermediate value).commit is not a function`。此处必须解析为 void，令
    // dsh 的 `(await setup?.(ctx))?.commit()` 安全短路。
    expect(setupResult).toBeUndefined()
  })

  it('agentPreset 缺省：默认 standard', async () => {
    const agents = fakeAgents()
    const presets = fakePresets({ id: 'standard' })
    const provider = new CordisSessionProvider(fakeCtx({ agents: agents.service, agentPresets: presets.service }))

    await provider.createSession({})
    expect(presets.calls.resolve).toEqual(['standard'])
    expect(agents.calls[0].meta?.agentPreset).toBe('standard')
  })

  it('agentPresets 服务缺失：降级不挂载，不写 agentPreset header', async () => {
    const agents = fakeAgents()
    const provider = new CordisSessionProvider(fakeCtx({ agents: agents.service }))

    await provider.createSession({ cwd: 'D:\\work' })

    const createCall = agents.calls[0]
    expect(createCall.setup).toBeUndefined()
    expect(createCall.meta).toMatchObject({ cwd: 'D:\\work' })
    expect(createCall.meta?.agentPreset).toBeUndefined()
  })

  it('agents 服务缺失：抛出明确错误', async () => {
    const provider = new CordisSessionProvider(fakeCtx({}))
    await expect(
      provider.createSession({ agentPreset: 'standard' }),
    ).rejects.toThrow(/agents 服务不支持创建会话/)
  })

  it('C5-D：setup 返回 void（不返回 mount 结果），避免官方 agent 工厂 commit() 抛错', async () => {
    // rc.3 AgentSetup 约定：`(await setup?.(ctx))?.commit()`——setup 若返回 mount 的 preset
    // 对象（无 commit）会抛 `commit is not a function`。此处显式固化：调用 setup 后恒为 undefined。
    const agents = fakeAgents()
    const presets = fakePresets({ id: 'standard-v2' })
    const provider = new CordisSessionProvider(fakeCtx({ agents: agents.service, agentPresets: presets.service }))
    await provider.createSession({ agentPreset: 'custom' })
    const setup = agents.calls[0].setup as (ctx: unknown) => Promise<unknown> | void
    expect(typeof setup).toBe('function')
    const returned = await setup({ marker: 'agent-ctx' })
    expect(returned).toBeUndefined()
    // 挂载仍真实发生（void 不是「没挂载」）
    expect(presets.calls.mount).toEqual([{ agentCtx: { marker: 'agent-ctx' }, id: 'standard-v2' }])
  })

  it('C5-D：resolve 得到的 preset id 写入 agents.create 的 meta（SessionData 拆分后 header 来源）', async () => {
    // rc.3 cwd/parentSession/origin/agentPreset 归属 session.header（UP/dsh-session/src/types.ts:97-147）。
    // createSession 只经 meta 传递可解析的 preset id 与显式 cwd，不传已移除的顶层字段。
    const agents = fakeAgents()
    const presets = fakePresets({ id: 'standard-resolved' })
    const provider = new CordisSessionProvider(fakeCtx({ agents: agents.service, agentPresets: presets.service }))
    await provider.createSession({ agentPreset: 'alias', cwd: 'D:\\resolved' })
    expect(agents.calls[0].meta).toEqual({ cwd: 'D:\\resolved', agentPreset: 'standard-resolved' })
    expect(agents.calls[0]).not.toHaveProperty('parentAgent')
    expect(agents.calls[0]).not.toHaveProperty('ownerAgent')
  })

  it('C5-D：sessionCwdResolver 从 session.header.cwd 读取（SessionData 拆分后唯一存放处）', async () => {
    // 无顶层 cwd，仅 header.cwd：必须命中；顶层 cwd 与 header 冲突时以 header 为准。
    const resolver = sessionCwdResolver(fakeCtx({
      sessions: {
        get: (id: string) => id === 's-h'
          ? ({ header: { cwd: 'D:\\from-header' }, cwd: 'D:\\from-top' } as unknown as { header?: { cwd?: unknown } })
          : undefined,
      },
    }))
    await expect(resolver('s-h')).resolves.toBe('D:\\from-header')
  })
})

describe('sessionCwdResolver 会话工作目录解析（0.1.5-rc.1 适配）', () => {
  it('0.1.5 读法：SessionStore.get(id).header.cwd 命中', async () => {
    const resolver = sessionCwdResolver(fakeCtx({
      sessions: {
        // 0.1.5-rc.1：list 是方法（返回 Session[]），不再有 getSnapshot
        list: () => [],
        get: (id: string) => (id === 's-1' ? { header: { cwd: 'D:\\proj' } } : undefined),
      },
    }))
    await expect(resolver('s-1')).resolves.toBe('D:\\proj')
  })

  it('0.1.5 读法返回非字符串 / 空白 cwd：视为不可用（undefined）', async () => {
    const numeric = sessionCwdResolver(fakeCtx({ sessions: { get: () => ({ header: { cwd: 42 } }) } }))
    await expect(numeric('s-1')).resolves.toBeUndefined()
    const blank = sessionCwdResolver(fakeCtx({ sessions: { get: () => ({ header: { cwd: '   ' } }) } }))
    await expect(blank('s-1')).resolves.toBeUndefined()
  })

  it('0.1.5 读法无该会话：undefined', async () => {
    const resolver = sessionCwdResolver(fakeCtx({ sessions: { get: () => undefined } }))
    await expect(resolver('missing')).resolves.toBeUndefined()
  })

  it('旧宿主兜底：无 get 时回退快照读法（byId[id].meta.cwd / header.meta.cwd）', async () => {
    const resolver = sessionCwdResolver(fakeCtx({
      sessions: { list: { getSnapshot: () => ({ byId: { 's-1': { meta: { cwd: 'D:\\legacy' } }, 's-2': { header: { meta: { cwd: 'D:\\legacy2' } } } } }) } },
    }))
    await expect(resolver('s-1')).resolves.toBe('D:\\legacy')
    await expect(resolver('s-2')).resolves.toBe('D:\\legacy2')
    await expect(resolver('s-3')).resolves.toBeUndefined()
  })

  it('sessions 服务缺失：undefined（不抛错）', async () => {
    await expect(sessionCwdResolver(fakeCtx({}))('s-1')).resolves.toBeUndefined()
  })

  it('get 抛错：降级为 undefined（不阻断新会话创建）', async () => {
    const resolver = sessionCwdResolver(fakeCtx({
      sessions: { get: () => { throw new Error('boom') } },
    }))
    await expect(resolver('s-1')).resolves.toBeUndefined()
  })
})

describe('resolveNewSessionCwd（新会话工作目录决策的唯一实现）', () => {
  it('显式 workspacePath 优先：不读创建者会话 cwd', async () => {
    const sessionCwdOf = vi.fn(async () => 'D:\\creator')
    await expect(resolveNewSessionCwd({
      workspacePath: 'D:\\explicit',
      creatorSessionId: 's-1',
      sessionCwdOf,
    })).resolves.toBe('D:\\explicit')
    expect(sessionCwdOf).not.toHaveBeenCalled()
  })

  it('显式路径裁剪两侧空白；纯空白视为未配置（走继承）', async () => {
    await expect(resolveNewSessionCwd({ workspacePath: '  D:\\explicit  ' })).resolves.toBe('D:\\explicit')
    await expect(resolveNewSessionCwd({
      workspacePath: '   ',
      creatorSessionId: 's-1',
      sessionCwdOf: async () => 'D:\\creator',
    })).resolves.toBe('D:\\creator')
  })

  it('无显式路径时继承创建者 cwd；缺创建者会话或缺解析能力 → undefined（省略 cwd 字段）', async () => {
    await expect(resolveNewSessionCwd({
      creatorSessionId: 's-1',
      sessionCwdOf: async () => 'D:\\creator',
    })).resolves.toBe('D:\\creator')
    await expect(resolveNewSessionCwd({ creatorSessionId: 's-1' })).resolves.toBeUndefined()
    await expect(resolveNewSessionCwd({ sessionCwdOf: async () => 'D:\\creator' })).resolves.toBeUndefined()
    await expect(resolveNewSessionCwd({})).resolves.toBeUndefined()
  })

  it('继承解析失败：降级为 undefined（不阻断新会话创建）', async () => {
    await expect(resolveNewSessionCwd({
      creatorSessionId: 's-1',
      sessionCwdOf: async () => { throw new Error('boom') },
    })).resolves.toBeUndefined()
  })

  it('只做选择不做校验：不存在的显式路径原样返回（存在性校验属保存端点）', async () => {
    await expect(resolveNewSessionCwd({ workspacePath: 'Z:\\not-exists' })).resolves.toBe('Z:\\not-exists')
  })
})

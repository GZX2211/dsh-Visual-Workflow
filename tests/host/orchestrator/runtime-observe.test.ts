// tests/host/orchestrator/runtime-observe.test.ts
//
// 观察回写层单测（subagent/end）：迟到缓冲、节点状态回写、软截停、Team 聚合与 armed。
// 装配与测试替身见 fixtures/harness.ts（共享，不在本文件内重复）。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrchestratorRuntime, type NodeRunner } from '../../../src/host/orchestrator/index.js'
import { type GraphNode, type RoleNode, type WorkflowDocument } from '../../../src/host/shared/graph-model.js'
import { makeFlow, makeHarness, caller, start, cleanupTempDirs } from './fixtures/harness.js'

// 临时目录：makeHarness 登记，文件结束统一清理
afterEach(cleanupTempDirs)

/**
 * 流程变体：n-a1 入组为 Team 成员（成员无流程连线，仅 Team 卡片有 flow 出入），n-a2 保持普通 agent。
 * 供「组成员回合结束」相关用例共用，避免同一图在多个用例里重复拼装。
 */
function flowWithGroupMember(): WorkflowDocument {
  const flow = makeFlow()
  flow.nodes = flow.nodes.map((n): GraphNode =>
    n.id === 'n-a1'
      ? { ...n, data: { ...(n as RoleNode).data, groupId: 'n-group' } } as RoleNode
      : n,
  )
  flow.nodes.push({
    id: 'n-group',
    kind: 'group',
    position: { x: 0, y: 0 },
    data: { label: 'Team', collabPrompt: '', memberIds: ['n-a1'] },
  })
  // 移除 a1 的流程连线（组内成员不能连流程线），改由 Team 卡片 flow 出入
  flow.lines = flow.lines.filter((l) => l.source !== 'n-a1' && l.target !== 'n-a1')
  flow.lines.push(
    { id: 'lg1', source: 'n-start', target: 'n-group', sourceHandle: 'flow-out', targetHandle: 'flow-in' },
    { id: 'lg2', source: 'n-group', target: 'n-pause', sourceHandle: 'flow-out', targetHandle: 'flow-in' },
  )
  return flow
}

describe('subagent/end 迟到缓冲（wait:true 死锁回归）', () => {
  it('事件早于 childIndex 登记到达：缓冲重试后 wait 等待器仍被唤醒', async () => {
    const h = await makeHarness()
    await h.store.saveWorkflow(makeFlow(), 'session-1', { force: true })

    // 受控 runner：startNodeTask 挂起（模拟官方派发后尚未返回 childId 的窗口）
    let resolveStart!: (value: { childId: string; created: boolean }) => void
    const startGate = new Promise<{ childId: string; created: boolean }>((resolve) => { resolveStart = resolve })
    const gatedRunner: NodeRunner = {
      startNodeTask: async () => startGate,
      interruptChild: (childId, sessionId) => h.runner.interruptChild(childId, sessionId),
      consumeReactCapped: (childId) => h.runner.consumeReactCapped(childId),
    }
    const runtime = new OrchestratorRuntime({
      store: h.store,
      runner: gatedRunner,
      agents: h.agents,
      config: {
        outputFullLimit: 400, documentTextLimit: 200, runIdleTimeoutMs: 500,
        retryLimitDefault: 3, reactIterationLimitDefault: 0,
      },
      logger: { warn: (message) => h.warnings.push(message), info: () => {}, debug: () => {} },
      now: () => h.clock.now,
      newRunId: () => 'run-late',
      uuid: () => 'uuid-late',
    })
    await runtime.startRun({ sessionId: 'session-1', flowId: 'flow-1' })

    // wait:true 阻塞：挂起在 startNodeTask
    const waitPromise = runtime.wfRunNode({ isChild: false, sessionId: 'session-1' }, { nodeId: 'n-a1', wait: true })

    // 关键场景：subagent/end 在 childIndex 登记前到达（此前实现直接丢弃 → 永久挂起）
    await runtime.handleSubagentEnd({
      id: 'child-1',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '完成了' }],
    })
    // 随后 runner 才返回 childId 并完成登记
    resolveStart({ childId: 'child-1', created: true })

    // 缓冲重试（10ms × 20 次上限）应最终命中登记并唤醒等待器
    const result = await Promise.race([
      waitPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('waiter 挂起超时')), 2_000)),
    ])
    expect(result.status).toBe('ok')
    expect(result.nodeId).toBe('n-a1')
    expect(result.output).toBe('完成了')
  })
})

describe('subagent/end 观察回写（§8 #21）', () => {
  it('completed/max-tokens → 节点状态区分（Bug 19：截断不再标记 ok）；其他 stopReason → fail；inflight 清空', async () => {
    const h = await makeHarness()
    const { entry } = await start(h, makeFlow())
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    expect(entry.inflight.has('child-1')).toBe(true)

    // Bug 19：max-tokens = 模型输出被硬截断（内容不完整），不能再视为成功
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason: 'max-tokens', lastAssistantMessage: [{ type: 'text', text: '结论' }] })
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!.status).toBe('fail')
    expect(entry.inflight.has('child-1')).toBe(false)

    await h.runtime.wfRunNode(caller, { nodeId: 'n-a2' })
    await h.runtime.handleSubagentEnd({ id: 'child-2', stopReason: 'error' })
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-a2')!.status).toBe('fail')
  })

  it('completed 仍标记 ok（Bug 19 修复不误伤正常完成）', async () => {
    const h = await makeHarness()
    const { entry } = await start(h, makeFlow())
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '完成' }] })
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!.status).toBe('ok')
  })

  it('未知 childId / 已终止运行：忽略不回写', async () => {
    const h = await makeHarness()
    const { entry } = await start(h, makeFlow())
    await h.runtime.handleSubagentEnd({ id: 'child-unknown', stopReason: 'completed' })
    expect(entry.snapshot.nodes.every((n) => n.status === 'pending')).toBe(true)

    // 启动后收尾：终态化把 running 收敛 fail；随后到达的 end 事件不得覆盖
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    await h.runtime.wfFinish(caller, { status: 'completed' })
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'X' }] })
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!.status).toBe('fail')
  })

  it('子代理重建：旧 child 退役 → 其 end 事件静默丢弃、不回写节点、从 inflight 摘除', async () => {
    const h = await makeHarness()
    const { entry } = await start(h, makeFlow())

    // 第一次派发：节点 n-a1 → child-1
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    expect(entry.inflight.has('child-1')).toBe(true)

    // 配置签名变化：第二次派发替换 child-1（引擎已尽力中断），编排器把旧 child 退役
    h.runner.nextReplacedChildId = 'child-1'
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    expect(entry.inflight.has('child-2')).toBe(true)
    expect(entry.inflight.has('child-1')).toBe(false) // 退役即摘除，不参与空闲看护判定

    // 旧 child 的迟到 end（中断是尽力而为，事件仍可能到达）：不得覆写节点的 running 状态
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '旧配置产出' }] })
    const record = entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!
    expect(record.status).toBe('running')
    expect(record.output ?? '').not.toContain('旧配置产出')

    // 新 child 的 end 正常回写（退役只影响被替换的那个 childId）
    await h.runtime.handleSubagentEnd({ id: 'child-2', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '新配置产出' }] })
    const after = entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!
    expect(after.status).toBe('ok')
    expect(after.outputSummary ?? after.output ?? '').toContain('新配置产出')
  })

  it('未发生重建时 child 不退役：正常 end 仍回写节点 ok', async () => {
    const h = await makeHarness()
    const { entry } = await start(h, makeFlow())
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a2' })
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'A' }] })
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!.status).toBe('ok')
  })

  it('暂停状态下 end 仍回写节点 ok（该节点确实完成）', async () => {
    const h = await makeHarness()
    const { entry } = await start(h, makeFlow())
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    await h.runtime.wfRunNode(caller, { nodeId: 'n-pause' }) // paused
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'A完成' }] })
    expect(entry.snapshot.status).toBe('paused')
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!.status).toBe('ok')
    expect(entry.inflight.size).toBe(0)
  })

  it('软截停（T-022 护栏）：consumeReactCapped 标记 → 节点 react-capped（非失败，正常产出）', async () => {
    const h = await makeHarness()
    await start(h, makeFlow())
    const pending = h.runtime.wfRunNode(caller, { nodeId: 'n-a1', wait: true })
    await vi.waitFor(() => {
      expect(h.runner.calls).toHaveLength(1)
    }, { timeout: 5000 })
    h.runner.capped.add('child-1')
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '软截停结论' }] })
    const result = await pending
    expect(result.status).toBe('ok') // wait 语义：软截停正常产出 → ok
    const node = h.runtime.runSnapshot('run-1')!.nodes.find((n) => n.nodeId === 'n-a1')!
    expect(node.status).toBe('react-capped')
    expect(node.outputSummary).toBe('软截停结论')
    // 标记已消费：二次观察不再判定 react-capped
    expect(h.runner.capped.has('child-1')).toBe(false)
  })

  it('Team 卡片不参与运行事实：成员产出不回写组状态（无聚合）', async () => {
    const h = await makeHarness()
    const flow = makeFlow()
    // a1/a2 入组（成员无 flow 连线，仅 Team 卡片 flow 出入——校验规则 §4.2.5.2 规则 4）
    flow.nodes = flow.nodes.map((n): GraphNode =>
      n.id === 'n-a1' || n.id === 'n-a2'
        ? { ...n, data: { ...(n as RoleNode).data, groupId: 'n-group' } } as RoleNode
        : n,
    )
    flow.nodes.push({
      id: 'n-group',
      kind: 'group',
      position: { x: 0, y: 0 },
      data: { label: 'Team', collabPrompt: '组内通信', memberIds: ['n-a1', 'n-a2'] },
    })
    flow.lines = [
      { id: 'lg1', source: 'n-start', target: 'n-group', sourceHandle: 'flow-out', targetHandle: 'flow-in' },
      { id: 'lg2', source: 'n-group', target: 'n-end', sourceHandle: 'flow-out', targetHandle: 'flow-in' },
    ]
    const { entry } = await start(h, flow)

    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'A' }] })
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a2' })
    await h.runtime.handleSubagentEnd({ id: 'child-2', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'B' }] })

    // 成员各自落待命态；Team 卡片（包裹层）始终保持 pending：不做任何聚合写入
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!.status).toBe('armed')
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-a2')!.status).toBe('armed')
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-group')!.status).toBe('pending')
  })
  it('P0-1 组成员回合结束落 armed（非终态 ok）；非组内 agent 落 ok；armed 终态化收敛为 ok', async () => {
    const h = await makeHarness()
    const { entry } = await start(h, flowWithGroupMember())
    // 组内成员 n-a1 完成 → armed（待命，非终态 ok）
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'A' }] })
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!.status).toBe('armed')
    // 运行收尾终态化：armed → ok（已产出一轮，非失败）
    await h.runtime.wfFinish(caller, { status: 'completed', summary: '完毕' })
    expect(entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!.status).toBe('ok')
  })

  it('P0-1 组成员回合结束落 armed 时，本回合产出必须落盘（下游 ctx 注入的读取源）', async () => {
    const h = await makeHarness()
    const { entry } = await start(h, flowWithGroupMember())
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '成员产出A' }] })
    const member = entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!
    // armed 只是「可被唤醒」的中间态，不代表没有产出：产出落盘失败的后果是
    // 下游节点拿到空串（实验 run 中分诊节点收到零注入）。
    expect(member.status).toBe('armed')
    expect(member.output).toBe('成员产出A')
    expect(member.outputSummary).toBe('成员产出A')
  })
})

describe('subagent/end 结束原因结构化消费（BUG-4）', () => {
  /** 派发节点并以给定 stopReason 结束，返回该节点记录。 */
  async function endNode(stopReason: unknown, lastAssistantMessage?: unknown) {
    const h = await makeHarness()
    const { entry } = await start(h, makeFlow())
    await h.runtime.wfRunNode(caller, { nodeId: 'n-a1' })
    await h.runtime.handleSubagentEnd({ id: 'child-1', stopReason, lastAssistantMessage })
    return entry.snapshot.nodes.find((n) => n.nodeId === 'n-a1')!
  }

  it('error → fail，且回写非空诊断（不再只有裸 stopReason）', async () => {
    const node = await endNode('error')
    expect(node.status).toBe('fail')
    expect(node.stopReason ?? '').toContain('error')
    // 官方 captureLocalResult 在 failureAt 存在时给出 error；节点必须留下可行动说明
    expect((node.stopReason ?? '').length).toBeGreaterThan('error'.length)
    expect(node.turns?.at(-1)?.stopReason).toBe(node.stopReason)
  })

  it('error 的诊断并入 lastAssistantMessage 文本（失败回合的可读线索）', async () => {
    const node = await endNode('error', [{ type: 'text', text: '模型请求 401' }])
    expect(node.status).toBe('fail')
    expect(node.stopReason).toContain('401')
  })

  it('refusal / max-tokens 不误判成功，各自带原因诊断', async () => {
    const refusal = await endNode('refusal')
    expect(refusal.status).toBe('fail')
    expect(refusal.stopReason).toContain('refusal')
    expect((refusal.stopReason ?? '').length).toBeGreaterThan('refusal'.length)

    const capped = await endNode('max-tokens')
    expect(capped.status).toBe('fail')
    expect(capped.stopReason).toContain('max-tokens')
    expect((capped.stopReason ?? '').length).toBeGreaterThan('max-tokens'.length)
  })

  it('aborted 保守判 fail 并带中止诊断；未知原因保守 fail 且标注未知', async () => {
    const aborted = await endNode('aborted')
    expect(aborted.status).toBe('fail')
    expect(aborted.stopReason).toContain('aborted')

    const unknown = await endNode('brand-new-reason')
    expect(unknown.status).toBe('fail')
    expect(unknown.stopReason).toContain('brand-new-reason')
    expect(unknown.stopReason).toMatch(/未知|保守/)
  })

  it('completed 保持原 stopReason 语义（结构化消费不误伤正常成功）', async () => {
    const node = await endNode('completed', [{ type: 'text', text: 'A' }])
    expect(node.status).toBe('ok')
    expect(node.stopReason).toBe('completed')
  })
})

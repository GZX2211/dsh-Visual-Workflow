// tests/host/team/service.test.ts
//
// Team 运行时守卫与成员查找单测（DSH 0.3.0 rc.3）：
//   - 能力守卫：只认 subagents 的 startActivation/sendMessage/interrupt 三能力；
//     仅含已移除的旧三能力（spawnTeammate/listMembers/sendMessage）恒判不可用；
//   - 成员查找：兼容 SubagentListEntry 的 name/label 字段，activity 投影 status。

import { describe, expect, it, vi } from 'vitest'
import { findMemberByName, teamRuntimeLike } from '../../../src/host/team/service.js'
import type { SubagentListEntryLike, TeamMemberViewLike } from '../../../src/host/team/types.js'

/** 最小 ctx fake（只消费 get）。 */
function ctxWith(name: string, value: unknown): { get(key: string): unknown } {
  return { get: (key: string) => (key === name ? value : undefined) }
}

/** subagents 三能力齐全的 fake。 */
function fullRuntime(): Record<string, unknown> {
  return {
    rootOf: vi.fn(),
    capacityOf: vi.fn(() => ({ running: 0, limit: 8 })),
    resolveName: vi.fn(async () => 'member-child-1'),
    listDescendants: vi.fn(async () => []),
    startActivation: vi.fn(async () => ({ childId: 'member-child-1' })),
    sendMessage: vi.fn(async () => undefined),
    interrupt: vi.fn(),
    waitForTreeWork: vi.fn(async () => false),
  }
}

describe('teamRuntimeLike（DSH 0.3.0 subagents 三能力守卫）', () => {
  it('仅含旧三能力（spawnTeammate/listMembers/sendMessage）的 fake → 拒绝（返回 null）', () => {
    const legacy = { spawnTeammate: vi.fn(), listMembers: vi.fn(() => []), sendMessage: vi.fn() }
    expect(teamRuntimeLike(ctxWith('subagents', legacy))).toBeNull()
  })

  it('startActivation/sendMessage/interrupt 三能力齐全的 subagents 面 → 返回该面', () => {
    const runtime = fullRuntime()
    expect(teamRuntimeLike(ctxWith('subagents', runtime))).toBe(runtime)
  })

  it('三能力缺任一 → 返回 null', () => {
    const base = fullRuntime()
    for (const key of ['startActivation', 'sendMessage', 'interrupt']) {
      const missing: Record<string, unknown> = { ...base }
      delete missing[key]
      expect(teamRuntimeLike(ctxWith('subagents', missing))).toBeNull()
    }
  })

  it('服务未挂载 / 非对象 → null', () => {
    expect(teamRuntimeLike(ctxWith('subagents', undefined))).toBeNull()
    expect(teamRuntimeLike(ctxWith('subagents', null))).toBeNull()
    expect(teamRuntimeLike(ctxWith('subagents', 'subagents'))).toBeNull()
  })
})

describe('findMemberByName（兼容 SubagentListEntry name/label + activity→status）', () => {
  it('按 name 命中；activity:\'running\' → status running', () => {
    const entries: SubagentListEntryLike[] = [
      { id: 'lead', kind: 'child', name: 'lead', activity: 'inactive' },
      { id: 'c1', kind: 'child', name: 'm-n-req', label: 'm-n-req', activity: 'running', mode: 'continuable' },
    ]
    const found = findMemberByName(entries, 'm-n-req')
    expect(found?.id).toBe('c1')
    expect(found?.name).toBe('m-n-req')
    expect(found?.status).toBe('running')
  })

  it('按 label 命中（name 为斜杠路径时）', () => {
    const entries: SubagentListEntryLike[] = [
      { id: 'c2', kind: 'child', name: 'lead/m-other', label: 'm-n-be-dev', activity: 'inactive' },
    ]
    expect(findMemberByName(entries, 'm-n-be-dev')?.id).toBe('c2')
  })

  it('diagnostic 行跳过；缺 name/label 的行不命中', () => {
    const entries: SubagentListEntryLike[] = [
      { id: 'd1', kind: 'diagnostic', reason: 'corrupt', name: 'm-n-req' },
      { id: 'c3', kind: 'child', activity: 'running' },
    ]
    expect(findMemberByName(entries, 'm-n-req')).toBeUndefined()
  })

  it('兼容旧 TeamMemberViewLike 行（已带 status/role）原样返回', () => {
    const legacy: TeamMemberViewLike[] = [
      { id: 'old', name: 'm-n-old', role: 'teammate', status: 'inactive' },
    ]
    expect(findMemberByName(legacy, 'm-n-old')?.status).toBe('inactive')
  })

  it('清单缺失或非数组 → undefined', () => {
    expect(findMemberByName(undefined, 'm-n-req')).toBeUndefined()
    expect(findMemberByName(null as unknown as SubagentListEntryLike[], 'm-n-req')).toBeUndefined()
  })
})

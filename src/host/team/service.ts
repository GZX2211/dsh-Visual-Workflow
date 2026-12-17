// src/host/team/service.ts
//
// Team 运行时守卫与成员查找（DSH 0.3.0 rc.3）。
//
// 官方 AgentTeam 创建/通信/名册/等待 API 已全部移除；Team 能力面下沉到 ctx.subagents。
// 能力守卫只认 subagents 原语，缺失返回 null 由调用方降级；成员查找兼容 SubagentListEntry
// 的 name/label 字段并把 activity 投影到 status。

import type { SubagentListEntryLike, TeamMemberViewLike, TeamRuntimeLike } from './types.js'

/** 最小 ctx 形状（只消费 get；与宿主 ctx 结构兼容）。 */
export interface ContextLike {
  get(name: string): unknown
}

/**
 * 解析 Team 运行时面（`ctx.subagents`，rc.3 接管 Team 创建/通信/中断）。
 *
 * 判定条件：三个公开原语齐全——`startActivation`（创建）/`sendMessage`（投递）/
 * `interrupt`（中断，UP/dsh-subagent/src/index.ts:260/384/408）。仅含已移除的
 * `spawnTeammate`/`listMembers`/`sendMessage` 旧三能力的宿主恒判不可用（调用方降级）。
 * 其余能力（rootOf/capacityOf/resolveName/listDescendants）为 rc.3 公开面但非守卫必需，
 * 由调用点在需要时安全使用。
 */
export function teamRuntimeLike(ctx: ContextLike): TeamRuntimeLike | null {
  const service: unknown = ctx.get('subagents')
  if (service === null || typeof service !== 'object') return null
  const candidate = service as Partial<TeamRuntimeLike>
  if (
    typeof candidate.startActivation !== 'function'
    || typeof candidate.sendMessage !== 'function'
    || typeof candidate.interrupt !== 'function'
  ) {
    return null
  }
  return service as TeamRuntimeLike
}

/**
 * 把 SubagentListEntry 递归目录行投影为成员视图（rc.3 无 role/status 字段，
 * 由 activity 派生 status；kind='diagnostic' 行不是可寻址成员，跳过）。
 * 兼容旧 TeamMemberViewLike 行（已带 status/role）原样返回。
 */
export function projectMemberView(entry: SubagentListEntryLike): TeamMemberViewLike | null {
  if (entry === null || typeof entry !== 'object') return null
  if (entry.kind === 'diagnostic') return null
  const legacy = entry as unknown as TeamMemberViewLike
  if (legacy.status !== undefined && legacy.role !== undefined && typeof legacy.name === 'string') {
    return legacy
  }
  const name = String(entry.name ?? entry.label ?? entry.id ?? '')
  if (!name) return null
  return {
    id: String(entry.id ?? ''),
    name,
    role: 'teammate',
    status: entry.activity === 'running' ? 'running' : 'inactive',
    ...(entry.label ? { description: entry.label } : {}),
  }
}

/**
 * 在成员清单中按名字查已有成员（纯函数）。
 *
 * 名字匹配兼容 `name` 与 `label` 两个字段：官方 rc.3 用 `name`（模型可见、可为斜杠路径）
 * 与 `label`（创建时持久标签），插件派生的成员名恒作 label 传入，故两者都可命中。
 * 返回的成员视图 status 由 activity 投影（'running'→running，其余 inactive）。
 */
export function findMemberByName(
  members: readonly (SubagentListEntryLike | TeamMemberViewLike)[] | undefined,
  name: string,
): TeamMemberViewLike | undefined {
  if (!Array.isArray(members)) return undefined
  for (const raw of members) {
    const view = projectMemberView(raw as SubagentListEntryLike)
    if (!view) continue
    // name 命中，或原始 label 命中（name 为斜杠路径时 label 才是派生的成员名）
    const rawLabel = String((raw as SubagentListEntryLike).label ?? '')
    if (view.name === name || rawLabel === name) return view
  }
  return undefined
}

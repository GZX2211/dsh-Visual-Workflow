import type { SubagentListEntryLike, TeamMemberViewLike, TeamRuntimeLike } from './types.js';
/** 最小 ctx 形状（只消费 get；与宿主 ctx 结构兼容）。 */
export interface ContextLike {
    get(name: string): unknown;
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
export declare function teamRuntimeLike(ctx: ContextLike): TeamRuntimeLike | null;
/**
 * 把 SubagentListEntry 递归目录行投影为成员视图（rc.3 无 role/status 字段，
 * 由 activity 派生 status；kind='diagnostic' 行不是可寻址成员，跳过）。
 * 兼容旧 TeamMemberViewLike 行（已带 status/role）原样返回。
 */
export declare function projectMemberView(entry: SubagentListEntryLike): TeamMemberViewLike | null;
/**
 * 在成员清单中按名字查已有成员（纯函数）。
 *
 * 名字匹配兼容 `name` 与 `label` 两个字段：官方 rc.3 用 `name`（模型可见、可为斜杠路径）
 * 与 `label`（创建时持久标签），插件派生的成员名恒作 label 传入，故两者都可命中。
 * 返回的成员视图 status 由 activity 投影（'running'→running，其余 inactive）。
 */
export declare function findMemberByName(members: readonly (SubagentListEntryLike | TeamMemberViewLike)[] | undefined, name: string): TeamMemberViewLike | undefined;

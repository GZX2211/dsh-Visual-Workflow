// src/host/team/index.ts
//
// team 模块公共入口：Team 协同适配的对外契约面（DSH 0.3.0）。
// 只导出纯函数与守卫，不导出任何状态持有者。

export { teamRuntimeLike, findMemberByName, projectMemberView, type ContextLike } from './service.js'
export {
  isTeammateNameValid,
  teammateDescriptionOf,
  teammateNameOf,
  TEAM_MEMBER_DESCRIPTION_MAX_LENGTH,
  TEAM_MEMBER_NAME_MAX_LENGTH,
} from './member-name.js'
export type {
  SubagentListEntryLike,
  TeamActivationSpecLike,
  TeamMemberViewLike,
  TeamRuntimeLike,
} from './types.js'

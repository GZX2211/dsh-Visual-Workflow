/**
 * 官方 SubagentListEntry 的最小消费面（rc.3 递归目录行；control-types.ts:24-59）。
 * - `activity:'running'|'inactive'` 投影为成员 status；
 * - `name`（模型可见名，可能为斜杠路径）与 `label`（创建时持久标签）均用于按名复用匹配；
 * - `kind:'diagnostic'` 行只带 reason，不是可复用成员。
 */
export interface SubagentListEntryLike {
    id: string;
    kind?: 'child' | 'diagnostic';
    activity?: 'running' | 'inactive';
    name?: string;
    label?: string;
    mode?: string;
    reason?: string;
    depth?: number;
    path?: string;
}
/** 成员视图（投影自 SubagentListEntry，供上游编排沿用既有 status 口径）。 */
export interface TeamMemberViewLike {
    id: string;
    name: string;
    role: 'lead' | 'teammate';
    /** running=有回合在执行；inactive=当前无回合；provisioning/failed=旧宿主创建态（rc.3 不产）。 */
    status: 'running' | 'inactive' | 'provisioning' | 'failed';
    description?: string;
    model?: string;
}
/** 子代理激活请求（顶层字段；与 SubagentActivationSpecLike 同形，避免跨模块类型环）。 */
export interface TeamActivationSpecLike {
    provider: string;
    label: string;
    /** 成员名（传给官方 name；同一父下唯一、永久不可复用）。 */
    name: string;
    prompt: Array<{
        type: 'text';
        text: string;
    }>;
    parent: unknown;
    /**
     * 创建期模型路由覆盖（官方 SubagentStartRequest.agentOptions，rc.3 types.ts:185）。
     * 对所有路径可用：官方 manager 据此解析 initialModel 并在创建时交给 agents.create
     * （manager.ts:360-361,409-411）→ 成员首回合即用节点指定模型。
     * 仅在 provider 声明 capabilities.agentOptions 时下发（否则官方抛 UNSUPPORTED_CAPABILITY）。
     */
    agentOptions?: {
        provider?: string;
        model?: string;
        reasoningEffort?: string;
    };
    signal: AbortSignal;
    delivery: 'parent' | 'caller';
}
/** 官方 subagents 运行时面（Team 成员路径消费的原语；rc.3 dsh-subagent/src/index.ts）。 */
export interface TeamRuntimeLike {
    /** 取共享树根（Activity 用 root.id 作 listDescendants/capacityOf 入参，:307）。 */
    rootOf(caller: unknown): unknown;
    /** 名额/并发（`{running,limit}`，:316）。 */
    capacityOf(caller: unknown): {
        running: number;
        limit: number;
    };
    /** 名字 → SessionId（:347）。 */
    resolveName(caller: unknown, name: string, signal: AbortSignal): Promise<string>;
    /** 递归列后代（:465）。 */
    listDescendants(rootSessionId: string, signal?: AbortSignal): Promise<readonly SubagentListEntryLike[]>;
    /** 统一激活入口（:275）。 */
    startActivation(spec: TeamActivationSpecLike): Promise<{
        childId: string;
        messageId?: unknown;
    }>;
    /** 相邻投递（:384）。 */
    sendMessage(sender: unknown, targetId: string, content: Array<{
        type: 'text';
        text: string;
    }>, options: {
        signal?: AbortSignal;
    }): Promise<unknown>;
    /** 尽力中断（:408）。 */
    interrupt(childId: string, authority: {
        kind: 'user';
    } | {
        kind: 'ancestor';
        agent: unknown;
    }): unknown;
    /** 等待树工作收敛（:367；可选增强）。 */
    waitForTreeWork?(root: unknown): Promise<boolean>;
}

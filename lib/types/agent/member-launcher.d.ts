import type { FlowStore } from '../storage/flow-store.js';
import type { RoleNode } from '../shared/graph-model.js';
import type { NodeStartInput, OrchestratorLogger } from '../orchestrator/index.js';
import { type TeamMemberViewLike, type TeamRuntimeLike } from '../team/index.js';
import type { ChildPromptSetup } from './prompt-setup.js';
import type { ChildToolFilterSetup } from './child-tool-filter.js';
import type { ModelSelectionSetup } from './model-selection.js';
import type { AgentsServiceLike, SubagentsServiceLike, ToolsView } from './runner.js';
import type { ReactGuardBridge } from './guards.js';
/** 成员启动结果（编排器据此登记事件归属与节点状态）。 */
export interface TeamMemberStartResult {
    /** 成员会话 id = 子代理 childId（resolveName 解析结果 / startActivation 返回）。 */
    childId: string;
    /** 成员名（模型可见 name/label）。 */
    target: string;
    /** true = 复用既有成员（本次仅派发新任务）；false = 本次新建。 */
    created: boolean;
}
/** 成员启动器依赖（纯函数经注入传入，避免与 runner 形成运行时循环依赖）。 */
export interface TeamMemberLauncherDeps {
    store: FlowStore;
    /** agents 服务惰性解析（取会话根 Agent 作为 subagents 树根/caller）。 */
    agents: () => AgentsServiceLike | null;
    /** subagents 服务惰性解析（provider 探测）。 */
    subagents: () => SubagentsServiceLike | null;
    /** Team 运行时面惰性解析（rc.3 下沉到 ctx.subagents）；null 即降级为普通子代理。 */
    teams: () => TeamRuntimeLike | null;
    toolsView: ToolsView;
    /** 全局关闭工具快照（取值前由宿主保证已跨进程刷新）。 */
    toolSwitches?: () => ReadonlySet<string> | Promise<ReadonlySet<string>>;
    react: ReactGuardBridge;
    modelSelection: ModelSelectionSetup;
    toolFilter: ChildToolFilterSetup;
    promptSetup: ChildPromptSetup;
    /** 名额上限兜底（官方 capacityOf(root).limit 优先；config.ts teamMemberLimit 镜像）。 */
    memberLimit: number;
    logger?: OrchestratorLogger;
    /** 成员工具白名单解析（与普通节点路径同源：resolveAgentTools）。 */
    resolveTools: (input: {
        node: RoleNode;
        sessionId: string;
        flowId: string;
        disabledTools?: ReadonlySet<string>;
        mode?: 'mode1' | 'mode2';
    }) => Promise<string[]>;
    /** 角色 Prompt 实际文本解析（resolveRolePrompt）。 */
    resolveRolePrompt: (node: RoleNode) => Promise<string>;
    /** 延续子代理 provider 探测（detectSubagentProvider）。 */
    detectProvider: (service: SubagentsServiceLike) => string | null;
    /** 子代理组成签名（nodeChildSignature）。 */
    signatureOf: (node: RoleNode, resolvedTools: string[], rolePrompt: string, injectSystemPrompt: boolean, injectToolSections: boolean, collabPrompt: string) => string;
}
/**
 * Team 成员启动器（rc.3 subagents 原语；能力不可用时由调用方降级为普通子代理）。
 *
 * 内存表：成员组成签名 + 成员状态缓存（因官方 listDescendants 异步，而上游
 * teamMemberStatusOf 缝为同步契约——后者读最近一次 start 发现时缓存的 status）。
 */
export declare class TeamMemberLauncher {
    private readonly deps;
    /** 成员名 → 上次生效的组成签名。 */
    private readonly memberSignatures;
    /** 成员名 → 最近一次 listDescendants 发现的 status（供同步 memberStatusOf 读取）。 */
    private readonly memberStatusCache;
    constructor(deps: TeamMemberLauncherDeps);
    /**
     * Team 路径是否可用（成员启动路径选择与协作块文案的唯一判据）。
     * 条件：Team 运行时面可用 + 根 Agent 存活 + 官方 Team 工具面下发给成员 + 可用 provider。
     */
    available(sessionId: string): boolean;
    /**
     * 启动（或复用）一个成员节点的 subagents 成员并派发本轮任务。
     * @returns 成员启动结果；Team 面或根 Agent 不可用时返回 null（调用方降级）。
     */
    start(input: NodeStartInput): Promise<TeamMemberStartResult | null>;
    /** 会话根 Agent（subagents 树 caller/lead）：不存在即无法启动团队。 */
    private rootAgentOf;
    /** 复用投递的目标 SessionId：resolveName 优先，目录行 id 兜底。 */
    private resolveTarget;
    /** capacityOf(root) 安全读取（能力缺席/抛错 → null，由调用方用 config 兜底）。 */
    private capacityOfSafely;
    /** 从目录行统计成员数（capacityOf 缺席时的兜底，diagnostic 行不计）。 */
    private countTeammates;
    /** 按最近一次发现的目录行刷新同步状态缓存。 */
    private refreshStatusCache;
    /**
     * 某成员节点的最近已知状态（同步缝；权威源为 listDescendants 的 activity 投影缓存）。
     * 返回 null：Team 面不可用、或该节点尚无可寻址成员（未创建 / 已降级）。
     */
    memberStatusOf(sessionId: string, nodeId: string): TeamMemberViewLike['status'] | null;
    /** 成员当前模型选择（官方 AgentModel 的步进固化值；旧核返回 null）。 */
    private currentSelectionOf;
    /**
     * 应用成员级组成：留存（供重发布重装）、提交模型选择并登记本轮护栏上限。
     *
     * 新核（0.2.2+）必须在本回合派发前经官方 `agent.model.select()` 提交——官方在步进准备
     * 阶段固化 selection，派发后再写只能等下一轮；旧核由贡献的 agent/request 瀑布接管。
     *
     * 与创建期 agentOptions 的关系：创建路径已把同一选择交给官方（initialModel），
     * 此处的 select 因值相同而是幂等空操作；复用路径（成员已存在）只能靠它改选。
     * 能力位不支持而降级时，成员多为外部后端（非本地 Agent），此处取不到官方 Agent，
     * select 自然不生效——成员保持官方继承路由。
     */
    private applyMemberComposition;
    /** 记录成员组成签名（首次）。 */
    private rememberSignature;
    /**
     * 成员组成签名变化告警（不重建成员）。
     */
    private reportSignatureChange;
}

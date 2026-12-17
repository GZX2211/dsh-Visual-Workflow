# 03 · DSH 0.3.0-rc.3 适配方案（规划产出 · 待管理者与用户确认）

> 规划员产出，阶段 #3。严格遵循 `docs/collab/00-团队协作规范.md`：事实优先、单一写入者、TDD 红-绿-重构、阶段门禁不可跨越。
> 本方案只建立在 00/01/02 三份确证材料与本地 rc.3 官方源码复核之上，不臆测 API。
> **写入边界**：本任务唯一写入文件为本文；`src/`、`tests/`、`package.json`、`pnpm-lock.yaml` 的改动全部留给 #4/#5/#6 在方案获批后执行。
>
> 下文 `UP/` = `.tmp/upstream-src/dsh/node_modules/@deepseek-ai/`（0.3.0-rc.3 解包源码）；行号均为 rc.3 原文，02 文档已逐项复核。
> 基线事实：`engines.dsh = ">=0.2.1-rc.2 <0.3.0"`（`package.json:34`）；`pnpm check = typecheck && test && build && client-smoke`（`package.json:79`）；`tsc -p tsconfig.host.json --noEmit` 基线 EXIT 0（Node `D:\dsh\resources\runtime\primary-runtime\dependencies\node\bin\node.exe` = v24.22.3）；Host/Client 独立 TS Program（5 个 tsconfig）。

## 目录

1. [目标与验收定义](#1-目标与验收定义)
2. [适配总览](#2-适配总览)
3. [三路开发任务分解](#3-三路开发任务分解)
4. [BUG / 异常修复清单（Task#6）](#4-bug--异常修复清单task6)
5. [TDD 执行纪律](#5-tdd-执行纪律)
6. [阶段验收门禁](#6-阶段验收门禁)
7. [风险与回退](#7-风险与回退)

---

## 1. 目标与验收定义

### 1.1 目标

将插件从 `dsh >=0.2.1-rc.2 <0.3.0` 适配到 `0.3.0-rc.3`，主攻**父代理/子代理协同架构**（`ctx.agents` 统一创建恢复、Team 通信下沉到 `ctx.subagents`、工具注册表 Native/PTC 化、SessionData 拆分），修复 1+ 月未维护期间官方 API 变更导致的 BUG，达到可运行、无严重 bug。

### 1.2 "可运行无严重 bug" 的代理指标

真机挂载验证由用户自行完成（用户决策①，本方案不改 desktop profile）。因此"可运行无严重 bug"用三条**可在本机证伪的代理指标**定义，全部满足才视为达成：

| 指标 | 判据 | 命令 / 产物 |
|---|---|---|
| G1 构建链全绿 | `pnpm check` 全绿（typecheck 四道 Program + test + build + client-smoke） | `pnpm check`（`package.json:79`）EXIT 0 |
| G2 关键 seam 有契约覆盖 | 7 类失效 API 各有 RED→GREEN 回归测试；关键协同 seam（创建/投递/中断/工具可见性/事件窗口）有 contract 或 host 单测锁定 | `tests/contract/dsh-030-api-surface.test.ts`（新增）+ 各 host 单测 |
| G3 无残留失效调用 | 源码扫描对全部已失效 API 零命中（白名单见 §6.3） | grep 契约测试 + 人工复核 |

补充约束：任一 `src/` 改动必须 `pnpm typecheck` + `pnpm test` 通过（00 §4）；基线 `tsc -p tsconfig.host.json --noEmit` EXIT 0 是回归对照点，任何改动后不得劣化。

---

## 2. 适配总览

### 2.1 版本约束改动（`package.json:33-35`）

- **建议值**：`"engines.dsh": ">=0.3.0-rc.3 <0.4.0"`。
- **理由**：
  - 下界取**确证版本**：02 全部 API 形态均以 rc.3 本地源码复核（02 §5）；低于 rc.3 的 0.3.0-alpha/rc.1/rc.2 在 `agent-loop`/声明式 agents/工具注册等处仍有差异（02 §0），插件只对已验证的 rc.3 起承诺兼容。
  - 上界 `<0.4.0`：沿用现行"次版本开区间"策略（`>=0.2.1-rc.2 <0.3.0` 的写法），0.4.0 属下一个次版本、按 semver 预期含 breaking，未验证前不声称兼容；rc/alpha 预发布落在 0.3.x 区间内自然覆盖。
- **联动**：`tests/contract/package-contract.test.ts:113-117` 的断言须同步改为新值（红灯先行）。
- 注意：`cordis.patch.yml`、`serve.patch.yml` 内无版本号字符串（均为顶层数组，`package-contract.test.ts:149-160` 断言形态），无需改版本内容。

### 2.2 peer / devDeps 是否需调整（对照官方 cordis 4.2.1）

- **结论：peerDependencies 与 devDependencies 均无需强制调整。**
- 依据：
  - `peerDependencies`（`package.json:48-51`）为 `@deepseek-ai/cordis: "*"` 与 `@deepseek-ai/schemastery: "*"`，`*` 已同时容纳 lockfile 的 4.0.1（`pnpm-lock.yaml:11-13`）与官方 4.2.1（`UP/cordis/package.json`）。
  - W-05 零官方运行时依赖：`dependencies` 仅 `@huggingface/transformers`（`package.json:52-54`），契约测试锁定此不变（`package-contract.test.ts:120-129`）。cordis 仅作宿主共享 peer，不在运行时 import。
  - Cordis 4.2.1 相对插件用法无破坏：插件全仓无 `ctx.emit`（01 §3.5），故"聚合抛错"无直接影响；`loader.entries()`/`loader.await()` 仍在（`UP/cordis-plugin-loader/src/config/tree.ts:101/117`）；`Service`/`[Service.init]`/`ctx.plugin`/`ctx.effect`/`ctx.on`/`ctx.inject` 语义保持（02 §2.7）。
- **可选（低优先级，不阻塞）**：若 PCU 希望 dev 期与官方对齐，可 `pnpm update @deepseek-ai/cordis` 把 lockfile 4.0.1 → 4.2.1（仍不改 peer 的 `*`）。风险：registry 可达性 / 离线环境；且 lockfile 仅是 dev-time peer 解析、不随包发布。列为"锦上添花"，不得因它阻塞 §1 门禁。
- schemastery `^3.18.1`（`package.json:60`）保持：Config schema（`config.ts`）在当前版本编译通过，无 breaking 证据。

### 2.3 补丁层是否需要变

- **无需变化。** Web 挂载层 `cordis.patch.yml:8-44` 与 `serve.patch.yml`（顶层空数组）的键与形态均未在 rc.3 breaking 面内（02 §1）；契约测试 `package-contract.test.ts:149-160` 与 `cordis-patch.test.ts` 继续守护。用户决策①明确不改 desktop profile，本方案遵循。

### 2.4 失效 API 7 类 → 三路归属总表

| # | 失效 API（02 §6） | 涉及文件 | 归属任务 |
|---|---|---|---|
| ① | Team `spawnTeammate/listMembers/sendMessage` | `team/{service,types,index}.ts`、`agent/member-launcher.ts`、`visual-workflow-host.ts` | **#4** |
| ② | `startActivation` 的 `request:{}` 包装层 | `agent/runner.ts`、`agent/agents-host.ts`（守卫） | **#4** |
| ③ | `tools.schemas(scope)` | `agent/runner.ts`、`api/catalog.ts` | **#4**（runner）/ **#5**（catalog） |
| ④ | `agents.roots()` | `agent/runner.ts`、`api/catalog.ts` | **#4**（runner）/ **#5**（catalog） |
| ⑤ | `queuePrompt`/`startContinuable` 兜底 | `agent/runner.ts`、`agent/agents-host.ts`、`visual-workflow-host.ts` | **#4** |
| ⑥ | `interrupt` authority 多余 `parentSessionId` | `agent/runner.ts` | **#4** |
| ⑦ | `session.eventAt` deprecated | `agent/agents-host.ts`、`service/openai-api.ts` | **#4**（agents-host）/ **#5**（openai-api） |

---

## 3. 三路开发任务分解

### 3.0 文件所有权表（冲突规避 · 单一写入者）

方案获批后，同一时刻每个文件只有一名所有者；下表在方案层登记（00 §4 要求）。跨文件 seam 的接口变更由管理者仲裁同步。

| 所有者 | 独占写入文件（src） | 独占写入测试（tests） |
|---|---|---|
| **#4 代理协同** | `agent/runner.ts`、`agent/agents-host.ts`、`agent/member-launcher.ts`、`agent/child-tool-filter.ts`、`agent/guards.ts`、`team/{service,types,index}.ts`、`visual-workflow-host.ts` | `host/agent/{runner,agents-host,member-launcher,child-tool-filter,guards}.test.ts`、`host/team/service.test.ts`、`host/visual-workflow-host.test.ts` |
| **#5 其余 breaking** | `api/catalog.ts`、`service/openai-api.ts`、`sessions/session-provider.ts`、`package.json`、`pnpm-lock.yaml`（可选） | `host/api/catalog.test.ts`、`host/service/openai-api.test.ts`、`host/sessions/session-provider.test.ts`、`contract/package-contract.test.ts`、`contract/dsh-030-api-surface.test.ts`（新增） |
| **#6 BUG 修复** | `orchestrator/runtime-observe.ts`、`orchestrator/watchdog.ts`、`http-io.ts`、`tools/infrastructure/tool-switches.ts` | `host/orchestrator/{runtime-observe,watchdog}.test.ts`、`host/http-io.test.ts`、`host/tools/infrastructure/tool-switches.test.ts` |

> 说明：`orchestrator/` 在 00 §3 名义归 #4；本方案按"按方案分配"条款把其中的 BUG 健壮性文件划给 #6，因 #4 的核心改动不触及 `runtime-observe.ts`/`watchdog.ts`。#4 仅读写 runner 内部对 `NodeRunner`/`consumeCapped` 的调用契约（不改 orchestrator 文件）。此划分已在本表登记，若管理者另有裁决以裁决为准。
> 注：部分 BUG 项（run_code 剔除、child visibility、事件监听器不抛错、cold resume restore）与被改文件同址，随 #4/#5 一并修复并在 §4 清单标注 owner，#6 不重复写这些文件。

---

### 3.1 Task #4 — 代理协同（核心，主攻方向）

**涉及文件**：`src/host/agent/{runner,agents-host,member-launcher,child-tool-filter,guards}.ts`、`src/host/team/{service,types,index}.ts`、`src/host/visual-workflow-host.ts`；对应 `tests/host/agent/*`、`tests/host/team/service.test.ts`、`tests/host/visual-workflow-host.test.ts`。

#### C4-A · Team 服务语义重写为 subagents 原语（失效项 ①）

- **当前形态**：`agentTeamsServiceLike(ctx)` 守卫 `spawnTeammate/listMembers/sendMessage` 三能力（`team/service.ts:24-36`）；`AgentTeamsServiceLike` 声明这三方法（`team/types.ts:62-70`）；`TeamMemberLauncher.start()` 用 `listMembers` 复用、`spawnTeammate` 新建、`sendMessage` 投递（`member-launcher.ts:150/178/199/209`）；名额预检用 `memberLimit` 数 teammate 行（`:184-193`）；宿主 `sendToTeammate` 调 `teams.sendMessage`（`visual-workflow-host.ts:441-456`）。
- **目标形态**：团队路径不再依赖已删除的 `ctx.agentTeams.*`。成员发现改 `subagents.listDescendants(root.id)`（按 `name`/`label` 匹配，`activity` 映射 status）；新建改 `subagents.startActivation({prompt,parent,...})`；投递改 `subagents.sendMessage(sender,targetId,content,{signal})` + `resolveName(caller,name,signal)` 解析名字→SessionId；名额改 `capacityOf(root)`（`{running,limit}`）；中断/等待下沉到 `interrupt` + `waitForTreeWork`。`team/service.ts` 导出新的Runtime 守卫（如 `teamRuntimeLike(ctx)`），`team/types.ts` 的 `TeamMemberViewLike` 映射到 `SubagentListEntry` 的 `{id,name?,label?,activity,mode}`。
- **官方依据**：`UP/dsh-agent-team/src/index.ts:94-161`（TeamService 仅 `isEnabled/setEnabled/createTask/getTask/listTasks/updateTask`）；`:35/:62-69`（`REMOVED_CONFIG_KEYS = maxMembers/maxMessageBytes/disposalTimeoutMs`，配置被拒）；`UP/dsh-subagent/src/index.ts:260/307/316/347/367/384/408/465`（startActivation/rootOf/capacityOf/resolveName/waitForTreeWork/sendMessage/interrupt/listDescendants）；`UP/dsh-subagent/src/list-children.ts:18-25/:43-59`（DescendantEntry/ListEntry）；`UP/dsh-subagent/src/projection-types.ts:10-32`（`label`/`name`/`activity`）；02 §2.4 第 4 条。
- **TDD 红灯**（`tests/host/team/service.test.ts`）：
  - `teamRuntimeLike 拒绝仅含旧三能力的 fake（spawnTeammate/listMembers/sendMessage）` → 断言返回 null。
  - `teamRuntimeLike 仅认 startActivation/sendMessage/interrupt 三能力齐全的 subagents 面` → 断言缺任一返回 null。
  - `findMemberByName 兼容 SubagentListEntry 的 name/label 字段，activity 映射 running/inactive` → 断言按 name 命中、`activity:'running'`→status running。
  - （`tests/host/visual-workflow-host.test.ts`）`sendToTeammate 经 subagents.resolveName + sendMessage，不再调用 ctx.agentTeams` → 断言 spy 收到 targetId 且无 agentTeams 调用。
- **绿灯实现要点**：能力守卫收窄到 subagents 面；`member-launcher` 把 `listDescendants` 结果投影为旧 `TeamMemberViewLike` 形状以最小化上游编排改动；`memberLimit` 预检改用 `capacityOf().limit`（`config.ts:56/73` 的 `teamMemberLimit` 保留为镜像/兜底，注释更新为"官方 capacityOf.limit 优先"）。`sendToTeammate` 先 `resolveName` 再 `sendMessage`，signal 缺省给永不中止信号（沿用 `:450-455`）。
- **重构注意**：`shared/protocol.ts:298-307` 的 9 个 Team 工具名仍注册在成员自身 scope（不进 allow，见 `runner.ts:461`）；由 #5 的 catalog 判据决定展示，不改协议常量。`member-name.ts` 的命名规则保持（成员名不可复用语义不变）。

#### C4-B · startActivation 顶层化 + interrupt authority（失效项 ②⑥⑤）

- **当前形态**：`SubagentActivationSpecLike` 含 `request:{prompt,parent,agentOptions?}`（`runner.ts:133-149`）；调用点传 `{provider,label,request:{...},signal,delivery:'parent'}`（`:794-809`）；`startContinuable` 兜底分支（`:151-163/:812-824`）；`interrupt(childId,{kind:'user',parentSessionId:sessionId})`（`:184/:679`）；`deliverReuse` 的 `queuePrompt` 兜底（`:723-727`）；宿主 `followupChild` 的 `queuePrompt`（`visual-workflow-host.ts:422-425`）。
- **目标形态**：spec 顶层字段 `{provider,label,prompt,parent,agentOptions?,signal,delivery,cwd?,agentPreset?}`，删除 `request` 包装层与 `persona/toolFilter`；删除 `startContinuable`/`queuePrompt` 兜底；`interrupt` authority 仅 `{kind:'user'}`（或 `{kind:'ancestor',agent}`）。
- **官方依据**：`UP/dsh-subagent/src/types.ts:37-54`（`SubagentActivationSpec` 继承 `SubagentStartRequest`，`delivery` 为顶层字段）、`:89-91`（authority 无 parentSessionId）、`:152-199`（`SubagentStartRequest` 顶层 `prompt/parent/agentOptions/cwd/agentPreset/maxDepth`，无 request 层）；`UP/dsh-subagent/src/index.ts:275-292`（startActivation 强制 `agents.get(spec.parent.id) === spec.parent`，否则 `UNAUTHORIZED`）、`:200`（无 startContinuable/queuePrompt/list）、`:408`（interrupt 同步签名）；02 §2.2。
- **TDD 红灯**（`tests/host/agent/runner.test.ts`，沿用已有 fake 结构 `:748-780`）：
  - `startActivation 以顶层 prompt/parent/agentOptions 传参，request 包装层消失` → 断言 spy 首参无 `request` 键、含顶层 `prompt` 与 `parent`。
  - `startActivation 的 parent 为 agents.get(sessionId) 同一 live Agent 对象` → 断言 `toBe` 引用相等（对齐 UNAUTHORIZED 强校验）。
  - `仅有 startContinuable 的旧宿主被判定不支持创建` → 断言抛"缺少 startActivation"明确错误。
  - `interruptChild 只传 {kind:'user'}，无 parentSessionId` → 断言 authority 深等于 `{kind:'user'}`。
  - `deliverReuse 仅 sendMessage 即可派发（queuePrompt 缺席不报错）` → 断言 sendMessage 被调用一次。
  - （`tests/host/visual-workflow-host.test.ts`）`followupChild 仅 sendMessage，无 queuePrompt 分支` → 断言。
  - （`tests/host/agent/agents-host.test.ts`）`subagentsServiceLike 三能力守卫不含 startContinuable/queuePrompt` → 断言 fake 仅含旧方法时返回 null。
- **绿灯实现要点**：`ensureNodeChild`（`:791-826`）改为单层 `startActivation`，保留 `promptSetup.withPending` 包裹与 `delivery:'parent'`；首条 prompt 仍为完整任务块（`:790`）；删除 `toolFilter` 传参（白名单由 `agent/created` 窗口自装，见 C4-E）；`interruptChild` 保持 `void` 返回与 Promise 兼容（`:680-682`），签名 `(childId, sessionId)` 不变以兼容 `orchestrator/runtime-lifecycle.ts:30` 调用方，仅不再使用 sessionId。
- **重构注意**：3 处 fake（`runner.test.ts:684-780`）需同步；头部取证注释（`:6-10`）更新为 rc.3 行号；`delivery:'parent'` 语义（结算通知）保持。

#### C4-C · `tools.schemas` → `getAll` 与 `agents.roots` → `list`（失效项 ③④）

- **当前形态**：`ToolsServiceLike.schemas(scope)`（`runner.ts:189-193`），守卫检查 `schemas`（`:286-292`），`visibleToolNames`/`presetToolNames`/`agentToolNamesSync` 均读 `schemas`（`:306-317/:377/:408`）；`visibleToolNames` 用 `agents.roots?.()` 枚举存活根（`:320-338`）。`AgentServiceLike` 声明可选 `roots`（`:127-131`）。
- **目标形态**：工具读取统一 `ctx.tools.getAll(scope)`（返回 `ToolDefinition[]`，取 `.name`）；根 Agent 枚举改 `agents.list()`；守卫改检查 `getAll`。
- **官方依据**：`UP/dsh-tools/src/index.ts:387`（`getAll(scope?)`）、`:262`（`schemas/definitions/resolve/executable` 全移除）、`:583`（`guard` 保留）、`:273`（`restrict` 保留）；`UP/dsh-tools/src/schema.ts:559-561`（defineTool 产物含 `name`）；`UP/dsh-agent/src/index.ts:656`（`list()`）、无 `roots/isOwnedBy`（02 §2.1）；升级指南 `tool-registry-roots/guide.zh.md:14-16,28`。
- **TDD 红灯**（`tests/host/agent/runner.test.ts`）：
  - `visibleToolNames 在 fake 仅提供 getAll 时读到全局+preset 工具名` → 断言去重后的工具名数组。
  - `agentToolNamesSync 用 getAll(scope) 且 scope 为 agent 对象本身（非 agent.ctx）` → 断言 spy 收到的 scope `toBe(agents.get(sessionId))`。
  - `presetToolNames 用 getAll(lease.key) 且读后释放租约` → 断言 getAll 以 key 调用、asyncDispose 被调用。
  - `visibleToolNames 用 agents.list() 枚举存活根（无 roots）` → 断言 getAll 收到每个 `list()` 返回的 agent。
- **绿灯实现要点**：`ToolsServiceLike` 改 `getAll(scope?)`；三处读取改 `getAll`，Name 提取沿用 `name ?? title`；`collect(scope)` 逻辑与 preset 租约释放（`releasePresetLease`）保持；`roots?.()` → `list?.()`。scope key 必须是 agent 对象本身（历史坑，`:280-281` 注释保留）。
- **重构注意**：`getAll` 返回 `readonly ToolDefinition[]`，读前判 `Array.isArray`；保留对 `run_code`/`TEAM_TOOL_NAMES` 的剔除（`resolveAgentTools:499`，见 §4 BUG-1）。

#### C4-D · 事件流 `eventAt` → `readEvents`（失效项 ⑦，agents-host 侧）

- **当前形态**：`scanLatestSessionEvent` 用 `seq` + `eventAt(index)` 倒序扫描，兜底 `events` 数组（`agents-host.ts:27-52`），供 `latestTurnEnd`/`latestRootAssistantText`（`:124/:145`）使用。
- **目标形态**：优先 `await session.readEvents(from,to)` 读取事件切片；`eventAt`/`snapshotEvents`/`ownEvents` 已 deprecated，不再作为首选；保留对旧双形状的降级守卫（读取失败返回 null）。因 `readEvents` 为异步，需把调用链改为 async。
- **官方依据**：`UP/dsh-session-data/src/data.ts:160-255`（`readEvents(from?,toExclusive?)`；`:186/:196` 的 `eventAt`/`snapshotEvents` 与 `UP/dsh-session/src/session.ts:78/90/107` 的 `eventAt/snapshotEvents/ownEvents` 均标 `@deprecated`）；02 §2.5。
- **TDD 红灯**（`tests/host/agent/agents-host.test.ts`，已有 `rc1Session` fixture `:23-24`）：
  - `latestTurnEnd 用 readEvents 读到 turn/end 并翻译 blocked→error(TURN_BLOCKED)` → 断言返回的 `TurnEndInfo`。
  - `session 仅有 deprecated eventAt 时仍降级可读（兼容旧宿主）` → 断言不抛错、结果一致。
  - `readEvents 抛出时降级 null（辅助路径不影响运行）` → 断言返回 null。
- **绿灯实现要点**：`scanLatestSessionEvent` 改 async，先 `readEvents(from,length)`；保留 200 条回看上限（`SESSION_EVENT_LOOKBACK`）；调用方 `latestTurnEnd`/`latestRootAssistantText` 改 async 并同步改 `orchestrator/watchdog.ts` 调用（该调用在 #6 文件，故接口变更须管理者仲裁：由 #4 改 `AgentHost` 接口声明 + 通知 #6 适配，或保留同步包装）。**冲突规避决策**：为避免跨 #4/#6 接口竞态，本方案选择——`CordisAgentHost` 保留现有同步 `latestTurnEnd/latestRootAssistantText` 契约（继续兼容 `eventAt` 降级），仅**新增**异步 `readEvents` 优先路径的可选增强；若 rc.3 真机上 `eventAt` 被证明不可用，再由管理者发起跨任务接口变更。此项列为 §7 风险 R4。
- **重构注意**：`TurnEndInfo` 7 种 kind 翻译口径（`agents-host.ts:109-136`）保持不变；同步/异步抉择见上。

#### C4-E · 子代理作用域装配复核（child visibility / cold resume / 事件窗口）

- **当前形态**：`onAgentCreated` 在 `agent/created` 窗口安装四类贡献（`visual-workflow-host.ts:359-380`），`onAgentDisposed` 仅撤销 scope、保留 `childPromptStates`（`:391-397`）；`child-tool-filter.ts` 的 `remember/restore` 供冷恢复重装 allow；`childVisibilityContribution` 用 `deny` 隐藏工具（`runner.ts:941-959`）；`guards.ts` 用 `tools.guard` 软截停。
- **目标形态**：机制方向正确、保持（`tools.restrict/guard` 在 rc.3 均保留，`UP/dsh-tools/src/index.ts:273/583`）；官方 `startActivation` 不接受 `toolFilter`（`UP/dsh-subagent/src/types.ts:152-199`），白名单必须在 `agent/created` 窗口自装 —— 插件现实现即如此，路径正确（02 §2.2/§6 保留项）。本路只做复核 + 回归测试，不改机制。
- **官方依据**：`UP/dsh-subagent/src/child-agent.ts:127-144`（`childSessionMeta`：cwd/parentSession/origin:'subagent'/delegationDepth/agentPreset）、`:153/:213`（工具过滤现行机制为 `childCtx.tools.restrict`，`toolFilter` 仅冷恢复复施）；`AgentSetup` void 约定（`UP/dsh-agent/src/index.ts:41-58`、`UP/dsh-agent-loop/src/index.ts:403-405` 的 `setupCommit?.commit()`）。
- **TDD 红灯**（`tests/host/agent/child-tool-filter.test.ts`、`guards.test.ts`、`visual-workflow-host.test.ts`）：
  - `restore 按 childId 重装 allow 且在 agent/disposed 后 childPromptStates 不删` → 断言冷恢复再次 `agent/created` 时重装 restrict。
  - `contribution 对 CHILD_AGENT_HIDDEN_TOOLS 做 deny，未注册工具抛错时退回三常驻工具` → 断言两次 restrict 调用的 filter。
  - `onAgentCreated 监听器不抛错（贡献安装逐项 try/catch）` → 断言即使某 contribution 抛错，处理器仍 resolve（官方 `ctx.serial` 监听器抛错会让创建失败）。
- **绿灯实现要点**：仅当红灯暴露真实缺陷时改实现；否则以测试固化现有正确行为。
- **重构注意**：不改变 `ChildToolFilterSetup`/`ReactGuardBridge` 对外契约；`setup` 返回 void 的约定（`session-provider.ts:61-83`）由 #5 复核。

---

### 3.2 Task #5 — 其余 breaking changes

**涉及文件**：`src/host/api/catalog.ts`、`src/host/service/openai-api.ts`、`src/host/sessions/session-provider.ts`、`package.json`、`pnpm-lock.yaml`（可选）；对应 tests + 新增 contract scan。

#### C5-A · 版本约束与契约红灯（§2.1）

- **当前形态**：`package.json:34` `>=0.2.1-rc.2 <0.3.0`；契约断言 `package-contract.test.ts:113-117` 锁旧值。
- **目标形态**：`>=0.3.0-rc.3 <0.4.0`，断言同步。
- **TDD 红灯**（`tests/contract/package-contract.test.ts`）：`engines.dsh 声明 0.3.0-rc.3 起的兼容范围` → 断言新字符串；原有 peer/deps 断言保持全绿（W-05 不破）。
- **绿灯实现要点**：改 `package.json` 一行 + 断言一行；不动 exports/files/dsh 元数据。
- **重构注意**：无。

#### C5-B · catalog 工具/根 Agent 读取迁移（失效项 ③④）

- **当前形态**：`allToolSchemas` 用 `tools.schemas(scope)` 收集（`catalog.ts:109-126`）与 `agents.roots?.()`（`:127-146`）；Team 9 工具补登记判据 `agentTeamsServiceLike(ctx) !== null`（`:181`）。
- **目标形态**：`tools.getAll(scope)` 收集；`agents.list()` 枚举；Team 工具补登记判据改为"工具面可见"（`agentToolNames.includes(TEAM_TOOL_NAMES[0])` 或复用 runtime 守卫），因 `ctx.agentTeams` 旧服务恒不可用。
- **官方依据**：同 C4-C（工具 `getAll`/`agents.list`）；`TEAM_TOOL_NAMES` 注册在成员自身 scope（`runner.ts:453-461`/`shared/protocol.ts:298-307`）。
- **TDD 红灯**（`tests/host/api/catalog.test.ts`）：
  - `allToolSchemas 在 fake 仅提供 getAll 时列出工具（含 run_code 剔除）` → 断言返回工具名集合不含 `run_code`。
  - `agents.list() 返回的 agent scope 工具被并入目录` → 断言。
  - `无 agentTeams 旧服务但工具面含 spawn_teammate 时，9 个 Team 工具仍补登记` → 断言。
- **绿灯实现要点**：`getAll` 判空 + `Array.isArray`；保留 preset 租约释放（`:147-169`）；保留 `run_code` 过滤（`:191-194`）。
- **重构注意**：与 #4 共用"scope key = agent 对象"语义，勿传 `agent.ctx`。

#### C5-C · openai-api `eventAt` 迁移（失效项 ⑦，service 侧）

- **当前形态**：`sessionEventLengthOf`（用 `seq`/`events`）与 `sessionEventAt`（用 `eventAt(index)`）（`openai-api.ts:41-67`）供流式增量/终态检测。
- **目标形态**：优先 `await session.readEvents(from,to)`；`eventAt` 降为兼容兜底。因该模块为 async 流式路径，改动成本可控。
- **官方依据**：同 C4-D（`dsh-session-data/src/data.ts:160-255`，deprecated 标记）。
- **TDD 红灯**（`tests/host/service/openai-api.test.ts`）：
  - `readEvents 提供增量事件时 SSE 流正确推送且终态判定正确` → 断言帧序列/终态。
  - `仅 eventAt 的旧 session 仍可降级读取` → 断言不回归。
- **绿灯实现要点**：`sessionEventAt` 增 async 优先路径；异常降级保持（`:62-64`）。
- **重构注意**：与 #4 的 `SessionEventLike` 抽象保持一致；若 #4 决定接口变更需管理者同步（见 C4-D 冲突规避决策）。

#### C5-D · session-provider 复核（保留项）

- **当前形态**：`CordisSessionProvider.createSession` 经 `agents.create({sessionId,meta,setup})`，setup 内 `agentPresets.resolve` + `mount`，返回 void（`session-provider.ts:50-94`）；cwd 读 `sessions.get(id)?.header?.cwd`（`:97-156`）。
- **目标形态**：接口与形态保持（`agents.create`/`AgentSetup` void 约定在 rc.3 均保留，`UP/dsh-agent/src/index.ts:454/:41-58`）；仅补回归测试固化约定，不改运行时行为。
- **TDD 红灯**（`tests/host/sessions/session-provider.test.ts`）：
  - `setup 返回 void（不返回 mount 结果），避免官方 commit() 抛错` → 断言 `agents.create` 收到的 setup 调用后返回 undefined。
  - `meta.cwd 取自 session.header.cwd（SessionData 拆分后唯一存放处）` → 断言。
- **绿灯实现要点**：若红灯暴露偏差再改；预期全绿。
- **重构注意**：`meta.parentSession/origin/delegationDepth/agentPreset` 归属 `session.header`（`UP/dsh-session/src/types.ts:97-147`），本模块父会话创建不传这些字段（仅子代理经 `childSessionMeta` 传，属 #4 面）。

#### C5-E · 失效 API grep 零命中契约（G3）

- **新增** `tests/contract/dsh-030-api-surface.test.ts`：静态扫描 `src/`，对白名单外失效 API 断言零命中；扫描表见 §6.3。此测试先提交红灯（当前必然命中失效调用），随 #4/#5/#6 逐项消除后转绿，作为最终集成门禁。

---

### 3.3 Task #6 — BUG / 异常修复（健壮性加固）

**涉及文件**：`src/host/orchestrator/{runtime-observe,watchdog}.ts`、`src/host/http-io.ts`、`src/host/tools/infrastructure/tool-switches.ts`；对应 tests。BUG 全清单见 §4（含由 #4/#5 承载的同址项）。

#### C6-A · subagent/end 结束原因缺失（BUG-4）

- **当前形态**：`handleSubagentEnd` 以 `stopReason === 'completed'` 判成功（`runtime-observe.ts:26/:56-79`）；`subagent/end` payload 类型仅声明 `stopReason?: unknown`（`events.d.ts:30-37`），未消费 `lastAssistantMessage`/错误码。
- **目标形态**：结构化消费 `stopReason`（官方 `SubagentStopReason` 含 `completed/aborted/error/max-tokens/refusal`，`UP/dsh-subagent/src/types.ts:208-230`），`error` 写失败态并带可行动诊断；`refusal`/`max-tokens` 不误判为成功。
- **官方依据**：rc.1 修复"子代理结束原因缺失"（02 §4 第 9 条）；`UP/dsh-subagent/src/activation.ts:213-220`（`stopReason` 判定，`error` 覆盖 abnormal）；`UP/dsh-subagent/src/index.ts:166-169`（`subagent/end` 携带 `parentSessionId`/`id`/终态）。
- **TDD 红灯**（`tests/host/orchestrator/runtime-observe.test.ts`）：`stopReason:'error' 回写节点 failed 且诊断非空`、`refusal/max-tokens 不判成功`、`未知 stopReason 保守处理` → 断言状态与诊断。
- **绿灯实现要点**：扩展 `SubagentEndInfo` 守卫，保留迟到事件有界重试（`:95`）与 retired 丢弃（`:41`）。
- **重构注意**：不改 `NodeRunner` 契约；失败文案复用 orchestrator 既有错误构造。

#### C6-B · 空闲看护 / 冷恢复收敛（BUG-5）

- **当前形态**：`watchdog.ts` 基于 `latestTurnEnd`/`agent/status` 刷新空闲基准并收敛阻塞回合（`agents-host.ts:106-137`、`visual-workflow-host.ts:932-938`）。
- **目标形态**：对 `blocked`（pre-step 拒绝）与 `error` 终态加速收敛，避免只能等 30 分钟超时；冷恢复（子代理 `agent/disposed` 后重发布）不被误判为孤儿。
- **官方依据**：02 §4 第 5/9 条（模型切换超上下文卡住、结束原因缺失）；`UP/dsh-agent/src/runtime-types.ts` 的 `agent/status`/`turn/end`。
- **TDD 红灯**（`tests/host/orchestrator/watchdog.test.ts`）：`blocked 终态在未到 idleTimeout 时即收敛 failed`、`agent/status running 刷新基准`、`冷恢复重发布期间不误判孤儿` → 断言收敛时机。
- **绿灯实现要点**：用 fake timer（`tests/AGENTS.md:26`），不引入真实等待。
- **重构注意**：若依赖 `latestTurnEnd` 异步化，遵循 C4-D 冲突规避决策（本方案不改其同步契约）。

#### C6-C · HTTP 请求流健壮性（弱网 / 上下文，BUG-6）

- **当前形态**：`readRequestBody` 已处理 `data/end/error`、`settled` 单次结算、超限 destroy（`http-io.ts:49-80`）。
- **目标形态**：复核并加固——`error` 后不再 `resolve`、`aborted` 请求不悬挂、超限时缓冲不增长；对照官方 rc.1 修复"GET/HEAD 带 body 失败""弱网重连卡住"（02 §4 第 1/4 条）。
- **TDD 红灯**（`tests/host/http-io.test.ts`）：`req error 后 resolve 不触发`、`超限后后续 data 不入缓冲`、`end 与 error 竞态只结算一次` → 断言。
- **绿灯实现要点**：最小改动，保持两个边界（GUI API / OpenAI API）错误形状由调用方注入（`:6-9`）。
- **重构注意**：不改 `sendJsonResponse` 形态。

#### C6-D · 工具隔离 / 全局开关（rc.3 chat-tools 修复，BUG-7）

- **当前形态**：`tool-switches.ts` 通过 `system-prompt/assemble` 按 `assembly.tools` 过滤（`:257`），`run_code` 不在管理范围（`:23/:165`）。
- **目标形态**：复核 rc.3 "聊天模式启用插件带入非预期工具"修复（02 §4 第 12 条，rc.3 `:2032/:2047`）——插件不得把官方工具错误下发给父代理；确认 `run_code` 永远不可关闭、Team 9 工具在自身 scope 不受全局开关误伤。
- **TDD 红灯**（`tests/host/tools/infrastructure/tool-switches.test.ts`）：`run_code 无法通过开关关闭`、`assembly.tools 过滤只作用于模型可见层不误删 child scope 工具` → 断言。
- **绿灯实现要点**：以测试固化现状；仅发现真实越权时改。
- **重构注意**：与 C4-E/`shared/protocol.ts:324` 的默认关闭列表保持语义一致。

---

## 4. BUG / 异常修复清单（Task#6）

> 对照官方 Release 修复条目（02 §4）与 rc.3 源码，列出插件可能存在的 BUG；owner 列遵循 §3.0 单一写入者。每条给依据 + 修复方向 + 测试用例。标记「#4/#5 承载」的项与被改文件同址，随对应任务修复，#6 不重复写文件。

| # | BUG / 异常 | 官方依据 | 修复方向 | 测试用例 | owner |
|---|---|---|---|---|---|
| BUG-1 | `run_code` 保留传输名误入 allow/deny 触发官方校验失败 | `UP/dsh-tools/src/index.ts:288`（restrict 禁名 run_code）；02 §1.4/§2.6 | `resolveAgentTools:499` 与 catalog 展示均剔除 run_code；工具开关永不管理它 | `runner.test.ts`、`catalog.test.ts`、`tool-switches.test.ts` 的 run_code 剔除 | #4/#5/#6 |
| BUG-2 | child visibility：子代理拿到越权编排工具 | `UP/dsh-subagent/src/child-agent.ts:153/213`；`SUBAGENT_DELEGATION_CONTEXT:161-167` | `childVisibilityContribution` deny + allow 白名单双保险，权限启动锁定不可放宽 | `child-tool-filter.test.ts` deny + 退回三常驻 | #4 |
| BUG-3 | cold resume：重发布后丢角色提示词/工具白名单（二次重置） | `agent/disposed` 不删 `childPromptStates`（`visual-workflow-host.ts:391-397`） | `child-tool-filter.remember/restore` 按 childId 重装；`onAgentCreated` 再装 | `child-tool-filter.test.ts` restore、visual-workflow-host.test.ts | #4 |
| BUG-4 | 子代理结束原因缺失导致结算通知无错误码 | 02 §4 第 9 条；`UP/dsh-subagent/src/activation.ts:213-220` | 结构化消费 `stopReason`，error→failed + 诊断 | `runtime-observe.test.ts` stopReason 分支 | #6 |
| BUG-5 | 模型切换/上下文卡住、空闲看护 30min 才收敛 | 02 §4 第 5 条；`agent/status`/`turn/end` | blocked/error 终态加速收敛，agent/status 刷新基准 | `watchdog.test.ts`（fake timer） | #6 |
| BUG-6 | 弱网断线卡重连、GET/HEAD 带 body 失败 | 02 §4 第 1/4 条 | `readRequestBody` 加固：error/aborted 不悬挂、超限不缓冲 | `http-io.test.ts` 竞态/超限用例 | #6 |
| BUG-7 | 聊天模式启用插件带入非预期工具（rc.3 刚修） | 02 §4 第 12 条（rc.3 `:2032/:2047`） | 工具开关只作用模型可见层，Team 工具自身 scope 不误伤 | `tool-switches.test.ts` | #6 |
| BUG-8 | 事件监听器抛错使 agent/created 创建失败 | `UP/dsh-agent/src/runtime-types.ts` 的 `ctx.serial`；`events.d.ts:64-67` | `onAgentCreated` 全程同步不抛错，贡献逐项 try/catch | `visual-workflow-host.test.ts` 抛错隔离 | #4 |
| BUG-9 | 配置热重载修改人设/沙箱导致插件重启、会话不可用 | 02 §4 第 6 条 | 属官方/部署层行为，插件侧仅避免依赖可变配置；记录为不可在本仓修复项，纳入真机清单 | （无插件内单测；真机验证项） | #7/用户 |
| BUG-10 | 同名插件加载导致启动失败 | 02 §4 第 13 条（rc.3 已修，按 Bundle 依赖路径加载） | 确认 `dsh.client.inject` 不含已移除包（`package-contract.test.ts:107-111`），无需改码 | 既有契约断言 | #5 复核 |

> 不纳入本仓修复（官方侧/需真机）：02 §4 第 2/3/7/8/10/11/14 条（read/glob 内存、grep 部分结果、多图上传、无效参数重试、PTC 状态重建、run_code 超时传播、会话日志网关）——插件不实现这些官方能力，记录为真机观察项（§7）。

---

## 5. TDD 执行纪律

### 5.1 每改动点的红-绿-重构流程

1. **红灯**：先在对应 test 文件写失败用例（命名见 §3 各 C* 项），断言业务语义而非实现细节；跑 `pnpm test -- <file>` 确认失败原因为"目标行为未实现"（非 import/path/语法错误）。
2. **绿灯**：最小实现让该用例通过，不改无关断言、不删有效测试；跑 `pnpm typecheck` + `pnpm test`。
3. **重构**：行为不变前提下去重/清理注释；先确认测试仍绿（00 §4「行为不变重构：测试应首先验证行为未变」）。
4. **同步调用方**：改公共接口/Tool Schema/数据结构必须同步调用方与测试（00 §4）；跨文件 seam 由管理者仲裁。

### 5.2 每步验证命令

| 步骤 | 命令 | 通过判据 |
|---|---|---|
| 红灯确认 | `pnpm test -- <新增测试文件>` | 失败且失败原因 = 目标行为缺失 |
| 单路绿 | `pnpm typecheck && pnpm test` | EXIT 0（00 §4 任意 src 改动门槛） |
| 契约/构建绿 | `pnpm gates`（`vitest tests/contract`）或 `pnpm check` | EXIT 0 |
| 失效调用扫描 | grep 契约测试（§6.3） | 零命中 |
| 集成绿 | `pnpm check`（typecheck + test + build + client-smoke） | 全绿（G1） |

### 5.3 测试放置规范（遵循 `tests/AGENTS.md`）

- `tests/host/`：单测，镜像 `src/host/` 目录（如 `src/host/agent/runner.ts` → `tests/host/agent/runner.test.ts`）；schema/常量/barrel 不强制空测试。
- `tests/contract/`：包与构建契约门禁，只做静态文本/产物断言（engines、exports、失效 API grep）。
- `tests/integration/`（如需）：多模块协作，受控基础设施，不全量 Mock 内部模块。
- 时间/异步用 fake timer 与可控 Promise，禁止任意 `sleep`；AAA 结构；断言业务语义，避免 `toBeDefined` 空断言；新增业务代码行覆盖率目标 ≥80%。
- 同一 `source-name.test.ts` 已存在时在文件内新增 `describe/it`，不新建重复文件。

---

## 6. 阶段验收门禁

### 6.1 单路完成验收（每路 #4/#5/#6 各自）

1. 本路所有 C* 改动点的 RED 用例均先红后绿，测试文件无被删的有效断言。
2. `pnpm typecheck` + `pnpm test` EXIT 0。
3. 本路负责文件的失效 API 残留扫描为零（按 §3.0 所有权范围）。
4. 产出简短结论 + 遗留风险，提交管理者（00 §5 三件套）；管理者更新看板后才放行下一路/集成。

### 6.2 最终集成验收（#7）

| 门禁 | 判据 | 溯源 |
|---|---|---|
| I1 `pnpm check` 全绿 | typecheck + test + build + client-smoke 全 EXIT 0 | `package.json:79`；用户决策④ |
| I2 失效 API grep 归零 | §6.3 清单全零命中 | `dsh-030-api-surface.test.ts` |
| I3 契约测试通过 | `pnpm gates` EXIT 0；engines 新值、零官方运行时依赖、patch 形态断言全绿 | `tests/contract/` |
| I4 血统/协同 seam 覆盖 | 创建(parent live 校验)、投递(sendMessage)、中断({kind:'user'})、可见性(getAll/deny)、事件窗口(agent/created 不抛错)均有测试 | §3 C4-A~E |
| I5 无残留 deprecated 首选路径 | `eventAt`/`snapshotEvents`/`ownEvents` 不再作为首选（允许降级兜底并注明） | 02 §2.5 |
| I6 基线不劣化 | `tsc -p tsconfig.host.json --noEmit` EXIT 0 | 基线事实 |

### 6.3 失效 API 扫描白名单（G3 / I2）

对 `src/` 扫描，命中即判失败（允许出现在注释/取证说明/`@deprecated` 降级兜底，需 `// fallback` 显式标注）：

| 失效调用 | 正确替代 |
|---|---|
| `spawnTeammate` / `listMembers` / `agentTeams.sendMessage` / `waitForChange` | `ctx.subagents.*` 原语 |
| `request:` 包裹于 `startActivation` | 顶层 `prompt/parent/agentOptions` |
| `tools.schemas(` / `definitions(` / `resolve(` / `executable(` | `tools.getAll(` |
| `agents.roots(` / `isOwnedBy` / `parentAgent` / `ownerAgent` | `agents.list(` / 上下文绑定 |
| `startContinuable(` / `queuePrompt(` | `startActivation` / `sendMessage` |
| `interrupt(...,{kind:'user',parentSessionId` | `{kind:'user'}` |
| `eventAt(` 作为首选（无 fallback 标注） | `sessionData.readEvents(` |
| `DSH_TOOLS_MODE` | 无替代（运行时已移除） |

保留项（**不得**误删）：`agents.create/get`、`subagents.startActivation/sendMessage/interrupt/rootOf/listDescendants/capacityOf/resolveName/getProvider/drainDescendants`、`tools.register/restrict/guard/getAll`、`agentPresets.acquireScope/mount/resolve/composeFrom`、`loader.entries/await`、现有事件订阅与 `setup` 返回 void 约定。

---

## 7. 风险与回退

### 7.1 无法真机验证的补偿措施（用户决策①）

- 以 G1/G2/G3 三代理指标替代真机结论，全部可在本机证伪；
- 契约测试静态锁定与官方源码一致的关键 seam（C4-A~E 官方依据逐条带行号）；
- 保留所有 deprecated API 的**降级兜底并显式标注**，使插件在 rc.3 与旧宿主均可运行（降低"猜错版本"风险）；
- 给用户产出「真机验证清单预告」（§7.3），把只能真机判定的行为显式外置。

### 7.2 主要风险与缓解

| 风险 | 说明 | 缓解 |
|---|---|---|
| R1 Team 重写语义漂移 | `agentTeams` 三 API 全删，成员发现/名额/投递改写面大 | 严格按 §2.4 第 4 条官方迁移；`TeamMemberViewLike` 投影层隔离编排改动；RED 测试先锁能力守卫 |
| R2 `startActivation` 精确父 Agent 强校验 | 传错 parent → `UNAUTHORIZED`，运行期才发现 | RED 用例断言 `parent` 为 `agents.get(sessionId)` 同一引用；绿灯校验引用相等 |
| R3 工具 scope key 误用 | 传 `agent.ctx` 只能看全局层（历史坑） | 测试断言 scope `toBe(agent)`；注释保留取证 |
| R4 `eventAt` 同步/异步两难 | rc.3 首选 `readEvents`（异步），但 `AgentHost` 契约为同步 | 本方案保留同步契约 + deprecated 降级；若真机证明 eventAt 失效，由管理者发起跨 #4/#6 接口变更（不擅改） |
| R5 同名插件/热重载 | 官方侧行为（02 §4 第 6/13 条） | 插件侧仅避免可变配置依赖；纳入真机清单 |
| R6 lockfile cordis 4.0.1 vs 官方 4.2.1 | peer `*` 已兼容，非阻塞 | 低优先级可选 `pnpm update`；registry 不可达则跳过，不影响 G1 |

### 7.3 回退策略（00 §4「不可构建即回滚」）

- 任一改动导致 `typecheck`/`test` 失败且无法在本路内快速修复 → **回退该改动**（仅该 C* 单元），保留 RED 测试为 skipped 并记入验收报告，不带着红灯进入下一门禁；
- 三路并行期间各路在独立文件集作业（§3.0），回退一路不影响其余；跨文件 seam 回退须管理者仲裁；
- 最终集成若 I1 不过，优先定位最后合入的路并整体回退该路，再逐 C* 重放。

### 7.4 给用户的真机验证清单预告（用户自做，本方案不改 profile）

1. 桌面端加载插件后 Web 工作台/GUI 端点（`/visual-workflow/*`）正常开合、无启动失败（覆盖 R6/同名插件/热重载 BUG-9）。
2. 新会话创建：父代理具备 standard preset 工具（验证 `agents.create`+`setup` void 约定，C5-D）。
3. 组合节点运行：子代理创建成功（验证 `startActivation` 顶层参数 + 精确 parent，C4-B）、白名单生效且无越权工具（C4-E/BUG-2）。
4. 断点续跑 / 冷恢复：节点第二轮提示词与工具集不回退（BUG-3）。
5. Team 路径：成员启动/复用/投递/中断在真机 subagents 树下正常（C4-A），名额与 `capacityOf` 一致。
6. 子代理失败/拒绝：父代理收到含错误码的结算通知、运行正确收敛（BUG-4/5）。
7. 弱网：GUI 长连接断线重连、流式 SSE 不悬挂（BUG-6）。
8. 打开聊天模式：插件不向父代理带入非预期工具（BUG-7，rc.3 相关）。

---

> 交付状态：方案完成，待管理者与用户确认后放行 #4/#5/#6 开发门禁（00 §2 第 3 阶段要求）。
> 阻塞项：无「必须回头问用户」的阻塞；R4（eventAt 同步/异步）已给出不擅改的裁决路径，若真机证伪再升级。

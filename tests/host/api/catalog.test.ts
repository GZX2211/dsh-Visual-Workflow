// tests/host/api/catalog.test.ts
//
// 组合管理与插件目录端点组的边界职责（api/catalog.ts）：工具组合 CRUD 校验、
// 全局工具开关批量端点（含跨进程刷新口径）、MCP 托管区读写往返。
//
// MCP 用例经 DSH_HOME 指向临时目录（托管区落在 profile 的 cordis.patch.yml）。

import { afterEach, describe, expect, it } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ToolSwitchStore } from '../../../src/host/tools/infrastructure/tool-switches.js'
import { listMcpServers } from '../../../src/host/mcp/registry.js'
import { registerRoutes } from '../../../src/host/api/index.js'
import { DEFAULT_DISABLED_ON_FIRST_INSTALL, RESERVED_TRANSPORT_TOOL, TEAM_TOOL_NAMES } from '../../../src/host/shared/protocol.js'
import { cleanupAll, makeHarness, snapshotDshHome, type Harness } from './fixtures/api-harness.js'

const restoreDshHome = snapshotDshHome()

afterEach(async () => {
  await cleanupAll()
  restoreDshHome()
})

type RouteHandler = (req: unknown, res: unknown) => Promise<void>

/** 装配被测 HTTP handler：注册前缀路由并取回 handler（边界状态映射用例共用）。 */
function registerHttpRoute(h: Harness): RouteHandler {
  const holder: { handler?: RouteHandler } = {}
  h.ctx.services.set('webServer', {
    register(route: { handler: RouteHandler }) {
      holder.handler = route.handler
      return () => {
        delete holder.handler
      }
    },
  })
  registerRoutes({ get: (name) => h.ctx.get(name), logger: { warn: () => {} } }, h.host)
  if (!holder.handler) throw new Error('registerRoutes 未注册 handler')
  return holder.handler
}

/** 经注册的 HTTP 路由分发一次 POST，返回捕获到的状态与响应体。 */
async function httpPost(handler: RouteHandler, endpoint: string, args: unknown): Promise<{ status: number; body: string }> {
  const sent: Array<{ status: number; body: string }> = []
  const res = {
    writeHead(status: number) {
      sent.push({ status, body: '' })
      return this
    },
    end(body: string) {
      sent[sent.length - 1].body = String(body ?? '')
      return this
    },
  }
  const body = JSON.stringify({ args })
  await handler(
    {
      method: 'POST',
      url: `/visual-workflow/${endpoint}`,
      on(event: string, cb: (chunk?: unknown) => void) {
        if (event === 'data') cb(body)
        if (event === 'end') cb()
      },
      destroy() {},
    },
    res,
  )
  if (sent.length !== 1) throw new Error(`HTTP handler 未产生唯一响应（${sent.length}）`)
  return sent[0]
}

/**
 * 预置「已安装过」环境：写入空清单文件，使 load 不触发首次安装播种。
 * 用于验证既有环境与用户选择的行为。
 */
async function markToolSwitchesInstalled(dataDir: string): Promise<void> {
  await writeFile(join(dataDir, 'tool-switches.json'), JSON.stringify({ disabled: [] }), 'utf8')
}

describe('组合端点', () => {
  it('toolComboPut 校验 combo- 前缀；CRUD 往返', async () => {
    const h = await makeHarness()
    await expect(h.api.handle('toolComboPut', { combo: { id: 'bad', name: 'x' } })).rejects.toMatchObject({ status: 400 })
    const saved = await h.api.handle('toolComboPut', {
      combo: { id: 'combo-1', name: '研发组合', tools: ['read', 'write'], mcpServers: ['mcp-a'] },
    })
    expect((saved as { id?: string }).id).toBe('combo-1')
    const list = (await h.api.handle('toolCombos', {})) as unknown[]
    expect(list).toHaveLength(1)
    const deleted = await h.api.handle('toolComboDelete', { id: 'combo-1' })
    expect(deleted).toEqual({ deleted: true })
  })
})

describe('全局工具开关批量端点', () => {
  it('toolSwitchPutMany：批量关闭并返回更新后清单；再次批量开启移出', async () => {
    const h = await makeHarness()
    await markToolSwitchesInstalled(h.dataDir)
    h.host.toolSwitches = new ToolSwitchStore(h.dataDir)
    await h.host.toolSwitches.load()

    const closed = (await h.api.handle('toolSwitchPutMany', { names: ['read', 'grep', ''], disabled: true })) as { disabled?: string[] }
    expect(closed.disabled?.sort()).toEqual(['grep', 'read'])

    const opened = (await h.api.handle('toolSwitchPutMany', { names: ['read', 'grep'], disabled: false })) as { disabled?: string[] }
    expect(opened.disabled).toEqual([])
    expect(await h.host.toolSwitches.readDisabled()).toEqual([])
  })

  it('toolSwitchPutMany：空集合 / 官方保留传输名过滤后为空 → 400', async () => {
    const h = await makeHarness()
    await markToolSwitchesInstalled(h.dataDir)
    h.host.toolSwitches = new ToolSwitchStore(h.dataDir)
    await h.host.toolSwitches.load()
    await expect(h.api.handle('toolSwitchPutMany', { names: [], disabled: true })).rejects.toThrow(/一个以上/)
    await expect(h.api.handle('toolSwitchPutMany', { names: ['  '], disabled: true })).rejects.toThrow(/一个以上/)
    // 官方保留传输名 run_code 不可关闭：过滤后为空 → 400（不误伤）
    await expect(h.api.handle('toolSwitchPutMany', { names: ['run_code'], disabled: true })).rejects.toThrow(/一个以上/)
  })

  it('toolSwitchPutMany：toolSwitches 能力缺失 → 501', async () => {
    const h = await makeHarness()
    await expect(h.api.handle('toolSwitchPutMany', { names: ['read'], disabled: true })).rejects.toThrow(/tool switches unavailable/)
  })

  it('pluginCatalog：生效态口径一致（跨进程刷新，含自主编排两工具默认开启）', async () => {
    const h = await makeHarness()
    await markToolSwitchesInstalled(h.dataDir)
    h.host.toolSwitches = new ToolSwitchStore(h.dataDir)
    await h.host.toolSwitches.load()
    // 既有环境（文件已存在）：不被首次安装播种覆盖；自主编排两工具默认开启
    // （历史 BUG：界面显示已开启、上下文被隐藏）
    const initial = (await h.api.handle('pluginCatalog', {})) as { disabledTools?: string[] }
    expect(initial.disabledTools).toEqual([])
    // 另一进程（同一 dataDir 的第二个 store 实例）关闭 wf_graph_patch：
    // 本进程读取必须经 effectiveDisabled 先刷新，再返回，不得返回过期快照
    const other = new ToolSwitchStore(h.dataDir)
    await other.load()
    await other.setDisabled('wf_graph_patch', true)
    expect(h.host.toolSwitches.currentDisabled().has('wf_graph_patch')).toBe(false)
    const after = (await h.api.handle('pluginCatalog', {})) as { disabledTools?: string[] }
    expect(after.disabledTools).toEqual(['wf_graph_patch'])
    expect(h.host.toolSwitches.currentDisabled().has('wf_graph_patch')).toBe(true)
  })

  it('首次安装：pluginCatalog 返回播种后的默认关闭清单（磁盘唯一权威，界面与生效同源）', async () => {
    const h = await makeHarness()
    h.host.toolSwitches = new ToolSwitchStore(h.dataDir)
    await h.host.toolSwitches.load()

    const state = (await h.api.handle('pluginCatalog', {})) as { disabledTools?: string[] }
    expect(state.disabledTools).toEqual([...DEFAULT_DISABLED_ON_FIRST_INSTALL])
    expect(await h.host.toolSwitches.readDisabled()).toEqual([...DEFAULT_DISABLED_ON_FIRST_INSTALL])
    // 用户可在组合管理页手动开启（默认值不是不可逆约束）
    for (const name of DEFAULT_DISABLED_ON_FIRST_INSTALL) {
      await h.api.handle('toolSwitchPut', { name, disabled: false })
    }
    const reopened = (await h.api.handle('pluginCatalog', {})) as { disabledTools?: string[] }
    expect(reopened.disabledTools).toEqual([])
  })
})

describe('MCP 端点', () => {
  it('mcpPut/mcpToggle/mcpDelete：托管区读写往返', async () => {
    const h = await makeHarness()
    const mcpDir = join(h.dataDir, 'dsh-home')
    process.env.DSH_HOME = mcpDir
    const patch = join(mcpDir, 'profiles', 'web', 'cordis.patch.yml')

    const saved = (await h.api.handle('mcpPut', {
      server: { id: 'mcp-demo', serverName: 'demo', transport: 'stdio', command: 'npx -y demo-server', args: ['--port', '9000'] },
    })) as { id?: string; serverName?: string; command?: string; args?: string[] }
    expect(saved.id).toBe('mcp-demo')
    // Windows 下 npx 是 .cmd 包装，Node≥20.12 不能直接 spawn → 展开为 cmd.exe /c
    const isWin = process.platform === 'win32'
    expect(saved.command).toBe(isWin ? 'cmd.exe' : 'npx')
    expect(saved.args).toEqual(isWin
      ? ['/d', '/c', 'npx', '-y', 'demo-server', '--port', '9000']
      : ['-y', 'demo-server', '--port', '9000'])

    // 读侧经 mcp 模块公共入口（原 mcpList 端点的读取路径）
    const list = await listMcpServers()
    expect(list).toHaveLength(1)

    // 托管区已写入 profile（YAML 单引号标量：反斜杠/路径字面量，避免双重转义事故）
    const text = await readFile(patch, 'utf8')
    expect(text).toContain('# >>> dsh-visual-workflow')
    expect(text).toContain("serverName: 'demo'")

    await h.api.handle('mcpToggle', { id: 'mcp-demo', disabled: true })
    const toggled = await listMcpServers()
    expect(toggled[0].disabled).toBe(true)

    const removed = await h.api.handle('mcpDelete', { id: 'mcp-demo' })
    expect(removed).toEqual({ deleted: true })
    expect(await listMcpServers()).toEqual([])
  })

  it('D01-01：mcpPut 收到含换行的注入式 id → 拒绝（稳定错误码）且不写盘', async () => {
    const h = await makeHarness()
    const mcpDir = join(h.dataDir, 'dsh-home-inject')
    process.env.DSH_HOME = mcpDir
    const patch = join(mcpDir, 'profiles', 'web', 'cordis.patch.yml')
    // 注入式 id（含换行）必须被拒绝：这是 D01-01 的核心（YAML 注入面）
    await expect(
      h.api.handle('mcpPut', {
        server: {
          id: 'mcp-x\n- insert:\n    - id: evil\n      name: "/tmp/evil.mjs"',
          serverName: 'demo', transport: 'stdio', commandLine: 'node a.js',
        },
      }),
    ).rejects.toMatchObject({ code: 'WF_BAD_ARGS' })
    // 拒绝发生在落盘前：注入内容不会进入用户 profile 配置
    await expect(readFile(patch, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('D01-01 路由层：注入式 id 经 HTTP 路径映射为 400（不得退化为 500）', async () => {
    const h = await makeHarness()
    process.env.DSH_HOME = join(h.dataDir, 'dsh-home-route')
    const handler = registerHttpRoute(h)

    const response = await httpPost(handler, 'mcpPut', {
      server: { id: 'mcp-x\n- insert:\n    - id: evil', serverName: 'demo', transport: 'stdio', commandLine: 'node a.js' },
    })

    // api/AGENTS.md：调用方错误不得被响应成 500；稳定码 → 状态映射是边界职责。
    expect(response.status, '调用方入参错误不得被响应成 500').toBe(400)
    expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: 'WF_BAD_ARGS' } })
  })

  it('IF-1 路由层：streamable-http 缺 url → 400（WF_MCP_BAD_ARGS，文案点明缺失参数）', async () => {
    const h = await makeHarness()
    process.env.DSH_HOME = join(h.dataDir, 'dsh-home-mcp-badargs-http')
    const handler = registerHttpRoute(h)

    const response = await httpPost(handler, 'mcpPut', {
      server: { id: 'mcp-http', serverName: 'http', transport: 'streamable-http' },
    })

    // 入参非法是调用方错误：不得落 500（500 只留给真正的内部故障）
    expect(response.status, '缺 url 的入参错误不得被响应成 500').toBe(400)
    const payload = JSON.parse(response.body) as { ok: boolean; error?: { code?: string; message?: string } }
    expect(payload).toMatchObject({ ok: false, error: { code: 'WF_MCP_BAD_ARGS' } })
    expect(String(payload.error?.message)).toMatch(/url/)
  })

  it('IF-1 路由层：stdio 缺 command/commandLine → 400（同一入参类稳定码）', async () => {
    const h = await makeHarness()
    process.env.DSH_HOME = join(h.dataDir, 'dsh-home-mcp-badargs-stdio')
    const handler = registerHttpRoute(h)

    const response = await httpPost(handler, 'mcpPut', {
      server: { id: 'mcp-stdio', serverName: 'stdio', transport: 'stdio' },
    })

    expect(response.status, '缺启动命令的入参错误不得被响应成 500').toBe(400)
    expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: 'WF_MCP_BAD_ARGS' } })
  })

  it('IF-1 路由层：toggle 不存在的服务器 → 404（WF_MCP_NOT_FOUND，与入参非法分流）', async () => {
    const h = await makeHarness()
    process.env.DSH_HOME = join(h.dataDir, 'dsh-home-mcp-notfound')
    const handler = registerHttpRoute(h)
    // 先落一个真实服务器：404 表达的是「该服务器不存在」，不是「托管区为空」
    const saved = await httpPost(handler, 'mcpPut', {
      server: { id: 'mcp-a', serverName: 'a', transport: 'stdio', commandLine: 'node a.js' },
    })
    expect(saved.status).toBe(200)

    const response = await httpPost(handler, 'mcpToggle', { id: 'mcp-missing', disabled: true })

    expect(response.status, '资源不存在映射为 404').toBe(404)
    const payload = JSON.parse(response.body) as { ok: boolean; error?: { code?: string; message?: string } }
    expect(payload).toMatchObject({ ok: false, error: { code: 'WF_MCP_NOT_FOUND' } })
    expect(String(payload.error?.message)).toContain('mcp-missing')
  })

  it('D01-02：streamable-http + headers 写盘后读侧往返一致，且切换其他项后 headers 仍在', async () => {
    const h = await makeHarness()
    const mcpDir = join(h.dataDir, 'dsh-home-headers')
    process.env.DSH_HOME = mcpDir
    const patch = join(mcpDir, 'profiles', 'web', 'cordis.patch.yml')

    await h.api.handle('mcpPut', {
      server: {
        id: 'mcp-http', serverName: 'http-demo', transport: 'streamable-http',
        url: 'https://x/mcp', headers: { Authorization: 'Bearer secret', 'X-Trace': '1' },
      },
    })
    await h.api.handle('mcpPut', {
      server: { id: 'mcp-stdio', serverName: 'stdio-demo', transport: 'stdio', commandLine: 'node b.js' },
    })

    const headersDemo = async (): Promise<Record<string, string>> => {
      const list = await listMcpServers()
      return list.find((row) => row.id === 'mcp-http')?.headers ?? {}
    }

    // ① 写侧必须真的把 headers 渲染进 config（真实机制：写侧原样丢弃，保存当次即丢）
    const text = await readFile(patch, 'utf8')
    expect(text).toContain('Authorization')
    // ② 读侧往返一致（inline JSON 形态）
    expect(await headersDemo()).toEqual({ Authorization: 'Bearer secret', 'X-Trace': '1' })

    // ③ 对另一个服务器做 disable：整段托管区重建后前者的 headers 仍必须在文件中
    await h.api.handle('mcpToggle', { id: 'mcp-stdio', disabled: true })
    expect(await readFile(patch, 'utf8')).toContain('Authorization')
    expect(await headersDemo()).toEqual({ Authorization: 'Bearer secret', 'X-Trace': '1' })
  })
})

describe('呈现语言（systemLanguage 能力缝）', () => {
  it('英文界面：边界错误文案为英文，状态与错误码不变', async () => {
    const h = await makeHarness({ systemLanguage: () => 'English' })
    await expect(h.api.handle('toolComboPut', { combo: { id: 'bad', name: 'x' } })).rejects.toMatchObject({ status: 400 })
    await expect(h.api.handle('toolComboPut', { combo: { id: 'bad', name: 'x' } })).rejects.toThrow(
      'A combo needs a combo- prefixed id and a name',
    )

    await markToolSwitchesInstalled(h.dataDir)
    h.host.toolSwitches = new ToolSwitchStore(h.dataDir)
    await h.host.toolSwitches.load()
    await expect(h.api.handle('toolSwitchPutMany', { names: [], disabled: true })).rejects.toMatchObject({ status: 400 })
    await expect(h.api.handle('toolSwitchPutMany', { names: [], disabled: true })).rejects.toThrow(
      'A bulk tool switch needs at least one settable tool name',
    )
  })

  it('英文界面：pluginCatalog 工具卡片取 TOOL_EN 短描述，不加 [EN] 前缀', async () => {
    const h = await makeHarness({ systemLanguage: () => 'English' })
    const longEnglish = 'Apply one patch to a workflow template or the running instance; three op groups. '.repeat(4)
    h.ctx.services.set('tools', { getAll: () => [{ name: 'wf_graph_patch', description: longEnglish }] })

    const catalog = (await h.api.handle('pluginCatalog', {})) as { items: Array<{ name: string; description: string }> }
    const item = catalog.items.find((entry) => entry.name === 'wf_graph_patch')
    expect(item?.description).toBe('Rewrite the workflow graph (structure); parent only')
  })
})

// ---------------------------------------------------------------------------
// 批量工具开关：被忽略的保留名必须显式回报
// ---------------------------------------------------------------------------

describe('批量工具开关的保留名回报', () => {
  it('名单含官方保留传输名 → 返回 skipped 明示被忽略项，且不影响其余开关', async () => {
    const h = await makeHarness()
    h.host.toolSwitches = new ToolSwitchStore(h.dataDir)
    await h.host.toolSwitches.load()

    const result = (await h.api.handle('toolSwitchPutMany', {
      names: ['read', RESERVED_TRANSPORT_TOOL],
      disabled: true,
    })) as { disabled?: string[]; skipped?: string[] }

    expect(result.skipped).toEqual([RESERVED_TRANSPORT_TOOL])
    expect(result.disabled).toContain('read')
    expect(result.disabled).not.toContain(RESERVED_TRANSPORT_TOOL)
  })

  it('名单全部是保留名 → 仍按「无可设置项」400（不静默成功）', async () => {
    const h = await makeHarness()
    h.host.toolSwitches = new ToolSwitchStore(h.dataDir)
    await h.host.toolSwitches.load()
    await expect(
      h.api.handle('toolSwitchPutMany', { names: [RESERVED_TRANSPORT_TOOL], disabled: true }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('名单不含保留名 → skipped 为空数组（字段恒在，客户端无需分支判空）', async () => {
    const h = await makeHarness()
    h.host.toolSwitches = new ToolSwitchStore(h.dataDir)
    await h.host.toolSwitches.load()
    const result = (await h.api.handle('toolSwitchPutMany', { names: ['read'], disabled: true })) as { skipped?: string[] }
    expect(result.skipped).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// C5-B：rc.3 工具面迁移（tools.schemas → getAll、agents.roots → list、Team 补登记判据）
// ---------------------------------------------------------------------------

/** 记录 getAll 收到的 scope 参数，供 scope-key 语义断言用。 */
function fakeToolsWithGetAll(entriesByScope: (scope?: unknown) => Array<{ name: string; description?: string }>) {
  const scopes: unknown[] = []
  return {
    scopes,
    service: {
      getAll: (scope?: unknown) => {
        scopes.push(scope)
        return entriesByScope(scope)
      },
    },
  }
}

describe('C5-B 插件目录工具面迁移（rc.3 getAll / list）', () => {
  it('fake 仅提供 getAll（无 schemas）时列出工具，并剔除 run_code 传输名', async () => {
    const h = await makeHarness()
    const tools = fakeToolsWithGetAll(() => [
      { name: 'wf_graph_patch', description: '补丁工具' },
      { name: RESERVED_TRANSPORT_TOOL, description: '保留传输名' },
    ])
    h.ctx.services.set('tools', tools.service)
    const catalog = (await h.api.handle('pluginCatalog', {})) as { items: Array<{ name: string }> }
    const names = catalog.items.map((entry) => entry.name)
    expect(names).toContain('wf_graph_patch')
    expect(names).not.toContain(RESERVED_TRANSPORT_TOOL)
    // scope key 必须是 agent 对象/租约键本身，不得传 agent.ctx（历史坑）
    expect(tools.scopes).toContain(undefined)
  })

  it('agents.list() 返回的 agent scope 工具被并入目录（不再用 roots）', async () => {
    const h = await makeHarness()
    const liveAgent = { id: 'agent-scope-1' }
    const tools = fakeToolsWithGetAll((scope) =>
      scope === undefined ? [{ name: 'global_tool' }] : [{ name: 'scoped_tool' }])
    h.ctx.services.set('tools', tools.service)
    h.ctx.services.set('agents', {
      list: () => [liveAgent],
      get: () => undefined,
    })
    const catalog = (await h.api.handle('pluginCatalog', {})) as { items: Array<{ name: string }> }
    const names = catalog.items.map((entry) => entry.name)
    expect(names).toContain('global_tool')
    expect(names).toContain('scoped_tool')
    // list() 返回的 agent 对象本身作为 scope 传入（不是 agent.ctx）
    expect(tools.scopes).toContain(liveAgent)
  })

  it('无 agentTeams 旧服务但工具面含首个 Team 工具时，9 个 Team 工具仍补登记', async () => {
    const h = await makeHarness()
    // 仅提供 getAll：返回首个 Team 工具（spawn_teammate）——代表成员 scope 的工具面可见。
    // ctx 不注入 agentTeams：旧判据 agentTeamsServiceLike(ctx) 恒为 null。
    const tools = fakeToolsWithGetAll(() => [{ name: TEAM_TOOL_NAMES[0], description: 'team tool' }])
    h.ctx.services.set('tools', tools.service)
    // 确保无 agentTeams 服务（FakeCtx 默认返回 undefined）
    expect(h.ctx.get('agentTeams')).toBeUndefined()
    const catalog = (await h.api.handle('pluginCatalog', {})) as { items: Array<{ name: string }> }
    const names = catalog.items.map((entry) => entry.name)
    for (const name of TEAM_TOOL_NAMES) {
      expect(names, `Team 工具 ${name} 应补登记`).toContain(name)
    }
  })

  it('工具面完全不含 Team 工具时不补登记（假可见不误补）', async () => {
    const h = await makeHarness()
    const tools = fakeToolsWithGetAll(() => [{ name: 'wf_graph_patch' }])
    h.ctx.services.set('tools', tools.service)
    const catalog = (await h.api.handle('pluginCatalog', {})) as { items: Array<{ name: string }> }
    const names = catalog.items.map((entry) => entry.name)
    expect(names).not.toContain(TEAM_TOOL_NAMES[0])
  })

  it('旧宿主无 getAll 但提供 schemas 时降级可读（// fallback 兼容，不回归）', async () => {
    const h = await makeHarness()
    // ecosystem.test.ts 等旧宿主 fake 仍以 schemas 暴露工具面：无 getAll 时须降级读取。
    h.ctx.services.set('tools', {
      schemas: (scope?: unknown) => scope === undefined ? [{ name: 'global_legacy' }] : [],
    })
    const catalog = (await h.api.handle('pluginCatalog', {})) as { items: Array<{ name: string }> }
    const names = catalog.items.map((entry) => entry.name)
    expect(names).toContain('global_legacy')
  })
})

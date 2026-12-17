// tests/contract/dsh-030-api-surface.test.ts
//
// G3 / I2：DSH 0.3.0-rc.3 失效 API 零命中契约（方案 §6.3）。静态扫描 src/host/**/*.ts，
// 对白名单外的失效调用断言零命中；不验证运行时协作（属 tests/host 的职责）。
//
// 白名单口径（§6.3）：允许出现在注释/取证说明，以及带 `// fallback` 显式标注的
// deprecated 降级兜底。规则精确化以避免误报保留项：`tools.resolve` 与 `agentPresets.resolve`/
// `Promise.resolve` 必须区分；扫描范围限定 host —— client 侧 `parentAgent` 是 UI 文案 key /
// 业务节点概念，非官方 CreateAgentOptions 字段。
//
// 逐步转绿：#5 负责文件 + 当前已归零的规则为常驻强断言；仍有命中的规则
// （spawnTeammate/listMembers/queuePrompt/eventAt，均属 #4/#6 文件）随三路推进消除，
// 最终集成以 `DSH_030_FULL_SCAN=1` 启用全量断言（默认 skip，交管理者 #7 确认归零）。

import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const hostSrc = resolve(root, 'src', 'host')

interface Rule {
  name: string
  re: RegExp
}
interface Hit {
  file: string
  line: number
  api: string
  text: string
}

/** §6.3 失效调用 → 精确匹配规则（保留项由规则前缀隔离，不作广谱子串匹配）。 */
const RULES: Record<string, Rule> = {
  spawnTeammate: { name: 'spawnTeammate', re: /\bspawnTeammate\b/ },
  listMembers: { name: 'listMembers', re: /\blistMembers\b/ },
  agentTeamsSendMessage: { name: 'agentTeams.sendMessage', re: /\bagentTeams\s*\.\s*sendMessage\b/ },
  waitForChange: { name: 'waitForChange', re: /\bwaitForChange\b/ },
  toolsReaders: { name: 'tools.schemas/definitions/resolve/executable', re: /\btools\s*\.\s*(schemas|definitions|resolve|executable)\b/ },
  roots: { name: 'agents.roots()', re: /\broots\s*\(/ },
  ownership: { name: 'isOwnedBy/parentAgent/ownerAgent', re: /\b(isOwnedBy|parentAgent|ownerAgent)\b/ },
  startContinuable: { name: 'startContinuable()', re: /\bstartContinuable\s*\(/ },
  queuePrompt: { name: 'queuePrompt()', re: /\bqueuePrompt\s*\(/ },
  interruptAuthority: { name: "interrupt authority parentSessionId", re: /\bparentSessionId\b/ },
  eventAt: { name: 'eventAt() as primary', re: /\beventAt\s*\(/ },
  dshToolsMode: { name: 'DSH_TOOLS_MODE', re: /\bDSH_TOOLS_MODE\b/ },
}

/** 仍有命中、待 #4/#6 消除后由 #7 以全量开关启用的规则。 */
const PENDING_KEYS = ['spawnTeammate', 'listMembers', 'queuePrompt', 'eventAt'] as const
const SETTLED_KEYS = Object.keys(RULES).filter((key) => !(PENDING_KEYS as readonly string[]).includes(key))
const ALL_KEYS = Object.keys(RULES)
const FULL_SCAN = process.env.DSH_030_FULL_SCAN === '1'

/** #5 独占写入的源文件：本路交付即须零命中。 */
const OWNED_FILES = [
  'src/host/api/catalog.ts',
  'src/host/service/openai-api.ts',
  'src/host/sessions/session-provider.ts',
]

function tsFilesUnder(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...tsFilesUnder(full))
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

/** 注释行 / 取证说明 / `// fallback` 降级标注 → 白名单豁免。 */
function isWhitelisted(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.startsWith('//')
    || trimmed.startsWith('*')
    || trimmed.startsWith('/*')
    || /\/\/\s*fallback/i.test(line)
}

/** 逐行扫描文本（纯函数，便于自检与避免空扫描假绿）。 */
function scanLines(lines: string[], keys: readonly string[], file = '<sample>'): Hit[] {
  const hits: Hit[] = []
  lines.forEach((line, index) => {
    if (isWhitelisted(line)) return
    for (const key of keys) {
      const rule = RULES[key]
      if (rule && rule.re.test(line)) {
        hits.push({ file, line: index + 1, api: rule.name, text: line.trim() })
      }
    }
  })
  return hits
}

function scan(files: string[], keys: readonly string[]): Hit[] {
  const hits: Hit[] = []
  for (const file of files) {
    const rel = relative(root, file).split('\\').join('/')
    hits.push(...scanLines(readFileSync(file, 'utf8').split(/\r?\n/), keys, rel))
  }
  return hits
}

function describeHits(hits: Hit[]): string {
  return hits.map((hit) => `${hit.file}:${hit.line} [${hit.api}] ${hit.text}`).join('\n')
}

describe('C5-E 扫描器自检（防止空扫描假绿）', () => {
  it('识别真实失效调用', () => {
    expect(scanLines(['const list = tools.schemas(scope)'], ['toolsReaders'])).toHaveLength(1)
    expect(scanLines(['event = s.eventAt(index)'], ['eventAt'])).toHaveLength(1)
    expect(scanLines(['teams.spawnTeammate(root, req)'], ['spawnTeammate'])).toHaveLength(1)
  })

  it('豁免注释 / 取证说明与 // fallback 降级标注', () => {
    expect(scanLines(['// const list = tools.schemas(scope) 取证'], ['toolsReaders'])).toHaveLength(0)
    expect(scanLines([' * agents.roots() 已移除'], ['roots'])).toHaveLength(0)
    expect(scanLines(['return s.eventAt(index) // fallback: 旧宿主降级'], ['eventAt'])).toHaveLength(0)
  })

  it('不误报保留项（agentPresets.resolve / Promise.resolve）', () => {
    expect(scanLines(['const id = (await agentPresets.resolve(p)).id'], ['toolsReaders'])).toHaveLength(0)
    expect(scanLines(['const p = Promise.resolve(1)'], ['toolsReaders'])).toHaveLength(0)
  })
})

describe('C5-E 本路（#5）负责文件零命中', () => {
  it('catalog.ts / openai-api.ts / session-provider.ts 对全部失效 API 零命中', () => {
    const hits = scan(OWNED_FILES.map((file) => resolve(root, file)), ALL_KEYS)
    expect(hits, describeHits(hits)).toEqual([])
  })
})

describe('C5-E 已归零规则：全量 host 零命中（常驻门禁）', () => {
  it('§6.3 已消除的失效调用不得回归', () => {
    const hits = scan(tsFilesUnder(hostSrc), SETTLED_KEYS)
    expect(hits, describeHits(hits)).toEqual([])
  })
})

describe('C5-E 待集成规则：全量 host 零命中（#7 集成门禁）', () => {
  it.skipIf(!FULL_SCAN)('spawnTeammate/listMembers/queuePrompt/eventAt 随 #4/#6 推进归零', () => {
    const hits = scan(tsFilesUnder(hostSrc), PENDING_KEYS)
    expect(hits, describeHits(hits)).toEqual([])
  })
})

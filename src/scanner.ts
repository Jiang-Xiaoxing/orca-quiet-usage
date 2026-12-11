import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { computeCostUsd, normalizeModelLabel } from './pricing'
import type {
  HeatmapCell,
  ModelCostRow,
  ProviderRangeSummary,
  RangeKey,
  RangeStats
} from './protocol'

export interface UsageEvent {
  providerId: string
  sessionId: string
  timestampMs: number
  model: string
  project: string
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  reasoning: number
}

export interface WorkspaceHint {
  name: string
  path: string
}

interface ParsedFileCache {
  mtimeMs: number
  size: number
  sessionId: string
  cwd: string
  events: UsageEvent[]
}

const fileCache = new Map<string, ParsedFileCache>()

export const PROVIDER_META: Record<string, { name: string; mono: string }> = {
  codex: { name: 'Codex', mono: 'CX' },
  antigravity: { name: 'Antigravity', mono: 'AG' },
  dsh: { name: 'DSH', mono: 'DS' },
  opencode: { name: 'OpenCode', mono: 'OC' },
  pi: { name: 'Pi', mono: 'PI' },
  claude: { name: 'Claude', mono: 'CL' },
  gemini: { name: 'Gemini', mono: 'GM' },
  copilot: { name: 'Copilot', mono: 'CP' },
  kimi: { name: 'Kimi', mono: 'KM' },
  cursor: { name: 'Cursor', mono: 'CR' },
  minimax: { name: 'MiniMax', mono: 'MM' },
  grok: { name: 'Grok', mono: 'GK' },
  zcode: { name: 'ZCode', mono: 'ZC' },
  muse: { name: 'Muse', mono: 'MS' }
}

export const LOCAL_PARSER_PROVIDERS = new Set([
  'codex',
  'antigravity',
  'dsh',
  'opencode',
  'pi',
  'claude'
])

function resolveProviderMeta(
  id: string,
  customLabels?: Map<string, string>
): { name: string; mono: string } {
  const known = PROVIDER_META[id]
  if (known) return known
  const custom = customLabels?.get(id)
  const name = custom || (id ? id.charAt(0).toUpperCase() + id.slice(1) : 'Unknown')
  return { name, mono: name.slice(0, 2).toUpperCase() }
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function forEachDshJsonLine(buf: Buffer, isZstd: boolean, visitor: (line: string) => void): void {
  if (!isZstd) {
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (line && line[0] === '{') visitor(line)
    }
    return
  }
  const decompress = (zlib as any).zstdDecompressSync as ((input: Buffer) => Buffer) | undefined
  if (typeof decompress !== 'function') return
  let pos = 0
  const starts: number[] = []
  while (true) {
    const idx = buf.indexOf(ZSTD_MAGIC, pos)
    if (idx === -1) break
    starts.push(idx)
    pos = idx + 4
  }
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length
    try {
      const text = decompress(buf.subarray(starts[i], end)).toString('utf8')
      if (
        !text.includes('"type":"session"') &&
        !text.includes('"type":"model/selection"') &&
        !text.includes('"type":"assistant/message"')
      ) {
        continue
      }
      for (const line of text.split(/\r?\n/)) {
        if (line && line[0] === '{') visitor(line)
      }
    } catch {
      // Skip malformed/incomplete trailing frame if a session is mid-write
    }
  }
}

function getSqliteDatabaseSync(): (new (path: string, opts?: any) => any) | null {
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite')
    return mod?.DatabaseSync || null
  } catch {
    return null
  }
}

function getOrcaAppDataDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(appData, 'orca')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'orca')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'orca')
}

function normPath(p: string): string {
  const normalized = (p || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function resolveProjectName(cwd: string, workspaces: WorkspaceHint[], fallback: string): string {
  const nc = normPath(cwd)
  if (nc) {
    let best: WorkspaceHint | null = null
    let bestLen = -1
    for (const w of workspaces) {
      const nw = normPath(w.path)
      if (!nw) continue
      if (nc === nw || nc.startsWith(nw + '/')) {
        if (nw.length > bestLen) {
          best = w
          bestLen = nw.length
        }
      }
    }
    if (best) return best.name
    // Derive clean folder name from cwd
    const parts = cwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean)
    if (parts.length > 0) return parts[parts.length - 1]
  }
  return fallback
}

function walkFiles(dir: string, matcher: (name: string) => boolean, maxDepth: number, out: string[] = []): string[] {
  if (maxDepth < 0 || !fs.existsSync(dir)) return out
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      walkFiles(full, matcher, maxDepth - 1, out)
    } else if (e.isFile() && matcher(e.name)) {
      out.push(full)
    }
  }
  return out
}

function parseTimestamp(val: unknown, fallbackMs: number): number {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val > 1e12 ? val : val * 1000
  }
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val)
    if (Number.isFinite(ms)) return ms
  }
  return fallbackMs
}

function parseCodexFile(filePath: string, stat: fs.Stats): ParsedFileCache {
  const cached = fileCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached
  }
  const text = fs.readFileSync(filePath, 'utf8')
  const lines = text.split(/\r?\n/)
  let sessionId = path.basename(filePath, '.jsonl')
  let cwd = ''
  let currentModel = 'gpt-6.2-astra'
  const events: UsageEvent[] = []

  let prevIn = 0
  let prevCached = 0
  let prevCacheWrite = 0
  let prevOut = 0
  let prevReason = 0
  let prevTotalKey = ''

  for (const line of lines) {
    if (!line || line[0] !== '{') continue
    if (
      !line.includes('token_count') &&
      !line.includes('session_meta') &&
      !line.includes('turn_context')
    ) {
      continue
    }
    let obj: any
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (obj.type === 'session_meta' && obj.payload) {
      if (obj.payload.id) sessionId = String(obj.payload.id)
      if (obj.payload.cwd) cwd = String(obj.payload.cwd)
      continue
    }
    if (obj.type === 'turn_context' && obj.payload?.model) {
      currentModel = String(obj.payload.model)
      continue
    }
    if (obj.type === 'event_msg' && obj.payload?.type === 'token_count' && obj.payload.info) {
      const info = obj.payload.info
      const tot = info.total_token_usage
      const last = info.last_token_usage
      const ts = parseTimestamp(obj.timestamp, stat.mtimeMs)

      if (tot && typeof tot.total_tokens === 'number') {
        const key = `${tot.input_tokens}|${tot.cached_input_tokens}|${tot.output_tokens}|${tot.reasoning_output_tokens}`
        if (key === prevTotalKey) continue
        prevTotalKey = key

        const curIn = Number(tot.input_tokens || 0)
        const curCached = Number(tot.cached_input_tokens || 0)
        const curCacheWrite = Number(tot.cache_write_input_tokens || 0)
        const curOut = Number(tot.output_tokens || 0)
        const curReason = Number(tot.reasoning_output_tokens || 0)

        const dInTotal = curIn >= prevIn ? curIn - prevIn : curIn
        const dCached = curCached >= prevCached ? curCached - prevCached : curCached
        const dCacheWrite = curCacheWrite >= prevCacheWrite ? curCacheWrite - prevCacheWrite : curCacheWrite
        const dOut = curOut >= prevOut ? curOut - prevOut : curOut
        const dReason = curReason >= prevReason ? curReason - prevReason : curReason

        prevIn = curIn
        prevCached = curCached
        prevCacheWrite = curCacheWrite
        prevOut = curOut
        prevReason = curReason

        const newInput = Math.max(0, dInTotal - dCached)
        if (newInput + dCached + dCacheWrite + dOut > 0) {
          events.push({
            providerId: 'codex',
            sessionId,
            timestampMs: ts,
            model: currentModel,
            project: cwd,
            input: newInput,
            cacheRead: dCached,
            cacheWrite: dCacheWrite,
            output: dOut,
            reasoning: dReason
          })
        }
      } else if (last) {
        const dInTotal = Number(last.input_tokens || 0)
        const dCached = Number(last.cached_input_tokens || 0)
        const dCacheWrite = Number(last.cache_write_input_tokens || 0)
        const dOut = Number(last.output_tokens || 0)
        const dReason = Number(last.reasoning_output_tokens || 0)
        const newInput = Math.max(0, dInTotal - dCached)
        if (newInput + dCached + dCacheWrite + dOut > 0) {
          events.push({
            providerId: 'codex',
            sessionId,
            timestampMs: ts,
            model: currentModel,
            project: cwd,
            input: newInput,
            cacheRead: dCached,
            cacheWrite: dCacheWrite,
            output: dOut,
            reasoning: dReason
          })
        }
      }
    }
  }

  const res: ParsedFileCache = { mtimeMs: stat.mtimeMs, size: stat.size, sessionId, cwd, events }
  fileCache.set(filePath, res)
  return res
}

function parseAntigravityFile(filePath: string, stat: fs.Stats, convId: string): ParsedFileCache {
  const cached = fileCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached
  }
  const text = fs.readFileSync(filePath, 'utf8')
  const lines = text.split(/\r?\n/)
  const events: UsageEvent[] = []
  let cwd = ''

  for (const line of lines) {
    if (!line || line[0] !== '{') continue
    if (!line.includes('input_tokens') && !line.includes('output_tokens') && !line.includes('cache_read_tokens')) {
      continue
    }
    let obj: any
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const input = Number(obj.input_tokens || 0)
    const cacheRead = Number(obj.cache_read_tokens || 0)
    const cacheWrite = Number(obj.cache_write_tokens || 0)
    const output = Number(obj.output_tokens || 0)
    const reasoning = Number(obj.reasoning_tokens || obj.thinking_tokens || 0)
    if (input + cacheRead + cacheWrite + output <= 0) continue

    const ts = parseTimestamp(obj.created_at || obj.timestamp, stat.mtimeMs)
    const model = String(obj.model || 'gemini-4-neon')
    events.push({
      providerId: 'antigravity',
      sessionId: convId,
      timestampMs: ts,
      model,
      project: cwd,
      input,
      cacheRead,
      cacheWrite,
      output,
      reasoning
    })
  }

  const res: ParsedFileCache = { mtimeMs: stat.mtimeMs, size: stat.size, sessionId: convId, cwd, events }
  fileCache.set(filePath, res)
  return res
}

function parsePiFile(filePath: string, stat: fs.Stats): ParsedFileCache {
  const cached = fileCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached
  }
  const text = fs.readFileSync(filePath, 'utf8')
  const lines = text.split(/\r?\n/)
  let sessionId = path.basename(filePath, '.jsonl')
  let cwd = ''
  let currentModel = 'unknown'
  const events: UsageEvent[] = []

  for (const line of lines) {
    if (!line || line[0] !== '{') continue
    if (!line.includes('"type":"session"') && !line.includes('"type":"model_change"') && !line.includes('"usage"')) {
      continue
    }
    let obj: any
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (obj.type === 'session') {
      if (obj.id) sessionId = String(obj.id)
      if (obj.cwd) cwd = String(obj.cwd)
      continue
    }
    if (obj.type === 'model_change' && obj.modelId) {
      currentModel = String(obj.modelId)
      continue
    }
    const msg = obj.message
    if (obj.type === 'message' && msg?.role === 'assistant' && msg.usage) {
      const u = msg.usage
      const input = Number(u.input || u.inputTokens || 0)
      const cacheRead = Number(u.cacheRead || u.cacheReadTokens || 0)
      const cacheWrite = Number(u.cacheWrite || u.cacheWriteTokens || 0)
      const output = Number(u.output || u.outputTokens || 0)
      const reasoning = Number(u.reasoning || u.reasoningTokens || 0)
      if (input + cacheRead + cacheWrite + output <= 0) continue

      const model = String(msg.model || currentModel || 'unknown')
      const ts = parseTimestamp(obj.timestamp || msg.timestamp, stat.mtimeMs)
      events.push({
        providerId: 'pi',
        sessionId,
        timestampMs: ts,
        model,
        project: cwd,
        input,
        cacheRead,
        cacheWrite,
        output,
        reasoning
      })
    }
  }

  const res: ParsedFileCache = { mtimeMs: stat.mtimeMs, size: stat.size, sessionId, cwd, events }
  fileCache.set(filePath, res)
  return res
}

function parseClaudeFile(filePath: string, stat: fs.Stats): ParsedFileCache {
  const cached = fileCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached
  }
  const text = fs.readFileSync(filePath, 'utf8')
  const lines = text.split(/\r?\n/)
  const sessionId = path.basename(filePath, '.jsonl')
  let cwd = ''
  const seenMsg = new Set<string>()
  const events: UsageEvent[] = []

  for (const line of lines) {
    if (!line || line[0] !== '{') continue
    if (!line.includes('"usage"') && !line.includes('"cwd"')) continue
    let obj: any
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (obj.cwd && !cwd) cwd = String(obj.cwd)
    const msg = obj.message
    if (msg?.role === 'assistant' && msg.usage) {
      const mid = msg.id ? String(msg.id) : ''
      if (mid && seenMsg.has(mid)) continue
      if (mid) seenMsg.add(mid)
      const u = msg.usage
      const input = Number(u.input_tokens || 0)
      const cacheRead = Number(u.cache_read_input_tokens || 0)
      const cacheWrite = Number(u.cache_creation_input_tokens || 0)
      const output = Number(u.output_tokens || 0)
      if (input + cacheRead + cacheWrite + output <= 0) continue
      events.push({
        providerId: 'claude',
        sessionId,
        timestampMs: parseTimestamp(obj.timestamp, stat.mtimeMs),
        model: String(msg.model || 'claude-sonnet'),
        project: cwd,
        input,
        cacheRead,
        cacheWrite,
        output,
        reasoning: 0
      })
    }
  }

  const res: ParsedFileCache = { mtimeMs: stat.mtimeMs, size: stat.size, sessionId, cwd, events }
  fileCache.set(filePath, res)
  return res
}

function parseDshFile(filePath: string, stat: fs.Stats): ParsedFileCache {
  const cached = fileCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached
  }
  const buf = fs.readFileSync(filePath)
  let sessionId = path.basename(path.dirname(filePath)) || path.basename(filePath)
  let cwd = ''
  let currentModel = 'deepseek'
  const events: UsageEvent[] = []

  forEachDshJsonLine(buf, filePath.endsWith('.zstd'), (line) => {
    if (
      !line.includes('"type":"session"') &&
      !line.includes('"type":"model/selection"') &&
      !line.includes('"type":"assistant/message"')
    ) {
      return
    }
    let obj: any
    try {
      obj = JSON.parse(line)
    } catch {
      return
    }
    if (obj.type === 'session') {
      if (obj.id) sessionId = String(obj.id)
      if (obj.cwd) cwd = String(obj.cwd)
      return
    }
    if (obj.type === 'model/selection' && obj.data?.model) {
      currentModel = String(obj.data.model)
      return
    }
    if (obj.type === 'assistant/message' && obj.data?.usage) {
      const u = obj.data.usage
      const input = Number(u.inputTokens || u.input_tokens || 0)
      const cacheRead = Number(u.cacheReadTokens || u.cache_read_tokens || 0)
      const cacheWrite = Number(u.cacheWriteTokens || u.cache_write_tokens || 0)
      const output = Number(u.outputTokens || u.output_tokens || 0)
      const reasoning = Number(u.reasoningTokens || u.reasoning_tokens || 0)
      if (input + cacheRead + cacheWrite + output <= 0) return

      const model = String(obj.data?.message?.source?.model || currentModel || 'deepseek')
      const ts = parseTimestamp(obj.time || obj.timestamp, stat.mtimeMs)
      events.push({
        providerId: 'dsh',
        sessionId,
        timestampMs: ts,
        model,
        project: cwd,
        input,
        cacheRead,
        cacheWrite,
        output,
        reasoning
      })
    }
  })

  const res: ParsedFileCache = { mtimeMs: stat.mtimeMs, size: stat.size, sessionId, cwd, events }
  fileCache.set(filePath, res)
  return res
}

interface CachedOpenCodeDb {
  sig: string
  events: UsageEvent[]
}

const opencodeDbCache = new Map<string, CachedOpenCodeDb>()

function parseOpenCodeDb(
  dbPath: string,
  workspaces: WorkspaceHint[],
  sessionProjectMap: Map<string, string>
): UsageEvent[] {
  if (!fs.existsSync(dbPath)) return []
  let sig = ''
  try {
    const st = fs.statSync(dbPath)
    sig = `${st.mtimeMs}:${st.size}`
    const walPath = `${dbPath}-wal`
    if (fs.existsSync(walPath)) {
      const wst = fs.statSync(walPath)
      sig += `|${wst.mtimeMs}:${wst.size}`
    }
  } catch {
    return []
  }

  const cached = opencodeDbCache.get(dbPath)
  if (cached && cached.sig === sig) {
    return cached.events
  }

  const DatabaseSync = getSqliteDatabaseSync()
  if (!DatabaseSync) return []

  const events: UsageEvent[] = []
  let db: any = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const tableRows = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>
    const tableSet = new Set(tableRows.map((r) => r.name))

    const sessionTable = tableSet.has('session_v2') ? 'session_v2' : tableSet.has('session') ? 'session' : null
    const msgTable = tableSet.has('session_message') ? 'session_message' : tableSet.has('message') ? 'message' : null
    if (!msgTable) {
      opencodeDbCache.set(dbPath, { sig, events })
      return events
    }

    const sessionCwd = new Map<string, string>()
    if (sessionTable) {
      try {
        const sRows = db.prepare(`SELECT id, directory FROM ${sessionTable}`).all() as Array<{ id: string; directory?: string }>
        for (const r of sRows) {
          if (r.id && r.directory) sessionCwd.set(String(r.id), String(r.directory))
        }
      } catch {}
    }

    const mCols = (db.prepare(`PRAGMA table_info(${msgTable})`).all() as Array<{ name: string }>).map((c) => c.name)
    const hasType = mCols.includes('type')
    const query = hasType
      ? `SELECT session_id, time_created, data FROM ${msgTable} WHERE type = 'assistant' AND data LIKE '%tokens%'`
      : `SELECT session_id, time_created, data FROM ${msgTable} WHERE data LIKE '%tokens%'`
    const rows = db.prepare(query).all() as Array<{ session_id: string; time_created: number; data: string }>

    for (const row of rows) {
      if (!row.data) continue
      let d: any
      try {
        d = JSON.parse(row.data)
      } catch {
        continue
      }
      const t = d.tokens
      if (!t || typeof t !== 'object') continue
      const input = Number(t.input || 0)
      const rawOut = Number(t.output || 0)
      const reasoning = Number(t.reasoning || 0)
      const output = rawOut + reasoning
      const cacheRead = Number(t.cache?.read || 0)
      const cacheWrite = Number(t.cache?.write || 0)
      if (input + cacheRead + cacheWrite + output <= 0) continue

      const sid = String(row.session_id || '')
      const model = String(d.model?.id || d.modelID || d.model || 'unknown')
      const ts = parseTimestamp(d.time?.completed || d.time?.created || row.time_created, Date.now())
      const cwd = sessionCwd.get(sid) || ''
      const proj = sessionProjectMap.get(sid) || resolveProjectName(cwd, workspaces, '')

      events.push({
        providerId: 'opencode',
        sessionId: sid,
        timestampMs: ts,
        model,
        project: proj,
        input,
        cacheRead,
        cacheWrite,
        output,
        reasoning
      })
    }
  } catch {
    return cached?.events || []
  } finally {
    try {
      db?.close()
    } catch {}
  }

  opencodeDbCache.set(dbPath, { sig, events })
  return events
}

export interface ScanResult {
  events: UsageEvent[]
  localProviderIds: Set<string>
  piConfigured: boolean
  dshConfigured: boolean
  opencodeConfigured: boolean
}

export function scanLocalUsage(
  workspaces: WorkspaceHint[],
  sessionProjectMap: Map<string, string>
): ScanResult {
  const home = os.homedir()
  const orcaData = getOrcaAppDataDir()
  const events: UsageEvent[] = []
  const localProviderIds = new Set<string>()

  // 1. Codex sessions (deduplicate by sessionId keeping largest file)
  const codexDirs = [
    path.join(home, '.codex', 'sessions'),
    path.join(orcaData, 'codex-runtime-home', 'sessions')
  ]
  const codexAccRoot = path.join(orcaData, 'codex-accounts')
  if (fs.existsSync(codexAccRoot)) {
    try {
      for (const d of fs.readdirSync(codexAccRoot, { withFileTypes: true })) {
        if (d.isDirectory()) codexDirs.push(path.join(codexAccRoot, d.name, 'sessions'))
      }
    } catch {}
  }
  const codexBySession = new Map<string, { file: string; stat: fs.Stats }>()
  for (const dir of codexDirs) {
    for (const f of walkFiles(dir, (n) => n.endsWith('.jsonl'), 5)) {
      try {
        const st = fs.statSync(f)
        const base = path.basename(f, '.jsonl')
        const prev = codexBySession.get(base)
        if (!prev || st.size > prev.stat.size) codexBySession.set(base, { file: f, stat: st })
      } catch {}
    }
  }
  for (const { file, stat } of codexBySession.values()) {
    try {
      const parsed = parseCodexFile(file, stat)
      if (parsed.events.length > 0) {
        localProviderIds.add('codex')
        const proj =
          sessionProjectMap.get(parsed.sessionId) ||
          resolveProjectName(parsed.cwd, workspaces, '')
        for (const ev of parsed.events) {
          events.push({ ...ev, project: proj })
        }
      }
    } catch {}
  }

  // 2. Antigravity transcripts (deduplicate by brain UUID keeping largest transcript)
  const agyBrainRoots = [
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    path.join(home, '.gemini', 'antigravity', 'brain')
  ]
  for (const sub of ['antigravity-chat', 'antigravity-accounts', 'agy-sessions']) {
    const root = path.join(orcaData, sub)
    if (!fs.existsSync(root)) continue
    try {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (d.isDirectory()) agyBrainRoots.push(path.join(root, d.name, 'brain'))
      }
    } catch {}
  }
  const agyByConv = new Map<string, { file: string; stat: fs.Stats }>()
  for (const brainRoot of agyBrainRoots) {
    if (!fs.existsSync(brainRoot)) continue
    try {
      for (const d of fs.readdirSync(brainRoot, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        const tr = path.join(brainRoot, d.name, '.system_generated', 'logs', 'transcript.jsonl')
        if (!fs.existsSync(tr)) continue
        const st = fs.statSync(tr)
        const prev = agyByConv.get(d.name)
        if (!prev || st.size > prev.stat.size) agyByConv.set(d.name, { file: tr, stat: st })
      }
    } catch {}
  }
  for (const [convId, { file, stat }] of agyByConv.entries()) {
    try {
      const parsed = parseAntigravityFile(file, stat, convId)
      if (parsed.events.length > 0) {
        localProviderIds.add('antigravity')
        const proj = sessionProjectMap.get(convId) || ''
        for (const ev of parsed.events) {
          events.push({ ...ev, project: proj })
        }
      }
    } catch {}
  }

  // 3. Pi sessions
  const piRoot = path.join(home, '.pi', 'agent')
  const piSessionsDir = path.join(piRoot, 'sessions')
  const piConfigured =
    fs.existsSync(path.join(piRoot, 'models.json')) ||
    fs.existsSync(path.join(piRoot, 'auth.json')) ||
    fs.existsSync(piSessionsDir)
  for (const f of walkFiles(piSessionsDir, (n) => n.endsWith('.jsonl'), 3)) {
    try {
      const st = fs.statSync(f)
      const parsed = parsePiFile(f, st)
      if (parsed.events.length > 0) {
        localProviderIds.add('pi')
        const proj =
          sessionProjectMap.get(parsed.sessionId) ||
          resolveProjectName(parsed.cwd, workspaces, '')
        for (const ev of parsed.events) {
          events.push({ ...ev, project: proj })
        }
      }
    } catch {}
  }

  // 4. Claude Code sessions (auto-detected if present)
  const claudeProjects = path.join(home, '.claude', 'projects')
  for (const f of walkFiles(claudeProjects, (n) => n.endsWith('.jsonl'), 3)) {
    try {
      const st = fs.statSync(f)
      const parsed = parseClaudeFile(f, st)
      if (parsed.events.length > 0) {
        localProviderIds.add('claude')
        const proj =
          sessionProjectMap.get(parsed.sessionId) ||
          resolveProjectName(parsed.cwd, workspaces, '')
        for (const ev of parsed.events) {
          events.push({ ...ev, project: proj })
        }
      }
    } catch {}
  }

  // 5. DeepSeek Harness (dsh) sessions (~/.dsh/sessions/**/*.jsonl.zstd or *.jsonl)
  const dshRoot = path.join(home, '.dsh')
  const dshSessionsDir = path.join(dshRoot, 'sessions')
  const dshConfigured = fs.existsSync(dshSessionsDir) || fs.existsSync(path.join(dshRoot, 'profiles'))
  const scanCutoffMs = Date.now() - 75 * 86_400_000
  const dshBySession = new Map<string, { file: string; stat: fs.Stats }>()
  for (const f of walkFiles(dshSessionsDir, (n) => n.endsWith('.jsonl.zstd') || n.endsWith('.jsonl'), 4)) {
    try {
      const st = fs.statSync(f)
      if (st.mtimeMs < scanCutoffMs) continue
      const key = path.basename(path.dirname(f)) || path.basename(f)
      const prev = dshBySession.get(key)
      if (!prev || st.size > prev.stat.size) dshBySession.set(key, { file: f, stat: st })
    } catch {}
  }
  for (const { file, stat } of dshBySession.values()) {
    try {
      const parsed = parseDshFile(file, stat)
      if (parsed.events.length > 0) {
        localProviderIds.add('dsh')
        const proj =
          sessionProjectMap.get(parsed.sessionId) ||
          resolveProjectName(parsed.cwd, workspaces, '')
        for (const ev of parsed.events) {
          events.push({ ...ev, project: proj })
        }
      }
    } catch {}
  }

  // 6. OpenCode SQLite database (~/.local/share/opencode/opencode.db)
  const ocCandidates = new Set<string>([
    path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  ])
  if (process.env.XDG_DATA_HOME) {
    ocCandidates.add(path.join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db'))
  }
  if (process.platform === 'win32') {
    if (process.env.APPDATA) ocCandidates.add(path.join(process.env.APPDATA, 'opencode', 'opencode.db'))
    if (process.env.LOCALAPPDATA) ocCandidates.add(path.join(process.env.LOCALAPPDATA, 'opencode', 'opencode.db'))
  }
  let opencodeConfigured = false
  for (const dbPath of ocCandidates) {
    if (!fs.existsSync(dbPath)) continue
    opencodeConfigured = true
    try {
      const ocEvents = parseOpenCodeDb(dbPath, workspaces, sessionProjectMap)
      if (ocEvents.length > 0) {
        localProviderIds.add('opencode')
        for (const ev of ocEvents) events.push(ev)
      }
    } catch {}
  }

  return { events, localProviderIds, piConfigured, dshConfigured, opencodeConfigured }
}

function localDateKey(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function startOfLocalDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

export function aggregateRange(
  events: UsageEvent[],
  rangeKey: RangeKey,
  visibleProviderIds: Set<string>,
  now = new Date(),
  providerLabels?: Map<string, string>
): RangeStats {
  const todayStart = startOfLocalDay(now)
  const cutoff =
    rangeKey === 'today'
      ? todayStart
      : rangeKey === '7d'
        ? todayStart - 6 * 86_400_000
        : todayStart - 29 * 86_400_000

  const filtered = events.filter((e) => e.timestampMs >= cutoff && visibleProviderIds.has(e.providerId))

  const activeDaysSet = new Set<string>()
  const allSessions = new Set<string>()
  let totalInput = 0
  let totalOutput = 0
  let totalCache = 0
  let totalReasoning = 0
  let totalCostUsd = 0
  let hasEstimatedPricing = false

  type ProvAcc = {
    id: string
    input: number
    cacheRead: number
    cacheWrite: number
    output: number
    reasoning: number
    costUsd: number
    sessions: Set<string>
    modelTokens: Map<string, number>
    projects: Map<string, { tokens: number; sessions: Set<string> }>
  }
  const provMap = new Map<string, ProvAcc>()

  // Pre-seed visible providers so bound/installed Orca tools with 0 usage in this window still show cleanly
  for (const pid of visibleProviderIds) {
    if (!pid) continue
    provMap.set(pid, {
      id: pid,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      costUsd: 0,
      sessions: new Set(),
      modelTokens: new Map(),
      projects: new Map()
    })
  }

  type ModelAcc = {
    model: string
    providerId: string
    totalTokens: number
    cacheTokens: number
    costUsd: number
    estimated: boolean
  }
  const modelMap = new Map<string, ModelAcc>()

  for (const ev of filtered) {
    const cache = ev.cacheRead + ev.cacheWrite
    const tot = ev.input + cache + ev.output
    if (tot <= 0) continue

    activeDaysSet.add(localDateKey(ev.timestampMs))
    allSessions.add(`${ev.providerId}:${ev.sessionId}`)

    totalInput += ev.input
    totalOutput += ev.output
    totalCache += cache
    totalReasoning += ev.reasoning

    const { usd, estimated } = computeCostUsd(ev.model, {
      input: ev.input,
      cacheRead: ev.cacheRead,
      cacheWrite: ev.cacheWrite,
      output: ev.output
    })
    totalCostUsd += usd
    if (estimated) hasEstimatedPricing = true

    let pa = provMap.get(ev.providerId)
    if (!pa) {
      pa = {
        id: ev.providerId,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
        costUsd: 0,
        sessions: new Set(),
        modelTokens: new Map(),
        projects: new Map()
      }
      provMap.set(ev.providerId, pa)
    }
    pa.input += ev.input
    pa.cacheRead += ev.cacheRead
    pa.cacheWrite += ev.cacheWrite
    pa.output += ev.output
    pa.reasoning += ev.reasoning
    pa.costUsd += usd
    pa.sessions.add(ev.sessionId)

    const normModel = normalizeModelLabel(ev.model)
    pa.modelTokens.set(normModel, (pa.modelTokens.get(normModel) || 0) + tot)

    let pr = pa.projects.get(ev.project)
    if (!pr) {
      pr = { tokens: 0, sessions: new Set() }
      pa.projects.set(ev.project, pr)
    }
    pr.tokens += tot
    pr.sessions.add(ev.sessionId)

    const mk = `${ev.providerId}::${normModel}`
    let ma = modelMap.get(mk)
    if (!ma) {
      ma = {
        model: normModel,
        providerId: ev.providerId,
        totalTokens: 0,
        cacheTokens: 0,
        costUsd: 0,
        estimated
      }
      modelMap.set(mk, ma)
    }
    ma.totalTokens += tot
    ma.cacheTokens += cache
    ma.costUsd += usd
    if (estimated) ma.estimated = true
  }

  const totalTokens = totalInput + totalOutput + totalCache
  const totalInputInclCache = totalInput + totalCache
  const cacheSharePct = totalInputInclCache > 0 ? Math.round((totalCache / totalInputInclCache) * 100) : 0

  const providers: ProviderRangeSummary[] = Array.from(provMap.values())
    .map((pa) => {
      const meta = resolveProviderMeta(pa.id, providerLabels)
      const pCache = pa.cacheRead + pa.cacheWrite
      const pTotal = pa.input + pCache + pa.output
      const pInAll = pa.input + pCache
      const topModel =
        Array.from(pa.modelTokens.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] || ''
      const projects = Array.from(pa.projects.entries())
        .map(([project, v]) => ({ project, totalTokens: v.tokens, sessions: v.sessions.size }))
        .sort((a, b) => b.totalTokens - a.totalTokens)
      return {
        id: pa.id,
        name: meta.name,
        mono: meta.mono,
        primaryModel: topModel,
        totalTokens: pTotal,
        inputTokens: pa.input,
        cacheReadTokens: pa.cacheRead,
        cacheWriteTokens: pa.cacheWrite,
        outputTokens: pa.output,
        reasoningTokens: pa.reasoning,
        cacheSharePct: pInAll > 0 ? Math.round((pCache / pInAll) * 100) : 0,
        sessions: pa.sessions.size,
        costUsd: pa.costUsd,
        projects
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const models: ModelCostRow[] = Array.from(modelMap.values())
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
    .map((m) => {
      const meta = resolveProviderMeta(m.providerId, providerLabels)
      return {
        model: m.model,
        providerId: m.providerId,
        providerName: meta.name,
        totalTokens: m.totalTokens,
        cacheSharePct: m.totalTokens > 0 ? Math.round((m.cacheTokens / m.totalTokens) * 100) : 0,
        costUsd: m.costUsd,
        sharePct: totalCostUsd > 0 ? Math.round((m.costUsd / totalCostUsd) * 100) : 0,
        estimated: m.estimated
      }
    })

  return {
    totalTokens,
    activeDays: activeDaysSet.size,
    cacheSharePct,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    cacheTokens: totalCache,
    reasoningTokens: totalReasoning,
    sessionCount: allSessions.size,
    costUsd: totalCostUsd,
    hasEstimatedPricing,
    providers,
    models
  }
}

export function buildCalendarHeatmap(
  events: UsageEvent[],
  visibleProviderIds: Set<string>,
  now = new Date()
): { bestDateKey: string | null; cells: HeatmapCell[] } {
  const daily = new Map<string, number>()
  for (const ev of events) {
    if (!visibleProviderIds.has(ev.providerId)) continue
    const tot = ev.input + ev.cacheRead + ev.cacheWrite + ev.output
    if (tot <= 0) continue
    const k = localDateKey(ev.timestampMs)
    daily.set(k, (daily.get(k) || 0) + tot)
  }

  const todayStart = startOfLocalDay(now)
  const cells: HeatmapCell[] = []
  let bestKey = ''
  let bestVal = 0

  for (let daysAgo = 69; daysAgo >= 0; daysAgo--) {
    const d = new Date(todayStart)
    d.setDate(d.getDate() - daysAgo)
    const key = localDateKey(d.getTime())
    const totalTokens = daily.get(key) || 0
    if (totalTokens > bestVal) {
      bestVal = totalTokens
      bestKey = key
    }
    cells.push({
      dateKey: key,
      totalTokens,
      level: 0,
      future: false
    })
  }

  if (bestVal > 0) {
    for (const c of cells) {
      if (c.totalTokens <= 0) continue
      const ratio = c.totalTokens / bestVal
      if (ratio >= 0.75) c.level = 4
      else if (ratio >= 0.45) c.level = 3
      else if (ratio >= 0.18) c.level = 2
      else c.level = 1
    }
  }

  return {
    bestDateKey: bestKey || null,
    cells
  }
}

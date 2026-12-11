import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { QuotaAccountItem, QuotaBalanceEntry, QuotaBucketItem, QuotaProviderGroup } from './protocol'

export interface OrcaAccountSnapshot {
  boundProviderIds: Set<string>
  providerLabels: Map<string, string>
  groups: QuotaProviderGroup[]
  error: string | null
}

export interface InstalledAgentInfo {
  id: string
  name: string
}

export function normalizeProviderId(raw: string): string {
  const s = (raw || '').trim().toLowerCase()
  if (!s) return ''
  if (s === 'opencodego' || s === 'opencode-go' || s === 'opencode2') return 'opencode'
  if (s === 'deepseek' || s === 'deepseek-harness') return 'dsh'
  if (s === 'claude-code') return 'claude'
  if (s === 'gemini-cli') return 'gemini'
  if (s === 'kimi-code') return 'kimi'
  return s
}

export async function fetchOrcaInstalledAgents(): Promise<InstalledAgentInfo[]> {
  try {
    const raw = await execOrcaJson(['agent', 'installed', '--json'])
    const list = Array.isArray(raw?.result?.agents) ? raw.result.agents : []
    const seen = new Map<string, string>()
    for (const item of list) {
      const id = normalizeProviderId(String(item?.id || ''))
      if (!id) continue
      if (!seen.has(id)) {
        const name = id === 'dsh' ? 'DSH' : id === 'opencode' ? 'OpenCode' : String(item?.name || id)
        seen.set(id, name)
      }
    }
    return Array.from(seen.entries()).map(([id, name]) => ({ id, name }))
  } catch {
    return []
  }
}

function buildOrcaCliEnv(): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return process.env
  const env: NodeJS.ProcessEnv = { ...process.env }
  const home = os.homedir().trim() || env.USERPROFILE?.trim() || env.HOME?.trim()
  if (home) {
    const hasAppData = Object.entries(env).some(
      ([k, v]) => k.toUpperCase() === 'APPDATA' && Boolean(v?.trim())
    )
    if (!hasAppData) {
      env.APPDATA = path.join(home, 'AppData', 'Roaming')
    }
    const hasLocalAppData = Object.entries(env).some(
      ([k, v]) => k.toUpperCase() === 'LOCALAPPDATA' && Boolean(v?.trim())
    )
    if (!hasLocalAppData) {
      env.LOCALAPPDATA = path.join(home, 'AppData', 'Local')
    }
  }
  return env
}

function resolveOrcaExecutable(): string {
  if (process.env.ORCA_CLI_COMMAND?.trim()) return process.env.ORCA_CLI_COMMAND.trim()
  if (process.platform === 'win32') {
    const fromExec = path.join(path.dirname(process.execPath), 'resources', 'bin', 'orca.exe')
    if (fs.existsSync(fromExec)) return fromExec
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    const candidates = [
      path.join(localApp, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
      path.join(localApp, 'Programs', 'orca', 'resources', 'cli', 'orca.exe')
    ]
    for (const c of candidates) {
      if (fs.existsSync(c)) return c
    }
    return 'orca.exe'
  }
  if (process.platform === 'darwin') {
    const bundled = '/Applications/Orca.app/Contents/Resources/bin/orca'
    return fs.existsSync(bundled) ? bundled : 'orca'
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    try {
      const cli = path.join(dir, 'orca-ide')
      fs.accessSync(cli, fs.constants.X_OK)
      return cli
    } catch {}
  }
  return 'orca'
}

function execOrcaJson(args: string[], timeoutMs = 15000): Promise<any> {
  const bin = resolveOrcaExecutable()
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: buildOrcaCliEnv()
      },
      (err, stdout) => {
        if (err) {
          const detail = `Orca CLI failed (${err.code || err.signal || "unknown"})`
          reject(new Error(detail))
          return
        }
        try {
          resolve(JSON.parse(stdout))
        } catch (parseErr) {
          reject(parseErr)
        }
      }
    )
  })
}

let ownPluginKey: string | undefined

export async function resolveOwnPluginKey(): Promise<string> {
  if (ownPluginKey) return ownPluginKey
  try {
    const listing = await execOrcaJson(['plugin', 'list', '--json'])
    const candidates = listing.result?.plugins?.filter((p: any) =>
      typeof p.pluginKey === 'string' && p.pluginKey.endsWith('.quiet-usage') &&
      p.enabled !== false && (p.enabled || ['running', 'active', 'enabled', 'idle', 'ready'].includes(p.status))
    )
    const match = candidates?.find((p: any) => p.status === 'running') || candidates?.[0]
    if (match) {
      ownPluginKey = String(match.pluginKey)
      return ownPluginKey
    }
  } catch {}
  return 'local.quiet-usage'
}

export async function openPluginPanel(): Promise<void> {
  const key = await resolveOwnPluginKey()
  await execOrcaJson(['plugin', 'open', key, '--panel', 'dashboard', '--json'])
}

function shortenAccountLabel(label: string): string {
  const s = (label || '').trim()
  if (!s) return ''
  const at = s.indexOf('@')
  const head = at > 0 ? s.slice(0, at) : s
  return head.length > 13 ? head.slice(0, 12) + '…' : head
}

function clampPct(n: unknown): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : 0
  return Math.max(0, Math.min(100, v))
}

function makeBucket(
  bucketKind: QuotaBucketItem['bucketKind'],
  group: string,
  usedPercentRaw: unknown,
  resetsAt: number | null | undefined,
  windowMinutes?: number | null
): QuotaBucketItem {
  const usedPercent = clampPct(usedPercentRaw)
  return {
    bucketKind,
    group,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt: resetsAt && resetsAt > 0 ? resetsAt : null,
    windowMinutes: typeof windowMinutes === 'number' ? windowMinutes : null
  }
}

function hasQuotaSnapshot(rl: any): boolean {
  if (!rl || typeof rl !== 'object') return false
  if (rl.status === 'unavailable') return false
  if (rl.session || rl.weekly || rl.monthly) return true
  if (Array.isArray(rl.buckets) && rl.buckets.length > 0) return true
  if (
    rl.prepaidBalance?.available &&
    Array.isArray(rl.prepaidBalance.entries) &&
    rl.prepaidBalance.entries.length > 0
  ) {
    return true
  }
  return false
}

function parsePrepaidBalances(rl: any): QuotaBalanceEntry[] {
  if (!rl?.prepaidBalance?.available || !Array.isArray(rl.prepaidBalance.entries)) return []
  const out: QuotaBalanceEntry[] = []
  for (const e of rl.prepaidBalance.entries) {
    const code = String(e?.currencyCode || '').trim().toUpperCase()
    const total = Number(e?.total)
    if (!code || !Number.isFinite(total)) continue
    const granted = Number(e?.granted || 0)
    const toppedUp = Number(e?.toppedUp || 0)
    out.push({
      currencyCode: code,
      total,
      granted: Number.isFinite(granted) ? granted : 0,
      toppedUp: Number.isFinite(toppedUp) ? toppedUp : 0
    })
  }
  return out
}

function parseAntigravityAccount(raw: any, fallbackIndex: number): QuotaAccountItem | null {
  const rl = raw?.rateLimits || raw
  if (!hasQuotaSnapshot(rl)) return null
  const email: string =
    raw?.email || rl?.usageMetadata?.account?.email || ''
  const id: string = raw?.accountId || rl?.usageMetadata?.account?.id || email || `antigravity-${fallbackIndex}`
  const active: boolean = raw?.active !== undefined ? Boolean(raw.active) : fallbackIndex === 0

  const primaryBuckets: QuotaBucketItem[] = []
  const secondaryBuckets: QuotaBucketItem[] = []

  const buckets = Array.isArray(rl.buckets) ? rl.buckets : []
  if (buckets.length > 0) {
    // Sort Five Hour before Weekly inside each group
    const sorted = [...buckets].sort((a, b) => (a.windowMinutes || 99999) - (b.windowMinutes || 99999))
    for (const b of sorted) {
      const grp = String(b.group || '')
      const is5h = b.windowMinutes === 300 || /five hour/i.test(String(b.name || b.windowName || ''))
      const isGemini = /gemini/i.test(grp) || /gemini/i.test(String(b.name || ''))
      const shortGroup = isGemini ? 'Gemini' : grp.replace(/\s*models?\s*/i, '').trim()
      const item = makeBucket(
        is5h ? 'session' : 'weekly',
        shortGroup,
        b.usedPercent,
        b.resetsAt,
        b.windowMinutes || (is5h ? 300 : null)
      )
      if (isGemini) {
        primaryBuckets.push(item)
      } else {
        secondaryBuckets.push(item)
      }
    }
  } else {
    if (rl.session) {
      primaryBuckets.push(
        makeBucket('session', 'Gemini', rl.session.usedPercent, rl.session.resetsAt, rl.session.windowMinutes || 300)
      )
    }
    if (rl.weekly) {
      primaryBuckets.push(
        makeBucket('weekly', 'Gemini', rl.weekly.usedPercent, rl.weekly.resetsAt, rl.weekly.windowMinutes)
      )
    }
  }

  // If secondary buckets have actual usage (> 0), promote them to primary so user sees them directly
  const activeSecondary = secondaryBuckets.filter((b) => b.usedPercent > 0)
  const untouchedSecondary = secondaryBuckets.filter((b) => b.usedPercent === 0)
  const mergedPrimary = [...primaryBuckets, ...activeSecondary]

  const primary5h = mergedPrimary.find((b) => b.windowMinutes === 300) || mergedPrimary[0] || null
  const updatedAt = typeof rl.updatedAt === 'number' && rl.updatedAt > 0 ? rl.updatedAt : null
  const statusError = typeof rl.error === 'string' && rl.error.trim() ? rl.error.trim() : null
  return {
    id,
    label: email,
    shortLabel: shortenAccountLabel(email),
    active,
    planBadge: null,
    resetCredits: 0,
    primaryRemainingPct: primary5h ? primary5h.remainingPercent : null,
    primaryBuckets: mergedPrimary,
    secondaryBuckets: untouchedSecondary,
    stale: rl.status !== 'ok',
    updatedAt,
    statusError
  }
}

function formatPlanName(planType: unknown): string | null {
  const s = String(planType || '').trim()
  if (!s) return null
  if (/prolite/i.test(s)) return 'Pro Lite'
  if (/pro/i.test(s)) return 'Pro'
  if (/plus/i.test(s)) return 'Plus'
  if (/ultra/i.test(s)) return 'Ultra'
  if (/team/i.test(s)) return 'Team'
  if (/max/i.test(s)) return 'Max'
  return s
}

function parseGenericRateLimitAccount(
  rl: any,
  opts: { id: string; label: string; active: boolean }
): QuotaAccountItem | null {
  if (!hasQuotaSnapshot(rl)) return null
  const primaryBuckets: QuotaBucketItem[] = []
  if (rl.session) {
    const mins = rl.session.windowMinutes
    primaryBuckets.push(
      makeBucket('session', 'session', rl.session.usedPercent, rl.session.resetsAt, mins)
    )
  }
  if (rl.weekly) {
    primaryBuckets.push(
      makeBucket('weekly', 'weekly', rl.weekly.usedPercent, rl.weekly.resetsAt, rl.weekly.windowMinutes)
    )
  }
  if (rl.monthly) {
    primaryBuckets.push(
      makeBucket('monthly', 'monthly', rl.monthly.usedPercent, rl.monthly.resetsAt, rl.monthly.windowMinutes)
    )
  }
  if (primaryBuckets.length === 0 && Array.isArray(rl.buckets) && rl.buckets.length > 0) {
    const sorted = [...rl.buckets].sort((a, b) => (a.windowMinutes || 99999) - (b.windowMinutes || 99999))
    for (const b of sorted) {
      const mins = typeof b.windowMinutes === 'number' ? b.windowMinutes : null
      const kind: QuotaBucketItem['bucketKind'] =
        mins && mins >= 40000 ? 'monthly' : mins && mins >= 5000 ? 'weekly' : 'session'
      const grp = String(b.group || b.name || kind).trim() || kind
      primaryBuckets.push(makeBucket(kind, grp, b.usedPercent, b.resetsAt, mins))
    }
  }
  const balances = parsePrepaidBalances(rl)
  if (primaryBuckets.length === 0 && balances.length === 0) return null

  const credits = Number(rl.rateLimitResetCredits?.availableCount || 0)
  const updatedAt = typeof rl.updatedAt === 'number' && rl.updatedAt > 0 ? rl.updatedAt : null
  const statusError = typeof rl.error === 'string' && rl.error.trim() ? rl.error.trim() : null
  return {
    id: opts.id,
    label: opts.label,
    shortLabel: shortenAccountLabel(opts.label),
    active: opts.active,
    planBadge: formatPlanName(rl.planType),
    resetCredits: Number.isFinite(credits) ? credits : 0,
    primaryRemainingPct: primaryBuckets.length > 0 ? primaryBuckets[0].remainingPercent : null,
    primaryBuckets,
    secondaryBuckets: [],
    ...(balances.length > 0 ? { balances } : {}),
    stale: rl.status !== 'ok',
    updatedAt,
    statusError
  }
}

export async function fetchOrcaAccountSnapshot(): Promise<OrcaAccountSnapshot> {
  try {
    const raw = await execOrcaJson(['account', 'list', '--json'])
    const res = raw?.result || {}
    const rl = res.rateLimits || {}
    const boundProviderIds = new Set<string>()
    const providerLabels = new Map<string, string>()
    const handledRlKeys = new Set<string>([
      'antigravity',
      'antigravityAccounts',
      'codex',
      'inactiveCodexAccounts',
      'claude',
      'inactiveClaudeAccounts'
    ])
    const groups: QuotaProviderGroup[] = []

    if (rl.opencodeGoApiKeyConfigured) boundProviderIds.add('opencode')
    if (rl.deepseekApiKeyConfigured) boundProviderIds.add('dsh')

    // 1. Antigravity (multi-account native support)
    const agyAccounts: QuotaAccountItem[] = []
    if (Array.isArray(rl.antigravityAccounts) && rl.antigravityAccounts.length > 0) {
      rl.antigravityAccounts.forEach((acc: any, idx: number) => {
        const parsed = parseAntigravityAccount(acc, idx)
        if (parsed) agyAccounts.push(parsed)
      })
    } else if (hasQuotaSnapshot(rl.antigravity)) {
      const parsed = parseAntigravityAccount(rl.antigravity, 0)
      if (parsed) agyAccounts.push(parsed)
    }
    if (agyAccounts.length > 0) {
      agyAccounts.sort((a, b) => Number(b.active) - Number(a.active))
      boundProviderIds.add('antigravity')
      groups.push({ providerId: 'antigravity', providerName: 'Antigravity', accounts: agyAccounts })
    }

    // 2. Codex (active + inactiveCodexAccounts, deduplicating codex-system-default if same account)
    const codexAccounts: QuotaAccountItem[] = []
    const seenCodexProviderIds = new Set<string>()
    const seenCodexEmails = new Set<string>()
    if (hasQuotaSnapshot(rl.codex)) {
      const activeMeta = res.codex?.accounts?.find((a: any) => a.id === res.codex?.activeAccountId)
      const activeEmail = activeMeta?.email || res.codex?.systemDefault?.email || ''
      const activePid = activeMeta?.providerAccountId || res.codex?.systemDefault?.providerAccountId || ''
      const parsed = parseGenericRateLimitAccount(rl.codex, {
        id: res.codex?.activeAccountId || activeEmail || 'default',
        label: activeEmail,
        active: true
      })
      if (parsed) {
        codexAccounts.push(parsed)
        if (activePid) seenCodexProviderIds.add(String(activePid))
        if (activeEmail) seenCodexEmails.add(activeEmail.toLowerCase())
      }
    }
    if (Array.isArray(rl.inactiveCodexAccounts)) {
      rl.inactiveCodexAccounts.forEach((acc: any, idx: number) => {
        const isSysDefault = acc?.accountId === 'codex-system-default'
        const managedMeta = res.codex?.accounts?.find((a: any) => a.id === acc?.accountId)
        const email =
          acc?.email ||
          acc?.label ||
          managedMeta?.email ||
          (isSysDefault ? res.codex?.systemDefault?.email || '' : '')
        const pid =
          managedMeta?.providerAccountId ||
          (isSysDefault ? res.codex?.systemDefault?.providerAccountId || '' : '')
        if (pid && seenCodexProviderIds.has(String(pid))) return
        if (email && seenCodexEmails.has(email.toLowerCase())) return
        const parsed = parseGenericRateLimitAccount(acc?.rateLimits || acc, {
          id: acc?.accountId || email || `backup-${idx}`,
          label: email,
          active: false
        })
        if (parsed) {
          codexAccounts.push(parsed)
          if (pid) seenCodexProviderIds.add(String(pid))
          if (email) seenCodexEmails.add(email.toLowerCase())
        }
      })
    }
    if (codexAccounts.length > 0) {
      boundProviderIds.add('codex')
      groups.push({ providerId: 'codex', providerName: 'Codex', accounts: codexAccounts })
    }

    // 3. Claude (active + inactiveClaudeAccounts)
    const claudeAccounts: QuotaAccountItem[] = []
    const seenClaudeEmails = new Set<string>()
    if (hasQuotaSnapshot(rl.claude)) {
      const activeEmail =
        res.claude?.accounts?.find((a: any) => a.id === res.claude?.activeAccountId)?.email ||
        ''
      const parsed = parseGenericRateLimitAccount(rl.claude, {
        id: res.claude?.activeAccountId || activeEmail || 'default',
        label: activeEmail,
        active: true
      })
      if (parsed) {
        claudeAccounts.push(parsed)
        if (activeEmail) seenClaudeEmails.add(activeEmail.toLowerCase())
      }
    }
    if (Array.isArray(rl.inactiveClaudeAccounts)) {
      rl.inactiveClaudeAccounts.forEach((acc: any, idx: number) => {
        const managedMeta = res.claude?.accounts?.find((a: any) => a.id === acc?.accountId)
        const email = acc?.email || acc?.label || managedMeta?.email || ''
        if (email && seenClaudeEmails.has(email.toLowerCase())) return
        const parsed = parseGenericRateLimitAccount(acc?.rateLimits || acc, {
          id: acc?.accountId || email || `backup-${idx}`,
          label: email,
          active: false
        })
        if (parsed) {
          claudeAccounts.push(parsed)
          if (email) seenClaudeEmails.add(email.toLowerCase())
        }
      })
    }
    if (claudeAccounts.length > 0) {
      boundProviderIds.add('claude')
      groups.push({ providerId: 'claude', providerName: 'Claude', accounts: claudeAccounts })
    }

    // 4. Other Orca-supported providers (known aliases + auto-discovery for any provider with quota data)
    const extraSpecs: Array<[string, string, string]> = [
      ['gemini', 'gemini', 'Gemini CLI'],
      ['opencodeGo', 'opencode', 'OpenCode Go'],
      ['deepseek', 'dsh', 'DSH'],
      ['copilot', 'copilot', 'GitHub Copilot'],
      ['kimi', 'kimi', 'Kimi Code'],
      ['cursor', 'cursor', 'Cursor'],
      ['minimax', 'minimax', 'MiniMax'],
      ['grok', 'grok', 'Grok'],
      ['zcode', 'zcode', 'ZCode'],
      ['muse', 'muse', 'Muse']
    ]
    for (const [rlKey, providerId, displayName] of extraSpecs) {
      handledRlKeys.add(rlKey)
      const entry = rl[rlKey]
      if (entry?.status === 'ok' || hasQuotaSnapshot(entry)) {
        boundProviderIds.add(providerId)
        providerLabels.set(providerId, providerId === 'opencode' ? 'OpenCode' : displayName)
        const defaultLabel =
          providerId === 'dsh' && entry?.usageMetadata?.credentialSource === 'env'
            ? 'DeepSeek API'
            : displayName
        const parsed = parseGenericRateLimitAccount(entry, {
          id: `${providerId}:default`,
          label: entry?.usageMetadata?.account?.email || defaultLabel,
          active: true
        })
        if (parsed) {
          groups.push({ providerId, providerName: displayName, accounts: [parsed] })
        }
      }
    }

    // Dynamic fallback: pick up any future Orca rateLimits provider with valid or cached quota data
    for (const [rlKey, entry] of Object.entries(rl)) {
      if (handledRlKeys.has(rlKey)) continue
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      if ((entry as any).status !== 'ok' && !hasQuotaSnapshot(entry)) continue
      const providerId = normalizeProviderId(String((entry as any).provider || rlKey))
      if (!providerId) continue
      const displayName = rlKey.charAt(0).toUpperCase() + rlKey.slice(1)
      boundProviderIds.add(providerId)
      if (!providerLabels.has(providerId)) providerLabels.set(providerId, displayName)
      const parsed = parseGenericRateLimitAccount(entry, {
        id: `${providerId}:default`,
        label: (entry as any)?.usageMetadata?.account?.email || displayName,
        active: true
      })
      if (parsed && !groups.some((g) => g.providerId === providerId)) {
        groups.push({ providerId, providerName: displayName, accounts: [parsed] })
      }
    }

    return { boundProviderIds, providerLabels, groups, error: null }
  } catch (err) {
    return {
      boundProviderIds: new Set<string>(),
      providerLabels: new Map<string, string>(),
      groups: [],
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

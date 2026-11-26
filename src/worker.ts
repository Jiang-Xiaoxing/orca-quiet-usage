import type { OrcaWorkerApi } from 'orca/worker'
import type { DashboardPayload, UserPrefs } from './protocol'
import { fetchOrcaAccountSnapshot, openPluginPanel } from './quotas'
import { aggregateRange, buildCalendarHeatmap, scanLocalUsage, type WorkspaceHint } from './scanner'

const chinese = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().startsWith('zh')
const PREFS_KEY = 'quietUsage.prefs.v1'
const DEFAULT_PREFS: UserPrefs = {
  tab: 'usage',
  range: '7d',
  selectedAccounts: {}
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

export default function activate(orca: OrcaWorkerApi) {
  let cachedPayload: DashboardPayload | null = null
  let cachedAt = 0
  let inflight: Promise<DashboardPayload> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null

  async function readHostMappings(): Promise<{
    workspaces: WorkspaceHint[]
    sessionProjects: Map<string, string>
  }> {
    const workspaces: WorkspaceHint[] = []
    const wsIdToName = new Map<string, string>()
    const sessionProjects = new Map<string, string>()

    try {
      if (orca.host.has('workspace.list')) {
        const wl = await orca.host.call('workspace.list', {})
        for (const w of wl.workspaces || []) {
          const display = w.project || w.name || ''
          if (w.path && display) workspaces.push({ name: display, path: w.path })
          if (w.id && display) wsIdToName.set(w.id, display)
        }
      }
    } catch (err) {
      orca.log(`workspace.list skipped: ${err instanceof Error ? err.message : String(err)}`)
    }

    try {
      if (orca.host.has('agent.listSessions')) {
        const sl = await orca.host.call('agent.listSessions', { limit: 200 })
        for (const s of sl.sessions || []) {
          if (s.sessionId && s.workspaceId) {
            const name = wsIdToName.get(s.workspaceId)
            if (name) sessionProjects.set(s.sessionId, name)
          }
        }
      }
    } catch (err) {
      orca.log(`agent.listSessions skipped: ${err instanceof Error ? err.message : String(err)}`)
    }

    return { workspaces, sessionProjects }
  }

  async function buildDashboard(force = false): Promise<DashboardPayload> {
    const now = Date.now()
    if (!force && cachedPayload && now - cachedAt < 25_000) {
      return cachedPayload
    }
    if (inflight) return inflight

    inflight = (async () => {
      const [{ workspaces, sessionProjects }, accountSnap] = await Promise.all([
        readHostMappings(),
        fetchOrcaAccountSnapshot()
      ])
      const scanned = scanLocalUsage(workspaces, sessionProjects)

      // Auto-detect rule: show tools bound in Orca OR actively having local records (e.g. Pi)
      const visibleProviders = new Set<string>([
        ...accountSnap.boundProviderIds,
        ...scanned.localProviderIds
      ])
      if (scanned.piConfigured) {
        visibleProviders.add('pi')
      }

      const nowDate = new Date()
      const ranges = {
        today: aggregateRange(scanned.events, 'today', visibleProviders, nowDate),
        '7d': aggregateRange(scanned.events, '7d', visibleProviders, nowDate),
        '30d': aggregateRange(scanned.events, '30d', visibleProviders, nowDate)
      }
      const heatmap = buildCalendarHeatmap(scanned.events, visibleProviders, nowDate)

      // Tools present in usage/config that don't have fixed Orca subscription quota bars
      const quotaProviderIds = new Set(accountSnap.groups.map((g) => g.providerId))
      const nonQuotaTools: string[] = []
      if (visibleProviders.has('pi') && !quotaProviderIds.has('pi')) {
        nonQuotaTools.push('Pi')
      }

      const labelMap: Record<string, string> = {
        codex: 'Codex',
        antigravity: 'Antigravity',
        pi: 'Pi',
        claude: 'Claude',
        gemini: 'Gemini',
        opencode: 'OpenCode',
        kimi: 'Kimi',
        cursor: 'Cursor'
      }
      const detectedTools = Array.from(visibleProviders).map((id) => labelMap[id] || id)

      const payload: DashboardPayload = {
        updatedAt: Date.now(),
        ranges,
        heatmap,
        quotas: {
          groups: accountSnap.groups,
          nonQuotaTools,
          error: accountSnap.error
        },
        detectedTools
      }

      cachedPayload = payload
      cachedAt = Date.now()

      // Keep status bar ultra-minimal ("用量"), enrich only the hover tooltip
      try {
        if (orca.host.has('statusBar.update')) {
          const todayTok = formatCompactTokens(payload.ranges.today.totalTokens)
          await orca.host.call('statusBar.update', {
            id: 'entry',
            text: chinese ? '用量' : 'Usage',
            tooltip: chinese ? `使用概述 · 今日 ${todayTok} Token（点击展开面板）` : `Quiet Usage · ${todayTok} tokens today · Click to open`
          })
        }
      } catch {}

      return payload
    })()

    try {
      return await inflight
    } finally {
      inflight = null
    }
  }

  async function readPrefs(): Promise<UserPrefs> {
    try {
      const saved = (await orca.storage.get(PREFS_KEY)) as Partial<UserPrefs> | undefined
      if (saved && typeof saved === 'object') {
        return {
          tab: saved.tab === 'quota' || saved.tab === 'cost' ? saved.tab : 'usage',
          range: saved.range === 'today' || saved.range === '30d' ? saved.range : '7d',
          selectedAccounts:
            saved.selectedAccounts && typeof saved.selectedAccounts === 'object'
              ? { ...saved.selectedAccounts }
              : {}
        }
      }
    } catch {}
    return { ...DEFAULT_PREFS, selectedAccounts: {} }
  }

  orca.panels.handle('usage.getDashboard', async (input) => {
    return buildDashboard(Boolean(input?.force))
  })

  orca.panels.handle('usage.getPrefs', async () => {
    return readPrefs()
  })

  orca.panels.handle('usage.savePrefs', async (input) => {
    const cur = await readPrefs()
    const next: UserPrefs = {
      tab: input?.tab ?? cur.tab,
      range: input?.range ?? cur.range,
      selectedAccounts: {
        ...cur.selectedAccounts,
        ...(input?.selectedAccounts || {})
      }
    }
    try {
      await orca.storage.set(PREFS_KEY, { ...next })
    } catch {}
    return next
  })

  orca.commands.register('quietUsage.open', async () => {
    await openPluginPanel()
    const data = await buildDashboard(false)
    orca.panels.post('usage.updated', data)
    return chinese ? '已打开使用概述' : 'Opened Quiet Usage'
  })

  orca.commands.register('quietUsage.refresh', async () => {
    const data = await buildDashboard(true)
    orca.panels.post('usage.updated', data)
    return chinese ? `已刷新（今日 ${formatCompactTokens(data.ranges.today.totalTokens)} Token）` : 'Quiet Usage refreshed'
  })

  orca.events.on('agent.status.changed', () => {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void buildDashboard(true)
        .then((data) => orca.panels.post('usage.updated', data))
        .catch(() => {})
    }, 3500)
  })

  // Warm initial status bar tooltip softly in background
  void buildDashboard(false).catch((err) => {
    orca.log(`Initial dashboard warmup failed: ${err instanceof Error ? err.message : String(err)}`)
  })
}

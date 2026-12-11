import type { OrcaWorkerApi } from 'orca/worker'
import type { DashboardPayload, UserPrefs } from './protocol'
import {
  fetchOrcaAccountSnapshot,
  fetchOrcaInstalledAgents,
  normalizeProviderId,
  openPluginPanel
} from './quotas'
import {
  aggregateRange,
  buildCalendarHeatmap,
  LOCAL_PARSER_PROVIDERS,
  PROVIDER_META,
  scanLocalUsage,
  type UsageEvent,
  type WorkspaceHint
} from './scanner'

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
    fallbackEvents: UsageEvent[]
    fallbackProviderIds: Set<string>
  }> {
    const workspaces: WorkspaceHint[] = []
    const wsIdToName = new Map<string, string>()
    const sessionProjects = new Map<string, string>()
    const fallbackEvents: UsageEvent[] = []
    const fallbackProviderIds = new Set<string>()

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
          const proj = s.workspaceId ? wsIdToName.get(s.workspaceId) || '' : ''
          if (s.sessionId && proj) {
            sessionProjects.set(s.sessionId, proj)
          }
          const pid = normalizeProviderId(String(s.agent || ''))
          if (!pid || LOCAL_PARSER_PROVIDERS.has(pid)) continue
          const total = Number(s.totalTokens || 0)
          if (total > 0) {
            fallbackProviderIds.add(pid)
            const ts = Number(s.updatedAt || s.createdAt || Date.now())
            fallbackEvents.push({
              providerId: pid,
              sessionId: String(s.sessionId || `${pid}-${ts}`),
              timestampMs: ts > 1e12 ? ts : ts * 1000,
              model: pid,
              project: proj,
              input: total,
              cacheRead: 0,
              cacheWrite: 0,
              output: 0,
              reasoning: 0
            })
          }
        }
      }
    } catch (err) {
      orca.log(`agent.listSessions skipped: ${err instanceof Error ? err.message : String(err)}`)
    }

    return { workspaces, sessionProjects, fallbackEvents, fallbackProviderIds }
  }

  async function buildDashboard(force = false): Promise<DashboardPayload> {
    const now = Date.now()
    if (!force && cachedPayload && now - cachedAt < 25_000) {
      return cachedPayload
    }
    if (inflight) return inflight

    inflight = (async () => {
      const [{ workspaces, sessionProjects, fallbackEvents, fallbackProviderIds }, accountSnap, installedAgents] =
        await Promise.all([
          readHostMappings(),
          fetchOrcaAccountSnapshot(),
          fetchOrcaInstalledAgents()
        ])
      const scanned = scanLocalUsage(workspaces, sessionProjects)
      const allEvents = fallbackEvents.length > 0 ? [...scanned.events, ...fallbackEvents] : scanned.events

      // Auto-detect rule: show tools bound in Orca, having real local/Orca usage records,
      // or locally configured (Pi / DSH / OpenCode). Installed-but-unused CLIs only get label hints
      // until they are bound in Orca or have actual usage, preventing permanent 0-token clutter.
      const providerLabels = new Map<string, string>(accountSnap.providerLabels)
      for (const ag of installedAgents) {
        if (!providerLabels.has(ag.id) && ag.name) {
          providerLabels.set(ag.id, ag.name)
        }
      }
      const visibleProviders = new Set<string>([
        ...accountSnap.boundProviderIds,
        ...scanned.localProviderIds,
        ...fallbackProviderIds
      ])
      if (scanned.piConfigured) visibleProviders.add('pi')
      if (scanned.dshConfigured) visibleProviders.add('dsh')
      if (scanned.opencodeConfigured) visibleProviders.add('opencode')

      const nowDate = new Date()
      const ranges = {
        today: aggregateRange(allEvents, 'today', visibleProviders, nowDate, providerLabels),
        '7d': aggregateRange(allEvents, '7d', visibleProviders, nowDate, providerLabels),
        '30d': aggregateRange(allEvents, '30d', visibleProviders, nowDate, providerLabels)
      }
      const heatmap = buildCalendarHeatmap(allEvents, visibleProviders, nowDate)

      const resolveLabel = (id: string) =>
        PROVIDER_META[id]?.name || providerLabels.get(id) || (id ? id.charAt(0).toUpperCase() + id.slice(1) : id)

      // Tools present in usage/config that don't have fixed Orca subscription quota bars
      const quotaProviderIds = new Set(accountSnap.groups.map((g) => g.providerId))
      const nonQuotaTools: string[] = []
      for (const pid of visibleProviders) {
        if (!quotaProviderIds.has(pid)) {
          nonQuotaTools.push(resolveLabel(pid))
        }
      }

      const detectedTools = Array.from(visibleProviders).map(resolveLabel)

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

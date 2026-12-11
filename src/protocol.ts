export type RangeKey = 'today' | '7d' | '30d'
export type TabKey = 'usage' | 'quota' | 'cost'

export interface ProjectUsageRow {
  project: string
  totalTokens: number
  sessions: number
}

export interface ProviderRangeSummary {
  id: string
  name: string
  mono: string
  primaryModel: string
  totalTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheSharePct: number
  sessions: number
  costUsd: number
  projects: ProjectUsageRow[]
}

export interface ModelCostRow {
  model: string
  providerId: string
  providerName: string
  totalTokens: number
  cacheSharePct: number
  costUsd: number
  sharePct: number
  estimated: boolean
}

export interface RangeStats {
  totalTokens: number
  activeDays: number
  cacheSharePct: number
  inputTokens: number
  outputTokens: number
  cacheTokens: number
  reasoningTokens: number
  sessionCount: number
  costUsd: number
  hasEstimatedPricing: boolean
  providers: ProviderRangeSummary[]
  models: ModelCostRow[]
}

export interface HeatmapCell {
  dateKey: string
  totalTokens: number
  level: 0 | 1 | 2 | 3 | 4
  future: boolean
}

export interface QuotaBucketItem {
  bucketKind: 'session' | 'weekly' | 'monthly'
  group: string
  usedPercent: number
  remainingPercent: number
  resetsAt: number | null
  windowMinutes: number | null
}

export interface QuotaBalanceEntry {
  currencyCode: string
  total: number
  granted: number
  toppedUp: number
}

export interface QuotaAccountItem {
  id: string
  label: string
  shortLabel: string
  active: boolean
  planBadge: string | null
  resetCredits: number
  primaryRemainingPct: number | null
  primaryBuckets: QuotaBucketItem[]
  secondaryBuckets: QuotaBucketItem[]
  balances?: QuotaBalanceEntry[]
  stale?: boolean
  updatedAt?: number | null
  statusError?: string | null
}

export interface QuotaProviderGroup {
  providerId: string
  providerName: string
  accounts: QuotaAccountItem[]
}

export interface DashboardPayload {
  updatedAt: number
  ranges: Record<RangeKey, RangeStats>
  heatmap: {
    bestDateKey: string | null
    cells: HeatmapCell[]
  }
  quotas: {
    groups: QuotaProviderGroup[]
    nonQuotaTools: string[]
    error: string | null
  }
  detectedTools: string[]
}

export interface UserPrefs {
  tab: TabKey
  range: RangeKey
  selectedAccounts: Record<string, string>
}

declare module 'orca' {
  interface PluginRequests {
    'usage.getDashboard': {
      input: { force?: boolean }
      output: DashboardPayload
    }
    'usage.getPrefs': {
      input: Record<string, never>
      output: UserPrefs
    }
    'usage.savePrefs': {
      input: Partial<UserPrefs>
      output: UserPrefs
    }
  }
  interface PluginPanelEvents {
    'usage.updated': DashboardPayload
  }
}

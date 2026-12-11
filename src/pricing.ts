// Public API list-price reference table (USD per 1M tokens)
// Used strictly as a subscription ROI reference; never reflects subscription billing.

export interface ModelRate {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  estimated?: boolean
}

const EXACT_OR_PREFIX_RATES: Array<[RegExp, ModelRate]> = [
  // OpenAI / Codex models
  [/gpt-6\.2-astra|gpt-6\.2-sol|gpt-6-sol/i, { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15.0, estimated: true }],
  [/gpt-6-astra/i, { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15.0, estimated: true }],
  [/gpt-5\.4/i, { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15.0 }],
  [/gpt-5\.3|gpt-5\.2|gpt-5\.1/i, { input: 1.75, cacheRead: 0.175, cacheWrite: 1.75, output: 14.0 }],
  [/gpt-5-mini|codex-mini/i, { input: 0.25, cacheRead: 0.025, cacheWrite: 0.25, output: 2.0 }],
  [/gpt-5/i, { input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0 }],
  [/o4-mini|o3-mini/i, { input: 1.1, cacheRead: 0.275, cacheWrite: 1.1, output: 4.4 }],
  [/\bo3\b/i, { input: 2.0, cacheRead: 0.5, cacheWrite: 2.0, output: 8.0 }],

  // Google Gemini / Antigravity models
  [/gemini-4-neon/i, { input: 2.0, cacheRead: 0.2, cacheWrite: 2.0, output: 12.0, estimated: true }],
  [/gemini-4-carbon/i, { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15.0, estimated: true }],
  [/gemini-4-argon/i, { input: 1.5, cacheRead: 0.15, cacheWrite: 1.5, output: 10.0, estimated: true }],
  [/gemini-4-hydrogen/i, { input: 1.5, cacheRead: 0.15, cacheWrite: 1.5, output: 7.5 }],
  [/gemini-3\.8-flash|gemini-3\.7-flash|gemini-3\.6-flash|gemini-3-flash/i, { input: 0.5, cacheRead: 0.05, cacheWrite: 0.5, output: 3.0 }],
  [/gemini-3(\.\d)?-pro/i, { input: 2.0, cacheRead: 0.2, cacheWrite: 2.0, output: 12.0 }],
  [/gemini-2\.5-pro/i, { input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0 }],
  [/gemini-2\.5-flash/i, { input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5 }],

  // Anthropic Claude models
  [/claude-opus-5|claude-opus-4\.6|claude-opus-4\.5/i, { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0 }],
  [/claude-opus/i, { input: 15.0, cacheRead: 1.5, cacheWrite: 18.75, output: 75.0 }],
  [/claude-sonnet/i, { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 }],
  [/claude-haiku-5[.-]5/i, { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 }],
  [/claude-haiku/i, { input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0 }],

  // Meta Muse / DeepSeek / Kimi / GLM / MiniMax
  [/muse-spark/i, { input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 4.25, estimated: true }],
  [/deepseek-v4\.1-flash|deepseek-v4-flash|deepseek-flash/i, { input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 1.2, estimated: true }],
  [/deepseek-v4|deepseek-v3|deepseek-chat/i, { input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 1.12 }],
  [/deepseek-r1|deepseek-reasoner/i, { input: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19 }],
  [/kimi|moonshot/i, { input: 0.6, cacheRead: 0.15, cacheWrite: 0.6, output: 2.5 }],
  [/glm-5\.[34]/i, { input: 1.4, cacheRead: 0.14, cacheWrite: 1.4, output: 4.4 }],
  [/glm-5|glm-4/i, { input: 0.5, cacheRead: 0.1, cacheWrite: 0.5, output: 2.0 }],
  [/minimax/i, { input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 1.2 }],
  [/qwen/i, { input: 0.4, cacheRead: 0.04, cacheWrite: 0.4, output: 1.6 }]
]

const FALLBACK_RATE: ModelRate = {
  input: 1.0,
  cacheRead: 0.1,
  cacheWrite: 1.0,
  output: 4.0,
  estimated: true
}

export function normalizeModelLabel(raw: string): string {
  const s = (raw || '').trim()
  if (!s) return 'unknown'
  return s
    .replace(/-(xhigh|high|medium|low|max)$/i, '')
    .replace(/-tiered$/i, '')
}

export function lookupRate(model: string): ModelRate {
  const m = model || ''
  for (const [pattern, rate] of EXACT_OR_PREFIX_RATES) {
    if (pattern.test(m)) return rate
  }
  return FALLBACK_RATE
}

export function computeCostUsd(
  model: string,
  tokens: { input: number; cacheRead: number; cacheWrite: number; output: number }
): { usd: number; estimated: boolean } {
  const rate = lookupRate(model)
  const usd =
    (Math.max(0, tokens.input) * rate.input +
      Math.max(0, tokens.cacheRead) * rate.cacheRead +
      Math.max(0, tokens.cacheWrite) * rate.cacheWrite +
      Math.max(0, tokens.output) * rate.output) /
    1_000_000
  return { usd, estimated: Boolean(rate.estimated) }
}

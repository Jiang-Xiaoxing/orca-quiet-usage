# Quiet Usage

Quiet Usage puts tokens, remaining quota and estimated API cost in a calm, Orca-native sidebar that auto-detects connected Orca tools and local session logs (Codex, Antigravity, DSH, OpenCode, Pi, Claude Code, and future Orca providers), with tone-banded merged bars for comparing quotas across accounts at a glance.

- **Usage** shows today, the last 7 days or the last 30 days. Hover over any of the 70 daily heatmap cells for a compact floating token count, or expand any detected tool to inspect usage by project.
- **Quotas** shows accounts, rate-limit windows, and prepaid balances available from Orca in one view. Multi-account providers combine accounts into a single tone-banded merged progress bar whose filled width equals total remaining capacity, with three-way hover highlighting across account chips, bar segments, and per-account reset countdowns. Solid blue tones show remaining capacity, hatching shows usage, and red marks 15% or less remaining. If a provider hits a transient refresh error, the last valid cached quota remains visible with a cached timestamp.
- **Cost** estimates the API equivalent in USD using a bundled model rate table. Some models use approximate rates. Subscription invoices are billed separately.
- **Language and theme** follow the Orca sidebar. Chinese locales get Chinese labels, and other locales get English. Both light and dark themes are supported.

![Quiet Usage in the light theme with sample usage, quotas and costs](assets/screenshot-light.png)

![Quiet Usage in the dark theme with the same sample accounts](assets/screenshot-dark.png)

## Quick install

Requires Orca 1.4.259 or newer. Run this in a terminal on the machine running Orca.

```sh
orca plugin install Jiang-Xiaoxing/orca-quiet-usage
```

This asks Orca to install the plugin from its GitHub repository. Review the trusted-worker access shown by Orca and follow its approval prompt. Manage the installed plugin in **Settings → Plugins**. Click **Usage** in the status bar, or press **Ctrl+Shift+U** on Windows and Linux or **Cmd+Shift+U** on macOS.

## Data access & privacy

The worker reads local session logs to extract token counts, model names, timestamps, and project identifiers. It asks Orca for installed agents, connected account labels, quota windows, prepaid balances, workspace mappings and session metadata. Processing happens locally. Quiet Usage has no analytics, network upload, or external price lookup.

| Source | Read-only locations |
| --- | --- |
| Codex | `~/.codex/sessions/` and the `codex-runtime-home/sessions/` and `codex-accounts/*/sessions/` directories under Orca data |
| Antigravity | `~/.gemini/{antigravity,antigravity-cli}/brain/` and the `antigravity-chat/*/brain/`, `antigravity-accounts/*/brain/`, and `agy-sessions/*/brain/` directories under Orca data. The scanner reads conversation-local `.system_generated/logs/transcript.jsonl` files. |
| DSH (DeepSeek Harness) | `~/.dsh/sessions/` (`.jsonl.zstd` and `.jsonl` files updated within the last 75 days). Detection also checks whether `~/.dsh/profiles/` exists without reading profile credential files. |
| OpenCode | `~/.local/share/opencode/opencode.db` (plus `$XDG_DATA_HOME/opencode/opencode.db`, and `%APPDATA%\opencode\opencode.db` / `%LOCALAPPDATA%\opencode\opencode.db` on Windows), opened read-only. |
| Pi | `~/.pi/agent/sessions/`. Detection also checks whether `models.json` or `auth.json` exists under `~/.pi/agent/` without reading either file. |
| Claude Code | `~/.claude/projects/` |

Orca data is under `%APPDATA%\orca` on Windows, `~/Library/Application Support/orca` on macOS and `$XDG_CONFIG_HOME/orca` (default `~/.config/orca`) on Linux. The local Orca CLI supplies installed agent names, account limits, prepaid balances, and panel opening. Tools without a dedicated local log parser automatically fall back to Orca session metadata when available.

The manifest requests `workspace:read`, `agent:read` and `history:read` for local usage features. The plugin uses `storage:own` to remember your tab, time range and selected account identifiers. Account labels and project names can appear in your own panel. The images above use fictional data.

## License

[MIT](LICENSE)

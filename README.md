# Quiet Usage

Quiet Usage puts tokens, remaining quota and estimated API cost in a calm, Orca-native sidebar that detects connected Orca accounts and local Pi usage, with segmented bars for comparing quotas across accounts at a glance.

- **Usage** shows today, the last 7 days or the last 30 days. Hover over any of the 70 daily heatmap cells for a compact floating token count, or expand a tool to see usage by project.
- **Quotas** shows accounts and limits available from Orca in one view. Multi-account providers group all accounts into column-aligned segmented bars with soft account headers and per-account reset countdowns; hover any block for exact reset time. Solid blue shows remaining capacity, hatching shows usage, and red marks 15% or less remaining.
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

The worker reads local session logs to extract token counts, model names, timestamps, and project identifiers. It asks Orca for connected account labels, quota windows, workspace mappings and session metadata. Processing happens locally. Quiet Usage has no analytics, network upload, or external price lookup.

| Source | Read-only locations |
| --- | --- |
| Codex | `~/.codex/sessions/` and the `codex-runtime-home/sessions/` and `codex-accounts/*/sessions/` directories under Orca data |
| Antigravity | `~/.gemini/{antigravity,antigravity-cli}/brain/` and the `antigravity-chat/*/brain/` and `antigravity-accounts/*/brain/` directories under Orca data. The scanner reads conversation-local `.system_generated/logs/transcript.jsonl` files. |
| Pi | `~/.pi/agent/sessions/`. Detection also checks whether `models.json` or `auth.json` exists under `~/.pi/agent/` without reading either file. |
| Claude Code | `~/.claude/projects/` |

Orca data is under `%APPDATA%\orca` on Windows, `~/Library/Application Support/orca` on macOS and `$XDG_CONFIG_HOME/orca` (default `~/.config/orca`) on Linux. The local Orca CLI supplies account limits and opens the panel. Providers without readable local token records may still have quota data.

The manifest requests `workspace:read`, `agent:read` and `history:read` for local usage features. The plugin uses `storage:own` to remember your tab, time range and selected account identifiers. Account labels and project names can appear in your own panel. The images above use fictional data.

## License

[MIT](LICENSE)

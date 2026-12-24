# DSH GPT Adapter

[![DSH plugin](https://img.shields.io/badge/DeepSeek%20Harness-plugin-2563eb)](https://github.com/deepseek-ai/deepseek-harness)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

English | [简体中文](README.zh-CN.md)

A third-party plugin for DeepSeek Harness (DSH) that adapts GPT models and reuses your existing Codex environment. Read Codex instructions, skills, enabled plugin resources, and MCP server configurations without moving or rewriting the original files.

## Features

- Discover upstream models automatically and manage them on the native Models page.
- Use the reasoning levels declared for each model or configured in DSH.
- Set per-model context windows with Default, 516K, 1M, or Custom.
- Select Standard or Fast in the chat toolbar, or Ultrafast when advertised or enabled in the provider settings.
- Reuse Codex instruction files, local and plugin skills, and MCP servers.
- Apply trusted project configuration to the corresponding Agent session.

Reasoning levels, speed tiers, and context limits depend on the configured model gateway. Local presets do not increase upstream capabilities.

Plugin UI text, context presets, configuration descriptions, and plugin-owned validation errors follow DSH's native language setting, with Simplified Chinese and English dictionaries. Other native languages fall back to English. Switching languages preserves editor drafts. Model/skill names, custom labels, protocol identifiers, and upstream error text remain verbatim.

## Installation

**Plugin `0.3.0` supports only the DSH builds below.** [Release notes](releases/v0.3.0.md)

- DSH 0.3: `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5`
- DSH 0.4: `0.4.0-alpha.1`
- Node.js: `^24.22.3 || >=26.13.1`

Run `dsh --version` first. Plugin and DSH versions are independent. Unlisted builds, including future stable releases, require separate verification. **Still on DSH 0.2.x?** Keep your compatible plugin without bypassing version checks. Upgrade DSH to a listed build before installing this version. After restarting, check your provider, model, reasoning effort and context window.

The build uses RC.3 as its development baseline. Use Standard mode for Codex MCP tools on RC.3. The built-in Chat preset limits tools to web search and fetch. Provider settings follow the native directory, including custom adapter IDs and standalone provider rows. An ownership change requires reopening stale settings before saving.

Once the package is available on npm, install it with:

```sh
dsh plugin --profile web add dsh-gpt-adapter@0.3.0
```

Restart DSH after installing or upgrading. Replace `web` with your profile name when using a different profile.

Local installation: if you already have the archive, run only the last command with its actual path. To build from source, use pnpm 10.26.0 at the root of this version’s checkout:

```sh
pnpm install --frozen-lockfile
mkdir -p artifacts
pnpm pack --pack-destination artifacts
dsh plugin --profile web add ./artifacts/dsh-gpt-adapter-0.3.0.tgz
```

## Using GPT models

1. Open **Settings → Models** and configure the provider's base URL, API key, and model list. OpenAI Responses and Chat Completions protocols are supported.
2. Check **GPT auto-adaptation** on the provider card. Eligible GPT providers are detected automatically; the switch lets you enable or disable adaptation.
3. Select the model and reasoning level in the conversation. Use the speed menu in the chat toolbar to choose Standard or Fast.

Fast requests the upstream priority tier. Upstream model metadata controls automatic Ultrafast availability. **Allow manual Ultrafast** is a separate Responses provider setting, independent of model and subscription plan. It is off by default; turning it on only exposes manual selection in the chat toolbar and does not change the current speed or grant access. Select **Ultrafast** to send `service_tier: "ultrafast"`; if an automatic option has the same name, only one entry is shown. Enabling the switch does not change saved automatic selections or their configured request values. The plugin passes the manual protocol parameter through, and whether it is accepted depends on the upstream and your account. Speed selections are saved per session.

**Upgrading from v0.2.11:** Older sessions saved automatic and manual Ultrafast under the same identifier. To avoid sending the manual tier unintentionally, the plugin does not restore that identifier as a manual selection. If you previously selected Ultrafast manually, choose **Ultrafast** again after upgrading.

Turning on **GPT auto-adaptation** or clicking **Sync now** asks for confirmation that refreshing models and reasoning levels may overwrite conflicting custom reasoning settings. After confirmation, the plugin saves the choice to follow automatic reasoning sources (`reasoningMode: "auto"`), not the resolved effort list. Later background refreshes continue to follow upstream metadata, the capability catalog, or the GPT preset without overwriting manual mappings or unrelated settings. Disabling adaptation restores native reasoning settings. Models no longer listed upstream are retained until you choose to remove them. You can also configure the sync interval, an optional capability catalog URL, and model capability overrides on that card. Explicit capability overrides take precedence over upstream metadata, external catalogs, and presets, except that an upstream Ultrafast denial is retained for automatic capability resolution. The separate manual-selection switch does not assert upstream support.

The conversation picker consistently offers `low`, `medium`, `high`, `xhigh`, `max`, and `ultra` on adapted GPT routes, alongside any extra declared choices. A menu entry does not imply upstream support. Ordinary choices are sent unchanged unless explicitly mapped. The gateway decides what it accepts; its error is returned without substituting another level or retrying at a lower one.

The session keeps **Ultra** as `ultra`. Where an explicit `multi_agent_reasoning_effort` or manual mapping exists, the adapter sends that API value (for example `xhigh` on GPT‑6.2 Astra/Sol). Otherwise it forwards `ultra` unchanged, without guessing `max`, `medium`, or any other value. ID-only routes can use exact mappings in the [bundled Codex catalog revision](https://github.com/openai/codex/blob/ab95e048b26593ebcb497e748d6b799961cb39a1/codex-rs/models-manager/models.json). The SDK serializes incremental effort on compatible Responses models. Proactive delegation guidance requires a declared Ultra-capable mode, a current Ultra selection, and an available DSH delegation tool. It neither spawns agents nor changes permissions or speed.

Background sync supplements levels without replacing explicit native mappings. Only a confirmed switch to automatic reasoning changes which source owns them; refreshing the list does not rewrite native settings. Without an explicit selection the existing configured or model default applies. An upstream withdrawal stays in effect if later responses omit the default. Older cached `null` values that could be either omissions or withdrawals are treated as no upstream default until the gateway declares a new one. A model known not to reason still shows the full picker without inventing a default request effort. A conversation remembers its selection across page reloads and adapted model switches.

### Context windows

Open **Settings → Models → Custom settings → Model catalog** and use the model's **Context window** field:

| Choice  | Behavior                                                                                                        |
| ------- | --------------------------------------------------------------------------------------------------------------- |
| Default | Restore automatic resolution from provider defaults, model metadata, capability catalogs, and built-in presets. |
| 516K    | Set `516000` tokens.                                                                                            |
| 1M      | Set `1000000` tokens.                                                                                           |
| Custom  | Enter a token count or a decimal K/M value, such as `750K` or `1.2M`.                                           |

Only Custom shows an input. Apply changes with the native Save button. Existing explicit capacities remain effective until you change them. Settings for the same model ID on different providers are independent.

Context capacity must exceed the output-token budget plus DSH's compaction reserve. Maximum output and automatic compaction remain controlled by DSH. Changing the local window does not change the upstream limit; changes apply to the next prepared request.

## Reusing your Codex environment

Codex compatibility is enabled by default. The plugin uses `codexHome` when configured, otherwise `CODEX_HOME`, then `~/.codex`.

| Resource             | Supported behavior                                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.toml`        | Read user configuration and trusted project `.codex/config.toml` layers.                                                                                         |
| Global instructions  | Use the first nonempty `AGENTS.override.md`, otherwise `AGENTS.md`.                                                                                              |
| Project instructions | Read from repository root to the current DSH working directory, including configured fallback filenames.                                                         |
| Shared instructions  | Retain DSH/shared instructions and applicable local instruction overlays.                                                                                        |
| Skills               | Load Codex `skills/`, `skills/.system/`, enabled plugin skills, and native shared/project skills. Honor configured skill enablement and original resource paths. |
| Enabled plugins      | Read supported local plugin manifests and their skill/MCP resources. Disabled plugins remain disabled.                                                           |
| MCP servers          | Import enabled `mcp_servers` and enabled plugin MCP declarations.                                                                                                |

Instruction changes apply at the next model step. The plugin reads instruction files; it does not import Codex's built-in system prompt. Existing conversation history remains when the plugin is removed.

Plugin resources must already exist in a configured local marketplace or the Codex plugin cache. The adapter does not download them. Plugin skills and servers receive a plugin prefix where needed to avoid name conflicts.

### MCP servers

Supported transports are stdio and Streamable HTTP. Existing server configuration can supply commands, arguments, working directories, environment variables, headers, bearer-token environment variables, timeouts, and enabled/disabled tool lists.

A server declared with both `url` and `command` and no explicit `type` uses HTTP. For a valid server with fields from the other transport, the adapter logs the server name and the ignored field names.

MCP connections start before an Agent's first model step. Each Agent owns its connections, and trusted project overrides apply within that Agent's scope. Stdio servers use the Agent's working directory unless an explicit `cwd` is configured. Idle Agents release their connections after one minute and reconnect before the next step. With watching enabled, active Agents update their connections automatically; idle Agents apply configuration changes when they resume.

Set `mcpIdleTimeoutMs` to change the idle retention period, or `0` to keep connections until the Agent is disposed. Reconnecting can reset server state held only in memory; use `0` for servers that need to preserve that state between turns.

Authentication variables must be available in the DSH host environment. Servers that depend on Codex App authentication, browser extensions, or other local services still require those services to be available. The adapter does not reproduce Codex OAuth/keychain sessions, App IPC services, hooks, proprietary commands, or permission policies. DSH retains its own approvals and sandbox behavior.

### Optional configuration

The existing `gpt-adapter` plugin settings expose these options:

```yaml
codexCompatibility:
  enabled: true
  # codexHome: /path/to/existing/codex-home
  importInstructions: true
  importSkills: true
  importMcpServers: true
  importPluginResources: true
  watch: true
  mcpIdleTimeoutMs: 60000
  pollIntervalMs: 2000
  mcpAllowlist: []
```

An empty `mcpAllowlist` imports all enabled declared servers. A nonempty list filters by the original server name. Set individual import options to `false` to disable those resource types; set `enabled: false` to disable Codex compatibility.

## Data and removal

Model snapshots and saved speed choices are stored under `$DSH_HOME/storages/gpt-adapter`. Codex source files and imported MCP credentials are not copied there.

When switching between v0.2.14 and v0.2.17, stop the running version first. Both versions read the same saved speed preferences, but v0.2.14 does not take the newer writer lock. v0.2.17 imports per-session preferences from intermediate releases on first use.

Disabling GPT adaptation restores native reasoning-level controls. Context window presets remain available and save through DSH's native settings. Disabling or removing the plugin withdraws its runtime registrations without changing Codex source files or deleting DSH conversation history.

## License

[MIT](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md). This project is independently maintained and is not affiliated with DeepSeek or OpenAI.

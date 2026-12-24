# Maintaining DSH compatibility

The targets in [compat.mjs](./compat.mjs) define the candidate's DSH engine range, source packages, React environments, and host test matrix. DSH 0.3.0-rc.3 is the development baseline. RC.4 and RC.5 share the RC.3 LLM and Agent Loop builds; 0.4.0-alpha.1 has separate builds. Keep the baseline explicit regardless of target order. All four use Node.js 24.22.3 in CI. Recheck stable 0.3.0 separately, including the tool capture order and Agent Loop digest.

Add a prospective target before creating an unpublished candidate so the official installer can exercise its normal compatibility check. Record its Node.js, Cordis, Schemastery, React, and React type versions, then run:

```sh
pnpm compat:sync
pnpm install --no-frozen-lockfile
pnpm test
```

Keep the generated manifest, workspace policy and lockfile together. Check a clean `pnpm install --frozen-lockfile` with CI's pnpm 10.26.0. The sync script removes temporary DSH release-age exceptions. Finish shipped-file changes before packing. CI verifies one `.tgz` by SHA-256 across all jobs. Formal releases publish that checked archive.

Each host installs the archive in an isolated writable profile with empty Codex configuration. Browser checks cover Default, 516K, 1M, Custom, model and effort selection, and 516K persistence after restart. The host fixture exercises Responses and Chat Completions over loopback HTTP. All hosts exercise separate provider rows and both adapter names. The suite checks that removed overrides persist with a diagnostic. It independently checks explicit and default tool handling after a tool result.

Use `node scripts/test-host-compat.mjs <dsh-version> <archive>` for the custom-entry scenario. Repeat with `llm-pi-ai` as the last argument. Install Chromium with `pnpm exec playwright-core install chromium`, or set `DSH_COMPAT_CHROMIUM` to an installed executable. Use `node scripts/test-compat.mjs --archive <archive>` for all targets or append a single DSH version. Each uses its own React and session services. Repack and repeat the matrix after any shipped file changes.

Context presets depend on the identity and fingerprint of the native Models component's loaded module. Missing or mismatched identity leaves the native editor available. A mounted form keeps its selected component, and DSH owns the form's lifetime during native module replacement. Native requests and pre-step MCP hooks require verified native builds. Review the `reviewedAgentLoops` entries in `src/codex-mcp-preparation.ts` against the order of tool capture for every host using that hook. Provider addresses come from the native directory, while ownership tokens reject writes captured before an address transition.

Set each target's `piAi` to the minimum SDK version required by its native adapter. Archive tests verify this exact version and shared module resolution. The installed-host fixture separately verifies that the plugin and adapter share the actual host SDK.

Run `node scripts/test-host-compat.mjs 0.3.0-rc.5 <archive> compat-pi 0.4.0-alpha.1` to replace only the isolated host between stops. Reuse the original profile and check provider, model capabilities, shared SDK and saved context after the upgrade.

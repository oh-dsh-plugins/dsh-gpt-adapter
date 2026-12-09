# Maintaining DSH compatibility

The targets in [compat.mjs](./compat.mjs) define the candidate's DSH engine range, source packages, React environments, and host test matrix. Alpha.4 is the development baseline. Alpha.3 and Alpha.2 remain supported. All three use Node.js 24.22.3 in CI.

Add a prospective target before creating an unpublished candidate so the official installer can exercise its normal compatibility check. Record its Node.js, Cordis, Schemastery, React, and React type versions, then run:

```sh
pnpm compat:sync
pnpm install --no-frozen-lockfile
pnpm test
```

Keep the generated manifest, workspace policy, and lockfile together. Complete all shipped-file changes before packing. CI packs one `.tgz`, records its SHA-256 checksum, and verifies that same archive in every job. Each exact supported host installs it in an isolated writable profile and opens the real Models settings page. Each host saves and reopens Default, 516K, 1M, and Custom, exercises model and effort selection, and checks the persisted 516K after a restart. Alpha.3 and Alpha.4 also test standalone provider rows with both the conventional and a renamed adapter entry. The host fixture records the SDK paths resolved by the plugin and native adapter and checks Responses and Chat Completions over loopback HTTP, including continuation after a tool result. On Alpha.4 it also checks that a removed catalog override keeps its saved value and receives a native diagnostic. Fresh fixture homes provide empty Codex configuration. The release job publishes the checked archive from the same run.

Use `node scripts/test-host-compat.mjs <dsh-version> <archive>` for the custom-entry host/browser scenario. On Alpha.3 and Alpha.4, also run it with the final argument `llm-pi-ai` for the conventional adapter entry. Install Chromium with `pnpm exec playwright-core install chromium`, or point `DSH_COMPAT_CHROMIUM` at an installed Chromium executable. Use `node scripts/test-compat.mjs --archive <archive> <dsh-version>` for type checking and runtime tests against the packed implementation. Each version uses its native React and session services. A later change to an included file requires repacking and repeating the archive checks across the matrix.

Context presets depend on the identity and fingerprint of the native Models component's loaded module. Missing or mismatched identity leaves the native editor available. A mounted form keeps its selected component, and DSH owns the form's lifetime during native module replacement. Native requests and the Alpha.3 and Alpha.4 pre-step MCP hooks require verified native builds. Provider addresses come from the native directory, while ownership tokens reject writes captured before an address transition.

The plugin uses the host-resolved pi-ai SDK. Its peer range follows the minimum of the supported adapters' SDK requirements. Local development tests keep their separate pi-ai pin, while the installed-host fixture asserts that the plugin and native adapter resolve the same SDK.

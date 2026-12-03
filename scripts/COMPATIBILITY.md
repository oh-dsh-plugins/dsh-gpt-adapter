# Maintaining DSH compatibility

The targets in [compat.mjs](./compat.mjs) define the candidate's DSH engine range, source packages, React environments, and host test matrix. Alpha.3 is the development baseline; Alpha.2 is the only additional supported target. Both use Node.js 24.22.3 in CI. Earlier release candidates and Alpha.1 are retired.

Add a prospective target before creating an unpublished candidate so the official installer can exercise its normal compatibility check. Record its Node.js, Cordis, Schemastery, React, and React type versions, then run:

```sh
pnpm compat:sync
pnpm install --no-frozen-lockfile
pnpm test
```

Keep the generated manifest, workspace policy, and lockfile together. Complete all shipped-file changes before packing. CI packs one `.tgz`, records its SHA-256 checksum, and verifies that same archive in every job. Each exact supported host installs the archive in an isolated writable profile, verifies plugin RPC and custom configuration addresses, and opens the real Models settings page. Both hosts save and reopen Default, 516K, 1M, and Custom, exercise model/effort selection, and check the persisted 516K value after a host restart. Alpha.3 also uses a standalone provider row; CI tests it with both the conventional and a renamed adapter entry. Fresh fixture homes provide empty Codex configuration and leave the active DSH profile untouched. The release job publishes the checked archive from the same run. Record support in release notes only after the matrix passes.

Use `node scripts/test-host-compat.mjs <dsh-version> <archive>` for the custom-entry host/browser scenario. On Alpha.3, also run it with the final argument `llm-pi-ai` for the conventional adapter entry. Install Chromium with `pnpm exec playwright-core install chromium`, or point `DSH_COMPAT_CHROMIUM` at an installed Chromium executable. Use `node scripts/test-compat.mjs --archive <archive> <dsh-version>` for type checking and runtime tests against the packed implementation. Each fixture selects the target's real React 18 or React 19 dependencies. Any later change to an included file requires repacking and repeating the archive checks on both targets.

Context presets depend on the identity and fingerprint of the native Models component's loaded module. Missing or mismatched identity leaves the native editor available. A mounted form keeps its selected component, and DSH owns the form's lifetime during native module replacement. Native request and Alpha.3 agent-loop boundaries reject unverified builds. Provider addresses come from the native directory, while ownership tokens reject writes captured before an address transition. No user-data migration or active-host downgrade is part of compatibility verification.

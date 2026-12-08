# Release Verification (`v0.3.0`)

Procedure for verifying a clean checkout, seven-host smoke coverage, tarball budget, checksums, and downstream `HostProvider` compatibility before tagging a release.

## 1. Clean-Checkout Verification

Remove any local `dist/` directory and run the full check with artifact enforcement and an isolated `REFLEX_HOME`:

```sh
rm -rf dist
REFLEX_HOME="$(mktemp -d)" REFLEX_REQUIRE_ARTIFACT=1 pnpm check
```

`pnpm check` runs `pnpm typecheck`, `pnpm build`, and `pnpm test` in order so compiled CLI and extension artifacts (`dist/reflex.js`, `dist/reflex-pi.js`, `dist/reflex-cc.js`, `dist/reflex-hook.js`, `dist/reflex-openclaw.js`, `dist/reflex-cli.js`, `dist/reflex-report.js`) exist before tests run, and `REFLEX_REQUIRE_ARTIFACT=1` turns any missing bundle check into a failure.

## 2. Seven-Host & Cold-Start Smoke Checks

Offline host adapter suites and pure-Node smoke scripts (isolated in temporary directories, leaving `~/.reflex` untouched):

```sh
bun test test/pi/adapter.test.ts test/codex/hook.test.ts test/claude-code/hook.test.ts test/omp/adapter.test.ts test/antigravity/hook.test.ts test/hermes/hook.test.ts test/openclaw/plugin.test.ts test/cli/cli.test.ts
node scripts/smoke-cold-start.mjs
node docs/demos/run-all.mjs
```

Optional live-model acceptance scripts (require host credentials and incur API calls):

```sh
node scripts/smoke-codex.mjs --only S1,S2,S5,S6
pnpm acceptance:cc --only lifecycle,tool-block,flow-gate
OMP_BIN=/path/to/omp node scripts/smoke-omp.mjs --only S1,S2,S7
```

## 3. Tarball Budget & Deterministic Checksums

Verify the published package stays under the `600,000` byte budget and excludes `lab/`, `e2e/`, `test/`, and internal docs:

```sh
npm pack --dry-run --json
```

`bun scripts/build.ts` emits deterministic `dist/` bundles. Record and verify SHA-256 checksums for the release tarball (`SHA256SUMS`, containing `reflex-0.3.0.tgz` as a relative basename) and every `dist/*` artifact (`DIST_SHA256SUMS`, verified from the repository root) before publishing:

```sh
sha256sum -c SHA256SUMS
sha256sum -c DIST_SHA256SUMS
```

## 4. `HostProvider` Compatibility

`v0.3.0` preserves `HostProvider` and `createReflexExtension` ABI compatibility (`src/types.ts`, `src/omp/index.ts`, `conformance/providers.jsonl`) for downstream providers. A provider whose packs or flows still use legacy lookaround/backreference regexes must migrate them to Grammar v1.1 before upgrading: the bounded NFA compiler introduced in `v0.2.0` rejects them.

See [`README.md`](../README.md), [`SPEC.md`](SPEC.md), and [`CHANGELOG.md`](../CHANGELOG.md).

# Contributing

## Setup

Use the Node version in [`.node-version`](.node-version), then install
dependencies and the tracked Git hooks. Pre-push runs the same `verify` gate as
CI.

```bash
pnpm exec vp install
pnpm exec vp config
```

## Run Locally

Watch and rebuild:

```bash
pnpm exec vp run dev
```

Build once and run the shipped entrypoint:

```bash
pnpm exec vp run build
./dist/bin.mjs describe
```

## Checks

Run the gate before opening or updating a pull request:

```bash
pnpm exec vp run verify
```

Run tests through `pnpm exec vp test` so the runner and `vite-plus/test` imports
share one Vitest runtime. Focused checks and which one proves which change are
in [AGENTS.md](AGENTS.md#proof).

## Pull Requests

Follow [`.github/pull_request_template.md`](.github/pull_request_template.md): state the outcome with one visual aid (table, diagram, or code sample) and list remaining risks or unverified behavior. Confirm `pnpm exec vp run verify` passes and update [`README.md`](README.md) and [`skills/putio-cli/SKILL.md`](skills/putio-cli/SKILL.md) when user-facing commands or output change.

## Releases

Keep `package.json` at `0.0.0`. On pushes to `main`, [CI](.github/workflows/ci.yml)
uses [Wax](wax.json) to plan the next version from Git tags and stamps the npm
package and standalone binaries during the build. When there is a version to
publish, CI first runs `verify`, then the tests and packed install on the oldest
supported Node, and then builds and checks each binary. Pull requests run only
`verify`. After CI verifies the immutable GitHub release, npm and Homebrew can
finish independently.

For a failed delivery, keep the original run and artifacts. Inspect the tag,
release assets, npm integrity and tap commit before rerunning failed jobs on
that run. If a write is uncertain, reconcile it before retrying. Never move a
tag, replace a draft or overwrite published assets. Manual dispatch only verifies.

## Effect Versions

Keep `effect` and every `@effect/*` runtime and test package in [`package.json`](package.json) on one exact version (`@effect/tsgo` versions separately); `smoke:pack` fails if the packed install resolves more than one runtime. If an SDK release needs an Effect API the pinned runtime lacks, patch it in [`pnpm-workspace.yaml`](pnpm-workspace.yaml).

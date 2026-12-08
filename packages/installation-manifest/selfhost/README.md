# Self-host build profile

Generates self-host runtime configs for the core Workers (`api`, `os`,
`workspace-do`, `tedi-runtime`, `mcp`) from their checked-in Worker configs.
Nothing checked in changes. The runtime is pinned to the version in
`SELFHOST_RUNTIME_VERSION` (`src/selfhost-profile.ts`, with the SHA-256 of each
release asset); `--verify` refuses any other version.

```sh
# Static files the OS Worker serves (public values are baked into the build)
TEDIX_BUILD_API_URL=... TEDIX_BUILD_DESCOPE_PROJECT_ID=... \
  TEDIX_BUILD_DESCOPE_BASE_URL=... TEDIX_BUILD_OS_URL=... \
  TEDIX_BUILD_SESSION_BROKER_URL=... bun run --cwd apps/os build

# Write apps/*/wrangler.selfhost.jsonc and the rate limit Worker, refresh the report
bun run --cwd packages/installation-manifest selfhost:profile [--env production] [--prefix tedix]

# The same, then `deploy --dry-run` of the pinned runtime for every generated config
SELFHOST_RUNTIME_BIN=/path/to/runtime \
  bun run --cwd packages/installation-manifest selfhost:verify
```

The runtime bundles Workers with esbuild; put it on `PATH` or set the
runtime's esbuild override variable.

`--env` picks the Wrangler environment (`production` by default; an
environment a config does not declare uses its top level). The generated
`wrangler.selfhost.jsonc` and `entry.generated.ts` files are git-ignored.

## What changes

- **Postgres:** `hyperdrive` becomes the secrets `CORE_DATABASE_URL` and
  `CORE_DATABASE_CACHED_URL`; `CORE_STORE` is `postgres`. Supply secrets
  (`requiredSecrets` in `profile-report.json`) in `.dev.vars` or `.env` beside
  each config.
- **Tracing:** source imports `tracing` from `@tedix/worker-kit/tracing`,
  which uses the runtime's tracing and falls back to a no-op without it.
- **Rate limits:** each `ratelimits` entry becomes a service binding to the
  `tedix-rate-limiter` Worker (`selfhost/rate-limiter`), one entrypoint per
  namespace, counting per key in a SQLite object.
- **R2:** a second binding to the same bucket gets `<bucket>-<binding>`, so
  those bindings stop sharing objects. `jurisdiction` is not carried over.
- **Durable objects:** migrations are replayed into one `selfhost-v1` list of
  classes; a fresh installation has no earlier state.

## Left out

`profile-report.json` lists every dropped binding. `provider` entries (AI,
Browser, Email, Images, Analytics, AI Search, Agent Memory, Artifacts) are the
list for the provider adapters. `topology` entries are bindings to Workers or
durable object classes outside the core set or in another Worker. `platform`
entries are runtime gaps (version metadata). Each change that is not a drop is
in `adjustments`. `bun src/selfhost-profile-cli.ts --check` and the test in
`src/selfhost-profile.test.ts` fail when the report is out of date.

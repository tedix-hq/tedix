# Self-host build profile

Generates one [workerd](https://workerd.dev) configuration, `config.capnp`,
that runs the core Workers (`api`, `os`, `workspace-do`, `tedi-runtime`,
`gateway-auth`, `mcp`) on one machine. It reads their checked-in Worker configs; nothing
checked in changes. This is for local proof: it is not a supported
installation yet.

A Wrangler configuration is not enough: workerd reads one Worker from it and
refuses service bindings, Worker loaders and private addresses
([compatibility](https://workerd.dev/docs/cloudflare-compat)).

## Run it

workerd is pinned to `SELFHOST_WORKERD_VERSION`
(`src/selfhost-core-defaults.ts`), separately from the version the
repository's tests use. Download that release, compare its SHA-256 with
`SELFHOST_WORKERD_SHA256`, and unpack it:

```sh
curl -sLO https://github.com/cloudflare/workerd/releases/download/v1.20261223.1/workerd-darwin-arm64.gz
shasum -a 256 workerd-darwin-arm64.gz && gunzip workerd-darwin-arm64.gz && chmod +x workerd-darwin-arm64
```

Generate the configuration, [install the schema](#schema-install-and-upgrade),
then start and check all six Workers:

```sh
# Public values the OS build bakes in
export TEDIX_BUILD_API_URL=https://api.example.test \
  TEDIX_BUILD_OS_URL=https://os.example.test \
  TEDIX_BUILD_DESCOPE_PROJECT_ID=... \
  TEDIX_BUILD_DESCOPE_BASE_URL=https://auth.example.test \
  TEDIX_BUILD_SESSION_BROKER_URL=https://auth.example.test

export SELFHOST_WORKERD_BIN=/path/to/workerd

# Set the fleet authority mode for this installation
echo 'TEDIX_FLEET_AUTHORITY_MODE=disabled' > selfhost.env

bun run --cwd packages/installation-manifest selfhost:config \
  --database-url "$CORE_DATABASE_URL" --vars-file "$PWD/selfhost.env"
bun scripts/selfhost/install-schema.ts install --database-url "$CORE_DATABASE_URL"
bun run --cwd packages/installation-manifest selfhost:verify \
  --database-url "$CORE_DATABASE_URL" --vars-file "$PWD/selfhost.env" --no-build
```

`selfhost:config` bundles each Worker and writes `selfhost/.out/`
(git-ignored). `selfhost:verify` does the same, then starts workerd, asks
every Worker for `/health` and stops it. Without
`TEDIX_FLEET_AUTHORITY_MODE` no scheduled job runs, and the API's `/health`
reports the missing setting with HTTP 503. This profile skips scheduled
skills. In Tedix OS, Maintenance schedule health shows
`skill-schedule-dispatch` as off with "SKILL_RUNTIME is not configured".
To keep workerd running:

```sh
/path/to/workerd serve --experimental packages/installation-manifest/selfhost/.out/config.capnp
```

| Option           | Meaning                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `--database-url` | Also `SELFHOST_DATABASE_URL`. The password is written to `.out/postgres-password`                                                 |
| `--vars-file`    | `KEY=VALUE` lines for vars the checked-in configs leave empty (`unsetVars`). A name no config declares goes to every core Worker  |
| `--env`          | Wrangler environment, `production` by default                                                                                     |
| `--out`          | Output directory. `state/` inside it holds [everything workerd stores](#where-data-is-stored)                                     |
| `--install-dir`  | Where the output directory will be on the machine that runs workerd, when that is another machine. Copy the whole directory there |
| `--no-build`     | Reuse the bundles already in the output directory                                                                                 |

Secrets are not written anywhere: workerd reads each one from the environment
variable of the same name when it starts (`requiredSecrets` in
`profile-report.json`). As a systemd service, put them in an
`EnvironmentFile` that only root can read.

| Worker         | Address          |
| -------------- | ---------------- |
| `api`          | `127.0.0.1:8787` |
| `os`           | `127.0.0.1:8788` |
| `workspace-do` | `127.0.0.1:8789` |
| `tedi-runtime` | `127.0.0.1:8790` |
| `mcp`          | `127.0.0.1:8791` |
| `gateway-auth` | `127.0.0.1:8792` |

Tedix OS answers only for the host in `TEDIX_BUILD_OS_URL`, and asks the API
about any other. A proxy in front of it must pass that host through.

## Connect to Postgres over TLS

A `hyperdrive` binding cannot use TLS in this workerd release. The binding
has no TLS option, and Postgres 17 refuses the direct TLS connection of an
`external` service with `tlsOptions` because it names no protocol (ALPN).
Two other ways check the certificate and the host name:

- **PgBouncer (recommended).** Run it on the workerd machine, listen on
  `127.0.0.1` only, and pass its address as `--database-url`. In
  `pgbouncer.ini` set `server_tls_sslmode = verify-full` and
  `server_tls_ca_file`. It also provides the connection pool.
- **workerd's own TLS.** Replace the `hyperdrive` bindings in `config.capnp`
  with a `CORE_DATABASE_URL` text binding that ends in `?sslmode=verify-full`,
  and give the Workers a `globalOutbound` network whose
  `tlsOptions.trustedCertificates` holds your CA. The generator does not write
  this. That network must allow the address of Postgres, so all code in those
  Workers can reach it too.

Let `pg_hba.conf` accept only `hostssl` lines, so a wrong setting fails
instead of sending data unencrypted.

## Where data is stored

Everything except Postgres is under `state/` in the installation directory.
Back up Postgres and `state/` together, with workerd stopped. Stop the
[health timer](#health-in-tedix) first: it starts a stopped workerd again.

```sh
systemctl stop tedix-health.timer tedix-health.service tedix-core
pg_dump -Fc -d core > core.dump
tar -C /opt/tedix/core -cf state.tar state
systemctl start tedix-core tedix-health.timer
```

Keep the generated installation directory, the workerd binary and the secrets
with them. To restore, unpack them to the same paths on the new machine, run
`pg_restore --exit-on-error -d core core.dump` into an empty database, then
start workerd.

| Data                                                         | Place                                                     |
| ------------------------------------------------------------ | --------------------------------------------------------- |
| Organizations, Work Items, Attempts, evidence records        | Postgres (its own data directory)                         |
| Workspace documents, chat, memory, organization logs, wallet | `state/durable-objects/<worker>-<class>/<id>.sqlite`      |
| Uploaded files (R2)                                          | `state/r2/r2/`: contents in `blobs/`, names in `objects/` |
| Audit and runtime-event history (D1)                         | `state/d1/D1Database/<id>.sqlite`                         |
| KV                                                           | `state/kv/`                                               |
| Queued messages                                              | `state/queues/`                                           |
| Workflow runs                                                | `state/workflows/<worker>/`                               |
| Cron schedule                                                | `state/cron/<worker>/Schedule/`                           |
| HTTP cache, safe to delete                                   | `state/cache/`                                            |
| Postgres password                                            | `postgres-password`, readable by its owner only           |
| Other secrets                                                | not stored; read from the environment at start            |
| Rate limit counts                                            | memory only                                               |

SQLite keeps recent writes in `-wal` and `-shm` files next to each `.sqlite`
file. They belong to the data while workerd runs.

## What the configuration does

D1, KV, R2, Queues, Workflows, cron triggers and rate limits are Workers that
workerd carries inside its binary (`bundled = "/workerd/<name>.js"`). Static
assets and the Cache API are service types. All of them keep their data on the
local disk, and workerd marks them experimental, so it needs `--experimental`.
The core Workers share one of each, so two bindings to one bucket or database
see the same data.

- **Postgres:** each `hyperdrive` binding connects to the address you give.
  There is no pooling, query cache or TLS;
  [put PgBouncer there](#connect-to-postgres-over-tls).
  workerd does not let other code reach that or any private address.
- **Service bindings and Durable Objects:** bound across Workers as on
  Cloudflare. Durable Object migrations become one list of classes; a fresh
  installation has no earlier state.
- **Code sandbox:** `worker_loaders` work. workerd is
  [not a hardened sandbox](https://workerd.dev/docs/security): see
  [Code from agents and organizations](#code-from-agents-and-organizations).
- **Rate limits:** workerd's own, which count in memory. Every limit in the
  core set has a 60 second window, so a restart forgets at most one minute of
  calls. That replaced a separate rate limit Worker.
- **Jurisdictions:** `DO_JURISDICTION` and `WORKSPACE_JURISDICTION` are
  emptied; workerd throws on `jurisdiction()`.
- **Email:** workerd has no `cloudflare:email`, so `selfhost/shims` supplies a
  module that refuses to build a message. No Worker receives inbound email.
- **Workflows:** where two Workers declare one name, each gets its Worker's id
  appended.

## Left out

`profile-report.json` lists every dropped binding. `provider` entries (Browser,
Images, Analytics, AI Search, Event streams, Artifacts) are the list for the
provider adapters. `topology` entries are bindings to Workers outside the core
set. `platform` entries are workerd gaps (version metadata, Worker identity
tokens). Each change that is not a drop is in `adjustments`.
`bun run selfhost:profile` rewrites the report and
`bun src/selfhost-profile-cli.ts --check` fails when it is out of date.

## EU provider adapters

For an organization whose residency policy is `eu`, `AI` and `EMAIL` are
served by the `tedix-eu-providers` Worker (`selfhost/eu-providers`, logic in
`@tedix/selfhost-providers`). The profile turns each `ai` and `send_email`
binding into a service binding to it. The Worker sends a request only to an
origin listed in its `EU_PROVIDER_CATALOG` variable. With no matching entry
the call fails with `EU_PROVIDER_POOL_REQUIRED`, `EU_PROVIDER_ROUTE_REQUIRED`
or `EU_PROVIDER_CREDENTIAL_REQUIRED`, and nothing is sent. There is no
fallback to Workers AI or to any other provider.

`EU_PROVIDER_CATALOG` is a JSON array. Each entry needs `capability`, an exact
HTTPS `origin`, `jurisdiction: "eu"`, an `evidenceRef` for the reviewed
processing terms, an `expiresAt`, `enabled: true`, and a `credentialRef`: the
name of a secret on the Worker that holds the API key. Entries that are
disabled, expired, plain HTTP, not `eu` or without evidence are ignored.
Redirects are never followed: the call fails with the redirect's HTTP status.

| Capability   | Replaces                | Configure                                                                                | Notes                                                                                     |
| ------------ | ----------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `chat`       | Workers AI text models  | A regional EU Azure OpenAI resource: `origin` is the resource, `resource` the deployment | A Global deployment is not enough.                                                        |
| `embeddings` | `@cf/baai/bge-*`        | An EU embeddings deployment                                                              |                                                                                           |
| `speech`     | `@cf/openai/whisper`    | An EU transcription deployment                                                           | Text to speech models have no EU equivalent and are refused.                              |
| `ocr`        | OCR and document models | An EU vision-capable deployment                                                          |                                                                                           |
| `email`      | Email binding           | An EU-hosted mail API with `POST /v1/send` and a Bearer key                              |                                                                                           |
| `vector`     | Vectorize               | An EU-hosted or self-hosted Qdrant-compatible service; `resource` is the collection      | Exposed as the `Vectors` entrypoint; no core Worker binds it yet.                         |
| `browser`    | Browser Rendering       | none                                                                                     | Unavailable. Any call fails with `EU_PROVIDER_ROUTE_REQUIRED`; the binding stays dropped. |

Keep the existing organization policy: the API still stops a model request for
an `eu` organization that has no verified route in the residency provider
catalog (`docs/engineering/data-residency.md`). The Worker is the second
guard for the paths that call `AI` directly.

### Identity

Descope is still what the core Workers validate tokens against. Keycloak is
supported only as far as this check: `identity-readiness` covers Descope, and
`preflightOidcIdentity` (`src/oidc-readiness.ts`) checks a Keycloak realm
over OIDC: issuer, authorization code flow, PKCE S256, signing keys and the
registered `/login` redirect. Making the API accept Keycloak tokens in place
of Descope is not done.

## Schema install and upgrade

```sh
bun scripts/selfhost/install-schema.ts install --database-url "$CORE_DATABASE_URL" --runtime /path/to/workerd --seed
bun scripts/selfhost/install-schema.ts check   --database-url "$CORE_DATABASE_URL" --runtime /path/to/workerd
```

Both cover Postgres and the log databases. Run `install` after
`selfhost:config` and before starting a newer API. Running it again changes
nothing.

Restart workerd after `install`. An API that started before the schema was
ready keeps answering `503 schema_behind` until it restarts.

| Option             | Meaning                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `--runtime`        | The pinned workerd. Also `SELFHOST_WORKERD_BIN`                                                     |
| `--install-dir`    | The generated directory, `selfhost/.out` by default                                                 |
| `--only`           | `postgres` or `logs`, when they are on different machines. `postgres` needs no workerd              |
| `--at <commit>`    | Use that commit's migrations and required-migration list, to rehearse an upgrade from an older main |
| `--allow-deferred` | [Deferred migrations](#postgres) to apply                                                           |
| `--seed`           | Add one fictional organization (`org_selfhost_demo`)                                                |

### Postgres

`install` applies `packages/db/drizzle-pg` through the Postgres migration
runner in `scripts/db/pg-migrations`, the code behind Ship's schema step. It
takes the same rollout lock, records each migration and the SHA-256 of its
file in `core_copy_migrations`, and skips ones already recorded. Each
migration commits together with its ledger row; a migration that builds
indexes `CONCURRENTLY` records each finished step. If a migration fails, fix
the cause and run `install` again: it continues from the first unfinished
migration or step. If the installer itself was killed, see
[below](#resume-a-killed-install). It refuses to run when a recorded migration file has
changed since it was applied. `check` runs the API's own gate (`postgresSchemaIssue`
in `apps/api/src/core-schema.ts`) and exits 3 when the API would answer
`503 schema_behind`.

The migrations come from the core schema in `packages/db/src/schema-pg`.
If you change that schema, run
`bun run --cwd packages/db db:migrate:generate -- --name <change>` to write
the next migration, then `install` again to apply it.

Production holds "deferred" migrations (index builds, drops) back from
populated databases. A first install into an empty database applies them, also
when it is interrupted and resumed. An upgrade applies them only when named: `--allow-deferred name1,name2`. The
refusal message lists the names.

### Resume a killed install

An installer that was killed (`kill -9`, a power cut) leaves its rollout lock
in the database, so the next `install` refuses and prints the command that
releases it:

```sh
bun scripts/selfhost/install-schema.ts release --database-url "$CORE_DATABASE_URL" \
  --owner <id from the refusal> --verified-quiescent
```

1. Check that the earlier installer is no longer running.
   `--verified-quiescent` states that you did.
2. Wait until the lock's five-minute lease has ended, then run `release`. It
   refuses while the lease runs, for another owner, or while Postgres is still
   changing the schema or building an index in any database on that server.
3. Run `install` again. It continues from the first unfinished migration.

Resume a first install from the same commit. A newer commit may add deferred
migrations, which you then have to name with `--allow-deferred`.

### Log databases

`install` applies `packages/db/logs-db/migrations` to `LOGS_DB` and each
numbered log database. It runs workerd with `log-schema.capnp` from the
generated directory: one Worker on the D1 service and `state/` the API uses,
with no open port. Each migration commits together with its row in
`tedix_logs_migrations`, which holds its name and the SHA-256 of its file, so
an interrupted install continues where it stopped. It refuses a database
whose recorded migration file has changed, and one that has tables but no
record of migrations.

`check` prints one line per log database with the number of `pending`
migrations and exits 3 when any is behind. It works while the core runs.

## Health in Tedix

`scripts/selfhost/report-health.ts` runs outside workerd, so it can report a
workerd that has stopped. It asks each core Worker for `/health`, reads disk,
memory and Postgres connections, and writes one receipt to Postgres. Tedix OS
shows it as `installation-health` under Maintenance schedule health: "Failed"
with the reason until the next healthy report, or "Late" when healthy reports
stop coming. Bundle it, copy it to the machine and run it every two minutes:

```sh
bun build scripts/selfhost/report-health.ts --target bun --outfile report-health.js
```

```ini
# tedix-health.service, started by a timer with OnCalendar=*:0/2
[Service]
Type=oneshot
EnvironmentFile=/opt/tedix/health.env
ExecStart=/usr/local/bin/bun /opt/tedix/report-health.js --install-dir /opt/tedix/core --os-host os.example.test
# Exit code 2: no Worker answered. "+" runs this line as root.
ExecStopPost=+/bin/sh -c 'if [ "$EXIT_STATUS" = 2 ]; then systemctl restart tedix-core; fi'
```

`health.env` holds `CORE_DATABASE_URL` and nothing else. While workerd is
down, OS is down too and shows the failure once it is back. For an alert
during that time, watch the service's exit code from another machine.

Traces and logs that workerd sends to an OpenTelemetry collector are dropped
when its queue is full or it stops. Missing data there does not mean healthy.

## Code from agents and organizations

Code an agent runs through MCP cannot open a network connection or read local
files. But workerd sets no processor or memory limit on it, and all six core
Workers share one process: one endless loop stops the whole installation until
workerd is killed. So:

- Run workerd in its own virtual machine, as a user without other rights, with
  nothing else on that machine except its Postgres and PgBouncer.
- Set `MemoryMax=`, `Restart=always` and `TimeoutStopSec=10` on its systemd
  service. A frozen workerd ignores a normal stop.
- Run the health report above, which restarts a frozen workerd.
- Use one installation per organization when the organizations do not trust
  each other. Do not let strangers run code in a shared one.

## Stores the core Workers need

With `CORE_STORE=postgres` the core tables live in Postgres. These stores stay
outside it:

| Store                                                                                                          | Used by                                                                                           | Self-host home                                            | Why                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOGS_DB` and each `LOGS_DB_<n>` (D1, `apps/api`)                                                              | audit, telemetry and runtime-event history; retention jobs in `apps/api/src/jobs/d1-retention.ts` | workerd D1                                                | Append-only history written in bulk and trimmed by D1-shaped retention code. Keeping it out of core Postgres keeps the core database small. Schema: `packages/db/logs-db/migrations`. |
| `WorkspaceDO`, `OrganizationLogStore`, `OrganizationInteractionStore` (`workspace-do`)                         | tenant store (workspaces, memory, outputs, chat), per-organization log and interactions           | workerd Durable Object SQLite                             | One SQLite database per object, used with synchronous `storage.sql` and `transactionSync`. Core Postgres has no equivalent.                                                           |
| `McpSubscriptionDurableObject` (`mcp`)                                                                         | wallet store                                                                                      | workerd Durable Object SQLite                             | Same: per-object SQLite with its own Drizzle migrations.                                                                                                                              |
| `AgentTediDO`, `TediComputerWorkspaceDO`, `WorkspaceAppHostDO`, `VoiceCallDO`, `VoiceInputDO` (`tedi-runtime`) | session entries, runtime admission, Poppy conversations, delegation state, Telegram secrets       | workerd Durable Object SQLite                             | Per-object state tied to the object's single-threaded execution.                                                                                                                      |
| `KernelDOv4`, `KernelVoiceDO`, `KernelVoiceInputDO`, `MachineConnectionDO`, `PlacedJobRunner` (`api`)          | kernel and machine-connection state                                                               | workerd Durable Object SQLite                             | Per-object state.                                                                                                                                                                     |
| `CollabRoom` (`os`)                                                                                            | draft room                                                                                        | workerd Durable Object SQLite                             | Per-object state.                                                                                                                                                                     |
| session intent and rotation stores (`apps/session-broker`)                                                     | sign-in intents, refresh rotation                                                                 | workerd Durable Object SQLite when `session-broker` joins | Not in the six core Workers.                                                                                                                                                          |

Durable object stores create and migrate their own tables when the object
starts, so the install step does not touch them. The D1 log databases get
theirs from [`install`](#log-databases).

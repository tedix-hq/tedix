# apps/api on the runtime with local Postgres

Runs the API Worker on runtime 0.6.3 with the core store on Postgres and no
Hyperdrive binding. For local proof only: the rate limiters allow every
request and the `tedix-local-demo` token signs in as a local owner.

```sh
bash apps/api/selfhost/run-local.sh up     # Postgres 17, PgBouncer, the runtime; ~20 s
bash apps/api/selfhost/run-local.sh smoke  # /health, getMine, a batch write, restart
bash apps/api/selfhost/run-local.sh down   # remove containers and state
```

This is the small single-Worker harness. The full self-host build profile for
all core Workers is in `packages/installation-manifest/selfhost`. Needs Docker
and Bun. `up` applies the bundled core schema
(`apps/core-copy/scripts/apply-local-schema.ts`), seeds one local owner
(`seed-local-owner.sql`), bundles `entry.ts` with Wrangler and starts the runtime on
`http://localhost:9876` with the bundle and a generated `wrangler.json`
(`make-project.ts`).

What the setup supplies, because the runtime does not:

- `CORE_DATABASE_URL` (a plain var) instead of `CORE_HYPERDRIVE`. It points
  at PgBouncer, which pools in transaction mode. The runtime opens its own
  connections for each request; without a pooler one request used about
  three Postgres connections and 100 parallel requests ran out of
  `max_connections`.
- Rate limiters: the runtime has no `ratelimits` binding, so `entry.ts` supplies
  allow-all limiters. Never use it for a shared installation.
- Tracing: the API imports `tracing` from `@tedix/worker-kit/tracing`, which
  runs without a span on a runtime that has none.
- Durable Object migrations are flattened to the live classes, because the runtime
  rejects renamed and deleted classes.

TLS from the runtime to Postgres does not work on runtime 0.6.3: node-postgres fails
in `net.isIP` ("not implemented") for `sslmode=require`,
`no-verify`, `verify-full` and `ssl=true`. Keep Postgres on a private network
(or an encrypted overlay such as WireGuard) and let PgBouncer, or a TLS
sidecar next to it, encrypt the hop to a remote database.

Load check: `bun apps/core-copy/scripts/local-load.ts <concurrency> <rounds>`.

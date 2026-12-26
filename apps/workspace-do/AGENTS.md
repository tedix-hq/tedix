# Working on apps/workspace-do

Read `README.md` first. Rules that are easy to break:

- Every chat turn runs on Pi Durable in a facet per conversation
  (`src/workspace-pi-facet.ts`). The facet's own storage holds only turn
  progress; it reaches conversations, events and approvals through calls to
  the workspace object. Do not add a second turn loop. An action whose result
  was lost in a restart is reported as unknown, never sent again.
- Every binding the sandbox sees goes through `wrapBinding`
  (`src/bindings.ts` and `src/bindings/`). Never hand a raw data-port method to the sandbox.
- The sandbox manifest lives only in `src/sandbox.ts` (allow-listed in
  `scripts/lint-loader-sandbox.ts`): `globalOutbound: null`,
  `disallow_importable_env`, model code as `agent.js`.
- Prompt text that is the same for every turn of a workspace belongs in
  `staticPromptPrefix()`; anything that varies goes in the suffix. Do not
  put the time, the user or the tedi into the prefix.
- Workspace rows are read through `@tedix/db/queries/durable-sqlite/*` over
  `this.db`. The first document or resource operation initializes the store
  from its shared workspace directory row; a missing row fails closed.
  Browser and agent operations use the workspace store without falling back
  to core Postgres. Core rows (apps, Work, tedis) are read from core Postgres
  through `CORE_HYPERDRIVE`. The object never
  reads another workspace's rows.
- Worker startup is capped at 1 s of CPU (Cloudflare 10021). Durable Object
  classes load with their first object: export them from
  `src/durable-objects.ts`, which names every method callers use, and keep
  `src/index.ts` and `src/internal-entrypoint.ts` free of static imports that
  reach `@tedix/db/schema` or zod schemas. Load the OpenAI
  SDK only through pi-ai's `*.lazy` providers (`src/model-*.ts`), and check
  import changes with `npx wrangler check startup`.
- Use `test:unit` for pure behavior and `test:workers` for Durable Object
  authority, workspace isolation, or storage behavior. Use the workspace
  runner so workerd and its fixture load correctly.

# Working on the Tedix CLI runner

## Adding an agent

The runner drives every coding agent through `AgentAdapter`
(`src/agent-adapter.ts`) and `AgentRuntime` (`src/agent-runtime.ts`). It must
not branch on the agent's name. Pick one path:

1. **The agent speaks ACP.** Add a row to `src/acp-agents.ts` (command, args,
   sign-in hint, permission mode map, model method, cancel grace).
   `src/acp-agent-adapter.test.ts` runs the conformance suite on every row.
2. **Anything else.** Write `src/<name>-agent-adapter.ts` implementing
   `capabilities`, `probe` and `openSession` (see `codex-agent-adapter.ts`,
   `claude-agent-adapter.ts`, `tedi-agent-adapter.ts`).

Then:

- **Declare capabilities honestly.** Set `resume`, `interrupt`, `steering`,
  `pushesStatus` and `terminalStatusQuality: "strong"` only for what you saw the
  real agent do. A weak claim costs a slower follow-up; a false one loses work.
  `probe()` returns `null` for a fact it cannot establish. It never guesses.
- **Keep what is not a session capability in `src/agent-traits.ts`** (telemetry
  provider, clean stop signal, whether follow-ups reach the running agent).
  Callers read a trait; they do not compare the executor name.
- **Run the conformance suite.** Call `adapterConformance(name, fixture)` from
  `src/agent-conformance.test-support.ts` in your adapter's test, with a fixture
  that fakes only the provider boundary. It covers setup retry without
  duplicate setup, recovery of an unconfirmed send before any resend, resume,
  interrupt and terminal states.
- Register the executor name in `BuiltInLocalExecutorSchema`
  (`packages/api-contract/src/schemas/local-executor.ts`)
  and run `bun run --cwd packages/cli type-check`.

## Files under `~/.tedix`

Other CLI versions read and write these files too. A supervisor keeps running
while the runners it starts already use the updated CLI, and other Macs update
later. Check both directions before you remove something:

- **A field you stop writing.** Look for readers in the oldest CLI version that
  still reports in runner health (`git grep <field> cli-v<version> -- packages/cli/src`).
  Keep writing it while one reads it.
- **A field you stop reading.** Count the saved records that carry it. If one
  exists, convert it where the file is loaded. A count from one Mac says nothing
  about the others, so also state what happens to a record you could not count.

## The agent-name gate

`bun run lint:agent-names` (part of `bun run lint:repo`) derives the registered
agent names from `BuiltInLocalExecutorSchema`, `acp-agents.ts`, `agent-traits.ts`,
and `*-agent-adapter.ts` (plus `local-*` configured ids) and walks the runner's
local import graph inside `packages/cli/src/`. It fails when any runner file or
helper compares a value to a registered agent name, directly or through a
statically resolved constant. Adapters, `acp-agents.ts`,
`agent-traits.ts`, host-integration/hook code and tests are exempt. Remaining
legacy comparisons are tracked by expression, enclosing code and occurrence
count in `scripts/agent-names-baseline.json`. Adding an unrelated statement
does not change the identity of a comparison. Moving it to a different branch
fails the gate. Run `bun scripts/lint-agent-names.ts --update-baseline` to prune
removed sites. Use a capability or trait for new behavior.

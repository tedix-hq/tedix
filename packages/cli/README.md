# @tedix/cli

Use `tedix` to check your team's tasks, ask an agent for help and review
requests for approval from a terminal. The CLI is a public beta. Tedix
Cloud [requires an invitation](../../docs/public/release-status.md).

## Quick start

Install on macOS or Linux.

```sh
curl -fsSL https://downloads.tedix.dev/install.sh | sh
```

Open a new terminal and sign in yourself.

```sh
tedix --version
tedix login
```

On a new connection, choose the access level yourself. Choose **Read
only** to look up tasks if Work access is listed. Review the additional permissions under
**Run tasks** before asking an agent to act. Select your organizations
and confirm the request in your browser.

Use the profile name printed at sign-in in place of `CLI_PROFILE`.

```sh
tedix -w CLI_PROFILE auth status
tedix -w CLI_PROFILE orgs
```

Check the saved account and permissions, then look for the check mark
beside your organization. These checks do not start an AI task.
If several organizations share a Connect profile, add
`--organization ORG_SLUG` to commands for a specific organization.

## What you can do with it

- [Verify a live connection](../../docs/public/learning-paths/first-connection.md#4-make-one-read-only-live-call)
- [Give an agent a task and find its result](../../docs/public/learning-paths/first-worker.md#in-a-terminal)
- [Set up Codex or Claude Code](../../docs/public/cli.md#set-up-codex-and-claude-code)
- [See commands and update options](#usage)

## Runner model menus

Set `tools.<executor>.menu` in the runner routing policy to let Clef pick a
model and effort for Work without an executor or model pin. Each entry names a
`model` and can include `effort`, `unitCost` (use a consistent estimate across
the menu), and `context`. For `t3`, give the provider instance and
model together as `provider/model`. Each combination is offered separately,
and the runner checks provider health and quota before offering it.

```json
{
	"codex": {
		"strengths": "Direct coding and review",
		"menu": [{ "model": "gpt-6.2-sol", "effort": "medium" }]
	},
	"t3": {
		"strengths": "T3 runner for coding",
		"menu": [
			{ "model": "codex/gpt-6.2-sol", "options": { "reasoningEffort": "low" } },
			{
				"model": "codex/gpt-6.2-sol",
				"options": { "reasoningEffort": "high" }
			},
			{
				"model": "claudeAgent/claude-sonnet-5-5",
				"options": { "effort": "medium" }
			},
			{ "model": "acpRegistry_devin/swe-2-1-high", "unitCost": 0 }
		]
	}
}
```

Clef scores the runnable routes on recorded results and plan allowance. See
[Local runner](../../docs/public/agent-guide.md#local-runner) for the order it
picks in. The routing profile in **Settings → Routing** can switch routes off.
The "Runner choice" comment on the Work names the reason.

Set `routeOffer` in the routing policy to choose which routes Clef sees.
With `"all"`, Clef sees every configured route that can run now, meaning the
tool is signed in, has a free slot and still has allowance. Tags, size and
risk do not limit the offer, and a route keeps the limits from the rule that
matches the Work. With `"rules"`, Clef sees only the first
matching rule's routes. The default, `"shadow"`, picks from the rule's routes.
It also asks Clef what it would pick from all routes and writes that answer to
the runner's log as `tool-choice-shadow`, so you can compare the two
before you switch. An off-menu answer gets one retry with the same menu. If
the runner still has no eligible pick, Work waits for a later pass. The runner
never asks Jev on its own; a person can ask Jev through `work choose-tool`
with `"model": "typesafe/jev"`. The task note and Attempt identify the decider.

### Startup credits

Set `startupCredits` in the runner routing policy for routes funded by
expiring credits. Use the executor and provider instance as the key, for
example:

```json
{
	"t3/azure-example": { "balanceUsd": 100, "expiresAt": "2027-01-15" },
	"t3/vertex-example": { "balanceUsd": 200, "expiresAt": "2027-02-01" }
}
```

Keep `balanceUsd` up to date with the remaining provider balance. A date expires
at the start of that day in UTC; use a timestamp with a time zone for an exact
expiry. The runner divides the balance by the days left and compares that
daily target with the cost recorded for the provider's settled Attempts on
this runner in the past 24 hours. With no recorded costs, the route has no
pace estimate. Rules favor an eligible route within pace over one ahead of
pace. A route with an
expired or zero balance is unavailable. Weekly subscription limits still apply
independently.

For Devin, read `devin models` under the account the runner uses and put the
desired model IDs in `tools.devin.menu`. Use `difficulty` (`mechanical`,
`general`, or `hard`) to offer different tiers for different tasks. For example,
offer SWE-2 Flash for mechanical tasks, SWE-2.1 High for general tasks, and
SWE-2.1 Max plus Devin-hosted frontier models for hard tasks. Include current
prices in `unitCost` and explain when to use a paid option in `context`.
Check each variant's price: an ultrafast variant can cost money even when the
standard variant is free. Devin encodes its thinking tier in the model ID;
leave `effort` unset. T3 choices use the same IDs with their provider
instance prefix, as above.

Save these menus and explicit fallback models with `tedix work runner-policy-set`
so all runners inherit them. A local routing cache can be overwritten by the
organization policy. A direct Devin route without a model defaults to
`swe-2-1-high`; explicit route models, Clef's menu choices and Work pins take
precedence. Resuming a native session keeps its recorded model.

## Runner limits

All `runner serve` processes for the same Mac account share a cap of 10 runs,
including runs kept across runner restarts. The cap and the memory, disk and
cleanup limits belong to the organization's runner policy, under
`computerLimits`. An owner changes them in Tedix OS, in the settings for
connected computers, or with the `set_runner_policy` tool, for example
`"computerLimits": {"maxRuns": 8, "minFreeMemoryGiB": 5, "minFreeDiskGB": 100}`.
They apply to every connected computer. A runner picks up a change on its next
policy check and keeps the last values it read while Tedix cannot be reached.
A computer that works for several organizations uses the most careful value.
The former `~/.tedix/machine-admission/settings.json` and
`~/.tedix/retention.json` files are no longer read.

Allow room for each checkout being prepared at the same time. The runner
reserves 4.3 GB per preparation above the disk floor by default. Set
`checkoutRoomGB` to adjust this estimate. A value of
`0` keeps only the disk floor. Once preparation finishes, the runner uses
the actual free space for that checkout.

New runs wait when the cap is reached, free RAM falls below 5 GiB by
default, macOS reports critical memory pressure, or the disk holding
dispatcher checkouts has less than 100 GB free by default. Existing runs
continue. On macOS, available memory includes free, inactive and speculative
pages. An unreadable resource sample or admission store also holds new runs.
The runner records the hold in its log and readiness observations;
`tedix scheduler placement` shows the machine count, cap and current hold reason
(`machineAdmission` in its JSON output). Upgrade all runners to enforce the
cap across every process; older runners are counted but cannot enforce it.

Runner routing files can set `limits` on each route, for example
`{"executor":"codex","limits":{"maxTurns":100,"timeoutSec":3600,"maxCostUsd":5,"usdPerMillionTokens":10}}`.
Work metadata `runnerLimits` replaces the route's limits for that task.
Counters belong to one Attempt and persist across follow-ups and runner restarts.
A limit stops the child and records its name in the Attempt settlement,
leaving Work open.

`timeoutSec` applies to every executor. Codex, Claude Code, OpenCode, Cursor,
Antigravity and Devin support turn, token and estimated cost limits. For those
executors, the accepted task contract can lower the token and cost limits.
A task contract's token limit counts new input, cache writes and output, not
input read from the provider's cache. A route's `maxTokens` counts all of them.
Positive cost limits use the configured blended `usdPerMillionTokens` estimate
on input plus output tokens, including cached input. A zero cost budget
stops the Attempt before the first turn; a zero token limit is ignored.

Codex and Claude transcripts are checked once per second. OpenCode reports usage
after each step. Devin reports usage when the ACP prompt returns, so a prompt can
exceed the budget before the runner sees the sample. The runner stops at the
first reported sample that reaches the limit and skips further turns.
Other executors reject turn, token or cost limits before launch. The child
receives an interrupt or SIGTERM, then is killed after five seconds if it has
not exited.

## OpenCode cost tracking

To track OpenCode session costs through your AI Gateway, first configure OpenCode's
provider address and headers for your gateway. Reference the token in its
`cf-aig-authorization` header as `Bearer {env:CF_AI_GATEWAY_TOKEN}`.
Keep your organization's tracking labels in its `cf-aig-metadata` header.

On macOS, save the token once as a generic password in Keychain Access with
the service name `CF_AI_GATEWAY_TOKEN`. The runner reads it when launching
OpenCode and passes it through the child's environment. An existing
`CF_AI_GATEWAY_TOKEN` environment value takes precedence; on other systems,
set that environment variable before starting the runner. The runner does not
write the token to OpenCode's configuration or change its provider address.

## Overview

The CLI runs on your computer. By default, `tedix login` connects to
Tedix Connect. A single saved profile can cover several organizations.
A direct login with `tedix login ORG_SLUG` uses that organization's own
gateway. The [first connection guide](../../docs/public/learning-paths/first-connection.md)
shows how to check both kinds of profile.

The package ships one command, `tedix` (`src/index.ts`). Run a single
command such as `tedix status`, or start an interactive session with
`tedix` or `tedix chat` for multiline input, command suggestions and
progress updates.

## MCP connection or CLI?

Prefer the authenticated Tedix MCP connection for remote operations, including
Work reads and engineering coordination, when it supports the required executor
identity and scopes. A source checkout or saved CLI profile does not select the
surface. Packaged skills supply instructions; local hooks supply lifecycle
integration; neither proves a working MCP connection or an admitted Attempt.

| Operation                                                                     | Surface and dependency                                                                                                                                                                     |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Work discovery, comments, readiness, start, heartbeat, settlement, completion | MCP tools or CLI wrappers, subject to the actual identity, scopes and admission.                                                                                                           |
| Local plugin setup, hooks, directory bindings, host agent and runner          | The existing local integration uses the CLI and local files/processes. A remote MCP call alone cannot operate this machinery.                                                              |
| File edits, tests and Git                                                     | Host local tools; not inherently the Tedix CLI.                                                                                                                                            |
| CLI-managed Attempt continuation                                              | The CLI retains its fence in `work-attempt-store.ts`. MCP start does not populate that store. Cross-surface continuation is unverified unless session and fence compatibility are checked. |
| Commit attribution                                                            | Match the Work and admitted executor session to repository policy. `work trailers` is the CLI helper; do not assume an owner-host MCP session satisfies machine-identity certification.    |

The presence of a write tool is not a successful engineering run. Check the
chosen connection's executor identity, admission and commit-attribution support
before editing. Keep lifecycle calls on the admitted identity and compatible
surface; never manually reconstruct the CLI Attempt cache or switch surfaces
to evade a denied scope. Honor explicit operation-specific policy and report
the exact unsupported requirement when a compatible CLI workflow is needed.

## Features

- **Agent-host setup** (`agent-host-setup.ts`) — `tedix setup agents` installs
  the Tedix plugin through Codex and Claude Code's own CLIs after a local
  preview and confirmation. `--status` reports readiness without mistaking an
  enabled plugin for login or a successful read; `--update` previews and refreshes
  through each host manager while preserving existing local marketplace sources.
  The published plugin brings skills and the MCP connection. The copy the
  Tedix Mac app installs also adds the hooks. Each host retains its own
  OAuth and hook trust steps. `tedix setup agents --help` lists the options for
  Cursor, Antigravity, Devin, OpenCode and the T3 runner.
- **Plugin hooks** (`src/hooks/`) — `tedix hooks <situational-recall|session-start|prompt-context|capture-stop|capture-reply|await-input|status>`
  runs the plugin's host lifecycle hooks from the event JSON on stdin, so the
  plugin ships no scripts. `scripts/package-plugin.ts` builds its review ZIPs.
  `prompt-context` runs its gateway, organization and answer reads together.
  It reads the connected preferences document every turn and caches the approved
  lesson list for 2 minutes. It adds preferences once per session and again
  only when they change, and up to three lessons that match the message, each
  once per session.
  Each turn also shows up to three accepted Work items without a live Attempt,
  assigned to this harness
  or without an executor in the bound project, with Work IDs to inspect through
  the MCP connection or a compatible CLI workflow.
  These suggestions use a 2-minute cache; unavailable or expired reads are
  omitted. A suggestion still needs fresh admission before execution. Local
  session receipts contain only hashes; clear/compact resets delivery. Plugin
  hooks use a 10 KB allowance for initial context. A source trimmed to fit is retried on the next turn.
  Lessons retry once after 150 ms, with a 3-second retry deadline. Unavailable
  sources are omitted; the organization check is cached for 10 minutes
  (`src/hooks/context-cache.ts`); `TEDIX_HOOK_TRACE=1` prints step timings.
  Before a tool runs, `situational-recall` shares its approved lesson list for 5 minutes
  across local hook processes with the same login, organization, gateway,
  repository and harness. Concurrent cold reads share one fetch. Expired or
  failed reads add no recall.
  Scope follows the nearest `.tedix/context.json` directory binding, then this
  chat's selected or admitted Work, then successful recent CLI calls. Other
  active organizations get one line. Hook reads never reinforce the selection.
  A directory binding contains `{"version":1,"workspace":"acme","projectId":"11111111-1111-4111-8111-111111111111"}`;
  Connect profiles also specify `"organization"` with the selected ID or slug.
  Keep installation-specific bindings local. Bindings and recent calls grant no
  execution authority. Private scope metadata expires after two hours.
  Status reports use `TEDIX_LANE_LABEL`, the host session name or the prompt's
  first Markdown heading; a linked Work title is the fallback. Launchers pass
  `TEDIX_AGENT_SESSION` and `TEDIX_WORK_ID` so hook status updates the claimed
  lane and retires its earlier host-only status row. Organization metadata can
  set `sessionProjectBindings: [{prefix: "ACME", projectId: "11111111-1111-4111-8111-111111111111"}]`
  through the organization settings API. These case-insensitive topic prefixes
  route named status reports to projects; longest prefix wins, and linked Work
  determines its own project. Project targets must belong to the organization.
  Requests are read for this session and project in one snapshot. Completed
  Work explicitly linked in saved request evidence is checked before injection;
  turn reflection settles it. Human approval asks remain open for the user.
  With decision capture enabled, `capture-reply` extracts short corrections and
  standing preferences from the user's own text, then classifies the extracted
  clauses through the local Claude or Codex CLI with no tools or project context. Only
  a candidate (at most 300 characters), quote and source metadata go to
  `record_session_feedback`. The private outbox retries classification and
  upload failures at the next capture boundary. Owner feedback auto-confirms;
  project notes await review. Approved feedback can reach another harness on a
  later turn once its 2-minute lesson cache refreshes. Host hook dispatch must
  be enabled; installation alone is not delivery proof.
  `tedix learn import-memory --directory <path>` previews feedback/project notes;
  `--date YYYY-MM-DD --type feedback --apply` imports only that selection,
  extracting from the full note locally and retaining the file path and hash.
  Reference and stale notes are excluded. Full import is always explicit.
  `--manifest <file>` pins a JSON array of `{sourceFile, sourceHash}` entries;
  changed, missing or ineligible notes refuse the import instead of widening it.
  With decision capture enabled, `capture-stop` triages the redacted turn
  into `metadata.triage`. Status updates and turns it cannot classify stay in
  the originating chat and create no human request. The hook
  owns that chat's Stop status (`applyTriagedStop`); `status` skips Stop for
  it, decided by the same local opt-in check (`captureOwnsStop`), so each Stop
  notifies at most once. `capture-reply` adds `metadata.replyClassClef` from
  `tedix work agent-reply-label` (3 s). Quiet draft requests use
  `tedix work agent-reply-draft-request` (6 s). These calls use Code Mode
  within the hook's timeout budget.
  Codex capture checks the host's exact stored thread before opening a question.
  An unavailable, ephemeral or archived target creates no automatic request;
  the original message remains in its chat.
  SessionStart (`startup`, `clear`, `compact`) also reads the compact Open
  requests list when decision capture is enabled. With a stored login and a
  host-reported harness and model, it also tells the agent to open the
  chat's owner-host Agent-Session with `start_external_agent_session_for_host`
  and pass the returned id as `agentSessionId`. The reflector can turn an
  evidenced tool failure and later fix into a private lesson proposal. It checks
  approved lessons and memory for semantic duplicates; each candidate stays
  proposed until reviewed through the existing learning pipeline.

- **Host agent** (`host-agent.ts`) — `tedix host-agent` delivers a tedi
  auto reply that arrives after a Codex session's `await-input` stopped waiting:
  `codex queue` for an open window (confirmed in the session transcript), else a
  headless `codex exec resume` whose thread ID must match. Same delivery rules
  and cap as the hooks; `install`/`uninstall` manage the host agent's user LaunchAgent. It
  also drains the user's own OS answers no hook delivered
  (`work interaction-undelivered`, recorded with `work interaction-ack`): a
  closed Claude Code session is resumed with `claude -p --resume`, never one
  open in a terminal; Codex reuses queue/resume. Devin resumes with
  `devin -p -r <session> --respect-workspace-trust false --prompt-file <file> --export <receipt>`;
  this host agent resume bypasses the workspace trust check while keeping Devin's
  permission and sandbox settings. It does not mark the workspace trusted. OpenCode
  uses `opencode run --session <session> --format json` with the answer on stdin.
  All four use shared delivery drivers, binding checks and once-only receipts.
  Busy sessions stay with their hooks. OpenCode's case-sensitive native ID is
  kept separately from its normalized chat key; older records need another
  captured turn before they can resume safely. Devin confirms delivery from
  its exported conversation after the turn; the other CLIs report a session
  ID in their JSON stream. An unavailable originating
  chat leaves its answer undelivered; no other chat or new Work Item is chosen.
  Delegation remains an explicit `tedix work delegate` action.
  If Codex queue withdrawal fails, the host agent keeps a private receipt
  across retries and restarts and starts no headless turn. Delivery remains
  unconfirmed until the transcript shows the reply or withdrawal succeeds.
  Checkouts inside macOS privacy-protected folders get a bounded access check
  before binding reads. Denied or unavailable checkouts are skipped and logged;
  a deleted directory cannot block other sessions sharing the same login.
  A checkout is never silently replaced with a different directory's binding.
  Context and auth inspection run locally using the CLI's existing readers.
  Every two minutes the host agent reads each local runner's bounded
  health descriptor, recent log tail and active receipts, then publishes its
  running state, last admission, Work in progress and top repeated problem to
  Tedix. A change in between is sent within seconds. Health reporting leaves runner processes alone. Reports go out one
  at a time, apart from answer delivery; a timed-out report is retried within
  45 seconds, and a failure logs its elapsed time and attempts. Reports become
  stale after five minutes when the Mac or host agent is unavailable.

  Register accepted Work for an existing Codex chat with
  `tedix work handoff <id> --host codex --to codex:<chat-id> --launch`.
  The target must be bound to the same profile, organization and Work project.
  This opts that item into host agent pickup once the chat is idle and Work is
  ready. Repeating registration preserves its delivery receipt. The recipient
  obtains its own admission; registration and delivery do not complete Work.

- **MCP Home client** (`home-client.ts`) — `TedixHomeClient` wraps
  `@modelcontextprotocol/client`'s `StreamableHTTPClientTransport`. It calls
  the `ask` tool directly and the other Home operations, such as
  `home.read_home_run`, `home.respond_home_approval`, `home.cancel_home_run` and
  `home.steer_home_run`, through the `code` tool (`home-client-tool.ts`) —
  these mirror the same `kernelRuntime` procedures Tedix OS calls over typed oRPC;
  see the [public agent guide](../../docs/public/agent-guide.md)
  for the supported operator surface.
- **Multi-workspace auth** (`workspace-resolver.ts`, `credential-store.ts`,
  `oauth-provider.ts`, `oauth-loopback.ts`) — the CLI discovers the gateway's
  OAuth configuration and uses PKCE. It saves the grant in a named profile
  under `~/.tedix/credentials.json` (override with `TEDIX_CONFIG_DIR`).
  Connect checks the selected organization for each request. Tedix-hosted
  gateways use the verified CIMD client at
  `https://os.tedix.dev/.well-known/oauth-client/tedix-cli.json`; third-party
  gateways retain SDK-managed dynamic registration as a compatibility path.
  Before each command, a stored session that is expired or within 120 seconds
  of expiry is renewed directly from its refresh token without opening a
  browser. A call that outlives its token is retried once only when the API
  returns its exact expired-forwarded-token rejection and renewal succeeds.
  Interactive authorization requires a human terminal outside an agent harness.
  Select the active workspace via
  `-w/--workspace`, `TEDIX_WORKSPACE`, or `tedix use <name>`. An explicit
  `TEDIX_MCP_BEARER_TOKEN`/`TEDIX_MCP_API_KEY` can replace the stored login;
  raw Tedix API keys are not accepted as MCP credentials.
- **Ink REPL** (`ink-repl.tsx` and its `ink-repl-*` modules, `ink-bridge.ts`, `composer.ts`,
  `composer-input.tsx`) — the default interactive mode: readline-history
  navigation with `Ctrl-R` reverse search, `/slash` command menu with Tab
  completion, `@path` Tab-complete file attachment, multiline input via
  trailing `\`, and approval prompts that can also allow a tool for the session.
- **Run lifecycle commands** (`commands.ts` and its `commands-*` modules) — `run`, `inspect`, `tail`,
  `approve`, `reject`, `cancel`, `steer`, `runs`, `messages`, `conversations`,
  `traces`, `child-evidence`, `child-tree`.
- **Live activity rendering** (`live-panel.ts`, `activity.ts`) — polls
  `home.read_home_run` for authoritative settlement while tailing the MCP run
  event stream for decorative activity rows.

## Protocol Certification

`bun run test:protocol` certifies the CLI host's discover-first `2026-07-28`
wire contract, resource reads, synchronous input-required retry, native Tasks,
and request-binding headers. Run the deployed smoke with explicit, short-lived
credentials:

```bash
TEDIX_PROTOCOL_CERT_URL=https://tenant-unified.mcp.tedix.dev/mcp \
TEDIX_PROTOCOL_CERT_BEARER_TOKEN=... \
TEDIX_PROTOCOL_CERT_RESOURCE_URI=skill://known-skill \
bun run certify:protocol:live
```

To check task polling on a test deployment, set `TEDIX_PROTOCOL_CERT_TASK_TOOL`
to the name of a task test tool that accepts `conversationId` and `limit`.
The live smoke reports the task check as skipped when no test tool is configured.

## Local builds

`bun run --cwd packages/cli build:standalone` embeds the package version plus
its short build commit, such as `0.29.13+1d03a702d`, in `tedix --version`.
Git and a source checkout are required at build time. The compiled binary keeps
that version when run outside the checkout.

Official release builds use `build:standalone [target] --release` to report the
plain package version. `bun run --cwd packages/cli test:standalone` builds and
checks both paths on the current platform.

## Usage

Install the versioned standalone binary (no checkout or Bun runtime required):

```bash
curl -fsSL https://downloads.tedix.dev/install.sh | sh
tedix --version
```

Set `TEDIX_CLI_VERSION` for an exact initial install. Installed standalone
binaries update through `tedix update` or, on a machine running
`tedix host-agent`, by the host agent's hourly check for the latest stable
release (`TEDIX_AUTO_UPDATE=0` turns it off). The host agent retries failed
checks after five minutes. For an urgent release, run
`tedix update` to install it immediately. Check without mutation through
`tedix update --check [version]`, and restore the retained previous binary
through `tedix rollback`. Public R2 releases include the exact source SHA,
artifact inventory, and SHA-256 checksums; no private GitHub access is required.

```sh
bun run tedix -- login acme
bun run tedix -- ask "Summarize the active Home run set" --workspace acme
bun run tedix -- status
bun run tedix -- approve <homeRunId> "looks good"
bun run tedix                    # launches the interactive ink REPL
```

Run `tedix --help` for the full command/flag reference, including
`--delegate-to-tedi`, `--thread`, and `--json`/ndjson
output for scripting. Global options may appear before or after the command;
run `tedix code --help` for the direct gateway execution contract and
gateway-native discovery examples.

### Open a Work Item or run

`tedix open <work-item-id>` opens that Work Item in Tedix OS, and
`tedix open run <run-id>` opens a run. The Tedix app shows the page when it
is installed; otherwise your browser does. Add `--print` to print the address
instead, for example in a script. The page opens in the organization from
`--organization` or `TEDIX_ORGANIZATION`.

### Tab completion

`tedix completion <bash|zsh|fish>` prints a tab-completion script for every
command, its subcommands and options. It needs no sign-in. Install it once:

```sh
# bash: add to ~/.bashrc
source <(tedix completion bash)
# zsh: add to ~/.zshrc after compinit
source <(tedix completion zsh)
# fish
tedix completion fish > ~/.config/fish/completions/tedix.fish
```

Open a new shell afterwards. The script is built from the CLI's own command
list, so run the install step again after `tedix update` to pick up new
commands.

To call an MCP protocol method that has no dedicated command, such as
`events/list` or `events/poll`, send one raw JSON-RPC request with the stored
login:

```sh
tedix -w acme mcp call events/poll --params '{"cursor":"abc"}'
tedix mcp call events/list --organization acme --header X-Probe=1
```

It respects `-w`, `--organization` and `TEDIX_ORGANIZATION`, prints the JSON
result, and never prints the token. Authorization, Cookie and organization
headers are refused.

### Gateway request counts

The CLI keeps seven days of local HTTP request counts in
`~/.tedix/mcp-traffic/YYYY-MM-DD.ndjson` (or under `TEDIX_CONFIG_DIR`).
Each row records the UTC time, HTTP method and component: `supervisor`,
`dispatcher`, `runner-heartbeat`, `runner-steps`, `runner-report`, `machine-tools`,
`lane`, `hook:<name>`, or `cli` for other calls.
New rows also record `rpcMethod` and `target` from the MCP routing headers,
when present. Group by these fields to find repeated catalog or Work calls;
older rows without them still count toward the component's total.
Count rows by the first 13 characters of `at` and by `component` to compare
requests per hour. These are HTTP attempts, including retries and protocol
setup, rather than tool invocation counts. Request bodies and credentials
are never recorded. Injected test transports are excluded.

An idle run checks for messages and Changes requests every 15 seconds, so a
viewer sees an idle agent's checkout within 30 seconds; new steps still publish
every five seconds and turn completion checks for follow-ups immediately. Empty
host agent answer reads back off to two minutes. A shared admission deferral
is checked at most once per five minutes for an unchanged Work revision.
Lease renewals keep their existing cadence. Compare complete hours after all
local runners have updated; older CLI processes do not write these counts.
Failed lesson catalog reads share a 30-second retry window and never supply
expired lessons. Dispatcher scans request up to 100 items per page.

### Factories

`tedix factory create` builds a factory from a goal in one call through the
gateway's `create_factory` tool. It creates the Work project, goal, a
scheduled lane skill (daily, twice daily, hourly or every N hours) and a
standing health Work Item. With `--output`, each run also appends its summary
to a Tedix document or sheet. `tedix factory
status` gives each factory one verdict through `inspect_factory_health`:
healthy, idle, failing, not_firing, paused or pending.

```sh
tedix factory create --goal "Keep the public docs accurate" --owner Nova --dry-run
tedix factory create --goal "Keep the public docs accurate" [--owner Nova] \
  [--cadence daily|twice_daily|hourly] [--every-hours <n>] [--template report] \
  [--slug docs-accuracy] [--max-proposals 3] [--workspace-id <uuid>] \
  [--output <id or title>] [--output-kind document|sheet] [--project <KEY>]
tedix factory status                       # every factory and its verdict
tedix factory status docs-accuracy --limit 7   # recent runs and what each delivered
tedix factory pause docs-accuracy          # also resume and archive
```

Re-running `create` with the same slug changes nothing. When you are signed in
as a human, the lane is activated; when an agent credential runs it, the lane
stays a draft, and the printed next steps give the proof run and activation.
See [Preview and build a factory](../../docs/public/factory-agent-guide.md#create-preview-approve-then-build).

## Related

- `@tedix/api-contract` — schemas for `kernel-runtime` and
  `cognitive-runtime` payloads returned by the MCP tools.
- [What an agent may do and who approves](../../docs/public/workers-and-governance.md) and the
  [MCP app platform](../../docs/public/mcp-app-platform.md) — public context
  for the kernel/Home and MCP surfaces this CLI drives.

## Machine tool calls

`tedix machines list [--json]` shows the machines whose runners report to this
organization: name, whether it is online, the agents it runs, the machine tools it
accepts, its CLI version and when it last reported in.

`tedix machines calls [machine] [--limit <n>] [--cursor <at>,<id>] [--json]` lists
the tool calls that members and agents asked this organization's machines to make,
most recent first and reads included. Each line shows the call ID, time, status,
machine, tool and the command or path it carried. `tedix machines call <call-id>
[--json]` prints one call with its result and error. Listing needs an owner or
admin login; reading a call is limited to the one who queued it or an admin.

## Rules

`tedix rules list [--limit <n>] [--offset <n>] [--json]` lists the team rules and
your own personal rules with their state (active, pending, retired or rejected),
origin (written or mined), scope, revision and the start of the text; a full page
prints the `--offset` that continues it. `tedix rules get <rule-id> [--json]`
prints one rule with its reason, source and earlier revisions. Both are read-only,
need the `mcp:memory` scope, and personal rules are visible only to their owner.
Approving or retiring a team rule stays with people in Tedix OS. When a team rule in
use has new text or triggers waiting for approval, `get` shows them as proposed.

## Role templates

`tedix roles list` shows your organization's role templates and the platform
templates, with each template's key, owner (`org` or `platform`), state
(`active` or `archived`) and ID. `tedix roles copy <template>` copies an active
platform template, named by key or ID, into your organization; it needs an
organization owner or admin. `tedix roles apply <template> <tedi-id>` sets an
existing tedi's persona, tags and standing objectives from an active template.
Your organization's template wins over a platform template with the same key.
Applying a role never grants the tedi any authority; the template's capability
profile is shown for review only. copy and apply ask before they change
anything (`--yes` skips the question), and apply may wait for a person to
approve it in Tedix OS, in which case the CLI prints the approval link. Add
`--json` for the full records.

## Capability map

- `tedix capabilities coverage` shows linked skill, tedi, objective, and app
  counts for each capability, plus organization totals.
- `tedix capabilities unmapped` lists up to 100 unlinked skills and 100 unlinked
  active objectives, with counts for the listed rows and totals for each kind.
  The report covers non-archived organization skills outside individual apps.
- `tedix capabilities tree` prints the capability hierarchy.

Add `--json` to any of these commands to print the structured report.

## Native Work commands

Use `tedix work find <query>` to find a task. Run `tedix work show <id>`
to read its brief, latest Attempt and readiness. `tedix work context <id>`
shows the same information. Add `--json` to either command for scripts.

`tedix work` resolves typed operations through the authenticated gateway's native
bootstrap and the built-in native catalog every Code Mode organization gateway
offers. Missing, denied, stale, ambiguous, or non-native catalog entries refuse
the command; Work commands do not fall back to Code Mode. The credential needs
`mcp:catalog.read`.

`--as` selects a read-only namespace and does not grant another actor's identity.
The configured input schema must support every supplied filter, including
`--mine`; unsupported filters fail rather than being dropped. Board, checkpoint,
inbox, attempts, evidence, and events use the bounded CLI projections while
explicit detail commands retain their full responses.

Native requests share a 4 MiB response limit and the original deadline across
input and task continuations. Cancellation stops local reads and refuses late
results; it does not prove that a remote write stopped. Ambiguous writes are not
replayed. Explicit user-authored `tedix code` and the decision-capture hook retain
their separate transport purposes.

`work run <id> [--note "result text"] -- <command> [args...]` starts an
Attempt and runs the command with its arguments unchanged. It renews after a
third of the remaining lease, for as long as the command runs. Renewal refusal
or lease expiry stops the command and exits nonzero. Exit code 0 settles the
Attempt successfully and completes the Work; other codes settle it as failed.
Ctrl-C stops the command and releases the Attempt as cancelled, leaving the
Work open. Coding results can include repeatable `--commit <sha>` options
before `--`; normal server settlement and completion rules still apply.

`work start <id> --worktree` creates an isolated checkout under the primary
repository's ignored `.worktrees/<work-prefix>-<attempt-prefix>` directory.
`--worktree-root <path>` overrides its parent directory. On start, the CLI
clears its own `.tedix.json` sidecars in that directory if the corresponding
checkout is gone, including after a manual Git removal. A successful
`work settle`, `work complete`, or `work cancel` removes matching worktrees
owned by the current Agent-Session, together with their `.tedix.json` files,
only when clean, unlocked, and confirmed in freshly fetched `origin/main`.
Settlement targets its exact Attempt; complete and cancel can retry cleanup
for the current session's earlier Attempts on that Work Item. Custom roots
and older external worktrees are found through Git's worktree registry.
Cleanup failures leave the checkout available and are reported separately
from the successful Work operation. When invoked inside a removed worktree,
return your shell to the primary repository afterwards.

`work message <id> "<text>" [--interrupt]` sends a follow-up to the run in
progress on a Work Item (`send_work_attempt_message`); the agent applies it
after its current turn, or right away with `--interrupt`. `work stop <id>
[--reason <why>]` asks the runner to end the agent and settle the Attempt as
cancelled (`stop_work_attempt`); the reason is saved as a Work comment because
the stop request carries none. Only the Work Item's owner or steward may do
either, and an ended run is refused unless the message answers its open
question. `--json` prints the stored message.

`work pause <id> [--reason <why>]` pauses the running Attempt
(`pause_work_attempt`). The Attempt keeps its id, agent session and checkout,
heartbeats are refused while it is paused, and a pause does not count as a
failed run. The Attempt's own agent, from any of its runner sessions, or the
Work Item's owner or steward may pause it; it stays held for one day unless it
resumes. `work resume <id>` (`resume_work_attempt`) lets the same agent session
continue it; it is refused when the Work changed version since the pause.

### Local sessions

Inside each independent Codex or Claude session, bootstrap its own identity
with `tedix agent start`, then register its work before starting the brief:

```sh
tedix session start "Improve search results" --project <project-id>
# Use --work-item <id> when the brief already names accepted Work.
tedix session done "Validated and shipped" --commit <sha>
# Or: tedix session fail "The provider refused the request"
```

The helper uses ordinary Work admission and records the session identity.
Report liveness with `tedix session heartbeat` while working; `capture-stop` also
reports it. Tedix records stale sessions halfway through the server-issued lease
and expires them at the lease boundary on its two-minute tick. Registration
starts no detached heartbeat process. An expired lease requires fresh admission.
`session done` reports success; the owning tedi verifies the result before completing
the Work. Give the Work a tedi owner or steward, or set the project's lead tedi.

Launchers must run registration **inside the child session**, preserve its
own native session id, and pass the same workspace and organization selectors
on settlement. Do not export the launcher's `TEDIX_AGENT_SESSION` into a child.
For a Claude subagent, pass its actual immutable child session id through
`TEDIX_AGENT_SESSION=claude-code:<child-session-id>` and bootstrap that identity
before registration. Independently executing sessions get their own Attempt and
worktree. If the host exposes only the parent's identity, the ledger report
links to its host Attempt and remains visibly unconfirmed until the child
registers; a transcript report cannot grant child execution authority.

## Delegated session observations

`session run` registers a process on Board → Agents, sends a heartbeat while it
runs, then reports its observed result. The child obtains its own Work Attempt;
the wrapper grants no execution authority. Built-in Codex and Claude Code
sessions use their own native transcripts. Omit the command to use the built-in
session.

```sh
tedix -w acme session run --executor codex --project <project-id> \
  --brief brief.txt --rate-scope '<published estimate scope>'
tedix -w acme session import --executor codex --project <project-id> \
  --transcript rollout.jsonl                   # preview; --apply uploads
tedix -w acme session report --input-file <saved-receipt>
```

Devin supplies its own command and uses the configured model by default:

```sh
tedix -w acme --organization <org> session run --executor devin \
  --project <project-id> --brief packages/cli/examples/devin-smoke.txt
```

The runner requires ACP's `cognition.ai/persistOnCreate` capability, requests
persistence on `session/new`, and verifies the native id in `devin list` before
launching a model turn. Plain `session/new` is ephemeral until prompted and
cannot be resumed. The executable's `--version` supplies the CLI release;
ACP supplies the resolved model. Child CLI calls receive `devin:<native-id>`
as their Agent-Session. A coding brief still needs its own verified agent
bootstrap and Work admission. Hooks name the launcher's exact CLI executable;
the permission profile allows its native session prefix and the selected
profile's principal key without relying on the agent shell's PATH. Devin's
Smart mode judges unmatched routine commands; explicit deny rules still apply.
Headless permission rejections fail the session even if Devin exits zero.
Exec tool environment overrides are rejected; editor scripts and Git configuration
cannot bypass the command-text fence through a separate environment field.
Sandboxed sessions publish with `bun run push` through the shared queue. They
use its single-lane path; train integration and automatic worktree cleanup
require access to peer worktrees and stay outside the sandbox grant.
On macOS, the sanitized Git config uses the fixed GitHub Keychain helper;
credential files and inherited helper scripts remain excluded.
Only the exact `.env.example` and `.dev.vars.example` filenames are readable
for repository checks; other environment variants and all environment-file writes
remain denied. Temporary files and Bun caches stay under the session's ignored
`node_modules/.cache/tedix-devin` directory.
Isolated configs retain only the existing Devin organization selection;
if none is saved, dispatch stops before onboarding or a model turn.
The read-only smoke uses the existing Tedix CLI login; Devin MCP authorization
is a separate step.
For admitted Work the runner writes a session-specific store
(`TEDIX_LANE_AGENT_STORE`) with that session's one Agent-Session and short-lived
session credential, without the enrollment API key or M2M client. It renews the
credential before each turn and every minute. Inside the session the CLI reads only
that store and never exchanges; an expired credential says so, and a denied read
of the host store reports access denied.

Claude Code hooks report into the same session when launched by the wrapper.
Owner Claude Code hooks also read tokens from their native transcript.
OpenCode reports step tokens, and Devin exports request tokens in ATIF format.
Other executors can write the common observation JSON to
`TEDIX_LANE_TELEMETRY_PATH`. Set `--rate-scope` on a session run or report, or
`TEDIX_LANE_RATE_SCOPE` for owner hooks, to the published deployment scope.
Missing facts stay unknown. Costs require complete
request usage and matching published model/scope rows; cached and reasoning
counts are subsets, and context tiers apply per request. Estimates use rates
at report time and never rewrite historical billing. Failed final uploads keep
a private receipt for idempotent replay under the same session identity.

### Work priority

Work has four priority levels: `low`, `normal` (the default), `high` and `urgent`.
Set one when creating or accepting Work, or change it later:

```sh
tedix -w connect work create "Repair the import" --kind coding --project <project-id> --priority high
tedix -w connect work accept <work-id> --done-when "The import succeeds" --priority urgent
tedix -w connect work priority <work-id> normal
```

The existing Work permissions apply. In Tedix OS, edit Priority in the Work
specification. MCP callers pass `priority` to `create_work_items`,
`accept_work_item` or `update_work_item_specification` in the discovered namespace.
Changes record the actor and previous and new values in Work history.

For `work edit`, pass `--expected-work-item-version <n>` to guard against
overwriting a newer Work revision. If an edit returns `CONFLICT`, read the Work
once with `tedix work get <id>`, review the reported version and changes, then
retry once with the current version and updated intent. Do not resend the same
request.

Ready queues and execution waves put higher priority first, then use their
existing ordering within that level. Priority changes preserve dispatch holds
and do not supply admission, budget or risk approval. `work list`, `status`
and runner health show priority alongside the queued Work.

`work list` shows accepted Work with one state per row; `--all` includes
proposed and finished Work. `work list` and `work find` show full titles, using
continuation lines when needed to fit the terminal. Piped output has one row per
item. `--json` has every field, such as kind and risk.
`work find <query>` looks up an ID or finds Work with all the search words in
its title or description. Search ignores case, punctuation and word order.
It accepts `--project <id>`, `--disposition <value>`,
`--kind <kind>` and `--limit <n>` (1–100).

`tedix -w connect work scorecard` shows runs started in the last 24 hours,
how many finished or failed, and the models observed for each tedi and runner.
Finished includes failures. `--json` returns the rows as an array, with `null`
when no model was observed.

`tedix -w connect work outcomes` shows finished Attempts per task kind, tool,
model and effort: how many succeeded, landed or needed rework, and the cost and
time per success. Narrow it with `--project <id>`, `--kind <kind>`,
`--since <duration|iso>` and `--until <duration|iso>` (for example `--since 7d`).
`--limit` takes 1–1000 rows. `--json` returns `observedAt` and the rows.

`tedix -w connect work lead-time` shows the median Work lead time, from
acceptance to completion, for the last 7 days and the 7 days before. It reads
the whole organization by default. `--project <id>` (with optional
`--epic <id>`) or `--objective <id>` narrows it. A week with no completed Work
prints `no data`; `--json` returns `thisWeekMs` and `lastWeekMs`, each `null`
when there is no data.

### Local Work runner

`tedix runner serve --executor codex --project <project-uuid> --repo <checkout>`
finds accepted Work with `metadata.executor: "codex"`. Named executors are
`codex`, `claude-code`, `cursor`, `antigravity`, `opencode`, `devin`, `t3`, and `tedi`. Work
is routed only to an executor with a serving runner: one running on this machine,
or one anywhere in the organization that reported health recently. When an
item's executor has had no serving runner for 10 minutes, an idle named runner
moves it to a serving tool, unless the item sets `metadata.onlyExecutor`. The
item carries a comment with the reason meanwhile. `--idle-takeover-minutes`
changes that interval.
When this computer was offline and a session lost its Attempt meanwhile, its
runners leave that task alone for 10 minutes after the return, so the session can
start it again.
The owner/admin runner records a reassignment comment and preserves the Work
revision, failure count and admission fences. It never takes held Work, human
waits, retained working copies, named harness requirements, or Work with required
capabilities or authorities. Activity reports current idle blockers; incomplete
or stale observations remain unknown.
`--executor any-local` serves the configured executors
and routes Work assigned to `metadata.executor: "any-local"`.
Without `--project` or `--repo` it replaces the per-executor services: stop
them before switching; the combined service preserves their retained receipts
and running processes. With `--project`, `--repo`, or both it serves only
that slice beside them under its own runner key, and a same-scoped
runner is the only one it waits for. `--project` is optional;
workspace and organization are pinned explicitly. Every run gets the inherited
runner rules; `--rules` adds an organization skill by UUID or slug. Set the executor on a Work
item or post it through the Work workspace app (`tedix:app/work`, config
`{"version":1,"projectId":"<project-uuid>"}`). Posting and acceptance remain
separate actions. `--install` records the runner in
`~/.tedix/supervisor-runners.json`; `tedix host-agent` (`supervise-runners.ts`)
starts it as a child, restarts it with a backoff and adopts a child that
outlived a host agent restart, so the host agent is the one LaunchAgent.
A tedi's machine tool calls are answered by `tedix runner serve --machine-tools-only`,
which the host agent starts. Its log is `~/.tedix/dev.tedix.machine-tools.log`.
When a newer CLI is installed, this process finishes the calls it is running,
leaves, and is started again on the new CLI within seconds. A restarting host
agent leaves it running and the next one adopts it.
To allow edits in other folders, set `"machineWriteMode": "allow"` and
`"machineFolders": {"notes": "/absolute/path/to/notes"}` on the runner that
serves machine tools. Use absolute directory paths with no symlinks. In
workspace chat, tell the tedi the folder name, such as `notes`. The folder
name selects where file tools operate and where a shell command starts.
Shell commands run with the machine runner's account permissions.
If the folder is a Git checkout, the tedi can request a push to a branch on
its configured origin. The chat card shows the branch, destination, and
commit and asks for approval even in Auto mode.

Set `"permission": {"boundary": "inspection"}` on each route in a runner
routing rule to require the same boundary across all of its routes. Use
`development` to allow checkout edits, or `review` to inspect a proposed
change without editing it. Routes offered by another rule must use the same
boundary. Run `tedix -w connect scheduler placement` to see the configured boundary,
native mode, and limits.

- Codex uses a read-only sandbox for inspection and review and a workspace-write
  sandbox for development. Shell commands run inside the sandbox with network
  access and approval escalation disabled.
- Claude Code permits local file reads and search with the restricted launcher.
  Development adds file editing. Shell, external tools, and approval prompts
  are disabled. The installed Claude Code must support the restricted flags.
- The OpenCode ACP adapter cannot enforce these boundaries because it answers
  prompts only after allowed operations have passed their permission checks.
  The runner refuses constrained routes on OpenCode and every other agent.

Computer permissions and owner decisions still follow their own policy. A route
boundary grants no machine permission, provider consent, or external approval.

When a runner detects a newer CLI or receives a restart request from
`tedix host-agent runners restart <key>`, it pauses new starts and waits up
to four minutes for active runs before exiting with code 75. The host agent
logs the wait in `~/.tedix/supervisor.log`. The replacement renews leases
for unfinished runs, including those still checking a result before settlement.
When a runner settles an Attempt, commits already on `origin/main` count as its proof,
including one landed earlier by another admitted Attempt on the same Work.
A commit the runner will not count is logged as `custody-rejected` with
the reason in that runner's `dispatcher.log`.

The runners file keeps scoped `any-local` runners beside the per-executor
runners as ordinary entries. An `any-local` entry's `project` and `repo`
define the slice it serves and its runner key: differently scoped
entries run side by side, and only an entry with the same `project` and
`repo` shares that key. This file runs a named runner for the organization
and an any-local runner limited to one project in its own checkout:

```json
{
	"version": 1,
	"runners": [
		{
			"workspace": "acme",
			"organization": "org_acme",
			"executor": "codex",
			"rules": "<skill-uuid>",
			"repo": "/checkouts/repo",
			"coordinated": false,
			"acceptProposed": false,
			"enabled": true
		},
		{
			"workspace": "acme",
			"organization": "org_acme",
			"executor": "any-local",
			"rules": "<skill-uuid>",
			"repo": "/checkouts/ops",
			"project": "<project-uuid>",
			"coordinated": false,
			"acceptProposed": false,
			"enabled": true
		}
	]
}
```

Leave `project` out to scope a runner to its checkout alone.

Organizations inherit the platform's runner policy until an owner saves a
revision. `runner serve --install` records a routing file only when you select one
with `--placement-config <file>` or `TEDIX_LANE_ROUTING_CONFIG`. For example, this
file uses a single executor's own model default:

```json
{
	"version": 1,
	"nearLimitPercent": 10,
	"signalMaxAgeMs": 300000,
	"rules": [
		{
			"name": "team-default",
			"tags": [],
			"sizes": [],
			"risks": [],
			"routes": [{ "executor": "codex" }]
		}
	],
	"budgetFiles": {}
}
```

Rules can match Work's tags, size, risk, or priority, in order,
with the last rule as the default. Within a rule, routes are tried in order: an
agent that is busy, out of budget or failing passes the task to the next one.
An empty route list pauses automatic assignments for that rule. A rule may carry
a `description` in your own words. `tedix scheduler placement` shows the policy source,
revision, and execution settings. Use the same workspace and organization selectors
as the runner.

Weekly pacing starts with a 10 percentage point lead. It adds that lead to
the elapsed share of the week's usable allowance and caps the result at
the budget left after the reserve. Codex, Claude Code, and the T3 runner's
`claudeAgent` provider start at a 15% reserve. Over the final 30 hours
the reserve tapers to the provider's near-limit floor (10% by default), so
little is left unused at the reset. A reserve you set tapers too.

- `personalUse` sets how far your own use of a plan can raise that reserve:
  `minReservePercent` (default 10) to `maxReservePercent` (default 15).
  `expiringSparePercent` (default 5) is how much must be left near the reset
  before Tedix uses a plan up.
- `paceReservePercent` sets the starting reserve by executor or T3 runner
  provider ID. Use `0` to disable weekly pacing for that ID.
- `paceLeadPercent` sets the opening allowance in percentage points.
- `paceTaperHours` sets the duration of the final taper. Use `0` to keep the
  full reserve until reset.
- `nearLimitPercentByExecutor` overrides the global `nearLimitPercent` floor.
  For T3 routes, a provider ID setting takes precedence over the
  T3 executor setting.

A plan under its pace line stays open, even after a burst of use. When several
are open, routing shares picks by how much allowance each plan has per hour
until reset. Picks from the past day and older runs still open count toward
each plan's share. A plan over the line or at its floor takes no new Work,
also not on a smaller model or at lower effort. When no route is open, ready Work waits and starts by itself; the runner
log and the note on the Work say which plan it waits for and about when it opens.
Provider backoffs and exact Work model requirements still apply. Agents & models
shows the burn rate and forecast when readings support them.

An organization owner can edit the shared policy with these CLI commands:

```sh
tedix -w connect --organization org_example work runner-policy-get --json
tedix -w connect --organization org_example work runner-policy-set --input @runner-policy.json
tedix -w connect --organization org_example work runner-policy-history
```

When no revision exists, the read returns `current: null` and an `inherited`
policy. To save your first revision, copy `inherited` into `policy`, edit it,
and set `expectedRevision` to `0`. Set `runners` to the executor names
enabled across the organization, such as `["codex", "any-local"]`. Enroll each
machine's runners and repository paths with `runner serve --install`. The host agent
applies the organization menu to those enrollments. Before the first organization
revision it uses the local enrollments.

Lanes read changes at their next poll. A machine routing file can override the
inherited policy. Once an organization saves a revision, its routing rules
apply and the local file can supply executor definitions and budget files.
Set `runnerMenuOverride: true` on a local host agent duty to keep an enrolled
runner enabled on that machine when the organization menu omits it.

Each route can set `effort` and `permission`. For example:

```json
{
	"executor": "codex",
	"effort": "high",
	"permission": { "sandbox": "workspace-write", "approval": "never" }
}
```

Codex accepts `none`, `minimal`, `low`, `medium`, `high`, or `xhigh` effort;
its sandbox is `read-only`, `workspace-write`, or `danger-full-access`, and
approval is `untrusted`, `on-failure`, `on-request`, or `never`.
Claude Code accepts `low`, `medium`, `high`, `xhigh`, or `max` effort and
`permission: { "mode": "auto" }` (also `default`, `acceptEdits`, `plan`,
`dontAsk`, or `bypassPermissions`). These become explicit harness arguments,
including when resuming a native session. Provider and organization restrictions
still apply; selecting a mode grants no Tedix Work authority.

Omitted values use runner defaults: medium effort, Codex `workspace-write` with
`never` approval, and Claude `auto` mode. Editing personal Codex or Claude effort
or permission-mode settings does not change these choices. Other personal
settings, such as authentication, plugins, and tool-specific rules, still load.

OpenCode uses the routed model's default effort. Tedix omits `#variant` because
providers offer different variants; a route's `effort` does not override it.
An explicit `provider/model` is required in the runner menu or route. Tedix
never substitutes OpenCode's default model. A `provider.no-route` error pauses
the executor and retains the same Attempt without counting a Work failure.
Its permission mode is `auto` (approve requested actions, the default) or `reject`
(reject requests during a noninteractive run).
Devin always keeps the runner sandbox and scoped tool rules; its permission mode
can be `normal` (default), `accept-edits`, `smart`, `dangerous`, or `autonomous`.
Devin has no documented effort launch flag: only `effort: "model-default"` is
supported, and explicit effort levels are rejected before launch. Tedi routes
use their cloud configuration and do not accept these local execution settings.

`tedix session run --reasoning high --permission '{"mode":"dontAsk"}'` also accepts
explicit settings for a direct Claude launch. Use a Codex permission object for
Codex. `tedix scheduler placement` shows the effective settings for every route.

To add a tool installed on the runner machine, put its definition in the
machine's routing file. The organization runner policy can include the
runner ID in its menu. The machine owner supplies the executable command.
Add the same ID to a rule's `routes`, and add it under `tools` if Clef should
consider it.

```json
"executorDefinitions": {
	"local-review": {
		"name": "Review agent",
		"command": ["/usr/local/bin/review-agent", "run"],
		"provider": "example",
		"model": "review-default",
		"modelFlag": "--model",
		"effortFlag": "--effort",
		"limitMessages": ["allowance exhausted"]
	}
}
```

Use a `local-` ID with lowercase letters, digits and hyphens. The executable
must accept `--version` on its own. During an admitted Attempt, the runner
launches the command in the Work directory, passes the brief on stdin and
reads the `TEDIX_LANE_RESULT` line from stdout. The runner supplies the
Attempt's own Tedix session and credential store. Put tool-specific permission
flags in the command and keep credentials in the tool's own credential store.

The runner appends a model or effort as a separate argument when the
corresponding flag is set. Without `modelFlag`, configure the CLI to use the
model named in the definition. Without `effortFlag`, the CLI chooses its
effort. Add usage snapshots under `budgetFiles` or list distinctive quota
failure messages under `limitMessages` to make the runner wait after a limit.
Configured commands support wall-clock limits and a single turn per Attempt.
Use `tedix scheduler placement --placement-config <file>` to check the definition, then
use it in an `any-local` runner or with `tedix runner serve --executor local-review
--placement-config <file>`.

Add tools to the routing file to describe their strengths to Clef.
The runner reuses an eligible pick for the task revision. After a cancel,
timeout, or infrastructure stop, a retry keeps the previous route.
See [Runner model menus](#runner-model-menus):

```json
{
	"tools": {
		"codex": { "strengths": "large multi-file and risky changes" },
		"claude-code": { "strengths": "general coding and reviews" },
		"opencode": { "strengths": "small routine edits and docs" },
		"devin": { "strengths": "well-scoped self-contained tasks" }
	}
}
```

The task gets a comment such as "Clef chose OpenCode on example/small at
default effort", and moves to that tool when it differs.
`metadata.onlyExecutor` keeps the current tool on the menu by itself.

When a runner's own tool cannot take Work for 5 minutes (out of credits or at
its usage limit, or failing its start check), waiting Work can move to a
different eligible tool chosen by Clef. Running tasks stay where they are. Set
`metadata.onlyExecutor: true` (or `requiredExecutor`) on a task to keep it on
its tool, or create it with `tedix work create --only-executor`. The task's wording never decides this. A tool counts as back by itself at the reset
time it named in its own limit message (Codex "try again at …", Claude Code
"resets 9pm" or "limit reached|<time>", or "resets at <ISO time>"); without a
stated time the runner waits 1 minute, doubling up to an hour. When every tool
in a task's rule is unavailable, the task waits with one comment naming the first
tool due back; nothing is failed or retried meanwhile.
Without a policy, Work assigned to `any-local` waits before an agent is launched
or an Attempt is started. Named assignments keep their native model defaults;
OpenCode always needs a configured `provider/model`.

Model names are your configuration, not benchmark or availability claims.
`opencodeModel` pins the OpenCode model.
No installation-specific path or provider credential is stored in the policy.

`workModels` pins one exact Work item on one executor to an exact native
model:

```json
{
	"workModels": [
		{
			"workItemId": "33333333-3333-4333-8333-333333333333",
			"executor": "devin",
			"model": "claude-opus-5-5-medium"
		}
	]
}
```

An entry applies only when the Work item id and the assigned executor both
match: a pinned item never runs another executor's model — a different
assignment waits instead of ignoring the pin — and the native session's
reported model is checked again before admission and on resume, so a
retained session on a different model is not continued. Work with no pin is
unchanged, and duplicate `workItemId`+`executor` entries are rejected.

#### T3 runner

The `t3` executor runs Work through a bundled local integration.
The runner associates each admitted Attempt with its own provider thread
and uses that thread for follow-ups and recovery. The desktop runner status
reports host and compatibility problems.

Configure routes with a `provider-instance/model`, optional model `options`,
and capabilities. Work can use `metadata.complexity`, Priority, and a
deadline to select rules with `complexities`, `priorities`, and
`dueWithinMinutes`. The T3 runner can report quota per provider instance and
model. Tedix skips exhausted providers and displays unknown headroom when a
provider has no reading.

Use `metadata.requiredCapabilities` on a Work Item to require every ability
in the list. For example, `["computer-use", "resume"]` needs a route that
can control the computer and resume the session. A route or model menu
entry can declare `computer-use`, `browser`, `persistent-reasoning`,
`long-context`, `resume`, `interrupt` and `secrets`. The runner checks
resume and interrupt support with the agent adapter when available.
For `computer-use`, the dispatcher also needs `TEDIX_RUNNER_COMPUTER_USE=1`
on a host where the declared routes have verified native controls. Independent
Checks inherit explicit requirements, including the `qa:desktop` tag for
checks that also need a dedicated Mac test environment.
Declaring `secrets` does not give the agent access to a secret.

Use `metadata.runnerCapabilities` to request capabilities such as
`browser-use`, `computer-use`, `machine:<name>`, or
`t3-environment:<id>`. Use `work claim-files` to let disjoint edits
run in parallel and keep overlapping edits waiting. Split work that needs
several independent runs into child Work Items with an outcome and file
claims for each thread. See the bundled integration's README for setup.

The private `budgets.state` receipt contains only per-executor usage projections
and cooldowns. Codex observations come from bounded recent native transcript
tails (plan, each rate-limit window with its reset, and credit balance);
Claude Code's stream reports its windows (`five_hour`, `seven_day` and
per-model shares) during a run and the runner keeps the freshest one.
`budgetFiles` can supply explicit native JSON/JSONL usage exports,
including Devin `sessions_used` / `session_limit` plan observations where available.
`tedix scheduler placement` (and `--json`) shows each tool's plan or credit source,
each reported limit's share used and reset time, or plainly what the tool
does not expose: Devin CLI has no scriptable account read, and OpenCode
exposes no plan quota (its one-day `stats` cost is a local estimate, not a
remaining credit balance). Credential stores are never queried for budgets.

Set `attemptPricing` in the machine's routing file to record estimated cost on
settled Attempts. Key each entry by executor name or by
`executor/provider-instance` for a specific provider. For metered execution,
set `basis` to `metered_rate` and set `rateScope` to the matching rate-table scope.
For subscription execution, set `basis` to `subscription_share` and provide
`monthlyPriceUsd`, `windowMinutes`, and the quota `window` name if the tool
reports multiple windows. The estimate scales the monthly price to a 30-day
month, then applies the observed increase in quota usage for that window.
Quota is account-wide, so shared activity can affect the estimate. Missing
rates, missing usage, stale observations, and quota resets leave cost unknown.

Signals expire after five minutes
by default; at 10% remaining or below, an executor is withheld until reset or a
fresh observation. Rate-limit failures persist exponential cooldowns from one minute
to one hour, honoring a longer numeric Retry-After. A pinned assignment waits;
an `any-local` assignment can use another eligible route.

Interrupted runs retain their worktrees and try native session recovery before
allocating fresh state. Only a missing session/thread/rollout triggers fresh
allocation; authentication, budget and backend failures remain visible. OpenCode
starts a private loopback backend for metadata recovery before admission, then
uses native `run --session` JSON output. Error events fail the run even on exit 0.
Long sleep/wake gaps and stopped children are recorded as interruptions. The old
Attempt must be settled or canonically expired before fresh admission. Dead runs
are reconciled against their exact canonical Attempt. Expired orphan process groups
are stopped only when their saved OS start identity and native session still match;
other live groups keep running. Once a run settles and proof collection ends,
the runner reclaims its checkout even while unrelated cleanup is in progress.
It saves unpushed commits and unfinished changes in a Git recovery ref first.
The runner holds new Work when its disk is below the free-disk limit and rechecks
before requesting an Attempt. Each runner manages `runs/` with a
retained-checkout cap, evicting settled checkouts oldest first and the ones a
retry may reuse last; the cap
defaults to 10 GiB and `--checkout-cap-gb` or `TEDIX_LANE_CHECKOUT_CAP_GB`
changes it. A run whose Attempt failed or was rejected keeps its checkout for
24 hours so the retry continues in it; low disk (under 100 GB free) or the
cap can remove it sooner, after saving its work for the retry. On start and every ten minutes the runner sweeps every
settled run instead of reclaiming one per pass, then enforces the cap. A
removed run keeps its receipt JSON and its surviving run directory moves to
`archive/` for inspection, where it is deleted 7 days after the run settled
(`computerLimits.cleanup.archiveDays` in the runner policy).
The sweep stays cheap on a runner with many retained runs: a finished run's
size is measured once and again only when its directory or receipt changes
(a run in progress, or one too large to measure in time, at most hourly), and
a checkout whose removal was refused is tried again after 2 minutes, then 4,
doubling up to 10 minutes. Checkouts left by a retry or interrupted provisioning
follow the same cleanup rules. Live and protected runs can put usage above the cap.
Above the cap, a checkout idle for an hour that still holds work is removed
after its commits and uncommitted files are saved in the source repository
under `refs/lane-evicted/<run>/<checkout>`; a leftover folder Git no longer
knows is saved the same way. A run folder whose checkout is already gone is
archived. When a run commits a change it cannot push, later holds on the task
name those commits, and the next run is handed that checkout or the ref that
saved it.
The brief tells the agent how to land a change: run the type-check and the
focused tests of what it changed, then push with the repository's own push
command (`bun run push` where `package.json` has a `push` script), and do not
run a whole workspace's or the whole repository's test suite locally unless
the task asks for it. If the push is refused, the agent copies the
one-sentence reason to the task and ends the run. A run that ends with commits
that are not on `origin/main` settles with a note that starts with those
commits, where they are kept and the reason the run gave; later holds and the
next run's brief repeat the reason.
A retry of a revision whose earlier dispatch failed before admission reuses
that run's checkout when it is clean and holds no unlanded commit; otherwise
the checkout stays for inspection and the retry gets a fresh sibling path.

Use `--coordinated` without `--project` to execute ready coordinator selections
across projects. This mode requires an explicit `metadata.laneDispatch.state`
of `ready`. Assigning an executor readies accepted Work automatically and records
a dispatch receipt. A coordinator can explicitly hold an item to keep it queued. Existing service modes
retain their behavior when `--coordinated` is absent.

`--accept-proposed` (with `--project`) lets a scheduled shift feed the queue
without a person accepting each item: before paging accepted Work, the
runner accepts proposed Work in that project that is assigned to its
executor, has an accountable owner, and whose description has a `## Done when`
section, using that section as the acceptance contract under the runner's
own login. Proposals without the section, without an owner, or assigned
elsewhere stay proposed. Each acceptance is
logged as `accepted`; admission still happens on a later page like any other
accepted item.

The runner creates an isolated worktree and native executor session,
obtains its verified identity and Work Attempt, fetches the inherited rules
and any selected rules skill, then runs the admitted session. Codex
uses `codex exec resume`; Claude Code uses `claude -p --session-id`. Claude must
expose its PID/session record, version and model through metadata-only control
requests before admission. Unsupported CLI versions fail before a model turn.
Both preserve the configured model and permissions. The existing session wrapper
reports telemetry; the runner heartbeats and settles the exact Attempt with
its result and parsed usage. After success it requests Work completion under
the same session. A denied or interrupted completion stays in its receipt for
five fast attempts, then reconciles every fifteen minutes after re-reading the
same Work revision and original latest succeeded Attempt. Terminal Work clears
the pending receipt; changed or unreadable authority stays retained. It never
relaunches the worker to close the item. The server
watcher detects stale sessions: a run whose lease is not renewed for half its
length is recorded as stopped. The runner therefore keeps renewing the
lease after the agent finishes, until it has checked the result and sent the
settlement. A stopped run is retried after a wait and does not count as a
task failure. Completion records the reported outcome; it does
not independently verify the result.

For a human dependency, native sessions can return
`outcome: "waiting_on_user"`, the existing `interactionId`,
observed `requestVersion`, `orgId` and recipient `userId`. Structured
outcomes also require the exact `workItemId`, `workVersion`, `contractVersion`
and accepted `outcomeText` supplied in the brief. A wait cancels only the
Attempt, leaves Work open and retains the same request across runner restarts.
It creates no new question. Missing, forbidden or partial response reads and
a still-open request keep the hold. A resolving answer, input or accepted
handoff from the exact human permits fresh admission and another assessment;
it grants no provider consent or permission. A declined handoff does not
release the hold. A cancelled, expired or otherwise closed request — or a
newer Work revision — releases the wait so the session re-checks the item and
asks a fresh question when it still needs a person.

Codex runs receive `--output-schema` and `-o` and return only a JSON object,
using `null` for fields that do not apply to the outcome. The runner reads
that Attempt's result file and validates the outcome and its Work contract.
A missing or invalid file fails the run with a reason, even if it landed a
commit. Other executors end their final answer with one `TEDIX_LANE_RESULT`
JSON line. Both formats use the Work, version, contract and accepted-outcome
fields supplied in the brief.
Use `outcome: "completed"` only when the entire accepted outcome happened.
Otherwise use `outcome: "incomplete"` with `remaining` explaining what is unmet.
A successful process exit or landed partial commit does not complete Work.
When the change is on main but its result could not be confirmed, for example
because a check failed or the deploy cannot be read, use
`outcome: "landed_unverified"` with `unverified` saying what is not confirmed.
The Attempt then settles as `landed_unverified` with its commits and is not
started again. Low and medium risk Work completes, and a later production
verification pass checks the live result. High and critical risk Work gets an
independent Check first. A `landed_unverified` result with no commit on `origin/main` fails.
Legacy results without that declaration remain open for verification.

When the run changed nothing because earlier commits on main already meet the
accepted outcome, add `existingCommits` (up to 10 full SHAs of those commits).
The runner checks that each one is on `origin/main` and that the run's checkout
has no commit or edit of its own. When those commits are already deployed (or no
deploy is owed) and the run submits live verification evidence on the same
Attempt (`work submit-evidence <id> --claim-key verification --evidence-kind
test_report --evidence <uri>`) and cites it in `evidenceRefs`, `outcome:
"completed"` settles as `succeeded` directly with `existing_commits` settlement
and completes the task without a redundant verify-only round. When deployment or
Attempt verification evidence is still missing, use `outcome:
"landed_unverified"` (and a `completed` claim without deployment or Attempt
verification evidence is downgraded to `landed_unverified`). If any cited commit is not on
`origin/main`, or the checkout has its own changes, the run fails as before.

For a Devin run, a passing network or server fault while its result note is
saved to the task no longer fails the run. The reads are retried, and if the
note still cannot be confirmed the runner settles from the session's own
result, waiting for the server to be reachable instead of starting the session
again. A refusal, such as a denied permission, still fails the run.

When nothing can be done before a known date, for example a measurement that
has to run for three days first, use `outcome: "deferred"` with `reason`
and `notBefore` (an ISO-8601 UTC time). The runner sets that time as the task's
start date and leaves a comment with the reason. Tedix does not offer a task to
any runner before its start date, and `tedix work readiness <id>` reports
`not_before` with the date until then. A person sets or removes the date with
`tedix work not-before <id> <time|clear>`, for example
`tedix work not-before <id> 2026-12-01`.

For an already satisfied CI recovery, use `outcome: "already_satisfied"` with
`ciApprovalId`, the full existing fix `commitSha`, `runId`, `workflowName`,
`minimumCommit` and `rootCause`. GitHub CLI read access to the checkout's
origin is required. Keep `outcomeText` equal to the accepted outcome.

The owner adds `ci:recovery` to Work's required admission authorities through
the normal specification workflow before dispatch. An independent designated
approver approves an `admission` proposal for that exact Work version and
authority. The immutable `proposal.ciRecovery` object contains:

- `contractVersion` and `outcomeText`, matching the accepted contract;
- `repository`, `workflowId`, `workflowName` (the workflow display name),
  and `workflowPath` (for example `.github/workflows/full-suite-hourly.yml`);
- `runId`, `runAttempt`, `runName` (the REST run's `name`), `runCommitSha`,
  and `event` (`schedule` or `workflow_dispatch`);
- `minimumCommit` (a full SHA) and `requiredJobs` (the exact full-suite test
  job names that must each complete successfully).

The declaration cites that proposal as `ciApprovalId`; its workflow, run and
minimum commit must match. The runner reads the approved server receipt,
checks both GitHub naming fields separately and checks the authorized attempt's
jobs across every page. A push gate cannot qualify. The authorized run must be
the latest full run across scheduled and manually requested runs; a newer push
gate does not displace it. Both the fix and minimum commit must be ancestors
of the successful run, whose commit must be on `origin/main`.
Settlement records `verified_existing` evidence and the approval ID rather
than claiming the old fix as a new commit. Work and the original live Attempt
are rechecked before settlement; completion uses the existing recovery fences.
Unavailable proof stays retained. Ordinary coding success requires
landed commits, the declared completed skill revision, or an installed
runtime app revision. A `completed` result may cite an existing fix with
`commitSha`. For a commit that predates the session's base, the runner verifies
it is on `origin/main`, has exactly one matching `Work-Item` and `Agent-Session`
trailer, and belongs to a unique admitted Attempt interval for the same Work
revision. The original Attempt must be current or terminal (failed, expired,
succeeded or cancelled). Settlement preserves that original custody and
rechecks the current Work contract and live Attempt. This source proof does not
establish deployment or live acceptance; the entire accepted outcome must still
have happened.
For runtime apps, set Work's `metadata.artifactKind` to
`runtime_app_revision` and `metadata.artifactRuntimeApp` to
`{workspaceId, gadgetId, revision, revisionId}` before dispatch. All IDs must be
UUIDs and `revision` a positive integer. The session submits `runtime_app_revision`
evidence for its held Attempt using
`tedix://workspaces/<workspaceId>/gadgets/<gadgetId>/revisions/<revisionId>`.
The runner reads the active app and its current code through discovered,
authorized tools in the selected organization. Workspace, gadget, revision
number and revision ID must match. Historical code alone does not prove an
installed app. Unavailable proof sources defer settlement; a complete ledger
without matching evidence or a mismatched installed revision fails proof.
Settlement retains revision metadata and the evidence reference, without tenant
source or an invented commit. Existing app Work stays with its owning runner.
For Work delivered as an unpushed local branch, set `metadata.artifactKind` to
`local_branch` and `metadata.artifactLocalBranch` to `{branch, baseCommit}`
before dispatch; `baseCommit` is a full SHA. The session declares the branch tip as
`commitSha` and submits `test_report` evidence for its held Attempt. The
runner verifies that the branch and the clean retained checkout are at that
commit, that it descends from `baseCommit`, that each new commit has exactly one
matching `Work-Item` and `Agent-Session` trailer within an admitted Attempt
interval, and that the evidence exists. Settlement records `local_branch`
metadata with no `--commit`; nothing is pushed. An unreadable evidence ledger
defers settlement; any failed check fails proof. Without this setting, landed
commits are still required.
Devin's structured Work delivery remains separate; these lines must be carried in
its delivered note and do not replace its success/failure envelope.

A runner starts every ready Work Item it may take; there is no slot count.
Leases, claims and per-item receipts keep each Work Item to one run. One
runner per organization and executor runs on a machine; retained live
process groups keep their Work after restart. Completed
receipts remain fenced. A run that fails before admission is tried again after
one minute, doubling up to an hour; a refused admission after 10 minutes, doubling
up to an hour. After a failed or expired Attempt, Tedix waits 5 minutes, then 20,
then 60 when the same cause repeats. When a Work revision uses up its task failures (two,
unless the Work sets a maximum), low and medium risk Work gets one more run.
After that, its owner is asked whether to allow another. The accountable owner, or
an organization owner or admin, can also allow it from the CLI. Name the latest
failed Attempt, the current Work revision and a reason:

```bash
tedix work attempt-grant <id> --input '{"attemptId":"<failed-attempt-id>","expectedWorkItemVersion":<version>,"reason":"<why>"}'
```

`tedix work attempts <id> --json` returns the full Attempt IDs, and
`tedix work show <id> --json` returns the revision as `version`. Without
`attemptId` the command raises the shared run limit instead; see
`tedix work attempt-grant --help`.

Before retrying, complete canonical Attempt history and current
readiness must exclude a live Attempt or a completed result for that revision.
Unknown or truncated history holds admission; lease expiry alone cannot retire
an Attempt. Failed
settlements retry after one minute, then every two minutes, and check the exact
server Attempt before writing again.

When a runner stops starting a Work revision until a person changes the Work
(someone stopped the run, a result is already recorded for that revision,
the task deadline or purpose window lapsed, or Tedix refused to complete a
finished run), it records that on the Work Item: dispatch
state `held` with a one-line reason and the last failure note. Tedix lists the
task under Stuck with that reason, stops offering it to runners, and the runner
sends one request to the task's accountable owner (the signed-in operator when
the owner is not a person). Editing the task makes it ready again and closes the
request. The runner uses the operator's login for this, which needs an owner or
admin role.

A runner holds a task for its accountable owner only when the task itself says
so: its kind is `finance`, `outbound` or `legal`, its risk is `critical`, or
whoever created it set `metadata.needsOwner` (`true` or a short reason, for
example `"deletes customer data"`). Words in the title or description never
hold a task. The skip reason starts with `Needs the owner:` and says which field
caused it; the owner gets one request with Allow, No and Later. Allow posts a
comment that starts with `Delegation: <executor>` (for example
`Delegation: codex`); the owner can also write that comment by hand. It names no
version, so editing the task does not undo it. A task with no person as its
accountable owner must first get one. Sign-in, consent, MFA and secrets stay
with the person in every case, and protected tool calls are still checked when
the agent makes them.

Use `tedix runner serve --install` with your runner options to register a duty.
On macOS the Tedix app runs the host agent. Without the app, use
`tedix host-agent install` to run it at login. Keep the repository outside
Documents, Desktop and Downloads so background processes can read it.
Use `tedix host-agent runners` to check the duty and its log.

The runner uses `work list`, `work get`, `work attempts`, and `work events`
with `--input <json>` to read full native records. Use `work edit <id> --input
<json>` for changes such as reassigning or holding Work. `work start` and `work settle`
accept `--input '{"metadata":{...}}'` for bounded execution receipts, while their
normal identity and Attempt fences remain mandatory.
`work runner-health-list` reads the current organization-scoped reports;
`runner-health-record --input <json>` is the host agent's reporting path.
`work runner-rules` reads the rules every runner inherits from the installation.
A runner gives each run those rules, followed by the organization's own rules
skill when `runner serve --rules <skill>` names one that is active. A named skill
that is missing or archived is reported in the runner's log and health report,
and runs go on with the inherited rules. Without the inherited rules the runner
admits no Work and says so.

### Controlled remote email jobs

`tedix runner remote-job send|receive|inspect --input <file> -w <profile> --organization <org>`
runs one explicit Instinct email pass under the caller's existing admitted
Attempt. It never starts, heartbeats or settles an Attempt. `runner serve`
continues to dispatch local executors; it does not poll these remote jobs.

The private JSON input contains `scope`, `job`, `memberId` and `tediId`.
`scope` names `workspace`, `organization`, `organizationId`, `workItemId`,
`attemptId`, `executorId`, `agentSession`, `externalAgent`, `senderUserId` and
an HTTPS `workUrl`. Use the current admitted executor and Attempt, with the
matching `TEDIX_AGENT_SESSION` and `TEDIX_EXTERNAL_AGENT` environment values.
`job` contains the same organization, Work, Attempt and sender IDs, plus
`jobId` (a UUID retained across passes), `adapter: "instinct-email"`,
`recipient` (the explicitly authorized member test mailbox) and `brief`.
`memberId` identifies that active external-agent organization member; `tediId`
identifies the sending and receiving tedi mailbox. The member must represent
the human Work owner. Keep real IDs and mailbox addresses out of source.

Send records intent in Work evidence before calling the mail provider and
requires a confirmed provider receipt. The email asks for separate JSON
heartbeat and result replies in the same thread. Receive reads that exact
thread without marking mail read, requires the ingress's authenticated sender
trust and the member's exact email, and records correlated events in Work
evidence. Local files under the CLI configuration directory's `remote-jobs/`
are recovery buffers; the Work evidence ledger retains the result.

The command prints the current record as JSON. `sent` means the provider
accepted the message; it does not prove delivery or a result. No reply leaves
the record pending. A `sending` or `unknown` record, or an uncertain evidence
publication, requires reconciliation; repeating the command never resends the
job automatically. Keep its input and recovery record until reconciled.
Use `inspect` to search up to ten matching mailbox threads across all statuses,
without marking mail read or changing the job, its evidence or recovery record.
For an older job, keep its original envelope and set only `scope` to your current
admitted session and Attempt. Inspection requires matching original Work evidence
and the current owner/member binding. It returns the original job, inspecting
Attempt, local recovery snapshot, mailbox cursor and any exact outbound envelope
with a stored provider receipt. An empty search remains unknown; multiple receipts
are conflicting. A confirmed receipt proves provider acceptance only. Inspection
never authorizes a resend, consumes replies or resolves uncertain publications.
WhatsApp remains an explicit computer-use fallback, never an automatic resend
after an unknown email outcome. Cloud transports and ordered live proofs
remain separate requirements; this command does not configure them.

### Commit handoff (experimental)

A cloud session transfers one validated commit with one CLI invocation:

```sh
tedix commit-handoff submit <work-id> --to <receiver-principal-uuid> \
  --checks "validation commands and results" --commit HEAD \
  --workspace <profile> --organization <org>
```

The command exports a binary Git mail patch, records bounded base64 parts as
machine coordination interactions on Work, and publishes its SHA-256 manifest
as a handoff interaction last. Payloads target an external agent, never a user.
The maximum patch size is 3 MB. Reported validation remains a source claim;
the receiver runs the repository gates. No tedi run or public share link is
needed. Private temporary input files are removed after each native CLI call.

The Mac operator configures `~/.tedix/commit-handoffs.json` as an array of routes.
Each requires `workspace`, `organization`, `receiverId` (the external agent
principal UUID), `projectId`, `repository` (the exact origin URL), `session`
(an existing Codex chat UUID), and `cwd` (that chat's directory). The chat must
already have decision capture enabled and be bound to the same workspace,
organization and project. The host agent reads the explicitly configured
project's handoff audit and delivers only interactions addressed to that receiver,
once the Work is accepted and ready. Its owner login needs audit access.
Delivery receipts prove the chat received the request, not that Git pushed it.

The receiver obtains its own Work admission and isolated worktree, keeps its
Attempt alive, then runs `tedix commit-handoff apply <work-id> --to
<receiver-principal-uuid> --request <handoff-interaction-uuid> --repo <worktree>
--workspace <profile> --organization <org>`. It checks every byte and its
credential's exact Attempt before `git am -3`, preserves the author, adds a
digest trailer for retry detection, runs `bun run push`, and verifies the SHA
is on remote main. Gate failures and success receipts are Work comments.
The commands never start or settle an Attempt. Source Work stays accepted
until the receiver lands the commit; uploading alone does not satisfy its outcome.

Cloud startup hooks recognize `CLAUDE_CODE_REMOTE=true` or the explicit
`TEDIX_CLOUD_SESSION=1` marker and explain this boundary once at startup.

## Session credentials

The CLI keeps short-lived session tokens in private files under
`agent-session-tokens/`, including the token a runner gives each session.
Profiles use version 2 of `external-agents.json`. The CLI refuses to read or
overwrite an older store.

The oldest supported CLI is 0.45.0. If the CLI reports that a version 2 store is
required, stop the machine's runners and move its profiles with 0.45.449, the
last version that can do so:

```sh
tedix update 0.45.449 --force
tedix agent migrate-store
tedix update
```

## Harness history

`tedix harness traces <tedi>`, `evals <tedi>` and `versions <tedi>` list a
tedi's trace bundles, eval runs and harness versions, newest first (`--limit`,
`--json`). `tedix harness compare <tedi> <version>` shows which components
were added, removed or changed in that version against the tedi's active
version, or against `--base <version>`.

## Audit change records

`tedix audit changes` lists your organization's gateway change records (tool
calls through the gateway, allowed or refused), oldest first, for the last 30
days unless `--since`/`--until` say otherwise. Filter with `--resource`,
`--actor` and `--subject <work item id>`; page with `--cursor <n>` and add
`--json` for the full records. `tedix audit change <id>` prints one record from
the same range. Only an active owner or admin can read them; anyone else gets a
plain denial message.

## Model data residency

`tedix residency show` prints the selected organization's model data residency
setting. `tedix residency providers` lists the provider catalog and requires
platform admin access. Add `--json` to either command for structured output.

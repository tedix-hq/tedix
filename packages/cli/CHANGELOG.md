# Tedix CLI changelog

Notes for each CLI release, newest first, collected from `.changeset/` files.
See [CONTRIBUTING.md](../../CONTRIBUTING.md#releases) for how versions are chosen.

## 0.45.0 (2026-12-08)

### Minor Changes

- e9920cd: `tedix supervise` now installs new stable CLI releases by itself. Every 10 minutes it checks `downloads.tedix.dev/latest.json`. When the release is newer than the installed binary, it downloads, verifies and installs it the way `tedix update` does, and runners restart onto it while their running tasks continue. Homebrew installs and the Tedix app's copy are left to their own updaters. Set `TEDIX_AUTO_UPDATE=0` for the supervisor to keep updating by hand only.

### Patch Changes

- Publish the 0.44.5 and 0.44.6 changes, whose public builds were blocked by out-of-date tests.
- fbb1edd: Runners now read OpenCode's and Devin's own model lists. In a routing rule that lists OpenCode or Devin, each model the rule configures is also offered through every OpenCode provider or through Devin when that harness serves the model, with each provider's capacity reported separately. OpenCode receipts record the provider, so Clef keeps each provider's track record apart.
- d88ffb8: Keep scheduled dispatcher passes admitting other work when a retained approval wait refers to an unstarted agent session or an individual Work read fails.

## 0.44.6 (2026-12-08)

### Patch Changes

- Publish the 0.44.5 changes, whose public build was blocked by two routing pause tests.
- 03d6302: `tedix lane serve` now clears Git's record of a run checkout whose folder an agent deleted itself. Before, the dispatcher's lock kept these records forever, and they piled up in the runner repository.

## 0.44.5 (2026-12-08)

### Patch Changes

- Clef and Jev use the organization's routing profile. Set `routeOffer: "all"` to let Clef pick from every eligible route. The default, `shadow`, uses the matching rule's routes and records which route Clef would have picked from the full set.
- Clef records when it tries an eligible route on routine Work so the nightly routing update can learn from the result. The routing mode and runner policy limit how often Clef does this.
- A thread-host model can run through each configured provider that offers it. Providers track failures and pause independently, so one provider reaching its limit leaves other providers available. Routing records name the harness, provider instance, and model, even when provider capacity is unknown.
- If no stronger setting is likely to finish important or critical Work, the runner tries a run with a second agent's check, then tries splitting the Work into smaller items. Both steps skip settings that already failed on the same Work. The runner groups owner requests from the same pass and records the steps it used or skipped.
- If reassignment is refused, the runner asks Clef for a route on the assigned tool in the same pass. When Clef and Jev return no route, the runner tries stronger eligible settings and waits longer between retries if no route is available. Browser Work requires a browser-capable route.
- Runners post one routing hold note per Work revision, even when several runners hit the same hold. `tedix work comment` accepts `--idempotency-key <key>` so repeated writes can reuse the first comment.
- Each Attempt links to the Clef or Jev decision that selected its route.

## 0.44.4 (2026-12-08)

### Patch Changes

- When a provider fails, the runner moves the Work to another eligible route in the same pass instead of keeping the failed route's model.
- Includes the 0.44.3 changes below, which were never published because its release checks failed.

## 0.44.3 (2026-12-08)

### Patch Changes

- Routing no longer falls back to the fixed rules. When Clef can't pick from the eligible routes, the runner asks Jev; an answer outside the offered routes is asked again once, and if there is still no eligible pick the Work waits for the next pass.
- New runs are held only when free memory is under the floor (5 GiB by default) or macOS reports critical memory pressure. CPU load and warning-level pressure no longer hold runs.

## 0.44.2 (2026-12-08)

### Patch Changes

- Publish the 0.44.0 and 0.44.1 changes, whose managed publish was blocked by a test that placed approved folders under the runner's .tedix temporary folder.
- 647d5e0: Retry Work after provider and runner failures without spending its task retry allowance. A provider refusal releases the Attempt so the runner can pick an eligible route again.

## 0.44.1 (2026-12-08)

### Patch Changes

- Publish the 0.44.0 changes, whose release build was blocked by a test that expected Mac disk accounting on the Linux build machine.

## 0.44.0 (2026-12-08)

### Minor Changes

- dd3f064: The X-API-Key agent login is gone. `tedix agent start` now signs agents in only with their own machine identity. On upgrade the CLI removes profiles in `~/.tedix/external-agents.json` that hold only a stored API key and have no machine identity; the next `tedix agent start` on that machine enrolls a new identity from your signed-in terminal. `tedix agent status --json` reports `credentialKind` as `aih_m2m` or `session_only`.

### Patch Changes

- 512d7f5: Clef can choose the executor and provider/model together using current quota and recent provider failures. Repeated fast failures temporarily pause providers without a usage reading, even when routing falls back to provider balance. A mid-run quota refusal asks for a new choice without spending a Work retry.
- e59f068: Allow a machine wake to reach the configured thread-host dispatcher.
- 6bd295e: Reassign eligible Work to its fallback executor before starting a new Attempt. Pinned Work and Work awaiting approval stay queued with the reason shown by the runner.
- afaae92: Show an invalid runner receipt as a blocker for the affected Work and keep starting unrelated Work.
- 29d8c38: Keep scanning for eligible Work when a deferred Work item's retained agent session is missing. Preserve its receipt and recheck it on the existing schedule.
- 8a67dac: Skip Auto Work that needs capabilities the available runners lack, and let the chosen runner admit eligible Work in the same poll. Retry previously refused Auto assignments after checking fresh candidates.
- de52f6a: Let a tedi edit files in named folders approved on the machine and push a specific commit to a branch after workspace chat approval.
- 6543983: Ask independent Checks for a verdict on the exact delivery version and reject generic completion with instructions for returning a verdict.
- 008e861: Make `tedix storage clean --dry-run` report log rotation without moving or deleting logs.
- 2f57908: A provider that reports an exhausted quota (for example "weekly usage quota has been exhausted") now goes into backoff on its own, its Work restarts on another provider without using an attempt, and the limit message is no longer recorded as the Work's result. Providers without a usage reading no longer outrank providers with known headroom. A quota refusal no longer uses a Work retry or its retry delay, waits until the reset time the provider states, and its reply stays in the lane log instead of the Work result. Provider balance prefers a route with a usage reading and room left over an unmeasured one.
- e7268d6: Reclaim settled runs during background cleanup and remove abandoned staging worktrees after saving recoverable work.
- 661e0ae: Schedule automatic cleanup from the time a run settles. Verify restore bundles before worktree removal, prune expired restore files, and cap runner logs without moving active writers to a backup. Report shared APFS extents once and estimate cleanup from allocated blocks.
- fb9d3df: Lanes no longer retry idle reassignment of Work that must stay on its assigned tool until its revision changes, and list accepted Work that has no executor.
- 6ba2b8f: Stop asking again each minute to move Work the server already refused to reassign; lanes wait an hour per Work revision.
- 315a887: Keep the current tedi run's structured result when shortening its reply and distinguish missing declarations from unreadable ones during settlement.

## 0.43.13 (2026-12-05)

### Patch Changes

- Publish 0.43.10–0.43.12 changes, whose release builds were blocked by a test that ran Bun from the runner settings folder.

## 0.43.12 (2026-12-05)

### Patch Changes

- 9ba04de: Remember the working folder for Mac commands in a chat and return a local log path when the output is too long to show in full.
- dc8b35b: Let tedis apply a multi-file patch, find files by name, and read image previews from a Mac.
- bb0aad2: A Claude Code or other harness session now uses the machine identity already approved for a second organization instead of asking the owner for another one.

## 0.43.11 (2026-12-05)

### Patch Changes

- Publish the runner-headroom hold from 0.43.10, whose release build was blocked by tests that read the build machine's free disk and load.

## 0.43.10 (2026-12-05)

### Patch Changes

- 549c47f: Reconsider Clef's route after a routine Work attempt fails, and keep the one-step escalation out of exploration.
- 2fbf36e: Keep objective details in the Work prompt hook and preserve existing session-analysis content when the gateway defaults to compact Work reads.
- 06999b1: Report when a saved sign-in is expiring or needs attention, and let the Tedix desktop app reconnect the same CLI profile.
- 9e84132: Read dispatcher rules through the native skill tool and reuse the cached rules while the active skill revision stays the same.
- 2f56fd3: Recover dispatcher fetches that fail with unresolved Git deltas by fetching a full pack into the shared repository.
- bd87517: Use the admitted contract version when a lane result leaves it out, and report missing fence values without crashing.
- 191a381: Let tedis read output from a running Mac command and stop the command with its process group.
- f02dea6: Keep deferred Work out of Mac runner preparation until Tedix reports it ready, and resume it without waiting for the local retry deadline.
- 91b619f: Pick up queued machine tool calls when the Mac responds or wakes.
- 1623cb8: Use `tedix work epics` and `epic-*` in place of `case-*`. For scripts that used `dispatch-*`, use `work list`, `get`, `attempts`, `events`, or `edit` with the same `--input` JSON. The old names no longer run.
- b8b6fd7: Route Work and Checks to another eligible executor while a runner is waiting for identity approval. Show the approval wait once in dispatcher health and resume enrollment separately from Work preparation.
- c63afd1: Hold new runner starts when the Mac's one-minute load reaches twice its CPU core count or free disk drops below 150 GB. Apply the configured thread-host run cap before creating another hosted thread.
- df074b2: Report model-specific plan windows on Usage and retain native Claude cache durations, thinking and server tool counts.
- 8e342ba: Use consistent workspace and organization selection across CLI commands and show the same guidance when a target cannot be resolved.
- 1b6356a: Use the current aggregate MCP tool names when listing a tedi's Work Items and reading replies from tedi turns.

## 0.43.9 (2026-12-05)

### Patch Changes

- 93b571e: Accept multiple evidence entries in independent Check verdicts so the runner can record the verdict on the first try.
- 3fa2af5: Read all pages of a Work Item’s Attempt history when verifying who landed a commit, so long histories no longer stall settlement.
- 5d5a980: Reuse the pending owner approval when a runner with a stored key starts again. After approval, the next start saves the runner’s M2M credential.

## 0.43.8 (2026-12-05)

### Patch Changes

- 53d742b: Run `tedix agent start` from the signed-in owner's terminal to move a stored API-key runner to its own machine credential while keeping its agent identity.

## 0.43.7 (2026-12-05)

### Patch Changes

- 18c7d46: Runners no longer reject their own thread-host run while the host is still recording it. A newer run on the same thread still stops the Attempt.
- 1b4ac92: Runner agents handle test and proof steps themselves through an authorized browser or computer use, instead of asking the Work owner to do them.
- ae51be4: Organization owners and admins can complete checked Work with `tedix work complete <id> --note`. Runners follow the organization's check routing preference.
- 9e9db24: The runner policy accepts `checks.ownerOnly`: Work that needs one of the listed authorities stays with its owner to complete.
- baa4cc7: Settlement reports an invalid independent Check result, and accepts a passing verdict that has no findings.
- 3839c46: Check agents say in `missing` what they lack, including time for data to build up. The Work owner decides when the check runs again.
- 3ebad97: `tedix work edit <id> --executor <exec>` assigns an executor to accepted Work.
- bee1058: Work checkpoints stay readable when the inbox cursor points past a malformed stored request.
- 53452ec: Sign-in renewal waits during macOS dark wake or while the sign-in server is unreachable. A renewal that never connects keeps the refresh token usable, so it can retry without a new sign-in.
- c3da897: Runners report hourly lane throughput and awake time to Tedix, so teams can see recent activity per machine.
- d0be9c5: Hosted Claude run costs are still estimated from the launch token rate when final quota pricing is missing, including runs that outlast the quota reading or cross a reset.
- c2d6a6f: Hosted Claude run costs can be estimated from a recent launch quota and its token history when the final quota is missing.
- 90f97f3: Runners report provider quota readings for subscription runs, so Tedix can split the measured plan cost across native and hosted runs.
- 6db6bf8: Runners estimate interactive and runner subscription use over the past seven days, and use a reliable estimate to set the weekly reserve between 10% and 15%. When the estimate is uncertain, the configured reserve stays.
- 324b5da: Runners report the seven-day subscription estimates even when the weekly reserve is set to 0%.
- 2356bee: Routes paid for by startup credits are paced by the remaining balance, expiry date and recent Attempt costs. Routes over pace or with expired or used-up credits are skipped.
- df4f948: Signed `tedix poppy call` requests can use an issuer access token from `TEDIX_POPPY_ACCESS_TOKEN`. The receiving service checks the granted scope.

## 0.43.6 (2026-12-04)

### Patch Changes

- 452b052: Runners no longer keep picking Work that cannot start yet, such as finished Work waiting for its check or Work out of retries. They recheck a missing capability before opening a new session, so ready Work starts instead of waiting behind refusals.
- 77f4d2c: If the supervisor's status file is damaged, the supervisor sets it aside, logs why once, and writes a fresh one.
- 99bd974: The Attempt summary shows the independent Check's actual verdict and any evidence it was missing.
- c839786: Cost estimates for hosted Claude runs use the plan's token usage, and hosted OpenCode runs use the configured Azure rates.

## 0.43.5 (2026-12-04)

### Patch Changes

- c408778: Runners give each subscription a starting weekly allowance, shrink the owner's reserve as the weekly reset approaches, and use recent usage to pick a lower effort or another provider. Runner policy can set a different minimum remaining allowance for each runner.
- e08a018: When a provider's weekly allowance is forecast to run low, Clef can be offered that provider's configured lower tier. Model requirements set on Work and allowance floors still apply.
- 54f8063: Runner cost estimates use the account-wide weekly allowance when the thread host also reports weekly limits for specific models.

## 0.43.4 (2026-12-03)

0.43.3 was tagged but not published on its own; everything listed under it ships in this release.

### Patch Changes

- `tedix work decide-review` now reaches the server instead of being refused as an unreviewed endpoint.

## 0.43.3 (2026-12-03)

### Patch Changes

- b50453a, 94d07b2: Runners read how much of each subscription is left from the provider itself (the thread host, a provider usage endpoint, or Claude Code's rate-limit events) and keep that reading with each Attempt. Cost estimates now include cached tokens and per-request usage from OpenCode.
- 4016083: A runner that restarts no longer sends a finished agent turn again.
- 236e440: If another runner moves Work to a different tool while it is being prepared, the runner stops and leaves it for that tool instead of recording a failure.
- ecb7ee6, f5ce396: Stalled OpenCode tasks are detected correctly on OpenCode 1.19, and an unfinished OpenCode turn is never treated as safe to retry.
- 755de59: Devin runs accept follow-up messages as more turns in the same session and Attempt.
- 45b79cf: `tedix mcp call` keeps the client capabilities you pass in `_meta` instead of replacing them with the CLI's defaults.
- 2f285cc: The owner of Work whose Check failed after a rethink can close it with a reason, or ask for another independent Check, with `tedix work decide-review`.

## 0.43.2 (2026-12-03)

### Patch Changes

- 283bc21, 6d5a0f7: Weekly allowance pacing in `lane serve` is steadier. An expired usage window no longer blocks a provider that is on pace, and no longer hides a hard spending cap. Short usage windows and short status warnings no longer count as weekly use, and a monthly limit no longer hides a weekly allowance near its reset. Pacing stays on until the reset for both saved totals and reported windows. Other active limits and provider refusals are checked separately.
- 2b57706: Codex and Claude Code runner costs are now estimated from each Attempt's share of the tokens used in the local subscription window.
- 604d1af: When a run fails, `lane serve` writes a `run-failed` event to the dispatcher log before the `settled` event. It names the failure category, the step and the settlement note, so the cause of a fast failure shows in the log as well as on the Work.
- 41a8558: Cleaning up finished Work now checks that its commits are on the remote `main` without updating the shared `origin/main` ref, so cleanup can run while a runner is fetching into that ref.

## 0.43.1 (2026-12-03)

### Patch Changes

- c0e8459: Fix every Codex runner failing at the start of a turn on 0.43.0 with "Invalid schema for response_format 'codex_output_schema'". A blocked capability's optional note is now listed as required and nullable in the Codex output schema, as OpenAI structured output demands, and a null note is dropped before the result is read.
- fb2334a (already in the 0.43.0 build; its note landed after that cut): `lane serve` no longer relaunches a run whose result Tedix refuses. Before, when the server refused a declared result (`NOT_READY`), or the live Work contract differed from the result at the same Work version, the runner kept the result until the Attempt's lease ran out. The expired Attempt then relaunched the same session, which returned the same result again. Now the Attempt settles failed with the refusal in its note and the `settlement-refused` log event, and a contract mismatch names each differing field.

## 0.43.0 (2026-12-03)

### Minor Changes

- 117dad8: Add `tedix setup agents --thread-host` and `tedix setup agents sync-opencode` for zero-terminal thread-host MCP configuration, password manager CLI readiness and OpenCode secret-reference injection, semver compatibility with automatic project registration in the native integration with T3 Code, and organization-shared `coordinated` and `rules` supervision defaults in `lane serve`.
- 1d2c7c3: Pace Codex and Claude weekly allowances across the week: routing skips an agent that has used more than its paced share, logs why, and keeps a reserve set per executor or thread host provider with `paceReservePercent` (45% by default for Codex, Claude Code and `claudeAgent`). An agent that is on pace is no longer cut off by the flat `nearLimitPercent`, pacing stays on through the final day of the week, and `lane serve` reports each thread host provider's pace so Agents & models shows whether it is on track or ahead.

### Patch Changes

- 5d23ed9: Keep blocked runner results readable when capability notes contain emoji or unsupported characters.
- acdc2d5: `lane serve` no longer fails a finished run whose result declaration names the right Work Item but echoes a different Work version, contract version or outcome text. It settles with the admitted values and records a warning that names each drifted field (expected and received). A result naming another Work Item still fails, and the failure now says which field differed. Check briefs for Codex runners ask for unrelated result fields to be null.
- e9fe03d: Fix `tedix lane run -- codex` and `-- claude` rejecting a single executable override before the adapter starts.
- 1c6924b: Keep a held Work Item in the runner's readiness report when its hold reason only changes a measured number, such as available memory sampled on each pass.
- fd19e69: A runner that restarts right after a Codex, Claude Code, OpenCode or Cursor turn finished now replays that turn's stored result instead of sending the brief again.
- 06c385d: Accept a blocked runner result whose missing capability name contains punctuation such as slashes, brackets or long dashes. The runner folds those characters into spaces instead of rejecting the whole result, and explains how to name a capability that has no letters or digits. The original wording is kept in the blocker's note and shown in the waiting message, and a name with no letters or digits is recorded as "unnamed capability" instead of failing the run.
- 9872fed: OpenCode and Cursor lanes now run over ACP (`opencode acp` and Cursor's `agent acp`) through the same adapter as Devin and Antigravity. Each lane keeps one agent process for its turns, answers permission requests by the route's permission mode, and after a runner restart never sends a delivered brief again. These lanes need an OpenCode or Cursor CLI that provides `acp`.
- 3abb811: When the session exchange answers that it is rate limited, the CLI now waits for the next minute window (with jitter) and retries the same session instead of failing at once. Dispatchers renew thread-host credentials with two minutes left so a renewal that has to wait still finishes before the credential expires.
- db75184: Report invalidated refresh credentials in `tedix auth status` and route `tedix lane routing` and `tedix setup agents sync-opencode` across both shared Connect and direct organization profiles.
- 7c2b5d7: Keep agent setup timeouts on one bounded retry schedule across Codex, Claude Code, Antigravity, OpenCode and Devin without putting the agent into preparation backoff, including Devin CLI version and session-list checks and runner restart re-attachment.
- d27cd13: Keep thread-host Work running when its title is longer than 120 characters. The session status label is shortened to fit, and a rejected status report no longer leaves a resumed turn unconfirmed.

## 0.42.8 (2026-12-02)

0.42.7 and 0.42.6 were tagged but not published on their own; everything listed under them ships in this release.

## 0.42.7 (2026-12-02)

0.42.6 was tagged but not published on its own; everything listed under it ships in this release.

### Patch Changes

- `tedix lane run` for Codex and Claude Code always runs through the agent adapter; `--` may name only the executable, not a `codex exec` or `claude -p` command line.
- `work create`, `work accept` and `work list` accept `--executor local:tedi`, so Work can go to the tedi on a local runner instead of the cloud tedi.
- The runner no longer counts an idle helper process, such as a local MCP server that wakes briefly each second, as a sign that a silent agent turn is still working.
- Returning from the browser sign-in accepts the default read-only connection permission.

## 0.42.6 (2026-12-02)

### Patch Changes

- Runner Attempts carry their price and estimated spend on heartbeats and closeout, with tool call counts and token usage, so budgets settle on what a run actually cost. Subscription runners measure their share against the matching 5-hour or weekly quota window.
- Codex, Claude Code, OpenCode, Cursor and thread-host runs go through the shared agent adapter. Turns reattach after a runner restart, an urgent follow-up can stop a running turn, and a submitted thread-host turn is recovered from its receipt. `tedix lane run` starts a built-in Codex or Claude Code session when no command follows `--`, and needs an executable after `--` for OpenCode and Cursor.
- The runner warns when an agent stays silent with nothing open, and stops the turn after a longer quiet period only when its activity checks agree.
- Thread-host runs that finish without a final message settle from the commit evidence in the checkout instead of resuming.
- A run a tedi started that ends on a question stays live until the answer, a follow-up or a stop arrives, and a tedi follow-up resumes with its original request after a runner restart.
- Renewing a session credential no longer waits on a machine-wide lock.

## 0.42.5 (2026-12-02)

### Patch Changes

- The local agent store stays small. Sessions nobody opened or renewed for 12 hours are removed with their cached credentials, and renewing a credential no longer rewrites the shared store, so credential exchanges no longer wait behind other runners. To reopen a removed session, run `tedix agent start` with the same Agent-Session key.
- Runner health reports include each thread-host provider's live status, remaining allowance, back-off and models, so Tedix OS can show them in Settings > Routing.
- Runner results for Work that uses its title as the outcome settle correctly, and Claude Code runs can leave a question open for the owner without the Attempt expiring and starting again.
- `tedix orgs` and login verification read organization memberships correctly through the Connect gateway.

## 0.42.4 (2026-12-02)

### Patch Changes

- A runner can start a fresh agent session when the agent can neither resume nor reload one, and records the new session before the agent receives its task.
- When Tedix rejects an access token, the CLI tries one background refresh even if the token has not expired. If the refreshed sign-in is still rejected, run `tedix login` again.
- A machine run slot is released as soon as a run ends, so the same Work can retry without restarting the runner. Timeout errors name the machine slot lock.

## 0.42.3 (2026-12-02)

0.42.2 was tagged but not published on its own; everything listed under it ships in this release.

### Patch Changes

- Clef now chooses the starting tier as well as the model for Work, so unlabeled Work can start on a lighter or stronger model. Labels decide the tier only when Clef does not pick, and a failed Attempt still moves up one tier. A tool's model menu can list up to 48 choices, and one model can appear at two tiers with different effort.

## 0.42.2 (2026-12-02)

### Patch Changes

- Runner threads on a thread host start with full access, so a run no longer stops on an approval prompt that nobody is there to answer.
- A run whose machine slot could not be released on a busy machine no longer blocks its own next try; the release is retried until it succeeds.
- When an agent's setup times out on a busy machine, the runner tries it again after a short pause instead of treating the agent as broken for every other task.
- Thread-host runs retry a read that fails because the thread host's database is busy, instead of ending the run.
- An idle lane run checks for messages and Changes requests every 15 seconds, so a viewer's Changes request is answered within 30 seconds.
- An independent check that finds a landed result not yet deployed waits for Ship to deploy that commit and runs again, instead of failing.
- A tedi runner no longer tries to take idle Work from other tools, and failover no longer picks a tedi as the new tool.
- Antigravity and Devin turns run through one shared ACP client that keeps each session open for follow-up turns and cancels cleanly.
- Tedi turn requests keep stable IDs across runner restarts, and Cursor chats are prepared without blocking the runner.
- Runner identities record the scopes they were actually granted, so `tedix agent status` matches what the organization allows.
- Sessions shows a managed local thread as soon as its Work turn starts.
- Thread-host, Antigravity and Cursor runs report per-turn token usage and tool counts and enforce turn and cost limits; `tedix lane import --executor antigravity` is supported, with a local OpenTelemetry collector for lane telemetry.
- The CLI login page uses the shared Tedix colours.

## 0.42.1 (2026-12-02)

0.42.0 was tagged but not published on its own; everything listed under it ships in this release.

### Patch Changes

- A local runner keeps the same identity when the Mac's hostname or network changes, so moving to another Wi-Fi no longer asks for a new runner approval. When an approval is needed, the message names the organization that must approve it.
- Usage-limit and retry messages show the full UTC date and time.
- Landed results that still need verification go to the independent Work Check.
- A machine run slot is released for a finished Attempt even when its old process ID has been reused.

## 0.42.0 (2026-12-02)

### Minor Changes

- Connect Antigravity from Settings > Agents or `tedix setup agents --antigravity`, and run local runners with `--executor antigravity`. They use a Gemini model by default.
- Runners pick a tool and model for each item by verified success, importance and cost. High or urgent priority and high-risk Work gets only the strongest models. Routine Work moves up one level after a failed run.
- Cloud bootstrap keys are gone: `tedix agent mint` is removed, and `tedix agent start` no longer enrolls an agent from `TEDIX_AGENT_KEY`. Enroll from a signed-in owner's terminal instead. Agents with a stored API key or their own machine identity keep working. `tedix agent status --json` reports `credentialKind` as `aih_m2m`, `api_key` or `session_only`.

### Patch Changes

- Thread-host runners keep one connection to the thread host and follow each run as it reports status, instead of starting a command for every read. A slow or briefly unreachable thread host no longer ends a run; the runner keeps retrying and gives up only after 10 minutes without an answer.
- Runner policies can group thread-host routes by task difficulty. A runner tries healthy providers in the same group before moving up, and a failed run goes one group higher, with the earlier result passed to the next agent.
- All runners for one Mac account share one limit on parallel runs (10 unless set in `~/.tedix/machine-admission/settings.json`), and new runs wait while memory is low. `tedix lane routing` shows the count, the limit and any reason for waiting.
- Agents can report what blocks them, such as a person, an approval, other Work or a deploy, and they resume by themselves when that event happens.
- The runner installs a checkout's Bun dependencies before every run, for every tool, so checks and local runs can type-check and test straight away.
- A runner keeps its checkout when it loses contact and keeps its Attempt alive while a saved result waits to be settled. Extra fields in a result trigger a warning instead of a rejected result.
- A Check can name the exact result version it judged. Its brief asks it to mark problems that already existed, refer to earlier findings by id, and look only at what changed after the first round.
- `tedix work rules <id>` lists the organization's lessons from past incidents that apply to what the Work changed. Runner briefs ask agents and checks to apply them.
- Direct Devin Work with no model set runs on SWE-2.1 High. Organization runner menus can offer free models by task difficulty and paid Devin-hosted ones.
- With no saved runner policy, runners use the platform default; `tedix lane routing` and the runner log show which policy is in effect.
- Runner enrollment asks for a fresh approval when the saved request has expired, was rejected or is missing, and links to it in Tedix OS.
- Settled runs record their cost estimate when pricing and usage are known, and the routing mode with where it was set.
- Runners keep watching thread-host runs whose IDs contain encoded characters until they finish.
- Event push streams send the stored login, so Claude channels get notifications without falling back to polling. Pending Tedix OS answers reach their waiting sessions.
- Runner credentials move off the older companion file. `tedix agent migrate-store` finishes the move once every runner is on 0.42.0.

## 0.41.3 (2026-12-01)

### Patch Changes

- Runners check dependencies before routing an item and report an unchanged route only once, so a runner no longer spins on the same waiting items. Blocked items keep their reason and start by themselves once their dependency clears, and refusals during preparation are logged.
- Checks of deployed Work go to whichever coordinated runner is free, and the original Work stays open when its live check fails.
- `tedix channel` receives events as soon as the gateway sends them when it supports a live stream, and falls back to polling without losing events.
- Each runner's working folder is now kept per workspace, so the same tool installed for two workspaces of one organization runs side by side. Existing runs move to the new folder on the next start.

## 0.41.2 (2026-12-01)

0.41.1 was not published on its own; everything listed under it ships in this release.

### Patch Changes

- A runner whose pick is refused backs that item off and starts other ready work instead of retrying the same item, and runners prepare ready starts without a fixed limit of three at a time.
- OpenCode runs only use a model named in the runner configuration and never pass an effort setting the model doesn't offer. A provider with no route backs the tool off instead of failing the Work.
- A check assigned to its earlier tool keeps its configured model, so it no longer fails with a misleading "Thread host routes need model" error.

## 0.41.1 (2026-11-30)

### Patch Changes

- Runners spread Work across your tools by how much weekly allowance and prepaid credit each has left, pick a model by how hard the task is, and record why they chose it.
- Clef can choose the model and effort from the runner's allowed list, including Thread host providers, and each Attempt records the settings it used.
- Codex runs now report token totals, so cost estimates can be calculated.
- Runners delete a finished Attempt's checkout straight away instead of waiting for the disk to fill, keep any unpushed work in Git recovery refs, and log how much space was freed.
- Runners keep the organization's routing rules in `lane-routing.json`, so routing keeps working across restarts and short outages.
- Checks come with a how-to-verify playbook, can ask to run again later when they can't judge yet, and are no longer opened by default for medium-risk Work.
- Long Work comments and reports are kept in full in the Attempt's evidence; text over the limit is reported as a CLI error, not a failed run.
- Several runners sharing one sign-in no longer fail with a 409 when they renew their session at the same time.
- `work list --changed-since/--changed-until` filters by time, `work events --cursor` pages past the first 100 events, and Work rows show when they landed.
- The Tedix plugin uses the Stop handler each host supports: background wake-up in Claude Code and a synchronous wait in Codex.

## 0.41.0 (2026-11-30)

### Minor Changes

- Set a Work Item's review policy with `work create` or `work accept`, and see whether it is handed in for review in `work context`.
- Change a Work Item's title, description, done-when, risk or priority with `tedix work edit <id>`. Owners can change the done-when of accepted Work; `work accept` with a different done-when on accepted Work now refuses and points to `work edit`. `work comment <epic-id>` posts on an epic.

### Patch Changes

- Independent checks now return a verdict (pass, fail or cannot_judge) instead of a run outcome, so a review can complete the Work it checks.
- A runner that is the only one on the machine can review its own Work in a fresh session. Reviews still prefer a different model when one is available.
- The connection check now confirms that a fresh Claude Code or Codex session loads Tedix's code tool before it reports success.

## 0.40.0 (2026-11-30)

### Minor Changes

- Organization owners can save runner rules and the list of coding tools in Tedix. Every runner in the organization picks up a new version on its next check and shows when a machine uses its own local override instead.

### Patch Changes

- Add a coding tool to your runners through configuration. A configured tool can be listed, offered to Clef and run under the usual Work Attempt, without a new CLI release.
- Run a thread-host runner for each project: `tedix lane serve --executor thread-host --project <project id> --install`. Runners for different projects now work at the same time, and `tedix supervise runners` shows each runner's project.
- The desktop app signs in through the browser's organization picker and saves each organization's login under its own name, so one Mac can run lanes for several organizations.
- Enrolling a runner on the owner's own machine no longer waits for a person when the organization's Auto rule allows it. A failed preparation now reuses its thread-host thread instead of opening a new idle one on every retry.
- When Clef picks the coding tool, it follows the routing mode (Adaptive, Quality or Economy) set on the Work Item, its project or the organization, and says which mode it used.
- One usage-limit failure no longer pauses a runner for days. It waits for the provider's next reset (or about an hour), and a fresh reading with capacity left clears the pause.
- Each finished Attempt now records the tool, model and effort it ran with, so routing can learn from results.

## 0.39.2 (2026-11-30)

### Patch Changes

- Runners no longer skip work because of an old usage reading. A quota reading older than a few minutes is ignored, and when the first-choice tool is waiting out a limit, the task goes to the next tool in its rule instead of waiting.
- An OpenCode runner that has finished its task and is only waiting on background jobs now ends after five quiet minutes and records its result, instead of holding the task open.

## 0.39.1 (2026-11-29)

### Patch Changes

- This is the first public release to include the 0.39.0 changes below.

## 0.39.0 (2026-11-29)

### Minor Changes

- Run Work through a thread host that uses your own coding-agent subscriptions, starting with a native integration with T3 Code. The dispatcher picks a provider and model from each one's remaining quota, records the thread on the Attempt, recovers a thread after a lost message without starting a duplicate turn, and shows the thread host's health in runner status.

### Patch Changes

- Let managed coding agents run Tedix CLI commands under their admitted Agent-Session in the task's organization, without a separate sign-in.
- Honor an exact executor and model that an owner sets on a Work Item. The dispatcher routes it only to that executor and model, and admission refuses any other.
- Add `workModels` to the dispatcher routing settings to pin an exact model for a Work Item on a given executor.
- Answer a viewer's bounded "Changes" request from a running single-repository lane, limited to that run's own checkout.
- Wait for the shared source refresh when several checkouts are prepared at once, instead of failing on Git lock files.
- Back off longer after repeated OpenCode sign-in failures, up to one hour, and recognize revoked refresh tokens as sign-in problems.
- Ask non-Codex verifiers once to correct an invalid result declaration instead of failing the check.
- Wait for a Desktop or CLI release only when that app's own source changed.
- Keep a finished turn's result when reading follow-ups fails at the end of a turn, and retry the read later.
- Settle as "landed, not verified" when recovery finds landed commits without a valid result declaration, unless the Attempt clearly says the work is done.
- Check a Work Item's readiness before `tedix work handoff`, and give the receiving agent a bounded brief that lists what it includes and leaves out. A live Attempt's authority does not transfer.

## 0.38.5 (2026-11-28)

### Patch Changes

- Add `tedix agent enroll` so Desktop onboarding can enroll a runner before its first task. The command enrolls the machine for the selected organization and harness without opening an Agent-Session.
- Check that new Devin sessions use the configured model before they can take Work. If the model is unavailable, report the requested, observed, and available model IDs. Resumed sessions keep their model.
- Apply valid local routing changes before dispatching new Work. Active Attempts keep running and the dispatcher keeps its last valid settings if it cannot read the updated file.

## 0.38.4 (2026-11-28)

### Patch Changes

- Preserve landed commit evidence when an independent verifier returns malformed output. Record verifier protocol faults separately from failed acceptance checks, retry verification at most three rounds, and request implementation repair only after a valid report refutes the accepted outcome.
- Defer `not_before` Work Items before worktree or agent session preparation, avoid re-selecting the same item within a paginated sweep, and stop counting canonical `not_before` deferrals as runner admission errors in dispatcher health.
- Report masked live activity steps for OpenCode, Devin, and tedi runs, and persist runner machine/version metadata on admitted Attempts.
- Recover `tedix agent start` when a parked owner approval was already consumed: drop the dead request and park a fresh decision, and let a repeated aih_m2m enrollment rotate the once-only credential onto the same principal.
- Resume OpenCode sessions with the same model and start a fresh session in the retained checkout when the registered model or provider changes. Pause the runner on provider sign-in failures so the affected Work stays available for retry.
- Record runs waiting on a person as waiting instead of cancelled, and resume them after the request is resolved.
- Reconcile runner deployment verification for shared-package changes against certified Ship `ship-plan` receipts so unrelated surfaces do not block verification, while still waiting for every owed surface and failing closed when receipts are missing or inconclusive.
- Recover retained runner receipts after rejected proof, a deferral, or a stop before the agent turn when canonical Attempt history permits retry. Keep explicit cancellations, holds, pending proof, and live Attempts protected.
- Keep failed, cancelled and deferred runner Attempts failed when only an earlier Attempt's commits are on main; rewrite the outcome only for commits this Attempt landed beyond its base.
- Show coordinator hold reasons when requesting a runner start and count held Work separately in runner health.
- Keep isolated task admission errors out of runner health, retain their reasons in skipped tasks, and report shared sign-in and server faults with their start time.
- Include typed `retryAt` timestamps and total skipped-task counts in runner skip health reports while keeping skip reason text masked and stable.
- Settle the runner Attempt when the server refuses only the Work closeout, so an owner-only completion leaves one owner review instead of a ghost-running Attempt.
- Record bounded dispatcher read timings and correlation IDs to distinguish queue waits, HTTP response delays and local event-loop stalls without logging Work content or credentials.
- Wait for each target service or published desktop and CLI release to contain the landed commit before starting verification. Keep failed product health checks from falling back to Ship proof.
- Accept non-UUID Work event ids (such as migrated observation and outbound delivery event ids) in `tedix work events` output validation.

## 0.38.3 (2026-11-28)

### Patch Changes

- OpenCode runners resume interrupted Work after an upgrade and wait for a valid outcome before settling the Attempt.

## 0.38.2 (2026-11-28)

### Patch Changes

- OpenCode runners can use Vertex when another configured provider is missing its gateway token.

## 0.38.1 (2026-11-28)

### Patch Changes

- Work search and short IDs work with both versions of the API during the priority rollout. The status command shows the Work queue again.

## 0.38.0 (2026-11-28)

### Minor Changes

- Set Work priority with `work create --priority`, `work accept --priority`, or `work priority <id> <low|normal|high|urgent>`. Work lists and status show the priority. Runners take higher-priority ready items first and continue to respect holds.

### Patch Changes

- Tedix Connect sign-in opens the consent page even when the service advertises no scopes.
- Runners can resume Work with more than 100 previous Attempts. OpenCode pauses before taking Work if its configuration requires `CF_AI_GATEWAY_TOKEN` and the token is missing from both the environment and the Keychain.
- After a CLI version or model change, tedi runners replace the saved session and record the handoff before resuming Work.

## 0.37.30 (2026-11-27)

### Patch Changes

- `tedix poppy call --surface mcp` now reaches MCP servers that require clients to accept both JSON and streamed replies, instead of failing with HTTP 406.
- Includes everything listed under 0.37.29, which was tagged but never published because two CLI tests still treated Cursor as an unknown agent.

## 0.37.29 (2026-11-27)

### Patch Changes

- `tedix auth app-sign-in` signs the Tedix Mac app in with the command-line tool's own login, so one browser sign-in covers both.
- Cursor joins the connected agents: `tedix setup agents --cursor` writes the Tedix MCP server and lifecycle hooks into `~/.cursor`, so a Cursor session gets the Tedix tools, session context and status reporting, and `tedix lane serve --executor cursor` can run Work on it.
- Fair test routing: the lane router's new `explorationShare` setting (default 15%, 0 turns it off) sends a stable share of comparable low and medium risk tasks to a different eligible agent than the top pick, recorded as an exploration choice in the routing receipt and the task note, so every agent is measured on the same kinds of work. High and critical risk work and tasks pinned to one agent never explore.

## 0.37.28 (2026-11-26)

### Patch Changes

- `tedix orgs` works again, and so does a runner setting itself up in a second organization. Both read the gateway's current tool search answer instead of failing with "Your gateway does not expose an authorized organization list".

## 0.37.27 (2026-11-26)

### Patch Changes

- Runners can serve more than one organization from one login. Each organization gets its own agent identity, chosen by `--organization` (or `TEDIX_ORGANIZATION`), instead of every runner reusing the first organization's identity.
- `tedix update` installs release builds again. Release builds print their source commit after the version (for example `0.37.26+76cb730bc`), and the update check accepted only the bare version, so every update stopped there.
- OpenCode runs count reasoning tokens in their output totals, so Tedix can record usage and settle successful runs.
- `tedix poppy` adds the Personal Agent side of Poppy 1.0: publish a client metadata document and JWKS for a locally held ES256 key, discover a company's `/.well-known/poppy.json`, and call its listed endpoints with a signed `Poppy-Session` request as one of three clearly named simulated agent identities. `--unsigned` sends the same request without Poppy headers.

## 0.37.26 (2026-11-26)

### Patch Changes

- Runners can hand waiting Work to another agent again. They now name the agent in the form the server expects, so new items reach Codex, OpenCode, Devin or a tedi instead of staying unassigned.
- A runner checks main for a task's commit before it records a failure or cancellation. Work that already landed is kept as landed and unchecked, and a failed run records which step failed and why.
- `tedix work comment <id> <text> --evidence <ref>` records an explicit observation and replaces `work confirm`. `--contradicts` corrects an earlier claim. Ordinary comments do not count as independent observations.
- `tedix work parent <id> <parent|none>` changes where a Work Item sits, and `tedix work unrelate <id> <related> --kind <kind>` removes a relation.
- An owner or admin can name the accountable person with `work accept --owner`, so a Work Item without one can be accepted without recreating it.
- Archiving a factory uses archive_factory, so its own skill binding and schedule no longer block archival. A skill shared with other factories still blocks it.
- A local Lead pass starts only with a verified agent session and uses that identity for its Tedix calls. Cloud Lead launches that cannot receive the credential are refused.
- OpenCode runs read the AI Gateway token from the macOS Keychain when it is not in the environment. The token stays out of configuration files.
- Tool-choice comments include each agent's 7- and 30-day scorecard.
- The old epic dependency command is removed. Work Item dependencies still work.

## 0.37.25 (2026-11-26)

### Patch Changes

- 1b1bf45: `tedix work create` help now states that an agent session with no verified accountable person must pass `--owner`, matching the server's refusal at creation.
- e5bb18c: Ask through one canonical Work Interaction and use the blocking Work wait. Remove the settlement `--needs-user`/`--request-id` options and final `question` result. Runs return `waiting_on_user` with the actual request fence. Historical question logs remain readable; ended runs no longer accept alternate answers. Deploy the API and OS changes before updating runners and local plugins.
- 80d2742: Measure retained run checkouts by allocated disk blocks, like `tedix storage`, so APFS clone families are not counted once per run folder; a runner that cannot get under its checkout cap now reports the held reason in its health instead of appearing stuck.
- a56a8c4: Keep admission refusals on their own retry schedule and show runner state when process timing lookup is unavailable.
- 43905a2: Show one decimal in runner tool-choice percentages near the Clef threshold so a rejected pick does not appear equal to the cutoff.
- 9884808: Defer runner heartbeats and settlement during macOS dark wake. Keep running Attempts through transient credential or status-read failures until the server confirms lease loss.
- b551ead: Start fresh when a retained run checkout is gone, defer repeated preparation failures, and remove eviction leftovers without reporting commits from a parent repository.
- b875928: Name who can record an answer for an ended question run, and allow a revised task to start instead of retaining the old question wait.
- 6122fd5: `tedix setup agents --sign-ins --json` prints the Tedix sign-ins each agent on this Mac holds, and the Mac app's Connect now ends the sign-in it replaces while Remove still ends only that install's.
- 055f09c: Renew Work Attempt leases on one shared schedule — a third of the remaining lease — across the runner, `work heartbeat --watch` and lane watches, and report a missed renewal once. Lane session states now come from the Attempt's own state instead of a separate lane liveness report.
- 16b10f3: Use the blocking Work wait for parked human requests instead of repeatedly reading their answers. Persist the cursor across runner restarts and keep other Work moving while a wait is pending.

  Replace the separate answer and draft polling hooks with `await-input`. Session supervisors use the same blocking wait and read answers only after it wakes. Update the CLI and local plugin together after the API is deployed.

- e0623de: Show "Stopped by a person" instead of a raw user ID in stopped run cards and chat notices.
- c316c9a: Back off transient machine-tool claims and summarize recovered retries separately from outages. Report dark-wake deferrals and socket close causes, and give a connection a fresh ping after a short sleep.
- 8b33a2b: Set effort and permissions on local routing rules and show their effective values with `tedix lane routing`. Pass explicit settings to Codex and Claude launches and resumed sessions, OpenCode model variants, and Devin permission mode; reject unsupported settings before launch.
- 2622581: Show repeated admission failures in runner status and health even while the runner process is alive.
- e144a94: `tedix work context` now shows the item's readiness, so a run waiting on an answer to its question is named with how to answer it. The Work Item's creator can now send that answer through `send_work_attempt_message` even when they are not its owner or steward.
- dfc7fb9: Persist runner routing and full Clef choices on server Work and Attempt records so local log rotation does not erase run history.
- 3a049d3: Let the server be the only judge of a stale Attempt. The local attempt cache under ~/.tedix/work-attempts is now only a pointer that remembers the Attempt id; heartbeats, run renewal and settlement no longer refuse when it disagrees, and the server's stale-Attempt error is the only one.
- 2105279: Retain Devin request-level tokens for cost estimates, use native model IDs for OpenCode pricing, and preserve the explicit rate scope when reporting owner-session transcripts.
- 1190fb9: Do not start a tedi turn until its machine workspace answers: the turn now checks that machine tools are serving and that the adopted workspace still resolves before the turn is sent.
- ebbad6f: Allow runner routes and tasks to cap Attempt wall time, model responses and estimated token cost, retaining the limit reason in settlement.
- 0e591de: Let the Claude Code sign-in check use either the Tedix plugin or the claude.ai Tedix connector, and guide skills to use the tools actually loaded in headless runs.

## 0.37.24 (2026-11-25)

### Patch Changes

- a86fa12: `tedix setup agents --verify` now also says which Tedix account Devin and OpenCode are signed in as, without model calls or a new sign-in.
- ae4b78d: Removing Tedix from an agent now also ends that agent's Tedix sign-in on the server, before clearing it on this Mac. Other agents and CLI sign-ins stay signed in. If the server cannot confirm, the local connection stays so you can try again.
- 9dc6236: Each runner attempt now records how many tokens it used and what it changed, and `tedix work context` shows these figures.

## 0.37.23 (2026-11-25)

### Patch Changes

- 2343ce4: Checking the ChatGPT (Codex) connection now says which Tedix account it read, as the Claude Code check already does.

## 0.37.22 (2026-11-25)

### Patch Changes

- 1957738: Checking the Claude Code connection (`tedix setup agents --claude --verify`, or Check connection in the Mac app) now uses the Tedix plugin's own connection and ignores a Tedix connector added on claude.ai. It says which Tedix account it read, and when it fails it says why: the connection did not load, or the sign-in failed.
- 0155d22: `tedix supervise install` no longer takes over old per-runner LaunchAgents. Runners stay configured in `supervisor-runners.json`.

## 0.37.21 (2026-11-25)

### Patch Changes

- 81fa641: When you have allowed Tedix's hooks in ChatGPT, `tedix setup agents --status` now says so, even if Codex shows a warning about a hook. The Tedix plugin bundled with the Mac app also keeps its session-end hook within Codex's limits, so that warning no longer appears.

## 0.37.20 (2026-11-25)

### Patch Changes

- 97b7dc6: When ChatGPT has a Tedix plugin without hooks, `tedix setup agents --status` now says its hooks are `none` instead of `unknown`, so the Mac app can offer to add them.

## 0.37.19 (2026-11-25)

### Patch Changes

- fad4696: You can now take Tedix out of one agent and connect it fresh. In the Mac app, Settings > Agents has "Remove Tedix" on each connected agent; on the command line, run `tedix setup agents --remove --codex` (or `--claude`, `--devin`, `--opencode`). It removes the Tedix plugin, its marketplace, hooks and connection, and signs that agent out of Tedix where the agent allows it. The agent's own account and other settings stay as they are.

## 0.37.18 (2026-11-25)

### Patch Changes

- a520d49: The command-line tool now cleans up after itself: `tedix supervise` compacts regenerable folders (node_modules, dist, build, …) out of settled run worktrees an hour after they go quiet, expires run folders three days after settling or seven days idle while keeping unpushed commits as restore points for 90 days, and rotates per-lane, runner and supervisor logs at 10 MB keeping 10 files. The new `tedix storage` command shows real disk use by area — APFS clones counted once — and `tedix storage clean` runs the same pass now. Every threshold lives in `~/.tedix/retention.json`.

## 0.37.17 (2026-11-25)

### Patch Changes

- 9fee583: The command-line tool keeps everything it stores in `~/.tedix`. On the next `tedix supervise` start it moves runner source copies, the OpenCode plugin, scan rules and archives out of `~/.local/share/tedix` and `~/.cache/tedix`, updates the settings that name them, deletes the old folders, and keeps the newest three backup copies of each settings file.

## 0.37.16 (2026-11-25)

### Patch Changes

- 83ce8f2: A runner no longer resumes a task in a retained checkout that shares no history with main; the task gets a fresh checkout and the old folder is left in place.

## 0.37.15 (2026-11-25)

### Patch Changes

- 38b38d6: Page through Attempt history so runners can admit Work Items with more than 100 Attempts and recover lost admission responses safely.

## 0.37.14 (2026-11-25)

### Patch Changes

- 753f636: A runner now settles an Attempt as landed_unverified when the lane reports that its outcome was not confirmed, instead of recording it as succeeded. Before, a lane that said the done-when was not met could still leave the Attempt looking like a pass.

## 0.37.13 (2026-11-24)

### Patch Changes

- d0531a0: A tedi runner task no longer fails when one gateway call is refused for a moment, such as a brief database overload: the call is tried again a few times first.

## 0.37.12 (2026-11-24)

### Patch Changes

- 7812876: A runner now deletes its record of an expired run once the Work has a newer revision. Before, such a record stayed forever when the run's result was still waiting to be reported.
- 895d658: Small files the hooks write for each session and answer (in `hook-cache`, `session-scopes` and `feedback-outbox`) are now deleted once they are 30 days old. Before, nothing removed them and they grew to tens of thousands of files.

## 0.37.11 (2026-11-24)

### Patch Changes

- eaf9f3b: Fix the tedi runner failing on a normal task: reading the tedi's reply no longer breaks when the task brief is long.

## 0.37.10 (2026-11-24)

### Patch Changes

- c0d9b97: Use `tedix lane serve --executor tedi --tedi <slug>` to run Work with a cloud tedi in a local checkout on a Mac with machine write tools enabled. Routing rules can also offer the configured tedi to automatically assigned Work.

## 0.37.9 (2026-11-24)

### Patch Changes

- cf68c6b: A runner over its checkout limit now removes the checkout of a run whose Attempt expired, even while that run's result is still waiting to be reported. The work is saved as a Git ref first and a later run of the same Work restores it. Before, such checkouts stayed for weeks and the limit could not be met. The earlier step that deleted dependency folders from kept checkouts is removed.
- db4cfde: A runner whose folder is not a Git repository now runs tasks instead of failing: each task gets an empty folder to work in, and code tasks are left for a runner that has a project folder. This lets a computer with no code project run document, research and similar tasks.
- 9bdd5e2: Share credential exchanges across CLI processes using the same session, so concurrent commands reuse the fresh credential instead of racing to issue it.

## 0.37.8 (2026-11-24)

### Patch Changes

- e43f9c6: Run tasks in OpenCode 2. Its local server moved to `/api/...`, `opencode run` no longer takes `--dir`, and session export is `opencode session export`, so every task start failed with a JSON parse error. OpenCode 1 is told to update.

## 0.37.7 (2026-11-24)

### Patch Changes

- 3474a9f: Keep local runner data from growing without limit. When run folders exceed the checkout cap, a runner now deletes the dependency folders of checkouts it has to keep (result not yet reported, or work not pushed) before evicting anything; their files and commits stay. Background status commands no longer write their normal output into `agent-status/report.log`, and that log is rotated before they write.
- ee5fb38: Say "could not start a task, trying again around <time>" instead of "native setup failed, back around <time>" when a runner backs off after a task failed to start, so the Mac app row says what happens next.

## 0.37.6 (2026-11-24)

### Patch Changes

- b16d0a0: Let the Claude Code connection check pass when the Tedix connector from claude.ai takes the place of the plugin connection. Claude Code loads one Tedix connection per address, so the check now accepts a profile read through either one.

## 0.37.5 (2026-11-24)

### Patch Changes

- 86d6122: Start a fresh Devin session in the same checkout when an update changes the CLI version or model registered to its old session.
- fb953fd: Keep upstream commits from other Work Items out of dispatcher settlement and deployment proofs after a rebase. Continue checking deployment of every commit attributed to the current Work.
- cb83149: Allow signed-in maintainers to authorize an exact CLI release with their own live release Attempt.
- b547d25: Back off executors whose native session setup fails before Work admission, so Auto and idle takeover can use a healthy runner. Retry eligibility returns after the existing backoff window.
- 2aa0019: Skip dispatcher checkout and native session preparation while dependency readiness reports an open blocker. Resume normal identity-bound admission when it clears.

## 0.37.4 (2026-11-23)

### Patch Changes

- 796b617: Keep `tedix work heartbeat <id> --watch` renewing the Attempt through a dropped connection or timeout: a single ECONNRESET, ETIMEDOUT or other transient network failure now retries with backoff inside the confirmed lease instead of ending the watch, which previously let the Attempt go stale.
- be8d679: Run desktop answer and report tasks in a private task directory without fetching or checking out Git when they do not need repository access.

## 0.37.3 (2026-11-23)

### Patch Changes

- 8b156c7: Coordinated Auto assignment now respects each harness's `maxRunning` cap on the fallback path too: a preferred tool already at its cap is skipped for the sole eligible alternate, and when every tool is full the task stays unassigned until capacity returns instead of being assigned over the cap.
- 874aa54: Check the Tedix connection in Codex before approving hooks. Codex still requires a separate approval before untrusted hooks can run.
- b7b4ade: `tedix learn` names a new personal space after you, such as "Robin", without "(private)". Who can open it is shown as a setting.

## 0.37.2 (2026-11-23)

### Patch Changes

- 991ab1c: Route Auto tasks through coordinated runners using the configured policy, and keep project-specific runner scopes isolated.
- 57c5d5c: Store readable outcome text in lane session summaries before truncating them.
- 3a83b80: Renew a stored login during macOS dark wake instead of refusing, and record whether each renewal ran in dark wake in the renewal journal.
- a4fb354: Allow a machine CI job log read to search for a test name, file or revision and return matching log lines.

## 0.37.1 (2026-11-23)

### Patch Changes

- 9eda966: Runners no longer ask Clef about a task whose last start was refused as not startable, and when Clef is below the threshold the task shows Clef's pick and its percentage next to the routing rules' choice.
- 5a554f8: Debounce failed recall catalog reads, retain concurrent Work tool resolutions, and reduce dispatcher scan requests. Record MCP operation names in local gateway traffic counts.

## 0.37.0 (2026-11-23)

### Minor Changes

- c6c0eb6: The tool decision now balances work. Runners send the decision model each available tool's strengths, example tasks, runs in progress, starts waiting, allowance left and its results over the last 14 days, skip a tool at its `maxRunning` cap, and write the deciding facts on the task ("Codex is running 9 tasks, Claude Code 3; Claude Code finished 134 of 222 tasks in 14 days"). `decideModel` in the routing file chooses Clef or Jev.

### Patch Changes

- e086c3a: The tool decision's threshold now uses how likely the model rates its pick among the offered tools (default 35%), since its separate confidence figure stays near 0.1 even for clear picks. A tool at or below the routing file's near-limit allowance is not offered to the decision model.
- 29875a6: Runner deployment verification checks only services affected by the landed commits and records the reason for a deployment wait on the Work Item.

## 0.36.2 (2026-11-23)

### Patch Changes

- A Devin runner task that reports its result and then exits non-zero now settles with that result instead of failing.

## 0.36.1 (2026-11-23)

### Patch Changes

- 39f72d8: Runners now check finished work in the repository it was pushed to. Work landed in the ops repository is confirmed by that repository's latest successful Ship run, instead of waiting forever for the product to report a commit it will never contain.

## 0.36.0 (2026-11-22)

### Minor Changes

- 9e58d32: Clef can pick the coding tool for each task. With `"decide": "clef"` (the default) and tool strengths in the routing file, runners ask Clef once per task revision which available tool fits best, write the pick and confidence on the task, and move it when the pick differs. When Clef is slow, unsure or unavailable the routing rules decide and the task says so. `tedix lane routing` shows who decides.

### Patch Changes

- d1fb80b: Runners read each tool's own reset time (Claude Code "resets 9pm" or "limit reached|<time>", Codex "try again at …", or an ISO "resets at" time) and also recognise overload, insufficient-quota and low-credit messages. A tool counts as back by itself at that time. When every tool in a task's rule is unavailable, the task waits with one plain comment naming the first tool due back.
- 0e9e2b7: `tedix lane routing` and Settings › Coding tools now show each coding tool's plan or credit source and each usage limit the tool itself reports — share used and reset time — for Codex session records, Claude Code run reports, configured budget files and OpenCode's daily cost. Tools that expose no quota say so plainly. Routing already withholds an executor at the near-limit threshold; it now sees these proactive windows instead of learning limits only from failed runs.

## 0.35.2 (2026-11-22)

### Patch Changes

- a5d45b3: When a runner cannot start an agent process, the runner log now says why ("Lane child did not run: …") instead of leaving no trace.
- 631d547: Fall-over skips a task whose last run on this revision kept a result for its runner (a question to a person, a deferral, a landed commit awaiting proof). A task refused as not startable (missing approval, purpose or budget) is tried again after an hour instead of every 5 minutes.

## 0.35.1 (2026-11-22)

### Patch Changes

- f73baea: A Devin run that had one tool call refused in headless mode but still finished and reported success is no longer marked failed. Its reported result now goes through delivery and settlement like any other run. A Devin run that reports nothing after a refused tool call still fails, as before.
- 7720b6f: Moving a task to another tool (fall-over or idle takeover) now works: the runner sent the target as `executorReference`, which the server's reassignment refuses.

## 0.35.0 (2026-11-22)

### Minor Changes

- 94a2680: Work waiting for a tool that has been unavailable for 5 minutes (out of credits, at its usage limit, or failing its start check) moves to the next available tool in its routing rule, with the reason written on the task. Running tasks stay. `metadata.onlyExecutor: true` keeps a task on its tool.
- 0f337ee: A task that names no tool (assigned to any local tool) now gets a comment saying which tool the routing rules picked and why earlier tools in the rule were skipped, for example "Taken by Claude Code under the general routing rule. Skipped: Codex is out of credits or at its usage limit until about 21:00 UTC."
- f135611: Runners wait until the time a tool names in its own limit message ("try again at Nov 23rd, 2026 12:18 AM") instead of retrying it every hour, and also recognise Codex's out-of-credits message. `tedix lane routing` lists each tool's availability ("Codex: out of credits or at its usage limit, back around 00:18"); `--json` adds a `tools` list.

## 0.34.6 (2026-11-22)

### Patch Changes

- 3bd5261: `tedix lane routing` now says who takes which tasks in plain words, like the desktop app: one line such as "Right now every task goes to Codex." when every rule names the same agents, or one line per kind of task ("Small routine tasks go to OpenCode, then Codex.") only when the rules differ. Rule names, tags, model ids and the budget sentence no longer appear unless a budget file is configured. `--json` output is unchanged.

## 0.34.5 (2026-11-22)

### Patch Changes

- 8f5b439: Devin runner tasks now continue after the Tedix app quits or restarts, like Codex, Claude Code and OpenCode tasks: the next runner resumes the same Devin session in the same checkout under the same Attempt. Before, a running Devin task was left until its lease ran out, ended `expired`, and after two such ends the Work was held with its result unrecorded.

## 0.34.4 (2026-11-22)

### Patch Changes

- 1be2957: Use native catalog discovery for hook organization links without starting a Dynamic Worker.
- e8f9c90: Use server tools for Claude Code hook context reads so the gateway can skip Dynamic Workers. Send CLI version and component headers for gateway attribution.

## 0.34.3 (2026-11-22)

### Patch Changes

- f411cf3: The checkout of a run that ended incomplete (for example, its push was refused) is now kept until the Work's retry uses it, instead of being cleaned up about 30 seconds after the run ends. Only the disk cap can still evict it, and then its commits are saved under a Git ref as before.

## 0.34.2 (2026-11-22)

### Patch Changes

- 483015b: A retry that fails before it starts (for example, a database read fails while it prepares) no longer loses the earlier run's checkout: the next try still continues in that checkout, with its unpushed commits, and resumes the same agent session.

## 0.34.1 (2026-11-22)

### Patch Changes

- 50eabde: Read Home messages, run summaries, child trees, and conversation titles with single server-side tool calls to avoid starting a Dynamic Worker for each read.
- b1505f5: A runner leaving for an updated CLI now actually exits. It used to log that it was restarting and then stay alive, taking no Work, until the supervisor killed it as hung several minutes later.

## 0.34.0 (2026-11-22)

### Minor Changes

- 26ce855: Add `tedix work run <id> -- <command>` to start an Attempt, keep its lease alive while the command runs, and settle by its exit code. Renewal refusal stops the command; Ctrl-C releases the Attempt without failing it. Use `--note` for result text and `--commit` for coding results.

### Patch Changes

- 9c6c6f2: Reduce empty runner message polls and supervisor answer reads, throttle repeated readiness checks for deferred Work, and record local gateway HTTP counts by component.
- a663893: A runner's retry after a run that ended incomplete (for example, its push was refused) now continues in that run's checkout, with its unpushed commits, and resumes the same agent session. Before, such Attempts settle as `rejected`, the retry did not recognise them, and it started in a fresh checkout and session without the earlier commits.
- 6872bd5: A stopping runner waits at most 10 seconds for its tasks (was 2 minutes), and the supervisor restarts an exited runner after 5 seconds (was 60), doubling for repeated exits up to 15 minutes. Running tasks continue under the next runner, so a stop no longer leaves them waiting for minutes.

## 0.33.0 (2026-11-22)

### Minor Changes

- 23180ea: `tedix lane routing` shows which agent takes which tasks, in plain sentences, from the routing file runners use. Routing rules may carry a `description`. Nothing about routing changes.
- b2578e4: Runners hold a task for its owner only when the task's own fields say so: kind finance, outbound or legal, critical risk, or `metadata.needsOwner` set by its creator. Words in the description no longer hold a task. The owner's `Delegation: <executor>` comment no longer needs a version number, so editing the task keeps the permission.
- 2e72538: A runner that finds a newer Tedix CLI installed restarts onto it at once instead of taking no new Work until every running task ends. Running tasks continue under the new runner in the same session and checkout. Runners also no longer pause for the marker file older Tedix apps left while waiting to update.

## 0.32.0 (2026-11-22)

### Minor Changes

- 9cd1ab7: Runner tasks continue where they stopped after the Tedix app quits or restarts. When a runner starts and finds a task its previous runner left mid-turn, with the task's Attempt still open, it resumes the same Codex, Claude Code or OpenCode session in the same checkout under the same Attempt, with a short note that the app restarted. Only when the session or checkout is gone does the Attempt end and the task start again, and the runner log says why (`restart-resume-fallback`).

### Patch Changes

- af51c68: Settle and complete a successful dispatcher run in one request against the accepted Work revision. Settlement proof now uses the typed `settlement` field. Update the CLI and API together when deploying to a self-hosted installation.
- 90be1d4: Avoid dispatcher permission holds for transport events, source-referenced function calls, and conditional access changes in code tasks.

## 0.31.0 (2026-11-22)

### Minor Changes

- 20642fd: `tedix setup agents context session-reporting` takes several projects at once (`--project <id>,<id>`) and `--harness claude-code|codex|devin|opencode` to choose which coding tool's sessions show in Tedix. A tool's own choice wins over the choice for every tool.

### Patch Changes

- 628d7ee: The Codex setup check says Codex is not signed in to Tedix any more instead of pointing to /mcp.
- c844d5c: Give dispatcher checkouts unique Git metadata names and coordinate checkout creation with pruning so concurrent runs keep separate indexes and working trees.
- 94aa62a: Retain verified landed commits in dispatcher settlement receipts so Devin and
  other local runners can complete their own coding Work after settling it.

## 0.30.1 (2026-11-22)

### Patch Changes

- 6f52d43: OpenCode runners use the model OpenCode itself is set to when Tedix names none, instead of failing with "OpenCode requires a configured provider/model".
- 0c78eee: Send commit references in the typed Work settlement field.

## 0.30.0 (2026-11-22)

### Minor Changes

- 3df6e26: Add `tedix setup agents --opencode` to add the Tedix plugin to OpenCode: it downloads the published plugin, backs up your OpenCode settings and replaces any earlier Tedix entry. `--status` now reports OpenCode too.

### Patch Changes

- 3bd374c: Let the local dispatcher take code cleanup and technical call tasks without an owner note, while retaining holds for live data deletion and personal messages.

## 0.29.20 — 2026-11-22

### Patch Changes

- 47c8c92: Wait four hours after a task's second consecutive deferral and 24 hours after its third. Keep the streak when an agent rewords its explanation; reset it when the task, a dependency or its approval changes. Let runners release saved waits when readiness confirms such a change, and show the next start time in readiness.
- 247e666: Add a non-interactive per-project session reporting command for desktop setup, with switches that enable and disable status reports and decision capture together.

## 0.29.19 — 2026-11-22

### Patch Changes

- 781604e: Keep each task's saved deferral reason and first retry deadline across runner restarts. Do not rerun a landed, unverified result for the same Work version, including when its commit proof was rejected.

## 0.29.18 — 2026-11-22

### Patch Changes

- edf89b3: Repeated deferrals for the same reason wait one hour, then four, then 24. Work readiness shows the wait and reason; task, dependency and approval changes wake the runner on its next check.

## 0.29.17 — 2026-11-22

### Patch Changes

- 6197552: Make landed-work deployment checks use local product ancestry, refresh missing commits, tolerate larger proof output, and bound settlement and verification notes. Inconclusive checks report a one-line reason and back off.

## 0.29.16 — 2026-11-21

### Patch Changes

- ec91307: Settle inaccessible verification as landed, not verified, without retrying. Send one check with its deployment locations to the owner's lead agent or own tedi, falling back to the owner, and count it separately in the runner scorecard.

## 0.29.15 — 2026-11-21

### Patch Changes

- 59146f0: Free runner capacity while a task waits for tool approval, then resume the same task and agent session after approval.
- e8ecb07: Add `--task-contract <json|@path>` to Work create, delegate and accept so admitted agents can allocate complete child task contracts.
- c615cef: Show the short build commit after the package version in locally built standalone binaries. Official release builds continue to report the plain version.
- 1d5b8f3: Wait before retrying task starts refused by admission, including refusals returned through the gateway.
- 06b8961: Keep successful runner results through temporary server or connection errors, then retry evidence checks and recording the result with increasing delays.

## 0.29.14 — 2026-11-21

### Patch Changes

- e4c1b99: Add work epics with open item counts, epic command aliases, and actionable hints for wrong kinds, show, and missing structured input.
- e03145c: Back off runner admission refusals from ten minutes to one hour, retry immediately when Work changes, and avoid repeating blocked-task logs on every pass.
- b70e2df: Recover Attempts after a failed runner start response and settle runs without an agent process so Work can retry before the lease expires.

## 0.29.13 — 2026-11-21

### Patch Changes

- 8abff28: Agent-session hooks call Tedix far less often. Sessions on one computer share the approved-lesson list for a few minutes instead of fetching it on every prompt or every 30 seconds, look-only shell commands such as `ls` or `git status` never fetch it themselves, nothing is fetched while Tedix asks clients to slow down, and session status is refreshed every two minutes instead of every minute. Lessons still appear when you run a matching command or edit a matching file; a newly approved lesson can take up to five minutes to appear.

## 0.29.12 — 2026-11-21

### Patch Changes

- f2bdd9d: Runners record each task's title, so the Tedix app can list what runs on this Mac.

## 0.29.11 — 2026-11-21

### Patch Changes

- 40dacbc: While the Tedix app waits to update, a task that was already being prepared is handed back instead of starting.

## 0.29.10 — 2026-11-21

### Patch Changes

- 5513a6a: Runners take no new tasks while the Tedix app waits to update, so "Update when done" no longer waits forever on a busy Mac.

## 0.29.9 — 2026-11-21

### Patch Changes

- c107488: `tedix update` no longer signs the command-line tool with a local certificate, and `tedix supervise install` no longer points to Full Disk Access. macOS keeps background programs out of Documents, Desktop and Downloads; keep checkouts somewhere else, for example `~/Developer`. When the supervisor cannot read a session's folder it says so and names that rule.

## 0.29.8 — 2026-11-21

### Patch Changes

- 2793066: Prepare fresh starts before retrying Work that previously failed readiness, including after a runner restart. Approval, purpose and dependency blocks no longer take preparation places ahead of fresh starts later in the list.
- ec6ec32: `tedix supervise` ends at once when it is asked to stop. A stop that arrived during its check of waiting questions was only obeyed after that check, which can take minutes, so the Tedix app had to stop it by force after 30 seconds on quit and on updates.

## 0.29.7 — 2026-11-21

### Patch Changes

- 32cbc1d: `tedix supervise` stops its runners as soon as it is asked to stop, instead of after the question check in progress. Started by the Tedix app, it also stops when the app is gone. On a Mac with the Tedix app, the app runs `tedix supervise` itself and removes the `tedix supervise install` login service.

## 0.29.6 — 2026-11-21

### Patch Changes

- bc4fbce: Report the machine, harness version and model when a local Work run starts, and include the runner's launch context in the agent brief.
- 2800016: A tedi may read your runner's log files under ~/.tedix/ and list its folders on your Mac; its sign-ins, sessions and settings stay refused. A web address such as api.tedix.dev is no longer mistaken for that folder.
- 87d7b69: Read process identities asynchronously while the runner drains for an update, keeping lease heartbeats responsive.

## 0.29.5 — 2026-11-21

### Patch Changes

- 9c866bf: Stop re-running agent verification of a landed change when the verifier cannot reach what proves it, such as a browser, computer use or a missing scope. The runner records the run as cancelled instead of failed, holds the task, and asks its owner once what someone with access must check.
- 2a86391: A restarted runner no longer marks a finished run as failed. Since the change that releases runs whose process died, a run that had already ended and was waiting for its commit proof, its completion or a retried settlement was settled as "Recorded agent process is dead" and lost the commit it had landed. Those runs are left to their own settlement again.
- 4666858: Release dispatcher runs when their recorded process dies or their server Attempt ends or expires. Preserve unfinished work in the retained checkout and allow newer Work revisions to run.
- c2a50d4: Allow up to three queued runner calls at once so a slow preparation does not block every other call.
- 5df5761: A runner's waiting starts keep their order. A start a person asked for takes a fourth preparation place; the next preparation to end then woke the oldest waiting start although no place was free, and that start went to the back of the order. A freed place now goes straight to the oldest waiting start, however the preparation ended. A start request for an item that is waiting starts it at once instead of being skipped as "Already running here", and a waiting start whose Work changed or left the runner's list is dropped and no longer counts as running.
- d4af264: Fix `tedix work wait` to resolve the gateway's canonical Work wait tool.
- e59af11: Let coding runs requested by their owner in workspace chat start without a wording check on the brief. Tool permissions and approvals still apply when the agent acts.

## 0.29.4 — 2026-11-21

### Patch Changes

- f92f6e2: A runner on macOS no longer freezes after a start that was not admitted. Checking whether a run's folder was still in use opened the working folder of every process on the Mac, and macOS can hold such an open forever (an app's private folder, Documents); the runner then went silent until the supervisor killed it, and its replacement froze the same way. The check now uses the path macOS reports without opening it. The supervisor also tells a runner that waits for an earlier runner apart from a hung one: it no longer restarts the waiting runner, and it stops the earlier runner once that has outlived its two-minute drain time. A Codex start-up that times out now has its process killed if it ignores the request to stop.
- 9aaca82: A runner now prepares at most three Work Items for admission at once and starts the next as each is admitted or fails, instead of starting every ready item in one go; on a slow gateway that left dozens of start-ups timing out with nothing admitted. The number of runs that may be running is not limited. The rules are read once per pass instead of once per start.

## 0.29.3 — 2026-11-20

### Patch Changes

- d8d8563: The runner state a tedi reads from a Mac no longer counts runs that are not there. A task that a runner was starting was listed as a live run for as long as its record stayed on disk, even after the runner was stopped or the start had failed. It now counts only while the runner is running and the start is less than 15 minutes old. Each live run also shows who runs it, the model, the step it is in and the minutes so far.
- Runners on 0.29.2 started no tasks: they read the shared runner rules with a command that was missing its input argument, so the read failed and no work was admitted. The read now passes it.
- d906bca: `tedix update` and `tedix rollback` now reload the background service on macOS when it runs the file they replaced, and say whether it came back. Before, macOS refused to start the service again after an update until it was unloaded and loaded by hand. Runs in progress stop when the service reloads. The copy that comes with the Tedix app can now be updated and rolled back with these commands too.

## 0.29.2 — 2026-11-20

### Patch Changes

- f16534d: A runner now tells Tedix which rules skill it uses in its first pass and once a day after, so a runner with no tasks yet still appears under the skill's "Used by". It also reports a rules problem then, without waiting for a task.
- d03b1de: Runners now take their basic rules from the Tedix installation, so a new organization's runners work without creating a rules skill first. `tedix lane serve --rules <skill>` is optional: when the skill is active its text is added to the shared rules, and when it is missing or archived the runner says so in its log and health report and keeps working with the shared rules. If the shared rules cannot be read, the runner admits nothing and reports why. `tedix work runner-rules` prints the shared rules.
- 6e1dc47: A runner now starts waiting tasks sooner on a slow or rate-limited connection. A start request for a task whose earlier start failed before Tedix was asked for an Attempt (for example on a read timeout) starts it again at once instead of leaving it to the next pass. A pass first starts every task it may start and only then reads the tasks that wait for an owner's comment, so those reads no longer hold back tasks further down the list. Reads of the runner rules and the rules skill are tried again like other reads instead of failing the start on one slow answer.

## 0.29.1 — 2026-11-20

### Patch Changes

- A runner now tells Tedix which rules skill it reads when it first starts a task, not in a separate call at start. The call at start made a real request before every pass and delayed the first pass.

## 0.29.0 — 2026-11-20

### Minor Changes

- 9712646: The Tedix desktop app can now set up a Mac without a terminal, and `tedix setup agents` installs the published plugin.

  - `tedix setup agents` adds the plugin from `tedix-hq/tedix-plugins` (`tedix@tedix-plugins`) to Claude Code and Codex. An earlier install from `tedix-hq/tedix` counts as installed and keeps updating from there; no second copy is added.
  - `tedix setup agents --status --json` prints, for Claude Code, Codex and Devin, whether the tool is found and whether Tedix is added to it.
  - `tedix login` works when the desktop app starts it: it opens the browser and waits. It is still refused in CI and inside a coding agent.
  - A `tedix` that the desktop app ships and links from `~/.local/bin` leaves updating to the app: `tedix update` and `tedix rollback` say so and change nothing. Separately installed copies update as before.
  - `tedix setup agents` gives a coding tool up to two minutes to answer and up to 14 minutes to fetch the plugin, so a slow connection no longer fails the install.

### Patch Changes

- fc41c74: A machine whose owner switched the write tools on now lets a tedi list a folder and read a text file under the owner's home folder, such as `~/Downloads`, for a signed-in person. Credential locations, hidden settings folders, app data and anything outside the home folder are refused. A command no longer needs a workspace first: without one it runs in the home folder.
- 9896502: `tedix lane serve` now tells Tedix which skill it reads as its rules, so the skill shows its runners under "Used by" and cannot be archived by mistake. When that skill is not active, the runner says so in the supervisor log and in its health report ("rules skill lane-rules is archived: no work will be admitted until it is restored") instead of failing each task quietly. `tedix skill show` lists what uses a skill.

## 0.28.5 — 2026-11-20

### Patch Changes

- A Claude Code runner now pauses when Claude Code is signed out, instead of taking tasks that each fail before starting. Sign in with `claude` and it resumes.

## 0.28.4 — 2026-11-20

### Patch Changes

- A run started from chat is no longer lost when the runner is waiting to restart onto a newer CLI. The start request stays in place for the runner that replaces it, and the runner log says what happened to every request and why.
- A follow-up the runner could not read at the end of a turn is read again before the run settles, and a follow-up delivered to a turn that is already running now leaves a line in the runner log.

## 0.28.3 — 2026-11-20

The 0.28.2 build did not publish; this release also carries its changes below.

### Patch Changes

- A runner over its checkout space limit now frees old checkouts whose only leftovers are ignored files, such as generated local config. It used to keep them forever.

## 0.28.2 — 2026-11-20

### Patch Changes

- Show how the last attempt ended and the reason it stored in `tedix work context`, so a failed run says why on the task. A coding run that ends without a commit now also says that a task asking for no code change must not be of kind coding.
- Add `tedix work wait <id>` to block until a task has a new comment, run message, answer or lifecycle event. Returns a continuation cursor and an explicit timeout reason; use `--input` to set `timeoutMs` or pass the previous `cursor`.
- A Claude Code runner takes Work again when one of your Claude plugins is offline or waits for sign-in; only a broken plugin or MCP configuration still pauses it. When a runner is over its checkout space limit, it now also frees checkouts that a held task no longer uses, and stops dev servers an ended run left running in its folder, saving any unpushed work first.
- Let the server decide whether a dispatcher run can retry. Remove local failure caps and retry windows while preserving human waits and settlement recovery.
- Preserve server refusal reasons for Work commands and print next commands, including structured reason, message and nextCommands fields in JSON errors.

## 0.28.1 — 2026-11-20

### Patch Changes

- A run that someone asked a tedi for in chat starts as soon as the machine is told. It no longer waits for the runner to finish its pass over the backlog or behind the calls of running tasks.
- Run leases are renewed and checked in a separate process, so a busy runner keeps the tasks it is working on.

## 0.28.0 — 2026-11-20

### Minor Changes

- A follow-up sent to a Codex run now reaches the turn that is already working, without stopping it. "Send now" can still interrupt and resume when live delivery is not available.

### Patch Changes

- A Codex run no longer fails when Codex has not created its sessions folder yet.
- When a tedi starts an agent run, the machine's dispatcher is woken so the runner checks the task right away.

## 0.27.0 — 2026-11-20

### Minor Changes

- A machine keeps one open connection to Tedix for machine tool calls where the server offers it, so a call arrives at once instead of at the next poll. The machine keeps polling when the server offers no connection or the connection drops.

### Patch Changes

- A run that asks a question no longer holds its place on the runner while it waits. When the answer arrives, the same agent session continues under a new attempt.
- When the runner skips the same task on several passes in a row, it reports the reason for that task, so whoever supervises it can see why it is not starting.
- The runner reports the CLI version it runs, so it shows in the machine list.

## 0.26.1 — 2026-11-19

### Patch Changes

- A tedi's machine tool calls are answered by a process of their own (`tedix lane serve --machine-tools-only`), which the supervisor starts and keeps running, one per machine. Before, the Codex runner answered them, and calls waited for minutes while it was busy with agent runs. Its log is `~/.tedix/dev.tedix.machine-tools.log`; while calls cannot be claimed it says so every minute, and once when they work again.

## 0.26.0 — 2026-11-19

### Minor Changes

- A runner can answer read-only questions about its machine for a tedi: read a file, search the code, list and read commits, read CI runs and the failure lines of a CI job, and report the state of the runners on the machine. Files and history are read from the runner's own copy of main, never from your working folders. Every answer is masked for secret shapes and cut to 20,000 characters. The runner reports a machine name (the short hostname, or `machineName` in its saved settings).
- A tedi can change files and run commands on your machine when you switch it on. It is off by default. To allow it, add `"machineWriteMode": "allow"` to the runner's entry in `~/.tedix/supervisor-runners.json` (the entry that answers machine tools: the Codex runner if you have one, otherwise the first in the list) and restart the runners. The tedi works in its own checkout of the repository under `~/.tedix/machine-workspaces/`, never in your working folders. Sign-in, consent and MFA steps, payments, deleting data, messages to outside people, force-pushes, `sudo` and credential files are refused.

## 0.25.0 — 2026-11-19

### Minor Changes

- A follow-up sent to a run with "Send now" no longer waits for the agent's current turn to end. The runner stops the turn of a Codex or Claude Code run and starts the next turn on the same session with the follow-up. Other agents, and a turn that does not stop in time, take the follow-up when the turn ends, and the run's log says so.
- An agent run can ask the person who owns its task a question, with up to five offered answers, and wait. The question shows in the run's log; the run stays alive for up to 30 minutes, and the person's answer reaches the agent as its next turn on the same session. With no answer in time the run ends as deferred, with the question recorded.

### Patch Changes

- A follow-up, a "Send now" message or an answer no longer fails the run when its turn starts. Each turn of a run writes to its own output files, also after the runner restarts. If a follow-up turn still cannot start, the run ends with the result of the turn before it and its log says the follow-up was not applied.
- Runners send run steps less often, so several runs at once stay under the server's call limit. A run with nothing new asks for messages every 15 seconds, runs share one budget, and a run that is told to slow down waits longer before it tries again.
- A runner can restart onto a new CLI when a process number it remembered now belongs to another process, or when an ended attempt has no recorded process.
- The runner's comment about unpushed commits names where they are saved after the checkout is removed and gives the command to fetch them.

## 0.24.1 — 2026-11-19

### Patch Changes

- A runner can check landed work after a deploy without any extra setting. It reads the health pages of the Tedix connection it already uses to see which version is deployed. Set `TEDIX_LANE_VERIFY_HEALTH_URLS` only to check other addresses.

## 0.24.0 — 2026-11-19

### Minor Changes

- A runner keeps a log of each Codex or Claude run and lets people steer it. While an agent works on a task, the runner sends short steps to Tedix every 5 seconds: what the agent said, which commands and tools it ran, and which files it changed. Secrets are masked, and command output and file contents are never sent.
- A follow-up sent to a run reaches the agent as a further turn in the same session once the current turn ends, up to five per run. The result of the last turn is the one recorded. A follow-up that asks for a human-reserved action is passed on only when the task's accountable owner sent it; consent, MFA and sign-in steps are never passed on.
- A stop request ends the agent and records the run as cancelled with a note naming who stopped it. The runner does not start that version of the task again.

### Patch Changes

- A Codex or Claude run that is still producing output is not stopped when the runner cannot confirm its hold on the task. It is stopped when the server says the hold is gone, or when the agent goes quiet for a minute while the hold is unconfirmed.
- After a lost hold or a dropped connection, the runner continues the same Codex, Claude Code or OpenCode session under a new attempt. After two unsuccessful resumes it holds that version of the task.
- A follow-up or a stop sent to a run is not lost when the server's answer does not arrive or the runner restarts. Each message reaches the agent once, a follow-up counts as applied only after its turn has started, a stop after the agent has ended, and a resumed run picks up follow-ups that were not yet applied.

## 0.23.1 — 2026-11-19

### Patch Changes

- A Codex run no longer fails when its result file fills a field that belongs to a different outcome. The runner drops such fields; a field no outcome defines is still refused.
- A runner renews its hold on a task over a connection it keeps open, without starting a new process each time. A shared pause after a rate limit, or a queued read, no longer delays a renewal.
- `tedix lane serve` checks that Codex can reach the network and that Claude Code starts its plugins and connections before it claims a task. An executor that fails the check takes no new tasks; the runner logs the first failure and retries with a growing wait.
- A runner can send an agent to check landed work after a deploy. Live evidence can complete the task or return it for repair, without asking the owner to check it. Set `TEDIX_LANE_VERIFY_HEALTH_URLS` on the runner to the space-separated health URLs of the deployed services it checks; each must report a full `deployedSha` that contains the landed commits.

## 0.23.0 — 2026-11-19

### Minor Changes

- `tedix lane serve` has no slot limit any more: it starts every ready Work Item it may take, and the `--max` option is removed. Saved runners and old LaunchAgents drop the value automatically. This version needs a Tedix server that no longer expects slot counts in a runner's health report.

## 0.22.2 — 2026-11-19

Not published on its own: its build failed on five out-of-date tests, so these changes first shipped in 0.23.0.

### Patch Changes

- A runner keeps renewing its hold on a task while Git prepares, cleans or inspects a checkout. Renewals no longer wait behind other reads or other runs.
- Checks of local tools and of results run in the background, so they cannot delay a renewal. Repeated checks are cached, and Devin sign-in is checked only on runners that serve Devin.
- Before stopping an agent at a deadline it remembered, the runner asks the server whether the task is still held, so one lost reply does not interrupt a live run. It stops promptly when the server refuses a stale hold.
- Codex runs that fail with a dropped stream or a broken pipe are retried, with the runner's existing backoff and its limit on identical failures.
- Codex runs must write their result to a file in a fixed format. A missing or invalid result, or one that does not match the task, fails the run with a clear reason. Other executors are unchanged.
- `tedix lane serve` no longer counts an ended run against its capacity when that run's process ID now belongs to an unrelated process. Before, such leftover runs could fill every slot and stop new Work from starting.
- Creating, accepting or reassigning Work sends the executor as a kind and an ID.
- Retired command aliases, the credential-cache fallback and response handling for older servers are removed. Obsolete work scopes are rejected. Use `tedix who` to see who is working on a file.

## 0.22.1 — 2026-11-18

### Patch Changes

- A runner no longer marks a task done when its commit never reached main: it checks each commit against `origin/main` before it settles or recovers a result.
- A task that is already satisfied on main can be closed with an existing CI run named "<workflow> @ <sha>", or a newer successful run of the same workflow that contains it. A deploy gate does not count as test proof.
- When a task that is not about CI is already done on main, the runner now says how to report it (`landed_unverified` with `existingCommits`) instead of leaving the result pending.
- Assigned Work is routed by both the kind of executor and its ID, so a person, tedi, team or organization is never mistaken for a local agent with the same ID.
- When a runner pauses new Work to restart onto an updated CLI, it says so, and names the processes and Attempts that hold the restart back. Run folders it cannot remove no longer stop it taking Work while slots and disk space are free.
- When the run-folder limit cannot be met, each retained folder is listed with its own reason.
- A runner keeps a run folder as soon as the system reports a process working in it, without waiting for a full process scan, and waits for pending process checks before it shuts down.

## 0.22.0 — 2026-11-17

### Minor Changes

- c1aac9d: Add a read-only capture check that compares recent local host chats, the retry outbox, and stored session events.
- fdc0f0e: Lane results can cite a commit and successful CI run in another repository under the dispatcher's GitHub owner. The dispatcher verifies the commit's target-main ancestry and latest successful workflow run before settling the Work.
- 617663e: A runner no longer fails and repeats a run that found its task already done. A result can name the earlier commits on main in `existingCommits`; the runner checks them and records the run as succeeded. A passing network or server fault while a Devin result is saved is retried and no longer starts the session again.
- 747f8a0: The supervisor reports its own heartbeat every 20 seconds, so Work > Map shows it as down within a minute when it stops or its sign-in fails.

### Patch Changes

- 44e9c15: `tedix code` explains a namespace that is undefined because the call ran for a different target: a call for one organization uses that organization's own names (`work.*`), a Connect call without an organization uses `<organization>_unified_<app>`. `tedix code --help` states the rule, and `tedix work --help` says who answers for Work created without `--owner`.
- ba4b53f: With decision capture enabled, a message typed wholly inside a code block or a tag pair, or a short request under a long pasted log, is no longer dropped: a shortened, redacted copy marked as filtered is uploaded so the request can still be recorded.
- 0b74881: Prune inactive runner receipts after a newer revision of the same Work item supersedes them.
- e4a2bc0: Background runners can recover a landed commit from its admitted cancelled Attempt while still rejecting a live peer's commit.
- 7677eaa: `tedix work settle` accepts `--outcome rejected` for a run that finished and declared the accepted outcome incomplete. The server never reruns a rejected Attempt on the same Work revision, while crashes (`failed`, `expired`) still retry within the lane policy's `maxAttempts`. The local dispatcher no longer holds Work on its own count of failed Attempts.
- 8f33a8c: With decision capture enabled, a typed message or agent turn is saved to the local session-events outbox before the sign-in check, so a slow or failed check no longer loses it; the next hook uploads it.
- 8696aa5: The local session-events outbox no longer stalls or loses events silently. When an upload fails, events are retried one by one; an event the server rejects three times while taking others moves to the outbox's `rejected/` folder instead of blocking newer events. Session start now uploads events an earlier chat left behind. Very long turn text is cut to 500,000 characters, keeping its start and end. `outbox.log` in the outbox folder records every event set aside or trimmed.
- b961f78: Lane dispatchers and the Lead supervisor briefly retry process identity capture after spawning, so Linux runs remain recoverable when `/proc` has not exposed the child's command line yet.
- 55189ec: Work tools gain two owner/admin undo operations: `restore_work_filing` puts a Work Item's project, objective, class and exception expiry back exactly (nulls included), and `detach_work_case_item` removes an epic attachment without touching the Work.

## 0.21.21 — 2026-11-16

### Patch Changes

- 3ed138c: Background runners (`tedix lane serve`) land finished work sooner, keep their task startable while they check a result, and no longer crash on a run that declared no result.

  - The brief now tells the agent how to land a change: run the type-check and the focused tests of what it changed, then push with the repository's own push command (`bun run push` where the repository has one). It says not to run a whole workspace's or the whole repository's test suite locally unless the task asks for it. If the push is refused, the agent copies the one-sentence reason to the task and ends the run. Before, runs waited on full local suites until their time ran out and never pushed.
  - When a run ends with commits that are not on main, the result recorded on the task starts with how many, which ones, where they are kept and the reason the run gave. Later holds on the task and the next run's brief repeat that reason.
  - The runner keeps renewing a run's lease while it checks the result. Before, the renewal stopped when the agent finished, and a slow check could pass half the lease. Tedix then recorded the run as stopped and took the task off the list runners read.
  - A run that cited an earlier commit without declaring a result ended with `TypeError: undefined is not an object (evaluating 't.workItemId')`, three times in a row, and the task was held. Such a run is now checked like any other: an earlier commit of the same task counts when its original run vouches for it, and otherwise the task says that no result was declared.
  - If the runner itself fails while checking a result, the note says so and keeps what the agent reported.

## 0.21.20 — 2026-11-16

### Patch Changes

- 4ba27ff: Epics have a new kind, `delivery`, for a feature or another result due by a date. Pass `"kind":"delivery"` to `tedix work case-create`; `tedix work --help` now lists every epic kind. Existing epics keep their kind.
- a629a18: Work commands and background runners keep working when Tedix Cloud is newer than the installed CLI. The CLI now checks each call against the schema the server publishes for the tool instead of refusing with "Native Work schema is stale" whenever that schema differs from the copy built into the CLI. If the server rejects a field the CLI sends, or requires one it does not send, the error names the field and suggests running `tedix update`.
- 76e5603: Background runners (`tedix lane serve`) free disk they could not free before, and keep track of finished commits that did not reach main.

  - A run folder whose checkout was already removed is archived. Before, the runner asked Git to read the missing checkout on every pass and logged `git cannot read the checkout` for it forever. The registration a removed checkout left behind is released, so the next run gets the same path instead of a `repo-2` copy.
  - When the runner is over its disk cap, it now also removes checkouts that an earlier try of the same task left behind, and checkouts the ordinary cleanup had refused. Their commits and uncommitted files are saved first under `refs/lane-evicted/<run>/<checkout>`. A leftover folder that Git no longer knows is saved the same way before it is deleted.
  - The reason `git cannot read the checkout` now includes what Git reported.
  - When a run commits a change but cannot push it, the runner keeps the checkout and its commit list on record through later holds and failed starts. The hold on the task names those commits and where they are. The next run of the task is handed that checkout, or the Git ref that saved it. Before, a held task forgot the checkout, and the next run started from a clean copy of main.

- 38ce78f: Background runners (`tedix lane serve`) no longer park a task silently. When a runner stops starting a task until someone changes it (three failed runs, a result already recorded for that version, or a finished run that Tedix refused to complete), it now records the hold on the task with a one-line reason and sends one request to the task's accountable owner. Tedix shows the task under Stuck on the Work page and stops offering it to runners; editing the task makes it ready again. Tasks that were already parked before this release are recorded the same way, a few per pass.
- f93d938: Background runners (`tedix lane serve`) accept a new result, `landed_unverified`, for a change that is on main but whose result the agent could not confirm (a failed check, or a deploy or production it cannot read). The run counts as succeeded with its commits and the task is not started again. The runner records a hold on the task and sends its owner one request to check the result; the owner completes the task, or edits it to have an agent work on it again. Before, agents reported such a run as a wait and the runner ran the task again every six hours.
- 802cbd8: Work, Deck and Feed reads no longer fail when Tedix Cloud returns a field this CLI version does not know yet. The CLI ignores the new field and still checks every field it reads, so `tedix work list`, `checkpoint`, `attempts`, `evidence`, `events`, the interaction inbox, agent-turn triage and background runners (`tedix lane serve`) keep working between CLI releases. If the server stops sending a field the CLI needs, or changes its type, the error now names that field and suggests running `tedix update`.
- eba5eaf: A task can now wait for a date. `tedix work not-before <id> <time|clear>` sets or removes a task's start date (for example `2026-12-01`, UTC); Tedix does not offer the task to a runner before then and `tedix work readiness <id>` reports `not_before` with the date. An agent that finds nothing can be done before a known date ends with `outcome: "deferred"` and `notBefore`; the background runner (`tedix lane serve`) then sets that start date on the task and comments why, so no other runner starts it early. Before, such a task was started again and each run found nothing to do.

## 0.21.19 — 2026-11-15

### Patch Changes

- cff0e21: Tedix now accepts a Work Item only when it has a project, a done-when and an accountable owner, and says what is missing otherwise. `tedix lane serve --accept-proposed` leaves proposals without an accountable owner in triage instead of trying to accept them; file shift Work with `--owner`.
- e5ae619: Creating a task's checkout no longer stalls the runner or fails after 30 seconds on a large repository. The runner keeps working while Git creates the checkout and allows it up to five minutes. If it still fails, the half-made checkout is removed before the next try and the error shows Git's own message or how long it waited.
- 7dc4517: `tedix work --help` now opens with a plain description and lists every verb; the `health-list` and `health-record` verbs are removed.
- 47c9091: Devin lanes now find their own Tedix profile. When a workspace's shared agent profile belongs to another coding tool, the dispatcher stored the Devin lane's profile under a Devin-specific name, but the CLI inside the lane looked under the workspace name and reported "No external-agent profile is configured." Commands such as `tedix work context`, `tedix agent status` and Work comments now run under the lane's own short-lived credential, and the lane brief no longer suggests setting session variables by hand.
- ead0353: The runner now retries a task that waited more than once or that was cancelled because the runner was stopping. Before, a second "deferred" wait or a stop during start left the task held until someone changed it. A task that a person or the agent cancelled is still left alone.
- f90ed85: `tedix lane serve` now frees `runs/` space under cap pressure for checkouts idle for an hour (it was three days), after saving their commits and uncommitted files as a Git ref. When the cap still cannot be met, the log names each folder it kept and why (`checkout-held`).

## 0.21.18 — 2026-11-15

### Patch Changes

- 0d16662: Explain runner permission requests with the matched task sentences, agent, action and destination, what Allow records, and action-specific undo limits.
- 76b65cb: Make a Devin lane's Tedix commands use the lane's own credential. Inside the lane the CLI now selects the dispatcher-provided store instead of reporting "No Tedix MCP auth found".
- a150c36: Remove milestone commands and their native endpoint mappings from the CLI.
  Use epic controls (`case-*`) to group Work Items.
- 94be65c: A runner no longer spends up to five minutes on every sweep measuring a run
  folder that is too large to measure in time. One Work revision with 30
  checkouts hit the five-minute limit on each try. A folder whose measurement
  fails is now tried again after an hour, and its last known size is used until
  then.
- 9a94911: Avoid permission cards for quoted task history, internal policy revisions and
  measurement decreases. Retain permission request receipts across runner restarts
  so the same Work version and recipient are not asked again.

## 0.21.17 — 2026-11-15

### Patch Changes

- 31331b9: A runner with many retained runs no longer keeps a processor core busy while
  idle. Every ten minutes it measured the size of every run folder again, and it
  checked every checkout it could not remove again. Now a finished run is
  measured once and again only when it changes, the sizes survive a runner
  restart, and a checkout whose removal was refused is tried again after 10
  minutes, then 20, doubling up to 2 hours.

  The same sweep now also removes clean, landed checkouts that an earlier retry
  left beside the current one (`repo-2`, `repo-3`, …) and keeps only the newest
  100 folders in `archive/`. A checkout with uncommitted or unpushed work, or
  one a running or retained Attempt uses, still stays.

- d8d5aa7: A runner over its checkout cap now actually frees the disk. Until now it
  logged "evicting oldest first" on every sweep and removed almost nothing: a
  checkout with a leftover scratch file, or with a commit that reached main
  under another SHA after a rebase, counted as the only copy of someone's work
  and was kept forever. Two runners had grown to 200 GB and 370 GB against a
  10 GB cap.

  Under cap pressure, a finished checkout untouched for three days is now
  removed after its commits and a snapshot of its uncommitted files are saved
  in the runner's source repository under `refs/lane-evicted/<run>/<checkout>`.
  Recovery folders left by a failed checkout (`repo.orphan-*`) and folders Git
  no longer knows are deleted after three days. A run in progress, one awaiting
  proof and any checkout touched in the last three days still stay. When the
  cap still cannot be met, the log says how many folders refused removal
  instead of claiming eviction.

## 0.21.16 — 2026-11-15

### Patch Changes

- A runner on a busy machine no longer fails a task because the agent's `--version` check was slow. A check that takes longer than 5 seconds is tried once more with a 15-second limit. If that also times out, the runner waits and tries again later; the task is not counted as a failed start and is not held after three tries. The runner log records the slow check once as `executor-probe-slow`.
- The session and prompt hook no longer waits out a gateway rate limit before its organization check. While the gateway is rate-limited the hook skips the check and says "gateway is rate-limited until <time>; organization check skipped", instead of timing out with "organization could not be verified", which wrongly pointed at the login or organization.
- A coding task can finish with a local branch that is not pushed. Set `metadata.artifactKind` to `local_branch` and `metadata.artifactLocalBranch` to `{branch, baseCommit}`; the runner then checks the named commit, that it builds on the base commit, that the checkout is clean, and that the Attempt has a test report. Tasks without that setting still need landed commits.

## 0.21.15 — 2026-11-15

### Patch Changes

- Lane runners move to a newly installed CLI version by themselves. After `tedix update`, each runner takes no new task, lets its running tasks finish, then restarts, and the supervisor log says which version it now runs. A running task is never cancelled for an update.
- Runners and agents can read and answer task questions again after Tedix updates its task tools. The CLI used to refuse with "schema is stale" until it was updated; it now accepts the update when the tool definitions match exactly.
- Devin runners wait their turn before running pre-push checks, instead of running them at the same time as every other session.
- An OpenCode runner that approves its own permission ask is shown as working, not as an error.
- Pasting long text keeps the row count and cursor movement right when input arrives before the layout is measured.

## 0.21.14 — 2026-11-14

### Patch Changes

- Devin lanes get their own Tedix credential, so a Devin run can read and update its task from inside its sandbox instead of failing on the shared agents file.
- The supervisor sends runner health reports one at a time and retries a failed one, instead of sending all at once and timing out.

## 0.21.13 — 2026-11-14

### Patch Changes

- A task that was waiting on your decision or approval starts again once you answer, and the next run is told what you decided.
- A task assigned to one specific local agent now uses the model you configured for that agent, the same as tasks picked automatically.
- Work details no longer show the retired reviewer deadline. Current reviewer assignments are unchanged.

## 0.21.12 — 2026-11-13

### Patch Changes

- Lane runners stop retrying tasks that are stuck for a reason that won't change. A task whose current version already has a result waits until the task changes, and a finished run whose completion was refused stops asking to complete.
- Lane runners clear old holds instead of retrying them forever. Once every earlier run has expired or ended elsewhere, the task can start again. A run folder or agent session that no longer exists is set up fresh, with one clear log line, instead of failing on every pass.

## 0.21.11 — 2026-11-13

### Patch Changes

- Lane runners use fewer gateway requests for tasks that cannot start yet. A task its owner already allowed is no longer re-read on every pass while something else keeps it waiting. A task that keeps failing to start the same way is tried once every 30 minutes instead of three or four times.

## 0.21.10 — 2026-11-13

### Patch Changes

- Lane runners use far fewer gateway requests while tasks wait. A task waiting for its owner's go-ahead, and an earlier run that is still alive, were re-read on every pass; they are now read again after five minutes, or when the run's lease ends. This leaves more of your login's request allowance for chats, so they are paused less often. After an owner allows a task, a runner can take up to five minutes to start it.

## 0.21.9 — 2026-11-12

### Patch Changes

- A chat reply that could not be sent to Tedix is now kept until it is delivered or its question expires. Before, it was dropped after one failed retry, for example while the gateway was rate-limiting the login.

## 0.21.8 — 2026-11-12

### Patch Changes

- A question in Claude desktop's next-step box is now always captured. Before, a long closing message above the question could make the turn count as a status update, and the question and your reply were not recorded.
- Lane runners keep a finished run's working copy until its commits are on `origin/main`, even when the commits are already recorded on the Work item.

## 0.21.7 — 2026-11-12

### Patch Changes

- Decision capture now records a question that Claude desktop shows in its next-step box, together with the answer buttons. Before, such a turn was filed as a status update and your reply to it was never recorded.
- `lane serve` now says why it counts an agent program as unavailable: the check's exit status, signal or timeout, or the budget pause that stopped it. A passing check is reused for five minutes, so one slow start on a busy machine no longer drops a healthy lane.
- Lane runners free disk space once a run is finished. A run's working copy is removed when all its commits are on `origin/main` or recorded on the Work item, and kept copies stay under a cap (10 GB per runner by default; change it with `--checkout-cap-gb` or `TEDIX_LANE_CHECKOUT_CAP_GB`). A copy with a running job or unrecorded unpushed commits is never removed.
- The welcome banner now reads "platform for agents, apps, and work", and the `tedix update` success message no longer starts with an emoji.
- A project- or repo-scoped `lane serve --executor any-local` can run beside the per-agent runners without being stopped by the supervisor.

## 0.21.6 — 2026-11-10

### Patch Changes

- Devin lanes start work again. The dispatcher waits up to 30 seconds for Devin's login check, because newer Devin versions answer slowly when run in the background, and it now says when that check timed out instead of reporting Devin as logged out.
- When a lane's push waits a long time in the queue or its run is interrupted, the dispatcher records the unpushed commits and their working copy on the Work item, so nothing is lost and the work can be finished later.
- A lane whose finished commits were recovered after an interruption can now complete its Work item itself, without an owner stepping in.

## 0.21.5 — 2026-11-10

### Patch Changes

- A job waiting for a person is no longer stuck when its run timed out and the question was then cancelled or expired. The dispatcher looks at the job again and starts it, or asks a fresh question.
- A Work item is no longer held for a person after three tries that never reached the agent, for example because the dispatcher crashed or the working copy was missing. Those tries are recorded as dispatcher faults, and the item is retried.
- When the supervisor restarts the dispatchers, a dispatcher that is still preparing a job hands it back instead of starting the agent. The job keeps its try, and the new dispatcher picks it up.
- A restarted dispatcher can reliably stop an agent run left behind by the previous one. It keeps trying for a few seconds to record each new run's process identity, reads it the same way every time on Linux, and logs why when it cannot prove a stuck process is its own.
- A runner's log no longer grows without limit. Unchanged skip and wait reasons are logged once an hour, `dispatcher.log` rotates past 4 MB, and the supervisor trims each runner's log past 8 MB, marking where older lines were dropped.

## 0.21.4 — 2026-11-09

### Patch Changes

- Owners can now give a job one more try. Run `tedix work attempt-grant <id> --input '{"attemptId":"<failed try>","reason":"<why>"}'`, naming the failed or timed-out try it replaces. Tedix records who approved it and why, and each try can be replaced only once. Agents cannot grant tries. Runs that paused, because they were deferred or waiting for a person, no longer use up a job's tries.
- A job waiting for a person no longer stays stuck when that question was cancelled, expired, or belonged to an older version of the job. The dispatcher looks at the job again and asks a fresh question if it still needs someone.

## 0.21.3 — 2026-11-09

### Patch Changes

- When a review or check agent finishes and reports that the work is not done yet, the dispatcher no longer runs it again on the same unchanged work. It holds the item and leaves a comment, so the repair happens first and the remaining try is saved for the repaired version. Coding jobs still get one rerun, because they continue from the change they already made.

## 0.21.2 — 2026-11-09

### Patch Changes

- The dispatcher now locks each agent's working copy until it has collected
  proof of the result, then removes it itself. An agent that tidies up its
  own working copy can no longer make finished work fail.

## 0.21.1 — 2026-11-09 (not published)

The release build failed before anything was published; 0.21.2 ships this
change.

## 0.21.0 — 2026-11-08

### Minor Changes

- `work create` and `work delegate` accept `--parent <work-id>` to keep
  related Work together in the same project. Delegation reuse checks the
  originating session, destination, project and parent, and only the
  originating session can settle its delegation.

### Patch Changes

- Runners record progress when a pass and each gateway call start, so a slow
  first call no longer makes the supervisor stop a runner during startup.

## 0.20.0 — 2026-11-08

### Minor Changes

- A runner with nothing to do can now take work that another runner has not
  been able to start for 15 minutes, and Tedix says why on the Work. Work held
  after repeated failures, Work waiting on a person, and Work that needs a
  specific tool are never moved. Runner health reports now show what is keeping
  each runner idle, so the Activity view can display it.

### Patch Changes

- Runners retry reads that fail while Tedix is busy, with random pauses and a
  single logged time limit. Writes are not resent.
- A runner whose sign-in is rejected during a heartbeat refreshes it once and
  keeps the same run.
- A Devin run starts a fresh session when its recorded session is open in
  another process, instead of stopping that process.
- Runner health shows how many items are on hold and how many runs were
  stopped by the lease guard, and keeps the counts across restarts.
- A run whose lease ran out while its result was kept is restarted
  automatically. It counts as an interruption, not a failure, so it no longer
  moves the item toward the three-failure hold.
- A run that finished and delivered its result no longer fails because the
  agent's last message lacked the result block. The runner reads the outcome
  from a commit on main or from the result comment the run posted. A run with
  no such evidence still fails.
- `tedix lane serve` cleans up run folders nothing refers to and stops taking
  new work when free disk drops below 10 GB.
- Runs left behind by a stopped process are recovered so the Work can be
  retried.

## 0.19.12 — 2026-11-07

### Patch Changes

- `tedix lane serve` no longer settles a waiting lane as a failed Attempt.
  When an agent reports its Work is waiting on a date, an approval, a person
  or production access it can declare `outcome=deferred` with the reason and
  an optional recheck time. The Attempt settles as cancelled and the runner
  revisits the Work after the wait, so these items no longer pile up on the
  three-failure hold.

## 0.19.11 — 2026-11-07

### Patch Changes

- `tedix supervise` no longer restarts a runner whose pass is slow but still
  making progress. A long pass over many items used to be stopped partway and
  started again from the top, so items further down the list were never
  started.

## 0.19.10 — 2026-11-07

### Patch Changes

- a43ecdc: `tedix lane serve` now settles a lane succeeded when the Work's fix is already on `origin/main` and was landed by any admitted Attempt on that Work, such as an interactive session or an earlier dispatch, instead of failing with "No landed commit SHA". A refused commit is logged as `custody-rejected` with the reason.

## 0.19.9 — 2026-11-07

### Patch Changes

- Login renewal keeps a refresh token fenced after an HTTP error or malformed
  reply, because the issuer may already have rotated it. Only a proven
  pre-connect failure retries the same token. Recovering a lost successor
  without sign-in still requires issuer support.
- Parallel runners cache credentials separately for each agent session, so
  they no longer force one another to exchange credentials before every Work read.
- Permission cards name the agent and task and explain Allow, No and Later.
  Allow records permission for the current Work version with an editable scope.
- `tedix supervise` keeps a Mac awake while it runs. Closing the lid on battery
  still puts the Mac to sleep.

## 0.19.8 — 2026-11-06

### Patch Changes

- `tedix supervise` restarts a lane runner that stops working. About four
  minutes after a missed pass it stops the runner, starts a fresh one and
  writes the reason to `~/.tedix/supervisor.log`. The new runner picks up work
  the old one left running, so a stuck runner no longer holds up queued Work
  for an hour.
- A runner that is shutting down waits at most two minutes for running work,
  so its replacement no longer waits behind a whole model turn.
- Slow login renewals get up to a minute and one retry when no connection
  opened. If a shared runner's login can't renew safely, the supervisor tells
  the owner once, even when the gateway is down.
- Devin runners keep their declared result through the final check, so
  finished Devin work settles with the right commit.

## 0.19.7 — 2026-11-05

### Patch Changes

- Local runners no longer fail Work that its owner edits while the runner is
  getting it ready. The runner checks the Work again just before starting and
  waits for the next pass if it changed, so one early edit no longer leaves the
  Work failing on every later start.
- When a runner skips Work because it may need a person to authorize it,
  `tedix lane serve` asks the Work's owner in Tedix OS, with the exact
  Delegation comment to add. It asks once and never adds the delegation itself.
- OpenCode runners report provider progress separately from their heartbeat,
  and safely restart a turn that went silent before using any tool.
- Runner worktree cleanup no longer stops the dispatcher when a busy Mac makes
  its process check stall, and commit checks use fewer git calls.
- Database, credential and approval errors are shown as they are, instead of
  suggesting that a tool is missing.
- New `tedix lane remote-job send` and `receive` steps for controlled email
  jobs, and a safe way to inspect an uncertain email job without sending again.

## 0.19.6 — 2026-11-04

### Patch Changes

- `tedix lane serve` no longer skips Work forever after a brief server error
  while starting it. Once the retry time passes, it picks up the Attempt that
  already started, or starts the same Work again.
- Dispatcher settlement can accept an installed app revision as delivery proof
  when no repository commit applies, after reading back the workspace, app and
  revision.
- Devin lanes get scoped Work context and read back their result safely through
  the existing dispatcher, with host credentials kept outside the sandbox.
- Runner results can include the full commit SHA and short evidence links;
  landed commits are still verified before the Work settles.

## 0.19.5 — 2026-11-04

### Patch Changes

- `tedix lane serve` now finishes saving a run's result after a brief server
  timeout. If the save is cut off, the dispatcher retries it the next time that
  Work comes up, and once the old Attempt is confirmed expired it starts the same
  Work again without needing a new Work version. A failed read now waits and
  retries instead of stopping the whole pass.
- With status reporting turned on, local hook and supervisor activity now shows
  on the Office timeline. It stays separate from reply delivery, acknowledgement
  and Work completion.

## 0.19.4 — 2026-11-03

### Patch Changes

- Preserve Devin's full response so its accepted-outcome declaration reaches the dispatcher after the Work note is delivered.
- Require an explicit full accepted-outcome result before a dispatcher marks Work completed. Keep partial and undeclared results open even when a process exits successfully or lands a partial commit.
- Let queued dispatcher admission reads progress during sustained lease-renewal traffic, while keeping renewal priority and serialized calls.
- Prioritize final lane reports and Work settlement and completion alongside heartbeats, ahead of queued background reads. Keep existing permission and Attempt checks.
- Stop asking research sessions to emit a special result marker that rejects ordinary completed findings. Keep the existing human-wait and CI-recovery validation checks.
- Clarify that hook Work suggestions do not require the CLI: prefer authenticated MCP for remote operations, retain admission and identity checks, and use the CLI for local integration or compatible CLI-managed Attempts.
- Verify hook organization context without starting a Code Mode sandbox.
- Keep a chat's explicit Connect selection tenant-bound over ambient session scopes, and skip organization-less historical scope rows instead of letting them poison or misreport the routed organization.
- Explain that agents can complete their own successful non-coding verification Work without a code commit. Coding Work still requires a commit, and accepted credential, payment and external messaging actions remain owner-only.
- Stop automatic execution after three failed or expired Attempts on the same Work revision, even when summaries differ or runners restart. Resolve the blocker and revise the brief before retrying; other eligible Work continues.
- Keep ordinary Claude replies free of repeated Stop notices. Show Work focus as plain prompt context when the selected task or purpose changes, with daily reminders for missing objectives or overdue dates and no cut-off words.
- Retain cited same-Work landed commits during lane recovery when canonical
  Attempt receipts verify their original session and admission interval. Keep
  current Work contract and live Attempt fences, and preserve original custody
  in settlement metadata.
- Retry held admissions after their retry window expires, using current readiness and a fresh Attempt. Reconcile queued legacy successes through their original executor, keep active and unknown Attempts fenced, and recognize publish-boundary refactors as code work.

  Start workers that already hold an admitted Attempt without waiting for optional activity reporting.

- Keep runner and Lead duty status across supervisor restarts, retain restart delays, and verify retained process identity before adoption or shutdown.
- Report persisted supervisor duty status alongside existing lane observations, including Lead cadence, retry times and recorded restarts.
- Report current tasks, known check and retry times, and confirmed Work completions
  in supervisor health. Keep executor names configurable and preserve unknown
  activity for older reports.
- Isolate renewal tests from the user's credential journal and label test renewals.

## 0.19.3 — 2026-11-01

### Patch Changes

- Keep your team's automatic executor and model choices in an explicit routing file. Without that configuration, automatic assignments wait before launching an agent. Named assignments retain their native defaults; OpenCode requires a configured model.

## 0.19.2 — 2026-11-01

### Patch Changes

- Retain existing human Interaction waits across runner restarts and Work edits. Add an explicit verified preexisting CI recovery result without treating old commits as newly authored changes. Preserve normal coding proof, admission and completion fences.
- Wait for a predecessor runner to finish active Work during supervisor reinstall instead of exiting and triggering restart backoff.
- Retry transient renewal responses without fencing the login, record redacted HTTP diagnostics, and raise one machine-specific sign-in Decision while an uncertain login can still use its valid session token.

## 0.19.1 — 2026-10-31

### Patch Changes

- Keep the supervisor's runner records out of the runner's own directory. 0.19.0 wrote them there, and the runner read them as broken Work receipts and held new admissions; 0.19.1 stores them under `~/.tedix/supervisor/runners/` instead.

## 0.19.0 — 2026-10-31

### Minor Changes

- One background service per machine. `tedix supervise` now runs your runners, the processes that pick up accepted Work for one executor each (Codex, Claude Code, OpenCode or Devin). `tedix lane serve --install` records the runner in `~/.tedix/supervisor-runners.json` instead of creating a service of its own; the supervisor starts it, restarts it after an exit with a growing wait of at most 15 minutes, stops it when you remove it, and leaves one alone that is still running from before a supervisor restart. `tedix supervise install` takes over runners installed as their own services and removes those. `tedix supervise runners` lists them with state, process id and log.
- The supervisor can run a recurring Lead pass: every 20 minutes by default it continues one of the conversations named in `~/.tedix/supervisor-lead.json`, trying the next executor when one fails or cannot sign in, never overlapping passes. The executor used and any fallback appear in `supervisor.log` and in dispatcher health.

### Patch Changes

- Runners keep working through local limits: known quota pauses and backoffs retry on a bounded schedule instead of holding Work for good; native-session preparation and session-start timeouts do the same; Codex can route with low or zero reported allowance so backup credits are used.
- Runner results are safer: Devin result notes travel through the admitted dispatcher without credentials; an incomplete result or a delivery error counts as failure, not success; detached worker output lives in private temporary files so a crash cannot close it; result notes starting with a dash survive settlement; an OpenCode stats probe that ignores its timeout is terminated.
- Lost replies are recovered: a successful settlement whose reply was lost is closed after checking the Work's current revision and latest Attempt; a lost admission response is recovered from its exact session; expired results need fresh admission instead of staying stuck.
- Health and occupancy are honest: each runner's running state, last admission, occupied slots and repeated failure reason are published through `tedix supervise`; last admissions survive restarts and log rotation; preparation counts as occupancy; the dispatcher parent and settled receipts with reused process ids no longer consume slots; retained completion and telemetry failures appear in health.
- Shutdown and restarts are cleaner: the dispatcher drains workers without forwarding termination to them; expired native workers are recovered after their launcher replaced itself; an interrupted task keeps its checkout across retries; dispatcher-created Codex sessions resumed headless do not wait for an interactive reply.
- Sign-in: a saved access token is confirmed after an uncertain renewal without replaying a rotated refresh token; a newer saved login is adopted; rejected access pauses local runners with one sign-in Decision. `tedix login` passes the organization identifier unchanged.
- Smaller fixes: temporary catalog admission refusals are retried before any tool runs; Connect agent Work context stays bound to the selected organization; Work completion is requested after a successful settlement and retried when denied; older receipt filenames are validated and unreadable ownership data is reported; health reports go through the deployed dispatcher namespace.

## 0.18.5 — 2026-10-29

### Patch Changes

- Devin lanes preserve the selected organization so tasks run instead of opening onboarding. Failed and expired tasks back off, and three identical failures hold that Work revision even after a dispatcher restart.
- The supervisor skips unavailable session checkouts so a deleted directory cannot block answer delivery to other sessions.

## 0.18.4 — 2026-10-29

### Patch Changes

- Let the supervisor resume sessions in Documents and other protected macOS folders when access is granted. Check actual access with a short timeout instead of rejecting every protected path.

## 0.18.3 — 2026-10-29

### Patch Changes

- Local dispatchers can finish tasks that explicitly request a versioned organization skill result using evidence from that Attempt. Repository changes still require a landed commit.
- Let the supervisor resume Devin without an interactive workspace trust prompt. This resume bypasses the trust check and keeps existing permissions and sandbox settings.

## 0.18.2 — 2026-10-29

### Patch Changes

- Local dispatchers check for ready work before cleaning up old runs. Cleanup preserves unfinished work, settled failures can retry without a Work edit, and checkout progress no longer overflows process buffers.
- Devin lanes keep their dispatcher-provided Tedix CLI identity and leave the shared plugin sign-in unchanged when creating or resuming a session.
- The supervisor can wake bound Devin and OpenCode Lead sessions, preserving their native session IDs and delivery receipts. It leaves busy sessions to their hooks, reads context and sign-in state locally, and reports checkouts blocked by macOS privacy protection.

## 0.18.1 — 2026-10-28

### Patch Changes

- Devin tasks started by `tedix lane serve` now get the project's dependencies installed before Devin starts, so they can run checks and push their finished work. If the pre-push checks crash because a module is missing, that no longer counts against the push retry limit.

## 0.18.0 — 2026-10-28

### Minor Changes

- `tedix agent start` no longer creates an "External agent …" API key. A new agent gets its own M2M identity, limited to the MCP tools it may use, and that identity opens its sessions and runs its Work. Profiles that still carry an API key keep working in this release; the next minor release stops accepting them, so run `tedix agent start` again on each machine and revoke the old key.

### Patch Changes

- Notices from Home and delegated tedi runs reach the Claude or Codex session that started them.
- Sessions keep their established profile workstream when they are regrouped. "Your week" is built from dated session activity with exact sources, not from unverified model claims.
- Generated Code Mode arguments escape script-closing tags and Unicode line separators for Home reads, flows, skills, external-agent calls and result paging.
- Concurrent CLI processes wait less for the credential lock, so credential writes no longer stall.
- `tedix work --help` calls cases epics, matching Tedix OS. The `case-*` commands are unchanged.
- Local executor briefs include matching approved lessons before launch, without relying on host hooks.
- Owners can enable Tedix OS for an existing organization through the `complete_os_onboarding` tool in Code Mode with app-write scope; platform administration is no longer required. Active owner membership is still required.
- Local hook processes share pre-tool lesson catalog reads for 30 seconds, reducing owner gateway traffic while keeping prompt-time lessons live.

## 0.17.12 — 2026-10-27

### Patch Changes

- `tedix lane serve` no longer holds code Work just because its text mentions consent, credentials, tokens, sign-in, sending, publishing or deleting. A lane asks for the owner's Delegation comment only when the item tells the executor to do a human-reserved act itself: grant or revoke consent, issue, rotate or enter credentials, pay, send an outside message, publish, delete live data, sign an agreement or change a live customer's settings. Prohibitions such as "no consent, payment or publication" do not count as requests.
- `tedix lane serve` still holds such an act when it follows an urgency idiom ("do not wait — send it to the customer"), is written in German, uses a synonym ("wire money", "post on LinkedIn", "push the secret", "drop the table"), is stated as an outcome ("done when the invoice is paid"), or hides the verb behind look-alike or invisible characters.
- `tedix logout` revokes the stored sign-in at the authorization server before removing the local login, and warns when it cannot. The Descope AIH drift audit reports each resource's token lifetimes and flags wildcard client-metadata domain policies.
- Task boundaries show the selected Work, its active objective, success signal and days left, with a dated parking prompt when no active objective applies.
- Help text calls the Feed "Activity" and the Deck "Decisions"; `tedix flow` says "automation" instead of "workflow". The `tedix feed`, `tedix deck`, `tedix flow` and `tedix workflow` commands keep their names.
- CLI help describes Tedix as a platform for agents, apps, and work, and tedis as agents.

## 0.17.11 — 2026-10-26

### Patch Changes

- Local agent dispatchers take Work again. Since 0.17.10 they skipped every Work Item because they read the short `tedix skill show` preview of their standing rules; they now read the rules in full.

## 0.17.10 — 2026-10-26

### Patch Changes

- A Claude Code session that an older CLI saved under a Codex-named identity now uses its own Claude identity, so `tedix agent start` and `tedix work start` work without borrowing another agent's name.
- Cloud agent setup for Claude, Codex and Devin uses one shared bootstrap command.
- `tedix skill find`, `tedix skill schedule` and `tedix skill edit` let you search skills, see when one runs next, and update its files. `tedix skill list` shows long lists in full, and `tedix skill inspect` shows failed steps first.
- `tedix skill show` prints a short summary instead of failing on large skills; `--file` prints one file in full.
- `tedix work create` accepts `--description` and `--owner`.
- `tedix work move <id> --project <uuid>` moves a Work Item to another project (owners and admins).

## 0.17.9 — 2026-10-26

### Patch Changes

- When a chat starts, the agent opens its own session on its first Tedix call, so audit records name the exact agent and model.
- `tedix work --help` shows `--project <id>` for listing one project's Work.
- `tedix work neighbours` and `tedix work who` point you to `tedix who --paths <files>` instead of failing.

## 0.17.8 — 2026-10-26

### Patch Changes

- Once you approve a new agent's first sign-in, `tedix agent start` now uses that approval instead of asking for a new one every time. This lets the local Claude Code, Devin and OpenCode dispatchers start work again.

## 0.17.7 — 2026-10-26

### Patch Changes

- Local dispatchers for Claude Code, Devin and OpenCode take work again. A new agent's first sign-in waits for the owner's approval and continues once it is given, instead of asking for a new approval on every try.
- `tedix agent start` says when it is waiting for your approval and names the request.
- `tedix work start` explains which part of the agent's identity is missing and prints the one command that fixes it.
- `tedix work complete` explains when an agent may complete its own Work (its own successful attempt with a commit; not credentials, payments or messaging).
- `tedix work heartbeat --watch` recovers when a credential is withdrawn early instead of stopping.
- Lane folders start from the latest main, and clean source checkouts fast-forward without touching local work.
- The session-start hook tells the agent its session id, so audit records name the agent.
- `tedix decide` works without extra setup; `tedix factory --max-proposals` rejects a blank value; `tedix learn import-sessions --limit` stops reading once it has enough.

## 0.17.6 — 2026-10-25

### Patch Changes

- Each coding agent (Claude Code, Codex, Devin, OpenCode, Cursor) now gets its own agent identity on your machine, so its work is credited to the right agent. Sessions already started keep their identity. First-time setup finds your organizations again.
- A local dispatcher no longer gives up on a lane when Tedix is slow to confirm the start; the lane launches and reports on its next check-in.
- `tedix work create` and `tedix work accept` now honour `--executor`, so delegated Work reaches the right dispatcher. Unknown executor names are rejected up front.
- Lanes keep their Work's name in status reports, and expired lanes stop cleanly.
- `tedix flow run --param` keeps values like `Infinity` or `1e999` as text instead of turning them into empty values.
- A broken skill no longer hides your other OpenCode skills.
- `neighbours` rejects a missing `--hours`, `--paths` or `--session` value, and `work list` rejects an unsafe offset.

## 0.17.5 — 2026-10-25

### Patch Changes

- When Tedix is busy and asks your sign-in to slow down, a local dispatcher now waits and carries on instead of failing every check. A local cache that kept growing now cleans itself up.
- Work handed to a local coding agent now tells it exactly how to sign its commits, so its finished fixes are no longer refused when it pushes them.

## 0.17.4 — 2026-10-25

### Patch Changes

- A local dispatcher no longer gets stuck on Work whose earlier start failed: it tries again in a fresh folder and keeps the old one for you to inspect.
- A local dispatcher can now run Work that only mentions sign-ins or credentials once its owner posts the delegation comment for that version. Consent, MFA and password steps still stay with a person.

## 0.17.3 — 2026-10-24

### Patch Changes

- The CLI keeps your saved access permissions when it renews a sign-in, including when a request is retried.

## 0.17.2 — 2026-10-24

### Patch Changes

- `tedix lane serve --accept-proposed` lets a local dispatcher accept proposed Work in its pinned project when the Work is assigned to its executor and says what done looks like, so a scheduled shift can file fix and scout Work without a person accepting each item.
- The session-start hook tells a session with no selected Work to claim one before editing, with the exact commands, and reminds it that every commit needs a `Work-Item:` line.
- Lane names show in hook reports, which link to the launcher's session and Work item; a lane without a name uses its Work title.
- Flow plans and generated skill manifests keep titles, descriptions and parameters exactly as written, including YAML punctuation, line breaks, a parameter named `__proto__` and very large integers.
- `skill run` rejects a file and points you to `flow run --file`; invalid watch durations, Home event cursors, `learn import-sessions --limit` values, oversized neighbour windows and out-of-range Work expiry are rejected with a clear error instead of being silently changed.
- Browser login stops waiting when its local callback is gone and tells you how to restart from the terminal, and rejects a callback that selects the same organization twice.
- Dispatcher cooldowns stay valid when an executor reports an oversized retry delay.

## 0.17.1 — 2026-10-23

### Patch Changes

- The installer no longer adds a folder you chose with `TEDIX_INSTALL_DIR` to your shell profile. It prints the line for you to add instead, so temporary installs stop leaving broken entries behind.
- `tedix agent start` now says why a sign-in was rejected: a key already used with other settings, a rate limit, or a missing account, each with what to do next.
- Cloud agent sessions can start from environment credentials without an owner login, and stay signed in during long commands.
- An organization you name explicitly is used even when your sign-in doesn't select one, and the CLI explains how to supply a missing one.
- Number options that are too large to handle safely are rejected instead of silently rounded.
- Unknown options in `learn context`, `review` and `onboard` show that command's help and the closest supported flags.
- Agent activity stays fresh while a tool runs, permission summaries are written in plain words, and unattended lanes no longer send you desktop notifications.
- Devin's sandboxed pushes can record their queue receipts, and machine-readable output stays valid across lane briefs and `learn` help.

## 0.17.0 — 2026-10-22

### Minor Changes

- Record an agent's decisions with `tedix decide`, track how they turned out with `tedix decide outcome`, and review recent decisions and results by decision class with `tedix decide list`. Recording grants no authority; decisions that need a person still go through approvals.
- Route `any-local` Work across Codex, Claude Code, OpenCode and Devin using configured capabilities and model preferences. Track native usage, preserve executor cooldowns across restarts, and recover interrupted sessions before assigning fresh work.

### Patch Changes

- Reject OAuth tokens when either supported scope claim exceeds the granted permissions.
- Read large gateway results in full for `tedix code`, `tedix status`, `tedix tail` and transcript commands by retrieving stored result pages. Results that could not be stored still report truncation.
- Hold repeated lane admission failures after three attempts despite changing diagnostic details. Retry commit verification when origin is unavailable and retain the live Attempt for later verification.
- Show command-specific typo suggestions and help pointers for unknown options in `learn` subcommands and `neighbours`.
- Support OpenCode decision capture, request recording, reply wakes and turn-status reporting through the existing hooks and opt-ins. Prevent an old reply listener from waking a newer turn.
- Align JSON support with machine-readable help, including streaming channel and Work heartbeat output. Reject JSON for human-only commands before side effects and accept the global JSON flag in hook and lane commands.
- Remove the singular `tedix workspace` alias; use `tedix workspaces`.
- Retry temporary gateway access-check failures at most twice, respecting the advertised wait and command deadline. Retry a busy agent-session backend up to three times.
- Retry temporary Attempt-authorization failures at most twice within the command deadline, only when the gateway confirms nothing executed.
- Retry temporary autonomous-action-policy read failures at most twice, respecting the advertised wait and command deadline, only when the gateway confirms nothing executed.
- Expand the bundled session guide with Code Mode evidence, multi-step work, visual answers and payments.
- Preserve successful lane results when a delayed lease timer fires, while still expiring interrupted child processes.

## 0.16.0 — 2026-10-21

### Minor Changes

- Support OpenCode's native `ses_` session IDs in the session-start, prompt-context and situational-recall hooks with `--host opencode`. Recognize `TEDIX_AGENT_SESSION=opencode:<id>` as an OpenCode agent session.

### Patch Changes

- Ignore non-object JWT payloads when decoding CLI status and workspace metadata.
- Keep Home submission recovery reads within the caller's timeout and preserve reconnect guidance without resending an uncertain submission.
- List available organizations with exact `--organization` flags when a Connect command needs a selection. Use the workspace's saved default organization while it remains selected.
- Accept current Work disposition values in interaction-list responses so inbox and checkpoint reads can decode them.
- Keep stored logins renewable after refresh failures that reach no server, such as offline, DNS or refused-connection errors. Require a lane's cited commit to be newer than its starting point before counting it as that lane's landed result.

## 0.15.1 — 2026-10-21

### Patch Changes

- Prevent shared logins from being invalidated when a login refresh is interrupted or its result cannot be saved. Record refresh attempts before sending them, refuse to replay a token after an uncertain result, and reject stale credential saves. An uncertain refresh requires signing in again; successful refreshes continue normally.

## 0.15.0 — 2026-10-21

### Minor Changes

- Create expiring cloud-agent bootstrap keys with `tedix agent mint`, with platform setup instructions.

### Patch Changes

- Resolve the correct session for Codex lanes launched from Claude Code and Claude Code lanes launched from Codex. Register harnesses without a dated model snapshot using an explicit unpinned version, and read Codex's harness version from `CODEX_VERSION`.
- Read Needs-you cards at session startup, link to the active organization's OS host and the card's source, and support `TEDIX_OS_URL` for self-hosted installations.
- Allow sandboxed Devin checks to read environment examples while keeping real environment files and all environment-file writes denied. Keep temporary files and package caches inside the lane worktree.
- Allow sandboxed Devin lanes to stage, commit and use the guarded push queue in their own worktree while keeping peer worktrees, credential paths and raw pushes denied.
- Retry gateway HTTP 429 refusals up to twice after the advertised wait, within the command's deadline, including writes refused before execution.
- Reduce gateway traffic with a five-minute Work descriptor cache, less frequent lane telemetry and a shared rate-limit cooldown. Keep authorization and current-state checks on the server.
- Refuse to attribute Work writes to an inherited peer harness session when the session is ambiguous; use `TEDIX_AGENT_SESSION` to select one explicitly.
- Recover stale dispatcher worktree destinations without losing files, hold unchanged Work revisions after three identical admission failures, and filter local executors before pagination. Attach verified commits from `origin/main` to lane settlement; coding Work without a landed commit settles as failed.
- Name the command and nearest flag in unknown-option errors. Accept `--body`, `--message` and `--text` for Work comments, and document create descriptions and comment aliases.
- Forward `tedix work list` filters to the board, reject unknown filter values with the valid list, and show the next-page offset when rows remain.

## 0.14.0 — 2026-10-20

### Minor Changes

- Read and decide attention cards with `tedix deck list|show|decide`, and read the activity feed with `tedix feed`. Reads report whether results are complete; decisions check the card version and your permissions.
- Run Devin CLI as a local Tedix harness, with session identity, sandboxed lane execution, executor selection, and hooks and MCP setup.

### Patch Changes

- Retry rejected dispatcher admissions with bounded backoff after checking canonical Attempts. Keep failure details in receipts, logs and a Work comment, and explain when delegation needs an accountable user owner.
- Fix Deck decisions and Deck and Feed routing on Connect. Headless decisions save feedback and interaction responses; actions requiring approval point you to OS or Home.
- Apply the shared critical-action checks to autonomous coding lanes, including payment and publishing aliases.
- Use Tedix's shared OAuth consent flow for Devin without a client secret.
- Protect credential paths and private transcripts in Devin lanes, reject unsupported Git filter drivers, and restore clean project hooks on retries.
- Save Devin sessions before their first turn resumes, record the executable version, and pass the session identity to child CLI calls.
- Avoid duplicate turn capture when Devin plugin hooks and Tedix-managed hooks are both installed.
- Use the runner's CLI in Devin hooks, allow scoped inspection commands, and report permission rejections as failed lanes even when Devin exits successfully.
- Use Devin's native Smart mode to assess routine shell probes within scoped lanes.
- Keep FYI agent updates in chat instead of opening decision cards.
- Show up to three fresh Needs-you decisions in session hooks, scoped to the active organization with delivery receipts. Set `TEDIX_NEEDS_YOU=0` for quiet operation.
- Keep Claude Code and Codex hook configuration separate from Devin plugin discovery.

## 0.13.3 — 2026-10-19

### Patch Changes

- Other sessions can recall new lessons without waiting for shared documents or delivery tracking. Explicit per-turn instructions are excluded from preference capture.
- Strip credentials and URL queries from feedback repository metadata, and redact credentials in quoted URLs before extraction or upload.

## 0.13.2 — 2026-10-18

### Patch Changes

- Allow six seconds for live lesson validation on busy gateways. Lessons still require successful validation; hook tracing now includes this read's timing.

## 0.13.1 — 2026-10-18

### Patch Changes

- Feedback capture uses the local Codex model when an installed Claude CLI is unavailable or has reached its usage limit. Unsent candidates remain local for retry.

## 0.13.0 — 2026-10-18

### Minor Changes

- Opt-in hooks capture reusable corrections and preferences as private lessons with supporting quotes. Other coding sessions check for new lessons on their next turn.
- Preview Claude memory notes with `tedix learn import-memory`, then import a selected set of feedback or project notes.

## 0.12.1 — 2026-10-18

### Patch Changes

- Hooks read local authentication status directly, so a busy host can check board priorities without waiting for another CLI process to start.

## 0.12.0 — 2026-10-18

### Minor Changes

- Send cloud commits to a local agent through Work, preserving authorship and checking admission before import and push. Configured supervisors can pick up these handoffs.
- Run Codex and Claude assignments from one shared local dispatcher with `tedix lane serve --executor any-local`.

### Patch Changes

- Keep the organization selected through `TEDIX_ORGANIZATION` when external agents record Work activity, so later hooks resolve the same context.
- Each prompt can show up to three accepted Work priorities for this coding harness and project. Cached priorities expire after 30 seconds.
- Delegation instructions name the assigned Codex or Claude executor when an owner's note is required.

## 0.11.2 — 2026-10-18

### Patch Changes

- Lessons distinguish numbered project names and short alphanumeric terms, so prompts receive the matching lesson.

## 0.11.1 — 2026-10-18

### Patch Changes

- Plugin context follows the active organization and project and shows only this chat's unfinished requests. Unavailable and unchanged shared content stays quiet.
- Lessons match the current task and are verified live before they reach the assistant. Prompt text stays on this computer.
- Work context stays current during heartbeats and clears after settlement, including direct Code Mode calls.

## 0.11.0 — 2026-10-18

### Minor Changes

- Run accepted Codex and Claude Code Work from your Mac with `tedix lane serve`. Install it as a background service with `--install`, or use `--coordinated` to follow selected Work across projects.
- Launch agents through `tedix lane run` to see their progress, tool use, usage and estimated cost on the Agents board. Failed result uploads remain available to retry.

### Patch Changes

- Resumed Codex lanes stay in their isolated checkout, including when the dispatcher starts from your home directory.
- Work updates include stale lanes and expired Attempts for lanes registered with your normal CLI connection.
- Session context points to automatic request filing and the correction review queue.
- Relevant lessons appear before edits and commands and in lane briefs. Lane failure reports retain where delivery failed so repeated problems can inform fixes.

## 0.10.2 — 2026-10-17

### Minor Changes

- 4e86b48: `tedix lane done --needs-user "<next click>"` puts a result that needs your action in your private Needs you inbox. Use `--request-id` to update the original request.
- d477914: Register local Codex and Claude sessions with `tedix lane start`, keep their Work Attempt alive, and finish with `tedix lane done` or `tedix lane fail`.

### Patch Changes

- b46453d: Work Attempt worktrees default to the repository's `.worktrees/` directory. Finishing Work removes only this session's clean worktrees whose commits are on remote `main`; worktrees with uncommitted or unpublished work are kept.
- c52cf22: With decision capture enabled, local session activity appears in your selected organization unless you disable status reporting. Unclassified chat text stays in the originating chat and private request ledger.
- a9f0703: Skip scheduled job and system notification prompts when capturing session requests.
- 1e3db70: Concurrent CLI processes share a lock when renewing your connection and reuse the renewed access token. Invalidated refresh tokens produce one error without repeated retries.
- fdbd39a: Tedix detects stopped coding sessions and delivers requests through their registered host channel. A detached heartbeat no longer makes a stopped session look active.
- b0e1069: Private lesson proposals retain Codex tool names, denied actions and command recovery evidence. Starting, clearing or compacting a chat restores the compact Open requests list.

## 0.10.1 — 2026-10-17

### Patch Changes

- 3d06f60: Useful profile suggestions keep the same inbox identity across updates. Tedix keeps at most three open and avoids adding duplicates when it cannot read the inbox.
- 58d6498: Claude and Codex can receive an update when Home or delegated work finishes, fails or needs your input. The update names the conversation and tells you how to open its result.
- 01fbcba: Your personal profile is saved in your private workspace, visible only to you and your own tedis and agents.
- bb11acc: Accepting a profile suggestion starts its first step: handing a task to a tedi, preparing a factory for you to switch on, or drafting a document. Accepting twice does not start it twice. Re-running your profile keeps existing workstream sections and names only facts found in your sessions.
- 7fad22b: Your profile opens with “Your week in Tedix,” groups related work into up to 12 workstreams, and offers three next steps based on your goals and what matters now. Work links need evidence, and suggestions that no longer fit are withdrawn.
- c15827b: When Tedix suggests work from your sessions, it checks older completed work first and verifies which existing task a suggestion belongs under. It tells you to open Work > Needs you to accept or decline suggestions.
- 42794dc: An agent can no longer run login and replace your shared connection. Login requires a human terminal. When a sleeping Mac briefly wakes, Tedix waits to renew the connection without asking you to sign in again.
- 729aceb: Your Needs you list stays quieter: uncertain agent summaries stay out, questions keep the identity of the chat that asked, and unanswered onboarding suggestions expire.
- 2624634: Starting, clearing or shortening a chat brings back unfinished requests and questions waiting for your answer.
- 5b6d824: New Work can use its project's purpose automatically. Tedix explains when that purpose takes precedence over the usual short-lived task defaults.
- 4b1785c: When a captured turn cites a commit, Tedix reads its local details so request status checks can use the original completion evidence.
- f4bcfd7: With decision capture enabled, Tedix keeps a private list of your requests and the agent's promises across Claude Code and Codex chats. If sending fails, it keeps the message for another try. Before each prompt, the agent sees recent open requests from this chat and earlier chats in the same repository. Request completion needs supporting evidence. You can see the list in Work > Needs you > Your requests.
- f011e96: Request status checks receive the full redacted agent turn, including reports from supporting agents.

## 0.10.0 — 2026-10-16

### Minor Changes

- 331ee60: You can use `tedix channel claude` to receive Tedix comments, questions, task updates, approval requests and failed-run notices in Claude Code. Start Claude Code with `--dangerously-load-development-channels server:<name>` to enable delivery.
- 80b9029: You can use `tedix channel codex <thread-id>` to receive Tedix updates in a Codex conversation. If the conversation is not open in a window, Codex continues it in the background. Notices include the command to read the relevant task.
- c3a731f: You can use `tedix learn onboard`, `tedix learn context` and `tedix learn review` to compare work from your local Claude Code and Codex conversations with your organization's board. New tasks are added only after you accept them. Analyzing your conversations no longer overwrites other members' shared notes, and importing conversations also includes preferences saved in your local agent memories.
- 1821ba5: You can use `tedix learn profile`, also included in onboarding, to create a private “What Tedix knows about you” document from your local Claude Code and Codex conversations. It covers your projects, unfinished work, collaborators and working preferences, and proposes three ways Tedix can help in your inbox. It includes conversations with supporting agents and background runs, reuses saved summaries on later runs, and keeps the original conversations on your machine.
- be22aa6: `tedix learn onboard` now runs in the background, so you can keep using your terminal. Use `--wait` to wait for it, or run it again to continue an interrupted run. Proposals show their source conversations in your Tedix inbox; accept or decline them in Tedix OS, chat or `tedix learn review`. Accepting creates the proposed tasks, and declined proposals stay dismissed across machines. Three or more related tasks without a matching project or larger task are proposed together under one larger task.

### Patch Changes

- c6dacfe: `tedix agent --help` now tells you to include `--idempotency-key` when finishing with `--no-handoff-reason`.
- 69ef37c: Error messages now give you a clearer next step. `tedix code` reports failed tool calls even when your program hides them, and tells scripts the command failed. Work commands explain how to register your agent, use the owner's login when required, or select a task. Factory status includes run IDs, errors and the command to investigate. Workflow lists no longer fail because the response is too large. Unsupported connection options on local commands show you the command to use instead.
- 139fdfb: You can select a workspace on local commands. Repeated activity warnings now appear once with the run ID, and conversation lists and deletion confirmations are shorter and easier to read. Use `--json` for the full result.
- 14c63bc: `tedix channel` notices now tell you when someone answers a question and include the `tedix work interaction-get` command to read the answer.
- 842a7b0: `tedix chat` now shows one clear approval prompt when a change needs permission. Replying `approve` or `reject` in the same conversation resolves it.
- 94ef77a: When you start Codex from a Claude Code terminal, `tedix agent status`, `tedix agent finish` and `tedix work` now find the correct Codex session.
- fbbedf5: Work commands can still check their results when tool descriptions leave out result details. When looking up a tool in Code Mode, you now get its required inputs by default and can request result details separately.
- b3da605: You can schedule a factory to run hourly or every few hours. Use `tedix factory create --output` to append each run's summary to a Tedix document or sheet.
- ebfe230: You can pause, resume or archive a factory from the command line. Creating a factory, including a preview, now shows who will own it and the limits of the report it can produce.
- be95a25: Factory errors now show what went wrong in plain text. Factory status clearly marks paused schedules and tells you how to read a run with `tedix skill status <runId>`. A creation preview explains that the next run time is set when you create the factory, and factory help points to the pause and archive guide.
- 64da56d: `tedix factory status` now lists factories needing attention first and ends with a count for each status.
- 6bfc447: Weekly factories no longer appear to have missed a run between scheduled runs. Turned-off schedules show as `paused`, and factories with failed or missing runs appear in red.
- efbbc94: `tedix learn onboard --dry-run` now quickly previews local conversation counts and topics without using a model. Add `--with-model` for a full preview, which takes a few minutes.
- 0b6f5e8: `tedix skill status` and `tedix flow status` now correctly report a failed run instead of saying the status check failed. They show the failing tool and its error on one line.
- 8af3f94: `tedix learn` can now use your local Codex installation when Claude is unavailable. `tedix learn context` considers all your organization's projects, adds specific tasks under broader open work, and keeps related tasks in the same project. People's names are removed from conversation titles before those titles leave your machine.
- b731225: `tedix work interaction-cancel` now confirms that your requested cancellation succeeded instead of reporting an error while reading the result.
- 3d1f821: Commands that delete or cancel something can now finish after you confirm them on both newer and older Tedix connections. Your confirmation applies only to the action you approved.
- c2bbe95: `tedix rename "<conversation id>" <title>` now correctly handles quoted conversation IDs containing spaces, so those spaces no longer change the title.

## 0.9.2

### Patch Changes

- a494e82: `tedix factory create` no longer requires `--owner`; without it the organization's default tedi owns the factory.
- c4aeafb: Inject preferences and lessons once per session, refresh on content changes, and retry a failed lessons read once within the hook budget. Updated plugin hooks allow full initial context while retaining the smaller budget for older installed hooks.
- 7564507: Skip draft waiting for unattended Codex exec runs and cap the default attended Stop wait at 90 seconds.

## 0.9.1

### Patch Changes

- 4bdf527: `tedix factory status` without a slug no longer fails with "result truncated by gateway" when an organization has many factories; the overview now fetches only the fields it prints.

## 0.9.0

### Minor Changes

- a25aba1: Add `tedix factory create --goal "..." --owner <tedi>` to build a factory in one call: a Work project and objective, a daily scheduled lane skill from the `report` template, and a standing health Work Item. Re-running it with the same slug changes nothing. Add `tedix factory status [<slug>]`, which gives each factory one verdict (healthy, idle, failing, not_firing or pending) with its recent runs and what each delivered.
- 9602683: Add `tedix mcp call <method> [--params <json>] [--header <name=value>]` to send one raw MCP JSON-RPC request, such as `events/list` or `events/poll`, to the selected workspace's gateway with the stored login. The token stays inside the CLI and is never printed.

### Patch Changes

- f54abec: Start the detached login renewer without a shell, and keep `tedix learn` from stalling on commands made of repeated `0=` assignments.

## 0.8.19

### Patch Changes

- c6d9d40: Decision capture records turns and replies in Claude Code background sessions (`claude agents`). They report themselves unattended, so since 12 October no question or reply from them reached Tedix.

## 0.8.18

### Patch Changes

- aeae574: Keep the shared login alive when a host kills a timed-out hook or the Mac drops back to sleep. Login renewal now runs outside the hook's process tree and does not start while a sleeping Mac is briefly awake in the background. Each renewal is recorded in `~/.tedix/renewals.log` without secrets, so a future logout names the process that caused it.

## 0.8.17

### Patch Changes

- 4301f2c: External-agent sessions accept the organization slug (for example `TEDIX_ORGANIZATION=tedix`) as well as its UUID, so launched workers no longer need `--organization <uuid>`.
- 9c7139d: `tedix work heartbeat --watch` now keeps renewing through a timeout, dropped connection or 5xx error while the confirmed lease lasts, and prints why it stopped, including when it reaches its horizon (the number is the total run time, not the interval).

## 0.8.16

### Patch Changes

- a2633c6: Use the requested agent harness's native session ID during agent bootstrap, preserving explicit session overrides and refusing mismatched or missing identities before credential exchange. A Codex worker launched from Claude no longer registers under the launcher's Claude session.
- 7f1a27e: Renew a stored login in a detached process, so a command killed during renewal (for example by a hook deadline) no longer loses the rotated refresh token and logs out every session on the machine. The renewal deadline now also covers the response body.
- bced0f9: `tedix learn analyze-sessions` no longer reports polling loops (`until … sleep`, `gh run watch`, `--watch`) as long stalls, and names a command that starts with a variable assignment by the command it runs instead of "shell". `tedix -w <workspace> learn …` now says to put options after `learn` instead of failing with "Unknown option".
- c30b700: `tedix update` and `install.sh` now retry release metadata reads and binary downloads up to 3 times on connection, DNS, timeout and 5xx failures, and on final failure name the failing URL, the error class and a next step instead of "Unable to connect".
- 17bb9db: `tedix work context --json` now includes the Work Item's project name and brief.

## 0.8.15

### Patch Changes

- c258df1: Agent hooks now read, acknowledge and record Tedix OS answers and drafts through Code Mode, which takes about 2 s instead of 5 to 14 s. Acknowledgements fit their 3-second hook budget, so a delivered answer no longer stays listed as undelivered.
- 4b43ffe: Native `tedix work` verbs reuse the gateway's catalog bootstrap for up to 6 hours instead of fetching it on every command, and read verbs (`get_*`/`list_*`) send their call alongside the catalog checks, using the answer only when the checks resolve the same tool. A warm read now takes one round trip instead of three.

## 0.8.14

### Patch Changes

- 108570a: A failed tool call no longer clears the saved gateway discovery answer unless the failure shows the gateway's protocol changed. Commands such as `tedix ask` stop paying an extra 1-2 s discovery round trip after an unrelated error in another `tedix` process on the same machine.
- 201062b: Reading your undelivered Tedix OS answers now uses Code Mode, which takes about 2 s instead of 5 to 14 s. The background supervisor no longer misses its 15-second deadline and skips delivery when the gateway is busy.

## 0.8.13

### Patch Changes

- 11b05d0: On macOS, `tedix update` re-signs the installed binary with a self-signed code-signing identity named "Tedix CLI (local)" when you have created one, so a Full Disk Access grant for the background supervisor survives updates. Tedix never creates the identity. `tedix supervise install` points at the new guide until the binary is signed.
- 4b41d14: The background supervisor no longer attempts a headless Codex or Claude Code resume in a macOS privacy-protected folder such as Documents, where it always failed with "Interrupted system call". It logs the Full Disk Access grant, or the checkout move, that makes the resume possible.

## 0.8.12

### Patch Changes

- 9b0ffdb: The background supervisor no longer runs its delivery reads inside folders that macOS privacy protection guards, such as Documents, Desktop, Downloads and iCloud Drive. Those reads always timed out there, so answers and drafts were not delivered to sessions in a checkout under `~/Documents`. They now resolve at once from the session's default binding.

## 0.8.11

### Patch Changes

- b3e1c99: `tedix work` commands look up a Work tool's catalog entry and schema in parallel, saving one round trip per command.
- fcb9512: The status hook now recognizes Codex side threads that carry their parent chat's transcript, such as prompt suggestions, and keeps them off the Agents board. A Codex session's end is now filed under Codex rather than Claude Code, so its board row closes instead of leaving a stray Claude Code entry.

## 0.8.10

### Patch Changes

- c720870: The status and decision-capture hooks now ignore Codex side threads that Codex never saves, such as prompt suggestions and memory consolidation. These threads no longer appear on the Agents board as separate sessions or post raw JSON summaries.

## 0.8.9

### Patch Changes

- dce7e02: Commands reuse the gateway's protocol discovery for six hours, so `tedix ask` and other commands skip one round trip before their real call.

## 0.8.8

### Patch Changes

- 464bef8: Agent status reports now carry the session name and its bound project and Work item.

## 0.8.7 — 2026-10-11

### Fixed

- Register accepted Work for pickup by its named existing Codex chat with
  `work handoff --host codex --to codex:<chat-id> --launch`. The supervisor
  checks the chat's organization, project, idle status and Work readiness
  before delivery, and preserves receipts across retries and restarts.
- Delivery is confirmed only by the complete message in a received user
  message. Diagnostic commands or assistant text quoting it cannot count
  as delivery. An uncertain queued message prevents a duplicate turn.

## 0.8.6 — 2026-10-11

### Fixed

- A turn that asks you for nothing is closed by the server as acknowledged
  instead of waiting for a tedi "carry on" reply, so sessions stop
  ping-ponging over status lines. The `await-reply` hook stops waiting on
  such a question without waking the session, and a closure recorded with no
  delivery is never read back as your answer.
- The supervisor resolves a session's local context in-process, keeping the
  originating chat and organization selection.
- Automatic Codex continuation requests open only for stored chats that can
  receive an answer; unavailable or archived chats keep their message in the
  chat without a question or draft.

## 0.8.5 — 2026-10-11

### Fixed

- Answers stay with the chat that asked. The supervisor no longer creates
  another Work Item or chooses another chat after two hours of waiting.
- Codex answers use the transcript identified by the host, rather than a
  guessed filename. Missing or unavailable chats wait without a false
  delivery acknowledgment.
- Uncertain Codex queue deliveries survive retries and restarts without
  starting a duplicate turn when withdrawing the queued message fails.
- `work interaction-respond --no-deliver` closes a status update without
  waking the asking chat. The Office labels it "Closed (no delivery)".

## 0.8.4 — 2026-10-11

### Fixed

- The prompt-context hook is fast again: a cold turn takes about 3 s and a
  warm turn under a second (it took 16 s and Claude Code discarded its output
  after 15 s). Slow-changing context (preferences, lessons, organization) is
  cached under `~/.tedix/hook-cache` for 10 minutes; per-turn reads run in
  parallel with short timeouts and fail on their own. `TEDIX_HOOK_TRACE=1`
  prints step timings. The bundled plugin raises the hook timeout to 30 s.

## 0.8.3 — 2026-10-11

### Fixed

- `tedix supervise` no longer changes its own working directory to read a
  session's context; under launchd that failed every check with a `getcwd`
  error, so no answers were delivered overnight. Reads now run in the
  session's checkout directly.
- A failed CLI read names the exit code or signal and the end of the child's
  error output, and the supervisor log says why undelivered answers could not
  be read.

## 0.8.2 — 2026-10-10

### Fixed

- A tedi's automatic reply now answers its question on the server in the
  tedi's name, so the question leaves your "For you" inbox instead of lingering
  as an open ask. Your own later reply, typed in the chat or in Tedix OS, is
  still recorded and delivered to the session as a correction. The hooks and
  `tedix supervise` record each delivery once with the new
  `tedix work interaction-draft-delivered` verb.

## 0.8.1 — 2026-10-09

### Fixed

- Answers you give in Tedix OS now reach the session that asked. The hooks hand
  a session every pending answer to its questions, not only the newest, and
  record the delivery. `tedix supervise` resumes a closed Claude Code session in
  the background with the answer, delivers to Codex by queue or resume, and
  after two hours hands an undelivered answer to your lead session as a
  delegated Work Item. New verbs: `tedix work interaction-undelivered` and
  `tedix work interaction-ack`.
- `tedix work` errors say why a Work tool cannot be called: an alias names its
  canonical tool, a missing scope lists what is required and missing, and a
  gateway problem says whether the catalog is unavailable or the organization
  does not match.
- The Work interaction guidance names the response kind each request kind
  takes, instead of telling agents to acknowledge every request with
  `coordination_update`.
- `tedix supervise install` reinstalls over a loaded LaunchAgent: it waits for
  the old job to unload, retries, and confirms the job before reporting success.
- A session with no status update for 12 hours counts as ended; `tedix hooks
  status` and `tedix supervise` remove status files untouched for 7 days.

### Added

- `tedix work delegate "<title>" --done-when "…" --via subagent|session`
  registers a lead session's hand-off as an accepted Work Item and comments the
  brief; `--done <id> --note "…"` records the outcome and completes it. The
  prompt-context hook lists that session's open delegations (at most eight).

## 0.8.0 — 2026-10-09

### Added

- `tedix supervise` delivers a tedi auto-reply that arrives after a Codex
  session stopped waiting for it: to an open Codex window, or by resuming the
  session in the background. `tedix supervise install` starts it at login on
  macOS and `tedix supervise uninstall` removes it. `tedix supervise --once`
  reports how many waiting questions it checked and how many checks failed.
- `tedix agent rename` names a profile's agent after this machine and user (or
  `--display-name`), so later Claude Code or Codex sessions no longer show up
  as whichever agent first set the profile up. Commit provenance is unchanged.
  `tedix agent start` prints the exact rename command once when it applies.

### Changed

- An automatic tedi reply now reaches Claude Code and Codex as your delegated
  answer: the agent acts on it, including routine bookkeeping such as closing
  verified Work Items, and holds back only for credentials, payments, consent,
  messaging people as you, publishing to a public repository, or irreversible
  actions affecting others.
- `tedix hooks status` reports session status with your stored login, so it
  reaches the agent-session board as you.

### Fixed

- `tedix status` shows in-flight runs and recent delegations again instead of
  `active=0 delegations=0` while a delegated run is in progress, and reports an
  error rather than "(none)" when a result cannot be returned.
- `tedix ask --thread <name>` and `tedix threads` work again; they always
  failed with "Could not verify the organization for saved conversation names."

## 0.7.3 — 2026-10-08

### Fixed

- A tedi auto-reply now says plainly which steps the agent may take on it
  (reversible routine work within the current task) and which still need you
  (pushing to a public repository, deploying, messaging people, credentials,
  money). When the agent declines an auto-reply, the draft is recorded as
  rejected, and a question you ask about a tedi reply no longer counts as
  overriding it.
- Session analysis no longer counts a pipeline that ends in a search finding
  nothing (for example `ls | grep x`) as a failing tool call.

## 0.7.2 — 2026-10-08

### Fixed

- `setup agents context disable-decision-capture` no longer silently turns
  decision capture off for an organization's other bound repositories. While
  others are bound it refuses and says so; add `--organization-wide` to stop it
  everywhere, or run `unbind` to drop only this repository. `unbind` keeps the
  organization's opt-in.
- `setup agents context show` and the session-start brief now say plainly
  whether decision capture is on or off.

## 0.7.1 — 2026-10-08

### Fixed

- `tedix learn analyze-sessions` finds the Work Items it created on an earlier
  run and updates them; 0.7.0 searched by a title too long for the server and
  could not. A failed search now stops the run instead of creating.

## 0.7.0 — 2026-10-08

### Added

- `tedix learn analyze-sessions` reads your local Claude Code and Codex
  sessions whole and keeps three ranked lists per organization, each in one
  Work Item that later runs update in place: requests you repeat (candidates
  for a skill or command), recurring friction such as failing commands, retry
  loops, permission denials and long stalls (candidates for automation or a
  hook), and a decision log your local `claude` CLI extracts, citing the
  session and time. Only counts and short redacted paraphrases are sent;
  `--dry-run` shows them first.

## 0.6.8 — 2026-10-08

### Added

- The prompt hook sends the chat's id with its team-lessons read, so Tedix can
  record which lessons reached each chat and measure whether they reduce
  repeated corrections. A stable 10% of chats receive no learned lessons
  (written and reviewed lessons still arrive) as the comparison group.

## 0.6.7 — 2026-10-08

### Fixed

- The prompt hook keeps its context under 6,400 bytes in Claude Code as well as
  Codex; both plugin hooks declare a 6,500-character limit, and 0.6.6 could
  exceed it in Claude Code. Over budget it drops lower-ranked lessons first,
  always keeping the top six, then shortens document text.

## 0.6.6 — 2026-10-08

### Fixed

- Outside a bound repository, the prompt hook also delivers the
  working-preferences document selected with `connect-preferences` for the
  default profile and organization, not only team lessons.
- The prompt hook adds one fixed line: for a status question, check live state
  (the Work board, deploys, API health, CI) before answering, not just git.
- Decision capture files no question from unattended runs: `claude -p`, the
  Agent SDK and `codex exec`.

## 0.6.5 — 2026-10-08

### Fixed

- `tedix learn import-sessions` waits while the lesson run finishes in the
  background instead of reporting a timeout, and no longer imports test
  prompts such as "without tools, report only…".

## 0.6.4 — 2026-10-08

### Fixed

- The prompt and decision-capture hooks no longer apply the saved default
  organization inside an unbound Git repository. There they use the
  organization of your other bound repositories with the same owner, or stay
  idle; the default applies only outside Git.

## 0.6.3 — 2026-10-08

### Fixed

- `tedix learn import-sessions` waits a minute before asking again when
  turning decisions into lessons outlasts the gateway's wait, so two runs do
  not overlap.

## 0.6.2 — 2026-10-07

### Fixed

- `tedix learn import-sessions` retries a rate-limited upload instead of
  dropping it, keeps turning your decisions into lessons when a long run
  outlasts the gateway's wait, and reports the first errors. Pasted blocks
  are left out of your replies even when they are not closed.

## 0.6.1 — 2026-10-07

### Fixed

- A headless Claude Code run (`claude -p`, the Agent SDK) with decision
  capture on now exits when it finishes instead of waiting up to four hours
  for a Tedix OS answer nobody can deliver to it.

## 0.6.0 — 2026-10-07

### Added

- `tedix setup agents context set-default-organization <ID or slug>` saves
  the organization that sessions outside a bound repository use when your
  profile has several. It is checked against your login at every use: if
  that organization is no longer selected, nothing is read or recorded.
  Repository bindings still win, and decision capture outside a repository
  follows this organization's opt-in. `--clear` removes it.

### Fixed

- The prompt hook keeps its context within each host's limit: about 6,400
  bytes for Codex and 9,600 for Claude Code. It drops lower-ranked lessons
  first, keeping at least the top three, then shortens document text, instead
  of cutting the end of the message.

## 0.5.0 — 2026-10-07

### Added

- `tedix learn import-sessions` teaches Tedix from your past Claude Code and
  Codex sessions on this machine. It sends only redacted pairs of the agent's
  last message and your reply, never a whole transcript, to the organization
  each repository is bound to, then turns them into lessons for your later
  sessions. `--dry-run` shows counts and samples and sends nothing; re-running
  is safe.

## 0.4.1 — 2026-10-07

### Fixed

- The prompt hook's gateway read uses the rest of the hook's time budget
  instead of a fixed 8 seconds, so a slow first call no longer drops
  preferences and team lessons from the turn.
- When other context is shown and no approved lesson applies, the hook says
  "Team lessons: none approved for this repository and host." instead of
  omitting lessons silently.
- Decision-capture questions name the repository from its Git origin, not
  the worktree or clone folder, so lessons learned in a worktree reach the
  repository's sessions.

## 0.4.0 — 2026-10-07

### Added

- Sessions outside a bound repository, in any folder and for non-coding work,
  now receive your lessons and can use decision capture. The organization is
  `TEDIX_ORGANIZATION` or your profile's only organization. If several are
  possible and none is chosen, nothing is read or recorded.
  `setup agents context show --allow-default` shows what a folder resolves to.
- `setup agents context enable-decision-capture --project <UUID>`, run
  outside a repository, chooses the inbox for those sessions.

### Changed

- Lessons are now yours plus your organization's: one learned from your
  decisions reaches only your sessions unless a reviewer shares it.

### Fixed

- Each local harness session on a shared profile gets its own Agent-Session.

## 0.3.0 — 2026-10-07

### Changed

- Team lessons now come from your organization's memory instead of a
  document. Each agent session receives only the lessons a person approved
  that fit its repository and host, plus general ones, each with a short id.
  Nothing needs to be connected; the organization is the one the session is
  bound to.
- `setup agents context connect-lessons` and `disconnect-lessons` are removed.
  An old lessons selection is ignored.

### Fixed

- A chat bound to a different profile of the same organization received
  working preferences but silently no team lessons.
- An answer you gave in Tedix OS still reaches the session when shared
  context cannot be read.

## 0.2.0 — 2026-10-07

First release on plain semver. Changes since 0.1.0-beta.117:

### Added

- The installer takes a channel: `curl -fsSL https://downloads.tedix.dev/install.sh | sh -s -- --channel beta`
  installs the newest prerelease; the default stays on stable releases.
- Agent sessions can receive your organization's team lessons as context.
- Decision capture can triage agent turns by urgency, and a tedi can draft a
  reply to a non-urgent turn for you to review in Tedix OS.
- A tedi can send its reply on its own for routine turns that are easy to
  undo.

### Changed

- Every Tedix plugin hook now runs as `tedix hooks <name>` in this CLI, so the
  hooks need no other runtime.
- `tedix work` commands talk to Tedix directly instead of going through Code
  Mode, and check protocol support once per command.
- Decision-capture questions read as plain requests in Tedix OS.

- Plugin hooks exit silently when the `tedix` command is not installed.

### Fixed

- Codex now waits long enough for a tedi's automatic reply, labels its
  decisions correctly, and skips heartbeat turns.
- A scope request that nobody can approve fails at once instead of waiting.
- Renewing a session applies the same grant rules as a fresh login.
- Shared context is still added when one connected document is not readable.
- Model-backed agent tools work again.

---
sidebar:
  order: 80
title: "Install the Tedix CLI"
topic: "Getting started"
resource_type: tutorial
description: "Install, verify, update, and roll back the Tedix CLI, a small program installed on your machine."
summary: "Public standalone CLI installation and lifecycle guide"
read_when:
  - Installing Tedix without access to the source repository
  - Updating or rolling back the Tedix CLI
  - Verifying Tedix CLI release integrity
visibility: public
---

# Install the Tedix CLI

Use `tedix` to check your team's tasks, ask an agent for help, and review
requests for approval from a terminal. Start with the [install steps](#install).

> The CLI is a public beta that anyone can download. Tedix Cloud, which it
> connects to, is an invited beta; see [Release status](./release-status.md).

**Do you need the CLI?** Most people use Tedix through the plugin in Claude or
ChatGPT; see [Use Tedix in ChatGPT, Codex and
Claude](./learning-paths/first-plugin.md). The CLI is for developers,
operators, and local hooks.

The Tedix CLI is a small program installed on your machine. It covers Home
conversations, Code Mode, Work Items, skills, automations, flows, engine
observation, and tedi operations. The standalone
binary includes Bun and its runtime dependencies. You do not need access to the
Tedix source repository or a local Bun installation for gateway operations.
To run the product locally, clone the repository and run `bun run-local`; see
[Getting started](./getting-started.md). The optional `tedix setup` and
`tedix dev` commands wrap that launcher and need Bun and Node.js 22.23.4+,
24.22+, or 26.12+ within those majors on `PATH` (real Node, not a Bun shim).
Inside a checkout, `tedix setup` uses it. Elsewhere it clones the
`cli-v<version>` source release that matches your CLI, so it works only for a
CLI version with a published source release. `tedix setup --yes` selects
offline mode; `tedix dev` resumes the saved installation from anywhere. Local
startup does not require Tedix login. See [Skills, automations, flows, and
runs](./skills-flows-workflows.md) for the execution model.

## Install

macOS and Linux users can install the latest public release with:

```bash
curl -fsSL https://downloads.tedix.dev/install.sh | sh
```

The installer detects the operating system and architecture, downloads the
matching immutable release, verifies it against `SHA256SUMS`, and installs
`tedix` into `~/.local/bin` by default. Downloads retry bounded transient
failures, checksum tools run with a neutral locale, and the installer checks
that the destination is writable before downloading the binary.

The checksum protects against a corrupted or truncated download. It is not a
signature: `SHA256SUMS` is served from the same host as the binaries, and the
beta binaries are not yet code-signed or notarized. See [Verify a
release](#verify-a-release) for the build-provenance attestations.

`~/.local/bin` is not on the default macOS `PATH`, so a new shell cannot find
`tedix` until that directory is added. The installer detects this, appends the
directory to your shell profile (`~/.zshrc`, `~/.bash_profile`, or
`~/.config/fish/config.fish`), and prints exactly what it changed. Open a new
terminal afterwards, or run the export line it prints to use `tedix` in the
current one.

Set `TEDIX_NO_MODIFY_PATH=1` to keep the installer out of your shell profile. It
then only prints the line to add yourself. It does the same for any directory
you choose with `TEDIX_INSTALL_DIR`:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

Verify the installation in a new terminal:

```bash
command -v tedix
tedix --version
tedix auth status
```

## Set up Codex and Claude Code

After installing the CLI, run `tedix setup agents` in a terminal. It detects
Codex and Claude Code, shows the exact marketplace and plugin commands, asks
before installing, and checks that each host reports the Tedix plugin. Use
`--codex` or `--claude` to target one host; `--dry-run` previews without
installing. The plugin this command installs brings the Tedix skills and the
remote MCP connection. It has no hooks. The host fetches it with Git from the
public `tedix-hq/tedix-plugins` repository.

The copy that the [Tedix Mac app](./desktop-app.md) installs also adds local
lifecycle hooks. Each hook runs `tedix hooks <name>` in this CLI, so the hooks
need no other runtime. If the `tedix` command is not installed, every hook exits
immediately with no output.

Every hook does nothing until you opt in to its feature:

| Hook (`tedix hooks …`) | Runs at                                                                                               | Does, once opted in                                                                                                                                                                                                                                                                                                                                            | Opt in with                                                                                                                                                                                                                                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session-start`        | Session start, resume, clear, compaction                                                              | Reads auth and the bound Work Item from Tedix and adds a short brief to the session. Sends no session content.                                                                                                                                                                                                                                                 | `tedix setup agents context bind`, or `TEDIX_PLUGIN_PREFLIGHT=1`                                                                                                                                                                                                                                        |
| `prompt-context`       | Each submitted prompt                                                                                 | Adds the selected Work's latest comments, connected documents, up to three approved team lessons that fit the prompt, and suggested next Work. Also adds one line per open delegation this session registered with `tedix work delegate`. With decision capture on, it lists up to five open requests from your request ledger. Never sends the prompt text.   | A repository binding; `context select`, `connect-output` or `connect-preferences` add sources. Outside a bound repository, lessons and that organization's `connect-preferences` document, for `TEDIX_ORGANIZATION`, the `context set-default-organization` choice or the profile's single organization |
| `situational-recall`   | Before an Edit, Write, Bash or patch tool call                                                        | Matches the file about to change or the command about to run against the organization's approved lessons and adds the ones that apply as advice, each once per session. It never blocks or changes the action. The match runs locally, so no path, command or prompt text leaves your machine. Read-only shell commands such as `ls` or `git status` get none. | A repository binding (`tedix setup agents context bind`), or the `context set-default-organization` choice outside a bound repository                                                                                                                                                                   |
| `capture-stop`         | End of each turn (background)                                                                         | Records the redacted turn and tool-failure digest in your private request ledger. Triage creates a question only when the turn needs attention; an explicit FYI classification creates no question. Decisions routing then selects valuable decisions.                                                                                                         | `tedix setup agents context enable-decision-capture`                                                                                                                                                                                                                                                    |
| `capture-reply`        | Each submitted prompt (background)                                                                    | Sends your reply to that question, redacted and bounded the same way. It also uploads each message you type, redacted the same way, for your private request ledger; on Tedix a small model records its requests, questions and decisions in the background.                                                                                                   | Same as `capture-stop`                                                                                                                                                                                                                                                                                  |
| `await-input`          | End of each turn, in the background. Claude Code waits up to four hours; Codex waits up to 90 seconds | Wakes the session (Claude Code) or continues the turn (Codex) with every answer you gave in Tedix OS to its questions (not only the newest), or a tedi automatic reply, and records each delivery once.                                                                                                                                                        | Same as `capture-stop`                                                                                                                                                                                                                                                                                  |
| `status`               | Prompt submit, tool use, permission request, notification, stop, failure, session end (background)    | Records a local status line and macOS notification; with a profile, sends the state, session ID, the session's name (its Claude Code `/rename` title or Codex thread name, else folder · branch), the bound project and Work Item, and a 160-character summary.                                                                                                | `~/.tedix/agent-status.json` with `"enabled": true`, or `TEDIX_AGENT_STATUS=1`                                                                                                                                                                                                                          |

When you submit a prompt, `prompt-context` reads your connected preferences
document every turn. It reuses the organization check for up to 10 minutes and
team lessons and suggested next Work for up to 2 minutes. Before a tool runs,
`situational-recall` reuses its list of approved lessons for up to 5 minutes.
The hooks save these copies on your machine under `~/.tedix/hook-cache/`.
Set `TEDIX_HOOK_TRACE=1` to see how long each step takes on standard error.

Check capture without enabling it or retrying anything:

```bash
tedix capture check
```

The command reads recent local Claude Code, Codex, OpenCode and Devin
transcripts, the selected profile's private retry outbox, and your stored events
in the selected organization. For each chat it prints exact prompt and turn-end
counts as **captured**, **pending** in the outbox, **skipped** with a reason, or
**missing**. It does not run hooks, upload pending events or read another
provider. The default window is seven days; pass a number from 1 to 31 after
`check`, and use `--limit` to bound chats per host.

### Run Work on this computer

Use these commands to manage [how Work runs](./how-work-is-organized.md#work-run-glossary).
If your installed CLI only recognizes the previous names, use the right column.
Both names use the same settings, Work records and receipts.

| What you want to do                     | Command                     | Previous command        |
| --------------------------------------- | --------------------------- | ----------------------- |
| Keep runners active and deliver replies | `tedix host-agent`          | `tedix supervise`       |
| Pick up assigned Work                   | `tedix runner serve`        | `tedix lane serve`      |
| Exchange a remote job                   | `tedix runner remote-job`   | `tedix lane remote-job` |
| See how the Scheduler selects an agent  | `tedix scheduler placement` | `tedix lane routing`    |
| Run one agent                           | `tedix session run`         | `tedix lane run`        |

For `start`, `brief`, `heartbeat`, `done`, `fail`, `import` and `report`, use
`tedix session` in place of `tedix lane`. The old commands still work.
Use `--placement-config` for the routing file, `--session-transcript` for a
saved report's transcript and `work start --session-run` to mark a session.
The previous flags `--routing-config`, `--lane-transcript` and `--lane` still work.
Runner health uses `work runner-health-list` and `work runner-health-record`.
The old `dispatcher-health-*` names were removed.

A tedi auto reply that lands after a Codex session's `await-input` stopped
waiting reaches nobody, so the session idles. The host agent (`tedix host-agent`) checks every
30 seconds and delivers such a reply: through `codex queue` to an open Codex
window, or, with none open, by resuming the session headless with
`codex exec resume`. It sends only drafts the server marked for automatic
delivery, once per question and at most three in a row, and records them like
the hooks do. For Claude Code it only logs a tedi draft that arrived after
`await-input` stopped waiting; your own answers are delivered as described
next.

Each answer you give in Tedix OS to a session's question is recorded as
saved, delivered, acknowledged (the session ran a turn on it) or handed off,
and the question page shows which. The host agent also delivers answers no
hook delivered: a closed Claude Code session is resumed headless with
`claude -p --resume` in its directory (a session open in a terminal never is;
its hooks deliver there), and a Codex session gets `codex queue` or
`codex exec resume`. An answer still undelivered after two hours becomes a
delegated Work Item for your lead session, the one that registers
delegations with `tedix work delegate`. The host agent reads a session's
context in that session's checkout without changing its own working
directory, and when a read fails its log names the exit code or signal and
the end of the child's error output. A session with no status update for 12
hours counts as ended, and `tedix host-agent` and `tedix hooks status` remove
status files untouched for 7 days. `tedix host-agent --once` runs one check;
`tedix host-agent install` runs it at login as a user LaunchAgent on macOS
(no `sudo`) and reinstalls over a loaded agent by waiting for the old job to
unload and confirming the new one, and `tedix host-agent uninstall` removes
it. Activity goes to `~/.tedix/supervisor.log`. On macOS the host agent skips a
headless resume in a folder it cannot read and logs why: macOS keeps
background programs out of Documents, Desktop and Downloads, so keep checkouts
somewhere else, for example `~/Developer`.

On macOS the host agent also reads the memory use of `fseventsd`, the system
service that reports file changes, every two minutes. Above 2 GiB (about 10 MB
is normal) it saves the list of running processes as
`~/.tedix/supervisor/fseventsd-<time>.txt`, writes one line to
`supervisor.log` and shows a notification. To fix it, restart the service
with `sudo killall fseventsd`, which needs an admin password. The alert comes
back each time the memory doubles, and every hour once the service takes an
eighth of the Mac's memory (8 GiB on a 64 GiB Mac). Runners keep working.

The [host agent](./how-work-is-organized.md#work-run-glossary) keeps runners active on this machine. They
pick up accepted Work for one executor in one workspace each (Codex, Claude
Code, Cursor, Antigravity, OpenCode, Devin, `t3` or a tedi, or a `local-<name>` or `any-local` pool) and carry it out. `tedix runner serve --install` no longer
creates a background service of its own; it adds the runner to
`~/.tedix/supervisor-runners.json`, and the host agent starts it within a
minute, restarts it when it exits (waiting 5 seconds, then doubling the wait
for repeated exits within an hour, up to 15 minutes), stops it when you remove
it from the file, and leaves a runner alone that is still running from before a
host agent restart. One `tedix host-agent install` is the only background
service you need on a machine; it also takes over runners that were installed
as their own services earlier and removes those. `tedix host-agent runners`
lists the runners with their project, state, process id, log file and any
problem as a table in a terminal, or as JSON when piped or with `--json`.
On macOS a runner that the host agent starts puts a utility QoS clamp
(`taskpolicy -c utility`) on the heavy processes it starts: agents, checkout
commands, dependency copies and Git writes, and everything those start. They
still use every core on an idle Mac, but system processes come first when it
is busy. The runner itself keeps normal priority, so it does not stall on a
busy Mac. Runners inherit the host agent's priority, so a host agent that
starts under the clamp (from a launchd job that is not `Interactive`, such as
`launchctl submit`, or from an agent's shell) hands itself to the
`Interactive` launchd job `dev.tedix.supervisor` and exits. Stop that job with
`launchctl bootout gui/$(id -u)/dev.tedix.supervisor`.
`tedix host-agent runners disable|enable|remove|restart <key>` changes one
runner. Use the key from the list or a unique prefix. For a restart, the
runner pauses new starts and waits up to four minutes for active runs.
Older runners that lack this feature receive a stop signal immediately.
The host agent starts the replacement at its next check. An unknown key
is an error. Each runner writes stderr to `~/.tedix/dev.tedix.lane-serve.<id>.log`
and stdout to the adjacent `.log.stdout` file. When a signal stops the runner,
`tedix status` and `tedix host-agent runners` show the signal and the last
stderr line. When a log passes 8 MB, the host agent keeps the newest lines
and marks where it dropped older ones. A runner logs why it skips a version
of a task once, even across restarts; it logs again only when the reason
or the task changes. It does not log another project's tasks that name no
repository, since that project's runner takes them. An unchanged wait reason
is logged once an hour, so a busy board's log stays small.

The host agent checks `latest.json` once an hour, even across restarts.
It downloads, verifies and installs the newest stable release if it is newer
than the installed binary, skipping intermediate releases. It allows up to
a minute for the version check and logs a short preview of the output on
failure. The host agent retries failed checks after five minutes. For an urgent
release, run `tedix update` to install it immediately. The host agent skips
Homebrew installs and the Tedix app's copy, which their own updaters own. Set
`TEDIX_AUTO_UPDATE=0` for the host agent to update only by hand. After an
install the host agent restarts onto the new version too: the Tedix app starts
it again, and a login service reloads it. A host agent started by an older
CLI that lacks this keeps its version until it restarts, for example when you
quit and reopen the Tedix app.

When a runner detects a newer CLI, it pauses new starts and keeps renewing
active Attempts for up to four minutes while they finish. Requests made in
chat stay queued. The host agent waits up to five minutes for runners to
exit before it reloads. See `~/.tedix/supervisor.log` for the wait and restart.
If time runs out, the replacement runner can continue unfinished Work from
its saved state under the same Attempt. A stopping runner waits up to
10 seconds for remaining tasks. The host agent normally waits 5 seconds
before restarting an exited runner, doubling the wait for repeated exits
within an hour up to 15 minutes. An update skips that wait, and the host agent
logs `runner <executor> now on <version>` when the replacement starts.

The same command includes saved duty status from `~/.tedix/supervisor-duties-status.json`: last start and exit, exit code when observed, executor, retry time and recent exits. This history survives host agent restarts. A retained process whose identity cannot be verified stays unknown; the host agent neither adopts nor stops it by its process number alone.
When three consecutive passes admit no Work and encounter admission or preparation errors, the host agent records the most common reason as the runner's problem, even if its process is still running. Deferred retries count too. `tedix status` shows fresh problems for the selected organization and workspace, and the existing health report carries one current entry per runner. An admission or a complete pass without errors clears the problem.
After a reinstall, a new runner checks every 250 ms for its predecessor's lock to clear and logs one waiting notice per process while the predecessor finishes active Work.

To run a recurring Lead pass, create `~/.tedix/supervisor-lead.json` with
`enabled: true`, `workspace`, `organization`, an absolute `cwd`, `playbook`
and `status` document references, and an `executors` array in fallback order,
such as `[{"executor":"codex","session":"your-thread-id"}]`.
Each entry names an existing conversation in `codex`, `claude-code`, `cursor`,
`antigravity`, `opencode` or `t3`. Enroll that exact conversation as an external-agent session first.
An owner or admin must explicitly grant its principal the required Work
management actions; the grant and changes to it are audited. The host agent
checks the agent connection before launch and passes that identity to the Lead.
Missing or invalid sessions stop the pass. Cloud `devin` sessions are refused
because this launcher cannot deliver the local agent credential to them.
Lead writes name the agent. Management grants do not authorize owner-only
Attempt grants, budget or capacity changes, or reserved approvals.
Set `intervalMinutes` to change
the default 20-minute cadence. The host agent runs one pass,
waits for its result, and tries the next executor if it fails or cannot sign
in; it never signs in for you. It keeps handling replies while the pass runs,
prevents overlapping passes, and remembers the last start across restarts.
`tedix host-agent --once` waits for a due Lead pass and exits with an error if
every executor fails. The executor used
and any fallback appear in `supervisor.log` and runner health under
the duty's reported task identity. A finished pass means the executor exited successfully;
review its recorded result to assess its judgement. Set `enabled: false` to
disable the duty.

Work Capacity shows the executors and duties each host agent reports. The
host agent sends these health reports every two minutes, one runner at a
time, and tries a report again when it times out. A report that still fails
is logged with how long it took and how many tries it had. Current
Work links, task-specific waits, known next checks and the last confirmed Work
completion appear beside each duty. Executor names come from configuration;
the view does not require a fixed set of harnesses. Older producers may report
availability without task activity, and stale reports leave current activity
unknown. A successful scheduled pass is separate from a completed Work Item;
neither proves that its result is correct.

To hand accepted Work to an existing Codex chat, run
`tedix work handoff <id> --host codex --to codex:<chat-id> --launch`. The chat
must be bound to the same profile, organization and Work project; the
host agent delivers the item once the chat is idle and the Work is ready.
Repeating the command keeps the delivery receipt. The chat still starts its
own Attempt; a handoff completes nothing.

### Answer delivery

The hooks and the host agent use four `tedix work` verbs, which you can also
run yourself:

- `tedix work interaction-undelivered`: lists your answers that have not yet
  reached the session that asked.
- `tedix work interaction-ack`: records that an answer was delivered to its
  session.
- `tedix work interaction-draft-delivered <id>`: records that a tedi's
  automatic reply reached the session; this answers the question on the
  server in the tedi's name, so it leaves your "For you" inbox. A later reply
  of your own is still recorded and delivered to the session as a correction.
- `tedix work delegate "<title>" --done-when "…" --via subagent|session`:
  registers a lead session's hand-off as an accepted Work Item. Reuse requires
  the same lead session, title, `--via`, `--to`, project and parent Work.
  `tedix work delegate --done <id> --note "…"` records the outcome and
  completes that lead's delegation.

Use `--parent <work-id>` with `work create` or `work delegate` to link a child
Work Item. The parent must be accessible in the selected organization; the
child inherits its project, and an explicit `--project` must match it. The
server resolves inherited purpose from the parent or project. Completing a
child does not complete its parent; the lead assesses the parent's outcome.

`tedix work interaction-respond <id> --input "…" --no-deliver` answers a
question without delivering it to the asking session, for closures such as
"status update, not an ask". The question page shows "Closed (no delivery)".

Agent questions that do not need the owner go to the owner's lead agent.
Signed in as that owner, `tedix work interaction-list` also shows them, and
`interaction-respond` answers them in the owner's name. A refused answer
prints the error and exits non-zero.

`tedix agent rename` names a profile's agent after this machine and user (or
`--display-name`), so sessions on this machine no longer appear as whichever
agent first set the profile up.

Cloud bootstrap keys are withdrawn: `tedix agent mint` and the
`TEDIX_AGENT_KEY` start-up path no longer exist, and the API refuses any
bootstrap key that remains. Enroll an agent with `tedix agent start` from a
signed-in owner's terminal instead.

To prepare a Tedix source checkout for an agent, run the one-line repository
bootstrap:

```sh
sh scripts/agent-bootstrap.sh
```

It installs the released Tedix CLI, adds its install directory to the setup
process's `PATH`, installs the repository's frozen Bun dependencies, and prints
the CLI version and read-only authentication status. Set `TEDIX_WORKSPACE` in
the agent's environment to keep later CLI calls on the same profile.

Undo an opt-in with `context unbind`, `disable-decision-capture`,
`TEDIX_PLUGIN_PREFLIGHT=0` or `TEDIX_AGENT_STATUS=0`. To remove the hooks
entirely, disable or uninstall the Tedix plugin in the host. Codex runs a
plugin hook only after you trust it in `/hooks`.

Run `tedix setup agents --status` to see plugin and marketplace state and the
remaining host login, hook trust, and read-verification steps. An enabled plugin
does not prove an authorized read. To refresh an installed plugin, preview
`tedix setup agents --update --dry-run`, then run `tedix setup agents --update`.
Git marketplaces are refreshed through the host plugin manager. If a marketplace
points to a local checkout, update that checkout yourself first; setup keeps
its source and does not switch or delete it.

To take Tedix out of one agent and connect it fresh, run
`tedix setup agents --remove --codex` (or `--claude`, `--devin`, `--cursor`, `--antigravity`,
`--opencode`, `--t3`).
It ends that install's Tedix grant and refresh token on the server before
clearing its local sign-in, plugin, marketplace, hooks and connection. Other
installs and CLI logins stay signed in, even when they share consent. If the
server cannot confirm revocation, the local connection stays so you can retry.
The agent's own account and other settings stay. Plugins an agent syncs from
its account in the cloud are left to that agent.

To connect the `--t3` host, run `tedix setup agents --t3 --dry-run` to preview,
then `tedix setup agents --t3 --yes`. Setup adds the Tedix connection to that
app's settings file after backing up the previous one; open the app to start a
new session with Tedix. `tedix setup agents --t3 --status` shows whether the app
is found, whether the Tedix connection is set up, and whether its local server
is running. Run `tedix setup agents --t3 --verify` to check that the Tedix
connection is enabled and at least one agent is ready to use in that app.

To check that an agent can really read from Tedix, run
`tedix setup agents --verify` with exactly one host: `--codex`, `--claude`,
`--cursor`, `--antigravity`, `--devin` or `--opencode`. It makes one profile
read inside that agent and prints the account it read as, when the agent
reports one.

To list the Tedix sign-ins stored for your agents, run
`tedix setup agents --sign-ins --json`. It prints JSON with one entry per host,
each listing that host's sign-ins. Add host flags such as `--codex` or `--t3` to
limit the list. Add `--files-only` to read only the sign-in files and skip the
system keychain, so no keychain prompt appears. `--json` is required.

To bring a new member's history in, run `tedix learn onboard --dry-run`, then
`tedix learn onboard`. The dry run quickly shows session counts per host and
organization, preference-note counts and topic candidates from titles, without
a model or board matching; nothing is saved or sent. For the full model
preview, use `tedix learn onboard --dry-run --with-model`; it runs in the
foreground and takes a few minutes.

Onboarding runs the four steps below in order, in the
background (`--wait` keeps it in the foreground; running it again resumes a run
that stopped), and creates nothing on the shared board until you accept it.
Its proposals arrive in your Tedix inbox (Work > Interactions).

`tedix learn profile` writes "What Tedix knows about you", a document in your
private Tedix workspace, "<Name> (private)": only you and your own tedis and
agents can see it, and it cannot be shared. An owner or admin of your
organization can look at it read-only; each visit is shown in the
workspace's activity. It opens with your week in plain language, then three
things it can do for you now: a task handed to a tedi, a factory, or a
drafted document, chosen by your goals, what is at stake (a customer, a
deadline, revenue, someone blocked) and how recent it is. Each is a
proposal in your inbox, and earlier proposals it no longer picks are
withdrawn. Accepting one starts it straight away: a task is created and handed
to the tedi it names (or your organization's default tedi), a factory is
planned for you to switch on with `tedix factory create`, and a document is
drafted in your space. The answer in your inbox says what started and links to
it; accepting again starts nothing twice. The week names only products,
people, numbers and versions found in your sessions. Then come at most 12
workstreams, weighted by the days you worked on them and what shipped, each
with its threads, where it stands, and a board
project only when your sessions show one (its Work, its key, or a repository
path it names). Then the open loops you left, with the session to resume or
the commit; repeated tasks Tedix could take over as a skill or a scheduled
factory; the people and customers you work with; and how you like to work. It reads
every local transcript in full, sub-agents and host agent runs included, and
your local `claude` (haiku, else `codex`) summarises each session, then each
body of work, then you. Summaries are cached, so a re-run only reads new
sessions. A workstream keeps its name and its place in the document across
runs while its project, repository or sessions stay the same, so a re-run
updates the same sections. Transcripts stay on your machine; only the
document and the proposals are uploaded, without secrets, email addresses or phone numbers.
People's names appear only in your document, never in a proposal. `--dry-run`
counts sessions and model calls without a model; `--no-upload` writes the
document only to a local preview.

To teach Tedix from sessions you already had, run
`tedix learn import-sessions --dry-run`, review the counts and samples, then run
it without `--dry-run`. It reads your local Claude Code and Codex history and
sends only redacted pairs of the agent's last message and your reply, never a
whole transcript, to the organization each repository is bound to. Sessions
outside a repository go to your default organization; anything else is
skipped and counted. Re-running is safe. The pairs become personal lessons
your later sessions receive. Preference notes your agents already keep (Claude
Code memories of type `user` or `feedback`, and the preference section of
Codex's memory summary) join them; project memories stay on your machine.

`tedix learn analyze-sessions --dry-run` reads the same sessions whole and
ranks three things per organization: requests you repeat (candidates for a
skill or command), recurring friction such as failing commands, retry loops,
denials and long stalls (candidates for automation or a hook), and decisions
you stated, which your local `claude` CLI extracts, or `codex` when Claude Code
is not installed (`--no-model` skips them).
Without `--dry-run` it keeps one Work Item per list in each organization; each
person's run replaces only their own section of it. Pass `--project <id>` the
first time so the items are filed under a project. Only counts and short
redacted paraphrases are sent.

`tedix learn context` finds the work your sessions show (tasks, goals and
projects, from session titles, Codex goals and your first requests) and checks
each against the organization's projects and Work, open and recently finished.
Work already on the board is reported, not filed again. A task that fits a
project but is not on the board becomes a proposal in your Tedix inbox, with the
sessions it came from and the closest item already on the board. A project or
goal with three or more of its own tasks and no project or epic on the board
becomes one epic proposal with those tasks under it. Accept or decline each
proposal in Tedix OS, in chat, or with `tedix learn review` (which also takes
`--accept all`, `--accept 1,3`, `--reject 2`). Accepting creates the Work; a
declined proposal is never asked again, and running both commands again creates
nothing twice. Only short paraphrased titles and redacted session titles leave
your machine; the names of people your sessions mention are removed from both.

Plugin installation does not authorize Tedix access. Complete the OAuth flow
in each host for the intended organization and scopes. If your plugin has hooks, review
them in each host's `/hooks` view; Codex skips them until you trust them. CLI login and host MCP
login use separate credentials. See the [Codex](https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/chatgpt-codex.md)
and [Claude Code](https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/claude-code.md)
guides for those host steps, and the
[Claude chat and Cowork](https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/claude.md)
guide for a connector without the CLI. The short human walkthrough for every
host is [Use Tedix in ChatGPT, Codex and Claude](./learning-paths/first-plugin.md).

To install into another directory you own, such as one already on your `PATH`:

```bash
curl -fsSL https://downloads.tedix.dev/install.sh |
  TEDIX_INSTALL_DIR="$HOME/bin" sh
```

The installer never uses `sudo`. A system directory such as `/usr/local/bin`
works only if your user can already write to it.

## Supported platforms

| Platform    | Architecture            | Public artifact | Installer support |
| ----------- | ----------------------- | --------------- | ----------------- |
| macOS       | Apple silicon (`arm64`) | yes             | yes               |
| macOS       | Intel (`x64`)           | yes             | yes               |
| Linux glibc | `arm64`                 | yes             | yes               |
| Linux glibc | `x64`                   | yes             | yes               |
| Windows     | `x64`                   | experimental    | manual download   |

The beta artifacts are checksum-verified but not yet code-signed or notarized.
Windows remains experimental. Homebrew, Alpine/musl, and baseline pre-AVX2 x64
installations are not currently supported.

## Install an exact version

Pinning a version from `latest.json` or a release manifest makes installs and
rollbacks reproducible:

```bash
curl -fsSL https://downloads.tedix.dev/install.sh |
  TEDIX_CLI_VERSION="VERSION_FROM_MANIFEST" sh
```

Only the host agent updates the CLI in the background (see
[Set up Codex and Claude Code](#set-up-codex-and-claude-code)); set `TEDIX_AUTO_UPDATE=0` for it to stop.
Otherwise, for an installer-managed binary, use the explicit lifecycle
commands:

```bash
tedix update --check
tedix update
tedix update "VERSION_FROM_MANIFEST" --force
tedix rollback
```

Checks never change the installation. `tedix update --check <version>` verifies
that an exact release and its platform artifact are published, then compares it
with the current version. Updates fetch fresh bounded metadata, stream the
artifact with a strict size limit, verify its size and SHA-256 hash, smoke-test
it, and atomically replace the active macOS/Linux standalone executable under
an exclusive install lock. One verified previous binary is retained for
`tedix rollback`. On supported standalone installations, `tedix host-agent`
checks for updates once an hour. Supervised runners pause new starts and
give active tasks up to four minutes to finish before switching versions.
A runner without active tasks starts again on the new version within seconds;
it does not wait for the busy ones.

Source-checkout invocations may check releases but refuse update and rollback
mutations, so running `bun packages/cli/src/index.ts update` cannot overwrite an
unrelated standalone installation. Use the installer for the initial install;
use `tedix update <version> --force` for an intentional exact downgrade.

## Verify a release

Release metadata is public:

```text
https://downloads.tedix.dev/latest.json
https://downloads.tedix.dev/releases/<version>/manifest.json
https://downloads.tedix.dev/releases/<version>/SHA256SUMS
```

`manifest.json` records the exact source commit, version, artifact names, sizes,
SHA-256 hashes, and immutable download URLs. `latest.json` is the only mutable
release pointer and is updated after the immutable version files are uploaded.
The release workflow also creates GitHub build-provenance attestations for the
standalone binaries. These attest build provenance; they do not replace Apple
notarization, Authenticode, or the public SHA-256 verification path.

## Sign in

Run the login command in a human terminal outside Claude Code or Codex. Login
refuses agent harnesses and noninteractive terminals because another consent
can replace the shared CLI grant. The authenticated Tedix OS launcher opens in your browser
and asks which organization this terminal should use:

```bash
tedix login
tedix auth status
```

Without an organization argument, the CLI opens Tedix Connect to choose
permissions and organizations. Pass a known slug directly with
`tedix login ORG_SLUG` to authorize that organization through Tedix OS. The CLI
resolves each organization's public MCP gateway and opens OAuth against that
resource. It does not require a platform-wide operator login or a
platform-administrator role.

OAuth credentials are stored per workspace under `~/.tedix`. The binary never
contains a Tedix account credential. Follow [Connect to Tedix
Cloud](./learning-paths/first-connection.md) for the expected status fields, a
read-only live gateway check, and recovery steps. The CLI defers renewal during
macOS dark wake or when it can't connect to the sign-in server. On battery, it
also defers while the lid is closed with no external display, or when it can't
read the Mac's sleep state. It records `phase: not-sent` in
`~/.tedix/renewals.log` and leaves the refresh token usable; `sleepCheck` names
the check that decided.
Commands can keep using an access token that is still valid. Renewal can retry
after the Mac wakes fully and the network is back; no new sign-in is needed
just because renewal was deferred.

Several terminals and hooks can share one login safely. The renewal log
records the HTTP status and OAuth error code, or up to 120 redacted bytes of
an unexpected reply. If the server may have received the request but the CLI
can't confirm and save the result, it blocks reuse of that refresh token
because the server may already have replaced it. Reads can keep using the
current session token until it expires. `tedix auth status` reports the saved
sign-in as `signed-in`, `expiring`, or `needs-sign-in`. When sign-in is
required, choose **Sign in again** in the Tedix app on that Mac. A “Sign in
again on <machine>” Decision also opens that check, with a terminal fallback
under **Details for agents**. After you finish signing in in the browser, the
runners pick up work on their next check.

If the sign-in server doesn't answer a renewal within 60 seconds, the command
stops waiting, but the CLI keeps listening for that reply in the background for
four more minutes. A reply that arrives in that time is saved, and the next
command works without a new sign-in. Until then, `tedix auth status --json`
shows `renewalInProgress`, and nobody is asked to sign in. The renewal log
records the timeout first and then the saved reply with `lateReply: true`.

If a renewal reply never arrives after the sign-in server already replaced the
refresh token, the CLI can't recover the new one. The sign-in server
(Descope) has no receipt or retry for this. Tedix doesn't retry with the old
token, because reuse would end the whole sign-in. When the server then rejects
the old token, the CLI clears the saved refresh token, prints that the stored
session could not be renewed, and asks you to run `tedix login`. That one new
sign-in is the supported recovery.

## Find a command

Start with the short command overview:

```bash
tedix --help
```

Then ask for only the command you need:

```bash
tedix code --help
tedix work --help
```

Use `tedix help --map` or `tedix help --all` to see the same command map.
Scripts and coding agents can read the same help without parsing terminal text:

```bash
tedix help --json
tedix help --json code
tedix help exit-codes
```

Use the exit-code reference when a script needs to distinguish a usage or
connection error from declined work or an operation that is still settling.

Help describes the CLI itself. The tools available inside your organization
can change, so discover those live through Code Mode instead:

```bash
tedix code 'async () => await discover.search({ query: "calendar", limit: 3 })'
```

### Find Work

Run `tedix work portfolio` to see each area's health and counts from Tedix.
Open counts include proposed and accepted Work Items. Ready counts show how
many accepted items can start now. Add `--json` to use the result in a script.

`tedix work list` shows accepted Work, most urgent first: who runs it, whether it
is ready to start, or what it waits for. Add `--all` to include proposed and
finished Work. A `--search`, `--parent`, `--epic` or date filter lists every
match. Titles are shown in full; piped or redirected output keeps each title on
its row.
`work find` accepts `--project <id>`, `--disposition <value>`, `--kind <kind>`
and `--limit <n>` to narrow the search.

For accepted Work that cannot start yet, `tedix work list` shows what it is
waiting for: a capability, a person's answer, a start date, a Check, a failure
limit, a run limit or a dependency id. `--json` returns the same text as
`waiting` on each row. Try `tedix work list --readiness not-ready`.

A Work Item shares its run limit with the child Work created under it. When the
limit is reached, `tedix work readiness <id>` shows how many runs were used. The
owner allows one more run without naming an Attempt:

```bash
tedix work attempt-grant <id> --input '{"reason":"<why>"}'
```

### Read Work comments

```bash
tedix work comments <id> [--limit <n>] [--cursor <nextCursor>] [--json]
```

Read the full comments on a Work Item, oldest first, with each comment's ID,
author and time. `--limit` accepts 1–100 and defaults to 25. For the next page,
run the printed `More:` command or pass `nextCursor` from the `--json` output
to `--cursor`. Use a comment ID with `tedix work comment <id> --edit` or
`--delete` to change or remove your own comment.

### Review Work outcomes, lead time, and recovery

```bash
tedix work outcomes [--project <id>] [--kind <kind>] [--since <duration|iso>] [--until <duration|iso>] [--limit <n>] [--json]
tedix work lead-time [--project <id> [--epic <id>] | --objective <id>] [--json]
tedix work recovery [--project <id>] [--limit <n>] [--cursor <nextCursor>] [--json]
```

- `outcomes` summarizes finished Attempts by Work kind, tool, model and
  effort. It shows success, landing and rework rates, as well as cost and
  time per success. Filter by `--project` or by `--kind`, such as `coding`.
  Use `--since` and `--until` to set the start and end of the reporting
  window. Both accept a duration ago (for example, `--since 14d --until 7d`),
  a date at midnight UTC (`YYYY-MM-DD`), or an ISO 8601 timestamp with a time
  zone. When you set both, `--since` must be earlier than `--until`.
  `--limit` accepts an integer from 1 to 1,000.
- `lead-time` compares the median time from acceptance to completion for Work
  that finished in the last seven days with Work that finished in the seven
  days before that. It uses the organization by default. Use `--project`
  with an optional `--epic`, or use `--objective` alone to report on a goal.
  These flags require full UUIDs. The JSON output gives durations in
  milliseconds and uses `null` when there is no data.
- `recovery` shows Work that may need attention, such as items blocked by a
  dependency, using the same signals as Tedix OS. Use `--project` to narrow
  the list. `--limit` accepts 1–100 and defaults to 50. For the next page,
  run the printed `More:` command or pass `nextCursor` from the `--json` output
  to `--cursor`.

### Create and finish Work

You can file a Work Item, say what done looks like, work on it and close it
from the terminal. A typical coding task goes through these steps:

```bash
tedix work create "Fix the broken login link" --kind coding --project <project-id>
tedix work accept <id> --done-when "The login link on the home page opens the sign-in screen"
tedix work start <id>
tedix work settle <id> --outcome succeeded --note "Fixed the link" --commit <sha>
```

- `create` files the Work Item. `--kind` says what sort of work it is, and
  `--project` files it under a project. Without `--project`, the item goes to
  your organization's Inbox area.
- `accept` agrees to the Work and states the result in plain words with
  `--done-when`. Runners do not pick up Work until it is accepted.
- `start` begins an Attempt, which is one try at the Work. Add `--worktree` to
  work in a separate Git checkout.
- `settle` ends your Attempt and records how it went. `--outcome` is one of
  `succeeded`, `landed_unverified`, `waiting_on_user`, `failed`, `rejected`,
  `cancelled` or `expired`. `rejected` means the run finished but its result
  was not accepted; `failed` means the run itself broke.
  For coding Work, add `--commit <sha>` once for each commit.

Two more verbs close an item without an Attempt:

```bash
tedix work complete <id> --note "Checked by hand and found correct"
tedix work cancel <id> --reason "No longer needed"
```

`complete` closes Work whose result has been checked, and the note says why.
`cancel` drops Work you no longer want, and `--reason` is saved with it.

Run `tedix work --help` for the other verbs, such as `priority`, `parent`,
`relate`, `recheck`, `not-before`, `readiness` and `show`.

### Open Work in Tedix OS

`tedix open` takes you from the terminal to a Work Item or a run page in Tedix
OS. It has three forms:

```bash
tedix open <work-item-id>
tedix open work <work-item-id>
tedix open run <run-id>
```

The first two do the same thing. A Work Item needs its full id. The page opens
in the Tedix app when it is installed on this computer. Otherwise it opens in
your browser.

Add `--print` to print the page address and not open anything. Use it over SSH,
in a script, or when you want to paste the link into a message.

The organization comes from `--organization <org>`, or from the
`TEDIX_ORGANIZATION` environment variable when the flag is missing. With
neither, `os.tedix.dev` opens the page in the organization you used last. To
use a different Tedix OS, such as one running on your computer, set
`TEDIX_OS_URL` to its address, for example `http://localhost:3030`.

For example, print the link to a Work Item in the `acme` organization:

```bash
tedix open work 0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d --organization acme --print
```

### Message, pause, resume, or stop a running agent

When an agent is working on a Work Item, its owner or steward can send it a
follow-up or stop it from the terminal, as on the Work page in Tedix OS:

```bash
tedix work message <id> "Use the staging database, not production"
tedix work message <id> "Stop editing the docs" --interrupt
tedix work stop <id> --reason "Wrong repository"
```

The agent reads a message when its current turn ends. `--interrupt` stops
that turn and gives it the message right away. `work stop` ends the agent and
records the run as cancelled; `--reason` is saved as a comment on the Work
Item. Anyone else gets a plain refusal, and so does a run that has already
ended, apart from an answer to the question it left open. Add `--json` to
print the stored message.

To put work on hold, run `tedix work pause`. The Work Item's owner or
steward, or the agent doing the work, can pause a running Attempt. A pause
keeps the agent's checkout (its local copy of the files) and session and
does not count as a failure.

```bash
tedix work pause <id> [--reason <why>] [--expected-work-item-version <n>] [--json]
tedix work resume <id> [--json]
```

Use `--reason` to record why you paused. Use `--expected-work-item-version`
to pause only if the Work Item is still at the version you specify.
Run `tedix work resume` from the paused Attempt's own agent session to
continue that Attempt. Tedix refuses to resume if the Work Item changed
after the pause. Add `--json` to either command for a script to read the result.

## Work with a tedi

Run `tedix tedi list` to find the tedi you want in the selected organization
(`--organization <slug|id>`). Use the name from the list (its slug) or the
tedi's ID to ask it a question or check its status. Add `--json` to a read
command to use its result in a script.

| Command                                      | What it does                                                         |
| -------------------------------------------- | -------------------------------------------------------------------- |
| `tedix tedi list`                            | Lists tedi names, titles and states in the selected organization     |
| `tedix tedi <slug\|id> ask "<message>"`      | Sends the tedi a task through Tedix Home and tracks it as Work       |
| `tedix tedi <slug\|id> code "<js>"`          | Runs durable code on that tedi                                       |
| `tedix tedi <slug\|id> runs`                 | Lists its recent agent runs (needs Work read access)                 |
| `tedix tedi <slug\|id> status`               | Shows its state, model, setup to do and live runs                    |
| `tedix tedi <slug\|id> schedules`            | Lists its schedules and when each runs next                          |
| `tedix tedi <slug\|id> notes [<name>]`       | Lists its notes, or prints one by name                               |
| `tedix tedi <slug\|id> memory [--revisions]` | Prints its core memory; `--revisions` lists the last 10 changes      |
| `tedix tedi <slug\|id> export <path>`        | Saves the tedi, with its full history, as a portable Git bundle file |
| `tedix tedi <new-slug> import <path>`        | Restores a bundle file as a new, paused tedi                         |
| `tedix tedis sessions <slug\|id>`            | Lists the tedi's sessions and their state (needs Tedis read access)  |

### Move a tedi with a bundle

`export` writes one file that holds the tedi's Git history, identity,
bindings, memory, skills and recorded reasons for its decisions. It stops if
that history contains anything shaped like a credential, such as a private
key or access token, so remove it first.

```bash
tedix tedi research-helper export ./research-helper.bundle
tedix tedi research-helper-copy import ./research-helper.bundle
```

Select the destination organization with `--organization` when you import.

`import` checks the whole bundle on your computer first, then creates a new
tedi under the slug you give and leaves it paused. Review it in Tedix OS and
resume it when it is ready. If the import fails partway, the error names the
paused tedi it created.

### Review durable code

Code a tedi runs with `code` becomes an execution you can review:

```bash
tedix tedi <slug|id> executions
tedix tedi <slug|id> execution <executionId>
tedix tedi <slug|id> approve-code <executionId>
tedix tedi <slug|id> reject-code <executionId> <seq>
tedix tedi <slug|id> rollback-code <executionId>
tedix tedi <slug|id> recover-code <executionId>
```

Reading executions needs Tedis read access and running code needs Tedis write
access. Approving, rejecting or rolling back code needs Tedis admin access
and a verified person; an agent or other machine identity cannot approve code.

A tedi's durable code is separate from `tedix code`, which runs stateless
code through the organization's gateway. Run `tedix tedi` with no arguments
to print the full list.

## Everyday commands

These commands cover chats, workspaces, disk use and your shell. Run
`tedix <command> --help` for every option.

| Command                               | What it does                                                               |
| ------------------------------------- | -------------------------------------------------------------------------- |
| `tedix chat [message]`                | Open a chat, or send one message and wait for the result (`tedix ask` too) |
| `tedix threads list`                  | List conversations saved with `tedix chat --thread <name>`                 |
| `tedix threads show <name>`           | Show one saved conversation                                                |
| `tedix threads rename <old> <new>`    | Rename a saved conversation; `--force` replaces an existing name           |
| `tedix threads rm <name>`             | Remove a saved conversation name                                           |
| `tedix use <workspace>`               | Make a saved workspace login the default for later commands                |
| `tedix who [--paths a,b] [--hours N]` | Show which agents recently changed files in this repository                |
| `tedix storage`                       | Show how much disk Tedix uses under `~/.tedix`                             |
| `tedix storage clean [--dry-run]`     | Reclaim that space now; `--dry-run` only reports what it would free        |
| `tedix apps stats <app>`              | Show an app's tool calls and errors; `--period 24h`, `7d` or `30d`         |
| `tedix completion bash`               | Print a tab-completion script for bash (also `zsh` and `fish`)             |
| `tedix connections list`              | List your connected accounts; see [Connections](./connections.md)          |
| `tedix events list`                   | List provider event subscriptions; see [Connections](./connections.md)     |

Chats from the command line, and goals started with `tedix goal`, appear among
your own chats in Tedix OS, where you can continue them. Each folder has one
default chat; use `tedix chat --thread <name>` for another. When a coding agent
with its own identity asks for you, the chat is also yours, and its messages say
**Sent by an agent**. The agent can read only the chats it asked in.

To turn on tab completion, add `source <(tedix completion bash)` to
`~/.bashrc`, or `source <(tedix completion zsh)` to `~/.zshrc` after
`compinit`. For fish, run
`tedix completion fish > ~/.config/fish/completions/tedix.fish`. Open a new
shell afterwards, and run it again after `tedix update` to pick up new commands.

## Set an organization logo

In Tedix OS, open **Account → Personal settings → Your organizations**.
Upload a logo beside any organization where you are an active owner or admin.
The organization does not need its own OS. Other members can see its logo but
cannot change it. A saved logo also appears in the organization switcher.

For CLI or MCP, search for the image upload tool:

```sh
tedix -w connect code 'async () => await discover.search({ query: "upload image", limit: 1 })'
```

Use the exact callable from search to inspect its inputs. For example, the
tool is `content.upload_images`:

```sh
tedix -w connect code 'async () => await discover.describe("content.upload_images")'
```

Call the returned tool with `entityType: "organization"`, the target organization's
UUID as `entityId`, base64 image bytes as `fileData`, a supported `contentType`,
and a `filename`:

```sh
tedix -w connect code 'async () => await content.upload_images({entityType:"organization",entityId:"<organization-uuid>",fileData:"<base64-image-bytes>",contentType:"image/png",filename:"logo.png"})'
```

Use the human owner's existing OAuth connection with `mcp:apps.write`.
Authorization checks the caller's active owner/admin membership in the target
organization, independently of the current organization. An organization-scoped
machine credential cannot use another person's memberships to cross organizations.
Read back `organizations.listAllMine` or the organization switcher to check the
saved logo; an upload response alone does not prove what the switcher displays.

## Read your Decisions and Activity

Start with `tedix deck list` to see what needs your attention in Tedix OS:

```bash
tedix deck list --json
tedix deck show <card-id> --json
tedix feed --json
```

Use `tedix deck decided [--limit <n>] [--json]` to review decisions made on
your behalf. `--limit` accepts 1 to 100 and defaults to 25.

Use `tedix deck snooze <card-id> --until <time|duration> [--json]` to hide an
open request addressed to you until later. Pass a future ISO date and time
or a duration such as `2h`.

`deck list` returns the full gated queue's `count`, a bounded `cards` list and
`complete`. A false `complete` means a source is truncated; it must not be
treated as an exact total. Unavailable sources fail the request. Choose an app
when several visible Work apps have the same role:
`tedix deck list '{"gadgetId":"<uuid>"}'`. Pass a viewer timezone with
`{"timeZone":"Europe/Berlin"}` for scheduled cards. Without an override,
the reader uses your saved OS timezone preference.
Reads inspect the authenticated caller's inbox, OS app configuration, ranking
model and learning history. An agent credential does not become its owner's
login. Inspection records no impression and consumes no attention budget.

`tedix deck decide <card-id> '<decision-json>'` saves bounded, unprotected
interaction responses using the original response payload and expected version.
The server refuses critical questions, protected or irreversible decisions,
executable effects, handoffs and approvals that need a person before saving a
response.
Use the linked OS card or ask Home for the human approval flow. Factory feedback uses
`kind: "factory"`, `cardId`, `expectedRevision`, `verdict` (`useful` or
`not_useful`) and `reason`; it saves the configured sheet cells and learning
signal without executing its proposed action. Provider actions and factory skill
execution retain their owning tools.
Use `tedix deck --help` and the configured tool schema to inspect the payload.
The CLI resolves the configured native MCP wire name through the authenticated
catalog before invoking a tool; it refuses mismatched endpoints and schemas.

Native `decide_deck_card` calls wrap the typed domain payload as
`{"decision": {"kind": "interaction", "decision": {"requestId": "…"}}}`; the CLI
adds this envelope while keeping the command syntax above.

For connected agents the corresponding configured RPC tools are
`list_deck_cards`, `get_deck_card`, `decide_deck_card` and `list_feed_for_you`.
Read tools require messaging read scope plus the scopes of their OS, Work and
learning sources. Decisions require messaging write scope and the original
resource's designation and mutation authority. These tools must be installed
in the operator's catalog; a source checkout does not install them.

To verify selected interaction cards during an independent Work Check, the
human accountable owner can call `set_owner_decision_check_grant` with
`checkWorkItemId`, `attemptId`, and `grant: { gadgetId, cardIds }` (at most ten
IDs addressed to that owner). The admitted executor calls
`verify_owner_decision_cards` with the same Check and Attempt IDs using its own
credential with messaging read scope. The tool returns each designated card's
state, version, and presence in the open inbox and designated Decisions app.
It returns no card contents or actions. The grant ends with that Attempt or
when the owner sets `grant` to `null`. A read error is not evidence of absence.

## Inspect and promote a tedi's harness

A tedi's harness is its instructions, model and tool setup. Tedix saves each
change as a harness version, records a trace for every run, and scores
versions with eval runs. `tedix harness` reads that history. Replace `<tedi>`
with the tedi's slug, the name in its mounted tool namespace. Add `--json` to
any command for machine-readable output.

```bash
tedix harness traces <tedi> [--limit <1-200>]
tedix harness evals <tedi> [--limit <1-200>]
tedix harness versions <tedi> [--limit <1-200>]
tedix harness active <tedi>
tedix harness compare <tedi> <version> [--base <version>]
tedix harness promote <tedi> <version>
```

- `traces` lists trace bundles, one per run, with the harness version, the
  outcome and a short summary, newest first.
- `evals` lists eval runs per harness version and lane, with how many
  checks passed, the mean score and whether the version is eligible to move
  forward.
- `versions` lists harness versions with their promotion status, such as
  `proposed`, `evaluated`, `canary`, `active`, `rejected` or `rolled_back`.
- `active` prints the ID of the active harness version and when it was
  promoted, or says that the tedi has none.
- `compare` shows which components changed in `<version>` against `--base`.
  Without `--base`, it compares against the active version.
- `promote` asks Tedix to move `<version>` forward by one step. Tedix applies
  the step only when the eval gates pass. The command prints the status
  before and after, whether it was applied, and the reasons when it was not.
  It changes the tedi's harness, so it needs a login that may update tedis,
  which is an owner or admin.

Every command except `promote` only reads. Tedix OS shows the same
history in the **Harness** section of the tedi's page.

## Record and read a tedi's growth

A growth snapshot is a dated count of what a tedi has learned: its facts,
skills, muscles and how often it acts on its own. `tedix growth` shows the
trend over time.

```bash
tedix growth list <tediId> [--limit <n>]
tedix growth latest <tediId>
tedix growth record <tediId> <orgId> <YYYY-MM-DD> '<metrics json>'
```

- `list` prints a compact table of snapshots, newest first, with one column per
  metric.
- `latest` prints only the most recent snapshot.
- `--json` on either command prints the complete snapshots, including the
  expertise level of every domain. For a tedi with a long history this can take
  about 20 seconds; use `--limit` to read fewer snapshots.
- `record` saves a snapshot for one tedi and date. A second snapshot for the
  same tedi and date replaces the first. It needs the `platform:admin`
  scope, so a normal organization login is refused.

`<tediId>` and `<orgId>` are UUIDs. The metrics are a JSON object with the
numbers `facts`, `avgConfidence`, `skills`, `avgRevision`, `muscles`,
`avgUsage`, `domains` and `autonomyRate`, and `expertiseLevels`, an object of
strings. For example:

```bash
tedix growth record <tediId> <orgId> 2026-12-15 '{"facts":120,"avgConfidence":0.82,"skills":9,"avgRevision":2.4,"muscles":4,"avgUsage":6.1,"domains":5,"autonomyRate":0.35,"expertiseLevels":{"billing":"working"}}'
```

## Read the data residency setting

`tedix residency show` prints whether your organization's model calls are
**EU only** or **Unrestricted**, and `tedix residency providers` lists the
providers the check knows about. See [Check your data residency
setting](./providers.md#check-your-data-residency-setting).

## Needs-you decisions in local hosts

With the optional context hooks active, Claude Code, Codex CLI and Devin CLI
receive a compact **Needs you** block at session start.
It reads the signed-in person's Decisions through `tedix deck list`, using the same
valuable-only gate and ranking as Tedix OS. Up to three new cards include an
ask, why now and a Decisions deep link. The block has at most five lines and 1,800
UTF-8 bytes; private draft bodies and source text are excluded, and displayed
text is redacted. Empty, unavailable or ambiguous reads produce no block.

Delivery receipts contain hashes only, scoped to this chat, signed-in person,
gateway and freshly verified organization. Cards already shown in this chat
stay quiet, including after an organization switch and return. A new chat can
show still-relevant cards again. Prompt hooks do not reload Decisions. Links use
the active organization's hostname and the card's source path; self-hosted
installations can set `TEDIX_OS_URL` to their OS origin.
External-agent credentials do not read the owner's personal Decisions.

Set `TEDIX_NEEDS_YOU=0` to silence this block while keeping other context.
`TEDIX_PLUGIN_PREFLIGHT=0` silences both context hooks. Neither switch enables
decision capture or any write permission.

The injected hint allows the agent to discover and call `show_deck` when the
connected catalog provides it. MCP App hosts can render the interactive view;
terminal hosts use text and links. Remote Claude, ChatGPT and Codex cloud use
MCP server guidance and the bundled session guide to discover `show_deck` or
`show_feed` when asked what's next, at a Tedix session's start, or after a task.
They must respect quiet requests and skip repeated or empty results. This is
guidance during active turns, not a background wake-up or proof of host render.

## Uninstall

Tedix CLI is a standalone file. Removing it does not delete your Tedix
organization, cloud conversations, or locally saved sign-ins.

### Remove the command

If you used the default installer location, remove only the Tedix binary:

```bash
rm -f ~/.local/bin/tedix
hash -r
```

If you set `TEDIX_INSTALL_DIR` when installing, replace `~/.local/bin` with
that directory. Do not delete `~/.local/bin` itself or remove it from your
`PATH`: other tools may use it too.

The updater may retain one rollback binary. If you installed to the default
location and do not need to roll back, you can remove it too:

```bash
rm -f ~/.local/bin/tedix.previous
```

### Remove local sign-ins and history (optional)

By default, uninstalling leaves your saved workspace logins, conversation
metadata, command history, and update cache in `~/.tedix`. This makes a later
reinstall convenient.

To end your saved sign-ins but keep the other local data, sign out first. Sign-out
attempts to revoke each sign-in at its authorization server, then removes its
local credentials. It warns when revocation fails or is unavailable; that sign-in
may remain valid until it expires. If another process holds the renewal lock,
credentials are kept so you can retry. Deleting files alone does not revoke
a sign-in:

```bash
tedix logout --all
```

To erase all Tedix CLI data from this computer after signing out, remove its
configuration directory:

```bash
rm -rf ~/.tedix
```

This is permanent local cleanup. It does not delete cloud conversations, runs,
or organization data. To install the CLI again later, follow [Install](#install).

## Check runner setup with `tedix doctor`

Run `tedix -w connect --organization <org> doctor` to see the selected identity
and organization, saved workspace, effective runner policy, external-agent store
size, agent commands on `PATH`, and installed CLI version compared with the
latest release. Add `--json` for the same checks as structured records.

Each line says `ok`, `warn`, or `fail` and gives a command to investigate.
A failed check sets exit code 1; warnings alone do not. The store-size check
warns at 4 MiB and fails at 12 MiB because large profile files can slow credential
exchanges. Doctor reads metadata and policy with the available credential. It
does not refresh credentials, start sign-in or consent, run agents, or install updates.

## Troubleshooting

- `tedix: command not found`: open a new terminal first, because the
  installer's `PATH` change only applies to shells started after it. If it
  persists, add the install directory yourself with
  `export PATH="$HOME/.local/bin:$PATH"`.
- `install directory is not writable`: if the default `~/.local/bin` was
  previously created with `sudo`, run the exact ownership command printed by
  the installer. Otherwise, pass a writable directory to `sh` with
  `TEDIX_INSTALL_DIR`.
- A checkout alias or function shadows the installed CLI: run `type -a tedix`,
  remove the shadowing `tedix` definition, and give checkout execution a
  distinct name such as `tedix-dev`.
- Checksum failure: stop. Do not execute the downloaded file; retry later or
  install an exact known version.
- Unsupported platform: use a supported macOS/Linux artifact or run the CLI
  from a source checkout with Bun.
- Login failure: confirm the organization slug with your administrator, then
  run `tedix login ORG_SLUG` again. `tedix auth status` shows whether a saved
  workspace is already selected without printing its credential.

## Devin CLI, Desktop and cloud

Install the Tedix plugin in your personal Devin scope first:

```sh
devin plugins install tedix-hq/tedix#plugins/tedix -y
devin plugins info tedix
devin mcp login tedix
```

Skills and MCP declarations follow your personal account to CLI, Desktop and
cloud sessions. Connect cloud MCP access through **Customize → MCPs**; complete
OAuth yourself. Local plugin hooks need the Tedix CLI and run only in CLI and
Desktop. Installation does not prove MCP authorization or hook execution.
The Devin CIMD client ID is pending; OAuth readiness remains unverified.
See the [Devin plugin guide](https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/devin.md).

Use the following local setup as a fallback when you need hooks and MCP
configuration without installing the plugin's skills:

Install [Devin CLI](https://docs.devin.ai/cli), then complete its browser login
yourself. With an existing authorized Tedix CLI workspace:

```sh
devin auth login
tedix setup agents --devin --yes
devin mcp login tedix
```

Setup merges `~/.config/devin/config.json` and `mcp_config.json`, preserving
unrelated hooks, settings and servers. A conflicting `tedix` server or invalid
JSON stops setup. It installs opt-in Tedix session, prompt, capture and status
hooks, turns off automatic commit attribution, and disables Claude configuration
imports in Devin to prevent duplicate Tedix hooks and incompatible Claude-only
hooks. Existing Claude files remain intact. Repository `AGENTS.md` loads natively.
Each host's MCP OAuth grant remains separate from the CLI login.

From a source checkout, use your existing Tedix CLI login to run this read-only
smoke test with a project in your selected organization:

```sh
tedix session run --executor devin --brief packages/cli/examples/devin-smoke.txt --project <project-id>
```

The smoke test uses a model turn and reports session telemetry. Devin runs
`tedix auth status` and one `tedix work list --limit 1` read in the workspace
and organization selected by the launcher. Devin prints `DEVIN_TEDIX_SMOKE_OK`
only if both reads succeed. Source development can substitute
`bun packages/cli/src/index.ts` for `tedix`.

Use `tedix setup agents --devin --dry-run` to preview setup. To enable context
reads, bind the repository using `tedix setup agents context bind` or launch
Devin with `TEDIX_PLUGIN_PREFLIGHT=1`. Decision capture and status keep their
existing explicit opt-ins; setup alone does not enable uploads.

Plugin hooks defer to matching setup hooks marked `tedix-managed-devin-hook`
and to the hooks a Tedix runner sets for the Devin sessions it launches. This
requires a CLI with Devin plugin support;
older CLIs fail open for plugin hooks. Setup remains a local fallback so it
does not change your personal Devin Cloud plugin scope.

## OpenCode

The Tedix desktop app adds Tedix to OpenCode with **Add** and signs it in with
**Sign in** under **Agents**. From a terminal, the same steps are:

```sh
tedix setup agents --opencode --yes
opencode mcp auth tedix
```

Setup downloads the published Tedix plugin to
`~/.tedix/plugins/opencode` and adds it to the `plugin` list in
`~/.config/opencode/opencode.jsonc` (or `opencode.json`). It replaces any
earlier Tedix plugin entry, keeps its options and your comments, and saves the
previous file next to it as `.bak-tedix-<time>`. Running it again refreshes the
plugin and changes nothing else. `--dry-run` shows the plan and
`--status` reports whether the plugin is added.

The plugin brings the Tedix connection, skills, session context and the same
lifecycle hooks as Claude Code; see the
[OpenCode plugin guide](https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/opencode.md).
To check that OpenCode can really read from Tedix, run
`tedix setup agents --opencode --verify`. It reads your Tedix profile with
OpenCode's own Tedix sign-in and prints the account it read as; if the read
fails, sign in again with `opencode mcp auth tedix`. This works with OpenCode
1.18.29 or newer and OpenCode 2. If you use both, the check reads the
OpenCode 2 sign-in; `tedix setup agents --remove --opencode` ends both.

To chat with your organization's models in OpenCode, use a separate sign-in:
run `opencode auth login --provider tedix` in OpenCode 1 or
`opencode auth login tedix` in OpenCode 2. Choose one organization and select
the model permission in the browser. You need no account at a model vendor.

## Antigravity

Open **Settings → Agents** in the Tedix desktop app and connect Antigravity,
or run `tedix setup agents --antigravity --yes`. Setup adds Tedix to
`~/.gemini/config/mcp_config.json` and the lifecycle hooks to
`~/.gemini/config/hooks.json`, shared by Antigravity's app, CLI and IDE.
It preserves other servers and hooks and backs up changed files. Run
`agy mcp list` to see the configured server. Connect Tedix in Antigravity's
MCP settings; account sign-in and consent remain yours.

`tedix setup agents --antigravity --verify` uses one Gemini model turn to
read your Tedix profile. A configured server alone does not prove sign-in.
Use `--dry-run` to preview setup, or `--status` to inspect configuration.

Run Work with `tedix runner serve --executor antigravity`. Sessions use a Gemini
model by default; `--model` overrides it. They create a native conversation
before admission without a model call, then run `agy` in headless mode and
read its result event. Antigravity exposes no scriptable remaining quota,
so Tedix reports the budget as unknown.

## Cursor

The Tedix desktop app adds Tedix to Cursor with **Add** and signs it in with
**Sign in** under **Agents**. From a terminal, the same steps are:

```sh
tedix setup agents --cursor --yes
agent mcp login tedix
```

Cursor has no plugin format, so setup writes the Tedix MCP server into
`~/.cursor/mcp.json` and the same lifecycle hooks as Claude Code into
`~/.cursor/hooks.json`. It keeps your other servers and hooks, preserves
comments in `mcp.json`, and saves the previous files next to them as
`.bak-tedix-<time>`. Running it again refreshes the entries and changes
nothing else. `--dry-run` shows the plan, `--status` reports whether the
connection and hooks are in place, and `--verify` asks a headless Cursor
session to read your Tedix profile.

A Cursor session gets the Tedix tools through the MCP connection and the
session context through the hooks. Tedix cannot check a read inside Cursor
from outside it: start a new Cursor session and ask it about your Tedix work.

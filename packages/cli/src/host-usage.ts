// Help is read by the command registry before a command runs. Keep it independent of the host and storage implementations.
export const storageUsage = `Show what Tedix uses on disk, or reclaim it now

  tedix storage              Disk use by area under ~/.tedix
  tedix storage --full       Walk everything and count shared APFS extents once (slow)
  tedix storage clean        Run compaction, expiry and log rotation now
  tedix storage clean --dry-run   Report what clean would reclaim, change nothing
  tedix storage clean --cache-only   Clean dependency caches and verified backup dependencies only

Disk use counts allocated blocks. By default regenerable folders
(node_modules, dist, build, …) are counted but not walked, APFS clones count
once per copy, and measuring stops after 40 s. --full walks everything with
no time limit and counts shared APFS extents once.
Clean reports the observed change in filesystem-available bytes; --dry-run
estimates it from private blocks and hardlinks. Shared extents and concurrent
disk activity can make the actual change differ. Clean stops starting new work
after 6 minutes and leaves the rest to the next pass. --json prints the same data
as JSON.

Automatic cleanup runs at supervisor start, hourly and at settlement deadlines,
at least 5 minutes apart; each pass stops starting new work after 20 minutes. While a pass runs, the
supervisor log gets a progress line every 10 minutes. Regenerable folders
(node_modules, dist, build, …) can be removed from quiet, clean worktrees
after an hour; a settled checkout with uncommitted files loses only the
node_modules its lockfile can reinstall. Claude Code temp folders
(/tmp/claude-<uid>) of runner sessions are removed once their run folder is
gone, unless they hold a Git checkout. Ordinary runs and caches expire after 14 days; archived run
diagnostics after 7 days. Unique restore points, dirty worktrees, active
processes and live Attempts are protected. Logs rotate at 10 MiB with 10 backups.

Below the low free-space watermark (100 GB by default), cleanup works toward
the high watermark (125 GiB by default). It removes cache entries and verified
backup dependencies first, then regenerable files in quiet deferred runs
and eligible settled checkouts (oldest first).
Installed dependencies kept for the next run are not removed to reach a higher
target of your own: spare copies go only below 100 GB free, and the base copy
only below 50 GB. A bounded preflight can remove one cache entry; the supervisor repeats
pressured passes every 10 minutes. A pass that cannot reach the target
logs at most once an hour what the run folders it kept hold, by reason (live,
protected, no settled receipt, error, not reached), with the largest of them;
a pass that frees nothing and finds the same folders logs nothing new.

Thresholds: ~/.tedix/retention.json — compactAfterHours, expireAfterDays,
idleDays, restoreKeepDays (landed Git refs only), logMaxMB, logKeepFiles,
archiveDays, freeDiskLowGiB, freeDiskHighGiB, dependencySpareBudgetGiB
(default 20 GiB across all keys, at most two spares per key), maxItemsPerPass
(default 64).`;

export const hostAgentUsage = `Run the host agent on macOS or Linux to keep runners active and deliver replies.
The previous command, tedix supervise, still works.

  tedix host-agent             Check every 30 seconds until stopped
  tedix host-agent --once      Run one check and exit
  tedix host-agent install     Run it at login as a user LaunchAgent (macOS)
  tedix host-agent uninstall   Stop it and remove the LaunchAgent

On a Mac with the Tedix app, the app runs tedix host-agent itself while it is
open and removes the LaunchAgent; install is for Macs without the app. Runners
go on for up to five minutes while an update replaces the app.
  tedix host-agent runners [--json]
                              List the runners it keeps running (table in a terminal)
  tedix host-agent runners disable|enable|remove <key>
                               Change one runner; the host agent applies it at its next check
  tedix host-agent runners restart <key> [--require-running]
                               Ask one runner to restart; with the flag, fail if it cannot be verified as running
  tedix host-agent activity [--json]
                              Show today's live deployments and recent routing decisions

A Codex session's await-input hook waits 90 seconds for a tedi auto reply. When
one arrives later for a Codex chat still waiting on its question, the
host agent queues it with codex queue (an open window acts on it) or, with no
window open, resumes the session headless with codex exec resume. It sends only
tedi drafts the server marked for automatic delivery, once per question and at
most three in a row, the same rules as the hooks. Claude Code sessions keep
their own await-input wake; a draft that arrives after it stopped waiting is
only logged.

It also delivers your own Tedix OS answers that no hook delivered: a closed
Claude Code session is resumed headless with claude -p --resume in its
directory (a session open in a terminal never is; its hooks deliver there), a
Codex session gets codex queue or codex exec resume. Devin uses devin -p -r
and OpenCode uses opencode run --session, preserving the native session ID.
Working sessions are left to their hooks. Missing or unavailable
sessions leave the answer undelivered for its originating chat. The host agent
never creates a Work Item or chooses another chat; delegation remains explicit.
Enable the optional Lead duty in ~/.tedix/supervisor-lead.json with document
references and existing executor sessions in fallback order, including the T3 runner. It defaults to
20 minutes; --once waits for a due pass. See the CLI guide for configuration.
The host agent also runs every runner listed in
~/.tedix/supervisor-runners.json (written by tedix runner serve --install) as a
child it restarts and stops; tedix host-agent runners lists them.
Requires decision capture for answer delivery. Log: ~/.tedix/supervisor.log.

tedix host-agent logs [--app] [--follow|-f] [-n <lines>]
  Print the last lines (default 50) of ~/.tedix/supervisor.log, or of
  supervisor.app.log (the Desktop app's output) with --app. --follow keeps
  printing new lines and survives the file being rotated or not yet created.`;

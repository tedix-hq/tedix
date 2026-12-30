/** The short map `tedix work --help` prints. Details live in WORK_VERB_HELP. */
export const WORK_OVERVIEW = `tedix work — find, start and finish Work Items

Usage: tedix work <verb> [args] [options]
Details and examples for one verb: tedix work <verb> --help

Every day:
  list                         Open Work, most urgent first
  find "<words>"               Search titles, descriptions and ID prefixes
  show <id>                    Read one item: the brief, last Attempt, readiness
  readiness <id>               See what is blocking a start
  start <id>                   Start an Attempt on it
  comment <id> "<text>"        Post progress, a question or a result
  comments <id>                Read the discussion
  wait <id>                    Wait for the next change
  settle <id> --outcome …      End your Attempt with its result
  complete <id>                Mark checked Work as done

Plan:
  create, accept, edit, priority, not-before, move, parent, relate, unrelate,
  duplicate, cancel, recheck, decide-review, delegate, handoff
Run:
  run, heartbeat, message, stop, pause, resume, trailers, rules, claim-files
Look closer:
  activity, attempts, events, evidence, submit-evidence, verification, get,
  portfolio, health, recovery, scorecard, outcomes, lead-time, checkpoint
Epics:
  epics, epic-get, epic-create, epic-stage, epic-close, epic-reopen,
  epic-attach, epic-detach, epic-move
Requests and approvals (most take --input <json|@path>):
  interaction-list, interaction-get, interaction-create, interaction-respond,
  interaction-cancel, interaction-undelivered, interaction-ack,
  interaction-audit-list, interaction-outbox-list, interaction-draft-delivered,
  approval-list, approval-audit-list, approval-propose, approval-decide
Runners and limits (most take --input <json|@path>):
  scheduler, fleet, clusters, readiness-projection, attempts-projection,
  runner-policy-get, runner-policy-history, runner-policy-set, runner-rules,
  runner-rules-skill, runner-health-list, runner-health-record, attempt-grant,
  provider-credential, admission-get, admission-replace, resource-list,
  resource-put, budget-list, budget-put, authorize-blog, revoke-blog,
  agent-session-report, agent-turn-triage, agent-reply-label,
  agent-reply-draft-request, choose-tool

An <id> can be the first 8 characters. Add --json for scripts.
Exit codes: 0 done · 1 bad command line, nothing was sent · 2 refused or failed.
With --json a failure prints {"error":…,"message","reason","nextCommands"}.
`;

const TASK_CONTRACT = `--task-contract <json|@path> sets version 2 terms: goal, successCriterion,
budget (maxTokens, maxCostUsd), remainingDepth, errorAllowance, returnFormat
and deadline. A child of your running Attempt needs them. A parent accepted
without them allocates no extra tokens or cost.`;

const OWNER = `Without --owner, the person who creates the Work answers for it; for an agent
session that is the person it acts for. A session with no verified person must
name one: --owner <user|tedi|team|system>:<id>.`;

const COMMITS = `Run --commit from a Git checkout that contains the commits, and repeat it for
each one. Short SHAs are expanded.`;

const PAGING = `--limit takes 1–100 (default 25). For the next page, run the printed More
command.`;

/** Help for one verb: only what someone running that verb needs. */
export const WORK_VERB_HELP: Record<string, string> = {
	list: `Usage: tedix work list [filters] [--limit <n>] [--offset <n>] [--json]

Lists accepted Work, most urgent first, with who runs it, whether it is ready to
start, or what it waits for. A search, parent, epic or date also lists proposed
and finished Work; --all does so for everything.

Filters:
  --all                      Include proposed, completed and cancelled Work
  --search <term>            Words in the title (find also reads descriptions)
  --disposition proposed|accepted|completed|cancelled
  --readiness ready|not-ready
  --project <id>  --epic <id>  --parent <id>  --objective <id>
  --kind <kind>  --class <class>  --executor <exec>
  --changed-since <date>  --changed-until <date>
  --mine --as <tedi>         Items one tedi answers for

Example:
  tedix work list --readiness ready
`,
	find: `Usage: tedix work find "<words>" [--project <id>] [--disposition <value>] [--kind <kind>] [--limit <n>] [--json]

Finds Work with all the words in its title or description, or whose ID starts
with the text. Prints full IDs.

Example:
  tedix work find "invoice export"
`,
	show: `Usage: tedix work show <id> [--json]

Reads the brief, the last Attempt, readiness and recent comments.
context is another name for this command. get --json returns the stored record.
`,
	get: `Usage: tedix work get <id> [--json]

Shows the title, status and version that edit checks. Add --json for the stored
record. Use tedix work show <id> for the task brief and recent comments.
`,
	readiness: `Usage: tedix work readiness <id> [--json]
       tedix work readiness [--project <id>]

With an ID, shows whether Work can start, any blockers and what to do next.
Without an ID, counts how much accepted Work is ready and why the rest is not,
and lists missing capabilities for coding Work.
`,
	create: `Usage: tedix work create "<title>" --kind <kind> <where it belongs> [options]

Where it belongs (one of):
  --project <id>             A project; the item takes that project's goal
  --parent <id>              Another Work Item; the item takes its project
  --epic <id>                An epic; the item takes its project, if it has one
  --objective <id>
  --class maintenance|incident|hygiene --expires <duration>

Options:
  --desc <text>              The brief
  --owner <type>:<id>        Who answers for it
  --executor <exec|local:tedi>  --model <provider/model>
  --only-executor            Runners never move the task off --executor
  --risk low|medium|high|critical   (people and operator API keys)
  --review-policy none|check|review|approval  --approval-reviewer <user-id>
  --task-contract <json|@path>

${OWNER}
${TASK_CONTRACT}

Example:
  tedix work create "Fix the invoice export" --kind coding --project <project-id>
`,
	accept: `Usage: tedix work accept <id> --done-when "<what done looks like>" [options]

Options:
  --owner <type>:<id>  --executor <exec>  --priority low|normal|high|urgent
  --review-policy none|check|review|approval  --approval-reviewer <user-id>
  --task-contract <json|@path>

Without a project, the item goes to your organization's Inbox area.
An owner or admin can repair an item with no owner by adding --owner user:<id>.
The owner is saved first, and stays if the acceptance then fails.
${TASK_CONTRACT}
`,
	edit: `Usage: tedix work edit <id> [options]

Changes proposed or accepted Work:
  --title <text>  --description <text>  --description-file <path>
  --executor <exec|local:tedi|unassigned>   unassigned lets Clef choose
  --risk low|medium|high|critical  --priority low|normal|high|urgent
  --expected-work-item-version <n>          Refuse if someone changed it first

Owner or admin only:
  --done-when <text>         A running Attempt reads the new text
  --task-deadline <duration|date>           Move a passed deadline, 30 days at most
  --renew-purpose [--expires <duration|date>]
                             Reopen a lapsed maintenance, incident or hygiene
                             window for 7 days

After a CONFLICT, read tedix work get <id> once and retry once with the new
version. Do not resend the same request.
`,
	priority: `Usage: tedix work priority <id> low|normal|high|urgent
`,
	"not-before": `Usage: tedix work not-before <id> <time|clear>

Sets a start date in UTC, such as 2026-12-01 or 2026-12-01T09:00:00Z. No runner
starts the Work earlier.
`,
	move: `Usage: tedix work move <id> --project <id>

Owner or admin only. Work with an objective takes the new project's objective.
`,
	parent: `Usage: tedix work parent <id> <parent-id|none> [--expected-work-item-version <n>]

Changes or clears the parent.
`,
	relate: `Usage: tedix work relate <id> <other-id> --kind blocks|supersedes|duplicates|references
`,
	unrelate: `Usage: tedix work unrelate <id> <other-id> --kind blocks|supersedes|duplicates|references
`,
	duplicate: `Usage: tedix work duplicate <id> --of <other-id> [--reason <why>]

Closes a proposed item as a duplicate of the other one.
`,
	cancel: `Usage: tedix work cancel <id> [--reason <why>]

Existing cancellation permissions still apply. An agent can also take back its
own proposal with --reason, only if it was never accepted or run, nobody else
has commented and no accepted Work depends on it. Its creation must be recorded
by the server. Own comments and system notes are allowed. Nothing is deleted;
an organization owner or admin can restore a creator-withdrawn proposal.
`,
	recheck: `Usage: tedix work recheck <id> [--reason <why>]

Owner or admin only. Opens an independent Check of a completed item.
`,
	"decide-review": `Usage: tedix work decide-review <id> close|recheck --reason "<why>"

For the accountable owner, after a failed Check was escalated.
`,
	start: `Usage: tedix work start <id> [--worktree [--worktree-root <path>]] [--session-run]

Starts an Attempt: from then on this session holds the Work. If it is refused,
tedix work readiness <id> says what is missing.
  --worktree                 Also create a separate Git worktree for it
  --session-run              Mark it as a runner's session

Next: tedix work comment <id> "<progress>", then tedix work settle <id>.
`,
	run: `Usage: tedix work run <id> [--note <result>] [--commit <sha> ...] -- <command> [args...]

Starts an Attempt, runs the command, keeps the Attempt alive and settles it with
the result. Returns the command's exit code when it fails.

Example:
  tedix work run <id> -- bun test
`,
	heartbeat: `Usage: tedix work heartbeat <id> [--watch [seconds]] [--json]

Keeps your Attempt from expiring. --watch renews it about every 30 seconds for
that total time (default 900, at most 3600). It stops and says why when a
renewal is refused. It never settles or restarts Work.
`,
	settle: `Usage: tedix work settle <id> --outcome <outcome> [--note <summary>] [--commit <sha> ...]

Ends your Attempt. Outcomes:
  succeeded                  The result is there
  landed_unverified          The change is in, but not confirmed live
  waiting_on_user            A person has to answer first
  failed                     The run itself broke
  rejected                   The run finished, its result was not accepted
  cancelled, expired

--review-policy none|check|review|approval changes the review.
${COMMITS}

Example:
  tedix work settle <id> --outcome succeeded --note "Export fixed and checked"
`,
	complete: `Usage: tedix work complete <id> [--note "<why it is done>"]

Marks checked Work as done. If it later proves wrong, say so with a comment.
`,
	trailers: `Usage: tedix work trailers <id>

Prints the lines that end a commit message for this Work.
`,
	rules: `Usage: tedix work rules <id> [--changes-from <git checkout>] [--path <file> ...] [--tool <name> ...]

Lists the organization's rules from past incidents that apply to this change.
Apply each one while you check your result. Reads the changes from Git here, or
in --changes-from.
`,
	handoff: `Usage: tedix work handoff <id> --host codex|claude [--to codex:<chat-id>] [--launch]

Passes the task's context to another coding agent. That agent verifies its own
identity and starts its own Attempt.
`,
	delegate: `Usage: tedix work delegate "<title>" --done-when "<what done looks like>" --via subagent|session
                           [--to <name>] [--parent <id>] [--project <id>] [--session <lead id>]
       tedix work delegate --done <id> --note "<outcome and evidence>" [--commit <sha> ...]

Records a task you hand to another session, and closes it with --done.
${TASK_CONTRACT}
`,
	message: `Usage: tedix work message <id> "<text>" [--interrupt] [--json]

Owner or steward only. The agent reads the message when its current turn ends;
--interrupt stops that turn and applies it now. An ended run only takes an
answer to its open question.
`,
	stop: `Usage: tedix work stop <id> [--reason <why>] [--json]

Owner or steward only. Ends the agent and cancels its Attempt. The reason is
saved as a comment.
`,
	pause: `Usage: tedix work pause <id> [--reason <why>] [--expected-work-item-version <n>] [--json]

Pauses the running Attempt. It keeps its files and session and does not count as
a failed run. For the owner, the steward or the agent itself.
`,
	resume: `Usage: tedix work resume <id>

The paused Attempt's own session continues it. Refused when the Work changed
since the pause.
`,
	comment: `Usage: tedix work comment <id> <text> [--json]
       tedix work comment <id> --body|--message|--text <text>
       tedix work comment <id> --edit <comment-id> <text>
       tedix work comment <id> --delete <comment-id>

Use a Work Item or epic ID when posting. You can edit or delete your own comments;
\`tedix work comments <id>\` lists each comment's id, author, time and full body.
When posting, use --evidence <ref> [--contradicts] to attach evidence or
--idempotency-key <key> to post at most once per key on a Work Item. Epic
comments take neither flag.

A coding agent's note posted through a person's login counts as a status note
and does not hold up an open question. Add --changes-question when the note
changes what the question asks, so the person reads it before answering.

Example:
  tedix work comment <id> "The focused checks passed."
`,
	comments: `Usage: tedix work comments <id> [--limit <n>] [--cursor <nextCursor>] [--json]

Lists each comment on a Work Item, oldest first: its id, author, time and full
body. ${PAGING}
`,
	wait: `Usage: tedix work wait <id> [--input '{"timeoutMs":20000,"cursor":{…}}'] [--json]

Waits up to 25 seconds for a change and prints what happened and the command
to wait again. Scripts can use --json and pass the returned cursor to the next wait.
`,
	"runner-policy-set": `Usage: tedix work runner-policy-set --input <json|@path> [--json]

Input fields:
  expectedRevision  Current revision from runner-policy-get, or 0 if no policy is saved.
  policy            Complete replacement policy. Start from the current or inherited policy.
  reason            Optional explanation for the change (up to 300 characters).

Example (prepare a file without changing the saved policy):
  tedix work runner-policy-get --json |
    jq '{expectedRevision: (.current.revision // 0), policy: (.current.policy // .inherited), reason: "Update runner routing"}' > runner-policy.json
  Review the file and edit the intended settings, then run:
  tedix work runner-policy-set --input @runner-policy.json
`,
	activity: `Usage: tedix work activity [--since <duration|date>] [--project <id>] [--json]

Recent Work changes, newest first, up to 100. For one item, run tedix work events <id>.

Example:
  tedix work activity --since 1h
`,
	attempts: `Usage: tedix work attempts <id> [--limit <n>] [--cursor <cursor>] [--json]

Lists the Attempts on one item. ${PAGING}
`,
	events: `Usage: tedix work events <id> [--limit <n>] [--cursor <nextSequence>] [--json]

Lists everything recorded on one item. ${PAGING}
`,
	evidence: `Usage: tedix work evidence <id> [--claim-key <key>] [--disposition <value>] [--limit <n>] [--cursor <cursor>] [--json]

Lists evidence attached to one item. ${PAGING}
`,
	"submit-evidence": `Usage: tedix work submit-evidence <id> --claim-key <key> --evidence-kind <kind> --evidence <uri>
         [--evidence-media-type <type>] [--evidence-label <label>] [--evidence-metadata <json|@path>]

Attaches evidence to your Attempt.
`,
	verification: `Usage: tedix work verification <id> [--json]

Shows the Check verdict and what happened afterwards.
`,
	portfolio: `Usage: tedix work portfolio [--json]

Health and counts of open and ready Work for each area.
`,
	health: `Usage: tedix work health [--project <id>] [--json]

Problems in how Work is linked, owned and dated.
`,
	recovery: `Usage: tedix work recovery [--project <id>] [--limit <n>] [--cursor <nextCursor>] [--json]

Work that needs a push to continue, as Tedix OS shows it. --limit takes 1–100
(default 50). For the next page, run the printed More command.
`,
	scorecard: `Usage: tedix work scorecard [--json]

What each tedi and runner did in the last 24 hours.
`,
	outcomes: `Usage: tedix work outcomes [--project <id>] [--kind <kind>] [--since <duration|date>] [--until <duration|date>] [--limit <n>] [--json]

Finished Attempts by task kind, tool and model: how many succeeded, landed,
expired or needed rework, with cost and time per success.
`,
	"lead-time": `Usage: tedix work lead-time [--project <id> [--epic <id>] | --objective <id>] [--json]

Median time from start to done, the last 7 days against the 7 before.
`,
	checkpoint: `Usage: tedix work checkpoint [--json]

Shows the Work selected in this chat and open requests addressed to you.
`,
	"claim-files": `Usage: tedix work claim-files <id> --repo-key <key> --path <file> [--path <file> ...]

Owner or admin only. Declares the files the Work needs; they are reserved when
it starts.
`,
	epics: `Usage: tedix work epics [--all] [--project <id>] [--limit <n>] [--json]

Lists open epics; --all includes closed ones. --limit is the total to return
(default 50).
`,
	"epic-get": `Usage: tedix work epic-get <epic-id> [--input <json|@path>] [--json]

Read an epic by ID. With --input, you can supply caseId in the JSON instead.

Example:
  tedix work epic-get <epic-id>
`,
	"epic-create": `Usage: tedix work epic-create --input <json|@path> [--json]

Kinds: delivery (a result due by a date), investigation, incident, customer,
opportunity, legal, operations, other.
`,
	"epic-reopen": `Usage: tedix work epic-reopen <epic-id> [--input '{"stage":"planning"}']

Owner or admin only, within 30 days of closing. The stage defaults to
investigating.
`,
	"epic-move": `Usage: tedix work epic-move <epic-id> --project <id>

Owner or admin only. Moves it to another project in this organization.
`,
	"epic-detach": `Usage: tedix work epic-detach <epic-id> --input '{"workItemId":"<id>"}'

Removes a Work Item from an epic.
`,
	"interaction-list": `Usage: tedix work interaction-list [--limit <n>] [--input <json|@path>] [--json]

Shows open requests, at most 5 at a time.
`,
	"interaction-respond": `Usage: tedix work interaction-respond <request-id> --input <json|@path> [--no-deliver]

Answers a request. --no-deliver closes a status update without sending the
answer to the session that posted it.
`,
	"interaction-ack": `Usage: tedix work interaction-ack --input <json|@path>

Records that a session received your answer. interaction-undelivered lists the
answers that are still waiting.
`,
	"interaction-draft-delivered": `Usage: tedix work interaction-draft-delivered <request-id> --input '{"draftId":"<id>","via":"hook"}'

Records that a tedi's drafted answer reached the session.
`,
	"attempt-grant": `Usage: tedix work attempt-grant <id> --input '{"reason":"<why>"}'
       tedix work attempt-grant <id> --input '{"attemptId":"<id>","reason":"<why>"}'

Allows one more run past the shared run limit, or replaces a failed Attempt.
`,
	"provider-credential": `Usage: tedix work provider-credential <id> --input '{"attemptId":"<id>","provider":"key/aws-bedrock"}'

For the runner holding the Attempt: a temporary credential for the provider key
or gateway (gateway/<name>) its route names.
`,
	"readiness-projection": `Usage: tedix work readiness-projection [--limit <n>] [--input <json|@path>] [--json]

Readiness of the queue. The limit defaults to 25 and stops at 50.
`,
	scheduler: `Usage: tedix work scheduler [--limit <n>] [--input <json|@path>] [--json]

Ready Work in the order runners take it (default 20). factsTruncated means some
facts were cut off, so affected items wait as evaluation_required.
graphTruncated affects the ranking only.
`,
	clusters: `Usage: tedix work clusters --executor-tedi <uuid> [--limit <n>] [--json]

Suggests ready Work that can run together (default 100). Each start is still
checked on its own.
`,
	"authorize-blog": `Usage: tedix work authorize-blog <id> --campaign <key> --content-ids <id,id> --valid-until <date>

Lets this Work publish those blog posts until that date. revoke-blog <id> takes
it back.
`,
	"revoke-blog": `Usage: tedix work revoke-blog <id>
`,
};
WORK_VERB_HELP.context = WORK_VERB_HELP.show!;

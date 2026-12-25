function editDistance(a: string, b: string): number {
	const rows = a.length + 1;
	const cols = b.length + 1;
	const dist = Array.from({ length: rows }, (_, i) =>
		Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
	);
	for (let i = 1; i < rows; i++) {
		for (let j = 1; j < cols; j++) {
			dist[i]![j] = Math.min(
				dist[i - 1]![j]! + 1,
				dist[i]![j - 1]! + 1,
				dist[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		}
	}
	return dist[rows - 1]![cols - 1]!;
}

export function suggestWorkVerbs(
	verbs: readonly string[],
	input: string,
	max = 3,
): string[] {
	const lowered = input.toLowerCase();
	return (
		verbs
			.map((verb) => ({ verb, distance: editDistance(lowered, verb) }))
			// Allow one extra edit in longer verbs, and accept partial verb names.
			.filter(
				({ verb, distance }) =>
					distance <= (verb.length >= 7 ? 3 : 2) ||
					(lowered.length >= 3 && verb.startsWith(lowered)),
			)
			.sort((a, b) => a.distance - b.distance)
			.slice(0, max)
			.map(({ verb }) => verb)
	);
}

export function unknownWorkVerb(verb: string, verbs: readonly string[]): Error {
	const nearest = suggestWorkVerbs(verbs, verb);
	const hint = nearest.length ? ` Did you mean ${nearest.join(", ")}?` : "";
	return new Error(`Unknown work verb "${verb}".${hint}`);
}

export function workHelp(topic: string, verbs: readonly string[]): string {
	if (!topic || topic === "help") return workUsage();
	if (!verbs.includes(topic)) throw unknownWorkVerb(topic, verbs);
	return workUsage(topic);
}

export function workUsage(verb?: string): string {
	if (verb === "comment") {
		return `Usage: tedix work comment <id> <text> [--json]
       tedix work comment <id> --body|--message|--text <text>
       tedix work comment <id> --edit <comment-id> <text>
       tedix work comment <id> --delete <comment-id>

Use a Work Item or epic ID when posting. You can edit or delete your own comments;
\`tedix work comments <id>\` lists each comment's id, author, time and full body.
When posting, use --evidence <ref> [--contradicts] to attach evidence or
--idempotency-key <key> to post at most once per key on a Work Item. Epic
comments take neither flag.

Example:
  tedix -w connect work comment 11111111-1111-4111-8111-111111111111 "The focused checks passed."
`;
	}
	if (verb === "comments") {
		return `Usage: tedix work comments <id> [--limit <n>] [--cursor <nextCursor>] [--json]

Lists each comment on a Work Item, oldest first: its id, author, time and full
body. --limit takes 1–100 (default 25). When more remain, pass the printed
--cursor (nextCursor in JSON) to read the next page. Use a comment id with
\`tedix work comment <id> --edit <comment-id>\` or \`--delete <comment-id>\`.

Example:
  tedix -w connect work comments 11111111-1111-4111-8111-111111111111 --limit 10
`;
	}
	if (verb === "epic-get") {
		return `Usage: tedix work epic-get <epic-id> [--input <json|@path>] [--json]

Read an epic by ID. With --input, you can supply caseId in the JSON instead.

Example:
  tedix -w connect work epic-get 11111111-1111-4111-8111-111111111111
`;
	}
	return `tedix work — create, start and finish Work Items

Usage: tedix work <verb> [args] [options]

Find and inspect Work Items:
  list [--search <term>]  Browse Work Items. Search matches a case-insensitive substring in the title.
  find <query>          Search by title, description or ID prefix
  show <id>             Read the brief, latest Attempt and readiness (also: context <id>)
  readiness <id>        See what is blocking a start
  readiness [--project <id>]  List capability blockers across accepted coding Work
  get <id>              Read the underlying record
  Add --json for machine-readable output.

Lifecycle:
  create "<title>" --kind <kind> (--parent <id> | --project <id> | --epic <id> | --objective <id> | --class <class> --expires <duration>)
              [--project <id>] [--desc|--description <text>] [--owner tedi:<id>] [--executor <exec|local:tedi>] [--model <provider/model>]
              [--epic <id>] [--risk low|medium|high|critical]
              [--review-policy none|check|review|approval] [--approval-reviewer <user-id>]
  accept <id> --done-when "<what done looks like>" [--executor <exec>] [--owner <type>:<id>] [--priority low|normal|high|urgent]
              [--review-policy none|check|review|approval] [--approval-reviewer <user-id>]
  priority <id> <low|normal|high|urgent>
  start <id> [--session-run] [--worktree [--worktree-root <path>]]
  handoff <id> --host codex|claude [--to codex:<chat-id>] [--launch]
          (policy-checked bounded context; the receiving host must verify its own
          executor and start a new Attempt — the launcher's authority never transfers)
  run <id> [--note <result text>] [--commit <sha> ...] -- <command> [args...]
  heartbeat <id> [--watch [seconds]]
  settle <id> --outcome succeeded|landed_unverified|waiting_on_user|failed|rejected|cancelled|expired [--note <summary>]
              (rejected: the run finished but its result was not accepted; failed: the run itself broke)
              [--review-policy none|check|review|approval]
              [--commit <sha> ...]
  complete <id> [--note "<reason for completing checked Work>"]
  decide-review <id> close|recheck --reason "<reason>" (accountable owner, after an escalated Check failure)
  cancel <id> [--reason <summary>]
  recheck <id> [--reason <why>]   (owner/admin: opens an independent Check of a completed item)
  duplicate <id> --of <other> [--reason <why>]   (closes a proposed item as a duplicate of <other>)
  parent <id> <parent|none> [--expected-work-item-version <n>]
  relate <id> <other> --kind blocks|supersedes|duplicates|references
  unrelate <id> <related> --kind <kind>
  move <id> --project <id>   (owner/admin; objective Work takes that project's objective)
  not-before <id> <time|clear>   (start date, UTC: 2026-12-01 or 2026-12-01T09:00:00Z;
              runners are not handed the Work before it and readiness reports not_before)
  trailers <id>
  authorize-blog <id> · revoke-blog <id>

Delegation (a lead session's hand-offs; open ones appear in its prompt context):
  delegate "<title>" --done-when "<what done looks like>" --via subagent|session
           [--to <session or subagent name>] [--parent <id>] [--project <id>] [--session <lead id>]
  delegate --done <id> --note "<outcome and evidence>" [--commit <sha> ...]

Ledger (historical rows on in-flight items stay readable; nothing reviews them):
  submit-evidence <id> --claim-key <key> --evidence-kind <kind> --evidence <uri>
                    [--evidence-media-type <type>] [--evidence-label <label>]
                    [--evidence-metadata <json|@path>]
  evidence <id> [--claim-key <key>] [--disposition <value>] [--limit <n>] [--cursor <cursor>]

Discovery: list [--disposition <value>] [--kind <kind>] [--class <class>]
                [--project <id>] [--epic <id>] [--parent <id>] [--objective <id>]
                [--executor <exec>] [--search <term>] [--offset <n>]
                [--changed-since <iso>] [--changed-until <iso>] [--readiness ready|not-ready]
                [--mine --as <tediSlug>]
           · find <query> [--project <id>] [--disposition <value>] [--kind <kind>] [--limit <n>]
           · portfolio [--json] (health and open and ready Work counts by area)
           · health [--project <id>] [--json] (show Work graph findings)
           · recovery [--project <id>] [--limit <n>] [--cursor <nextCursor>] [--json]
             See the same recovery signals as in Tedix OS. Follow the printed More command
             for the next page, or pass nextCursor from JSON. --limit takes 1–100 (default 50).
           · scorecard [--json] (tedi and runner activity over the last 24 hours)
           · outcomes [--project <id>] [--kind <kind>] [--since <duration|iso>]
                [--until <duration|iso>] [--limit <n>] [--json] (finished Attempts by task
                kind, tool and model: success, landed, expired and rework
                rates, cost and time per success; a retry after a broken run is not rework)
           · lead-time [--project <id> [--epic <id>] | --objective <id>] [--json]
             (median Work lead time, last 7 days against the 7 before; the organization by default)
           In a terminal, list and find shorten titles to fit the width; piped output keeps
           them whole.
           Each accepted row shows its readiness, the same check runners use: ready, or why it
           cannot start yet. The first page of --disposition accepted or --readiness also shows
           readiness totals and counts by reason.
Rules: rules <id> [--changes-from <git checkout>] [--path <file or document> ...] [--tool <name> ...]
       The organization's incident rules that apply to what this Work changed; apply each
       check while verifying your result. Reads changes from Git in --changes-from or here.
Ledgers: attempts <id> · evidence <id> · events <id>  (--limit 1–100, default 25).
         Follow the printed More command or pass --cursor with the previous page's
         nextCursor (JSON or <at>,<id>) for attempts and evidence, or nextSequence for events.
Comments: comments <id> [--limit <n>] [--cursor <nextCursor>] [--json]
          Each comment's id, author, time and full body, oldest first; --limit 1–100,
          default 25. Use the id with comment --edit or --delete.
Activity: activity [--since <duration|iso>] [--project <id>] [--json]
          Lists recent Work changes, newest first. For example, --since 1h lists
          the last hour. Without --since, shows the latest page (up to 100 changes).
Verification: verification <id> [--json]  Show the Check verdict and later outcomes.
Wait: wait <id> [--input '{"timeoutMs":20000,"cursor":{…}}'] [--json]
      Starts from now without a cursor; returns changed record IDs or reason timeout.
      Preserve the cursor for the next wait. Maximum timeout: 25000 ms.
Checkpoint: checkpoint (read selected chat Work and bounded open requests addressed to you; no writes)
Edit:         edit <id> [--title <t>] [--description <text>|--description-file <path>]
                [--done-when <text>] [--executor <exec|local:tedi|unassigned>] [--risk low|medium|high|critical] [--priority <p>]
                [--task-deadline <duration|iso>] [--renew-purpose [--expires <duration|iso>]]
              Changes accepted or proposed Work; --done-when is owner/admin only and a
              running Attempt reads the new text. accept cannot change a done-when.
              Use --executor unassigned to clear the pin and let Clef choose.
              Owner/admin renewal of accepted Work that readiness reports as
              task_contract_blocked or purpose_blocked: --task-deadline 7d moves an
              elapsed task deadline (at most 30 days ahead; delegated child Work whose
              parent run ended becomes yours), --renew-purpose reopens a lapsed
              maintenance, incident or hygiene window for 7 days (--expires to choose).
Collaboration: comment <id> [text] [--body|--message|--text <text>]
               comment <id> --edit <comment-id> <text>  (edit your own comment)
               comment <id> --delete <comment-id>       (delete your own comment)
               comment <id> <text> --evidence <ref> [--contradicts]
                 An active executor's own evidence link is posted as progress unless --contradicts is set.
               comment <id> <text> --idempotency-key <key>  (one comment per key on the item)
               comment <epic-id> <text>  (an epic id posts to the epic's own comment list;
                 no --evidence or --idempotency-key)
Run in progress (owner or steward only; --json prints the stored message):
  message <id> "<text>" [--interrupt]   follow-up the agent reads when its current turn
              ends; --interrupt stops that turn and applies it right away. An ended run
              takes only an answer to its open question.
  stop <id> [--reason <why>]   ends the agent and settles the Attempt as cancelled;
              --reason is saved as a comment on the Work Item.
  pause <id> [--reason <why>] [--expected-work-item-version <n>]   pauses the running Attempt;
              it keeps its checkout and session and does not count as a failed run.
              Its own agent may also pause it.
  resume <id>   the paused Attempt's own session continues it on the same Work
              version; refused when the Work changed since the pause.

Use parent <id> <parent|none> to change or clear a parent later.
--project files the item under a portfolio project and inherits its goal (--objective). For example:
  tedix work create "<title>" --kind coding --project <project-id>
--parent <work-id> links create/delegate to existing Work and inherits its project.
An explicit --project must match the parent. Parent access is checked in the selected organization.
Inherited objectives override --class and --expires defaults.
--epic <epic-id> attaches the new Work Item to an epic. Its project is used when
you omit --project and --parent. For an epic without a project, pass a purpose.
--risk sets risk at creation for people and operator-issued API keys.
Without --owner, the person who creates the Work answers for it; for an agent
session that is the person it acts for or who registered it. An agent session
with no verified accountable person must name one with --owner, or creation is
refused: acceptance needs an owner and only a person can assign one later.
Name someone else with --owner <user|tedi|team|system>:<id>.

Accept states the outcome in plain language with --done-when. A project is
optional: Work with no project goes to your organization's Inbox area, so
runners and boards still find it.
On CONFLICT, read the Work once with \`tedix work get <id>\`, review its current
version and changes, then retry once with an updated request and
\`--expected-work-item-version <current-version>\`. Do not resend the same
stale request or loop.
Owner/admin can repair an ownerless item without recreating it:
  tedix work accept <id> --owner user:<id> --done-when "<what done looks like>"
The owner is saved first; if acceptance fails, that assignment remains.
Create/delegate --parent and accept also support --task-contract <json|@path>:
version 2 terms with goal, successCriterion, budget (maxTokens, maxCostUsd),
remainingDepth, errorAllowance, returnFormat and deadline. A child of your running
Attempt requires these terms. Accept a parent with terms to allocate model usage;
the default admitted parent contract allocates zero additional tokens or cost.

 To settle coding work with --commit, run the command from a Git checkout that
 contains the commits. Repeat --commit for each commit. The CLI expands short
 SHAs and rejects values that do not name a commit in that checkout.

The evidence verb reads the ledger, which is optional execution telemetry that
nothing reviews. Its --claim-key and --disposition filters are applied by the
server before paging, so each page holds up to --limit matching rows.

Factory controls (--input accepts inline JSON or @path):
  Pass --input to list, get, attempts, events, or edit to use native Work inputs and results.
  agent-turn-triage · agent-reply-label · agent-reply-draft-request · agent-session-report · choose-tool
  epics [--all] [--project <id>] [--limit <n>] [--json] (open epics; --all includes closed)
        --limit sets the total to return (default 50). Each request fetches at most 100.
        A limit in --input sets the size of one page (maximum 100).
  epic-get · epic-create · epic-stage · epic-close · epic-attach
  epic-reopen <id> [--input '{"stage":"planning"}'] (owner/admin; within 30 days of closing; default stage investigating)
  epic-move <id> --project <id> (owner/admin; to another project in this organization)
    (the API calls epics cases).
    epic-create kind: delivery (a feature or other result due by a date) · investigation · incident
    · customer · opportunity · legal · operations · other
  epic-detach <caseId> --input '{"workItemId":"<id>"}' (remove a Work Item from an epic)
  runner-health-list · runner-health-record · runner-rules · runner-rules-skill
  provider-credential <id> --input '{"attemptId":…,"provider":"key/aws-bedrock"|"gateway/<name>"}'
    (the runner holding the Attempt: temporary credentials of the own key or gateway its route names)
  runner-policy-get · runner-policy-history · runner-policy-set
  approval-list · approval-audit-list · approval-propose · approval-decide (admission authority)
  interaction-list · interaction-outbox-list · interaction-audit-list · interaction-get
    (interaction-list shows at most 5 open requests; --limit above 5 uses 5)
  interaction-create · interaction-cancel (requests; the API calls them interactions)
  interaction-respond <id> --input '{…}' [--no-deliver] (closing a status update, not answering an ask:
    sets response metadata.delivery="none"; never delivered to the asking session nor handed off)
  interaction-undelivered · interaction-ack (your answers not yet delivered to the asking session; record delivery)
  interaction-draft-delivered <id> --input '{"draftId":…,"via":"hook"}' (an auto draft reached the session: answer in the tedi's name)
  claim-files <id> --repo-key <stable-repo-key> --path <relative-file> [--path ...]
    Declare file requirements with existing owner/admin authority; reservation occurs at start.
  admission-get · admission-replace · resource-list · resource-put
  attempt-grant <id> --input '{"attemptId":…,"reason":…}' (replace a failed Attempt)
  attempt-grant <id> --input '{"reason":…}' (allow one run past the shared run limit)
  budget-list · budget-put
  readiness-projection (default 25; --limit above 50 uses 50 and prints a notice)
  fleet · scheduler · clusters --executor-tedi <uuid>
  List verbs here take --limit 1–100 (default 50 unless noted; scheduler 20, clusters 100).

Scheduler receipts distinguish factsTruncated + truncatedFacts (dependency, capability,
approval, resource, budget, or epic facts; affected candidates are withheld as
evaluation_required) from graphTruncated (ranking only).
Cluster receipts group ranked ready Work into sequential, resource-compatible waves;
they remain advisory and every start re-evaluates admission.

An attempt id is a local lookup pointer scoped to workspace, actor, session, and Work Item;
the server is the only judge of a stale Attempt.
Settled means done: complete carries no evidence count and no review requirement, and a wrong
claim is corrected with an explicit comment observation when noticed rather than prevented by pre-proof
(decisions/minimal-gates-over-pre-proof.md).

Heartbeat --watch [seconds] keeps renewing only the original Attempt, about
every 30 s, for a horizon of 900 seconds by default (maximum 3600); the number
is the total run time, not the interval. Rate limits, timeouts and 5xx errors
retry while the confirmed lease lasts. It stops, printing why, on any other
error, process exit, or the horizon. It does not settle,
complete, or restart work. JSON output is NDJSON.

Exit codes: 0 success · 1 bad command line (unknown verb or flag, a value out of range, or no verb;
nothing was sent) · 2 conflict, stale attempt, rejected evidence, or board error (the server
refused the call or it failed). work run returns its command's exit code when that fails.
With --json, every failure (exit 1 or 2) prints one object on stdout:
{"error":{"message","reason",…},"message","reason","nextCommands":[…]}. Read reason to
tell causes apart. nextCommands holds only runnable tedix commands; a conflict also carries "hint"
with the retry advice.
`;
}

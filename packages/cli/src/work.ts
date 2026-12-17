/**
 * `tedix work` — board verbs for external coding agents (Codex, Claude Code).
 *
 * The #1 adoption lever: agents will not hand-write `tedix code '<js>'` gateway
 * snippets against the work_items board. These verbs expose the canonical
 * attempt and evidence lifecycle while wrapping the org's board MCP tools
 * behind clean verbs with human-readable output (and `--json` for machines).
 *
 * Transport: native calls use the selected gateway credential. Authenticated
 * bootstrap and configured catalog descriptors determine the exact wire names;
 * absent, denied or stale routes fail closed.
 *
 * Acting identity: writes are always bound to the authenticated credential.
 * `--as <tediSlug>` is a read-only namespace selector; it never grants that
 * tedi's authority. Mutation verbs therefore reject `--as` and use the native
 * work namespace, where the gateway/API derive the actor from authentication.
 *
 * Board errors: oRPC contract errors (CONFLICT, NOT_FOUND, BAD_REQUEST, …) cross
 * native transport as a structured value `{ defined, code, status, message }`
 * (not a thrown exception), so `boardErrorFromValue` inspects the normalized
 * value. Claim conflicts and rejected transitions exit non-zero so agents and
 * scripts can branch.
 */

import type { AgentContextResult } from "./agent-context";
import type { ColorMode } from "./terminal";
import type { TedixHomeClient } from "./home-client";
import type { NativeBootstrapCache } from "./native-bootstrap-cache";
import type { WorkAttemptStore } from "./work-attempt-store";
import type {
	cleanupAttemptWorktrees,
	WorktreeRequest,
} from "./worktree-adapter";
import { workRun } from "./work-run";
import { workRules } from "./work-rules";
import { nativeCommands } from "./work-native";
import {
	workActivity,
	workVerification,
	workCreate,
	workReadiness,
	workContext,
} from "./work-queries";
import { workHealth, workPortfolio } from "./work-portfolio";
import { workFind, workList } from "./work-list-queries";
import {
	workEvidence,
	workAttempts,
	workScorecard,
	workLeadTime,
	workEvents,
	workComments,
} from "./work-ledger-queries";
import { workCheckpoint } from "./work-checkpoint";
import {
	workStart,
	workHeartbeat,
	workPause,
	workResume,
} from "./work-run-control";
import {
	workAccept,
	workSettle,
	workSubmitEvidence,
	workComplete,
	workTrailers,
	workCancel,
} from "./work-settlement";
import { workDecideReview, workRecheck } from "./work-review";
import {
	workEdit,
	workMove,
	workDuplicate,
	workParent,
	workRelate,
	workUnrelate,
	workNotBefore,
	workPriority,
} from "./work-graph-edits";
import { workAuthorizeBlog, workRevokeBlog } from "./work-blog-grants";
import { workComment, workMessage, workStop } from "./work-collaboration";
import { workDelegate } from "./work-delegate";
import { workHandoff } from "./work-handoff";
import {
	STRUCTURED_FACTORY_VERBS,
	workStructuredFactory,
	workClaimFiles,
	workEpics,
	workEpicChange,
	workOutcomes,
} from "./work-factory";

export interface WorkOptions {
	command?: string[];
	/** `claim-files`: stable repository namespace and repeatable literal paths. */
	repoKey?: string;
	paths?: string[];
	/** `rules`: the Git checkout to read changes from, and the tools used. */
	changesFrom?: string;
	tools?: string[];
	/** `heartbeat`: renew the original Attempt for a bounded number of seconds. */
	watch?: number;
	lane?: boolean;
	/** `message`: stop the agent's current turn and apply the message now. */
	interrupt?: boolean;
	/** Structured factory procedure input: inline JSON or @path. */
	input?: string;
	taskContract?: string;
	as?: string;
	project?: string;
	/** `create`/`delegate`: existing parent Work UUID. */
	parent?: string;
	/** `create`/`list`: epic UUID. */
	epic?: string;
	search?: string;
	disposition?: string;
	mine?: boolean;
	all?: boolean;
	reason?: string;
	/** `duplicate`: the Work Item that already covers this one. */
	of?: string;
	note?: string;
	event?: string;
	campaign?: string;
	contentIds?: string;
	validUntil?: string;
	limit?: number;
	/** `create`: --desc / --description body. */
	desc?: string;
	/** `edit`: --title and --description-file. */
	title?: string;
	/** `edit`: exact version fence; refresh once after a CONFLICT. */
	expectedVersion?: string;
	/** `create`/`edit`: --risk low|medium|high|critical. */
	risk?: string;
	descriptionFile?: string;
	/** `edit`: owner renewal; --task-deadline <duration|iso>, --renew-purpose [--expires]. */
	taskDeadline?: string;
	renewPurpose?: boolean;
	/** `create` / `accept`: --owner <user|tedi|team|system>:<id>. */
	owner?: string;
	/** `create`: adapter-neutral work kind. */
	kind?: string;
	/** `create` / `accept`: --priority low|normal|high|urgent. */
	priority?: string;
	reviewPolicy?: string;
	approvalReviewer?: string;
	/** `create`: --objective <objectiveId> — the normal purpose path. */
	objective?: string;
	/** `create`: --class maintenance|incident|hygiene — time-bounded exception. */
	workClass?: string;
	/** `create`: --expires <duration|iso> paired with --class (72h, 7d, ISO). */
	expires?: string;
	/** `create`/`accept`: assign executor; `list`: server-side executor filter. */
	executor?: string;
	/** `create`: exact model the executor must run, e.g. key/aws-bedrock/<model>. */
	model?: string;
	/** `list`: zero-based page start; raw string validated by the verb. */
	offset?: string;
	/** `clusters`: explicit active tedi executor selected by an operator. */
	executorTedi?: string;
	/** `accept`: plain-language done-looks-like, written into the contract. */
	doneWhen?: string;
	/**
	 * `settle`: succeeded|landed_unverified|waiting_on_user|failed|rejected|cancelled|expired.
	 * `rejected` means the run finished but its result was not accepted;
	 * `failed` means the run itself broke.
	 */
	outcome?: string;
	/** `settle`: repeatable `--commit <sha>`; each is resolved locally. */
	commit?: string[];
	/** `submit-evidence`: acceptance claim key. */
	claimKey?: string;
	/** `submit-evidence`: typed adapter key. */
	evidenceKind?: string;
	/** `submit-evidence`: optional media type. */
	evidenceMediaType?: string;
	/** `submit-evidence`: optional human-readable label. */
	evidenceLabel?: string;
	/** `submit-evidence`: inline JSON or @path metadata object. */
	evidenceMetadata?: string;
	/**
	 * `interaction-respond --no-deliver`: the answer closes a status update,
	 * so it is never delivered to the asking session or handed off.
	 */
	noDeliver?: boolean;
	/** Agent SESSION id (`--session`); traces a board write to one harness run. */
	session?: string;
	/** `delegate`: subagent|session — how the brief reaches its executor. */
	via?: string;
	/** `delegate`: name of the delegated session or subagent. */
	to?: string;
	/** `delegate --done <id>`: settle that delegation. */
	done?: string;
	/** `handoff`: local coding host receiving one Work Item. */
	host?: string;
	/** `handoff`: launch the host after reading the accepted item. */
	launch?: boolean;
	/** Contradict the settled claim with an explicit comment observation. */
	contradicts?: boolean;
	editComment?: string;
	deleteComment?: string;
	/** Evidence ref (`--evidence`) attached to an explicit comment observation. */
	evidence?: string;
	/** Stable key for retry-safe mutations that require one. */
	idempotencyKey?: string;
	/** Explicit human/operator bypass when a coding harness is using OAuth. */
	operatorOverride?: boolean;
	/** `start`: provision an isolated Git worktree after admission. */
	worktree?: boolean;
	/** Optional parent directory for the provisioned worktree. */
	worktreeRoot?: string;
	/** `activity`, `outcomes`: lookback duration or ISO timestamp. */
	since?: string;
	/** `outcomes`: end of the window, a duration ago or an ISO timestamp. */
	until?: string;
	/** `list`: keep items created or changed at or after this instant. */
	changedSince?: string;
	/** `list`: keep items created or changed at or before this instant. */
	changedUntil?: string;
	/** `list`: keep accepted Work that readiness says is ready, or not ready. */
	readiness?: string;
	/** `attempts`, `evidence`, `events`: continuation from the previous page. */
	cursor?: string;
}

export interface WorkContext {
	errorWorkItemId?: string;
	recordScope?: (scope: {
		projectId?: string;
		workItemId: string;
		heldUntil?: number;
	}) => void;
	/** Effective authenticated gateway/tenant, supplied by CLI routing. */
	mcpUrl?: string;
	organizationId?: string;
	/** Profile, selected organization and credential source fence for discovery. */
	nativeCacheScope?: string;
	/** Local resolver injection for checkpoint isolation tests. */
	resolveContext?: (sessionId?: string) => AgentContextResult;
	/** Clock injection for deterministic heartbeat-loop tests. */
	heartbeatClock?: { now: () => number; wait: (ms: number) => Promise<void> };
	client: Pick<
		TedixHomeClient,
		"callTool" | "callToolWithDestructiveApproval" | "getTimeoutMs"
	>;
	/** Reuses the gateway's native bootstrap and tool names across commands. */
	bootstrapCache?: NativeBootstrapCache;
	/** Optional cancellation from the invoking host. */
	signal?: AbortSignal;
	color: ColorMode;
	json: boolean;
	workspace: string;
	/** Resolved credential source (`stored-login:*`, `external-agent:*`, ...). */
	authSource?: string;
	/** Drops a cached external-agent credential the gateway rejected as inactive. */
	discardCredential?: () => void;
	attemptStore: WorkAttemptStore;
	cleanupWorktrees?: typeof cleanupAttemptWorktrees;
	provisionWorktree?: (request: WorktreeRequest) => {
		path: string;
		branch: string;
		reused: boolean;
	};
	launchHost?: (
		host: "codex" | "claude",
		args: string[],
		env: NodeJS.ProcessEnv,
	) => number;
	/** `handoff`: bounded local working-tree diff (tests inject a fixture). */
	handoffLocalDiff?: () => {
		available: boolean;
		text: string;
		truncated: boolean;
	};
	work: WorkOptions;
}
export type NativeToolContext = Pick<
	WorkContext,
	| "client"
	| "workspace"
	| "mcpUrl"
	| "organizationId"
	| "nativeCacheScope"
	| "bootstrapCache"
	| "signal"
>;

// ─── Dispatch + help ──────────────────────────────────────────────────────────

function firstToken(text: string): [string, string] {
	const trimmed = text.trim();
	const match = trimmed.match(/^(\S+)\s*([\s\S]*)$/);
	return match ? [match[1] ?? "", (match[2] ?? "").trim()] : ["", ""];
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
                kind, tool and model: success, landed and rework rates, cost and time per success)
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

Settle is the completion for coding work. --commit repeats, and every value is
resolved against this checkout first: a short sha expands, a fabricated one is
refused here rather than recorded as a pointer to nothing.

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
  admission-get · admission-replace · attempt-grant · resource-list · resource-put
  budget-list · budget-put
  fleet · scheduler · clusters --executor-tedi <uuid>
  List verbs here take --limit 1–100 (default 50; scheduler 20, clusters 100).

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

type VerbHandler = (
	ctx: WorkContext,
	id: string,
	text: string,
) => Promise<number>;

const VERBS: Record<string, VerbHandler> = {
	...Object.fromEntries(
		Object.keys(STRUCTURED_FACTORY_VERBS).map((verb) => [
			verb,
			(ctx: WorkContext, id: string) => workStructuredFactory(ctx, verb, id),
		]),
	),
	epics: (ctx) => workEpics(ctx),
	"epic-reopen": (ctx, id) => workEpicChange(ctx, "epic-reopen", id),
	"epic-move": (ctx, id) => workEpicChange(ctx, "epic-move", id),
	checkpoint: (ctx, id, text) => workCheckpoint(ctx, id, text),
	"claim-files": (ctx, id, text) => workClaimFiles(ctx, id, text),
	list: (ctx, id) => workList(ctx, id),
	portfolio: (ctx, id) => workPortfolio(ctx, id),
	activity: (ctx, id) => workActivity(ctx, id),
	health: (ctx, id) => workHealth(ctx, id),
	verification: workVerification,
	scorecard: (ctx) => workScorecard(ctx),
	outcomes: (ctx, id) => workOutcomes(ctx, id),
	"lead-time": (ctx, id) => workLeadTime(ctx, id),
	find: (ctx, id, text) => workFind(ctx, text ? `${id} ${text}` : id),
	create: (ctx, id, text) => workCreate(ctx, text ? `${id} ${text}` : id),
	accept: (ctx, id) => workAccept(ctx, id),
	edit: (ctx, id) => workEdit(ctx, id),
	readiness: (ctx, id) => workReadiness(ctx, id),
	rules: (ctx, id) => workRules(ctx, id),
	start: (ctx, id) => workStart(ctx, id),
	run: (ctx, id) => workRun(ctx, id),
	handoff: (ctx, id, text) => workHandoff(ctx, id, text),
	comment: (ctx, id, text) => workComment(ctx, id, text),
	message: (ctx, id, text) => workMessage(ctx, id, text),
	stop: (ctx, id) => workStop(ctx, id),
	"authorize-blog": (ctx, id) => workAuthorizeBlog(ctx, id),
	"revoke-blog": (ctx, id) => workRevokeBlog(ctx, id),
	heartbeat: (ctx, id) => workHeartbeat(ctx, id),
	pause: (ctx, id) => workPause(ctx, id),
	resume: (ctx, id) => workResume(ctx, id),
	settle: (ctx, id) => workSettle(ctx, id),
	"submit-evidence": (ctx, id) => workSubmitEvidence(ctx, id),
	complete: (ctx, id) => workComplete(ctx, id),
	"decide-review": (ctx, id, action) => workDecideReview(ctx, id, action),
	cancel: (ctx, id) => workCancel(ctx, id),
	move: (ctx, id) => workMove(ctx, id),
	duplicate: (ctx, id) => workDuplicate(ctx, id),
	recheck: (ctx, id) => workRecheck(ctx, id),
	parent: (ctx, id, text) => workParent(ctx, id, text),
	relate: (ctx, id, text) => workRelate(ctx, id, text),
	unrelate: (ctx, id, text) => workUnrelate(ctx, id, text),
	"not-before": (ctx, id, text) => workNotBefore(ctx, id, text),
	priority: (ctx, id, text) => workPriority(ctx, id, text),
	delegate: (ctx, id, text) => workDelegate(ctx, text ? `${id} ${text}` : id),
	context: workContext,
	show: workContext,
	evidence: (ctx, id) => workEvidence(ctx, id),
	attempts: (ctx, id) => workAttempts(ctx, id),
	events: (ctx, id) => workEvents(ctx, id),
	comments: (ctx, id) => workComments(ctx, id),
	trailers: (ctx, id) => workTrailers(ctx, id),
};

export function workVerbNames(): string[] {
	return Object.keys(VERBS);
}

/** Bounded Levenshtein distance — verbs are short, so the O(n·m) table is fine. */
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

/** Closest known verbs to a typo, nearest first. Empty when nothing is close. */
export function nearestWorkVerbs(input: string, max = 3): string[] {
	const lowered = input.toLowerCase();
	return (
		workVerbNames()
			.map((verb) => ({ verb, d: editDistance(lowered, verb) }))
			// Within 2 edits (3 for verbs of 7+ letters, so `comit` finds
			// `comment`), or a prefix guess like `comm` → comment. The threshold
			// keeps "xyz" from matching anything.
			.filter(
				({ verb, d }) =>
					d <= (verb.length >= 7 ? 3 : 2) ||
					(lowered.length >= 3 && verb.startsWith(lowered)),
			)
			.sort((a, b) => a.d - b.d)
			.slice(0, max)
			.map(({ verb }) => verb)
	);
}

/** Flags that only one verb (or two) reads; any other verb would drop them. */
function verbBoundFlags(work: WorkOptions) {
	const flag = (flag: string, present: boolean, ...verbs: string[]) => ({
		flag,
		present,
		verbs,
	});
	return [
		flag("--readiness", work.readiness !== undefined, "list"),
		flag("--changed-since", work.changedSince !== undefined, "list"),
		flag("--changed-until", work.changedUntil !== undefined, "list"),
		flag("--offset", work.offset !== undefined, "list"),
		flag("--mine", !!work.mine, "list"),
		flag("--via", work.via !== undefined, "delegate"),
		flag("--done", work.done !== undefined, "delegate"),
		flag("--to", work.to !== undefined, "delegate", "handoff"),
		flag("--no-deliver", !!work.noDeliver, "interaction-respond"),
		flag("--title", work.title !== undefined, "edit"),
		flag("--description-file", work.descriptionFile !== undefined, "edit"),
		flag("--renew-purpose", !!work.renewPurpose, "edit"),
		flag("--task-deadline", work.taskDeadline !== undefined, "edit"),
		flag("--contradicts", !!work.contradicts, "comment"),
		flag(
			"--expected-work-item-version",
			work.expectedVersion !== undefined,
			"edit",
			"pause",
			"parent",
		),
	];
}

/**
 * Dispatch `tedix work <verb> ...`. `args` is the verb plus its positional tail
 * (flags are already parsed into `ctx.work`). Returns a process exit code.
 */
export async function runWork(args: string, ctx: WorkContext): Promise<number> {
	ctx = {
		...ctx,
		work: JSON.parse(JSON.stringify(ctx.work)) as WorkOptions,
		client: {
			callTool: ctx.client.callTool.bind(ctx.client),
			callToolWithDestructiveApproval:
				ctx.client.callToolWithDestructiveApproval.bind(ctx.client),
			getTimeoutMs: ctx.client.getTimeoutMs.bind(ctx.client),
		},
	};
	const parentDeadline = Number(process.env.TEDIX_CLI_READ_DEADLINE_AT);
	nativeCommands.set(ctx, {
		protocolSequence: {},
		// The last renewal at the watch horizon still gets a full call timeout.
		deadlineAt: Math.min(
			Date.now() + ctx.client.getTimeoutMs() + (ctx.work.watch ?? 0) * 1000,
			Number.isFinite(parentDeadline) && parentDeadline > 0
				? parentDeadline
				: Infinity,
		),
	});
	const [verb, rest] = firstToken(args ?? "");
	if (!verb) {
		console.log(workUsage());
		return 1;
	}
	if (verb === "help") {
		const [topic] = firstToken(rest);
		if (topic && !(Object.hasOwn(VERBS, topic) || topic === "help")) {
			const nearest = nearestWorkVerbs(topic);
			const hint = nearest.length ? ` Did you mean ${nearest.join(", ")}?` : "";
			throw new Error(`Unknown work verb "${topic}".${hint}`);
		}
		console.log(workUsage(topic === "help" ? undefined : topic || undefined));
		return 0;
	}
	const [id, text] = firstToken(rest);
	ctx.errorWorkItemId = /^[0-9a-f-]{36}$/i.test(id) ? id : undefined;
	const handler = Object.hasOwn(VERBS, verb) ? VERBS[verb] : undefined;
	if (!handler) {
		const nearest = nearestWorkVerbs(verb);
		const hint = nearest.length ? ` Did you mean ${nearest.join(", ")}?` : "";
		throw new Error(`Unknown work verb "${verb}".${hint}`);
	}
	if (ctx.work.repoKey !== undefined && verb !== "claim-files")
		throw new Error("--repo-key is only valid with work claim-files");
	if (
		ctx.work.since !== undefined &&
		verb !== "activity" &&
		verb !== "outcomes"
	)
		throw new Error("--since is only valid with work activity and outcomes");
	if (ctx.work.until !== undefined && verb !== "outcomes")
		throw new Error("--until is only valid with work outcomes");
	if (
		ctx.work.epic !== undefined &&
		verb !== "create" &&
		verb !== "list" &&
		verb !== "lead-time"
	)
		throw new Error(
			"--epic is only valid with work create, work list and work lead-time",
		);
	if (
		ctx.work.paths !== undefined &&
		verb !== "claim-files" &&
		verb !== "rules"
	)
		throw new Error("--path is only valid with work claim-files and rules");
	if (
		(ctx.work.changesFrom !== undefined || ctx.work.tools !== undefined) &&
		verb !== "rules"
	)
		throw new Error("--changes-from and --tool are only valid with work rules");
	const misplaced = verbBoundFlags(ctx.work).find(
		({ present, verbs }) => present && !verbs.includes(verb),
	);
	if (misplaced) {
		const names = misplaced.verbs.map((name) => `work ${name}`);
		const last = names.pop();
		const list = names.length ? `${names.join(", ")} and ${last}` : last;
		throw new Error(`${misplaced.flag} is only valid with ${list}`);
	}
	if (ctx.work.lane && verb !== "start")
		throw new Error(
			"--session-run (alias --lane) is only valid with work start",
		);
	if (ctx.work.interrupt && verb !== "message")
		throw new Error("--interrupt is only valid with work message");
	if (ctx.work.watch !== undefined) {
		if (verb !== "heartbeat")
			throw new Error("--watch is only valid with work heartbeat");
		if (
			!Number.isInteger(ctx.work.watch) ||
			ctx.work.watch < 1 ||
			ctx.work.watch > 3600
		) {
			throw new Error("work heartbeat --watch requires 1–3600 seconds");
		}
	}
	if ((ctx.work.worktree || ctx.work.worktreeRoot) && verb !== "start") {
		throw new Error(
			"--worktree and --worktree-root are only valid with work start",
		);
	}
	if ((ctx.work.host || ctx.work.launch) && verb !== "handoff")
		throw new Error("--host and --launch are only valid with work handoff");
	if (ctx.work.worktreeRoot && !ctx.work.worktree) {
		throw new Error("--worktree-root requires --worktree");
	}
	if (
		ctx.work.input !== undefined &&
		Object.hasOwn(STRUCTURED_FACTORY_VERBS, verb)
	)
		return workStructuredFactory(ctx, verb, id);
	return handler(ctx, id, text);
}

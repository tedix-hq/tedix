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
import { workUsage } from "./work-usage";
import { workRules } from "./work-rules";
import { nativeCommands } from "./work-native-catalog";
import { workCreate } from "./work-create";
import {
	workActivity,
	workVerification,
	workReadiness,
	workContext,
} from "./work-queries";
import { workHealth, workPortfolio } from "./work-portfolio";
import { WorkPrefixLookupError } from "./work-item-id";
import { workFind, workList } from "./work-list-queries";
import { fail, type WorkOutputContext } from "./work-output";
import {
	workEvidence,
	workAttempts,
	workScorecard,
	workLeadTime,
	workEvents,
	workComments,
} from "./work-ledger-queries";
import { workCheckpoint } from "./work-checkpoint";
import { workStart } from "./work-run-control";
import { workHeartbeat, workPause, workResume } from "./work-attempt-control";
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
import { workClaimFiles } from "./work-claim-files";
import { workEpicChange, workEpics } from "./work-epics";
import { workStructuredFactory } from "./work-factory";
import { STRUCTURED_FACTORY_VERBS } from "./work-factory-verbs";
import { workOutcomes } from "./work-outcomes";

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

export interface WorkContext extends WorkOutputContext {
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
	try {
		if (
			ctx.work.input !== undefined &&
			Object.hasOwn(STRUCTURED_FACTORY_VERBS, verb)
		)
			return await workStructuredFactory(ctx, verb, id);
		return await handler(ctx, id, text);
	} catch (error) {
		if (error instanceof WorkPrefixLookupError)
			return fail(ctx, error.boardError, error.message);
		throw error;
	}
}

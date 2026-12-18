import { agentTraits } from "./agent-traits";
import { routingTierSchema } from "@tedix/api-contract/schemas/runner-routing";
import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import { type WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import {
	LaneDispatchPlanSchema,
	laneDispatchModelRequirement,
} from "@tedix/api-contract/schemas/work-execution";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { type WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import {
	executorName,
	LocalExecutorPreflightError,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import { backoffEta } from "./scheduler-pacing";
import type { ToolLoad } from "./lane-tool-load";
import type { WorkAttempt, Receipt } from "./lane-receipts";
import type { ServeOptions } from "./lane-serve-options";

export type AttemptPage = {
	data: WorkAttempt[];
	nextCursor: { at: string; id: string } | null;
};
export type QueueReadiness = z.infer<typeof WorkItemReadinessSchema>;

/** Share one lazy read per bounded group without prefetching unused pages. */
export function pollProjection<T>(
	ids: string[],
	size: number,
	load: (ids: string[]) => Promise<Map<string, T>>,
) {
	const reads = new Map<string, () => Promise<Map<string, T>>>();
	for (let offset = 0; offset < ids.length; offset += size) {
		const group = ids.slice(offset, offset + size);
		let request: Promise<Map<string, T>> | undefined;
		for (const id of group) reads.set(id, () => (request ??= load(group)));
	}
	return async (id: string) => {
		const row = (await reads.get(id)?.())?.get(id);
		if (!row) throw new Error(`Work projection did not return ${id}`);
		return row;
	};
}

export type PollWorkReads = {
	attempts: (id: string) => Promise<AttemptPage>;
	readiness: (item: DispatchItem) => Promise<QueueReadiness>;
};

export type DispatchItem = Pick<
	WorkItem,
	| "id"
	| "title"
	| "workKind"
	| "description"
	| "startAt"
	| "acceptanceContract"
	| "disposition"
	| "projectId"
	| "version"
	| "metadata"
	| "accountableOwnerType"
	| "accountableOwnerId"
> & {
	activeAttempt?: unknown;
	/** Owner-granted retries; every `dispatchReadyOnly` list row carries it. */
	attemptGrantCount: number;
	handedInAt?: WorkItem["handedInAt"];
	provenance?: WorkItem["provenance"];
	riskLevel?: WorkItem["riskLevel"];
	priority?: WorkItem["priority"];
	reviewPolicy?: WorkItem["reviewPolicy"];
	requiredAuthorities?: WorkItem["requiredAuthorities"];
	requiredCapabilities?: WorkItem["requiredCapabilities"];
	dueDate?: WorkItem["dueDate"];
	deadline?: WorkItem["deadline"];
	executorId?: WorkItem["executorId"];
	executorType?: WorkItem["executorType"];
	dispatchState?: WorkItem["dispatchState"];
	sourceSessionKey?: WorkItem["sourceSessionKey"];
};

/**
 * A dispatch-ready page whose rows lack the grant count would pin every
 * Attempt-limit hold, so an owner's granted retry would never start.
 */
export function dispatchReadyRows(data: unknown): data is DispatchItem[] {
	return (
		Array.isArray(data) &&
		data.every(
			(row) =>
				isRecord(row) &&
				Number.isInteger(row.attemptGrantCount) &&
				(row.attemptGrantCount as number) >= 0,
		)
	);
}

export function dispatchPlan(item: DispatchItem) {
	const stored = (item.metadata?.laneDispatch as
		| { state?: WorkItem["dispatchState"]; reason?: unknown }
		| undefined) ?? { state: undefined };
	// Releasing a granted Check hold stored `reason: null` until 14 Dec 2026;
	// those Checks were skipped by every runner, so read null as no reason.
	const { reason, ...plan } = stored;
	return LaneDispatchPlanSchema.safeParse({
		...plan,
		...(reason === null ? {} : { reason }),
		state: item.dispatchState ?? stored.state,
	});
}

export function routingLabels(item: DispatchItem) {
	const risk = item.metadata?.routingRisk;
	return {
		risk:
			item.riskLevel === "critical" || item.riskLevel === "high"
				? item.riskLevel
				: risk === "low" || risk === "medium" || risk === "high"
					? risk
					: item.riskLevel,
		complexity:
			typeof item.metadata?.complexity === "string"
				? item.metadata.complexity
				: undefined,
		priority: item.priority,
	};
}

function attemptLeaseElapsed(attempt: WorkAttempt) {
	return (
		attempt.outcome === "expired" ||
		(attempt.outcome === null &&
			!!attempt.expiresAt &&
			Date.parse(attempt.expiresAt) <= Date.now())
	);
}

export function attemptEnvironmentFailure(attempt: WorkAttempt) {
	return (
		attemptLeaseElapsed(attempt) ||
		((attempt.outcome === "failed" || attempt.outcome === "rejected") &&
			(attempt.metadata?.failureClass === "environment" ||
				attempt.metadata?.failureSource === "runner" ||
				attempt.metadata?.failureSource === "tedix"))
	);
}

export function failedRoute(attempt: WorkAttempt | undefined) {
	if (
		!attempt ||
		(!attemptLeaseElapsed(attempt) &&
			attempt.outcome !== "failed" &&
			attempt.outcome !== "rejected") ||
		!isRecord(attempt.metadata?.routing)
	)
		return undefined;
	const routing = attempt.metadata.routing;
	const tier = routingTierSchema.safeParse(routing.tier).data;
	if (!tier) return undefined;
	return {
		tier,
		provider:
			typeof routing.providerKey === "string"
				? routing.providerKey
				: typeof routing.modelProvider === "string"
					? routing.modelProvider
					: undefined,
		capacityRefused: routing.capacityRefused === true,
		environmentFailure: attemptEnvironmentFailure(attempt),
	};
}

function receiptNeedsFailover(receipt?: Receipt) {
	return (
		receipt?.outcome === "expired" ||
		(receipt?.outcome === "failed" &&
			(receipt.routing?.capacityRefused === true ||
				(receipt.failure !== undefined && receipt.failure.source !== "agent")))
	);
}

export function failedRoutingAttempt(previous?: Receipt) {
	return receiptNeedsFailover(previous) || previous?.outcome === "failed"
		? previous?.attemptId
		: undefined;
}

// Whole percent, except within a point of the 35% Clef threshold, where a value
// just under it would otherwise round up and read as meeting the threshold.
export function likelyPercent(likely: number): string {
	const percent = likely * 100;
	return Math.abs(percent - 35) < 1
		? percent.toFixed(1)
		: String(Math.round(percent));
}

export function toolChoiceKey(item: DispatchItem, failedAttemptId?: string) {
	const revision = `${item.id}:${item.version}`;
	return failedAttemptId ? `${revision}:${failedAttemptId}` : revision;
}

export function coordinatorSkip(item: DispatchItem): string | undefined {
	const plan = dispatchPlan(item);
	if (!plan.success) return "Work has no ready coordinator selection";
	if (plan.data.state === "held")
		return plan.data.reason
			? `Coordinator hold: ${plan.data.reason}`
			: "Coordinator hold";
}

/**
 * The GitHub owner/name a runner needs as a source to claim this Work.
 * An explicit coordinator pin wins over the repository in Work provenance.
 */
export function requiredRepository(item: DispatchItem): string | undefined {
	const plan = item.metadata?.laneDispatch;
	if (isRecord(plan)) {
		const repository = plan.repository;
		if (typeof repository === "string" && repository.trim())
			return repository.trim();
	}
	const provenance = item.provenance;
	if (isRecord(provenance)) {
		const fullName = provenance.githubFullName;
		if (typeof fullName === "string" && /^[-\w.]+\/[-\w.]+$/.test(fullName))
			return fullName;
	}
}

export function assignedExecutor(item: {
	executorId?: string | null;
	executorType?: WorkItem["executorType"];
	metadata?: WorkItem["metadata"];
}) {
	return item.executorId ?? item.metadata?.executor;
}

export function isLocalAssignment(
	item: Parameters<typeof assignedExecutor>[0],
	executor: string,
) {
	return (
		assignedExecutor(item) === executor &&
		(item.executorType === undefined || item.executorType === "external_agent")
	);
}

export function matchesLaneAssignment(
	item: Parameters<typeof assignedExecutor>[0],
	executor: ServeOptions["executor"],
) {
	const assigned = String(assignedExecutor(item));
	if (
		agentTraits(assigned).requiresExternalAgentAssignment &&
		item.executorType !== "external_agent"
	)
		return false;
	return executor === "any-local"
		? (assigned === "any-local" ||
				LocalExecutorSchema.safeParse(assigned).success) &&
				(item.executorType == null || item.executorType === "external_agent")
		: isLocalAssignment(item, executor);
}

export function leaseMayBeLive(attempt: unknown): boolean {
	const expiry =
		isRecord(attempt) && typeof attempt.expiresAt === "string"
			? Date.parse(attempt.expiresAt)
			: NaN;
	return !Number.isFinite(expiry) || expiry > Date.now();
}

/**
 * Work of another project that names no repository: that project's runner
 * takes it, so a project runner skips it without logging it on every pass.
 */
export const OUTSIDE_RUNNER_PROJECT =
	"Work outside the runner project must name a matching repository";

export function revisionDispatchSkip(
	item: DispatchItem,
	executor: ServeOptions["executor"],
	coordinated: boolean,
	repository?: string,
	project?: string,
): string | undefined {
	if (item.disposition !== "accepted") return "Work is not accepted";
	if (
		!matchesLaneAssignment(item, executor) &&
		!(coordinated && isLocalAssignment(item, "any-local"))
	)
		return `Work is not assigned to ${executor}`;
	if (!item.projectId) return "Work has no project";
	const required = requiredRepository(item);
	if (required && required !== repository)
		return `Work requires the ${required} repository`;
	if (project && item.projectId !== project && !required)
		return OUTSIDE_RUNNER_PROJECT;
	if (coordinated) {
		const skip = coordinatorSkip(item);
		if (skip) return skip;
	}
	// A declared exact executor+model pins this Work to one harness: another
	// named lane cannot claim it (an any-local lane narrows at route time).
	const modelPin = laneDispatchModelRequirement(item.metadata?.laneDispatch);
	if (modelPin && executor !== "any-local" && modelPin.executor !== executor)
		return `Work requires ${modelPin.executor || "another executor"} on model ${modelPin.model || "(unset)"}`;
}

export function dispatchSkip(
	item: DispatchItem,
	comments: Pick<WorkItemComment, "authorType" | "authorId" | "body">[] = [],
	executor: ServeOptions["executor"] = "codex",
	coordinated = false,
	repository?: string,
	project?: string,
): string | undefined {
	return (
		revisionDispatchSkip(item, executor, coordinated, repository, project) ??
		liveDispatchSkip(item, comments)
	);
}

export function liveDispatchSkip(
	item: DispatchItem,
	comments: Pick<WorkItemComment, "authorType" | "authorId" | "body">[],
): string | undefined {
	if (item.startAt && Date.parse(item.startAt) > Date.now())
		return `Work is scheduled for ${item.startAt}`;
	if (item.activeAttempt && leaseMayBeLive(item.activeAttempt))
		return "Work already has a live Attempt";
	// Workspace chat records the requesting person as owner. The brief is
	// their instruction to the coding agent; protected effects are gated at use.
	if (
		item.workKind === "coding" &&
		item.sourceSessionKey?.startsWith("workspace:") &&
		item.accountableOwnerType === "user" &&
		item.accountableOwnerId
	)
		return;
	const hold = ownerHold(item);
	if (!hold) return;
	if (item.accountableOwnerType !== "user" || !item.accountableOwnerId)
		return `${OWNER_HOLD}: ${hold.cause}, and the task has no person as its accountable owner. Make a person its owner; they then allow or refuse it.`;
	const assigned = String(assignedExecutor(item) ?? "");
	// Any version: an older permission still stands after the task is edited.
	const note = new RegExp(`^Delegation: ${assigned}(?:\\s|$)`, "m");
	const allowed = comments.some(
		(comment) =>
			comment.authorType === "user" &&
			comment.authorId === item.accountableOwnerId &&
			note.test(comment.body),
	);
	if (!allowed)
		return `${OWNER_HOLD}: ${hold.cause}. The owner allows it with Allow on the request, or a comment that starts with "Delegation: ${assigned}".`;
}

/**
 * How long a tool must be unable to take Work before Work waiting for it
 * moves to the next tool in its routing rule.
 */
export const FAILOVER_WAIT_MS = 5 * 60_000;

/** Bound per-item rereads of Work that is waiting. All lanes share one login's gateway budget. */
export const HELD_ITEM_RECHECK_MS = 5 * 60_000;

/** Work a person kept on its tool: only those fields count, never wording. */
export function keepsItsTool(
	item: Pick<DispatchItem, "metadata" | "executorId" | "executorType">,
): boolean {
	const metadata = item.metadata ?? {};
	const tags = Array.isArray(metadata.tags) ? metadata.tags : [];
	const assigned = assignedExecutor(item);
	return (
		(item.executorType === "external_agent" &&
			typeof assigned === "string" &&
			agentTraits(assigned).keepsAssignment) ||
		metadata.onlyExecutor === true ||
		!!metadata.requiredExecutor ||
		!!metadata.executorRequirement ||
		tags.some((tag) => typeof tag === "string" && tag.startsWith("requires:"))
	);
}

/**
 * The load facts behind a pick, in plain words: the busiest other tool
 * offered and the chosen tool's recent record.
 */
export function loadNote(
	chosen: LocalExecutor,
	offered: LocalExecutor[],
	load: Record<LocalExecutor, ToolLoad>,
	policy?: RoutingPolicy,
): string {
	const parts: string[] = [];
	const running = (executor: LocalExecutor) => load[executor]?.running ?? 0;
	const busiest = offered
		.filter((executor) => executor !== chosen)
		.sort((a, b) => running(b) - running(a))[0];
	if (busiest && running(busiest) > running(chosen))
		parts.push(
			`${executorName(busiest, policy)} is running ${running(busiest)} tasks, ${executorName(chosen, policy)} ${running(chosen)}`,
		);
	const recent = load[chosen]?.recent;
	if (recent?.total)
		parts.push(
			`${executorName(chosen, policy)} finished ${recent.finished} of ${recent.total} tasks in 14 days`,
		);
	return parts.length ? `. ${parts.join("; ")}` : "";
}

/** Why a tool cannot take Work, in plain words, from its routing refusal. */
export function unavailableDetail(executor: string, error: Error): string {
	const name = executorName(executor);
	const until = error.message.match(
		new RegExp(`${executor}: budget backoff until (\\S+?)\\)?(?:;|$)`),
	)?.[1];
	if (until && Number.isFinite(Date.parse(until)))
		return `${name} is out of credits or at its usage limit until ${backoffEta(Date.parse(until))}`;
	if (new RegExp(`${executor}: \\d+% remaining`).test(error.message))
		return `${name} is near its usage limit`;
	const pace = error.message.match(
		new RegExp(`${executor}: ahead of weekly pace; (.+?)\\)?(?:;|$)`),
	)?.[1];
	if (pace) return `${name} is ahead of its weekly pace: ${pace}`;
	if (error instanceof LocalExecutorPreflightError)
		return `${name} failed its start check`;
	return `${name} cannot take Work: ${error.message.replace(`${executor}: `, "")}`.slice(
		0,
		300,
	);
}

/** Start of every skip reason for Work that waits on its owner's permission. */
export const OWNER_HOLD = "Needs the owner";

/**
 * Kinds of Work whose purpose is a step only the owner may allow, with the
 * owner's undo note. Risky steps inside other Work are gated where the tool
 * is called, not guessed from the task's words.
 */
const OWNER_KINDS: Partial<
	Record<
		string,
		{ cause: string; action: string; undo: string; oneWay: boolean }
	>
> = {
	finance: {
		cause: "it is a finance task, which can move money",
		action: "money",
		undo: "A refund or cancellation is a separate action and is not guaranteed.",
		oneWay: false,
	},
	outbound: {
		cause:
			"it is an outbound task, which contacts people outside the organization",
		action: "external_message",
		undo: "Sent messages cannot reliably be recalled.",
		oneWay: true,
	},
	legal: {
		cause: "it is a legal task, which can make a commitment",
		action: "legal",
		undo: "Ending a commitment requires a separate agreement or legal process.",
		oneWay: true,
	},
};

/**
 * Why Work waits for its owner, read only from fields a person set on it:
 * `metadata.needsOwner` (true or a short reason), a finance, outbound or
 * legal kind, or critical risk. Nothing is inferred from the description.
 */
export function ownerHold(
	item: Pick<DispatchItem, "workKind" | "metadata"> & {
		riskLevel?: DispatchItem["riskLevel"];
	},
):
	| { cause: string; action?: string; undo?: string; oneWay?: boolean }
	| undefined {
	const flag = item.metadata?.needsOwner;
	if (typeof flag === "string" && flag.trim())
		return { cause: `its creator marked it: ${flag.trim().slice(0, 200)}` };
	if (flag === true)
		return { cause: "its creator marked it as needing the owner" };
	const kind = item.workKind ? OWNER_KINDS[item.workKind] : undefined;
	if (kind) return kind;
	if (item.riskLevel === "critical") return { cause: "its risk is critical" };
}

function shortTitle(title: string, room: number) {
	const text = title.replace(/\s+/g, " ").trim();
	return text.length > room ? `${text.slice(0, room - 1)}…` : text;
}

/**
 * The one OS request a lane raises when it skips Work for a missing owner
 * delegation. Its Allow posts the owner's version-specific Delegation comment
 * through the `delegate_work` card effect; the lane itself never adds it or
 * changes the owner. The server keeps one card per Work version and person
 * and retires it when the Work finishes or changes.
 */
export function laneDelegationRequest(
	item: Pick<
		DispatchItem,
		| "id"
		| "title"
		| "version"
		| "workKind"
		| "metadata"
		| "accountableOwnerType"
		| "accountableOwnerId"
	> & { riskLevel?: DispatchItem["riskLevel"] },
	reason: string,
	operatorUserId: string | undefined,
):
	| {
			workItemId: string;
			kind: "question" | "input";
			subject: string;
			prompt: string;
			reason: string;
			notificationReason: "blocked_approval";
			requestedFrom: { type: "user"; id: string };
			metadata: Record<string, unknown>;
	  }
	| undefined {
	const hold = reason.startsWith(OWNER_HOLD) ? ownerHold(item) : undefined;
	if (!hold) return;
	const executor = String(assignedExecutor(item) ?? "");
	const agent = executorName(executor);
	const owner =
		item.accountableOwnerType === "user" && item.accountableOwnerId
			? item.accountableOwnerId
			: undefined;
	const target = owner ?? operatorUserId;
	if (!target) return;
	const laneBlocker = {
		kind: owner ? "owner_delegation" : "accountable_owner",
		executor,
		workVersion: item.version,
		cause: hold.cause,
		...(hold.action ? { matchedActions: [{ action: hold.action }] } : {}),
	};
	if (!owner) {
		const title = shortTitle(item.title, 120);
		return {
			workItemId: item.id,
			kind: "input",
			subject: `Choose an accountable owner for "${title}"`,
			prompt: `${agent} paused "${title}" because ${hold.cause}, and the task has no person who can allow that. An organization owner or admin can make a person the task's accountable owner; that person then gets a card to allow or refuse it.`,
			reason:
				"Only a person can become the accountable owner who allows this step.",
			notificationReason: "blocked_approval",
			requestedFrom: { type: "user", id: target },
			metadata: { source: "lane-dispatch-blocker", laneBlocker },
		};
	}
	const title = shortTitle(item.title, 200);
	const ask = `Allow ${agent} to proceed?`;
	const undo = hold.undo ?? "An undo path has not been verified.";
	const scope = `${agent} may do what this task describes, and nothing beyond it.`;
	const whyNow = `${agent} paused this task because ${hold.cause}. It waits until you answer.`;
	const allow = `Posts your permission on the task; ${agent} starts on its next check.`;
	const story = `${agent} needs your permission for “${title}”.`;
	return {
		workItemId: item.id,
		kind: "question",
		subject: ask,
		prompt: `${story}\n\n${whyNow}\n\nAllow: ${allow}\nNo: nothing is posted and the task keeps waiting.\nLater: the card stays and the task waits.\n\nPermission text: ${scope}\n\nUndo: ${undo}`,
		reason: "Only the task's accountable owner can allow this step.",
		notificationReason: "blocked_approval",
		requestedFrom: { type: "user", id: target },
		metadata: {
			source: "lane-dispatch-blocker",
			laneBlocker,
			decisionDeck: {
				version: 1,
				kind: "approval",
				classId: "lane-delegation",
				proposal: `Let ${agent} work on “${title}”? ${whyNow}`,
				whyNow,
				recommendation:
					"Read the task before allowing; accepting a task does not by itself give this permission.",
				preview: { body: scope },
				reversibility: hold.oneWay ? "one_way" : "unknown",
				tasteOrStrategy: false,
				protectedEffects: [],
				blastRadius: `Only this task; ${agent} may do what it describes.`,
				confidence: null,
				costOfWaiting: "The task waits; no agent works on it.",
				reasoning: `The runner holds this task until its accountable owner allows it, because ${hold.cause}. Undo: ${undo}`,
				options: [
					{
						id: "allow",
						label: "Allow",
						intent: "approve",
						consequence: allow,
						cost: `${agent} may do what the task describes.`,
						effect: {
							kind: "delegate_work",
							workItemId: item.id,
							executor,
							workVersion: item.version,
						},
					},
					{
						id: "no",
						label: "No",
						intent: "reject",
						consequence: "Nothing is posted; the task keeps waiting.",
						cost: "No agent works on this task until it changes.",
					},
					{
						id: "later",
						label: "Later",
						intent: "later",
						consequence: "Keeps this card; the task waits.",
						cost: "The task waits meanwhile.",
					},
				],
			},
			cardPresentation: {
				version: 2,
				title: ask,
				body: allow.slice(0, 120),
				story,
				whyMe: "You own this task.",
				stakes: hold.oneWay
					? "Some effects cannot be undone."
					: "Undo path unverified.",
				recommendation: "Read the task before allowing.",
				effectStatus: "known",
			},
		},
	};
}

/**
 * The one request a runner raises when it stops starting a Work revision
 * until a person changes the Work. It carries the lane-blocker source, so the
 * server keeps one per Work version and person and retires it when the Work
 * changes or finishes.
 */
export function laneHoldRequest(
	item: Pick<
		DispatchItem,
		| "id"
		| "title"
		| "version"
		| "metadata"
		| "accountableOwnerType"
		| "accountableOwnerId"
	>,
	hold: { reason: string; note?: string },
	operatorUserId: string | undefined,
) {
	const target =
		item.accountableOwnerType === "user" && item.accountableOwnerId
			? item.accountableOwnerId
			: operatorUserId;
	if (!target) return;
	const executor = String(assignedExecutor(item) ?? "");
	const agent = executorName(executor);
	const title = shortTitle(item.title, 120);
	return {
		workItemId: item.id,
		kind: "input" as const,
		subject: `What should happen with "${title}"?`,
		prompt: `${agent} stopped working on "${title}". ${hold.reason}${hold.note ? `\n\nLast note from the runner: ${hold.note}` : ""}\n\nThe task stays accepted. Edit it to try again, or cancel it. This request closes when the task changes.`,
		reason: "No agent works on this task until a person changes it.",
		notificationReason: "failure" as const,
		requestedFrom: { type: "user" as const, id: target },
		metadata: {
			source: "lane-dispatch-blocker",
			laneBlocker: {
				kind: "execution_hold",
				executor,
				workVersion: item.version,
			},
		},
	};
}

/**
 * The done-when a dispatcher may accept a proposed item with: the item is
 * assigned to this executor and its description carries a `## Done when`
 * section. Anything else stays proposed for a human.
 */
export function proposedAcceptance(
	item: Pick<
		DispatchItem,
		"disposition" | "description" | "metadata" | "accountableOwnerId"
	> &
		Pick<DispatchItem, "executorId" | "executorType">,
	executor: ServeOptions["executor"],
): string | undefined {
	if (item.disposition !== "proposed") return;
	// Tedix refuses to accept work nobody answers for; leave it in triage.
	if (!item.accountableOwnerId) return;
	if (
		!matchesLaneAssignment(item, executor) ||
		assignedExecutor(item) === "any-local"
	)
		return;
	const match = /^## Done when\s*\n([\s\S]*?)(?=\n## |$)/m.exec(
		item.description ?? "",
	);
	const done = match?.[1]?.trim();
	return done && done.length <= 2000 ? done : undefined;
}

/** Read the newest persisted choice for this revision, including after a restart. */
export function runnerChoice(
	comments: Pick<WorkItemComment, "body" | "createdAt">[],
	version: number,
	afterAttemptId?: string,
): Record<string, unknown> | null {
	for (const comment of [...comments].sort((a, b) =>
		b.createdAt.localeCompare(a.createdAt),
	)) {
		const line = comment.body
			.split("\n")
			.find((line) => line.startsWith("Runner choice: "));
		if (!line) continue;
		try {
			const choice: unknown = JSON.parse(line.slice("Runner choice: ".length));
			if (
				isRecord(choice) &&
				choice.workVersion === version &&
				(!afterAttemptId || choice.afterAttemptId === afterAttemptId)
			)
				return choice;
		} catch {}
	}
	return null;
}

/**
 * A cancelled Attempt that carries no verdict on the Work: the agent declared
 * a wait, or the runner cancelled it before the agent turn started (a runner
 * stop, or a Work revision landing during start). Only the wait this receipt
 * still holds open keeps the revision parked; a person's or the agent's own
 * cancellation carries neither marker and stays a recorded result.
 */
export function cancelledWithoutVerdict(
	attempt: {
		id: string;
		outcome: string | null;
		metadata?: Record<string, unknown> | null;
	},
	previous?: {
		attemptId?: string;
		waitResponseId?: string;
		waitReleasedAt?: number;
	},
): boolean {
	if (attempt.outcome === "waiting_on_user") return true;
	if (attempt.outcome !== "cancelled") return false;
	if (attempt.metadata?.agentTurnStarted === false) return true;
	const result = attempt.metadata?.laneResult;
	if (!isRecord(result)) return false;
	if (result.outcome === "deferred" || result.outcome === "blocked")
		return true;
	return (
		result.outcome === "waiting_on_user" &&
		(previous?.attemptId !== attempt.id ||
			previous.waitResponseId !== undefined ||
			previous.waitReleasedAt !== undefined)
	);
}

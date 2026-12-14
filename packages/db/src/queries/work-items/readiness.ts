import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import { workRunBlockWait } from "./run-block";
import { reassignmentWait } from "./reassignment-wait";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { workReviewWaitDetail } from "./hand-in";
import { unstartedOverdueCheckAttempt } from "./attempt-expiry";
import {
	decodeOrganizationApprovalPolicy,
	getOrganizationApprovalPolicy,
	selectOrganizationApprovalPolicyRows,
} from "../os-approval-rules";
import type { OrganizationApprovalPolicy } from "@tedix/api-contract/utils/organization-approval-policy";
import {
	workHasUnresolvedHumanInteraction,
	HUMAN_WAIT_DETAIL,
} from "./human-wait";
import { chunkForBoundParams } from "../../utils/batch";
import {
	workDeferralWait,
	buildWorkDeferralHistoryStatement,
	evaluateWorkDeferralWait,
	workDeferralChangedAt,
} from "./deferral";
import { taskContractRefusal } from "./task-contract";
import {
	laneDispatchHasNoSettledResult,
	laneLatestTaskFailure,
	laneRetryBackoff,
	workAttemptLimitAvailable,
	workAttemptLimitReason,
} from "./attempt-limit";
import { readLaneFailureRetry } from "./lane-attempt-grants";
import { inheritedChildAuthority } from "./child-delegation";
import { WorkControlError } from "./factory-validation";
import {
	matchesWorkApprovalVersion,
	ownerWorkApprovalIsCurrent,
	ownerWorkDelegation,
} from "./planning-approval";
import {
	ensureWorkRiskApproval,
	buildWorkRiskApprovalsStatement,
	workRunnerOwnerIds,
} from "./approvals";
import { findSpentCreditBudget } from "./budgets";
import {
	dependencyBlocks,
	heldLandingAttemptId,
	WAITING_FOR_CHILDREN_DETAIL,
	workWaitsForChildren,
} from "./dependency-readiness";
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, jsonRead } from "../../core-store/dialect";
import {
	type WorkItemReadiness,
	type WorkItem,
	type WorkItemKind,
	workAttempts as d1WorkAttempts,
	workItemRelations as d1WorkItemRelations,
	workItems as d1WorkItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workCaseItems as d1WorkCaseItems,
	workResourceRequirements as d1WorkResourceRequirements,
	CREDIT_BUDGET_CURRENCY,
} from "../../schema/work-factory";
import {
	ACTIVE_ATTEMPT_STATES,
	selectedStoredColumns,
	WorkFactoryError,
} from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import {
	evaluateWorkAdmissionApprovals,
	evaluateWorkAdmissionEligibility,
	independentWorkApprovals,
	secondRiskApprovalDetail,
	WORK_ADMISSION_APPROVAL_ACTION,
	type WorkAdmissionApprovalDecision,
} from "./admission-approval-policy";
import { hasActivePurposeContext } from "./purpose";

export interface WorkItemReadinessReason {
	code: Exclude<WorkItemReadiness, "ready">;
	detail: string;
}
export type WorkItemReadinessGateName =
	| "disposition"
	| "purpose"
	| "dependencies"
	| "capabilities"
	| "approvals"
	| "risk"
	| "budget"
	| "task_contract"
	| "resources"
	| "attempt"
	| "not_before";
export interface WorkItemReadinessGate {
	gate: WorkItemReadinessGateName;
	evaluation: "passed" | "failed" | "unknown";
	detail: string;
}
export interface WorkItemReadinessResult {
	workItemId: string;
	state: WorkItemReadiness;
	ready: boolean;
	reassignmentWait?: string;
	reasons: WorkItemReadinessReason[];
	/** Distinguishes list summary reasons that share a readiness state. */
	listReason?: string;
	attemptLimitReached?: true;
	derivedAt: string;
	gates: WorkItemReadinessGate[];
}

export interface WorkItemReadinessProjectionCursor {
	createdAt: string;
	id: string;
}

export type WorkItemReadinessProjectionSummary = Pick<
	WorkItem,
	| "id"
	| "title"
	| "disposition"
	| "workKind"
	| "riskLevel"
	| "priority"
	| "projectId"
	| "accountableOwnerType"
	| "accountableOwnerId"
	| "createdAt"
	| "updatedAt"
	| "version"
>;

export interface WorkItemReadinessProjectionRow {
	workItem: WorkItemReadinessProjectionSummary;
	readiness: WorkItemReadinessResult;
	hasLiveAttempt: boolean;
}

interface ReadinessFacts {
	reassignmentWait?: string | null;
	approvalPolicy: OrganizationApprovalPolicy;
	humanWait: boolean;
	runBlockWait?: string | null;
	deferralWait?: string;
	contractRefusal?: string;
	item: WorkItem;
	ownerDelegated: boolean;
	attemptLimitAvailable: boolean;
	latestTaskFailureId?: string | null;
	/** The landed, unconfirmed Attempt that keeps this Work off runner lists. */
	unverifiedLandingAttemptId?: string | null;
	/** This Work version already has a settled successful result. */
	settledResult?: boolean;
	inheritedAuthority?: boolean;
	derivedAt: string;
	activeAttemptId?: string;
	reviewExecutorId?: string;
	/** The open independent Check of this Work and what its run blocker waits for. */
	openCheck?: { id: string; wait?: string };
	blockingDependencyId?: string;
	waitsForChildren: boolean;
	hasResourceRequirement: boolean;
	hasBudgetEnvelope: boolean;
	availableCapabilities?: string[];
	approvalReceipts?: readonly WorkAdmissionApprovalDecision[];
	/** The people whose own agents run this Work; their approvals do not admit it. */
	runnerOwnerIds?: readonly string[];
	budgetAdmissible?: boolean;
	/** A stop-mode credit budget of this Work that is used up. */
	spentCreditBudget?: { scopeType: string; scopeId: string } | null;
	resourcesAvailable?: boolean;
}

/**
 * The Work's start date while it is still ahead: no runner is handed the Work
 * before it. A person, or an agent that found it has to wait for a date, sets it.
 */
function workNotBefore(
	item: Pick<WorkItem, "startAt">,
	now: string,
): string | undefined {
	return item.startAt && Date.parse(item.startAt) > Date.parse(now)
		? item.startAt
		: undefined;
}

function notBeforeDetail(startAt: string) {
	return `Waits for its start date, ${startAt}. No runner starts it earlier; clear or change the start date to start it sooner.`;
}

/**
 * Why a held Work stays off the runner's dispatch list, in one line. The
 * dispatch column is the same fact `dispatchReadyOnly` and the lane-ready
 * index read, so a held item can never also report `ready`: it answers with
 * the recorded hold reason, the review wait that parked it, or the bare hold
 * otherwise.
 */
function workHeldDispatchDetail(
	item: Pick<WorkItem, "metadata">,
	reviewWait?: string,
): string {
	if (reviewWait) return reviewWait;
	const plan = item.metadata?.laneDispatch;
	const reason =
		plan && typeof plan === "object" && !Array.isArray(plan)
			? (plan as { reason?: unknown }).reason
			: undefined;
	if (typeof reason === "string" && reason) return reason;
	return "A dispatch plan holds this Work; its coordinator or a new dispatch plan releases it.";
}

/**
 * One line for Work moved to another route on this revision: the route the
 * routing model picked and why.
 */
function reroutedDetail(item: Pick<WorkItem, "metadata" | "version">) {
	const move = item.metadata?.idleReassignment;
	const pick =
		move && typeof move === "object" && !Array.isArray(move)
			? (move as { version?: unknown; routingPick?: unknown })
			: undefined;
	if (pick?.version !== item.version) return;
	const route = pick.routingPick as
		| {
				executor?: string;
				model?: string | null;
				reason?: string;
				decider?: string;
		  }
		| undefined;
	if (!route?.executor) return;
	return `Re-routed: ${route.decider ?? "Clef"} picked ${route.executor}${route.model ? ` on ${route.model}` : ""}${route.reason ? `: ${route.reason}` : ""}`;
}

const LANE_RESULT_HOLD = "Runners do not start it again: ";

/**
 * Why the runner list (`dispatchReadyOnly`) leaves out lane Work that
 * admission alone would still admit: a landed result nothing has confirmed or
 * sent back, or a settled result on this Work version. Readiness reports the
 * same hold so it never says `ready` for Work no runner is offered.
 */
function laneResultHold(facts: ReadinessFacts): string | undefined {
	const { item } = facts;
	const listed =
		item.dispatchState !== null || (!item.executorType && !item.executorId);
	if (!listed || item.handedInAt) return;
	if (facts.unverifiedLandingAttemptId)
		return `${LANE_RESULT_HOLD}Attempt ${facts.unverifiedLandingAttemptId} landed its result on main, nothing has confirmed it, and no Check is open. Its owner decides: complete the Work if the landed result holds, revise or re-dispatch it (or grant an Attempt) to request another run, or cancel it.`;
	if (facts.settledResult)
		return `${LANE_RESULT_HOLD}this Work version already has a settled result. Close the Work or revise it to request another run.`;
}

/** Readiness that names a runner-list hold the admission preview cannot see. */
export function hasLaneResultHold(readiness: WorkItemReadinessResult) {
	return readiness.reasons.some(
		(reason) =>
			reason.code === "evaluation_required" &&
			reason.detail.startsWith(LANE_RESULT_HOLD),
	);
}

function evaluateWorkItemReadiness(
	facts: ReadinessFacts,
): WorkItemReadinessResult {
	const {
		item,
		derivedAt,
		activeAttemptId,
		blockingDependencyId,
		hasBudgetEnvelope,
		hasResourceRequirement,
	} = facts;
	const terminal =
			item.disposition === "completed" || item.disposition === "cancelled",
		accepted = item.disposition === "accepted";
	const notBefore = workNotBefore(item, derivedAt);
	const resultHold = accepted ? laneResultHold(facts) : undefined;
	const missingCapability =
		facts.availableCapabilities === undefined
			? undefined
			: findMissingCapability(
					item.requiredCapabilities,
					capabilityKeys(facts.availableCapabilities),
				);
	// Count approvals as the assigned runner's admission does.
	const approvalReceipts =
		facts.approvalReceipts &&
		independentWorkApprovals(
			item,
			facts.approvalReceipts,
			{
				type:
					item.executorType === "human" ? "user" : (item.executorType ?? ""),
				id: item.executorId ?? "",
				ownerUserIds: facts.runnerOwnerIds ?? [],
			},
			facts.ownerDelegated,
		);
	const approvalEvaluation =
		approvalReceipts === undefined &&
		!facts.inheritedAuthority &&
		!facts.ownerDelegated
			? undefined
			: evaluateWorkAdmissionApprovals(
					item,
					approvalReceipts ?? [],
					facts.inheritedAuthority || facts.ownerDelegated,
					facts.approvalPolicy,
				);
	const missingAuthority = approvalEvaluation?.missingAuthorities.find(
		(value) => !value.startsWith("risk:"),
	);
	const needsApproval =
			item.requiredAuthorities.length > 0 ||
			facts.approvalPolicy.rules.some((rule) => rule.subject !== "runtime"),
		elevatedRisk = item.riskLevel === "high" || item.riskLevel === "critical";
	const missingRiskApproval = elevatedRisk
		? approvalEvaluation?.missingAuthorities.includes(`risk:${item.riskLevel}`)
		: false;
	// The risk approval exists, but only from the person whose agents run it.
	const secondRiskApproval =
		missingRiskApproval &&
		approvalReceipts !== undefined &&
		!evaluateWorkAdmissionApprovals(
			item,
			facts.approvalReceipts ?? [],
			facts.inheritedAuthority || facts.ownerDelegated,
			facts.approvalPolicy,
		).missingAuthorities.includes(`risk:${item.riskLevel}`);
	const eligibility = evaluateWorkAdmissionEligibility(item, {
		purposeActive: hasActivePurposeContext(
			item,
			derivedAt,
			facts.ownerDelegated,
		),
		activeAttemptId: activeAttemptId ?? null,
		blockingDependencyId: blockingDependencyId ?? null,
		missingCapability:
			facts.availableCapabilities === undefined &&
			item.requiredCapabilities.length
				? undefined
				: (missingCapability ?? null),
		approval:
			needsApproval || elevatedRisk
				? approvalEvaluation
				: evaluateWorkAdmissionApprovals(item, [], false, facts.approvalPolicy),
		blockedResourceKey: !hasResourceRequirement
			? null
			: facts.resourcesAvailable === undefined
				? undefined
				: facts.resourcesAvailable
					? null
					: "required",
		budgetBlocked: facts.spentCreditBudget
			? true
			: !hasBudgetEnvelope
				? false
				: facts.budgetAdmissible === undefined
					? undefined
					: !facts.budgetAdmissible,
	});
	const gates: WorkItemReadinessGate[] = [
		{
			gate: "task_contract",
			evaluation: facts.contractRefusal ? "failed" : "passed",
			detail: facts.contractRefusal ?? "Task contract permits admission",
		},
		{
			gate: "disposition",
			evaluation: accepted ? "passed" : "failed",
			detail: accepted
				? "Work Item is accepted"
				: `Disposition is ${item.disposition}`,
		},
		{
			gate: "purpose",
			evaluation: hasActivePurposeContext(item, derivedAt, facts.ownerDelegated)
				? "passed"
				: "failed",
			detail: facts.ownerDelegated
				? "The owner delegated this Work specification"
				: hasActivePurposeContext(item, derivedAt)
					? "Work Item purpose context is active"
					: "Work Item purpose context is missing or expired",
		},
		{
			gate: "dependencies",
			evaluation:
				facts.waitsForChildren || blockingDependencyId || facts.humanWait
					? "failed"
					: "passed",
			detail: facts.waitsForChildren
				? WAITING_FOR_CHILDREN_DETAIL
				: facts.humanWait
					? HUMAN_WAIT_DETAIL
					: blockingDependencyId
						? `Blocked by ${blockingDependencyId}`
						: "No non-terminal blocking dependency",
		},
		{
			gate: "capabilities",
			evaluation:
				item.requiredCapabilities.length === 0
					? "passed"
					: facts.availableCapabilities === undefined
						? "unknown"
						: missingCapability
							? "failed"
							: "passed",
			detail:
				item.requiredCapabilities.length === 0
					? "No capabilities required"
					: facts.availableCapabilities === undefined
						? "Executor capabilities were not supplied"
						: missingCapability
							? `Missing capability ${missingCapability}`
							: "Required capabilities are available",
		},
		{
			gate: "approvals",
			evaluation: !needsApproval
				? "passed"
				: approvalEvaluation === undefined
					? "unknown"
					: missingAuthority
						? "failed"
						: "passed",
			detail: !needsApproval
				? "No explicit authorities required"
				: approvalEvaluation === undefined
					? "Approval receipts were not supplied"
					: missingAuthority
						? `Missing authority ${missingAuthority}`
						: "Required approvals are present",
		},
		{
			gate: "risk",
			evaluation: !elevatedRisk
				? "passed"
				: approvalEvaluation === undefined
					? "unknown"
					: missingRiskApproval
						? "failed"
						: "passed",
			detail: !elevatedRisk
				? `Risk level ${item.riskLevel} needs no elevated approval`
				: approvalEvaluation === undefined
					? `Risk approval for ${item.riskLevel} was not evaluated`
					: secondRiskApproval
						? secondRiskApprovalDetail(item.riskLevel)
						: missingRiskApproval
							? `Risk ${item.riskLevel} is unapproved`
							: `Risk ${item.riskLevel} was approved`,
		},
		{
			gate: "budget",
			evaluation: facts.spentCreditBudget
				? "failed"
				: !hasBudgetEnvelope
					? "passed"
					: facts.budgetAdmissible === undefined
						? "unknown"
						: facts.budgetAdmissible
							? "passed"
							: "failed",
			detail: facts.spentCreditBudget
				? `The ${facts.spentCreditBudget.scopeType.replace("_", " ")} credit budget is used up; raise its limit to continue`
				: !hasBudgetEnvelope
					? "No credit budget is used up and no per-Attempt budget applies"
					: facts.budgetAdmissible === undefined
						? "Applicable budget envelope was not evaluated"
						: facts.budgetAdmissible
							? "Budget is admissible"
							: "Budget is inadmissible",
		},
		{
			gate: "resources",
			evaluation: !hasResourceRequirement
				? "passed"
				: facts.resourcesAvailable === undefined
					? "unknown"
					: facts.resourcesAvailable
						? "passed"
						: "failed",
			detail: !hasResourceRequirement
				? "No resources required"
				: facts.resourcesAvailable === undefined
					? "Required resources were not evaluated"
					: facts.resourcesAvailable
						? "Resources are available"
						: "Resources are unavailable",
		},
		{
			gate: "attempt",
			evaluation:
				activeAttemptId || !facts.attemptLimitAvailable || resultHold
					? "failed"
					: "passed",
			detail: activeAttemptId
				? `Active attempt ${activeAttemptId}`
				: !facts.attemptLimitAvailable
					? workAttemptLimitReason(item, facts.latestTaskFailureId)
					: (resultHold ?? reroutedDetail(item) ?? "No active attempt"),
		},
		{
			gate: "not_before",
			evaluation: notBefore || facts.deferralWait ? "failed" : "passed",
			detail: notBefore
				? notBeforeDetail(notBefore)
				: (facts.deferralWait ??
					(item.startAt
						? `Start date ${item.startAt} has passed`
						: "No start date")),
		},
	];
	const reviewWait = workReviewWaitDetail(
		item,
		facts.reviewExecutorId,
		facts.openCheck?.wait,
	);
	let state: WorkItemReadiness = "ready",
		detail: string | undefined,
		listReason: string | undefined;
	if (terminal) {
		state = "terminal";
		detail = `Disposition is ${item.disposition}`;
	} else if (!accepted) {
		state = "not_accepted";
		detail = "WorkSpec has not been accepted";
	} else if (item.dispatchState === "held") {
		state = "evaluation_required";
		detail = workHeldDispatchDetail(item, reviewWait);
		listReason = reviewWait ? "waiting_for_review" : "held";
	} else if (reviewWait) {
		state = "evaluation_required";
		detail = reviewWait;
		listReason = "waiting_for_review";
	} else if (facts.waitsForChildren && !activeAttemptId) {
		state = "dependencies_blocked";
		detail = WAITING_FOR_CHILDREN_DETAIL;
	} else if (facts.contractRefusal) {
		state = "task_contract_blocked";
		detail = facts.contractRefusal;
	} else if (resultHold) {
		state = "evaluation_required";
		detail = resultHold;
	} else if (!facts.attemptLimitAvailable) {
		state = "evaluation_required";
		detail = workAttemptLimitReason(item, facts.latestTaskFailureId);
		listReason = "failure_limit";
	} else if (!eligibility.eligible) {
		state = eligibility.blocker!;
		detail =
			state === "approval_blocked" &&
			secondRiskApproval &&
			eligibility.detail === `Missing approval risk:${item.riskLevel}`
				? secondRiskApprovalDetail(item.riskLevel)
				: eligibility.detail!;
	} else if (facts.humanWait) {
		state = "evaluation_required";
		detail = HUMAN_WAIT_DETAIL;
		listReason = "waiting_for_person";
	} else if (notBefore || facts.deferralWait) {
		state = "not_before";
		detail = notBefore ? notBeforeDetail(notBefore) : facts.deferralWait;
		if (!notBefore) {
			const block = item.metadata?.runBlock;
			listReason = facts.runBlockWait
				? isRecord(block) && block.kind === "capability"
					? "waiting_for_executor"
					: "run_blocked"
				: "deferred";
		}
	}
	const reasons: WorkItemReadinessReason[] =
		state === "ready" ? [] : [{ code: state, detail: detail! }];
	// The open Check is the one source of truth for verifying: the Work itself
	// is never run again to verify it.
	const check = accepted && item.handedInAt ? facts.openCheck : undefined;
	if (check) {
		const holder = facts.reviewExecutorId;
		reasons.unshift({
			code: "landed_verifying",
			detail: holder
				? `Landed, verifying. Held by ${holder} on Check ${check.id}.`
				: check.wait
					? `Landed, verifying. Check ${check.id}: ${check.wait}.`
					: `Landed, verifying. Waiting for its independent Check ${check.id}.`,
		});
		return {
			workItemId: item.id,
			state: "landed_verifying",
			ready: false,
			listReason: "waiting_for_check",
			...(facts.reassignmentWait && {
				reassignmentWait: facts.reassignmentWait,
			}),
			reasons,
			derivedAt,
			gates,
		};
	}
	return {
		workItemId: item.id,
		state,
		ready: state === "ready",
		...(facts.reassignmentWait && { reassignmentWait: facts.reassignmentWait }),
		listReason,
		...(listReason === "failure_limit" ? { attemptLimitReached: true } : {}),
		reasons,
		derivedAt,
		gates,
	};
}

async function currentReviewExecutor(
	db: DbQueryClient,
	item: WorkItem,
	at: string,
) {
	if (!item.reviewWorkItemId || item.disposition !== "accepted") return;
	const attempts = coreTable(db, d1WorkAttempts);
	const [active] = await db
		.select({
			executorId: attempts.executorId,
			runtimeState: attempts.runtimeState,
		})
		.from(attempts)
		.where(
			and(
				eq(attempts.orgId, item.orgId),
				eq(attempts.workItemId, item.reviewWorkItemId),
				inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				sql`${attempts.expiresAt} > ${at}`,
			),
		)
		.limit(1);
	// An Attempt still queued after the Check's due time never started, so the
	// Check is open to any other eligible executor again.
	if (
		active?.runtimeState === "queued" &&
		item.reviewDueAt &&
		item.reviewDueAt < at
	)
		return;
	return active?.executorId;
}

async function openWorkCheck(
	db: DbQueryClient,
	item: WorkItem,
	at: string,
): Promise<ReadinessFacts["openCheck"]> {
	if (
		!item.reviewWorkItemId ||
		!item.handedInAt ||
		item.disposition !== "accepted"
	)
		return;
	const items = coreTable(db, d1WorkItems);
	const [check] = await db
		.select({
			id: items.id,
			wait: workRunBlockWait(db, at).as("run_block_wait"),
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, item.orgId),
				eq(items.id, item.reviewWorkItemId),
				eq(items.reviewOfWorkItemId, item.id),
				eq(items.disposition, "accepted"),
				sql`${jsonRead(db, items.metadata, ["reviewStep"])} = 'check'`,
			),
		)
		.limit(1);
	return check ? { id: check.id, wait: check.wait ?? undefined } : undefined;
}

async function readinessInheritedAuthority(
	db: DbQueryClient,
	item: WorkItem,
	now: string,
) {
	try {
		return await inheritedChildAuthority(db, item, undefined, now);
	} catch (error) {
		if (!(error instanceof WorkControlError)) throw error;
		return false;
	}
}

type ReadinessParams = Parameters<typeof deriveReadiness>[1];
interface ReadinessCapacity {
	reassignmentWait: string | null;
	approvalPolicy: OrganizationApprovalPolicy;
	runBlockWait: string | null;
	laneRetryWait: string | null;
	humanWait: boolean;
	item: WorkItem;
	ownerDelegated: boolean;
	attemptLimitAvailable: boolean;
	latestTaskFailureId: string | null;
	unverifiedLandingAttemptId: string | null;
	settledResultFree: boolean;
	blockingDependencyId: string | null;
	waitsForChildren: boolean;
	activeAttemptId: string | null;
	hasResourceRequirement: boolean;
	hasBudgetEnvelope: boolean;
	hasSpentCreditBudget: boolean;
	changedAt: string | null;
	approvalReceipts: WorkAdmissionApprovalDecision[];
	riskApprovals: Awaited<ReturnType<typeof buildWorkRiskApprovalsStatement>>;
	history: Awaited<ReturnType<typeof buildWorkDeferralHistoryStatement>>;
}

export async function deriveWorkItemReadiness(
	db: DbQueryClient,
	params: ReadinessParams,
): Promise<WorkItemReadinessResult> {
	return (
		await deriveWorkItemsReadiness(db, {
			...params,
			workItemIds: [params.workItemId],
		})
	)[0]!;
}

export async function deriveWorkItemsReadiness(
	db: DbQueryClient,
	params: Omit<ReadinessParams, "workItemId"> & { workItemIds: string[] },
): Promise<WorkItemReadinessResult[]> {
	const derivedAt = params.derivedAt ?? new Date().toISOString();
	const capacities = await loadReadinessCapacities(db, {
		...params,
		derivedAt,
	});
	return Promise.all(
		params.workItemIds.map((workItemId, index) =>
			deriveReadiness(
				db,
				{ ...params, workItemId, derivedAt },
				capacities[index],
			),
		),
	);
}

/** Reuse the scoped Work row for executor preview instead of reading it twice. */
export async function readWorkItemReadiness(
	db: DbQueryClient,
	params: ReadinessParams,
) {
	const derivedAt = params.derivedAt ?? new Date().toISOString();
	const [capacity] = await loadReadinessCapacities(db, {
		...params,
		derivedAt,
		workItemIds: [params.workItemId],
	});
	if (!capacity) return null;
	const readiness = await deriveReadiness(
		db,
		{ ...params, derivedAt },
		capacity,
	);
	const laneRetry =
		readiness.listReason === "failure_limit" && capacity.latestTaskFailureId
			? await readLaneFailureRetry(db, {
					orgId: params.orgId,
					workItemId: params.workItemId,
					workItemVersion: capacity.item.version,
					now: derivedAt,
				})
			: undefined;
	return {
		workItem: capacity.item,
		readiness: laneRetry ? { ...readiness, laneRetry } : readiness,
	};
}

/** Read each page's Work and capacity facts together; admission rechecks live facts. */
async function loadReadinessCapacities(
	db: DbQueryClient,
	params: Omit<ReadinessParams, "workItemId"> & { workItemIds: string[] },
): Promise<(ReadinessCapacity | undefined)[]> {
	const derivedAt = params.derivedAt ?? new Date().toISOString();
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItemRelations = coreTable(db, d1WorkItemRelations);
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	// Postgres `enabled` is a real boolean; D1 stores it as 1/0.
	const enabledPredicate =
		coreStore(db) === "postgres" ? sql`e.enabled` : sql`e.enabled=1`;
	const results: (ReadinessCapacity | undefined)[] = [];
	for (const ids of chunkForBoundParams(params.workItemIds, 40)) {
		const approvalRows = db.$with("readiness_approvals").as(
			db
				.select({
					workItemId: workApprovalProposals.workItemId,
					workItemVersion: workItems.version,
					authorityKey: workApprovalProposals.authorityKey,
					action: workApprovalProposals.action,
					deciderType: workApprovalDecisions.deciderType,
					deciderId: workApprovalDecisions.deciderId,
					rank: sql<number>`row_number() OVER (PARTITION BY ${workApprovalProposals.workItemId})`.as(
						"approval_rank",
					),
				})
				.from(workApprovalProposals)
				.innerJoin(
					workItems,
					and(
						eq(workItems.orgId, workApprovalProposals.orgId),
						eq(workItems.id, workApprovalProposals.workItemId),
						matchesWorkApprovalVersion(db, workItems),
						ownerWorkApprovalIsCurrent(db, workItems, derivedAt),
					),
				)
				.innerJoin(
					workApprovalDecisions,
					and(
						eq(workApprovalDecisions.proposalId, workApprovalProposals.id),
						eq(workApprovalDecisions.decision, "approved"),
						eq(
							workApprovalDecisions.resolvedProposalVersion,
							workApprovalProposals.version,
						),
					),
				)
				.where(
					and(
						eq(workApprovalProposals.orgId, params.orgId),
						anyIds(db, workApprovalProposals.workItemId, ids),
						eq(workApprovalProposals.action, WORK_ADMISSION_APPROVAL_ACTION),
						eq(workApprovalProposals.status, "approved"),
						sql`${workApprovalProposals.expiresAt}>${derivedAt}`,
					),
				),
		);
		const historyRows = db
			.$with("readiness_history")
			.as(buildWorkDeferralHistoryStatement(db, params.orgId, ids));
		const jsonObject =
			coreStore(db) === "postgres" ? sql`jsonb_build_object` : sql`json_object`;
		const jsonArray =
			coreStore(db) === "postgres" ? sql`jsonb_agg` : sql`json_group_array`;
		const riskApprovals = buildWorkRiskApprovalsStatement(
			db,
			workItems,
			derivedAt,
		).as("readiness_risk_approvals");
		// Postgres aggregates no rows to NULL, and Drizzle skips mapWith for NULL.
		const emptyArray =
			coreStore(db) === "postgres" ? sql`'[]'::jsonb` : sql`'[]'`;
		const rows = await db
			.with(approvalRows, historyRows)
			.select({
				...selectedStoredColumns(db, d1WorkItems, workItemStoredColumns),
				approvalPolicyRows: selectOrganizationApprovalPolicyRows(
					db,
					params.orgId,
				).as("readiness_policy_rows"),
				riskApprovals: sql<
					ReadinessCapacity["riskApprovals"]
				>`${sql`(SELECT coalesce(${jsonArray}(${jsonObject}('approverType', ${riskApprovals.approverType}, 'approverId', ${riskApprovals.approverId}, 'workItemVersion', ${riskApprovals.workItemVersion}, 'status', ${riskApprovals.status}, 'expiresAt', ${riskApprovals.expiresAt})), ${emptyArray}) FROM ${riskApprovals})`}`
					.mapWith(
						(value): ReadinessCapacity["riskApprovals"] =>
							(typeof value === "string" ? JSON.parse(value) : value) ?? [],
					)
					.as("risk_approval_rows"),
				approvalReceipts: sql<WorkAdmissionApprovalDecision[]>`${sql`(
						SELECT coalesce(${jsonArray}(${jsonObject}(
							'workItemId', ${approvalRows.workItemId},
							'workItemVersion', ${approvalRows.workItemVersion},
							'authorityKey', ${approvalRows.authorityKey},
							'action', ${approvalRows.action},
							'deciderType', ${approvalRows.deciderType},
							'deciderId', ${approvalRows.deciderId}
						)), ${emptyArray}) FROM ${approvalRows}
						WHERE ${approvalRows.workItemId}=${workItems.id} AND ${approvalRows.rank}<=1000
					)`}`
					.mapWith(
						(value) =>
							(typeof value === "string" ? JSON.parse(value) : value) ?? [],
					)
					.as("approval_receipts"),
				history: sql<ReadinessCapacity["history"]>`${sql`(
						SELECT coalesce(${jsonArray}(${jsonObject}(
							'id', h.id, 'workItemId', h.work_item_id, 'rank', h.attempt_history_rank,
							'outcome', h.outcome, 'metadata', h.metadata,
							'startedAt', h.started_at, 'finishedAt', h.finished_at,
							'workItemVersion', h.work_item_version
						)), ${emptyArray}) FROM (SELECT * FROM ${historyRows}
							WHERE ${historyRows.workItemId}=${workItems.id}
							ORDER BY ${historyRows.rank}) h
					)`}`
					.mapWith((value) => {
						const history: ReadinessCapacity["history"] =
							(typeof value === "string" ? JSON.parse(value) : value) ?? [];
						return history.map((attempt) => ({
							...attempt,
							metadata:
								typeof attempt.metadata === "string"
									? JSON.parse(attempt.metadata)
									: attempt.metadata,
						}));
					})
					.as("deferral_history"),
				runBlockWait: workRunBlockWait(db, derivedAt).as("run_block_wait"),
				reassignmentWait: reassignmentWait(db, derivedAt).as(
					"reassignment_wait",
				),
				laneRetryWait: laneRetryBackoff(db, derivedAt).as("lane_retry_wait"),
				latestTaskFailureId: laneLatestTaskFailure(db).as("lane_task_failure"),
				unverifiedLandingAttemptId: heldLandingAttemptId(
					db,
					workItems.orgId,
					workItems.id,
				).as("unverified_landing_attempt_id"),
				settledResultFree: laneDispatchHasNoSettledResult(db).as(
					"settled_result_free",
				),
				changedAt: workDeferralChangedAt(db, workItems).as(
					"deferral_change_at",
				),
				ownerDelegated: ownerWorkDelegation(db, workItems, derivedAt).as(
					"owner_delegated",
				),
				humanWait: workHasUnresolvedHumanInteraction(db, derivedAt).as(
					"human_wait",
				),
				attemptLimitAvailable: workAttemptLimitAvailable(db).as(
					"attempt_limit_available",
				),
				waitsForChildren: workWaitsForChildren(db, workItems).as(
					"waits_for_children",
				),
				blockingDependencyId: sql<string | null>`${sql`(
					SELECT blocker.id FROM ${workItemRelations} relation
					JOIN ${workItems} blocker ON blocker.org_id=${params.orgId} AND blocker.id=relation.from_work_item_id
					WHERE relation.org_id=${params.orgId} AND relation.to_work_item_id=${workItems.id}
						AND relation.relation_type='blocks' AND ${dependencyBlocks(
							db,
							{
								orgId: sql`relation.org_id`,
								fromId: sql`relation.from_work_item_id`,
								toId: sql`relation.to_work_item_id`,
								metadata: sql`relation.metadata`,
							},
							{
								disposition: sql`blocker.disposition`,
								handedInAt: sql`blocker.handed_in_at`,
								reviewPolicy: sql`blocker.review_policy`,
							},
						)}
					LIMIT 1
				)`}`.as("blocking_dependency_id"),
				// Nested SQL preserves outer-column qualification in SELECT projections.
				activeAttemptId: sql<string | null>`${sql`(
					SELECT a.id FROM ${workAttempts} a
					WHERE a.org_id=${params.orgId} AND a.work_item_id=${workItems.id}
						AND a.runtime_state IN ('queued','running','waiting','retrying')
						AND a.expires_at>${derivedAt}
						AND NOT ${unstartedOverdueCheckAttempt(db, { orgId: sql.raw("a.org_id"), workItemId: sql.raw("a.work_item_id"), runtimeState: sql.raw("a.runtime_state") }, derivedAt)}
					LIMIT 1
				)`}`.as("active_attempt_id"),
				hasResourceRequirement: sql<boolean>`${sql`EXISTS (
					SELECT 1 FROM ${workResourceRequirements} r
					WHERE r.org_id=${params.orgId} AND r.work_item_id=${workItems.id}
				)`}`.as("has_resource_requirement"),
				hasBudgetEnvelope: sql<boolean>`${sql`EXISTS (
					SELECT 1 FROM ${workBudgetEnvelopes} e
					WHERE e.org_id=${params.orgId} AND ${enabledPredicate} AND e.mode='stop' AND e.currency<>${CREDIT_BUDGET_CURRENCY}
						AND (
							(e.scope_type='organization' AND e.scope_id=${params.orgId})
							OR (e.scope_type='work_item' AND e.scope_id=${workItems.id})
							OR (e.scope_type='project' AND e.scope_id=${workItems.projectId})
							OR (e.scope_type='case' AND EXISTS (
								SELECT 1 FROM ${workCaseItems} ci
								WHERE ci.org_id=${params.orgId} AND ci.work_item_id=${workItems.id} AND ci.case_id=e.scope_id
							))
						)
				)`}`.as("has_budget_envelope"),
				hasSpentCreditBudget: sql<boolean>`${sql`EXISTS (
					SELECT 1 FROM ${workBudgetEnvelopes} e
					WHERE e.org_id=${params.orgId} AND ${enabledPredicate} AND e.currency=${CREDIT_BUDGET_CURRENCY}
						AND e.mode='stop' AND e.alerted_percent>=100
				)`}`.as("has_spent_credit_budget"),
			})
			.from(workItems)
			// bound-params: 40 Work IDs plus fixed org, currency and time predicates.
			.where(
				and(eq(workItems.orgId, params.orgId), anyIds(db, workItems.id, ids)),
			);
		const facts = new Map(
			rows.map(({ approvalPolicyRows, ...row }) => [
				row.id,
				{
					...row,
					approvalPolicy: decodeOrganizationApprovalPolicy(
						params.orgId,
						approvalPolicyRows,
					),
					item: normalizeWorkItemRow(row),
					ownerDelegated: Boolean(row.ownerDelegated),
					attemptLimitAvailable: Boolean(row.attemptLimitAvailable),
					latestTaskFailureId: row.latestTaskFailureId,
					unverifiedLandingAttemptId: row.unverifiedLandingAttemptId,
					settledResultFree: Boolean(row.settledResultFree),
				},
			]),
		);
		results.push(...ids.map((id) => facts.get(id)));
	}
	return results;
}

async function deriveReadiness(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		availableCapabilities?: string[];
		budgetAdmissible?: boolean;
		resourcesAvailable?: boolean;
		derivedAt?: string;
	},
	capacity?: ReadinessCapacity,
): Promise<WorkItemReadinessResult> {
	const derivedAt = params.derivedAt ?? new Date().toISOString();
	if (!capacity)
		throw new WorkFactoryError(
			"NOT_FOUND",
			`Work Item ${params.workItemId} was not found`,
		);
	const item = capacity.item;
	const runnerOwnerIds =
		capacity.approvalReceipts.some((row) => row.deciderType === "user") ||
		capacity.riskApprovals.some(
			(row) => row.approverType === "user" && row.status === "approved",
		)
			? await workRunnerOwnerIds(db, item, derivedAt)
			: [];
	const riskApprovalChanged = await ensureWorkRiskApproval(
		db,
		item,
		derivedAt,
		{
			...capacity,
			runnerOwnerIds,
		},
	);
	const spentCreditBudget = capacity.hasSpentCreditBudget
		? await findSpentCreditBudget(db, {
				orgId: params.orgId,
				workItemId: params.workItemId,
			})
		: null;
	return evaluateWorkItemReadiness({
		approvalPolicy: capacity.approvalPolicy,
		runBlockWait: capacity.runBlockWait,
		reassignmentWait: capacity.reassignmentWait,
		deferralWait:
			capacity.runBlockWait ??
			capacity.laneRetryWait ??
			(await evaluateWorkDeferralWait(
				item,
				derivedAt,
				capacity.history,
				async () => {
					// Risk approval creation can itself wake a deferred run after the batch.
					if (
						riskApprovalChanged &&
						item.disposition === "accepted" &&
						(item.riskLevel === "critical" ||
							(item.riskLevel === "high" && !capacity.ownerDelegated))
					) {
						const [change] = await db
							.select({
								at: workDeferralChangedAt(db, item).as("deferral_change_at"),
							})
							.from(sql`(SELECT 1) AS deferral_change`);
						return change?.at ?? "";
					}
					return capacity.changedAt ?? "";
				},
			)),
		item,
		humanWait: Boolean(capacity.humanWait),
		ownerDelegated: capacity.ownerDelegated,
		attemptLimitAvailable: capacity.attemptLimitAvailable,
		latestTaskFailureId: capacity.latestTaskFailureId,
		unverifiedLandingAttemptId: capacity.unverifiedLandingAttemptId,
		settledResult: !capacity.settledResultFree,
		inheritedAuthority: await readinessInheritedAuthority(db, item, derivedAt),
		contractRefusal: await taskContractRefusal(db, item, derivedAt),
		derivedAt,
		activeAttemptId: capacity.activeAttemptId ?? undefined,
		reviewExecutorId: await currentReviewExecutor(db, item, derivedAt),
		openCheck: await openWorkCheck(db, item, derivedAt),
		blockingDependencyId: capacity.blockingDependencyId ?? undefined,
		waitsForChildren: capacity.waitsForChildren,
		hasResourceRequirement: Boolean(capacity.hasResourceRequirement),
		hasBudgetEnvelope: Boolean(capacity.hasBudgetEnvelope),
		availableCapabilities: params.availableCapabilities,
		approvalReceipts: capacity.approvalReceipts,
		runnerOwnerIds,
		budgetAdmissible: params.budgetAdmissible,
		spentCreditBudget,
		resourcesAvailable: params.resourcesAvailable,
	});
}

export async function listWorkItemReadinessProjection(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectId?: string;
		workKind?: WorkItemKind;
		cursor?: WorkItemReadinessProjectionCursor;
		limit?: number;
		observedAt?: string;
		chronological?: boolean;
		/** Read exactly these accepted Work Items (at most 50); the cursor is ignored. */
		workItemIds?: readonly string[];
	},
): Promise<{
	data: WorkItemReadinessProjectionRow[];
	nextCursor: WorkItemReadinessProjectionCursor | null;
	hasMore: boolean;
	observedAt: string;
}> {
	const observedAt = params.observedAt ?? new Date().toISOString();
	const limit = Math.min(Math.max(1, Math.trunc(params.limit ?? 25)), 50);
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItemRelations = coreTable(db, d1WorkItemRelations);
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	// Postgres `enabled` is a real boolean; D1 stores it as 1/0.
	const enabledPredicate =
		coreStore(db) === "postgres"
			? sql`envelope.enabled`
			: sql`envelope.enabled=1`;
	const rows = await db
		.select({
			...selectedStoredColumns(db, d1WorkItems, workItemStoredColumns),
			waitsForChildren: workWaitsForChildren(db, workItems).as(
				"waits_for_children",
			),
			runBlockWait: workRunBlockWait(db, observedAt).as("run_block_wait"),
			reassignmentWait: reassignmentWait(db, observedAt).as(
				"reassignment_wait",
			),
			laneRetryWait: laneRetryBackoff(db, observedAt).as("lane_retry_wait"),
			latestTaskFailureId: laneLatestTaskFailure(db).as("lane_task_failure"),
			unverifiedLandingAttemptId: heldLandingAttemptId(
				db,
				workItems.orgId,
				workItems.id,
			).as("unverified_landing_attempt_id"),
			settledResultFree: laneDispatchHasNoSettledResult(db).as(
				"settled_result_free",
			),
			humanWait: workHasUnresolvedHumanInteraction(db, observedAt).as(
				"human_wait",
			),
			attemptLimitAvailable: workAttemptLimitAvailable(db).as(
				"attempt_limit_available",
			),
			ownerDelegated: ownerWorkDelegation(db, workItems, observedAt).as(
				"owner_delegated",
			),
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				eq(workItems.disposition, "accepted"),
				params.projectId
					? eq(workItems.projectId, params.projectId)
					: undefined,
				params.workKind ? eq(workItems.workKind, params.workKind) : undefined,
				params.workItemIds
					? // bound-params: callers pass at most 50 ids, the projection's page cap.
						anyIds(db, workItems.id, [...params.workItemIds])
					: undefined,
				params.cursor && !params.workItemIds
					? or(
							lt(workItems.createdAt, params.cursor.createdAt),
							and(
								eq(workItems.createdAt, params.cursor.createdAt),
								lt(workItems.id, params.cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(
			...(params.chronological
				? []
				: [
						sql`CASE ${workItems.priority} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`,
					]),
			desc(workItems.createdAt),
			desc(workItems.id),
		)
		.limit(limit + 1);
	const hasMore = rows.length > limit;
	const items = rows.slice(0, limit).map(normalizeWorkItemRow);
	if (items.length === 0)
		return { data: [], nextCursor: null, hasMore: false, observedAt };

	const itemIds = items.map((item) => item.id);
	const [attemptRows, blockerRows, requirementRows, budgetRows, approvalRows] =
		await Promise.all([
			db
				.select({
					workItemId: workAttempts.workItemId,
					id: workAttempts.id,
				})
				.from(workAttempts)
				.where(
					and(
						eq(workAttempts.orgId, params.orgId),
						// bound-params: itemIds is derived from this projection's max-50 page.
						anyIds(db, workAttempts.workItemId, itemIds),
						inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
						sql`${workAttempts.expiresAt}>${observedAt}`,
						sql`NOT ${unstartedOverdueCheckAttempt(db, { orgId: workAttempts.orgId, workItemId: workAttempts.workItemId, runtimeState: workAttempts.runtimeState }, observedAt)}`,
					),
				),
			db
				.select({
					workItemId: workItemRelations.toWorkItemId,
					blockingDependencyId: workItems.id,
				})
				.from(workItemRelations)
				.innerJoin(
					workItems,
					and(
						eq(workItems.orgId, workItemRelations.orgId),
						eq(workItems.id, workItemRelations.fromWorkItemId),
					),
				)
				.where(
					and(
						eq(workItemRelations.orgId, params.orgId),
						// bound-params: itemIds is derived from this projection's max-50 page.
						anyIds(db, workItemRelations.toWorkItemId, itemIds),
						eq(workItemRelations.relationType, "blocks"),
						dependencyBlocks(
							db,
							{
								orgId: workItemRelations.orgId,
								fromId: workItemRelations.fromWorkItemId,
								toId: workItemRelations.toWorkItemId,
								metadata: workItemRelations.metadata,
							},
							{
								disposition: workItems.disposition,
								handedInAt: workItems.handedInAt,
								reviewPolicy: workItems.reviewPolicy,
							},
						),
					),
				),
			db
				.select({ workItemId: workResourceRequirements.workItemId })
				.from(workResourceRequirements)
				.where(
					and(
						eq(workResourceRequirements.orgId, params.orgId),
						// bound-params: itemIds is derived from this projection's max-50 page.
						anyIds(db, workResourceRequirements.workItemId, itemIds),
					),
				),
			db
				.select({ workItemId: workItems.id })
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, params.orgId),
						// bound-params: itemIds is derived from this projection's max-50 page.
						anyIds(db, workItems.id, itemIds),
						sql`EXISTS (
							SELECT 1 FROM ${workBudgetEnvelopes} envelope
							WHERE envelope.org_id=${params.orgId}
								AND ${enabledPredicate}
								AND envelope.mode='stop'
								AND envelope.currency<>${CREDIT_BUDGET_CURRENCY}
								AND (
									(envelope.scope_type='organization' AND envelope.scope_id=${params.orgId})
									OR (envelope.scope_type='work_item' AND envelope.scope_id=${workItems.id})
									OR (envelope.scope_type='project' AND envelope.scope_id=${workItems.projectId})
									OR (envelope.scope_type='case' AND EXISTS (
										SELECT 1 FROM ${workCaseItems} case_item
										WHERE case_item.org_id=${params.orgId}
											AND case_item.work_item_id=${workItems.id}
											AND case_item.case_id=envelope.scope_id
									))
								)
						)`,
					),
				),
			db
				.select({
					workItemId: workApprovalProposals.workItemId,
					workItemVersion: workItems.version,
					authorityKey: workApprovalProposals.authorityKey,
					action: workApprovalProposals.action,
					deciderType: workApprovalDecisions.deciderType,
					deciderId: workApprovalDecisions.deciderId,
				})
				.from(workApprovalProposals)
				.innerJoin(
					workItems,
					and(
						eq(workItems.orgId, workApprovalProposals.orgId),
						eq(workItems.id, workApprovalProposals.workItemId),
						matchesWorkApprovalVersion(db, workItems),
						ownerWorkApprovalIsCurrent(db, workItems, observedAt),
					),
				)
				.innerJoin(
					workApprovalDecisions,
					and(
						eq(workApprovalDecisions.proposalId, workApprovalProposals.id),
						eq(workApprovalDecisions.decision, "approved"),
						eq(
							workApprovalDecisions.resolvedProposalVersion,
							workApprovalProposals.version,
						),
					),
				)
				.where(
					and(
						eq(workApprovalProposals.orgId, params.orgId),
						// bound-params: readiness pages cap itemIds at 50
						anyIds(db, workApprovalProposals.workItemId, itemIds),
						eq(workApprovalProposals.action, WORK_ADMISSION_APPROVAL_ACTION),
						eq(workApprovalProposals.status, "approved"),
						sql`${workApprovalProposals.expiresAt}>${observedAt}`,
					),
				)
				.limit(5001),
		]);
	const activeAttempts = new Map(
		attemptRows.map((row) => [row.workItemId, row]),
	);
	const blockers = new Map(
		blockerRows.map((row) => [row.workItemId, row.blockingDependencyId]),
	);
	const requirements = new Set(requirementRows.map((row) => row.workItemId));
	const budgets = new Set(budgetRows.map((row) => row.workItemId));
	const boundedApprovalRows = approvalRows.length > 5000 ? [] : approvalRows;
	const [approvalPolicy, spentCreditEnvelope] = await Promise.all([
		getOrganizationApprovalPolicy(db, params.orgId),
		db
			.select({ one: sql`1` })
			.from(workBudgetEnvelopes)
			.where(
				and(
					eq(workBudgetEnvelopes.orgId, params.orgId),
					coreStore(db) === "postgres"
						? sql`${workBudgetEnvelopes.enabled}`
						: sql`${workBudgetEnvelopes.enabled}=1`,
					eq(workBudgetEnvelopes.currency, CREDIT_BUDGET_CURRENCY),
					eq(workBudgetEnvelopes.mode, "stop"),
					sql`${workBudgetEnvelopes.alertedPercent}>=100`,
				),
			)
			.limit(1),
	]);
	const data = await Promise.all(
		items.map(async (item, index): Promise<WorkItemReadinessProjectionRow> => ({
			workItem: {
				id: item.id,
				title: item.title,
				disposition: item.disposition,
				workKind: item.workKind,
				riskLevel: item.riskLevel,
				priority: item.priority,
				projectId: item.projectId,
				accountableOwnerType: item.accountableOwnerType,
				accountableOwnerId: item.accountableOwnerId,
				createdAt: item.createdAt,
				updatedAt: item.updatedAt,
				version: item.version,
			},
			hasLiveAttempt: activeAttempts.has(item.id),
			readiness: evaluateWorkItemReadiness({
				approvalPolicy,
				humanWait: Boolean(rows[index]?.humanWait),
				runBlockWait: rows[index]?.runBlockWait,
				reassignmentWait: rows[index]?.reassignmentWait,
				deferralWait:
					rows[index]?.runBlockWait ??
					rows[index]?.laneRetryWait ??
					(await workDeferralWait(db, item, observedAt)),
				item,
				ownerDelegated: Boolean(rows[index]?.ownerDelegated),
				attemptLimitAvailable: Boolean(rows[index]?.attemptLimitAvailable),
				latestTaskFailureId: rows[index]?.latestTaskFailureId,
				unverifiedLandingAttemptId: rows[index]?.unverifiedLandingAttemptId,
				settledResult: rows[index] ? !rows[index].settledResultFree : false,
				inheritedAuthority: await readinessInheritedAuthority(
					db,
					item,
					observedAt,
				),
				contractRefusal: await taskContractRefusal(db, item, observedAt),
				derivedAt: observedAt,
				activeAttemptId: activeAttempts.get(item.id)?.id,
				reviewExecutorId: await currentReviewExecutor(db, item, observedAt),
				openCheck: await openWorkCheck(db, item, observedAt),
				blockingDependencyId: blockers.get(item.id),
				waitsForChildren: Boolean(rows[index]?.waitsForChildren),
				hasResourceRequirement: requirements.has(item.id),
				hasBudgetEnvelope: budgets.has(item.id),
				approvalReceipts: boundedApprovalRows,
				// The same used-up credit budget check readiness makes for one item.
				spentCreditBudget: spentCreditEnvelope.length
					? await findSpentCreditBudget(db, {
							orgId: params.orgId,
							workItemId: item.id,
						})
					: null,
				runnerOwnerIds: boundedApprovalRows.some(
					(row) => row.workItemId === item.id && row.deciderType === "user",
				)
					? await workRunnerOwnerIds(db, item, observedAt)
					: [],
			}),
		})),
	);
	const last = data.at(-1)?.workItem;
	return {
		data,
		hasMore,
		nextCursor:
			hasMore && last ? { createdAt: last.createdAt, id: last.id } : null,
		observedAt,
	};
}

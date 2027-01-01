import { workItems } from "../../schema-pg/tables/work";
import { hasRunnerPlacement } from "./idle-reassignment";
import {
	cloudCheckProblem,
	isReviewExcludedSession,
	workReviewWaitDetail,
} from "./hand-in";
import { tediReviewProblem } from "./publish-review";
import { HUMAN_WAIT_DETAIL } from "./human-wait";
import { workAttemptLimitReason } from "./attempt-limit";
import { readSharedRunLimit } from "./shared-run-limit";
import { WAITING_FOR_CHILDREN_DETAIL } from "./dependency-readiness";
import { taskContractRefusal } from "./task-contract";
import { inheritedChildAuthority } from "./child-delegation-authority";
import { workDelegationAncestors } from "./child-delegation-tree";
import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { type LaneExecutionPolicy } from "@tedix/api-contract/schemas/lane-execution";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { WorkControlError } from "./factory-validation";
import { personStartHold } from "./factory-state";
import {
	type Eligibility,
	type PreviewWorkAdmissionParams,
	type Checked,
} from "./admissions";
import { loadLanePolicy } from "./admission-statements";
import {
	isDispatchedLane,
	type AdmissionSubject,
	type Subject,
} from "./admission-subject";

/** Task contract, version fence, acceptance, review and executor harness checks. */
export async function checkSpecification(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
	item: Subject,
	session: AdmissionSubject["session"],
): Promise<Eligibility | undefined> {
	const empty = { item, requirements: [], envelopes: [] };
	const contractRefusal = await taskContractRefusal(db, item, p.now);
	if (contractRefusal)
		return {
			...empty,
			rejection: { code: "task_contract_blocked", reason: contractRefusal },
		};

	if (
		item.version !== p.expectedWorkItemVersion ||
		item.admissionSpecRevision !== p.expectedAdmissionSpecRevision
	)
		return {
			...empty,
			rejection: {
				code: "stale_specification",
				reason: "Work Item specification changed",
			},
		};
	if (item.disposition !== "accepted")
		return {
			...empty,
			rejection: { code: "not_accepted", reason: "Work Item is not accepted" },
		};
	if (item.waitsForChildren && !item.runningAttemptId)
		return {
			...empty,
			rejection: {
				code: "dependencies_blocked",
				reason: WAITING_FOR_CHILDREN_DETAIL,
			},
		};
	const personHold = personStartHold(item);
	if (personHold && !item.runningAttemptId)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: personHold,
			},
		};
	const reviewWait = workReviewWaitDetail(item);
	const excludedSession = isReviewExcludedSession(item, {
		sessionId: p.executorSessionId,
		sessionKey: p.externalSessionKey,
	});
	const wrongTedi =
		(await cloudCheckProblem(db, item, {
			type: p.executorType,
			id: p.executorId,
		})) ?? tediReviewProblem(item, session);
	if (reviewWait || excludedSession || wrongTedi)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason:
					reviewWait ??
					wrongTedi ??
					"The session that handed in the result cannot check it; start a fresh session",
			},
		};
	// Reassignment changes the admission spec revision even when the Work
	// version stays the same. The Attempt insert fences that revision.
	const assignedHarness =
		item.executorType == null || item.executorType === "external_agent"
			? LocalExecutorSchema.safeParse(
					item.executorId ?? item.metadata?.executor,
				).data
			: undefined;
	const modelRequirement = laneDispatchModelRequirement(
		item.metadata?.laneDispatch,
	);
	if (assignedHarness || modelRequirement) {
		const harness = session?.harness;
		if (
			assignedHarness &&
			harness !== assignedHarness &&
			(!LocalExecutorSchema.safeParse(harness).success ||
				!(await hasRunnerPlacement(db, item)))
		)
			return {
				...empty,
				rejection: {
					code: "capability_blocked",
					reason: `Work is assigned to ${assignedHarness}; ${session ? `the verified session reports ${session.harness}` : `the ${p.executorType} executor has no matching external Agent-Session`}`,
				},
			};
		const reported = session
			? `${session.modelProvider}/${session.modelId}`
			: undefined;
		if (
			modelRequirement &&
			(!session ||
				harness !== (modelRequirement.executor ?? "") ||
				!modelRequirement.model ||
				(session.modelId !== modelRequirement.model &&
					reported !== modelRequirement.model))
		)
			return {
				...empty,
				rejection: {
					code: "capability_blocked",
					reason:
						modelRequirement.executor && modelRequirement.model
							? `Work requires a ${modelRequirement.executor} session on model ${modelRequirement.model}` +
								(session
									? `; the session reports ${session.harness} on ${reported}`
									: `; the ${p.executorType} executor has no matching external Agent-Session`)
							: "The Work's model requirement is incomplete",
				},
			};
	}
	return undefined;
}

/** Waits and retry limits that hold the Work before any authority is checked. */
export function checkWaits(
	item: Subject,
	retry: AdmissionSubject["retry"],
): Eligibility | undefined {
	const empty = { item, requirements: [], envelopes: [] };
	if (item.runBlockWait)
		return {
			...empty,
			rejection: { code: "evaluation_required", reason: item.runBlockWait },
		};
	if (item.undatedDeferralWait)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: `Waiting. ${item.undatedDeferralWait.trim().replace(/\s+/g, " ").slice(0, 1700)}. Update the Work when the blocker clears.`,
			},
		};
	if (item.humanWait)
		return {
			...empty,
			rejection: { code: "evaluation_required", reason: HUMAN_WAIT_DETAIL },
		};
	const dispatchedLane = isDispatchedLane(item);
	if (!dispatchedLane && !item.attemptLimitAvailable)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: workAttemptLimitReason(item),
			},
		};
	if (dispatchedLane) {
		if (!retry?.available || retry.wait)
			return {
				...empty,
				rejection: {
					code: "evaluation_required",
					reason: retry?.available
						? retry.wait!
						: workAttemptLimitReason(item, retry?.latestTaskFailureId),
				},
			};
	}
	return undefined;
}

export async function resolveDelegation(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
	item: Subject,
): Promise<
	Checked<{
		policy?: LaneExecutionPolicy;
		ancestors: Awaited<ReturnType<typeof workDelegationAncestors>>;
		inheritedAuthority: boolean;
	}>
> {
	const empty = { item, requirements: [], envelopes: [] };
	const lane = await loadLanePolicy(db, item);
	if (lane.rejection)
		return {
			refusal: {
				...empty,
				rejection: { code: "evaluation_required", reason: lane.rejection },
			},
		};
	const ancestors = await workDelegationAncestors(db, item);
	let inheritedAuthority = false;
	try {
		inheritedAuthority = await inheritedChildAuthority(
			db,
			item,
			{
				type: p.executorType,
				id: p.executorId,
			},
			p.now,
		);
	} catch (error) {
		if (!(error instanceof WorkControlError)) throw error;
		return {
			refusal: {
				...empty,
				rejection: { code: "evaluation_required", reason: error.message },
			},
		};
	}
	const runLimit = await readSharedRunLimit(
		db,
		ancestors,
		item.rootBudgetAvailable,
		p.now,
	);
	if (runLimit)
		return {
			refusal: {
				...empty,
				rejection: { code: "budget_blocked", reason: runLimit.detail },
			},
		};
	return { policy: lane.policy, ancestors, inheritedAuthority };
}

import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";
import type {
	HomePlan,
	HomePlanAssignmentApprovalResult,
} from "@tedix/api-contract/schemas/kernel-runtime";
import {
	homeRequestProjectId,
	NEEDS_PROJECT_METADATA,
	NEEDS_PROJECT_NOTE,
} from "../kernel/delegation-request-context";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { addWorkItemComment } from "@tedix/db/queries/work-items/comments";
import {
	addWorkItemRelation,
	queryWorkItemBlockers,
} from "@tedix/db/queries/work-items/relations";
import { approvedHomePlanStatus } from "../kernel/home-plan";
import {
	assignmentIsWriteBearing,
	serializedFanOutChainEdges,
	shouldSerializeFanOut,
} from "../kernel/delegation-fan-out";
import {
	errorMessage,
	homeRunProgress,
	isTerminalBlockerStatus,
	nonNullRecord,
	nowIso,
	predictAgentRunId,
} from "../kernel/runtime-shared";
import { homePlanAssignmentDispatchContent } from "../kernel/plan-dispatch";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { resolveKernelFanOutCap } from "@tedix/api-contract/utils/kernel-write-approval";
import { workItemPurposeFor } from "@tedix/db/queries/work-items/purpose";
import { kernelDelegateRunner } from "./delegation-runners";
import {
	kernelPlanWorkItemDescription,
	kernelPlanWorkItemTitle,
	readKernelPlanFromRun,
} from "./policy-normalization";
import { readOrgGovernancePolicy } from "./governance-policy";
import { createHomePlanDependencyRelations } from "./home-plan-relations";
import type { HomePlanAssignmentsCoreResult } from "./home-plan-reject";
import {
	admitWorkAttempt,
	startWorkItemAttempt,
	WORK_ATTEMPT_LEASE_TTL_MS,
} from "../work-items/attempt-admission";

// Approve proposed Home plan assignments: promote them into Work Items and
// optionally dispatch isolate child runs. Shared by approvePlanAssignments
// (approve_home_plan) and respondApproval (decision: "approve" on a plan
// target).

export // Approve proposed Home plan assignments: promote them into Work Items and
// optionally dispatch isolate child runs. Shared by approvePlanAssignments
// (approve_home_plan) and respondApproval (decision: "approve" on a plan
// target).
async function approveHomePlanAssignmentsCore(
	context: BaseContext,
	input: {
		organizationId: string;
		homeRunId: string;
		assignmentIds?: string[];
		dispatch: boolean;
		approvalNote?: string;
	},
): Promise<HomePlanAssignmentsCoreResult> {
	const { organizationId } = input;
	const existingRun = await getKernelRuntimeRun(context.db, {
		id: input.homeRunId,
		organizationId,
	});
	if (!existingRun) {
		throw createError(ErrorCodes.NOT_FOUND, "Home run not found");
	}
	const existingPlan = readKernelPlanFromRun(existingRun);
	// Named ids may also pick an assignment left "approved" without a child run
	// (deferred by a blocker, or approved with dispatch off) so the operator can
	// re-approve it. Queued, failed, done and rejected assignments never re-run.
	const requestedIds = input.assignmentIds?.length
		? new Set(input.assignmentIds)
		: null;
	const selectedAssignments = existingPlan.assignments.filter((assignment) =>
		requestedIds
			? requestedIds.has(assignment.id) &&
				(assignment.status === "proposed" || assignment.status === "approved")
			: assignment.status === "proposed",
	);
	if (selectedAssignments.length === 0) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"No proposed Home plan assignments matched the approval request",
		);
	}

	// Fan-out cap (a spawn_bounds-style pattern): the approval-dispatch action
	// itself counts as 1 toward the cap, matching the "dispatch tool counts"
	// rule. The cap limits child tedi spawns per approval turn. Fail-CLOSED:
	// if the plan would exceed the cap, reject before any dispatch occurs so
	// the operator sees a clear error rather than a partial/silent truncation.
	if (input.dispatch) {
		const governancePolicy = await readOrgGovernancePolicy(
			context,
			organizationId,
		);
		const fanOutCap = resolveKernelFanOutCap(governancePolicy);
		// Count the approval action itself as 1 dispatch (the "spawn tool").
		// Remaining budget is fanOutCap - 1 child dispatches.
		const allowedChildDispatches = Math.max(0, fanOutCap - 1);
		if (selectedAssignments.length > allowedChildDispatches) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`fan-out cap reached: this approval would dispatch ${selectedAssignments.length} child tedi(s) but maxDelegationsPerTurn=${fanOutCap} (counting the approval action itself) allows at most ${allowedChildDispatches}. Reduce the number of selected assignments or raise the cap in your governance policy.`,
			);
		}
	}
	const approvedAt = nowIso();
	const existingRunMetadata = nonNullRecord(existingRun.metadata);
	const redriveInput = nonNullRecord(existingRunMetadata?.redriveInput);
	const sourceRequest =
		typeof redriveInput?.content === "string" ? redriveInput.content : null;
	const approvalResults: HomePlanAssignmentApprovalResult[] = [];
	const dispatches: Promise<unknown>[] = [];
	const assignmentResults = new Map<
		string,
		{
			childConversationId?: string | null;
			childRunId?: string | null;
			error?: string | null;
			status: HomePlan["assignments"][number]["status"];
			workItemId: string;
		}
	>();

	// PRE-PASS — materialize the whole approved set BEFORE any blocker gate runs.
	// Create every selected assignment's Work Item (+ its home_plan_approved audit
	// comment) and record owner→workItemId, THEN write the inferred cross-owner
	// dependency relations, and ONLY THEN run the dispatch/gate loop below. This
	// ordering is REQUIRED: the gate (queryWorkItemBlockers) must observe the
	// just-written relations, so a blocker that appears later in the plan still
	// defers its earlier dependent (interleaving creation with the gate would miss
	// a blocker created after its dependent). Order is preserved from
	// selectedAssignments so the `:plan:<index>` childClientRequestId ids stay stable.
	const created: Array<{
		assignment: (typeof selectedAssignments)[number];
		workItem: Awaited<ReturnType<typeof createWorkItem>>;
	}> = [];
	const ownerToWorkItemId = new Map<string, string>();
	for (const assignment of selectedAssignments) {
		const existingWorkItem = await getWorkItemBySourceIntentId(context.db, {
			orgId: organizationId,
			sourceIntentId: assignment.id,
		});
		const projectId = existingWorkItem
			? existingWorkItem.projectId
			: await homeRequestProjectId(context, {
					organizationId,
					objectiveId: existingPlan.objectiveId,
					tediId: assignment.ownerTediId,
				});
		let workItem =
			existingWorkItem ??
			(await createWorkItem(context.db, {
				id: crypto.randomUUID(),
				orgId: organizationId,
				title: kernelPlanWorkItemTitle(assignment),
				description: kernelPlanWorkItemDescription({
					assignment,
					homeRunId: input.homeRunId,
					plan: existingPlan,
					sourceRequest,
				}),
				workKind: "operations",
				priority: assignment.risk === "high" ? "high" : "normal",
				projectId: projectId ?? undefined,
				accountableOwnerType: "tedi",
				accountableOwnerId: assignment.ownerTediId,
				executorType: "tedi",
				executorId: assignment.ownerTediId,
				...workItemPurposeFor({
					objectiveId: existingPlan.objectiveId,
					workClass: "maintenance",
					now: new Date(approvedAt),
				}),
				sourceSessionKey: existingRun.conversationId,
				sourceIntentId: assignment.id,
				provenance: {
					source: "kernelRuntime.approvePlanAssignments",
					homePlanId: existingPlan.id,
					homeRunId: input.homeRunId,
					assignmentId: assignment.id,
				},
				metadata: {
					approvalNote: input.approvalNote ?? null,
					expectedEvidence: assignment.expectedEvidence,
					homePlanAssignment: assignment,
					...(projectId ? {} : NEEDS_PROJECT_METADATA),
				},
				createdAt: approvedAt,
			}));
		if (workItem.disposition === "proposed")
			workItem = await acceptWorkItem(context.db, {
				orgId: organizationId,
				workItemId: workItem.id,
				acceptanceContract: {
					version: 1,
					doneLooksLike:
						"The assigned owner settled its Attempt with a durable result reference (artifact, receipt, or commit).",
				},
				actor: { type: "system", id: "home" },
				acceptedAt: approvedAt,
				allowMissingProject: !projectId,
			});
		await addWorkItemComment(context.db, {
			id: crypto.randomUUID(),
			workItemId: workItem.id,
			orgId: organizationId,
			authorType: "system",
			authorId: "home",
			body: `Home approved ${assignment.ownerLabel} for this assignment and linked it to plan ${existingPlan.id}.${projectId ? "" : ` ${NEEDS_PROJECT_NOTE}`}`,
			metadata: {
				approvalNote: input.approvalNote ?? null,
				assignmentId: assignment.id,
				homePlanId: existingPlan.id,
				homeRunId: input.homeRunId,
			},
			createdAt: approvedAt,
		});
		created.push({
			assignment,
			workItem,
		});
		ownerToWorkItemId.set(assignment.ownerTediId, workItem.id);
	}

	// Materialize the plan's inferred blocker→dependent edges into work_item_relations
	// now that every approved owner has a Work Item — so the dispatch gate below sees
	// them. Fail-soft; never throws.
	await createHomePlanDependencyRelations(context, {
		plan: existingPlan,
		ownerToWorkItemId,
		organizationId,
		homePlanId: existingPlan.id,
		createdAt: approvedAt,
	});

	// Fleet fan-out = independent-reads-only (Anthropic's orchestrator-worker
	// envelope; decisions/agentic-kernel-architecture.md). Parallel fan-out is
	// proven for breadth-first INDEPENDENT work; a WRITE-BEARING fan-out (2+ members
	// MUTATE shared work-item/ledger/facet state) is a cross-facet write race, so it
	// serializes its dispatch (await each child before the next) instead of firing
	// in parallel. A read-only independent fan-out keeps the parallel path.
	// Cross-tedi DEPENDENCY ordering is NOT decided here — the cross-tedi blocker
	// gate below already DEFERS any dependent whose blocker is non-terminal
	// (completion-gated, strictly stronger than enqueue serialization), so a
	// deferred dependent never dispatches this turn and dependency edges add no
	// serialization the gate did not already enforce. Mechanical/policy only — no
	// LLM verdict (assignmentIsWriteBearing keys off routeKind + a mutation-verb
	// signal on the objective).
	const writeBearingCount = created.reduce(
		(count, { assignment }) =>
			assignmentIsWriteBearing({
				routeKind: assignment.routeKind,
				objective: assignment.objective,
			})
				? count + 1
				: count,
		0,
	);
	const serializeFanOut = shouldSerializeFanOut({
		dispatch: input.dispatch,
		assignmentCount: created.length,
		writeBearingCount,
	});
	if (serializeFanOut) {
		console.warn(
			"[kernelRuntime.approvePlanAssignments] serializing write-bearing multi-tedi fan-out",
			{
				homePlanId: existingPlan.id,
				assignments: created.length,
				writeBearingCount,
			},
		);
		// Real serialization: awaiting the async delegate enqueue below single-threads
		// NOTHING (the await resolves once the child turn is merely queued in its DO,
		// not when its work runs — the children still execute concurrently in their
		// own runtimes and their writes still race). Instead, CHAIN the fan-out into
		// one line of blocker edges so the cross-tedi blocker gate defers every member
		// but the chain head and the unblock watcher advances the rest one at a time —
		// the completion-gated supervision the plan's explicit edges already ride, and
		// the exact mechanism that retired the redundant dependency-edge branch. The
		// chain is a linear extension of the plan's dependency DAG, so no synthetic
		// edge can introduce a cycle (which would deadlock the plan).
		const chainEdges = serializedFanOutChainEdges({
			orderedWorkItemIds: created.map(({ workItem }) => workItem.id),
			existingEdges: existingPlan.dependencies.flatMap((edge) => {
				const fromWorkItemId = ownerToWorkItemId.get(edge.fromOwnerTediId);
				const toWorkItemId = ownerToWorkItemId.get(edge.toOwnerTediId);
				return fromWorkItemId && toWorkItemId
					? [
							{
								fromWorkItemId,
								toWorkItemId,
							},
						]
					: [];
			}),
		});
		for (const edge of chainEdges) {
			try {
				await addWorkItemRelation(context.db, {
					id: crypto.randomUUID(),
					orgId: organizationId,
					fromWorkItemId: edge.fromWorkItemId,
					toWorkItemId: edge.toWorkItemId,
					relationType: "blocks",
					metadata: {
						source: "kernelRuntime.plan.serializedFanOut",
						homePlanId: existingPlan.id,
					},
					createdAt: approvedAt,
				});
			} catch (error) {
				console.warn(
					"[kernelRuntime.approvePlanAssignments] serialized fan-out chain edge insert failed (fail-soft)",
					{
						...edge,
						error: errorMessage(error),
					},
				);
			}
		}
	}
	for (const [index, { assignment, workItem }] of created.entries()) {
		// CROSS-TEDI BLOCKER GATE: before dispatching this assignment, check whether
		// its Work Item is blocked_by any other Work Item that is not yet terminal.
		// A non-terminal blocker DEFERS the dispatch — the Work Item is created and
		// approved, but no child run is minted. The operator must re-approve (or the
		// unblock watcher will surface it) once the blocker reaches a terminal state.
		// Fail-soft: a blocker-check error must NEVER break the dispatch loop; on
		// error we warn and fall through to normal dispatch.
		if (input.dispatch) {
			let pendingBlocker: {
				id: string;
				title: string;
				disposition: string;
			} | null = null;
			try {
				const blockers = await queryWorkItemBlockers(
					context.db,
					workItem.id,
					organizationId,
				);
				pendingBlocker =
					blockers.find((b) => !isTerminalBlockerStatus(b.disposition)) ?? null;
			} catch (error) {
				console.warn(
					"[kernelRuntime.approvePlanAssignments] blocker check failed (fail-soft, dispatching)",
					{
						workItemId: workItem.id,
						error: errorMessage(error),
					},
				);
				pendingBlocker = null;
			}
			if (pendingBlocker) {
				const reason = `waiting for ${pendingBlocker.title}`;
				await addWorkItemComment(context.db, {
					id: crypto.randomUUID(),
					workItemId: workItem.id,
					orgId: organizationId,
					authorType: "system",
					authorId: "home",
					body: `Dispatch deferred: ${reason} (blocker ${pendingBlocker.id} is ${pendingBlocker.disposition}). This assignment will not start until its blocker is completed or cancelled.`,
					metadata: {
						source: "kernelRuntime.approvePlanAssignments",
						assignmentId: assignment.id,
						blockerWorkItemId: pendingBlocker.id,
						blockerTitle: pendingBlocker.title,
						blockerDisposition: pendingBlocker.disposition,
						homePlanId: existingPlan.id,
						homeRunId: input.homeRunId,
					},
					createdAt: approvedAt,
				});
				// Keep the assignment status "approved" (operator-gated, not dispatched)
				// and surface the human-visible reason via `error`. No child run minted.
				assignmentResults.set(assignment.id, {
					childConversationId: null,
					childRunId: null,
					error: reason,
					status: "approved",
					workItemId: workItem.id,
				});
				approvalResults.push({
					assignmentId: assignment.id,
					ownerTediId: assignment.ownerTediId,
					status: "approved",
					workItemId: workItem.id,
					childRunId: null,
					childConversationId: null,
				});
				continue;
			}
		}
		const childClientRequestId = `${input.homeRunId}:plan:${index + 1}:delegate:${assignment.ownerTediId}`;
		const predictedChildRunId = input.dispatch
			? predictAgentRunId({
					clientRequestId: childClientRequestId,
					tediId: assignment.ownerTediId,
				})
			: null;
		assignmentResults.set(assignment.id, {
			childConversationId: input.dispatch ? "agent:main:main" : null,
			childRunId: predictedChildRunId,
			status: input.dispatch ? "queued" : "approved",
			workItemId: workItem.id,
		});
		approvalResults.push({
			assignmentId: assignment.id,
			ownerTediId: assignment.ownerTediId,
			status: input.dispatch ? "queued" : "approved",
			workItemId: workItem.id,
			childRunId: predictedChildRunId,
			childConversationId: input.dispatch ? "agent:main:main" : null,
		});
		if (input.dispatch) {
			// A failed admission marks only this assignment failed. Throwing here
			// would leave earlier children dispatched while the run row below is
			// never written, so a retry would dispatch them again.
			try {
				const admission = await admitWorkAttempt(context.db, {
					workItem,
					executor: { type: "tedi", id: assignment.ownerTediId },
					leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
					now: approvedAt,
				});
				await startWorkItemAttempt(context, {
					orgId: organizationId,
					workItemId: workItem.id,
					admissionId: admission.id,
					admission,
					executor: { type: "tedi", id: assignment.ownerTediId },
					runId: predictedChildRunId ?? childClientRequestId,
					startedAt: approvedAt,
					expiresAt: admission.expiresAt,
				});
			} catch (error) {
				const message = errorMessage(error);
				console.warn(
					"[kernelRuntime.approvePlanAssignments] attempt admission failed",
					message,
				);
				assignmentResults.set(assignment.id, {
					childConversationId: null,
					childRunId: null,
					error: message,
					status: "failed",
					workItemId: workItem.id,
				});
				continue;
			}
			const delegateWork = kernelDelegateRunner({
				context,
				childRunId: childClientRequestId,
				content: homePlanAssignmentDispatchContent({
					assignment,
					homeRunId: input.homeRunId,
					plan: existingPlan,
					sourceRequest,
					workItemId: workItem.id,
				}),
				delegateToTediId: assignment.ownerTediId,
				metadata: {
					source: "kernelRuntime.plan.approve",
					homeConversationId: existingRun.conversationId,
					homePlanId: existingPlan.id,
					homeRunId: input.homeRunId,
					homePlanAssignmentId: assignment.id,
					workItemId: workItem.id,
				},
			}).catch((error) => {
				const message = errorMessage(error);
				console.warn(
					"[kernelRuntime.approvePlanAssignments] child dispatch failed",
					message,
				);
				assignmentResults.set(assignment.id, {
					childConversationId: "agent:main:main",
					childRunId: predictedChildRunId,
					error: message,
					status: "failed",
					workItemId: workItem.id,
				});
			});
			// A serialized (write-bearing) fan-out is single-threaded by the synthetic
			// blocker chain written above, NOT by awaiting here: the blocker gate has
			// already deferred every member but the chain head, so at most one child
			// dispatches this turn and the unblock watcher advances the rest one at a
			// time. Awaiting the async enqueue would serialize nothing (it resolves at
			// queue time, not completion). Every dispatch — serialized or parallel —
			// collects here so the settle below drains them before persist (identical
			// dispatch-failure status on both paths).
			dispatches.push(delegateWork);
		}
	}

	// Dispatch-failure persistence parity: settle every dispatch BEFORE
	// building/persisting nextPlan. A thrown child dispatch runs its `.catch` above
	// (which mutates assignmentResults to status:"failed"), so a failed dispatch
	// persists "failed" regardless of whether the plan was serialized. Previously
	// the parallel path deferred settlement to a post-persist `context.waitUntil`,
	// so the run row was written with the optimistic "queued" status (and a
	// predicted childRunId that never settles) — divergent persisted state for the
	// same failure. Settlement here is bounded: delegateWork resolves when the child
	// turn is ENQUEUED (dispatchMode:"async"), not when the child finishes.
	if (dispatches.length > 0) {
		await Promise.all(dispatches);
	}

	// Reconcile the returned/event-payload assignment rows from the now-settled
	// assignmentResults so the API return value and the home.plan.approved event
	// agree with the persisted plan below (the `.catch` only mutates
	// assignmentResults; without this an approvalResult for a thrown dispatch would
	// still read "queued" while nextPlan reads "failed").
	for (const result of approvalResults) {
		const settled = assignmentResults.get(result.assignmentId);
		if (!settled) continue;
		result.status = settled.status;
		result.childRunId = settled.childRunId ?? null;
		result.childConversationId = settled.childConversationId ?? null;
		result.error = settled.error ?? null;
	}
	const dispatchedAt = input.dispatch ? nowIso() : null;
	const nextPlan: HomePlan = {
		...existingPlan,
		assignments: existingPlan.assignments.map((assignment) => {
			const result = assignmentResults.get(assignment.id);
			if (!result) return assignment;
			return {
				...assignment,
				approvedAt,
				childConversationId: result.childConversationId ?? null,
				childRunId: result.childRunId ?? null,
				dispatchedAt,
				error: result.error ?? null,
				status: result.status,
				workItemId: result.workItemId,
			};
		}),
		attentionRoutes: existingPlan.attentionRoutes.map((route) => {
			const matching = existingPlan.assignments.find(
				(assignment) =>
					assignment.ownerTediId === route.ownerTediId &&
					assignmentResults.has(assignment.id),
			);
			if (!matching) return route;
			return {
				...route,
				outcome: input.dispatch ? "dispatched" : "approved",
			};
		}),
		status: "approved",
	};
	nextPlan.status = approvedHomePlanStatus(nextPlan);
	const nextProgress = homeRunProgress({
		eventCount: approvalResults.length,
		status: input.dispatch ? "queued" : "requires_approval",
	});
	const existingMetadata = nonNullRecord(existingRun.metadata) ?? {};
	const nextMetadata = {
		...existingMetadata,
		homePlan: nextPlan,
		homePlanApprovedAt: approvedAt,
		homePlanApprovalNote: input.approvalNote ?? null,
		progress: nextProgress,
	};
	await updateKernelRuntimeRunForOrg(context.db, {
		id: input.homeRunId,
		organizationId,
		patch: {
			status: input.dispatch ? "queued" : "requires_approval",
			progressValue: nextProgress.current,
			progressLabel: nextProgress.label,
			progressDetail: nextProgress.detail,
			latestEventKind: input.dispatch ? "run.started" : "decision.recorded",
			latestEventAt: approvedAt,
			preview: `Approved ${approvalResults.length} Home plan assignment${approvalResults.length === 1 ? "" : "s"}.`,
			updatedAt: approvedAt,
			metadata: nextMetadata,
		},
	});
	await insertKernelRuntimeEvent(context, {
		id: [
			"home",
			organizationId,
			"event",
			"home.plan.approved",
			existingRun.conversationId,
			input.homeRunId,
			approvedAt,
		].join(":"),
		organizationId,
		kind: "decision.recorded",
		conversationId: existingRun.conversationId,
		runId: input.homeRunId,
		payload: {
			action: "home.plan.approved",
			assignments: approvalResults,
			dispatch: input.dispatch,
			homePlan: nextPlan,
			status: nextPlan.status,
		},
		runtimeMetadata: {
			source: "kernelRuntime.approvePlanAssignments",
			homePlanId: nextPlan.id,
		},
		createdAt: approvedAt,
	});

	// Dispatches were already settled above (before persist) so nextPlan and the
	// persisted run row reflect real dispatch outcomes; nothing to defer here.

	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: input.homeRunId,
		organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedRun ?? existingRun),
		homePlan: nextPlan,
		assignments: approvalResults,
	};
}

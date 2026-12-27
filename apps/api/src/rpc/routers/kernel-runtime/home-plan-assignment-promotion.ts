import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import { resolveKernelFanOutCap } from "@tedix/api-contract/utils/kernel-write-approval";
import { addWorkItemComment } from "@tedix/db/queries/work-items/comments";
import { workItemPurposeFor } from "@tedix/db/queries/work-items/purpose";
import { addWorkItemRelation } from "@tedix/db/queries/work-items/relations";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import {
	assignmentIsWriteBearing,
	serializedFanOutChainEdges,
	shouldSerializeFanOut,
} from "../kernel/delegation-fan-out";
import {
	homeRequestProjectId,
	NEEDS_PROJECT_METADATA,
	NEEDS_PROJECT_NOTE,
} from "../kernel/delegation-request-context";
import { errorMessage } from "../kernel/runtime-shared";
import { readOrgGovernancePolicy } from "./governance-policy";
import { createHomePlanDependencyRelations } from "./home-plan-relations";
import {
	kernelPlanWorkItemDescription,
	kernelPlanWorkItemTitle,
} from "./policy-normalization";

export async function assertHomePlanFanOutWithinCap(
	context: BaseContext,
	organizationId: string,
	assignmentCount: number,
): Promise<void> {
	// Check the full selection before promoting any Work Items.
	const governancePolicy = await readOrgGovernancePolicy(
		context,
		organizationId,
	);
	const fanOutCap = resolveKernelFanOutCap(governancePolicy);
	// Count the approval action itself as 1 dispatch (the "spawn tool").
	// Remaining budget is fanOutCap - 1 child dispatches.
	const allowedChildDispatches = Math.max(0, fanOutCap - 1);
	if (assignmentCount > allowedChildDispatches) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`fan-out cap reached: this approval would dispatch ${assignmentCount} child tedi(s) but maxDelegationsPerTurn=${fanOutCap} (counting the approval action itself) allows at most ${allowedChildDispatches}. Reduce the number of selected assignments or raise the cap in your governance policy.`,
		);
	}
}

export async function promoteHomePlanAssignments(
	context: BaseContext,
	input: {
		organizationId: string;
		homeRunId: string;
		conversationId: string;
		plan: HomePlan;
		selectedAssignments: HomePlan["assignments"];
		dispatch: boolean;
		approvalNote?: string;
		approvedAt: string;
		sourceRequest: string | null;
	},
) {
	const {
		organizationId,
		homeRunId,
		conversationId,
		plan,
		selectedAssignments,
		dispatch,
		approvalNote,
		approvedAt,
		sourceRequest,
	} = input;
	// Promote the whole selection before writing dependency relations so a
	// blocker listed after its dependent can still defer that dispatch.
	// Keep selection order stable for the caller's indexed child request IDs.
	const created: Array<{
		assignment: HomePlan["assignments"][number];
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
					objectiveId: plan.objectiveId,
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
					homeRunId,
					plan,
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
					objectiveId: plan.objectiveId,
					workClass: "maintenance",
					now: new Date(approvedAt),
				}),
				sourceSessionKey: conversationId,
				sourceIntentId: assignment.id,
				provenance: {
					source: "kernelRuntime.approvePlanAssignments",
					homePlanId: plan.id,
					homeRunId,
					assignmentId: assignment.id,
				},
				metadata: {
					approvalNote: approvalNote ?? null,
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
				// Work with no project lands in the Inbox area.
				applyHumanAcceptanceDefaults: true,
			});
		await addWorkItemComment(context.db, {
			id: crypto.randomUUID(),
			workItemId: workItem.id,
			orgId: organizationId,
			authorType: "system",
			authorId: "home",
			body: `Home approved ${assignment.ownerLabel} for this assignment and linked it to plan ${plan.id}.${projectId ? "" : ` ${NEEDS_PROJECT_NOTE}`}`,
			metadata: {
				approvalNote: approvalNote ?? null,
				assignmentId: assignment.id,
				homePlanId: plan.id,
				homeRunId,
			},
			createdAt: approvedAt,
		});
		created.push({
			assignment,
			workItem,
		});
		ownerToWorkItemId.set(assignment.ownerTediId, workItem.id);
	}

	// Materialize inferred dependencies before the caller checks dispatch blockers.
	await createHomePlanDependencyRelations(context, {
		plan,
		ownerToWorkItemId,
		organizationId,
		homePlanId: plan.id,
		createdAt: approvedAt,
	});

	// Write-bearing fan-out adds blocker edges so children run one at a time.
	// Independent read-only assignments can still dispatch in parallel.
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
		dispatch,
		assignmentCount: created.length,
		writeBearingCount,
	});
	if (serializeFanOut) {
		console.warn(
			"[kernelRuntime.approvePlanAssignments] serializing write-bearing multi-tedi fan-out",
			{
				homePlanId: plan.id,
				assignments: created.length,
				writeBearingCount,
			},
		);
		// The dispatch blocker check defers every member but the chain head.
		// The unblock watcher advances the chain as each child finishes.
		// The chain follows the plan's dependency order to avoid cycles.
		const chainEdges = serializedFanOutChainEdges({
			orderedWorkItemIds: created.map(({ workItem }) => workItem.id),
			existingEdges: plan.dependencies.flatMap((edge) => {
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
						homePlanId: plan.id,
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
	return created;
}

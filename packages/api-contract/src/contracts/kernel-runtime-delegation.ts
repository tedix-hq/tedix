import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	HomeChildRunEvidenceSchema,
	HomeChildRunTreeSchema,
	ReadHomeChildRunEvidenceInputSchema,
	ReadHomeChildRunTreeInputSchema,
} from "../schemas/kernel-child-runs";
import {
	ListPendingHomeDelegationsInputSchema,
	ResolveHomeDelegationWorkOrderInputSchema,
	RetryDelegationWorkItemInputSchema,
	SweepDelegationAutonomyInputSchema,
	SweepDelegationAutonomyResultSchema,
} from "../schemas/kernel-delegation";
import { HomeRunSchema, HomeRunSetSchema } from "../schemas/kernel-runs";
import {
	ApproveHomePlanAssignmentsInputSchema,
	HomePlanAssignmentApprovalResultSchema,
	HomePlanSchema,
} from "../schemas/kernel-runtime";

export const kernelRuntimeDelegationContract = {
	sweepDelegationAutonomy: oc
		.route({
			method: "POST",
			path: "/delegations/autonomy-sweep",
			summary: "Release pending delegations under the current autonomy policy",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(SweepDelegationAutonomyInputSchema)
		.output(SweepDelegationAutonomyResultSchema),

	listPendingHomeDelegations: oc
		.route({
			method: "GET",
			path: "/pending-delegations",
			summary: "List pending Home delegation approvals",
			description:
				"Returns the bounded, access-checked Home delegation projection for an eligible organization owner or admin. Held delegations are not `tediApprovals.list` rows: each pending run is the approval (event id `home-delegation:<runId>`); answer it with `respondApproval` on that run.",
			mcp: { scope: "mcp:tedis.read" },
		})
		.input(ListPendingHomeDelegationsInputSchema)
		.output(z.object({ runSet: HomeRunSetSchema })),

	readChildRunEvidence: oc
		.route({
			mcp: {
				homeAliases: ["read_child_run_evidence"],
				homeScope: "mcp:messaging.read",
				endpointScope: "mcp:tedis.read",
			},
			method: "GET",
			path: "/child-runs/{childRunId}/evidence",
			summary: "Read evidence for a delegated Tedix Home child run",
			description:
				"Returns the delegated tedi's canonical runtime events and artifacts while preserving Home as the owning conversation surface.",
		})
		.input(ReadHomeChildRunEvidenceInputSchema)
		.output(z.object({ evidence: HomeChildRunEvidenceSchema })),

	readChildRunTree: oc
		.route({
			mcp: {
				homeAliases: ["read_child_run_tree", "read_child_run_tree_compact"],
				homeScope: "mcp:messaging.read",
				endpointScope: "mcp:tedis.read",
			},
			method: "GET",
			path: "/conversations/{conversationId}/child-tree",
			summary: "Read Tedix Home delegated child-run tree",
			description:
				"Returns a read-only hierarchy of delegated child runs for the Home collaboration panel. It never binds the operator to a child runtime.",
		})
		.input(ReadHomeChildRunTreeInputSchema)
		.output(z.object({ tree: HomeChildRunTreeSchema })),

	resolveDelegationWorkOrder: oc
		.route({
			method: "POST",
			path: "/delegation-work-orders/{approvalRequestId}/resolve",
			summary: "Resolve a Tedix Home delegation work order",
			description:
				"Links a canonical approval decision back to a Home workstation attachment work order without exposing the selected body adapter as the product route.",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(ResolveHomeDelegationWorkOrderInputSchema)
		.output(z.object({ run: HomeRunSchema })),

	approvePlanAssignments: oc
		.route({
			method: "POST",
			path: "/runs/{runId}/plan/approve",
			summary: "Approve Tedix Home plan assignments",
			description:
				"Promotes proposed Home plan assignments into canonical Work Items and optionally dispatches isolate child runs.",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(ApproveHomePlanAssignmentsInputSchema)
		.output(
			z.object({
				run: HomeRunSchema,
				homePlan: HomePlanSchema,
				assignments: z.array(HomePlanAssignmentApprovalResultSchema),
			}),
		),

	retryDelegation: oc
		.route({
			method: "POST",
			path: "/delegations/{workItemId}/retry",
			summary: "Restart an interrupted task delegation",
			description:
				"Operator-gated restart for an accepted Work Item whose last delegated run failed, expired, or was stopped. Re-dispatches the linked Home work order to the same tedi only after the previous child has stopped, under a fenced attempt and deterministic child-run key. The number of retries is bounded by MAX_DELEGATION_RETRIES.",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(RetryDelegationWorkItemInputSchema)
		.output(
			z.object({
				run: HomeRunSchema,
				childRunId: z.string(),
				retryCount: z.number(),
			}),
		),
};

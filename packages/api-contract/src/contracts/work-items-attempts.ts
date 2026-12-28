import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	TediCommitSchema,
	WorkAttemptCompletionSchema,
	WorkAttemptRepositoryLifecycleSchema,
	WorkAttemptRepositoryRequestSchema,
	WorkAttemptRepositorySchema,
	WorkAttemptSchema,
	WorkAttemptSettlementSchema,
} from "../schemas/work-attempts";
import {
	ListWorkItemAttemptsInputSchema,
	ListWorkItemAttemptsResultSchema,
} from "../schemas/work-item-detail";
import {
	WorkAttemptCloseoutResultSchema,
	WorkItemSchema,
} from "../schemas/work-item-record";
import { WorkItemReviewPolicySchema } from "../schemas/work-item-verification";
import { WorkAdmissionRejectionSchema } from "@tedix/api-contract/schemas/work-readiness";
import * as z from "zod";

// Runners send large settlement and start metadata (over 256 keys); bounding it
// rejected every runner Attempt on 16 Dec (Work 879a0c3f). Keep it unbounded
// until 1b3652d7 measures real runner payloads.
const JsonRecordSchema = z.record(z.string(), z.unknown());

export const workItemAttemptsProcedures = {
	startAttempt: oc
		.route({
			mcp: {
				tool: "start_work_attempt",
				kind: "write",
				renameFrom: "start_work_item_attempt",
				nameScopes: { start_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempts",
			summary: "Start Work Item attempt",
		})
		.errors({
			CONFLICT: {
				message: "Work Item was not admitted",
				data: WorkAdmissionRejectionSchema.optional().describe(
					"Present when admission was evaluated and rejected; absent for a plain concurrency conflict.",
				),
			},
		})
		.input(
			z.object({
				id: z.uuid(),
				runId: z.string().max(2_000).optional(),
				metadata: JsonRecordSchema.optional(),
				repository: WorkAttemptRepositoryRequestSchema.optional().describe(
					"Opt in to one isolated Cloudflare Artifacts repository for this Attempt.",
				),
			}),
		)
		.output(
			z.object({
				workItem: WorkItemSchema,
				attempt: WorkAttemptSchema,
				resumed: z.boolean(),
				repository: WorkAttemptRepositorySchema.nullable().optional(),
			}),
		),

	settleAttempt: oc
		.route({
			mcp: {
				tool: "settle_work_attempt",
				kind: "write",
				renameFrom: "settle_work_item_attempt",
				nameScopes: { settle_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempts/{attemptId}/settle",
			summary: "Settle Work Item attempt",
		})
		.input(
			z.strictObject({
				id: z.uuid(),
				attemptId: z.uuid(),
				outcome: z.enum([
					"waiting_on_user",
					"landed_unverified",
					"succeeded",
					"failed",
					"rejected",
					"cancelled",
					"expired",
				]),
				summary: z.string().max(10_000).optional(),
				reviewPolicy: WorkItemReviewPolicySchema.optional().describe(
					"Raise the review policy at hand-in.",
				),
				complete: WorkAttemptCompletionSchema.optional().describe(
					"Hand in this exact Work revision. The review policy determines whether it completes immediately.",
				),
				settlement: WorkAttemptSettlementSchema.optional().describe(
					"Result delivered by the Attempt.",
				),
				tediCommit: TediCommitSchema.optional().describe(
					"From the runner that publishes a tedi's commits: this commit waits for a review by another agent, or these commits went to main without one.",
				),
				metadata: JsonRecordSchema.optional(),
				repositoryLifecycle:
					WorkAttemptRepositoryLifecycleSchema.optional().describe(
						"Secret-free review, canonical GitHub main merge, and live deployment receipt for an Artifacts-backed Attempt.",
					),
				costMicros: z
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe(
						"Spend committed by this Attempt, in micros. The budget reservation consumes exactly this amount; Omitted, the running total reported by heartbeats is used; with none, a succeeded/failed Attempt consumes its full reservation and a cancelled/expired one releases it.",
					),
			}),
		)
		.output(WorkAttemptCloseoutResultSchema),

	listAttempts: oc
		.route({
			mcp: {
				tool: "list_work_item_attempts",
				kind: "read",
				nameScopes: { list_work_item_attempts: "mcp:work" },
			},
			method: "GET",
			path: "/{id}/attempts",
			summary:
				"List Work Item attempts to see who worked on a task and how each attempt ended",
		})
		.input(ListWorkItemAttemptsInputSchema)
		.output(ListWorkItemAttemptsResultSchema),
};

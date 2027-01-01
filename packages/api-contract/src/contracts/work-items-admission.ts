import "../utils/mcp-route-meta";
import "@orpc/openapi/extensions/route";
import {
	LaneAttemptGrantInputSchema,
	LaneAttemptGrantSchema,
} from "../schemas/lane-execution";
import { runnerRoutingPickSchema } from "../schemas/runner-routing";
import {
	LaneDispatchPlanSchema,
	WorkExecutorSchema,
} from "@tedix/api-contract/schemas/work-execution";
import {
	RuntimeAppProofTargetSchema,
	WorkExecutorReferenceSchema,
} from "@tedix/api-contract/schemas/work-attempts";
import {
	WorkAdmissionSpecificationReceiptSchema,
	WorkAdmissionSpecificationRejectionSchema,
	WorkAdmissionSpecificationSchema,
	WorkBudgetEnvelopeProjectionSchema,
	WorkBudgetEnvelopeSchema,
	WorkResourcePoolProjectionSchema,
	WorkResourcePoolSchema,
	WorkResourceReadGrantSchema,
} from "@tedix/api-contract/schemas/work-readiness";
import { SkillEntrySchema } from "@tedix/api-contract/schemas/cognitive";
import { SkillRunSchema } from "@tedix/api-contract/schemas/skill-run-schemas";
import { OsWorkspaceSchema } from "@tedix/api-contract/schemas/os-workspaces";
import { WorkEvidenceKindSchema } from "@tedix/api-contract/schemas/work-evidence";
import {
	WorkItemClassSchema,
	WorkItemPrioritySchema,
	WorkItemSchema,
	WorkPlanningLabelsSchema,
	WorkSpecificationConflictSchema,
} from "../schemas/work-item-record";
import { WorkItemReviewPolicySchema } from "../schemas/work-item-verification";
import { WorkItemTimestampSchema } from "../schemas/work-item-input";
import {
	WorkItemKindSchema,
	WorkItemOwnerTypeSchema,
	WorkItemRiskLevelSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import { oc } from "@orpc/contract";
import * as z from "zod";

export const workItemAdmissionProcedures = {
	updateSpecification: oc
		.route({
			mcp: {
				tool: "update_work_item_specification",
				kind: "write",
				description:
					"Update Work by UUID with changed fields at the top level. Use description for the brief and doneLooksLike for the done-when (owner/admin only on accepted Work). On CONFLICT, re-read the Work once and retry with its current version if fixable. Never resend the same stale request or loop.",
			},
			method: "PATCH",
			path: "/{id}",
			summary: "Update Work Item specification",
			description:
				"Update a Work Item by its full UUID in id. Send changed fields at the top level. Use description for the brief (string up to 10000 characters, or null to clear) and doneLooksLike for the done-when (nonempty string up to 2000 characters, owner/admin only on accepted Work). Set executorReference to { type: 'external_agent', id: 'codex' } or { type: 'external_agent', id: 'claude-code' } to queue a fresh local session on accepted Work. Disposition, readiness, attempts, and evidence use dedicated operations. On CONFLICT, re-read the Work once and retry with the current version only if you can address the reported conflict. Never resend the same stale request or loop.",
		})
		.errors({
			CONFLICT: {
				message: "Work Item specification changed",
				data: WorkSpecificationConflictSchema.optional(),
			},
		})
		.input(
			z.strictObject({
				id: z.uuid(),
				idleReassignment: z
					.strictObject({
						fromExecutor: WorkExecutorSchema.refine(
							(executor) => executor !== "human",
						),
						unavailableSince: z.iso.datetime(),
						minimumIdleMinutes: z.number().int().min(1).max(1440).default(15),
						routingPick: runnerRoutingPickSchema.optional(),
						reason: z
							.enum(["unreachable", "unavailable", "chosen"])
							.describe(
								"unreachable/unavailable: the tool cannot take Work; chosen: the decision model picked another available tool (no waiting time)",
							),
						detail: z
							.string()
							.trim()
							.min(1)
							.max(300)
							.optional()
							.describe(
								"Why the assigned tool cannot take Work, in plain words; written on the item.",
							),
					})
					.optional()
					.describe(
						"Owner/admin dispatcher reassignment. Send only id, idleReassignment, expectedWorkItemVersion (the current positive integer version), and executorReference ({ type: 'external_agent', id: '<local executor>' }). Send specification edits separately. Preserves the Work revision and failure hold. Work with metadata.onlyExecutor stays on its tool.",
					),
				executorReference: WorkExecutorReferenceSchema.nullable()
					.optional()
					.describe(
						"The executor's type and ID. Owners and admins can pass null to clear the pin and return Work to automatic routing. External agents codex and claude-code queue a fresh session on accepted Work.",
					),
				laneDispatch: LaneDispatchPlanSchema.optional(),
				planning: WorkPlanningLabelsSchema.optional().describe(
					"Planning labels: complexity (mechanical, general or hard), size, an estimate in working hours, and how a task repeats. Like priority, they leave the admitted specification and any running Attempt unchanged.",
				),
				runtimeAppProof: RuntimeAppProofTargetSchema.optional().describe(
					"Owner/admin only. Bind an existing installed workspace app revision as the Work settlement proof target. Requires the exact Work version and no active Attempt.",
				),
				delegationDepth: z.number().int().min(0).max(10).nullable().optional(),
				maxAttempts: z.number().int().min(1).max(20).nullable().optional(),
				rootWorkItemId: z.uuid().nullable().optional(),
				rootGoal: z.string().trim().min(1).max(10_000).nullable().optional(),
				budgetShareMicros: z
					.number()
					.int()
					.min(0)
					.max(1_000_000)
					.nullable()
					.optional(),
				projectId: z
					.uuid()
					.optional()
					.describe(
						"Owner/admin project move. A delegated triage tedi can file an unassigned routine proposal in a project it leads that explicitly grants it triage. Supply the exact Work version and a permitted executor together; the tedi becomes owner only if no owner is named.",
					),
				workspaceId: z
					.uuid()
					.nullable()
					.optional()
					.describe(
						"File the task in a workspace or pass null to remove it. Requires permission to edit the task and build access in the source and destination workspaces.",
					),
				expectedWorkItemVersion: z
					.number()
					.int()
					.positive()
					.optional()
					.describe(
						"Optional exact-version fence; omitted updates retain their server-side compare-and-swap behavior.",
					),
				title: z.string().min(1).max(500).optional(),
				description: z.string().max(10000).nullable().optional(),
				doneLooksLike: z
					.string()
					.trim()
					.min(1)
					.max(2000)
					.optional()
					.describe(
						"Owner/admin only. Replaces the done-when (acceptance contract doneLooksLike) of accepted Work. The next context read, brief and verification use the new text; the change rotates the admission revision like any specification edit.",
					),
				taskContractDeadline: z.iso
					.datetime({ precision: 3 })
					.optional()
					.describe(
						"Owner/admin renewal of an accepted Work's task contract deadline, in the future and at most 30 days ahead. Child Work whose parent run can no longer admit it becomes ordinary Work answered for by its owner.",
					),
				workKind: WorkItemKindSchema.optional(),
				workClass: WorkItemClassSchema.optional().describe(
					"Owner/admin purpose repair. Choose objective to use the project's objective and clear the exception expiry; other existing classes cannot change.",
				),
				purposeExceptionExpiresAt: z.iso
					.datetime()
					.optional()
					.describe(
						"Owner/admin renewal of operational purpose, bounded to 30 days.",
					),
				riskLevel: WorkItemRiskLevelSchema.optional(),
				reviewPolicy: WorkItemReviewPolicySchema.optional(),
				priority: WorkItemPrioritySchema.optional(),
				accountableOwnerType: WorkItemOwnerTypeSchema.nullable().optional(),
				accountableOwnerId: z.string().max(300).nullable().optional(),
				stewardType: WorkItemOwnerTypeSchema.nullable().optional(),
				stewardId: z.string().max(300).nullable().optional(),
				requiredCapabilities: z
					.array(z.string().min(1).max(200))
					.max(100)
					.optional(),
				requiredAuthorities: z
					.array(z.string().min(1).max(200))
					.max(100)
					.optional(),
				dueDate: WorkItemTimestampSchema.nullable().optional(),
				deadline: WorkItemTimestampSchema.nullable().optional(),
				startAt: z.iso
					.datetime()
					.nullable()
					.optional()
					.describe(
						"Start date: runners are not handed the Work before it, and readiness reports not_before until then. Omit to preserve it; null clears it.",
					),
				durationDays: z
					.number()
					.int()
					.positive()
					.max(3650)
					.nullable()
					.optional()
					.describe("Omit to preserve duration; null clears it."),
				// Widening only. `accept` is the only creator of an acceptance
				// contract and requires a `proposed` item, so without this the
				// kinds chosen at accept time — before the work is done — were the
				// only kinds a claim would ever take, and evidence discovered later
				// could not be attached at all. Removal stays inexpressible: it
				// would orphan evidence already accepted under a dropped kind.
				addEvidenceKinds: z
					.record(
						z.string().trim().min(1).max(120),
						z.array(WorkEvidenceKindSchema).min(1).max(50),
					)
					.optional()
					.describe(
						"Additional evidence kinds per acceptance claim key. Additive only: existing kinds are always retained, so evidence already submitted stays valid.",
					),
			}),
		)
		.output(WorkItemSchema),

	replaceAdmissionSpecification: oc
		.route({
			mcp: { tool: "replace_work_admission_specification", kind: "write" },
			method: "PUT",
			path: "/{id}/admission-specification",
			summary: "Replace Work admission specification",
		})
		.errors({
			UNPROCESSABLE_CONTENT: {
				message:
					"Admission specification references unregistered resource pools",
				data: WorkAdmissionSpecificationRejectionSchema,
			},
		})
		.input(
			z
				.object({
					id: z.uuid(),
					expectedWorkItemVersion: z.number().int().positive(),
					expectedAdmissionSpecRevision: z.string().trim().min(1).max(200),
					specification: WorkAdmissionSpecificationSchema,
				})
				.strict(),
		)
		.output(WorkAdmissionSpecificationReceiptSchema),

	grantLaneAttempt: oc
		.route({
			mcp: { tool: "grant_work_lane_attempt", kind: "write" },
			method: "POST",
			path: "/{id}/lane-attempt-grants",
			summary: "Grant one extra lane Attempt",
			description:
				"The accountable human owner can grant one more run at the lane failure limit by supplying the current Work version. A tedi whose tool policy a person set to delegated Work writes can do the same under its own identity, as the Work's accountable owner or with the mcp:work.admin scope. A tedi whose tool policy a person set to workAttemptGrant low-medium-coding can instead act on accepted low or medium risk coding Work that needs no special authority, in a project it leads or on Work it stewards. An organization owner or admin can also replace a failed, rejected or expired Attempt on open Work once. When readiness reports runLimit, an organization owner or admin, or the person accountable for both the Work and the parent Work that shares the limit, can omit attemptId to allow one more run. The organization's designated LEAD can grant a retry on accepted coding Work for another executor's Attempt. The grant records the actor, agent session when present, and reason.",
		})
		.input(LaneAttemptGrantInputSchema)
		.output(LaneAttemptGrantSchema),

	getAdmissionSpecification: oc
		.route({
			mcp: { tool: "get_work_admission_specification", kind: "read" },
			method: "GET",
			path: "/{id}/admission-specification",
			summary: "Get Work admission specification",
		})
		.input(z.object({ id: z.uuid() }).strict())
		.output(WorkAdmissionSpecificationReceiptSchema),

	readAttemptResource: oc
		.route({
			mcp: { tool: "read_work_attempt_resource", kind: "read" },
			method: "POST",
			path: "/{id}/attempts/{attemptId}/read-resource",
			summary: "Read a resource granted to a Work Attempt",
			description:
				"Read one exact skill, skill run, or workspace record granted by the Work admission specification. Requires the runner session and its live Attempt. Get the approved IDs from get_work_admission_specification.",
		})
		.input(
			z.strictObject({
				id: z.uuid(),
				attemptId: z.uuid(),
				resource: WorkResourceReadGrantSchema,
			}),
		)
		.output(
			z.discriminatedUnion("kind", [
				z.object({ kind: z.literal("skill"), skill: SkillEntrySchema }),
				z.object({ kind: z.literal("skill_run"), run: SkillRunSchema }),
				z.object({
					kind: z.literal("workspace"),
					workspace: OsWorkspaceSchema,
				}),
			]),
		),

	putResourcePool: oc
		.route({
			mcp: {
				tool: "put_work_resource_pool",
				kind: "write",
				nameScopes: { put_work_resource_pool: "mcp:settings" },
			},
			method: "PUT",
			path: "/admission/resource-pools/{resourceKey}",
			summary: "Upsert Work resource pool",
		})
		.input(
			z
				.object({
					resourceKey: z.string().trim().min(1).max(300),
					allocationMode: z.enum(["exclusive", "capacity"]),
					capacity: z.number().int().positive(),
					ownerRef: z
						.string()
						.max(500)
						.nullable()
						.optional()
						.describe(
							"Omit on create or to preserve the owner reference; null clears it on update.",
						),
					expectedVersion: z
						.number()
						.int()
						.positive()
						.optional()
						.describe(
							"Required to CAS-update an existing pool; omit only when creating it.",
						),
				})
				.strict(),
		)
		.output(WorkResourcePoolSchema),

	putBudgetEnvelope: oc
		.route({
			mcp: {
				tool: "put_work_budget_envelope",
				kind: "write",
				nameScopes: { put_work_budget_envelope: "mcp:settings" },
			},
			method: "PUT",
			path: "/admission/budget-envelopes/{scopeType}/{scopeId}",
			summary: "Upsert Work budget envelope",
		})
		.input(
			z
				.object({
					scopeType: z.enum([
						"organization",
						"project",
						"case",
						"work_item",
						"objective",
					]),
					scopeId: z.uuid(),
					currency: z
						.enum(["USD", "credits"])
						.optional()
						.describe(
							"Set when creating: credits for a Tedix credit budget (limitMicros in millionths of a credit, reservationMicros 0), USD (default) for a per-Attempt reservation budget. An envelope keeps its currency.",
						),
					mode: z
						.enum(["stop", "alert"])
						.optional()
						.describe(
							"New envelopes default to alert: the limit does not block Work. Credit budgets send notices at 80% and 100%. Choose stop explicitly to enforce the limit where supported. Omit mode on update to keep the existing mode.",
						),
					limitMicros: z.number().int().nonnegative(),
					reservationMicros: z.number().int().nonnegative(),
					enabled: z
						.boolean()
						.optional()
						.describe(
							"false turns an existing budget off: nothing counts against it or waits on it. true turns it back on. Omit to leave it as it is.",
						),
					expectedVersion: z
						.number()
						.int()
						.positive()
						.optional()
						.describe(
							"Required to CAS-update an existing envelope; omit only when creating it.",
						),
				})
				.strict(),
		)
		.output(WorkBudgetEnvelopeSchema),

	listResourcePools: oc
		.route({
			mcp: { tool: "list_work_resource_pools", kind: "read" },
			method: "GET",
			path: "/admission/resource-pools",
			summary: "List Work resource pools",
		})
		.input(
			z
				.strictObject({
					saturatedOnly: z.boolean().optional(),
					resourceKey: z
						.string()
						.min(1)
						.max(300)
						.optional()
						.describe(
							"Exact resource key equality; omit to list all enabled pools.",
						),
					cursor: z
						.uuid()
						.optional()
						.describe(
							"Opaque resource-pool cursor; omit to read the first bounded page.",
						),
					limit: z.number().int().min(1).max(100).default(50),
				})
				.optional(),
		)
		.output(
			z.object({
				data: z.array(WorkResourcePoolProjectionSchema),
				nextCursor: z
					.uuid()
					.nullable()
					.describe("Null when the resource-pool list has no further page."),
				observedAt: z.iso.datetime(),
			}),
		),

	listBudgetEnvelopes: oc
		.route({
			mcp: { tool: "list_work_budget_envelopes", kind: "read" },
			method: "GET",
			path: "/admission/budget-envelopes",
			summary: "List Work budget envelopes",
		})
		.input(
			z
				.strictObject({
					includeDisabled: z
						.boolean()
						.optional()
						.describe("true also lists budgets that were turned off."),
					cursor: z
						.uuid()
						.optional()
						.describe(
							"Opaque budget-envelope cursor; omit to read the first bounded page.",
						),
					limit: z.number().int().min(1).max(100).default(50),
				})
				.optional(),
		)
		.output(
			z.object({
				data: z.array(WorkBudgetEnvelopeProjectionSchema),
				nextCursor: z
					.uuid()
					.nullable()
					.describe("Null when the budget-envelope list has no further page."),
				observedAt: z.iso.datetime(),
			}),
		),
};

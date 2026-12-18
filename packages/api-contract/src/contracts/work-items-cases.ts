import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import {
	WorkCaseDetailSchema,
	WorkCaseItemSchema,
	WorkCaseKindSchema,
	WorkCaseNoteSchema,
	WorkCaseProofSchema,
	WorkCaseSchema,
	WorkCaseStageSchema,
	WorkFactoryOwnerTypeSchema,
} from "@tedix/api-contract/schemas/work-cases";
import { WorkFactoryProjectionCursorSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import { CARD_SECRET_MESSAGE, containsCardSecret } from "../utils/card-secrets";
import { oc } from "@orpc/contract";
import * as z from "zod";

export const workItemCasesProcedures = {
	createCase: oc
		.route({
			method: "POST",
			path: "/cases",
			summary: "Create epic",
			successStatus: 201,
		})
		.route({
			mcp: { tool: "create_work_case", kind: "write", scope: "mcp:work.write" },
		})
		.input(
			z
				.object({
					projectId: z
						.uuid()
						.optional()
						.describe(
							"Optional project context; epics may instead be objective- or organization-scoped.",
						),
					objectiveId: z
						.uuid()
						.optional()
						.describe("Optional strategic objective context for the epic."),
					kind: WorkCaseKindSchema,
					title: z.string().trim().min(1).max(500),
					description: z
						.string()
						.max(10_000)
						.optional()
						.describe(
							"Optional initial narrative; investigating epics may begin title-only.",
						),
					stage: WorkCaseStageSchema.exclude(["closed"])
						.optional()
						.describe(
							"Optional initial stage; omission starts the epic in investigating.",
						),
					accountableOwnerType: WorkFactoryOwnerTypeSchema,
					accountableOwnerId: z.string().trim().min(1).max(300),
					openedAt: z.iso
						.datetime()
						.optional()
						.describe(
							"Optional historical opening time; the server uses the current time when omitted.",
						),
					targetResolutionAt: z.iso
						.datetime()
						.optional()
						.describe("Optional target date for resolving the epic."),
					proofRef: WorkCaseProofSchema.optional().describe(
						"Optional proof of delivery: a link or reference to the result.",
					),
				})
				.strict(),
		)
		.output(WorkCaseSchema),

	listCases: oc
		.route({
			method: "GET",
			path: "/cases",
			summary: "List epics",
		})
		.route({
			mcp: { tool: "list_work_cases", kind: "read", scope: "mcp:work.read" },
		})
		.input(
			z
				.strictObject({
					projectId: z
						.uuid()
						.optional()
						.describe(
							"Optional project filter; omission includes epics across the organization.",
						),
					stages: z
						.array(WorkCaseStageSchema)
						.min(1)
						.max(5)
						.optional()
						.describe(
							"Optional stage filter; omission includes every epic stage.",
						),
					cursor: WorkFactoryProjectionCursorSchema.optional().describe(
						"Opaque epic timeline cursor; omit to start at the newest page.",
					),
					limit: z.number().int().min(1).max(100).default(50),
				})
				.optional(),
		)
		.output(
			z
				.object({
					data: z.array(
						WorkCaseSchema.extend({
							openItemCount: z
								.number()
								.int()
								.min(0)
								.describe("Linked Work Items not completed or cancelled."),
							finishedItemCount: z
								.number()
								.int()
								.min(0)
								.describe("Linked Work Items with completed disposition."),
							cancelledItemCount: z
								.number()
								.int()
								.min(0)
								.optional()
								.describe("Linked Work Items with cancelled disposition."),
							totalItemCount: z
								.number()
								.int()
								.min(0)
								.describe("Linked Work Items excluding cancelled items."),
						}),
					),
					nextCursor: WorkFactoryProjectionCursorSchema.nullable().describe(
						"Null when the bounded epic list has no further page.",
					),
					total: z
						.number()
						.int()
						.min(0)
						.optional()
						.describe(
							"Total matching epics on the first page of a project-filtered list.",
						),
				})
				.strict(),
		),

	getCase: oc
		.route({
			method: "GET",
			path: "/cases/{caseId}",
			summary: "Get an epic",
		})
		.route({
			mcp: { tool: "get_work_case", kind: "read", scope: "mcp:work.read" },
		})
		.input(
			z
				.object({
					caseId: z.uuid(),
					itemCursor: z
						.uuid()
						.optional()
						.describe(
							"Opaque attachment cursor; omit to read the first bounded item page.",
						),
					itemLimit: z.number().int().min(1).max(100).default(50),
					includeTimeline: z.boolean().optional(),
				})
				.strict(),
		)
		.output(WorkCaseDetailSchema),

	updateCase: oc
		.route({
			method: "PATCH",
			path: "/cases/{caseId}",
			summary: "Update epic",
		})
		.route({
			mcp: { tool: "update_work_case", kind: "write", scope: "mcp:work.write" },
		})
		.input(
			z
				.object({
					caseId: z.uuid(),
					expectedVersion: z.number().int().positive(),
					title: z
						.string()
						.trim()
						.min(1)
						.max(500)
						.optional()
						.describe("Omit to preserve the current epic title."),
					description: z
						.string()
						.max(10_000)
						.nullable()
						.optional()
						.describe("Omit to preserve the narrative; null clears it."),
					stage: WorkCaseStageSchema.optional().describe(
						"Omit to preserve the current epic stage.",
					),
					accountableOwnerType: WorkFactoryOwnerTypeSchema.optional().describe(
						"Omit to preserve the accountable owner type.",
					),
					accountableOwnerId: z
						.string()
						.trim()
						.min(1)
						.max(300)
						.optional()
						.describe("Omit to preserve the accountable owner identity."),
					targetResolutionAt: z.iso
						.datetime()
						.nullable()
						.optional()
						.describe("Omit to preserve the target date; null removes it."),
					proofRef: WorkCaseProofSchema.nullable()
						.optional()
						.describe(
							"Omit to preserve the proof of delivery; null removes it.",
						),
				})
				.strict(),
		)
		.output(WorkCaseSchema),

	reopenCase: oc
		.route({
			method: "POST",
			path: "/cases/{caseId}/reopen",
			summary: "Reopen epic",
			description:
				"Owner/admin only, within 30 days of closing. Clears the close date and preserves proof and linked Work. Requires the current version.",
		})
		.route({
			mcp: { tool: "reopen_epic", kind: "write", scope: "mcp:work.write" },
		})
		.input(
			z.strictObject({
				caseId: z.uuid(),
				expectedVersion: z.number().int().positive(),
				stage: z
					.enum(["investigating", "planning", "executing", "monitoring"])
					.default("investigating"),
			}),
		)
		.output(WorkCaseSchema),
	moveCase: oc
		.route({
			method: "POST",
			path: "/cases/{caseId}/move",
			summary: "Move epic to project",
			description:
				"Owner/admin only. Move to a non-archived project in this organization and inherit its objective. Linked Work Items retain their projects and history. Requires the current version.",
		})
		.route({
			mcp: { tool: "move_epic", kind: "write", scope: "mcp:work.write" },
		})
		.input(
			z.strictObject({
				caseId: z.uuid(),
				projectId: z.uuid(),
				expectedVersion: z.number().int().positive(),
			}),
		)
		.output(WorkCaseSchema),

	attachCaseWorkItem: oc
		.route({
			method: "POST",
			path: "/cases/{caseId}/work-items",
			summary: "Attach Work Item to epic",
			successStatus: 201,
		})
		.route({
			mcp: {
				tool: "attach_work_case_item",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(
			z
				.object({
					caseId: z.uuid(),
					workItemId: z.uuid(),
					rationale: z
						.string()
						.max(2_000)
						.optional()
						.describe(
							"Optional explanation of how the attached Work Item informs the epic.",
						),
				})
				.strict(),
		)
		.output(WorkCaseItemSchema),

	addCaseComment: oc
		.route({
			method: "POST",
			path: "/cases/{caseId}/comments",
			summary: "Comment on an epic",
			successStatus: 201,
			description:
				"Record a decision or note about a group of Work Items on the epic itself. Epics are not Work Items, so they keep their own comment list, returned by getCase.",
		})
		.route({
			mcp: {
				tool: "add_work_case_comment",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(
			z
				.strictObject({
					caseId: z.uuid(),
					body: z.string().min(1).max(10_000),
				})
				.refine(
					(value) => !containsCardSecret([value.body]),
					CARD_SECRET_MESSAGE,
				),
		)
		.output(WorkCaseNoteSchema),

	detachCaseWorkItem: oc
		.route({
			method: "DELETE",
			path: "/cases/{caseId}/work-items/{workItemId}",
			summary: "Detach Work Item from epic",
			description:
				"Owner/admin undo of attachCaseWorkItem. Removes only the membership link; the Work Item and its history stay, and the removed link is recorded in a work.case_detached event.",
		})
		.route({
			mcp: {
				tool: "detach_work_case_item",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(
			z.strictObject({
				caseId: z.uuid(),
				workItemId: z.uuid(),
			}),
		)
		.output(WorkCaseItemSchema),
};

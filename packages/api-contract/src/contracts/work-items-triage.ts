import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { PaginationMetaSchema, PaginationSchema } from "../schemas/common";
import { WebsiteAuthorizationSchema } from "../schemas/mcp-governance";
import {
	WorkItemAcceptanceContractSchema,
	WorkItemPrioritySchema,
	WorkItemSchema,
} from "../schemas/work-item-record";
import { WorkItemReviewPolicySchema } from "../schemas/work-item-verification";
import { WorkItemIdOrPrefixSchema } from "../schemas/work-item-id";
import { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import {
	TaskTedisSchema,
	WorkProposalVerdictStateSchema,
} from "../schemas/work-proposal-triage";
import {
	MatchWorkRulesInputSchema,
	MatchWorkRulesResultSchema,
} from "../schemas/work-rules";
import { oc } from "@orpc/contract";
import * as z from "zod";

export const workItemTriageProcedures = {
	accept: oc
		.route({
			mcp: { tool: "accept_work_item", kind: "write" },
			method: "POST",
			path: "/{id}/accept",
			summary: "Accept Work Item",
		})
		.input(
			z.object({
				id: z.uuid(),
				expectedWorkItemVersion: z.number().int().positive().optional(),
				keepUnfiled: z
					.literal(true)
					.optional()
					.describe(
						"Keep the proposal with no project at all, instead of filing it in the Inbox area.",
					),
				websiteAuthorization: WebsiteAuthorizationSchema.optional().describe(
					"Owner/admin only: authorize this coding Work to activate one theme commit on the named CMS site and publish only the listed content revisions. Expires at settlement or after seven days.",
				),
				acceptanceContract: WorkItemAcceptanceContractSchema,
				approvalReviewerId: z.string().min(1).max(300).optional(),
				reviewPolicy: WorkItemReviewPolicySchema.optional(),
				priority: WorkItemPrioritySchema.optional(),
			}),
		)
		.output(WorkItemSchema),

	acceptTriage: oc
		.route({
			method: "POST",
			path: "/{id}/accept-triage",
			summary:
				"Accept a routed routine proposal under the project triage grant",
		})
		.route({
			mcp: {
				tool: "accept_triaged_work_item",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(
			z.strictObject({
				id: z.uuid(),
				expectedWorkItemVersion: z.number().int().positive(),
				doneLooksLike: z.string().trim().min(1).max(2000),
			}),
		)
		.output(WorkItemSchema),

	getReadiness: oc
		.route({
			mcp: { tool: "get_work_item_readiness", kind: "read" },
			method: "GET",
			path: "/{id}/readiness",
			summary: "Derive Work Item readiness",
		})
		.input(z.object({ id: WorkItemIdOrPrefixSchema }))
		.output(WorkItemReadinessSchema),

	matchRules: oc
		.route({
			method: "POST",
			path: "/{id}/rules/match",
			summary: "List the organization's incident rules that apply to this Work",
			description:
				"Pass what the Work changed (files or documents, with added text when known) and the tools it used. Returns only the active rules whose trigger matches, with why each applies, what to check and the incidents behind it. Apply them while verifying your own result. Reads only; rules live in each area's project metadata under workRules.",
		})
		.route({
			mcp: { tool: "match_work_rules", kind: "read", scope: "mcp:work.read" },
		})
		.input(MatchWorkRulesInputSchema)
		.output(MatchWorkRulesResultSchema),

	cancel: oc
		.route({
			mcp: { tool: "cancel_work_item", kind: "write" },
			method: "POST",
			path: "/{id}/cancel",
			summary: "Cancel Work Item",
			description:
				"Cancel Work that is no longer needed under existing owner, steward or granted authority. An agent may also withdraw its own proposal with a reason, only with a server-recorded work.created for that actor, never accepted or run, no other person's or agent's comment and no accepted Work depending on it as a blocker or parent. Own comments and system notes are allowed. The cancellation history records who withdrew it, when and why; an organization owner or admin may restore it as proposed.",
		})
		.input(
			z.object({
				id: z.uuid(),
				reason: z.string().max(2000).optional(),
				hygiene: z
					.object({
						expectedWorkItemVersion: z.number().int().positive(),
						humanQuietHours: z.number().min(48),
						noAttempts: z.boolean(),
					})
					.strict()
					.optional()
					.describe(
						"Atomically preserve recent human comments and, for idle cleanup, any Attempt history.",
					),
			}),
		)
		.output(WorkItemSchema),

	reopenTask: oc
		.route({
			method: "POST",
			path: "/{id}/reopen",
			summary: "Reopen a cancelled task",
			description:
				"An organization owner or admin can return a previously accepted, cancelled task of a person, tedi or agent to Accepted. Its assignment, brief, review requirements and history stay in place. No run starts: a tedi's or agent's task stays on hold until a person starts it.",
			mcp: {
				tool: "reopen_task",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(
			z.object({
				id: z.uuid(),
				expectedWorkItemVersion: z.number().int().positive(),
			}),
		)
		.output(WorkItemSchema),

	restoreWithdrawnProposal: oc
		.route({
			method: "POST",
			path: "/{id}/restore-withdrawn-proposal",
			summary: "Restore a creator-withdrawn proposal",
			description:
				"Organization owner or admin only. Bring back only a proposal withdrawn by its creator, at its expected version. The withdrawal stays in its history.",
			mcp: {
				tool: "restore_withdrawn_work_proposal",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(
			z.object({
				id: z.uuid(),
				expectedWorkItemVersion: z.number().int().positive(),
			}),
		)
		.output(WorkItemSchema),

	decline: oc
		.route({
			method: "POST",
			path: "/{id}/decline",
			summary: "Decline a proposed Work Item",
		})
		.route({
			mcp: {
				tool: "decline_work_item",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(
			z.object({
				id: z.uuid(),
				reason: z
					.string()
					.trim()
					.min(1)
					.max(2000)
					.describe("Why this proposal will not be done."),
			}),
		)
		.output(WorkItemSchema),

	getProposalVerdict: oc
		.route({
			method: "GET",
			path: "/{id}/proposal-verdict",
			summary:
				"Read the automatic proposal verdict for a Work Item and whether its owner may still reverse it",
		})
		.route({
			mcp: {
				tool: "get_work_proposal_verdict",
				kind: "read",
				scope: "mcp:work.read",
			},
		})
		.input(z.object({ id: z.uuid() }))
		.output(WorkProposalVerdictStateSchema.nullable()),

	reverseProposalVerdict: oc
		.route({
			method: "POST",
			path: "/{id}/reverse-proposal-verdict",
			summary:
				"Record an owner correction of an automatic proposal verdict; unfinished Work returns to human triage",
		})
		.route({
			mcp: {
				tool: "reverse_work_proposal_verdict",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(
			z.object({
				id: z.uuid(),
				expectedWorkItemVersion: z.number().int().positive(),
				reason: z.string().trim().min(1).max(2000),
			}),
		)
		.output(WorkItemSchema),

	markDuplicate: oc
		.route({
			method: "POST",
			path: "/{id}/duplicate",
			summary: "Close a proposed Work Item as a duplicate of another",
		})
		.route({
			mcp: {
				tool: "mark_work_item_duplicate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(
			z.object({
				id: z.uuid(),
				duplicateOfWorkItemId: z
					.uuid()
					.describe("The Work Item that already covers this proposal."),
				reason: z.string().trim().min(1).max(2000).optional(),
			}),
		)
		.output(WorkItemSchema),

	snooze: oc
		.route({
			method: "POST",
			path: "/{id}/snooze",
			summary: "Snooze a proposed Work Item out of triage",
		})
		.route({
			mcp: { tool: "snooze_work_item", kind: "write", scope: "mcp:work.write" },
		})
		.input(
			z.object({
				id: z.uuid(),
				until: z.iso
					.datetime({ offset: true })
					.nullable()
					.describe(
						"When the proposal returns to its triage queue. Null wakes it now.",
					),
			}),
		)
		.output(WorkItemSchema),

	listTaskTedis: oc
		.route({
			method: "GET",
			path: "/task-tedis",
			summary: "List the tedis you may give a task to",
			description:
				"Returns the organization's active tedis and your own personal ones, and the one that does a task assigned to plain 'tedi' when you accept it. To choose another, set executorReference to { type: 'tedi', id: '<tedi id>' } when you create the task or before it is accepted.",
			mcp: { tool: "list_task_tedis", kind: "read", scope: "mcp:work.read" },
		})
		.output(TaskTedisSchema),

	listTriage: oc
		.route({
			method: "GET",
			path: "/triage",
			summary: "List Work Items in triage",
		})
		.route({
			mcp: { tool: "list_work_triage", kind: "read", scope: "mcp:work.read" },
		})
		.input(
			z
				.object({
					projectId: z
						.uuid()
						.optional()
						.describe(
							"A project's triage queue. Omit for the organization queue: proposals that have no project yet.",
						),
				})
				.extend(PaginationSchema.shape)
				.strict()
				.optional(),
		)
		.output(
			z.object({
				data: z.array(WorkItemSchema),
				pagination: PaginationMetaSchema,
				queues: z
					.array(
						z.object({
							projectId: z.uuid().nullable(),
							count: z.number().int().nonnegative(),
						}),
					)
					.describe(
						"Waiting proposals per project; a null project is the organization queue.",
					),
				snoozed: z
					.number()
					.int()
					.nonnegative()
					.describe("Proposals snoozed out of every queue."),
				routingProjects: z
					.array(
						z.object({
							id: z.uuid(),
							name: z.string(),
							executors: z.array(z.string()),
						}),
					)
					.optional()
					.describe(
						"Projects accepting routine proposals from the calling tedi, and their permitted executors.",
					),
			}),
		),
};

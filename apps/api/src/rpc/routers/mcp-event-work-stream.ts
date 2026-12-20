import {
	getLatestWorkApprovalPosition,
	listRequestedWorkApprovalEvents,
} from "@tedix/db/queries/work-items/approval-event-feed";
import {
	getWorkEventHeadSequence,
	listWorkLifecycleEvents,
	readWorkStateChanges,
} from "@tedix/db/queries/work-items/events";
import {
	getLatestWorkInteractionResponsePosition,
	listWorkInteractionResponseEvents,
	getLatestWorkInteractionPosition,
	listRequestedWorkInteractionEvents,
} from "@tedix/db/queries/work-items/interaction-event-feed";
import {
	getLatestWorkCommentPosition,
	listWorkCommentEvents,
} from "@tedix/db/queries/work-items/comments";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { requireOrgId } from "../org-scope";
import { getRequestOrganizationMembership } from "../org-membership";
import { createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { authenticatedOs, messagingReadOs } from "./mcp-event-authorization";
import { EMPTY_POSITION, readPage } from "./mcp-event-cursor";

const workReadOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each feed is scoped to the verified organization, like the Work board list",
		},
		"mcp:work.read",
	),
);
export const pollWorkStateChangesProcedure =
	workReadOs.pollWorkStateChanges.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context, "MCP events");
		return readWorkStateChanges(context.db, {
			...input,
			orgId,
			excludeProjectId: await excludedAgentReviewProjectId(context, orgId),
		});
	});

export const pollWorkLifecycleEventsProcedure =
	workReadOs.pollWorkLifecycleEvents.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context, "MCP events");
		if (input.afterSequence == null)
			return {
				events: [],
				afterSequence: await getWorkEventHeadSequence(context.db, orgId),
				hasMore: false,
			};
		const afterSequence = input.afterSequence;
		const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
		const { page, last, hasMore } = await readPage(input.limit, (limit) =>
			listWorkLifecycleEvents(context.db, {
				orgId,
				excludeProjectId,
				kind: input.kind,
				afterSequence,
				workItemId: input.workItemId,
				executorId: input.kind === "assigned" ? input.executorId : undefined,
				limit,
			}),
		);
		const assigned = input.kind === "assigned";
		return {
			events: page.map((row) => ({
				// One ledger row can be both created and assigned: ids differ by kind.
				eventId: `evt_work_${input.kind}_${row.id}`,
				timestamp: row.occurredAt,
				data: {
					organization_id: orgId,
					work_item_id: row.workItemId,
					actor_type: row.actorType,
					actor_id: row.actorId,
					disposition:
						row.eventType === "work.completed"
							? ("completed" as const)
							: row.eventType === "work.cancelled"
								? ("cancelled" as const)
								: null,
					executor_type: assigned ? row.executorType : null,
					executor_id: assigned ? row.executorId : null,
					previous_executor_type: assigned ? row.previousExecutorType : null,
					previous_executor_id: assigned ? row.previousExecutorId : null,
				},
			})),
			afterSequence: last?.sequence ?? input.afterSequence,
			hasMore,
		};
	});

export const pollWorkApprovalRequestsProcedure =
	workReadOs.pollWorkApprovalRequests.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context, "MCP events");
		const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
		if (input.after == null)
			return {
				events: [],
				after:
					(await getLatestWorkApprovalPosition(
						context.db,
						orgId,
						excludeProjectId,
					)) ?? EMPTY_POSITION,
				hasMore: false,
			};
		const after = input.after;
		const { page, last, hasMore } = await readPage(input.limit, (limit) =>
			listRequestedWorkApprovalEvents(context.db, {
				orgId,
				excludeProjectId,
				after,
				workItemId: input.workItemId,
				approverId: input.approverId,
				limit,
			}),
		);
		return {
			events: page.map((row) => ({
				eventId: `evt_approval_${row.id}`,
				timestamp: row.createdAt,
				data: {
					organization_id: orgId,
					work_item_id: row.workItemId,
					approval_id: row.id,
					action: row.action,
					authority_key: row.authorityKey,
					approver_type: row.approverType,
					approver_id: row.approverId,
					expires_at: row.expiresAt,
				},
			})),
			after: last ? { at: last.createdAt, id: last.id } : input.after,
			hasMore,
		};
	});

export const pollWorkCommentsProcedure = workReadOs.pollWorkComments.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context, "MCP events");
		const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
		if (input.after == null)
			return {
				events: [],
				after:
					(await getLatestWorkCommentPosition(
						context.db,
						orgId,
						excludeProjectId,
					)) ?? EMPTY_POSITION,
				hasMore: false,
			};
		const after = input.after;
		const { page, last, hasMore } = await readPage(input.limit, (limit) =>
			listWorkCommentEvents(context.db, {
				orgId,
				excludeProjectId,
				after,
				workItemId: input.workItemId,
				authorType: input.authorType,
				limit,
			}),
		);
		return {
			events: page.map((row) => ({
				eventId: `evt_comment_${row.id}`,
				timestamp: row.createdAt,
				data: {
					organization_id: orgId,
					work_item_id: row.workItemId,
					comment_id: row.id,
					author_type: row.authorType,
					author_id: row.authorId,
				},
			})),
			after: last ? { at: last.createdAt, id: last.id } : input.after,
			hasMore,
		};
	},
);

export const pollWorkInteractionRequestsProcedure =
	workReadOs.pollWorkInteractionRequests.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context, "MCP events");
		const recipient = input.laneRequestsOnly
			? await getRequestOrganizationMembership(
					context,
					orgId,
					context.descopeUserId ?? context.user?.sub ?? "",
				)
			: undefined;
		if (
			input.laneRequestsOnly &&
			(recipient?.status !== "active" || !recipient.userId)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Lane delivery requires an active member",
			);
		const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
		if (input.after == null)
			return {
				events: [],
				after:
					(await getLatestWorkInteractionPosition(
						context.db,
						orgId,
						excludeProjectId,
					)) ?? EMPTY_POSITION,
				hasMore: false,
			};
		const after = input.after;
		const { page, last, hasMore } = await readPage(input.limit, (limit) =>
			listRequestedWorkInteractionEvents(context.db, {
				orgId,
				excludeProjectId,
				after,
				workItemId: input.workItemId,
				targetId: recipient?.userId ?? input.targetId,
				laneRequestsOnly: input.laneRequestsOnly,
				kind: input.kind,
				limit,
			}),
		);
		return {
			events: page.map((row) => ({
				eventId: `evt_interaction_${row.id}`,
				timestamp: row.createdAt,
				data: {
					organization_id: orgId,
					request_id: row.id,
					work_item_id: row.workItemId,
					project_id: row.projectId,
					kind: row.kind,
					target_type: row.targetType,
					target_id: row.targetId,
					creator_type: row.creatorType,
					due_at: row.dueAt,
				},
			})),
			after: last ? { at: last.createdAt, id: last.id } : input.after,
			hasMore,
		};
	});

export const pollWorkInteractionResponsesProcedure =
	messagingReadOs.pollWorkInteractionResponses.handler(
		async ({ input, context }) => {
			const orgId = requireOrgId(context, "MCP events");
			if (input.after == null)
				return {
					events: [],
					after:
						(await getLatestWorkInteractionResponsePosition(
							context.db,
							orgId,
						)) ?? EMPTY_POSITION,
					hasMore: false,
				};
			const after = input.after;
			const { page, last, hasMore } = await readPage(input.limit, (limit) =>
				listWorkInteractionResponseEvents(context.db, {
					orgId,
					after,
					requestId: input.requestId,
					workItemId: input.workItemId,
					responderType: input.responderType,
					limit,
				}),
			);
			return {
				events: page.map((row) => ({
					eventId: `evt_interaction_response_${row.id}`,
					timestamp: row.respondedAt,
					data: {
						organization_id: orgId,
						request_id: row.interactionId,
						response_id: row.id,
					},
				})),
				after: last ? { at: last.respondedAt, id: last.id } : input.after,
				hasMore,
			};
		},
	);

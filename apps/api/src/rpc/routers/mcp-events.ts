/**
 * Org-scoped ledger feeds behind the MCP Worker's SEP-3415 `events/poll`.
 *
 * These read the canonical ledgers (work_events, work_approval_proposals,
 * skill_runs) instead of a second event queue, so a poll cursor survives
 * deploys and replays exactly what committed. Every read is bound to the
 * credential's organization; payloads carry identifiers and enums only.
 */
import { implement, ORPCError } from "@orpc/server";
import { pollHomeRunFinished } from "../../services/home-run-finished";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { mcpEventsContract } from "@tedix/api-contract/contracts/mcp-events";
import {
	MACHINE_COMMAND_START,
	McpWebhookEventNameSchema,
	UpstreamProviderEventDataSchema,
} from "@tedix/api-contract/schemas/mcp-events";
import { MACHINE_REQUEST_BUSY } from "@tedix/api-contract/schemas/workspace-machine";
import {
	claimDueMcpEventSubscriptions,
	deleteMcpEventSubscription,
	getMcpEventSubscription,
	recordMcpEventDelivery,
	upsertMcpEventSubscription,
} from "@tedix/db/queries/mcp-event-subscriptions";
import {
	getLatestFailedSkillRunPosition,
	listFailedSkillRunEvents,
} from "@tedix/db/queries/skill-runs/reports";
import {
	getLatestWorkApprovalPosition,
	listRequestedWorkApprovalEvents,
} from "@tedix/db/queries/work-items/approval-reads";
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
import {
	getLatestUpstreamProviderEventPosition,
	listMcpProviderEventSubscriptions,
	listUpstreamProviderEventDeliveries,
} from "@tedix/db/queries/provider-events";
import { requireOrgId } from "../org-scope";
import { getRequestOrganizationMembership } from "../org-membership";
import { enforceConnectionConsumerGrants } from "./connections/consumer-grant-resolution";
import {
	AUTHZ,
	hasTedisReadAuthorization,
	withAuthorization,
} from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth, withServiceAuth } from "../orpc-forwarded-identity";

const eventsOs = implement(mcpEventsContract).$context<BaseContext>();
const authenticatedOs = eventsOs.use(withAuth);
const workReadOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each feed is scoped to the verified organization, like the Work board list",
		},
		"mcp:work.read",
	),
);
const interactionReadOs = authenticatedOs.use(AUTHZ.messagingRead);
const skillReadOs = authenticatedOs.use(AUTHZ.tedisRead);

const EMPTY_POSITION = { at: "", id: "" };

/** Fetches one row past `limit` so `hasMore` is known without a count query. */
async function readPage<T>(
	limit: number,
	list: (fetchLimit: number) => Promise<T[]>,
) {
	const rows = await list(limit + 1);
	const page = rows.slice(0, limit);
	return { page, last: page.at(-1), hasMore: rows.length > limit };
}

const pollWorkStateChangesProcedure = workReadOs.pollWorkStateChanges.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context, "MCP events");
		return readWorkStateChanges(context.db, {
			...input,
			orgId,
			excludeProjectId: await excludedAgentReviewProjectId(context, orgId),
		});
	},
);

const pollWorkLifecycleEventsProcedure =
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

const pollWorkApprovalRequestsProcedure =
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

const pollWorkCommentsProcedure = workReadOs.pollWorkComments.handler(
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

const pollWorkInteractionRequestsProcedure =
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

const pollWorkInteractionResponsesProcedure =
	interactionReadOs.pollWorkInteractionResponses.handler(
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

const pollFailedSkillRunsProcedure = skillReadOs.pollFailedSkillRuns.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context, "MCP events");
		if (input.after == null)
			return {
				events: [],
				after:
					(await getLatestFailedSkillRunPosition(context.db, organizationId)) ??
					EMPTY_POSITION,
				hasMore: false,
			};
		const after = input.after;
		const { page, last, hasMore } = await readPage(input.limit, (limit) =>
			listFailedSkillRunEvents(context.db, {
				organizationId,
				after,
				tediId: input.tediId,
				skillId: input.skillId,
				limit,
			}),
		);
		return {
			events: page.map((row) => ({
				// A restarted run fails under a new execution epoch: a new event.
				eventId: `evt_skillrun_${row.id}_${row.executionEpoch}`,
				timestamp: row.completedAt,
				data: {
					organization_id: organizationId,
					run_id: row.id,
					skill_id: row.skillId,
					tedi_id: row.tediId,
					work_item_id: row.workItemId ?? null,
					error_class: row.errorClass,
				},
			})),
			after: last ? { at: last.completedAt, id: last.id } : input.after,
			hasMore,
		};
	},
);

/**
 * Upstream provider events re-exposed to the gateway: `mcp:apps.read` gates the
 * feed, and the user plane is handler-owned because visibility is the verified
 * organization plus each connection's consumer grants.
 */
const upstreamReadOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each upstream event type is scoped to the verified organization and filtered by the connection's consumer grants",
		},
		"mcp:apps.read",
	),
);

/**
 * The org's live `mcp_events` subscriptions this caller may consume. The same
 * grant evaluation that gates connection execution runs here on every list and
 * every poll, so a revoked grant stops delivery at once.
 */
async function grantedUpstreamSubscriptions(
	context: BaseContext,
	organizationId: string,
	filters?: { eventName?: string; subscriptionId?: string },
) {
	const rows = await listMcpProviderEventSubscriptions(
		context.db,
		organizationId,
		filters,
	);
	const granted: typeof rows = [];
	for (const row of rows) {
		// A personal subscription with no recorded owner cannot be grant-checked.
		if (row.connectionScope === "user" && !row.personalOwnerUserId) continue;
		try {
			await enforceConnectionConsumerGrants(context, {
				organizationId,
				providerId: row.providerId,
				connectionInstanceId: row.connectionInstanceId ?? undefined,
				personalUserId:
					row.connectionScope === "user"
						? (row.personalOwnerUserId ?? undefined)
						: undefined,
			});
			granted.push(row);
		} catch (error) {
			if (error instanceof ORPCError && error.code === "FORBIDDEN") continue;
			throw error;
		}
	}
	return granted;
}

const listUpstreamProviderEventsProcedure =
	upstreamReadOs.listUpstreamProviderEvents.handler(async ({ context }) => {
		const orgId = requireOrgId(context, "Upstream provider events");
		const subs = await grantedUpstreamSubscriptions(context, orgId);
		const byName = new Map<
			string,
			{ name: string; appId: string | null; subscriptionId: string }
		>();
		for (const row of subs) {
			if (byName.has(row.resourceKey)) continue;
			byName.set(row.resourceKey, {
				name: row.resourceKey,
				appId: row.mcpAppId,
				subscriptionId: row.id,
			});
		}
		return { events: [...byName.values()] };
	});

const pollUpstreamProviderEventsProcedure =
	upstreamReadOs.pollUpstreamProviderEvents.handler(
		async ({ input, context }) => {
			const orgId = requireOrgId(context, "Upstream provider events");
			const { eventName, subscriptionId } = input;
			const subs = await grantedUpstreamSubscriptions(context, orgId, {
				eventName,
				subscriptionId,
			});
			// Treat inaccessible subscriptions as missing so IDs cannot reveal them.
			if (subscriptionId !== undefined && subs.length === 0)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Upstream provider event subscription not found",
				);
			const subscriptionIds = subs.map((row) => row.id);
			if (input.after == null)
				return {
					events: [],
					after:
						(await getLatestUpstreamProviderEventPosition(
							context.db,
							orgId,
							subscriptionIds,
						)) ?? EMPTY_POSITION,
					hasMore: false,
				};
			const after = input.after;
			const { page, last, hasMore } = await readPage(input.limit, (limit) =>
				listUpstreamProviderEventDeliveries(context.db, {
					organizationId: orgId,
					subscriptionIds,
					after,
					limit,
				}),
			);
			const subscriptionById = new Map(subs.map((row) => [row.id, row]));
			return {
				events: page.map((row) => {
					const parsed = UpstreamProviderEventDataSchema.safeParse(row.payload);
					const sub = subscriptionById.get(row.subscriptionId);
					return {
						eventId: `evt_upstream_${row.id}`,
						timestamp: row.createdAt,
						data: parsed.success
							? parsed.data
							: {
									trust: "untrusted" as const,
									source: "mcp_events",
									appId: sub?.mcpAppId ?? null,
									eventName: sub?.resourceKey ?? "",
									eventId: row.id,
									timestamp: null,
									notice:
										"This upstream event payload could not be read and is untrusted data.",
									content: "",
									truncated: false,
								},
					};
				}),
				after: last ? { at: last.createdAt, id: last.id } : input.after,
				hasMore,
			};
		},
	);

/**
 * Webhook leases are owned by one human subject in one organization. Only the
 * MCP edge's forwarded user call may write them: it has already validated the
 * bearer, consent, organization selection and the event's read scope, and it
 * revalidates all of them before every delivery.
 */
const subscriptionOwnerOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"A webhook lease is keyed to the forwarded caller's own subject and verified organization",
		},
		"mcp:work.read",
	),
);

function subscriptionOwner(context: BaseContext): {
	organizationId: string;
	ownerSubject: string;
} {
	const organizationId = requireOrgId(context, "MCP event subscriptions");
	const ownerSubject = context.user?.sub;
	if (context.authType !== "user" || typeof ownerSubject !== "string")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A human caller owns event subscriptions",
		);
	return { organizationId, ownerSubject };
}

const upsertWebhookSubscriptionProcedure =
	subscriptionOwnerOs.upsertWebhookSubscription.handler(
		async ({ input, context }) => {
			const owner = subscriptionOwner(context);
			if (
				input.eventName === "skill.run.failed" &&
				!hasTedisReadAuthorization(context)
			)
				throw createError(ErrorCodes.FORBIDDEN, "Skill run read required");
			if (input.arguments.organization_id !== owner.organizationId)
				throw createError(ErrorCodes.FORBIDDEN, "Organization mismatch");
			const now = new Date().toISOString();
			const existing = input.keepCursor
				? await getMcpEventSubscription(context.db, {
						id: input.id,
						organizationId: owner.organizationId,
						ownerSubject: owner.ownerSubject,
					})
				: null;
			// A healthy renewal keeps its position so no event is skipped; an
			// unhealthy lease restarts from the position the edge supplied.
			const cursor =
				existing && existing.status === "active"
					? existing.cursor
					: input.cursor;
			const row = await upsertMcpEventSubscription(context.db, {
				id: input.id,
				...owner,
				mcpUrl: input.mcpUrl,
				eventName: input.eventName,
				arguments: input.arguments,
				callbackUrl: input.callbackUrl,
				sealedCredential: input.sealedCredential,
				cursor,
				expiresAt: new Date(input.expiresAt).toISOString(),
				now,
			});
			if (!row)
				throw createError(
					ErrorCodes.TOO_MANY_REQUESTS,
					"Event subscription limit reached",
				);
			return { id: input.id, cursor: row.cursor, expiresAt: row.expiresAt };
		},
	);

const deleteWebhookSubscriptionProcedure =
	subscriptionOwnerOs.deleteWebhookSubscription.handler(
		async ({ input, context }) => ({
			deleted: await deleteMcpEventSubscription(context.db, {
				id: input.id,
				...subscriptionOwner(context),
			}),
		}),
	);

/** The deliverer is the MCP Worker itself, never a forwarded caller. */
function assertDelivererCall(context: BaseContext): void {
	if (
		context.headers.get("X-Tedix-Caller-Type") ||
		context.headers.get("X-Forwarded-Authorization")
	)
		throw createError(ErrorCodes.FORBIDDEN, "Service deliverer only");
}

const claimDueWebhookSubscriptionsProcedure =
	eventsOs.claimDueWebhookSubscriptions
		.use(withServiceAuth)
		.handler(async ({ input, context }) => {
			assertDelivererCall(context);
			const now = Date.now();
			const rows = await claimDueMcpEventSubscriptions(context.db, {
				now: new Date(now).toISOString(),
				leaseUntil: new Date(now + input.leaseMs).toISOString(),
				limit: input.limit,
			});
			return {
				subscriptions: rows.flatMap((row) => {
					const eventName = McpWebhookEventNameSchema.safeParse(row.eventName);
					if (!eventName.success || !row.claimToken) return [];
					return [
						{
							id: row.id,
							claimToken: row.claimToken,
							organizationId: row.organizationId,
							ownerSubject: row.ownerSubject,
							mcpUrl: row.mcpUrl,
							eventName: eventName.data,
							arguments: row.arguments,
							callbackUrl: row.callbackUrl,
							sealedCredential: row.sealedCredential,
							cursor: row.cursor,
							consecutiveFailures: row.consecutiveFailures,
							rateWindowStartedAt: row.rateWindowStartedAt,
							rateWindowCount: row.rateWindowCount,
							expiresAt: row.expiresAt,
						},
					];
				}),
			};
		});

const recordWebhookDeliveryProcedure = eventsOs.recordWebhookDelivery
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		assertDelivererCall(context);
		return {
			recorded: await recordMcpEventDelivery(context.db, {
				...input,
				now: new Date().toISOString(),
			}),
		};
	});

export const mcpEventsContractRouter = eventsOs.router({
	pollMachineCommandEnded: interactionReadOs.pollMachineCommandEnded.handler(
		async ({ context, input }) => {
			const organizationId = requireOrgId(context, "Machine command events");
			const userId = context.user?.sub;
			if (
				!userId ||
				context.authType !== "user" ||
				context.tediId ||
				context.browserAgentSeat
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Workspace chat access is required",
				);
			const { after, ...origin } = input;
			const { useWorkspaceMachine } =
				await import("../../services/workspace-machine");
			const result = await useWorkspaceMachine(context.env, {
				...origin,
				organizationId,
				userId,
				op: "pollCommandEnded",
			});
			if (result.status !== "commandEvent") {
				if (
					result.status === "refused" &&
					result.message === MACHINE_REQUEST_BUSY
				)
					throw new ORPCError("SERVICE_UNAVAILABLE");
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Machine command not found for this conversation",
				);
			}
			const event = result.terminal?.event;
			const position = event
				? { at: event.timestamp, id: event.eventId }
				: MACHINE_COMMAND_START;
			if (
				after &&
				(after.at || after.id) &&
				(after.id !== position.id || after.at !== position.at)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Invalid machine command cursor",
				);
			return {
				events: event && after !== null && !after.id ? [event] : [],
				after: position,
				hasMore: false as const,
			};
		},
	),
	pollHomeRunFinished: authenticatedOs.pollHomeRunFinished
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Each run requires canonical conversation-grant visibility",
				},
				"mcp:messaging.read",
			),
		)
		.handler(({ context, input }) =>
			pollHomeRunFinished(
				context,
				input,
				requireOrgId(context, "Home run events"),
			),
		),
	pollWorkStateChanges: pollWorkStateChangesProcedure,
	pollWorkLifecycleEvents: pollWorkLifecycleEventsProcedure,
	pollWorkApprovalRequests: pollWorkApprovalRequestsProcedure,
	pollWorkComments: pollWorkCommentsProcedure,
	pollWorkInteractionRequests: pollWorkInteractionRequestsProcedure,
	pollWorkInteractionResponses: pollWorkInteractionResponsesProcedure,
	pollFailedSkillRuns: pollFailedSkillRunsProcedure,
	listUpstreamProviderEvents: listUpstreamProviderEventsProcedure,
	pollUpstreamProviderEvents: pollUpstreamProviderEventsProcedure,
	upsertWebhookSubscription: upsertWebhookSubscriptionProcedure,
	deleteWebhookSubscription: deleteWebhookSubscriptionProcedure,
	claimDueWebhookSubscriptions: claimDueWebhookSubscriptionsProcedure,
	recordWebhookDelivery: recordWebhookDeliveryProcedure,
});

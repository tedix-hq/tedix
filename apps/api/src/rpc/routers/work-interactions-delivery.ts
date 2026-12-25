import {
	listUndeliveredWorkInteractionResponses,
	recordWorkInteractionDeliveries,
} from "@tedix/db/queries/work-items/interaction-deliveries";
import {
	getWorkInteraction,
	getWorkInteractions,
} from "@tedix/db/queries/work-items/interaction-reads";
import { recordAutoReplyDelivery } from "@tedix/db/queries/work-items/reply-draft-writes";
import { publishMcpInteractionResponse } from "../../lib/mcp-subscription-events";
import { recheckDecisionAction } from "../../services/decision-action-recheck";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import {
	readOs,
	requestOutput,
	responseOutput,
	rethrowInteractionError,
	writeOs,
} from "./work-interactions-shared";
import { verifiedActiveWorkActor } from "./work-items-principal";

/** Questions expire after a day; older answers are not worth delivering. */
const UNDELIVERED_WINDOW_MS = 24 * 60 * 60 * 1000;

export const listUndeliveredProcedure = readOs.listUndelivered.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		const observedAt = new Date().toISOString();
		const rows = await listUndeliveredWorkInteractionResponses(context.db, {
			orgId,
			actor: { type: caller.type, id: caller.id },
			respondedAfter:
				input.respondedAfter ??
				new Date(Date.now() - UNDELIVERED_WINDOW_MS).toISOString(),
			interactionId: input.requestId,
			sessionId: input.sessionId,
			host: input.host,
			limit: input.limit,
		});
		const requests = new Map(
			(
				await getWorkInteractions(context.db, {
					orgId,
					interactionIds: rows.map((row) => row.interactionId),
				})
			).map((request) => [request.id, request]),
		);
		for (const row of rows) {
			const request = requests.get(row.interactionId);
			const changed =
				request &&
				(await recheckDecisionAction(context.db, request, observedAt));
			if (!changed) continue;
			// A replacement belongs to the person asked. The change description
			// can also contain a card ID addressed to that person.
			const detail =
				changed.requestId &&
				(caller.type !== "user" || caller.id !== request?.targetId)
					? "The facts behind the decision have changed."
					: changed.change;
			row.body = `Do not act on the earlier answer. ${detail}`;
		}
		return {
			data: rows.flatMap((row) =>
				row.sessionId
					? [
							{
								responseId: row.responseId,
								requestId: row.interactionId,
								subject: row.subject,
								body: row.body,
								respondedAt: row.respondedAt,
								sessionId: row.sessionId,
								host: row.host,
								workItemId: row.workItemId,
								projectId: row.projectId,
							},
						]
					: [],
			),
			observedAt,
		};
	},
);

export const ackDeliveryProcedure = writeOs.ackDelivery.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		if (input.via !== "handoff" && (input.handoffTo || input.handoffRef))
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"handoffTo and handoffRef are only valid with via=handoff",
			);
		const rows = await recordWorkInteractionDeliveries(context.db, {
			orgId,
			actor: { type: caller.type, id: caller.id },
			responseIds: input.responseIds,
			via: input.via,
			acknowledged: input.acknowledged,
			handoffTo: input.handoffTo,
			handoffRef: input.handoffRef,
			now: new Date().toISOString(),
		});
		return {
			data: rows.map((row) => ({
				responseId: row.responseId,
				requestId: row.interactionId,
				deliveredAt: row.deliveredAt,
				via: row.deliveredVia,
				acknowledgedAt: row.acknowledgedAt,
			})),
		};
	},
);

export const recordDraftDeliveryProcedure = writeOs.recordDraftDelivery.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		try {
			const recorded = await recordAutoReplyDelivery(context.db, {
				orgId,
				interactionId: input.requestId,
				draftId: input.draftId,
				actor: { type: caller.type, id: caller.id },
				via: input.via,
				responseId: crypto.randomUUID(),
				now: new Date().toISOString(),
			});
			const request = await getWorkInteraction(context.db, {
				orgId,
				interactionId: input.requestId,
			});
			if (!request)
				throw createError(ErrorCodes.NOT_FOUND, "Work interaction not found");
			if (recorded.created)
				await publishMcpInteractionResponse(context.env, {
					organizationId: orgId,
					requestId: request.id,
					responseId: recorded.response.id,
					respondedAt: recorded.response.respondedAt,
				});
			return {
				request: requestOutput(request),
				response: responseOutput(recorded.response),
				deliveredAt: recorded.deliveredAt,
				via: recorded.deliveredVia,
				created: recorded.created,
			};
		} catch (error) {
			rethrowInteractionError(error);
		}
	},
);

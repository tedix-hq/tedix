import type { RespondToWorkInteractionInputSchema } from "@tedix/api-contract/schemas/work-interactions";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import {
	isPlainCoordinationRequest,
	replyToCoordinationRequest,
} from "@tedix/db/queries/work-items/coordination-replies";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { outboundInteractionOverlays } from "@tedix/db/queries/work-items/outbound-overlays";
import { listWorkInteractionResponses } from "@tedix/db/queries/work-items/interaction-response-reads";
import type * as z from "zod";
import { requireOrgId } from "../org-scope";
import {
	type BaseContext,
	createError,
	createReasonedError,
	ErrorCodes,
} from "../orpc";
import { isPersonInTedix } from "../orpc-authorization";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { askAfterPrerequisiteEnded } from "../../services/ended-prerequisite-questions";
import {
	acceptInteractionHandoff,
	deliverInteractionResponse,
	validateInteractionResolution,
} from "./work-interaction-response-helpers";
import {
	writeOs,
	rethrowInteractionError,
	requestOutput,
	responseOutput,
} from "./work-interactions-shared";

export const respondProcedure = writeOs.respond.handler(({ input, context }) =>
	saveInteractionResponse(input, context, {
		answeredInTedixOs: isPersonInTedix(context),
	}),
);

/**
 * `answeredInTedixOs` is for the signed-in request itself to state. A caller
 * that builds a person's context for them, such as a workspace chat, passes
 * the answer on and leaves it out.
 */
export async function saveInteractionResponse(
	input: z.infer<typeof RespondToWorkInteractionInputSchema>,
	context: BaseContext,
	{ answeredInTedixOs = false }: { answeredInTedixOs?: boolean } = {},
) {
	const orgId = requireOrgId(context);
	const actor = await verifiedActiveWorkActor(context, orgId);
	// Only the approved kernel execution forwards this authority on the trusted
	// MCP binding. Other Work writes still act as their authenticated principal.
	const approvingUserId =
		context.authType === "service-binding" && actor.type === "tedi"
			? context.headers.get("X-Tedix-Approved-Work-Responder")
			: null;
	let responder = actor;
	let startContext = context;
	if (approvingUserId) {
		const member = await getMemberByUserId(context.db, orgId, approvingUserId);
		if (member?.status !== "active" || !member.userId || !member.descopeUserId)
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"approved_responder_inactive",
				"Approved Work responder must be an active organization user",
			);
		responder = { type: "user", id: member.userId };
		// The trusted approval delegates this start to the member, not the chat
		// tedi. Carry only their verified identity and current membership grants;
		// no token claims or machine headers survive into the nested procedures.
		startContext = {
			env: context.env,
			db: context.db,
			url: context.url,
			headers: new Headers(),
			rateLimiter: context.rateLimiter,
			waitUntil: context.waitUntil,
			organizationId: orgId,
			authType: "user",
			user: { sub: member.descopeUserId } as NonNullable<BaseContext["user"]>,
			userId: member.userId,
			userRole: member.role,
			userPermissionOverrides: member.customPermissions ?? [],
			organizationMembership: { ...member, subject: member.descopeUserId },
		};
	}
	try {
		// Resolve canonical Work before delegation or decision effects run.
		const [outbound] = await outboundInteractionOverlays(context.db, orgId, [
			input.requestId,
		]);
		if (outbound) {
			if (context.authType !== "user" || actor.type !== "user")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Use the Outbound card to decide this draft; an answer passed on for another person cannot decide or send it.",
				);
			if (outbound.record.outbound.ownerUserId !== actor.id)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"This Outbound card is addressed to another person",
				);
			const outboundRequest = await getWorkInteraction(context.db, {
				orgId,
				interactionId: input.requestId,
			});
			const expectedKind =
				outboundRequest?.kind === "input"
					? "input_provided"
					: outboundRequest?.kind === "question"
						? "answer"
						: null;
			if (
				!input.resolvesRequest ||
				input.responseKind !== expectedKind ||
				input.metadata.decisionChoice !== "reject" ||
				input.responseId
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Use the Outbound card to review or approve this draft. Only rejection can be answered here; nothing was changed or sent.",
				);
			const { actOnOutboundDraft } = await import("./work-outbound-decision");
			await actOnOutboundDraft(
				context,
				{
					workItemId: outbound.workItemId,
					expectedVersion: outbound.record.version,
					action: "reject",
					feedback: input.body,
				},
				input.expectedRequestVersion,
			);
			const request = await getWorkInteraction(context.db, {
				orgId,
				interactionId: input.requestId,
			});
			const responses = await listWorkInteractionResponses(context.db, {
				orgId,
				interactionId: input.requestId,
				resolvedRequestVersion: input.expectedRequestVersion + 1,
				limit: 1,
			});
			const response = responses.find(
				(row) =>
					row.resolvedRequestVersion === input.expectedRequestVersion + 1 &&
					row.metadata.action === "reject",
			);
			if (!request || !response)
				throw createError(
					ErrorCodes.CONFLICT,
					"Reload the Outbound card to see the rejection",
				);
			return {
				request: requestOutput(request),
				response: responseOutput(response),
			};
		}
		const plainUpdate =
			responder.type === "user" &&
			input.responseKind === "coordination_update" &&
			input.metadata.delivery === "none" &&
			Object.keys(input.metadata).length === 1 &&
			!input.artifactRef &&
			!input.artifactVersion &&
			!input.artifactDigest &&
			!input.reviewedChangesThrough &&
			!approvingUserId;
		const interaction = { orgId, interactionId: input.requestId };
		const plainRequest = plainUpdate
			? await getWorkInteraction(context.db, interaction)
			: null;
		if (plainRequest && isPlainCoordinationRequest(plainRequest)) {
			if (plainRequest.targetId !== responder.id)
				throw createReasonedError(
					ErrorCodes.FORBIDDEN,
					"responder_not_target",
					"Responder is not the request target",
				);
			const response = await replyToCoordinationRequest(context.db, {
				...interaction,
				// Without a client ID the update still saves; only a client that
				// reuses its ID can replay a retry.
				id: input.responseId ?? crypto.randomUUID(),
				expectedVersion: input.expectedRequestVersion,
				responderId: responder.id,
				body: input.body,
				resolvesRequest: input.resolvesRequest,
				now: new Date().toISOString(),
			});
			const request = await getWorkInteraction(context.db, interaction);
			if (!request)
				throw createError(ErrorCodes.NOT_FOUND, "Work interaction not found");
			return {
				request: requestOutput(request),
				response: responseOutput(response),
			};
		}
		if (input.responseId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"responseId is supported only for plain coordination updates with delivery none",
			);
		const { request: initialRequest, expectedVersion } =
			await validateInteractionResolution(context.db, {
				orgId,
				input,
				actor,
				responder,
			});
		const workspaceId = initialRequest?.metadata.recommendationWorkspaceId;
		if (typeof workspaceId === "string") {
			if (actor.type !== "user" || actor.id !== initialRequest?.targetId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only the named reviewer can answer.",
				);
			const { requireWorkspace } = await import("./workspace-guards");
			await requireWorkspace(context, workspaceId);
		}
		let metadata: typeof input.metadata = {
			...(approvingUserId
				? { ...input.metadata, actor: { type: actor.type, id: actor.id } }
				: input.metadata),
			...(input.reviewedChangesThrough
				? { reviewedChangesThrough: input.reviewedChangesThrough }
				: {}),
		};
		let body = input.body;
		if (input.responseKind === "handoff_accepted" && input.resolvesRequest) {
			({ body, metadata } = await acceptInteractionHandoff(context, {
				startContext,
				orgId,
				request: initialRequest,
				responder,
				expectedVersion,
				body,
				metadata,
			}));
		}
		const { executeDecisionCardEffect } =
			await import("../../services/decision-card-effect-execution");
		const decisionResponse = await executeDecisionCardEffect(context, {
			orgId,
			interactionId: input.requestId,
			expectedVersion,
			responder,
			responseKind: input.responseKind,
			body,
			artifactRef: input.artifactRef,
			artifactVersion: input.artifactVersion,
			artifactDigest: input.artifactDigest,
			resolvesRequest: input.resolvesRequest,
			metadata,
		});
		const response = await respondToWorkInteraction(context.db, {
			...decisionResponse,
			id: crypto.randomUUID(),
			now: new Date().toISOString(),
		});
		const request = await getWorkInteraction(context.db, {
			orgId,
			interactionId: input.requestId,
		});
		if (!request)
			throw createError(ErrorCodes.NOT_FOUND, "Work interaction not found");
		await deliverInteractionResponse(context, {
			startContext,
			orgId,
			request,
			response,
			responder,
			answeredInTedixOs,
		});
		// A refused request for help can leave tasks behind it with nothing to do.
		if (
			request.kind === "handoff" &&
			request.metadata.source === "work-run-block" &&
			request.status === "resolved"
		)
			askAfterPrerequisiteEnded(context, orgId);
		return {
			request: requestOutput(request),
			response: responseOutput(response),
		};
	} catch (error) {
		rethrowInteractionError(error);
	}
}

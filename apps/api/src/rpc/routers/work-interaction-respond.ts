import { usesOrganizationStore } from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type { RespondToWorkInteractionInputSchema } from "@tedix/api-contract/schemas/work-interactions";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import type * as z from "zod";
import { organizationInteractionPilot } from "../../services/organization-interactions";
import { requireOrgId } from "../org-scope";
import {
	type BaseContext,
	createError,
	createReasonedError,
	ErrorCodes,
} from "../orpc";
import { verifiedActiveWorkActor } from "./work-items-principal";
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
	saveInteractionResponse(input, context),
);

export async function saveInteractionResponse(
	input: z.infer<typeof RespondToWorkInteractionInputSchema>,
	context: BaseContext,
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
		if (member?.status !== "active" || !member.userId)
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
			dbBookmark: context.dbBookmark,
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
		const pilotCandidate = usesOrganizationStore(context.env, orgId)
			? await getWorkInteraction(context.db, {
					orgId,
					interactionId: input.requestId,
				})
			: null;
		const pilot =
			pilotCandidate &&
			organizationInteractionPilot(context.env, pilotCandidate);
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
		if (pilot && plainUpdate) {
			if (pilotCandidate.targetId !== responder.id)
				throw createReasonedError(
					ErrorCodes.FORBIDDEN,
					"responder_not_target",
					"Responder is not the request target",
				);
			const update = {
				// Without a client ID the update still saves; only a client that
				// reuses its ID can replay a retry.
				id: input.responseId ?? crypto.randomUUID(),
				interactionId: input.requestId,
				expectedVersion: input.expectedRequestVersion,
				responderId: responder.id,
				body: input.body,
				resolvesRequest: input.resolvesRequest,
				now: new Date().toISOString(),
			};
			const result = await pilot
				.organizationInteractionRespond(orgId, update)
				.catch((error: unknown) => {
					if (
						error instanceof Error &&
						/version check|already used/.test(error.message)
					)
						throw createError(ErrorCodes.CONFLICT, error.message);
					throw error;
				});
			return {
				request: requestOutput(result.request),
				response: responseOutput(result.response),
			};
		}
		if (input.responseId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"responseId is supported only for plain organization-store coordination updates with delivery none",
			);
		const { request: initialRequest, expectedVersion } =
			await validateInteractionResolution(context.db, {
				orgId,
				input,
				actor,
				responder,
			});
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
		});
		return {
			request: requestOutput(request),
			response: responseOutput(response),
		};
	} catch (error) {
		rethrowInteractionError(error);
	}
}

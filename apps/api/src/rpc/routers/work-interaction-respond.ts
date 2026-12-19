import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	organizationInteractionPilot,
	organizationInteractionPilotEnabled,
} from "../../services/organization-interactions";
import { answersAsTarget } from "@tedix/db/queries/work-items/approval-actors";
import { claimDelegatedApproval } from "@tedix/db/queries/work-items/delegated-approvals";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { type RespondToWorkInteractionInputSchema } from "@tedix/api-contract/schemas/work-interactions";
import { WorkProposalMetadataSchema } from "@tedix/api-contract/schemas/work-proposals";
import type * as z from "zod";
import {
	decisionSourcesReview,
	DECISION_SOURCE_CHANGED,
} from "@tedix/db/queries/work-items/decision-sources";
import {
	recheckDecisionAction,
	staleDecisionError,
} from "../../services/decision-action-recheck";
import {
	latestCardChangeRequest,
	listCardRevisions,
} from "@tedix/db/queries/work-items/card-revisions";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interactions";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import { expireWorkInteraction } from "@tedix/db/queries/work-items/interaction-expiry";
import { isWorkAttemptCurrentAndLive } from "@tedix/db/queries/work-items/attempt-liveness";
import { NativeProviderApprovalMetadataSchema } from "@tedix/api-contract/schemas/work-attempt-steps";
import { publishMcpInteractionResponse } from "../../lib/mcp-subscriptions";
import { requireOrgId } from "../org-scope";
import {
	type BaseContext,
	createError,
	createReasonedError,
	ErrorCodes,
} from "../orpc";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { recordDecisionLearning } from "./decision-learning";
import { materializeWorkProposal } from "./work-proposal-materialize";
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
		const pilotCandidate = organizationInteractionPilotEnabled(
			context.env,
			orgId,
		)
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
		let initialRequest = input.resolvesRequest
			? await getWorkInteraction(context.db, {
					orgId,
					interactionId: input.requestId,
				})
			: null;
		if (
			initialRequest &&
			responder.type !== "user" &&
			(initialRequest.targetType === "user" ||
				initialRequest.metadata.delegatedApproval) &&
			(await getOrganizationById(context.db, orgId))?.metadata
				?.delegatedApprovals?.enabled === true
		) {
			const claimed = await claimDelegatedApproval(context.db, {
				request: initialRequest,
				actor,
				expectedVersion: input.expectedRequestVersion,
				now: new Date().toISOString(),
				cardAction:
					typeof input.metadata?.cardAction === "string"
						? input.metadata.cardAction
						: "",
			});
			if (!claimed)
				throw createReasonedError(
					ErrorCodes.FORBIDDEN,
					"card_requires_owner",
					"This card requires its owner; no eligible standing delegation applies",
				);
			initialRequest = claimed.request;
			input = { ...input, expectedRequestVersion: claimed.request.version };
		}
		if (input.resolvesRequest) {
			if (
				initialRequest?.status === "open" &&
				initialRequest.metadata.nativeProviderApproval !== undefined
			) {
				const now = new Date().toISOString();
				const parsed = NativeProviderApprovalMetadataSchema.safeParse(
					initialRequest.metadata.nativeProviderApproval,
				);
				const approval = parsed.success ? parsed.data : null;
				const active =
					approval &&
					initialRequest.workItemId === approval.workItemId &&
					approval.expiresAt > now &&
					(await isWorkAttemptCurrentAndLive(context.db, {
						orgId,
						workItemId: approval.workItemId,
						attemptId: approval.attemptId,
						at: now,
					}));
				if (!active) {
					const interactionId = initialRequest.id;
					await expireWorkInteraction(context.db, {
						orgId,
						interactionId,
						expectedVersion: initialRequest.version,
						now,
					}).catch((error: unknown) => {
						console.warn("[work-interaction] dead approval expiry failed", {
							interactionId,
							exception: safeExceptionTopology(error),
						});
					});
					throw createError(
						ErrorCodes.CONFLICT,
						"This approval belonged to an Attempt that is no longer active.",
					);
				}
			}
			const asTarget =
				!!initialRequest &&
				(await answersAsTarget(context.db, orgId, initialRequest, responder));
			if (initialRequest?.status === "open" && asTarget) {
				const changed = await recheckDecisionAction(
					context.db,
					initialRequest,
					undefined,
					input.reviewedChangesThrough,
				);
				if (changed) throw staleDecisionError(changed);
			}
			if (initialRequest && asTarget) {
				const sources = await decisionSourcesReview(
					context.db,
					orgId,
					initialRequest,
					{ reviewedThrough: input.reviewedChangesThrough },
				);
				if (!sources.current)
					throw sources.reviewable
						? staleDecisionError({
								change: DECISION_SOURCE_CHANGED,
								reviewableThrough: sources.reviewable.through,
								note: sources.reviewable.note,
							})
						: createError(ErrorCodes.CONFLICT, DECISION_SOURCE_CHANGED);
			}
			const change = await latestCardChangeRequest(
				context.db,
				orgId,
				input.requestId,
			);
			if (change) {
				const revisions = await listCardRevisions(
					context.db,
					orgId,
					input.requestId,
				);
				if (!revisions.some((revision) => revision.responseId === change.id))
					throw createError(
						ErrorCodes.CONFLICT,
						"Your agent is revising this card. Review the new version before deciding.",
					);
			}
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
			const request = initialRequest;
			if (
				request?.status === "open" &&
				request.kind === "handoff" &&
				request.targetType === "user" &&
				request.targetType === responder.type &&
				request.targetId === responder.id &&
				request.version === input.expectedRequestVersion &&
				(!request.expiresAt || request.expiresAt > new Date().toISOString())
			) {
				const parsed = WorkProposalMetadataSchema.safeParse(request.metadata);
				if (parsed.success) {
					const workItemIds = await materializeWorkProposal(
						context,
						orgId,
						parsed.data.proposal,
					);
					metadata = { ...metadata, workItemIds };
					const start = parsed.data.proposal.start;
					if (start && workItemIds[0]) {
						const { startAcceptedProposal } =
							await import("./work-items/proposal-start");
						const started = await startAcceptedProposal(startContext, {
							orgId,
							workItemId: workItemIds[0],
							start,
							responder,
						});
						metadata = { ...metadata, started };
						body = `${input.body}\n\n${started.summary} ${started.link}`.slice(
							0,
							20_000,
						);
					}
				}
			}
		}
		const { executeDecisionCardEffect } =
			await import("../../services/decision-card-effect-execution");
		const decisionResponse = await executeDecisionCardEffect(context, {
			orgId,
			interactionId: input.requestId,
			expectedVersion: input.expectedRequestVersion,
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
		if (response.responseKind !== "coordination_update") {
			await publishMcpInteractionResponse(context.env, {
				organizationId: orgId,
				requestId: request.id,
				responseId: response.id,
				respondedAt: response.respondedAt,
			});
		}
		await recordDecisionLearning(context, orgId, request, response);
		if (
			response.resolvesRequest &&
			responder.type === "user" &&
			!response.metadata.corrects
		) {
			const { recordDecisionAnswerOnBoard } =
				await import("../../services/decision-answer-board");
			await recordDecisionAnswerOnBoard(startContext, {
				orgId,
				request,
				answer: {
					kind: "answer",
					responseId: response.id,
					responseKind: response.responseKind,
					body: response.body,
					choice:
						typeof response.metadata.decisionChoice === "string"
							? response.metadata.decisionChoice
							: undefined,
					instruction:
						typeof response.metadata.feedbackText === "string"
							? response.metadata.feedbackText
							: undefined,
					at: response.respondedAt,
				},
			});
		}
		return {
			request: requestOutput(request),
			response: responseOutput(response),
		};
	} catch (error) {
		rethrowInteractionError(error);
	}
}

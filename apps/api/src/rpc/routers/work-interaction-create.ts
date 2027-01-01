import { delegatedCardAllowed } from "@tedix/api-contract/utils/delegated-approvals";
import { CoverageHandoffSchema } from "@tedix/api-contract/schemas/coverage-handoff";
import { RecommendationReviewSchema } from "@tedix/api-contract/schemas/os-recommendation-review";
import { preferredVerificationDelegate } from "@tedix/db/queries/work-items/approval-actors";
import { preferredApprovalDelegate } from "@tedix/db/queries/work-items/approval-delegates";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { refusedQuestionMessage } from "@tedix/db/queries/work-items/decision-source-request";
import { decisionSourcesReview } from "@tedix/db/queries/work-items/decision-sources";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import {
	LANE_DELEGATION_SOURCE,
	settleLaneDelegationRequests,
} from "@tedix/db/queries/work-items/lane-delegation-requests";
import {
	safeErrorMetadata,
	safeExceptionTopology,
} from "../../lib/safe-log-metadata";
import {
	buildTediContextWakeRequest,
	deliverTediContextWake,
} from "../../jobs/tedi-context-wake";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import {
	normalizeCreateInput,
	queueCapturedTurnAttention,
	queueInteractionPush,
	validateCreationMetadata,
	validateCreationTiming,
	validateNativeProviderApproval,
} from "./work-interaction-create-helpers";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { createSharedQuestion } from "./work-shared-question";
import {
	writeOs,
	rethrowInteractionError,
	requestOutput,
} from "./work-interactions-shared";

export const createProcedure = writeOs.create.handler(
	async ({ input, context }) => {
		input = normalizeCreateInput(input);
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		const creationMetadata = validateCreationMetadata(input);
		const review = RecommendationReviewSchema.safeParse(creationMetadata).data;
		if (review) {
			const { requireOutput } = await import("./workspace-guards");
			const [recommendation, comparison] = await Promise.all(
				review.decisionSources.map(({ id }) =>
					requireOutput(
						context,
						id,
						"outputs.read",
						review.recommendationWorkspaceId,
					),
				),
			);
			if (actor.type === "user" && actor.id === input.requestedFrom.id)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Choose a different person to review the recommendation.",
				);
			if (recommendation?.kind !== "document" || comparison?.kind !== "sheet")
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Choose a saved recommendation document and comparison sheet.",
				);
			creationMetadata.decisionSources = [
				{
					...review.decisionSources[0],
					title: recommendation.title.trim().slice(0, 200) || "Recommendation",
				},
				{
					...review.decisionSources[1],
					title: comparison.title.trim().slice(0, 200) || "Comparison",
				},
			];
		}
		const capturedWithoutTriage =
			input.metadata?.schema === "tedix.decision-capture.v1" &&
			(input.metadata.triage as { status?: string } | undefined)?.status !==
				"ok";
		if (capturedWithoutTriage && actor.type !== "external_agent")
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"Unclassified agent turns must stay on the agent's Work",
			);
		const capturedTurn =
			input.kind === "question" &&
			input.metadata?.schema === "tedix.decision-capture.v1" &&
			input.metadata.source === "agent-turn-end";
		const {
			needsHumanWorkAttention,
			requiresOwnerApproval,
			humanOnlyAskReasons,
			reservedDataOrApproval,
		} = await import("@tedix/api-contract/utils/human-only-ask");
		const routingPrompt = capturedTurn
			? input.prompt.replace(
					/\b(?:the )?(?:earlier|previous) (?:[\w-]+ ){0,3}(?:task|request) (?:is|was) (?:complete|closed|done)\b/gi,
					"",
				)
			: input.prompt;
		const decisionText = `${input.subject}\n${routingPrompt}`;
		const work =
			input.requestedFrom.type === "user" && input.workItemId
				? await getWorkItemById(context.db, input.workItemId, orgId)
				: null;
		const ownerRequired =
			input.requestedFrom.type === "user" &&
			(Boolean(review) ||
				requiresOwnerApproval(work) ||
				reservedDataOrApproval(decisionText) ||
				humanOnlyAskReasons(decisionText).length > 0);
		if (ownerRequired) creationMetadata.protected = true;
		if (input.questionGroup) {
			try {
				return requestOutput(
					await createSharedQuestion(context, {
						orgId,
						actor,
						input,
						work,
						ownerRequired,
					}),
				);
			} catch (error) {
				rethrowInteractionError(error);
			}
		}
		const { internalDecisionRouting } =
			await import("../../services/internal-decision-routing");
		const internalRoute =
			input.requestedFrom.type === "user" && !capturedTurn && !ownerRequired
				? await internalDecisionRouting(context, orgId, actor, input)
				: null;
		const { blockerAttentionRouting } =
			await import("../../services/blocker-attention-routing");
		const blockerRoute =
			input.requestedFrom.type === "user" && !ownerRequired
				? await blockerAttentionRouting(context, orgId, actor, input, work)
				: null;
		if (blockerRoute && !input.dueAt) {
			const now = Date.now();
			const callerExpiry = input.expiresAt
				? Date.parse(input.expiresAt)
				: Number.NaN;
			const dueAt = Math.min(
				now + 86_400_000,
				callerExpiry > now ? callerExpiry : Number.POSITIVE_INFINITY,
			);
			input = { ...input, dueAt: new Date(dueAt).toISOString() };
		}
		let toLeadAgent = blockerRoute?.toLeadAgent ?? false;
		let target =
			blockerRoute?.target ??
			(!ownerRequired && (capturedWithoutTriage || internalRoute)
				? actor
				: input.requestedFrom);
		if (
			capturedTurn &&
			!ownerRequired &&
			!blockerRoute &&
			!capturedWithoutTriage &&
			input.requestedFrom.type === "user" &&
			!needsHumanWorkAttention({ ...input, prompt: routingPrompt })
		) {
			const lead = await preferredVerificationDelegate(
				context.db,
				orgId,
				input.requestedFrom.id,
			);
			toLeadAgent = lead?.type === "external_agent";
			if (
				actor.type === "user" &&
				!lead &&
				!(work?.stewardType === "tedi" && work.stewardId)
			)
				throw createError(
					ErrorCodes.UNPROCESSABLE_CONTENT,
					"Agent decisions require an authenticated agent or a Work tedi steward",
				);
			target =
				lead ??
				(work?.stewardType === "tedi" && work.stewardId
					? { type: "tedi", id: work.stewardId }
					: actor);
		}
		const delegated =
			!ownerRequired &&
			target.type === "user" &&
			delegatedCardAllowed({
				subject: input.subject,
				prompt: input.prompt,
				workItemId: input.workItemId,
				metadata: creationMetadata,
			})
				? await preferredApprovalDelegate(context.db, orgId, target.id, actor)
				: null;
		if (delegated)
			target = { type: delegated.actorType, id: delegated.actorId };
		const { deckCreateGate } = await import("../../services/deck-create-gate");
		const gate =
			target.type === "user" && actor.type !== "user"
				? await deckCreateGate(context, orgId, actor, {
						...input,
						metadata: creationMetadata,
						recipientId: target.id,
					})
				: null;
		const requestedAt = new Date().toISOString();
		const { decision, expiresAt } = validateCreationTiming(
			input,
			requestedAt,
			target.type,
			gate?.expiresAt,
		);
		let prompt = input.prompt;
		let lessonRecall:
			| import("@tedix/api-contract/schemas/common").JsonValue
			| undefined;
		const laneRequest = input.metadata?.laneRequest;
		if (
			input.kind === "handoff" &&
			laneRequest &&
			typeof laneRequest === "object" &&
			!Array.isArray(laneRequest) &&
			typeof laneRequest.harness === "string" &&
			laneRequest.harness.trim().length > 0 &&
			laneRequest.harness.length <= 40
		) {
			try {
				const { recallDispatchBrief } =
					await import("../../services/situational-recall");
				const recalled = await recallDispatchBrief(context, orgId, {
					brief: input.prompt,
					harness: String(laneRequest.harness),
					repo:
						typeof laneRequest.repo === "string" ? laneRequest.repo : undefined,
					targetUserId: target.type === "user" ? target.id : undefined,
				});
				prompt = recalled.prompt;
				lessonRecall = recalled.lessonRecall;
			} catch (error) {
				const { errorMessage } = await safeErrorMetadata(error);
				console.warn("[work-interaction] lesson recall failed", {
					orgId,
					harness: laneRequest.harness,
					errorMessage,
				});
				lessonRecall = {
					status: "unavailable",
					dispatchPath: "tedix_interaction",
				};
			}
		}
		try {
			const effectiveExpiresAt =
				creationMetadata.nativeProviderApproval === undefined
					? expiresAt
					: await validateNativeProviderApproval(context.db, {
							orgId,
							workItemId: input.workItemId,
							metadata: creationMetadata.nativeProviderApproval,
							requestedAt,
							expiresAt,
						});
			const laneVersion = (
				creationMetadata.laneBlocker as { workVersion?: unknown } | undefined
			)?.workVersion;
			if (
				creationMetadata.source === LANE_DELEGATION_SOURCE &&
				input.workItemId &&
				typeof laneVersion === "number"
			) {
				// One permission card per task and ask, whichever lane or login asks.
				const { existing } = await settleLaneDelegationRequests(context.db, {
					orgId,
					workItemId: input.workItemId,
					workVersion: laneVersion,
					targetType: target.type,
					targetId: target.id,
					now: requestedAt,
				});
				if (existing) return requestOutput(existing);
			}
			const coverage = CoverageHandoffSchema.safeParse(
				creationMetadata.coverageHandoff,
			).data;
			const id = coverage?.id ?? crypto.randomUUID();
			const metadata = {
				...creationMetadata,
				...(toLeadAgent ? { leadQuestionOwner: input.requestedFrom.id } : {}),
				...(delegated ? { delegatedApproval: delegated } : {}),
				blockerRouting: blockerRoute
					? {
							reason: blockerRoute.reason,
							evidenceRef: blockerRoute.evidenceRef,
							ownerType: blockerRoute.target.type,
							ownerId: blockerRoute.target.id,
						}
					: null,
				// Client metadata cannot forge a server-owned autonomy receipt.
				internalRouting: internalRoute
					? {
							...internalRoute,
							recipientId: input.requestedFrom.id,
							ownerType: actor.type,
							ownerId: actor.id,
						}
					: null,
				...(lessonRecall ? { lessonRecall } : {}),
				...(gate?.receipt ? { createGate: gate.receipt } : {}),
				...(actor.type === "external_agent"
					? {
							agentSession: actor.externalSessionKey,
							agentHarness: actor.externalSessionKey.split(":")[0]!,
						}
					: {}),
				...(input.reason ? { reason: input.reason } : {}),
			};
			// The session hook records a turn that already ended: it cannot add sources
			// and no agent reads its refusal. A restore reopens the original question;
			// this input's text is not saved.
			if (!capturedTurn && creationMetadata.restoreExpiry === undefined) {
				const sources = await decisionSourcesReview(context.db, orgId, {
					id,
					status: "open",
					kind: input.kind,
					workItemId: input.workItemId,
					targetType: target.type,
					targetId: target.id,
					creatorType: actor.type,
					creatorId: actor.id,
					createdAt: requestedAt,
					subject: input.subject,
					prompt,
					metadata,
				});
				if (!sources.current && !sources.reviewable)
					throw createError(
						ErrorCodes.UNPROCESSABLE_CONTENT,
						review && sources.cause === "changed_sources"
							? "A saved file changed. Re-select both versions and send the request again."
							: refusedQuestionMessage(sources.cause),
					);
			}
			const created = await createWorkInteraction(context.db, {
				id,
				orgId,
				workItemId: input.workItemId,
				caseId: input.caseId,
				projectId: input.projectId,
				kind: input.kind,
				subject: input.subject,
				prompt,
				notificationReason: input.notificationReason,
				reviewAfterDays: input.reviewAfterDays,
				creator: actor,
				targetType: target.type,
				targetId: target.id,
				dueAt: input.dueAt,
				expiresAt: effectiveExpiresAt,
				metadata,
				now: requestedAt,
			});
			queueCapturedTurnAttention(context, created, input.metadata?.schema);
			const { queueCardFaceWrite } =
				await import("../../services/card-face-writer");
			queueCardFaceWrite(context, created);
			const { queueDeckCuration } =
				await import("../../services/deck-curation-trigger");
			if (
				!ownerRequired &&
				actor.type !== "user" &&
				decision?.options.some(
					(option) => option.effect?.kind === "create_owner_task",
				)
			) {
				try {
					const { handleInternalDecision } =
						await import("../../services/internal-decision-handling");
					await handleInternalDecision(context, created, 0);
					const handled = await getWorkInteraction(context.db, {
						orgId,
						interactionId: created.id,
					});
					if (handled) return requestOutput(handled);
				} catch (error) {
					// A denied or unavailable policy leaves the original ask answerable.
					console.warn("internal decision handling deferred", {
						requestId: created.id,
						exception: safeExceptionTopology(error),
					});
				}
			}
			if (delegated?.actorType === "tedi" && context.env.TEDI_SERVICE) {
				const { getTediByIdForOrganization } =
					await import("@tedix/db/queries/tedi-reads");
				const tedi = await getTediByIdForOrganization(
					context.db,
					delegated.actorId,
					orgId,
				);
				if (tedi) {
					const wake = deliverTediContextWake(context.db, {
						orgId,
						tediId: tedi.id,
						request: buildTediContextWakeRequest(tedi.slug, context.env, {
							session_key: `interaction:${created.id}`,
							client_request_id: `delegated-approval:${created.id}:${created.version}`,
							metadata: {
								source: "delegated_approval",
								interactionId: created.id,
							},
							text: `Review Interaction ${created.id} (version ${created.version}) in your own name under the organization's reversible-approval policy. Read its current sources, choose an eligible action and explain why with respond_work_interaction. If an option needs the owner, leave it for the owner. This wake grants no execution capability or consent.`,
						}),
						send: (request) => context.env.TEDI_SERVICE!.fetch(request),
					});
					if (context.waitUntil) context.waitUntil(wake);
					else await wake;
				}
			}
			await queueDeckCuration(context, created, actor);
			queueInteractionPush(context, created);
			return requestOutput(created);
		} catch (error) {
			rethrowInteractionError(error);
		}
	},
);

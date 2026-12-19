import { delegatedCardAllowed } from "@tedix/api-contract/utils/delegated-approvals";
import { markdownLineToPlainText } from "@tedix/api-contract/utils/markdown-plain-text";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { RowReviewSpecSchema } from "@tedix/api-contract/schemas/os-row-review";
import { defaultDecisionExpiry } from "@tedix/api-contract/utils/decision-expiry";
import { sourceInteractionDeadline } from "@tedix/api-contract/utils/deck-ask";
import { preferredVerificationDelegate } from "@tedix/db/queries/work-items/approval-actors";
import { preferredApprovalDelegate } from "@tedix/db/queries/work-items/approval-delegates";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import {
	createWorkInteraction,
	getWorkInteraction,
} from "@tedix/db/queries/work-items/interactions";
import { isWorkAttemptCurrentAndLive } from "@tedix/db/queries/work-items/attempt-liveness";
import { NativeProviderApprovalMetadataSchema } from "@tedix/api-contract/schemas/work-attempt-steps";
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
import { verifiedActiveWorkActor } from "./work-items-principal";
import {
	writeOs,
	rethrowInteractionError,
	requestOutput,
} from "./work-interactions-shared";

export const createProcedure = writeOs.create.handler(
	async ({ input, context }) => {
		input = {
			...input,
			// Agents write session-question subjects in Markdown; every caller,
			// whatever its CLI version, stores the plain line.
			subject:
				input.metadata?.schema === "tedix.decision-capture.v1"
					? markdownLineToPlainText(input.subject) || input.subject
					: input.subject,
			dueAt:
				sourceInteractionDeadline(input.dueAt, input.metadata) ?? undefined,
		};
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		const {
			ownershipRoute: _untrustedOwnershipRoute,
			delegatedApproval: _untrustedDelegatedApproval,
			curation: _untrustedCuration,
			internalRouting: _untrustedRouting,
			blockerRouting: _untrustedBlockerRouting,
			createGate: _untrustedGate,
			connectionAccess: _untrustedConnectionAccess,
			...creationMetadata
		} = input.metadata ?? {};
		if (
			input.metadata?.schema === "tedix.row-review.v1" &&
			!RowReviewSpecSchema.safeParse(input.metadata.rowReview).success
		)
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"A row-review card needs a valid metadata.rowReview spec",
			);
		if (
			input.metadata?.schema === "tedix.row-review.v1" &&
			input.kind !== "question" &&
			input.kind !== "input"
		)
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"A row-review card must be a question or input request",
			);
		if (
			input.metadata?.schema === "tedix.row-review.v1" &&
			(input.metadata.decisionSources !== undefined ||
				input.metadata.decisionDeck !== undefined)
		)
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"A row-review card uses its sheet revision as its decision-source fence",
			);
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
		const { internalDecisionRouting } =
			await import("../../services/internal-decision-routing");
		const internalRoute =
			input.requestedFrom.type === "user" && !capturedTurn
				? await internalDecisionRouting(context, orgId, actor, input)
				: null;
		const { blockerAttentionRouting } =
			await import("../../services/blocker-attention-routing");
		const { needsHumanWorkAttention } =
			await import("@tedix/api-contract/utils/human-only-ask");
		const blockerRoute =
			input.requestedFrom.type === "user"
				? await blockerAttentionRouting(context, orgId, actor, input)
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
		let target =
			blockerRoute?.target ??
			(capturedWithoutTriage || internalRoute ? actor : input.requestedFrom);
		if (
			capturedTurn &&
			!blockerRoute &&
			!capturedWithoutTriage &&
			input.requestedFrom.type === "user" &&
			!needsHumanWorkAttention({ ...input, prompt: "" })
		) {
			const work = input.workItemId
				? await getWorkItemById(context.db, input.workItemId, orgId)
				: null;
			const lead = await preferredVerificationDelegate(
				context.db,
				orgId,
				input.requestedFrom.id,
			);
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
		const decision = DecisionEnvelopeSchema.safeParse(
			input.metadata?.decisionDeck,
		).data;
		const expiresAt =
			input.metadata?.source !== LANE_DELEGATION_SOURCE &&
			target.type === "user" &&
			(decision !== undefined ||
				typeof input.metadata?.decisionClass === "string")
				? defaultDecisionExpiry({
						classId:
							decision?.classId ??
							(typeof input.metadata?.decisionClass === "string"
								? input.metadata.decisionClass
								: undefined),
						kind: decision?.kind ?? input.kind,
						now: requestedAt,
						dueAt: input.dueAt,
						expiresAt:
							input.expiresAt ?? gate?.expiresAt ?? decision?.expiresAt,
					})
				: (input.expiresAt ?? gate?.expiresAt);
		if (input.dueAt !== undefined && input.dueAt <= requestedAt) {
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"Work interaction due time must be in the future",
			);
		}
		if (expiresAt !== undefined && expiresAt <= requestedAt) {
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"Work interaction expiry must be in the future",
			);
		}
		if (
			input.dueAt &&
			expiresAt &&
			Date.parse(expiresAt) < Date.parse(input.dueAt)
		) {
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"Work interaction expiry cannot precede its due time",
			);
		}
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
			let effectiveExpiresAt = expiresAt;
			if (creationMetadata.nativeProviderApproval !== undefined) {
				const parsed = NativeProviderApprovalMetadataSchema.safeParse(
					creationMetadata.nativeProviderApproval,
				);
				if (!parsed.success) {
					const issue = parsed.error.issues[0];
					const field = [
						"metadata",
						"nativeProviderApproval",
						...(issue?.path ?? []),
					];
					throw createError(
						ErrorCodes.UNPROCESSABLE_CONTENT,
						`Invalid nativeProviderApproval metadata at ${field.join(".")}: ${issue?.message ?? "invalid"}`,
					);
				}
				const approval = parsed.data;
				if (!input.workItemId || input.workItemId !== approval.workItemId)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"Native provider approval must be scoped to its exact Work Item",
					);
				if (approval.expiresAt <= requestedAt)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"Native provider approval expiry must be in the future",
					);
				const active = await isWorkAttemptCurrentAndLive(context.db, {
					orgId,
					workItemId: approval.workItemId,
					attemptId: approval.attemptId,
					at: requestedAt,
				});
				if (!active)
					throw createError(
						ErrorCodes.CONFLICT,
						"Native provider approval requires a live, current Attempt",
					);
				effectiveExpiresAt =
					!effectiveExpiresAt || approval.expiresAt < effectiveExpiresAt
						? approval.expiresAt
						: effectiveExpiresAt;
			}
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
			const created = await createWorkInteraction(context.db, {
				id: crypto.randomUUID(),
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
				metadata: {
					...creationMetadata,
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
				},
				now: requestedAt,
			});
			// A captured agent turn learns after the response whether it needs
			// its user (and what, in one line).
			if (
				context.waitUntil &&
				created.kind === "question" &&
				created.targetType === "user" &&
				input.metadata?.schema === "tedix.decision-capture.v1"
			)
				context.waitUntil(
					import("./agent-turn-attention")
						.then(({ annotateAgentTurnAttention }) =>
							annotateAgentTurnAttention(context, created),
						)
						.catch((error: unknown) =>
							console.warn("agent-turn attention failed", {
								requestId: created.id,
								exception: safeExceptionTopology(error),
							}),
						),
				);
			const { queueCardFaceWrite } =
				await import("../../services/card-face-writer");
			queueCardFaceWrite(context, created);
			const { queueDeckCuration } =
				await import("../../services/deck-curation-trigger");
			if (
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
			if (created.targetType === "user" && created.targetId) {
				const targetId = created.targetId;
				const push = import("../../services/work-coding-push")
					.then(({ deliverWorkInteractionPush }) =>
						deliverWorkInteractionPush(context, {
							id: created.id,
							orgId: created.orgId,
							workItemId: created.workItemId,
							projectId: created.projectId,
							targetType: "user",
							targetId,
							metadata: created.metadata,
						}),
					)
					.catch((error: unknown) =>
						console.warn("[work-interaction] web push failed", {
							requestId: created.id,
							exception: safeExceptionTopology(error),
						}),
					);
				context.waitUntil?.(push);
			}
			return requestOutput(created);
		} catch (error) {
			rethrowInteractionError(error);
		}
	},
);

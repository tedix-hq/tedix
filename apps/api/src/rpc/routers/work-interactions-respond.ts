import { getOrganizationById } from "@tedix/db/queries/organizations";
import {
	organizationInteractionPilot,
	organizationInteractionPilotEnabled,
} from "../../services/organization-interactions";
import {
	answersAsTarget,
	claimDelegatedApproval,
	preferredApprovalDelegate,
	preferredVerificationDelegate,
} from "@tedix/db/queries/work-items/delegated-approvals";
import { delegatedCardAllowed } from "@tedix/api-contract/utils/delegated-approvals";
import { markdownLineToPlainText } from "@tedix/api-contract/utils/markdown-plain-text";
import {
	safeErrorMetadata,
	safeExceptionTopology,
} from "../../lib/safe-log-metadata";
import {
	type RespondToWorkInteractionInputSchema,
	WorkProposalMetadataSchema,
} from "@tedix/api-contract/schemas/work-interactions";
import type * as z from "zod";
import { call } from "@orpc/server";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { RowReviewSpecSchema } from "@tedix/api-contract/schemas/os-row-review";
import { defaultDecisionExpiry } from "@tedix/api-contract/utils/decision-expiry";
import { sourceInteractionDeadline } from "@tedix/api-contract/utils/deck-ask";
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
import { getMemberByUserId } from "@tedix/db/queries/organization-members";
import {
	getWorkItemById,
	getWorkItemBySourceIntentId,
} from "@tedix/db/queries/work-items/work-item-reads";
import {
	buildTediContextWakeRequest,
	deliverTediContextWake,
} from "../../jobs/tedi-context-wake";
import {
	createWorkInteraction,
	getWorkInteraction,
} from "@tedix/db/queries/work-items/interactions";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import { expireWorkInteraction } from "@tedix/db/queries/work-items/interaction-expiry";
import { isWorkAttemptCurrentAndLive } from "@tedix/db/queries/work-items/attempt-steps";
import { NativeProviderApprovalMetadataSchema } from "@tedix/api-contract/schemas/work-attempt-steps";
import {
	LANE_DELEGATION_SOURCE,
	settleLaneDelegationRequests,
} from "@tedix/db/queries/work-items/lane-delegation-requests";
import { getLatestReplyDraft } from "@tedix/db/queries/work-items/reply-drafts";
import { publishMcpInteractionResponse } from "../../lib/mcp-subscriptions";
import { decisionCaptureLearningSignal } from "../../services/decision-learning-signal";
import {
	observedLearningActor,
	recordObservedLearningInteraction,
} from "../../services/learning-interaction-recorder";
import { startIncrementalLessons } from "../../services/lesson-incremental-dispatch";
import { requireOrgId } from "../org-scope";
import {
	type BaseContext,
	createError,
	createReasonedError,
	ErrorCodes,
} from "../orpc";
import { verifiedActiveWorkActor } from "./work-items-principal";
import {
	writeOs,
	rethrowInteractionError,
	type InteractionRow,
	requestOutput,
	responseOutput,
	type ResponseRow,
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
					await import("@tedix/db/queries/tedis");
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

/** Create before answering so a failed create leaves the proposal answerable. */
async function materializeWorkProposal(
	context: BaseContext,
	orgId: string,
	proposal: ReturnType<typeof WorkProposalMetadataSchema.parse>["proposal"],
) {
	const { createProcedure } = await import("./work-items/work-item-create");
	async function create(item: typeof proposal.item, parentWorkItemId?: string) {
		const lookup = () =>
			getWorkItemBySourceIntentId(context.db, {
				orgId,
				sourceIntentId: item.sourceIntentId,
			});
		const existing = await lookup();
		if (existing) return existing.id;
		try {
			const created = await call(
				createProcedure,
				{
					...item,
					workKind: "other",
					priority: "normal",
					projectId: proposal.projectId,
					parentWorkItemId,
					// Unfiled roots need a bounded purpose; children inherit theirs.
					workClass: parentWorkItemId ? undefined : "maintenance",
				},
				{ context },
			);
			return created.id;
		} catch (error) {
			// The unique source-intent index also arbitrates concurrent accepts.
			const winner = await lookup();
			if (winner) return winner.id;
			throw error;
		}
	}
	const itemId = await create(proposal.item, proposal.parentWorkItemId);
	const ids = [itemId];
	for (const child of proposal.children) ids.push(await create(child, itemId));
	return ids;
}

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
			await import("../../services/decision-card-effects");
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

/**
 * A decision-capture answer that has been stored feeds the learning ledger:
 * the user's decision, and their verdict on any tedi draft it cites.
 * Fail-soft: the answer is already durable and must not report failure here.
 */
async function recordDecisionLearning(
	context: BaseContext,
	orgId: string,
	request: InteractionRow,
	response: ResponseRow,
): Promise<void> {
	try {
		const draft =
			typeof response.metadata?.draftId === "string"
				? await getLatestReplyDraft(context.db, {
						orgId,
						interactionId: request.id,
					})
				: null;
		const signal = decisionCaptureLearningSignal({
			organizationId: orgId,
			request,
			response,
			draft,
		});
		if (!signal) return;
		if (!request.projectId && request.workItemId) {
			const { getWorkItemById } =
				await import("@tedix/db/queries/work-items/work-item-reads");
			const work = await getWorkItemById(
				context.db,
				request.workItemId,
				orgId,
			).catch((error: unknown) => {
				console.warn("[learning-feed] Work project enrichment unavailable", {
					workItemId: request.workItemId,
					exception: safeExceptionTopology(error),
				});
				return null;
			});
			if (work?.projectId) {
				const decisionContext = signal.metadata?.decisionContext;
				signal.metadata = {
					...signal.metadata,
					projectId: work.projectId,
					...(decisionContext &&
					typeof decisionContext === "object" &&
					!Array.isArray(decisionContext)
						? {
								decisionContext: {
									...decisionContext,
									projectId: work.projectId,
								},
							}
						: {}),
				};
			}
		}
		await recordObservedLearningInteraction(context, signal);
		// The person's lessons learn the decision now, not at night.
		const actor = observedLearningActor(context);
		if (actor.actorType === "user" && actor.actorId)
			await startIncrementalLessons(context.env, orgId, actor.actorId);
	} catch (error) {
		console.warn("[learning-feed] decision-capture signal skipped", {
			interactionId: request.id,
			exception: safeExceptionTopology(error),
		});
	}
}

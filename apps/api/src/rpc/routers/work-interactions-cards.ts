import {
	fitInteractionText,
	WORK_INTERACTION_PROMPT_MAX,
} from "@tedix/api-contract/utils/work-interaction-text";
import {
	listDecidedForYou,
	getDelegatedRuntimeApproval,
	undoDelegatedApproval,
} from "@tedix/db/queries/work-items/delegated-approval-decisions";
import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { deterministicUuidFromKeyedDigest } from "./kernel/runtime-shared";
import { WorkProposalMetadataSchema } from "@tedix/api-contract/schemas/work-proposals";
import { call } from "@orpc/server";
import { bindCardPresentationSource } from "../../services/card-presentation-source";
import { refreshDecisionSourceCards } from "../../services/decision-sources";
import { outboundRouter } from "./work-outbound";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";
import { dismissCommitmentReminders } from "@tedix/db/queries/work-items/commitment-reminders";
import { snoozeWorkInteraction } from "@tedix/db/queries/work-items/interaction-transitions";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { listWorkInteractionResponses } from "@tedix/db/queries/work-items/interaction-response-reads";
import { sweepSupersededSupportDraftInteractions } from "@tedix/db/queries/work-items/interaction-support-drafts";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { verifiedActiveWorkActor } from "./work-items-principal";
import {
	readOs,
	writeOs,
	rethrowInteractionError,
	requestOutput,
	effectiveState,
} from "./work-interactions-shared";
import { respondProcedure } from "./work-interaction-respond";

export const refreshDecisionSourcesProcedure =
	writeOs.refreshDecisionSources.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		if (actor.type !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the signed-in person can refresh their decision sources",
			);
		const { materializeDeadlineDecisions } =
			await import("../../services/deadline-decisions");
		const deadlines = await materializeDeadlineDecisions(context.db, {
			orgId,
			userId: actor.id,
			projectId: input.projectId,
		});
		const support = await sweepSupersededSupportDraftInteractions(context.db, {
			orgId,
			targetId: actor.id,
			projectId: input.projectId,
			now: new Date().toISOString(),
			limit: 50,
		});
		const sources = await refreshDecisionSourceCards(
			context.db,
			orgId,
			actor.id,
			input.projectId,
		);
		return {
			created: deadlines.created,
			superseded: support.superseded + sources.superseded,
			scanned: deadlines.scanned + support.scanned + sources.scanned,
			hasMore: deadlines.hasMore || support.hasMore || sources.hasMore,
		};
	});

export const cardHistoryProcedure = readOs.cardHistory.handler(
	async ({ input, context }) => {
		const { readCardHistory } = await import("../../services/card-revisions");
		return readCardHistory(context, {
			orgId: requireOrgId(context),
			requestId: input.requestId,
			beforeRevision: input.beforeRevision,
		});
	},
);

export const listCardVersionsProcedure = readOs.listCardVersions.handler(
	async ({ input, context }) => {
		const { readCardHistory } = await import("../../services/card-revisions");
		const { cardVersionsText } =
			await import("@tedix/api-contract/utils/card-version-text");
		const history = await readCardHistory(context, {
			orgId: requireOrgId(context),
			requestId: input.requestId,
			beforeRevision: input.beforeRevision,
		});
		return {
			...history,
			markdown: cardVersionsText(history.revisions, Boolean(history.pending)),
		};
	},
);

export const rememberCardStyleProcedure = writeOs.rememberCardStyle.handler(
	async ({ input, context }) => {
		const { rememberCardStyle } =
			await import("../../services/card-style-rules");
		return rememberCardStyle(context, input);
	},
);

export const reviewCardStyleRuleProcedure = writeOs.reviewCardStyleRule.handler(
	async ({ input, context }) => {
		const { reviewCardStyleRule } =
			await import("../../services/card-style-rules");
		return reviewCardStyleRule(context, input);
	},
);

export const reviseCardProcedure = writeOs.reviseCard.handler(
	async ({ input, context }) => {
		const { reviseCardContent } = await import("../../services/card-revisions");
		return reviseCardContent(context, input);
	},
);

export const requestCardChangesProcedure = writeOs.requestCardChanges.handler(
	async ({ input, context }) => {
		const { cardRevisionAccess, ensureCardInitialRevision, readCardHistory } =
			await import("../../services/card-revisions");
		const { credentialCard } =
			await import("@tedix/api-contract/utils/card-secrets");
		const access = await cardRevisionAccess(context, input.requestId);
		const { orgId, request, recipient, ownerTediId } = access;
		if (!recipient)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the addressed person can ask for changes",
			);
		if (
			credentialCard(`${request.subject} ${request.prompt}`, request.metadata)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Use connection settings to update credentials",
			);
		if (!(
			["question", "input"].includes(request.kind) ||
			(request.kind === "handoff" &&
				WorkProposalMetadataSchema.safeParse(request.metadata).success)
		))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only question, input and Work proposal cards can be revised",
			);
		if (request.version !== input.expectedRequestVersion)
			throw createError(
				ErrorCodes.CONFLICT,
				"Reload this card before asking for changes",
			);
		if (
			(await readCardHistory(context, { orgId, requestId: request.id })).pending
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This card is already being revised",
			);
		if (request.metadata.schema === "tedix.outbound.v1") {
			if (!request.workItemId)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The outbound task is unavailable",
				);
			const current = await call(
				outboundRouter.get,
				{ workItemId: request.workItemId },
				{ context },
			);
			await call(
				outboundRouter.act,
				{
					workItemId: request.workItemId,
					expectedVersion: current.version,
					action: "feedback",
					chips: input.chips,
					anchors: input.anchors,
					feedback: input.instruction,
				},
				{ context },
			);
			return requestOutput(
				(await getWorkInteraction(context.db, {
					orgId,
					interactionId: request.id,
				}))!,
			);
		}
		if (
			!ownerTediId &&
			!(
				request.creatorType === "external_agent" &&
				(request.creatorExternalSessionKey || request.metadata.sessionId)
			)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This card has no reachable owning agent. Open its source task to request a revision.",
			);
		const homeConversation =
			typeof request.metadata.homeConversationId === "string"
				? request.metadata.homeConversationId
				: typeof request.metadata.conversationId === "string"
					? request.metadata.conversationId
					: null;
		if (ownerTediId && !homeConversation && !context.env.AUTOMATION_EVENTS)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The agent is unavailable; try again shortly",
			);
		const history = await ensureCardInitialRevision(context, access);
		const result = await call(
			respondProcedure,
			{
				requestId: request.id,
				expectedRequestVersion: request.version,
				responseKind:
					request.kind === "handoff"
						? "handoff_declined"
						: request.kind === "input"
							? "input_provided"
							: "answer",
				resolvesRequest: false,
				body: `Please revise this card's written content: ${input.instruction}${input.anchors?.length ? `\nAnchored comments (quoted source, context and instruction): ${JSON.stringify(input.anchors)}` : ""}${input.chips?.length ? `\nStyle requests: ${input.chips.join(", ")}` : ""}\n\nStyle feedback never changes facts, recipients, dates, amounts or the ASK. Keep the same card (${request.id}). Read its current request version and cardHistory, then call workInteractions.reviseCard with the revised body, a one-line summary of what changed, anchorsResolved for every comment, expectedRevision=${history.at(-1)!.revision}, and this change request's responseId from the response history. ${request.kind === "handoff" ? "Include the complete revised structured proposal with the same proposal.key; approval must create exactly those revised tasks." : ""} Do not approve, send or execute the card.`,
				metadata: {
					cardAction: "ask_changes",
					decisionChoice: "change",
					instruction: input.instruction,
					anchors: input.anchors ?? [],
					chips: input.chips ?? [],
					field: input.field ?? "draft",
					fromRevision: history.at(-1)!.revision,
					source: "os-decision-card",
				},
			},
			{ context },
		);
		let delivered = false;
		let deliveryRunId: string | null = null;
		if (ownerTediId && homeConversation) {
			const { kernelRuntimeContractRouter } = await import("./kernel-runtime");
			const home = await call(
				kernelRuntimeContractRouter.enqueueMessage,
				{
					conversationId: homeConversation,
					delegateToTediId: ownerTediId,
					content: `${result.response.body}\nChange request responseId=${result.response.id}.`,
					idempotencyKey: `card-revision:${result.response.id}`,
				},
				{ context },
			);
			delivered = home.status !== "failed";
			deliveryRunId = home.run.id;
		} else if (ownerTediId) {
			const { AutomationEventSchema } =
				await import("@tedix/api-contract/schemas/automation-events");
			try {
				await context.env.AUTOMATION_EVENTS!.send(
					AutomationEventSchema.parse({
						kind: "tedi_turn",
						organizationId: orgId,
						tediId: ownerTediId,
						idempotencyKey: `card-revision:${result.response.id}`,
						conversationId: `card:${request.id}`,
						source: "interaction-reply",
						content: `${result.response.body}\nChange request responseId=${result.response.id}.`,
					}),
				);
				delivered = true;
			} catch (error) {
				console.warn(
					"[card-revisions] Reply is durable; Interaction maintenance will retry owner delivery",
					{
						requestId: request.id,
						responseId: result.response.id,
						errorClass: error instanceof Error ? error.name : typeof error,
						errorMessage:
							error instanceof Error ? error.message : String(error),
					},
				);
			}
		}
		if (delivered) {
			const { recordWorkInteractionReviewWake } =
				await import("@tedix/db/queries/work-items/interaction-reviews");
			await recordWorkInteractionReviewWake(
				context.db,
				{ ...request, version: result.request.version },
				new Date().toISOString(),
				deliveryRunId,
			);
		}
		return result.request;
	},
);

export const snoozeProcedure = writeOs.snooze.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		try {
			const row = await snoozeWorkInteraction(context.db, {
				orgId,
				actor,
				interactionId: input.requestId,
				expectedVersion: input.expectedVersion,
				until: input.until,
				now: new Date().toISOString(),
			});
			return requestOutput(row);
		} catch (error) {
			return rethrowInteractionError(error);
		}
	},
);

export const dismissRemindersProcedure = writeOs.dismissReminders.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		return {
			dismissed: await dismissCommitmentReminders(context.db, {
				orgId,
				targetType: actor.type,
				targetId: actor.id,
				ids: input.requestIds,
				now: new Date().toISOString(),
			}),
		};
	},
);

export const regenerateCardProcedure = writeOs.regenerateCard.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		const request = await getWorkInteraction(context.db, {
			orgId,
			interactionId: input.requestId,
		});
		if (!request)
			throw createError(ErrorCodes.NOT_FOUND, "Work interaction not found");
		if (
			actor.type !== "user" ||
			request.targetType !== "user" ||
			request.targetId !== actor.id
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the addressed person can regenerate this card",
			);
		if (
			request.version !== input.expectedRequestVersion ||
			effectiveState(request, new Date().toISOString()) !== "open"
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The request changed; read it again",
			);
		const { generateDecisionCard } =
			await import("../../services/decision-card-generator");
		let failure = "unknown";
		const presentation = await generateDecisionCard(
			context,
			request,
			(reason) => {
				failure = reason;
			},
		);
		if (!presentation)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				`The card generator could not produce valid copy (${failure})`,
			);
		const { saveDecisionCardPresentation } =
			await import("@tedix/db/queries/work-items/card-presentation");
		const saved = await saveDecisionCardPresentation(context.db, {
			orgId,
			requestId: request.id,
			personId: actor.id,
			expectedVersion: input.expectedRequestVersion,
			presentation: await bindCardPresentationSource(presentation, request),
		});
		if (!saved)
			throw createError(
				ErrorCodes.CONFLICT,
				"The request changed during generation",
			);
		return requestOutput(request, undefined, undefined, saved.presentation);
	},
);

export const listDecidedForYouProcedure = readOs.listDecidedForYou.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		if (actor.type !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Decided for you belongs to the owner",
			);
		return listDecidedForYou(context.db, {
			orgId,
			ownerId: actor.id,
			...input,
		});
	},
);

export const reopenDelegatedApprovalProcedure =
	writeOs.reopenDelegatedApproval.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		const original =
			input.source === "interaction"
				? await getWorkInteraction(context.db, {
						orgId,
						interactionId: input.requestId,
					})
				: null;
		const runtime =
			input.source === "runtime"
				? await getDelegatedRuntimeApproval(context.db, orgId, input.requestId)
				: null;
		if (!original && !runtime)
			throw createError(ErrorCodes.NOT_FOUND, "Work interaction not found");
		const receipt = DelegatedApprovalReceiptSchema.safeParse(
			original?.metadata.delegatedApproval ??
				runtime?.payload.delegatedApproval,
		).data;
		if (
			actor.type !== "user" ||
			context.browserAgentSeat ||
			receipt?.ownerId !== actor.id ||
			!(
				original?.status === "resolved" ||
				runtime?.status === "approved" ||
				runtime?.status === "rejected" ||
				runtime?.payload.delegatedApprovalUndoneAt
			)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the owner can reopen a delegated decision",
			);
		if (
			input.undo &&
			!(await undoDelegatedApproval(context.db, {
				orgId,
				ownerId: actor.id,
				requestId: input.requestId,
				source: input.source,
				now: new Date().toISOString(),
			}))
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The delegated decision changed; reload it before undoing",
			);
		// A review carries no executable effect: the original receipt is retained.
		const responses = original
			? await listWorkInteractionResponses(context.db, {
					orgId,
					interactionId: original.id,
					limit: 100,
				})
			: [];
		const answer =
			responses.find((row) => row.resolvesRequest)?.body ??
			runtime?.resolution ??
			"See the original decision";
		let reviewWorkItemId = original?.workItemId ?? undefined;
		if (!reviewWorkItemId && !original?.projectId && !original?.caseId) {
			const sourceIntentId = `delegated-review:${input.source}:${input.requestId}`;
			const existing = await getWorkItemBySourceIntentId(context.db, {
				orgId,
				sourceIntentId,
			});
			const { createProcedure } = await import("./work-items/work-item-create");
			const work =
				existing ??
				(await call(
					createProcedure,
					{
						title: "Review approval",
						description: `Review the delegated decision ${input.requestId} and decide what should change.`,
						workKind: "other",
						workClass: "maintenance",
						purposeExceptionExpiresAt: new Date(
							Date.now() + 7 * 86_400_000,
						).toISOString(),
						accountableOwnerType: "user",
						accountableOwnerId: actor.id,
						sourceIntentId,
					},
					{ context },
				));
			reviewWorkItemId = work.id;
		}
		const runtimeUndo = input.undo && input.source === "runtime";
		// Keep the existing runtime review IDs so an undo retry can still find its review.
		const reviewId = await deterministicUuidFromKeyedDigest(
			input.source === "runtime"
				? "delegated-approval-undo-review"
				: "delegated-approval-interaction-review",
			`${orgId}:${input.requestId}`,
		);
		return requestOutput(
			await createWorkInteraction(context.db, {
				id: reviewId,
				orgId,
				workItemId: reviewWorkItemId,
				projectId: original?.projectId ?? undefined,
				caseId: original?.caseId ?? undefined,
				kind: "question",
				subject: `Review: ${original?.subject ?? runtime?.description}`.slice(
					0,
					300,
				),
				// The next step comes first in the room: a long answer is shortened,
				// and stays in full on the decision it answered.
				prompt: `${fitInteractionText(
					`${receipt.actorName} decided: ${answer}`,
					WORK_INTERACTION_PROMPT_MAX - 1_000,
					` … [shortened; the full answer is saved with decision ${input.requestId}]`,
				)}\n\n${runtimeUndo ? "You cancelled this runtime approval. Unused tool calls can no longer use it. Completed effects remain; review them and say what should change." : "Review the result and say what should change. Reopening does not undo or repeat the earlier action, or change the resolved card."}`,
				creator: actor,
				targetType: "user",
				targetId: actor.id,
				metadata: {
					source: "delegated-approval-review",
					originalRequestId: input.requestId,
					originalSource: input.source,
				},
				now: new Date().toISOString(),
			}),
		);
	});

import {
	fitInteractionText,
	WORK_INTERACTION_PROMPT_MAX,
} from "@tedix/api-contract/utils/work-interaction-text";
import {
	type AgentReplyDeliveryGateResult,
	AgentReplyDeliveryGateResultSchema,
} from "@tedix/api-contract/schemas/agent-reply-delivery-gate";
import {
	laneHoldDecision,
	laneHoldFace,
} from "@tedix/api-contract/utils/lane-hold-decision";
import { implement } from "@orpc/server";
import { sourceInteractionDeadline } from "@tedix/api-contract/utils/deck-ask";
import type { DecisionCardPresentation } from "@tedix/api-contract/schemas/decision-card-presentation";
import { workInteractionsContract } from "@tedix/api-contract/contracts/work-interactions";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import type { QuestionWithdrawal } from "@tedix/db/queries/work-items/outdated-questions";
import { listWorkInteractionResponses } from "@tedix/db/queries/work-items/interaction-response-reads";
import type * as z from "zod";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	AUTHZ,
	withAuthorization,
	withQuotedReadsWithheld,
} from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { rethrowWorkControlError } from "./work-items/work-item-errors";
import { logWorkInteractionRefusals } from "./work-interactions-refusals";

export const interactionsOs = implement(
	workInteractionsContract,
).$context<BaseContext>();
const authenticatedOs = interactionsOs
	.use(withAuth)
	.use(withQuotedReadsWithheld)
	.use(logWorkInteractionRefusals);
export const readOs = authenticatedOs.use(AUTHZ.messagingRead);
export const writeOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Every mutation derives and revalidates the active user, tedi, or external-agent credential; DB queries enforce org/context/target scope",
		},
		"mcp:messaging.write",
	),
);

export function rethrowInteractionError(error: unknown): never {
	return rethrowWorkControlError(error, { invalidPrincipal: "forbidden" });
}

export type InteractionRow = NonNullable<
	Awaited<ReturnType<typeof getWorkInteraction>>
>;
/** The stored attention verdict, shown to clients as `metadata.attention`. */
type AttentionOverlay = { kind: string | null; need: string | null } | null;

/** The resolving answer of a session question and its delivery row. */
export interface ResolutionDelivery {
	responderType: string | null;
	source: string | null;
	sessionId: string | null;
	/** The answer's own `metadata.delivery` ("none": a closure, never delivered). */
	delivery?: string | null;
	deliveredAt: string | null;
	deliveredVia: string | null;
	acknowledgedAt: string | null;
	handoffTo: string | null;
}

const DELIVERY_VIAS = new Set([
	"hook",
	"supervisor_resume",
	"codex_queue",
	"codex_resume",
	"prompt_context",
	"handoff",
]);

/**
 * Where a session question's answer stands (`metadata.delivery`), or null
 * when there is nothing to tell: not a session question, not the user's
 * answer, a reply typed in the asking session itself, or an answer recorded
 * before the delivery ledger existed.
 */
export function deliveryOverlay(
	questionSessionId: unknown,
	resolution: ResolutionDelivery | null,
) {
	if (typeof questionSessionId !== "string" || !resolution) return null;
	if (resolution.responderType !== "user") return null;
	if (
		resolution.source === "user-reply" &&
		resolution.sessionId === questionSessionId
	)
		return null;
	if (resolution.deliveredVia === "legacy") return null;
	if (resolution.delivery === "none")
		return {
			state: "not_needed" as const,
			via: "none" as const,
			deliveredAt: resolution.deliveredAt,
			acknowledgedAt: resolution.acknowledgedAt,
			handoffTo: null,
		};
	const via =
		resolution.deliveredVia && DELIVERY_VIAS.has(resolution.deliveredVia)
			? resolution.deliveredVia
			: null;
	return {
		state: !resolution.deliveredAt
			? ("saved" as const)
			: via === "handoff"
				? ("handed_off" as const)
				: resolution.acknowledgedAt
					? ("acknowledged" as const)
					: ("delivered" as const),
		via,
		deliveredAt: resolution.deliveredAt,
		acknowledgedAt: resolution.acknowledgedAt,
		handoffTo: resolution.handoffTo,
	};
}

export function requestOutput(
	row: InteractionRow,
	attention?: AttentionOverlay,
	resolution?: ResolutionDelivery | null,
	presentation?: DecisionCardPresentation,
) {
	if (!row.targetType || !row.targetId) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Stored Work interaction is missing its required target principal",
		);
	}
	const {
		cardPresentation: legacyPresentation,
		questionGroupKey: _questionGroupKey,
		...sourceMetadata
	} = row.metadata;
	const triage = sourceMetadata.triage;
	if (
		sourceMetadata.source === "work-run-block" &&
		triage &&
		typeof triage === "object" &&
		!Array.isArray(triage)
	) {
		// The withdrawn request belongs to a different recipient.
		const { reroutedFrom: _reroutedFrom, ...visibleTriage } = triage;
		sourceMetadata.triage = visibleTriage;
	}
	const currentPresentation =
		presentation ??
		(typeof row.metadata.cardRevision === "number"
			? undefined
			: legacyPresentation);
	// A runner's hold request reads as a card with one-click answers, under
	// a fixed summary: a model-written one cannot know those answers.
	const holdDecision = laneHoldDecision(row);
	const cardPresentation =
		(holdDecision && laneHoldFace(row)) || currentPresentation;
	const metadata = {
		...sourceMetadata,
		...(holdDecision ? { decisionDeck: holdDecision } : {}),
		...(cardPresentation ? { cardPresentation } : {}),
	};
	const follow = row.metadata.followThrough;
	const reaskNote =
		follow &&
		typeof follow === "object" &&
		!Array.isArray(follow) &&
		typeof follow.reaskNote === "string"
			? follow.reaskNote
			: null;
	return {
		id: row.id,
		orgId: row.orgId,
		workItemId: row.workItemId,
		caseId: row.caseId,
		projectId: row.projectId,
		kind: row.kind,
		subject: row.subject,
		prompt: reaskNote
			? // A question already over the limit keeps all of its stored text.
				`${row.prompt.length > WORK_INTERACTION_PROMPT_MAX ? row.prompt : row.prompt.slice(0, 17_980)}\n\nFollow-up: ${reaskNote}`
			: row.prompt,
		requestedFromType: row.targetType,
		requestedFromId: row.targetId,
		creatorType: row.creatorType,
		creatorId: row.creatorId,
		creatorSessionId: row.creatorSessionId,
		state: row.status,
		requestedAt: row.createdAt,
		dueAt: sourceInteractionDeadline(row.dueAt, row.metadata),
		expiresAt: row.expiresAt,
		resolvedAt: row.resolvedAt,
		version: row.version,
		metadata: withDelivery(
			attention?.kind
				? {
						...metadata,
						attention: { kind: attention.kind, need: attention.need },
						// The Office reads the one-line ask under this name.
						...(attention.kind === "needs_you" && attention.need
							? { neededFromYou: attention.need }
							: {}),
					}
				: metadata,
			resolution,
		),
	};
}

export function withDelivery(
	metadata: InteractionRow["metadata"],
	resolution: ResolutionDelivery | null | undefined,
): InteractionRow["metadata"] {
	const delivery = deliveryOverlay(metadata.sessionId, resolution ?? null);
	return delivery ? { ...metadata, delivery } : metadata;
}

/** Tell whoever asked why their question closed without an answer. */
export function withWithdrawal<
	T extends { metadata: InteractionRow["metadata"] },
>(request: T, withdrawal: QuestionWithdrawal | undefined): T {
	return withdrawal
		? { ...request, metadata: { ...request.metadata, withdrawal } }
		: request;
}

export function rowAttention(row: {
	attentionKind: string | null;
	attentionNeed: string | null;
}): AttentionOverlay {
	return { kind: row.attentionKind, need: row.attentionNeed };
}

export function rowResolution(row: {
	resolution: (ResolutionDelivery & { id: string | null }) | null;
}): ResolutionDelivery | null {
	return row.resolution?.id ? row.resolution : null;
}

// The store's insertion sequence is not part of a response.
export type ResponseRow = Omit<
	Awaited<ReturnType<typeof listWorkInteractionResponses>>[number],
	"sequence"
>;
export function responseOutput(row: ResponseRow) {
	return {
		id: row.id,
		requestId: row.interactionId,
		responseKind: row.responseKind,
		body: row.body,
		artifactRef: row.artifactRef,
		artifactVersion: row.artifactVersion,
		artifactDigest: row.artifactDigest,
		resolvesRequest: row.resolvesRequest,
		respondedByType: row.responderType as "user" | "tedi" | "external_agent",
		respondedById: row.responderId,
		respondedBySessionId: row.responderSessionId,
		respondedAt: row.respondedAt,
		metadata: row.metadata,
	};
}

export function effectiveState(row: InteractionRow, observedAt: string) {
	return row.status === "open" &&
		row.expiresAt !== null &&
		row.expiresAt <= observedAt
		? ("expired" as const)
		: row.status;
}

/** A draft's stored gate audit; an unreadable row reads as not reached. */
export function storedGate(
	value: unknown,
): AgentReplyDeliveryGateResult | null {
	const parsed = AgentReplyDeliveryGateResultSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

/** A request as list rows carry it: long text is shortened, never dropped. */
export function listedRequest<T extends { prompt: string }>(request: T): T {
	return {
		...request,
		prompt: fitInteractionText(request.prompt, WORK_INTERACTION_PROMPT_MAX),
	};
}

export function validInboxRow<T>(
	schema: z.ZodType<T>,
	row: unknown,
	interactionId: string,
): T[] {
	const parsed = schema.safeParse(row);
	if (parsed.success) return [parsed.data];
	console.warn("Skipped invalid Work interaction inbox row", {
		interactionId,
		issues: parsed.error.issues.slice(0, 10).map(({ path, code }) => ({
			path: path.map(String).join("."),
			code,
		})),
	});
	return [];
}

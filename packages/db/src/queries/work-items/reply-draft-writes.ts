import {
	workInteractionDeliveries,
	workInteractionReplyDrafts,
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { noteWorkItemChange } from "../../core-store/work-change";
import {
	type WorkInteractionDeliveryVia,
	type WorkInteractionReplyDraft,
	type WorkInteractionResponse,
	type WorkInteractionTargetType,
	workInteractionStoredColumns,
} from "../../schema/work-interactions";
import { recordPersistedCardResolutionEdges } from "../decision-graph-writers/card-resolution";
import {
	decisionSourcesCurrent,
	DECISION_SOURCE_CHANGED,
} from "./decision-sources";
import { selectedStoredColumns } from "./factory-state";
import { WorkControlError } from "./factory-validation";
import { getAutoReplyResponse } from "./reply-draft-reads";
import { outboundInteractionOverlays } from "./outbound-overlays";
import type { ReplyDraftDelivery } from "./reply-drafts";

/** Response `metadata.source` of an auto draft answering in the tedi's name. */
const AUTO_REPLY_SOURCE = "auto-reply";

export interface InsertReplyDraftParams {
	id: string;
	orgId: string;
	interactionId: string;
	drafterId: string;
	body: string;
	rationale: string;
	turnType?: string | null;
	/** Defaults to `review`. */
	delivery?: ReplyDraftDelivery;
	/** Delivery-gate audit (JSON); null when the gate was not reached. */
	gate?: Record<string, JsonValue> | null;
	now: string;
}

/** Trigger messages from the reply-draft insert guard, mapped to stable codes. */
function translateDraftInsertError(error: unknown): never {
	// Drizzle wraps the driver error; the trigger message sits on the cause chain.
	const messages: string[] = [];
	for (
		let current: unknown = error, depth = 0;
		current && depth < 5;
		current = current instanceof Error ? current.cause : undefined, depth++
	)
		messages.push(current instanceof Error ? current.message : String(current));
	const message = messages.join("\n");
	if (
		message.includes("reply draft request is not an open quiet human question")
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Work interaction is not an open, non-urgent decision-capture question for a user",
		);
	if (message.includes("reply drafter is not an active tedi"))
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Reply drafter is not an active tedi in the organization",
		);
	throw error;
}

export async function insertReplyDraft(
	db: DbQueryClient,
	p: InsertReplyDraftParams,
): Promise<WorkInteractionReplyDraft> {
	try {
		const [row] = await db
			.insert(workInteractionReplyDrafts)
			.values({
				id: p.id,
				orgId: p.orgId,
				interactionId: p.interactionId,
				drafterType: "tedi",
				drafterId: p.drafterId,
				body: p.body,
				rationale: p.rationale,
				turnType: p.turnType ?? null,
				delivery: p.delivery ?? "review",
				gate: p.gate ?? null,
				createdAt: p.now,
			})
			.returning();
		if (!row) throw new Error("Reply draft insert returned no row");
		return row;
	} catch (error) {
		translateDraftInsertError(error);
	}
}

export interface RecordAutoReplyDeliveryParams {
	orgId: string;
	interactionId: string;
	draftId: string;
	/** The caller: the question's asked user or its creator. */
	actor: { type: WorkInteractionTargetType; id: string };
	via: Exclude<WorkInteractionDeliveryVia, "legacy">;
	/** Id of the response when this call creates it. */
	responseId: string;
	now: string;
}

export interface AutoReplyDeliveryResult {
	response: WorkInteractionResponse;
	deliveredAt: string | null;
	deliveredVia: WorkInteractionDeliveryVia | null;
	/** False when an earlier call already recorded this draft. */
	created: boolean;
}

/**
 * An auto draft reached the asking session: answer the question in the
 * drafting tedi's name (`resolvesRequest`, `metadata.draftId`,
 * `draftOutcome: "auto"`) and record the delivery, in one batch. The
 * response-insert trigger admits only an `auto` draft of this question by
 * this tedi. Idempotent per draft: a repeat returns the stored response and
 * keeps the first delivery. A question answered meanwhile is a conflict.
 */
export async function recordAutoReplyDelivery(
	db: DbQueryClient,
	p: RecordAutoReplyDeliveryParams,
): Promise<AutoReplyDeliveryResult> {
	const [request] = await db
		.select(
			selectedStoredColumns(workInteractions, workInteractionStoredColumns),
		)
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				eq(workInteractions.id, p.interactionId),
			),
		)
		.limit(1);
	if (!request)
		throw new WorkControlError("NOT_FOUND", "Work interaction not found");
	const owns =
		(request.targetType === p.actor.type && request.targetId === p.actor.id) ||
		(request.creatorType === p.actor.type && request.creatorId === p.actor.id);
	if (!owns)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Only the question's asker or asked user records draft delivery",
		);
	// This writer bypasses respondToWorkInteraction. Never close just the
	// request of a canonical outbound draft, including automatic deliveries.
	if ((await outboundInteractionOverlays(db, p.orgId, [request.id])).length)
		throw new WorkControlError(
			"INVALID_TRANSITION",
			"Use the Outbound card to decide this draft; nothing was changed or sent.",
		);
	const [draft] = await db
		.select()
		.from(workInteractionReplyDrafts)
		.where(
			and(
				eq(workInteractionReplyDrafts.orgId, p.orgId),
				eq(workInteractionReplyDrafts.interactionId, p.interactionId),
				eq(workInteractionReplyDrafts.id, p.draftId),
			),
		)
		.limit(1);
	if (!draft) throw new WorkControlError("NOT_FOUND", "Reply draft not found");
	if (draft.delivery !== "auto")
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Only an auto reply draft answers in the tedi's name",
		);
	const existing = await getAutoReplyResponse(db, p);
	if (existing) {
		const [row] = await db
			.select()
			.from(workInteractionDeliveries)
			.where(
				and(
					eq(workInteractionDeliveries.orgId, p.orgId),
					eq(workInteractionDeliveries.responseId, existing.id),
				),
			)
			.limit(1);
		return {
			response: existing,
			deliveredAt: row?.deliveredAt ?? null,
			deliveredVia: row?.deliveredVia ?? null,
			created: false,
		};
	}
	if (request.status !== "open")
		throw new WorkControlError(
			"CONFLICT",
			"Question was answered before the draft was delivered",
		);
	noteWorkItemChange(p.orgId, request.workItemId);
	if (!(await decisionSourcesCurrent(db, p.orgId, request)))
		throw new WorkControlError("CONFLICT", DECISION_SOURCE_CHANGED);
	const { sessionId, host } = request.metadata;
	try {
		const [responses, deliveries] = await db.batch([
			db
				.insert(workInteractionResponses)
				.values({
					id: p.responseId,
					orgId: p.orgId,
					interactionId: p.interactionId,
					resolvedRequestVersion: request.version + 1,
					resolutionFence: crypto.randomUUID(),
					responderType: "tedi",
					responderId: draft.drafterId,
					body: draft.body,
					responseKind: "answer",
					resolvesRequest: true,
					metadata: {
						source: AUTO_REPLY_SOURCE,
						draftId: draft.id,
						draftOutcome: "auto",
						...(typeof sessionId === "string" ? { sessionId } : {}),
						...(typeof host === "string" ? { host } : {}),
					},
					respondedAt: p.now,
				})
				.returning(),
			db
				.insert(workInteractionDeliveries)
				.values({
					orgId: p.orgId,
					responseId: p.responseId,
					interactionId: p.interactionId,
					deliveredAt: p.now,
					deliveredVia: p.via,
					acknowledgedAt: null,
					handoffTo: null,
					handoffRef: null,
					updatedAt: p.now,
				})
				.returning(),
		]);
		const response = responses[0];
		if (!response) throw new Error("lost race");
		await recordPersistedCardResolutionEdges(db, p.orgId, response.id);
		return {
			response,
			deliveredAt: deliveries[0]?.deliveredAt ?? p.now,
			deliveredVia: deliveries[0]?.deliveredVia ?? p.via,
			created: true,
		};
	} catch (error) {
		// Two clients delivering the same draft: the first record stands.
		const raced = await getAutoReplyResponse(db, p);
		if (raced)
			return {
				response: raced,
				deliveredAt: null,
				deliveredVia: null,
				created: false,
			};
		const cause = error instanceof Error ? error.message : String(error);
		throw new WorkControlError(
			"CONFLICT",
			`Auto reply was not recorded: ${cause}`,
		);
	}
}

import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import type { DbQueryClient } from "../../query-client";
import type {
	WorkInteraction,
	WorkInteractionResponse,
} from "../../schema/work-interactions";
import { WorkControlError } from "./factory-validation";
import { getWorkInteractionResponse } from "./interaction-response-reads";
import { respondToWorkInteraction } from "./interaction-responses";

type CoordinationReply = {
	id: string;
	orgId: string;
	interactionId: string;
	expectedVersion: number;
	responderId: string;
	body: string;
	resolvesRequest: boolean;
	now: string;
};

/** A person's coordination request without routing or decision metadata. */
export function isPlainCoordinationRequest(request: WorkInteraction) {
	return (
		request.kind === "coordination" &&
		request.targetType === "user" &&
		Object.entries(request.metadata).every(
			([key, value]) =>
				value === null &&
				(key === "blockerRouting" || key === "internalRouting"),
		)
	);
}

function sameReply(stored: WorkInteractionResponse, reply: CoordinationReply) {
	return (
		stored.interactionId === reply.interactionId &&
		stored.resolvedRequestVersion === reply.expectedVersion + 1 &&
		stored.responderType === "user" &&
		stored.responderId === reply.responderId &&
		stored.responseKind === "coordination_update" &&
		stored.metadata.delivery === "none" &&
		stored.body === withoutQuotedAnswers(reply.body) &&
		Boolean(stored.resolvesRequest) === reply.resolvesRequest
	);
}

/**
 * Save one plain reply. An exact retry with the same ID returns the saved
 * reply; the same ID for another update, or a stale version, is refused.
 */
export async function replyToCoordinationRequest(
	db: DbQueryClient,
	reply: CoordinationReply,
): Promise<WorkInteractionResponse> {
	const saved = async () => {
		const stored = await getWorkInteractionResponse(db, {
			orgId: reply.orgId,
			responseId: reply.id,
		});
		if (stored && !sameReply(stored, reply))
			throw new WorkControlError(
				"CONFLICT",
				"Response ID was already used for a different update",
			);
		return stored;
	};
	const prior = await saved();
	if (prior) return prior;
	const { responderId, ...rest } = reply;
	try {
		return await respondToWorkInteraction(db, {
			...rest,
			responder: { type: "user", id: responderId },
			responseKind: "coordination_update",
			metadata: { delivery: "none" },
		});
	} catch (error) {
		// A parallel retry may have saved this reply first.
		const winner = await saved();
		if (winner) return winner;
		throw error;
	}
}

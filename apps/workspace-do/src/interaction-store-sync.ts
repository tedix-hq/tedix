import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import type { WorkInteractionDeliveryRow } from "@tedix/db/queries/work-items/interaction-deliveries";
import type {
	WorkInteraction,
	WorkInteractionResponse,
} from "@tedix/db/schema/work-interactions";
import {
	isCoordinationPilotRequest,
	isCoordinationReplay,
	type CoordinationResponse,
} from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type { DbQueryClient } from "@tedix/db/query-client";
import { WorkControlError } from "@tedix/db/queries/work-items/factory-validation";
import {
	adopt,
	drop,
	insertResponse,
	matches,
	readChild,
	readRequest,
	restore,
	type InteractionSyncHost,
} from "./interaction-store-history";

/**
 * Publish a pending local response, then adopt shared changes. A missing
 * or diverged copy is restored from the shared store page by page.
 */
export async function synchronize(
	host: InteractionSyncHost,
	db: DbQueryClient,
	orgId: string,
	interactionId: string,
) {
	const { readWorkInteractionSyncHead } =
		await import("@tedix/db/queries/work-items/interaction-sync");
	const sql = host.store(orgId);
	const pending = sql
		.exec<{ response_id: string }>(
			"SELECT response_id FROM pending_mirrors WHERE interaction_id = ?",
			interactionId,
		)
		.toArray()[0];
	if (pending) await publish(host, db, orgId, pending.response_id);

	const head = await readWorkInteractionSyncHead(db, orgId, interactionId);
	if (!head) {
		drop(host, orgId, interactionId);
		throw new WorkControlError("NOT_FOUND", "Interaction not found");
	}
	if (!isCoordinationPilotRequest(head.interaction))
		throw new Error(
			"Interaction is not a coordination request the organization store keeps",
		);
	if (matches(host, orgId, head)) return;
	if (!(await adopt(host, db, orgId, head)))
		await restore(host, db, orgId, head);
}

/**
 * Mirror one pending response. A shared winner for its version or a
 * refused publication discards the local response; the restore that
 * follows replaces it with shared history. Any other failure keeps it
 * pending for the next call.
 */
async function publish(
	host: InteractionSyncHost,
	db: DbQueryClient,
	orgId: string,
	responseId: string,
) {
	const {
		mirrorCoordinationResponse,
		readWorkInteractionSyncHead,
		readWorkInteractionResponseReceipt,
	} = await import("@tedix/db/queries/work-items/interaction-sync");
	const child = readChild(host, orgId, responseId);
	if (!child) throw new Error("Pending interaction response is missing");
	const { response } = child;
	try {
		await mirrorCoordinationResponse(db, orgId, response);
	} catch (error) {
		const head = await readWorkInteractionSyncHead(
			db,
			orgId,
			response.interactionId,
		);
		const shared = await readWorkInteractionResponseReceipt(
			db,
			orgId,
			response.id,
		);
		const taken =
			!head || head.interaction.version >= response.resolvedRequestVersion;
		if (shared.response || (!taken && !(error instanceof WorkControlError)))
			throw error;
		drop(host, orgId, response.interactionId);
		return;
	}
	host
		.store(orgId)
		.exec(
			"DELETE FROM pending_mirrors WHERE interaction_id = ?",
			response.interactionId,
		);
}

export function respond(
	host: InteractionSyncHost,
	orgId: string,
	input: CoordinationResponse,
) {
	const sql = host.store(orgId);
	if (containsCardSecret(input.body)) throw new Error("Invalid response body");
	return host.transactionSync(() => {
		const request = readRequest(sql, input.interactionId);
		if (
			!request ||
			!isCoordinationPilotRequest(request) ||
			request.targetId !== input.responderId
		)
			throw new Error(
				"Interaction is not a coordination request for this responder",
			);

		const prior = sql
			.exec<{ payload: string; interaction_id: string }>(
				"SELECT payload, interaction_id FROM responses WHERE id = ?",
				input.id,
			)
			.toArray()[0];
		if (prior) {
			const replay = JSON.parse(prior.payload) as WorkInteractionResponse;
			if (!isCoordinationReplay(replay, input))
				throw new Error("Response ID was already used for a different update");
			return { response: replay, replayed: true };
		}
		if (
			request.status !== "open" ||
			request.version !== input.expectedVersion ||
			(request.expiresAt !== null && request.expiresAt <= input.now)
		)
			throw new Error("Interaction response lost its version check");

		const version = request.version + 1;
		const resolutionFence = crypto.randomUUID();
		const response: WorkInteractionResponse = {
			id: input.id,
			orgId,
			interactionId: request.id,
			resolvedRequestVersion: version,
			resolutionFence,
			responderType: "user",
			responderId: input.responderId,
			responderSessionId: null,
			responderExternalSessionKey: null,
			body: input.body,
			responseKind: "coordination_update",
			artifactRef: null,
			artifactVersion: null,
			artifactDigest: null,
			resolvesRequest: input.resolvesRequest,
			metadata: { delivery: "none" },
			respondedAt: input.now,
		};
		const delivery: WorkInteractionDeliveryRow = {
			orgId,
			interactionId: request.id,
			responseId: response.id,
			deliveredAt: input.now,
			deliveredVia: null,
			acknowledgedAt: null,
			handoffTo: null,
			handoffRef: null,
			updatedAt: input.now,
		};
		const updated: WorkInteraction = {
			...request,
			version,
			resolutionFence,
			status: input.resolvesRequest ? "resolved" : "open",
			resolvedAt: input.resolvesRequest ? input.now : null,
		};
		const cas = sql.exec(
			"UPDATE interactions SET version = ?, payload = ? WHERE id = ? AND version = ?",
			version,
			JSON.stringify(updated),
			request.id,
			input.expectedVersion,
		);
		if (cas.rowsWritten !== 1)
			throw new Error("Interaction response lost its version check");
		insertResponse(sql, response, delivery);
		return { response, replayed: false };
	});
}

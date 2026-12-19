import { coreTable } from "../../core-store/client";
import { interactionColumns } from "./interaction-store";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	workInteractionDeliveries as d1WorkInteractionDeliveries,
	workInteractionResponses as d1WorkInteractionResponses,
	workInteractions as d1WorkInteractions,
	type WorkInteractionResponse,
} from "../../schema/work-interactions";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	sameCoordinationResponse,
	type InteractionSyncHead,
} from "../durable-sqlite/organization-interaction-rpc";
import type { WorkInteractionDeliveryRow } from "./interaction-deliveries";
import { WorkControlError } from "./factory-validation";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";

/**
 * What the organization store compares before it adopts shared changes: the
 * request row, its response count, and its receipt count and latest change.
 */
export async function readWorkInteractionSyncHead(
	db: DbQueryClient,
	orgId: string,
	interactionId: string,
): Promise<InteractionSyncHead | null> {
	const requests = coreTable(db, d1WorkInteractions);
	const responses = coreTable(db, d1WorkInteractionResponses);
	const deliveries = coreTable(db, d1WorkInteractionDeliveries);
	const [parents, responseTotals, latest, deliveryTotals] = await db.batch([
		db
			.select(interactionColumns(db))
			.from(requests)
			.where(and(eq(requests.orgId, orgId), eq(requests.id, interactionId)))
			.limit(1),
		db
			.select({ responseCount: sql<number>`count(*)`.as("response_count") })
			.from(responses)
			.where(
				and(
					eq(responses.orgId, orgId),
					eq(responses.interactionId, interactionId),
				),
			),
		db
			.select({ latestResponseId: responses.id })
			.from(responses)
			.where(
				and(
					eq(responses.orgId, orgId),
					eq(responses.interactionId, interactionId),
				),
			)
			.orderBy(desc(responses.resolvedRequestVersion))
			.limit(1),
		db
			.select({
				deliveryCount: sql<number>`count(*)`.as("delivery_count"),
				deliveryUpdatedAt: sql<string | null>`max(${deliveries.updatedAt})`.as(
					"delivery_updated_at",
				),
			})
			.from(deliveries)
			.where(
				and(
					eq(deliveries.orgId, orgId),
					eq(deliveries.interactionId, interactionId),
				),
			),
	]);
	const interaction = parents[0];
	if (!interaction) return null;
	return {
		interaction,
		responseCount: Number(responseTotals[0]?.responseCount ?? 0),
		latestResponseId: latest[0]?.latestResponseId ?? null,
		deliveryCount: Number(deliveryTotals[0]?.deliveryCount ?? 0),
		deliveryUpdatedAt: deliveryTotals[0]?.deliveryUpdatedAt ?? null,
	};
}

/** One page of shared responses after a request version, oldest first. */
export async function listWorkInteractionResponsesByVersion(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		afterVersion: number;
		throughVersion: number;
		limit: number;
	},
): Promise<WorkInteractionResponse[]> {
	const responses = coreTable(db, d1WorkInteractionResponses);
	return db
		.select()
		.from(responses)
		.where(
			and(
				eq(responses.orgId, p.orgId),
				eq(responses.interactionId, p.interactionId),
				sql`${responses.resolvedRequestVersion} > ${p.afterVersion}`,
				sql`${responses.resolvedRequestVersion} <= ${p.throughVersion}`,
			),
		)
		.orderBy(asc(responses.resolvedRequestVersion))
		.limit(p.limit);
}

/** One page of shared receipts for a request, by response ID. */
export async function listWorkInteractionDeliveriesPage(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		afterResponseId: string;
		limit: number;
	},
): Promise<WorkInteractionDeliveryRow[]> {
	const deliveries = coreTable(db, d1WorkInteractionDeliveries);
	return db
		.select()
		.from(deliveries)
		.where(
			and(
				eq(deliveries.orgId, p.orgId),
				eq(deliveries.interactionId, p.interactionId),
				sql`${deliveries.responseId} > ${p.afterResponseId}`,
			),
		)
		.orderBy(asc(deliveries.responseId))
		.limit(p.limit);
}

/** The shared response and its receipt; either may be missing. */
export async function readWorkInteractionResponseReceipt(
	db: DbQueryClient,
	orgId: string,
	responseId: string,
) {
	const responses = coreTable(db, d1WorkInteractionResponses);
	const deliveries = coreTable(db, d1WorkInteractionDeliveries);
	const [found, receipts] = await db.batch([
		db
			.select()
			.from(responses)
			.where(and(eq(responses.orgId, orgId), eq(responses.id, responseId)))
			.limit(1),
		db
			.select()
			.from(deliveries)
			.where(
				and(eq(deliveries.orgId, orgId), eq(deliveries.responseId, responseId)),
			)
			.limit(1),
	]);
	return { response: found[0] ?? null, delivery: receipts[0] ?? null };
}

/**
 * Publish an organization-store response to the shared store. It reuses the
 * shared insert's version and actor guards, and that insert writes the
 * receipt in the same batch. Returns only once both rows exist.
 */
export async function mirrorCoordinationResponse(
	db: DbQueryClient,
	orgId: string,
	response: WorkInteractionResponse,
) {
	if (
		response.orgId !== orgId ||
		response.responderType !== "user" ||
		response.responseKind !== "coordination_update" ||
		stableStringify(response.metadata) !== stableStringify({ delivery: "none" })
	)
		throw new WorkControlError(
			"INVALID_TRANSITION",
			"Invalid pilot response mirror",
		);
	const prior = await readWorkInteractionResponseReceipt(
		db,
		orgId,
		response.id,
	);
	if (prior.response) {
		if (!sameCoordinationResponse(prior.response, response))
			throw new WorkControlError(
				"CONFLICT",
				"Response ID was already used for a different update",
			);
		if (prior.delivery) return;
		// A response from before receipts shared its batch.
		await db
			.insert(coreTable(db, d1WorkInteractionDeliveries))
			.values({
				orgId,
				interactionId: response.interactionId,
				responseId: response.id,
				deliveredAt: response.respondedAt,
				updatedAt: response.respondedAt,
			})
			.onConflictDoNothing();
	} else {
		await respondToWorkInteraction(db, {
			id: response.id,
			orgId,
			interactionId: response.interactionId,
			expectedVersion: response.resolvedRequestVersion - 1,
			resolutionFence: response.resolutionFence,
			responder: { type: "user", id: response.responderId },
			responseKind: "coordination_update",
			body: response.body,
			resolvesRequest: response.resolvesRequest,
			metadata: response.metadata,
			now: response.respondedAt,
		});
	}
	const published = await readWorkInteractionResponseReceipt(
		db,
		orgId,
		response.id,
	);
	if (!published.response || !published.delivery)
		throw new Error("Interaction response receipt was not saved");
}

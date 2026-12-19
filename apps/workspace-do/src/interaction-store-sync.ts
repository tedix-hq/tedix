import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import type { WorkInteractionDeliveryRow } from "@tedix/db/queries/work-items/interaction-deliveries";
import type {
	WorkInteraction,
	WorkInteractionResponse,
} from "@tedix/db/schema/work-interactions";
import {
	INTERACTION_HISTORY_PAGE_LIMIT,
	isCoordinationPilotRequest,
	isCoordinationReplay,
	type CoordinationResponse,
	type InteractionHistory,
	type InteractionHistoryPage,
	type InteractionSnapshot,
	type InteractionSyncHead,
} from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type { DbQueryClient } from "@tedix/db/query-client";
import { WorkControlError } from "@tedix/db/queries/work-items/factory-validation";
import type { InteractionStorePilotHost } from "./organization-interaction-store";

/** Rows read from the shared store per query while adopting history. */
const ADOPTION_PAGE = 200;
type InteractionSyncHost = Pick<
	InteractionStorePilotHost,
	"store" | "transactionSync"
>;

type Child = InteractionSnapshot["children"][number];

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
		throw new Error("Interaction is outside the pilot response scope");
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

function localHead(
	host: InteractionSyncHost,
	orgId: string,
	interactionId: string,
) {
	const sql = host.store(orgId);
	const interaction = readRequest(sql, interactionId);
	if (!interaction) return null;
	const totals = sql
		.exec<{
			responseCount: number;
			maxVersion: number | null;
			deliveryCount: number;
			deliveryUpdatedAt: string | null;
		}>(
			`SELECT count(*) AS responseCount, max(version) AS maxVersion,
				count(delivery) AS deliveryCount,
				max(json_extract(delivery, '$.updatedAt')) AS deliveryUpdatedAt
			FROM responses WHERE interaction_id = ?`,
			interactionId,
		)
		.one();
	const latest = sql
		.exec<{ id: string }>(
			"SELECT id FROM responses WHERE interaction_id = ? ORDER BY version DESC LIMIT 1",
			interactionId,
		)
		.toArray()[0];
	return { interaction, ...totals, latestResponseId: latest?.id ?? null };
}

function matches(
	host: InteractionSyncHost,
	orgId: string,
	head: InteractionSyncHead,
) {
	const local = localHead(host, orgId, head.interaction.id);
	return (
		local !== null &&
		stableStringify(local.interaction) ===
			stableStringify(JSON.parse(JSON.stringify(head.interaction))) &&
		local.responseCount === head.responseCount &&
		local.latestResponseId === head.latestResponseId &&
		local.deliveryCount === head.deliveryCount &&
		local.deliveryUpdatedAt === head.deliveryUpdatedAt
	);
}

/**
 * Append shared responses newer than the copy and refresh receipts when
 * they changed. Returns false when the copy cannot be extended to match.
 */
async function adopt(
	host: InteractionSyncHost,
	db: DbQueryClient,
	orgId: string,
	head: InteractionSyncHead,
) {
	const local = localHead(host, orgId, head.interaction.id);
	if (!local || local.responseCount > head.responseCount) return false;
	const responses = await sharedResponses(
		db,
		orgId,
		head,
		local.maxVersion ?? 0,
	);
	const receiptsChanged =
		local.deliveryCount !== head.deliveryCount ||
		local.deliveryUpdatedAt !== head.deliveryUpdatedAt;
	const receipts = receiptsChanged
		? await sharedReceipts(db, orgId, head.interaction.id)
		: null;
	const sql = host.store(orgId);
	try {
		return host.transactionSync(() => {
			for (const response of responses) insert(sql, response, null);
			if (receipts) {
				sql.exec(
					"UPDATE responses SET delivery = NULL WHERE interaction_id = ?",
					head.interaction.id,
				);
				for (const receipt of receipts)
					sql.exec(
						"UPDATE responses SET delivery = ? WHERE id = ? AND interaction_id = ?",
						JSON.stringify(receipt),
						receipt.responseId,
						head.interaction.id,
					);
			}
			sql.exec(
				"UPDATE interactions SET version = ?, payload = ? WHERE id = ?",
				head.interaction.version,
				JSON.stringify(head.interaction),
				head.interaction.id,
			);
			// Roll back an adoption that still differs; the caller restores.
			if (!matches(host, orgId, head)) throw new AdoptionMismatch();
			return true;
		});
	} catch (error) {
		if (error instanceof AdoptionMismatch) return false;
		throw error;
	}
}

/**
 * Replace the copy of one request with the shared history, read page by
 * page. Used for first adoption, after a diverged or lost copy, and after
 * a discarded local response.
 */
async function restore(
	host: InteractionSyncHost,
	db: DbQueryClient,
	orgId: string,
	head: InteractionSyncHead,
) {
	const responses = await sharedResponses(db, orgId, head, 0);
	const receipts = await sharedReceipts(db, orgId, head.interaction.id);
	const byResponse = new Map(receipts.map((row) => [row.responseId, row]));
	restoreInteraction(host, orgId, {
		interaction: head.interaction,
		children: responses.map((response) => ({
			response,
			delivery: byResponse.get(response.id) ?? null,
		})),
	});
}

async function sharedResponses(
	db: DbQueryClient,
	orgId: string,
	head: InteractionSyncHead,
	afterVersion: number,
) {
	const { listWorkInteractionResponsesByVersion } =
		await import("@tedix/db/queries/work-items/interaction-sync");
	const rows: WorkInteractionResponse[] = [];
	for (let cursor = afterVersion; ;) {
		const page = await listWorkInteractionResponsesByVersion(db, {
			orgId,
			interactionId: head.interaction.id,
			afterVersion: cursor,
			// A response written after the head read belongs to the next sync.
			throughVersion: head.interaction.version,
			limit: ADOPTION_PAGE,
		});
		rows.push(...page);
		if (page.length < ADOPTION_PAGE) return rows;
		cursor = page.at(-1)!.resolvedRequestVersion;
	}
}

async function sharedReceipts(
	db: DbQueryClient,
	orgId: string,
	interactionId: string,
) {
	const { listWorkInteractionDeliveriesPage } =
		await import("@tedix/db/queries/work-items/interaction-sync");
	const rows: WorkInteractionDeliveryRow[] = [];
	for (let cursor = ""; ;) {
		const page = await listWorkInteractionDeliveriesPage(db, {
			orgId,
			interactionId,
			afterResponseId: cursor,
			limit: ADOPTION_PAGE,
		});
		rows.push(...page);
		if (page.length < ADOPTION_PAGE) return rows;
		cursor = page.at(-1)!.responseId;
	}
}

function drop(host: InteractionSyncHost, orgId: string, interactionId: string) {
	const sql = host.store(orgId);
	host.transactionSync(() => {
		sql.exec(
			"DELETE FROM pending_mirrors WHERE interaction_id = ?",
			interactionId,
		);
		sql.exec("DELETE FROM responses WHERE interaction_id = ?", interactionId);
		sql.exec("DELETE FROM interactions WHERE id = ?", interactionId);
	});
}

export function readRequest(sql: SqlStorage, interactionId: string) {
	const row = sql
		.exec<{ payload: string }>(
			"SELECT payload FROM interactions WHERE id = ?",
			interactionId,
		)
		.toArray()[0];
	return row ? (JSON.parse(row.payload) as WorkInteraction) : null;
}

function insert(
	sql: SqlStorage,
	response: WorkInteractionResponse,
	delivery: WorkInteractionDeliveryRow | null,
) {
	sql.exec(
		"INSERT INTO responses VALUES (?, ?, ?, ?, ?, ?)",
		response.id,
		response.interactionId,
		response.resolvedRequestVersion,
		response.respondedAt,
		JSON.stringify(response),
		delivery && JSON.stringify(delivery),
	);
}

export function readChild(
	host: InteractionSyncHost,
	orgId: string,
	responseId: string,
): Child | null {
	const row = host
		.store(orgId)
		.exec<{ payload: string; delivery: string | null }>(
			"SELECT payload, delivery FROM responses WHERE id = ?",
			responseId,
		)
		.toArray()[0];
	return row ? parseChild(row) : null;
}

/** One page of history from this store, ordered like the shared read. */
export function readHistory(
	host: InteractionSyncHost,
	orgId: string,
	interactionId: string,
	page: InteractionHistoryPage,
): InteractionHistory {
	const sql = host.store(orgId);
	if (
		!Number.isInteger(page.limit) ||
		page.limit < 1 ||
		page.limit > INTERACTION_HISTORY_PAGE_LIMIT
	)
		throw new Error("Invalid interaction history page size");
	const interaction = readRequest(sql, interactionId);
	if (!interaction)
		throw new WorkControlError("NOT_FOUND", "Interaction not found");
	const children = sql
		.exec<{ payload: string; delivery: string | null }>(
			`SELECT payload, delivery FROM responses
			WHERE interaction_id = ?
				AND (? IS NULL OR responded_at > ? OR (responded_at = ? AND id > ?))
			ORDER BY responded_at, id LIMIT ?`,
			interactionId,
			page.after?.at ?? null,
			page.after?.at ?? null,
			page.after?.at ?? null,
			page.after?.id ?? null,
			page.limit,
		)
		.toArray()
		.map(parseChild);
	return {
		interaction,
		responses: children.map((child) => child.response),
		deliveries: children.flatMap((child) =>
			child.delivery ? [child.delivery] : [],
		),
	};
}

/** Whole copy of one request, oldest response first. */
export function readInteraction(
	host: InteractionSyncHost,
	orgId: string,
	interactionId: string,
): InteractionSnapshot | null {
	const sql = host.store(orgId);
	const interaction = readRequest(sql, interactionId);
	if (!interaction) return null;
	return {
		interaction,
		children: sql
			.exec<{ payload: string; delivery: string | null }>(
				"SELECT payload, delivery FROM responses WHERE interaction_id = ? ORDER BY version",
				interactionId,
			)
			.toArray()
			.map(parseChild),
	};
}

/**
 * Replace one request's copy with a snapshot owned by this organization,
 * atomically. Restoring the same snapshot again changes nothing.
 */
export function restoreInteraction(
	host: InteractionSyncHost,
	orgId: string,
	snapshot: InteractionSnapshot,
) {
	const sql = host.store(orgId);
	const { interaction } = snapshot;
	if (
		interaction.orgId !== orgId ||
		snapshot.children.some(
			({ response, delivery }) =>
				response.orgId !== orgId ||
				response.interactionId !== interaction.id ||
				response.resolvedRequestVersion > interaction.version ||
				(delivery !== null &&
					(delivery.orgId !== orgId ||
						delivery.interactionId !== interaction.id ||
						delivery.responseId !== response.id)),
		)
	)
		throw new Error("Interaction snapshot ownership or version mismatch");

	const children = [...snapshot.children].sort(
		(a, b) =>
			a.response.resolvedRequestVersion - b.response.resolvedRequestVersion,
	);
	return host.transactionSync(() => {
		const current = readInteraction(host, orgId, interaction.id);
		if (
			current &&
			stableStringify(current) === stableStringify({ interaction, children })
		)
			return { replayed: true };
		sql.exec(
			"DELETE FROM pending_mirrors WHERE interaction_id = ?",
			interaction.id,
		);
		sql.exec("DELETE FROM responses WHERE interaction_id = ?", interaction.id);
		sql.exec("DELETE FROM interactions WHERE id = ?", interaction.id);
		sql.exec(
			"INSERT INTO interactions VALUES (?, ?, ?)",
			interaction.id,
			interaction.version,
			JSON.stringify(interaction),
		);
		for (const { response, delivery } of children)
			insert(sql, response, delivery);
		return { replayed: false };
	});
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
			throw new Error("Interaction is outside the pilot response scope");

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
		insert(sql, response, delivery);
		return { response, replayed: false };
	});
}

class AdoptionMismatch extends Error {}

function parseChild(row: { payload: string; delivery: string | null }): Child {
	return {
		response: JSON.parse(row.payload) as WorkInteractionResponse,
		delivery:
			row.delivery === null
				? null
				: (JSON.parse(row.delivery) as WorkInteractionDeliveryRow),
	};
}

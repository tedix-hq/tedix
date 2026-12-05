import { DurableObject } from "cloudflare:workers";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import type { WorkInteractionDeliveryRow } from "@tedix/db/queries/work-items/interaction-deliveries";
import type {
	WorkInteraction,
	WorkInteractionResponse,
} from "@tedix/db/schema/work-factory";
import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import {
	createCoreStore,
	type CoreStoreEnv,
} from "@tedix/db/core-store/client";
import {
	INTERACTION_HISTORY_PAGE_LIMIT,
	isCoordinationPilotRequest,
	isCoordinationReplay,
	sameCoordinationResponse,
	type CoordinationResponse,
	type InteractionHistory,
	type InteractionHistoryPage,
	type InteractionSnapshot,
	type InteractionSyncHead,
} from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type { DbQueryClient } from "@tedix/db/query-client";
import type {
	OrganizationApprovalRuntime,
	WorkApprovalReceipt,
} from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import { WorkControlError } from "@tedix/db/queries/work-items/factory-validation";

type StoreEnv = CoreStoreEnv & {
	ORGANIZATION_INTERACTIONS: DurableObjectNamespace;
	DO_JURISDICTION?: string;
	ORGANIZATION_INTERACTION_PILOT?: string;
};

const INDEX_PAGE_LIMIT = 50;
/** Rows read from the shared store per query while adopting history. */
const ADOPTION_PAGE = 200;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS interactions (
	id TEXT PRIMARY KEY NOT NULL,
	version INTEGER NOT NULL,
	payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS responses (
	id TEXT PRIMARY KEY NOT NULL,
	interaction_id TEXT NOT NULL REFERENCES interactions(id),
	version INTEGER NOT NULL,
	responded_at TEXT NOT NULL,
	payload TEXT NOT NULL,
	delivery TEXT,
	UNIQUE (interaction_id, version)
);
CREATE INDEX IF NOT EXISTS responses_by_time
	ON responses (interaction_id, responded_at, id);
CREATE TABLE IF NOT EXISTS pending_mirrors (
	interaction_id TEXT PRIMARY KEY NOT NULL,
	response_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_approval_receipts (
	proposal_id TEXT PRIMARY KEY NOT NULL,
	decision TEXT NOT NULL
);
`;

type Child = InteractionSnapshot["children"][number];

/**
 * The pilot organization's copy of its plain coordination requests, their
 * responses and delivery receipts. The shared store stays the published
 * record; this store owns the version check for plain updates and serves
 * history. The internal caller must verify the actor's organization
 * membership before forwarding a response.
 */
export class OrganizationInteractionStore extends DurableObject<StoreEnv> {
	#initialized = false;

	#requirePilot(orgId: string) {
		if (this.env.ORGANIZATION_INTERACTION_PILOT !== orgId)
			throw new Error("Organization interaction pilot is not enabled");
	}

	async #serialized<T>(operation: () => Promise<T>): Promise<T> {
		const result = await this.ctx.blockConcurrencyWhile(async () => {
			try {
				return { value: await operation() };
			} catch (error) {
				return { error };
			}
		});
		// Expected CAS refusals must not break the object's input gate.
		if ("error" in result) throw result.error;
		return result.value;
	}

	async #withShared<T>(operation: (db: DbQueryClient) => Promise<T>) {
		const core = await createCoreStore(this.env);
		try {
			return await operation(core.db);
		} finally {
			await core.close();
		}
	}

	#mirrorApprovalReceipt(sql: SqlStorage, receipt: WorkApprovalReceipt) {
		const decision = stableStringify(receipt.decision);
		sql.exec(
			"INSERT INTO work_approval_receipts VALUES (?, ?) ON CONFLICT DO NOTHING",
			receipt.proposal.id,
			decision,
		);
		const stored = sql
			.exec<{ decision: string }>(
				"SELECT decision FROM work_approval_receipts WHERE proposal_id = ?",
				receipt.proposal.id,
			)
			.one();
		if (stored.decision !== decision)
			throw new Error(
				"Organization Work approval receipt disagrees with the shared store",
			);
		return {
			...receipt,
			decision: JSON.parse(stored.decision) as WorkApprovalReceipt["decision"],
		};
	}

	async pilotDecideApproval(
		input: Parameters<
			OrganizationApprovalRuntime["organizationApprovalDecide"]
		>[0],
	): ReturnType<OrganizationApprovalRuntime["organizationApprovalDecide"]> {
		this.#requirePilot(input.orgId);
		const sql = this.#store(input.orgId);
		const { decidePilotWorkApproval } =
			await import("@tedix/db/queries/work-items/approvals");
		return this.#serialized(() =>
			this.#withShared(async (db) => {
				try {
					const receipt = await decidePilotWorkApproval(db, input);
					return { receipt: this.#mirrorApprovalReceipt(sql, receipt) };
				} catch (error) {
					if (!(error instanceof WorkControlError)) throw error;
					return {
						error: {
							code: error.code,
							message: error.message.slice(error.code.length + 2),
						},
					};
				}
			}),
		);
	}

	async pilotApprovalInbox(
		input: Parameters<
			OrganizationApprovalRuntime["organizationApprovalInbox"]
		>[0],
	) {
		this.#requirePilot(input.orgId);
		const sql = this.#store(input.orgId);
		const { listWorkApprovalInbox } =
			await import("@tedix/db/queries/work-items/approvals");
		const page = await this.#withShared((db) =>
			listWorkApprovalInbox(db, input),
		);
		for (const row of page.data) {
			if (row.decision.id !== null)
				row.decision = this.#mirrorApprovalReceipt(sql, row).decision;
		}
		return page;
	}

	/** Bring the copy level with the shared store, then read one history page. */
	async pilotRead(
		orgId: string,
		interactionId: string,
		page: InteractionHistoryPage,
	): Promise<InteractionHistory> {
		this.#requirePilot(orgId);
		return this.#serialized(() =>
			this.#withShared(async (db) => {
				await this.#synchronize(db, orgId, interactionId);
				return this.readHistory(orgId, interactionId, page);
			}),
		);
	}

	/**
	 * Version-checked plain update. Success means this store and the shared
	 * store both hold the response and its delivery receipt; an exact retry
	 * with the same response ID returns the same response.
	 */
	async pilotRespond(orgId: string, input: CoordinationResponse) {
		this.#requirePilot(orgId);
		const { readWorkInteractionResponseReceipt, mirrorCoordinationResponse } =
			await import("@tedix/db/queries/work-items/interactions");
		return this.#serialized(() =>
			this.#withShared(async (db) => {
				await this.#synchronize(db, orgId, input.interactionId);
				const result = this.ctx.storage.transactionSync(() => {
					const result = this.respond(orgId, input);
					if (!result.replayed)
						this.#store(orgId).exec(
							"INSERT INTO pending_mirrors VALUES (?, ?)",
							input.interactionId,
							input.id,
						);
					return result;
				});
				await this.#synchronize(db, orgId, input.interactionId);
				let published = await readWorkInteractionResponseReceipt(
					db,
					orgId,
					result.response.id,
				);
				if (published.response && !published.delivery) {
					// A published response without its receipt: write the receipt.
					await mirrorCoordinationResponse(db, orgId, published.response);
					await this.#synchronize(db, orgId, input.interactionId);
					published = await readWorkInteractionResponseReceipt(
						db,
						orgId,
						result.response.id,
					);
				}
				const local = this.#child(orgId, result.response.id);
				if (
					!published.response ||
					!sameCoordinationResponse(published.response, result.response) ||
					!local
				)
					throw new Error("Interaction response lost its version check");
				if (!published.delivery || !local.delivery)
					throw new Error("Interaction response receipt was not saved");
				const request = this.#request(this.#store(orgId), input.interactionId)!;
				return { ...result, request };
			}),
		);
	}

	/**
	 * Publish a pending local response, then adopt shared changes. A missing
	 * or diverged copy is restored from the shared store page by page.
	 */
	async #synchronize(db: DbQueryClient, orgId: string, interactionId: string) {
		const { readWorkInteractionSyncHead } =
			await import("@tedix/db/queries/work-items/interactions");
		const sql = this.#store(orgId);
		const pending = sql
			.exec<{ response_id: string }>(
				"SELECT response_id FROM pending_mirrors WHERE interaction_id = ?",
				interactionId,
			)
			.toArray()[0];
		if (pending) await this.#publish(db, orgId, pending.response_id);

		const head = await readWorkInteractionSyncHead(db, orgId, interactionId);
		if (!head) {
			this.#drop(orgId, interactionId);
			throw new WorkControlError("NOT_FOUND", "Interaction not found");
		}
		if (!isCoordinationPilotRequest(head.interaction))
			throw new Error("Interaction is outside the pilot response scope");
		if (this.#matches(orgId, head)) return;
		if (!(await this.#adopt(db, orgId, head)))
			await this.#restore(db, orgId, head);
	}

	/**
	 * Mirror one pending response. A shared winner for its version or a
	 * refused publication discards the local response; the restore that
	 * follows replaces it with shared history. Any other failure keeps it
	 * pending for the next call.
	 */
	async #publish(db: DbQueryClient, orgId: string, responseId: string) {
		const {
			mirrorCoordinationResponse,
			readWorkInteractionSyncHead,
			readWorkInteractionResponseReceipt,
		} = await import("@tedix/db/queries/work-items/interactions");
		const child = this.#child(orgId, responseId);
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
			this.#drop(orgId, response.interactionId);
			return;
		}
		this.#store(orgId).exec(
			"DELETE FROM pending_mirrors WHERE interaction_id = ?",
			response.interactionId,
		);
	}

	#localHead(orgId: string, interactionId: string) {
		const sql = this.#store(orgId);
		const interaction = this.#request(sql, interactionId);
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

	#matches(orgId: string, head: InteractionSyncHead) {
		const local = this.#localHead(orgId, head.interaction.id);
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
	async #adopt(db: DbQueryClient, orgId: string, head: InteractionSyncHead) {
		const local = this.#localHead(orgId, head.interaction.id);
		if (!local || local.responseCount > head.responseCount) return false;
		const responses = await this.#sharedResponses(
			db,
			orgId,
			head,
			local.maxVersion ?? 0,
		);
		const receiptsChanged =
			local.deliveryCount !== head.deliveryCount ||
			local.deliveryUpdatedAt !== head.deliveryUpdatedAt;
		const receipts = receiptsChanged
			? await this.#sharedReceipts(db, orgId, head.interaction.id)
			: null;
		const sql = this.#store(orgId);
		try {
			return this.ctx.storage.transactionSync(() => {
				for (const response of responses) this.#insert(sql, response, null);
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
				if (!this.#matches(orgId, head)) throw new AdoptionMismatch();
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
	async #restore(db: DbQueryClient, orgId: string, head: InteractionSyncHead) {
		const responses = await this.#sharedResponses(db, orgId, head, 0);
		const receipts = await this.#sharedReceipts(db, orgId, head.interaction.id);
		const byResponse = new Map(receipts.map((row) => [row.responseId, row]));
		this.restoreInteraction(orgId, {
			interaction: head.interaction,
			children: responses.map((response) => ({
				response,
				delivery: byResponse.get(response.id) ?? null,
			})),
		});
	}

	async #sharedResponses(
		db: DbQueryClient,
		orgId: string,
		head: InteractionSyncHead,
		afterVersion: number,
	) {
		const { listWorkInteractionResponsesByVersion } =
			await import("@tedix/db/queries/work-items/interactions");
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

	async #sharedReceipts(
		db: DbQueryClient,
		orgId: string,
		interactionId: string,
	) {
		const { listWorkInteractionDeliveriesPage } =
			await import("@tedix/db/queries/work-items/interactions");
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

	#drop(orgId: string, interactionId: string) {
		const sql = this.#store(orgId);
		this.ctx.storage.transactionSync(() => {
			sql.exec(
				"DELETE FROM pending_mirrors WHERE interaction_id = ?",
				interactionId,
			);
			sql.exec("DELETE FROM responses WHERE interaction_id = ?", interactionId);
			sql.exec("DELETE FROM interactions WHERE id = ?", interactionId);
		});
	}

	#store(orgId: string) {
		const expected = durableObjectIdFromName(
			this.env.ORGANIZATION_INTERACTIONS,
			this.env,
			`org:${orgId}`,
		);
		if (!orgId || !expected.equals(this.ctx.id))
			throw new Error("Interaction store organization mismatch");
		const { sql } = this.ctx.storage;
		if (!this.#initialized) {
			sql.exec(SCHEMA);
			this.#initialized = true;
		}
		return sql;
	}

	#request(sql: SqlStorage, interactionId: string) {
		const row = sql
			.exec<{ payload: string }>(
				"SELECT payload FROM interactions WHERE id = ?",
				interactionId,
			)
			.toArray()[0];
		return row ? (JSON.parse(row.payload) as WorkInteraction) : null;
	}

	#insert(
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

	#child(orgId: string, responseId: string): Child | null {
		const row = this.#store(orgId)
			.exec<{ payload: string; delivery: string | null }>(
				"SELECT payload, delivery FROM responses WHERE id = ?",
				responseId,
			)
			.toArray()[0];
		return row ? parseChild(row) : null;
	}

	/** One page of history from this store, ordered like the shared read. */
	readHistory(
		orgId: string,
		interactionId: string,
		page: InteractionHistoryPage,
	): InteractionHistory {
		const sql = this.#store(orgId);
		if (
			!Number.isInteger(page.limit) ||
			page.limit < 1 ||
			page.limit > INTERACTION_HISTORY_PAGE_LIMIT
		)
			throw new Error("Invalid interaction history page size");
		const interaction = this.#request(sql, interactionId);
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
	readInteraction(
		orgId: string,
		interactionId: string,
	): InteractionSnapshot | null {
		const sql = this.#store(orgId);
		const interaction = this.#request(sql, interactionId);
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

	listInteractionIndex(orgId: string, afterId: string, limit: number) {
		const sql = this.#store(orgId);
		if (!Number.isInteger(limit) || limit < 1 || limit > INDEX_PAGE_LIMIT)
			throw new Error("Invalid interaction index page size");
		const rows = sql
			.exec<
				Pick<
					WorkInteraction,
					"id" | "version" | "status" | "dueAt" | "createdAt"
				>
			>(
				`SELECT id, version, json_extract(payload, '$.status') AS status,
					json_extract(payload, '$.dueAt') AS dueAt,
					json_extract(payload, '$.createdAt') AS createdAt
				FROM interactions WHERE id > ? ORDER BY id LIMIT ?`,
				afterId,
				limit + 1,
			)
			.toArray();
		const entries = rows.slice(0, limit);
		return {
			orgId,
			entries,
			next: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
		};
	}

	/**
	 * Replace one request's copy with a snapshot owned by this organization,
	 * atomically. Restoring the same snapshot again changes nothing.
	 */
	restoreInteraction(orgId: string, snapshot: InteractionSnapshot) {
		const sql = this.#store(orgId);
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
		return this.ctx.storage.transactionSync(() => {
			const current = this.readInteraction(orgId, interaction.id);
			if (
				current &&
				stableStringify(current) === stableStringify({ interaction, children })
			)
				return { replayed: true };
			sql.exec(
				"DELETE FROM pending_mirrors WHERE interaction_id = ?",
				interaction.id,
			);
			sql.exec(
				"DELETE FROM responses WHERE interaction_id = ?",
				interaction.id,
			);
			sql.exec("DELETE FROM interactions WHERE id = ?", interaction.id);
			sql.exec(
				"INSERT INTO interactions VALUES (?, ?, ?)",
				interaction.id,
				interaction.version,
				JSON.stringify(interaction),
			);
			for (const { response, delivery } of children)
				this.#insert(sql, response, delivery);
			return { replayed: false };
		});
	}

	respond(orgId: string, input: CoordinationResponse) {
		const sql = this.#store(orgId);
		if (containsCardSecret(input.body))
			throw new Error("Invalid response body");
		return this.ctx.storage.transactionSync(() => {
			const request = this.#request(sql, input.interactionId);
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
					throw new Error(
						"Response ID was already used for a different update",
					);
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
			this.#insert(sql, response, delivery);
			return { response, replayed: false };
		});
	}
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

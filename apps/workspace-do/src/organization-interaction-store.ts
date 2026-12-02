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
	mirrorCoordinationResponse,
	readWorkInteractionSnapshot,
} from "@tedix/db/queries/work-items/interactions";
import {
	isCoordinationPilotRequest,
	type InteractionSnapshot,
	type CoordinationResponse,
} from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type { DbQueryClient } from "@tedix/db/query-client";
import { WorkControlError } from "@tedix/db/queries/work-items/factory-validation";

type StoreEnv = CoreStoreEnv & {
	ORGANIZATION_INTERACTIONS: DurableObjectNamespace;
	DO_JURISDICTION?: string;
	ORGANIZATION_INTERACTION_PILOT?: string;
};

const HISTORY_LIMIT = 100;
const INDEX_PAGE_LIMIT = 50;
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
	payload TEXT NOT NULL,
	delivery TEXT,
	UNIQUE (interaction_id, version)
);
CREATE TABLE IF NOT EXISTS pending_mirrors (
	interaction_id TEXT PRIMARY KEY NOT NULL,
	response_id TEXT NOT NULL
);
`;

/**
 * Source pilot for plain coordination requests. The internal caller must
 * verify the actor's organization membership before forwarding a response.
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

	/** Serialize adoption, local CAS and mirror recovery across RPC awaits. */
	pilotRead(orgId: string, interactionId: string) {
		this.#requirePilot(orgId);
		return this.#serialized(async () => {
			const core = createCoreStore(this.env);
			try {
				await this.#synchronize(core.db, orgId, interactionId);
				return this.readInteraction(orgId, interactionId)!;
			} finally {
				await core.close();
			}
		});
	}

	pilotRespond(orgId: string, input: CoordinationResponse) {
		this.#requirePilot(orgId);
		return this.#serialized(async () => {
			const core = createCoreStore(this.env);
			try {
				await this.#synchronize(core.db, orgId, input.interactionId);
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
				await this.#synchronize(core.db, orgId, input.interactionId);
				const current = this.readInteraction(orgId, input.interactionId)!;
				if (
					!current.children.some(
						({ response }) => response.id === result.response.id,
					)
				)
					throw new Error(
						"Interaction response lost its shared-store version check",
					);
				return { ...result, request: current.interaction };
			} finally {
				await core.close();
			}
		});
	}

	async #synchronize(db: DbQueryClient, orgId: string, interactionId: string) {
		const sql = this.#store(orgId);
		let shared = await readWorkInteractionSnapshot(db, orgId, interactionId);
		if (!isCoordinationPilotRequest(shared.interaction))
			throw new Error("Interaction is outside the pilot response scope");
		const pending = sql
			.exec<{ response_id: string }>(
				"SELECT response_id FROM pending_mirrors WHERE interaction_id = ?",
				interactionId,
			)
			.toArray()[0];
		if (pending) {
			const response = this.readInteraction(
				orgId,
				interactionId,
			)!.children.find(
				({ response }) => response.id === pending.response_id,
			)!.response;
			try {
				await mirrorCoordinationResponse(db, orgId, response);
			} catch (error) {
				shared = await readWorkInteractionSnapshot(db, orgId, interactionId);
				// Discard only an unpublished response after a shared winner or a
				// refused publication. Otherwise keep the pending row for recovery.
				if (
					(!(error instanceof WorkControlError) &&
						shared.interaction.version < response.resolvedRequestVersion) ||
					shared.children.some((child) => child.response.id === response.id)
				)
					throw error;
			}
			shared = await readWorkInteractionSnapshot(db, orgId, interactionId);
		}
		if (!isCoordinationPilotRequest(shared.interaction))
			throw new Error("Interaction is outside the pilot response scope");
		this.ctx.storage.transactionSync(() => {
			if (
				stableStringify(this.readInteraction(orgId, interactionId)) !==
				stableStringify(shared)
			) {
				sql.exec(
					"DELETE FROM responses WHERE interaction_id = ?",
					interactionId,
				);
				sql.exec("DELETE FROM interactions WHERE id = ?", interactionId);
				this.restoreInteraction(orgId, shared);
			}
			sql.exec(
				"DELETE FROM pending_mirrors WHERE interaction_id = ?",
				interactionId,
			);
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
				.map(({ payload, delivery }) => ({
					response: JSON.parse(payload) as WorkInteractionResponse,
					delivery:
						delivery === null
							? null
							: (JSON.parse(delivery) as WorkInteractionDeliveryRow),
				})),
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

	/** Restore into an empty slot. An exact replay is safe, including after a lost reply. */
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
		if (snapshot.children.length > HISTORY_LIMIT)
			throw new Error("Interaction history exceeds pilot limit");

		const children = [...snapshot.children].sort(
			(a, b) =>
				a.response.resolvedRequestVersion - b.response.resolvedRequestVersion,
		);
		return this.ctx.storage.transactionSync(() => {
			const current = this.readInteraction(orgId, interaction.id);
			if (current) {
				if (
					stableStringify(current) !==
					stableStringify({ interaction, children })
				)
					throw new Error(
						"Interaction restore would overwrite existing history",
					);
				return { replayed: true };
			}
			sql.exec(
				"INSERT INTO interactions VALUES (?, ?, ?)",
				interaction.id,
				interaction.version,
				JSON.stringify(interaction),
			);
			for (const { response, delivery } of children)
				sql.exec(
					"INSERT INTO responses VALUES (?, ?, ?, ?, ?)",
					response.id,
					interaction.id,
					response.resolvedRequestVersion,
					JSON.stringify(response),
					delivery && JSON.stringify(delivery),
				);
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
				.exec<{ payload: string }>(
					"SELECT payload FROM responses WHERE id = ?",
					input.id,
				)
				.toArray()[0];
			if (prior) {
				const replay = JSON.parse(prior.payload) as WorkInteractionResponse;
				if (
					replay.interactionId !== input.interactionId ||
					replay.resolvedRequestVersion !== input.expectedVersion + 1 ||
					replay.responderType !== "user" ||
					replay.responderId !== input.responderId ||
					replay.responseKind !== "coordination_update" ||
					replay.metadata.delivery !== "none" ||
					replay.body !== input.body ||
					replay.resolvesRequest !== input.resolvesRequest
				)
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
			const { count } = sql
				.exec<{ count: number }>(
					"SELECT count(*) AS count FROM responses WHERE interaction_id = ?",
					request.id,
				)
				.one();
			if (count >= HISTORY_LIMIT)
				throw new Error("Interaction history exceeds pilot limit");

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
			sql.exec(
				"INSERT INTO responses VALUES (?, ?, ?, ?, ?)",
				response.id,
				request.id,
				version,
				JSON.stringify(response),
				JSON.stringify(delivery),
			);
			return { response, replayed: false };
		});
	}
}

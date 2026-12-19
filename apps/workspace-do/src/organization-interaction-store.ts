import { DurableObject } from "cloudflare:workers";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import {
	createCoreStore,
	type CoreStoreEnv,
} from "@tedix/db/core-store/client";
import type { WorkInteraction } from "@tedix/db/schema/work-interactions";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	sameCoordinationResponse,
	type CoordinationResponse,
	type InteractionHistory,
	type InteractionHistoryPage,
	type InteractionSnapshot,
} from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type {
	OrganizationApprovalRuntime,
	TediApprovalProposalPayload,
	WorkApprovalReceipt,
} from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import { WorkControlError } from "@tedix/db/queries/work-items/factory-validation";
import { ATTEMPT_LEASE_SCHEMA } from "./organization-attempt-lease";
import { WORK_STATE_SCHEMA } from "./organization-work-state";
import { MACHINE_STATE_SCHEMA } from "./organization-machine-schema";
import { WORK_RECORD_SCHEMA } from "./organization-work-record-schema";
import * as attempts from "./interaction-store-attempts";
import * as machines from "./interaction-store-machines";
import * as workRecords from "./interaction-store-work-records";
import * as sync from "./interaction-store-sync";
import {
	dispatchShadowOrganizations,
	type DispatchShadowSampleInput,
} from "@tedix/db/queries/durable-sqlite/organization-dispatch-shadow-rpc";

type StoreEnv = CoreStoreEnv & {
	ORGANIZATION_INTERACTIONS: DurableObjectNamespace;
	DO_JURISDICTION?: string;
	ORGANIZATION_INTERACTION_PILOT?: string;
};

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
CREATE TABLE IF NOT EXISTS tedi_approval_proposals (
	request_id TEXT PRIMARY KEY NOT NULL,
	payload TEXT NOT NULL
);
${ATTEMPT_LEASE_SCHEMA}
${WORK_STATE_SCHEMA}
${MACHINE_STATE_SCHEMA}
${WORK_RECORD_SCHEMA}`;

export interface InteractionStorePilotHost {
	requirePilot(orgId: string): void;
	store(orgId: string): SqlStorage;
	serialized<T>(operation: () => Promise<T>): Promise<T>;
	withShared<T>(operation: (db: DbQueryClient) => Promise<T>): Promise<T>;
	transactionSync<T>(operation: () => T): T;
}

/**
 * The pilot organization's copy of its plain coordination requests, their
 * responses and delivery receipts. The shared store stays the published
 * record; this store owns the version check for plain updates and serves
 * history. The internal caller must verify the actor's organization
 * membership before forwarding a response.
 */
export class OrganizationInteractionStore extends DurableObject<StoreEnv> {
	#initialized = false;

	readonly #pilotHost: InteractionStorePilotHost = {
		requirePilot: (orgId) => this.#requirePilot(orgId),
		store: (orgId) => this.#store(orgId),
		serialized: (operation) => this.#serialized(operation),
		withShared: (operation) => this.#withShared(operation),
		transactionSync: (operation) => this.ctx.storage.transactionSync(operation),
	};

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

	async pilotDispatchShadowSample(input: DispatchShadowSampleInput) {
		if (!dispatchShadowOrganizations(this.env).includes(input.orgId))
			throw new Error("Organization dispatch shadow is unavailable");
		this.#store(input.orgId);
		const { readDispatchShadowSource, readDispatchShadowReference } =
			await import("@tedix/db/queries/work-items/dispatch-shadow");
		const { recordDispatchShadowSample } =
			await import("./organization-dispatch-shadow");
		return this.#withShared(async (db) => {
			const source = await readDispatchShadowSource(db, input);
			const reference = source
				? await readDispatchShadowReference(db, input)
				: null;
			return recordDispatchShadowSample(
				this.ctx.storage,
				input,
				source,
				reference,
			);
		});
	}

	pilotAttemptClaim(input: Parameters<typeof attempts.pilotAttemptClaim>[1]) {
		return attempts.pilotAttemptClaim(this.#pilotHost, input);
	}

	pilotAttemptConfirm(
		input: Parameters<typeof attempts.pilotAttemptConfirm>[1],
	) {
		return attempts.pilotAttemptConfirm(this.#pilotHost, input);
	}

	pilotAttemptRelease(
		input: Parameters<typeof attempts.pilotAttemptRelease>[1],
	) {
		return attempts.pilotAttemptRelease(this.#pilotHost, input);
	}

	pilotAttemptHeartbeat(
		input: Parameters<typeof attempts.pilotAttemptHeartbeat>[1],
	) {
		return attempts.pilotAttemptHeartbeat(this.#pilotHost, input);
	}

	pilotAttemptPause(input: Parameters<typeof attempts.pilotAttemptPause>[1]) {
		return attempts.pilotAttemptPause(this.#pilotHost, input);
	}

	pilotAttemptResume(input: Parameters<typeof attempts.pilotAttemptResume>[1]) {
		return attempts.pilotAttemptResume(this.#pilotHost, input);
	}

	pilotAttemptReplay(input: Parameters<typeof attempts.pilotAttemptReplay>[1]) {
		return attempts.pilotAttemptReplay(this.#pilotHost, input);
	}

	pilotAttemptSettle(input: Parameters<typeof attempts.pilotAttemptSettle>[1]) {
		return attempts.pilotAttemptSettle(this.#pilotHost, input);
	}

	pilotResourceReserve(
		input: Parameters<typeof attempts.pilotResourceReserve>[1],
	) {
		return attempts.pilotResourceReserve(this.#pilotHost, input);
	}

	pilotAgentSessionRecord(
		input: Parameters<typeof attempts.pilotAgentSessionRecord>[1],
	) {
		return attempts.pilotAgentSessionRecord(this.#pilotHost, input);
	}

	pilotAgentSessionRevoke(
		input: Parameters<typeof attempts.pilotAgentSessionRevoke>[1],
	) {
		return attempts.pilotAgentSessionRevoke(this.#pilotHost, input);
	}

	pilotAgentSessionEntry(
		input: Parameters<typeof attempts.pilotAgentSessionEntry>[1],
	) {
		return attempts.pilotAgentSessionEntry(this.#pilotHost, input);
	}

	pilotMachineCallCreate(
		input: Parameters<typeof machines.pilotMachineCallCreate>[1],
	) {
		return machines.pilotMachineCallCreate(this.#pilotHost, input);
	}

	pilotMachineCallRead(
		input: Parameters<typeof machines.pilotMachineCallRead>[1],
	) {
		return machines.pilotMachineCallRead(this.#pilotHost, input);
	}

	pilotMachineCallsList(
		input: Parameters<typeof machines.pilotMachineCallsList>[1],
	) {
		return machines.pilotMachineCallsList(this.#pilotHost, input);
	}

	pilotMachineCommandStop(
		input: Parameters<typeof machines.pilotMachineCommandStop>[1],
	) {
		return machines.pilotMachineCommandStop(this.#pilotHost, input);
	}

	pilotMachineCommandRecover(
		input: Parameters<typeof machines.pilotMachineCommandRecover>[1],
	) {
		return machines.pilotMachineCommandRecover(this.#pilotHost, input);
	}

	pilotMachineClaim(input: Parameters<typeof machines.pilotMachineClaim>[1]) {
		return machines.pilotMachineClaim(this.#pilotHost, input);
	}

	pilotMachineLeaseAcquire(
		input: Parameters<typeof machines.pilotMachineLeaseAcquire>[1],
	) {
		return machines.pilotMachineLeaseAcquire(this.#pilotHost, input);
	}

	pilotWorkstationLeasePayloadPut(
		input: Parameters<typeof machines.pilotWorkstationLeasePayloadPut>[1],
	) {
		return machines.pilotWorkstationLeasePayloadPut(this.#pilotHost, input);
	}

	saveWorkstationLeaseRefs(
		input: Parameters<typeof machines.saveWorkstationLeaseRefs>[1],
	) {
		return machines.saveWorkstationLeaseRefs(this.#pilotHost, input);
	}

	readWorkstationLeaseRefs(
		input: Parameters<typeof machines.readWorkstationLeaseRefs>[1],
	) {
		return machines.readWorkstationLeaseRefs(this.#pilotHost, input);
	}

	pilotWorkstationLeaseSync(
		input: Parameters<typeof machines.pilotWorkstationLeaseSync>[1],
	) {
		return machines.pilotWorkstationLeaseSync(this.#pilotHost, input);
	}

	pilotMachineStateExport(
		input: Parameters<typeof machines.pilotMachineStateExport>[1],
	) {
		return machines.pilotMachineStateExport(this.#pilotHost, input);
	}

	pilotMachineStateRestore(
		input: Parameters<typeof machines.pilotMachineStateRestore>[1],
	) {
		return machines.pilotMachineStateRestore(this.#pilotHost, input);
	}

	pilotWorkRecordSync(
		input: Parameters<typeof workRecords.pilotWorkRecordSync>[1],
	) {
		return workRecords.pilotWorkRecordSync(this.#pilotHost, input);
	}

	pilotWorkRecordParity(
		input: Parameters<typeof workRecords.pilotWorkRecordParity>[1],
	) {
		return workRecords.pilotWorkRecordParity(this.#pilotHost, input);
	}

	pilotWorkRecordExport(
		input: Parameters<typeof workRecords.pilotWorkRecordExport>[1],
	) {
		return workRecords.pilotWorkRecordExport(this.#pilotHost, input);
	}

	pilotWorkRecordRestore(
		input: Parameters<typeof workRecords.pilotWorkRecordRestore>[1],
	) {
		return workRecords.pilotWorkRecordRestore(this.#pilotHost, input);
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
					const prefix = `${error.code}: `;
					return {
						error: {
							code: error.code,
							message: error.message.startsWith(prefix)
								? error.message.slice(prefix.length)
								: error.message,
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
			await import("@tedix/db/queries/work-items/approval-reads");
		const page = await this.#withShared((db) =>
			listWorkApprovalInbox(db, input),
		);
		for (const row of page.data) {
			if (row.decision.id !== null)
				row.decision = this.#mirrorApprovalReceipt(sql, row).decision;
		}
		return page;
	}

	/** Store the exact pending proposal before it is published or reviewed. */
	async pilotTediApprovalPayloads(
		orgId: string,
		proposals: TediApprovalProposalPayload[],
	) {
		this.#requirePilot(orgId);
		const sql = this.#store(orgId);
		return this.ctx.storage.transactionSync(() =>
			proposals.map(({ id, payload }) => {
				if (
					payload.kind !== "home_tool_write" ||
					payload.organizationId !== orgId
				)
					throw new Error("Tedi approval proposal is outside the pilot scope");
				const encoded = stableStringify(payload);
				sql.exec(
					"INSERT INTO tedi_approval_proposals VALUES (?, ?) ON CONFLICT DO NOTHING",
					id,
					encoded,
				);
				const stored = sql
					.exec<{ payload: string }>(
						"SELECT payload FROM tedi_approval_proposals WHERE request_id = ?",
						id,
					)
					.one();
				if (stored.payload !== encoded)
					throw new Error("Tedi approval proposal payload changed");
				return {
					id,
					payload: JSON.parse(
						stored.payload,
					) as TediApprovalProposalPayload["payload"],
				};
			}),
		);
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
				await sync.synchronize(this.#pilotHost, db, orgId, interactionId);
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
			await import("@tedix/db/queries/work-items/interaction-sync");
		return this.#serialized(() =>
			this.#withShared(async (db) => {
				await sync.synchronize(this.#pilotHost, db, orgId, input.interactionId);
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
				await sync.synchronize(this.#pilotHost, db, orgId, input.interactionId);
				let published = await readWorkInteractionResponseReceipt(
					db,
					orgId,
					result.response.id,
				);
				if (published.response && !published.delivery) {
					// A published response without its receipt: write the receipt.
					await mirrorCoordinationResponse(db, orgId, published.response);
					await sync.synchronize(
						this.#pilotHost,
						db,
						orgId,
						input.interactionId,
					);
					published = await readWorkInteractionResponseReceipt(
						db,
						orgId,
						result.response.id,
					);
				}
				const local = sync.readChild(
					this.#pilotHost,
					orgId,
					result.response.id,
				);
				if (
					!published.response ||
					!sameCoordinationResponse(published.response, result.response) ||
					!local
				)
					throw new Error("Interaction response lost its version check");
				if (!published.delivery || !local.delivery)
					throw new Error("Interaction response receipt was not saved");
				const request = sync.readRequest(
					this.#store(orgId),
					input.interactionId,
				)!;
				return { ...result, request };
			}),
		);
	}

	readHistory(
		orgId: string,
		interactionId: string,
		page: InteractionHistoryPage,
	) {
		return sync.readHistory(this.#pilotHost, orgId, interactionId, page);
	}

	readInteraction(orgId: string, interactionId: string) {
		return sync.readInteraction(this.#pilotHost, orgId, interactionId);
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

	restoreInteraction(orgId: string, snapshot: InteractionSnapshot) {
		return sync.restoreInteraction(this.#pilotHost, orgId, snapshot);
	}

	respond(orgId: string, input: CoordinationResponse) {
		return sync.respond(this.#pilotHost, orgId, input);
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
}

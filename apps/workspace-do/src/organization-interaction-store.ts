import { DurableObject } from "cloudflare:workers";
import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import {
	createCoreStore,
	type CoreStoreEnv,
} from "@tedix/db/core-store/client";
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
} from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import { WorkControlError } from "@tedix/db/queries/work-items/factory-validation";
import {
	INTERACTION_STORE_SCHEMA,
	mirrorApprovalReceipt,
	recordPendingMirror,
	saveTediApprovalPayloads,
} from "./interaction-store-queries";
import * as attempts from "./interaction-store-attempts";
import * as machines from "./interaction-store-machines";
import * as workRecords from "./interaction-store-work-records";
import * as history from "./interaction-store-history";
import * as sync from "./interaction-store-sync";
import { storeCensus } from "./organization-store-census";

type StoreEnv = CoreStoreEnv & {
	ORGANIZATION_INTERACTIONS: DurableObjectNamespace;
	DO_JURISDICTION?: string;
};

export interface InteractionStorePilotHost {
	store(orgId: string): SqlStorage;
	serialized<T>(operation: () => Promise<T>): Promise<T>;
	withShared<T>(operation: (db: DbQueryClient) => Promise<T>): Promise<T>;
	transactionSync<T>(operation: () => T): T;
}

/**
 * One organization's copy of its plain coordination requests, their responses
 * and delivery receipts. The API decides which organizations use it. The shared store stays the published
 * record; this store owns the version check for plain updates and serves
 * history. The internal caller must verify the actor's organization
 * membership before forwarding a response.
 */
export class OrganizationInteractionStore extends DurableObject<StoreEnv> {
	#initialized = false;

	readonly #pilotHost: InteractionStorePilotHost = {
		store: (orgId) => this.#store(orgId),
		serialized: (operation) => this.#serialized(operation),
		withShared: (operation) => this.#withShared(operation),
		transactionSync: (operation) => this.ctx.storage.transactionSync(operation),
	};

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

	/** Counts only, without applying the schema or naming the organization. */
	census() {
		return storeCensus(this.ctx.storage.sql);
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

	pilotMachineTediCalls(
		input: Parameters<typeof machines.pilotMachineTediCalls>[1],
	) {
		return machines.pilotMachineTediCalls(this.#pilotHost, input);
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

	async pilotDecideApproval(
		input: Parameters<
			OrganizationApprovalRuntime["organizationApprovalDecide"]
		>[0],
	): ReturnType<OrganizationApprovalRuntime["organizationApprovalDecide"]> {
		const sql = this.#store(input.orgId);
		const { decidePilotWorkApproval } =
			await import("@tedix/db/queries/work-items/approvals");
		return this.#serialized(() =>
			this.#withShared(async (db) => {
				try {
					const receipt = await decidePilotWorkApproval(db, input);
					return { receipt: mirrorApprovalReceipt(sql, receipt) };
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
		const sql = this.#store(input.orgId);
		const { listWorkApprovalInbox } =
			await import("@tedix/db/queries/work-items/approval-reads");
		const page = await this.#withShared((db) =>
			listWorkApprovalInbox(db, input),
		);
		for (const row of page.data) {
			if (row.decision.id !== null)
				row.decision = mirrorApprovalReceipt(sql, row).decision;
		}
		return page;
	}

	/** Store the exact pending proposal before it is published or reviewed. */
	async pilotTediApprovalPayloads(
		orgId: string,
		proposals: TediApprovalProposalPayload[],
	) {
		const sql = this.#store(orgId);
		return this.ctx.storage.transactionSync(() =>
			saveTediApprovalPayloads(sql, orgId, proposals),
		);
	}

	/** Bring the copy level with the shared store, then read one history page. */
	async pilotRead(
		orgId: string,
		interactionId: string,
		page: InteractionHistoryPage,
	): Promise<InteractionHistory> {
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
		const { readWorkInteractionResponseReceipt, mirrorCoordinationResponse } =
			await import("@tedix/db/queries/work-items/interaction-sync");
		return this.#serialized(() =>
			this.#withShared(async (db) => {
				await sync.synchronize(this.#pilotHost, db, orgId, input.interactionId);
				const result = this.ctx.storage.transactionSync(() => {
					const result = this.respond(orgId, input);
					if (!result.replayed)
						recordPendingMirror(
							this.#store(orgId),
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
				const local = history.readChild(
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
				const request = history.readRequest(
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
		return history.readHistory(this.#pilotHost, orgId, interactionId, page);
	}

	readInteraction(orgId: string, interactionId: string) {
		return history.readInteraction(this.#pilotHost, orgId, interactionId);
	}

	restoreInteraction(orgId: string, snapshot: InteractionSnapshot) {
		return history.restoreInteraction(this.#pilotHost, orgId, snapshot);
	}

	respond(orgId: string, input: CoordinationResponse) {
		return sync.respond(this.#pilotHost, orgId, input);
	}

	// A preflight must not initialize the schema or run its cleanup statements.
	pilotMachineCallCoverage({ orgId, ids }: { orgId: string; ids: string[] }) {
		this.#assertOwner(orgId);
		if (ids.length > 500) throw new Error("Too many machine call ids");
		const { sql } = this.ctx.storage;
		if (
			!sql
				.exec(
					"SELECT 1 FROM sqlite_master WHERE type='table' AND name='machine_tool_calls'",
				)
				.toArray().length
		)
			return 0;
		return sql
			.exec<{ n: number }>(
				"SELECT count(*) AS n FROM machine_tool_calls WHERE id IN (SELECT value FROM json_each(?))",
				JSON.stringify(ids),
			)
			.one().n;
	}

	#assertOwner(orgId: string) {
		const expected = durableObjectIdFromName(
			this.env.ORGANIZATION_INTERACTIONS,
			this.env,
			`org:${orgId}`,
		);
		if (!orgId || !expected.equals(this.ctx.id))
			throw new Error("Interaction store organization mismatch");
	}

	#store(orgId: string) {
		this.#assertOwner(orgId);
		const { sql } = this.ctx.storage;
		if (!this.#initialized) {
			sql.exec(INTERACTION_STORE_SCHEMA);
			this.#initialized = true;
		}
		return sql;
	}
}

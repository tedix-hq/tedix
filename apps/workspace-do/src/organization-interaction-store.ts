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
	TediApprovalProposalPayload,
	WorkApprovalReceipt,
} from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import { WorkControlError } from "@tedix/db/queries/work-items/factory-validation";
import type {
	OrganizationAttemptClaimInput,
	OrganizationAttemptConfirmInput,
	OrganizationAttemptError,
	OrganizationAttemptHeartbeatInput,
	OrganizationAttemptReleaseInput,
	OrganizationAttemptResult,
	OrganizationAttemptRuntime,
	OrganizationAttemptSettleInput,
} from "@tedix/db/queries/durable-sqlite/organization-attempt-rpc";
import {
	ATTEMPT_LEASE_SCHEMA,
	AttemptLeaseError,
	assertCurrentHolder,
	claimLease,
	confirmLease,
	endLease,
	extendLease,
	readLease,
	releaseLease,
	leaseHoldsSlot,
} from "./organization-attempt-lease";
import {
	WORK_STATE_SCHEMA,
	readSessionState,
	recordSession,
	extendResources,
	releaseResources,
	reserveResources,
	revokeSession,
} from "./organization-work-state";
import {
	MACHINE_STATE_SCHEMA,
	acquireConnectionLease,
	claimRound,
	createCall,
	exportState,
	listCalls,
	putLeasePayload,
	readLeaseRefs,
	saveLeaseRefs,
	readCall,
	restoreState,
	stopPendingCommand,
} from "./organization-machine-state";
import type { OrganizationMachineRuntime } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import type { OrganizationWorkRecordRuntime } from "@tedix/db/queries/durable-sqlite/organization-work-record-rpc";
import {
	WORK_RECORD_SCHEMA,
	WorkRecordConflict,
	applyWorkRecordSource,
	compareWorkRecord,
	exportWorkRecords,
	restoreWorkRecords,
	snapshotLinks,
} from "./organization-work-records";
import type {
	OrganizationAgentSessionIdentity,
	OrganizationResourceReserveInput,
	OrganizationWorkStateRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-work-state-rpc";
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
CREATE TABLE IF NOT EXISTS tedi_approval_proposals (
	request_id TEXT PRIMARY KEY NOT NULL,
	payload TEXT NOT NULL
);
${ATTEMPT_LEASE_SCHEMA}
${WORK_STATE_SCHEMA}
${MACHINE_STATE_SCHEMA}
${WORK_RECORD_SCHEMA}`;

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

	/**
	 * Run one lease operation and return a refusal as data, so a stale or
	 * lost claim never breaks the object's input gate. Unknown failures throw.
	 */
	async #attemptCall<T>(
		orgId: string,
		operation: (sql: SqlStorage, db: DbQueryClient) => Promise<T>,
	): Promise<OrganizationAttemptResult<T>> {
		this.#requirePilot(orgId);
		const sql = this.#store(orgId);
		return this.#serialized(() =>
			this.#withShared(async (db) => {
				try {
					return { ok: await operation(sql, db) };
				} catch (error) {
					const detail = attemptErrorDetail(error);
					if (!detail) throw error;
					return { error: detail };
				}
			}),
		);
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

	/** First claim wins the fence; every other parallel claim is refused. */
	async pilotAttemptClaim(
		input: OrganizationAttemptClaimInput,
	): ReturnType<OrganizationAttemptRuntime["organizationAttemptClaim"]> {
		return this.#attemptCall(input.orgId, async (sql, db) => {
			const held = readLease(sql, input.workItemId);
			let holderEnded = false;
			if (held && held.state === "active" && leaseHoldsSlot(held, input.now)) {
				// Another path may have ended or reaped the Attempt already.
				const { getRecordedWorkItemAttempt } =
					await import("@tedix/db/queries/work-items/attempt-reads");
				const { ACTIVE_ATTEMPT_STATES } =
					await import("@tedix/db/queries/work-items/factory-state");
				const recorded = await getRecordedWorkItemAttempt(db, {
					orgId: input.orgId,
					workItemId: input.workItemId,
					attemptId: held.attempt_id!,
				});
				holderEnded =
					!recorded ||
					!(ACTIVE_ATTEMPT_STATES as readonly string[]).includes(
						recorded.runtimeState,
					);
			}
			return { fence: claimLease(sql, input, holderEnded) };
		});
	}

	async pilotAttemptConfirm(
		input: OrganizationAttemptConfirmInput,
	): ReturnType<OrganizationAttemptRuntime["organizationAttemptConfirm"]> {
		return this.#attemptCall(input.orgId, async (sql) => {
			confirmLease(sql, input);
			return { confirmed: true as const };
		});
	}

	async pilotAttemptRelease(input: OrganizationAttemptReleaseInput) {
		this.#requirePilot(input.orgId);
		const sql = this.#store(input.orgId);
		return this.#serialized(async () => {
			const released = releaseLease(sql, input);
			if (released) releaseResources(sql, input.workItemId, input.fence);
			return { released };
		});
	}

	async pilotAttemptHeartbeat(
		input: OrganizationAttemptHeartbeatInput,
	): ReturnType<OrganizationAttemptRuntime["organizationAttemptHeartbeat"]> {
		return this.#attemptCall(input.orgId, async (sql, db) => {
			assertCurrentHolder(sql, {
				executorType: input.executor.type,
				executorId: input.executor.id,
				sessionId: input.sessionId,
				externalSessionKey: input.externalSessionKey,
				workItemId: input.workItemId,
				attemptId: input.attemptId,
			});
			const { heartbeatWorkItemAttempt } =
				await import("@tedix/db/queries/work-items/attempts");
			const attempt = await heartbeatWorkItemAttempt(db, input);
			if (attempt.expiresAt) {
				const lease = readLease(sql, input.workItemId);
				extendLease(sql, input.workItemId, input.attemptId, attempt.expiresAt);
				// Reservations follow the lease: a live holder keeps counting.
				if (lease?.attempt_id === input.attemptId)
					extendResources(
						sql,
						input.workItemId,
						lease.fence,
						attempt.expiresAt,
					);
			}
			return attempt;
		});
	}

	/**
	 * The stored answer for an exact settlement retry, or null when this
	 * Attempt has not settled. If the shared store charged but the receipt
	 * write was interrupted, the receipt is rebuilt from the shared store's
	 * settled Attempt so the retry neither charges again nor reads as stale.
	 */
	async #replaySettlement(
		sql: SqlStorage,
		db: DbQueryClient,
		input: OrganizationAttemptSettleInput,
	) {
		type Receipt = Awaited<
			ReturnType<
				typeof import("@tedix/db/queries/work-items/attempts").settleWorkItemAttempt
			>
		>;
		const identity = stableStringify({
			executorType: input.executor.type,
			executorId: input.executor.id,
			sessionId: input.sessionId ?? null,
			externalSessionKey: input.externalSessionKey ?? null,
		});
		const stale = (why: string) =>
			new AttemptLeaseError({
				name: "WorkFactoryError",
				code: "STALE_ATTEMPT",
				message: `STALE_ATTEMPT: Attempt ${input.attemptId} ${why}`,
			});
		const prior = sql
			.exec<{
				work_item_id: string;
				identity: string;
				outcome: string;
				receipt: string;
			}>("SELECT * FROM attempt_receipts WHERE attempt_id = ?", input.attemptId)
			.toArray()[0];
		if (prior) {
			if (
				prior.work_item_id !== input.workItemId ||
				prior.identity !== identity ||
				prior.outcome !== input.outcome
			)
				throw stale("already settled with another result");
			return { ...(JSON.parse(prior.receipt) as Receipt), replayed: true };
		}
		const lease = readLease(sql, input.workItemId);
		if (!lease || lease.attempt_id !== input.attemptId) return null;
		const { getRecordedWorkItemAttempt } =
			await import("@tedix/db/queries/work-items/attempt-reads");
		const recorded = await getRecordedWorkItemAttempt(db, {
			orgId: input.orgId,
			workItemId: input.workItemId,
			attemptId: input.attemptId,
		});
		if (!recorded || recorded.outcome === null || recorded.finishedAt === null)
			return null;
		// The shared store settled it. Only the same caller with the same
		// result may recover the receipt.
		if (
			recorded.outcome !== input.outcome ||
			stableStringify({
				executorType: recorded.executorType,
				executorId: recorded.executorId,
				sessionId: recorded.executorSessionId ?? null,
				externalSessionKey: recorded.externalSessionKey ?? null,
			}) !== identity
		)
			throw stale("already settled with another result");
		const { getScopedWorkItem } =
			await import("@tedix/db/queries/work-items/factory-state");
		const receipt: Receipt = {
			workItem: await getScopedWorkItem(db, input.orgId, input.workItemId),
			attempt: recorded,
		};
		this.ctx.storage.transactionSync(() => {
			sql.exec(
				"INSERT INTO attempt_receipts VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
				input.attemptId,
				input.workItemId,
				identity,
				input.outcome,
				JSON.stringify(receipt),
			);
			endLease(sql, input.workItemId, input.attemptId);
			releaseResources(sql, input.workItemId);
		});
		return { ...receipt, replayed: true };
	}

	/** Answer an exact settlement retry before the caller's other checks run. */
	async pilotAttemptReplay(
		input: OrganizationAttemptSettleInput,
	): ReturnType<OrganizationAttemptRuntime["organizationAttemptReplay"]> {
		return this.#attemptCall(input.orgId, async (sql, db) => ({
			receipt: await this.#replaySettlement(sql, db, input),
		}));
	}

	/**
	 * Settle once. The receipt stored here is the authoritative answer for the
	 * Attempt: an exact retry returns it without touching the shared store, so
	 * the charge the first settlement made is never made again.
	 */
	async pilotAttemptSettle(
		input: OrganizationAttemptSettleInput,
	): ReturnType<OrganizationAttemptRuntime["organizationAttemptSettle"]> {
		return this.#attemptCall(input.orgId, async (sql, db) => {
			const replay = await this.#replaySettlement(sql, db, input);
			if (replay) return replay;
			const identity = stableStringify({
				executorType: input.executor.type,
				executorId: input.executor.id,
				sessionId: input.sessionId ?? null,
				externalSessionKey: input.externalSessionKey ?? null,
			});
			assertCurrentHolder(sql, {
				executorType: input.executor.type,
				executorId: input.executor.id,
				sessionId: input.sessionId,
				externalSessionKey: input.externalSessionKey,
				workItemId: input.workItemId,
				attemptId: input.attemptId,
			});
			const { settleWorkItemAttempt } =
				await import("@tedix/db/queries/work-items/attempts");
			const settled = await settleWorkItemAttempt(db, input);
			// The shared store has charged once; record the receipt and end the
			// lease together. A crash before this write is recovered by the shared
			// store refusing a second settlement as stale.
			this.ctx.storage.transactionSync(() => {
				sql.exec(
					"INSERT INTO attempt_receipts VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
					input.attemptId,
					input.workItemId,
					identity,
					input.outcome,
					JSON.stringify(settled),
				);
				endLease(sql, input.workItemId, input.attemptId);
				releaseResources(sql, input.workItemId);
			});
			return { ...settled, replayed: false };
		});
	}

	async pilotResourceReserve(
		input: OrganizationResourceReserveInput,
	): ReturnType<OrganizationWorkStateRuntime["organizationResourceReserve"]> {
		return this.#attemptCall(input.orgId, async (sql) => ({
			reserved: reserveResources(sql, input),
		}));
	}

	async pilotAgentSessionRecord(
		input: Parameters<
			OrganizationWorkStateRuntime["organizationAgentSessionRecord"]
		>[0],
	): ReturnType<
		OrganizationWorkStateRuntime["organizationAgentSessionRecord"]
	> {
		return this.#attemptCall(input.orgId, async (sql) => ({
			state: recordSession(sql, input),
		}));
	}

	async pilotAgentSessionRevoke(
		input: OrganizationAgentSessionIdentity & { now: string },
	) {
		this.#requirePilot(input.orgId);
		const sql = this.#store(input.orgId);
		return this.#serialized(async () => {
			revokeSession(sql, input);
			return { state: "revoked" as const };
		});
	}

	async pilotAgentSessionEntry(input: OrganizationAgentSessionIdentity) {
		this.#requirePilot(input.orgId);
		const sql = this.#store(input.orgId);
		return this.#serialized(async () => {
			const state = readSessionState(sql, input);
			return { allowed: state === null || state === "active", state };
		});
	}

	/** Run one machine-state step serialized, for the pilot organization only. */
	#machine<T>(orgId: string, operation: (sql: SqlStorage) => T): Promise<T> {
		this.#requirePilot(orgId);
		const sql = this.#store(orgId);
		return this.#serialized(async () =>
			this.ctx.storage.transactionSync(() => operation(sql)),
		);
	}

	pilotMachineCallCreate(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCallCreate"]
		>[0],
	) {
		return this.#machine(input.orgId, (sql) =>
			createCall(sql, {
				call: input.call,
				maxWaiting: input.maxWaiting,
				at: input.at ?? new Date().toISOString(),
			}),
		);
	}

	pilotMachineCallRead(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCallRead"]
		>[0],
	) {
		return this.#machine(input.orgId, (sql) =>
			readCall(sql, input.id, input.at ?? new Date().toISOString()),
		);
	}

	pilotMachineCallsList(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCallsList"]
		>[0],
	) {
		return this.#machine(input.orgId, (sql) => listCalls(sql, input));
	}

	pilotMachineCommandStop(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCommandStop"]
		>[0],
	) {
		return this.#machine(input.orgId, (sql) =>
			stopPendingCommand(sql, input.id, input.at ?? new Date().toISOString()),
		);
	}

	pilotMachineClaim(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineClaim"]
		>[0],
	) {
		return this.#machine(input.orgId, (sql) =>
			claimRound(sql, { ...input, at: input.at ?? new Date().toISOString() }),
		);
	}

	pilotMachineLeaseAcquire(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineLeaseAcquire"]
		>[0],
	) {
		return this.#machine(input.orgId, (sql) =>
			acquireConnectionLease(sql, input),
		);
	}

	pilotWorkstationLeasePayloadPut(
		input: Parameters<
			OrganizationMachineRuntime["organizationWorkstationLeasePayloadPut"]
		>[0],
	) {
		return this.#machine(input.orgId, (sql) => ({
			stored: putLeasePayload(sql, input),
		}));
	}

	saveWorkstationLeaseRefs(
		input: Parameters<
			OrganizationMachineRuntime["saveWorkstationLeaseRefs"]
		>[0],
	) {
		return this.#machine(input.orgId, (sql) => saveLeaseRefs(sql, input));
	}

	readWorkstationLeaseRefs(
		input: Parameters<
			OrganizationMachineRuntime["readWorkstationLeaseRefs"]
		>[0],
	) {
		return this.#machine(input.orgId, (sql) =>
			readLeaseRefs(sql, input.leaseId, input.revision),
		);
	}

	async pilotWorkstationLeaseSync(input: { orgId: string; leaseId: string }) {
		this.#requirePilot(input.orgId);
		const sql = this.#store(input.orgId);
		const { readWorkstationLeasePayload } =
			await import("@tedix/db/queries/workstation-lease-payload");
		await this.#serialized(() =>
			this.#withShared(async (db) => {
				const lease = await readWorkstationLeasePayload(db, input);
				if (!lease) return;
				const refs = lease.payloadRevision
					? readLeaseRefs(sql, lease.leaseId, lease.payloadRevision)
					: undefined;
				putLeasePayload(sql, {
					...lease,
					payload: stableStringify({
						...lease.payload,
						...refs,
						metadata: { ...refs?.metadata, ...lease.payload.metadata },
					}),
				});
			}),
		);
	}

	pilotMachineStateExport(input: { orgId: string }) {
		return this.#machine(input.orgId, (sql) => exportState(sql, input.orgId));
	}

	pilotMachineStateRestore(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineStateRestore"]
		>[0],
	) {
		return this.#machine(input.orgId, (sql) => {
			// A refusal is returned, so it never breaks the object's input gate.
			if (!input.authorizedBy)
				return { refused: "A restore needs the person who authorized it" };
			if (input.snapshot.orgId !== input.orgId)
				return { refused: "The snapshot belongs to another organization" };
			return restoreState(sql, input);
		});
	}

	async #workRecord(
		input: { orgId: string; workItemId: string },
		apply: boolean,
	) {
		this.#requirePilot(input.orgId);
		const sql = this.#store(input.orgId);
		const { readWorkRecordSource } =
			await import("@tedix/db/queries/work-items/organization-records");
		return this.#serialized(() =>
			this.#withShared(async (db) => {
				const source = await readWorkRecordSource(db, input);
				return this.ctx.storage.transactionSync(() => {
					if (apply && source)
						applyWorkRecordSource(sql, source, new Date().toISOString());
					return compareWorkRecord(sql, input.workItemId, source);
				});
			}),
		);
	}

	/** Bring one Work Item's copy level with the shared store and report parity. */
	pilotWorkRecordSync(input: { orgId: string; workItemId: string }) {
		return this.#workRecord(input, true);
	}

	pilotWorkRecordParity(input: { orgId: string; workItemId: string }) {
		return this.#workRecord(input, false);
	}

	pilotWorkRecordExport(input: { orgId: string }) {
		return this.#machine(input.orgId, (sql) =>
			exportWorkRecords(sql, input.orgId),
		);
	}

	pilotWorkRecordRestore(
		input: Parameters<
			OrganizationWorkRecordRuntime["organizationWorkRecordRestore"]
		>[0],
	) {
		this.#requirePilot(input.orgId);
		const sql = this.#store(input.orgId);
		// A refusal is returned, so it never breaks the object's input gate.
		if (!input.authorizedBy)
			return Promise.resolve({
				refused: "A restore needs the person who authorized it",
			});
		if (input.snapshot.orgId !== input.orgId)
			return Promise.resolve({
				refused: "The snapshot belongs to another organization",
			});
		return this.#serialized(async () => {
			const { readWorkRecordLinkOwners } =
				await import("@tedix/db/queries/work-items/organization-records");
			// A link is placed in this organization by the shared store, never
			// by the snapshot that names it.
			const owners = await this.#withShared((db) =>
				readWorkRecordLinkOwners(db, snapshotLinks(input.snapshot)),
			);
			try {
				return this.ctx.storage.transactionSync(() =>
					restoreWorkRecords(sql, input, owners),
				);
			} catch (error) {
				if (error instanceof WorkRecordConflict)
					return { refused: error.message };
				throw error;
			}
		});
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
			await import("@tedix/db/queries/work-items/interaction-sync");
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
			await import("@tedix/db/queries/work-items/interaction-sync");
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
		} = await import("@tedix/db/queries/work-items/interaction-sync");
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

	async #sharedReceipts(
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

const ATTEMPT_ERROR_NAMES = new Set([
	"WorkFactoryError",
	"WorkControlError",
	"WorkAdmissionError",
	"WorkAdmissionSpecificationError",
]);

function attemptErrorDetail(error: unknown): OrganizationAttemptError | null {
	if (error instanceof AttemptLeaseError) return error.detail;
	if (!(error instanceof Error) || !ATTEMPT_ERROR_NAMES.has(error.name))
		return null;
	const fields = error as Error & {
		code?: string;
		rejectionCode?: string;
		missingResourceKeys?: string[];
	};
	return {
		name: error.name,
		code: String(fields.code),
		message: error.message,
		rejectionCode: fields.rejectionCode,
		missingResourceKeys: fields.missingResourceKeys,
	};
}

function parseChild(row: { payload: string; delivery: string | null }): Child {
	return {
		response: JSON.parse(row.payload) as WorkInteractionResponse,
		delivery:
			row.delivery === null
				? null
				: (JSON.parse(row.delivery) as WorkInteractionDeliveryRow),
	};
}

import { and, asc, eq, gt, not, or, sql, type SQL } from "drizzle-orm";
import { booleanValue } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import {
	osGadgetState,
	osGadgetStateMutations,
	osGadgets,
} from "../../schema-pg/tables/os-apps";
import { osWorkspaces } from "../../schema-pg/tables/workspaces";
import type {
	OsGadgetStateRow,
	OsGadgetStateMutationRow,
} from "../../schema/os-gadget-state";
import {
	GADGET_STATE_RECEIPT_PRUNE_BATCH_SIZE as receiptPruneBatchSize,
	hasLiveGadgetStateFence as checkLiveFence,
	liveFence,
	pruneGadgetStateMutationReceipts as pruneMutationReceipts,
	scopeWhere,
} from "./gadget-state-fence";

export const GADGET_STATE_RECEIPT_PRUNE_BATCH_SIZE = receiptPruneBatchSize;
export const MAX_GADGET_STATE_KEYS = 256;

/** Tenant and application scope fixed by API authority, never inferred from the state key. */
export interface GadgetStateScope {
	organizationId: string;
	workspaceId: string;
	gadgetId: string;
}

/** Query-time execution fence also used inside the mutation transaction. */
export interface GadgetStateFence extends GadgetStateScope {
	executionId: string;
	executionEpoch: number;
	tediId: string;
	revisionId: string;
	runtimeEnvironment: string;
	capability: string;
}

/** Read the exact linked runtime ledger for service-layer identity validation. */
export function hasLiveGadgetStateFence(
	db: DbQueryClient,
	p: GadgetStateFence,
): Promise<boolean> {
	return checkLiveFence(db, p);
}

/** Delete one batch of expired settled receipts, leaving state and tombstones intact. */
export function pruneGadgetStateMutationReceipts(
	db: DbQueryClient,
	now: Date,
): Promise<number> {
	return pruneMutationReceipts(db, now);
}

/** Read including tombstones so a later writer cannot accidentally resurrect at revision zero. */
export async function getGadgetState(
	db: DbQueryClient,
	scope: GadgetStateScope,
	key: string,
): Promise<OsGadgetStateRow | undefined> {
	const [row] = await db
		.select()
		.from(osGadgetState)
		.where(and(scopeWhere(scope), eq(osGadgetState.key, key)))
		.limit(1);
	return row;
}
/** Stable keyset pagination; prefix characters are compared literally. */
export async function listGadgetState(
	db: DbQueryClient,
	scope: GadgetStateScope,
	input: { prefix?: string; after?: string; limit: number },
): Promise<OsGadgetStateRow[]> {
	return db
		.select()
		.from(osGadgetState)
		.where(
			and(
				scopeWhere(scope),
				input.prefix
					? sql`substr(${osGadgetState.key}, 1, ${input.prefix.length}) = ${input.prefix}`
					: undefined,
				input.after ? gt(osGadgetState.key, input.after) : undefined,
			),
		)
		.orderBy(asc(osGadgetState.key))
		.limit(Math.min(input.limit, 101));
}

/** One CAS attempt; all receipt and value changes execute atomically in one batch. */
export interface MutateGadgetStateParams extends GadgetStateFence {
	key: string;
	expectedRevision: number;
	idempotencyKey: string;
	digest: string;
	value: string | null;
	deleted: boolean;
	accessEnvelope: string;
	now: string;
}
export async function mutateGadgetState(
	db: DbQueryClient,
	p: MutateGadgetStateParams,
): Promise<OsGadgetStateMutationRow> {
	const mutationId = crypto.randomUUID();
	const pending = pendingReceipt(p);
	const reserve = reserveStatement(db, p);
	const fence = liveFence(p);
	const gadgetScope = sql`organization_id=${p.organizationId} AND gadget_id=${p.gadgetId}`;
	const keyExists = sql`EXISTS (SELECT 1 FROM ${osGadgetState} WHERE ${gadgetScope} AND key=${p.key})`;
	// Tombstones still occupy a key. Bound the scan even for apps already over the cap.
	const hasCapacity =
		p.expectedRevision === 0
			? sql`(SELECT count(*) FROM (SELECT 1 FROM ${osGadgetState} WHERE ${gadgetScope} LIMIT ${MAX_GADGET_STATE_KEYS}) AS gadget_keys) < ${MAX_GADGET_STATE_KEYS}`
			: undefined;
	const value = db
		.insert(osGadgetState)
		.select(
			db
				.select({
					organizationId: sql<string>`${p.organizationId}`.as(
						"organization_id",
					),
					workspaceId: sql<string>`${p.workspaceId}`.as("workspace_id"),
					gadgetId: sql<string>`${p.gadgetId}`.as("gadget_id"),
					key: sql<string>`${p.key}`.as("key"),
					revision: sql<number>`${p.expectedRevision + 1}`.as("revision"),
					value: sql<string | null>`${p.value}`.as("value"),
					deleted: booleanValue(p.deleted).as("deleted"),
					accessEnvelope: sql<string>`${p.accessEnvelope}`.as(
						"access_envelope",
					),
					executionId: sql<string>`${p.executionId}`.as("execution_id"),
					lastMutationId: sql<string>`${mutationId}`.as("last_mutation_id"),
					updatedAt: sql<string>`${p.now}`.as("updated_at"),
				})
				.from(osGadgets)
				.where(
					and(
						eq(osGadgets.id, p.gadgetId),
						pending,
						fence,
						or(keyExists, hasCapacity),
					),
				),
		)
		.onConflictDoUpdate({
			target: [
				osGadgetState.organizationId,
				osGadgetState.gadgetId,
				osGadgetState.key,
			],
			set: {
				revision: p.expectedRevision + 1,
				value: p.value,
				deleted: p.deleted,
				accessEnvelope: p.accessEnvelope,
				executionId: p.executionId,
				lastMutationId: mutationId,
				updatedAt: p.now,
			},
			where: and(
				eq(osGadgetState.workspaceId, p.workspaceId),
				eq(osGadgetState.revision, p.expectedRevision),
				pending,
				fence,
			),
		});
	const [settle, result] = settleStatements(
		db,
		p,
		mutationId,
		hasCapacity && and(fence, not(keyExists), not(hasCapacity)),
	);
	// Lock before the insert's READ COMMITTED snapshot so concurrent new keys cannot share the last slot.
	const lock = hasCapacity
		? db
				.select({
					lock: sql`pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["gadget-state-keys", p.organizationId, p.gadgetId])}, 0))`,
				})
				.from(sql`(SELECT 1) AS gadget_state_lock`)
		: undefined;
	const statements = [reserve, value, settle, result] as const;
	const rows = lock
		? (await db.batch([lock, ...statements]))[4]
		: (await db.batch(statements))[3];
	const receipt = rows[0];
	if (!receipt) throw new Error("Gadget state mutation returned no receipt");
	return receipt;
}
interface ReceiptParams {
	organizationId: string;
	gadgetId: string;
	key: string;
	idempotencyKey: string;
	digest: string;
	now: string;
}
function reserveStatement(db: DbQueryClient, p: ReceiptParams) {
	return db
		.insert(osGadgetStateMutations)
		.values({
			organizationId: p.organizationId,
			gadgetId: p.gadgetId,
			idempotencyKey: p.idempotencyKey,
			digest: p.digest,
			status: "pending",
			createdAt: p.now,
		})
		.onConflictDoUpdate({
			target: [
				osGadgetStateMutations.organizationId,
				osGadgetStateMutations.gadgetId,
				osGadgetStateMutations.idempotencyKey,
			],
			set: { status: "pending" },
			// Postgres locks the conflicting row even when the update is skipped,
			// keeping the sweep from removing a receipt before this batch reads it.
			setWhere: sql`false`,
		});
}
function pendingReceipt(p: ReceiptParams) {
	return sql`EXISTS (SELECT 1 FROM ${osGadgetStateMutations} WHERE organization_id=${p.organizationId} AND gadget_id=${p.gadgetId} AND idempotency_key=${p.idempotencyKey} AND digest=${p.digest} AND status='pending')`;
}
/** Settle the pending receipt from what the CAS statement did, then read it back. */
function settleStatements(
	db: DbQueryClient,
	p: ReceiptParams,
	mutationId: string,
	keyLimitReached?: SQL,
) {
	const receiptWhere = and(
		eq(osGadgetStateMutations.organizationId, p.organizationId),
		eq(osGadgetStateMutations.gadgetId, p.gadgetId),
		eq(osGadgetStateMutations.idempotencyKey, p.idempotencyKey),
	);
	// The idempotency key can be reused after expiry; only this write counts.
	const applied = sql`EXISTS (SELECT 1 FROM ${osGadgetState} WHERE organization_id=${p.organizationId} AND gadget_id=${p.gadgetId} AND key=${p.key} AND last_mutation_id=${mutationId})`;
	const stateResult = sql`jsonb_build_object('key',key,'revision',revision,'value',value::jsonb,'deleted',deleted,'accessEnvelope',access_envelope::jsonb,'executionId',execution_id,'updatedAt',updated_at)::text`;
	const settle = db
		.update(osGadgetStateMutations)
		.set({
			status: sql`CASE WHEN ${applied} THEN 'applied' ${keyLimitReached ? sql`WHEN ${keyLimitReached} THEN 'key_limit_reached'` : sql.empty()} ELSE 'conflict' END`,
			result: sql`CASE WHEN ${applied} THEN (SELECT ${stateResult} FROM ${osGadgetState} WHERE organization_id=${p.organizationId} AND gadget_id=${p.gadgetId} AND key=${p.key}) ELSE NULL END`,
		})
		.where(
			and(
				receiptWhere,
				eq(osGadgetStateMutations.digest, p.digest),
				eq(osGadgetStateMutations.status, "pending"),
			),
		);
	const result = db
		.select()
		.from(osGadgetStateMutations)
		.where(receiptWhere)
		.limit(1);
	return [settle, result] as const;
}
/** A person's deletion from the app's Data view: no app run, so no execution fence. */
export interface DeleteGadgetStateAsPersonParams
	extends GadgetStateScope, ReceiptParams {
	expectedRevision: number;
}
/**
 * Tombstone one live record at exactly `expectedRevision`, as one batch with
 * its idempotency receipt. The caller has already checked that the person may
 * build this workspace. The record keeps its access envelope and the app run
 * that last wrote it; the person is recorded in the audit trail.
 */
export async function deleteGadgetStateAsPerson(
	db: DbQueryClient,
	p: DeleteGadgetStateAsPersonParams,
): Promise<OsGadgetStateMutationRow> {
	const mutationId = crypto.randomUUID();
	const active = sql`EXISTS (SELECT 1 FROM ${osGadgets} JOIN ${osWorkspaces} ON ${osWorkspaces.id} = ${osGadgets.workspaceId} AND ${osWorkspaces.organizationId} = ${osGadgets.organizationId}
 WHERE ${osGadgets.id} = ${p.gadgetId} AND ${osGadgets.organizationId} = ${p.organizationId} AND ${osGadgets.workspaceId} = ${p.workspaceId}
 AND ${osGadgets.status} = 'active' AND ${osWorkspaces.status} = 'active')`;
	const tombstone = db
		.update(osGadgetState)
		.set({
			revision: p.expectedRevision + 1,
			value: null,
			deleted: true,
			lastMutationId: mutationId,
			updatedAt: p.now,
		})
		.where(
			and(
				scopeWhere(p),
				eq(osGadgetState.key, p.key),
				eq(osGadgetState.revision, p.expectedRevision),
				eq(osGadgetState.deleted, false),
				pendingReceipt(p),
				active,
			),
		);
	const [settle, result] = settleStatements(db, p, mutationId);
	const [, , , rows] = await db.batch([
		reserveStatement(db, p),
		tombstone,
		settle,
		result,
	]);
	const receipt = rows[0];
	if (!receipt) throw new Error("Gadget state deletion returned no receipt");
	return receipt;
}

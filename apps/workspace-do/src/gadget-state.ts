import type { WorkspaceScope } from "./env";

/**
 * Current gadget state, one row per key, behind a per-gadget execution epoch.
 * The meta row (scope and epoch), state rows and mutation receipts live in the
 * workspace's own storage, so one bookmark restore brings all three back together.
 */
export const gadgetStatePrefix = "gadget-state:";

interface Meta extends WorkspaceScope {
	gadgetId: string;
	epoch: number;
}

export interface GadgetStateRecord {
	key: string;
	revision: number;
	value: string | null;
	deleted: boolean;
	accessEnvelope: string;
	executionId: string;
	updatedAt: string;
}

interface Receipt {
	digest: string;
	epoch: number;
	outcome: "applied" | "conflict";
	record: GadgetStateRecord | null;
}

export interface GadgetStateMutation {
	key: string;
	/** Execution epoch the writer was admitted under. */
	epoch: number;
	expectedRevision: number;
	idempotencyKey: string;
	/** Canonical digest of the request; a reused key must carry the same digest. */
	digest: string;
	value: string | null;
	deleted: boolean;
	accessEnvelope: string;
	executionId: string;
	now: string;
}

export interface GadgetStateMutationResult {
	outcome: "applied" | "conflict";
	replayed: boolean;
	record: GadgetStateRecord | null;
}

const base = (gadgetId: string) =>
	`${gadgetStatePrefix}${encodeURIComponent(gadgetId)}:`;
const metaKey = (gadgetId: string) => `${base(gadgetId)}meta`;
const rowPrefix = (gadgetId: string) => `${base(gadgetId)}s:`;
const receiptPrefix = (gadgetId: string) => `${base(gadgetId)}m:`;

function loadMeta(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
) {
	const meta = storage.kv.get<Meta>(metaKey(gadgetId));
	return meta?.organizationId === scope.organizationId &&
		meta.workspaceId === scope.workspaceId &&
		meta.gadgetId === gadgetId
		? meta
		: undefined;
}

function requireMeta(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
) {
	const meta = loadMeta(storage, scope, gadgetId);
	if (!meta) throw new Error("Gadget state is not open in this workspace");
	return meta;
}

/** Start a gadget's state at an epoch. Repeating the same epoch changes nothing. */
export function openGadgetState(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
	epoch: number,
) {
	storage.transactionSync(() => {
		const meta = loadMeta(storage, scope, gadgetId);
		if (meta) {
			if (meta.epoch !== epoch)
				throw new Error("Gadget state is already open at another epoch");
			return;
		}
		if (storage.kv.get(metaKey(gadgetId)))
			throw new Error("Gadget state belongs to another workspace");
		storage.kv.put(metaKey(gadgetId), { ...scope, gadgetId, epoch });
	});
}

/** Upgrade: move the fence forward and keep every value and revision. */
export function advanceGadgetStateEpoch(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
	epoch: number,
) {
	storage.transactionSync(() => {
		const meta = requireMeta(storage, scope, gadgetId);
		if (epoch <= meta.epoch) throw new Error("Gadget state epoch must advance");
		storage.kv.put(metaKey(gadgetId), { ...meta, epoch });
	});
}

/** Reset: move the fence forward and drop every value and receipt in one step. */
export function resetGadgetState(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
	epoch: number,
) {
	storage.transactionSync(() => {
		const meta = requireMeta(storage, scope, gadgetId);
		if (epoch <= meta.epoch) throw new Error("Gadget state epoch must advance");
		for (const prefix of [rowPrefix(gadgetId), receiptPrefix(gadgetId)])
			for (const [key] of storage.kv.list({ prefix })) storage.kv.delete(key);
		storage.kv.put(metaKey(gadgetId), { ...meta, epoch });
	});
}

/** Remove every row of one gadget, including its fence. Used only by purge and fixtures. */
export function deleteGadgetState(
	storage: DurableObjectStorage,
	gadgetId: string,
) {
	storage.transactionSync(() => {
		for (const [key] of storage.kv.list({ prefix: base(gadgetId) }))
			storage.kv.delete(key);
	});
}

export function readGadgetStateEpoch(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
) {
	return loadMeta(storage, scope, gadgetId)?.epoch;
}

/** Read including tombstones, so a later writer cannot restart a key at revision zero. */
export function getGadgetStateRecord(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
	key: string,
) {
	if (!loadMeta(storage, scope, gadgetId)) return undefined;
	return storage.kv.get<GadgetStateRecord>(`${rowPrefix(gadgetId)}${key}`);
}

/** Keyset page in key order; the prefix is compared literally. */
export function listGadgetStateRecords(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
	input: { prefix?: string; after?: string; limit: number },
) {
	if (!loadMeta(storage, scope, gadgetId)) return [];
	const root = rowPrefix(gadgetId);
	const rows = storage.kv.list<GadgetStateRecord>({
		prefix: `${root}${input.prefix ?? ""}`,
		...(input.after === undefined
			? {}
			: { startAfter: `${root}${input.after}` }),
		limit: Math.min(input.limit, 101),
	});
	return [...rows].map(([, row]) => row);
}

/**
 * One compare-and-set attempt. A stale epoch is rejected before anything is
 * read or written. A key seen before returns its first outcome; a wrong
 * revision is recorded as a conflict and leaves the value alone.
 */
export function mutateGadgetStateRecord(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
	mutation: GadgetStateMutation,
): GadgetStateMutationResult {
	return storage.transactionSync(() => {
		const meta = requireMeta(storage, scope, gadgetId);
		if (mutation.epoch !== meta.epoch)
			throw new Error("Gadget state execution epoch is stale");
		const receiptKey = `${receiptPrefix(gadgetId)}${mutation.idempotencyKey}`;
		const prior = storage.kv.get<Receipt>(receiptKey);
		if (prior) {
			if (prior.digest !== mutation.digest)
				throw new Error("Idempotency key belongs to a different mutation");
			return { outcome: prior.outcome, replayed: true, record: prior.record };
		}
		const rowKey = `${rowPrefix(gadgetId)}${mutation.key}`;
		const current = storage.kv.get<GadgetStateRecord>(rowKey);
		const matches = (current?.revision ?? 0) === mutation.expectedRevision;
		let record: GadgetStateRecord | null = null;
		if (matches) {
			record = {
				key: mutation.key,
				revision: mutation.expectedRevision + 1,
				value: mutation.value,
				deleted: mutation.deleted,
				accessEnvelope: mutation.accessEnvelope,
				executionId: mutation.executionId,
				updatedAt: mutation.now,
			};
			storage.kv.put(rowKey, record);
		}
		const outcome = record ? "applied" : "conflict";
		storage.kv.put(receiptKey, {
			digest: mutation.digest,
			epoch: mutation.epoch,
			outcome,
			record,
		} satisfies Receipt);
		return { outcome, replayed: false, record };
	});
}

export function countGadgetStateReceipts(
	storage: DurableObjectStorage,
	gadgetId: string,
) {
	return [...storage.kv.list({ prefix: receiptPrefix(gadgetId) })].length;
}

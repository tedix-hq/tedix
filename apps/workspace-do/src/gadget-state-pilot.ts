import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { WorkspaceScope } from "./env";

/** One mutation-history family: epoch fence, applied state and receipts share one key. */
export const gadgetStatePilotPrefix = "gadget-state-pilot:";

interface PilotReceipt {
	idempotencyKey: string;
	digest: string;
	epoch: number;
	revision: number;
}

interface PilotFamily extends WorkspaceScope {
	gadgetId: string;
	epoch: number;
	state: Record<string, { revision: number; value: string }>;
	history: PilotReceipt[];
}

export interface GadgetStatePilotMutation {
	key: string;
	epoch: number;
	expectedRevision: number;
	idempotencyKey: string;
	value: string;
}

const familyKey = (gadgetId: string) => `${gadgetStatePilotPrefix}${gadgetId}`;

function load(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
) {
	const family = storage.kv.get<PilotFamily>(familyKey(gadgetId));
	return family?.organizationId === scope.organizationId &&
		family.workspaceId === scope.workspaceId &&
		family.gadgetId === gadgetId
		? family
		: undefined;
}

async function digestOf(mutation: GadgetStatePilotMutation) {
	const { epoch: _epoch, ...content } = mutation;
	return sha256Hex(JSON.stringify(content));
}

/**
 * Apply once per idempotency key. The fence, state and receipt change in one
 * synchronous transaction; a stale epoch or revision changes nothing.
 */
export function applyGadgetStateMutation(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
	mutation: GadgetStatePilotMutation,
	digest: string,
): { replayed: boolean; revision: number } {
	return storage.transactionSync(() => {
		const family = load(storage, scope, gadgetId);
		if (!family) throw new Error("Gadget state pilot is not initialized");
		if (mutation.epoch !== family.epoch)
			throw new Error("Gadget state execution epoch is stale");
		const prior = family.history.find(
			(receipt) => receipt.idempotencyKey === mutation.idempotencyKey,
		);
		if (prior) {
			if (prior.digest !== digest)
				throw new Error("Idempotency key belongs to a different mutation");
			return { replayed: true, revision: prior.revision };
		}
		const current = family.state[mutation.key]?.revision ?? 0;
		if (current !== mutation.expectedRevision)
			throw new Error("Gadget state revision conflict");
		const revision = current + 1;
		family.state[mutation.key] = { revision, value: mutation.value };
		family.history.push({
			idempotencyKey: mutation.idempotencyKey,
			digest,
			epoch: mutation.epoch,
			revision,
		});
		storage.kv.put(familyKey(gadgetId), family);
		return { replayed: false, revision };
	});
}

function cutoverEpoch(
	storage: DurableObjectStorage,
	scope: WorkspaceScope,
	gadgetId: string,
	epoch: number,
) {
	storage.transactionSync(() => {
		const family = load(storage, scope, gadgetId);
		if (!family || epoch <= family.epoch)
			throw new Error("Gadget state epoch must advance");
		storage.kv.put(familyKey(gadgetId), { ...family, epoch });
	});
}

async function rejected(run: () => unknown, message: string) {
	try {
		run();
	} catch (error) {
		if (error instanceof Error && error.message === message) return;
		throw error;
	}
	throw new Error(`Gadget state pilot did not reject: ${message}`);
}

/** Copy writes the fixture; verify reuses the restored rows. Both replay and fence-check. */
export async function checkGadgetStatePilot(input: {
	storage: DurableObjectStorage;
	scope: WorkspaceScope;
	gadgetId: string;
	phase: "copy" | "verify";
}) {
	const { storage, scope, gadgetId } = input;
	const first: GadgetStatePilotMutation = {
		key: "pilot",
		epoch: 1,
		expectedRevision: 0,
		idempotencyKey: `${gadgetId}:first`,
		value: JSON.stringify({ witness: gadgetId }),
	};
	const digest = await digestOf(first);
	if (input.phase === "copy") {
		if (load(storage, scope, gadgetId))
			throw new Error("Gadget state pilot is already initialized");
		storage.kv.put(familyKey(gadgetId), {
			...scope,
			gadgetId,
			epoch: 1,
			state: {},
			history: [],
		} satisfies PilotFamily);
		if (
			applyGadgetStateMutation(storage, scope, gadgetId, first, digest).replayed
		)
			throw new Error("Gadget state pilot first mutation was a replay");
		cutoverEpoch(storage, scope, gadgetId, 2);
	}
	const before = load(storage, scope, gadgetId);
	if (!before || before.epoch !== 2 || before.history.length !== 1)
		throw new Error("Gadget state pilot did not match its workspace source");
	if (
		!applyGadgetStateMutation(
			storage,
			scope,
			gadgetId,
			{ ...first, epoch: 2 },
			digest,
		).replayed
	)
		throw new Error("Gadget state pilot replay was applied twice");
	await rejected(
		() =>
			applyGadgetStateMutation(
				storage,
				scope,
				gadgetId,
				{ ...first, epoch: 1, idempotencyKey: `${gadgetId}:late` },
				digest,
			),
		"Gadget state execution epoch is stale",
	);
	if (load(storage, { ...scope, workspaceId: crypto.randomUUID() }, gadgetId))
		throw new Error("Gadget state pilot returned another workspace");
	const after = load(storage, scope, gadgetId);
	const snapshot = JSON.stringify(after);
	if (snapshot !== JSON.stringify(before))
		throw new Error("Gadget state pilot changed during replay");
	return {
		stateSha256: await sha256Hex(snapshot),
		revision: after!.state[first.key]!.revision,
		historyCount: after!.history.length,
		epoch: after!.epoch,
	};
}

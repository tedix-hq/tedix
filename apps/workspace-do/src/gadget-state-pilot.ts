import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { WorkspaceScope } from "./env";
import {
	advanceGadgetStateEpoch,
	countGadgetStateReceipts,
	getGadgetStateRecord,
	listGadgetStateRecords,
	mutateGadgetStateRecord,
	openGadgetState,
	readGadgetStateEpoch,
	type GadgetStateMutation,
} from "./gadget-state";

function writer(
	gadgetId: string,
	name: string,
	epoch: number,
): GadgetStateMutation {
	const value = JSON.stringify({ witness: gadgetId, name });
	return {
		key: "pilot",
		epoch,
		expectedRevision: 0,
		idempotencyKey: `${gadgetId}:${name}`,
		digest: `${name}:${value}`,
		value,
		deleted: false,
		accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
		executionId: gadgetId,
		now: "2026-01-01T00:00:00.000Z",
	};
}

function rejected(run: () => unknown, message: string) {
	try {
		run();
	} catch (error) {
		if (error instanceof Error && error.message === message) return;
		throw error;
	}
	throw new Error(`Gadget state pilot did not reject: ${message}`);
}

/**
 * Copy writes the fixture; verify reuses the restored rows. Both replay,
 * fence-check, and show that of two writers at one revision only the first wins.
 */
export async function checkGadgetStatePilot(input: {
	storage: DurableObjectStorage;
	scope: WorkspaceScope;
	gadgetId: string;
	phase: "copy" | "verify";
}) {
	const { storage, scope, gadgetId } = input;
	const first = writer(gadgetId, "first", 1);
	const second = writer(gadgetId, "second", 1);
	if (input.phase === "copy") {
		if (readGadgetStateEpoch(storage, scope, gadgetId) !== undefined)
			throw new Error("Gadget state pilot is already initialized");
		openGadgetState(storage, scope, gadgetId, 1);
		const one = mutateGadgetStateRecord(storage, scope, gadgetId, first);
		const two = mutateGadgetStateRecord(storage, scope, gadgetId, second);
		if (one.outcome !== "applied" || one.replayed || two.outcome !== "conflict")
			throw new Error("Concurrent gadget state writers did not settle once");
		advanceGadgetStateEpoch(storage, scope, gadgetId, 2);
	}
	const snapshot = () =>
		JSON.stringify({
			epoch: readGadgetStateEpoch(storage, scope, gadgetId),
			rows: listGadgetStateRecords(storage, scope, gadgetId, { limit: 101 }),
			receipts: countGadgetStateReceipts(storage, gadgetId),
		});
	const before = snapshot();
	const record = getGadgetStateRecord(storage, scope, gadgetId, "pilot");
	if (
		readGadgetStateEpoch(storage, scope, gadgetId) !== 2 ||
		countGadgetStateReceipts(storage, gadgetId) !== 2 ||
		record?.revision !== 1 ||
		record.value !== first.value
	)
		throw new Error("Gadget state pilot did not match its workspace source");
	const replayed = mutateGadgetStateRecord(storage, scope, gadgetId, {
		...first,
		epoch: 2,
	});
	const replayedLoser = mutateGadgetStateRecord(storage, scope, gadgetId, {
		...second,
		epoch: 2,
	});
	if (
		!replayed.replayed ||
		replayed.outcome !== "applied" ||
		!replayedLoser.replayed ||
		replayedLoser.outcome !== "conflict"
	)
		throw new Error("Gadget state pilot replay was applied twice");
	rejected(
		() =>
			mutateGadgetStateRecord(storage, scope, gadgetId, {
				...writer(gadgetId, "late", 1),
				expectedRevision: 1,
			}),
		"Gadget state execution epoch is stale",
	);
	const otherWorkspace = { ...scope, workspaceId: crypto.randomUUID() };
	if (
		readGadgetStateEpoch(storage, otherWorkspace, gadgetId) !== undefined ||
		getGadgetStateRecord(storage, otherWorkspace, gadgetId, "pilot")
	)
		throw new Error("Gadget state pilot returned another workspace");
	const after = snapshot();
	if (after !== before)
		throw new Error("Gadget state pilot changed during replay");
	return {
		stateSha256: await sha256Hex(after),
		revision: record.revision,
		historyCount: countGadgetStateReceipts(storage, gadgetId),
		epoch: 2,
	};
}

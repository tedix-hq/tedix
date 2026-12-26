import {
	alignLiveBlocks,
	newLiveBlockId,
	sameLiveNode,
	seedLiveBlockIds,
} from "@tedix/api-contract/utils/live-document-blocks";
import type {
	LiveBlock,
	LiveNode,
	LiveOp,
} from "@tedix/api-contract/utils/live-document-types";

/** The most ops one request carries. */
export const LIVE_MAX_BATCH = 64;

export type LiveBlockOp = Extract<LiveOp, { kind: "put" | "delete" }>;

/** The room's copy with this tab's in-flight ops applied. */
export function submittedBlocks(
	known: ReadonlyMap<string, LiveBlock>,
	knownOrder: readonly string[],
	inflight: ReadonlyMap<string, LiveBlockOp>,
): { id: string; node: LiveNode }[] {
	const order = [...knownOrder];
	const nodes = new Map([...known].map(([id, block]) => [id, block.node]));
	for (const [id, op] of inflight) {
		if (op.kind === "delete") {
			nodes.delete(id);
			order.splice(order.indexOf(id), 1);
		} else {
			if (!nodes.has(id)) {
				const at = op.after === null ? 0 : order.indexOf(op.after) + 1;
				order.splice(at > 0 || op.after === null ? at : order.length, 0, id);
			}
			nodes.set(id, op.node);
		}
	}
	return order
		.filter((id) => nodes.has(id))
		.map((id) => ({ id, node: nodes.get(id)! }));
}

/** Build a batch from queued recovery ops and local edits eligible to send. */
export function unsentBlockOps(
	submitted: ReturnType<typeof submittedBlocks>,
	shown: LiveNode[],
	known: ReadonlyMap<string, LiveBlock>,
	inflight: ReadonlyMap<string, LiveBlockOp>,
	seed: string | null,
	extra: readonly LiveOp[],
): LiveOp[] {
	const seeded = seed ? seedLiveBlockIds(seed, shown.length) : null;
	const ids = alignLiveBlocks(submitted, shown, (index) =>
		seeded && !known.has(seeded[index]!) ? seeded[index]! : newLiveBlockId(),
	);
	const byId = new Map(submitted.map((block) => [block.id, block.node]));
	const ops: LiveOp[] = [...extra];
	ids.forEach((id, index) => {
		const node = shown[index]!;
		const block = known.get(id);
		if (!byId.has(id))
			ops.push({
				opId: newOpId(),
				kind: "put",
				blockId: id,
				after: index > 0 ? ids[index - 1]! : null,
				base: null,
				node,
			});
		else if (!sameLiveNode(byId.get(id), node) && !inflight.has(id))
			ops.push({
				opId: newOpId(),
				kind: "put",
				blockId: id,
				after: index > 0 ? ids[index - 1]! : null,
				base: block ? block.version : null,
				...(block ? { from: block.node } : {}),
				node,
			});
	});
	const kept = new Set(ids);
	for (const { id } of submitted)
		if (!kept.has(id) && !inflight.has(id) && known.has(id))
			ops.push({
				opId: newOpId(),
				kind: "delete",
				blockId: id,
				base: known.get(id)!.version,
			});
	return ops.slice(0, LIVE_MAX_BATCH);
}

export function newOpId(): string {
	return crypto.randomUUID();
}

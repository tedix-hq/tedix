import {
	alignLiveBlocks,
	liveNodeKey,
	newLiveBlockId,
	sameLiveNode,
} from "@tedix/api-contract/utils/live-document-blocks";
import type {
	LiveBlock,
	LiveNode,
	LiveOp,
} from "@tedix/api-contract/utils/live-document-types";

/**
 * An id made from what a block says. Two tabs that bring the same saved file
 * into the room then name its new blocks alike, so the room holds each once,
 * whichever revision either tab read and wherever the block sits on screen.
 */
function savedBlockId(node: LiveNode, taken: (id: string) => boolean): string {
	let a = 0x811c9dc5,
		b = 0x01000193;
	for (const char of liveNodeKey(node)) {
		const code = char.codePointAt(0)!;
		a = Math.imul(a ^ code, 0x01000193);
		b = Math.imul(b ^ code, 0x85ebca6b);
	}
	const hex = (value: number) => (value >>> 0).toString(16).padStart(8, "0");
	for (let copy = 0; ; copy++) {
		const id = `s${hex(a)}${hex(b)}-${copy}`;
		if (!taken(id)) return id;
	}
}

/** Whether a block came into the room from a saved file. */
export const fromSavedFile = (id: string) => id.startsWith("s");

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
	/** The screen holds blocks of a file saved outside the room. */
	fromSave: boolean,
	extra: readonly LiveOp[],
): LiveOp[] {
	const made = new Set<string>();
	const ids = alignLiveBlocks(submitted, shown, (index) => {
		if (!fromSave) return newLiveBlockId();
		const id = savedBlockId(
			shown[index]!,
			(candidate) => known.has(candidate) || made.has(candidate),
		);
		made.add(id);
		return id;
	});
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

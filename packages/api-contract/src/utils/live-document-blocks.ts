import type { LiveNode } from "./live-document-types";

export const LIVE_MAX_BLOCKS = 2_000;
/**
 * A block bigger than this, or a document with more blocks than
 * `LIVE_MAX_BLOCKS`, is not shared live; it travels with the normal save only.
 * Both keep each stored record of the room under its per-value limit.
 */
export const LIVE_MAX_BLOCK_BYTES = 96 * 1024;

/** A new random block id. */
export function newLiveBlockId(): string {
	return crypto.randomUUID().replaceAll("-", "").slice(0, 16);
}

/**
 * The ids of a document read from a saved revision, before any room knew it.
 * Two tabs that open the same revision give its blocks the same ids, so the
 * first to reach the room and the second agree on what each block is.
 */
export function seedLiveBlockIds(revisionId: string, count: number): string[] {
	const prefix = revisionId.replaceAll("-", "").slice(0, 12);
	return Array.from({ length: count }, (_, index) => `r${prefix}-${index}`);
}

export function liveNodeKey(node: LiveNode | null | undefined): string {
	return node == null ? "" : JSON.stringify(node);
}

export function sameLiveNode(
	a: LiveNode | null | undefined,
	b: LiveNode | null | undefined,
): boolean {
	return a === b || liveNodeKey(a) === liveNodeKey(b);
}

/**
 * Line up the blocks a tab shows with the blocks it last knew, so each shown
 * block gets the id of the block it came from. Unchanged blocks keep their
 * ids; between two unchanged blocks, changed ones are paired in order; what is
 * left over is new (a fresh id) or was removed.
 */
export function alignLiveBlocks(
	known: readonly { id: string; node: LiveNode }[],
	shown: readonly LiveNode[],
	newId: (index: number) => string = newLiveBlockId,
): string[] {
	const ids: (string | undefined)[] = Array.from({ length: shown.length });
	const a = known.map((block) => liveNodeKey(block.node));
	const b = shown.map((node) => liveNodeKey(node));
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) {
		ids[start] = known[start]!.id;
		start++;
	}
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		ids[endB - 1] = known[endA - 1]!.id;
		endA--;
		endB--;
	}
	// The middle, where things changed: match equal blocks, then pair the rest.
	const pairs: [number, number][] = [];
	const rows = endA - start;
	const cols = endB - start;
	if (rows > 0 && cols > 0 && rows * cols <= 250_000) {
		const table = Array.from(
			{ length: rows + 1 },
			() => new Uint32Array(cols + 1),
		);
		for (let i = rows - 1; i >= 0; i--)
			for (let j = cols - 1; j >= 0; j--)
				table[i]![j] =
					a[start + i] === b[start + j]
						? table[i + 1]![j + 1]! + 1
						: Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
		let i = 0;
		let j = 0;
		while (i < rows && j < cols) {
			if (a[start + i] === b[start + j]) {
				pairs.push([start + i, start + j]);
				i++;
				j++;
			} else if (table[i + 1]![j]! >= table[i]![j + 1]!) i++;
			else j++;
		}
	}
	pairs.push([endA, endB]);
	let fromA = start;
	let fromB = start;
	for (const [matchA, matchB] of pairs) {
		const gap = Math.min(matchA - fromA, matchB - fromB);
		for (let k = 0; k < gap; k++) ids[fromB + k] = known[fromA + k]!.id;
		if (matchA < endA) ids[matchB] = known[matchA]!.id;
		fromA = matchA + 1;
		fromB = matchB + 1;
	}
	const used = new Set<string>();
	return ids.map((id, index) => {
		const value = id && !used.has(id) ? id : newId(index);
		used.add(value);
		return value;
	});
}

import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import {
	mergeOutputContent,
	mergeRichTextBlock,
	type OutputMergePreference,
} from "@tedix/api-contract/utils/output-merge";

/**
 * Live editing of one document by several people at once.
 *
 * A document open in more than one tab is shared through the workspace's live
 * room as a list of blocks: each top-level paragraph, heading, list or table
 * has an id that stays the same while people type in it, and a version that
 * goes up every time the room accepts a change to it. A tab sends a change to
 * one block together with the version it changed. When that is still the
 * block's version the change lands as sent; when someone else changed the
 * block meanwhile, the two changes are merged word by word, formatting
 * included, so different words of one paragraph both stay.
 *
 * When both changed the same words, or one person edited a block another
 * deleted, the room keeps the version it already has and keeps the other
 * person's edit aside as a recovery. Nothing is lost silently: the recovery
 * stays until someone restores it (which publishes it as a new version) or
 * dismisses it.
 *
 * Every change carries an id chosen by the tab, so sending it again after a
 * dropped connection cannot apply it twice.
 *
 * The room never saves to the stored file; tabs still save through the normal
 * save request. This module is shared by the room (which applies changes) and
 * the editor (which builds them and lines blocks up with what it shows).
 */

export type LiveNode = OsRichTextNode;

export interface LiveBlock {
	id: string;
	version: number;
	node: LiveNode;
}

/** An edit the room kept aside instead of applying. */
export interface LiveRecovery {
	id: string;
	blockId: string;
	/** The edit that did not land; `null` when it was a deletion. */
	node: LiveNode | null;
	/** The block it followed when it was written, to restore it near there. */
	after: string | null;
	author: string;
	at: number;
}

export type LiveOp =
	| {
			opId: string;
			kind: "put";
			blockId: string;
			/** The block before it; only used when the block is new. */
			after: string | null;
			/** The block version the edit was made on; `null` for a new block. */
			base: number | null;
			/** The block as it was at `base`, so a stale edit can still merge. */
			from?: LiveNode;
			node: LiveNode;
			/** Restoring a recovery: the recovery is cleared as this lands. */
			resolves?: string;
	  }
	| { opId: string; kind: "delete"; blockId: string; base: number }
	/** Keep an edit aside for recovery without changing the document. */
	| {
			opId: string;
			kind: "retain";
			blockId: string;
			after: string | null;
			node: LiveNode | null;
	  }
	| { opId: string; kind: "dismiss"; recoveryId: string };

export type LiveOpStatus = "applied" | "merged" | "conflict" | "duplicate";

export interface LiveOpResult {
	opId: string;
	status: LiveOpStatus;
	blockId: string | null;
	/** The block as the room now has it: `null` when it is not in the document. */
	block: LiveBlock | null;
	/** The block before it in the document. */
	after: string | null;
}

/** One block as the room changed it, as every subscribed tab is told. */
export interface LiveChange {
	opId: string | null;
	blockId: string;
	/** `null` when the block was removed. */
	block: LiveBlock | null;
	after: string | null;
}

export interface LiveDocumentState {
	/** Bumped for every accepted change; a block's version is the seq it changed at. */
	seq: number;
	/** The newest saved revision the room's content is known to include. */
	revision: number;
	revisionId: string | null;
	/** The highest seq a tab reported as saved. */
	savedSeq: number;
	blocks: LiveBlock[];
	recoveries: LiveRecovery[];
	/** Recently applied op ids, oldest first, so a resent op is not applied twice. */
	applied: string[];
}

export const LIVE_APPLIED_MEMORY = 512;
export const LIVE_RECOVERY_LIMIT = 50;
export const LIVE_MAX_OPS_PER_FRAME = 64;
export const LIVE_MAX_BLOCKS = 2_000;
/**
 * A block bigger than this, or a document with more blocks than
 * `LIVE_MAX_BLOCKS`, is not shared live; it travels with the normal save only.
 * Both keep each stored record of the room under its per-value limit.
 */
export const LIVE_MAX_BLOCK_BYTES = 96 * 1024;

const ID = /^[A-Za-z0-9:_-]{1,40}$/;

export function isLiveId(value: unknown): value is string {
	return typeof value === "string" && ID.test(value);
}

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

export function emptyLiveDocument(): LiveDocumentState {
	return {
		seq: 0,
		revision: 0,
		revisionId: null,
		savedSeq: 0,
		blocks: [],
		recoveries: [],
		applied: [],
	};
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

/** Start a room's copy of a document from a saved revision. */
export function seedLiveDocument(input: {
	revision: number;
	revisionId: string | null;
	nodes: LiveNode[];
	ids?: string[];
}): LiveDocumentState {
	const ids =
		input.ids ??
		seedLiveBlockIds(
			input.revisionId ?? `rev${input.revision}`,
			input.nodes.length,
		);
	return {
		...emptyLiveDocument(),
		seq: 1,
		revision: input.revision,
		revisionId: input.revisionId,
		blocks: input.nodes.map((node, index) => ({
			id: ids[index]!,
			version: 1,
			node,
		})),
	};
}

/**
 * Apply one op to the room's copy. Mutates `state` and returns what happened
 * plus the block changes to tell every subscribed tab.
 */
export function applyLiveOp(
	state: LiveDocumentState,
	op: LiveOp,
	author: string,
	now: number,
): { result: LiveOpResult; changes: LiveChange[]; recoveriesChanged: boolean } {
	const index = (id: string) => state.blocks.findIndex((b) => b.id === id);
	const before = (at: number) => (at > 0 ? state.blocks[at - 1]!.id : null);
	const describe = (
		status: LiveOpStatus,
		blockId: string | null,
	): LiveOpResult => {
		const at = blockId === null ? -1 : index(blockId);
		return {
			opId: op.opId,
			status,
			blockId,
			block: at < 0 ? null : { ...state.blocks[at]! },
			after: at < 0 ? null : before(at),
		};
	};
	const blockOf = (o: LiveOp) =>
		o.kind === "dismiss" ? null : (o as { blockId: string }).blockId;
	if (state.applied.includes(op.opId))
		return {
			result: describe("duplicate", blockOf(op)),
			changes: [],
			recoveriesChanged: false,
		};
	const remember = () => {
		state.applied.push(op.opId);
		if (state.applied.length > LIVE_APPLIED_MEMORY)
			state.applied.splice(0, state.applied.length - LIVE_APPLIED_MEMORY);
	};
	let recoveriesChanged = false;
	const retain = (
		blockId: string,
		node: LiveNode | null,
		after: string | null,
	) => {
		state.recoveries.push({
			id: op.opId,
			blockId,
			node,
			after,
			author,
			at: now,
		});
		if (state.recoveries.length > LIVE_RECOVERY_LIMIT)
			state.recoveries.splice(0, state.recoveries.length - LIVE_RECOVERY_LIMIT);
		recoveriesChanged = true;
	};
	const changed = (blockId: string): LiveChange => {
		const at = index(blockId);
		return {
			opId: op.opId,
			blockId,
			block: at < 0 ? null : { ...state.blocks[at]! },
			after: at < 0 ? null : before(at),
		};
	};
	remember();
	if (op.kind === "dismiss") {
		const count = state.recoveries.length;
		state.recoveries = state.recoveries.filter((r) => r.id !== op.recoveryId);
		return {
			result: describe("applied", null),
			changes: [],
			recoveriesChanged: count !== state.recoveries.length,
		};
	}
	if (op.kind === "retain") {
		retain(op.blockId, op.node, op.after);
		return {
			result: describe("applied", op.blockId),
			changes: [],
			recoveriesChanged,
		};
	}
	const at = index(op.blockId);
	const current = at < 0 ? undefined : state.blocks[at]!;
	if (op.kind === "delete") {
		if (!current)
			return {
				result: describe("applied", op.blockId),
				changes: [],
				recoveriesChanged,
			};
		if (current.version !== op.base) {
			// Someone edited the block after this tab last saw it: their edit
			// stays, and the deletion is kept for an explicit decision.
			retain(op.blockId, null, before(at));
			return {
				result: describe("conflict", op.blockId),
				changes: [],
				recoveriesChanged,
			};
		}
		state.blocks.splice(at, 1);
		state.seq++;
		return {
			result: describe("applied", op.blockId),
			changes: [
				{ opId: op.opId, blockId: op.blockId, block: null, after: null },
			],
			recoveriesChanged,
		};
	}
	const resolve = () => {
		if (!op.resolves) return;
		const count = state.recoveries.length;
		state.recoveries = state.recoveries.filter((r) => r.id !== op.resolves);
		recoveriesChanged ||= count !== state.recoveries.length;
	};
	if (!current) {
		if (op.base !== null && !op.resolves) {
			// Edited here, deleted there: the deletion stands and the edit waits.
			retain(op.blockId, op.node, op.after);
			return {
				result: describe("conflict", op.blockId),
				changes: [],
				recoveriesChanged,
			};
		}
		if (state.blocks.length >= LIVE_MAX_BLOCKS)
			return {
				result: describe("conflict", op.blockId),
				changes: [],
				recoveriesChanged,
			};
		const anchor = op.after === null ? -1 : index(op.after);
		// A missing anchor was itself removed: the block goes at the end.
		const position =
			op.after === null ? 0 : anchor < 0 ? state.blocks.length : anchor + 1;
		state.seq++;
		state.blocks.splice(position, 0, {
			id: op.blockId,
			version: state.seq,
			node: op.node,
		});
		resolve();
		return {
			result: describe("applied", op.blockId),
			changes: [changed(op.blockId)],
			recoveriesChanged,
		};
	}
	if (sameLiveNode(current.node, op.node)) {
		resolve();
		return {
			result: describe("applied", op.blockId),
			changes: [],
			recoveriesChanged,
		};
	}
	let node: LiveNode;
	let status: LiveOpStatus = "applied";
	if (op.base === current.version) node = op.node;
	else {
		const merged =
			op.from && op.base !== null
				? mergeRichTextBlock(op.from, op.node, current.node)
				: ({ ok: false } as const);
		if (!merged.ok) {
			// Both changed the same words: the room's version stands.
			retain(op.blockId, op.node, before(at));
			return {
				result: describe("conflict", op.blockId),
				changes: [],
				recoveriesChanged,
			};
		}
		node = merged.node;
		status = "merged";
	}
	state.seq++;
	state.blocks[at] = { id: op.blockId, version: state.seq, node };
	resolve();
	return {
		result: describe(status, op.blockId),
		changes: [changed(op.blockId)],
		recoveriesChanged,
	};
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

// =======================================================================================
// Wire decoding. Structure only; the room applies the rules above.

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function isNode(value: unknown): value is LiveNode {
	const node = record(value);
	return (
		!!node &&
		typeof node.type === "string" &&
		node.type.length > 0 &&
		node.type.length <= 80 &&
		(node.content === undefined || Array.isArray(node.content)) &&
		(node.text === undefined || typeof node.text === "string")
	);
}

function version(value: unknown): number | null {
	return Number.isSafeInteger(value) && (value as number) >= 0
		? (value as number)
		: null;
}

export function parseLiveOp(value: unknown): LiveOp | null {
	const input = record(value);
	if (!input || !isLiveId(input.opId)) return null;
	const opId = input.opId;
	if (input.kind === "dismiss")
		return isLiveId(input.recoveryId)
			? { opId, kind: "dismiss", recoveryId: input.recoveryId }
			: null;
	if (!isLiveId(input.blockId)) return null;
	const blockId = input.blockId;
	const after =
		input.after === null || input.after === undefined
			? null
			: isLiveId(input.after)
				? input.after
				: undefined;
	if (input.kind === "delete") {
		const base = version(input.base);
		return base === null ? null : { opId, kind: "delete", blockId, base };
	}
	if (input.kind === "retain") {
		if (after === undefined) return null;
		if (input.node !== null && !isNode(input.node)) return null;
		return {
			opId,
			kind: "retain",
			blockId,
			after,
			node: input.node as LiveNode | null,
		};
	}
	if (input.kind !== "put" || after === undefined || !isNode(input.node))
		return null;
	const base = input.base === null ? null : version(input.base);
	if (base === null && input.base !== null) return null;
	if (input.from !== undefined && !isNode(input.from)) return null;
	if (input.resolves !== undefined && !isLiveId(input.resolves)) return null;
	return {
		opId,
		kind: "put",
		blockId,
		after,
		base,
		node: input.node,
		...(input.from !== undefined ? { from: input.from as LiveNode } : {}),
		...(input.resolves !== undefined
			? { resolves: input.resolves as string }
			: {}),
	};
}

export function parseLiveBlock(value: unknown): LiveBlock | null {
	const input = record(value);
	const v = version(input?.version);
	return input && isLiveId(input.id) && v !== null && isNode(input.node)
		? { id: input.id, version: v, node: input.node }
		: null;
}

export function parseLiveChange(value: unknown): LiveChange | null {
	const input = record(value);
	if (!input || !isLiveId(input.blockId)) return null;
	const block = input.block === null ? null : parseLiveBlock(input.block);
	if (input.block !== null && !block) return null;
	if (input.after !== null && !isLiveId(input.after)) return null;
	if (input.opId !== null && !isLiveId(input.opId)) return null;
	return {
		opId: input.opId as string | null,
		blockId: input.blockId,
		block,
		after: input.after as string | null,
	};
}

export function parseLiveOpResult(value: unknown): LiveOpResult | null {
	const input = record(value);
	if (
		!input ||
		!isLiveId(input.opId) ||
		!["applied", "merged", "conflict", "duplicate"].includes(
			String(input.status),
		) ||
		(input.blockId !== null && !isLiveId(input.blockId)) ||
		(input.after !== null && !isLiveId(input.after))
	)
		return null;
	const block = input.block === null ? null : parseLiveBlock(input.block);
	if (input.block !== null && !block) return null;
	return {
		opId: input.opId,
		status: input.status as LiveOpStatus,
		blockId: input.blockId as string | null,
		block,
		after: input.after as string | null,
	};
}

export function parseLiveRecovery(value: unknown): LiveRecovery | null {
	const input = record(value);
	if (
		!input ||
		!isLiveId(input.id) ||
		!isLiveId(input.blockId) ||
		(input.node !== null && !isNode(input.node)) ||
		(input.after !== null && !isLiveId(input.after)) ||
		typeof input.author !== "string" ||
		!Number.isFinite(input.at)
	)
		return null;
	return {
		id: input.id,
		blockId: input.blockId,
		node: input.node as LiveNode | null,
		after: input.after as string | null,
		author: input.author,
		at: Number(input.at),
	};
}

/** The part of the room's copy a tab is sent when it subscribes. */
export interface LiveDocumentView {
	seq: number;
	revision: number;
	revisionId: string | null;
	savedSeq: number;
	blocks: LiveBlock[];
	recoveries: LiveRecovery[];
}

export function parseLiveDocumentView(value: unknown): LiveDocumentView | null {
	const input = record(value);
	if (
		!input ||
		!Array.isArray(input.blocks) ||
		!Array.isArray(input.recoveries)
	)
		return null;
	const seq = version(input.seq);
	const revision = version(input.revision);
	const savedSeq = version(input.savedSeq);
	if (seq === null || revision === null || savedSeq === null) return null;
	if (input.revisionId !== null && typeof input.revisionId !== "string")
		return null;
	const blocks = input.blocks.map(parseLiveBlock);
	const recoveries = input.recoveries.map(parseLiveRecovery);
	if (blocks.some((b) => !b) || recoveries.some((r) => !r)) return null;
	return {
		seq,
		revision,
		revisionId: input.revisionId as string | null,
		savedSeq,
		blocks: blocks as LiveBlock[],
		recoveries: recoveries as LiveRecovery[],
	};
}

/**
 * Three-way merge of whole documents given as their block lists, by the same
 * rules as a saved document. With `prefer`, overlapping changes take that
 * side and the merge always succeeds.
 */
export function mergeLiveNodes(
	base: LiveNode[],
	mine: LiveNode[],
	theirs: LiveNode[],
	prefer?: OutputMergePreference,
): LiveNode[] | null {
	const wrap = (nodes: LiveNode[]) =>
		({
			kind: "document",
			blocks: [],
			richText: { type: "doc", content: nodes },
		}) as unknown as OsOutputContent;
	const merged = mergeOutputContent(wrap(base), wrap(mine), wrap(theirs), {
		...(prefer ? { prefer } : {}),
	});
	if (!merged.ok || merged.content.kind !== "document") return null;
	return (merged.content.richText?.content ?? []) as LiveNode[];
}

import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	mergeOutputContent,
	mergeRichTextBlock,
	type OutputMergePreference,
} from "@tedix/api-contract/utils/output-merge";
import {
	LIVE_MAX_BLOCKS,
	sameLiveNode,
	seedLiveBlockIds,
} from "./live-document-blocks";
import type {
	LiveChange,
	LiveDocumentState,
	LiveNode,
	LiveOp,
	LiveOpResult,
	LiveOpStatus,
} from "./live-document-types";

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

export const LIVE_APPLIED_MEMORY = 512;
export const LIVE_RECOVERY_LIMIT = 50;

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

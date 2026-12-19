import type {
	LiveBlock,
	LiveChange,
	LiveDocumentView,
	LiveNode,
	LiveOp,
	LiveOpResult,
	LiveOpStatus,
	LiveRecovery,
} from "./live-document-types";

// These decoders validate structure; the room applies the editing rules.
export const LIVE_MAX_OPS_PER_FRAME = 64;

const ID = /^[A-Za-z0-9:_-]{1,40}$/;

export function isLiveId(value: unknown): value is string {
	return typeof value === "string" && ID.test(value);
}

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

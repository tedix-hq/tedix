import {
	applyLiveOp,
	seedLiveDocument,
} from "@tedix/api-contract/utils/live-document";
import {
	LIVE_MAX_BLOCK_BYTES,
	LIVE_MAX_BLOCKS,
} from "@tedix/api-contract/utils/live-document-blocks";
import type {
	LiveBlock,
	LiveChange,
	LiveDocumentState,
	LiveDocumentView,
	LiveNode,
	LiveOp,
	LiveOpResult,
	LiveRecovery,
} from "@tedix/api-contract/utils/live-document-types";
import {
	WITHHELD_NOTICES,
	withoutQuotedReads,
} from "@tedix/api-contract/utils/withheld-billing";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { OtAuthorityStorage } from "./ot/ot-authority-types";

/**
 * The workspace room's copies of the documents its members have open, one
 * per file, each stored as a record per block so a keystroke rewrites one
 * small record rather than the whole document.
 *
 *   live:<outputId>:meta     seq, saved revision, recent op ids
 *   live:<outputId>:order    block ids in document order
 *   live:<outputId>:b:<id>   one block: version and content
 *   live:<outputId>:r:<id>   one kept edit (recovery)
 *
 * Writes are enqueued and not awaited, like the OT authority's: the Durable
 * Object's output gate holds the replies and broadcasts until they commit.
 */

type Meta = Pick<
	LiveDocumentState,
	"seq" | "revision" | "revisionId" | "savedSeq" | "applied"
>;

export class LiveDocumentTooLargeError extends Error {
	static readonly publicMessage =
		"This document is too large to share live; changes still save normally.";

	constructor() {
		super(LiveDocumentTooLargeError.publicMessage);
	}
}

const withoutReads = (node: LiveNode) =>
	withoutQuotedReads(node as unknown as JsonValue) as unknown as LiveNode;

const tooLarge = (node: LiveNode) =>
	JSON.stringify(node).length > LIVE_MAX_BLOCK_BYTES;

export class LiveDocuments {
	readonly #docs = new Map<string, LiveDocumentState>();

	constructor(private readonly storage: OtAuthorityStorage) {}

	async #load(outputId: string): Promise<LiveDocumentState | null> {
		const cached = this.#docs.get(outputId);
		if (cached) return cached;
		const prefix = `live:${outputId}:`;
		const records = await this.storage.list<unknown>({ prefix });
		// Another message may have loaded it while this one waited.
		const raced = this.#docs.get(outputId);
		if (raced) return raced;
		const meta = records.get(`${prefix}meta`) as Meta | undefined;
		const order = records.get(`${prefix}order`) as string[] | undefined;
		if (!meta || !order) return null;
		const blocks: LiveBlock[] = [];
		for (const id of order) {
			const value = records.get(`${prefix}b:${id}`) as
				| { version: number; node: LiveNode }
				| undefined;
			if (!value) return null;
			blocks.push({ id, version: value.version, node: value.node });
		}
		const recoveries = [...records]
			.filter(([key]) => key.startsWith(`${prefix}r:`))
			.map(([, value]) => value as LiveRecovery)
			.sort((a, b) => a.at - b.at);
		const doc: LiveDocumentState = { ...meta, blocks, recoveries };
		this.#docs.set(outputId, doc);
		return doc;
	}

	#writeMeta(outputId: string, doc: LiveDocumentState): void {
		const { seq, revision, revisionId, savedSeq, applied } = doc;
		void this.storage.put(`live:${outputId}:meta`, {
			seq,
			revision,
			revisionId,
			savedSeq,
			applied,
		} satisfies Meta);
	}

	#writeOrder(outputId: string, doc: LiveDocumentState): void {
		void this.storage.put(
			`live:${outputId}:order`,
			doc.blocks.map((block) => block.id),
		);
	}

	#writeBlock(outputId: string, block: LiveBlock): void {
		void this.storage.put(`live:${outputId}:b:${block.id}`, {
			version: block.version,
			node: block.node,
		});
	}

	static view(doc: LiveDocumentState): LiveDocumentView {
		return {
			seq: doc.seq,
			revision: doc.revision,
			revisionId: doc.revisionId,
			savedSeq: doc.savedSeq,
			blocks: doc.blocks,
			recoveries: doc.recoveries,
		};
	}

	/**
	 * The room's copy of a file, started from the tab's saved revision when
	 * the room has none. An existing copy is never replaced here: the tab
	 * reconciles a newer saved revision through ordinary ops.
	 */
	async join(
		outputId: string,
		offer: { revision: number; revisionId: string | null; nodes: LiveNode[] },
	): Promise<LiveDocumentView> {
		const existing = await this.#load(outputId);
		if (existing) {
			const saved = JSON.stringify(offer.nodes);
			if (WITHHELD_NOTICES.some((notice) => saved.includes(notice)))
				this.#withholdReads(outputId, existing);
			return LiveDocuments.view(existing);
		}
		if (offer.nodes.length > LIVE_MAX_BLOCKS || offer.nodes.some(tooLarge))
			throw new LiveDocumentTooLargeError();
		const doc = seedLiveDocument(offer);
		this.#docs.set(outputId, doc);
		for (const block of doc.blocks) this.#writeBlock(outputId, block);
		this.#writeOrder(outputId, doc);
		this.#writeMeta(outputId, doc);
		return LiveDocuments.view(doc);
	}

	/**
	 * Billing figures were taken out of the saved file in place, under the same
	 * revision, so no tab would bring this copy up to date. Other edits stay.
	 */
	#withholdReads(outputId: string, doc: LiveDocumentState): void {
		let changed = false;
		for (const block of doc.blocks) {
			const node = withoutReads(block.node);
			if (node === block.node) continue;
			block.node = node;
			block.version++;
			changed = true;
			this.#writeBlock(outputId, block);
		}
		for (const recovery of doc.recoveries) {
			const node = recovery.node && withoutReads(recovery.node);
			if (node === recovery.node) continue;
			recovery.node = node;
			void this.storage.put(`live:${outputId}:r:${recovery.id}`, recovery);
		}
		if (!changed) return;
		doc.seq++;
		this.#writeMeta(outputId, doc);
	}

	/** Apply a tab's ops in order. `null` when the room has no copy to apply them to. */
	async apply(
		outputId: string,
		ops: LiveOp[],
		author: string,
		now: number,
	): Promise<{
		seq: number;
		results: LiveOpResult[];
		changes: LiveChange[];
		recoveries?: LiveRecovery[];
	} | null> {
		const doc = await this.#load(outputId);
		if (!doc) return null;
		const results: LiveOpResult[] = [];
		const changes: LiveChange[] = [];
		const recoveriesBefore = new Set(doc.recoveries.map((r) => r.id));
		let recoveriesChanged = false;
		const orderBefore = doc.blocks.map((block) => block.id).join("\n");
		for (const op of ops) {
			if (
				(op.kind === "put" || op.kind === "retain") &&
				op.node &&
				tooLarge(op.node)
			) {
				results.push({
					opId: op.opId,
					status: "conflict",
					blockId: op.blockId,
					block: doc.blocks.find((b) => b.id === op.blockId) ?? null,
					after: null,
				});
				continue;
			}
			const outcome = applyLiveOp(doc, op, author, now);
			results.push(outcome.result);
			changes.push(...outcome.changes);
			recoveriesChanged ||= outcome.recoveriesChanged;
		}
		for (const change of changes) {
			if (change.block) this.#writeBlock(outputId, change.block);
			else void this.storage.delete(`live:${outputId}:b:${change.blockId}`);
		}
		if (doc.blocks.map((block) => block.id).join("\n") !== orderBefore)
			this.#writeOrder(outputId, doc);
		if (recoveriesChanged) {
			const now = new Set(doc.recoveries.map((r) => r.id));
			for (const recovery of doc.recoveries)
				if (!recoveriesBefore.has(recovery.id))
					void this.storage.put(`live:${outputId}:r:${recovery.id}`, recovery);
			for (const id of recoveriesBefore)
				if (!now.has(id)) void this.storage.delete(`live:${outputId}:r:${id}`);
		}
		this.#writeMeta(outputId, doc);
		return {
			seq: doc.seq,
			results,
			changes,
			...(recoveriesChanged ? { recoveries: doc.recoveries } : {}),
		};
	}

	/**
	 * A tab saved the room's copy as `revision`. Only a newer revision moves
	 * the room's record, so a late or repeated report cannot move it back.
	 */
	async stamp(
		outputId: string,
		input: { revision: number; revisionId: string; seq: number },
	): Promise<LiveDocumentState | null> {
		const doc = await this.#load(outputId);
		if (!doc || input.revision <= doc.revision) return null;
		doc.revision = input.revision;
		doc.revisionId = input.revisionId;
		doc.savedSeq = Math.max(doc.savedSeq, Math.min(input.seq, doc.seq));
		this.#writeMeta(outputId, doc);
		return doc;
	}
}

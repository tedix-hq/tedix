import { mergeLiveNodes } from "@tedix/api-contract/utils/live-document";
import {
	alignLiveBlocks,
	liveNodeKey,
	newLiveBlockId,
	sameLiveNode,
	seedLiveBlockIds,
} from "@tedix/api-contract/utils/live-document-blocks";
import type {
	LiveBlock,
	LiveChange,
	LiveDocumentView,
	LiveNode,
	LiveOp,
	LiveOpResult,
	LiveRecovery,
} from "@tedix/api-contract/utils/live-document-types";
import { mergeRichTextBlock } from "@tedix/api-contract/utils/output-merge";

/**
 * The document editor's side of live editing
 * (`@tedix/api-contract/utils/live-document`).
 *
 * It keeps the room's copy as this tab last heard it (`known`), sends what
 * the person changed as block ops a moment after they type, and puts other
 * people's block changes on screen. One op per block is in flight at a time:
 * typing on in a block waits for the room's answer to the last change before
 * the next is sent, so the room always sees a change made on the version it
 * last confirmed and the person's own words never conflict with themselves.
 *
 * Nothing here touches the screen directly; `LiveEditor` does, so the rules
 * can be exercised without a browser.
 */

export interface LiveEditor {
	/** The document's top-level blocks as they are on screen now. */
	read(): LiveNode[];
	/** Show these blocks, changing only what differs, without undo or focus. */
	write(nodes: LiveNode[]): void;
	/** An input method is composing text: the screen must not change under it. */
	composing(): boolean;
}

export interface LiveTransport {
	join(offer: {
		revision: number;
		revisionId: string | null;
		nodes: LiveNode[];
	}): Promise<LiveDocumentView>;
	ops(ops: LiveOp[]): Promise<{ seq: number; results: LiveOpResult[] }>;
	stamp(input: { revision: number; revisionId: string; seq: number }): void;
}

/** How long after a keystroke its block is sent. */
export const LIVE_FLUSH_MS = 60;

type Pending = { op: LiveOp; node: LiveNode | null };

export class LiveDocSync {
	#known = new Map<string, LiveBlock>();
	#order: string[] = [];
	#inflight = new Map<string, Pending>();
	/** The request in flight, kept whole so a reconnect resends the same op ids. */
	#sending: LiveOp[] | null = null;
	#mine = new Set<string>();
	#deferred: LiveChange[] = [];
	#recoveries: LiveRecovery[] = [];
	#timer: ReturnType<typeof setTimeout> | undefined;
	#again = false;
	#idSeed: string | null = null;
	#afterFlush: (() => void)[] = [];
	seq = 0;
	savedSeq = 0;
	/** The newest saved revision the room's copy is known to include. */
	revision = 0;
	active = false;

	constructor(
		private readonly editor: LiveEditor,
		private readonly transport: LiveTransport,
		private readonly hooks: {
			onRecoveries?(recoveries: LiveRecovery[]): void;
			onRemote?(): void;
			onFailure?(error: unknown): void;
			/** The saved copy at `revision`, if it is still stored. */
			readRevision?(revision: number): Promise<LiveNode[] | undefined>;
		} = {},
	) {}

	get recoveries(): LiveRecovery[] {
		return this.#recoveries;
	}

	/** Whether every change on screen has reached the room. */
	get settled(): boolean {
		return (
			!this.#sending &&
			this.#deferred.length === 0 &&
			this.#unsent().length === 0
		);
	}

	/**
	 * Join the room for this document. `opened` is the saved revision the tab
	 * read; `draft` is unsaved text kept from an earlier visit, with the saved
	 * blocks it was written on when they are still available.
	 */
	async start(
		opened: { revision: number; revisionId: string | null; nodes: LiveNode[] },
		draft?: { base: LiveNode[] | null; nodes: LiveNode[] },
	): Promise<void> {
		const view = await this.transport.join(opened);
		let target = view.blocks.map((block) => block.node);
		const retained: LiveNode[] = [];
		const lost = (from: LiveNode[], into: LiveNode[]) => {
			const kept = new Set(into.map(liveNodeKey));
			for (const node of from)
				if (!kept.has(liveNodeKey(node))) retained.push(node);
		};
		if (view.revision < opened.revision) {
			// The file was saved outside the room since the room last heard of
			// it. The saved file is authoritative; the room's unsaved changes
			// merge in where they do not overlap and are kept aside where they do.
			const base = await this.hooks.readRevision?.(view.revision);
			const merged = base
				? mergeLiveNodes(base, target, opened.nodes, "theirs")
				: null;
			const next = merged ?? opened.nodes;
			lost(target, next);
			target = next;
			this.#idSeed = opened.revisionId;
		}
		if (draft) {
			const merged = draft.base
				? mergeLiveNodes(draft.base, draft.nodes, target, "theirs")
				: null;
			const next = merged ?? target;
			lost(draft.nodes, next);
			target = next;
		}
		this.#adopt(view);
		this.active = true;
		this.editor.write(target);
		for (const node of retained) this.#retainLater(node);
		if (view.revision < opened.revision && opened.revisionId)
			this.#afterFlush.push(() =>
				this.transport.stamp({
					revision: opened.revision,
					revisionId: opened.revisionId!,
					seq: this.seq,
				}),
			);
		await this.flush();
	}

	/**
	 * Join again after the connection came back. Ops that were in flight are
	 * sent again with the same ids; edits made meanwhile merge with what
	 * others did, and where they overlap the room's version stands and the
	 * edit is kept aside.
	 */
	async reconnect(opened: {
		revision: number;
		revisionId: string | null;
		nodes: LiveNode[];
	}): Promise<void> {
		const before = this.#submitted().map((block) => block.node);
		const view = await this.transport.join({
			...opened,
			nodes: before,
		});
		if (this.#sending) {
			const ops = this.#sending;
			this.#sending = null;
			await this.#send(ops);
		}
		const after = this.#submitted().map((block) => block.node);
		const fresh = view.blocks.map((block) => block.node);
		const shown = this.editor.read();
		if (!sameList(after, fresh)) {
			const merged =
				mergeLiveNodes(after, shown, fresh) ??
				mergeLiveNodes(after, shown, fresh, "theirs")!;
			const kept = new Set(merged.map(liveNodeKey));
			for (const node of shown)
				if (
					!kept.has(liveNodeKey(node)) &&
					!after.some((n) => sameLiveNode(n, node))
				)
					this.#retainLater(node);
			this.#adopt(view);
			this.editor.write(merged);
		} else this.#adopt(view);
		this.active = true;
		await this.flush();
	}

	stop(): void {
		this.active = false;
		clearTimeout(this.#timer);
	}

	/** The person changed the document. */
	changed(): void {
		if (!this.active) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.flush(), LIVE_FLUSH_MS);
	}

	/** Run `work` once everything on screen has reached the room. */
	whenSettled(work: () => void): void {
		if (this.settled) work();
		else this.#afterFlush.push(work);
	}

	/**
	 * Blocks that will join the room as new because of a saved revision get
	 * ids from that revision, so two tabs bringing in the same revision agree.
	 */
	seedNewIds(revisionId: string): void {
		this.#idSeed = revisionId;
	}

	/** Send what changed on screen since the room last confirmed it. */
	async flush(): Promise<void> {
		clearTimeout(this.#timer);
		if (!this.active) return;
		if (this.#sending) {
			this.#again = true;
			return;
		}
		const ops = this.#unsent();
		if (ops.length === 0) {
			this.#settle();
			return;
		}
		try {
			await this.#send(ops);
		} catch (error) {
			this.hooks.onFailure?.(error);
			return;
		}
		if (this.#again || this.#unsent().length > 0) {
			this.#again = false;
			await this.flush();
		} else this.#settle();
	}

	#settle(): void {
		if (!this.settled) return;
		for (const work of this.#afterFlush.splice(0)) work();
	}

	/** Other people's changes, as the room broadcast them. */
	receive(frame: {
		seq: number;
		changes: LiveChange[];
		recoveries?: LiveRecovery[];
	}): void {
		if (frame.recoveries) this.#setRecoveries(frame.recoveries);
		const theirs = frame.changes.filter(
			(change) => !change.opId || !this.#mine.has(change.opId),
		);
		this.#deferred.push(...theirs);
		this.seq = Math.max(this.seq, frame.seq);
		this.#applyDeferred();
	}

	/** Someone saved the room's copy. */
	stamped(frame: { revision: number; savedSeq: number }): void {
		this.revision = Math.max(this.revision, frame.revision);
		this.savedSeq = Math.max(this.savedSeq, frame.savedSeq);
	}

	/** Composition ended: changes held back while it ran can be shown. */
	resume(): void {
		this.#applyDeferred();
		this.changed();
	}

	/** Restore a kept edit: it lands as a new version of its block. */
	restore(recoveryId: string): Promise<void> {
		const recovery = this.#recoveries.find((r) => r.id === recoveryId);
		if (!recovery) return Promise.resolve();
		const current = this.#known.get(recovery.blockId);
		const op: LiveOp = recovery.node
			? {
					opId: newOpId(),
					kind: "put",
					blockId: current ? recovery.blockId : newLiveBlockId(),
					after: current
						? (this.#order[this.#order.indexOf(recovery.blockId) - 1] ?? null)
						: recovery.after && this.#known.has(recovery.after)
							? recovery.after
							: (this.#order.at(-1) ?? null),
					base: current ? current.version : null,
					node: recovery.node,
					resolves: recovery.id,
				}
			: current
				? {
						opId: newOpId(),
						kind: "delete",
						blockId: recovery.blockId,
						base: current.version,
					}
				: { opId: newOpId(), kind: "dismiss", recoveryId: recovery.id };
		const ops: LiveOp[] =
			op.kind === "delete"
				? [op, { opId: newOpId(), kind: "dismiss", recoveryId: recovery.id }]
				: [op];
		return this.#queueExtra(ops);
	}

	dismiss(recoveryId: string): Promise<void> {
		return this.#queueExtra([{ opId: newOpId(), kind: "dismiss", recoveryId }]);
	}

	#extra: LiveOp[] = [];
	#queueExtra(ops: LiveOp[]): Promise<void> {
		this.#extra.push(...ops);
		return this.flush();
	}

	#retainLater(node: LiveNode | null, blockId = newLiveBlockId()): void {
		this.#extra.push({
			opId: newOpId(),
			kind: "retain",
			blockId,
			after: null,
			node,
		});
	}

	#adopt(view: LiveDocumentView): void {
		this.#known = new Map(view.blocks.map((block) => [block.id, block]));
		this.#order = view.blocks.map((block) => block.id);
		this.#inflight.clear();
		this.#deferred = [];
		this.seq = Math.max(this.seq, view.seq);
		this.savedSeq = Math.max(this.savedSeq, view.savedSeq);
		this.revision = Math.max(this.revision, view.revision);
		this.#setRecoveries(view.recoveries);
	}

	#setRecoveries(recoveries: LiveRecovery[]): void {
		this.#recoveries = recoveries;
		this.hooks.onRecoveries?.(recoveries);
	}

	/** The room's copy with this tab's in-flight ops applied. */
	#submitted(): { id: string; node: LiveNode }[] {
		const order = [...this.#order];
		const nodes = new Map(
			[...this.#known].map(([id, block]) => [id, block.node]),
		);
		for (const [id, pending] of this.#inflight) {
			const op = pending.op;
			if (op.kind === "delete") {
				nodes.delete(id);
				order.splice(order.indexOf(id), 1);
			} else if (op.kind === "put") {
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

	#unsent(): LiveOp[] {
		const submitted = this.#submitted();
		const shown = this.editor.read();
		const seed = this.#idSeed;
		const seeded = seed ? seedLiveBlockIds(seed, shown.length) : null;
		const ids = alignLiveBlocks(submitted, shown, (index) =>
			seeded && !this.#known.has(seeded[index]!)
				? seeded[index]!
				: newLiveBlockId(),
		);
		const byId = new Map(submitted.map((block) => [block.id, block.node]));
		const ops: LiveOp[] = [...this.#extra];
		ids.forEach((id, index) => {
			const node = shown[index]!;
			const known = this.#known.get(id);
			if (!byId.has(id))
				ops.push({
					opId: newOpId(),
					kind: "put",
					blockId: id,
					after: index > 0 ? ids[index - 1]! : null,
					base: null,
					node,
				});
			else if (!sameLiveNode(byId.get(id), node) && !this.#inflight.has(id))
				ops.push({
					opId: newOpId(),
					kind: "put",
					blockId: id,
					after: index > 0 ? ids[index - 1]! : null,
					base: known ? known.version : null,
					...(known ? { from: known.node } : {}),
					node,
				});
		});
		const kept = new Set(ids);
		for (const { id } of submitted)
			if (!kept.has(id) && !this.#inflight.has(id) && this.#known.has(id))
				ops.push({
					opId: newOpId(),
					kind: "delete",
					blockId: id,
					base: this.#known.get(id)!.version,
				});
		return ops.slice(0, 64);
	}

	async #send(ops: LiveOp[]): Promise<void> {
		this.#sending = ops;
		this.#extra = this.#extra.filter((op) => !ops.includes(op));
		for (const op of ops) {
			this.#mine.add(op.opId);
			// Only recent echoes can still arrive; older ids are not needed.
			if (this.#mine.size > 2048)
				this.#mine.delete(this.#mine.values().next().value!);
			if (op.kind === "put" || op.kind === "delete")
				this.#inflight.set(op.blockId, {
					op,
					node: op.kind === "put" ? op.node : null,
				});
		}
		const answer = await this.transport.ops(ops);
		this.#sending = null;
		this.#idSeed = null;
		this.seq = Math.max(this.seq, answer.seq);
		const shown = this.editor.read();
		const submitted = this.#submitted();
		const ids = alignLiveBlocks(submitted, shown);
		let next = [...shown];
		let nextIds = [...ids];
		for (const result of answer.results) {
			const op = ops.find((item) => item.opId === result.opId);
			if (!op || (op.kind !== "put" && op.kind !== "delete")) continue;
			const pending = this.#inflight.get(op.blockId);
			if (pending?.op === op) this.#inflight.delete(op.blockId);
			this.#record(result);
			const at = nextIds.indexOf(op.blockId);
			if (op.kind === "put" && op.resolves && result.block) {
				// A restored edit was not typed here: put it on screen.
				if (at >= 0) next[at] = result.block.node;
				else {
					const anchor = result.after ? nextIds.indexOf(result.after) : -1;
					next.splice(anchor + 1, 0, result.block.node);
					nextIds.splice(anchor + 1, 0, op.blockId);
				}
			} else if (result.status === "conflict") {
				// The room kept its version; this edit is kept aside there.
				if (result.block) {
					if (at >= 0) next[at] = result.block.node;
					else {
						const anchor = result.after ? nextIds.indexOf(result.after) : -1;
						next.splice(anchor + 1, 0, result.block.node);
						nextIds.splice(anchor + 1, 0, op.blockId);
					}
				} else if (at >= 0) {
					next.splice(at, 1);
					nextIds.splice(at, 1);
				}
			} else if (
				result.block &&
				op.kind === "put" &&
				at >= 0 &&
				!sameLiveNode(result.block.node, op.node)
			) {
				// The room merged someone else's words in: bring them on screen
				// without losing what was typed since this op was sent.
				const merged = mergeRichTextBlock(
					op.node,
					next[at]!,
					result.block.node,
				);
				next[at] = merged.ok ? merged.node : result.block.node;
			}
		}
		if (!sameList(next, shown)) this.#write(next);
		next = [];
		nextIds = [];
		this.#applyDeferred();
	}

	#record(result: LiveOpResult): void {
		const id = result.blockId;
		if (!id) return;
		if (!result.block) {
			this.#known.delete(id);
			this.#order = this.#order.filter((item) => item !== id);
			return;
		}
		const current = this.#known.get(id);
		if (current && current.version > result.block.version) return;
		this.#known.set(id, result.block);
		if (!this.#order.includes(id)) {
			const at =
				result.after === null ? 0 : this.#order.indexOf(result.after) + 1;
			this.#order.splice(
				result.after !== null && at === 0 ? this.#order.length : at,
				0,
				id,
			);
		}
	}

	#write(nodes: LiveNode[]): void {
		this.editor.write(nodes);
	}

	/** Put deferred remote changes on screen where nothing holds them back. */
	#applyDeferred(): void {
		if (this.#deferred.length === 0 || this.editor.composing()) return;
		const shown = this.editor.read();
		const submitted = this.#submitted();
		const ids = alignLiveBlocks(submitted, shown);
		const next = [...shown];
		const nextIds = [...ids];
		const waiting: LiveChange[] = [];
		let moved = false;
		for (const change of this.#deferred) {
			const id = change.blockId;
			if (this.#inflight.has(id)) {
				waiting.push(change);
				continue;
			}
			const known = this.#known.get(id);
			if (change.block && known && change.block.version <= known.version)
				continue;
			const at = nextIds.indexOf(id);
			if (!change.block) {
				// Removed by someone else. Text typed into it here is kept aside.
				if (at >= 0) {
					if (known && !sameLiveNode(next[at], known.node))
						this.#retainLater(next[at]!, id);
					next.splice(at, 1);
					nextIds.splice(at, 1);
				}
				this.#known.delete(id);
				this.#order = this.#order.filter((item) => item !== id);
				moved = true;
				continue;
			}
			if (!known) {
				const anchor =
					change.after === null ? -1 : nextIds.indexOf(change.after);
				const position =
					change.after === null ? 0 : anchor < 0 ? next.length : anchor + 1;
				if (at < 0) {
					next.splice(position, 0, change.block.node);
					nextIds.splice(position, 0, id);
				}
				const orderAt =
					change.after === null ? 0 : this.#order.indexOf(change.after) + 1;
				this.#order.splice(
					change.after !== null && orderAt === 0 ? this.#order.length : orderAt,
					0,
					id,
				);
				this.#known.set(id, change.block);
				moved = true;
				continue;
			}
			if (at < 0) {
				// Removed here but not yet sent: their edit stands; the removal
				// is kept aside.
				const anchor =
					change.after === null ? -1 : nextIds.indexOf(change.after);
				next.splice(anchor + 1, 0, change.block.node);
				nextIds.splice(anchor + 1, 0, id);
				this.#retainLater(null, id);
			} else if (sameLiveNode(next[at], known.node))
				next[at] = change.block.node;
			else {
				const merged = mergeRichTextBlock(
					known.node,
					next[at]!,
					change.block.node,
				);
				if (merged.ok) next[at] = merged.node;
				else {
					this.#retainLater(next[at]!, id);
					next[at] = change.block.node;
				}
			}
			this.#known.set(id, change.block);
			moved = true;
		}
		this.#deferred = waiting;
		if (moved && !sameList(next, shown)) {
			this.#write(next);
			this.hooks.onRemote?.();
		}
		if (this.#extra.length > 0) this.changed();
		this.#settle();
	}
}

function sameList(a: LiveNode[], b: LiveNode[]): boolean {
	return (
		a.length === b.length && a.every((node, i) => sameLiveNode(node, b[i]))
	);
}

function newOpId(): string {
	return crypto.randomUUID();
}

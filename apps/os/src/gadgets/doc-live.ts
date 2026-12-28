import { mergeLiveNodes } from "@tedix/api-contract/utils/live-document";
import {
	alignLiveBlocks,
	liveNodeKey,
	newLiveBlockId,
	sameLiveNode,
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
import {
	fromSavedFile,
	LIVE_MAX_BATCH,
	type LiveBlockOp,
	newOpId,
	submittedBlocks,
	unsentBlockOps,
} from "./doc-live-ops";
import type { LiveTransport } from "./doc-live-transport";

export interface LiveEditor {
	/** The document's top-level blocks as they are on screen now. */
	read(): LiveNode[];
	/**
	 * Show these blocks, changing only what differs, without undo or focus.
	 * `origins` names, for each block, the shown block it was (-1 when new), so
	 * the caret stays in its own line when lines are added around it.
	 */
	write(nodes: LiveNode[], origins?: number[]): void;
	/** An input method is composing text: the screen must not change under it. */
	composing(): boolean;
}

/** How long after a keystroke its block is sent. */
const LIVE_FLUSH_MS = 60;
/**
 * How long to wait for word of a newer revision. The room hears of a save
 * right after it is stored, so only a lost notice or a stuck tab takes this long.
 */
const LIVE_NOTICE_MS = 2000;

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
export class LiveDocSync {
	#known = new Map<string, LiveBlock>();
	#order: string[] = [];
	#inflight = new Map<string, LiveBlockOp>();
	/** The request in flight, kept whole so a reconnect resends the same op ids. */
	#sending: LiveOp[] | null = null;
	#mine = new Set<string>();
	#deferred: LiveChange[] = [];
	#recoveries: LiveRecovery[] = [];
	#timer: ReturnType<typeof setTimeout> | undefined;
	#again = false;
	/** Set while blocks of a saved file are on their way into the room. */
	#fromSave = false;
	#afterFlush: (() => void)[] = [];
	#afterShare: (() => void)[] = [];
	#confirmed: { seq: number; nodes: LiveNode[] } = { seq: 0, nodes: [] };
	/** Changes heard before the joined copy is in place; `null` once it is. */
	#early: Parameters<LiveDocSync["receive"]>[0][] | null = [];
	#behind = false;
	/** The newest revision saved without the room, and the newest this tab was asked to bring in. */
	#outside = 0;
	#asked = 0;
	#listening = new Set<() => void>();
	seq = 0;
	savedSeq = 0;
	/** The newest saved revision the room's copy is known to include. */
	revision = 0;
	active = false;

	constructor(
		private readonly editor: LiveEditor,
		private readonly transport: LiveTransport,
		private readonly hooks: {
			/** The room's copy is on screen: frames and saves go through it. */
			onJoined?(): void;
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

	/**
	 * The room's copy as of change `seq`, exactly: no text of this tab the room
	 * has not answered for, and no change of someone else's left out. Saving
	 * this, and not the screen, is what lets a saved revision name the room
	 * state it holds.
	 */
	get confirmed(): { seq: number; nodes: LiveNode[] } {
		return this.#confirmed;
	}

	/** Whether the room has yet to take a newer saved file this tab joined with. */
	get behind(): boolean {
		return this.#behind;
	}

	/** Whether every change on screen has reached the room. */
	get settled(): boolean {
		return (
			this.#early === null &&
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
		const before = this.editor.read();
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
			this.#fromSave = true;
		}
		if (draft) {
			const merged = draft.base
				? mergeLiveNodes(draft.base, draft.nodes, target, "theirs")
				: null;
			const next = merged ?? target;
			lost(draft.nodes, next);
			target = next;
		}
		// The person may have typed while the room was answering.
		const shown = this.editor.read();
		if (!sameList(before, shown)) {
			const next =
				mergeLiveNodes(before, shown, target) ??
				mergeLiveNodes(before, shown, target, "theirs")!;
			lost(
				shown.filter((node) => !before.some((old) => sameLiveNode(old, node))),
				next,
			);
			target = next;
		}
		this.#adopt(view);
		this.active = true;
		this.editor.write(target);
		for (const node of retained) this.#retainLater(node);
		if (view.revision < opened.revision) {
			this.#behind = true;
			this.#afterShare.push(() => (this.#behind = false));
			if (opened.revisionId)
				this.#afterFlush.push(() =>
					this.transport.stamp({
						revision: opened.revision,
						revisionId: opened.revisionId!,
						seq: this.seq,
					}),
				);
		}
		const early = this.#early ?? [];
		this.#early = null;
		for (const frame of early) if (frame.seq > view.seq) this.receive(frame);
		this.hooks.onJoined?.();
		// Returns only once typing pauses, so nothing may wait for it to share.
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
		const offer = { ...opened, nodes: before };
		this.#early = [];
		let adoptedSeq = -1;
		try {
			let view = await this.transport.join(offer);
			if (this.#sending) {
				const ops = this.#sending;
				this.#sending = null;
				await this.#send(ops);
				// The first copy predates the resend and concurrent room edits.
				view = await this.transport.join(offer);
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
			adoptedSeq = view.seq;
		} finally {
			// Reply delivery can lag behind broadcasts made after the snapshot.
			const early = this.#early;
			this.#early = null;
			for (const frame of early)
				if (frame.seq > adoptedSeq) this.receive(frame);
		}
		this.active = true;
		await this.flush();
	}

	stop(): void {
		this.active = false;
		clearTimeout(this.#timer);
		this.#heard();
	}

	/** The person changed the document. */
	changed(): void {
		if (!this.active) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.flush(), LIVE_FLUSH_MS);
	}

	/** Run `work` once the room has confirmed what is on screen now. */
	whenShared(work: () => void): void {
		if (this.settled) return work();
		this.#afterShare.push(work);
		this.changed();
	}

	/** Send what is on screen and wait for the room's answer, at most `ms`. */
	async share(ms: number): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			new Promise<void>((resolve) => {
				this.whenShared(resolve);
				void this.flush();
			}),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, ms);
			}),
		]);
		clearTimeout(timer);
	}

	/**
	 * Wait until it is known how a newer saved `revision` reaches this tab.
	 * Merging it any earlier can add text the room already shows. Resolves to
	 * whether this tab has to merge it: not when the revision is a save of the
	 * room's own copy, or when another tab was asked to bring it in and did.
	 */
	async bringsIn(revision: number): Promise<boolean> {
		await this.#until(
			() => this.revision >= revision || this.#outside >= revision,
			LIVE_NOTICE_MS,
		);
		if (this.revision < revision && this.#asked < this.#outside)
			await this.#until(
				() => this.revision >= revision || this.#asked >= this.#outside,
				LIVE_NOTICE_MS,
			);
		return this.revision < revision;
	}

	#until(known: () => boolean, ms: number): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.#listening.delete(check);
				resolve();
			};
			const check = () => {
				if (known() || !this.active) done();
			};
			const timer = setTimeout(done, ms);
			this.#listening.add(check);
			check();
		});
	}

	#heard(): void {
		for (const check of this.#listening) check();
	}

	/**
	 * The screen is about to take in a saved revision. Its blocks join the room
	 * under ids made from their text, so two tabs doing this agree.
	 */
	takingSaved(): void {
		this.#fromSave = true;
	}

	/** Send what changed on screen since the room last confirmed it. */
	async flush(): Promise<void> {
		clearTimeout(this.#timer);
		if (!this.active) return;
		if (this.#sending || this.#early) {
			this.#again = true;
			return;
		}
		const ops = this.#unsent();
		// A full batch leaves some of them for the next one.
		if (ops.length < LIVE_MAX_BATCH) this.#fromSave = false;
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
		for (const work of [
			...this.#afterShare.splice(0),
			...this.#afterFlush.splice(0),
		])
			work();
	}

	/** Other people's changes, as the room broadcast them. */
	receive(frame: {
		seq: number;
		changes: LiveChange[];
		recoveries?: LiveRecovery[];
	}): void {
		if (this.#early) return void this.#early.push(frame);
		if (frame.recoveries) this.#setRecoveries(frame.recoveries);
		const theirs = frame.changes.filter(
			(change) => !change.opId || !this.#mine.has(change.opId),
		);
		this.#deferred.push(...theirs);
		this.seq = Math.max(this.seq, frame.seq);
		this.#applyDeferred();
		this.#confirm();
	}

	/** Someone saved the room's copy. */
	stamped(frame: { revision: number; savedSeq: number }): void {
		this.revision = Math.max(this.revision, frame.revision);
		this.savedSeq = Math.max(this.savedSeq, frame.savedSeq);
		// Every change up to there was sent before this frame.
		this.seq = Math.max(this.seq, frame.savedSeq);
		this.#confirm();
		this.#heard();
	}

	/** Someone saved the file without the room, such as an agent. */
	outside(frame: { revision: number; yours: boolean }): void {
		this.#outside = Math.max(this.#outside, frame.revision);
		if (frame.yours) this.#asked = Math.max(this.#asked, frame.revision);
		this.#heard();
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
		this.#heard();
		this.#confirm();
		this.#setRecoveries(view.recoveries);
	}

	#confirm(): void {
		if (this.#sending || this.#deferred.length > 0) return;
		this.#confirmed = {
			seq: this.seq,
			nodes: this.#order.flatMap((id) => this.#known.get(id)?.node ?? []),
		};
	}

	#setRecoveries(recoveries: LiveRecovery[]): void {
		this.#recoveries = recoveries;
		this.hooks.onRecoveries?.(recoveries);
	}

	#submitted() {
		return submittedBlocks(this.#known, this.#order, this.#inflight);
	}

	#unsent(): LiveOp[] {
		return unsentBlockOps(
			this.#submitted(),
			this.editor.read(),
			this.#known,
			this.#inflight,
			this.#fromSave,
			this.#extra,
		);
	}

	async #send(ops: LiveOp[]): Promise<void> {
		this.#sending = ops;
		// A full batch may leave some of the screen for the next one.
		const shared =
			!this.#early && ops.length < LIVE_MAX_BATCH
				? this.#afterShare.splice(0)
				: [];
		this.#extra = this.#extra.filter((op) => !ops.includes(op));
		for (const op of ops) {
			this.#mine.add(op.opId);
			// Only recent echoes can still arrive; older ids are not needed.
			if (this.#mine.size > 2048)
				this.#mine.delete(this.#mine.values().next().value!);
			if (op.kind === "put" || op.kind === "delete")
				this.#inflight.set(op.blockId, op);
		}
		let answer: Awaited<ReturnType<LiveTransport["ops"]>>;
		try {
			answer = await this.transport.ops(ops);
		} catch (error) {
			this.#afterShare.unshift(...shared);
			throw error;
		}
		this.#sending = null;
		this.seq = Math.max(this.seq, answer.seq);
		const shown = this.editor.read();
		const submitted = this.#submitted();
		const ids = alignLiveBlocks(submitted, shown);
		let next = [...shown];
		let nextIds = [...ids];
		for (const result of answer.results) {
			const op = ops.find((item) => item.opId === result.opId);
			if (!op || (op.kind !== "put" && op.kind !== "delete")) continue;
			if (this.#inflight.get(op.blockId) === op)
				this.#inflight.delete(op.blockId);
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
		if (!sameList(next, shown)) this.#write(next, nextIds, ids);
		next = [];
		nextIds = [];
		this.#applyDeferred();
		this.#confirm();
		for (const work of shared) work();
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

	#write(nodes: LiveNode[], ids: string[], shownIds: string[]): void {
		const at = new Map(shownIds.map((id, index) => [id, index]));
		this.editor.write(
			nodes,
			ids.map((id) => at.get(id) ?? -1),
		);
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
				const orderAt =
					change.after === null ? 0 : this.#order.indexOf(change.after) + 1;
				this.#order.splice(
					change.after !== null && orderAt === 0 ? this.#order.length : orderAt,
					0,
					id,
				);
				this.#known.set(id, change.block);
				// Another tab brought in a saved line this one also holds, unsent:
				// it is that line, not a second one.
				const held =
					at < 0 && fromSavedFile(id)
						? next.findIndex(
								(node, i) =>
									sameLiveNode(node, change.block!.node) &&
									!submitted.some((block) => block.id === nextIds[i]),
							)
						: -1;
				if (held >= 0) nextIds[held] = id;
				else if (at < 0) {
					// Place it as the room will: a new line of this tab that is on
					// its way there lands before it when both follow the same block.
					const order = this.#submitted().map((block) => block.id);
					let before = order.indexOf(id) - 1;
					while (before >= 0 && !nextIds.includes(order[before]!)) before--;
					const position = before < 0 ? 0 : nextIds.indexOf(order[before]!) + 1;
					next.splice(position, 0, change.block.node);
					nextIds.splice(position, 0, id);
				}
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
		this.#confirm();
		if (moved && !sameList(next, shown)) {
			this.#write(next, nextIds, ids);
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

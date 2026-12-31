import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import type { Node as DocNode } from "@tiptap/pm/model";
import {
	type EditorState,
	type Plugin,
	Selection,
	type Transaction,
} from "@tiptap/pm/state";
import { Step } from "@tiptap/pm/transform";
import {
	added,
	receiveSteps,
	restoreSteps,
	sharedEditing,
	stepKey,
	stepsBetween,
	unsentSteps,
} from "@tedix/document-model/steps";
import {
	LIVE_MAX_STEPS,
	type LivePerson,
	type LiveSavedFile,
	type LiveSteps,
	type LiveView,
} from "../collab/live-document";
import type { LiveTransport } from "./doc-live-transport";

export interface LiveEditor {
	readonly state: EditorState;
	dispatch(tr: Transaction): void;
	addPlugins(plugins: Plugin[]): void;
	/** An input method is composing text: the screen must not change under it. */
	composing(): boolean;
}

interface RoomCopy {
	epoch: string;
	version: number;
	doc: DocNode;
}

/** A copy of the document everyone agreed on, and this tab's edits since. */
export interface LiveStart {
	doc: DocNode;
	/** The room's version `doc` is, when it came from the room. */
	at?: { epoch: string; version: number };
	/** Edits that were on their way to the room. */
	unsent?: LiveSteps["steps"];
	/** The newest saved revision `doc` is known to hold. */
	revision?: number;
	saving?: number;
}

/** How long after a keystroke it is sent. */
const LIVE_FLUSH_MS = 60;
/** How long a refused batch waits when the room has nothing new to say. */
const LIVE_TURN_MS = 80;
/**
 * How long to wait for word of a newer revision or a missing step. Both
 * arrive right away; only a lost notice or a stuck tab takes this long.
 */
const LIVE_NOTICE_MS = 2000;
/** Confirmed steps a tab can name again should the room lose its copy. */
const LIVE_PAST_STEPS = 2000;

/**
 * The document editor's side of live editing (`../collab/doc-steps`).
 *
 * The editor shows the room's copy with this tab's unsent steps on top. One
 * batch of steps is on its way at a time. The room sends every batch it takes
 * to all tabs, this one too, in the same order; that is what confirms a step.
 *
 * `confirmed` is the room's copy alone. Saving this, and not the screen, is
 * what lets a saved revision name the room state it holds.
 */
export class LiveDocSync {
	#room: RoomCopy;
	/** The room's copy the screen is built on. */
	#under: RoomCopy;
	/** Heard, but not on screen yet: an input method holds the screen. */
	#held: { steps: Step[]; keys: string[]; leadsTo: RoomCopy }[] = [];
	/** The newest confirmed steps, and the document they were made from. */
	#past: { doc: DocNode; steps: { step: Step; key: string }[] };
	/** Heard before the steps that lead to them. */
	#rows = new Map<number, LiveSteps>();
	#stamps: { revision: number; savedSeq: number; version: number }[] = [];
	/** Unsent steps were moved behind others since the copies last agreed. */
	#moved = false;
	#sending = false;
	/** Set until the room's copy is in place, after joining or joining again. */
	#joining = true;
	#outside = 0;
	#asked = 0;
	#listening = new Set<() => void>();
	#timer: ReturnType<typeof setTimeout> | undefined;
	#gap: ReturnType<typeof setTimeout> | undefined;
	savedVersion = 0;
	/** The newest saved revision the room's copy is known to include. */
	revision = 0;
	/** The confirmed room version sent for saving, until the reply arrives. */
	saving?: number;
	active = true;
	/** Who this person is to the others. */
	you: LivePerson | undefined;

	/** Puts `from.doc` under what is on screen, which itself stays the same. */
	constructor(
		private readonly editor: LiveEditor,
		private readonly transport: LiveTransport,
		from: LiveStart,
		private readonly hooks: {
			/** The room took this tab's edits. */
			onShared?(): void;
			/** Someone else's edits are on screen. */
			onRemote?(): void;
			/** The room cannot be reached, or lost track of this tab. */
			onFailure?(error: unknown): void;
		} = {},
	) {
		this.#room = { epoch: "", version: 0, ...from.at, doc: from.doc };
		this.saving = from.saving;
		this.#under = this.#room;
		this.#past = { doc: from.doc, steps: [] };
		const { doc: shown, selection } = editor.state;
		const quiet = (tr: Transaction) =>
			editor.dispatch(asReceived(tr.setMeta("addToHistory", false)));
		if (!shown.eq(from.doc)) {
			const { tr } = editor.state;
			for (const step of stepsBetween(shown, from.doc)) tr.step(step);
			quiet(tr);
		}
		editor.addPlugins(sharedEditing());
		if (from.unsent?.length)
			quiet(restoreSteps(editor.state, this.#parse(from.unsent)));
		if (!editor.state.doc.eq(shown)) {
			const { tr } = editor.state;
			for (const step of stepsBetween(tr.doc, shown)) tr.step(step);
			quiet(tr);
		}
		if (!editor.state.selection.eq(selection))
			editor.dispatch(
				editor.state.tr.setSelection(
					Selection.fromJSON(editor.state.doc, selection.toJSON()),
				),
			);
	}

	get confirmed(): RoomCopy {
		return this.#room;
	}

	/** Whether every change on screen has reached the room. */
	get settled(): boolean {
		return (
			!this.#joining &&
			this.#held.length === 0 &&
			unsentSteps(this.editor.state).length === 0
		);
	}

	/** Enough to go on from here later, without adding anything twice. */
	get draft(): LiveStart {
		const { doc, epoch, version } = this.#under;
		return {
			doc,
			at: { epoch, version },
			unsent: this.#named(),
			saving: this.saving,
		};
	}

	#named(): LiveSteps["steps"] {
		return unsentSteps(this.editor.state).map((step) => ({
			k: stepKey(step)!,
			s: step.toJSON() as LiveSteps["steps"][number]["s"],
		}));
	}

	#parse(steps: LiveSteps["steps"]): { step: Step; key: string }[] {
		const { schema } = this.editor.state;
		return steps.map(({ k, s }) => ({
			step: Step.fromJSON(schema, s),
			key: k,
		}));
	}

	/**
	 * Join the room, or join again after the connection came back. `offer` is
	 * the newest saved file this tab knows.
	 *
	 * When the room has another copy than the one this tab was on, `latest`
	 * reads the saved file again. Resolves to where to start over when that copy
	 * is one this tab has been through: its later steps then go to the room
	 * under their own names, so those another tab brought back count once.
	 *
	 * Resolves to false when the other copy is unknown and lacks some of this
	 * tab's text. Nothing is taken over then, or that text would go from the
	 * screen.
	 */
	async join(
		offer: LiveSavedFile,
		latest?: () => Promise<LiveSavedFile>,
	): Promise<boolean | LiveStart> {
		this.#joining = true;
		this.#rows.clear();
		const { epoch, version } = this.#room;
		const at = epoch ? { epoch, version } : undefined;
		let view = await this.transport.join(offer, at);
		if (!this.active) return true;
		if (epoch && view.epoch !== epoch && latest) {
			// The room takes a newer file in before this tab compares.
			view = await this.transport.join(await latest(), at);
			if (!this.active) return true;
		}
		this.you = view.you;
		if (epoch && view.epoch !== epoch && view.nodes) {
			const start = view.since && this.#carried(view.epoch, view.since);
			if (start) return start;
			const other = this.#parseDoc(view.nodes);
			if (added(this.#room.doc, other) === null) {
				if (
					view.otherSave &&
					view.otherSave.seq === this.saving &&
					this.saving <= version
				)
					this.revision = view.otherSave.revision;
				return false;
			}
		}
		this.#adopt(view);
		this.#joining = false;
		this.#drain();
		this.changed();
		return true;
	}

	/**
	 * The furthest point of another copy that reads as this tab's document did
	 * at some step, with every step from there on. Null when there is none.
	 */
	#carried(
		epoch: string,
		since: NonNullable<LiveView["since"]>,
	): LiveStart | null {
		// Steps not on screen yet are not below the unsent ones.
		const held = this.#held.reduce((sum, { steps }) => sum + steps.length, 0);
		const shown = this.#past.steps.length - held;
		if (shown < 0) return null;
		const mine = [
			...this.#past.steps.slice(0, shown),
			...unsentSteps(this.editor.state).map((step) => ({
				step,
				key: stepKey(step)!,
			})),
		];
		const docs = [this.#past.doc];
		for (const { step } of mine) {
			const next = step.apply(docs.at(-1)!).doc;
			if (!next) return null;
			docs.push(next);
		}
		let doc = this.#parseDoc(since.nodes);
		let { version } = since;
		let found: { index: number; doc: DocNode; version: number } | undefined;
		const look = () => {
			const index = docs.findLastIndex((own) => own.eq(doc));
			// Only forward: a later step may bring an earlier text back.
			if (index > (found?.index ?? -1)) found = { index, doc, version };
		};
		look();
		for (const row of since.rows) {
			for (const { step } of this.#parse(row.steps)) {
				const next = step.apply(doc).doc;
				if (!next) return null;
				doc = next;
			}
			version = row.version + row.steps.length;
			look();
		}
		if (!found) return null;
		return {
			doc: found.doc,
			at: { epoch, version: found.version },
			unsent: mine.slice(found.index).map(({ step, key }) => ({
				k: key,
				s: step.toJSON() as LiveSteps["steps"][number]["s"],
			})),
		};
	}

	#parseDoc(nodes: OsRichTextNode[]) {
		const doc = this.editor.state.schema.nodeFromJSON({
			type: "doc",
			content: nodes,
		});
		doc.check();
		return doc;
	}

	#adopt(view: LiveView): void {
		if (view.rows)
			for (const row of view.rows) this.#rows.set(row.version, row);
		else {
			const doc = this.#parseDoc(view.nodes as OsRichTextNode[]);
			const steps = stepsBetween(this.#room.doc, doc);
			if (view.epoch !== this.#room.epoch) {
				// Another copy counts its steps from the start: what was saved of the
				// one before says nothing about it, and would hold every save back.
				this.#stamps = [];
				this.savedVersion = this.revision = 0;
			}
			this.#room = { epoch: view.epoch, version: view.version, doc };
			this.#past = { doc, steps: [] };
			this.#held.push({
				steps,
				keys: steps.map((_, index) => `view:${index}`),
				leadsTo: this.#room,
			});
		}
		this.#stamps.push({ ...view, savedSeq: view.savedVersion });
	}

	stop(): void {
		this.active = false;
		clearTimeout(this.#timer);
		clearTimeout(this.#gap);
		this.#heard();
	}

	/** The person changed the document. */
	changed(ms = LIVE_FLUSH_MS): void {
		if (!this.active) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.flush(), ms);
	}

	/** Send what is on screen and wait for the room to take it, at most `ms`. */
	async share(ms: number): Promise<void> {
		void this.flush();
		await this.#until(() => this.settled, ms);
	}

	/**
	 * Wait until it is known how a newer saved `revision` reaches the room.
	 * Resolves to whether this tab has to report it: not when the revision is a
	 * save of the room's own copy, or when another tab was asked to and did.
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
		return this.active && this.revision < revision;
	}

	/** Have the room take in a saved file; resolves to whether it is here. */
	async takeSaved(saved: LiveSavedFile): Promise<boolean> {
		await this.transport.saved(saved);
		await this.#until(() => this.revision >= saved.revision, LIVE_NOTICE_MS);
		return this.revision >= saved.revision;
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
		for (const check of [...this.#listening]) check();
	}

	/** Send this tab's steps, unless some are on their way or it is behind. */
	async flush(): Promise<void> {
		clearTimeout(this.#timer);
		if (!this.active || this.#sending || this.#joining || this.#held.length)
			return;
		const steps = this.#named().slice(0, LIVE_MAX_STEPS);
		if (steps.length === 0) return;
		const { epoch, version } = this.#room;
		this.#sending = true;
		let failure: unknown;
		let wait = 0;
		try {
			const answer = await this.transport.steps({
				epoch,
				version,
				steps,
			});
			// What the room took, from this tab or another, is on its way here.
			await this.#until(
				() => this.#joining || this.#room.version >= answer.version,
				LIVE_NOTICE_MS,
			);
			if (!this.#joining && this.#room.version < answer.version)
				failure = new Error("The room's answer did not arrive");
			if (!answer.ok && answer.version === version) wait = LIVE_TURN_MS;
		} catch (error) {
			failure = error;
		}
		this.#sending = false;
		if (!this.active) return;
		if (failure) {
			// Joining again brings this up to date.
			if (!this.#joining) this.hooks.onFailure?.(failure);
		} else if (unsentSteps(this.editor.state).length) this.changed(wait);
	}

	/** Steps the room took in, this tab's own too. */
	receive(row: LiveSteps): void {
		this.#rows.set(row.version, row);
		this.#drain();
	}

	/** Someone saved the room's copy, or it took in a saved file. */
	stamped(frame: {
		revision: number;
		savedSeq: number;
		version: number;
	}): void {
		this.#stamps.push(frame);
		this.#drain();
	}

	/** Someone saved the file without the room, such as an agent. */
	outside(frame: { revision: number; yours: boolean }): void {
		this.#outside = Math.max(this.#outside, frame.revision);
		if (frame.yours) this.#asked = Math.max(this.#asked, frame.revision);
		this.#heard();
	}

	/** Composition ended: changes held back while it ran can be shown. */
	resume(): void {
		this.#show();
		this.changed();
	}

	/** Take in everything heard, in the room's order. */
	#drain(): void {
		if (this.#joining || !this.active) return;
		clearTimeout(this.#gap);
		try {
			for (;;) {
				const row = this.#rows.get(this.#room.version);
				if (!row) break;
				const parsed = this.#parse(row.steps);
				let { doc } = this.#room;
				for (const { step } of parsed) {
					const result = step.apply(doc);
					if (!result.doc) throw new Error(result.failed ?? "Invalid step");
					doc = result.doc;
				}
				this.#room = {
					epoch: this.#room.epoch,
					version: row.version + row.steps.length,
					doc,
				};
				this.#remember(parsed);
				this.#held.push({
					steps: parsed.map(({ step }) => step),
					keys: parsed.map(({ key }) => key),
					leadsTo: this.#room,
				});
			}
		} catch (error) {
			// The copies differ: start again from the room's.
			this.#room = { ...this.#room, epoch: "" };
			this.hooks.onFailure?.(error);
			return;
		}
		const { version } = this.#room;
		for (const key of this.#rows.keys())
			if (key < version) this.#rows.delete(key);
		this.#stamps = this.#stamps.filter((stamp) => {
			if (stamp.version > version) return true;
			this.revision = Math.max(this.revision, stamp.revision);
			this.savedVersion = Math.max(this.savedVersion, stamp.savedSeq);
			return false;
		});
		if (this.#rows.size)
			this.#gap = setTimeout(
				() => this.hooks.onFailure?.(new Error("A change did not arrive")),
				LIVE_NOTICE_MS,
			);
		this.#show();
	}

	#remember(steps: { step: Step; key: string }[]): void {
		const past = this.#past;
		past.steps.push(...steps);
		if (past.steps.length <= 2 * LIVE_PAST_STEPS) return;
		for (const { step } of past.steps.splice(0, LIVE_PAST_STEPS))
			past.doc = step.apply(past.doc).doc!;
	}

	/** Put what others did on screen, behind this tab's unsent steps. */
	#show(): void {
		let remote = false;
		let shared = false;
		while (this.#held.length && this.active) {
			const { steps, keys, leadsTo } = this.#held[0]!;
			const unsent = unsentSteps(this.editor.state);
			const own = keys.every(
				(key, index) => unsent[index] && key === stepKey(unsent[index]),
			);
			// Confirming this tab's own steps changes nothing on screen.
			if (!own && this.editor.composing()) break;
			this.#held.shift();
			this.#moved ||= !own && unsent.length > 0;
			this.#under = leadsTo;
			if (steps.length === 0) continue;
			const { tr, putBack } = receiveSteps(this.editor.state, steps, keys);
			this.editor.dispatch(asReceived(tr));
			if (putBack) this.editor.dispatch(putBack(this.editor.state));
			if (own) shared = true;
			else remote = true;
		}
		this.#correct();
		if (shared) this.hooks.onShared?.();
		if (remote) this.hooks.onRemote?.();
		if (this.#held.length === 0 && unsentSteps(this.editor.state).length)
			this.changed(0);
		this.#heard();
	}

	/**
	 * Moving a formatting step first takes it back, and taking back "bold" also
	 * clears it where someone else set it. The room's copy has it right.
	 */
	#correct(): void {
		if (!this.#moved || !this.settled || this.editor.composing()) return;
		this.#moved = false;
		const { tr } = this.editor.state;
		if (tr.doc.eq(this.#room.doc)) return;
		for (const step of stepsBetween(tr.doc, this.#room.doc)) tr.step(step);
		const steps = [...tr.steps];
		this.editor.dispatch(
			asReceived(
				receiveSteps(
					this.editor.state,
					steps,
					steps.map((_, index) => `room:${index}`),
				).tr,
			),
		);
	}
}

/** Nothing else may react to it: every tab would add its own change. */
const asReceived = (tr: Transaction): Transaction =>
	tr
		.setMeta("preventUpdate", true)
		.setMeta("preventAutolink", true)
		.setMeta("skipTrailingNode", true);

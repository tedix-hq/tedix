import type { OsRichTextDocument } from "@tedix/api-contract/schemas/os-output-document";
import {
	mergeOutputContent,
	type OutputMergePreference,
} from "@tedix/api-contract/utils/output-merge";
import {
	createLandedChanges,
	landedDelay,
	savedByAgent,
	watchForInput,
	LANDED_SHOWN_MS,
	LANDED_UNDO_MS,
} from "../lib/landed-changes";
import { createOutputSync } from "../lib/output-sync";
import { lastingSaveFailure } from "../lib/save-failure";
import { sameAppearance } from "./doc-appearance";
import { blockSelectionPlugin } from "./doc-blocks";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import {
	blocksFromRichText,
	createDocEngine,
	landedRanges,
	retryLinkedImages,
	showLanded,
	type Editor,
} from "./doc-engine";
import { LiveDocSync } from "./doc-live";
import type {
	LiveDocumentView,
	LiveNode,
	LiveOp,
	LiveOpResult,
	LiveRecovery,
} from "@tedix/api-contract/utils/live-document";
import { createDocSessionContent, type DocNode } from "./doc-session-content";
import { showEditorSaveStatus } from "./editor-save-status";

type Saved = {
	output: { id: string; title: string; workspaceId: string; kind: string };
	revision: { revision: number; content: DocumentContent; id?: string };
};
type Draft = { revision: number; content: DocumentContent };
type Action = [label: string, run: () => void];

/**
 * A save sends only the changed blocks, so it follows a short pause in typing
 * and never waits long while someone keeps typing. A failed save that may
 * pass is tried again quickly at first, then less and less often, and is
 * mentioned only once it has kept failing for a while.
 */
const SAVE_IDLE_MS = 220,
	SAVE_MAX_MS = 1200,
	SAVE_RETRY_MS = 40,
	SAVE_RETRY_MAX_MS = 10_000,
	SAVE_QUIET_RETRIES = 8;
/**
 * Other people's live changes are saved by the tab they were typed in. If
 * none reports a save in this long, this tab saves them too, so text shown
 * live is never left only in the room.
 */
const LIVE_UNSAVED_MS = 5000;

export function createDocSession({
	bridge,
	slot,
	workspaceId,
	editable,
	page,
	toolbar,
	saveStatus,
	status,
	agentCaret,
	reason,
	controls,
	paint,
	showAppearance,
	scheduleOutline,
	slashSync,
	removeSkeleton,
}: {
	bridge: DocClientBridge;
	slot: string;
	workspaceId: string;
	editable: boolean;
	page: HTMLElement;
	toolbar: HTMLElement;
	saveStatus: HTMLElement;
	status: HTMLElement;
	agentCaret: HTMLElement;
	reason: (error: unknown, fallback: string) => string;
	controls: () => void;
	paint: () => void;
	showAppearance: () => void;
	scheduleOutline: () => void;
	slashSync: () => void;
	removeSkeleton: () => void;
}) {
	// `loaded` is the saved copy the draft started from; `draft` carries the
	// parts of the document the editor does not show, such as an attached file.
	let loaded: Saved | undefined,
		draft: DocumentContent | undefined,
		editor: Editor | undefined,
		waiting: Promise<void> | undefined,
		tail: Promise<unknown> = Promise.resolve();
	let basis = 0,
		dirty = false,
		available = false,
		destroyed = false,
		busy = false,
		tries = 0,
		failedWhy = "",
		since = 0,
		agentPos = -1;
	let saveTimer: ReturnType<typeof setTimeout> | undefined,
		draftTimer: typeof saveTimer,
		statusTimer: typeof saveTimer,
		landedTimer: typeof saveTimer,
		agentTimer: typeof saveTimer;
	// What someone else changed while the document was open here.
	const landed = createLandedChanges<DocumentContent>({
			documentBlocks: blocksFromRichText,
		}),
		input = watchForInput(window);
	let offering = false;
	// Live editing with others through the workspace room, when it is connected.
	let live: LiveDocSync | undefined,
		liveDown = false,
		liveTimer: ReturnType<typeof setTimeout> | undefined;

	/** Show a short status. Plain notes fade; anything with a choice stays. */
	function say(
		text = "",
		error = false,
		actions: Action[] = [],
		brief = false,
	) {
		clearTimeout(statusTimer);
		mark();
		offering = false;
		status.textContent = text;
		status.dataset.error = String(error);
		for (const [label, run] of actions) {
			const node = document.createElement("button");
			node.type = "button";
			node.textContent = label;
			node.onclick = run;
			status.append(node);
		}
		// A pending choice comes back once a passing note has been read.
		if (text && !actions.length)
			statusTimer = setTimeout(
				() => (landed.undoable ? offerUndo() : say()),
				brief ? 1300 : 7000,
			);
	}
	/** The steady save state: there is no Save button, so this always answers "is it saved?". */
	function mark() {
		showEditorSaveStatus(saveStatus, {
			active: !!loaded && editable && available,
			dirty,
			saving: busy,
			error: failedWhy,
		});
	}
	const call = <T>(method: string, input: unknown = {}) =>
		bridge.call<T>("app.call", { method, args: [input] });
	// The host reads the bound Output directly; the app server is the fallback
	// for hosts that cannot (share links, older hosts).
	const read = () =>
		bridge
			.call<Saved>("outputs.readRevision", { slot })
			.catch(() => call<Saved>("readDocument"));
	// Saves send only what changed and catching up fetches only what changed.
	const outputSync = createOutputSync<DocumentContent, Saved>(bridge, slot, {
		documentBlocks: blocksFromRichText,
	});
	const draftArgs = () => ({ slot, outputId: loaded!.output.id });
	const clearDraft = () => {
		clearTimeout(draftTimer);
		if (loaded && editable)
			void bridge.call("app.draft.clear", draftArgs()).catch(() => undefined);
	};
	/** One save or refresh at a time, in the order they were asked for. */
	const queue = <T>(work: () => Promise<T>): Promise<T> => {
		const next = tail.then(work, work);
		tail = next.catch(() => undefined);
		return next;
	};
	function parse(value: Saved): Saved {
		if (
			value?.output?.workspaceId !== workspaceId ||
			value.output.kind !== "document" ||
			!value.output.id ||
			!Number.isInteger(value.revision?.revision) ||
			value.revision.content?.kind !== "document" ||
			!Array.isArray(value.revision.content.blocks) ||
			(loaded && loaded.output.id !== value.output.id)
		)
			throw new Error("The app returned an invalid document");
		return value;
	}

	function moveAgentCaret(pos: number) {
		if (!editor) return;
		agentPos = pos;
		try {
			const box = editor.view.coordsAtPos(pos);
			agentCaret.style.left = `${box.left}px`;
			agentCaret.style.top = `${box.top}px`;
			agentCaret.style.height = `${Math.max(8, box.bottom - box.top)}px`;
			agentCaret.classList.add("on");
			clearTimeout(agentTimer);
			agentTimer = setTimeout(() => agentCaret.classList.remove("on"), 1400);
		} catch {
			agentCaret.classList.remove("on");
		}
	}

	const { snapshot, check, show, normalized } = createDocSessionContent(
		page,
		() => editor,
		() => draft,
		controls,
	);

	function retain() {
		clearTimeout(draftTimer);
		if (!loaded || !editor || !dirty || !editable || destroyed) return;
		// The plain-block copy is rebuilt on save; a kept draft only needs the text.
		void bridge
			.call("app.draft.write", {
				...draftArgs(),
				revision: basis,
				content: {
					...draft!,
					richText: editor.getJSON() as OsRichTextDocument,
				},
			})
			.catch(() => undefined);
	}
	function schedule() {
		clearTimeout(saveTimer);
		if (destroyed) return;
		saveTimer = setTimeout(
			() => void save(false),
			Math.max(0, Math.min(SAVE_IDLE_MS, since + SAVE_MAX_MS - Date.now())),
		);
	}
	function changed() {
		if (!loaded || !available) return;
		live?.changed();
		landed.clear();
		if (offering) say();
		if (!dirty) since = Date.now();
		dirty = true;
		mark();
		schedule();
		clearTimeout(draftTimer);
		draftTimer = setTimeout(retain, 1000);
		scheduleOutline();
	}
	/**
	 * Show what someone else's save changed on screen: each part lights up
	 * where it is, one after another, and the first comes into view when the
	 * person is only watching. An agent's change can be taken back.
	 */
	function land(before: DocNode, after: DocNode, agent: boolean) {
		const ranges = landedRanges(before, after);
		const content = (doc: DocNode): DocumentContent => ({
			...draft!,
			richText: doc.toJSON() as OsRichTextDocument,
		});
		if (!before.eq(after)) landed.add(content(before), content(after), agent);
		if (!ranges.length) return;
		showLanded(editor!, ranges);
		if (agent) moveAgentCaret(ranges[ranges.length - 1]!.to);
		clearTimeout(landedTimer);
		landedTimer = setTimeout(
			() => editor && !destroyed && showLanded(editor, []),
			LANDED_SHOWN_MS + landedDelay(ranges.length - 1, ranges.length),
		);
		if (input.watching && !dirty)
			try {
				const box = editor!.view.coordsAtPos(ranges[0]!.from);
				if (box.top < 56 || box.bottom > innerHeight - 24)
					scrollTo({
						top: scrollY + box.top - innerHeight / 3,
						behavior: matchMedia("(prefers-reduced-motion:reduce)").matches
							? "auto"
							: "smooth",
					});
			} catch {
				// Nothing is laid out yet, so there is nowhere to scroll to.
			}
		if (agent && editable) offerUndo();
	}
	function offerUndo() {
		say("An agent changed this document.", false, [
			["Undo agent change", undoLanded],
		]);
		offering = true;
		statusTimer = setTimeout(() => offering && say(), LANDED_UNDO_MS);
	}
	/**
	 * Take the agent's change set back out as an edit of the person's own: it
	 * saves as a new change and their own undo brings the agent's work back.
	 */
	function undoLanded() {
		if (!editor?.isEditable || !landed.undoable) return say();
		const before = editor.state.doc,
			content = landed.undo(snapshot());
		if (!content) return say();
		const next = check(content);
		show(next, true);
		if (!before.eq(editor.state.doc)) changed();
		showLanded(editor, landedRanges(before, next));
		clearTimeout(landedTimer);
		landedTimer = setTimeout(
			() => editor && !destroyed && showLanded(editor, []),
			LANDED_SHOWN_MS,
		);
		say("Agent change undone.", false, [], true);
	}
	const revisionId = (value: Saved) =>
		typeof value.revision.id === "string" ? value.revision.id : null;
	const liveCall = <T>(action: string, input: Record<string, unknown> = {}) =>
		bridge.call<T>("outputs.live", { slot, action, ...input });
	/** Put other people's blocks on screen, each changed only where it differs. */
	function showBlocks(nodes: LiveNode[]) {
		const next = check({
			...draft!,
			richText: { type: "doc", content: nodes } as OsRichTextDocument,
		});
		const { state, view } = editor!;
		const before = state.doc;
		if (before.childCount !== next.childCount) return show(next);
		let tr = state.tr;
		// From the end, so earlier positions stay valid.
		for (let index = before.childCount - 1; index >= 0; index--) {
			const a = before.child(index);
			const b = next.child(index);
			if (a.eq(b)) continue;
			let pos = 0;
			for (let i = 0; i < index; i++) pos += before.child(i).nodeSize;
			if (a.type !== b.type || !a.sameMarkup(b)) {
				tr = tr.replaceWith(pos, pos + a.nodeSize, b);
				continue;
			}
			const start = a.content.findDiffStart(b.content);
			if (start === null) continue;
			let { a: endA, b: endB } = a.content.findDiffEnd(b.content)!;
			const overlap = start - Math.min(endA, endB);
			if (overlap > 0) {
				endA += overlap;
				endB += overlap;
			}
			tr = tr.replace(pos + 1 + start, pos + 1 + endA, b.slice(start, endB));
		}
		if (!tr.docChanged) return;
		view.dispatch(
			tr.setMeta("addToHistory", false).setMeta("preventUpdate", true),
		);
		draft = { ...draft!, richText: editor!.getJSON() as OsRichTextDocument };
		controls();
		scheduleOutline();
	}
	/**
	 * Join the workspace room for this document. Without a connected room,
	 * or for a document too large to share live, the editor saves as before
	 * and learns of other people's saves from change notices.
	 */
	async function startLive(retained: Draft | null) {
		if (!editable || !loaded || !editor || destroyed) return;
		const opened = loaded;
		const sync = new LiveDocSync(
			{
				read: () =>
					(editor!.getJSON() as OsRichTextDocument).content as LiveNode[],
				write: showBlocks,
				composing: () => !!editor?.view.composing,
			},
			{
				join: (offer) => liveCall<LiveDocumentView>("join", { offer }),
				ops: (ops: LiveOp[]) =>
					liveCall<{ seq: number; results: LiveOpResult[] }>("ops", { ops }),
				stamp: (input) => void liveCall("stamp", input).catch(() => undefined),
			},
			{
				readRevision: async (revision) =>
					(await olderCopy(revision))?.richText?.content as
						| LiveNode[]
						| undefined,
				onRecoveries: offerRecovery,
				onRemote: () => {
					clearTimeout(liveTimer);
					liveTimer = setTimeout(() => {
						if (live && live.savedSeq < live.seq && editable && !dirty) {
							dirty = true;
							since = Date.now();
							schedule();
							mark();
						}
					}, LIVE_UNSAVED_MS);
				},
				onFailure: () => {
					liveDown = true;
				},
			},
		);
		try {
			const draftNodes = retained
				? ((retained.content.richText?.content ?? []) as LiveNode[])
				: undefined;
			const draftBase =
				retained && retained.revision !== opened.revision.revision
					? ((await olderCopy(retained.revision))?.richText?.content as
							| LiveNode[]
							| undefined)
					: opened.revision.content.richText?.content;
			await sync.start(
				{
					revision: opened.revision.revision,
					revisionId: revisionId(opened),
					nodes: (opened.revision.content.richText?.content ??
						[]) as LiveNode[],
				},
				draftNodes
					? {
							base: (draftBase as LiveNode[] | undefined) ?? null,
							nodes: draftNodes,
						}
					: undefined,
			);
			if (destroyed) return sync.stop();
			live = sync;
			liveDown = false;
		} catch {
			// No room: saving and change notices carry on as before.
			sync.stop();
		}
	}
	async function reconnectLive() {
		if (!live || !loaded || destroyed) return;
		try {
			await live.reconnect({
				revision: loaded.revision.revision,
				revisionId: revisionId(loaded),
				nodes: [],
			});
			liveDown = false;
		} catch {
			liveDown = true;
		}
	}
	function offerRecovery(recoveries: LiveRecovery[]) {
		if (!editable || destroyed) return;
		const latest = recoveries.at(-1);
		if (!latest) {
			if (status.dataset.recovery) {
				delete status.dataset.recovery;
				say();
			}
			return;
		}
		say(
			latest.node
				? "Someone changed the same words at the same time. Their version is shown."
				: "A part you edited was deleted by someone else.",
			false,
			[
				[
					latest.node ? "Use the other version" : "Restore it",
					() => void live?.restore(latest.id),
				],
				["Dismiss", () => void live?.dismiss(latest.id)],
			],
		);
		status.dataset.recovery = latest.id;
	}
	/**
	 * Bring a saved revision into a live document: changes made outside the
	 * room merge in and reach everyone through the room; what the room
	 * already shows stays.
	 */
	function absorbLive(latest: Saved, base: DocumentContent | undefined) {
		const saved = latest.revision.content;
		const mine = snapshot();
		const merged = base
			? mergeOutputContent(normalized(base), mine, normalized(saved), {
					prefer: "mine",
					documentBlocks: blocksFromRichText,
				})
			: null;
		const content = merged?.ok ? (merged.content as DocumentContent) : mine;
		const id = revisionId(latest);
		if (id) live!.seedNewIds(id);
		loaded = latest;
		basis = latest.revision.revision;
		draft = content;
		show(check(content));
		showAppearance();
		live!.changed();
		if (id)
			live!.whenSettled(
				() =>
					void liveCall("stamp", {
						revision: latest.revision.revision,
						revisionId: id,
						seq: live?.seq ?? 0,
					}).catch(() => undefined),
			);
		if (dirty) schedule();
		mark();
	}
	/**
	 * Bring a newer saved copy into the editor. Changes to different parts
	 * are both kept, down to different words of one paragraph; a choice is
	 * asked for only where the same words changed.
	 * A draft restored from an older copy is compared with that copy
	 * (`older`); only when it is no longer stored is the draft kept or
	 * replaced as a whole.
	 */
	function absorb(
		latest: Saved,
		prefer?: OutputMergePreference,
		older?: DocumentContent,
	) {
		const saved = latest.revision.content;
		let content = saved;
		if (dirty) {
			const mine = snapshot();
			const base =
				basis === loaded!.revision.revision ? loaded!.revision.content : older;
			const merge = (side: OutputMergePreference | undefined) =>
				mergeOutputContent(normalized(base!), mine, normalized(saved), {
					prefer: side,
					documentBlocks: blocksFromRichText,
				});
			// Where both changed the same words, the person's words stay, without
			// a question; with nothing older to compare against, their whole
			// unsaved version stays.
			const result = !base
				? { ok: true as const, content: prefer === "theirs" ? saved : mine }
				: merge(prefer ?? "mine");
			if (!result.ok) {
				content = mine;
			} else content = result.content as DocumentContent;
		}
		const next = check(content);
		dirty &&= !next.eq(check(saved)) || !sameAppearance(content, saved);
		const before = editor!.state.doc;
		loaded = latest;
		basis = latest.revision.revision;
		draft = content;
		show(next);
		showAppearance();
		scheduleOutline();
		land(before, editor!.state.doc, savedByAgent(latest.revision));
		if (dirty) {
			since = Date.now();
			schedule();
			retain();
		} else {
			clearTimeout(saveTimer);
			clearDraft();
		}
		mark();
	}
	/** Stop showing a document this person may no longer read. */
	function close(error: unknown) {
		available = false;
		page.hidden = true;
		editor?.setEditable(false, false);
		clearTimeout(saveTimer);
		say(reason(error, "Document access is unavailable"), true, [
			["Try again", () => void queue(load)],
		]);
		clearDraft();
		controls();
	}
	/** The saved copy at `revision`, or undefined when it is no longer stored. */
	async function olderCopy(
		revision: number,
	): Promise<DocumentContent | undefined> {
		try {
			const value = await bridge.call<Saved>("outputs.readRevision", {
				slot,
				revision,
			});
			return value?.revision?.revision === revision &&
				value.revision.content?.kind === "document"
				? value.revision.content
				: undefined;
		} catch {
			return undefined;
		}
	}
	/** Fetch the latest saved copy in the background and fold it in. */
	async function refresh(prefer?: OutputMergePreference): Promise<boolean> {
		if (!loaded || !editor || !available || destroyed || !navigator.onLine)
			return false;
		try {
			const latest = parse(await outputSync.latest(read));
			if (destroyed) return false;
			if (live && !liveDown) {
				if (latest.revision.revision <= loaded.revision.revision) return false;
				// A save of what the room already shows: only the copy later saves
				// compare against moves.
				if (latest.revision.revision <= live.revision) {
					loaded = latest;
					basis = latest.revision.revision;
					return true;
				}
				const base =
					live.revision > loaded.revision.revision
						? await olderCopy(live.revision)
						: loaded.revision.content;
				if (destroyed) return false;
				absorbLive(latest, base);
				return true;
			}
			// A draft restored from an older copy still has to be settled.
			if (
				latest.revision.revision <= loaded.revision.revision &&
				(!dirty || basis === loaded.revision.revision)
			)
				return false;
			const older =
				dirty && basis !== loaded.revision.revision
					? await olderCopy(basis)
					: undefined;
			if (destroyed) return false;
			absorb(latest, prefer, older);
		} catch (error) {
			if (dirty) throw error;
			close(error);
		}
		return true;
	}
	const sync = (prefer?: OutputMergePreference) =>
		queue(() => refresh(prefer)).catch((error) =>
			say(
				`${reason(error, "The newer version could not be loaded")}. Your changes are kept here.`,
				true,
			),
		);
	async function load() {
		try {
			// Opening reads the whole document once; after that, changes only.
			outputSync.forget();
			const value = outputSync.remember(parse(await read()));
			if (destroyed) return;
			loaded = value;
			const savedContent = value.revision.content;
			if (savedContent.file && savedContent.blocks.length === 0) {
				// The host renders the attached file outside the editor frame.
				editor?.destroy();
				editor = undefined;
				toolbar.hidden = true;
				page.hidden = true;
				available = false;
				dirty = false;
				say();
				return;
			}
			toolbar.hidden = false;
			const retained = editable
				? await bridge.call<Draft | null>("app.draft.read", draftArgs())
				: null;
			if (destroyed) return;
			if (
				retained &&
				(retained.content.kind !== "document" ||
					!Number.isInteger(retained.revision) ||
					retained.revision < 1)
			)
				throw new Error("The retained draft is invalid");
			if (!editor) {
				editor = createDocEngine({
					element: page,
					editable,
					onUpdate: changed,
					readImage: async (url) =>
						(
							await bridge.call<{ dataUrl: string }>("outputs.image", {
								slot,
								url,
							})
						).dataUrl,
				});
				editor.registerPlugin(blockSelectionPlugin());
				editor.on("transaction", () => {
					controls();
					slashSync();
				});
			}
			const content = structuredClone(
				retained?.content ?? value.revision.content,
			);
			show(check(content));
			basis = retained?.revision ?? value.revision.revision;
			draft = content;
			showAppearance();
			dirty = !!retained;
			failedWhy = "";
			available = true;
			page.hidden = false;
			scheduleOutline();
			say(dirty ? "Restored your unsaved changes" : "", false, [], true);
			if (dirty) {
				since = Date.now();
				schedule();
			}
			if (!live) void startLive(retained);
		} catch (error) {
			close(error);
		} finally {
			removeSkeleton();
			paint();
		}
	}
	async function write(asked: boolean, again = true): Promise<void> {
		clearTimeout(saveTimer);
		if (!loaded || !editor || !dirty || !editable || !available || destroyed)
			return;
		const sent = editor.state.doc,
			sentDraft = draft,
			content = snapshot(),
			liveSeq = live && !liveDown && live.settled ? live.seq : null;
		busy = true;
		mark();
		try {
			const value = parse(await outputSync.save(content, basis, read, asked));
			if (destroyed) return;
			// Typing carried on while this was saving: the screen is not touched,
			// only the copy that later saves and merges compare against.
			const same =
				check(value.revision.content).eq(sent) &&
				sameAppearance(value.revision.content, content);
			const draftChanged = draft !== sentDraft;
			basis = value.revision.revision;
			if (!draftChanged) draft = content;
			loaded = same
				? value
				: { ...value, revision: { revision: basis, content } };
			dirty = editor.state.doc !== sent || draftChanged;
			const savedId = revisionId(value);
			if (live && !liveDown) {
				live.revision = Math.max(live.revision, basis);
				if (same && savedId && liveSeq !== null)
					void liveCall("stamp", {
						revision: basis,
						revisionId: savedId,
						seq: liveSeq,
					}).catch(() => undefined);
			}
			// The saved copy also holds someone else's changes: show them.
			if (!same && live && !liveDown) absorbLive(value, content);
			else if (!same) absorb(value);
			else if (dirty) {
				since = Date.now();
				schedule();
			} else clearDraft();
			// An offer to undo an agent's change stays up through a quiet save.
			if (!offering) say();
			failedWhy = "";
			tries = 0;
			// A link typed just now can only be fetched once it is saved.
			retryLinkedImages();
		} catch (error) {
			if (destroyed) return;
			since = Date.now();
			// A save refused because someone else saved first: bring theirs in.
			if (await refresh().catch(() => false)) {
				if (again && dirty) await write(asked, false);
				return;
			}
			// A refusal that would repeat has no "Try again"; the next change does.
			const lasting = lastingSaveFailure(error);
			// A passing failure is tried again quietly before anyone is told.
			if (!lasting) {
				saveTimer = setTimeout(
					() => void save(false),
					Math.min(SAVE_RETRY_MAX_MS, SAVE_RETRY_MS * 2 ** tries),
				);
				if (tries++ < SAVE_QUIET_RETRIES && !asked) return;
			}
			failedWhy = lasting || reason(error, "Saving failed");
			say(
				lasting ||
					`${reason(error, "Saving failed")}. Your changes are kept here.`,
				true,
				lasting ? [] : [["Try again", () => void save()]],
			);
		} finally {
			busy = false;
			mark();
		}
	}
	/** Save now. Edits made while a save is running are saved right after it. */
	function save(asked = true): Promise<void> {
		return (waiting ??= queue(() => {
			waiting = undefined;
			return write(asked);
		}));
	}

	const beforeUnload = (event: BeforeUnloadEvent) => {
		if (dirty) {
			event.preventDefault();
			event.returnValue = "";
		}
	};

	const flush = (event: Event) => {
		if (
			dirty &&
			(event.type === "pagehide" || document.visibilityState === "hidden")
		) {
			retain();
			void save(false);
		}
	};

	const onLive = (params: Record<string, unknown>) => {
		if (params.t === "live.connection") {
			if (params.connected === true) {
				if (live && liveDown) void queue(reconnectLive);
				else if (!live && loaded && available) void startLive(null);
			} else liveDown = true;
			return;
		}
		if (!live || params.slot !== slot || params.outputId !== loaded?.output.id)
			return;
		if (params.t === "live.changes")
			live.receive(params as Parameters<LiveDocSync["receive"]>[0]);
		else if (params.t === "live.stamp")
			live.stamped(params as Parameters<LiveDocSync["stamped"]>[0]);
		else if (params.t === "live.closed") {
			// Access to follow this file changed: stop sharing; saving decides the rest.
			live.stop();
			live = undefined;
		}
	};
	const onMessage = (event: MessageEvent) => {
		if (
			event.source === window.parent &&
			event.data?.jsonrpc === "2.0" &&
			event.data.method === "tedix/output-live" &&
			event.data.params &&
			typeof event.data.params === "object"
		)
			return onLive(event.data.params);
		if (
			event.source !== window.parent ||
			event.data?.jsonrpc !== "2.0" ||
			event.data.method !== "tedix/outputs-changed" ||
			!Array.isArray(event.data.params?.outputs) ||
			!loaded
		)
			return;
		for (const output of event.data.params.outputs)
			if (
				output.slot === slot &&
				output.outputId === loaded.output.id &&
				Number.isInteger(output.revision) &&
				output.revision > loaded.revision.revision
			)
				return void sync();
	};
	const onOnline = () => {
		mark();
		if (dirty && !busy) void save(false);
	};
	const composed = () => live?.resume();
	page.addEventListener("compositionend", composed);

	return {
		get editor() {
			return editor;
		},
		get draft() {
			return draft;
		},
		get loaded() {
			return loaded;
		},
		get dirty() {
			return dirty;
		},
		get available() {
			return available;
		},
		get destroyed() {
			return destroyed;
		},
		get offering() {
			return offering;
		},
		setDraft(content: DocumentContent) {
			draft = content;
		},
		changed,
		mark,
		say,
		save,
		undoLanded,
		beforeUnload,
		flush,
		onMessage,
		onOnline,
		start: () => queue(load),
		followAgentCaret() {
			if (agentPos >= 0 && agentCaret.classList.contains("on"))
				moveAgentCaret(agentPos);
		},
		stop() {
			destroyed = true;
			if (live) {
				live.stop();
				void liveCall("leave").catch(() => undefined);
			}
			clearTimeout(liveTimer);
			page.removeEventListener("compositionend", composed);
			for (const timer of [
				saveTimer,
				draftTimer,
				statusTimer,
				landedTimer,
				agentTimer,
			])
				clearTimeout(timer);
			input.stop();
		},
	};
}

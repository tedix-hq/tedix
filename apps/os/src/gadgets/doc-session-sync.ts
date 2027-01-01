import { savedByAgent } from "../lib/landed-changes";
import { createOutputSync } from "../lib/output-sync";
import { isAuthorizationError, isNotFoundError } from "../lib/orpc-error";
import { lastingSaveFailure } from "../lib/save-failure";
import { sameDocumentSettings } from "./doc-appearance";
import { blockSelectionPlugin } from "./doc-blocks";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import { retryLinkedImages } from "@tedix/document-model/images";
import { onlyTheirs } from "@tedix/document-model/suggestions";
import { blocksFromRichText, createDocEngine } from "./doc-engine";
import type { createDocSessionCommands } from "./doc-session-commands";
import { savedText } from "@tedix/document-model/saved";
import type { createDocSessionContent, DocNode } from "./doc-session-content";
import {
	revisionId,
	type createDocSessionPresence,
} from "./doc-session-presence";
import {
	hasNewerDocRevision,
	parseSavedDocument,
	reconcileDocContent,
} from "./doc-session-reconcile";
import type { DocSessionState, Draft, Saved } from "./doc-session";
import { showEditorSaveStatus } from "./editor-save-status";
import { draftPace } from "./draft-pace";
import { unsavedWords } from "./unsaved-words";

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

/** How long a save someone asked for waits until the room has the last words typed. */
const LIVE_WAIT_MS = 1000;
/** While text is unsaved, the copy kept in this browser is at most this old. */
const DRAFT_MS = 500;
/** How long the room may be gone before the text on screen is saved without it. */
const LIVE_GONE_MS = 10_000;

/** Tells one text from another without keeping a second copy of it. */
function fingerprint(doc: DocNode): string {
	let hash = 5381;
	const text = JSON.stringify(doc.toJSON());
	for (let index = 0; index < text.length; index++)
		hash = Math.imul(hash, 33) ^ text.charCodeAt(index);
	return `${text.length}:${hash}`;
}

export function createDocSessionSync({
	session,
	content: { snapshot, withText, nodesOf, check, show },
	commands,
	presence,
	bridge,
	slot,
	workspaceId,
	editable,
	suggestOnly,
	page,
	toolbar,
	saveStatus,
	reason,
	controls,
	paint,
	showAppearance,
	scheduleOutline,
	slashSync,
	removeSkeleton,
}: {
	session: DocSessionState;
	content: ReturnType<typeof createDocSessionContent>;
	commands: ReturnType<typeof createDocSessionCommands>;
	presence: ReturnType<typeof createDocSessionPresence>;
	bridge: DocClientBridge;
	slot: string;
	workspaceId: string;
	editable: boolean;
	/** They cannot edit, but may be allowed to suggest changes. */
	suggestOnly: boolean;
	page: HTMLElement;
	toolbar: HTMLElement;
	saveStatus: HTMLElement;
	reason: (error: unknown, fallback: string) => string;
	controls: () => void;
	paint: () => void;
	showAppearance: () => void;
	scheduleOutline: () => void;
	slashSync: () => void;
	removeSkeleton: () => void;
}) {
	const { say, changed, land, settled } = commands;
	const writes = editable || suggestOnly;
	const suggesting = () => session.editor?.storage.suggesting;
	const pace = draftPace(DRAFT_MS);
	let waiting: Promise<void> | undefined,
		tail: Promise<unknown> = Promise.resolve();
	/** What was sent without a room, until an answer comes. */
	let sentAlone: Draft["sent"];
	let basis = 0,
		busy = false,
		tries = 0,
		failedWhy = "",
		since = 0,
		// The page is being hidden or closed: there may be no later save.
		leaving = false;
	let saveTimer: ReturnType<typeof setTimeout> | undefined,
		draftTimer: typeof saveTimer,
		syncTimer: typeof saveTimer;
	let syncTries = 0;

	/** The steady save state: there is no Save button, so this always answers "is it saved?". */
	function mark() {
		showEditorSaveStatus(saveStatus, {
			active:
				!!session.loaded &&
				session.available &&
				(editable || session.dirty || !!suggesting()?.on),
			dirty: session.dirty || presence.ahead,
			saving: busy,
			error: failedWhy,
			unsaved: session.dirty || busy,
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
	const draftArgs = () => ({ slot, outputId: session.loaded!.output.id });
	const clearDraft = (lost = false) => {
		clearTimeout(draftTimer);
		draftTimer = undefined;
		if (session.loaded && writes)
			void bridge
				.call("app.draft.clear", { ...draftArgs(), lost })
				.catch(() => undefined);
	};
	/** The last save announced before the document was first read. */
	let early: unknown;
	/** One save or refresh at a time, in the order they were asked for. */
	const queue = <T>(work: () => Promise<T>): Promise<T> => {
		const next = tail.then(work, work);
		tail = next.catch(() => undefined);
		return next;
	};
	function retain() {
		clearTimeout(draftTimer);
		draftTimer = undefined;
		if (
			!session.loaded ||
			!session.editor ||
			!session.dirty ||
			!writes ||
			session.destroyed
		)
			return;
		// The plain-block copy is rebuilt on save; a kept draft only needs the text.
		const { loaded } = session;
		const text = savedText(session.editor.state.doc, session.draft!);
		void pace
			.time(() =>
				bridge.call("app.draft.write", {
					...draftArgs(),
					revision: basis,
					content: { ...session.draft!, ...text },
					unsent: presence.unsent,
					sent: sentAlone,
					suggesting: suggestOnly ? suggesting()?.me : undefined,
					words: unsavedWords(loaded.revision.content.richText, text.richText),
				}),
			)
			.catch(() => undefined);
	}
	function schedule() {
		clearTimeout(saveTimer);
		if (session.destroyed) return;
		saveTimer = setTimeout(
			() => void save(false),
			Math.max(0, Math.min(SAVE_IDLE_MS, since + SAVE_MAX_MS - Date.now())),
		);
	}

	function noteEdit() {
		if (!session.dirty) since = Date.now();
		session.dirty = true;
		mark();
		schedule();
		draftTimer ??= setTimeout(retain, pace.wait);
	}

	function saveRemoteChanges() {
		session.dirty = true;
		since = Date.now();
		schedule();
		mark();
	}

	/**
	 * Take note of a saved copy the room holds. Its text is on screen or was
	 * changed since; only the parts the room does not carry, such as the
	 * typeface, can be news.
	 */
	function followRoom(latest: Saved) {
		const { richText, blocks, suggested } = session.draft!;
		const beside = (content: DocumentContent) => ({
			...content,
			richText,
			blocks,
			suggested,
		});
		session.draft = reconcileDocContent(
			beside(session.loaded!.revision.content),
			session.draft!,
			beside(latest.revision.content),
			check,
		);
		session.loaded = latest;
		basis = latest.revision.revision;
		showAppearance();
		if (session.dirty) schedule();
	}
	async function catchUp(): Promise<DocumentContent> {
		const latest = parseSavedDocument(
			await outputSync.latest(read),
			workspaceId,
			session.loaded,
		);
		if (latest.revision.revision > session.loaded!.revision.revision)
			followRoom(latest);
		return session.loaded!.revision.content;
	}
	/**
	 * Bring a newer saved copy into the editor while there is no room. What
	 * both wrote stays, also at the same place, as in live editing.
	 * Edits are compared with the copy both people started from, or with
	 * `sent` when the server has already merged the last save.
	 */
	function absorb(
		latest: Saved,
		commonBase?: DocumentContent,
		sent?: DocumentContent,
	) {
		const saved = latest.revision.content;
		let content = saved;
		if (session.dirty) {
			const mine = snapshot();
			content = reconcileDocContent(sent ?? commonBase, mine, saved, check);
		}
		let next = check(content);
		const me = suggesting()?.me;
		if (suggestOnly && session.dirty && me) {
			next = onlyTheirs(next, check(saved), {
				...me,
				at: new Date().toISOString(),
			});
			content = asSuggested(saved, next);
		}
		session.dirty &&=
			!next.eq(check(saved)) || !sameDocumentSettings(content, saved);
		const before = session.editor!.state.doc;
		session.loaded = latest;
		basis = latest.revision.revision;
		sentAlone = undefined;
		session.draft = content;
		show(next, false, commonBase && check(commonBase));
		showAppearance();
		scheduleOutline();
		land(before, session.editor!.state.doc, savedByAgent(latest.revision));
		if (session.dirty) {
			since = Date.now();
			schedule();
			retain();
		} else {
			clearTimeout(saveTimer);
			clearDraft();
		}
		mark();
	}
	/** The saved copy exactly as it is, with the suggestions of `doc`. */
	const asSuggested = (saved: DocumentContent, doc: DocNode) => ({
		...saved,
		suggested: savedText(doc, saved).suggested,
	});
	/** Stop showing a document this person may no longer read. */
	function close(error: unknown) {
		session.available = false;
		page.hidden = true;
		presence.leave();
		session.editor?.setEditable(false, false);
		clearTimeout(saveTimer);
		say(reason(error, "Document access is unavailable"), true, [
			["Try again", () => void queue(load)],
		]);
		clearDraft(true);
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
	/**
	 * What the text on screen was made from, as far as `latest` holds it: this
	 * tab's own save may have arrived although its answer did not.
	 */
	async function madeFrom(latest: Saved): Promise<DocumentContent | undefined> {
		const { revision, content } = latest.revision;
		if (presence.reached(check(content))) return content;
		if (sentAlone && sentAlone.basis === basis && revision > basis) {
			const next =
				revision === basis + 1 ? content : await olderCopy(basis + 1);
			if (next && sentAlone.texts.includes(fingerprint(check(next))))
				return next;
		}
		return basis === session.loaded!.revision.revision
			? session.loaded!.revision.content
			: olderCopy(basis);
	}
	/** Fetch the latest saved copy in the background and fold it in. */
	async function refresh(): Promise<boolean> {
		if (
			!session.loaded ||
			!session.editor ||
			!session.available ||
			session.destroyed ||
			!navigator.onLine
		)
			return false;
		try {
			await presence.joined();
			const latest = parseSavedDocument(
				await outputSync.latest(read),
				workspaceId,
				session.loaded,
			);
			if (session.destroyed) return false;
			const { live } = presence;
			if (live) {
				const { revision } = latest.revision;
				if (revision <= session.loaded.revision.revision || !presence.connected)
					return false;
				// Text saved without the room comes on screen through it.
				if (
					(await live.bringsIn(revision)) &&
					!(await live.takeSaved({
						revision,
						revisionId: revisionId(latest),
						nodes: nodesOf(check(latest.revision.content)),
						suggestions: true,
					}))
				)
					return false;
				if (session.destroyed || presence.live !== live) return false;
				followRoom(latest);
				return true;
			}
			// A draft restored from an older copy still has to be settled.
			if (
				latest.revision.revision <= session.loaded.revision.revision &&
				(!session.dirty || basis === session.loaded.revision.revision)
			)
				return false;
			// The room may have some of these edits already.
			if ((presence.waitingFor ?? LIVE_GONE_MS) < LIVE_GONE_MS) return false;
			const from = session.dirty ? await madeFrom(latest) : undefined;
			if (session.destroyed) return false;
			absorb(latest, from);
		} catch (error) {
			// Only a refusal means this person may no longer read the file; a
			// server or connection that fails for a moment does not.
			if (
				session.dirty ||
				!(isAuthorizationError(error) || isNotFoundError(error))
			)
				throw error;
			close(error);
		}
		return true;
	}
	/** Fold in the newest saved copy, and try again while it cannot be read. */
	const sync = (): Promise<void> => {
		clearTimeout(syncTimer);
		return queue(refresh).then(
			() => {
				if (syncTries) settled();
				syncTries = 0;
			},
			(error) => {
				say(
					`${reason(error, "The newer version could not be loaded")}. ${
						session.dirty
							? "Your changes are kept here."
							: "You see the last saved copy; trying again."
					}`,
					true,
				);
				if (!session.destroyed)
					syncTimer = setTimeout(
						() => void sync(),
						Math.min(SAVE_RETRY_MAX_MS, 500 * 2 ** syncTries++),
					);
			},
		);
	};
	async function load() {
		try {
			// Opening reads the whole document once; after that, changes only.
			outputSync.forget();
			const value = outputSync.remember(
				parseSavedDocument(await read(), workspaceId, session.loaded),
			);
			if (session.destroyed) return;
			session.loaded = value;
			// A save announced while this read was on its way; reading it waits
			// for the opening to end.
			if (hasNewerDocRevision(early, slot, value)) void sync();
			early = undefined;
			const savedContent = value.revision.content;
			if (savedContent.file && savedContent.blocks.length === 0) {
				// The host renders the attached file outside the editor frame.
				session.editor?.destroy();
				session.editor = undefined;
				toolbar.hidden = true;
				page.hidden = true;
				session.available = false;
				session.dirty = false;
				say();
				return;
			}
			toolbar.hidden = false;
			let retained = editable
				? await bridge.call<Draft | null>("app.draft.read", draftArgs())
				: suggestOnly
					? // A page that shows the file to visitors keeps no drafts.
						await bridge
							.call<Draft | null>("app.draft.read", draftArgs())
							.catch(() => null)
					: null;
			if (suggestOnly && retained && !retained.suggesting) {
				// Edits from when they could still edit; they can no longer be saved.
				clearDraft(true);
				retained = null;
			}
			if (session.destroyed) return;
			if (
				retained &&
				(retained.content.kind !== "document" ||
					!Number.isInteger(retained.revision) ||
					retained.revision < 1)
			)
				throw new Error("The retained draft is invalid");
			if (!session.editor) {
				session.editor = createDocEngine({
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
				session.editor.registerPlugin(blockSelectionPlugin());
				session.editor.on("transaction", () => {
					controls();
					slashSync();
				});
			}
			if (suggestOnly && retained)
				Object.assign(suggesting()!, { me: retained.suggesting, on: true });
			const content = structuredClone(
				retained?.content ?? value.revision.content,
			);
			show(check(content));
			basis = retained?.revision ?? value.revision.revision;
			sentAlone = retained?.sent;
			session.draft = content;
			showAppearance();
			session.dirty = !!retained;
			failedWhy = "";
			session.available = true;
			page.hidden = false;
			scheduleOutline();
			say(
				session.dirty ? "Restored your unsaved changes" : "",
				false,
				[],
				true,
			);
			if (session.dirty) {
				since = Date.now();
				schedule();
			}
			if (!presence.live) void presence.start(retained);
		} catch (error) {
			close(error);
		} finally {
			removeSkeleton();
			paint();
		}
	}
	async function write(asked: boolean, again = true): Promise<void> {
		clearTimeout(saveTimer);
		const last = leaving;
		leaving = false;
		const nothingToSave = () =>
			!session.loaded ||
			!session.editor ||
			!session.dirty ||
			!writes ||
			!session.available ||
			session.destroyed;
		if (nothingToSave()) return;
		// Joining brings unsaved text into the room; saving it on its own
		// meanwhile would bring it in a second time.
		await presence.joined();
		const { live } = presence;
		if (presence.connected && asked) await live!.share(LIVE_WAIT_MS);
		if (nothingToSave()) return;
		const room = live?.confirmed;
		// The room's copy is what is saved: that names what the file holds. The
		// last words typed follow with the next save. They go out as they are
		// when there may be none, or when the room stays away.
		const alone = last || presence.downFor > LIVE_GONE_MS;
		if (
			live &&
			room &&
			!last &&
			// The room has only just gone, or has not said yet what it saved.
			((!presence.connected && !alone) || room.version < live.savedVersion)
		) {
			saveTimer = setTimeout(() => void save(false), LIVE_WAIT_MS);
			return;
		}
		if (
			!live &&
			!last &&
			(presence.waitingFor ?? LIVE_GONE_MS) < LIVE_GONE_MS
		) {
			// The room may have some of these edits already; joining it tells.
			saveTimer = setTimeout(() => void save(false), LIVE_WAIT_MS);
			return;
		}
		// Without the room this is a save beside it, which it takes in later. To
		// call it the room's own copy would hide the last words from the others.
		const beside = !live || (!presence.connected && alone);
		const { revision: loadedRevision, content: loadedContent } =
			session.loaded!.revision;
		if (live) basis = loadedRevision;
		const commonBase = basis === loadedRevision ? loadedContent : undefined;
		const sentDraft = session.draft;
		const sent = room && !alone ? room.doc : session.editor!.state.doc;
		if (suggestOnly && basis !== session.loaded!.revision.revision) {
			// Suggestions are made on the newest text: bring that in first.
			await refresh().catch(() => false);
			if (session.dirty && basis !== session.loaded!.revision.revision)
				saveTimer = setTimeout(() => void save(false), LIVE_WAIT_MS);
			return;
		}
		const content = suggestOnly
			? asSuggested(session.loaded!.revision.content, sent)
			: withText(sent);
		busy = true;
		mark();
		if (live && room && !beside && !alone) {
			live.saving = room.version;
			retain();
		} else if (!live) {
			const before = sentAlone?.basis === basis ? sentAlone.texts : [];
			sentAlone = { basis, texts: [...before.slice(-50), fingerprint(sent)] };
			retain();
		}
		try {
			const value = parseSavedDocument(
				await outputSync.save(
					content,
					basis,
					read,
					asked,
					beside ? undefined : room?.version,
					suggestOnly,
				),
				workspaceId,
				session.loaded,
			);
			if (session.destroyed) return;
			// Typing carried on while this was saving: the screen is not touched,
			// only the copy that later saves and merges compare against.
			const same =
				check(value.revision.content).eq(sent) &&
				sameDocumentSettings(value.revision.content, content);
			const draftChanged = session.draft !== sentDraft;
			basis = value.revision.revision;
			if (live) live.saving = undefined;
			sentAlone = undefined;
			if (!draftChanged) session.draft = content;
			session.loaded = same
				? value
				: { ...value, revision: { revision: basis, content } };
			session.dirty = !session.editor!.state.doc.eq(sent) || draftChanged;
			const savedId = revisionId(value);
			if (live && beside) presence.savedAlone();
			else if (live && room) {
				live.stamped({
					revision: basis,
					savedSeq: room.version,
					version: room.version,
				});
				// The server tells the room as well; this covers a lost notice.
				if (savedId)
					presence.stamp({
						revision: basis,
						revisionId: savedId,
						seq: room.version,
					});
			}
			// The saved copy also holds someone else's changes: show them. In a
			// room the server refuses such a save, and they come through it.
			if (!same && beside) absorb(value, commonBase, content);
			else if (session.dirty) {
				since = Date.now();
				schedule();
			}
			// Words the room has not taken yet stay kept in this browser.
			else if (beside || live!.settled) clearDraft();
			commands.settled();
			failedWhy = "";
			tries = 0;
			// A link typed just now can only be fetched once it is saved.
			retryLinkedImages();
		} catch (error) {
			if (session.destroyed) return;
			since = Date.now();
			// A save refused because someone else saved first: bring theirs in.
			if (await refresh().catch(() => false)) {
				if (again && session.dirty) await write(asked, false);
				else if (session.dirty) schedule();
				return;
			}
			// A refusal that would repeat has no "Try again"; the next change does.
			const lasting =
				suggestOnly && (error as { code?: unknown })?.code === "not_permitted"
					? "Your suggestions could not be saved. You may no longer comment on this file."
					: lastingSaveFailure(error);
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
					(navigator.onLine
						? `${reason(error, "Saving failed")}. Your changes are kept here.`
						: "You are offline. Your changes are kept in this browser and save when you are back online."),
				true,
				lasting && suggestOnly
					? [["Discard them", discard]]
					: lasting || !navigator.onLine
						? []
						: [["Try again", () => void save()]],
			);
		} finally {
			busy = false;
			mark();
		}
	}
	/** Go back to the saved copy, without suggestions that cannot be saved. */
	function discard() {
		clearTimeout(saveTimer);
		session.dirty = false;
		failedWhy = "";
		clearDraft();
		void queue(load);
	}
	/** Save now. Edits made while a save is running are saved right after it. */
	function save(asked = true): Promise<void> {
		return (waiting ??= queue(() => {
			waiting = undefined;
			return write(asked);
		}));
	}

	const beforeUnload = (event: BeforeUnloadEvent) => {
		if (session.dirty) {
			event.preventDefault();
			event.returnValue = "";
		}
	};

	const flush = (event: Event) => {
		if (
			session.dirty &&
			(event.type === "pagehide" || document.visibilityState === "hidden")
		) {
			retain();
			leaving = true;
			void presence.live?.flush();
			void save(false);
		}
	};

	const onSavedMessage = (event: MessageEvent) => {
		if (
			event.source !== window.parent ||
			!hasNewerDocRevision(event.data, slot, session.loaded)
		)
			return;
		if (session.loaded) void sync();
		else early = event.data;
	};
	const onOnline = () => {
		mark();
		if (session.dirty && !busy) void save(false);
		// Notices of saves may have been missed while offline.
		if (session.loaded) void sync();
	};

	return {
		mark,
		noteEdit,
		retain,
		saveRemoteChanges,
		olderCopy,
		catchUp,
		queue,
		save,
		beforeUnload,
		flush,
		onSavedMessage,
		onOnline,
		start: () => queue(load),
		stop() {
			clearTimeout(syncTimer);
			clearTimeout(saveTimer);
			clearTimeout(draftTimer);
		},
	};
}

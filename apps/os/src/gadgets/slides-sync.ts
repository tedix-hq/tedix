import { errorMessage } from "@/lib/orpc-error";
import { lastingSaveFailure } from "../lib/save-failure";
import { parseOutputPassage } from "../lib/output-passage";
import { savedByAgent } from "../lib/landed-changes";
import type { PresentationContent } from "@tedix/api-contract/schemas/os-output-content";
import { projectDeck } from "@tedix/api-contract/utils/os-output-content";
import { showEditorSaveStatus } from "./editor-save-status";
import { errorMessage as thrownMessage } from "@tedix/worker-kit/error-message";
import type { SlidesContext } from "./slides-context";
import { isSlidesAccessDenied } from "./slides-errors";
import {
	EXPORTS,
	exportSlides,
	shownSheetValues,
	type SlidesExportFormat,
} from "./slides-export";
import { createSlidesSyncChanges } from "./slides-sync-changes";
import { createSlidesRecoveryDraft } from "./slides-sync-draft";
import {
	createSlidesRevisionSync,
	deckOf,
	mergeSlidesContent,
	type SavedPresentation,
} from "./slides-sync-patch";
import {
	createSlideTexts,
	type OpenSlideText,
	slideTextKey,
} from "./slides-text-merge";

/**
 * A save sends only what changed, so it follows a short pause in editing and
 * never waits long while someone keeps editing. A failed save that may pass
 * is tried again quickly at first, then less and less often.
 */
const SAVE_IDLE_MS = 220,
	SAVE_MAX_WAIT_MS = 1200,
	SAVE_RETRY_MS = 40,
	SAVE_RETRY_MAX_MS = 10_000;
/** Text written this short a time ago can cross with someone's delete. */
const WROTE_MS = 3_000,
	KEPT_MS = 12_000;

export function createSlidesSync(ctx: SlidesContext) {
	const {
		state,
		active,
		root,
		bridge,
		slot,
		main,
		presenter,
		presentStage,
		notes,
		status,
		saveStatus,
		editable,
		linked,
		find,
		button,
		canWrite,
		selectOnly,
		keepSelection,
		commitText,
		commitNotes,
		controls,
		render,
		setMode,
		resetInspector,
		resetRail,
	} = ctx;
	const canSave = () => !!editable && state.available && !state.loading;
	let loaded: SavedPresentation | undefined;
	let basis = 0;
	let dirty = false,
		pendingRevision = 0,
		// Unsaved edits restored from an earlier visit that predate the saved
		// presentation; there is no shared starting point to merge from.
		stale = false;
	// Counts edits, so a finishing save knows whether newer ones are waiting.
	// `stuck` is the edit count of a save refused for good; -1 when none is.
	let stuck = -1;
	let edits = 0,
		saving: Promise<boolean> | undefined,
		saveTimer: ReturnType<typeof setTimeout> | undefined,
		unsavedSince = 0,
		failures = 0,
		retryAt = 0,
		saveError = "",
		reading = false;
	let statusTimer: ReturnType<typeof setTimeout> | undefined;
	let showingAccessStatus = false;
	/** The slide written on last, and until when its rescue is told. */
	let wroteOn: string | undefined,
		wroteAt = 0,
		keptUntil = 0;
	const texts = createSlideTexts();
	const sync = createSlidesRevisionSync(ctx);
	const draft = createSlidesRecoveryDraft(ctx, {
		target: () => ({ slot, outputId: loaded!.output.id }),
		snapshot: () =>
			dirty && state.deck && loaded && editable && !state.destroyed
				? {
						deck: state.deck,
						revision: basis,
						saved: loaded.revision.content,
					}
				: undefined,
		onWriteFailure: () => {
			if (!state.destroyed && !saveError)
				message(
					"Your latest changes could not be kept on this device. Keep this tab open until they are saved.",
					true,
				);
		},
	});
	const changes = createSlidesSyncChanges(ctx);
	/** Show a status line; a flash clears itself, anything else stays. */
	function message(text: string, error = false, flash = 0) {
		clearTimeout(statusTimer);
		showingAccessStatus = false;
		status.textContent = text;
		status.dataset.error = String(error);
		if (flash) statusTimer = setTimeout(quiet, flash);
	}
	/** Nothing to report: empty unless a save is failing or editing is off. */
	function quiet() {
		// What someone else did to this slide stays readable through saves.
		if (Date.now() < keptUntil && !saveError) return markSave();
		message(saveError, !!saveError);
		showingAccessStatus = state.available && !editable && !saveError;
		refreshAccessStatus();
		markSave();
	}
	function refreshAccessStatus() {
		if (showingAccessStatus)
			status.textContent = ctx.canComment() ? "Can comment" : "View only";
	}
	function markSave() {
		showEditorSaveStatus(saveStatus, {
			active: canWrite() || (canSave() && (dirty || !!saving || !!saveError)),
			dirty,
			saving: !!saving,
			error: saveError,
		});
	}

	// ---- Autosave ----

	function scheduleSave() {
		clearTimeout(saveTimer);
		saveTimer = undefined;
		if (
			!dirty ||
			!canSave() ||
			state.destroyed ||
			state.exporting ||
			reading ||
			stale ||
			// A drag or resize is one change: its save waits for it to end.
			state.pointer ||
			stuck === edits
		)
			return;
		const now = Date.now();
		unsavedSince ||= now;
		// After a failed save only the retry delay counts: the pause in editing
		// it waited for has already passed.
		const wait = Math.max(
			0,
			retryAt > now
				? retryAt - now
				: Math.min(SAVE_IDLE_MS, unsavedSince + SAVE_MAX_WAIT_MS - now),
		);
		saveTimer = setTimeout(() => void save(), wait);
	}
	function changed(typing = false) {
		if (typing) {
			wroteOn = active()?.id;
			wroteAt = Date.now();
		}
		// The person's own edit is now the newest change.
		changes.clearLanded();
		dirty = true;
		edits++;
		// What was written stays apart from what others write at the same place.
		if (loaded && basis === loaded.revision.revision && !stale)
			texts.note(loaded.revision.content.deck, state.deck!, typing);
		// Text that grows with its content records its new height once drawn.
		state.measureAuto = true;
		markSave();
		draft.changed(typing);
		scheduleSave();
	}
	/**
	 * Save the presentation. Only one save runs at a time; edits made while it
	 * runs are picked up by the save that follows it.
	 */
	function save(asked = false): Promise<boolean> {
		if (saving) return saving.then(() => (dirty || asked ? save(asked) : true));
		clearTimeout(saveTimer);
		saveTimer = undefined;
		if (!dirty) return Promise.resolve(true);
		if (asked) stuck = -1;
		// A save never races a read that is about to change what it builds on,
		// and a refused save is not sent again unchanged.
		if (
			!canSave() ||
			!state.deck ||
			reading ||
			stale ||
			(state.pointer && !asked) ||
			stuck === edits
		)
			return Promise.resolve(false);
		const run = send(asked).finally(() => {
			saving = undefined;
			if (state.destroyed) return;
			controls();
			scheduleSave();
			refreshExternal();
		});
		saving = run;
		markSave();
		return run;
	}
	async function send(asked: boolean) {
		const sent = edits;
		const content = projectDeck(state.deck!);
		const stored = texts.sending();
		try {
			const result = await sync.save(content, basis, asked);
			if (state.destroyed) return false;
			stored();
			loaded = result;
			basis = result.revision.revision;
			main.dataset.revision = String(basis);
			failures = 0;
			retryAt = 0;
			saveError = "";
			stuck = -1;
			// A link typed since the last save can be read now.
			linked.retry();
			if (edits === sent) {
				dirty = false;
				unsavedSince = 0;
				await draft.clear(() => !dirty);
			} else {
				// Newer edits are waiting: keep them recoverable against this save.
				unsavedSince = Date.now();
				void draft.write();
			}
			// The stored copy also holds what others changed elsewhere meanwhile.
			const { deck } = result.revision.content;
			if (JSON.stringify(deck) !== JSON.stringify(content.deck)) {
				const before = state.deck!;
				take(content, result);
				changes.light(before, dirty);
				render();
			}
			quiet();
			return true;
		} catch (error) {
			if (state.destroyed) return false;
			failures++;
			retryAt =
				Date.now() +
				Math.min(SAVE_RETRY_MAX_MS, SAVE_RETRY_MS * 2 ** (failures - 1));
			await draft.write();
			const lasting = isSlidesAccessDenied(error)
				? "You can no longer edit this presentation. Your latest changes are kept on this device."
				: lastingSaveFailure(error);
			if (lasting) {
				// The same presentation would be refused again: say why and wait
				// for the next change instead of trying again.
				saveError = lasting;
				stuck = sent;
				retryAt = 0;
			} else if (
				(error as { code?: unknown } | null)?.code === "revision_conflict" ||
				/conflict/i.test(thrownMessage(error))
			) {
				// Someone else saved first: bring their version in, then save again.
				pendingRevision = Math.max(pendingRevision, basis + 1);
			} else
				saveError =
					"Your latest changes are not saved yet. They are kept on this device and saving will try again.";
			quiet();
			return false;
		}
	}
	/** The text field being written in, which a merge must not disturb. */
	function openText():
		| (OpenSlideText & { input: HTMLTextAreaElement })
		| undefined {
		const slide = active();
		const input =
			state.editing ?? (document.activeElement === notes ? notes : undefined);
		if (!slide || !input) return undefined;
		return {
			input,
			key: state.editing
				? slideTextKey(slide.id, state.editingId!, state.editingField)
				: slideTextKey(slide.id, "", "notes"),
			start: input.selectionStart,
			end: input.selectionEnd,
		};
	}
	/**
	 * Bring `latest` into the canvas, which was edited from `base`. Both sides'
	 * changes stay: text people wrote in one place stands one after the other,
	 * and of one position or color the later change counts.
	 */
	function take(base: PresentationContent, latest: SavedPresentation) {
		const open = openText();
		const writing = open && active()?.id;
		const mine = projectDeck(state.deck!);
		texts.note(base.deck, state.deck!);
		const { content } = latest.revision;
		const merged = texts.merge(
			base.deck,
			content.deck,
			mergeSlidesContent(base, mine, content),
			open,
		);
		state.deck = merged.deck;
		keepWritten(base, mine, latest, writing);
		if (!open || !merged.open) return;
		const slide = active();
		const element = slide?.elements.find(({ id }) => id === state.editingId);
		const value = !state.editing
			? slide?.notes
			: state.editingField === "text"
				? element?.text
				: element?.props?.[state.editingField];
		if (value === undefined || value === open.input.value) return;
		open.input.value = value;
		open.input.setSelectionRange(merged.open.start, merged.open.end);
		open.input.dispatchEvent(new Event("slides-merged"));
	}
	/**
	 * Someone else deleted a slide this person is writing on, or wrote on a
	 * moment ago: it stays, or their words would go without a trace.
	 */
	function keepWritten(
		base: PresentationContent,
		mine: PresentationContent,
		latest: SavedPresentation,
		writing: string | undefined,
	) {
		const inDeck = (content: PresentationContent, id: string) =>
			content.deck.slides.find((slide) => slide.id === id);
		const recent = Date.now() - wroteAt < WROTE_MS ? wroteOn : undefined;
		mine.deck.slides.forEach((slide, index) => {
			const before = inDeck(base, slide.id);
			if (
				!before ||
				inDeck(latest.revision.content, slide.id) ||
				(slide.id !== writing &&
					slide.id !== recent &&
					JSON.stringify(before) === JSON.stringify(slide))
			)
				return;
			if (!state.deck!.slides.some(({ id }) => id === slide.id))
				state.deck!.slides.splice(index, 0, slide);
			dirty = true;
			edits++;
			keptUntil = Date.now() + KEPT_MS;
			message(
				`Someone else deleted slide ${index + 1} while you were writing on it. It is kept; delete it if you agree.`,
				false,
				KEPT_MS + 100,
			);
		});
	}
	/** Save now rather than after the usual pause. */
	function flush(asked = false) {
		commitText();
		commitNotes();
		draft.flush();
		if (asked) retryAt = 0;
		return save(asked);
	}

	// ---- Loading and other people's saves ----

	/** The presentation can no longer be read: show nothing rather than stale slides. */
	async function unavailable(error: unknown) {
		state.available = false;
		clearTimeout(saveTimer);
		if (loaded && editable && isSlidesAccessDenied(error)) {
			dirty = false;
			await draft.clear(() => true, true).catch(() => undefined);
		}
		state.deck = undefined;
		selectOnly();
		resetRail();
		resetInspector();
		notes.value = "";
		if (!presenter.hidden) button("exit").click();
		presentStage.replaceChildren();
		render();
		message(errorMessage(error, "Could not open this presentation."), true);
	}
	async function load() {
		state.loading = true;
		controls();
		try {
			const value = await sync.load();
			if (state.destroyed) return;
			loaded = value;
			const retained = editable ? await draft.read() : null;
			state.deck = deckOf(retained?.content ?? value.revision.content);
			// Where someone stopped editing is no place for the next person to start.
			state.viewedId = state.deck.slides[0]?.id;
			basis = retained?.revision ?? value.revision.revision;
			dirty = !!retained;
			texts.clear();
			// Start writing on the first revision, or resume a retained draft.
			if (editable && (dirty || value.revision.revision === 1))
				setMode(true, false);
			// Edits kept from an older revision are merged into the newer saved
			// copy like any other catch-up, part by part.
			if (basis < value.revision.revision)
				pendingRevision = Math.max(pendingRevision, value.revision.revision);
			state.available = true;
			find("h1").textContent = value.output.title;
			main.dataset.revision = String(value.revision.revision);
			state.loading = false;
			quiet();
			render();
		} catch (error) {
			await unavailable(error);
		} finally {
			state.loading = false;
			main.removeAttribute("data-loading");
			controls();
			scheduleSave();
			refreshExternal();
		}
	}
	function refreshExternal() {
		if (!loaded || state.loading || state.destroyed || !state.available) return;
		if (stale)
			return changes.showChoice(
				"stale",
				"Your unsaved edits on this device started from a version that is no longer stored, so they cannot be combined with the newer saved version. Choose which whole version to keep.",
				[
					["Keep my edits", () => resolveStale(true)],
					["Use the saved version", () => resolveStale(false)],
				],
			);
		if (!changes.canUndoLanded()) changes.clearNotice();
		if (pendingRevision <= basis) {
			pendingRevision = 0;
			return;
		}
		// Nothing changes under an active drag or save; each of them comes back
		// here when it ends.
		if (reading || saving || state.pointer) return;
		void catchUp();
	}
	function resolveStale(keepMine: boolean) {
		stale = false;
		if (keepMine) {
			basis = loaded!.revision.revision;
			void draft.write();
			refreshExternal();
			void save();
			return;
		}
		dirty = false;
		texts.clear();
		state.deck = deckOf(loaded!.revision.content);
		basis = loaded!.revision.revision;
		state.history = [];
		state.future = [];
		selectOnly();
		void draft.clear(() => true).catch(() => undefined);
		render();
		refreshExternal();
	}
	/**
	 * A read is over: the save it was `asked` for, and any up to the `revision`
	 * it returned, need no other. A newer save announced while it was on its
	 * way stays pending, or nobody would fetch it until the next change.
	 */
	function noticesRead(asked: number, revision = 0) {
		if (pendingRevision <= Math.max(asked, revision)) pendingRevision = 0;
	}
	/** Bring someone else's newer save into the canvas, with any unsaved edits on top. */
	async function catchUp() {
		if (!loaded || !state.deck) return;
		reading = true;
		const asked = pendingRevision;
		let done = false;
		try {
			const latest = await sync.latest();
			if (state.destroyed) return;
			if (latest.revision.revision <= basis) {
				noticesRead(asked, latest.revision.revision);
				return;
			}
			const base = await sync.baseContent(loaded, basis);
			// A gesture began while reading, or an input method is composing: it
			// comes back here when that ends.
			if (state.destroyed || state.pointer || composing) return;
			// Never retry in a loop: the next change notice or save tries again.
			noticesRead(asked, latest.revision.revision);
			if (!base) {
				// The revision these edits started from is gone: only a choice
				// between the two whole versions is left.
				stale = true;
				return;
			}
			const before = state.deck;
			take(base, latest);
			loaded = latest;
			basis = latest.revision.revision;
			changes.land(before, savedByAgent(latest.revision), dirty, stale);
			find("h1").textContent = latest.output.title;
			main.dataset.revision = String(basis);
			keepSelection();
			done = dirty;
			if (dirty) edits++;
			render();
			// The element being written in may be gone.
			if (state.editing && !state.editing.isConnected) commitText();
			if (dirty) void draft.write();
		} catch (error) {
			noticesRead(asked);
			if (!dirty || isSlidesAccessDenied(error)) await unavailable(error);
			else
				message(
					errorMessage(
						error,
						"Could not bring in the latest saved changes. Your edits are kept on this device.",
					),
					true,
				);
		} finally {
			reading = false;
			controls();
			if (!state.destroyed) {
				if (done) void save();
				else {
					scheduleSave();
					if (pendingRevision > basis && !composing) refreshExternal();
				}
			}
		}
	}
	const onMessage = (event: MessageEvent) => {
		if (
			event.source !== window.parent ||
			event.data?.jsonrpc !== "2.0" ||
			event.data.method !== "tedix/outputs-changed" ||
			!Array.isArray(event.data.params?.outputs)
		)
			return;
		for (const row of event.data.params.outputs)
			if (
				row.slot === slot &&
				// Still opening: the read on its way may predate this save.
				(!loaded || row.outputId === loaded.output.id) &&
				Number.isInteger(row.revision)
			)
				pendingRevision = Math.max(pendingRevision, row.revision);
		refreshExternal();
	};
	window.addEventListener("message", onMessage);
	let composing = false;
	const onCompose = (event: Event) => {
		composing = event.type === "compositionstart";
		if (!composing) refreshExternal();
	};
	main.addEventListener("compositionstart", onCompose);
	main.addEventListener("compositionend", onCompose);
	const onHide = () => {
		if (document.visibilityState === "hidden") void flush();
	};
	const onLeave = () => void flush();
	const onOnline = () => {
		markSave();
		retryAt = 0;
		scheduleSave();
	};
	document.addEventListener("visibilitychange", onHide);
	window.addEventListener("pagehide", onLeave);
	window.addEventListener("online", onOnline);
	window.addEventListener("offline", markSave);
	async function exportAs(format: SlidesExportFormat) {
		if (state.exporting || !state.available) return;
		const name = EXPORTS.find(([id]) => id === format)![1];
		state.exporting = true;
		controls();
		message(`Preparing ${name}…`);
		try {
			// The download holds what is saved, so wait for the save in progress.
			await flush();
			if (dirty)
				throw new Error("Your latest changes are not saved yet. Try again.");
			const linkedSheetView =
				!editable && loaded && state.deck
					? shownSheetValues(loaded.revision.content.deck, state.deck)
					: undefined;
			await exportSlides(
				bridge,
				slot,
				format,
				basis,
				linkedSheetView,
				find("h1").textContent ?? "",
			);
			message(`${name} is ready`, false, 2400);
		} catch (error) {
			message(
				errorMessage(error, "Could not export this presentation."),
				true,
				8000,
			);
		} finally {
			state.exporting = false;
			controls();
			scheduleSave();
			refreshExternal();
		}
	}
	for (const item of root.querySelectorAll<HTMLButtonElement>("[data-export]"))
		item.onclick = () =>
			void exportAs(item.dataset.export as SlidesExportFormat);

	return {
		message,
		refreshAccessStatus,
		openSearchPassage(anchor: string) {
			const passage = parseOutputPassage(anchor);
			if (state.destroyed || !loaded || passage?.outputId !== loaded.output.id)
				return;
			const saved =
				passage.revision === loaded.revision.revision
					? loaded.revision.content.deck.slides[passage.index]
					: undefined;
			const index = saved
				? (state.deck?.slides.findIndex((slide) => slide.id === saved.id) ?? -1)
				: -1;
			if (index >= 0) ctx.selectSlide(index, true);
			else
				message(
					"Search again to find this slide in the current saved version.",
				);
		},
		markSave,
		changed,
		flush,
		load,
		scheduleSave,
		refreshExternal,
		undoLanded: changes.undoLanded,
		canUndoLanded: changes.canUndoLanded,
		disconnectSync() {
			for (const timer of [saveTimer, statusTimer]) clearTimeout(timer);
			draft.disconnect();
			changes.disconnect();
			window.removeEventListener("message", onMessage);
			window.removeEventListener("pagehide", onLeave);
			window.removeEventListener("online", onOnline);
			window.removeEventListener("offline", markSave);
			document.removeEventListener("visibilitychange", onHide);
		},
	};
}

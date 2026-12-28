import { errorMessage } from "@/lib/orpc-error";
import { lastingSaveFailure } from "../lib/save-failure";
import { savedByAgent } from "../lib/landed-changes";
import type { PresentationContent } from "@tedix/api-contract/schemas/os-output-content";
import { showEditorSaveStatus } from "./editor-save-status";
import type { OutputMergePreference } from "@tedix/api-contract/utils/output-merge";
import { errorMessage as thrownMessage } from "@tedix/worker-kit/error-message";
import type { SlidesContext } from "./slides-context";
import { isSlidesAccessDenied } from "./slides-errors";
import {
	EXPORTS,
	exportSlides,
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

/**
 * A save sends only what changed, so it follows a short pause in editing and
 * never waits long while someone keeps editing. A failed save that may pass
 * is tried again quickly at first, then less and less often.
 */
const SAVE_IDLE_MS = 220,
	SAVE_MAX_WAIT_MS = 1200,
	SAVE_RETRY_MS = 40,
	SAVE_RETRY_MAX_MS = 10_000;

export function createSlidesSync(ctx: SlidesContext) {
	const {
		state,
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
	let loaded: SavedPresentation | undefined;
	let basis = 0;
	let dirty = false,
		pendingRevision = 0,
		// A newer saved revision that overlaps the unsaved edits, waiting for a choice.
		choice = 0,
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
	const sync = createSlidesRevisionSync(ctx);
	const draft = createSlidesRecoveryDraft(ctx, {
		target: () => ({ slot, outputId: loaded!.output.id }),
		snapshot: () =>
			dirty && state.deck && loaded && editable && !state.destroyed
				? { deck: state.deck, revision: basis }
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
		status.textContent = text;
		status.dataset.error = String(error);
		if (flash) statusTimer = setTimeout(quiet, flash);
	}
	/** Nothing to report: empty unless a save is failing or editing is off. */
	function quiet() {
		message(saveError || (editable ? "" : "View only"), !!saveError);
		markSave();
	}
	function markSave() {
		showEditorSaveStatus(saveStatus, {
			active: canWrite(),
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
			!canWrite() ||
			state.destroyed ||
			state.exporting ||
			reading ||
			choice ||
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
		// The person's own edit is now the newest change.
		changes.clearLanded();
		dirty = true;
		edits++;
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
			!canWrite() ||
			!state.deck ||
			reading ||
			choice ||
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
		try {
			const result = await sync.save(state.deck!, basis, asked);
			if (state.destroyed) return false;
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
				// Show exactly what was stored, unless someone is mid-gesture.
				if (!dirty && !state.pointer && !state.editing && state.deck) {
					const stored = deckOf(result.revision.content);
					if (JSON.stringify(stored) !== JSON.stringify(state.deck)) {
						const before = state.deck;
						state.deck = stored;
						changes.light(before, dirty);
						render();
					}
				}
			} else {
				// Newer edits are waiting: keep them recoverable against this save.
				unsavedSince = Date.now();
				void draft.write();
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
			await draft.clear(() => true).catch(() => undefined);
		}
		state.deck = undefined;
		selectOnly();
		resetRail();
		resetInspector();
		notes.value = "";
		if (!presenter.hidden) bridge.present?.(false);
		presenter.hidden = true;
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
			basis = retained?.revision ?? value.revision.revision;
			dirty = !!retained;
			// Unsaved edits from an earlier visit open where they were made.
			if (dirty && editable) setMode(true, false);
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
		if (dirty && choice > basis)
			return changes.showChoice(
				`choice:${choice}`,
				"Someone else changed some of the same parts you are editing. Choose which version to keep there; all other changes from both of you are kept.",
				[
					["Keep mine", () => void mergeLatest("mine")],
					["Use theirs", () => void mergeLatest("theirs")],
				],
			);
		if (!changes.canUndoLanded()) changes.clearNotice();
		if (pendingRevision <= basis) {
			pendingRevision = 0;
			return;
		}
		// Nothing changes under an active drag, text edit or save; each of them
		// comes back here when it ends.
		if (reading || saving || state.pointer || state.editing) return;
		if (dirty) void mergeLatest();
		else void pull();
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
		state.deck = deckOf(loaded!.revision.content);
		basis = loaded!.revision.revision;
		state.history = [];
		state.future = [];
		selectOnly();
		void draft.clear(() => true).catch(() => undefined);
		render();
		refreshExternal();
	}
	/** Show someone else's save. Nothing here is unsaved, so it simply replaces the canvas. */
	async function pull() {
		reading = true;
		try {
			const latest = await sync.latest();
			if (state.destroyed) return;
			if (latest.revision.revision <= basis) {
				pendingRevision = 0;
				return;
			}
			// An edit or gesture began while reading: the merge takes over later.
			if (dirty || state.pointer || state.editing) return;
			pendingRevision = 0;
			const before = state.deck;
			loaded = latest;
			basis = latest.revision.revision;
			state.deck = deckOf(latest.revision.content);
			changes.land(
				before,
				savedByAgent(latest.revision),
				dirty,
				!!choice || stale,
			);
			find("h1").textContent = latest.output.title;
			main.dataset.revision = String(basis);
			keepSelection();
			render();
		} catch (error) {
			pendingRevision = 0;
			await unavailable(error);
		} finally {
			reading = false;
			controls();
			scheduleSave();
			if (!state.destroyed && (dirty || pendingRevision > basis))
				refreshExternal();
		}
	}
	/**
	 * Bring someone else's newer save into the unsaved canvas. Both sides'
	 * changes are kept; where they touch the same part, the person chooses.
	 */
	async function mergeLatest(prefer?: OutputMergePreference) {
		if (
			!loaded ||
			!state.deck ||
			!dirty ||
			reading ||
			saving ||
			state.destroyed ||
			state.pointer ||
			state.editing ||
			stale
		)
			return;
		reading = true;
		let done = false;
		try {
			const latest = await sync.latest();
			if (state.destroyed) return;
			if (latest.revision.revision <= basis) {
				pendingRevision = 0;
				return;
			}
			// A gesture began while reading; it comes back here when it ends.
			if (state.pointer || state.editing) return;
			// Never retry in a loop: the next change notice or save tries again.
			pendingRevision = 0;
			const base = await sync.baseContent(loaded, basis);
			if (state.destroyed) return;
			if (!base) {
				// The revision these edits started from is gone: only a choice
				// between the two whole versions is left.
				stale = true;
				return;
			}
			const result = mergeSlidesContent(
				base,
				state.deck,
				latest.revision.content,
				prefer,
			);
			if (!result.ok) {
				choice = latest.revision.revision;
				clearTimeout(saveTimer);
				return;
			}
			choice = 0;
			const before = state.deck;
			loaded = latest;
			basis = latest.revision.revision;
			state.deck = deckOf(result.content as PresentationContent);
			changes.land(
				before,
				savedByAgent(latest.revision),
				dirty,
				!!choice || stale,
			);
			main.dataset.revision = String(basis);
			keepSelection();
			done = true;
			edits++;
			render();
			void draft.write();
		} catch (error) {
			pendingRevision = 0;
			if (isSlidesAccessDenied(error)) await unavailable(error);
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
				refreshExternal();
				if (done) void save();
				else scheduleSave();
			}
		}
	}
	const onMessage = (event: MessageEvent) => {
		// The page ended the show: system Back or leaving full screen.
		if (
			event.source === window.parent &&
			event.data?.jsonrpc === "2.0" &&
			event.data.method === "tedix/present" &&
			event.data.params?.active === false
		) {
			if (!presenter.hidden) button("exit").click();
			return;
		}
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
				row.outputId === loaded?.output.id &&
				Number.isInteger(row.revision)
			)
				pendingRevision = Math.max(pendingRevision, row.revision);
		refreshExternal();
	};
	window.addEventListener("message", onMessage);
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
			await exportSlides(bridge, slot, format, basis);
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

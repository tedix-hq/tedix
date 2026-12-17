import type { OsPresentationDeck } from "@tedix/api-contract/schemas/os-output-presentation";
import { errorMessage } from "@/lib/orpc-error";
import { lastingSaveFailure } from "../lib/save-failure";
import { createOutputSync } from "../lib/output-sync";
import {
	createLandedChanges,
	savedByAgent,
	LANDED_SHOWN_MS,
	LANDED_UNDO_MS,
} from "../lib/landed-changes";
import {
	projectDeck,
	type PresentationContent,
} from "@tedix/api-contract/utils/os-output-content";
import { showEditorSaveStatus } from "./editor-save-status";
import {
	mergeOutputContent,
	type OutputMergePreference,
} from "@tedix/api-contract/utils/output-merge";
import { NO_TEXT, type SlidesContext } from "./slides-context";

type Saved = {
	output: { id: string; title: string; workspaceId: string };
	revision: { revision: number; content: PresentationContent };
};
type RetainedDraft = { revision: number; content: PresentationContent };
/** How long after choosing a slide the editor leaves the person there. */
const FOLLOW_AFTER_NAV_MS = 2_500;
/**
 * A save sends only what changed, so it follows a short pause in editing and
 * never waits long while someone keeps editing. A failed save that may pass
 * is tried again quickly at first, then less and less often.
 */
const SAVE_IDLE_MS = 220,
	SAVE_MAX_WAIT_MS = 1200,
	SAVE_RETRY_MS = 40,
	SAVE_RETRY_MAX_MS = 10_000,
	/** While typing, the recovery draft is written at most this often. */
	DRAFT_TYPING_MS = 500;
export const EXPORTS = [
	["pptx", "PowerPoint"],
	["pdf", "PDF"],
	["html", "HTML"],
	["outline", "Outline"],
] as const;
const DENIED = /denied|forbidden|not_permitted/i;
export const reason = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

export function createSlidesSync(ctx: SlidesContext) {
	const {
		state,
		root,
		bridge,
		context,
		slot,
		main,
		inspector,
		presenter,
		presentStage,
		notes,
		status,
		saveStatus,
		updates,
		editable,
		linked,
		find,
		button,
		canWrite,
		active,
		selectOnly,
		keepSelection,
		commitText,
		commitNotes,
		controls,
		render,
		remember,
		setMode,
		resetInspector,
		resetRail,
	} = ctx;
	let loaded: Saved | undefined;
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
	let draftWrites: Promise<void> = Promise.resolve(),
		draftTimer: ReturnType<typeof setTimeout> | undefined,
		draftAt = 0;
	let statusTimer: ReturnType<typeof setTimeout> | undefined;
	// What someone else changed while the presentation was open here: the
	// elements to light up, by slide, and whether undoing it is on offer.
	let litTimer: typeof statusTimer,
		offerTimer: typeof statusTimer,
		offering = false;
	const call = <T>(method: string, input: unknown = {}) =>
		bridge.call<T>("app.call", { method, args: [input] });
	// The host reads the bound Output directly; the app server is the fallback
	// for hosts that cannot (share links, older hosts).
	const read = () =>
		bridge
			.call<Saved>("outputs.readRevision", { slot })
			.catch(() => call<Saved>("readPresentation"));
	// Saves send only what changed and catching up fetches only what changed.
	const sync = createOutputSync<PresentationContent, Saved>(bridge, slot, {
		presentationSlides: (merged) => projectDeck(merged).slides,
	});
	const landed = createLandedChanges<PresentationContent>({
		presentationSlides: (merged) => projectDeck(merged).slides,
	});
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
	const draftArgs = () => ({ slot, outputId: loaded!.output.id });
	function parse(value: Saved) {
		if (
			value?.output?.workspaceId !== context.workspaceId ||
			value.revision?.content?.kind !== "presentation" ||
			!Number.isInteger(value.revision.revision) ||
			value.revision.revision < 1
		)
			throw new Error("Presentation response does not match this workspace");
		return value;
	}
	const deckOf = (content: PresentationContent) =>
		structuredClone(content.deck);

	// ---- Recovery draft and autosave ----

	function retainDraft() {
		clearTimeout(draftTimer);
		draftTimer = undefined;
		if (!dirty || !state.deck || !loaded || !editable || state.destroyed)
			return Promise.resolve();
		draftAt = Date.now();
		// Post right away: an iframe can disappear before a timer or cleanup runs.
		const write = bridge
			.call("app.draft.write", {
				...draftArgs(),
				revision: basis,
				content: projectDeck(state.deck),
			})
			.then(
				() => undefined,
				() => {
					if (!state.destroyed && !saveError)
						message(
							"Your latest changes could not be kept on this device. Keep this tab open until they are saved.",
							true,
						);
				},
			);
		// The host applies messages in order; clearing waits for every receipt.
		draftWrites = Promise.all([draftWrites, write]).then(() => undefined);
		return write;
	}
	async function clearDraft(discard = false) {
		await draftWrites;
		// An edit made while waiting has already posted a newer draft; keep it.
		if (dirty && !discard) return;
		await bridge.call("app.draft.clear", draftArgs());
	}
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
		landed.clear();
		if (offering) {
			offering = false;
			delete updates.dataset.key;
			updates.replaceChildren();
		}
		dirty = true;
		edits++;
		// Text that grows with its content records its new height once drawn.
		state.measureAuto = true;
		markSave();
		if (!typing || Date.now() - draftAt >= DRAFT_TYPING_MS) void retainDraft();
		else
			draftTimer ??= setTimeout(
				() => void retainDraft(),
				DRAFT_TYPING_MS - (Date.now() - draftAt),
			);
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
			const result = parse(
				await sync.save(projectDeck(state.deck!), basis, read, asked),
			);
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
				await clearDraft();
				// Show exactly what was stored, unless someone is mid-gesture.
				if (!dirty && !state.pointer && !state.editing && state.deck) {
					const stored = deckOf(result.revision.content);
					if (JSON.stringify(stored) !== JSON.stringify(state.deck)) {
						const before = state.deck;
						state.deck = stored;
						light(before);
						render();
					}
				}
			} else {
				// Newer edits are waiting: keep them recoverable against this save.
				unsavedSince = Date.now();
				void retainDraft();
			}
			quiet();
			return true;
		} catch (error) {
			if (state.destroyed) return false;
			failures++;
			retryAt =
				Date.now() +
				Math.min(SAVE_RETRY_MAX_MS, SAVE_RETRY_MS * 2 ** (failures - 1));
			await retainDraft();
			const lasting = DENIED.test(reason(error))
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
				/conflict/i.test(reason(error))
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
		if (draftTimer) void retainDraft();
		if (asked) retryAt = 0;
		return save(asked);
	}

	// ---- Loading and other people's saves ----

	function showChoice(
		key: string,
		text: string,
		options: [string, () => void][],
	) {
		if (updates.dataset.key === key) return;
		updates.dataset.key = key;
		const prompt = document.createElement("span");
		prompt.textContent = text;
		updates.replaceChildren(
			prompt,
			...options.map(([label, choose]) => {
				const option = document.createElement("button");
				option.type = "button";
				option.textContent = label;
				option.onclick = choose;
				return option;
			}),
		);
	}
	/** The presentation can no longer be read: show nothing rather than stale slides. */
	async function unavailable(error: unknown) {
		state.available = false;
		clearTimeout(saveTimer);
		if (loaded && editable && DENIED.test(reason(error))) {
			dirty = false;
			await clearDraft(true).catch(() => undefined);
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
			const value = sync.remember(parse(await read()));
			if (state.destroyed) return;
			loaded = value;
			let retained: RetainedDraft | null = null;
			if (editable)
				retained = await bridge.call<RetainedDraft | null>(
					"app.draft.read",
					draftArgs(),
				);
			if (
				retained &&
				(retained.content?.kind !== "presentation" ||
					!Number.isInteger(retained.revision) ||
					retained.revision < 1)
			)
				throw new Error("The unsaved changes kept on this device are damaged");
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
	/**
	 * Light up what differs from `before` on screen: each changed element on
	 * its slide, and the slide in the list. The person stays on the slide they
	 * were on; only someone editing who is not busy is taken to the first
	 * changed slide (see `canFollow`).
	 */
	function light(before: OsPresentationDeck | undefined) {
		if (!state.deck || !before) return;
		keepView(before);
		const old = new Map(before.slides.map((slide) => [slide.id, slide]));
		const found = new Map<string, Set<string>>();
		for (const slide of state.deck.slides) {
			const was = old.get(slide.id);
			if (was && JSON.stringify(was) === JSON.stringify(slide)) continue;
			const known = new Map(
				(was?.elements ?? []).map((element) => [
					element.id,
					JSON.stringify(element),
				]),
			);
			found.set(
				slide.id,
				new Set(
					slide.elements
						.filter(
							(element) => known.get(element.id) !== JSON.stringify(element),
						)
						.map((element) => element.id),
				),
			);
		}
		if (!found.size) return;
		state.lit = found;
		// Text changed on the slide in view lights up word by word.
		const here = active();
		const was = here && old.get(here.id);
		state.words = new Map(
			(here?.elements ?? []).flatMap((element) => {
				const previous = was?.elements.find((row) => row.id === element.id);
				return previous &&
					!NO_TEXT.includes(element.type) &&
					found.get(here!.id)?.has(element.id)
					? [[element.id, previous] as const]
					: [];
			}),
		);
		if (canFollow() && !found.has(active()?.id ?? ""))
			state.viewedId = found.keys().next().value;
		clearTimeout(litTimer);
		litTimer = setTimeout(() => {
			state.lit = new Map();
			render();
		}, LANDED_SHOWN_MS + 1_600);
	}
	/**
	 * Hold the slide that was on screen before someone else's save, by id,
	 * so a new current slide in the deck or a reorder does not move the
	 * person. When their slide was deleted, take the one now at its place.
	 */
	function keepView(before: OsPresentationDeck) {
		if (!state.deck) return;
		const shown =
			before.slides.find((slide) => slide.id === state.viewedId) ??
			before.slides.find((slide) => slide.id === before.activeSlideId) ??
			before.slides[0];
		if (!shown) return;
		if (state.deck.slides.some((slide) => slide.id === shown.id)) {
			state.viewedId = shown.id;
			return;
		}
		const at = before.slides.indexOf(shown);
		state.viewedId =
			state.deck.slides[Math.min(at, state.deck.slides.length - 1)]?.id;
		selectOnly();
	}
	/**
	 * Follow someone else's edit to its slide only while editing and not busy:
	 * nothing selected, no menu open, not typing or dragging, and not within
	 * 2.5 seconds of choosing a slide. Readers and presenters stay put.
	 */
	function canFollow() {
		const focused = document.activeElement;
		return (
			canWrite() &&
			presenter.hidden &&
			!state.selection.size &&
			!dirty &&
			!state.pointer &&
			!state.editing &&
			Date.now() - state.lastNav > FOLLOW_AFTER_NAV_MS &&
			!root.querySelector(".slides-menu:not([hidden])") &&
			!(
				focused instanceof HTMLElement &&
				inspector.contains(focused) &&
				focused.matches("input,textarea,select,[contenteditable=true]")
			)
		);
	}
	/** Someone else's save replaced `before` on screen: show it, and offer undo for an agent's. */
	function land(before: OsPresentationDeck | undefined, agent: boolean) {
		if (
			!state.deck ||
			!before ||
			JSON.stringify(before) === JSON.stringify(state.deck)
		)
			return;
		landed.add(projectDeck(before), projectDeck(state.deck), agent);
		light(before);
		offering = agent && canWrite();
		clearTimeout(offerTimer);
		if (offering && !choice && !stale)
			showChoice("undo", "An agent changed this presentation.", [
				["Undo agent change", undoLanded],
			]);
		if (offering)
			offerTimer = setTimeout(() => {
				offering = false;
				refreshExternal();
			}, LANDED_UNDO_MS);
	}
	/**
	 * Take the agent's change set back out as an edit of the person's own: it
	 * saves as a new change and their own undo brings the agent's work back.
	 */
	function undoLanded() {
		if (!state.deck || !canWrite() || state.editing) return;
		const content = landed.undo(projectDeck(state.deck));
		if (!content) return;
		const before = state.deck;
		remember();
		state.group = "";
		state.deck = deckOf(content);
		keepSelection();
		changed();
		light(before);
		render();
		message("Agent change undone.", false, 1600);
	}
	function refreshExternal() {
		if (!loaded || state.loading || state.destroyed || !state.available) return;
		if (stale)
			return showChoice(
				"stale",
				"Your unsaved edits on this device started from a version that is no longer stored, so they cannot be combined with the newer saved version. Choose which whole version to keep.",
				[
					["Keep my edits", () => resolveStale(true)],
					["Use the saved version", () => resolveStale(false)],
				],
			);
		if (dirty && choice > basis)
			return showChoice(
				`choice:${choice}`,
				"Someone else changed some of the same parts you are editing. Choose which version to keep there; all other changes from both of you are kept.",
				[
					["Keep mine", () => void mergeLatest("mine")],
					["Use theirs", () => void mergeLatest("theirs")],
				],
			);
		if (offering && landed.undoable) {
			// Already on show.
		} else {
			offering = false;
			delete updates.dataset.key;
			updates.replaceChildren();
		}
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
			void retainDraft();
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
		void clearDraft(true).catch(() => undefined);
		render();
		refreshExternal();
	}
	/** Show someone else's save. Nothing here is unsaved, so it simply replaces the canvas. */
	async function pull() {
		reading = true;
		try {
			const latest = parse(await sync.latest(read));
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
			land(before, savedByAgent(latest.revision));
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
	 * The saved copy the unsaved canvas was edited from: the loaded one, or
	 * the older revision that edits kept on this device started from.
	 * Undefined when that revision is no longer stored.
	 */
	async function baseContent(): Promise<PresentationContent | undefined> {
		if (basis === loaded!.revision.revision) return loaded!.revision.content;
		try {
			const older = await bridge.call<Saved>("outputs.readRevision", {
				slot,
				revision: basis,
			});
			return older?.revision?.revision === basis &&
				older.revision.content?.kind === "presentation"
				? older.revision.content
				: undefined;
		} catch (error) {
			if (DENIED.test(reason(error))) throw error;
			return undefined;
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
			const latest = parse(await sync.latest(read));
			if (state.destroyed) return;
			if (latest.revision.revision <= basis) {
				pendingRevision = 0;
				return;
			}
			// A gesture began while reading; it comes back here when it ends.
			if (state.pointer || state.editing) return;
			// Never retry in a loop: the next change notice or save tries again.
			pendingRevision = 0;
			const base = await baseContent();
			if (state.destroyed) return;
			if (!base) {
				// The revision these edits started from is gone: only a choice
				// between the two whole versions is left.
				stale = true;
				return;
			}
			const result = mergeOutputContent(
				base,
				projectDeck(state.deck),
				latest.revision.content,
				{ prefer, presentationSlides: (merged) => projectDeck(merged).slides },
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
			land(before, savedByAgent(latest.revision));
			main.dataset.revision = String(basis);
			keepSelection();
			done = true;
			edits++;
			render();
			void retainDraft();
		} catch (error) {
			pendingRevision = 0;
			if (DENIED.test(reason(error))) await unavailable(error);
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
	async function exportAs(format: (typeof EXPORTS)[number][0]) {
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
			if (format === "outline") {
				const result = await call<{
					title: string;
					mimeType: string;
					text: string;
				}>("exportOutline");
				await bridge.call("app.download", {
					filename: `${result.title.replace(/[\\/:*?"<>|]/g, "_")}.md`,
					mimeType: result.mimeType,
					text: result.text,
				});
			} else
				await bridge.call("app.exportOutput", {
					slot,
					format,
					expectedRevision: basis,
				});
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
			void exportAs(item.dataset.export as (typeof EXPORTS)[number][0]);

	return {
		message,
		markSave,
		changed,
		flush,
		load,
		scheduleSave,
		refreshExternal,
		undoLanded,
		canUndoLanded: () => offering && landed.undoable,
		disconnectSync() {
			for (const timer of [
				saveTimer,
				draftTimer,
				statusTimer,
				litTimer,
				offerTimer,
			])
				clearTimeout(timer);
			window.removeEventListener("message", onMessage);
			window.removeEventListener("pagehide", onLeave);
			window.removeEventListener("online", onOnline);
			window.removeEventListener("offline", markSave);
			document.removeEventListener("visibilitychange", onHide);
		},
	};
}

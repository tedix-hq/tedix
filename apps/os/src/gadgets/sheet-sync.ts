import { errorMessage as thrownMessage } from "@tedix/worker-kit/error-message";
import { errorMessage } from "@/lib/orpc-error";
import { germanCopy } from "@/shared/os-copy-de";
import { showEditorSaveStatus } from "./editor-save-status";
import { createOutputSync } from "../lib/output-sync";
import type { Content, Saved } from "./sheet-state";
import { createSheetLand } from "./sheet-sync-land";
import { createSheetMerge } from "./sheet-sync-merge";
import { createSheetSave } from "./sheet-sync-save";
import type { SheetSync, SyncContext, SyncCore } from "./sheet-sync-types";

const NOTE_TIME = 6000;

export function createSheetSync(ctx: SyncContext, canComment: () => boolean) {
	const {
		state,
		bridge,
		style,
		q,
		grid,
		table,
		formula,
		namebox,
		tabs,
		tabButtons,
		status,
		statusText,
		saveStatus,
		statsBox,
		toolControls,
		resetGrid,
		measure,
		fitToolbar,
	} = ctx;
	const s = {
		ctx,
		canEdit: false,
		slot: "",
		generation: 0,
		pendingRevision: 0,
		basis: 0,
		workspaceId: "",
		choice: 0,
		reviewing: false,
		saveQueued: false,
		saveDeadline: 0,
		retryDelay: 0,
		retryAt: 0,
		saveError: "",
		lasting: "",
		fatal: "",
		flash: false,
		merging: false,
		refreshing: false,
		noting: false,
	} as SheetSync;

	const call = <T = Saved>(method: string, input: unknown = {}) =>
		bridge.call<T>("app.call", { method, args: [input] });
	// The host reads the bound Output directly; the app server is the fallback
	// for hosts that cannot (share links, older hosts).
	const readSheet = () =>
		bridge
			.call<Saved>("outputs.readRevision", { slot: s.slot })
			.catch(() => call("readSheet"));
	const readLatest = () => s.sync.latest(readSheet);
	const evaluate = (content: Content) =>
		bridge.call<Content>("sheet.evaluate", { content });

	const activeIsPivot = () => {
		const workbook = state.draft?.workbook;
		return !!workbook?.sheets.find((item) => item.id === workbook.activeSheetId)
			?.pivot;
	};
	const canSave = () =>
		s.canEdit &&
		state.available &&
		!state.busy &&
		!state.destroyed &&
		!s.retainedConflict &&
		!!state.draft;
	const editable = () => canSave() && !activeIsPivot();
	const unsaved = () => state.dirty || state.formulaDirty || !!state.editing;

	// ---- Status -------------------------------------------------------------

	function markSave() {
		showEditorSaveStatus(saveStatus, {
			active: state.available && s.canEdit && !state.busy,
			dirty: state.dirty,
			saving: !!s.saving,
			error:
				s.choice > s.basis
					? germanCopy(
							"Choose which edit to keep.",
							"Wähle, welche Änderung du behalten möchtest.",
						)
					: s.saveError,
			unsaved: s.unsaved() || !!s.saving,
		});
	}

	function setStatus(state: string, value = "", detail = "") {
		clearTimeout(s.statusTimer);
		s.noting = false;
		status.dataset.state = state;
		status.dataset.error = String(state === "error");
		statusText.textContent = value;
		status.title = detail;
	}
	/** Show whatever is true right now; nothing at all when everything is fine. */
	function restStatus() {
		markSave();
		if (s.fatal) setStatus("error", s.fatal);
		else if (s.saveError)
			setStatus(
				"error",
				s.lasting
					? "Not saved. " + s.lasting
					: !navigator.onLine
						? "Your changes will save when you are back online."
						: "Couldn't save. Trying again…",
				s.saveError,
			);
		else if (state.busy) setStatus("loading", "Loading…");
		else if (state.available && !s.canEdit)
			setStatus("readonly", canComment() ? "Can comment" : "View only");
		else setStatus("idle");
	}
	function refreshAccessStatus() {
		if (status.dataset.state === "readonly" && !s.canEdit) restStatus();
	}
	/** A short message about what just happened; it clears on its own. */
	function note(value: string, error = false, time = NOTE_TIME) {
		setStatus(error ? "error" : "note", value);
		s.noting = true;
		s.statusTimer = setTimeout(restStatus, time);
	}
	function historyButtons() {
		q<HTMLButtonElement>("#undo").disabled = !editable() || !s.undo.length;
		q<HTMLButtonElement>("#redo").disabled = !editable() || !s.redo.length;
	}
	function controls() {
		markSave();
		const on = editable();
		formula.disabled = !on;
		for (const node of toolControls) node.disabled = !on;
		historyButtons();
		// Someone who can only look gets no editing tools.
		const viewOnly = state.available && !s.canEdit;
		q(".bar").toggleAttribute("data-view-only", viewOnly);
		q("#add-sheet").hidden = viewOnly;
		tabs.disabled = state.busy || !state.available;
		for (const id of ["#more", "#download"])
			q<HTMLButtonElement>(id).disabled = state.busy || !state.available;
		grid.hidden = !state.available;
		if (!state.available) q("#pivot-range-notice").hidden = true;
		q<HTMLButtonElement>("#extend-pivot").disabled = !canSave();
		table.setAttribute("aria-readonly", String(!on));
	}

	function parse(value: Saved) {
		if (
			value?.output?.workspaceId !== s.workspaceId ||
			value.output.kind !== "sheet" ||
			!value.output.id ||
			!Number.isInteger(value.revision?.revision) ||
			value.revision.revision < 1 ||
			value.revision.content?.kind !== "sheet"
		)
			throw new Error("The sheet response does not match this workspace");
		return value;
	}
	/** True when the host says this person may no longer open the sheet. */
	const denied = (error: unknown) =>
		/denied|forbidden|not_permitted|slot_unbound|access unavailable|binding changed|does not match/i.test(
			thrownMessage(error),
		);
	/**
	 * After a failed call, find out whether the sheet can still be opened. Only
	 * a clear refusal locks the editor; a dropped connection keeps the work.
	 */
	async function verifyAccess() {
		try {
			const current = parse(await readLatest());
			if (current.output.id !== state.loaded?.output.id)
				throw new Error("The sheet binding changed");
			s.pendingRevision = Math.max(
				s.pendingRevision,
				current.revision.revision,
			);
			return true;
		} catch (error) {
			if (state.destroyed) return false;
			if (!denied(error)) return true;
			await unavailable(error);
			return false;
		}
	}

	async function unavailable(error: unknown) {
		s.generation++;
		state.available = false;
		for (const timer of [s.calcTimer, s.retainTimer, s.saveTimer])
			clearTimeout(timer);
		s.retainTimer = undefined;
		const args = state.loaded ? s.draftArgs() : undefined;
		state.closeMenu?.();
		state.editing = undefined;
		state.formulaDirty = false;
		state.dirty = false;
		s.reviewing = false;
		state.draft = undefined;
		state.loaded = undefined;
		s.retainedConflict = undefined;
		state.copied = undefined;
		s.saveError = "";
		s.resetHistory();
		resetGrid();
		tabs.replaceChildren();
		tabButtons.replaceChildren();
		state.tabsShown = "";
		formula.value = "";
		namebox.value = "";
		q("h1").textContent = "Sheet";
		statsBox.textContent = "";
		s.banner();
		q(".command").hidden = true;
		s.fatal = errorMessage(error, "This sheet can't be opened");
		restStatus();
		controls();
		if (args && s.canEdit)
			await s
				.draftOperation("app.draft.clear", { ...args, lost: true })
				.catch(() => undefined);
	}

	Object.assign(s, {
		call,
		readSheet,
		readLatest,
		evaluate,
		text: thrownMessage,
		canSave,
		editable,
		unsaved,
		markSave,
		restStatus,
		note,
		historyButtons,
		controls,
		parse,
		denied,
		verifyAccess,
		unavailable,
	} satisfies Omit<SyncCore, "ctx">);
	Object.assign(s, createSheetLand(s));
	Object.assign(s, createSheetMerge(s));
	Object.assign(s, createSheetSave(s));

	/** Opens the sheet; resolves to the name its file is bound under. */
	async function connect(): Promise<string> {
		window.addEventListener("message", s.onMessage);
		document.addEventListener("visibilitychange", s.onVisibility);
		window.addEventListener("pagehide", s.left);
		window.addEventListener("online", s.onOnline);
		window.addEventListener("offline", markSave);
		window.addEventListener("beforeunload", s.beforeUnload);
		try {
			const context = await bridge.call<{
				role: string;
				canOpenCellHistory?: boolean;
				workspaceId: string;
				grants: { slot: string; operations: string[] }[];
				settings?: { slot?: string };
			}>("context");
			s.workspaceId = context.workspaceId;
			s.slot = context.settings?.slot ?? "";
			s.sync = createOutputSync<Content, Saved>(bridge, s.slot);
			state.visitor = context.role === "edit";
			state.historyAvailable = context.canOpenCellHistory === true;
			s.canEdit =
				(context.role === "owner" ||
					context.role === "build" ||
					context.role === "edit") &&
				context.grants?.some(
					(grant) =>
						grant.slot === s.slot && grant.operations.includes("outputs.write"),
				) === true;
			await s.load();
			fitToolbar();
			if (state.available) measure();
		} catch (error) {
			s.fatal = errorMessage(error, "This sheet can't be opened");
			restStatus();
			controls();
		}
		return s.slot;
	}
	function dispose(observer: ResizeObserver | undefined, mouseup: () => void) {
		if (state.destroyed) return s.settled();
		state.closeMenu?.();
		// Finished changes are saved on the way out; text still being typed is
		// kept as a draft for the next visit.
		if (canSave() && unsaved()) {
			s.closing = {
				content: s.snapshotDraft(),
				raw: !!state.editing || state.formulaDirty,
				version: s.generation,
			};
			void s.retainDraft();
			if (state.dirty && !s.reviewing) {
				s.retryAt = 0;
				void s.save();
			}
		}
		state.destroyed = true;
		s.generation++;
		for (const timer of [
			s.calcTimer,
			s.retainTimer,
			s.saveTimer,
			s.statusTimer,
			s.litTimer,
			s.offerTimer,
		])
			clearTimeout(timer);
		s.input.stop();
		observer?.disconnect();
		document.removeEventListener("mouseup", mouseup);
		document.removeEventListener("visibilitychange", s.onVisibility);
		window.removeEventListener("message", s.onMessage);
		window.removeEventListener("pagehide", s.left);
		window.removeEventListener("online", s.onOnline);
		window.removeEventListener("offline", markSave);
		window.removeEventListener("beforeunload", s.beforeUnload);
		style.remove();
		return s.settled();
	}

	return {
		undo: s.undo,
		redo: s.redo,
		landed: s.landed,
		get canEdit() {
			return s.canEdit;
		},
		editable,
		note,
		refreshAccessStatus,
		historyButtons,
		controls,
		retainSoon: s.retainSoon,
		syncRetainedDraft: s.syncRetainedDraft,
		ensure: s.ensure,
		edit: s.edit,
		rangeWorkbook: s.rangeWorkbook,
		workbook: s.workbook,
		extendPivot: s.extendPivot,
		history: s.history,
		undoLanded: s.undoLanded,
		external: s.external,
		save: s.save,
		download: s.download,
		connect,
		dispose,
	};
}

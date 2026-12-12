import type { AppRuntimeFormatters } from "@/lib/app-runtime-formatting";
import type { AppRuntimeFocus } from "../lib/app-runtime-protocol";
import type {
	OsOutputContent,
	OsWorkbook,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-content";
import { cellLabel } from "../lib/sheet-grid";
import {
	mergeOutputContent,
	type OutputMergePreference,
} from "@tedix/api-contract/utils/output-merge";
import { lastingSaveFailure } from "../lib/save-failure";
import { showEditorSaveStatus } from "./editor-save-status";
import { createOutputSync } from "../lib/output-sync";
import {
	createLandedChanges,
	savedByAgent,
	watchForInput,
	LANDED_SHOWN_MS,
	LANDED_UNDO_MS,
} from "../lib/landed-changes";
import type { Coordinate, Bounds } from "../lib/sheet-grid";
import type { SheetState } from "./sheet-client";

export type Content = Extract<OsOutputContent, { kind: "sheet" }>;
export type Saved = {
	output: { id: string; title: string; workspaceId: string; kind: string };
	revision: { revision: number; content: Content };
};
type RetainedDraft = { revision: number; content: Content };

export interface SheetClientBridge {
	format: AppRuntimeFormatters;
	call<T = unknown>(method: string, args?: unknown): Promise<T>;
	reportFocus?(focus: AppRuntimeFocus | null): void;
}

/** How long an agent's change marks a tab out of view. */
const TOUCH_MS = 1500;
/** Undo steps kept per editor. */
const UNDO_DEPTH = 200;
/** How long this tab remembers cells it saved, to say when someone replaces them. */
const RACE_WINDOW_MS = 3000;
/** A save touching more cells than this (a paste) is not followed cell by cell. */
const RACE_NOTICE_CELLS = 100;

// A save sends only the changed cells, so it follows a short pause in editing
// and never waits long while someone keeps editing. A failed save that may
// pass is tried again quickly at first, then less and less often.
/** Autosave waits for a pause in editing, but never longer than the cap. */
const SAVE_PAUSE = 220,
	SAVE_CAP = 1200,
	RETRY_FIRST = 40,
	RETRY_CAP = 10000,
	RETAIN_PAUSE = 400,
	NOTE_TIME = 6000;

interface SyncContext {
	state: Pick<
		SheetState,
		| "loaded"
		| "draft"
		| "visitor"
		| "busy"
		| "dirty"
		| "available"
		| "destroyed"
		| "selection"
		| "editing"
		| "tabBounds"
		| "formulaDirty"
		| "copied"
		| "lit"
		| "offering"
		| "tabsShown"
		| "closeMenu"
	>;
	bridge: SheetClientBridge;
	style: HTMLStyleElement;
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	grid: HTMLElement;
	table: HTMLTableElement;
	formula: HTMLInputElement;
	namebox: HTMLInputElement;
	tabs: HTMLSelectElement;
	tabButtons: HTMLElement;
	status: HTMLElement;
	statusText: HTMLElement;
	saveStatus: HTMLElement;
	statsBox: HTMLElement;
	updates: HTMLElement;
	toolControls: (HTMLButtonElement | HTMLSelectElement | HTMLInputElement)[];
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	pad: (target: OsWorkbookSheet, row: number, column: number) => void;
	touched: Set<string>;
	resetGrid: () => void;
	paintWindow: () => void;
	markTabs: () => void;
	syncChrome: () => void;
	renderCharts: () => void;
	syncGrid: () => void;
	measure: () => void;
	reveal: (point?: Coordinate) => void;
	commitCell: () => void;
	commitFormula: () => void;
	fitToolbar: () => void;
}

export function createSheetSync(ctx: SyncContext) {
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
		updates,
		toolControls,
		sheet,
		bounds,
		pad,
		touched,
		resetGrid,
		paintWindow,
		markTabs,
		syncChrome,
		renderCharts,
		syncGrid,
		measure,
		reveal,
		fitToolbar,
	} = ctx;
	let canEdit = false;
	let slot = "";
	// Counts every change to the unsaved sheet, so late answers can be dropped.
	let generation = 0;
	let pendingRevision = 0;
	let basis = 0;
	let workspaceId = "";
	// A newer saved version that overlaps the unsaved changes, awaiting a choice.
	let choice = 0;
	let touchTimer: ReturnType<typeof setTimeout> | undefined;

	/**
	 * Undo and redo steps. Each remembers how many changes from others had
	 * arrived when it was taken, so stepping back replays those changes on top
	 * and never reverts someone else's work.
	 */
	/**
	 * An undo or redo step: the cells an edit changed, as they were, so
	 * stepping back writes exactly those cells and nothing someone else did.
	 * An edit that changed the sheet's shape keeps the whole earlier copy.
	 */
	type CellRecord = {
		sheet: string;
		row: number;
		column: number;
		cell: OsWorkbookSheet["rows"][number][number] | undefined;
	};
	type Step = { content?: Content; seen: number; cells?: CellRecord[] };
	const undo: Step[] = [],
		redo: Step[] = [];
	// Others' changes since the oldest step, in order: the sheet before and after.
	let arrived: Array<{ before: Content; after: Content }> = [],
		arrivedFrom = 0;

	let retainedConflict: RetainedDraft | undefined,
		// Looking at changes from an earlier visit that were never saved.
		reviewing = false;
	let draftQueue: Promise<unknown> = Promise.resolve(),
		draftWriteVersion = 0;
	const pendingDraftWrites = new Set<Promise<unknown>>();
	let calcTimer: ReturnType<typeof setTimeout> | undefined,
		retainTimer: ReturnType<typeof setTimeout> | undefined,
		saveTimer: ReturnType<typeof setTimeout> | undefined,
		statusTimer: ReturnType<typeof setTimeout> | undefined;
	// What someone else changed while the sheet was open here: the cells to
	// light up, by tab, the one to bring into view, and whether undoing an
	// agent's change is on offer.
	const landed = createLandedChanges<Content>(),
		input = watchForInput(window);
	let shown: { row: number; column: number } | undefined;
	let litTimer: typeof statusTimer;
	let offerTimer: typeof statusTimer;
	/** Bring the first changed cell into view, once the grid shows the change. */
	const showLanded = () => {
		if (shown) reveal(shown);
		shown = undefined;
	};
	let saving: Promise<void> | undefined,
		saveQueued = false,
		saveDeadline = 0,
		retryDelay = 0,
		retryAt = 0,
		saveError = "",
		// Why the last save cannot succeed as it is; empty while saving may recover.
		lasting = "",
		fatal = "",
		flash = false,
		merging = false,
		refreshing = false,
		// A short message is on screen; a quiet save must not wipe it early.
		noting = false,
		// What to keep for the next visit when the editor closes mid-save.
		closing: { content: Content; raw: boolean; version: number } | undefined;

	const call = <T = Saved>(method: string, input: unknown = {}) =>
		bridge.call<T>("app.call", { method, args: [input] });
	// The host reads the bound Output directly; the app server is the fallback
	// for hosts that cannot (share links, older hosts).
	const readSheet = () =>
		bridge
			.call<Saved>("outputs.readRevision", { slot })
			.catch(() => call("readSheet"));
	// Saves send only what changed and catching up fetches only what changed.
	// The slot is known once the host has answered, hence the late start.
	let sync: ReturnType<typeof createOutputSync<Content, Saved>>;
	const readLatest = () => sync.latest(readSheet);
	/** The saved sheet at `revision`, or undefined when it is no longer stored. */
	const olderSheet = (revision: number) =>
		bridge
			.call<Saved>("outputs.readRevision", { slot, revision })
			.then((value) =>
				value?.revision?.revision === revision &&
				value.revision.content?.kind === "sheet"
					? value.revision.content
					: undefined,
			)
			.catch(() => undefined);
	const evaluate = (content: Content) =>
		bridge.call<Content>("sheet.evaluate", { content });

	const text = (error: unknown) =>
		error instanceof Error ? error.message : String(error);

	const activeIsPivot = () => {
		const workbook = state.draft?.workbook;
		return !!workbook?.sheets.find((item) => item.id === workbook.activeSheetId)
			?.pivot;
	};
	const canSave = () =>
		canEdit &&
		state.available &&
		!state.busy &&
		!state.destroyed &&
		!retainedConflict &&
		!!state.draft;
	const editable = () => canSave() && !activeIsPivot();
	const unsaved = () => state.dirty || state.formulaDirty || !!state.editing;

	// ---- Status -------------------------------------------------------------

	function markSave() {
		showEditorSaveStatus(saveStatus, {
			active: state.available && canEdit && !state.busy,
			dirty: state.dirty,
			saving: !!saving,
			error: saveError,
		});
	}

	function setStatus(state: string, value = "", detail = "") {
		clearTimeout(statusTimer);
		noting = false;
		status.dataset.state = state;
		status.dataset.error = String(state === "error");
		statusText.textContent = value;
		status.title = detail;
	}
	/** Show whatever is true right now; nothing at all when everything is fine. */
	function restStatus() {
		markSave();
		if (fatal) setStatus("error", fatal);
		else if (saveError)
			setStatus(
				"error",
				lasting
					? "Not saved. " + lasting
					: !navigator.onLine
						? "Your changes will save when you are back online."
						: "Couldn't save. Trying again…",
				saveError,
			);
		else if (state.busy) setStatus("loading", "Loading…");
		else if (state.available && !canEdit) setStatus("readonly", "View only");
		else if (state.available && activeIsPivot())
			setStatus("readonly", "Pivot table. Edit source data to refresh it.");
		else setStatus("idle");
	}
	/** A short message about what just happened; it clears on its own. */
	function note(value: string, error = false, time = NOTE_TIME) {
		setStatus(error ? "error" : "note", value);
		noting = true;
		statusTimer = setTimeout(restStatus, time);
	}
	function banner(value = "", actions: [string, string, () => void][] = []) {
		updates.replaceChildren();
		if (!value) return;
		const label = document.createElement("span");
		label.textContent = value;
		updates.append(label);
		actions.forEach(([name, key, run], index) => {
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = name;
			button.dataset.choice = key;
			if (index === 0) button.className = "primary";
			button.onclick = run;
			updates.append(button);
		});
	}

	function historyButtons() {
		q<HTMLButtonElement>("#undo").disabled = !editable() || !undo.length;
		q<HTMLButtonElement>("#redo").disabled = !editable() || !redo.length;
	}
	function controls() {
		markSave();
		const on = editable();
		formula.disabled = !on;
		for (const node of toolControls) node.disabled = !on;
		historyButtons();
		tabs.disabled = state.busy || !state.available;
		q<HTMLButtonElement>("#download").disabled = state.busy || !state.available;
		grid.hidden = !state.available;
		table.setAttribute("aria-readonly", String(!on));
	}

	// ---- Draft kept by the host as a safety net -------------------------------

	const draftArgs = () => ({ slot, outputId: state.loaded!.output.id });
	function draftOperation<T = unknown>(method: string, args: unknown) {
		if (method === "app.draft.write") {
			draftWriteVersion++;
			const result = bridge.call<T>(method, args);
			pendingDraftWrites.add(result);
			void result
				.finally(() => pendingDraftWrites.delete(result))
				.catch(() => undefined);
			return result;
		}
		const version = draftWriteVersion;
		const result = draftQueue.then(async () => {
			await Promise.allSettled([...pendingDraftWrites]);
			if (method === "app.draft.clear" && version !== draftWriteVersion)
				return null;
			const result = await bridge.call<T>(method, args);
			if (method === "app.draft.clear" && version !== draftWriteVersion)
				void retainDraft();
			return result;
		});
		draftQueue = result.catch(() => undefined);
		return result;
	}

	/** The unsaved sheet including text still being typed into a cell. */
	function snapshotDraft() {
		const content = structuredClone(state.draft!);
		const input =
			state.editing?.value ?? (state.formulaDirty ? formula.value : undefined);
		if (input !== undefined) {
			const current = content.workbook!.sheets.find(
				(item) => item.id === content.workbook!.activeSheetId,
			)!;
			const { row, column } = state.selection.focus;
			pad(current, row, column);
			const previous = current.rows[row]![column];
			current.rows[row]![column] = { ...previous, input, value: null };
			content.columns = current.columns.map((item) => item.label);
			content.rows = current.rows.map((line) =>
				current.columns.map((_, index) => line[index]?.value ?? null),
			);
		}
		return content;
	}
	async function retainDraft() {
		clearTimeout(retainTimer);
		retainTimer = undefined;
		if (
			!state.loaded ||
			!state.draft ||
			!state.available ||
			!canEdit ||
			state.busy ||
			state.destroyed ||
			retainedConflict ||
			!unsaved()
		)
			return;
		try {
			await draftOperation("app.draft.write", {
				...draftArgs(),
				revision: basis,
				content: snapshotDraft(),
			});
		} catch {
			// Autosave is the main path; a missed safety copy needs no alarm.
		}
	}
	function retainSoon() {
		if (retainTimer) return;
		retainTimer = setTimeout(() => void retainDraft(), RETAIN_PAUSE);
	}
	function syncRetainedDraft() {
		if (!state.available || !state.loaded || !canEdit || retainedConflict)
			return;
		if (unsaved()) void retainDraft();
		else {
			clearTimeout(retainTimer);
			retainTimer = undefined;
			void draftOperation("app.draft.clear", draftArgs()).catch(
				() => undefined,
			);
		}
	}

	function parse(value: Saved) {
		if (
			value?.output?.workspaceId !== workspaceId ||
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
			text(error),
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
			pendingRevision = Math.max(pendingRevision, current.revision.revision);
			return true;
		} catch (error) {
			if (state.destroyed) return false;
			if (!denied(error)) return true;
			await unavailable(error);
			return false;
		}
	}

	async function unavailable(error: unknown) {
		generation++;
		state.available = false;
		for (const timer of [calcTimer, retainTimer, saveTimer])
			clearTimeout(timer);
		retainTimer = undefined;
		const args = state.loaded ? draftArgs() : undefined;
		state.closeMenu?.();
		state.editing = undefined;
		state.formulaDirty = false;
		state.dirty = false;
		reviewing = false;
		state.draft = undefined;
		state.loaded = undefined;
		retainedConflict = undefined;
		state.copied = undefined;
		saveError = "";
		undo.length = redo.length = 0;
		arrived = [];
		resetGrid();
		tabs.replaceChildren();
		tabButtons.replaceChildren();
		state.tabsShown = "";
		formula.value = "";
		namebox.value = "";
		q("h1").textContent = "Sheet";
		statsBox.textContent = "";
		banner();
		q(".command").hidden = true;
		fatal =
			error instanceof Error ? error.message : "This sheet can't be opened";
		restStatus();
		controls();
		if (args && canEdit)
			await draftOperation("app.draft.clear", args).catch(() => undefined);
	}

	function mark() {
		// The person's own edit is now the newest change.
		landed.clear();
		if (state.offering) {
			state.offering = false;
			banner();
		}
		generation++;
		state.dirty = true;
		markSave();
		retainSoon();
		scheduleSave();
	}
	const ensure = (row: number, column: number) => pad(sheet(), row, column);
	function edit(change: () => void) {
		if (!editable()) return;
		ctx.commitCell();
		ctx.commitFormula();
		const before = step();
		change();
		before.cells = changedCells(before.content!, state.draft!);
		// A cell step needs only its cells, not the whole earlier copy.
		if (before.cells) delete before.content;
		undo.push(before);
		if (undo.length > UNDO_DEPTH) undo.shift();
		redo.length = 0;
		mark();
		syncGrid();
		scheduleCalculation();
		if (pendingRevision > basis) external();
	}
	function rangeWorkbook(change: (workbook: OsWorkbook) => OsWorkbook) {
		edit(() => {
			const b = bounds();
			ensure(b.rowEnd, b.columnEnd);
			state.draft!.workbook = change(state.draft!.workbook!);
		});
	}
	function workbook(change: (workbook: OsWorkbook) => OsWorkbook) {
		edit(() => {
			state.draft!.workbook = change(state.draft!.workbook!);
		});
	}

	/** Take a newer copy of the sheet without leaving the tab this person is on. */
	function adopt(content: Content) {
		const active = state.draft?.workbook?.activeSheetId;
		if (active && content.workbook?.sheets.some((item) => item.id === active))
			content.workbook.activeSheetId = active;
		state.draft = content;
	}
	async function calculate() {
		if (!state.draft) return;
		const version = generation;
		try {
			const content = await evaluate(structuredClone(state.draft));
			if (version !== generation || state.destroyed) return;
			adopt(content);
			paintWindow();
			syncChrome();
			renderCharts();
		} catch (error) {
			if (!state.destroyed) note(text(error), true);
		}
	}
	function scheduleCalculation() {
		clearTimeout(calcTimer);
		calcTimer = setTimeout(() => void calculate(), 10);
	}

	const step = (): Step => ({
		content: structuredClone(state.draft!),
		seen: arrivedFrom + arrived.length,
	});
	/** Note someone else's change, so undo steps taken before it keep it. */
	function arrive(before: Content, after: Content) {
		if (!undo.length && !redo.length) {
			arrivedFrom += arrived.length;
			arrived = [];
			return;
		}
		arrived.push({ before, after: structuredClone(after) });
		// Changes older than every remaining step are never replayed again.
		const oldest = Math.min(...[...undo, ...redo].map((entry) => entry.seen));
		if (oldest > arrivedFrom) {
			arrived = arrived.slice(oldest - arrivedFrom);
			arrivedFrom = oldest;
		}
	}
	/** A step's sheet with every change from others since it was taken. */
	function replay(entry: Step): Content {
		let content = entry.content!;
		for (const change of arrived.slice(Math.max(0, entry.seen - arrivedFrom))) {
			const result = mergeOutputContent(change.before, content, change.after, {
				prefer: "theirs",
			});
			content = result.ok ? (result.content as Content) : change.after;
		}
		return content;
	}
	/**
	 * The cells that differ between two copies of the workbook when only cell
	 * contents changed; undefined when the shape did (tabs, sizes, rows added).
	 */
	function changedCells(
		before: Content,
		after: Content,
	): CellRecord[] | undefined {
		const a = before.workbook!.sheets,
			b = after.workbook!.sheets;
		if (a.length !== b.length) return undefined;
		const records: CellRecord[] = [];
		for (let index = 0; index < b.length; index++) {
			const old = a[index]!,
				now = b[index]!;
			const { rows: oldRows, ...oldShape } = old,
				{ rows: newRows, ...newShape } = now;
			if (JSON.stringify(oldShape) !== JSON.stringify(newShape))
				return undefined;
			const height = Math.max(oldRows.length, newRows.length);
			for (let row = 0; row < height; row++) {
				const was = oldRows[row],
					is = newRows[row];
				if (
					was === is ||
					JSON.stringify(was ?? null) === JSON.stringify(is ?? null)
				)
					continue;
				const width = Math.max(was?.length ?? 0, is?.length ?? 0);
				for (let column = 0; column < width; column++)
					if (
						JSON.stringify(was?.[column] ?? null) !==
						JSON.stringify(is?.[column] ?? null)
					)
						records.push({
							sheet: now.id,
							row,
							column,
							cell: structuredClone(was?.[column] ?? undefined),
						});
			}
		}
		return records;
	}
	/** Write recorded cells back, returning what they held, for the opposite step. */
	function writeCells(records: CellRecord[]): CellRecord[] {
		return records.map(({ sheet: id, row, column, cell }) => {
			const target = state.draft!.workbook!.sheets.find(
				(item) => item.id === id,
			);
			const current = target?.rows[row]?.[column];
			if (target) {
				while (target.rows.length <= row) target.rows.push([]);
				const line = target.rows[row]!;
				while (line.length <= column) line.push(null);
				line[column] = cell ? structuredClone(cell) : null;
			}
			return {
				sheet: id,
				row,
				column,
				cell: structuredClone(current ?? undefined),
			};
		});
	}
	function history(from: Step[], to: Step[]) {
		if (!editable()) return;
		ctx.commitCell();
		ctx.commitFormula();
		if (!from.length) return;
		const entry = from.pop()!;
		if (entry.cells) {
			// Only the recorded cells change, even if someone edited them since;
			// the tab in view stays.
			const opposite = writeCells(entry.cells);
			to.push({ seen: arrivedFrom + arrived.length, cells: opposite });
		} else {
			to.push(step());
			const active = state.draft!.workbook!.activeSheetId;
			state.draft = replay(entry);
			if (state.draft.workbook!.sheets.some((item) => item.id === active))
				state.draft.workbook!.activeSheetId = active;
		}
		mark();
		syncGrid();
		scheduleCalculation();
	}

	// ---- Other people's saves ---------------------------------------------------

	/** Decide what to do about a newer saved version, if there is one. */
	/**
	 * Light up the cells that differ from `before` on screen. Someone who is
	 * only watching is taken to the first of them, on its tab.
	 */
	function light(before: Content, agent = false) {
		const old = new Map(
			before.workbook?.sheets.map((item) => [item.id, item.rows]),
		);
		const found = new Map<string, Set<string>>();
		// A cell with nothing in it is the same as no cell: a grid that grew
		// has not changed where it is still empty.
		const print = (
			cell:
				| { input?: unknown; format?: unknown; value?: unknown }
				| null
				| undefined,
		) =>
			cell && (cell.input || cell.format || cell.value != null)
				? JSON.stringify(cell)
				: "";
		let first: { id: string; row: number; column: number } | undefined;
		for (const item of state.draft!.workbook!.sheets) {
			const rows = old.get(item.id);
			const cells = new Set<string>();
			item.rows.forEach((line, row) =>
				line.forEach((cell, column) => {
					if (print(rows?.[row]?.[column]) === print(cell)) return;
					cells.add(row + ":" + column);
					first ??= { id: item.id, row, column };
				}),
			);
			if (cells.size) found.set(item.id, cells);
		}
		if (!first) return;
		state.lit = found;
		// An agent's change to a tab out of view marks it for a moment.
		if (agent) {
			for (const id of found.keys()) if (id !== sheet().id) touched.add(id);
			markTabs();
			clearTimeout(touchTimer);
			touchTimer = setTimeout(() => {
				touched.clear();
				if (!state.destroyed && state.draft) markTabs();
			}, TOUCH_MS);
		}
		clearTimeout(litTimer);
		litTimer = setTimeout(() => {
			state.lit = new Map();
			if (!state.destroyed && state.draft) paintWindow();
		}, LANDED_SHOWN_MS);
		if (!input.watching || unsaved()) return;
		const at = found.has(sheet().id)
			? [...found.get(sheet().id)!][0]!.split(":").map(Number)
			: [first.row, first.column];
		if (!found.has(sheet().id)) {
			state.tabBounds = undefined;
			state.draft!.workbook!.activeSheetId = first.id;
		}
		shown = { row: at[0]!, column: at[1]! };
	}
	/** Someone else's save replaced `before` on screen: show it, and offer undo for an agent's. */
	function land(before: Content, agent: boolean) {
		landed.add(before, structuredClone(state.draft!), agent);
		light(before, agent);
		state.offering = agent && canEdit;
		clearTimeout(offerTimer);
		if (state.offering)
			offerTimer = setTimeout(() => {
				state.offering = false;
				external();
			}, LANDED_UNDO_MS);
	}
	/**
	 * Take the agent's change set back out as an edit of the person's own: it
	 * saves as a new change and their own undo brings the agent's work back.
	 */
	function undoLanded() {
		if (!editable()) return;
		const before = state.draft!,
			content = landed.undo(structuredClone(before));
		if (!content) return;
		edit(() => adopt(content));
		light(before);
		paintWindow();
		note("Agent change undone.");
	}
	function external() {
		if (!state.loaded || state.busy || !state.available || state.destroyed)
			return;
		if (retainedConflict) {
			banner(
				"You have changes from an earlier visit that were never saved, and this sheet has changed since.",
				[
					["Show my changes", "review", () => void review()],
					["Discard them", "discard", () => void load(true)],
				],
			);
			return;
		}
		if (reviewing) {
			banner(
				"These are your earlier changes. Keeping them replaces what others changed in this sheet since.",
				[
					["Keep mine", "mine", keepReviewed],
					["Use theirs", "theirs", () => void load(true)],
				],
			);
			return;
		}
		if (state.dirty && choice > basis) {
			banner(
				"Someone else changed the same cells you just edited. Choose which version to keep there; all other changes from both of you are kept.",
				[
					["Keep mine", "mine", () => void mergeLatest("mine")],
					["Use theirs", "theirs", () => void mergeLatest("theirs")],
				],
			);
			return;
		}
		if (state.offering && landed.undoable)
			banner("An agent changed this sheet.", [
				["Undo agent change", "undo", undoLanded],
			]);
		else {
			state.offering = false;
			banner();
		}
		const current = Math.max(pendingRevision, state.loaded.revision.revision);
		if (current <= basis) {
			pendingRevision = 0;
			return;
		}
		if (saving || merging || refreshing) return;
		// Text still being typed waits; the update merges once the cell is done.
		if (state.formulaDirty || state.editing) return;
		if (state.dirty) {
			if (current > choice) void mergeLatest();
		} else void refresh();
	}
	/**
	 * Cells this tab saved a moment ago, so a later save by someone else that
	 * replaces them is said out loud instead of changing them unseen.
	 */
	const recentSaves = new Map<string, { input: string; at: number }>();
	function rememberSaved(before: Content | undefined, after: Content) {
		const now = Date.now();
		for (const [key, entry] of recentSaves)
			if (now - entry.at > RACE_WINDOW_MS) recentSaves.delete(key);
		const changed: Array<[string, string]> = [];
		for (const item of after.workbook?.sheets ?? []) {
			const old = before?.workbook?.sheets.find((row) => row.id === item.id);
			item.rows.forEach((line, row) =>
				line.forEach((cell, column) => {
					const input = cell?.input ?? "";
					if ((old?.rows[row]?.[column]?.input ?? "") !== input)
						changed.push([`${item.id}!${row}:${column}`, input]);
				}),
			);
			if (changed.length > RACE_NOTICE_CELLS) return;
		}
		for (const [key, input] of changed)
			recentSaves.set(key, { input, at: now });
	}
	/** Say so when someone else's save just replaced cells this tab saved. */
	function noticeReplaced(incoming: Content, agent: boolean) {
		if (agent || !recentSaves.size) return;
		const now = Date.now();
		const replaced: Array<{
			sheet: OsWorkbookSheet;
			row: number;
			column: number;
		}> = [];
		for (const item of incoming.workbook?.sheets ?? [])
			item.rows.forEach((line, row) =>
				line.forEach((cell, column) => {
					const key = `${item.id}!${row}:${column}`,
						saved = recentSaves.get(key);
					if (!saved || now - saved.at > RACE_WINDOW_MS) return;
					recentSaves.delete(key);
					if ((cell?.input ?? "") !== saved.input)
						replaced.push({ sheet: item, row, column });
				}),
			);
		if (!replaced.length) return;
		const first = replaced[0]!,
			ref = cellLabel({ row: first.row, column: first.column }),
			name = first.sheet.id === sheet().id ? ref : `${first.sheet.name}!${ref}`;
		note(
			replaced.length === 1
				? `${name} changed elsewhere after your edit, so the other value is shown`
				: `${replaced.length} cells changed elsewhere after your edits, so the other values are shown`,
			true,
			2200,
		);
	}
	/** Show someone else's save in place when nothing here is unsaved. */
	async function refresh() {
		if (!state.loaded || !state.draft) return;
		refreshing = true;
		const version = generation;
		let again = false;
		try {
			const latest = parse(await readLatest());
			if (latest.output.id !== state.loaded?.output.id)
				throw new Error("The sheet binding changed");
			if (state.destroyed) return;
			pendingRevision = 0;
			if (latest.revision.revision <= basis) return;
			const content = await evaluate(latest.revision.content);
			if (state.destroyed) return;
			if (version !== generation || unsaved()) {
				// Edited meanwhile: the merge path takes it from here.
				pendingRevision = latest.revision.revision;
				again = true;
				return;
			}
			const before = state.draft;
			state.loaded = latest;
			basis = latest.revision.revision;
			adopt(content);
			arrive(before!, state.draft!);
			noticeReplaced(content, savedByAgent(latest.revision));
			q("h1").textContent = latest.output.title;
			land(before, savedByAgent(latest.revision));
			syncGrid();
			showLanded();
			external();
		} catch (error) {
			pendingRevision = 0;
			if (!state.destroyed && denied(error)) await unavailable(error);
		} finally {
			refreshing = false;
			if (again) external();
		}
	}
	/**
	 * Bring someone else's newer save into the unsaved sheet, without locking
	 * the grid. Only changes made on top of the version this editor loaded can
	 * merge here.
	 */
	async function mergeLatest(prefer?: OutputMergePreference) {
		if (
			!state.loaded ||
			!state.draft ||
			!state.dirty ||
			state.formulaDirty ||
			state.editing ||
			state.busy ||
			merging ||
			saving ||
			state.destroyed ||
			retainedConflict ||
			reviewing ||
			basis !== state.loaded.revision.revision
		)
			return;
		merging = true;
		const version = generation;
		let again = false;
		try {
			const latest = parse(await readLatest());
			if (state.destroyed) return;
			// Never retry in a loop: the next change notice or save tries again.
			pendingRevision = 0;
			if (latest.revision.revision <= basis) {
				choice = 0;
				return;
			}
			const [base, theirs] = await Promise.all([
				evaluate(state.loaded.revision.content),
				evaluate(latest.revision.content),
			]);
			if (state.destroyed) return;
			const stale = () => {
				if (version === generation) return false;
				pendingRevision = latest.revision.revision;
				again = true;
				return true;
			};
			if (stale()) return;
			// Where both changed one cell, this unsaved edit is the later one and
			// wins, without a question.
			const result = mergeOutputContent(base, state.draft, theirs, {
				prefer: prefer ?? "mine",
			});
			if (!result.ok) {
				choice = latest.revision.revision;
				return;
			}
			const merged = await evaluate(result.content as Content);
			if (state.destroyed || stale()) return;
			choice = 0;
			const before = state.draft;
			state.loaded = latest;
			basis = latest.revision.revision;
			adopt(merged);
			generation++;
			arrive(before!, state.draft!);
			noticeReplaced(theirs, savedByAgent(latest.revision));
			land(before, savedByAgent(latest.revision));
			syncGrid();
			showLanded();
			void retainDraft();
			scheduleSave(0);
		} catch (error) {
			pendingRevision = 0;
			if (state.destroyed) return;
			if (denied(error)) await unavailable(error);
			else {
				note(
					"Couldn't bring in the latest changes yet. Your work is still here.",
					true,
				);
				status.title = text(error);
			}
		} finally {
			merging = false;
			// Typing during the merge restarts it shortly, not in a tight loop.
			if (again) setTimeout(external, 300);
			else external();
		}
	}
	const sameCells = (a: Content, b: Content) =>
		JSON.stringify(
			a.workbook?.sheets.map((item) => ({
				...item,
				rows: item.rows.map((row) =>
					row.map((cell) =>
						cell && (cell.input || cell.format)
							? [cell.input, cell.format]
							: null,
					),
				),
			})),
		) ===
		JSON.stringify(
			b.workbook?.sheets.map((item) => ({
				...item,
				rows: item.rows.map((row) =>
					row.map((cell) =>
						cell && (cell.input || cell.format)
							? [cell.input, cell.format]
							: null,
					),
				),
			})),
		);
	async function load(discardDraft = false) {
		state.busy = true;
		generation++;
		clearTimeout(saveTimer);
		controls();
		restStatus();
		try {
			// Opening reads the whole sheet once; everything after is changes only.
			sync.forget();
			const result = sync.remember(parse(await readSheet()));
			if (state.destroyed) return;
			state.loaded = result;
			choice = 0;
			reviewing = false;
			let retained: RetainedDraft | null = null;
			if (canEdit) {
				if (discardDraft) await draftOperation("app.draft.clear", draftArgs());
				else
					retained = await draftOperation<RetainedDraft | null>(
						"app.draft.read",
						draftArgs(),
					);
			}
			if (state.destroyed) return;
			if (
				retained &&
				(retained.content?.kind !== "sheet" ||
					!Number.isInteger(retained.revision) ||
					retained.revision < 1)
			)
				throw new Error("The retained sheet draft is invalid");
			const [saved, kept] = await Promise.all([
				evaluate(result.revision.content),
				retained ? evaluate(retained.content) : undefined,
			]);
			if (state.destroyed) return;
			// A copy that already made it into the saved sheet needs no question.
			if (kept && sameCells(kept, saved)) {
				retained = null;
				void draftOperation("app.draft.clear", draftArgs()).catch(
					() => undefined,
				);
			}
			// Changes kept from an older revision merge into the newer saved
			// sheet cell by cell; a question is left only when the same cells
			// changed or that older revision is no longer stored.
			let combined: Content | undefined;
			if (retained && kept && retained.revision !== result.revision.revision) {
				const older = await olderSheet(retained.revision);
				const merged = older
					? mergeOutputContent(await evaluate(older), kept, saved)
					: undefined;
				if (state.destroyed) return;
				if (merged?.ok) combined = await evaluate(merged.content as Content);
				if (state.destroyed) return;
			}
			retainedConflict =
				retained && retained.revision !== result.revision.revision && !combined
					? retained
					: undefined;
			const matching =
				combined ?? (retained && !retainedConflict ? kept : undefined);
			state.draft = matching ?? saved;
			basis = result.revision.revision;
			state.available = true;
			fatal = saveError = "";
			state.dirty = !!matching;
			state.formulaDirty = false;
			saveDeadline = retryDelay = retryAt = 0;
			undo.length = redo.length = 0;
			arrived = [];
			q("h1").textContent = result.output.title;
			state.busy = false;
			controls();
			syncGrid();
			restStatus();
			if (state.dirty) {
				note("Restored your unsaved changes");
				scheduleSave();
			}
		} catch (error) {
			if (!state.destroyed) await unavailable(error);
		} finally {
			state.busy = false;
			controls();
			if (status.dataset.state === "loading") restStatus();
			external();
		}
	}
	/** Put the earlier, never-saved changes on screen so they can be judged. */
	async function review() {
		if (!retainedConflict || state.busy || !state.available) return;
		const retained = retainedConflict,
			outputId = state.loaded!.output.id;
		state.busy = true;
		controls();
		try {
			const result = parse(await readLatest());
			if (result.output.id !== outputId)
				throw new Error("The sheet binding changed");
			const content = await evaluate(retained.content);
			if (state.destroyed) return;
			state.loaded = result;
			state.draft = content;
			basis = retained.revision;
			retainedConflict = undefined;
			reviewing = true;
			state.dirty = true;
			generation++;
			state.busy = false;
			controls();
			syncGrid();
		} catch (error) {
			if (!state.destroyed) await unavailable(error);
		} finally {
			state.busy = false;
			controls();
			external();
		}
	}
	function keepReviewed() {
		if (!reviewing || !state.loaded) return;
		reviewing = false;
		basis = state.loaded.revision.revision;
		banner();
		void save(true);
	}

	// ---- Saving -----------------------------------------------------------------

	/** Save after a pause in editing, at the latest a few seconds after the first change. */
	function scheduleSave(pause = SAVE_PAUSE) {
		if (!canEdit || !state.available || state.destroyed) return;
		const now = Date.now();
		if (!saveDeadline) saveDeadline = now + SAVE_CAP;
		clearTimeout(saveTimer);
		saveTimer = setTimeout(
			() => void save(),
			Math.max(0, Math.min(pause, saveDeadline - now), retryAt - now),
		);
	}
	/**
	 * Save the sheet. One save runs at a time; changes made meanwhile go out
	 * with the next one. `now` is someone asking for it (Ctrl/⌘ S): it also
	 * takes the cell being typed and records an explicit revision.
	 */
	function save(now = false): Promise<void> {
		if (now) {
			ctx.commitCell();
			ctx.commitFormula();
			flash = true;
			retryAt = 0;
		}
		if (saving) {
			saveQueued = true;
			return saving;
		}
		if (!canSave() || reviewing || !state.dirty || choice > basis || merging) {
			if (!state.dirty) flash = false;
			return Promise.resolve();
		}
		saving = run().finally(() => {
			saving = undefined;
			after();
		});
		markSave();
		return saving;
	}
	let saveOutcome: "saved" | "failed" | "conflict" | "stopped" = "stopped";
	async function run() {
		clearTimeout(saveTimer);
		saveDeadline = 0;
		saveQueued = false;
		saveOutcome = "stopped";
		const version = generation;
		try {
			const content = await evaluate(structuredClone(state.draft!));
			const sentFrom = state.loaded?.revision.content;
			const result = parse(await sync.save(content, basis, readSheet, flash));
			rememberSaved(sentFrom, content);
			if (state.destroyed) {
				// The editor closed mid-save: leave the next visit a clean start, or
				// exactly what was still unsaved, on top of what was just saved.
				if (closing)
					await (
						version === closing.version && !closing.raw
							? bridge.call("app.draft.clear", draftArgs())
							: bridge.call("app.draft.write", {
									...draftArgs(),
									revision: result.revision.revision,
									content: closing.content,
								})
					).catch(() => undefined);
				return;
			}
			state.loaded = result;
			basis = result.revision.revision;
			saveOutcome = "saved";
			if (version === generation) {
				state.dirty = false;
				// The saved copy stays as stored: later saves compare against it,
				// and edits here change cells in place.
				adopt(structuredClone(result.revision.content));
				paintWindow();
				syncChrome();
				syncRetainedDraft();
			} else {
				// Changes made while saving stay on top of what the server kept. Its
				// answer can hold other people's saves that it merged in; without
				// them here, the next save would put the older cells back.
				const theirs = await evaluate(result.revision.content);
				if (!state.destroyed && state.draft) {
					const merged = mergeOutputContent(content, state.draft, theirs, {
						prefer: "mine",
					});
					if (merged.ok) {
						const before = state.draft;
						adopt(merged.content as Content);
						generation++;
						arrive(before, state.draft);
						noticeReplaced(theirs, savedByAgent(result.revision));
						land(before, savedByAgent(result.revision));
						scheduleCalculation();
						syncGrid();
						showLanded();
					}
				}
				void retainDraft();
			}
		} catch (error) {
			if (state.destroyed || !(await verifyAccess())) return;
			if (pendingRevision > basis) saveOutcome = "conflict";
			else {
				saveOutcome = "failed";
				lasting = lastingSaveFailure(error);
				saveError = lasting || text(error);
			}
		}
	}
	/** Report the save and line up whatever comes next. */
	function after() {
		if (state.destroyed || !state.available) return;
		if (saveOutcome === "saved") {
			saveError = lasting = "";
			retryDelay = retryAt = 0;
			if (!noting) restStatus();
			flash = false;
			if (state.dirty) scheduleSave(saveQueued ? 0 : SAVE_PAUSE);
		} else if (saveOutcome === "failed" && lasting) {
			// Sending the same sheet again cannot work: say why once and wait
			// for the next change.
			retryDelay = retryAt = 0;
			restStatus();
		} else if (saveOutcome === "failed") {
			retryDelay = Math.min(
				RETRY_CAP,
				retryDelay ? retryDelay * 2 : RETRY_FIRST,
			);
			retryAt = Date.now() + retryDelay;
			restStatus();
			scheduleSave(retryDelay);
		} else if (!noting) restStatus();
		markSave();
		// A conflict merges the newer version in, then saves again.
		external();
	}
	async function download(
		kind: "csv" | "xlsx" | "pdf",
		revisionHeader = false,
	) {
		if (!state.loaded || !state.available || state.busy) return;
		try {
			// Download what is on screen, not the version from a moment ago.
			ctx.commitCell();
			ctx.commitFormula();
			if (state.dirty) await save();
			if (!state.loaded) return;
			if (kind === "csv") {
				const result = await call<{
					title: string;
					revision: number;
					mimeType: string;
					text: string;
				}>("exportCsv");
				await bridge.call("app.download", {
					filename:
						(result.title || "Sheet").replace(/[\\/:*?"<>|]/g, "_") + ".csv",
					mimeType: result.mimeType,
					text: result.text,
				});
			} else
				await bridge.call("app.exportOutput", {
					slot,
					format: kind,
					...(revisionHeader ? { revisionHeader: true } : {}),
					expectedRevision: state.loaded.revision.revision,
				});
			if (state.dirty) note("Downloaded the last saved version.");
		} catch (error) {
			if (state.destroyed || !(await verifyAccess())) return;
			note("Couldn't download the sheet. " + text(error), true);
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
		for (const output of event.data.params.outputs)
			if (
				output.slot === slot &&
				(!state.loaded || output.outputId === state.loaded.output.id) &&
				Number.isInteger(output.revision) &&
				output.revision > 0
			)
				pendingRevision = Math.max(pendingRevision, output.revision);
		external();
	};
	/** Leaving the page: keep a safety copy and save what is finished. */
	const leaving = () => {
		if (!unsaved()) return;
		void retainDraft();
		if (state.dirty) {
			retryAt = 0;
			void save();
		}
	};
	const onVisibility = () => {
		if (document.visibilityState === "hidden") leaving();
	};
	const onOnline = () => {
		if (!noting) restStatus();
		else markSave();
		if (!state.dirty || lasting) return;
		retryAt = 0;
		void save();
	};
	const beforeUnload = (event: BeforeUnloadEvent) => {
		if (!unsaved()) return;
		leaving();
		event.preventDefault();
		event.returnValue = "";
	};
	const settled = () =>
		Promise.allSettled([saving, ...pendingDraftWrites, draftQueue]);
	async function connect() {
		window.addEventListener("message", onMessage);
		document.addEventListener("visibilitychange", onVisibility);
		window.addEventListener("pagehide", leaving);
		window.addEventListener("online", onOnline);
		window.addEventListener("offline", markSave);
		window.addEventListener("beforeunload", beforeUnload);
		try {
			const context = await bridge.call<{
				role: string;
				workspaceId: string;
				grants: { slot: string; operations: string[] }[];
				settings?: { slot?: string };
			}>("context");
			workspaceId = context.workspaceId;
			slot = context.settings?.slot ?? "";
			sync = createOutputSync<Content, Saved>(bridge, slot);
			state.visitor = context.role === "edit";
			canEdit =
				(context.role === "owner" ||
					context.role === "build" ||
					context.role === "edit") &&
				context.grants?.some(
					(grant) =>
						grant.slot === slot && grant.operations.includes("outputs.write"),
				) === true;
			await load();
			fitToolbar();
			if (state.available) measure();
		} catch (error) {
			fatal = text(error);
			restStatus();
			controls();
		}
	}
	function dispose(observer: ResizeObserver | undefined, mouseup: () => void) {
		if (state.destroyed) return settled();
		state.closeMenu?.();
		// Finished changes are saved on the way out; text still being typed is
		// kept as a draft for the next visit.
		if (editable() && unsaved()) {
			closing = {
				content: snapshotDraft(),
				raw: !!state.editing || state.formulaDirty,
				version: generation,
			};
			void retainDraft();
			if (state.dirty && !reviewing) {
				retryAt = 0;
				void save();
			}
		}
		state.destroyed = true;
		generation++;
		for (const timer of [
			calcTimer,
			retainTimer,
			saveTimer,
			statusTimer,
			litTimer,
			offerTimer,
		])
			clearTimeout(timer);
		input.stop();
		observer?.disconnect();
		document.removeEventListener("mouseup", mouseup);
		document.removeEventListener("visibilitychange", onVisibility);
		window.removeEventListener("message", onMessage);
		window.removeEventListener("pagehide", leaving);
		window.removeEventListener("online", onOnline);
		window.removeEventListener("offline", markSave);
		window.removeEventListener("beforeunload", beforeUnload);
		style.remove();
		return settled();
	}

	return {
		undo,
		redo,
		landed,
		editable,
		note,
		historyButtons,
		controls,
		retainSoon,
		syncRetainedDraft,
		ensure,
		edit,
		rangeWorkbook,
		workbook,
		history,
		undoLanded,
		external,
		save,
		download,
		connect,
		dispose,
	};
}

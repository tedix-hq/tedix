import type {
	OsWorkbook,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { mergeOutputContent } from "@tedix/api-contract/utils/output-merge";
import {
	buildOsWorkbookPivotRows,
	omittedPivotRows,
	refreshOsWorkbookPivots,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import {
	allowsSheetInput,
	SHEET_CHOICE_ERROR,
} from "@tedix/api-contract/utils/sheet-choice-lists";
import {
	createLandedChanges,
	watchForInput,
	LANDED_SHOWN_MS,
	LANDED_UNDO_MS,
} from "../lib/landed-changes";
import type { Content } from "./sheet-state";
import type { SheetSync } from "./sheet-sync-types";

/** How long someone else's change marks a tab out of view. */
const TOUCH_MS = 1500;
/** Undo steps kept per editor. */
const UNDO_DEPTH = 200;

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
export type Step = { content?: Content; seen: number; cells?: CellRecord[] };

export interface SheetLand {
	undo: Step[];
	redo: Step[];
	landed: ReturnType<typeof createLandedChanges<Content>>;
	input: ReturnType<typeof watchForInput>;
	showLanded(): void;
	resetHistory(): void;
	ensure(row: number, column: number): void;
	edit(change: () => void): void;
	rangeWorkbook(change: (workbook: OsWorkbook) => OsWorkbook): void;
	workbook(change: (workbook: OsWorkbook) => OsWorkbook): void;
	extendPivot(expectedRange: string): boolean;
	arrive(before: Content, after: Content): void;
	rebaseHistory(before: Content, after: Content): void;
	history(from: Step[], to: Step[]): void;
	land(before: Content, agent: boolean): void;
	undoLanded(): void;
}

/** The person's own edits and undo, and how others' saves land on screen. */
export function createSheetLand(s: SheetSync): SheetLand {
	const {
		state,
		sheet,
		bounds,
		pad,
		touched,
		paintWindow,
		markTabs,
		syncGrid,
		reveal,
	} = s.ctx;
	const undo: Step[] = [],
		redo: Step[] = [];
	// Others' changes since the oldest step, in order: the sheet before and after.
	let arrived: Array<{ before: Content; after: Content }> = [],
		arrivedFrom = 0;
	let touchTimer: ReturnType<typeof setTimeout> | undefined;

	// What someone else changed while the sheet was open here: the cells to
	// light up, by tab, the one to bring into view, and whether undoing an
	// agent's change is on offer.
	const landed = createLandedChanges<Content>(),
		input = watchForInput(window);
	let shown: { row: number; column: number } | undefined;
	/** Bring the first changed cell into view, once the grid shows the change. */
	const showLanded = () => {
		if (shown) reveal(shown);
		shown = undefined;
	};
	/** Forget every undo step and the changes from others kept for them. */
	function resetHistory() {
		undo.length = redo.length = 0;
		arrived = [];
	}
	/** Old undo coordinates now belong to someone else's entry. */
	function rebaseHistory(before: Content, after: Content) {
		resetHistory();
		const cells = changedCells(before, after);
		if (cells?.length === 0) return;
		undo.push(
			cells
				? { seen: arrivedFrom, cells }
				: { seen: arrivedFrom, content: before },
		);
	}

	function mark() {
		// The person's own edit is now the newest change.
		landed.clear();
		if (state.offering) {
			state.offering = false;
			s.banner();
		}
		s.generation++;
		state.dirty = true;
		s.markSave();
		s.retainSoon();
		s.scheduleSave();
	}
	const ensure = (row: number, column: number): void =>
		pad(sheet(), row, column);
	function edit(change: () => void, canEdit = s.editable) {
		if (!canEdit()) return;
		s.ctx.commitCell();
		s.ctx.commitFormula();
		const before = step();
		const lists = sheet().choiceLists;
		change();
		const current = sheet();
		if (lists?.length && current.choiceLists === lists) {
			const previous = before.content!.workbook!.sheets.find(
				(item) => item.id === current.id,
			);
			const invalid =
				previous &&
				lists.some(({ range }) => {
					for (
						let row = range.rowStart;
						row <= range.rowEnd && row < current.rows.length;
						row++
					) {
						const line = current.rows[row]!;
						for (
							let col = range.columnStart;
							col <= range.columnEnd && col < line.length;
							col++
						) {
							const input = line[col]?.input ?? "";
							if (
								input !== (previous.rows[row]?.[col]?.input ?? "") &&
								!allowsSheetInput(current, row, col, input)
							)
								return true;
						}
					}
					return false;
				});
			if (invalid) {
				state.draft = before.content!;
				syncGrid();
				s.note(SHEET_CHOICE_ERROR, true);
				return;
			}
		}
		before.cells = changedCells(before.content!, state.draft!);
		// A cell step needs only its cells, not the whole earlier copy.
		if (before.cells) delete before.content;
		undo.push(before);
		if (undo.length > UNDO_DEPTH) undo.shift();
		redo.length = 0;
		mark();
		syncGrid();
		s.scheduleCalculation();
		if (s.pendingRevision > s.basis) s.external();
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
	function extendPivot(expectedRange: string) {
		if (!s.canSave()) return false;
		const { id, pivot } = sheet();
		if (!pivot) return false;
		const workbook = state.draft!.workbook;
		const omitted = omittedPivotRows(workbook, pivot);
		if (!omitted || omitted.extendedRange !== expectedRange) return false;
		const updated = { ...pivot, sourceRange: expectedRange };
		if (!buildOsWorkbookPivotRows(workbook, updated)) return false;
		edit(() => {
			state.draft!.workbook = refreshOsWorkbookPivots({
				...workbook,
				sheets: workbook.sheets.map((tab) =>
					tab.id === id ? { ...tab, pivot: updated } : tab,
				),
			});
		}, s.canSave);
		return true;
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
		if (!s.editable()) return;
		s.ctx.commitCell();
		s.ctx.commitFormula();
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
			if (
				state.draft.workbook!.sheets.some(
					(item) => item.id === active && !item.hidden,
				)
			)
				state.draft.workbook!.activeSheetId = active;
		}
		mark();
		syncGrid();
		s.scheduleCalculation();
	}

	// ---- Other people's saves ---------------------------------------------------

	/**
	 * Light up the cells that differ from `before` on screen. Someone who is
	 * only watching is taken to the first of them. Only an agent's change opens
	 * another tab: a colleague's would put the next entry on the wrong one.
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
			if (item.hidden) continue;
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
		// A change to a tab out of view marks it for a moment.
		for (const id of found.keys()) if (id !== sheet().id) touched.add(id);
		markTabs();
		clearTimeout(touchTimer);
		touchTimer = setTimeout(() => {
			touched.clear();
			if (!state.destroyed && state.draft) markTabs();
		}, TOUCH_MS);
		clearTimeout(s.litTimer);
		s.litTimer = setTimeout(() => {
			state.lit = new Map();
			if (!state.destroyed && state.draft) paintWindow();
		}, LANDED_SHOWN_MS);
		if (!input.watching || s.unsaved()) return;
		const at = found.has(sheet().id)
			? [...found.get(sheet().id)!][0]!.split(":").map(Number)
			: [first.row, first.column];
		if (!found.has(sheet().id)) {
			if (!agent) return;
			state.tabBounds = undefined;
			state.draft!.workbook!.activeSheetId = first.id;
		}
		shown = { row: at[0]!, column: at[1]! };
	}
	/** Someone else's save replaced `before` on screen: show it, and offer undo for an agent's. */
	function land(before: Content, agent: boolean) {
		landed.add(before, structuredClone(state.draft!), agent);
		light(before, agent);
		state.offering = agent && s.canEdit;
		clearTimeout(s.offerTimer);
		if (state.offering)
			s.offerTimer = setTimeout(() => {
				state.offering = false;
				s.external();
			}, LANDED_UNDO_MS);
	}
	/**
	 * Take the agent's change set back out as an edit of the person's own: it
	 * saves as a new change and their own undo brings the agent's work back.
	 */
	function undoLanded() {
		if (!s.editable()) return;
		const before = state.draft!,
			content = landed.undo(structuredClone(before));
		if (!content) return;
		edit(() => s.adopt(content));
		light(before);
		paintWindow();
		s.note("Agent change undone.");
	}

	return {
		undo,
		redo,
		landed,
		input,
		showLanded,
		resetHistory,
		ensure,
		edit,
		rangeWorkbook,
		workbook,
		extendPivot,
		arrive,
		rebaseHistory,
		history,
		land,
		undoLanded,
	};
}

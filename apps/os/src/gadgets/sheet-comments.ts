import type { CellPlace } from "@tedix/api-contract/schemas/os-output-comments";
import type {
	OsWorkbook,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { cellPlaceAt, followCells } from "@tedix/api-contract/utils/cell-place";
import type { Bounds } from "../lib/sheet-grid";
import {
	createEditorComments,
	EDITOR_COMMENTS_CSS,
	type EditorCommentsState,
} from "./editor-comments";
import type { SheetState } from "./sheet-state";
import type { SheetClientBridge } from "./sheet-sync-types";

export const SHEET_COMMENTS_CSS = `
td.commented::after{content:"";position:absolute;top:0;right:0;z-index:1;border:5px solid;border-color:#d99a00 #d99a00 transparent transparent;pointer-events:none}
td.comment-on{background-image:linear-gradient(color-mix(in srgb,#f5b400 26%,transparent),color-mix(in srgb,#f5b400 26%,transparent))}
button.icon.sheet-comments-button{display:inline-flex;align-items:center;justify-content:center;gap:3px}${EDITOR_COMMENTS_CSS}`;

/** The cells being commented on, before their comment has an id. */
const NEW = "new";
/** Pixels from the corner of a commented cell that open its comments. */
const CORNER = 14;
/** How often a place that is older than the sheet is read again. */
const STALE_TRIES = 4;
const STALE_MS = 1_500;
const SETTLE_MS = 250;

type Known = { place: CellPlace; present: boolean };

interface SheetCommentsContext {
	state: SheetState;
	bridge: SheetClientBridge;
	table: HTMLTableElement;
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	note: (value: string, error?: boolean) => void;
	refreshAccessStatus: () => void;
	choose: (row: number, column: number, extend?: boolean) => void;
	switchTab: (id: string) => void;
	reveal: (point: { row: number; column: number }) => void;
	commit: () => void;
	save: () => Promise<unknown>;
	repaint: () => void;
	reason: (error: unknown, fallback: string) => string;
}

/**
 * Comments on cells. A comment belongs to cells of the saved sheet; on screen
 * it is drawn where those cells are after the edits made since.
 */
export function createSheetComments(ctx: SheetCommentsContext) {
	const { state, table } = ctx;
	// Where each comment is in the saved sheet this editor holds.
	const known = new Map<string, Known>();
	const adopted = new Map<string, number>();
	let saved: OsWorkbook | undefined;
	let shownNow = new Map<string, CellPlace>();
	let revealed = 0;
	let wanted: string | undefined;
	let tries = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let settling: ReturnType<typeof setTimeout> | undefined;
	let drawn = "";

	const comments = createEditorComments({
		call: (method, args) => ctx.bridge.call(method, args),
		className: "icon sheet-comments-button",
		say: ctx.note,
		reason: ctx.reason,
		receive: (next, first) => receive(next, first),
		start: () => void start(),
	});

	/** Brings the known places up to the saved sheet now held. */
	function followSaved() {
		const loaded = state.loaded?.revision;
		if (!loaded) return;
		const { workbook } = loaded.content;
		if (workbook !== saved) {
			for (const [id, { place, present }] of known) {
				const next = followCells(saved, workbook, present, place);
				known.set(
					id,
					next ? { place: next, present: true } : { place, present: false },
				);
			}
			saved = workbook;
			tries = 0;
		}
		let stale = false;
		for (const { id, cells, revision, present } of comments.state?.threads ??
			[]) {
			if (!cells || adopted.get(id) === revision) continue;
			if (revision === loaded.revision) {
				const place = { ...cells, first: {}, last: {} };
				const now = present && followCells(workbook, workbook, true, place);
				known.set(
					id,
					now
						? { place: now, present: true }
						: { place: known.get(id)?.place ?? place, present: false },
				);
				adopted.set(id, revision);
			} else if (!known.has(id) && revision < loaded.revision) stale = true;
		}
		if (stale && !timer && tries < STALE_TRIES)
			timer = setTimeout(
				() => {
					timer = undefined;
					comments.stale();
				},
				tries++ ? STALE_MS : 0,
			);
	}

	/** Works out where the comments are now, and redraws them if that changed. */
	function update() {
		const told = comments.state;
		const workbook = state.available ? state.draft?.workbook : undefined;
		if (!told || !workbook) return;
		const ids = new Set(told.threads.map(({ id }) => id));
		if (told.writing) ids.add(NEW);
		for (const id of known.keys())
			if (!ids.has(id)) {
				known.delete(id);
				adopted.delete(id);
			}
		followSaved();
		shownNow = new Map();
		for (const [id, { place, present }] of known) {
			const now = followCells(saved, workbook, present, place);
			if (now) shownNow.set(id, now);
		}
		const tab = new Map(workbook.sheets.map(({ id }, index) => [id, index]));
		const column = (place: CellPlace) =>
			workbook.sheets[tab.get(place.sheetId)!]!.columns.findIndex(
				({ id }) => id === place.firstColumnId,
			);
		comments.report(
			[...shownNow]
				.filter(([id]) => id !== NEW)
				.sort(
					([, a], [, b]) =>
						tab.get(a.sheetId)! - tab.get(b.sheetId)! ||
						a.firstRow - b.firstRow ||
						column(a) - column(b),
				)
				.map(([id, { sheetName, range, text }]) => ({
					id,
					label: `${sheetName} · ${range}`,
					text,
				})),
		);
		const active = told.active ?? (told.writing ? NEW : null);
		const here = ctx.sheet();
		const marked = new Set(comments.shown().map(({ id }) => id));
		if (told.writing) marked.add(NEW);
		state.commented = [...shownNow].flatMap(([id, place]) => {
			if (!marked.has(id) || place.sheetId !== here.id) return [];
			const at = (columnId: string) =>
				here.columns.findIndex((item) => item.id === columnId);
			return [
				{
					id,
					on: id === active,
					rowStart: place.firstRow,
					rowEnd: place.lastRow,
					columnStart: at(place.firstColumnId),
					columnEnd: at(place.lastColumnId),
				},
			];
		});
		const now = JSON.stringify(state.commented);
		if (now !== drawn) {
			drawn = now;
			ctx.repaint();
		}
		if (wanted) reveal(wanted);
	}

	function reveal(id: string) {
		const place = shownNow.get(id);
		if (!place) return;
		wanted = undefined;
		if (ctx.sheet().id !== place.sheetId) ctx.switchTab(place.sheetId);
		const columns = ctx.sheet().columns;
		const from = columns.findIndex((item) => item.id === place.firstColumnId);
		const to = columns.findIndex((item) => item.id === place.lastColumnId);
		const { row, column } = state.selection.focus;
		// A click on the commented cell is already where it should be.
		if (
			row < place.firstRow ||
			row > place.lastRow ||
			column < from ||
			column > to
		) {
			ctx.choose(place.lastRow, to);
			ctx.choose(place.firstRow, from);
			if (place.lastRow > place.firstRow || to > from)
				ctx.choose(place.lastRow, to, true);
		}
		const show = () => ctx.reveal({ row: place.firstRow, column: from });
		show();
		// Opening the comments makes a narrow sheet shorter a moment later.
		clearTimeout(settling);
		settling = setTimeout(() => {
			if (!state.destroyed && ctx.sheet().id === place.sheetId) show();
		}, SETTLE_MS);
	}

	function receive(next: EditorCommentsState, first: boolean) {
		ctx.refreshAccessStatus();
		if (first) document.querySelector(".bar-end")?.prepend(comments.toggle);
		if (next.reveal !== revealed) {
			revealed = next.reveal;
			wanted = next.active ?? (next.writing ? NEW : undefined);
		}
		update();
	}

	/** Comment on the selected cells. */
	async function start() {
		if (!comments.state?.canComment || !state.draft) return;
		const chosen = ctx.bounds();
		const target = ctx.sheet();
		if (!target.columns[chosen.columnStart])
			return ctx.note("Choose a cell that is part of the sheet.");
		ctx.commit();
		// Others must be able to see the cells the comment is about.
		if (state.dirty) await ctx.save();
		if (state.destroyed || !state.loaded) return;
		if (state.dirty)
			return ctx.note("Comment once your changes are saved.", true);
		const { revision, content } = state.loaded.revision;
		const sheet = content.workbook.sheets.find(({ id }) => id === target.id);
		if (!sheet?.columns[chosen.columnStart])
			return ctx.note("Choose a cell that is part of the sheet.");
		const place = cellPlaceAt(
			sheet,
			{ from: chosen.rowStart, to: chosen.rowEnd },
			{
				from: chosen.columnStart,
				to: Math.min(chosen.columnEnd, sheet.columns.length - 1),
			},
		);
		followSaved();
		known.set(NEW, { place, present: true });
		comments.begin({
			cells: { sheet: sheet.id, range: place.range, revision },
			label: `${sheet.name} · ${place.range}`,
			text: place.text,
		});
	}

	const threadAt = (row: number, column: number) =>
		state.commented.find(
			(mark) =>
				mark.id !== NEW &&
				row >= mark.rowStart &&
				row <= mark.rowEnd &&
				column >= mark.columnStart &&
				column <= mark.columnEnd,
		)?.id;
	const click = (event: MouseEvent) => {
		const td = (event.target as Element).closest<HTMLElement>("td.commented");
		if (!td || state.editing || event.shiftKey) return;
		const box = td.getBoundingClientRect();
		const corner =
			event.clientX > box.right - CORNER && event.clientY < box.top + CORNER;
		// Beside open comments, any click on commented cells shows theirs.
		if (!corner && !comments.state?.open) return;
		const id = threadAt(Number(td.dataset.row), Number(td.dataset.column));
		if (id) comments.focus(id);
	};
	table.addEventListener("click", click);

	return {
		ready: comments.ready,
		update,
		start: () => void start(),
		get available() {
			return comments.state?.canComment === true;
		},
		/** The comment on the cell the person is on, if there is one. */
		here: () => {
			const { row, column } = state.selection.focus;
			const id = threadAt(row, column);
			return id && (() => comments.focus(id));
		},
		stop() {
			clearTimeout(timer);
			clearTimeout(settling);
			table.removeEventListener("click", click);
			comments.stop();
		},
	};
}

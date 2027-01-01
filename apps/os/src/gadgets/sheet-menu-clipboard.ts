import {
	OS_SHEET_MAX_COLUMNS as MAX_COLUMNS,
	OS_SHEET_MAX_ROWS as MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import { formatComputedWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { copyBounds, parseClipboardTable } from "../lib/sheet-grid";
import {
	offsetFormula,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { slideSheetValues } from "@tedix/api-contract/utils/slide-sheet-values";
import {
	setSheetClipboard,
	writeSheetClipboard,
} from "./office-sheet-clipboard";
import { typedCell } from "@tedix/api-contract/utils/typed-amount";
import { choicesAt } from "@tedix/api-contract/utils/sheet-choice-lists";
import type { MenusContext } from "./sheet-menu-context";

export function bindSheetClipboard(ctx: MenusContext) {
	const { state, bridge, grid, sheet, bounds, put, clear } = ctx;

	function paste(value: string) {
		if (!ctx.editable()) return;
		ctx.commitCell();
		const cells = parseClipboardTable(value),
			{ rowStart, columnStart } = bounds(),
			internal = state.copied?.data.tsv === value ? state.copied : undefined;
		const width = Math.max(...cells.map((row) => row.length));
		const rows: number[] = [];
		for (
			let row = rowStart;
			row < MAX_ROWS && rows.length < cells.length;
			row++
		)
			if (!state.hiddenRows.has(row)) rows.push(row);
		if (
			rowStart + cells.length > MAX_ROWS ||
			columnStart + width > MAX_COLUMNS
		) {
			ctx.note(
				`Paste exceeds the ${bridge.format.count(MAX_ROWS)} row × ${bridge.format.count(MAX_COLUMNS)} column sheet limit.`,
				true,
			);
			return;
		}
		if (rows.length < cells.length) {
			ctx.note(
				"There aren’t enough visible rows to paste. Show more rows and try again.",
				true,
			);
			return;
		}
		if (cells.some((row) => row.some((item) => item.length > 8192))) {
			ctx.note("A pasted cell exceeds 8192 characters.", true);
			return;
		}
		ctx.edit(() => {
			for (const [row, cellsInRow] of cells.entries())
				for (const [col, input] of cellsInRow.entries()) {
					const source = internal?.data.cells[row]?.[col];
					const at = [rows[row]!, columnStart + col] as const;
					const typed =
						source || choicesAt(sheet(), ...at)
							? undefined
							: typedCell(
									input,
									sheet().rows[at[0]]?.[at[1]]?.format,
									state.numberContext,
								);
					put(
						...at,
						source
							? internal?.cut
								? source.input
								: offsetFormula(
										source.input,
										at[0] - internal!.data.rows[row]!,
										columnStart - internal!.column,
									)
							: (typed?.input ?? input),
						source ? source.format : typed?.format,
					);
					if (source && !source.format)
						delete sheet().rows[at[0]]![at[1]]!.format;
				}
			state.selection = {
				anchor: { row: rows[0]!, column: columnStart },
				focus: {
					row: rows.at(-1)!,
					column: columnStart + width - 1,
				},
			};
		});
	}
	function copySelection(cut = false) {
		const b = bounds(),
			data = copyBounds(
				sheet(),
				b,
				formatComputedWorkbookNumber,
				state.hiddenRows,
			);
		state.copied = { data, column: b.columnStart, cut };
		return data.tsv;
	}
	function selectionLink() {
		if (!state.loaded || !state.draft) return undefined;
		const tab = sheet();
		const b = bounds();
		// A linked table would bring back the rows that are hidden here.
		for (let row = b.rowStart; row <= b.rowEnd; row++)
			if (state.hiddenRows.has(row)) return undefined;
		const source = {
			kind: "table" as const,
			outputId: state.loaded.output.id,
			sheetId: tab.id,
			range: workbookRangeText(b),
		};
		const values = slideSheetValues(state.draft.workbook, tab, source);
		return values ? { source, values } : undefined;
	}
	grid.addEventListener("copy", (event) => {
		if (state.editing || !state.draft) return;
		if (event.clipboardData)
			setSheetClipboard(event.clipboardData, copySelection(), selectionLink());
		event.preventDefault();
	});
	grid.addEventListener("cut", (event) => {
		if (state.editing || !ctx.editable()) return;
		event.clipboardData?.setData("text/plain", copySelection(true));
		event.preventDefault();
		clear();
	});
	grid.addEventListener("paste", (event) => {
		if (state.editing) return;
		event.preventDefault();
		paste(event.clipboardData?.getData("text/plain") ?? "");
	});
	/** Copy, cut and paste from a menu, where no clipboard event is at hand. */
	function menuCopy(cut = false) {
		if (!state.draft || (cut && !ctx.editable())) return;
		const value = copySelection(cut);
		void writeSheetClipboard(value, cut ? undefined : selectionLink()).catch(
			() => ctx.note("Use Ctrl/⌘ C to copy the range.", true),
		);
		if (cut) clear();
	}
	async function menuPaste() {
		let value: string | undefined;
		try {
			value = await navigator.clipboard.readText();
		} catch {
			value = state.copied?.data.tsv;
		}
		if (value) paste(value);
		else
			ctx.note(
				matchMedia("(pointer:coarse)").matches
					? "Tap the cell twice, then hold it and choose Paste."
					: "Press Ctrl/⌘ V to paste.",
				false,
				8000,
			);
	}

	return { menuCopy, menuPaste, paste };
}

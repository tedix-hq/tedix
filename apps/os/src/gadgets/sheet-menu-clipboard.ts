import {
	OS_SHEET_MAX_COLUMNS as MAX_COLUMNS,
	OS_SHEET_MAX_ROWS as MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import { formatComputedWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { copyBounds, parseClipboardTable } from "../lib/sheet-grid";
import { offsetFormula } from "@tedix/api-contract/utils/os-workbook-pivot";
import type { MenusContext } from "./sheet-menu-context";

export function bindSheetClipboard(ctx: MenusContext) {
	const { state, bridge, grid, sheet, bounds, put, clear } = ctx;

	function paste(value: string) {
		if (!ctx.editable()) return;
		ctx.commitCell();
		const cells = parseClipboardTable(value),
			origin = state.selection.focus,
			internal = state.copied?.data.tsv === value ? state.copied : undefined;
		const width = Math.max(...cells.map((row) => row.length));
		if (
			origin.row + cells.length > MAX_ROWS ||
			origin.column + width > MAX_COLUMNS
		) {
			ctx.note(
				`Paste exceeds the ${bridge.format.count(MAX_ROWS)} row × ${bridge.format.count(MAX_COLUMNS)} column sheet limit.`,
				true,
			);
			return;
		}
		if (cells.some((row) => row.some((item) => item.length > 8192))) {
			ctx.note("A pasted cell exceeds 8192 characters.", true);
			return;
		}
		ctx.edit(() => {
			for (let row = 0; row < cells.length; row++)
				for (let col = 0; col < cells[row]!.length; col++) {
					const source = internal?.data.cells[row]?.[col];
					put(
						origin.row + row,
						origin.column + col,
						source
							? internal?.cut
								? source.input
								: offsetFormula(
										source.input,
										origin.row - internal!.row,
										origin.column - internal!.column,
									)
							: cells[row]![col]!,
						source?.format,
					);
					if (source && !source.format)
						delete sheet().rows[origin.row + row]![origin.column + col]!.format;
				}
			state.selection = {
				anchor: { ...origin },
				focus: {
					row: origin.row + cells.length - 1,
					column: origin.column + width - 1,
				},
			};
		});
	}
	function copySelection(cut = false) {
		const b = bounds(),
			data = copyBounds(sheet(), b, formatComputedWorkbookNumber);
		state.copied = { data, row: b.rowStart, column: b.columnStart, cut };
		return data.tsv;
	}
	grid.addEventListener("copy", (event) => {
		if (state.editing || !state.draft) return;
		event.clipboardData?.setData("text/plain", copySelection());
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
		void navigator.clipboard?.writeText(value).catch(() => undefined);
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
		else ctx.note("Press Ctrl/⌘ V to paste.");
	}

	return { menuCopy, menuPaste };
}

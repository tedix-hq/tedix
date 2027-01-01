import type {
	OsWorkbook,
	OsWorkbookCellFormat,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import type { Bounds } from "../lib/sheet-grid";
import type { SheetState } from "./sheet-state";
import type { SheetClientBridge } from "./sheet-sync-types";

export interface MenusContext {
	state: Pick<
		SheetState,
		| "draft"
		| "numberContext"
		| "loaded"
		| "historyAvailable"
		| "visitor"
		| "available"
		| "selection"
		| "tabBounds"
		| "editing"
		| "copied"
		| "hiddenRows"
		| "myQueries"
		| "myRows"
		| "headCells"
		| "closeMenu"
	>;
	root: HTMLElement;
	bridge: SheetClientBridge;
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	grid: HTMLElement;
	table: HTMLTableElement;
	toolbar: HTMLElement;
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	editable: () => boolean;
	note: (value: string, error?: boolean, time?: number) => void;
	blankColumn: (index: number) => { id: string; label: string; width: number };
	ensure: (row: number, column: number) => void;
	edit: (change: () => void) => void;
	workbook: (change: (workbook: OsWorkbook) => OsWorkbook) => void;
	put: (
		row: number,
		column: number,
		input: string,
		format?: OsWorkbookCellFormat,
	) => void;
	rowHeight: (s: OsWorkbookSheet, row: number) => number;
	columnWidth: (s: OsWorkbookSheet, column: number) => number;
	selectColumn: (column: number, extend?: boolean) => void;
	selectRow: (row: number, extend?: boolean) => void;
	renameColumn: (column: number) => void;
	choose: (row: number, column: number, extend?: boolean) => void;
	commitCell: () => void;
	commitFormula: () => void;
	clear: () => void;
	openFind: () => void;
	openReplace: () => void;
	comments: {
		readonly available: boolean;
		start: () => void;
		here: () => (() => void) | undefined | "";
	};
	toggleFilter: () => void;
	openMyFilter: () => void;
	download: (
		kind: "csv" | "xlsx" | "pdf",
		options?: { revisionHeader?: boolean; includeComments?: boolean },
	) => Promise<void>;
}

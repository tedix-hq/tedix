import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { WorkbookNumberContext } from "@tedix/api-contract/utils/workbook-number-format";
import type { Bounds, CopiedCells, Selection } from "../lib/sheet-grid";
import type { MyFilterRows } from "../lib/sheet-my-filter";

export type Content = Extract<OsOutputContent, { kind: "sheet" }>;
export type Saved = {
	output: { id: string; title: string; workspaceId: string; kind: string };
	revision: { revision: number; content: Content; savedByName?: string | null };
};

export interface SheetState {
	loaded: Saved | undefined;
	draft: Content | undefined;
	readonly numberContext: WorkbookNumberContext;
	visitor: boolean;
	historyAvailable: boolean;
	busy: boolean;
	dirty: boolean;
	available: boolean;
	destroyed: boolean;
	selection: Selection;
	editing: HTMLInputElement | undefined;
	tabBounds: Bounds | undefined;
	tabStartColumn?: number;
	formulaDirty: boolean;
	copied: { data: CopiedCells; column: number; cut?: boolean } | undefined;
	lit: Map<string, Set<string>>;
	offering: boolean;
	tabsShown: string;
	headCells: HTMLTableCellElement[];
	slots: Map<number, number>;
	hiddenRows: Set<number>;
	/** Text each sheet is narrowed to in this window; never saved or shared. */
	myQueries: Map<string, string>;
	/** What that text hides on the open sheet. */
	myRows: MyFilterRows;
	picking:
		| {
				input: HTMLInputElement;
				start: number;
				anchor: { row: number; column: number };
				end: number;
		  }
		| undefined;
	closeMenu: (() => void) | undefined;
	findHits: Set<string>;
	findCurrent: string;
	commented: (Bounds & { id: string; on: boolean })[];
}

export function createSheetState(
	personalLocale: () => string | undefined,
): SheetState {
	return {
		loaded: undefined,
		draft: undefined,
		get numberContext() {
			const workbook = this.draft?.workbook;
			return {
				locale: workbook?.locale ?? personalLocale(),
				currency: workbook?.currency,
			};
		},
		// Invited through a link to edit: that page cannot build an Excel file.
		visitor: false,
		historyAvailable: false,
		// Only the first load and an explicit reload block the grid.
		busy: false,
		dirty: false,
		available: false,
		destroyed: false,
		selection: {
			anchor: { row: 0, column: 0 },
			focus: { row: 0, column: 0 },
		},
		editing: undefined,
		tabBounds: undefined,
		formulaDirty: false,
		copied: undefined,
		lit: new Map(),
		offering: false,
		tabsShown: "",
		// Indexed by column; a column outside the drawn window has no entry.
		headCells: [],
		slots: new Map(),
		hiddenRows: new Set(),
		myQueries: new Map(),
		myRows: { hidden: new Set(), total: 0 },
		picking: undefined,
		closeMenu: undefined,
		// Cells on the sheet in view that match, and the current one, for their tint.
		findHits: new Set(),
		findCurrent: "",
		// Cells on the sheet in view with a comment.
		commented: [],
	};
}

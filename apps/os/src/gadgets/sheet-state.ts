import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { Bounds, CopiedCells, Selection } from "../lib/sheet-grid";

export type Content = Extract<OsOutputContent, { kind: "sheet" }>;
export type Saved = {
	output: { id: string; title: string; workspaceId: string; kind: string };
	revision: { revision: number; content: Content };
};

export interface SheetState {
	loaded: Saved | undefined;
	draft: Content | undefined;
	visitor: boolean;
	busy: boolean;
	dirty: boolean;
	available: boolean;
	destroyed: boolean;
	selection: Selection;
	editing: HTMLInputElement | undefined;
	tabBounds: Bounds | undefined;
	formulaDirty: boolean;
	copied:
		| { data: CopiedCells; row: number; column: number; cut?: boolean }
		| undefined;
	lit: Map<string, Set<string>>;
	offering: boolean;
	tabsShown: string;
	headCells: HTMLTableCellElement[];
	slots: Map<number, number>;
	hiddenRows: Set<number>;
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
}

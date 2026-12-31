import { workbookCellLink } from "@tedix/api-contract/utils/workbook-links";
import { sortRange } from "../lib/workbook-sort-fill";
import type { bindSheetClipboard } from "./sheet-menu-clipboard";
import type { MenusContext } from "./sheet-menu-context";
import type { MenuItem } from "./sheet-menu-popover";

const SHORTCUTS: [string, string][] = [
	["Arrows", "Move; hold Shift to select a range"],
	["Ctrl/⌘ Arrows", "Jump to the edge of the data"],
	["F2 or typing", "Edit the cell; Escape cancels"],
	["Alt/⌥+Down", "Open the cell’s list of choices; Escape closes it"],
	["Tab / Shift+Tab", "Leave the grid when not editing a cell"],
	["Tab / Shift+Tab while editing", "Save and move right or left"],
	[
		"Enter / Shift+Enter",
		"Move down or up, returning to the starting column after Tab",
	],
	["Shift+Space / Ctrl+Space", "Select the row or column"],
	[
		"3:3 or C:C",
		"Type in Cell or range and press Enter to select a row or column",
	],
	["Ctrl/⌘ C, X, V", "Copy, cut and paste"],
	["Ctrl/⌘ Z, Shift Z", "Undo and redo"],
	["Ctrl/⌘ B, I, U", "Bold, italic and underline"],
	["Ctrl/⌘ D, R", "Fill down and fill right"],
	["Drag the corner square", "Fill the selection down or right"],
	["Ctrl/⌘ F", "Find in the sheet; Enter for the next match"],
	[
		"While writing a formula",
		"Pick a function with ↑ ↓ and Enter; click or drag over cells to add them",
	],
	["Ctrl/⌘ Shift L", "Lock a reference: A1 → $A$1 → A$1 → $A1"],
	["Double-click a column edge", "Fit the column to its contents"],
	["Delete", "Clear the selected cells"],
	["Ctrl/⌘ Alt/⌥ M", "Comment on the selected cells"],
	["Ctrl/⌘ S", "Save now (changes also save on their own)"],
	["Right-click", "More actions for cells, headings and tabs"],
];

const FIRST = new Set(["sum", "sort-asc", "sort-desc", "add-chart"]);

export function renderSheetShortcuts(panel: HTMLElement) {
	panel.classList.add("keys");
	const title = document.createElement("h2"),
		list = document.createElement("dl");
	title.textContent = "Keyboard shortcuts";
	for (const [keys, what] of SHORTCUTS) {
		const term = document.createElement("dt"),
			detail = document.createElement("dd");
		term.textContent = keys;
		detail.textContent = what;
		list.append(term, detail);
	}
	panel.append(title, list);
}

export function createSheetMenuDefinitions(
	ctx: MenusContext,
	structure: (action: string) => void,
	{ menuCopy, menuPaste }: ReturnType<typeof bindSheetClipboard>,
	openColorRules: () => void,
) {
	const { state, toolbar, sheet, bounds, clear } = ctx;
	const act = (
		label: string,
		action: string,
		extra: Partial<Exclude<MenuItem, "-">> = {},
	): MenuItem => ({
		label,
		action,
		run: () => structure(action),
		disabled: !ctx.editable(),
		...extra,
	});
	const clipboardItems = (): MenuItem[] => [
		{
			label: "Cut",
			action: "cut",
			run: () => menuCopy(true),
			disabled: !ctx.editable(),
		},
		{ label: "Copy", action: "copy", run: () => menuCopy() },
		{
			label: "Paste",
			action: "paste",
			run: () => void menuPaste(),
			disabled: !ctx.editable(),
		},
	];
	const clearItem = (): MenuItem => ({
		label: "Clear cells",
		action: "clear",
		run: clear,
		disabled: !ctx.editable(),
	});
	const choiceItems = (): MenuItem[] => [
		act("List of choices…", "choice-list"),
		...(sheet().choiceLists?.length
			? [act("Remove list of choices", "choice-list-remove")]
			: []),
	];
	const linkItems = (): MenuItem[] => {
		const { row, column } = state.selection.focus;
		return workbookCellLink(sheet().rows[row]?.[column])
			? [act("Change link…", "set-link"), act("Remove link", "remove-link")]
			: [act("Add link…", "set-link")];
	};
	const commentItems = (): MenuItem[] => {
		const show = ctx.comments.here();
		return [
			...(show
				? [{ label: "Show comment", action: "show-comment", run: show }]
				: []),
			...(ctx.comments.available
				? [{ label: "Comment", action: "comment", run: ctx.comments.start }]
				: []),
		];
	};
	const colorRulesItem = (): MenuItem => ({
		label: "Color cells by value…",
		action: "color-rules",
		run: openColorRules,
		disabled: !ctx.editable(),
	});
	const rowItems = (): MenuItem[] => [
		act("Insert rows above", "insert-row"),
		act("Hide selected rows", "hide-row"),
		...(sheet().hiddenRows?.length
			? [act("Show all hidden rows", "show-row")]
			: []),
		act("Delete selected rows", "delete-row", { danger: true }),
	];
	const columnItems = (): MenuItem[] => [
		act("Insert columns before", "insert-column"),
		act("Hide selected columns", "hide-column"),
		...(sheet().hiddenColumns?.length
			? [act("Show all hidden columns", "show-column")]
			: []),
		act("Delete selected columns", "delete-column", { danger: true }),
	];
	const sheetItems = (): MenuItem[] => [
		act("Rename sheet", "rename-sheet"),
		act("Duplicate sheet", "duplicate-sheet"),
		act("Move sheet left", "move-left"),
		act("Move sheet right", "move-right"),
		act("Hide sheet", "hide-sheet"),
		...(state.draft?.workbook?.sheets
			.filter((sheet) => sheet.hidden)
			.map((sheet) => act(`Show ${sheet.name}`, `show-sheet:${sheet.id}`)) ??
			[]),
		act("Delete sheet", "delete-sheet", { danger: true }),
	];
	const sortItems = (): MenuItem[] =>
		(
			[
				["Sort A to Z", "ascending"],
				["Sort Z to A", "descending"],
			] as const
		).map(([label, direction]) => ({
			label,
			action: "sort-" + direction,
			disabled: !ctx.editable(),
			run: () =>
				ctx.workbook((w) =>
					sortRange(w, sheet().id, bounds(), bounds().columnStart, direction),
				),
		}));
	/** Tools the toolbar had no room for stay reachable from More actions. */
	const overflowItems = (): MenuItem[] =>
		[...toolbar.querySelectorAll<HTMLButtonElement>("button[title]")]
			.filter((button) => button.getClientRects().length === 0)
			// What people look for most comes before alignment and decimals.
			.sort((a, b) => Number(FIRST.has(b.id)) - Number(FIRST.has(a.id)))
			.map((button) => ({
				label: button.title.replace(/ \(.*\)$/, ""),
				action: "tool-" + (button.id || button.dataset.format || button.title),
				disabled: button.disabled,
				run: () => button.click(),
			}));

	const more = (
		openFormatting: () => void,
		openShortcuts: () => void,
	): MenuItem[] => [
		...(ctx.q("#font-size").getClientRects().length === 0
			? [
					{
						label: "Formatting options",
						action: "format-options",
						run: openFormatting,
						disabled: !ctx.editable(),
					},
				]
			: []),
		...overflowItems(),
		...linkItems(),
		"-",
		{
			label: "Find and replace",
			action: "find-and-replace",
			run: () => ctx.openReplace(),
			disabled: !ctx.editable(),
		},
		"-",
		...rowItems(),
		...columnItems(),
		"-",
		act("Rename column", "rename-column"),
		act("Row height", "row-height"),
		act("Column width", "column-width"),
		"-",
		act("Freeze up to the selection", "freeze"),
		act("Unfreeze", "unfreeze"),
		"-",
		sheet().filter
			? act("Remove filter", "filter-remove")
			: act("Create a filter", "filter-create"),
		colorRulesItem(),
		...choiceItems(),
		"-",
		act("Add sheet", "add-sheet"),
		...sheetItems(),
		...(ctx.q("#help").getClientRects().length === 0
			? [
					"-" as const,
					{
						label: "Keyboard shortcuts",
						action: "shortcuts",
						run: openShortcuts,
					},
				]
			: []),
	];
	const download = (): MenuItem[] => [
		{ label: "CSV file", action: "csv", run: () => void ctx.download("csv") },
		...(state.visitor
			? []
			: [
					{
						label: "Excel file",
						action: "xlsx",
						run: () => void ctx.download("xlsx"),
					},
					{
						label: "Excel with comments",
						action: "xlsx-comments",
						run: () => void ctx.download("xlsx", { includeComments: true }),
					},
					{
						label: "PDF",
						action: "pdf",
						run: () => void ctx.download("pdf"),
					},
					{
						label: "PDF with title and revision",
						action: "pdf-revision",
						run: () => void ctx.download("pdf", { revisionHeader: true }),
					},
				]),
	];
	const cell = (): MenuItem[] => [
		...clipboardItems(),
		...linkItems(),
		...commentItems(),
		"-",
		...rowItems(),
		...columnItems(),
		"-",
		colorRulesItem(),
		...choiceItems(),
		clearItem(),
	];
	const row = (): MenuItem[] => [
		...clipboardItems(),
		...commentItems(),
		"-",
		...rowItems(),
		act("Row height", "row-height"),
		act("Freeze up to the selection", "freeze"),
		"-",
		...choiceItems(),
		clearItem(),
	];
	const column = (): MenuItem[] => [
		...clipboardItems(),
		...commentItems(),
		"-",
		...columnItems(),
		act("Rename column", "rename-column"),
		act("Column width", "column-width"),
		act("Freeze up to the selection", "freeze"),
		"-",
		...sortItems(),
		"-",
		...choiceItems(),
		clearItem(),
	];

	return { act, more, download, cell, row, column };
}

import { SHEET_RECOVERY_MAX_CELLS } from "@tedix/api-contract/utils/os-output-limits";
import { germanCopy } from "@/shared/os-copy-de";
import { workbookCellLink } from "@tedix/api-contract/utils/workbook-links";
import { checkColumnDate } from "@tedix/api-contract/utils/workbook-dates";
import { filteredRows } from "@tedix/api-contract/utils/workbook-filter";
import { openSheetCleanup } from "./sheet-cleanup";
import { openMonthlySheets } from "./sheet-monthly";
import { openSheetYearCopy } from "./sheet-year-copy";
import type { bindSheetClipboard } from "./sheet-menu-clipboard";
import type { MenusContext } from "./sheet-menu-context";
import type { MenuAction, MenuItem } from "./sheet-menu-popover";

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

export const sharedFilterActionLabel = (active: boolean) =>
	active
		? germanCopy("Remove shared filter", "Gemeinsamen Filter entfernen")
		: germanCopy("Create a shared filter", "Gemeinsamen Filter erstellen");

const section = (heading: string, items: MenuItem[]): MenuItem[] =>
	items.length ? [{ heading }, ...items] : [];

export function renderSheetShortcuts(panel: HTMLElement) {
	panel.classList.add("keys");
	const title = document.createElement("h2"),
		list = document.createElement("dl");
	title.textContent = germanCopy("Keyboard shortcuts", "Tastenkürzel");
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
	sourceItems: () => MenuItem[],
) {
	const { state, toolbar, sheet, clear } = ctx;
	const act = (
		label: string,
		action: string,
		extra: Partial<MenuAction> = {},
	): MenuAction => ({
		label,
		action,
		run: () => structure(action),
		disabled: !ctx.editable(),
		...extra,
	});
	const clipboardItems = (): MenuItem[] => [
		{
			label: germanCopy("Cut", "Ausschneiden"),
			action: "cut",
			run: () => menuCopy(true),
			disabled: !ctx.editable(),
		},
		{
			label: germanCopy("Copy", "Kopieren"),
			action: "copy",
			run: () => menuCopy(),
		},
		{
			label: germanCopy("Paste", "Einfügen"),
			action: "paste",
			run: () => void menuPaste(),
			disabled: !ctx.editable(),
		},
	];
	const historyItems = (): MenuItem[] => {
		if (!state.historyAvailable || !state.available) return [];
		const bounds = ctx.bounds();
		const size =
			(bounds.rowEnd - bounds.rowStart + 1) *
			(bounds.columnEnd - bounds.columnStart + 1);
		const single = size === 1;
		return [
			{
				label: single
					? germanCopy("Cell history", "Zellverlauf")
					: germanCopy("Range history", "Bereichsverlauf"),
				action: single ? "cell-history" : "range-history",
				run: () => {
					if (size > SHEET_RECOVERY_MAX_CELLS) {
						ctx.note(
							`Select up to ${SHEET_RECOVERY_MAX_CELLS} cells to view range history.`,
							true,
						);
						return;
					}
					const details = single
						? { row: bounds.rowStart, column: bounds.columnStart }
						: bounds;
					void ctx.bridge
						.call(single ? "sheet.openCellHistory" : "sheet.openRangeHistory", {
							sheetId: sheet().id,
							...details,
						})
						.catch(() => ctx.note("Could not open sheet history.", true));
				},
			},
		];
	};
	const clearItem = (): MenuItem => ({
		label: germanCopy("Clear cells", "Zellen leeren"),
		action: "clear",
		run: clear,
		disabled: !ctx.editable(),
	});
	const choiceItems = (): MenuItem[] => [
		act(germanCopy("List of choices…", "Auswahlliste …"), "choice-list"),
		...(sheet().choiceLists?.length
			? [
					act(
						germanCopy("Remove list of choices", "Auswahlliste entfernen"),
						"choice-list-remove",
					),
				]
			: []),
	];
	const dateColumnItems = (): MenuItem[] => {
		const { column } = state.selection.focus;
		const validation = sheet().columns[column]?.dateValidation;
		return [
			...(validation === "allRows"
				? []
				: [act("Set column to dates", "date-column-all")]),
			...(validation === "afterHeader"
				? []
				: [
						act(
							"Set column to dates (row 1 is a header)",
							"date-column-header",
						),
					]),
			...(validation
				? [act("Remove date validation", "date-column-remove")]
				: []),
		];
	};
	const resolveDateItems = (): MenuItem[] => {
		const { row, column } = state.selection.focus;
		const s = sheet();
		const date = checkColumnDate(s, row, column, s.rows[row]?.[column]);
		return date?.kind === "ambiguous"
			? date.choices.map((iso, index) =>
					act(`Use ${iso} as the date`, `date-use-${index}`),
				)
			: [];
	};
	const linkItems = (): MenuItem[] => {
		const { row, column } = state.selection.focus;
		return workbookCellLink(sheet().rows[row]?.[column])
			? [
					act(germanCopy("Change link…", "Link ändern …"), "set-link"),
					act(germanCopy("Remove link", "Link entfernen"), "remove-link"),
				]
			: [act(germanCopy("Add link…", "Link hinzufügen …"), "set-link")];
	};
	const commentItems = (): MenuItem[] => {
		const show = ctx.comments.here();
		return [
			...(show
				? [
						{
							label: germanCopy("Show comment", "Kommentar anzeigen"),
							action: "show-comment",
							run: show,
						},
					]
				: []),
			...(ctx.comments.available
				? [
						{
							label: germanCopy("Comment", "Kommentieren"),
							action: "comment",
							run: ctx.comments.start,
						},
					]
				: []),
		];
	};
	const colorRulesItem = (): MenuItem => ({
		label: germanCopy("Color cells by value…", "Zellen nach Wert einfärben …"),
		action: "color-rules",
		run: openColorRules,
		disabled: !ctx.editable(),
	});
	const rowItems = (): MenuItem[] => [
		act(
			germanCopy("Insert rows above", "Zeilen oberhalb einfügen"),
			"insert-row",
		),
		act(
			germanCopy("Hide selected rows", "Ausgewählte Zeilen ausblenden"),
			"hide-row",
		),
		...(sheet().hiddenRows?.length
			? [
					act(
						germanCopy(
							"Show all hidden rows",
							"Alle ausgeblendeten Zeilen anzeigen",
						),
						"show-row",
					),
				]
			: []),
		act(
			germanCopy("Delete selected rows", "Ausgewählte Zeilen löschen"),
			"delete-row",
			{ danger: true },
		),
	];
	const columnItems = (): MenuItem[] => [
		act(
			germanCopy("Insert columns before", "Spalten davor einfügen"),
			"insert-column",
		),
		act(
			germanCopy("Hide selected columns", "Ausgewählte Spalten ausblenden"),
			"hide-column",
		),
		...(sheet().hiddenColumns?.length
			? [
					act(
						germanCopy(
							"Show all hidden columns",
							"Alle ausgeblendeten Spalten anzeigen",
						),
						"show-column",
					),
				]
			: []),
		act(
			germanCopy("Delete selected columns", "Ausgewählte Spalten löschen"),
			"delete-column",
			{ danger: true },
		),
	];
	const sheetItems = (): MenuItem[] => {
		const sheets = state.draft?.workbook?.sheets ?? [];
		const index = sheets.findIndex((item) => item.id === sheet().id);
		const items = [
			act(
				germanCopy("Rename sheet", "Tabellenblatt umbenennen"),
				"rename-sheet",
			),
			act(
				germanCopy("Duplicate sheet", "Tabellenblatt duplizieren"),
				"duplicate-sheet",
			),
		];
		if (index > 0)
			items.push(
				act(
					germanCopy("Move sheet left", "Blatt nach links verschieben"),
					"move-left",
				),
			);
		if (index >= 0 && index < sheets.length - 1)
			items.push(
				act(
					germanCopy("Move sheet right", "Blatt nach rechts verschieben"),
					"move-right",
				),
			);
		for (const hidden of sheets.filter((item) => item.hidden))
			items.push(
				act(
					germanCopy(`Show ${hidden.name}`, `„${hidden.name}“ einblenden`),
					`show-sheet:${hidden.id}`,
				),
			);
		if (sheets.some((item) => item.id !== sheet().id && !item.hidden))
			items.push(
				act(germanCopy("Hide sheet", "Tabellenblatt ausblenden"), "hide-sheet"),
				act(
					germanCopy("Delete sheet", "Tabellenblatt löschen"),
					"delete-sheet",
					{ danger: true },
				),
			);
		return items;
	};
	const toolbarAction = (
		button: HTMLButtonElement,
		action: string,
	): MenuAction => ({
		label: button.getAttribute("aria-label") ?? button.title,
		action,
		disabled: button.disabled,
		run: () => button.click(),
	});
	const sortItems = (): MenuItem[] => [
		toolbarAction(ctx.q<HTMLButtonElement>("#sort-asc"), "sort-ascending"),
		toolbarAction(ctx.q<HTMLButtonElement>("#sort-desc"), "sort-descending"),
	];
	// An overflow command uses the same name and handler as its toolbar button.
	const overflowItems = (group: string): MenuItem[] =>
		[...toolbar.querySelectorAll<HTMLButtonElement>("button[title]")]
			.filter(
				(button) =>
					button.id !== "filter-toggle" &&
					button.closest<HTMLElement>("[data-menu-group]")?.dataset
						.menuGroup === group &&
					button.getClientRects().length === 0,
			)
			.map((button) =>
				toolbarAction(
					button,
					"tool-" + (button.id || button.dataset.format || button.title),
				),
			);
	const rowHeight = () =>
		act(germanCopy("Row height", "Zeilenhöhe"), "row-height");
	const columnWidth = () =>
		act(germanCopy("Column width", "Spaltenbreite"), "column-width");
	const renameColumn = () =>
		act(germanCopy("Rename column", "Spalte umbenennen"), "rename-column");
	const freeze = () =>
		act(
			germanCopy("Freeze up to the selection", "Bis zur Auswahl fixieren"),
			"freeze",
		);

	const more = (
		openFormatting: () => void,
		openShortcuts: () => void,
	): MenuItem[] => [
		...(state.historyAvailable
			? [
					{
						label: germanCopy(
							"Copy into a new year…",
							"In ein neues Jahr kopieren …",
						),
						action: "copy-into-new-year",
						run: () => openSheetYearCopy(ctx),
						disabled: !ctx.editable(),
					},
				]
			: []),
		...section(germanCopy("Edit", "Bearbeiten"), [
			{
				label: germanCopy("Find in sheet", "In Tabelle suchen"),
				action: "find",
				run: () => ctx.openFind(),
			},
			{
				label: germanCopy("Find and replace", "Suchen und ersetzen"),
				action: "find-and-replace",
				run: () => ctx.openReplace(),
				disabled: !ctx.editable(),
			},
			...overflowItems("edit"),
			...clipboardItems(),
			...linkItems(),
			...commentItems(),
		]),
		...section(germanCopy("Format", "Format"), [
			...(ctx.q("#font-size").getClientRects().length === 0 ||
			ctx.q("#number-format").getClientRects().length === 0
				? [
						{
							label: germanCopy("Formatting options", "Formatoptionen"),
							action: "format-options",
							run: openFormatting,
							disabled: !ctx.editable(),
						},
					]
				: []),
			...overflowItems("format"),
			colorRulesItem(),
		]),
		...section(germanCopy("Data", "Daten"), [
			{
				label: germanCopy(
					"Filter rows just for me…",
					"Zeilen nur für mich filtern …",
				),
				action: "my-filter",
				run: () => ctx.openMyFilter(),
			},
			act(
				sharedFilterActionLabel(!!sheet().filter),
				sheet().filter ? "filter-remove" : "filter-create",
			),
			{
				label: "Gather monthly sheets…",
				action: "gather-monthly-sheets",
				run: () => openMonthlySheets(ctx),
				disabled: !ctx.editable(),
			},
			...overflowItems("data"),
			...resolveDateItems(),
			...dateColumnItems(),
			...choiceItems(),
			{
				label: germanCopy("Clean up columns…", "Spalten bereinigen …"),
				action: "clean-up-columns",
				run: () => openSheetCleanup(ctx),
				disabled: !ctx.editable(),
			},
		]),
		...section(germanCopy("History and sources", "Verlauf und Quellen"), [
			...historyItems(),
			...sourceItems(),
		]),
		...section(germanCopy("Rows and columns", "Zeilen und Spalten"), [
			rowHeight(),
			columnWidth(),
			renameColumn(),
			freeze(),
			act(germanCopy("Unfreeze", "Fixierung aufheben"), "unfreeze"),
			...overflowItems("rows"),
			...rowItems(),
			...overflowItems("columns"),
			...columnItems(),
		]),
		...section(germanCopy("Sheet tabs", "Tabellenblätter"), [
			act(germanCopy("Add sheet", "Tabellenblatt hinzufügen"), "add-sheet"),
			...sheetItems(),
		]),
		...(ctx.q("#help").getClientRects().length === 0
			? section(germanCopy("Help", "Hilfe"), [
					{
						label: germanCopy("Keyboard shortcuts", "Tastenkürzel"),
						action: "shortcuts",
						run: openShortcuts,
					},
				])
			: []),
	];
	/** Excel and PDF come from the saved file: the shared filter, never a personal one. */
	const exportFilter = () => {
		if (filteredRows(sheet()).size)
			return germanCopy(" · shared filter", " · gemeinsamer Filter");
		return state.myRows.hidden.size
			? germanCopy(" · not your filter", " · ohne Ihren Filter")
			: "";
	};
	const download = (): MenuItem[] => [
		{
			label: germanCopy("CSV file", "CSV-Datei"),
			action: "csv",
			run: () => void ctx.download("csv"),
		},
		...(state.visitor
			? []
			: [
					{
						label: germanCopy("Excel file", "Excel-Datei") + exportFilter(),
						action: "xlsx",
						run: () => void ctx.download("xlsx"),
					},
					{
						label:
							germanCopy("Excel with comments", "Excel mit Kommentaren") +
							exportFilter(),
						action: "xlsx-comments",
						run: () => void ctx.download("xlsx", { includeComments: true }),
					},
					{
						label: "PDF" + exportFilter(),
						action: "pdf",
						run: () => void ctx.download("pdf"),
					},
					{
						label:
							germanCopy(
								"PDF with title and revision",
								"PDF mit Titel und Revision",
							) + exportFilter(),
						action: "pdf-revision",
						run: () => void ctx.download("pdf", { revisionHeader: true }),
					},
				]),
	];
	const cell = (): MenuItem[] => [
		...clipboardItems(),
		clearItem(),
		...linkItems(),
		...commentItems(),
		"-",
		...historyItems(),
		...sourceItems(),
		...resolveDateItems(),
		"-",
		...rowItems(),
		...columnItems(),
		"-",
		colorRulesItem(),
		...choiceItems(),
	];
	const row = (): MenuItem[] => [
		...clipboardItems(),
		...commentItems(),
		"-",
		rowHeight(),
		freeze(),
		...rowItems(),
		"-",
		...choiceItems(),
		clearItem(),
	];
	const column = (): MenuItem[] => [
		...clipboardItems(),
		...commentItems(),
		"-",
		columnWidth(),
		renameColumn(),
		freeze(),
		...columnItems(),
		"-",
		...sortItems(),
		...dateColumnItems(),
		...choiceItems(),
		clearItem(),
	];

	return { act, more, download, cell, row, column };
}

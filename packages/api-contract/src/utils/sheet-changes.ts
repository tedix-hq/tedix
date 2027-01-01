import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import type {
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookCellFormat,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	columnName,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	filterToken,
	uncomparedRows,
} from "@tedix/api-contract/utils/workbook-filter";
import { isFormulaCell } from "@tedix/api-contract/utils/workbook-literals";
import {
	formatWorkbookNumber,
	shownNumberFormat,
} from "@tedix/api-contract/utils/workbook-number-format";

/** Row numbers as people read them, joined where they follow each other. */
export interface RowRanges {
	/** All rows, also those beyond the ranges listed. */
	count: number;
	ranges: [first: number, last: number][];
}

type CellType = "text" | "number" | "date" | "boolean";

export type SheetFilterRule =
	| {
			kind: "values";
			column: string;
			/** The values that show; null stands for an empty cell. */
			values: (string | null)[];
			/** Further values not listed in `values`. */
			more?: number;
	  }
	| { kind: "dateBefore"; column: string; day: string }
	| { kind: "dateMonth"; column: string; month: string }
	| { kind: "dateRange"; column: string; start: string; end: string }
	| { kind: "openBalance"; column: string; paidColumn?: string };

type SheetSetting =
	| "activeSheetId"
	| "charts"
	| "choiceLists"
	| "colorRules"
	| "columnWidths"
	| "currency"
	| "dateValidation"
	| "frozenColumns"
	| "frozenRows"
	| "hiddenColumns"
	| "hiddenRows"
	| "locale"
	| "pictures"
	| "pivot"
	| "rowHeights"
	| "sort"
	| "tabOrder"
	| "other";

type CellFormatField =
	| keyof OsWorkbookCellFormat
	| "link"
	| "source"
	| "exportColumnSpan"
	| "exportRowSpan";

type FormatValue = string | number | boolean | null;

type CellFormatEdit = {
	field: CellFormatField;
	before?: FormatValue;
	after?: FormatValue;
};

/** One thing saving a staged sheet changes. Words for it belong to the screen. */
export type SheetChange = {
	/** The tab it is on, when the workbook has more than one. */
	tab?: string;
} & (
	| {
			kind: "filter";
			/** What shows from now on; null when the filter is removed. */
			rules: SheetFilterRule[] | null;
			/** What showed before; absent when there was no filter. */
			was?: SheetFilterRule[];
			/** First and last data row covered by the resulting filter, excluding its header. */
			range?: [first: number, last: number];
			/** Nothing in the whole change deletes a row. */
			keepsRows: boolean;
			/** Rows without a value the filter can compare. */
			staysVisible?: RowRanges;
			hiddenUnread?: RowRanges;
	  }
	| { kind: "tabAdded" | "tabRemoved"; name: string }
	| { kind: "tabRenamed"; before: string; after: string }
	| { kind: "tabVisibility"; name: string; hidden: boolean }
	| { kind: "rowAdded" | "rowRemoved"; row: number; text: string }
	| { kind: "column"; column: string; before: string; after: string }
	| {
			kind: "cell";
			cell: string;
			/** What the row is about, such as an invoice number. */
			row?: string;
			before: string;
			after: string;
			/** Set when the kind of value changes, which can print the same. */
			types?: [before: CellType, after: CellType];
	  }
	| {
			kind: "formats";
			cells: number;
			/** Older staged approval events carry only the count. */
			detail?: { cell: string; edits: CellFormatEdit[] };
	  }
	| { kind: "setting"; setting: SheetSetting }
);

type Row = OsWorkbookSheet["rows"][number];
type Cell = Row[number] | undefined;
type Context = Pick<OsWorkbook, "locale" | "currency">;

/** Joins ascending row numbers. */
export function rowRanges(rows: readonly number[]): RowRanges {
	const ranges: RowRanges["ranges"] = [];
	for (const row of rows) {
		const last = ranges.at(-1);
		if (last && row === last[1] + 1) last[1] = row;
		else ranges.push([row, row]);
	}
	return { count: rows.length, ranges };
}

/** "2–7, 9 and 12": the same in every language but for the last word. */
export function rowRangeText({ ranges }: RowRanges, and: string): string {
	const parts = ranges.map(([first, last]) =>
		first === last ? `${first}` : `${first}–${last}`,
	);
	const last = parts.pop() ?? "";
	return parts.length ? `${parts.join(", ")} ${and} ${last}` : last;
}

const rawText = (cell: Cell) => cell?.input || String(cell?.value ?? "");
const isFormula = (cell: Cell): cell is OsWorkbookCell =>
	Boolean(cell && isFormulaCell(cell));

/** What a cell holds, telling the text "5" from the number 5. */
function contentKey(cell: Cell): string {
	const raw = rawText(cell);
	return raw ? JSON.stringify([raw, cell?.value ?? raw]) : "";
}

/** Absent and undefined members read the same. */
const plainKey = (value: unknown) =>
	stableStringify(JSON.parse(JSON.stringify(value)));

function formatEdits(before: Cell, after: Cell): CellFormatEdit[] {
	if (
		before?.format === after?.format &&
		before?.link === after?.link &&
		before?.source === after?.source &&
		before?.exportColumnSpan === after?.exportColumnSpan &&
		before?.exportRowSpan === after?.exportRowSpan
	)
		return [];
	const properties = (cell: Cell) => ({
		...cell?.format,
		link: cell?.link,
		source: cell?.source,
		exportColumnSpan: cell?.exportColumnSpan,
		exportRowSpan: cell?.exportRowSpan,
	});
	const was = properties(before);
	const now = properties(after);
	const edits: CellFormatEdit[] = [];
	for (const field of new Set([
		...Object.keys(was),
		...Object.keys(now),
	]) as Set<CellFormatField>) {
		const from = was[field];
		const to = now[field];
		if (from === to) continue;
		if (field === "borders" || field === "source") {
			if (plainKey(from ?? null) !== plainKey(to ?? null))
				edits.push({ field });
		} else {
			edits.push({ field, before: was[field], after: now[field] });
		}
	}
	return edits;
}

/** The text a cell prints. Days read the same for every reader. */
function shownText(cell: Cell, { locale, currency }: Context): string {
	if (!cell) return "";
	const { numberFormat, currency: ownCurrency } = cell.format ?? {};
	const isDay = ["date", "datetime", "time"].includes(shownNumberFormat(cell));
	return (
		formatWorkbookNumber(
			numberFormat === "currency" && !ownCurrency && !currency && !locale
				? { ...cell, format: { ...cell.format, numberFormat: "number" } }
				: cell,
			{ locale: locale ?? (isDay ? "sv-SE" : "en-US"), currency },
		) || rawText(cell)
	);
}

/** Value and input are both significant, including cached formula results. */
export function sheetCellHistoryValue(cell: Cell, context: Context) {
	return {
		input: cell?.input ?? "",
		value: cell?.value ?? null,
		display:
			isFormula(cell) && (cell.value === null || cell.value === "")
				? ""
				: shownText(cell, context),
		formula: isFormula(cell),
	};
}

function cellType(cell: Cell): CellType {
	const value = cell?.value ?? cell?.input;
	if (typeof value === "boolean") return "boolean";
	if (typeof value !== "number") return "text";
	return ["date", "datetime"].includes(shownNumberFormat(cell))
		? "date"
		: "number";
}

function cellChange(before: Cell, after: Cell, was: Context, now: Context) {
	const formula = isFormula(before) || isFormula(after);
	const sameInput = rawText(before) === rawText(after);
	const text = (cell: Cell, context: Context) =>
		formula && !sameInput && isFormula(cell)
			? cell.input
			: shownText(cell, context);
	const types: [CellType, CellType] = [cellType(before), cellType(after)];
	const typed =
		!formula &&
		rawText(before) !== "" &&
		rawText(after) !== "" &&
		types[0] !== types[1];
	let from = text(before, was);
	let to = text(after, now);
	// Rounding can print two different numbers alike.
	if (from === to && !typed)
		[from, to] = sameInput
			? [String(before?.value ?? ""), String(after?.value ?? "")]
			: [rawText(before), rawText(after)];
	return { before: from, after: to, ...(typed ? { types } : {}) };
}

const filledLength = (rows: Row[]) =>
	rows.findLastIndex((row) => row.some((cell) => rawText(cell))) + 1;

/**
 * Both sheets' rows without the empty grid below them. A last row that is
 * only emptied stays a row; one that is gone from the sheet does not.
 */
function usedRows(
	before: Row[] = [],
	after: Row[] = [],
): [before: Row[], after: Row[]] {
	const was = filledLength(before);
	const now = filledLength(after);
	const fewer = after.length < before.length;
	const end = Math.max(was, now);
	return [
		before.slice(0, fewer ? was : end),
		after.slice(0, fewer ? now : end),
	];
}

/**
 * Which earlier row each row was. Rows keep their place unless their number
 * changes; then unchanged rows are matched first, so one deleted row does not
 * read as a change to every row below it.
 */
function pairRows(before: Row[], after: Row[]): [number?, number?][] {
	const pairs: [number?, number?][] = [];
	const pairGap = (i: number, iEnd: number, j: number, jEnd: number) => {
		for (; i < iEnd || j < jEnd; i++, j++)
			pairs.push([i < iEnd ? i : undefined, j < jEnd ? j : undefined]);
	};
	if (before.length === after.length) {
		pairGap(0, before.length, 0, after.length);
		return pairs;
	}
	const keys = (rows: Row[]) =>
		rows.map((row) =>
			JSON.stringify(row.map(contentKey)).replace(/(,"")+]$/, "]"),
		);
	const was = keys(before);
	const places = new Map<string, number[]>();
	was.forEach((key, index) => {
		const list = places.get(key);
		if (list) list.push(index);
		else places.set(key, [index]);
	});
	const used = new Map<string, number>();
	let i = 0;
	let j = 0;
	for (const [index, key] of keys(after).entries()) {
		const list = places.get(key);
		if (!list) continue;
		let next = used.get(key) ?? 0;
		while (next < list.length && list[next]! < i) next++;
		used.set(key, next);
		const match = list[next];
		// A row found further on than the surplus allows was moved, not kept.
		if (
			match === undefined ||
			match - i > index - j + Math.abs(before.length - after.length)
		)
			continue;
		pairGap(i, match, j, index);
		pairs.push([match, index]);
		i = match + 1;
		j = index + 1;
	}
	pairGap(i, before.length, j, after.length);
	return pairs;
}

const rowText = (row: Row, context: Context) =>
	row
		.map((cell) => shownText(cell, context))
		.filter(Boolean)
		.join(" · ");

const filterRule = (filter: OsWorkbookSheet["filter"]) =>
	filter
		? stableStringify([
				Object.entries(filter.criteria)
					.filter(([, tokens]) => tokens.length)
					.map(([column, tokens]) => [column, [...tokens].sort()]),
				filter.conditions ?? {},
			])
		: null;

function filterRules(
	sheet: OsWorkbookSheet,
	filter: NonNullable<OsWorkbookSheet["filter"]>,
	context: Context,
): SheetFilterRule[] {
	const name = (column: number) =>
		(filter.row >= 0 &&
			shownText(sheet.rows[filter.row]?.[column], context).trim()) ||
		sheet.columns[column]?.label ||
		columnName(column);
	const values = Object.entries(filter.criteria)
		.filter(([, tokens]) => tokens.length)
		.map(([key, tokens]): SheetFilterRule => {
			const column = Number(key);
			// A day is stored as a number: say it as the cells print it.
			const printed = new Map<string, string>();
			for (const row of sheet.rows.slice(filter.row + 1, filter.endRow + 1))
				if (typeof row[column]?.value === "number")
					printed.set(
						filterToken(row[column]),
						shownText(row[column], context),
					);
			return {
				kind: "values",
				column: name(column),
				values: tokens
					.filter((token) => token !== "x:__none__")
					.map((token) =>
						token === "z:"
							? null
							: token.startsWith("b:")
								? String(token === "b:1")
								: (printed.get(token) ?? token.slice(2)),
					),
			};
		});
	const conditions = Object.entries(filter.conditions ?? {}).map(
		([key, rule]): SheetFilterRule =>
			rule.kind === "openBalance"
				? {
						kind: rule.kind,
						column: name(Number(key)),
						...(rule.paidColumn === undefined
							? {}
							: { paidColumn: name(rule.paidColumn) }),
					}
				: { ...rule, column: name(Number(key)) },
	);
	return [...values, ...conditions];
}

/** Left out of `setting` because another change names it, or nobody sees it. */
const NAMED_ELSEWHERE = new Set([
	"id",
	"name",
	"hidden",
	"columns",
	"rows",
	"filter",
	"rowLayoutId",
]);
const TAB_SETTINGS = new Set<string>([
	"charts",
	"choiceLists",
	"colorRules",
	"frozenColumns",
	"frozenRows",
	"hiddenColumns",
	"hiddenRows",
	"pictures",
	"pivot",
	"rowHeights",
] satisfies SheetSetting[]);

const settingKey = (value: unknown) =>
	value === undefined ||
	value === null ||
	value === 0 ||
	(Array.isArray(value) && !value.length)
		? ""
		: plainKey(value);

function changedSettings(
	before: OsWorkbookSheet,
	after: OsWorkbookSheet,
): SheetSetting[] {
	const settings = new Set<SheetSetting>();
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		const field = key as keyof OsWorkbookSheet;
		if (
			!NAMED_ELSEWHERE.has(key) &&
			settingKey(before[field]) !== settingKey(after[field])
		)
			settings.add(TAB_SETTINGS.has(key) ? (key as SheetSetting) : "other");
	}
	const columns = Math.min(before.columns.length, after.columns.length);
	for (let index = 0; index < columns; index++) {
		const was = before.columns[index]!;
		const now = after.columns[index]!;
		if (was.width !== now.width) settings.add("columnWidths");
		if (was.dateValidation !== now.dateValidation)
			settings.add("dateValidation");
	}
	if (settingKey(before.filter?.sort) !== settingKey(after.filter?.sort))
		settings.add("sort");
	return [...settings];
}

/** The order the changes are read in: what hides or deletes rows comes first. */
const ORDER: SheetChange["kind"][] = [
	"filter",
	"tabRemoved",
	"rowRemoved",
	"tabAdded",
	"tabRenamed",
	"tabVisibility",
	"column",
	"cell",
	"rowAdded",
	"formats",
	"setting",
];

/** Everything saving `after` over `before` changes, one entry each. */
export function sheetChanges(
	{ workbook: was }: Pick<SheetContent, "workbook">,
	{ workbook: now }: Pick<SheetContent, "workbook">,
): SheetChange[] {
	// A replacement supplied as plain rows gets a fresh single-tab workbook.
	const single = was.sheets.length === 1 && now.sheets.length === 1;
	const earlier = (sheet: OsWorkbookSheet) =>
		single ? was.sheets[0] : was.sheets.find(({ id }) => id === sheet.id);
	const kept = new Set(now.sheets.map(earlier));
	const severalTabs = was.sheets.length > 1 || now.sheets.length > 1;
	const changes: SheetChange[] = [];

	const compare = (
		before: OsWorkbookSheet | undefined,
		after: OsWorkbookSheet | undefined,
	) => {
		const tab = severalTabs ? { tab: (after ?? before)!.name } : {};
		const cellAddress = (row: number, column: number) =>
			workbookRangeText({
				rowStart: row,
				rowEnd: row,
				columnStart: column,
				columnEnd: column,
			});
		const compareFormats = (old: Row = [], row: Row = [], index: number) => {
			for (
				let column = 0;
				column < Math.max(old.length, row.length);
				column++
			) {
				const edits = formatEdits(old[column], row[column]);
				if (edits.length)
					changes.push({
						...tab,
						kind: "formats",
						cells: 1,
						detail: { cell: cellAddress(index, column), edits },
					});
			}
		};
		const [previousRows, nextRows] = usedRows(before?.rows, after?.rows);
		for (const [i, j] of pairRows(previousRows, nextRows)) {
			if (j === undefined) {
				changes.push({
					...tab,
					kind: "rowRemoved",
					row: i! + 1,
					text: rowText(previousRows[i!]!, was),
				});
				continue;
			}
			const row = nextRows[j]!;
			const old = i === undefined ? undefined : previousRows[i]!;
			compareFormats(old, row, j);
			if (!old) {
				changes.push({
					...tab,
					kind: "rowAdded",
					row: j + 1,
					text: rowText(row, now),
				});
				continue;
			}
			for (let c = 0; c < Math.max(old.length, row.length); c++) {
				if (contentKey(old[c]) === contentKey(row[c])) continue;
				const label = j
					? row.find(
							(cell, index) =>
								index !== c &&
								typeof cell?.value === "string" &&
								cell.value.trim(),
						)
					: undefined;
				changes.push({
					...tab,
					kind: "cell",
					cell: cellAddress(j, c),
					...(label ? { row: shownText(label, now).trim() } : {}),
					...cellChange(old[c], row[c], was, now),
				});
			}
		}
		// The empty grid past the last used row can still have formatting.
		const totalRows = Math.max(
			before?.rows.length ?? 0,
			after?.rows.length ?? 0,
		);
		for (
			let index = Math.max(previousRows.length, nextRows.length);
			index < totalRows;
			index++
		)
			compareFormats(before?.rows[index], after?.rows[index], index);
		const columns = Math.max(
			before?.columns.length ?? 0,
			after?.columns.length ?? 0,
		);
		for (let index = 0; index < columns; index++) {
			const letter = columnName(index);
			const label = (sheet: OsWorkbookSheet | undefined) => {
				const column = sheet?.columns[index];
				return column && !column.gridLabel && column.label !== letter
					? column.label
					: "";
			};
			if (label(before) !== label(after))
				changes.push({
					...tab,
					kind: "column",
					column: letter,
					before: label(before),
					after: label(after),
				});
		}
		if (before && after)
			for (const setting of changedSettings(before, after))
				changes.push({ ...tab, kind: "setting", setting });
	};

	for (const sheet of was.sheets)
		if (!kept.has(sheet)) {
			changes.push({ kind: "tabRemoved", name: sheet.name });
			compare(sheet, undefined);
		}
	for (const sheet of now.sheets) {
		const before = earlier(sheet);
		if (!before) changes.push({ kind: "tabAdded", name: sheet.name });
		else {
			if (before.name !== sheet.name)
				changes.push({
					kind: "tabRenamed",
					before: before.name,
					after: sheet.name,
				});
			if (Boolean(before.hidden) !== Boolean(sheet.hidden))
				changes.push({
					kind: "tabVisibility",
					name: sheet.name,
					hidden: Boolean(sheet.hidden),
				});
		}
		compare(before, sheet);
	}

	const place = (book: OsWorkbook, sheet: OsWorkbookSheet | undefined) =>
		book.sheets.findIndex((item) => item === sheet);
	const order = now.sheets.map(earlier).filter((sheet) => sheet !== undefined);
	if (
		order.some(
			(sheet, index) =>
				index && place(was, sheet) < place(was, order[index - 1]),
		)
	)
		changes.push({ kind: "setting", setting: "tabOrder" });
	const opens = now.sheets.find(({ id }) => id === now.activeSheetId);
	if (
		severalTabs &&
		opens &&
		earlier(opens) !== was.sheets.find(({ id }) => id === was.activeSheetId)
	)
		changes.push({ kind: "setting", setting: "activeSheetId" });
	for (const setting of ["locale", "currency"] as const)
		if (was[setting] !== now[setting])
			changes.push({ kind: "setting", setting });

	const keepsRows = !deletedRows(changes);
	for (const sheet of now.sheets) {
		const before = earlier(sheet);
		const { filter } = sheet;
		const previous = before?.filter;
		const sameRule = filterRule(previous) === filterRule(filter);
		const moved =
			filter &&
			previous &&
			(filter.row !== previous.row || filter.endRow !== previous.endRow);
		if (sameRule && !moved) continue;
		const { stays, hidden } = uncomparedRows(sheet);
		changes.push({
			...(severalTabs ? { tab: sheet.name } : {}),
			kind: "filter",
			rules: filter ? filterRules(sheet, filter, now) : null,
			...(before && previous && !sameRule
				? { was: filterRules(before, previous, was) }
				: {}),
			...(filter ? { range: [filter.row + 2, filter.endRow + 1] } : {}),
			keepsRows,
			...(stays.length ? { staysVisible: rowRanges(stays) } : {}),
			...(hidden.length ? { hiddenUnread: rowRanges(hidden) } : {}),
		});
	}
	return changes.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

/** How many rows with something in them the changes delete. */
export const deletedRows = (changes: readonly SheetChange[]) =>
	changes.filter((change) => change.kind === "rowRemoved").length;

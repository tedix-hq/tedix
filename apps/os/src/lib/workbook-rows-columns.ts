import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import type {
	OsWorkbook,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	parseWorkbookRange,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { isWorkbookGridLabel } from "@tedix/api-contract/utils/workbook-column-labels";
import {
	changeSheet,
	columnLabel,
	emptyCell,
	rewriteFormula,
	rewriteWorkbookRange,
} from "./workbook-references";
import {
	DEFAULT_ROW_HEIGHT,
	HEADER_HEIGHT,
	ROW_HEADER_WIDTH,
} from "./workbook-structure";

/** A range that already reaches the last row or column a sheet can have stays there. */
function rewriteRuleRange(
	input: string,
	axis: "row" | "column",
	at: number,
	count: number,
	remove: boolean,
): string | null {
	const range = parseWorkbookRange(input);
	if (!range) return input;
	const last = (axis === "row" ? OS_SHEET_MAX_ROWS : OS_SHEET_MAX_COLUMNS) - 1;
	const [start, end] =
		axis === "row"
			? (["rowStart", "rowEnd"] as const)
			: (["columnStart", "columnEnd"] as const);
	const whole = range[end] === last;
	if (whole && range[start] === 0) return input;
	if (!remove) {
		range[end] = Math.min(range[end], last - count);
		range[start] = Math.min(range[start], range[end]);
	}
	const next = rewriteWorkbookRange(
		workbookRangeText(range),
		axis,
		at,
		count,
		remove,
	);
	if (!whole || !next) return next;
	return workbookRangeText({ ...parseWorkbookRange(next)!, [end]: last });
}

function structure(
	workbook: OsWorkbook,
	sheetId: string,
	axis: "row" | "column",
	at: number,
	count: number,
	remove: boolean,
): OsWorkbook {
	const sheet = workbook.sheets.find((item) => item.id === sheetId);
	if (!sheet) return workbook;
	const startKey = axis === "row" ? "rowStart" : "columnStart";
	const endKey = axis === "row" ? "rowEnd" : "columnEnd";
	const storedSize = axis === "row" ? sheet.rows.length : sheet.columns.length;
	let size = storedSize;
	const hiddenField = axis === "row" ? "hiddenRows" : "hiddenColumns";
	for (const index of sheet[hiddenField] ?? [])
		size = Math.max(size, index + 1);
	for (const { range } of sheet.choiceLists ?? [])
		size = Math.max(size, range[endKey] + 1);
	if (
		!Number.isInteger(at) ||
		!Number.isInteger(count) ||
		count < 1 ||
		at < 0 ||
		at > size ||
		(remove && (at + count > size || size - count < 1)) ||
		(remove && axis === "column" && at === 0 && count >= storedSize) ||
		(!remove &&
			size + count >
				(axis === "row" ? OS_SHEET_MAX_ROWS : OS_SHEET_MAX_COLUMNS))
	)
		return workbook;
	const splice = <T>(items: T[], create: (index: number) => T): T[] => {
		if (at > items.length) return items;
		const next = [...items];
		next.splice(
			at,
			remove ? count : 0,
			...(!remove ? Array.from({ length: count }, (_, i) => create(i)) : []),
		);
		return next;
	};
	const freeze = (n: number) =>
		remove ? n - Math.max(0, Math.min(count, n - at)) : at < n ? n + count : n;
	const last = (axis === "row" ? OS_SHEET_MAX_ROWS : OS_SHEET_MAX_COLUMNS) - 1;
	const shiftedHidden = sheet[hiddenField]?.flatMap((index) => {
		if (index < at) return [index];
		if (remove) return index < at + count ? [] : [index - count];
		return index + count <= last ? [index + count] : [];
	});
	const pictures = sheet.pictures?.flatMap((picture) => {
		const index = picture[axis];
		if (index < at) return [picture];
		if (remove && index < at + count) return [];
		return [{ ...picture, [axis]: index + (remove ? -count : count) }];
	});
	const choiceLists = sheet.choiceLists?.flatMap(({ range, choices }) => {
		const start = range[startKey];
		const end = range[endKey];
		const nextStart = remove
			? start - Math.max(0, Math.min(count, start - at))
			: start + (start >= at ? count : 0);
		const nextEnd = remove
			? end - Math.max(0, Math.min(count, end - at + 1))
			: Math.min(last, end + (end >= at ? count : 0));
		return nextStart <= nextEnd
			? [
					{
						range: { ...range, [startKey]: nextStart, [endKey]: nextEnd },
						choices,
					},
				]
			: [];
	});
	const next = changeSheet(workbook, sheetId, (current) =>
		axis === "row"
			? {
					...current,
					...(at < current.rows.length
						? { rowLayoutId: crypto.randomUUID() }
						: {}),
					rows: splice(current.rows, () => current.columns.map(emptyCell)),
					...(current.rowHeights
						? {
								rowHeights: splice(
									current.rows.map(
										(_, i) => current.rowHeights?.[i] ?? DEFAULT_ROW_HEIGHT,
									),
									() => DEFAULT_ROW_HEIGHT,
								),
							}
						: {}),
					frozenRows: freeze(current.frozenRows),
				}
			: {
					...current,
					columns: splice(
						current.columns.map((column, index) => ({
							...column,
							gridLabel: isWorkbookGridLabel(column, index),
						})),
						(i) => ({
							id: `column-${crypto.randomUUID()}`,
							label: columnLabel(at + i),
							gridLabel: true,
							width: 120,
						}),
					).map((column, index) =>
						column.gridLabel
							? { ...column, label: columnLabel(index) }
							: column,
					),
					rows: current.rows.map((row) =>
						splice(
							current.columns.map((_, i) => row[i] ?? null),
							emptyCell,
						),
					),
					frozenColumns: freeze(current.frozenColumns),
				},
	);
	return {
		...next,
		sheets: next.sheets.map((owner) => {
			const charts = owner.charts?.flatMap((chart) => {
				if (owner.id !== sheetId) return [chart];
				const range = rewriteWorkbookRange(
					chart.range,
					axis,
					at,
					count,
					remove,
				);
				return range ? [{ ...chart, range }] : [];
			});
			const colorRules = owner.colorRules?.flatMap((rule) => {
				if (owner.id !== sheetId) return [rule];
				const range = rewriteRuleRange(rule.range, axis, at, count, remove);
				if (!range) return [];
				const { compareColumn } = rule;
				if (
					axis !== "column" ||
					compareColumn === undefined ||
					compareColumn < at
				)
					return [{ ...rule, range }];
				if (remove && compareColumn < at + count) return [];
				const nextColumn = compareColumn + (remove ? -count : count);
				return nextColumn <= last
					? [{ ...rule, range, compareColumn: nextColumn }]
					: [];
			});
			const pivotRange =
				owner.pivot?.sourceSheetId === sheetId
					? rewriteWorkbookRange(
							owner.pivot.sourceRange,
							axis,
							at,
							count,
							remove,
						)
					: owner.pivot?.sourceRange;
			return {
				...owner,
				...(owner.id === sheetId && pictures ? { pictures } : {}),
				...(owner.id === sheetId && choiceLists ? { choiceLists } : {}),
				...(owner.id === sheetId && shiftedHidden
					? { [hiddenField]: shiftedHidden }
					: {}),
				...(charts ? { charts } : {}),
				...(colorRules ? { colorRules } : {}),
				...(owner.pivot && pivotRange
					? { pivot: { ...owner.pivot, sourceRange: pivotRange } }
					: owner.pivot
						? { pivot: undefined }
						: {}),
				rows: owner.rows.map((row, rowIndex) =>
					row.map((cell, columnIndex) => {
						if (!cell) return null;
						const updated = {
							...cell,
							input: rewriteFormula(
								cell.input,
								owner,
								sheet,
								axis,
								at,
								count,
								remove,
							),
						};
						if (owner.id === sheetId) {
							const [start, span] =
								axis === "row"
									? [rowIndex, cell.exportRowSpan]
									: [columnIndex, cell.exportColumnSpan];
							// After the splice, anchors before the edit are still at their
							// original positions. Drop merges whose coverage was cut there.
							if (span !== undefined && start < at && start + span > at) {
								delete updated.exportRowSpan;
								delete updated.exportColumnSpan;
							}
						}
						return updated;
					}),
				),
			};
		}),
	};
}
export function insertRows(
	workbook: OsWorkbook,
	sheetId: string,
	at: number,
	count = 1,
): OsWorkbook {
	return structure(workbook, sheetId, "row", at, count, false);
}
export function deleteRows(
	workbook: OsWorkbook,
	sheetId: string,
	at: number,
	count = 1,
): OsWorkbook {
	return structure(workbook, sheetId, "row", at, count, true);
}
export function insertColumns(
	workbook: OsWorkbook,
	sheetId: string,
	at: number,
	count = 1,
): OsWorkbook {
	return structure(workbook, sheetId, "column", at, count, false);
}
export function deleteColumns(
	workbook: OsWorkbook,
	sheetId: string,
	at: number,
	count = 1,
): OsWorkbook {
	return structure(workbook, sheetId, "column", at, count, true);
}

export function resizeColumn(
	workbook: OsWorkbook,
	sheetId: string,
	firstColumn: number,
	width: number,
	lastColumn = firstColumn,
): OsWorkbook {
	const pixels = Math.round(Math.max(36, Math.min(640, width)));
	return changeSheet(workbook, sheetId, (sheet) => ({
		...sheet,
		columns: sheet.columns.map((item, i) =>
			i >= firstColumn && i <= lastColumn ? { ...item, width: pixels } : item,
		),
	}));
}
export function freezePanes(
	workbook: OsWorkbook,
	sheetId: string,
	rows: number,
	columns: number,
): OsWorkbook {
	return changeSheet(workbook, sheetId, (sheet) => ({
		...sheet,
		frozenRows: Math.max(0, Math.min(sheet.rows.length, Math.trunc(rows))),
		frozenColumns: Math.max(
			0,
			Math.min(sheet.columns.length, Math.trunc(columns)),
		),
	}));
}
export function frozenCellStyle(
	sheet: OsWorkbookSheet,
	row: number,
	column: number,
	hiddenRows: ReadonlySet<number>,
	hiddenColumns: ReadonlySet<number>,
): { position?: "sticky"; top?: number; left?: number; zIndex?: number } {
	const top =
		row < sheet.frozenRows
			? HEADER_HEIGHT +
				Array.from({ length: row }, (_, i) =>
					hiddenRows.has(i) ? 0 : (sheet.rowHeights?.[i] ?? DEFAULT_ROW_HEIGHT),
				).reduce((a, b) => a + b, 0)
			: undefined;
	const left =
		column < sheet.frozenColumns
			? ROW_HEADER_WIDTH +
				sheet.columns
					.slice(0, column)
					.reduce(
						(sum, item, index) =>
							sum + (hiddenColumns.has(index) ? 0 : item.width),
						0,
					)
			: undefined;
	return top !== undefined || left !== undefined
		? {
				position: "sticky",
				top,
				left,
				zIndex: top !== undefined && left !== undefined ? 4 : 2,
			}
		: {};
}

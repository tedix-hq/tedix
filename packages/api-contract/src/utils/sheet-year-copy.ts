import type {
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "../schemas/os-output-workbook";
import type {
	SheetYearCopyPlan,
	SheetYearCopyPreview,
} from "../schemas/os-sheet-year-copy";
import { parseWorkbookRange } from "./os-workbook-pivot";
import { spreadsheetColumnLabel } from "./workbook-column-labels";
import { checkColumnDate, isDateColumnHeader } from "./workbook-dates";
import { evaluateWorkbook } from "./workbook-formulas";
import { externalWorkbookLink, workbookCellLink } from "./workbook-links";
import { isFormulaCell, projectWorkbook } from "./workbook-literals";
import {
	shownNumberFormat,
	spreadsheetDate,
	spreadsheetSerial,
	workbookDateInputSerial,
} from "./workbook-number-format";

const DAY = 86_400_000;
const address = (sheet: OsWorkbookSheet, row: number, column: number) =>
	`${sheet.name}!${spreadsheetColumnLabel(column)}${row + 1}`;
const entries = (value: string) =>
	value
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);

function dateSerial(
	sheet: OsWorkbookSheet,
	row: number,
	column: number,
	cell: OsWorkbookCell,
) {
	const format = shownNumberFormat(cell);
	if (format === "text") return;
	if (
		(format === "date" || format === "datetime") &&
		typeof cell.value === "number"
	)
		return cell.value;
	const checked = checkColumnDate(sheet, row, column, cell);
	if (checked?.kind === "valid") return checked.serial;
	const raw = isFormulaCell(cell) ? cell.value : cell.input;
	if (typeof raw === "string")
		return workbookDateInputSerial(raw, { numberFormat: "date" });
}

function shiftedDate(serial: number, plan: SheetYearCopyPlan) {
	const date = spreadsheetDate(serial);
	const month = date.getUTCMonth();
	const day = date.getUTCDate();
	if (plan.alignment === "weekday") {
		const daysBetweenNewYears =
			(Date.UTC(plan.toYear, 0, 1) - Date.UTC(plan.fromYear, 0, 1)) / DAY;
		date.setUTCDate(day + Math.round(daysBetweenNewYears / 7) * 7);
	} else {
		const lastDay = new Date(Date.UTC(plan.toYear, month + 1, 0)).getUTCDate();
		date.setUTCFullYear(plan.toYear, month, Math.min(day, lastDay));
	}
	return date;
}

function cellAt(
	workbook: OsWorkbook,
	sheetId: string,
	text: string | undefined,
):
	| {
			sheet: OsWorkbookSheet;
			row: number;
			column: number;
			cell: OsWorkbookCell | null | undefined;
			location: string;
	  }
	| undefined {
	if (!text) return;
	const separator = text.lastIndexOf("!");
	const sheet =
		separator < 0
			? workbook.sheets.find(({ id }) => id === sheetId)
			: workbook.sheets.find(
					({ name }) => name === text.slice(0, separator).trim(),
				);
	const range = parseWorkbookRange(text.slice(separator + 1));
	if (
		!sheet ||
		!range ||
		range.rowStart !== range.rowEnd ||
		range.columnStart !== range.columnEnd
	)
		return;
	return {
		sheet,
		row: range.rowStart,
		column: range.columnStart,
		cell: sheet.rows[range.rowStart]?.[range.columnStart],
		location: address(sheet, range.rowStart, range.columnStart),
	};
}

function mayReplace(sheet: OsWorkbookSheet, row: number, column: number) {
	return (
		!sheet.pivot &&
		!isDateColumnHeader(sheet, row, column) &&
		sheet.filter?.row !== row
	);
}

function literal(
	cell: OsWorkbookCell,
	input: string,
	value: OsWorkbookCell["value"],
) {
	const { source, link, formulaLink, valueFormat, ...rest } = cell;
	return { ...rest, input, value };
}

/** Preview and duplication both use the same saved source, never the live draft. */
export function prepareSheetYearCopy(
	workbook: OsWorkbook,
	plan: SheetYearCopyPlan,
	revisionId: string,
):
	| { error: string }
	| {
			preview: SheetYearCopyPreview;
			content: ReturnType<typeof projectWorkbook>;
	  } {
	const copy = structuredClone(workbook);
	const preview: SheetYearCopyPreview = {
		revisionId,
		cleared: 0,
		datesMoved: 0,
		balances: [],
		review: [],
	};
	const oldYear = new RegExp(`(?:^|\\D)${plan.fromYear}(?!\\d)`);
	const usesOldYear = (value: unknown) =>
		typeof value === "string" && oldYear.test(value);
	const configured = new Set<string>();
	const openings = new Set<string>();
	const yearOf = (serial: number | undefined) =>
		serial === undefined || Math.floor(serial) === 60
			? undefined
			: spreadsheetDate(serial).getUTCFullYear();
	const report = (
		kind: SheetYearCopyPreview["review"][number]["kind"],
		location: string,
		detail: string,
		removed?: boolean,
	) => preview.review.push({ kind, location, detail, removed });

	for (const tab of plan.tabs) {
		const sheet = copy.sheets.find(({ id }) => id === tab.id);
		if (!sheet || configured.has(tab.id))
			return { error: "Choose each sheet tab only once." };
		configured.add(tab.id);
		const ranges = entries(tab.clear).map(parseWorkbookRange);
		if (ranges.some((range) => !range))
			return { error: `${sheet.name}: enter clear ranges like B2:B30, D2.` };
		if (sheet.pivot && (ranges.length || tab.balances.trim()))
			return {
				error: `${sheet.name}: choose inputs on a source tab, not a pivot table.`,
			};
		for (const [row, line] of sheet.rows.entries()) {
			for (const [column, cell] of line.entries()) {
				if (
					!cell?.input ||
					isFormulaCell(cell) ||
					!mayReplace(sheet, row, column)
				)
					continue;
				if (
					ranges.some(
						(range) =>
							range &&
							row >= range.rowStart &&
							row <= range.rowEnd &&
							column >= range.columnStart &&
							column <= range.columnEnd,
					)
				) {
					line[column] = literal(cell, "", null);
					preview.cleared++;
				}
			}
		}
		for (const pair of entries(tab.balances)) {
			const [closing, opening, extra] = pair
				.split("=")
				.map((part) => part.trim());
			const from = cellAt(workbook, sheet.id, closing);
			const to = cellAt(copy, sheet.id, opening);
			if (
				extra !== undefined ||
				!from ||
				!to ||
				to.sheet !== sheet ||
				to.column >= sheet.columns.length ||
				to.row > sheet.rows.length ||
				!mayReplace(sheet, to.row, to.column) ||
				(to.cell &&
					(isFormulaCell(to.cell) ||
						["date", "datetime", "duration", "time", "text"].includes(
							shownNumberFormat(to.cell),
						)))
			) {
				return {
					error: `${sheet.name}: use closing=opening, for example C12=B2. The opening cell must be an input on this tab.`,
				};
			}
			const format = from.cell && shownNumberFormat(from.cell);
			const amount = from.cell?.value;
			if (
				typeof amount !== "number" ||
				!Number.isFinite(amount) ||
				format === "time" ||
				format === "duration" ||
				dateSerial(from.sheet, from.row, from.column, from.cell!) !== undefined
			) {
				return {
					error: `${from.location}: the saved closing balance must be a number.`,
				};
			}
			const key = `${sheet.id}:${to.row}:${to.column}`;
			if (openings.has(key))
				return {
					error: `${to.location}: choose only one closing balance for this opening cell.`,
				};
			openings.add(key);
			const line = (sheet.rows[to.row] ??= []);
			while (line.length <= to.column) line.push(null);
			line[to.column] = literal(
				to.cell ?? { input: "", value: null },
				String(amount),
				amount,
			);
			preview.balances.push({ from: from.location, to: to.location, amount });
		}
	}

	for (const sheet of copy.sheets) {
		const original = workbook.sheets.find(({ id }) => id === sheet.id)!;
		const filter = sheet.filter;
		if (filter) {
			for (const [key, condition] of Object.entries(filter.conditions ?? {})) {
				if (condition.kind === "openBalance") continue;
				const detail =
					condition.kind === "dateMonth"
						? condition.month
						: condition.kind === "dateBefore"
							? `Before ${condition.day}`
							: `${condition.start} to ${condition.end}`;
				report(
					"filter",
					`${sheet.name} · ${spreadsheetColumnLabel(Number(key))}`,
					detail,
					plan.calendarFilters === "remove",
				);
				if (plan.calendarFilters === "remove") delete filter.conditions![key];
			}
			for (const [key, values] of Object.entries(filter.criteria)) {
				const column = Number(key);
				if (
					!Number.isInteger(column) ||
					column < 0 ||
					column >= sheet.columns.length
				)
					continue;
				const dateColumn =
					sheet.columns[column]?.dateValidation ||
					original.rows.some((line) => {
						const cell = line[column];
						return (
							cell && ["date", "datetime"].includes(shownNumberFormat(cell))
						);
					});
				const dateValues = values
					.map((token) => {
						const value = token.slice(2);
						if (
							token.startsWith("n:") &&
							dateColumn &&
							yearOf(Number(value)) === plan.fromYear
						)
							return spreadsheetDate(Number(value)).toISOString().slice(0, 10);
						return usesOldYear(value) ? value : undefined;
					})
					.filter((value) => value !== undefined);
				if (!dateValues.length) continue;
				report(
					"filter",
					`${sheet.name} · ${spreadsheetColumnLabel(column)}`,
					`Selected values: ${dateValues.join(", ")}`,
					plan.calendarFilters === "remove",
				);
				if (plan.calendarFilters === "remove") delete filter.criteria[key];
			}
		}
		if (!sheet.pivot) {
			for (const [row, line] of sheet.rows.entries()) {
				for (const [column, cell] of line.entries()) {
					if (
						!cell ||
						isFormulaCell(cell) ||
						!mayReplace(sheet, row, column) ||
						openings.has(`${sheet.id}:${row}:${column}`)
					)
						continue;
					const serial = dateSerial(sheet, row, column, cell);
					if (serial === undefined || yearOf(serial) !== plan.fromYear)
						continue;
					const date = shiftedDate(serial, plan);
					const format = shownNumberFormat(cell);
					const iso = date.toISOString().slice(0, 10);
					const numeric = format === "date" || format === "datetime";
					const value = numeric ? spreadsheetSerial(date) : iso;
					line[column] = { ...cell, input: String(value), value };
					preview.datesMoved++;
					if (date.getUTCFullYear() !== plan.toYear)
						report(
							"date",
							address(sheet, row, column),
							`Weekday alignment moves this date to ${iso}.`,
						);
					else if (
						plan.alignment === "date" &&
						date.getUTCDate() !== spreadsheetDate(serial).getUTCDate()
					)
						report(
							"date",
							address(sheet, row, column),
							`Leap day moves to ${iso}.`,
						);
				}
			}
		}
	}

	const evaluated = evaluateWorkbook(copy);
	for (const sheet of evaluated.sheets) {
		if (usesOldYear(sheet.name))
			report("reference", sheet.name, "Tab name contains the old year.");
		const { id, name, rows, filter, ...settings } = sheet;
		for (const [key, value] of Object.entries(settings)) {
			if (usesOldYear(JSON.stringify(value)))
				report("reference", name, `Old year in sheet settings (${key}).`);
		}
		for (const [row, line] of rows.entries()) {
			for (const [column, cell] of line.entries()) {
				if (!cell) continue;
				const location = address(sheet, row, column);
				const formula = isFormulaCell(cell);
				const link = externalWorkbookLink(workbookCellLink(cell));
				if (link) {
					const removed = plan.links === "remove";
					report("link", location, link, removed);
					if (removed) {
						// Suppress the hyperlink without changing a formula or its dependants.
						cell.link = null;
					}
				}
				if (cell.source)
					report(
						"reference",
						location,
						`Linked source file ${cell.source.outputId}, revision ${cell.source.revision}.`,
					);
				if (
					usesOldYear(cell.input) ||
					usesOldYear(cell.value) ||
					yearOf(dateSerial(sheet, row, column, cell)) === plan.fromYear ||
					(formula && /\[[^\]]+\][^!]*!/.test(cell.input))
				) {
					const detail = formula
						? cell.input
						: String(cell.value ?? cell.input);
					report("reference", location, detail);
				}
			}
		}
	}
	// Formula evaluation already ran; a null link suppresses display of its cached target.
	return { preview, content: projectWorkbook(evaluated) };
}

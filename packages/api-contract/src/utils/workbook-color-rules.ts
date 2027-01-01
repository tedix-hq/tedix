import type {
	OsWorkbookCell,
	OsWorkbookCellFormat,
	OsWorkbookColorRule,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	parseWorkbookRange,
	type OsWorkbookCellRange,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { checkColumnDate } from "./workbook-dates";
import { isErrorValue } from "./workbook-filter";
import {
	spreadsheetSerial,
	workbookDateInputSerial,
} from "@tedix/api-contract/utils/workbook-number-format";

/** A rule's value as cells hold it: a number, a date's serial, or text. */
export function colorRuleValue(value = ""): number | string {
	const text = value.trim();
	const date = workbookDateInputSerial(text, { numberFormat: "date" });
	if (date !== undefined) return date;
	return text !== "" && Number.isFinite(Number(text)) ? Number(text) : text;
}

function matcher(rule: OsWorkbookColorRule, sheet: ColorRuleSheet) {
	const wanted = colorRuleValue(rule.value),
		until = colorRuleValue(rule.value2);
	const now = new Date();
	const today = spreadsheetSerial(
		new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())),
	);
	const same = (value: unknown) =>
		typeof wanted === "number" && typeof value === "number"
			? value === wanted
			: String(value).toLowerCase() === String(wanted).toLowerCase();
	return (
		cell: OsWorkbookCell | null | undefined,
		row: number,
		column: number,
	): boolean => {
		if (rule.when === "beforeToday") {
			const date = checkColumnDate(sheet, row, column, cell);
			if (date) return date.kind === "valid" && date.serial < today;
		}
		// A typed ISO date counts as its day, also without date formatting.
		const raw = cell?.value ?? null;
		const value = typeof raw === "string" ? colorRuleValue(raw) : raw;
		const empty = value === null || value === "";
		if (rule.when === "empty") return empty;
		if (rule.when === "notEmpty") return !empty;
		if (empty) return false;
		if (rule.when === "contains")
			return (
				wanted !== "" &&
				String(raw).toLowerCase().includes(rule.value!.trim().toLowerCase())
			);
		if (rule.when === "equal") return same(value);
		if (rule.when === "notEqual") return !same(value);
		if (typeof value !== "number") return false;
		if (rule.when === "beforeToday") return value < today;
		if (typeof wanted !== "number") return false;
		switch (rule.when) {
			case "greaterThan":
				return value > wanted;
			case "greaterOrEqual":
				return value >= wanted;
			case "lessThan":
				return value < wanted;
			case "lessOrEqual":
				return value <= wanted;
			case "between":
				return (
					typeof until === "number" &&
					value >= Math.min(wanted, until) &&
					value <= Math.max(wanted, until)
				);
		}
		return false;
	};
}

/**
 * How each cell of a sheet looks: its own format with the matching color rules
 * on top. Where two rules set the same thing, the first in the list wins.
 */
type ColorRuleSheet = Pick<OsWorkbookSheet, "colorRules" | "rows"> &
	Partial<Pick<OsWorkbookSheet, "columns" | "filter">>;

function repeatedMatcher(
	sheet: ColorRuleSheet,
	{ rowStart, rowEnd, columnStart }: OsWorkbookCellRange,
	compareColumn: number | undefined,
) {
	const valueAt = (row: number, column: number) => {
		const value = sheet.rows[row]?.[column]?.value;
		if (value == null || value === "" || isErrorValue(value)) return undefined;
		return typeof value === "string" ? value.toLowerCase() : value;
	};
	const keyAt = (row: number) => {
		const value = valueAt(row, columnStart);
		if (value === undefined) return undefined;
		if (compareColumn === undefined) return value;
		const second = valueAt(row, compareColumn);
		return second === undefined ? undefined : JSON.stringify([value, second]);
	};
	const counts = new Map<string | number | boolean, number>();
	for (
		let row = rowStart;
		row <= Math.min(rowEnd, sheet.rows.length - 1);
		row++
	) {
		const key = keyAt(row);
		if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return (_cell: OsWorkbookCell | null | undefined, row: number) => {
		const key = keyAt(row);
		return key !== undefined && (counts.get(key) ?? 0) > 1;
	};
}

export function cellFormats(sheet: ColorRuleSheet) {
	const rules = (sheet.colorRules ?? []).flatMap((rule) => {
		const range = parseWorkbookRange(rule.range);
		if (!range) return [];
		const matches =
			rule.when === "repeated"
				? repeatedMatcher(sheet, range, rule.compareColumn)
				: matcher(rule, sheet);
		return [{ rule, range, matches }];
	});
	return (
		cell: OsWorkbookCell | null | undefined,
		row: number,
		column: number,
	): OsWorkbookCellFormat | undefined => {
		let format = cell?.format;
		for (let index = rules.length - 1; index >= 0; index--) {
			const { rule, range, matches } = rules[index]!;
			if (
				row < range.rowStart ||
				row > range.rowEnd ||
				column < range.columnStart ||
				column > range.columnEnd ||
				!matches(cell, row, column)
			)
				continue;
			format = {
				...format,
				...(rule.textColor ? { textColor: rule.textColor } : {}),
				...(rule.fillColor ? { fillColor: rule.fillColor } : {}),
				...(rule.bold ? { bold: true } : {}),
			};
		}
		return format;
	};
}

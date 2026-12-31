import type {
	OsWorkbookCell,
	OsWorkbookCellFormat,
	OsWorkbookColorRule,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { parseWorkbookRange } from "@tedix/api-contract/utils/os-workbook-pivot";
import { checkColumnDate } from "./workbook-dates";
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
type ColorRuleSheet = Pick<OsWorkbookSheet, "colorRules"> &
	Partial<Pick<OsWorkbookSheet, "columns" | "filter">>;

export function cellFormats(sheet: ColorRuleSheet) {
	const rules = (sheet.colorRules ?? []).flatMap((rule) => {
		const range = parseWorkbookRange(rule.range);
		return range ? [{ rule, range, matches: matcher(rule, sheet) }] : [];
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

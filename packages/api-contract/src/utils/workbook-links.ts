import type { OsWorkbookCell } from "../schemas/os-output-workbook";
import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";

export const WORKBOOK_LINK_MAX_LENGTH = 4096;

export function externalWorkbookLink(target: unknown): string | undefined {
	if (
		typeof target !== "string" ||
		target.length > WORKBOOK_LINK_MAX_LENGTH ||
		!/^(?:https?:\/\/|mailto:)[^\s]+$/i.test(target) ||
		/[\u0000-\u001f\u007f]/.test(target)
	)
		return;
	try {
		const url = new URL(target);
		if (
			!url.username &&
			!url.password &&
			(url.protocol !== "mailto:" || url.pathname)
		)
			return target;
	} catch {
		return;
	}
}

/** An Excel location is a cell in this workbook, never a URL or file path. */
export function workbookLinkLocation(target: string) {
	const match =
		/^#(?:(?:'((?:[^']|'')+)'|([^!]+))!)?\$?([a-z]{1,3})\$?([1-9]\d*)$/i.exec(
			target,
		);
	if (!match) return;
	const [, quoted, bare, letters, digits] = match;
	const name = quoted?.replaceAll("''", "'") ?? bare;
	if (name && /[\[\]\\/\u0000-\u001f]/.test(name)) return;
	let column = 0;
	for (const letter of letters!.toUpperCase())
		column = column * 26 + letter.charCodeAt(0) - 64;
	const row = Number(digits);
	if (column > OS_SHEET_MAX_COLUMNS || row > OS_SHEET_MAX_ROWS) return;
	return {
		name,
		row: row - 1,
		column: column - 1,
		letters: letters!.toUpperCase(),
	};
}

export function validWorkbookLink(target: unknown): string | undefined {
	if (typeof target !== "string" || target.length > WORKBOOK_LINK_MAX_LENGTH)
		return;
	return workbookLinkLocation(target) ? target : externalWorkbookLink(target);
}

export function workbookCellLink(cell: OsWorkbookCell | null | undefined) {
	if (!cell) return;
	if (cell.link !== undefined) return validWorkbookLink(cell.link);
	if (cell.format?.numberFormat !== "text" && cell.input.startsWith("="))
		return isWorkbookLinkFormula(cell.input)
			? validWorkbookLink(writtenLinkAddress(cell.input) ?? cell.formulaLink)
			: undefined;
	return externalWorkbookLink(cell.value);
}

/** The address written out in a HYPERLINK formula, or none if cells build it. */
export function writtenLinkAddress(input: string): string | undefined {
	return /^=\s*HYPERLINK\s*\(\s*"((?:[^"]|"")*)"\s*[,)]/i
		.exec(input)?.[1]
		?.replaceAll('""', '"');
}

/** Match a complete HYPERLINK call so a nested call doesn't link the whole cell. */
export function isWorkbookLinkFormula(input: string): boolean {
	const start = /^=\s*HYPERLINK\s*\(/i.exec(input);
	if (!start) return false;
	let depth = 1;
	for (const token of input
		.slice(start[0].length)
		.matchAll(/"(?:[^"]|"")*"|'(?:[^']|'')*'|[()]/g)) {
		if (token[0] === "(") depth++;
		if (token[0] === ")" && --depth === 0)
			return input.slice(start[0].length + token.index + 1).trim() === "";
	}
	return false;
}

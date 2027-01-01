import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import type {
	OsWorkbook,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	diffOutputContent,
	type OutputPatch,
} from "@tedix/api-contract/utils/output-patch";
import { OS_OUTPUT_MAX_IMAGES } from "@tedix/api-contract/utils/os-output-assets";
import { evaluateWorkbook } from "@tedix/api-contract/utils/workbook-formulas";
import { changeSheet, rewriteFormula } from "./workbook-references";
import { insertRows } from "./workbook-rows-columns";
import { deleteSheet } from "./workbook-sheets";
import { DEFAULT_ROW_HEIGHT } from "./workbook-structure";

export interface SheetVersionRecovery {
	label: string;
	patch: OutputPatch;
}

const findTab = (workbook: OsWorkbook, id: string) =>
	workbook.sheets.find((sheet) => sheet.id === id);

const sameColumns = (a: OsWorkbookSheet, b: OsWorkbookSheet) =>
	a.columns.length === b.columns.length &&
	a.columns.every((column, index) => column.id === b.columns[index]?.id);

type Row = OsWorkbookSheet["rows"][number];

function rowKey(row: Row, input: (value: string) => string): string {
	const values = row.map((cell) => input(cell?.input ?? ""));
	while (values.at(-1) === "") values.pop();
	return JSON.stringify(values);
}

/** Rows have no IDs in saved workbooks. Only use an unambiguous deletion
 * between successive versions, then follow its layout ID to the current file. */
function deletedRowBlock(before: OsWorkbookSheet, after: OsWorkbookSheet) {
	const count = before.rows.length - after.rows.length;
	if (count <= 0 || !sameColumns(before, after)) return;
	const literal = (input: string) => (input.startsWith("=") ? "=" : input);
	const oldKeys = before.rows.map((row) => rowKey(row, literal));
	const newKeys = after.rows.map((row) => rowKey(row, literal));
	let prefix = 0;
	while (prefix < newKeys.length && oldKeys[prefix] === newKeys[prefix])
		prefix++;
	let suffix = newKeys.length;
	while (suffix > 0 && oldKeys[suffix - 1 + count] === newKeys[suffix - 1])
		suffix--;
	if (prefix !== suffix) return;
	const at = prefix;
	const rewrite = (input: string) =>
		rewriteFormula(input, before, before, "row", at, count, true);
	if (
		!after.rows.every(
			(row, index) =>
				rowKey(row, (input) => input) ===
				rowKey(before.rows[index < at ? index : index + count]!, rewrite),
		)
	)
		return;
	return { at, count };
}

/**
 * Restore references lost in the deletion only where the formula still has
 * exactly the input it had after deletion. Shift newer formulas via the normal
 * insertion path, but never replace them with inputs from history.
 */
function repairReferences(
	before: OsWorkbook,
	after: OsWorkbook,
	current: OsWorkbook,
	restored: OsWorkbook,
	deletedInput: (
		input: string,
		owner: OsWorkbookSheet,
		row: number,
		column: number,
	) => string | undefined,
	block?: { id: string; at: number; count: number },
): OsWorkbook {
	return {
		...restored,
		sheets: restored.sheets.map((sheet) => {
			const old = findTab(before, sheet.id);
			const removed = findTab(after, sheet.id);
			const live = findTab(current, sheet.id);
			if (
				!old ||
				!removed ||
				!live ||
				live.rowLayoutId !== removed.rowLayoutId ||
				((!block || sheet.id !== block.id) &&
					old.rowLayoutId !== removed.rowLayoutId) ||
				!sameColumns(old, removed) ||
				!sameColumns(removed, live)
			)
				return sheet;
			return {
				...sheet,
				rows: sheet.rows.map((row, index) => {
					let afterIndex = index;
					if (block && sheet.id === block.id && index >= block.at) {
						if (index < block.at + block.count) return row;
						afterIndex -= block.count;
					}
					return row.map((cell, column) => {
						const original = old.rows[index]?.[column]?.input;
						if (!cell || !original?.startsWith("=") || cell.input === original)
							return cell;
						const broken = deletedInput(original, old, index, column);
						return original !== broken &&
							broken !== undefined &&
							broken === removed.rows[afterIndex]?.[column]?.input &&
							broken === live.rows[afterIndex]?.[column]?.input
							? { ...cell, input: original }
							: cell;
					});
				}),
			};
		}),
	};
}

export function sheetVersionRecoveries(
	earlier: SheetContent,
	following: SheetContent,
	current: SheetContent,
): SheetVersionRecovery[] {
	const before = earlier.workbook;
	const after = following.workbook;
	const live = current.workbook;
	const recoveries: SheetVersionRecovery[] = [];
	const offer = (label: string, workbook: OsWorkbook) => {
		const patch = diffOutputContent(current, {
			...current,
			workbook: evaluateWorkbook(workbook),
		});
		if (patch) recoveries.push({ label, patch });
	};
	for (const [index, tab] of before.sheets.entries()) {
		const afterTab = findTab(after, tab.id);
		const liveTab = findTab(live, tab.id);
		if (!afterTab && !liveTab) {
			if (
				live.sheets.length >= 32 ||
				live.sheets.some(
					(sheet) => sheet.name.toLowerCase() === tab.name.toLowerCase(),
				)
			)
				continue;
			const nextId = before.sheets
				.slice(index + 1)
				.find((sheet) => findTab(live, sheet.id))?.id;
			const sheets = [...live.sheets];
			const at = sheets.findIndex((sheet) => sheet.id === nextId);
			sheets.splice(at < 0 ? sheets.length : at, 0, tab);
			const deleted = deleteSheet(before, tab.id);
			offer(
				`Restore tab “${tab.name}”`,
				repairReferences(
					before,
					after,
					live,
					{ ...live, sheets },
					(_input, owner, row, column) =>
						findTab(deleted, owner.id)?.rows[row]?.[column]?.input,
				),
			);
			continue;
		}
		if (
			!afterTab ||
			!liveTab ||
			tab.name !== afterTab.name ||
			afterTab.name !== liveTab.name ||
			afterTab.rowLayoutId !== liveTab.rowLayoutId ||
			!sameColumns(afterTab, liveTab)
		)
			continue;
		const block = deletedRowBlock(tab, afterTab);
		if (!block) continue;
		const { at, count } = block;
		const inserted = insertRows(live, tab.id, at, count);
		if (inserted === live) continue;
		const restored = changeSheet(inserted, tab.id, (sheet) => {
			const rows = [...sheet.rows];
			rows.splice(at, count, ...tab.rows.slice(at, at + count));
			const heights =
				sheet.rowHeights || tab.rowHeights
					? rows.map(
							(_, row) =>
								(row >= at && row < at + count
									? tab.rowHeights?.[row]
									: sheet.rowHeights?.[row]) ?? DEFAULT_ROW_HEIGHT,
						)
					: undefined;
			const hidden = tab.hiddenRows?.filter(
				(row) => row >= at && row < at + count,
			);
			const pictures = tab.pictures?.filter(
				(picture) => picture.row >= at && picture.row < at + count,
			);
			return {
				...sheet,
				rowLayoutId: crypto.randomUUID(),
				rows,
				...(heights && { rowHeights: heights }),
				...(hidden?.length && {
					hiddenRows: [...(sheet.hiddenRows ?? []), ...hidden],
				}),
				...(pictures?.length &&
					(sheet.pictures?.length ?? 0) + pictures.length <=
						OS_OUTPUT_MAX_IMAGES && {
						pictures: [...(sheet.pictures ?? []), ...pictures],
					}),
			};
		});
		const rows = count === 1 ? `row ${at + 1}` : `rows ${at + 1}–${at + count}`;
		offer(
			`Restore ${rows} in “${tab.name}”`,
			repairReferences(
				before,
				after,
				live,
				restored,
				(input, owner) =>
					rewriteFormula(input, owner, tab, "row", at, count, true),
				{ id: tab.id, ...block },
			),
		);
	}
	return recoveries;
}

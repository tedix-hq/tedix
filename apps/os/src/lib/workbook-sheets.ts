import type { OsWorkbook } from "@tedix/api-contract/schemas/os-output-workbook";
import { CELL_REFERENCE } from "@tedix/api-contract/utils/os-workbook-pivot";
import { sheetName } from "./workbook-references";

export function renameSheet(
	workbook: OsWorkbook,
	sheetId: string,
	name: string,
): OsWorkbook {
	const previous = workbook.sheets.find((sheet) => sheet.id === sheetId);
	const trimmed = name.trim().slice(0, 120);
	if (
		!previous ||
		!trimmed ||
		workbook.sheets.some(
			(sheet) =>
				sheet.id !== sheetId &&
				sheet.name.toLowerCase() === trimmed.toLowerCase(),
		)
	)
		return workbook;
	const prefix = `'${trimmed.replaceAll("'", "''")}'!`;
	return {
		...workbook,
		sheets: workbook.sheets.map((sheet) => ({
			...sheet,
			name: sheet.id === sheetId ? trimmed : sheet.name,
			rows: sheet.rows.map((row) =>
				row.map((cell) =>
					cell
						? {
								...cell,
								input: cell.input.startsWith("=")
									? cell.input.replace(
											CELL_REFERENCE,
											(whole, literal, qualifier) =>
												!literal &&
												qualifier &&
												sheetName(qualifier).toLowerCase() ===
													previous.name.toLowerCase()
													? prefix + whole.slice(qualifier.length)
													: whole,
										)
									: cell.input,
							}
						: null,
				),
			),
		})),
	};
}
export function duplicateSheet(
	workbook: OsWorkbook,
	sheetId: string,
	id = `sheet-${crypto.randomUUID()}`,
): OsWorkbook {
	const sheet = workbook.sheets.find((item) => item.id === sheetId);
	if (
		!sheet ||
		workbook.sheets.length >= 32 ||
		workbook.sheets.some((item) => item.id === id)
	)
		return workbook;
	let name = `${sheet.name.slice(0, 108)} copy`,
		suffix = 2;
	while (
		workbook.sheets.some(
			(item) => item.name.toLowerCase() === name.toLowerCase(),
		)
	)
		name = `${sheet.name.slice(0, 108)} copy ${suffix++}`;
	const copy = structuredClone(sheet);
	copy.id = id;
	copy.name = name;
	return {
		...workbook,
		activeSheetId: id,
		sheets: workbook.sheets.flatMap((item) =>
			item.id === sheetId ? [item, copy] : [item],
		),
	};
}
export function moveSheet(
	workbook: OsWorkbook,
	from: number,
	to: number,
): OsWorkbook {
	if (
		from === to ||
		to < 0 ||
		to >= workbook.sheets.length ||
		!workbook.sheets[from]
	)
		return workbook;
	const sheets = [...workbook.sheets];
	const [moved] = sheets.splice(from, 1);
	sheets.splice(to, 0, moved!);
	return { ...workbook, sheets };
}
export function deleteSheet(workbook: OsWorkbook, sheetId: string): OsWorkbook {
	const sheet = workbook.sheets.find((item) => item.id === sheetId);
	const visible = workbook.sheets.find(
		(item) => item.id !== sheetId && !item.hidden,
	);
	if (!sheet || !visible) return workbook;
	const sheets = workbook.sheets
		.filter((item) => item.id !== sheetId)
		.map((owner) => {
			const { pivot: _pivot, ...withoutPivot } = owner;
			return {
				...(owner.pivot?.sourceSheetId === sheetId ? withoutPivot : owner),
				rows: owner.rows.map((row) =>
					row.map((cell) =>
						cell?.input.startsWith("=")
							? {
									...cell,
									input: cell.input.replace(
										CELL_REFERENCE,
										(whole, literal, prefix) =>
											!literal &&
											prefix &&
											sheetName(prefix).toLowerCase() ===
												sheet.name.toLowerCase()
												? "#REF!"
												: whole,
									),
								}
							: cell,
					),
				),
			};
		});
	return {
		...workbook,
		sheets,
		activeSheetId:
			workbook.activeSheetId === sheetId ? visible.id : workbook.activeSheetId,
	};
}

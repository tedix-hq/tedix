import type { OsWorkbook } from "@tedix/api-contract/schemas/os-output-workbook";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";

const NAME_COLUMN =
	/^(customer|company|client|account|organi[sz]ation|name)\b/i;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** One customer name, however it was typed. */
export function customerKey(name: string): string {
	return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function namesCustomer(text: string, name: string): boolean {
	return customerKey(text).includes(customerKey(name));
}

export interface CustomerRow {
	name: string;
	row: number;
	cells: { label: string; value: string }[];
	/** Record ids the row's values and cell links point at. */
	linkedIds: string[];
}

/**
 * The customers of a sheet's first visible tab: one per row below the header.
 * Columns left with their grid letters take their names from the first row.
 */
export function readCustomerRows(workbook: OsWorkbook): CustomerRow[] {
	const sheet = workbook.sheets.find((candidate) => !candidate.hidden);
	if (!sheet) return [];
	const text = (cell: (typeof sheet.rows)[number][number] | undefined) =>
		cell ? formatWorkbookNumber(cell, workbook).trim() : "";
	const gridLabels = sheet.columns.every((column) => column.gridLabel);
	const labels = sheet.columns.map((column, index) =>
		gridLabels ? text(sheet.rows[0]?.[index]) : column.label,
	);
	const named = labels.findIndex((label) => NAME_COLUMN.test(label));
	const nameColumn = named === -1 ? 0 : named;
	return sheet.rows.slice(gridLabels ? 1 : 0).flatMap((line, index) => {
		const name = text(line[nameColumn]);
		if (!name) return [];
		const cells = labels.flatMap((label, column) => {
			const value = text(line[column]);
			// A pasted record or page address is listed as its record, not as contact.
			return label &&
				value &&
				column !== nameColumn &&
				!/^https?:\/\/\S*([0-9a-f]{8}-[0-9a-f]{4}-|customer=)\S*$/i.test(value)
				? [{ label, value }]
				: [];
		});
		const linked = line.flatMap((cell) =>
			cell
				? [text(cell), cell.link ?? "", cell.formulaLink ?? ""].flatMap(
						(value) => value.match(UUID) ?? [],
					)
				: [],
		);
		return [
			{
				name,
				row: index + 1,
				cells,
				linkedIds: [...new Set(linked.map((id) => id.toLowerCase()))],
			},
		];
	});
}

/** Addresses in the contact row; a message sent to one is linked, not just named. */
export function rowAddresses(row: CustomerRow | undefined): string[] {
	return (row?.cells ?? []).flatMap(
		({ value }) =>
			value.toLowerCase().match(/[^\s,;<>()]+@[^\s,;<>()]+\.[a-z]{2,}/g) ?? [],
	);
}

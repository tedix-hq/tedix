import type {
	OsOutputContent,
	SheetContent,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";

type Column = "contract" | "notice" | "recipient" | "muted";
type RegisterSettings = { sheetName: string; columns: Record<Column, string> };

export function reminderDate(notice: string) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(notice)) return null;
	const date = new Date(`${notice}T00:00:00Z`);
	if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== notice)
		return null;
	const day = date.getUTCDate();
	const month = date.getUTCMonth() - 2;
	date.setUTCMonth(month + 1, 0);
	date.setUTCDate(Math.min(day, date.getUTCDate()));
	const result = date.toISOString().slice(0, 10);
	return /^\d{4}-/.test(result) ? result : null;
}

export function registerRows(
	content: OsOutputContent,
	{ sheetName, columns }: RegisterSettings,
) {
	const sheet =
		content?.kind === "sheet"
			? content.workbook?.sheets.find(({ name }) => name === sheetName)
			: undefined;
	if (!sheet) return null;
	const labels = sheet.columns.map(({ label }) => label);
	const fields = ["contract", "notice", "recipient", "muted"] as const;
	if (new Set(fields.map((field) => columns[field])).size !== fields.length)
		return null;
	const indexes = (headings: unknown[]) =>
		Object.fromEntries(
			fields.map((key) => {
				const label = columns[key];
				const index = headings.indexOf(label);
				return [
					key,
					label && index === headings.lastIndexOf(label) ? index : -1,
				];
			}),
		) as Record<Column, number>;
	let index = indexes(labels);
	let firstRow = 0;
	if (Object.values(index).includes(-1)) {
		index = indexes(sheet.rows[0]?.map((cell) => cell?.value) ?? []);
		firstRow = 1;
	}
	if (Object.values(index).includes(-1)) return null;
	return {
		sheet,
		recipientColumn: index.recipient,
		rows: sheet.rows.slice(firstRow).flatMap((row, offset) => {
			const contract = String(row[index.contract]?.value ?? "").trim();
			if (!contract) return [];
			const notice = String(row[index.notice]?.value ?? "").trim();
			const muted = String(row[index.muted]?.value ?? "")
				.trim()
				.toLowerCase();
			return [
				{
					rowIndex: firstRow + offset,
					contract,
					notice,
					reminder: reminderDate(notice),
					recipient: String(row[index.recipient]?.value ?? "").trim(),
					muteState:
						muted === "yes" || muted === "true"
							? "muted"
							: muted === "no" || muted === "false"
								? "ready"
								: "invalidMute",
				},
			];
		}),
	};
}

export function reassign(
	content: SheetContent,
	{
		sheet,
		recipientColumn,
	}: { sheet: OsWorkbookSheet; recipientColumn: number },
	rowIndex: number,
	recipient: string,
) {
	const next = structuredClone(content);
	const target = next.workbook.sheets.find(({ id }) => id === sheet.id)!;
	const row = target.rows[rowIndex]!;
	const { format } = row[recipientColumn] ?? {};
	while (row.length < recipientColumn) row.push({ input: "", value: null });
	row[recipientColumn] = {
		input: recipient,
		value: recipient,
		...(format && { format }),
	};
	if (next.workbook.activeSheetId === sheet.id)
		next.rows[rowIndex] = target.columns.map(
			(_, index) => row[index]?.value ?? null,
		);
	return next;
}
